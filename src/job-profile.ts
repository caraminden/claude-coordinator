// A CI job kind's profile from its runs' traces, and "would this job fit on this PC now" from them (#2542, Z1 of
// specs/ci-sizing-from-profiles.md, sections 4, 5 and 8). Pure. It only answers: the pool's placing is src/runner-pool.ts's,
// and src/pool-watch.ts writes this module's answer beside the pool's real one.
//   - A trace is a run's threads and memory per 30 s step from its start, from its runner's samples (the books' pool_jobs.trace).
//   - A profile is its kind's last 10 traces, nothing fitted: a draw of a job's future is one of them, picked at random.
//   - fits(): the steady line (the PC's own use, the new job's steady level and each running job's rest, levelAt, within its
//     share) and the burst line (in at
//     most 1 draw in 20 does the PC pass 90% of its threads in any step of the next 8 minutes), and memory (its own memory
//     in use plus every job's peak leaves it at least the larger of 4 GB and a tenth, #2544).
import { BUSY, memNeedGb } from './owner-busy.ts';

/** The model's numbers. */
export const PROFILE = {
  stepMs: 30_000,
  /** A kind's profile is its last this many traces. */
  runs: 10,
  /** A PC with this many of a kind's traces of its own counts the kind by them alone (#2671): a build reads more threads on a bigger PC. */
  ownRuns: 3,
  /** A run with fewer samples adds no trace (as POOL.measure.samples). */
  samples: 3,
  draws: 200,
  /** Steps looked ahead: 8 minutes. */
  horizon: 16,
  /** The most draws, as a share, that may pass the burst line. */
  risk: 0.05,
  /** The burst line: this share of the PC's threads, never planned into. */
  hard: 0.9,
  /** The Windows correction is held between these. */
  kwin: { min: 1, max: 2 },
  /** Slots reading this many threads or more are read for the Windows correction; under `quiet` all told, the PC is quiet. */
  kwinSlots: 2,
  quiet: 0.5,
  /** Every Windows slot read about 0 before Nov 30 00:00 PST (spec section 4): no older Windows reading counts. */
  winFrom: Date.UTC(2026, 10, 30, 8, 0),
  /**
   * A Linux memory reading from before #2905 (a Step with no mark) added up each process's RSS, so memory they share counted
   * once for each. In the samples of Dec 9 to 23, what the whole PC held was at most `share` of every such reading over
   * `over` GB (the proof's 73.7 GB: 43.2 held) and near the ones below it. Dropping them instead would book a kind at its
   * guess until it ran again (the proof: 4 GB). They age out as new runs come in.
   */
  oldLinuxMem: { over: 25, share: 0.65 },
} as const;

/**
 * A kind whose runs end before three samples (#2819): on Dec 21 Peek's `plan`, 28 s of API calls, waited 29 minutes at the
 * 4 threads and 4 GB of a kind never measured. No one short run sizes a kind (#2526: a 30 s flake, then one of 33 min at
 * 21.4 threads), but its last `runs` runs within `ms`, and none ever traced, do (shortProfile).
 */
export const SHORT = {
  runs: 10,
  /** Three 30 s samples and one of the pool's 15 s looks: a run past it had time to be traced. */
  ms: 105_000,
  /** One of them may read up to this: a gap in the pool's looks stretches the runs in it (Dec 21 18:24, Peek's three short jobs all "128 s"). */
  lateMs: 210_000,
  /** The least such a kind counts for, and what it counts for while no run of it was sampled. */
  threads: 1,
  memGb: 1,
  /** A waiting job of one holds a PC only when it counts for more than this: smaller, the next room that opens takes it. */
  holdOver: 8,
} as const;

/** One 30 s step of a run: the most threads its runner read in it, and the most memory in GB (null: none read); a third of 1: that memory counts what its processes share once (#2905). */
export type Step = [threads: number, memGb: number | null, pss?: 1];

/** A runner's sample while its job ran: when, its threads, its memory in bytes (0 or left out: none read). */
export interface TraceSample {
  at: number;
  threads: number;
  mem?: number | null;
  /** `mem` counts memory its processes share once (RunnerCpu.pss). */
  pss?: boolean;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** The most threads and the most memory of some samples, as one step. */
export function highestOf(samples: readonly TraceSample[]): Step {
  const threads = r2(Math.max(...samples.map((s) => s.threads)));
  const top = samples.reduce((a, s) => ((s.mem ?? 0) > (a.mem ?? 0) ? s : a));
  if (!top.mem) return [threads, null];
  const gb = r2(top.mem / 1024 ** 3);
  return top.pss ? [threads, gb, 1] : [threads, gb];
}

/** A Linux step's memory in GB as its kind's profile counts it: a reading from before #2905 at what the PC really held (PROFILE.oldLinuxMem). */
export function linuxMem([, gb, pss]: Step): number | null {
  const { over, share } = PROFILE.oldLinuxMem;
  return gb === null || pss || gb <= over ? gb : Math.max(over, gb * share);
}

/**
 * A run's trace from its runner's samples: one step per 30 s from its start to its end, each the most of the samples in
 * it, a step with none carrying the one before. Null under PROFILE.samples samples.
 */
export function traceOf(startedAt: number, endedAt: number, samples: readonly TraceSample[]): Step[] | null {
  if (samples.length < PROFILE.samples) return null;
  const n = Math.max(1, Math.ceil((endedAt - startedAt) / PROFILE.stepMs));
  const t: number[][] = Array.from({ length: n }, () => []);
  const m: TraceSample[][] = Array.from({ length: n }, () => []);
  for (const s of samples) {
    // A sample covers the 30 s before it, so one at exactly 30 s is the first step's.
    const i = Math.min(n - 1, Math.max(0, Math.floor((s.at - startedAt - 1) / PROFILE.stepMs)));
    t[i].push(s.threads);
    if (s.mem) m[i].push(s);
  }
  let last: Step = [0, null];
  return t.map((ts, i) => {
    const [, ...mem] = m[i].length ? highestOf(m[i]) : last;
    return (last = [ts.length ? r2(Math.max(...ts)) : last[0], ...mem]);
  });
}

/** A trace as the books keep it (JSON), or null when it isn't one. */
export function parseTrace(json: string | null | undefined): Step[] | null {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v) || !v.length) return null;
    const out: Step[] = [];
    for (const s of v) {
      if (!Array.isArray(s) || typeof s[0] !== 'number' || !Number.isFinite(s[0])) return null;
      const gb = typeof s[1] === 'number' ? s[1] : null;
      out.push(s[2] === 1 ? [s[0], gb, 1] : [s[0], gb]);
    }
    return out;
  } catch {
    return null;
  }
}

/** A kind's profile: its last runs' threads per step (corrected), and what people read off them. */
export interface Profile {
  /** Threads per step, one array a run, newest first. */
  runs: number[][];
  /** The mean over its runs of each run's mean. */
  steady: number;
  /** The highest step of any run. */
  peak: number;
  /** Seconds a run's steps sit above half its own peak, the median run. */
  burstSec: number;
  /** When a run first passes half its peak, seconds from its start, the median run. */
  burstAt: number;
  /** The most memory any run held, GB; null: none read. */
  memGb: number | null;
  /** The kind on each PC with PROFILE.ownRuns of its traces or more, from those alone (#2671); fits() counts it there. */
  on?: ReadonlyMap<number, Profile>;
  /** Only on a short kind's (shortProfile): how many of its runs were sampled at all. */
  short?: number;
  /** Only on a stand-in for a kind with no measured run to go by (src/pool-fit.ts profileFor): it counts in a fit, and is never shown as measured. */
  guess?: true;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: readonly number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** A kind's profile from its traces, newest first (the first PROFILE.runs count), each step's threads times `k` (a Windows PC's correction); null with none. */
export function profileOf(traces: readonly (readonly Step[])[], k = 1): Profile | null {
  const runs = traces
    .filter((t) => t.length)
    .slice(0, PROFILE.runs)
    .map((t) => t.map((s) => s[0] * k));
  if (!runs.length) return null;
  const half = runs.map((r) => Math.max(...r) / 2);
  const mems = traces.slice(0, PROFILE.runs).flatMap((t) => t.flatMap((s) => (s[1] === null ? [] : [s[1]])));
  return {
    runs,
    steady: r2(mean(runs.map(mean))),
    peak: r2(Math.max(...runs.flat())),
    burstSec: median(runs.map((r, i) => r.filter((x) => x > half[i]).length)) * (PROFILE.stepMs / 1000),
    burstAt:
      median(
        runs.map((r, i) =>
          Math.max(
            0,
            r.findIndex((x) => x > half[i]),
          ),
        ),
      ) *
      (PROFILE.stepMs / 1000),
    memGb: mems.length ? Math.max(...mems) : null,
  };
}

/** One finished run for shortProfile: how long it took, and its highest sample (corrected), when it had one. */
export interface ShortRun {
  ms: number;
  read: Step | null;
}

/**
 * A short kind's profile (SHORT) from its last runs, newest first; null while they don't show one. Its size is its highest
 * sample, not a mean: one or two samples a run are too few to average (Peek's `compliance` reads 3.8 to 6.6 threads).
 * The run let past SHORT.ms sizes nothing (#2973: Cantrips' `check`, 30 s since its cap, booked 14 threads off one old 137 s
 * run); when only it was sampled, the kind's size isn't known, so null (the spec) and not the 1 thread of one never sampled.
 */
export function shortProfile(last: readonly ShortRun[]): Profile | null {
  const kept = last.slice(0, SHORT.runs);
  if (kept.length < SHORT.runs || kept.filter((r) => r.ms > SHORT.ms).length > 1 || kept.some((r) => r.ms > SHORT.lateMs)) return null;
  const runs = kept.map((r) => (r.ms > SHORT.ms ? { ...r, read: null } : r));
  const reads = runs.flatMap((r) => (r.read ? [r.read] : []));
  if (!reads.length && kept.some((r) => r.read)) return null;
  const most = r2(Math.max(SHORT.threads, ...reads.map((r) => r[0])));
  const steps = runs.map((r) => Math.max(1, Math.ceil(r.ms / PROFILE.stepMs)));
  return {
    runs: runs.map((r, i) => Array.from({ length: steps[i] }, () => (r.read ? Math.max(SHORT.threads, r.read[0]) : most))),
    steady: most,
    peak: most,
    burstSec: median(steps) * (PROFILE.stepMs / 1000),
    burstAt: 0,
    memGb: Math.max(SHORT.memGb, ...reads.map((r) => r[1] ?? 0)),
    short: reads.length,
  };
}

/** One reading of a Windows PC for its correction: the whole PC's threads in use, its Windows slots' threads, its Linux slots' (WSL's). */
export interface KwinReading {
  used: number;
  windows: number;
  linux: number;
}

/**
 * A Windows PC's correction (spec section 4): a Windows slot's job object catches only part of a build's CPU (#2521), so
 * over its last day, at readings where its Windows slots read PROFILE.kwinSlots threads or more, the PC's CPU above its
 * quiet level (and its Linux slots' own) over its Windows slots' sum, the median, held in PROFILE.kwin. The quiet level is
 * the median of its readings with every slot under PROFILE.quiet. 1 with no reading to go on.
 */
export function windowsFactor(readings: readonly KwinReading[]): number {
  const quietOnes = readings.filter((r) => r.windows + r.linux < PROFILE.quiet).map((r) => r.used);
  const quiet = quietOnes.length ? median(quietOnes) : 0;
  const ratios = readings.filter((r) => r.windows >= PROFILE.kwinSlots).map((r) => (r.used - quiet - r.linux) / r.windows);
  if (!ratios.length) return 1;
  return r2(Math.min(PROFILE.kwin.max, Math.max(PROFILE.kwin.min, median(ratios))));
}

/** A PC as fits() asks of it. */
export interface FitPlace {
  /** Its machine id, for a kind's profile from its own runs (Profile.on). Left out: the pool-wide one. */
  id?: number;
  /** Its threads. */
  threads: number;
  /** The share of it CI may take it to: POOL.pcShare, or less while its owner is busy. */
  share: number;
  /** The whole PC's threads in use now (the most of the last minute), everything counted. */
  used: number;
  /** What its running CI jobs read now, corrected as their profiles are: the PC's own use is `used` less this. */
  ci: number;
  /** The owner's CI limit in threads: every job's steady level together stays within it. Left out: none. */
  limit?: number;
  /** Threads its owner keeps for themselves ("Keep for me", #2544): both lines are lower by this many. Left out: none. */
  keep?: number;
  /** Its memory in GB (#2544): all of it, in use now, and what its CI runners hold now. Left out: memory isn't checked. */
  mem?: { total: number; used: number; ci: number };
  /** The moment asked about: each running job's step is counted from its start to it. */
  now: number;
}

/** A job kind as fits() counts it: its profile, else its spec size flat for its whole run. */
export interface FitJob {
  profile: Profile | null;
  spec: number;
  /** Its job's name, for the waiting line's words. */
  name?: string;
  /** The threads it is booked for, which grow with what it uses (#2526). */
  booked?: number;
  /** A runner's, its job not known yet: the waiting jobs GitHub may hand it, and how many runners before it on its PC may take a bigger one (memJob). */
  handed?: { jobs: readonly FitJob[]; n: number };
}

/** A job running there: its kind, and when it started (jobs started together are at the same step). */
export interface FitRunning extends FitJob {
  startedAt: number;
}

/** `job` running since `startedAt`: one of a short kind still going past SHORT.ms isn't short, so it counts as a kind never measured, or as its booking where that grew past it. */
export function runningAs(job: FitJob, startedAt: number, now: number): FitRunning {
  if (job.profile?.short === undefined || now - startedAt <= SHORT.ms) return { ...job, startedAt };
  return { ...job, profile: null, spec: Math.max(job.spec, job.booked ?? 0), startedAt };
}

/** Whether a waiting job is small and over in seconds, so no PC is held for it (#2819). */
export const holdsNothing = (j: FitJob): boolean => j.profile?.short !== undefined && j.profile.steady <= SHORT.holdOver;

export interface Fit {
  ok: boolean;
  /** The steady line's level with the job: the PC's own use plus every job's steady level, in threads. */
  steady: number;
  /** The share of draws in which the PC passed the burst line in the next 8 minutes. */
  risk: number;
  /** In plain words. */
  why: string;
  /** The line that refused it: the steady line, the owner's CI limit, memory, or the burst line. Left out: it fits. */
  line?: 'steady' | 'limit' | 'memory' | 'burst';
  /** Refused for the memory of this job, which GitHub may hand its runner. */
  job?: string;
}

/** A job's steady level in threads: its profile's, else its spec size. */
export const steadyOf = (j: FitJob) => j.profile?.steady ?? j.spec;

/** A job's profile on the PC `id`: its kind's from that PC's own runs when it has them (Profile.on), else the pool-wide one. */
export const profileOn = (j: FitJob, id?: number): Profile | null => (id === undefined ? undefined : j.profile?.on?.get(id)) ?? j.profile;

/** A job's steady level on the PC `id`, as steadyOf with its kind's profile there (profileOn). */
export const steadyOn = (j: FitJob, id?: number) => profileOn(j, id)?.steady ?? j.spec;

/**
 * A running job's level on the steady line at `step` of its run, on the PC `id` (#2671): over its kind's runs still going at
 * that step, each one's mean over the rest of it, but a run ending within `horizon` steps counts its rest spread over the
 * horizon, as it frees its room inside it (counting it whole for 8 minutes was a large part of the model's over-count). A
 * kind never measured counts its spec size; a job past every run's end, its kind's steady level.
 */
export function levelAt(j: FitJob, step: number, id?: number, horizon: number = PROFILE.horizon): number {
  const p = profileOn(j, id);
  if (!p) return j.spec;
  const live = p.runs.filter((r) => r.length > step);
  if (!live.length) return p.steady;
  return r2(
    mean(
      live.map((r) => {
        const rest = r.slice(step);
        return rest.length > horizon ? mean(rest) : rest.reduce((a, b) => a + b, 0) / horizon;
      }),
    ),
  );
}

/** The memory a PC keeps free of CI's peaks (spec section 5): the larger of 4 GB and a tenth of it. */
export const memFloorGb = (totalGb: number) => Math.max(4, totalGb / 10);

/** A job's memory peak in GB by its own kind: measured, else memNeedGb's guess for a kind never measured. */
const ownMem = (j: FitJob, id?: number) => profileOn(j, id)?.memGb ?? j.profile?.memGb ?? memNeedGb({ size: j.spec, measured: null });

/**
 * The job whose memory `j` counts on the PC `id`: itself, or for a runner GitHub may hand several, the n-th biggest of them by
 * memory. Its threads are the n-th biggest by threads (swapSets), often another job: a proof smallest by threads and biggest by
 * memory started unchecked in a runner sized for a half of main's suite (#2907).
 */
const memJob = (j: FitJob, id?: number): FitJob => (j.handed && [...j.handed.jobs].sort((a, b) => ownMem(b, id) - ownMem(a, id))[j.handed.n]) ?? j;

/** A job's memory peak in GB on a PC of `totalGb`, at most BUSY.memNeedMaxShare of it, so a kind that peaked on a bigger PC doesn't wait on a smaller one for ever. */
export const memOf = (j: FitJob, totalGb: number, id?: number) => Math.min(ownMem(memJob(j, id), id), totalGb * BUSY.memNeedMaxShare);

/** A seeded draw in [0, 1) (mulberry32), so the same seed draws the same futures. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FitOptions {
  seed?: number;
  draws?: number;
  /** The most draws, as a share, that may pass the burst line: PROFILE.risk. */
  risk?: number;
  hard?: number;
  horizon?: number;
}

/**
 * If `job` started on `place` at `place.now`, beside `running`, would the PC hold? Both lines must: the steady line (own use, the
 * job's steady level and each running job's rest at its step, levelAt, within the share; every job's steady level within
 * the owner's CI limit) and the burst line (at most `risk` of the
 * draws pass `hard` of its threads in any step ahead). On the steady line each job counts as at most the share (a job
 * bigger than it needs only the share, rule 12); in the draws, at most the room the share leaves past the PC's own use, as
 * #2537's replay counted it (with the share, a build bigger than a laptop's room would never start beside any own use).
 */
export function fits(place: FitPlace, running: readonly FitRunning[], job: FitJob, o: FitOptions = {}): Fit {
  const draws = o.draws ?? PROFILE.draws;
  const allowed = o.risk ?? PROFILE.risk;
  const hard = o.hard ?? PROFILE.hard;
  const horizon = o.horizon ?? PROFILE.horizon;
  // The owner's kept threads come off both lines ("Keep for me", #2544).
  const keep = place.keep ?? 0;
  const share = Math.max(0, place.share * place.threads - keep);
  const line = r2(share);
  const hardT = r2(Math.max(0, hard * place.threads - keep));
  const own = Math.max(0, place.used - place.ci);
  const all = [...running.map((r) => ({ j: r as FitJob, step: Math.max(0, Math.floor((place.now - r.startedAt) / PROFILE.stepMs)) })), { j: job, step: 0 }];
  // A running job counts what is left of its run (levelAt); the new one its whole level, so a short burst beside own use still
  // has to fit the share at its start: the draws below cap each job at the room past own use, so they can't catch it.
  const ciSteady = all.reduce((a, x) => a + Math.min(share, x.j === job ? steadyOn(job, place.id) : levelAt(x.j, x.step, place.id, horizon)), 0);
  // The owner's CI limit caps what CI uses while it runs, so it counts each job's whole-run level, not one spread over the horizon.
  const ciRunning = all.reduce((a, x) => a + Math.min(share, steadyOn(x.j, place.id)), 0);
  const steady = r2(own + ciSteady);
  if (steady > share) return { ok: false, line: 'steady', steady, risk: 1, why: `steady use would be ${steady} threads, over the share of ${line}` };
  if (place.limit !== undefined && ciRunning > place.limit) return { ok: false, line: 'limit', steady, risk: 1, why: `CI's steady use would be ${r2(ciRunning)} threads, over the owner's CI limit of ${place.limit}` };
  // Memory (#2544): the PC's own memory in use plus every job's peak, the new one's included, stays under all of it less its floor.
  if (place.mem) {
    const { total } = place.mem;
    const want = r2(Math.max(0, place.mem.used - place.mem.ci) + all.reduce((a, x) => a + memOf(x.j, total, place.id), 0));
    const most = r2(total - memFloorGb(total));
    if (want > most) return { ok: false, line: 'memory', job: memJob(job, place.id).name, steady, risk: 1, why: `its own memory and every job's peak would be ${want} GB, over the ${most} GB CI may plan into of ${r2(total)} GB (${r2(want - most)} GB short)` };
  }
  // In the draws a job counts at most the room the share leaves past the PC's own use: a build bigger than that fills it, no more.
  const room = Math.max(0, share - own);
  const rnd = seeded(o.seed ?? 1);
  let over = 0;
  for (let d = 0; d < draws; d++) {
    // One past run each, picked at random; a kind never measured runs flat at its spec size.
    const picks = all.map((x) => {
      const p = profileOn(x.j, place.id);
      return { run: p ? p.runs[Math.floor(rnd() * p.runs.length)] : null, spec: x.j.spec, step: x.step };
    });
    for (let h = 0; h < horizon; h++) {
      let s = own;
      for (const p of picks) s += Math.min(room, p.run ? (p.run[p.step + h] ?? 0) : p.spec);
      if (s > hardT) {
        over++;
        break;
      }
    }
  }
  const risk = over / draws;
  const mins = (horizon * PROFILE.stepMs) / 60_000;
  const said = `${over} of ${draws} draws pass ${Math.round(hard * 100)}% (${hardT} threads) in the next ${mins} min`;
  if (risk > allowed) return { ok: false, line: 'burst', steady, risk, why: `${said}; at most ${Math.floor(allowed * draws)} may` };
  return { ok: true, steady, risk, why: `fits: steady ${steady} of ${line} threads; ${said}` };
}

/**
 * Why a job waits for a PC, in the model's words (#2543): the PC, the line it would pass, and the jobs beside it, with
 * fits()'s own numbers after. `beside`: the CI jobs running or starting there.
 */
export function waitWords(pc: string, job: string, beside: number, fit: Fit, hard: number = PROFILE.hard): string {
  const by = beside ? `beside the ${beside} running` : "on top of the PC's own use";
  if (fit.line === 'burst') return `${pc} would pass ${Math.round(hard * 100)}% if this ${job} bursts ${by} (${fit.why})`;
  if (fit.line === 'memory') return `${pc} has no memory for this ${fit.job ?? job} ${by} (${fit.why})`;
  if (fit.line === 'limit') return `${pc}'s owner lets CI use less than this ${job} would take ${by} (${fit.why})`;
  return `${pc} has no steady room for this ${job} ${by} (${fit.why})`;
}

/** The self-check's numbers (spec section 5, "The model checks itself"). */
export const CHECK = {
  /** Over this share of a PC's CI minutes in a day put over the burst line by CI, its allowed chance halves. */
  over: 0.02,
  /** One step at most this often: a halving while it is over, a step back while it is not. */
  everyMs: 86_400_000,
  /** The most halvings: 1 in 20, 40, 80, 160, then no draw may pass. */
  steps: 4,
} as const;

/**
 * A PC's last day for its self-check, from its readings (each one sample of `minutes`): the minutes CI ran there (its slots
 * read PROFILE.quiet threads or more, a Windows slot corrected by `k`), and those of them CI put the PC over the burst
 * line: over it, and its own use alone would not have been.
 */
export function ciOver(readings: readonly (KwinReading & { threads: number })[], k: number, minutes = 0.5, hard: number = PROFILE.hard): { ran: number; over: number } {
  let ran = 0;
  let over = 0;
  for (const r of readings) {
    const ci = r.windows * k + r.linux;
    if (ci < PROFILE.quiet || !r.threads) continue;
    ran += minutes;
    if (r.used > hard * r.threads && r.used - ci <= hard * r.threads) over += minutes;
  }
  return { ran, over };
}

/** A PC's self-check as kept: how many times its allowed chance is halved, and when that last moved. */
export interface CheckStep {
  step: number;
  at: number;
}

/** The next step: once every CHECK.everyMs, one more halving while CI's minutes over the line pass CHECK.over of its minutes, else one back. */
export function checkStep(was: CheckStep | undefined, day: { ran: number; over: number }, now: number): CheckStep {
  const bad = day.ran > 0 && day.over / day.ran > CHECK.over;
  if (!was) return { step: bad ? 1 : 0, at: now };
  if (now - was.at < CHECK.everyMs) return was;
  const step = Math.max(0, Math.min(CHECK.steps, was.step + (bad ? 1 : -1)));
  return step === was.step ? was : { step, at: now };
}

/** The allowed chance after `step` halvings. */
export const riskAt = (step: number) => PROFILE.risk / 2 ** step;
