// A turn placed on a connected machine (Build 7 T2, shared/project/specs/worker-machines.md section 3). The server
// builds the turn's folder as for any turn and keeps reading its own copy; the machine's agent (public/machine-worker.mjs)
// downloads it, runs the turn's wrapper in a worker container there, and keeps the two copies in step through one call it
// makes about every half second (`sync`): the stream and stderr up, appended only at the size this copy already has, the
// small files up whole, steers and signals down. Everything is asked for by the agent and kept in the folder, so a
// restart of this server or a dropped connection loses nothing: the agent sends again from the size it is told.
//
// A machine turn's folder holds a `machine` file (as a container turn's holds `container`): which machine, and what its
// agent needs to start it. Its `signals` file is every signal asked of it, one a line; the agent applies those past the
// count it has applied, so a stop asked while the machine is away is applied when it returns.
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { appendFile, readFile, rename, stat, utimes, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import type { Clear } from './machine-away.ts';
import { folderSent, machineStarts, startOver, startPlaced, startSaid, stepOf, stuckOn, stuckStart } from './machine-start.ts';
import { type Has, needKind } from './machine-needs.ts';
import { syncDir, syncScript, type TurnState } from './machine-sync.ts';
import type { ProcCheck } from './quiet.ts';
import type { RunningTurn } from './running-turn.ts';

/** What the agent needs to start the turn: all of it paths and argv as they are on the server, the same in its container. */
export interface MachineLaunch {
  /** `<node> <pin>/turn-wrapper.mjs <dir>`, the command a container turn's `podman exec` runs. */
  wrapper: string[];
  cwd: string | null;
  /** The person's home, where the sign-in lives on the machine: a volume there, never sent. */
  home: string;
  /** The folders the turn's paths sit under, each a bind mount at the same path in the machine's container. */
  roots: string[];
  /** What its syncs go by (src/machine-sync.ts): its worktree, session and folders come from here first. */
  state?: TurnState;
  /** The person's Claude account it runs on (src/claude-link.ts accountDir): the machine runs it from that account's folder there. */
  account?: number;
  /** A minion marked for this machine, on its owner's turn (Build 7 T8, src/host-reach.ts): its own container there, with the owner's folders at /host. */
  host?: true;
}

/** The part of it the agent is sent. */
type Offered = Omit<MachineLaunch, 'state'> & { sync?: { at: string; key: string } };

/** A turn folder's `machine` file. */
export interface Placed extends MachineLaunch {
  id: number;
  name: string;
}

/** What a machine's agent last said of itself as a worker. */
export interface WorkerInfo {
  /** `claude --version` in its worker container, or null when it couldn't say. */
  claude: string | null;
  /** Its owner's cap on turns at once. */
  max: number;
  /** It was too full for a turn it was given, and still is: no more go there until it has room (#3112). */
  full?: true;
  at: number;
  /** Its CPU and memory pressure (whole percents over a minute) and free memory; null where it can't say, and from an agent before T4. */
  load?: { cpu: number | null; mem: number | null; freeGb: number | null } | null;
  /** Its worker has a Claude sign-in; null when it couldn't tell. */
  signedIn?: boolean | null;
  /** Which of its owner's accounts are signed in there (#2061), each with the Claude organization it names and when its sign-in file last changed, by this server's clock (#3022; none: an agent from before that); `dead`: Anthropic refused to renew it (#3071); null: it couldn't tell, or an agent from before. */
  accounts?: { n: number; org: string | null; changed?: number; dead?: true }[] | null;
  /** `mise` is on its turn container's PATH (#2456); null: it couldn't tell, or an agent from before. */
  mise?: boolean | null;
  /** Its answers to the needs it was asked (src/machine-needs.ts), each dated by this server's clock when it changed; null: an agent from before the asked list. */
  has?: Has | null;
}

/** What the server asks of every machine's agent on its sync, set at start (server.ts). */
export const machineAsks = {
  /** The needs its turn box is asked about (MachineNeeds.askedOf): those of the schemes it runs turns of. */
  needs: (_machineId: number): string[] => [],
};

/** The machines' connections, set by the server at start (server.ts): a module here reads them without holding the relay. */
export const machineLink = {
  /** The machine's agent is connected. */
  online: (_machineId: number): boolean => false,
  /** Hurry its agent's next sync. Lost is fine: it syncs by itself within a second. */
  poke: (_machineId: number): void => {},
};

/** How a turn ended because its machine was away (Build 7 T6), in its exit.json. `home`: it carries on at perigee. */
export interface AwayEnd {
  name: string;
  since: number;
  /** When its last whole checkpoint looked, or null: none since it started. */
  checkpoint: number | null;
  home: boolean;
}

/**
 * What src/machine-away.ts and the runner add, set at start (server.ts). The defaults are a server with no record of
 * copies: an overdue turn ends here.
 */
export const machineAway = {
  /** A turn was placed: the machine holds its minion's copy now. */
  placed: (_machineId: number, _dir: string, _at: Placed): void => {},
  /** The turn in `dir` ended here while its machine was away. */
  left: (_machineId: number, _dir: string, _a?: AwayEnd, _signal?: string | null): void => {},
  /** Its machine has been away AWAY_MS: end it here, or keep it for a minion that must wait for that machine. */
  overdue: (_machineId: number, dir: string, since: number): unknown => endAway(dir, since, true),
  /** The answer for a folder the agent holds that is no longer a followed turn's. */
  held: (_machineId: number, _dir: string): { rescue: true } | null => null,
  rescued: (_machineId: number, _dir: string, _failed: string | null): void => {},
  /** Copies the agent is to clear, and what it says of those it did. */
  clears: (_machineId: number, _held: Set<string>): Clear[] => [],
  cleared: (_machineId: number, _dir: string, _stays: string | null): void => {},
};

/** Whether the runner follows the turn in `dir`. Yes to any until its boot recovery has found the last server's (Runner.recover sets it). */
export const machineFollows = { dir: (_dir: string): boolean => true };

/** A machine away this long has its turns carried on at perigee (Josh's pick on #2011's brief). */
export const AWAY_MS = 10 * 60_000;
/** A machine back from away counts its turns alive for `back`, before their first beat since lands; a turn waits for a slot on a full one for `full`, then goes back in line (#3112). */
export const awayTimes = { back: 30_000, full: 30_000 };
/** A sync this long after the last one starts a new stretch of contact. */
const GAP_MS = 10_000;
/** Each machine's worker's last sync, and when the stretch of syncs it is in began. A sync counts as contact: a restart's syncs come back before its link (T5). */
const contact = new Map<number, { at: number; since: number }>();
/** When this server could last hear machines without a break: its start, or its waking from a stall or sleep. */
let began = Date.now();
let ticked = Date.now();

/** Away since: its last sync, or before this server started, its turn's last beat. */
async function awaySince(machineId: number, dir: string): Promise<number> {
  return contact.get(machineId)?.at ?? (await stat(join(dir, 'beat')).catch(() => null))?.mtimeMs ?? Date.now();
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
/** Each turn's ends here and what its agent's syncs write, one after another: a sync that had looked before the end landed wrote past it, or over it (#3076). */
const endLine = new Map<string, Promise<unknown>>();

/** End the turn in `dir` here because its machine is away, or came back without it (`home` false: it restarted). `since` defaults to when it was last heard from. */
export async function endAway(dir: string, since: number | null, home: boolean, signal: string | null = null) {
  await inLine(endLine, dir, async () => {
    const at = await placedNow(dir);
    if (!at || (await exists(join(dir, 'exit.json')))) return;
    const checkpoint = Number(await readFile(join(dir, 'checkpoint'), 'utf8').catch(() => '')) || null;
    const away: AwayEnd = { name: at.name, since: since ?? (await awaySince(at.id, dir)), checkpoint, home };
    await put(dir, 'exit.json', JSON.stringify({ code: null, signal, away }));
    machineAway.left(at.id, dir, away, signal);
  });
}

/** The away clock, every few seconds: a machine away AWAY_MS since it was last heard from (or since this server could hear it) has its turns ended here. */
export async function awayTick(now = Date.now()) {
  // This server slept or stalled: no machine could reach it meanwhile, so none is counted away for that time.
  if (now - ticked > 60_000) began = now;
  ticked = now;
  for (const machineId of placed.keys()) {
    if (machineLink.online(machineId) || now - heardAt(machineId) < AWAY_MS) continue;
    for (const dir of await liveOn(machineId)) await machineAway.overdue(machineId, dir, await awaySince(machineId, dir));
  }
}

/** When this server last heard from a machine: its last sync, or when this server last started or woke from a stall. */
export const heardAt = (machineId: number): number => Math.max(contact.get(machineId)?.at ?? 0, began);

/** The turns placed on a machine that have not ended. */
export async function liveOn(machineId: number): Promise<string[]> {
  const dirs = [...(placed.get(machineId) ?? [])];
  const live = await Promise.all(dirs.map(async (dir) => (await exists(join(dir, 'machine'))) && !(await exists(join(dir, 'exit.json')))));
  return dirs.filter((_, i) => live[i]);
}

/** Turns their machine has no slot for yet, by folder: since when, and the last sync that said so. Its agent starts none past its cap and says nothing of it, so this is their beat (#3112). */
const slotWaits = new Map<string, { since: number; at: number }>();

/**
 * A turn its agent has no slot for: more run or wait to be tidied there than this server counted. True once it has waited
 * awayTimes.full: it is ended here for the runner to put back in line. Only from a sync that doesn't name it: its agent
 * starts a turn only from a sync's answer, so one this answer leaves out never starts there.
 */
async function takenBack(machineId: number, dir: string, now: number): Promise<boolean> {
  const since = slotWaits.get(dir)?.since ?? now;
  slotWaits.set(dir, { since, at: now });
  if (now - since < awayTimes.full) return false;
  await inLine(endLine, dir, async () => {
    if (!(await exists(join(dir, 'exit.json')))) await put(dir, 'exit.json', JSON.stringify({ code: null, signal: null, full: true }));
  });
  slotWaits.delete(dir);
  const info = workers.get(machineId);
  if (info) info.full = true;
  return true;
}

/** Its worker gave the turn's start up as asked (#3198): nothing of it can run there now, so it is ended here for the runner to start it elsewhere, and the machine gets no more until it proves it can start one. */
async function startGivenUp(machineId: number, dir: string, said: unknown) {
  const step = stepOf(said) ?? 'launch';
  const ended = await inLine(endLine, dir, async () => {
    if (!(await placedNow(dir)) || (await exists(join(dir, 'exit.json')))) return false;
    await put(dir, 'exit.json', JSON.stringify({ code: null, signal: null, stuck: step }));
    return true;
  });
  startOver(dir);
  if (ended) machineStarts.failed(machineId, step);
}

/** The turns the runner follows on each machine, by folder: filled as the runner asks about them (MachineTurn), so a restart rebuilds it. */
const placed = new Map<number, Set<string>>();
/** Each noted turn's machine, by folder: what a running minion's status line asks (Runner.view), with no file read on the server's thread. */
const placedOn = new Map<string, { id: number; name: string }>();
const workers = new Map<number, WorkerInfo>();

/** A machine turn's sync counts as its heartbeat; one silent this long, with its agent connected, is gone. */
const BEAT_STALE_MS = 30_000;
/** The agent's copy of these only grows: sent as bytes past the size the server holds. */
const APPENDED = ['stream.jsonl', 'stderr.log'];
/** Small files the agent sends whole when they change. exit.json is put last, after the stream it ends; host-writes.json (T8) and cpu.json (Plot 13 S4: the turn tree's CPU, src/turn-cpu.ts) before it. */
const WHOLE = ['pid.json', 'steer.sent', 'host-writes.json', 'cpu.json', 'exit.json'];
const SIGNALS = /^SIG(INT|TERM|KILL)$/;

/** What the chat says when a machine had no room for the turn it took, or (`stuck`) never got it started. */
export const unbegunNote = (name = 'Its computer', stuck?: string) =>
  stuck ? `${name} didn't start this turn: it got stuck ${stuckOn(stuck)}. No Claude ran, so it is back in line, and ${name} gets no turns until it passes a test (set up by hand: for up to an hour).` : `${name} had no room for this turn after all, so it is back in line. No Claude ran.`;

/** The folder's `machine` file, or null: not a machine turn (or its folder is gone). */
export function placedAt(dir: string): Placed | null {
  try {
    return asPlaced(readFileSync(join(dir, 'machine'), 'utf8'));
  } catch {
    return null;
  }
}

/** placedAt off the server's thread: for the agent's routes, a followed turn's poll and stop (#2134). */
export const placedNow = (dir: string): Promise<Placed | null> =>
  readFile(join(dir, 'machine'), 'utf8').then(
    (text) => {
      try {
        return asPlaced(text);
      } catch {
        return null; // mid-write: placeTurn truncates, then writes
      }
    },
    () => null,
  );

function asPlaced(text: string): Placed | null {
  const p = JSON.parse(text);
  return Number.isInteger(p?.id) && Array.isArray(p.wrapper) ? p : null;
}

/** The machine the turn in `dir` was given to, when it never said it had taken it: its beat is still placeTurn's, written before its `machine` file. */
export async function neverTaken(dir: string): Promise<string | null> {
  const at = await placedNow(dir);
  const [beat, given] = await Promise.all(['beat', 'machine'].map((f) => stat(join(dir, f)).catch(() => null)));
  return at && beat && given && beat.mtimeMs <= given.mtimeMs ? at.name : null;
}

/** Whose syncs run one after another with this turn's on its machine: its scheme's, by the folder its worktrees are in. */
export const syncKey = (dir: string, at: Pick<MachineLaunch, 'cwd'>): string => (at.cwd ? dirname(at.cwd) : dir);

/** Mark the turn in `dir` as `machine`'s, before it is told: the file is what every later call goes by. Its first beat counts it as running while the agent fetches it. `still` is asked last: false (this server has handed over) and nobody is told. */
export async function placeTurn(dir: string, machine: { id: number; name: string }, launch: MachineLaunch, still = () => true) {
  await writeFile(join(dir, 'signals'), '');
  await writeFile(join(dir, 'beat'), '');
  await writeFile(join(dir, 'machine'), JSON.stringify({ id: machine.id, name: machine.name, ...launch } satisfies Placed), { mode: 0o600 });
  if (!still()) return;
  note(machine.id, dir, machine.name);
  startPlaced(machine.id, machine.name, dir, syncKey(dir, launch));
  machineAway.placed(machine.id, dir, { id: machine.id, name: machine.name, ...launch });
  machineLink.poke(machine.id);
}

function note(machineId: number, dir: string, name: string) {
  let dirs = placed.get(machineId);
  if (!dirs) placed.set(machineId, (dirs = new Set()));
  dirs.add(dir);
  placedOn.set(dir, { id: machineId, name });
}

/** The machine the turn in `dir` was placed on, if it is away now (memory only: safe on the server's thread). Since is unknown until the agent's first sync after this server started. */
export function awayAt(dir: string): { name: string; since: number | null } | null {
  const m = placedOn.get(dir);
  return !m || machineLink.online(m.id) ? null : { name: m.name, since: contact.get(m.id)?.at ?? null };
}

/** Both known and the same version (the first word of `claude --version`): the only case a turn is placed in. */
export const sameClaude = (home: string | null, there: string | null): boolean => !!home && !!there && home.split(/\s/)[0] === there.split(/\s/)[0];

export const workerInfo = (machineId: number): WorkerInfo | null => workers.get(machineId) ?? null;

/** A removed machine: what its worker said goes with it, since its id can come to a new PC (area review 2026-11-30). */
export function forgetMachine(machineId: number) {
  workers.delete(machineId);
  contact.delete(machineId);
  sentAt.delete(machineId);
  lines.delete(machineId);
  for (const dir of placed.get(machineId) ?? []) {
    slotWaits.delete(dir);
    startOver(dir);
    if (placedOn.get(dir)?.id === machineId) placedOn.delete(dir);
  }
  placed.delete(machineId);
}

const size = (file: string) =>
  stat(file).then(
    (s) => s.size,
    () => 0,
  );
const there = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** A turn on a connected machine: signalled through its folder's `signals`, alive by its agent's syncs. */
export class MachineTurn implements RunningTurn {
  readonly outlivesServer = true;
  readonly where: string;
  readonly dir: string;
  readonly machine: number;

  /** `followed`: false for a look at a folder that may be nobody's: noted, its machine would be told to start it (#3112). */
  constructor(dir: string, at: { id: number; name: string }, followed = true) {
    this.dir = dir;
    this.machine = at.id;
    this.where = `machine ${at.name}`;
    if (followed) note(at.id, dir, at.name);
  }

  /** Recorded, then applied by the agent in order; the runner keeps its clock (SIGINT, SIGTERM, SIGKILL), as for every kind. */
  async signal(sig: NodeJS.Signals) {
    if (!(await appendInOrder(this.dir, 'signals', `${sig}\n`))) return; // its folder is gone
    machineLink.poke(this.machine);
    // A stop wins at once (spec section 6): with its machine away nothing will write the turn's end, so the stop does.
    // When the machine is back the turn there is stopped and what it did comes home aside (src/machine-away.ts).
    if (!machineLink.online(this.machine)) void endAway(this.dir, null, true, sig);
  }

  /** Stopped before its claude started, as far as this copy knows: ended here, and the agent drops the start (it has its SIGTERM). */
  async endStart() {
    // The runner doesn't wait on it (its next poll reads the end); a folder gone meanwhile has nothing left to end. The away
    // end its own SIGTERM starts (machine away) is in the same line: it finds this end and writes nothing, or this one stands over it.
    const ended = await inLine(endLine, this.dir, () =>
      put(this.dir, 'exit.json', JSON.stringify({ code: null, signal: null, stopped: true })).then(
        () => true,
        () => false,
      ),
    );
    if (ended && !machineLink.online(this.machine)) machineAway.left(this.machine, this.dir);
  }

  /**
   * By its agent's syncs, each of which touches `beat`. With the agent not connected it is away, not gone (spec section 3,
   * "never killed"): it counts as running until a person stops it or awayTick ends it. Back from away, it has awayTimes.back for
   * a sync that names it: the first syncs carry the worker's facts before its turns' beats.
   */
  alive() {
    let age: number;
    try {
      age = Date.now() - statSync(join(this.dir, 'beat')).mtimeMs;
    } catch {
      return null;
    }
    return this.aliveAt(age);
  }

  private aliveAt(age: number) {
    return age < BEAT_STALE_MS || Date.now() - (slotWaits.get(this.dir)?.at ?? 0) < BEAT_STALE_MS || !machineLink.online(this.machine) || Date.now() - (contact.get(this.machine)?.since ?? began) < awayTimes.back;
  }

  /** Its machine is away: which, and since when, for the minion's working line. */
  away(): { name: string; since: number | null } | null {
    // shortcut: since is unknown until the agent's first sync after this server started; the row then says only "away".
    return awayAt(this.dir);
  }

  /** Always: its folder says whose it is, and the agent sends from wherever this copy stops. */
  reattachable() {
    return true;
  }

  /** alive(), its beat read off the server's thread (#2134). */
  async aliveOff() {
    const beat = await stat(join(this.dir, 'beat')).catch(() => null);
    return beat && this.aliveAt(Date.now() - beat.mtimeMs);
  }

  async keepUp(_ensureSupervisor: () => void) {}

  async look(): Promise<ProcCheck> {
    return { verdict: 'unknown', text: `This turn runs on ${this.where.replace(/^machine /, '')}, so the server can't look at its process.` };
  }
}

/** Write a file the runner may read at any moment: renamed into place. Off the server's thread (test/sync-calls.test.ts). */
async function put(dir: string, name: string, data: string) {
  const tmp = join(dir, `${name}.${++puts}.tmp`); // its own, so two puts at once can't move each other's
  await writeFile(tmp, data);
  await rename(tmp, join(dir, name));
}
let puts = 0;

/** `work` for the turn in `dir`, once what is already in `line` for it is done. */
function inLine<T>(line: Map<string, Promise<unknown>>, dir: string, work: () => Promise<T>): Promise<T> {
  const next = (line.get(dir) ?? Promise.resolve()).then(work);
  const last = next.then(
    () => {},
    () => {},
  );
  line.set(dir, last);
  void last.then(() => line.get(dir) === last && line.delete(dir));
  return next;
}

/** Appends still on their way to a turn folder, so a SIGINT, SIGTERM, SIGKILL sent back to back reach the file in that order. */
const appending = new Map<string, Promise<unknown>>();

/** Append to a file in a turn folder after any append already on its way there; false once the folder is gone. */
function appendInOrder(dir: string, name: string, data: string): Promise<boolean> {
  return inLine(appending, dir, () =>
    appendFile(join(dir, name), data).then(
      () => true,
      () => false,
    ),
  );
}

/** One turn's part of an agent's sync. */
interface SyncTurn {
  dir: string;
  /** New bytes of an appended file, from `at` in the agent's copy. */
  append?: Record<string, { at: number; data: string }>;
  /** Small files, whole. */
  put?: Record<string, string>;
  /** The size of the agent's steer.jsonl, and how many signals it has applied. */
  steer?: number;
  signals?: number;
  /** Its wrapper runs there, or it is still being started. */
  alive?: boolean;
  /** While it is being started: the step it is on (src/machine-start.ts). */
  start?: string;
  /** Its start was given up when asked, on this step: it can't run there any more. */
  gaveUp?: string;
  /** The last checkpoint asked for here (askCheckpoint) that it finished, or why it couldn't. */
  home?: number;
  homeFailed?: string;
  /** A sync runs there now, this turn's or one of another turn that it waits behind. */
  syncing?: boolean;
  /** Its machine restarted under it: its wrapper is gone, and what it had is home. */
  lost?: boolean;
  /** A rescue (src/machine-away.ts) is done, or why it failed. */
  rescued?: boolean;
  rescueFailed?: string;
}

/** `script`: the sync program's id, of a turn whose state is synced; `checkpoint`: one asked for here; `giveUp`: its start is stuck, so drop it unless its process is already on its way. */
type SyncReply = { gone: true } | { rescue: true } | { sizes: Record<string, number>; steer?: string; signals: string[]; script?: string; checkpoint?: number; giveUp?: true };

/** A checkpoint waited for; `moved`: when a sync last ran, or waited its turn, in this turn's line there. */
interface Ask {
  id: number;
  done: (late: NotHome | null) => void;
  moved: number;
}
/** Checkpoints waited for, by turn folder. In memory: what waits is a request, which ends with this process. */
const asked = new Map<string, Ask[]>();

/** Why a turn's files are not home. `since`: they are still coming, and the same wait goes on when asked with it. */
export interface NotHome {
  problem: string;
  since?: number;
}

/** With no sync running there for this long, none is coming. An agent from before `syncing` never says one runs, so it gets this long in all. */
const QUIET_MS = 60_000;
/** One wait: the turn's fetch gives up 5 minutes after it asked, and the sync that follows the call is in that time too. */
const WAIT_MS = 60_000;

/**
 * Bring home what the turn in `dir` has changed, for something here that is about to read it. Null once it is here, else why
 * not. Its sync waits there for the ones before it, other turns' too, each up to a minute on a slow day (#2822): so this
 * waits while they move, and ends when the machine is gone, when its syncs stop, or after `most`.
 */
export async function askCheckpoint(dir: string, { since, most = WAIT_MS }: { since?: number; most?: number } = {}): Promise<NotHome | null> {
  const at = await placedNow(dir);
  if (!at?.state) return null;
  const gone = { problem: `${at.name}, where this turn runs, is not connected. Try again once it is back` };
  // One that goes on gets the grace below: its link may have dropped between two requests.
  if (!since && !machineLink.online(at.id)) return gone;
  const waiting = asked.get(dir) ?? [];
  asked.set(dir, waiting);
  const start = Date.now();
  const id = since ?? Math.max(start, ...waiting.map((w) => w.id + 1));
  let ask!: Ask;
  let timer: NodeJS.Timeout | undefined;
  const late = await new Promise<NotHome | null>((done) => {
    ask = { id, done, moved: start };
    waiting.push(ask);
    timer = setInterval(
      () => {
        const now = Date.now();
        if (!machineLink.online(at.id) && now - heardAt(at.id) > BEAT_STALE_MS) done(gone);
        else if (now - ask.moved >= QUIET_MS) done({ problem: `${at.name} is connected, but has not said for ${QUIET_MS / 1000} seconds that it is sending them. Trying again helps if its sync is only slow; if this comes back a few times, that sync is stuck` });
        else if (now - start >= most) done({ problem: `${at.name} is still syncing, this turn's files or another minion's ahead of them. Trying again helps`, since: id });
      },
      Math.min(1000, most),
    );
    machineLink.poke(at.id);
  });
  clearInterval(timer);
  const left = (asked.get(dir) ?? []).filter((w) => w !== ask);
  if (left.length) asked.set(dir, left);
  else asked.delete(dir);
  return late;
}

/** The folder is a turn placed on `machineId` that is still followed: an agent may only name its own. */
export async function owned(machineId: number, dir: unknown): Promise<boolean> {
  return typeof dir === 'string' && isAbsolute(dir) && normalize(dir) === dir && (await placedNow(dir))?.id === machineId;
}

/**
 * An agent's sync: its worker facts, the turns it holds with what is new in each, answered with what each needs from
 * here and the turns it should start. A turn it names that is no longer the machine's (ended and tidied here) is `gone`.
 */
type Sync = { turns: Record<string, SyncReply>; start: { dir: string; launch: Offered }[]; clear?: Clear[]; needs: string[] };
type SyncBody = { worker?: { claude?: unknown; max?: unknown; load?: unknown; signedIn?: unknown; accounts?: unknown; mise?: unknown; has?: unknown }; turns?: unknown; cleared?: unknown };
/**
 * An agent's answers, checked: needs of a known shape, a yes or no each, at most 64. Dated here, not by its clock: an
 * answer keeps its date until the agent's own date for it moves (it asked again), so a turn-start miss recorded here
 * compares with it on one clock (newer).
 */
function hasSaid(raw: unknown, was: Has | null | undefined, sent: Record<string, number>, now: number): Has | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Has = {};
  for (const [n, v] of Object.entries(raw as Record<string, { ok?: unknown; at?: unknown }>).slice(0, 64)) {
    if (needKind(n) === null || n === 'windows' || typeof v?.ok !== 'boolean') continue;
    const at = typeof v.at === 'number' ? v.at : 0;
    out[n] = sent[n] === at && was?.[n] && was[n].ok === v.ok ? was[n] : { ok: v.ok, at: now };
    sent[n] = at;
  }
  return out;
}
/** Each machine's agent's own date for each answer, last sync. */
const sentAt = new Map<number, Record<string, number>>();
/** An agent's signed-in accounts, checked: account numbers 1 to 3, once each, with an organization id or null, and when its sign-in changed (the agent says how long ago). */
function accountsSaid(raw: unknown, now: number): WorkerInfo['accounts'] {
  if (!Array.isArray(raw)) return null;
  const out = new Map<number, { n: number; org: string | null; changed?: number; dead?: true }>();
  for (const a of raw as { n?: unknown; org?: unknown; age?: unknown; dead?: unknown }[]) {
    if (!Number.isInteger(a?.n) || (a.n as number) < 1 || (a.n as number) > 3) continue;
    const n = a.n as number;
    out.set(n, { n, org: typeof a.org === 'string' && /^[\w-]{1,80}$/.test(a.org) ? a.org : null, ...(typeof a.age === 'number' && a.age >= 0 && a.age <= now ? { changed: now - a.age } : {}), ...(a.dead === true ? { dead: true } : {}) });
  }
  return [...out.values()];
}
/** An agent's load, checked: nothing for a kernel without pressure files, which Auto reads as not known. */
function loadSaid(raw: unknown): WorkerInfo['load'] {
  const o = (raw ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof o[k] === 'number' && o[k] >= 0 ? o[k] : null);
  return n('cpu') === null && n('mem') === null ? null : { cpu: n('cpu'), mem: n('mem'), freeGb: n('freeGb') };
}
/** Each machine's syncs run one after another: an append is checked against the size read just before it, so two at once (a retry of one that timed out) could write the same bytes twice. */
const lines = new Map<number, Promise<unknown>>();
export function syncTurns(machineId: number, body: SyncBody): Promise<Sync> {
  const next = (lines.get(machineId) ?? Promise.resolve()).then(() => syncNow(machineId, body));
  lines.set(
    machineId,
    next.catch(() => {}),
  );
  return next;
}

async function syncNow(machineId: number, body: SyncBody): Promise<Sync> {
  const now = Date.now();
  const c = contact.get(machineId);
  contact.set(machineId, { at: now, since: c && now - c.at < GAP_MS ? c.since : now });
  const holds = Array.isArray(body.turns) ? body.turns.length : 0;
  if (body.worker) {
    const max = Math.max(0, Math.floor(Number(body.worker.max)) || 0);
    workers.set(machineId, {
      claude: typeof body.worker.claude === 'string' ? body.worker.claude.slice(0, 80) : null,
      max,
      ...(workers.get(machineId)?.full && holds >= max ? { full: true as const } : {}),
      at: Date.now(),
      load: loadSaid(body.worker.load),
      signedIn: typeof body.worker.signedIn === 'boolean' ? body.worker.signedIn : null,
      accounts: accountsSaid(body.worker.accounts, now),
      mise: typeof body.worker.mise === 'boolean' ? body.worker.mise : null,
      has: hasSaid(body.worker.has, workers.get(machineId)?.has, sentAt.get(machineId) ?? sentAt.set(machineId, {}).get(machineId)!, now),
    });
  }
  const turns: Record<string, SyncReply> = {};
  const held = new Set<string>();
  for (const t of (Array.isArray(body.turns) ? body.turns : []) as SyncTurn[]) {
    if (!t || typeof t.dir !== 'string') continue;
    held.add(t.dir);
    if (t.rescued) machineAway.rescued(machineId, t.dir, typeof t.rescueFailed === 'string' ? t.rescueFailed : null);
    // One the last server lost in a restart: its `machine` file is there, but nothing follows it, so it would keep its slot for good.
    const lost = !placed.get(machineId)?.has(t.dir) && !machineFollows.dir(t.dir);
    turns[t.dir] = !lost && (await owned(machineId, t.dir)) ? await syncTurn(machineId, t) : (!t.rescued && machineAway.held(machineId, t.dir)) || { gone: true };
    slotWaits.delete(t.dir); // after its first beat is in, or a look between the two takes it for dead
  }
  for (const c of (Array.isArray(body.cleared) ? body.cleared : []) as { dir?: unknown; stays?: unknown }[]) if (typeof c?.dir === 'string') machineAway.cleared(machineId, c.dir, typeof c.stays === 'string' ? c.stays : null);
  const clear = machineAway.clears(machineId, held);
  const start: Sync['start'] = [];
  const full = holds >= (workers.get(machineId)?.max ?? Infinity);
  for (const dir of [...(placed.get(machineId) ?? [])]) {
    const at = await placedNow(dir);
    if (!at || at.id !== machineId) {
      placed.get(machineId)?.delete(dir);
      slotWaits.delete(dir);
      startOver(dir);
      if (placedOn.get(dir)?.id === machineId) placedOn.delete(dir);
    }
    // Not one that has ended here (a stop before it started): there is nothing to run.
    else if (!held.has(dir) && !(await there(join(dir, 'exit.json')))) {
      if (!full) {
        // Room now, so this answer starts it: its last wait stands for the moment before its first beat.
        const wait = slotWaits.get(dir);
        if (wait) wait.since = now;
      } else if (await takenBack(machineId, dir, now)) continue;
      start.push({ dir, launch: { wrapper: at.wrapper, cwd: at.cwd, home: at.home, roots: at.roots, ...(at.account ? { account: at.account } : {}), ...(at.host ? { host: true } : {}), ...(at.state ? { sync: { at: syncDir(dir), key: syncKey(dir, at) } } : {}) } });
    }
  }
  return { turns, start, ...(clear.length ? { clear } : {}), needs: machineAsks.needs(machineId) };
}

async function syncTurn(machineId: number, t: SyncTurn): Promise<SyncReply> {
  const { dir } = t;
  for (const w of asked.get(dir) ?? []) {
    if (t.syncing === true) w.moved = Date.now();
    if (typeof t.home === 'number' && t.home >= w.id) w.done(typeof t.homeFailed === 'string' ? { problem: `the sync there ended with "${t.homeFailed.slice(0, 300)}". Try once more; if it says the same, that has to be fixed first` } : null);
  }
  if (t.lost) await endAway(dir, (await stat(join(dir, 'beat')).catch(() => null))?.mtimeMs ?? Date.now(), false);
  if (t.gaveUp) await startGivenUp(machineId, dir, t.gaveUp);
  return inLine(endLine, dir, () => syncFiles(machineId, t));
}

/** The files' part of a turn's sync, in its line: its end can't land between the look for it and the writes. */
async function syncFiles(machineId: number, t: SyncTurn): Promise<SyncReply> {
  const { dir } = t;
  const over = await there(join(dir, 'exit.json'));
  // Ended here while its machine was away (a stop, the clock, a restart there): the agent stops it, and sends what it did home aside.
  if (over && !t.rescued && machineAway.held(machineId, dir)) return { rescue: true };
  const sizes: Record<string, number> = {};
  for (const name of APPENDED) {
    const file = join(dir, name);
    const part = t.append?.[name];
    // Only at the size this copy has: anything else is a resend or a gap, and the answer says where to send from.
    if (part && typeof part.data === 'string' && !over && part.at === (await size(file))) await appendFile(file, Buffer.from(part.data, 'base64'));
    sizes[name] = await size(file);
  }
  // A turn ended here (stopped before it started, or killed while its machine was away) keeps the end it has.
  if (!over)
    for (const name of WHOLE) {
      const data = t.put?.[name];
      if (typeof data !== 'string' || data.length >= 10_000) continue;
      await writeFile(join(dir, `${name}.tmp`), data);
      await rename(join(dir, `${name}.tmp`), join(dir, name));
    }
  if (t.alive) await utimes(join(dir, 'beat'), new Date(), new Date()).catch(() => {});
  let steer: string | undefined;
  const from = Number(t.steer) || 0;
  // A turn from before steering has no steer file.
  const all = await readFile(join(dir, 'steer.jsonl')).catch(() => null);
  const end = all ? all.lastIndexOf(10) + 1 : 0; // whole lines only: the runner may be mid-append
  if (all && end > from) steer = all.subarray(from, end).toString('base64');
  const signals = (await readFile(join(dir, 'signals'), 'utf8').catch(() => ''))
    .split('\n')
    .filter((s) => SIGNALS.test(s))
    .slice(Math.max(0, Number(t.signals) || 0));
  const at = await placedNow(dir);
  if (over || !at || t.put?.['pid.json'] !== undefined) startOver(dir);
  else startSaid(machineId, at.name, dir, syncKey(dir, at), t.start);
  const stuck = stuckStart(dir, contact.get(machineId)?.since ?? 0) !== null;
  const checkpoint = Math.max(0, ...(asked.get(dir) ?? []).map((w) => w.id));
  return { sizes, ...(steer ? { steer } : {}), signals, ...(at?.state ? { script: (await syncScript()).hash } : {}), ...(checkpoint ? { checkpoint } : {}), ...(stuck ? { giveUp: true as const } : {}) };
}

/** The turn's folder as a tar stream, for the agent that is to start it. shortcut: `pin/` (4 MB) goes every time; cache it by version on the machine if that shows on a slow link. */
export async function sendFolder(machineId: number, dir: string | null, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (!dir || !(await owned(machineId, dir))) return false;
  folderSent(dir, req, res);
  res.writeHead(200, { 'Content-Type': 'application/x-tar', 'X-Turn': basename(dir) });
  const tar = spawn('tar', ['-C', dir, '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'ignore'] });
  tar.stdout.pipe(res);
  tar.on('error', () => res.destroy());
  res.on('close', () => tar.kill());
  return true;
}
