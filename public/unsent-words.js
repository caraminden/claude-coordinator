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

// A message posted with no reply may be on the server all the same (#3147): its sendId is kept beside its chat's draft.
/** @typedef {{ sendId: string, text: string, files: string[] }} MaybeSent */
/** What tells one attachment from another. @param {{ data?: string, upload?: { name: string } }[]} items */
const filesOf = (items) => items.flatMap((i) => (i.upload ? [i.upload.name] : i.data ? [`${i.data.length}:${i.data.slice(-32)}`] : []));
/** @param {number} chatId */
const maybeSent = (chatId) => /** @type {MaybeSent[]} */ (loadDraft(`cc-draft-sent:${chatId}`) ?? []);
/** @param {number} chatId @param {MaybeSent[]} list */
const keepMaybeSent = (chatId, list) => saveDraft(`cc-draft-sent:${chatId}`, list.length ? list.slice(-20) : null);

/**
 * Keep the sendIds of those already posted: their words are going back to the box. Returns the first.
 * @template {{ sendId: string, text: string, tries?: number, saved?: unknown[] }} E
 * @param {number} chatId @param {E[]} entries
 */
export function keepIds(chatId, ...entries) {
  const posted = entries.filter((m) => m.tries).map(({ sendId, text, saved }) => ({ sendId, text, files: filesOf(/** @type {{ data?: string }[]} */ (saved ?? [])) }));
  if (posted.length) keepMaybeSent(chatId, [...maybeSent(chatId).filter((o) => !posted.some((m) => m.sendId === o.sendId)), ...posted]);
  return entries[0];
}

/** A send's id: that of the unanswered message with these words and files, which the server takes once, else a new one. */
/** @param {number} chatId @param {string} text @param {{ data?: string, upload?: { name: string } }[]} items */
export function sendAs(chatId, text, items) {
  const list = maybeSent(chatId);
  const files = String(filesOf(items));
  const at = list.findIndex((m) => m.text === text && String(m.files) === files);
  if (at < 0) return { sendId: /** @type {string} */ (crypto.randomUUID()), tries: 0 };
  const [was] = list.splice(at, 1); // once: the same words typed again are a new message
  keepMaybeSent(chatId, list);
  return { sendId: was.sendId, tries: 1 }; // a try past the first says `again`, so the server looks in the chat
}

/** The chat shows the server's copy of one: its words and files leave the draft. @param {number} chatId @param {string} sendId */
export function arrivedInChat(chatId, sendId) {
  const list = maybeSent(chatId);
  const was = list.find((m) => m.sendId === sendId);
  if (!was) return;
  keepMaybeSent(
    chatId,
    list.filter((m) => m !== was),
  );
  const attached = chatAttachments(chatId);
  // Once the saved ones are back in the strip: a chat draws its messages before they are.
  void Promise.resolve(attached.loaded).then(() => attached.remove(attached.items.filter((i) => filesOf([i]).some((f) => was.files.includes(f)))));
  const key = `cc-draft:${chatId}`;
  const draft = String(loadDraft(key) ?? '').trim();
  const lines = `\n${draft}\n`;
  if (!was.text || !lines.includes(`\n${was.text}\n`)) return; // edited since: the person's words now
  const rest = lines.replace(`\n${was.text}\n`, '\n').trim();
  saveDraft(key, rest);
  const box = /** @type {HTMLTextAreaElement | null} */ (document.querySelector('[data-part="message-box"]'));
  if (box && draft && box.value.trim() === draft) {
    box.value = rest;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }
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
    // One posted for the first time is most likely in: only what is waiting, refused, still behind one that is, or on a
    // second try (its first went unanswered, and the id kept with it stops it landing twice).
    const unsent = box.filter((m) => m.state === 'waiting' || m.state === 'failed' || (m.state === 'sending' && (!m.posted || (m.tries ?? 0) > 1)));
    toDraft(
      chatId,
      unsent.map((m) => m.text),
    );
    keepIds(chatId, ...unsent);
    const files = unsent.flatMap((m) => m.saved ?? []);
    if (files.length) chatAttachments(chatId).restore(/** @type {import("./types/chat.d.ts").SavedItem[]} */ (files));
  }
  for (const [held, chatId] of holds)
    toDraft(
      chatId,
      held.map((m) => m.text),
    );
});
