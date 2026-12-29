// Set up this PC (#3038; Cara, 2026-12-28, "Set up this PC without pasting: Go"): in the desktop app, a PC with no
// connection gets one from its card, with nothing to paste. The app runs the script the paste runs (tools/lend/lend.ps1),
// and this says when it is offered, how it goes, how it ended, and the restart WSL can need. After that restart the script
// runs by itself at sign-in, outside the app, so its steps come from Citadel (`lend`: GET api/machines/:id/lend).
import { api, h } from './base.js';
import { away } from './machine-health.js';
import { managesRoles } from './machine-role-cards.js';
import { connectionOf, stepList } from './this-computer-fix.js';
import { toast } from './ui/status.js';

/** @import { MachineRow } from './types.js' */
/** @import { ThisPc, FixRun } from './types/desktop.js' */
/** @typedef {import('./machine-connect.js').LendProgress} LendProgress */
/** @typedef {{ at: 'offer' | 'run' | 'failed' | 'restart' | 'carry', steps: FixRun['steps'], why: string }} Setup 'carry': restarted, and the script hasn't spoken yet */

const bridge = globalThis.window?.citadelDesktop;
/** How long after a restart the script is given to speak: it waits up to 6 minutes for Tailscale, then downloads the agent. */
const CARRY_MS = 10 * 60_000;
/** A setup not heard from for this long was cut off: an install can be quiet for minutes. */
const QUIET_MS = 30 * 60_000;

/**
 * Where setting this PC up stands, or null: nothing to say, or an app that can't.
 * @param {MachineRow | null} m its row @param {Pick<ThisPc, 'names' | 'steadyFor' | 'upFor' | 'fix'>} pc @param {LendProgress | null} [lend] what its last setup told Citadel @returns {Setup | null}
 */
export function setupState(m, pc, lend) {
  if (pc.upFor === undefined) return null;
  const run = pc.fix?.setup ? pc.fix : null;
  if (run?.state === 'running') return { at: 'run', steps: run.steps, why: '' };
  // One that failed before it had a connection to tell Citadel with: what Citadel last heard is from an older setup.
  if (run?.state === 'failed' && lend && lend.at < run.at) lend = null;
  if (lend?.resume && !lend.done && Date.now() - lend.at < QUIET_MS) return { at: 'run', steps: lend.steps, why: '' };
  // Just done: until the page has its row, it is still on its last step.
  if (!m && run?.state === 'done' && Date.now() - run.at < 60_000) return { at: 'run', steps: run.steps, why: '' };
  const last = lend?.done ? lend.steps.at(-1) : null;
  if (last?.key === 'restart' || (!last && run?.state === 'done' && run.steps.at(-1)?.key === 'restart')) {
    if (!lend?.done || Date.now() - pc.upFor < lend.at) return { at: 'restart', steps: [], why: '' };
    // From the sign-in, not the PC's start: nobody may have signed in for a while.
    if (Math.min(pc.upFor, pc.steadyFor ?? pc.upFor) < CARRY_MS) return { at: 'carry', steps: [], why: '' };
    if (pc.names.length) return { at: 'failed', steps: [], why: 'Setup didn’t carry on after the restart.' };
  }
  // One that ended well since (a paste) has the last word.
  if (run?.state === 'failed' && last?.state !== 'ok') return { at: 'failed', steps: run.steps, why: run.why };
  // Closed and opened since, the app has no run of its own: Citadel's word on it. A paste's own trouble is the page's to show.
  if (lend && (lend.resume || lend.app) && last?.state === 'fail') return { at: 'failed', steps: lend.steps, why: last.text };
  // Its row is here but this PC has no connection: Windows was put on again, or a setup stopped before it had one.
  const lost = !m || (away(m) && managesRoles(m) && (m.report?.os ?? 'windows') === 'windows');
  return !pc.names.length && lost ? { at: 'offer', steps: [], why: '' } : null;
}

/** @type {[key: string, label: string][]} */
const STEPS = [
  ['reach', 'Reach Citadel'],
  ['node', 'Get the parts it needs (30 MB)'],
  ['join', 'Join Citadel'],
  ['agent', 'Start the connection'],
  ['ask', 'Ask Windows for permission, once'],
  ['admin', 'Add Git, the CI part and Linux (WSL 2)'],
  ['boot', 'Start with the PC, before anyone signs in'],
];
/** How many are behind it: a run after the restart leaves out the ones it has no need of. @param {FixRun['steps']} steps */
const past = (steps) => STEPS.findLastIndex(([key]) => steps.some((s) => s.key === key && s.state !== 'running')) + 1;

/** The card's words for `s`. @param {Setup} s @param {MachineRow | null} m */
export function setupWords(s, m) {
  const last = s.steps.at(-1);
  const on = !!m && !away(m);
  switch (s.at) {
    case 'offer':
      return {
        tone: /** @type {const} */ ('none'),
        word: 'Not connected yet',
        line: m ? 'This PC has no connection to Citadel any more' : 'This PC isn’t part of Citadel',
        why: `${m ? 'Set it up again: it keeps its name and what it does here.' : 'Lend this PC to your own minions, your schemes, or both.'} It takes a few minutes, and Windows asks for permission once. Setup may stop Linux (WSL) for a moment if it’s running here.`,
      };
    case 'run':
      return { tone: /** @type {const} */ ('none'), word: 'Setting up', line: `${past(s.steps)} of ${STEPS.length} done`, why: last?.key === 'ask' && last.state === 'running' ? last.text : undefined };
    case 'carry':
      return { tone: /** @type {const} */ ('none'), word: 'Setting up', line: 'Carrying on after the restart' };
    case 'restart':
      return { tone: /** @type {const} */ ('needs'), word: 'Almost there', line: 'One restart to go', why: 'Linux (WSL 2) needs a restart. Setup carries on by itself when you sign back in. Save your work first.' };
    case 'failed':
      return { tone: on ? /** @type {const} */ ('needs') : /** @type {const} */ ('trouble'), word: 'Setup didn’t finish', line: on ? 'This PC is connected' : 'This PC isn’t connected yet', why: s.why };
  }
}

/** Its steps while it runs, the ones to come too; what else went wrong once it has failed. @param {Setup} s */
export function setupBody(s) {
  if (s.at === 'run')
    return stepList(
      STEPS.map(([, label]) => label),
      past(s.steps),
    );
  const bad = s.at === 'failed' ? s.steps.filter((x) => x.state === 'fail' && x.text !== s.why) : [];
  return bad.length ? h('ul', { class: 'this-pc-bad small' }, ...bad.map((x) => h('li', {}, x.text))) : null;
}

/** Start it. @param {MachineRow | null} m @param {ThisPc} pc */
export async function setUpPc(m, pc) {
  if (pc.fix?.state === 'running') return;
  later = false;
  // Shown at once; the app's own word replaces it.
  const run = (pc.fix = /** @type {FixRun} */ ({ name: '', setup: true, state: 'running', steps: [], why: '', at: 0 }));
  const failed = (/** @type {string} */ why) => Object.assign(run, { state: 'failed', why, at: Date.now() });
  try {
    // A setup that stopped part way left a connection, which the script carries on with; a code would make the PC a second time.
    const who = pc.names.length ? connectionOf(m ?? { name: '' }, pc) : (await api(m ? `api/machines/${m.id}/join` : 'api/machines/joins', { method: 'POST' })).code;
    if (!who || !(await bridge?.setupPc?.(who))) failed('The app didn’t start it. Try again.');
  } catch (err) {
    failed(err instanceof Error ? err.message : String(err));
  }
}

let later = false;
/** The buttons for `s`, if it has any. @param {Setup} s @param {() => void} go @param {() => void} redraw */
export function setupActs(s, go, redraw) {
  if (s.at === 'offer' || s.at === 'failed') return [h('button', { type: 'button', id: 'this-pc-setup', onclick: go }, s.at === 'failed' ? 'Try again' : 'Set up this PC')];
  if (s.at !== 'restart') return [];
  const now = h('button', { type: 'button', id: 'this-pc-restart' }, 'Restart now');
  now.onclick = async () => {
    now.disabled = true;
    now.textContent = 'Restarting…';
    if (await bridge?.restartPc?.().catch(() => false)) return;
    toast('Windows didn’t restart. Restart it from the Start menu.', { tone: 'danger' });
    redraw();
  };
  const wait = () => {
    later = true;
    redraw();
  };
  return [now, later ? h('span', { class: 'muted small' }, 'Fine. The tray icon keeps a note until you restart.') : h('button', { type: 'button', class: 'secondary', onclick: wait }, 'Later')];
}
