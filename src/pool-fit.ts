// The runner pool's side of the profile model (#2543, Z3 of specs/ci-sizing-from-profiles.md): a lent PC as fits()
// (src/job-profile.ts) asks of it, from the pool's readings. Pure; the placing is src/pool-place.ts place() and
// src/scheduler.ts tryTier, which each ask fits() once for every PC lending CI (a test-box VM never: #2672).
import type { GhRun } from './gh-bodies.ts';
import { type FitPlace, type FitRunning, levelAt, type Profile, PROFILE, steadyOf, steadyOn } from './job-profile.ts';
import type { Os, PoolPc } from './pool-place.ts';

/** The OS of a pool runner's slot from its name (`pool-m<machine>-w<slot>-` or `-l<slot>-`); null: not a pool runner's. */
export const osOfRunner = (runner: string | null | undefined): Os | null => {
  const m = /^pool-m\d+-([wl])\d+-/i.exec(runner ?? '');
  return m ? (m[1].toLowerCase() === 'l' ? 'linux' : 'windows') : null;
};

const TEST_FILE = /[\w./-]+\.test\.[cm]?[jt]sx?\b/g;

/**
 * A job's name as the pool keys what its kind measured (#2961): with the test file its run is for, when the run was started by
 * hand and its title names just one ("flake-proof test/x.test.ts"). Every such job has one name in the workflow, and on
 * Dec 24, 2026 four proofs waited up to 19 h booked at the heaviest file's memory. A push's title is a commit's words, so never read.
 */
export function jobNameOf(name: string, run: Pick<GhRun, 'event' | 'display_title'>): string {
  const files = new Set(run.event === 'workflow_dispatch' ? run.display_title?.match(TEST_FILE) : []);
  return files.size === 1 ? `${name} ${[...files][0]}` : name;
}

/** Whether a kind's name carries its run's test file (jobNameOf). */
export const namesFile = (name: string): boolean => / [\w./-]+\.test\.[cm]?[jt]sx?$/.test(name);

/** Whether a job is a flake proof (flake-proof.yml's one job, with or without its file). It waits for room in quiet, up to GitHub's 24 h (#2961). */
export const isProof = (name: string): boolean => name === 'proof' || (name.startsWith('proof ') && namesFile(name));

/**
 * What a test file's job counts for before a run of it was measured (#2961): 12 threads, the size flake-proof.yml is cut to, and
 * 26 GB. Of the 8 files proved by Dec 24, 2026, 6 peaked under 11 GB and the heaviest at about 45: 26 is the least that
 * one as heavy still stays inside cara-desktop's memory, its overrun held by the tenth a PC keeps free (19 of 190 GB).
 * 20 minutes long: levelAt fades a run's last 8, and the heavy ones took up to 12.
 */
const FILE_START: Profile = { runs: [Array(40).fill(12)], steady: 12, peak: 12, burstSec: 0, burstAt: 0, memGb: 26, guess: true };

/** Steps a file's traced run must last to count alone: the shortest whole proof traced took 4 (117 s), one cancelled in its setup fewer. */
const FILE_RUN_STEPS = 4;

/**
 * A kind's profile: its own runs', else none (it counts at its labels' size). One named by a test file has the start above until
 * a run of it lasted FILE_RUN_STEPS: a proof cancelled while it set up would book the next ten copies at half a GB.
 * shortcut: a file whose whole proof takes under 90 s keeps the start for good; tell a finished run from a cancelled one if one waits for that.
 */
export const profileFor = (own: Profile | undefined, name: string): Profile | null => (!namesFile(name) || own?.runs.some((r) => r.length >= FILE_RUN_STEPS) ? (own ?? null) : { ...FILE_START, memGb: Math.max(FILE_START.memGb!, own?.memGb ?? 0) });

const GB = 1024 ** 3;

/**
 * A PC as fits() asks of it (spec section 5): its own use is the whole PC's less what its CI runners read, a Windows slot
 * times its correction `k`; `pcShare` where its owner's being busy doesn't narrow it. Its memory (#2544) is its newest
 * reading's, CI's the runners' trees; its owner's kept threads (`keep`) come off both lines. `guests`: the threads its test
 * VMs' CI reads (guestsOf), CI's too. Null with no fresh reading.
 */
export function fitPlaceOf(pc: Pick<PoolPc, 'pc' | 'cpu' | 'share' | 'limit' | 'mem' | 'keep'> & Partial<Pick<PoolPc, 'id'>>, k: number, now: number, pcShare: number, guests = 0): FitPlace | null {
  if (!pc.pc) return null;
  const ci = (pc.cpu ?? []).reduce((a, r) => a + r.threads * (r.os === 'windows' ? k : 1), guests);
  const mem = pc.mem && pc.mem.total > 0 ? { total: pc.mem.total / GB, used: (pc.mem.total - pc.mem.free) / GB, ci: (pc.cpu ?? []).reduce((a, r) => a + (r.mem ?? 0), 0) / GB } : undefined;
  return { ...(pc.id === undefined ? {} : { id: pc.id }), threads: pc.pc.threads, share: pc.share ?? pcShare, used: pc.pc.used, ci, limit: pc.limit, now, ...(pc.keep ? { keep: pc.keep } : {}), ...(mem ? { mem } : {}) };
}

/** A PC's test VMs for guestsOf: each one's id and the threads the whole VM reads now. */
export type GuestVm = { id: number; used: number };
export const vmsOf = (pc: Pick<PoolPc, 'id'>, pcs: readonly Pick<PoolPc, 'id' | 'host' | 'pc'>[]): GuestVm[] => pcs.filter((v) => v.host === pc.id).map((v) => ({ id: v.id, used: v.pc?.used ?? 0 }));

/**
 * A PC's test VMs as fits() counts them (#2543, 2026-12-01: Peek's `test` started beside three VM jobs the model read
 * as "0 of 200 draws", and the PC read 99%): the jobs running in them count ahead on the PC like its own, and a VM
 * running some reads as CI's use, not the PC's own, up to those jobs' steady levels: so counting them never leaves the
 * PC with more room than its reading alone did. A VM running none stays the PC's own use, as the spec has it.
 * shortcut: a VM job's memory (its kind's measured one since #2825, else the guess) is counted on top of the VM's own, which holds it already; upgrade when a job waits for memory on a PC over it.
 */
export function guestsOf(vms: readonly GuestVm[], on: (machine: number) => readonly FitRunning[]): { running: FitRunning[]; ci: number } {
  const out = { running: [] as FitRunning[], ci: 0 };
  for (const vm of vms) {
    const jobs = on(vm.id);
    out.running.push(...jobs);
    out.ci += Math.min(
      vm.used,
      jobs.reduce((a, j) => a + steadyOf(j), 0),
    );
  }
  return out;
}

/** The room the model's steady line leaves on a PC, for its card: its share less its own use and its jobs' levels (levelAt, as fits() counts them), within CI's limit, in tenths of a thread. */
export function modelFree(f: { place: FitPlace; running: readonly FitRunning[] } | undefined): number {
  if (!f) return 0;
  const share = Math.max(0, f.place.share * f.place.threads - (f.place.keep ?? 0));
  const ci = f.running.reduce((a, r) => a + Math.min(share, levelAt(r, Math.max(0, Math.floor((f.place.now - r.startedAt) / PROFILE.stepMs)), f.place.id)), 0);
  // The owner's CI limit counts each job's whole-run level, as fits() does.
  const running = f.running.reduce((a, r) => a + Math.min(share, steadyOn(r, f.place.id)), 0);
  return Math.round(Math.max(0, Math.min(share - Math.max(0, f.place.used - f.place.ci) - ci, (f.place.limit ?? Infinity) - running)) * 10) / 10;
}
