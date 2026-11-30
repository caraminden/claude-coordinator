// What a turn at perigee uses while it runs (Plot 13 S0, specs/one-job-scheduler.md section 6): its wrapper's process
// tree is sampled every few seconds, and the 90th percentile of its threads is kept on its row in the books, the way a
// CI job's is (#2333). A turn is 3 threads by Plot 7's guess; this is what it really takes, so the scheduler can learn it.
//
// The tree's CPU so far is read by src/proc-ticks.mjs. A turn on a connected machine is sampled there by its own wrapper,
// whose `cpu.json` (its tree's ticks and when) its machine's agent keeps in step here (Plot 13 S4; Cara, 2026-11-29, on
// #2431's card): its 90th percentile goes on its row the same way. A turn in the cloud keeps no measure.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './db.ts';
import { percentile } from './stats.ts';
import { EVERY_MS, HZ, MAX_PROCS, procTicks, treeTicks } from './proc-ticks.mjs';

export { procTicks, treeTicks };

export const TURN_CPU = { everyMs: EVERY_MS, pct: 0.9, maxProcs: MAX_PROCS };

const cmdline = (pid: number | string, root: string) => readFile(join(root, String(pid), 'cmdline'), 'utf8').catch(() => '');

/**
 * The host's pid of a turn's wrapper: pid.json's when /proc agrees it is this turn's (its command line names the
 * folder), else the process /proc finds naming it (a container's pids are its own), looked for once; null: not yet.
 */
async function wrapperPid(dir: string, root: string, scan: boolean): Promise<number | null> {
  let pid: number;
  try {
    pid = JSON.parse(await readFile(join(dir, 'pid.json'), 'utf8')).wrapper;
  } catch {
    return null; // not started yet
  }
  if (Number.isInteger(pid) && (await cmdline(pid, root)).includes(dir)) return pid;
  if (!scan) return null;
  const pids = (await readdir(root).catch(() => [] as string[])).filter((p) => /^\d+$/.test(p));
  for (const p of pids) if ((await cmdline(p, root)).includes(dir)) return Number(p);
  return null;
}

/** `file`: a connected machine's turn, read from the `cpu.json` its wrapper writes there, timed by that machine's clock. */
type Watched = { dir: string; file?: true; pid: number | null; scanned: boolean; last: { at: number; ticks: number } | null; samples: number[] };

/** Samples each watched turn's tree on a timer of its own; stop() hands back its 90th percentile. */
export class TurnCpu {
  private watched = new Map<number, Watched>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private root: string;
  private now: () => number;
  constructor(root = '/proc', now = () => Date.now()) {
    this.root = root;
    this.now = now;
  }

  watch(ticketId: number, dir: string, file = false) {
    this.watched.set(ticketId, { dir, ...(file ? { file: true as const } : {}), pid: null, scanned: false, last: null, samples: [] });
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), TURN_CPU.everyMs);
      this.timer.unref();
    }
  }

  /** It ended: what it measured, in threads to a tenth, or null when no two samples were taken (under about 10 s). */
  stop(ticketId: number): number | null {
    const w = this.watched.get(ticketId);
    this.watched.delete(ticketId);
    if (!this.watched.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const p = w ? percentile(w.samples, TURN_CPU.pct) : null;
    return p === null ? null : Math.round(p * 10) / 10;
  }

  /** It ended: what it measured goes on its row in the books (`key`: the line's, while it still holds it); how it ended is the line's (TurnLine.ended). */
  end(ticketId: number, key: string | null, books: Pick<Store, 'bookJobs'>) {
    const cores = this.stop(ticketId);
    if (key) books.bookJobs([{ kind: 'turn', key, cores }]);
  }

  /** One sample of every watched turn; a tick still reading when the next comes is skipped. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await Promise.all([...this.watched.values()].map((w) => this.sample(w)));
    } finally {
      this.busy = false;
    }
  }

  private async sample(w: Watched) {
    if (w.file) return this.sampleFile(w);
    if (w.pid === null) {
      // pid.json is there but names no process of this turn: look through /proc once.
      w.pid = await wrapperPid(w.dir, this.root, !w.scanned);
      if (w.pid === null)
        w.scanned ||= await readFile(join(w.dir, 'pid.json')).then(
          () => true,
          () => false,
        );
      if (w.pid === null) return;
    }
    const ticks = await treeTicks(w.pid, this.root);
    const at = this.now();
    if (ticks === null) return;
    if (w.last && at > w.last.at) w.samples.push(Math.max(0, ticks - w.last.ticks) / HZ / ((at - w.last.at) / 1000));
    w.last = { at, ticks };
  }

  /** A machine turn's newest `cpu.json`: a reading newer than the last adds a sample; one not yet synced, or unreadable, adds none. */
  private async sampleFile(w: Watched) {
    const said = await readFile(join(w.dir, 'cpu.json'), 'utf8')
      .then((t) => JSON.parse(t) as { at?: unknown; ticks?: unknown } | null)
      .catch(() => null);
    const at = Number(said?.at);
    const ticks = Number(said?.ticks);
    if (!Number.isFinite(at) || !Number.isFinite(ticks) || (w.last && at <= w.last.at)) return;
    if (w.last) w.samples.push(Math.max(0, ticks - w.last.ticks) / HZ / ((at - w.last.at) / 1000));
    w.last = { at, ticks };
  }
}
