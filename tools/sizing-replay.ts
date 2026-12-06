#!/usr/bin/env node
// Sizing replay (#2542, from #2537's specs/ci-sizing-from-profiles/replay.ts): the pool's real jobs (pool_jobs) and its
// agents' real samples (runner_load) run again through (a) today's rules, src/runner-pool.ts place() fed as RunnerPool.pass
// feeds it, and (b) the profile model, src/job-profile.ts fits(). Prints, old rules against new: wait times, each PC's CPU
// while a job waits (mean and p50), and the minutes CI put each PC over 90% and at 100%. Read-only.
//   - Each job arrives when the pool first saw it and runs as long as it really ran, using its own trace from its slot's
//     samples, else another run of its kind's (Windows before Nov 30 read about 0: spec section 4).
//   - Each PC's own use is its sampled CPU less the plain jobs really on it. Desktop and perf jobs stay where they ran.
//   - It overstates today's rules (no cancelled runs, plain jobs never on a VM, 15 s steps): read columns against each other.
//   - --whole-pc (#2671): no simulation. For each job the model really started, fits() is fed what the live path fed it from
//     the books (the whole PC's most of its last minute, its slots' readings, its Windows correction and the profiles as they
//     stood, through src/pool-fit.ts and src/pool-watch.ts), and its steady level is set against the PC's mean over the 8
//     minutes after. A model that over-counts shows it here; the simulation can't, as it replays each job's own trace.
// Usage: node tools/sizing-replay.ts <coordinator.db copy> [--eps 0.05] [--kwin 1.4] [--nov30] [--json] [--whole-pc]
import { DatabaseSync } from 'node:sqlite';
import { type FitRunning, fits, PROFILE, type Profile, profileOf, type TraceSample, traceOf, windowsFactor } from '../src/job-profile.ts';
import { fitPlaceOf, osOfRunner } from '../src/pool-fit.ts';
import { kindOf as watchKind, kwinReadings, PWATCH, profilesOf, type TraceRow } from '../src/pool-watch.ts';
import { type Os, percentile, place, POOL, type PoolJob, type PoolMachine, poolRoom, type RunnerCpu } from '../src/runner-pool.ts';
import { learnedSize } from '../src/sched-watch.ts';

const USAGE = 'usage: node tools/sizing-replay.ts <coordinator.db copy> [--eps 0.05] [--kwin 1.4] [--nov30] [--json] [--whole-pc]';
const quit = (why: string): never => {
  console.error(`sizing-replay: ${why}\n${USAGE}`);
  process.exit(2);
};
const [file, ...rest] = process.argv.slice(2);
if (!file) quit('no database copy named');
/** A number option: its value, `d` left out; a value that isn't a number above 0 is refused. */
const opt = (n: string, d: number) => {
  const i = rest.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = Number(rest[i + 1]);
  return Number.isFinite(v) && v > 0 ? v : quit(`--${n} takes a number above 0, not ${rest[i + 1] ?? 'nothing'}`);
};

/** The two PCs the pool lends CI on, as #2537's replay modelled them. */
const PCS: Record<number, { name: string; threads: number }> = { 7: { name: 'cara-desktop', threads: 32 }, 2: { name: 'caras-laptop', threads: 16 } };
const MACH = [7, 2];
const TICK = 15_000;
const STEP = PROFILE.stepMs;
const K_WIN = opt('kwin', 1.4); // #2521: a Windows slot's job object catches about two thirds of a build's CPU.

// ---- The books.
type Kind = Os | 'session';
interface BookJob {
  repo: string;
  job_id: number;
  run_id: number;
  project_id: number | null;
  name: string;
  labels: string[];
  ship: number;
  first_seen: number;
  runner: string | null;
  ran_on: number | null;
  started_at: number | null;
  ended_at: number | null;
  cores: number | null;
  scheme: string | null;
  trace: string | null;
}
interface Reading {
  at: number;
  /** The whole PC's threads in use (its host counters with Hyper-V). */
  used: number;
  /** Each slot folder (lowercase, forward slashes): its threads and memory in bytes. */
  slots: Map<string, { threads: number; mem: number | null }>;
}
interface RawSample {
  os?: string;
  cores?: number;
  cpu?: number;
  hv?: { total?: number } | null;
  runners?: { dir?: string; cpu?: number; mem?: number | null }[];
}

function load(path: string) {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.prepare('SELECT 1 FROM pool_jobs LIMIT 1').get();
  } catch (err) {
    return quit(`can't read the pool's books in ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const jobs = (db.prepare('SELECT j.*, p.name scheme FROM pool_jobs j LEFT JOIN projects p ON p.id = j.project_id ORDER BY first_seen').all() as (Omit<BookJob, 'labels'> & { labels: string })[]).map((j) => ({
    ...j,
    labels: (JSON.parse(j.labels) as string[]).map((l) => l.toLowerCase()),
  }));
  const pc = new Map<number, Reading[]>();
  const wsl = new Map<number, Reading[]>();
  // --whole-pc reads each PC's Windows correction as the watcher does, from the rows themselves.
  const rows: { machine_id: number; at: number; data: string }[] = [];
  const wholePc = rest.includes('--whole-pc');
  const would = wholePc ? (db.prepare("SELECT repo, job_id, at, steady, why FROM pool_would WHERE why LIKE '%: fits: steady %' ORDER BY at").all() as { repo: string; job_id: number; at: number; steady: number; why: string }[]) : [];
  for (const r of db.prepare('SELECT machine_id m, at, data FROM runner_load ORDER BY at').iterate() as Iterable<{ m: number; at: number; data: string }>) {
    if (wholePc && MACH.includes(r.m) && r.at >= PROFILE.winFrom) rows.push({ machine_id: r.m, at: r.at, data: r.data });
    const s = JSON.parse(r.data) as RawSample;
    const cores = s.cores || 1;
    const slots = new Map<string, { threads: number; mem: number | null }>();
    for (const x of s.runners ?? []) slots.set(String(x.dir).replaceAll('\\', '/').toLowerCase(), { threads: ((x.cpu ?? 0) / 100) * cores, mem: x.mem ?? null });
    const to = s.os === 'linux' ? wsl : pc;
    (to.get(r.m) ?? to.set(r.m, []).get(r.m)!).push({ at: r.at, used: (Math.max(s.cpu ?? 0, s.hv?.total ?? 0) / 100) * cores, slots });
  }
  db.close();
  return { jobs, pc, wsl, rows, would };
}
const data = load(file);
if (rest.includes('--whole-pc')) {
  wholePc();
  process.exit(0);
}

/** --whole-pc: each start the model made, its steady level as fits() would give it now from the live path's inputs, against the 8 minutes after. */
function wholePc() {
  const avg = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
  const slotSum = (r: Reading) => [...r.slots.values()].reduce((a, s) => a + s.threads, 0);
  const near = (rows: readonly Reading[], t: number) => {
    const i = lower(rows, t + 1) - 1;
    return i >= 0 && t - rows[i].at <= PWATCH.pairMs ? rows[i] : null;
  };
  // The watcher's corrections and profiles, read again when due (PWATCH): cached by its period.
  const kwins = new Map<number, Map<number, number>>();
  const kwinAt = (t: number) => {
    const at = Math.floor(t / PWATCH.kwinEveryMs);
    if (!kwins.has(at)) {
      const back = data.rows.slice(lower(data.rows, t - PWATCH.kwinBackMs), lower(data.rows, t + 1));
      kwins.set(at, new Map([...kwinReadings(back)].map(([m, rs]) => [m, windowsFactor(rs)])));
    }
    return kwins.get(at)!;
  };
  const traced = data.jobs.filter((j) => j.trace && j.ended_at !== null).sort((a, b) => b.ended_at! - a.ended_at!);
  const profs = new Map<number, Map<string, Profile>>();
  const profilesAt = (t: number) => {
    const at = Math.floor(t / PWATCH.profilesEveryMs);
    if (!profs.has(at)) {
      // As poolTraces reads them: each kind's last PROFILE.runs on each PC, ended by then.
      const seen = new Map<string, number>();
      const rows: TraceRow[] = [];
      for (const j of traced) {
        if (j.ended_at! >= t) continue;
        const k = `${j.repo}\0${j.name}\0${osOfRunner(j.runner)}\0${j.ran_on}`;
        if ((seen.get(k) ?? 0) >= PROFILE.runs) continue;
        seen.set(k, (seen.get(k) ?? 0) + 1);
        rows.push({ repo: j.repo, name: j.name, runner: j.runner, ran_on: j.ran_on, trace: j.trace, ended_at: j.ended_at });
      }
      profs.set(at, profilesOf(rows, kwinAt(t)));
    }
    return profs.get(at)!;
  };
  const byKey = new Map(data.jobs.map((j) => [`${j.repo}#${j.job_id}`, j]));
  const lastFit = new Map<string, (typeof data.would)[number]>();
  for (const w of data.would) {
    const j = byKey.get(`${w.repo}#${w.job_id}`);
    if (j?.started_at && w.at <= j.started_at && j.started_at - w.at <= 120_000 && j.ran_on !== null && w.why.startsWith(`${PCS[j.ran_on]?.name}: fits:`)) lastFit.set(`${w.repo}#${w.job_id}`, w);
  }
  const out: Record<string, number[][]> = {};
  for (const [key, w] of lastFit) {
    const j = byKey.get(key)!;
    const m = j.ran_on!;
    const t = w.at;
    const rows = data.pc.get(m) ?? [];
    const now = near(rows, t);
    const after = rows.slice(lower(rows, j.started_at! + 1), lower(rows, j.started_at! + 8 * 60_000 + 1));
    if (!now || after.length < 8) continue;
    const k = kwinAt(t).get(m) ?? 1;
    const profiles = profilesAt(t);
    const lin = near(data.wsl.get(m) ?? [], t);
    // As the pool sees the PC (src/ci-load.ts pcThreads and runnerThreads): the most of its last minute, its slots now.
    const cpu: RunnerCpu[] = [{ os: 'windows', repo: '', name: 'w', dir: 'w', threads: slotSum(now), at: now.at }, ...(lin ? [{ os: 'linux' as const, repo: '', name: 'l', dir: 'l', threads: slotSum(lin), at: lin.at }] : [])];
    const used = Math.max(...rows.slice(lower(rows, t - 60_000), lower(rows, t + 1)).map((r) => r.used));
    // shortcut: a test VM's jobs (guestsOf) aren't counted; they were few on cara-desktop. Count them if VM jobs grow.
    const placeAt = fitPlaceOf({ id: m, pc: { threads: PCS[m].threads, used }, cpu, limit: PCS[m].threads }, k, t, POOL.pcShare)!;
    // A kind never traced counts at its labels' size, as the rest of this replay sizes it (templates below).
    const specOf = (x: BookJob) => {
      const heavy = x.labels.find((l) => l.startsWith('citadel-heavy-'));
      return heavy ? (heavy.endsWith('suite') ? 6 : 8) : 4;
    };
    const as = (x: BookJob) => ({ profile: profiles.get(watchKind(x.repo, x.name, osOfRunner(x.runner) ?? 'linux')) ?? null, spec: specOf(x) });
    // Running as the decision saw it: started by then, or placed in the same look ahead of this job (the watcher counts the
    // starts it would make for the jobs after them), and not yet ended.
    const seen = (x: BookJob) => x.started_at! <= t || (x.started_at! <= j.started_at! && lastFit.get(`${x.repo}#${x.job_id}`)?.at === t);
    const running: FitRunning[] = data.jobs.filter((x) => x !== j && x.ran_on === m && x.started_at !== null && seen(x) && (x.ended_at ?? Infinity) > t).map((x) => ({ ...as(x), startedAt: x.started_at! }));
    const f = fits(placeAt, running, as(j), { seed: (t ^ j.job_id) >>> 0 });
    const pct = (x: number) => (100 * x) / PCS[m].threads;
    (out[PCS[m].name] ??= []).push([pct(w.steady), pct(f.steady), pct(avg(after.map((r) => r.used)))]);
  }
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const rowsOut = Object.entries(out).map(([pc, xs]) => {
    const err = xs.map((x) => x[1] - x[2]);
    return { pc, starts: xs.length, 'logged %': r1(avg(xs.map((x) => x[0]))), 'fits() now %': r1(avg(xs.map((x) => x[1]))), '8 min after %': r1(avg(xs.map((x) => x[2]))), 'over-count pts': r1(avg(err)), 'under by 10+ pts %': r1((100 * err.filter((e) => e < -10).length) / err.length) };
  });
  if (rest.includes('--json')) console.log(JSON.stringify(rowsOut, null, 1));
  else {
    console.log("Each start the model made: its logged steady level, fits()'s now from the live path's inputs, and the PC's mean over the 8 minutes after (% of its threads).");
    for (const r of rowsOut)
      console.log(
        Object.entries(r)
          .map(([k, v]) => `${k} ${v}`)
          .join(' | '),
      );
  }
}

/** Index of the first reading at or after `t`. */
function lower(rows: readonly { at: number }[], t: number): number {
  let a = 0;
  let b = rows.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (rows[mid].at < t) a = mid + 1;
    else b = mid;
  }
  return a;
}
const osOf = (j: BookJob): Kind => (j.labels.some((l) => /-desktop$|-perf$/.test(l)) ? 'session' : j.labels.some((l) => /-ci-linux/.test(l)) ? 'linux' : 'windows');
const kindOf = (j: BookJob) => `${j.scheme}/${j.name} ${osOf(j)}`;
const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const r1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

/** A job's own samples from its slot's readings between its start and end. */
function samplesOf(j: BookJob): TraceSample[] {
  const m = /^pool-m(\d+)-([wl])(\d+)-/i.exec(j.runner ?? '');
  if (!m || j.started_at === null || j.ended_at === null) return [];
  const tail = `/${j.repo.toLowerCase().split('/').at(-1)}/slot-${m[3]}`;
  const rows = (m[2].toLowerCase() === 'l' ? data.wsl : data.pc).get(Number(m[1])) ?? [];
  const out: TraceSample[] = [];
  for (let i = lower(rows, j.started_at); i < rows.length && rows[i].at <= j.ended_at + 20_000; i++) for (const [dir, v] of rows[i].slots) if (dir.endsWith(tail)) out.push({ at: rows[i].at, threads: v.threads, mem: v.mem });
  return out;
}

// ---- The jobs, each with a use trace (threads per 30 s step, Windows corrected).
type Tr = number[];
interface Job {
  key: string;
  kind: string;
  os: Os;
  scheme: number;
  repo: string;
  name: string;
  id: number;
  run: number;
  ship: boolean;
  labels: string[];
  spec: number;
  seen: number;
  runMs: number;
  tr: Tr;
  own: boolean;
  realStart: number;
  realOn: number | null;
}
const ownTrace = (j: BookJob): Tr | null => {
  const os = osOf(j);
  if (os === 'windows' && j.started_at! < PROFILE.winFrom) return null;
  const t = traceOf(j.started_at!, j.ended_at!, samplesOf(j));
  return t && t.map((s) => s[0] * (os === 'windows' ? K_WIN : 1));
};
const raw = data.jobs.filter((j) => osOf(j) !== 'session' && j.started_at !== null && j.ended_at !== null && !j.labels.some((l) => l.startsWith('proof-pc-')) && j.project_id !== null);
const templates = new Map<string, Tr[]>();
const traces = new Map<BookJob, Tr | null>();
for (const j of raw) {
  const t = ownTrace(j);
  traces.set(j, t);
  if (t) (templates.get(kindOf(j)) ?? templates.set(kindOf(j), []).get(kindOf(j))!).push(t);
}
const fit = (t: Tr, n: number): Tr => Array.from({ length: n }, (_, i) => t[i] ?? 0.2);
const jobs: Job[] = raw.map((j) => {
  const os = osOf(j) as Os;
  const n = Math.max(1, Math.ceil((j.ended_at! - j.started_at!) / STEP));
  const own = traces.get(j) ?? null;
  const tpl = templates.get(kindOf(j));
  const tr = own ?? (tpl ? fit(tpl[j.job_id % tpl.length], n) : Array<number>(n).fill(Math.max(0.5, j.cores ?? 1)));
  const heavy = j.labels.find((l) => l.startsWith('citadel-heavy-'));
  return {
    key: `${j.repo}#${j.job_id}`,
    kind: kindOf(j),
    os,
    scheme: j.project_id!,
    repo: j.repo,
    name: j.name,
    id: j.job_id,
    run: j.run_id,
    ship: !!j.ship,
    labels: j.labels.filter((l) => l !== 'self-hosted'),
    spec: heavy ? (heavy.endsWith('suite') ? 6 : 8) : 4,
    seen: j.first_seen,
    runMs: j.ended_at! - j.started_at!,
    tr,
    own: !!own,
    realStart: j.started_at!,
    realOn: j.ran_on,
  };
});
if (!jobs.length) {
  console.error('sizing-replay: no ended plain pool jobs in these books');
  process.exit(1);
}
const byKey = new Map(jobs.map((j) => [j.key, j]));
const useAt = (j: Job, start: number, t: number) => j.tr[Math.min(j.tr.length - 1, Math.max(0, Math.floor((t - start) / STEP)))] ?? 0;

// ---- Each PC's own use: the whole PC as sampled, less the plain jobs really there.
const from = Math.min(...jobs.map((j) => j.seen));
const to = Math.max(...data.jobs.map((j) => j.ended_at ?? 0));
const ticks = Math.ceil((to - from) / TICK);
const own: Record<number, Float32Array> = {};
const online: Record<number, Uint8Array> = {};
const realPc: Record<number, Float32Array> = {};
for (const m of MACH) {
  own[m] = new Float32Array(ticks);
  online[m] = new Uint8Array(ticks);
  realPc[m] = new Float32Array(ticks);
  const rows = data.pc.get(m) ?? [];
  const byStart = jobs.filter((j) => j.realOn === m).sort((a, b) => a.realStart - b.realStart);
  let lo = 0;
  for (let i = 0; i < ticks; i++) {
    const t = from + i * TICK;
    const r = rows[lower(rows, t - 45_000)];
    if (!r || r.at > t + 45_000) continue;
    online[m][i] = 1;
    while (lo < byStart.length && byStart[lo].realStart + byStart[lo].runMs < t - 3_600_000) lo++;
    let ci = 0;
    for (let q = lo; q < byStart.length && byStart[q].realStart <= t; q++) if (t < byStart[q].realStart + byStart[q].runMs) ci += useAt(byStart[q], byStart[q].realStart, t);
    realPc[m][i] = r.used;
    own[m][i] = Math.max(0, r.used - ci);
  }
}

// ---- Both rule sets start knowing every kind's newest runs.
const seeds = new Map([...templates].map(([k, ts]) => [k, ts.slice(-PROFILE.runs)]));

interface Running {
  job: Job;
  m: number;
  start: number;
  size: number;
}
interface Out {
  starts: Map<string, { at: number; m: number }>;
  load: Record<number, Float32Array>;
  ci: Record<number, Float32Array>;
  waiting: Uint16Array;
}

function simulate(model: 'old' | 'new', o: { eps?: number; topk?: boolean } = {}): Out {
  const prof = new Map([...seeds].map(([k, v]) => [k, [...v]]));
  const profiles = new Map<string, Profile | null>();
  const profileOfKind = (k: string) => {
    if (!profiles.has(k)) profiles.set(k, profileOf((prof.get(k) ?? []).map((t) => t.map((x): [number, null] => [x, null]))));
    return profiles.get(k) ?? null;
  };
  // Old rules: each kind's runs' p90 figures as the agent reads them (a Windows slot's two thirds), newest first.
  const figs = new Map<string, number[]>();
  for (const [k, ts] of seeds) figs.set(k, ts.map((t) => percentile(t, POOL.measure.pct)! / (k.endsWith('windows') ? K_WIN : 1)).reverse());
  const out: Out = { starts: new Map(), load: {}, ci: {}, waiting: new Uint16Array(ticks) };
  for (const m of MACH) {
    out.load[m] = new Float32Array(ticks);
    out.ci[m] = new Float32Array(ticks);
  }
  const running: Running[] = [];
  const lastStart = new Map<number, number>();
  const warm = new Map<number, number>();
  const pending = [...jobs].sort((a, b) => a.seen - b.seen);
  let next = 0;
  const waiting: Job[] = [];
  const recent: Record<number, number[]> = Object.fromEntries(MACH.map((m) => [m, []]));
  let draws = 0;

  for (let i = 0; i < ticks; i++) {
    const now = from + i * TICK;
    while (next < pending.length && pending[next].seen <= now) waiting.push(pending[next++]);
    for (let r = running.length - 1; r >= 0; r--)
      if (now >= running[r].start + running[r].job.runMs) {
        const d = running.splice(r, 1)[0];
        const k = d.job.kind;
        prof.set(k, [...(prof.get(k) ?? []), d.job.tr].slice(-PROFILE.runs));
        profiles.delete(k);
        if (d.job.tr.length >= POOL.measure.samples) figs.set(k, [percentile(d.job.tr, POOL.measure.pct)! / (d.job.os === 'windows' ? K_WIN : 1), ...(figs.get(k) ?? [])].slice(0, POOL.measure.runs));
      }
    const loadNow: Record<number, number> = {};
    const ciNow: Record<number, number> = {};
    for (const m of MACH) {
      ciNow[m] = running.filter((r) => r.m === m).reduce((a, r) => a + useAt(r.job, r.start, now), 0);
      loadNow[m] = Math.min(PCS[m].threads, own[m][i] + ciNow[m]);
      out.load[m][i] = own[m][i] + ciNow[m];
      out.ci[m][i] = ciNow[m];
      recent[m].push(loadNow[m]);
      if (recent[m].length > POOL.pcWindowMs / TICK + 1) recent[m].shift();
    }
    if (!waiting.length) continue;
    const on = MACH.filter((m) => online[m][i]);
    const pcMax = (m: number) => Math.max(...recent[m]);
    const started: { job: Job; m: number; size: number }[] = [];

    if (model === 'old') {
      // The old rules as they were (rules 2, 3 and 5, deleted from the pool by #2672): a Windows kind never under its spec, none over the PC's 32.
      const sized = waiting.map((j) => ({ j, size: Math.min(Math.max(j.os === 'windows' ? j.spec : 1, learnedSize(j.spec, figs.get(j.kind) ?? [])), Math.max(j.spec, 32)) }));
      // #2522: a runner may be handed any waiting job of its repo whose labels its own cover, so it waits for the biggest's room.
      const handed = sized.map(({ j, size }) => {
        const mine = new Set(j.labels);
        const big = Math.max(size, ...sized.filter((k) => k.j.repo === j.repo && k.j.labels.every((l) => mine.has(l))).map((k) => k.size));
        return { j, size: o.topk ? size : big };
      });
      const machines: PoolMachine[] = MACH.map((m) => {
        const mine = running.filter((r) => r.m === m);
        const booked = mine.reduce((a, r) => a + r.size, 0);
        const unseen = mine.filter((r) => now - r.start < POOL.unseenMs).reduce((a, r) => a + r.size, 0);
        // What the agents read: a Windows slot's two thirds, a job under 90 s old not yet at all.
        const measured = Math.round(mine.filter((r) => now - r.start >= POOL.unseenMs).reduce((a, r) => a + useAt(r.job, r.start, now) / (r.job.os === 'windows' ? K_WIN : 1), 0)) + unseen;
        const used = Math.max(booked, measured);
        const limit = PCS[m].threads;
        const pc = { used: Math.round(pcMax(m)) + unseen, most: Math.floor(limit * POOL.pcShare) };
        const free = Math.max(0, Math.min(limit - used, pc.most - pc.used));
        return { id: m, name: PCS[m].name, priority: null, os: ['windows', 'linux'], session: false, schemes: [...new Set(jobs.map((j) => j.scheme))], limit, free, off: on.includes(m) ? null : 'is offline', ...poolRoom(limit, { used, pc }) };
      });
      const pj: PoolJob[] = handed.map(({ j, size }) => ({ repo: j.repo, id: j.id, run: j.run, name: j.name, scheme: j.scheme, ship: j.ship, first: false, since: j.seen, needs: { os: j.os, session: false, size } }));
      for (const p of place({ jobs: pj, machines, now, lastStart, warm })) if (p.machine !== null) started.push({ job: byKey.get(`${p.job.repo}#${p.job.id}`)!, m: p.machine, size: p.job.needs.size });
    } else {
      // The profile model. Order: ships first, then oldest. Same-label jobs of a repo: the biggest first (spec section 6).
      const order = [...waiting].sort((a, b) => Number(b.ship) - Number(a.ship) || a.seen - b.seen);
      const typ = (j: Job) => profileOfKind(j.kind)?.steady ?? j.spec;
      const peakOf = (j: Job) => profileOfKind(j.kind)?.peak ?? j.spec;
      const added: Record<number, FitRunning[]> = Object.fromEntries(MACH.map((m) => [m, []]));
      const held = new Set<number>();
      const group = (j: Job) => `${j.repo} ${[...j.labels].sort().join(',')}`;
      const done = new Set<Job>();
      const shut = new Set<string>();
      for (const first of order) {
        const g = group(first);
        if (shut.has(g)) continue;
        const j = order.filter((x) => !done.has(x) && group(x) === g).sort((a, b) => peakOf(b) - peakOf(a))[0];
        if (!j) continue;
        done.add(j);
        let best: { m: number; room: number } | null = null;
        for (const m of on) {
          if (held.has(m)) continue;
          const threads = PCS[m].threads;
          const here = running.filter((r) => r.m === m);
          const mine: FitRunning[] = [...here.map((r) => ({ profile: profileOfKind(r.job.kind), spec: r.job.spec, startedAt: r.start })), ...added[m]];
          // Own use: the PC's measure less what its running jobs are seen using (a job under 30 s isn't in a reading yet).
          const ci = here.filter((r) => now - r.start >= STEP).reduce((a, r) => a + useAt(r.job, r.start, now), 0);
          const f = fits({ threads, share: POOL.pcShare, used: pcMax(m), ci, now }, mine, { profile: profileOfKind(j.kind), spec: j.spec }, { seed: ++draws, risk: o.eps ?? PROFILE.risk });
          const room = POOL.pcShare * threads - f.steady;
          if (f.ok && (!best || room > best.room)) best = { m, room };
        }
        if (best) {
          added[best.m].push({ profile: profileOfKind(j.kind), spec: j.spec, startedAt: now });
          started.push({ job: j, m: best.m, size: 0 });
        } else shut.add(g);
        if (!best && now - j.seen >= POOL.bigHoldMs) {
          // No starving: a job that has waited holds the PC with the most room, so later jobs stop filling it.
          const m = on.filter((x) => !held.has(x) && Math.max(0, pcMax(x) - ciNow[x]) + Math.min(typ(j), 0.5 * PCS[x].threads) <= POOL.pcShare * PCS[x].threads).sort((a, b) => PCS[b].threads - loadNow[b] - (PCS[a].threads - loadNow[a]))[0];
          if (m !== undefined) held.add(m);
        }
      }
    }
    for (const s of started) {
      running.push({ job: s.job, m: s.m, start: now, size: s.size });
      out.starts.set(s.job.key, { at: now, m: s.m });
      lastStart.set(s.job.scheme, now);
      warm.set(s.job.scheme, s.m);
      waiting.splice(waiting.indexOf(s.job), 1);
    }
    out.waiting[i] = waiting.length;
  }
  return out;
}

// ---- Scoring.
const pct = (xs: readonly number[], p: number) => percentile(xs, p);
function score(o: Out, label: string, since = 0) {
  const waits = jobs.filter((j) => j.seen >= since && o.starts.has(j.key)).map((j) => (o.starts.get(j.key)!.at - j.seen) / 60_000);
  const never = jobs.filter((j) => j.seen >= since).length - waits.length;
  const row: Record<string, string | number | null> = { rules: label, jobs: waits.length + never, 'never started': never, 'wait min mean': r1(mean(waits)), p50: r1(pct(waits, 0.5)), p90: r1(pct(waits, 0.9)), max: r1(waits.length ? Math.max(...waits) : null), 'wait hours': r1(waits.reduce((a, b) => a + b, 0) / 60) };
  for (const m of MACH) {
    const th = PCS[m].threads;
    const w: number[] = [];
    let over90 = 0;
    let full = 0;
    for (let i = 0; i < ticks; i++) {
      if (!online[m][i] || from + i * TICK < since) continue;
      if (o.waiting[i] > 0) w.push((100 * Math.min(th, o.load[m][i])) / th);
      if (o.ci[m][i] >= 1) {
        const mine = o.load[m][i] - o.ci[m][i];
        // Minutes CI put it over the line: over with CI, and its own use alone would not have been.
        if (o.load[m][i] > 0.9 * th && mine <= 0.9 * th) over90 += TICK / 60_000;
        // At 100%: 98% or more, as #2537's replay counted it (a PC's reading rarely shows a full 100).
        if (o.load[m][i] >= 0.98 * th && mine < 0.9 * th) full += TICK / 60_000;
      }
    }
    const n = PCS[m].name;
    row[`${n} CPU% while a job waits: mean`] = r1(mean(w));
    row[`${n} p50`] = r1(pct(w, 0.5));
    row[`${n} min with a job waiting`] = Math.round((w.length * TICK) / 60_000);
    row[`${n} min CI put it over 90%`] = Math.round(over90);
    row[`${n} min CI put it at 100%`] = Math.round(full);
  }
  return row;
}
// What really happened, scored the same way: real starts, the PCs as sampled.
const realOut: Out = { starts: new Map(jobs.map((j) => [j.key, { at: j.realStart, m: j.realOn ?? 0 }])), load: {}, ci: {}, waiting: new Uint16Array(ticks) };
for (const m of MACH) {
  realOut.load[m] = realPc[m];
  realOut.ci[m] = new Float32Array(ticks);
  for (let i = 0; i < ticks; i++) realOut.ci[m][i] = realPc[m][i] - own[m][i];
}
for (const j of jobs) for (let i = Math.max(0, Math.ceil((j.seen - from) / TICK)); i < ticks && from + i * TICK < j.realStart; i++) realOut.waiting[i]++;

const eps = opt('eps', PROFILE.risk);
const runs: [string, Out][] = [
  ['what really happened', realOut],
  ["today's rules", simulate('old')],
  ["today's rules, same-label biggest first", simulate('old', { topk: true })],
  [`profiles, risk ${eps}, burst line ${PROFILE.hard * 100}%`, simulate('new', { eps })],
  ['profiles, steady line only', simulate('new', { eps: 1 })],
];
const rows = runs.map(([l, o]) => score(o, l, rest.includes('--nov30') ? PROFILE.winFrom : 0));
if (rest.includes('--json')) console.log(JSON.stringify({ from, to, jobs: jobs.length, ownTraces: jobs.filter((j) => j.own).length, kwin: K_WIN, rows }, null, 1));
else {
  const pst = (t: number) => new Date(t).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' });
  console.log(`${jobs.length} jobs (${jobs.filter((j) => j.own).length} with their own trace), ${pst(from)} to ${pst(to)} Pacific; Windows correction ${K_WIN}`);
  for (const k of Object.keys(rows[0])) console.log(`${k.padEnd(40)} | ${rows.map((r) => String(r[k]).padStart(28).slice(0, 28)).join(' | ')}`);
}
