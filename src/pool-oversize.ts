// A CI job kind over its line (#2554): too big to run beside another on the smallest PC lending its kind of job. The
// runner pool keeps the kinds and the OS each machine runs (src/runner-pool.ts oversize); CI health makes the problem
// (src/ci-problems.ts oversizeProblems); the rule people follow is kit/skills/ci-store, "Size each job to fit beside another".
import type { ToolId } from './ci-tools.ts';
import { isTestVm, needsOf, type Os, pcsFirst, POOL, type PoolPc, sizeOfKind } from './pool-place.ts';
import { namesFile } from './pool-fit.ts';
import { links } from './runner-fallback.ts';

/**
 * How many of a job kind's jobs should fit side by side in the CI room (POOL.pcShare of its threads, or of its CI cap,
 * less what its owner keeps) of the smallest PC lending it: its line is that room over this, rounded down. Cara, 2026-11-30: "Are we sure we shouldnt
 * be slicing the jobs up into smaller chunks so they can fit alongside each other and on smaller machines etc?" On that
 * day: 6 threads for a Windows job (caras-laptop: 16 threads, room 12.8, two side by side; cara-desktop's 25.6 takes
 * four) and 12 for a Linux one (only cara-desktop runs them). Half the laptop's threads (8) would still run one at a time
 * there; and Peek's 17- and 9-thread jobs, 26 in all, didn't fit beside each other in the desktop's 25.6 that night.
 */
export const BESIDE = 2;

/** A job kind as the pool last saw it: its scheme, newest labels, and when it was last seen or ended. */
export interface PoolKind {
  repo: string;
  name: string;
  scheme: number;
  labels: readonly string[];
  last: number;
}

/** A job kind over its line: its size, its line, and the smallest lender of its kind, which sets it. */
export interface Oversize {
  job: string;
  size: number;
  line: number;
  machine: string;
  /** The threads it gives CI (its CI cap, else all of them). */
  threads: number;
}

/**
 * The scheme's job kinds seen in POOL.keepMs that book more than their line (BESIDE). Sized as sizeOfKind without its cap
 * (`steady`: each kind's profile's steady level on that OS, #2672). A kind's lenders are the machines lending the scheme CI that run its OS (read now from its agents,
 * or offline, when its OS isn't read, `ran`: what it ran before) and link it, PCs before VMs as place() has them. A desktop job is
 * left out: it holds a VM's screen alone whatever its size. So is a test file's proof (#2961): its size is its file's 10 copies at once, which no one can split.
 */
export function oversizeOf(scheme: { id: number; name: string; rust?: boolean; tools?: readonly ToolId[] }, kinds: Iterable<[string, PoolKind]>, steady: (repo: string, name: string, os: Os) => number | null | undefined, ran: ReadonlyMap<number, ReadonlySet<Os>>, machines: readonly PoolPc[], now: number): Oversize[] {
  const lent = machines.filter((m) => m.schemes.includes(scheme.id));
  const out: Oversize[] = [];
  for (const [, kind] of kinds) {
    if (kind.scheme !== scheme.id || now - kind.last > POOL.keepMs || namesFile(kind.name)) continue;
    const needs = needsOf(kind.labels, scheme.name, scheme.rust, scheme.tools);
    if (needs.only !== undefined || needs.os === null || needs.session) continue;
    const os = needs.os;
    const can = lent.filter((m) => (m.hosts.length > 0 ? m.os.includes(os) : !!ran.get(m.id)?.has(os)) && links(m, needs));
    const lenders = pcsFirst(can, { screen: false, vm: isTestVm, holds: () => true }).can;
    if (!lenders.length) continue;
    const threads = (m: PoolPc) => m.cap ?? m.limit;
    // Its CI room as the placer counts a PC's (most), less what its owner keeps; the steady share, not a busy owner's
    // (m.share), which comes and goes and would open the problem again, and wake the Taskmaster, each time.
    const room = (m: PoolPc) => Math.floor(threads(m) * POOL.pcShare) - (m.keep ?? 0);
    const small = lenders.reduce((a, b) => (room(b) < room(a) ? b : a));
    const line = Math.max(1, Math.floor(room(small) / BESIDE));
    const size = sizeOfKind(needs.size, steady(kind.repo, kind.name, os));
    if (size > line) out.push({ job: kind.name, size, line, machine: small.name, threads: threads(small) });
  }
  return out.sort((a, b) => a.job.localeCompare(b.job));
}
