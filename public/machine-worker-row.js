// A machine's Minion turns on its row of the Machines page (Build 7 T5): the switch, the one command that makes that PC a
// worker, its caps, the owner's sign-ins there and the self-test. Citadel changes nothing on that PC: every change is a
// command its owner runs.
import { account, ago, api, h, pacificStamp, view } from './base.js';
import { statTiles, toneChip } from './look.js';
import { raiseTurnsCap } from './machine-role-cards.js';
import { machineSetupWorkerLinux, machineSetupWorkerWindows, WORKER_CAPS, WORKER_CHECKS, workerCapsCommand, workerCommand, WORKER_LIMITS } from './machine-setup.js';
import { markdownElement } from './ui/markdown.js';
import { optimistic } from './ui/optimistic.js';
import { failedLine, loadingLine } from './ui/state.js';

/** @import { MachineCheckLine, MachineRow, MachineWorker, MachineWorkerCaps } from './types.js' */
/** @typedef {() => void} Redraw */
/** @typedef {{ link: { agent_url: string, token: string } | null, asking: boolean, error: string | null, os: string | null, caps: MachineWorkerCaps | null, capsOver?: string, typed?: Partial<MachineWorkerCaps>, open: Set<string>, folder: { name: string, path: string, write: boolean } }} Kept what the page holds for one row */

/** What the page holds for a row between redraws, by machine id: its token and address, the picked OS, caps being typed, open blocks. @type {Map<number, Kept>} */
const kept = new Map();
/** @param {number} id @returns {Kept} */
const keptFor = (id) => /** @type {Kept} */ (kept.get(id) ?? kept.set(id, { link: null, asking: false, error: null, os: null, caps: null, open: new Set(), folder: { name: '', path: '', write: false } }).get(id));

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
  if (w.signed_in === false || (w.accounts?.length && !w.accounts.some((a) => a.there === 'in'))) return { tone: 'warn', word: 'Needs a Claude sign-in', why: 'No turn starts there until its owner signs in with one of their linked Claude accounts.' };
  if (w.test && w.test.done && !w.test.ok) return { tone: 'danger', word: 'Self-test failed', why: `No turn starts there until it passes. ${w.test.why ?? 'The checks below say what is wrong.'}`, stopped: true };
  if (w.signed_in === null && w.signin_why) return { tone: 'warn', word: "Can't read its sign-ins", why: `${w.signin_why.replace(/\.$/, '')}. It tries again in a few minutes.` };
  if (w.signed_in === null) return { tone: 'info', word: 'Connecting', why: 'It is checking its sign-ins.' };
  if (!(m.roles?.find((r) => r.role === 'turns')?.projects ?? m.projects).length) return { tone: 'warn', word: 'Lent to no scheme', why: 'Pick the schemes whose minions may run there on its Minion turns card.' };
  if (!w.passed) return { tone: 'info', word: 'Not tested yet', why: mine(m) ? 'No turn starts there until its self-test passes: run it below.' : 'No turn starts there until its owner runs its self-test.' };
  // #2456: a scheme whose repo pins its tools in a mise.toml fails its checks without mise, so its turns go elsewhere.
  if (w.no_mise?.length) {
    const fix = w.image.state === 'own' ? 'To take them too, install mise in its image, at /usr/local/bin/mise (see mise.jdx.dev).' : "Nothing to install on this PC: mise has to go in Citadel's worker image.";
    return { tone: 'warn', word: 'Ready · no mise', why: `Its turns have no mise, so minions of ${w.no_mise.join(', ')}, whose repo pins its tools in a mise.toml, run on perigee or another PC instead. ${fix}` };
  }
  return { tone: 'ok', word: 'Ready', why: `Its owner's minions run there, up to ${heldCaps(m)?.workers ?? '?'} at once.` };
}

/** The worker is all that computer runs: no agent of Citadel's was ever connected from it. */
/** @param {MachineRow} m */
const only = (m) => !m.online && !m.last_seen_at && m.worker?.on;

/** A row's reason with its Minion turns in it; they stand for it where the worker is all that computer runs. @param {MachineRow} m */
export function workerReason(m) {
  if (!m.worker?.on) return m.reason;
  const { word } = workerState(m);
  const turns = `Minion turns: ${word[0].toLowerCase()}${word.slice(1)}`;
  return only(m) || word === m.reason || m.reason === 'Runs minion turns' ? turns : `${m.reason} · ${turns}`;
}

/** A change to the row's worker, shown at once, with its request behind. @param {MachineRow} m @param {Partial<MachineWorker>} fields @param {() => Promise<unknown>} send @param {string} label @param {Redraw} redraw */
function change(m, fields, send, label, redraw) {
  const now = () => {
    const row = /** @type {MachineRow[] | undefined} */ (view?.machines)?.find((x) => x.id === m.id) ?? m;
    return /** @type {MachineWorker} */ (row.worker);
  };
  const was = Object.fromEntries(Object.keys(fields).map((k) => [k, /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (now()))[k]]));
  /** @param {Partial<MachineWorker>} vals */
  const set = (vals) => {
    Object.assign(now(), vals);
    redraw();
  };
  optimistic({ key: `machine-worker:${m.id}`, sets: `machine-worker:${m.id}:${Object.keys(fields)}`, apply: () => set(fields), send, undo: () => set(was), label });
}

/** @param {MachineRow} m @param {Redraw} redraw */
function workerSwitch(m, redraw) {
  const { on } = /** @type {MachineWorker} */ (m.worker);
  const why = on || mine(m) ? null : 'Only its owner can switch this on';
  const flip = () => change(m, { on: !on }, () => api(`api/machines/${m.id}`, { method: 'PATCH', body: { worker: !on } }), `switch Minion turns ${on ? 'off' : 'on'} for ${m.name}`, redraw);
  return h('button', {
    type: 'button',
    class: 'rules-switch',
    role: 'switch',
    id: `worker-switch-${m.id}`,
    'aria-checked': String(on),
    'aria-label': `Minion turns on ${m.name}`,
    disabled: !!why,
    title: why ?? (on ? 'Start no more minions there; the ones running finish' : "Let its owner's minions run there"),
    onclick: flip,
  });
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

/** The caps being typed, until that PC's own change under them; else its own, or the starting ones. @param {MachineRow} m @param {Kept} k @returns {MachineWorkerCaps} */
const capsFor = (m, k) => {
  const own = /** @type {MachineWorker} */ (m.worker).caps;
  if (!k.caps || k.capsOver !== JSON.stringify(own)) return own ?? WORKER_CAPS;
  // A cap set on the page has no box here, so what was typed in it before goes back to that PC's own.
  const page = m.roles?.find((r) => r.role === 'turns')?.caps ?? {};
  const typed = Object.entries(k.caps).filter(([key]) => page[/** @type {keyof MachineWorkerCaps} */ (key)] == null);
  return { ...(own ?? WORKER_CAPS), ...Object.fromEntries(typed) };
};

/** The caps typed for an install: each left blank is sized from that PC (#2250). @param {Kept} k @returns {Partial<MachineWorkerCaps>} */
const typedCaps = (k) => k.typed ?? {};

/** Four numbers its owner sets; the command below follows them as they are typed. `install`: blank means that PC's own size. @param {MachineRow} m @param {Kept} k @param {() => void} follow @param {boolean} [install] @param {Redraw} [redraw] */
function capsInputs(m, k, follow, install = false, redraw = () => {}) {
  const set = install ? typedCaps(k) : capsFor(m, k);
  /** @param {keyof MachineWorkerCaps} key @param {string} label @param {string} unit */
  const field = (key, label, unit) => {
    // A cap set on the page wins over that PC's own, so a number typed here would do nothing (Cara, 2026-12-23).
    const page = install ? null : m.roles?.find((r) => r.role === 'turns')?.caps[key];
    if (page != null)
      return h(
        'div',
        { class: 'worker-cap worker-cap-page', 'data-cap': key },
        h('span', {}, label),
        h('span', {}, `Set on this page: ${page}${unit ? ` ${unit}` : ''}`),
        h('button', { type: 'button', class: 'link small', 'aria-label': `Change the ${label} cap set on this page`, onclick: () => raiseTurnsCap(m.id, key, redraw) }, 'Change it'),
      );
    const [min, max] = WORKER_LIMITS[key];
    const input = /** @type {HTMLInputElement} */ (
      h('input', {
        type: 'text',
        inputmode: 'numeric',
        id: `worker-cap-${m.id}-${key}`,
        value: String(set[key] ?? ''),
        placeholder: install ? 'auto' : null,
        maxlength: String(max).length,
        title: `${min} to ${max}${unit ? ` ${unit}` : ''}${install ? '; blank: sized from that PC' : ''}`,
        'aria-label': `${label}${unit ? ` (${unit})` : ''}`,
      })
    );
    input.oninput = () => {
      const n = /^[1-9]\d*$/.test(input.value.trim()) && Number(input.value) >= min && Number(input.value) <= max ? Number(input.value) : null;
      const blank = install && !input.value.trim();
      input.setAttribute('aria-invalid', String(n === null && !blank));
      if (install && (blank || n !== null)) {
        const { [key]: _, ...rest } = typedCaps(k);
        k.typed = blank || n === null ? rest : { ...rest, [key]: n };
        return follow();
      }
      // Half-typed, or out of bounds: the command keeps the last number that was neither.
      if (n === null) return;
      k.caps = { ...capsFor(m, k), [key]: n };
      k.capsOver = JSON.stringify(/** @type {MachineWorker} */ (m.worker).caps);
      follow();
    };
    return h('label', { class: 'worker-cap' }, h('span', {}, label), h('span', { class: 'worker-cap-box' }, input, unit ? h('i', {}, unit) : null));
  };
  return h('div', { class: 'worker-caps' }, field('workers', 'Minions at once', ''), field('threads', 'CPU threads', ''), field('memory_gb', 'Memory', 'GB'), field('disk_gb', 'Disk', 'GB'));
}

/** The install command with this PC's own values. Its token is asked for once, when the block is first seen. @param {MachineRow} m @param {Kept} k @param {Redraw} redraw */
function installBlock(m, k, redraw) {
  if (!m.token_showable) return h('p', { class: 'cui-notice', 'data-tone': 'info' }, 'This machine was linked before Citadel kept tokens, so the command can\'t be filled in. Press "New token" below once; then it shows here. Whatever is connected with the old token has to be installed again.');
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
  const box = h('div', { class: 'worker-command' });
  const draw = () => {
    box.replaceChildren(shell(win ? 'powershell' : 'bash', (win ? machineSetupWorkerWindows : machineSetupWorkerLinux)(/** @type {NonNullable<Kept['link']>} */ (k.link).agent_url, /** @type {NonNullable<Kept['link']>} */ (k.link).token, typedCaps(k))));
  };
  draw();
  /** @param {string} os @param {string} label */
  const tab = (os, label) => h('button', { type: 'button', class: `chip${(os === 'windows') === win ? ' on' : ''}`, 'aria-pressed': String((os === 'windows') === win), onclick: () => ((k.os = os), redraw()) }, label);
  return h(
    'div',
    { class: 'worker-install' },
    /** @type {MachineWorker} */ (m.worker).host ? null : h('div', { class: 'row worker-os', role: 'group', 'aria-label': 'That PC runs' }, tab('windows', 'Windows'), tab('linux', 'Linux')),
    capsInputs(m, k, draw, true),
    h('p', { class: 'muted small' }, 'Left on auto, a cap is sized from that PC: about three quarters of its CPU threads and memory (the rest stays free for you and CI), and a minion per 3 of its threads, with 3 GB of memory for each.'),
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

/** Changing caps on a worker that is set up: the numbers, and the command that makes them so there. @param {MachineRow} m @param {Kept} k @param {Redraw} redraw */
function capsBlock(m, k, redraw) {
  const box = h('div', { class: 'worker-command' });
  const draw = () => {
    const caps = capsFor(m, k);
    const same = Object.keys(WORKER_CAPS).every((key) => caps[/** @type {keyof MachineWorkerCaps} */ (key)] === /** @type {MachineWorker} */ (m.worker).caps?.[/** @type {keyof MachineWorkerCaps} */ (key)]);
    box.replaceChildren(same ? h('p', { class: 'muted small' }, 'These are its caps now. Change a number to get the command that sets it there.') : shell(/** @type {MachineWorker} */ (m.worker).wsl ? 'powershell' : 'bash', workerCapsCommand(/** @type {MachineWorker} */ (m.worker).wsl, caps)));
  };
  draw();
  return h('div', {}, h('p', { class: 'muted small' }, 'Nothing is saved here: a new number makes a command for you to run on that PC.'), capsInputs(m, k, draw, false, redraw), box);
}

/** @param {MachineRow} m @param {Kept} k */
function signIns(m, k) {
  const w = /** @type {MachineWorker} */ (m.worker);
  const win = w.wsl;
  const tag = win ? 'powershell' : 'bash';
  /** @param {string} name @param {boolean | null} is @param {string} [word] */
  const chip = (name, is, word) => toneChip(is ? 'ok' : is === false ? 'warn' : 'neutral', `${name}: ${word ?? (is ? 'signed in' : is === false ? 'not signed in' : w.signin_why ? "couldn't check" : 'checking')}`);
  const claudeNote = 'Claude Code opens its own sign-in. Type /exit once it says you are in.';
  // Linked accounts (#2061): each signs in there into its own folder, and a turn runs only on one signed in there. One account
  // keeps the single Claude step, unless it is signed in there to another organization: that says which and why.
  const one = w.accounts?.length === 1 ? w.accounts[0] : null;
  const several = (w.accounts?.length ?? 0) > 1 || one?.there === 'other';
  const scheme = location.hash.match(/^#\/p\/(\d+)/)?.[1];
  const yours = () => (scheme ? h('a', { href: `#/p/${scheme}/account` }, 'Settings → Your account') : 'Settings → Your account');
  /** @typedef {[string, boolean | null, string, (string | Node)[], string?]} SignStep */
  /** @type {SignStep[]} */
  const claude = several
    ? (w.accounts ?? []).map((a) => [
        `Claude account ${a.n}`,
        a.there === 'in',
        `signin ${a.n}`,
        a.there === 'other' ? [`This PC is signed in to a different Claude organization than your account ${a.n} in Citadel: sign in again and pick that account's organization.`] : ['Sign in with the account that ', yours(), ` lists as account ${a.n}.`],
        a.there === 'other' ? 'other organization' : undefined,
      ])
    : [['Claude', one ? one.there === 'in' : w.signed_in, 'signin', [claudeNote]]];
  /** @type {SignStep[]} */
  const steps = [...claude, ['GitHub', w.github, 'signin-github', ['So turns can push and open pull requests as you.']]];
  /** @param {SignStep} step */
  const how = ([name, , verb, note]) => h('div', { class: 'worker-sign' }, h('p', { class: 'small' }, h('b', {}, `${name}:`), ' ', ...note), shell(tag, workerCommand(win, verb)));
  const todo = steps.filter(([, is]) => is === false);
  const done = steps.filter(([, is]) => is !== false);
  return h(
    'section',
    { class: 'worker-part' },
    h('div', { class: 'worker-part-head' }, h('h4', {}, 'Sign-ins there'), ...steps.map(([name, is, , , word]) => chip(name, is, word))),
    steps.some(([, is]) => is === null) && w.signin_why ? h('p', { class: 'muted small' }, `Couldn't check: ${w.signin_why.replace(/\.$/, '')}. It tries again in a few minutes.`) : null,
    w.image?.state === 'building' && todo.length ? h('p', { class: 'muted small' }, 'These work once its image is built.') : null,
    todo.length ? h('p', { class: 'small' }, `In ${win ? 'PowerShell' : 'a terminal'} on that PC:`, several && todo.some(([name]) => name !== 'GitHub') ? ` ${claudeNote}` : '') : null,
    ...todo.map(how),
    h('p', { class: 'muted small' }, several ? "You sign in on that PC yourself. Citadel sees only whether a sign-in is there, and its organization's id. A turn there runs on one of your accounts signed in there." : 'You sign in on that PC yourself. Citadel sees only whether a sign-in is there.'),
    done.length ? folded(k, 'sign', 'Sign in again', ...done.map(how)) : null,
  );
}

/** @type {Record<string, string>} */
const MARK = { waiting: '○', running: '', ok: '✓', fail: '✕' };
/** @type {Record<string, string>} */
const STATE_WORD = { waiting: 'not run yet', running: 'running', ok: 'passed', fail: 'failed' };

/** @param {MachineRow} m @param {Redraw} redraw */
function selfTest(m, redraw) {
  const w = /** @type {MachineWorker} */ (m.worker);
  /** @type {MachineCheckLine[]} */
  const blank = Object.entries(WORKER_CHECKS).map(([key, name]) => ({ key, name, state: 'waiting', text: '' }));
  const test = w.test;
  const running = !!test && !test.done;
  const building = w.image?.state === 'building';
  const why = !w.here ? "Its worker isn't connected" : building ? 'Once its image is built' : running ? 'Running now' : null;
  const run = () => change(m, { test: { id: '', at: Date.now(), done: null, ok: false, why: null, lines: blank } }, () => api(`api/machines/${m.id}/self-test`, { method: 'POST' }), `run ${m.name}'s self-test`, redraw);
  const lines = test?.lines ?? blank;
  const passed = lines.filter((l) => l.state === 'ok').length;
  return h(
    'section',
    { class: 'worker-part' },
    h(
      'div',
      { class: 'worker-part-head' },
      h('h4', {}, 'Self-test'),
      test ? toneChip(running ? 'info' : test.ok ? 'ok' : 'danger', running ? `${passed} of ${lines.length}` : test.ok ? 'All passed' : `${lines.length - passed} of ${lines.length} failed`) : toneChip('neutral', 'Not run yet'),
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

/** The folders its owner lets marked minions use, from the worker's own config there, and the command that changes them. @param {MachineRow} m @param {Kept} k */
function hostFolders(m, k) {
  const w = /** @type {MachineWorker} */ (m.worker);
  const win = w.wsl;
  const tag = win ? 'powershell' : 'bash';
  const list = w.folders ?? [];
  const ask = k.folder;
  const box = h('div', { class: 'worker-command' });
  const draw = () => {
    const name = ask.name.trim();
    const path = ask.path.trim();
    box.replaceChildren(FOLDER_NAME.test(name) && path ? shell(tag, workerCommand(win, `folder add ${name} ${quoted(win, path)}${ask.write ? ' --write' : ''}`)) : h('p', { class: 'muted small' }, "Type a short name (a-z, 0-9, - and _) and the folder's full path to get the command that adds it."));
  };
  /** @param {'name' | 'path'} key @param {string} label @param {string} place */
  const field = (key, label, place) => {
    const input = /** @type {HTMLInputElement} */ (h('input', { type: 'text', value: ask[key], placeholder: place, 'aria-label': label, spellcheck: 'false', autocomplete: 'off' }));
    input.oninput = () => {
      ask[key] = input.value;
      if (key === 'name') input.setAttribute('aria-invalid', String(!!input.value.trim() && !FOLDER_NAME.test(input.value.trim())));
      draw();
    };
    return h('label', { class: 'worker-cap' }, h('span', {}, label), input);
  };
  const write = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', checked: ask.write }));
  write.onchange = () => {
    ask.write = write.checked;
    draw();
  };
  draw();
  return h(
    'section',
    { class: 'worker-part' },
    h('div', { class: 'worker-part-head' }, h('h4', {}, 'Folders minions may use')),
    h('p', { class: 'muted small' }, `Only a minion marked to run on ${m.name}, on its owner's turn, sees these, at /host/<name>. Every other turn there sees none.`),
    w.folders === null
      ? h('p', { class: 'muted small' }, 'Shown once that PC is back.')
      : list.length
        ? h('ul', { class: 'worker-reach' }, ...list.map((f) => h('li', {}, h('code', {}, `/host/${f.name}`), h('span', { class: 'worker-reach-path' }, f.path), toneChip(f.write ? 'warn' : 'neutral', f.write ? 'read-write' : 'read-only'), f.ready ? null : toneChip('warn', 'not mounted'))))
        : h('p', { class: 'muted small' }, 'None yet.'),
    ...(w.folder_problems ?? []).map((p) => h('p', { class: 'cui-notice', 'data-tone': 'danger' }, p)),
    h('p', { class: 'small worker-reach-warn' }, h('b', {}, "Citadel can't roll these folders back."), ' What a minion changes or deletes there stays changed. Keep a backup of anything in them you care about, and give write access only where you need it.'),
    mine(m)
      ? folded(
          k,
          'folders',
          'Add or remove a folder',
          h(
            'div',
            { class: 'worker-install' },
            h('div', { class: 'worker-caps worker-folder-ask' }, field('name', 'Name', 'docs'), field('path', 'Path on that PC', win ? 'C:\\Users\\you\\Documents' : '/home/you/docs')),
            h('label', { class: 'small worker-folder-write' }, write, 'Minions may write there (read-only otherwise)'),
            h('p', { class: 'small' }, `In ${win ? 'PowerShell' : 'a terminal'} on that PC:`),
            box,
            ...list.map((f) => h('div', { class: 'worker-sign' }, h('p', { class: 'small' }, `To remove ${f.name}:`), shell(tag, workerCommand(win, `folder remove ${f.name}`)))),
          ),
        )
      : null,
  );
}

const PROGRAMS_EXAMPLE = `"programs": {
  "notepad": {
    "path": "C:\\\\Windows\\\\notepad.exe",
    "about": "Notepad",
    "args": true
  }
}`;

/** The programs its owner lets marked minions start (run_on_host), from that PC's agent config, and how to change them. @param {MachineRow} m @param {Kept} k */
function hostPrograms(m, k) {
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
      ? h('p', { class: 'muted small' }, 'Add, change or take one out under Details on this card: its agent writes the file.')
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

/** What fills the worker's disk, as a bar up to its cap and in words (#2924); null when it hasn't said. @param {MachineWorker} w @param {number | null} cap */
function diskBar(w, cap) {
  const p = w.disk_parts;
  if (!p || !w.disk_gb) return null;
  const all = /** @type {[string, string, number][]} */ ([
    ['minions', 'minion files', p.minions],
    ['images', 'images', p.images],
    ['caches', 'build caches', p.caches],
    ['other', 'other', p.other],
  ]).filter(([, , gb]) => gb >= 0.1);
  const of = Math.max(cap ?? 0, w.disk_gb);
  const words = all.map(([, word, gb]) => `${word} ${gb} GB`).join(', ');
  const bar = h(
    'div',
    { class: 'mcard-split', role: 'img', 'aria-label': `What fills its disk: ${words}` },
    ...all.map(([part, , gb]) => {
      const el = h('div', { class: `disk-${part}` });
      el.style.setProperty('flex-basis', `${(gb / of) * 100}%`);
      return el;
    }),
  );
  return h('div', { class: 'mcard-split-wrap worker-disk' }, h('b', { class: 'small' }, 'What fills its disk'), bar, h('div', { class: 'worker-disk-key small' }, ...all.map(([part, word, gb]) => h('span', {}, h('i', { class: `disk-${part}`, 'aria-hidden': 'true' }), `${word} ${gb} GB`))));
}

/** The Minion turns part of an opened row; inside its role card (`bare`), without its own switch and border. @param {MachineRow} m @param {Redraw} redraw @param {{ bare?: boolean }} [opts] */
export function workerSection(m, redraw, { bare = false } = {}) {
  const w = /** @type {MachineWorker} */ (m.worker);
  const k = keptFor(m.id);
  const st = workerState(m);
  const head = h('div', { class: 'worker-head' }, workerSwitch(m, redraw), h('div', { class: 'worker-head-text' }, h('span', { class: 'worker-head-line' }, h('b', {}, 'Minion turns'), w.on ? toneChip(st.tone, st.word) : null), h('span', { class: 'muted small' }, st.why)));
  if (!w.on) return bare ? h('div', { class: 'worker worker-bare' }) : h('div', { class: 'worker', 'data-tone': 'neutral' }, head);
  const owner = mine(m);
  const caps = heldCaps(m);
  return h(
    'div',
    { class: `worker${bare ? ' worker-bare' : ''}`, 'data-tone': st.tone },
    // On the card, the tile above has said why a stopped one stopped.
    bare ? (st.stopped ? null : h('span', { class: 'muted small' }, st.why)) : head,
    w.here && caps && w.caps
      ? statTiles([caps.workers, 'minions at once', 'running'], [caps.threads, 'CPU threads', 'running'], [`${caps.memory_gb} GB`, 'memory', 'running'], [`${w.disk_gb === null ? caps.disk_gb : Math.round(w.disk_gb)} GB`, w.disk_gb === null ? 'disk' : `disk of ${caps.disk_gb}`, w.full ? 'waiting' : 'running'])
      : null,
    diskBar(w, caps?.disk_gb ?? null),
    owner ? null : h('p', { class: 'muted small' }, 'Its owner sets it up, signs in and sets its caps.'),
    owner && !w.host ? h('section', { class: 'worker-part' }, h('div', { class: 'worker-part-head' }, h('h4', {}, 'Run once on that PC')), installBlock(m, k, redraw)) : null,
    owner && w.here ? signIns(m, k) : null,
    w.host ? hostFolders(m, k) : null,
    w.host && w.wsl ? hostPrograms(m, k) : null,
    w.host ? selfTest(m, redraw) : null,
    owner && w.host ? folded(k, 'caps', bare ? "Change that PC's own caps (used where the page leaves one blank)" : 'Change its caps', capsBlock(m, k, redraw)) : null,
    // Closed until asked for: its command shows the token, and fetches it only then.
    owner && w.host ? again(m, k, redraw) : null,
  );
}

/** Its owner's sign-ins there on their own (take B's For me tile, Build 10 H3): the same steps as in its section. @param {MachineRow} m */
export const signInPart = (m) => signIns(m, keptFor(m.id));

/** The install command again, for an update or a new token, once the block is opened. @param {MachineRow} m @param {Kept} k @param {Redraw} redraw */
function again(m, k, redraw) {
  const el = folded(k, 'again', 'Show the install command again', k.open.has('again') ? installBlock(m, k, redraw) : null);
  el.addEventListener('toggle', () => el.open && el.childElementCount === 1 && redraw());
  return el;
}
