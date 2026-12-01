// A lent PC's agent on its machine card (#2416, friends' PCs F1): "Needs you to sign in" while the copy Windows started at
// boot holds it, and two copies on one token side by side, each with its PC and install and Keep this one. Citadel keeps
// the second copy off until its owner keeps one (src/machines.ts connectAgent); the other stays off until picked.

import { ago, api, h, view } from './base.js';
import { toneChip } from './look.js';
import { optimistic } from './ui/optimistic.js';

/** @import { MachineAgentCopy, MachineCopies, MachineRow } from './types.js' */

/** The row as the page last heard it, so an undo lands on the copy a broadcast put there meanwhile. @param {MachineRow} m */
const current = (m) => /** @type {MachineRow[] | undefined} */ (view?.machines)?.find((x) => x.id === m.id) ?? m;

/** The sign-in line, while nobody is signed in: its agent is the boot copy, or its desktop CI starts are refused for it (#2594). @param {MachineRow} m */
export function signInLine(m) {
  if (!m.signed_out) return null;
  return h('p', { class: 'cui-notice small mcard-signin', 'data-tone': 'info' }, 'Needs you to sign in: nobody is signed in to Windows on this PC. CI and builds still run here, but desktop jobs wait until someone signs in.');
}

/** @param {MachineAgentCopy} c @param {MachineAgentCopy} k */
const same = (c, k) => c.host.toLowerCase() === k.host.toLowerCase() && (!c.instance || !k.instance || c.instance === k.instance);

/**
 * Both copies, each with Keep this one; once its owner kept one, the one turned away with a way to keep it instead.
 * @param {MachineRow} m @param {() => void} redraw @param {boolean} canPick its owner, or an admin
 */
export function copiesPart(m, redraw, canPick) {
  const c = m.copies;
  if (!c) return null;
  /** @param {MachineCopies} to */
  const set = (to) => {
    current(m).copies = to;
    redraw();
  };
  /** @param {MachineAgentCopy} keep */
  const pick = (keep) => {
    const was = current(m).copies ?? c;
    // The one kept is connected (or takes the row within a minute); the other is the one kept off.
    const other = [c.here, c.other].find((x) => x && !same(x, keep)) ?? c.other;
    optimistic({
      key: `machine-keep-copy:${m.id}`,
      apply: () => set({ here: keep, other: { ...other, seen: c.other.seen }, picked: true, kept: { host: keep.host, instance: keep.instance } }),
      send: () => api(`api/machines/${m.id}/keep-copy`, { method: 'POST', body: { host: keep.host, instance: keep.instance } }),
      undo: () => set(was),
      label: `keep the copy on ${keep.host || 'that PC'}`,
    });
  };
  /** @param {MachineAgentCopy} x @param {string} state */
  const row = (x, state) => {
    const kept = c.picked && !!c.kept && same(x, { ...x, ...c.kept });
    return h(
      'li',
      { class: 'row mcard-copy' },
      h('div', {}, h('strong', {}, x.host || 'An unnamed PC'), h('span', { class: 'muted small' }, ` · ${state}${x.boot ? ' · started at boot' : ''}`), x.path ? h('div', { class: 'muted small' }, x.path) : null),
      h('span', { class: 'spacer' }),
      kept ? toneChip('ok', 'Kept') : canPick ? h('button', { type: 'button', class: 'secondary small', title: c.picked ? 'Turn the other copy away instead: this one takes the row within a minute' : 'Keep this copy on; the other stays off until you pick it', onclick: () => pick(x) }, 'Keep this one') : null,
    );
  };
  const tried = `kept off, tried ${ago(c.other.seen)}`;
  return h(
    'div',
    { class: 'cui-notice small mcard-copies', 'data-tone': c.picked ? 'info' : 'warn' },
    h('p', {}, c.picked ? `${c.other.host || 'Another PC'} is kept off: you kept ${c.kept?.host || 'the other copy'}. Remove its install there to stop it trying.` : "Two copies use this machine's token. Citadel keeps the second off until you keep one:"),
    h('ul', { class: 'mcard-copy-list' }, c.here ? row(c.here, 'connected') : null, row(c.other, tried)),
  );
}
