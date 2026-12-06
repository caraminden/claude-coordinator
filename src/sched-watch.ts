// The scheduler, watching only (Plot 13 S1, specs/one-job-scheduler.md section 14): beside today's placers, it asks
// place() (src/scheduler.ts) where it would have put each job the books hear of, at the moment the job was asked, and
// writes the answer in `sched_would` beside the books' row of where the job really went. It places nothing.
//   - One look per job, at its asked time: the jobs running then are the room booked (at the scheduler's own sizes),
//     the jobs waiting then stand in line with it, and the places are as the watcher last saw them before that moment
//     (their limits, switches and measured use), from a ring it keeps. A job the books hear of late (a heavy job is
//     booked when it ends) is looked at late, the same way.
//   - simulate() is the other use: a day's jobs replayed through place() from start to end (tools/sched-replay.ts).
// Pure but for SchedWatch, which reads the store and the server's places.
import type { SchedJob, SchedKind } from './books.ts';
import { countedRuns, percentile, POOL } from './runner-pool.ts';
import { type Answer, type Ask, place, type Place, SCHED } from './scheduler.ts';

/** The watcher's numbers. */
export const WATCH = {
  everyMs: 30_000,
  /** A job is looked at once the books have had this long to hear where it went. */
  lagMs: 30_000,
  /** Jobs asked longer ago than this are left unwatched. */
  backMs: 24 * 3_600_000,
  /** The most jobs one tick looks at: the rest wait for the next. */
  perTick: 100,
  /** How long the ring of places is kept. */
  ringMs: 2 * 3_600_000,
  /** A kind key's size is learned from its runs this far back, read again this often. */
  sizesBackMs: 7 * 86_400_000,
  sizesEveryMs: 5 * 60_000,
} as const;

export type WatchPlace = Omit<Place, 'jobs'>;

/** What the scheduler would have done with one job, as `sched_would` keeps it. */
export interface Would {
  kind: SchedKind;
  key: string;
  /** The moment it was judged at: when the job was asked. */
  at: number;
  state: Answer['state'];
  place: string | null;
  why: string | null;
  rung: number;
  line: number;
  /** Threads it counted the job as. */
  size: number;
  /** 1: the places were as seen within a minute before `at`, measured use included; 0: as they are now, by the books alone. */
  measured: number;
}

/** A job kind's key, for its learned size: a turn's is its scheme; any other's its scheme and label (a CI job's name, a command). */
export const kindKey = (r: Pick<SchedJob, 'kind' | 'project_id' | 'label'>) => `${r.kind}\0${r.project_id ?? ''}\0${r.kind === 'turn' ? '' : (r.label ?? '')}`;

/** Each kind key's measured runs (threads), newest first, from rows newest first. */
export function runsOf(rows: readonly Pick<SchedJob, 'kind' | 'project_id' | 'label' | 'cores'>[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const r of rows) {
    if (r.cores === null) continue;
    const runs = out.get(kindKey(r)) ?? out.set(kindKey(r), []).get(kindKey(r))!;
    if (runs.length < POOL.measure.runs) runs.push(r.cores);
  }
  return out;
}

/**
 * A kind's learned size from its runs' figures (threads, newest first; Plot 11's rule, #2333): POOL.measure.pct of them,
 * less their stale peaks (countedRuns), a tenth over a whole thread being noise, never under 1; the spec's number until
 * one is measured. The scheduler's turns, builds and GPU jobs, which the profile model doesn't place (a CI job is sized
 * by its profile since #2672: src/pool-place.ts sizeOfKind).
 */
export function learnedSize(spec: number, runs: readonly number[]): number {
  const p = percentile(countedRuns(runs), POOL.measure.pct);
  return p === null ? spec : Math.max(1, Math.ceil(p - 0.1));
}

/** A row's size as the scheduler counts it: its kind key's learned size (Plot 11's rule), else the spec's number. */
export const sizeOf = (r: Pick<SchedJob, 'kind' | 'project_id' | 'label'>, runs: ReadonlyMap<string, number[]>) => learnedSize(SCHED.sizes[r.kind], runs.get(kindKey(r)) ?? []);

/** The place a books' row names; null: none the scheduler knows (a runner of somebody else's, or not placed yet). */
export function placeOf(r: Pick<SchedJob, 'place' | 'machine_id' | 'person_id'>): string | null {
  if (r.place === 'perigee' || r.place === 'github') return r.place;
  if (r.place === 'machine') return r.machine_id === null ? null : `m${r.machine_id}`;
  return r.place === 'cloud' && r.person_id !== null ? `cloud:${r.person_id}` : null;
}

export interface AskFacts {
  /** The scheme whose ships go first (Citadel's own). */
  first: number | null;
  runs: ReadonlyMap<string, number[]>;
  /** What a CI job needs, from its labels (the books keep only its name); left out or null: nothing known. */
  needs?(row: SchedJob): Ask['needs'] | null;
}

/** A books' row as the ask it would have been. */
export function askOf(r: SchedJob, f: AskFacts): Ask {
  const ship = r.asker === 'ship';
  return {
    kind: r.kind,
    key: r.key,
    scheme: r.project_id,
    // A turn that took a worker past its place's size on a person's word (Start now) is the order's first step; one resumed after a restart may go past too, in its own place in the order.
    asker: { person: r.person_id, ship, first: ship && r.project_id === f.first, auto: r.kind === 'turn' && r.rank === 2, urgent: r.over === 'forced', resumed: r.over === 'restart' },
    needs: f.needs?.(r) ?? (r.kind === 'gpu' ? { gpu: true } : {}),
    size: sizeOf(r, f.runs),
    since: r.asked_at,
    exempt: !!r.exempt,
    // A minion's tools are lent on a named machine (its screen, its GPU): the ask named it, so the answer is for that one.
    ...((r.kind === 'screen' || r.kind === 'gpu') && r.machine_id !== null ? { where: `m${r.machine_id}` } : {}),
  };
}

/**
 * What the scheduler would have done with `key` at `t`, among `rows` (every row asked by `t` and not ended by it): the
 * ones that had started are the places' booked room, the rest stand in line.
 */
export function lookAt(t: number, key: SchedJob, rows: readonly SchedJob[], places: readonly WatchPlace[], f: AskFacts): Answer | null {
  const jobs = new Map<string, Place['jobs'][number][]>(places.map((p) => [p.id, []]));
  // The job itself always asks: one that ended the instant it was asked is not among `rows`.
  const asks: Ask[] = [askOf(key, f)];
  for (const r of rows) {
    if (r.kind === key.kind && r.key === key.key) continue;
    // A row that never started and never ended is not a job still waiting a day on.
    if (r.started_at === null && t - r.asked_at > WATCH.backMs) continue;
    if (r.started_at !== null && r.started_at <= t) {
      if (!r.exempt) jobs.get(placeOf(r) ?? '')?.push({ kind: r.kind, size: sizeOf(r, f.runs), scheme: r.project_id, person: r.person_id, seen: t - r.started_at >= SCHED.unseenMs });
    } else asks.push(askOf(r, f));
  }
  const out = place({ asks, places: places.map((p) => ({ ...p, jobs: jobs.get(p.id)! })), now: t });
  return out.find((a) => a.ask.kind === key.kind && a.ask.key === key.key) ?? null;
}

export interface WatchDeps {
  store: {
    /** Rows asked since `since` and by `until` with no `sched_would` row, oldest first. */
    schedUnwatched(since: number, until: number, limit: number): SchedJob[];
    /** Rows asked by `t` and not ended by it. */
    schedAt(t: number): SchedJob[];
    /** Rows with a measure that ended since `since`, newest first. */
    schedMeasured(since: number): Pick<SchedJob, 'kind' | 'project_id' | 'label' | 'cores'>[];
    schedWouldSave(rows: Would[]): void;
  };
  /** Every place as it is now: its limits, its switches, its measured use. */
  places(): WatchPlace[];
  first(): number | null;
  needs?: AskFacts['needs'];
  now(): number;
  log(line: string): void;
}

export class SchedWatch {
  private d: WatchDeps;
  private ring: { at: number; places: WatchPlace[] }[] = [];
  private runs: { at: number; runs: Map<string, number[]> } | null = null;
  private said = '';

  constructor(deps: WatchDeps) {
    this.d = deps;
  }

  /** One look at the books: never throws (a watcher's trouble is one log line, said once). */
  tick(): Would[] {
    try {
      return this.look();
    } catch (err) {
      const line = `[sched watch] ${err instanceof Error ? err.message : String(err)}`;
      if (line !== this.said) this.d.log(line);
      this.said = line;
      return [];
    }
  }

  private look(): Would[] {
    const now = this.d.now();
    const live = this.d.places();
    this.ring.push({ at: now, places: live });
    while (this.ring[0].at < now - WATCH.ringMs) this.ring.shift();
    if (!this.runs || now - this.runs.at >= WATCH.sizesEveryMs) this.runs = { at: now, runs: runsOf(this.d.store.schedMeasured(now - WATCH.sizesBackMs)) };
    const f: AskFacts = { first: this.d.first(), runs: this.runs.runs, needs: this.d.needs };
    const out: Would[] = [];
    for (const r of this.d.store.schedUnwatched(now - WATCH.backMs, now - WATCH.lagMs, WATCH.perTick)) {
      const t = r.asked_at;
      // The places as last seen before the job was asked; from before the ring (or its first minute), as now with no measure.
      const seen = this.ring.findLast((s) => s.at <= t && t - s.at <= 2 * WATCH.everyMs);
      const places = seen?.places ?? live.map((p) => ({ ...p, measured: null, peak: null, memFree: null, off: null, takes: Object.fromEntries(Object.entries(p.takes).map(([k, v]) => [k, { ...v, measured: null }])) }));
      const a = lookAt(t, r, this.d.store.schedAt(t), places, f);
      if (a) out.push({ kind: r.kind, key: r.key, at: t, state: a.state, place: a.place, why: a.why, rung: a.rung, line: a.line, size: a.ask.exempt ? 0 : (a.ask.size ?? 0), measured: seen ? 1 : 0 });
    }
    if (out.length) this.d.store.schedWouldSave(out);
    return out;
  }
}

/** One job of a day to replay: when it was asked and how long it ran once started. */
export interface SimJob {
  ask: Ask;
  runMs: number;
}

export interface SimOut {
  /** Each job: where it started and when; null place: never, by the end. */
  jobs: { key: string; kind: SchedKind; place: string | null; asked: number; started: number | null; why: string | null; over: boolean }[];
  /** Each place's most at once: jobs of each kind, and threads booked. */
  peaks: Record<string, { threads: number } & Partial<Record<SchedKind, number>>>;
}

/**
 * A day replayed: each job starts where and when place() would have started it, runs as long as it really ran, and its
 * room is booked meanwhile. Time moves from one asking or ending to the next (and each minute while any job waits, so
 * waits move up their steps). Nothing is measured: the places' room is their limits and the replay's own books.
 */
export function simulate(jobs: readonly SimJob[], places: readonly WatchPlace[], end: number): SimOut {
  const todo = [...jobs].sort((a, b) => a.ask.since - b.ask.since);
  const waiting: SimJob[] = [];
  const running: { job: SimJob; place: string; size: number; until: number }[] = [];
  const out = new Map<string, SimOut['jobs'][number]>();
  const peaks: SimOut['peaks'] = Object.fromEntries(places.map((p) => [p.id, { threads: 0 }]));
  const id = (a: Ask) => `${a.kind}\0${a.key}`;
  let t = todo[0]?.ask.since ?? end;
  while (t <= end && (todo.length || waiting.length)) {
    while (todo.length && todo[0].ask.since <= t) waiting.push(todo.shift()!);
    for (let k = running.length - 1; k >= 0; k--) if (running[k].until <= t) running.splice(k, 1);
    const at = places.map((p) => ({ ...p, jobs: running.filter((r) => r.place === p.id).map((r) => ({ kind: r.job.ask.kind, size: r.size, scheme: r.job.ask.scheme, person: r.job.ask.asker.person, screen: !!r.job.ask.needs?.screen })) }));
    for (const a of place({ asks: waiting.map((w) => w.ask), places: at, now: t })) {
      const job = waiting.find((w) => w.ask === a.ask)!;
      out.set(id(a.ask), { key: a.ask.key, kind: a.ask.kind, place: a.place, asked: a.ask.since, started: a.state === 'placed' ? t : null, why: a.why, over: !!a.over });
      if (a.state === 'waiting') continue;
      waiting.splice(waiting.indexOf(job), 1);
      if (a.state === 'placed' && a.place && !a.ask.exempt) running.push({ job, place: a.place, size: a.size, until: t + job.runMs });
    }
    for (const p of places) {
      const here = running.filter((r) => r.place === p.id);
      const peak = peaks[p.id];
      peak.threads = Math.max(
        peak.threads,
        here.reduce((n, r) => n + r.size, 0),
      );
      for (const r of here) peak[r.job.ask.kind] = Math.max(peak[r.job.ask.kind] ?? 0, here.filter((x) => x.job.ask.kind === r.job.ask.kind).length);
    }
    const next = Math.min(todo[0]?.ask.since ?? Infinity, ...running.map((r) => r.until), waiting.length ? t + 60_000 : Infinity);
    if (next === Infinity) break;
    t = Math.max(next, t + 1);
  }
  return { jobs: [...out.values()], peaks };
}
