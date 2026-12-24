// What a computer lends and when, in its opened row on the Machines page (#2939, out of machine-card.js): Pause, its
// owner's manners (When it lends), the CI jobs there now, and what Citadel keeps on its disk.
import { account, api, h, view } from './base.js';
import { hueRow, meter, moreHelp, schemeTag, toneChip } from './look.js';
import { heldLabel, SHARED_ROLES } from './machine-health.js';
import { roleOf } from './machine-role-cards.js';
import { openMenu } from './ui/menu.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @import { MachineRow } from './types.js' */
/** @typedef {() => void} Redraw */
/** @typedef {import('./types/ci.js').CiPoolMachine} CiPoolMachine */

/** A span in minutes or hours, from `since` (ms) to now. @param {number} since */
const forSpan = (since) => {
  const min = Math.max(0, Math.round((Date.now() - since) / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};

/** @typedef {NonNullable<CiPoolMachine['use']>} CiUse */

/**
 * Change a machine's pause or busy spell at once, the request behind; a failure puts it back with a toast and Retry.
 * @param {CiPoolMachine} c @param {Redraw} redraw @param {string} path @param {unknown} body @param {(u: CiUse) => CiUse} next @param {string} label
 */
export function changeUse(c, redraw, path, body, next, label) {
  const was = { use: c.use, off: c.off };
  optimistic({
    key: `ci-use:${c.id}`,
    sets: `ci-use:${c.id}:${path}`,
    apply: () => {
      c.use = next(c.use ?? { pause: null, busy: null });
      // The chip and the line say it at once; the server's own words come with its answer.
      c.off = c.off === 'is offline' ? c.off : c.use.pause ? `is paused ${c.use.pause.words}` : c.use.held ? `is ${c.use.held}` : c.use.busy?.memory && !c.use.busy.anyway ? `is stepping back: ${c.use.busy.why}` : null;
      redraw();
    },
    send: () =>
      api(`api/machines/${c.id}/${path}`, { method: 'POST', body }).then((/** @type {CiUse} */ u) => {
        c.use = u;
        redraw();
      }),
    undo: () => {
      Object.assign(c, was);
      redraw();
    },
    label,
  });
}

/** @param {CiPoolMachine} c @param {Redraw} redraw */
export const resumeCi = (c, redraw) => changeUse(c, redraw, 'ci-pause', { for: null }, (u) => ({ ...u, pause: null }), `resume CI on ${c.name}`);

const PAUSES = /** @type {const} */ ([
  ['hour', 'For an hour', 'for an hour'],
  ['tomorrow', 'Until tomorrow, 8 AM', 'until tomorrow morning'],
  ['resumed', 'Until I resume', 'until resumed'],
]);

/**
 * Pause, Resume and stepping back (Build 11 P4, spec section 6): paused, no new CI job starts here and running ones finish;
 * while its owner is in a game or works it hard, the pool leaves them room (fewer new jobs, #2333) and says why, steps back
 * only on short memory, and "Run CI anyway" gives back the usual room for that spell.
 * @param {CiPoolMachine} c @param {Redraw} redraw
 */
export function ciUsePart(c, redraw) {
  if (!c.use || c.off === 'is offline') return null;
  const { pause, busy } = c.use;
  const btn = (/** @type {string} */ label, /** @type {(e: MouseEvent) => void} */ onclick, title = '') => h('button', { type: 'button', class: 'secondary small', title, onclick }, label);
  const pick = (/** @type {MouseEvent} */ e) => {
    const r = /** @type {HTMLElement} */ (e.currentTarget).getBoundingClientRect();
    openMenu(
      {
        kind: 'Pause CI',
        name: c.name,
        items: PAUSES.map(([kind, label, words]) => ({
          label,
          run: () => changeUse(c, redraw, 'ci-pause', { for: kind }, (u) => ({ ...u, pause: { until: null, by: account?.name ?? 'you', at: Date.now(), words } }), `pause CI on ${c.name}`),
        })),
        foot: 'Running jobs finish; no new one starts here.',
      },
      r.left,
      r.bottom,
    );
  };
  const anyway = () => changeUse(c, redraw, 'ci-anyway', {}, (u) => ({ ...u, busy: u.busy && { ...u.busy, anyway: true } }), `run CI anyway on ${c.name}`);
  const names = new Map((view?.projects ?? []).map((p) => [p.id, p.name]));
  const nameOf = (/** @type {number} */ id) => names.get(id) ?? 'another scheme';
  const pooled = [...new Set((roleOf(/** @type {MachineRow} */ ({ id: c.id }), 'ci')?.projects ?? []).map(nameOf))];
  const holds = pooled.length ? pooled.join(', ') : 'CI';
  const held = pause ? h('div', { class: 'muted' }, h('div', {}, h('b', {}, 'Holds: '), pooled.length ? `${holds} (runner pool)` : 'the runner pool'), h('div', {}, `Resume lets ${holds} start here again.`)) : null;
  return h(
    'div',
    { class: 'lend-use' },
    !pause && c.use.held
      ? [h('span', {}, h('b', {}, `${heldLabel(c.use.held)}.`), h('span', { class: 'muted' }, ` Not lending now: ${c.name} is ${c.use.held}. No new CI job starts here; running ones finish.`)), btn('Pause', pick)]
      : pause
        ? [h('span', {}, h('b', {}, `Paused ${pause.words}`), h('span', { class: 'muted' }, ` by ${pause.by}: no new CI job starts here; running ones finish.`)), btn(`Resume ${holds}`, () => resumeCi(c, redraw))]
        : busy && !busy.anyway
          ? busy.memory
            ? [h('span', {}, h('b', {}, `Stepping back: ${busy.why}.`), h('span', { class: 'muted' }, " No new CI job starts here until it's quiet again; running ones finish.")), h('span', { class: 'lend-acts' }, btn('Run CI anyway', anyway, 'Start CI jobs here again until this clears'), btn('Pause', pick))]
            : // A busy spell narrows CI's room rather than stopping it (Cara, 2026-11-28, #2275: "run a few at a time while I am playing a game").
              [
                h('span', {}, h('b', {}, `Leaving you room: ${busy.why}.`), h('span', { class: 'muted' }, " Fewer new CI jobs start here, keeping more of the PC free for you until it's quiet again; running ones finish.")),
                h('span', { class: 'lend-acts' }, btn('Run CI anyway', anyway, 'Use the usual room until this clears'), btn('Pause', pick)),
              ]
          : [busy ? h('span', { class: 'muted' }, `Running CI anyway: ${busy.why}.`) : null, h('span', { class: 'spacer' }), btn('Pause', pick, 'Start no new CI jobs here for a while')],
    held,
  );
}

/** @typedef {NonNullable<MachineRow['manners']>} Manners */

/**
 * The profile model's self-check (#2543): how often CI put this PC over 90% in the last day, and how cautious that makes it.
 * @param {Manners} cur
 */
function selfCheckLine(cur) {
  const s = cur.self_check;
  if (!s) return h('p', { class: 'muted small' }, "CI over 90%: not counted yet. The count comes from this PC's Windows runner agent, and none has sent a reading in the last day.");
  if (!s.ran) return h('p', { class: 'muted small' }, 'CI over 90%: no CI ran here in the last day.');
  const pct = Math.round((s.over / s.ran) * 1000) / 10;
  const chance = s.risk > 0 ? `1 burst in ${Math.round(1 / s.risk)}` : 'no burst';
  return h('p', { class: 'muted small' }, `CI over 90%: ${Math.round(s.over)} of the ${Math.round(s.ran)} minutes CI ran here in the last day (${pct}%). Past 2% it starts jobs more carefully for a day: now ${chance} may pass 90%.`);
}

/**
 * Its owner's manners (friends' PCs F4; Cara, 2026-11-29, "Good-guest limits"): lending hours in their own time zone, wait
 * on battery and on a metered connection, and an upload cap. They hold only new work, for every role it lends (CI, builds,
 * GPU jobs); each change shows at once and goes behind, and a failure puts it back with a toast and Retry.
 * @param {MachineRow} m @param {CiPoolMachine | null} c @param {Redraw} redraw @param {string} [host] the PC a VM runs on
 */
export function mannersPart(m, c, redraw, host = '') {
  const cur = m.manners;
  if (!cur || m.owner_id !== account?.id || !SHARED_ROLES.some((k) => roleOf(m, k)?.on)) return null;
  // A VM follows its PC's (Cara, 2026-11-29, "Follow its PC"): the PC's row sets them.
  if (m.vm_of != null) return h('p', { class: 'muted small' }, `These follow ${host || 'the PC it runs on'}: ${mannersWords(m)}.`);
  // The pool's newer word on what holds it, where CI is lent; the machine row's otherwise.
  const held = c?.use ? (c.use.held ?? null) : cur.held;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const save = (/** @type {Partial<Manners>} */ change, /** @type {string} */ label) => {
    const was = Object.fromEntries(Object.keys(change).map((k) => [k, cur[/** @type {keyof Manners} */ (k)]]));
    optimistic({
      key: `machine-manners:${m.id}`,
      sets: `machine-manners:${m.id}:${Object.keys(change)}`,
      apply: () => {
        m.manners = { ...cur, ...change };
        redraw();
      },
      send: () =>
        api(`api/machines/${m.id}/manners`, { method: 'POST', body: change }).then((/** @type {Manners} */ back) => {
          m.manners = { ...back, self_check: cur.self_check };
          redraw();
        }),
      undo: () => {
        m.manners = { ...(m.manners ?? cur), ...was };
        redraw();
      },
      label: `${label} on ${m.name}`,
    });
  };
  const hours = cur.hours;
  const time = (/** @type {'from' | 'to'} */ end, /** @type {string} */ label) =>
    h('input', {
      type: 'time',
      value: hours?.[end] ?? '',
      'aria-label': label,
      id: `machine-lend-${end}-${m.id}`,
      onchange: (/** @type {Event} */ e) => {
        const v = /** @type {HTMLInputElement} */ (e.currentTarget).value;
        if (hours && v) save({ hours: { ...hours, [end]: v } }, 'change the lending hours');
      },
    });
  const check = (/** @type {'battery' | 'metered'} */ k, /** @type {string} */ label) => h('label', { class: 'row small' }, h('input', { type: 'checkbox', checked: cur[k], onchange: (/** @type {Event} */ e) => save({ [k]: /** @type {HTMLInputElement} */ (e.currentTarget).checked }, `change "${label}"`) }), label);
  const upload = h('input', {
    type: 'number',
    min: '1',
    max: '10000',
    step: '1',
    placeholder: 'no cap',
    value: cur.upload_mbps === null ? '' : String(cur.upload_mbps),
    'aria-label': 'Upload cap in Mbit/s',
    class: 'lend-num',
    id: `machine-upload-${m.id}`,
    onchange: (/** @type {Event} */ e) => {
      const raw = /** @type {HTMLInputElement} */ (e.currentTarget).value.trim();
      const n = raw === '' ? null : Number(raw);
      if (n !== null && (!Number.isInteger(n) || n < 1 || n > 10_000)) return toast('Upload cap: a whole number of Mbit/s from 1 to 10000, or blank for no cap', { tone: 'danger' });
      save({ upload_mbps: n }, 'set the upload cap');
    },
  });
  return h(
    'div',
    { class: 'lend-manners' },
    held && !c?.use ? h('div', {}, toneChip('warn', heldLabel(held))) : null,
    h(
      'div',
      { class: 'row small' },
      h('span', {}, 'Lend'),
      h(
        'select',
        {
          'aria-label': 'Lending hours',
          id: `machine-lend-${m.id}`,
          onchange: (/** @type {Event} */ e) => save({ hours: /** @type {HTMLSelectElement} */ (e.currentTarget).value === 'any' ? null : { from: '22:00', to: '08:00', zone } }, 'change the lending hours'),
        },
        h('option', { value: 'any', selected: !hours }, 'any time'),
        h('option', { value: 'hours', selected: !!hours }, 'only from'),
      ),
      hours ? [h('span', { class: 'row lend-range' }, time('from', 'Lending from'), h('span', {}, 'to'), time('to', 'Lending until')), h('span', { class: 'muted' }, hours.zone === zone ? 'your time' : hours.zone)] : null,
      moreHelp(
        `lend-${m.id}`,
        'What waits, and what doesn’t',
        h(
          'p',
          {},
          'Only new work waits; running jobs finish, and the PC stays awake only while one runs. A GPU job also keeps its own job hours; "Run now" skips both. Your turns, CI, builds, GPU jobs and Windows screens here share one count through the scheduler, and your turns start here first once perigee fills up. A CI job starts here when the measured use of this PC, plus what the jobs running here may still do, stays under 80% of it (90% for a short burst).',
        ),
        // The profile model places every PC's CI (#2543, #2672): its self-check, where it lends CI.
        roleOf(m, 'ci')?.on ? selfCheckLine(cur) : null,
      ),
    ),
    check('battery', 'Wait while it runs on battery'),
    check('metered', 'Wait on a metered connection'),
    h('label', { class: 'row small' }, 'CI uploads at most', upload, 'Mbit/s'),
  );
}

/** When it lends, in a line: "Any time, waits on battery and metered". @param {MachineRow} m */
export function mannersWords({ manners: cur }) {
  if (!cur) return 'Any time';
  const waits = [cur.battery ? 'on battery' : '', cur.metered ? 'on metered' : ''].filter(Boolean).join(' and ');
  return [cur.hours ? `${cur.hours.from} to ${cur.hours.to}` : 'Any time', waits && `waits ${waits}`, cur.upload_mbps ? `uploads up to ${cur.upload_mbps} Mbit/s` : ''].filter(Boolean).join(', ');
}

/**
 * What a CI job kind's runs measured, which its size comes from once there is one (#2333): "measured 13.2 over 5 runs".
 * @param {import('./types/ci.js').CiPoolMeasured} m
 */
export const measuredWords = (m) => {
  if (!m) return 'not measured yet';
  const runs = (/** @type {number} */ n) => `${n} run${n === 1 ? '' : 's'}`;
  return `measured ${m.threads} over ${runs(m.runs)}${m.mem ? `; ${m.mem.gb} GB of memory over ${runs(m.mem.runs)}` : ''}`;
};

/**
 * What Citadel keeps on the PC, under its limit (friends' PCs F3), and the caches deleted for that limit in the last day
 * (#2528), so a build that starts cold there explains itself. Null until its runner agent has measured.
 * @param {CiPoolMachine | null} c
 */
export function keepsLine(c) {
  const d = c?.disk;
  if (d?.used_gb == null) return null;
  /** @type {Map<string, { n: number, gb: number }>} */
  const byRepo = new Map();
  for (const x of d.cut ?? []) {
    const repo = x.folder.split('/')[0];
    const r = byRepo.get(repo) ?? { n: 0, gb: 0 };
    byRepo.set(repo, { n: r.n + 1, gb: r.gb + x.gb });
  }
  const what = [...byRepo].map(([repo, r]) => `${repo} (${r.n} folder${r.n === 1 ? '' : 's'}, ${Math.round(r.gb * 10) / 10} GB)`).join(', ');
  const free = d.free == null ? '' : `, ${Math.floor(d.free / 1e9)} GB free on the drive`;
  return h(
    'div',
    { class: 'limit-under' },
    meter(d.cap_gb ? d.used_gb / d.cap_gb : 0, h('span', { class: 'muted small' }, `${Math.round(d.used_gb)} GB used${free}`)),
    what ? hueRow({ hue: 'waiting' }, toneChip('warn', 'Caches deleted'), ` Went over its ${d.cap_gb} GB: deleted ${what} in the last day, so their builds here start cold.`) : null,
  );
}

/** The CI jobs running there now; another scheme's job shows by its size only (Build 11 P3, spec section 7). @param {CiPoolMachine | null} c */
export function jobsNow(c) {
  if (!c) return null;
  const names = new Map((view?.projects ?? []).map((p) => [p.id, p.name]));
  if (!c.running.length) return h('p', { class: 'muted small' }, 'No CI job is running there now.');
  return h(
    'div',
    { class: 'lend-jobs' },
    c.running.map((r) => {
      const scheme = names.get(r.scheme);
      return hueRow(
        { hue: r.starting ? 'waiting' : 'running', lead: r.starting ? 'starting' : forSpan(r.since), meta: `${r.size} threads` },
        ...(scheme ? [schemeTag(scheme), ' ', r.name] : [h('span', { class: 'muted' }, "another scheme's job")]),
        h('span', { class: 'muted' }, r.pool ? ' · one-job runner' : ' · standing runner', ` · ${measuredWords(r.measured)}`),
      );
    }),
  );
}
