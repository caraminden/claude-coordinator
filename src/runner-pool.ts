// One runner pool (Build 11, specs/one-runner-pool.md): Citadel sees every scheme's waiting CI jobs and places each on a
// machine that lends that scheme CI, can run it and has its room now. Piece P1 only watches: it keeps the books of every
// job it sees (the pool_jobs table), puts the waiting ones in line and says where it would start each ("would start X on
// Y"); nothing on any PC changes. P3 starts runners from the same placing; since P7 (#2426) every scheme's CI jobs are the
// pool's, with no standing runners and no per-scheme switch.
//   - The line (Cara, 2026-11-27, #2264's card, Q2: "Citadel's ships first", "But dont make other schemes or even
//     non-ships wait too long, let them take turns, just prio ships and citadel"): Citadel's ships, then other schemes'
//     ships oldest first, then everything else, the scheme that has waited longest since its last start next. Every
//     MOVE_UP_MS a job has waited moves it up one step.
//   - Room (Cara, 2026-11-27: "if a machine doesnt have room, we can wait and load balance, not run the job starved"): a
//     job starts only where its size is free; a big job that has waited BIG_HOLD_MS holds the machine it waits for, so
//     smaller, later jobs stop starting there.
//   - The one thing GitHub decides: a runner made for job A may take job B of the same repo (P0, #2266). settle() keeps
//     the books by the job each runner really took.
// Pure but for RunnerPool, which reads ShipWatch's look (src/ci-ships.ts) and the store.
import type { SchedGate } from './sched-gate.ts';
import { type Fit, type FitJob, type FitPlace, type FitRunning, fits as modelFits, type Profile, steadyOf, type TraceSample, traceOf, waitWords } from './job-profile.ts';
import type { OwnerUse } from './owner-busy.ts';
import { runnerLabel } from './ci-runner.ts';
import { HEAVY_SIZES, heavyKind } from './heavy-place.ts';
import { COST, rank } from './machine-balancer.ts';
import type { PoolSight } from './ci-ships.ts';
import type { PoolLook, PoolRow, PoolTries } from './db/runner-pool.ts';
import { type FallbackLook, links, machineReasons, noMachine } from './runner-fallback.ts';
import { poolName, slotPrefix, MAX_SLOTS, type SlotReport } from './runner-slots.ts';

/** The pool's numbers, in one place: starting values (#2264), changed only here. */
export const POOL = {
  /** How often ShipWatch looks at every repo's runs (src/ci-ships.ts SHIP_POLL_MS). */
  pollMs: 15_000,
  /** Each this long a job has waited moves it up one step in the line. */
  moveUpMs: 10 * 60_000,
  /** A job too big for the room that opens up holds its machine after this long. */
  bigHoldMs: 2 * 60_000,
  /**
   * The one bound on a job missing its room by a little of the PC's own use (#2484; Peek's desktop jobs waited 93 minutes
   * beside two idle VMs, 2026-11-29, at "needs 4 threads, 3.9 free"). A PC's measured use counts in whole threads, rounded,
   * here and in the scheduler; and for a job that has waited `afterMs`, some of the PC's own use (never other jobs' room,
   * never past CI's limit there) counts as free: a thread for each `per` of the PC's share and no more than one for each
   * `ofJob` threads the job needs, both rounded up (slackOf). Sized by the PC and the job, after 3 minutes, not 1 thread
   * after 10 (#2530): a 32-thread desktop's own use moves by 2 or 3 threads look to look, so Peek's 16-thread build missed
   * its share by that much run after run, and each waiting run held the next one in its workflow's concurrency group.
   * Nothing is forgiven while the PC's owner is busy (the narrower share is their ask to run fewer jobs, #2275) or while
   * the PC is past its share already. So the PC goes at most a tenth of its share past it, rounded up to a whole thread
   * (14 of a 16-thread laptop's threads, 28 of a 32-thread desktop's), and a small job gets the 1 thread it always did.
   */
  ownSlack: { afterMs: 3 * 60_000, per: 10, ofJob: 4 },
  /** A runner the pool started that took no job in this long is stopped and removed (P3 acts on it). */
  reapMs: 2 * 60_000,
  /** A pool runner neither said to have taken a job nor seen on one in this long is forgotten: the agent's reaper stopped it at reapMs. */
  forgetMs: 3 * 60_000,
  /** A runner that took a job but was never seen on it (its job too short to be read running, or its `ended` lost) is forgotten after this. */
  tookMs: 10 * 60_000,
  /**
   * A job's runner names are kept this long after its newest start once the job has ended (#2364): longer than any runner
   * that took another job could still be running it, so its name and its cleanup are both done with.
   */
  namesMs: 24 * 3_600_000,
  /** Where an open job's runner count starts when none was kept for it: no job gets near this many starts (at most one a minute). */
  unkeptTries: 500,
  /** A job whose runner didn't start is tried again after this long. */
  startAgainMs: 60_000,
  /** A machine that refused this many starts in a row no longer counts as able for CI health (#2320). */
  refusedAfter: 3,
  /**
   * On a machine switched on to the scheduler, a scheme whose starts there were refused POOL.refusedAfter times in a row
   * sends none there for this long, then tries one (Cara, 2026-11-29, "Yes, per scheme and machine", #2440).
   */
  badSlotMs: 15 * 60_000,
  /** A running run's jobs are read again at least this often when GitHub says the run didn't change (API budget, P0). */
  runningMs: 60_000,
  /** An ended job's row is kept this long, then pruned (once a day). */
  keepMs: 7 * 86_400_000,
  /** Threads a job counts as: a plain CI job, and a heavy kind by its `citadel-heavy-<kind>` label (an unknown kind as a build). */
  sizes: { ci: COST.ci, heavy: HEAVY_SIZES as Readonly<Record<string, number>>, heavyUnknown: HEAVY_SIZES.apk },
  /**
   * A job kind's (repo and job name) learned size (#2333): this percentile of what its last `runs` runs used (less its stale
   * peaks, `stale`: countedRuns, #2406), each run's
   * own figure the same percentile of its runner's samples (learnedSize). The books keep each kind's last `runs` past keepMs.
   * A run with fewer than `samples` samples is not measured (its books' cores stay empty): on 2026-11-30 a 30-second ToC
   * flake, one 0.8-thread sample and its kind's only run, booked the next three at 1 thread and one ran at 21.4 (#2526).
   * Counted by samples, not time, so a long job a restart caught near its end isn't sized by its last one or two.
   */
  measure: { runs: 10, pct: 0.9, stale: { after: 5, over: 1.5 }, samples: 3 },
  /** A run no GitHub list has named this long is no longer read on its own (src/ci-ships.ts dropped(), #2386): the lists' gap lasts a look. */
  droppedMs: 10 * 60_000,
  /** A running job no runner sample has shown yet counts by its books on top of the measure this long: 3 of the agent's 30 s samples. */
  unseenMs: 90_000,
  /**
   * A new job starts on a machine only while the whole PC's measured CPU (its own programs, its VMs and CI) stays under this
   * share of its threads (#2333): on 2026-11-25 Peek's suites ran clean with its Windows CPU at 53-71% and slow at 82-97%
   * (src/ci-numbers.ts BUSY_PC), and on 2026-11-28 13:40-14:30 PST ToC's jobs started into a PC at 100%.
   */
  pcShare: 0.8,
  /** ...by the most it read over this long (the agent samples every 30 s), so one quiet sample in a busy stretch opens no room. */
  pcWindowMs: 60_000,
  /**
   * Idle booked room (#2536; Cara, 2026-11-30 17:47 PST, "Are we counting how busy a PC is wrong?": Task Manager read
   * cara-desktop at 12% while 17- and 4-thread bookings of jobs measuring 1 to 4 threads held CI's room, and Peek's
   * 17-thread build waited at "0 free"). The books of CI jobs that have run `afterMs` or longer count, for room, at no more
   * than the most the whole PC read over that time: the gap is free for the next job (reclaimOf). The whole PC's reading,
   * not the runners', so a runner that reads low on Windows (#2521: its slots 20-30 points under the PC) frees nothing it
   * really uses. Bounded: at most the PC's threads past its share (7 of a 32-thread PC's) and past CI's limit there, so if
   * every such job bursts back to its books at once with the new one, CI's books are within the PC's threads; none while
   * its owner is busy. A PC lending CI all its threads (cara-desktop with no CI cap) reclaims nothing: its books may fill it already.
   */
  reclaim: { afterMs: 3 * 60_000 },
} as const;

/**
 * Citadel's disk on a lent PC (friends' PCs F3; Cara, 2026-11-29, picked "Good-guest limits"): starting values, changed only
 * here. The runner agent measures its pool folder (every slot, its tool homes, the runner copy) every 30 minutes and deletes
 * slots to these numbers, which Citadel sends it (src/machines.ts sendDisk): a slot unused `unusedDays` goes, and over the cap
 * the coldest go first, never one in use (public/runner-agent.mjs DiskBudget).
 */
export const DISK = {
  /**
   * The owner's `disk_gb` cap on the CI role when they set none (#2528; Cara, 2026-11-30: "how can we increase the default so
   * this doesnt happen in the future?"): what Citadel needs there, every pool's fullest of the last 14 days (CiLoad.poolPeak:
   * each scheme's slots at their size) times `headroom`, plus the minion worker's own cap, at least the lesser of `capGb`
   * and `share` of the drive, but never over `maxShare` of it or past leaving `minFreeGb` free.
   */
  capGb: 60,
  share: 0.15,
  headroom: 1.25,
  maxShare: 0.3,
  /** The pool starts nothing on a PC with less free than this on the drive its runner agent sits on. */
  minFreeGb: 20,
  /** A slot folder no job used for this long is deleted. */
  unusedDays: 14,
} as const;

const GB = 1e9;

/** Citadel's disk on one PC, for the gate and the CI card: what its agents measured and the cap it is held to. */
export interface DiskUse {
  /** Bytes free on the drive the runner agent sits on (Windows' when it has both); null: not measured. */
  free: number | null;
  /** Everything Citadel keeps there, in GB: each OS's pool folder and the minion worker's disk; null: nothing measured yet. */
  used_gb: number | null;
  /** The owner's disk_gb cap, or diskCap's default; null: the drive's size isn't known yet. */
  cap_gb: number | null;
  /** The owner typed cap_gb (on the CI role's "Disk, all of Citadel"); false: diskCap's default. */
  cap_own?: boolean;
  /** Slot folders its runner agents deleted in the last day for the cap, newest first (#2528). */
  cut?: { folder: string; gb: number; at: number }[];
}

/**
 * The cap Citadel's files are held to: the owner's own, else DISK's default (null: no drive size yet). `fit`: what Citadel
 * needs there (need_gb), keeps (used_gb) and the drive's free bytes; left out, the default is its floor.
 */
export function diskCap(owner: number | undefined, driveBytes: number | null, fit?: { need_gb: number; used_gb: number; free: number | null }): number | null {
  if (owner !== undefined) return owner;
  if (!driveBytes) return null;
  const floor = Math.min(DISK.capGb, Math.floor((driveBytes * DISK.share) / GB));
  if (!fit) return floor;
  const ceiling = Math.min((driveBytes * DISK.maxShare) / GB, fit.free === null ? Infinity : fit.used_gb + fit.free / GB - DISK.minFreeGb);
  // The ceilings win over the floor too: on a nearly full drive Citadel gives back slot folders until DISK.minFreeGb is free.
  return Math.max(0, Math.floor(Math.min(Math.max(floor, Math.ceil(fit.need_gb)), ceiling)));
}

/** Why the pool starts nothing on a PC for its disk, after `${name} `, or null: free space measured under DISK.minFreeGb. */
export function lowDisk(free: number | null | undefined): string | null {
  if (free == null || free >= DISK.minFreeGb * GB) return null;
  return `has only ${Math.floor(free / GB)} GB free on disk (CI starts nothing under ${DISK.minFreeGb} GB)`;
}

type DiskSample = { disk_free: number | null; disk_total: number | null; pool_bytes?: number | null; pool_cut?: { folder: string; bytes: number; at: number }[] };

/** What one PC's agents last said about disk: each OS's runner agent's newest sample, and its minion worker's own measure. */
export interface DiskSaid {
  windows: DiskSample | null;
  linux: DiskSample | null;
  worker_gb: number | null;
  /** The disk cap the worker holds itself to (src/worker-join.ts diskCapGb): it may grow to it, so the default leaves it that. */
  worker_cap_gb?: number | null;
  /** Each OS's pool folder at its fullest these 14 days (src/ci-load.ts poolPeak), in bytes. */
  peaks?: { windows: number | null; linux: number | null };
}

/** One PC's DiskUse: the drive Windows' agent sits on when it has one (WSL's own disk reads as its virtual size), every pool folder and the worker. */
export function diskUse(said: DiskSaid, ownerCap: number | undefined): DiskUse {
  const drive = said.windows ?? said.linux;
  const parts = [said.windows?.pool_bytes, said.linux?.pool_bytes].filter((b): b is number => typeof b === 'number').map((b) => b / GB);
  if (said.worker_gb !== null) parts.push(said.worker_gb);
  const used_gb = parts.length ? Math.round(parts.reduce((a, b) => a + b, 0) * 10) / 10 : null;
  const pools = (['windows', 'linux'] as const).map((os) => Math.max(said[os]?.pool_bytes ?? 0, said.peaks?.[os] ?? 0) / GB).reduce((a, b) => a + b, 0);
  const need_gb = pools * DISK.headroom + Math.max(said.worker_gb ?? 0, said.worker_cap_gb ?? 0);
  const free = drive?.disk_free ?? null;
  const cut = [said.windows, said.linux].flatMap((s) => s?.pool_cut ?? []).map((c) => ({ folder: c.folder, gb: Math.round(c.bytes / 1e8) / 10, at: c.at }));
  return {
    free,
    used_gb,
    cap_gb: diskCap(ownerCap, drive?.disk_total ?? null, need_gb > 0 ? { need_gb, used_gb: used_gb ?? 0, free } : undefined),
    cap_own: ownerCap !== undefined,
    cut: cut.sort((a, b) => b.at - a.at),
  };
}

/** What Citadel tells one OS's runner agent (public/runner-agent.mjs DiskBudget): the cap, the GB everything else of Citadel's there holds, and the unused age. */
export function diskBudget(said: DiskSaid, ownerCap: number | undefined, os: Os): { cap_gb: number | null; other_gb: number; unused_days: number } {
  const use = diskUse(said, ownerCap);
  const own = (said[os]?.pool_bytes ?? 0) / GB;
  return { cap_gb: use.cap_gb, other_gb: Math.max(0, Math.round(((use.used_gb ?? 0) - own) * 10) / 10), unused_days: DISK.unusedDays };
}

/** One CI runner's CPU at its agent's newest sample (src/ci-load.ts runnerThreads), the pool's or any other. */
export interface RunnerCpu {
  os: Os;
  /** owner/name, lowercase; '' when its agent couldn't read it. */
  repo: string;
  name: string;
  /** Its folder: a pool slot's ends `<repo name>/slot-<n>`. */
  dir: string;
  /** Threads it used, on average since the sample before. */
  threads: number;
  /** Memory its whole tree held at the sample, in bytes (friends' PCs F5); left out: its agent sent none. */
  mem?: number;
  /** When the sample was taken (ms). */
  at: number;
}

/**
 * The sample of the runner a job ran on: a pool runner's by its slot's folder (the agent reads a folder's runner name
 * once, and a slot's next runner has another), any other runner's by name and repo (one PC's runners of two repos can
 * share a name).
 */
export function runnerCpuOf(runner: string, repo: string, cpu: readonly RunnerCpu[]): RunnerCpu | null {
  const slot = /^pool-m\d+-([wl])(\d+)-/i.exec(runner);
  const r = repo.toLowerCase();
  if (slot) {
    const os: Os = slot[1].toLowerCase() === 'l' ? 'linux' : 'windows';
    const tail = `${r.split('/').at(-1)}/slot-${slot[2]}`;
    return cpu.find((c) => c.os === os && c.dir.replaceAll('\\', '/').toLowerCase().endsWith(`/${tail}`)) ?? null;
  }
  return cpu.find((c) => c.name.toLowerCase() === runner.toLowerCase() && c.repo === r) ?? null;
}

/** The nearest-rank percentile `p` (0 to 1) of `xs`; null for none. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length))) - 1];
}

/**
 * The runs (newest first) a kind's size counts: all but the stale peaks, each a run over POOL.measure.stale.over times
 * everything the POOL.measure.stale.after or more runs since it measured (#2406, ToC's check): the kind takes fewer workers
 * now, and a size read from a quiet PC's whole room may never find that room again to be measured down. A few low runs
 * (cancelled, failed fast) are not enough, and neither is a cliff: ToC's capped runs read 2.2 to 12.2 threads, never
 * half of its old 20, which is how the first rule (twice every newer run) missed it.
 */
export function countedRuns(runs: readonly number[]): readonly number[] {
  let newer = 0;
  return runs.filter((r, i) => {
    const stale = i >= POOL.measure.stale.after && r > POOL.measure.stale.over * newer;
    if (!stale) newer = Math.max(newer, r);
    return !stale;
  });
}

/**
 * A job kind's size from its runs' figures (threads): the spec's number until one is measured. A Windows job never counts
 * under it (Windows misses short-lived processes, so a build reads low); none counts over the most CI may use on a machine
 * lending its scheme (`most`), since a size no machine fits would wait for ever and never be measured again.
 */
export function learnedSize(spec: number, runs: readonly number[], os: Os | null, most = Infinity): number {
  const p = percentile(countedRuns(runs), POOL.measure.pct);
  if (p === null) return spec;
  // A tenth over a whole thread is noise, not one more thread.
  const size = Math.max(os === 'windows' ? spec : 1, Math.ceil(p - 0.1));
  return Math.min(size, Math.max(spec, most));
}

export type Os = 'windows' | 'linux';

/** Which runner a label of the scheme asks for: `<slug>-ci-linux` a Linux one, `<slug>-ci` a Windows one (either with an old role suffix too); null for anything else. */
export function osOfLabel(schemeName: string, label: string): Os | null {
  const ci = runnerLabel(schemeName);
  if (!ci) return null;
  const m = new RegExp(`^${ci}(-linux)?(?:-(?:land|side|long|check))?$`).exec(label.toLowerCase());
  return m ? (m[1] ? 'linux' : 'windows') : null;
}

/** What a job needs of a machine, read from its labels (spec section 3, step 2): labels only describe the job now. */
export interface Needs {
  /** null: its labels name no Windows or Linux runner, so no machine is known to run it. */
  os: Os | null;
  /** A `<slug>-desktop` or `<slug>-perf` job runs inside a signed-in logon session (a test-box VM's). */
  session: boolean;
  size: number;
  /**
   * A plain Windows job of a scheme that builds Rust links with MSVC (Visual Studio Build Tools): it goes only where the
   * runner agent didn't report it missing (#2390). Left out: it needn't.
   */
  msvc?: true;
  /**
   * A `proof-pc-<machine id>` label (F9: .github/workflows/machine-proof.yml): a few-second proof that a PC just set up runs a
   * job. It runs only on that machine, first in line, and takes no room (it lasts seconds). Left out: an ordinary job.
   */
  only?: number;
}

/** The label a proof job names its machine by. */
export const proofLabel = (machine: number) => `proof-pc-${machine}`;

/** A job's needs from its labels and its scheme's name (`self-hosted` and case ignored); `rust`: its scheme builds Rust (server.ts: a Cargo.toml at its repo's root). */
export function needsOf(labels: readonly string[], schemeName: string, rust = false): Needs {
  const ls = labels.map((l) => l.toLowerCase()).filter((l) => l !== 'self-hosted');
  const kind = heavyKind(ls);
  const size = kind ? (POOL.sizes.heavy[kind.kind] ?? POOL.sizes.heavyUnknown) : POOL.sizes.ci;
  const ci = runnerLabel(schemeName);
  const slug = ci ? ci.replace(/-ci$/, '') : null;
  // A perf job draws the game in a window too (Delve's `delve-perf`, #2360: Cara, 2026-11-28, "if [it draws on my screen]
  // then we should suck it up and run on the VM"), so it runs in a test-box VM's session as a desktop job does.
  const session = !!slug && (ls.includes(`${slug}-desktop`) || ls.includes(`${slug}-perf`));
  let os: Os | null = session ? 'windows' : null;
  for (const l of ls) if (!os && l !== kind?.label) os = osOfLabel(schemeName, l);
  os ??= ls.includes('windows') ? 'windows' : ls.includes('linux') ? 'linux' : null;
  const proof = ls.map((l) => /^proof-pc-(\d+)$/.exec(l)).find(Boolean);
  if (proof) return { os, session: false, size: 1, only: Number(proof[1]) };
  // A desktop or perf job runs on a test-box VM, which builds nothing (#2363), so only plain jobs are held to it.
  return { os, session, size, ...(rust && os === 'windows' && !session ? { msvc: true as const } : {}) };
}

/** A job waiting for a runner, as the line sees it. */
export interface PoolJob {
  /** owner/name, lowercase. */
  repo: string;
  /** The job's id on GitHub. */
  id: number;
  run: number;
  name: string;
  scheme: number;
  /** A ship's run (a `land/` branch). */
  ship: boolean;
  /** The scheme whose ships go first (Citadel's own). */
  first: boolean;
  /** When it was queued (ms). */
  since: number;
  needs: Needs;
  /** The pool only watches (no `start`): placed to show where it would start, it takes no room and holds no machine. */
  watched?: boolean;
  /** The waiting jobs GitHub may hand its runner (swapSets()), biggest first, when there are others; `set` is its labels'. */
  swap?: { set: string; jobs: readonly { id: number; name: string; size: number }[] };
}

/** A machine that lends CI, as the placer sees it. */
export interface PoolMachine {
  id: number;
  name: string;
  /** Its owner's order (null: none, after every one with an order). */
  priority: number | null;
  os: readonly Os[];
  /** A test-box VM signed in on Windows, for `-desktop` and `-perf` jobs: never a person's own PC (#2305). */
  session: boolean;
  /** A test-box VM, signed in or not: a plain job keeps off it while a PC can run it (#2363). Left out: `session`. */
  vm?: boolean;
  /** The schemes its CI switch lends to. */
  schemes: readonly number[];
  /** Threads CI may use there at most: the owner's CI limit, less the minion turns running there. */
  limit: number;
  /** Threads free for CI now: `limit` less what CI uses there, booked (less what the PC left idle of it, reclaimOf) or measured, whichever is more. */
  free: number;
  /** P5: the owner's CI limit before minion turns take their share; a job within it waits for room there, never falls back. Left out: `limit`. */
  cap?: number;
  /** The whole PC's share new jobs stay under (POOL.pcShare of its threads); a job bigger than it needs only this much free, as a build does. Left out: not measured. */
  most?: number;
  /** The schemes of `desktop` whose desktop job is on a runner now, not still starting: only those are said to "already run" one (#2484). Left out: all of `desktop`. */
  onScreen?: readonly number[];
  /** `free` as a job that has waited POOL.ownSlack.afterMs sees it at most: up to `slack` threads of the PC's own use counted as free (#2484). Left out: `free`. */
  aged?: number;
  /** The most of its own use such a job counts as free: slackOf(most), none while its owner is busy (#2530). Left out: slackOf(most). */
  slack?: number;
  /** What `most` leaves once every CI job there ends (the owner's own use taken off it); a job needing more isn't held for, so a game can't freeze the small jobs behind it. Left out: not measured. */
  left?: number;
  /** Why it takes no new job now ("is offline", "is paused", P4's "Cara is in a game"); null: it may. */
  off: string | null;
  /** The schemes with a desktop job on its screen: one each at a time (#2362). Left out, none. */
  desktop?: readonly number[];
  /** A minion's Windows tools hold its screen (a machine switched on to the scheduler, Plot 13 S3): no desktop job goes there. */
  screenHeld?: boolean;
  /** Its Windows runner agent found MSVC (Visual Studio Build Tools' C++ tools) there; null or left out: it didn't say (#2390). */
  msvc?: boolean | null;
  /** Citadel's disk there (friends' PCs F3): free space under DISK.minFreeGb starts nothing; left out: not measured. */
  disk?: DiskUse | null;
  /**
   * Its owner switched its CI onto the profile model (Manners.profile, #2543): the PC as fits() asks of it, the CI jobs
   * there with their starts, and its allowed chance (its self-check's; left out, PROFILE.risk). With it, fits() alone
   * decides its CPU room: `free`, `aged`, `slack` and `left` are not read.
   */
  fit?: { place: FitPlace; running: readonly FitRunning[]; risk?: number };
}

/** A PC as fits() asks of it (spec section 5): its own use is the whole PC's less what its CI runners read, a Windows slot times its correction `k`. Null with no fresh reading. */
export function fitPlaceOf(pc: Pick<PoolPc, 'pc' | 'cpu' | 'share' | 'limit'>, k: number, now: number): FitPlace | null {
  if (!pc.pc) return null;
  const ci = (pc.cpu ?? []).reduce((a, r) => a + r.threads * (r.os === 'windows' ? k : 1), 0);
  return { threads: pc.pc.threads, share: pc.share ?? POOL.pcShare, used: pc.pc.used, ci, limit: pc.limit, now };
}

export interface Placed {
  job: PoolJob;
  /** 1 for the first in line. */
  place: number;
  /** 0 Citadel's ships, 1 other ships, 2 the rest, after moving up for its wait. */
  step: number;
  /** Where it starts now; null: it waits, and `why` says why. */
  machine: number | null;
  why: string | null;
  /** The room checked where it starts, which its runner books; `after`: the other job of its swap set that is for. */
  size?: number;
  after?: { id: number; name: string };
}

/** A runner's or job's swap set: its repo and labels. */
export const swapKey = (repo: string, labels: readonly string[]) => `${repo}|${labels.map((l) => l.toLowerCase()).sort()}`;

/**
 * GitHub hands a runner any waiting job of its repo its labels cover, not only its own (#2522), so place() sizes the n-th
 * runner of a label set on a machine as the n-th biggest of those jobs (#2541): whichever n GitHub hands them fit the room
 * checked. A job with a label of its own (the kit's per-job label) gets no set.
 */
export function swapSets(jobs: readonly PoolJob[], labelsOf: (j: PoolJob) => readonly string[]): void {
  const lower = new Map(jobs.map((j) => [j, labelsOf(j).map((l) => l.toLowerCase())]));
  for (const j of jobs) {
    const mine = new Set(lower.get(j));
    const may = j.needs.only === undefined ? jobs.filter((k) => k.repo === j.repo && k.needs.only === undefined && lower.get(k)!.every((l) => mine.has(l))) : [];
    if (may.length > 1) j.swap = { set: swapKey(j.repo, lower.get(j)!), jobs: may.map((k) => ({ id: k.id, name: k.name, size: k.needs.size })).sort((a, b) => b.size - a.size || a.id - b.id) };
  }
}

/**
 * The most threads of a PC's own use a job needing `need` there, having waited POOL.ownSlack.afterMs, counts as free: one
 * for each POOL.ownSlack.per of the PC's share `most` (1 where it isn't measured) and for each POOL.ownSlack.ofJob the job
 * needs, the smaller; none under a share narrower than the usual one (its owner is busy). Left out, `need` doesn't bound it.
 */
export function slackOf(most: number | undefined, need = Infinity, share: number = POOL.pcShare): number {
  if (share < POOL.pcShare) return 0;
  const pc = most !== undefined && Number.isFinite(most) ? Math.max(1, Math.ceil(most / POOL.ownSlack.per)) : 1;
  return Math.min(pc, Math.max(1, Math.ceil(need / POOL.ownSlack.ofJob)));
}

/**
 * Threads of CI's books on a measured PC that count as free (POOL.reclaim, #2536): `old`, the books of its CI jobs that have
 * run POOL.reclaim.afterMs or longer, less the most the whole PC read over that time (`peak`), at most its threads past its
 * share and past CI's `limit` there, so CI's books with the next job counted in full stay within the PC's threads (and
 * within `limit` and the share's headroom): a PC lending CI all its threads reclaims nothing. None while its owner is busy
 * (a share under the usual one) or with no reading.
 */
export function reclaimOf(old: number, peak: number | null | undefined, threads: number, limit: number, share: number = POOL.pcShare): number {
  if (peak == null || share < POOL.pcShare) return 0;
  return Math.max(0, Math.min(old - Math.ceil(peak), threads - Math.max(limit, Math.floor(threads * share))));
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A job's step: its kind's, less one each MOVE_UP_MS it has waited, never past the first. */
export function stepOf(job: Pick<PoolJob, 'ship' | 'first' | 'since'>, now: number): number {
  const base = job.ship ? (job.first ? 0 : 1) : 2;
  return Math.max(0, base - Math.floor(Math.max(0, now - job.since) / POOL.moveUpMs));
}

/**
 * The line: by step; ships (steps 0 and 1) oldest first; the rest taking turns between schemes, the one whose last
 * start is oldest (never: before any) next, each its own oldest job, and a scheme that goes moves to the back.
 */
export function line(jobs: readonly PoolJob[], now: number, lastStart: ReadonlyMap<number, number>): { job: PoolJob; step: number }[] {
  const old = (a: PoolJob, b: PoolJob) => a.since - b.since || a.id - b.id;
  const by = [0, 1, 2].map(() => [] as PoolJob[]);
  // A proof job is a few seconds on the one PC it names: ahead of every ship, so it never waits on one (F9).
  const proofs = jobs.filter((j) => j.needs.only !== undefined);
  for (const j of jobs) if (j.needs.only === undefined) by[stepOf(j, now)].push(j);
  const out = [...proofs.sort(old).map((job) => ({ job, step: 0 })), ...by[0].sort(old).map((job) => ({ job, step: 0 })), ...by[1].sort(old).map((job) => ({ job, step: 1 }))];
  const queues = new Map<number, PoolJob[]>();
  for (const j of by[2].sort(old)) (queues.get(j.scheme) ?? queues.set(j.scheme, []).get(j.scheme)!).push(j);
  // Each scheme's turn comes by its last start; its own oldest job breaks a tie (two never started).
  const turn = new Map([...queues.keys()].map((s) => [s, lastStart.get(s) ?? -Infinity]));
  let tick = now;
  while (queues.size) {
    const [s] = [...queues.keys()].sort((a, b) => turn.get(a)! - turn.get(b)! || old(queues.get(a)![0], queues.get(b)![0]));
    const q = queues.get(s)!;
    out.push({ job: q.shift()!, step: 2 });
    if (!q.length) queues.delete(s);
    turn.set(s, ++tick);
  }
  return out;
}

const OS_WORD: Record<Os, string> = { windows: 'Windows', linux: 'Linux' };

export interface PlaceIn {
  jobs: readonly PoolJob[];
  machines: readonly PoolMachine[];
  now: number;
  /** Each scheme's last start (ms), for taking turns. */
  lastStart: ReadonlyMap<number, number>;
  /** Each scheme's machine where its last job ran: its warm folder. */
  warm: ReadonlyMap<number, number>;
  /** The pool's runners not on a job yet, by `<machine>:<swap set>`: each holds one of its set's places on that machine. */
  runners?: ReadonlyMap<string, number>;
  /** A job's kind as fits() counts it, for the machines with `fit`: `as`, the job of its swap set its runner there is sized for. Left out, they place by `free` as the rest. */
  fitJob?(job: PoolJob, as?: { id: number; name: string; size: number }): FitJob;
}

/** Why a desktop job waits when this look gave its scheme's earlier desktop jobs the screens: they may be starting, or waiting for room themselves. */
export const SCREENS_AHEAD = "its scheme's desktop jobs ahead of it in line get the screen first";
/** Why a job in a run GitHub still lists as pending waits (#2364). */
const PENDING_WHY = "GitHub still has its run pending (its workflow's concurrency group holds it), so no runner can take it; it starts once GitHub starts the run";

/**
 * Where each job in line starts now, and why each other one waits. A job goes to a machine that lends its scheme CI, runs
 * its OS (and session), isn't off, and has its size free; among those the owner's order, then the warm one, then the most
 * room (rank()). Room is taken as jobs are placed. A job that has waited BIG_HOLD_MS without room holds the machine it
 * waits for: no later job starts there in this look.
 */
export function place(i: PlaceIn): Placed[] {
  const real = new Map(i.machines.map((m) => [m.id, m.free]));
  // A watched job is placed against the room as a watcher sees it, every job ahead of it taking some; only the pool's
  // own jobs take real room, so a watched one never keeps a pool job from starting.
  const seen = new Map(real);
  const held = new Map<number, PoolJob>();
  // `<machine>:<scheme>`: a screen a scheme's desktop job is on, so a second goes to another VM, this look's too.
  const screens = new Set(i.machines.flatMap((m) => (m.desktop ?? []).map((s) => `${m.id}:${s}`)));
  // The ones really on a screen now; the rest of `screens` is this look's own placing, which may yet not start (#2484).
  const running = new Set(i.machines.flatMap((m) => (m.onScreen ?? m.desktop ?? []).map((s) => `${m.id}:${s}`)));
  const name = (id: number) => i.machines.find((m) => m.id === id)?.name ?? `machine ${id}`;
  const runners = new Map(i.runners);
  // The CI jobs on each machine the model places on, this look's starts added: as `real` and `seen` for the rest.
  const ranReal = new Map<number, FitRunning[]>(i.machines.flatMap((m) => (m.fit ? [[m.id, [...m.fit.running]] as const] : [])));
  const ranSeen = new Map<number, FitRunning[]>([...ranReal].map(([id, r]) => [id, [...r]]));
  return line(i.jobs, i.now, i.lastStart).map(({ job, step }, k): Placed => {
    const out = (machine: number | null, why: string | null): Placed => ({ job, place: k + 1, step, machine, why });
    const n = job.needs;
    const free = job.watched ? seen : real;
    // Its runner is its set's next on a machine, sized as the next biggest job (swapSets()): runners before it cover bigger ones.
    const after = (m: PoolMachine) => job.swap?.jobs[runners.get(`${m.id}:${job.swap.set}`) ?? 0];
    const size = (m: PoolMachine) => after(m)?.size ?? n.size;
    const behind = (m: PoolMachine, a = after(m)) => (a && a.size !== n.size ? `; starts after "${a.name}" (job ${a.id}), the next biggest of the jobs GitHub may hand its runner` : '');
    // A job above the PC's share waits for all of it, not for room the share never leaves (it would hold the machine for ever).
    const need = (m: PoolMachine) => Math.min(size(m), m.most ?? Infinity);
    // A proof job runs on the machine it names and nowhere else, whatever room it has: it lasts seconds (F9).
    if (n.only !== undefined) {
      const m = i.machines.find((x) => x.id === n.only);
      if (!m) return out(null, `the machine it names (${n.only}) lends no CI`);
      if (!n.os || !m.os.includes(n.os)) return out(null, `${m.name} runs no ${n.os ? OS_WORD[n.os] : 'Windows or Linux job'}`);
      return m.off ? out(null, `${m.name} ${m.off}`) : out(m.id, null);
    }
    const lent = i.machines.filter((m) => m.schemes.includes(job.scheme));
    if (!lent.length) return out(null, 'no machine lends CI to its scheme');
    if (!n.os) return out(null, 'its labels name no Windows or Linux runner (a `<scheme>-ci` or `<scheme>-ci-linux` label)');
    const runs = lent.filter((m) => m.os.includes(n.os!) && (!n.session || m.session));
    const fits = runs.filter((m) => links(m, n));
    if (runs.length && !fits.length) return out(null, `it builds Rust, which links with MSVC (Visual Studio Build Tools), and no machine lending its scheme CI has it: ${runs.map((m) => m.name).join(', ')}`);
    // A test-box VM takes only desktop and perf jobs while a PC of the job's OS lending its scheme CI could fit it: a VM has
    // no build tools (Peek's `bench` failed to link on one, 2026-11-29, no MSVC) and shares its host's CPU anyway (#2363).
    // On a machine the model places on (PoolMachine.fit), fits() is the one answer on CPU room, asked of the job its runner
    // there is sized for (`after`); its limit is asked of that job's steady level.
    const fjs = new Map<number, FitJob>();
    const fjOn = (m: PoolMachine): FitJob | undefined => {
      if (!m.fit || n.session || !i.fitJob) return undefined;
      return fjs.get(m.id) ?? fjs.set(m.id, i.fitJob(job, after(m))).get(m.id);
    };
    const ran = job.watched ? ranSeen : ranReal;
    const asked = new Map<number, Fit>();
    // Both placers draw the same futures for a job within a look: the seed is the job and the half minute.
    const seed = (job.id ^ Math.floor(i.now / 30_000)) >>> 0;
    const fitOn = (m: PoolMachine): Fit | null => {
      const fj = fjOn(m);
      if (!fj) return null;
      const f = asked.get(m.id) ?? modelFits(m.fit!.place, ran.get(m.id)!, fj, { seed, risk: m.fit!.risk });
      asked.set(m.id, f);
      return f;
    };
    const sizeOn = (m: PoolMachine) => (fjOn(m) ? Math.min(steadyOf(fjOn(m)!), m.most ?? Infinity) : need(m));
    const pcs = n.session ? [] : fits.filter((m) => !(m.vm ?? m.session) && (m.cap ?? m.limit) >= sizeOn(m));
    const can = pcs.length ? pcs : fits;
    const away = pcs.length < fits.length && pcs.length ? ` (test-box VMs take only desktop and perf jobs while ${pcs.map((m) => m.name).join(', ')} can run it)` : '';
    if (!can.length) return out(null, n.session ? "no test-box VM lending its scheme CI is signed in on Windows (a desktop job never runs on a person's own screen)" : `no machine lending its scheme CI runs ${OS_WORD[n.os]}`);
    const on = can.filter((m) => !m.off);
    if (!on.length) return out(null, can.map((m) => `${m.name} ${m.off}`).join('; ') + away);
    const unheld = n.session ? on.filter((m) => !m.screenHeld) : on;
    if (!unheld.length) return out(null, `a minion's tools hold the screen on ${on.map((m) => m.name).join(', ')}`);
    const screen = n.session ? unheld.filter((m) => !screens.has(`${m.id}:${job.scheme}`)) : unheld;
    if (!screen.length) {
      const on = unheld.map((m) => m.name).join(', ');
      return out(null, unheld.every((m) => running.has(`${m.id}:${job.scheme}`)) ? `its scheme already runs a desktop job on ${on}` : `${SCREENS_AHEAD} on ${on}`);
    }
    const open = screen.filter((m) => !held.has(m.id));
    // The held job isn't named: it may be another scheme's, which this job's people can't see.
    if (!open.length) return out(null, `held for a bigger job ahead of it on ${screen.map((m) => m.name).join(', ')}`);
    const warm = i.warm.get(job.scheme) ?? null;
    // A job that has waited long enough counts a little of the PC's own use as free (POOL.ownSlack).
    const old = i.now - job.since >= POOL.ownSlack.afterMs;
    const avail = (m: PoolMachine) => free.get(m.id)! + (old ? Math.min(slackOf(m.most, need(m)), Math.max(0, (m.aged ?? m.free) - m.free)) : 0);
    // The model's room for ranking: what the steady line leaves with the job there (at least a little, so rank() keeps it).
    const roomOn = (m: PoolMachine, f: Fit) => Math.max(0.1, m.fit!.place.share * m.fit!.place.threads - f.steady);
    const [fit] = rank(
      open.flatMap((m) => {
        const f = fitOn(m);
        if (f) return f.ok ? [{ ...m, free: roomOn(m, f) }] : [];
        return avail(m) >= need(m) ? [{ ...m, free: avail(m) }] : [];
      }),
      { warm },
    );
    if (fit) {
      const fj = fjOn(fit);
      if (fj) {
        ranSeen.get(fit.id)!.push({ ...fj, startedAt: i.now });
        if (!job.watched) ranReal.get(fit.id)!.push({ ...fj, startedAt: i.now });
      } else {
        seen.set(fit.id, seen.get(fit.id)! - need(fit));
        if (!job.watched) real.set(fit.id, real.get(fit.id)! - need(fit));
      }
      if (n.session) screens.add(`${fit.id}:${job.scheme}`);
      const a = after(fit)?.id === job.id ? undefined : after(fit);
      const placed = { ...out(fit.id, null), size: size(fit), ...(a ? { after: { id: a.id, name: a.name } } : {}) };
      if (job.swap) runners.set(`${fit.id}:${job.swap.set}`, (runners.get(`${fit.id}:${job.swap.set}`) ?? 0) + 1);
      return placed;
    }
    // Only a machine whose whole limit fits it is waited for (held): holding one it can never fit would starve it.
    const big = open.filter((m) => m.limit >= (fjOn(m) ? sizeOn(m) : size(m)));
    if (!big.length) return out(null, `too big for now: needs ${plural(size(open[0]), 'thread')}, and the most CI may use on any machine for it is ${Math.max(...open.map((m) => m.limit))}${behind(open[0])}${away}`);
    // rank() leaves out machines with nothing free: one more thread each keeps their order and lets a full one be waited for.
    const [best] = rank(
      big.map((m) => ({ ...m, free: (fitOn(m) ? roomOn(m, fitOn(m)!) : Math.max(0, free.get(m.id)!)) + 1 })),
      { warm },
    );
    const refused = fitOn(best);
    if (refused) {
      const fj = fjOn(best)!;
      // The model's words for the wait; held for (rule 13) only when it would fit once the CI there ends.
      const words = waitWords(best.name, after(best)?.name ?? job.name, ran.get(best.id)!.length, refused) + behind(best) + away;
      if (i.now - job.since < POOL.bigHoldMs || job.watched) return out(null, words);
      if (!modelFits(best.fit!.place, [], fj, { seed, risk: best.fit!.risk }).ok) return out(null, `${words}; the PC's own use leaves too little to hold it for`);
      held.set(best.id, job);
      return out(null, `${words}; nothing smaller starts there meanwhile`);
    }
    const room = `room on ${name(best.id)}: needs ${plural(need(best), 'thread')}, ${Math.max(0, free.get(best.id)!)} free${behind(best)}`;
    if (i.now - job.since < POOL.bigHoldMs || job.watched) return out(null, room + away);
    // Its owner's own use (a game, say) leaves less than it needs even once CI there ends: holding would only stop the jobs that fit.
    const forgiven = old && best.most !== undefined && best.left !== undefined ? Math.min(best.slack ?? Infinity, slackOf(best.most, need(best)), best.most - best.left) : 0;
    if ((best.left ?? Infinity) + forgiven < need(best)) return out(null, `${room}; the PC's own use leaves too little to hold it for${away}`);
    held.set(best.id, job);
    return out(null, `${room}; nothing smaller starts there meanwhile${away}`);
  });
}

/** A measured PC's `most`, `left`, `aged` and `slack` from its use now (the whole PC's, and CI's part of it) and its share where its owner's being busy narrows it. */
export function poolRoom(limit: number, u: { used: number; pc: { used: number; most: number } | null } | undefined, share?: number): Pick<PoolMachine, 'most' | 'left' | 'aged' | 'slack'> {
  if (!u?.pc) return {};
  const own = Math.max(0, u.pc.used - u.used);
  const slack = slackOf(u.pc.most, Infinity, share);
  const room = u.pc.most - u.pc.used;
  // A PC past its share already forgives nothing: its own use isn't what keeps the job out.
  return { most: u.pc.most, left: u.pc.most - own, slack, aged: Math.max(0, Math.min(limit - u.used, room + (room < 0 ? 0 : Math.min(slack, own)))) };
}

/** A runner the pool started (P3): for which job, on which machine. */
export interface PoolRunner {
  name: string;
  repo: string;
  machine: number;
  /** The job it was made for. */
  job: number;
  /** Its labels, the job's: a swap is only with a job that asks for the same ones. */
  labels: readonly string[];
  at: number;
}

/** A job of the repo GitHub says a runner runs, or ran. */
export interface Took {
  repo: string;
  id: number;
  runner: string;
}

/**
 * The books after a look (spec section 3, "The one thing GitHub still decides"): each runner holds the job it really
 * took, which may be another waiting job of its repo than the one it was made for (P0 saw it twice). A job whose runner
 * took another one is free to be placed again; a runner that took nothing in POOL.reapMs is to be stopped and removed.
 */
export function settle(runners: readonly PoolRunner[], took: readonly Took[], now: number): { holds: Map<string, { machine: number; job: number | null }>; free: number[]; reap: string[] } {
  const key = (repo: string, name: string) => `${repo.toLowerCase()}\0${name.toLowerCase()}`;
  const ran = new Map(took.map((t) => [key(t.repo, t.runner), t.id]));
  const holds = new Map<string, { machine: number; job: number | null }>();
  const reap: string[] = [];
  const held = new Set<number>();
  const pending: PoolRunner[] = [];
  for (const r of runners) {
    const id = ran.get(key(r.repo, r.name));
    if (id !== undefined) {
      holds.set(r.name, { machine: r.machine, job: id });
      held.add(id);
    } else if (now - r.at >= POOL.reapMs) reap.push(r.name);
    else pending.push(r);
  }
  // A swap: the job made for a runner that took another is still waiting, and a runner still waiting whose own job
  // was taken stands for that one instead, so no job is booked twice and none is lost.
  const kind = (r: PoolRunner) =>
    `${r.repo.toLowerCase()}\0${[...r.labels]
      .map((l) => l.toLowerCase())
      .sort()
      .join(',')}`;
  const spare = runners.filter((r) => ran.has(key(r.repo, r.name)) && !held.has(r.job));
  for (const r of pending) {
    const i = held.has(r.job) ? spare.findIndex((o) => kind(o) === kind(r)) : -1;
    const job = !held.has(r.job) ? r.job : i >= 0 ? spare.splice(i, 1)[0].job : null;
    holds.set(r.name, { machine: r.machine, job });
    if (job !== null) held.add(job);
  }
  // The jobs made for runners that no runner holds now (a swap's leftover, a reaped runner's): placed again.
  const free = [...new Set(runners.map((r) => r.job))].filter((j) => !held.has(j));
  return { holds, free, reap };
}

/** A machine that lends CI, as the server knows it; the pool takes what CI runs there off `limit` to get its free room. */
export interface PoolPc extends Omit<PoolMachine, 'free'> {
  /** Its runner agents' hostnames: a runner's name starts with one. */
  hosts: readonly string[];
  /** Its pause and its owner's busy spell (src/owner-busy.ts, P4), for its card; `off` already says what they mean for starts. */
  use?: OwnerUse | null;
  /** Its CI runners' CPU at their agents' newest samples, the pool's (#2333); left out, none is measured. */
  cpu?: readonly RunnerCpu[];
  /** The whole PC's threads and how many its newest fresh sample used, everything on it counted (#2333); null: no fresh sample, so nothing starts there; left out: not measured. */
  pc?: PcUse | null;
  /** The share of the PC new jobs stay under while its owner is busy (src/owner-busy.ts busyShare); left out: POOL.pcShare. */
  share?: number;
  /** The most the whole PC read over POOL.reclaim.afterMs, as `pc` is read; null or left out: no reading, so none of CI's books is reclaimed (#2536). */
  peak?: number | null;
  /** Its owner switched its CI onto the profile model (Manners.profile, #2543): the pool gives it `fit`, and fits() decides its CPU room. A VM never is. */
  model?: boolean;
}

/** The OS of a pool runner's slot from its name (`pool-m<machine>-w<slot>-` or `-l<slot>-`); null: not a pool runner's. */
export const osOfRunner = (runner: string | null | undefined): Os | null => {
  const m = /^pool-m\d+-([wl])\d+-/i.exec(runner ?? '');
  return m ? (m[1].toLowerCase() === 'l' ? 'linux' : 'windows') : null;
};

/** A whole PC's CPU at its agent's newest sample: Windows's host counters with its VMs, or a plain Linux PC's (src/ci-load.ts pcThreads). */
export interface PcUse {
  threads: number;
  used: number;
}

/**
 * What a job kind's runs measured: its percentile in threads, over how many runs; null before any. `mem`: the same for the
 * memory a run peaked at, in GB (friends' PCs F5); left out until a run with a memory sample ended.
 */
export type Measured = { threads: number; runs: number; mem?: { gb: number; runs: number } } | null;

/** One job in the line, as the CI page shows it. */
export interface PoolLineJob {
  repo: string;
  scheme: number;
  id: number;
  run: number;
  name: string;
  labels: string[];
  ship: boolean;
  since: number;
  size: number;
  /** What its kind's runs measured, which its size comes from once there is one (#2333). */
  measured: Measured;
  place: number;
  step: number;
  /** Where it starts, or would start while the pool only watches; null: it waits, `why` says why. */
  machine: string | null;
  why: string | null;
  /** The pool starts it; false: the pool only watches, and `machine` is only where it would. */
  pool: boolean;
  /** A runner was started for it and hasn't taken it yet (place 0: out of the line). */
  starting: boolean;
}

/** A job running on a machine, or a pool runner started there that hasn't taken its job yet, as the Machines page shows it. */
export interface PoolRunning {
  repo: string;
  scheme: number;
  name: string;
  /** Its runner's name (the OS a pool runner's slot is in; #2542's watcher reads it); null: not known yet. */
  runner?: string | null;
  size: number;
  measured: Measured;
  /** When it started running, or its runner was started (ms). */
  since: number;
  /** A one-job runner of the pool's; false: another runner's job. */
  pool: boolean;
  starting: boolean;
}

/** A machine lending CI: its room in threads, and what runs there. */
export interface PoolMachineView {
  id: number;
  name: string;
  limit: number;
  /** The larger of `booked` (less what the PC left idle of it, reclaimOf) and `measured`, which `free` is the limit less. */
  used: number;
  /** Threads the jobs there count as. */
  booked: number;
  /** Threads its CI runners used at their newest samples, plus the books of jobs no sample has seen yet; null: no sample. */
  measured: number | null;
  /** Its CI is placed by the profile model (#2543): `free` is then what its steady line leaves, in tenths of a thread. */
  model?: boolean;
  free: number;
  /** The whole PC's threads in use and the most new jobs may take it to (POOL.pcShare, or BUSY.ciShare while its owner is busy); null: not measured. */
  pc: (PcUse & { most: number }) | null;
  off: string | null;
  /** Citadel's disk there, for "41 of 60 GB" on its card (friends' PCs F3); null: not measured. */
  disk: DiskUse | null;
  /** Its pause and its owner's busy spell (P4), for Pause and "Run CI anyway" on its card. */
  use: OwnerUse | null;
  running: PoolRunning[];
}

export interface PoolView {
  at: number;
  /** Every waiting job, in line order; the ones whose runner is starting first, at place 0. */
  line: PoolLineJob[];
  machines: PoolMachineView[];
  /** Nothing can be started (no start wired): the line only says what would be. */
  watching: boolean;
}

type Open = { repo: string; id: number; run: number; scheme: number; name: string; size: number; runner: string | null; ranOn: number | null; startedAt: number | null };

/** A one-job runner the pool started, until its agent says it ended or stopped, its job ends, or it is forgotten. */
type Started = PoolRunner & { scheme: number; os: Os; slot: number; size: number; jobName: string; took: boolean; ran: boolean; session: boolean; ship: boolean; told?: boolean };

/** Which machine a runner is on: a pool slot's `pool-m<id>-` (P2's src/runner-slots.ts), else the hostname its name starts with (the longest that fits). */
export function machineOfRunner(runner: string, pcs: readonly Pick<PoolPc, 'id' | 'hosts'>[]): number | null {
  const name = runner.toLowerCase();
  const slot = /^pool-m(\d+)-/.exec(name);
  if (slot) return pcs.find((p) => p.id === Number(slot[1]))?.id ?? null;
  let best: { id: number; len: number } | null = null;
  for (const p of pcs) for (const h of p.hosts.map((x) => x.toLowerCase())) if (h && (name === h || name.startsWith(`${h}-`)) && h.length > (best?.len ?? 0)) best = { id: p.id, len: h.length };
  return best?.id ?? null;
}

export interface PoolDeps {
  /** The scheme that has the repo (id and name, for its labels); null: none, so its jobs aren't the pool's. */
  /** `rust`: it builds Rust, so its plain Windows jobs need MSVC (#2390). */
  scheme(repo: string): { id: number; name: string; rust?: boolean } | null;
  /** owner/name of the repo whose ships go first (Citadel's own), lowercase; null when unknown. */
  first(): string | null;
  machines(): PoolPc[];
  store: {
    poolLook(look: PoolLook): void;
    poolOpen(): PoolRow[];
    poolLastStarts(): { project_id: number; at: number; machine: number | null }[];
    /** Each job kind's last `runs` measured runs, newest first (#2333); left out, none. */
    poolMeasured?(runs: number): { repo: string; name: string; cores: number; mem_gb?: number | null }[];
    /** Each job's runner starts so far and the newest one's time, as poolSaveTries last kept them (#2364); left out, none are kept. */
    poolTries?(): Record<string, PoolTries>;
    poolSaveTries?(tries: Record<string, PoolTries>): void;
  };
  log(line: string): void;
  now(): number;
  /** Start one one-job runner (src/runner-slots.ts RunnerSlots.start); rejects, or answers ok false, when it didn't start. Left out, the pool only watches. */
  start?(ask: { repo: string; scheme: number; machine: number; os: Os; slot: number; labels: string[]; job: number; again: number }): Promise<{ name: string; ok: boolean; output: string }>;
  /** P5: each look's pool jobs, whether any machine could take each, and the repos whose jobs were read (src/runner-fallback.ts); left out, none falls back. */
  fallback?: { look(jobs: FallbackLook[], read: ReadonlySet<string>): void; waits?(jobs: { job: PoolJob; since: number; why: string }[]): void };
  /** The one job scheduler (Plot 13 S3, src/sched-gate.ts): a job placed on a machine switched on to it starts only once booked there. Left out, none is. */
  gate?: Pick<SchedGate, 'on' | 'ask' | 'release' | 'moved' | 'screensHeld'>;
  /** The profile model's facts (src/pool-watch.ts PoolWatch.model), for the PCs switched onto it (PoolPc.model); left out, none is placed by it. */
  model?(): { profile(repo: string, name: string, os: Os | null): Profile | null; kwin(machine: number): number; risk(machine: number): number };
}

/** A job kind: its repo and job name. */
const kindOf = (repo: string, name: string) => `${repo.toLowerCase()}\0${name}`;

/** The lowest slot not in `busy`, so the warmest folder is reused; null when all MAX_SLOTS are. */
export function freeSlot(busy: ReadonlySet<number>): number | null {
  for (let n = 1; n <= MAX_SLOTS; n++) if (!busy.has(n)) return n;
  return null;
}

/** A runner agent's answer that it is busy (another job, or draining its slots to update): public/runner-agent.mjs JobRunner.handle's words. */
export function agentBusy(why: string): boolean {
  return /^runner agent: .*; try again when it ends$/.test(why.trim());
}

/**
 * The pool. Each ShipWatch look (`pass`) keeps the books of the jobs seen, puts the waiting ones in line and places them.
 * A placed job gets a one-job runner started on its machine, in the lowest free slot of that scheme there; with no `start`
 * the pool only watches, logging "would start X on Y" (P1's watching), and the job takes no room.
 */
export class RunnerPool {
  private d: PoolDeps;
  private open: Map<string, Open> | null = null;
  private lastStart = new Map<number, number>();
  private warm = new Map<number, number>();
  private said = new Map<string, number>();
  /** Each waiting pool job's reason at the last look, numbers aside, so it is logged only when it changes (#2362). */
  private waits = new Map<string, string>();
  /** When each open job's run was last seen pending on GitHub: its wait for a machine starts after (#2484). */
  private pendingAt = new Map<string, number>();
  private started = new Map<string, Started>();
  /** A job whose runner didn't start: not tried again before `until`, and `why` says what went wrong. */
  private failed = new Map<string, { until: number; why: string }>();
  /**
   * Runners started so far per job (`repo#job`) and the newest one's time, so a later one for the same job gets a name of its
   * own (poolName's `again`). Kept in the books across restarts (#2364): on Nov 28 a job's runner took another job, Citadel
   * restarted, and the job's next runner got the first one's name back, which the first one's cleanup then took off GitHub.
   */
  private tries = new Map<string, { n: number; at: number }>();
  /** Each machine's starts refused in a row, and the last refusal's words; one start that works clears it. */
  private refused = new Map<number, { n: number; why: string }>();
  /**
   * On a machine switched on to the scheduler, the same per scheme there (`<scheme>:<machine>`), when the last was refused,
   * and whether its one retry is out: only a start of that scheme there clears it, not another scheme's (Cara, 2026-11-29).
   */
  private slotRefused = new Map<string, { n: number; why: string; at: number; trying?: true }>();
  /** Each scheme's queued jobs' needs at the last look, for able(). */
  private queued = new Map<number, Needs[]>();
  /** Each scheme's queued jobs whose labels name no runner the pool serves, at the last look (#2385). */
  private strandedJobs = new Map<number, { job: string; labels: string[] }[]>();
  /** Each job kind's measured runs (threads), newest first, at most POOL.measure.runs (#2333). */
  private runs = new Map<string, number[]>();
  /** Each job kind's runs' memory peaks in GB, newest first, at most POOL.measure.runs (friends' PCs F5). */
  private memRuns = new Map<string, number[]>();
  /** A running job's runner samples so far (threads), and the newest one's time. */
  private taking = new Map<string, { at: number; threads: number[]; mem: number; seen: TraceSample[] }>();
  private current: PoolView = { at: 0, line: [], machines: [], watching: true };
  /** Each machine's last end of a CI job there (ms), by its agent's word or the job leaving GitHub's lists (#2363). */
  private endedAt = new Map<number, number>();
  /** Pool runners (lowercase) their agent said ended or stopped, while their job may still read as running. */
  private gone = new Set<string>();

  constructor(d: PoolDeps) {
    this.d = d;
  }

  view(): PoolView {
    return this.current;
  }

  /** Threads of the pool's jobs on a machine too new for a load reading to show (POOL.unseenMs): the Builds lane counts them too (#2333). */
  unseenOn(machine: number, now: number): number {
    const open = [...(this.open?.values() ?? [])];
    const onJob = new Set(open.flatMap((o) => (o.runner ? [o.runner.toLowerCase()] : [])));
    let n = 0;
    for (const o of open) if (o.runner && o.ranOn === machine && now - (o.startedAt ?? 0) < POOL.unseenMs) n += o.size;
    for (const r of this.started.values()) if (r.machine === machine && !onJob.has(r.name.toLowerCase())) n += r.size;
    return n;
  }

  /**
   * Threads CI's jobs on one OS of a machine are booked for, as the pool's room books them (its jobs there by size and its
   * runners not on one yet): what its owner's own use is reckoned without (src/owner-busy.ts ownerCpu, #2382). A pool
   * runner's OS is in its name; any other runner's is the sample that lists it (`cpu`), and one no sample lists isn't counted.
   */
  bookedOn(machine: number, os: Os, cpu: readonly RunnerCpu[]): number {
    const open = [...(this.open?.values() ?? [])];
    const onJob = new Set(open.flatMap((o) => (o.runner ? [o.runner.toLowerCase()] : [])));
    const osOf = (runner: string, repo: string): Os | null => {
      const slot = /^pool-m\d+-([wl])\d+-/i.exec(runner);
      return slot ? (slot[1].toLowerCase() === 'l' ? 'linux' : 'windows') : (runnerCpuOf(runner, repo, cpu)?.os ?? null);
    };
    let n = 0;
    for (const o of open) if (o.runner && o.ranOn === machine && !this.gone.has(o.runner.toLowerCase()) && osOf(o.runner, o.repo) === os) n += o.size;
    for (const r of this.started.values()) if (r.machine === machine && r.os === os && !onJob.has(r.name.toLowerCase())) n += r.size;
    return n;
  }

  /**
   * When CI on the machine went quiet: its last job's end, while no CI job runs or starts there; 0 while one does, or none
   * ended. The PC's readings before it are that job's own, so the next job needn't wait a whole window for them to age
   * out (#2363: each of Peek's desktop jobs waited 67-82 s on the test VM for exactly that).
   */
  quietSince(machine: number): number {
    return this.busyOn(machine) ? 0 : (this.endedAt.get(machine) ?? 0);
  }

  /** Whether a pool job runs or starts on the machine. */
  private busyOn(machine: number): boolean {
    return [...(this.open?.values() ?? [])].some((o) => o.runner && o.ranOn === machine && !this.gone.has(o.runner.toLowerCase())) || [...this.started.values()].some((r) => r.machine === machine);
  }

  /**
   * For the ship scripts, which count a label's runners on GitHub (tools/land/common.sh pool_room, through /api/ci/pool/room): null
   * when the repo is no scheme's, so GitHub's count
   * stands; else how many machines could take a job with that label now (lending CI, its OS and signed-in session) and
   * how many of them run no pool job.
   */
  room(repo: string, label: string): { able: number; free: number } | null {
    const s = this.d.scheme(repo.toLowerCase());
    if (!s) return null;
    const n = needsOf([label], s.name, s.rust);
    // As able(): lending it CI, not off or refusing starts (#2320); a plain job counts a test-box VM only when no PC of its OS lends it CI (#2363).
    const lent = this.d.machines().filter((m) => m.schemes.includes(s.id));
    const pcFor = !n.session && lent.some((m) => !(m.vm ?? m.session) && n.os !== null && m.os.includes(n.os) && links(m, n) && (m.cap ?? m.limit) >= n.size);
    const able = lent.filter((m) => !m.off && !this.refusing(s.id, m.id)).filter((m) => n.os !== null && m.os.includes(n.os) && links(m, n) && (n.session ? m.session : !(m.vm ?? m.session) || !pcFor));
    return { able: able.length, free: able.filter((m) => !this.busyOn(m.id)).length };
  }

  /**
   * The machines that could take the scheme's jobs now: lending it CI and not off; none when one of its queued jobs fits no
   * such machine (its OS, or a signed-in session for a desktop job). For CI health's "fine" (no standing runner is there to be online).
   */
  able(scheme: number): string[] {
    const lent = this.d.machines().filter((m) => m.schemes.includes(scheme));
    const can = lent.filter((m) => !m.off && !this.refusing(scheme, m.id));
    // As place(): a plain job counts a test-box VM only when no PC of its OS lends the scheme CI (#2363).
    const pcFor = (n: Needs) => !n.session && lent.some((m) => !(m.vm ?? m.session) && m.os.includes(n.os!) && links(m, n) && (m.cap ?? m.limit) >= n.size);
    const fits = (n: Needs) => n.os !== null && can.some((m) => m.os.includes(n.os!) && links(m, n) && (n.session ? m.session : !(m.vm ?? m.session) || !pcFor(n)));
    return (this.queued.get(scheme) ?? []).every(fits) ? can.map((m) => m.name) : [];
  }

  /** The scheme's queued jobs whose labels name no Windows or Linux runner: no machine could ever take them (#2385). */
  stranded(scheme: number): { job: string; labels: string[] }[] {
    return this.strandedJobs.get(scheme) ?? [];
  }

  /** The machines lending the scheme CI that refused their last POOL.refusedAfter starts in a row (its own, on a machine switched on to the scheduler), with the last refusal (#2320): CI health goes red on them. */
  refusals(scheme: number): { machine: string; why: string }[] {
    return this.d
      .machines()
      .filter((m) => m.schemes.includes(scheme) && !m.off && this.refusing(scheme, m.id))
      .map((m) => ({ machine: m.name, why: (this.d.gate?.on(m.id) ? this.slotRefused.get(`${scheme}:${m.id}`) : this.refused.get(m.id))!.why }));
  }

  /** It refused the scheme's last POOL.refusedAfter starts there: per scheme on a machine switched on to the scheduler, else any scheme's. */
  private refusing(scheme: number, machine: number): boolean {
    return ((this.d.gate?.on(machine) ? this.slotRefused.get(`${scheme}:${machine}`) : this.refused.get(machine))?.n ?? 0) >= POOL.refusedAfter;
  }

  /** A scheme's slot there takes none of its jobs: refusing, and within POOL.badSlotMs of its last refusal or its one retry still out. */
  private badSlot(scheme: number, machine: number): boolean {
    const r = this.slotRefused.get(`${scheme}:${machine}`);
    return !!r && r.n >= POOL.refusedAfter && (!!r.trying || this.d.now() - r.at < POOL.badSlotMs);
  }

  /**
   * Whether a job of this run waits in the pool with a machine that could take it (tools/heavy-ci.ts, through /api/heavy/held:
   * then it keeps waiting rather than going back to perigee), as HeavyPlacer.holds is for a scheme off the pool.
   */
  holds(repo: string, run: number): boolean {
    const r = repo.toLowerCase();
    return [...(this.open?.values() ?? [])].some((o) => o.run === run && o.repo.toLowerCase() === r && o.runner === null && this.able(o.scheme).length > 0);
  }

  /** The runs whose jobs the books hold open, for ShipWatch to follow from its first look after a restart (#2386). */
  openRuns(repo: string): number[] {
    const runs = this.open ? [...this.open.values()].map((o) => [o.repo, o.run] as const) : this.d.store.poolOpen().map((r) => [r.repo, r.run_id] as const);
    return [...new Set(runs.filter(([r]) => r === repo).map(([, run]) => run))];
  }

  /** An agent's word on a slot (src/runner-slots.ts onReport): a runner that took its job keeps its room until it is seen running; one that ended or stopped is gone. */
  onSlot(r: Pick<SlotReport, 'runner' | 'event'>) {
    const rec = this.started.get(r.runner);
    if (!rec) return;
    if (r.event === 'took') rec.took = true;
    else if (r.event === 'ended' || r.event === 'stopped') {
      this.started.delete(r.runner);
      this.gone.add(r.runner.toLowerCase());
      this.endedAt.set(rec.machine, this.d.now());
    }
  }

  /** What a job kind's runs measured. */
  private measuredOf(repo: string, name: string): Measured {
    const k = kindOf(repo, name);
    const runs = countedRuns(this.runs.get(k) ?? []);
    const p = percentile(runs, POOL.measure.pct);
    if (p === null) return null;
    const mem = countedRuns(this.memRuns.get(k) ?? []);
    const m = percentile(mem, POOL.measure.pct);
    return { threads: Math.round(p * 10) / 10, runs: runs.length, ...(m === null ? {} : { mem: { gb: Math.round(m * 10) / 10, runs: mem.length } }) };
  }

  pass(sight: PoolSight): PoolView {
    const now = this.d.now();
    if (!this.open) {
      this.open = new Map(this.d.store.poolOpen().map((r) => [`${r.repo}#${r.job_id}`, { repo: r.repo, id: r.job_id, run: r.run_id, scheme: r.project_id ?? 0, name: r.name, size: r.size, runner: r.runner, ranOn: r.ran_on, startedAt: r.started_at }]));
      for (const r of this.d.store.poolLastStarts()) {
        this.lastStart.set(r.project_id, r.at);
        if (r.machine !== null) this.warm.set(r.project_id, r.machine);
      }
      for (const [k, t] of Object.entries(this.d.store.poolTries?.() ?? {})) if (Number.isSafeInteger(t?.n) && Number.isFinite(t?.at)) this.tries.set(k, { n: t.n, at: t.at });
      // A job started before its starts were kept (the first restart with #2364, or a lost setting): a runner from then may
      // hold any name up to its count, so its next one starts past any count a run reaches.
      if (this.d.store.poolTries) for (const r of this.d.store.poolOpen()) if (r.placed_at !== null && !this.tries.has(`${r.repo}#${r.job_id}`)) this.tries.set(`${r.repo}#${r.job_id}`, { n: POOL.unkeptTries, at: r.placed_at });
      for (const r of this.d.store.poolMeasured?.(POOL.measure.runs) ?? []) {
        const k = kindOf(r.repo, r.name);
        this.runs.set(k, [...(this.runs.get(k) ?? []), r.cores]);
        if (r.mem_gb != null) this.memRuns.set(k, [...(this.memRuns.get(k) ?? []), r.mem_gb]);
      }
    }
    const open = this.open;
    const pcs = this.d.machines();
    const look: PoolLook = { seen: [], ran: [], placed: [], ended: [], at: now };
    const first = this.d.first()?.toLowerCase() ?? null;
    const waiting: PoolJob[] = [];
    const pending: PoolJob[] = [];
    const listed = new Set<string>();
    const queued = new Map<number, Needs[]>();
    const schemes = new Map(sight.jobs.map((j) => [j.repo, this.d.scheme(j.repo)]));
    for (const j of sight.jobs) if (schemes.get(j.repo) && j.status !== 'completed') listed.add(`${j.repo}#${j.id}`);
    // Each running job's runner sample, once per sample, taken after the job was seen starting (#2333): read before a job
    // that just ended is closed, so the sample this look brings counts for it.
    const sampled = new Set<string>();
    for (const [key, o] of this.open) {
      if (!o.runner || o.ranOn === null) continue;
      const hit = runnerCpuOf(o.runner, o.repo, pcs.find((m) => m.id === o.ranOn)?.cpu ?? []);
      if (!hit || hit.at <= (o.startedAt ?? Infinity)) continue;
      sampled.add(key);
      const t = this.taking.get(key) ?? { at: 0, threads: [], mem: 0, seen: [] };
      if (hit.at > t.at) {
        const threads = [...t.threads, hit.threads];
        this.taking.set(key, { at: hit.at, threads, mem: Math.max(t.mem, hit.mem ?? 0), seen: [...t.seen, { at: hit.at, threads: hit.threads, mem: hit.mem }] });
        // A job using more than it was booked for is booked for what it uses (#2526): the room adds up each job's own
        // booking, so another job's quiet spell can't hide this one's overrun. In memory only: after a restart the next sample regrows it.
        o.size = Math.max(o.size, Math.ceil(percentile(threads, POOL.measure.pct)! - 0.1));
      }
    }
    /** A job seen on a runner (a new one: GitHub's swaps included) is booked where that runner is. */
    const ran = (o: Open, runner: string) => {
      o.runner = runner;
      o.ranOn = machineOfRunner(runner, pcs);
      o.startedAt = now;
      look.ran.push({ repo: o.repo, job_id: o.id, runner, ran_on: o.ranOn, started_at: now, size: o.size });
      this.lastStart.set(o.scheme, now);
      if (o.ranOn !== null) this.warm.set(o.scheme, o.ranOn);
    };
    // A job that finished between two looks is booked where it ran before it ends below (#2386); one never seen open
    // gets no row, and one already ended stays so.
    for (const j of sight.jobs) {
      const o = this.open.get(`${j.repo}#${j.id}`);
      if (j.status === 'completed' && o && j.runner && j.runner !== o.runner) ran(o, j.runner);
    }
    // A job no longer listed ended: its run is gone from the queued and running lists, or its run's jobs were read without
    // it. One whose run is listed but whose jobs weren't read (past the first queued runs) stays open.
    for (const [key, o] of [...this.open]) {
      if (listed.has(key) || !sight.repos.has(o.repo)) continue;
      const run = `${o.repo}#${o.run}`;
      if (sight.runs.has(run) && !sight.known.has(run)) continue;
      // Its runner's samples give its kind's next run figure, which the jobs of this look are sized by.
      const t = this.taking.get(key);
      this.taking.delete(key);
      const p = t && t.threads.length >= POOL.measure.samples ? percentile(t.threads, POOL.measure.pct) : null;
      const cores = p === null ? null : Math.round(p * 10) / 10;
      if (cores !== null) {
        const k = kindOf(o.repo, o.name);
        this.runs.set(k, [cores, ...(this.runs.get(k) ?? [])].slice(0, POOL.measure.runs));
      }
      // The most its tree held at any sample: what a start of its kind must leave free (friends' PCs F5).
      const memGb = t && t.mem > 0 ? Math.round((t.mem / 1024 ** 3) * 10) / 10 : null;
      if (cores !== null && memGb !== null) {
        const k = kindOf(o.repo, o.name);
        this.memRuns.set(k, [memGb, ...(this.memRuns.get(k) ?? [])].slice(0, POOL.measure.runs));
      }
      // Its trace, step by step, for its kind's profile (#2542): kept with its cores, so pruned with them.
      const trace = cores !== null && o.startedAt !== null ? traceOf(o.startedAt, now, t!.seen) : null;
      look.ended.push({ repo: o.repo, job_id: o.id, cores, mem_gb: cores === null ? null : memGb, trace: trace && JSON.stringify(trace) });
      this.open.delete(key);
      // Its agent's word, when it came first, is the nearer end.
      if (o.runner && !this.gone.delete(o.runner.toLowerCase()) && o.ranOn !== null) this.endedAt.set(o.ranOn, now);
    }
    for (const j of sight.jobs) {
      const s = schemes.get(j.repo);
      if (!s || j.status === 'completed') continue;
      const key = `${j.repo}#${j.id}`;
      const needs = needsOf(j.labels, s.name, s.rust);
      const most = Math.max(0, ...pcs.filter((m) => m.schemes.includes(s.id)).map((m) => m.cap ?? m.limit));
      if (needs.only === undefined) needs.size = learnedSize(needs.size, this.runs.get(kindOf(j.repo, j.name)) ?? [], needs.os, most);
      const ship = j.ship;
      let o = this.open.get(key);
      if (!o) {
        o = { repo: j.repo, id: j.id, run: j.run, scheme: s.id, name: j.name, size: needs.size, runner: null, ranOn: null, startedAt: null };
        this.open.set(key, o);
        look.seen.push({ repo: j.repo, job_id: j.id, run_id: j.run, project_id: s.id, name: j.name, labels: JSON.stringify(j.labels), size: needs.size, ship: ship ? 1 : 0, first_seen: now });
      }
      if (j.status === 'in_progress' && j.runner && j.runner !== o.runner) ran(o, j.runner);
      if (j.status !== 'queued') continue;
      // A waiting job books its kind's newest size when it starts.
      o.size = needs.size;
      const job: PoolJob = { repo: j.repo, id: j.id, run: j.run, name: j.name, scheme: s.id, ship, first: ship && j.repo === first, since: Number.isFinite(j.created) ? j.created : now, needs, watched: !this.d.start };
      // GitHub hands a pending run's job to no runner, so it stays out of the line's places, taking no room or screen
      // from a job that can run; it is shown and logged with why (#2364).
      if (j.pending) pending.push(job);
      else {
        queued.set(s.id, [...(queued.get(s.id) ?? []), needs]);
        waiting.push(job);
      }
    }
    // The pool's own runners: which job each holds now (a same-repo swap included, settle()), and which are done with.
    const onOpen = new Set([...this.open.values()].flatMap((o) => (o.runner ? [o.runner.toLowerCase()] : [])));
    for (const g of [...this.gone]) if (!onOpen.has(g)) this.gone.delete(g);
    const took: Took[] = [...this.open.values()].flatMap((o) => (o.runner ? [{ repo: o.repo, id: o.id, runner: o.runner }] : []));
    const onJob = new Set(took.map((t) => t.runner.toLowerCase()));
    const { holds } = settle([...this.started.values()], took, now);
    // A runner the scheduler booked for one job that took another: the booking goes with the job it took.
    for (const r of this.started.values()) {
      const job = holds.get(r.name)?.job;
      if (job != null && job !== r.job && this.d.gate?.on(r.machine)) this.d.gate.moved('ci', `${r.repo}#${r.job}`, `${r.repo}#${job}`, this.open.get(`${r.repo}#${job}`)?.size);
      // GitHub handed it another job than its own (#2522): said once, for reading a stall from the journal.
      const ran = took.find((t) => t.runner.toLowerCase() === r.name.toLowerCase());
      if (ran && ran.id !== r.job && !r.told) {
        r.told = true;
        const other = this.open.get(`${ran.repo}#${ran.id}`)?.name ?? '';
        this.d.log(`Runner pool: ${r.name} (started for ${r.repo} "${r.jobName}", job ${r.job}${r.ship ? ', a ship' : ''}) took "${other}" (job ${ran.id}) instead: GitHub hands a runner any waiting job its labels fit, so "${r.jobName}" goes back in line`);
      }
    }
    const covered = new Map<string, Started>();
    for (const r of [...this.started.values()]) {
      const running = onJob.has(r.name);
      // Seen on a job that has since ended; or never on one long after the agent's own reaper would have stopped it, or (it
      // took one) after the running jobs' re-reads would have shown it, as for a job too short to be seen or a lost `ended`.
      if ((r.ran && !running) || (!running && now - r.at >= (r.took ? POOL.tookMs : POOL.forgetMs))) {
        this.started.delete(r.name);
        continue;
      }
      if (running) r.ran = true;
      else {
        const job = holds.get(r.name)?.job;
        if (job != null) covered.set(`${r.repo}#${job}`, r);
      }
    }
    const labelsOf = (repo: string, id: number) => sight.jobs.find((j) => j.repo === repo && j.id === id)?.labels ?? [];
    // A runner not on a job yet may still be handed any waiting job its labels cover: each look it is booked as its set's
    // next biggest on its machine, so one handed a smaller job leaves the rest booked for the bigger ones (#2541).
    const runners = new Map<string, number>();
    const bookedAs = new Map<string, PoolJob>();
    for (const r of this.started.values()) {
      if (onJob.has(r.name)) continue;
      const set = `${r.machine}:${swapKey(r.repo, r.labels)}`;
      const n = runners.get(set) ?? 0;
      runners.set(set, n + 1);
      const mine = new Set(r.labels.map((l) => l.toLowerCase()));
      const may = waiting.filter((j) => j.repo === r.repo && j.needs.only === undefined && labelsOf(j.repo, j.id).every((l) => mine.has(l.toLowerCase())));
      const as = may.sort((a, b) => b.needs.size - a.needs.size)[n];
      r.size = as?.needs.size ?? r.size;
      if (as) bookedAs.set(r.name, as);
    }
    // CI's room in use on each machine (#2333): booked, the jobs running there by their size and the
    // pool's runners not on one yet; measured, what its runners used at their newest samples plus the books of the jobs no
    // sample has seen yet (just started, or starting); the larger of the two.
    const usedNow = () => {
      const booked = new Map<number, number>();
      const unseen = new Map<number, number>();
      // The books of jobs that have run POOL.reclaim.afterMs: their part the whole PC didn't use is free (#2536).
      const old = new Map<number, number>();
      const add = (to: Map<number, number>, m: number, n: number) => to.set(m, (to.get(m) ?? 0) + n);
      for (const [key, o] of open)
        if (o.runner && o.ranOn !== null && !this.gone.has(o.runner.toLowerCase())) {
          add(booked, o.ranOn, o.size);
          if (o.startedAt !== null && now - o.startedAt >= POOL.reclaim.afterMs) add(old, o.ranOn, o.size);
          // Only while a sample could still be on its way: one never matched (a folder read another way) is in the measure already.
          if (!sampled.has(key) && now - (o.startedAt ?? 0) < POOL.unseenMs) add(unseen, o.ranOn, o.size);
        }
      for (const r of this.started.values())
        if (!onJob.has(r.name)) {
          add(booked, r.machine, r.size);
          add(unseen, r.machine, r.size);
        }
      return new Map(
        pcs.map((m) => {
          const b = booked.get(m.id) ?? 0;
          const u = unseen.get(m.id) ?? 0;
          const measured = m.cpu?.length ? Math.round(m.cpu.reduce((a, r) => a + r.threads, 0)) + u : null;
          const used = Math.max(b - (m.pc ? reclaimOf(old.get(m.id) ?? 0, m.peak, m.pc.threads, m.limit, m.share) : 0), measured ?? 0);
          // The whole PC too: Windows can't see a runner's child processes (its runners read about 0 while Peek's builds
          // filled the PC), and the owner's own programs and VMs take room CI's books know nothing of.
          const pc = m.pc ? { ...m.pc, used: Math.round(m.pc.used) + u, most: Math.floor(m.pc.threads * (m.share ?? POOL.pcShare)) } : null;
          return [m.id, { booked: b, measured, used, pc, free: Math.max(0, Math.min(m.limit - used, pc ? pc.most - pc.used : Infinity)) }];
        }),
      );
    };
    const used = usedNow();
    // A machine whose agent has sent no fresh sample (Citadel just restarted, or the agent stopped) starts nothing until one comes: it can't tell a quiet PC from a full one.
    // A machine switched off from the scheduler forgets its per-scheme refusals: switched on again later, it starts clean.
    for (const k of this.slotRefused.keys()) if (!this.d.gate?.on(Number(k.slice(k.indexOf(':') + 1)))) this.slotRefused.delete(k);
    const minionScreens = pcs.some((m) => this.d.gate?.on(m.id)) ? this.d.gate!.screensHeld() : undefined;
    // The profile model (#2543): on a PC switched onto it, the PC as fits() asks of it and the CI jobs there, each by its kind.
    const model = pcs.some((m) => m.model) ? this.d.model?.() : undefined;
    // A kind never traced counts at its spec size from its labels (spec section 4); `size`, the pool's, when they aren't in sight.
    const fitJobOf = (repo: string, name: string, os: Os | null, id: number, size: number): FitJob => {
      const s = this.d.scheme(repo);
      const labels = labelsOf(repo, id);
      return { profile: model!.profile(repo, name, os), spec: s && labels.length ? needsOf(labels, s.name, s.rust).size : size };
    };
    const fitFor = (m: PoolPc): PoolMachine['fit'] => {
      const place = model && m.model && !(m.vm ?? m.session) ? fitPlaceOf(m, model.kwin(m.id), now) : null;
      if (!place) return undefined;
      const running = [
        ...[...open.values()].filter((o) => o.runner && o.ranOn === m.id && !this.gone.has(o.runner.toLowerCase())).map((o) => ({ ...fitJobOf(o.repo, o.name, osOfRunner(o.runner), o.id, o.size), startedAt: o.startedAt ?? now })),
        // A runner not on its job yet: the job's whole run is still ahead of it.
        ...[...this.started.values()].filter((r) => r.machine === m.id && !onJob.has(r.name)).map((r) => ({ ...fitJobOf(r.repo, bookedAs.get(r.name)?.name ?? r.jobName, osOfRunner(r.name), bookedAs.get(r.name)?.id ?? r.job, r.size), startedAt: now })),
      ];
      return { place, running, risk: model!.risk(m.id) };
    };
    const fitted = new Map(pcs.flatMap((m) => (fitFor(m) ? [[m.id, fitFor(m)!] as const] : [])));
    const machines = pcs.map(({ hosts: _, cpu: __, peak: ___, model: ____, share, pc, ...m }) => ({
      ...m,
      ...(fitted.has(m.id) ? { fit: fitted.get(m.id) } : {}),
      // Switched on to the scheduler: a scheme whose starts there keep being refused takes no job there for now (badSlot).
      ...(this.d.gate?.on(m.id) ? { schemes: m.schemes.filter((s) => !this.badSlot(s, m.id)) } : {}),
      off: m.off ?? (pc === null ? 'has sent no fresh load reading (its runner agent sends one every 30 seconds)' : lowDisk(m.disk?.free)),
      free: used.get(m.id)?.free ?? m.limit,
      desktop: [...new Set([...this.started.values()].filter((r) => r.session && r.machine === m.id).map((r) => r.scheme))],
      onScreen: [...new Set([...this.started.values()].filter((r) => r.session && r.machine === m.id && onJob.has(r.name)).map((r) => r.scheme))],
      ...(minionScreens?.has(m.id) ? { screenHeld: true } : {}),
      ...poolRoom(m.limit, used.get(m.id), share),
    }));
    swapSets(waiting, (j) => labelsOf(j.repo, j.id));
    // A runner sized for a bigger job of its swap set is drawn as that job: GitHub may hand it that one.
    const fitJob = (j: PoolJob, as?: { id: number; name: string; size: number }) => fitJobOf(j.repo, as?.name ?? j.name, j.needs.os, as?.id ?? j.id, as?.size ?? j.needs.size);
    const placed = place({ jobs: waiting.filter((j) => !covered.has(`${j.repo}#${j.id}`)), machines, now, lastStart: this.lastStart, warm: this.warm, runners, ...(model ? { fitJob } : {}) });
    const nameOf = (id: number | null) => (id === null ? null : (machines.find((m) => m.id === id)?.name ?? `machine ${id}`));
    for (const [k, f] of [...this.failed]) if (f.until <= now || !listed.has(k)) this.failed.delete(k);
    // Forgotten only once no runner could still hold one of its names: its job ended, and its newest start is past POOL.namesMs.
    let pruned = false;
    for (const [k, t] of [...this.tries]) if (!open.has(k) && now - t.at >= POOL.namesMs) pruned = this.tries.delete(k);
    if (pruned) this.saveTries();
    const said = new Map<string, number>();
    for (const p of placed) {
      const bad = p.machine === null ? pcs.filter((m) => m.schemes.includes(p.job.scheme) && this.d.gate?.on(m.id) && this.badSlot(p.job.scheme, m.id)) : [];
      if (bad.length) p.why = `${p.why} (${bad.map((m) => m.name).join(', ')} refused its scheme's last ${POOL.refusedAfter} starts: one more try ${POOL.badSlotMs / 60_000} min after the last)`;
    }
    // On a machine switched on to the scheduler, its room is the scheduler's: every kind's jobs there booked (Plot 13 S3).
    const gate = this.d.gate;
    const gated = gate ? placed.filter((p) => p.machine !== null && !p.job.watched && !this.failed.has(`${p.job.repo}#${p.job.id}`) && gate.on(p.machine)) : [];
    const booked = gated.length
      ? gate!.ask(
          gated.map((p) => ({
            kind: 'ci' as const,
            key: `${p.job.repo}#${p.job.id}`,
            machine: p.machine!,
            scheme: p.job.scheme,
            size: p.size ?? p.job.needs.size,
            since: p.job.since,
            ship: p.job.ship,
            first: p.job.first,
            seq: p.job.id,
            needs: { os: p.job.needs.os, screen: p.job.needs.session, ...(p.job.needs.msvc ? { msvc: true } : {}), ...(p.job.needs.only === undefined ? {} : { proof: true }) },
            ...(model && fitted.has(p.machine!) && !p.job.needs.session && p.job.needs.only === undefined ? { job: fitJob(p.job, p.after && { ...p.after, size: p.size! }) } : {}),
          })),
          // The scheduler asks the same fits() of the same PC, with the CI jobs its own books have there.
          model && {
            place: (machine) => fitted.get(machine),
            job: (key) => {
              const o = open.get(key);
              if (o) return fitJobOf(o.repo, o.name, osOfRunner(o.runner), o.id, o.size);
              const r = [...this.started.values()].find((x) => `${x.repo}#${x.job}` === key);
              return r && fitJobOf(r.repo, r.jobName, osOfRunner(r.name), r.job, r.size);
            },
          },
        )
      : undefined;
    // A swap set's runners on a machine start biggest first: once one doesn't, the smaller ones after it wait too (#2541).
    const stopped = new Map<string, { id: number; name: string }>();
    for (const p of placed) {
      const key = `${p.job.repo}#${p.job.id}`;
      if (p.machine === null) continue;
      if (!p.job.watched) {
        const set = p.job.swap ? `${p.machine}:${p.job.swap.set}` : '';
        const ahead = stopped.get(set);
        if (ahead) {
          p.why = `starts after "${ahead.name}" (job ${ahead.id}) on ${nameOf(p.machine)}, the next biggest of the jobs GitHub may hand its runner`;
          if (booked?.has(key)) gate!.release('ci', key);
          p.machine = null;
          continue;
        }
        if (set) stopped.set(set, p.after ?? p.job);
        const f = this.failed.get(key);
        if (f) {
          p.machine = null;
          p.why = f.why;
          continue;
        }
        const wait = booked?.get(key);
        if (wait) {
          p.why = `${wait} (the scheduler books ${nameOf(p.machine)})`;
          p.machine = null;
          continue;
        }
        // A slot that kept refusing gets one retry, not one per job placed there this look.
        if (gate?.on(p.machine) && this.badSlot(p.job.scheme, p.machine)) {
          p.why = `waiting on its scheme's one more try on ${nameOf(p.machine)}, which refused its last ${POOL.refusedAfter} starts`;
          if (booked?.has(key)) gate.release('ci', key);
          p.machine = null;
          continue;
        }
        const r = this.begin(p.job, p.machine, labelsOf(p.job.repo, p.job.id), now, p.size);
        if (typeof r !== 'string') {
          look.placed.push({ repo: p.job.repo, job_id: p.job.id, machine: p.machine });
          covered.set(key, r);
          stopped.delete(set);
        } else {
          p.why = `${r} on ${nameOf(p.machine)}`;
          if (booked?.has(key)) gate!.release('ci', key);
        }
        p.machine = null;
        continue;
      }
      said.set(key, p.machine);
      if (this.said.get(key) === p.machine) continue;
      look.placed.push({ repo: p.job.repo, job_id: p.job.id, machine: p.machine });
      this.d.log(`Runner pool (watching): would start ${p.job.repo} "${p.job.name}" (job ${p.job.id}${p.job.ship ? ', a ship' : ''}) on ${nameOf(p.machine)}, place ${p.place} of ${placed.length}`);
    }
    this.said = said;
    // Each waiting pool job's reason, logged when it changes (numbers aside, so a room count moving every look stays
    // quiet): the line is only in memory, and a stall must be readable from the journal afterwards (#2362).
    const waits = new Map<string, string>();
    for (const p of placed) {
      const key = `${p.job.repo}#${p.job.id}`;
      if (p.machine !== null || !p.why || covered.has(key) || p.job.watched) continue;
      const kind = p.why.replace(/(?<![\w.-])\d+(\.\d+)?(?![\w-])/g, '#');
      waits.set(key, kind);
      if (this.waits.get(key) === kind) continue;
      this.d.log(`Runner pool: ${p.job.repo} "${p.job.name}" (job ${p.job.id}) waits: ${p.why}`);
      // The books' wait_why too (#2406): the gate writes only its own refusals, so a job the pool itself kept waiting had none.
      (look.waits ??= []).push({ repo: p.job.repo, job_id: p.job.id, why: p.why });
    }
    for (const j of pending) {
      const key = `${j.repo}#${j.id}`;
      this.pendingAt.set(key, now);
      waits.set(key, PENDING_WHY);
      if (this.waits.get(key) !== PENDING_WHY) this.d.log(`Runner pool: ${j.repo} "${j.name}" (job ${j.id}) waits: ${PENDING_WHY}`);
    }
    this.waits = waits;
    // A job waiting FALLBACK.longWaitMs for a machine is told to its Taskmaster (#2484): from when GitHub queued it, or
    // from when its run stopped being pending (its workflow's own queueing is no wait for a machine).
    for (const k of this.pendingAt.keys()) if (!open.has(k)) this.pendingAt.delete(k);
    this.d.fallback?.waits?.(placed.filter((p) => p.machine === null && p.why && !p.job.watched && !covered.has(`${p.job.repo}#${p.job.id}`)).map((p) => ({ job: p.job, since: Math.max(p.job.since, this.pendingAt.get(`${p.job.repo}#${p.job.id}`) ?? 0), why: p.why! })));
    // P5: a pool job no machine could take (not one waiting for room there) moves on after FALLBACK.afterMs. Citadel's own
    // ships keep their own fallback (tools/land/ci.sh). A heavy job waits for a machine, as it did for the label handout
    // (src/heavy-place.ts), never sent to GitHub's minutes or perigee.
    const fallen = placed.filter((p) => p.machine === null && !p.job.watched && p.job.needs.only === undefined && !(p.job.ship && p.job.first) && !heavyKind(labelsOf(p.job.repo, p.job.id).map((l) => l.toLowerCase())));
    this.d.fallback?.look(
      fallen.map(({ job }) => {
        const none = !covered.has(`${job.repo}#${job.id}`) && noMachine(job, machines);
        return { job, labels: labelsOf(job.repo, job.id), none, reasons: none ? machineReasons(job, machines) : [] };
      }),
      sight.repos,
    );
    if (look.seen.length || look.ran.length || look.placed.length || look.ended.length || look.waits?.length) this.d.store.poolLook(look);
    const lineJob = (j: PoolJob, o: { place: number; step: number; machine: string | null; why: string | null; starting: boolean }): PoolLineJob => ({
      repo: j.repo,
      scheme: j.scheme,
      id: j.id,
      run: j.run,
      name: j.name,
      labels: labelsOf(j.repo, j.id),
      ship: j.ship,
      since: j.since,
      // Its own size: one waiting for a bigger same-label job's room says so in its why.
      size: j.needs.size,
      measured: this.measuredOf(j.repo, j.name),
      pool: !j.watched,
      ...o,
    });
    const after = usedNow();
    const modelFree = (id: number) => {
      const f = fitFor(pcs.find((m) => m.id === id)!);
      if (!f) return 0;
      const share = f.place.share * f.place.threads;
      const ci = f.running.reduce((a, r) => a + Math.min(share, steadyOf(r)), 0);
      return Math.round(Math.max(0, Math.min(share - Math.max(0, f.place.used - f.place.ci) - ci, (f.place.limit ?? Infinity) - ci)) * 10) / 10;
    };
    const startingJobs = waiting.filter((j) => covered.has(`${j.repo}#${j.id}`));
    this.queued = queued;
    const stranded = new Map<number, { job: string; labels: string[] }[]>();
    for (const j of waiting) if (j.needs.os === null && !j.watched) stranded.set(j.scheme, [...(stranded.get(j.scheme) ?? []), { job: j.name, labels: labelsOf(j.repo, j.id) }]);
    this.strandedJobs = stranded;
    const inLine = placed.filter((p) => !covered.has(`${p.job.repo}#${p.job.id}`));
    this.current = {
      at: now,
      watching: !this.d.start,
      line: [
        ...startingJobs.map((j) => lineJob(j, { place: 0, step: stepOf(j, now), machine: nameOf(covered.get(`${j.repo}#${j.id}`)!.machine), why: null, starting: true })),
        ...inLine.map((p, k) => lineJob(p.job, { place: k + 1, step: p.step, machine: nameOf(p.machine), why: p.why, starting: false })),
        // Last in line: GitHub hasn't started their runs.
        ...pending.map((j, k) => lineJob(j, { place: inLine.length + k + 1, step: stepOf(j, now), machine: null, why: PENDING_WHY, starting: false })),
      ],
      machines: machines.map((m) => ({
        id: m.id,
        name: m.name,
        limit: m.limit,
        ...after.get(m.id)!,
        // Placed by the model: its free room is what the steady line leaves past its own use and its jobs' steady levels.
        ...(m.fit ? { model: true, free: modelFree(m.id) } : {}),
        off: m.off,
        disk: m.disk ?? null,
        use: m.use ?? null,
        running: [
          ...[...open.values()].filter((o) => o.runner && o.ranOn === m.id).map((o) => ({ repo: o.repo, scheme: o.scheme, name: o.name, size: o.size, measured: this.measuredOf(o.repo, o.name), runner: o.runner, since: o.startedAt ?? now, pool: o.runner!.toLowerCase().startsWith('pool-'), starting: false })),
          ...[...this.started.values()].filter((r) => r.machine === m.id && !onJob.has(r.name)).map((r) => ({ repo: r.repo, scheme: r.scheme, name: r.jobName, size: r.size, measured: this.measuredOf(r.repo, r.jobName), runner: r.name, since: r.at, pool: true, starting: true })),
        ],
      })),
    };
    return this.current;
  }

  private saveTries() {
    this.d.store.poolSaveTries?.(Object.fromEntries(this.tries));
  }

  /** Start the job's runner in its scheme's lowest free slot, booked at once so the next look doesn't start a second, or say why none (the machine's name follows). */
  private begin(job: PoolJob, machine: number, labels: string[], now: number, size = job.needs.size): Started | string {
    const os = job.needs.os!;
    const prefix = (n: number) => slotPrefix(machine, os, n);
    const busy = new Set<number>();
    for (const r of this.started.values()) if (r.scheme === job.scheme && r.machine === machine && r.os === os) busy.add(r.slot);
    // One desktop job of a scheme at a time on a machine, as its one session runner was: two would draw on one screen.
    // shortcut: a desktop runner started before a server restart isn't in `started`, so one more can start beside it; track open jobs' labels if that bites.
    if (job.needs.session && [...this.started.values()].some((r) => r.scheme === job.scheme && r.machine === machine && r.session)) return 'its scheme already runs a desktop job';
    for (const o of this.open!.values()) {
      // A runner its agent said ended frees its slot (its warm folder) though GitHub may not show the job ended yet.
      if (o.scheme !== job.scheme || !o.runner || this.gone.has(o.runner.toLowerCase())) continue;
      for (let n = 1; n <= MAX_SLOTS; n++) if (o.runner.toLowerCase().startsWith(prefix(n))) busy.add(n);
    }
    const slot = freeSlot(busy);
    if (slot === null) return 'every slot of its scheme is busy';
    const key = `${job.repo}#${job.id}`;
    const again = this.tries.get(key)?.n ?? 0;
    this.tries.set(key, { n: again + 1, at: now });
    this.saveTries();
    const name = poolName(machine, os, slot, job.id, again);
    const rec: Started = { name, repo: job.repo, machine, job: job.id, labels, at: now, scheme: job.scheme, os, slot, size, jobName: job.name, took: false, ran: false, session: job.needs.session, ship: job.ship };
    this.started.set(name, rec);
    this.lastStart.set(job.scheme, now);
    const fail = (why: string, refusal = true) => {
      this.started.delete(name);
      // Its booking on a machine switched on to the scheduler frees with it (Plot 13 S3).
      this.d.gate?.release('ci', key);
      // An agent that couldn't be reached is offline's business, not a refusal to start. Nor is one busy with another job
      // or draining its slots for an update (its answer ends "try again when it ends"): it starts the next one after.
      const slot = `${job.scheme}:${machine}`;
      if (refusal && !agentBusy(why)) {
        if (this.d.gate?.on(machine)) this.slotRefused.set(slot, { n: (this.slotRefused.get(slot)?.n ?? 0) + 1, why: why.slice(0, 200), at: this.d.now() });
        else this.refused.set(machine, { n: (this.refused.get(machine)?.n ?? 0) + 1, why: why.slice(0, 200) });
      } else if (this.slotRefused.get(slot)) delete this.slotRefused.get(slot)!.trying; // not an answer: its retry may go again
      this.failed.set(key, { until: this.d.now() + POOL.startAgainMs, why: `its runner didn't start (${why.slice(0, 200)}); trying again shortly` });
      this.d.log(`Runner pool: couldn't start ${name} for ${job.repo} "${job.name}" (job ${job.id}): ${why}`);
    };
    // Its scheme's one retry on a slot that kept refusing: no other goes there until this one's answer.
    const slotWas = this.slotRefused.get(`${job.scheme}:${machine}`);
    if (slotWas && slotWas.n >= POOL.refusedAfter) slotWas.trying = true;
    this.d.log(`Runner pool: starting ${name} for ${job.repo} "${job.name}" (job ${job.id}${job.ship ? ', a ship' : ''})`);
    this.d.start!({ repo: job.repo, scheme: job.scheme, machine, os, slot, labels, job: job.id, again }).then(
      (r) => {
        if (r.ok) {
          this.refused.delete(machine);
          this.slotRefused.delete(`${job.scheme}:${machine}`);
        } else fail(r.output.trim().split('\n').at(-1) || 'the agent refused');
      },
      (err: unknown) => fail(err instanceof Error ? err.message : String(err), false),
    );
    return rec;
  }
}
