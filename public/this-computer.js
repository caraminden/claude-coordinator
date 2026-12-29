// This computer (#3035; Cara, 2026-12-28, picked "This computer, inside Citadel"): in the desktop app, the Machines page
// starts with a card for the PC the app runs on, and the app's tray icon shows the same state. Both are worked out here,
// from machine-health.js, so they can't disagree; the app (desktop/main.cjs) only draws what it is told and passes its
// tray's clicks back. In a browser, or an app from before this, nothing here shows or asks anything.
import { account, ago, api, h, icon, me, view } from './base.js';
import { away, health } from './machine-health.js';
import { meter } from './look.js';
import { openSignIn } from './machine-card.js';
import { managesRoles, pausePc } from './machine-role-cards.js';
import { closeLog, connectionOf, fixActs, fixLine, fixPc, fixState, fixSteps } from './this-computer-fix.js';
import { setUpPc, setupActs, setupBody, setupState, setupWords } from './this-computer-setup.js';
import { toast } from './ui/status.js';

/** @import { MachineRow } from './types.js' */
/** @import { Live } from './machine-card.js' */
/** @import { ThisPc, TrayState } from './types/desktop.js' */
/** @import { LendProgress, Setup } from './this-computer-setup.js' */
/** @typedef {{ scheme: number, number: number | null, title: string }} Minion */
/** @typedef {TrayState & { why?: string, row?: boolean, mend?: ReturnType<typeof fixState>, setup?: Setup }} Standing how this PC stands: `why` a sentence more, `row` its row below has what to do, `mend` where Fix it stands, `setup` where Set up this PC does, `signin` a Claude sign-in to make */

const bridge = globalThis.window?.citadelDesktop;
/** Whether this window is a desktop app that can speak for its PC. */
export const speaksForPc = !!bridge?.thisPc;

/** What was last read: the PC, its row, what the page knows live, the minions there, and what its last setup told Citadel. @type {{ pc: ThisPc | null, machines: MachineRow[], live: Live | null, minions: Minion[], lend: LendProgress | null }} */
const now = { pc: null, machines: [], live: null, minions: [], lend: null };

/**
 * The row of the PC the app runs on: by its connection's name, or, for one renamed since, by the PC's own name. Someone's
 * own computer comes before one they only manage. @template {{ name: string, owner_id: number | null, host?: string | null, report?: { host?: string } | null, vms?: unknown[] }} M
 * @param {M[]} machines @param {Pick<ThisPc, 'names' | 'host'> | null} pc @param {number | null | undefined} me @returns {M | null}
 */
export function pcRow(machines, pc, me) {
  if (!pc) return null;
  const all = machines.flatMap((m) => [m, .../** @type {M[]} */ (m.vms ?? [])]).toSorted((a, b) => Number(b.owner_id === me) - Number(a.owner_id === me));
  const host = pc.host.toLowerCase();
  return all.find((m) => pc.names.includes(m.name)) ?? all.find((m) => host && (m.report?.host ?? m.host ?? '').toLowerCase() === host) ?? null;
}

/** How this PC stands, for its card and the tray. @param {MachineRow | null} m @param {Live | null} live @param {Pick<ThisPc, 'names' | 'steadyFor' | 'upFor' | 'fix'>} pc @param {LendProgress | null} [lend] @returns {Standing} */
export function standing(m, live, pc, lend) {
  const setup = setupState(m, pc, lend);
  if (setup) {
    // One that waits on a restart or didn't finish can be at work already.
    const pause = !m || !managesRoles(m) || setup.at === 'offer' || setup.at === 'run' ? null : m.paused?.length ? 'resume' : m.roles?.some((r) => r.on) ? 'pause' : null;
    return { ...setupWords(setup, m), setup, pause };
  }
  if (!m) {
    if (!pc.names.length) return { tone: 'none', word: 'Not connected yet', line: 'This PC isn’t part of Citadel', pause: null };
    return { tone: 'none', word: 'Not one of your computers', line: `It’s connected as ${pc.names[0]}, which isn’t on your list`, pause: null };
  }
  const plain = stands(m, live, pc);
  // A Claude login that ran out there, or none that works, is its owner's to fix, whatever else it is doing (#3037).
  const w = m.worker;
  if (!w?.on || away(m) || m.owner_id !== account?.id) return plain;
  const expired = !!w.accounts?.some((a) => a.there === 'expired');
  const x = health(m, live);
  const none = x.on === m && x.act?.kind === 'signin' && !x.act.verb; // a VM's sign-in isn't this PC's
  if (!expired && !none) return plain;
  // Offered only where the page can run it: an older worker's row has the line to paste.
  const out = { ...plain, signin: !!w.signs };
  const works = !!w.accounts?.some((a) => a.there === 'in');
  const line = works ? 'Your other login still works here' : 'Your minions can’t start here';
  if (plain.tone === 'paused') return { ...out, tone: 'needs', line: expired ? 'A Claude login here ran out' : line };
  // Something else is wrong too: its words and its button stay (Fix it's always).
  if ((plain.mend && plain.mend !== 'again') || (!none && plain.row)) return out;
  const why = expired ? (works ? 'A Claude login on this PC ran out. Sign in to use that account here again.' : 'The Claude login on this PC ran out. Sign in to start minions here again.') : x.why;
  return { ...out, tone: 'needs', word: 'Needs a Claude sign-in', line, why, row: !w.signs };
}

/** How it stands apart from a Claude sign-in. @param {MachineRow} m @param {Live | null} live @param {Parameters<typeof standing>[2]} pc @returns {Standing} */
function stands(m, live, pc) {
  const can = managesRoles(m);
  // The agent's own word: a worker (minion turns in WSL) can reach Citadel while the connection is down.
  const mend = fixState(m, pc, { gone: !m.online, seen: m.last_seen_at ?? 0 });
  if (mend === 'run') return { tone: 'trouble', word: 'Fixing it', line: fixLine(pc.fix), mend, pause: null };
  const broken = mend === 'offer' || mend === 'failed';
  const until = m.paused_until?.words ?? 'until resumed';
  // A role switched back on by hand during a pause takes work: the rest waits.
  if (!broken && m.paused?.length && m.roles?.some((r) => r.on)) return { tone: 'paused', word: `Partly paused ${until}`, line: 'Only what is switched on takes work', pause: can ? 'resume' : null };
  if (!broken && m.paused?.length) return { tone: 'paused', word: `Paused ${until}`, line: 'Nothing new starts here', why: 'What was running finishes. New work goes to your other computers or the shared server.', pause: can ? 'resume' : null };
  if (away(m) || broken || mend === 'wait') {
    const seen = Math.max(m.last_seen_at ?? 0, m.worker?.seen ?? 0);
    const line = !away(m) ? 'Your minions still run here' : seen ? `Last heard from ${ago(seen)}` : 'Nothing has connected from it yet';
    const pause = can && m.paused?.length ? 'resume' : null;
    if (mend === 'failed') return { tone: 'trouble', word: 'Fix it didn’t work', line, why: pc.fix?.why, mend, fix: true, pause };
    const word = away(m) ? 'Not connected' : 'Partly connected';
    if (mend === 'offer') return { tone: 'trouble', word, line, why: 'This PC’s connection tries to start again every 5 minutes, and that hasn’t worked. Fix it closes what’s stuck and installs a fresh copy.', mend, fix: true, pause };
    return { tone: 'trouble', word, line, why: `The connection in the background isn’t reaching Citadel. It tries again by itself every 5 minutes.${mend ? ' If that doesn’t work, you can fix it here.' : ''}`, row: true, pause };
  }
  const pause = can && m.roles?.some((r) => r.on) ? 'pause' : null;
  const x = health(m, live);
  if (mend === 'again') return { tone: 'ok', word: 'Connected again', line: x.say, pause }; // a minute, before anything else it needs
  if (x.need || x.tone === 'danger') return { tone: x.tone === 'danger' ? 'trouble' : 'needs', word: x.word, line: x.say, why: x.why, row: true, pause };
  return { tone: 'ok', word: 'Connected', line: x.say, pause };
}

/** Whether a line only counts what runs, which the card's list says itself; one with a reason ("…, not lending: on battery") stays. @param {string} line */
export const onlyCounts = (line) => /^Running [^,]+$/.test(line);

const mine = () => pcRow(now.machines, now.pc, account?.id);

/** Only what the tray shows crosses. @param {TrayState} s */
const tellTray = ({ tone, word, line, pause, fix, signin }) => bridge?.trayState?.({ tone, word, line, pause, fix, signin });
const report = () => now.pc && tellTray(standing(mine(), now.live, now.pc, now.lend));

/** Fix this PC's connection, and show how it goes. */
function fix() {
  const m = mine();
  if (!m || !now.pc) return;
  const show = () => (redrawCard(), report());
  fixPc(m, now.pc)?.then(show);
  show();
}

/** Set this PC up, and show how it goes. */
function setUp() {
  if (!now.pc) return;
  const show = () => (redrawCard(), report());
  setUpPc(mine(), now.pc)
    .then(() => Promise.all([readPc(), readLend()]))
    .then(show);
  show();
}

/** New rows, from the page's list or the live stream (a pause pressed in any browser reaches the tray at once). @param {MachineRow[]} machines @param {Live | null} [live] */
export function thisComputerRows(machines, live) {
  if (!speaksForPc) return;
  now.machines = machines;
  if (live) now.live = live;
  report();
}

async function readPc() {
  const pc = await bridge?.thisPc?.().catch(() => null);
  // Until the app has a run of its own, the one just asked for here stands (started, or refused).
  if (pc) now.pc = { ...pc, fix: pc.fix ?? now.pc?.fix };
}

/** What its last setup told Citadel, which outlives the app and the restart it can wait for. */
async function readLend() {
  const m = mine();
  const lend =
    m && now.pc?.upFor !== undefined && managesRoles(m)
      ? await api(`api/machines/${m.id}/lend`).then(
          (r) => r.progress,
          () => now.lend,
        )
      : null;
  if (JSON.stringify(lend) !== JSON.stringify(now.lend)) now.lend = lend;
}

/** Read everything the tray needs, on whatever page the app is. */
async function readAll() {
  await readPc();
  if (!now.pc) return;
  try {
    const [machines, desk, workers, ci] = await Promise.all([api('api/machines'), api('api/ci-desktop').catch(() => null), api('api/workers').catch(() => null), api('api/ci/pool').catch(() => null)]);
    if (!me) return; // signed out meanwhile
    now.machines = machines;
    now.live = { ...now.live, pcs: desk?.pcs ?? [], pool: workers?.machines ?? [], ci: ci?.machines ?? [] };
    await readLend();
    report();
  } catch {
    if (me) tellTray({ tone: 'trouble', word: 'Can’t reach Citadel', line: 'It reconnects by itself', pause: null });
  }
}

/** The tray's "Sign in to Claude": this PC's row on the Machines page, its sign-in started. */
async function goSignIn() {
  const m = mine();
  const scheme = view?.projectId ?? (await api('api/projects').catch(() => []))[0]?.id;
  if (m && scheme) location.hash = `#/p/${scheme}/machines/${m.name}/signin`;
}

// Keep the tray told, whatever page the app is on, and take its Pause and Resume. It starts itself (core.js, which loads
// this with the Machines page, has no room for a call), reads once someone is signed in and then each minute, and forgets
// them when they sign out or are signed out (a 401 leaves `account`, so it asks `me`).
if (speaksForPc) {
  bridge?.onTrayPause?.((kind) => {
    const m = mine();
    if (m) pausePc(m, kind, () => (redrawCard(), report())); // the page's redraw brings its own copy of the row first
  });
  bridge?.onFix?.((run) => {
    if (now.pc) now.pc.fix = run;
    redrawCard();
    report();
  });
  // The window comes up too (main.cjs): its Machines page shows the steps.
  bridge?.onTrayFix?.(async () => {
    const { LAST_SCHEME } = await import('./sidebar.js'); // it needs a page, which this file's tests have none of
    location.hash = `#/p/${/^#(?:\/home)?\/p\/(\d+)/.exec(location.hash)?.[1] ?? localStorage.getItem(LAST_SCHEME) ?? 2}/machines`;
    fix();
  });
  bridge?.onTraySignIn?.(goSignIn);
  let readAt = 0;
  setInterval(() => {
    if (me) {
      if (Date.now() - readAt < 60_000) return;
      readAt = Date.now();
      readAll();
    } else if (readAt) {
      readAt = 0;
      Object.assign(now, { machines: [], live: null, minions: [], lend: null });
      tellTray({ tone: 'none', word: 'Signed out', line: 'Sign in to see how this PC is doing', pause: null });
    }
  }, 500);
}

// ---------- the card ----------

/** The page's own redraw, while its card shows. */
let redrawCard = () => {};
let ticking = 0;
/** What of `s` a tick watches. @param {Standing} s */
const said = (s) => s.word + s.why + (s.setup ? s.line : '');
/** The card's word, so a tick redraws it when time alone changed it (a retry that failed, Connected again). */
let word = '';
/** The machine id the card's ticks read for; 0: none. */
let shown = -1;

/** @param {number} bytes */
const gb = (bytes) => Math.round(bytes / 1024 ** 3);

/** CPU and memory, as the PC itself says. */
function numbers() {
  const pc = now.pc;
  const el = h('div', { id: 'this-pc-numbers', class: 'this-pc-numbers' });
  if (!pc) return el;
  const { used, total } = pc.memory;
  el.append(h('div', { 'data-hue': 'running' }, h('span', { class: 'muted small' }, 'CPU'), meter((pc.cpu ?? 0) / 100, pc.cpu === null ? '…' : `${Math.round(pc.cpu)}%`)), h('div', { 'data-hue': 'running' }, h('span', { class: 'muted small' }, 'Memory'), meter(used / total, `${gb(used)} of ${gb(total)} GB`)));
  return el;
}

/** Fresh numbers every 5 s and minions every 15, while the card is on the page. @param {number} id */
function tick(id) {
  clearInterval(ticking);
  let n = 0;
  const minions = () =>
    api(`api/machines/${id}/minions`)
      .then((/** @type {Minion[]} */ xs) => {
        if (JSON.stringify(xs) === JSON.stringify(now.minions)) return;
        now.minions = xs;
        redrawCard();
      })
      .catch(() => {});
  /** The card said something else before this was read, or before time went by. */
  const stale = () => {
    const s = now.pc && standing(mine(), now.live, now.pc, now.lend);
    if (!s || said(s) === word) return;
    redrawCard();
    report();
  };
  ticking = window.setInterval(async () => {
    if (!document.getElementById('this-pc')) return clearInterval(ticking);
    await readPc();
    await readLend();
    document.getElementById('this-pc-numbers')?.replaceWith(numbers());
    stale();
    if (id && ++n % 3 === 0) minions();
  }, 5000);
  if (id) minions();
  readLend().then(stale); // the app was just opened: what its last setup told Citadel shows now, not at the first tick
}

/** What runs there: its owner's minions, then CI jobs. @param {MachineRow} m */
function doing(m) {
  const jobs = now.live?.ci?.find((c) => c.id === m.id)?.running ?? [];
  const rows = [
    ...now.minions.map((t) => h('a', { class: 'this-pc-work', href: t.number ? `#/p/${t.scheme}/t/${t.number}` : `#/p/${t.scheme}` }, h('span', {}, t.title), h('span', { class: 'muted small' }, t.number ? `#${t.number}` : ''), icon('forward'))),
    ...jobs.map((j) => h('div', { class: 'this-pc-work' }, h('span', {}, j.name), h('span', { class: 'muted small' }, 'CI'))),
  ];
  const more = rows.length - 6;
  return rows.length ? h('div', { class: 'this-pc-doing' }, h('div', { class: 'muted small' }, 'Running here'), ...rows.slice(0, 6), more > 0 ? h('div', { class: 'muted small' }, `and ${more} more`) : null) : null;
}

/** The switch, off at first; not shown by a copy with no launcher to start. */
function startSwitch() {
  if (now.pc?.startWithWindows == null || !bridge?.startWithWindows) return null;
  const box = h('input', { type: 'checkbox', id: 'this-pc-start', checked: now.pc.startWithWindows });
  box.addEventListener('change', async () => {
    const want = box.checked;
    const is = await bridge.startWithWindows?.(want).catch(() => null);
    if (now.pc) now.pc.startWithWindows = is ?? !want;
    if (is !== want) {
      box.checked = !want;
      toast('Windows didn’t take that. Try again, or set it in Task Manager, Startup apps.', { tone: 'danger' });
    }
  });
  return h('label', { class: 'this-pc-start' }, box, h('span', {}, 'Start with Windows', h('span', { class: 'muted small' }, ' · opens hidden in the tray')));
}

/** @type {Record<TrayState['tone'], string>} */
const HUES = { ok: 'done', paused: 'muted', needs: 'waiting', trouble: 'danger', none: 'running' };
const PAUSES = /** @type {const} */ ([
  ['hour', '1 hour'],
  ['morning', 'Until 8 AM'],
  ['resumed', 'Until I resume'],
]);

/**
 * The card, and the row it stands for (null: none on the page's list); null in a browser, or before the app has answered.
 * @param {MachineRow[]} machines @param {Live | null} live @param {{ redraw: () => void, open: (m: MachineRow) => void, connect: () => void }} on
 * @returns {{ card: HTMLElement, id: number | null, connects: boolean, setup: boolean } | null} connects: its button is the one to connect a computer with; setup: it shows Set up this PC
 */
export function thisComputerCard(machines, live, on) {
  if (!speaksForPc) return null;
  redrawCard = on.redraw;
  thisComputerRows(machines, live);
  if (!now.pc) {
    readPc().then(() => now.pc && on.redraw());
    return null;
  }
  const m = mine();
  const s = standing(m, now.live, now.pc, now.lend);
  if (!document.getElementById('this-pc') || shown !== (m?.id ?? 0)) tick((shown = m?.id ?? 0));
  word = said(s);
  // A setup that failed once there was a connection has its log to show.
  const stuck = m && s.setup?.at === 'failed' && connectionOf(m, now.pc);
  const mend = m && (s.mend === 'offer' || s.mend === 'failed' || stuck) ? fixActs(m, now.pc, !!stuck || s.mend === 'failed', stuck ? setUp : fix, on.redraw) : closeLog();
  const work = m && !away(m) ? doing(m) : null;
  const connects = !m && !s.setup;
  const card = h(
    'section',
    { id: 'this-pc', class: 'this-pc', 'data-hue': HUES[s.tone], 'aria-label': 'This computer' },
    h(
      'div',
      { class: 'this-pc-head' },
      h('span', { class: 'this-pc-tile', 'aria-hidden': 'true' }, icon(s.tone === 'paused' ? 'pause' : 'monitor')),
      h('div', {}, h('strong', { role: 'status' }, s.word), h('div', { class: 'muted small' }, [m?.name, work && onlyCounts(s.line) ? null : s.line].filter(Boolean).join(' · '))),
    ),
    s.why ? h('p', { class: 'small' }, s.why) : null,
    s.setup ? setupBody(s.setup) : null,
    s.mend === 'run' && now.pc.fix ? fixSteps(now.pc.fix) : work,
    m && !away(m) && !s.setup ? numbers() : null,
    h(
      'div',
      { class: 'this-pc-acts' },
      connects ? h('button', { type: 'button', onclick: on.connect }, 'Connect this computer') : null,
      ...(s.setup && !stuck ? setupActs(s.setup, setUp, on.redraw) : []),
      ...(mend?.buttons ?? []),
      m && s.signin ? h('button', { type: 'button', onclick: () => openSignIn(m, on.redraw) }, 'Sign in to Claude') : null,
      m && s.row ? h('button', { type: 'button', class: away(m) ? 'secondary' : null, onclick: () => on.open(m) }, away(m) ? 'Open its settings' : 'See what it needs') : null,
      m && s.pause === 'resume' ? h('button', { type: 'button', onclick: () => pausePc(m, null, on.redraw) }, 'Resume now') : null,
    ),
    mend?.log ?? null,
    // Not beside Restart now and Later: "1 hour" there reads as when to restart.
    m && s.pause === 'pause' && (!s.setup || s.setup.at === 'failed')
      ? h('div', { class: 'this-pc-pause' }, h('span', { class: 'muted small' }, 'Pause this PC'), h('div', {}, ...PAUSES.map(([kind, label]) => h('button', { type: 'button', class: 'secondary small', onclick: () => pausePc(m, kind, on.redraw) }, label))))
      : null,
    startSwitch(),
  );
  return { card, id: m?.id ?? null, connects, setup: !!s.setup };
}
