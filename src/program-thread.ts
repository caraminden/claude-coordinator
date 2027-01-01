// Where the server runs execFile (#3241): a thread of its own, and one more for the watchdog's ping. Node starts a
// program with vfork: the kernel holds the thread that asked until the new program is loaded, and on a busy box that
// load waited 0.7 to 2.5 s for disk and memory with the event loop held all the while ("D kernel_clone" in src/loop-
// lag.ts's lines). Only the asking thread is held, so here that is a worker. In any process or thread that didn't call
// startProgramThread (tools, tests, a reader thread, whose guards must go on refusing) execFile is Node's own. Programs
// read or written as they go (turns, sign-ins) still start on the event loop with Node's spawn.
import childProcess, { type ExecFileException } from 'node:child_process';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { busySource } from './settled.ts';

/** What a caller may ask for: only what can be sent to a thread, so no AbortSignal. Output is text. */
export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  killSignal?: NodeJS.Signals;
  encoding?: 'utf8';
  /** Written to the program's stdin, which then ends. */
  input?: string;
  /** 'ping' has a thread to itself: systemd's watchdog ping (src/sd-watchdog.ts), which must not wait behind other starts. */
  lane?: 'ping';
}
type Done = (err: ExecFileException | null, stdout: string, stderr: string) => void;
type Ask = { id: number; file: string; args: readonly string[]; opts: RunOptions };
/** An error crosses threads without the fields callers read (code, killed, signal), so they go beside its message. */
type Answer = { id: number; error: { message: string; fields: Partial<ExecFileException> } | null; stdout: string; stderr: string };
type Thread = { worker: Worker; waiting: Map<number, { file: string; done: Done }> };

let on = false;
const threads = new Map<RunOptions['lane'], Thread>();
let nextId = 1;
// A test server stopped with one still running would leave it behind (#3248).
busySource(() => [...threads.values()].flatMap((t) => [...t.waiting.values()].map(({ file }) => `running ${file}`)));

/** From here on this process's main thread starts its programs on the program thread. */
export function startProgramThread() {
  if (!isMainThread) return;
  on = true;
  for (const lane of [undefined, 'ping'] as const) threadFor(lane);
}
/** Back to starting them here, for a test's end. */
export async function stopProgramThread() {
  on = false;
  await Promise.all([...threads.values()].map((t) => t.worker.terminate()));
}

const failure = (message: string, fields: Partial<ExecFileException> = {}): ExecFileException => Object.assign(new Error(message), { cmd: '', ...fields });

function threadFor(lane: RunOptions['lane']): Thread {
  const up = threads.get(lane);
  if (up) return up;
  // It prints nothing. Its stdout piped into ours, the default, reads as a report still going out to tools/citadel-node.cjs.
  const worker = new Worker(new URL(import.meta.url), { workerData: { programs: true }, stdout: true });
  const t: Thread = { worker, waiting: new Map() };
  worker.on('message', ({ id, error, stdout, stderr }: Answer) => {
    const done = t.waiting.get(id)?.done;
    t.waiting.delete(id);
    if (!t.waiting.size) worker.unref(); // idle, it doesn't keep the process open
    done?.(error && failure(error.message, error.fields), stdout, stderr);
  });
  worker.on('error', (err) => console.error('Program thread failed:', err));
  // What it was running fails, and the next ask starts another.
  worker.once('exit', (code) => {
    if (threads.get(lane) === t) threads.delete(lane);
    for (const { done } of t.waiting.values()) done(failure(`the program thread stopped (exit code ${code})`), '', '');
  });
  worker.unref();
  threads.set(lane, t);
  return t;
}

/** Node's execFile on this thread, with `input`. */
function begin(file: string, args: readonly string[], { input, lane: _, ...opts }: RunOptions, done: Done) {
  const child = childProcess.execFile(file, args, opts, done);
  if (input === undefined) return;
  child.stdin?.on('error', () => {}); // it died first: its exit says why
  child.stdin?.end(input);
}

function execFileHere(file: string, args: readonly string[], opts: RunOptions, done: Done): void;
function execFileHere(file: string, args: readonly string[], done: Done): void;
function execFileHere(file: string, args: readonly string[], a: RunOptions | Done, b?: Done): void {
  const [opts, done] = typeof a === 'function' ? [{}, a] : [a, b!];
  if (!on || !isMainThread) return begin(file, args, opts, done);
  const { lane, ...rest } = opts;
  const t = threadFor(lane);
  const id = nextId++;
  // The thread's own process.env is a copy from when it started, so a program gets this thread's as it is now.
  t.worker.postMessage({ id, file, args, opts: { ...rest, env: { ...(opts.env ?? process.env) } } } satisfies Ask);
  t.waiting.set(id, { file, done });
  t.worker.ref();
}

/**
 * Node's execFile, for a program whose output comes back in one piece: the same options, callback and errors, and
 * promisify(execFile) gives { stdout, stderr }. It returns no child process; a caller that needs one (to write to it,
 * stop it or read as it goes) uses node:child_process.
 */
export const execFile = Object.assign(execFileHere, {
  [promisify.custom]: (file: string, args: readonly string[], opts: RunOptions = {}) => new Promise<{ stdout: string; stderr: string }>((ok, fail) => execFileHere(file, args, opts, (err, stdout, stderr) => (err ? fail(Object.assign(err, { stdout, stderr })) : ok({ stdout, stderr })))),
});

if (workerData?.programs)
  parentPort!.on('message', ({ id, file, args, opts }: Ask) => {
    const answer = (err: ExecFileException | null, stdout = '', stderr = '') => parentPort!.postMessage({ id, error: err && { message: err.message, fields: { ...err } }, stdout, stderr } satisfies Answer);
    try {
      begin(file, args, opts, answer);
    } catch (err) {
      answer(err as ExecFileException); // an argument Node won't take, such as one with a \0 in it
    }
  });
