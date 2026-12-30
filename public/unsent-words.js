// Messages that never reached the server live only in the page: a reload or a closed tab puts them back in their chat's draft (#3142).
import { chatAttachments, loadDraft, outboxes, saveDraft } from './composer.js';

/** @typedef {{ text: string }[]} Held */
/** @type {Map<Held, number>} */
const holds = new Map(); // messages waiting on an upload -> their chat's id

/** @param {number} chatId @param {Held} held */
export function noteHeld(chatId, held) {
  for (const old of holds.keys()) if (!old.length) holds.delete(old);
  holds.set(held, chatId);
}

/** @param {number} chatId @param {string[]} words */
function toDraft(chatId, words) {
  const said = words.filter(Boolean);
  if (!said.length) return;
  const key = `cc-draft:${chatId}`;
  const draft = String(loadDraft(key) ?? '').trim();
  saveDraft(key, [...said, draft].filter(Boolean).join('\n'));
}

addEventListener('pagehide', (e) => {
  if (e.persisted) return; // kept whole by the browser, bubbles and all
  for (const [chatId, box] of outboxes) {
    // One already posted is most likely in: only what is waiting, refused, or still behind one that is.
    const unsent = box.filter((m) => m.state === 'waiting' || m.state === 'failed' || (m.state === 'sending' && !m.posted));
    toDraft(
      chatId,
      unsent.map((m) => m.text),
    );
    const files = unsent.flatMap((m) => m.saved ?? []);
    if (files.length) chatAttachments(chatId).restore(/** @type {import("./types/chat.d.ts").SavedItem[]} */ (files));
  }
  for (const [held, chatId] of holds)
    toDraft(
      chatId,
      held.map((m) => m.text),
    );
});
