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
  // Too many to send: the oldest quick reads that worked go first, only as many as it takes, then the oldest of all.
  const quick = new Set(moments.filter((m) => /^(\[.*?\] )?GET .* → 2\d\d in \d+ ms$/.test(m.what)).slice(0, Math.max(0, all - MOST)));
  moments = moments.filter((m) => !quick.has(m)).slice(-MOST);
  const left = all - moments.length;
  const version = document.querySelector('meta[name=citadel-version]')?.getAttribute('content');
  const lines = [
    `Counted back from ${pacificStamp(at)} (${new Date(at).toISOString()}).${app ? ` [${app.title}] is the app's page, the rest is Citadel's around it.` : ''}`,
    ...(left ? [`${left} more left out: ${[quick.size && 'the oldest quick reads that worked', left > quick.size && 'the oldest of the rest'].filter(Boolean).join(', then ')}`] : []),
    ...(moments.length ? moments.map((m) => `${`-${(Math.max(0, at - m.at) / 1000).toFixed(1)}s`.padStart(7)}  ${m.what}`) : ['Nothing happened in it.']),
    '',
    `Citadel ${version || '(version unknown)'} · window ${innerWidth}×${innerHeight} at ${devicePixelRatio}x · ${matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'} theme`,
    `Browser: ${navigator.userAgent}`,
  ];
  const count = `${all} moment${all === 1 ? '' : 's'}`;
  // Its own fence language, so the chat can keep it short (thread.css); a backtick or a new line can't end the fence.
  const text = [`⏱️ "That was wrong": what the page did in the last minute · ${count}`, '```last-minute', ...lines.map((l) => l.replace(/[\r\n]+/g, ' ').replace(/`/g, "'")), '```'].join('\n');
  return { record: true, label: `Last minute · ${count}`, text };
}

/** What a saved draft keeps of a note: the record stays in the page's memory, so only a line saying it was there. @param {Note} note @returns {Note} */
export const savedNote = (note) => (note.record ? { label: 'Last minute · lost when the page reloaded', text: '⏱️ "That was wrong" was picked, but the page reloaded before this was sent, so its last minute is lost.' } : note);

/** A note's chip in the message box: what was pointed at, or the record, which a press opens. @param {Note} note @param {HTMLElement} remove */
export function noteChip(note, remove) {
  const words = [h('span', { class: 'icon', 'aria-hidden': 'true' }, note.text.startsWith('⏱️') ? '⏱️' : '📍'), h('span', { class: 'name' }, note.label)];
  if (!note.record) return h('div', { class: 'file-chip point-chip', title: note.text }, ...words, remove);
  return h('div', { class: 'file-chip minute-chip' }, h('button', { type: 'button', class: 'minute-open', title: 'See what is in it', onclick: () => openMinute(note) }, ...words, h('span', { 'aria-hidden': 'true' }, '›')), remove);
}

/** @param {Note} note */
function openMinute(note) {
  // A line each, so a long one wraps under its own words (composer.css); it opens at the end, where the trouble is.
  const lines = note.text
    .split('\n')
    .slice(2, -1)
    .map((l) => h('span', { class: /^ *-\d/.test(l) ? 'moment' : '' }, `${l}\n`));
  const pre = h('pre', { tabindex: '0' }, ...lines);
  openDialog({
    title: 'The last minute',
    className: 'minute-dialog',
    body: [h('p', { class: 'muted' }, 'This goes with your message when you send it. It has the names of buttons and pages, and leaves out what you typed and what messages say.'), pre],
  });
  pre.scrollTop = pre.scrollHeight;
}
