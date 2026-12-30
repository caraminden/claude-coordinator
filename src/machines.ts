// Machines: people's own computers lending their MCP servers (a Godot editor, say) to threads.
// A machine runs public/machine-agent.mjs, which dials out to the app and holds an event stream
// open; perigee can't reach a laptop directly, so everything flows over connections the laptop
// opens. During a turn, each online machine appears to claude as a stdio MCP server
// (src/machine-mcp.ts) that pipes its messages through here: claude -> proxy -> POST -> agent
// stream -> local MCP server, and back the same way. Each proxy is one session, and the agent
// runs one copy of the MCP server per session, so concurrent threads never share one.
// An agent with a workspaces config also serves its own workspace tools (server "ws"), which threads
// see as mcp__<name>-ws__….
// What a machine lends is ticked on the Machines page (#439): its agent reports the MCP servers and
// workspaces it found on that computer, by name, and serves only the ticked ones. An agent set up
// before that (it posts no version) lends the MCP server on its own command line, and its workspace
// tools while a person has the machine's workspace tools switched on.
import { untilSaved } from './http.ts';
import { SERVER_TOOLS } from './server-tools.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { lendsRole } from './access.ts';
import type { Ship } from './ci-ships.ts';
import { seal, unseal } from './credentials.ts';
import type { Machine, Store } from './db.ts';
import { type AgentJobMessage, cleanOffer, storedOffer, storedSettings } from './machine-jobs.ts';
import { every } from './every.ts';
import { UNINSTALL } from './machine-away.ts';
import { thrown } from './thrown.ts';
import { asData } from './quote.ts';
import type { WorkerJoin } from './worker-join.ts';
import type { RoleSetups } from './role-setup.ts';
import { FolderEdits, foldersHere, stillTicked, tasksHere } from './machine-folders.ts';
import { HostStarts, cleanPrograms, type HostProgram } from './host-reach.ts';
import { cleanReport, agentIsOld, type MachineReport, storedReport } from './machine-join.ts';
import { pausedRoles, pausedUntil, setPaused } from './machine-pause.ts';
import { legacyFromRoles, ROLE_NAMES, rolesCannot, type Role, setupFailed } from './machine-roles.ts';
import { BoxJobs, type BoxNews, JOB_WORDS, replyHead, replyText, type RpcReply, type ToolCall, unendedJob, waitingJob } from './box-jobs.ts';
import { POOLED_WINDOWS, WindowsPool, WS_SUFFIX } from './machine-pick.ts';
import { noFolder } from './folder-asks.ts';
import type { RunnerManifest, RunnerUpdate } from './ci-runner.ts';
import { mannersOf } from './owner-busy.ts';
import { readScope } from './read-scope.ts';
import { ToolInstalls } from './tool-install.ts';
import { boxView } from './test-box.ts';
import { AgentLinks, type EndSeen } from './agent-links.ts';
import type { MachineNotices } from './machine-notices.ts';

/** A VM on a computer (Build 10 H4): it shows only on its host's card, and its owner is its host's. */
export const isVm = (m: Pick<Machine, 'vm_of'>): boolean => m.vm_of != null;

/**
 * Link the machines named like the Hyper-V VMs a computer's agent found (One kind of machine section 3: "a VM is a
 * capability of its host") to it as its VMs: only its owner's own machines (or one with no owner yet), and never the
 * computer itself or one already a VM elsewhere. A VM no longer listed stays linked (a VM stopped or saved still lists).
 * True when it linked one.
 */
export function vmsFound(store: Pick<Store, 'listMachines' | 'linkMachineVm'>, host: Machine, names: string[]): boolean {
  if (isVm(host) || !names.length) return false;
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  let linked = false;
  for (const m of store.listMachines()) {
    if (m.id === host.id || isVm(m) || !wanted.has(m.name.toLowerCase())) continue;
    if (m.owner_id !== null && m.owner_id !== host.owner_id) continue;
    if (store.linkMachineVm(m.id, host.id)) {
      console.log(`Machine VMs (H4): ${m.name} (row ${m.id}) is now a VM on ${host.name} (row ${host.id}), which reports it in Hyper-V.`);
      linked = true;
    }
  }
  return linked;
}

/** Machine names double as MCP server names, so tools read mcp__<name>__<tool>. */
export const MACHINE_NAME = /^[a-z0-9][a-z0-9-]{0,29}$/;
/** Names the app's own MCP servers already use, the tools the server runs (src/server-tools.ts) among them. */
export const RESERVED_NAMES = new Set(['thread', 'coordinator', POOLED_WINDOWS, ...SERVER_TOOLS.map((t) => t.name)]);
// A machine's workspace tools are the MCP server <name>-ws (src/machine-pick.ts), so no machine may be named that way.
export { WS_SUFFIX };

/**
 * What an agent says it runs (machine-agent.mjs `describe`), as a machine's mcp_kind and mcp_command (#308): for one
 * added before the Machines page kept them. Null when it can't tell: a description cut at the route's 200 characters, or a
 * command, which the agent joins with spaces and so loses its quoting (that machine's setup lines follow the form, saying so).
 */
export function mcpFromAgent(describe: string): Pick<Machine, 'mcp_kind' | 'mcp_command'> | null {
  if (!describe || describe.length >= 200) return null;
  if (describe === 'workspace tools only') return { mcp_kind: 'none', mcp_command: '' };
  const claude = describe.match(/^(.+) \(from Claude Code's config\)$/);
  return claude ? { mcp_kind: 'claude', mcp_command: claude[1] } : null;
}

/** An MCP server's name as an agent reports it (machine-agent.mjs SERVER_NAME), and a workspace's. */
export const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
export const WORKSPACE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
/** What the setup lines ran for a machine added as a Claude Code server with no name typed (#308). */
const DEFAULT_CLAUDE_MCP = 'godot-ai';

/**
 * What a person ticked for a machine to lend (#439): one of the MCP servers its agent found, and its workspaces, by name.
 * gpu_off (#1175): GPU jobs switched off, so a GPU_TASK is refused and one running is stopped.
 * before_ticks: saved for an agent from before #439, only to hold gpu_off; its ticks start fresh once it is managed.
 */
export type Lend = { server: string | null; workspaces: string[]; gpu_off?: true; before_ticks?: true } & WorkerLend;
/** worker (Build 7): the Minion turns switch. Off unless set, so a machine linked before it lends no worker. */
type WorkerLend = { worker?: true };
/** The workspace task that runs a job with the machine's GPU on (tools/win-test-box/gpu.ps1 adds it). */
export const GPU_TASK = 'run-gpu';
const GPU_OFF_WHO = 'the GPU jobs switch on the Machines page';
/** An MCP server an agent found on its computer: in Claude Code's config, or in its own machine-agent.json. */
export type FoundServer = { name: string; from: 'claude' | 'file' };

/** A lend as a person's PATCH or machines.lend gives it, or null when it isn't one. */
export function cleanLend(input: unknown): Lend | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const v = input as { server?: unknown; workspaces?: unknown; gpu_off?: unknown; before_ticks?: unknown };
  if (v.server !== null && !(typeof v.server === 'string' && SERVER_NAME.test(v.server))) return null;
  if (!Array.isArray(v.workspaces) || v.workspaces.length > 50 || !v.workspaces.every((w: unknown) => typeof w === 'string' && WORKSPACE_NAME.test(w))) return null;
  return { server: v.server as string | null, workspaces: [...new Set<string>(v.workspaces)], ...(v.gpu_off === true ? { gpu_off: true as const } : {}), ...(v.before_ticks === true ? { before_ticks: true as const } : {}), ...((input as WorkerLend).worker === true ? { worker: true as const } : {}) };
}

/** What a machine lends, from its roles (Build 7 M1: machines.lend is only written, for a rollback). */
const storedLend = (store: Pick<Store, 'machineLend'>, m: Pick<Machine, 'id'>): Lend | null => store.machineLend(m.id);

/** The servers an agent can offer: the MCP server it lends, and its built-in workspace tools. */
export type MachineServer = 'mcp' | 'ws';
export type OnlineMachine = Machine & { servers: MachineServer[] /** The MCP server ticked now; null from an agent that lends what its command line says. */; lent: string | null };

// An agent that stops reading (asleep mid-stream) is dropped rather than buffered for forever.
const MAX_BACKLOG = 64 * 1024 * 1024;
const PING_MS = 25_000;
// An agent that beats (public/machine-agent.mjs posts one every 20 s) and has gone this long without one is
// asleep or gone: a ping the app writes can't tell, since the kernel, or Caddy in front, takes it anyway.
const BEAT_LOST_MS = 70_000;
/** Beats this late (two missed) and a self-updating agent may be gone: an older agent may take its row again (#2372). */
const BEAT_LATE_MS = 45_000;
// How long a check (#307) waits on each server: a machine's MCP server may take a while to start.
const CHECK_MS = 30_000;

/** One server's check (#307): whether MCP initialize and tools/list came back, and what it lists. */
export type CheckResult = { server: MachineServer; ok: boolean; tools: string[]; error: string | null; ms: number /** When, as kept: a check of only some servers keeps the last one's time. */; at?: number };
/**
 * A machine's last check as machines.last_check keeps it (#437). `runners` (with the host and OS a runner agent reported) is
 * what releases before Build 10 H6 wrote for a CI runner host's row: nothing reads it now, as every row is one PC's.
 */
export type StoredCheck = { at: number; results: CheckResult[]; runners?: true; host?: string; os?: 'windows' | 'linux' };

// Citadel checks a machine when its agent connects and hourly while connected (#437): a check starts a copy of its MCP server.
const CHECK_EVERY_MS = 60 * 60_000;
// An agent from before workspaces never posts its info, so its connect check starts this long after it connects.
const CHECK_UNASKED_MS = 10_000;
// An always-on machine is Down once offline this long; one never connected is Down this long after it was added.
const DOWN_AFTER_MS = 5 * 60_000;
const NEVER_CONNECTED_MS = 60 * 60_000;

/**
 * What a machine's line says (#437). ready, fix (yellow) and down (red) are the colours; asleep has none.
 * checking (no colour either) is the few seconds between connecting and its first check.
 */
export type MachineStatus = {
  status: 'ready' | 'fix' | 'down' | 'asleep' | 'checking';
  /** One line saying why, without a time: `when` carries that. */
  reason: string;
  /** The button that fixes it, if one does. */
  fix: 'check' | 'workspace_tools' | 'tick' | 'lend' | 'token' | 'remove' | 'always_on' | null;
  when: { label: 'checked' | 'seen' | 'added'; at: number } | null;
};

export type StatusFacts = {
  now: number;
  /** When this server started: an agent can't have been seen offline before then. */
  startedAt: number;
  online: boolean;
  /** Its minion-turn worker is running there (Build 7), with or without the machine's agent beside it. */
  workerHere?: boolean;
  /** A CI runner host: its agent is the runner agent, or was at its last connection. */
  runners: boolean;
  /** One PC's row (Build 7 M2b): its CI runner agents are connected beside its agent. */
  runnersBeside?: boolean;
  /** One PC's row that runs CI (its CI role came from runner agents), none of them connected now. */
  ciDown?: boolean;
  /** What is ticked to lend that its agent didn't find on that computer (#2194: an agent now on another PC). */
  missing?: string[];
  alwaysOn: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  /** The servers a turn would get from it now (relay.online()). */
  offers: MachineServer[];
  /** Its agent offers workspace tools, but its switch is off. */
  wsOff: boolean;
  /** Its agent takes ticks from the Machines page (#439), and whether it found anything there to tick. */
  managed: boolean;
  finds: boolean;
  check: StoredCheck | null;
  /** How many schemes are on its list (#438). */
  lent: number;
};

/** The one place a machine's status is decided (#437); test/machine-status.test.ts holds its table. */
export function machineStatus(f: StatusFacts): MachineStatus {
  const s = (status: MachineStatus['status'], reason: string, fix: MachineStatus['fix'] = null, when: MachineStatus['when'] = null): MachineStatus => ({ status, reason, fix, when });
  // A worker alone is a whole machine: there may be no agent, or nothing else to lend, on that computer.
  // An agent that was there and is gone is still missed: an always-on machine's lent tools went with it.
  if (f.workerHere && !f.runners && !f.offers.length && (f.online || f.lastSeenAt === null || !f.alwaysOn)) return f.lent ? s('ready', 'Runs minion turns') : s('fix', 'Lent to no scheme', 'lend');
  if (!f.online) {
    const added = { label: 'added', at: f.createdAt } as const;
    if (f.lastSeenAt === null) return f.now - f.createdAt >= NEVER_CONNECTED_MS ? s('down', 'Never connected', 'remove', added) : s('asleep', 'Not connected yet', null, added);
    const seen = { label: 'seen', at: f.lastSeenAt } as const;
    // Offline since this server started at the earliest: a restart isn't the machine's fault.
    if (f.alwaysOn && f.now - Math.max(f.lastSeenAt, f.startedAt) >= DOWN_AFTER_MS) return s('down', 'Offline', 'always_on', seen);
    return s('asleep', f.alwaysOn ? 'Offline' : 'Asleep', null, seen);
  }
  if (f.runners) return s('ready', 'CI runner host, connected');
  // A PC that runs CI may lend no tools: only something ticked that isn't there is wrong, and each line names the CI half too.
  const ci = f.runnersBeside ? 'CI runners up · ' : f.ciDown ? 'CI runners not connected · ' : '';
  if (f.managed && f.missing?.length) return s('fix', `${ci}Ticked but not on that computer: ${f.missing.join(', ')}`, 'tick');
  if (!f.offers.length && f.ciDown) return s('fix', 'CI runners not connected');
  if (!f.offers.length && f.runnersBeside) return s('ready', 'CI runner host, connected');
  if (!f.offers.length && f.managed) {
    return f.finds ? s('fix', 'Lends nothing: nothing is ticked', 'tick') : s('fix', 'Found nothing to lend on that computer', 'tick');
  }
  if (!f.offers.length) {
    return f.wsOff ? s('fix', 'Lends nothing: workspace tools are off', 'workspace_tools') : s('fix', 'Lends nothing: no MCP server or folder on that computer', 'token');
  }
  const results = f.offers.map((server) => f.check?.results.find((r) => r.server === server));
  if (results.some((r) => !r)) return s('checking', `${ci}Checking its tools…`);
  const checked = { label: 'checked', at: f.check!.at } as const;
  const failed = results.find((r) => !r!.ok);
  if (failed) return s('fix', `${ci}Its ${failed.server === 'ws' ? 'workspace ' : ''}tools didn't start: ${failed.error}`, 'check', checked);
  if (!f.lent) return s('fix', `${ci}Lent to no scheme`, 'lend', checked);
  const tools = results.reduce((n, r) => n + r!.tools.length, 0);
  const count = `${tools} tool${tools === 1 ? '' : 's'}`;
  return f.ciDown ? s('fix', `${ci}${count} ready`, null, checked) : s('ready', `${ci}Ready · ${count}`, null, checked);
}

export function storedCheck(m: Pick<Machine, 'last_check'>): StoredCheck | null {
  try {
    return m.last_check ? JSON.parse(m.last_check) : null;
  } catch {
    return null;
  }
}

const SSE_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };

/** The jobs an agent's info says it holds, or null when it names none. */
function cleanKnown(v: unknown): { id: number; state: string }[] | null {
  return Array.isArray(v) ? v.slice(0, 100).flatMap((k: { id?: unknown; state?: unknown } | null) => (Number.isInteger(k?.id) && typeof k!.state === 'string' ? [{ id: k!.id as number, state: k!.state.slice(0, 20) as string }] : [])) : null;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A machine's secret: its id (to look it up) and 32 random bytes. Its hash checks it; a sealed copy is only for its owner's Show (#1355). */
export function newToken(machineId: number): string {
  return `ccm_${machineId}_${randomBytes(32).toString('base64url')}`;
}

interface Agent {
  res: ServerResponse;
  host: string;
  command: string;
  since: number;
  sessions: Set<string>;
  // What the agent says it offers; an agent from before workspaces never says, and lends its MCP server.
  servers: MachineServer[];
  /** It posts v 2 (#439): it reports what it found and serves what is ticked. Otherwise it lends what its own command line says. */
  managed: boolean;
  found: FoundServer[];
  workspaces: AgentWorkspace[];
  problems: string[];
  /** The programs its owner lets marked minions start there (Build 7 T8, src/host-reach.ts), and the config file that lists them. */
  programs?: HostProgram[];
  configFile?: string | null;
  /** Its config's screenshots switch (#2468); undefined from an agent before it says. */
  screenshots?: boolean;
  /** The jobs (#857) it last said it holds; null when it named none at all, or hasn't said. */
  jobs?: Set<number> | null;
  /** Its hourly check, and the connect check for an agent that never posts its info (#437). */
  timers: NodeJS.Timeout[];
  /** When it last beat; null for an agent from before beats, which is never dropped for missing them. */
  beat?: number;
  /** A test box's screen (#1422), from its beats: who has it and who waits in its line. */
  screen?: ScreenState | null;
  /** What it says the PC can do (Build 7 M2), from its info; null: it posted info with none, an agent from before that needs an update. Unset before its first info. */
  report?: MachineReport | null;
  /** It updates itself (#2337): it said update=1 as it connected, so its row never shows Update. */
  selfUpdate?: boolean;
  /** Its install (#2416): the id kept beside its file and that file's path; empty from an agent from before. */
  instance?: string;
  path?: string;
  /** The copy Windows started at boot, before anyone signed in (#2416): desktop jobs wait for its owner's sign-in. */
  boot?: boolean;
  /** The manifest version last sent to it, so a reload that changed nothing sends nothing. */
  sent?: string;
  /** Where its update stands, as it last said. */
  update?: RunnerUpdate;
}

export type ScreenUser = { what: string; who: string; since: number | null };
export type ScreenState = { holder: ScreenUser | null; line: ScreenUser[] };

/** The screen a beat reports, cut to size; null when it says nothing usable. */
export function cleanScreen(v: unknown): ScreenState | null {
  type Raw = { what?: unknown; who?: unknown; since?: unknown } | null | undefined;
  const s = v as { holder?: Raw; line?: Raw[] } | null;
  if (!s || typeof s !== 'object' || !Array.isArray(s.line)) return null;
  const user = (u: Raw): ScreenUser | null => (u && typeof u === 'object' ? { what: String(u.what ?? '').slice(0, 200), who: String(u.who ?? '').slice(0, 200), since: Number.isFinite(u.since) ? (u.since as number) : null } : null);
  return {
    holder: user(s.holder),
    line: s.line
      .slice(0, 50)
      .map(user)
      .filter((u: ScreenUser | null): u is ScreenUser => !!u),
  };
}

/** One job for a CI runner agent (#328): add, list or remove one scheme's runners on its PC. */
export type RunnerJob = { op: 'add'; scheme: number; count: number } | { op: 'list' } | { op: 'logs'; repo?: string; slot?: number } | { op: 'remove'; scheme: number } | { op: 'start'; scheme: number; slot: number; once: string; name: string; session?: true };
/** What the agent answers: whether its script exited 0, and the end of what it printed. */
export type RunnerJobResult = { ok: boolean; output: string };
// Downloading the 100 MB runner and configuring four instances takes minutes; a stuck script ends at the agent's own limit first.
const RUNNER_JOB_MS = 20 * 60_000;

/** Whose turn a session serves: a minion's (its ticket and scheme), a contraption turn's (#306), or Citadel's own check of a machine (#437). */
export type SessionHolder = { ticketId: number; projectId: number } | { contraptionTurn: number } | { check: number };

interface Session {
  machineId: number;
  /** 't<ticket id>' or 'c<contraption turn id>': only that turn's proxy may send on it. */
  holder: string;
  /** The minion, for fetch_file; null for a contraption turn. */
  ticketId: number | null;
  /** The minion's scheme, so taking a scheme off a machine's list ends its sessions; null for a contraption turn. */
  projectId: number | null;
  server: MachineServer;
  /** Which minion, for the agent's log and its workspace lock ("#90 in Citadel"). */
  who: string;
  res: ServerResponse;
  /** Its GPU_TASK calls waiting on the agent's answer, by JSON-RPC id, to learn the job's id. */
  gpuAsks?: Set<unknown>;
  /** A minion's run_task, job and stop_job calls waiting on the agent's answer, by JSON-RPC id: a job waiting for room or the screen gets a box watch (#1425). A run_task's with its workspace (src/box-jobs.ts). */
  jobAsks?: Map<unknown, string | null>;
  /** The pooled Windows tools' session on a screen machine: a screen job in the books (Plot 13 S0). */
  screen?: true;
  /** Its screen job is in the books: from its first call, through the scheduler (Plot 13 S3); from its opening in a test with no scheduler. */
  booked?: true;
}

/**
 * A test-box job waiting for room or in line for the screen that Citadel follows for its minion (#1425), so the minion can end
 * its turn: Citadel calls job for it, which keeps its place in the line, and messages the minion's chat when it starts
 * and when it ends. Kept in a setting, so a restart carries on following it.
 */
export type BoxWatch = { machine: number; job: string; ticket: number; what: string; since: number; started?: true };
/** A watch while Citadel follows it: `cancel` ends the call it is waiting on, closing its session. */
type LiveWatch = BoxWatch & { done?: true; cancel?: () => void };
const BOX_WATCHES = 'box-watches';
/** A waiting job is asked after this often (its start is heard within about this long), a running one as long as the agent allows. */
const WATCH_QUEUED_WAIT_S = 10;
const WATCH_RUNNING_WAIT_S = 50;
/** No answer this long: the session is closed and another opened. */
const WATCH_ASK_MS = 90_000;
const WATCH_RETRY_MS = 15_000;
/** Past the line's worst case (CI's 40 minute take and 30 minute holds) and a 30 minute run: Citadel stops and says so, taking a job not started yet off the PC. */
const WATCH_MAX_MS = 12 * 60 * 60_000;
const { running: RUNNING_JOB, ended: ENDED_JOB, gone: NO_JOB } = JOB_WORDS;
const watchKey = (w: Pick<BoxWatch, 'machine' | 'job'>) => `${w.machine}:${w.job}`;

function cleanWatches(v: unknown): BoxWatch[] {
  return (Array.isArray(v) ? v : []).flatMap((w: { machine?: number; ticket?: number; job?: string; what?: unknown; since?: number; started?: unknown } | null) =>
    Number.isInteger(w?.machine) && Number.isInteger(w?.ticket) && typeof w?.job === 'string' && /^[0-9a-f]{1,32}$/.test(w.job) && Number.isFinite(w?.since)
      ? [{ machine: w!.machine!, job: w!.job, ticket: w!.ticket!, what: String(w!.what ?? 'a task').slice(0, 200), since: w!.since!, ...(w.started ? { started: true as const } : {}) }]
      : [],
  );
}

/** `p`, or a throw once `ms` pass without it. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`no answer in ${Math.round(ms / 1000)}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** A workspace an agent reports, as cleanWorkspaces keeps it. */
type AgentWorkspace = { name: string; path: string; read: string[]; git_sync: boolean; tasks: { name: string; run: string[]; about: string; args: boolean }[] };

/** The workspaces an agent reports, cut down to what the Machines page shows. */
function cleanWorkspaces(v: unknown): AgentWorkspace[] {
  const text = (x: unknown, max = 500) => (typeof x === 'string' ? x.slice(0, max) : '');
  const list = (x: unknown) => (Array.isArray(x) ? x.slice(0, 50) : []);
  return list(v).map((w: { name?: unknown; path?: unknown; read?: unknown; git_sync?: unknown; tasks?: unknown } | null) => ({
    name: text(w?.name, 40),
    path: text(w?.path),
    read: list(w?.read).map((r) => text(r)),
    git_sync: w?.git_sync !== false,
    tasks: list(w?.tasks).map((t: { name?: unknown; run?: unknown; about?: unknown; args?: unknown } | null) => ({ name: text(t?.name, 40), run: list(t?.run).map((a) => text(a)), about: text(t?.about), args: t?.args === true })),
  }));
}

/** The MCP servers an agent says it found, cut down to valid names, each once. */
function cleanFound(v: unknown): FoundServer[] {
  const seen = new Set<string>();
  return (Array.isArray(v) ? v.slice(0, 50) : []).flatMap((f: { name?: unknown; from?: unknown } | null) => {
    if (typeof f?.name !== 'string' || !SERVER_NAME.test(f.name) || seen.has(f.name)) return [];
    seen.add(f.name);
    return [{ name: f.name, from: f.from === 'file' ? 'file' : 'claude' } as FoundServer];
  });
}

/** The servers a turn gets from a connected machine: what is ticked and found (#439), or as an old agent says with its switch. */
function lentServers(store: Pick<Store, 'machineLend'>, m: Machine, agent: Agent): MachineServer[] {
  if (!agent.managed) return agent.servers.filter((s) => s === 'mcp' || m.workspace_tools);
  const lend = storedLend(store, m);
  if (!lend) return [];
  return [...(lend.server && agent.found.some((f) => f.name === lend.server) ? ['mcp' as const] : []), ...(agent.workspaces.some((w) => lend.workspaces.includes(w.name)) ? ['ws' as const] : [])];
}

/** What is ticked that a managed agent didn't find there: its MCP server, and workspaces by name. */
const tickedMissing = (lend: Lend | null, agent: Agent): string[] => (lend ? [...(lend.server && !agent.found.some((f) => f.name === lend.server) ? [lend.server] : []), ...lend.workspaces.filter((w) => !agent.workspaces.some((a) => a.name === w))] : []);

/** The MCP server a turn gets by name, as its tools are remembered (src/pool-machine.ts): null without one, or when the agent alone knows. */
const lentName = (store: Pick<Store, 'machineLend'>, m: Machine, agent: Agent, servers: MachineServer[]) => (agent.managed && servers.includes('mcp') ? (storedLend(store, m)?.server ?? null) : null);

const holderKey = (h: SessionHolder) => ('ticketId' in h ? `t${h.ticketId}` : 'contraptionTurn' in h ? `c${h.contraptionTurn}` : `k${h.check}`);

/**
 * A CI runner agent's connection (public/runner-agent.mjs, #328): it serves no MCP server, only runner jobs. Which runners
 * it adds (#510): Windows services, or Linux ones (in WSL or on plain Linux); an agent that doesn't say is a Windows one.
 */
export type RunnerAgent = {
  res: ServerResponse;
  host: string;
  os: 'windows' | 'linux';
  since: number;
  /** It updates itself (#2310): it said update=1 as it connected. One from before shows its row's update line. */
  selfUpdate: boolean;
  /** The files version last sent to it, so a reload that changed nothing sends nothing. */
  sent?: string;
  /** Where its update stands, as it last said. */
  update?: RunnerUpdate;
};

/** One copy of a machine's agent, as two on one token are told apart (#2416): its PC, its install's id and file, and whether Windows started it at boot. */
export type AgentCopy = { host: string; instance: string; path: string; boot: boolean };
/** A copy as the owner's pick names it: its PC and its install. */
export type CopyId = { host: string; instance: string };
/** Which copy its owner kept, and the ones they turned away, which stay off until picked (#2416). */
export type KeptCopy = { keep: CopyId; off: CopyId[] };
/** How long a copy kept off still shows on the card after its last try: it tries every minute or so. */
const CONTENDER_SHOWN_MS = 5 * 60_000;
const keptKey = (machineId: number) => `machine-kept:${machineId}`;
/** A removed machine's pick goes with it: ids are reused, and a new PC must not start with an old one's copies turned away. */
export const forgetKept = (store: Pick<Store, 'deleteSetting'>, machineId: number) => store.deleteSetting(keptKey(machineId));

/** Whether two copies are one (#2416): the same PC, and the same install where both say (an agent from before says none). */
export function sameCopy(a: CopyId, b: CopyId): boolean {
  return a.host.toLowerCase() === b.host.toLowerCase() && (!a.instance || !b.instance || a.instance === b.instance);
}
const copyOf = (a: Agent): AgentCopy => ({ host: a.host, instance: a.instance ?? '', path: a.path ?? '', boot: !!a.boot });

export class MachineRelay {
  /** Each machine's agent (public/machine-agent.mjs). */
  private agents = new Map<number, Agent>();
  /** When each machine's stray agent was last logged as kept off (#2372): once an hour, not at every retry. */
  private strayLogged = new Map<number, number>();
  /** Each machine's copy kept off its row (#2416), as it last tried: the card shows it beside the one connected. */
  private contenders = new Map<number, AgentCopy & { seen: number }>();
  /**
   * Each machine's CI runner agents, beside its agent on the same row and token (Build 7 M2b: one row per PC), by
   * `<machine id>:<os>`: a Windows one and a Linux one in WSL can both be on one PC.
   */
  private runnerAgents = new Map<string, RunnerAgent>();
  private sessions = new Map<string, Session>();
  /** Runner jobs sent to an agent and waiting on its answer, by job id. */
  private jobs = new Map<string, { machineId: number; key: string; done: (r: RunnerJobResult) => void }>();
  /**
   * GPU_TASK jobs a machine said were still running, by machine: the GPU jobs switch stops them.
   * shortcut: a job switched off inside its run_task call's first wait (50 s at most) is stopped when that answer comes, not at once.
   */
  private gpuJobs = new Map<number, Set<string>>();
  /** Test-box jobs, not started when first heard of, that Citadel follows for their minions (#1425), by machine and job. */
  private watches = new Map<string, LiveWatch>();
  /** The jobs minions started, so reading one's result books no screen (#2856). */
  private boxJobs: BoxJobs;
  /** How a box watch reaches its minion's chat; null (a preview, a test that doesn't ask) follows no jobs. */
  private news: BoxNews | null = null;
  /** Checks running now, by machine: one at a time each (#437). */
  private checks = new Map<number, Promise<CheckResult[]>>();
  /** Machines asked about by checkIfDue while a check ran (a folder ticked, a report): looked at again when it ends. */
  private lookAgain = new Set<number>();
  private cut = new Set<string>(); // `machine:server` Citadel ended the sessions of since a check of its own last opened one (#2950)
  private store: Store;
  private onChange: () => void;
  private startedAt = Date.now();
  private shown = '';
  /** The jobs queue's hooks (#857), set once by the server: an agent's report of the jobs it knows, and an agent gone. */
  jobHooks: { info(machine: Machine, known: { id: number; state: string }[] | null, since: number, builds?: { id: number; state: string }[] | null): void; offline(machineId: number): void } | null = null;

  constructor(store: Store, onChange: () => void) {
    this.store = store;
    this.boxJobs = new BoxJobs(store);
    this.onChange = onChange;
    // No session outlives the server that held its stream: one the books still have open was cut by a restart.
    store.booksSweep('screen', [], Date.now());
    // A status also changes with time alone (offline 5 minutes is Down): say so when one does.
    every('machine statuses', 60_000, () => this.statuses());
  }

  /** Every machine's status, telling the stream when one changed since last asked. */
  private statuses() {
    const now = JSON.stringify(this.list().map((m) => [m.id, m.status, m.reason, m.gets]));
    if (this.shown && now !== this.shown) this.onChange();
    this.shown = now;
  }

  /** Seals tokens for their owner's Show (#1355); server.ts derives it from SESSION_SECRET. */
  tokenKey: Buffer | null = null;

  /** A new token for a machine: its hash checks the agent, and a sealed copy lets its owner show it again (#1355). */
  issueToken(machineId: number): string {
    if (!this.tokenKey) throw new Error('MachineRelay.tokenKey is not set');
    const token = newToken(machineId);
    this.store.updateMachine(machineId, { token_hash: hashToken(token), token_sealed: seal(this.tokenKey, `machine:${machineId}`, token) });
    return token;
  }

  /** The machine's token, or null: linked before #1355, or sealed under another SESSION_SECRET. */
  shownToken(machine: Pick<Machine, 'id' | 'token_sealed'>): string | null {
    return this.tokenKey && machine.token_sealed ? unseal(this.tokenKey, `machine:${machine.id}`, machine.token_sealed) : null;
  }

  /** The machine whose token the request carries, or null. */
  authenticate(req: IncomingMessage): Machine | null {
    const m = (req.headers.authorization ?? '').match(/^Bearer (ccm_(\d+)_[\w-]{43})$/);
    if (!m) return null;
    const machine = this.store.getMachine(Number(m[2]));
    if (!machine) return null;
    const expected = Buffer.from(machine.token_hash, 'hex');
    const given = Buffer.from(hashToken(m[1]), 'hex');
    return expected.length === given.length && timingSafeEqual(expected, given) ? machine : null;
  }

  /** A machine as the page shows it, with its VMs inside (Build 10 H4: "a capability of a machine"), each as its own view: what it lends, its workspaces and screen. */
  view(machine: Machine) {
    return { ...this.viewOf(machine), vms: this.store.machineVms(machine.id).map((vm) => this.viewOf(vm)), test_box: boxView(this.store, machine) };
  }

  private viewOf(machine: Machine) {
    const agent = this.agents.get(machine.id);
    const check = storedCheck(machine);
    const runnersHere = this.runnersOn(machine.id);
    const oldRunners = runnersHere.filter((r) => !r.selfUpdate);
    // Only its CI runner agents are connected, and its machine agent was never installed: it reads as CI alone. One that
    // reported before is offline as any PC is, whatever its SYSTEM runner agents do while its person is signed out.
    const runnersOnly = !agent && runnersHere.length > 0 && !storedReport(machine);
    // Its list of schemes (#438), and which of those schemes' turns get it: the ones its owner is in (and only the
    // turns they ask for, unless they lent its tools to everyone there).
    const projects = this.store.machineProjects(machine.id);
    const owner = [machine.owner_id ?? -1];
    const gets = this.store
      .listProjects()
      .filter((p) => lendsRole(this.store, machine, 'tools', p, owner))
      .map((p) => p.id);
    const offers = this.online().find((m) => m.id === machine.id)?.servers ?? [];
    const worker = this.workers?.view(machine) ?? null;
    const st = machineStatus({
      workerHere: worker?.on && worker.here,
      now: Date.now(),
      startedAt: this.startedAt,
      online: !!agent || runnersOnly,
      runners: runnersOnly,
      runnersBeside: !!agent && runnersHere.length > 0,
      ciDown: !!agent && !runnersHere.length && this.store.machineRoles(machine.id).some((r) => r.role === 'ci' && r.on && r.setup?.runner_agent),
      missing: agent?.managed ? tickedMissing(storedLend(this.store, machine), agent) : [],
      alwaysOn: !!machine.always_on,
      createdAt: machine.created_at,
      lastSeenAt: worker?.seen ? Math.max(worker.seen, machine.last_seen_at ?? 0) : machine.last_seen_at,
      offers,
      wsOff: !machine.workspace_tools && !!agent?.servers.includes('ws'),
      check,
      managed: !!agent?.managed,
      finds: !!(agent?.found.length || agent?.workspaces.length),
      lent: projects.length,
    });
    return {
      ...st,
      // Its owner's manners and what holds new work now (friends' PCs F4, src/owner-busy.ts).
      manners: { ...mannersOf(this.store, machine.id), held: this.held?.(machine.id) ?? null, self_check: this.selfCheck?.(machine.id) ?? null },
      always_on: !!machine.always_on,
      checked: check,
      checking: this.checks.has(machine.id),
      /** The schemes whose minions get it (a person's own: its owner's turns there). */
      gets,
      id: machine.id,
      name: machine.name,
      created_by: machine.created_by,
      owner_id: machine.owner_id,
      /** Whether its owner can show its token (#1355): false for one linked before, until a relink. */
      token_showable: !!this.shownToken(machine),
      notes: machine.notes,
      created_at: machine.created_at,
      last_seen_at: machine.last_seen_at,
      online: !!agent || runnersOnly,
      host: agent?.host ?? runnersHere[0]?.host ?? null,
      command: agent?.command ?? null,
      connected_at: agent?.since ?? runnersHere[0]?.since ?? null,
      sessions: agent?.sessions.size ?? 0,
      workspace_tools: !!machine.workspace_tools,
      mcp_kind: machine.mcp_kind,
      mcp_command: machine.mcp_command,
      /** The schemes it is lent to: its list. */
      projects,
      servers: agent?.servers ?? [],
      /** Whether its agent takes ticks (#439); null while offline, when nobody knows which agent will connect. */
      managed: agent ? agent.managed : null,
      /** The MCP servers its agent found there, and what is ticked; lend is null until a managed agent first reports. */
      found: agent?.found ?? [],
      lend: storedLend(this.store, machine),
      /** Only its CI runner agents are connected now, no machine agent (Build 10 H6: no row is a "runner host" any more). */
      runners: runnersOnly,
      /** Its CI runner agents connected now, beside its agent (Build 7 M2b). */
      runner_agents: runnersHere.map(({ os, host, since, selfUpdate, update }) => ({ os, host, since, self_update: selfUpdate, update: update ?? null, latest: this.runnerFiles(os)?.version ?? null, ...(os === 'windows' ? this.toolInstalls.row(machine.id) : {}) })),
      /**
       * Its CI runner agents that need their install run once more: from before they updated themselves (#2310). The row
       * offers their update line.
       */
      runner_update: oldRunners.length ? { os: oldRunners.map((r) => r.os), url: this.agentUrl } : null,
      workspaces: agent?.workspaces ?? [],
      problems: agent?.problems ?? [],
      /** What marked minions may start there (T8), from its owner's config file on that PC; null while offline. */
      programs: agent ? (agent.programs ?? []) : null,
      config_file: agent?.configFile ?? null,
      folders_here: foldersHere(agent),
      tasks_here: tasksHere(agent),
      screenshots: agent?.screenshots,
      folder_clone: this.folderEdits.clones.get(machine.id) ?? null,
      /** What its owner's machine-agent.json lets jobs use (#857), or null: no jobs there. */
      jobs: storedOffer(machine),
      job_settings: storedSettings(machine),
      /** A test box's screen (#1422): who has it and who waits; null for other machines and while offline. */
      screen: agent?.screen ?? null,
      /** Its minion-turn worker as its row shows it (Build 7 T5). */
      worker,
      /** Being removed while it drains (#2044): what its owner runs once its row goes. The list is MachineCopies' own. */
      removing: this.store.getSetting<number[]>('machines-removing')?.includes(machine.id) ? UNINSTALL : null,
      /** What its agent last said the PC can do (Build 7 M2), kept while it is offline; null before an agent that reports. */
      report: storedReport(machine),
      /** Its owner's order among their computers for work (Build 7 M6): 1 first; null, no order. */
      priority: machine.priority ?? null,
      /** Its agent now has said so since it connected: what turns Connect a computer's panel to Connected. */
      reported: !!agent?.report,
      /** An agent from before reports nothing (Build 7 M2), or an older version (Build 10 FX3): its row offers Update, with the command. */
      update: !!agent && !agent.selfUpdate && agent.report !== undefined && agentIsOld(agent.report),
      /** Where a self-updating agent's update stands (#2337), as it last said; null for one from before or offline. */
      agent_update: agent?.update ?? null,
      agent_self_update: !!agent?.selfUpdate,
      /** Nobody is signed in, so desktop jobs wait for its owner: its agent is the copy Windows started at boot (#2416), or its desktop CI starts are refused for it (#2594). */
      signed_out: !!agent?.boot || this.desktopOut(machine.id),
      /** A second copy on its token, kept off (#2416): the card shows both, with Keep this one on each. Null: none. */
      copies: this.copies(machine.id, agent),
      /** Its roles for the row's cards (Build 7 M3): each switched on or off, with its schemes and caps (the Tools ticks are lend's). */
      roles: this.store.machineRoles(machine.id).map(({ caps: { ticks: _, ...caps }, ...r }) => ({ ...r, name: ROLE_NAMES[r.role], caps })),
      /** The schemes its Windows screen role is lent to with no folder of theirs here yet (#2599, src/folder-asks.ts): the role's card names them. Null while offline. */
      no_folder: noFolder(this.store.machineRoles(machine.id), agent ? agent.workspaces : null, storedLend(this.store, machine)?.workspaces ?? [], (id) => this.store.getProject(id), this.store.listProjects()),
      /** The roles Pause all switched off, to come back on one click; null when it isn't paused. */
      paused: pausedRoles(this.store, machine.id),
      paused_until: pausedUntil(this.store, machine.id), // when that ends by itself (#3035)
      /** Each role its PC can't do, with why (One kind of machine H2): the page greys it and PATCH roles won't switch it on. */
      cannot: rolesCannot(storedReport(machine), this.gpuFound(machine)),
      ...this.demand(machine),
      /** The computer it is a VM on (Build 10 H4), or null: a VM shows only inside its host's view. */
      vm_of: machine.vm_of ?? null,
    };
  }

  /**
   * Which roles have work waiting on this PC (`asked`) and which of those a switched-on role can't do yet (`blocks`): the
   * card's red, and what the strip reads to keep a failure that blocks nothing off the top (#2341, #2344). Only GPU jobs
   * and builds have a source, machine_jobs; the other roles are never asked for, so they never block.
   */
  demand(machine: Machine): { asked: Role[]; blocks: Role[] } {
    const queued = this.store.machineJobs({ machine: machine.id, states: ['queued'] }, 200);
    const asked = [...new Set(queued.map((j): Role => (j.go === 'builds' ? 'builds' : 'gpu')))];
    const roles = this.store.machineRoles(machine.id);
    const blocks = asked.filter((role) => {
      const r = roles.find((x) => x.role === role);
      if (!r?.on) return false;
      return role === 'gpu' ? !this.gpuFound(machine) || setupFailed(r, 0, () => new Map()) : (r.setup?.run as { ok?: boolean } | undefined)?.ok !== true;
    });
    return { asked, blocks };
  }

  /** Proof of a GPU beside the agent's report, as the card takes it (public/machine-role-cards.js hasGpu): its jobs block lends one, or a workspace has a run-gpu task. */
  gpuFound(machine: Machine): boolean {
    return !!storedOffer(machine)?.gpu || !!this.agents.get(machine.id)?.workspaces.some((w) => w.tasks.some((t) => t.name === 'run-gpu'));
  }

  /** Send a job message (#857) to a machine's agent, if one with a jobs block is connected. */
  sendJob(machineId: number, msg: AgentJobMessage): boolean {
    const agent = this.agents.get(machineId);
    const machine = this.store.getMachine(machineId);
    if (!agent || !machine) return false;
    // With no jobs block (a typo broke it) it hears only of a job it said it holds (2MA10), never of a new one. A build
    // job (H2) needs no block: the Builds role is its go, and the agent's BuildRunner takes it.
    const build = this.store.getMachineJob(msg.id)?.go === 'builds';
    if (!build && !storedOffer(machine) && (msg.type === 'job.start' || !agent.jobs?.has(msg.id))) return false;
    agent.res.write(`data: ${JSON.stringify({ job: msg })}\n\n`);
    return true;
  }

  /** Every computer as people see it: a VM is inside its host's view (vms), never a machine of its own (Build 10 H4). */
  list() {
    const own = this.store.listMachines().filter((m) => !isVm(m));
    // In one read scope: a view asks for its machine's roles about six times.
    return readScope(this.store.db, () => own.map((m) => this.view(m)));
  }

  /** Machines connected right now, with the servers a starting turn in any scheme should get. */
  online(): OnlineMachine[] {
    return this.store.listMachines().flatMap((m) => {
      const agent = this.agents.get(m.id);
      const servers = agent ? lentServers(this.store, m, agent) : [];
      return servers.length ? [{ ...m, servers, lent: lentName(this.store, m, agent!, servers) }] : [];
    });
  }

  /** Connected machines with no folder lent (so no workspace tools, and maybe not online()) whose agent adds one when asked: the pooled Windows tools still offer them, for the card that clones one (#2599). */
  addsFolders(): OnlineMachine[] {
    return this.store.listMachines().flatMap((m) => {
      const agent = this.agents.get(m.id);
      const servers = agent ? lentServers(this.store, m, agent) : [];
      return agent && tasksHere(agent) && !servers.includes('ws') ? [{ ...m, servers, lent: lentName(this.store, m, agent, servers) }] : [];
    });
  }

  /** Workers' own programs and self-tests (src/worker-join.ts); absent in a test that builds none. */
  workers: WorkerJoin | null = null;
  /** Which of its owner's manners hold new work there now (src/owner-busy.ts OwnerBusy.held); absent in a test that builds none. */
  held: ((machineId: number) => string | null) | null = null;
  /** The profile model's self-check of a PC (#2543, src/pool-watch.ts PoolWatch.check): CI's minutes there in the last day and those it put the PC over 90%; absent in a test that builds none. */
  selfCheck: ((machineId: number) => { ran: number; over: number; step: number; risk: number } | null) | null = null;
  /** Through the scheduler (Plot 13 S3): a minion's tools hold its screen from their first call (take: null) or are told why not; absent in a test, booked as it opens. */
  screens: { take(s: { machineId: number; key: string; projectId: number | null; ticketId: number | null }): string | null } | null = null;
  /** Roles' Set up and self-tests (Build 7 M4, src/role-setup.ts); absent in a test that builds none. */
  roleSetups: RoleSetups | null = null;
  /** What tells each machine's owner it needs them (friends' PCs F2, src/machine-notices.ts); absent in a test that builds none. */
  notices: MachineNotices | null = null;
  readonly runTicket = (machineId: number, job: string) => this.boxJobs.ticketOf(machineId, job, this.sessions.values()); // the minion whose Windows run a PC's agent asks room for (#3062)
  desktopOut: (machineId: number) => boolean = () => false; // its desktop CI starts refused for no console session (runner-pool.ts signedOut, #2594)
  /** When and why each machine's agent connected again since this server started (F2's restarts case, #3150): its first connect isn't one. */
  private links = new AgentLinks();

  /** Which Windows machine each minion's pooled tools use (Build 7 M5), so it stays on one while it can. */
  readonly windows = new WindowsPool((ticketId) => this.boxJobs.lastMachine(ticketId));

  /**
   * How busy a machine's screen is for this minion's pooled Windows tools (Build 7 M5): jobs holding or waiting in line
   * for it (#1422), from its last beat, and the other minions with its workspace tools open, so two minions starting
   * together spread over two free PCs.
   */
  screenBusy(machineId: number, ticketId: number): number {
    const s = this.agents.get(machineId)?.screen;
    const others = new Set([...this.sessions.values()].filter((x) => x.machineId === machineId && x.server === 'ws' && x.ticketId !== null && x.ticketId !== ticketId).map((x) => x.ticketId));
    return (s ? (s.holder ? 1 : 0) + s.line.length : 0) + others.size;
  }

  isOnline(machineId: number): boolean {
    return this.agents.has(machineId);
  }

  /** Its owner switched its Minion turns role on (Build 7 M1; Lend.worker before). */
  lendsWorker(machine: Machine): boolean {
    return this.store.machineRoles(machine.id).some((r) => r.role === 'turns' && r.on);
  }

  /** Starts of the owner's programs for marked minions (T8, run_on_host): sent to the agent, which checks its own list. */
  readonly hostStarts = new HostStarts((machineId, msg) => {
    const agent = this.agents.get(machineId);
    if (!agent) return false;
    // The worker's read-write folders go along: the agent refuses a start while one holds it, its list or the program.
    agent.res.write(`data: ${JSON.stringify({ host_start: { ...msg, writable: this.workers?.writable(machineId) ?? null } })}\n\n`);
    return true;
  });

  /** Folders its owner adds or takes out from the Machines page (#2373, src/machine-folders.ts): sent to its agent, which writes its own config. */
  readonly folderEdits = new FolderEdits(
    (machineId, msg) => this.sendSetup(machineId, { folder: msg }),
    () => this.onChange(),
  );

  /** Send a role's Set up or Test to a machine's own agent (Build 7 M4); false when it isn't connected. */
  sendSetup(machineId: number, msg: unknown): boolean {
    const agent = this.agents.get(machineId);
    if (!agent) return false; // a runner agent is in runnerAgents (M2b), never here
    agent.res.write(`data: ${JSON.stringify(msg)}\n\n`);
    return true;
  }

  /** Hurry a worker agent's next sync of its turns (src/machine-turn.ts); it syncs by itself anyway. */
  pokeWorker(machineId: number) {
    this.agents.get(machineId)?.res.write(`data: ${JSON.stringify({ worker: 'poke' })}\n\n`);
  }

  /** The owner's pick between two copies (#2416), or null before any. */
  keptCopy(machineId: number): KeptCopy | null {
    return this.store.getSetting<KeptCopy>(keptKey(machineId)) ?? null;
  }

  /**
   * Its owner keeps one of the two copies the card shows (#2416): the other is turned away and stays off until picked.
   * Keeping the one kept off tells the connected one to stand by, and the kept one takes the row at its next try, within
   * about a minute. False when neither copy is that one.
   */
  keepCopy(machine: Machine, keep: CopyId): boolean {
    const agent = this.agents.get(machine.id);
    const here = agent ? copyOf(agent) : null;
    const other = this.contenders.get(machine.id) ?? null;
    const both = [here, other].filter((c): c is AgentCopy => !!c);
    if (!both.some((c) => sameCopy(c, keep))) return false;
    const id = (c: CopyId): CopyId => ({ host: c.host, instance: c.instance });
    this.store.setSetting(keptKey(machine.id), { keep: id(keep), off: both.filter((c) => !sameCopy(c, keep)).map(id) } satisfies KeptCopy);
    if (agent && here && !sameCopy(here, keep)) {
      agent.res.write(`data: ${JSON.stringify({ replaced: true, standby: true, by: keep.host })}\n\n`);
      this.dropAgent(machine.id, agent, 'copy');
      this.contenders.set(machine.id, { ...here, seen: Date.now() });
    } else this.onChange();
    return true;
  }

  /** Two copies on its token (#2416) as its card shows them: the one connected, the one kept off, and whether its owner picked. */
  private copies(machineId: number, agent: Agent | undefined) {
    const other = this.contenders.get(machineId);
    if (!other || Date.now() - other.seen > CONTENDER_SHOWN_MS) return null;
    const pick = this.keptCopy(machineId);
    return { here: agent ? copyOf(agent) : null, other: { ...other }, picked: !!pick?.off.some((c) => sameCopy(c, other)), kept: pick?.keep ?? null };
  }

  /** Its agent's connects since `since`, its first since this server started not counted (F2). */
  reconnects = (machineId: number, since: number) => this.links.since(machineId, since).list.length;
  drops = (machineId: number, since: number) => this.links.since(machineId, since, this.runnersOn(machineId));
  /** A second copy on its token, kept off, that its owner hasn't picked between (#2416), for F2's notice; null: none. */
  strayCopy = (machineId: number) => ((c) => (c && !c.picked ? { host: c.other.host } : null))(this.copies(machineId, this.agents.get(machineId)));

  /** Its agent is the copy Windows started at boot, so nobody is signed in (#2416): desktop (screen) jobs wait. */
  signedOut(machineId: number): boolean {
    return !!this.agents.get(machineId)?.boot;
  }

  /** The server is going down for a restart (#2416): every agent hears so and dials the next one at once, with no backoff. */
  restarting() {
    const msg = `data: ${JSON.stringify({ restarting: true })}\n\n`;
    // end, not write: the stream flushes the notice and closes now, on either listener, rather than at the exit's cut.
    for (const a of this.agents.values()) a.res.end(msg);
    for (const r of this.runnerAgents.values()) r.res.end(msg);
  }

  /** A machine's agent connected: hold the stream open and send it its sessions' messages. */
  connectAgent(machine: Machine, res: ServerResponse, info: { host: string; command: string; runners?: boolean; managed?: boolean; os?: 'windows' | 'linux'; selfUpdate?: boolean; instance?: string; path?: string; boot?: boolean; started?: number; why?: string }) {
    if (info.runners) return this.connectRunner(machine, res, info.host, info.os ?? 'windows', info.selfUpdate === true);
    // Two copies on one token (#2416): the one connected keeps the row while it beats, and a copy from another PC (or
    // another install on this one) is kept off, told whose it is, and shown on the card beside it, where the owner keeps
    // one. Before, the newer won and the two swapped every 10 minutes. The same copy dialling again (a laptop that
    // dropped off unseen, the session copy taking over from the boot copy) still wins, as does any copy once the
    // connected one's beats stop. A copy the owner turned away stays off until they pick it.
    const me: AgentCopy = { host: info.host, instance: info.instance ?? '', path: info.path ?? '', boot: info.boot === true };
    const old = this.agents.get(machine.id);
    const live = !!old && Date.now() - (old.beat ?? old.since) < BEAT_LATE_MS;
    const pick = this.keptCopy(machine.id);
    const turnedAway = !!pick?.off.some((c) => sameCopy(c, me));
    // And one that can't update itself never takes a live self-updating agent's row (#2372), even from the same PC: a stray
    // old copy with this token would swap in every 10 minutes and show Update.
    const stray = !!old && live && !!old.selfUpdate && info.selfUpdate !== true;
    if (turnedAway || stray || (!!old && live && !sameCopy(copyOf(old), me))) {
      const by = old?.host ?? pick?.keep.host ?? '';
      const seen = this.contenders.get(machine.id);
      // A stray from another PC is still a second PC on this token: the card shows it (one on this PC is just an old copy).
      const shown = !stray || (!!old && !sameCopy(copyOf(old), me));
      if (shown) this.contenders.set(machine.id, { ...me, seen: Date.now() });
      if (Date.now() - (this.strayLogged.get(machine.id) ?? 0) > 3600_000) {
        this.strayLogged.set(machine.id, Date.now());
        const what = stray ? "that can't update itself" : turnedAway ? 'its owner turned away' : 'besides the one connected';
        console.log(`Machines: ${machine.name}: an agent on ${info.host || 'an unnamed PC'}${me.path ? ` (${me.path})` : ''} ${what} tried to take the row from the one on ${by || 'another PC'}; kept off.`);
      }
      res.writeHead(200, SSE_HEADERS);
      // replaced too: an agent from before reads only that, and waits 10 minutes before it tries again.
      res.write(`data: ${JSON.stringify({ replaced: true, ...(stray ? {} : { standby: true }), by })}\n\n`);
      res.end();
      if (shown && (!seen || !sameCopy(seen, me))) this.onChange();
      return;
    }
    if (old) {
      old.res.write(`data: ${JSON.stringify({ replaced: true, by: info.host })}\n\n`);
      this.dropAgent(machine.id, old, 'redialled');
    }
    const waiting = this.contenders.get(machine.id);
    if (waiting && sameCopy(waiting, me)) this.contenders.delete(machine.id);
    res.writeHead(200, SSE_HEADERS);
    res.write(`data: ${JSON.stringify({ hello: machine.name })}\n\n`);
    const mcp = machine.mcp_kind === null && mcpFromAgent(info.command);
    if (mcp) void untilSaved(() => this.store.updateMachine(machine.id, mcp));
    const agent: Agent = { res, host: info.host, command: info.command, since: Date.now(), sessions: new Set(), servers: info.managed ? [] : ['mcp'], managed: !!info.managed, found: [], workspaces: [], problems: [], timers: [], selfUpdate: info.selfUpdate === true, instance: me.instance, path: me.path, boot: me.boot };
    this.agents.set(machine.id, agent);
    const drop = this.links.connected(machine.id, info, agent.since);
    if (drop) console.log(`Machines: ${machine.name}'s agent is back after ${Math.round((drop.at - drop.ended) / 1000)} s: ${drop.why}.`);
    this.sendAgentFiles(agent);
    void untilSaved(() => this.store.updateMachine(machine.id, { last_seen_at: agent.since }));
    this.onChange();
    agent.timers.push(setTimeout(() => this.checkIfDue(machine.id), CHECK_UNASKED_MS).unref(), setInterval(() => this.checkIfDue(machine.id), CHECK_EVERY_MS).unref());
    const ping = setInterval(() => {
      if (agent.beat && Date.now() - agent.beat > BEAT_LOST_MS && this.agents.get(machine.id) === agent) return this.dropAgent(machine.id, agent, 'silent');
      res.write(': ping\n\n');
    }, PING_MS);
    res.on('close', () => {
      clearInterval(ping);
      for (const t of agent.timers) clearTimeout(t);
      if (this.agents.get(machine.id) === agent) this.dropAgent(machine.id, agent);
    });
  }

  /**
   * A CI runner agent connected (#328). It sits beside the machine's agent (Build 7 M2b: one row per PC, one token);
   * a newer runner agent for the same OS on that row wins, as for agents.
   */
  private connectRunner(machine: Machine, res: ServerResponse, host: string, os: 'windows' | 'linux', selfUpdate = false) {
    const key = `${machine.id}:${os}`;
    const old = this.runnerAgents.get(key);
    if (old) {
      old.res.write(`data: ${JSON.stringify({ replaced: true, by: host })}\n\n`);
      this.dropRunner(key, old);
    }
    res.writeHead(200, SSE_HEADERS);
    res.write(`data: ${JSON.stringify({ hello: machine.name })}\n\n`);
    const runner: RunnerAgent = { res, host, os, since: Date.now(), selfUpdate };
    this.runnerAgents.set(key, runner);
    this.sendRunnerFiles(runner);
    res.write(`data: ${JSON.stringify({ pool: this.poolFor(machine.id) })}\n\n`);
    const disk = this.diskFor(machine.id, os);
    if (disk) res.write(`data: ${JSON.stringify({ disk })}\n\n`);
    void untilSaved(() => this.store.updateMachine(machine.id, { last_seen_at: runner.since }));
    // Its CI role goes on the first time a runner agent connects, lent where the machine is; switched off after that, it stays off
    // (`runner_agent` marks that first time, and nothing else). As a role its owner switches on, it goes to every scheme they are
    // in (Josh's pick, "Every scheme you're in"); a row with no owner's to where the machine is.
    const ci = this.store.machineRoles(machine.id).find((r) => r.role === 'ci');
    const paused = pausedRoles(this.store, machine.id);
    if (ci && !ci.setup?.runner_agent && paused) {
      // Paused (M3's Pause all): it stays off, and Resume brings it on with the rest.
      setPaused(this.store, machine.id, [...paused, 'ci']);
      void untilSaved(() => this.store.setMachineRole(machine.id, 'ci', { setup: { ...ci.setup, runner_agent: true } }));
    } else if (ci && !ci.setup?.runner_agent) {
      const owner = this.store.getUser(machine.owner_id ?? -1);
      const everyScheme = owner
        ? this.store
            .listProjects()
            .filter((p) => this.store.canSee({ uid: owner.id, admin: !!owner.admin }, p.id))
            .map((p) => p.id)
        : legacyFromRoles(this.store.machineRoles(machine.id)).projects;
      void untilSaved(() => this.store.setMachineRole(machine.id, 'ci', { on: true, everyScheme, setup: { ...ci.setup, runner_agent: true } }));
    }
    this.onChange();
    const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
    res.on('close', () => {
      clearInterval(ping);
      if (this.runnerAgents.get(key) === runner) this.dropRunner(key, runner);
    });
  }

  private dropRunner(key: string, runner: RunnerAgent) {
    this.runnerAgents.delete(key);
    const machineId = Number(key.split(':')[0]);
    for (const [, j] of this.jobs) if (j.key === key) j.done({ ok: false, output: 'The runner agent went offline before it answered; what it did so far is on its PC (list shows it).' });
    runner.res.end();
    if (this.store.getMachine(machineId)) void untilSaved(() => this.store.updateMachine(machineId, { last_seen_at: Date.now() }));
    this.onChange();
  }

  /**
   * Whether each Windows CI runner agent, by machine id, found MSVC (Visual Studio Build Tools' C++ tools) there: set by its
   * load samples (#2390), so an install is seen without a reconnect; a Rust scheme's Windows builds stay off one that says false.
   */
  readonly runnerMsvc = new Map<number, boolean>();
  noteMsvc(machineId: number, msvc: boolean) {
    if (this.runnerMsvc.get(machineId) !== msvc) this.runnerMsvc.set(machineId, msvc), this.onChange();
  }
  /** Each Windows runner agent's CI tools install, Citadel's own ask or its owner's (#2529, #2576, src/tool-install.ts). */
  readonly toolInstalls = new ToolInstalls(this.runnerAgents, this.runnerMsvc, () => this.onChange());
  /** The address agents dial (MACHINES_URL), for an old CI runner agent's update line; null: the page's own. */
  agentUrl: string | null = null;

  /** This server's runner agent files by OS (#2310), as it serves them now: set by server.ts, which reads them with the front end. */
  runnerFiles: (os: 'windows' | 'linux') => RunnerManifest | null = () => null;

  private sendRunnerFiles(r: RunnerAgent) {
    const files = this.runnerFiles(r.os);
    if (!files || files.version === r.sent) return;
    r.sent = files.version;
    r.res.write(`data: ${JSON.stringify({ files })}\n\n`);
  }

  /** After a deploy reloaded the files: each runner agent gets the new list, and one that updates itself fetches what changed. */
  pushRunnerFiles() {
    for (const r of this.runnerAgents.values()) this.sendRunnerFiles(r);
  }

  /** This server's machine-agent.mjs (#2337), as it serves it now: set by server.ts, which reads it with the front end. */
  agentFiles: () => RunnerManifest | null = () => null;

  private sendAgentFiles(a: Agent) {
    const files = a.selfUpdate ? this.agentFiles() : null;
    if (!files || files.version === a.sent) return;
    a.sent = files.version;
    a.res.write(`data: ${JSON.stringify({ files })}\n\n`);
  }

  /** After a deploy reloaded the front end: each self-updating machine agent gets the new manifest. */
  pushAgentFiles() {
    for (const a of this.agents.values()) this.sendAgentFiles(a);
  }

  /** A machine agent's word on its update (#2337); false when its agent isn't connected. */
  agentUpdated(machineId: number, update: RunnerUpdate): boolean {
    const a = this.agents.get(machineId);
    if (!a) return false;
    const was = a.update;
    a.update = update;
    if (was?.state !== update.state || was.version !== update.version || was.why !== update.why) this.onChange();
    return true;
  }

  /** A runner agent's word on its update (#2310); false when no agent for that OS is connected on this machine. */
  runnerUpdated(machineId: number, os: 'windows' | 'linux', update: RunnerUpdate): boolean {
    const r = this.runnerAgents.get(`${machineId}:${os}`);
    if (!r) return false;
    const was = r.update;
    r.update = update;
    if (was?.state !== update.state || was.version !== update.version || was.why !== update.why) this.onChange();
    return true;
  }

  /** The hostname its machine agent reports, while it is connected. */
  agentHost(machineId: number): string | null {
    return this.agents.get(machineId)?.host ?? null;
  }

  /** A machine's CI runner agents connected now. */
  runnersOn(machineId: number): RunnerAgent[] {
    return [...this.runnerAgents].filter(([k]) => k.startsWith(`${machineId}:`)).map(([, r]) => r);
  }

  private dropAgent(machineId: number, agent: Agent, seen: EndSeen = 'closed') {
    this.agents.delete(machineId);
    this.links.ended(machineId, seen, [...agent.sessions].filter((id) => !this.sessions.get(id)?.holder.startsWith('k')).length, agent.update?.state === 'updating');
    this.hostStarts.dropped(machineId);
    this.folderEdits.dropped(machineId);
    // Their MCP servers are gone with the agent; ending the proxies' streams tells claude so.
    for (const id of agent.sessions) this.endSession(id, false);
    agent.res.end();
    if (this.store.getMachine(machineId)) void untilSaved(() => this.store.updateMachine(machineId, { last_seen_at: Date.now() }));
    this.onChange();
    this.jobHooks?.offline(machineId);
  }

  /** The agent says it is awake, and a test box's agent who has its screen. False if it isn't connected. */
  beat(machine: Machine, screen?: unknown): boolean {
    const agent = this.agents.get(machine.id);
    if (!agent) return false;
    agent.beat = Date.now();
    const next = screen === undefined ? null : cleanScreen(screen);
    const key = (st: ScreenState | null | undefined) => JSON.stringify(st ?? null);
    const was = key(agent.screen);
    agent.screen = next;
    if (key(next) !== was) this.onChange();
    return true;
  }

  /** Disconnect a machine's agent (it was removed, or got a new token). */
  disconnect(machineId: number) {
    const agent = this.agents.get(machineId);
    if (agent) this.dropAgent(machineId, agent, 'removed');
    for (const r of this.runnersOn(machineId)) this.dropRunner(`${machineId}:${r.os}`, r);
  }

  /** The agent says what it offers: its servers, and the workspaces in its config. False if it isn't connected. */
  setInfo(machine: Machine, body: { v?: unknown; found?: unknown; servers?: unknown; workspaces?: unknown; problems?: unknown; jobs?: unknown; known_jobs?: unknown; known_builds?: unknown; programs?: unknown; config_file?: unknown; config_read?: unknown; screenshots?: unknown; report?: unknown }): boolean {
    const agent = this.agents.get(machine.id);
    // A runner agent posts no info: it offers no MCP server or workspaces.
    if (!agent) return false;
    agent.managed = body.v === 2;
    agent.found = agent.managed ? cleanFound(body.found) : [];
    agent.workspaces = cleanWorkspaces(body.workspaces);
    agent.programs = cleanPrograms(body.programs);
    agent.configFile = typeof body.config_file === 'string' ? body.config_file.slice(0, 500) : null;
    agent.screenshots = typeof body.screenshots === 'boolean' ? body.screenshots : undefined;
    // What the PC can do (Build 7 M2), kept for its row while it is offline; an agent from before says nothing, so its row offers Update.
    agent.report = cleanReport(body.report);
    const report = agent.report && JSON.stringify(agent.report);
    if (report && report !== machine.report) this.store.updateMachine(machine.id, { report });
    // The Hyper-V VMs it reports that are machines of its owner's become its VMs (Build 10 H4).
    if (agent.report?.hyperv?.vms && vmsFound(this.store, machine, agent.report.hyperv.vms)) this.onChange();
    agent.servers = agent.managed ? [...(agent.found.length ? ['mcp' as const] : []), ...(agent.workspaces.length ? ['ws' as const] : [])] : (['mcp', 'ws'] as const).filter((s) => Array.isArray(body.servers) && body.servers.includes(s));
    agent.problems = (Array.isArray(body.problems) ? body.problems : []).slice(0, 50).map((p) => String(p).slice(0, 500));
    // Its owner's jobs block (#857), or none, and the jobs it holds, which the queue reconciles. An agent lists them even
    // with no block (a typo in its config still leaves them running there); with no list at all nothing is taken as lost (MA1).
    const offer = cleanOffer(body.jobs);
    if ((offer ? JSON.stringify(offer) : null) !== machine.jobs) this.store.updateMachine(machine.id, { jobs: offer ? JSON.stringify(offer) : null });
    const known = cleanKnown(body.known_jobs);
    // Only the builds it holds (H2), when its GPU jobs folder can't be read yet: only build jobs are reconciled.
    const builds = known ? null : cleanKnown(body.known_builds);
    agent.jobs = (known ?? builds) && new Set((known ?? builds)!.map((k) => k.id));
    if (offer || machine.jobs || known || builds) this.jobHooks?.info(this.store.getMachine(machine.id)!, known, agent.since, builds);
    if (agent.managed) {
      // Its first report as a managed agent: the ticks start from what it lent before, so a reinstall changes nothing a minion gets.
      const prev = storedLend(this.store, machine);
      if (!prev || prev.before_ticks) {
        const was = machine.mcp_kind === 'claude' ? machine.mcp_command || DEFAULT_CLAUDE_MCP : null;
        const lend: Lend = {
          server: was && agent.found.some((f) => f.name === was) ? was : null,
          workspaces: machine.workspace_tools ? agent.workspaces.map((w) => w.name).filter((n) => WORKSPACE_NAME.test(n)) : [],
          ...(prev?.gpu_off ? { gpu_off: true as const } : {}),
          ...(prev?.worker ? { worker: true as const } : {}),
        };
        this.store.updateMachine(machine.id, { lend: JSON.stringify(lend) });
      } else {
        const workspaces = stillTicked(prev.workspaces, agent, body.config_read === true);
        if (workspaces.length < prev.workspaces.length) this.store.updateMachine(machine.id, { lend: JSON.stringify({ ...prev, workspaces }) });
      }
      this.sendLend(machine.id);
    }
    // A server it no longer offers is gone for the sessions using it.
    const offers = lentServers(this.store, this.store.getMachine(machine.id)!, agent);
    for (const server of ['mcp', 'ws'] as const) if (!offers.includes(server)) this.endServer(machine.id, server);
    this.onChange();
    this.checkIfDue(machine.id);
    return true;
  }

  /**
   * A role was switched or its schemes changed (routes/machines.ts PATCH roles, Build 7 M1): its agent hears what it
   * lends and the page hears the rest.
   */
  rolesChanged(machineId: number) {
    // A role switched off drains (spec section 4): running GPU jobs finish, fromSession refuses new ones.
    this.sendLend(machineId);
    this.onChange();
  }

  /** Tell a managed agent what is ticked; it serves nothing else. */
  private sendLend(machineId: number) {
    const agent = this.agents.get(machineId);
    const machine = this.store.getMachine(machineId);
    if (agent?.managed && machine) agent.res.write(`data: ${JSON.stringify({ lend: storedLend(this.store, machine) ?? { server: null, workspaces: [] } })}\n\n`);
  }

  /**
   * A person changed a machine's ticks (#439): keep them, tell its agent, end the sessions on what is no longer
   * lent, and check what is new. Another MCP server ticked is a new server to check. `worker` sets the Minion turns
   * switch, with the ticks (`to` null: as they are).
   */
  setLend(machineId: number, to: Lend | null, worker?: boolean) {
    const machine = this.store.getMachine(machineId);
    if (!machine) return;
    const was = storedLend(this.store, machine);
    // The Minion turns switch is its own: ticks saved by a page that doesn't send it leave it as it is.
    const { worker: sent, ...ticks } = to ?? was ?? { server: null, workspaces: [], before_ticks: true as const };
    const lend: Lend = { ...ticks, ...((worker ?? sent ?? was?.worker) ? { worker: true as const } : {}) };
    // An agent from before #439 lends what its command line says: only its GPU switch is saved here.
    const swapped = !lend.before_ticks && was?.server !== lend.server;
    const check = swapped && storedCheck(machine);
    this.store.updateMachine(machineId, { lend: JSON.stringify(lend), ...(check ? { last_check: JSON.stringify({ ...check, results: check.results.filter((r) => r.server !== 'mcp') }) } : {}) });
    this.sendLend(machineId);
    if (lend.gpu_off) for (const job of this.gpuJobs.get(machineId) ?? []) this.stopGpuJob(machineId, job);
    const offers = this.online().find((m) => m.id === machineId)?.servers ?? [];
    for (const server of ['mcp', 'ws'] as const) if ((server === 'mcp' && swapped) || !offers.includes(server)) this.endServer(machineId, server);
    this.checkIfDue(machineId);
  }

  /**
   * Check a connected machine when its last check is an hour old, or failed before this connection (its owner
   * may have fixed it and restarted the agent), and otherwise only what it offers that no check covers yet
   * (#437): on connect, hourly, and when what it offers changes. No server is started more often unasked.
   */
  checkIfDue(machineId: number) {
    const machine = this.store.getMachine(machineId);
    const agent = this.agents.get(machineId);
    if (!machine || !agent) return;
    if (this.checks.has(machineId)) return void this.lookAgain.add(machineId);
    const check = storedCheck(machine);
    const offers = this.online().find((m) => m.id === machineId)?.servers ?? [];
    const stale = !check || Date.now() - check.at >= CHECK_EVERY_MS - 60_000 || check.results.some((r) => !r.ok && (r.at ?? check.at) < agent.since);
    const missing = offers.filter((s) => !check?.results.some((r) => r.server === s));
    if (stale || missing.length) this.check(machineId, CHECK_MS, stale ? undefined : missing).catch(() => {});
  }

  /** Machines whose CI runner agent for `os` (#510) is connected now (#328). */
  runnerMachines(os: 'windows' | 'linux' = 'windows'): Machine[] {
    return this.store.listMachines().filter((m) => this.runnerAgents.has(`${m.id}:${os}`));
  }

  /** The hostname a connected runner agent for `os` reported (its runners' names start with it), or undefined when it isn't connected. */
  runnerHost(machineId: number, os: 'windows' | 'linux' = 'windows'): string | undefined {
    return this.runnerAgents.get(`${machineId}:${os}`)?.host;
  }

  /** The hostnames of every runner agent connected now (the CI desktop's PCs, src/ci-load.ts). */
  runnerHosts(): string[] {
    return [...this.runnerAgents.values()].map((r) => r.host);
  }

  /**
   * The runners on a ship run's job now (#1268) on one PC (by hostname, #1934), for shipsThere: minion workers there
   * make room for a ship's tests. No longer sent to the runner agents: the ship squeeze retired with the runner pool (#2426).
   */
  private shipsFor: (host: string) => Ship[] = () => [];
  setShips(shipsFor: (host: string) => Ship[]) {
    this.shipsFor = shipsFor;
  }

  /**
   * Whether a scheme on the runner pool uses this machine (Build 11 P2 fix): its runner agent fetches and updates the runner copy
   * only then. Sent as it connects and at each `sendPool` look; a Citadel that never calls it says no.
   */
  private poolFor: (machineId: number) => boolean = () => false;
  sendPool(poolFor: (machineId: number) => boolean) {
    this.poolFor = poolFor;
    for (const [key, r] of this.runnerAgents) r.res.write(`data: ${JSON.stringify({ pool: poolFor(Number(key.split(':')[0])) })}\n\n`);
  }
  /**
   * Each runner agent's disk budget (friends' PCs F3, src/runner-pool.ts diskBudget): the cap its pool folder and the rest of
   * Citadel's files there are held to. Sent as it connects and at each `sendDisk`; null (CI off) sends nothing, and an agent
   * with no budget yet deletes nothing.
   */
  private diskFor: (machineId: number, os: 'windows' | 'linux') => object | null = () => null;
  sendDisk(diskFor: (machineId: number, os: 'windows' | 'linux') => object | null) {
    this.diskFor = diskFor;
    for (const [key, r] of this.runnerAgents) {
      const disk = diskFor(Number(key.split(':')[0]), r.os);
      if (disk) r.res.write(`data: ${JSON.stringify({ disk })}\n\n`);
    }
  }

  /** A ship's tests run on the computer a machine's agent is on: the agent's host is that PC's name, with a part of its own after it for a WSL distro. */
  shipsThere(machineId: number): boolean {
    for (let host = this.agents.get(machineId)?.host ?? ''; host; host = host.slice(0, Math.max(0, host.lastIndexOf('-')))) if (this.shipsFor(host).length) return true;
    return false;
  }

  /** shipsThere, or on the PC its minion-turn worker reports from (Build 7 T5): a worker may run with no agent there. */
  shipsAtWorker(machineId: number): boolean {
    for (let host = this.workers?.host(machineId) ?? ''; host; host = host.slice(0, Math.max(0, host.lastIndexOf('-')))) if (this.shipsFor(host).length) return true;
    return this.shipsThere(machineId);
  }

  /** Send a runner agent one job and wait for its answer; a refusal, an offline agent or no answer in time comes back as ok: false. */
  runnerJob(machineId: number, job: RunnerJob, os: 'windows' | 'linux' = 'windows', timeoutMs = RUNNER_JOB_MS): Promise<RunnerJobResult> {
    const key = `${machineId}:${os}`;
    const agent = this.runnerAgents.get(key);
    if (!agent) return Promise.resolve({ ok: false, output: 'No runner agent is connected for that machine.' });
    const id = randomBytes(12).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => done({ ok: false, output: `The runner agent didn't answer in ${Math.round(timeoutMs / 60_000)} minutes; list shows what it did.` }), timeoutMs);
      const done = (r: RunnerJobResult) => {
        if (!this.jobs.delete(id)) return;
        clearTimeout(timer);
        resolve(r);
      };
      this.jobs.set(id, { machineId, key, done });
      agent.res.write(`data: ${JSON.stringify({ runners: { id, ...job } })}\n\n`);
    });
  }

  /** A runner agent's answer to a job. False if no such job is waiting on that machine. */
  runnerResult(machine: Machine, body: { id?: unknown; ok?: unknown; output?: unknown }): boolean {
    const job = typeof body.id === 'string' ? this.jobs.get(body.id) : undefined;
    if (!job || job.machineId !== machine.id) return false;
    job.done({ ok: body.ok === true, output: typeof body.output === 'string' ? body.output.slice(-20_000) : '' });
    return true;
  }

  /** A machine's last check (#307), kept in the database (#437), or null. */
  lastCheck(machineId: number): StoredCheck | null {
    const machine = this.store.getMachine(machineId);
    return machine ? storedCheck(machine) : null;
  }

  /**
   * Test a machine the way a turn uses it (#307): on each server a turn would get, open a session as a
   * turn's proxy does, send MCP initialize and tools/list, and close it. The agent starts a copy of its
   * server for the session, as for any turn, and no tool is called, so nothing on the machine changes.
   * One at a time per machine: asking while one runs gets that one's results (#437).
   */
  check(machineId: number, timeoutMs = CHECK_MS, only?: MachineServer[]): Promise<CheckResult[]> {
    const running = this.checks.get(machineId);
    if (running) return running;
    const run = this.runCheck(machineId, timeoutMs, only).finally(() => {
      this.checks.delete(machineId);
      if (this.lookAgain.delete(machineId)) this.checkIfDue(machineId);
      this.onChange();
    });
    this.checks.set(machineId, run);
    this.onChange();
    return run;
  }

  /** `only`: check just these servers, keeping the last check's results for the others and its time. */
  private async runCheck(machineId: number, timeoutMs: number, only?: MachineServer[]): Promise<CheckResult[]> {
    const servers = (this.online().find((m) => m.id === machineId)?.servers ?? []).filter((s) => !only || only.includes(s));
    const agent = this.agents.get(machineId);
    let results: CheckResult[] = [];
    for (const server of servers) results.push(await this.checkServer(machineId, { check: machineId }, server, "Citadel's check", timeoutMs));
    // Unticked or swapped meanwhile (#439, #2950): what it says isn't of what is ticked now, which is checked next (lookAgain).
    results = results.filter((r) => !this.cut.has(`${machineId}:${r.server}`));
    // A reconnect mid-check is a new agent, and an offline one wasn't tested: keep the last real check.
    if (agent && this.agents.get(machineId) === agent && results.length) {
      const last = only && this.lastCheck(machineId);
      const kept = last ? last.results.filter((r) => !servers.includes(r.server)) : [];
      this.store.updateMachine(machineId, { last_check: JSON.stringify({ at: last ? last.at : Date.now(), results: [...kept, ...results.map((r) => ({ ...r, at: Date.now() }))] }) });
    }
    return results;
  }

  private checkServer(machineId: number, holder: SessionHolder, server: MachineServer, who: string, timeoutMs: number): Promise<CheckResult> {
    return this.converse(machineId, holder, server, who, timeoutMs, async (ask) => {
      const list = await ask(2, 'tools/list', {});
      if (list?.error) throw new Error(`tools/list failed: ${list.error.message ?? JSON.stringify(list.error)}`);
      if (!Array.isArray(list?.result?.tools)) throw new Error(`tools/list sent no tools: ${JSON.stringify(list).slice(0, 300)}`);
      return list.result.tools.map((t) => String(t?.name));
    });
  }

  /** Stop a GPU_TASK job (the GPU jobs switch went off) over a session of its own: the turn that ran it may be gone. */
  private stopGpuJob(machineId: number, job: string) {
    this.gpuJobs.get(machineId)?.delete(job);
    this.stopJob(machineId, job, GPU_OFF_WHO);
  }

  /** Stop a job on a machine, or take it out of the screen's line, over a session of its own. */
  private stopJob(machineId: number, job: string, who: string) {
    this.converse(machineId, { check: machineId }, 'ws', who, CHECK_MS, async (ask) => {
      const r = await ask(2, 'tools/call', { name: 'stop_job', arguments: { id: job } });
      if (r?.error) throw new Error(r.error.message ?? JSON.stringify(r.error));
      return [];
    }).then((r) => r.ok || console.error(`[machines] couldn't stop job ${job} on machine ${machineId} for ${who}: ${r.error}`));
  }

  /** A message to a minion's chat that wakes it, as a test-box job's news does (#2599's folder asks use it too). */
  tellMinion(ticketId: number, text: string) {
    this.news?.tell(ticketId, text);
  }

  /** Start following test-box jobs for minions (#1425), with how a message reaches a minion's chat; carries on with the ones a restart left. */
  watchBoxes(news: BoxNews) {
    this.news = news;
    for (const w of cleanWatches(this.store.getSetting(BOX_WATCHES))) this.watch(w);
  }

  /** The jobs Citadel follows now. */
  boxWatches(): BoxWatch[] {
    return [...this.watches.values()].map(({ done: _, cancel: __, ...w }) => w);
  }

  /** A person stopped this minion's turn: Citadel stops following its jobs, and one still waiting to start is stopped. */
  minionStopped(ticketId: number): number {
    const mine = [...this.watches.values()].filter((w) => w.ticket === ticketId);
    for (const w of mine) this.unwatch(w, 'stopped');
    return mine.length;
  }

  /** Follow a job for a minion; false if another minion's watch has it. */
  private watch(w: BoxWatch): boolean {
    const had = this.watches.get(watchKey(w));
    if (had) return had.ticket === w.ticket;
    const mine = { ...w };
    this.watches.set(watchKey(w), mine);
    this.saveWatches();
    void this.follow(mine);
    return true;
  }

  private saveWatches() {
    this.store.setSetting(BOX_WATCHES, this.boxWatches());
  }

  /** Stop following a job. A minion stopped or closed takes a job still waiting for room or the screen with it, as its turn ending did before. */
  private unwatch(w: LiveWatch, why: 'seen' | 'told' | 'stopped' | 'closed' | 'unlent' | 'capped') {
    if (w.done) return;
    w.done = true;
    if (this.watches.get(watchKey(w)) === w) this.watches.delete(watchKey(w));
    this.saveWatches();
    w.cancel?.();
    const because = { stopped: 'its turn was stopped', closed: 'it was closed', unlent: 'the box is no longer lent to its scheme', capped: `it waited ${WATCH_MAX_MS / 3_600_000} hours to start` } as Record<string, string>;
    if (because[why] && !w.started) this.stopJob(w.machine, w.job, `Citadel, for ${this.minionName(w.ticket)} (${because[why]})`);
  }

  private minionName(ticketId: number): string {
    const t = this.store.getTicket(ticketId);
    const p = t && this.store.getProject(t.project_id);
    return t ? `${p ? `${p.name} ` : ''}#${t.number}` : `minion ${ticketId}`;
  }

  private machineName(machineId: number): string {
    return this.store.getMachine(machineId)?.name ?? `machine ${machineId}`;
  }

  /** Ask after a watched job until it ends, over sessions of Citadel's own, opened again after the machine drops or stalls. */
  private async follow(w: LiveWatch) {
    while (!w.done) {
      const r = await this.converse(w.machine, { check: w.machine }, 'ws', `Citadel, following job ${w.job} for ${this.minionName(w.ticket)}`, WATCH_MAX_MS, (ask) => this.followJob(w, ask));
      if (w.done || this.watchOver(w)) return;
      if (!r.ok) console.error(`[machines] following job ${w.job} on machine ${w.machine}: ${r.error}; trying again`);
      await sleep(WATCH_RETRY_MS, undefined, { ref: false });
    }
  }

  /** True, with the watch ended, once its minion is closed or Citadel has followed it too long. */
  private watchOver(w: LiveWatch): boolean {
    if (w.done) return true;
    const t = this.store.getTicket(w.ticket);
    if (!t || t.status === 'closed') {
      this.unwatch(w, 'closed');
      return true;
    }
    if (!this.store.roleTicked(w.machine, 'tools', t.project_id)) {
      this.unwatch(w, 'unlent');
      this.tell(w, `Citadel stopped following your job ${w.job} on ${this.machineName(w.machine)} (${w.what}): that computer is no longer lent to this scheme${w.started ? '' : ', so the job was stopped before it started'}.`);
      return true;
    }
    if (Date.now() - w.since > WATCH_MAX_MS) {
      // Still waiting at the cap: it is stopped now and says so, rather than wait on unfollowed and leave later unseen.
      this.unwatch(w, 'capped');
      const hours = WATCH_MAX_MS / 3_600_000;
      this.tell(
        w,
        w.started
          ? `Citadel stopped following your job ${w.job} on ${this.machineName(w.machine)} (${w.what}) after ${hours} hours. Call job with id "${w.job}" there to see where it is.`
          : `Your job ${w.job} on ${this.machineName(w.machine)} (${w.what}) waited ${hours} hours without starting, so Citadel stopped it: nothing was started. Run run_task again if you still need it.`,
      );
      return true;
    }
    return false;
  }

  private tell(w: BoxWatch, text: string, start = false) {
    try {
      this.news?.tell(w.ticket, text, watchKey(w), start);
    } catch (err) {
      console.error(`[machines] couldn't tell ${this.minionName(w.ticket)} about job ${w.job}: ${thrown(err).message}`);
    }
  }

  private async followJob(w: LiveWatch, ask: (id: number, method: string, params: object) => Promise<RpcReply>): Promise<string[]> {
    const box = this.machineName(w.machine);
    const cancelled = new Promise<never>((_, fail) => {
      w.cancel = () => fail(new Error('Citadel stopped following it'));
    });
    cancelled.catch(() => {});
    for (let id = 2; !this.watchOver(w); id++) {
      const asked = ask(id, 'tools/call', { name: 'job', arguments: { id: w.job, wait: w.started ? WATCH_RUNNING_WAIT_S : WATCH_QUEUED_WAIT_S, lines: 40 } });
      const reply = await Promise.race([within(asked, WATCH_ASK_MS), cancelled]);
      if (w.done) break;
      const text = replyText(reply);
      if (reply?.error) throw new Error(text || JSON.stringify(reply.error));
      const head = replyHead(text);
      if (waitingJob(head)?.job === w.job) continue;
      if (RUNNING_JOB.exec(head)?.[1] === w.job) {
        if (!w.started) {
          w.started = true;
          this.saveWatches();
          this.tell(w, `Your job ${w.job} on ${box} (${w.what}) has started and is running. Citadel messages you again when it ends, with its exit code and last lines. While it runs you can take a screenshot, or stop it with stop_job (id "${w.job}"); if you're only waiting for its result, end your turn.`, true);
        }
        continue;
      }
      // Told before the watch is dropped: a restart between the two repeats the message rather than losing it.
      if (ENDED_JOB.exec(head)?.[1] === w.job) this.tell(w, `Your job ${w.job} on ${box} (${w.what}) has ended. Its report:\n${asData(box, text)}`);
      else if (NO_JOB.test(head)) this.tell(w, `Your job ${w.job} on ${box} (${w.what}) is gone: the box's agent restarted and forgot it, so whether it ${w.started ? 'finished' : 'ran'} is unknown (its log, if any, stays on that computer). Run it again if you still need it.`);
      else this.tell(w, `Citadel stopped following your job ${w.job} on ${box} (${w.what}): the box answered\n${asData(box, text)}`);
      this.unwatch(w, 'told');
    }
    return [];
  }

  /** A minion heard of a job (#1425): one waiting for room or the screen gets a watch, and the reply says so; one it saw start or end needs no message for that. */
  private heardJob(s: Session, reply: RpcReply): RpcReply {
    if (s.ticketId === null || !this.news || reply?.error) return reply;
    const text = replyHead(replyText(reply));
    const waiting = waitingJob(text);
    if (waiting) {
      const w = { machine: s.machineId, ...waiting, ticket: s.ticketId, since: Date.now() };
      if (this.watches.has(watchKey(w)) || !this.watch(w)) return reply; // already followed: said once, in the reply that queued it
      const note = `\n\nCitadel is following job ${waiting.job} for you, which keeps its place: you can end your turn now. A message comes to this chat when it starts and again when it ends, with its exit code and last lines. Calling job yourself still works too.`;
      const content = [...reply!.result!.content!];
      content[0] = { ...content[0], text: `${content[0].text}${note}` };
      return { ...reply, result: { ...reply!.result, content } };
    }
    const job = RUNNING_JOB.exec(text)?.[1] ?? ENDED_JOB.exec(text)?.[1];
    const w = job && this.watches.get(watchKey({ machine: s.machineId, job }));
    if (job) this.news.drop(s.ticketId, watchKey({ machine: s.machineId, job }), !ENDED_JOB.test(text)); // it has read that itself (#3063)
    if (w && w.ticket === s.ticketId) {
      if (ENDED_JOB.test(text)) this.unwatch(w, 'seen');
      else if (!w.started) {
        w.started = true;
        this.saveWatches();
      }
    }
    return reply;
  }

  /** Open a session on a machine's server as a turn's proxy does, initialize it, run `talk`, and close it. */
  private converse(machineId: number, holder: SessionHolder, server: MachineServer, who: string, timeoutMs: number, talk: (ask: (id: number, method: string, params: object) => Promise<RpcReply>) => Promise<string[]>): Promise<CheckResult> {
    const started = Date.now();
    return new Promise((resolve) => {
      // Stands in for the proxy's stream: the session id, then the machine's replies, as server-sent events.
      const sink = new EventEmitter() as EventEmitter & { writeHead(): void; write(chunk: string): boolean; end(): void };
      const waiting = new Map<number, (reply: RpcReply) => void>();
      let session = '';
      let done = false;
      let ended = false;
      const finish = (ok: boolean, tools: string[], error: string | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ server, ok, tools, error, ms: Date.now() - started });
        sink.end();
      };
      sink.writeHead = () => {};
      sink.write = (chunk: string) => {
        for (const line of String(chunk).split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const msg = JSON.parse(line.slice(6));
          if (msg.session) session = msg.session;
          else waiting.get(msg.message?.id)?.(msg.message);
        }
        return true;
      };
      // The relay ends the stream when the agent drops or its server exits; ending it ourselves closes the session.
      sink.end = () => {
        if (!ended) {
          ended = true;
          sink.emit('close');
        }
        finish(false, [], 'the session ended: the machine went offline or its MCP server exited');
      };
      const timer = setTimeout(() => finish(false, [], `no answer in ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
      const send = (message: object) => this.fromSession(session, holder, { jsonrpc: '2.0', ...message }) || finish(false, [], 'the machine went offline');
      const ask = (id: number, method: string, params: object) =>
        new Promise<RpcReply>((res) => {
          waiting.set(id, res);
          send({ id, method, params });
        });
      if (!this.openSession(machineId, holder, server, who, sink as unknown as ServerResponse)) {
        return finish(false, [], server === 'ws' ? 'offline, or its workspace tools are off' : 'offline');
      }
      (async () => {
        const init = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'citadel-check', version: '1' } });
        if (init?.error) return finish(false, [], `initialize failed: ${init.error.message ?? JSON.stringify(init.error)}`);
        send({ method: 'notifications/initialized' });
        finish(true, await talk(ask), null);
      })().catch((err) => finish(false, [], err.message));
    });
  }

  /** End a machine's sessions of one server (its workspace tools were switched off). */
  endServer(machineId: number, server: MachineServer) {
    this.cut.add(`${machineId}:${server}`);
    if (this.checks.has(machineId)) this.lookAgain.add(machineId); // a check of it that this cuts short is made again if it is still offered
    for (const [id, s] of this.sessions) if (s.machineId === machineId && s.server === server) this.endSession(id, true);
  }

  /** End a machine's sessions in schemes it is no longer lent to. */
  endSessionsWhere(machineId: number, gone: (projectId: number) => boolean) {
    for (const [id, s] of this.sessions) if (s.machineId === machineId && s.projectId !== null && gone(s.projectId)) this.endSession(id, true);
  }

  /** The thread a machine's workspace session serves, for a file its agent sends; null if none. */
  workspaceTicket(machine: Machine, sessionId: string): number | null {
    const s = this.sessions.get(sessionId);
    return s && s.machineId === machine.id && s.server === 'ws' ? s.ticketId : null;
  }

  /** A message from a machine's MCP server, or word that it exited. False if the session is gone. */
  fromAgent(machine: Machine, sessionId: string, body: { message?: unknown; closed?: boolean }): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.machineId !== machine.id) return false;
    if (body.closed) {
      // Its proxy gives up rather than reconnecting, which would start the server again.
      s.res.write(`data: ${JSON.stringify({ closed: true })}\n\n`);
      this.endSession(sessionId, false);
      return true;
    }
    const reply = body.message as RpcReply;
    if (s.gpuAsks?.delete(reply?.id)) {
      // A job that outlasted the call's wait: still running, or waiting for room or in the screen's line (#1422).
      const job = unendedJob(reply);
      if (job) {
        const jobs = this.gpuJobs.get(s.machineId) ?? new Set();
        this.gpuJobs.set(s.machineId, jobs.add(job));
        // Ended ones aren't told apart; stopping one is harmless, and a job runs 30 min at most, so the newest few cover it.
        for (const old of jobs) if (jobs.size > 20) jobs.delete(old);
        // Switched off while the call was on its way.
        const now = this.store.getMachine(machine.id);
        if (now && storedLend(this.store, now)?.gpu_off) this.stopGpuJob(s.machineId, job);
      }
    }
    const ran = s.jobAsks?.get(reply?.id);
    if (ran && s.ticketId !== null && s.projectId !== null) this.boxJobs.started({ machine: s.machineId, ticket: s.ticketId, project: s.projectId, workspace: ran }, reply);
    // A job still running keeps its minion's hold on the screen, when nobody else has it: a screenshot comes next.
    if (s.screen && !s.booked && s.jobAsks?.has(reply?.id) && RUNNING_JOB.test(replyHead(replyText(reply))) && !this.screens?.take({ machineId: s.machineId, key: sessionId, projectId: s.projectId, ticketId: s.ticketId })) this.bookScreen(s, sessionId);
    const message = s.jobAsks?.delete(reply?.id) ? this.heardJob(s, reply) : body.message;
    s.res.write(`data: ${JSON.stringify({ message })}\n\n`);
    return true;
  }

  /** A turn's proxy started: give it a session whose stream carries the machine's replies. `screen`: the pooled Windows tools' (routes/machines.ts pickWindows). */
  openSession(machineId: number, holder: SessionHolder, server: MachineServer, who: string, res: ServerResponse, screen = false): boolean {
    const agent = this.agents.get(machineId);
    const machine = this.online().find((m) => m.id === machineId && m.servers.includes(server));
    if (!agent || !machine) return false;
    const id = randomBytes(12).toString('hex');
    const minion = 'ticketId' in holder ? holder : null;
    this.sessions.set(id, { machineId, holder: holderKey(holder), ticketId: minion?.ticketId ?? null, projectId: minion?.projectId ?? null, server, who, res, ...(screen ? { screen: true as const } : {}) });
    agent.sessions.add(id);
    if ('check' in holder) this.cut.delete(`${machineId}:${server}`); // this one starts after the cut
    // Through the scheduler, its screen is booked at its first call instead (fromSession).
    if (screen && !this.screens) this.bookScreen(this.sessions.get(id)!, id);
    res.writeHead(200, SSE_HEADERS);
    res.write(`data: ${JSON.stringify({ session: id, ...(server === 'mcp' && machine.lent ? { lent: machine.lent } : {}) })}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
    res.on('close', () => {
      clearInterval(ping);
      this.endSession(id, true);
    });
    this.onChange();
    return true;
  }

  /** A pooled Windows tools' session holds its machine's screen from now: a screen job in the books. */
  private bookScreen(s: Session, id: string) {
    s.booked = true;
    this.store.bookJobs([{ kind: 'screen', key: id, ticket_id: s.ticketId, project_id: s.projectId, asker: s.who, place: 'machine', machine_id: s.machineId, started_at: Date.now(), size: 1 }]);
  }

  /** A message from a thread's proxy to the machine. False if the session or machine is gone. */
  fromSession(sessionId: string, holder: SessionHolder, message: unknown): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.holder !== holderKey(holder)) return false;
    const call = message as { id?: unknown; method?: string; params?: ToolCall } | null | undefined;
    if (s.server === 'ws' && call?.method === 'tools/call' && call.params?.name === 'run_task' && call.params?.arguments?.task === GPU_TASK) {
      const machine = this.store.getMachine(s.machineId);
      if (machine && (storedLend(this.store, machine)?.gpu_off || (s.projectId !== null && !this.store.roleGrants(machine.id, 'gpu', s.projectId)))) {
        const text = `GPU jobs are switched off for ${machine.name}, not lent to this scheme, or failed their Set up, on Citadel's Machines page. Nothing was run. Don't retry: use the run task (software drawing), or ask a person to switch GPU jobs back on.`;
        s.res.write(`data: ${JSON.stringify({ message: { jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text }], isError: true } } })}\n\n`);
        return true;
      }
      (s.gpuAsks ??= new Set()).add(call.id);
    }
    // Reading a job's result (#2856) or stopping it (#3049) books nothing: it never waits for the screen or takes it from its holder.
    if (s.screen && !s.booked && call?.method === 'tools/call' && !this.boxJobs.needsNoRoom(s.machineId, s.projectId, call.params)) {
      const text = this.screens ? this.screens.take({ machineId: s.machineId, key: sessionId, projectId: s.projectId, ticketId: s.ticketId }) : null;
      if (text) {
        s.res.write(`data: ${JSON.stringify({ message: { jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text }], isError: true } } })}\n\n`);
        return true;
      }
      this.bookScreen(s, sessionId);
    }
    if (s.server === 'ws' && s.ticketId !== null && call?.method === 'tools/call' && ['run_task', 'job', 'stop_job'].includes(call.params?.name as string)) (s.jobAsks ??= new Map()).set(call.id, call.params?.name === 'run_task' ? String(call.params.arguments?.workspace) : null);
    const agent = this.agents.get(s.machineId);
    if (!agent) return false;
    if (agent.res.writableLength > MAX_BACKLOG) {
      this.dropAgent(s.machineId, agent, 'backlog');
      return false;
    }
    // The agent starts a session's server on its first message, so each one says which.
    agent.res.write(`data: ${JSON.stringify({ session: sessionId, server: s.server, who: s.who, message })}\n\n`);
    return true;
  }

  private endSession(id: string, tellAgent: boolean) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (s.booked) this.store.bookJobs([{ kind: 'screen', key: id, ended_at: Date.now(), outcome: 'done' }]);
    const agent = this.agents.get(s.machineId);
    agent?.sessions.delete(id);
    // The agent stops that session's MCP server.
    if (tellAgent && agent) agent.res.write(`data: ${JSON.stringify({ session: id, close: true })}\n\n`);
    s.res.end();
    this.onChange();
  }
}
