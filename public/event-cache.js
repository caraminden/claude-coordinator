// The chats' histories kept for this session, so reopening one fetches only what is new, and fetched ahead on hover.
// Moved out of core.js (#3210).
/** @import { EventsPage } from './types.js' */
import { api, view } from './base.js';
import { inLine, withOlder } from './history-gap.js';
import { eventsSince } from './resync.js';

// Threads' histories downloaded this session, each its newest page or more ({ events, more, tasks },
// as the events route gives it), so reopening one only fetches what is new. Events are append-only,
// so the cached part never goes stale. Most recently used last. The login screen starts another, and a download keeps to the one it began with, never the next person's (#3202).
/** @type {Map<number | string, EventsPage>} */ export let eventCache = new Map();
/** Starts another, as the login screen does. */ export function forgetEvents() {
  eventCache = new Map();
}
const EVENT_CACHE_THREADS = 12;

/**
 * Where a chat's history comes from: a ticket id, or a merged Taskmaster view's URL (Mine and Everyone, #920,
 * thread.js mergedView) that pages several sessions as one. `query` is added to it.
 */
export const eventsUrl = (/** @type {number | string} */ src, query = '') => (typeof src === 'number' ? `api/tickets/${src}/events${query && `?${query}`}` : `${src}${query && `&${query}`}`);

/** @param {number | string} ticketId @param {EventsPage} page */ function remember(ticketId, page, cache = eventCache) {
  cache.delete(ticketId);
  cache.set(ticketId, page);
  if (cache.size > EVENT_CACHE_THREADS) cache.delete(/** @type {number | string} */ (cache.keys().next().value));
}

/** A chat left at its end that grew long while open opens on its newest page: all of it drawn at once held the tab (#3108). @param {{ id: number | null, page?: EventsPage, merged?: { src: string } | null }} v */
export const forgetGrown = (v) => void ((v.page?.events.length ?? 0) > 600 && eventCache.delete(v.merged?.src ?? Number(v.id)));
/** A thread's newest page of history, from the cache topped up with what came since, or fetched. */
/** @param {number | string} ticketId */ export async function loadEvents(ticketId, cache = eventCache) {
  // A prefetch already on its way is the head start: wait for it, then fetch only what came after.
  await prefetching.get(ticketId);
  const cached = cache.get(ticketId)?.behind ? null : cache.get(ticketId); // one that lacks messages mid-way can't be topped up
  const page = cached ?? (await api(eventsUrl(ticketId)));
  if (cached) {
    for await (const fresh of eventsSince(ticketId, page.events.at(-1)?.id ?? 0, page)) {
      // Another load, or live events, may have added some of these while this one was on its way.
      const last = page.events.at(-1)?.id ?? 0;
      page.events = page.events.concat(fresh.filter((e) => e.id > last));
    }
  }
  remember(ticketId, page, cache);
  return page;
}

/**
 * A thread's history from the cache, to draw at once (#527), or null when it isn't cached (or is still prefetching).
 * What came since is the chat's own catch-up once it is drawn (mountChat): one request, appended, not drawn again (#1531).
 */
/** @param {number | string} ticketId */ export function cachedEvents(ticketId) {
  const page = eventCache.get(ticketId);
  if (!page || page.behind || prefetching.has(ticketId)) return null;
  remember(ticketId, page);
  return page;
}

/** Add the page before the oldest loaded event to a thread's history; with `around`, the part around that event. */
/** @param {number | string} ticketId @param {EventsPage} page @param {number} [around] */ export function loadEarlier(ticketId, page, around, cache = eventCache) {
  return inLine(page, async () => {
    const first = (around && page.gap?.before) || page.events[0].id;
    Object.assign(page, withOlder(page, await api(eventsUrl(ticketId, `before=${first}${around ? `&around=${around}` : page.gap ? `&until=${page.gap.before}` : ''}`)), !!around));
    remember(ticketId, page, cache);
    return page;
  });
}

// Prefetching: a thread's newest page starts downloading when you point at (or touch) its row, and
// the top two rows load quietly once a project page settles, so a first click opens from the cache.
// A prefetch only fills a free cache slot, never evicting a thread you actually opened.
/** @type {Map<number | string, Promise<void>>} */ const prefetching = new Map(); // ticket id -> its download in flight
const PREFETCH_ROWS = 2;

/** @param {number} ticketId */ function prefetchEvents(ticketId, cache = eventCache) {
  if (cache.has(ticketId) || prefetching.has(ticketId) || cache.size >= EVENT_CACHE_THREADS) return prefetching.get(ticketId) ?? Promise.resolve(); // always a promise: prefetchTopRows chains on it
  const p = api(eventsUrl(ticketId))
    .then((page) => {
      if (!page.behind && !cache.has(ticketId) && cache.size < EVENT_CACHE_THREADS) cache.set(ticketId, page);
    })
    .catch(() => {})
    .finally(() => prefetching.delete(ticketId));
  prefetching.set(ticketId, p);
  return p;
}

const rowTicketId = (/** @type {EventTarget | null | undefined} */ el) => Number(/** @type {HTMLElement | null | undefined} */ (/** @type {Element | null | undefined} */ (el)?.closest?.('a.thread-row[data-id]'))?.dataset.id) || null;
for (const type of ['pointerover', 'touchstart']) {
  document.addEventListener(
    type,
    (e) => {
      const id = rowTicketId(e.target);
      if (id && id !== view?.id) prefetchEvents(id);
    },
    { passive: true },
  );
}

/** Once the page is idle, load the first two minions in the list. Not on data saver. */
export function prefetchTopRows() {
  if (navigator.connection?.saveData) return;
  const whenIdle = window.requestIdleCallback ?? ((fn) => setTimeout(fn, 1500));
  whenIdle(async () => {
    const ids = [...document.querySelectorAll('#threads > section a.thread-row[data-id]')]
      .map(rowTicketId)
      .filter((id) => id && id !== view?.id)
      .slice(0, PREFETCH_ROWS);
    /** @type {() => Promise<unknown> | null} */ const next = () => (ids.length ? prefetchEvents(/** @type {number} */ (ids.shift())).then(next) : null);
    await Promise.all([next(), next()]);
  });
}
