// The runner pool's books (Build 11 P1, src/runner-pool.ts): every CI job it has seen, where it ran and when it ended.
import type { Store } from '../db.ts';
import { bookRows, poolBooks } from '../books.ts';
import type { PoolWould, ShortRow, TraceRow } from '../pool-watch.ts';

/** A job kind as poolKinds reads it back (#2554). */
export type KindRow = { repo: string; name: string; project_id: number; labels: string; ended_at: number };

export type PoolRow = {
  repo: string;
  job_id: number;
  run_id: number;
  project_id: number | null;
  name: string;
  /** JSON array of the job's labels. */
  labels: string;
  size: number;
  ship: number;
  first_seen: number;
  placed_machine: number | null;
  placed_at: number | null;
  runner: string | null;
  ran_on: number | null;
  started_at: number | null;
  ended_at: number | null;
  /** What its runner's samples measured while it ran, in threads (#2333); null: none did. */
  cores: number | null;
  /** The most memory its runner's tree held at a sample while it ran, in GB (friends' PCs F5); null: none read. */
  mem_gb: number | null;
  /** Its runner's threads and memory (GB) per 30 s step from its start, JSON (#2542, src/job-profile.ts traceOf); under 3 samples, its highest one alone and `cores` null (#2819); null: none, or ended before #2542. */
  trace: string | null;
};

/** A job's runner starts so far and the newest one's time (src/runner-pool.ts, #2364). */
export type PoolTries = { n: number; at: number };

/** One look's changes, written together. */
export type PoolLook = {
  /** Jobs seen for the first time, again after the pool thought they ended, or under a fuller name (#2961): their row opens with the name, the rest as it was. */
  seen: Pick<PoolRow, 'repo' | 'job_id' | 'run_id' | 'project_id' | 'name' | 'labels' | 'size' | 'ship' | 'first_seen'>[];
  /** Jobs a runner took: which, on which machine (null: none Citadel knows), since when. */
  ran: { repo: string; job_id: number; runner: string; ran_on: number | null; started_at: number; size?: number }[];
  /** Jobs the pool would start (P1) or started on a machine at `at`: the newest place each. */
  placed: { repo: string; job_id: number; machine: number }[];
  /** Jobs that ended (or went) at `at`, with what their runner's samples measured (threads, #2333) when any did. */
  ended: { repo: string; job_id: number; cores?: number | null; mem_gb?: number | null; trace?: string | null }[];
  /** Waiting jobs whose reason changed this look, for the books' wait_why (#2406). */
  waits?: { repo: string; job_id: number; why: string }[];
  at: number;
};

/** A pool runner's OS from its name (pool-m<machine>-<w|l><slot>-…), as src/pool-watch.ts reads it; NULL for another runner. */
const RUNNER_OS = "CASE WHEN lower(runner) GLOB 'pool-m[0-9]*-w[0-9]*' THEN 'windows' WHEN lower(runner) GLOB 'pool-m[0-9]*-l[0-9]*' THEN 'linux' END";

/** The flake proofs in the books from before a proof's name carried its test file (#2961), by GitHub run, from each run's title; the last 4 were still queued. */
const PROOFS: Record<string, number[]> = {
  'access-matrix': [51305523423, 51309158792, 51487803548],
  'boot-check': [51317317111, 51318822581, 51425218513, 51427447715, 51431379882],
  'boot-check-probe': [51313577853],
  'citadel-android': [46798820745],
  'cloud-helper': [47197037015, 47197970121],
  'exit-with-parent': [50983449177, 51163236809, 51163537436, 51467095203],
  'land-tool': [46397494889],
  'list-reads': [51561405018],
  'turn-launch': [50976064804],
  'turn-supervisor': [51183050450],
};

export const poolQueries = {
  /** Once (schema 152): the proofs measured before #2961 get their file's name, so each file starts with its own runs. */
  poolNameProofs(this: Store) {
    const name = this.db.prepare("UPDATE pool_jobs SET name = ? WHERE repo = 'caraminden/claude-coordinator' AND run_id = ? AND name = 'proof'");
    for (const [file, runs] of Object.entries(PROOFS)) for (const run of runs) name.run(`proof test/${file}.test.ts`, run);
  },
  poolLook(this: Store, look: PoolLook) {
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN');
    try {
      const seen = this.db.prepare('INSERT INTO pool_jobs (repo, job_id, run_id, project_id, name, labels, size, ship, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repo, job_id) DO UPDATE SET ended_at = NULL, name = excluded.name');
      for (const r of look.seen) seen.run(r.repo, r.job_id, r.run_id, r.project_id, r.name, r.labels, r.size, r.ship, r.first_seen);
      // The size it started at, so a restart books a running job as it was booked (its kind's size may have changed since it was seen).
      const ran = this.db.prepare('UPDATE pool_jobs SET runner = ?, ran_on = ?, started_at = COALESCE(started_at, ?), size = COALESCE(?, size) WHERE repo = ? AND job_id = ?');
      for (const r of look.ran) ran.run(r.runner, r.ran_on, r.started_at, r.size ?? null, r.repo, r.job_id);
      const placed = this.db.prepare('UPDATE pool_jobs SET placed_machine = ?, placed_at = ? WHERE repo = ? AND job_id = ?');
      for (const r of look.placed) placed.run(r.machine, look.at, r.repo, r.job_id);
      const ended = this.db.prepare('UPDATE pool_jobs SET ended_at = ?, cores = COALESCE(?, cores), mem_gb = COALESCE(?, mem_gb), trace = COALESCE(?, trace) WHERE repo = ? AND job_id = ? AND ended_at IS NULL');
      for (const r of look.ended) ended.run(look.at, r.cores ?? null, r.mem_gb ?? null, r.trace ?? null, r.repo, r.job_id);
      bookRows(this.db, poolBooks(look), look.at);
      if (!nested) this.db.exec('COMMIT');
    } catch (err) {
      if (!nested)
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* no transaction was open */
        }
      throw err;
    }
  },
  /**
   * Deletes the rows of jobs that ended before `before` (the caller passes now - POOL.keepMs), but each job kind's newest
   * `keep` measured runs, which its learned size comes from (a weekly job's too), and each kind's newest `keep` traces on
   * each OS and PC, its profiles' (#2542, #2671).
   */
  poolPrune(this: Store, before: number, keep = 0) {
    this.db
      .prepare(
        `DELETE FROM pool_jobs WHERE ended_at IS NOT NULL AND ended_at < ? AND (repo, job_id) NOT IN (
           SELECT repo, job_id FROM (
             SELECT repo, job_id, ROW_NUMBER() OVER (PARTITION BY repo, name ORDER BY ended_at DESC, job_id DESC) AS n
             FROM pool_jobs WHERE cores IS NOT NULL AND ended_at IS NOT NULL)
           WHERE n <= ?
           UNION ALL
           SELECT repo, job_id FROM (
             SELECT repo, job_id, ROW_NUMBER() OVER (PARTITION BY repo, name, ${RUNNER_OS}, ran_on ORDER BY ended_at DESC, job_id DESC) AS n
             FROM pool_jobs WHERE trace IS NOT NULL AND cores IS NOT NULL AND ended_at IS NOT NULL AND ${RUNNER_OS} IS NOT NULL)
           WHERE n <= ?)`,
      )
      .run(before, keep, keep);
    this.db.prepare('DELETE FROM pool_would WHERE at < ?').run(before);
  },
  /**
   * Each job kind's (repo, name and its pool runner's OS) last `runs` kept traces on each PC, newest first: its profile, the
   * pool-wide one and each PC's own (#2542, #2671, src/pool-watch.ts profilesOf).
   */
  poolTraces(this: Store, runs: number): TraceRow[] {
    return this.db
      .prepare(
        `SELECT repo, name, runner, ran_on, trace, ended_at FROM (
           SELECT repo, job_id, name, runner, ran_on, trace, ended_at, ROW_NUMBER() OVER (PARTITION BY repo, name, ${RUNNER_OS}, ran_on ORDER BY ended_at DESC, job_id DESC) AS n
           FROM pool_jobs WHERE trace IS NOT NULL AND cores IS NOT NULL AND ended_at IS NOT NULL AND ${RUNNER_OS} IS NOT NULL)
         WHERE n <= ? ORDER BY repo, name, ended_at DESC, job_id DESC`,
      )
      .all(runs) as TraceRow[];
  },
  /** Each job kind's (as poolTraces) last `runs` finished runs, traced or not, newest first: whether it is a short one (#2819, shortProfile). */
  poolEnded(this: Store, runs: number): ShortRow[] {
    return this.db
      .prepare(
        `SELECT repo, name, runner, ran_on, trace, started_at, ended_at, cores, mem_gb FROM (
           SELECT repo, job_id, name, runner, ran_on, trace, started_at, ended_at, cores, mem_gb, ROW_NUMBER() OVER (PARTITION BY repo, name, ${RUNNER_OS} ORDER BY ended_at DESC, job_id DESC) AS n
           FROM pool_jobs WHERE started_at IS NOT NULL AND ended_at IS NOT NULL AND ${RUNNER_OS} IS NOT NULL)
         WHERE n <= ? ORDER BY repo, name, ended_at DESC, job_id DESC`,
      )
      .all(runs) as ShortRow[];
  },
  /** The profile model's answers beside the pool's (#2542), on the writer. */
  poolWouldSave(this: Store, rows: PoolWould[]) {
    const stmt = this.db.prepare('INSERT OR IGNORE INTO pool_would (repo, job_id, at, pool, pool_why, would, steady, risk, why) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    this.db.exec('BEGIN');
    try {
      for (const r of rows) stmt.run(r.repo, r.job_id, r.at, r.pool, r.pool_why, r.would, r.steady, r.risk, r.why);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  },
  /** Each job kind's (repo and name) last `runs` measured runs, newest first: what its learned size comes from (#2333). */
  poolMeasured(this: Store, runs: number): { repo: string; name: string; cores: number; mem_gb: number | null }[] {
    return this.db
      .prepare(
        `SELECT repo, name, cores, mem_gb FROM (
           SELECT repo, name, cores, mem_gb, ended_at, ROW_NUMBER() OVER (PARTITION BY repo, name ORDER BY ended_at DESC, job_id DESC) AS n
           FROM pool_jobs WHERE cores IS NOT NULL AND ended_at IS NOT NULL)
         WHERE n <= ? ORDER BY repo, name, n`,
      )
      .all(runs) as { repo: string; name: string; cores: number; mem_gb: number | null }[];
  },
  /**
   * The job kinds (repo and name) ended since `since`, measured or not, each with its newest scheme and labels; and the
   * runner names (numbers cut off) each machine ran them on, whose OS letter says what it lends (#2554, oversize()).
   */
  poolKinds(this: Store, since: number): { kinds: KindRow[]; ran: { ran_on: number; runner: string }[] } {
    // SQLite takes a bare column from the row MAX() picked: each kind's newest labels.
    const kinds = this.db.prepare('SELECT repo, name, project_id, labels, MAX(ended_at) AS ended_at FROM pool_jobs WHERE ended_at >= ? AND project_id IS NOT NULL GROUP BY repo, name').all(since) as KindRow[];
    const ran = this.db.prepare("SELECT DISTINCT ran_on, rtrim(runner, '0123456789') AS runner FROM pool_jobs WHERE ended_at >= ? AND ran_on IS NOT NULL AND runner IS NOT NULL").all(since) as { ran_on: number; runner: string }[];
    return { kinds, ran };
  },
  /** Each job's (`repo#job`) runner starts so far, as the pool last kept them: a restart names its next runner after them (#2364). */
  poolTries(this: Store): Record<string, PoolTries> {
    return this.getSetting<Record<string, PoolTries>>('runner_pool_tries') ?? {};
  },
  poolSaveTries(this: Store, tries: Record<string, PoolTries>) {
    this.setSetting('runner_pool_tries', tries);
  },
  /** When each job's (`repo#job`) run was last seen pending, so a restart doesn't count its pending time as waiting for a machine (#2956). */
  poolPending(this: Store): Record<string, number> {
    return this.getSetting<Record<string, number>>('runner_pool_pending') ?? {};
  },
  poolSavePending(this: Store, pending: Record<string, number>) {
    this.setSetting('runner_pool_pending', pending);
  },
  /** Each stuck run's last tell (`repo#run` → time and reason kind), so a restart doesn't tell it again (#2375). */
  poolFallbackTold(this: Store): Record<string, { at: number; kind: string }> {
    return this.getSetting<Record<string, { at: number; kind: string }>>('runner_fallback_told') ?? {};
  },
  poolFallbackSaveTold(this: Store, all: Record<string, { at: number; kind: string }>) {
    this.setSetting('runner_fallback_told', all);
  },
  /** The jobs not ended yet: what the pool picks up again after a restart. */
  poolOpen(this: Store): PoolRow[] {
    return this.db.prepare('SELECT * FROM pool_jobs WHERE ended_at IS NULL').all() as PoolRow[];
  },
  /** Each scheme's last start, and the machine its newest started job ran on (its warm folder). */
  poolLastStarts(this: Store): { project_id: number; at: number; machine: number | null }[] {
    return this.db
      .prepare(
        `SELECT project_id, started_at AS at, ran_on AS machine FROM (
           SELECT project_id, started_at, ran_on, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY started_at DESC) AS n
           FROM pool_jobs WHERE project_id IS NOT NULL AND started_at IS NOT NULL)
         WHERE n = 1`,
      )
      .all() as { project_id: number; at: number; machine: number | null }[];
  },
};
