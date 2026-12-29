// Removing a machine on the Machines page (Build 7 #2044; specs/worker-machines.md §4): its row says Removing… at the click,
// and a worker's owner gets the command that takes the worker off that PC, in a block that outlives the row. A Windows PC's
// owner also gets the admin PowerShell that takes its test box (its VM, disk, SYSTEM task and kit) off it (Plot 12).
/** @import { MachineRemoveReply, MachineRow } from './types.js' */
import { account, api, h, openView } from './base.js';
import { allRows } from './machine-rows.js';
import { markdownElement } from './ui/markdown.js';
import { optimistic } from './ui/optimistic.js';

/** @typedef {{ name: string, command: { tag: 'powershell' | 'bash', command: string } | null, testbox?: string | null }} Removal */
/** The removals this app has started, until Done: kept over redraws and page switches. @type {Map<string, Removal>} */
const removals = new Map();
// A test box's leftovers command is kept in this browser until Done, so a reload brings it back (shortcut: this browser only, not another device, and not told apart by who is signed in; upgrade to a per-owner setting if that is asked for).
const KEPT = 'cc-machine-removals';
try {
  for (const [id, r] of Object.entries(JSON.parse(localStorage.getItem(KEPT) || '{}'))) if (r?.testbox) removals.set(id, { name: r.name, command: null, testbox: r.testbox });
} catch {}
/** Writes what this tab holds into what other tabs saved; `done` is an id just dismissed. @param {string} [done] */
const keep = (done) => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEPT) || '{}');
    if (done) delete saved[done];
    for (const [id, r] of removals) if (r.testbox) saved[id] = { name: r.name, testbox: r.testbox };
    localStorage.setItem(KEPT, JSON.stringify(saved));
  } catch {}
};
/** @type {Set<string>} */
const seen = new Set();

// A removed machine's id goes to the next one added, so its created time is part of the key.
/** @param {Pick<MachineRow, 'id' | 'created_at'>} m */
const key = (m) => `${m.id}:${m.created_at}`;

/** Its row shows Removing…: clicked here, or the server says it is draining. @param {unknown} row a MachineRow of view.machines */
export const removing = (row) => {
  const m = /** @type {Pick<MachineRow, 'id' | 'created_at' | 'removing'>} */ (row);
  return !!m.removing || removals.has(key(m));
};

/**
 * The command that takes a removed worker off its PC, for the shell that PC's worker ran in; null when it had none.
 * @param {Pick<MachineRow, 'worker'>} machine
 * @param {MachineRemoveReply} reply
 */
export function uninstallFor(machine, reply) {
  // A 202 means copies or turns of a worker are there, whatever the row had heard of it.
  if (!reply.removing && !machine.worker?.host) return null;
  /** @type {'powershell' | 'bash'} */
  const tag = machine.worker?.wsl ? 'powershell' : 'bash';
  return { tag, command: reply.uninstall[tag] };
}

/**
 * DELETE it. `redraw` draws the list again, `drop` takes its row out of it.
 * @param {Pick<MachineRow, 'id' | 'name' | 'created_at' | 'worker'>} machine
 * @param {{ redraw: () => void, drop: () => void }} fns
 */
export function sendRemoval(machine, { redraw, drop }) {
  optimistic({
    key: `machine:${machine.id}`,
    apply: () => {
      removals.set(key(machine), { name: machine.name, command: null });
      redraw();
    },
    send: () => api(`api/machines/${machine.id}`, { method: 'DELETE' }),
    undo: () => {
      removals.delete(key(machine));
      redraw();
    },
    label: `remove ${machine.name}`,
  }).then(
    (reply) => {
      const command = uninstallFor(machine, reply);
      if (command || reply.testbox) removals.set(key(machine), { name: machine.name, command, testbox: reply.testbox ?? null });
      else removals.delete(key(machine));
      keep();
      // A 202 keeps its row until its agent has cleared the copies there.
      if (reply.removing) redraw();
      else drop();
    },
    () => {}, // the toast said so
  );
}

/** @type {Record<'powershell' | 'bash', string>} */
const WHERE = { powershell: 'in a normal PowerShell window on that PC (not as administrator)', bash: 'in a terminal on that computer' };

/**
 * The commands to run, above the list.
 * @param {HTMLElement | null} el
 * @param {() => void} redraw
 */
export function renderRemovals(el, redraw) {
  if (!el) return;
  // One draining that this page never clicked (its owner's reload or other tab): its command is kept from here on too.
  // A VM (Build 10 H4) is inside its computer's row, so it is still there while it is.
  const machines = allRows(/** @type {MachineRow[]} */ (openView().machines));
  for (const m of machines) if (m.removing && m.owner_id === account?.id) removals.set(key(m), { name: m.name, command: uninstallFor(m, { removing: true, uninstall: /** @type {MachineRemoveReply['uninstall']} */ (m.removing) }), testbox: removals.get(key(m))?.testbox ?? null });
  // A test box's command waits until its PC's row is gone: while it drains, its box may still be running a job.
  const shown = /** @type {[string, Removal, boolean][]} */ ([...removals].map(([id, r]) => [id, r, machines.some((m) => key(m) === id)])).filter(([, r, there]) => r.command || (r.testbox && !there));
  // Left alone while nothing changed, so a selection in a command survives the list's redraws.
  const drawn = JSON.stringify(shown);
  if (el.dataset.drawn === drawn) return;
  el.dataset.drawn = drawn;
  el.replaceChildren(
    ...shown.map(([id, { name, command, testbox }, there]) => {
      const done = h('button', { type: 'button', class: 'secondary small' }, 'Done');
      done.onclick = () => {
        removals.delete(id);
        seen.delete(id);
        keep(id);
        redraw();
      };
      const box = h(
        'div',
        { class: 'machine-setup machine-removal' },
        h('b', {}, there ? `Removing ${name}…` : `${name} is removed`),
        ...(command
          ? [
              there ? h('p', { class: 'cui-notice', 'data-tone': 'warn' }, `Don't run this yet. Turns running there finish and its copies are cleared first: wait until ${name} leaves the list below.`) : '',
              h('p', { class: 'small' }, `${there ? 'Then, to' : 'To'} take the worker off it, run this ${WHERE[command.tag]}:`),
              markdownElement(`\`\`\`${command.tag}\n${command.command}\n\`\`\``),
            ]
          : []),
        // Nothing reaches the PC once its row goes, so what Citadel's admin step put there for a test box stays until this runs.
        ...(testbox && !there
          ? [
              h('p', { class: 'cui-notice', 'data-tone': 'warn' }, `On a Windows Pro PC, Citadel's lend setup leaves its Windows test box task on ${name}, with the box's VM and its disk if one was made. To take them off, run this in PowerShell as administrator on that PC:`),
              markdownElement(`\`\`\`powershell-admin\n${testbox}\n\`\`\``),
            ]
          : []),
        there ? '' : h('div', { class: 'row' }, h('span', { class: 'spacer' }), done),
      );
      box.dataset.name = name;
      // Remove was pressed down the list, so a command new on the page is brought into sight.
      if (!seen.has(id)) requestAnimationFrame(() => box.scrollIntoView({ block: 'nearest' }));
      seen.add(id);
      return box;
    }),
  );
}
