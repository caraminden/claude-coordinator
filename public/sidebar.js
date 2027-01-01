// The scheme switcher and the minions list: search and rows.
import { weekShare } from './cost.js';
import { gloss } from './help-words.js';
import { account, ago, openView, todayPacific, api, costText, dismissedWhen, h, noAutofill, isCoordinator, heldWhilePressed, phase, isSeen, jumpHref, listGroupsOf, markedUnread, me, setView, statusLabel, taskmasterLabel, TYPES, threadFullName, threadHref, view } from './base.js';
/** @import { CardLink, SchemeListed, Ticket, View } from './types.js' */
/** @import { ListedTicket as Row, MemoryHit, RowState, WaitRow } from './types/list.js' */
/** @import { Tips } from './ui/tip.js' */
import { app, crumbs, openHash, reloadNow, stopChat, stoppingIds, usage } from './core.js';
import { propFilter, renderPropFilter } from './properties.js';
import { matchesPicks, picksText } from './propfilter.js';
import { schedulePaintRefs } from './refstate.js';
/** @import { Picks } from './propfilter.js' */
import { cabalSplit, threadMatches, threadSections } from './threadgroups.js';
import { plotHue } from './plot-colour.js';
import { cabalCard, openCabals, plainTitle } from './cabal-card.js';
import { withoutCount } from './progress.js';
import { steady } from './steady.js';
import { startScheme } from './schemes.js';
import { othersIn, presenceChip } from './presence.js';
import { refreshWelcome, welcomePanel } from './welcome.js';
import { byUrgency, cardChip, cardsYours, rowBar, rowState, rowUnread, rowWhy, SHIP, spokenCell, workingBy } from './threadstate.js';
import { progressTrack, waitBar, waitClock, waitLine, waitWords } from './wait.js';
import { renderInbox, useReleases } from './inbox.js';
import { CLOSED_PAGE, closedCount, closedState, fetchClosedIds, loadMoreClosed, loadedClosed, reached, searchClosed } from './closedlist.js';
import { pendingRelease, releaseIds, releaseOrder } from './releases.js';
import { replaceHash } from './navstack.js';
import { openDialog } from './ui/dialog.js';
import { mountTips } from './ui/tip.js';
import { optimistic } from './ui/optimistic.js';
import { chainsHref } from './chains.js';
import { urgentMark } from './worker-line.js';
import { waitsChip } from './waits-on.js';

// ---------- projects ----------

export const LAST_SCHEME = 'cc-scheme'; // the scheme this browser last had open

/** Your schemes the shelf lists: not hidden, and yours (#674). Home (#1140) shows for two or more. @param {SchemeListed[] | null | undefined} projects */
export const shelfSchemes = (projects) => (projects ?? []).filter((p) => !p.hidden && p.member !== false);

/** The app's front door: Home when you're in two or more schemes (#1140; Josh, 2026-11-19: "Always opens to Home"), else the last scheme (or Citadel, or the first); with none, offer to make one. @param {boolean} [behind] a newer front end waits (unsent work holds it back), and this one doesn't know the address: it says so and offers the reload (#3071) */
export async function openStartScheme(behind = false) {
  if (behind && location.hash.length > 2) {
    setView(null);
    return app.replaceChildren(h('div', { class: 'cui-notice route-error', role: 'alert', 'data-tone': 'info' }, h('p', {}, 'This page is new since you opened Citadel. Reload to open it.'), h('p', {}, h('button', { type: 'button', onclick: reloadNow }, 'Reload'), ' ', h('a', { href: '#/' }, 'Home'))));
  }
  const projects = /** @type {SchemeListed[]} */ (await api('api/projects'));
  if (shelfSchemes(projects).length > 1) return replaceHash('#/home');
  let last = NaN;
  try {
    last = Number(localStorage.getItem(LAST_SCHEME));
  } catch {}
  // A hidden scheme, or one you aren't a member of (#674), only opens by itself when it was the last one open, or there's no other.
  const shown = projects.filter((p) => (!p.hidden && p.member !== false) || p.id === last);
  const id = startScheme(shown.length ? shown : projects, last);
  if (id != null) return replaceHash(`#/p/${id}`); // replace: Back shouldn't bounce through here
  setView(/** @type {View} */ ({ kind: 'projects' })); // no scheme open: only the kind is read
  crumbs.replaceChildren('New scheme');
  // In no scheme yet (#1151): the welcome says how to get into one, over the form to make one.
  const welcome = welcomePanel(null, []);
  if (welcome) refreshWelcome();
  app.replaceChildren(...(welcome ? [welcome] : []), h('div', { class: 'card new-scheme' }, h('h2', {}, 'New scheme'), newSchemeForm()));
}

/** The scheme Home (#1140) loads under it, for the chats it opens: the one on screen, else the last one open, else the start scheme. */
export async function homeScheme() {
  const projects = view?.projects?.length ? view.projects : /** @type {SchemeListed[]} */ (await api('api/projects'));
  const shown = shelfSchemes(projects);
  if (view?.kind === 'project' && shown.some((p) => p.id === openView().projectId)) return openView().projectId;
  let last = NaN;
  try {
    last = Number(localStorage.getItem(LAST_SCHEME));
  } catch {}
  return startScheme(shown.length ? shown : projects, last);
}

/** Where a new scheme's code comes from. */
const SOURCES = [
  // Anyone's own, once they've linked GitHub (#195); an admin's goes under the Citadel-wide owner.
  { value: 'new', label: 'New repo (private, on GitHub too)', linked: true },
  { value: 'url', label: 'Clone from a URL', field: 'repoUrl', placeholder: 'https://github.com/caraminden/gamedevtest.git' },
  { value: 'folder', label: 'Clone a folder on perigee', field: 'folder', placeholder: '~/projects/…', admin: true },
  { value: 'none', label: 'No code (docs, research, art)' },
];

/** Picked at first, as the mockup has. */
const DEFAULT_SOURCE = 'new';

/** Name, code source and what it's about for a new scheme; on success it opens the scheme. */
function newSchemeForm() {
  const admin = !!account?.admin;
  const sources = SOURCES.filter((s) => !s.admin || admin).map((s) =>
    h(
      'label',
      { class: 'source' },
      h('input', { type: 'radio', name: 'source', value: s.value, checked: s.value === (admin ? DEFAULT_SOURCE : 'none'), disabled: !!s.linked && !admin }),
      h('span', {}, s.label),
      s.field ? h('input', { name: s.field, 'data-draft': true, placeholder: s.placeholder }) : '',
      s.linked && !admin ? h('span', { class: 'source-note muted', hidden: true }) : '',
    ),
  );
  const form = /** @type {NewSchemeForm} */ (
    h(
      'form',
      {},
      h('label', {}, 'Name', h('input', { name: 'name', required: true, maxlength: 80, 'data-draft': true })),
      h('fieldset', { class: 'sources' }, h('legend', {}, 'Code'), ...sources),
      h('label', {}, "What's it about? (the Taskmaster starts from this)", h('textarea', { name: 'about', rows: 3, maxlength: 4000, 'data-draft': true, placeholder: 'What it is, who it is for, the first milestone' })),
      h('p', { class: 'error', hidden: true }),
      h('div', { class: 'row create-buttons' }, h('button', { type: 'submit', value: 'setup' }, 'Create and set up'), h('button', { type: 'submit', value: 'only', class: 'secondary' }, 'Create only')),
    )
  );
  // Only the picked source's field shows.
  const showField = () => {
    for (const l of form.querySelectorAll('label.source')) {
      const field = /** @type {HTMLInputElement | null} */ (l.querySelector('input:not([type=radio])'));
      if (field) field.hidden = !(/** @type {HTMLInputElement} */ (l.querySelector('input[type=radio]')).checked);
    }
  };
  let touched = false;
  form.addEventListener('change', () => {
    touched = true;
    showField();
  });
  showField();
  if (!admin)
    linkedRepo(form, () => {
      if (!touched) {
        form.source.value = DEFAULT_SOURCE;
        showField();
      }
    });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = /** @type {HTMLButtonElement} */ (e.submitter ?? form.querySelector('button[type=submit]'));
    const label = btn.textContent;
    const err = /** @type {HTMLElement} */ (form.querySelector('.error'));
    const source = form.source.value;
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (form.querySelectorAll('button[type=submit]'))) b.disabled = true;
    btn.textContent = source === 'url' || source === 'folder' ? 'Cloning…' : 'Creating…';
    try {
      // Only the picked source's own field: a non-admin's form has no folder field at all.
      const field = SOURCES.find((s) => s.value === source)?.field;
      const p = await api('api/projects', {
        method: 'POST',
        body: {
          name: /** @type {HTMLInputElement} */ (form.elements.namedItem('name')).value, // form.name is the same field, but typed as the form's own name
          source,
          ...(field && { [field]: /** @type {HTMLInputElement} */ (form.elements.namedItem(field)).value }),
          about: form.about.value,
          setup: btn.value === 'setup',
        },
      });
      form.closest('dialog')?.close();
      location.hash = `#/p/${p.id}`;
    } catch (ex) {
      err.textContent = /** @type {Error} */ (ex).message;
      err.hidden = false;
      for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (form.querySelectorAll('button[type=submit]'))) b.disabled = false;
      btn.textContent = label;
    }
  });
  return form;
}

/**
 * A non-admin's "New repo" goes on their own GitHub, so it waits on their link (#195): enabled and
 * named for their account once linked, otherwise a pointer to where they link it.
 */
/** @param {HTMLFormElement} form @param {() => unknown} onLinked */
async function linkedRepo(form, onLinked) {
  const radio = /** @type {HTMLInputElement} */ (form.querySelector('input[name=source][value=new]'));
  const label = /** @type {HTMLLabelElement} */ (radio.closest('label'));
  const note = /** @type {HTMLElement} */ (label.querySelector('.source-note'));
  const gh = await api('api/me/github').catch(() => null);
  const login = gh?.configured && gh.link && !gh.link.failed ? gh.link.login : null;
  if (login) {
    radio.disabled = false;
    /** @type {HTMLElement} */ (label.querySelector('span')).textContent = `New repo (private, on your GitHub, @${login})`;
    return onLinked();
  }
  const scheme = view?.projectId ?? view?.projects?.[0]?.id;
  note.replaceChildren(gh?.link?.failed ? 'Link GitHub again in ' : 'Link GitHub in ', scheme != null ? h('a', { href: `#/p/${scheme}/account`, onclick: () => form.closest('dialog')?.close() }, 'Settings → Your account') : 'Settings → Your account', ' to make one on your own account.');
  note.hidden = false;
}

/** The new-scheme form in a modal: a centred box on desktop, a sheet along the bottom on phones. */
export function openNewScheme() {
  openDialog({ title: 'New scheme', className: 'new-scheme', body: newSchemeForm() });
}

/** A promoted group's heading: its value's label in the registry, or the value capitalised ("area: balance" → "Balance"). */
/** @param {string} group */
function groupHeading(group) {
  const [key, value] = group.split(/:(.*)/).map((x) => x.trim());
  const label = propFilter.projectId === openView().projectId && /** @type {{ key: string, values?: { value: string, label?: string }[] }[] | null} */ (propFilter.keys)?.find((k) => k.key === key)?.values?.find((v) => v.value === value)?.label;
  return label || value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * A build's heading; one with a branch (src/builds.ts) also says how many feeders are merged in and open,
 * and how far it is behind main, and in this server's own scheme links the branch's preview (src/previews.ts).
 */
/** @param {{ build?: number, current?: boolean }} s */
function buildHeading(s) {
  const b = openView().builds?.find((x) => x.build === s.build);
  return [
    'Plot ',
    s.build,
    s.current ? h('span', { class: 'muted' }, ' current') : '',
    b ? h('span', { class: 'build-counts muted' }, `${b.merged} merged in · ${b.open} open · ${b.behind} behind main`, openView().buildPreviews ? [' · ', h('a', { href: `../preview/build/${b.build}/`, target: '_blank', rel: 'noopener', title: `build/${b.build}'s tip on a copy of the data` }, 'Preview')] : '') : '',
  ];
}

/**
 * A cabal's section, headed by what it is for, as a plain build group heads its build (Cara, 2026-11-26: "the category
 * should be "Build 10" not "cabals""): a goal cabal by its name. `current` is whether its build is the lowest open one.
 * @param {ReturnType<typeof cabalSplit>['cards'][number]} card @param {boolean} current
 */
function cabalSection({ cabal, rows, mine }, current) {
  const view = openView();
  const section = h(
    'section',
    { class: 'thread-group g-cabal' },
    // "Plot 11: One runner pool" (Cara, 2026-11-28); a Plot with no number is its title. The title shortens, "current" never does.
    h('h3', {}, h('span', { class: 'cabal-h', title: cabal.title }, cabal.build != null ? `${cabal.name}: ${plainTitle(cabal.title)}` : plainTitle(cabal.title)), current ? h('span', { class: 'muted' }, ' current') : ''),
    cabalCard(cabal, {
      rows: rows.sort((a, b) => Number(b.id === cabal.lead) - Number(a.id === cabal.lead) || byUrgency(a, b, usage)),
      mine,
      tickets: view.tickets,
      build: view.builds?.find((b) => b.build === cabal.build),
      preview: !!view.buildPreviews,
      row: (t) => threadRow(t),
      badge: (cards, theirs) => cardBadge(cards, null, theirs),
      redraw: renderSidebar,
    }),
  );
  // Through the CSSOM: the page's CSP blocks a style attribute (it failed the boot check once a Plot was open, #2424).
  section.style.setProperty('--plot-h', String(plotHue(cabal.build)));
  return section;
}

/** The resting sections' headings (threadgroups.js threadSections). */
const REST = { deploying: 'Deploying', waiting: 'Waiting', parked: 'Sealed' };

useReleases(releaseIds); // the pill's green count reads the releases through inbox.js (#2553)

let sidebarFrame = 0;
/**
 * renderSidebar at most once a frame (#1532): a live message asks for it, a burst of them draws once, and a hidden tab
 * draws nothing until it is shown (a hidden page runs no frames, so the one request waits). Callers that read the list
 * right after a redraw (revealActiveRow) keep the synchronous renderSidebar.
 */
export function scheduleSidebar() {
  if (sidebarFrame) return;
  const run = () => {
    sidebarFrame = 0;
    if (view?.kind === 'project') renderSidebar();
  };
  sidebarFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);
}

/** This scheme's property filter. @returns {Picks} */
const picksNow = () => (propFilter.projectId === openView().projectId ? propFilter.picks : new Map());

export function renderSidebar() {
  schedulePaintRefs(); // the list may hold minions the chat's "#N"s were waiting for, such as a page of dismissed ones
  const el = document.getElementById('threads');
  if (!el || heldWhilePressed(renderSidebar)) return;
  steady(el, () => drawSidebar(el));
}

/** @param {HTMLElement} el */
function drawSidebar(el) {
  // Each minion's change on its way in a release (#764): its row says which, and a dismissed one stays under Deploying till it's live.
  // One dismissed before this page loaded isn't in the list until the Dismissed list opens: read it in (#2553).
  void fetchClosedIds(releaseIds(openView().projectId)).then((added) => added && scheduleSidebar());
  /** @type {(Ticket & { release?: ReturnType<typeof pendingRelease> })[]} */
  const all = [...openView().tickets.values()].map((t) => {
    const release = pendingRelease(t);
    return release ? { ...t, release } : t;
  });
  document.getElementById('coordinator-row')?.replaceChildren(threadRow(openView().coordinator, `#/p/${openView().projectId}`));
  renderPropFilter();
  // The property filter narrows open and dismissed minions alike; the Taskmaster always shows.
  const picks = picksNow();
  const tickets = picks.size ? all.filter((t) => matchesPicks(t, picks)) : all;
  // Its count depends on which minions you've seen, which changes with the rows.
  renderInbox();
  if (threadSearch.q)
    return renderThreadResults(
      el,
      tickets.sort((a, b) => b.updated_at - a.updated_at),
    );
  const open = tickets.filter((t) => t.status !== 'closed' || t.release);
  const closed = tickets.filter((t) => t.status === 'closed' && !t.release).sort((a, b) => b.updated_at - a.updated_at);
  // A cabal is one card holding its minions (#2092).
  const { cards, rest } = cabalSplit(open, openView().cabals ?? [], all);
  const carded = cards.flatMap((c) => c.cabal.build ?? []);
  const grouped = threadSections(rest, Object.keys(TYPES), listGroupsOf(openView().project), releaseOrder(), carded);
  const sections = grouped.map((s) =>
    h(
      'section',
      { class: `thread-group g-${s.build ? 'build' : s.group ? 'promoted' : s.key}` },
      h('h3', {}, s.build ? buildHeading(s) : s.key === 'parked' ? gloss('parked', REST.parked) : s.key in REST ? REST[/** @type {keyof typeof REST} */ (s.key)] : s.group ? groupHeading(s.group) : TYPES[/** @type {keyof typeof TYPES} */ (s.type)].section),
      s.rows.sort((a, b) => byUrgency(a, b, usage)).map((t) => threadRow(t)),
    ),
  );
  // The cabals sit where the current build does: under Deploying, over everything else.
  const lowest = Math.min(...carded, ...grouped.flatMap((g) => g.build ?? []));
  if (cards.length) sections.splice(grouped[0]?.key === 'deploying' ? 1 : 0, 0, ...cards.map((c) => cabalSection(c, c.cabal.build === lowest)));
  // Your pins (#179) on top, oldest pin first: a second copy of each row, which keeps its place below. A dismissed minion's pin waits, hidden, until it is reopened.
  const byId = new Map(open.filter((t) => t.status !== 'closed').map((t) => [t.id, t]));
  const pinned = /** @type {Row[]} */ ((openView().pins ?? []).map((id) => byId.get(id)).filter(Boolean));
  const pinnedGroup = pinned.length
    ? h(
        'section',
        { class: 'thread-group g-pinned' },
        h('h3', {}, 'Pinned'),
        pinned.map((t) => threadRow(t)),
      )
    : '';
  const head = [pinnedGroup, ...sections];
  const tail = [!all.length ? h('p', { class: 'empty-state' }, 'No minions yet. Ask the Taskmaster to start one.') : !tickets.length ? h('p', { class: 'muted small' }, 'No minions match the filter.') : ''];
  if (!closed.length && !closedCount()) {
    closedRows.clear();
    return finish(el, head, tail);
  }
  // Closed threads stay out of the way but can still be opened and reopened.
  // Their rows are built only while the list is open, and a row is reused until its minion or what it shows changes (#1077, #1080):
  // a big scheme has a thousand, and every minion update redraws.
  closedGroup ??= dismissedGroup();
  closedGroup.open = openView().showClosed;
  // A page at a time is read as the list scrolls, the first as soon as it is open: a filter put on or taken off starts at the newest.
  const s = closedState(openView().tickets, picks);
  if (openView().showClosed && !s.cursor && s.more && !s.failed && !s.busy) loadMoreClosed(openView().tickets, picks).then(() => renderSidebar());
  closedSummary(!picks.size ? closedCount() : !s.more ? closed.length : s.cursor ? Math.max(s.total, closed.length) : closedCount());
  fillClosed(reached(closed, s, openView().id), picks);
  // The list stays in the page while the rest is swapped, so a redraw doesn't restyle its rows.
  if (closedGroup.parentNode !== el) el.replaceChildren(...head, closedGroup, ...tail);
  else {
    for (const c of [...el.childNodes]) if (c !== closedGroup) c.remove();
    closedGroup.before(...head.filter(Boolean));
    closedGroup.after(...tail.filter(Boolean));
  }
  if (whyTips?.open) whyTips.refresh();
}

/** @param {HTMLElement} el @param {(Node | string)[]} head @param {(Node | string)[]} tail */
function finish(el, head, tail) {
  el.replaceChildren(...head, ...tail);
  // An open chip popover follows its chip into the new rows (tip.js); its words follow the minion's news.
  if (whyTips?.open) whyTips.refresh();
}

// Set by dismissedGroup() before anything reads them: renderSidebar makes the group first.
/** @type {HTMLDetailsElement} */
let closedGroup;
/** @type {HTMLElement[]} */
let closedList = [];
const closedRows = new Map();
// The rows' stamps change words with the Pacific day, and their cost shares with the plan's usage (replaced, never changed in place) and the weekly limit (cost.js).
/** @type {typeof usage} */
let closedUsage = null,
  closedDay = '',
  /** @type {string | null} */
  closedShare = null;

// The Dismissed list shows a page of rows at a time (CLOSED_PAGE) and reads another from the server when its foot scrolls into view:
// a scheme can have thousands, and their rows are most of the page's elements.
let closedShown = CLOSED_PAGE,
  /** @type {View['tickets'] | null} */
  closedFor = null,
  /** @type {Picks} the property filter its rows are through */
  closedPicks = new Map(),
  closedPicksKey = '',
  closedHave = 0, // the rows in hand it could show
  /** @type {HTMLElement} */
  closedFoot,
  /** @type {IntersectionObserver} */
  closedWatch;

function dismissedGroup() {
  const g = h('details', { class: 'thread-group g-closed' }, h('summary', {}, 'Dismissed', h('span', { class: 'count' })));
  closedFoot = h('div', { class: 'closed-foot muted small' });
  g.append(closedFoot);
  g.addEventListener('toggle', () => {
    openView().showClosed = g.open;
    if (g.open) {
      renderSidebar();
      growClosed(); // the newest page at once
    }
  });
  // Observed again after each redraw (observe() always reports once), so a foot still in view asks for the next page.
  closedWatch = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) growClosed();
    },
    { rootMargin: '300px' },
  );
  return g;
}

/** @param {number} n */
function closedSummary(n) {
  const count = /** @type {HTMLElement} */ (closedGroup.querySelector('summary .count'));
  if (count.textContent !== String(n)) count.textContent = String(n);
}

/** The foot asked for more: build another page of rows, reading it from the server first when the page has none left in hand. */
async function growClosed() {
  const list = openView().tickets,
    picks = closedPicks,
    s = closedState(list, picks);
  if (!openView().showClosed || list !== closedFor) return;
  if (closedShown < closedHave) closedShown += CLOSED_PAGE;
  else if (s.more && !s.failed) {
    if (!(await loadMoreClosed(list, picks)) || openView().tickets !== list || picks !== closedPicks) return renderClosedFoot();
    closedShown += CLOSED_PAGE;
  } else return;
  renderSidebar();
}

/** The foot's words: nothing while more is coming, how to retry after a failed read. */
function renderClosedFoot() {
  const s = closedState(openView().tickets, closedPicks);
  const failed = s.failed && s.more;
  if (!failed) return closedFoot.replaceChildren();
  closedFoot.replaceChildren(
    'Couldn’t load more dismissed minions. ',
    h(
      'button',
      {
        type: 'button',
        class: 'secondary small',
        onclick: () => {
          s.failed = false;
          growClosed();
        },
      },
      'Try again',
    ),
  );
}

/** What a dismissed row shows besides its minion: when any of it changes the row is built again. */
/** @param {Ticket} t */
function closedKey(t) {
  const note = openView().personNotes?.[t.id];
  return `${openView().id === t.id}|${isSeen(t)}|${markedUnread(t.id)}|${ago(t.updated_at)}|${note ? `${note.text}${note.by}` : ''}|${othersIn(t).join()}|${me}`;
}

/** Fills the Dismissed list with its rows (none while it is shut), building only the rows that are new or changed. */
/** @param {Ticket[]} closed @param {Picks} picks */
function fillClosed(closed, picks) {
  const rows = [];
  const picksKey = picksText(picks);
  closedHave = closed.length;
  if (openView().tickets !== closedFor || picksKey !== closedPicksKey) {
    closedPicks = new Map([...picks].map(([key, set]) => [key, new Set(set)]));
    closedPicksKey = picksKey;
    closedFor = openView().tickets;
    closedShown = CLOSED_PAGE;
  }
  if (openView().showClosed) {
    // The minion you're on keeps its row built, however far down it sits.
    const at = closed.findIndex((t) => t.id === openView().id);
    if (at >= closedShown) closedShown = at + 1;
    closed = closed.slice(0, closedShown);
    const day = todayPacific();
    const share = weekShare(1);
    if (closedUsage !== usage || closedDay !== day || closedShare !== share) closedRows.clear();
    closedShare = share;
    closedDay = day;
    closedUsage = usage;
    const live = new Set();
    for (const t of closed) {
      live.add(t.id);
      const key = closedKey(t),
        hit = closedRows.get(t.id);
      if (hit && hit.t === t && hit.key === key) rows.push(hit.row);
      else {
        const row = threadRow(t);
        closedRows.set(t.id, { t, key, row });
        rows.push(row);
      }
    }
    for (const id of closedRows.keys()) if (!live.has(id)) closedRows.delete(id);
  } else closedRows.clear();
  // In place: a row already where it belongs isn't touched.
  renderClosedFoot();
  closedWatch.disconnect();
  if (openView().showClosed) closedWatch.observe(closedFoot);
  if (rows.length === closedList.length && rows.every((r, i) => r === closedList[i]) && closedGroup.childElementCount === rows.length + 2) return;
  /** @type {Element} */
  let at = /** @type {Element} */ (/** @type {Element} */ (closedGroup.firstElementChild).nextElementSibling);
  for (const r of rows) {
    if (r === at) at = /** @type {Element} */ (at.nextElementSibling);
    else closedGroup.insertBefore(r, at);
  }
  while (at !== closedFoot) {
    const next = /** @type {Element} */ (at.nextElementSibling);
    at.remove();
    at = next;
  }
  closedList = rows;
}
/** Scroll the minion list (not the page) so the open minion's row is in view, after you navigate to one. */
export function revealActiveRow() {
  const box = /** @type {HTMLDetailsElement | null | undefined} */ (document.getElementById('threads')?.closest('.sidebar'));
  if (!box?.open) return;
  let row = box.querySelector('#threads .thread-row.active');
  // Nor is the Overseer's (it's the card's header) or a sealed member's while the card is shut. A card opens only by its arrow
  // (Cara, 2026-11-29: "Never open by itself"): scroll to the card instead.
  const holds = !row && cabalSplit([...openView().tickets.values()], openView().cabals ?? []).cards.find((c) => c.rows.some((t) => t.id === openView().id));
  if (holds) row = box.querySelector(`#threads .cabal-card[data-lead="${holds.cabal.lead}"]`);
  // A dismissed minion's row isn't built while its list is shut (renderSidebar): open the list for the one you're on.
  if (!row && !openView().showClosed && openView().tickets?.get(/** @type {number} */ (openView().id))?.status === 'closed') {
    openView().showClosed = true;
    renderSidebar();
    row = box.querySelector('#threads .thread-row.active');
    // The property filter hides it: the list stays shut.
    if (!row) {
      openView().showClosed = false;
      renderSidebar();
    }
  }
  if (!row) return;
  const dismissed = /** @type {HTMLDetailsElement | null} */ (row.closest('details.g-closed'));
  if (dismissed && !dismissed.open) dismissed.open = true;
  const r = row.getBoundingClientRect(),
    b = box.getBoundingClientRect();
  if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - (box.clientHeight - r.height) / 2;
}

// ---------- search ----------

// The threads search, kept across thread switches within a project. `meaning`: the last search of
// the chats by meaning (#488), which only Enter or its button runs: each costs the box a CPU-second.
/** The new-scheme form with its fields by name. @typedef {HTMLFormElement & { about: HTMLTextAreaElement, source: RadioNodeList }} NewSchemeForm */
/** @typedef {{ q: string, busy: boolean, error?: string }} SearchRun */
/** @type {{ projectId: number | null, q: string, meaning: (SearchRun & { hits?: MemoryHit[] }) | null, closed: (SearchRun & { picks: string, tickets: Ticket[], more: boolean }) | null }} */
const threadSearch = { projectId: null, q: '', meaning: null, closed: null };

/** @param {number} projectId */
export function threadSearchBox(projectId) {
  if (threadSearch.projectId !== projectId) Object.assign(threadSearch, { projectId, q: '', meaning: null, closed: null });
  const input = h('input', { type: 'search', class: 'thread-search', placeholder: 'Search titles, numbers and properties…', value: threadSearch.q, ...noAutofill('thread-search') });
  input.addEventListener('input', () => {
    threadSearch.q = input.value.trim();
    renderSidebar();
    searchClosedSoon();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && input.value) {
      input.value = '';
      input.dispatchEvent(new Event('input'));
    }
    if (e.key === 'Enter' && threadSearch.q.length >= 2) searchByMeaning();
  });
  return input;
}

let closedSearchTimer = 0,
  searchedPicks = ''; // the filter the last search was asked with

/**
 * The dismissed minions the page hasn't read can't match a search here, so the server is asked, a moment after the last key.
 * What it found shows with what the page has (renderThreadResults); nothing is asked once every dismissed minion is in hand.
 */
function searchClosedSoon() {
  clearTimeout(closedSearchTimer);
  searchedPicks = picksText(picksNow());
  const { projectId, q } = threadSearch;
  if (!q || !closedState().more || !closedState(openView().tickets, picksNow()).more) return void (threadSearch.closed = null);
  closedSearchTimer = setTimeout(async () => {
    const list = openView().tickets;
    const picks = picksNow();
    /** @type {NonNullable<typeof threadSearch.closed>} */
    let run = { q, picks: picksText(picks), busy: true, tickets: [], more: false };
    threadSearch.closed = run;
    renderSidebar();
    try {
      Object.assign(run, await searchClosed(q, picks));
    } catch (err) {
      run.error = /** @type {Error} */ (err).message;
    }
    run.busy = false;
    if (threadSearch.closed === run && openView().tickets === list && threadSearch.projectId === projectId) renderSidebar();
  }, 250);
}

/** Search the scheme's chats by meaning for the box's text; the answer shows under the title results. */
async function searchByMeaning() {
  const { projectId, q, meaning } = threadSearch;
  if (meaning?.busy && meaning.q === q) return; // a held Enter repeats: one search at a time
  /** @type {NonNullable<typeof threadSearch.meaning>} */
  const run = { q, busy: true };
  threadSearch.meaning = run;
  renderSidebar();
  try {
    run.hits = (await api(`api/projects/${projectId}/memory?q=${encodeURIComponent(q)}&limit=10`)).hits;
  } catch (err) {
    run.error = /** @type {Error} */ (err).message;
  }
  run.busy = false;
  if (threadSearch.meaning === run) renderSidebar(); // a newer search, or another scheme, owns the list now
}

/** One chunk the search found: its minion and date, linked to the message (or the minion), and what was said. */
/** @param {MemoryHit} hit */
function meaningHit(hit) {
  const t = { project_id: /** @type {number} */ (threadSearch.projectId), number: hit.number, id: hit.ticket_id, kind: hit.kind };
  const href = hit.source_kind === 'turn' ? jumpHref(t, hit.source_id) : threadHref(t);
  const day = new Date(hit.ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return h('a', { class: 'meaning-hit', href, title: hit.text }, h('span', { class: 'name' }, isCoordinator(t) ? taskmasterLabel(t.project_id) : [h('span', { class: 'num' }, hit.number), ' ', hit.title], h('span', { class: 'muted' }, ` · ${day}`)), h('span', { class: 'snippet' }, hit.text));
}

/** The chats-by-meaning part of the results: a button until it runs, then what it found. */
function meaningSection() {
  const { q, meaning } = threadSearch;
  const ran = meaning?.q === q ? meaning : null;
  const button = h('button', { type: 'button', class: 'secondary meaning-go', disabled: q.length < 2 || ran?.busy, onclick: searchByMeaning }, ran?.busy ? 'Searching chats…' : ran ? 'Search again' : 'Search chats by meaning ⏎');
  const body =
    !ran || ran.busy
      ? h('p', { class: 'muted small' }, 'What people and minions said, closest in meaning first, not just exact words.')
      : ran.error
        ? h('p', { class: 'muted small' }, ran.error)
        : /** @type {MemoryHit[]} */ (ran.hits).length
          ? /** @type {MemoryHit[]} */ (ran.hits).map(meaningHit)
          : h('p', { class: 'muted small' }, 'Nothing in the chats comes close.');
  return h('section', { class: 'column meaning', 'aria-busy': ran?.busy ? 'true' : 'false' }, h('h3', {}, 'In chats, by meaning', ran?.hits ? h('span', { class: 'count' }, ran.hits.length) : ''), button, body);
}

/** Search results: threads whose title, number or properties match, then the chats by meaning. */
/** @param {HTMLElement} el @param {Row[]} tickets */
function renderThreadResults(el, tickets) {
  // The Taskmaster's row stays above the search, so results are minions only.
  const found = tickets.filter((t) => threadMatches(t, threadSearch.q));
  // Dismissed minions the page hasn't read, found by the server (searchClosedSoon), after the ones in hand.
  const picks = picksNow();
  const last = threadSearch.closed?.q === threadSearch.q ? threadSearch.closed : null;
  const asked = last?.picks === picksText(picks) ? last : null;
  if (searchedPicks !== picksText(picks)) searchClosedSoon(); // the filter changed: asked again, once
  const have = new Set(found.map((t) => t.id));
  const results = [...found, ...(asked?.tickets ?? []).filter((t) => !have.has(t.id) && !openView().tickets.has(t.id) && matchesPicks(t, picks))].sort((a, b) => b.updated_at - a.updated_at);
  el.replaceChildren(
    h(
      'section',
      { class: 'column' },
      h('h3', {}, 'Results', h('span', { class: 'count' }, results.length)),
      results.length
        ? [
            results.map((t) => threadRow(t)),
            asked?.busy
              ? h('p', { class: 'muted small' }, 'Searching the dismissed minions…')
              : asked?.error
                ? h('p', { class: 'muted small' }, `Couldn’t search the dismissed minions: ${asked.error}`)
                : asked?.more
                  ? h('p', { class: 'muted small' }, `Showing the newest ${CLOSED_PAGE} dismissed matches: type more to narrow.`)
                  : '',
          ]
        : asked?.busy
          ? h('p', { class: 'muted small' }, 'Searching the dismissed minions…')
          : h(
              'div',
              { class: 'empty-state' },
              h('p', {}, 'No minion has “', threadSearch.q.trim(), '” in its title, number or properties.'),
              h(
                'button',
                {
                  type: 'button',
                  class: 'secondary small',
                  onclick: () => {
                    const input = /** @type {HTMLInputElement | null} */ (document.querySelector('.thread-search'));
                    if (!input) return;
                    input.value = '';
                    input.dispatchEvent(new Event('input'));
                    input.focus();
                  },
                },
                'Clear search',
              ),
            ),
    ),
    meaningSection(),
  );
}

/** One compact row: number + short ask and the state on top, the thread's note (or what it is doing) below. */
/** @param {Row} t @param {string} [href] */
export function threadRow(t, href = threadHref(t)) {
  const coord = isCoordinator(t);
  // The coordinator is always there to talk to; only show when it is busy.
  const st = coord && !workingBy(t) ? /** @type {RowState} */ ({ fam: '', cell: '', label: statusLabel(t) }) : rowState(t, usage);
  const quiet = st.fam === 'work' || st.fam === 'idle' || st.fam === 'wait';
  // The state cell already shows steps done, so the activity line drops its own count.
  const activity = st.counted && t.last_activity ? withoutCount(t.last_activity) : t.last_activity;
  // A minion setting up its first turn has no activity yet: a word holds the subtitle's line, so the row doesn't grow (#696).
  // A dismissed minion's row says when, in Pacific (#1072); its full date and time is the hover.
  const gone = !coord && st.label === 'Dismissed' ? dismissedWhen(t.closed_at) : null;
  const note = (t.worker_wait ? t.note : t.status === 'running' ? activity : t.note || activity) || (st.rank !== 1 ? '' : st.server ? st.label : t.status === 'new' ? 'Starting…' : 'Working…');
  const share = t.host_cost && weekShare(t.host_cost); // the meter is the server login's plan
  // Booked tool runs aren't on that meter, so a minion with any shows its dollars instead (#2977).
  const rowShare = t.tool_cost ? '' : share;
  // People's own note (#146), on a line of its own so the minion's note keeps its place.
  const pnote = !coord && openView().personNotes?.[t.id];
  const details = [
    threadFullName(t),
    [
      gone ? `Dismissed ${gone.full}` : st.label,
      t.queued ? `${t.queued} queued` : '',
      coord ? '' : `started by ${t.created_by}`,
      !coord && t.parent ? `from #${t.parent}` : '',
      `updated ${ago(t.updated_at)}`,
      t.cost ? `${share ? `${share} of the server login's weekly limit, ` : ''}${costText(t.cost)} at API prices` : '',
    ]
      .filter(Boolean)
      .join(' · '),
    note,
    !coord && t.status !== 'closed' && t.wait ? waitWords(t.wait) : '',
    !coord && t.ship ? `${t.ship.text} · ${t.ship.commit}` : '',
    pnote ? `✎ ${pnote.text} (${pnote.by})` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const shipStage = /** @type {{ fam: string, badge: string } | undefined} */ (!coord && t.status !== 'closed' && SHIP[/** @type {keyof typeof SHIP} */ (t.ship?.stage)]);
  const wait = !coord && t.status !== 'closed' && t.wait;
  const prep = !coord && t.status !== 'closed' ? t.ship_prep : null;
  // Landed and on its way (#1019): the row says where its release is ("Windows: desktop waiting for a CI runner · 22m"), not the minion's last note.
  const rel = !coord && !wait && (t.status === 'closed' || t.state === 'pending-deploy') && t.release;
  // A wait says more than the ship badge ("restart · 2 turns" over "deploying"), so the row shows one.
  const ship = shipStage?.badge && !wait ? h('span', { class: `ship-badge f-${shipStage.fam}`, title: `${t.ship?.text} · ${t.ship?.commit}` }, shipStage.badge) : '';
  // The chat head's bar (#573), only while it works or waits on a land, CI or a deploy (threadstate.js rowBar).
  const barOf = rowBar({ ...t, wait: wait || null }, st);
  const bar = !barOf ? '' : progressTrack(barOf) || waitBar(barOf);
  // A running turn's unanswered spend alert (#723) leads the card badge, in red, and tints the row.
  const spend = !coord && t.spend_alert;
  const card = cardBadge([...(spend ? [{ kind: 'spend alert', what: `! $${spend.usd}`, href: spend.href }] : []), ...(t.open_cards ?? [])], spend, !spend && !cardsYours(t).length);
  const active = openView().id === t.id;
  // Rows waiting on you get a tint of their colour, stronger until you've opened them since they changed.
  // Unread (a dot and a bold title) marks a row with something for a person that changed since you last opened it.
  // Asleep (#1636; Cara picked "Stay put, dimmed", 2026-11-22): it keeps its place, dimmed with a moon, no tint and grey chips; Wake is in its chat header.
  const asleep = !coord && t.status !== 'closed' && !!t.asleep;
  const yours = !coord && !asleep && st.rank === 0 ? ' yours' : '';
  const unread = !coord && rowUnread(t, st, isSeen(t), markedUnread(t.id)) ? ' unread' : '';
  // No one-tap replies on list rows (#130): a stray tap on "Merge it" would ship work nobody opened.
  return h(
    'a',
    { class: `thread-row s-${t.status} f-${asleep ? 'idle' : st.fam || 'none'}${coord ? ' coordinator' : ''}${yours}${unread}${spend ? ' spend' : ''}${active ? ' active' : ''}${asleep ? ' asleep' : ''}`, href, title: details, 'data-id': t.id },
    h('span', { class: 'name' }, coord ? taskmasterLabel(t.project_id) : [h('i', { class: 'unread-dot' }), asleep ? sleepMark(/** @type {Asleep} */ (t)) : '', t.urgent ? urgentMark(t) : '', h('span', { class: 'num' }, t.number ?? t.id), ' ', t.title]),
    t.queued ? h('span', { class: 'queued' }, `✉ ${t.queued}`) : '',
    // Messages the loop guard holds for a person (#1067; Josh, 2026-11-19: "a minion badge for the loop guard"): Continue is in its chat.
    t.loop_hold ? h('span', { class: 'loop-badge', title: `The loop guard holds ${t.loop_hold.n === 1 ? 'a message' : `${t.loop_hold.n} messages`} here: open the chat to continue` }, `⏸ ${t.loop_hold.n}`) : '',
    card,
    waitChip(t, coord), // before the state, so ages stay in one column at the row's edge
    st.cell ? stateChip(t, st) : '',
    presenceChip(t),
    ownerChip(t, coord),
    // A go that reached it (#2339): the fact leads, and a note written before the go shows struck through as older, on up to two lines.
    prep && !wait
      ? [h('span', { class: 'note wo-line' }, waitsChip(prep.wait)), t.note ? (t.note === prep.note ? h('span', { class: 'note t wo-was', title: t.note }, h('span', { class: 'wo-stale-tag' }, 'was: '), h('span', { class: 'wo-stale' }, t.note)) : h('span', { class: 'note t' }, t.note)) : '']
      : wait
        ? h('span', { class: `note${quiet && !unread ? ' t' : ''}` }, st.server ? 'Server: ' : '', waitLine(wait), ' · ', waitClock(wait))
        : rel
          ? h('span', { class: `note${quiet && !unread ? ' t' : ''}` }, `${rel.target}: ${rel.text || rel.stage}`, rel.since ? [' · ', waitClock({ since: rel.since })] : '')
          : note || ship || gone
            ? h('span', { class: `note${quiet && !unread ? ' t' : ''}` }, ship, gone ? h('span', { class: 'closed-at', title: gone.full }, `Dismissed ${gone.short}`) : '', gone && note ? ' · ' : '', note)
            : '',
    t.cost && !(rowShare && rowShare.startsWith('<')) ? h('span', { class: 'cost' }, rowShare ? `${rowShare} wk` : costText(t.cost)) : '',
    pnote ? h('span', { class: 'pnote' }, `✎ ${pnote.text}`) : '',
    bar,
  );
}

/** @typedef {Row & { asleep: { at: number, by: string } }} Asleep */
/** An asleep row's moon (#1636): says since when and who; Wake is in the chat header. */
const sleepMark = (/** @type {Asleep} */ t) => h('span', { class: 'sleep-mark', role: 'img', 'aria-label': 'Asleep', title: `Asleep since ${ago(t.asleep.at)}${t.asleep.by ? `, put to sleep by ${t.asleep.by}` : ''}. Wake it from its chat header` }, '🌙 ');

/** The rows drawn last, by id, for their chips' popovers; a check's answer per minion while its popover shows it. */
/** @type {Map<number, { t: Row, st: RowState }>} */
const drawn = new Map(),
  /** @type {Map<number, { busy?: boolean, text?: string }>} */
  checks = new Map();
/** @type {Tips | null} */
let whyTips = null;

/**
 * The state chip (#906; Cara picked "Popover on the chip only", 2026-11-17): a tap or hover opens why it says what it
 * says (threadstate.js rowWhy). Its empty title keeps the row's own tooltip off it. A quiet turn's dot stops.
 */
/** @param {Row} t @param {RowState} st */
function stateChip(t, st) {
  drawn.set(t.id, { t, st });
  whyTips ??= mountTips(document.body, { selector: '.thread-row .state[data-tip-id]', body: (el) => whyBody(Number(el.dataset.tipId)), role: 'dialog', label: 'Why', tapOpens: true, className: 'why-tip' });
  return h('span', { class: `state${st.quiet ? ' quiet' : ''}`, 'data-tip-id': t.id, tabindex: 0, title: '', 'aria-label': spokenCell(st) }, st.pulse ? phase(h('i', { class: 'pulse' }), 1600) : st.quiet ? h('i', { class: 'still' }) : '', st.cell);
}

/**
 * What the minion waits for (ADR 0021 step 7, #1387; Cara picked take C, 2026-11-20): `⏱ 06:00` for a timed wake, `⇢ #1177`
 * for another minion (its work, or a note from it), `⇢ live` for a commit, `⇢ event` only for a kind nobody named. A tap opens the waits with Cancel. A row with no wait draws none; the Taskmaster's own waits are shown in its chat, not here.
 */
/** @type {{ tips: Tips | null }} */
const waitTips = { tips: null };
/** @param {Row} t @param {boolean} coord */
function waitChip(t, coord) {
  const rows = /** @type {WaitRow[]} */ (coord ? [] : (t.outbox_waits ?? []));
  const live = rows.filter((w) => w.state !== 'dropped' && w.state !== 'failed');
  const shown = live[0]; // a cancelled, dropped or failed wait draws no chip (Cara, 2026-11-29); the popover of a minion with a live wait still lists them
  if (!shown) drawnWaits.delete(t.id);
  if (!shown) return ''; // no slot kept: the title gets the room
  // Redraw an open popover only when its waits changed: a redraw for nothing (the list's 30 s tick, another minion's
  // update) replaces its buttons, and a click pressed on the old one and released on the new one is lost.
  const changed = JSON.stringify(drawnWaits.get(t.id)) !== JSON.stringify(rows);
  drawnWaits.set(t.id, rows);
  if (changed && waitTips.tips?.open?.dataset.waitId === String(t.id)) queueMicrotask(() => waitTips.tips?.refresh());
  waitTips.tips ??= mountTips(document.body, { selector: '.thread-row .wait-chip[data-wait-id]', body: (el) => waitBody(Number(el.dataset.waitId)), role: 'dialog', label: 'Waits', tapOpens: true, className: 'why-tip' });
  const more = live.length > 1 ? ` +${live.length - 1}` : '';
  return h(
    'span',
    { class: 'wait-chip', 'data-wait-id': t.id, 'data-tip-wait': t.id, tabindex: 0, title: '', 'aria-label': `Waits: ${rows.map((w) => w.headline ?? w.what).join('; ')}` },
    // The minion it names opens from the chip itself (Cara, 2026-11-22: "this should link to the minion it is waiting on"); the click stays off the row and the popover.
    shown.link ? h('a', { class: 'wait-chip-link', href: `#/p/${shown.link.project}/t/${shown.link.number}`, title: `Waits on #${shown.link.number}`, 'aria-label': `Waits on #${shown.link.number}`, onclick: (/** @type {Event} */ e) => e.stopPropagation() }, shown.chip) : shown.chip,
    more,
  );
}
/** @type {Map<number, WaitRow[]>} */
export const drawnWaits = new Map();
/**
 * One line a wait, all of a minion's at once (Cara, 2026-11-21: "cut all the details and have a single line for each"). Each
 * line is a headline Citadel builds from the wait (#1512, her take A), with the waiter's first sentence under it; a click opens
 * its summary in place: the waiter's words, who set it and when, a link to the minion it names, and Cancel.
 */
/** @param {number} id */
export function waitBody(id) {
  const rows = drawnWaits.get(id);
  if (!rows) return null;
  const opening = waitOpening.get(id);
  waitOpening.delete(id);
  // Any wait on another minion puts it in a chain (Cara picked "every wait on another minion", #1679): the popover leads there.
  const t = (rows.some((w) => w.link && w.state !== 'dropped' && w.state !== 'failed') && openView().tickets?.get(id)) || undefined;
  return h(
    'div',
    { class: 'why wait-lines' },
    rows.map((w) => {
      const gone = w.state === 'dropped' || w.state === 'failed';
      const key = waitKey(w),
        open = waitOpen.get(id) === key;
      return h(
        'div',
        { class: `wait-line${gone ? ' gone' : ''}${open ? ' open' : ''}${open && opening === key ? ' opening' : ''}` },
        h(
          'button',
          { type: 'button', class: 'wait-line-hd', 'data-wait-key': key, 'aria-expanded': String(open), onclick: () => toggleWait(id, key) },
          h('b', { class: 'wait-line-chip' }, w.chip),
          h('span', { class: 'wait-line-hl' }, w.headline ?? w.what, gone ? ` (${w.reason ?? w.state})` : ''),
          h('span', { class: 'wait-line-chev', 'aria-hidden': 'true' }, '▸'),
          w.headline && w.line ? h('span', { class: 'wait-line-meta' }, w.line) : '',
        ),
        open ? waitSummary(id, w, gone) : '',
      );
    }),
    t?.number ? h('a', { class: 'wait-chain-link', href: chainsHref(t.project_id, t.number), onclick: () => waitTips.tips?.close() }, 'See the chain →') : '',
  );
}
/** The open line per minion (by wait id), so a redraw keeps it open; and the one just clicked, which animates once. */
/** @type {Map<number, string>} */
const waitOpen = new Map(),
  /** @type {Map<number, string>} */
  waitOpening = new Map(),
  /** @type {Set<string>} */
  waitAll = new Set();
const waitKey = (/** @type {WaitRow} */ w) => String(w.id ?? `${w.kind}:${w.what}`);
/** @param {number} id @param {string} key */
function toggleWait(id, key) {
  if (waitOpen.get(id) === key) waitOpen.delete(id);
  else {
    waitOpen.set(id, key);
    waitOpening.set(id, key);
  }
  waitTips.tips?.refresh();
  /** @type {HTMLElement | null} */ (document.querySelector(`.why-tip:popover-open .wait-line-hd[data-wait-key="${CSS.escape(key)}"]`))?.focus();
}
const sentences = (/** @type {string} */ t) => t.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)\s*/g) ?? [t];
/** @param {number} id @param {WaitRow} w @param {boolean} gone */
function waitSummary(id, w, gone) {
  const text = w.text ?? w.what ?? '',
    all = sentences(text),
    key = waitKey(w),
    full = waitAll.has(key) || all.length <= 3;
  return h(
    'div',
    { class: 'wait-sum' },
    h(
      'div',
      { class: 'wait-sum-in' },
      text
        ? h(
            'p',
            { class: 'wait-sum-words' },
            full ? text : all.slice(0, 3).join('').trim(),
            full
              ? ''
              : [
                  ' ',
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'wait-more',
                      onclick: () => {
                        waitAll.add(key);
                        waitTips.tips?.refresh();
                      },
                    },
                    'Show all',
                  ),
                ],
          )
        : '',
      w.facts?.length ? h('p', { class: 'wait-facts' }, w.facts.join(' · ')) : '',
      // The link and Cancel share their own row, so neither leaves a dangling "·" when the facts wrap.
      w.link || (w.cancellable && !gone)
        ? h('div', { class: 'wait-acts' }, w.link ? h('a', { href: `#/p/${w.link.project}/t/${w.link.number}`, onclick: () => waitTips.tips?.close() }, `Open #${w.link.number}`) : '', w.cancellable && !gone ? h('button', { type: 'button', class: 'wait-cancel', onclick: () => cancelWait(id, w) }, 'Cancel') : '')
        : '',
    ),
  );
}
/** @param {number} id @param {WaitRow} w */
function cancelWait(id, w) {
  const was = { state: w.state, reason: w.reason, cancellable: w.cancellable };
  const redraw = () => {
    if (waitTips.tips?.open) waitTips.tips.refresh();
  };
  optimistic({
    sets: `wait:${w.id}`,
    apply: () => {
      Object.assign(w, { state: 'dropped', reason: 'cancelled', cancellable: false });
      redraw();
    },
    send: () => api(`api/tickets/${id}/waits/${w.id}/cancel`, { method: 'POST', body: {} }),
    undo: () => {
      Object.assign(w, was);
      redraw();
    },
    label: 'cancel the wait',
  }).catch(() => {});
}

/** @param {number} id */
function whyBody(id) {
  const row = drawn.get(id);
  if (!row) return null;
  const { t, st } = row,
    why = rowWhy(t, st);
  const check = checks.get(id);
  return h(
    'div',
    { class: `why f-${st.fam || 'none'}` },
    h('b', { class: 'why-title' }, why.title),
    why.lines.map((l) => h('p', {}, l)),
    why.more ? h('p', { class: 'why-more' }, why.more) : '',
    check ? h('p', { class: `why-check${check.busy ? ' busy' : ''}` }, check.busy ? "Checking the turn's process…" : check.text) : '',
    why.quiet
      ? h(
          'div',
          { class: 'why-acts' },
          h('button', { type: 'button', class: 'secondary act-stop', disabled: stoppingIds.has(t.id), onclick: () => stopTurn(t) }, stoppingIds.has(t.id) ? 'Stopping…' : 'Stop'),
          h('button', { type: 'button', class: 'secondary', disabled: !!check?.busy, onclick: () => checkTurn(t) }, 'Is this still going?'),
        )
      : '',
    why.link ? h('a', { href: why.link.href, onclick: () => whyTips?.close() }, why.link.text) : '',
  );
}

/** @param {Row} t */
function stopTurn(t) {
  stopChat(t, () => {
    if (whyTips?.open) whyTips.refresh();
    renderSidebar();
  });
}

/** The server looks at the turn's process (src/quiet.ts checkProcess): no model call, no message to the minion. */
/** @param {Row} t */
async function checkTurn(t) {
  checks.set(t.id, { busy: true });
  whyTips?.refresh();
  try {
    const r = await api(`api/tickets/${t.id}/check`, { method: 'POST', body: {} });
    checks.set(t.id, { text: r.text });
  } catch (e) {
    checks.set(t.id, { text: `Couldn't check: ${/** @type {Error} */ (e).message}` });
  }
  if (whyTips?.open?.dataset.tipId === String(t.id)) whyTips.refresh();
}

/** Whose minion it is (#690): the owner's initial at the row's end, ringed when it's yours; nothing for nobody's or the Taskmaster. */
/** @param {Row} t @param {boolean} coord */
function ownerChip(t, coord) {
  const owner = !coord && String(t.properties?.assigned ?? '').trim();
  if (!owner) return '';
  if (owner.toLowerCase() === me?.toLowerCase()) return ''; // your own initial on every row says nothing; only other people's mark a row (#881)
  return h('span', { class: 'owner', title: `${owner}'s`, 'aria-label': `Owner: ${owner}` }, owner[0].toUpperCase());
}

/**
 * The row's open-card badge (#575, Cara 2026-11-11: "shows if they have a pending card (maybe you missed it?)
 * clicking that indicator specifically would open to the card"): it stays until the cards are answered or settled,
 * read or not, and opens the oldest. `cards` is the row's open_cards (Runner.cardLinks), oldest first.
 */
/** @param {{ kind: string, what?: string, label?: string, href: string }[]} cards @param {Row['spend_alert'] | false} [spend] @param {boolean} [theirs] */
function cardBadge(cards, spend = null, theirs = false) {
  if (!cards.length) return '';
  /** @param {Partial<Pick<MouseEvent, 'button'>> & Pick<KeyboardEvent, 'preventDefault' | 'stopPropagation' | 'ctrlKey' | 'metaKey' | 'shiftKey'>} e */
  const go = (e) => {
    // The row is a link to the chat; this goes to the card in it instead, in a new tab as a link would on ctrl or middle click.
    e.preventDefault();
    e.stopPropagation();
    if (e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey) window.open(new URL(cards[0].href, location.href).href, '_blank');
    else openHash(cards[0].href);
  };
  const what = spend ? `spend alert: this turn passed $${spend.stage} and has used about $${spend.usd}` : `${cards[0].what ?? cards[0].kind} card${cards[0].label ? ` "${cards[0].label}"` : ''}`;
  return h(
    'span',
    {
      class: `card-badge${spend ? ' spend' : theirs ? ' theirs' : ''}`,
      role: 'link',
      tabindex: 0,
      title: cards.length > 1 ? `${cards.length} cards wait: open the oldest, the ${what}` : `Open the ${what}`,
      onclick: go,
      onauxclick: (/** @type {MouseEvent} */ e) => {
        if (e.button === 1) go(e);
      },
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key === 'Enter') go(e);
      },
    },
    cardChip(/** @type {CardLink[]} */ (cards)),
  );
}
