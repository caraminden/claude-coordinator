// A process tree's CPU from /proc, in clock ticks (Plot 13 S0's reader, shared since S4): src/turn-cpu.ts samples a
// perigee turn's tree with it, and src/turn-wrapper.mjs its own tree on a connected machine, where the server can't see
// the turn's processes. Plain JS so the wrapper loads no type stripper (#1343).
//
// The tree's CPU so far is each live process's own time plus what its reaped children used (utime, stime, cutime and
// cstime of /proc/<pid>/stat), so a tool call that ended between samples still counts in its parent.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A turn's tree is sampled this often. */
export const EVERY_MS = 10_000;
/** At most this many processes are read in one tree. */
export const MAX_PROCS = 400;
/** Linux's USER_HZ: /proc's clock ticks a second. */
export const HZ = 100;

/**
 * A process's CPU in clock ticks (its own and its reaped children's) and its main thread's children; null: gone.
 * @param {number} pid @param {string} [root] @returns {Promise<{ ticks: number; kids: number[] } | null>}
 */
export async function procTicks(pid, root = '/proc') {
  try {
    const stat = await readFile(join(root, String(pid), 'stat'), 'utf8');
    // Fields after the command's closing parenthesis start at the state (field 3): utime is field 14.
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = [11, 12, 13, 14].reduce((n, i) => n + (Number(f[i]) || 0), 0);
    const kids = await readFile(join(root, String(pid), 'task', String(pid), 'children'), 'utf8').then(
      (t) => t.split(' ').filter(Boolean).map(Number),
      () => /** @type {number[]} */ ([]),
    );
    return { ticks, kids };
  } catch {
    return null;
  }
}

/**
 * The whole tree under `pid`, in clock ticks; null when `pid` itself is gone.
 * @param {number} pid @param {string} [root] @returns {Promise<number | null>}
 */
export async function treeTicks(pid, root = '/proc') {
  const top = await procTicks(pid, root);
  if (!top) return null;
  let total = top.ticks;
  let next = top.kids;
  for (let seen = 1; next.length && seen < MAX_PROCS; seen += next.length) {
    const got = await Promise.all(next.map((k) => procTicks(k, root)));
    next = [];
    for (const g of got) if (g) (total += g.ticks), next.push(...g.kids);
  }
  return total;
}
