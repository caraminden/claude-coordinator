// The Orders menus' groups (#2841): the panel's and the phone list's. A folding group is collapsed until someone opens it,
// remembered in this browser, and open while one of its pages shows.
import { h, view } from './base.js';
/** @import { View } from './types.js' */

/** @typedef {import('./settings-pages.js').PageGroup} PageGroup */
/** @typedef {import('./settings-pages.js').PageRow} PageRow */

const OPEN = 'citadel.ordersRecords';
// Whether the last page shown was one of the group's: the list it goes back to (a phone's "‹ Orders") shows it open.
let cameFrom = false;

/** @param {{ kind: string }[]} items @param {Record<string, unknown>} attrs @param {Record<string, unknown>} head @param {string} label @param {HTMLElement} body */
function fold(items, attrs, head, label, body) {
  const { main } = /** @type {View} */ (view);
  if (main !== 'orders') cameFrom = items.some((r) => r.kind === main);
  let saved = false;
  try {
    saved = localStorage.getItem(OPEN) === '1';
  } catch {
    // Remembering is best effort: with storage blocked the group just starts collapsed.
  }
  const onclick = (/** @type {Event} */ e) => {
    // The click lands before the toggle, so `open` is still the old state.
    const next = /** @type {HTMLDetailsElement} */ (/** @type {Element} */ (e.currentTarget).parentElement).open ? '0' : '1';
    cameFrom = false;
    try {
      localStorage.setItem(OPEN, next);
    } catch {
      // Best effort, as above.
    }
  };
  return h('details', { ...attrs, open: saved || cameFrom }, h('summary', { ...head, onclick }, label), body);
}

/** A group of the panel's Orders tab. @param {PageGroup} group @param {(r: PageRow) => HTMLElement} link */
export function paneGroup([label, hue, items, , folds], link) {
  const attrs = { class: 'orders-group', 'data-hue': hue };
  const head = { class: 'orders-group-label' };
  const links = items.map(link);
  return folds ? fold(items, attrs, head, label, h('div', { class: 'orders-group' }, links)) : h('div', attrs, h('span', head, label), links);
}

/** A group of the full-page list (settingsHome). @param {PageGroup} group @param {(r: PageRow, hue: string) => HTMLElement} row */
export function listGroup([label, hue, items, , folds], row) {
  const head = { class: 'settings-section', 'data-hue': hue };
  const rows = h(
    'div',
    { class: 'settings-rows' },
    items.map((r) => row(r, hue)),
  );
  return folds ? fold(items, { class: 'orders-records' }, head, label, rows) : [h('h3', head, label), rows];
}
