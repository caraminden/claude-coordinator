// The dismissed minions load on demand, a page at a time, newest first (closed-list-on-demand): a scheme page
// opens with its open minions and a count of the dismissed; their rows come when the Dismissed list is opened,
// scrolled, searched or linked to. The state belongs to a scheme's minion list (its Map), so another scheme's
// load, or a redraw from a new Map, never reads another's cursor.
import { api, view } from './base.js';
import { matchesPicks, picksFrom, picksText } from './propfilter.js';
/** @import { Picks } from './propfilter.js' */
/** @import { Ticket, View } from './types.js' */

/** @typedef {Map<number, Ticket>} TicketList */
/** @typedef {{ t: number, id: number }} ClosedCursor */
/** @typedef {{ total: number, cursor: ClosedCursor | null, more: boolean }} ClosedSnapshot */
/** @typedef {ClosedSnapshot & { busy: Promise<boolean> | null, failed: boolean }} ClosedState */

export const CLOSED_PAGE = 50;
/** @type {WeakMap<TicketList, ClosedState>} */
const states = new WeakMap();
/** The same, for the ones a property filter lets through: read a page at a time too, so a filter never loads every dismissed minion (#3110). @type {WeakMap<TicketList, Map<string, ClosedState>>} */
const filtered = new WeakMap();
/** Ids each list already asked the server for (fetchClosedIds), so one it doesn't have isn't asked for again. @type {WeakMap<TicketList, Set<number>>} */
const asked = new WeakMap();

/** A list's paging state: `total` the server's count of dismissed minions, `cursor` the oldest row of the pages read, `more` whether older ones remain. */
/** With `picks` (a property filter), the state of the ones it lets through. */
/** @param {TicketList} [list] @param {Picks} [picks] */
export function closedState(list = /** @type {View} */ (view).tickets, picks) {
  /** @returns {ClosedState} */
  const fresh = () => ({ total: 0, cursor: null, more: true, busy: null, failed: false });
  if (picks?.size) {
    const of = filtered.get(list) ?? new Map();
    filtered.set(list, of);
    const key = picksText(picks);
    if (!of.has(key)) of.set(key, fresh());
    return /** @type {ClosedState} */ (of.get(key));
  }
  let s = states.get(list);
  if (!s) states.set(list, (s = fresh()));
  return s;
}

/**
 * Of the dismissed minions in hand, newest first, the ones the pages read so far reach. One further down (a link's, or a
 * filter's find) waits for its page, so the list has no gap that fills in later; `keep`, the one you're on, always shows.
 * @template {Ticket} T
 * @param {T[]} closed
 * @param {ClosedState} s
 * @param {number | null | undefined} keep
 */
export const reached = (closed, { more, cursor }, keep) => (more && cursor ? closed.filter((t) => t.id === keep || t.updated_at > cursor.t || (t.updated_at === cursor.t && t.id >= cursor.id)) : closed);

/**
 * The scheme load's answer: how many are dismissed in all (a scheme with none has nothing to page).
 * @param {TicketList} list
 * @param {number | null | undefined} total
 */
export function setClosedTotal(list, total) {
  const s = closedState(list);
  s.total = total ?? 0;
  if (!s.total && !s.cursor) s.more = false;
}

/**
 * What a scheme left in the page cache carries back with it: the pages read so far.
 * @param {TicketList} list
 * @returns {ClosedSnapshot}
 */
export const closedSnapshot = (list) => {
  const { total, cursor, more } = closedState(list);
  return { total, cursor, more };
};
/**
 * @param {TicketList} list
 * @param {ClosedSnapshot | null | undefined} snap
 */
export function restoreClosed(list, snap) {
  if (snap) Object.assign(closedState(list), snap);
}

/**
 * The dismissed minions the page has, newest first.
 * @param {TicketList} [list]
 */
export const loadedClosed = (list = /** @type {View} */ (view).tickets) => [...list.values()].filter((t) => t.status === 'closed');

/**
 * The Dismissed list's count: the server's, never below the rows already in hand.
 * @param {TicketList} [list]
 */
export const closedCount = (list = /** @type {View} */ (view).tickets) => Math.max(closedState(list).total, loadedClosed(list).length);

/**
 * Was it dismissed as the count last had it? A minion the page never read and not just created was (a new minion is minutes old).
 * @param {Ticket | undefined} before
 * @param {Ticket} t
 */
const wasClosed = (before, t) => (before ? before.status === 'closed' : t.created_at < Date.now() - 300_000);

/**
 * The stream moved a minion in or out of Dismissed: the count follows, for ones the page knew about. A filter can't tell
 * whether it let through one the page never read, so it asks the server how many it has now: `counted` runs once it knows.
 * @param {Ticket | undefined} before
 * @param {Ticket} ticket
 * @param {() => void} [counted]
 */
export function noteTicketChange(before, ticket, counted) {
  const list = /** @type {View} */ (view).tickets;
  const s = closedState(list);
  // A filter's count follows too, for the minions it lets through before or after the change.
  for (const [key, f] of filtered.get(list) ?? []) {
    const picks = /** @type {Picks} */ (picksFrom(key));
    if (!before && wasClosed(before, ticket)) {
      api(`api/projects/${/** @type {View} */ (view).projectId}?tickets=closed&limit=1&props=${encodeURIComponent(key)}`).then(
        (r) => {
          f.total = r.matched;
          counted?.();
        },
        () => {}, // the next page's answer brings it
      );
      continue;
    }
    f.total += Number(ticket.status === 'closed' && matchesPicks(ticket, picks)) - Number(wasClosed(before, ticket) && matchesPicks(before ?? ticket, picks));
  }
  if (ticket.status !== 'closed') {
    if (wasClosed(before, ticket)) s.total = Math.max(0, s.total - 1);
  } else if (before && before.status !== 'closed') s.total++;
}

/**
 * Which of two copies to keep when a fetch answers: `now` on the page, `before` on it as the fetch began. The newer; on a
 * tie the one the stream brought meanwhile, else the fetched one (some changes leave updated_at alone).
 * @param {Ticket | null | undefined} now
 * @param {Ticket | null | undefined} before
 * @param {Ticket} fetched
 * @returns {Ticket}
 */
export const freshest = (now, before, fetched) => (/** @type {number} */ (now?.updated_at) > fetched.updated_at || (now && now !== before && now.updated_at === fetched.updated_at) ? /** @type {Ticket} */ (now) : fetched);

/** Read the dismissed minions from the newest again, filtered or not: the rows in hand are skipped. @param {TicketList} list */
export function restartClosed(list) {
  Object.assign(closedState(list), { cursor: null, more: true });
  filtered.delete(list);
}

/**
 * A reconnect's fresh open list on the one shown, `before` as it was when the fetch began: what the stream brought
 * meanwhile stands unless the answer is newer, and the dismissed rows already loaded are kept (the fresh copy of any that reopened wins).
 * @param {Ticket[]} open
 * @param {number | null | undefined} dismissed
 * @param {TicketList} before
 */
export function mergeOpen(open, dismissed, before) {
  const old = /** @type {View} */ (view).tickets;
  const next = new Map(open.map((t) => [t.id, freshest(old.get(t.id), before.get(t.id), t)]));
  let total = dismissed ?? 0;
  for (const t of open) if (/** @type {Ticket} */ (next.get(t.id)).status === 'closed' && t.status !== 'closed') total++;
  let gone = false;
  for (const t of old.values()) {
    if (next.has(t.id)) continue;
    const live = before.get(t.id) !== t; // came while the fetch was on its way
    if (t.status === 'closed' || live) next.set(t.id, t);
    else gone = true;
    if (live && t.status !== 'closed' && wasClosed(before.get(t.id), t)) total--;
  }
  states.set(next, { ...closedState(old), busy: null, failed: false }); // a read still out belongs to the old list, which drops its answer
  // One dismissed while the stream was down is no longer in the fresh open list: restart the paging so the next read brings it.
  if (gone) restartClosed(next);
  setClosedTotal(next, Math.max(0, total));
  return next;
}

/**
 * Read the next page of dismissed minions (those `picks` lets through) into the list; one read at a time (a second call waits on the first). Resolves with whether it worked.
 * @param {TicketList} [list]
 * @param {Picks} [picks]
 * @returns {Promise<boolean>}
 */
export function loadMoreClosed(list = /** @type {View} */ (view).tickets, picks) {
  const s = closedState(list, picks);
  if (s.busy) return s.busy;
  if (!s.more) return Promise.resolve(true);
  const { projectId } = /** @type {View} */ (view);
  const q = new URLSearchParams({ tickets: 'closed', limit: String(CLOSED_PAGE) });
  if (picks?.size) q.set('props', picksText(picks));
  if (s.cursor) {
    q.set('before', String(s.cursor.t));
    q.set('before_id', String(s.cursor.id));
  }
  s.failed = false;
  const run = (s.busy = api(`api/projects/${projectId}?${q}`)
    .then(
      (r) => {
        if (view?.kind !== 'project' || view.tickets !== list) return false; // another scheme's load owns the page now
        // The stream may have brought a fresher copy meanwhile (one reopened, say): that one stays.
        for (const t of r.tickets) if (!list.has(t.id)) list.set(t.id, t);
        const last = r.tickets.at(-1);
        if (last) s.cursor = { t: last.updated_at, id: last.id };
        s.more = !!r.more;
        const total = picks?.size ? r.matched : r.dismissed;
        if (typeof total === 'number') s.total = total;
        return true;
      },
      () => {
        s.failed = true;
        return false;
      },
    )
    .finally(() => {
      if (s.busy === run) s.busy = null;
    }));
  return run;
}

/**
 * Read pages until `done()` or none are left; false if one failed.
 * @param {TicketList} list
 * @param {() => unknown} done
 */
async function loadUntil(list, done) {
  const s = closedState(list);
  while (s.more && !done()) if (!(await loadMoreClosed(list))) return false;
  return true;
}

/**
 * Every dismissed minion updated after `since` (the recap's).
 * @param {number} since
 */
export const loadClosedSince = (since) =>
  loadUntil(/** @type {View} */ (view).tickets, () => {
    const c = closedState().cursor;
    return c && c.t <= since;
  });

/**
 * One dismissed minion by its number (a link to it): put in the list, or null when the scheme has none.
 * @param {number} number
 */
export async function fetchClosedByNumber(number) {
  const v = /** @type {View} */ (view);
  const list = v.tickets;
  const [t] = (await api(`api/projects/${v.projectId}?tickets=closed&number=${number}`)).tickets;
  if (t && /** @type {View} */ (view).tickets === list && !list.has(t.id)) list.set(t.id, t);
  return t ?? null;
}

/**
 * The dismissed minions whose number, title or properties match `q`, of those `picks` lets through, asked of the server: { tickets, more }.
 * @param {string} q
 * @param {Picks} picks
 */
export async function searchClosed(q, picks) {
  const { tickets, more } = await api(`api/projects/${/** @type {View} */ (view).projectId}?tickets=closed&limit=${CLOSED_PAGE}&q=${encodeURIComponent(q)}${picks.size ? `&props=${encodeURIComponent(picksText(picks))}` : ''}`);
  return { tickets, more: !!more };
}

/**
 * The dismissed minions among `ids` the list doesn't hold yet, read into it (#2553): a dismissed minion whose change is on
 * its way in a release shows under Deploying (#764) and counts in the pill, whether or not the Dismissed list was opened.
 * Each id is asked for once per list. Resolves with whether any came.
 * @param {Iterable<number>} ids
 * @param {TicketList} [list]
 * @param {(path: string) => Promise<{ tickets: Ticket[] }>} [read] the server read (a test's stand-in)
 */
export async function fetchClosedIds(ids, list = /** @type {View} */ (view).tickets, read = api) {
  const done = asked.get(list) ?? asked.set(list, new Set()).get(list) ?? new Set();
  const want = [...ids].filter((id) => !list.has(id) && !done.has(id));
  if (!want.length) return false;
  for (const id of want) done.add(id);
  const { projectId } = /** @type {View} */ (view);
  const got = await read(`api/projects/${projectId}?tickets=closed&ids=${want.join(',')}`).catch(() => null);
  if (!got || view?.kind !== 'project' || view.tickets !== list) {
    if (!got) for (const id of want) done.delete(id); // a failed read is tried again on the next draw
    return false;
  }
  let added = false;
  for (const t of /** @type {Ticket[]} */ (got.tickets))
    if (!list.has(t.id)) {
      list.set(t.id, t);
      added = true;
    }
  return added;
}

/** The dismissed minions chats' "#N"s turned out to be, by scheme and number: kept out of the scheme's list, so the Dismissed list's paging, count and search never see them. @type {Map<number, Map<number, Ticket>>} */
const linked = new Map();
/** Numbers each list already asked the server for. @type {WeakMap<TicketList, Set<number>>} */
const askedNumbers = new WeakMap();
/** @param {number} projectId @returns {ReadonlyMap<number, Ticket>} */
export const linkedClosed = (projectId) => linked.get(projectId) ?? new Map();

/**
 * Ask which of `numbers` are dismissed minions (#3244), for linkedClosed: one read for them all, each number once per list.
 * Resolves with whether the server answered; numbers past the first 100 wait for the next call.
 * @param {Iterable<number>} numbers
 * @param {(path: string) => Promise<{ tickets: Ticket[] }>} [read] the server read (a test's stand-in)
 */
export async function fetchLinkedClosed(numbers, read = api) {
  const { projectId, tickets: list } = /** @type {View} */ (view);
  const done = askedNumbers.get(list) ?? new Set();
  askedNumbers.set(list, done);
  const want = [...new Set(numbers)].filter((n) => !done.has(n)).slice(0, 100); // the route's most
  if (!want.length) return false;
  for (const n of want) done.add(n);
  const got = await read(`api/projects/${projectId}?tickets=closed&number=${want.join(',')}`).catch(() => null);
  if (!got) {
    for (const n of want) done.delete(n); // a failed read is tried again on the next paint
    return false;
  }
  const found = linked.get(projectId) ?? new Map();
  linked.set(projectId, found);
  for (const t of got.tickets) found.set(t.number, t);
  return true;
}
