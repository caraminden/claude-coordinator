// A machine's Minion turns on the Machines page (Build 7 T5): the one command that makes that PC a worker, the owner's
// sign-ins there, the self-test, what fills its disk, and what marked minions reach. Citadel changes nothing on that PC:
// each of these is a command its owner runs. Its limits save from the page (machine-role-cards.js limitLines).
import { account, ago, api, h, pacificStamp } from './base.js';
import { toneChip } from './look.js';
import { rowNow } from './machine-rows.js';
import { SETUP_AGENT } from './role-setup.js';
import { signInFlow, signingIn, startSignIn } from './machine-signin.js';
import { machineSetupWorkerLinux, machineSetupWorkerWindows, WORKER_CHECKS, workerCommand } from './machine-setup.js';
import { markdownElement } from './ui/markdown.js';
import { optimistic } from './ui/optimistic.js';
import { failedLine, loadingLine } from './ui/state.js';

/** @import { MachineCheckLine, MachineRow, MachineWorker, MachineWorkerCaps } from './types.js' */
/** @typedef {() => void} Redraw */
/** @typedef {{ link: { agent_url: string, token: string } | null, asking: boolean, error: string | null, os: string | null, open: Set<string> }} Kept what the page holds for one row */

/** What the page holds for a row between redraws, by machine id: its token and address, the picked OS, open blocks. @type {Map<number, Kept>} */
const kept = new Map();
/** @param {number} id @returns {Kept} */
const keptFor = (id) => /** @type {Kept} */ (kept.get(id) ?? kept.set(id, { link: null, asking: false, error: null, os: null, open: new Set() }).get(id));

/** Its token was replaced: the command is made again with the new one. @param {number} id */
export function forgetWorkerLink(id) {
  const k = kept.get(id);
  if (k) k.link = k.error = null;
}

/** @param {MachineRow} m */
const windows = (m) =>
  /** @type {MachineWorker} */ (m.worker).host
    ? /** @type {MachineWorker} */ (m.worker).wsl
    : (keptFor(m.id).os ?? (/^linux/i.test(/** @type {{ userAgentData?: { platform?: string } }} */ (navigator).userAgentData?.platform ?? navigator.platform) && !/android/i.test(navigator.userAgent) ? 'linux' : 'windows')) === 'windows';
/** @param {MachineRow} m */
const mine = (m) => m.owner_id !== null && m.owner_id === account?.id;

/**
 * How a worker stands, in a word or two and a line: the most pressing thing first.
 * @param {MachineRow} m
 * @returns {{ tone: 'neutral' | 'info' | 'warn' | 'danger' | 'ok', word: string, why: string, stopped?: true }} stopped: something broke or filled up, and no turn starts there
 */
export function workerState(m) {
  const w = /** @type {MachineWorker} */ (m.worker);
  if (!w.on) return { tone: 'neutral', word: 'Off', why: w.here ? 'It is set up and connected, and takes no turns while this is off.' : mine(m) ? 'Let your own minions run on this PC.' : 'Its owner can let their own minions run on it.' };
  if (!w.here && !w.host) return { tone: 'info', word: 'Not set up yet', why: 'Nothing runs there until that PC is set up: its row follows it from then on.' };
  if (!w.here) return { tone: 'warn', word: 'Away', why: `Last heard from ${w.seen ? ago(w.seen) : 'some time ago'}. ${w.wsl ? 'Signing out of Windows stops it: sign in there, and it comes back by itself.' : 'Turn that PC on; if it is on, "sudo citadel-worker status" there says why.'}` };
  if (w.twice) return { tone: 'warn', word: 'Two workers', why: "This PC's Citadel agent has a worker block in its config too, and is refused: take that block out. Its minion turns run in citadel-worker." };
  if (w.image?.state === 'failed') return { tone: 'danger', word: 'Image failed', why: `${w.image.text} It tries again in 10 minutes.`, stopped: true };
  if (w.image?.state === 'building') return { tone: 'info', word: 'Building its image', why: w.image.text };
  if (w.full) return { tone: 'warn', word: 'Disk cap reached', why: `It uses ${w.disk_gb} of ${heldCaps(m)?.disk_gb} GB, so no new turn starts there. Old images, caches and closed minions' files clear by themselves; if it stays full, raise the limit or close minions you're done with.`, stopped: true };
  if (!w.image) return { tone: 'info', word: 'Connecting', why: 'It is connected and is checking its image.' };
  if (w.claude_wanted) return { tone: 'warn', word: 'Wrong Claude version', why: `Its Claude is ${w.claude} and this server's is ${w.claude_wanted}. ${w.image.state === 'own' ? "Its image is its owner's own: update it there." : 'It updates itself.'}` };
  if (w.signed_in === false || (w.accounts?.length && !w.accounts.some((a) => a.there === 'in')))
    return { tone: 'warn', word: 'Needs a Claude sign-in', why: w.accounts?.some((a) => a.there === 'expired') ? 'Its Claude sign-in there expired, so no turn starts there until its owner signs in again.' : 'No turn starts there until its owner signs in with one of their linked Claude accounts.' };
  if (w.test && w.test.done && !w.test.ok) return { tone: 'danger', word: 'Self-test failed', why: `No turn starts there until it passes. ${w.test.why ?? 'The checks below say what is wrong.'}`, stopped: true };
  if (w.signed_in === null && w.signin_why) return { tone: 'warn', word: "Can't read its sign-ins", why: `${w.signin_why.replace(/\.$/, '')}. It tries again in a few minutes.` };
  if (w.signed_in === null) return { tone: 'info', word: 'Connecting', why: 'It is checking its sign-ins.' };
  if (!(m.roles?.find((r) => r.role === 'turns')?.projects ?? m.projects).length) return { tone: 'warn', word: 'Lent to no scheme', why: 'Pick the schemes whose minions may run there.' };
  if (!w.passed) return { tone: 'info', word: 'Not tested yet', why: mine(m) ? 'No turn starts there until its self-test passes. It takes about a minute.' : 'No turn starts there until its owner runs its self-test.' };
  // #2456: a scheme whose repo pins its tools in a mise.toml fails its checks without mise, so its turns go elsewhere.
  if (w.no_mise?.length) {
    const fix = w.image.state === 'own' ? 'To take them too, install mise in its image, at /usr/local/bin/mise (see mise.jdx.dev).' : "Nothing to install on this PC: mise has to go in Citadel's worker image.";
    return { tone: 'warn', word: 'Ready · no mise', why: `Its turns have no mise, so minions of ${w.no_mise.join(', ')}, whose repo pins its tools in a mise.toml, run on perigee or another PC instead. ${fix}` };
  }
  return { tone: 'ok', word: 'Ready', why: `Its owner's minions run there, up to ${heldCaps(m)?.workers ?? '?'} at once.` };
}

/** A change to the row's worker, shown at once, with its request behind. @param {MachineRow} m @param {Partial<MachineWorker>} fields @param {() => Promise<unknown>} send @param {string} label @param {Redraw} redraw */
function change(m, fields, send, label, redraw) {
  const now = () => {
    return /** @type {MachineWorker} */ (rowNow(m).worker);
  };
  const was = Object.fromEntries(Object.keys(fields).map((k) => [k, /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (now()))[k]]));
  /** @param {Partial<MachineWorker>} vals */
  const set = (vals) => {
    Object.assign(now(), vals);
    redraw();
  };
  optimistic({ key: `machine-worker:${m.id}`, sets: `machine-worker:${m.id}:${Object.keys(fields)}`, apply: () => set(fields), send, undo: () => set(was), label });
}

/** @param {string} tag @param {string} command */
const shell = (tag, command) => markdownElement(`\`\`\`${tag}\n${command}\n\`\`\``);

/**
 * A block that opens and closes, and stays as it was over a redraw.
 * @param {Kept} k
 * @param {string} id
 * @param {string} title
 * @param {...(Node | string | null)} inside
 */
function folded(k, id, title, ...inside) {
  const el = h('details', { class: 'worker-fold', open: k.open.has(id) }, h('summary', {}, title), ...inside);
  el.addEventListener('toggle', () => k.open[el.open ? 'add' : 'delete'](id));
  return el;
}

/** The install command with this PC's own values. Its token is asked for once, when the block is first seen. @param {MachineRow} m @param {Kept} k @param {Redraw} redraw */
function installBlock(m, k, redraw) {
  if (!m.token_showable) return h('p', { class: 'cui-notice', 'data-tone': 'info' }, 'This machine was linked before Citadel kept tokens, so the command can\'t be filled in. Press "New token" under This computer once; then it shows here. Whatever is connected with the old token has to be installed again.');
  if (k.error) return failedLine(`Couldn't get this machine's token: ${k.error}`, { retry: () => ((k.error = null), redraw()) });
  if (!k.link) {
    if (!k.asking) {
      k.asking = true;
      api(`api/machines/${m.id}/token`)
        .then(
          (got) => (k.link = got),
          (/** @type {Error} */ err) => (k.error = err.message),
        )
        .finally(() => {
          k.asking = false;
          redraw();
        });
    }
    return loadingLine('Filling in the command…');
  }
  const win = windows(m);
  const box = h('div', { class: 'worker-command' }, shell(win ? 'powershell' : 'bash', (win ? machineSetupWorkerWindows : machineSetupWorkerLinux)(k.link.agent_url, k.link.token)));
  /** @param {string} os @param {string} label */
  const tab = (os, label) => h('button', { type: 'button', class: `chip${(os === 'windows') === win ? ' on' : ''}`, 'aria-pressed': String((os === 'windows') === win), onclick: () => ((k.os = os), redraw()) }, label);
  return h(
    'div',
    { class: 'worker-install' },
    /** @type {MachineWorker} */ (m.worker).host ? null : h('div', { class: 'row worker-os', role: 'group', 'aria-label': 'That PC runs' }, tab('windows', 'Windows'), tab('linux', 'Linux')),
    h('p', { class: 'muted small' }, 'Its limits start sized to that PC: about three quarters of its CPU threads and memory. Change them under For me once it connects.'),
    h('p', { class: 'small' }, win ? 'On that PC, open PowerShell as yourself (not as administrator) and run:' : 'On that PC, open a terminal and run (it asks for your password):'),
    box,
    h(
      'p',
      { class: 'muted small' },
      win ? 'It makes a Linux distro of its own, citadel-workers, with no reach into Windows, and starts with your logon. ' : 'It makes a user of its own, citadel-worker, and starts at boot. ',
      'It keeps its own program and its image current from this Citadel. Needs about 20 GB of disk to begin with',
      win ? ' and WSL 2. Signing out of Windows stops it. ' : '. ',
      h('b', {}, "The command holds this machine's token: don't share or screenshot it."),
    ),
  );
}

/** @param {MachineRow} m @param {Kept} k @param {Redraw} redraw */
function signIns(m, k, redraw) {
  const w = /** @type {MachineWorker} */ (m.worker);
  const win = w.wsl;
  const tag = win ? 'powershell' : 'bash';
  /** @param {string} name @param {boolean | null} is @param {string} [word] */
  const chip = (name, is, word) => toneChip(is ? 'ok' : is === false ? 'warn' : 'neutral', `${name}: ${word ?? (is ? 'signed in' : is === false ? 'not signed in' : w.signin_why ? "couldn't check" : 'checking')}`);
  const claudeNote = 'Claude Code opens its own sign-in. Type /exit once it says you are in.';
  // Linked accounts (#2061): each signs in there into its own folder, and a turn runs only on one signed in there. One account
  // keeps the single Claude line, unless it is signed in there to another organization: that says which and why.
  const one = w.accounts?.length === 1 ? w.accounts[0] : null;
  const several = (w.accounts?.length ?? 0) > 1 || one?.there === 'other';
  const scheme = location.hash.match(/^#\/p\/(\d+)/)?.[1];
  const yours = () => (scheme ? h('a', { href: `#/p/${scheme}/account` }, 'Settings → Your account') : 'Settings → Your account');
  const listed = (/** @type {number} */ n) => ['the account that ', yours(), ` lists as account ${n}`];
  /** @typedef {{ name: string, n: number, is: boolean | null, word?: string }} Login */
  const other = 'other organization';
  /** @param {{ there: string }} a */
  const wordOf = (a) => (a.there === 'other' ? other : a.there === 'expired' ? 'sign-in expired' : undefined);
  /** @type {Login[]} */
  const claude = several ? (w.accounts ?? []).map((a) => ({ name: `Claude account ${a.n}`, n: a.n, is: a.there === 'in', word: wordOf(a) })) : [{ name: 'Claude', n: one?.n ?? 1, is: one ? one.there === 'in' : w.signed_in, word: one ? wordOf(one) : undefined }];
  /** @param {string} name @param {string} verb @param {(Node | string)[]} note */
  const how = (name, verb, ...note) => h('div', { class: 'worker-sign' }, h('p', { class: 'small' }, h('b', {}, `${name}:`), ' ', ...note), shell(tag, workerCommand(win, verb)));
  const byHand = (/** @type {Login} */ a) => how(a.name, several || a.n > 1 ? `signin ${a.n}` : 'signin', ...(several ? ['Sign in with ', ...listed(a.n), '. '] : []), claudeNote);
  const github = () => how('GitHub', 'signin-github', 'So turns can push and open pull requests as you.');
  const going = w.signin ?? null;
  // Gone mid sign-in: only how that stands, its account's line being all that is still known.
  if (!w.here && going) claude.splice(0, claude.length, { name: going.n > 1 ? `Claude account ${going.n}` : 'Claude', n: going.n, is: null, word: 'offline' });
  const cannot = !w.here ? 'It is offline' : !w.signs ? (w.signs === false ? 'Once its image is built' : 'Its worker is an older version') : null;
  /** @param {Login} a */
  const line = (a) => {
    const its = going?.n === a.n ? going : null;
    const why = cannot ?? (signingIn(going) ? `Account ${going?.n} is being signed in` : null);
    // Signed in, but to another organization than this account's: no turn uses it, so it is not said to have worked.
    const wrong = a.word === other && (!its || its.step === 'done');
    const label = its?.step === 'failed' ? 'Try again' : a.is || (w.here && a.word) ? 'Sign in again' : 'Sign in';
    return h(
      'div',
      { class: 'worker-login' },
      h(
        'div',
        { class: 'worker-login-head' },
        chip(a.name, a.is, a.word),
        its && signingIn(its) ? null : h('button', { type: 'button', class: a.is ? 'secondary small' : 'small', disabled: !!why, title: why ?? undefined, 'aria-label': several ? `${label}: ${a.name}` : undefined, onclick: () => startSignIn(m, a.n, redraw) }, label),
      ),
      wrong ? h('p', { class: 'cui-notice', 'data-tone': 'warn', role: 'status' }, `This PC is signed in to a different Claude organization than your account ${a.n} in Citadel: sign in again and pick that account's organization.`) : null,
      its && !wrong ? signInFlow(m, its, several ? listed(a.n) : ['your Claude account'], redraw) : null,
    );
  };
  // The pasted commands, each with its own login: shown while the button can't be used and something is missing, else folded as the other way.
  const bare = w.signs == null ? claude.filter((a) => a.is === false) : [];
  const rest = claude.filter((a) => !bare.includes(a));
  const from = win ? 'PowerShell' : 'a terminal';
  const typed = () => h('p', { class: 'small' }, `In ${from} on that PC:`);
  const head = h('div', { class: 'worker-part-head' }, h('h4', {}, 'Sign-ins there'));
  if (!w.here) return h('section', { class: 'worker-part' }, head, ...claude.map(line));
  return h(
    'section',
    { class: 'worker-part' },
    head,
    [...claude, { is: w.github }].some((a) => a.is === null) && w.signin_why ? h('p', { class: 'muted small' }, `Couldn't check: ${w.signin_why.replace(/\.$/, '')}. It tries again in a few minutes.`) : null,
    w.signs == null ? h('p', { class: 'muted small' }, 'Its worker is an older version, so the button waits: it updates itself once no turn runs there.') : null,
    w.signs === false ? h('p', { class: 'muted small' }, 'You can sign in once its image is built.') : null,
    ...claude.map(line),
    ...(bare.length ? [typed(), ...bare.map(byHand)] : []),
    h('p', { class: 'muted small' }, "Claude Code signs in on that PC, and the login stays there. Citadel passes on only Anthropic's link and the code you paste.", several ? ' A turn there runs on one of your accounts signed in there.' : ''),
    rest.length ? folded(k, 'sign', `Or sign in from ${from} on that PC`, ...rest.map(byHand)) : null,
    h('div', { class: 'worker-login' }, h('div', { class: 'worker-login-head' }, chip('GitHub', w.github))),
    ...(w.github === false ? [typed(), github()] : [folded(k, 'sign-github', `Sign in to GitHub from ${from} on that PC`, github())]),
  );
}

/** @type {Record<string, string>} */
const MARK = { waiting: '○', running: '', ok: '✓', fail: '✕' };
/** @type {Record<string, string>} */
const STATE_WORD = { waiting: 'not run yet', running: 'running', ok: 'passed', fail: 'failed' };

/** @type {MachineCheckLine[]} */
const blank = Object.entries(WORKER_CHECKS).map(([key, name]) => ({ key, name, state: 'waiting', text: '' }));
/** Start its self-test, shown running at once. @param {MachineRow} m @param {Redraw} redraw */
export const runSelfTest = (m, redraw) => change(m, { test: { id: '', at: Date.now(), done: null, ok: false, why: null, lines: blank } }, () => api(`api/machines/${m.id}/self-test`, { method: 'POST' }), `run ${m.name}'s self-test`, redraw);

/** The self-test's chip. Its checks pass with nobody signed in, and no turn starts then, so it doesn't read all good. @param {MachineRow} m @param {number} passed @param {number} all @returns {['ok' | 'warn' | 'danger' | 'info' | 'neutral', string]} */
export function testWord(m, passed, all) {
  const test = m.worker?.test;
  if (!test) return ['neutral', 'Not run yet'];
  if (!test.done) return ['info', `${passed} of ${all}`];
  if (!test.ok) return ['danger', `${all - passed} of ${all} failed`];
  return workerState(m).word === 'Needs a Claude sign-in' ? ['warn', 'Passed · needs Claude sign-in'] : ['ok', 'All passed'];
}

/** @param {MachineRow} m @param {Redraw} redraw */
function selfTest(m, redraw) {
  const w = /** @type {MachineWorker} */ (m.worker);
  const test = w.test;
  const running = !!test && !test.done;
  const building = w.image?.state === 'building';
  const why = !w.here ? "Its worker isn't connected" : building ? 'Once its image is built' : running ? 'Running now' : null;
  const run = () => runSelfTest(m, redraw);
  const lines = test?.lines ?? blank;
  const passed = lines.filter((l) => l.state === 'ok').length;
  return h(
    'section',
    { class: 'worker-part' },
    h(
      'div',
      { class: 'worker-part-head' },
      h('h4', {}, 'Self-test'),
      toneChip(...testWord(m, passed, lines.length)),
      mine(m) && h('button', { type: 'button', class: test ? 'secondary small' : 'small', disabled: !!why, title: why ?? 'Takes about a minute; running turns go on', onclick: run }, running ? 'Running…' : test ? 'Test again' : 'Run the self-test'),
    ),
    test?.why ? h('p', { class: 'cui-notice', 'data-tone': 'danger' }, test.why) : null,
    h(
      'ul',
      { class: 'worker-checks' },
      lines.map((l) =>
        h(
          'li',
          { 'data-state': l.state },
          h('span', { class: 'worker-check-mark', role: 'img', 'aria-label': STATE_WORD[l.state] }, l.state === 'running' ? h('span', { class: 'cui-spin' }) : MARK[l.state]),
          h('span', { class: 'worker-check-name' }, l.name),
          l.text ? h('span', { class: 'worker-check-text' }, l.text) : null,
        ),
      ),
    ),
    w.passed ? h('p', { class: 'muted small', title: pacificStamp(w.passed) }, `Last passed whole ${ago(w.passed)}.`) : null,
  );
}

// ---------- What marked minions reach on that PC (Build 7 T8, src/host-reach.ts) ----------

/** One argument for that PC's shell, quoted. @param {boolean} win @param {string} text */
const quoted = (win, text) => (win ? `'${text.replaceAll("'", "''")}'` : `'${text.replaceAll("'", "'\\''")}'`);
const FOLDER_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** A name for a folder from its path, as `folder add` takes it: C:\\Users\\you\\My Docs is my-docs. @param {string} path */
export const folderName = (path) =>
  (
    path
      .trim()
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? ''
  )
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|-+$/g, '')
    .slice(0, 40);

/** The command its owner runs there to let only marked minions use a folder, or to take it out; null while the name or path isn't whole. @param {MachineRow} m @param {{ name: string, path: string, write: boolean }} ask */
export function markedFolderCommand(m, { name, path, write }) {
  const win = !!m.worker?.wsl;
  return FOLDER_NAME.test(name) && path.trim() ? shell(win ? 'powershell' : 'bash', workerCommand(win, `folder add ${name} ${quoted(win, path.trim())}${write ? ' --write' : ''}`)) : null;
}
/** @param {MachineRow} m @param {string} name */
export const markedFolderRemove = (m, name) => shell(m.worker?.wsl ? 'powershell' : 'bash', workerCommand(!!m.worker?.wsl, `folder remove ${name}`));

const PROGRAMS_EXAMPLE = `"programs": {
  "notepad": {
    "path": "C:\\\\Windows\\\\notepad.exe",
    "about": "Notepad",
    "args": true
  }
}`;

/** The programs its owner lets marked minions start (run_on_host), from that PC's agent config, and how to change them. @param {MachineRow} m */
export function hostPrograms(m) {
  const k = keptFor(m.id);
  const list = m.programs;
  return h(
    'section',
    { class: 'worker-part' },
    h('div', { class: 'worker-part-head' }, h('h4', {}, 'Programs minions may start')),
    list === null || list === undefined
      ? h('p', { class: 'muted small' }, m.online ? "Its agent doesn't list programs yet: update it with the install command on that machine." : "Shown while that PC's agent is connected.")
      : list.length
        ? h('ul', { class: 'worker-reach' }, ...list.map((p) => h('li', {}, h('code', {}, p.name), h('span', { class: 'worker-reach-path' }, p.path), p.args ? toneChip('neutral', 'takes arguments') : null, p.about ? h('span', { class: 'muted small' }, p.about) : null)))
        : h('p', { class: 'muted small' }, 'None yet.'),
    // Edited in the card's Details with an agent that can (#2475); by hand in the file with one from before.
    mine(m) && list && m.tasks_here === true
      ? h('p', { class: 'muted small' }, 'Add, change or take one out below: its agent writes the file.')
      : mine(m) && list
        ? folded(
            k,
            'programs',
            'Change the programs',
            m.config_file
              ? h(
                  'div',
                  { class: 'worker-install' },
                  h('p', { class: 'small' }, 'In PowerShell on that PC, open its agent config, add a "programs" block like this one and save; the agent picks it up within seconds:'),
                  shell('powershell', `notepad ${quoted(true, m.config_file)}`),
                  markdownElement(`\`\`\`json\n${PROGRAMS_EXAMPLE}\n\`\`\``),
                  h('p', { class: 'muted small' }, 'A minion starts one by its name, with arguments only where "args" is true. The agent starts nothing that is not on this list, and nothing at all while a folder minions may write to holds the agent, its config or that program.'),
                )
              : h('p', { class: 'muted small' }, 'Its agent runs without a config file. Install it again with one (the install command on that machine) to list programs.'),
          )
        : null,
  );
}

/** Its caps as the worker holds them: as it says while here (#2085), else those its owner set on the Machines page, and that PC's own where the page leaves one blank (Build 7 M3). @param {MachineRow} m @returns {Record<keyof MachineWorkerCaps, number | null> | null} */
export function heldCaps(m) {
  if (m.worker?.held) return m.worker.held;
  const own = /** @type {Record<string, number> | null} */ (m.worker?.caps ?? null);
  const page = /** @type {Record<string, number | undefined>} */ (m.roles?.find((r) => r.role === 'turns')?.caps ?? {});
  const keys = ['workers', 'threads', 'memory_gb', 'disk_gb'];
  if (!own && !keys.some((k) => page[k] != null)) return null;
  return /** @type {Record<keyof MachineWorkerCaps, number | null>} */ (Object.fromEntries(keys.map((k) => [k, page[k] ?? own?.[k] ?? null])));
}

/** What fills the worker's disk, as a bar up to its limit, its parts under it on a tap (#2924); null when it hasn't said. @param {MachineRow} m */
export function diskBar(m) {
  const w = m.worker;
  if (!w?.disk_gb) return null;
  const p = w.disk_parts;
  /** @type {[string, string, number][]} */
  const all = p
    ? [
        ['minions', 'minion files', p.minions],
        ['images', 'images', p.images],
        ['caches', 'build caches', p.caches],
        ['other', 'other', p.other],
      ]
    : [['minions', 'used', w.disk_gb]];
  const parts = all.filter(([, , gb]) => gb >= 0.1);
  const of = Math.max(heldCaps(m)?.disk_gb ?? 0, w.disk_gb);
  const bar = h(
    'span',
    { class: 'disk-bar', 'aria-hidden': 'true' },
    ...parts.map(([part, , gb]) => {
      const el = h('i', { class: `disk-${part}` });
      el.style.setProperty('flex-basis', `${(gb / of) * 100}%`);
      return el;
    }),
  );
  const used = `${Math.round(w.disk_gb)} GB used`;
  if (!p) return h('div', { class: 'disk-fill' }, bar, h('span', { class: 'muted small' }, used));
  const k = keptFor(m.id);
  const el = h(
    'details',
    { class: 'disk-fill', open: k.open.has('disk') },
    h('summary', { title: parts.map(([, word, gb]) => `${word} ${gb} GB`).join(', ') }, bar, h('span', { class: 'muted small' }, `${used} · `, h('span', { class: 'disk-what' }, "What's in it"))),
    h('div', { class: 'disk-key small' }, ...parts.map(([part, word, gb]) => h('span', {}, h('i', { class: `disk-${part}`, 'aria-hidden': 'true' }), `${word} ${gb} GB`))),
  );
  el.addEventListener('toggle', () => k.open[el.open ? 'add' : 'delete']('disk'));
  return el;
}

/**
 * The one command that makes a PC its owner's minions can run on. When only a new token could fill it in and the PC's agent
 * installs the worker itself, a line saying so: Set up, under it, does it, and a new token would cut that agent off (#3172).
 * @param {MachineRow} m @param {Redraw} redraw
 */
export const installPart = (m, redraw) =>
  !m.token_showable && m.online && (m.report?.agent ?? 0) >= SETUP_AGENT
    ? h('p', { class: 'muted small' }, 'Nothing to run on that PC: its agent installs the worker when you press Set up.')
    : h('section', { class: 'worker-part' }, h('div', { class: 'worker-part-head' }, h('h4', {}, 'Run once on that PC')), installBlock(m, keptFor(m.id), redraw));

/** What is set up once there: the sign-ins, the self-test and the install command again. @param {MachineRow} m @param {Redraw} redraw @param {boolean} [signsUp] its sign-ins show elsewhere on its row */
export function workerSetup(m, redraw, signsUp = false) {
  const w = m.worker;
  if (!w?.on || !w.host) return null;
  // Its command shows the token, and fetches it only once opened.
  return [mine(m) && !signsUp && (w.here || w.signin) ? signIns(m, keptFor(m.id), redraw) : null, selfTest(m, redraw), mine(m) ? again(m, keptFor(m.id), redraw) : null];
}

/** The account to sign in there next: one that expired, else one missing. @param {MachineRow} m @param {number} [not] just signed in, whatever its row still says */
export const toSignIn = ({ worker }, not) => {
  const out = (worker?.accounts ?? []).filter((a) => a.there !== 'in' && a.n !== not);
  return out.find((a) => a.there === 'expired') ?? out[0];
};

/** The line that signs in the Claude account that expired there, or else the first one missing, or the one `verb` names (GitHub's). @param {MachineRow} m @param {string} [verb] */
export function signInCommand(m, verb) {
  if (verb) return workerCommand(!!m.worker?.wsl, verb);
  const list = m.worker?.accounts ?? [];
  const out = toSignIn(m);
  return workerCommand(!!m.worker?.wsl, out && (list.length > 1 || out.n > 1 || out.there === 'other') ? `signin ${out.n}` : 'signin');
}

/** Its owner's sign-ins there on their own: the steps under a row that needs one. @param {MachineRow} m @param {Redraw} redraw */
export const signInPart = (m, redraw) => signIns(m, keptFor(m.id), redraw);

/** Start signing in the Claude account that expired there, or else the first one missing, from here. @param {MachineRow} m @param {Redraw} redraw @param {number} [n] that account instead */
export function signInHere(m, redraw, n) {
  if (!signingIn(m.worker?.signin)) void startSignIn(m, n || (toSignIn(m)?.n ?? 1), redraw);
}

/** The install command again, for an update or a new token, once the block is opened. @param {MachineRow} m @param {Kept} k @param {Redraw} redraw */
function again(m, k, redraw) {
  const el = folded(k, 'again', 'Show the install command again', k.open.has('again') ? installBlock(m, k, redraw) : null);
  el.addEventListener('toggle', () => el.open && el.childElementCount === 1 && redraw());
  return el;
}
