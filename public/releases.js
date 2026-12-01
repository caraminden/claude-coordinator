// The release monitor (#626, specs/release-monitor.md; data from #625's GET /api/releases and `releases` event): each
// scheme's targets under its row in the Schemes list (take A's stage track, the whole release's estimate, the current version,
// a hover with the detail), the Releases tab of the Releases page (a scheme's cards, take D; All's stage board, take E, on
// desktop and every member scheme's cards on a phone; the page itself, with the CI list and tabs, is ci.js's: #1423) and the
// chip beside a minion's PR info (take F).
// Bars follow the spec's rule: by stage, sized by usual time, the current one stopping at 90% (waitBar's cap) and
// amber past LATE, a wait hatched with its reason, and no estimate while anything ahead waits.
import { ago, api, fileUrl, h, heldWhilePressed, pacificClock, pacificClockBare, pacificDate, pacificIso, pacificStamp, pacificZone, schemeIcon, view } from './base.js';
import { iconSrc } from './schemes.js';
import { optimistic } from './ui/optimistic.js';
import { changeEta, COLUMNS, columnOf, pinElsewhere, previousCounts, reachedLine, releaseName, sentBack, segments, shortSpan, stageKey, stuckFor } from './releasemath.js';
import { claimsBlock, loadClaims, loadWatch, onHolderTicket, watchBlock } from './release-extras.js';
import { segTrack, TRACK } from './wait.js';
import { progressWhy } from './threadstate.js';
import { mountTips } from './ui/tip.js';
import { dragReorder, inOrder, moved } from './reorder.js';
import { loadingLine } from './ui/state.js';
import { waitsChip, waitsNext, yoursToGive } from './waits-on.js';
import { showFirst, toneChip } from './look.js';
import { QUICK_TIP, quickBlock, quickTag, quickTip } from './release-quick.js';
import { settingsRow } from './settings.js';
import { releaseTickets } from './schemecounts.js';
/** @import { Release, ReleaseChange, ReleaseNext, ReleaseProgress, SchemeReleases, TargetView, TestCopy, LineEntry, Placed, EarlyTest, Pin, LastTry } from './types/releases.js' */
/** @import { Ticket, View } from './types.js' */
/** @typedef {{ scope: string | number, hl: number | null, target: string | null, shown?: boolean }} PageWant */
/** @typedef {{ c?: ReleaseChange, e?: LineEntry, i: number, key: number, wait?: LineEntry | null, why?: string | null, placed?: Placed | null }} ChangeRow */

/** The screen on show: these run on a scheme's page, where `view` is set. */
const cur = () => /** @type {View} */ (view);

/** projectId → { projectId, targets: TargetView[], testCopies } for every scheme this person can see (src/releases.ts). @type {Map<number, SchemeReleases>} */
let schemes = new Map();
/** Schemes the person is a member of, hidden ones included: what All covers (Josh, 2026-11-13). @type {Set<number>} */
let member = new Set();
let loaded = false;
/** What the open page shows ('all' or a scheme's id) and the change it highlights. @type {PageWant | null} */
let page = null;
/** Where × goes back to: the hash the page was opened from. @type {string | null} */
let returnTo = null;

/** A change that shipped as a fix without a go (#1398): its one line, beside its title. */
/** @param {{ fix?: string }} c */
const fixTag = (c) => (c.fix ? h('span', { class: 'rel-fix muted' }, ` · ${c.fix}`) : '');

/** Fetch every scheme's releases (on the stream's hello, so after a reconnect too) and redraw what shows them. */
export async function loadReleases() {
  /** @type {{ schemes: SchemeReleases[] }[] | null} */
  const got = await Promise.all([api('api/releases'), api('api/releases?scope=member')]).catch(() => null);
  if (!got) return; // an older server, or a restart's gap: the next hello asks again
  schemes = new Map(got[0].schemes.map((s) => [s.projectId, s]));
  for (const s of schemes.values()) settleDeploys(s);
  member = new Set(got[1].schemes.map((s) => s.projectId));
  loaded = true;
  if (pageEl?.isConnected) refreshExtras();
  redraw();
  return rowsChanged();
}

/**
 * Claims for every scheme the page can show (a scheme with only a claim has no releases entry), and the watch, drawn
 * once they're all in. Only the Releases page shows them, so they're read when it opens and while it's open (#1528).
 */
function refreshExtras() {
  /** @type {Set<number>} */
  const ids = new Set([...schemes.keys(), ...(view?.projects ?? []).map((p) => p.id)]);
  Promise.all([...[...ids].map((id) => loadClaims(id)), loadWatch()]).then(redraw);
}

/** A `claims` event: that scheme's claims changed. Off the Releases page the next open reads them. */
/** @param {{ projectId: number }} msg */
export function onClaims(msg) {
  if (pageEl?.isConnected) loadClaims(msg.projectId, redraw);
}

/** A `ticket` event: a claim holder's stage may have moved (#1334). */
/** @param {Ticket} ticket */
export function onClaimHolder(ticket) {
  if (loaded && pageEl?.isConnected) onHolderTicket(ticket, redraw);
}

/** One scheme's part changed (the `releases` event); a scheme seen for the first time may be a member one, so ask again. True (or a promise of it) when a minion row's release changed. */
/** @param {{ projectId: number, releases: SchemeReleases }} msg */
export function onReleases(msg) {
  if (!loaded) return;
  const s = msg.releases;
  const had = schemes.has(msg.projectId);
  settleDeploys(s);
  if (pageEl?.isConnected && s.targets.some((t) => t.target.id === CITADEL_TARGET_ID)) loadWatch(redraw);
  if (s.targets.length || s.testCopies.length) schemes.set(msg.projectId, s);
  else schemes.delete(msg.projectId);
  if (!had && schemes.has(msg.projectId)) return loadReleases();
  redraw();
  return rowsChanged();
}

/** Others drawn from the releases (the Releases button's dot and the page's list), told on each redraw. */
/** @type {Set<() => void>} */
const redrawn = new Set();
/** @param {() => void} fn */
export const onReleasesRedraw = (fn) => redrawn.add(fn);

/**
 * The rail's release rows drawn again. Not while a pointer is pressed in the sidebar (#1548, as #1499 for minion rows): a
 * release update swapped the pressed row for a new one, the release landed on that, and the click reached neither (Cara,
 * 2026-11-21: "I have to click on this twice to load the releases page"); it runs once the click has gone through.
 */
function swapRailRows() {
  if (heldWhilePressed(swapRailRows)) return;
  for (const el of document.querySelectorAll('[data-rel-scheme]')) el.replaceWith(releaseRows(Number(/** @type {HTMLElement} */ (el).dataset.relScheme)));
}

function redraw() {
  // Not under a row being dragged in the land line: it would drop the row from the finger. Again once it's let go.
  if (pageEl?.querySelector('.rel-changes.reorder-active')) return void setTimeout(redraw, 250);
  swapRailRows();
  if (pageEl?.isConnected) fillPage();
  const slot = view?.branchEl?.querySelector('.rel-chip-slot');
  if (slot) {
    slot.replaceChildren(releaseChip(cur().ticket) ?? '');
    cur().branchEl.hidden = !cur().branchEl.querySelector(':scope > :not(.rel-chip-slot)') && !slot.firstChild;
  }
  for (const fn of redrawn) fn(); // after Releases' own, so a listener that throws can't keep the page from drawing
}

// ---------- words and numbers ----------

/** @param {number | string} id */
const schemeOf = (id) => view?.projects?.find((p) => p.id === id) ?? (view?.project?.id === id ? view.project : null);
/** @param {number | string} id */
const schemeName = (id) => schemeOf(id)?.name ?? `Scheme ${id}`;
/** The scheme's icon as the sidebar shows it, beside its targets' names (Cara, 2026-11-12: "maybe also the scheme icons?"). */
/** @param {number | string} id */
const iconOf = (id) => (schemeOf(id) ? schemeIcon(schemeOf(id)) : '');
/** Stages whose key reads wrong to a person: a contraption's wait for someone to start its deploy, and a PR's wait for its go (Cara, 2026-11-19, picked "Ship" on #1020's card). */
/** @type {Record<string, string>} */
const STAGE_NAMES = { call: 'Start', merge: 'Ship', land: 'Ship' };
/** A stage's name as the land track says it, else the stage itself, capitalised. */
/** @param {string} key */
const stageName = (key) => {
  if (STAGE_NAMES[key]) return STAGE_NAMES[key];
  const t = TRACK.find(([k]) => k === key);
  // A short key is an initialism ("ci" → "CI").
  return t ? (t[2] ?? t[1]) : key.length <= 3 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
};
/** @param {string} v */
const isSha = (v) => /^[0-9a-f]{7,40}$/.test(v);
/** @param {number | null} projectId @param {{ number?: number | null, ticketId: number | null | undefined }} c */
const minionHref = (projectId, c) => (c.number != null ? `#/p/${projectId}/t/${c.number}` : `#/t/${c.ticketId}`);
/** Where Releases opens from scheme `id` with no scope named (Josh, 2026-11-19): that scheme's own, and every scheme's only from Citadel (project 2). */

/** The page's address on `scope`, with change `hl` highlighted, or a release target's card scrolled to (#1647: `target` is a target's id, which has colons). */
/** @param {string | number} scope @param {number | null} [hl] @param {string | null} [target] */
const pageHref = (scope, hl, target = null) => `#/p/${view?.projectId ?? ''}/releases/${scope}${hl ? `/${hl}` : target ? `/target/${encodeURIComponent(target)}` : ''}`;
/** "50s", "3m", "1h 5m": an estimate's size, rounded. */
/** @param {{ started: number | null, live: number | null, stages?: Record<string, number> }} r */
const tookText = (r) => {
  if (!(r.started && r.live)) return null;
  const total = r.live - r.started,
    line = Number(r.stages?.line) * 1000;
  // Cara, 2026-11-20: "took 5m after 29m in line": the ship-line wait is pulled out of the release's own work (a wait under a minute stays in "took")
  return line >= 60000 && line < total ? `${shortSpan(total - line)} after ${shortSpan(line)} in line` : shortSpan(total);
};

/**
 * "~3m" that counts down on the ticker. Past the estimate it says what's happening rather than "due now", which read as a
 * deadline (Cara, 2026-11-14: "What does this due now thing mean?"): "running long · usually ~2m", the usual span being
 * from `since` (the current stage's start) to the estimate; `full` false leaves the usual time to the hover, for narrow
 rows under a stage line that says it. With no `since` (auto-deploy's timer) it's "any moment".
 */
/**
 * @param {number} eta
 * @param {{ suffix?: string, since?: number | null, full?: boolean }} [opts]
 */
function etaText(eta, { suffix = '', since = null, full = true } = {}) {
  return h('span', { class: 'rel-eta', 'data-eta': eta, 'data-suffix': suffix, 'data-since': since ?? '', 'data-full': full ? '1' : '', title: etaTitle(eta, since) }, etaWords(eta, suffix, since, full));
}
/** @param {number} eta @param {string} suffix @param {number | null} since @param {boolean} full */
const etaWords = (eta, suffix, since, full) => {
  if (eta > Date.now()) return `~${shortSpan(eta - Date.now())}${suffix}`;
  if (!since) return 'any moment';
  return full ? `running long · usually ~${shortSpan(eta - since)}` : 'running long';
};
/** The hover past the estimate: the usual time spelled out, and how long this stage has run. */
/** @param {number} eta @param {number | null} since */
const etaTitle = (eta, since) => (eta <= Date.now() && since ? `Taking longer than usual: this stage and the rest usually take ~${shortSpan(eta - since)}; this stage started ${shortSpan(Date.now() - since)} ago` : '');

/** The commit or version name behind it, shown small on its card for whoever wants it (no hover: Cara, 2026-11-12, "if you want more info, click"). */
/** @param {{ version: string }} r */
const releaseDetail = (r) => (r.version ? (isSha(r.version) ? `commit ${r.version.slice(0, 7)}` : `version ${r.version}`) : '');

/** A release by its number, linked to the release itself (the live site, its file) when it has one: a new tab, as it may leave Citadel. */
/**
 * @param {{ number: number | null, name?: string, link: string | null, outcome?: string }} r
 * @param {string} [cls]
 * @param {boolean} [short]
 */
function versionLink(r, cls = 'rel-ver', short = false) {
  // data-version: what the right-click menu's Copy version copies (#1663).
  return r.link ? h('a', { class: cls, href: r.link, target: '_blank', rel: 'noopener', 'data-version': releaseName(r), onclick: (/** @type {Event} */ e) => e.stopPropagation() }, releaseName(r, short)) : h('span', { class: cls, 'data-version': releaseName(r) }, releaseName(r, short));
}

// ---------- the Schemes list ----------

/** The whole release's estimate: "~3m", "waiting" while a stage waits, else the stage it's at. */
/** @type {ReturnType<typeof mountTips> | null} */
let relTips = null;
/** A row's estimate, whose tap or hover says why (#906): what it waits on, since when, against usual. The waits-on chip and its next step are the Releases page's, not the list's (#2345). */
/** @param {ReleaseNext} next */
function estimate(next) {
  relTips ??= mountTips(document.body, { selector: '.rel-row .rel-est[data-tip]', tapOpens: true });
  const tip = { tabindex: 0, 'data-tip': progressWhy(next, stageName(next.stage)) };
  if (next.waitingOn) return h('span', { class: 'rel-est waits', ...tip }, 'waiting');
  const el = h('span', { class: 'rel-est', ...tip }, next.eta ? etaText(next.eta, { since: next.since, full: false }) : stageName(next.stage));
  el.querySelector('.rel-eta')?.removeAttribute('title'); // the popover says it, on a phone too
  return el;
}

/** Remember where the page was opened from, for its ×. */
export function opening() {
  if (!/^#\/p\/\d+\/(releases|ci|status)(\/|$)/.test(location.hash)) returnTo = location.hash;
}

/**
 * A scheme's targets with something queued or on its way, one indented row each, under its row in the Schemes list;
 * an idle target shows none (Josh, 2026-11-13: "only show up if there is something in the release queue"). The empty
 * container stays, hidden by CSS, so redraw() finds it when a change enters the queue.
 */
/** @param {number} projectId */
export function releaseRows(projectId) {
  const s = schemes.get(projectId);
  return h(
    'div',
    { class: 'rel-rows', 'data-rel-scheme': projectId },
    (s?.targets ?? [])
      .filter((tv) => tv.next)
      .map((tv) => {
        const next = /** @type {ReleaseNext} */ (tv.next); // the filter above kept only these
        const href = pageHref(projectId, null, tv.target.id);
        return h(
          'div',
          {
            class: 'rel-row',
            // The whole row opens the scheme's page (Josh: "clicking any of the releases would take you to that schemes detail page"); its release link opens the release.
            onclick: (/** @type {Event} */ e) => {
              if (!(/** @type {HTMLElement} */ (e.target).closest('a')) && !e.defaultPrevented) {
                opening();
                location.hash = href;
              }
            }, // a tap on the estimate opens its why
          },
          h('a', { class: 'rel-name', href, onclick: opening }, tv.target.name),
          estimate(next),
          // The release being made (Cara, 2026-11-17): its number, linked to its preview or download when it has one, plain when not; never the current release.
          versionLink(next.number != null ? next : { ...next, link: null }, 'rel-ver', true),
          stageTrack(next.stages, next),
        );
      }),
  );
}

// ---------- tracks ----------

/** The stage track (takes D, E, F): wait.js segTrack, a segment per stage; `labels` names them under. */
/**
 * @param {{ name: string, usual: number | null }[]} stages
 * @param {{ stage: string, since: number, usual: number | null, waitingOn: string | null, done?: number, total?: number }} p
 * @param {{ mini?: boolean, labels?: boolean }} [opts]
 */
function stageTrack(stages, p, { mini = false, labels = false } = {}) {
  /** @type {{ name: string, usual: number | null }[]} */
  const list = segments(stages);
  const at = list.findIndex((s) => stageKey(s.name) === stageKey(p.stage));
  return segTrack(
    list.map((s, i) => ({
      size: s.usual,
      name: stageName(s.name),
      state: i < at ? 'done' : i === at ? 'now' : '',
      waits: !!p.waitingOn,
      clock: { stage: p.stage, since: p.since, usual: p.usual, done: p.done, total: p.total },
    })),
    { cls: `rel-track${mini ? ' mini' : ''}`, labels, label: `${stageName(p.stage)}, stage ${at + 1} of ${list.length}` },
  );
}

/**
 * Where a change or release is, in a few words: its short ones first (Josh, 2026-11-13: "the line should be apparent
 * from the list you are looking at"): "Line · 2nd", "Test · CI: the full suite" (#630's), then its wait, time left or text.
 */
/** @param {ReleaseProgress} p @param {number | null} eta @param {boolean} [full] */
const nowWords = (p, eta, full = false) => {
  const stuck = stuckFor(p);
  if (stuck) return `stuck ${shortSpan(stuck)}: ${p.waitingOn}`;
  return p.brief ?? p.waitingOn ?? (eta ? etaText(eta, { suffix: ' to live', since: p.since, full }) : p.text);
};

/** A row's "now" words with its ship train: the front says how many ride, a rider whose train it is in, a waiter which train it will be in. */
/** @param {ReleaseNext} next @param {ReleaseChange} c @param {HTMLElement | null} waits */
function trainNow(next, c, waits) {
  const t = c.train;
  if (!t) return waits ? [waits] : changeNow(next, c);
  const members = `Releasing now: ${t.members?.join(', ')}`;
  if (t.quick && t.role === 'waiting') return [h('b', { class: 'waits' }, 'waiting'), ' ', quickTag()];
  if (t.role === 'rider') return [h('b', { class: 'work' }, 'Riding'), ' ', h('span', { class: 'muted', title: members }, `in ${t.front}'s ${t.quick ? 'quick ' : ''}train`), ...(t.quick ? [' ', quickTag()] : [])];
  if (t.role === 'front') return [h('span', { title: members }, changeNow(next, c)), ...(t.quick ? [' ', quickTag()] : [])];
  return [h('b', { class: 'waits' }, t.label)];
}

/** A waiting ship's early test (#1905): "Testing early · 12/40 files", "Passed early", or why it was dropped. */
/** @param {{ early?: EarlyTest }} c */
function earlyNote(c) {
  const e = c.early;
  return e ? [' ', h('span', { class: `early muted early-${e.state}`, title: e.text }, e.brief)] : [];
}

/** A change's stage and its short words: "Deploy ~50s left", "Line 2nd". */
/** @param {ReleaseNext} next @param {ReleaseChange} c */
function changeNow(next, c) {
  const stage = h('b', { class: c.waitingOn ? 'waits' : 'work' }, c.label ?? stageName(c.stage));
  // Each change's wait as the same chip the release's lead shows (#2339); a stuck one keeps its "stuck" words.
  if (c.waitsOn && !stuckFor(c)) return [stage, ' ', waitsChip(c.waitsOn)];
  return [stage, ' ', h('span', { class: 'muted' }, nowWords(c, changeEta(next, c)))];
}

/** What a release waits on in CI (a runner, the run before it, its checks): src/release-readers.ts holdText and waits.ts words. */
const CI_WAIT = /\bCI\b|waiting for the run|checks? wait|for a runner/i;
/** A link to the scheme's CI page (#2330) beside a release's "now" words when it is waiting on CI: the runners, the queue and the held runs are there. @param {number} projectId @param {ReleaseProgress} p */
const ciLink = (projectId, p) => (CI_WAIT.test(`${p.waitingOn ?? ''} ${p.text ?? ''} ${p.label ?? ''}`) ? [' · ', h('a', { class: 'rel-ci-link', href: `#/p/${projectId}/ci`, title: 'What each CI runner is running and what waits for one' }, 'CI page')] : '');

/** A release card's "now" line: its stage, then the waits-on chip and its next step in the Schemes list's words (#2339), or its time left or text. @param {number} projectId @param {ReleaseNext} n */
function nowLine(projectId, n) {
  const stage = h('b', {}, n.label ?? stageName(n.stage));
  if (!n.waitsOn) return h('p', { class: 'rel-now' }, stage, ' · ', h('span', { class: n.waitingOn ? 'waits' : '' }, nowWords(n, n.eta, true)), ciLink(projectId, n));
  const you = yoursToGive(n.waitsOn, member.has(projectId));
  return h('div', { class: 'rel-now' }, h('p', {}, stage, ' ', waitsChip(n.waitsOn, { you })), waitsNext(n.waitsOn, { you }));
}

// ---------- the page ----------

/** @type {HTMLElement | null} */
let pageEl = null;

/** Open the Releases tab on `scope` ('all' or a scheme's id), with change `hl` (a ticket id) highlighted; redraws an open one. */
/** @param {string | number} scope @param {number | null} [hl] @param {string | null} [target] */
export function setReleasesPage(scope, hl = null, target = null) {
  if (page?.scope === scope && page?.hl === hl && page?.target === target) return;
  page = { scope, hl, target };
  if (pageEl?.isConnected) fillPage();
}

/** The Releases tab's body, kept by this module as releases arrive (the page around it is ci.js's). */
export function releasesPage() {
  if (loaded) refreshExtras();
  pageEl = h('div', { class: 'rel-body' });
  fillPage();
  return pageEl;
}

/** The page's ×: back where it was opened from. */
export function closeReleases() {
  location.hash = returnTo ?? `#/p/${cur().projectId}`;
  returnTo = null;
}

/** The schemes All covers, in the Schemes list's order, then any it doesn't list. */
export function allSchemes() {
  const order = (view?.projects ?? []).map((p) => p.id);
  /** @param {number} id */
  const rank = (id) => (order.includes(id) ? order.indexOf(id) : order.length + id);
  return [...schemes.keys()].filter((id) => member.has(id)).sort((a, b) => rank(a) - rank(b));
}

function fillPage() {
  const scope = page?.scope ?? 'all';
  /** @type {HTMLElement} */ (pageEl).replaceChildren(...(!loaded ? [loadingLine('Loading releases…')] : scope === 'all' ? allView(allSchemes()) : schemeCards(/** @type {number} */ (scope), true)));
  bringIntoView(page);
}

/**
 * Brings the highlighted change, or the release target's card a link named (#1647), into view once, so a later update doesn't pull
 * back someone who scrolled away. A page just built isn't in the document yet, and its opening scrolls to the top after it is, so
 * that one waits a frame; one that isn't there yet (the releases still loading) tries again when it draws.
 */
/** @param {PageWant | null} want @param {number} [frames] */
function bringIntoView(want, frames = 120) {
  if (!want || want.shown || (want.hl == null && want.target == null)) return;
  if (!pageEl?.isConnected) {
    if (frames > 0) requestAnimationFrame(() => page === want && bringIntoView(want, frames - 1));
    return;
  }
  const el = want.hl != null ? (pageEl.querySelector('.rel-change.hl') ?? pageEl.querySelector('.rel-card.hl')) : pageEl.querySelector(`[data-target="${CSS.escape(`${want.scope}/${want.target}`)}"]`);
  if (!el) return;
  want.shown = true;
  el.scrollIntoView({ block: want.hl != null ? 'nearest' : 'start' });
}

/** Whether the viewer is a member of scheme `id`: a go they can give themselves (yoursToGive). @param {number} id */
export const isMember = (id) => member.has(id);

/** When the newest release of `scope` (a scheme's id, or 'all' for every member scheme) went live, or null. @param {number | 'all'} scope */
function lastLive(scope) {
  const ids = scope === 'all' ? allSchemes() : [scope];
  // A target's current release can come without its live time; its kept releases carry theirs.
  const times = ids.flatMap((id) => (schemes.get(id)?.targets ?? []).flatMap((tv) => [tv.current?.live ?? 0, ...tv.recent.map((r) => r.live ?? 0)]));
  const t = Math.max(0, ...times);
  return t || null;
}

/** True once the first read is in, for a dot that would otherwise say "all clear" before it knows. */
export const releasesLoaded = () => loaded;

/** The server's own deploy: the post-deploy watch is this server's, so only Citadel's card shows it. */
const CITADEL_TARGET_ID = 'citadel-server';

/** A scheme's cards (take D): one per target, then its test copies of no target. */
/** @param {number} projectId @param {boolean} alone */
function schemeCards(projectId, alone) {
  const s = schemes.get(projectId);
  if (!s) return alone ? [claimsBlock(projectId, redraw), h('p', { class: 'muted rel-empty' }, `Nothing ships from ${schemeName(projectId)} yet: no release, preview or test copy.`)] : [claimsBlock(projectId, redraw)];
  return [
    claimsBlock(projectId, redraw),
    ...s.targets.map((tv) => targetCard(projectId, tv, alone)),
    // On its own page the scheme's name is in the heading; among every scheme's cards, it leads each card's title.
    s.testCopies.length
      ? h(
          'article',
          { class: 'rel-card rel-rows' },
          h('h3', { class: 'settings-section' }, iconOf(projectId), alone ? 'Test copies' : `${schemeName(projectId)} test copies`),
          h('div', { class: 'settings-rows' }, settingsRow({ key: `rel:${projectId}:copies`, part: 'releases-copies', icon: 'box', hue: 'teal', title: 'Test copies', summary: [toneChip('info', `${s.testCopies.length} up`), h('span', {}, 'of no release target')] }, copyList(s.testCopies))[0]),
        )
      : '',
    // Last, so every pipeline's card shows beside it (Cara, 2026-11-29: "put the post deploy watch at the bottom").
    s.targets.some((tv) => tv.target.id === CITADEL_TARGET_ID) ? watchBlock() : '',
  ];
}

/** Targets whose live pill is open here ("projectId/target"): it shows what that release carried. */
const liveOpen = new Set();
/** Targets whose Roll back was pressed once and now asks inline before it runs ("projectId/target"). */
const confirming = new Set();
/** Targets whose "Coming after" ships are shown ("projectId/target"). */
const afterOpen = new Set();

/**
 * A target's card (#2377, take A; Cara, 2026-11-29: "Next Release should be the main focus of the page ... that and what
 * was last live, but the current "Live now" is kinda dumb"): its name with what's live as a pill beside it (opening to what
 * that release carried) and a quiet Roll back, then the next release, always open, with its ships and the trains coming
 * after it, then the rest (release key, quick trains, previous releases, test copies) as rows that open with a summary.
 * Auto-deploy is set in the scheme's Minion rules (Cara: "Auto-Deploy should be a scheme setting, not on this page").
 */
/** @param {number} projectId @param {TargetView} tv @param {boolean} alone */
function targetCard(projectId, tv, alone) {
  const n = tv.next,
    hl = page?.hl;
  const key = `${projectId}/${tv.target.id}`;
  const lit = hl != null && !!n?.changes.some((c) => c.ticketId === hl);
  /** @param {{ part: string, icon: string, hue: string, title: string, summary: import('./base.js').Child }} o @param {...import('./base.js').Child} body */
  const row = (o, ...body) => settingsRow({ ...o, key: `rel:${key}:${o.part}`, part: `releases-${o.part}` }, ...body)[0];
  /** @param {string} tone @param {string} word @param {...(string | number | false | null | undefined)} words */
  const sum = (tone, word, ...words) => [toneChip(tone, word), h('span', {}, words.filter(Boolean).join(' · '))];
  // Rolled back only while the roll back's build is the one live: a desktop feed naming another build keeps the current release (2RE2).
  const pin = !!tv.rollback?.pin && !pinElsewhere(tv);
  const rb = rollbackBar(projectId, tv);

  const keyEl = keyBar(projectId, tv);
  const keyRow = keyEl ? row({ part: 'key', icon: 'key', hue: 'waiting', title: 'Release key', summary: sum('warn', 'No key yet', 'a member makes it here') }, keyEl) : '';

  const q = tv.quick;
  const quickRow = q
    ? row(
        {
          part: 'quick',
          icon: 'spark',
          hue: q.reds.length || q.pinning ? 'danger' : q.behind.length ? 'running' : q.on ? 'done' : 'muted',
          title: 'Quick trains',
          summary:
            q.reds.length || q.pinning
              ? sum('danger', 'Full tests red', q.pinning ? 'finding whose ship' : `${q.reds.length} to fix`)
              : q.behind.length
                ? sum('info', `${q.behind.length} live`, 'full tests running behind')
                : q.on
                  ? sum('ok', 'On', tv.next?.changes.some((c) => c.train?.quick) ? 'one in line' : 'none in line')
                  : sum('neutral', 'Off', 'until the one-week recount, on or after Dec 4'),
        },
        quickBlock(projectId, tv.quick, !!tv.next?.changes.some((c) => c.train?.quick)),
      )
    : '';

  const cnt = previousCounts(tv.recent);
  const failed = cnt.broke;
  const previousRow = tv.recent.length
    ? row(
        {
          part: 'previous',
          icon: 'doc',
          hue: failed ? 'waiting' : 'muted',
          title: 'Previous',
          summary: [
            releaseDots(tv.recent),
            h('span', {}, [`${cnt.releases} release${cnt.releases === 1 ? '' : 's'}`, cnt.sentBack && `${cnt.sentBack} ${cnt.sentBack === 1 ? 'try' : 'tries'} sent back (${cnt.minions} ${cnt.minions === 1 ? 'minion' : 'minions'})`, failed && `${failed} failed`].filter(Boolean).join(' · ')),
          ],
        },
        previousList(projectId, tv),
      )
    : '';

  const copiesRow = tv.testCopies.length ? row({ part: 'copies', icon: 'box', hue: 'teal', title: 'Test copies', summary: sum('info', `${tv.testCopies.length} up`, tv.testCopies.length === 1 ? 'one copy to try' : 'copies to try') }, copyList(tv.testCopies)) : '';
  const rest = [keyRow, quickRow, previousRow, copiesRow].filter(Boolean);

  return h(
    'article',
    { class: `rel-card rel-tcard${lit ? ' hl' : ''}`, 'data-target': key },
    h('header', { class: 'rel-tcard-head' }, h('h3', {}, iconOf(projectId), h('span', { class: 'rel-tcard-name' }, alone ? tv.target.name : `${schemeName(projectId)} ${tv.target.name}`)), livePill(tv, key, pin), rb.button),
    liveOpen.has(key) ? liveBody(projectId, tv) : '',
    rb.confirm,
    rb.line,
    nextBlock(projectId, tv, key),
    rest.length ? h('div', { class: 'settings-rows rel-tcard-rest' }, ...rest) : '',
  );
}

/** A release that didn't go live: a failed try, or one rolled back. @param {Release} r */
const failedTry = (r) => r.outcome !== 'live' && r.outcome !== 'signed';

/** The releases kept, oldest to newest, as a strip of marks: green live, a hollow grey tick a try sent back, red a release that went wrong. @param {Release[]} recent */
const releaseDots = (recent) =>
  h(
    'span',
    { class: 'rel-dots', 'aria-hidden': 'true' },
    [...recent]
      .reverse()
      .filter(reachedLine) // a smoke refusal never reached the line or CI: no tick
      .map((r) => h('i', { class: sentBack(r) ? 'sb' : failedTry(r) ? 'f' : '' })),
  );

/** What's live as a pill in the card's head (take A): its name, how long ago and how long it took; pressed, it opens to what it carried. Amber while rolled back. @param {TargetView} tv @param {string} key @param {boolean} pin */
function livePill(tv, key, pin) {
  const cur = tv.current;
  if (!cur) return h('span', { class: 'rel-live none' }, 'Nothing live yet');
  const took = tookText(cur);
  const open = liveOpen.has(key);
  const toggle = () => {
    if (open) liveOpen.delete(key);
    else liveOpen.add(key);
    redraw();
  };
  return h(
    'button',
    { type: 'button', class: `rel-live rel-current${pin ? ' pinned' : ''}`, 'aria-expanded': String(open), title: open ? 'Hide what it carried' : 'What this release carried', onclick: toggle },
    h('span', { class: 'rel-live-dot', 'aria-hidden': 'true' }),
    h('b', {}, pin ? 'Rolled back' : 'Live'),
    h('span', { 'data-version': releaseName(cur) }, cur.number != null ? releaseName(cur) : releaseDetail(cur) || 'release'),
    h('span', { class: 'muted' }, [cur.live && ago(cur.live), took && `took ${took}`].filter(Boolean).join(' · ')),
  );
}

/** The live pill opened: the release (a link while one exists), when it went live and the ships it carried. @param {number} projectId @param {TargetView} tv */
function liveBody(projectId, tv) {
  const cur = /** @type {Release} */ (tv.current);
  return h(
    'div',
    { class: 'rel-live-body' },
    h('p', { class: 'rel-current' }, versionLink(cur), cur.live ? ` · live ${pacificStamp(cur.live)}` : '', releaseDetail(cur) && cur.number != null ? h('span', { class: 'muted' }, ` · ${releaseDetail(cur)}`) : ''),
    cur.changes.length
      ? h(
          'ul',
          { class: 'rel-carried' },
          cur.changes.map((c) => h('li', {}, h('a', { href: minionHref(projectId, c) }, `#${c.number ?? c.ticketId}`), ' ', c.title, fixTag(c))),
        )
      : h('p', { class: 'muted' }, 'No minion change named in it.'),
  );
}

/**
 * The next release, always open (take A): its name and time left, the stage track, the now line, the ship's news, its
 * ships and, behind a toggle, the ships and trains coming after it (Cara: "There should be a way to see upcoming
 * releases/ship trains"), then Deploy while one waits.
 */
/** @param {number} projectId @param {TargetView} tv @param {string} key */
function nextBlock(projectId, tv, key) {
  const n = tv.next;
  const list = changeList(projectId, tv, key);
  const deploy = deployNote(projectId, tv);
  // No release under way: one built and waiting for Deploy (an APK's bumped version), or ships in line, is still what comes next.
  const idle = tv.deploy?.can ? 'A new version is ready' : tv.line.length ? `${tv.line.length} in line` : '';
  if (!n) return h('section', { class: `rel-next${idle ? '' : ' idle'}`, 'aria-label': 'Next release' }, h('div', { class: 'rel-next-top' }, h('span', { class: 'rel-kick' }, 'Next'), h('span', { class: idle ? 'rel-next-name' : 'muted' }, idle || 'Nothing on its way')), list, deploy);
  const name = n.number != null ? releaseName(n) : (n.name ?? 'Next release');
  const left = n.eta && !n.waitingOn ? (n.eta > Date.now() ? `~${shortSpan(n.eta - Date.now())} left` : 'any moment') : '';
  return h(
    'section',
    { class: 'rel-next', 'aria-label': 'Next release' },
    h(
      'div',
      { class: 'rel-next-top' },
      h('span', { class: 'rel-kick' }, 'Next'),
      n.link ? h('a', { class: 'rel-next-name', href: n.link, target: '_blank', rel: 'noopener' }, name, h('span', { class: 'muted' }, ' (try it)')) : h('b', { class: 'rel-next-name' }, name),
      left ? h('span', { class: 'rel-next-eta' }, left) : '',
    ),
    stageTrack(n.stages, n, { labels: true }),
    nowLine(projectId, n),
    newsList(n),
    list,
    deploy,
  );
}

/** What happened so far in the ship under way (#1368): its land.sh lines, oldest first, each #N a link to its minion. */
/** @param {ReleaseNext} n */
function newsList(n) {
  if (!n.news?.length) return '';
  /** @param {{ text: string, refs?: Record<string, number> }} x */
  const words = (x) => x.text.split(/(#\d+)/).map((t) => (x.refs?.[t] != null ? h('a', { href: `#/t/${x.refs[t]}` }, t) : t));
  return h(
    'ul',
    { class: 'rel-news' },
    n.news.map((x) => h('li', { class: x.tone }, words(x))),
  );
}

/** Releases whose ships are all shown in Previous, by "projectId/target/version". */
const shipsOpen = new Set();

/**
 * A target's earlier releases (Cara, 2026-11-12: "Previous releases could have links to old builds and how long the build
 * took to deploy"; 2026-11-29: "Previous releases list needs a LOT of readability work"): grouped by Pacific day, newest
 * first, each one a row of its name (linked while its file or site exists), the ships it carried (the first two, then
 * +N), its clock and how long it took. A try sent back is grey and says what failed and what happened since; one that took
 * over twice the usual is amber. The first six, then Show all.
 */
/** @param {number} projectId @param {TargetView} tv */
function previousList(projectId, tv) {
  if (!tv.recent.length) return '';
  /** @param {Release} r */
  const label = (r) => (r.number != null ? releaseName(r) : r.outcome === 'signed' ? 'Signed build' : sentBack(r) ? 'Sent back' : failedTry(r) ? 'Failed try' : 'Release');
  /** @param {Release} r */
  const tookMs = (r) => (r.started && r.live ? r.live - r.started - (Number(r.stages?.line) * 1000 >= 60000 ? Number(r.stages.line) * 1000 : 0) : null);
  const times = tv.recent
    .map(tookMs)
    .filter((x) => x != null && x > 0)
    .sort((a, b) => /** @type {number} */ (a) - /** @type {number} */ (b));
  const usual = times.length >= 3 ? /** @type {number} */ (times[Math.floor(times.length / 2)]) : null;
  const today = pacificIso(Date.now()),
    yesterday = pacificIso(Date.now() - 86_400_000);
  /** @param {number | null} at */
  const dayOf = (at) => (at == null ? 'Earlier' : pacificIso(at) === today ? 'Today' : pacificIso(at) === yesterday ? 'Yesterday' : pacificDate(at));
  /** @param {Release} r */
  const ships = (r) => {
    const k = `${projectId}/${tv.target.id}/${r.version}`;
    const all = shipsOpen.has(k) || r.changes.length <= 3;
    const shown = all ? r.changes : r.changes.slice(0, 2);
    const more = () => {
      shipsOpen.add(k);
      redraw();
    };
    return [...shown.map((c) => h('span', { class: 'rel-hist-ship' }, h('a', { href: minionHref(projectId, c) }, `#${c.number ?? c.ticketId}`), ' ', c.title, fixTag(c))), all ? '' : h('button', { type: 'button', class: 'rel-hist-more', onclick: more }, `+${r.changes.length - 2} more`)];
  };
  /** @param {Release} r */
  const rowOf = (r) => {
    const failed = failedTry(r),
      sb = sentBack(r);
    const ms = tookMs(r);
    const took = tookText(r) ?? (r.stages?.sign != null ? shortSpan(r.stages.sign * 1000) : null); // a signed APK never goes live: its signing is the whole run
    const slow = !failed && usual != null && ms != null && ms > 2 * usual && ms > 60_000;
    const at = r.live ?? r.started;
    return h(
      'li',
      { class: `rel-hist${failed && !sb ? ' fail' : ''}${sb ? ' sent-back' : ''}${slow ? ' slow' : ''}` },
      h('span', { class: 'rel-hist-name' }, failed && !sb ? h('span', { 'aria-hidden': 'true' }, '✕ ') : '', r.link ? h('a', { class: 'rel-ver', href: r.link, target: '_blank', rel: 'noopener' }, label(r)) : label(r)),
      h('span', { class: 'rel-hist-what' }, failed ? h('span', { class: 'rel-failed' }, r.failure ? failText(r.failure) : r.outcome) : '', ...(r.changes.length ? ships(r) : [h('span', { class: 'muted' }, releaseDetail(r) || 'no minion change named')]), r.failure ? failureLines(projectId, r) : ''),
      h('span', { class: 'rel-hist-at', title: at ? pacificStamp(at) : '' }, at ? pacificClockBare(at) : ''),
      h('span', { class: 'rel-hist-took', title: slow ? `Over twice the usual ${shortSpan(/** @type {number} */ (usual))}` : '' }, took ? `took ${took}` : ''),
    );
  };
  /** @type {HTMLElement[]} */
  const items = [];
  let day = '';
  for (const r of tv.recent) {
    const d = dayOf(r.live ?? r.started);
    const el = rowOf(r);
    // Each day's first row carries its heading, so Show all counts releases and a day never shows without its name.
    if (d !== day) el.dataset.day = d;
    day = d;
    items.push(el);
  }
  return h('div', { class: 'rel-prev' }, h('p', { class: 'rel-hist-zone muted' }, `Times ${pacificZone()}`), showFirst({ key: `rel-prev:${projectId}/${tv.target.id}`, items, n: 6, noun: 'releases', wrap: (xs) => h('ol', { class: 'rel-hist-list' }, ...xs) }));
}

/** A failed try's kind in a few words (#1375): "3 tests failed", "merge conflict in 2 files", "smoke check". */
/** @param {{ kind: string, names: string[], more: number }} f */
function failText(f) {
  const n = f.names.length + f.more,
    s = n === 1 ? '' : 's';
  if (f.kind === 'tests failed' && n) return `${n} test${s} failed`;
  if (f.kind === 'merge conflict' && n) return `merge conflict in ${n} file${s}`;
  return f.kind;
}

/** The failing tests or conflicted files (the first few, "+N more") and the CI run, or nothing when it has neither. */
/** @param {{ names: string[], more: number, ci: string | null }} f */
function failureNames(f) {
  const names = [f.names.join(', '), f.more ? `+${f.more} more` : ''].filter(Boolean).join(' ');
  const ci = f.ci ? h('a', { href: f.ci, target: '_blank', rel: 'noopener' }, 'CI run') : '';
  return names || ci ? [names, names && ci ? ' · ' : '', ci] : null;
}

/** Under a failed try's row: what failed, then what happened since (its minion fixing it, back in line, shipped). */
/** @param {number} projectId @param {Release} r */
function failureLines(projectId, r) {
  const f = /** @type {NonNullable<Release['failure']>} */ (r.failure),
    nx = f.next,
    c = r.changes[0];
  const who = c ? h('a', { href: minionHref(projectId, c) }, `#${c.number ?? c.ticketId}`) : 'its minion';
  const now =
    nx.kind === 'again'
      ? `tried again at ${pacificClock(nx.at)} and failed again (above)`
      : nx.kind === 'merged'
        ? `merged into ${nx.into} since`
        : nx.kind === 'shipped'
          ? `shipped since${nx.release ? ` in ${nx.release}` : ''}`
          : nx.kind === 'line'
            ? `handed off again: ${nx.holds ? 'shipping now' : nx.place ? `${nx.place} in line` : 'in line'}`
            : nx.kind === 'closed'
              ? [who, ' closed without shipping it again']
              : nx.kind === 'fixing'
                ? [who, ' is fixing it', nx.note ? `: ${nx.note}` : '']
                : nx.note
                  ? [who, `: ${nx.note}`]
                  : 'nothing yet';
  const names = failureNames(f);
  return [names ? h('span', { class: 'rel-prev-why muted' }, names) : '', h('span', { class: 'rel-prev-next' }, h('b', {}, 'Now: '), now)];
}

/** A ship back in line after a failed try: that try in one line (#1375), "last try: 3 tests failed, 7:18 PM PST · CI run". */
/** @param {{ lastTry?: LastTry } | null | undefined} x */
function lastTryLine(x) {
  const l = x?.lastTry;
  if (!l) return '';
  return h('span', { class: 'rel-last-try muted' }, `last try: ${failText(l)}, ${pacificClock(l.at)}`, l.ci ? [' · ', h('a', { href: l.ci, target: '_blank', rel: 'noopener' }, 'CI run')] : '');
}

// ---------- deploying (#629) ----------

/** Targets whose Deploy was pressed here and whose deploy the server hasn't shown yet: "projectId/target". */
const deploying = new Set();

/** A deploy pressed here shows as one until the server's own view stops offering it (it's running, or done). */
/** @param {SchemeReleases} s */
function settleDeploys(s) {
  for (const tv of s.targets) {
    if (!tv.deploy?.can) deploying.delete(`${s.projectId}/${tv.target.id}`);
    if (!tv.rollback?.can) {
      rollingBack.delete(`${s.projectId}/${tv.target.id}`);
      confirming.delete(`${s.projectId}/${tv.target.id}`);
    }
  }
}

/**
 * A deployable target's Deploy, under its next release (Cara, 2026-11-12: "Yes, on any target that can deploy"): shown
 * while a release waits to deploy, with whether auto-deploy takes it by itself and when. The switch itself is the
 * scheme's, in Minion rules (#2377: "Auto-Deploy should be a scheme setting, not on this page"). Pressing Deploy shows
 * "Deploying…" at once and sends behind it; a refusal puts the button back with a toast and Retry. Busy shows on this card alone.
 */
/** @param {number} projectId @param {TargetView} tv */
function deployNote(projectId, tv) {
  const d = tv.deploy;
  if (!d?.can) return '';
  const key = `${projectId}/${tv.target.id}`;
  if (deploying.has(key)) return h('div', { class: 'rel-deploy' }, h('span', { class: 'rel-deploying', role: 'status' }, h('span', { class: 'rel-spin', 'aria-hidden': 'true' }), 'Deploying…'));
  const press = () =>
    optimistic({
      key: `deploy:${key}`,
      apply: () => {
        deploying.add(key);
        redraw();
      },
      send: () => api('api/releases/deploy', { method: 'POST', body: { projectId, target: tv.target.id } }),
      undo: () => {
        deploying.delete(key);
        redraw();
      },
      label: `deploy ${schemeName(projectId)} ${tv.target.name}`,
    });
  return h(
    'div',
    { class: 'rel-deploy' },
    d.auto ? toneChip('info', 'Auto-deploy on') : toneChip('warn', 'Auto-deploy off'),
    h('span', { class: 'muted' }, d.due ? [d.more ? 'ships in line: deploys by itself, at the latest ' : 'deploys by itself ', etaText(d.due)] : d.auto ? 'deploys by itself once main moves' : 'waits for Deploy'),
    h('button', { type: 'button', class: 'secondary', onclick: press, title: 'Deploy the next release now' }, 'Deploy now'),
    h('a', { class: 'rel-set-link', href: `#/p/${projectId}/approvals`, title: "Auto-deploy is the scheme's setting: Orders › Minion rules › Shipping" }, 'Change in Minion rules'),
  );
}

/** Targets whose Roll back to last green was pressed here, until the server's view stops offering it: "projectId/target". */
const rollingBack = new Set();

/**
 * Roll back to last green (#1016, docs/adr/0010-roll-back-to-last-green.md): offered while what runs is newer than the
 * scheme's last green (Cara, 2026-11-18: "Last green only"). A quiet button beside what's live (take A, #2377) asks once
 * inline; going ahead shows "Rolling back…" at once and deploys last green behind it, and a refusal puts the button back
 * with a toast and Retry. Once there, the target stays pinned until main has a newer green commit ("Hold until the
 * fix"), and the line under the head says so; a roll back that didn't go live says why.
 */
/** @param {number} projectId @param {TargetView} tv @returns {{ button: import('./base.js').Child, confirm: import('./base.js').Child, line: import('./base.js').Child }} */
function rollbackBar(projectId, tv) {
  const rb = tv.rollback;
  if (!rb) return { button: '', confirm: '', line: '' };
  const key = `${projectId}/${tv.target.id}`;
  const to = rb.sha.slice(0, 7);
  const press = () =>
    optimistic({
      key: `rollback:${key}`,
      apply: () => {
        confirming.delete(key);
        rollingBack.add(key);
        redraw();
      },
      send: () => api('api/releases/rollback', { method: 'POST', body: { projectId, target: tv.target.id } }),
      undo: () => {
        rollingBack.delete(key);
        redraw();
      },
      label: `roll ${schemeName(projectId)} ${tv.target.name} back to last green`,
    });
  const busy = rb.running || (rollingBack.has(key) && rb.can);
  const pin = rb.pin;
  // A desktop app's feed names another build (2RE2): the roll back's is on its way, was refused, or a by-hand one went out over it.
  const held = /** @type {Pin} */ (pin); // pinElsewhere is false without a pin
  const elsewhere =
    pinElsewhere(tv) &&
    (tv.next?.stage === 'publish' && !tv.next.waitingOn
      ? h('span', { class: 'muted' }, `Rolling back to ${held.sha.slice(0, 7)} by ${held.by} ${ago(held.at)}: PCs get the current release until the desktop feed names its build.`)
      : h('span', { class: 'waits' }, `Set back to ${held.sha.slice(0, 7)} by ${held.by} ${ago(held.at)}, but the desktop feed names another build: PCs get the current release.`));
  const said = busy
    ? h('span', { class: 'rel-deploying', role: 'status' }, h('span', { class: 'rel-spin', 'aria-hidden': 'true' }), `Rolling back to ${to}…`)
    : elsewhere
      ? elsewhere
      : pin
        ? h(
            'span',
            {},
            `Rolled back to ${pin.sha.slice(0, 7)} from ${pin.from.slice(0, 7)} by ${pin.by} ${ago(pin.at)}: `,
            // Citadel's server has no Deploy: the fix's own land deploys it, and land.sh holds every other land until then.
            tv.deploy
              ? 'it stays there until main has a newer commit that passes the full suite. Deploy takes main live now.'
              : tv.target.kind === 'citadel-server'
                ? `changes wait to ship until a fix to ${pin.from.slice(0, 7)} goes live.`
                : `${pin.code ? `signed as build ${pin.code}, ` : ''}it stays there until main has a newer commit that passes the full suite.`,
          )
        : rb.failed
          ? h('span', { class: 'waits' }, `Roll back to ${rb.failed.sha.slice(0, 7)} didn't go live ${ago(rb.failed.at)}: ${rb.failed.why}`)
          : '';
  const asking = !busy && rb.can && confirming.has(key);
  /** @param {boolean} on */
  const ask = (on) => {
    if (on) confirming.add(key);
    else confirming.delete(key);
    redraw();
  };
  return {
    button: !busy && rb.can ? h('button', { type: 'button', class: 'rel-rb-open', 'aria-expanded': String(asking), title: rollbackTitle(tv.target.kind, to), onclick: () => ask(!asking) }, '↶ Roll back') : '',
    confirm: asking
      ? h(
          'div',
          { class: 'rel-rb-ask', role: 'group', 'aria-label': 'Roll back' },
          h('span', {}, `${rollbackTitle(tv.target.kind, to)}?`),
          h('span', { class: 'rel-rb-buttons' }, h('button', { type: 'button', onclick: press }, `Roll back to ${to}`), h('button', { type: 'button', class: 'secondary', onclick: () => ask(false) }, 'Cancel')),
        )
      : '',
    line: said ? h('div', { class: `rel-rb-line${pin && !busy ? ' pinned' : rb.failed && !busy && !pin ? ' failed' : ''}` }, said) : '',
  };
}

/** What the roll back button does on each kind of card (ADR 0012): an APK goes out as the next version, a CI package hands out an existing build. */
/** @param {string} kind @param {string} to */
function rollbackTitle(kind, to) {
  const hold = 'and hold it there until a newer one passes';
  if (kind === 'apk') return `Sign ${to}, the newest commit on main that passed the full suite, as the next Android build and publish it, so phones update to it, ${hold}`;
  if (kind === 'ci') return `Hand out the build made at or before ${to}, the newest commit on main that passed the full suite, in place of the newest, ${hold}`;
  return `Deploy ${to}, the newest commit on main that passed the full suite, ${hold}`;
}

/** Apps whose Make release key was pressed here, until the server's view stops offering it: "projectId/app". */
const makingKeys = new Set();

/**
 * A keyless Capacitor app's Make release key button (#837; Cara, 2026-11-17, "Both"): any member of its scheme makes the
 * key on the server, which never sends it or its password back. "Making the key…" shows at once; a refusal puts the
 * button back with a toast and Retry.
 */
/** @param {number} projectId @param {TargetView} tv */
function keyBar(projectId, tv) {
  const app = tv.releaseKey;
  if (!app) return '';
  const key = `${projectId}/${app}`;
  const press = () =>
    optimistic({
      key: `release-key:${key}`,
      apply: () => {
        makingKeys.add(key);
        redraw();
      },
      send: () => api('api/releases/release-key', { method: 'POST', body: { projectId, contraption: app } }),
      undo: () => {
        makingKeys.delete(key);
        redraw();
      },
      label: `make ${schemeName(projectId)} ${tv.target.name}'s release key`,
    }).then(
      () => makingKeys.delete(key),
      () => {},
    );
  return h(
    'div',
    { class: 'rel-deploy rel-key' },
    makingKeys.has(key) ? h('span', { class: 'rel-deploying', role: 'status' }, 'Making the key…') : h('button', { type: 'button', class: 'secondary', onclick: press, title: 'Make its Android signing key on the server. It is never replaced, and it goes off-box nightly.' }, 'Make release key'),
    h('span', { class: 'muted' }, "No release key yet, so its Android app isn't built."),
  );
}

/** A target's changes in the order its list shows them: the ones under way (-1), furthest along first, then the land line in its order. */
/**
 * @param {Pick<TargetView, 'next' | 'line'>} tv
 * @returns {ChangeRow[]}
 */
function changeRows(tv) {
  const changes = tv.next?.changes ?? [];
  /** @param {number | null | undefined} id */
  const at = (id) => tv.line.findIndex((e) => e.ticketId === id);
  // A rider goes right behind its front, whatever waiters sit between them in the line (the server's order for the release).
  const frontAt = at(changes.find((c) => c.train?.role === 'front')?.ticketId);
  // And the quick train waiting (#2245): its riders right behind its front, which holds the line's quick place.
  const qFront = changes.find((c) => c.train?.quick && c.train.role === 'waiting' && c.train.front === `#${c.number ?? c.ticketId}`);
  const qAt = at(qFront?.ticketId);
  /** @param {ReleaseChange} c @param {number} k */
  const place = (c, k) => (c.train?.role === 'rider' && frontAt >= 0 ? frontAt + (k + 1) / (changes.length + 1) : c !== qFront && c.train?.quick && c.train.role === 'waiting' && qAt >= 0 ? qAt + (k + 1) / (changes.length + 1) : at(c.ticketId));
  return [...changes.map((c, k) => ({ c, i: at(c.ticketId), key: place(c, k) })), ...tv.line.flatMap((e, i) => (e.ticketId != null && changes.some((c) => c.ticketId === e.ticketId) ? [] : [{ e, i, key: i }]))].sort((a, b) => a.key - b.key); // stable: the changes past the line (-1) keep their furthest-along-first order
}

/** Each minion's place in that order across the targets (the minions list's Deploying section sorts by it, #1003): ticketId → index. */
export function releaseOrder() {
  /** @type {Map<number, number>} */
  const order = new Map();
  for (const s of schemes.values())
    for (const tv of s.targets)
      for (const { c, e } of changeRows(tv)) {
        const id = (c ?? /** @type {LineEntry} */ (e)).ticketId;
        if (id != null && !order.has(id)) order.set(id, order.size);
      }
  return (/** @type {Ticket} */ t) => order.get(t.id);
}

/**
 * The line that folds the ships after the release under way (take A): how many, and the next train's size when one
 * waits, so the page says what's coming without its rows ("There should be a way to see upcoming releases/ship trains").
 */
/** @param {ChangeRow[]} rows @param {string} key @param {boolean} folded */
function afterToggle(rows, key, folded) {
  const ships = rows.filter((r) => r.c || r.e?.ticketId != null).length;
  const t = rows.find((r) => r.c?.train && r.c.train.role !== 'rider')?.c?.train;
  const train = t ? (t.quick ? ` · next: ⚡ quick train${(t.size ?? 1) > 1 ? ` of ${t.size}` : ''}` : (t.size ?? 1) > 1 ? ` · next: a train of ${t.size}` : '') : '';
  const flip = () => {
    if (folded) afterOpen.add(key);
    else afterOpen.delete(key);
    redraw();
  };
  return h('li', { class: 'rel-after-toggle' }, h('button', { type: 'button', 'aria-expanded': String(!folded), onclick: flip }, h('span', { class: 'rel-caret', 'aria-hidden': 'true' }, '›'), `Coming after: ${ships || rows.length} ship${(ships || rows.length) === 1 ? '' : 's'}${train}`));
}

/**
 * The changes on their way and the land line as one list (Josh, 2026-11-13: "this feels like we wrote the same UI twice?
 * can we consolidate into one list?"): those past the line first, then the line in its order, the lock's holder at its
 * head. A line entry that isn't one of the changes (a deploy run alone, another branch) gets a row of its own.
 * Each row is numbered from the front (Josh, 2026-11-13: "the far left could just number the line"), the front one
 * coloured, the rest shaded in turn; a place in the line then just says "waiting", and each change offers what it can
 * be tried on (tryIt).
 */
/** @param {number} projectId @param {TargetView} tv @param {string} [key] the card's "projectId/target": its ships coming after fold behind a toggle */
function changeList(projectId, tv, key) {
  const n = tv.next,
    hl = page?.hl;
  const line = lineInOrder(projectId, tv.line);
  const rows = changeRows({ ...tv, line })
    // a landing from a branch (or a scheme's land script) older than reordering can't move
    .map((r) => ({ ...r, wait: r.i >= 0 && line[r.i].movable ? line[r.i] : null, why: r.i >= 0 && !line[r.i].holds ? line[r.i].why : null, placed: r.i >= 0 && !line[r.i].holds ? line[r.i].placed : null }));
  if (!rows.length) return '';
  const waiting = () => h('b', { class: 'waits' }, 'waiting');
  // Only the changes in the release under way sit under its name; the ones past it say what they wait behind (no number).
  const firstLater = rows.findIndex((r) => r.c?.later);
  const inLine = ['line', 'land'].includes(/** @type {string} */ (rows[firstLater]?.c?.stage)) && !rows[firstLater]?.c?.train ? ': in line' : '';
  const next = rows[firstLater]?.c?.train;
  const after = firstLater > 0 ? `${next ? 'Releasing next, after' : 'After'} ${/** @type {ReleaseNext} */ (n).number != null ? releaseName(n).toLowerCase() : 'this release'}${inLine}` : '';
  const t0 = rows[0]?.c?.train;
  const now = t0?.role === 'front' ? (t0.quick ? `Releasing now: ⚡ quick train${(t0.size ?? 1) > 1 ? ` of ${t0.size}` : ''}` : `Releasing now: train of ${t0.size}`) : '';
  // The quick train waiting (#2245) heads its own rows, right after the train ahead.
  const firstQuick = rows.findIndex((r) => r.c?.train?.quick && r.c.train.role === 'waiting');
  const qSize = rows[firstQuick]?.c?.train?.size ?? 1;
  const quickHead = firstQuick > 0 ? h('li', { class: 'rel-after rel-qhead' }, quickTip(QUICK_TIP, `⚡ Quick train next · ${qSize} ship${qSize === 1 ? '' : 's'}`), h('span', { class: 'muted' }, ' · right after the train ahead, on a quick check')) : null;
  const afterQuick = firstQuick > 0 ? rows.findIndex((r, i) => i > firstQuick && !(r.c?.train?.quick && r.c.train.role === 'waiting')) : -1;
  const waiters = rows.filter((r) => r.wait);
  // What comes after the release under way folds behind one line (#2377, take A: "the rest of the stuff taking up a lot
  // less space until expanded"), opened by a press or by a link to one of its changes. Nothing under way: the line is the list.
  const fold = key ? rows.findIndex((r) => !r.c || r.c.later) : -1;
  const folded = fold > 0 && !afterOpen.has(key ?? '') && !rows.slice(fold).some((r) => r.c && r.c.ticketId === hl);
  const comingAfter = fold > 0 ? afterToggle(rows.slice(fold), /** @type {string} */ (key), folded) : null;
  /** @param {HTMLElement} li @param {number} i */
  const later = (li, i) => (fold > 0 && i >= fold && li.classList.add('rel-later'), li);
  const list = h(
    'ol',
    { class: `rel-changes${folded ? ' folded' : ''}` },
    rows.flatMap((r, i) => [
      ...(i === 0 && now ? [h('li', { class: 'rel-after muted' }, now)] : []),
      ...(i === fold && comingAfter ? [comingAfter] : []),
      ...(i === firstLater && after && i !== firstQuick ? [later(h('li', { class: 'rel-after muted' }, after), i)] : []),
      ...(i === firstQuick && quickHead ? [later(quickHead, i)] : []),
      ...(i === afterQuick ? [later(h('li', { class: 'rel-after muted' }, 'After them: the next full train'), i)] : []),
      later(row(r, i), i),
    ]),
  );
  // The landings waiting in line move (#1002): dragged, or sent to the front of the waiters with Land next. The holder
  // and the changes past the line stay put.
  if (waiters.length > 1) {
    dragReorder(list, {
      items: () => [...list.querySelectorAll(':scope > li[data-seq]')],
      onDrop: (/** @type {number} */ from, /** @type {number} */ to) => {
        const seqs = [...list.querySelectorAll(':scope > li[data-seq]')].map((li) => Number(/** @type {HTMLElement} */ (li).dataset.seq));
        reorderLine(projectId, line, moved(seqs, from, to), seqs[from]);
      },
    });
  }
  return list;
  /** A waiter that can't move says why in its row (#1007), when there is a line to move in. */
  /** @param {string | null | undefined} why */
  function stuck(why) {
    return why && line.filter((x) => !x.holds).length > 1 ? h('span', { class: 'stuck muted' }, why) : '';
  }
  /**
   * @param {ChangeRow} r
   * @param {number} i
   */
  function row({ c, e, wait, why, placed }, i) {
    const cls = `rel-change${i === 0 ? ' front' : ''}${c?.train?.quick ? ' quick' : ''}${c && c.ticketId === hl ? ' hl' : ''}${wait && waiters.length > 1 ? ' movable' : ''}`;
    const pos = h('span', { class: 'rel-pos' }, String(i + 1));
    const seq = wait ? { 'data-seq': wait.seq } : {};
    if (c) {
      return h(
        'li',
        { class: cls, ...seq },
        pos,
        h(
          'div',
          { class: 'body' },
          h('span', { class: 'what' }, h('a', { href: minionHref(projectId, c) }, `#${c.number ?? c.ticketId}`), ' ', c.title, fixTag(c)),
          // The one the release's top readout is about shows its stage only: the track, counts and time live up there (#1613).
          h(
            'span',
            { class: 'where' },
            ...(i === 0 && (!c.train || c.train.role === 'front')
              ? [h('b', { class: c.waitingOn ? 'waits' : 'work' }, c.label ?? stageName(c.stage)), ...(c.train?.quick ? [' ', quickTag()] : [])]
              : [stageTrack(/** @type {ReleaseNext} */ (n).stages, c, { mini: true }), ...trainNow(/** @type {ReleaseNext} */ (n), c, i > 0 && (c.stage === 'line' || (c.stage === 'land' && c.waitingOn)) ? waiting() : null)]),
          ),
          ...(i > 0 && c.train?.role === 'waiting' && c.early ? [h('span', { class: 'early-line' }, ...earlyNote(c).slice(1))] : []),
          lastTryLine(c),
          landNext(wait),
          stuck(why),
          placedNote(placed),
          tryIt(projectId, tv, c),
        ),
      );
    }
    const entry = /** @type {LineEntry} */ (e);
    return h(
      'li',
      { class: cls, ...seq },
      pos,
      h(
        'div',
        { class: 'body' },
        h('span', { class: 'what' }, entry.ticketId != null ? h('a', { href: `#/t/${entry.ticketId}` }, entry.name) : entry.name),
        h(
          'span',
          { class: 'where' },
          n ? stageTrack(n.stages, { stage: entry.stage, since: entry.since, usual: null, waitingOn: entry.holds ? null : entry.place }, { mini: true }) : '',
          entry.holds ? [h('b', { class: 'work' }, entry.label ?? stageName(entry.stage)), ' ', h('span', { class: 'muted' }, 'holds the lock')] : i > 0 ? waiting() : [h('b', { class: 'waits' }, 'Line'), ' ', h('span', { class: 'muted' }, entry.place)],
        ),
        frozenLine(entry),
        lastTryLine(entry),
        landNext(wait),
        stuck(why),
        placedNote(placed),
      ),
    );
  }
  /** A frozen ship or check (#1881): it isn't waiting, its cgroup is frozen; since when Citadel saw it, and the command that thaws it. */
  /** @param {LineEntry} e */
  function frozenLine(e) {
    if (!e.frozen) return '';
    const at = pacificStamp(e.frozen.since);
    return h('span', { class: 'frozen stuck', title: 'The time is when Citadel first saw it frozen; nothing records who froze it.' }, h('b', { class: 'waits' }, `Frozen since ${at}`), ' · to thaw it, run on perigee: ', h('code', { class: 'thaw-cmd' }, e.frozen.thaw));
  }
  /** Who placed a waiter (#1358): a person's drag pins it; a Taskmaster's move says why it went there. */
  /** @param {Placed | null | undefined} p */
  function placedNote(p) {
    if (!p) return '';
    const at = new Date(p.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return h('span', { class: 'placed muted', title: p.taskmaster ? `Moved by ${p.by}` : `${p.by} placed it, so a Taskmaster won't move it or pass it` }, p.taskmaster ? `${p.by}: ${p.reason ?? 'moved it'}` : `Placed by ${p.by}, ${at}: stays put until it ships`);
  }
  /** Land next: the waiter goes to the front of the waiting landings (for a phone or a keyboard, where dragging is clumsy). */
  /** @param {LineEntry | null | undefined} wait */
  function landNext(wait) {
    if (!wait || wait === line.find((e) => !e.holds)) return '';
    const seqs = waiters.map((r) => /** @type {LineEntry} */ (r.wait).seq);
    return h('button', { type: 'button', class: 'secondary land-next', title: 'Move it to the front of the changes waiting to ship: it ships once the one shipping now is done', onclick: () => reorderLine(projectId, line, [wait.seq, ...seqs.filter((s) => s !== wait.seq)], wait.seq) }, 'Ship next');
  }
}

/** projectId → the waiting landings' line tickets in the order last set here, shown until the server's line says it (#1002). */
/** @type {Map<number, number[]>} */
const lineOrders = new Map();
let lineDrops = 0;

/** The line with its waiters in the order set here, if that's still on its way; the holder stays in front. */
/**
 * @param {number} projectId
 * @param {LineEntry[]} line
 * @returns {LineEntry[]}
 */
function lineInOrder(projectId, line) {
  const order = lineOrders.get(projectId);
  if (!order) return line;
  const waiting = line.filter((e) => !e.holds);
  // Once the server's line has the waiters in this order (or none of them wait any more), it speaks for itself.
  const keys = order.filter((s) => waiting.some((e) => e.seq === s));
  if (keys.every((s, i) => waiting[i]?.seq === s)) {
    lineOrders.delete(projectId);
    return line;
  }
  return [...line.filter((e) => e.holds), ...inOrder(waiting, (/** @type {LineEntry} */ e) => e.seq, keys)];
}

/**
 * Set the waiting landings' order (#1002): the rows move at once, and the server's land line (tools/deploy-queue.sh's
 * queue/.order) follows; a refusal puts the rows back with a toast and Retry. `moved` is the row dragged or sent next.
 */
/** @param {number} projectId @param {LineEntry[]} line @param {number[]} seqs @param {number} movedSeq */
function reorderLine(projectId, line, seqs, movedSeq) {
  const drop = ++lineDrops;
  const name = line.find((e) => e.seq === movedSeq)?.name ?? 'the change';
  /** @type {number[] | undefined} */
  let before;
  optimistic({
    sets: `land-order:${projectId}`,
    apply: () => {
      before = lineOrders.get(projectId);
      lineOrders.set(projectId, seqs);
      redraw();
    },
    send: () => api('api/releases/land-order', { method: 'POST', body: { projectId, order: seqs, moved: movedSeq } }),
    undo: () => {
      if (before) lineOrders.set(projectId, before);
      else lineOrders.delete(projectId);
      redraw();
    },
    label: `move ${name} in the ship line`,
  }).then(
    () =>
      setTimeout(() => {
        // The server's releases event has come by now: from here its line speaks, a move someone else made since included.
        if (drop !== lineDrops) return;
        lineOrders.delete(projectId);
        redraw();
      }, 3000),
    () => {},
  );
}

/** Citadel changes whose preview was requested here and isn't in the server's test copies yet: their ticket ids. */
const requested = new Set();

/**
 * What a change can be tried on before it's live (Josh, 2026-11-13: "a link to the file for and build/preview that might
 * exist"): its preview or a build its minion left in its files, linked to itself. A Citadel change without one offers
 * Request preview: it shows "Starting preview…" at once, POSTs start_preview's route behind it, and turns into the
 * link once the server lists the preview. Other kinds have nothing per change to start yet (#638's notes).
 */
/** @param {number} projectId @param {TargetView} tv @param {ReleaseChange} c */
function tryIt(projectId, tv, c) {
  const copies = [...tv.testCopies, ...(schemes.get(projectId)?.testCopies ?? [])].filter((x) => x.ticketId === c.ticketId);
  const preview = copies.find((x) => x.kind === 'preview');
  if (preview) {
    requested.delete(c.ticketId);
    return h('span', { class: 'try' }, h('a', { href: `../${preview.path}`, target: '_blank', rel: 'noopener' }, 'Try the preview'), h('span', { class: 'muted' }, preview.running ? ' · stops after an hour unused' : ' · stopped, starts when opened'));
  }
  const file = copies.find((x) => x.kind === 'download');
  if (file) return h('span', { class: 'try' }, h('a', { href: `${fileUrl(file.ticketId, file.file)}&download`, download: '' }, `Download ${file.name}`));
  if (!c.canPreview) return '';
  if (requested.has(c.ticketId)) return h('span', { class: 'try muted', role: 'status' }, 'Starting preview…');
  const ask = () =>
    optimistic({
      key: `preview:${c.ticketId}`,
      apply: () => {
        requested.add(c.ticketId);
        redraw();
      },
      // The POST alone decides success. The server lists the preview once it's up: ask again rather than wait for the next
      // poll's event, then let the row draw from the list (the link, or the button if it somehow isn't there).
      send: async () => {
        await api(`api/tickets/${c.ticketId}/preview`, { method: 'POST' });
        void loadReleases().finally(() => {
          requested.delete(c.ticketId);
          redraw();
        });
      },
      undo: () => {
        requested.delete(c.ticketId);
        redraw();
      },
      label: `start #${c.number ?? c.ticketId}'s preview`,
    });
  return h('span', { class: 'try' }, h('button', { type: 'button', class: 'secondary', onclick: ask }, 'Request preview'));
}

/** Each kind of test copy: where it opens, what it's called and the line beside it. Previews open in a new tab (a stopped one starts again when opened); a download saves. */
/** @param {TestCopy} c */
function copyLink(c) {
  const state = c.running ? (c.commit ? `running ${c.commit.slice(0, 7)}` : 'running') : 'stopped';
  const made = [c.commit?.slice(0, 7), c.at ? ago(c.at) : ''].filter(Boolean).join(' · ');
  const tab = { target: '_blank', rel: 'noopener' };
  switch (c.kind) {
    // Its name carries its commit; the line says whose it is.
    case 'download':
      return [h('a', { href: `${fileUrl(c.ticketId, c.file)}&download`, download: '' }, c.name), [h('a', { href: minionHref(null, { ticketId: c.ticketId }) }, `#${c.number}`), ` · ${ago(c.at)}`]];
    // The host people reached Citadel on, which reaches the site too (both on the tailnet).
    case 'site':
      return [h('a', { href: `${location.protocol}//${location.hostname}:${c.port}/`, ...tab }, `${c.name} (port ${c.port})`), c.running ? 'up' : 'down'];
    // Linked only to its file on perigee (#673): until it is mirrored, just its name.
    case 'debug-apk':
      return [c.link ? h('a', { href: c.link, ...tab }, `Debug APK, ${c.name}`) : h('span', {}, `Debug APK, ${c.name}`), made];
    case 'build-preview':
      return [h('a', { href: `../${c.path}`, ...tab }, `${c.name} standing preview`), state];
    default:
      return [h('a', { href: `../${c.path}`, ...tab }, `Preview of ${c.name}`), state];
  }
}

/** @param {TestCopy[]} copies */
function copyList(copies) {
  return h(
    'ul',
    { class: 'rel-list' },
    copies.map((c) => {
      const [link, line] = copyLink(c);
      return h('li', {}, link, h('span', { class: 'muted' }, ...[line].flat()));
    }),
  );
}

// ---------- All (take E) ----------

/** @param {number[]} ids */
function allView(ids) {
  if (!ids.length) return [h('p', { class: 'muted rel-empty' }, "Nothing ships yet from the schemes you're a member of.")];
  const rows = ids.flatMap((id) => /** @type {SchemeReleases} */ (schemes.get(id)).targets.map((tv) => ({ id, tv })));
  /** @param {number} id @param {ReleaseNext} next @param {ReleaseChange} c */
  const card = (id, next, c) =>
    h('a', { class: `rel-card-sm${c.ticketId === page?.hl ? ' hl' : ''}`, href: minionHref(id, c) }, h('span', { class: 'what' }, h('span', { class: 'num' }, `#${c.number ?? c.ticketId}`), ' ', c.title), stageTrack(next.stages, c, { mini: true }), h('span', { class: 'where' }, ...changeNow(next, c)));
  // The newest live release: its number (linked to the release itself), its age and the minions it carried.
  /** @param {number} id @param {Release} r */
  const lastCard = (id, r) =>
    h(
      'div',
      { class: 'rel-card-sm live' },
      h('span', { class: 'what' }, versionLink(r), r.live ? h('span', { class: 'where' }, ` · live ${ago(r.live)}`) : ''),
      r.changes.length
        ? h(
            'ul',
            { class: 'rel-carried' },
            r.changes.map((c) => h('li', {}, h('a', { class: 'num', href: minionHref(id, c) }, `#${c.number ?? c.ticketId}`), ' ', c.title, fixTag(c))),
          )
        : '',
    );
  const grid = h(
    'div',
    { class: 'rel-grid', role: 'table', 'aria-label': 'Releases of every scheme' },
    h(
      'div',
      { class: 'rel-grid-row head', role: 'row' },
      ['Target', ...COLUMNS].map((c) => h('span', { role: 'columnheader' }, c)),
    ),
    rows.map(({ id, tv }) => {
      /** @type {HTMLElement[][]} */
      const cells = COLUMNS.map(() => []);
      for (const c of tv.next?.changes ?? []) cells[columnOf(/** @type {ReleaseNext} */ (tv.next).stages, c)].push(card(id, /** @type {ReleaseNext} */ (tv.next), c));
      if (tv.current) cells[3].push(lastCard(id, tv.current));
      return tint(
        h(
          'div',
          { class: 'rel-grid-row', role: 'row', 'data-scheme': id },
          h(
            'div',
            {
              class: 'rel-target',
              role: 'rowheader',
              onclick: (/** @type {Event} */ e) => {
                if (!(/** @type {HTMLElement} */ (e.target).closest('a'))) {
                  opening();
                  location.hash = pageHref(id, null, tv.target.id);
                }
              },
            },
            h('a', { href: pageHref(id, null, tv.target.id), onclick: opening }, iconOf(id), h('b', {}, `${schemeName(id)} ${tv.target.name}`)),
          ),
          cells.map((list) => h('div', { class: 'cell', role: 'cell' }, list)),
        ),
        id,
      );
    }),
  );
  const copies = ids.flatMap((id) => {
    const s = /** @type {SchemeReleases} */ (schemes.get(id));
    return [...s.targets.flatMap((tv) => tv.testCopies), ...s.testCopies].map((c) => ({ id, c }));
  });
  const going = rows.reduce((k, { tv }) => k + (tv.next?.changes.length ?? 0), 0);
  const newest = lastLive('all');
  const newestOf = newest ? rows.find(({ tv }) => tv.current?.live === newest) : null;
  return [
    // Desktop: the board, then every test copy, each a row that opens (#2353). A phone: every member scheme's cards (Josh: "The all grid view doesnt really work on mobile").
    h(
      'div',
      { class: 'rel-all-wide' },
      h('h3', { class: 'settings-section' }, 'The rest of Releases'),
      h(
        'div',
        { class: 'settings-rows' },
        settingsRow(
          {
            key: 'rel:all:board',
            part: 'releases-board',
            icon: 'rows',
            hue: going ? 'running' : 'done',
            title: "Every scheme's line",
            summary: [
              toneChip(going ? 'info' : 'ok', going ? `${going} on ${going === 1 ? 'its' : 'their'} way` : 'Nothing on its way'),
              h('span', {}, [`${rows.length} release target${rows.length === 1 ? '' : 's'}`, newestOf ? `${schemeName(newestOf.id)} ${newestOf.tv.target.name} live ${ago(/** @type {number} */ (newest))}` : ''].filter(Boolean).join(' · ')),
            ],
          },
          grid,
        )[0],
        copies.length
          ? settingsRow(
              { key: 'rel:all:copies', part: 'releases-copies', icon: 'box', hue: 'teal', title: 'Test copies', summary: [toneChip('info', `${copies.length} up`), h('span', {}, "every scheme's copies to try")] },
              h(
                'ul',
                { class: 'rel-list' },
                copies.map(({ id, c }) => h('li', {}, /** @type {Node} */ (copyList([c]).firstChild).firstChild, h('span', { class: 'muted' }, schemeName(id)))),
              ),
            )[0]
          : '',
      ),
    ),
    h(
      'div',
      { class: 'rel-all-narrow' },
      ids.flatMap((id) => schemeCards(id, false)),
    ),
  ];
}

/** Each icon's colour for its scheme's All grid row, keyed by icon URL (it carries the icon's version, so a new icon is read again):
 *  its coloured pixels, averaged; grey for an icon without colour; null while reading or unreadable. */
/** @type {Map<string, string | null>} */
const tints = new Map();

/** Give `row` its scheme's tint (Cara, 2026-11-12: "Tint per scheme"), reading each icon once. */
/** @param {HTMLElement} row @param {number} id */
function tint(row, id) {
  const src = schemeOf(id) && iconSrc(/** @type {import('./types.js').Scheme} */ (schemeOf(id)));
  if (!src) return row;
  if (tints.get(src)) row.style.setProperty('--tint', /** @type {string} */ (tints.get(src)));
  if (tints.has(src)) return row;
  tints.set(src, null);
  const img = new Image();
  img.onerror = () => tints.delete(src); // a failed load is tried again on the next render
  img.onload = () => {
    try {
      const g = /** @type {CanvasRenderingContext2D} */ (Object.assign(document.createElement('canvas'), { width: 24, height: 24 }).getContext('2d'));
      g.drawImage(img, 0, 0, 24, 24);
      const px = g.getImageData(0, 0, 24, 24).data;
      const sum = [0, 0, 0];
      let n = 0;
      for (let i = 0; i < px.length; i += 4) {
        // Only opaque, coloured pixels: an icon's white or black outline would grey it out.
        if (px[i + 3] < 128 || Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) < 40) continue;
        for (let k = 0; k < 3; k++) sum[k] += px[i + k];
        n++;
      }
      tints.set(src, n ? `rgb(${sum.map((v) => Math.round(v / n)).join(' ')})` : 'var(--muted)');
      for (const el of document.querySelectorAll(`.rel-grid-row[data-scheme="${CSS.escape(String(id))}"]`)) /** @type {HTMLElement} */ (el).style.setProperty('--tint', /** @type {string} */ (tints.get(src)));
    } catch {
      /* an icon the canvas can't read leaves its row plain */
    }
  };
  img.src = src;
  return row;
}

// ---------- the chip beside the PR info (take F) ----------

/** The chip for minion `t`: its change's mini track, stage and wait or time left, opening its scheme's page at it; or "merged into Build N". */
/** @param {Ticket | null | undefined} t */
export function releaseChip(t) {
  if (!t || !loaded) return null;
  for (const tv of schemes.get(t.project_id)?.targets ?? []) {
    const c = tv.next?.changes.find((x) => x.ticketId === t.id);
    if (c) {
      const next = /** @type {ReleaseNext} */ (tv.next); // c came out of it
      // A change past the build under way isn't in it, so it carries no number (#764).
      const n = c.later ? null : next.number;
      // Only the number opens the release itself (its test copy); the rest of the chip opens the scheme's page at this change.
      return h(
        'span',
        { class: 'rel-chip' },
        n != null ? versionLink(next, 'rel-ver', true) : '',
        h(
          'a',
          {
            class: 'rel-chip-open',
            href: pageHref(t.project_id, t.id),
            onclick: (/** @type {Event} */ e) => {
              e.stopPropagation();
              opening();
            },
            'aria-label': `${tv.target.name}${n != null ? ` ${releaseName(next)}` : ''}: ${c.waitingOn ?? c.text}. Open its release`,
          },
          stageTrack(next.stages, c, { mini: true }),
          ...(c.later && (c.stage === 'line' || c.stage === 'land') ? [h('b', { class: 'waits' }, c.train?.label ?? 'in line'), ...(c.train ? earlyNote(c) : [' ', h('span', { class: 'muted' }, c.brief ?? 'next release')])] : changeNow(next, c)),
          h('span', { 'aria-hidden': 'true' }, '›'),
        ),
      );
    }
  }
  if (t.ship?.stage === 'build' && t.build) {
    return h(
      'a',
      {
        class: 'rel-chip',
        href: pageHref(t.project_id),
        onclick: (/** @type {Event} */ e) => {
          e.stopPropagation();
          opening();
        },
      },
      h('span', { class: 'muted' }, `merged into Plot ${t.build}`),
      h('span', { 'aria-hidden': 'true' }, '›'),
    );
  }
  return null;
}

// ---------- minion rows ----------

/** The release minion `t`'s change is on its way in (#764): its name ("Build 997", "Next build"), target and stage; null when none. */
/** @param {Ticket | null | undefined} t */
export function pendingRelease(t) {
  if (!t || !loaded) return null;
  for (const tv of schemes.get(t.project_id)?.targets ?? []) {
    const c = tv.next?.changes.find((x) => x.ticketId === t.id);
    if (!c || c.idle) continue;
    const nx = /** @type {ReleaseNext} */ (tv.next); // c came out of it
    // A change past the build under way (`later`) goes out in the one after, which has no number yet.
    const tpl = tv.target.numbering?.name;
    const next = tpl ? `Next ${tpl.replace(/\{n\}/g, '').replace(/\s+/g, ' ').trim().toLowerCase()}` : 'Next release';
    // Still in the line past the one under way: many releases may stand between, so no release is named (the row's subtitle says the place).
    const inLine = c.later && (c.stage === 'line' || (c.stage === 'land' && c.waitingOn));
    return { name: inLine ? (c.train?.label ?? 'In line') : c.later ? next : nx.number != null ? releaseName(nx) : (nx.name ?? next), target: tv.target.name, targetId: tv.target.id, stage: stageName(c.stage), text: c.waitingOn ?? c.text, since: c.since, stuck: stuckFor(c) > 0 };
  }
  return null;
}

/** The minions whose change is on its way in scheme `projectId`'s releases, as pendingRelease finds them (none before the first read): the pill's green count (#2553). @param {number} projectId */ export const releaseIds = (projectId) => (loaded ? releaseTickets(schemes.get(projectId)) : new Set());
/** Each minion's pending release as rows show it, so a releases event redraws the list only when one changed. */
let rowsKey = '';
function rowsChanged() {
  const key = JSON.stringify([...schemes.values()].flatMap((s) => s.targets.flatMap((tv) => (tv.next?.changes ?? []).map((c) => [c.ticketId, tv.next?.number, tv.next?.name, c.later, !!c.idle, c.stage, c.waitingOn ?? c.text, stuckFor(c) > 0]))));
  const changed = key !== rowsKey;
  rowsKey = key;
  return changed;
}

// ---------- live ----------

if (typeof document !== 'undefined') {
  setInterval(() => {
    for (const node of document.querySelectorAll('.rel-eta[data-eta]')) {
      const el = /** @type {HTMLElement} */ (node);
      const [eta, since] = [Number(el.dataset.eta), Number(el.dataset.since) || null];
      el.textContent = etaWords(eta, /** @type {string} */ (el.dataset.suffix), since, !!el.dataset.full);
      el.title = etaTitle(eta, since);
    }
  }, 1000);
}
