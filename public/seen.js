// Seen marks and leaving: the open chat is marked seen while it can be seen (base.js chatInSight), and a finished
// minion you saw closes once you leave it (#811, #1851).
import { api, chatInSight, markedUnread, me, openView, seenHere, threadLabel, view } from './base.js';
import { showFrame } from './frames.js';
import { redrawHome, refreshHomeSoon } from './home.js';
import { onSeenItems, refreshInbox } from './inbox.js';
import { reportPresence } from './presence.js';
import { scheduleSidebar } from './sidebar.js';
import { optimistic } from './ui/optimistic.js';

/** @param {number | null | undefined} id */
const listed = (id) => (view?.kind === 'project' ? (view.tickets?.get(/** @type {number} */ (id)) ?? (view.coordinator?.id === id ? view.coordinator : null)) : null);

/** The open chat is going out of sight (a hidden tab, an app over it, a put-away layer): what it was when last seen, until it's back. */
function chatCovered() {
  const t = listed(view?.id);
  if (!t) return;
  openView().sawAt ??= t.updated_at;
  seenTimers.get(t.id)?.(); // a mark still waiting was asked for in sight: sent now, as what happens next isn't seen
}

/** Back in sight from under an app or a put-away layer. */
export const chatUncovered = () => view?.kind === 'project' && view.id && view.sawAt !== undefined && markSeen(view.id);

document.addEventListener('citadel-layer', () => {
  if (chatInSight()) chatUncovered();
  else chatCovered();
  reportPresence();
});

/** Open a contraption over the page. */
/** @param {string} name @param {string} src */
export function coverWith(name, src) {
  chatCovered();
  showFrame(name, src);
  reportPresence();
}

/** @type {Map<number, (drop?: boolean) => void>} */
const seenTimers = new Map(); // chat id → sends its waiting mark now, or drops it
/** Record that you have looked at the open chat as it is now (shortly, so a burst of updates sends one), if it can be seen. */
/** @param {number} ticketId */
export function markSeen(ticketId) {
  if (markedUnread(ticketId)) return; // open as you marked it unread: it stays so until you open it again (#3245)
  if (!chatInSight()) return void (view?.id === ticketId && (view.sawAt ??= 0));
  if (view?.id === ticketId) delete view.sawAt;
  // The unread mark goes at once (Cara, 2026-11-08: "assume things will work instantly"); the server's time replaces ours when it answers.
  const t = listed(ticketId);
  if (t && openView().seen && (openView().seen[ticketId] ?? 0) < t.updated_at) {
    openView().seen[ticketId] = t.updated_at;
    scheduleSidebar();
  }
  if (seenTimers.has(ticketId)) return;
  const at = Date.now();
  const answered = setHere(ticketId);
  /** @param {boolean} [drop] */
  const send = async (drop) => {
    clearTimeout(timer);
    seenTimers.delete(ticketId);
    if (drop || !me) return void answered();
    try {
      // A look from before you marked it unread in another tab doesn't undo that (#3259); opening it while marked does, whenever this lands.
      const body = reopened === ticketId ? {} : { at };
      const { seen_at } = await api(`api/tickets/${ticketId}/seen`, { method: 'POST', body });
      if (reopened === ticketId) reopened = 0;
      if (!answered() || view?.kind !== 'project') return;
      if (view.seen[ticketId] === seen_at) return; // nothing changed: no second redraw per update (#1532)
      view.seen[ticketId] = seen_at;
      scheduleSidebar();
    } catch {
      answered();
    }
  };
  const timer = setTimeout(send, 800);
  seenTimers.set(ticketId, send);
}

/** This page set a minion's seen time. Call what it returns once the server answers: false when a later click here has replaced it. @param {number} id */
function setHere(id) {
  const mine = { at: Infinity };
  seenHere.set(id, mine);
  return () => {
    mine.at = Date.now();
    return seenHere.get(id) === mine;
  };
}

// The chat on screen, marked unread, when this tab reloaded: you didn't open it again, so it stays unread. Kept by id: after a
// ship, a click reloads the page onto the chat it opens (core.js reloadOnNavigate), and that one is opened.
const LEFT_UNREAD = 'citadel-left-unread';
let leftUnread = 0;
try {
  const nav = /** @type {PerformanceNavigationTiming | undefined} */ (performance.getEntriesByType('navigation')[0]);
  if (nav?.type === 'reload') leftUnread = Number(sessionStorage.getItem(LEFT_UNREAD));
} catch {}
addEventListener('pagehide', () => {
  try {
    sessionStorage.setItem(LEFT_UNREAD, String(view?.id && markedUnread(view.id) ? view.id : 0));
  } catch {}
});

let reopened = 0; // the chat opened while marked unread: word of that mark may still be on its way here

/** You opened this chat: seen, also when you had marked it unread. @param {number} ticketId */
export function openedChat(ticketId) {
  const reloaded = ticketId === leftUnread;
  leftUnread = 0;
  reopened = 0;
  if (!reloaded && view && markedUnread(ticketId)) {
    view.seen[ticketId] = -view.seen[ticketId];
    reopened = ticketId;
    scheduleSidebar();
  }
  markSeen(ticketId);
}

/** Set a minion's seen time from its menu, shown at once. @param {import('./types.js').Ticket} t @param {number} at @param {{ unread?: true, at?: number }} body @param {string} word */
function setSeen(t, at, body, word) {
  const was = view?.seen?.[t.id];
  /** @param {number | undefined} time */
  const show = (time) => {
    if (view) view.seen = { ...view.seen, [t.id]: /** @type {number} */ (time) };
    scheduleSidebar();
    redrawHome();
  };
  let answered = () => true;
  optimistic({
    sets: `seen:${t.id}`,
    apply: () => {
      seenTimers.get(t.id)?.(true); // the open chat's own mark, still waiting
      answered = setHere(t.id);
      show(at);
    },
    send: () => api(`api/tickets/${t.id}/seen`, { method: 'POST', body }).finally(() => answered()),
    undo: () => show(was),
    label: `mark ${threadLabel(t)} ${word}`,
  }).then(refreshInbox, () => {});
}

/** Mark a minion read from its row's menu (#3242), without opening it. @param {import('./types.js').Ticket} t */
export const markRead = (t) => setSeen(t, t.updated_at, {}, 'read');

/** Mark a minion unread from its menu (#3245), to come back to. Negative, as the server keeps it. @param {import('./types.js').Ticket} t */
export const markUnread = (t) => setSeen(t, -Math.abs(view?.seen?.[t.id] || 1), { unread: true, at: Date.now() }, 'unread');

/** You read a minion or marked it unread (a negative time), maybe in another tab or on another device; what others read isn't yours. */
/** @param {{ name: string, projectId: number, ticketId: number, seen_at: number, mention: boolean }} msg */
export function onSeen({ name, projectId, ticketId, seen_at, mention }) {
  if (name !== me || view?.kind !== 'project') return;
  // Marked unread elsewhere with its chat open here too: this tab's waiting mark would undo it.
  if (seen_at < 0 && reopened !== ticketId) seenTimers.get(ticketId)?.(true);
  // While a click of this page's is on its way, that is what shows.
  if (view.seen && seenHere.get(ticketId)?.at !== Infinity && (seen_at < 0 || (view.seen[ticketId] ?? 0) < seen_at)) {
    view.seen[ticketId] = seen_at;
    scheduleSidebar();
  }
  // Needs you counts a mention or an offered reply until it's read; this scheme's replies fade with the redraw above.
  if (projectId !== view.projectId) onSeenItems(projectId);
  else if (mention) refreshInbox();
  if (view.home) refreshHomeSoon();
}

/**
 * You've left the open chat (another page, a hidden tab, a closed page): a finished minion you had open at its last
 * update closes (#811). One that changed out of sight, under an app say, isn't left: nobody saw that.
 * @param {number | null} ticketId
 */
export function leaveSeen(ticketId) {
  if (!ticketId) return;
  const { sawAt } = openView();
  if (sawAt !== undefined && (listed(ticketId)?.updated_at ?? 0) > sawAt) return;
  fetch(`api/tickets/${ticketId}/seen`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ left: true }), keepalive: true }).catch(() => {});
}
// A hidden tab has left already, and can't know what it missed since.
addEventListener('pagehide', () => document.visibilityState === 'visible' && view?.kind === 'project' && leaveSeen(view.id));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden' || view?.kind !== 'project') return;
  leaveSeen(view.id);
  chatCovered();
});
