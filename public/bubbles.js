// What a person sent, drawn in the chat: the bubble, its images and files, a long message's clamp, a taken-back line.
import { asSpeaker, authorKind } from './avatars.js';
import { GITHUB_NAME, machineAuthor, senderTone } from './chattext.js';
import { api, fileHref, formatSize, h, me, openView, taskmasterName, view } from './base.js';
import { askHeader } from './askcard.js';
import { heldByPick } from './chat-place.js';
import { loadDraft, saveDraft } from './composer.js';
import { followChat, markdown, threadRefs, holdPicSize, scrollToBottom } from './core.js';
import { noteStrike, struckSource } from './strike.js';
import { optimistic } from './ui/optimistic.js';
import { threadNumberHref } from './threadrefs.js';

/** @import { Bubble, ComposerForm, SavedItem } from './types/chat.js' */
/** @import { Ticket } from './types.js' */
/** @typedef {{ quote: string, reason: string, chat?: { project: number, number: number | null } | null }} Strike */
/** Show a long message's first lines, with a button for the rest. @param {HTMLElement} msg */
export function clamp(msg) {
  msg.classList.add('clamped');
  msg.append(h('button', { type: 'button', class: 'show-all small secondary', onclick: () => unclamp(msg) }, 'Show all'));
}

/** @param {HTMLElement} msg */
export function unclamp(msg) {
  msg.classList.remove('clamped');
  msg.querySelector(':scope > .show-all')?.remove();
}

/** A message draws about this many characters at a time, an element counting as ten (#3110). */
const DRAW_CHARS = 10_000;

/** @typedef {{ parent: Node, piece: DocumentFragment }} Held Nodes of a long message not on the page yet, and where they go back. In a fragment, so a file card found meanwhile can still replace its link (checkFileLinks). */
/** @typedef {HTMLButtonElement & { held: Held[], fill: () => void, drawNext: (needle?: string, chars?: number) => boolean }} MoreButton A long message's "Show more"; `fill` formats what the opening left (messageBody). */

/** A message of over twice this much source is formatted from its first part as the chat opens, the rest just after (#3130). */
const FORMAT_CHARS = 2 * DRAW_CHARS;

/** @param {HTMLElement} body */
const tooLong = (body) => (body.textContent ?? '').length + 10 * body.querySelectorAll('*').length > DRAW_CHARS * 1.25;

/** Long messages whose rest is still to be formatted. @type {MoreButton[]} */
const unfilled = [];
// One a frame, the newest first, each after a paint. One not on the page (its chat left) waits until it's asked for.
const fillSoon = () =>
  requestAnimationFrame(() =>
    setTimeout(() => {
      let button = unfilled.pop();
      while (button && !button.isConnected) button = unfilled.pop();
      const body = button?.parentElement;
      const tall = body?.offsetHeight;
      button?.fill();
      // Its end can change how its start is spaced (a list turns out loose): a chat at its end stays there.
      if (followChat && body?.offsetHeight !== tall && !heldByPick()) scrollToBottom();
      if (unfilled.length) fillSoon();
    }),
  );

/** Format the rest of the long messages in `el` now: Find does before it marks words, as formatting later would drop the marks. @template {Element} E @param {E} el @returns {E} */
export function fillAll(el) {
  for (const button of /** @type {NodeListOf<MoreButton>} */ (el.querySelectorAll('.show-rest'))) button.fill();
  return el;
}

/** Take out of `el` what comes after its first `room` characters, into `held` in reading order. Returns the room left. @param {Node} el @param {number} room @param {Held[]} held */
function holdBack(el, room, held) {
  for (let kid = el.firstChild, next; kid; kid = next) {
    if (room <= 10) {
      const piece = document.createDocumentFragment();
      for (; kid; kid = next) {
        next = kid.nextSibling;
        piece.append(kid);
      }
      held.push({ parent: el, piece });
      return 0;
    }
    if (kid instanceof Text && kid.length > room * 1.25) {
      kid.splitText(kid.data.lastIndexOf('\n', room) + 1 || kid.data.lastIndexOf(' ', room) + 1 || room);
      room = 0;
    } else room = kid instanceof Text ? room - kid.length : holdBack(kid, room - 10, held);
    next = kid.nextSibling;
  }
  return room;
}

/**
 * Hold back all but the first part of a long message's drawn `body` behind "Show more"; a normal one stays as it is.
 * `rest`: `body` is only the message's start, and this formats all of it, about `chars` long.
 * @param {HTMLElement} body @param {(() => HTMLElement) | null} [rest] @param {number} [chars]
 */
export function drawInParts(body, rest = null, chars = 0) {
  if (!tooLong(body)) return;
  /** @type {Held[]} */
  const held = [];
  holdBack(body, DRAW_CHARS, held);
  const button = /** @type {MoreButton} */ (h('button', { type: 'button', class: 'show-all show-rest small secondary', onclick: () => button.drawNext() }));
  const label = () => {
    const left = rest ? chars - DRAW_CHARS : held.reduce((n, { piece }) => n + (piece.textContent ?? '').length, 0);
    button.textContent = `Show more (${Math.ceil(left / 1000).toLocaleString()} KB left)`;
  };
  button.held = held;
  button.fill = () => {
    if (!rest) return;
    const whole = rest();
    rest = null;
    held.length = 0;
    holdBack(whole, DRAW_CHARS, held);
    for (const l of held) if (l.parent === whole) l.parent = body;
    // Blocks drawn the same stay, so their pictures don't load again; not the last, which the cut (and `held`) is in.
    const next = [...whole.childNodes];
    const old = [...body.childNodes].filter((n) => n !== button);
    let same = 0;
    while (same < next.length - 1 && same < old.length && old[same].isEqualNode(next[same])) same++;
    for (const n of old.slice(same)) n.remove();
    button.before(...next.slice(same));
    if (held.length) label();
    else button.remove();
  };
  // Puts the next part back where it was, so a list, a table or a code block simply goes on. True once it held `needle`.
  button.drawNext = (needle = '', chars = DRAW_CHARS) => {
    button.fill();
    let found = false;
    for (let room = chars; room > 10 && held.length; ) {
      const { parent, piece } = /** @type {Held} */ (held.shift());
      /** @type {Held[]} */
      const later = [];
      room = holdBack(piece, room, later);
      // What was cut off the piece itself goes on in its own parent.
      held.unshift(...later.map((l) => (l.parent === piece ? { parent, piece: l.piece } : l)));
      found ||= !!needle && !!piece.textContent?.toLowerCase().includes(needle);
      const text = piece.firstChild instanceof Text;
      if (parent === body) button.before(piece);
      else parent.appendChild(piece);
      if (text) parent.normalize(); // a cut text is one again, for Find and for copying
    }
    if (held.length) label();
    else button.remove();
    return found;
  };
  label();
  body.append(button);
  // Copy on a code block takes all of it, and a link to a heading may lead past the cut: this runs before their own clicks.
  body.addEventListener(
    'click',
    (e) => {
      const at = /** @type {Element} */ (e.target);
      if (at.closest('a.anchor')) button.drawNext('', Infinity);
      const pre = at.closest('.cui-copy')?.closest('pre');
      if (pre && rest) {
        // Its block is about to be drawn anew: copy from the new one.
        e.stopImmediatePropagation();
        const nth = [...body.querySelectorAll('pre')].indexOf(pre);
        button.fill();
        return /** @type {HTMLElement | null | undefined} */ (body.querySelectorAll('pre')[nth]?.querySelector('.cui-copy'))?.click();
      }
      while (pre && held.some(({ parent }) => pre.contains(parent))) button.drawNext();
    },
    true,
  );
}

/** The "Show more" of a long message in `el` whose undrawn part holds `needle` (lower case), or undefined. @param {Element} el @param {string} needle */
export function undrawnMatch(el, needle) {
  fillAll(el);
  return [.../** @type {NodeListOf<MoreButton>} */ (el.querySelectorAll('.show-rest'))].findLast((b) => b.held.some(({ piece }) => piece.textContent?.toLowerCase().includes(needle)));
}

/** Draw all of the long messages in `el`: for what reads a message's words off the page. @param {Element} el */
export function drawAll(el) {
  for (const button of /** @type {NodeListOf<MoreButton>} */ (el.querySelectorAll('.show-rest'))) button.drawNext('', Infinity);
}

/**
 * Draw the long message in `el` that holds undrawn `words()` on to the match, until `words` gives ''. In parts so the page
 * stays live, each twice the last, as every one lays the message out anew.
 * @param {Element} el @param {() => string} words
 */
export async function drawToMatch(el, words) {
  const needle = words().toLowerCase();
  const button = undrawnMatch(el, needle);
  for (let chars = DRAW_CHARS; button?.isConnected && words() && undrawnMatch(el, needle) === button && !button.drawNext(needle, chars); chars *= 2) await new Promise((done) => setTimeout(done));
}

/** A message's rendered text, keeping its source so a strike_text that lands later can redraw it. @param {string} text @param {{ text: string }[] | null | undefined} strikes @param {number | null} ticketId @param {number} eventId @param {string[]} [mentions] */
export function messageBody(text, strikes, ticketId, eventId, mentions) {
  const src = struckSource(text, strikes);
  /** @param {string} part */
  const draw = (part) => {
    const el = markdown(part, ticketId);
    if (mentions?.length) chipMentions(el, mentions);
    return el;
  };
  // Only as much of a huge message as reaches past its fold; the rest once the chat is on the page (#3130).
  /** @type {HTMLElement | undefined} */
  let body;
  for (let size = FORMAT_CHARS; size * 2 < src.length && !(body && tooLong(body)); size *= 2) {
    const line = src.lastIndexOf('\n', size) + 1;
    const start = src.slice(0, line > size / 2 ? line : size);
    // A comment left open would show as words.
    body = start.lastIndexOf('<!--') > start.lastIndexOf('-->') ? undefined : draw(start);
  }
  const part = body && tooLong(body);
  if (!body || !part) body = draw(src);
  body.dataset.body = String(eventId);
  Object.assign(body, { source: text, ticketId, strikes });
  drawInParts(body, part ? () => draw(src) : null, src.length);
  if (part) {
    unfilled.push(/** @type {MoreButton} */ (body.querySelector('.show-rest')));
    if (unfilled.length === 1) fillSoon();
  }
  return body;
}

/** A blob's bytes as base64, the way a message carries an image. @param {Blob} blob @returns {Promise<string>} */
export const blobBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

/** An object URL for base64 image data (the page's CSP allows blob: images but not data: ones). */
/** @param {string} mediaType @param {string} data */
export function base64Url(mediaType, data) {
  return URL.createObjectURL(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: mediaType }));
}

/** A sent image fetched back as { mediaType, data }, the way the composer holds one. */
/** @param {string} src */
async function imageData(src) {
  const res = await fetch(src);
  if (!res.ok) throw new Error(`Could not load its image (HTTP ${res.status})`);
  const blob = await res.blob();
  const data = await blobBase64(blob);
  return { mediaType: blob.type, data };
}

/**
 * A strike_text note, or null: "Struck through in #116: ~~the wrong words~~ → the reason", linking the
 * chat that shows the message when that's another one.
 */
/** @param {Parameters<typeof noteStrike>[0]} data */
export function strikeNote(data) {
  const s = /** @type {Strike | null | undefined} */ (noteStrike(data));
  if (!s) return null;
  const c = s.chat;
  const where = c === null ? ' above' : c ? [' in ', h('a', { class: 'thread-ref', href: c.number == null ? `#/p/${c.project}` : threadNumberHref(c.project, c.number) }, c.number == null ? `the ${taskmasterName(c.project)}'s chat` : `#${c.number}`)] : '';
  return h('div', { class: 'note strike-note' }, `✎ Struck through`, where, ': ', h('del', {}, s.quote), ' → ', threadRefs(s.reason));
}

/** A chat message from a person; `about`, for a comment on a file, links that file. */
/**
 * A message still queued for the next turn says so, with a ✕ to take it back and, on your own, a ✎ to
 * take it back into the message box to fix and resend; it loses them once sent.
 */
/** @param {Bubble} bubble @param {Ticket} ticket */
export function markQueued(bubble, ticket) {
  if (bubble.classList.contains('withdrawn')) return; // taken back, or being taken back from this tab
  const id = Number(bubble.dataset.event);
  const queued = !!ticket?.queued_ids?.includes(id);
  const tag = bubble.querySelector('.queued-tag');
  if (!queued) return tag?.remove();
  if (tag) return;
  // Both show at once and send behind; a refusal (the turn took it meanwhile) puts the bubble back as it is now.
  /** @param {string} label @param {() => void} apply @param {() => Promise<unknown>} send @param {() => void} [undo] */
  const takeBack = (label, apply, send, undo = () => {}) =>
    optimistic({
      key: `unqueue:${id}`,
      apply: () => {
        showTakenBack(bubble, me);
        apply();
      },
      send,
      undo: () => {
        if (!bubble.querySelector('.taken-back-tag.mine')) return; // the server's own "taken back" came meanwhile
        bubble.classList.remove('withdrawn');
        bubble.querySelector('.taken-back-tag')?.remove();
        markQueued(bubble, view?.id === ticket.id ? /** @type {Ticket} */ (openView().ticket) : ticket);
        undo();
      },
      label,
    });
  const unqueue = () => api(`api/tickets/${ticket.id}/unqueue`, { method: 'POST', body: { id } });
  const sent = bubble.sent;
  /** @type {(() => void) | null | undefined} */
  let takeOut;
  const edit =
    sent &&
    h(
      'button',
      {
        type: 'button',
        class: 'take-back',
        title: 'Take back to edit',
        'aria-label': 'Take back to edit',
        onclick: /** @param {MouseEvent} e */ (e) => {
          e.preventDefault();
          takeBack(
            'take back the message to edit',
            () => {
              const form = view?.id === ticket.id && /** @type {ComposerForm | null} */ (document.querySelector('.composer'));
              // Its files go in now; its images once they have loaded, below.
              if (form)
                takeOut = form.editBack(
                  sent.text,
                  sent.files.map((upload) => ({ upload })),
                );
              else {
                // A Retry from another chat: the text waits in this chat's draft (attachments stay in the struck bubble).
                const draft = loadDraft(`cc-draft:${ticket.id}`)?.trim();
                saveDraft(`cc-draft:${ticket.id}`, draft ? `${sent.text}\n${draft}` : sent.text);
                takeOut = null;
              }
            },
            async () => {
              // Images first: if one won't load, the message stays queued rather than coming back without it.
              const images = await Promise.all(sent.images.map((/** @type {string} */ name) => imageData(`api/tickets/${ticket.id}/images/${encodeURIComponent(name)}`)));
              await unqueue();
              if (takeOut && view?.id === ticket.id) /** @type {ComposerForm | null} */ (document.querySelector('.composer'))?.attach(images);
            },
            () => takeOut?.(),
          );
        },
      },
      '✎',
    );
  /** @type {HTMLElement} */ (bubble.querySelector('.who')).append(
    h(
      'span',
      { class: 'msg-tag queued-tag' },
      'queued for the next turn',
      edit ?? '',
      h(
        'button',
        {
          type: 'button',
          class: 'take-back',
          title: 'Take back this message',
          'aria-label': 'Take back this message',
          onclick: /** @param {MouseEvent} e */ (e) => {
            e.preventDefault(); // a Taskmaster message's ✕ sits in its <summary>
            takeBack('take back the message', () => {}, unqueue);
          },
        },
        '✕',
      ),
    ),
  );
}

/** A message struck through as taken back, by the server's word or (class mine) this tab's click while it sends. */
/** @param {HTMLElement} bubble @param {string | null | undefined} by @param {boolean} [mine] */
export function showTakenBack(bubble, by, mine = true) {
  bubble.querySelector('.queued-tag')?.remove();
  bubble.querySelector('.taken-back-tag')?.remove();
  bubble.classList.add('withdrawn');
  /** @type {HTMLElement} */ (bubble.querySelector('.who')).append(h('span', { class: `msg-tag taken-back-tag${mine ? ' mine' : ''}` }, `taken back by ${by}`));
}

/**
 * @param {string} author @param {string | undefined} text @param {string[]} imageSrcs
 * @param {{ ticketId: number, path: string, name: string } | null} [about]
 * @param {{ id: number, strikes?: { text: string }[], brief?: boolean, schedule?: string, ask?: { kind: string, contraption: string, person: string, member?: boolean, item?: string, summary: string }, mentions?: string[] } | null} [event]
 * @param {{ name: string, size: number, href: string }[]} [files]
 * @returns {Bubble}
 */
export function userBubble(author, text, imageSrcs, about = null, event = null, files = []) {
  const github = author === GITHUB_NAME;
  const msg = h('div', { class: github ? 'msg user github' : 'msg user' }, asSpeaker(h('div', { class: 'who' }, author, about ? [' on ', h('a', { class: 'about', href: fileHref(about.ticketId, about.path), title: about.path }, about.name)] : ''), authorKind(author), author));
  // GitHub's messages end lines with bare URLs, which Markdown alone would leave as text.
  if (github && text) text = text.replace(/(^|\s)(https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]])/g, '$1[$2]($2)');
  if (text) msg.append(event ? messageBody(text, event.strikes, null, event.id, event.mentions) : markdown(text));
  if (imageSrcs.length) {
    msg.append(
      h(
        'div',
        { class: 'images' },
        imageSrcs.map((/** @type {string} */ src) => {
          const img = h('img', { src, alt: 'Attached image', loading: 'lazy' });
          holdPicSize(img);
          return h('a', { href: src, target: '_blank', rel: 'noopener' }, img);
        }),
      ),
    );
  }
  if (files.length) msg.append(h('div', { class: 'files' }, files.map(fileChip)));
  // A contraption's ask: its header and summary, the full text behind the toggle (askcard.js).
  if (event?.ask) {
    /** @type {HTMLElement} */ (msg.querySelector('.who')).remove();
    return h('details', { class: 'msg user ask' }, h('summary', {}, asSpeaker(h('div', { class: 'who' }, askHeader(event.ask)), 'person', event.ask.person ?? author), h('div', { class: 'ask-summary' }, event.ask.summary)), msg);
  }
  // Messages between Claudes and from the app aren't meant for people, so they start collapsed to one line,
  // except the brief that started the minion: it says what the minion is for.
  const who = machineAuthor(author);
  // Sent by another agent: it takes its sender's colour (#693), a Taskmaster's (this scheme's or another's) or a minion's.
  const tone = senderTone(author) ? ` ${senderTone(author)}` : '';
  // A schedule's brief starts collapsed (Cara, 2026-11-16: "scheduled briefs can start collapsed"), its row naming the schedule; the rest keep the brief open.
  if (who && event?.brief && !event.schedule) {
    /** @type {HTMLElement} */ (msg.querySelector('.who')).textContent = who;
    msg.className += tone;
  } else if (who) {
    /** @type {HTMLElement} */ (msg.querySelector('.who')).remove();
    return h('details', { class: `msg user coord${tone}` }, h('summary', {}, asSpeaker(h('span', { class: 'who' }, h('span', { class: 'name' }, event?.schedule ? `${who}: ${event.schedule}` : who)), authorKind(author)), h('span', { class: 'preview' }, previewNodes(text, event?.strikes))), msg);
  }
  return msg;
}

/**
 * Each "@Name" in a message's words that the server found a mention of (#1149) as a chip; yours stands out. Code and
 * links keep their text. The words stay as typed, which is what the agent reads.
 */
/** @param {HTMLElement} root @param {string[]} names */
export function chipMentions(root, names) {
  /** @param {string} n */
  const esc = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `@(${[...names]
      .sort((a, b) => b.length - a.length)
      .map(esc)
      .join('|')})(?![\\p{L}\\p{N}_-])`,
    'giu',
  );
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: /** @param {Node} n */ (n) => (/** @type {HTMLElement} */ (n.parentElement).closest('code, a, .who, .mention') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
  /** @type {Text[]} */
  const texts = [];
  while (walk.nextNode()) texts.push(/** @type {Text} */ (walk.currentNode));
  for (const node of texts) {
    const parts = node.data.split(re);
    if (parts.length < 2) continue;
    // split with one group: words, then the matched name, in turn.
    node.replaceWith(
      ...parts.map((part, i) => {
        if (i % 2 === 0) return part;
        const name = names.find((n) => n.toLowerCase() === part.toLowerCase()) ?? part;
        return h('span', { class: `mention${me && name.toLowerCase() === me.toLowerCase() ? ' me' : ''}`, title: `Mentioned ${name}` }, `@${part}`);
      }),
    );
  }
}

/** A collapsed message's one line: its text without Markdown marks, struck words keeping their line. */
/** @param {string | null | undefined} text @param {{ text: string }[] | null | undefined} strikes */
export function previewNodes(text, strikes) {
  // A heading's # marks go, but not a #575 reference's.
  /** @param {string} t */
  const flat = (t) =>
    t
      .replace(/(^|\s)#{1,6}(?=\s)/g, '$1')
      .replace(/[*_`>\[\]~]/g, '')
      .replace(/\s+/g, ' ');
  // A URL in the one-line preview is still a link (Citadel-wide: links are clickable); it opens without toggling the message.
  // URLs are found before the marks go, so a link with _ or # in it keeps them.
  /** @param {string} t */
  const links = (t) => t.split(/(https?:\/\/[^\s()<>\[\]`]+[^\s()<>\[\]`.,;:!?'"*_~])/).map((bit, i) => (i % 2 ? h('a', { href: bit, target: '_blank', rel: 'noopener', onclick: /** @param {MouseEvent} e */ (e) => e.stopPropagation() }, bit) : flat(bit)));
  return struckSource((text ?? '').trim(), strikes)
    .split(/~~(.+?)~~/)
    .flatMap(/** @returns {(string | HTMLElement)[]} */ (part, i) => (i % 2 ? [h('del', {}, flat(part))] : links(part)));
}

/** An attached file in a message: images and PDFs open in a tab (the server says so), anything else downloads. */
/** @param {{ name: string, size: number, href: string }} file */
export function fileChip({ name, size, href }) {
  const opens = /\.(png|jpe?g|gif|webp|avif|pdf)$/i.test(name); // the same list as INLINE in src/uploads.ts
  return h('a', { class: 'file-chip', href, title: opens ? `Open ${name}` : `Download ${name}`, ...(opens ? { target: '_blank', rel: 'noopener' } : { download: name }) }, h('span', { class: 'icon', 'aria-hidden': 'true' }, '📄'), h('span', { class: 'name' }, name), h('span', { class: 'size' }, formatSize(size)));
}
