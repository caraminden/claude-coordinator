// The machines' API shapes (Build 7, worker machines): the Machines page, its panels, the Workers tile's machine rows and
// the Runs on mark. Kept apart from types.d.ts, which re-exports them, so that file's size budget holds.
import type { WorkerLimit, WorkersTile } from './types/workers.js';

/** A machine's row on the Workers tile (src/turn-line.ts machinePools, src/routes/workers.ts). */
export interface WorkerMachine {
  id: number;
  name: string;
  owner: string | null;
  mine: boolean;
  used: number;
  size: number;
  cap: number;
  pool: WorkersTile['pool'];
  min: number;
  max: number;
  waiting: number;
  block: string | null;
  priority: number | null;
  away: number | null;
  pressed: string | null;
  reading: { cpu: number | null; mem: number | null } | null;
  limits: WorkerLimit[];
}

/** One place on the tile: perigee (id 0) or a machine. */
export type WorkerPlace = Pick<WorkerMachine, 'id' | 'name' | 'used' | 'size' | 'pool' | 'limits'>;

// The role cards and worker row.

/** A role's name on a machine (src/machine-roles.ts Role). */
export type MachineRoleKey = 'tools' | 'screen' | 'ci' | 'turns' | 'gpu' | 'builds';

/** The caps an owner sets on a role's card (src/machine-roles.ts Caps, without the Tools ticks machines.ts view takes out). */
export interface MachineRoleCaps {
  workers?: number;
  threads?: number;
  memory_gb?: number;
  disk_gb?: number;
  /** CI's "Keep for me" (#2544): threads its owner keeps for themselves, which CI never plans into. */
  keep_threads?: number;
  /** Its owner lent the role to every turn in its schemes, not only theirs (Build 10 H1, src/access.ts lendsToEveryone). */
  everyone?: true;
  /** Lent to every scheme its owner sees, so a new one is added (#2387); none: a fixed list. */
  every_scheme?: true;
}

/** One role of a machine as its row's cards read it (src/machines.ts view `roles`, src/machine-roles.ts RoleRow plus its name). */
export interface MachineRole {
  role: MachineRoleKey;
  name: string;
  on: boolean;
  caps: MachineRoleCaps;
  setup: Record<string, unknown> | null;
  projects: number[];
}

/** A worker's caps (src/worker-join.ts WorkerCaps). */
export interface MachineWorkerCaps {
  workers: number;
  threads: number;
  memory_gb: number;
  disk_gb: number;
}

/** One line of a worker's self-test (src/worker-join.ts CheckLine). */
export interface MachineCheckLine {
  key: string;
  name: string;
  state: 'waiting' | 'running' | 'ok' | 'fail';
  text: string;
}

/** A worker's self-test (src/worker-join.ts SelfTest). */
export interface MachineSelfTest {
  id: string;
  at: number;
  done: number | null;
  ok: boolean;
  why: string | null;
  lines: MachineCheckLine[];
}

/** A folder its owner lets marked minions use (src/host-reach.ts HostFolder). */
export interface MachineFolder {
  name: string;
  path: string;
  write: boolean;
  ready: boolean;
}

/** A program its owner lets marked minions start (src/host-reach.ts HostProgram). */
/** A task of a lent folder, as its agent reports it: a fixed command, no shell (#2468 edits it from the page). */
export interface MachineTask {
  name: string;
  run: string[];
  about?: string;
  args?: boolean;
}

export interface TaskHint {
  say: string;
  exit?: number;
  match?: string;
}

/** What the page shows of machine-agent.json past the row (#2472; src/machine-folders.ts MachineConfig). */
export interface MachineConfig {
  servers: { name: string; run: string[]; env?: string[] }[];
  tasks: Record<string, Record<string, { hints: TaskHint[]; screen: boolean }>>;
  jobs: { dir: string; distro?: string; folders: Record<string, string>; max_limit_h: number | null; max_disk_gb: number | null; gpu: boolean } | null;
  /** The programs block as written (#2475); absent from an agent's module from before. */
  programs?: MachineProgram[];
  /** A test box's screen lock file as written; null when the key isn't there. */
  screen_lock?: string | null;
  hand: string[];
}

export interface MachineProgram {
  name: string;
  path: string;
  about: string;
  args: boolean;
}

/** A machine's minion-turn worker as its row shows it (src/worker-join.ts WorkerView). */
export interface MachineWorker {
  on: boolean;
  here: boolean;
  seen: number | null;
  host: string | null;
  wsl: boolean;
  caps: MachineWorkerCaps | null;
  /** What it holds now, while here (#2085): the page's caps where set, else its own. */
  held: MachineWorkerCaps | null;
  /** Its PC's threads and memory while here (#2250); absent from an older server. */
  pc?: { threads: number; memory_gb: number } | null;
  image: { state: 'ready' | 'building' | 'failed' | 'own'; text: string } | null;
  claude: string | null;
  claude_wanted: string | null;
  signed_in: boolean | null;
  /** The schemes its turns are lent to that need mise, when its turns have none (#2456): theirs run elsewhere. Absent from an older server. */
  no_mise?: string[];
  /** Why a sign-in could not be read there (#2338), or null. */
  signin_why?: string | null;
  /** Whether its owner can sign it in to Claude from here (#3025): false until its image is built, null while away or from an older worker. */
  signs?: boolean | null;
  /** The sign-in its owner started here, or how the last one just ended (src/worker-signin.ts). */
  signin?: { id: string; n: number; step: 'starting' | 'link' | 'checking' | 'done' | 'failed'; why: string | null } | null;
  /** Each linked Claude account and whether it is signed in there (#2061): in, out, or to another organization; null when not known. */
  accounts?: { n: number; there: 'in' | 'out' | 'other' | 'expired' }[] | null;
  github: boolean | null;
  disk_gb: number | null;
  /** What fills disk_gb, in GB (#2924); null or absent from an older worker or server. */
  disk_parts?: { images: number; caches: number; minions: number; other: number } | null;
  full: boolean;
  folders: MachineFolder[] | null;
  folder_problems: string[];
  test: MachineSelfTest | null;
  passed: number | null;
  twice: boolean;
}

/** What a machine's agent last reported about its PC (src/machine-join.ts MachineReport). */
export interface MachineReport {
  host: string;
  os: 'windows' | 'linux' | 'macos';
  os_name: string;
  wsl: { present: boolean; version: string | null } | null;
  in_wsl: boolean;
  threads: number;
  memory_gb: number;
  disk_free_gb: number | null;
  gpu: string | null;
  screen: boolean | null;
  admin: boolean | null;
  /** Windows: Hyper-V there and its VMs (null: it can't list them); null off Windows or from an older agent. */
  hyperv?: { present: boolean; vms: string[] | null } | null;
  agent: number;
}

/** A machine as the Machines page gets it (src/machines.ts view, GET api/machines and the `machines` stream message): the fields the role cards and worker row read. */
export interface MachineRow {
  id: number;
  /** Its owner's manners (friends' PCs F4, src/owner-busy.ts Manners) and what holds new work now; left out by a server from before them. */
  manners?: { hours: { from: string; to: string; zone: string } | null; battery: boolean; metered: boolean; upload_mbps: number | null; held: string | null; self_check?: { ran: number; over: number; step: number; risk: number } | null };
  /** A Windows PC's test box (friends' PCs F10, src/test-box.ts boxView): null off Windows and on a VM. */
  test_box?: { on: boolean; box: number | null; cannot: string | null; status: { state: string; text: string; at: number } | null; kit?: { version: string; state: 'current' | 'waiting' | 'failed'; why: string; at: number } | null; hold?: string | null } | null;
  name: string;
  owner_id: number | null;
  online: boolean;
  status: 'ready' | 'fix' | 'down' | 'asleep' | 'checking';
  reason: string;
  last_seen_at: number | null;
  token_showable: boolean;
  /** The schemes it is lent to: its list. */
  projects: number[];
  /** A CI runner host's row. */
  runners: boolean;
  /** Its CI runner agents connected now, beside its agent (Build 7 M2b). */
  /** Its CI runner agents connected now; `update` is where its own update stands (#2310), null until it says, and `latest` the version Citadel serves. */
  runner_agents?: {
    os: 'windows' | 'linux';
    host: string;
    since: number;
    self_update?: boolean /** Windows: whether MSVC is there (#2390); null: not said yet. */;
    msvc?: boolean | null;
    /** Windows: its C++ Build Tools install from the CI card (#2529), null when none was asked for since Citadel started. */
    tools_install?: { state: 'asked' | 'running' | 'done' | 'failed'; since: number; tools: string[]; at?: number; why?: string } | null;
    update?: { version: string; state: 'current' | 'waiting' | 'updating' | 'failed'; why: string; at: number } | null;
    latest?: string | null;
  }[];
  roles?: MachineRole[];
  /** The roles Pause all switched off; null when it isn't paused. */
  paused: MachineRoleKey[] | null;
  /** When that ends (ms, null: when resumed), with its words; null when it isn't paused. */
  paused_until?: { until: number | null; words: string } | null;
  priority: number | null;
  worker: MachineWorker | null;
  report: MachineReport | null;
  /** Each role its PC can't do, with why (src/machine-roles.ts rolesCannot); absent from a server before it. */
  cannot?: Partial<Record<MachineRoleKey, string>>;
  /** Roles with work queued for them, and those of them that can't run it yet (src/machines.ts demand): red only for these. */
  asked?: MachineRoleKey[];
  blocks?: MachineRoleKey[];
  lend: { server: string | null; workspaces: string[] } | null;
  /** false: its agent is from before #439 and lends what its own command line says, its folders behind workspace_tools. */
  managed?: boolean | null;
  workspace_tools?: boolean;
  /** Its CI runner agent is from before it could update itself (#2310). */
  runner_update?: { url?: string | null; os: ('windows' | 'linux')[] } | null;
  /** What its agent's jobs block lets jobs use, or null: no jobs there. */
  jobs: { gpu?: unknown; folders?: string[] } | null;
  /** adding and removing: a change from the page on its way (#2373). */
  workspaces: { name: string; path?: string; read?: string[]; git_sync?: boolean; tasks?: MachineTask[]; adding?: boolean; removing?: boolean; gone?: boolean }[];
  /** Its owner turned screenshots on in machine-agent.json (a test box); absent from an agent before #2468. */
  screenshots?: boolean;
  screen: { holder: { what: string; who: string; since: number | null } | null; line: unknown[] } | null;
  programs: MachineProgram[] | null;
  config_file: string | null;
  /** Its agent adds and takes out folders when the page asks (#2373). */
  folders_here?: boolean;
  /** It also edits a folder's tasks, read folders, git_sync and screenshots when the page asks (#2468). */
  tasks_here?: boolean;
  /** The schemes its Windows screen role is lent to with no folder of theirs here yet (#2599); null while offline. */
  no_folder?: number[] | null;
  /** A scheme's repo being cloned there from the page, or the clone that failed. */
  folder_clone?: { scheme: string; repo: string; state: 'cloning' | 'failed'; error: string | null; since: number } | null;
  removing?: unknown;
  /** For the connect and remove panels (src/machines.ts view). */
  created_at: number;
  /** The computer it is a VM on (Build 10 H4), or null. */
  vm_of?: number | null;
  /** What it adds (friends' PCs F6, src/pc-meter.ts MeterView): its week's jobs and hours, and the replay's estimates; null: no meter. */
  meter?: MachineMeter | null;
  /** Its VMs (Build 10 H4: a VM is a capability of its computer), each as its own row: they never show as machines of their own. */
  vms?: MachineRow[];
  /** Its agent is from before and reports nothing: Update replaces it. */
  update?: boolean;
  /** Where its self-updating agent's update stands (#2337), as it last said; null for one from before, or offline. */
  /** Its agent updates itself (#2337): the row shows the Agent line from its connect on, Checking until its first report. */
  agent_self_update?: boolean;
  agent_update?: { version: string; state: 'current' | 'waiting' | 'updating' | 'failed'; why: string; at: number } | null;
  /** Nobody is signed in, so desktop jobs wait: its agent is the copy Windows started at boot (#2416), or its desktop CI starts are refused for it (#2594). */
  signed_out?: boolean;
  /** A second copy on its token, kept off (#2416); null: none. */
  copies?: MachineCopies | null;
}

/** One copy of a machine's agent (#2416): its PC, its install, and whether Windows started it at boot. */
export interface MachineAgentCopy {
  host: string;
  instance: string;
  path: string;
  boot: boolean;
}
/** Two copies on one token (#2416): the one connected (null: none now), the one kept off, and the owner's pick. */
export interface MachineCopies {
  here: MachineAgentCopy | null;
  other: MachineAgentCopy & { seen: number };
  picked: boolean;
  kept: { host: string; instance: string } | null;
}

// The connect, merge, remove, set up and runs-on pages.

/** Where a join code stands (src/machine-join.ts joinState). */
export type MachineJoinState = 'waiting' | 'expired' | 'refused' | 'joined' | 'connected';

/** A join code just made (POST api/machines/joins, api/machines/:id/join: src/routes/machines.ts). */
export interface MachineJoin {
  id: number;
  code: string;
  expires_at: number;
  agent_url: string;
  /** Only on an Update's: the machine's own name. */
  name?: string;
}

/** A join code as watched (GET api/machines/joins/:id: src/routes/machines.ts). */
export interface MachineJoinLook {
  id: number;
  expires_at: number;
  state: MachineJoinState;
  /** Why a used code joined nothing. */
  refused: string | null;
  machine: MachineRow | null;
}

/** What takes a removed worker off its PC, by shell (src/machine-away.ts UNINSTALL). */
export interface MachineUninstall {
  powershell: string;
  bash: string;
}

/** The answer to DELETE api/machines/:id (src/routes/machines.ts): a 202 carries removing. */
export interface MachineRemoveReply {
  removing?: boolean;
  uninstall: MachineUninstall;
  /** The admin PowerShell that takes its Windows test box (VM, disk, SYSTEM task and kit) off that PC, or null (src/test-box.ts boxLeftovers). */
  testbox?: string | null;
}

/** A step of a role's Set up (src/role-setup.ts Step). */
export interface SetupStep {
  text: string;
  state: 'waiting' | 'running' | 'ok' | 'fail';
  /** A CI line about this scheme alone. */
  scheme?: number;
}

/** What a PC lacks that needs an administrator (src/role-setup.ts Admin). */
export interface SetupAdmin {
  needs: string[];
  pm: string | null;
  /** The agent wrote its elevate script with these needs (public/role-setup.js SCRIPT_NEEDS): the card shows the one line that runs it. */
  script?: true;
  /** Where it wrote the script, when that is a plain path (public/role-setup.js ELEVATE_AT): the card's line names it. */
  at?: string;
}

/** A role's Set up or Test run, in the role's setup.run (src/role-setup.ts Run). */
export interface SetupRun {
  id: string;
  role: 'tools' | 'screen' | 'turns' | 'gpu' | 'ci' | 'builds';
  kind: 'setup' | 'test';
  at: number;
  by: string;
  done: number | null;
  ok: boolean | null;
  /** A restart cut it short: red, but not a failed Set up (src/role-setup.ts). */
  interrupted?: boolean;
  /** Minion turns: the failure this run is trying again, which stands until it passes. */
  failed_before?: string;
  why: string | null;
  admin: SetupAdmin | null;
  worker_install: boolean;
  steps: SetupStep[];
  report: string | null;
  shot: number | null;
}

/** A minion's Runs on mark (src/runs-on.ts view). */
export interface RunsOnMark {
  on: string;
  /** Unset on the mark the page shows at once, before the server's answer. */
  machine?: number | null;
  by: string;
  at: number;
}

/** One computer a person could pick for Runs on, with why not (src/machine-pools.ts choices). */
export interface RunsOnChoice {
  id: number;
  name: string;
  why: string | null;
}

/** One machine's card meter (src/pc-meter.ts MeterView). */
export interface MachineMeter {
  days: { day: string; jobs: number; jobHours: number; waitSaved: number | null; rough: boolean }[];
  jobs: number;
  jobHours: number;
  threadHours: number;
  waitSavedHours: number | null;
  paidMinutesSaved: number | null;
  perigeeHoursSaved: number | null;
  share: number | null;
  gap: number | null;
  empty: { since: number | null } | null;
}
