// Connect a computer (Build 7 M2, specs/machine-connections.md section 2): one button, a panel with the OS guessed
// from this browser, and one tagged command carrying a join code (one use, 15 minutes). The panel watches the code:
// once the PC's agent swaps it and connects, it turns to Connected with what the PC reported, named from its
// hostname, which can be changed here. An agent from before reports nothing: its row's Update opens the same panel
// for that row.
/** @import { MachineJoin, MachineJoinLook, MachineReport, MachineRole, MachineRow } from './types.js' */
import { account, api, h, view } from './base.js';
import { toneChip } from './look.js';
import { roleFields } from './machine-card.js';
import { SHARED_ROLES } from './machine-health.js';
import { cannot, changeRole, standing } from './machine-role-cards.js';
import { lendLine, machineJoinPosix } from './machine-setup.js';
import { adminFor, press, setupPart } from './role-setup-card.js';
import { lastRun, SETUP_ROLES } from './role-setup.js';
import { testBoxPart } from './test-box-part.js';
import { openDialog } from './ui/dialog.js';
import { markdownElement } from './ui/markdown.js';
import { toast } from './ui/status.js';

const OSES = [
  // The lend paste (friends' PCs F8): nothing to install first, and one admin prompt of its own.
  { os: 'windows', tab: 'Windows', tag: 'powershell', where: 'Open PowerShell on that PC (Start, type PowerShell; not as administrator) and paste this one line. It gets what it needs itself and asks Windows for admin once: press Yes.' },
  { os: 'linux', tab: 'Linux', tag: 'bash', where: 'Open a terminal on that PC (no sudo) and paste this. It needs Node 18 or newer.' },
  { os: 'macos', tab: 'macOS', tag: 'bash', where: 'Open Terminal on the Mac (no sudo) and paste this. It needs Node 18 or newer.', note: 'A Mac lends tools and folders only: CI runners, Minion turns and the Windows screen need Windows or Linux.' },
];

/**
 * This browser's kind of computer; a phone or anything unknown gets Windows, the usual PC.
 * @param {string} [platform]
 * @param {string} [agent]
 * @returns {'windows' | 'linux' | 'macos'}
 */
export function guessJoinOs(platform = /** @type {Navigator & { userAgentData?: { platform?: string } }} */ (globalThis.navigator)?.userAgentData?.platform || globalThis.navigator?.platform || '', agent = globalThis.navigator?.userAgent ?? '') {
  if (/android|iphone|ipad/i.test(`${platform} ${agent}`)) return 'windows';
  if (/mac/i.test(platform)) return 'macos';
  return /linux|x11|cros/i.test(platform) ? 'linux' : 'windows';
}

/**
 * What a PC reported, in one line: "Windows 11, 32 threads, 64 GB, RTX 4080, WSL 2.3.26".
 * @param {MachineReport | null | undefined} r
 */
export function reportLine(r) {
  if (!r) return '';
  /** @param {number} n */
  const gb = (n) => `${n >= 10 ? Math.round(n) : n} GB`;
  return [
    r.os_name || r.os,
    r.threads ? `${r.threads} threads` : '',
    r.memory_gb ? gb(r.memory_gb) : '',
    r.disk_free_gb != null ? `${gb(r.disk_free_gb)} free` : '',
    r.gpu ?? '',
    r.wsl ? (r.wsl.present ? `WSL ${r.wsl.version ?? ''} ready`.replace('  ', ' ') : 'no WSL') : r.in_wsl ? 'inside WSL' : '',
    r.os === 'windows' && r.screen === false ? 'no one signed in' : '',
    r.admin ? 'admin available' : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** @param {number} at */
const when = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** @typedef {{ key: string, state: 'running' | 'ok' | 'warn' | 'fail', text: string }} LendStep */
/** @typedef {{ steps: LendStep[], done: boolean, resume: boolean, update: boolean, app?: boolean, at: number }} LendProgress */
/** The roles that need WSL running on a Windows PC: after a WSL install they wait for the restart, and the paste's run at sign-in sets them up (F8). */
export const AFTER_RESTART = ['builds', 'gpu', 'turns'];
/** The paste ended on WSL's restart: what needs WSL sets up after it, by itself. @param {LendProgress | null | undefined} p */
export const waitsOnRestart = (p) => !!p?.done && p.steps.at(-1)?.key === 'restart';

/**
 * What the lend paste said on the PC, step by step, as it runs (F8): a list with each step's mark in its tone.
 * @param {LendProgress | null | undefined} p
 */
export function lendSteps(p) {
  if (!p?.steps.length) return '';
  const mark = { ok: '✓', warn: '↻', fail: '✕', running: '…' };
  const list = h(
    'ul',
    { class: 'machine-lend-steps', 'aria-label': 'What the paste did on that PC', 'aria-live': 'polite' },
    p.steps.map((s) => h('li', { 'data-state': s.state }, h('span', { class: 'machine-lend-mark', 'aria-hidden': 'true' }, mark[s.state]), h('span', {}, s.text))),
  );
  if (!p.done) return list;
  // Once it's done the list collapses to its count, so what comes next (a pick, the roles) stays in view; a failed one stays open.
  /** @param {LendStep['state']} s */
  const n = (s) => p.steps.filter((x) => x.state === s).length;
  const [tone, word] = n('fail') ? ['danger', `${n('fail')} failed`] : n('warn') ? ['warn', `${n('warn')} to finish after a restart`] : ['ok', 'All done'];
  return h('details', { class: 'machine-lend-collapsed', open: !!n('fail') }, h('summary', {}, 'What the paste did on that PC ', toneChip(tone, word)), list);
}

/**
 * Watch a machine's lend paste: GET api/machines/:id/lend each 2 s while `alive()`, calling `on` when it changes.
 * @param {number} id
 * @param {(r: { agent_url: string, name: string, progress: LendProgress | null }) => void} on
 * @param {() => boolean} alive
 */
function watchLend(id, on, alive) {
  let seen = '';
  const look = () => {
    if (!alive()) return clearInterval(timer);
    api(`api/machines/${id}/lend`)
      .then((/** @type {{ agent_url: string, name: string, progress: LendProgress | null }} */ r) => {
        const now = JSON.stringify(r);
        if (now === seen || !alive()) return;
        seen = now;
        on(r);
      })
      .catch(() => {}); // the next look tries again
  };
  const timer = setInterval(look, 2000);
  look();
  return () => clearInterval(timer);
}

/**
 * The panel, drawn into `el`. machine: an Update of that row (an agent from before); none: a new computer.
 * onDone runs when it is closed. wizard: step 1 of the Connect wizard, which has its own title and close, and hears
 * each change of state through onState.
 * @param {HTMLElement} el
 * inside: the computer a VM runs on (Build 10 H4), so its Update says to paste it in the VM, not on that computer.
 * onLend: what the lend paste says on that PC (F8), as it changes.
 * @param {{ machine?: (Pick<MachineRow, 'id' | 'name'> & { report?: MachineReport | null }) | null, inside?: string | null, onDone?: () => void, wizard?: boolean, onState?: (state: string, got: MachineRow | null) => void, onLend?: (p: LendProgress | null) => void }} [opts]
 */
export function openConnectPanel(el, { machine = null, inside = null, onDone = () => {}, wizard = false, onState = () => {}, onLend = () => {} } = {}) {
  /** @type {{ os: string, join: MachineJoin | null, state: string, got: MachineRow | null, timer: ReturnType<typeof setInterval> | 0, failed: string, refused: string, closed?: boolean, lend: LendProgress | null, watching: number | null }} */
  const st = { os: machine?.report?.os ?? guessJoinOs(), join: null, state: 'making', got: null, timer: 0, failed: '', refused: '', lend: null, watching: null };
  /** Watch the lend paste's steps on machine `id`, once. @param {number} id */
  const watch = (id) => {
    if (st.watching === id) return;
    st.watching = id;
    watchLend(
      id,
      (r) => {
        st.lend = r.progress;
        onLend(st.lend);
        draw();
      },
      () => !st.closed && el.isConnected,
    );
  };
  /** @param {{ quiet?: boolean }} [opts] */
  const close = ({ quiet = false } = {}) => {
    clearInterval(st.timer || undefined);
    st.closed = true;
    if (quiet) return;
    el.replaceChildren();
    onDone();
  };
  const make = () => {
    st.join = null;
    st.state = 'making';
    st.failed = '';
    draw();
    api(machine ? `api/machines/${machine.id}/join` : 'api/machines/joins', { method: 'POST' })
      .then((/** @type {MachineJoin} */ j) => {
        if (st.closed) return;
        st.join = j;
        st.state = 'waiting';
        draw();
        clearInterval(st.timer || undefined);
        st.timer = setInterval(look, 2000);
      })
      .catch((err) => {
        if (st.closed) return;
        st.state = 'failed';
        st.failed = err.message;
        draw();
      });
  };
  const look = () => {
    if (!el.isConnected) return clearInterval(st.timer || undefined);
    api(`api/machines/joins/${/** @type {MachineJoin} */ (st.join).id}`)
      .then((/** @type {MachineJoinLook} */ r) => {
        if (st.closed) return; // a look already on its way when the panel closed
        if (r.state === st.state && JSON.stringify(r.machine?.report) === JSON.stringify(st.got?.report)) return;
        st.state = r.state;
        st.got = r.machine;
        st.refused = r.refused ?? '';
        if (st.got) watch(st.got.id);
        if (r.state === 'connected' || r.state === 'expired' || r.state === 'refused') clearInterval(st.timer || undefined);
        draw();
      })
      .catch(() => {}); // the next look tries again
  };
  const draw = () => {
    const way = /** @type {(typeof OSES)[number]} */ (OSES.find((w) => w.os === st.os)); // st.os is always one of them
    // Windows gets the lend paste (F8): a new PC's carries its code, an update's only its name, as its token stays on the PC.
    const command = st.join && (st.os !== 'windows' ? machineJoinPosix(st.join.agent_url, st.join.code) : lendLine(st.join.agent_url, machine ? `/lend/pc/${machine.name}` : `/lend/${st.join.code}`));
    const done = st.state === 'connected';
    el.replaceChildren(
      h(
        'div',
        { class: 'machine-setup machine-connect', role: 'region', 'aria-label': machine ? `Update ${machine.name}` : 'Connect a computer' },
        wizard ? null : h('div', { class: 'row' }, h('strong', {}, machine ? `Update ${machine.name}` : 'Connect a computer'), h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'secondary small', onclick: () => close() }, done ? 'Done' : 'Close')),
        done ? connected() : steps(way, command),
      ),
    );
    onState(st.state, st.got);
  };
  /** @param {(typeof OSES)[number]} way @param {string | null} command */
  const steps = (way, command) => [
    // A refused code is spent: its line goes, so nobody copies it again.
    ...(st.state === 'refused' ? [lendSteps(st.lend), status()] : pasteParts(way, command)),
  ];
  /** @param {(typeof OSES)[number]} way @param {string | null} command */
  const pasteParts = (way, command) => [
    h(
      'div',
      { class: 'row machine-setup-ways' },
      h(
        'div',
        { class: 'row', role: 'group', 'aria-label': 'Which computer' },
        OSES.map((w) =>
          h(
            'button',
            {
              type: 'button',
              class: `chip${w.os === st.os ? ' on' : ''}`,
              'aria-pressed': String(w.os === st.os),
              onclick: () => {
                st.os = w.os;
                draw();
              },
            },
            w.tab,
          ),
        ),
      ),
    ),
    machine && st.os === 'windows'
      ? h('p', { class: 'small' }, `This updates ${machine.name} in place: its agent, its start at boot, its Node and what each of its roles runs. It keeps its token, roles, schemes and caps.`)
      : machine
        ? h('p', { class: 'small' }, `This replaces the agent on ${machine.name}: it keeps its name and what it lends. It's the last time: the new agent updates itself after every deploy.`)
        : '',
    machine && inside ? h('div', { class: 'cui-notice', 'data-tone': 'warn' }, `${machine.name} is a VM on ${inside}: paste this inside the VM, not on ${inside}, or ${inside}'s agent takes the VM's place.`) : '',
    h('p', { class: 'small' }, way.where),
    command ? markdownElement(`\`\`\`${way.tag}\n${command}\n\`\`\``) : h('pre', { class: 'muted' }, st.state === 'failed' ? 'No code yet.' : 'Making a code…'),
    way.note ? h('p', { class: 'small muted' }, way.note) : '',
    lendSteps(st.lend),
    status(),
  ];
  // Where the code stands, as a toned notice (Citadel's look: a status is never a bare grey sentence).
  const status = () => {
    /** @param {string} label */
    const again = (label) => h('button', { type: 'button', class: 'secondary small', onclick: make }, label);
    /** @param {string} tone @param {...(string | HTMLElement)} kids */
    const notice = (tone, ...kids) => h('div', { class: 'cui-notice machine-connect-status', 'data-tone': tone, role: 'status' }, ...kids);
    if (st.state === 'failed') return notice('danger', h('span', {}, `Couldn't make a code: ${st.failed} `), again('Try again'));
    if (st.state === 'making') return '';
    // The server's words are for the terminal too: their "press Connect a computer" is the New code button here.
    if (st.state === 'refused') return [notice('danger', h('strong', {}, 'The computer was refused. '), `${st.refused.replace(/: press Connect a computer\b.*$/, '')}.`), h('div', { class: 'row' }, h('button', { type: 'button', onclick: make }, 'New code'))];
    const lent = st.lend?.done ? st.lend.steps.at(-1) : null;
    if (lent) return notice(lent.state === 'ok' ? 'ok' : lent.state === 'fail' ? 'danger' : 'warn', h('strong', {}, lent.text));
    // An update's paste needs no code, so a code running out unused doesn't hide what it says.
    if (machine && st.os === 'windows') return notice('info', h('strong', {}, st.lend ? `Running on ${machine.name}…` : `Waiting for the paste on ${machine.name}…`));
    if (st.state === 'expired') return notice('warn', h('span', {}, 'This code ran out before a computer used it. '), again('New code'));
    if (st.state === 'joined') return notice('info', h('strong', {}, `It took the code${st.got ? ` as ${st.got.name}` : ''}`), ': waiting for its agent to connect…');
    return [
      notice('info', h('strong', {}, 'Waiting for the computer…')),
      h('p', { class: 'small muted' }, `The code works once, until ${when(/** @type {MachineJoin} */ (st.join).expires_at)}. ${st.os === 'windows' ? 'Windows asks for admin once, for Git, WSL and the CI runner: press Yes.' : 'It installs the agent as a service of your own and needs no admin.'}`),
    ];
  };
  const connected = () => {
    const m = /** @type {MachineRow} */ (st.got);
    const name = h('input', { value: m.name, maxlength: 30, pattern: '[a-z0-9][a-z0-9\\-]*', 'aria-label': 'Its name', autocomplete: 'off' });
    const save = h('button', { type: 'button', class: 'secondary small' }, 'Rename');
    const rename = () => {
      const to = name.value.trim().toLowerCase();
      if (!to || to === m.name) return;
      const was = m.name;
      m.name = to; // shown at once; a refusal puts it back
      draw();
      api(`api/machines/${m.id}`, { method: 'PATCH', body: { name: to } }).catch((err) => {
        m.name = was;
        draw();
        toast(`Couldn't rename ${was}: ${err.message}`, { tone: 'danger', action: { label: 'Retry', run: rename } });
      });
    };
    save.onclick = rename;
    return [
      h('p', { class: 'cui-notice', 'data-tone': 'ok', role: 'status' }, h('strong', {}, `Connected: ${m.name}`), m.report ? `, ${reportLine(m.report)}` : ''),
      h('div', { class: 'row machine-connect-name' }, h('label', { class: 'small' }, 'Name ', name), save),
      wizard ? null : h('p', { class: 'small muted' }, 'Its line below shows what it found there. Switch on what it should lend from there.'),
      lendSteps(st.lend),
    ];
  };
  make();
  if (machine) watch(machine.id);
  return { close };
}

/** The open wizard's redraw, for the page's machines updates (a role's set-up steps move as its PC reports). @type {(() => void) | null} */
let wizardDraw = null;
/** Redraw the open Connect wizard, if any. */
export const connectWizardRedraw = () => wizardDraw?.();

/** @type {{ v: 'both' | 'me' | 'us', title: string, line: string }[]} */
const USES = [
  { v: 'both', title: 'Both', line: 'Your turns plus sharing' },
  { v: 'me', title: 'Just me', line: 'Your own worker pool' },
  { v: 'us', title: 'My schemes', line: 'CI, builds, tests, GPU' },
];

/**
 * The roles Citadel picks for a new computer from what it found and what it's for: Minion turns for me, every shared role it
 * can do for my schemes but the screen, which a friend switches on themselves (F8: a lent PC's screen is off by default).
 * @template {{ role: string }} R
 * @param {{ roles?: R[] }} m
 * @param {'both' | 'me' | 'us'} use
 * @param {(r: R) => string | null} why why it can't do a role, or null
 * @returns {R[]}
 */
export function pickRoles(m, use, why) {
  const keys = [...(use === 'us' ? [] : ['turns']), ...(use === 'me' ? [] : SHARED_ROLES.filter((k) => k !== 'screen'))];
  return keys.flatMap((k) => {
    const r = m.roles?.find((x) => x.role === k);
    return r && !why(r) ? [r] : [];
  });
}

/**
 * Connect a computer (Build 10 H3, take B's wizard): one modal, a bottom sheet on a phone, in 3 steps. 1 paste one line
 * (the join panel above); 2 what it's for: Both, Just me or My schemes, with the roles Citadel picked from what it found;
 * 3 set up: each role's live steps, and an administrator paste where one needs it (role-setup-card.js, M4's).
 * @param {{ redraw?: () => void }} [opts] the page's redraw, once roles are switched on
 */
export function openConnectWizard({ redraw = () => {} } = {}) {
  /** @type {{ state: string, got: MachineRow | null, use: 'both' | 'me' | 'us', setting: MachineRole[] | null, queue: MachineRole[], lend: LendProgress | null, sending: object | null }} */
  const st = { state: 'making', got: null, use: 'both', setting: null, queue: [], lend: null, sending: null };
  /** A role the paste's run after the WSL restart sets up, not this Set up (F8). @param {MachineRole} r */
  const afterRestart = (r) => waitsOnRestart(st.lend) && AFTER_RESTART.includes(r.role);
  const panel = h('div', { class: 'machine-wizard-panel' });
  const rest = h('div', { class: 'machine-wizard-rest' });
  const bar = h('ol', { class: 'machine-wizard-steps', 'aria-label': 'Steps' });
  const done = h('button', { type: 'button', class: 'secondary small machine-wizard-close' }, 'Cancel');
  /** The newest view of the new computer: the page's, once it has it. */
  const now = () => /** @type {MachineRow | null} */ ((st.got && /** @type {MachineRow[] | undefined} */ (view?.machines)?.find((x) => x.id === st.got?.id)) ?? st.got);
  const draw = () => {
    const step = st.setting ? 2 : st.state === 'connected' ? 1 : 0;
    bar.replaceChildren(...['Paste one line', "What it's for", 'Set up'].map((t, i) => h('li', { 'data-state': i < step ? 'done' : i === step ? 'now' : 'todo', 'aria-current': i === step ? 'step' : null }, h('span', { class: 'machine-wizard-n' }, i < step ? '✓' : String(i + 1)), t)));
    done.textContent = step === 2 ? 'Done' : 'Cancel';
    panel.hidden = step === 2;
    rest.replaceChildren(...(step === 1 ? purpose() : step === 2 ? setting() : []));
    if (step === 2) next();
  };
  // A PC runs one Set up at a time (src/role-setup.ts): the next starts once the last one's run is done.
  const next = () => {
    const m = now();
    // A role already setting up (pressed on its card first) is under way: it leaves the queue.
    st.queue = st.queue.filter((q) => lastRun(m?.roles?.find((x) => x.role === q.role))?.done !== null && !afterRestart(q));
    // The lend paste's admin step installs what the roles' own would (F8): Set up waits for it, so they don't ask twice.
    if (st.lend && !st.lend.done) return;
    // Until Citadel has the last press, a refresh sent before it shows that role idle: wait, or the next is refused as "still running".
    if (!m || !st.queue.length || st.sending || m.roles?.some((x) => lastRun(x)?.done === null)) return;
    const mine = {};
    const free = () => {
      if (st.sending !== mine) return;
      st.sending = null;
      draw();
    };
    st.sending = mine;
    press(m, /** @type {MachineRole} */ (st.queue.shift()), 'setup', draw).then(free, free);
    setTimeout(free, 15_000); // a refused press waits on its toast's Retry: the queue doesn't
  };
  const purpose = () => {
    const m = /** @type {MachineRow} */ (now());
    const picks = pickRoles(m, st.use, (r) => cannot(m, r));
    const go = h('button', { type: 'button', disabled: !picks.length, title: picks.length ? undefined : 'It can’t do any of these: pick another' }, 'Set it up');
    go.onclick = () => {
      st.setting = picks;
      st.queue = [];
      draw();
      // Each role goes on (lent to every scheme you're in), then joins the Set up queue once its switch is saved (a
      // Retry from its toast included); one that fails stays off, with its toast, and the rest go on without it.
      for (const r of picks)
        (r.on ? Promise.resolve() : changeRole(m, r.role, roleFields(r.role, true, m.owner_id === account?.id), `switch ${r.name} on on ${m.name}`, () => (redraw(), draw()), { on: true })).then(
          () => {
            if (!SETUP_ROLES.includes(r.role)) return;
            st.queue.push(r);
            st.queue.sort((a, b) => picks.indexOf(a) - picks.indexOf(b));
            draw();
          },
          () => {},
        );
    };
    return [
      h('b', {}, "What's it for?"),
      h(
        'div',
        { class: 'machine-wizard-use', role: 'group', 'aria-label': "What it's for" },
        USES.map((u) => h('button', { type: 'button', 'aria-pressed': String(st.use === u.v), onclick: () => ((st.use = u.v), draw()) }, h('b', {}, u.title), h('span', { class: 'muted small' }, u.line))),
      ),
      h('p', { class: 'small muted' }, picks.length ? `Citadel picks the roles from what it found: ${picks.map((r) => r.name).join(', ')}. You can change each later in its row.` : 'It can’t do any of these roles, from what it found.'),
      h('div', { class: 'row machine-wizard-go' }, h('span', { class: 'spacer' }), go),
    ];
  };
  const setting = () => {
    const m = /** @type {MachineRow} */ (now());
    // The agent's one elevate script holds every role's administrator step (H2): its paste shows once, on the first role.
    const pasted = new Set();
    const roles = (st.setting ?? []).map((was) => m.roles?.find((x) => x.role === was.role) ?? was);
    // Lent: every role it set up passed, the CI runner's real first job (F9) included.
    const lent = roles.length > 0 && roles.every((r) => !SETUP_ROLES.includes(r.role) || lastRun(r)?.ok === true);
    return [
      lent
        ? h('p', { class: 'cui-notice machine-wizard-lent', 'data-tone': 'ok', role: 'status' }, h('strong', {}, 'Lent!'), ` ${m.name} is in the pool: its schemes' jobs can run there now.`)
        : h('p', { class: 'small' }, `Setting up ${m.name}. Each role's steps show here as its PC does them; you can close this and follow them in its row.`),
      st.lend && !st.lend.done ? h('p', { class: 'cui-notice', 'data-tone': 'info' }, h('strong', {}, 'Waiting for the paste'), ': Set up starts once its admin step is done on that PC.') : '',
      lendSteps(st.lend),
      ...roles.map((r) => {
        const s = standing(m, r);
        if (afterRestart(r) && lastRun(r)?.ok !== true)
          return h(
            'section',
            { class: 'machine-wizard-role', 'data-role': r.role },
            h('div', { class: 'row' }, h('b', {}, r.name), h('span', { class: 'spacer' }), toneChip('info', 'After the restart')),
            h('p', { class: 'muted small' }, `It needs WSL, which needs ${m.name} to restart first. Restart it and sign in: the paste carries on by itself and sets this up.`),
          );
        // Queued behind another role's Set up: it says so, with no button to start a second one at once.
        if (st.queue.some((q) => q.role === r.role) && lastRun(r)?.done !== null)
          return h(
            'section',
            { class: 'machine-wizard-role', 'data-role': r.role },
            h('div', { class: 'row' }, h('b', {}, r.name), h('span', { class: 'spacer' }), toneChip('neutral', 'Waits its turn')),
            h('p', { class: 'muted small' }, 'Its Set up starts once the one before it is done: a computer sets up one role at a time.'),
          );
        const cmd = adminFor(m, r);
        const admin = !cmd || !pasted.has(cmd);
        if (cmd) pasted.add(cmd);
        // Once it has a run, its Set up part's own chip says where it stands: a second one here would only disagree.
        return h('section', { class: 'machine-wizard-role', 'data-role': r.role }, h('div', { class: 'row' }, h('b', {}, r.name), h('span', { class: 'spacer' }), lastRun(r) ? '' : toneChip(s.tone, s.text)), setupPart(m, r, draw, { admin }));
      }),
      // F10: a test box too, if they like, once the paste is done (its admin step installs what makes one).
      ...(st.lend?.done ? [testBoxPart(m, draw, { open: true, mine: true }) ?? ''] : []),
    ];
  };
  let conn = /** @type {{ close: (o?: { quiet?: boolean }) => void } | null} */ (null);
  const dialog = openDialog({
    title: 'Connect a computer',
    className: 'machine-wizard',
    body: [bar, panel, rest, h('div', { class: 'row machine-wizard-foot' }, h('span', { class: 'spacer' }), done)],
    onClose: () => {
      conn?.close({ quiet: true });
      wizardDraw = null;
    },
  });
  done.onclick = () => dialog.close();
  wizardDraw = draw;
  conn = openConnectPanel(panel, {
    wizard: true,
    onLend: (p) => {
      st.lend = p;
      draw();
    },
    onState: (state, got) => {
      const was = st.state;
      st.state = state;
      st.got = got;
      if (state !== was || state === 'connected') draw();
    },
  });
  draw();
  return dialog;
}
