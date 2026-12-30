// One open card per audit (#2842; Cara, 2026-12-22: "the main issue I hit today was things like stacked audits that I was
// worried could have conflicting info and needed consolidation"). A schedule's slot waits while an earlier run's card is
// unanswered; a run that starts over one anyway is told to take it in, and its own card replaces it (docs/adr/0057).
import { APP_NAME } from './appname.ts';
import { cardLabel } from './card-label.ts';
import { cardHref } from './card-links.ts';
import type { EventRow, Project, Store } from './db.ts';
import type { App } from './http.ts';
import { pacific } from './pacific.ts';
import { deciding, planKind } from './plan-cards.ts';
import { overCard, type Schedule } from './schedules.ts';

/** "#12 and #14": whose cards these are, each minion once. */
const holders = (store: Pick<Store, 'getTicket'>, cards: EventRow[]) => [...new Set(cards.map((e) => e.ticket_id))].map((id) => `#${store.getTicket(id)?.number}`).join(' and ');

/** What a held slot says, on the Schedules page and in the waiting minion's chat; `WAITING` tells its skip from a gate's. */
export const WAITING = 'Waiting for your answer to';
export const waitLine = (store: Pick<Store, 'getTicket'>, cards: EventRow[]) => `${WAITING} ${holders(store, cards)}; the next run starts after it`;

/** The earlier runs' cards a slot waits on. Not a memory tidy: the next run's tidy replaces it (#2891). */
export const holdingCards = (store: Pick<Store, 'openCardsOfRuns'>, scheduleId: number): EventRow[] => store.openCardsOfRuns(scheduleId).filter((e) => !JSON.parse(e.data).memory);

export type Waiting = { schedule: number; on: string /** whose cards, "#12 and #14" */; text: string; starting: boolean };
/** A schedule whose slot was held for an answer still owed: its line, and whether Run anyway was pressed (its run starts within half a minute). */
export function waiting(store: Pick<Store, 'getTicket' | 'openCardsOfRuns'>, s: Schedule): Waiting | null {
  if (s.held_at === null || s.paused || overCard(s) === 1) return null;
  const cards = holdingCards(store, s.id);
  return cards.length ? { schedule: s.id, on: holders(store, cards), text: waitLine(store, cards), starting: s.over_card === 2 } : null;
}

/** The schedule whose next run waits for an answer on this run's minion, for the line in its chat; null with none. */
export function waitingOn(store: Store, ticketId: number): Waiting | null {
  const s = store.schedules.heldBy(ticketId);
  return s && waiting(store, s);
}

/** The minions a schedule's run waits on, sent again: their chats show the line and Run anyway, or stop showing it. */
export function tellWaiting({ store, runner }: Pick<App, 'store' | 'runner'>, scheduleId: number) {
  for (const id of new Set(store.openCardsOfRuns(scheduleId).map((e) => e.ticket_id))) runner.broadcastTicket(id);
}

/** What a plain question card or choices page holds; any other field (a ship go, a job, a secret, a start's cost) is a card with its own way out. */
const PLAIN = new Set(['id', 'questions', 'doc', 'to', 'mergeable', 'stayOpen']);
/** A card a run puts its findings on: a plain question card, a choices page or a plan. Only these take in, or give way to, another run's. */
export function findingsCard(kind: string, data: Record<string, unknown>): boolean {
  return kind === 'plan' ? planKind(data) === 'plan' : Object.keys(data).every((k) => PLAIN.has(k));
}

/** What a run's brief says about earlier runs' unanswered cards (`old`), or null with none. `number`: the run's own minion. */
export function oldCardsBrief(store: Pick<Store, 'getTicket'>, old: EventRow[], number: number, smallBugs: Project['small_bugs']): string | null {
  if (!old.length) return null;
  const line = (e: EventRow) => {
    const t = store.getTicket(e.ticket_id)!;
    const data = JSON.parse(e.data);
    const asks = data.doc ? `its choices page is ${data.doc.path}` : ((data.questions ?? []) as { options?: { label?: string }[] }[]).flatMap((q) => (q.options ?? []).map((o) => o.label ?? '')).join('; ');
    return `- #${t.number}, posted ${pacific(e.created_at)}: [${cardLabel(e.kind, data)}](${cardHref(t, e.id)})${asks ? ` (${asks.slice(0, 600)})` : ''}`;
  };
  return [
    'Earlier runs of this schedule still have cards nobody has answered. People get one card for it, not several to compare, so yours takes these in, whatever the brief above says about ending with no card:',
    ...old.map(line),
    'Read each one with read_minion, and the report and handoff files it names. Re-check every finding on them against main as it is now. Put what still holds on your one card beside your own findings, reusing its handoff file (bring it up to date if it went stale), and say on the card what you dropped and why: fixed, or no longer true. Where two runs disagree, your newer check wins, and the card says so.' +
      (smallBugs === 'start' ? " A small low-risk bug among them (your prompt's rule) gets no option: send a handoff of its own to your Taskmaster with `need: start`, and the card only says it was started." : ''),
    `The moment you post a question card, a choices page or a plan, those cards close as "Replaced by #${number}", so post one only once it is whole, never a question halfway. If you found nothing new, still post it for what holds. If nothing holds any more, post a card saying what you dropped and why, so the old ones close too. If you post no card, they stay open.`,
  ].join('\n');
}

/**
 * The minion a schedule's run started posted its card: the earlier runs' cards its brief named close as "Replaced by #N".
 * Only those, so a card nobody told it about never closes. One a person is answering right now is left to their answer.
 */
export function replaceOldCards(app: App, ticketId: number) {
  const { store, runner } = app;
  const taken = new Set(store.schedules.takenBy(ticketId));
  if (!taken.size) return;
  const me = store.getTicket(ticketId)!;
  const at = Date.now();
  const told = new Set<number>();
  for (const id of taken) {
    const e = store.getEvent(id);
    if (!e || deciding.has(id) || !store.openCardsOf(e.ticket_id).some((o) => o.id === id)) continue;
    const card = JSON.parse(e.data);
    if (e.kind === 'plan') {
      const settled = { status: 'superseded', at, into: me.number };
      store.setEventData(id, { ...card, ...settled });
      runner.emit(e.ticket_id, 'plan_result', { id: card.id, ...settled });
    } else {
      const settled = { at, into: me.number };
      store.setEventData(id, { ...card, settled });
      runner.emit(e.ticket_id, 'question_result', { id: card.id, settled });
    }
    told.add(e.ticket_id);
  }
  for (const id of told) {
    // Its card was all it waited on: the note would still say "needs a pick". Complete closes it once a member has seen it.
    const t = store.getTicket(id)!;
    if (t.status !== 'running' && (t.state === 'ready' || t.state === null) && !store.openCardsOf(id).length) store.updateTicket(id, { state: 'complete', note: `replaced by #${me.number}` });
    // Held, so it costs no turn: whoever writes in that chat next reaches a minion that knows its card is gone.
    runner.leaveMail(id, APP_NAME, `Your card was replaced by #${me.number}'s: the schedule's newer run took its findings in. Nothing was answered and this is not a go.`);
    runner.broadcastTicket(id);
  }
}
