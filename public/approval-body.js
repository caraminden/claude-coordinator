// What an approval card (cards.js) shows under its sentence: why, in the agent's words, then the call as text people can read,
// with its exact input one click away (#3058).
import { field } from './approval-words.js';
import { h, openView } from './base.js';
import { cardText } from './cards.js';

/** @import { ApprovalCard } from './cards.js' */

/** The text fields drawn whole, with what they are called; every other setting of the call is listed under them. @type {Record<string, [string, string][]>} */
const TEXTS = {
  Bash: [['command', '']],
  Write: [['content', 'What the file will say']],
  Edit: [
    ['old_string', 'Before'],
    ['new_string', 'After'],
  ],
  NotebookEdit: [['new_source', 'What the cell will say']],
};
const PATHS = ['file_path', 'notebook_path'];

/** @param {ApprovalCard} card @param {number} ticketId @returns {Node | ''} */
export function approvalWhy(card, ticketId) {
  const said = typeof card.input?.description === 'string' ? card.input.description : null;
  // A tripwire card's description is its why (src/tripwire.ts asks for one); any other Bash call's is its sentence.
  const why = card.tripwire ? said : card.why;
  if (why) return h('div', { class: 'awhy' }, h('b', {}, 'Why: '), cardText(why, ticketId));
  if (card.tripwire || card.why === undefined) return '';
  const who = openView().ticket?.kind === 'coordinator' ? 'Taskmaster' : 'minion';
  const none = card.why === false ? "a Grunt is asking, and a Grunt's reasons don't reach this chat." : `the ${who} ${card.why === null ? 'was asked and ' : ''}gave no reason.`;
  return h('div', { class: 'awhy none' }, h('b', {}, 'Why: '), none);
}

/** @param {string} label @param {string} text @param {boolean} [cut] */
const block = (label, text, cut = false) => h('div', {}, label ? h('div', { class: 'alabel' }, label) : '', h('pre', { class: 'acmd' }, cut ? `${text}\n… (cut off here)` : text || '(nothing)'));

/** A setting short enough for one line, else null. @param {unknown} v */
const oneLine = (v) => {
  const t = Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? v.join(', ') : v !== null && typeof v === 'object' ? null : String(v);
  return t !== null && t.length < 80 && !/[\r\n]/.test(t) ? t : null;
};

/** @param {unknown} v */
const value = (v) => (typeof v === 'string' && /^https?:\/\/\S+$/.test(v) ? h('a', { href: v, target: '_blank', rel: 'noopener' }, v) : oneLine(v));

/** @param {ApprovalCard} card @returns {Node[]} */
export function approvalCall(card) {
  const input = card.input ?? {};
  const texts = TEXTS[card.tool] ?? [];
  const path = PATHS.map((k) => field(input, k)).find(Boolean);
  /** @type {HTMLElement[]} */
  const out = path ? [h('div', { class: 'apath' }, path.text)] : [];
  for (const [name, label] of texts) {
    const f = field(input, name);
    if (f) out.push(block(label, f.text, f.cut));
  }
  const cut = typeof input.truncated === 'string';
  // Whatever else the call sets still shows, as it can change what runs (a sandbox turned off, every match replaced).
  const shown = [...texts.map(([k]) => k), ...PATHS, 'truncated', ...(card.tool === 'Bash' ? ['description'] : [])];
  const more = Object.entries(input).filter(([k, v]) => !shown.includes(k) && !(k === 'replace_all' && v === false));
  /** @param {string} k */
  const name = (k) => k.replace(/_/g, ' ');
  const lines = more.flatMap(([k, v]) => (oneLine(v) === null ? [] : [h('div', {}, h('b', {}, `${name(k)}: `), value(v))]));
  if (lines.length) out.push(h('div', { class: 'aset' }, ...lines));
  for (const [k, v] of more) if (oneLine(v) === null) out.push(block(name(k), typeof v === 'string' ? v : JSON.stringify(v, null, 2)));
  if (cut && !texts.length) out.push(block('', String(input.truncated), true));
  if (cut) out.push(h('div', { class: 'anote' }, 'This call is too long for the card, so it shows only the start.'));
  out.push(h('details', { class: 'aexact' }, h('summary', {}, 'Exact input'), h('pre', { class: 'acmd extra' }, cut ? `${input.truncated}\n… (cut off here)` : JSON.stringify(input, null, 2))));
  return out;
}
