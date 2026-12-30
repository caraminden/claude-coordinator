/**
 * What a minion's whole stored chat says, for the off-thread reads (src/off-thread-reads.ts): the reviews and judges it
 * ran, and what the minion index keeps of it. Every such read starts a worker that loads this file, so it imports only
 * small modules (test/off-thread-reads.test.ts).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ContentBlock } from './claude-events.ts';
import { isCodexModel } from './codex.ts';
import type { Store, Ticket } from './db.ts';
import { GEMINI_MODELS } from './gemini.ts';
import { parseShipNote } from './ship-risk.ts';

type Block = { type?: string; text?: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean; content?: unknown; input?: { subagent_type?: unknown; command?: unknown; run_in_background?: unknown } };
type ClaudeRow = { type?: string; subtype?: string; model?: string; parent_tool_use_id?: string | null; message?: { model?: string; content?: unknown } };

/** What starts a command without being it: `timeout 560`, `nohup`, `bash <script>`, `NAME=value` (also on its own, unless its value is a `$(...)`). */
const LAUNCHERS = /(^|[;&|(\n]\s*)(?:(?:timeout(?: -\S+| [\d.]+[smhd]?)+|nohup|setsid(?: -\S+)*|time|env|(?:ba)?sh|\w+=(?:"(?:(?!\$\()[^"\n])*"|'[^'\n]*'|[^\s"'();&|])*)(?: +|(?=[;&|\n)]|$)))+/g;

/**
 * Whether a command, as either CLI's turn stores it, runs an outside review (bare, by its path, behind a launcher, or
 * through self-review's side-check.sh), not its --check or an image run, nor a search or a read naming it.
 */
export function runsReview(command: string, which: 'codex' | 'gemini'): boolean {
  // Codex stores every command as one word of its shell's: /bin/sh -lc, then quoted pieces joined ("a"'$b').
  const shell = /^\S*sh -l?c ((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+)$/.exec(command);
  const own = !shell ? command : shell[1].replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g, (_, single, double, escaped) => single ?? double?.replace(/\\(["$`\\])/g, '$1') ?? escaped);
  // A | or ( in a quoted search pattern isn't the shell's; one in "$(...)" is.
  const bare = own
    .trim()
    // A quote opens only after a space or an operator, so the one closing a message of several lines doesn't.
    .replace(/(?<![^\s=;&|(])(?:"[^"\n]*"|'[^'\n]*')/g, (q) => (/[;&|(]/.test(q) && !q.includes('$(') ? '""' : q))
    .replace(LAUNCHERS, '$1');
  return !/--(?:check|help|image-gen)\b/.test(bare) && new RegExp(`(?:^|[;&|(\\n]\\s*)(?:"?[^\\s"]*(?:side-check\\.sh|\\$\\{?\\w+\\}?)"? [\\w-]+ )?"?[^\\s"]*\\bcitadel-${which}-review\\b`).test(bare);
}

/**
 * Whether a call runs a review: the kit's reviewer as a Grunt, or on a Codex or Gemini turn, which have no Grunts (agy's
 * own subagents aren't the kit's reviewer), citadel-codex-review or citadel-gemini-review. Opening the self-review skill isn't one.
 */
function isReview(b: Block, model?: string): 'grunt' | 'background' | 'codex' | 'gemini' | null {
  if (b.type !== 'tool_use') return null;
  const background = b.input?.run_in_background === true;
  if (b.name === 'Agent' || b.name === 'Task') return !/(?:^|:)reviewer$/.test(String(b.input?.subagent_type ?? '')) ? null : background ? 'background' : 'grunt';
  const cmd = String(b.input?.command ?? '');
  // A background command answers at once, before anything was read.
  if (background || b.name !== 'Bash') return null;
  // A Gemini turn reports agy's id, its thinking level on the end (gemini-4-neon-high).
  const gemini = GEMINI_MODELS.some(([id]) => model?.startsWith(id));
  const which = isCodexModel(model) ? 'codex' : gemini ? 'gemini' : null;
  return which && runsReview(cmd, which) ? which : null;
}

/** A result's words: stored rows hold a string, the raw stream a list of texts. */
export const words = (b: Pick<Block, 'content'>): string => (typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: { text?: unknown }) => String(c?.text ?? '')).join('\n') : '');

/** The line the kit's reviewer ends its report on (kit/agents/reviewer.md); its remarks on the way and an API error have none. */
const REPORT = /^[\s>*-]*risk\**:[ *]*(?:low|medium|high)\b/im;

/**
 * A result that failed: an error, or self-review's side-check.sh saying the command it ran exited non-zero (it exits 0
 * itself), or an outside review's own failure line (sayFailure, src/codex-review.ts), since a pipe hides its exit. On Gemini,
 * agy's run_command is no error whatever the exit, which its output names: only `code 0` passed.
 */
export function failed(b: Pick<Block, 'content' | 'is_error'>, kind: string | undefined): boolean {
  const text = words(b);
  if (kind !== 'grunt' && /^citadel-(?:codex|gemini)-review: failed \(/m.test(text)) return true;
  // shortcut: a run agy left going in the background (no exit line) counts as failed; check on a real Gemini review.
  return !!b.is_error || /^side-check \S+: exit [1-9]/m.test(text) || (kind === 'gemini' && !/^Command exited with code 0\b/m.test(text));
}

/**
 * The reviews since the minion's last ship or merge into a build (any, when it has none): when the newest one that came
 * back began to read (`read`, ms; null for none), and whether a Codex or Gemini turn's has failed since (its plan is
 * nearly used, or its reviews aren't set up), where nothing else can review.
 * A reviewer in the background, or resumed with SendMessage, only launches in its result. Its report comes later as a
 * message of its own under its first call's id, and nothing else stored says it ended (#2798): that report counts, once
 * the run was launched or resumed since the ship and has read something since. One resumed after its report isn't a
 * new reader, so what it reads then doesn't count.
 */
export function reviewsSinceShip(store: Pick<Store, 'db'>, ticketId: number): { read: number | null; codexFailed: boolean } {
  let after = 0;
  for (const e of store.db.prepare("SELECT id, json_extract(data, '$.text') AS text FROM events WHERE ticket_id = ? AND kind = 'note' ORDER BY id DESC").iterate(ticketId) as Iterable<{ id: number; text: string | null }>) {
    if (!parseShipNote(e.text ?? '')) continue;
    after = e.id;
    break;
  }
  // Stored assistant rows carry no model (stream-events.ts slimEvent): each turn's init row names it.
  let model = (store.db.prepare('SELECT json_extract(data, \'$.model\') AS model FROM events WHERE ticket_id = ? AND id <= ? AND kind = \'claude\' AND data LIKE \'{"type":"system","subtype":"init"%\' ORDER BY id DESC LIMIT 1').get(ticketId, after) as { model: string | null } | undefined)?.model ?? undefined;
  const rows = store.db
    .prepare(
      "SELECT id, data, created_at FROM events WHERE ticket_id = ? AND kind = 'claude' AND (data LIKE '%reviewer\"%' OR data LIKE '%agentId: %' OR (id > ? AND (data LIKE '{\"type\":\"system\",\"subtype\":\"init\"%' OR data LIKE '%risk%' OR data LIKE '%citadel-codex-review%' OR data LIKE '%citadel-gemini-review%' OR data LIKE '%\"tool_result\"%'))) ORDER BY id",
    )
    .iterate(ticketId, after) as Iterable<{ id: number; data: string; created_at: number }>;
  const open = new Map<string, string>();
  // Reviewer Grunts by their agent id, from before the ship too: what a resume names.
  const agents = new Map<string, string>();
  // The calls whose later report counts.
  const due = new Set<string>();
  // When each reviewer first read something since the ship, or since its resume: later than a commit made in the same message as its call.
  const began = new Map<string, number>();
  const back = new Set<string>();
  let read: number | null = null;
  let codexFailed = false;
  const cameBack = (call: string, at: number) => {
    back.add(call);
    read = Math.max(read ?? 0, at);
    codexFailed = false;
  };
  for (const { id, data, created_at } of rows) {
    const e = JSON.parse(data) as ClaudeRow;
    const fresh = id > after;
    const run = e.parent_tool_use_id;
    if (fresh && e.type === 'system') model = e.model ?? undefined;
    for (const b of (Array.isArray(e.message?.content) ? e.message.content : []) as Block[]) {
      const kind = e.type === 'assistant' && b?.id ? isReview(b, e.message?.model ?? model) : null;
      if (kind) {
        // One from before the ship is kept only for a resume to name: its own result never counts.
        open.set(b.id!, fresh ? kind : 'old');
      } else if (fresh && run && e.type === 'assistant' && b?.type === 'text' && due.has(run) && began.has(run) && REPORT.test(b.text ?? '')) cameBack(run, began.get(run)!);
      if (e.type !== 'user' || b?.type !== 'tool_result' || !b.tool_use_id) continue;
      if (fresh && run && !b.is_error && !began.has(run)) began.set(run, created_at);
      const text = words(b);
      const resumed = fresh && agents.get(/^\{"success":true\b.*"resumedAgentId":"(\w+)"/s.exec(text)?.[1] ?? '');
      if (resumed && !due.has(resumed) && !back.has(resumed)) {
        due.add(resumed);
        began.delete(resumed);
      }
      const was = open.get(b.tool_use_id);
      if (!was) continue;
      const agent = [...text.matchAll(/^agentId: (\w+)/gm)].at(-1)?.[1];
      if (agent) agents.set(agent, b.tool_use_id);
      if (!fresh || was === 'old') continue;
      if (was === 'background' || text.startsWith('Async agent launched')) {
        due.add(b.tool_use_id);
        continue;
      }
      // A Codex or Gemini review has no rows of its own: its turn waited for it, so it read what was there when it ended.
      // shortcut: a commit after the review in the same command counts as read; the usual one there comes before it.
      if (!failed(b, was)) cameBack(b.tool_use_id, began.get(b.tool_use_id) ?? created_at);
      else if (was !== 'grunt') codexFailed = true;
    }
  }
  return { read, codexFailed };
}

type Row = { type?: string; model?: string; parent_tool_use_id?: string | null; message?: { content?: unknown } };
/** One judge a minion ran: what it was, its brief, and whether it reported, is still going, or couldn't run (`why`). */
export type JudgeRun = { agent: string; brief: string; end: 'back' | 'running' | 'failed'; why?: string /** The event that started it. */; at: number };

const JUDGE = /(?:^|:)(critic|fresh-eyes|reviewer)$/;
const LIMIT = /usage limit|rate limit|hit your .{0,20}limit|overloaded|API Error/i;

const isGemini = (model: string | null | undefined) => GEMINI_MODELS.some(([id]) => model?.startsWith(id));

/** A Codex or Gemini turn has no Grunts: its outside review is its judge. */
export const outsider = (ticket: Pick<Ticket, 'model' | 'last_model'>): string | null => {
  const model = ticket.last_model ?? ticket.model;
  return isCodexModel(model) ? 'citadel-codex-review' : isGemini(model) ? 'citadel-gemini-review' : null;
};

const blocks = (e: Row) => (Array.isArray(e.message?.content) ? e.message.content : []) as ContentBlock[];
/** A judge's whole answer is Claude's own word that it couldn't run. */
const stopped = (s: string) => s.length < 600 && LIMIT.test(s);
const firstLine = (s: string) => s.trim().split('\n')[0].slice(0, 160);

/** The judges this minion ran, oldest first, from its stored chat. A Codex or Gemini turn has no Grunts: its outside review command is its judge. */
export function judgeRuns(store: Pick<Store, 'db'>, ticket: Pick<Ticket, 'id' | 'model' | 'last_model'>): JudgeRun[] {
  const outside = outsider(ticket);
  const runs = new Map<string, JudgeRun>();
  const background = new Set<string>();
  const first = store.db.prepare(`SELECT id FROM events WHERE ticket_id = ? AND kind = 'claude' AND (data LIKE '%"subagent_type"%'${outside ? " OR data LIKE '%-review%'" : ''}) ORDER BY id LIMIT 1`).get(ticket.id) as { id: number } | undefined;
  if (!first) return [];
  // How a review's exit reads goes by the model of the turn that ran it, named on that turn's init row alone.
  const init = store.db.prepare(`SELECT data FROM events WHERE ticket_id = ? AND id < ? AND kind = 'claude' AND data LIKE '%"subtype":"init"%' ORDER BY id DESC LIMIT 1`).get(ticket.id, first.id) as { data: string } | undefined;
  let model = (init && (JSON.parse(init.data) as Row).model) || (ticket.last_model ?? ticket.model);
  const rows = store.db.prepare("SELECT id, data FROM events WHERE ticket_id = ? AND id >= ? AND kind = 'claude' ORDER BY id").iterate(ticket.id, first.id) as Iterable<{ id: number; data: string }>;
  for (const { id, data } of rows) {
    const e = JSON.parse(data) as Row;
    if (e.type === 'system' && e.model) model = e.model;
    const own = e.parent_tool_use_id ? runs.get(e.parent_tool_use_id) : undefined;
    // A background judge has reported when its latest message is words with no call beside them.
    if (own && background.has(e.parent_tool_use_id!)) {
      const said =
        e.type === 'assistant' && blocks(e).every((b) => b.type === 'text')
          ? blocks(e)
              .map((b) => b.text ?? '')
              .join('\n')
          : null;
      Object.assign(own, said === null ? { end: 'running' } : stopped(said) ? { end: 'failed', why: firstLine(said) } : { end: 'back' });
    }
    if (e.parent_tool_use_id) continue;
    for (const b of blocks(e)) {
      if (b.type === 'tool_use' && b.id) {
        const input = (b.input ?? {}) as { subagent_type?: unknown; prompt?: unknown; command?: unknown };
        const agent = JUDGE.exec(String(input.subagent_type ?? ''))?.[1];
        const command = String(input.command ?? '');
        if (agent && (b.name === 'Agent' || b.name === 'Task')) runs.set(b.id, { agent, brief: String(input.prompt ?? ''), end: 'running', at: id });
        else if (outside && (runsReview(command, 'codex') || runsReview(command, 'gemini'))) runs.set(b.id, { agent: 'outside', brief: command, end: 'running', at: id });
      } else if (b.type === 'tool_result' && b.tool_use_id) {
        const run = runs.get(b.tool_use_id);
        if (!run) continue;
        const text = words(b);
        if (text.startsWith('Async agent launched')) background.add(b.tool_use_id);
        // An outside review says it couldn't run by how it exits; its words are its report.
        else if (run.agent === 'outside' ? failed(b, isGemini(model) ? 'gemini' : undefined) : b.is_error || stopped(text)) Object.assign(run, { end: 'failed', why: firstLine(text) });
        else run.end = 'back';
      }
    }
  }
  return [...runs.values()];
}

const SAID_MAX = 4000;
export const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** What spokenText reads of an event's data: a message's text, or a Claude event. */
export interface Spoken {
  text?: unknown;
  type?: unknown;
  replaced?: unknown;
  message?: { content?: ContentBlock[] };
}

/** What people and Claude said in an event, for searching (not tool calls or their output). */
export function spokenText(kind: string, data: Spoken | null | undefined): string {
  if (kind === 'user_message') return typeof data?.text === 'string' ? data.text : '';
  // A reply the link check sent back that its rewrite replaced (#281) isn't in the chat to jump to.
  if (data?.type !== 'assistant' || data.replaced) return '';
  return (data.message?.content ?? [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** A path as a reader would say it: worktree-relative, $TMPDIR/… for scratch, shared/… for the shared folder. */
export function shortPath(p: string): string {
  return p
    .replace(/^.*\/projects\/\d+\/tickets\/\d+\//, '')
    .replace(/^.*\/projects\/\d+\/tmp\/\d+\//, '$TMPDIR/')
    .replace(/^.*\/projects\/\d+\/shared\/project\//, 'shared/')
    .replace(/^"?\$\{?TMPDIR\}?"?\//, '$TMPDIR/')
    .replace(/"$/, '');
}

/** Files a Bash command writes from a heredoc (`cat > x <<EOF`, `tee x <<EOF`): how most scratch scripts get made. */
export function heredocTargets(cmd: string): string[] {
  const out: string[] = [];
  for (const m of cmd.matchAll(/(?:\bcat\s*>>?|\btee\s+(?:-a\s+)?)\s*("?)([^\s"'<>|;&]+)\1\s*<</g)) out.push(m[2]);
  return out;
}

/** What the index keeps of a closed minion, read from its whole chat: on a worker (`closedTexts`, src/off-thread-reads.ts). */
export type ClosedText = { briefText: string; said: string[]; files: string[] };
export function closedText(db: DatabaseSync, ticketId: number): ClosedText {
  const brief = (db.prepare("SELECT data FROM events WHERE ticket_id = ? AND kind = 'user_message' ORDER BY id LIMIT 1").get(ticketId) as { data: string } | undefined)?.data;
  let briefText = '';
  try {
    briefText = brief ? spokenText('user_message', JSON.parse(brief)) : '';
  } catch {}
  // Its last words: the newest top-level replies (not a Grunt's), newest last, up to SAID_MAX.
  const said: string[] = [];
  let len = 0;
  for (const r of db.prepare("SELECT data FROM events WHERE ticket_id = ? AND kind = 'claude' ORDER BY id DESC LIMIT 400").iterate(ticketId) as Iterable<{ data: string }>) {
    try {
      const d = JSON.parse(r.data);
      if (d.parent_tool_use_id) continue;
      const text = spokenText('claude', d).trim();
      if (!text) continue;
      said.unshift(cut(text, 1500));
      if ((len += text.length) >= SAID_MAX) break;
    } catch {}
  }
  const files = new Set<string>();
  const calls = db
    .prepare(`SELECT json_extract(c.value, '$.name') AS name, json_extract(c.value, '$.input.file_path') AS path, json_extract(c.value, '$.input.command') AS cmd
    FROM events e, json_each(e.data, '$.message.content') c
    WHERE e.ticket_id = ? AND e.kind = 'claude' AND e.data LIKE '%"tool_use"%' AND json_valid(e.data) AND json_extract(c.value, '$.type') = 'tool_use'
      AND (json_extract(c.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'NotebookEdit') OR (json_extract(c.value, '$.name') = 'Bash' AND json_extract(c.value, '$.input.command') LIKE '%<<%'))`)
    .all(ticketId) as { name: string; path: string | null; cmd: string | null }[];
  for (const c of calls) for (const p of c.name === 'Bash' ? heredocTargets(c.cmd ?? '') : c.path ? [c.path] : []) files.add(shortPath(p));
  return { briefText, said, files: [...files] };
}

/**
 * What steps really took against their guesses (#571): working minutes over guessed minutes, summed over the newest
 * `limits.recent` finished steps with a guess. The scheme's own once it has `limits.scheme` of them, else every
 * scheme's, and 1 until there are `limits.least` anywhere. A sum, not the median step's ratio: that undershoots whole
 * plans (progress-estimates-2026-11 report). Here so the read worker can load it (#3156).
 */
export function stepRatio(db: DatabaseSync, projectId: number, limits: { recent: number; scheme: number; least: number; longestMs: number }): number {
  // Across every scheme, CROSS JOIN reads the newest steps off their index and stops. One scheme's is left to SQLite: a
  // quiet one's would walk every scheme's steps looking for enough of its own (#3086).
  const sum = (join: 'JOIN' | 'CROSS JOIN', where: string, ...args: number[]) =>
    db
      .prepare(`SELECT COUNT(*) AS n, SUM(work_ms) AS work, SUM(estimate) AS guess FROM (
      SELECT s.work_ms, s.estimate FROM step_times s ${join} tickets t ON t.id = s.ticket_id WHERE s.estimate IS NOT NULL AND s.work_ms <= ${limits.longestMs} ${where}
      ORDER BY s.finished_at DESC LIMIT ${limits.recent})`)
      .get(...args) as { n: number; work: number | null; guess: number | null };
  const own = sum('JOIN', 'AND t.project_id = ?', projectId);
  const pick = own.n >= limits.scheme ? own : sum('CROSS JOIN', '');
  const ratio = pick.n >= limits.least && pick.guess ? pick.work! / 60_000 / pick.guess : 1;
  return ratio > 0 ? ratio : 1;
}
