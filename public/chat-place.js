// Where a chat opens and comes back to: the message you were reading, or the top of a card too tall for the window (#3142).
import { openView, view } from './base.js';
import { chatScroller, followChat, forgetGrown, letGo, scrollToBottom, USER_SCROLL } from './core.js';

const headBottom = () => document.getElementById('ticket-head')?.getBoundingClientRect().bottom ?? 0;
/** The chat's height in sight, between the thread bar and the message box. */
const room = () => (document.querySelector('.chat > .composer')?.getBoundingClientRect().top ?? innerHeight) - headBottom();

/** @typedef {{ eid: number, n: number, top: number }} Place `n`: which of the event's items, `top`: how far down the screen */

/** @param {number} eid */
const itemsOf = (eid) => /** @type {HTMLElement[]} */ ([...document.querySelectorAll(`#log > [data-eid="${eid}"]`)]);

/** The first message in sight. Its distance from the page's top would mean something else once more or less history is loaded. @returns {Place | null} */
export function placeNow() {
  const under = headBottom();
  const el = /** @type {HTMLElement | undefined} */ ([...document.querySelectorAll('#log > [data-eid]')].find((e) => e.getBoundingClientRect().bottom > under));
  if (!el) return null;
  const eid = Number(el.dataset.eid);
  return { eid, n: itemsOf(eid).indexOf(el), top: Math.round(el.getBoundingClientRect().top) };
}

/** Scroll back to `place`; false when its message isn't loaded. @param {Place} place */
export function goToPlace({ eid, n, top }) {
  const items = itemsOf(eid);
  const el = items[n] ?? items[0];
  if (!el) return false;
  holdInPlace(el, top);
  return true;
}

/** Keep `el` at `top` px down the screen as what's above it lays out, until you scroll yourself. */
/** @param {HTMLElement} el @param {number} top */
export function holdInPlace(el, top) {
  const scroller = /** @type {Element} */ (chatScroller() ?? document.scrollingElement);
  const align = () => {
    if (el.isConnected) scroller.scrollTop += el.getBoundingClientRect().top - top;
  };
  align();
  const settle = new ResizeObserver(align);
  const stop = () => {
    settle.disconnect();
    for (const type of USER_SCROLL) removeEventListener(type, stop, true);
  };
  for (const type of USER_SCROLL) addEventListener(type, stop, { capture: true, passive: true });
  for (const id of ['log', 'ticket-head']) {
    const target = document.getElementById(id);
    if (target) settle.observe(target);
  }
  setTimeout(stop, 3000);
}

/** Bring `el` to the middle of the window, or its top under the thread bar when it is taller than the chat. */
/** @param {HTMLElement} el @param {ScrollBehavior} [behavior] */
export function bringInSight(el, behavior = 'auto') {
  if (el.offsetHeight < room()) return el.scrollIntoView({ block: 'center', behavior });
  (chatScroller() ?? window).scrollBy({ top: el.getBoundingClientRect().top - headBottom() - 8, behavior });
}

/** At the chat's end, a waiting card taller than the chat shows its first question, not its last. True when there was one. */
export function showTallCard() {
  const card = /** @type {HTMLElement | undefined} */ ([...document.querySelectorAll('#log .qcard:not(.answered, .ur-card)')].at(-1));
  if (!card || card.offsetHeight < room()) return false;
  const { top, bottom } = card.getBoundingClientRect();
  if (top >= headBottom() || bottom <= headBottom()) return false;
  holdInPlace(card, headBottom() + 8);
  return true;
}

/**
 * The browser keeps what you see still as things above it shrink, by moving the scroll. Just after an answer took the chat to
 * its end, that move (the answered card shutting) read as yours and ended the following: off until you scroll, or 10 s.
 */
export function holdAtEnd() {
  const { style } = /** @type {HTMLElement} */ (chatScroller() ?? document.documentElement);
  style.overflowAnchor = 'none';
  const stop = () => {
    style.overflowAnchor = '';
    clearTimeout(timer);
    for (const type of USER_SCROLL) removeEventListener(type, stop, true);
  };
  const timer = setTimeout(stop, 10_000);
  for (const type of USER_SCROLL) addEventListener(type, stop, { capture: true, passive: true });
}

// At the chat's end, a window that shrinks (the phone's keyboard, a turn to landscape) keeps the end in sight. The scroll it may
// cause, before or after this event, is not yours either (core.js sizedAt).
addEventListener('resize', () => {
  if (followChat && view?.kind === 'project' && view.id && document.getElementById('log')) scrollToBottom();
});

/** Where each thread was scrolled to, so coming back lands in the same place. */
export function saveScroll() {
  if (view?.kind !== 'project' || !view.id) return;
  if (followChat) forgetGrown(openView());
  try {
    sessionStorage.setItem(`cc-scroll:${view.id}`, JSON.stringify(followChat ? 'bottom' : (placeNow() ?? 'bottom')));
  } catch {}
}

/** Back to where the chat was left. One left at a message that isn't loaded shows its end, and that message's id is returned. @param {number} ticketId */
export function restoreScroll(ticketId) {
  /** @type {'bottom' | Place | null} */ let saved = null;
  try {
    saved = JSON.parse(String(sessionStorage.getItem(`cc-scroll:${ticketId}`)));
  } catch {}
  if (saved && typeof saved === 'object' && goToPlace(saved)) return void letGo();
  scrollToBottom();
  if (saved && typeof saved === 'object') return saved.eid;
  if (!saved && showTallCard()) letGo(); // opened for the first time
}
