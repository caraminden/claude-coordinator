import type { KindRow, PoolLook, PoolRow, PoolTries } from '../src/db/runner-pool.ts';
import type { PoolSight, SeenJob } from '../src/ci-ships.ts';
import { poolName, slotPrefix } from '../src/runner-slots.ts';
import { RunnerPool, type PoolDeps, type PoolJob, type PoolMachine, type PoolPc } from '../src/runner-pool.ts';
import { PROFILE, SHORT } from '../src/job-profile.ts';
import { osOfRunner, profileFor } from '../src/pool-fit.ts';
import { kindOf, type ModelFacts, profilesOf, type ShortRow, type TraceRow } from '../src/pool-watch.ts';

// What the pool's tests share: job and machine builders, the scheme ids, a fake GitHub, an in-memory pool_jobs and a
// pool world. One home, so a pool test file doesn't carry its own copy (the #2394 code-health run's split of
// runner-pool.test.ts).
export const NOW = Date.UTC(2026, 10, 28, 6, 0);
export const MIN = 60_000;
export const CITADEL = 2;
export const PEEK = 5;
export const MANDATE = 7;
export const TOC = 9;

let nextId = 100;
/** A pool job: `defaults` is a file's own base (what its tests mean by "a job"), `o` what one test says. */
export function makeJob(defaults: Partial<PoolJob>, o: Partial<PoolJob> = {}): PoolJob {
  const id = o.id ?? defaults.id ?? nextId++;
  const scheme = o.scheme ?? defaults.scheme;
  return { repo: `r/${scheme}`, run: id, name: `job ${id}`, ship: false, first: false, since: NOW, needs: { os: 'linux', session: false, size: 4 }, ...defaults, ...o, id } as PoolJob;
}
/** A machine as the placing rule sees it, with the same two layers as `makeJob`. */
export function makePc(defaults: Partial<PoolMachine>, o: Partial<PoolMachine> = {}): PoolMachine {
  const id = o.id ?? defaults.id;
  return { name: `pc${id}`, priority: null, os: ['windows', 'linux'], session: true, schemes: [CITADEL, PEEK, MANDATE], limit: 16, free: 16, off: null, ...defaults, ...o, id } as PoolMachine;
}
export const job = (o: Partial<PoolJob> & { scheme: number }): PoolJob => makeJob({}, o);
export const pc = (o: Partial<PoolMachine> & { id: number }): PoolMachine => makePc({}, o);

/** cara-desktop as the pool's books see it: Windows, Peek's, 8 threads, the host DESK; `o` changes what a test needs. */
export function deskPc(o: Partial<PoolPc> = {}): PoolPc {
  return { id: 7, name: 'cara-desktop', priority: null, os: ['windows'], session: true, schemes: [PEEK], limit: 8, off: null, hosts: ['DESK'], ...o };
}

/**
 * A fake GitHub that answers a number as that status, 304 to a path asked again with the ETag it gave, and counts the calls GitHub would count. A
 * repo's pending runs list, and its plain list of runs (#2629), are empty unless a test gives one.
 */
export function github(pages: Record<string, unknown>) {
  const counted: string[] = [];
  const asked: string[] = [];
  const get = async (path: string, etag: string | null) => {
    asked.push(path);
    const body = pages[path] ?? (/^repos\/[^/]+\/[^/]+\/actions\/runs\?(status=pending&)?per_page=(20|50)$/.test(path) ? { workflow_runs: [] } : undefined);
    if (body === undefined) return { status: 404, etag: null, body: { message: 'Not Found' } };
    if (typeof body === 'number') return { status: body, etag: null, body: { message: body === 403 ? 'API rate limit exceeded' : '' } };
    const tag = `"${JSON.stringify(body)}"`;
    if (etag === tag) return { status: 304, etag: tag, body: null };
    counted.push(path);
    return { status: 200, etag: tag, body };
  };
  return { get, counted, asked, pages };
}

/** An in-memory pool_jobs with the store's three calls. */
export function books(rows: PoolRow[] = []) {
  const looks: PoolLook[] = [];
  return {
    looks,
    rows,
    poolLook(l: PoolLook) {
      looks.push(l);
      for (const r of l.seen) {
        const had = rows.find((x) => x.repo === r.repo && x.job_id === r.job_id);
        if (had) Object.assign(had, { ended_at: null, name: r.name });
        else rows.push({ ...r, placed_machine: null, placed_at: null, runner: null, ran_on: null, started_at: null, ended_at: null, cores: null, mem_gb: null, trace: null });
      }
      for (const r of l.placed) Object.assign(rows.find((x) => x.repo === r.repo && x.job_id === r.job_id)!, { placed_machine: r.machine, placed_at: l.at });
      for (const r of l.ran) Object.assign(rows.find((x) => x.repo === r.repo && x.job_id === r.job_id)!, { runner: r.runner, ran_on: r.ran_on, started_at: r.started_at, ...(r.size === undefined ? {} : { size: r.size }) });
      // As the store's UPDATE: a standby's ended booking (#2639) has no pool_jobs row.
      for (const r of l.ended) Object.assign(rows.find((x) => x.repo === r.repo && x.job_id === r.job_id && x.ended_at === null) ?? {}, { ended_at: l.at, ...(r.cores == null ? {} : { cores: r.cores }), ...(r.mem_gb == null ? {} : { mem_gb: r.mem_gb }), ...(r.trace == null ? {} : { trace: r.trace }) });
    },
    tries: {} as Record<string, PoolTries>,
    poolTries() {
      return structuredClone(this.tries);
    },
    poolSaveTries(t: Record<string, PoolTries>) {
      this.tries = structuredClone(t);
    },
    pending: {} as Record<string, number>,
    poolPending() {
      return { ...this.pending };
    },
    poolSavePending(p: Record<string, number>) {
      this.pending = { ...p };
    },
    poolOpen: () => rows.filter((r) => r.ended_at === null),
    poolLastStarts: () => [],
    poolKinds: (since: number) => {
      const done = rows.filter((x) => x.ended_at !== null && x.ended_at >= since).sort((a, b) => b.ended_at! - a.ended_at!);
      const kinds = new Map<string, KindRow>();
      for (const r of done) if (r.project_id !== null && !kinds.has(`${r.repo}#${r.name}`)) kinds.set(`${r.repo}#${r.name}`, { repo: r.repo, name: r.name, project_id: r.project_id, labels: r.labels, ended_at: r.ended_at! });
      return { kinds: [...kinds.values()], ran: done.flatMap((r) => (r.ran_on !== null && r.runner !== null ? [{ ran_on: r.ran_on, runner: r.runner.replace(/\d+$/, '') }] : [])) };
    },
    // As the store's: each kind's (repo, name, OS) newest traced runs (pool-wide only: these tests' kinds run on one PC).
    poolTraces: (runs: number): TraceRow[] => {
      const out: TraceRow[] = [];
      const kind = (x: TraceRow) => `${x.repo}#${x.name}#${osOfRunner(x.runner)}`;
      for (const r of rows.filter((x) => x.trace !== null && x.cores !== null && x.ended_at !== null && osOfRunner(x.runner)).sort((a, b) => b.ended_at! - a.ended_at!))
        if (out.filter((o) => kind(o) === kind(r)).length < runs) out.push({ repo: r.repo, name: r.name, runner: r.runner, ran_on: r.ran_on, trace: r.trace, ended_at: r.ended_at });
      return out;
    },
    poolEnded: (runs: number): ShortRow[] => {
      const out: ShortRow[] = [];
      const kind = (x: TraceRow) => `${x.repo}#${x.name}#${osOfRunner(x.runner)}`;
      for (const r of rows.filter((x) => x.started_at !== null && x.ended_at !== null && osOfRunner(x.runner)).sort((a, b) => b.ended_at! - a.ended_at!))
        if (out.filter((o) => kind(o) === kind(r)).length < runs) out.push({ repo: r.repo, name: r.name, runner: r.runner, ran_on: r.ran_on, trace: r.trace, started_at: r.started_at!, ended_at: r.ended_at!, cores: r.cores, mem_gb: r.mem_gb });
      return out;
    },
    poolMeasured: (runs: number) => {
      const out: { repo: string; name: string; cores: number; mem_gb: number | null }[] = [];
      for (const r of rows.filter((x) => x.cores !== null && x.ended_at !== null).sort((a, b) => b.ended_at! - a.ended_at!)) if (out.filter((o) => o.repo === r.repo && o.name === r.name).length < runs) out.push({ repo: r.repo, name: r.name, cores: r.cores!, mem_gb: r.mem_gb });
      return out;
    },
  };
}

/** The model's facts as the live PoolWatch gives them (#2672): each kind's profile from the books' traces, read fresh each pass. */
export const tracedModel =
  (store: { poolTraces(runs: number): TraceRow[]; poolEnded(runs: number): ShortRow[] }): (() => ModelFacts) =>
  () => {
    const profiles = profilesOf(store.poolTraces(PROFILE.runs), new Map(), store.poolEnded(SHORT.runs));
    return { profile: (repo, name, os) => (os ? profileFor(profiles.get(kindOf(repo, name, os)), name) : null), kwin: () => 1, risk: () => PROFILE.risk };
  };

// P3 (#2275): the pool starts one-job runners for every scheme's jobs (no switch since P7, #2426).
export function poolWorld(o: { limit?: number; store?: ReturnType<typeof books>; at?: number; more?: PoolPc[]; gate?: PoolDeps['gate']; fallback?: PoolDeps['fallback']; model?: PoolDeps['model']; backup?: PoolDeps['backup']; samples?: PoolDeps['samples'] } = {}) {
  const toc = 'caraminden/theory-of-crafting';
  const peek = 'caraminden/peek-auras';
  let now = o.at ?? NOW;
  const logs: string[] = [];
  const starts: { repo: string; slot: number; labels: string[]; job: number; machine: number; os: string; standby?: string }[] = [];
  const stops: string[] = [];
  const sweeps: string[] = [];
  const names: string[] = [];
  const answers: ((r: { ok: boolean; output: string } | Error) => void)[] = [];
  const store = o.store ?? books();
  const desk = deskPc({ id: 1, os: ['windows', 'linux'], schemes: [TOC, PEEK], limit: o.limit ?? 8 });
  const pool = new RunnerPool({
    scheme: (r) => (r === toc ? { id: TOC, name: 'Theory of Crafting' } : r === peek ? { id: PEEK, name: 'Peek Auras' } : null),
    first: () => 'caraminden/claude-coordinator',
    machines: () => [desk, ...(o.more ?? [])],
    store,
    log: (l) => logs.push(l),
    now: () => now,
    start: (ask) => {
      starts.push({ repo: ask.repo, slot: ask.slot, labels: ask.labels, job: ask.job, machine: ask.machine, os: ask.os, ...(ask.standby ? { standby: ask.standby } : {}) });
      names.push(ask.standby ? `${slotPrefix(ask.machine, ask.os, ask.slot)}${ask.standby}` : poolName(ask.machine, ask.os, ask.slot, ask.job, ask.again));
      return new Promise((resolve, reject) => answers.push((r) => (r instanceof Error ? reject(r) : resolve({ name: '', ...r }))));
    },
    stop: (r) => void stops.push(r.name),
    sweep: (r) => void sweeps.push(r.repo),
    ...(o.gate ? { gate: o.gate } : {}),
    ...(o.fallback ? { fallback: o.fallback } : {}),
    // Every PC is on the model (#2672), as the live server's pool is: the books' traces size each kind.
    model: o.model ?? tracedModel(store),
    ...(o.backup ? { backup: o.backup } : {}),
    ...(o.samples ? { samples: o.samples } : {}),
  });
  const j = (repo: string, id: number, o2: Partial<SeenJob> = {}): SeenJob => ({ repo, id, run: id, name: `job ${id}`, labels: repo === toc ? ['self-hosted', 'theory-of-crafting-ci-linux'] : ['self-hosted', 'peek-auras-ci'], ship: false, created: NOW - 60_000, status: 'queued', runner: null, ...o2 });
  const sight = (jobs: SeenJob[]): PoolSight => {
    const runs = new Set(jobs.map((x) => `${x.repo}#${x.run}`));
    return { jobs, runs, known: new Set(runs), repos: new Set([toc, peek]) };
  };
  return { toc, peek, pool, starts, stops, sweeps, names, answers, logs, j, sight, tick: (ms: number) => (now += ms), now: () => now, desk, store };
}
