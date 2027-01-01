// Point at something for a chat you aren't in (#3242; Cara, 2027-01-01: "send a "point at this" to either the current
// minion, taskmaster, or citadels taskmaster"): a small box over the page you're on, with the chip and the crop, that
// sends straight to that chat. You stay where you are, and neither chat's own message box is touched.
import { api, h } from './base.js';
import { cardAttachments, SEND_MS } from './composer.js';
import { sending, setSending } from './core.js';
import { looksSecret } from './secret-check.js';
import { mountComposer } from './ui/composer.js';
import { openDialog } from './ui/dialog.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @typedef {{ chatId: number, projectId: number, name: string }} PointTo */
/** What a box sends: `sent` is what its `sendId` went out with. @typedef {{ to: PointTo, text: string, atts: ReturnType<typeof cardAttachments>, ready: Promise<unknown>, sendId: string, sent?: string }} Point */

/** Points whose send failed for good, oldest first: each waits whole, to be opened again. @type {Point[]} */
const unsent = [];

/**
 * @param {PointTo} to
 * @param {import('./last-minute-note.js').Note} note
 * @param {Promise<Blob | null>} cropping the picture, which joins the box when it's ready
 */
export function openPointBox(to, note, cropping) {
  const atts = cardAttachments(to.chatId, () => {});
  atts.addNote(note);
  const ready = cropping.then((crop) => (crop ? atts.add([new File([crop], 'pointed.png', { type: crop.type })], true) : undefined));
  // The words typed here are kept apart from that chat's own draft.
  show({ to, text: '', atts, ready, sendId: crypto.randomUUID() }, `cc-point:${to.chatId}`);
}

/** @param {Point} point @param {string} [draftKey] */
function show(point, draftKey) {
  const { to, atts } = point;
  const host = h('div', { class: 'point-box' }, atts.el);
  let sent = false;
  const onClose = () => {
    if (sent) return;
    // Closing one that failed before keeps it, unless it was emptied first.
    if (!draftKey && (box.value.trim() || atts.items.length)) wait({ ...point, text: box.value }, true);
    else remind();
  };
  const dialog = openDialog({ title: `Point this out to ${to.name}`, className: 'point-dialog', body: host, onClose });
  const box = mountComposer(host, {
    placeholder: 'What about it?',
    draftKey,
    canSend: (/** @type {string} */ text) => {
      if (!text && !atts.items.length) return false;
      return !looksSecret(text) || confirm('This looks like it holds a password or key, and chats are kept. Send it anyway?');
    },
    send: (/** @type {string} */ text) => {
      sent = true;
      dialog.close();
      post({ ...point, text });
    },
  });
  if (point.text) box.value = point.text;
  box.focus();
}

/** Keep a failed point, first or last in line; until it's opened again it holds off a reload, as one on its way does. @param {Point} point @param {boolean} [first] */
function wait(point, first) {
  unsent[first ? 'unshift' : 'push'](point);
  setSending(sending + 1);
  remind();
}

function openWaiting() {
  const point = unsent.shift();
  if (!point) return;
  setSending(sending - 1);
  show(point);
}

/** One toast for whatever still waits, up until it's tapped: again after each box, since a newer toast may have taken its place. */
function remind() {
  const [next] = unsent;
  if (!next) return;
  const more = unsent.length > 1 ? ` (and ${unsent.length - 1} more)` : '';
  toast(`Not sent to ${next.to.name}${more}`, { tone: 'warn', ms: 3_600_000, action: { label: 'Open it again', run: openWaiting } });
}

/** @param {Point} point */
function post(point) {
  const { to, text, atts, ready } = point;
  let { sendId, sent } = point;
  setSending(sending + 1); // a reload now would lose it
  optimistic({
    key: `send:${to.chatId}`,
    label: `send it to ${to.name}`,
    apply: () => toast(`Sent to ${to.name}`, { action: { label: 'Open', run: () => (location.hash = `#/p/${to.projectId}`) } }),
    send: async () => {
      await ready;
      const said = [text, ...atts.items.flatMap((i) => (i.note ? [i.note.text] : []))].filter(Boolean).join('\n\n');
      const images = atts.items.flatMap(({ mediaType, data }) => (data ? [{ mediaType, data }] : []));
      // The server takes an id once, however often it's tried; opened again and changed, it is a new message.
      const now = JSON.stringify([said, images]);
      const again = sent === now;
      if (sent != null && !again) sendId = crypto.randomUUID();
      sent = now;
      return api(`api/tickets/${to.chatId}/messages`, { method: 'POST', body: { text: said, images, sendId, ...(again ? { again: true } : {}) }, ms: SEND_MS });
    },
  })
    .then(() => void setTimeout(remind, 4000)) // after its own toast
    .catch(() => wait({ ...point, sendId, sent }))
    .finally(() => setSending(sending - 1));
}
