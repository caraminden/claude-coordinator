// The runner pool's pure placer (split from src/runner-pool.ts, #2566): its numbers, the line, place(), poolRoom, settle,
// the CPU-learning helpers and the view's types. No state and no store; RunnerPool (src/runner-pool.ts) drives it and
// re-exports all of it.
import { type Fit, type FitJob, type FitPlace, type FitRunning, fits as modelFits, holdsNothing, steadyOn, waitWords } from './job-profile.ts';
import type { OwnerUse } from './owner-busy.ts';
import { runnerLabel } from './ci-runner.ts';
import { HEAVY_SIZES, heavyKind } from './heavy-place.ts';
import { rank } from './machine-rank.ts';
import { type ToolId, type ToolsFound, jobTools } from './ci-tools.ts';
import { links, toolsWhy } from './runner-fallback.ts';
import type { DiskUse } from './pool-disk.ts';
/** The pool's numbers, in one place: starting values (#2264), changed only here. */
export const POOL = {
  /** How often ShipWatch looks at every repo's runs (src/ci-ships.ts SHIP_POLL_MS). */
  pollMs: 15_000,
  /** Each this long a job has waited moves it up one step in the line. */
  moveUpMs: 10 * 60_000,
  /** A job too big for the room that opens up holds its machine after this long. */
  bigHoldMs: 2 * 60_000,
  /** A job with no machine this long rings people (CI health); GitHub cancels a queued self-hosted job after 24 h. A starting number. */
  stuckMs: 2 * 3600_000,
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
  /** This many runners started for a queued job and stopped with none taken: GitHub isn't handing it out, so CI health restarts its run (#3117). */
  untakenAfter: 3,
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
   * On a machine, a scheme whose starts there were refused POOL.refusedAfter times in a row
   * sends none there for this long, then tries one (Cara, 2026-11-29, "Yes, per scheme and machine", #2440).
   */
  badSlotMs: 15 * 60_000,
  /**
   * A machine whose desktop start was refused because nobody is signed in at its console (#2594) takes no desktop job for
   * this long, then one start of a waiting desktop job checks it again. It isn't a refusal: its other jobs go on, and no
   * badSlotMs wait.
   */
  consoleRecheckMs: 2 * 60_000,
  /** It reads as signed out (Machines page, its owner's notice, CI health) until a desktop start there works, or this long passes with none refused. */
  consoleForgetMs: 10 * 60_000,
  /** A running run's jobs are read again at least this often when GitHub says the run didn't change (API budget, P0). */
  runningMs: 60_000,
  /** An ended job's row is kept this long, then pruned (once a day). */
  keepMs: 7 * 86_400_000,
  /** Threads a job counts as: a plain CI job, and a heavy kind by its `citadel-heavy-<kind>` label (an unknown kind as a build). */
  sizes: { ci: 4, heavy: HEAVY_SIZES as Readonly<Record<string, number>>, heavyUnknown: HEAVY_SIZES.apk },
  /**
   * A job kind's (repo and job name) measured runs (#2333): each run's figure is this percentile of its runner's samples,
   * and the books keep each kind's last `runs` past keepMs. The pool sizes a CI job by its profile (sizeOfKind); these
   * figures size a running job's booking as it grows (#2526), and, by learnedSize, a job where the model doesn't judge (a
   * test-box VM, a desktop or perf job: Needs.books) and the scheduler's turns, builds and GPU jobs (less stale peaks, #2406).
   * A run with fewer than `samples` samples is not measured (its books' cores stay empty): on 2026-11-30 a 30-second ToC
   * flake, one 0.8-thread sample and its kind's only run, booked the next three at 1 thread and one ran at 21.4 (#2526).
   * A kind of nothing but such runs is sized by src/job-profile.ts shortProfile instead (#2819).
   * Counted by samples, not time, so a long job a restart caught near its end isn't sized by its last one or two.
   */
  measure: { runs: 10, pct: 0.9, stale: { step: 3, after: 5, over: 1.5 }, samples: 3 },
  /** How long ago a job still running can have started for its samples to be read back after a restart (#2858): the longest CI job of Dec 15-22 ran 20 min. */
  readBackMs: 2 * 60 * 60_000,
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
} as const;

/** One CI runner's CPU at its agent's newest sample (src/ci-load.ts runnerThreads), the pool's or any other. */
export interface RunnerCpu {
  os: Os;
  /** owner/name, lowercase; '' when its agent couldn't read it. */
  repo: string;
  name: string;
  /** Its folder: a pool slot's ends `<repo name>/slot-<n>`, or `desktop-<n>` for one in a signed-in session (runner-slot.ps1). */
  dir: string;
  /** Threads it used, on average since the sample before. */
  threads: number;
  /** Memory its whole tree held at the sample, in bytes (friends' PCs F5); left out: its agent sent none. */
  mem?: number;
  /** `mem` counts memory its processes share once (#2905); left out: once for each of them (Windows, or a Linux agent before it). */
  pss?: boolean;
  /** When the sample was taken (ms). */
  at: number;
}

/** How a pool slot's folder can end: a service's `slot-<n>`, or `desktop-<n>` in a signed-in session (a test VM's, #2825). A slot number runs one job at a time, so only one of them is in a sample. */
export const slotTails = (repo: string, slot: string): string[] => ['slot', 'desktop'].map((kind) => `/${repo.toLowerCase().split('/').at(-1)}/${kind}-${slot}`);

/**
 * The sample of the runner a job ran on: a pool runner's by its slot's folder (the agent reads a folder's runner name
 * once, and a slot's next runner has another), any other runner's by name and repo (one PC's runners of two repos can
 * share a name).
 */
export function runnerCpuOf(runner: string, repo: string, cpu: readonly RunnerCpu[]): RunnerCpu | null {
  const slot = /^pool-m\d+-([wl])(\d+)-/i.exec(runner);
  if (slot) {
    const os: Os = slot[1].toLowerCase() === 'l' ? 'linux' : 'windows';
    const tails = slotTails(repo, slot[2]);
    return cpu.find((c) => c.os === os && tails.some((t) => c.dir.replaceAll('\\', '/').toLowerCase().endsWith(t))) ?? null;
  }
  return cpu.find((c) => c.name.toLowerCase() === runner.toLowerCase() && c.repo === repo.toLowerCase()) ?? null;
}

/** The nearest-rank percentile `p` (0 to 1) of `xs`; null for none. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length))) - 1];
}

/**
 * The runs (newest first) a kind's learned size (src/sched-watch.ts learnedSize) and its memory (RunnerPool's measuredOf) count: all but the stale peaks (#2406, ToC's check; #2569, Cantrips' check). A run
 * POOL.measure.stale.step or more back that is over every newer run is stale when it is within POOL.measure.stale.over
 * times the newest `step` runs: the kind now takes fewer workers (capped under its old name), and p90 over `runs` runs
 * held its old size until the old runs aged out, about nine runs. A cliff, a run over `over` times them, waits until it is
 * POOL.measure.stale.after back and over `over` times every newer run: a few low runs (cancelled, failed fast) are not
 * enough, while ToC's capped runs read 2.2 to 12.2 threads, never half of its old 20. So three low runs shrink a size by
 * at most a third, and one short run never does.
 */
export function countedRuns(runs: readonly number[]): readonly number[] {
  const { step, after, over } = POOL.measure.stale;
  const recent = Math.max(0, ...runs.slice(0, step));
  let newer = 0;
  return runs.filter((r, i) => {
    const stale = (i >= step && r > newer && r <= over * recent) || (i >= after && r > over * newer);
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

/**
 * A CI job kind's size, in threads (spec section 3, rules 1, 2 and 12): its profile's steady level (src/job-profile.ts,
 * the pool-wide one, a Windows run already corrected), rounded up to a tenth; the spec's number from its labels before
 * any trace. Where the model doesn't judge, a job keeps learnedSize's (Needs.books). None counts over the most CI may use on a machine lending its scheme (`most`), since a size no machine fits would wait
 * for ever and never be measured again.
 */
export function sizeOfKind(spec: number, steady: number | null | undefined, most = Infinity): number {
  if (steady == null) return spec;
  return Math.min(Math.max(0.1, Math.ceil(steady * 10 - 1e-9) / 10), Math.max(spec, most));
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
   * Its size where the profile model doesn't judge it (a test-box VM; a desktop or perf job anywhere): learnedSize, the
   * old rules 2, 3 and 5 kept for those places (#2672: "Test VMs stay as they are"). Left out: `size`.
   */
  books?: number;
  /**
   * A plain Windows job of a scheme that builds Rust links with MSVC (Visual Studio Build Tools): it goes only where the
   * runner agent didn't report it missing (#2390). Left out: it needn't.
   */
  msvc?: true;
  /** The tools its scheme picked for its Windows jobs (src/ci-tools.ts, #2576), the GPU on a perf job only. Left out: none. */
  tools?: readonly ToolId[];
  /**
   * A `proof-pc-<machine id>` label (F9: .github/workflows/machine-proof.yml): a few-second proof that a PC just set up runs a
   * job. It runs only on that machine, first in line, and takes no room (it lasts seconds). Left out: an ordinary job.
   */
  only?: number;
}

/** The label a proof job names its machine by. */
export const proofLabel = (machine: number) => `proof-pc-${machine}`;

/**
 * A job's needs from its labels and its scheme's name (`self-hosted` and case ignored); `rust`: its scheme builds Rust (server.ts:
 * a Cargo.toml at its repo's root); `picked`: the CI tools its scheme picked (src/ci-tools.ts).
 */
export function needsOf(labels: readonly string[], schemeName: string, rust = false, picked: readonly ToolId[] = []): Needs {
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
  const tools = jobTools(picked, os, !!slug && ls.includes(`${slug}-perf`));
  return { os, session, size, ...(rust && os === 'windows' && !session ? { msvc: true as const } : {}), ...(tools.length ? { tools } : {}) };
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
  /**
   * Its run already has a started or finished job: when the run's first job was queued (ms). It goes ahead of fresh runs'
   * jobs in its step, the oldest run first (#2579). Left out: nothing of its run has started.
   */
  runBegan?: number;
  needs: Needs;
  /** The pool only watches (no `start`): placed to show where it would start, it takes no room and holds no machine. */
  watched?: boolean;
  /** The waiting jobs GitHub may hand its runner (swapSets()), biggest first, when there are others; `set` is its labels'. */
  swap?: { set: string; jobs: readonly { id: number; name: string; size: number; books?: number }[] };
  /** A standby runner for this swap set while GitHub's lists are wrong (src/pool-standby.ts): last in line, after every job seen. */
  standby?: string;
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
  /** Threads CI may use there at most: the owner's CI limit, else its threads (turns there book their room through the scheduler, so they no longer take a share off it). */
  limit: number;
  /** Threads free for CI now: `limit` less what CI uses there, booked or measured, whichever is more (a test-box VM's room: a PC's is fits()'s). */
  free: number;
  /** P5: the owner's CI limit; a job within it waits for room there, never falls back. Left out: `limit` (the server sends both the same since turns stopped taking a share). */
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
  /** A minion's Windows tools hold its screen (through the scheduler, Plot 13 S3): no desktop job goes there. */
  screenHeld?: boolean;
  /** Its Windows runner agent found MSVC (Visual Studio Build Tools' C++ tools) there; null or left out: it didn't say (#2390). */
  msvc?: boolean | null;
  /** Which of the CI tools (src/ci-tools.ts) its Windows runner agent found there, MSVC's word included; null or left out: it didn't say. */
  tools?: ToolsFound | null;
  /** Citadel's disk there (friends' PCs F3): free space under DISK.minFreeGb starts nothing; left out: not measured. */
  disk?: DiskUse | null;
  /** A test VM whose PC's owner is busy: that PC, whose narrower room its `free` is held to (#3162). */
  heldTo?: number;
  /**
   * A PC's CI is placed by the profile model (#2543; every PC since #2672): the PC as fits() asks of it, the CI jobs there
   * with their starts, and its allowed chance (its self-check's; left out, PROFILE.risk). With it, fits() alone decides its
   * CPU room: `free`, `aged`, `slack` and `left` are not read. Left out: a test-box VM, or a PC with no fresh reading.
   */
  fit?: { place: FitPlace; running: readonly FitRunning[]; risk?: number; guests?: { ci: number; vms: readonly { id: number; used: number }[] } };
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
  /** The room checked where it starts, which its runner books, or waits for by the books; `after`: the other job of its swap set that is for. */
  size?: number;
  after?: { id: number; name: string };
}

/** A runner's or job's swap set: its repo and labels. */
export const swapKey = (repo: string, labels: readonly string[]) => `${repo}|${labels.map((l) => l.toLowerCase()).sort()}`;

/**
 * GitHub hands a runner any waiting job of its repo its labels cover, not only its own (#2522), so place() sizes the n-th
 * runner of a label set on a machine as the n-th biggest of those jobs by threads (#2541), and fits() counts its memory as the
 * n-th biggest by memory (FitJob.handed): whichever n GitHub hands them fit the room checked. A job with a label of its own
 * (the kit's per-job label) gets no set.
 */
export function swapSets(jobs: readonly PoolJob[], labelsOf: (j: PoolJob) => readonly string[]): void {
  const lower = new Map(jobs.map((j) => [j, labelsOf(j).map((l) => l.toLowerCase())]));
  for (const j of jobs) {
    const mine = new Set(lower.get(j));
    const may = j.needs.only === undefined ? jobs.filter((k) => k.repo === j.repo && k.needs.only === undefined && lower.get(k)!.every((l) => mine.has(l))) : [];
    if (may.length > 1) j.swap = { set: swapKey(j.repo, lower.get(j)!), jobs: may.map((k) => ({ id: k.id, name: k.name, size: k.needs.size, ...(k.needs.books === undefined ? {} : { books: k.needs.books }) })).sort((a, b) => b.size - a.size || a.id - b.id) };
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

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A job's step: its kind's, less one each MOVE_UP_MS it has waited, never past the first. */
export function stepOf(job: Pick<PoolJob, 'ship' | 'first' | 'since'>, now: number): number {
  const base = job.ship ? (job.first ? 0 : 1) : 2;
  return Math.max(0, base - Math.floor(Math.max(0, now - job.since) / POOL.moveUpMs));
}

/**
 * A started run's jobs first, the oldest run first, then oldest job first (#2579; Cara, 2026-12-01: "give priority to jobs
 * that are split such that we dont have them unnecessarily wait with only half dont which is useless on its own").
 */
export const runFirst =
  <J extends { runBegan?: number }>(old: (a: J, b: J) => number) =>
  (a: J, b: J) =>
    (a.runBegan ?? Infinity) - (b.runBegan ?? Infinity) || old(a, b);

/**
 * The line: by step; in each step the jobs of runs already started first, the oldest run first (#2579: an order, so no
 * room is held for them); then ships (steps 0 and 1) oldest first; the rest taking turns between schemes, the one whose
 * last start is oldest (never: before any) next, each its own oldest job, and a scheme that goes moves to the back.
 */
export function line(jobs: readonly PoolJob[], now: number, lastStart: ReadonlyMap<number, number>): { job: PoolJob; step: number }[] {
  const old = (a: PoolJob, b: PoolJob) => a.since - b.since || a.id - b.id;
  const by = [0, 1, 2].map(() => [] as PoolJob[]);
  // A proof job is a few seconds on the one PC it names: ahead of every ship, so it never waits on one (F9).
  const proofs = jobs.filter((j) => j.needs.only !== undefined && !j.standby);
  for (const j of jobs) if (j.needs.only === undefined && !j.standby) by[stepOf(j, now)].push(j);
  const first = runFirst(old);
  const going = by[2].filter((j) => j.runBegan !== undefined).sort(first);
  const out = [...proofs.sort(old).map((job) => ({ job, step: 0 })), ...[0, 1].flatMap((step) => by[step].sort(first).map((job) => ({ job, step }))), ...going.map((job) => ({ job, step: 2 }))];
  const queues = new Map<number, PoolJob[]>();
  for (const j of by[2].sort(old)) if (j.runBegan === undefined) (queues.get(j.scheme) ?? queues.set(j.scheme, []).get(j.scheme)!).push(j);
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
  for (const job of jobs) if (job.standby) out.push({ job, step: 2 });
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

/** Whether a machine is a test-box VM. */
export const isTestVm = (m: Pick<PoolMachine, 'vm' | 'session'>): boolean => !!(m.vm ?? m.session);

/**
 * The test VM rule, for both placers, CI health (able, room) and oversize: a test-box VM takes only jobs that need its screen while a PC could fit the
 * job, on now or not. A VM has no build tools (Peek's `bench` failed to link on one, 2026-11-29, no MSVC) and shares its
 * host's CPU anyway (#2363). `fits` are the machines that could run it; `pcs`, the PCs that keep it off the VMs; `can`, who may take it.
 */
export function pcsFirst<M>(fits: M[], o: { screen: boolean; vm(m: NoInfer<M>): boolean; holds(m: NoInfer<M>): boolean }): { pcs: M[]; can: M[] } {
  const pcs = o.screen ? [] : fits.filter((m) => !o.vm(m) && o.holds(m));
  return { pcs, can: pcs.length ? pcs : fits };
}

/** The threads a job books: the old rules' size (Needs.books) where the profile model doesn't judge it, as on a test-box VM (#2672: "Test VMs stay as they are"), else its own. */
export const bookedSize = (old: boolean, n: Pick<Needs, 'size' | 'books'>): number => (old ? (n.books ?? n.size) : n.size);

/** The job a machine's next runner for this one is sized as: its set's next biggest there (swapSets()), runners before it cover bigger ones; undefined: itself. */
const nextOf = (job: PoolJob, machine: number, runners: ReadonlyMap<string, number>) => job.swap?.jobs[runners.get(`${machine}:${job.swap.set}`) ?? 0];

/** The threads a job is held to a machine's CI limit at: its steady level there where the model judges it, else its booked size; never over the PC's share. */
export function limitSize(job: PoolJob, m: PoolMachine, runners: ReadonlyMap<string, number>, fitJob: PlaceIn['fitJob']): number {
  const as = nextOf(job, m.id, runners);
  const judged = !!m.fit && !job.needs.session;
  return Math.min(judged && fitJob ? steadyOn(fitJob(job, as), m.fit!.place.id) : bookedSize(!judged, as ?? job.needs), m.most ?? Infinity);
}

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
    const out = (machine: number | null, why: string | null, sized?: number): Placed => ({ job, place: k + 1, step, machine, why, ...(sized === undefined ? {} : { size: sized }) });
    const n = job.needs;
    const free = job.watched ? seen : real;
    const after = (m: PoolMachine) => nextOf(job, m.id, runners);
    // Where the model doesn't judge the job (no `fit`, or a desktop or perf job) it keeps the old rules' size (Needs.books).
    const size = (m: PoolMachine) => bookedSize(!m.fit || n.session, after(m) ?? n);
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
    if (runs.length && !fits.length) return out(null, toolsWhy(runs, n));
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
    const sizeOn = (m: PoolMachine) => limitSize(job, m, runners, i.fitJob);
    const { pcs, can } = pcsFirst(fits, { screen: n.session, vm: isTestVm, holds: (m) => (m.cap ?? m.limit) >= sizeOn(m) });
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
      // Test VMs held to their PC's room share it: what starts on it, or on one of them, is gone for the rest in this same look.
      for (const v of i.machines)
        if (v.id !== fit.id && v.heldTo !== undefined && v.heldTo === (fit.heldTo ?? fit.id)) {
          seen.set(v.id, seen.get(v.id)! - need(fit));
          if (!job.watched) real.set(v.id, real.get(v.id)! - need(fit));
        }
      if (n.session) screens.add(`${fit.id}:${job.scheme}`);
      const a = after(fit)?.id === job.id ? undefined : after(fit);
      const placed = { ...out(fit.id, null), size: size(fit), ...(a ? { after: { id: a.id, name: a.name } } : {}) };
      if (job.swap) runners.set(`${fit.id}:${job.swap.set}`, (runners.get(`${fit.id}:${job.swap.set}`) ?? 0) + 1);
      return placed;
    }
    // Only a machine whose whole limit fits it is waited for (held): holding one it can never fit would starve it.
    const big = open.filter((m) => m.limit >= (fjOn(m) ? sizeOn(m) : size(m)));
    const least = fjOn(open[0]) ? Math.round(sizeOn(open[0]) * 10) / 10 : size(open[0]);
    if (!big.length) return out(null, `too big for now: needs ${plural(least, 'thread')}, and the most CI may use on any machine for it is ${Math.max(...open.map((m) => m.limit))}${behind(open[0])}${away}`);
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
      // A small job over in seconds (#2819) holds nothing, as src/scheduler.ts has it.
      if (i.now - job.since < POOL.bigHoldMs || job.watched || job.standby || holdsNothing(fj)) return out(null, words);
      if (!modelFits(best.fit!.place, [], fj, { seed, risk: best.fit!.risk }).ok) return out(null, `${words}; the PC's own use leaves too little to hold it for`);
      held.set(best.id, job);
      return out(null, `${words}; nothing smaller starts there meanwhile`);
    }
    const room = `room on ${name(best.id)}: needs ${plural(need(best), 'thread')}, ${Math.max(0, free.get(best.id)!)} free${behind(best)}`;
    // Waiting for room by the books (a test-box VM's): the size its why names.
    if (i.now - job.since < POOL.bigHoldMs || job.watched || job.standby) return out(null, room + away, size(best));
    // Its owner's own use (a game, say) leaves less than it needs even once CI there ends: holding would only stop the jobs that fit.
    const forgiven = old && best.most !== undefined && best.left !== undefined ? Math.min(best.slack ?? Infinity, slackOf(best.most, need(best)), best.most - best.left) : 0;
    if ((best.left ?? Infinity) + forgiven < need(best)) return out(null, `${room}; the PC's own use leaves too little to hold it for${away}`, size(best));
    held.set(best.id, job);
    return out(null, `${room}; nothing smaller starts there meanwhile${away}`, size(best));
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
  /** A test VM: the PC it runs on (machines.vm_of). Its jobs count on that PC where the profile model places (guestsOf). */
  host?: number;
  /** Its memory at its agent's newest fresh sample, in bytes (#2544): fits() plans CI's memory peaks under it. Null or left out: not read. */
  mem?: { total: number; free: number } | null;
  /** Threads its owner keeps for themselves ("Keep for me" on its CI card, #2544): new jobs plan this many fewer. Left out: none; a VM never has any. */
  keep?: number;
}

/** A whole PC's CPU at its agent's newest sample: Windows's host counters with its VMs, or a plain Linux PC's (src/ci-load.ts pcThreads). */
export interface PcUse {
  threads: number;
  used: number;
}

/**
 * What a job kind's runs measured: its profile's steady level in threads, over how many traced runs (#2672); null before
 * any. `mem`: the percentile of the memory its runs peaked at, in GB (friends' PCs F5); left out until a run with a memory
 * sample ended.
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
  /** What its kind's profile measured: its steady level, which its size comes from once there is one (#2333, #2672). */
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
  /** The larger of `booked` and `measured`, which `free` is the limit less. */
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
