// The waits-on chip (#2339, from #2335's picked take A): a release, a change or a minion's wait as one chip and one next
// line, from the server's WaitsOn (src/waits-on.ts). Its colour says whether a person must act (amber: someone must,
// accent: you can, blue: it moves by itself, grey: on purpose, red: something queued is blocked); its icon says who
// (a person, a minion, a runner, a machine, a timer, on purpose). The CI and Machines readouts reuse it (#2340, #2341).
import { h, pacificClock, svg } from './base.js';
import { shortSpan } from './releasemath.js';

/** @import { WaitsOn } from './types/releases.js' */

/** Each icon's strokes, on a 16 px box (the mock's set). @type {Record<string, string[]>} */
const PATHS = {
  person: ['M8 2.6a2.6 2.6 0 1 1 0 5.2a2.6 2.6 0 1 1 0-5.2Z', 'M2.8 14c.6-2.8 2.7-4.3 5.2-4.3s4.6 1.5 5.2 4.3'],
  minion: ['M8 1.8 14.2 8 8 14.2 1.8 8Z', 'M8 6.6a1.4 1.4 0 1 1 0 2.8a1.4 1.4 0 1 1 0-2.8Z'],
  runner: ['M4 3h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z', 'M5 6.5 7 8l-2 1.5M8.5 10h2.5'],
  machine: ['M3.3 2.5h9.4a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H3.3a1.5 1.5 0 0 1-1.5-1.5V4a1.5 1.5 0 0 1 1.5-1.5Z', 'M5.5 14h5M8 11v3'],
  self: ['M8 2a6 6 0 1 1 0 12a6 6 0 1 1 0-12Z', 'M8 4.6V8l2.4 1.6'],
  rest: ['M12.8 9.6A5.4 5.4 0 0 1 6.4 3.2a5.4 5.4 0 1 0 6.4 6.4Z'],
  blocked: ['M8 1.8 14.6 13.6H1.4Z', 'M8 6.2v3.2M8 11.6v.1'],
};

/** @param {string} on */
const waitsIcon = (on) => svg('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, ...(PATHS[on] ?? PATHS.self).map((d) => svg('path', { d })));

/** Whether the viewer can give this go themselves: a person's go with its card, in a scheme they're a member of (Cara, 2026-11-28, Q1 "Yes"). */
/** @param {WaitsOn} w @param {boolean} member */
export const yoursToGive = (w, member) => member && w.on === 'person' && !!w.card;

/** The chip's tone: whether a person must act, and whether it's you. @param {WaitsOn} w @param {boolean} [you] */
export const waitsTone = (w, you = false) => (you ? 'you' : w.on === 'person' || w.on === 'machine' ? 'act' : w.on === 'rest' ? 'rest' : w.on === 'blocked' ? 'bad' : 'auto');

/** How long it has waited, short ("34m"), so the chip fits a narrow row; the clock it began at is in its hover. @param {WaitsOn} w @param {number} [now] */
export const waitsSince = (w, now = Date.now()) => shortSpan(now - w.since);

/** The chip's hover and tap tip: the why and the clock it began at. @param {WaitsOn} w */
export const waitsWhy = (w) => `${w.why} · since ${pacificClock(w.since)}`;

/**
 * The chip: its icon, its words ("Waits on Alex's go", or "Needs your go" when `you` can give it) and how long; its
 * hover says the why and the clock it began at. @param {WaitsOn} w @param {{ you?: boolean, now?: number, since?: boolean }} [o] (`since: false` leaves the time off, for a chip whose words carry their own)
 */
export function waitsChip(w, { you = false, now = Date.now(), since = true } = {}) {
  return h('span', { class: `wo t-${waitsTone(w, you)}`, title: waitsWhy(w), 'data-on': w.on }, waitsIcon(w.on), h('b', {}, you ? 'Needs your go' : w.chip), since ? h('span', { class: 'since' }, ` · ${waitsSince(w, now)}`) : '');
}

/**
 * The one next step, as the row's second line: "→ Alex or another member: open the Ship It card · PR #265". The card
 * or page links open in the app; a tap on them doesn't open the row under them. @param {WaitsOn} w @param {{ you?: boolean }} [o]
 */
export function waitsNext(w, { you = false } = {}) {
  /** @param {string} href @param {string} text */
  const link = (href, text) => h('a', { href, onclick: (/** @type {Event} */ e) => e.stopPropagation() }, text);
  const lead = w.on === 'person' && w.card ? (you ? 'You can give it: ' : w.who ? `${w.who} or another member: ` : 'Any member: ') : '';
  return h('div', { class: 'wo-next' }, h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), lead, w.card ? link(w.card, w.next) : w.next, w.detail ? ` · ${w.detail}` : '', w.page ? [' · ', link(w.page.href, w.page.label)] : '', w.blocks ? h('span', { class: 'wo-blocks' }, ` · holds up ${w.blocks}`) : '');
}
