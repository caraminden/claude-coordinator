// Home (#1140, #1217): every minion waiting on you across the schemes you're in, as a scheme's own minions list
// draws them, with the chat you open from it beside it. Josh, 2026-11-20: "home should just use the normal minion
// list render, but have all of the minions waiting on you in all schemes ... drop the working and shipped columns.
// Untill you open one of the minions, that space could show a high level summary of what is going on and what
// shipped, but not the individual minons". His picks that day: "Same as Needs you", "Counts per scheme" ("Maybe some
// nice activity graphs or something?") and "Grouped by scheme". Kept from #1140: "After you answer a card: Move to
// the next card", and the list as one element kept across pages, so moving between its chats keeps its scroll.
// It's drawn at once from the last answer this browser had, then refreshed behind. Rows keep their place for the
// whole visit: an answered one is gone at once (Josh, 2026-11-20), and one that arrives joins the bottom of its scheme with
// a "new" tag (no reflow without input).
import { hasProblems, onProblems, problems, problemsPart, toFix } from './machine-problems.js';
/** @import { MachineProblem } from './types/list.js' */
import { HOME_LINE, api, h, heldWhilePressed, isCoordinator, jumpHref, me, seenHere, threadHref, view, pacificMonthDay, pacificWeekdayClock } from './base.js';
import { usage } from './core.js';
import { mentionMap } from './inbox.js';
import { emptyCard, schemeHue, schemeTag, statTiles, toneChip } from './look.js';
import { rowTarget } from './schemecounts.js';
import { threadRow } from './sidebar.js';
import { steady } from './steady.js';
import { byUrgency, mentions } from './threadstate.js';

/** @import { InboxItem } from './types/list.js' */
/** @import { Ticket, View } from './types.js' */
/** One scheme's line on Home: its counts and its last days' ships (src/routes/projects.ts /api/home). @typedef {{ id: number, name: string, waiting: number, working: number, shipped: number, daily: number[] }} HomeScheme */
/** What's broken now (src/ci-health.ts BrokenRow). @typedef {{ scheme: string, schemeId: number, key: string, what: string, next?: string, since: number | null, ringing: boolean, ringsAt?: number, who: { kind: 'minion' | 'taskmaster' | 'person', label: string, href: string } }} BrokenRow */
/** The /api/home answer, plus whose it is. @typedef {{ items: InboxItem[], tickets: Ticket[], seen: Record<number, number>, schemes: HomeScheme[], since?: number, days: string[], broken: BrokenRow[], me: string | null }} HomeData */

const CACHE = 'cc-home'; // the last /api/home answer, for the next first paint

/** @type {HomeData | null} */
let data = null; // the last answer: { items, tickets, seen, schemes, since, days, broken, me }, only ever drawn for the person it was fetched for
try {
  data = JSON.parse(/** @type {string} */ (localStorage.getItem(CACHE)));
} catch {}
if (!Array.isArray(data?.days)) data = null; // an answer cached before the bars (#1217) can't draw them
let failed = false; // the last fetch failed: the list says so, with a retry, rather than "Loading…" for good
// This visit: each list's ids in the order shown, the ones there when it opened (the rest are "new"), and the rows as last seen.
/** @type {{ rows: number[], first: Set<number> | null, last: Map<number, { t: Ticket, items: InboxItem[] }>, fresh: boolean, shown: number[] }} */
const visit = { rows: [], first: null, last: new Map(), fresh: false, shown: [] };
/** @type {number | null} */
let next = null; // the chat whose card you just answered, to move on from once the list agrees
/** @type {ReturnType<typeof setTimeout> | 0} */
let timer = 0;
/** @type {HTMLElement | null} */
let panel = null;
/** @type {HTMLElement | null} */
let overview = null;
/** @type {HTMLElement | null} */
let strip = null; // "Broken now" (#1662), drawn above everything else on the page
/** Its list is open: as you left it, by #/home/broken (the address the alarm on people's phones links to), or, until you touch it, while one of your computers has a problem (#3106). @type {boolean | null} */
let brokenOpen = null;
// Schemes folded shut on Home, by id, kept in this browser (their rows stay in the list; only the drawing folds).
const FOLDED = 'cc-home-folded';
const folded = new Set();
try {
  for (const id of JSON.parse(/** @type {string} */ (localStorage.getItem(FOLDED))) ?? []) folded.add(Number(id));
} catch {}
/** @param {number} id */
function toggleFolded(id) {
  folded[folded.has(id) ? 'delete' : 'add'](id);
  try {
    localStorage.setItem(FOLDED, JSON.stringify([...folded]));
  } catch {}
  drawPanel();
}

/** A chat's or scheme's `#/p/…` as Home's address for it: `#/home/p/…` (core.js routes both). Any other page (a machine's card, CI) has only its own (#2922). */
/** @param {string} hash */
export const homeHash = (hash) => (/^#\/p\/\d+(\/t\/\d+)?(\?|$)/.test(hash) ? `#/home${hash.slice(1)}` : hash);

/** The shelf says whether it shows the Home line, for the next start. */
/** @param {boolean} shown */
export function rememberHomeLine(shown) {
  try {
    if (shown) localStorage.setItem(HOME_LINE, '1');
    else localStorage.removeItem(HOME_LINE);
  } catch {}
}

/** A new visit to Home (from anywhere but Home): rows start in the server's order again, with nothing ticked or new. */
export function startVisit() {
  Object.assign(visit, { rows: [], first: null, last: new Map(), fresh: false });
  next = null;
}

/** The list for the side panel (or the page itself on a phone): one element for the whole session. */
export function homePanel() {
  panel ??= h('div', { class: 'home-panel', 'data-part': 'home-list' });
  drawPanel();
  return panel;
}

/**
 * What fills the chat's space until a row is picked: counts across your schemes and a row per scheme with its
 * activity bars, no minion's own row. The side panel's title already says Home, so this has no heading of its own
 * (Josh, 2026-11-20: "It shouldnt say home twice in the header"); on a phone it holds the list first.
 */
/** @param {HTMLElement | null} [list] */
export function homeOverview(list = null) {
  overview = h('div', { class: 'home-overview-body' });
  strip = h('div', { class: 'home-broken-slot' });
  onProblems('home', () => overview?.isConnected && drawBroken());
  drawOverview();
  // On a phone the list sits here and the panel's summary (which says "Home" on a desktop) isn't shown, so the page says it.
  return h('section', { class: 'home-overview', 'data-part': 'home-overview' }, list ? h('h2', { class: 'home-title' }, 'Home') : '', strip, list, overview);
}

/** Open the "Broken now" list (core.js, for #/home/broken). */
export function openBroken() {
  brokenOpen = true;
}

let reads = 0;
let drawn = 0;

/** Fetch Home again (a burst of news fetches once). */
export function refreshHomeSoon() {
  clearTimeout(timer);
  timer = setTimeout(refreshHome, 300);
}

/** The answer's seen times replace the page's, lower ones too (marked unread, #3245), but not what this page set since it `asked`. @param {number} asked */
function takeSeen(asked) {
  if (!view) return;
  for (const [id, at] of Object.entries(data?.seen ?? {})) if ((seenHere.get(Number(id))?.at ?? 0) < asked) (view.seen ??= {})[Number(id)] = at;
}

export async function refreshHome() {
  if (!view?.home) return;
  const mine = ++reads;
  const who = me;
  const asked = Date.now();
  // Its time zone rides along, for the night hold on its person's machine notices (friends' PCs F2): kept only when it changes.
  const got = await api(`api/home?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`).catch(() => null);
  // Two reads overlap: the older answer, landing last, must not draw over the newer (as inbox.js).
  // And one asked for before a sign-out is the last person's (#3202).
  if (!view?.home || mine < drawn || who !== me) return;
  drawn = mine;
  failed = !got;
  if (!got) return void drawPanel();
  data = { ...got, me };
  takeSeen(asked);
  try {
    localStorage.setItem(CACHE, JSON.stringify(data));
  } catch {}
  // The first answer of a visit sorts it as the server does; the cached paint before it was only a stand-in.
  if (!visit.fresh) Object.assign(visit, { rows: [], first: null, fresh: true });
  drawPanel();
  drawOverview();
  moveOn();
}

/** A chat event from the stream: your own answer to a card in the chat open from Home moves you on once the list agrees. */
/** @param {import('./types.js').ChatEvent} event */
export function homeEvent(event) {
  if (!view?.home || event.ticket_id !== view.id) return;
  /** @type {{ answer?: unknown, author?: string, by?: string, settled?: { by?: string } }} */
  let d = {};
  try {
    d = JSON.parse(event.data);
  } catch {}
  const who = event.kind === 'user_message' && d.answer ? d.author : ['plan_result', 'approval_result'].includes(event.kind) ? d.by : event.kind === 'question_result' ? d.settled?.by : null; // a notice's "Got it" and a page's Send settle this way
  if (who && me && String(who).toLowerCase() === me.toLowerCase()) {
    next = event.ticket_id;
    refreshHomeSoon();
  }
}

// ---- drawing ----

/** `ids` in the order this visit shows them: the ones already shown keep their place (gone ones keep theirs, so a returning row sits where it was), new ones join the bottom. */
/**
 * @param {number[]} shown
 * @param {number[]} ids
 */
const stable = (shown, ids) => [...shown, ...ids.filter((id) => !shown.includes(id))];

/** Forget an answer fetched for someone else (a sign-out and in on this browser doesn't reload the page). */
const own = () => {
  if (data && data.me !== me) data = null;
};

/** Each waiting minion's items, by ticket id. */
/** @returns {Map<number, InboxItem[]>} */
function groups() {
  /** @type {Map<number, InboxItem[]>} */
  const rows = new Map();
  for (const i of data?.items ?? []) {
    if (!rows.has(i.ticketId)) rows.set(i.ticketId, []);
    /** @type {InboxItem[]} */ (rows.get(i.ticketId)).push(i);
  }
  return rows;
}

const CARDS = new Set(['question', 'plan', 'approval']);

/** A row's address: Home's own for its chat, at its oldest card, else the oldest thing it waits on you for. */
/**
 * @param {Ticket} t
 * @param {InboxItem[] | undefined} items
 */
const rowHref = (t, items) => {
  // A card (question, plan, approval) wins over an older mention or reply offer: Josh, 2026-11-20, "clicking a question card
  // on the home screen should go to the card".
  const cards = (items ?? []).filter((i) => CARDS.has(i.kind));
  const target = cards.length ? rowTarget(cards) : items?.length ? rowTarget(items) : null;
  return homeHash(target ? jumpHref(t, target) : threadHref(t));
};

/** The schemes' order: the server's (your shelf's), then any a row kept from earlier in the visit came from. */
const schemeOrder = () => (data?.schemes ?? []).map((s) => ({ id: s.id, name: s.name }));

/** A row's own minion on Home, whose schemes aren't open, and the page drawn again after a menu changed one (#3242). @param {number} id */
export const homeTicket = (id) => (view?.home ? data?.tickets.find((t) => t.id === id) : undefined);
export const redrawHome = () => view?.home && drawPanel();

function drawPanel() {
  if (!panel || heldWhilePressed(drawPanel)) return;
  steady(panel, drawRows);
}

function drawRows() {
  own();
  const rows = groups();
  const tickets = new Map((data?.tickets ?? []).map((t) => [t.id, t]));
  // A scheme's rows read seen times and mentions from the open scheme; Home's come from every scheme (ticket ids are global).
  // A new answer's seen times are taken as it lands (takeSeen); here only the ones the open scheme hasn't got.
  // Object.entries gives string ids; the data is keyed by ticket number, so they are typed as numbers (indexing is the same at run time).
  if (view) for (const [id, at] of /** @type {[number, number][]} */ (/** @type {unknown} */ (Object.entries(data?.seen ?? {})))) if (view.seen?.[id] === undefined) (view.seen ??= {})[id] = at;
  for (const [id, m] of mentionMap(data?.items ?? [])) if (!mentions.has(id)) mentions.set(id, m);
  // The first answer of a visit sorts each scheme as its own list does: Taskmaster first, then by urgency.
  const order = [...rows.keys()].filter((id) => tickets.has(id)).sort((a, b) => Number(isCoordinator(/** @type {Ticket} */ (tickets.get(b)))) - Number(isCoordinator(/** @type {Ticket} */ (tickets.get(a)))) || byUrgency(/** @type {Ticket} */ (tickets.get(a)), /** @type {Ticket} */ (tickets.get(b)), usage));
  visit.rows = stable(visit.rows, order);
  visit.first ??= new Set(order);
  for (const id of order) visit.last.set(id, { t: /** @type {Ticket} */ (tickets.get(id)), items: /** @type {InboxItem[]} */ (rows.get(id)) });
  const names = schemeOrder();
  for (const id of visit.rows) {
    const t = visit.last.get(id)?.t;
    if (t && !names.some((s) => s.id === t.project_id)) names.push({ id: t.project_id, name: view?.projects?.find((p) => p.id === t.project_id)?.name ?? '' });
  }
  visit.shown = []; // the rows top to bottom, scheme by scheme, for moveOn
  const sections = names
    .map((s) => {
      const all = visit.rows.filter((id) => visit.last.get(id)?.t.project_id === s.id);
      visit.shown.push(...all); // gone ones too: moveOn needs the answered row's place
      // A row that left Home's list (answered, a mention opened, withdrawn) is gone at once; Josh, 2026-11-20: "these should just be gone once done".
      const ids = all.filter((id) => rows.has(id));
      if (!ids.length) return null;
      const shut = folded.has(s.id);
      const fold = h('button', { type: 'button', class: 'home-fold', 'data-keep': `scheme:${s.id}`, 'aria-expanded': String(!shut), title: shut ? `Expand ${s.name}` : `Collapse ${s.name}`, 'aria-label': shut ? `Expand ${s.name}` : `Collapse ${s.name}`, onclick: () => toggleFolded(s.id) }, shut ? '▸' : '▾');
      return h(
        'section',
        { class: 'thread-group home-group', 'data-cat': schemeHue(s.name) },
        h('h3', {}, s.name, shut ? h('span', { class: 'home-folded-count' }, String(ids.length)) : '', h('span', { class: 'spacer' }), fold),
        ...(shut ? [] : ids).map((id) => {
          const t = /** @type {Ticket} */ (tickets.get(id)),
            items = rows.get(id);
          // The row's card and spend badges open on Home too, not in the scheme.
          const row = threadRow({ ...t, open_cards: t.open_cards?.map((c) => ({ ...c, href: homeHash(c.href) })), spend_alert: t.spend_alert && { ...t.spend_alert, href: homeHash(t.spend_alert.href) } }, rowHref(t, items));
          if (visit.fresh && !(/** @type {Set<number>} */ (visit.first).has(id))) row.querySelector('.name')?.prepend(h('span', { class: 'new-tag' }, 'new'));
          return row;
        }),
      );
    })
    .filter(Boolean);
  const retry = h(
    'button',
    {
      type: 'button',
      class: 'link',
      onclick: () => {
        failed = false;
        drawPanel();
        refreshHome();
      },
    },
    'Try again',
  );
  /** @type {HTMLElement} */ (panel).replaceChildren(
    ...(sections.length
      ? /** @type {HTMLElement[]} */ (sections)
      : [
          failed && !data
            ? emptyCard("Couldn't load Home", h('span', {}, "What waits on you didn't load. ", retry), { mark: '!', hue: 'danger' })
            : data
              ? emptyCard('Nothing needs you', 'Minions in any of your schemes that wait on you show here.')
              : emptyCard('Loading', 'Loading what waits on you…', { mark: '·', hue: 'held' }),
        ]),
  );
}

/** "Broken now" again, its computers' part kept in place: a sign-in's code may be half typed in it. */
function drawBroken() {
  const rows = data?.broken ?? [];
  const pcs = problems();
  const was = strip?.querySelector('.home-broken');
  const part = problemsPart('home');
  if (!was || !hasProblems()) return void strip?.replaceChildren(brokenStrip(rows, pcs));
  const { summary, hue, list } = brokenParts(rows, pcs);
  /** @type {HTMLElement} */ (was).dataset.hue = hue;
  was.querySelector('summary')?.replaceWith(summary);
  for (const el of was.querySelectorAll('.home-broken-row')) el.remove();
  if (part.parentElement?.parentElement !== was) was.querySelector('.home-broken-rows')?.prepend(part);
  part.after(...list);
  // Drawn before the computers' list came, it opens for them, unless someone shut it.
  if (pcs.length && brokenOpen === null) /** @type {HTMLDetailsElement} */ (was).open = true;
}

function drawOverview() {
  if (!overview) return;
  own();
  drawBroken();
  const schemes = data?.schemes ?? [];
  /** @param {'waiting' | 'working' | 'shipped'} k */
  const sum = (k) => (data ? schemes.reduce((n, s) => n + s[k], 0) : '…'); // no zeros before the first answer
  const days = data?.days ?? [];
  // One scale for every scheme's bars, so a tall bar means the same in each.
  const top = Math.max(1, ...schemes.flatMap((s) => s.daily));
  const since = data?.since;
  overview.replaceChildren(
    statTiles([sum('waiting'), 'waiting on you', 'waiting'], [sum('working'), 'working now', 'running'], [sum('shipped'), since ? `shipped since ${when(since)}` : 'shipped since your last visit', 'done']),
    h('h3', { class: 'settings-section', 'data-hue': 'accent' }, 'Your schemes', h('span', { class: 'home-days muted' }, `minions shipped each day, last ${days.length || 14} days`)),
    schemes.length ? h('div', { class: 'hue-rows' }, ...schemes.map((s) => schemeRow(s, days, top))) : emptyCard(data ? 'No schemes yet' : 'Loading', data ? "The schemes you're in show here, with what's going on in each." : "Counting what's going on…", { mark: '·', hue: 'held' }),
  );
}

/**
 * "Broken now" (#1662): what's wrong in your schemes and who's on it, nothing when all is well. Cara, 2026-11-22: "I
 * need to be alerted when there is something actually wrong and then I need to be able to see what it is and that it is
 * being fixed"; she picked a strip on the front page that opens the list, red when something needs a person.
 */
/** @param {BrokenRow[]} rows @param {MachineProblem[]} pcs */
function brokenParts(rows, pcs) {
  const needs = rows.filter((r) => r.who.kind === 'person').length + toFix(pcs);
  const all = rows.length + pcs.length;
  const state = needs ? `${needs} need${needs === 1 ? 's' : ''} you` : pcs.length ? 'waiting on others' : all === 1 ? 'being fixed' : 'all being fixed';
  return {
    hue: needs ? 'danger' : 'waiting',
    summary: h('summary', {}, h('span', { class: 'home-broken-mark', 'aria-hidden': 'true' }, '!'), h('b', {}, all ? `${all} broken` : 'All fixed'), all ? h('span', {}, ` · ${state}`) : ''),
    list: rows.map(brokenRow),
  };
}

/** @param {BrokenRow[]} rows @param {MachineProblem[]} pcs */
function brokenStrip(rows, pcs) {
  if (!rows.length && !hasProblems()) return '';
  const { hue, summary, list } = brokenParts(rows, pcs);
  const box = h('details', { class: 'home-broken', 'data-hue': hue }, summary, h('div', { class: 'home-broken-rows' }, problemsPart('home'), ...list));
  box.open = brokenOpen ?? pcs.length > 0;
  // Only a press is kept: the toggle event also comes for the line above.
  box.addEventListener('click', (e) => e.target instanceof Element && e.target.closest('summary') && (brokenOpen = !box.open));
  return box;
}

/** One broken thing: its scheme and what's wrong, what's being done, since when, and who's on it (that opens it). */
/** @param {BrokenRow} r */
function brokenRow(r) {
  const meta = [r.since ? `since ${when(r.since)}` : '', !r.ringing && r.ringsAt ? `rings ${when(r.ringsAt)} if still broken` : ''].filter(Boolean).join(' · ');
  const tone = { person: 'danger', taskmaster: 'warn', minion: 'info' }[r.who.kind];
  return h(
    'div',
    { class: 'home-broken-row', 'data-cat': schemeHue(r.scheme) },
    h('div', { class: 'home-broken-what' }, schemeTag(r.scheme), h('span', {}, r.what)),
    r.next ? h('div', { class: 'home-broken-next muted' }, r.next) : '',
    h('div', { class: 'home-broken-meta' }, h('a', { href: homeHash(r.who.href) }, toneChip(tone, r.who.label)), meta ? h('span', { class: 'muted' }, meta) : ''),
  );
}

/** A scheme's line: its tag, what's going on in it as chips, and its last days' ships as bars; it opens the scheme. */
/**
 * @param {HomeScheme} s
 * @param {string[]} days
 * @param {number} top
 */
function schemeRow(s, days, top) {
  // Always the three counts, in fixed slots (dim at zero), so the line's height doesn't change when a count does.
  /**
   * @param {number} n
   * @param {string} tone
   * @param {string} text
   */
  const slot = (n, tone, text) => {
    const c = toneChip(n ? tone : 'neutral', text);
    c.classList.add('home-count');
    if (!n) c.classList.add('zero');
    return c;
  };
  const chips = [slot(s.waiting, 'warn', `${s.waiting} need${s.waiting === 1 ? 's' : ''} you`), slot(s.working, 'info', `${s.working} working`), slot(s.shipped, 'ok', `${s.shipped} shipped`)];
  const total = s.daily.reduce((a, b) => a + b, 0);
  const bars = h(
    'span',
    { class: 'home-bars', role: 'img', 'aria-label': `${total} shipped in the last ${s.daily.length} days` },
    ...s.daily.map((n, i) => {
      const bar = h('i', { title: `${dayLabel(days[i])}: ${n} shipped`, class: n ? null : 'none' });
      bar.style.setProperty('--v', String(n / top));
      return bar;
    }),
  );
  return h('a', { class: 'hue-row home-scheme', href: `#/p/${s.id}`, 'data-cat': schemeHue(s.name) }, h('span', { class: 'hue-row-text' }, schemeTag(s.name), h('span', { class: 'home-counts' }, ...chips)), h('span', { class: 'hue-row-meta' }, bars));
}

/** A Pacific day key ("2026-11-18") as "Tue Nov 18". */
/** @param {string | undefined} day */
function dayLabel(day) {
  if (!day) return '';
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
}

/** A time as people read it (Pacific, as the rest of Citadel shows it), e.g. "Tue 2:10 PM"; six days or more off, the date, "Dec 8". */
/** @param {number} at */
function when(at) {
  return Math.abs(Date.now() - at) < 6 * 86_400_000 ? pacificWeekdayClock(at) : pacificMonthDay(at);
}

/** After your answer: once the list has no card left on that chat, open the next row's chat as shown (below it, else the first). */
function moveOn() {
  if (next == null || view?.id !== next) return void (next = null);
  const rows = groups();
  if (rows.has(next)) return; // it still asks something else: stay
  const at = visit.shown.indexOf(next);
  // A scheme folded shut on Home is skipped: its rows are still in `shown`, but nothing there opens by itself.
  /** @param {number} id */
  const open = (id) => rows.has(id) && !folded.has(visit.last.get(id)?.t.project_id);
  const after = [...visit.shown.slice(at + 1), ...visit.shown.slice(0, Math.max(at, 0))].find(open);
  const from = next;
  next = null;
  if (after == null) return;
  const t = (data?.tickets ?? []).find((x) => x.id === after);
  if (!t) return;
  // Long enough to see the card settle (Josh's "Move to the next card"); a row you click meanwhile wins.
  setTimeout(() => {
    if (view?.home && view.id === from) location.hash = rowHref(t, rows.get(after));
  }, 800);
}
