// Pause a scheme for everyone (#2803; Cara, 2026-12-21: "One Pause/Resume switch per scheme that holds its schedules, kit
// syncs and cards, with a catch-up on resume"): its Settings page, the bar on every page of a paused scheme, the line under
// it in the scheme list, and the catch-up card a resume leaves in the Taskmaster's chat. The server's half: src/scheme-pause.ts.
import { api, h, icon, me, pacificDate, pacificIso, pacificStamp, view } from './base.js';
import { redrawHidden, refreshSchemes } from './hidden.js';
import { savingScheme } from './inbox.js';
import { emptyCard, hueRow, showFirst, statTiles, toneChip } from './look.js';
import { settingsTabs, settingsTitle } from './settings.js';
import { threadRefs } from './core.js';
import { optimistic } from './ui/optimistic.js';

/** @import { SchemeListed } from './types.js' */
/** @import { CatchUp, HeldFor, MissedRun } from './types/pause.js' */

const DAY = 86_400_000;
const plural = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** @param {number} projectId */
const listed = (projectId) => view?.projects?.find((p) => p.id === projectId);
/** Who paused a scheme and when, or null while it runs. @param {number | null | undefined} projectId */
export const pausedScheme = (projectId) => (projectId == null ? null : (listed(projectId)?.paused ?? null));

/** How long, in one unit: "18 days", "3 hours", "5 minutes". @param {number} ms */
const lasted = (ms) => (ms >= DAY ? plural(Math.floor(ms / DAY), 'day') : ms >= 3_600_000 ? plural(Math.floor(ms / 3_600_000), 'hour') : plural(Math.max(1, Math.floor(ms / 60_000)), 'minute'));

/** "Paused by Cara, Dec 21". @param {NonNullable<SchemeListed['paused']>} pause */
const pausedBy = (pause) => `Paused by ${pause.by}, ${pacificDate(pause.at)}`;
/** " · until Dec 28", when it has an end date. @param {NonNullable<SchemeListed['paused']>} pause */
const untilWords = (pause) => (pause.until ? ` · until ${pacificDate(pause.until)}` : '');
/** About when a pause until `day` ends, for the page until the server's own answer. @param {string} day */
const endOf = (day) => Date.parse(`${day}T16:00:00Z`);

/**
 * Pause a scheme (`until` a day, if one is picked), move a pause's end (`until` a day, or null for none), or resume it: it
 * shows at once everywhere here; a resume then opens on its catch-up, unless `stay` (an Undo of a pause, which held nothing yet).
 * @param {Pick<SchemeListed, 'id' | 'name'>} p @param {boolean} on @param {string | null} [until] @param {{ stay?: boolean }} [opts]
 */
export function setPaused(p, on, until, { stay = false } = {}) {
  const before = pausedScheme(p.id);
  /** @param {SchemeListed['paused']} to */
  const show = (to) => {
    const row = listed(p.id);
    if (row) row.paused = to;
    redrawHidden();
  };
  const saving = optimistic({
    sets: `scheme-paused:${p.id}`,
    apply: () => show(on ? { at: before?.at ?? Date.now(), by: before?.by ?? me ?? '', ...(until ? { until: endOf(until) } : {}) } : null),
    send: () => api(`api/projects/${p.id}/pause`, { method: 'PUT', body: { paused: on, until } }),
    undo: () => show(before),
    label: before && on ? `change when ${p.name}'s pause ends` : `${on ? 'pause' : 'resume'} ${p.name}`,
  });
  savingScheme(p.id, saving).then(
    (/** @type {{ event: number | null }} */ { event }) => {
      refreshSchemes();
      if (event && !stay) location.hash = `#/p/${p.id}?e=${event}`;
    },
    () => {},
  ); // a failure already said so in its toast
}

const resumeButton = (/** @type {Pick<SchemeListed, 'id' | 'name'>} */ p, /** @type {string} */ cls) => h('button', { type: 'button', class: cls, title: `Start ${p.name} again for everyone, and see what it missed`, onclick: () => setPaused(p, false) }, 'Resume');

/** The line under a paused scheme in the scheme list, or null. @param {SchemeListed} p */
export const pausedLine = (p) => p.paused && h('div', { class: 'scheme-paused' }, icon('pause'), h('span', { title: pausedBy(p.paused) + untilWords(p.paused) }, pausedBy(p.paused) + untilWords(p.paused)), resumeButton(p, 'scheme-hide'));

/** Some pages (Skills, Jobs, Chains) redraw their whole panel, bar and all: this puts it back before the next frame. */
const redrawn = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => !document.querySelector('#app > .split > section > .pause-bar') && paintPauseBar());

/** Put the paused bar on top of a scheme page's main panel, or take it off. */
export function paintPauseBar() {
  redrawn?.disconnect();
  const section = /** @type {HTMLElement | null} */ (document.querySelector('#app > .split > section'));
  if (!section || view?.kind !== 'project') return;
  // Home's own page is about every scheme, and the Pause page says it bigger.
  const p = view.main === 'home' || view.main === 'pause' ? null : listed(/** @type {number} */ (view.projectId));
  const pause = p?.paused;
  section.querySelector(':scope > .pause-bar')?.remove();
  section.classList.toggle('scheme-is-paused', !!pause);
  if (p && pause)
    section.prepend(
      h(
        'div',
        { class: 'pause-bar', role: 'status' },
        icon('pause'),
        h(
          'span',
          { class: 'pause-bar-text', title: pacificStamp(pause.at) },
          h('b', {}, pausedBy(pause)),
          h('span', { class: 'pause-until' }, pause.until ? [h('span', { class: 'pause-sep' }, '\u00a0· '), `until ${pacificDate(pause.until)}`] : null),
          h('span', { class: 'wide-only' }, ' · nothing starts by itself here'),
        ),
        resumeButton(p, 'secondary small'),
      ),
    );
  if (pause) redrawn?.observe(section, { childList: true });
}

/** What a pause holds and what it leaves alone, as [hue, title, words]. */
const HOLDS = [
  ['held', 'Schedules and run triggers', 'None start. A repeating one skips to its next time after Resume; a one-off starts then.'],
  ['held', 'Messages from minions, apps and GitHub', 'They wait, and are read on Resume.'],
  ['held', 'Cards, Needs you and notifications', 'Nothing here counts or pings anyone. The cards stay where they are.'],
  ['held', 'Kit syncs', 'New shared skills reach it with the first sync after Resume.'],
  ['held', 'Minions waiting on a usage limit or the network', 'They carry on after Resume.'],
];
const KEEPS = [
  ['running', 'Turns and ships already going', 'They finish what they are doing.'],
  ['running', 'What you write', 'A message from a person still gets its answer, and the scheme stays paused.'],
  ['running', 'What was paused or sealed before', 'It stays that way after Resume.'],
];

/** Settings → Pause: the switch, and what it does before you press it. */
export function pausePage() {
  const project = /** @type {NonNullable<typeof view>} */ (view).project;
  const body = h('div', { class: 'pause-page', id: 'pause-page' });
  /** @type {{ paused: number, next_run_at: number | null }[] | null} */
  let schedules = null;
  const end = /** @type {HTMLInputElement} */ (h('input', { type: 'date', min: pacificIso(Date.now() + DAY), title: 'It ends at 8 AM Pacific that day', oninput: () => offer() }));
  const saved = () => {
    const until = pausedScheme(project.id)?.until;
    return until ? pacificIso(until) : '';
  };
  const saveEnd = (/** @type {MouseEvent} */ e) => {
    if (e.detail > 1) return; // a double-click's second half would press the "No end date" that the first one brought
    setPaused(project, true, end.value !== saved() && end.value ? end.value : null);
  };
  // A button saves it: a date being typed passes through days nobody meant.
  const setEnd = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'secondary small', onclick: saveEnd }));
  const endLabel = h('span');
  // The date field stays in the page through a redraw, or a half-typed date would lose its place.
  const endRow = h('div', { class: 'pause-end' }, h('label', {}, endLabel, end), setEnd);
  const hero = h('div', { class: 'pause-hero' }, endRow);
  body.append(hero);
  const offer = () => {
    const picked = !!end.value && end.value !== saved();
    setEnd.textContent = picked ? 'Set end date' : 'No end date';
    setEnd.hidden = !pausedScheme(project.id) || (!picked && !saved());
  };
  let was = false;
  const draw = () => {
    const pause = pausedScheme(project.id);
    if ((pause || was) && document.activeElement !== end) end.value = saved(); // a pause that ended takes its date along
    was = !!pause;
    offer();
    const live = schedules?.filter((s) => !s.paused);
    const missed = pause ? (live?.filter((s) => s.next_run_at != null && s.next_run_at < Date.now()).length ?? 0) : 0;
    hero.dataset.hue = pause ? 'held' : 'running';
    endLabel.textContent = pause ? 'Ends by itself on' : 'End by itself on (optional)';
    while (hero.firstChild !== endRow) hero.firstChild?.remove();
    endRow.before(
      h('span', { class: 'settings-tile' }, icon(pause ? 'pause' : 'play')),
      h(
        'div',
        { class: 'pause-hero-text' },
        h('b', {}, pause ? pausedBy(pause) : `${project.name} is running`),
        h(
          'span',
          {},
          pause?.until ? `It all starts again ${pacificStamp(pause.until)}, whether or not anyone is there, or sooner if someone presses Resume.` : pause ? 'Nothing starts by itself here until someone presses Resume.' : 'Pausing stops everything that starts by itself here, for everyone, until someone presses Resume.',
        ),
      ),
      pause ? resumeButton(project, 'cui-btn cui-primary') : h('button', { type: 'button', class: 'cui-btn cui-primary', onclick: () => setPaused(project, true, end.value || undefined) }, 'Pause scheme'),
    );
    while (hero.nextSibling) hero.nextSibling.remove();
    hero.after(
      // after() writes null as text, so the tiles come as a list.
      ...(pause && live ? [statTiles([lasted(Date.now() - pause.at), 'paused so far', 'held'], [String(live.length), `${live.length === 1 ? 'schedule' : 'schedules'} held`, 'held'], [String(missed), `${missed === 1 ? 'schedule' : 'schedules'} missed a run`, missed ? 'waiting' : 'done'])] : []),
      h('h3', { class: 'settings-section', 'data-hue': 'held' }, pause ? 'Held now' : 'What a pause holds'),
      h('div', { class: 'hue-rows' }, ...HOLDS.map(([hue, title, words]) => hueRow({ hue }, h('b', {}, title), h('span', { class: 'pause-why' }, words)))),
      h('h3', { class: 'settings-section', 'data-hue': 'running' }, 'What keeps going'),
      h('div', { class: 'hue-rows' }, ...KEEPS.map(([hue, title, words]) => hueRow({ hue }, h('b', {}, title), h('span', { class: 'pause-why' }, words)))),
    );
  };
  pageDraw = draw;
  draw();
  api(`api/projects/${project.id}/schedules`).then(
    (r) => {
      schedules = r.schedules;
      draw();
    },
    () => {}, // the tiles are extra: without them the page still says and does everything
  );
  return h('section', { class: 'artifacts-main' }, h('div', { class: 'ticket-head' }, h('div', { class: 'row' }, ...settingsTitle()), settingsTabs(), h('div', { class: 'meta' }, 'Stop a scheme for a while, without touching its schedules or minions one by one.')), body);
}
/** @type {(() => void) | null} */
let pageDraw = null;

/** The pause changed, here or in another tab: redraw the bar, and the Pause page when it is open. */
export function redrawPause() {
  paintPauseBar();
  if (document.getElementById('pause-page')) pageDraw?.();
}

/** Missed runs started from a catch-up here: `<note's event>:<schedule>`. @type {Set<string>} */
const started = new Set();

/** @param {MissedRun} r @param {number} eventId @param {boolean} fresh */
function missedRow(r, eventId, fresh) {
  const key = `${eventId}:${r.id}`;
  const slot = h('span', { class: 'catchup-act' });
  const draw = () =>
    slot.replaceChildren(
      started.has(key)
        ? h('span', { class: 'muted' }, 'Starting')
        : h(
            'button',
            {
              type: 'button',
              class: 'secondary small',
              title: 'Run it once now; its usual times stay',
              onclick: () =>
                optimistic({
                  apply: () => {
                    started.add(key);
                    draw();
                  },
                  send: () => api(`api/schedules/${r.id}/run`, { method: 'POST' }),
                  undo: () => {
                    started.delete(key);
                    draw();
                  },
                  label: `run "${r.name}"`,
                }).catch(() => {}), // its toast said so
            },
            'Run now',
          ),
    );
  // A one-off starts by itself, and an old catch-up's slots are long gone.
  if (!r.once && fresh) draw();
  const then = r.next == null ? '' : r.once ? ` · starts ${pacificStamp(r.next)}` : ` · next ${pacificStamp(r.next)}`;
  return hueRow({ hue: 'waiting', meta: slot }, h('b', {}, r.name), h('span', { class: 'pause-why' }, `was due ${pacificStamp(r.due)}${then}`));
}

/** @param {HeldFor} m */
const heldFor = (m) =>
  h(
    'details',
    { class: 'catchup-held' },
    h('summary', {}, h('b', {}, m.number == null ? m.title : `#${m.number} ${m.title}`), h('span', { class: 'muted' }, plural(m.count, 'message'))),
    m.count > m.items.length ? h('p', { class: 'muted small' }, `The newest ${m.items.length}:`) : null,
    m.items.map((i) => h('p', {}, h('b', {}, i.author), ' ', h('span', { class: 'muted' }, pacificStamp(i.at)), h('span', { class: 'catchup-words' }, threadRefs(i.text)))),
  );

/** The card a resume opens on: what the pause held, and what arrived meanwhile. @param {number} eventId @param {CatchUp} c */
export function catchUpCard(eventId, c) {
  const n = c.messages.reduce((sum, m) => sum + m.count, 0);
  /** @param {string} title @param {import('./base.js').Child[]} items @param {string} noun @param {string} [why] */
  const group = (title, items, noun, why) => (items.length ? h('section', { class: 'recap-group' }, h('h4', {}, title), why ? h('p', { class: 'muted small' }, why) : null, showFirst({ key: `catchup:${eventId}:${noun}`, items, noun })) : null);
  const repeats = c.runs.some((r) => !r.once);
  const nothing = !c.runs.length && !n && !c.cards.length && !c.resumes.length && !c.kit;
  const project = /** @type {NonNullable<typeof view>} */ (view).projectId;
  /** @param {{ number: number | null, title: string }} m @param {string} at @param {import('./base.js').Child[]} more */
  const row = (m, at, ...more) => h('a', { class: 'catchup-card', href: `#/p/${project}${m.number == null ? '' : `/t/${m.number}`}${at}` }, h('b', {}, m.number == null ? m.title : `#${m.number} ${m.title}`), ...more, icon('forward'));
  return h(
    'div',
    { class: 'recap catchup' },
    h('div', { class: 'recap-head' }, h('b', {}, 'While this scheme was paused'), h('span', { class: 'muted' }, `${lasted(c.to - c.from)} · ${c.pausedBy} paused it ${pacificStamp(c.from)}, ${c.by ? `${c.by} resumed it` : 'it ended by itself'} ${pacificStamp(c.to)}`)),
    nothing
      ? emptyCard('Nothing was held', 'No run came due and nobody wrote, so it carries on where it was.')
      : statTiles(
          [String(c.runs.length), `${c.runs.length === 1 ? 'schedule' : 'schedules'} missed a run`, c.runs.length ? 'waiting' : 'done'],
          [String(n), `${n === 1 ? 'message' : 'messages'} held`, n ? 'held' : 'done'],
          [String(c.cards.length), `${c.cards.length === 1 ? 'card waits' : 'cards wait'} again`, c.cards.length ? 'accent' : 'done'],
        ),
    group(
      'Missed runs',
      c.runs.map((r) => missedRow(r, eventId, Date.now() - c.to < DAY)),
      'schedules',
      repeats ? 'Repeating ones wait for their next time, so they don’t all start at once.' : undefined,
    ),
    group('Messages that arrived, delivered on Resume', c.messages.map(heldFor), 'chats'),
    group(
      'Cards that wait on people again',
      // New: asked during the pause; the rest waited before it.
      c.cards.map((card) => row(card, `?e=${card.event}`, card.to ? h('span', { class: 'muted' }, `for ${card.to}`) : null, card.at > c.from ? toneChip('info', 'New') : null)),
      'cards',
    ),
    group('Also held', [...c.resumes.map((m) => row(m, '', h('span', { class: 'muted' }, 'carries on now'))), ...(c.kit ? [hueRow({ hue: 'held' }, h('b', {}, 'Kit sync'), h('span', { class: 'pause-why' }, 'New shared skills arrive with the next sync.'))] : [])], 'held things'),
  );
}
