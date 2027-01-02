// citadel-cloud's pick of where a step runs (#2200, ADR 0042), on its own so the server can ask it too (Plot 13 S6,
// src/sched-outside.ts stepPick) without reaching cloud-helper.ts's blocking calls. Pure: it imports nothing.

/** What the pick reads of a step: a command (`run`) or a brief, and the files it brings back. */
export interface StepJob {
  kind: 'run' | 'brief';
  files: readonly string[];
}

/** Where a step runs (ADR 0042, Cara's four priorities and her pick "Helper checks first", 2026-11-27). */
export type Place = 'machine' | 'github' | 'cloud' | 'home';
/** What the pick reads. `slower`: the cloud's runs of this command over perigee's (medians), null with none of either. */
export interface Facts {
  on: boolean;
  machine: boolean;
  workflow: boolean;
  public: boolean;
  slower: number | null;
}
/** A cloud session this many times slower than home is "WAY slower" (priority 3). */
export const SLOWER = 3;

/**
 * Cara's order: a PC lending the scheme CI with room and nothing time-sensitive waiting (1 and 2: off perigee, no overload);
 * GitHub's free runners on a public repo (4: no session when they'd do); a cloud session unless its runs of this command were
 * WAY slower (3); else perigee's own small slot. A command that brings files back skips the CI places, which return only
 * output. A brief needs a model, so it's a cloud session or a Grunt at home.
 */
export function pickPlace(f: Facts, job: StepJob): { place: Place; why: string } {
  const off = 'cloud helpers are off';
  if (job.kind === 'brief') return f.on ? { place: 'cloud', why: 'a brief runs in a cloud session' } : { place: 'home', why: off };
  if (!f.on) return { place: 'home', why: off };
  const ci = f.workflow && !job.files.length;
  if (ci && f.machine) return { place: 'machine', why: 'a machine lending this scheme CI has room, with no ship or CI waiting there' };
  if (ci && f.public) return { place: 'github', why: "this repo is public, so GitHub's own runners take it free" };
  if (!(f.slower !== null && f.slower >= SLOWER)) return { place: 'cloud', why: "no machine has room and GitHub can't take it" };
  return { place: 'home', why: `its cloud runs took ${f.slower?.toFixed(1)}× its runs here` };
}

/** A whole run's record (#2667), sent with its end: where it ran, the place it fell back from, its seconds, its plan-usage estimate. */
export interface StepRan {
  /** Where it ran in the end; null: it didn't run (a brief left for a Grunt). */
  place: Place | null;
  /** The place it was sent first and fell back from, or null. */
  from: Place | null;
  /** Why it fell back, or was never sent to the cloud (run at home, or left for a Grunt); null when it ran where it was sent. */
  why: string | null;
  seconds: number;
  /** An estimate in dollars of the sender's plan usage (a cloud session's), or null when it used none. */
  cost: number | null;
  /** The command as citadel-heavy's history names it, or "a brief". */
  what: string;
}

/** What citadel-cloud tells the server of a step: what only it can see (its tree's workflow, its runs' history). */
export interface StepAsk {
  kind: 'run' | 'brief';
  /** How many --files it brings back. */
  files: number;
  /** The repo has .github/workflows/citadel-heavy.yml. */
  workflow: boolean;
  /** That workflow takes the `runner` input GitHub's runners need. */
  runnerInput: boolean;
  /** The cloud's runs of this command over perigee's (cloud-helper.ts slower), null with none. */
  slower: number | null;
  /** The command as citadel-heavy names it, or "a brief". */
  what: string;
}
