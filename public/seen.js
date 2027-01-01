// Seen marks and leaving: the open chat is marked seen while it can be seen (base.js chatInSight), and a finished
// minion you saw closes once you leave it (#811, #1851).
import { api, chatInSight, me, openView, threadLabel, view } from './base.js';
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

const seenTimers = new Map(); // chat id → sends its waiting mark now
/** Record that you have looked at the open chat as it is now (shortly, so a burst of updates sends one), if it can be seen. */
/** @param {number} ticketId */
export function markSeen(ticketId) {
  if (!chatInSight()) return void (view?.id === ticketId && (view.sawAt ??= 0));
  if (view?.id === ticketId) delete view.sawAt;
  // The unread mark goes at once (Cara, 2026-11-08: "assume things will work instantly"); the server's time replaces ours when it answers.
  const t = listed(ticketId);
  if (t && openView().seen && (openView().seen[ticketId] ?? 0) < t.updated_at) {
    openView().seen[ticketId] = t.updated_at;
    scheduleSidebar();
  }
  if (seenTimers.has(ticketId)) return;
  const send = async () => {
    clearTimeout(timer);
    seenTimers.delete(ticketId);
    if (!me) return;
    try {
      const { seen_at } = await api(`api/tickets/${ticketId}/seen`, { method: 'POST', body: {} });
      if (view?.kind !== 'project') return;
      if (view.seen[ticketId] === seen_at) return; // nothing changed: no second redraw per update (#1532)
      view.seen[ticketId] = seen_at;
      scheduleSidebar();
    } catch {}
  };
  const timer = setTimeout(send, 800);
  seenTimers.set(ticketId, send);
}

/** Mark a minion read from its row's menu (#3242), without opening it: its unread mark goes at once. @param {import('./types.js').Ticket} t */
export function markRead(t) {
  const was = view?.seen?.[t.id];
  /** @param {number | undefined} at */
  const show = (at) => {
    if (view) view.seen = { ...view.seen, [t.id]: /** @type {number} */ (at) };
    scheduleSidebar();
    redrawHome();
  };
  optimistic({
    sets: `seen:${t.id}`,
    apply: () => show(t.updated_at),
    send: () => api(`api/tickets/${t.id}/seen`, { method: 'POST', body: {} }),
    undo: () => show(was),
    label: `mark ${threadLabel(t)} read`,
  }).then(refreshInbox, () => {});
}

/** You read a minion, maybe in another tab or on another device; what others read isn't yours. */
/** @param {{ name: string, projectId: number, ticketId: number, seen_at: number, mention: boolean }} msg */
export function onSeen({ name, projectId, ticketId, seen_at, mention }) {
  if (name !== me || view?.kind !== 'project') return;
  if (view.seen && (view.seen[ticketId] ?? 0) < seen_at) {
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
