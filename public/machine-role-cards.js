// A machine's roles' parts on the Machines page (Build 7 M3, specs/machine-connections.md sections 4 and 7; laid out by
// machine-card.js since Build 10 H3's take B): why a role can't run, how it stands, the schemes it is lent to as chips, its
// caps and fill order; and Pause all. Switching a role on lends it to every scheme its owner is
// in (the server's doing, "Every scheme you're in"); off drains. Only its owner or an admin changes anything, and caps
// on a person's own machine only its owner. Every click shows at once, with its request behind (ui/optimistic.js).
import { account, api, h, icon, view } from './base.js';
import { WORKER_CAPS, WORKER_LIMITS, workerSize } from './machine-setup.js';
import { removing } from './machine-remove.js';
import { heldCaps, workerState } from './machine-worker-row.js';
import { schemeHue, toneChip } from './look.js';
import { rowNow } from './machine-rows.js';
import { adminCommand, lastRun, schemeTroubles } from './role-setup.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @import { MachineRole, MachineRoleCaps, MachineRoleKey, MachineRow } from './types.js' */
/** @import { Trouble } from './role-setup.js' */
/** @typedef {() => void} Redraw */

// Each role's limits (spec section 7), a line each: its name, its unit, and what an empty one means. CI's threads are the
// owner's limit: the most its jobs there may take (the runner pool's room).
/** @type {Record<string, [keyof MachineRoleCaps, string, string, string][]>} */
const CAPS = {
  turns: [
    ['workers', 'Minions at once', '', 'Its own'],
    ['threads', 'CPU threads', '', 'Its own'],
    ['memory_gb', 'Memory', 'GB', 'Its own'],
    ['disk_gb', 'Disk for my minions', 'GB', 'Its own'],
  ],
  // Disk: everything Citadel keeps on the PC (friends' PCs F3); left empty, src/runner-pool.ts DISK's default, sized from what its pools and worker need (#2528).
  // Kept free (#2544): threads CI never plans into, both of its lines lower by that many; a test-box VM has none (#2362).
  ci: [
    ['threads', 'CPU threads for CI', '', 'All'],
    ['disk_gb', 'Disk for everything Citadel keeps', 'GB', 'Automatic'],
    ['keep_threads', 'Threads kept free for me', '', 'None'],
  ],
  // The most CPU threads a build there may take (H2 sizes each build job to fit under it).
  builds: [['threads', 'CPU threads for a build', '', 'All']],
};
/** Bounds of each limit on the page; workers may be 0 (none at once). */
/** @type {Record<string, number[]>} */
const LIMITS = { ...WORKER_LIMITS, workers: [0, WORKER_LIMITS.workers[1]], keep_threads: [0, WORKER_LIMITS.threads[1]] };

/** Its owner, or an admin (access.ts managesMachine). @param {MachineRow} m */
export const managesRoles = (m) => !!account?.admin || (m.owner_id !== null && m.owner_id === account?.id);
/** Caps are its owner's alone (spec section 7; every machine has one, #2184). @param {MachineRow} m */
const setsCaps = (m) => m.owner_id === account?.id;
/** @param {MachineRow} m @param {MachineRoleKey} role */
export const roleOf = (m, role) => rowNow(m).roles?.find((r) => r.role === role);
/** @param {number} id */
const schemeName = (id) => (view?.projects ?? []).find((p) => p.id === id)?.name ?? `scheme ${id}`;
// A run-gpu task (a test box's), or GPU jobs on in its agent's jobs block (what Set up turns on, Build 7 M4).
/** @param {MachineRow} m */
const hasGpu = (m) => !!m.jobs?.gpu || (m.workspaces ?? []).some((w) => w.tasks?.some((t) => t.name === 'run-gpu'));

/** A run-gpu task (a test box's): its Set up goes through gpu.ps1 (#2580), so pressing Set up again is the fix. @param {MachineRow} m */
const gpuBox = (m) => (m.workspaces ?? []).some((w) => w.tasks?.some((t) => t.name === 'run-gpu'));
/** Its last Set up failed, as the server's gate reads it (machine-roles.ts setupFailed): a run a restart cut short doesn't count, unless it followed one that failed. @param {MachineRole} r */
export const failedRun = (r) => {
  const run = lastRun(r);
  return !!run?.done && !run.ok && (!run.interrupted || !!run.failed_before);
};
/** Tools that lend nothing, for want of a tick or a scheme: a test of them can only fail, so a failed one says nothing. An agent from before ticks (no `lend`) picks its own. @param {MachineRow} m @param {MachineRole} r */
export const lendsNothing = (m, r) => r.role === 'tools' && (!r.projects.length || (!!m.lend && !m.lend.server && !m.lend.workspaces?.length));
/** CI is on and was set up, and its runner agent, a program of its own, isn't connected while the PC is (machines.ts ciDown). @param {MachineRow} m @param {MachineRole} r */
export const ciGone = (m, r) => r.role === 'ci' && r.on && m.online && !m.runners && !m.runner_agents?.length && !!(/** @type {{ runner_agent?: boolean } | null | undefined} */ (r.setup)?.runner_agent);

/** The one limit being changed, and what is typed there, over redraws. @type {{ id: string, typed: string | null } | null} */
let editing = null;
/** @param {MachineRow} m @param {string} role @param {string} key */
const capId = (m, role, key) => `role-cap-${m.id}-${role}-${key}`;
/** Open one limit's box, as a click on its number does. @param {MachineRow} m @param {string} role @param {string} key */
export function editCap(m, role, key) {
  editing = { id: capId(m, role, key), typed: null };
}

/**
 * Change one role at once; the request goes behind, and a failure puts it back with a toast and Retry.
 * @param {MachineRow} m
 * @param {MachineRoleKey} role
 * @param {Record<string, unknown>} fields
 * @param {string} label
 * @param {Redraw} redraw
 * @param {Record<string, unknown>} [shown]
 */
export function changeRole(m, role, fields, label, redraw, shown = fields) {
  const was = Object.fromEntries(Object.keys(shown).map((k) => [k, structuredClone(/** @type {Record<string, unknown> | undefined} */ (roleOf(m, role))?.[k])]));
  /** @param {Record<string, unknown>} vals */
  const set = (vals) => {
    const r = roleOf(m, role);
    if (r) Object.assign(r, vals);
    redraw();
  };
  // Each sends the whole value it sets, so the newest wins; a failure rolls back only when nothing came after it.
  return optimistic({
    key: `machine-role:${m.id}:${role}`,
    sets: `machine-role:${m.id}:${role}:${Object.keys(fields).join(',')}`,
    apply: () => set(shown),
    send: () => api(`api/machines/${m.id}/roles`, { method: 'PATCH', body: { role, ...fields } }),
    undo: () => set(was),
    label,
  });
}

/** Why a role can't be used on this PC, when it can't (shown greyed while off); null when it can. @param {MachineRow} m @param {MachineRole} r */
export function cannot(m, r) {
  if (r.on) return null;
  if (removing(m)) return 'It is being removed: nothing new starts there.';
  // What the PC is (its agent's report), as the server judges it (src/machine-roles.ts roleCannot).
  const why = m.cannot?.[/** @type {MachineRoleKey} */ (r.role)];
  if (why) return why;
  if (r.role === 'ci' && m.report?.os === 'macos') return 'CI runners need Windows or Linux.';
  if (r.role === 'screen' && m.worker?.host && !m.worker.wsl) return 'Windows only, and this computer runs Linux.';
  if (r.role === 'turns' && !(m.owner_id === account?.id)) return 'Only its owner can switch Minion turns on.';
  if (r.role === 'gpu' && m.report && !m.report.gpu && !hasGpu(m)) return 'That PC reported no GPU.';
  if (r.role === 'builds' && m.report?.os === 'macos') return 'Builds need Linux, or Windows with WSL.';
  return null;
}

/** Whether this role's state is stopping queued work (the server's `blocks`): only then does a failure read red. @param {MachineRow} m @param {MachineRole} r */
export const blocking = (m, r) => !!rowNow(m).blocks?.includes(/** @type {MachineRoleKey} */ (r.role));
/** A role switched on that nothing has asked for, or whose setup failed with nothing queued: grey, or amber saying it blocks nothing. @param {MachineRow} m @param {MachineRole} r */
const unset = (m, r) => {
  if (ciGone(m, r)) return { text: 'not connected', tone: 'warn' };
  if (failedRun(r)) return blocking(m, r) ? { text: 'set up failed', tone: 'danger' } : { text: 'set up failed · blocks nothing', tone: 'warn' };
  return blocking(m, r) ? { text: 'not set up yet', tone: 'danger' } : { text: 'not needed yet', tone: 'neutral' };
};

/** Its Windows runner agent found no MSVC (Visual Studio Build Tools' C++ tools), so Rust schemes' Windows builds skip it (#2390). @param {MachineRow} m */
export const noMsvc = (m) => !!m.runner_agents?.some((a) => a.os === 'windows' && a.msvc === false);
/** Its Windows runner agent's CI tools install (#2529, #2576) when it has the C++ Build Tools in it, or null. @param {MachineRow} m */
const msvcInstall = (m) => {
  const i = rowNow(m).runner_agents?.find((a) => a.os === 'windows')?.tools_install;
  return i?.tools.includes('msvc') ? i : null;
};
/** @param {MachineRow} m */
const installing = (m) => ['asked', 'running'].includes(msvcInstall(m)?.state ?? '');
// What the offer says it puts on the PC, measured on the Windows test box (#2529).
const MSVC_SIZE = 'about 2 GB to download, 7 GB on disk, 10 to 30 minutes';

/** The CI note while MSVC is missing: the offer, the install's progress, or why it failed (#2529). @param {MachineRow} m */
function msvcNote(m) {
  const i = msvcInstall(m);
  if (i?.state === 'asked') return 'Asking the PC to install the C++ Build Tools…';
  if (i?.state === 'running') {
    const min = Math.max(0, Math.floor((Date.now() - i.since) / 60_000));
    return `Installing the C++ Build Tools: ${min} min so far, usually 10 to 30. Nobody needs to be at the PC; Rust schemes' Windows builds come here once it's done.`;
  }
  if (i?.state === 'failed') return `The C++ Build Tools install didn't finish: ${i.why ?? 'no reason given'}. Rust schemes' Windows builds run on other PCs until it does.`;
  if (i?.state === 'done' && i.why) return `The C++ Build Tools installed; ${i.why}.`;
  const how = managesRoles(m) ? 'Install C++ Build Tools adds' : 'Its owner can add';
  return `No MSVC here, so Rust schemes' Windows builds run on other PCs. ${how} Visual Studio Build Tools (C++) and the Windows SDK: ${MSVC_SIZE}. The runner agent installs them itself; nobody needs to be at the PC.`;
}

/**
 * The one click that installs them (#2529): shows Asking at once, the request behind; a refusal puts the button back with a toast and Retry.
 * Null for anyone but its owner or an admin, and while an install runs. @param {MachineRow} m @param {Redraw} redraw
 */
export function msvcButton(m, redraw) {
  if (!managesRoles(m) || !noMsvc(m) || installing(m)) return null;
  const agent = () => rowNow(m).runner_agents?.find((a) => a.os === 'windows');
  const failed = msvcInstall(m)?.state === 'failed';
  return [
    ' ',
    h(
      'button',
      {
        type: 'button',
        class: 'secondary small',
        title: `Install Visual Studio Build Tools (C++) and the Windows SDK on ${m.name}: ${MSVC_SIZE}`,
        onclick: () => {
          const was = agent()?.tools_install ?? null;
          optimistic({
            key: `msvc-install:${m.id}`,
            apply: () => {
              const a = agent();
              if (a) a.tools_install = { state: 'asked', since: Date.now(), tools: ['msvc'] };
              redraw();
            },
            send: () => api(`api/machines/${m.id}/msvc-install`, { method: 'POST' }),
            undo: () => {
              const a = agent();
              if (a) a.tools_install = was;
              redraw();
            },
            label: `install the C++ Build Tools on ${m.name}`,
          });
        },
      },
      failed ? 'Try the install again' : 'Install C++ Build Tools',
    ),
  ];
}

/** The schemes GitHub refused (schemeTroubles), while CI can run there: with its runner agent off, that is the news. @param {MachineRow} m @param {MachineRole} r */
export const refusedSchemes = (m, r) => (m.runner_agents?.length || (m.runners && m.online) ? schemeTroubles(r) : []);

/** Text with its web addresses and owner/repo names as links. @param {string} text */
const linked = (text) => text.split(/(https:\/\/[^\s)]*[^\s).,]|[\w-]+\/[\w.-]*[\w-])/).map((part, i) => (i % 2 ? h('a', { href: part.startsWith('https://') ? part : `https://github.com/${part}`, target: '_blank', rel: 'noopener' }, part) : part));

/** What GitHub refused, then who can fix it on a line of its own. @param {Trouble[]} troubles */
export const refusedNotice = (troubles) =>
  h(
    'div',
    { class: 'cui-notice refused', 'data-tone': 'warn' },
    troubles.map((t) => [h('p', {}, `${t.lead} `, linked(t.why)), t.fix ? h('p', {}, h('b', {}, 'Fix: '), t.fix) : null]),
  );

/** The refused schemes in the opened CI part. @param {MachineRow} m @param {MachineRole} r */
export function refusedPart(m, r) {
  const troubles = r.on ? refusedSchemes(m, r) : [];
  return troubles.length ? [refusedNotice(troubles), h('p', { class: 'muted small' }, 'Other schemes’ CI runs here as usual. Citadel checks again each hour; Test checks now.')] : null;
}

/** How a role stands, in a few words, and the tone of its chip. @param {MachineRow} m @param {MachineRole} r */
export function standing(m, r) {
  if (!r.on) return { text: m.paused?.includes(r.role) ? 'paused' : 'off', tone: 'neutral' };
  if (r.role === 'turns') {
    if (!m.worker) return unset(m, r);
    const st = workerState(m);
    return { text: st.word, tone: st.tone };
  }
  if (/** @type {MachineRoleKey} */ (r.role) !== 'turns' && !m.online && r.role !== 'ci') return { text: 'offline', tone: 'neutral' };
  // The server's gate refuses a role's work after a failed Set up, whichever role (machine-roles.ts setupFailed), so none reads ready over one (#2596). CI's gate is per scheme: left to its own section.
  if (['tools', 'screen'].includes(r.role) && failedRun(r) && !lendsNothing(m, r)) return unset(m, r);
  if (r.role === 'tools') {
    const lend = m.lend;
    const parts = [lend?.server, lend?.workspaces?.length ? `${lend.workspaces.length} folder${lend.workspaces.length === 1 ? '' : 's'}` : ''].filter(Boolean);
    return parts.length ? { text: `✓ ${parts.join(', ')}`, tone: 'ok' } : { text: 'nothing lent yet', tone: 'neutral' };
  }
  if (r.role === 'screen') return m.screen ? { text: `✓ screen ${m.screen.holder ? 'busy' : 'free'}`, tone: 'ok' } : unset(m, r);
  if (r.role === 'ci') {
    // Only a connected runner agent says it (#2390).
    if (noMsvc(m)) return installing(m) ? { text: 'installing C++ Build Tools', tone: 'info' } : { text: 'connected · no MSVC', tone: 'warn' };
    const refused = refusedSchemes(m, r).length;
    if (refused) return { text: `${refused} scheme${refused === 1 ? ' needs' : 's need'} access`, tone: 'warn' };
    if (m.runners) return m.online ? { text: '✓ runner host connected', tone: 'ok' } : { text: 'offline', tone: 'neutral' };
    // One PC's row (Build 7 M2b): its runner agent joins it, so CI stands by that agent, whatever the PC's own agent does.
    const n = m.runner_agents?.length ?? 0;
    if (n) return { text: `✓ runner agent${n > 1 ? 's' : ''} connected`, tone: 'ok' };
    return unset(m, r);
  }
  if (r.role === 'gpu' && hasGpu(m) && !failedRun(r)) return { text: '✓ GPU jobs ready', tone: 'ok' };
  if (r.role === 'builds' && lastRun(r)?.ok) return { text: '✓ builds ready', tone: 'ok' };
  // After a Set up that failed, the header says so too, not "not set up yet" over the section's red chip.
  return unset(m, r);
}

/** Why a role's chip is grey or amber, and its one next step; null when there is nothing to say. @param {MachineRow} m @param {MachineRole} r */
export function roleNote(m, r) {
  if (!r.on || standing(m, r).tone === 'ok') return null;
  if (r.role === 'ci' && noMsvc(m)) return msvcNote(m);
  if (refusedSchemes(m, r).length) return null; // refusedPart says it
  const run = lastRun(r);
  const n = r.projects.length;
  if (ciGone(m, r)) return 'No CI job starts here until its runner agent is back. Restart that computer. If the agent doesn’t come back, set CI up again below.';
  if (failedRun(r) && !blocking(m, r) && !lendsNothing(m, r)) {
    const fix = adminCommand(run?.admin) ? 'run the administrator command below and follow the line under it' : r.role === 'gpu' && !gpuBox(m) ? 'run the Linux connect command in WSL' : 'press Set up again';
    return `Setup failed; nothing is waiting for it. Fix: ${fix}.`;
  }
  if (r.role === 'tools' && !blocking(m, r) && !(m.lend?.server || m.lend?.workspaces?.length)) return 'Tick a server or folder to lend.';
  if (!run?.done && !blocking(m, r) && r.role !== 'tools') return `On for ${n} scheme${n === 1 ? '' : 's'}. Nothing has asked yet; set it up when you want it.`;
  return null;
}

/** The schemes a role is lent to, as chips that switch: every scheme the viewer sees, and any already on its list. @param {MachineRow} m @param {MachineRole} r @param {Redraw} redraw */
export function schemeChips(m, r, redraw) {
  const can = managesRoles(m);
  const ids = [...new Set([...(view?.projects ?? []).map((p) => p.id), ...r.projects])];
  const bare = noFolderIds(m, r);
  const chips = ids.map((id) => {
    const on = r.projects.includes(id);
    const none = bare.includes(id) ? ` · no folder of its own there yet` : '';
    return h(
      'button',
      {
        type: 'button',
        class: `chip${on ? ' on' : ''}${none ? ' no-folder' : ''}`,
        'data-cat': schemeHue(schemeName(id)),
        'aria-pressed': String(on),
        disabled: !can,
        title: (can ? (on ? `Take ${r.name} on ${m.name} from ${schemeName(id)}: nothing new starts there for it` : `Lend ${r.name} on ${m.name} to ${schemeName(id)}`) : 'Only its owner or an admin changes this') + none,
        onclick: () => {
          const list = roleOf(m, r.role)?.projects ?? r.projects;
          const projects = list.includes(id) ? list.filter((/** @type {number} */ x) => x !== id) : [...list, id];
          changeRole(m, r.role, { projects }, `change which schemes get ${r.name} on ${m.name}`, redraw);
        },
      },
      schemeName(id),
    );
  });
  const list = h('div', { class: 'chips role-schemes', role: 'group', 'aria-label': `Schemes that get ${r.name} on ${m.name}` }, chips.length ? chips : h('span', { class: 'muted small' }, 'No schemes to lend it to.'));
  if (!r.on) return list;
  // #2387: every scheme its owner is in follows new ones; anything less stays as picked.
  const follows = r.caps.every_scheme ? "Every scheme its owner sees, and each new one as it's made." : 'Only these: a new scheme is not added. Tick every scheme to have new ones added.';
  return h('div', {}, list, h('p', { class: 'muted small role-follows' }, follows), noFolderLine(m, r));
}

/**
 * The schemes a Windows screen role is lent to with no folder of theirs on the PC (#2599; Cara, 2026-12-01, "When first
 * needed"): nothing is cloned until a minion asks, then its owner gets a card. Null with none, or while offline.
 * @param {MachineRow} m @param {MachineRole} r
 */
export function noFolderLine(m, r) {
  const ids = noFolderIds(m, r);
  if (!ids.length) return null;
  const who = m.owner_id === account?.id ? 'you get' : 'its owner gets';
  return h('div', { class: 'small role-no-folder' }, h('p', {}, toneChip('warn', `no folder yet · ${ids.length}`), ' ', 'the dashed schemes above have no folder of their own here.'), h('p', { class: 'muted' }, `Nothing is cloned until a minion needs one: then ${who} a card that clones the repo here in one click.`));
}

/** Of a screen role's schemes, those with no folder on the PC (none while offline). @param {MachineRow} m @param {MachineRole} r @returns {number[]} */
const noFolderIds = (m, r) => (r.role === 'screen' ? (m.no_folder ?? []).filter((id) => r.projects.includes(id)) : []);

/** What a limit is set to on the page, or null. @param {MachineRow} m @param {MachineRoleKey} role @param {keyof MachineRoleCaps} key @returns {number | null} */
const capOf = (m, role, key) => /** @type {number | null | undefined} */ (roleOf(m, role)?.caps[key]) ?? null;

/** Save one limit (null clears it) at once, the role's others left as they are, with an Undo. @param {MachineRow} m @param {MachineRoleKey} role @param {keyof MachineRoleCaps} key @param {number | null} to @param {Redraw} redraw */
export function setCap(m, role, key, to, redraw) {
  const was = capOf(m, role, key);
  if (was === to) return redraw();
  const [, , unit, blank] = /** @type {[string, string, string, string]} */ (CAPS[role].find(([k]) => k === key));
  const words = (/** @type {number | null} */ n) => (n == null ? blank.toLowerCase() : `${n}${unit ? ` ${unit}` : ''}`);
  /** @param {number | null} from @param {number | null} n */
  const save = (from, n) => {
    /** @param {number | null} v */
    const set = (v) => {
      const t = roleOf(m, role);
      if (t) t.caps = Object.fromEntries(Object.entries({ ...t.caps, [key]: v }).filter(([, x]) => x !== null));
      redraw();
    };
    return optimistic({
      key: `machine-role:${m.id}:${role}`,
      sets: `machine-role:${m.id}:${role}:caps:${key}`,
      apply: () => set(n),
      send: () => api(`api/machines/${m.id}/roles`, { method: 'PATCH', body: { role, caps: { [key]: n } } }),
      undo: () => set(from),
      label: `set ${capLabel(m, role, key)} on ${m.name}`,
    });
  };
  save(was, to);
  toast(`${capLabel(m, role, key)} on ${m.name}: ${words(to)}`, { undo: { run: async () => void (await save(to, was)), live: () => capOf(m, role, key) === to } });
}

/** @param {MachineRow} m @param {string} role @param {string} key */
function capLabel(m, role, key) {
  const label = /** @type {[string, string, string, string]} */ (CAPS[role].find(([k]) => k === key))[1];
  return setsCaps(m) ? label : label.replace(' my ', ' its ').replace('for me', 'for its owner');
}

/** GB free on its drive: the runner pool's measure, else its agent's. @param {MachineRow} m @param {number | null | undefined} [pool] */
export const freeOf = (m, pool) => pool ?? m.report?.disk_free_gb ?? null;

/**
 * The most a limit may be there: the PC's threads or memory, or what its drive has room for; never under what is set.
 * @param {MachineRow} m @param {string} role @param {string} key @param {number | null} now @param {{ free?: number | null, used?: number | null }} disk
 */
export function capMax(m, role, key, now, { free = null, used = null } = {}) {
  const pc = role === 'turns' ? (m.worker?.pc ?? m.report) : (m.report ?? m.worker?.pc);
  const has = key === 'disk_gb' ? (free == null ? null : free + (used ?? 0)) : key === 'memory_gb' ? pc?.memory_gb : key === 'workers' ? null : pc?.threads;
  const [min, most] = LIMITS[key];
  return Math.min(most, Math.max(min, now ?? 0, has == null ? most : Math.floor(has)));
}

/** Up to the next 10 GB. @param {number} n */
const tens = (n) => Math.ceil(n / 10) * 10;
/** What a full disk's button raises it to: half as much again, as far as the drive has room; null when it has none. @param {number} cap @param {number | null} used @param {number} max */
export function raiseTo(cap, used, max) {
  const to = Math.min(tens(Math.max(cap, used ?? 0) * 1.5), max);
  return to > Math.max(cap, used ?? 0) ? to : null;
}

/** The numbers a limit's box offers. @param {string} key @param {number | null} now @param {number | null} used @param {number} max @param {number | undefined} pc */
function presets(key, now, used, max, pc) {
  const base = Math.max(now ?? 0, used ?? 0);
  const list = key === 'workers' ? [1, 2, 4, 6, 8] : key === 'keep_threads' ? [2, 4, 8] : key === 'disk_gb' ? (base ? [1.25, 1.5, 2].map((x) => tens(base * x)) : [100, 200, 300]) : pc ? [0.25, 0.5, 0.75, 1].map((x) => Math.round(pc * x)) : [];
  return [...new Set(list)].filter((n) => n >= LIMITS[key][0] && n <= max && n !== now);
}

/**
 * A role's limits, a line each: its number is the button that changes it, and what is typed there saves (#2939).
 * `disk` is what the drive has free and Citadel or its minions use; `under` goes beneath the disk line (what fills it).
 * @param {MachineRow} m @param {MachineRole} r @param {Redraw} redraw
 * @param {{ free?: number | null, used?: number | null, under?: Node | null, auto?: number | null }} [disk]
 */
export function limitLines(m, r, redraw, disk = {}) {
  // A test-box VM never steps back for its owner (#2362): threads kept free are the PC's.
  return CAPS[r.role].filter(([k]) => k !== 'keep_threads' || m.vm_of == null).map((cap) => limitLine(m, r, cap, redraw, cap[0] === 'disk_gb' ? disk : {}));
}

/** @param {MachineRow} m @param {MachineRole} r @param {[keyof MachineRoleCaps, string, string, string]} cap @param {Redraw} redraw @param {{ free?: number | null, used?: number | null, under?: Node | null, auto?: number | null }} disk */
function limitLine(m, r, [key, , unit, blank], redraw, disk) {
  const role = /** @type {MachineRoleKey} */ (r.role);
  const id = capId(m, role, key);
  const label = capLabel(m, role, key);
  const page = capOf(m, role, key);
  const own = role === 'turns' ? (m.worker?.caps?.[/** @type {'workers'} */ (key)] ?? null) : (disk.auto ?? null);
  const held = role === 'turns' ? (heldCaps(m)?.[/** @type {'workers'} */ (key)] ?? null) : null;
  const now = page ?? own ?? held;
  const with_ = (/** @type {number} */ n) => `${n}${unit ? ` ${unit}` : ''}`;
  const words = now != null && (page != null || role === 'turns') ? with_(now) : now != null ? `${blank}, ${with_(now)}` : role === 'turns' ? 'Not set up yet' : blank;
  const pc = role === 'turns' ? (m.worker?.pc ?? m.report) : (m.report ?? m.worker?.pc);
  const of = key === 'threads' ? pc?.threads : key === 'memory_gb' ? pc?.memory_gb : null;
  const open = editing?.id === id && setsCaps(m);
  const value = setsCaps(m)
    ? h('button', { type: 'button', id: `${id}-value`, class: 'limit-value', 'aria-expanded': String(open), 'aria-label': `${label}: ${words}. Change it`, onclick: () => ((editing = open ? null : { id, typed: null }), redraw(), document.getElementById(id)?.focus()) }, open ? 'Close' : [words, ' ', icon('pencil')])
    : h('span', { class: 'limit-value' }, words);
  // The PC takes a new number on its next check; threads and memory above its own take its root helper (#2085).
  const late = page != null && m.worker?.held && held != null && held !== page;
  const note = late ? h('p', { class: 'small limit-note' }, `Still ${with_(held)} there: it takes ${with_(page)} within a minute or so.${key === 'threads' || key === 'memory_gb' ? " If it doesn't, run its install command again (This computer)." : ''}`) : null;
  return h('div', { class: 'limit', 'data-cap': key }, h('div', { class: 'limit-line' }, h('span', { class: 'limit-name' }, label), h('span', { class: 'limit-side' }, value, of ? h('span', { class: 'muted small' }, `of ${with_(of)}`) : null)), disk.under ?? null, note, open ? limitBox() : null);

  function limitBox() {
    const [min] = LIMITS[key];
    const max = capMax(m, role, key, now, disk);
    const save = (/** @type {number | null} */ n) => {
      editing = null;
      setCap(m, role, key, n, redraw);
      document.getElementById(`${id}-value`)?.focus();
    };
    const wrong = h('p', { class: 'small limit-wrong', role: 'alert', id: `${id}-wrong` });
    const input = /** @type {HTMLInputElement} */ (h('input', { type: 'text', inputmode: 'numeric', id, value: editing?.typed ?? (page != null ? String(page) : ''), placeholder: now != null ? String(now) : '', 'aria-label': `${label}${unit ? ` (${unit})` : ''}`, 'aria-describedby': `${id}-wrong` }));
    const parse = () => (/^\d+$/.test(input.value.trim()) ? Number(input.value.trim()) : NaN);
    const check = () => {
      const bad = !(parse() >= min && parse() <= max);
      input.setAttribute('aria-invalid', String(bad));
      return !bad;
    };
    input.oninput = () => {
      if (editing) editing.typed = input.value;
      wrong.textContent = '';
      check();
    };
    const go = () => {
      if (check()) return save(parse());
      wrong.textContent = `A whole number from ${min} to ${max}${unit ? ` ${unit}` : ''}.`;
      input.focus();
    };
    input.onkeydown = (e) => {
      // Saving puts the focus on the value's button, which this same press would click and open the box again.
      if (e.key === 'Enter') e.preventDefault(), go();
      if (e.key === 'Escape') (editing = null), redraw(), document.getElementById(`${id}-value`)?.focus();
    };
    const empty = role === 'turns' ? (own != null ? `${blank}, ${with_(own)}` : null) : blank;
    return h(
      'div',
      { class: 'limit-edit' },
      h(
        'div',
        { class: 'limit-picks' },
        presets(key, now, disk.used ?? null, max, pc?.[key === 'memory_gb' ? 'memory_gb' : 'threads']).map((n) => h('button', { type: 'button', class: 'secondary small', onclick: () => save(n) }, with_(n))),
        page != null && empty ? h('button', { type: 'button', class: 'secondary small', onclick: () => save(null) }, empty) : null,
        h('span', { class: 'limit-type' }, input, unit ? h('span', { class: 'muted' }, unit) : null, h('button', { type: 'button', class: 'small', onclick: go }, 'Save')),
      ),
      wrong,
      h('p', { class: 'muted small' }, `${min} to ${max}${unit ? ` ${unit}` : ''}. Saves here; nothing to run on the PC.`),
    );
  }
}

/**
 * Its owner's order among their computers (Build 7 M6; Josh, 2026-11-25: "put work on machine 1 before using machine 2"):
 * turns fill 1 before 2. Only its owner sets it, and only once they have two; shown read-only to others once set.
 * @param {MachineRow} m
 * @param {Redraw} redraw
 */
export function orderLine(m, redraw) {
  const c = rowNow(m);
  const theirs = /** @type {MachineRow[]} */ (view?.machines ?? []).filter((x) => x.owner_id === m.owner_id && !x.runners).length;
  if (c.priority == null && theirs < 2) return null;
  const words = c.priority === 1 ? "First among its owner's computers" : `Order ${c.priority} among its owner's computers`;
  if (m.owner_id !== account?.id) return c.priority == null ? null : h('div', { class: 'small muted role-caps' }, words);
  const most = Math.max(theirs, c.priority ?? 0);
  const pick = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': `Order of ${m.name} among your computers`,
        id: `machine-order-${m.id}`,
        onchange: () => {
          const was = rowNow(m).priority ?? null;
          const to = pick.value === '' ? null : Number(pick.value);
          const set = (/** @type {number | null} */ v) => ((rowNow(m).priority = v), redraw());
          optimistic({
            key: `machine-order:${m.id}`,
            sets: `machine-order:${m.id}`,
            apply: () => set(to),
            send: () => api(`api/machines/${m.id}`, { method: 'PATCH', body: { priority: to } }),
            undo: () => set(was),
            label: `set the order of ${m.name}`,
          });
        },
      },
      h('option', { value: '', selected: c.priority == null }, 'No order'),
      ...Array.from({ length: most }, (_, i) => h('option', { value: String(i + 1), selected: c.priority === i + 1 }, i === 0 ? '1, first' : String(i + 1))),
    )
  );
  return h('label', { class: 'small muted role-caps role-order', title: 'Minion turns go to your first computer until it is full, then the next' }, 'Fill order ', pick);
}

/**
 * "Use this PC's size" (#2250): a worker still on the old fixed starting caps (6 minions, 8 threads, 24 GB), with none set
 * on the page, gets its PC's own size offered as page caps, each at least the old one. One its owner set by hand is left alone. Null: no offer.
 * @param {MachineRow} m @returns {{ workers: number, threads: number, memory_gb: number } | null}
 */
export function sizeOffer(m) {
  const w = m.worker;
  const page = roleOf(m, 'turns')?.caps ?? {};
  if (!w?.here || !w.pc || !w.caps || !setsCaps(m)) return null;
  if (Object.entries(WORKER_CAPS).some(([k, v]) => w.caps?.[/** @type {keyof typeof WORKER_CAPS} */ (k)] !== v)) return null;
  if (page.workers != null || page.threads != null || page.memory_gb != null) return null;
  // Never lower: a cap its PC's size would cut stays at the old value.
  const pc = workerSize(w.pc);
  const size = { workers: Math.max(pc.workers, WORKER_CAPS.workers), threads: Math.max(pc.threads, WORKER_CAPS.threads), memory_gb: Math.max(pc.memory_gb, WORKER_CAPS.memory_gb) };
  return size.workers > WORKER_CAPS.workers || size.threads > WORKER_CAPS.threads || size.memory_gb > WORKER_CAPS.memory_gb ? size : null;
}

/** The offer's notice and its one button, which sets those page caps at once with the request behind. @param {MachineRow} m @param {Redraw} redraw */
export function sizeOfferPart(m, redraw) {
  const size = sizeOffer(m);
  if (!size) return null;
  const pc = /** @type {{ threads: number, memory_gb: number }} */ (m.worker?.pc);
  const use = () => {
    const was = structuredClone(roleOf(m, 'turns')?.caps ?? {});
    optimistic({
      key: `machine-role:${m.id}:turns`,
      sets: `machine-role:${m.id}:turns:caps`,
      apply: () => {
        const t = roleOf(m, 'turns');
        if (t) t.caps = { ...was, ...size };
        redraw();
      },
      send: () => api(`api/machines/${m.id}/roles`, { method: 'PATCH', body: { role: 'turns', caps: size } }),
      undo: () => {
        const t = roleOf(m, 'turns');
        if (t) t.caps = was;
        redraw();
      },
      label: `use ${m.name}'s size for its minions`,
    });
  };
  return h(
    'div',
    { class: 'cui-notice size-offer', 'data-tone': 'info' },
    h(
      'p',
      { class: 'small' },
      `On the old starting caps: ${WORKER_CAPS.workers} minions, ${WORKER_CAPS.threads} threads, ${WORKER_CAPS.memory_gb} GB. Sized to the ${pc.threads} threads and ${pc.memory_gb} GB its worker sees: ${size.workers} minions, ${size.threads} threads, ${size.memory_gb} GB, the rest kept for you and CI.`,
    ),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'secondary small', onclick: use }, "Use this PC's size")),
  );
}

/** @typedef {'hour' | 'morning' | 'resumed'} PauseFor how long a pause of the whole PC lasts (src/machine-pause.ts PC_PAUSES) */

/** A pause's words until the server's own arrive. @param {PauseFor} kind */
const pauseGuess = (kind) => ({ until: null, words: kind === 'hour' ? 'for an hour' : kind === 'morning' ? 'until 8 AM' : 'until resumed' });

/**
 * Pause everything a computer does (`kind`: for how long), or with null put back what the pause switched off. Shown at
 * once; a refusal puts it back with a toast and a retry. @param {MachineRow} m @param {PauseFor | null} kind @param {Redraw} redraw
 */
export function pausePc(m, kind, redraw) {
  const c = rowNow(m);
  const was = { paused: c.paused ?? null, until: c.paused_until ?? null, on: Object.fromEntries((c.roles ?? []).map((r) => [r.role, r.on])) };
  /** @param {MachineRoleKey[] | null} pausedTo @param {MachineRow['paused_until']} until @param {(r: MachineRole) => boolean} onOf */
  const set = (pausedTo, until, onOf) => {
    const now = rowNow(m);
    now.paused = pausedTo;
    now.paused_until = until;
    for (const r of now.roles ?? []) r.on = onOf(r);
    redraw();
  };
  const back = was.paused ?? [];
  const on = Object.entries(was.on)
    .filter(([, v]) => v)
    .map(([k]) => k);
  optimistic({
    key: `machine-pause:${m.id}`,
    sets: `machine-pause:${m.id}`,
    apply: () => (kind ? set([...back, .../** @type {MachineRoleKey[]} */ (on)], pauseGuess(kind), () => false) : set(null, null, (r) => r.on || back.includes(r.role))),
    send: () =>
      api(`api/machines/${m.id}/pause`, { method: 'POST', body: kind ? { pause: true, for: kind } : { pause: false } }).then((res) => {
        if (res?.errors?.length) toast(`Some of ${m.name}'s roles stayed off: ${res.errors.join('; ')}`, { tone: 'danger' });
      }),
    undo: () => set(was.paused, was.until, (r) => was.on[r.role] ?? r.on),
    label: kind ? `pause ${m.name}` : `resume ${m.name}`,
  });
}

/** Pause all, or Resume once paused: every role that's on goes off (draining), and one click puts them back. @param {MachineRow} m @param {Redraw} redraw */
export function pauseButton(m, redraw) {
  if (!managesRoles(m)) return null;
  const paused = !!m.paused?.length;
  if (!paused && !m.roles?.some((r) => r.on)) return null;
  return h(
    'button',
    {
      type: 'button',
      class: 'secondary small',
      title: paused ? `Switch ${/** @type {MachineRoleKey[]} */ (m.paused).map((r) => m.roles?.find((x) => x.role === r)?.name ?? r).join(', ')} back on` : 'Switch every role off: what runs finishes, nothing new starts. One click puts them back.',
      onclick: () => pausePc(m, paused ? null : 'resumed', redraw),
    },
    paused ? 'Resume' : 'Pause all',
  );
}
