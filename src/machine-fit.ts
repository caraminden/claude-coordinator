// Can this machine take this job now (#2515; Cara, 2026-11-28, "Machine can-take-this-job" on #2317's card): the one
// answer every placer reads before it starts new work on a person's PC, with the reason people see. Pure: callers hand
// it the machine's facts. Room is not here: the scheduler's place() (src/scheduler.ts) owns it, and this fills its
// Place.off. Roles and lends are lendsRole's (src/machine-roles.ts). Nothing running is touched by a "no".
import { type OwnerUse, offWords } from './owner-busy.ts';

/** The kinds of new work a machine is asked to start. */
export type FitKind = 'ci' | 'build' | 'gpu' | 'screen';

export interface MachineFacts {
  /** Its removal began (src/machine-away.ts): it takes no new work of any kind while its copies are cleared. */
  removing: boolean;
  /** Its agents connected now: the machine agent, a runner agent (either OS). Left out: not connected. */
  links: { agent?: boolean; runner?: boolean };
  /** Its owner's Pause, lending manners and busy spell (src/owner-busy.ts): they hold new CI jobs and builds. */
  use?: OwnerUse | null;
  /** The machine's own jobs Pause (its Jobs settings): it holds new GPU jobs. */
  jobsPaused?: boolean;
  /** Its GPU jobs role failed its Set up (src/machine-roles.ts setupFailed): new GPU jobs wait for a green one. */
  setupFailed?: boolean;
}

/** The agent a kind runs through: CI through a runner agent, the rest through the machine agent. */
const LINK: Record<FitKind, keyof MachineFacts['links']> = { ci: 'runner', build: 'agent', gpu: 'agent', screen: 'agent' };

/**
 * Why the machine starts no new job of `kind` now, after its name ("is being removed", "is offline", "is paused until
 * 6 PM PST"), or null when it may. No kind: the machine as a whole place (removal, then its machine agent). Being removed
 * comes first, then offline, then that kind's own holds; a GPU job's Run now passing lending hours stays its placer's.
 */
export function machineOff(f: MachineFacts, kind?: FitKind): string | null {
  if (f.removing) return 'is being removed';
  // A test box Citadel shut down is offline because of it, so that is the reason people read.
  if (f.use?.box) return `is ${f.use.box}`;
  if (!f.links[kind ? LINK[kind] : 'agent']) return 'is offline';
  if ((kind === 'ci' || kind === 'build') && f.use) return offWords(f.use);
  if (kind === 'gpu' && f.jobsPaused) return 'has its jobs paused';
  if (kind === 'gpu' && f.setupFailed) return 'failed its GPU Set up';
  return null;
}
