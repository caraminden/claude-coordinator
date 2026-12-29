// A chat's loaded history with a part left out (#3108): a link to an old card loads the part around it, and the messages
// between that and the newest ones wait behind "Load newer". One gap at most: another jump swaps the older part.
// Loads in plain Node (test/history-gap.test.ts).
/** @import { ChatEvent, EventsPage } from './types.js' */

/** @type {WeakMap<EventsPage, Promise<EventsPage>>} */
const loads = new WeakMap(); // page -> its load in flight (or done)

/** One load at a time per page (Load earlier, Load newer and Find can all ask), each going on from where the last got to. @param {EventsPage} page @param {() => Promise<EventsPage>} work */
export function inLine(page, work) {
  const load = (loads.get(page) ?? Promise.resolve(page)).catch(() => {}).then(work);
  loads.set(page, load);
  return load;
}

/** The newest stretch, from the gap on, as a page of its own. @param {EventsPage} page @returns {EventsPage} */
export function newestPart(page) {
  const { gap } = page;
  return gap ? { events: page.events.filter((e) => e.id >= gap.before), more: true, tasks: gap.tasks, plan: gap.plan } : page;
}

/** Events of both, each once, in order: what settled a part's cards comes ahead of its place, and again with its own part. @param {ChatEvent[]} a @param {ChatEvent[]} b */
const join = (a, b) => [...new Map([...b, ...a].map((e) => [e.id, e])).values()].sort((x, y) => x.id - y.id);

/**
 * The page with an older one put before it. `around`: `older` was asked for around an event, so it goes before the newest
 * stretch and replaces the part an earlier jump loaded; else it is the page before all that's loaded.
 * @param {EventsPage} page @param {EventsPage & { gapAfter?: number }} older @param {boolean} around @returns {EventsPage}
 */
export function withOlder(page, older, around) {
  const base = around ? newestPart(page) : page;
  const gap = older.gapAfter ? { after: older.gapAfter, before: base.events[0].id, tasks: base.tasks, plan: base.plan } : base.gap;
  return { events: join(base.events, older.events), more: older.more, tasks: older.tasks, plan: older.plan, gap };
}

/** The page with the next part of its gap filled in; no `gapAfter`: that was the last of it. @param {EventsPage} page @param {{ events: ChatEvent[], gapAfter?: number }} newer @returns {EventsPage} */
export function withNewer(page, { events, gapAfter }) {
  return { ...page, events: join(page.events, events), gap: page.gap && gapAfter ? { ...page.gap, after: gapAfter } : undefined };
}

/** Whether event `id` is one this page left out: before all of it, or in its gap. @param {EventsPage} page @param {number} id */
export function leftOut(page, id) {
  if (!page.events.length || page.events.some((e) => e.id === id)) return false;
  return (page.more && id < page.events[0].id) || (!!page.gap && id > page.gap.after && id < page.gap.before);
}

/**
 * The hit Find's next step loads, when one that isn't loaded comes before the match it would go to: `ids` the hits not
 * loaded, `from` and `to` the events of the match it's on and the next, `d` up (-1) or down (1), `wraps` past the end.
 * @param {number[]} ids @param {number} from @param {number} to @param {number} d @param {boolean} wraps
 */
export function hitOnTheWay(ids, from, to, d, wraps) {
  const ahead = ids.map((id) => id * d).sort((a, b) => a - b);
  const next = ahead.find((id) => id > from * d && (wraps || id < to * d)) ?? (wraps ? ahead.find((id) => id < to * d) : undefined);
  return next && next * d;
}
