// Standby runners (#2639, the shared folder's specs/runner-pool-github-fallback.md, section 5): while the runner pool's
// backup says GitHub's run lists are wrong (src/pool-backup.ts), each shared-label set that ran a job in the last day keeps
// one idle runner on a machine with room, so a job nobody in Citadel started (a person's push, a PR, a schedule) is still
// taken straight from GitHub's queue. Cara, 2026-12-02: "Make sure we build it so that it only spins up when we notice an
// issue and is not causing problems or using resources when github is fine". So nothing here runs while the backup is off:
// the pool asks for standby jobs only while it's on, and stops every idle standby the first look it's off.
//   - A standby is a job in the pool's line, last (line() in src/pool-place.ts), sized as its set's biggest usual job, and
//     placed only where that room is free, through the scheduler's gate like any CI job.
//   - It gives way: a job the pool sees that would start if the idle standbys' room were free stops them (giveWay()).
//   - Its runner's name carries its idle limit (standbyTag()), which the runner agent reads (public/runner-agent.mjs
//     idleOf()); an agent from before it reaps it at 2 minutes and the pool places another.
import { swapKey, type Placed, type PoolJob } from './pool-place.ts';

export const STANDBY = {
  /** A set that ran a job this recently is active. */
  activeMs: 24 * 3_600_000,
  /** At most this many standbys in all, one per set. */
  most: 8,
  /** Minutes a standby runner waits for a job before its agent stops it (an ordinary pool runner: 2). */
  idleMin: 15,
};

/** A job kind the pool has seen, as RunnerPool keeps it. */
export interface SeenKind {
  repo: string;
  name: string;
  scheme: number;
  labels: readonly string[];
  last: number;
}

/** One shared-label set: its swap key (swapKey()), its labels and the job names that ran with them. */
export interface StandbySet {
  key: string;
  repo: string;
  scheme: number;
  labels: string[];
  names: string[];
  last: number;
}

/** A label that pins a job to one runner: the kit's per-job label, or a proof job's machine. No standby can take it. */
const pinned = (l: string) => /^job-/i.test(l) || /^proof-pc-\d+$/i.test(l);

/** The active shared-label sets, newest first, STANDBY.most at most. */
export function standbySets(kinds: Iterable<SeenKind>, now: number): StandbySet[] {
  const sets = new Map<string, StandbySet>();
  for (const k of kinds) {
    if (now - k.last > STANDBY.activeMs || !k.labels.length || k.labels.some(pinned)) continue;
    const key = swapKey(k.repo, k.labels);
    const s = sets.get(key);
    if (!s) sets.set(key, { key, repo: k.repo.toLowerCase(), scheme: k.scheme, labels: [...k.labels], names: [k.name], last: k.last });
    else {
      if (!s.names.includes(k.name)) s.names.push(k.name);
      s.last = Math.max(s.last, k.last);
    }
  }
  return [...sets.values()].sort((a, b) => b.last - a.last || (a.key < b.key ? -1 : 1)).slice(0, STANDBY.most);
}

/** A set's job id in the line: negative, so it never meets a GitHub job's, and the same every look. */
export function standbyId(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return -((h >>> 0) % 1_000_000_000) - 1;
}

/** A standby runner's name tag, after its slot prefix: `i<idle minutes>s<start time>`, within POOL_NAME's 20 characters. */
export const standbyTag = (now: number, idleMin = STANDBY.idleMin) => `i${idleMin}s${Math.floor(now).toString(36)}`;

/**
 * The standbys an idle standby's room is wanted for: each job that waits in `placed` (the look's line) but starts in `freed`
 * (the same line placed with the idle standbys' room free) stops standbys on that machine, biggest first, until its need is met.
 */
export function giveWay(placed: readonly Placed[], freed: readonly Placed[], idle: readonly { name: string; machine: number; size: number }[]): string[] {
  const waited = new Set(placed.filter((p) => p.machine === null && !p.job.standby).map((p) => `${p.job.repo}#${p.job.id}`));
  const left = new Map<number, { name: string; size: number }[]>();
  for (const r of [...idle].sort((a, b) => b.size - a.size)) left.set(r.machine, [...(left.get(r.machine) ?? []), r]);
  const stop: string[] = [];
  for (const p of freed) {
    if (p.machine === null || p.job.standby || !waited.has(`${p.job.repo}#${p.job.id}`)) continue;
    const on = left.get(p.machine) ?? [];
    let need = p.size ?? p.job.needs.size;
    while (need > 0 && on.length) {
      const r = on.shift()!;
      stop.push(r.name);
      need -= r.size;
    }
  }
  return stop;
}

/** What a standby of the set is called where a job's name goes. */
export const standbyName = (set: Pick<StandbySet, 'labels'>): string => `standby for ${set.labels.join(', ')}`;

/**
 * A set's standby as a job in the line: last, and never held for (its `since` is the look's). `gen` counts the set's
 * standbys that have ended, so each gets its own id and the scheduler's books a row of its own, ended with it.
 */
export function standbyJob(set: StandbySet, needs: PoolJob['needs'], now: number, gen = 0): PoolJob {
  return { repo: set.repo, id: standbyId(gen ? `${set.key}#${gen}` : set.key), run: 0, name: standbyName(set), scheme: set.scheme, ship: false, first: false, since: now, needs, standby: set.key };
}
