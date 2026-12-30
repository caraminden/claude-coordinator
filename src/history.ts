// A minion's chat history a page at a time, so opening a long one costs about the same as a short one.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Store } from './db.ts';
import type { EventRow } from './db-rows.ts';
import { pagePlanKey } from './db-keys.ts';
import { applyEvent, createProgress, planPlace } from '../public/progress.js';
import { cutEvent, turnAsks } from '../public/eventcut.js';
import type { TurnAsks } from '../public/types.d.ts';

type Progress = ReturnType<typeof createProgress>;
/** The task-list rules a saved state was built by: one from another public/progress.js is rebuilt in full, so no deploy leaves old counts (#530). */
const PLAN_RULES = createHash('sha256')
  .update(readFileSync(new URL('../public/progress.js', import.meta.url)))
  .digest('hex')
  .slice(0, 16);

/** A task-list state as saved in settings (planKey, pagePlanKey): it holds every event up to `upTo`. */
export const packPlan = (p: Progress, upTo: number) => ({ rules: PLAN_RULES, upTo, p: { ...p, pendingCreates: [...p.pendingCreates], finished: undefined } });

type Packed = Omit<Progress, 'pendingCreates' | 'finished'> & { pendingCreates: [unknown, unknown][] };
/** `older`: a chat page's earlier points (pagePlanKey), oldest first. */
export type SavedPlan = { rules?: unknown; upTo: number; p: Packed; older?: { upTo: number; p: Packed }[] };

const unpack = (p: Packed): Progress => ({ ...p, pendingCreates: new Map(p.pendingCreates), finished: null });

/** A saved state back (packPlan), or null when it's missing, malformed or from other task-list rules. */
export function unpackPlan(saved: SavedPlan | null): { upTo: number; p: Progress } | null {
  const usable = saved?.rules === PLAN_RULES && Number.isInteger(saved.upTo) && Array.isArray(saved.p?.tasks) && Array.isArray(saved.p.pendingCreates);
  return usable ? { upTo: saved.upTo, p: unpack(saved.p) } : null;
}

/** Event ids per read of replayPlan: a Taskmaster's 50,000 events are never all in memory at once. */
const REPLAY_IDS = 50_000;

/** A minion's task list replayed from all its events so far, packed as it is saved. Seconds for a long one: off the server's thread (#2806). */
export function replayPlan(store: Pick<Store, 'db' | 'planEvents'>, ticketId: number): SavedPlan {
  const { first, last } = store.db.prepare('SELECT MIN(id) AS first, MAX(id) AS last FROM events WHERE ticket_id = ?').get(ticketId) as { first: number | null; last: number | null };
  const p = createProgress();
  if (first === null || last === null) return packPlan(p, 0);
  for (let after = first - 1; after < last; after += REPLAY_IDS) for (const row of store.planEvents(ticketId, Math.min(after + REPLAY_IDS, last) + 1, after)) applyEvent(p, row.kind, JSON.parse(row.data), row.created_at);
  return packPlan(p, last);
}

export const PAGE_EVENTS = 200;
const MAX_PAGE_EVENTS = 1000;
/**
 * The most of one turn a page holds, in events and in what the chat draws of them; what's before is behind Load earlier (#3110).
 * Above any turn of 3,000 in 2026-12 (1,655 events, 106 drawn), so only a runaway is cut: a cut page can't name a Grunt
 * started before it. A page reaching back to a card can hold more.
 */
export const TURN_EVENTS = 2000;
export const TURN_SHOWN = 120;
const TURN_MOST = { events: TURN_EVENTS, shown: TURN_SHOWN };

// Plans as they stood before a page's first event, per store by "ticket:event". History is append-only,
// so an entry never goes stale; replaying a long minion's earlier events costs ~10 ms, and opens repeat.
const plansByStore = new WeakMap<Store, Map<string, PagePlan>>();
const PLANS_KEPT = 200;
// Each chat's replay state at some of the page starts read and along any long replay, oldest first, so a page replays
// only the events since the point before it, not the whole history: 1.3 s for a Taskmaster on live (#609). One point, the
// furthest, wasn't enough: a page that started before it (a waiting card, another view) replayed 30,000 events from a
// cold disk, 8 s and more, at every open (#3081). They're saved too (pagePlanKey), so the first open after a restart
// resumes as well (#613).
type Point = { before: number; p: Progress };
const pointsByStore = new WeakMap<Store, Map<number, Point[]>>();
/** Events a replay reads between two points it leaves. */
const POINT_EVENTS = 1000;
const POINTS_KEPT = 12;

/**
 * Add a point. Past POINTS_KEPT the one that leaves the smallest gap for its age goes, so they thin out with distance.
 * The tenth of the span: without it a chat opened every few events keeps nearly all of them at its newest end.
 */
function addPoint(points: Point[], before: number, p: Progress) {
  const i = points.findLastIndex((x) => x.before <= before);
  if (points[i]?.before === before) return;
  points.splice(i + 1, 0, { before, p: structuredClone(p) });
  if (points.length <= POINTS_KEPT) return;
  const newest = points.at(-1)!.before;
  const tenth = (newest - points[0].before) / 10;
  const gap = points.slice(0, -1).map((_, n) => {
    const under = points[n - 1]?.before ?? 0;
    return (points[n + 1].before - under) / (newest - under + tenth);
  });
  points.splice(gap.indexOf(Math.min(...gap)), 1);
}

function savedPoints(store: Store, ticketId: number): Point[] {
  const saved = store.getSetting<SavedPlan>(pagePlanKey(ticketId));
  const newest = unpackPlan(saved);
  return newest ? [...(saved!.older ?? []).map((o) => ({ before: o.upTo + 1, p: unpack(o.p) })), { before: newest.upTo + 1, p: newest.p }] : [];
}

function savePoints(store: Store, ticketId: number, points: Point[]) {
  const [newest, ...older] = points.map((x) => packPlan(x.p, x.before - 1)).reverse();
  store.setSetting(pagePlanKey(ticketId), { ...newest, older: older.reverse().map(({ upTo, p }) => ({ upTo, p })) });
}

/**
 * The newest page before `before` (see Store.eventsPage), with the task list as it stood just before
 * the page: a plan can outlive the turn that made it, and the readout replays the page on top of it.
 * The newest page also reaches back to the turn holding the oldest card still waiting on people.
 */
export function historyPage(store: Store, ticketId: number, opts: PageOpts = {}): HistoryPage {
  if (opts.around != null) return aroundPage(store, [{ id: ticketId }], opts.before, opts.around, (o) => historyPage(store, ticketId, o));
  if (opts.until && opts.before) return overGap(store, [{ id: ticketId }], historyPage(store, ticketId, { ...opts, until: undefined }), opts.before, opts.until);
  const before = opts.before ?? Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(1, opts.limit ?? PAGE_EVENTS), MAX_PAGE_EVENTS);
  // The newest page reaches back to a card still waiting on people, or later turns push it behind Load earlier.
  // shortcut: a card with more than MAX_PAGE_EVENTS after it stays behind Load earlier; page towards it if that bites.
  const open = opts.before == null ? store.openCardEventId(ticketId, MAX_PAGE_EVENTS) : null;
  const from = open == null ? opts.from : Math.min(open, opts.from ?? open);
  const { events, more } = store.eventsPage(ticketId, before, limit, from, TURN_MOST);
  // Long tool inputs and results go as a beginning; an opened action fetches the whole event (eventcut.js).
  return { events: events.map(cutEvent), more, ...(more ? planBefore(store, ticketId, events[0].id) : { tasks: [] }) };
}

/** The plan before a page: its steps, and where it is among them (#1923). */
type PagePlan = { tasks: Progress['tasks']; plan?: ReturnType<typeof planPlace> & TurnSoFar };

/** What a page starting partway through a turn can't tell from its own events: what the turn was asked, when it started, and its work so far. */
type TurnSoFar = { turn?: TurnAsks } & Partial<Pick<Progress, 'turnActions' | 'lastAction' | 'planMoved'>>;

/** TurnSoFar for the turn event `eventId` is partway through (`p`: its progress before that event); nothing when a turn starts there. */
function turnSoFar(store: Store, ticketId: number, eventId: number, p: Progress): TurnSoFar {
  const rows = store.turnAskEvents(ticketId, store.turnStart(ticketId, eventId), eventId);
  const turn: TurnAsks = {};
  for (const row of rows) turnAsks(turn, row, JSON.parse(row.data));
  // The readout quotes a message's first sentence: a long one isn't sent again for that.
  for (const m of [...(turn.pendingRequest ?? []), ...(turn.turnRequest ?? [])]) m.text = m.text.slice(0, 1000);
  return rows.length ? { turn, turnActions: p.turnActions, lastAction: p.lastAction, planMoved: p.planMoved } : {};
}

function planBefore(store: Store, ticketId: number, eventId: number): PagePlan {
  const plans = plansByStore.get(store) ?? new Map<string, PagePlan>();
  plansByStore.set(store, plans);
  const key = `${ticketId}:${eventId}`;
  let plan = plans.get(key);
  if (!plan) {
    const chats = pointsByStore.get(store) ?? new Map<number, Point[]>();
    pointsByStore.set(store, chats);
    const points = chats.get(ticketId) ?? savedPoints(store, ticketId);
    chats.delete(ticketId); // re-added last, so the oldest-used chat goes first
    chats.set(ticketId, points);
    if (chats.size > PLANS_KEPT) chats.delete(chats.keys().next().value!);
    const at = points.findLast((x) => x.before <= eventId);
    const newest = points.at(-1)?.before ?? 0;
    const p = at ? structuredClone(at.p) : createProgress();
    const rows = store.planEvents(ticketId, eventId, at ? at.before - 1 : 0);
    rows.forEach((row, n) => {
      if (n && n % POINT_EVENTS === 0) addPoint(points, row.id, p);
      applyEvent(p, row.kind, JSON.parse(row.data), row.created_at);
    });
    addPoint(points, eventId, p);
    if (eventId > newest || rows.length > POINT_EVENTS) savePoints(store, ticketId, points);
    plan = { tasks: p.tasks, plan: { ...planPlace(p), ...turnSoFar(store, ticketId, eventId, p) } };
    plans.set(key, plan);
    if (plans.size > PLANS_KEPT) plans.delete(plans.keys().next().value!);
  }
  return structuredClone(plan);
}

/** A Taskmaster session in a merged chat (#920): `mine` keeps only what Mine shows from the Overlord (public/mine.js). */
export type Part = { id: number; mine?: boolean };

/**
 * Several Taskmaster sessions as one chat, a page before `before` (Mine and Everyone, #920). Event ids are
 * global, so one id cursor pages them all: the page starts where the session with more history behind it
 * starts latest, and everything from there on comes from every session, so paging back never skips or
 * repeats an event. The first part is the viewer's own session: its task list rides along as in historyPage.
 */
export function mergedPage(store: Store, parts: Part[], opts: PageOpts = {}): HistoryPage {
  if (opts.around != null) return aroundPage(store, parts, opts.before, opts.around, (o) => mergedPage(store, parts, o));
  if (opts.until && opts.before) return overGap(store, parts, mergedPage(store, parts, { ...opts, until: undefined }), opts.before, opts.until);
  const before = opts.before ?? Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(1, opts.limit ?? PAGE_EVENTS), MAX_PAGE_EVENTS);
  // The viewer's own page starts no later than the merged one, so a filtered session is read only that far back: a run of
  // hidden work before it, thousands of events off a cold disk (#3081), can't show. `from`: where a part is whole from.
  let floor = 0;
  const pages = parts.map((p) => {
    if (!p.mine) {
      const page = store.eventsPage(p.id, before, limit, undefined, TURN_MOST);
      const from = page.events[0]?.id ?? before;
      if (page.more) floor = Math.max(floor, from);
      return { ...page, from };
    }
    // A filtered session pages by what shows, so a run of hidden work costs no page.
    const rows = store.eventsBefore(p.id, before, limit + 1, true, floor);
    const events = rows.slice(0, limit).reverse();
    const full = rows.length > limit;
    return { events, more: full || floor > 0, from: full ? events[0].id : floor };
  });
  const behind = pages.filter((p) => p.more).map((p) => p.from);
  let start = behind.length ? Math.max(...behind) : 0;
  // Mine's newest page reaches back to a waiting card, as historyPage does. Everyone's is only its recent part (Cara,
  // 2026-12-29: "we should only load the relevant part of the chat"): a card's link loads back to it.
  const everyone = parts.length > 1 && !parts.some((p) => p.mine);
  const whole = parts.filter((p) => !p.mine).map((p) => p.id);
  const open = opts.before == null && !everyone ? parts.map((p) => store.openCardEventId(p.id, MAX_PAGE_EVENTS, whole)).filter((id) => id != null) : [];
  start = Math.min(start, ...open, opts.from ?? start);
  const events = parts
    .flatMap((p, i) => {
      const page = pages[i];
      const reach = page.more && start < page.from ? store.eventsBetween(p.id, start, page.from, p.mine) : [];
      return reach.concat(page.events.filter((e) => e.id >= start));
    })
    .sort((a, b) => a.id - b.id);
  const more = parts.some((p) => store.eventsBefore(p.id, start, 1, p.mine).length > 0);
  const own = parts[0];
  const firstOwn = events.find((e) => e.ticket_id === own?.id)?.id;
  const plan: PagePlan = own && !own.mine && firstOwn != null && store.eventsBefore(own.id, firstOwn, 1).length ? planBefore(store, own.id, firstOwn) : { tasks: [] };
  return { events: events.map(cutEvent), more, ...plan };
}

/**
 * A page of history. A page before a gap (`gapAfter`: the events after that one, up to the newest stretch, are left out)
 * ends with what settled its cards or changed its messages since, or a card answered long ago would look open.
 */
type HistoryPage = { events: EventRow[]; more: boolean; gapAfter?: number } & PagePlan;
type PageOpts = {
  before?: number;
  limit?: number;
  from?: number;
  /** The part around this event, in place of the page before `before`. */
  around?: number;
  /** Where the newest stretch starts, when there's a gap between it and this page. */
  until?: number;
};

/** Events before and after the one asked for in a part loaded around it. */
const AROUND_BEFORE = 50;
const AROUND_AFTER = 150;

/** What settled `events` or changed them between `from` and `until`, oldest first. */
function settling(store: Store, parts: Part[], events: EventRow[], from: number, until: number) {
  const ids = parts.flatMap((p) => {
    const shown = events.filter((e) => e.ticket_id === p.id);
    return store.settlingEvents(p.id, shown, from, until);
  });
  return ids.sort((a, b) => a - b).map((id) => cutEvent(store.getEvent(id)!));
}

/**
 * The part of a chat around event `around`, for a link or a Find hit older than what's loaded (from `before` on): all of it
 * when that is a page or less, else about a page's worth, so an old card never loads everything since (Cara, 2026-12-29:
 * "we should only load the relevant part of the chat"). In one chat the turn it starts in comes whole, up to TURN_MOST.
 */
function aroundPage(store: Store, parts: Part[], before = Number.MAX_SAFE_INTEGER, around: number, page: (opts: PageOpts) => HistoryPage): HistoryPage {
  const since = parts.flatMap((p) => store.eventsBetween(p.id, around, before, p.mine, PAGE_EVENTS + 1).map((e) => e.id)).sort((a, b) => a - b);
  if (since.length <= PAGE_EVENTS) return page({ before, from: around });
  const cut = since[AROUND_AFTER];
  const led = parts.flatMap((p) => store.eventsBefore(p.id, around, AROUND_BEFORE, p.mine).map((e) => e.id)).sort((a, b) => b - a);
  const part = page({ before: cut, from: led[AROUND_BEFORE - 1] ?? led.at(-1) ?? around, limit: 1 });
  return { ...part, events: part.events.concat(settling(store, parts, part.events, cut, before)), gapAfter: part.events.at(-1)?.id };
}

/** The next part of a gap (Load newer): the first page's worth after `after`, up to `until` where the newest stretch starts; no `gapAfter` once that is all. */
export function gapPage(store: Store, parts: Part[], after: number, until: number): Pick<HistoryPage, 'events' | 'gapAfter'> {
  const rows = parts.flatMap((p) => store.eventsBetween(p.id, after + 1, until, p.mine, PAGE_EVENTS + 1)).sort((a, b) => a.id - b.id);
  const events = rows.slice(0, PAGE_EVENTS);
  const next = rows[PAGE_EVENTS];
  return next ? { events: events.map(cutEvent).concat(settling(store, parts, events, next.id, until)), gapAfter: events.at(-1)?.id } : { events: events.map(cutEvent) };
}

/** An older page over a gap (Load earlier), with what settled it. */
function overGap(store: Store, parts: Part[], page: HistoryPage, before: number, until: number): HistoryPage {
  return { ...page, events: page.events.concat(settling(store, parts, page.events, before, until)) };
}

/** What a chat's catch-up asks for (`?after=&limit=`): its events after `after`, a piece at a time and cut as a page is (#3084). No limit: every one, whole. */
export function eventsAfter(store: Store, ticketId: number, after?: number, limit?: number) {
  return limit ? store.listEvents(ticketId, after, pieceOf(limit)).map(cutEvent) : store.listEvents(ticketId, after);
}
const pieceOf = (limit: number) => Math.min(Math.max(1, Math.trunc(limit)), MAX_PAGE_EVENTS);

/** Every session's events after `after`, as one list in order (the merged chat's catch-up), as eventsAfter. */
export function mergedAfter(store: Store, parts: Part[], after: number, limit?: number) {
  const most = limit ? pieceOf(limit) : undefined;
  const events = parts.flatMap((p) => store.eventsBetween(p.id, after + 1, Number.MAX_SAFE_INTEGER, p.mine, most)).sort((a, b) => a.id - b.id);
  return most ? events.slice(0, most).map(cutEvent) : events;
}
