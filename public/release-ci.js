// A Releases card's ship under way: the jobs of the CI run it waits on (#2600) and its land.sh lines so far (#1368), under the card's now line.
import { h } from './base.js';
import { hueRow, meter, showFirst, toneChip } from './look.js';
import { shortSpan } from './releasemath.js';
/** @import { ReleaseNext, ReleaseProgress, ShipJob } from './types/releases.js' */

/**
 * A ship's CI run in flight (#2600): a head with how many jobs are done, a chip for the worst of them and the run's
 * link, then a row per job: its step underway and machine, and its time against its usual as a bar. A stalled job is
 * red, a slow one amber, a waiting one says what for (src/ship-jobs.ts makes the calls).
 * @param {ReleaseProgress} n @param {string} key
 */
export function ciJobs(n, key) {
  const ci = n.ci;
  if (!ci?.jobs.length) return '';
  const now = Date.now();
  const jobs = ci.jobs;
  const done = jobs.filter((j) => j.state === 'passed' || j.state === 'failed').length;
  const count = (/** @type {(j: ShipJob) => boolean} */ f) => jobs.filter(f).length;
  const stalled = count((j) => j.pace === 'stalled');
  const failed = count((j) => j.state === 'failed');
  const none = count((j) => !!j.none);
  const slow = count((j) => j.pace === 'slow');
  const queued = count((j) => j.state === 'queued');
  const chip = failed
    ? toneChip('danger', `${failed} failed`)
    : stalled
      ? toneChip('danger', `${stalled} stalled`)
      : none
        ? toneChip('danger', 'No machine')
        : slow
          ? toneChip('warn', `${slow} slow`)
          : done === jobs.length
            ? toneChip('ok', 'Passed')
            : count((j) => j.state === 'running')
              ? toneChip('ok', 'Moving')
              : toneChip('info', 'Waiting');
  const runs = ci.runs.map((r, i) => h('a', { href: r.url, target: '_blank', rel: 'noopener' }, ci.runs.length > 1 ? `run ${i + 1}` : 'open the run'));
  const head = h('p', { class: 'rel-ci-head' }, chip, ' ', h('b', {}, `${done} of ${jobs.length} jobs done`), queued > none ? h('span', { class: 'muted' }, ` · ${queued - none} waiting`) : '', ' · ', ...runs.flatMap((a, i) => (i ? [', ', a] : [a])));
  /** @param {ShipJob} j */
  const row = (j) => {
    const hue = j.state === 'failed' || j.pace === 'stalled' || j.none ? 'danger' : j.pace === 'slow' ? 'waiting' : j.state === 'running' ? 'running' : j.state === 'passed' ? 'done' : 'held';
    const took = (j.ended ?? now) - j.since;
    const usual = j.usual != null ? j.usual * 1000 : null;
    const time = j.state === 'queued' ? h('span', {}, `waiting ${shortSpan(took)}`) : usual != null ? meter(took / usual, `${shortSpan(took)} of ~${shortSpan(usual)}`) : h('span', {}, shortSpan(took));
    const what =
      j.state === 'running'
        ? [j.step ? ` · step ${j.step.n}/${j.step.of}` : ' · starting', j.step?.name ? h('span', { class: 'muted' }, ` ${j.step.name}`) : '', j.machine ? h('span', { class: 'muted' }, ` · on ${j.machine}`) : '']
        : j.state === 'queued'
          ? [h('span', { class: 'muted' }, ` · ${j.why ?? 'waiting for a runner'}`)]
          : [h('span', { class: 'muted' }, j.state === 'passed' ? ' · passed' : ' · failed')];
    const pace = j.pace === 'stalled' ? h('span', { class: 'rel-ci-why stalled' }, `Looks stalled: ${j.why}`) : j.pace === 'slow' ? h('span', { class: 'rel-ci-why slow' }, `Slow: ${j.why}`) : '';
    return hueRow({ hue, meta: time }, h('b', {}, j.url ? h('a', { href: j.url, target: '_blank', rel: 'noopener' }, j.name) : j.name), ...what, pace);
  };
  // Passed jobs are counted in the head and get no row (#2612); all passed leaves the head alone.
  const open = jobs.filter((j) => j.state !== 'passed');
  return h('div', { class: 'rel-ci' }, head, open.length ? showFirst({ key: `ci:${key}`, items: open.map(row), noun: 'jobs' }) : '');
}

/** What happened so far in the ship under way (#1368): its land.sh lines, oldest first, each #N a link to its minion. */
/** @param {ReleaseNext} n */
export function newsList(n) {
  if (!n.news?.length) return '';
  /** @param {{ text: string, refs?: Record<string, number> }} x */
  const words = (x) => x.text.split(/(#\d+)/).map((t) => (x.refs?.[t] != null ? h('a', { href: `#/t/${x.refs[t]}` }, t) : t));
  return h(
    'ul',
    { class: 'rel-news' },
    n.news.map((x) => h('li', { class: x.tone }, words(x))),
  );
}
