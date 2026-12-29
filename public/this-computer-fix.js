// Fix it (#3036; Cara, 2026-12-28, "Fix it: Go"): in the desktop app, this PC's connection put right from its card or the
// tray when it can't start itself again. The app runs Citadel's own script (desktop/connect-script.cjs); this says when it
// is offered, how it goes and how it ended.
import { h } from './base.js';

/** @import { ThisPc, FixRun } from './types/desktop.js' */

const bridge = globalThis.window?.citadelDesktop;
/** The connection starts again by itself every 5 minutes (machine-setup.js): past this, one such try has failed. */
const RETRIED_MS = 5.5 * 60_000;
/** How long "Connected again" shows, and how long a fixed connection has to be seen here. */
const FRESH_MS = 60_000;

/** Which of the PC's connections `m` is: by name, or its only one, for a computer renamed since. @param {{ name: string }} m @param {Pick<ThisPc, 'names'>} pc */
export const connectionOf = (m, pc) => pc.names.find((n) => n === m.name) ?? (pc.names.length === 1 ? pc.names[0] : null);

/**
 * Where Fix it stands for a PC: 'run' while it goes (or has ended and Citadel hasn't seen the PC yet), 'again' just after,
 * 'failed', 'offer' once a retry has failed, 'wait' before that; null: nothing to say, or an app that can't.
 * @param {{ name: string }} m @param {Pick<ThisPc, 'names' | 'steadyFor' | 'fix'>} pc @param {{ gone: boolean, seen: number }} is
 */
export function fixState(m, pc, { gone, seen }) {
  const name = connectionOf(m, pc);
  if (!name || pc.steadyFor === undefined) return null;
  const run = pc.fix?.name === name ? pc.fix : null;
  const fresh = !!run && Date.now() - run.at < FRESH_MS;
  if (run?.state === 'running' || (run?.state === 'done' && gone && fresh)) return 'run';
  if (!gone) return run?.state === 'done' && fresh ? 'again' : null;
  // One that failed before the PC was last here says nothing about this time.
  if (run?.state === 'failed' && seen < run.at) return 'failed';
  return Math.min(pc.steadyFor, Date.now() - seen) > RETRIED_MS ? 'offer' : 'wait';
}

const STEPS = [
  ['fresh', 'Get a fresh copy'],
  ['close', 'Close what is left of the old one'],
  ['agent', 'Start it and wait for Citadel'],
];

/** What to know while it runs: that Windows is asking for a Yes, and why, while it does. @param {FixRun | null | undefined} run */
export const fixLine = (run) => {
  const last = run?.steps.at(-1);
  return last?.key === 'ask' ? last.text : 'This takes a moment';
};

/** Steps as a list: those before `at` are done, that one is under way. @param {string[]} labels @param {number} at */
export const stepList = (labels, at) => h('ol', { class: 'this-pc-steps' }, ...labels.map((label, i) => h('li', { 'data-state': i < at ? 'done' : i === at ? 'now' : 'wait', 'aria-current': i === at ? 'step' : null }, label)));

/** Its steps, the ones to come too. @param {FixRun} run */
export function fixSteps(run) {
  const done = STEPS.map(([key]) => run.steps.some((s) => s.key === key && s.state === 'ok'));
  // The script's last word comes a moment before Citadel sees the PC: the last step waits for that.
  done[STEPS.length - 1] = false;
  return stepList(
    STEPS.map(([, label]) => label),
    done.indexOf(false),
  );
}

/** @type {string | null} */
let log = null;
/** Nothing to fix any more: the next time starts with it closed. */
export const closeLog = () => {
  log = null;
};

/** A run shown at the click; the app's own word replaces it. @param {ThisPc} pc @param {Pick<FixRun, 'name' | 'setup'>} what @returns {FixRun} */
export const askedRun = (pc, what) => (pc.fix = { ...what, state: 'running', steps: [], why: '', at: 0, over: pc.fix?.over ?? pc.fix?.at });

/** Until the app has a new run of its own, the one just asked for here stands (started, or refused). @param {FixRun | null | undefined} shown @param {FixRun | null | undefined} apps */
export const newerRun = (shown, apps) => (!apps || (shown?.over !== undefined && shown.over === apps.at) ? shown : apps);

/** Start it, from the card or the tray. @param {{ name: string }} m @param {ThisPc} pc */
export function fixPc(m, pc) {
  const name = connectionOf(m, pc);
  if (!name || pc.fix?.state === 'running') return;
  log = null;
  const run = askedRun(pc, { name });
  const failed = () => Object.assign(run, { state: 'failed', why: 'The app didn’t start it. Try again.', at: Date.now() });
  return bridge?.fixPc?.(name).then((ok) => void (ok || failed()), failed);
}

/** The buttons for 'offer' and 'failed', and the log under them. @param {{ name: string }} m @param {ThisPc} pc @param {boolean} failed @param {() => void} go @param {() => void} redraw */
export function fixActs(m, pc, failed, go, redraw) {
  const name = connectionOf(m, pc);
  const show = async () => {
    log = log === null && name ? ((await bridge?.pcLog?.(name).catch(() => null)) ?? 'The log can’t be read.') : null;
    redraw();
  };
  return {
    buttons: [h('button', { type: 'button', id: 'this-pc-fix', onclick: go }, failed ? 'Try again' : 'Fix it'), h('button', { type: 'button', id: 'this-pc-log', class: 'secondary', 'aria-expanded': String(log !== null), onclick: show }, log === null ? 'Show the log' : 'Hide the log')],
    log: log === null ? null : h('pre', { class: 'this-pc-log', tabindex: '0', 'aria-label': 'The connection’s log' }, log),
  };
}
