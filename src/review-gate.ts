// The review gate (#1938): a ship is handed off only once a reviewer has read it. Josh, 2026-11-25, on #1938's card,
// picked "Refuse every one": "It's ok for no human to review, but we should ALWAYS have at least minion reviews". Until
// then a hook only logged it, and 204 of 326 low ships over four days went out with no reviewer at all.
// Every scheme that ships with hand_off_land or the land tool; a pull-request ship never passes here.
// Since #2999 (Cara, 2026-12-27, "we should use new agents with different context to judge a minions work") what was
// written after that review needs a new reader too, once it is more than LATE_LINES: docs/adr/0067.
import { execFile } from 'node:child_process';
import { isCodexModel } from './codex.ts';
import { LATE_LINES_SINCE } from './db-keys.ts';
import type { Store } from './db.ts';
import { GEMINI_MODELS } from './gemini.ts';
import { gitOut } from './git.ts';
import { defaultBranch } from './release-targets.ts';
import { parseShipNote } from './ship-risk.ts';
import { offSkills } from './skills.ts';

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
  // shortcut: a run agy left going in the background (no exit line) counts as failed; check on a real Gemini review.
  if (kind !== 'grunt' && /^citadel-(?:codex|gemini)-review: failed \(/m.test(text)) return true;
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
export function reviewsSinceShip(store: Store, ticketId: number): { read: number | null; codexFailed: boolean } {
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

/** More lines than this changed since the last review need a new reader: a starting value, from the "about 50" of the option Cara said yes to (docs/adr/0067). */
const LATE_LINES = 50;
/** Files nobody writes by hand. Tests do count: a fix that loosens one is what a second reader is for. */
const GENERATED = ['*.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml'].map((f) => `:(exclude,glob)**/${f}`).concat(':(exclude,attr:linguist-generated)', ':(exclude,attr:linguist-generated=true)');

/**
 * The lines added and removed on the branch at `cwd` since `at` (ms), and the tree they are counted from: the branch as it
 * was then, with what it has since taken from its base merged in, so a rebase, a merge or a squash counts nothing. The
 * branch's reflog says where it was. Null when git can't say (a branch made anew since, a git error).
 * A build's own ship counts its feeders' later merges: each had a reviewer, but none read them with the rest.
 */
async function linesSince(cwd: string, at: number, base: string): Promise<{ lines: number; from: string } | null> {
  const branch = await gitOut(['symbolic-ref', '-q', 'HEAD'], cwd);
  let was: string | undefined;
  // HEAD's own log for a branch started after the review; the branch's first, as it outlives a worktree made again.
  for (const ref of [branch, 'HEAD']) {
    const log = ref && (await gitOut(['log', '-g', '--format=%H %gd', '--date=unix', ref, '--'], cwd));
    // Its times are whole seconds, so a commit counts from the end of its second.
    was = (log || '')
      .split('\n')
      .find((l) => (Number(/@\{(\d+)\}$/.exec(l)?.[1] ?? Infinity) + 1) * 1000 <= at)
      ?.split(' ')[0];
    if (was) break;
  }
  // Origin's copy too, where a minion has rebased onto that and the local one lags: git takes the nearer.
  const theirs = `origin/${base.replace(/^(refs\/heads|origin)\//, '')}`;
  const onto = was && ((await gitOut(['merge-base', 'HEAD', base, theirs], cwd)) || (await gitOut(['merge-base', 'HEAD', base], cwd)));
  if (!was || !onto) return null;
  // It exits 1 on a conflict, with the tree still made: the two sides between markers.
  const merge = ['-c', 'merge.conflictStyle=merge', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', was, onto];
  const [from, ...conflicts] = await new Promise<string[]>((done) => execFile('git', merge, { cwd, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => done(err && err.code !== 1 ? [] : out.split('\0').filter(Boolean))));
  const stat = from && (await gitOut(['diff', '--numstat', '-z', '-M', from, 'HEAD', '--', '.', ...GENERATED], cwd));
  if (!from || stat == null) return null;
  let lines = 0;
  // A renamed file's row ends at the tab, its two names after it; a binary file counts "-".
  for (const [, added, removed, name] of stat.matchAll(/(?:^|\0)(\d+)\t(\d+)\t([^\0]*)/g)) {
    // shortcut: in a file whose rebase conflicted only lines neither side had count, so what was only deleted there doesn't.
    lines += Number(added) + (conflicts.includes(name) ? 0 : Number(removed));
  }
  return { lines, from };
}

/** A ship's refusal for having no review, or too much written since it, or null. Not a build's take-in of main, nor a scheme whose people switched the review off. */
export async function reviewRefusal(store: Store, ticket: { id: number; project_id: number; cwd?: string | null }, args: string[], go = false): Promise<string | null> {
  if (args.includes('--full')) return null;
  const pre = store.reviews.kit(ticket.project_id, 'pre-ship-review');
  const project = store.getProject(ticket.project_id);
  if ((pre && !pre.enabled) || (project && offSkills(project).includes('self-review'))) return null;
  // Set by the first ship after this went live, so one reviewed before that isn't sent back for a rule its minion never saw.
  const since = store.getSetting<number>(LATE_LINES_SINCE) ?? Date.now();
  store.setSetting(LATE_LINES_SINCE, since);
  const { read, codexFailed } = reviewsSinceShip(store, ticket.id);
  // A Codex or Gemini turn that tried and couldn't be reviewed has no other reviewer, so a person decides.
  if (codexFailed && go) return null;
  if (read !== null) {
    const late = read >= since && ticket.cwd ? await linesSince(ticket.cwd, read, args[0] === '--into' ? `refs/heads/${args[1]}` : ((await defaultBranch(ticket.cwd)) ?? 'main')) : null;
    if (!late || late.lines <= LATE_LINES) return null;
    return `Not handed off: ${late.lines} lines changed since the last review began, more than ${LATE_LINES}, and only you have read them (tests count, and so does what wasn't committed when it began; lockfiles and what your base brought in don't). Have a new reviewer read just those: \`git diff ${late.from.slice(0, 12)} HEAD\` in your worktree shows them. Start one citadel:reviewer Grunt in the foreground, not an earlier one resumed, its description starting "Re-read" and its brief saying the change is that diff, not main...HEAD (on a Codex turn, citadel-codex-review with that brief; on a Gemini turn, citadel-gemini-review; when that fails, ask a person with a ship card and name their go). Fix what is real and hand off again: up to ${LATE_LINES} more lines ship without another (self-review skill, section 3, "Re-read")`;
  }
  return `Not handed off: no reviewer has read this change. Every ship is reviewed first, whatever its size or risk (Josh, 2026-11-25: "we should ALWAYS have at least minion reviews"). Run citadel:self-review: start its citadel:reviewer Grunt in the foreground; one in the background or resumed with SendMessage counts only once its report is back, \`Risk:\` line included, after reading the change, and a review from before your last ship never does, even for a one-line fix (on a Codex turn, citadel-codex-review; on a Gemini turn, citadel-gemini-review; when that fails, ask a person with a ship card and name their go), fix what is real, then hand off again. Opening the skill is not a review; a fix of more than ${LATE_LINES} lines after the review needs a new reviewer, and once the hand-off is armed, end your turn: a turn of yours after that disarms it`;
}
