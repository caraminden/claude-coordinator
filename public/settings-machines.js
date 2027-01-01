// The Machines settings page (split out of settings.js): one row per computer you own that
// opens to its settings (machine-card.js, #2939), the Connect a computer wizard, a New token's install lines, and what a row holds of its own.
import { account, ago, api, h, icon, poller, view } from './base.js';
import { agentLog, machineSetupPosix, machineSetupRunnerAgent, machineSetupRunnerAgentLinux, machineSetupWindows } from './machine-setup.js';
import { machineJobsSection } from './jobs.js';
import { connectWizardRedraw, openConnectPanel, openConnectWizard, reportLine } from './machine-connect.js';
import { forgetAsked, isMine, lentRows, machineRow, openMachine, openSignIn, otherVms } from './machine-card.js';
import { jobsBlockLimits, programsBlock, screenLockEdit, serverActs, serverAdder, showsScreenLock } from './machine-config-edit.js';
import { editableFolder, screenshotsSwitch } from './machine-folder-edit.js';
import { foldersPart } from './machine-folders.js';
import { health } from './machine-health.js';
import { removing, renderRemovals, sendRemoval } from './machine-remove.js';
import { carrySignIn, drawProblems, hasProblems, loadProblems, onProblems, problems, problemsPart, showToFix, takeProblems, toFix } from './machine-problems.js';
import { orderLine, pauseButton } from './machine-role-cards.js';
import { forgetWorkerLink, hostPrograms, workerSetup } from './machine-worker-row.js';
import { keepSignIns } from './machine-signin.js';
import { allRows, rowNow, withRow } from './machine-rows.js';
import { forgetRunnerInstall } from './role-setup-card.js';
import { isMember } from './releases.js';
import { attentionStrip, emptyCard, moreHelp, toneChip } from './look.js';
import { settingsHelp, settingsRow, settingsTabs, settingsTitle } from './settings.js';
import { testBoxPart } from './test-box-part.js';
import { thisComputerCard, thisComputerRows } from './this-computer.js';
import { copyText, markdownElement } from './ui/markdown.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

// ---------- machines ----------

/** @param {import('./types.js').MachineRow[]} machines @param {import('./types/list.js').MachineProblem[]} [problems] what is wrong with your own, sent along with them */
export function onMachinesUpdate(machines, problems) {
  thisComputerRows(machines);
  if (view?.kind !== 'project') return takeProblems(problems);
  keepSignIns(machines);
  view.machines = machines;
  if (problems) takeProblems(problems);
  else drawProblems();
  renderMachineList();
}

/** A test box's screen (#1422): who has it, then its line (CI jobs first, then by arrival). */
function machineScreen(sc) {
  const user = (u, when) => `${u.what} for ${u.who}${u.since ? `, ${when} ${ago(u.since)}` : ''}`;
  return h(
    'div',
    { class: 'small' },
    h('div', {}, sc.holder ? user(sc.holder, 'started') : 'Free'),
    sc.line.length
      ? h(
          'ol',
          { class: 'machine-screen-line' },
          sc.line.map((u) => h('li', {}, user(u, 'joined'))),
        )
      : h('div', { class: 'muted' }, 'Nobody waiting'),
  );
}

/** Settings' Machines tab: add machines, show the line that connects one, tick what each lends, and remove them or replace their token. */
export function machinesPage(main = {}) {
  view.machineToken = null; // { id, name, token } a New token just made, shown until you leave the page
  shownTokens.clear();
  const section = h(
    'section',
    { class: 'artifacts-main machines-main' },
    h(
      'div',
      { class: 'ticket-head' },
      h('div', { class: 'row' }, ...settingsTitle(), h('span', { class: 'spacer' }), h('a', { class: 'close-view', href: `#/p/${view.projectId}`, title: 'Back to the Taskmaster', 'aria-label': 'Close' }, icon('close'))),
      settingsTabs(),
      h('div', { class: 'meta' }, settingsHelp('Your computers: what each does for you (your own minion turns) and for your schemes (CI, builds, Windows tests, GPU jobs, tools).', 'They dial out to this app (over the tailnet, where one is set up), so it never has to reach them. Only their owner changes them.')),
    ),
    h(
      'div',
      { class: 'row machines-bar' },
      h('h3', {}, 'Machines'),
      h('span', { id: 'machine-count', class: 'muted small', role: 'status' }),
      moreHelp(
        'machines',
        'How lending a computer works',
        h('p', { id: 'emulator-lease', role: 'status' }, 'Android emulator: checking…'),
        h('p', {}, "CI runners, their queue and the CI PCs' load are on ", h('a', { href: `#/p/${view.projectId}/ci` }, "the Releases page's Overview tab"), '.'),
        h(
          'ul',
          {},
          h('li', {}, h('strong', {}, 'For me is yours alone.'), ' Minion turns there run only your own turns, on your own Claude sign-in on that PC. For my schemes lends the rest to the schemes ticked on each role.'),
          h('li', {}, h('strong', {}, 'One MCP server per machine.'), ' Connect another computer for a second one.'),
          h('li', {}, h('strong', {}, 'How minions see it.'), ' Its tools as ', h('code', {}, 'mcp__<name>__…'), ', its ticked folders as ', h('code', {}, 'mcp__<name>-ws__…'), ': git sync and the tasks its owner lists, nothing else.'),
          h('li', {}, h('strong', {}, 'When a minion gets it.'), ' When its turn starts, a minion gets the tools and notes of each online machine turned on for it in the Tools menu beside Send. It can ask its Taskmaster for others lent to its scheme.'),
          h('li', {}, h('strong', {}, 'Commands live on that computer.'), ' Commands and tasks are kept in ', h('code', {}, 'machine-agent.json'), ' there, beside the agent.'),
        ),
      ),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'machine-connect-toggle', onclick: () => connectComputer() }, '+ Connect a computer'),
    ),
    h('div', { id: 'machine-strip', class: 'rel-strip' }),
    h('div', { id: 'machine-connect' }),
    h('div', { id: 'machine-setup' }),
    h('div', { id: 'machine-removals' }),
    toFixPart(),
    h('div', { id: 'machine-list', class: 'machine-list' }),
  );
  watchLive();
  readStrip();
  // Who holds the shared emulator, for anyone checking before they use it (#1128).
  api('api/emulator-lease')
    .then((/** @type {unknown} */ got) => {
      const l = /** @type {{ who: string, what?: string | null, until: number } | null} */ (got);
      const el = document.getElementById('emulator-lease');
      if (!el) return;
      el.replaceChildren('Android emulator (citadel-android) ', l ? toneChip('warn', `leased by ${l.who}`) : toneChip('ok', 'free'), l ? `${l.what ? ` for "${l.what}"` : ''}, until ${new Date(l.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}.` : '');
    })
    .catch(() => document.getElementById('emulator-lease')?.remove());
  setTimeout(() => {
    // A link to one machine (#1638) opens its row.
    const signin = /** @type {{ signin?: number }} */ (main).signin; // the account a notification named, 0 for none
    const wantsSignIn = signin !== undefined;
    const focus = main.machine && allRows(view.machines ?? []).find((m) => m.name === main.machine);
    if (!wantsSignIn) forgetAsked();
    if (focus && !wantsSignIn) openMachine(focus);
    renderMachineSetup();
    renderMachineList();
    if (focus && wantsSignIn) {
      // A link to its sign-in (#3037) acts once: a reload of this page doesn't.
      history.replaceState(history.state, '', location.hash.replace(/\/signin(\/\d+)?$/, ''));
      if (isMine(focus)) {
        openSignIn(focus, renderMachineList, signin);
        // Its entry in To fix, once that list is here, shows the sign-in on top.
        void loadProblems().then(() => carrySignIn(focus) && (showToFix(), renderMachineList()));
      } else openMachine(focus);
      renderMachineList();
    }
    if (!focus) return;
    const toRow = () => document.querySelector(`#machine-list .mrow[data-name="${focus.name}"]`)?.scrollIntoView({ block: 'start' });
    if (wantsSignIn) return void toRow();
    // Once To fix is in above the row, which would move it; and not when you have moved on yourself.
    let moved = false;
    for (const by of ['wheel', 'touchmove', 'keydown']) addEventListener(by, () => (moved = true), { once: true, passive: true });
    void loadProblems().then(() => moved || toRow());
  });
  return section;
}

/** The page's first part (#3106): what is wrong with your computers, each with its fix; nothing while nothing is. */
function toFixPart() {
  const title = h('h4', { class: 'this-pc-label' });
  const el = h('section', { id: 'machine-to-fix', class: 'machine-to-fix' }, title, problemsPart('page'));
  const draw = () => {
    const n = toFix(problems());
    el.hidden = !hasProblems();
    el.dataset.hue = n ? 'danger' : 'neutral';
    title.textContent = n ? `To fix · ${n}` : 'Nothing for you to do';
  };
  onProblems('page', () => el.isConnected && (draw(), renderMachineList()));
  draw();
  return el;
}

/** A problem's button that opens its computer's settings: its row here, or the page at that row. @param {import('./types.js').MachineRow} m @param {import('./types.js').MachineRoleKey | null} role */
export function showRow(m, role) {
  openMachine(m, role);
  if (!document.getElementById('machine-list')) return void (location.hash = `#/p/${view?.projectId}/machines/${m.name}`);
  renderMachineList();
  document.getElementById(`machine-row-${m.id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

/** What the cards' live numbers last read: each PC's load and each worker pool. @type {import('./machine-card.js').Live | null} */
let live = null;
/** This visit's reads; an older visit's stop at their next turn. @type {ReturnType<typeof poller> | null} */
let livePoll = null;

/** Read the live numbers now and every 30 s while the page is open and the tab shown: the CI PCs' load (api/ci-desktop), the worker pools (api/workers) and the runner pool's machines (api/ci/pool). */
function watchLive() {
  const read = () =>
    Promise.all([api('api/ci-desktop').catch(() => null), api('api/workers').catch(() => null), api('api/ci/pool').catch(() => null), api('api/machines/lent').catch(() => null)]).then(([d, w, c, l]) => {
      live = { pcs: d?.pcs ?? [], pool: w?.machines ?? [], ci: c?.machines ?? [], lent: l ?? undefined };
      renderMachineList();
      readStrip();
    });
  // The page isn't in the document yet on the first read; a later turn finding it gone means it was left.
  let first = true;
  const mine = poller(() => {
    if (livePoll !== mine || (!first && !document.getElementById('machine-list'))) return false;
    first = false;
    return read();
  }, 30_000);
  (livePoll = mine).now();
}

/** @type {import('./types/ci.js').AttentionItem[]} */
let attn = [];
/** Where the strip's "Also" link goes: the first item it counts, on the page that holds its fix (CI is the Releases page's Overview tab). @param {string} p @param {import('./types/ci.js').AttentionItem[]} items */
function alsoHref(p, items) {
  const id = items[0]?.scheme;
  if (id == null || !view) return null;
  return `#/p/${view.projectId}/releases/${id}${p === 'releases' ? '' : `/${p === 'ci' ? 'overview' : p}`}`;
}
/** The strip on top (#2355): only the items whose fix is on this page, from /api/attention, over every scheme the viewer is in. */
function drawStrip() {
  const el = document.getElementById('machine-strip');
  if (!el) return;
  const nameOf = (/** @type {number} */ id) => view?.projects?.find((p) => p.id === id)?.name ?? `Scheme ${id}`;
  // A computer with a row below says it there, once, with its fix: here it would say it again for every scheme.
  const rows = new Set(/** @type {Row[]} */ (view?.machines ?? []).filter(isMine).map((m) => String(m.id)));
  const items = attn.filter((i) => !rows.has(/^(?:machine|signin|pause):(\d+):/.exec(i.id)?.[1] ?? ''));
  el.replaceChildren(attentionStrip({ items, page: 'machines', name: nameOf, member: isMember, also: alsoHref, redraw: drawStrip }));
}
/** Read the items now, and again on each live read, so a pause that ends or a role that comes up leaves the strip. */
function readStrip() {
  api('api/attention')
    .then((/** @type {{ items?: import('./types/ci.js').AttentionItem[] }} */ r) => {
      attn = Array.isArray(r?.items) ? r.items : [];
      drawStrip();
    })
    .catch(() => {});
}

let connectPanel = null;

/**
 * Connect a computer's panel (Build 7 M2), for a new computer or, with `m`, an Update of an agent from before.
 * @param {import('./types.js').MachineRow | null} [m] the row an Update reconnects
 * @param {string | null} [inside] the computer it is a VM on
 */
function connectComputer(m = null, inside = null) {
  // A new computer gets the 3-step wizard (Build 10 H3); an Update of an agent from before keeps its panel on the page.
  if (!m) return openConnectWizard({ redraw: renderMachineList });
  const el = document.getElementById('machine-connect');
  if (!el) return;
  // One panel at a time: the one before stops watching its code, or its next look would draw over this one.
  connectPanel?.close({ quiet: true });
  connectPanel = openConnectPanel(el, { machine: m, inside });
  el.scrollIntoView({ block: 'nearest' });
}

/** @type {Record<'windows' | 'linux', { tag: string, where: string, line: (url: string, token: string) => string }>} */
const RUNNER_WAYS = {
  windows: { tag: 'powershell-admin', where: 'On that PC, open PowerShell as administrator (Run as administrator) and paste this. It replaces the runner agent there; its runners stay.', line: machineSetupRunnerAgent },
  linux: { tag: 'wsl', where: "In a root shell in the CI runners' WSL distro on that PC (wsl -d citadel-ci -u root), or sudo -i on a Linux PC, paste this. It replaces the Linux runner agent there; its runners stay.", line: machineSetupRunnerAgentLinux },
};

/**
 * The lines that reinstall a PC's runner agents with a new token, one per os.
 * @param {string} url
 * @param {string} token
 * @param {('windows' | 'linux')[]} osList
 */
const runnerAgentLines = (url, token, osList) => osList.map((os) => [h('p', { class: 'small' }, RUNNER_WAYS[os].where), markdownElement(`\`\`\`${RUNNER_WAYS[os].tag}\n${RUNNER_WAYS[os].line(url, token)}\n\`\`\``)]);

/**
 * A machine just added or given a new token: what its install line needs.
 * @param {{ id: number, name: string }} machine
 * @param {string} token
 * @param {string | null} [url]
 * @param {string[]} [runnerOs]
 */
function setupFor(machine, token, url, runnerOs = []) {
  return { id: machine.id, name: machine.name, token, url: url ?? location.origin, runnerOs };
}

function renderMachineSetup() {
  const el = document.getElementById('machine-setup');
  if (!el) return;
  const t = view.machineToken;
  if (!t) return el.replaceChildren();
  const ways = [
    { os: 'windows', tab: 'Windows', label: 'Windows PowerShell: runs in the background, also after you close the window, and starts at every logon. No reboot.', text: machineSetupWindows(t.url, t.name, t.token), log: agentLog('windows', t.name) },
    { os: 'posix', tab: 'macOS or Linux', label: 'Terminal on macOS or Linux: runs in the background, also after you close the window, and starts at every login. No sudo.', text: machineSetupPosix(t.url, t.name, t.token), log: agentLog('posix', t.name) },
    {
      os: 'jobs',
      tab: 'GPU jobs (WSL)',
      label: 'Shell in the citadel-jobs WSL distro on that PC, as you, not root (wsl -d citadel-jobs; tools/jobs-runner/README.md sets the distro up first): runs GPU jobs from contraptions in podman.',
      text: machineSetupPosix(t.url, t.name, t.token),
      note: 'Then add a "jobs" block to ~/coordinator-agent/machine-agent.json in the distro (the README, step 6): the folders jobs may read, the time limit and the disk cap. Without it every job is refused.',
    },
  ];
  // Picked from this browser; the chips are for adding a computer from another one.
  view.machineSetupOs ??= guessOs();
  const os = view.machineSetupOs;
  const copy = h('button', { type: 'button', class: 'secondary small' }, 'Copy');
  copy.onclick = async () => {
    copy.textContent = (await copyText(ways.find((w) => w.os === os).text)) ? 'Copied' : "Couldn't copy";
  };
  const pick = (to) => {
    view.machineSetupOs = to;
    renderMachineSetup();
  };
  el.replaceChildren(
    h(
      'div',
      { class: 'machine-setup' },
      h('strong', {}, `Connect ${t.name}`),
      h('p', { class: 'small' }, "Don't screenshot this or paste it in a chat: the line holds the token, and anyone who has it can act as this machine."),
      h('p', { class: 'small' }, 'Its owner can show the token again under This computer in its row. Paste this on that computer:'),
      h(
        'div',
        { class: 'row machine-setup-ways' },
        h(
          'div',
          { class: 'row', role: 'group', 'aria-label': 'Which computer' },
          ways.map((w) => h('button', { type: 'button', class: `chip${w.os === os ? ' on' : ''}`, 'aria-pressed': String(w.os === os), onclick: () => pick(w.os) }, w.tab)),
        ),
        h('span', { class: 'spacer' }),
        copy,
      ),
      ways.map((w) =>
        h(
          'div',
          { class: 'machine-setup-way', 'data-os': w.os, hidden: w.os !== os },
          h('p', { class: 'small' }, w.label),
          h('pre', {}, w.text),
          w.note ? h('p', { class: 'small muted' }, w.note) : h('p', { class: 'small muted' }, 'It writes what it prints to ', h('code', {}, w.log), ', and ends by printing how to watch that log, stop it and remove it.'),
        ),
      ),
      // Its runner agents held the old token too, so they reinstall with this one.
      t.runnerOs.length ? [h('div', { class: 'cui-notice', 'data-tone': 'warn', role: 'status' }, h('strong', {}, 'Its CI runner agent is cut off too.'), ' It used the old token: paste this on that PC as well, and its runners stay.'), runnerAgentLines(t.url, t.token, t.runnerOs)] : '',
      h('p', { class: 'small' }, `Once it connects, ${t.name}'s row shows the folders and tool servers it found there: open it and tick what to lend.`),
    ),
  );
}

/** The setup to show first: the viewer's own kind of computer, as the browser says it (a phone gets Windows). */
function guessOs() {
  const platform = /** @type {Navigator & { userAgentData?: { platform?: string } }} */ (navigator).userAgentData?.platform || navigator.platform || '';
  return /mac|linux|x11|cros/i.test(platform) && !/android/i.test(`${platform} ${navigator.userAgent}`) ? 'posix' : 'windows';
}

/** A redraw is waiting for the folder box to be left. */
let redrawWaits = false;
export function renderMachineList() {
  const el = document.getElementById('machine-list');
  if (!el) return;
  // A redraw replaces the card: with the path box or any dropdown in use it waits until they are left, so an open
  // dropdown isn't cut off by the 30 s refresh or a machine update (text fields instead come back by id, below).
  const active = document.activeElement;
  if (document.hasFocus() && (active instanceof HTMLInputElement || active instanceof HTMLSelectElement) && el.contains(active) && (active.closest('.machine-folder-add') || active instanceof HTMLSelectElement)) {
    if (!redrawWaits) {
      redrawWaits = true;
      // A beat after the blur, so a click that blurred the box (Add folder) still lands before the card is replaced.
      const release = () => {
        active.removeEventListener('blur', release);
        active.removeEventListener('change', release);
        // The pick is made: let go of the focus so the redraw is not held again by the same select.
        if (active instanceof HTMLSelectElement) active.blur();
        setTimeout(() => ((redrawWaits = false), renderMachineList()), 300);
      };
      active.addEventListener('blur', release);
      // A dropdown keeps the focus after a pick, and its own change redraws the card: that redraw must not wait for a click elsewhere.
      if (active instanceof HTMLSelectElement) active.addEventListener('change', release);
    }
    return;
  }
  // Past the guard: nothing is held any more, even if the held box left without a blur.
  redrawWaits = false;
  connectWizardRedraw();
  renderRemovals(document.getElementById('machine-removals'), renderMachineList);
  const all = /** @type {Row[]} */ (view?.machines ?? []);
  // Those that need their owner come first; the rest keep the server's order.
  const sorted = (/** @type {Row[]} */ xs) => xs.toSorted((x, y) => Number(!!health(y, live).need) - Number(!!health(x, live).need));
  const mine = sorted(all.filter(isMine));
  // A field someone is typing in keeps its place over a redraw.
  const at = el.contains(document.activeElement) && document.activeElement.id ? document.activeElement : null;
  // An admin still reaches everyone's computers (to fix or remove one), closed under their own.
  const others = account?.admin ? sorted(all.filter((m) => !isMine(m))) : [];
  const theirs = others.length ? h('details', { class: 'machine-others', open: !!view?.machineOthersOpen }, h('summary', { class: 'small' }, `Everyone else's computers (${others.length}, as an admin)`), ...others.map((m) => rowOf(m))) : '';
  if (theirs) theirs.addEventListener('toggle', () => view && (view.machineOthersOpen = theirs.open));
  // In the desktop app: the PC it runs on first, its settings row under its card, then the rest (this-computer.js).
  const here = thisComputerCard(all, live, { redraw: renderMachineList, open: (m) => (openMachine(m), renderMachineList()), connect: () => connectComputer() });
  const rows = mine.filter((m) => m.id !== here?.id).map((m) => rowOf(m));
  const its = mine.filter((m) => m.id === here?.id).map((m) => rowOf(m, null, true, here?.setup));
  const label = (/** @type {string} */ text) => h('h4', { class: 'this-pc-label' }, text);
  const list = mine.length || here ? rows : [emptyMachines()];
  el.replaceChildren(...(here ? [label('This computer'), here.card, ...its, ...(rows.length ? [label('Your other computers')] : [])] : rows.length && hasProblems() ? [label('Your computers')] : []), ...list, lentRows(all, live, renderMachineList) ?? '', theirs);
  const connect = document.querySelector('.machines-bar .machine-connect-toggle');
  connect?.classList.toggle('secondary', !!here && here.id == null); // the card's own Connect is the one to press
  connect?.toggleAttribute('hidden', !mine.length && (!here || here.connects)); // the empty list, or the card with no row, has the button
  const count = document.getElementById('machine-count');
  if (count) count.textContent = mine.length ? `${mine.filter((m) => health(m, live).up).length} of ${mine.length} ready` : '';
  const back = at && document.getElementById(at.id);
  if (!back || back === document.activeElement) return;
  // What was typed, half-typed included, and whether it is refused, stay as the person left them.
  if (typeof at.value === 'string' && 'value' in back) back.value = at.value;
  if (at.hasAttribute('aria-invalid')) back.setAttribute('aria-invalid', at.getAttribute('aria-invalid'));
  back.focus({ preventScroll: true });
  if (at.selectionStart != null) back.setSelectionRange(at.selectionStart, at.selectionEnd);
}

/** One computer's row, or a VM's inside its host's. @param {Row} m @param {string | null} [host] @param {boolean} [carded] its card is above it @returns {HTMLElement} */
const rowOf = (m, host = null, carded = false, settingUp = false) =>
  machineRow(m, {
    carded,
    settingUp,
    live,
    redraw: renderMachineList,
    host: host ?? undefined,
    fix: (on) => fixButton(on, () => (openMachine(on, 'tools'), renderMachineList())),
    due: (on) => dueOn(on, host),
    connect: (on) => connectComputer(on, on.id === m.id ? host : m.name),
    folders: (on) => foldersPart(on, hooks),
    extras: extrasOf,
    computer: (on, signsUp) => computerPart(on, host, signsUp),
  });

/** No computers yet (take B's empty scene): what they're for, and the one button. */
function emptyMachines() {
  return h(
    'div',
    { class: 'machine-empty' },
    emptyCard('Connect your first computer', 'Lend its power to your schemes (CI, builds, Windows tests, GPU jobs, tools), and, if you sign in to Claude there, run your own minion turns on it.', { mark: '+', hue: 'accent' }),
    h('button', { type: 'button', class: 'machine-connect-first', onclick: () => connectComputer() }, 'Connect a computer'),
  );
}

/** Make a new token for a machine and show its install line. @param {MachineRow} m */
async function newMachineToken(m) {
  // One set up before #439 runs what its own command line says; the new line makes it report what it finds instead.
  const old = !m.runners && m.managed !== true && !m.lend;
  if (
    !confirm(
      `Make a new token for ${m.name}? Its current connection stops and it has to be installed again with the new line.${m.worker?.host ? ' Its minion worker stops too: run that command again as well (its row shows it).' : ''}${
        old ? '\n\nAfter that, what it lends is ticked here, from the MCP servers in that computer\'s Claude Code config and its machine-agent.json. If it runs a server from a command of its own, put that under "servers" in machine-agent.json there first.' : ''
      }`,
    )
  )
    return;
  const { machine, token, agent_url, runner_os } = await api(`api/machines/${m.id}/token`, { method: 'POST' }).catch((err) => alert(err.message) ?? {});
  if (!token) return;
  shownTokens.delete(m.id); // the old one stopped working
  forgetWorkerLink(m.id);
  forgetRunnerInstall(m.id);
  renderMachineList(); // a machines broadcast may have redrawn Set up with the old token before this reply came
  view.machineToken = setupFor(machine, token, agent_url, runner_os);
  renderMachineSetup();
  document.getElementById('machine-setup')?.scrollIntoView({ block: 'nearest' });
}

function removeMachine(m) {
  if (!confirm(`Remove ${m.name}? Minions lose its tools and its token stops working.`)) return;
  if (view.machineToken?.id === m.id) view.machineToken = null;
  renderMachineSetup();
  sendRemoval(m, { redraw: renderMachineList, drop: () => onMachinesUpdate(view.machines.filter((x) => x.id !== m.id)) });
}

/** Check now (#437): its result can't be guessed, so only its own button shows it is busy. */
function checkMachine(m, button) {
  button.disabled = true;
  button.textContent = 'Checking…';
  api(`api/machines/${m.id}/check`, { method: 'POST' })
    .catch((err) => toast(`Couldn't check ${m.name}: ${err.message}`, { tone: 'danger' }))
    // The broadcast has redrawn the row by now; this is for one that didn't.
    .finally(() => {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = 'Check now';
      }
    });
}

/** The button on a machine's line that fixes what its status says, if one does (#437). */
function fixButton(m, open) {
  const b = (label, onclick, title) => h('button', { type: 'button', class: 'mrow-act', title, onclick: (e) => onclick(e.currentTarget) }, label);
  switch (m.fix) {
    case 'check':
      return m.checking ? h('button', { type: 'button', class: 'mrow-act', disabled: true }, 'Checking…') : b('Check now', (btn) => checkMachine(m, btn), 'Start its tools again and list them');
    case 'tick':
      return b(m.reason.startsWith('Found nothing') ? 'How to add' : 'Tick what it lends', open, 'Open its line: what it found on that computer, and how to add more there');
    case 'workspace_tools':
      return b('Turn on', () => patchMachine(m, { workspace_tools: true }, `switch workspace tools on for ${m.name}`, renderMachineList), 'Switch its workspace tools on, so minions get its folders');
    case 'lend':
      return b('Lend it', open, 'Pick the schemes whose minions get it');
    case 'token':
      return b('New token', () => newMachineToken(m), 'Install it again with the new line: it then reports what it finds there');
    case 'remove':
      return b('Remove', () => removeMachine(m));
    case 'always_on':
      return b('Not always on', () => patchMachine(m, { always_on: false }, `mark ${m.name} as not always on`, renderMachineList), 'A laptop that comes and goes: offline shows as Asleep, not Down');
    default:
      return null;
  }
}

/** What a machine's last check found: "MCP server (godot-ai), 47 tools · workspace tools, 8 tools". */
function machineChecked(m) {
  const results = m.checked?.results ?? [];
  const server = m.lend?.server ?? m.mcp_command;
  if (!results.length) return m.online ? 'Nothing it lends has been checked yet' : 'Shows once it connects and is checked';
  return results.map((r) => `${r.server === 'ws' ? 'workspace tools' : `MCP server${server ? ` (${server})` : ''}`}${r.ok ? `, ${r.tools.length} tool${r.tools.length === 1 ? '' : 's'}` : ": didn't start"}`).join(' · ');
}

// What machine-agent.json takes, for the Machines page; the owner writes it beside the agent on that computer.
const CONFIG_EXAMPLE = `{
  "servers": { "godot": { "run": ["uvx", "godot-ai", "attach"] } },
  "workspaces": { "delve": { "path": "C:\\\\Users\\\\you\\\\Projects\\\\delve" } }
}`;
const WORKSPACE_EXAMPLE = `{
  "workspaces": {
    "delve": {
      "path": "C:\\\\Users\\\\you\\\\Projects\\\\delve",
      "read": ["%APPDATA%\\\\Godot\\\\app_userdata\\\\Delve"],
      "tasks": {
        "build": {
          "run": ["dotnet", "build", "Delve.sln"],
          "hints": [{ "match": "MSB3027|used by another process", "say": "Close the game and the editor, then retry." }]
        },
        "import": { "run": ["cmd.exe", "/c", "tools\\\\prepare.cmd"], "about": "imports new art" }
      }
    },
    "vault": {
      "path": "%USERPROFILE%\\\\Documents\\\\Vault",
      "git_sync": false,
      "tasks": { "pull": { "run": ["git", "pull", "--ff-only"], "about": "Bring the minion's push into the vault now" } }
    }
  }
}`;

/** How a new server, or a folder's tasks, get onto a machine: in the file on that computer (a folder itself can be added from here, #2373, and its tasks, #2468). */
function machineConfigHelp(open, foldersHere = false, tasksHere = false) {
  return h(
    'details',
    { class: 'small machine-config-help', open },
    h('summary', {}, tasksHere ? 'What is still written by hand in machine-agent.json' : foldersHere ? "Add a server, or a folder's tasks: in machine-agent.json on that computer" : 'Add a server or a folder: in machine-agent.json on that computer'),
    // Everything but the jobs folder is edited in the row (#2373, #2468, #2472, #2475); that one is GPU Set up's.
    tasksHere
      ? h('p', { class: 'muted' }, 'Folders, their tasks and hints, servers, screenshots, the GPU jobs limits, the programs minions may start and a test box\'s screen lock are all changed in this row. The one thing left in the file is the jobs folder itself ("jobs" → "dir"), which the GPU role\'s Set up writes.')
      : '',
    h('p', { class: 'muted' }, "The file sits beside the agent, in the coordinator-agent folder of that computer's home folder. The agent picks up changes by itself, and what it finds shows here to tick. A server is a program and its arguments (no shell); a folder is a path:"),
    h('pre', {}, CONFIG_EXAMPLE),
    h(
      'details',
      {},
      h('summary', {}, 'Folders with tasks, read folders and a vault that pulls'),
      h('p', { class: 'muted' }, 'In a ticked folder minions can check out pushed branches and run only the tasks listed, with no shell. "git_sync": false keeps them from checking anything out in a folder you keep on a branch yourself (an Obsidian vault with Obsidian Git, say); give that one a pull task instead.'),
      h('pre', {}, WORKSPACE_EXAMPLE),
    ),
  );
}

/** @typedef {import('./types.js').MachineRow} Row */

/** The row as the list now holds it, with a change made to it there; the list redraws. */
/** @param {Row} m @param {(row: Row) => void} change */
function updateRow(m, change) {
  change(rowNow(m));
  renderMachineList();
}
/** @param {Row | undefined} row */
const putRow = (row) => row && view?.machines && onMachinesUpdate(withRow(/** @type {Row[]} */ (view.machines), row));

/** A folder as its agent reports it: its path, what else is readable and its tasks. */
function workspaceDetail(w) {
  return h(
    'div',
    { class: 'machine-workspace small' },
    h('div', {}, h('code', {}, w.path), w.git_sync === false ? h('span', { class: 'muted' }, ' · Git sync off') : ''),
    w.read.length ? h('div', { class: 'muted' }, 'Also readable: ', w.read.join(', ')) : '',
    w.tasks.length
      ? h(
          'ul',
          {},
          w.tasks.map((t) => h('li', {}, h('code', {}, t.name), ': ', t.run.join(' '), t.args ? ' …' : '', t.about ? h('span', { class: 'muted' }, ` (${t.about})`) : '')),
        )
      : '',
  );
}

/** Whether what its agent's file holds is changed from here (#2468, #2472, #2475): its owner or an admin, with an agent that takes it. @param {Row} m */
const configHere = (m) => m.managed === true && m.tasks_here === true && managesHere(m);

/**
 * What Tools and folders lends besides the folders themselves (#439): the MCP server (one at a time), screenshots, each
 * folder's tasks and the programs marked minions may start. A tick saves at once and reaches the agent, with no new token.
 * @param {Row} m
 */
function toolsPart(m) {
  const online = m.managed === true;
  const lend = m.lend ?? { server: null, workspaces: [] };
  const edit = configHere(m);
  const folders = /** @type {Row['workspaces']} */ (m.workspaces ?? []).filter((w) => !w.adding && !w.removing);
  const found = m.found ?? [];
  // Ticked but not there now (removed from that computer, or it is offline): still shown, so it can be unticked.
  const servers = [...found, ...(lend.server && !found.some((f) => f.name === lend.server) ? [{ name: lend.server, gone: true }] : [])];
  const row = (key, ic, title, summary, ...body) => settingsRow({ icon: ic, hue: 'teal', title, summary, key: `machine-${m.id}-${key}` }, h('div', { class: 'machine-lends' }, ...body))[0];
  const old = online && managesHere(m) && m.folders_here && !m.tasks_here;
  const serverRows =
    m.managed === false
      ? [
          m.servers.includes('mcp') ? h('div', { class: 'small' }, 'MCP server: ', h('code', {}, m.command || '?'), h('span', { class: 'muted' }, ' · set on that computer')) : null,
          m.servers.includes('ws') ? tickLine(m.workspace_tools, (on) => patchMachine(m, { workspace_tools: on }, `switch workspace tools ${on ? 'on' : 'off'} for ${m.name}`, renderMachineList), 'All its folders') : null,
          h('p', { class: 'muted small' }, 'Set up before ticks: it lends what its own command line says. ', h('button', { type: 'button', class: 'link', onclick: () => newMachineToken(m) }, 'Reinstall to manage from here'), '.'),
        ]
      : [
          h('div', { class: 'muted small' }, servers.length ? 'One at a time. Minions run it on this computer, so only tick what you trust them with.' : online ? "It found no MCP server in Claude Code's config there." : 'What it finds there shows once it connects.'),
          ...servers.map((f) => [
            tickLine(
              lend.server === f.name,
              (on) => patchMachine(m, { lend: { ...(m.lend ?? lend), server: on ? f.name : null } }, `change what ${m.name} lends`, renderMachineList),
              h('code', {}, f.name),
              h('span', { class: 'muted' }, f.gone ? ` · ${online ? 'not found there now' : 'ticked'}` : f.from === 'file' ? ' · from machine-agent.json' : " · from Claude Code's config"),
            ),
            // Its servers in machine-agent.json are edited here (#2472); Claude Code's stay Claude Code's (claude mcp there).
            edit && !f.gone ? serverActs(hooks, m, f, renderMachineList) : null,
          ]),
          edit ? serverAdder(hooks, m, renderMachineList) : null,
        ];
  const word = m.managed === false ? (m.servers.includes('mcp') ? m.command || 'Set on that computer' : 'None') : (lend.server ?? 'None');
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'settings-rows mtools' },
      row('server', 'plug', 'Tool server', word, ...serverRows, m.checked?.results.length ? h('p', { class: 'muted small' }, `Last check: ${machineChecked(m)}`) : null),
      row(
        'tasks',
        'box',
        'Screenshots, tasks and programs',
        folders.length ? `Tasks in ${folders.length} folder${folders.length === 1 ? '' : 's'}` : 'What minions may run there',
        edit ? screenshotsSwitch(hooks, m) : null,
        ...folders.map((w) => h('div', { class: 'machine-found' }, h('strong', { class: 'small' }, w.name), edit ? editableFolder(hooks, m, w, renderMachineList) : workspaceDetail(w))),
        old
          ? h(
              'p',
              { class: 'cui-notice small', 'data-tone': 'info' },
              m.agent_self_update ? "Its agent changes a folder's tasks from here once it updates itself, after the next deploy. Until then they're in machine-agent.json there." : "Update its agent (Update, on its row) to change a folder's tasks from here. Until then they're in machine-agent.json there.",
            )
          : null,
        edit ? programsBlock(hooks, m, renderMachineList) : m.worker?.host ? hostPrograms(m) : null,
        online ? machineConfigHelp(false, m.folders_here === true, edit) : null,
      ),
    ),
    ...(m.problems ?? []).map((p) => h('p', { class: 'error small' }, p)),
  );
}

/** @param {boolean} on @param {(on: boolean) => void} change @param {...(Node | string)} label */
function tickLine(on, change, ...label) {
  const box = h('input', { type: 'checkbox', checked: on });
  box.onchange = () => change(box.checked);
  return h('label', { class: 'row small machine-lend-tick' }, box, h('span', {}, ...label));
}

/** A role's own settings past its schemes and limits. @param {Row} m @param {import('./types.js').MachineRoleKey} role */
function extrasOf(m, role) {
  if (role === 'tools') return toolsPart(m);
  // Its jobs block's limits and folders, from the page (#2472), as its folders' tasks are.
  return role === 'gpu' ? h('div', {}, configHere(m) ? jobsBlockLimits(hooks, m, renderMachineList) : null, m.jobs ? machineJobsSection(m) : null) : null;
}

/** What is due on a row that needs nothing else: Update an agent from before (Build 7 M2), or its CI runner agent (Build 7 M6b).
 * @param {Row} m @param {string | null} host the computer it is a VM on
 * @returns {{ say: string, button: Node, more?: Node } | null} */
function dueOn(m, host) {
  if (removing(m) || !managesHere(m)) return null;
  const b = (/** @type {() => void} */ onclick, /** @type {string} */ words) => h('button', { type: 'button', class: 'mrow-act secondary', onclick }, words);
  // A VM's is pasted inside it: run on the host, the host's agent would take the VM's row.
  if (m.update) return { say: `Its agent is an old one. Update it once${host ? `, inside ${m.name}` : ''}; from then on it updates itself.`, button: b(() => connectComputer(m, host), 'Update') };
  if (!m.runner_update) return null;
  const open = ciUpdateOpen === m.id;
  const button = b(() => ((ciUpdateOpen = open ? 0 : m.id), renderMachineList()), open ? 'Close' : 'Update CI agent');
  return { say: "Its CI runner agent is an old one and can't update itself yet.", button, more: open ? ciAgentUpdate(m) : undefined };
}
/** The machine whose CI agent update line shows under its row. */
let ciUpdateOpen = 0;

/** What the page's parts change its list with. @type {import('./machine-folders.js').Hooks} */
const hooks = { change: updateRow, put: putRow, patch: (m, fields, label) => patchMachine(m, fields, label, renderMachineList), redraw: renderMachineList };

/** This computer: the computer itself, its sign-ins and tests, its VMs, name, notes and token, then what acts on the whole of it.
 * @param {Row} m @param {string | null} host @param {boolean} [signsUp] its sign-ins show under its row's head already @returns {(Node | null)[]} */
function computerPart(m, host, signsUp = false) {
  const gone = removing(m);
  const check = h('button', { type: 'button', class: 'secondary small', disabled: !m.online || m.checking, title: m.online ? "Start its tools and list them, as a minion's turn would" : 'It is offline' }, m.checking ? 'Checking…' : 'Check now');
  check.onclick = () => checkMachine(m, check);
  const newToken = h('button', { type: 'button', class: 'secondary small', disabled: gone, title: 'Make a new token; the old one stops working and the machine disconnects', onclick: () => newMachineToken(m) }, 'New token');
  const remove = h('button', { type: 'button', class: 'secondary small', disabled: gone, onclick: () => removeMachine(m) }, gone ? 'Removing…' : 'Remove');
  const alwaysOn = h('input', { type: 'checkbox', checked: m.always_on, disabled: !managesHere(m) });
  alwaysOn.onchange = () => patchMachine(m, { always_on: alwaysOn.checked }, `mark ${m.name} as ${alwaysOn.checked ? '' : 'not '}always on`, renderMachineList);
  // The lend paste with no code (F8): it updates a Windows PC in place, keeping its token, roles and schemes.
  const update = !gone && managesHere(m) ? () => connectComputer(m, host) : null;
  const pcUpdate = m.report?.os === 'windows' && !m.update && update ? h('button', { type: 'button', class: 'secondary small', title: 'Opens the one line that updates its agent, Node and what its roles run, in place', onclick: update }, 'Update this PC') : null;
  const kv = (label, ...value) => [h('span', { class: 'muted' }, label), h('div', {}, ...value)];
  const vms = otherVms(m, live);
  return [
    h(
      'div',
      { class: 'machine-kv' },
      m.report ? kv('Computer', h('div', { class: 'small' }, reportLine(m.report))) : [],
      kv(
        'Connection',
        [m.host ?? m.worker?.host, m.online ? 'online' : m.last_seen_at ? `last seen ${ago(m.last_seen_at)}` : m.worker?.host ? 'runs only minion turns' : 'never connected', m.sessions ? `${m.sessions} in use` : ''].filter(Boolean).join(' · '),
        h('label', { class: 'row small always-on', title: 'On: offline over 5 minutes shows as Down. Off: a laptop that comes and goes shows as Away.' }, alwaysOn, h('span', {}, 'Always on')),
      ),
      m.screen ? kv('Screen', machineScreen(m.screen)) : [],
      configHere(m) && showsScreenLock(m, renderMachineList) ? kv('Screen lock', screenLockEdit(hooks, m, renderMachineList)) : [],
      m.agent_update || m.agent_self_update ? kv('Agent', agentVersion(m.agent_update ?? null)) : [],
      showsKit(m) ? kv('Test box kit', kitVersion(m.test_box?.kit ?? null)) : [],
      m.runner_agents?.length ? kv('CI agent', ...m.runner_agents.map(ciAgentVersion)) : [],
      managesHere(m) ? kv('Name', machineRename(m)) : [],
      kv('Notes', machineNotes(m)),
      tokenIsMine(m) ? kv('Token', machineTokenShow(m)) : [],
    ),
    ...(workerSetup(m, renderMachineList, signsUp) ?? []),
    m.worker ? orderLine(m, renderMachineList) : null,
    testBoxPart(m, renderMachineList, { mine: isMine(m), update }),
    m.vms?.length || vms.length
      ? h('div', { class: 'machine-vms' }, h('h4', {}, m.vms?.length === 1 && !vms.length ? 'A VM on it' : 'VMs on it'), ...(m.vms ?? []).map((vm) => rowOf(vm, m.name)), vms.length ? h('p', { class: 'muted small' }, `${m.vms?.length ? 'Also there' : 'There'}, not connected: ${vms.join(', ')}.`) : null)
      : null,
    managesHere(m) ? h('div', { class: 'row machine-buttons' }, m.runners ? null : check, pcUpdate, newToken, gone ? null : pauseButton(m, renderMachineList), remove) : null,
  ];
}

/** An old CI runner agent's update line, per OS: its install again, with the token already on that PC, so nothing else is cut off.
 * @type {Record<'windows' | 'linux', { tag: string, where: string, line: (u: string) => string }>} */
const CI_AGENT_UPDATE = {
  windows: {
    tag: 'powershell-admin',
    where: 'On that PC, open PowerShell as administrator (Run as administrator) and paste this:',
    line: (u) =>
      `$u = '${u}'; iwr "$u/ci-runner/install-runner-agent.ps1" -UseBasicParsing -OutFile "$env:TEMP\\install-runner-agent.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\install-runner-agent.ps1" -CitadelUrl $u -MachineToken (Get-Content "$env:ProgramData\\citadel-runner-agent\\machine-token" -Raw).Trim()`,
  },
  linux: {
    tag: 'wsl',
    where: "In a root shell in the CI runners' WSL distro on that PC (wsl -d citadel-ci -u root), or sudo -i on a Linux PC, paste this:",
    line: (u) => `u='${u}'; f=$(mktemp) && curl -fsSL "$u/ci-runner/install-runner-agent.sh" -o "$f" && CC_MACHINE_TOKEN=$(cat /opt/citadel-runner-agent/machine-token) bash "$f" "$u"`,
  },
};

/** The machine agent's version and where its own update stands (#2337), as the CI agent's line shows it.
 * @param {NonNullable<import('./types.js').MachineRow['agent_update']> | null} u null: connected, no report yet */
function agentVersion(u) {
  if (!u) return updateLine(toneChip('neutral', 'Checking'), '', 'It hasn’t said its version yet.');
  return updateLine(UPDATE_CHIP[u.state](), u.version, u.why ? `${u.why}.` : 'It updates itself after every deploy.');
}

/** Each update state's chip, for the agents and the test box kit alike. */
const UPDATE_CHIP = { current: () => toneChip('ok', 'Up to date'), waiting: () => toneChip('info', 'Update waiting'), updating: () => toneChip('info', 'Updating'), failed: () => toneChip('danger', 'Update failed') };

/** A chip, a version and why, on lines of their own: every state has its line, so a change of state moves nothing below it (design system: a status change moves nothing).
 * @param {Node} chip @param {string} version @param {string} why */
function updateLine(chip, version, why) {
  return h('div', { class: 'ci-agent small' }, h('div', {}, chip, version ? [' ', h('span', { class: 'ci-agent-ver' }, h('code', {}, version))] : ''), h('p', { class: 'look-prose ci-agent-why' }, why));
}

/** A Windows PC with the test box's kit: its agent says how its kit's update stands, or that the kit is from before it could (#2584).
 * @param {import('./types.js').MachineRow} m */
const showsKit = (m) => !!(m.test_box?.kit || (m.test_box?.status && m.test_box.status.state !== 'no-task'));

/** The admin-only test box kit's own update (#2584): its SYSTEM task brings it up to date with Citadel after a deploy.
 * @param {NonNullable<NonNullable<import('./types.js').MachineRow['test_box']>['kit']> | null} k */
function kitVersion(k) {
  if (!k) return updateLine(toneChip('warn', 'Can’t update itself'), '', 'Its kit is from before it could: Update this PC once, and it updates itself after every deploy from then on.');
  const next = { current: 'It updates itself after every deploy.', waiting: '', failed: 'It tries again within the hour.' }[k.state];
  return updateLine(UPDATE_CHIP[k.state](), k.version, [k.why && `${k.why}.`, next].filter(Boolean).join(' '));
}

/** Each CI runner agent's version and where its own update stands (#2310), as a toned chip and its why.
 * @param {NonNullable<import('./types.js').MachineRow['runner_agents']>[number]} r */
function ciAgentVersion(r) {
  const os = h('b', {}, r.os === 'linux' ? 'Linux' : 'Windows');
  const u = r.update;
  const row = (/** @type {(Node | string)[]} */ head, /** @type {string} */ why = '') => h('div', { class: 'ci-agent small' }, h('div', {}, ...head), why ? h('p', { class: 'look-prose ci-agent-why' }, why) : '');
  if (!r.self_update) return row([os, ' ', toneChip('warn', 'Can’t update itself')], 'Installed before it could.');
  if (!u) return row([os, ' ', toneChip('neutral', 'Checking')], 'It hasn’t said its version yet.');
  const chip = { current: toneChip('ok', 'Up to date'), waiting: toneChip('info', 'Update waiting'), updating: toneChip('info', 'Updating'), failed: toneChip('danger', 'Update failed') }[u.state];
  const behind = u.state !== 'current' && r.latest && r.latest !== u.version ? [' → ', h('code', {}, r.latest)] : [];
  return row([os, ' ', chip, ' ', h('span', { class: 'ci-agent-ver' }, h('code', {}, u.version), ...behind)], u.why ? `${u.why}.` : '');
}

/** Why an old CI runner agent wants updating (#2310), and the line for each one there.
 * @param {Row} m */
function ciAgentUpdate(m) {
  const u = (m.runner_update?.url ?? location.origin).replace(/\/$/, '');
  return h(
    'div',
    {},
    h('div', { class: 'cui-notice', 'data-tone': 'warn', role: 'status' }, h('strong', {}, 'Its CI runner agent is from before.'), ' It can’t update itself yet.', ' Run its install once more; from then on it updates itself, and its runners and token stay.'),
    (m.runner_update?.os ?? []).map((os) => [h('p', { class: 'small' }, CI_AGENT_UPDATE[os].where), markdownElement(`\`\`\`${CI_AGENT_UPDATE[os].tag}\n${CI_AGENT_UPDATE[os].line(u)}\n\`\`\``)]),
  );
}

/** Whether the viewer may relink this machine, as the server's managesMachine says: its owner, or an admin. */
const managesHere = (m) => !!account?.admin || (m.owner_id !== null && m.owner_id === account?.id);

/** Whether the viewer may show this machine's token (#1355): its owner's alone (Cara, 2026-11-20, "Only its owner"; every machine has one, #2184). */
const tokenIsMine = (m) => m.owner_id === account?.id;

/** Tokens shown on this page, by machine id, so a redraw from the live list keeps one open until Hide or leaving the page. */
const shownTokens = new Map();

/** Its token again, to set up another tool on that computer without a relink (#1355). */
function machineTokenShow(m) {
  if (!m.token_showable) return h('p', { class: 'cui-notice machine-token-old', 'data-tone': 'info' }, "Linked before Citadel kept tokens, so it can't be shown. New token replaces the one ", h('strong', {}, m.name), ' uses now (paste the new setup line on it once); from then on it can be shown here.');
  const fetchToken = async () => shownTokens.get(m.id) ?? (await api(`api/machines/${m.id}/token`)).token;
  const shown = shownTokens.get(m.id);
  const value = h('code', { class: 'machine-token-value' }, shown ?? `ccm_${m.id}_${'•'.repeat(43)}`); // as long as the real one, so Show wraps it the same and the buttons stay put
  const show = h('button', { type: 'button', class: 'secondary small' }, shown ? 'Hide' : 'Show');
  show.onclick = async () => {
    if (shownTokens.delete(m.id)) return renderMachineList();
    const token = await fetchToken().catch((err) => toast(`Couldn't show the token: ${err.message}`) ?? null);
    if (token) shownTokens.set(m.id, token);
    renderMachineList();
  };
  const copy = h('button', { type: 'button', class: 'secondary small' }, 'Copy');
  copy.onclick = async () => {
    const token = await fetchToken().catch((err) => toast(`Couldn't copy the token: ${err.message}`) ?? null);
    if (token) toast((await copyText(token)) ? 'Token copied' : "Couldn't copy");
  };
  return h('div', { class: 'machine-token' }, value, h('div', { class: 'row' }, show, copy), h('p', { class: 'small muted' }, 'Use it to connect another tool on that computer; tools already connected keep working. Keep it out of chats.'));
}

/** Its name, which its owner changes here: a VM's row links to its Hyper-V VM by name (Build 10 H4), and a CI runner host's row (H6) keeps the host's.
 * @param {import('./types.js').MachineRow} m */
function machineRename(m) {
  const name = h('input', { value: m.name, maxlength: 30, pattern: '[a-z0-9][a-z0-9\\-]*', 'aria-label': `${m.name}'s name`, autocomplete: 'off', class: 'machine-rename' });
  const save = h('button', { type: 'button', class: 'secondary small' }, 'Rename');
  save.onclick = () => {
    const to = name.value.trim().toLowerCase();
    if (to && to !== m.name) patchMachine(m, { name: to }, `rename ${m.name}`, renderMachineList);
  };
  return h('div', { class: 'row machine-connect-name' }, name, save);
}

/** A machine's notes for minions: a collapsed editor that keeps an open draft through re-renders. */
function machineNotes(m) {
  const notes = h('textarea', { rows: 4, maxlength: 2000, placeholder: 'What minions should know: never restart it, where the repo is cloned, what to check first…' });
  notes.value = m.notes ?? '';
  const saved = h('span', { class: 'muted small', role: 'status' });
  const summary = h('summary', {});
  const summarize = (text) => {
    summary.textContent = text ? text.split('\n')[0] : 'Add notes for minions';
  };
  summarize(m.notes);
  const save = h('button', { type: 'button', class: 'small' }, 'Save notes');
  // The field keeps what was typed either way; a refusal only says it isn't saved.
  save.onclick = () =>
    patchMachine(m, { notes: notes.value }, `save the notes on ${m.name}`, (ok, x) => {
      summarize(x.notes);
      saved.textContent = ok ? 'Saved; minions get them from their next turn.' : 'Not saved.';
    });
  notes.addEventListener('input', () => {
    saved.textContent = '';
  });
  // Keep an open notes editor open (and its draft) when the list re-renders for a status change.
  const old = /** @type {HTMLDetailsElement | null} */ (document.querySelector(`.machine-notes[data-id="${m.id}"]`));
  const editing = old?.open;
  if (editing) notes.value = /** @type {HTMLTextAreaElement} */ (old.querySelector('textarea')).value;
  return h('details', { class: 'machine-notes', 'data-id': m.id, open: editing }, summary, notes, h('div', { class: 'row' }, save, saved));
}

/**
 * Change a machine's fields at once and PATCH them behind; shown(ok, machine) redraws what shows them. A refusal
 * puts the old values back, unless a later change replaced them; the server's broadcast then has the last word.
 */
function patchMachine(m, fields, label, shown) {
  const now = () => rowNow(m);
  const was = Object.fromEntries(Object.keys(fields).map((k) => [k, now()[k]]));
  const set = (vals, ok) => shown(ok, Object.assign(now(), vals));
  optimistic({
    key: `machine:${m.id}`,
    sets: `machine:${m.id}:${Object.keys(fields)}`,
    apply: () => set(fields, true),
    send: () => api(`api/machines/${m.id}`, { method: 'PATCH', body: fields }),
    undo: () => Object.entries(fields).every(([k, v]) => now()[k] === v) && set(was, false), // unless a later change replaced them
    label,
  });
}
