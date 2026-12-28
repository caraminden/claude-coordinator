// Sign in to Claude on a connected computer from this page (#3025): the button starts Claude Code's own sign-in there, its
// link shows here, and the code goes back (src/worker-signin.ts). The login itself never leaves that computer.
import { api, h, view } from './base.js';
import { optimistic } from './ui/optimistic.js';

/** @import { MachineRow, MachineWorker } from './types.js' */
/** @typedef {() => void} Redraw */
/** @typedef {NonNullable<MachineWorker['signin']>} SignIn */
/** @typedef {{ id: string, url: string | null, error: string | null, code: string }} Held Anthropic's link, asked for by its owner's page alone, and the code as typed so far */

/** By machine id. @type {Map<number, Held>} */
const held = new Map();

/** The row's worker as the page holds it now. @param {MachineRow} m @returns {MachineWorker} */
function worker(m) {
  const rows = /** @type {MachineRow[] | undefined} */ (view?.machines);
  return /** @type {MachineWorker} */ ((rows?.find((x) => x.id === m.id) ?? m).worker);
}
/** Whether one is under way, so no other can start. @param {SignIn | null | undefined} s */
export const signingIn = (s) => !!s && s.step !== 'done' && s.step !== 'failed';

/** @typedef {{ next: SignIn | null, was: SignIn | null, at: MachineWorker, heard: boolean }} Sending `next` shows; `was` is what the server says beneath it, in the row's worker `at` */

/** The last click not answered yet, by machine id. @type {Map<number, Sending>} */
const sending = new Map();

/** A machines update came before the answer: what was clicked stays on show over it. @param {MachineRow[]} machines */
export function keepSignIns(machines) {
  for (const m of machines) {
    const it = sending.get(m.id);
    if (!it || !m.worker || m.worker === it.at) continue;
    const now = m.worker.signin ?? null;
    if (now?.id !== it.was?.id || now?.step !== it.was?.step) it.heard = true;
    Object.assign(it, { was: now, at: m.worker });
    m.worker.signin = it.next;
  }
}

/** Show the sign-in as `next` at once, with its request behind. @param {MachineRow} m @param {SignIn | null} next @param {() => Promise<unknown>} send @param {string} label @param {Redraw} redraw */
function step(m, next, send, label, redraw) {
  /** @type {Sending} */
  let mine;
  const last = () => sending.get(m.id) === mine; // a Cancel can still be on its way when the next start is clicked
  /** What the server last said stands again. */
  const back = () => {
    if (!last()) return;
    sending.delete(m.id);
    mine.at.signin = mine.was;
    redraw();
  };
  return optimistic({
    key: `machine-signin:${m.id}`,
    sets: `machine-signin:${m.id}`,
    // Read here, not above: a Retry runs this again, on the row as it is then.
    apply: () => {
      const at = worker(m);
      const before = sending.get(m.id);
      mine = { next, was: before?.at === at ? before.was : (at.signin ?? null), at, heard: false };
      sending.set(m.id, mine);
      at.signin = next;
      redraw();
    },
    send: async () => {
      mine.heard = false; // anything heard until now was about the click before it
      await send();
      const later = sending.get(m.id);
      if (later && !last()) later.was = next;
      // Taken: `next` stays until the server's word on it comes, or gives way to it when that came first.
      else if (mine.heard) back();
      else sending.delete(m.id);
    },
    undo: back,
    label,
  });
}

const path = (/** @type {MachineRow} */ m) => `api/machines/${m.id}/claude-signin`;

/** @param {MachineRow} m @param {number} n @param {Redraw} redraw */
export const startSignIn = (m, n, redraw) => step(m, { id: '', n, step: 'starting', why: null }, () => api(path(m), { method: 'POST', body: { account: n } }), `start the sign-in on ${m.name}`, redraw);

/** @param {MachineRow} m @param {SignIn} s @param {Redraw} redraw */
const putAway = (m, s, redraw) => step(m, null, () => api(`${path(m)}?id=${s.id}`, { method: 'DELETE' }), `stop the sign-in on ${m.name}`, redraw);

/** Its link, asked for once. @param {MachineRow} m @param {SignIn} s @param {Redraw} redraw @returns {Held} */
function linkOf(m, s, redraw) {
  const has = held.get(m.id);
  if (has?.id === s.id) return has;
  /** @type {Held} */
  const now = { id: s.id, url: null, error: null, code: '' };
  held.set(m.id, now);
  api(path(m))
    .then(
      (r) => (r.link?.id === s.id ? (now.url = r.link.url) : (now.error = 'That link is no longer there.')),
      (err) => (now.error = err.message),
    )
    .then(redraw);
  return now;
}

/** @param {string} text */
const busy = (text) => h('p', { class: 'worker-login-busy', role: 'status' }, h('span', { class: 'cui-spin' }), text);

/** How the sign-in stands, under its account's line. @param {MachineRow} m @param {SignIn} s @param {(Node | string)[]} which whose login to use @param {Redraw} redraw */
export function signInFlow(m, s, which, redraw) {
  if (!signingIn(s)) held.delete(m.id); // the link and the code are of no more use
  const cancel = h('button', { type: 'button', class: 'secondary small', disabled: !s.id, onclick: () => putAway(m, s, redraw) }, 'Cancel');
  const row = (/** @type {(Node | string | null)[]} */ ...inside) => h('div', { class: 'worker-login-flow' }, ...inside);
  if (s.step === 'done') return row(h('p', { class: 'cui-notice', 'data-tone': 'ok', role: 'status' }, `Signed in. Your minions on ${m.name} use this login from now on.`));
  if (s.step === 'failed') return row(h('p', { class: 'cui-notice', 'data-tone': 'danger', role: 'alert' }, `${(s.why ?? 'It did not work').replace(/[.\s]*$/, '.')} Any login it had there is unchanged.${m.worker?.here ? '' : ' Try again once it is back online.'}`));
  if (s.step === 'checking') return row(busy(`Checking the code on ${m.name}…`));
  if (s.step === 'starting') return row(busy(`Starting Claude Code's sign-in on ${m.name}. The link takes a few seconds…`), cancel);
  const link = linkOf(m, s, redraw);
  if (link.error) return row(h('p', { class: 'cui-notice', 'data-tone': 'danger', role: 'alert' }, `Couldn't get the link: ${link.error}`), h('div', { class: 'worker-login-acts' }, h('button', { type: 'button', class: 'small', onclick: () => (held.delete(m.id), redraw()) }, 'Get the link again'), cancel));
  if (!link.url) return row(busy('Getting the link…'), cancel);
  const id = `machine-signin-code-${m.id}`;
  const code = h('input', { id, value: link.code, placeholder: 'Paste the code here', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', required: true, maxlength: 2000 });
  code.addEventListener('input', () => (link.code = code.value));
  const form = h('form', { class: 'worker-login-code' }, code, h('div', { class: 'worker-login-acts' }, h('button', { type: 'submit', class: 'small' }, 'Finish signing in'), cancel));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = code.value.trim();
    if (!typed) return;
    void step(m, { ...s, step: 'checking' }, () => api(`${path(m)}/code`, { method: 'POST', body: { id: s.id, code: typed } }), `send the code to ${m.name}`, redraw).then(
      () => (link.code = ''),
      () => {},
    );
  });
  return row(h('p', {}, '1. ', h('a', { href: link.url, target: '_blank', rel: 'noopener noreferrer' }, "Open Anthropic's sign-in"), ' and sign in with ', ...which, '.'), h('label', { for: id }, '2. Paste the code it shows you:'), form);
}
