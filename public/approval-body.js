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
  return card.why === null ? h('div', { class: 'awhy none' }, h('b', {}, 'Why: '), `the ${openView().ticket?.kind === 'coordinator' ? 'Taskmaster' : 'minion'} was asked and gave no reason.`) : '';
}

/** @param {string} label @param {string} text @param {boolean} [cut] */
const block = (label, text, cut = false) => h('div', {}, label ? h('div', { class: 'alabel' }, label) : '', h('pre', { class: 'acmd' }, cut ? `${text}\n… (cut off here)` : text || '(nothing)'));

/** @param {string} name @param {unknown} v */
const setting = (name, v) => (v !== null && typeof v !== 'object' && !/\n/.test(String(v)) && String(v).length < 80 ? h('div', { class: 'aset' }, h('b', {}, `${name}: `), String(v)) : block(name, typeof v === 'string' ? v : JSON.stringify(v, null, 2)));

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
  for (const [k, v] of Object.entries(input)) if (!shown.includes(k)) out.push(setting(k.replace(/_/g, ' '), v));
  if (cut) out.push(h('div', { class: 'anote' }, 'This call is too long for the card, so it shows only the start.'));
  out.push(h('details', { class: 'aexact' }, h('summary', {}, 'Exact input'), h('pre', { class: 'acmd extra' }, cut ? `${input.truncated}\n… (cut off here)` : JSON.stringify(input, null, 2))));
  return out;
}
