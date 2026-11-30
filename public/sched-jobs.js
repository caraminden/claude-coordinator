// The Jobs page (Plot 13 S2, #2433; Cara's pick, 2026-11-29, take B "By machine"): a lane per place with its room as a bar
// coloured by kind, the jobs running there, and one Waiting lane in the order they'll start, each with its reason. Kind
// filters across the top work without a reload. It only reads: src/routes/sched-jobs.ts builds it from the books.
import { api, h, poller } from './base.js';
import { emptyCard, toneChip } from './look.js';
import { loadingLine } from './ui/state.js';

/** @typedef {{ id: number, group: string, what: string, sub: string, place: string | null, size: number | null, asked_at: number, started_at: number | null, why: string | null, over: string | null, href: string | null }} PageJob */
/** @typedef {{ key: string, name: string, room: string, cap: number | null, off: string | null }} Place */
/** @typedef {{ at: number, places: Place[], running: PageJob[], waiting: PageJob[], longest: number }} PageRead */

const POLL_MS = 10_000;
/** The filters: [group, label]; Ships are a CI job or build a ship asked for. */
const FILTERS = [
  ['all', 'Everything'],
  ['turn', 'Turns'],
  ['ship', 'Ships'],
  ['ci', 'CI'],
  ['build', 'Builds'],
  ['gpu', 'GPU'],
  ['screen', 'Screens'],
  ['cloud', 'Cloud'],
];
const WORD = Object.fromEntries(FILTERS);

/** @param {number} ms */
const span = (ms) => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

/**
 * Where a page's jobs go: the filter a person chose, kept while the page redraws.
 * @param {number} _projectId
 */
export function schedJobsPage(_projectId) {
  const page = h('section', { class: 'artifacts-main sched-jobs' });
  let filter = 'all';
  /** @type {PageRead | null} */
  let read = null;
  let error = '';
  const draw = () => {
    if (!read) return page.replaceChildren(error ? emptyCard("Couldn't read the jobs", error, { mark: '!', hue: 'danger' }) : loadingLine('Reading the jobs…'));
    const r = read;
    const keep = (/** @type {PageJob} */ j) => filter === 'all' || j.group === filter;
    const running = r.running.filter(keep);
    const waiting = r.waiting.filter(keep);
    const quiet = !r.running.length && !r.waiting.length;
    const sum = quiet ? 'Nothing running · nothing waiting' : `${r.running.length} running · ${r.waiting.length} waiting${r.waiting.length ? ` · longest wait ${span(r.longest)}` : ''}`;
    page.replaceChildren(
      h('div', { class: 'sj-top' }, h('h2', {}, 'Jobs by machine'), h('span', { class: 'sj-sum' }, sum)),
      h(
        'div',
        { class: 'sj-filters', role: 'group', 'aria-label': 'Kind' },
        ...FILTERS.map(([f, label]) => h('button', { type: 'button', class: 'sj-filter', 'aria-pressed': String(filter === f), onclick: () => ((filter = f), draw()) }, f === 'all' ? null : h('span', { class: 'sj-dot', 'data-kind': f, 'aria-hidden': 'true' }), label)),
      ),
      ...(quiet ? [emptyCard('All quiet', 'Nothing is running or waiting. The next job starts at once.')] : []),
      h(
        'div',
        { class: 'sj-lanes' },
        ...r.places.map((p) =>
          lane(
            p,
            running.filter((j) => j.place === p.key),
            r.running.filter((j) => j.place === p.key),
          ),
        ),
        h('div', { class: 'sj-lane sj-wide' }, h('header', {}, 'Waiting', h('span', {}, "in the order they'll start")), ...(waiting.length ? waiting.map((j, i) => job(j, i + 1, r.at)) : [h('div', { class: 'sj-quiet' }, filter === 'all' ? 'Nothing waiting' : 'Nothing of this kind waiting')])),
      ),
    );
  };
  const el = page;
  poller(async () => {
    if (!el.isConnected && read) return false;
    try {
      read = await api('/api/sched/jobs');
      error = '';
    } catch (err) {
      error = /** @type {Error} */ (err).message;
    }
    draw();
  }, POLL_MS).now();
  draw();
  return page;
}

/**
 * One place: its room, a bar of what runs there coloured by kind (every job, not only the filtered, so the bar is the room), then the shown jobs.
 * @param {Place} p
 * @param {PageJob[]} shown
 * @param {PageJob[]} all
 */
function lane(p, shown, all) {
  const bar = p.cap ? h('div', { class: 'sj-bar', role: 'img', 'aria-label': p.room }, ...all.map((j) => segment(j, /** @type {number} */ (p.cap)))) : null;
  return h(
    'div',
    { class: 'sj-lane', 'data-off': p.off ? '1' : null },
    h('header', {}, p.name, h('span', {}, p.off ? [toneChip('neutral', 'Off'), ` ${p.off}`] : p.room)),
    bar,
    ...(shown.length ? shown.map((j) => job(j, 0, Date.now())) : [h('div', { class: 'sj-quiet' }, all.length ? 'Nothing of this kind here' : p.off ? 'Off' : 'Nothing running')]),
  );
}

/** @param {PageJob} j @param {number} cap */
function segment(j, cap) {
  const s = h('i', { class: 'sj-seg', 'data-kind': j.group, title: j.what });
  s.style.setProperty('width', `${Math.min(100, ((j.size ?? 1) / cap) * 100)}%`);
  return s;
}

/**
 * A job as a row: kind dot, what and who asked, then its reason or time. It opens what asked for it.
 * @param {PageJob} j
 * @param {number} pos Its place in the Waiting lane; 0 running.
 * @param {number} now
 */
function job(j, pos, now) {
  const tail = j.why ? h('span', { class: 'sj-r' }, j.why) : h('span', { class: 'sj-r' }, span(now - (j.started_at ?? now)));
  const kids = [h('span', { class: 'sj-dot', 'data-kind': j.group, title: WORD[j.group] }), h('span', { class: 'sj-nm' }, pos ? h('span', { class: 'sj-pos' }, String(pos)) : null, j.what, j.sub ? h('small', {}, ` ${j.sub}`) : null, j.over ? toneChip('warn', `past its size: ${j.over}`) : null), tail];
  return j.href ? h('a', { class: 'sj-job', href: j.href }, ...kids) : h('div', { class: `sj-job${j.why ? ' sj-waits' : ''}` }, ...kids);
}
