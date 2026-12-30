// A role's Set up and Test on its card (Build 7 M4, src/role-setup.ts): the buttons, each step's line as it runs, the
// one administrator command a step needs, and the green tick with its report. The run comes back in the role's
// setup.run on the machines broadcast; a press shows at once, with its request behind (ui/optimistic.js).
/** @import { MachineRole, MachineRow, SetupRun } from './types.js' */
import { account, ago, api, h, pacificStamp } from './base.js';
import { toneChip } from './look.js';
import { rowNow } from './machine-rows.js';
import { machineSetupRunnerAgent, machineSetupRunnerAgentLinux } from './machine-setup.js';
import { adminCommand, lastRun, SETUP_ROLES } from './role-setup.js';
import { markdownElement } from './ui/markdown.js';
import { optimistic } from './ui/optimistic.js';

/** @type {Record<SetupRun['steps'][number]['state'], string>} */
const MARK = { waiting: '○', running: '', ok: '✓', fail: '✕' };
/** @type {Record<SetupRun['steps'][number]['state'], string>} */
const STATE_WORD = { waiting: 'not run yet', running: 'running', ok: 'passed', fail: 'failed' };
/** @param {string | null} tag @param {string} command */
const shell = (tag, command) => markdownElement(`\`\`\`${tag}\n${command}\n\`\`\``);
/** What Set up does there, in one line, before it is pressed. @type {Record<string, string>} */
const ABOUT = {
  tools: 'Checks each MCP server and folder ticked here answers, and lists their tools.',
  screen: 'Turns screenshots on in its machine-agent.json, then takes a screenshot and opens and closes Notepad.',
  turns: 'Installs the worker (a WSL distro of its own on Windows), then runs its self-test.',
  gpu: 'Checks the GPU, podman and NVIDIA’s container toolkit, turns GPU jobs on, then runs nvidia-smi in a container.',
  builds: 'Checks podman (on Windows, in the citadel-workers WSL distro that Minion turns set up), pulls Citadel’s Android, Node and Rust build images, makes their cache volumes, then builds a hello-world APK in the Android image.',
  ci: 'Shows the command that installs the CI runner agent (as administrator; on Windows, the Linux one in WSL too), waits for it to join this row, then tests it. Each scheme ticked here gets its runner here by itself when its CI first needs one.',
};

/** The row's token and address for the runner agent's install, by machine id: asked once a Set up shows it. @type {Map<number, { token?: string, url?: string, failed?: string }>} */
const installs = new Map();

/** Its token was replaced: the install lines are asked for again with the new one. @param {number} id */
export function forgetRunnerInstall(id) {
  installs.delete(id);
}

/** CI's Set up: the runner agent's install lines with this row's token (one per OS this PC runs CI for), until it connects. @param {MachineRow} m @param {() => void} redraw */
export function runnerInstall(m, redraw) {
  const got = installs.get(m.id);
  if (!got) {
    const mine = {};
    installs.set(m.id, mine);
    // A token replaced meanwhile took this entry out: its late answer is the old token and is dropped.
    const keep = (/** @type {{ token?: string, url?: string, failed?: string }} */ v) => installs.get(m.id) === mine && installs.set(m.id, v);
    api(`api/machines/${m.id}/token`)
      .then((/** @type {{ token: string, agent_url: string }} */ r) => keep({ token: r.token, url: r.agent_url }))
      .catch((/** @type {Error} */ err) => keep({ failed: err.message }))
      .finally(redraw);
  }
  if (got?.failed) return h('p', { class: 'cui-notice', 'data-tone': 'danger' }, `Couldn't get the install command: ${got.failed} `, h('button', { type: 'button', class: 'secondary small', onclick: () => (installs.delete(m.id), redraw()) }, 'Try again'));
  if (!got?.token || !got.url) return h('p', { class: 'muted small' }, 'Getting the install command…');
  const { token, url } = got;
  /** @param {string} tag @param {string} line */
  const block = (tag, line) => markdownElement(`\`\`\`${tag}\n${line}\n\`\`\``);
  const linux = m.report?.os === 'linux';
  return h(
    'div',
    { class: 'role-setup-admin' },
    linux ? null : [h('p', { class: 'small' }, '1. Windows jobs: on that PC, open PowerShell as administrator and paste this.'), block('powershell-admin', machineSetupRunnerAgent(url, token))],
    linux
      ? null
      : [
          h('p', { class: 'small' }, '2. Linux jobs too (optional): their runners run in a WSL distro of their own (the CI runner guide\'s "Linux runners in WSL" has more). In a normal PowerShell, make it once:'),
          block('powershell', 'wsl --install Ubuntu-24.04 --name citadel-ci'),
          h('p', { class: 'small' }, 'If it answers "Changes will not be effective until the system is rebooted", restart the PC and run that same line again: the first run only turns WSL on, and the second makes the distro.'),
          h('p', { class: 'small' }, "That run opens Ubuntu's first-run prompt for a username (any will do): then type exit. On WSL 3.0.2 or later (wsl --version says), make its disk sparse, so what Citadel deletes in there goes back to the drive (older WSL refuses it: skip it):"),
          block('powershell', 'wsl --terminate citadel-ci; wsl --manage citadel-ci --set-sparse true'),
          h('p', { class: 'small' }, 'Then open a root shell in the distro:'),
          block('powershell', 'wsl -d citadel-ci -u root'),
        ],
    h('p', { class: 'small' }, linux ? 'On that PC, in a root shell (sudo -i), paste this.' : '3. In that root shell, paste this.'),
    block(linux ? 'bash' : 'wsl', machineSetupRunnerAgentLinux(url, token)),
  );
}

/** Who presses it: its owner alone (the server's rule; every machine has one, #2184). @param {MachineRow} m */
const presses = (m) => m.owner_id === account?.id;
/** @param {MachineRow} m @param {string} role */
const runOf = (m, role) => lastRun(rowNow(m).roles?.find((r) => r.role === role));

/** The run shows at once; the promise settles once Citadel has the request (or a Retry of it). @param {MachineRow} m @param {MachineRole} r @param {'setup' | 'test'} kind @param {() => void} redraw @returns {Promise<unknown>} */
export function press(m, r, kind, redraw) {
  const role = rowNow(m).roles?.find((x) => x.role === r.role);
  const was = role?.setup ?? null;
  /** @param {MachineRole['setup']} setup */
  const set = (setup) => {
    const now = rowNow(m).roles?.find((x) => x.role === r.role);
    if (now) now.setup = setup;
    redraw();
  };
  return optimistic({
    key: `role-setup:${m.id}`,
    apply: () => set({ ...(was ?? {}), run: { id: '', role: /** @type {SetupRun['role']} */ (r.role), kind, at: Date.now(), by: account?.name ?? '', done: null, ok: null, why: null, admin: null, worker_install: false, steps: [{ text: 'Starting…', state: 'running' }], report: null, shot: null } }),
    send: () => api(`api/machines/${m.id}/roles/${r.role}/setup`, { method: 'POST', body: { kind } }),
    undo: () => set(was),
    label: `${kind === 'test' ? 'test' : 'set up'} ${r.name} on ${m.name}`,
  });
}

/** Before any run the role's own header chip says where it stands; this part adds only its button and what it does. @param {SetupRun | null} run */
const chip = (run) => (run ? toneChip(...runWord(run)) : null);

/** How a run stands, for its chip; one a restart cut short didn't fail, and a pass over an hour old says when, so it doesn't read as "works now". @param {SetupRun} run @returns {['ok' | 'danger' | 'info' | 'neutral', string]} */
export function runWord(run) {
  const test = run.kind === 'test';
  if (!run.done) return ['info', test ? 'Testing…' : 'Setting up…'];
  if (run.interrupted) return ['neutral', test ? 'Test cut short' : 'Set up cut short'];
  if (run.ok) return ['ok', `${test ? '✓ Test passed' : '✓ Set up'}${Date.now() - run.done > 3_600_000 ? ` ${ago(run.done)}` : ''}`];
  return ['danger', test ? 'Test failed' : 'Set up failed'];
}

/** The administrator command a step needs, built from fixed words only (role-setup.js), with where it runs. */
/** @param {SetupRun} run */
function adminPart(run) {
  const a = adminCommand(run.admin);
  if (!a) return null;
  return h(
    'div',
    { class: 'role-setup-admin' },
    h('p', { class: 'cui-notice', 'data-tone': 'warn' }, h('b', {}, 'Needs an administrator: '), a.what, '. ', a.command ? (a.tag === 'powershell-admin' ? 'On that PC, open PowerShell as administrator and run:' : 'On that PC, in a terminal, run (it asks for your password):') : a.after),
    a.command ? shell(a.tag, a.command) : null,
    a.command ? h('p', { class: 'muted small' }, a.after) : null,
  );
}

/** The administrator command a role's latest run waits on, or null: Connect shows each distinct one once.
 * @param {MachineRow} m
 * @param {MachineRole} r
 */
export function adminFor(m, r) {
  return adminCommand((runOf(m, r.role) ?? lastRun(r))?.admin)?.command ?? null;
}

/** Set up and Test on a role's card, and its last run; null for a role this release doesn't set up.
 * @param {MachineRow} m
 * @param {MachineRole} r
 * @param {() => void} redraw
 * @param {{ admin?: boolean }} [o] admin false: leave the administrator paste out (Connect shows one paste once for every role)
 */
export function setupPart(m, r, redraw, { admin = true } = {}) {
  if (!SETUP_ROLES.includes(r.role)) return null;
  const run = runOf(m, r.role) ?? lastRun(r);
  const can = presses(m);
  const going = !!run && !run.done;
  const turns = r.role === 'turns';
  const turnsHere = turns && !!m.worker?.here;
  // Installed and only away: nothing to set up, unless its last Set up failed.
  const installed = turnsHere || (turns && !!m.worker?.host && (!run || !!run.ok));
  // Minion turns' own self-test (T5's) is on the card already once its worker is there: Set up is for a PC without one.
  // CI's runner agent is a program of its own: its Set up installs it with the PC's agent off or absent.
  const offline = r.role !== 'turns' && r.role !== 'ci' && !m.online;
  const why = going ? 'Running now' : offline ? `${m.name} is offline` : null;
  /** @param {'setup' | 'test'} kind @param {boolean} primary */
  const button = (kind, primary) =>
    h(
      'button',
      { type: 'button', class: primary ? 'small' : 'secondary small', disabled: !!why, title: why ?? (kind === 'setup' ? ABOUT[r.role] : 'Runs its self-test again; installs nothing'), onclick: () => press(m, r, kind, redraw) },
      going && run.kind === kind ? (kind === 'setup' ? 'Setting up…' : 'Testing…') : kind === 'setup' ? (run?.done ? 'Set up again' : 'Set up') : 'Test',
    );
  const showSteps = run && (!run.done || !run.ok);
  return h(
    'section',
    { class: 'worker-part role-setup', 'data-role': r.role },
    h('div', { class: 'worker-part-head' }, h('h4', {}, 'Set up and test'), chip(run), can && !installed ? button('setup', !run?.ok) : null, can && (r.role === 'turns' ? turnsHere && run && !run.ok : run?.ok) ? button('test', r.role === 'turns') : null),
    !run && can ? h('p', { class: 'muted small' }, ABOUT[r.role]) : null,
    !can && !run ? h('p', { class: 'muted small' }, 'Its owner sets it up.') : null,
    // With an administrator command, that block says what to do: the run's own why would only repeat it.
    run?.why && !adminCommand(run.admin) ? h('p', { class: 'cui-notice', 'data-tone': 'danger' }, run.why) : null,
    run && admin ? adminPart(run) : run && adminCommand(run.admin) ? h('p', { class: 'muted small' }, 'Waits on the administrator paste above.') : null,
    showSteps
      ? h(
          'ul',
          { class: 'worker-checks' },
          run.steps.map((s) => h('li', { 'data-state': s.state }, h('span', { class: 'worker-check-mark', role: 'img', 'aria-label': STATE_WORD[s.state] }, s.state === 'running' ? h('span', { class: 'cui-spin' }) : MARK[s.state]), h('span', { class: 'worker-check-name' }, s.text))),
        )
      : null,
    r.role === 'ci' && can && run && !run.done && run.worker_install ? runnerInstall(m, redraw) : null,
    run?.ok && run.report ? h('p', { class: 'small' }, run.report) : null,
    run?.shot && r.role === 'screen'
      ? h('a', { href: `api/machines/${m.id}/roles/screen/shot?at=${run.shot}`, target: '_blank', rel: 'noopener', class: 'role-setup-shot', title: 'Open the screenshot full size' }, h('img', { src: `api/machines/${m.id}/roles/screen/shot?at=${run.shot}`, alt: `The screenshot ${m.name}'s test took`, loading: 'lazy' }))
      : null,
    run?.done ? h('p', { class: 'muted small', title: pacificStamp(run.done) }, `${run.kind === 'test' ? 'Tested' : 'Set up'} by ${run.by} ${ago(run.done)}.`) : null,
  );
}
