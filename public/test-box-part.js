// The Windows test box option (friends' PCs F10; Cara, 2026-11-29: "Make it opt in, but yeah we should allow them to do
// this easily if they want to add that kind of job to the network"): on a Windows PC's card and at the end of the Connect
// wizard, unticked until its owner ticks it, saying what it costs first, greyed with the reason where it can't be (Home,
// a VM). Ticking makes the box's machine (src/routes/test-box.ts); the PC's SYSTEM task builds it, and its state shows here.
import { api, h } from './base.js';
import { toneChip } from './look.js';
import { openDialog } from './ui/dialog.js';
import { optimistic } from './ui/optimistic.js';

/** @import { MachineRow } from './types.js' */
/** @typedef {NonNullable<MachineRow['test_box']>} TestBox */

/** Microsoft's page for the Windows 11 disk image (ISO): the one download a person does by hand. */
export const ISO_PAGE = 'https://www.microsoft.com/software-download/windows11';
/** What it costs the PC (tools/win-test-box/README.md's costs table). */
export const COSTS =
  'While it runs, the box holds a fifth of this PC’s memory (8–32 GB) and a quarter of its threads (4–8). Its disk grows to about 60–90 GB, and it starts 2 minutes after the PC does. It pauses itself while this PC is short on memory, on battery or a metered connection, or outside lending hours, and whenever you press Pause. A game doesn’t pause it.';

/** The chip and line for where the box stands. @param {TestBox} t @returns {[string, string, string]} */
export function boxWords(t) {
  if (!t.on) return ['neutral', 'Off', ''];
  const s = t.status;
  // Citadel holds it (src/test-box.ts TestBoxes): on purpose, so never a fault, whatever its PC says meanwhile.
  if (t.hold && s?.state === 'saved') return ['neutral', 'Paused', `Citadel shut it down to make room on this PC: ${t.hold}. It starts again by itself.`];
  if (t.hold && s?.state === 'running') return ['neutral', 'Pausing', `It shuts down once what runs in it ends: ${t.hold}. Nothing new starts in it.`];
  if (!s) return ['neutral', 'Waiting for the PC', 'Its agent says how the box is going within a minute of being online.'];
  /** @type {Record<string, [string, string]>} */
  const chips = {
    'no-task': ['warn', 'Update needed'],
    none: ['info', 'Starting'],
    cannot: ['neutral', 'Can’t'],
    'needs-iso': ['warn', 'Needs the ISO'],
    'needs-restart': ['warn', 'Restart needed'],
    building: ['info', 'Making it'],
    joining: ['info', 'Joining'],
    running: ['ok', 'Lending'],
    saved: ['neutral', 'Saved'],
    removing: ['info', 'Removing'],
    failed: ['danger', 'Failed'],
  };
  const [tone, word] = chips[s.state] ?? ['neutral', s.state];
  const line = s.state === 'no-task' ? 'This PC was set up before test boxes. Press Update this PC, paste the line it gives you into PowerShell, and press Yes when Windows asks for admin. The box starts after that.' : s.state === 'none' ? 'Citadel starts making it within a minute.' : s.text;
  return [tone, word, line];
}

/**
 * The option, for its owner (others see nothing). `open`: shown open, as the wizard does; a card keeps it closed until asked.
 * `update`: opens Update this PC, offered beside "Update needed" (#2388's run: it sat only in the card's bottom row).
 * @param {MachineRow} m @param {() => void} redraw @param {{ open?: boolean, mine: boolean, update?: (() => void) | null }} o
 */
export function testBoxPart(m, redraw, { open = false, mine, update = null }) {
  const t = m.test_box;
  if (!t || !mine) return null;
  const [tone, word, line] = boxWords(t);
  const set = (/** @type {boolean} */ on) => {
    const was = { ...t };
    optimistic({
      key: `test-box:${m.id}`,
      sets: `test-box:${m.id}`,
      apply: () => {
        m.test_box = { ...t, on, status: on ? t.status : null };
        redraw();
      },
      send: () =>
        api(`api/machines/${m.id}/test-box`, { method: 'PUT', body: { on } }).then((/** @type {{ machine: MachineRow }} */ back) => {
          m.test_box = back.machine.test_box ?? null;
          redraw();
        }),
      undo: () => {
        m.test_box = was;
        redraw();
      },
      label: `${on ? 'make' : 'remove'} ${m.name}'s test box`,
    });
  };
  // Unticking deletes the box's disk, which takes an hour to make again: it asks first.
  const untick = () => {
    const d = openDialog({
      title: 'Remove the test box?',
      body: [
        h('p', {}, `${m.name}'s test box and its disk are deleted, and its machine leaves this page. Making it again takes 30 to 60 minutes.`),
        h('div', { class: 'row' }, h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'cui-btn', onclick: () => d.close() }, 'Keep it'), h('button', { type: 'button', class: 'cui-btn cui-danger', onclick: () => (d.close(), set(false)) }, 'Remove it')),
      ],
    });
  };
  const tick = h('input', {
    type: 'checkbox',
    checked: t.on,
    disabled: !!t.cannot && !t.on,
    onchange: (/** @type {Event} */ e) => {
      const el = /** @type {HTMLInputElement} */ (e.currentTarget);
      if (el.checked) return set(true);
      el.checked = true;
      untick();
    },
  });
  const box = h(
    'details',
    { class: 'mcard-manners mcard-testbox', open },
    h('summary', { class: 'small' }, h('b', {}, 'Windows test box'), ' ', t.on ? toneChip(tone, word) : toneChip('neutral', t.cannot ? 'Not on this PC' : 'Off')),
    h(
      'div',
      { class: 'mcard-manners-body' },
      h('label', { class: 'row small' }, tick, 'Also lend a Windows test box'),
      t.cannot && !t.on ? h('p', { class: 'muted small' }, `${t.cannot}.`) : h('p', { class: 'muted small' }, 'A Windows PC inside this one that Citadel makes and looks after, for schemes’ Windows screen and desktop CI jobs. ', COSTS),
      // Update needed: the step and its button in one warn notice, under the chip that says so.
      t.on && t.status?.state === 'no-task' && update
        ? h('div', { class: 'cui-notice small mcard-testbox-update', 'data-tone': 'warn', role: 'status' }, h('p', {}, line), h('button', { type: 'button', class: 'secondary small', onclick: update }, 'Update this PC'))
        : t.on && line
          ? h('p', { class: 'small', role: 'status' }, line, t.status?.state === 'needs-iso' ? [' ', h('a', { href: ISO_PAGE, target: '_blank', rel: 'noopener' }, 'Microsoft’s Windows 11 download page')] : null)
          : null,
    ),
  );
  return box;
}
