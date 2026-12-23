// The one thread that walks folders and looks for scheme icons (#2892). Through node:fs/promises each folder and file
// was a trip through Node's shared thread pool (4 threads, normal priority, for the whole process): the Files list made
// 4,289 of them and the scheme list 71, each one waiting its turn for a core on a busy box, and every answer's gzip
// queued behind them. Here a whole walk is one message, read with plain synchronous calls (src/file-jobs.ts).
import { Worker } from 'node:worker_threads';
import type { FileJobs } from './file-jobs.ts';

type Waiting = { resolve: (value: never) => void; reject: (err: Error) => void };
type Thread = { worker: Worker; waiting: Map<number, Waiting> };
let thread: Thread | null = null;
let nextId = 1;

function start(): Thread {
  // It prints nothing. Its stdout piped into ours, the default, reads as a report still going out to tools/citadel-node.cjs.
  const worker = new Worker(new URL('./file-jobs.ts', import.meta.url), { workerData: { fileJobs: true }, stdout: true });
  const t: Thread = { worker, waiting: new Map() };
  t.worker.on('message', ({ id, value, error }: { id: number; value?: never; error?: string }) => {
    const w = t.waiting.get(id);
    t.waiting.delete(id);
    if (!t.waiting.size) t.worker.unref(); // idle, it doesn't keep the process open
    if (error !== undefined) w?.reject(new Error(error));
    else w?.resolve(value as never);
  });
  t.worker.on('error', (err) => console.error('File thread failed:', err));
  // What it was asked fails, and the next ask starts another.
  t.worker.once('exit', (code) => {
    if (thread === t) thread = null;
    for (const w of t.waiting.values()) w.reject(new Error(`the file thread stopped (exit code ${code})`));
  });
  return t;
}

/** Run one of src/file-jobs.ts's jobs on the file thread. */
export function onFileThread<K extends keyof FileJobs>(name: K, ...args: Parameters<FileJobs[K]>): Promise<Awaited<ReturnType<FileJobs[K]>>> {
  const t = (thread ??= start());
  const id = nextId++;
  return new Promise((resolve, reject) => {
    t.waiting.set(id, { resolve: resolve as Waiting['resolve'], reject });
    t.worker.ref();
    t.worker.postMessage({ id, name, args });
  });
}
