// Quick trains on a Releases card (#2245, ADR 0035): the card's Quick trains row and the "⚡ quick" tags the line's rows
// carry. Moved out of releases.js (#2377) to keep it under its size budget.
import { ago, h, pacificClock } from './base.js';
import { mountTips } from './ui/tip.js';
/** @import { QuickInfo } from './types/releases.js' */

/**
 * Quick trains (#2245, take A "In the line", Cara picked 2026-11-27; ADR 0035): off says so and why; a quick train shipped
 * says it is live with the full tests running behind until they pass; a red names its files, the ship it was pinned on
 * and that ship's minion. The quick train waiting sits in the line below (changeList).
 */
export const QUICK_TIP = 'A quick train ships low-risk changes that touch nothing sensitive on a quick check (the always tests and their own affected tests), right after the full train ahead. The full tests then run on main behind it.';
const QUICK_OFF_TIP = "Off until a person turns quick trains on after the one-week recount of ships, on or after Dec 4, with #1896's failing test looked up (ADR 0035 says how). Until then every ship takes the full train.";
/** @type {ReturnType<typeof mountTips> | null} */
let quickTips = null;
/** @param {string} tip @param {...(string | Node)} kids */
export const quickTip = (tip, ...kids) => {
  quickTips ??= mountTips(document.body, { selector: '.rel-qtip[data-tip]', tapOpens: true });
  return h('span', { class: 'rel-qtip', tabindex: 0, 'data-tip': tip }, ...kids);
};
/** The "⚡ quick" tag on a quick train's rows. */
export const quickTag = () => quickTip(QUICK_TIP, h('span', { class: 'rel-qtag' }, '⚡ quick'));
/** @param {number} projectId @param {number[]} ns */
const shipLinks = (projectId, ns) => ns.flatMap((n, i) => [i ? ', ' : '', h('a', { href: `#/p/${projectId}/t/${n}` }, `#${n}`)]);
/** @param {number} projectId @param {QuickInfo | undefined} q @param {boolean} inLine whether a quick train waits in the line below */
export function quickBlock(projectId, q, inLine) {
  if (!q) return '';
  const boxes = [
    ...q.reds.map((r) =>
      h(
        'div',
        { class: 'rel-quick red' },
        h('b', {}, '⚡ Quick train · full tests red'),
        h('div', {}, ...r.ids.flatMap((id, i) => [i ? ', ' : '', h('code', {}, id)]), r.n != null ? [' fail', r.ids.length === 1 ? 's' : '', ' on ', ...shipLinks(projectId, [r.n]), "'s ship alone."] : " failed on main and couldn't be put on one ship."),
        h('div', { class: 'muted' }, r.n == null ? 'The Taskmaster has it.' : r.escalated ? `#${r.n} was told and goes first; the Taskmaster has it too.` : `#${r.n} was told at ${pacificClock(r.at)} and goes first; the Taskmaster hears at ${pacificClock(r.escalateAt)} if it isn't fixed.`),
      ),
    ),
    q.pinning && h('div', { class: 'rel-quick red' }, h('b', {}, '⚡ Quick train · full tests red: finding whose ship'), h('div', {}, ...q.pinning.ids.flatMap((id, i) => [i ? ', ' : '', h('code', {}, id)]), ' run alone on ', ...shipLinks(projectId, q.pinning.ships), ', oldest first.')),
    ...q.behind.map((b) =>
      h(
        'div',
        { class: 'rel-quick' },
        quickTip(QUICK_TIP, h('b', {}, `⚡ Quick train · ${Math.max(b.ships.length, 1)} ship${b.ships.length > 1 ? 's' : ''} · live`)),
        ' · full tests running behind',
        h('div', { class: 'muted' }, ...shipLinks(projectId, b.ships), b.ships.length ? ' · ' : '', `live ${ago(b.at)} · `, b.running ? 'the full run is going now' : "waiting for the next full train's run, which counts"),
      ),
    ),
  ].filter(Boolean);
  const pill = !q.on
    ? h('p', { class: 'rel-qline' }, quickTip(QUICK_OFF_TIP, h('span', { class: 'rel-qtag off' }, '⚡ Quick trains: off')), h('span', { class: 'muted' }, "waiting on the one-week recount, on or after Dec 4, and #1896's failing test"))
    : !inLine && !boxes.length
      ? h('p', { class: 'rel-qline' }, quickTip(QUICK_TIP, h('span', { class: 'rel-qtag' }, '⚡ Quick trains: on')), h('span', { class: 'muted' }, 'none in line'))
      : '';
  return [...boxes, pill];
}
