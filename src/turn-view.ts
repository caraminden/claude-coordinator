// A minion as the API shows it, one and a list's rows: moved out of runner.ts (#2866, ADR 0024), which keeps `view()` and
// `views()` as one-line calls. It takes what it needs from the Runner as `TurnViewDeps`; what it reads from memory comes
// through `live()`, which stays in runner.ts (src/reader-live.ts posts it to the reader threads).
import { lines } from './approvals.ts';
import type { Store, Ticket } from './db.ts';
import type { FreshState } from './fresh.ts';
import { loopHolds } from './minion-relay.ts';
import { queueKey, type MinionQueue } from './minion-queue.ts';
import type { PlanUsage } from './plan-usage.ts';
import { previewKey } from './previews.ts';
import { budgetKey, startHoldKey } from './minion-budget.ts';
import { sleepKey, type Sleep } from './needs.ts';
import { readScope } from './read-scope.ts';
import { LIMIT_RESUMES, type Resumes } from './resumes.ts';
import type { Runner } from './runner.ts';
import { waitingOn } from './schedule-cards.ts';
import { guessWindow } from './stream-events.ts';
import { contextKey, freshKey, windowKey } from './turn-keys.ts';
import { turnSettings } from './turn-launch.ts';
import type { TurnProgress } from './turn-progress.ts';
import type { TurnSpend } from './turn-spend.ts';
import { offeredMachineNames } from './turn-tools.ts';
import { shipPrepKey } from './waits-on.ts';

/** What a list's rows share: each thing they all read is read once, and every row's properties in one query. */
export type ListRead = { once: <T>(key: string, read: () => T) => T; properties: Record<string, string | number | string[]> };

/** What showing a minion needs from the Runner. */
export interface TurnViewDeps {
  store: Store;
  queue: MinionQueue;
  resumes: { limit: Pick<Resumes['limit'], 'all'> };
  turnProgress: Pick<TurnProgress, 'stepRatio'>;
  turnSpend: Pick<TurnSpend, 'budgetView'>;
  planUsage: Pick<PlanUsage, 'payerView'>;
  live: Runner['live'];
  onLive: Runner['onLive'];
  queued: Runner['queued'];
  heldMail: Runner['heldMail'];
  cardLinks: Runner['cardLinks'];
}

/**
 * view() for a list's rows (#1029): what rows share (the scheme, the waits, the people) is read once, and every
 * row's properties in one query. Read per row, Citadel's ~1,000 dismissed minions held the server 0.4 s a page load.
 */
export function minionViews<V>(store: Store, queue: MinionQueue, view: (ticket: Ticket, list: ListRead) => V, tickets: Ticket[]): V[] {
  // In one read scope (src/read-scope.ts, #1527): what every row reads per minion comes in one query per kind, and what
  // they all read (the chains, the waits, the people) is read once, so the count stops growing with the list.
  return readScope(store.db, () => {
    const memo = new Map<string, unknown>();
    const once = <T>(key: string, read: () => T): T => (memo.has(key) ? memo.get(key) : (memo.set(key, read()), memo.get(key))) as T;
    const ids = tickets.map((t) => t.id);
    const properties = store.props.forTargets('minion', ids);
    const open = tickets.filter((t) => t.status !== 'closed');
    store.warmSettings(tickets.flatMap((t) => [queueKey(t.id), previewKey(t.id), contextKey(t.id), windowKey(t.id), freshKey(t.id), sleepKey(t.id), budgetKey(t.id), startHoldKey(t.id), shipPrepKey(t.id)]));
    store.warmTurnTotals(ids);
    store.warmTouches(open);
    store.warmEvents(open.flatMap((t) => queue.heldMail(t.id).flatMap((m) => m.id ?? [])));
    for (const pid of new Set(open.map((t) => t.project_id)))
      store.warmOpenCards(
        pid,
        open.filter((t) => t.project_id === pid).map((t) => t.id),
      );
    return tickets.map((t) => view(t, { once, properties: properties.get(t.id)! }));
  });
}

/** A ticket as the API shows it: plus queued messages and its task-list steps. */
export function minionView(d: TurnViewDeps, ticket: Ticket, list?: ListRead) {
  const once = list?.once ?? (<T>(_key: string, read: () => T) => read());
  const project = once(`project:${ticket.project_id}`, () => d.store.getProject(ticket.project_id));
  const waits = once(LIMIT_RESUMES, () => d.resumes.limit.all()).find((w) => w.ticket === ticket.id) ?? null;
  const limit = waits && d.queue.triesNow(ticket.id) ? null : waits; // a person's message goes before the reset
  const closed = ticket.status === 'closed';
  // What steps took against their guesses (#571), which both bars scale the guesses by.
  const ratio = closed ? 1 : once(`ratio:${ticket.project_id}`, () => d.turnProgress.stepRatio(ticket.project_id));
  const live = d.live(ticket, ratio);
  d.onLive(ticket.id, live);
  const { asks, in_line: _inLine, ...shown } = live;
  const away = shown.worker_wait?.machine;
  const cards = closed ? [] : d.store.openCardsOf(ticket.id);
  // Who is still in the scheme and their names, read once per list (#1449).
  const props = list?.properties ?? d.store.props.forTarget('minion', ticket.id);
  const user = (id: number) => once(`user:${id}`, () => d.store.getUser(id));
  const hears = (id: number, pid: number) => once(`hears:${id}:${pid}`, () => d.store.hearsScheme(id, pid, user(id)));
  const nameOf = (id: number | null) => (id == null ? null : (user(id)?.name ?? null));
  return {
    // A wait's held messages stay in the queue (src/minion-queue.ts): they go into its resume.
    ...ticket,
    replies: ticket.replies ? (JSON.parse(ticket.replies) as string[]) : [],
    queued: d.queued(ticket.id),
    held_ids: [...(d.queue.get(ticket.id).paused ?? []), ...d.queue.heldMail(ticket.id)].flatMap((m) => m.id ?? []),
    queued_ids: [...d.queue.refused(ticket.id), ...d.queue.msgs(ticket.id)].flatMap((m) => m.id ?? []),
    ...shown,
    // The status from the live turn and the row together, never the row alone: the row's write waits in the queue
    // (src/db-writer.ts), so under load this called a minion idle whose turn had already started -- and a turn's
    // token, minted at that start, is the only one that still works, so anything acting on "idle, nothing queued"
    // got 401s from it (#1618). Combined here, not in live(), so a reader's own fresh row still has the say once the
    // turn has ended (its copy of live() is posted on each broadcast, src/reader-live.ts).
    status: shown.turn_live || (shown.worker_wait && !away) ? 'running' : ticket.status,
    ...(shown.starting ? { last_activity: 'Starting…' } : {}),
    ...(shown.machine_away ? { last_activity: shown.machine_away } : {}),
    // One that waits for the computer it is marked for is stuck outside: blocked, with what it waits for (Build 7 T4).
    ...(away && !shown.turn_live ? { state: 'blocked' as const, note: `Waiting for ${away.name}: ${away.why}` } : {}),
    // One whose needs no place has (machine needs N3): blocked, "waits: no machine has cargo", until a place says yes.
    ...(!away && !shown.turn_live && shown.needs_blocked ? { state: 'blocked' as const, note: shown.needs_blocked } : {}),
    // Messages the loop guard holds for a person's Continue (#1067), for the row's badge and the chat's held-mail card.
    loop_hold: closed ? null : (once('loop-holds', () => loopHolds(d.store)).get(ticket.id) ?? null),
    held_mail: d.heldMail(ticket),
    // When it resumes by itself after the usage limit, if it waits for that.
    limit_resume_at: limit?.at ?? null,
    // With several accounts all limited, each one's reset (#819), for the banner.
    limit_accounts: limit?.accounts ?? null,
    // When its oldest question or plan card still waiting on a person was posted.
    pending_card_at: cards[0]?.created_at ?? null,
    schedule_waits: cards.length ? waitingOn(d.store, ticket.id) : null, // its schedule's next run waits for its card's answer (#2842)
    // Its cards waiting on people with the links that open them, for read_ticket and list_tickets (#400).
    open_cards: d.cardLinks(ticket, false, cards, asks),
    properties: props,
    // Who touched it and hasn't left (#919): their Taskmasters hear its updates; the page offers them Leave.
    touched: ticket.kind === 'ticket' && !closed ? d.store.touchedBy(ticket, props, hears) : [],
    // Whose its cards are (#1449: the owner's once its assignee left the scheme), as push and Needs you count it; null for anyone's.
    assignee: ticket.kind === 'ticket' ? nameOf(d.store.minionPerson(ticket, 'assigned', props, hears)) : null,
    preview: !!d.store.getSetting(previewKey(ticket.id)),
    // Asleep (#1636): when and who, for the header's Wake, the list's moon and list_tickets; a Taskmaster never sleeps.
    asleep: closed || ticket.kind !== 'ticket' ? null : d.store.getSetting<Sleep>(sleepKey(ticket.id)),
    // What its turns have cost so far, at API prices.
    cost: d.store.ticketCost(ticket.id),
    // What its kind of work usually costs and its two marks (#1114), for the minion page's "$X of about $Y".
    budget: ticket.kind === 'ticket' && !closed ? d.turnSpend.budgetView(ticket, list?.properties) : null,
    // The server login's part of it, the share of its weekly limit the minions list shows (#468 S05-3).
    host_cost: d.store.ticketCost(ticket.id, true),
    // What its tools booked (#2977), part of `cost`: no plan's weekly meter covers it.
    tool_cost: d.store.ticketBooked(ticket.id),
    // Whose Claude plan its last turn ran on (the minion's chip), and what re-reading its context costs a new payer.
    payer: once(`payer:${ticket.person_id}`, () => d.planUsage.payerView(ticket.person_id, user)),
    context_tokens: d.store.getSetting<number>(contextKey(ticket.id)),
    context_window: d.store.getSetting<number>(windowKey(ticket.id)) ?? guessWindow(ticket.model || ticket.last_model),
    // When its last turn ended, for the composer's cold-wake hint (#413).
    last_turn_end: d.store.lastTurnEnd(ticket.id),
    // A Taskmaster's fresh start under way (#406), which hides the chat's Fresh session button.
    fresh_pending: !!d.store.getSetting<FreshState>(freshKey(ticket.id)),
    // What "Default" means in the composer: the effort a turn gets when the ticket has none of its own.
    default_effort: turnSettings({ ...ticket, effort: null }, project ?? { default_effort: '' }).effort,
    // What the composer's Tools menu offers a minion: the scheme's optional plugin folders (#361), and the machines, server tools and Windows pool it may name (#2351).
    optional_plugin_dirs: ticket.kind === 'coordinator' ? [] : lines(project?.optional_plugin_dirs),
    offered_machines: ticket.kind === 'coordinator' ? [] : once(`offered:${ticket.project_id}`, () => readScope(d.store.db, () => offeredMachineNames(d.store, ticket.project_id))),
  };
}
