// A machine's roles' parts on the Machines page (Build 7 M3, specs/machine-connections.md sections 4 and 7; laid out by
// machine-card.js since Build 10 H3's take B): why a role can't run, how it stands, the schemes it is lent to as chips, its
// caps and fill order; and Pause all. Switching a role on lends it to every scheme its owner is
// in (the server's doing, "Every scheme you're in"); off drains. Only its owner or an admin changes anything, and caps
// on a person's own machine only its owner. Every click shows at once, with its request behind (ui/optimistic.js).
import { account, api, h, view } from './base.js';
import { WORKER_CAPS, WORKER_LIMITS, workerSize } from './machine-setup.js';
import { removing } from './machine-remove.js';
import { heldCaps, workerState } from './machine-worker-row.js';
import { toneChip } from './look.js';
import { lastRun } from './role-setup.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @import { MachineRole, MachineRoleCaps, MachineRoleKey, MachineRow } from './types.js' */
/** @typedef {() => void} Redraw */

// The caps each role's card edits (spec section 7). CI's is the owner's limit: the most CPU threads its jobs there may take (the runner pool's room).
/** @type {Record<string, [keyof MachineRoleCaps, string, string][]>} */
const CAPS = {
  turns: [
    ['workers', 'Minions at once', ''],
    ['threads', 'CPU threads', ''],
    ['memory_gb', 'Memory', 'GB'],
    ['disk_gb', 'Disk', 'GB'],
  ],
  // Disk: everything Citadel keeps on the PC (friends' PCs F3); left empty, src/runner-pool.ts DISK's default, sized from what its pools and worker need (#2528).
  // Keep for me (#2544): threads CI never plans into, both of its lines lower by that many; a test-box VM has none (#2362).
  ci: [
    ['threads', 'CPU threads', ''],
    ['disk_gb', 'Disk, all of Citadel', 'GB'],
    ['keep_threads', 'Keep for me', 'threads'],
  ],
  // The most CPU threads a build there may take (H2 sizes each build job to fit under it).
  builds: [['threads', 'CPU threads', '']],
};
/** Bounds of each cap on the page; workers may be 0 (none at once). */
/** @type {Record<string, number[]>} */
const LIMITS = { ...WORKER_LIMITS, workers: [0, WORKER_LIMITS.workers[1]], keep_threads: [0, WORKER_LIMITS.threads[1]] };

/** Its owner, or an admin (access.ts managesMachine). @param {MachineRow} m */
export const managesRoles = (m) => !!account?.admin || (m.owner_id !== null && m.owner_id === account?.id);
/** Caps are its owner's alone (spec section 7; every machine has one, #2184). @param {MachineRow} m */
const setsCaps = (m) => m.owner_id === account?.id;
/** The page's newest view of the machine. @param {MachineRow} m */
const current = (m) => /** @type {MachineRow[] | undefined} */ (view?.machines)?.find((x) => x.id === m.id) ?? m;
/** @param {MachineRow} m @param {MachineRoleKey} role */
export const roleOf = (m, role) => current(m).roles?.find((r) => r.role === role);
/** @param {number} id */
const schemeName = (id) => (view?.projects ?? []).find((p) => p.id === id)?.name ?? `scheme ${id}`;
// A run-gpu task (a test box's), or GPU jobs on in its agent's jobs block (what Set up turns on, Build 7 M4).
/** @param {MachineRow} m */
const hasGpu = (m) => !!m.jobs?.gpu || (m.workspaces ?? []).some((w) => w.tasks?.some((t) => t.name === 'run-gpu'));

/** A run-gpu task (a test box's): its Set up goes through gpu.ps1 (#2580), so pressing Set up again is the fix. @param {MachineRow} m */
const gpuBox = (m) => (m.workspaces ?? []).some((w) => w.tasks?.some((t) => t.name === 'run-gpu'));
/** Its last Set up failed, as the server's gate reads it (machine-roles.ts setupFailed): a run a restart cut short doesn't count. @param {MachineRole} r */
const failedRun = (r) => {
  const run = lastRun(r);
  return !!run && run.ok === false && !run.interrupted;
};

/** Which machines have their caps editor open, and what is typed there, over redraws. @type {Map<string, Record<string, string>>} */
const editing = new Map();
/** What an empty field holds now, shown as its placeholder, by the editor's key (the CI disk cap's default, #2528). @type {Map<string, Record<string, string>>} */
const capHints = new Map();
/**
 * Open a role's caps editor on its card, as its "change" does (the CI card's "Raise the cap", #2528), with `hints` as the empty fields' placeholders.
 * @param {number} machineId @param {string} role @param {Record<string, string>} [hints]
 */
export function editCaps(machineId, role, hints = {}) {
  editing.set(`${machineId}:${role}`, {});
  capHints.set(`${machineId}:${role}`, hints);
}

/** Open Minion turns' caps editor, the one that saves, at one field (#2924). Its part of the card is open already. @param {number} machineId @param {string} field @param {Redraw} redraw */
export function raiseTurnsCap(machineId, field, redraw) {
  if (!editing.has(`${machineId}:turns`)) editCaps(machineId, 'turns');
  redraw();
  const input = /** @type {HTMLInputElement | null} */ (document.getElementById(`role-cap-${machineId}-turns-${field}`));
  input?.scrollIntoView({ block: 'center' });
  // Selected, so typing a number replaces the one there.
  input?.select();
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
export const blocking = (m, r) => !!current(m).blocks?.includes(/** @type {MachineRoleKey} */ (r.role));
/** A role switched on that nothing has asked for, or whose setup failed with nothing queued: grey, or amber saying it blocks nothing. @param {MachineRow} m @param {MachineRole} r */
const unset = (m, r) => {
  const run = lastRun(r);
  if (run?.done && !run.ok) return blocking(m, r) ? { text: 'set up failed', tone: 'danger' } : { text: 'set up failed · blocks nothing', tone: 'warn' };
  return blocking(m, r) ? { text: 'not set up yet', tone: 'danger' } : { text: 'not needed yet', tone: 'neutral' };
};

/** Its Windows runner agent found no MSVC (Visual Studio Build Tools' C++ tools), so Rust schemes' Windows builds skip it (#2390). @param {MachineRow} m */
export const noMsvc = (m) => !!m.runner_agents?.some((a) => a.os === 'windows' && a.msvc === false);
/** Its Windows runner agent's CI tools install (#2529, #2576) when it has the C++ Build Tools in it, or null. @param {MachineRow} m */
const msvcInstall = (m) => {
  const i = current(m).runner_agents?.find((a) => a.os === 'windows')?.tools_install;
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
  const agent = () => current(m).runner_agents?.find((a) => a.os === 'windows');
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
  if (['tools', 'screen'].includes(r.role) && failedRun(r)) return unset(m, r);
  if (r.role === 'tools') {
    const lend = m.lend;
    const parts = [lend?.server, lend?.workspaces?.length ? `${lend.workspaces.length} folder${lend.workspaces.length === 1 ? '' : 's'}` : ''].filter(Boolean);
    return parts.length ? { text: `✓ ${parts.join(', ')}`, tone: 'ok' } : { text: 'nothing lent yet', tone: 'neutral' };
  }
  if (r.role === 'screen') return m.screen ? { text: `✓ screen ${m.screen.holder ? 'busy' : 'free'}`, tone: 'ok' } : unset(m, r);
  if (r.role === 'ci') {
    // Only a connected runner agent says it (#2390).
    if (noMsvc(m)) return installing(m) ? { text: 'installing C++ Build Tools', tone: 'info' } : { text: 'connected · no MSVC', tone: 'warn' };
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
  const run = lastRun(r);
  const n = r.projects.length;
  if (run?.done && !run.ok && !blocking(m, r)) return r.role === 'gpu' && !gpuBox(m) ? 'Setup failed; nothing is waiting for it. Fix: run the Linux connect command in WSL.' : 'Setup failed; nothing is waiting for it. Fix: press Set up again.';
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

/** A role's caps: the numbers it holds, and "change" for whoever sets them. @param {MachineRow} m @param {MachineRole} r @param {Redraw} redraw */
export function capsLine(m, r, redraw) {
  const key = `${m.id}:${r.role}`;
  let words;
  if (r.role === 'ci') {
    const keep = m.vm_of == null ? (r.caps.keep_threads ?? 0) : 0;
    const kept = `${keep} kept for ${setsCaps(m) ? 'you' : 'its owner'}`;
    words = r.caps.threads != null ? `CI jobs take up to ${r.caps.threads} CPU thread${r.caps.threads === 1 ? '' : 's'}${keep ? ` · ${kept}` : ''}` : keep ? `CI jobs may take every CPU thread there but the ${kept}` : 'CI jobs may take every CPU thread there';
  } else if (r.role === 'builds') words = r.caps.threads != null ? `builds take up to ${r.caps.threads} CPU thread${r.caps.threads === 1 ? '' : 's'}` : 'builds may take every CPU thread there';
  else {
    const held = heldCaps(m);
    words = held ? [`up to ${held.workers ?? '?'} minions at once`, held.threads != null ? `${held.threads} threads` : '', held.memory_gb != null ? `${held.memory_gb} GB memory` : '', held.disk_gb != null ? `${held.disk_gb} GB disk` : ''].filter(Boolean).join(' · ') : 'caps from that PC once it is set up';
  }
  const change = setsCaps(m) && !editing.has(key) ? h('button', { type: 'button', class: 'link small', onclick: () => (editing.set(key, {}), redraw()) }, 'change') : null;
  return [h('div', { class: 'small muted role-caps' }, h('span', {}, words), change ? ' · ' : '', change), editing.has(key) ? capsEditor(m, r, redraw) : null];
}

/**
 * Its owner's order among their computers (Build 7 M6; Josh, 2026-11-25: "put work on machine 1 before using machine 2"):
 * turns fill 1 before 2. Only its owner sets it, and only once they have two; shown read-only to others once set.
 * @param {MachineRow} m
 * @param {Redraw} redraw
 */
export function orderLine(m, redraw) {
  const c = current(m);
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
          const was = current(m).priority ?? null;
          const to = pick.value === '' ? null : Number(pick.value);
          const set = (/** @type {number | null} */ v) => ((current(m).priority = v), redraw());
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

/** A whole number in a cap's bounds, or null; blank is "that PC's own". @param {string} key @param {string} text @returns {{ ok: boolean, n: number | null }} */
const capValue = (key, text) => {
  const t = text.trim();
  if (t === '') return { ok: true, n: null };
  const [min, max] = LIMITS[key];
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  return { ok: Number.isInteger(n) && n >= min && n <= max, n };
};

/** @param {MachineRow} m @param {MachineRole} r @param {Redraw} redraw */
function capsEditor(m, r, redraw) {
  const key = `${m.id}:${r.role}`;
  const typed = /** @type {Record<string, string>} */ (editing.get(key));
  // A test-box VM never steps back for its owner (#2362): "Keep for me" is the PC's.
  const caps = CAPS[r.role].filter(([k]) => k !== 'keep_threads' || m.vm_of == null);
  const own = /** @type {Record<string, number> | null} */ (r.role === 'turns' ? (m.worker?.caps ?? null) : null);
  const shown = (/** @type {keyof MachineRoleCaps} */ k) => typed[k] ?? (r.caps[k] != null ? String(r.caps[k]) : '');
  const fields = caps.map(([k, label, unit]) => {
    const input = /** @type {HTMLInputElement} */ (h('input', { type: 'text', inputmode: 'numeric', id: `role-cap-${m.id}-${r.role}-${k}`, value: shown(k), placeholder: capHints.get(key)?.[k] ?? (own?.[k] != null ? String(own[k]) : ''), 'aria-label': `${label}${unit ? ` (${unit})` : ''}` }));
    input.oninput = () => {
      typed[k] = input.value;
      input.setAttribute('aria-invalid', String(!capValue(k, input.value).ok));
    };
    return h('label', { class: 'worker-cap' }, h('span', {}, label), h('span', { class: 'worker-cap-box' }, input, unit ? h('i', {}, unit) : null));
  });
  const save = h('button', { type: 'button', class: 'small' }, 'Save');
  const cancel = h('button', { type: 'button', class: 'secondary small', onclick: () => (editing.delete(key), redraw()) }, 'Cancel');
  save.onclick = () => {
    /** @type {Record<string, number | null>} */
    const next = {};
    for (const [k, label] of caps) {
      const v = capValue(k, shown(k));
      if (!v.ok) return toast(`${label}: a whole number from ${LIMITS[k][0]} to ${LIMITS[k][1]}, or blank for ${k === 'keep_threads' ? 'none kept' : r.role === 'ci' || r.role === 'builds' ? 'no cap' : "that PC's own"}`, { tone: 'danger' });
      next[k] = v.n;
    }
    editing.delete(key);
    // The role keeps only the caps that are set (its other caps stay); null clears one on the server.
    const was = structuredClone(roleOf(m, r.role)?.caps ?? {});
    const kept = Object.fromEntries(Object.entries({ ...was, ...next }).filter(([, v]) => v !== null));
    optimistic({
      key: `machine-role:${m.id}:${r.role}`,
      sets: `machine-role:${m.id}:${r.role}:caps`,
      apply: () => {
        const t = roleOf(m, r.role);
        if (t) t.caps = kept;
        redraw();
      },
      send: () => api(`api/machines/${m.id}/roles`, { method: 'PATCH', body: { role: r.role, caps: next } }),
      undo: () => {
        const t = roleOf(m, r.role);
        if (t) t.caps = was;
        redraw();
      },
      label: `set the ${r.name} caps on ${m.name}`,
    });
  };
  // Threads and memory above its own take that PC's root helper (#2085); workers and disk the worker holds itself.
  const over = own && caps.some(([k]) => (k === 'threads' || k === 'memory_gb') && /** @type {number} */ (capValue(k, typed[k] ?? '').n) > own[k]);
  const hint =
    r.role === 'ci'
      ? `Blank: no thread cap here, every runner registered there may be awake; disk gets Citadel's default, which grows with what the schemes here need.${m.vm_of == null ? ' Keep for me: threads CI never plans into, kept for your own use; blank keeps none.' : ''}`
      : r.role === 'builds'
        ? 'Blank: no cap here, a build may take every CPU thread there.'
        : own
          ? `Blank uses that PC's own cap; a number here is held there instead, above it too${over ? ". Threads and memory go up to what that PC has; if they don't take, run that PC's install command again" : ''}.`
          : "Blank is that PC's own cap, once it is set up.";
  return h('div', { class: 'role-caps-edit' }, h('b', { class: 'small' }, `${r.name} caps, set here`), h('div', { class: 'worker-caps' }, ...fields), h('p', { class: 'muted small' }, hint), h('div', { class: 'row' }, save, cancel));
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

/** Pause all, or Resume once paused: every role that's on goes off (draining), and one click puts them back. @param {MachineRow} m @param {Redraw} redraw */
export function pauseButton(m, redraw) {
  if (!managesRoles(m)) return null;
  const paused = !!m.paused?.length;
  const anyOn = m.roles?.some((r) => r.on);
  if (!paused && !anyOn) return null;
  return h(
    'button',
    {
      type: 'button',
      class: 'secondary small',
      title: paused ? `Switch ${/** @type {MachineRoleKey[]} */ (m.paused).map((r) => m.roles?.find((x) => x.role === r)?.name ?? r).join(', ')} back on` : 'Switch every role off: what runs finishes, nothing new starts. One click puts them back.',
      onclick: () => {
        const was = { paused: current(m).paused ?? null, on: Object.fromEntries((current(m).roles ?? []).map((r) => [r.role, r.on])) };
        /** @param {MachineRoleKey[] | null} pausedTo @param {(r: MachineRole) => boolean} onOf */
        const set = (pausedTo, onOf) => {
          const c = current(m);
          c.paused = pausedTo;
          for (const r of c.roles ?? []) r.on = onOf(r);
          redraw();
        };
        const back = was.paused ?? [];
        const on = Object.entries(was.on)
          .filter(([, v]) => v)
          .map(([k]) => k);
        optimistic({
          key: `machine-pause:${m.id}`,
          sets: `machine-pause:${m.id}`,
          apply: () => (paused ? set(null, (r) => r.on || back.includes(r.role)) : set([...back, .../** @type {MachineRoleKey[]} */ (on)], () => false)),
          send: () =>
            api(`api/machines/${m.id}/pause`, { method: 'POST', body: { pause: !paused } }).then((res) => {
              if (res?.errors?.length) toast(`Some of ${m.name}'s roles stayed off: ${res.errors.join('; ')}`, { tone: 'danger' });
            }),
          undo: () => set(was.paused, (r) => was.on[r.role] ?? r.on),
          label: paused ? `resume ${m.name}` : `pause ${m.name}`,
        });
      },
    },
    paused ? 'Resume' : 'Pause all',
  );
}
