// What a page says while Citadel can't be reached: the live stream is down (Reconnecting…), or a page is slow to open (#3084).
import { dropReads, h } from './base.js';
import { catchingUp } from './resync.js';

// While the live stream is down (a restart, mostly) the page stays as it is, clicks wait for the next server,
// and after a moment this chip says why, until the stream is back (#493).
/** @type {HTMLElement | null} */ let reconnectChip = null;
/** @type {number | undefined} */ let reconnectTimer;
// A deploy's warm handover (#1170) says so as it ends the stream: the next server is up, so no chip for a while.
let quietUntil = 0;
/** @param {number} ms */ export const quietFor = (ms) => void (quietUntil = Date.now() + ms);
/** @param {boolean} on */ export function reconnecting(on) {
  if (on && (reconnectChip || reconnectTimer || catchingUp())) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  if (on) {
    reconnectTimer = setTimeout(
      () => {
        reconnectChip = h('div', { class: 'cui-chip reconnecting', 'data-tone': 'warn', role: 'status' }, h('span', { class: 'cui-spin', 'aria-hidden': 'true' }), 'Reconnecting…');
        document.body.append(reconnectChip);
      },
      Math.max(1500, quietUntil - Date.now()),
    );
  } else {
    reconnectChip?.remove();
    reconnectChip = null;
  }
}

/**
 * A page not open after a few seconds says so, with a retry and a way back (#3084). Over the page you were on, or in the
 * page's place when there is none (which lifts the splash). @param {() => void} retry
 * @param {() => void} [drop] forget the try that hangs, so its failure draws nothing @returns {() => void} call once it is open, or given up
 */
export function slowOpen(retry, drop) {
  endSlowOpen(); // one at a time: a newer page's stands for the one it overtook
  /** @type {HTMLElement | null} */ let note = null;
  const again = () => {
    note?.remove();
    drop?.();
    dropReads();
    setTimeout(retry); // once what waited on them has heard
  };
  const timer = setTimeout(() => {
    const app = /** @type {HTMLElement} */ (document.getElementById('app'));
    const bare = !app.childElementCount;
    const back = !bare && history.length > 1 ? h('button', { type: 'button', class: 'cui-btn', onclick: () => history.back() }, 'Go back') : null;
    note = h('div', { class: 'cui-notice slow-open', role: 'status', 'data-tone': 'warn' }, h('p', {}, '%APP_NAME% is slow to answer. Still trying…'), h('div', { class: 'row' }, h('button', { type: 'button', class: 'cui-btn', onclick: again }, 'Try again'), back));
    (bare ? app : document.body).append(note);
  }, SLOW_OPEN_MS);
  return (endSlowOpen = () => {
    clearTimeout(timer);
    note?.remove();
  });
}
export let endSlowOpen = () => {};
const SLOW_OPEN_MS = 6000;

/** The page being opened is drawn, or given up: the old one's dimming goes. */
export function undim() {
  document.body.classList.remove('navigating');
  document.getElementById('app')?.classList.remove('nav-dim');
}
