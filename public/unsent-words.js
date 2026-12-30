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
/** @typedef {{ sendId: string, text: string }} MaybeSent */
/** @param {number} chatId */
const maybeSent = (chatId) => /** @type {MaybeSent[]} */ (loadDraft(`cc-draft-sent:${chatId}`) ?? []);
/** @param {number} chatId @param {MaybeSent[]} list */
const keepMaybeSent = (chatId, list) => saveDraft(`cc-draft-sent:${chatId}`, list.length ? list.slice(-20) : null);

/** A send's id: that of the unanswered message with these words, which the server takes once, else a new one. @param {number} chatId @param {string} text */
export function sendAs(chatId, text) {
  const list = maybeSent(chatId);
  const at = list.findIndex((m) => m.text === text);
  if (at < 0) return { sendId: /** @type {string} */ (crypto.randomUUID()), tries: 0 };
  const [was] = list.splice(at, 1); // once: the same words typed again are a new message
  keepMaybeSent(chatId, list);
  return { sendId: was.sendId, tries: 1 }; // a try past the first says `again`, so the server looks in the chat
}

/** The chat shows the server's copy of one: its words leave the draft. @param {number} chatId @param {string} sendId */
export function arrivedInChat(chatId, sendId) {
  const list = maybeSent(chatId);
  const was = list.find((m) => m.sendId === sendId);
  if (!was) return;
  keepMaybeSent(
    chatId,
    list.filter((m) => m !== was),
  );
  const key = `cc-draft:${chatId}`;
  const draft = String(loadDraft(key) ?? '').trim();
  const lines = `\n${draft}\n`;
  if (!lines.includes(`\n${was.text}\n`)) return; // edited since: the person's words now
  const rest = lines.replace(`\n${was.text}\n`, '\n').trim();
  saveDraft(key, rest);
  const box = /** @type {HTMLTextAreaElement | null} */ (document.querySelector('.composer textarea'));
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
    // One already posted is most likely in: only what is waiting, refused, or still behind one that is.
    const unsent = box.filter((m) => m.state === 'waiting' || m.state === 'failed' || (m.state === 'sending' && !m.posted));
    toDraft(
      chatId,
      unsent.map((m) => m.text),
    );
    const posted = unsent.filter((m) => m.posted && m.text).map(({ sendId, text }) => ({ sendId, text }));
    if (posted.length) keepMaybeSent(chatId, [...maybeSent(chatId).filter((o) => !posted.some((m) => m.sendId === o.sendId)), ...posted]);
    const files = unsent.flatMap((m) => m.saved ?? []);
    if (files.length) chatAttachments(chatId).restore(/** @type {import("./types/chat.d.ts").SavedItem[]} */ (files));
  }
  for (const [held, chatId] of holds)
    toDraft(
      chatId,
      held.map((m) => m.text),
    );
});
