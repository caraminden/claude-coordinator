// What a message carries besides its words: images shrunk to what Claude can read, files uploaded as
// they are added, and their drafts (IndexedDB, since images are too big for localStorage).
// Moved out of composer.js (#3210).
/** @import { SavedItem } from './types/chat.js' */
import { formatSize, h } from './base.js';
import { base64Url, blobBase64 } from './bubbles.js';
import { lightbox } from './ui/media.js';
import { annotator } from './annotate.js';
import { noteChip, savedNote } from './last-minute-note.js';
import { alertNote } from './composer.js';

/** @type {Promise<IDBDatabase> | null} */
let draftDb = null;
/** @param {IDBTransactionMode} mode @param {(s: IDBObjectStore) => IDBRequest} fn */
function draftStore(mode, fn) {
  draftDb ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('cc-drafts', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('images');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return draftDb.then(
    (/** @type {IDBDatabase} */ db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction('images', mode);
        const req = fn(tx.objectStore('images'));
        tx.commit?.(); // now, not once the request has answered: a page on its way out never hears it (#3142)
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
      }),
  );
}

/** @param {number} ticketId */
const loadDraftImages = (ticketId) =>
  draftStore('readonly', (s) => s.get(ticketId)).then(
    (v) => v ?? [],
    () => [],
  );
/** @param {number} ticketId @param {unknown[]} items */
const saveDraftImages = (ticketId, items) => draftStore('readwrite', (s) => (items.length ? s.put(items, ticketId) : s.delete(ticketId))).catch(() => {});

const MAX_IMAGES = 6;
const MAX_IMAGE_EDGE = 2000;
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024; // base64 adds a third; the server caps decoded images at 5 MB
const SENDABLE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_FILES = 20;
const MAX_FILE_BYTES = 200 * 1024 * 1024; // the server's cap (src/uploads.ts)

// A chat's attachments outlive its composer: switching chats and back builds a new composer, and a
// file still uploading must stay on the message, not go with the old composer (#134).
/**
 * @typedef {{ name: string, size: number, type: string, label?: string }} Upload
 * @typedef {{ url?: string, mediaType?: string, data?: string }} Clean
 * @typedef {Clean & { upload?: Upload, note?: import('./last-minute-note.js').Note, file?: File, progress?: number, xhr?: XMLHttpRequest, clean?: Clean, marks?: never[] }} AttachItem
 * @typedef {{ el: HTMLDivElement, items: AttachItem[], busy: number, adding: number, readonly working: boolean, readonly uploading: boolean, failures: number, whenIdle: (f: () => void) => void, add: (files: Iterable<File>, marked?: boolean) => Promise<void>, addNote: (note: { text: string, label: string }) => void, remove: (items: AttachItem[]) => void, restore: (saved: SavedItem[]) => AttachItem[], loaded?: Promise<unknown>, drawOn: (item: AttachItem) => void }} Attachments
 */

/** @type {Map<number, Attachments>} */
const attachmentsByChat = new Map();
/** @param {number} chatId */
export function chatAttachments(chatId) {
  // A strip left in a composer that's off the page would keep that whole page in memory (#1747).
  for (const a of attachmentsByChat.values()) if (!a.el.isConnected) a.el.remove();
  let attachments = attachmentsByChat.get(chatId);
  if (!attachments) {
    attachments = createAttachments(chatId, (items) => saveDraftImages(chatId, items));
    attachmentsByChat.set(chatId, attachments);
    attachments.loaded = loadDraftImages(chatId).then((items) => /** @type {Attachments} */ (attachments).restore(items));
  }
  return attachments;
}

/** A card's answer box takes pictures the way the composer does (pasted, dropped or attached); `onChange` runs as its strip changes. */
/** @typedef {Attachments & { onChange?: () => void }} CardAttachments */

/** @param {number} chatId @param {(items: SavedItem[]) => unknown} onChange @returns {CardAttachments} */
export const cardAttachments = (chatId, onChange) => createAttachments(chatId, onChange);

/** Put a marked picture (#946: drawn on a chat image) in a chat's message box, as if pasted. */
/** @param {number} chatId @param {Blob} blob */
export const attachImage = (chatId, blob) => chatAttachments(chatId).add([new File([blob], 'marked.png', { type: blob.type })], true);

/** Whether any chat has a file uploading or an image being prepared; a reload now would lose it. */
export const uploadsRunning = () => [...attachmentsByChat.values()].some((a) => a.working);

/**
 * What a message will carry: images as thumbnails, read as base64 so Claude sees them, and files,
 * each uploaded to the thread's files folder as soon as it is added. An image that had to be shrunk
 * or converted goes both ways: the preview for Claude to see, the untouched original as a file.
 * Items are { url, mediaType, data } for an image or { upload: { name, size, type } } for a file,
 * whose name is empty until its upload is done.
 */
/** @param {number} chatId @param {(items: SavedItem[]) => unknown} onChange @returns {Attachments} */
function createAttachments(chatId, onChange) {
  const el = h('div', { class: 'attachments', hidden: true });
  const state = /** @type {Attachments} */ ({
    el,
    items: /** @type {AttachItem[]} */ ([]),
    busy: 0,
    // Files an add() still has to go through: busy dips to 0 between images, so Send would go after the first (C3).
    adding: 0,
    get working() {
      return state.busy > 0 || state.adding > 0 || state.uploading;
    },
    get uploading() {
      return state.items.some((i) => i.upload && !i.upload.name);
    },
    failures: 0,
  });
  /** @type {(() => void)[]} */
  const idleWaiters = [];
  // Waiters run once nothing is being prepared or uploaded (a microtask later, so an image's original has started by then).
  const settle = () =>
    queueMicrotask(() => {
      if (state.working) return;
      for (const f of idleWaiters.splice(0)) f();
    });
  state.whenIdle = (f) => {
    idleWaiters.push(f);
    settle();
  };
  /** @param {AttachItem} item */
  const removeButton = (item) => h('button', { type: 'button', class: 'remove', title: 'Remove', 'aria-label': 'Remove', onclick: () => state.remove([item]) }, '×');
  const render = () => {
    onChange(state.items.filter((i) => i.data || i.upload?.name || i.note).map(({ mediaType, data, upload, note }) => (note ? { note: savedNote(note) } : upload ? { upload } : { mediaType, data })));
    el.hidden = !state.items.length;
    el.replaceChildren(
      ...state.items.map((item) =>
        item.note
          ? noteChip(item.note, removeButton(item))
          : item.upload
            ? h(
                'div',
                { class: 'file-chip' },
                h('span', { class: 'icon', 'aria-hidden': 'true' }, '📄'),
                h('span', { class: 'name' }, item.upload.label ?? item.file?.name ?? item.upload.name),
                h('span', { class: 'size' }, item.upload.name ? formatSize(item.upload.size) : `${Math.round((item.progress ?? 0) * 100)}%`),
                removeButton(item),
              )
            : h('div', { class: 'thumb' }, h('button', { type: 'button', class: 'zoom', title: 'View larger or draw on it', onclick: () => drawOn(item) }, h('img', { src: item.url, alt: 'Image to send' })), removeButton(item)),
      ),
    );
  };
  /** @param {File} file @param {string} [label] */
  const addFile = async (file, label) => {
    if (state.items.filter((i) => i.upload).length >= MAX_FILES) return alertNote(`At most ${MAX_FILES} files per message.`);
    if (file.size > MAX_FILE_BYTES) return alertNote(`${file.name} is ${formatSize(file.size)}; files must be under ${formatSize(MAX_FILE_BYTES)}.`);
    /** @type {AttachItem} */
    const item = { file, upload: { name: '', size: file.size, type: file.type || 'application/octet-stream', label }, progress: 0 };
    state.items.push(item);
    render();
    try {
      const saved = await uploadFile(chatId, file, item, () => {
        const size = el.children[state.items.indexOf(item)]?.querySelector('.size');
        if (size) size.textContent = `${Math.round(/** @type {number} */ (item.progress) * 100)}%`;
      });
      Object.assign(/** @type {Upload} */ (item.upload), saved);
      delete item.file;
      delete item.xhr;
      render();
      settle();
    } catch (/** @type {unknown} */ err) {
      if (!state.items.includes(item)) return settle(); // removed while uploading
      state.items.splice(state.items.indexOf(item), 1);
      state.failures++;
      render();
      settle();
      alertNote(`Could not attach ${file.name}: ${/** @type {Error} */ (err).message}`);
    }
  };
  /** @param {File} file @param {boolean} [marked] */
  const addImage = async (file, marked) => {
    // Past the image limit, an image still goes, as a file Claude can open.
    if (state.items.filter((i) => i.data).length + state.busy >= MAX_IMAGES) return addFile(file);
    state.busy++;
    /** @type {Blob | null} */
    let blob;
    try {
      blob = await prepareImage(file);
      const data = await blobBase64(blob);
      state.items.push({ url: URL.createObjectURL(blob), mediaType: blob.type, data });
      render();
    } catch {
      // A format the browser can't draw (TIFF, PSD, HEIC on most browsers) still goes, as a file.
      blob = null;
    } finally {
      state.busy--;
      settle();
    }
    // Shrunk or converted, or not drawable at all: send the untouched original too, so art isn't lost.
    // A picture marked here has no original worth keeping (Cara, 2026-11-17: "Only the marked copy").
    if (blob !== file && !(marked && blob)) await addFile(file, blob ? `${file.name || 'image'} (original)` : undefined);
  };
  state.add = async (files, marked = false) => {
    // Copied first: the picker's FileList empties when the picker is reset, before the loop gets far.
    state.adding++;
    try {
      for (const file of [...files]) {
        if (file.type.startsWith('image/')) await addImage(file, marked);
        else addFile(file);
      }
    } finally {
      state.adding--;
      settle();
    }
  };
  /** A chip naming what was pointed at (#1141); its text goes with the message. */
  state.addNote = (note) => {
    state.items.push({ note });
    render();
  };
  state.remove = (items) => {
    for (const item of items) {
      if (item.url) URL.revokeObjectURL(item.url);
      if (item.clean?.url) URL.revokeObjectURL(item.clean.url);
      // shortcut: a file already uploaded stays in the thread's uploads folder; delete it here if they pile up.
      item.xhr?.abort();
    }
    state.items = state.items.filter((item) => !items.includes(item));
    render();
    settle();
  };
  /** Bring back images and uploaded files saved with a draft (already prepared and encoded, or uploaded). */
  /** Put saved attachments back in front; returns the items it added, for remove(). */
  state.restore = (saved) => {
    if (!saved.length) return [];
    const restored = saved.map(({ mediaType, data, upload, note }) => (note ? { note } : upload ? { upload } : { url: base64Url(/** @type {string} */ (mediaType), /** @type {string} */ (data)), mediaType, data }));
    state.items = [...restored, ...state.items];
    render();
    return restored;
  };
  /**
   * An image waiting to send, full size (#654), in the kit's lightbox (#872), ready to draw on (#946): Done swaps in
   * the marked copy; Esc, its ✕ or a backdrop click closes it unchanged. The clean picture and the marks stay on the
   * item, so reopening it can undo back to the original.
   */
  /** @param {AttachItem} item */
  const drawOn = (item) => {
    const clean = item.clean ?? { url: item.url, mediaType: item.mediaType, data: item.data };
    const lb = lightbox([{ src: /** @type {string} */ (clean.url), caption: 'Image to send', alt: 'Image to send, full size' }], {
      render: (_, stage) =>
        annotator(stage, clean.url, {
          marks: item.marks,
          onDone: async (/** @type {HTMLCanvasElement | null} */ canvas, /** @type {import('./ui/marks.js').Mark[]} */ marks) => {
            lb.close();
            const blob = canvas && (await encodeCanvas(canvas).catch(() => null));
            if (canvas && !blob) return alertNote('Could not save the marked image: it came out too large.');
            if (!state.items.includes(item)) return; // removed while open
            if (item.url !== clean.url) URL.revokeObjectURL(/** @type {string} */ (item.url));
            if (!blob) {
              Object.assign(item, clean, { clean: undefined, marks: undefined });
            } else {
              const data = await blobBase64(blob);
              Object.assign(item, { url: URL.createObjectURL(blob), mediaType: blob.type, data, clean, marks });
            }
            render();
          },
        }),
    });
  };
  state.drawOn = drawOn;
  return state;
}

/** PUT a file into the thread's uploads folder, streamed, with progress (fetch can't report upload progress). */
/** @param {number} chatId @param {File} file @param {AttachItem} item @param {() => void} onProgress @returns {Promise<object>} */
function uploadFile(chatId, file, item, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.open('PUT', `api/tickets/${chatId}/uploads?name=${encodeURIComponent(file.name || 'file')}`);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      item.progress = e.loaded / e.total;
      onProgress();
    };
    xhr.onload = () => {
      let data = /** @type {{ error?: string }} */ ({});
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status === 201) resolve(data);
      else reject(new Error(data.error || `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('the upload broke off'));
    xhr.onabort = () => reject(new Error('cancelled'));
    xhr.send(file);
  });
}

/** @param {Blob} file @returns {Promise<Blob>} */
async function prepareImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size <= MAX_IMAGE_BYTES && SENDABLE_TYPES.includes(file.type)) {
    bitmap.close();
    return file;
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d')).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return encodeCanvas(canvas);
}

/** A marked picture as a message carries it ({ mediaType, data }), shrunk as a pasted one is (#946, choices pages). */
/** @param {Blob} blob */
export async function sendableImage(blob) {
  const sendable = await prepareImage(blob);
  return { mediaType: sendable.type, data: await blobBase64(sendable) };
}

/** A canvas as a sendable image: PNG keeps screenshots sharp; JPEG when that is still too big. */
/** @param {HTMLCanvasElement} canvas */
async function encodeCanvas(canvas) {
  /** @param {string} type @param {number} [quality] @returns {Promise<Blob | null>} */
  const encode = (type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  let blob = await encode('image/png');
  if (!blob || blob.size > MAX_IMAGE_BYTES) blob = await encode('image/jpeg', 0.85);
  if (!blob || blob.size > MAX_IMAGE_BYTES) throw new Error('image is too large');
  return blob;
}
