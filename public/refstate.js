// Minion links in chat (a.thread-ref) coloured by their minion's state (#1743). The links are plain HTML from threadrefs.js, so this
// paints them in the DOM from the scheme's list already on screen (no fetch per link; numbers it doesn't know are asked for in one read): a data-ref-state attribute (the CSS draws the
// colour and a glyph from it, in thread.css) and the state in words in the hover title.
import { h, threadLabel, view } from './base.js';
import { fetchLinkedClosed, linkedClosed } from './closedlist.js';
import { threadNumberHref } from './threadrefs.js';
import { REF_WORDS, refBucket, refTitle } from './threadstate.js';
import { pendingRelease, releasesLoaded } from './releases.js';
/** @import { Ticket } from './types.js' */

const TARGET = 'a.thread-ref[href], a[data-pr-url][href]';
/** A bare "#N" drawn when the page knew no minion N (prRefHtml in threadrefs.js): plain text, or a PR or issue's link. */
const UNKNOWN = '[data-bare-ref]';
const WATCHED = `${TARGET}, ${UNKNOWN}`;
const THREAD_HREF = /^#\/p\/(\d+)\/t\/(\d+)$/;

/**
 * Paint every minion link under `root` (the whole page by default) from the open scheme's minions, first linking the "#N"s
 * whose minion the page has learned of since it drew them (#3243).
 * @param {ParentNode} [root]
 */
export function paintRefs(root = document) {
  if (view?.kind !== 'project' || !view.tickets) return;
  const unknown = /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll(UNKNOWN));
  if (!unknown.length && !root.querySelector(TARGET)) return;
  const listed = new Map([...view.tickets.values()].map((t) => [t.number, t]));
  const byNumber = new Map([...linkedClosed(view.projectId), ...listed]);
  /** @type {number[]} */
  const ask = [];
  for (const el of unknown) {
    const [p, n] = /** @type {string} */ (el.dataset.bareRef).split('/').map(Number);
    const t = p === view.projectId ? byNumber.get(n) : null;
    if (t) el.replaceWith(h('a', { class: 'thread-ref', href: threadNumberHref(p, n), title: threadLabel(t) }, ...el.childNodes));
    // Asked for though an earlier list's read found it: its change may have gone live since.
    if (p === view.projectId && !listed.has(n)) ask.push(n);
  }
  // One dismissed before the page loaded isn't in the list (#3244).
  if (ask.length) void fetchLinkedClosed(ask).then((answered) => answered && schedulePaintRefs());
  const links = [.../** @type {NodeListOf<HTMLAnchorElement>} */ (root.querySelectorAll(TARGET))];
  for (const a of links) {
    const m = THREAD_HREF.exec(/** @type {string} */ (a.getAttribute('href')));
    if (!m) continue;
    const t = Number(m[1]) === view.projectId ? byNumber.get(Number(m[2])) : null;
    const release = t && t.status === 'closed' ? pendingRelease(t) : null;
    // A dismissed minion's release may still be on its way: until the releases are known, say nothing rather than guess green.
    const bucket = t?.status === 'closed' && !releasesLoaded() ? 'neutral' : refBucket(release ? { .../** @type {Ticket} */ (t), release } : t);
    if (a.dataset.baseTitle === undefined) a.dataset.baseTitle = a.getAttribute('title') ?? '';
    const word = /** @type {Record<string, string>} */ (REF_WORDS)[bucket];
    if (word) {
      if (a.dataset.refState !== bucket) a.dataset.refState = bucket;
    } else delete a.dataset.refState;
    const title = refTitle(a.dataset.baseTitle, m[2], word);
    if (title) {
      if (a.getAttribute('title') !== title) a.setAttribute('title', title);
    } else a.removeAttribute('title');
  }
}

let queued = false;
/** Repaint once next frame, however many asked (a burst of ticket updates, a chat drawing many messages). */
export function schedulePaintRefs() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    paintRefs();
  });
}

/** Paint links as chats draw them, and again whenever `schedulePaintRefs` is asked (core.js, on each ticket update). */
export function watchRefs() {
  new MutationObserver((muts) => {
    if (
      muts.some((m) =>
        [...m.addedNodes].some((n) => {
          const el = /** @type {Element} */ (n);
          return n.nodeType === 1 && (el.matches?.(WATCHED) || el.querySelector?.(WATCHED));
        }),
      )
    )
      schedulePaintRefs();
  }).observe(document.body, { childList: true, subtree: true });
}
