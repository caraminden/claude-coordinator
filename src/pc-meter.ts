// What each lent PC adds (friends' PCs F6; Cara, 2026-11-29, picked "Show what each PC adds" and the meter's take A, "A
// card on each PC"; shared/project/specs/friends-pcs.md section 3). Two parts:
// - The books: a machine_days row per machine, Pacific day and scheme (jobs, job-hours, thread-hours, hours online and
//   lent), written from pool_jobs before its 7-day prune and kept for good, and each machine's online spells.
// - The replay: place() (src/runner-pool.ts), which it never changes, run over a day's real jobs and every machine's real
//   spells and room, once with every machine in and once per machine left out. A job no machine could take for
//   FALLBACK.afterMs takes the fallback the pool would have (src/runner-fallback.ts routeOf). "Saved" is the difference
//   over every job, not only the PC's own, and is an estimate wherever it shows; the all-machines run against the real
//   waits says how good the estimate is. Since #3019 it places by the measured profiles, as the pool does. Still left out,
//   and why it reads under the real waits: standbys, swap sets, refused slots, an owner being busy and CI pauses. A runner's
//   start (about half a minute a job) counts on neither side. It runs nightly in tools/pool-replay.ts, on perigee's heavy slot.
// Turns on machines are left out (a turn's machine is only in a file, src/machine-turn.ts).
import { type ToolId, type ToolsFound, toolsOf } from './ci-tools.ts';
import type { DatabaseSync } from 'node:sqlite';
import { runnerCpus, STALE_MS, trueCpu, type Sample } from './ci-load.ts';
import type { Store } from './db.ts';
import type { DayReplay } from './db/pc-meter.ts';
import { endedRows, traceRows } from './books.ts';
import type { PoolRow } from './db/runner-pool.ts';
import { type FitJob, type FitPlace, PROFILE, runningAs, SHORT, steadyOf, windowsFactor } from './job-profile.ts';
import { pacificDay, pacificDayStart } from './pacific.ts';
import { profileFor } from './pool-fit.ts';
import { kindOf, kwinReadings, profilesOf } from './pool-watch.ts';
import { FALLBACK, noMachine, routeOf, type Minutes } from './runner-fallback.ts';
import { limitSize, needsOf, place, POOL, slackOf, type Needs, type Os, type PoolJob, type PoolMachine } from './runner-pool.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const METER = {
  /** The replay looks at the line this often, as ShipWatch does. */
  tickMs: POOL.pollMs,
  /** A machine whose agents sent no load sample this long (three of their 30 s samples) was offline. */
  gapMs: 90_000,
  /** A spell runs this long past its last sample: the agent's period. */
  sampleMs: 30_000,
  /** A day's jobs are replayed this long past its end; one still waiting then counts its wait to there. */
  spillMs: 12 * HOUR,
  /** Ended days the books catch up on (pool_jobs keeps 7). */
  catchUpDays: 6,
  /** A day whose all-machines replay is further than this share from the real waits shows as rough. */
  roughShare: 0.3,
  /** A day's real waits count as at least this much a job, so a day of near-instant starts can't read as far off. */
  floorWaitMs: 60_000,
  /** The card's week. */
  days: 7,
  /** GitHub bills a Windows minute as two (src/runner-fallback.ts routeOf's words). */
  windowsRate: 2,
} as const;

// shortcut: the 80% guard on the account's Actions minutes isn't kept per day, so the replay takes every day as under it
// (a private repo's Windows fallback always spends minutes); keep the month's reading in machine_days when it matters.
const UNDER_GUARD: Minutes = { used: 0, included: 1 };

type Load = [at: number, threads: number, own: number, mem?: { total: number; used: number }];

/** A machine as the replay sees it: its lending, and its spells and the owner's own use from its load samples. */
export interface ReplayMachine extends Pick<PoolMachine, 'id' | 'name' | 'priority' | 'os' | 'session' | 'vm' | 'schemes' | 'msvc' | 'tools'> {
  /** The owner's CI limit in threads (PoolMachine.cap). */
  cap: number;
  /** [from, to) ms when its agents were sending samples. */
  spells: [number, number][];
  /** Its samples, oldest first: [at, the PC's threads, threads its own use took (everything but CI), its memory in GB: all of it and its own use]. */
  load: Load[];
  /** A test VM's PC: the VM's jobs count on it (guestsOf). */
  host?: number;
  /** Threads its owner keeps ("Keep for me"). */
  keep?: number;
  /** The share of draws the model allows over its burst line there now; left out: PROFILE.risk. */
  risk?: number;
}

/** A job of the day, as it really went. */
export interface ReplayJob {
  key: string;
  repo: string;
  id: number;
  run: number;
  scheme: number;
  name: string;
  ship: boolean;
  first: boolean;
  since: number;
  needs: Needs;
  /** Its kind as the pool's model counts it: its measured profile, else its labels' size. */
  fit: FitJob;
  /** The repo is public; null: unknown (routeOf makes it wait). */
  pub: boolean | null;
  /** How long it really ran. */
  runMs: number;
  /** When the pool placed it on the machine it ran on (else when it started), for the all-machines check. */
  placed: number;
}

export interface ReplayIn {
  start: number;
  end: number;
  jobs: readonly ReplayJob[];
  machines: readonly ReplayMachine[];
}

/** One run's sums, by scheme: waiting (ms), paid GitHub minutes and perigee time (ms). */
export interface Totals {
  wait: Record<number, number>;
  paid: Record<number, number>;
  perigee: Record<number, number>;
}

const add = (r: Record<number, number>, k: number, v: number) => {
  if (v) r[k] = (r[k] ?? 0) + v;
};
/** A Totals figure summed over every scheme. */
export const totalOf = (r: Record<number, number>) => Object.values(r).reduce((a, b) => a + b, 0);

/** Spells from sample times (any order): a gap over METER.gapMs ends one. */
export function spellsOf(ats: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const at of [...ats].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last && at - (last[1] - METER.sampleMs) <= METER.gapMs) last[1] = at + METER.sampleMs;
    else out.push([at, at + METER.sampleMs]);
  }
  return out;
}

/** The ms of `spells` inside [from, to). */
export const spellMs = (spells: readonly [number, number][], from: number, to: number) => spells.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);

/** A sample's PC threads and the threads its owner's own use took: the whole PC's CPU less its CI runners'. */
export function ownUse(s: Pick<Sample, 'cores' | 'cpu' | 'hv' | 'runners'>): [number, number] {
  const ci = s.runners.reduce((n, r) => n + r.cpu, 0);
  return [s.cores, Math.max(0, ((trueCpu(s as Sample) - ci) / 100) * s.cores)];
}

/** The newest of `samples` (oldest first) at or before `t` and fresh then; null: none. */
function newestAt(samples: readonly Sample[], t: number): Sample | null {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].at <= t) lo = mid + 1;
    else hi = mid;
  }
  const s = samples[lo - 1];
  return s && t - s.at <= STALE_MS ? s : null;
}

const cpuThreads = (s: Sample) => (trueCpu(s) / 100) * s.cores;

/** The most a machine read over the POOL.pcWindowMs up to its newest sample at `t`, as the pool's pcThreads; null with no fresh one. */
function mostAt(samples: readonly Sample[], t: number): number | null {
  const newest = newestAt(samples, t);
  if (!newest) return null;
  let most = 0;
  for (let s: Sample | null = newest; s && newest.at - s.at <= POOL.pcWindowMs; s = newestAt(samples, s.at - 1)) most = Math.max(most, cpuThreads(s));
  return most;
}

const GB = 1024 ** 3;

/**
 * A PC's own use at each of its samples as the pool's model reads it (fitPlaceOf): the most the whole PC read over the last
 * POOL.pcWindowMs, less what its real CI took then: its Windows slots times their correction `k`, WSL's, and its test VMs' (`guests`).
 */
export function pcLoad(seen: ReadonlyMap<Os, readonly Sample[]>, k: number, guests: (t: number) => number): Load[] {
  const own = seen.get('windows') ?? seen.get('linux') ?? [];
  let from = 0;
  return own.map((s, i): Load => {
    while (s.at - own[from].at > POOL.pcWindowMs) from++;
    const used = Math.max(...own.slice(from, i + 1).map(cpuThreads));
    const wsl = s.os === 'windows' ? newestAt(seen.get('linux') ?? [], s.at) : null;
    const slots = [...runnerCpus(s), ...(wsl ? runnerCpus(wsl) : [])];
    const ci = slots.reduce((n, r) => n + r.threads * (r.os === 'windows' ? k : 1), guests(s.at));
    const mem = s.mem_total > 0 ? { total: s.mem_total / GB, used: Math.max(0, s.mem_total - s.mem_free - slots.reduce((n, r) => n + (r.mem ?? 0), 0)) / GB } : undefined;
    return [s.at, s.cores, Math.max(0, used - ci), mem];
  });
}

/** The newest sample at or before `t` no older than three of its periods (the pool's STALE_MS reads a PC as unmeasured past it). */
function sampleAt(load: ReplayMachine['load'], t: number): ReplayMachine['load'][number] | null {
  let lo = 0;
  let hi = load.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (load[mid][0] <= t) (found = mid), (lo = mid + 1);
    else hi = mid - 1;
  }
  return found >= 0 && t - load[found][0] <= 3 * 60_000 ? load[found] : null;
}

type Running = { machine: number; host?: number; need: number; start: number; end: number; fit: FitJob };

/** The machine at `t`, as place() would have seen it: on in a spell, its room its cap and its PC share less its own use and the replay's jobs; a PC (never a test VM) by the measured profiles of the replay's own jobs there, its VMs' too. */
function machineAt(m: ReplayMachine, t: number, running: readonly Running[]): PoolMachine {
  const on = m.spells.some(([a, b]) => a <= t && t < b);
  const booked = running.reduce((n, r) => (r.machine === m.id ? n + r.need : n), 0);
  const s = sampleAt(m.load, t);
  const most = s ? Math.max(0, POOL.pcShare * s[1] - (m.keep ?? 0)) : undefined;
  const left = s && most !== undefined ? Math.max(0, most - s[2]) : undefined;
  const free = Math.max(0, Math.min(m.cap - booked, left === undefined ? Infinity : left - booked));
  // As the live pool: a job that has waited POOL.ownSlack.afterMs counts a little of the PC's own use as free (#2484).
  const aged = most === undefined || left === undefined ? undefined : Math.max(0, Math.min(m.cap - booked, left - booked + (left < booked ? 0 : Math.min(slackOf(Math.floor(most)), most - left))));
  // shortcut: a PC's share while its owner is busy (src/owner-busy.ts) isn't kept, so every PC has the whole one; keep it in runner_load when it matters.
  const place: FitPlace | null = s && !m.vm ? { id: m.id, threads: s[1], share: POOL.pcShare, used: s[2], ci: 0, limit: m.cap, now: t, ...(m.keep ? { keep: m.keep } : {}), ...(s[3] ? { mem: { ...s[3], ci: 0 } } : {}) } : null;
  const fit = place ? { fit: { place, running: running.filter((r) => r.machine === m.id || r.host === m.id).map((r) => runningAs(r.fit, r.start, t)), risk: m.risk ?? PROFILE.risk } } : {};
  return { ...fit, id: m.id, name: m.name, priority: m.priority, os: m.os, session: m.session, vm: m.vm, schemes: m.schemes, msvc: m.msvc, tools: m.tools, limit: m.cap, cap: m.cap, free, most, left, aged, off: on ? null : 'is offline' };
}

const NONE_STARTING: ReadonlyMap<string, number> = new Map();
const poolJob = (j: ReplayJob): PoolJob => ({ repo: j.repo, id: j.id, run: j.run, name: j.name, scheme: j.scheme, ship: j.ship, first: j.first, since: j.since, needs: j.needs });

/**
 * The day replayed with `without` left out (null: every machine in): each job starts where place() would have started it,
 * or after FALLBACK.afterMs with no machine able to take it, where routeOf sends it (GitHub's runners at once, perigee's
 * one slot in turn, or on waiting). Each job runs as long as it really did.
 */
export function replay(i: ReplayIn, without: number | null): Totals {
  const machines = i.machines.filter((m) => m.id !== without);
  const jobs = [...i.jobs].sort((a, b) => a.since - b.since || a.id - b.id);
  const out: Totals = { wait: {}, paid: {}, perigee: {} };
  const running: Running[] = [];
  const waiting: ReplayJob[] = [];
  const perigee: ReplayJob[] = [];
  let perigeeFree = -Infinity;
  const none = new Map<string, number>();
  const lastStart = new Map<number, number>();
  const warm = new Map<number, number>();
  const hosts = new Map(machines.map((m) => [m.id, m.host]));
  const start = (j: ReplayJob, t: number) => {
    add(out.wait, j.scheme, t - j.since);
    lastStart.set(j.scheme, t);
  };
  const stop = i.end + METER.spillMs;
  let next = 0;
  for (let t = jobs[0]?.since ?? stop; t <= stop && (next < jobs.length || waiting.length || perigee.length); t += METER.tickMs) {
    // Nothing waits: skip to the next job's arrival.
    if (!waiting.length && !perigee.length && next < jobs.length && jobs[next].since > t) t += Math.floor((jobs[next].since - t) / METER.tickMs) * METER.tickMs;
    while (next < jobs.length && jobs[next].since <= t) waiting.push(jobs[next++]);
    for (let k = running.length - 1; k >= 0; k--) if (running[k].end <= t) running.splice(k, 1);
    const now = machines.map((m) => machineAt(m, t, running));
    for (const j of [...waiting]) {
      // Its size on each machine as place() asks it: the measured one on a PC (src/runner-pool.ts asks the same).
      if (!noMachine(j, now, (m) => limitSize(poolJob(j), m, NONE_STARTING, () => j.fit))) {
        none.delete(j.key);
        continue;
      }
      const since = none.get(j.key) ?? none.set(j.key, t).get(j.key)!;
      if (t - since < FALLBACK.afterMs) continue;
      const { route } = routeOf(j.needs, j.pub, UNDER_GUARD);
      if (route === 'wait') continue;
      waiting.splice(waiting.indexOf(j), 1);
      if (route === 'perigee') perigee.push(j);
      else {
        start(j, t);
        if (!j.pub) add(out.paid, j.scheme, (j.runMs / 60_000) * (j.needs.os === 'windows' ? METER.windowsRate : 1));
      }
    }
    // Perigee takes one fallback job at a time (src/runner-fallback.ts perigeeNext).
    if (perigee.length && perigeeFree <= t) {
      const j = perigee.shift()!;
      start(j, t);
      perigeeFree = t + j.runMs;
      add(out.perigee, j.scheme, j.runMs);
    }
    if (!waiting.length) continue;
    const byKey = new Map(waiting.map((j) => [`${j.repo}#${j.id}`, j]));
    for (const p of place({ jobs: waiting.map(poolJob), machines: now, now: t, lastStart, warm, fitJob: (p) => byKey.get(`${p.repo}#${p.id}`)!.fit })) {
      if (p.machine === null) continue;
      const j = byKey.get(`${p.job.repo}#${p.job.id}`)!;
      const m = now.find((x) => x.id === p.machine)!;
      waiting.splice(waiting.indexOf(j), 1);
      start(j, t);
      warm.set(j.scheme, m.id);
      running.push({ machine: m.id, host: hosts.get(m.id), need: Math.min(j.needs.size, m.most ?? Infinity), start: t, end: t + j.runMs, fit: j.fit });
    }
  }
  for (const j of [...waiting, ...perigee, ...jobs.slice(next)]) add(out.wait, j.scheme, stop - j.since);
  return out;
}

/** A machine's saved figures by scheme: the run without it less the run with every machine. */
export function savedBy(all: Totals, without: Totals): Map<number, { wait: number; paid: number; perigee: number }> {
  const out = new Map<number, { wait: number; paid: number; perigee: number }>();
  const keys = new Set([all, without].flatMap((t) => [t.wait, t.paid, t.perigee].flatMap((r) => Object.keys(r).map(Number))));
  for (const k of keys) out.set(k, { wait: (without.wait[k] ?? 0) - (all.wait[k] ?? 0), paid: (without.paid[k] ?? 0) - (all.paid[k] ?? 0), perigee: (without.perigee[k] ?? 0) - (all.perigee[k] ?? 0) });
  return out;
}

/** A Pacific day's [start, end) ms. */
export function dayBounds(day: string): [number, number] {
  const start = pacificDayStart(day);
  if (start === null) throw new Error(`not a day: ${day}`);
  // The next day's start, found from noon after it so a 23- or 25-hour day is right.
  return [start, pacificDayStart(pacificDay(start + DAY + 12 * HOUR))!];
}

/** The schemes the books know: for a job's needs (its labels read by its scheme's name) and its repo's fallback. */
export type MeterScheme = { id: number; name: string; rust: boolean; tools?: readonly ToolId[] };

/** A job's threads for the books: what its runner measured, but never under its booked size on Windows (which misses short-lived processes) or when unmeasured. */
export function threadsOf(r: Pick<PoolRow, 'size' | 'cores'>, os: Os | null): number {
  if (r.cores === null) return r.size;
  return os === 'windows' ? Math.max(r.cores, r.size) : r.cores;
}

/** The facts of one day for each machine and scheme: jobs that started that day there, their hours and thread-hours. */
export function factsOf(rows: readonly PoolRow[], schemes: readonly MeterScheme[], start: number, end: number): Map<string, { machine: number; scheme: number; jobs: number; jobMs: number; threadMs: number }> {
  const byId = new Map(schemes.map((s) => [s.id, s]));
  const out = new Map<string, { machine: number; scheme: number; jobs: number; jobMs: number; threadMs: number }>();
  for (const r of rows) {
    if (r.ran_on === null || r.project_id === null || r.started_at === null || r.started_at < start || r.started_at >= end) continue;
    const s = byId.get(r.project_id);
    const ms = Math.max(0, (r.ended_at ?? Math.min(Date.now(), end)) - r.started_at);
    const os = s ? needsOf(JSON.parse(r.labels) as string[], s.name, s.rust, s.tools).os : null;
    const k = `${r.ran_on}:${r.project_id}`;
    const f = out.get(k) ?? out.set(k, { machine: r.ran_on, scheme: r.project_id, jobs: 0, jobMs: 0, threadMs: 0 }).get(k)!;
    f.jobs++;
    f.jobMs += ms;
    f.threadMs += ms * threadsOf(r, os);
  }
  return out;
}

/** What the nightly job hands tools/pool-replay.ts: the day, and what only the server knows. */
export interface ReplayAsk {
  db: string;
  day: string;
  /** Machines lending CI now: shortcut: a machine's lending isn't kept per day, so a past day is replayed with tonight's; a machine whose CI is off tonight is left out of that day. */
  machines: { id: number; name: string; priority: number | null; vm: boolean; schemes: number[]; cap: number; msvc: boolean | null; tools?: ToolsFound | null; host?: number; keep?: number; risk?: number }[];
  schemes: (MeterScheme & { repo: string | null; pub: boolean | null })[];
  /** owner/name of the repo whose ships go first (Citadel's own), lowercase. */
  first: string | null;
}

export interface ReplayResult {
  day: string;
  spells: Record<number, [number, number][]>;
  all: Totals;
  without: Record<number, Totals>;
  /** The jobs replayed, and what they really waited (ms). */
  jobs: number;
  realWaitMs: number;
}

/** The replay of one day from the books (tools/pool-replay.ts, on a read-only connection). */
export function replayDay(db: DatabaseSync, ask: ReplayAsk): ReplayResult {
  const [start, end] = dayBounds(ask.day);
  const rows = db.prepare('SELECT * FROM pool_jobs WHERE first_seen >= ? AND first_seen < ? AND started_at IS NOT NULL AND ended_at IS NOT NULL').all(start, end) as PoolRow[];
  const samples = db.prepare('SELECT machine_id, at, data FROM runner_load WHERE at >= ? AND at < ? ORDER BY at').all(start, end + METER.spillMs) as { machine_id: number; at: number; data: string }[];
  const byScheme = new Map(ask.schemes.map((s) => [s.id, s]));
  const kwin = new Map([...kwinReadings(samples)].map(([m, rs]) => [m, windowsFactor(rs)]));
  // shortcut: every look of the day is asked with the profiles as they stood at its end, not as they grew through it; ask per hour if a day of new kinds reads far off.
  const profiles = profilesOf(traceRows(db, PROFILE.runs, end), kwin, endedRows(db, SHORT.runs, end));
  const fitOf = (r: PoolRow, needs: Needs): FitJob => ({ profile: needs.os && profileFor(profiles.get(kindOf(r.repo, r.name, needs.os)), r.name), spec: needs.size, name: r.name, booked: r.size });
  const jobs: ReplayJob[] = rows.flatMap((r) => {
    const s = r.project_id === null ? undefined : byScheme.get(r.project_id);
    if (!s) return [];
    const repo = r.repo.toLowerCase();
    const needs = needsOf(JSON.parse(r.labels) as string[], s.name, s.rust, s.tools);
    return [
      {
        key: `${repo}#${r.job_id}`,
        repo,
        id: r.job_id,
        run: r.run_id,
        scheme: s.id,
        name: r.name,
        ship: !!r.ship,
        first: repo === ask.first,
        since: r.first_seen,
        needs: { ...needs, size: r.size },
        fit: fitOf(r, needs),
        pub: s.pub,
        runMs: r.ended_at! - r.started_at!,
        // A placing counts only when the job ran there: a failed start or a swapped runner leaves it on the row.
        placed: r.ran_on !== null && r.ran_on === r.placed_machine ? (r.placed_at ?? r.started_at!) : r.started_at!,
      },
    ];
  });
  const jobByKey = new Map(jobs.map((j) => [j.key, j]));
  const per = new Map<number, { ats: number[]; os: Set<Os>; load: Map<Os, Load[]>; seen: Map<Os, Sample[]>; msvc: boolean | null; tools?: ToolsFound }>();
  for (const x of samples) {
    const s = JSON.parse(x.data) as Sample;
    const p = per.get(x.machine_id) ?? per.set(x.machine_id, { ats: [], os: new Set(), load: new Map(), seen: new Map(), msvc: null }).get(x.machine_id)!;
    p.ats.push(x.at);
    p.os.add(s.os);
    (p.load.get(s.os) ?? p.load.set(s.os, []).get(s.os)!).push([x.at, ...ownUse(s)]);
    (p.seen.get(s.os) ?? p.seen.set(s.os, []).get(s.os)!).push({ ...s, at: x.at });
    if (typeof s.msvc === 'boolean') p.msvc = s.msvc;
    if (s.tools) p.tools = { ...p.tools, ...s.tools };
  }
  const spells: Record<number, [number, number][]> = {};
  for (const [id, p] of per) spells[id] = spellsOf(p.ats);
  // The threads the CI in a PC's test VMs really took at `t`: as guestsOf, at most those jobs' steady levels.
  const guestCi = (host: number, t: number) =>
    ask.machines.reduce((n, v) => {
      if (v.host !== host) return n;
      const on = rows.filter((r) => r.ran_on === v.id && r.started_at! <= t && t < r.ended_at!);
      const seen = per.get(v.id)?.seen;
      const used = on.length ? mostAt(seen?.get('windows') ?? seen?.get('linux') ?? [], t) : null;
      return used !== null
        ? n +
            Math.min(
              used,
              on.reduce((a, r) => a + steadyOf(jobByKey.get(`${r.repo.toLowerCase()}#${r.job_id}`)?.fit ?? { profile: null, spec: r.size }), 0),
            )
        : n;
    }, 0);
  const machines: ReplayMachine[] = ask.machines.map((m) => {
    const p = per.get(m.id);
    const os: Os[] = p ? [...p.os] : ['windows', 'linux'];
    // Windows's host counters take in WSL and the VMs (src/ci-load.ts pcThreads), so its samples are the PC's load when it has them.
    const load = !p ? [] : m.vm ? (p.load.get('windows') ?? p.load.get('linux') ?? []) : pcLoad(p.seen, kwin.get(m.id) ?? 1, (t) => guestCi(m.id, t));
    return {
      id: m.id,
      name: m.name,
      priority: m.priority,
      os,
      session: m.vm && os.includes('windows'),
      vm: m.vm,
      schemes: m.schemes,
      msvc: p?.msvc ?? m.msvc,
      tools: toolsOf(p?.tools, p?.msvc ?? undefined) ?? m.tools ?? null,
      cap: m.cap,
      spells: spells[m.id] ?? [],
      load,
      ...(m.host === undefined ? {} : { host: m.host }),
      ...(m.keep ? { keep: m.keep } : {}),
      ...(m.risk === undefined ? {} : { risk: m.risk }),
    };
  });
  const input: ReplayIn = { start, end, jobs, machines };
  const without: Record<number, Totals> = {};
  for (const m of machines) without[m.id] = replay(input, m.id);
  return { day: ask.day, spells, all: replay(input, null), without, jobs: jobs.length, realWaitMs: jobs.reduce((n, j) => n + Math.max(0, j.placed - j.since), 0) };
}

/** How far the all-machines replay is from the real waits, as a share of them (floored, METER.floorWaitMs a job). */
export const gapOf = (real: number, replayed: number, jobs: number) => Math.abs(replayed - real) / Math.max(real, jobs * METER.floorWaitMs, 1);

/** The Pacific days ended before `now`, the oldest `back` of them first. */
export function endedDays(now: number, back: number): string[] {
  const today = pacificDayStart(pacificDay(now))!;
  return Array.from({ length: back }, (_, k) => pacificDay(today - (back - k) * DAY + 12 * HOUR));
}

/** One day of a machine's card. */
export interface MeterDayView {
  day: string;
  jobs: number;
  jobHours: number;
  /** The replay's estimate; null: not replayed yet (today, or a night it didn't run). */
  waitSaved: number | null;
  /** The all-machines replay was more than METER.roughShare off the real waits that day. */
  rough: boolean;
}

/** A machine's card (take A): its week's real counts and estimated savings, or that it has run nothing yet. */
export interface MeterView {
  days: MeterDayView[];
  jobs: number;
  jobHours: number;
  threadHours: number;
  /** Estimates over the replayed days; null: none replayed. */
  waitSavedHours: number | null;
  paidMinutesSaved: number | null;
  perigeeHoursSaved: number | null;
  /** Its share of every machine's job-hours this week; null: none ran. */
  share: number | null;
  /** How far the all-machines replay was from the real waits over the week's replayed days; null: none. */
  gap: number | null;
  /** It has never run a job: when it was first online (null: no spell kept). */
  empty: { since: number | null } | null;
}

export interface MeterDeps {
  store: Pick<Store, 'meterStarted' | 'meterBookFacts' | 'meterSaveReplay' | 'meterReplayDays' | 'meterDays' | 'meterSince'>;
  schemes(): (MeterScheme & { repo: string | null })[];
  machines(): ReplayAsk['machines'];
  first(): string | null;
  isPublic(repo: string): Promise<boolean | null>;
  /** The live database's path, which the replay opens read-only. */
  db: string;
  /** Runs tools/pool-replay.ts on perigee's heavy slot with the ask, answering with its result. */
  run(ask: ReplayAsk): Promise<ReplayResult>;
  now(): number;
  log(line: string): void;
}

const hours = (ms: number) => ms / HOUR;

/** The rows a replayed day writes: each machine's hours online and lent, and what it saved, by scheme. */
export function replayRows(r: ReplayResult, machines: ReplayAsk['machines'], booked: ReadonlySet<string>): DayReplay['rows'] {
  const [start, end] = dayBounds(r.day);
  return machines.flatMap((m) => {
    const online = hours(spellMs(r.spells[m.id] ?? [], start, end));
    const saved = r.without[m.id] ? savedBy(r.all, r.without[m.id]) : new Map();
    const schemes = new Set([...m.schemes, ...saved.keys(), ...[...booked].filter((k) => k.startsWith(`${m.id}:`)).map((k) => Number(k.split(':')[1]))]);
    return [...schemes].map((s) => {
      const x = saved.get(s) ?? { wait: 0, paid: 0, perigee: 0 };
      return { machine_id: m.id, day: r.day, project_id: s, online_hours: online, lent_hours: m.schemes.includes(s) ? online : 0, wait_saved_hours: hours(x.wait), paid_minutes_saved: x.paid, perigee_hours_saved: hours(x.perigee) };
    });
  });
}

/** The nightly books and replay, and each machine's card from them. */
export class PcMeter {
  private busy = false;
  private cache: { at: number; views: Map<number, MeterView> } | null = null;
  private d: MeterDeps;
  constructor(d: MeterDeps) {
    this.d = d;
  }

  /** Books the ended days pool_jobs still holds, then replays each not replayed yet, one at a time. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const days = endedDays(this.d.now(), METER.catchUpDays);
      const schemes = this.d.schemes();
      const booked = new Map<string, Set<string>>();
      for (const day of days) {
        const [start, end] = dayBounds(day);
        const facts = [...factsOf(this.d.store.meterStarted(start, end), schemes, start, end).values()];
        this.d.store.meterBookFacts(facts.map((f) => ({ machine_id: f.machine, day, project_id: f.scheme, jobs: f.jobs, job_hours: hours(f.jobMs), thread_hours: hours(f.threadMs) })));
        booked.set(day, new Set(facts.map((f) => `${f.machine}:${f.scheme}`)));
      }
      const done = new Set(this.d.store.meterReplayDays(days[0]).map((r) => r.day));
      const todo = days.filter((d) => !done.has(d));
      if (!todo.length) return;
      const machines = this.d.machines();
      const pub = new Map(await Promise.all(schemes.map(async (s) => [s.id, s.repo ? await this.d.isPublic(s.repo).catch(() => null) : null] as const)));
      for (const day of todo) {
        const r = await this.d.run({ db: this.d.db, day, machines, schemes: schemes.map((s) => ({ ...s, pub: pub.get(s.id) ?? null })), first: this.d.first() });
        const all = totalOf(r.all.wait);
        this.d.store.meterSaveReplay({
          spells: Object.entries(r.spells).flatMap(([id, ss]) => ss.map(([start, end]) => ({ machine_id: Number(id), start, end }))),
          rows: replayRows(r, machines, booked.get(day) ?? new Set()),
          check: { day, jobs: r.jobs, real_wait_hours: hours(r.realWaitMs), replay_wait_hours: hours(all), at: this.d.now() },
        });
        this.d.log(`pc meter: replayed ${day}: ${r.jobs} jobs, real waits ${hours(r.realWaitMs).toFixed(1)} h, replay ${hours(all).toFixed(1)} h`);
      }
      this.cache = null;
    } finally {
      this.busy = false;
    }
  }

  /** Every machine's card, worked out at most once a minute (the Machines page polls). */
  views(): Map<number, MeterView> {
    const now = this.d.now();
    if (this.cache && now - this.cache.at < 60_000) return this.cache.views;
    const today = pacificDay(now);
    const week = [...endedDays(now, METER.days - 1), today];
    const rows = this.d.store.meterDays(week[0]).filter((r) => r.day !== today);
    const [tStart] = dayBounds(today);
    for (const f of factsOf(this.d.store.meterStarted(tStart, now), this.d.schemes(), tStart, now + 1).values())
      rows.push({ machine_id: f.machine, day: today, project_id: f.scheme, jobs: f.jobs, job_hours: hours(f.jobMs), thread_hours: hours(f.threadMs), online_hours: null, lent_hours: null, wait_saved_hours: null, paid_minutes_saved: null, perigee_hours_saved: null });
    const checks = new Map(this.d.store.meterReplayDays(week[0]).map((c) => [c.day, c]));
    const rough = (day: string) => {
      const c = checks.get(day);
      return !!c && gapOf(c.real_wait_hours * HOUR, c.replay_wait_hours * HOUR, c.jobs) > METER.roughShare;
    };
    const cs = [...checks.values()];
    const gap = cs.length
      ? gapOf(
          cs.reduce((n, c) => n + c.real_wait_hours * HOUR, 0),
          cs.reduce((n, c) => n + c.replay_wait_hours * HOUR, 0),
          cs.reduce((n, c) => n + c.jobs, 0),
        )
      : null;
    const allHours = rows.reduce((n, r) => n + r.job_hours, 0);
    const views = new Map<number, MeterView>();
    for (const id of new Set([...this.d.machines().map((m) => m.id), ...rows.map((r) => r.machine_id)])) {
      const mine = rows.filter((r) => r.machine_id === id);
      const days = week.map((day): MeterDayView => {
        const d = mine.filter((r) => r.day === day);
        const replayed = d.some((r) => r.wait_saved_hours !== null);
        return { day, jobs: d.reduce((n, r) => n + r.jobs, 0), jobHours: d.reduce((n, r) => n + r.job_hours, 0), waitSaved: replayed ? d.reduce((n, r) => n + (r.wait_saved_hours ?? 0), 0) : null, rough: rough(day) };
      });
      const est = (k: 'wait_saved_hours' | 'paid_minutes_saved' | 'perigee_hours_saved') => (mine.some((r) => r[k] !== null) ? mine.reduce((n, r) => n + (r[k] ?? 0), 0) : null);
      const jobs = days.reduce((n, d) => n + d.jobs, 0);
      const jobHours = days.reduce((n, d) => n + d.jobHours, 0);
      const since = jobs ? null : this.d.store.meterSince(id);
      views.set(id, {
        days,
        jobs,
        jobHours,
        threadHours: mine.reduce((n, r) => n + r.thread_hours, 0),
        waitSavedHours: est('wait_saved_hours'),
        paidMinutesSaved: est('paid_minutes_saved'),
        perigeeHoursSaved: est('perigee_hours_saved'),
        share: allHours ? jobHours / allHours : null,
        gap,
        empty: since && !since.ran ? { since: since.first } : null,
      });
    }
    this.cache = { at: now, views };
    return views;
  }
}
