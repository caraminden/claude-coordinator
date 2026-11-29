// What a lent PC adds, on its card (friends' PCs F6; Cara, 2026-11-29, picked take A, "A card on each PC"): this week's
// jobs and hours run there, which are facts, and the waiting and paid GitHub minutes it saved, which are the nightly
// replay's estimates (src/pc-meter.ts), with a bar a day and how close the replay came to the real waits.
import { h, pacificWeekday as weekday, pacificWeekdayClock as since } from './base.js';
import { emptyCard, statTiles } from './look.js';

/** @import { MachineMeter } from './machine-types.js' */

/** Hours as people read them: one decimal under 10. @param {number} n */
const hrs = (n) => `${n < 10 ? (Math.round(n * 10) / 10).toFixed(1) : Math.round(n)} h`;
const est = () => h('i', { class: 'mmeter-est' }, 'estimate');
/** A saving, never shown under zero: a replay that ran a little faster without the PC is noise, not a cost. @param {number | null} n @param {(n: number) => string} fmt */
const saved = (n, fmt) => (n === null ? '–' : fmt(Math.max(0, n)));

/**
 * The week's bars: one a day, as tall as the hours run, a day the replay was rough in grey.
 * @param {MachineMeter['days']} days
 */
function bars(days) {
  const most = Math.max(...days.map((d) => d.jobHours), 0);
  const words = days.map((d) => `${weekday(d.day)}: ${d.jobs} job${d.jobs === 1 ? '' : 's'}, ${hrs(d.jobHours)}${d.waitSaved === null ? '' : `, ${hrs(Math.max(0, d.waitSaved))} waiting saved (estimate)`}${d.rough ? ', replay rough' : ''}`);
  return h(
    'div',
    { class: 'mmeter-bars', role: 'img', 'aria-label': `Hours of work a day this week. ${words.join('; ')}` },
    ...days.map((d, k) => {
      const bar = h('i', { class: d.rough ? 'rough' : null });
      bar.style.setProperty('--pct', `${most ? Math.max(d.jobHours ? 4 : 0, (d.jobHours / most) * 100).toFixed(1) : 0}%`);
      return h('span', { class: 'mmeter-day', title: words[k] }, h('span', { class: 'mmeter-col' }, bar), h('span', { class: 'mmeter-label' }, k === days.length - 1 ? 'today' : weekday(d.day)));
    }),
  );
}

/** The card's meter part; null when the server sent none. @param {MachineMeter | null | undefined} m */
export function meterPart(m) {
  if (!m) return null;
  if (m.empty) return h('div', { class: 'mmeter' }, h('b', {}, 'What it adds'), emptyCard('Ready', `${m.empty.since ? `Lent since ${since(m.empty.since)}. ` : ''}No jobs yet: the next one for its schemes will start here. Numbers show after its first job.`));
  const rough = m.days.some((d) => d.rough);
  return h(
    'div',
    { class: 'mmeter' },
    h('b', {}, 'What it adds this week'),
    statTiles(
      [String(m.jobs), `job${m.jobs === 1 ? '' : 's'} run`, 'running'],
      [hrs(m.jobHours), 'of work run', 'running'],
      [saved(m.waitSavedHours, hrs), h('span', {}, 'waiting saved ', est()), 'done'],
      [saved(m.paidMinutesSaved, (n) => String(Math.round(n))), h('span', {}, 'paid GitHub minutes saved ', est()), 'done'],
    ),
    bars(m.days),
    h(
      'div',
      { class: 'muted small' },
      [
        m.share === null ? null : `${Math.round(m.share * 100)}% of all pool work this week.`,
        m.perigeeHoursSaved ? `Saved perigee ${hrs(Math.max(0, m.perigeeHoursSaved))} (estimate).` : null,
        m.gap === null ? 'Savings show after tonight’s replay.' : `The replay is within ${Math.round(m.gap * 100)}% of real waits this week.`,
        rough ? 'Grey days were more than 30% off: read them as rough.' : null,
      ]
        .filter(Boolean)
        .join(' '),
    ),
    h(
      'details',
      { class: 'mmeter-how small' },
      h('summary', {}, 'How “saved” is worked out'),
      h(
        'p',
        { class: 'muted' },
        'Each night Citadel replays the day’s CI jobs through the pool’s own placing, with every PC’s real online hours and spare room, once with this PC and once without it. A job no machine could take for 10 minutes goes where the pool would have sent it: GitHub’s runners, perigee, or on waiting. “Saved” is the difference over every scheme’s jobs, not only this PC’s. It is an estimate: run lengths come from the real week, when this PC was helping, so it reads a little low. Minion turns on PCs aren’t counted yet.',
      ),
    ),
  );
}
