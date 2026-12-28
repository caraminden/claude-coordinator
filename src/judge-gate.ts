// The fresh-judge gate (#3000): work that isn't code is read by an agent with its own context before a person relies on
// it. Cara, 2026-12-27: "we should use new agents with different context to judge a minions work" and "We should do this
// not just for code, for all kinds of work, right?" Code has its own gate (review-gate.ts). Every scheme; the rule people
// and minions read is kit/skills/critique/references/fresh-judge.md, the line and its numbers docs/adr/0066.
import { stat } from 'node:fs/promises';
import { basename, extname, relative } from 'node:path';
import type { ContentBlock } from './claude-events.ts';
import { isCodexModel } from './codex.ts';
import type { Store, Ticket } from './db.ts';
import { GEMINI_MODELS } from './gemini.ts';
import { HttpError, type App } from './http.ts';
import { failed, runsReview, words } from './review-gate.ts';
import { offSkills } from './skills.ts';

type Row = { type?: string; model?: string; parent_tool_use_id?: string | null; message?: { content?: unknown } };
/** One judge a minion ran: what it was, its brief, and whether it reported, is still going, or couldn't run (`why`). */
export type JudgeRun = { agent: string; brief: string; end: 'back' | 'running' | 'failed'; why?: string /** The event that started it. */; at: number };

type Minion = Pick<Ticket, 'id' | 'project_id' | 'kind' | 'cwd' | 'created_at' | 'model' | 'last_model'>;

const JUDGE = /(?:^|:)(critic|fresh-eyes|reviewer)$/;
/** States that say the work isn't handed over yet. */
const UNDERWAY = new Set(['outside', 'sealed', 'parked', 'blocked', 'pending-deploy']);
/** Minions whose pictures, clips and sound are the work; anyone else's are proof of it. */
const MAKERS = new Set(['art', 'design', 'ideation']);
const MEDIA = /^\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|mp3|wav|ogg)$/;
const LIMIT = /usage limit|rate limit|hit your .{0,20}limit|overloaded|API Error/i;

const blocks = (e: Row) => (Array.isArray(e.message?.content) ? e.message.content : []) as ContentBlock[];
/** A judge's whole answer is Claude's own word that it couldn't run. */
const stopped = (s: string) => s.length < 600 && LIMIT.test(s);
const firstLine = (s: string) => s.trim().split('\n')[0].slice(0, 160);

/** What starts a command without being it: `timeout 560`, `nohup`, `bash <script>`, `NAME=value` (also on its own, unless its value is a `$(...)`). */
const LAUNCHERS = /(^|[;&|(\n]\s*)(?:(?:timeout(?: -\S+| [\d.]+[smhd]?)+|nohup|setsid(?: -\S+)*|time|env|(?:ba)?sh|\w+=(?:"(?:(?!\$\()[^"\n])*"|'[^'\n]*'|[^\s"'();&|])*)(?: +|(?=[;&|\n)]|$)))+/g;

/** Whether a command runs an outside review, as either CLI's turn stores it. */
const judges = (command: string) => {
  // Codex stores every command as its shell's: /bin/sh -lc '<command>'.
  const shell = /^\S*sh -l?c (["'])([\s\S]*)\1$/.exec(command);
  const own = !shell ? command : shell[1] === '"' ? shell[2].replace(/\\(["$`\\])/g, '$1') : shell[2].replace(/'\\''/g, "'");
  // A | or ( in a quoted search pattern isn't the shell's; one in "$(...)" is.
  const bare = own
    .trim()
    .replace(/"[^"\n]*"|'[^'\n]*'/g, (q) => (/[;&|(]/.test(q) && !q.includes('$(') ? '""' : q))
    .replace(LAUNCHERS, '$1');
  return runsReview(bare, 'codex') || runsReview(bare, 'gemini');
};

/** The judges this minion ran, oldest first, from its stored chat. A Codex or Gemini turn has no Grunts: its outside review command is its judge. */
export function judgeRuns(store: Store, ticket: Pick<Minion, 'id' | 'model' | 'last_model'>): JudgeRun[] {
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
        else if (outside && judges(command)) runs.set(b.id, { agent: 'outside', brief: command, end: 'running', at: id });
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

/** What a hand-over needs: nothing, a line in the chat saying no judge read it, or a refusal. */
export type Judged = { refusal?: string; note?: string /** With a reply's refusal: the names of the work it is about. */; files?: string };

/** The check off: a scheme whose people switched the critique skill off, and a Taskmaster's chat. */
const off = (store: Store, ticket: Minion) => ticket.kind === 'coordinator' || offSkills(store.getProject(ticket.project_id)!).includes('critique');

/** The verdict on work some of the minion's judges could have read: one back passes, one that couldn't run passes with a note. */
function settle(runs: JudgeRun[], what: string, how: string): Judged {
  if (runs.some((r) => r.end === 'back')) return {};
  if (runs.some((r) => r.end === 'running')) return { refusal: `The fresh judge of ${what} is still reading: wait for its report, fix or show what it finds, then hand it over.` };
  const failed = runs.at(-1);
  if (failed) return { note: `No fresh judge read ${what} before it was handed over: the judge couldn't run (${failed.why || 'no reason given'}).` };
  return {
    refusal: `No fresh judge has read ${what}. Work a person reads or decides from is read first by an agent with its own context (Cara, 2026-12-27: "for all kinds of work"). ${how} Fix what it finds or list it in your reply as still open, then hand the work over: any verdict lets it through, and so does a judge that can't run. The rule: citadel:critique, references/fresh-judge.md.`,
  };
}

/** Which judge to run on the person's own words: fresh-eyes, or the critic where a scheme has fresh eyes off. */
function wordsJudge(store: Store, ticket: Minion): string {
  const eyes = store.reviews.kit(ticket.project_id, 'fresh-eyes');
  return eyes && !eyes.enabled ? 'citadel:critic' : 'citadel:fresh-eyes';
}

const isGemini = (model: string | null | undefined) => GEMINI_MODELS.some(([id]) => model?.startsWith(id));

/** A Codex or Gemini turn has no Grunts: its outside review is its judge. */
const outsider = (ticket: Pick<Minion, 'model' | 'last_model'>): string | null => {
  const model = ticket.last_model ?? ticket.model;
  return isCodexModel(model) ? 'citadel-codex-review' : isGemini(model) ? 'citadel-gemini-review' : null;
};

/** What to run, with `gives` for the work the brief names. */
function run(store: Store, ticket: Minion, first: string, gives: string): string {
  const own = outsider(ticket);
  const brief = `gives ${gives} and the person's own words, not your reasons`;
  if (own) return `${first} Run \`${own} < <brief file>\` with a brief that ${brief}.`;
  return `${first} Start a ${wordsJudge(store, ticket)} Grunt in the foreground whose brief ${brief}; a scheme critic marked \`creative:\` that covers it runs too, and Codex or Gemini as an extra when its review's --check prints ready.`;
}

/** The brief names this very file: "mypage.html" doesn't name "page.html". */
const names = (brief: string, file: string) =>
  brief
    .split(file)
    .slice(0, -1)
    .some((before) => !/[\w.-]$/.test(before));
const named = (runs: JudgeRun[], path: string) => runs.filter((r) => r.agent === 'outside' || names(r.brief, basename(path)));

/** A choices page about to go on a card. One already on a card in this chat was handed over before. */
export function pageCheck(store: Store, ticket: Minion, path: string): Judged {
  if (off(store, ticket) || store.eventsOfKinds(ticket.id, ['question']).some((e) => JSON.parse(e.data).doc?.path === path)) return {};
  return settle(named(judgeRuns(store, ticket), path), basename(path), run(store, ticket, "Have it read against the person's own words.", path));
}

/** A propose_plan card's own fields: a memory, machine or instructions edit is kept as a plan too, with a field of its own. */
const PLAN_KEYS = new Set(['id', 'summary', 'plan', 'to', 'status', 'by', 'at']);

/** A plan about to go on a card: the first one, or a new one after an approved plan. A revision answers a person's notes on a plan already read. */
export function planCheck(store: Store, ticket: Minion): Judged {
  if (off(store, ticket)) return {};
  const before = store
    .eventsOfKinds(ticket.id, ['plan'])
    .map((e) => ({ id: e.id, card: JSON.parse(e.data) as { status?: string } }))
    .filter((p) => Object.keys(p.card).every((k) => PLAN_KEYS.has(k)))
    .at(-1);
  if (before && before.card.status !== 'approved') return {};
  const read = judgeRuns(store, ticket).filter((r) => r.at > (before?.id ?? 0) && (r.agent === 'outside' || (r.agent !== 'reviewer' && /plan/i.test(r.brief))));
  return settle(read, 'this plan', run(store, ticket, "Save the plan to a file named plan-<what>.md, then have it read against the person's own words.", 'its path'));
}

/** Pictured options about to go on a question card: takes to pick from. A sheet or folder can stand for them, so any judge of the minion's counts. */
export function picturesCheck(store: Store, ticket: Minion): Judged {
  if (off(store, ticket)) return {};
  return settle(
    judgeRuns(store, ticket).filter((r) => r.agent !== 'reviewer'),
    "this card's pictures",
    run(store, ticket, "Have them read against the person's own words.", "the pictures' paths"),
  );
}

/** The linked files that are this minion's own new work, which a person is about to read. `since` is when this turn began. */
async function deliverables(store: Store, ticket: Minion, files: string[], since: number): Promise<string[]> {
  const type = (store.db.prepare("SELECT p.value FROM properties p JOIN property_keys k ON k.id = p.key_id WHERE k.key = 'type' AND p.target_type = 'minion' AND p.target_id = ?").get(ticket.id) as { value: string } | undefined)?.value ?? '';
  const before = store.db.prepare('SELECT 1 FROM artifacts WHERE ticket_id = ? AND path IN (?, ?) AND created_at < ?');
  const kept = files.filter((f) => {
    const ext = extname(f).toLowerCase();
    if (!(['.md', '.html', '.pdf', '.docx', '.pptx'].includes(ext) || (MEDIA.test(ext) && MAKERS.has(type)))) return false;
    // A handoff is a brief for a minion (citadel:briefing), not work a person relies on.
    return !f.includes('/handoffs/') && !before.get(ticket.id, f, relative(ticket.cwd, f), since);
  });
  const at = await Promise.all(
    kept.map((f) =>
      stat(f).then(
        (s) => s.mtimeMs,
        () => 0,
      ),
    ),
  );
  return kept.filter((_, i) => at[i] >= ticket.created_at); // older: someone else's, linked for reference
}

/** A reply about to end a turn: the documents it hands over. `state` is its status line's, or the minion's own. */
export async function replyCheck(store: Store, ticket: Minion, files: string[], state: string | null, since: number): Promise<Judged> {
  if (UNDERWAY.has(state ?? '') || off(store, ticket)) return {};
  const mine = await deliverables(store, ticket, files, since);
  if (!mine.length) return {};
  const all = judgeRuns(store, ticket);
  const runs = all.filter((r) => r.agent !== 'reviewer');
  // A document in the worktree ships, so the change's own reviewer read it. Pictures reach a critic on a sheet, under another name.
  const judges = (f: string) => (MEDIA.test(extname(f).toLowerCase()) ? runs : f.startsWith(`${ticket.cwd}/`) && all.some((r) => r.agent === 'reviewer' && r.end === 'back') ? all.filter((r) => r.agent === 'reviewer') : named(runs, f));
  const open = mine.map((f) => ({ f, v: settle(judges(f), basename(f), '') })).filter((x) => x.v.refusal || x.v.note);
  if (!open.length) return {};
  const refused = open.filter((x) => x.v.refusal);
  if (!refused.length) return { note: open.map((x) => x.v.note).join('\n') };
  const paths = refused.map((x) => x.f);
  const names = paths.map((p) => basename(p)).join(', ');
  const waiting = refused.find((x) => judges(x.f).some((r) => r.end === 'running'));
  if (waiting) return { refusal: waiting.v.refusal, files: names };
  const how = outsider(ticket)
    ? run(store, ticket, 'Have it read first.', paths.join(', '))
    : `Start a fresh Grunt in the foreground whose brief gives ${paths.join(', ')} and the ask in the person's own words, not your reasons: for a report, citadel:critic with the kit's rubrics/grounded-claims.md and the sources; for a design, mock, plan or piece, ${wordsJudge(store, ticket)}, and the scheme's \`creative:\` critic when it has one. Codex or Gemini reads it too when its review's --check prints ready.`;
  return { ...settle([], names, how), files: names };
}

/** The chat line when a reply went out unjudged after its one send-back. */
export const unjudgedNote = (files: string) => `No fresh judge read ${files} before it was handed over.`;

/** Says in the chat, once a turn, that work went out with no judge's read. */
export function sayUnjudged(app: App, ticket: Pick<Ticket, 'id'>, text: string) {
  const since = app.runner.turnStartedAt(ticket.id) ?? 0;
  if (!app.store.eventsOfKinds(ticket.id, ['note']).some((e) => e.created_at >= since && JSON.parse(e.data).text === text)) app.runner.emit(ticket.id, 'note', { text });
}

/** Refuses a card whose work no judge has read, or says in the chat that its judge couldn't run. */
export function judgedFirst(app: App, ticket: Pick<Ticket, 'id'>, v: Judged) {
  if (v.refusal) throw new HttpError(409, `Not posted: ${v.refusal}`);
  if (v.note) sayUnjudged(app, ticket, v.note);
}
