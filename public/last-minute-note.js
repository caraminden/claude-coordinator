// "That was wrong" (#3143): the last minute of this page (last-minute.js), and of the app's page when it was picked in
// one, as a note that goes with the message, and the chip that shows it, opens it and takes it off.
import { h, pacificStamp } from './base.js';
import { lastMinute } from './last-minute.js';
import { openDialog } from './ui/dialog.js';

/** @import { Moment } from './last-minute.js' */
/** @typedef {{ text: string, label: string, record?: boolean }} Note */

const MOST = 120; // lines a message carries

/** What a framed app sent (any page can post one), as moments to trust. @param {unknown} sent @param {string} app @returns {Moment[]} */
const fromApp = (sent, app) =>
  (Array.isArray(sent) ? sent : [])
    .slice(-400)
    .filter((m) => Number.isFinite(m?.at) && typeof m.what === 'string')
    .map((m) => ({ at: m.at, what: `[${app}] ${m.what.slice(0, 300)}` }));

/**
 * The record as a note, up to `at` (when it was picked). In an app's frame, `app` is what its page sent.
 * @param {{ at?: number, app?: { title: string, moments: unknown } }} [opts]
 * @returns {Note}
 */
export function minuteNote({ at = Date.now(), app } = {}) {
  let moments = [...lastMinute(), ...(app ? fromApp(app.moments, app.title) : [])].filter((m) => m.at <= at).sort((a, b) => a.at - b.at);
  const all = moments.length;
  // Too many to send: quick requests that worked go first, then the oldest.
  if (all > MOST) moments = moments.filter((m) => !/ → 2\d\d in \d+ ms$/.test(m.what)).slice(-MOST);
  const left = all - moments.length;
  const version = document.querySelector('meta[name=citadel-version]')?.getAttribute('content');
  const lines = [
    `Counted back from ${pacificStamp(at)} (${new Date(at).toISOString()}).${app ? ` [${app.title}] is the app's page, the rest is Citadel's around it.` : ''}`,
    `Citadel ${version || '(version unknown)'} · window ${innerWidth}×${innerHeight} at ${devicePixelRatio}x · ${matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'} theme`,
    `Browser: ${navigator.userAgent}`,
    ...(left ? [`${left} more left out: quick requests that worked, then the oldest`] : []),
    '',
    ...(moments.length ? moments.map((m) => `${`-${(Math.max(0, at - m.at) / 1000).toFixed(1)}s`.padStart(7)}  ${m.what}`) : ['Nothing happened in it.']),
  ];
  // Its own fence language, so the chat can keep it short (thread.css); a backtick or a new line can't end the fence.
  const text = ['⏱️ "That was wrong": what the page did in the last minute', '```last-minute', ...lines.map((l) => l.replace(/[\r\n]+/g, ' ').replace(/`/g, "'")), '```'].join('\n');
  return { record: true, label: `Last minute · ${all} moment${all === 1 ? '' : 's'}`, text };
}

/** A note's chip in the message box: what was pointed at, or the record, which a press opens. @param {Note} note @param {HTMLElement} remove */
export const noteChip = (note, remove) =>
  note.record
    ? h('div', { class: 'file-chip minute-chip' }, h('button', { type: 'button', class: 'minute-open', title: 'See what is in it', onclick: () => openMinute(note) }, h('span', { class: 'icon', 'aria-hidden': 'true' }, '⏱️'), h('span', { class: 'name' }, note.label)), remove)
    : h('div', { class: 'file-chip point-chip', title: note.text }, h('span', { class: 'icon', 'aria-hidden': 'true' }, '📍'), h('span', { class: 'name' }, note.label), remove);

/** @param {Note} note */
const openMinute = (note) =>
  openDialog({
    title: 'The last minute',
    className: 'minute-dialog',
    body: [h('p', { class: 'muted' }, 'This goes with your message when you send it. It has the names of buttons and pages, and leaves out what you typed and what messages say.'), h('pre', { tabindex: '0' }, note.text.split('\n').slice(2, -1).join('\n'))],
  });
