// The CI page: runs, runners, test health, host load, numbers and the desktop PC.
// Part of the page's shapes: the rules and the shared core are in ../types.d.ts.

import type { TicketState } from '../types.js';
import type { WaitsOn } from './releases.js';

// Round 4: ci-health.js (GET api/projects/:id/test-health: src/routes/projects.ts, src/fast-mode.ts view, src/land-reds.ts)
export interface FastModeView {
  state: 'running' | 'pinning' | 'stuck' | 'verified' | 'idle';
  verified: string | null;
  stuck: string | null;
  running: { sha: string; at: number } | null;
  pin: { ids: string[]; at: number | null } | null;
  reds: { ids: string[]; sha: string; n: number | null; at: number; escalated: boolean; escalateAt: number }[];
}

export interface FlakeFix {
  state: string;
  minion: number | null;
  owner: string | null;
  startedAt: number;
  heldAt: number | null;
  cleanRuns: number;
  need: number;
  reopened: number;
}

export interface FlakeFile {
  file: string;
  count: number;
  last: number;
  ticketId: number | null;
  messages: { message: string; test: string; cls: string; count: number }[];
  none: number;
  /** Sightings from code older than the file's latest fix (#2640): kept, not counted. */
  before: number;
  /** When its latest fix was committed; null when the scheme's repo can't say. */
  fixAt: number | null;
  fix: FlakeFix | null;
  minion: number | null;
  lastMinion: number | null;
  /** Of `count`, the sightings the nightly cloud sweep made (#2187): all of them makes it cloud-only. */
  cloud: number;
}

/** One night of the cloud sweep (src/cloud-flakes.ts SweepNight). */
export interface SweepNight {
  at: number;
  sha: string | null;
  sessions: number;
  minutes: number;
  costUsd: number;
  files: { file: string; copies: number; failed: number; verdict: 'clean' | 'flaky' | 'red' | 'skipped' | 'stopped'; seconds: number; detail: string }[];
  minion: number | null;
  error: string | null;
}

export type LandRedCause = 'change' | 'flaky' | 'main' | 'unknown';

export interface LandReds {
  since: number;
  runs: number;
  green: number;
  red: number;
  other: number;
  causes: Record<LandRedCause, number>;
  riders: number;
  reds: { id: number; branch: string; at: string; url: string | null; cause: LandRedCause; rider: boolean; why: string }[];
  partial: boolean;
}

export interface TestHealth {
  fast: FastModeView | null;
  flakes: FlakeFile[];
  /** Files whose every sighting in 14 days came from code older than their latest fix (#2640): shown behind a toggle, counted nowhere. */
  beforeFix: { file: string; before: number; fixAt: number | null; last: number }[];
  landReds: LandReds | null;
  sweeps?: SweepNight[];
  now: number;
  error?: undefined;
}

/** What a CI tab keeps when its read failed (ci.js). */
export interface ReadFailed {
  error: true;
}

// Round 4: ci-host.js (GET api/host-load: src/routes/machines.ts, src/host-load.ts HostLoad, src/reaper.ts)
export type HostJobKind = 'turn' | 'deploy' | 'apk' | 'app';

export interface HostWaits {
  jobs: number;
  medianS: number;
  longestS: number;
}

export interface HostWeek extends HostWaits {
  scheme: string;
  parts?: (HostWaits & { label: string; kind: HostJobKind })[];
}

/** src/waits.ts HeavyJob, tagged with its scheme's name. */
export interface HostHeavyJob {
  who: string;
  what: string;
  since: number;
  reason?: string;
  slot?: number;
  scheme: string;
}

export type HostLongState = 'queued' | 'dispatched' | 'running' | 'done' | 'failed' | 'lost';

/** src/long-jobs.ts longView, tagged with its scheme's name (and the minion's number and scheme id when the viewer sees it). */
export interface HostLongJob {
  id: string;
  ticket: number;
  who: string;
  what: string;
  slug: string;
  state: HostLongState;
  since: number;
  queuedAt: number;
  url: string | null;
  code: number | null;
  why: string | null;
  scheme: string;
  number?: number;
  schemeId?: number;
}

/** src/reaper.ts byMinion (MinionProcs). */
export interface HostMinion {
  ticket: number;
  number: number;
  title: string;
  scheme: string;
  schemeId: number;
  status: string;
  procs: { pid: number; command: string; cpuS: number; ageS: number }[];
}

/** src/reaper.ts reapedRows (Reaped plus its time and scheme name). */
export interface HostReaped {
  ticket: number;
  number: number;
  scheme: number;
  pid: number;
  command: string;
  cpuS: number;
  ageS: number;
  signal: 'TERM' | 'KILL';
  at: number;
  schemeName: string;
}

export interface HostLoad {
  slots: number;
  holders: HostHeavyJob[];
  waiters: HostHeavyJob[];
  pressure: number | null;
  maxPressure: number;
  starved: boolean;
  loadWaitS: number;
  week: HostWeek[];
  /** The week by where each job ran: 'here', 'on:<machine>' or 'ci:<owner>/<repo>' (#2109). */
  places: { place: string; jobs: number; medianS: number; longestS: number; on: { why: string; jobs: number }[] }[];
  long: HostLongJob[];
  now: number;
  minions?: HostMinion[];
  reaped?: HostReaped[];
}

// Round 4: ci-numbers.js (GET api/projects/:id/ci-numbers: src/ci-numbers.ts CiNumbers.view)
export interface CiNumberStepRow {
  run_id: number;
  sha: string;
  at: number;
  baseline: number;
  level: number;
}

export interface CiNumberSeries {
  name: string;
  ref: string;
  unit: string;
  /** False: charted only, a step up in it is never flagged. */
  watched: boolean;
  points: { value: number; sha: string; run_id: number; workflow: string; at: number }[];
  steps: CiNumberStepRow[];
}

export interface CiNumbersRules {
  held: number;
  base: number;
  pct: number;
  noise: number;
  keepDays: number;
}

export interface CiNumbersView {
  repo: string | null;
  series: CiNumberSeries[];
  rules: CiNumbersRules;
  error?: undefined;
}

// Round 4: ci-desktop.js (src/ci-load.ts PcView, Pool, Verdict; the CI page reads it from GET api/ci-load)
export interface CiPool {
  key: string;
  repo: string;
  title: string;
  project: number | null;
  labels: string;
  runners: string[];
  busy: number;
  waiting: number;
  oldest_ms: number;
  jobs: number;
  wait_p50_ms: number;
  wait_max_ms: number;
  cpu: number | null;
}

export type PcVerdictKind = 'none' | 'fine' | 'more' | 'over' | 'crash' | 'full';

/** [time, average CPU % or null, peak, jobs running, jobs waiting], in 5-minute steps over 24 hours. */
export type PcSample = [number, number | null, number | null, number, number];

export interface PcView {
  host: string;
  projects: number[];
  now: null | {
    at: number;
    cores: number;
    cpu: number;
    mem_total: number;
    mem_free: number;
    disk_total: number | null;
    disk_free: number | null;
    queue: number | null;
    idle_sec: number | null;
    temp: number | null;
    runners: number;
    wsl: number | null;
    vms: Record<string, number>;
  };
  series: PcSample[];
  restarts: number[];
  pools: CiPool[];
  verdict: { kind: PcVerdictKind; text: string; pool: string | null };
}

/** What trouble and pcWord read of a PC: a PcView, or the Status page's shorter copy (it sends `seen` in place of the series). */
export interface PcBrief {
  host: string;
  verdict: { kind: string };
  now: { cpu: number; mem_total: number; mem_free: number } | null;
  series?: PcSample[];
  seen?: boolean;
}

// Round 4: ci.js (GET api/ci: src/routes/machines.ts, src/ci-health.ts snapshot, src/ci-view.ts CiView, src/ci-problems.ts Problem)
/** Whose change a run or job tests: a minion's chat (`href`), or what the run is. */
export interface CiWho {
  href?: string;
  label: string;
}

/** src/ci-view.ts ViewRun, with the `who` snapshot adds. */
export interface CiRun {
  id: number;
  name: string;
  branch: string;
  event?: string;
  status: string;
  conclusion: string | null;
  at: string;
  url: string;
  minion?: number | null;
  who?: CiWho;
  /** #2231: where its jobs ran, push to last job in seconds once done, its shards on GitHub's runners, and why the ship script moved it off GitHub. */
  where?: 'github' | 'own' | null;
  secs?: number | null;
  shards?: CiShards | null;
  moved?: string;
  /** Its jobs lost with their machine or to a failed address lookup, and what became of them (#2909). */
  lost?: string;
}

export interface CiShards {
  n: number;
  started: number;
  done: number;
  red: number;
  queued: number;
}

/** A ship's CI gone off GitHub (to the scheme's own runners) or to perigee's suite (#2231). */
export interface CiFallback {
  at: number;
  to: 'own' | 'perigee';
  branch: string;
  why: string;
  minion?: number | null;
}

export interface CiRunner {
  name: string;
  status: string;
  busy: boolean;
  labels: string[];
  job: string | null;
}

export interface CiWaitingJob {
  name: string;
  labels: string[];
  since: string;
  run: number;
  branch?: string;
  event?: string;
  minion?: number | null;
  who?: CiWho;
}

/** Why a running job runs (#2340, src/ci-why.ts). */
export interface CiWhy {
  kind: 'after-ship' | 'pr' | 'duplicate' | 'scheduled' | 'by-hand' | 'branch';
  text: string;
  minion?: number;
}

export interface CiRunningJob {
  why?: CiWhy;
  name: string;
  runner: string;
  /** The run's workflow and its commit (#2330), and for a runner-pool runner the machine it is on. */
  workflow?: string;
  sha?: string;
  machine?: string;
  since: string;
  run: number;
  branch?: string;
  event?: string;
  minion?: number | null;
  who?: CiWho;
}

/** A run GitHub holds behind another of its workflow (#2330): no jobs yet, and the run ahead of it. */
export interface CiPendingRun {
  run: number;
  name: string;
  sha: string;
  branch: string;
  event?: string;
  since: string;
  minion: number | null;
  who?: CiWho;
  behind: { run: number; name: string; sha: string; status: string; runner: string | null } | null;
}

export interface CiQueue {
  labels: string[];
  jobs: number;
  runners: number | null;
}

export interface CiWorkflow {
  name: string;
  file: string;
  verdict: CiRun | null;
  skipped: string[];
  quiet?: boolean;
}

export interface CiViewData {
  at: number;
  slug: string;
  branch: string;
  runners: CiRunner[] | null;
  waiting: CiWaitingJob[];
  running?: CiRunningJob[];
  queues?: CiQueue[];
  pending?: CiPendingRun[];
  workflows: CiWorkflow[];
  runs: CiRun[];
  fallbacks?: CiFallback[];
}

/** The fix minion as the minions list draws it (src/routes/machines.ts fixTicket); the page's own stand-in has fewer fields. */
export interface CiFixTicket {
  id?: number;
  number?: number | string;
  project_id: number;
  title: string;
  status: string;
  state?: TicketState | null;
  note?: string | null;
  last_activity?: string | null;
  created_at: number;
  updated_at?: number;
  closed_at?: number | null;
}

/** src/ci-problems.ts Problem, as GET api/ci sends it. */
export interface CiProblem {
  key: string;
  title: string;
  why?: string;
  fix?: string;
  quiet?: boolean;
  held?: number;
  since?: number;
  fixMinion?: { number: number; closed: boolean };
  noFix?: { ringsAt: number; late: boolean };
  rerun?: { sha: string; url?: string; state: 'running' | 'failed' | 'manual' };
  /** An oversize problem's job and size (#2602): what Accept marks. */
  over?: { job: string; size: number };
  fixTicket?: CiFixTicket;
  link?: { kind: 'minion' | 'taskmaster'; href: string; label: string; closed?: boolean };
}

/** A scheme's CI tools (src/ci-tools.ts, #2576): the catalog, its pick, and what each machine lending it CI found. */
export interface CiTools {
  catalog: { id: string; name: string; what: string; perf?: true }[];
  picked: string[];
  /** What its repo showed it needs (src/ci-tools-repo.ts): `filled` the pick was ticked from it, `more` what it shows that isn't picked. */
  repo?: { found: { id: string; why: string }[]; filled: boolean; more: { id: string; why: string }[] };
  /** `install`: Citadel's ask that its runner agent install tools there (src/tool-install.ts), or null. */
  machines: { name: string; vm: boolean; found: Record<string, boolean> | null; install?: { state: 'asked' | 'running' | 'done' | 'failed'; since: number; tools: string[]; at?: number; why?: string } | null }[];
}

export interface CiScheme {
  id: number;
  name: string;
  view: CiViewData;
  problems: CiProblem[];
  /** Jobs accepted over their line on purpose (#2602, src/pool-accepted.ts); absent from an older server. */
  accepted?: { job: string; size: number; by: string; at: number; why?: string }[];
  /** Absent from a server before #2576. */
  tools?: CiTools;
}

export interface CiRead {
  schemes: CiScheme[];
  pcs: PcView[];
  now: number;
  /** The runner pool's line (src/runner-pool.ts PoolView, Build 11 P1); null or absent from a server without it. */
  pool?: CiPool | null;
}

/** A job kind's measured runs (src/runner-pool.ts Measured): their percentile in threads, over how many. */
export type CiPoolMeasured = { threads: number; runs: number; mem?: { gb: number; runs: number } } | null;

/** One job in the runner pool's line (src/runner-pool.ts PoolLineJob). */
export interface CiPoolJob {
  repo: string;
  scheme: number;
  id: number;
  run: number;
  name: string;
  labels: string[];
  ship: boolean;
  since: number;
  size: number;
  /** What its kind's runs measured (#2333); null before any, when it counts the spec's number. */
  measured: CiPoolMeasured;
  place: number;
  step: number;
  machine: string | null;
  why: string | null;
  /** Its scheme is on the pool, which starts it; false: its standing runners take it. */
  pool: boolean;
  /** Its runner is starting (place 0). */
  starting: boolean;
}

/** A job running on a machine (src/runner-pool.ts PoolRunning); another scheme's has no repo, scheme 0. */
export interface CiPoolRunning {
  repo: string;
  scheme: number;
  name: string;
  size: number;
  measured: CiPoolMeasured;
  since: number;
  pool: boolean;
  starting: boolean;
}

/** A machine lending CI: its room in threads and what runs there (src/runner-pool.ts PoolMachineView). */
export interface CiPoolMachine {
  id: number;
  name: string;
  limit: number;
  /** The larger of booked and measured. */
  used: number;
  booked: number;
  /** What its runners used at their newest samples (#2333); null: no sample. */
  measured: number | null;
  free: number;
  /** The whole PC's threads, how many are in use, and the most new jobs may take it to (#2333); null: not measured. */
  pc: { threads: number; used: number; most: number } | null;
  off: string | null;
  /** Citadel's disk there (src/runner-pool.ts DiskUse, friends' PCs F3): bytes free on its drive, GB Citadel keeps, the cap; null: not measured. */
  disk?: {
    free: number | null;
    used_gb: number | null;
    cap_gb: number | null;
    /** The owner typed the cap; false or absent: Citadel's default (#2528). */
    cap_own?: boolean;
    /** Slot folders deleted for the cap in the last day, newest first: `<repo>/<slot-n>`, GB, when (#2528). */
    cut?: { folder: string; gb: number; at: number }[];
  } | null;
  /** Its pause and its owner's busy spell (src/owner-busy.ts OwnerUse, Build 11 P4). */
  use?: {
    pause: { until: number | null; by: string; at: number; words: string } | null;
    busy: { why: string; since: number; anyway: boolean; memory?: boolean } | null;
    /** Its owner's manners holding new starts (F4, src/owner-busy.ts heldWords), after "is "; null or left out: none. */
    held?: string | null;
  } | null;
  running: CiPoolRunning[];
}

export interface CiPool {
  at: number;
  /** The jobs of the schemes the viewer can see, in line order. */
  line: CiPoolJob[];
  /** Every job in the line, seen or not. */
  total: number;
  machines: CiPoolMachine[];
  /** Nothing can be started: the line only says what would be. */
  watching: boolean;
  /** Since when (ms) GitHub's run lists are behind or its job queue is down, and its own word on Actions (#2638); null or absent while it's fine. */
  github?: { lists: number | null; queue: number | null; says: string | null } | null;
}

/** A scheme's one dot (src/attention.ts Verdict, #2352): every list row and pill reads it. */
export interface AttentionVerdict {
  tone: 'you' | 'stuck' | 'moving' | 'clear';
  word: string;
}
export type AttentionPage = 'releases' | 'ci' | 'status' | 'machines';
/** One thing that needs a person, is stuck, is moving, or is quiet (src/attention.ts Item). */
export interface AttentionItem {
  id: string;
  scheme: number;
  group: 'you' | 'stuck' | 'moving' | 'quiet';
  what: string;
  waitsOn: WaitsOn;
  pages: AttentionPage[];
  action?: { label: string; href: string } | { label: string; post: string; body: Record<string, unknown> };
  alt?: string;
  eta?: number | null;
  go?: true;
}
/** GET /api/attention. */
export interface AttentionRead {
  items: AttentionItem[];
  verdicts: Record<string, AttentionVerdict>;
  all: AttentionVerdict;
  pages: Record<AttentionPage, AttentionVerdict>;
  now: number;
}
