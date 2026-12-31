// A turn's start on a connected machine: what its worker is doing before the turn's Claude runs, and whether that still
// moves. The worker says which step it is on (public/machine-worker.mjs); its copying is seen here, by the calls it makes
// (src/machine-sync.ts). A start with nothing moving is taken back and the turn runs elsewhere (src/machine-turn.ts);
// one that is only slow, like a scheme's first copy over a home connection, is left to it (#3198).
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Fetching the turn's folder, its container, waiting for another minion's copy, its own copy, its packages, its process. */
const STEPS = ['folder', 'box', 'line', 'files', 'packages', 'launch'] as const;
export type StartStep = (typeof STEPS)[number];
export const stepOf = (v: unknown): StartStep | null => STEPS.find((s) => s === v) ?? null;

/** Nothing moving for `quiet` and a start is stuck; `slow`: the steps that say nothing while they work, and may take this long. A checkout of a big repo (`worktree`) is one, inside `files`. */
export const startTimes = { quiet: 120_000, slow: 240_000, worktree: 10 * 60_000, now: () => Date.now() };

/** A scheme's syncs on one machine, which run one after another: when anything last came or went for them. */
interface Line {
  moved: number;
  /** Its program is in a git step that makes no calls. */
  git: boolean;
  calls: Set<{ req: IncomingMessage; res: ServerResponse; bytes: number }>;
}
const lines = new Map<string, Line>();
/** A copy's line goes to open pages at most this often. */
const TELL_MS = 3000;

interface Start {
  line: string;
  name: string;
  /** Null: given to the machine, which has not said how it goes. */
  step: StartStep | null;
  since: number;
  /** Of the folder being copied: bytes sent, and still to send after them. */
  got: number;
  left: number;
  /** Its folder on the way there, a call of its own outside any line. */
  folder?: Line;
  /** When its line last went to open pages. */
  told: number;
}
const starts = new Map<string, Start>();

/** The line a turn's syncs run in there: its scheme's folder of worktrees. The worker is sent the second half as `sync.key`. */
const lineOf = (machineId: number, key: string) => `${machineId}\n${key}`;
const bytesOf = (req: IncomingMessage) => req.socket.bytesRead + req.socket.bytesWritten;

/** A turn was given to machine `machineId`. */
export function startPlaced(machineId: number, name: string, dir: string, key: string, now = startTimes.now()) {
  starts.set(dir, { line: lineOf(machineId, key), name, step: null, since: now, got: 0, left: 0, told: 0 });
  machineStarts.moved(dir);
}

/** The turn runs, has ended, or is no longer that machine's. */
export const startOver = (dir: string) => void (starts.delete(dir) && machineStarts.moved(dir));

/** What its worker says of the turn's start: a step, or nothing once it is past it (and from a worker that can't say). */
export function startSaid(machineId: number, name: string, dir: string, key: string, said: unknown, now = startTimes.now()) {
  const step = stepOf(said);
  const s = starts.get(dir);
  if (!step) {
    if (s?.step) startOver(dir);
    return;
  }
  if (s?.step === step) return;
  if (!s) starts.set(dir, { line: lineOf(machineId, key), name, step, since: now, got: 0, left: 0, told: 0 });
  else Object.assign(s, { step, since: now });
  machineStarts.moved(dir);
}

/** A call of a sync on that machine began: until it ends, its line moves as its bytes do. */
export function syncCall(machineId: number, key: string, op: string, req: IncomingMessage, res: ServerResponse, now = startTimes.now()) {
  const at = lineOf(machineId, key);
  const line = lines.get(at) ?? { moved: now, git: false, calls: new Set() };
  lines.set(at, line);
  line.moved = now;
  line.git = op === 'worktree' || (op === 'pack' && line.git); // its commits come first, then it writes them out
  follow(line, req, res);
}

/** The turn's folder began to go there. */
export function folderSent(dir: string, req: IncomingMessage, res: ServerResponse) {
  const s = starts.get(dir);
  if (s) follow((s.folder = { moved: startTimes.now(), git: false, calls: new Set() }), req, res);
}

function follow(line: Line, req: IncomingMessage, res: ServerResponse) {
  const call = { req, res, bytes: bytesOf(req) };
  line.calls.add(call);
  res.once('close', () => {
    line.calls.delete(call);
    line.moved = startTimes.now();
  });
}

/** Files of a turn's start on their way: `bytes` in this call, `left` in those after it. */
export function filesSent(dir: string, bytes: number, left: unknown) {
  const s = starts.get(dir);
  if (!s) return;
  s.got = s.left ? s.got + bytes : bytes; // nothing was left: another folder begins
  s.left = typeof left === 'number' && left > 0 ? left : 0;
  const now = startTimes.now();
  if (now - s.told < TELL_MS) return;
  s.told = now;
  machineStarts.moved(dir);
}

/** Since when nothing has moved in a line, asked of its open calls: one still to be answered here is this server's wait, not the machine's. */
function movedAt(line: Line, now: number): number {
  for (const c of line.calls) {
    const bytes = bytesOf(c.req);
    if (bytes !== c.bytes || (c.req.complete && !c.res.headersSent)) line.moved = now;
    c.bytes = bytes;
  }
  return line.moved;
}

/** The step a turn's start is stuck on, or null: it moves, or is over. `heard`: when its machine was last heard from after a silence, as nothing before that counts. */
export function stuckStart(dir: string, heard: number, now = startTimes.now()): StartStep | null {
  const s = starts.get(dir);
  if (!s?.step) return null;
  const line = s.step === 'line' || s.step === 'files' ? lines.get(s.line) : s.step === 'folder' ? s.folder : undefined;
  const moved = Math.max(s.since, heard, line ? movedAt(line, now) : 0);
  const most = line?.git ? startTimes.worktree : s.step === 'box' || s.step === 'packages' ? startTimes.slow : startTimes.quiet;
  return now - moved >= most ? s.step : null;
}

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

/** A turn's working line while its machine has not started it, or null once it runs. From memory only (Runner.view). */
export function startLine(dir: string): string | null {
  const s = starts.get(dir);
  if (!s) return null;
  const doing = {
    folder: ' to start it',
    box: ': opening its container',
    line: ": copying another minion's files first",
    files: ': copying files',
    packages: ': installing packages',
    launch: ' to start it',
  };
  // The amount first: the chat's bar is cut on a phone at about 32 letters.
  if (s.step === 'files' && (s.left || s.got > 1e6)) return `Copied ${size(s.got)} of ${size(s.got + s.left)} to ${s.name}`;
  return `Waiting for ${s.name}${doing[s.step ?? 'folder']}`;
}

/** What a person reads of the step a start was stuck on: "it got stuck copying its files". */
const STUCK_ON: Record<StartStep, string> = {
  folder: 'fetching the turn',
  box: 'opening its container',
  line: "waiting for another minion's files to copy",
  files: 'copying its files',
  packages: 'installing its packages',
  launch: 'starting Claude',
};

export const stuckOn = (step: unknown) => STUCK_ON[stepOf(step) ?? 'launch'];

/** Set at start (server.ts): a machine that took a turn and could not start it gets no more until it proves it can (src/worker-join.ts). */
export const machineStarts = {
  failed: (_machineId: number, _step: StartStep): void => {},
  /** What startLine says of the turn in `dir` changed. */
  moved: (_dir: string): void => {},
};
