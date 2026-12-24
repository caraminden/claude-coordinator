// The profile model, watching only (#2542, Z1 of specs/ci-sizing-from-profiles.md): after each look of the runner pool
// (src/runner-pool.ts), it asks src/job-profile.ts fits() where each job in the pool's line would start, and writes the
// answer in `pool_would` beside what the pool really did. It places nothing and changes nothing on any PC.
//   - The pool's answer: a job it started (a runner starting for it) on that machine, else it waited, with the pool's why.
//   - The model's: the line in order, each job on the PC with the most room both lines leave, each start counted for the
//     jobs after it. Plain jobs on PCs only: desktop and proof jobs, and test-box VMs, are the pool's alone (spec section 7).
//     Same-label jobs are taken one by one in line order (biggest first is Z2's), and nothing is held for a waited job.
//     It starts from the PCs as they were before this look's starts (the pool's starts are its answers, not the model's).
//   - A row is written when a job's pair of answers changes, so a job waiting an hour with neither moving is one row: a
//     pair holds from its row's `at` to the job's next row, or to its start in pool_jobs.
// Pure but for PoolWatch, which reads the store.
import type { ToolId } from './ci-tools.ts';
import { type CheckStep, checkStep, ciOver, type Fit, type FitPlace, type FitRunning, fits, type KwinReading, linuxMem, PROFILE, parseTrace, type Profile, profileOf, riskAt, runningAs, SHORT, type ShortRun, shortProfile, type Step, windowsFactor } from './job-profile.ts';
import { links } from './runner-fallback.ts';
import { fitPlaceOf, guestsOf, osOfRunner, profileFor, vmsOf } from './pool-fit.ts';
import { lowDisk, needsOf, type Os, POOL, type PoolPc, type PoolView } from './runner-pool.ts';

/** The watcher's numbers. */
export const PWATCH = {
  /** Profiles are read from the books again this often. */
  profilesEveryMs: 5 * 60_000,
  /** Each PC's Windows correction is worked out again this often, over its last kwinBackMs of readings. */
  kwinEveryMs: 3_600_000,
  kwinBackMs: 86_400_000,
  /** A Linux reading this near a Windows one of the same PC is read with it. */
  pairMs: 45_000,
} as const;

/** One row of `pool_would`: the pool's answer and the model's for a job at one look. */
export interface PoolWould {
  repo: string;
  job_id: number;
  at: number;
  /** The machine the pool started it on; null: it waited. */
  pool: number | null;
  pool_why: string | null;
  /** The machine the model would start it on; null: it would wait. */
  would: number | null;
  /** The model's steady level and burst risk there (the PC it would start on, else the one nearest to fitting); null: no PC could take it. */
  steady: number | null;
  risk: number | null;
  why: string;
}

/** A trace from the books with where it ran. */
export type TraceRow = {
  repo: string;
  name: string;
  runner: string | null;
  ran_on: number | null;
  trace: string | null;
  /** When it ended: a kind's rows from several PCs are put newest first by it. Left out: as given. */
  ended_at?: number | null;
};

/** A finished run from the books, traced or not, for the kinds too short to trace (#2819); `trace`: its highest sample alone when it had too few (`cores` and `mem_gb` before #2526). */
export type ShortRow = TraceRow & { started_at: number; ended_at: number; cores: number | null; mem_gb: number | null };

// A kind is its repo, job name and OS (spec section 4): a job's Windows and Linux runs are profiled apart.
export const kindOf = (repo: string, name: string, os: Os) => `${repo.toLowerCase()}\0${name}\0${os}`;

/**
 * Each kind's profile from its traces (newest first), a Windows run's steps times the correction of the PC it ran on. A run on
 * no pool runner (no OS known) counts for none. A Linux run's memory from before #2905 is brought down to what was held (linuxMem). A PC with PROFILE.ownRuns of a kind's traces or more also gets the kind from
 * those alone (Profile.on, #2671): the pool-wide one is its last PROFILE.runs traces on any PC. A kind with no trace gets
 * one from its last runs when they were all short (`ended`, newest first; shortProfile, #2819).
 */
export function profilesOf(rows: readonly TraceRow[], kwin: ReadonlyMap<number, number>, ended: readonly ShortRow[] = []): Map<string, Profile> {
  const memOf = (os: Os, s: Step) => (os === 'linux' ? linuxMem(s) : s[1]);
  const factor = (os: Os, on: number | null) => (os === 'windows' && on !== null ? (kwin.get(on) ?? 1) : 1);
  const by = new Map<string, { on: number | null; at: number; t: Step[] }[]>();
  for (const r of rows) {
    const t = parseTrace(r.trace);
    const os = osOfRunner(r.runner);
    if (!t || !os) continue;
    const k = factor(os, r.ran_on);
    const key = kindOf(r.repo, r.name, os);
    (by.get(key) ?? by.set(key, []).get(key)!).push({ on: r.ran_on, at: r.ended_at ?? 0, t: t.map((s) => [s[0] * k, memOf(os, s)]) });
  }
  const out = new Map<string, Profile>();
  for (const [k, ts] of by) {
    // Stable: rows with no end keep the order they came in.
    ts.sort((a, b) => b.at - a.at);
    const p = profileOf(ts.map((x) => x.t));
    if (!p) continue;
    const on = new Map<number, Profile>();
    for (const m of new Set(ts.flatMap((x) => (x.on === null ? [] : [x.on])))) {
      const mine = ts.filter((x) => x.on === m);
      const q = mine.length >= PROFILE.ownRuns ? profileOf(mine.map((x) => x.t)) : null;
      if (q) on.set(m, q);
    }
    out.set(k, on.size ? { ...p, on } : p);
  }
  const untraced = new Map<string, ShortRun[]>();
  for (const r of ended) {
    const os = osOfRunner(r.runner);
    const key = os && kindOf(r.repo, r.name, os);
    if (!key || out.has(key)) continue;
    const read: Step | null = parseTrace(r.trace)?.[0] ?? (r.cores === null ? null : [r.cores, r.mem_gb]);
    (untraced.get(key) ?? untraced.set(key, []).get(key)!).push({ ms: r.ended_at - r.started_at, read: read ? [read[0] * factor(os, r.ran_on), memOf(os, read)] : null });
  }
  for (const [k, runs] of untraced) {
    const p = shortProfile(runs);
    if (p) out.set(k, p);
  }
  return out;
}

/** A Windows PC's reading with its threads, for its self-check too. */
export type PcReading = KwinReading & { threads: number };

/** A sample from runner_load as the correction reads it. */
interface LoadSample {
  os?: string;
  cores?: number;
  cpu?: number;
  hv?: { total?: number } | null;
  runners?: { cpu?: number }[];
}

/** Each Windows PC's readings for its correction, from runner_load rows (oldest first): its own CPU, its Windows slots, the nearest WSL reading's slots. */
export function kwinReadings(rows: readonly { machine_id: number; at: number; data: string }[], from: number = PROFILE.winFrom): Map<number, PcReading[]> {
  const win = new Map<number, { at: number; used: number; slots: number; threads: number }[]>();
  const lin = new Map<number, { at: number; slots: number }[]>();
  for (const r of rows) {
    if (r.at < from) continue;
    let s: LoadSample;
    try {
      s = JSON.parse(r.data) as LoadSample;
    } catch {
      continue;
    }
    const cores = s.cores ?? 0;
    const slots = (s.runners ?? []).reduce((a, x) => a + ((x.cpu ?? 0) / 100) * cores, 0);
    if (s.os === 'windows') (win.get(r.machine_id) ?? win.set(r.machine_id, []).get(r.machine_id)!).push({ at: r.at, used: (Math.max(s.cpu ?? 0, s.hv?.total ?? 0) / 100) * cores, slots, threads: cores });
    else if (s.os === 'linux') (lin.get(r.machine_id) ?? lin.set(r.machine_id, []).get(r.machine_id)!).push({ at: r.at, slots });
  }
  const out = new Map<number, PcReading[]>();
  for (const [m, ws] of win) {
    const ls = lin.get(m) ?? [];
    let j = 0;
    out.set(
      m,
      ws.map((w) => {
        while (j + 1 < ls.length && Math.abs(ls[j + 1].at - w.at) <= Math.abs(ls[j].at - w.at)) j++;
        const near = ls[j] && Math.abs(ls[j].at - w.at) <= PWATCH.pairMs ? ls[j].slots : 0;
        return { used: w.used, windows: w.slots, linux: near, threads: w.threads };
      }),
    );
  }
  return out;
}

export interface JudgeFacts {
  /** The scheme's name and whether it builds Rust, for a job's needs from its labels; null: unknown. */
  scheme(id: number): { name: string; rust: boolean; tools?: readonly ToolId[] } | null;
  profiles: ReadonlyMap<string, Profile>;
  /** Each PC's Windows correction; left out, 1. */
  kwin: ReadonlyMap<number, number>;
  /** A running job's spec size, as its labels gave it when the watcher saw it in line; left out or unknown: the size the pool counts it as. */
  spec?(repo: string, name: string): number | undefined;
}

/** The model's answer for every job in `view`'s line beside the pool's, at `now`. */
export function judge(view: PoolView, pcs: readonly PoolPc[], f: JudgeFacts, now: number): PoolWould[] {
  const byName = new Map(view.machines.map((m) => [m.name, m.id]));
  const profile = (repo: string, name: string, os: Os | null) => (os ? profileFor(f.profiles.get(kindOf(repo, name, os)), name) : null);
  // Each PC as fits() asks of it: its own use the whole PC less what its CI runners read (a Windows slot corrected), and the
  // jobs there before this look: a runner the pool starts now is its answer, not one the model gave.
  const places = new Map<number, { pc: PoolPc; place: FitPlace; running: FitRunning[] }>();
  for (const pc of pcs) {
    if (!pc.pc || (pc.vm ?? pc.session)) continue;
    // Its test VMs' jobs count ahead on it, and a VM running one reads as CI's use (guestsOf).
    const on = (id: number): FitRunning[] => (view.machines.find((m) => m.id === id)?.running ?? []).filter((r) => !(r.starting && r.since >= view.at)).map((r) => runningAs({ profile: profile(r.repo, r.name, osOfRunner(r.runner ?? null)), spec: f.spec?.(r.repo, r.name) ?? r.size, booked: r.size }, r.since, now));
    const guests = guestsOf(vmsOf(pc, pcs), on);
    places.set(pc.id, {
      pc,
      place: fitPlaceOf(pc, f.kwin.get(pc.id) ?? 1, now, POOL.pcShare, guests.ci)!,
      running: [...on(pc.id), ...guests.running],
    });
  }
  const out: PoolWould[] = [];
  for (const j of view.line) {
    const s = f.scheme(j.scheme);
    if (!s) continue;
    const n = needsOf(j.labels, s.name, s.rust, s.tools);
    if (n.os === null || n.session || n.only !== undefined) continue;
    const pool = j.starting && j.machine !== null ? (byName.get(j.machine) ?? null) : null;
    // A runner the pool started in an earlier look is that job's last answer, already written: it is one of the jobs there now.
    if (pool !== null && !view.machines.find((m) => m.id === pool)?.running.some((r) => r.starting && r.since >= view.at && r.repo === j.repo && r.name === j.name)) continue;
    // A kind never traced counts at its spec size from its labels, not the size the pool learned (spec section 5).
    const job = { profile: profile(j.repo, j.name, n.os), spec: n.size };
    let best: { id: number; name: string; fit: Fit; room: number } | null = null;
    let near: { id: number; name: string; fit: Fit } | null = null;
    for (const [id, p] of places) {
      if (p.pc.off || lowDisk(p.pc.disk?.free) || !p.pc.schemes.includes(j.scheme) || !p.pc.os.includes(n.os) || !links(p.pc, n)) continue;
      const fit = fits(p.place, p.running, job, { seed: (now ^ j.id) >>> 0 });
      const room = p.place.share * p.place.threads - fit.steady;
      if (fit.ok && (!best || room > best.room)) best = { id, name: p.pc.name, fit, room };
      if (!near || fit.risk < near.fit.risk || (fit.risk === near.fit.risk && fit.steady < near.fit.steady)) near = { id, name: p.pc.name, fit };
    }
    const shown = best ?? near;
    const why = best ? `${best.name}: ${best.fit.why}` : near ? `waits: nearest ${near.name}: ${near.fit.why}` : 'waits: no PC lends it CI now';
    out.push({ repo: j.repo, job_id: j.id, at: now, pool, pool_why: pool === null ? j.why : null, would: best?.id ?? null, steady: shown?.fit.steady ?? null, risk: shown?.fit.risk ?? null, why });
    // A start the model would make counts for the jobs after it.
    if (best) places.get(best.id)!.running.push({ ...job, startedAt: now });
  }
  return out;
}

export interface PoolWatchDeps {
  store: {
    /** Each kind's last `runs` kept traces, newest first. */
    poolTraces(runs: number): TraceRow[];
    /** Each kind's last `runs` finished runs, traced or not, newest first (#2819). Left out: no kind is known to be short. */
    poolEnded?(runs: number): ShortRow[];
    poolWouldSave(rows: PoolWould[]): void;
    runnerLoadSince(since: number): { machine_id: number; at: number; data: string }[];
    /** Where each PC's self-check step is kept (CHECK_KEY); left out, it lasts only as long as the process. */
    getSetting?<T>(key: string): T | null;
    setSetting?(key: string, value: unknown): void;
  };
  /** The PCs whose CI the model places (every PC, not a test-box VM, since #2672): only there does the self-check halve the allowed chance. Left out: none. */
  on?(machine: number): boolean;
  scheme: JudgeFacts['scheme'];
  now(): number;
  log(line: string): void;
}

/** The setting that keeps each PC's self-check step, by machine id. */
export const CHECK_KEY = 'pool_self_check';

/** A PC's self-check as its card shows it: CI's minutes there in the last day, those CI put it over the burst line, and the chance now allowed. */
export interface SelfCheck {
  ran: number;
  over: number;
  step: number;
  /** The allowed share of draws: PROFILE.risk halved `step` times. */
  risk: number;
}

/** What the placers ask of the model's facts (#2543): a kind's profile, a PC's Windows correction, and its allowed chance. */
export interface ModelFacts {
  profile(repo: string, name: string, os: Os | null): Profile | null;
  kwin(machine: number): number;
  risk(machine: number): number;
}

export class PoolWatch {
  private checks = new Map<number, SelfCheck>();
  private d: PoolWatchDeps;
  private profiles: { at: number; map: Map<string, Profile> } | null = null;
  private kwin: { at: number; map: Map<number, number> } | null = null;
  /** Each job's last pair of answers written (`pool would`), so a row is written only when one moves. */
  private last = new Map<string, string>();
  /** Each kind's spec size from its labels, as last seen in line, for its runs once they leave it (one entry a kind). */
  private specs = new Map<string, number>();
  private said = '';

  constructor(d: PoolWatchDeps) {
    this.d = d;
  }

  /** One look, after the pool's: never throws (a watcher's trouble is one log line, said once). */
  tick(view: PoolView, pcs: readonly PoolPc[]): PoolWould[] {
    try {
      return this.look(view, pcs);
    } catch (err) {
      const line = `[pool watch] ${err instanceof Error ? err.message : String(err)}`;
      if (line !== this.said) this.d.log(line);
      this.said = line;
      return [];
    }
  }

  /** The corrections, self-checks and profiles, read again when due. */
  private fresh(now: number): { kwin: Map<number, number>; profiles: Map<string, Profile> } {
    if (!this.kwin || now - this.kwin.at >= PWATCH.kwinEveryMs) {
      const map = new Map<number, number>();
      const kept = { ...this.d.store.getSetting?.<Record<string, CheckStep>>(CHECK_KEY) };
      let moved = false;
      this.checks = new Map();
      for (const [m, rs] of kwinReadings(this.d.store.runnerLoadSince(now - PWATCH.kwinBackMs))) {
        const k = windowsFactor(rs);
        map.set(m, k);
        // shortcut: a PC with no Windows agent has no reading here, so no self-check; read its Linux samples' whole-PC CPU when one lends CI under the model.
        const day = ciOver(rs, k);
        const was = kept[m];
        // The self-check judges the model's placing: a PC it doesn't place on keeps no step.
        const next = this.d.on?.(m) ? checkStep(was, day, now) : undefined;
        if (next !== was) {
          moved = true;
          if (next) kept[m] = next;
          else delete kept[m];
        }
        this.checks.set(m, { ...day, step: next?.step ?? 0, risk: riskAt(next?.step ?? 0) });
      }
      if (moved) this.d.store.setSetting?.(CHECK_KEY, kept);
      this.kwin = { at: now, map };
      this.profiles = null;
    }
    if (!this.profiles || now - this.profiles.at >= PWATCH.profilesEveryMs) this.profiles = { at: now, map: profilesOf(this.d.store.poolTraces(PROFILE.runs), this.kwin.map, this.d.store.poolEnded?.(SHORT.runs)) };
    return { kwin: this.kwin.map, profiles: this.profiles.map };
  }

  /** The model's facts for the placers, as fresh as the watcher's own. */
  model(): ModelFacts {
    const { kwin, profiles } = this.fresh(this.d.now());
    return {
      profile: (repo, name, os) => (os ? profileFor(profiles.get(kindOf(repo, name, os)), name) : null),
      kwin: (m) => kwin.get(m) ?? 1,
      risk: (m) => this.checks.get(m)?.risk ?? PROFILE.risk,
    };
  }

  /** A PC's self-check for its card; null: no reading of it in the last day. */
  check(machine: number): SelfCheck | null {
    return this.checks.get(machine) ?? null;
  }

  private look(view: PoolView, pcs: readonly PoolPc[]): PoolWould[] {
    const now = this.d.now();
    const { kwin, profiles } = this.fresh(now);
    for (const j of view.line) {
      const s = this.d.scheme(j.scheme);
      if (s) this.specs.set(`${j.repo.toLowerCase()}\0${j.name}`, needsOf(j.labels, s.name, s.rust, s.tools).size);
    }
    const spec = (repo: string, name: string) => this.specs.get(`${repo.toLowerCase()}\0${name}`);
    const rows = judge(view, pcs, { scheme: this.d.scheme, profiles, kwin, spec }, now);
    const next = new Map<string, string>();
    const write: PoolWould[] = [];
    for (const r of rows) {
      const key = `${r.repo}#${r.job_id}`;
      const pair = `${r.pool} ${r.would}`;
      next.set(key, pair);
      if (this.last.get(key) !== pair) write.push(r);
    }
    // Saved first: a write that throws leaves the last pairs as they were, so the next look writes these rows again.
    if (write.length) this.d.store.poolWouldSave(write);
    this.last = next;
    return write;
  }
}
