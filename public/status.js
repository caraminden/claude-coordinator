// Status (#1123; Josh, 2026-11-19: app vitals "alongside CI in a new "Status" page", the Citadel page "Combine
// with A4"), since #1423 the Releases page's Status tab: Citadel and the picked scheme's apps, the one picked showing its
// tiles, each with its last 8 days. It reads /api/status (src/status-page.ts) every 30 s and changes
// nothing. Every tile keeps its size whatever its numbers say, so a re-read moves nothing. The Status chip beside
// CI's opens that tab, its dot the worst verdict it shows.
import { ago, api, h, keepView, poller, pacificStamp, pacificIso, pacificClockBare, pacificClock, svg } from './base.js';
import { toast } from './ui/status.js';
import { emptyCard, hueRow, schemeTag, showFirst, toneChip } from './look.js';
import { optimistic } from './ui/optimistic.js';
import { settingsRow } from './settings.js';
import { workersPanel } from './workers.js';
import { capacityPanel } from './box-capacity.js';
import { dayStripsPanel } from './day-strips.js';
/** @import { Child } from './base.js' */
/** @import { AttentionItem } from './types/ci.js' */
/** @import { StatusApp, StatusChecks, StatusCitadel, StatusCpuRow, StatusData, StatusEaseNow, StatusEaseWaiting, StatusEaseHeld, StatusJob, StatusLook, StatusShipLine, StatusShipTarget, StatusSlowMoment, StatusStorm, StatusTone, StatusVerdict, StatusAnswer } from './types/status.js' */
/** @typedef {{ target: string, looks: Record<string, StatusLook>, verdict: StatusVerdict, ask: boolean }} Investigating */

const REFRESH_MS = 30_000;
const when = pacificStamp;
/** @param {string} day */
const dayLabel = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
/** @type {Record<string, string>} */
export const DOT = { ok: 'ready', warn: 'fix', bad: 'down' };
/** @type {Record<string, string>} */
const CHIP = { ok: 'ok', warn: 'warn', bad: 'danger' };
/** @type {Record<string, string>} */
export const WORD = { ok: 'OK', warn: 'Worth a look', bad: 'Needs a person' };
/** @param {StatusVerdict} v The verdict without its CI reading (#2354), its tone the loudest left. */
export function boxOnly(v) {
  const keep = v.tiles.flatMap((k, i) => (k === 'ci' ? [] : [i]));
  if (keep.length === v.tiles.length) return v;
  const tones = keep.map((i) => v.tones?.[i] ?? v.tone);
  /** @type {StatusTone} */
  const tone = tones.includes('bad') ? 'bad' : tones.includes('warn') ? 'warn' : 'ok';
  return { tone, reasons: keep.map((i) => v.reasons[i]), tiles: keep.map((i) => v.tiles[i]), tones };
}

/** @param {number[]} xs */
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
/** @param {number | null | undefined} n */
export function bytes(n) {
  if (n === null || n === undefined) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
/** @param {number | null | undefined} s */
export function secs(s) {
  if (s === null || s === undefined) return '–';
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}
/** @param {number} ms */
const span = (ms) => {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min`;
  const hrs = Math.floor(m / 60);
  return hrs < 48 ? `${hrs} h ${m % 60} min` : `${Math.floor(hrs / 24)} days ${hrs % 24} h`;
};
/** @param {number} n */
const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`);
/** @param {number} n @param {string} word */
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Eight daily bars, one hue, `bad[i]` of each drawn in the error hue on top; a hover title per day (its whole column is the
 * target). The last bar is today. Rounded data ends, 2px gaps; the height is fixed whatever the numbers.
 * @param {string[]} days
 * @param {number[]} counts
 * @param {{ bad?: number[] | null, tip?: (i: number) => string, label?: string }} [opts]
 */
export function dayBars(days, counts, { bad = null, tip = (i) => `${counts[i]}`, label } = {}) {
  const W = 160,
    H = 36,
    gap = 2,
    n = counts.length,
    bw = (W - gap * (n - 1)) / n;
  const max = Math.max(1, ...counts);
  /** @param {number} x @param {number} y @param {number} w @param {number} hgt @param {number} r */
  const top = (x, y, w, hgt, r) => (hgt <= 0 ? '' : `M${x},${y + hgt}V${y + Math.min(r, hgt)}Q${x},${y} ${x + Math.min(r, w / 2)},${y}H${x + w - Math.min(r, w / 2)}Q${x + w},${y} ${x + w},${y + Math.min(r, hgt)}V${y + hgt}Z`);
  const marks = counts.flatMap((c, i) => {
    const x = i * (bw + gap);
    const hgt = c ? Math.max(2, (c / max) * H) : 0;
    const b = bad ? Math.min(bad[i] ?? 0, c) : 0;
    const bh = b ? Math.max(2, (b / max) * H) : 0;
    /** @type {Element[]} */
    const out = [];
    // The good part sits on the baseline; the bad part is its top, with the rounded end.
    if (hgt - bh > 0) out.push(svg('path', { d: bh ? `M${x},${H}V${H - (hgt - bh)}H${x + bw}V${H}Z` : top(x, H - hgt, bw, hgt, 4), class: 'st-bar' }));
    if (bh) out.push(svg('path', { d: top(x, H - hgt, bw, bh, 4), class: 'st-bar bad' }));
    if (!c) out.push(svg('rect', { x, y: H - 1, width: bw, height: 1, class: 'st-zero' }));
    out.push(svg('rect', { x, y: 0, width: bw + gap, height: H, class: 'st-hit' }, svg('title', {}, `${dayLabel(days[i])}: ${tip(i)}`)));
    return out;
  });
  return h('figure', { class: 'st-chart' }, svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label ?? `last ${n} days` }, ...marks), h('figcaption', { class: 'st-axis' }, h('span', {}, dayLabel(days[0]).replace(/^\w+, /, '')), h('span', {}, 'today')));
}

/**
 * A week of hourly readings as a line, 0 to `max` (percentages by default), its rule at `rule`, with a hover title per hour.
 * @param {[number, ...(number | null)[]][]} series
 * @param {number} idx
 * @param {{ from: number, to: number, label: string, max?: number, rule?: number, tip?: (v: number) => string }} opts
 */
export function hourLine(series, idx, { from, to, label, max = 100, rule = 90, tip = (v) => `${v}% used at worst` }) {
  const W = 160,
    H = 36;
  /** @param {number} t */
  const x = (t) => ((t - from) / (to - from)) * W;
  /** @param {number} v */
  const y = (v) => H - (Math.min(v, max) / max) * H;
  const pts = series.map((s) => `${x(s[0]).toFixed(1)},${y(/** @type {number} */ (s[idx])).toFixed(1)}`);
  const step = Math.max(1, W / ((to - from) / 3_600_000));
  return h(
    'figure',
    { class: 'st-chart' },
    svg(
      'svg',
      { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label },
      svg('line', { x1: 0, x2: W, y1: y(rule), y2: y(rule), class: 'st-rule' }),
      pts.length > 1 ? svg('polyline', { points: pts.join(' '), class: 'st-line' }) : '',
      ...series.map((s) => svg('rect', { x: x(s[0]) - step / 2, y: 0, width: step, height: H, class: 'st-hit' }, svg('title', {}, `${when(s[0])}: ${tip(/** @type {number} */ (s[idx]))}`))),
    ),
    h('figcaption', { class: 'st-axis' }, h('span', {}, series.length ? `since ${when(series[0][0]).replace(/,? \d+:\d+.*$/, '')}` : 'no readings yet'), h('span', {}, 'now')),
  );
}

// Time to ship (#1132): one chart per ship target, "asked" to "live" per day as a median (blue) and the slow tail, the p90
// (orange), against the 10 minute line the Taskmaster's nudge fires at. A day is a button: it opens that day's ships as
// bars split into their steps. The day with the worst tail is open until a person picks another.
const SLOW_S = 600;
const STAGE_ORDER = ['line', 'rebase', 'test', 'build', 'deploy', 'restart', 'live'];
/** @type {Map<string, string | null>} */
const shipPick = new Map();
/** @param {string} day */
const shortDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'numeric', day: 'numeric' });
/** @param {(number | null)[]} vals @param {(i: number) => number} x @param {(v: number) => number} y */
const dayPath = (vals, x, y) => {
  let d = '';
  let pen = false;
  vals.forEach((v, i) => {
    if (v === null) pen = false;
    else {
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    }
  });
  return d;
};
/** @param {(number | null)[]} vals @param {(i: number) => number} x @param {(v: number) => number} y */
const dotPath = (vals, x, y) => vals.map((v, i) => (v === null ? '' : `M${x(i).toFixed(1)},${y(v).toFixed(1)}h0`)).join('');

/** @param {StatusShipTarget} t @param {string[]} days @param {() => void} redraw */
export function shipChart(t, days, redraw) {
  const n = days.length,
    W = 400,
    H = 110;
  const peak = Math.max(SLOW_S * 1.2, ...t.p90.filter((v) => v !== null));
  /** @param {number} i */
  const x = (i) => ((i + 0.5) / n) * W;
  /** @param {number} v */
  const y = (v) => H - (v / peak) * H;
  const worst = t.p90.reduce(/** @param {number} w @param {number | null} v @param {number} i */ (w, v, i) => (v !== null && (w < 0 || v > /** @type {number} */ (t.p90[w])) ? i : w), -1);
  const picked = shipPick.get(t.key);
  const pick = picked !== undefined && (picked === null || days.includes(picked)) ? picked : days[worst];
  /** @param {string} day */
  const choose = (day) => {
    shipPick.set(t.key, pick === day ? null : day);
    redraw();
  };
  const hits = days.map((day, i) =>
    svg(
      'rect',
      { x: (i / n) * W, y: 0, width: W / n, height: H, class: `st-hit${day === pick ? ' on' : ''}`, 'data-day': day, onclick: () => choose(day) },
      svg('title', {}, `${dayLabel(day)}: ${t.counts[i] ? `${plural(t.counts[i], 'ship')}, median ${secs(t.median[i])}, slowest tenth ${secs(t.p90[i])}` : 'no ships'}`),
    ),
  );
  const plot = h(
    'div',
    { class: 'st-plot' },
    svg(
      'svg',
      { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${t.title}: median and slowest-tenth time to ship, a day each` },
      svg('line', { x1: 0, x2: W, y1: y(SLOW_S), y2: y(SLOW_S), class: 'st-rule' }),
      svg('path', { d: dayPath(t.p90, x, y), class: 'st-line s2' }),
      svg('path', { d: dotPath(t.p90, x, y), class: 'st-dot s2' }),
      svg('path', { d: dayPath(t.median, x, y), class: 'st-line s1' }),
      svg('path', { d: dotPath(t.median, x, y), class: 'st-dot s1' }),
      ...hits,
    ),
    h('span', { class: 'st-rule-label muted' }, '10 min'),
  );
  /** @type {HTMLElement} */ (plot.querySelector('.st-rule-label')).style.setProperty('top', `${(y(SLOW_S) / H) * 100}%`);
  const buttons = h(
    'div',
    { class: 'st-days', role: 'group', 'aria-label': 'Pick a day to see its ships' },
    ...days.map((day, i) =>
      h(
        'button',
        {
          type: 'button',
          class: `st-day${day === pick ? ' on' : ''}${t.p90[i] !== null && t.p90[i] > SLOW_S ? ' slow' : ''}`,
          'aria-pressed': day === pick ? 'true' : 'false',
          onclick: () => choose(day),
        },
        h('span', {}, shortDay(day)),
        h('b', {}, t.counts[i] ? secs(t.p90[i]) : '–'),
      ),
    ),
  );
  return h(
    'section',
    { class: 'st-tile wide st-ship', 'data-key': t.key },
    h('h4', {}, `Time to ship · ${t.title}`),
    h('div', { class: 'st-legend' }, h('span', { class: 's1' }, 'Median'), h('span', { class: 's2' }, 'Slowest tenth (p90)'), h('span', { class: 'muted' }, 'asked to live, per day')),
    plot,
    buttons,
    pick ? shipWaterfall(t, pick) : h('p', { class: 'muted small st-pick' }, 'Pick a day to see its ships step by step.'),
    ix?.ask
      ? foot({
          target: ix.target,
          tile: shipTile(t.key),
          title: `Time to ship · ${t.title}`,
          value: `${t.counts.reduce((a, b) => a + b, 0)} ships this week`,
          sub: 'median and slowest tenth, asked to live',
          chart: days.map((d, i) => `${shortDay(d)} ${t.counts[i]} ships, median ${secs(t.median[i])}, p90 ${secs(t.p90[i])}`).join('; '),
          reasons: [],
        })
      : '',
  );
}

/** A ship chart's tile key: an app's is its own `ship-time`; each release chart on Citadel's page gets its own, so their looks don't mix. */
/** @param {string} key */
const shipTile = (key) =>
  key.startsWith('release:')
    ? `ship-${key
        .slice(8)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')}`.slice(0, 60)
    : 'ship-time';

/** That day's ships, slowest first (at most 8), each a bar of its steps; the rest of its time, the steps don't name, is grey. */
/** @param {StatusShipTarget} t @param {string} day */
function shipWaterfall(t, day) {
  const todays = t.ships.filter((s) => pacificIso(s.at) === day).sort((a, b) => b.took - a.took);
  const shown = todays.slice(0, 8);
  const order = [...new Set(todays.flatMap((s) => Object.keys(s.stages)))].sort((a, b) => (STAGE_ORDER.indexOf(a) + 1 || 99) - (STAGE_ORDER.indexOf(b) + 1 || 99));
  /** @param {string} name */
  const step = (name) => Math.min(order.indexOf(name) + 1, 6);
  const top = Math.max(1, ...shown.map((s) => s.took));
  /** @param {StatusShipTarget['ships'][number]} s */
  const row = (s) => {
    const named = sum(Object.values(s.stages));
    /** @type {[string, number, number][]} */
    const segs = [...order.filter((k) => s.stages[k]).map((k) => /** @type {[string, number, number]} */ ([k, s.stages[k], step(k)])), ...(s.took - named > 1 ? [/** @type {[string, number, number]} */ (['other', s.took - named, 0])] : [])];
    const bar = h(
      'div',
      { class: 'st-wbar', role: 'img', 'aria-label': `${secs(s.took)}: ${segs.map(([k, v]) => `${k} ${secs(v)}`).join(', ')}` },
      ...segs.map(([k, v, i]) => {
        const el = h('i', { class: 'st-seg', 'data-step': i, title: `${k}: ${secs(v)}` });
        el.style.setProperty('width', `${(v / top) * 100}%`);
        return el;
      }),
    );
    return h('li', { class: s.took > SLOW_S ? 'slow' : '' }, h('span', { class: 'muted' }, pacificClockBare(s.at)), bar, h('b', {}, secs(s.took)));
  };
  return h(
    'div',
    { class: 'st-water' },
    h('div', { class: 'st-water-head' }, h('b', {}, dayLabel(day)), h('span', { class: 'muted' }, todays.length ? `${plural(todays.length, 'ship')}, slowest first` : 'No ships that day')),
    todays.length ? h('div', { class: 'st-legend' }, ...order.map((k) => h('span', { class: 'st-key', 'data-step': step(k) }, k)), h('span', { class: 'st-key', 'data-step': 0 }, 'other')) : '',
    h('ul', { class: 'st-wlist' }, ...shown.map(row)),
    todays.length > shown.length ? h('p', { class: 'muted small' }, `and ${todays.length - shown.length} quicker`) : '',
  );
}

/** A tile: its name, the headline, one line under it, then a chart or a list. Fixed height, so a re-read moves nothing. */
// Investigate (#1273; Cara, 2026-11-20: "each of the boxes should have an "investigate" button that sends the data to the relevant
// taskmaster"): each tile's foot says who is on it, a link to the minion that quotes its tag, and its button sends the tile's numbers
// to your own Taskmaster in its scheme. `ix` is the target the tiles being drawn belong to, set by draw.
/** @type {Investigating | null} */
let ix = null;
/** This page's own clicks by tag, kept so a re-read before the server shows them still says Sent. */
/** @type {Map<string, { at: number, busy: boolean }>} */
const asks = new Map();
/** @param {StatusLook | undefined} look @param {{ at: number } | undefined} ask */
const lookLine = (look, ask) => {
  const m = look?.minion;
  if (m) return h('span', { class: 'st-look' }, m.closed ? 'Looked into by ' : 'Looking into it: ', h('a', { href: `#/p/${m.project}/t/${m.number}`, title: m.title }, `#${m.number} ${m.title}`.trim()));
  const sent = Math.max(look?.sentAt ?? 0, ask?.at ?? 0);
  return h('span', { class: 'st-look muted' }, sent ? `Sent ${pacificClock(sent)}` : 'Nobody on it');
};
/** What each tile drawn last would send, by tag: the strip's Investigate on its reading sends the same (#2354). @type {Map<string, Record<string, unknown>>} */
const payloads = new Map();
/** The newest foot drawn per tag: a reply that lands after a re-read paints the button on screen, not the one it replaced. */
/** @type {Map<string, (busy: boolean) => void>} */
const feet = new Map();
/** @param {string} x @param {number} n */
const clip = (x, n) => (x.length > n ? `${x.slice(0, n - 1)}…` : x);
/** @param {{ target: string, tile: string, title: string, value: Child, sub?: Child, chart?: string, reasons: string[] }} raw */
function foot(raw) {
  // Clipped to what the server takes, so a long backups list still sends.
  const payload = { ...raw, title: clip(raw.title, 60), value: clip(String(raw.value), 200), sub: clip(String(raw.sub ?? ''), 400), chart: clip(raw.chart ?? '', 2000), reasons: raw.reasons.slice(0, 10).map((r) => clip(r, 300)) };
  const tag = `${payload.target}/${payload.tile}`;
  payloads.set(tag, payload);
  const look = /** @type {Investigating} */ (ix).looks[payload.tile];
  const btn = h('button', { type: 'button', class: 'secondary st-ask' }, 'Investigate');
  const el = h('div', { class: 'st-foot' }, lookLine(look, asks.get(tag)), btn);
  // The button keeps its width whatever it says, so Sent and back moves nothing.
  /** @param {boolean} busy */
  const paint = (busy) => {
    /** @type {ChildNode} */ (el.firstChild).replaceWith(lookLine(look, asks.get(tag)));
    btn.disabled = busy;
    btn.textContent = busy ? 'Sent' : 'Investigate';
  };
  feet.set(tag, paint);
  if (asks.get(tag)?.busy) paint(true);
  const send = () => {
    const prev = asks.get(tag);
    asks.set(tag, { at: Date.now(), busy: true });
    paint(true);
    api('api/status/investigate', { method: 'POST', body: payload }).then(
      () => {
        asks.set(tag, { at: /** @type {{ at: number }} */ (asks.get(tag)).at, busy: false });
        setTimeout(() => feet.get(tag)?.(false), 3000);
      },
      (err) => {
        if (prev) asks.set(tag, prev);
        else asks.delete(tag);
        feet.get(tag)?.(false);
        toast(`Couldn't send ${payload.title} to your Taskmaster: ${/** @type {Error} */ (err).message}`, { action: { label: 'Retry', run: send } });
      },
    );
  };
  btn.onclick = send;
  return el;
}
/**
 * @param {string} name
 * @param {Child} value
 * @param {Child} sub
 * @param {Child} [body]
 * @param {{ tone?: string | null, wide?: boolean, key?: string | null, chart?: string }} [opts]
 */
const tile = (name, value, sub, body = null, { tone = null, wide = false, key = null, chart = '' } = {}) =>
  h(
    'section',
    { class: `st-tile${wide ? ' wide' : ''}`, 'data-tone': tone, 'data-tile': key },
    h('h4', {}, name),
    h('b', { class: 'st-value' }, value),
    h('div', { class: 'st-sub muted' }, sub),
    body ?? h('div', { class: 'st-chart st-empty' }),
    key && ix?.ask ? foot({ target: ix.target, tile: key, title: name, value, sub, chart, reasons: ix.verdict.reasons.filter((_, i) => /** @type {Investigating} */ (ix).verdict.tiles?.[i] === key) }) : '',
  );
/** A chart's numbers for the Taskmaster: a week by day, or the last day by hour. */
/** @param {string[]} days @param {readonly unknown[]} xs */
const perDay = (days, xs) => days.map((d, i) => `${shortDay(d)} ${xs[i]}`).join(', ');
/** @param {[number, ...unknown[]][]} series @param {number} idx */
const perHour = (series, idx) =>
  series
    .slice(-24)
    .map((s) => `${pacificClockBare(s[0])} ${s[idx]}`)
    .join(', ');
/** @param {{ key: string, title: string, note: string }} s */
const slot = (s) => h('section', { class: 'st-tile st-slot', 'data-slot': s.key }, h('h4', {}, s.title), h('div', { class: 'st-sub muted' }, s.note));

/** Every periodic job (#1311): how often, its last run and how long it took; overdue (3 periods without a run), slow (over 1 s) or failing ones first. */
/** @param {StatusJob[]} jobs @param {number} now */
function jobsTile(jobs, now) {
  /** @param {StatusJob} j @returns {[string, string][]} */
  const flags = (j) => /** @type {[string, string][]} */ ([j.overdue && ['danger', 'overdue'], j.slow && ['warn', 'slow'], j.error && /** @type {number} */ (j.errorAt) >= (j.last ?? 0) && ['danger', 'failed']].filter(Boolean));
  const bad = jobs.filter((j) => flags(j).length);
  /** @param {number} ms */
  const every = (ms) => (ms >= 3_600_000 ? `every ${ms / 3_600_000} h` : ms >= 60_000 ? `every ${ms / 60_000} min` : `every ${ms / 1000} s`);
  const sorted = [...bad, ...jobs.filter((j) => !flags(j).length)];
  return tile(
    'Jobs',
    bad.length ? `${plural(bad.length, 'job')} to look at` : 'All running',
    `${plural(jobs.length, 'periodic job')}; a slow one's freeze, if any, is on Stalls`,
    h(
      'ul',
      { class: 'st-list st-jobs' },
      ...sorted
        .flatMap((j) => [
          h(
            'li',
            {},
            h('code', {}, j.name),
            h('span', { class: 'muted' }, `${every(j.ms)} · ${j.last ? `last ${ago(j.last)}${j.took !== null ? `, took ${j.took < 1000 ? `${j.took} ms` : secs(j.took / 1000)}` : ', running'}` : 'not run yet'}${j.fails ? ` · ${plural(j.fails, 'failure')}` : ''}`),
            ...flags(j).map(([tone, word]) => toneChip(tone, word)),
          ),
          // The last error under its job, in full: a fixed-width list row would cut it.
          j.error ? h('li', { class: 'st-job-error muted' }, `${j.name}: last error ${ago(/** @type {number} */ (j.errorAt))}: ${j.error}`) : '',
        ])
        .filter(Boolean),
    ),
    {
      tone: bad.some((j) => j.overdue || flags(j).some(([t]) => t === 'danger')) ? 'bad' : bad.length ? 'warn' : null,
      wide: true,
      key: 'jobs',
      chart: bad
        .map(
          (j) =>
            `${j.name}: ${flags(j)
              .map((f) => f[1])
              .join(', ')}${j.error ? ` (${j.error})` : ''}`,
        )
        .join('; '),
    },
  );
}

/** The standing checks (#1415): Citadel's recovery promises, checked hourly; each broken one with its check and since when. Report only. */
/** @param {StatusChecks} c @param {number} now */
function checksTile(c, now) {
  const found = c.last?.findings ?? [];
  const named = new Map(c.checks.map((x) => /** @type {[string, string]} */ ([x.name, x.promise])));
  const sub = c.last ? `${plural(c.checks.length, 'promise')} checked hourly · last ${ago(c.last.ranAt)}${c.last.error ? ` · last run failed: ${c.last.error}` : ''}` : `${plural(c.checks.length, 'promise')} checked hourly, from a few minutes after a start`;
  const list = found.length ? found.map((f) => h('li', { title: named.get(f.check) ?? '' }, h('code', {}, f.check), h('span', {}, f.text), h('span', { class: 'muted' }, `since ${ago(f.since)}`))) : c.checks.map((x) => h('li', {}, h('code', {}, x.name), h('span', { class: 'muted' }, x.promise)));
  return tile('Standing checks', !c.last ? 'Not run yet' : found.length ? `${plural(found.length, 'broken promise')}` : c.last.error ? 'Last run failed' : 'All kept', sub, h('ul', { class: 'st-list st-checks' }, ...list), {
    tone: found.length || c.last?.error ? 'warn' : null,
    wide: true,
    key: 'checks',
    chart: found.map((f) => `${f.check}: ${f.text}`).join('; '),
  });
}

/** CPU by source (#1332): cores each source averaged over the last hour, day and week with its kernel share, and the week by hour as stacked bars. */
const GROUP_CLASS = ['server', 'turns', 'containers', 'builds', 'godot', 'apps', 'mine', 'others'];
/** @param {StatusCitadel['host']['cpu']} cpu @param {number} now */
function cpuTile(cpu, now) {
  const { windows: w, hours, groups } = cpu;
  /** @param {number} x */
  const cores = (x) => (x >= 10 ? x.toFixed(0) : x.toFixed(2));
  const wk = w.week;
  /** @param {StatusCitadel['host']['cpu']['windows']['hour']} win @param {string} key */
  const lookup = (win, key) => win.rows.find((r) => r.key === key);
  /** The row of a key one of the windows has: it is there where this is used. */
  const row = (/** @type {typeof w.hour} */ win, /** @type {string} */ key) => /** @type {StatusCpuRow} */ (lookup(win, key));
  const keys = [...new Set([...w.hour.rows, ...w.day.rows, ...w.week.rows].map((r) => r.key))].sort((a, b) => (lookup(wk, b)?.cores ?? 0) - (lookup(wk, a)?.cores ?? 0));
  /** @param {typeof w.hour} win @param {string} key */
  const cell = (win, key) => {
    const r = lookup(win, key);
    return h('td', { class: 'num' }, r ? cores(r.cores) : '–');
  };
  const table = h(
    'table',
    { class: 'st-cpu-table' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Source'), h('th', { class: 'num' }, 'Hour'), h('th', { class: 'num' }, 'Day'), h('th', { class: 'num' }, 'Week'), h('th', { class: 'num' }, 'Kernel (week)'))),
    h(
      'tbody',
      {},
      ...keys.map((k) => {
        const r = lookup(wk, k) ?? lookup(w.day, k) ?? lookup(w.hour, k);
        return h('tr', {}, h('td', {}, /** @type {StatusCpuRow} */ (r).label), cell(w.hour, k), cell(w.day, k), cell(w.week, k), h('td', { class: 'num' }, lookup(wk, k) ? `${Math.round(row(wk, k).kernel * 100)}%` : '–'));
      }),
    ),
    h(
      'tfoot',
      {},
      ...(w.hour.host || w.week.host ? [h('tr', {}, h('td', {}, 'Host busy (kernel)'), ...[w.hour, w.day, w.week].map((x) => h('td', { class: 'num' }, x.host ? `${cores(x.host.busy)} (${cores(x.host.kernel)})` : '–')), h('td', {}))] : []),
      ...(w.week.host ? [h('tr', {}, h('td', {}, 'Waiting on disk · processes started a second'), ...[w.hour, w.day, w.week].map((x) => h('td', { class: 'num' }, x.host ? `${cores(x.host.iowait)} · ${x.host.started.toFixed(1)}` : '–')), h('td', {}))] : []),
    ),
  );
  const from = now - 7 * 86_400_000,
    W = 400,
    H = 90;
  const per = hours.map((hr) => ({ at: hr.at, vals: groups.map((g) => (hr.seconds ? (hr.groups[g.key] ?? 0) / hr.seconds : 0)) }));
  const max = Math.max(1, ...per.map((p) => sum(p.vals)));
  const bw = W / (7 * 24);
  const bars = per.flatMap((p) => {
    let y = H;
    return p.vals
      .map((v, i) => {
        const hgt = (v / max) * H;
        y -= hgt;
        return hgt > 0.2 ? svg('rect', { x: ((p.at - from) / (7 * 86_400_000)) * W, y: y.toFixed(1), width: Math.max(0.5, bw - 0.3), height: hgt.toFixed(1), class: `st-cpu-bar g-${GROUP_CLASS[i] ?? 'mine'}` }, svg('title', {}, `${when(p.at)}: ${groups[i].label} ${cores(v)} cores`)) : '';
      })
      .filter(Boolean);
  });
  const chart = h(
    'figure',
    { class: 'st-chart st-cpu-chart' },
    svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Cores used each hour of the week, stacked by source' }, ...bars),
    h('figcaption', { class: 'st-axis' }, h('span', {}, `up to ${cores(max)} cores`), h('span', {}, 'now')),
  );
  const legend = h('div', { class: 'st-legend st-cpu-legend' }, ...groups.map((g, i) => h('span', { class: `g-${GROUP_CLASS[i] ?? 'mine'}` }, g.label)));
  const top = lookup(wk, keys[0]);
  return tile('CPU by source', top ? `${top.label} ${cores(top.cores)} cores` : 'No reading yet', "Cores each source averaged, from each unit's own counters read every 5 minutes; other users as one total", h('div', { class: 'st-cpu' }, chart, legend, table), {
    wide: true,
    key: 'cpu-sources',
    chart: keys
      .slice(0, 8)
      .map((k) => `${lookup(wk, k)?.label ?? k}: hour ${lookup(w.hour, k) ? cores(row(w.hour, k).cores) : '–'}, day ${lookup(w.day, k) ? cores(row(w.day, k).cores) : '–'}, week ${lookup(wk, k) ? cores(row(wk, k).cores) : '–'}`)
      .join('; '),
  });
}

/** How old a live reading is, to the second ("read 4 s ago"); the 5-minute rows stay on `ago`. */
/** @param {number} at */
const readAge = (at) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `read ${s} s ago` : `read ${ago(at)}`;
};
/** While the box is easing or tight, the headline tiles say so from the live reading: warn for easing, bad for tight. */
/** @param {StatusEaseNow | null} n */
const easeTone = (n) => (n ? (n.level === 'tight' ? 'bad' : 'warn') : null);
/** "reclaiming 98,233 pages/s, swapping out 40 MB/s", the numbers the 5 s reading has. */
/** @param {StatusEaseNow} n */
const churn = (n) => `${n.reclaim != null ? `reclaiming ${n.reclaim.toLocaleString('en-US')} pages/s` : 'under its memory line'}${n.swapOut ? `, swapping out ${Math.round(n.swapOut / 1e6)} MB/s` : ''}`;

/** @param {StatusCitadel} c @param {string[]} days @param {number} now */
function citadelTiles(c, days, now) {
  const n = c.easing?.now ?? null;
  const today = days.length - 1;
  const lastStall = c.stalls.last;
  const host = c.host.latest;
  const mem = host ? Math.round((1 - host.mem_avail / host.mem_total) * 100) : null;
  const disk = host ? Math.round((1 - host.disk_free / host.disk_total) * 100) : null;
  const from = now - days.length * 24 * 3_600_000;
  // Ships, CI on main and the CI desktop are the CI and Releases pages' (#2354): Status keeps the box's own readings.
  return [
    tile(
      'Memory',
      n && n.free != null && host ? `${bytes(n.free)} free · ${n.level === 'tight' ? 'tight' : 'easing'}` : mem === null ? 'No reading yet' : `${mem}% used`,
      n && n.free != null && host ? `${n.at ? `${readAge(n.at)} · ` : ''}${churn(n)}` : host ? `${bytes(host.mem_avail)} free of ${bytes(host.mem_total)} · Citadel's server ${bytes(host.rss)}` : 'Read every 5 minutes',
      hourLine(c.host.series, 1, { from, to: now, label: 'memory used each hour, at its worst' }),
      {
        tone: easeTone(n) ?? (mem !== null && mem >= 90 ? 'warn' : null),
        key: 'memory',
        chart: `% used, hourly worst: ${perHour(c.host.series, 1)}`,
      },
    ),
    tile(
      'CPU',
      n ? `load ${Math.round(n.load1)} on ${c.host.cores} cores` : host ? `load ${Math.round(host.load1)} on ${c.host.cores} cores` : 'No reading yet',
      n
        ? `${n.level === 'tight' ? 'Tight' : 'Easing'} on memory · ${n.load1 > c.host.cpuWarn ? `over ${c.host.cpuWarn}, so slow` : `under ${c.host.cpuWarn}`}${n.at ? ` · ${readAge(n.at)}` : ''}`
        : c.host.peak
          ? `Load is tasks running or waiting, not a percent · Peak ${Math.round(c.host.peak.load1)} at ${pacificClockBare(c.host.peak.at)} · warns over ${c.host.cpuWarn} for ${c.host.cpuWarnMin} min`
          : 'Read every 5 minutes',
      hourLine(c.host.series, 3, { from, to: now, label: 'load each hour, at its highest', max: Math.max(c.host.cpuWarn * 1.25, ...c.host.series.map((s) => s[3] ?? 0)), rule: c.host.cpuWarn, tip: (v) => `load ${v} at its highest` }),
      { tone: easeTone(n) ?? (c.verdict.tiles?.includes('cpu') ? 'warn' : null), key: 'cpu', chart: `load, hourly highest: ${perHour(c.host.series, 3)}` },
    ),
    tile('Uptime', `up ${span(now - c.uptime.bootAt)}`, `Started ${when(c.uptime.bootAt)}: ${c.uptime.reason ?? 'no reason on record yet'}`, dayBars(days, c.uptime.restarts, { tip: (i) => plural(c.uptime.restarts[i], 'start'), label: 'starts a day' }), {
      tone: c.uptime.reason?.startsWith('a restart') && now - c.uptime.bootAt < 86_400_000 ? 'warn' : null,
      key: 'uptime',
      chart: `starts a day: ${perDay(days, c.uptime.restarts)}`,
    }),
    tile(
      'Stalls',
      plural(c.stalls.counts[today], 'stall') + ' today',
      lastStall
        ? `${c.stalls.afterBoot?.[today] ? `${c.stalls.afterBoot[today]} of them just after a start · ` : ''}Longest today ${secs(c.stalls.longest[today])} · the last ${ago(lastStall.at)}${lastStall.seconds !== null ? `, ${lastStall.seconds} s` : ''}${lastStall.cause ? `: ${lastStall.cause}` : ''}${lastStall.work ? ` in ${lastStall.work}` : ''}${lastStall.afterBoot ? ' (just after a start)' : ''}`
        : 'None this week',
      dayBars(days, c.stalls.counts, { tip: (i) => `${plural(c.stalls.counts[i], 'stall')}${c.stalls.afterBoot?.[i] ? ` (${c.stalls.afterBoot[i]} just after a start)` : ''}${c.stalls.counts[i] ? `, longest ${c.stalls.longest[i]} s` : ''}`, label: 'event-loop stalls a day' }),
      { key: 'stalls', chart: `stalls a day, those just after a start included: ${perDay(days, c.stalls.counts)}; of them just after a start: ${perDay(days, c.stalls.afterBoot ?? days.map(() => 0))}; longest a day (s): ${perDay(days, c.stalls.longest)}` },
    ),
    stormTile(c.storms, days, now),
    easeTile(c.easing, days, now),
    ...(c.jobs?.length ? [jobsTile(c.jobs, now)] : []),
    ...(c.checks ? [checksTile(c.checks, now)] : []),
    ...(c.host.cpu ? [cpuTile(c.host.cpu, now)] : []),
    answerTile(c.host.answer, now, n),
    ...(c.slow ? [slowTile(c.slow)] : []),
    cacheTile(c.host, now, c.verdict),
    tile(
      'Starved',
      host?.cpu_psi == null ? 'No reading yet' : `CPU ${host.cpu_psi}% · memory ${host.mem_psi ?? 0}%`,
      'Share of the last minute work waited. Pauses at 50% CPU (cores busy) or 20% memory',
      hourLine(
        c.host.series.filter((s) => s[4] != null),
        4,
        { from, to: now, label: 'CPU pressure each hour, at its highest', rule: 50, tip: (v) => `CPU pressure ${v}% at its highest` },
      ),
      { tone: c.host.starved ? 'warn' : null, key: 'pressure', chart: `CPU pressure %, hourly highest: ${perHour(c.host.series, 4)}; memory pressure %: ${perHour(c.host.series, 5)}` },
    ),
    tile('Disk', disk === null ? 'No reading yet' : `${disk}% used`, host ? `${bytes(host.disk_free)} free of ${bytes(host.disk_total)}` : 'Read every 5 minutes', hourLine(c.host.series, 2, { from, to: now, label: 'disk used each hour, at its worst' }), {
      tone: disk !== null && disk >= 90 ? 'warn' : null,
      key: 'disk',
      chart: `% used, hourly worst: ${perHour(c.host.series, 2)}`,
    }),
    tile(
      'Services',
      c.unitsFailed ? "Couldn't read them" : !c.units.length ? 'Not read here' : c.units.some((u) => u.active === 'failed') ? 'One has failed' : 'All running',
      c.unitsFailed ? 'Reading them failed; the next read tries again' : c.units.length ? `${c.units.filter((u) => u.load !== 'not-found').length} installed on this server` : "This server can't read its services",
      h('ul', { class: 'st-list' }, ...c.units.map((u) => h('li', {}, h('code', {}, u.unit), toneChip(u.load === 'not-found' ? 'neutral' : u.active === 'failed' ? 'danger' : u.active === 'active' ? 'ok' : 'neutral', u.load === 'not-found' ? 'not installed' : u.sub || u.active)))),
      { tone: c.unitsFailed ? 'warn' : c.units.some((u) => u.active === 'failed') ? 'bad' : null, key: 'services', chart: c.units.map((u) => `${u.unit} ${u.load === 'not-found' ? 'not installed' : u.sub || u.active}`).join(', ') },
    ),
    backupTile(c.backup, now),
    ...c.slots.map(slot),
  ];
}

/**
 * Answer time (#1559): one real GET /api/health a second from a worker thread, closed into a window every 5 minutes. The tile shows the
 * newest probe (and beside it a reader thread's, #1628), the last window's p95 against the target and the last day's p95 as a line with the target's p95 as its rule.
 */
/** @param {number | null | undefined} v */
const ms = (v) => (v == null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
/** @param {StatusAnswer} a @param {number} now @param {StatusEaseNow | null} n */
function answerTile(a, now, n) {
  const key = 'answer';
  if (!a?.probing) return tile('Answer time', 'Not probing here', 'Only the live server probes', h('div', {}, toneChip('neutral', 'Off here')), { key, chart: '' });
  const l = a.latest,
    t = a.target;
  const target = `Target: 95% within ${ms(t.p95)}, 99% within ${ms(t.p99)}, none over ${ms(t.max)}, at load up to ${t.load} and ${t.turns} running turns`;
  const max = Math.max(a.line.p95 * 2, ...a.rows.map((r) => r[2]));
  return tile(
    'Answer time',
    a.now == null && !l ? 'No reading yet' : `${ms(a.now)} now${a.reader != null ? ` · readers ${ms(a.reader)}` : ''}`,
    `${n ? `${n.level === 'tight' ? 'Tight' : 'Easing'} on memory, so answers may be slow · ` : ''}${l ? `Last 5 min: p95 ${ms(l.p95)}, p99 ${ms(l.p99)}, worst ${ms(l.max)} · target p95 ${ms(t.p95)}, p99 ${ms(t.p99)}` : `target p95 ${ms(t.p95)}, p99 ${ms(t.p99)}`}`,
    hourLine(a.rows, 2, { from: now - 24 * 3_600_000, to: now, label: 'answer time p95 for each 5 minutes over the last day', max, rule: t.p95, tip: (v) => `p95 ${ms(v)}` }),
    {
      tone: easeTone(n) ?? (a.alert ? 'warn' : null),
      key,
      chart: `${target}; p95 per 5 min, last day: ${a.rows
        .slice(-24)
        .map((r) => `${pacificClockBare(r[0])} ${ms(r[2])}`)
        .join(', ')}; alert line p95 ${ms(a.line.p95)}, p99 ${ms(a.line.p99)}`,
    },
  );
}

/** Where a page was (its address then), in words: `scheme` is its scheme's name when the viewer may see it. */
/** @param {string} page @param {string | null | undefined} scheme */
export function slowPlace(page, scheme) {
  const of = scheme ?? 'a scheme';
  /** @param {string} w */
  const named = (w) => `${w[0].toUpperCase()}${w.slice(1).replace(/-/g, ' ')} page`;
  if (/^#\/(p\/\d+\/)?t\/\d+/.test(page)) return scheme ? `a minion in ${scheme}` : 'a minion';
  const m = /^#\/p\/\d+(?:\/([a-z-]+))?/.exec(page);
  if (m) return m[1] ? `${of}'s ${named(m[1])}` : of;
  if (!page || /^#\/(home)?$/.test(page)) return 'Home';
  const top = /^#\/([a-z-]+)/.exec(page);
  return top ? `the ${named(top[1])}` : page;
}
/** @param {number} v */
const s1 = (v) => `${(v / 1000).toFixed(1)} s`;
/** What the moment was waiting on: "Opening Citadel", "Opening Seeded's Status page", "Waiting for GET /api/status on the Status page". */
/** @param {StatusSlowMoment} m */
const slowDoing = (m) => (m.kind === 'freeze' ? `The tab was frozen on ${slowPlace(m.page, m.scheme)}` : m.kind === 'load' ? 'Opening Citadel' : m.kind === 'open' ? `Opening ${slowPlace(m.page, m.scheme)}${m.what ? `, slowest ${m.what}` : ''}` : `Waiting for ${m.what} on ${slowPlace(m.page, m.scheme)}`);
/** Where its time went, parts under 0.05 s left out: "0.1 s server, 0.2 s network, 19.8 s the tab was frozen". */
/** @param {StatusSlowMoment} m */
const slowSplit = (m) => {
  if (m.kind === 'freeze') return '';
  /** @type {[number | null, string][]} */
  const parts = [
    [m.refused_ms ?? null, 'the server was too busy to answer'],
    [m.server_ms, 'server'],
    [m.network_ms, m.server_ms == null ? 'with no answer from the server' : 'network'],
    [m.tab_ms, 'the tab was frozen'],
  ];
  return parts
    .filter(/** @param {[number | null, string]} p @returns {p is [number, string]} */ (p) => p[0] != null && p[0] >= 50)
    .map(([v, w]) => `${s1(v)} ${w}`)
    .join(', ');
};
/** What held the tab (#3108): "Our code 3.1 s, mostly renderHistory › drawEvent in thread.js (1.9 s) · Measuring the page took 0.8 s of our code's time · Drawing 0.4 s · Unexplained 0.2 s · 3,412 chat items drawn in Everyone", in parts. None when it wasn't kept. */
/** @param {StatusSlowMoment} m */
const slowHeld = ({ held }) => {
  if (!held) return [];
  const { by = [], script = 0, render = 0, busy = 0, other = 0, mostly, drawn, view } = held;
  const layout = by.reduce((n, [, , ms]) => n + ms, 0);
  // Without the browser's own samples, what started the longest script is all there is.
  const most = mostly ?? (by[0]?.[1] >= 50 ? [by[0][0], by[0][1]] : null);
  return [
    script >= 50 || (mostly?.[1] ?? 0) >= 50 ? `Our code ${s1(Math.max(script, mostly?.[1] ?? 0))}${most ? `, mostly ${most[0]} (${s1(most[1])})` : ''}` : '',
    layout >= 50 ? `Measuring the page took ${s1(layout)} of our code's time` : '',
    render >= 50 ? `Drawing ${s1(render)}` : '',
    busy >= 50 ? `Busy outside our scripts ${s1(busy)}` : '',
    other >= 50 ? `Unexplained ${s1(other)}` : '',
    drawn ? `${drawn.toLocaleString('en-US')} ${drawn === 1 ? 'chat item' : 'chat items'} drawn${view ? ` in ${view === 'mine' ? 'Mine' : 'Everyone'}` : ''}` : '',
  ].filter(Boolean);
};
/** One slow moment in plain words (#1752): "20.1 s opening Citadel: 0.1 s server, 0.2 s network, 19.8 s the tab was frozen". */
/** @param {StatusSlowMoment} m */
export function slowWords(m) {
  const doing = slowDoing(m),
    split = slowSplit(m);
  return `${s1(m.total_ms)} ${doing[0].toLowerCase()}${doing.slice(1)}${split ? `: ${split}` : ''}`;
}
/** What took most of it, as [hue, chip tone, word]: the server (answering, or too busy to), the network or the tab. */
/** @param {StatusSlowMoment} m @returns {[string, string, string, number?]} */
const slowCause = (m) =>
  m.server_ms == null && m.network_ms >= Math.max(m.tab_ms, m.refused_ms ?? 0)
    ? ['muted', 'neutral', 'no answer']
    : // No answer came, so the server and the network can't be told apart.
      /** @type {[string, string, string, number][]} */ ([
        ['danger', 'danger', 'server', m.server_ms ?? 0],
        ['danger', 'danger', 'server busy', m.refused_ms ?? 0],
        ['running', 'info', 'network', m.network_ms],
        ['waiting', 'warn', 'tab frozen', m.tab_ms],
      ]).reduce((a, b) => (b[3] > a[3] ? b : a));
/** A request's path, free to wrap after each slash but the leading one, rather than mid-word. */
/** @param {string} text */
const pathText = (text) => text.split(/(?<=\w\/)/).flatMap((part, i) => (i ? [h('wbr'), part] : [part]));
/** A number and its "s" kept on one line. @param {string} text */
const whole = (text) => text.replace(/(\d) s\b/g, '$1\u00a0s');
/** Slow moments (#1752): every load, click or freeze over 2 s on people's pages in the last day, and where its time went. */
/** @param {StatusCitadel['slow']} slow */
function slowTile(slow) {
  /** @param {StatusSlowMoment} m */
  const row = (m) => {
    const [hue, tone, cause] = slowCause(m);
    return hueRow(
      { hue, lead: s1(m.total_ms) },
      h('div', {}, ...pathText(slowDoing(m))),
      h('div', { class: 'st-slow-split' }, toneChip(tone, cause), ' ', whole(slowSplit(m))),
      ...slowHeld(m).map((part) => h('div', { class: 'st-slow-held' }, ...pathText(whole(part)))),
      h('div', { class: 'muted' }, `${pacificClock(m.at)} · ${m.person} · ${m.device}`),
    );
  };
  const about =
    'Pages note any wait over 2 s and whether the server, the network or the tab took it. Server busy: the server said to try again, and the page asked until it got through or gave up. Busy outside our scripts: the browser restyling the page, or an extension. Unexplained: most likely the computer or the browser itself';
  // What held the tab goes with the three longest only: the chart sent with Investigate is cut at 2,000 characters.
  const longest = [...slow.rows.slice(0, 10)].sort((a, b) => b.total_ms - a.total_ms).slice(0, 3);
  return tile(
    'Slow moments',
    slow.count ? `${slow.count} in the last day` : 'None in the last day',
    slow.count ? `The longest ${s1(slow.longest)} · ${about[0].toLowerCase()}${about.slice(1)}` : about,
    slow.count ? showFirst({ key: 'st-slow', noun: 'moments', items: slow.rows.map(row) }) : emptyCard('No slow moments', "A wait over 2 s on anyone's page shows here"),
    {
      wide: true,
      key: 'slow',
      chart: slow.rows
        .slice(0, 10)
        .map((m) => `${pacificClockBare(m.at)} ${m.person} (${m.device}): ${slowWords(m)}${longest.includes(m) && slowHeld(m).length ? `. ${slowHeld(m).join(' · ')}` : ''}`)
        .join('; '),
    },
  );
}

/**
 * File cache (#1501): how much of the database is in memory and how hard the kernel discards and re-reads file cache. A database
 * mostly out of memory is what stalled the server for two days (#1492); the alert is a 'cache-cold' event in the verdict.
 */
/** @param {StatusCitadel['host']} host @param {number} now @param {StatusVerdict} verdict */
function cacheTile(host, now, verdict) {
  const l = host.latest;
  const from = now - 8 * 24 * 3_600_000;
  /** @param {number | null | undefined} pages */
  const MB = (pages) => (pages == null ? '-' : `${((pages * 4) / 1024).toFixed(1)} MB/s`);
  if (!l || l.db_size == null) return tile('File cache', 'No reading yet', 'Read every 5 minutes', null, { key: 'cache', chart: '' });
  const pct = Math.round(((l.db_cached ?? 0) / l.db_size) * 100);
  const rows = [
    ['Discarded by the kernel', MB(l.kswapd_rate)],
    ['Re-read, whole box', MB(l.refault_rate)],
    ['Re-read, the server', MB(l.server_refault_rate)],
    ['Disk read', l.pgpgin_rate == null ? '-' : `${(l.pgpgin_rate / 1024).toFixed(1)} MB/s`],
    ['Failed huge pages', l.thp_fallback_rate == null ? '-' : `${l.thp_fallback_rate}/s`],
    ['Warmer, last pass', l.warm_mb == null ? 'off or no pass yet' : `${l.warm_ms} ms, ${l.warm_mb} MB${l.warm_backoffs ? `, ${l.warm_backoffs} backoffs` : ''}`],
  ];
  return tile(
    'File cache',
    `${pct}% in memory`,
    `Database ${bytes(l.db_cached ?? 0)} of ${bytes(l.db_size)}`,
    h('div', {}, hourLine(host.cache, 1, { from, to: now, label: 'share of the database in memory each hour, at its lowest', rule: 25, tip: (v) => `${v}% in memory at its lowest` }), h('ul', { class: 'st-list' }, ...rows.map(([k, v]) => h('li', {}, k, h('span', {}, v))))),
    { tone: verdict?.tiles?.includes('cache') ? 'warn' : null, key: 'cache', chart: `${rows.map(([k, v]) => `${k} ${v}`).join(', ')}; % of the database in memory, hourly lowest: ${perHour(host.cache, 1)}; discarded MB/s, hourly highest: ${perHour(host.cache, 2)}; re-read MB/s: ${perHour(host.cache, 3)}` },
  );
}

/**
 * Memory limits (#1280): times a slice or container sat at its memory limit while its work stalled, which burns cores
 * reclaiming. The headline is today's stalled time; the line names the group and its largest unit, now or last.
 */
/** @param {StatusCitadel['storms']} s @param {string[]} days @param {number} now */
function stormTile(s, days, now) {
  if (!s) return '';
  const today = days.length - 1;
  /** @param {StatusStorm} x */
  const one = (x) => `${x.group}${x.limit ? ` (limit ${bytes(x.limit)})` : ''}: ${secs(x.stalled)} stalled over ${secs(x.seconds)}${x.unit ? `, largest ${bytes(x.unitBytes)}: ${x.unit}` : ''}`;
  const live = s.now[0];
  const stalledToday = s.stalled[today] + sum(s.now.map((x) => x.stalled));
  return tile(
    'Memory limits',
    live ? 'At its limit now' : stalledToday ? `${secs(stalledToday)} stalled today` : 'None today',
    live ? s.now.map(one).join('; ') : s.last ? `The last ${ago(s.last.at)}: ${one(s.last)}` : 'No slice or container at its limit this week',
    dayBars(days, s.stalled, { tip: (i) => `${plural(s.counts[i], 'storm')}${s.counts[i] ? `, ${secs(s.stalled[i])} stalled` : ''}`, label: 'seconds stalled at a memory limit a day' }),
    { tone: live || stalledToday >= 60 ? 'warn' : null, key: 'memory-limits', chart: `seconds stalled a day: ${perDay(days, s.stalled)}; storms a day: ${perDay(days, s.counts)}` },
  );
}

/**
 * Memory easing (#1748): while the box's free memory runs low, scheduled starts, heavy jobs and nested Claude sessions
 * wait and the fastest-growing big turn is held at its size; nothing is killed. Now: why, what waits and who is held.
 */
/** @param {StatusCitadel['easing']} e @param {string[]} days @param {number} now */
function easeTile(e, days, now) {
  if (!e) return '';
  const today = days.length - 1;
  const n = e.now;
  /** @param {StatusEaseWaiting} w */
  const waits = (w) => [w.starts && plural(w.starts, 'scheduled start'), w.heavy && plural(w.heavy, 'heavy job'), w.nested && plural(w.nested, 'nested session')].filter(Boolean).join(', ');
  /** @param {StatusEaseHeld[]} s */
  const held = (s) => s.map((x) => `${x.minion ? `${x.minion}'s turn` : 'a turn'} held at ${bytes(x.bytes)}`).join(', ');
  const sub = n
    ? [
        `${n.why.replace(/ \(.*\)$/, '')} since ${pacificClockBare(n.since)}`, // the why's lines are in the verdict above
        waits(n.waiting) ? `waiting: ${waits(n.waiting)}` : 'nothing waiting yet',
        n.slowed.length ? held(n.slowed) : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : e.last
      ? `The last ${ago(e.last.since)}, ${span((e.last.until ?? e.last.since) - e.last.since)}${e.last.peak === 'tight' ? ', reached tight' : ''}: ${e.last.why}${e.last.lowestFree !== null ? ` · lowest ${bytes(e.last.lowestFree)} free` : ''}${waits(e.last.waited) ? ` · at most ${waits(e.last.waited)} waited` : ''}${e.last.slowed.length ? ` · ${held(e.last.slowed)}` : ''}`
      : 'Free memory stayed above the line all week';
  const value = n ? (n.level === 'tight' ? 'Tight now' : 'Easing off now') : e.counts[today] ? `${plural(e.counts[today], 'spell')} today` : 'None today';
  const el = tile('Memory easing', value, sub, dayBars(days, e.minutes, { tip: (i) => `${plural(e.counts[i], 'spell')}${e.counts[i] ? `, ${e.minutes[i]} min` : ''}`, label: 'minutes eased off a day' }), {
    tone: easeTone(n),
    wide: true,
    key: 'easing',
    chart: `minutes eased off a day: ${perDay(days, e.minutes)}; spells a day: ${perDay(days, e.counts)}`,
  });
  // While easing the headline is a toned chip, so it reads as "slowing down" at a glance and not as the stripe alone.
  if (n) /** @type {Element} */ (el.querySelector('.st-value')).replaceChildren(toneChip(n.level === 'tight' ? 'danger' : 'warn', value));
  return el;
}

/** Backup freshness (#1142): the last database backup, the last off-box pull, and each app yes or no. Red when a night is missing. */
/** @param {StatusCitadel['backup']} b @param {number} now */
function backupTile(b, now) {
  const bad = b.problems.length > 0;
  /** @param {StatusCitadel['backup']['apps'][number]} a */
  const said = (a) => (a.ok ? `yes, ${a.day}` : a.day ? `no, last ${a.day}` : a.empty ? 'no, nothing to copy' : 'no');
  return tile(
    'Backups',
    !b.db ? 'No database backup' : `Database ${ago(b.db.at)}`,
    `${b.db ? `${bytes(b.db.size)} · ` : ''}off-box copy ${b.pulledAt === null ? 'not pulled yet' : `pulled ${ago(b.pulledAt)}`}${bad ? ` · ${b.problems.join('; ')}` : ''}`,
    h('ul', { class: 'st-list' }, ...b.apps.map((a) => h('li', {}, a.title, toneChip(a.ok ? 'ok' : a.day || a.empty ? 'danger' : 'neutral', said(a))))),
    { tone: bad ? 'bad' : null, wide: true, key: 'backups', chart: b.apps.map((a) => `${a.title} ${said(a)}`).join(', ') },
  );
}

/** @param {StatusApp} a @param {string[]} days @param {StatusShipTarget[]} ships @param {() => void} redraw */
function appTiles(a, days, ships, redraw) {
  const today = days.length - 1;
  const d = a.deploys;
  const kinds = Object.entries(a.errors.kinds).sort((x, y) => y[1] - x[1]);
  const svc = a.service;
  return [
    tile('Service', !svc ? 'Unknown' : !svc.installed ? 'Not installed' : svc.active === 'active' ? 'Running' : svc.active, svc ? svc.unit : "Its state can't be read here", null, { tone: svc && svc.installed && svc.active !== 'active' ? 'bad' : null, key: 'service' }),
    tile(
      'Deploys',
      `${plural(sum(d.counts), 'deploy')} this week`,
      d.last ? `Last ${ago(d.last.at)} by ${d.last.by}, ${d.last.outcome}${d.last.took !== null ? ` in ${secs(d.last.took)}` : ''} · median ${secs(d.median)}, longest ${secs(d.longest)}` : 'Never deployed from Citadel',
      dayBars(days, d.counts, { bad: d.failed, tip: (i) => `${plural(d.counts[i], 'deploy')}${d.failed[i] ? `, ${d.failed[i]} failed` : ''}`, label: 'deploys a day, failed ones in red' }),
      { tone: d.tone !== 'ok' ? d.tone : null, key: 'deploys', chart: `deploys a day: ${perDay(days, d.counts)}; failed: ${perDay(days, d.failed)}` },
    ),
    ...ships.filter((t) => t.key === `app:${a.name}`).map((t) => shipChart(t, days, redraw)),
    tile('Errors', `${a.errors.lastDay} in the last day`, kinds.length ? kinds.map(([k, n]) => `${n} ${k}`).join(' · ') + ' this week' : 'None this week', dayBars(days, a.errors.counts, { tip: (i) => plural(a.errors.counts[i], 'error'), label: 'errors a day' }), {
      tone: a.verdict.reasons.some((r) => r.includes('errors')) ? 'warn' : null,
      key: 'errors',
      chart: `errors a day: ${perDay(days, a.errors.counts)}`,
    }),
    tile(
      'Agent turns',
      `${plural(sum(a.turns.counts), 'turn')} this week`,
      `${tokens(sum(a.turns.tokens))} tokens · ${a.turns.people.length} ${a.turns.people.length === 1 ? 'person' : 'people'}`,
      dayBars(days, a.turns.counts, { tip: (i) => `${plural(a.turns.counts[i], 'turn')}, ${tokens(a.turns.tokens[i])} tokens`, label: 'agent turns a day' }),
      { key: 'turns', chart: `turns a day: ${perDay(days, a.turns.counts)}` },
    ),
    tile(
      'Who used it',
      a.turns.people.length
        ? a.turns.people
            .slice(0, 2)
            .map((p) => p.name)
            .join(', ') + (a.turns.people.length > 2 ? ` +${a.turns.people.length - 2}` : '')
        : 'Nobody this week',
      'By agent turns this week',
      h('ul', { class: 'st-list' }, ...a.turns.people.slice(0, 6).map((p) => h('li', {}, p.name, h('span', { class: 'muted' }, plural(p.turns, 'turn'))))),
      { key: 'people', chart: a.turns.people.map((p) => `${p.name} ${p.turns}`).join(', ') },
    ),
    tile('Disk', a.disk?.bytes != null ? bytes(a.disk.bytes) : 'Not measured yet', a.disk?.bytes != null ? `Its data folder, measured ${ago(a.disk.at)}${a.disk.warn_gb ? ` · warns at ${a.disk.warn_gb} GB` : ''}` : a.disk ? `Last tried ${ago(a.disk.at)}, it didn't answer` : 'Measured every 30 minutes', null, {
      tone: a.verdict.reasons.some((r) => r.includes('GB')) ? 'warn' : null,
      key: 'disk',
    }),
    a.errors.top.length
      ? tile(
          'Top errors this week',
          `${a.errors.top[0].count}× ${a.errors.top[0].kind}`,
          `last ${ago(a.errors.top[0].last_at)}`,
          h('ul', { class: 'st-list st-errors' }, ...a.errors.top.map((e) => h('li', {}, h('span', { class: 'st-err' }, e.sample || e.kind), h('span', { class: 'muted' }, `${e.count}× ${e.kind}`)))),
          { wide: true, key: 'top-errors', chart: a.errors.top.map((e) => `${e.count}× ${e.kind}: ${e.sample.slice(0, 120)}`).join(' | ') },
        )
      : null,
    appBackupTile(a.backup),
  ].filter(Boolean);
}

/** @param {StatusApp['backup']} b */
function appBackupTile({ day, ok, empty }) {
  const said = day ? (ok ? 'Yes' : 'Stale') : empty ? 'Nothing to copy' : 'None yet';
  const why = day ? `Its newest nightly folder with files is ${day}` : empty ? 'Files must sit directly in backups/<day>/, not in subfolders' : 'No nightly backup has any files yet';
  return tile('Last backup', said, why, null, { tone: empty || (day && !ok) ? 'warn' : null, key: 'backup' });
}

const LINES_MS = 3_000;

/**
 * The ship lines (#1168; Josh picked it 2026-11-19 from #1093's ideas): who holds each line you can see, for how long and
 * doing what, and who waits behind, read every 3 s while the page is open. "Stop this ship" ends the holder's land.sh
 * cleanly (it leaves the line and main stays as it was): it shows "Stopping…" at once, and a refusal puts the button back
 * with a toast and a Retry. The tile is last and wide, so rows coming and going move nothing above it.
 */
/** @typedef {StatusShipLine['rows'][number]} LineRow */
/** @param {Element} page */
export function shipLinePanel(page) {
  /** @type {StatusShipLine[] | null} */
  let lines = null;
  /** @type {string | null} */
  let failed = null;
  /** @type {Set<string>} */
  const stopping = new Set(); // "<projectId>:<seq>" sent and not yet gone from the line
  const el = /** @type {HTMLElement & { resume: () => void }} */ (h('section', { class: 'st-tile wide st-lines' }));
  /** @param {StatusShipLine} l @param {LineRow} r */
  const key = (l, r) => `${l.projectId}:${r.seq}`;
  /** @param {StatusShipLine} l @param {LineRow} r */
  const stop = (l, r) =>
    optimistic({
      apply: () => {
        stopping.add(key(l, r));
        draw();
      },
      send: () => api('api/ship-lines/stop', { method: 'POST', body: { projectId: l.projectId, seq: r.seq } }),
      undo: () => {
        stopping.delete(key(l, r));
        draw();
      },
      label: `stop ${r.name}'s ship`,
    }).catch(() => {});
  /** @param {StatusShipLine} l @param {LineRow} r */
  const row = (l, r) => {
    const gone = stopping.has(key(l, r));
    const name = r.ticketId != null ? h('a', { href: `#/t/${r.ticketId}`, 'data-key': `a${key(l, r)}` }, r.name) : h('span', {}, r.name);
    const time = r.holds ? `held ${shortAgo(/** @type {number} */ (r.heldSince))}` : `waiting ${shortAgo(r.since)}`;
    const act = !r.holds
      ? null
      : gone
        ? h('button', { type: 'button', class: 'cui-btn cui-small', disabled: true }, 'Stopping…')
        : r.noStop
          ? h('span', { class: 'muted small st-nostop', title: r.noStop }, 'Ends by itself')
          : h('button', { type: 'button', class: 'cui-btn cui-small cui-danger', 'data-key': `b${key(l, r)}`, title: 'End this land.sh run: it leaves the line and lets go of the lock, main stays as it was, and its minion is told who stopped it', onclick: () => stop(l, r) }, 'Stop this ship');
    return hueRow({ hue: r.holds ? 'running' : 'waiting', lead: r.place, meta: h('span', { class: 'st-line-meta' }, h('span', { class: 'muted small' }, time), act) }, schemeTag(l.scheme), ' ', name, ' ', h('span', { class: 'muted' }, r.text));
  };
  /** @type {() => void} */
  const draw = () => {
    const all = lines ?? [];
    const holders = all.flatMap((l) => l.rows.filter((r) => r.holds).map((r) => `${r.name} holds ${l.scheme}'s`));
    const waiting = all.reduce((n, l) => n + l.rows.filter((r) => !r.holds).length, 0);
    // The redraw every 3 s would drop the keyboard focus: it goes back to the same link or button.
    const focused = el.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.key : undefined;
    const value = lines === null ? 'Reading…' : !all.length ? 'Nobody is shipping' : holders.length ? `${holders.join(', ')} line` : `${plural(waiting, 'ship')} waiting`;
    el.replaceChildren(
      h('h4', {}, 'Ship lines'),
      h('b', { class: 'st-value' }, value),
      h('div', { class: 'st-sub muted' }, failed ? `Couldn't read the lines: ${failed}` : `${holders.length && waiting ? `${plural(waiting, 'ship')} waiting behind · ` : ''}Read every 3 s. Any member can stop a ship until it moves main.`),
      all.length ? h('div', { class: 'hue-rows st-line-rows' }, ...all.flatMap((l) => l.rows.map((r) => row(l, r)))) : h('div', { class: 'st-line-rows' }),
    );
    if (focused) /** @type {HTMLElement | null} */ (el.querySelector(`[data-key="${CSS.escape(focused)}"]`))?.focus();
  };
  let running = false;
  const load = async () => {
    if (!page.isConnected && lines !== null) return void (running = false);
    if (!document.hidden && (el.isConnected || lines === null)) {
      try {
        lines = /** @type {StatusShipLine[]} */ ((await api('api/ship-lines')).lines);
        failed = null;
        const there = new Set(lines.flatMap((l) => l.rows.map((r) => key(l, r))));
        for (const k of stopping) if (!there.has(k)) stopping.delete(k);
      } catch (err) {
        failed = /** @type {Error} */ (err).message;
      }
      draw();
    }
    setTimeout(load, LINES_MS);
  };
  draw();
  // The chain ends while the pane is off screen; showing the tab again starts it (#1922 WP1).
  el.resume = () => {
    if (running) return;
    running = true;
    load();
  };
  el.resume();
  return el;
}

/** "4 min", "1 h 5 min": how long since `ms`. */
/** @param {number} ms */
const shortAgo = (ms) => (Date.now() - ms < 60_000 ? `${Math.max(0, Math.round((Date.now() - ms) / 1000))} s` : span(Date.now() - ms));

/** The Status page for scheme `projectId`: Citadel first, then the apps you can see, this scheme's first. */
/**
 * The Releases page's Status tab (#1423; it was its own page): Citadel's server and the picked scheme's apps as a row of chips
 * (every app on All), the one picked showing its tiles. The page's list picks the scheme, so other schemes' apps are a click
 * there. `onData` gets each read, for the list's dots on this tab; `show` points it at a scheme.
 */
/** @type {typeof import('./contraptions.js').servicePanel | null} */
let servicePanel = null;
/** @param {(data: StatusData) => void} [onData] */
export function statusPane(onData = () => {}) {
  /** @type {number | 'all' | null} */
  let scope = null;
  let picked = 'citadel';
  /** @type {StatusData | null} */
  let data = null;
  /** @type {import('./contraptions.js').Contraption[] | false | null} */
  let contraptions = null; // api/contraptions, once: admins only, so a 403 leaves it empty and no controls show
  /** @type {Map<string, Element | null>} */
  const panels = new Map(); // one built panel per app, so a redraw keeps its status text, journal and followed deploy
  const pills = h('nav', { class: 'chips st-apps', 'aria-label': 'Citadel and the apps' });
  const detail = h('div', { class: 'st-detail' }, h('p', { class: 'muted' }, 'Reading status…'));
  const strips = /** @type {HTMLElement & { show: (to: number | 'all') => void }} */ (dayStripsPanel()); // the picked scheme's, whichever of Citadel or its apps is picked above
  // Box health (#2354, from #2344's board B; Cara, 2026-11-28: "keep the rest minimized with summaries"): every tile, Citadel's and
  // its apps', in one row that opens; a reading that rings is also an item in the strip on top, with its Investigate. The day
  // strips are for looking back: a reference row under it.
  const [box, boxSum] = settingsRow({ key: 'st-box', part: 'status-box', icon: 'box', hue: 'muted', title: 'Box health', summary: [toneChip('neutral', 'Reading…')] }, pills, detail);
  const [days] = settingsRow({ key: 'st-days', part: 'status-days', icon: 'rows', hue: 'accent', title: 'Day by day', summary: [toneChip('violet', 'Reference'), 'a strip a day'] }, strips);
  const el = /** @type {HTMLDivElement & { show: (to: number | 'all') => void, richer: (i: AttentionItem) => AttentionItem }} */ (h('div', { class: 'st-page' }, h('div', { class: 'settings-rows st-rows' }, box, days)));
  const lines = shipLinePanel(el);
  const workers = workersPanel(el);
  const fit = /** @type {HTMLElement & { dragging: () => boolean, resume: () => void }} */ (capacityPanel(el));
  /** @param {string} key @param {string} name @param {StatusVerdict} v */
  const pill = (key, name, v) =>
    h(
      'button',
      {
        type: 'button',
        class: `chip st-app${picked === key ? ' on' : ''}`,
        'aria-pressed': String(picked === key),
        'data-key': key,
        title: v.reasons[0] ?? WORD[v.tone],
        onclick: () => {
          picked = key;
          panels.clear();
          draw();
        },
      },
      h('span', { class: `dot ${DOT[v.tone]}` }),
      name,
    );
  /** Start, Restart, Stop and Deploy for an app, the very panel Settings → Contraptions draws; admins only, as there. */
  /** @param {string} name */
  const controls = (name) => {
    if (panels.has(name)) return panels.get(name) ?? '';
    if (contraptions) {
      const c = contraptions.find((x) => x.name === name);
      panels.set(name, c ? h('div', { class: 'st-controls' }, /** @type {NonNullable<typeof servicePanel>} */ (servicePanel)(c)) : null);
      return panels.get(name) ?? '';
    }
    if (contraptions === null) {
      contraptions = false;
      Promise.all([api('api/contraptions'), import('./contraptions.js')]).then(
        ([cs, m]) => {
          contraptions = cs;
          servicePanel = m.servicePanel;
          draw();
        },
        // A 403 is "not an admin": it stays off. Any other failure (a restart) leaves it unread for the next show to try again.
        (err) => {
          if (err?.status !== 403) contraptions = null;
        },
      );
    }
    return '';
  };
  // Putting the page in again would end a drag on the slider; the next read draws it.
  const draw = () => fit.dragging() || keepView(el, drawNow);
  const drawNow = () => {
    const d = /** @type {StatusData} */ (data);
    const { days, now, shipTimes = [] } = d;
    // CI's reading is the CI page's: left out here, so a red on main never makes a pill say "Needs a person" over a quiet row.
    const citadel = { ...d.citadel, verdict: boxOnly(d.citadel.verdict) };
    const apps = d.apps.map((a) => ({ ...a, verdict: boxOnly(a.verdict) }));
    const mine = apps.filter((a) => scope === 'all' || a.scheme === scope).sort((x, y) => x.title.localeCompare(y.title));
    const app = mine.find((a) => `app:${a.name}` === picked);
    if (!app) picked = 'citadel';
    pills.replaceChildren(pill('citadel', 'Citadel', citadel.verdict), ...mine.map((a) => pill(`app:${a.name}`, a.title, a.verdict)), mine.length ? '' : h('span', { class: 'muted small st-none' }, 'No app in this scheme.'));
    // The row's closed line: how many readings ring and the first (on top too, on the scheme that runs it: a second scheme's strip leaves Citadel's out), else how many are worth a look, else quiet. CI's reading is the CI page's.
    const shown = [{ title: 'Citadel', verdict: citadel.verdict }, ...mine];
    const loud = (/** @type {StatusTone} */ t) => shown.flatMap((x) => x.verdict.reasons.filter((_, i) => (x.verdict.tones?.[i] ?? x.verdict.tone) === t).map((r) => `${x.title}: ${r}`));
    const bad = loud('bad'),
      warn = loud('warn');
    const n = shown.length - 1;
    box.dataset.hue = bad.length ? 'danger' : warn.length ? 'waiting' : 'done';
    boxSum.replaceChildren(...(bad.length ? [toneChip('danger', `${bad.length} ringing`), bad[0]] : warn.length ? [toneChip('warn', `${warn.length} worth a look`), warn[0]] : [toneChip('ok', 'Quiet'), `Citadel${n ? ` and ${n} app${n === 1 ? '' : 's'}` : ''}, nothing ringing`]));
    const v = app ? app.verdict : citadel.verdict;
    ix = { target: app ? `app:${app.name}` : 'citadel', looks: (app ?? citadel).looks ?? {}, verdict: v, ask: !!app || citadel.canInvestigate !== false };
    // Each reason names the minion on its tile (#1273), the way the CI page names a red's fix minion.
    const own = v.reasons.flatMap((r, i) => (v.tiles?.[i] === 'ci' ? [] : [/** @type {[string, number]} */ ([r, i])]));
    const why = own.flatMap(([r, i], k) => {
      const m = /** @type {Investigating} */ (ix).looks[v.tiles?.[i]]?.minion;
      return [k ? ' · ' : '', r, ...(m ? [' (', h('a', { href: `#/p/${m.project}/t/${m.number}`, title: m.title }, `#${m.number}`), ')'] : [])];
    });
    detail.replaceChildren(
      h('div', { class: 'ci-head' }, h('h3', {}, app ? app.title : 'Citadel'), toneChip(CHIP[v.tone], WORD[v.tone]), app ? h('a', { href: `/apps/${app.name}/`, target: '_blank', rel: 'noopener' }, 'Open it') : '', h('span', { class: 'muted small' }, `read ${ago(now)}`)),
      h('p', { class: 'st-why' }, ...(own.length ? why : [app ? 'Running, deployed and quiet.' : 'Up, no failed service, no long stalls, memory and disk fine.'])),
      app ? controls(app.name) : '',
      h('div', { class: 'st-tiles' }, ...(app ? appTiles(app, days, shipTimes, draw) : [workers, fit, ...citadelTiles(citadel, days, now), lines])),
    );
  };
  let tried = false;
  const refresh = poller(async () => {
    if (tried && !el.isConnected) return false; // read again once the tab shows again; the first read may start before the page is attached
    tried = true;
    try {
      data = await api('api/status');
      if (data) {
        draw();
        onData(data);
      } else detail.replaceChildren(h('p', { class: 'muted' }, 'This server keeps no status.'));
    } catch (err) {
      if (!data) detail.replaceChildren(h('p', { class: 'error' }, `Couldn't read status: ${/** @type {Error} */ (err).message}`));
    }
  }, REFRESH_MS);
  /** A Status item in the strip with its tile's own numbers to send, when that tile is drawn; any other item as it is. */
  el.richer = (i) => {
    const a = i.action;
    if (!a || !('post' in a) || a.post !== 'api/status/investigate') return i;
    const p = payloads.get(`${a.body.target}/${a.body.tile}`);
    return p ? { ...i, action: { ...a, body: p } } : i;
  };
  /** Show it for `to` (a scheme's id or 'all'), once it's on the page: the first call reads, and the reads go on while it shows. */
  el.show = (to) => {
    if (to !== scope) {
      scope = to;
      picked = 'citadel';
      if (data) draw();
    }
    refresh.now();
    lines.resume();
    fit.resume();
    strips.show(to);
  };
  return el;
}
