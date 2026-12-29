import { thrown } from './thrown.ts';
import { within } from './within.ts';
// Every server-wide periodic job, started through one helper so one list says what runs, how often, when it last
// ran, how long it took and how it last failed (#1311; docs/adr/0002-background-jobs-out-of-server.md).

export type JobRow = {
  name: string;
  /** The period, ms. */
  ms: number;
  /** When it was started, and when its first run is due. */
  since: number;
  firstAt: number;
  runs: number;
  fails: number;
  /** Runs started and not yet finished or past their limit: 1 while one is under way, as none starts on top of it. */
  running: number;
  /** The last run's start and its wall time, ms (an async job's awaits count). */
  last: number | null;
  took: number | null;
  error: string | null;
  errorAt: number | null;
};

export type Job = { run(): Promise<void>; stop(): void };

const jobs = new Map<string, JobRow>();
const stops = new Set<() => void>();

/** Stop every job: a warm handover's old server (src/handover.ts), whose new server runs them from now on. */
export function stopAll() {
  for (const stop of [...stops]) stop();
}

/** The least a run may take before it counts as stuck (ten periods, when that is longer). */
export const STUCK_MS = 30 * 60_000;
/** Jobs of one period tick this far apart (a 16th of it, at most of a minute), so they don't all fire in one instant. */
const SPREAD = 16;

/**
 * Run `fn` every `ms` ms under `name`: a throw or rejection is logged and recorded and the next tick runs again, the
 * timer is unref'd, and each run's start and wall time are recorded. The timer starts no run while one is under way, unless that
 * one is past STUCK_MS: it is recorded as failed, named in the log and on the Status page. `overlap` is for a job that
 * guards itself and does something on every tick before that guard. `first` adds one run that many ms after start (0:
 * now). `run` is the same recorded run, for a caller's own extra pass; `stop` clears the timers and drops the row.
 */
export function every(name: string, ms: number, fn: () => unknown, first?: number, { overlap = false } = {}): Job {
  const now = Date.now();
  // The nth job of this period ticks n steps off the first one's beat.
  const offset = ([...jobs.values()].filter((j) => j.ms === ms && j.name !== name).length % SPREAD) * Math.floor(Math.min(ms, 60_000) / SPREAD);
  const row: JobRow = { name, ms, since: now, firstAt: now + (first ?? ms - offset), runs: 0, fails: 0, running: 0, last: null, took: null, error: null, errorAt: null };
  jobs.set(name, row);
  // The start of the run `took` describes: a slow run finishing after a newer fast one doesn't overwrite it.
  let tookFrom = 0;
  const run = async () => {
    const t0 = Date.now();
    row.last = t0;
    row.runs++;
    row.running++;
    try {
      const out = fn();
      if (typeof (out as PromiseLike<unknown> | undefined)?.then === 'function') await within(Math.max(STUCK_MS, 10 * ms), `Job "${name}"`, out as PromiseLike<unknown>);
    } catch (err) {
      row.fails++;
      row.error = String(thrown(err).message ?? err).slice(0, 500);
      row.errorAt = Date.now();
      console.error(`Background job "${name}" failed:`, err);
    } finally {
      row.running--;
      if (t0 >= tookFrom) [tookFrom, row.took] = [t0, Date.now() - t0];
    }
  };
  // The timer's own runs (ticks and `first`) wait out one still under way; a caller's `run` is its own to time.
  const tick = () => void ((row.running && !overlap) || run());
  let timer: NodeJS.Timeout | undefined;
  const repeat = () => (timer = setInterval(tick, ms).unref());
  // A later job of this period ticks `offset` sooner than the first, and every period after that.
  const early = offset ? setTimeout(() => (tick(), repeat()), ms - offset).unref() : void repeat();
  const once = first === undefined ? null : first === 0 ? (tick(), null) : setTimeout(tick, first).unref();
  const stop = () => {
    clearTimeout(early ?? undefined);
    clearInterval(timer);
    if (once) clearTimeout(once);
    if (jobs.get(name) === row) jobs.delete(name);
    stops.delete(stop);
  };
  stops.add(stop);
  return { run, stop };
}

/** Over this, a run is marked slow. */
export const SLOW_MS = 1000;

/** Every job, with `overdue` (no run started for 3 periods past when one was due) and `slow` (the last run took over SLOW_MS). */
export function jobList(now = Date.now(), rows = [...jobs.values()]): (JobRow & { overdue: boolean; slow: boolean })[] {
  return rows.map((j) => ({ ...j, overdue: !j.running && now > (j.last === null ? j.firstAt : j.last + j.ms) + 2 * j.ms, slow: (j.took ?? 0) > SLOW_MS })).sort((a, b) => a.name.localeCompare(b.name));
}
