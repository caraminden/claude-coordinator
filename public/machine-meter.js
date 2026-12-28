// What a lent PC adds, on its card (friends' PCs F6; Cara, 2026-11-29, picked take A, "A card on each PC"): this week's
// jobs and hours run there, which are facts, and the waiting and paid GitHub minutes it saved, which are the nightly
// replay's estimates (src/pc-meter.ts), with a bar a day and how close the replay came to the real waits.
import { h, pacificWeekday as weekday, pacificWeekdayClock as since } from './base.js';
import { emptyCard, moreHelp, statTiles } from './look.js';

/** @import { MachineMeter } from './machine-types.js' */

/** Hours as people read them: one decimal under 10. @param {number} n */
const hrs = (n) => `${n < 10 ? (Math.round(n * 10) / 10).toFixed(1) : Math.round(n)} h`;
const est = () => h('i', { class: 'mmeter-est' }, 'estimate');
/** A tile's value with the estimate tag after it. @param {string} v */
const estimated = (v) => [v, ' ', est()];
/** A saving, never shown under zero: a replay that ran a little faster without the PC is noise, not a cost. @param {number | null} n @param {(n: number) => string} fmt */
const saved = (n, fmt) => (n === null ? '–' : fmt(Math.max(0, n)));

/**
 * The week's bars: one a day, as tall as the jobs run with the count above, a day the replay was rough in pale grey.
 * @param {MachineMeter['days']} days
 */
function bars(days) {
  const most = Math.max(...days.map((d) => d.jobs), 0);
  const words = days.map((d) => `${weekday(d.day)}: ${d.jobs} job${d.jobs === 1 ? '' : 's'}, ${hrs(d.jobHours)}${d.waitSaved === null ? '' : `, ${hrs(Math.max(0, d.waitSaved))} waiting saved (estimate)`}${d.rough ? ', replay rough' : ''}`);
  return h(
    'div',
    { class: 'mmeter-bars', role: 'img', 'aria-label': `Jobs run a day this week. ${words.join('; ')}` },
    ...days.map((d, k) => {
      const bar = h('i', { class: d.rough ? 'rough' : null });
      bar.style.setProperty('--pct', `${most ? Math.max(d.jobs ? 4 : 0, (d.jobs / most) * 100).toFixed(1) : 0}%`);
      return h('span', { class: 'mmeter-day', title: words[k] }, h('span', { class: 'mmeter-n' }, String(d.jobs)), h('span', { class: 'mmeter-col' }, bar), h('span', { class: 'mmeter-label' }, k === days.length - 1 ? 'today' : weekday(d.day)));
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
    h(
      'div',
      { class: 'mmeter-head' },
      h('b', {}, 'What it adds this week'),
      moreHelp(
        'mmeter',
        'How “saved” is worked out',
        h(
          'p',
          { class: 'muted' },
          `${m.perigeeHoursSaved ? `This week it also saved perigee about ${hrs(Math.max(0, m.perigeeHoursSaved))}. ` : ''}Each night Citadel replays the day’s CI jobs by the pool’s placing rules and each kind of job’s measured use, with every PC’s real online hours and spare room, once with this PC and once without it. It leaves out the half minute or so a runner takes to start, spare runners, starts a PC refused, an owner being busy and pauses, so the replay waits less than the real pool did. A job no machine could take for 10 minutes goes where the pool would have sent it: GitHub’s runners, perigee, or on waiting. “Saved” is the difference over every scheme’s jobs, not only this PC’s. It is an estimate: run lengths come from the real week, when this PC was helping, so it reads a little low. Minion turns on PCs aren’t counted yet. A day where the replay of the real pool came more than 30% off the real waits is grey: read it as rough.`,
        ),
      ),
    ),
    statTiles(
      [String(m.jobs), `job${m.jobs === 1 ? '' : 's'}, ${hrs(m.jobHours)} of work`, 'running'],
      [m.waitSavedHours === null ? '–' : estimated(saved(m.waitSavedHours, hrs)), 'waiting saved', 'done'],
      [m.paidMinutesSaved === null ? '–' : estimated(saved(m.paidMinutesSaved, (n) => String(Math.round(n)))), 'paid GitHub minutes saved', 'done'],
    ),
    bars(m.days),
    h('div', { class: 'mmeter-line' }, [m.share === null ? null : `${Math.round(m.share * 100)}% of the pool’s work`, m.gap === null ? 'savings show after tonight’s replay' : `replay within ${Math.round(m.gap * 100)}% of real waits`, rough ? 'grey days: replay rough' : null].filter(Boolean).join(' · ')),
  );
}
