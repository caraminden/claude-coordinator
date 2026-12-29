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

/**
 * The page with an older one put before it. `around`: `older` was asked for around an event, so it goes before the newest
 * stretch and replaces the part an earlier jump loaded; else it is the page before all that's loaded.
 * @param {EventsPage} page @param {EventsPage & { gapAfter?: number }} older @param {boolean} around @returns {EventsPage}
 */
export function withOlder(page, older, around) {
  const base = around ? newestPart(page) : page;
  const first = base.events[0].id;
  const gap = older.gapAfter ? { after: older.gapAfter, before: first, tasks: base.tasks, plan: base.plan } : base.gap;
  return { events: older.events.filter((e) => e.id < first).concat(base.events), more: older.more, tasks: older.tasks, plan: older.plan, gap };
}

/** The page with `newer`, what came right after its older part, put in the gap; `whole`: nothing more came after those. @param {EventsPage} page @param {ChatEvent[]} newer @param {boolean} whole @returns {EventsPage} */
export function withNewer(page, newer, whole) {
  const { gap } = page;
  if (!gap) return page;
  const last = newer.at(-1)?.id ?? gap.before;
  const closed = whole || last >= gap.before;
  const fresh = newer.filter((e) => e.id > gap.after && e.id < gap.before);
  // What settled the older part's cards came ahead of its place: the same event isn't drawn twice.
  const rest = page.events.filter((e) => e.id > gap.after && (e.id >= gap.before || (!closed && e.id > last)));
  return { ...page, events: page.events.filter((e) => e.id <= gap.after).concat(fresh, rest), gap: closed ? undefined : { ...gap, after: last } };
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
