// The Machines page's card per computer (Build 10 H3, take B; Cara, 2026-11-26, "Two switches: for me, for my schemes";
// specs/one-kind-of-machine.md section 4): a header with what the PC has, a "For me" tile (Minion turns) and a "For my
// schemes" tile (every shared role) each with a big switch, "Choose what it shares" one level down, and a bar of how its
// threads split now from live numbers only. Every switch shows at once with its request behind (ui/optimistic.js).
import { account, api, h, view } from './base.js';
import { openMenu } from './ui/menu.js';
import { optimistic } from './ui/optimistic.js';
import { hueRow, meter, schemeTag, toneChip } from './look.js';
import { blocking, cannot, capsLine, changeRole, editCaps, managesRoles, msvcButton, noMsvc, orderLine, raiseTurnsCap, roleNote, roleOf, schemeChips, sizeOfferPart, standing } from './machine-role-cards.js';
import { heldCaps, signInPart, workerSection, workerState } from './machine-worker-row.js';
import { meterPart } from './machine-meter.js';
import { setupPart } from './role-setup-card.js';
import { copiesPart, signInLine } from './machine-agent-copies.js';
import { lastRun } from './role-setup.js';
import { toast } from './ui/status.js';
import { testBoxPart } from './test-box-part.js';

/** @import { MachineRole, MachineRoleKey, MachineRow, WorkerMachine } from './types.js' */
/** @typedef {() => void} Redraw */
/** @typedef {{ cores: number, cpu: number, runners: number, wsl: number | null, vms: Record<string, number> }} PcNow one PC's load now (src/ci-load.ts PcView.now) */
/** @typedef {import('./types/ci.js').CiPoolMachine} CiPoolMachine */
/** @typedef {{ pcs: { host: string, now: PcNow | null }[], pool: WorkerMachine[], ci?: CiPoolMachine[], lent?: LentMachine[] }} Live what api/ci-desktop, api/workers, api/ci/pool and api/machines/lent last said */
/** @typedef {{ id: number, name: string, owner: string, roles: { name: string, projects: number[] }[] }} LentMachine another person's computer lent to schemes the viewer is in (GET /api/machines/lent) */

/** The roles a PC lends to its owner's schemes, in the page's order (spec section 3). @type {MachineRoleKey[]} */
export const SHARED_ROLES = ['ci', 'builds', 'screen', 'gpu', 'tools'];

/** Which cards and parts are open, over redraws, by machine id. @type {Map<number, { choose: boolean, me: boolean, role: string | null }>} */
const open = new Map();
/** @param {number} id */
const openFor = (id) => open.get(id) ?? open.set(id, { choose: false, me: false, role: null }).get(id) ?? { choose: false, me: false, role: null };

/** A card of the viewer's own: their computer (every machine has an owner, #2184). @param {MachineRow} m */
export const isMine = (m) => m.owner_id === account?.id;

/** It stopped calling in: the agent is gone and no worker is here. @param {MachineRow} m */
const away = (m) => !m.online && !m.worker?.here;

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

/**
 * The thread split bar's parts, in threads, from live numbers only (Josh, 2026-11-26, "progress bars match reality"; spec
 * section 4: a part with no live number is left out, never guessed). `busy` is the PC's whole CPU now: free is what it
 * leaves idle, and what's busy beyond the measured schemes and me parts is "other" (the PC's own programs, or a part
 * that's on with no number). Schemes take their share of busy first, me what's left of it.
 * @param {{ total: number | null, busy: number | null, me: number | null, us: number | null, meOn: boolean, usOn: boolean }} n
 * @returns {{ part: 'me' | 'us' | 'other' | 'free', n: number }[]}
 */
export function threadParts({ total, busy, me, us, meOn, usOn }) {
  if (!total || busy == null) return [];
  let left = Math.max(0, Math.min(busy, total));
  /** @param {number | null} n @param {boolean} on */
  const take = (n, on) => {
    const k = on && n ? Math.min(Math.max(0, n), left) : 0;
    left -= k;
    return k;
  };
  const u = take(us, usOn);
  const m = take(me, meOn);
  /** @type {[ 'me' | 'us' | 'other' | 'free', number ][]} */
  const all = [
    ['me', m],
    ['us', u],
    ['other', left],
    ['free', total - Math.max(0, Math.min(busy, total))],
  ];
  return all.filter(([, n]) => n > 0).map(([part, n]) => ({ part, n }));
}

/** Its load now from the CI PCs' samples, matched by hostname; null when its runner agent sends none. @param {MachineRow & { host?: string | null }} m @param {Live | null} live */
const pcOf = (m, live) => {
  const host = (m.report?.host ?? m.host ?? '').toLowerCase();
  return (host && live?.pcs.find((p) => p.host.toLowerCase() === host)?.now) || null;
};

/** @param {number} at */
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

/** "Online, 45% busy", "Away since 9:12 PM PST". @param {MachineRow} m @param {PcNow | null} pc */
function statusLine(m, pc) {
  if (away(m)) return m.last_seen_at ? `Away since ${clock(m.last_seen_at)}` : 'Never connected';
  return pc ? `Online, ${Math.round(pc.cpu)}% busy` : 'Online';
}

/** A bare GUID, the name Hyper-V gives WSL's utility VM. */
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The specs and capability chips (VM, WSL, GPU, a signed-in screen) from what its agent reported. @param {MachineRow} m @param {PcNow | null} pc */
function chips(m, pc) {
  const r = m.report;
  /** @param {number} n */
  const gb = (n) => `${n >= 10 ? Math.round(n) : n} GB`;
  const specs = r ? [r.os_name || r.os, r.threads ? `${r.threads} threads` : '', r.memory_gb ? gb(r.memory_gb) : '', r.disk_free_gb != null ? `${gb(r.disk_free_gb)} free` : ''].filter(Boolean) : [];
  const caps = r ? [r.wsl?.present ? `WSL${r.wsl.version ? ` ${r.wsl.version.split('.')[0]}` : ''}` : '', r.gpu ?? '', r.os === 'windows' && r.screen ? 'Signed-in screen' : ''].filter(Boolean) : [];
  // Its VM rows (Build 10 H4) and the VMs its samples saw, once each.
  // A bare GUID is WSL's own utility VM, not one a person made: no chip (its CPU still counts in the thread bar).
  const vms = [...new Set([...(m.vms ?? []).map((v) => v.name), ...Object.keys(pc?.vms ?? {}).filter((n) => !GUID.test(n))])].map((n) => `VM: ${n}`);
  if (!specs.length && !caps.length && !vms.length) return null;
  return h('span', { class: 'mcard-specs' }, ...specs.map((x) => h('span', {}, x)), ...[...caps, ...vms].map((x) => h('span', { class: 'cap' }, x)));
}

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

/** A big switch. @param {{ on: boolean, label: string, disabled?: boolean, title?: string, onclick: () => void }} o */
const bigSwitch = ({ on, label, disabled = false, title, onclick }) => h('button', { type: 'button', class: 'rules-switch mcard-switch', role: 'switch', 'aria-checked': String(on), 'aria-label': label, disabled, title, onclick });

/** A link-styled toggle with its arrow. @param {string} text @param {boolean} isOpen @param {() => void} onclick @param {string} [cls] */
const opener = (text, isOpen, onclick, cls = '') => h('button', { type: 'button', class: `link small mcard-open ${cls}`.trim(), 'aria-expanded': String(isOpen), onclick }, `${text} ${isOpen ? '▴' : '▾'}`);

/**
 * The For me tile: Minion turns, by how the worker stands.
 * @param {MachineRow} m @param {Live | null} live @param {Redraw} redraw
 */
function meTile(m, live, redraw) {
  const r = roleOf(m, 'turns');
  const w = m.worker;
  const o = openFor(m.id);
  const gone = away(m);
  const why = r ? cannot(m, r) : 'Its roles show once the server has them.';
  const st = w?.on ? workerState(m) : null;
  const need = st?.word === 'Needs a Claude sign-in';
  const noMise = st?.word === 'Ready · no mise';
  const installed = !!w?.host || !!w?.here;
  const flip = (/** @type {boolean} */ on) => {
    if (!r) return;
    // The worker follows its role on the server; set it here too so the tile changes at once.
    const shown = { on };
    changeRole(
      m,
      'turns',
      { on },
      `switch Minion turns ${on ? 'on' : 'off'} on ${m.name}`,
      () => {
        if (m.worker) m.worker.on = !!roleOf(m, 'turns')?.on;
        redraw();
      },
      shown,
    );
  };
  const pool = live?.pool.find((p) => p.id === m.id);
  const caps = heldCaps(m);
  let big;
  const held = r?.on && !gone && installed && st?.word === 'Ready' && pool ? poolHeld(pool) : null;
  let sub = 'Your own minion turns, on your own Claude sign-in here. Nobody else’s.';
  if (why && !r?.on) [big, sub] = ['Can’t run turns here', why];
  else if (!r?.on && !installed) big = 'Not set up';
  else if (gone) big = 'Away';
  else if (!r?.on) big = 'Off';
  else if (!installed) [big, sub] = ['Not set up', 'Set it up once on that PC: the worker, then your Claude sign-in there.'];
  else if (need) [big, sub] = ['Sign in to Claude here', 'The login stays on this PC; only your turns use it.'];
  // Ready, but a mise scheme's turns go elsewhere (#2456): the pool line, a warn chip, and the why under it.
  else if (st?.word === 'Ready' || noMise) [big, sub] = [pool ? `My worker pool: ${pool.used} of ${pool.size} busy` : `My worker pool: up to ${caps?.workers ?? '?'} at once`, (noMise && st?.why) || held || sub];
  else [big, sub] = [st?.word ?? 'Off', st?.why ?? sub];
  // Not set up and off: Set up in the switch's place (spec section 4) switches it on and opens its steps.
  const control =
    !r?.on && !installed && !why && managesRoles(m)
      ? h('button', { type: 'button', class: 'small secondary', onclick: () => ((o.me = true), flip(true)) }, 'Set up')
      : bigSwitch({ on: !!r?.on, label: `Minion turns on ${m.name}`, disabled: gone || !managesRoles(m) || (!!why && !r?.on), title: why ?? (r?.on ? 'Off: what runs finishes, nothing new starts' : 'Let your own minions run on this PC'), onclick: () => flip(!r?.on) });
  const tone = need ? 'need' : r?.on && !gone ? 'on' : '';
  return h(
    'div',
    { class: `mcard-tile me ${tone}`.trim() },
    h('div', { class: 'mcard-tile-head' }, h('span', { class: 'mcard-ttl' }, 'For me'), h('span', { class: 'spacer' }), control),
    h('div', { class: 'mcard-big' }, big, held && pool ? h('span', {}, ' ', toneChip('warn', `Held at ${pool.size} of ${pool.cap}`)) : null, noMise ? h('span', {}, ' ', toneChip('warn', 'No mise')) : null),
    h('div', { class: 'muted small' }, sub),
    r?.on && !gone ? sizeOfferPart(m, redraw) : null,
    st?.word === 'Disk cap reached' && isMine(m) ? h('button', { type: 'button', class: 'secondary small mcard-raise', onclick: () => ((o.me = true), raiseTurnsCap(m.id, 'disk_gb', redraw)) }, 'Raise the limit') : null,
    need && w?.here && !gone ? signInPart(m) : null,
    r?.on && w ? opener(installed ? 'Its worker' : 'Set-up steps', o.me, () => ((o.me = !o.me), redraw())) : null,
  );
}

/**
 * The For my schemes tile: one switch for every shared role it can do.
 * @param {MachineRow} m @param {Redraw} redraw
 */
function usTile(m, redraw) {
  const o = openFor(m.id);
  const roles = SHARED_ROLES.map((k) => roleOf(m, k)).filter((r) => !!r);
  const on = roles.filter((r) => r.on);
  const gone = away(m);
  const can = managesRoles(m);
  const plan = sharedFlip(roles, (k) => {
    const r = roleOf(m, /** @type {MachineRoleKey} */ (k));
    return !!r && !cannot(m, r);
  });
  const flip = () => {
    for (const k of plan.roles) {
      const r = /** @type {MachineRole} */ (roleOf(m, /** @type {MachineRoleKey} */ (k)));
      const shown = plan.on && !r.projects.length && m.owner_id === account?.id ? { on: true, projects: (view?.projects ?? []).map((p) => p.id) } : { on: plan.on };
      changeRole(m, r.role, roleFields(r.role, plan.on, m.owner_id === account?.id), `switch ${r.name} ${plan.on ? 'on' : 'off'} on ${m.name}`, redraw, shown);
    }
  };
  const schemes = new Set(on.flatMap((r) => r.projects));
  return h(
    'div',
    { class: `mcard-tile us ${on.length && !gone ? 'on' : ''}`.trim() },
    h(
      'div',
      { class: 'mcard-tile-head' },
      h('span', { class: 'mcard-ttl' }, 'For my schemes'),
      h('span', { class: 'spacer' }),
      bigSwitch({ on: on.length > 0, label: `Share ${m.name}`, disabled: gone || !can || !plan.roles.length, title: !can ? 'Only its owner or an admin changes this' : on.length ? 'Off: what runs finishes, nothing new starts' : 'On: every role it can do, lent to every scheme you’re in', onclick: flip }),
    ),
    h('div', { class: 'mcard-big' }, gone ? 'Away' : on.length ? `Sharing ${on.length} thing${on.length === 1 ? '' : 's'}` : 'Not shared'),
    h('div', { class: 'muted small' }, on.length ? `${on.map((r) => r.name).join(', ')} · ${schemes.size} scheme${schemes.size === 1 ? '' : 's'}` : 'CI, builds, tests and GPU jobs for every scheme you’re in'),
    roles.length ? opener(o.choose ? 'Done choosing' : 'Choose what it shares', o.choose, () => ((o.choose = !o.choose), redraw()), 'mcard-choose-open') : null,
  );
}

/**
 * Choose what it shares: one row per role for my schemes with its tick, state, "N schemes" (opens its chips) and limit.
 * @param {MachineRow} m @param {Redraw} redraw @param {() => Node | null} [tools] the Tools ticks
 */
function chooseRows(m, redraw, tools) {
  const o = openFor(m.id);
  const can = managesRoles(m);
  const rows = SHARED_ROLES.map((k) => roleOf(m, k))
    .filter((r) => !!r)
    .map((r) => {
      const why = cannot(m, r);
      const st = standing(m, r);
      const tick = h('input', { type: 'checkbox', checked: r.on, disabled: !can || away(m) || (!!why && !r.on), 'aria-label': `${r.name} on ${m.name}` });
      tick.onchange = () => {
        const on = !roleOf(m, r.role)?.on;
        const shown = on && !r.projects.length && m.owner_id === account?.id ? { on, projects: (view?.projects ?? []).map((p) => p.id) } : { on };
        changeRole(m, r.role, roleFields(r.role, on, m.owner_id === account?.id), `switch ${r.name} ${on ? 'on' : 'off'} on ${m.name}`, redraw, shown);
      };
      const isOpen = o.role === r.role;
      const n = r.projects.length;
      return h(
        'div',
        { class: 'mcard-choose-row', 'data-role': r.role, 'data-on': String(r.on), 'aria-disabled': String(!!why && !r.on), title: why ?? undefined },
        h('label', { class: 'mcard-tick' }, tick, h('b', {}, r.name)),
        h('span', { class: 'mcard-choose-state' }, why && !r.on ? h('span', { class: 'muted small' }, why) : toneChip(st.tone, st.text)),
        roleNote(m, r)
          ? h(
              'span',
              { class: 'muted small mcard-role-note' },
              roleNote(m, r),
              // The grey and amber states keep their way forward on the row: Set up lives in the opened body.
              r.role === 'ci' && noMsvc(m) ? msvcButton(m, redraw) : isOpen || !r.on || r.role === 'tools' ? null : [' ', h('button', { type: 'button', class: 'link small', onclick: () => ((o.role = r.role), redraw()) }, 'Set up')],
            )
          : null,
        r.on ? opener(`${n} scheme${n === 1 ? '' : 's'}`, isOpen, () => ((o.role = isOpen ? null : r.role), redraw())) : null,
        // #2184: its owner lent it to every turn in those schemes; without it only their own turns use it.
        r.on && r.caps?.everyone ? h('span', { title: `Every turn in its schemes can use it, not only its owner's` }, toneChip('info', "Everyone's turns")) : null,
        r.on && (r.role === 'ci' || r.role === 'builds') ? capsLine(m, r, redraw) : null,
        isOpen && r.on ? h('div', { class: 'mcard-choose-more' }, schemeChips(m, r, redraw), r.role === 'tools' ? (tools?.() ?? null) : null, setupPart(m, r, redraw)) : null,
      );
    });
  return h('div', { class: 'mcard-choose', role: 'group', 'aria-label': `What ${m.name} shares` }, ...rows);
}

/**
 * The CPU percent each of me and schemes has on a PC now. WSL's utility VM (the bare-GUID guest) is WSL itself, where
 * turns run: it counts as me, not as a scheme's VM. Both views of WSL are one thing, so me takes the larger.
 * @param {PcNow | null} pc @param {boolean} screenOn
 * @returns {{ me: number | null, us: number | null }}
 */
export function splitShares(pc, screenOn) {
  if (!pc) return { me: null, us: null };
  const vms = Object.entries(pc.vms ?? {});
  const guest = vms.filter(([n]) => GUID.test(n)).reduce((a, [, x]) => a + x, 0);
  const own = vms.filter(([n]) => !GUID.test(n)).reduce((a, [, x]) => a + x, 0);
  return { me: pc.wsl != null || guest ? Math.max(pc.wsl ?? 0, guest) : null, us: pc.runners + (screenOn ? own : 0) };
}

/** How its threads split now: me (turns' threads), schemes (CI runners and VMs, from its samples) and free. @param {MachineRow} m @param {PcNow | null} pc */
function splitBar(m, pc) {
  if (away(m)) return null; // nothing live to split
  const total = m.report?.threads ?? pc?.cores ?? null;
  const turns = roleOf(m, 'turns');
  const meOn = !!turns?.on && !!m.worker?.here;
  const usRoles = SHARED_ROLES.map((k) => roleOf(m, k)).filter((r) => r?.on);
  const usOn = usRoles.length > 0 && !away(m);
  const screenOn = !!roleOf(m, 'screen')?.on;
  /** Its share of the PC now, in threads. @param {number | null | undefined} pct */
  const threads = (pct) => (pc && total && pct != null ? Math.round((pct / 100) * total) : null);
  const { me, us } = splitShares(pc, screenOn);
  // Me is WSL's CPU, where turns run; a PC whose turns don't run in WSL has no live number for them, so they count as other.
  // shortcut: Linux CI runners inside WSL count in both WSL and runners (schemes take theirs first); split them once the runner agent reports WSL's own.
  const parts = threadParts({ total, busy: threads(pc?.cpu), me: threads(me), us: threads(us), meOn, usOn });
  if (!parts.length || !total) return null;
  const word = { me: 'me', us: 'schemes', other: 'other', free: 'free' };
  const bar = h(
    'div',
    { class: 'mcard-split', role: 'img', 'aria-label': `${total} threads: ${parts.map((p) => `${word[p.part]} ${p.n}`).join(', ')}` },
    ...parts.map((p) => {
      const el = h('div', { class: p.part }, `${word[p.part]} ${p.n}`);
      el.style.setProperty('flex-basis', `${(p.n / total) * 100}%`);
      return el;
    }),
  );
  const builds = roleOf(m, 'builds');
  const caps = [turns?.on && heldCaps(m)?.threads != null ? `turns up to ${heldCaps(m)?.threads}` : '', builds?.on && builds.caps.threads != null ? `builds up to ${builds.caps.threads}` : ''].filter(Boolean);
  return h('div', { class: 'mcard-split-wrap' }, bar, h('div', { class: 'muted small' }, `${total} threads. Citadel shares them out as the work comes${caps.length ? `; your caps: ${caps.join(', ')}` : ''}.`));
}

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
function changeUse(c, redraw, path, body, next, label) {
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
function ciUsePart(c, redraw) {
  if (!c.use || c.off === 'is offline') return null;
  const { pause, busy } = c.use;
  const btn = (/** @type {string} */ label, /** @type {(e: MouseEvent) => void} */ onclick, title = '') => h('button', { type: 'button', class: 'secondary small', title, onclick }, label);
  const resume = () => changeUse(c, redraw, 'ci-pause', { for: null }, (u) => ({ ...u, pause: null }), `resume CI on ${c.name}`);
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
    { class: 'mcard-ci-use' },
    !pause && c.use.held
      ? [h('span', {}, h('b', {}, `${heldLabel(c.use.held)}.`), h('span', { class: 'muted' }, ` Not lending now: ${c.name} is ${c.use.held}. No new CI job starts here; running ones finish.`)), btn('Pause', pick)]
      : pause
        ? [h('span', {}, h('b', {}, `Paused ${pause.words}`), h('span', { class: 'muted' }, ` by ${pause.by}: no new CI job starts here; running ones finish.`)), btn(`Resume ${holds}`, resume)]
        : busy && !busy.anyway
          ? busy.memory
            ? [h('span', {}, h('b', {}, `Stepping back: ${busy.why}.`), h('span', { class: 'muted' }, " No new CI job starts here until it's quiet again; running ones finish.")), h('span', { class: 'mcard-ci-acts' }, btn('Run CI anyway', anyway, 'Start CI jobs here again until this clears'), btn('Pause', pick))]
            : // A busy spell narrows CI's room rather than stopping it (Cara, 2026-11-28, #2275: "run a few at a time while I am playing a game").
              [
                h('span', {}, h('b', {}, `Leaving you room: ${busy.why}.`), h('span', { class: 'muted' }, " Fewer new CI jobs start here, keeping more of the PC free for you until it's quiet again; running ones finish.")),
                h('span', { class: 'mcard-ci-acts' }, btn('Run CI anyway', anyway, 'Use the usual room until this clears'), btn('Pause', pick)),
              ]
          : [busy ? h('span', { class: 'muted' }, `Running CI anyway: ${busy.why}.`) : null, h('span', { class: 'spacer' }), btn('Pause', pick, 'Start no new CI jobs here for a while')],
    held,
  );
}

/** @typedef {NonNullable<MachineRow['manners']>} Manners */

/** What holds new work in a word or three: "Lending again at 22:00 PST", "On battery", "Metered connection". @param {string} held src/owner-busy.ts heldWords */
const heldLabel = (held) => {
  const at = /\(lending again at (.+)\)$/.exec(held);
  return at ? `Lending again at ${at[1]}` : held === 'on battery' ? 'On battery' : held === 'on a metered connection' ? 'Metered connection' : held;
};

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
function mannersPart(m, c, redraw, host = '') {
  const has = m.manners;
  if (!has || !isMine(m) || !SHARED_ROLES.some((k) => roleOf(m, /** @type {MachineRoleKey} */ (k))?.on)) return null;
  const cur = has;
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
    class: 'mcard-manners-num',
    id: `machine-upload-${m.id}`,
    onchange: (/** @type {Event} */ e) => {
      const raw = /** @type {HTMLInputElement} */ (e.currentTarget).value.trim();
      const n = raw === '' ? null : Number(raw);
      if (n !== null && (!Number.isInteger(n) || n < 1 || n > 10_000)) return toast('Upload cap: a whole number of Mbit/s from 1 to 10000, or blank for no cap', { tone: 'danger' });
      save({ upload_mbps: n }, 'set the upload cap');
    },
  });
  const sum = [hours ? `lends ${hours.from}–${hours.to}` : 'lends any time', cur.battery || cur.metered ? `waits ${[cur.battery ? 'on battery' : '', cur.metered ? 'on metered' : ''].filter(Boolean).join(' and ')}` : '', cur.upload_mbps ? `uploads up to ${cur.upload_mbps} Mbit/s` : ''].filter(Boolean).join(' · ');
  // A VM follows its PC's (Cara, 2026-11-29, "Follow its PC"): the PC's card sets them.
  if (m.vm_of != null) return h('div', { class: 'mcard-manners mcard-manners-vm small' }, h('b', {}, 'Lending hours and manners'), ' ', h('span', { class: 'muted' }, `follow ${host || 'the PC it runs on'}: ${sum}`), held ? [' ', toneChip('warn', heldLabel(held))] : null);
  const box = h(
    'details',
    { class: 'mcard-manners', open: !!view?.mannersOpen?.has(m.id) },
    h('summary', { class: 'small' }, h('b', {}, 'Lending hours and manners'), ' ', h('span', { class: 'muted' }, sum), held ? [' ', toneChip('warn', heldLabel(held))] : null),
    h(
      'div',
      { class: 'mcard-manners-body' },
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
        hours ? [h('span', { class: 'row mcard-manners-range' }, time('from', 'Lending from'), h('span', {}, 'to'), time('to', 'Lending until')), h('span', { class: 'muted' }, hours.zone === zone ? 'your time' : hours.zone)] : null,
      ),
      check('battery', 'Wait while it runs on battery'),
      check('metered', 'Wait on a metered connection'),
      h('label', { class: 'row small' }, 'CI uploads at most', upload, 'Mbit/s'),
      // The profile model places every PC's CI (#2543, #2672): its self-check, where it lends CI (a VM's card returned above).
      roleOf(m, 'ci')?.on ? selfCheckLine(cur) : null,
      h(
        'p',
        { class: 'muted small' },
        'Only new work waits; running jobs finish, and the PC stays awake only while one runs. A GPU job also keeps its own job hours; "Run now" skips both. Your turns, CI, builds, GPU jobs and Windows screens here share one count through the scheduler, and your turns start here first once perigee fills up. A CI job starts here when the measured use of this PC, plus what the jobs running here may still do, stays under 80% of it (90% for a short burst).',
      ),
    ),
  );
  box.addEventListener('toggle', () => {
    if (box.open && view) (view.mannersOpen ??= new Set()).add(m.id);
    else view?.mannersOpen?.delete(m.id);
  });
  return box;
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

/** The CI chip: what the line says, in a word. @param {CiPoolMachine} c */
const ciChip = (c) => (c.off === 'is offline' || !c.off ? null : c.use?.pause ? toneChip('neutral', 'Paused') : c.use?.busy ? toneChip('warn', 'Stepping back') : c.off.startsWith('has only ') ? toneChip('warn', 'Low on disk') : toneChip('neutral', c.off));
/** The CI chip, with its owner's manners (F4) right after a pause: "Not lending now". @param {CiPoolMachine} c */
const lendChip = (c) => (c.off && c.off !== 'is offline' && !c.use?.pause && c.use?.held ? toneChip('neutral', 'Not lending now') : ciChip(c));

/**
 * Citadel's disk on the PC (friends' PCs F3): "Citadel keeps 41 of 60 GB here · 210 GB free on the drive", and the low-disk
 * reason when the pool starts nothing for it. Null until its runner agent has measured. Over the cap, or with slot folders
 * deleted for it in the last day, a warning row with the numbers and where to raise the cap (#2528).
 * @param {CiPoolMachine} c @param {Redraw} redraw @param {boolean} [mine] its owner is looking: Raise the cap shows
 */
export function diskLine(c, redraw, mine = false) {
  const d = c.disk;
  if (!d || (d.used_gb === null && d.free === null)) return null;
  const parts = [];
  if (d.used_gb !== null) parts.push(d.cap_gb === null ? `Citadel keeps ${Math.round(d.used_gb)} GB here` : `Citadel keeps ${Math.round(d.used_gb)} of ${d.cap_gb} GB here`);
  if (d.free !== null) parts.push(`${Math.floor(d.free / 1e9)} GB free on the drive`);
  // The floor comes from the server's reason (src/runner-pool.ts lowDisk), so its figure lives in one place.
  const floor = c.off?.startsWith('has only ') ? c.off.match(/under (\d+) GB/)?.[1] : null;
  const low = floor ? ` New CI jobs wait until ${floor} GB is free.` : '';
  const line = h('div', { class: 'muted small' }, `${parts.join(' · ')}.${low}`);
  const warn = overCap(c, d, redraw, mine);
  return warn ? h('div', {}, line, warn) : line;
}

/**
 * The warning row: over the cap now, or slot folders deleted for it in the last day; null when neither. Its button opens the
 * CI role's caps, whose "Disk, all of Citadel" field raises it.
 * @param {CiPoolMachine} c @param {NonNullable<CiPoolMachine['disk']>} d @param {Redraw} redraw @param {boolean} mine its owner is looking
 */
function overCap(c, d, redraw, mine) {
  const over = d.cap_gb !== null && d.used_gb !== null && d.used_gb > d.cap_gb;
  const cut = d.cut ?? [];
  if (!over && !cut.length) return null;
  /** @type {Map<string, { n: number, gb: number }>} */
  const byRepo = new Map();
  for (const x of cut) {
    const repo = x.folder.split('/')[0];
    const r = byRepo.get(repo) ?? { n: 0, gb: 0 };
    byRepo.set(repo, { n: r.n + 1, gb: r.gb + x.gb });
  }
  const what = [...byRepo].map(([repo, r]) => `${repo} (${r.n} folder${r.n === 1 ? '' : 's'}, ${Math.round(r.gb * 10) / 10} GB)`).join(', ');
  const words = cut.length ? `${over ? 'Over' : 'Went over'} its ${d.cap_gb} GB disk cap: deleted ${what} in the last day, so their builds here start cold.` : `Over its ${d.cap_gb} GB disk cap: the coldest slot folders not in use go next, and their builds start cold.`;
  // The editor's field shows the cap in force as its placeholder, and gets the focus, so the click visibly leads there.
  const raise = () => {
    openFor(c.id).choose = true;
    editCaps(c.id, 'ci', d.cap_own ? {} : { disk_gb: `${d.cap_gb} now` });
    redraw();
    const field = document.getElementById(`role-cap-${c.id}-ci-disk_gb`);
    field?.scrollIntoView({ block: 'center' });
    field?.focus();
  };
  // Caps are the owner's alone (machine-role-cards.js setsCaps): an admin reads the warning with no button that ends in a refusal.
  return hueRow({ hue: 'waiting' }, toneChip('warn', cut.length ? 'Caches deleted' : 'Over disk cap'), ' ', words, ' ', mine ? h('button', { type: 'button', class: 'link small', onclick: raise }, 'Raise the cap') : h('span', { class: 'muted' }, 'Its owner can raise the cap.'));
}

/**
 * The CI jobs running on a machine lending CI, and its room in threads, from the runner pool (Build 11 P3, spec section 7):
 * a standing runner's job counts as used room too. Another scheme's job shows by its size only.
 * @param {CiPoolMachine | null} c @param {Redraw} redraw @param {boolean} [mine] its owner is looking
 */
function ciPart(c, redraw, mine = false) {
  if (!c) return null;
  const names = new Map((view?.projects ?? []).map((p) => [p.id, p.name]));
  const room = `${c.used} of ${c.limit} threads used · ${c.free} free`;
  return h(
    'div',
    { class: 'mcard-ci' },
    h('div', { class: 'mcard-ci-head' }, h('b', {}, 'CI jobs here'), c.off ? (lendChip(c) ?? toneChip('neutral', c.off)) : toneChip(c.running.length ? 'info' : 'ok', c.running.length ? `${c.running.length} running` : 'Idle'), meter(c.limit ? c.used / c.limit : 0, room)),
    // Used is the larger of what the jobs count as and what the runners really use (#2333): both show, so a gap explains itself.
    c.measured === null ? null : h('div', { class: 'muted small' }, `Booked ${c.booked} · measured ${c.measured}: room counts the larger.`),
    c.pc ? h('div', { class: 'muted small' }, `Whole PC, busiest this last minute: ${c.pc.used} of ${c.pc.threads} threads; new jobs start only under ${c.pc.most}.`) : null,
    diskLine(c, redraw, mine),
    ciUsePart(c, redraw),
    ...c.running.map((r) => {
      const scheme = names.get(r.scheme);
      return hueRow(
        { hue: r.starting ? 'waiting' : 'running', lead: r.starting ? 'starting' : forSpan(r.since), meta: `${r.size} threads` },
        ...(scheme ? [schemeTag(scheme), ' ', r.name] : [h('span', { class: 'muted' }, "another scheme's job")]),
        h('span', { class: 'muted' }, r.pool ? ' · one-job runner' : ' · standing runner', ` · ${measuredWords(r.measured)}`),
      );
    }),
  );
}

/** The card's first word: whether anything on this PC is blocking work, and what (the server's `blocks`). @param {MachineRow} m */
function blockLine(m) {
  const stuck = SHARED_ROLES.flatMap((k) => roleOf(m, k) ?? []).filter((r) => blocking(m, r));
  if (stuck.length) return h('div', { class: 'mcard-blocks small' }, toneChip('danger', 'Blocking work'), ` ${stuck.map((r) => r.name).join(', ')}: work is queued and this PC can't run it yet.`);
  // Its owner's own turns queue nowhere the server's `blocks` sees: they run elsewhere, so the worker's state says it (#2924).
  const st = m.worker?.on && m.worker.here ? workerState(m) : null;
  if (st?.stopped) return h('div', { class: 'mcard-blocks small' }, toneChip(st.tone, 'Minion turns stopped'), ` ${st.word}: no new turn starts here.`);
  return h('div', { class: 'mcard-blocks muted small' }, 'Nothing here is blocking work.');
}

/**
 * One computer's card.
 * @param {MachineRow} m
 * @param {{ live: Live | null, redraw: Redraw, tools?: () => Node | null, head?: Node | null, details?: () => Node, host?: string, update?: (() => void) | null }} ctx host: the PC a VM runs on; update: opens Update this PC
 */
export function machineCard(m, { live, redraw, tools, head = null, details, host = '', update = null }) {
  const o = openFor(m.id);
  const pc = pcOf(m, live);
  const gone = away(m);
  const roles = SHARED_ROLES.map((k) => roleOf(m, k)).filter((r) => !!r);
  // A role switched off while others share: say so, with the way back (the mock's "a role off" scene).
  const offs = roles.filter((r) => !r.on && !cannot(m, r));
  const turns = roleOf(m, 'turns');
  // Its computer, notes, token and Remove, closed until asked for; it stays as the person left it over a redraw.
  const more = h('details', { class: 'mcard-details', open: !!view?.machineOpen?.has(m.id) }, h('summary', { class: 'small' }, 'Details: its computer, notes, token, remove'));
  if (more.open && details) more.append(details());
  more.addEventListener('toggle', () => {
    if (more.open && view) (view.machineOpen ??= new Set()).add(m.id);
    else view?.machineOpen?.delete(m.id);
    if (more.open && more.childElementCount === 1 && details) more.append(details());
  });
  return h(
    'div',
    { class: `mcard${gone ? ' away' : ''}`, 'data-name': m.name, 'data-id': String(m.id) },
    h('div', { class: 'mcard-head' }, h('span', { class: `dot ${gone ? 'asleep' : m.status}` }), h('h4', {}, m.name), h('span', { class: 'muted small' }, statusLine(m, pc)), h('span', { class: 'spacer' }), chips(m, pc), head),
    blockLine(m),
    signInLine(m),
    copiesPart(m, redraw, isMine(m) || !!account?.admin),
    h('div', { class: 'mcard-tiles' }, meTile(m, live, redraw), usTile(m, redraw)),
    // Its worker once it's here, and Minion turns' Set up steps (an administrator paste among them) until they pass.
    o.me && turns?.on ? h('div', { class: 'mcard-me-more' }, m.worker ? workerSection(m, redraw, { bare: true }) : null, !m.worker?.here || lastRun(turns)?.ok !== true ? setupPart(m, turns, redraw) : null, m.worker ? capsLine(m, turns, redraw) : null, m.worker ? orderLine(m, redraw) : null) : null,
    o.choose ? chooseRows(m, redraw, tools) : null,
    !o.choose && !gone && roles.some((r) => r.on) && offs.length ? h('div', { class: 'muted small' }, `${offs.map((r) => r.name).join(', ')} ${offs.length === 1 ? 'is' : 'are'} off. `, h('button', { type: 'button', class: 'link small', onclick: () => ((o.choose = true), redraw()) }, 'Change')) : null,
    splitBar(m, pc),
    ciPart(live?.ci?.find((x) => x.id === m.id) ?? null, redraw, isMine(m)),
    mannersPart(m, live?.ci?.find((x) => x.id === m.id) ?? null, redraw, host),
    testBoxPart(m, redraw, { mine: isMine(m), update }),
    meterPart(m.meter),
    details ? more : null,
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
 * Others' computers lent to the viewer's schemes, as one read-only line with their owners; hover says what, and for which.
 * @param {MachineRow[]} machines
 * @param {Live | null} [live]
 */
export function lentLine(machines, live = null) {
  const names = new Map((view?.projects ?? []).map((p) => [p.id, p.name]));
  // The server's narrow view (a member's own rows hold no one else's computers); the rows themselves before it has answered.
  /** @type {LentMachine[]} */
  const lent = (live?.lent ?? machines.filter((m) => !isMine(m)).map((m) => ({ id: m.id, name: m.name, owner: ownerName(m, live), roles: (m.roles ?? []).filter((r) => r.on).map((r) => ({ name: r.name, projects: r.projects })) })))
    .map((m) => ({ ...m, roles: m.roles.map((r) => ({ ...r, projects: r.projects.filter((id) => names.has(id)) })).filter((r) => r.projects.length) }))
    .filter((m) => m.roles.length);
  if (!lent.length) return null;
  return h(
    'p',
    { class: 'muted small mcard-lent' },
    'Lent to your schemes by others: ',
    ...lent.flatMap((m, i) => [
      i ? ', ' : '',
      h(
        'span',
        {
          class: 'mcard-lent-one',
          tabindex: '0',
          title: m.roles
            .map(
              (r) =>
                `${r.name}, for ${r.projects
                  .map((id) => names.get(id))
                  .filter(Boolean)
                  .join(', ')}`,
            )
            .join('; '),
        },
        h('b', {}, m.name),
        ` (${m.owner})`,
      ),
    ]),
  );
}
