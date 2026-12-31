// The books (Plot 13 S0, specs/one-job-scheduler.md section 4): one `sched_jobs` row for every job of every kind (a
// turn, a CI job, a build or test run, a GPU job, a screen session, a cloud step), written as today's placers place it.
// Placement doesn't change here: each placer tells the books what it decided, through bookRows, the one write.
// A row is keyed by its kind and its placer's own id, so a placer can tell the books a job's news in any order (asked,
// placed, started, ended) and each only fills what it knows: no saved value is ever cleared.
import type { DatabaseSync } from 'node:sqlite';
import type { MachineJob } from './db-rows.ts';
import type { PoolLook } from './db/runner-pool.ts';
import type { ShortRow, TraceRow } from './pool-watch.ts';

export const SCHED_KINDS = ['turn', 'ci', 'build', 'gpu', 'screen', 'cloud-step'] as const;
export type SchedKind = (typeof SCHED_KINDS)[number];
/** Where a job ran: perigee, a connected machine (machine_id says which), GitHub's own runners, a cloud session, or a runner Citadel doesn't know. */
export type SchedPlace = 'perigee' | 'machine' | 'github' | 'cloud' | 'other';

/** One placer's news about one job: kind and key always, the rest only what it knows now. */
export type BookRow = {
  kind: SchedKind;
  /** The placer's own id for it: a turn's `<minion>:<asked ms>`, a CI job's `<repo>#<job>`, a machine job's id. */
  key: string;
  project_id?: number | null;
  ticket_id?: number | null;
  /** The person it is for (a turn's share, a machine job's asker when known). */
  person_id?: number | null;
  /** Who asked, in the placer's words: a login, `ship`, a minion `#N`, a history line's who. */
  asker?: string | null;
  /** What it is: a CI job's name, a command, a recipe. */
  label?: string | null;
  /** Set with machine_id, as a pair: a place without a machine clears an earlier machine. */
  place?: SchedPlace | null;
  machine_id?: number | null;
  asked_at?: number | null;
  started_at?: number | null;
  ended_at?: number | null;
  /** Why it waited (or waits), in words; null: it didn't. */
  wait_why?: string | null;
  /** A turn that took a worker past its place's size, and why (forced, lane, card, home, restart). */
  over?: string | null;
  /** What it was booked at, in threads. */
  size?: number | null;
  /** When the scheduler booked it on its machine (Plot 13 S3, src/sched-gate.ts): only on a machine switched on to place through it. */
  booked_at?: number | null;
  /** What it measured, in threads: the 90th percentile of its samples (#2333's rule). */
  cores?: number | null;
  /** How it ended, the first word on it kept: done, failed, stopped, refused, left (out of a line unstarted), lost (a restart cut it). */
  outcome?: string | null;
  /** A turn's step in its person's share: 0 their own words, 1 work for them, 2 automatic. */
  rank?: number | null;
  /** It takes no worker (a Taskmaster's turn): booked for the books' sake, never waits. */
  exempt?: boolean;
  /** Seen again after it was booked ended (a CI job back in GitHub's list): its end and outcome are cleared first. */
  reopen?: true;
};

export type SchedJob = Required<Omit<BookRow, 'exempt' | 'reopen'>> & { id: number; exempt: number; asked_at: number };

const COLS = ['project_id', 'ticket_id', 'person_id', 'asker', 'label', 'machine_id', 'started_at', 'ended_at', 'wait_why', 'over', 'size', 'cores', 'outcome', 'rank', 'booked_at'] as const;

/**
 * The one write every placer's news goes through. Inside a transaction when called in one (a pool look, a machine job's
 * update); a value left out or null keeps what the row has, but place and machine_id go together, and outcome keeps the first. A row first heard of
 * late (only its end) is asked when it started, else when it ended.
 */
export function bookRows(db: DatabaseSync, rows: readonly BookRow[], now = Date.now()) {
  if (!rows.length) return;
  // How it ended is its first word on it (the runner's failed before the line's done); a reopen clears it.
  const sets = COLS.map((c) => (c === 'outcome' ? 'outcome = COALESCE(outcome, excluded.outcome)' : `${c} = COALESCE(excluded.${c}, ${c})`)).join(', ');
  const stmt = db.prepare(
    `INSERT INTO sched_jobs (kind, key, place, asked_at, exempt, ${COLS.join(', ')}) VALUES (?, ?, ?, ?, ?, ${COLS.map(() => '?').join(', ')})
     ON CONFLICT (kind, key) DO UPDATE SET ${sets},
       place = CASE WHEN excluded.place IS NULL THEN place ELSE excluded.place END,
       machine_id = CASE WHEN excluded.place IS NULL THEN COALESCE(excluded.machine_id, machine_id) ELSE excluded.machine_id END,
       asked_at = MIN(asked_at, excluded.asked_at), exempt = MAX(exempt, excluded.exempt)`,
  );
  const reopen = db.prepare('UPDATE sched_jobs SET ended_at = NULL, outcome = NULL WHERE kind = ? AND key = ?');
  const nested = db.isTransaction;
  if (!nested && rows.length > 1) db.exec('BEGIN');
  try {
    for (const r of rows) {
      if (r.reopen) reopen.run(r.kind, r.key);
      const asked = r.asked_at ?? r.started_at ?? r.ended_at ?? now;
      stmt.run(r.kind, r.key, r.place ?? null, asked, r.exempt ? 1 : 0, ...COLS.map((c) => r[c] ?? null));
    }
    if (!nested && rows.length > 1) db.exec('COMMIT');
  } catch (err) {
    if (!nested && rows.length > 1)
      try {
        db.exec('ROLLBACK');
      } catch {
        /* no transaction was open */
      }
    throw err;
  }
}

const ENDED = ['done', 'failed', 'stopped', 'refused'];

/** A machine job as the books' row (Plot 13 S0): a build on a Builds-role PC (its recipe's lane) or a GPU job, one job per machine. `auto`: its machine lets jobs start by themselves in job hours. */
export function machineJobBook(j: MachineJob, auto = false): BookRow {
  let recipe: { lane?: unknown; threads?: unknown } = {};
  try {
    recipe = JSON.parse(j.kind) ?? {};
  } catch {
    /* an odd recipe: booked as a GPU job of the spec's size */
  }
  const build = recipe.lane === 'builds';
  const hours = (j.run_when === 'hours' || j.go === 'auto') && j.go !== 'now';
  const why =
    j.state === 'needs-go'
      ? auto
        ? "waiting for its job hours, or its machine owner's Run now"
        : "waiting for its machine owner's go"
      : j.state === 'queued'
        ? build
          ? 'waiting for room on its machine'
          : hours
            ? 'waiting for its job hours or the job ahead'
            : 'waiting for the job ahead'
        : j.state === 'paused' && !j.started_at
          ? `paused by ${j.paused_by ?? 'its owner'}`
          : null;
  return {
    kind: build ? 'build' : 'gpu',
    key: String(j.id),
    project_id: j.project_id,
    ticket_id: j.ticket_id,
    asker: j.asked_by,
    label: j.kind_name,
    place: 'machine',
    machine_id: j.machine_id,
    asked_at: j.created_at,
    started_at: j.started_at,
    ended_at: j.ended_at,
    wait_why: why,
    // Section 5 of specs/one-job-scheduler.md: a GPU job is 4 threads.
    size: typeof recipe.threads === 'number' ? recipe.threads : 4,
    outcome: ENDED.includes(j.state) ? j.state : null,
  };
}

/** Where a runner is, for the books: a machine Citadel knows, perigee's own fallback runner, GitHub's, or another. */
export function runnerPlace(runner: string, ranOn: number | null): SchedPlace {
  if (ranOn !== null) return 'machine';
  if (/^perigee-/.test(runner)) return 'perigee';
  return /^GitHub Actions/i.test(runner) ? 'github' : 'other';
}

/** A look's news as the books' rows (Plot 13 S0): a CI job is asked when first seen and started when a runner took it. */
export function poolBooks(look: PoolLook): BookRow[] {
  const key = (r: { repo: string; job_id: number }) => `${r.repo}#${r.job_id}`;
  return [
    ...look.seen.map((r): BookRow => ({ kind: 'ci', key: key(r), project_id: r.project_id, label: r.name, asker: r.ship ? 'ship' : null, asked_at: r.first_seen, size: r.size, reopen: true })),
    ...look.placed.map((r): BookRow => ({ kind: 'ci', key: key(r), place: 'machine', machine_id: r.machine })),
    ...look.ran.map((r): BookRow => ({ kind: 'ci', key: key(r), place: runnerPlace(r.runner, r.ran_on), machine_id: r.ran_on, started_at: r.started_at, size: r.size ?? null })),
    ...(look.waits ?? []).map((r): BookRow => ({ kind: 'ci', key: key(r), wait_why: r.why })),
    ...look.ended.map((r): BookRow => ({ kind: 'ci', key: key(r), ended_at: look.at, cores: r.cores ?? null })),
  ];
}

/** A pool runner's OS from its name (pool-m<machine>-<w|l><slot>-…), as src/pool-watch.ts reads it; NULL for another runner. */
export const RUNNER_OS = "CASE WHEN lower(runner) GLOB 'pool-m[0-9]*-w[0-9]*' THEN 'windows' WHEN lower(runner) GLOB 'pool-m[0-9]*-l[0-9]*' THEN 'linux' END";

/** poolTraces, of the runs that ended before `before`: the meter's replay asks as of its day (src/pc-meter.ts), on its own connection. */
export const traceRows = (db: DatabaseSync, runs: number, before = Number.MAX_SAFE_INTEGER): TraceRow[] =>
  db
    .prepare(
      `SELECT repo, name, runner, ran_on, trace, ended_at FROM (
         SELECT repo, job_id, name, runner, ran_on, trace, ended_at, ROW_NUMBER() OVER (PARTITION BY repo, name, ${RUNNER_OS}, ran_on ORDER BY ended_at DESC, job_id DESC) AS n
         FROM pool_jobs WHERE trace IS NOT NULL AND cores IS NOT NULL AND ended_at < ? AND ${RUNNER_OS} IS NOT NULL)
       WHERE n <= ? ORDER BY repo, name, ended_at DESC, job_id DESC`,
    )
    .all(before, runs) as TraceRow[];

/** poolEnded, of the runs that ended before `before`. */
export const endedRows = (db: DatabaseSync, runs: number, before = Number.MAX_SAFE_INTEGER): ShortRow[] =>
  db
    .prepare(
      `SELECT repo, name, runner, ran_on, trace, started_at, ended_at, cores, mem_gb FROM (
         SELECT repo, job_id, name, runner, ran_on, trace, started_at, ended_at, cores, mem_gb, ROW_NUMBER() OVER (PARTITION BY repo, name, ${RUNNER_OS} ORDER BY ended_at DESC, job_id DESC) AS n
         FROM pool_jobs WHERE started_at IS NOT NULL AND ended_at < ? AND ${RUNNER_OS} IS NOT NULL)
       WHERE n <= ? ORDER BY repo, name, ended_at DESC, job_id DESC`,
    )
    .all(before, runs) as ShortRow[];
