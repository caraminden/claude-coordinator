// Point at something for a chat you aren't in (#3242; Cara, 2027-01-01: "send a "point at this" to either the current
// minion, taskmaster, or citadels taskmaster"): a small box over the page you're on, with the chip and the crop, that
// sends straight to that chat. You stay where you are, and neither chat's own message box is touched.
import { api, h } from './base.js';
import { cardAttachments, loadDraft, SEND_MS, saveDraft } from './composer.js';
import { sending, setSending } from './core.js';
import { looksSecret } from './secret-check.js';
import { mountComposer } from './ui/composer.js';
import { openDialog } from './ui/dialog.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @typedef {{ chatId: number, projectId: number, name: string }} PointTo */

/** Chips and pictures whose send failed for good, by chat: they wait for that chat's next box, as the words do. @type {Map<number, ReturnType<typeof cardAttachments>>} */
const unsent = new Map();

/**
 * @param {PointTo} to
 * @param {import('./last-minute-note.js').Note | null} note null: the box only brings back what wasn't sent
 * @param {Promise<Blob | null>} cropping the picture, which joins the box when it's ready
 */
export function openPointBox(to, note, cropping) {
  const draftKey = `cc-point:${to.chatId}`; // the words typed here, kept apart from that chat's own draft
  const atts = unsent.get(to.chatId) ?? cardAttachments(to.chatId, () => {});
  if (note) atts.addNote(note);
  const cropped = cropping.then((crop) => (crop ? atts.add([new File([crop], 'pointed.png', { type: crop.type })], true) : undefined));
  const host = h('div', { class: 'point-box' }, atts.el);
  const dialog = openDialog({ title: `Point this out to ${to.name}`, className: 'point-dialog', body: host });
  const box = mountComposer(host, {
    placeholder: 'What about it?',
    draftKey,
    canSend: (/** @type {string} */ text) => {
      if (!text && !atts.items.length) return false;
      return !looksSecret(text) || confirm('This looks like it holds a password or key, and chats are kept. Send it anyway?');
    },
    send: (/** @type {string} */ text) => {
      unsent.delete(to.chatId);
      dialog.close();
      post(to, text, atts, cropped, draftKey);
    },
  });
  box.textarea.focus();
}

/**
 * @param {PointTo} to
 * @param {string} text
 * @param {ReturnType<typeof cardAttachments>} atts
 * @param {Promise<unknown>} cropped
 * @param {string} draftKey
 */
function post(to, text, atts, cropped, draftKey) {
  const sendId = crypto.randomUUID(); // the server takes it once, however often it's tried
  let tries = 0;
  setSending(sending + 1); // a reload now would lose it
  optimistic({
    key: `send:${to.chatId}`,
    label: `send it to ${to.name}`,
    apply: () => toast(`Sent to ${to.name}`, { action: { label: 'Open', run: () => (location.hash = `#/p/${to.projectId}`) } }),
    send: async () => {
      await cropped;
      const said = [text, ...atts.items.flatMap((i) => (i.note ? [i.note.text] : []))].filter(Boolean).join('\n\n');
      const images = atts.items.flatMap(({ mediaType, data }) => (data ? [{ mediaType, data }] : []));
      return api(`api/tickets/${to.chatId}/messages`, { method: 'POST', body: { text: said, images, sendId, ...(tries++ ? { again: true } : {}) }, ms: SEND_MS });
    },
  })
    .catch(() => {
      // The toast went without a Retry: it all waits in this box for next time.
      if (text && !loadDraft(draftKey)) saveDraft(draftKey, text);
      if (!unsent.has(to.chatId)) unsent.set(to.chatId, atts);
      toast(`Not sent to ${to.name}`, { tone: 'warn', ms: 15_000, action: { label: 'Open it again', run: () => openPointBox(to, null, Promise.resolve(null)) } });
    })
    .finally(() => setSending(sending - 1));
}
