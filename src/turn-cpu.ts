// What a turn at perigee uses while it runs (Plot 13 S0, specs/one-job-scheduler.md section 6): its wrapper's process
// tree is sampled every few seconds, and the 90th percentile of its threads is kept on its row in the books, the way a
// CI job's is (#2333). A turn is 3 threads by Plot 7's guess; this is what it really takes, so the scheduler can learn it.
//
// The tree's CPU so far is each live process's own time plus what its reaped children used (utime, stime, cutime and
// cstime of /proc/<pid>/stat), so a tool call that ended between samples still counts in its parent. A turn on a
// connected machine or in the cloud isn't sampled here: its row keeps no measure.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './db.ts';
import { percentile } from './stats.ts';

export const TURN_CPU = { everyMs: 10_000, pct: 0.9, maxProcs: 400 };
/** Linux's USER_HZ: /proc's clock ticks a second. */
const HZ = 100;

/** A process's CPU in clock ticks (its own and its reaped children's) and its main thread's children; null: gone. */
export async function procTicks(pid: number, root = '/proc'): Promise<{ ticks: number; kids: number[] } | null> {
  try {
    const stat = await readFile(join(root, String(pid), 'stat'), 'utf8');
    // Fields after the command's closing parenthesis start at the state (field 3): utime is field 14.
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = [11, 12, 13, 14].reduce((n, i) => n + (Number(f[i]) || 0), 0);
    const kids = await readFile(join(root, String(pid), 'task', String(pid), 'children'), 'utf8').then(
      (t) => t.split(' ').filter(Boolean).map(Number),
      () => [] as number[],
    );
    return { ticks, kids };
  } catch {
    return null;
  }
}

/** The whole tree under `pid`, in clock ticks; null when `pid` itself is gone. */
export async function treeTicks(pid: number, root = '/proc'): Promise<number | null> {
  const top = await procTicks(pid, root);
  if (!top) return null;
  let total = top.ticks;
  let next = top.kids;
  for (let seen = 1; next.length && seen < TURN_CPU.maxProcs; seen += next.length) {
    const got = await Promise.all(next.map((k) => procTicks(k, root)));
    next = [];
    for (const g of got) if (g) (total += g.ticks), next.push(...g.kids);
  }
  return total;
}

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

type Watched = { dir: string; pid: number | null; scanned: boolean; last: { at: number; ticks: number } | null; samples: number[] };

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

  watch(ticketId: number, dir: string) {
    this.watched.set(ticketId, { dir, pid: null, scanned: false, last: null, samples: [] });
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

  /** It ended: what it measured and how it ended go on its row in the books (`key`: the line's, while it still holds it). */
  end(ticketId: number, key: string | null, books: Pick<Store, 'bookJobs'>, outcome: string) {
    const cores = this.stop(ticketId);
    if (key) books.bookJobs([{ kind: 'turn', key, cores, outcome }]);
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
}
