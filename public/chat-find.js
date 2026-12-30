// The thread bar's Find box: searches the open chat, loading earlier parts as you step to them.
import { api, clearHighlights, h, highlight, noAutofill, openView } from './base.js';
import { drawToMatch, fillAll, unclamp, undrawnMatch } from './bubbles.js';
import { holdInPlace } from './chat-place.js';
import { hitOnTheWay, leftOut } from './history-gap.js';

/** Find in the open conversation: highlights every match, Enter / ↓ for the next, Shift+Enter / ↑ for the previous. */
/** @param {typeof import('./thread.js').showEarlier} showEarlier */
export function chatFindBox(showEarlier) {
  const input = h('input', { type: 'search', class: 'chat-find', placeholder: matchMedia('(max-width: 800px)').matches ? '🔍 Find' : 'Find in chat', 'aria-label': 'Find in chat', ...noAutofill('chat-find') });
  const count = h('span', { class: 'find-count muted' });
  // `hits`: every event the server found the words in, newest first; `dead`: those with nothing to see once loaded.
  /** @type {{ marks: HTMLElement[], at: number, hits: number[], dead: Set<number>, goal: number | null, was: { eid: number, nth: number, fromEnd: number } | null }} */
  const state = { was: null, marks: [], at: -1, hits: [], dead: new Set(), goal: null };
  const unloaded = () => state.hits.filter((id) => !state.dead.has(id) && openView().page && leftOut(openView().page, id));
  // The event a match is in; a collapsed row's own words go by the first line inside it.
  const eidOf = (/** @type {HTMLElement | undefined} */ mark) => Number(/** @type {HTMLElement | null | undefined} */ (mark?.closest('[data-eid]') ?? mark?.closest('#log > *')?.querySelector('[data-eid]'))?.dataset.eid);
  // Matches in a long message's parts not drawn yet (#3110).
  const undrawn = () => {
    const log = document.getElementById('log');
    const q = input.value.trim().toLowerCase();
    return log && q.length >= 2 ? undrawnMatch(log, q) : undefined;
  };
  let drawing = false; // one at a time: a second would find its match drawn already and go on to the message's end
  const drawOn = async () => {
    if (drawing) return;
    drawing = true;
    const q = input.value.trim();
    await drawToMatch(/** @type {HTMLElement} */ (document.getElementById('log')), () => (input.value.trim() === q ? q : ''));
    drawing = false;
    if (input.isConnected) run(input.value.trim() === q); // typed on meanwhile: a new search, which this one held up
  };
  const sayCount = () => {
    const more = unloaded().length > 0 || !!undrawn();
    count.textContent = state.marks.length ? `${state.at + 1}/${state.marks.length}${more ? '+' : ''}` : input.value.trim().length < 2 ? '' : more ? '0+' : 'none';
    count.title = more ? 'More matches in messages not loaded yet: ↑ and ↓ load them' : '';
  };
  /** @param {number} i */
  const show = (i, scroll = true) => {
    if (!state.marks.length) return;
    state.marks[state.at]?.classList.remove('current');
    state.at = (i + state.marks.length) % state.marks.length;
    const mark = state.marks[state.at];
    const eid = eidOf(mark);
    state.was = { eid, nth: state.marks.filter((m) => eidOf(m) === eid).indexOf(mark), fromEnd: state.marks.length - state.at };
    mark.classList.add('current');
    // Open any collapsed block it is in, then bring it to the middle of the screen.
    for (let d = mark.closest('details'); d; d = d.parentElement?.closest('details') ?? null) d.open = true;
    const clamped = mark.closest('.clamped');
    if (clamped) unclamp(/** @type {HTMLElement} */ (clamped));
    if (scroll) mark.scrollIntoView({ block: 'center' });
    sayCount();
  };
  const run = (keep = false) => {
    const log = document.getElementById('log');
    if (!log) return;
    timer = null;
    // More history loaded round you: the match you are on is the same one of its message's.
    const was = keep && state.at >= 0 ? state.was : null;
    if (state.marks.length) clearHighlights(log);
    const q = input.value.trim();
    state.marks = q.length >= 2 ? [...fillAll(log).querySelectorAll('.msg, .note')].filter((m) => !m.parentElement?.closest('.note')).flatMap((m) => highlight(m, q)) : [];
    state.at = -1;
    const landed = state.goal == null ? -1 : state.marks.findLastIndex((m) => eidOf(m) === state.goal);
    // Start from the newest match, nearest where you usually are.
    if (landed >= 0) {
      show(landed);
      holdInPlace(state.marks[landed], state.marks[landed].getBoundingClientRect().top);
    } else {
      const same = was ? (was.eid ? state.marks.indexOf(state.marks.filter((m) => eidOf(m) === was.eid)[was.nth]) : state.marks.length - was.fromEnd) : -1;
      if (same >= 0) show(same, false);
      else show(state.marks.length - 1);
    }
    if (!keep) {
      if (!state.marks.length && undrawn()) drawOn();
      Object.assign(state, { hits: [], dead: new Set() });
      if (q.length >= 2 && (openView().page?.more || openView().page?.gap)) findUnloaded(q);
    }
    sayCount();
  };
  // Matches in messages that aren't loaded: counted, and loaded one part at a time as you step to them (#3108).
  /** @param {string} q */
  const findUnloaded = async (q) => {
    const { id, projectId } = openView();
    const found = await api(`api/projects/${projectId}/search?q=${encodeURIComponent(q)}&ticket=${id}`).catch(() => []);
    if (!input.isConnected || input.value.trim() !== q) return;
    state.hits = found[0]?.ids ?? [];
    sayCount();
    if (!state.marks.length && !drawing && !undrawn()) await loadHit(unloaded()[0]);
  };
  /** Load the part around hit `id` and go to it; one with nothing to see there is passed over. @param {number | undefined} id @returns {Promise<void>} */
  const loadHit = async (id) => {
    if (!id || state.goal != null) return;
    const q = input.value.trim();
    state.goal = id;
    count.textContent = '…';
    await showEarlier(null, id);
    if (input.isConnected && undrawn() && !state.marks.some((m) => eidOf(m) === id)) await drawOn(); // it may be in a long message's undrawn part
    state.goal = null;
    if (!input.isConnected) return;
    if (input.value.trim() !== q) return state.marks.length ? undefined : loadHit(unloaded()[0]); // they typed on meanwhile
    if (openView().page && !leftOut(openView().page, id) && !state.marks.some((m) => eidOf(m) === id)) state.dead.add(id);
    sayCount();
  };
  /** @param {number} d */
  const go = (d) => {
    if (drawing) return;
    const { marks, at } = state;
    if (!marks.length && undrawn()) return drawOn();
    if (!marks.length) return loadHit(d < 0 ? unloaded()[0] : unloaded().at(-1));
    const to = at + d;
    const next = hitOnTheWay(unloaded(), eidOf(marks[at]), eidOf(marks[(to + marks.length) % marks.length]), d, to < 0 || to >= marks.length);
    if (next) loadHit(next);
    else if ((to < 0 || to >= marks.length) && undrawn()) drawOn().then(() => show(state.at + d));
    else show(to);
  };
  // Highlighting a long chat on every key is wasted work; wait for a pause, and for 2+ characters.
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  input.addEventListener('input', () => {
    clearTimeout(timer ?? undefined);
    timer = setTimeout(run, 150);
  });
  input.addEventListener('refind', () => {
    const typed = !!timer; // new words, not searched for yet
    clearTimeout(timer ?? undefined);
    run(!typed);
  });
  input.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') && timer) {
      // A step right after typing goes to the fresh results.
      clearTimeout(timer);
      timer = null;
      run();
      if (e.key !== 'ArrowUp' && !(e.key === 'Enter' && e.shiftKey)) return e.preventDefault();
    }
    if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault();
      go(e.key === 'Enter' && e.shiftKey ? -1 : 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      go(-1);
    } else if (e.key === 'Escape') {
      input.value = '';
      run();
    }
  });
  /** @param {number} d */
  const step = (d) => h('button', { type: 'button', class: 'secondary find-step', title: d < 0 ? 'Previous match' : 'Next match', onclick: () => go(d) }, d < 0 ? '↑' : '↓');
  return h('span', { class: 'find-box' }, input, count, step(-1), step(1));
}
