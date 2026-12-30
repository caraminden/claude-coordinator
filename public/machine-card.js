// A computer's row on the Machines page (#2939; Cara, 2026-12-23, picked "A · Rows that open"): closed, one line that says
// how it is in a word (machine-health.js) and carries the fix when something is wrong; opened, "For me" (Minion turns and
// their limits), "For my schemes" (a switch for each role it shares), the folders minions may use, and three collapsed
// sections. Every value is the button that changes it, and every change shows at once with its request behind.
import { problemsAt, showToFix, toFix } from './machine-problems.js';
import { account, api, h, icon, view } from './base.js';
import { openSettingsRow, schemeTag, settingsRow, toneChip } from './look.js';
import { copiesPart, signInLine } from './machine-agent-copies.js';
import { away, ciOf, freeGb, health, SHARED_ROLES } from './machine-health.js';
import { ciUsePart, jobsNow, keepsLine, mannersPart, mannersWords, resumeCi } from './machine-lending.js';
import { meterPart } from './machine-meter.js';
import { removing } from './machine-remove.js';
import { blocking, cannot, changeRole, editCap, limitLines, managesRoles, msvcButton, noMsvc, pauseButton, refusedNotice, refusedPart, roleNote, roleOf, schemeChips, setCap, sizeOfferPart, standing } from './machine-role-cards.js';
import { diskBar, installPart, runSelfTest, signInCommand, signInHere, signInPart, workerState } from './machine-worker-row.js';
import { lastRun } from './role-setup.js';
import { setupPart } from './role-setup-card.js';
import { copyText } from './ui/markdown.js';
import { toast } from './ui/status.js';

/** @import { MachineRole, MachineRoleKey, MachineRow, WorkerMachine } from './types.js' */
/** @typedef {() => void} Redraw */
/** @typedef {{ cores: number, cpu: number, runners: number, wsl: number | null, vms: Record<string, number> }} PcNow one PC's load now (src/ci-load.ts PcView.now) */
/** @typedef {import('./types/ci.js').CiPoolMachine} CiPoolMachine */
/** @typedef {{ pcs: { host: string, now: PcNow | null }[], pool: WorkerMachine[], ci?: CiPoolMachine[], lent?: LentMachine[] }} Live what api/ci-desktop, api/workers, api/ci/pool and api/machines/lent last said */
/** @typedef {{ id: number, name: string, owner: string, roles: { name: string, projects: number[] }[] }} LentMachine another person's computer lent to schemes the viewer is in (GET /api/machines/lent) */

/**
 * What the page draws into a row: its fix for a server finding, the update that is due, the steps to connect it, its folders,
 * a role's own settings and This computer.
 * @typedef {{
 *   live: Live | null, redraw: Redraw, host?: string,
 *   fix: (m: MachineRow) => Node | null, due: (m: MachineRow) => { say: string, button: Node, more?: Node } | null, connect: (m: MachineRow) => void,
 *   folders: (m: MachineRow) => Node | null, extras: (m: MachineRow, role: MachineRoleKey) => Node | null, computer: (m: MachineRow, signsUp: boolean) => (Node | null)[],
 *   carded?: boolean, // This computer's card is above it (this-computer.js), so the row says less
 *   settingUp?: boolean, // that card shows Set up this PC
 * }} RowParts
 */

/** The machine whose row is open (one at a time), the VM open inside it, and each one's open role. */
let openId = 0;
let openVm = 0;
/** @type {Map<number, MachineRoleKey | null>} */
const openRoles = new Map();
/** The steps shown under a closed row: how to sign in, or what a new one is for. `asked`: a link or button named that computer's sign-ins, so they show though nothing there needs one. @type {{ id: number, kind: 'signin' | 'setup', asked?: boolean } | null} */
let steps = null;

/** Open a machine's row, at one of its roles; the one open before closes. @param {MachineRow} m @param {MachineRoleKey | null} [role] */
export function openMachine(m, role = null) {
  if (m.vm_of != null) {
    [openId, openVm] = [m.vm_of, m.id];
    openSettingsRow(`machine-${m.vm_of}-computer`); // where its row is
  } else openId = m.id;
  if (role) openRoles.set(m.id, role);
}

/** One of the viewer's own: their computer (every machine has an owner, #2184). @param {MachineRow} m */
export const isMine = (m) => m.owner_id === account?.id;

/**
 * What the For my schemes switch does: with any shared role on, switch those off (they drain); with none on, switch on
 * every one this PC can do. Returns the roles to flip and which way.
 * @param {{ role: string, on: boolean }[]} roles the PC's shared roles
 * @param {(role: string) => boolean} can whether it can do a role that's off
 * @returns {{ on: boolean, roles: string[] }}
 */
export function sharedFlip(roles, can) {
  const on = roles.filter((r) => r.on);
  if (on.length) return { on: false, roles: on.map((r) => r.role) };
  return { on: true, roles: roles.filter((r) => can(r.role)).map((r) => r.role) };
}

/**
 * What switching a role sends (Build 10, ask 1): a shared role its owner switches lends it to every turn in its schemes,
 * and switching it off takes that back. Anyone else (an admin) sends on alone; Minion turns stay their owner's.
 * @param {MachineRoleKey} role @param {boolean} on @param {boolean} mine whether the person switching owns the PC
 * @returns {{ on: boolean, everyone?: boolean }}
 */
export const roleFields = (role, on, mine) => (mine && SHARED_ROLES.includes(role) ? { on, everyone: on } : { on });

/** Its load now from the CI PCs' samples, matched by hostname; null when its runner agent sends none. @param {MachineRow & { host?: string | null }} m @param {Live | null} live */
const pcOf = (m, live) => {
  const host = (m.report?.host ?? m.host ?? '').toLowerCase();
  return (host && live?.pcs.find((p) => p.host.toLowerCase() === host)?.now) || null;
};

/** A bare GUID, the name Hyper-V gives WSL's utility VM. */
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the PC is, in a line, as its agent reported it. @param {MachineRow} m */
export function specWords(m) {
  const r = m.report;
  if (!r) return '';
  /** @param {number} n */
  const gb = (n) => `${n >= 10 ? Math.round(n) : n} GB`;
  return [r.os_name || r.os, r.threads ? `${r.threads} threads` : '', r.memory_gb ? `${gb(r.memory_gb)} memory` : '', r.disk_free_gb != null ? `${gb(r.disk_free_gb)} free` : '', r.wsl?.present ? `WSL${r.wsl.version ? ` ${r.wsl.version.split('.')[0]}` : ''}` : '', r.gpu ?? ''].filter(Boolean).join(' · ');
}

/** The VMs its samples saw that no row stands for. WSL's own utility VM goes by a bare GUID: not one a person made. @param {MachineRow} m @param {Live | null} live */
export const otherVms = (m, live) => Object.keys(pcOf(m, live)?.vms ?? {}).filter((n) => !GUID.test(n) && !(m.vms ?? []).some((v) => v.name.toLowerCase() === n.toLowerCase()));

/** A pool's why (src/turn-line.ts starveWhy) in plain words: "CPU pressure 50%" is "CPU busy there (50% pressure)". @param {string} why */
const plainPress = (why) => {
  const t = why.replace(/ there$/, '');
  const cpu = t.match(/^CPU pressure (\d+)%/);
  const mem = t.match(/^memory pressure (\d+)%/);
  const free = t.match(/^([\d.]+) GB free/);
  if (cpu) return `CPU busy there (${cpu[1]}% pressure)`;
  if (mem) return `memory busy there (${mem[1]}% pressure)`;
  if (free) return `only ${free[1]} GB of memory free there`;
  return /^memory is tight/.test(t) ? 'memory tight there' : null;
};

/**
 * Why a machine's pool runs fewer minions than its caps (#2250), in plain words: "1 now, of its 6: CPU was busy there
 * (50% pressure); it grows back one at a time while turns wait". Null when it isn't held under them.
 * @param {WorkerMachine} p
 */
export function poolHeld(p) {
  if (p.size >= p.cap || p.block) return null;
  const lead = `${p.size} now, of its ${p.cap}`;
  if (p.pool.fixed) return `${lead}: set to ${p.pool.fixed.size} by ${p.pool.fixed.by} on the Workers tile`;
  if (p.max < p.cap && p.size >= p.max) return `${lead}: its most is set to ${p.max} on the Workers tile`;
  const now = p.pressed && plainPress(p.pressed);
  if (now) return `${lead}: ${now}, from anything running on that PC, CI included`;
  const was = p.pool.why ? plainPress(p.pool.why) : null;
  const past = was
    ?.replace(/^(CPU|memory) busy/, '$1 was busy')
    .replace(/^only/, 'had only')
    .replace(/^memory tight/, 'memory was tight');
  if (past) return `${lead}: ${past}; it grows back one at a time while turns wait`;
  return `${lead}: it grows one at a time while turns wait and that PC is calm`;
}

/** @param {{ on: boolean, label: string, disabled?: boolean, title?: string, onclick: () => void }} o */
const flipper = ({ on, label, disabled = false, title, onclick }) => h('button', { type: 'button', class: 'rules-switch', role: 'switch', 'aria-checked': String(on), 'aria-label': label, disabled, title, onclick });

/** Every scheme the viewer is in. */
const allSchemes = () => (view?.projects ?? []).map((p) => p.id);

/** @param {MachineRow} m @param {boolean} on @param {Redraw} redraw */
function flipTurns(m, on, redraw) {
  // The worker follows its role on the server; set it here too so the row changes at once.
  const both = () => {
    if (m.worker) m.worker.on = !!roleOf(m, 'turns')?.on;
    redraw();
  };
  changeRole(m, 'turns', { on }, `switch your minions ${on ? 'on' : 'off'} on ${m.name}`, both);
}

/** @param {MachineRow} m @param {MachineRole} r @param {boolean} on @param {Redraw} redraw */
function flipRole(m, r, on, redraw) {
  // Its owner switching it on lends it to every scheme they are in (the server's doing): shown at once.
  const shown = on && !r.projects.length && isMine(m) ? { on, projects: allSchemes() } : { on };
  // One already on, but lent to no scheme, only gets schemes when they are named.
  const fields = on && r.on ? { ...roleFields(r.role, on, isMine(m)), projects: allSchemes() } : roleFields(r.role, on, isMine(m));
  changeRole(m, r.role, fields, `switch ${r.name} ${on ? 'on' : 'off'} on ${m.name}`, redraw, shown);
}

/** Whether a role is lent to anyone: a fresh PC's tools and GPU roles come on with no scheme, which shares nothing. @param {MachineRole} r */
const lent = (r) => r.on && r.projects.length > 0;

/** The For my schemes switch's roles and which way it flips them. @param {MachineRow} m */
function sharing(m) {
  const roles = SHARED_ROLES.map((k) => roleOf(m, k)).filter((r) => !!r);
  const plan = sharedFlip(
    roles.map((r) => ({ role: r.role, on: lent(r) })),
    (k) => roles.some((r) => r.role === k && !cannot(m, r)),
  );
  return { roles, on: roles.filter(lent), plan };
}

/** @param {MachineRow} m @param {Redraw} redraw */
function flipShared(m, redraw) {
  const { roles, plan } = sharing(m);
  for (const r of roles) if (plan.roles.includes(r.role)) flipRole(m, r, plan.on, redraw);
}

/** @param {string} name @param {string} cls @param {string} sub @param {Node | null} control @param {...(Node | null | (Node | null)[])} inside */
const box = (name, cls, sub, control, ...inside) => h('section', { class: `mbox ${cls}` }, h('div', { class: 'mbox-head' }, h('div', { class: 'mbox-title' }, h('h4', {}, name), h('p', { class: 'muted small' }, sub)), control), ...inside);

/** For me: its owner's own minions there, and their limits. @param {MachineRow} m @param {RowParts} p */
function forMe(m, { live, redraw }) {
  const r = roleOf(m, 'turns');
  if (!r) return null;
  const w = m.worker;
  const why = cannot(m, r);
  // Its worker's install line needs no agent there, so one never set up can be switched on before it connects.
  const installed = !!w?.host || !!w?.here;
  const st = r.on && w?.on ? workerState(m) : null;
  const pool = live?.pool.find((x) => x.id === m.id);
  const held = st?.word === 'Ready' && pool ? poolHeld(pool) : null;
  const who = isMine(m) ? 'my' : 'its owner’s';
  const sub = why ?? (r.on ? `Runs ${who} own minions` : `Off: ${who} minions run elsewhere`);
  const control = flipper({ on: r.on, label: `Minion turns on ${m.name}`, disabled: (away(m) && installed) || !managesRoles(m) || !!why, title: why ?? (r.on ? 'Off: what runs finishes, nothing new starts' : 'Let your own minions run on this PC'), onclick: () => flipTurns(m, !r.on, redraw) });
  const run = lastRun(r);
  const el = box(
    'For me',
    'me',
    sub,
    control,
    // Why a worker that is up takes fewer than its limit, or none of a scheme's: the row above says the rest.
    held ? h('p', { class: 'small' }, toneChip('warn', `Held at ${pool?.size} of ${pool?.cap}`), ` ${held}.`) : null,
    st?.word === 'Ready · no mise' ? h('p', { class: 'small' }, toneChip('warn', 'No mise'), ` ${st.why}`) : null,
    r.on && !installed && isMine(m) && w ? installPart(m, redraw) : null,
    r.on && !away(m) ? sizeOfferPart(m, redraw) : null,
    installed && r.on ? limitLines(m, r, redraw, { free: freeGb(m, live), used: w?.disk_gb ?? null, under: diskBar(m) }) : null,
    r.on && (!w?.here || (run && !run.ok && run.kind === 'setup')) ? setupPart(m, r, redraw) : null,
  );
  el.dataset.part = `turns-${m.name}`;
  return el;
}

/** One role it shares: its schemes are the button that changes them, and its own switch. @param {MachineRow} m @param {MachineRole} r @param {RowParts} p */
function roleLine(m, r, { live, redraw, extras }) {
  // What minions may start there works with Tools and folders off too, so it opens either way.
  const opens = r.on || (r.role === 'tools' && managesRoles(m));
  const opened = opens && openRoles.get(m.id) === r.role;
  const on = lent(r);
  const why = r.on ? null : cannot(m, r);
  const st = standing(m, r);
  const n = r.projects.length;
  const c = ciOf(m, live);
  const note = roleNote(m, r);
  const schemes = !r.on ? 'Off' : n ? `${n} scheme${n === 1 ? '' : 's'}` : 'No schemes';
  return h(
    'div',
    { class: 'mrole', 'data-role': r.role, 'data-on': String(on) },
    h(
      'div',
      { class: 'mrole-line', 'data-part': `${r.role}-${m.name}` },
      h('span', { class: 'mrole-name' }, h('b', {}, r.name), on && ['warn', 'danger', 'info'].includes(st.tone) ? [' ', toneChip(st.tone, st.text)] : null),
      opens
        ? h(
            'button',
            { type: 'button', class: 'limit-value', id: `machine-role-${m.id}-${r.role}`, 'data-part-toggle': '', 'aria-expanded': String(opened), 'aria-label': `${r.name}: ${schemes}. ${managesRoles(m) ? 'Change' : 'See'} them`, onclick: () => (openRoles.set(m.id, opened ? null : r.role), redraw()) },
            opened ? 'Close' : [schemes, ' ', managesRoles(m) ? icon('pencil') : null],
          )
        : h('span', { class: 'muted small mrole-off' }, why ?? 'Off'),
      flipper({ on, label: `${r.name} on ${m.name}`, disabled: !managesRoles(m) || away(m) || !!why || (!on && removing(m)), title: why ?? undefined, onclick: () => flipRole(m, r, !on, redraw) }),
    ),
    // What installs the missing tools stays in sight; every other note is inside.
    r.role === 'ci' && on && noMsvc(m) && !opened ? h('p', { class: 'muted small' }, note, msvcButton(m, redraw)) : null,
    opened
      ? h(
          'div',
          { class: 'mrole-more' },
          refusedPart(m, r),
          note ? h('p', { class: blocking(m, r) ? 'small' : 'muted small' }, note, r.role === 'ci' ? msvcButton(m, redraw) : null) : null,
          r.on ? schemeChips(m, r, redraw) : null,
          // #2184: its owner lent it to every turn in those schemes; without it only their own turns use it.
          r.caps?.everyone ? h('p', { class: 'small' }, toneChip('info', "Everyone's turns"), h('span', { class: 'muted' }, " Every turn in its schemes can use it, not only its owner's.")) : null,
          r.role === 'ci' ? limitLines(m, r, redraw, { free: freeGb(m, live), used: c?.disk?.used_gb ?? null, auto: c?.disk?.cap_own ? null : (c?.disk?.cap_gb ?? null), under: keepsLine(c) }) : r.role === 'builds' ? limitLines(m, r, redraw) : null,
          extras(m, r.role),
          setupPart(m, r, redraw),
        )
      : null,
  );
}

/** For my schemes: one switch for everything it shares, and a line for each role. @param {MachineRow} m @param {RowParts} p */
function forSchemes(m, p) {
  const { roles, on, plan } = sharing(m);
  if (!roles.length) return null;
  const can = managesRoles(m);
  const going = !on.length && removing(m);
  const title = !can ? 'Only its owner or an admin changes this' : going ? 'It is being removed: nothing new starts there.' : on.length ? 'Off: what runs finishes, nothing new starts' : 'On: everything it can do, for every scheme you’re in';
  return box(
    isMine(m) ? 'For my schemes' : 'For its owner’s schemes',
    'us',
    on.length ? `Shares ${on.length} thing${on.length === 1 ? '' : 's'}` : 'Shares nothing',
    flipper({ on: on.length > 0, label: `Share ${m.name}`, disabled: away(m) || !can || going || !plan.roles.length, title, onclick: () => flipShared(m, p.redraw) }),
    ...roles.map((r) => roleLine(m, r, p)),
  );
}

/** When it lends, Its work and This computer, collapsed until asked for. @param {MachineRow} m @param {RowParts} p @param {boolean} up its sign-ins show above already */
function folds(m, p, up) {
  const c = ciOf(m, p.live);
  const w = m.meter;
  const lends = SHARED_ROLES.some((k) => roleOf(m, k)?.on);
  const use = c ? ciUsePart(c, p.redraw) : null;
  const manners = mannersPart(m, c, p.redraw, p.host);
  const row = (/** @type {string} */ key, /** @type {string} */ ic, /** @type {string} */ hue, /** @type {string} */ title, /** @type {string} */ summary, /** @type {(Node | null)[]} */ ...body) => settingsRow({ icon: ic, hue, title, summary, key: `machine-${m.id}-${key}` }, ...body)[0];
  return h(
    'div',
    { class: 'settings-rows mfolds' },
    lends && (use || manners) ? row('lends', 'pause', 'waiting', 'When it lends', c?.use?.pause ? `Paused ${c.use.pause.words}` : mannersWords(m), use, manners) : null,
    row(
      'work',
      'chart',
      'running',
      'Its work',
      w && !w.empty ? `${w.jobs} job${w.jobs === 1 ? '' : 's'} this week, ${Math.round(w.jobHours)} h` : c?.running.length ? `${c.running.length} running now` : lends ? 'No jobs yet' : 'Nothing shared, so no jobs',
      jobsNow(c),
      meterPart(w ?? null) ?? (c ? null : h('p', { class: 'muted small' }, 'The jobs it runs for your schemes show here.')),
    ),
    row('computer', iconOf(m), 'accent', m.vm_of == null ? 'This computer' : 'This VM', specWords(m) || 'Name, notes, token, remove', ...p.computer(m, up)),
  );
}

/** Its picture: a laptop by its name (its agent doesn't say), a server on Linux. @param {MachineRow} m */
const iconOf = (m) => (/laptop|book/i.test(m.name) ? 'laptop' : m.report?.os === 'linux' || m.vm_of != null ? 'server' : 'monitor');

/** What the fix strip's button does. @param {ReturnType<typeof health>} st @param {MachineRow} m @param {RowParts} p @returns {Node | null} */
function fixButton(st, m, p) {
  const { act, on } = st;
  const { redraw, live } = p;
  if (!act) return null;
  const btn = (/** @type {() => void} */ onclick) => h('button', { type: 'button', class: st.refused ? 'mrow-act secondary' : 'mrow-act', onclick }, act.label);
  switch (act.kind) {
    case 'fix':
      return p.fix(on);
    case 'resume':
      return pauseButton(on, redraw);
    case 'resume-ci':
      return btn(() => {
        const c = ciOf(on, live);
        if (c) resumeCi(c, redraw);
      });
    case 'raise':
      return btn(() => setCap(on, /** @type {MachineRoleKey} */ (act.role), 'disk_gb', act.to ?? null, redraw));
    case 'test':
      return btn(() => runSelfTest(on, redraw));
    case 'lend':
      return btn(() => changeRole(on, 'turns', { projects: allSchemes() }, `let your schemes' minions run on ${on.name}`, redraw));
    case 'connect':
      return btn(() => p.connect(on));
    case 'signin':
      return btn(async () => {
        steps = { id: on.id, kind: 'signin' };
        // Claude signs in from this page (#3025); GitHub, or an older worker, by the line pasted there.
        const here = !act.verb && on.worker?.signs;
        if (here) signInHere(on, redraw);
        redraw();
        if (here) return;
        const copied = await copyText(signInCommand(on, act.verb));
        toast(copied ? `Copied. Paste it in ${on.worker?.wsl ? 'PowerShell' : 'a terminal'} on ${on.name}` : 'Couldn’t copy it: the line is under the row', copied ? {} : { tone: 'warn' });
      });
    case 'setup':
      return btn(() => {
        steps = steps?.id === on.id ? null : { id: on.id, kind: 'setup' };
        redraw();
      });
    default:
      return btn(() => {
        openMachine(on, act.role && act.role !== 'turns' ? act.role : null);
        if (st.word === 'Disk full') editCap(on, 'turns', 'disk_gb');
        redraw();
      });
  }
}

/** Whether a computer's sign-ins show under its row's head: asked for there, or one under way (or just over) while the row is closed. @param {ReturnType<typeof health>} st @param {boolean} opened */
const signsUp = ({ on, act }, opened) => (steps?.kind === 'signin' && steps.id === on.id && (act?.kind === 'signin' || !!on.worker?.signin)) || (!opened && isMine(on) && !!on.worker?.signin);

/** The Machines page opened with no link to a sign-in: one a link showed before is put away. */
export const forgetAsked = () => void (steps?.asked && (steps = null));

/** Its owner's sign-in under the row's head, open or closed, and started where the page can (#3037: the app and its notification link here). @param {MachineRow} m @param {Redraw} redraw @param {number} [n] the account a notification named */
export function openSignIn(m, redraw, n) {
  const w = m.worker;
  // One that works is not started over: it shows as signed in, with Sign in again beside it (#3071). A computer that is off or away opens its row.
  const starts = !!w?.on && !!w.here && !!w.signs && (!!w.accounts?.some((a) => (!n || a.n === n) && a.there !== 'in') || (!n && w.signed_in === false));
  const shows = !!w?.on && !!w.here;
  if (!shows || m.vm_of != null) openMachine(m); // a VM's row is inside its computer's
  if (shows) steps = { id: m.id, kind: 'signin', asked: true };
  if (starts) signInHere(m, redraw, n);
  redraw();
}

/** Under the fix: the sign-in steps, or what a new computer is for: `st.on`, a VM of the row's computer when the fix is the VM's. @param {ReturnType<typeof health>} st @param {boolean} opened @param {Redraw} redraw */
function stepsPart(st, opened, redraw) {
  const { on } = st;
  if (signsUp(st, opened)) return h('div', { class: 'mrow-steps' }, signInPart(on, redraw));
  // Over: the next one, started further down in the open row, shows there.
  if (steps?.kind === 'signin' && steps.id === on.id) steps = null;
  if (steps?.kind !== 'setup' || steps.id !== on.id || st.act?.kind !== 'setup') return null;
  return h(
    'div',
    { class: 'mrow-steps' },
    picksPart(on, () => {
      steps = null;
      redraw();
    }),
  );
}

/** What a new computer is for, as three buttons; one press sets it and opens its row. @param {MachineRow} on @param {Redraw} redraw */
export function picksPart(on, redraw) {
  const pick = (/** @type {string} */ label, /** @type {string} */ sub, /** @type {boolean} */ me, /** @type {boolean} */ us) => {
    const turns = roleOf(on, 'turns');
    const why = me && turns ? cannot(on, turns) : null;
    const go = () => {
      openMachine(on);
      if (us && !sharing(on).on.length) flipShared(on, redraw);
      else if (us) for (const r of sharing(on).roles) if (!cannot(on, r)) flipRole(on, r, true, redraw);
      if (me) flipTurns(on, true, redraw);
    };
    return h('button', { type: 'button', class: 'secondary mrow-pick', disabled: !!why, title: why ?? undefined, onclick: go }, h('b', {}, label), h('span', { class: 'muted small' }, why ?? sub));
  };
  return h('div', { class: 'mrow-picks' }, pick('Both', 'My minions, and work for my schemes', true, true), pick('Just me', 'Only my own minions run there', true, false), pick('Just my schemes', 'CI, builds, tests and GPU jobs', false, true));
}

/**
 * One computer's row; a VM's is drawn the same, inside its computer's (`p.host` is that computer's name).
 * @param {MachineRow} m @param {RowParts} p
 */
export function machineRow(m, p) {
  /** @type {ReturnType<typeof health>} */
  const st = health(m, p.live);
  const vm = m.vm_of != null;
  const opened = (vm ? openVm : openId) === m.id;
  // Your own computer's problems are in To fix on top (#3106): its row counts and names them.
  const mine = isMine(m);
  const listed = mine ? problemsAt(m) : [];
  const fixes = toFix(listed);
  // The sign-in it asks for shows below with its own buttons.
  const signing = st.act?.kind === 'signin' && !!st.on.worker?.signin && signsUp(st, opened);
  // Its own sign-in, asked for by openSignIn, shows even while the row's fix is a VM's or nothing.
  const entry = listed.some((x) => x.act?.kind === 'signin');
  const asked = !(!opened && entry) && steps?.kind === 'signin' && steps.id === m.id && (!!steps.asked || !!m.worker?.signin || !!m.worker?.accounts?.some((a) => a.there !== 'in'));
  // A problem To fix doesn't hold (it hasn't lasted long enough, or nothing is lent) keeps its button here.
  const own = !mine || !listed.length || st.act?.kind === 'resume' || st.act?.kind === 'resume-ci';
  // One under way, or just over, that To fix has no entry for stays in sight under the closed row.
  const going = !own && !opened && !entry && !!m.worker?.signin;
  const below = asked || going ? { ...st, on: m, act: { kind: /** @type {const} */ ('signin'), label: 'Sign in' } } : st;
  // Its card above says how it is, and has its Resume, or its setup, which comes before a line to run or picking what it does.
  const fix = !own
    ? null
    : st.why && (st.act || st.need) && !(p.carded && (st.act?.kind === 'resume' || (p.settingUp && (st.act?.kind === 'connect' || st.act?.kind === 'setup'))))
      ? h('div', { class: 'mrow-fix' }, h('p', {}, st.why), signing ? null : fixButton(st, m, p))
      : st.refused
        ? h('div', { class: 'mrow-fix' }, refusedNotice(st.refused.slice(0, 1)), fixButton(st, m, p))
        : null;
  // A closed row asks for one thing: with a fix there already, an update that is due waits at the top of the opened row.
  const due = !fix || opened ? p.due(m) : null;
  const update = due ? h('div', { class: 'mrow-fix' }, h('p', {}, due.say), due.button, due.more) : null;
  const toggle = () => {
    if (opened && steps?.id === m.id && steps.asked) steps = null; // closing the row puts it away
    if (vm) openVm = opened ? 0 : m.id;
    else openId = opened ? 0 : m.id;
    p.redraw();
  };
  const chev = h('span', { class: 'mrow-chev', onclick: fixes ? toggle : null }, icon('forward'));
  // What it waits out by itself, too new for the list: a sign-in it can't read (#2338).
  const unlisted = st.need && !st.act && !listed.some((x) => x.short.replace('’', "'").toLowerCase().includes(st.word.toLowerCase())) ? [st.word] : [];
  const head = h(
    'button',
    { type: 'button', class: 'mrow-head', id: `machine-row-${m.id}`, 'aria-expanded': String(opened), onclick: toggle },
    h('span', { class: 'mrow-icon' }, icon(iconOf(m))),
    h('span', { class: 'mrow-text' }, h('b', { class: 'mrow-name' }, m.name), h('span', { class: 'muted mrow-say' }, p.carded ? 'What it does, its folders and its limits' : listed.length && !own ? [...listed.map((x) => x.short), ...unlisted].join(' · ') : st.say)),
    fixes ? null : toneChip(st.tone, st.word),
    fixes ? null : chev,
  );
  return h(
    'section',
    { class: 'mrow', 'data-name': m.name, 'data-id': String(m.id), 'data-tone': fixes ? 'danger' : st.tone, 'data-need': fixes || (own && st.need) ? 'true' : null, 'data-open': opened ? 'true' : null },
    fixes ? h('div', { class: 'mrow-top' }, head, h('button', { type: 'button', class: 'mrow-tofix', title: 'Its fix is at the top of this page', onclick: showToFix }, h('span', { class: 'cui-chip state-chip', 'data-tone': 'danger' }, `${fixes} to fix ↑`)), chev) : head,
    fix,
    !own && !asked && !going ? null : stepsPart(below, opened, p.redraw),
    update,
    opened
      ? h(
          'div',
          { class: 'mrow-body' },
          signInLine(m),
          copiesPart(m, p.redraw, isMine(m) || !!account?.admin),
          forMe(m, p),
          forSchemes(m, p),
          p.folders(m),
          folds(m, p, below.on.id === m.id && signsUp(below, true)),
          managesRoles(m) ? null : h('p', { class: 'muted small' }, `Only ${ownerName(m, p.live)} can change it.`),
        )
      : null,
  );
}

/**
 * Whose computer it is: the owner's name where the workers pool has it (its row is by owner_id), else who added it, which
 * Connect makes the owner.
 * @param {MachineRow & { created_by?: string }} m
 * @param {Live | null} live
 */
export const ownerName = (m, live) => live?.pool.find((p) => p.id === m.id)?.owner ?? m.created_by ?? 'someone';

/**
 * Others' computers lent to the viewer's schemes: a read-only row each, opening to what it lends and for which scheme.
 * @param {MachineRow[]} machines
 * @param {Live | null} live
 * @param {Redraw} redraw
 */
export function lentRows(machines, live, redraw) {
  const names = new Map((view?.projects ?? []).map((p) => [p.id, p.name]));
  // The server's narrow view (a member's own rows hold no one else's computers); the rows themselves before it has answered.
  /** @type {LentMachine[]} */
  const lent = (live?.lent ?? machines.filter((m) => !isMine(m)).map((m) => ({ id: m.id, name: m.name, owner: ownerName(m, live), roles: (m.roles ?? []).filter((r) => r.on).map((r) => ({ name: r.name, projects: r.projects })) })))
    .map((m) => ({ ...m, roles: m.roles.map((r) => ({ ...r, projects: r.projects.filter((id) => names.has(id)) })).filter((r) => r.projects.length) }))
    .filter((m) => m.roles.length);
  if (!lent.length) return null;
  return h(
    'div',
    { class: 'mlent' },
    h('h3', { class: 'settings-section' }, 'Lent to your schemes by others'),
    lent.map((m) => {
      const opened = openId === -m.id;
      return h(
        'section',
        { class: 'mrow', 'data-lent': String(m.id), 'data-open': opened ? 'true' : null },
        h(
          'button',
          { type: 'button', class: 'mrow-head', id: `machine-lent-${m.id}`, 'aria-expanded': String(opened), onclick: () => ((openId = opened ? 0 : -m.id), redraw()) },
          h('span', { class: 'mrow-icon' }, icon('monitor')),
          h('span', { class: 'mrow-text' }, h('b', { class: 'mrow-name' }, m.name), h('span', { class: 'muted mrow-say' }, `${m.owner}'s · ${m.roles.map((r) => r.name).join(', ')}`)),
          h('span', { class: 'mrow-chev' }, icon('forward')),
        ),
        opened
          ? h(
              'div',
              { class: 'mrow-body' },
              ...m.roles.map((r) => h('div', { class: 'mrole' }, h('div', { class: 'mrole-line' }, h('span', { class: 'mrole-name' }, h('b', {}, r.name))), h('div', { class: 'mlent-schemes' }, ...r.projects.map((id) => schemeTag(names.get(id) ?? ''))))),
              h('p', { class: 'muted small' }, `Only ${m.owner} can change it.`),
            )
          : null,
      );
    }),
  );
}
