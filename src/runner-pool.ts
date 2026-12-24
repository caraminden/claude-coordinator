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
// The pure part (the line, place(), poolRoom, settle) lives in src/pool-place.ts, re-exported here. RunnerPool reads ShipWatch's look (src/ci-ships.ts) and the store.
import type { ToolId } from './ci-tools.ts';
import type { SchedGate } from './sched-gate.ts';
import { type FitJob, type FitRunning, type Profile, runningAs, type Step, type TraceSample, highestOf, traceOf } from './job-profile.ts';
import { fitPlaceOf, guestsOf, modelFree, osOfRunner, vmsOf } from './pool-fit.ts';
import { type Oversize, oversizeOf, type PoolKind } from './pool-oversize.ts';
import { heavyKind } from './heavy-place.ts';
import type { PoolSight } from './ci-ships.ts';
import type { PoolLook, PoolRow, PoolTries } from './db/runner-pool.ts';
import { type FallbackLook, links, machineReasons, noMachine } from './runner-fallback.ts';
import { poolName, slotPrefix, MAX_SLOTS, type SlotReport } from './runner-slots.ts';
import { lowDisk } from './pool-disk.ts';
import type { PoolBackup } from './pool-backup.ts';
import { giveWay, STANDBY, standbyJob, standbyName, type StandbySet, standbySets, standbyTag } from './pool-standby.ts';
import {
  bookedSize,
  countedRuns,
  isTestVm,
  learnedSize,
  limitSize,
  type Measured,
  type Needs,
  needsOf,
  type Os,
  pcsFirst,
  PENDING_WHY,
  percentile,
  place,
  POOL,
  type PoolJob,
  type PoolLineJob,
  type PoolMachine,
  type PoolPc,
  poolRoom,
  type PoolRunner,
  type PoolView,
  type RunnerCpu,
  runnerCpuOf,
  settle,
  sizeOfKind,
  stepOf,
  swapKey,
  swapSets,
  type Took,
} from './pool-place.ts';

export * from './pool-disk.ts';
export * from './pool-place.ts';

/** A job with no machine for POOL.stuckMs: the pool's reason, and `queuedAt`, when GitHub queued it. */
export type StuckJob = { repo: string; scheme: number; job: string; run: number; queuedAt: number; why: string; whyAt: number };
/** A reason with its numbers aside, so one whose room count only moves is the same reason. */
const reasonKind = (why: string) => why.replace(/(?<![\w.-])\d+(\.\d+)?(?![\w-])/g, '#');

type Open = { repo: string; id: number; run: number; scheme: number; name: string; size: number; books?: number; runner: string | null; ranOn: number | null; startedAt: number | null };

/** A one-job runner the pool started, until its agent says it ended or stopped, its job ends, or it is forgotten. */
type Started = PoolRunner & { scheme: number; os: Os; slot: number; size: number; jobName: string; took: boolean; ran: boolean; session: boolean; ship: boolean; told?: boolean; standby?: string; tookAt?: number; booked?: boolean; moved?: boolean; done?: boolean; dropped?: boolean };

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
  scheme(repo: string): { id: number; name: string; rust?: boolean; tools?: readonly ToolId[] } | null;
  /** owner/name of the repo whose ships go first (Citadel's own), lowercase; null when unknown. */
  first(): string | null;
  machines(): PoolPc[];
  store: {
    poolLook(look: PoolLook): void;
    poolOpen(): PoolRow[];
    poolLastStarts(): { project_id: number; at: number; machine: number | null }[];
    /** Each job kind's last `runs` measured runs, newest first (#2333); left out, none. */
    poolMeasured?(runs: number): { repo: string; name: string; cores: number; mem_gb?: number | null }[];
    /** The job kinds ended since `since` and each machine's runner names, for oversize() (#2554); left out, only the kinds seen since the restart. */
    poolKinds?(since: number): { kinds: { repo: string; name: string; project_id: number; labels: string; ended_at: number }[]; ran: { ran_on: number; runner: string }[] };
    /** Each job's runner starts so far and the newest one's time, as poolSaveTries last kept them (#2364); left out, none are kept. */
    poolTries?(): Record<string, PoolTries>;
    poolSaveTries?(tries: Record<string, PoolTries>): void;
    /** When each job's run was last seen pending, kept across restarts (#2956); left out, not kept. */
    poolPending?(): Record<string, number>;
    poolSavePending?(pending: Record<string, number>): void;
  };
  /** Every runner's stored samples since `since`, oldest first (CiLoad.runnerSamples), for the jobs running through a restart (#2858); left out, none. */
  samples?(since: number): { machine: number; cpu: readonly RunnerCpu[] }[];
  log(line: string): void;
  now(): number;
  /** Start one one-job runner (src/runner-slots.ts RunnerSlots.start); rejects, or answers ok false, when it didn't start. Left out, the pool only watches. */
  start?(ask: { repo: string; scheme: number; machine: number; os: Os; slot: number; labels: string[]; job: number; again: number; standby?: string }): Promise<{ name: string; ok: boolean; output: string }>;
  /** Take a pool runner off GitHub while it's idle, which stops it (a standby giving way, or the backup off: src/pool-standby.ts). */
  stop?(r: { repo: string; scheme: number; name: string }): void;
  /** Take off GitHub the idle standbys started before `before` (a restart's: this pool doesn't know them). */
  sweep?(r: { repo: string; scheme: number; before: number }): void;
  /** P5: each look's pool jobs, whether any machine could take each, and the repos whose jobs were read (src/runner-fallback.ts); left out, none falls back. */
  fallback?: { look(jobs: FallbackLook[], read: ReadonlySet<string>): void; waits?(jobs: { job: PoolJob; since: number; why: string }[]): void };
  /** The one job scheduler (Plot 13 S3, src/sched-gate.ts): a job placed on a machine switched on to it starts only once booked there. Left out, none is. */
  gate?: Pick<SchedGate, 'ask' | 'release' | 'moved' | 'held' | 'screensHeld'>;
  /** The profile model's facts (src/pool-watch.ts PoolWatch.model): it sizes CI jobs and places them on every PC lending CI (#2672); left out, none is placed by it and jobs count at their spec sizes. */
  model?(): { profile(repo: string, name: string, os: Os | null): Profile | null; kwin(machine: number): number; risk(machine: number): number };
  /** The backup for when GitHub's lists lie (#2638): hears which runners took a job and which stopped idle, and holds starts while GitHub's queue is down. */
  backup?: Pick<PoolBackup, 'idle' | 'took' | 'mayStart' | 'started' | 'listsWrong'>;
}

/** How long after a start holds() waits for machines to connect: their agents redial for 2 min, then at most 70 s apart (public/runner-agent.mjs reconnectWait). */
export const RECONNECT_MS = 3 * 60_000;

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
 * runner-slot.ps1's refusal of a desktop start when nobody is signed in at the console (#2594): its `[no-console]` marker,
 * or the words a copy from before the marker says (agents take the new script by self-update, between jobs).
 */
export function noConsole(why: string): boolean {
  return /\[no-console\]|nobody is signed in at the console/.test(why);
}

/**
 * A job's sizes from its kinds' (one, or a standby set's) runs and profiles, the biggest of them (#2672): `books`, the old
 * rules' learnedSize, where the model doesn't judge it (a test-box VM; a desktop or perf job, whose `size` it is too); `size`
 * otherwise, its profile's steady level (sizeOfKind).
 */
function sizeNeeds(needs: Needs, runs: readonly (readonly number[])[], steady: readonly (number | null | undefined)[], most: number): void {
  const spec = needs.size;
  needs.books = Math.max(...runs.map((r) => learnedSize(spec, r, needs.os, most)));
  needs.size = needs.session ? needs.books : Math.max(...steady.map((t) => sizeOfKind(spec, t, most)));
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
  private savedPending = '{}';
  /** Jobs that waited POOL.stuckMs for a machine, by `repo#job`, until one leaves GitHub's queue: a runner starting for it, or a list not read, leaves it. */
  private stuckJobs = new Map<string, StuckJob>();
  /** Repos a look has read since the start: before that, stuck() doesn't know. */
  private lookedRepos = new Set<string>();
  private started = new Map<string, Started>();
  /** A job whose runner didn't start: not tried again before `until`, and `why` says what went wrong. */
  private failed = new Map<string, { until: number; why: string }>();
  /**
   * Runners started so far per job (`repo#job`) and the newest one's time, so a later one for the same job gets a name of its
   * own (poolName's `again`). Kept in the books across restarts (#2364): on Nov 28 a job's runner took another job, Citadel
   * restarted, and the job's next runner got the first one's name back, which the first one's cleanup then took off GitHub.
   */
  private tries = new Map<string, { n: number; at: number }>();
  /**
   * Each scheme's starts refused in a row on a machine (`<scheme>:<machine>`), the last refusal's words, when it was, and
   * whether its one retry is out: only a start of that scheme there clears it, not another scheme's (Cara, 2026-11-29).
   */
  private slotRefused = new Map<string, { n: number; why: string; at: number; trying?: true }>();
  /** Each machine whose last desktop start was refused for no console session (#2594): when that began, and the newest refusal. */
  private noConsole = new Map<number, { since: number; at: number }>();
  /** Each scheme's queued jobs at the last look, for able(): their needs, and the size place() held each to a machine's CI limit at. */
  private queued = new Map<number, { needs: Needs; sizes: ReadonlyMap<number, number> }[]>();
  /** Each scheme's queued jobs whose labels name no runner the pool serves, at the last look (#2385). */
  private strandedJobs = new Map<number, { job: string; labels: string[] }[]>();
  /** Each job kind's measured runs (threads), newest first, at most POOL.measure.runs (#2333): its size where the model doesn't judge (Needs.books). */
  private runs = new Map<string, number[]>();
  /** Each job kind's runs' memory peaks in GB, newest first, at most POOL.measure.runs (friends' PCs F5). */
  private memRuns = new Map<string, number[]>();
  /** A running job's runner samples so far (threads), and the newest one's time. */
  private taking = new Map<string, { at: number; threads: number[]; mem: number; seen: TraceSample[] }>();
  /** The samples from before a restart are read back (readBack). */
  private readBackDone = false;
  private current: PoolView = { at: 0, line: [], machines: [], watching: true };
  /** Each machine's last end of a CI job there (ms), by its agent's word or the job leaving GitHub's lists (#2363). */
  private endedAt = new Map<number, number>();
  /** Pool runners (lowercase) their agent said ended or stopped, while their job may still read as running. */
  private gone = new Set<string>();
  /** Each set's standbys that have ended (#2639): the next one's id, so its books row is its own (standbyJob). */
  private spareGen = new Map<string, number>();
  /** Standbys taken off GitHub whose agent hasn't said their runner stopped: their slot stays busy till it does. */
  private leaving = new Map<string, { scheme: number; machine: number; os: Os; slot: number; at: number }>();
  /** Standbys done with since the last look, booked by the gate: their books rows end in the next look. */
  private spareEnded: { repo: string; job_id: number }[] = [];
  /** The last standby name's time (standbyTag()), so no two are the same. */
  private tagAt = 0;
  /** Each job kind's scheme, newest labels and when it was last seen or ended (#2554), for oversize(). */
  private kinds = new Map<string, PoolKind>();
  /** The OSes each machine has run pool jobs on, by its runners' names (#2554): an offline machine's OS isn't read, but it still lends. */
  private osRan = new Map<number, Set<Os>>();

  /** When this pool began: a standby named before it is a restart's, which it doesn't know (sweep). */
  private born: number;
  /** The repos whose standbys from before a restart were swept: once each, the first look the backup is on. */
  private swept = new Set<string>();

  constructor(d: PoolDeps) {
    this.d = d;
    this.born = d.now();
  }

  view(): PoolView {
    return this.current;
  }

  /**
   * Threads CI's jobs on one OS of a machine are booked for, as the pool's room books them (its jobs there by size and its
   * runners not on one yet): what its owner's own use is reckoned without (src/owner-busy.ts ownerCpu, #2382). A pool
   * runner's OS is in its name; any other runner's is the sample that lists it (`cpu`), and one no sample lists isn't counted.
   */
  bookedOn(machine: number, os: Os, cpu: readonly RunnerCpu[]): number {
    const open = [...(this.open?.values() ?? [])];
    const onJob = new Set(open.flatMap((o) => (o.runner ? [o.runner.toLowerCase()] : [])));
    const osOf = (runner: string, repo: string): Os | null => osOfRunner(runner) ?? runnerCpuOf(runner, repo, cpu)?.os ?? null;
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
    const n = needsOf([label], s.name, s.rust, s.tools);
    // A label names no job, so its spec size decides whether a PC keeps it off the test VMs; once one does, every PC counts, as a job's measured size may fit any.
    const { runs, pcs } = this.takers(this.lent(s.id), s.id, n, () => n.size);
    const able = runs.filter((m) => (!pcs.length || !isTestVm(m)) && !m.off && !this.refusing(s.id, m.id));
    return { able: able.length, free: able.filter((m) => !this.busyOn(m.id)).length };
  }

  /**
   * The machines that could take the scheme's jobs now: lending it CI and not off; none when one of its queued jobs fits no
   * such machine (its OS, or a signed-in session for a desktop job). For CI health's "fine" (no standing runner is there to be online).
   */
  able(scheme: number): string[] {
    const lent = this.lent(scheme);
    const on = (m: PoolPc) => !m.off && !this.refusing(scheme, m.id);
    const fits = (j: { needs: Needs; sizes: ReadonlyMap<number, number> }) => this.takers(lent, scheme, j.needs, (m) => j.sizes.get(m.id) ?? j.needs.size).can.some(on);
    return (this.queued.get(scheme) ?? []).every(fits) ? lent.filter(on).map((m) => m.name) : [];
  }

  /** The machines lending the scheme CI now, a VM nobody is signed in on with no session. */
  private lent(scheme: number): PoolPc[] {
    return this.withoutSession(this.d.machines(), (id) => this.signedOut(id)).filter((m) => m.schemes.includes(scheme));
  }

  /** As place() has them, on or not: which of `lent` run a job with these needs, and by the test VM rule which may take it. */
  private takers(lent: PoolPc[], scheme: number, n: Needs, sizeOn: (m: PoolPc) => number) {
    const runs = lent.filter((m) => !this.badSlot(scheme, m.id) && n.os !== null && m.os.includes(n.os) && (!n.session || m.session) && links(m, n));
    return { runs, ...pcsFirst(runs, { screen: n.session, vm: isTestVm, holds: (m) => (m.cap ?? m.limit) >= sizeOn(m) }) };
  }

  /** The scheme's queued jobs whose labels name no Windows or Linux runner: no machine could ever take them (#2385). */
  stranded(scheme: number): { job: string; labels: string[] }[] {
    return this.strandedJobs.get(scheme) ?? [];
  }

  /** The repo's jobs stuck without a machine; null before the first look at it since a restart. */
  stuck(scheme: number, repo: string): StuckJob[] | null {
    const r = repo.toLowerCase();
    return this.lookedRepos.has(r) ? [...this.stuckJobs.values()].filter((s) => s.repo === r && s.scheme === scheme) : null;
  }

  /** The machines lending the scheme CI that refused their last POOL.refusedAfter starts in a row (its own), with the last refusal (#2320): CI health goes red on them. */
  refusals(scheme: number): { machine: string; why: string }[] {
    return this.d
      .machines()
      .filter((m) => m.schemes.includes(scheme) && !m.off && this.refusing(scheme, m.id))
      .map((m) => ({ machine: m.name, why: this.slotRefused.get(`${scheme}:${m.id}`)!.why }));
  }

  /**
   * Nobody is signed in at its console, by the newest refusal of a desktop start there (#2594): since when, or null. Held
   * until a desktop start there works, or POOL.consoleForgetMs with none refused (no desktop job asked for it).
   */
  signedOutSince(machine: number): number | null {
    const s = this.noConsole.get(machine);
    return s && this.d.now() - s.at < POOL.consoleForgetMs ? s.since : null;
  }

  signedOut(machine: number): boolean {
    return this.signedOutSince(machine) !== null;
  }

  /** The machines with no desktop session where `out` says so: the pool's own reading on top of the server's. */
  private withoutSession<M extends { id: number; session: boolean }>(pcs: M[], out: (id: number) => boolean): M[] {
    return pcs.map((m) => (m.session && out(m.id) ? { ...m, session: false } : m));
  }

  /** It refused the scheme's last POOL.refusedAfter starts there. */
  private refusing(scheme: number, machine: number): boolean {
    return (this.slotRefused.get(`${scheme}:${machine}`)?.n ?? 0) >= POOL.refusedAfter;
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
    return [...this.load().values()].some((o) => o.run === run && o.repo.toLowerCase() === r && o.runner === null && (this.able(o.scheme).length > 0 || this.reconnecting(o.scheme)));
  }

  /** Citadel just started and a machine lending the scheme CI has a runner agent still to connect: none is back (no hosts), or not the one of an OS it has run jobs on (#2816). */
  private reconnecting(scheme: number): boolean {
    if (this.d.now() - this.born >= RECONNECT_MS) return false;
    return this.d.machines().some((m) => m.schemes.includes(scheme) && (!m.hosts.length || (!m.off && [...(this.osRan.get(m.id) ?? [])].some((os) => !m.os.includes(os)))));
  }

  /** The runs whose jobs the books hold open, for ShipWatch to follow from its first look after a restart (#2386). */
  openRuns(repo: string): number[] {
    const runs = this.open ? [...this.open.values()].map((o) => [o.repo, o.run] as const) : this.d.store.poolOpen().map((r) => [r.repo, r.run_id] as const);
    return [...new Set(runs.filter(([r]) => r === repo).map(([, run]) => run))];
  }

  /** An agent's word on a slot (src/runner-slots.ts onReport): a runner that took its job keeps its room until it is seen running; one that ended or stopped is gone. */
  onSlot(r: Pick<SlotReport, 'runner' | 'event'>) {
    if (r.event === 'ended' || r.event === 'stopped') this.leaving.delete(r.runner);
    const rec = this.started.get(r.runner);
    if (!rec) return;
    if (r.event === 'took') {
      rec.took = true;
      if (rec.standby) rec.tookAt ??= this.d.now();
      this.d.backup?.took(this.d.now());
    } else if (r.event === 'ended' || r.event === 'stopped') {
      // A standby stopped idle is its own idle limit, not a sign that GitHub's queue hands out nothing.
      if (r.event === 'stopped' && !rec.took && !rec.standby) this.d.backup?.idle(rec.repo, this.d.now());
      if (rec.standby) this.spareDone(rec);
      this.started.delete(r.runner);
      this.gone.add(r.runner.toLowerCase());
      this.endedAt.set(rec.machine, this.d.now());
    }
  }

  /** What a job kind's runs measured: its profile's steady level (#2672), else its runs' 90th percentile; and its runs' memory peaks. */
  private measuredOf(repo: string, name: string, counted: Profile | null): Measured {
    const profile = counted?.guess ? null : counted;
    const k = kindOf(repo, name);
    const runs = countedRuns(this.runs.get(k) ?? []);
    // A short kind none of whose runs was sampled counts at a floor, which measured nothing (#2819).
    if (profile?.short === 0) return null;
    const p = profile ? profile.steady : percentile(runs, POOL.measure.pct);
    if (p === null) return null;
    const mem = countedRuns(this.memRuns.get(k) ?? []);
    const p90 = percentile(mem, POOL.measure.pct);
    // Never over its profile's peak: the books' own figures from before #2905 counted memory a Linux job's processes share once for each.
    const m = p90 === null ? null : Math.min(p90, profile?.memGb ?? Infinity);
    return { threads: Math.round(p * 10) / 10, runs: profile ? (profile.short ?? profile.runs.length) : runs.length, ...(m === null ? {} : { mem: { gb: Math.round(m * 10) / 10, runs: mem.length } }) };
  }

  /** The books read back once, on the first pass, oversize() or holds() after a start. */
  private load(): Map<string, Open> {
    if (!this.open) {
      this.open = new Map(this.d.store.poolOpen().map((r) => [`${r.repo}#${r.job_id}`, { repo: r.repo, id: r.job_id, run: r.run_id, scheme: r.project_id ?? 0, name: r.name, size: r.size, runner: r.runner, ranOn: r.ran_on, startedAt: r.started_at }]));
      for (const r of this.d.store.poolLastStarts()) {
        this.lastStart.set(r.project_id, r.at);
        if (r.machine !== null) this.warm.set(r.project_id, r.machine);
      }
      for (const [k, t] of Object.entries(this.d.store.poolTries?.() ?? {})) if (Number.isSafeInteger(t?.n) && Number.isFinite(t?.at)) this.tries.set(k, { n: t.n, at: t.at });
      for (const [k, at] of Object.entries(this.d.store.poolPending?.() ?? {})) this.pendingAt.set(k, at);
      // A job started before its starts were kept (the first restart with #2364, or a lost setting): a runner from then may
      // hold any name up to its count, so its next one starts past any count a run reaches.
      if (this.d.store.poolTries) for (const r of this.d.store.poolOpen()) if (r.placed_at !== null && !this.tries.has(`${r.repo}#${r.job_id}`)) this.tries.set(`${r.repo}#${r.job_id}`, { n: POOL.unkeptTries, at: r.placed_at });
      for (const r of this.d.store.poolMeasured?.(POOL.measure.runs) ?? []) {
        const k = kindOf(r.repo, r.name);
        this.runs.set(k, [...(this.runs.get(k) ?? []), r.cores]);
        if (r.mem_gb != null) this.memRuns.set(k, [...(this.memRuns.get(k) ?? []), r.mem_gb]);
      }
      const seen = this.d.store.poolKinds?.(this.d.now() - POOL.keepMs);
      for (const r of seen?.kinds ?? []) this.kinds.set(kindOf(r.repo, r.name), { repo: r.repo.toLowerCase(), name: r.name, scheme: r.project_id, labels: JSON.parse(r.labels), last: r.ended_at });
      for (const r of seen?.ran ?? []) this.ranOs(r.ran_on, r.runner);
    }
    return this.open;
  }

  /** A pool runner's name says its OS (poolName): its machine runs jobs of that OS. */
  private ranOs(machine: number | null | undefined, runner: string | null | undefined) {
    const os = osOfRunner(runner);
    if (os && machine != null) this.osRan.set(machine, (this.osRan.get(machine) ?? new Set<Os>()).add(os));
  }

  /** The scheme's job kinds over their line, half the CI room of the smallest PC lending them (src/pool-oversize.ts, #2554). */
  oversize(scheme: number): Oversize[] {
    this.load();
    const kind = [...this.kinds.values()].find((k) => k.scheme === scheme);
    const s = kind && this.d.scheme(kind.repo);
    const model = this.d.model?.();
    return s ? oversizeOf(s, this.kinds, (repo, name, os) => model?.profile(repo, name, os)?.steady, this.osRan, this.d.machines(), this.d.now()) : [];
  }

  /** Count a running job's runner sample, once. */
  private take(key: string, o: Open, hit: RunnerCpu) {
    const t = this.taking.get(key) ?? { at: 0, threads: [], mem: 0, seen: [] };
    if (hit.at <= t.at) return;
    const threads = [...t.threads, hit.threads];
    this.taking.set(key, { at: hit.at, threads, mem: Math.max(t.mem, hit.mem ?? 0), seen: [...t.seen, { at: hit.at, threads: hit.threads, mem: hit.mem, pss: hit.pss }] });
    // A job using more than it was booked for is booked for what it uses (#2526): the room adds up each job's own
    // booking, so another job's quiet spell can't hide this one's overrun. In memory only: after a restart readBack regrows it.
    o.size = Math.max(o.size, Math.ceil(percentile(threads, POOL.measure.pct)! - 0.1));
  }

  /**
   * On the first look after a restart, the samples so far of each job still open in the books (#2858), read before that look
   * ends any. Lost: what the last server hadn't written yet (src/ci-load.ts FLUSH_MS), at most a job's last sample before it.
   */
  private readBack(open: ReadonlyMap<string, Open>, now: number) {
    if (this.readBackDone) return;
    this.readBackDone = true;
    // shortcut: a job started over POOL.readBackMs ago isn't read back, so a row left open for days can't make this a long read on the main thread; raise it when CI jobs run that long.
    const jobs = [...open].filter(([, o]) => o.runner && o.ranOn !== null && o.startedAt !== null && now - o.startedAt <= POOL.readBackMs);
    if (!jobs.length) return;
    for (const s of this.d.samples?.(Math.min(...jobs.map(([, o]) => o.startedAt!))) ?? [])
      for (const [key, o] of jobs) {
        const hit = o.ranOn === s.machine ? runnerCpuOf(o.runner!, o.repo, s.cpu) : null;
        if (hit && hit.at > o.startedAt!) this.take(key, o, hit);
      }
  }

  private noteStuck(sight: PoolSight, waiting: readonly { job: PoolJob; why: string | null }[], now: number) {
    const listed = new Map(sight.jobs.map((j) => [`${j.repo}#${j.id}`, j.status]));
    for (const repo of sight.repos) this.lookedRepos.add(repo);
    for (const [key, s] of this.stuckJobs) {
      const status = listed.get(key);
      const run = `${s.repo}#${s.run}`;
      const gone = status === undefined && sight.repos.has(s.repo) && !(sight.runs.has(run) && !sight.known.has(run));
      if (gone || status === 'in_progress' || status === 'completed') this.stuckJobs.delete(key);
    }
    for (const { job, why } of waiting) {
      const key = `${job.repo}#${job.id}`;
      if (now - Math.max(job.since, this.pendingAt.get(key) ?? 0) < POOL.stuckMs) continue;
      // The words are kept for an hour unless the reason changes, so the alert isn't re-sent each time a number moves.
      const was = this.stuckJobs.get(key);
      if (!was || reasonKind(was.why) !== reasonKind(why!) || now - was.whyAt >= 3600_000) this.stuckJobs.set(key, { repo: job.repo, scheme: job.scheme, job: job.name, run: job.run, queuedAt: job.since, why: why!, whyAt: now });
    }
  }

  pass(sight: PoolSight): PoolView {
    const now = this.d.now();
    const open = this.load();
    // A machine refused a desktop start for no console session takes none for POOL.consoleRecheckMs; then one start checks again (#2594).
    const pcs = this.withoutSession(this.d.machines(), (id) => now - (this.noConsole.get(id)?.at ?? -Infinity) < POOL.consoleRecheckMs);
    const look: PoolLook = { seen: [], ran: [], placed: [], ended: [], at: now };
    const first = this.d.first()?.toLowerCase() ?? null;
    // The profile model (#2543; every PC since #2672): it sizes each CI job by its kind and places it on every PC.
    const model = this.d.model?.();
    const profileOf = (repo: string, name: string, os: Os | null) => model?.profile(repo, name, os) ?? null;
    const waiting: PoolJob[] = [];
    const pending: PoolJob[] = [];
    const listed = new Set<string>();
    const queued = new Map<number, { needs: Needs; sizes: ReadonlyMap<number, number> }[]>();
    const schemes = new Map(sight.jobs.map((j) => [j.repo, this.d.scheme(j.repo)]));
    for (const j of sight.jobs) if (schemes.get(j.repo) && j.status !== 'completed') listed.add(`${j.repo}#${j.id}`);
    // Each running job's runner sample, once per sample, taken after the job was seen starting (#2333): read before a job
    // that just ended is closed, so the sample this look brings counts for it.
    const sampled = new Set<string>();
    this.readBack(open, now);
    for (const [key, o] of open) {
      if (!o.runner || o.ranOn === null) continue;
      const hit = runnerCpuOf(o.runner, o.repo, pcs.find((m) => m.id === o.ranOn)?.cpu ?? []);
      if (!hit || hit.at <= (o.startedAt ?? Infinity)) continue;
      sampled.add(key);
      this.take(key, o, hit);
    }
    /** A job seen on a runner (a new one: GitHub's swaps included) is booked where that runner is. */
    const ran = (o: Open, runner: string) => {
      o.runner = runner;
      o.ranOn = machineOfRunner(runner, pcs);
      o.startedAt = now;
      const on = pcs.find((m) => m.id === o.ranOn);
      o.size = Math.max(o.size, bookedSize(!!on && isTestVm(on), o));
      look.ran.push({ repo: o.repo, job_id: o.id, runner, ran_on: o.ranOn, started_at: now, size: o.size });
      this.lastStart.set(o.scheme, now);
      if (o.ranOn !== null) this.warm.set(o.scheme, o.ranOn);
    };
    // A job that finished between two looks is booked where it ran before it ends below (#2386); one never seen open
    // gets no row, and one already ended stays so.
    for (const j of sight.jobs) {
      const o = open.get(`${j.repo}#${j.id}`);
      if (j.status === 'completed' && o && j.runner && j.runner !== o.runner) ran(o, j.runner);
    }
    // A job no longer listed ended: its run is gone from the queued and running lists, or its run's jobs were read without
    // it. One whose run is listed but whose jobs weren't read (past the first queued runs) stays open.
    for (const [key, o] of [...open]) {
      if (listed.has(key) || !sight.repos.has(o.repo)) continue;
      const run = `${o.repo}#${o.run}`;
      if (sight.runs.has(run) && !sight.known.has(run)) continue;
      // Its runner's samples give its run's figure in the books and its trace, which its kind's profile is read from.
      const t = this.taking.get(key);
      this.taking.delete(key);
      const p = t && t.threads.length >= POOL.measure.samples ? percentile(t.threads, POOL.measure.pct) : null;
      const cores = p === null ? null : Math.round(p * 10) / 10;
      // The most its tree held at any sample: what a start of its kind must leave free (friends' PCs F5).
      const memGb = t && t.mem > 0 ? Math.round((t.mem / 1024 ** 3) * 10) / 10 : null;
      if (cores !== null) {
        const k = kindOf(o.repo, o.name);
        this.runs.set(k, [cores, ...(this.runs.get(k) ?? [])].slice(0, POOL.measure.runs));
        if (memGb !== null) this.memRuns.set(k, [memGb, ...(this.memRuns.get(k) ?? [])].slice(0, POOL.measure.runs));
      }
      // Its trace, step by step, for its kind's profile (#2542): kept with its cores, so pruned with them.
      // Too few samples for that: its highest alone, with no cores, which only a kind of nothing but short runs counts (#2819).
      const few: Step[] | null = cores === null && t?.threads.length ? [highestOf(t.seen)] : null;
      const trace = cores !== null && o.startedAt !== null ? traceOf(o.startedAt, now, t!.seen) : few;
      look.ended.push({ repo: o.repo, job_id: o.id, cores, mem_gb: cores === null ? null : memGb, trace: trace && JSON.stringify(trace) });
      open.delete(key);
      this.ranOs(o.ranOn, o.runner);
      // Its agent's word, when it came first, is the nearer end.
      if (o.runner && !this.gone.delete(o.runner.toLowerCase()) && o.ranOn !== null) this.endedAt.set(o.ranOn, now);
    }
    // Runs with a job started or finished, by when each began (its first job queued): their waiting jobs go first (#2579).
    const began = new Map<string, number>([...(sight.begun ?? [])].map((k) => [k, Infinity]));
    const runJobs = [...sight.jobs, ...(sight.hosted ?? [])];
    for (const j of runJobs) if (j.status !== 'queued') began.set(`${j.repo}#${j.run}`, Infinity);
    for (const j of runJobs) {
      const at = began.get(`${j.repo}#${j.run}`);
      if (at !== undefined && Number.isFinite(j.created)) began.set(`${j.repo}#${j.run}`, Math.min(at, j.created));
    }
    for (const seen of sight.jobs) {
      const s = schemes.get(seen.repo);
      if (!s || seen.status === 'completed') continue;
      const key = `${seen.repo}#${seen.id}`;
      let o = open.get(key);
      // The fuller of its two names (#2961): a row from before names carried their test file takes it now, and a look that
      // read the job without its run's title (dropped()) doesn't take it away.
      const fuller = !!o && seen.name.startsWith(`${o.name} `);
      const j = o && !fuller ? { ...seen, name: o.name } : seen;
      const needs = needsOf(j.labels, s.name, s.rust, s.tools);
      this.kinds.set(kindOf(j.repo, j.name), { repo: j.repo.toLowerCase(), name: j.name, scheme: s.id, labels: j.labels, last: now });
      const most = Math.max(0, ...pcs.filter((m) => m.schemes.includes(s.id)).map((m) => m.cap ?? m.limit));
      if (needs.only === undefined) sizeNeeds(needs, [this.runs.get(kindOf(j.repo, j.name)) ?? []], [profileOf(j.repo, j.name, needs.os)?.steady], most);
      const ship = j.ship;
      if (o && fuller) {
        o.name = j.name;
        look.seen.push({ repo: j.repo, job_id: j.id, run_id: j.run, project_id: s.id, name: j.name, labels: JSON.stringify(j.labels), size: o.size, ship: ship ? 1 : 0, first_seen: now });
      }
      if (!o) {
        o = { repo: j.repo, id: j.id, run: j.run, scheme: s.id, name: j.name, size: needs.size, runner: null, ranOn: null, startedAt: null };
        open.set(key, o);
        look.seen.push({ repo: j.repo, job_id: j.id, run_id: j.run, project_id: s.id, name: j.name, labels: JSON.stringify(j.labels), size: needs.size, ship: ship ? 1 : 0, first_seen: now });
      }
      if (j.status === 'in_progress' && j.runner && j.runner !== o.runner) ran(o, j.runner);
      if (j.status !== 'queued') continue;
      // A waiting job books its kind's newest size when it starts.
      o.size = needs.size;
      o.books = needs.books;
      const job: PoolJob = { repo: j.repo, id: j.id, run: j.run, name: j.name, scheme: s.id, ship, first: ship && j.repo === first, since: Number.isFinite(j.created) ? j.created : now, needs, watched: !this.d.start };
      const runAt = began.get(`${j.repo}#${j.run}`);
      if (runAt !== undefined) job.runBegan = Number.isFinite(runAt) ? runAt : job.since;
      // GitHub hands a pending run's job to no runner, so it stays out of the line's places, taking no room or screen
      // from a job that can run; it is shown and logged with why (#2364).
      if (j.pending) pending.push(job);
      else {
        waiting.push(job);
      }
    }
    // The pool's own runners: which job each holds now (a same-repo swap included, settle()), and which are done with.
    const onOpen = new Set([...open.values()].flatMap((o) => (o.runner ? [o.runner.toLowerCase()] : [])));
    for (const g of [...this.gone]) if (!onOpen.has(g)) this.gone.delete(g);
    const took: Took[] = [...open.values()].flatMap((o) => (o.runner ? [{ repo: o.repo, id: o.id, runner: o.runner }] : []));
    const onJob = new Set(took.map((t) => t.runner.toLowerCase()));
    const { holds } = settle([...this.started.values()], took, now);
    // A runner the scheduler booked for one job that took another: the booking goes with the job it took.
    for (const r of this.started.values()) {
      const job = holds.get(r.name)?.job;
      // Once a runner: its own job goes back in line, and what is booked for that next is another runner's.
      if (job != null && job !== r.job && !r.moved) {
        r.moved = true;
        this.d.gate?.moved('ci', `${r.repo}#${r.job}`, `${r.repo}#${job}`, open.get(`${r.repo}#${job}`)?.size);
      }
      // GitHub handed it another job than its own (#2522): said once, for reading a stall from the journal.
      const ran = took.find((t) => t.runner.toLowerCase() === r.name.toLowerCase());
      if (ran && ran.id !== r.job && !r.told) {
        r.told = true;
        const other = open.get(`${ran.repo}#${ran.id}`)?.name ?? '';
        this.d.log(`Runner pool: ${r.name} (started for ${r.repo} "${r.jobName}", job ${r.job}${r.ship ? ', a ship' : ''}) took "${other}" (job ${ran.id}) instead: GitHub hands a runner any waiting job its labels fit, so "${r.jobName}" goes back in line`);
      }
    }
    const covered = new Map<string, Started>();
    for (const r of [...this.started.values()]) {
      const running = onJob.has(r.name);
      // Seen on a job that has since ended; or never on one long after the agent's own reaper would have stopped it, or (it
      // took one) after the running jobs' re-reads would have shown it, as for a job too short to be seen or a lost `ended`.
      const forget = r.took ? POOL.tookMs : r.standby ? (STANDBY.idleMin + 1) * 60_000 : POOL.forgetMs;
      // A standby may take its job up to 15 minutes in: its "took" clock starts then.
      if ((r.ran && !running) || (!running && now - (r.tookAt ?? r.at) >= forget)) {
        this.started.delete(r.name);
        if (r.standby) this.spareDone(r);
        continue;
      }
      if (running) r.ran = true;
      else {
        const job = holds.get(r.name)?.job;
        if (job != null) covered.set(`${r.repo}#${job}`, r);
      }
    }
    // Standbys (#2639): only while GitHub's lists look wrong; the first look they don't, every idle one is stopped.
    const lying = !!this.d.start && !!this.d.backup?.listsWrong();
    const sets = lying ? standbySets(this.kinds.values(), now) : [];
    for (const s of sets) {
      if (this.swept.has(s.repo)) continue;
      this.swept.add(s.repo);
      this.d.sweep?.({ repo: s.repo, scheme: s.scheme, before: this.born });
    }
    for (const r of [...this.started.values()]) {
      if (!r.standby) continue;
      // One that took a job is that job's runner now: its standby row ends, and its set gets another.
      if (r.took || r.ran) this.spareDone(r);
      else if (!lying) this.drop(r, "GitHub's run lists look right again");
      else if (!sets.some((x) => x.key === r.standby)) this.drop(r, `its set is no longer among the ${STANDBY.most} most recently active`);
      // Its booking stands as long as it does: a lease lapses in 5 minutes, and it waits 15.
      else if (r.booked) this.d.gate?.held('ci', `${r.repo}#${r.job}`);
    }
    for (const [name, l] of this.leaving) if (now - l.at > (STANDBY.idleMin + 1) * 60_000) this.leaving.delete(name);
    const spares = lying ? this.spares(now, pcs, sets, profileOf) : [];
    look.ended.push(...this.spareEnded.splice(0));
    const spareLabels = new Map(spares.map((s) => [s.job.id, s.labels]));
    const labelsOf = (repo: string, id: number) => sight.jobs.find((j) => j.repo === repo && j.id === id)?.labels ?? spareLabels.get(id) ?? [];
    // A runner not on a job yet may still be handed any waiting job its labels cover: each look it is booked as its set's
    // next biggest on its machine, so one handed a smaller job leaves the rest booked for the bigger ones (#2541).
    const runners = new Map<string, number>();
    const bookedAs = new Map<string, PoolJob>();
    const mayTake = new Map<string, { jobs: PoolJob[]; n: number }>();
    for (const r of this.started.values()) {
      if (onJob.has(r.name)) continue;
      const set = `${r.machine}:${swapKey(r.repo, r.labels)}`;
      const n = runners.get(set) ?? 0;
      runners.set(set, n + 1);
      const mine = new Set(r.labels.map((l) => l.toLowerCase()));
      const may = waiting.filter((j) => j.repo === r.repo && j.needs.only === undefined && labelsOf(j.repo, j.id).every((l) => mine.has(l.toLowerCase())));
      const on = pcs.find((m) => m.id === r.machine);
      const sizeOf = (j: PoolJob) => bookedSize(!!on && isTestVm(on), j.needs);
      const as = may.sort((a, b) => sizeOf(b) - sizeOf(a))[n];
      // A standby keeps its set's biggest size: GitHub may hand it a bigger job of its set that no list shows.
      if (!r.standby) r.size = as ? sizeOf(as) : r.size;
      if (as) bookedAs.set(r.name, as);
      if (may.length) mayTake.set(r.name, { jobs: may, n });
      // GitHub hands an idle standby the waiting job of its set: no second runner is started for it.
      if (as && r.standby && !r.took) covered.set(`${as.repo}#${as.id}`, r);
    }
    // CI's room in use on each machine (#2333): booked, the jobs running there by their size and the
    // pool's runners not on one yet; measured, what its runners used at their newest samples plus the books of the jobs no
    // sample has seen yet (just started, or starting); the larger of the two. It places only on a test-box VM (spec rules
    // 6, 10 and 11, kept there: the model never places a VM's jobs); a PC's room is fits()'s, and this is its card's.
    // The idle standbys left out of the room, for asking which waiting jobs their room would start (giveWay()).
    let skip: ReadonlySet<string> = new Set();
    const usedNow = () => {
      const booked = new Map<number, number>();
      const unseen = new Map<number, number>();
      const add = (to: Map<number, number>, m: number, n: number) => to.set(m, (to.get(m) ?? 0) + n);
      for (const [key, o] of open)
        if (o.runner && o.ranOn !== null && !this.gone.has(o.runner.toLowerCase())) {
          add(booked, o.ranOn, o.size);
          // Only while a sample could still be on its way: one never matched (a folder read another way) is in the measure already.
          if (!sampled.has(key) && now - (o.startedAt ?? 0) < POOL.unseenMs) add(unseen, o.ranOn, o.size);
        }
      for (const r of this.started.values())
        if (!onJob.has(r.name) && !skip.has(r.name)) {
          add(booked, r.machine, r.size);
          add(unseen, r.machine, r.size);
        }
      return new Map(
        pcs.map((m) => {
          // Sizes are tenths of a thread since #2672: summed, they're rounded back to a tenth.
          const b = Math.round((booked.get(m.id) ?? 0) * 10) / 10;
          const u = Math.round((unseen.get(m.id) ?? 0) * 10) / 10;
          const measured = m.cpu?.length ? Math.round(m.cpu.reduce((a, r) => a + r.threads, 0)) + u : null;
          const used = Math.max(b, measured ?? 0);
          // The whole PC too: Windows can't see a runner's child processes (its runners read about 0 while Peek's builds
          // filled the PC), and the owner's own programs and VMs take room CI's books know nothing of.
          const pc = m.pc ? { ...m.pc, used: Math.round(m.pc.used) + u, most: Math.max(0, Math.floor(m.pc.threads * (m.share ?? POOL.pcShare)) - (m.keep ?? 0)) } : null;
          return [m.id, { booked: b, measured, used, pc, free: Math.max(0, Math.min(m.limit - used, pc ? pc.most - pc.used : Infinity)) }];
        }),
      );
    };
    // A machine whose agent has sent no fresh sample (Citadel just restarted, or the agent stopped) starts nothing until one comes: it can't tell a quiet PC from a full one.
    const minionScreens = this.d.gate?.screensHeld();
    // A kind never traced counts at its spec size from its labels (spec section 4); `size`, the pool's, when they aren't in sight.
    const fitJobOf = (repo: string, name: string, os: Os | null, id: number, size: number): FitJob => {
      const s = this.d.scheme(repo);
      const labels = labelsOf(repo, id);
      // A standby (a negative id) is sized as its set's biggest job, not as its labels say; its memory is the biggest of its set's.
      const set = id < 0 && sets.find((x) => x.repo === repo && standbyName(x) === name);
      const handed = set && { handed: { jobs: set.names.map((n) => ({ profile: model!.profile(repo, n, os), spec: size, name: n })), n: 0 } };
      return { profile: model!.profile(repo, name, os), spec: s && labels.length && id > 0 ? needsOf(labels, s.name, s.rust, s.tools).size : size, name, booked: size, ...handed };
    };
    const fitFor = (m: PoolPc): PoolMachine['fit'] => {
      // Every PC lending CI; a test-box VM never (its jobs count on its PC, guestsOf).
      if (!model || isTestVm(m)) return undefined;
      const on = (id: number): FitRunning[] => [
        ...[...open.values()].filter((o) => o.runner && o.ranOn === id && !this.gone.has(o.runner.toLowerCase())).map((o) => runningAs(fitJobOf(o.repo, o.name, osOfRunner(o.runner), o.id, o.size), o.startedAt ?? now, now)),
        // A runner not on its job yet: the job's whole run is still ahead of it.
        ...[...this.started.values()]
          .filter((r) => r.machine === id && !onJob.has(r.name) && !skip.has(r.name))
          .map((r) => {
            const os = osOfRunner(r.name);
            const may = mayTake.get(r.name);
            const listed = may?.jobs.map((j) => fitJobOf(j.repo, j.name, os, j.id, j.needs.size)) ?? [];
            // A standby counts its set's biggest memory even beside a listed job, as it keeps its size: GitHub may hand it one no list shows.
            const own = r.standby && !r.took ? fitJobOf(r.repo, r.jobName, os, r.job, r.size).handed : undefined;
            const handed = own ? { handed: { jobs: [...own.jobs, ...listed], n: 0 } } : may && { handed: { jobs: listed, n: may.n } };
            return { ...fitJobOf(r.repo, bookedAs.get(r.name)?.name ?? r.jobName, os, bookedAs.get(r.name)?.id ?? r.job, r.size), ...handed, startedAt: now };
          }),
      ];
      // The jobs in its test VMs run on its CPU: they count ahead beside its own (guestsOf).
      const vms = vmsOf(m, pcs);
      const guests = guestsOf(vms, on);
      const place = fitPlaceOf(m, model.kwin(m.id), now, POOL.pcShare, guests.ci);
      if (!place) return undefined;
      const running = [...on(m.id), ...guests.running];
      return { place, running, risk: model.risk(m.id), ...(vms.length ? { guests: { ci: guests.ci, vms } } : {}) };
    };
    const machinesNow = () => {
      const used = usedNow();
      const fitted = new Map(pcs.flatMap((m) => [[m.id, fitFor(m)] as const]).flatMap(([id, f]) => (f ? [[id, f] as const] : [])));
      const machines = pcs.map(({ hosts: _, cpu: __, share, pc, ...m }) => ({
        ...m,
        ...(fitted.has(m.id) ? { fit: fitted.get(m.id) } : {}),
        // A scheme whose starts there keep being refused takes no job there for now (badSlot).
        schemes: m.schemes.filter((s) => !this.badSlot(s, m.id)),
        off: m.off ?? (pc === null ? 'has sent no fresh load reading (its runner agent sends one every 30 seconds)' : lowDisk(m.disk?.free)),
        free: used.get(m.id)?.free ?? m.limit,
        desktop: [...new Set([...this.started.values()].filter((r) => r.session && r.machine === m.id && !skip.has(r.name)).map((r) => r.scheme))],
        onScreen: [...new Set([...this.started.values()].filter((r) => r.session && r.machine === m.id && onJob.has(r.name) && !skip.has(r.name)).map((r) => r.scheme))],
        ...(minionScreens?.has(m.id) ? { screenHeld: true } : {}),
        ...poolRoom(m.limit, used.get(m.id), share),
      }));
      return { fitted, machines };
    };
    const { fitted, machines } = machinesNow();
    swapSets(waiting, (j) => labelsOf(j.repo, j.id));
    // A runner sized for a bigger job of its swap set is drawn as that job: GitHub may hand it that one.
    const setJobs = new Map<string, FitJob[]>();
    const fitJob = (j: PoolJob, as?: { id: number; name: string; size: number }): FitJob => {
      const one = fitJobOf(j.repo, as?.name ?? j.name, j.needs.os, as?.id ?? j.id, as?.size ?? j.needs.size);
      if (!j.swap) return one;
      const { set, jobs } = j.swap;
      const all = setJobs.get(set) ?? jobs.map((k) => fitJobOf(j.repo, k.name, j.needs.os, k.id, k.size));
      setJobs.set(set, all);
      return { ...one, handed: { jobs: all, n: jobs.findIndex((k) => k.id === (as?.id ?? j.id)) } };
    };
    for (const j of waiting) queued.set(j.scheme, [...(queued.get(j.scheme) ?? []), { needs: j.needs, sizes: new Map(machines.map((m) => [m.id, limitSize(j, m, runners, model ? fitJob : undefined)])) }]);
    const lineJobs = waiting.filter((j) => !covered.has(`${j.repo}#${j.id}`));
    let placed = place({ jobs: [...lineJobs, ...spares.map((x) => x.job)], machines, now, lastStart: this.lastStart, warm: this.warm, runners, ...(model ? { fitJob } : {}) });
    // A seen job that would start in an idle standby's room stops the standby (#2639): it starts the next look.
    const idle = [...this.started.values()].filter((r) => r.standby && !r.took && !r.ran);
    if (idle.length && placed.some((p) => p.machine === null && !p.job.standby)) {
      skip = new Set(idle.map((r) => r.name));
      const freed = place({ jobs: lineJobs, machines: machinesNow().machines, now, lastStart: this.lastStart, warm: this.warm, runners, ...(model ? { fitJob } : {}) });
      skip = new Set();
      for (const name of giveWay(placed, freed, idle)) this.drop(this.started.get(name)!, 'a job the pool sees needs its room');
    }
    const nameOf = (id: number | null) => (id === null ? null : (machines.find((m) => m.id === id)?.name ?? `machine ${id}`));
    for (const [k, f] of [...this.failed]) if (f.until <= now || (!listed.has(k) && !spares.some((x) => `${x.job.repo}#${x.job.id}` === k))) this.failed.delete(k);
    // Forgotten only once no runner could still hold one of its names: its job ended, and its newest start is past POOL.namesMs.
    let pruned = false;
    for (const [k, t] of [...this.tries]) if (!open.has(k) && now - t.at >= POOL.namesMs) pruned = this.tries.delete(k);
    if (pruned) this.saveTries();
    const said = new Map<string, number>();
    for (const p of placed) {
      const bad = p.machine === null ? pcs.filter((m) => m.schemes.includes(p.job.scheme) && this.badSlot(p.job.scheme, m.id)) : [];
      if (bad.length) p.why = `${p.why} (${bad.map((m) => m.name).join(', ')} refused its scheme's last ${POOL.refusedAfter} starts: one more try ${POOL.badSlotMs / 60_000} min after the last)`;
      const out = p.machine === null && p.job.needs.session ? pcs.filter((m) => m.schemes.includes(p.job.scheme) && this.signedOut(m.id)) : [];
      if (out.length) p.why = `${p.why} (nobody is signed in at ${out.map((m) => m.name).join(' or ')}'s console: checked again every ${POOL.consoleRecheckMs / 60_000} min)`;
    }
    // A machine's room is the scheduler's: every kind's jobs there booked (Plot 13 S3).
    const gate = this.d.gate;
    const gated = gate ? placed.filter((p) => p.machine !== null && !p.job.watched && !this.failed.has(`${p.job.repo}#${p.job.id}`)) : [];
    const booked = gated.length
      ? gate!.ask(
          gated.map((p) => ({
            kind: 'ci' as const,
            key: `${p.job.repo}#${p.job.id}`,
            machine: p.machine!,
            scheme: p.job.scheme,
            size: p.size ?? p.job.needs.size,
            since: p.job.since,
            ...(p.job.runBegan === undefined ? {} : { runBegan: p.job.runBegan }),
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
              // Booked but on no runner yet: its OS is the waiting job's, so it counts as the pool counts its runner.
              if (o) return fitJobOf(o.repo, o.name, osOfRunner(o.runner) ?? waiting.find((j) => `${j.repo}#${j.id}` === key)?.needs.os ?? null, o.id, o.size);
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
        if (this.badSlot(p.job.scheme, p.machine)) {
          p.why = `waiting on its scheme's one more try on ${nameOf(p.machine)}, which refused its last ${POOL.refusedAfter} starts`;
          if (booked?.has(key)) gate!.release('ci', key);
          p.machine = null;
          continue;
        }
        const held = this.d.backup?.mayStart(p.job.scheme, now);
        if (held) {
          p.why = held;
          if (booked?.has(key)) gate!.release('ci', key);
          p.machine = null;
          continue;
        }
        const r = this.begin(p.job, p.machine, labelsOf(p.job.repo, p.job.id), now, p.size);
        if (typeof r !== 'string') {
          this.d.backup?.started(p.job.scheme, now);
          if (!p.job.standby) look.placed.push({ repo: p.job.repo, job_id: p.job.id, machine: p.machine });
          else if (booked?.has(key)) r.booked = true;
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
    placed = placed.filter((p) => !p.job.standby);
    // Each waiting pool job's reason, logged when it changes (numbers aside, so a room count moving every look stays
    // quiet): the line is only in memory, and a stall must be readable from the journal afterwards (#2362).
    const waits = new Map<string, string>();
    for (const p of placed) {
      const key = `${p.job.repo}#${p.job.id}`;
      if (p.machine !== null || !p.why || covered.has(key) || p.job.watched) continue;
      const kind = reasonKind(p.why);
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
    this.savePending();
    this.d.fallback?.waits?.(placed.filter((p) => p.machine === null && p.why && !p.job.watched && !covered.has(`${p.job.repo}#${p.job.id}`)).map((p) => ({ job: p.job, since: Math.max(p.job.since, this.pendingAt.get(`${p.job.repo}#${p.job.id}`) ?? 0), why: p.why! })));
    this.noteStuck(
      sight,
      placed.filter((p) => p.machine === null && p.why && !p.job.watched && p.job.needs.os !== null && !covered.has(`${p.job.repo}#${p.job.id}`)),
      now,
    );
    // P5: a pool job no machine could take (not one waiting for room there) moves on after FALLBACK.afterMs. Citadel's own
    // ships keep their own fallback (tools/land/ci.sh). A heavy job waits for a machine, as it did for the label handout
    // (src/heavy-place.ts), never sent to GitHub's minutes or perigee.
    const fallen = placed.filter((p) => p.machine === null && !p.job.watched && p.job.needs.only === undefined && !(p.job.ship && p.job.first) && !heavyKind(labelsOf(p.job.repo, p.job.id).map((l) => l.toLowerCase())));
    this.d.fallback?.look(
      fallen.map(({ job }) => {
        // Its own size on each machine, not that of a bigger job a runner there may be handed (#2522).
        const own = { ...job, swap: undefined };
        const sizeOn = (m: PoolMachine) => limitSize(own, m, runners, model ? fitJob : undefined);
        const none = !covered.has(`${job.repo}#${job.id}`) && noMachine(job, machines, sizeOn);
        return { job, labels: labelsOf(job.repo, job.id), none, reasons: none ? machineReasons(job, machines, sizeOn) : [] };
      }),
      sight.repos,
    );
    if (look.seen.length || look.ran.length || look.placed.length || look.ended.length || look.waits?.length) this.d.store.poolLook(look);
    const lineJob = (j: PoolJob, o: { place: number; step: number; machine: string | null; why: string | null; starting: boolean }, at?: number): PoolLineJob => ({
      repo: j.repo,
      scheme: j.scheme,
      id: j.id,
      run: j.run,
      name: j.name,
      labels: labelsOf(j.repo, j.id),
      ship: j.ship,
      since: j.since,
      // Its own size: one waiting for a bigger same-label job's room says so in its why. Where it starts or waits for room
      // (`at`, a test-box VM's books: Needs.books), that size, so the line and its why agree.
      size: at ?? j.needs.size,
      measured: this.measuredOf(j.repo, j.name, profileOf(j.repo, j.name, j.needs.os)),
      pool: !j.watched,
      ...o,
    });
    const after = usedNow();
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
        ...startingJobs.map((j) => {
          const r = covered.get(`${j.repo}#${j.id}`)!;
          return lineJob(j, { place: 0, step: stepOf(j, now), machine: nameOf(r.machine), why: null, starting: true }, r.size);
        }),
        ...inLine.map((p, k) => lineJob(p.job, { place: k + 1, step: p.step, machine: nameOf(p.machine), why: p.why, starting: false }, p.size)),
        // Last in line: GitHub hasn't started their runs.
        ...pending.map((j, k) => lineJob(j, { place: inLine.length + k + 1, step: stepOf(j, now), machine: null, why: PENDING_WHY, starting: false })),
      ],
      machines: machines.map((m) => ({
        id: m.id,
        name: m.name,
        limit: m.limit,
        ...after.get(m.id)!,
        // Placed by the model: its free room is what the steady line leaves past its own use and its jobs' steady levels.
        ...(m.fit ? { model: true, free: modelFree(fitFor(pcs.find((p) => p.id === m.id)!)) } : {}),
        off: m.off,
        disk: m.disk ?? null,
        use: m.use ?? null,
        running: [
          ...[...open.values()]
            .filter((o) => o.runner && o.ranOn === m.id)
            .map((o) => ({ repo: o.repo, scheme: o.scheme, name: o.name, size: o.size, measured: this.measuredOf(o.repo, o.name, profileOf(o.repo, o.name, osOfRunner(o.runner))), runner: o.runner, since: o.startedAt ?? now, pool: o.runner!.toLowerCase().startsWith('pool-'), starting: false })),
          ...[...this.started.values()].filter((r) => r.machine === m.id && !onJob.has(r.name)).map((r) => ({ repo: r.repo, scheme: r.scheme, name: r.jobName, size: r.size, measured: this.measuredOf(r.repo, r.jobName, profileOf(r.repo, r.jobName, r.os)), runner: r.name, since: r.at, pool: true, starting: true })),
        ],
      })),
    };
    return this.current;
  }

  /** To the minute, so a job that stays pending isn't written every look. */
  private savePending() {
    const kept = Object.fromEntries([...this.pendingAt].map(([k, at]) => [k, Math.floor(at / 60_000) * 60_000]));
    const text = JSON.stringify(kept);
    if (text === this.savedPending) return;
    this.savedPending = text;
    this.d.store.poolSavePending?.(kept);
  }

  private saveTries() {
    this.d.store.poolSaveTries?.(Object.fromEntries(this.tries));
  }

  /**
   * Stop an idle standby (#2639): taken off GitHub, which ends its runner, and out of the books, its room and booking
   * freed. Its slot stays busy until its agent says the runner stopped; one whose start hasn't answered yet is taken off
   * again once it has.
   */
  private drop(r: Started, why: string) {
    this.started.delete(r.name);
    r.dropped = true;
    this.leaving.set(r.name, { scheme: r.scheme, machine: r.machine, os: r.os, slot: r.slot, at: this.d.now() });
    this.spareDone(r);
    this.d.stop?.({ repo: r.repo, scheme: r.scheme, name: r.name });
    this.d.log(`Runner pool: stopping standby ${r.name} (${r.repo}): ${why}`);
  }

  /** A standby done with (it took a job, stopped or was dropped): its booking freed, its books row ended next look, and its set's next standby a new id. */
  private spareDone(r: Started) {
    if (r.done || !r.standby) return;
    r.done = true;
    this.d.gate?.release('ci', `${r.repo}#${r.job}`);
    if (r.booked) this.spareEnded.push({ repo: r.repo, job_id: r.job });
    this.spareGen.set(r.standby, (this.spareGen.get(r.standby) ?? 0) + 1);
  }

  /** A standby job for each of `sets` with no idle standby now, sized as the set's biggest usual job (#2639). */
  private spares(now: number, pcs: readonly PoolPc[], sets: readonly StandbySet[], profileOf: (repo: string, name: string, os: Os | null) => Profile | null): { job: PoolJob; labels: string[] }[] {
    const have = new Set([...this.started.values()].flatMap((r) => (r.standby && !r.took && !r.ran ? [r.standby] : [])));
    return sets.flatMap((set) => {
      const s = this.d.scheme(set.repo);
      if (have.has(set.key) || !s) return [];
      const needs = needsOf(set.labels, s.name, s.rust, s.tools);
      const most = Math.max(0, ...pcs.filter((m) => m.schemes.includes(s.id)).map((m) => m.cap ?? m.limit));
      sizeNeeds(
        needs,
        set.names.map((n) => this.runs.get(kindOf(set.repo, n)) ?? []),
        set.names.map((n) => profileOf(set.repo, n, needs.os)?.steady),
        most,
      );
      return [{ job: standbyJob({ ...set, scheme: s.id }, needs, now, this.spareGen.get(set.key)), labels: set.labels }];
    });
  }

  /** Start the job's runner in its scheme's lowest free slot, booked at once so the next look doesn't start a second, or say why none (the machine's name follows). */
  private begin(job: PoolJob, machine: number, labels: string[], now: number, size = job.needs.size): Started | string {
    const os = job.needs.os!;
    const prefix = (n: number) => slotPrefix(machine, os, n);
    const busy = new Set<number>();
    for (const r of this.started.values()) if (r.scheme === job.scheme && r.machine === machine && r.os === os) busy.add(r.slot);
    for (const l of this.leaving.values()) if (l.scheme === job.scheme && l.machine === machine && l.os === os) busy.add(l.slot);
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
    // A standby's name carries its idle limit (src/pool-standby.ts): it is no job's runner, so it counts no try.
    // Two schemes' standbys may start on one machine and OS in one look: each name's time is its own.
    const tag = job.standby ? standbyTag((this.tagAt = Math.max(Math.floor(now), this.tagAt + 1))) : undefined;
    if (!tag) {
      this.tries.set(key, { n: again + 1, at: now });
      this.saveTries();
      this.lastStart.set(job.scheme, now);
    }
    const name = tag ? `${prefix(slot)}${tag}` : poolName(machine, os, slot, job.id, again);
    const rec: Started = { name, repo: job.repo, machine, job: job.id, labels, at: now, scheme: job.scheme, os, slot, size, jobName: job.name, took: false, ran: false, session: job.needs.session, ship: job.ship, ...(job.standby ? { standby: job.standby } : {}) };
    this.started.set(name, rec);
    const fail = (why: string, refusal = true) => {
      this.started.delete(name);
      // Its booking with the scheduler frees with it (Plot 13 S3).
      this.d.gate?.release('ci', key);
      // An agent that couldn't be reached is offline's business, not a refusal to start. Nor is one busy with another job
      // or draining its slots for an update (its answer ends "try again when it ends"): it starts the next one after.
      // Nobody signed in at its console (#2594): the machine, not this slot, can't take desktop jobs for now. Its booking is
      // freed above and the job isn't held, so it goes elsewhere or waits; the machine is checked again by the next start.
      if (refusal && job.needs.session && noConsole(why)) {
        const now = this.d.now();
        this.noConsole.set(machine, { since: this.signedOutSince(machine) ?? now, at: now });
        delete this.slotRefused.get(`${job.scheme}:${machine}`)?.trying; // no answer about the slot: its one retry may go again
        this.d.log(`Runner pool: couldn't start ${name} for ${job.repo} "${job.name}" (job ${job.id}): nobody is signed in at its console; its desktop jobs wait ${POOL.consoleRecheckMs / 60_000} min before it is checked again`);
        return;
      }
      const slot = `${job.scheme}:${machine}`;
      if (refusal && !agentBusy(why)) {
        this.slotRefused.set(slot, { n: (this.slotRefused.get(slot)?.n ?? 0) + 1, why: why.slice(0, 200), at: this.d.now() });
      } else if (this.slotRefused.get(slot)) delete this.slotRefused.get(slot)!.trying; // not an answer: its retry may go again
      this.failed.set(key, { until: this.d.now() + POOL.startAgainMs, why: `its runner didn't start (${why.slice(0, 200)}); trying again shortly` });
      this.d.log(`Runner pool: couldn't start ${name} for ${job.repo} "${job.name}" (job ${job.id}): ${why}`);
    };
    // Its scheme's one retry on a slot that kept refusing: no other goes there until this one's answer.
    const slotWas = this.slotRefused.get(`${job.scheme}:${machine}`);
    if (slotWas && slotWas.n >= POOL.refusedAfter) slotWas.trying = true;
    this.d.log(`Runner pool: starting ${name} for ${job.repo} "${job.name}" (job ${job.id}${job.ship ? ', a ship' : ''})`);
    this.d.start!({ repo: job.repo, scheme: job.scheme, machine, os, slot, labels, job: job.id, again, ...(tag ? { standby: tag } : {}) }).then(
      (r) => {
        if (r.ok) {
          // A standby stopped before its start answered: its runner is on GitHub only now, so it comes off again.
          if (rec.dropped) this.d.stop?.({ repo: rec.repo, scheme: rec.scheme, name: rec.name });
          if (job.needs.session) this.noConsole.delete(machine);
          this.slotRefused.delete(`${job.scheme}:${machine}`);
        } else fail(r.output.trim().split('\n').at(-1) || 'the agent refused');
      },
      (err: unknown) => fail(err instanceof Error ? err.message : String(err), false),
    );
    return rec;
  }
}
