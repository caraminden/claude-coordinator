// What a dropped live stream missed (it has no replay): the scheme's lists and the open chat's messages are fetched,
// live messages wait behind that fetch, and one that fails is tried again until it works (#1854).
import { api, behind, h, jittered, me, view } from './base.js';
import { inMerged } from './mine.js';
import { freshest, mergeOpen } from './closedlist.js';
import { eventsUrl, followChat, keptOpen, route, stopSeen } from './core.js';
import { reconnecting } from './connection.js';
import { framed } from './frames.js';
import { setArtifacts } from './artifacts.js';
import { refreshFiles } from './files.js';
import { loadProblems } from './machine-problems.js';
import { onMachinesUpdate } from './settings-machines.js';
import { refreshFrames } from './bridge-host.js';
import { onGoneLive } from './live-card.js';
import { appendEvent } from './thread.js';
import { refreshBranch, renderTicketHead } from './thread-head.js';
import { schedulePaintRefs } from './refstate.js';
import { markSeen } from './seen.js';
import { renderSidebar } from './sidebar.js';
import { forgetOtherSchemes, refreshSchemeCounts } from './inbox.js';
/** @import { ChatEvent, EventsPage, Ticket, View } from './types.js' */

/** The page's view, in a place that only runs with a scheme open (as before). */
const cur = () => /** @type {View} */ (view);

// The kept chat drawn at launch (#1144) says so until the live answers replace it, and so does a page whose catch-up
// failed, until one works; it stands in for Reconnecting….
/** @type {HTMLDivElement | null} */
let chip = null;
export const catchingUp = () => !!chip;
export function showCatchingUp() {
  reconnecting(false);
  if (chip) return;
  chip = h('div', { class: 'cui-chip reconnecting', 'data-tone': 'warn', role: 'status' }, h('span', { class: 'cui-spin', 'aria-hidden': 'true' }), 'Catching up…');
  document.body.append(chip);
}

// Each fetch's place in line, so a success only makes up for the failures that started before it.
let asked = 0;
let good = 0; // the newest resync that worked
let bad = 0; // the newest resync or catch-up that failed
let tries = 0;
/** @type {ReturnType<typeof setTimeout> | null} */
let retry = null;
let old = false; // something on the page came without the newest saves (behind, base.js)
/** A redraw would lose it: a field in use, or text left unsaved. */
const typing = () => !!document.activeElement?.matches('input, textarea, select, [contenteditable]') || [.../** @type {NodeListOf<HTMLTextAreaElement>} */ (document.querySelectorAll('[data-draft]'))].some((el) => el.value?.trim());
behind.tell = () => {
  old = true;
  failed(++asked);
};

/** Nothing is owed any more: caught up, or signed out. */
export function stopCatchingUp() {
  clearTimeout(/** @type {number} */ (retry));
  retry = null;
  tries = 0;
  bad = 0;
  old = false;
  chip?.remove();
  chip = null;
}

/** @param {number} seq */
function failed(seq) {
  if (!me || keptOpen) return; // signed out meanwhile, or still on the kept chat: goLive resyncs
  bad = Math.max(bad, seq);
  showCatchingUp();
  retry ??= setTimeout(
    () => {
      retry = null;
      if (view?.kind === 'project' && view.id) resync(old && !chatHoled());
      else if (old) landed();
      else if (view?.kind === 'project') resync();
      else stopCatchingUp(); // another page meanwhile, loaded afresh
    },
    jittered(Math.min(30_000, (view?.kind === 'project' ? 1000 : 3000) * 2 ** tries++)),
  );
}

/** A page with no chat, drawn without the newest saves, is loaded afresh once they are in: asked with the read that lacked them. */
async function landed() {
  const n = behind.answers;
  try {
    await api(behind.path);
  } catch (err) {
    // A 4xx is an answer (that page is gone since): the saves are in.
    const status = /** @type {{ status?: number }} */ (err).status ?? 0;
    if (status < 400 || status >= 500) return failed(++asked);
  }
  if (behind.answers !== n) return; // still stuck: behind.tell has set the next try
  if (!framed() && typing()) return failed(++asked); // loaded afresh now, it would lose what you're writing
  stopCatchingUp();
  if (!framed()) route(); // an app's own page would start over, and reads its own data
}

/** Refresh the open scheme and chat in place, so a half-typed message in the composer survives. Never rejects. `listsOnly`: the chat's messages are all here. */
export async function resync(listsOnly = false) {
  onGoneLive();
  refreshFrames(); // the pages open in the viewer and in Open tabs, whatever is on screen (#1862)
  if (view?.kind !== 'project') {
    stopCatchingUp(); // route() loads the page afresh
    return route();
  }
  const v = view;
  const seq = ++asked;
  let ok = true;
  const fell = () => {
    ok = false;
  };
  // Together: however long the lists take, the chat's own messages don't wait for them.
  await Promise.all([refreshLists(v).catch(fell), listsOnly || catchUpEvents().catch(fell)]);
  if (!ok) return failed(seq);
  if (view === v) good = Math.max(good, seq);
  if (good >= bad) stopCatchingUp();
  else failed(bad);
}

// A restart brings every tab back at once, so each takes its turn (#3084): a tab you see within a second, a hidden one within
// a minute, or as soon as you look at it.
/** @type {Promise<void>} */ let turn = Promise.resolve();
/** @type {(() => void) | null} */ let goNow = null; // ends the wait for this tab's turn
/** Run `fn` once this tab's turn has come (at once when it isn't waiting for one). @template T @param {() => T | Promise<T>} fn */
export const inTurn = (fn) => turn.then(fn);
/** End the wait, if there is one; whether there was. */
export function takeTurnNow() {
  const waited = !!goNow;
  goNow?.();
  return waited;
}

/** Resync in this tab's turn; the open chat's live messages wait behind it, or the first would move the cursor past the gap. */
export async function resyncInTurn() {
  const hold = view?.kind === 'project' && view.id ? holdEvents(view) : null;
  const first = !goNow; // a second drop while waiting shares the one resync, still to come
  if (first)
    turn = new Promise((ok) => {
      const timer = setTimeout(() => goNow?.(), Math.random() * (document.hidden ? 60_000 : 1000));
      goNow = () => {
        clearTimeout(timer);
        goNow = null;
        ok();
      };
    });
  await turn;
  const done = first && resync(); // its catch-up holds the live messages itself from here, and lets go before the lists are in
  if (hold) letGo(hold);
  await done;
}

/** @param {View} v */
async function refreshLists(v) {
  const was = { rows: new Map(v.tickets), coordinator: v.coordinator, ticket: v.ticket, builds: v.builds, cabals: v.cabals };
  const [{ coordinator, tickets, dismissed, seen, person_notes, pins, builds, build_previews, cabals }, artifacts, chat] = await Promise.all([api(`api/projects/${v.projectId}?tickets=open`), api(`api/projects/${v.projectId}/artifacts`), v.id ? api(`api/tickets/${v.id}`) : null]);
  if (view !== v) return; // you went to another view meanwhile; its own load is fresh
  cur().coordinator = freshest(cur().coordinator, was.coordinator, coordinator);
  cur().tickets = mergeOpen(tickets, dismissed, was.rows); // the dismissed rows already read stay (closedlist.js)
  for (const t of [coordinator, ...tickets]) stopSeen(t); // a stop that finished while the stream was down
  schedulePaintRefs(); // links already in the chat take the fresh states
  cur().seen = seen ?? cur().seen;
  cur().personNotes = person_notes ?? cur().personNotes;
  cur().pins = pins ?? cur().pins;
  // A cabal formed or closed while the stream was down (#2240); a list the stream replaced meanwhile is newer than the answer.
  if (cur().builds === was.builds) cur().builds = builds ?? was.builds;
  if (cur().cabals === was.cabals) cur().cabals = cabals ?? was.cabals;
  cur().buildPreviews = build_previews ?? cur().buildPreviews;
  if (cur().id) markSeen(/** @type {number} */ (cur().id));
  renderSidebar();
  // Cards raised or settled while the stream was down, here or in other schemes (the counts fetch the inbox after them).
  forgetOtherSchemes();
  refreshSchemeCounts();
  setArtifacts(artifacts);
  refreshFiles();
  // Its rows change only when one is told (server.ts machinesChanged): what was told meanwhile is asked for.
  const rows = v.machines;
  void loadProblems();
  if (document.getElementById('machine-list'))
    api('api/machines')
      .then((machines) => view === v && v.machines === rows && onMachinesUpdate(machines))
      .catch(() => {});
  if (!chat) return;
  cur().ticket = freshest(cur().ticket, was.ticket, chat.ticket);
  renderTicketHead();
  if (/** @type {Ticket} */ (cur().ticket).branch) refreshBranch(cur().id);
}

/** Live events for the open chat, held while a catch-up fetches what came before them, or until one that failed has worked. */
/** @typedef {{ view: View, events: ChatEvent[], owed: number, good: number, bad: number }} Hold */
/** @type {Hold | null} */
let held = null; // { view, events, owed: fetches on their way, good, bad: the newest catch-up that worked, and that failed }
/** @param {Hold} hold */
const holed = (hold) => hold.bad > hold.good;

/** @param {View} v */
function holdEvents(v) {
  if (held?.view !== v) held = { view: v, events: [], owed: 0, good: 0, bad: 0 };
  held.owed++;
  return held;
}

/** @param {Hold} hold */
function letGo(hold) {
  if (--hold.owed || (holed(hold) && view === hold.view)) return; // still owed: the retry lets them go
  if (held === hold) held = null;
  // Another chat opened meanwhile: these aren't its events, and its own load is fresh. Mine and Everyone may have flipped.
  if (view === hold.view) for (const ev of hold.events) if (ev.id > view.lastEventId && (ev.ticket_id === view.id || inMerged(view.merged, ev))) appendEvent(ev);
}

/** Hold a live event for the open chat if a catch-up is owed; whether it was held. */
/** @param {ChatEvent} event */
export function holdEvent(event) {
  if (held?.view !== view) {
    // Drawn without a message still being saved, and not caught up yet: this one would move the cursor past it.
    if (!view?.page?.behind) return false;
    held = { view, events: [], owed: 0, good: 0, bad: ++asked };
  }
  held.events.push(event);
  return true;
}

/** The open chat lacks messages a failed catch-up was to bring. */
export const chatHoled = () => held?.view === view && holed(held);

/** What came after event `after`, in pieces: a tab away for days must not take it all in one lump (#3084). @param {number | string} src @param {number} after @param {EventsPage} [page] marked behind if a read lacked the newest saves @returns {AsyncGenerator<ChatEvent[], void>} */
export async function* eventsSince(src, after, page) {
  const before = behind.answers;
  for (;;) {
    /** @type {ChatEvent[]} */ const got = await api(eventsUrl(src, `after=${after}&limit=${CATCH_UP_EVENTS}`));
    if (page && behind.answers !== before) page.behind = true;
    yield got;
    if (got.length < CATCH_UP_EVENTS) return;
    after = got[got.length - 1].id;
  }
}
const CATCH_UP_EVENTS = 500;
/** How long a catch-up draws before it lets the tab answer clicks and paint: a day away held it for seconds (#3108). */
const DRAW_MS = 80;
/** Let the tab do what waits (a click, a key, a paint), then carry on. A message, not a timer: a hidden tab's timers wait a second. */
export const breath = () =>
  new Promise((done) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => (port1.close(), done(undefined));
    port2.postMessage(0);
  });

/** Draw what the open chat's history is missing since its newest event; how many were added. Tried again if it fails. */
export async function catchUpEvents() {
  const v = view;
  if (!v?.id || !v.page) return 0; // its history isn't drawn yet: asking from 0 would bring all of it, and drawing it catches up (mountChat)
  const seq = ++asked;
  // Live events wait until this has what came before them, or the first would move the cursor past the rest (see resync).
  const hold = holdEvents(v);
  const before = behind.answers;
  try {
    let added = 0;
    const { page, merged } = v;
    // Another view (or chat) opened meanwhile, or a flip between Mine and Everyone drew the other's history: these aren't its events.
    const moved = () => view !== v || v.page !== page;
    const followed = followChat;
    let drawing = performance.now();
    pieces: for await (const events of eventsSince(/** @type {{ src: string } | null} */ (merged)?.src ?? v.id, v.lastEventId))
      for (const ev of events) {
        if (moved()) break pieces;
        if (!(ev.id > v.lastEventId)) continue;
        appendEvent(ev, true, followed);
        added++;
        if (performance.now() - drawing < DRAW_MS) continue;
        await breath();
        drawing = performance.now();
      }
    // One read without the newest saves lacks messages already sent live: the retry `behind` set brings them.
    if (behind.answers === before) {
      hold.good = Math.max(hold.good, seq);
      page.behind = false;
    } else hold.bad = Math.max(hold.bad, seq);
    return added;
  } catch (err) {
    hold.bad = Math.max(hold.bad, seq);
    if (view === v) failed(seq);
    throw err;
  } finally {
    letGo(hold);
  }
}
