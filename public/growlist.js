// A list that grows with time, drawn a piece at a time (#3110): the first PIECE rows, then the next as its end comes into
// view (or on the button there, for a keyboard or an unscrolled page), so 10,000 rows cost the tab what 50 do. The rows not
// drawn are said and one press away, never dropped. The Ideas page drew all of its 1,900 at once and held the tab a second.
import { h } from './base.js';
import { toast } from './ui/status.js';

/** Rows a list draws at a time. */
export const PIECE = 50;

/** What a page is asked for by: nothing is the first. @typedef {{ limit: string, after?: string, before?: string, at?: string }} Asked */
/**
 * @template T, [A=undefined]
 * @typedef {{ items: T[], total: number, offset: number, answer?: A }} Page `offset`: where it starts among all of them; `answer`: the whole reply, for onpage
 */

/**
 * `read` gives a page of rows (the server's `?limit=` with `after`, `before` or `at` a row's id, src/list-page.ts).
 * `auto: false` grows on the button alone, for a list with something under it that must stay reachable.
 * @template T, [A=undefined]
 * @param {{ id: (item: T) => string | number, read: (q: Asked) => Promise<Page<T, A>>, row: (item: T) => HTMLElement, box?: HTMLElement, auto?: boolean, piece?: number, onpage?: (page: Page<T, A>) => void }} list
 */
export function growList({ id, read, row, box = h('div', { class: 'settings-rows' }), auto = true, piece = PIECE, onpage }) {
  const before = h('button', { type: 'button', class: 'show-more', hidden: true, onclick: () => grow(-1) });
  const after = h('button', { type: 'button', class: 'show-more', hidden: true, onclick: () => grow(1) });
  /** @type {{ item: T, el: HTMLElement }[]} the rows drawn, in order */
  const rows = [];
  let start = 0,
    end = 0,
    total = 0,
    seq = 0;
  /** @type {0 | 1 | -1} which end is being read */
  let busy = 0;
  let stale = false;
  // The rows to go on from: the ends of what the server sent, drawn or not, so each piece asks for the next.
  let head = '',
    tail = '';
  const watch = new IntersectionObserver(
    (entries) => {
      if (entries.at(-1)?.isIntersecting) grow(1);
    },
    // scrollMargin is the scrolling box's margin; a browser without it asks as the button itself comes into view.
    /** @type {IntersectionObserverInit} */ ({ rootMargin: '400px', scrollMargin: '400px' }),
  );

  const feet = () => {
    before.disabled = after.disabled = stale;
    before.hidden = start <= 0;
    before.textContent = busy === -1 ? 'Loading…' : `Show ${Math.min(piece, start)} newer of ${start}`;
    after.hidden = end >= total;
    after.textContent = busy === 1 ? 'Loading…' : `Show ${Math.min(piece, total - end)} more of ${total - end}`;
    watch.unobserve(after);
    // Observed again after each piece (observe() always reports once), so an end still in view asks for the next one.
    if (auto && !after.hidden && !busy && !stale) watch.observe(after);
  };

  /** @param {T[]} items */
  const built = (items) => items.map((item) => ({ item, el: row(item) }));

  /** @param {1 | -1} way */
  function grow(way) {
    if (busy || stale) return;
    const from = way === 1 ? { after: tail } : { before: head };
    const mine = seq;
    /** @param {Page<T, A>} page */
    const add = (page) => {
      if (mine !== seq) return;
      busy = 0;
      const here = new Set(rows.map((r) => id(r.item)));
      const more = built(page.items.filter((x) => !here.has(id(x)))); // one that moved in the order is drawn once
      if (way === 1) {
        rows.push(...more);
        box.append(...more.map((r) => r.el));
        end = page.offset + page.items.length;
        if (page.items.length) tail = String(id(page.items[page.items.length - 1]));
      } else {
        rows.unshift(...more);
        box.prepend(...more.map((r) => r.el));
        start = page.offset;
        if (page.items.length) head = String(id(page.items[0]));
      }
      total = page.total;
      onpage?.(page);
      feet();
    };
    busy = way;
    feet();
    read({ limit: String(piece), ...from }).then(add, (err) => {
      if (mine !== seq) return;
      busy = 0;
      feet();
      watch.unobserve(after); // no loop against a server that is down: the button or the toast asks again
      toast(`Couldn't load more: ${err.message}`, { action: { label: 'Retry', run: () => grow(way) } });
    });
  }

  return {
    el: h('div', { class: 'grow-list' }, before, box, after),
    rows,
    /** All the rows there are, drawn or not. */
    total: () => total,
    /**
     * Start over: the first piece, or the one holding `at`. The rows on screen stay until the new ones are here, and a
     * later load wins over an earlier one still on its way.
     * @param {{ at?: string | number }} [from]
     * @returns {Promise<Page<T, A> | null>} what came, or null when a later load took over
     */
    async load({ at } = {}) {
      const mine = ++seq;
      busy = 0;
      stale = true; // the rows here answer an older question: no piece is added to them, now or if this read fails
      feet();
      const page = await read({ limit: String(piece), ...(at == null ? {} : { at: String(at) }) });
      if (mine !== seq) return null;
      stale = false;
      start = page.offset;
      end = start + page.items.length;
      total = page.total;
      head = page.items.length ? String(id(page.items[0])) : '';
      tail = page.items.length ? String(id(page.items[page.items.length - 1])) : '';
      rows.splice(0, rows.length, ...built(page.items));
      box.replaceChildren(...rows.map((r) => r.el));
      onpage?.(page);
      feet();
      return page;
    },
    /** Draw one row again after its item changed (its place stays). @param {(item: T) => boolean} is @param {T} item */
    replace(is, item) {
      for (const r of rows.filter((x) => is(x.item))) {
        const el = row(item);
        r.el.replaceWith(el);
        Object.assign(r, { item, el });
      }
    },
    /** Take a row out of the list, as a saved change moved it elsewhere, drawn or not. @param {(item: T) => boolean} is */
    remove(is) {
      for (const r of rows.filter((x) => is(x.item))) {
        r.el.remove();
        rows.splice(rows.indexOf(r), 1);
        end--;
      }
      total--;
      feet();
    },
  };
}
