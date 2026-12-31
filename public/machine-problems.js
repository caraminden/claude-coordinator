// What is wrong with your computers, one entry per cause, each with its fix in it (#3106; Cara, 2026-12-29: "B · It comes to
// Needs you, with the fix in it"). One list from the server (src/machine-problems.ts), drawn by the same part in Needs you,
// over a phone's chat, on Home and on the Machines page.
/** @import { MachineRole, MachineRow } from './types.js' */
/** @import { MachineProblem } from './types/list.js' */
import { api, h, heldWhilePressed, pacificClock, pacificIso, pacificStamp, view } from './base.js';
import { copiesPart } from './machine-agent-copies.js';
import { picksPart } from './machine-card.js';
import { allRows } from './machine-rows.js';
import { signInFlow, signingIn, startSignIn } from './machine-signin.js';
import { roleNote } from './machine-role-cards.js';
import { diskBar, installPart, signInCommand, toSignIn } from './machine-worker-row.js';
import { setupPart } from './role-setup-card.js';
import { copyText, markdownElement } from './ui/markdown.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @typedef {'strip' | 'line' | 'home' | 'page'} Place where the list is drawn */

/** The server's list; null until it has come. @type {MachineProblem[] | null} */
let list = null;
/** Pressed here, so its going is said: "Fixed". @type {Set<string>} */
const pressed = new Set();
/** A press on its way: what its button says meanwhile, by entry. @type {Map<string, string>} */
const sending = new Map();
/** Just fixed: what is said until it goes, and where it stood. @type {Map<string, { p: MachineProblem, at: number }>} */
const fixed = new Map();
/** Opened under an entry: its details, or what its button opens (`<id> act`). @type {Set<string>} */
const opened = new Set();
/** Sign-ins pressed: how many there were, and the last one finished, so the next account's starts by itself. @type {Map<string, { of: number, last: string }>} */
const rounds = new Map();
/** Connect panels, which draw themselves. @type {Map<string, HTMLElement>} */
const panels = new Map();
/** How long "Fixed" stays. */
const FIXED_MS = 2600;

// ---------- the words ----------

/** "since 10:52 AM PST today", "last refused …, start not recorded", or "seen since …" where Citadel only knows when it first saw it. @param {Pick<MachineProblem, 'since' | 'exact' | 'last'>} p @param {number} [now] */
export function sinceWords(p, now = Date.now()) {
  const at = (/** @type {number} */ ms) => {
    const day = pacificIso(ms);
    return day === pacificIso(now) ? `${pacificClock(ms)} today` : day === pacificIso(now - 86_400_000) ? `${pacificClock(ms)} yesterday` : pacificStamp(ms);
  };
  if (p.last) return `last refused ${at(p.last)}, start not recorded`;
  return `${p.exact ? 'since' : 'seen since'} ${at(p.since)}`;
}

/** What a press that worked says: what runs there again, or what else still keeps that work off. @param {MachineProblem} p @param {MachineProblem[]} left */
export function fixedWords(p, left) {
  const more = left.filter((x) => x.id !== p.id && x.machine === p.machine && x.work === p.work && x.clears).map((x) => /** @type {string} */ (x.clears));
  return [p.fixed, more.length ? `${p.still} ${new Intl.ListFormat('en').format(more)}.` : p.done].filter(Boolean).join(' ');
}

/** How many its owner can fix. @param {MachineProblem[]} ps */
export const toFix = (ps) => ps.filter((p) => p.counts).length;

/** What is open now. */
export const problems = () => list ?? [];
/** What is wrong with one computer or the VMs on it. @param {MachineRow} m */
export const problemsAt = (m) => {
  const ids = new Set(allRows([m]).map((x) => x.id));
  const names = new Set(allRows([m]).map((x) => x.name));
  return problems().filter((p) => ids.has(p.machine) || p.also.some((n) => names.has(n)));
};

// ---------- the list coming in ----------

/** The server's list replaces the one here; one pressed here that went says so for a moment first. @param {MachineProblem[] | undefined} next */
export function takeProblems(next) {
  if (!Array.isArray(next)) return;
  const was = list ?? [];
  list = next;
  const open = new Set(next.map((p) => p.id));
  was.forEach((p, at) => {
    if (open.has(p.id)) return;
    sending.delete(p.id);
    for (const key of panels.keys()) if (key.startsWith(`${p.id} `)) panels.delete(key);
    opened.delete(p.id);
    opened.delete(`${p.id} act`);
    rounds.delete(p.id);
    // A computer that went away took its other entries along: nothing was fixed.
    if (!pressed.delete(p.id) || next.some((x) => x.machine === p.machine && (x.kind === 'away' || x.kind === 'off'))) return;
    fixed.set(p.id, { p, at });
    setTimeout(() => (fixed.delete(p.id), drawProblems()), FIXED_MS);
  });
  for (const id of open) fixed.delete(id);
  nextSignIn();
  drawProblems();
}

/** Ask for the list again: the page's first draw, and after the stream was down. */
export function loadProblems() {
  const from = signedOut;
  return api('api/machine-problems').then(
    (next) => void (from === signedOut && takeProblems(next)),
    () => {},
  );
}
let asked = false;
/** How many times this page was signed out: an answer asked for before the last isn't the next person's (#3202). */
let signedOut = 0;

/** Signing out: the next person asks for their own. Nothing is drawn here, as drawing the strip would ask again at once. */
export function forgetProblems() {
  signedOut++;
  asked = false;
  list = null;
  for (const kept of [pressed, sending, fixed, opened, rounds, panels, hosts]) kept.clear();
}

/** A finished sign-in with another account to go starts that one's (Cara's pick: "Sign-in 1 of 2"). */
function nextSignIn() {
  for (const [id, r] of rounds) {
    const p = problems().find((x) => x.id === id);
    const m = p && rowOf(p);
    const s = m?.worker?.signin;
    if (!p || !m || s?.step !== 'done' || s.id === r.last) continue;
    r.last = s.id;
    const n = toSignIn(m, s.n)?.n;
    if (n) void startSignIn(m, n, drawProblems);
  }
}

/** Its computer's row, once the page has them. @param {MachineProblem} p @returns {MachineRow | undefined} */
const rowOf = (p) => allRows(/** @type {MachineRow[]} */ (view?.machines ?? [])).find((m) => m.id === p.machine);

/** Its row, asked for when this page doesn't hold it yet. @param {MachineProblem} p */
async function rowFor(p) {
  if (!rowOf(p) && view) view.machines = await api('api/machines');
  return rowOf(p);
}

// ---------- what a button does ----------

/** Show it under way at once, send it, and keep it so until the server's list says how it stands. @param {MachineProblem} p @param {string} busy @param {() => Promise<unknown>} send @param {string} label */
function press(p, busy, send, label) {
  void optimistic({
    key: `machine-problem:${p.id}`,
    apply: () => {
      sending.set(p.id, busy);
      pressed.add(p.id);
      drawProblems();
    },
    send: async () => {
      await send();
      await loadProblems();
      sending.delete(p.id);
      drawProblems();
    },
    undo: () => {
      sending.delete(p.id);
      pressed.delete(p.id);
      drawProblems();
    },
    label,
  });
}

/** Open or shut a part under an entry. @param {string} key */
const flip = (key) => {
  if (!opened.delete(key)) opened.add(key);
  drawProblems();
};

/** @param {string} name */
const unread = (name) => void toast(`Couldn’t read ${name}. Try again.`, { tone: 'danger' });

/** Open its computer's settings on the Machines page. @param {MachineProblem} p */
async function toRow(p) {
  const row = await rowFor(p).catch(() => undefined);
  if (!row) return unread(p.name);
  (await import('./settings-machines.js')).showRow(row, p.act?.role ?? (p.act?.kind === 'fix' ? 'tools' : null));
}

/** @param {MachineProblem} p */
async function act(p) {
  const a = /** @type {NonNullable<MachineProblem['act']>} */ (p.act);
  const to = `api/machines/${p.machine}`;
  const post = (/** @type {string} */ path, /** @type {object | undefined} */ body = undefined) => api(`${to}/${path}`, { method: 'POST', body });
  const name = p.name;
  /** Change one of its settings, with an Undo to what it was. @param {'caps' | 'projects'} key @param {(r: MachineRole | undefined) => object} was @param {object} next @param {string} said */
  const change = async (key, was, next, said) => {
    const role = a.role ?? 'turns';
    const send = (/** @type {object} */ v) => api(`${to}/roles`, { method: 'PATCH', body: { role, [key]: v } });
    const before = was((await rowFor(p))?.roles?.find((r) => r.role === role));
    await send(next);
    pressed.add(p.id);
    toast(said, {
      undo: {
        run: async () => {
          await send(before);
          await loadProblems();
        },
      },
    });
  };
  switch (a.kind) {
    case 'test':
      return press(p, 'Testing, about a minute', () => post('self-test'), `run ${name}'s self-test`);
    case 'setup':
      return press(p, 'Setting up', () => post(`roles/${a.role}/setup`, { kind: 'setup' }), `set it up on ${name}`);
    case 'raise':
      return press(p, 'Raising it', () => change('caps', (r) => ({ disk_gb: r?.caps?.disk_gb ?? null }), { disk_gb: a.to }, `Its limit on ${name} is ${a.to} GB`), `raise the limit on ${name}`);
    case 'lend':
      return press(
        p,
        'Allowing them',
        () =>
          change(
            'projects',
            (r) => r?.projects ?? [],
            (view?.projects ?? []).map((x) => x.id),
            `All your schemes' minions may run on ${name}`,
          ),
        `let your schemes' minions run on ${name}`,
      );
    case 'msvc':
      return press(p, 'Asking it to install them', () => post('msvc-install'), `install the C++ Build Tools on ${name}`);
    case 'details':
      return flip(p.id);
    case 'role':
      if (a.role === 'tools') return toRow(p);
      pressed.add(p.id);
      if (!(rowOf(p) ?? (await rowFor(p).catch(() => undefined)))) return unread(name);
      return flip(`${p.id} act`);
    case 'fix': {
      const fix = /** @type {MachineRow & { fix?: string | null } | undefined} */ (await rowFor(p).catch(() => undefined))?.fix;
      if (fix === 'check') return press(p, 'Checking', () => post('check'), `check ${name}`);
      if (fix === 'workspace_tools') return press(p, 'Turning them on', () => api(to, { method: 'PATCH', body: { workspace_tools: true } }), `switch workspace tools on for ${name}`);
      return toRow(p);
    }
    default: {
      // These need the computer's row; with it here, the click itself shows the step.
      const m = rowOf(p) ?? (await rowFor(p).catch(() => undefined));
      if (!m) return unread(name);
      if (a.kind === 'github' || (a.kind === 'signin' && !m.worker?.signs)) {
        pressed.add(p.id);
        opened.add(`${p.id} act`);
        const copied = await copyText(signInCommand(m, a.kind === 'github' ? 'signin-github' : undefined));
        toast(copied ? `Copied. Paste it in ${terminalOf(m)} on ${name}` : 'Couldn’t copy it: the line is under the button', copied ? {} : { tone: 'warn' });
        return drawProblems();
      }
      if (a.kind === 'signin') {
        pressed.add(p.id);
        rounds.set(p.id, { of: a.rounds ?? 1, last: m.worker?.signin?.id ?? '' });
        if (!signingIn(m.worker?.signin)) void startSignIn(m, toSignIn(m)?.n ?? 1, drawProblems);
        return;
      }
      pressed.add(p.id);
      flip(`${p.id} act`);
    }
  }
}

/** A link to a computer's sign-in started it (#3037): its entry carries it on, account after account. True when it has one. @param {MachineRow} m */
export function carrySignIn(m) {
  const p = problems().find((x) => x.machine === m.id && x.act?.kind === 'signin');
  if (!p) return false;
  pressed.add(p.id);
  rounds.set(p.id, { of: p.act?.rounds ?? 1, last: '' });
  return true;
}

/** @param {MachineRow} m */
const terminalOf = (m) => (m.worker?.wsl ? 'PowerShell' : 'a terminal');
/** @param {string} tag @param {string} text */
const block = (tag, text) => markdownElement(`\`\`\`${tag}\n${text}\n\`\`\``);

/** The line to run at a computer whose worker can't be asked for a sign-in. @param {MachineRow} m @param {number} n */
export const terminalSteps = (m, n) => [h('p', {}, `Paste this in ${terminalOf(m)} on ${m.name}.`), block(m.worker?.wsl ? 'powershell' : 'bash', signInCommand(m, (m.worker?.accounts?.length ?? 0) > 1 || n > 1 ? `signin ${n}` : 'signin'))];

/** The sign-in as it stands, at one of the places that can show it at once: each code field keeps an id of its own. @param {MachineRow} m @param {NonNullable<import('./types.js').MachineWorker['signin']>} s @param {string} place */
export function flowAt(m, s, place) {
  const flow = signInFlow(m, s, whoOf(m, s.n), drawProblems);
  for (const el of flow.querySelectorAll('input, label')) el.setAttribute(el instanceof HTMLLabelElement ? 'for' : 'id', `machine-signin-code-${m.id}-${place}`);
  return flow;
}

/** Start one account's sign-in from outside the list (its chat card): the computer's entry shows it, and says Fixed once it goes. @param {MachineRow} m @param {number} n */
export function signInAt(m, n) {
  const p = problems().find((x) => x.machine === m.id && x.act?.kind === 'signin');
  if (p) pressed.add(p.id);
  void startSignIn(m, n, drawProblems);
}

/** What its button opened under it. @param {MachineProblem} p @param {Place} place */
function openedPart(p, place) {
  const m = rowOf(p);
  if (!m || !p.act) return null;
  const s = m.worker?.signin;
  if (p.act.kind === 'signin' && s && (signingIn(s) || s.step === 'failed')) {
    const r = rounds.get(p.id);
    const of = r?.of ?? 1;
    const flow = flowAt(m, s, place);
    return h('div', { class: 'mprob-more' }, of > 1 ? h('p', { class: 'mprob-round' }, `Sign-in ${Math.min(of, of - (p.act.rounds ?? 1) + 1)} of ${of}`) : null, flow);
  }
  if (!opened.has(`${p.id} act`)) return null;
  switch (p.act.kind) {
    case 'github':
    case 'signin':
      return h('div', { class: 'mprob-more' }, h('p', {}, `Paste this in ${terminalOf(m)} on ${p.name}. This entry goes once it is signed in.`), block(m.worker?.wsl ? 'powershell' : 'bash', signInCommand(m, p.act.kind === 'github' ? 'signin-github' : undefined)));
    case 'role': {
      const r = m.roles?.find((x) => x.role === p.act?.role);
      return r ? h('div', { class: 'mprob-more' }, p.kind === 'full' ? diskBar(m) : p.kind === 'nosetup' ? [installPart(m, drawProblems), setupPart(m, r, drawProblems)] : [h('p', {}, roleNote(m, r)), setupPart(m, r, drawProblems)]) : null;
    }
    case 'copies':
      return h('div', { class: 'mprob-more' }, copiesPart(m, drawProblems, true));
    case 'picks':
      return h(
        'div',
        { class: 'mprob-more' },
        picksPart(m, () => (opened.delete(`${p.id} act`), drawProblems())),
      );
    case 'connect': {
      const had = panels.get(`${p.id} ${place}`);
      if (had) return had;
      const el = h('div', { class: 'mprob-more' });
      panels.set(`${p.id} ${place}`, el);
      void import('./machine-connect.js').then((c) => c.openConnectPanel(el, { machine: m }));
      return el;
    }
    default:
      return null;
  }
}

/** Whose Claude login a sign-in is for. @param {MachineRow} m @param {number} n */
const whoOf = (m, n) => {
  if ((m.worker?.accounts?.length ?? 0) < 2) return [h('b', {}, 'your Claude account')];
  const p = view?.projectId ?? view?.projects?.[0]?.id;
  return [h('b', {}, `your Claude account ${n}`), ...(p ? [' (', h('a', { href: `#/p/${p}/account` }, 'which is that?'), ')'] : [])];
};

// ---------- one entry, the same everywhere ----------

/** @param {string} text */
const working = (text) => h('span', { class: 'mprob-busy', role: 'status' }, h('span', { class: 'cui-spin', 'aria-hidden': 'true' }), text);

/** @param {MachineProblem} p @param {Place} place */
function entry(p, place) {
  const s = p.act?.kind === 'signin' ? rowOf(p)?.worker?.signin : null;
  const busy = sending.get(p.id) ?? p.busy;
  const more = openedPart(p, place);
  const detail = opened.has(p.id);
  const opens = p.act && ['details', 'copies', 'picks', 'connect', 'role'].includes(p.act.kind);
  const go = busy ? working(`${busy}…`) : signingIn(s) ? null : p.act ? h('button', { type: 'button', class: 'mprob-act', 'aria-expanded': opens ? String(p.act.kind === 'details' ? detail : !!more) : null, onclick: () => void act(p) }, p.act.label) : h('span', { class: 'mprob-waits' }, p.waits?.text ?? '');
  const raw = p.details || p.command;
  return h(
    'div',
    { class: 'mprob', 'data-id': p.id, 'data-waits': p.counts ? null : 'true' },
    h('div', { class: 'mprob-what' }, p.what),
    h('div', { class: 'mprob-why' }, p.why),
    h(
      'div',
      { class: 'mprob-meta' },
      h('span', {}, sinceWords(p)),
      raw && p.act?.kind !== 'details' ? h('button', { type: 'button', class: 'mprob-link', 'aria-expanded': String(detail), onclick: () => flip(p.id) }, detail ? 'Hide details' : 'Details') : null,
      busy && p.act?.kind === 'setup' ? h('button', { type: 'button', class: 'mprob-link', onclick: () => void toRow(p) }, 'See each step') : null,
    ),
    go ? h('div', { class: 'mprob-go' }, go) : null,
    more,
    detail && raw ? h('div', { class: 'mprob-more' }, p.command ? [block(p.command.tag, p.command.text), p.command.after ? h('p', {}, p.command.after) : null] : null, p.details ? h('pre', { class: 'mprob-raw' }, p.details) : null) : null,
  );
}

/** @param {MachineProblem} p */
const goneEntry = (p) => h('div', { class: 'mprob', 'data-id': p.id, 'data-done': 'true', role: 'status' }, h('div', { class: 'mprob-what' }, fixedWords(p, problems())), h('div', { class: 'mprob-meta' }, 'Clears in a moment'), h('div', { class: 'mprob-go' }, h('span', { class: 'mprob-ok' }, '✓ Fixed')));

/** Whether anything is drawn: what is open, and what was just fixed. */
export const hasProblems = () => problems().length + fixed.size > 0;

/** Whether one just fixed still says so. */
export const justFixed = () => fixed.size > 0;

/** @type {Map<Place, HTMLElement>} */
const hosts = new Map();
/** @type {Map<string, () => void>} */
const watchers = new Map();
/** Run `fn` after each change of the list. @param {string} name @param {() => void} fn */
export const onProblems = (name, fn) => void watchers.set(name, fn);

/** The list for one place: one element for the whole session, which redraws itself. @param {Place} place */
export function problemsPart(place) {
  let el = hosts.get(place);
  if (!el) {
    el = h('div', { class: 'mprobs', 'data-place': place });
    hosts.set(place, el);
    fill(el, place);
  }
  if (!asked) {
    asked = true;
    void loadProblems();
  }
  return el;
}

/** @param {HTMLElement} el @param {Place} place */
function fill(el, place) {
  const rows = problems().map((p) => entry(p, place));
  for (const { p, at } of fixed.values()) rows.splice(at, 0, goneEntry(p));
  refill(el, rows);
  el.hidden = !rows.length;
}

/** Draw `el` again: a code half typed keeps its place (its text is kept by the sign-in). @param {HTMLElement} el @param {(Node | string)[]} rows */
export function refill(el, rows) {
  const at = document.activeElement instanceof HTMLInputElement && el.contains(document.activeElement) ? document.activeElement : null;
  el.replaceChildren(...rows);
  const back = at?.id ? document.getElementById(at.id) : null;
  if (!(back instanceof HTMLInputElement) || !at) return;
  back.value = at.value;
  back.focus({ preventScroll: true });
  back.setSelectionRange(at.selectionStart, at.selectionEnd);
}

/** Draw it everywhere it shows. */
export function drawProblems() {
  if (heldWhilePressed(drawProblems)) return;
  for (const [place, el] of hosts) fill(el, place);
  for (const el of document.querySelectorAll('.home-fix-count')) el.replaceWith(homeFixCount());
  for (const fn of watchers.values()) fn();
}

/** Home's count in the schemes list: what you can fix on your computers, nothing when that is none. */
export function homeFixCount() {
  const n = toFix(problems());
  return h('span', { class: 'home-fix-count', hidden: !n, title: n ? `${n} to fix on your computers` : null, 'aria-label': n ? `${n} to fix on your computers` : null }, n || '');
}

/** The Machines page's list on top, from a row's "N to fix ↑". */
export const showToFix = () => document.getElementById('machine-to-fix')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
