// The fresh-judge gate (#3000): work that isn't code is read by an agent with its own context before a person relies on
// it. Cara, 2026-12-27: "we should use new agents with different context to judge a minions work" and "We should do this
// not just for code, for all kinds of work, right?" Code has its own gate (review-gate.ts). Every scheme; the rule people
// and minions read is kit/skills/critique/references/fresh-judge.md, the line and its numbers docs/adr/0066.
import { stat } from 'node:fs/promises';
import { basename, extname, relative } from 'node:path';
import { type JudgeRun, outsider } from './chat-reads.ts';
import type { Store, Ticket } from './db.ts';
import { HttpError, type App } from './http.ts';
import { readOff } from './off-thread-reads.ts';
import { offSkills } from './skills.ts';

type Minion = Pick<Ticket, 'id' | 'project_id' | 'kind' | 'cwd' | 'created_at' | 'model' | 'last_model'>;

/** States that say the work isn't handed over yet. */
const UNDERWAY = new Set(['outside', 'sealed', 'parked', 'blocked', 'pending-deploy']);
/** Minions whose pictures, clips and sound are the work; anyone else's are proof of it. */
const MAKERS = new Set(['art', 'design', 'ideation']);
const MEDIA = /^\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|mp3|wav|ogg)$/;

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

/** judgeRuns off the server's thread, once what this turn just wrote is there to read: it goes through the whole chat. */
async function judged(store: Store, ticket: Minion): Promise<JudgeRun[]> {
  await store.allWritten();
  const { id, model, last_model } = ticket;
  return readOff(store.db, 'judgeRuns', { ticket: { id, model, last_model } });
}

/** A choices page about to go on a card. One already on a card in this chat was handed over before. */
export async function pageCheck(store: Store, ticket: Minion, path: string): Promise<Judged> {
  if (off(store, ticket) || store.eventsOfKinds(ticket.id, ['question']).some((e) => JSON.parse(e.data).doc?.path === path)) return {};
  return settle(named(await judged(store, ticket), path), basename(path), run(store, ticket, "Have it read against the person's own words.", path));
}

/** A propose_plan card's own fields: a memory, machine or instructions edit is kept as a plan too, with a field of its own. */
const PLAN_KEYS = new Set(['id', 'summary', 'plan', 'to', 'status', 'by', 'at']);

/** A plan about to go on a card: the first one, or a new one after an approved plan. A revision answers a person's notes on a plan already read. */
export async function planCheck(store: Store, ticket: Minion): Promise<Judged> {
  if (off(store, ticket)) return {};
  const before = store
    .eventsOfKinds(ticket.id, ['plan'])
    .map((e) => ({ id: e.id, card: JSON.parse(e.data) as { status?: string } }))
    .filter((p) => Object.keys(p.card).every((k) => PLAN_KEYS.has(k)))
    .at(-1);
  if (before && before.card.status !== 'approved') return {};
  const read = (await judged(store, ticket)).filter((r) => r.at > (before?.id ?? 0) && (r.agent === 'outside' || (r.agent !== 'reviewer' && /plan/i.test(r.brief))));
  return settle(read, 'this plan', run(store, ticket, "Save the plan to a file named plan-<what>.md, then have it read against the person's own words.", 'its path'));
}

/** Pictured options about to go on a question card: takes to pick from. A sheet or folder can stand for them, so any judge of the minion's counts. */
export async function picturesCheck(store: Store, ticket: Minion): Promise<Judged> {
  if (off(store, ticket)) return {};
  return settle(
    (await judged(store, ticket)).filter((r) => r.agent !== 'reviewer'),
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
  const all = await judged(store, ticket);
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
