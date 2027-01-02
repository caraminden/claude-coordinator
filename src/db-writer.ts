// The server's database writes, on a worker thread of their own (#795). With WAL and synchronous=NORMAL a commit
// doesn't fsync, except the first after a checkpoint emptied the WAL: it starts the WAL over and fsyncs its header on
// the writer's thread. On the event loop that held every page and every minion's tool call for as long as perigee's
// disk stalled (14.3 s on a one-row write, #791). So the Store's void writes go to one worker with its own connection,
// in order, and the server's own connection only reads. A read waits a moment for writes still queued, so it sees
// them; a stalled disk only makes reads stale for as long as it lasts, never stops them.
// Most writes that return something stay on the server's thread, after the queue; the ones the server waited on most
// (ASYNC_WRITES) run on the worker too and resolve with their value (#1877, step 2 of #795).
// A worker that dies is started again with its queue (#3080): `pending` keeps each write until the worker says it ran.
import { existsSync, readlinkSync } from 'node:fs';
import type { StatementSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { Store, WRITER_BUSY_MS } from './db.ts';
import { eventsHome } from './events-db.ts';
import { hotReads } from './hot-reads.ts';
import { NotSaved, writes } from './http.ts';
import { busySource } from './settled.ts';
import { thrown } from './thrown.ts';

/** The Store's writes the worker runs: none returns a value its callers use, and every argument survives postMessage. */
export const WRITES = [
  'addAppRequest',
  'putContraptionTurn',
  'setAppRequestFiles',
  'setCabalName',
  'setCabalRed',
  'setCabalWidth',
  'updateCabalRow',
  'deleteCabalRow',
  'answerCabalAsk',
  'leaveCabal',
  'deleteCabalOf',
  'setProjectRepoDir',
  'setProjectUpstream',
  'setProjectInstructions',
  'setAppInstructions',
  'setPersonalInstructions',
  'setProjectSettings',
  'updateUser',
  'deleteUser',
  'putCredential',
  'failCredential',
  'deleteCredential',
  'finishOpenrouterCall',
  'setOpenrouterCallPath',
  'sweepOpenrouterCalls',
  'adoptOwnerless',
  'addMember',
  'removeMember',
  'putRepoCollaborator',
  'deleteRepoCollaborator',
  'updateContraption',
  'setContraptionUser',
  'setContraptionHidden',
  'putContraptionSession',
  'endContraptionTurn',
  'putTurnAudit',
  'keepApiSpend',
  'setTurnVerdict',
  'sweepTurnAudit',
  'deleteTurnAudit',
  'setProjectHidden',
  'setListOrder',
  'setSeenItems',
  'deleteProject',
  'setTicketDir',
  'deleteTicket',
  'updateTicketQuietly',
  'updateTicket',
  'addWaitRecord',
  'setLastActivity',
  'setEventData',
  'setArtifactPinned',
  'deleteCiFile',
  'publishCiFile',
  'recordApkPublish',
  'setSharedPin',
  'writeArtifactData',
  'setTicketPinned',
  'addGithubSeen',
  'addStepTimes',
  'addHealthEvent',
  'setSetting',
  'autoCheckpoint',
  'deleteSetting',
  'setSettings',
  'addRunnerLoad',
  'addRunnerLoads',
  'pruneRunnerLoad',
  'moveRunnerLoad',
  'meterBookFacts',
  'meterSaveReplay',
  'setMachineProjects',
  'noteMachine',
  'deleteMachine',
  'saveView',
  'setPushMuted',
  'setPushEverything',
  'setPushOnlyPinned',
  'deletePushSubscription',
  'savePushDevice',
  'deletePushDevice',
  'insertEvent',
  'putFates',
  'touch',
  'leaveTouched',
  'noteDigest',
  'addPick',
  'addContraptionError',
  'addContraptionRun',
  'addSafeguard',
  'addSlowMoments',
  'recordGrunts',
  'fillGrunts',
  'addHostSample',
  'addFlakeEvents',
  'updateFlakeFix',
  'usage.addCounts',
  'memory.putChunks',
  'props.backfillOther',
  'props.setBuild',
  'props.startStage',
  'props.joinEffort',
  'schedules.ran',
  'schedules.heldNote',
  'schedules.runSoon',
  'schedules.runAnyway',
  'schedules.hold',
  'memory.deleteTicket',
  'saveTimeLogExplain',
  'poolLook',
  'poolPrune',
  'poolWouldSave',
  'bookJobs',
  'booksSweep',
  'schedWouldSave',
  // The outbox's rows: decided here on the rows with the queue laid over them, written whole there (src/db/deliveries.ts, #3080).
  'putDeliveries',
  'pruneDeliveries',
  'runBatch',
];

/**
 * Writes whose callers await their value (each returns a Promise in the Store): on the worker, in order with the rest,
 * resolving with what the worker's run returned (#1877). They held the server's thread longest waiting for the queue
 * (Nov 24: 15.4 s in recordTurn). Their arguments and values survive postMessage.
 */
export const ASYNC_WRITES = [
  'recordTurn',
  'markSeen',
  'markUnread',
  'syncArtifacts',
  // App turns and tool calls (#3080).
  'setAppRequestWaiting',
  'setAppRequestProgress',
  'claimAppRequest',
  'endAppRequest',
  'addContraptionAsk',
  'linkContraptionAsk',
  'deleteContraptionSession',
  'bookOpenrouterCall',
  'addOutsideSpend',
  'props.write',
  'reviews.putRun',
  'reviews.putVerdict',
  // Making a minion, and passing a dismissed one's claims on (#3080).
  'addTicket',
  'claims.releaseHeldBy',
];

/** Writes that return a value: they run on the server's thread after the queue, and a write they make inside runs with them. */
export const VALUE_WRITES = [
  'takeUnfixed',
  'linkMachineVm',
  'ensureCabal',
  'addCabalRow',
  'joinCabal',
  'addCabalAsk',
  'addCabalLog',
  'createProject',
  'renameProject',
  'createUser',
  'createContraption',
  'createTicket',
  'putCiFile',
  'setPersonNote',
  'keepLastAction',
  'rewriteClaudeEvents',
  'backfillTurns',
  'addRelease',
  'addContraptionDeploy',
  'createMachine',
  'addMachineJob',
  'deleteView',
  'addFlakeFix',
  // CI numbers: the step-up check reads them back at once, so they never wait in the queue behind a stalled disk.
  'putCiNumbers',
  'addCiNumberStep',
  'pruneCiNumbers',
  // Machines and their jobs: the code reads a row back at once (a job's card, the slot, the go; the lend sent to the agent and
  // checked), so a read that gave up on the queue never acts on the state before (main red, Nov 21). Rare writes: none per beat.
  'updateMachine',
  'setMachineRole',
  'writeMachineRoles',
  // Join codes (Build 7 M2): a code is used and its row made in one request, and the panel reads how it went at once.
  'addMachineJoin',
  'takeMachineJoin',
  'setMachineJoined',
  'setMachineJoinRefused',
  'pruneMachineJoins',
  'updateMachineJob',
  'allowJobKind',
  'savePushSubscription',
  'pruneArtifacts',
  'props.registerKey',
  'props.registerValues',
  'props.review',
  'schedules.create',
  'schedules.update',
  'schedules.remove',
  'schedules.passPause',
  'reviews.create',
  'reviews.save',
  'reviews.restore',
  'importDeliveries',
];

/** The writes whose first statement writes the chat file, not the main one. */
const CHAT_WRITES = ['insertEvent', 'setEventData'];

/** The longest slice of a wait on the worker: after one that times out, it looks whether the thread is still there. */
const GONE_CHECK_MS = 100;

/** This thread's id to the kernel, 0 where /proc can't say (not Linux). */
function threadId() {
  try {
    return Number(readlinkSync('/proc/thread-self').split('/').pop());
  } catch {
    return 0;
  }
}

/** Mark the worker gone and wake everyone waiting on it: readers stop answering on their own. */
function markGone(shared: BigInt64Array) {
  Atomics.store(shared, 1, -1n);
  for (const i of [0, 1, 3]) Atomics.notify(shared, i);
}

/** What a write makes the server forget of its own caches: when it is sent, and again when it lands, since a read in
 * between caches what the file still holds. */
const FORGETS: Record<string, (store: Store, args: number[]) => void> = {
  deleteTicket: (store, [id]) => (store.forgetCards(), store.memory.forgetTicket(id)),
  setEventData: (store, [id]) => store.forgetCards(id),
  'memory.deleteTicket': (store, [id]) => store.memory.forgetTicket(id),
};

// A statement that writes, or a transaction: it waits for the whole queue, so the database never sees writes out of order.
const WRITE_SQL = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|ATTACH|DETACH|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b|^\s*PRAGMA\s+[\w.]+\s*=|^\s*WITH\b[\s\S]*\)\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;
/** How long a read waits for queued writes before it reads without them. */
export const READ_WAIT_MS = 50;
/** How long a write on the server's thread waits for the queue (it must come after it) before it is refused, at boot and shutdown. */
const DRAIN_MS = 30_000;
/** The same while the server answers people, and how long it waits for another connection's lock: every request waits with it (#3080). */
export const SERVING_DRAIN_MS = 2_000;
/** SQLITE_BUSY, or one of its extended codes: another connection holds the write lock. */
const lockHeld = (e: unknown) => ((e as { errcode?: number } | null)?.errcode ?? 0) % 256 === 5;
/** This many deaths in a row with no write done between them, and the worker is given up: writes run on the server's thread. */
const GIVE_UP_DEATHS = 4;
/** A write here that waits this long for the queue goes in the health log, named (#1495): the stall stacks stop short of it. */
export const SLOW_DRAIN_MS = 500;
/** At most one stale-read row in the health log per this long: a day-long stall stays far under the log's row cap. */
const STALE_NOTE_MS = 60_000;

type Stmt = Record<'run' | 'get' | 'all' | 'iterate', (...a: unknown[]) => unknown>;
type Methods = Record<string, (...args: unknown[]) => unknown>;
/** The object a write's name ('addDelivery', 'props.set') lives on, and its method name: looked up by name, so untyped. */
const owner = (store: Store, name: string) => {
  const methods = store as unknown as Record<string, Methods>;
  const dot = name.indexOf('.');
  return dot < 0 ? { obj: store as unknown as Methods, method: name } : { obj: methods[name.slice(0, dot)], method: name.slice(dot + 1) };
};

export type Writer = {
  /** Wait for every queued write, at most `ms`. True if they all ran. `what` names the waiting write in the slow-wait log. */
  drain(ms?: number, what?: string): boolean;
  /** From now on a write on the server's thread gives up after SERVING_DRAIN_MS, not 30 s; `false` (shutting down: nobody could try again) puts the long wait back. */
  serving(on?: boolean): void;
  /** Writes sent and not yet run. */
  queued(): number;
  /** Ms the server's thread has spent blocked waiting for the worker, all told: the one way a stalled write holds it. */
  waited(): number;
  /** Stop the worker for good: writes run on the store's connection again, and those still queued are lost. */
  stop(): Promise<number>;
  /** The worker as it is now, for tests that kill it: a death is followed by a new one, with the queue. */
  thread(): Worker;
  /** [0]: the last write run, [1]: the worker's state, [2]: the last write sent, [3]: steps closed, [4]: steps opened,
   * [5]: the worker's thread id. Reader threads wait on it (src/reader.ts). */
  shared: BigInt64Array;
};

/**
 * From now on the store's void writes (WRITES) run on a worker with its own connection, in the order they were called,
 * and return a promise of the write instead of nothing. Reads on the store's connection first wait up to READ_WAIT_MS
 * for writes still queued; writes there (VALUE_WRITES, and SQL run directly) wait for all of them. If the worker dies,
 * another takes its queue; if it can't start, or keeps dying, writes run on the store's connection again. Null for an in-memory store. `delayMs` holds every
 * write that long on the worker, for tests of a stalled disk; `drainMs` is how long a write here waits for the queue until `serving()`, and a response for its writes,
 * `readWaitMs` how long a read does, `staleNoteMs` how often a stale read is recorded (a test of what a read sees when the disk isn't stalled sets its "it hung" deadline: a loaded box takes over 50 ms now and then, #1656).
 */
export function writeOffThread(store: Store, { delayMs = 0, readyMs = 30_000, drainMs = DRAIN_MS, readWaitMs = READ_WAIT_MS, staleNoteMs = STALE_NOTE_MS } = {}): Writer | null {
  if (!store.statePath) return null;
  const db = store.db;
  let alive = true; // false once writes run on this thread for good
  let stopping = false; // stop() was called, or it never started: no other worker takes over
  let exiting = false;
  // [0]: the last write run, [1]: 1 once the worker is ready, 0 while one starts, -1 once it is gone, [2]: the last write sent,
  // [3]: the steps whose every write has run (the worker's), [4]: the steps this thread has opened, [5]: the worker's
  // thread id, [6]: 1 once the worker has begun a write of a step not yet closed, [7]: the last step this thread wrote in place in.
  const shared = new BigInt64Array(new SharedArrayBuffer(64));
  /** One worker thread. `end`: the last write it had run when another took over from it. */
  type Thread = { worker: Worker; end: number };
  const start = (): Thread => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { writer: { path: store.path, shared, delayMs } } });
    const t = { worker, end: 0 };
    worker.on('error', (err) => console.error(`DB write worker failed: ${thrown(err).stack ?? err}`));
    worker.on('message', answered);
    worker.once('exit', (code) => exited(t, code));
    worker.unref(); // after the listeners: adding one refs the worker again
    return t;
  };
  // Its start is a few ms of opening the file; waiting here keeps the boot's own writes in order.
  const until = Date.now() + readyMs;
  let thread = start();
  while (Atomics.load(shared, 1) === 0n && Date.now() < until) Atomics.wait(shared, 1, 0n, until - Date.now());
  if (Atomics.load(shared, 1) !== 1n) {
    console.error(`DB write worker didn't start within ${readyMs} ms: writes stay on the server's thread.`);
    alive = false;
    stopping = true;
    void thread.worker.terminate();
    return null;
  }

  let seq = 0;
  let stalled = 0; // a read gave up waiting for this write: later reads don't wait until it has run
  let limitMs = drainMs; // how long a write on this thread waits for the queue: `serving` shortens it
  let refusedTo = 0; // one gave up on the queue up to this write: the next ones are refused at once until it has run
  let lockSeen = false; // one gave up on another connection's lock, and the worker's try at it isn't queued yet
  let inline = 0; // inside a write on this thread: writes it makes run with it
  // Every write sent and not yet answered: what a new worker gets when one dies.
  const pending = new Map<number, { name: string; args: unknown[]; resolve: (value?: unknown) => void; reject: (e: Error) => void }>();
  // Responses waiting for their request's writes (#1244): each until the write numbered `seq` has run.
  const waiters = new Set<{ seq: number; done: () => void }>();
  const applied = () => Number(Atomics.load(shared, 0));
  // Stopped for good, before its 'exit' reaches this thread: a write sent to it now would be lost.
  const gone = () => !alive || (stopping && Atomics.load(shared, 1) === -1n);
  // A step is one run of this thread's code (#1628): each write commits alone, so a reader thread reads only where no
  // step is half written, between one step's last write and the next one's first (src/reader.ts, atWholeStep). Its
  // first write of any kind opens it, before anything commits; the worker closes it after the step's last write.
  let stepOpen = false;
  // `inPlace`: this thread writes it, so readers know the step may be half written (stepClean, src/reader.ts).
  const openStep = (inPlace = false) => {
    if (!alive) return;
    if (inPlace) Atomics.store(shared, 7, Atomics.load(shared, 4) + (stepOpen ? 0n : 1n));
    if (stepOpen) return;
    stepOpen = true;
    const n = Atomics.add(shared, 4, 1n) + 1n;
    queueMicrotask(() => {
      stepOpen = false;
      try {
        thread.worker.postMessage({ step: n });
      } catch {
        /* gone: readers stop waiting on steps once it is */
      }
    });
  };
  const unlist = busySource(() => (alive && seq > applied() ? [`${seq - applied()} queued DB writes`] : []));

  /** The writes' own functions, for a queue run on this thread. */
  const here = new Map<string, (args: unknown[]) => unknown>();
  let replaying = false; // running the queue here: what it runs waits for nothing
  const landed = () => {
    for (const w of waiters) if (!alive || applied() >= w.seq) w.done();
    hot.landed();
  };
  function answered({ seq: n, error, value }: { seq: number; error?: string; value?: unknown }) {
    const p = pending.get(n);
    pending.delete(n);
    if (p) FORGETS[p.name]?.(store, p.args as number[]);
    if (error) p?.reject(new Error(error));
    else p?.resolve(value);
    landed();
  }
  const runHere = (n: number) => {
    const p = pending.get(n)!;
    replaying = true;
    inline++;
    try {
      p.resolve(here.get(p.name)!(p.args));
    } catch (e) {
      console.error(`DB write ${p.name} failed: ${thrown(e).stack ?? e}`);
      p.reject(e as Error);
    } finally {
      inline--;
      replaying = false;
      pending.delete(n);
      Atomics.store(shared, 0, BigInt(n));
    }
  };
  let deaths = 0, // in a row, with no write run between them
    diedAt = -1;
  /**
   * The worker died (out of memory, a crash): another takes its queue, in order. The write it died on goes again, and if
   * that kills the next one too, it runs here. After GIVE_UP_DEATHS, or while the process exits, the whole queue runs here.
   * shortcut: a worker killed between a write's commit and saying so has it run twice (an insert with an id fails the
   * second time, a counter counts twice), and one whose arguments were changed since runs as they are now; upgrade when
   * db-writer-restarted rows show it dying at all often.
   */
  const revive = () => {
    const done = applied();
    thread.end = done;
    deaths = done > diedAt ? 1 : deaths + 1;
    const left = [...pending.keys()].filter((n) => n > done);
    const giveUp = exiting || deaths >= GIVE_UP_DEATHS;
    const rerun = giveUp ? left : deaths > 1 ? left.slice(0, 1) : [];
    if (rerun.length) exec(`PRAGMA busy_timeout = ${WRITER_BUSY_MS}`); // already answered for: they wait a lock out as the worker does
    for (const n of rerun) runHere(n);
    if (rerun.length) exec(`PRAGMA busy_timeout = ${lockMs}`);
    diedAt = applied();
    if (giveUp) return ended(`${left.length} queued writes run on the server's thread`);
    Atomics.store(shared, 5, 0n);
    Atomics.store(shared, 1, 0n);
    thread = start();
    for (const [n, { name, args }] of pending) if (n > diedAt) thread.worker.postMessage({ seq: n, name, args });
    // The steps those writes closed; one open now is closed by its own microtask.
    if (!stepOpen) thread.worker.postMessage({ step: Atomics.load(shared, 4) });
    const text = `the DB write worker died and was started again with its ${left.length} queued writes`;
    console.error(`${text}.`);
    try {
      void store.addHealthEvent('db-writer-restarted', Date.now(), null, text);
    } catch {
      /* the health log is best effort */
    }
    queueMicrotask(landed);
  };
  /** No worker any more: every write runs on this thread. */
  const ended = (why: string) => {
    markGone(shared);
    alive = false;
    unlist();
    hot.clear();
    landed();
    console.error(`DB write worker stopped (${why}): writes run on the server's thread again.`);
    try {
      store.addHealthEvent('db-writer-stopped', Date.now(), null, why);
    } catch {
      /* the health log is best effort */
    }
  };
  function exited(t: Thread, code: number) {
    if (alive && !stopping && t === thread) revive();
    // What it ran but never got to answer: terminate() and running out of memory drop its last messages.
    if (!stopping)
      for (const [n, p] of pending)
        if (n <= t.end) {
          pending.delete(n);
          if (ASYNC_WRITES.includes(p.name)) p.reject(new Error('saved, but the DB write worker died before it could answer'));
          else p.resolve();
        }
    if (!alive || !stopping) return;
    const lost = seq - applied();
    seq = applied();
    Atomics.store(shared, 2, BigInt(seq));
    for (const p of pending.values()) p.reject(new Error('the DB write worker stopped'));
    pending.clear();
    ended(`exit code ${code}, ${lost} queued writes lost`);
  }

  let waitedMs = 0;
  const waitFor = (target: number, ms: number) => {
    const t0 = performance.now();
    try {
      return waitUntil(target, ms);
    } finally {
      waitedMs += performance.now() - t0;
    }
  };
  const waitUntil = (target: number, ms: number) => {
    const until = Date.now() + ms;
    for (let done = applied(); done < target; done = applied()) {
      const left = until - Date.now();
      if (left <= 0) return false;
      if (Atomics.load(shared, 1) === -1n) {
        if (stopping) return false;
        revive(); // here: its 'exit' can't reach this thread while it waits
        continue;
      }
      if (Atomics.wait(shared, 0, BigInt(done), Math.min(left, GONE_CHECK_MS)) !== 'timed-out') continue;
      // A worker that ran out of memory wakes nobody, and its 'exit' can't reach this thread while it waits (#2130).
      const tid = Number(Atomics.load(shared, 5));
      if (tid && !existsSync(`/proc/self/task/${tid}`)) markGone(shared);
    }
    return true;
  };
  // Reads that went on past queued writes go in the health log (#1656, Cara 2026-11-22, "Count them first"): one row
  // per `staleNoteMs` at most, naming the read that gave up and counting the ones since the last row. An upper bound on
  // wrong answers: a read is counted whether or not the writes it passed touch what it reads.
  let staleAt = 0,
    staleMore = 0;
  let freshReads = 0; // inside one of src/hot-reads.ts's reads, which lay the queued writes over the file themselves
  const beforeRead = (sql?: string) => {
    if (freshReads || replaying) return;
    const target = seq,
      behind = target - applied();
    if (!alive || behind <= 0) return;
    if (stalled && applied() < stalled) return void staleMore++;
    if (waitFor(target, readWaitMs)) return void (stalled = 0);
    stalled = target;
    const now = Date.now();
    if (now - staleAt < staleNoteMs || inline || db.isTransaction) return void staleMore++;
    const text = `${sql ? `SQL ${sql.trim().replace(/\s+/g, ' ').slice(0, 60)}` : 'a response'} on the server's thread waited ${readWaitMs} ms for ${behind} queued writes and read without them; ${staleMore} more reads passed queued writes since the last record`;
    (staleAt = now), (staleMore = 0);
    try {
      void store.addHealthEvent('db-read-stale', now, null, text);
    } catch {
      /* best effort */
    }
  };
  const drain = (ms = drainMs, what = 'a drain') => {
    const t0 = Date.now(),
      target = seq,
      took = target - applied();
    const ok = !alive || waitFor(target, ms);
    const waited = Date.now() - t0;
    if (waited >= SLOW_DRAIN_MS) {
      const text = `${what} on the server's thread waited ${waited} ms for ${took} queued writes${ok ? '' : ' and gave up'}`;
      console.error(`DB write: ${text}.`);
      // Sent to the worker behind the writes it waited for, so it adds no wait; inside a write or transaction here it would run here.
      if (alive && !inline && !db.isTransaction)
        try {
          void store.addHealthEvent('db-write-wait', t0, null, text);
        } catch {
          /* best effort */
        }
    }
    return ok;
  };
  // After its own request's writes (landed, below), a response waits a moment for everyone else's, as a read does.
  writes.settle = () => beforeRead();
  // A response (but a GET's, http.ts `send`) waits for its own request's writes, however long they take, but off the event loop: a client's next
  // request (an invite link right after making the person) or a client reading the file itself finds them (#1244).
  writes.landed = (everyone = false) => {
    const own = everyone ? seq : (writes.request.getStore()?.seq ?? 0);
    if (!alive || applied() >= own) return null;
    return new Promise<boolean>((resolve) => {
      const w = { seq: own, done: (saved = true) => (clearTimeout(timer), waiters.delete(w), resolve(saved)) };
      const timer = setTimeout(() => {
        if (!everyone) console.error(`A response waited ${drainMs} ms for its request's DB writes, ${own - applied()} still queued.`);
        w.done(false);
      }, drainMs).unref();
      waiters.add(w);
    });
  };
  // A write here after a queue it can't wait out would land before writes made earlier: refuse it instead. If the
  // worker was stopped, the queue is lost anyway and its 'exit' puts writes back on this thread.
  const beforeWrite = (what: string) => {
    if (replaying || !alive) return;
    if (lockSeen) throw refused("another connection holds the database's write lock");
    if (applied() >= seq) return;
    if (applied() >= refusedTo && (drain(limitMs, what) || gone())) return;
    if (applied() >= refusedTo) refusedTo = seq;
    throw refused(`the write worker is still ${seq - applied()} writes behind`);
  };
  // Its words reach whoever asked for the write: nothing of it was saved.
  const refused = (why: string) => new NotSaved(503, `Not saved: the disk is slow right now. Try again in a moment. (DB write refused: ${why})`);
  let lockMs = 5000; // the store's own busy_timeout (src/db.ts)
  /** `f`, a write on this thread. Another connection's lock it can't wait out refuses it, and those after it until the worker has written. */
  const locking = <T>(f: () => T): T => {
    try {
      return f();
    } catch (e) {
      if (!lockHeld(e) || replaying || !alive) throw e;
      if (!lockSeen) {
        lockSeen = true;
        // Not now: inside a transaction here it would run here, into the same lock.
        setImmediate(() => {
          lockSeen = false;
          if (gone()) return;
          void store.addHealthEvent('db-write-wait', Date.now(), null, `a write on the server's thread waited ${lockMs} ms for another connection's write lock and gave up`);
          refusedTo = seq;
        });
      }
      throw refused("another connection holds the database's write lock");
    }
  };

  // A raw statement's wait names the code that ran it: 'SQL BEGIN' alone didn't say whose transaction waited 20.5 s (#1877).
  const sqlWhat = (sql: string) => {
    const at = new Error().stack
      ?.split('\n')
      .slice(3)
      .find((l) => !l.includes('db-writer.ts') && !l.includes('db-begin.ts'));
    const fn = at && /at (?:async )?([\w$.<>]+) \(/.exec(at)?.[1];
    return `SQL ${sql.trim().replace(/\s+/g, ' ').slice(0, 60)}${fn ? ` (in ${fn})` : ''}`;
  };
  // The store's connection: reads wait a moment for queued writes, and its own writes for all of them.
  const maxEvent = db.prepare('SELECT max(id) AS id FROM events');
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string, ...rest: never[]) => {
    const st = prepare(sql, ...rest) as StatementSync;
    const write = WRITE_SQL.test(sql);
    const before = write ? () => (notInBatch(sql), openStep(true), (lockSeen || applied() < seq) && beforeWrite(sqlWhat(sql))) : () => beforeRead(sql);
    for (const m of ['run', 'get', 'all', 'iterate'] as const) {
      const f = (st as Stmt)[m].bind(st);
      (st as Stmt)[m] = (...a: unknown[]) => {
        if (!db.isTransaction) before();
        return write ? locking(() => f(...a)) : f(...a);
      };
    }
    return st;
  }) as typeof db.prepare;
  const exec = db.exec.bind(db);
  db.exec = ((sql: string) => {
    if (!db.isTransaction && !inline) notInBatch(sql);
    openStep(true);
    if (!db.isTransaction && (lockSeen || applied() < seq)) beforeWrite(sqlWhat(sql));
    return locking(() => exec(sql));
  }) as typeof db.exec;

  // Ids for addEvent, handed out here so it can return its row at once: past every id already written, and every id
  // handed out (a deleted newest event's id isn't reused while the server runs).
  store.eventIds = { next: 0, floor: () => ((maxEvent.get() as { id: number | null }).id ?? 0) + 1 };

  // A minion by id, a setting by key and the open cards see what is queued, with no wait (#2404). A get-then-set of a
  // setting (merge goes, turn nonces) needs it too, or it would write back a list without the update before it.
  const hot = hotReads(store, {
    applied,
    live: () => !gone(),
    fresh: (read) => {
      freshReads++;
      try {
        return read();
      } finally {
        freshReads--;
      }
    },
  });

  // A transaction's writes, gathered while its code runs and sent as one (#3080): on this thread it held the server for as
  // long as the queue took. They are noted for the reads above at the number the batch will get, and again as it is sent.
  let batch: [string, unknown[]][] | null = null;
  const transaction = store.deliveryTransaction.bind(store) as <T>(fn: () => T) => T;
  store.deliveryTransaction = <T>(fn: () => T): T => {
    if (gone() || inline || db.isTransaction) return transaction(fn);
    if (batch) throw new Error('db-writer: a transaction inside another');
    const writes: [string, unknown[]][] = (batch = []);
    const back = hot.mark();
    let out: T;
    try {
      out = fn();
    } finally {
      batch = null;
      back();
    }
    if (writes.length) store.runBatch(writes);
    return out;
  };
  const notInBatch = (what: string) => {
    if (batch) throw new Error(`db-writer: ${what} writes on its own, so it can't be part of a transaction sent to the worker`);
  };

  for (const name of VALUE_WRITES) {
    const { obj, method } = owner(store, name);
    const f = obj[method];
    if (typeof f !== 'function') throw new Error(`db-writer: no ${name} to run on the server's thread`);
    obj[method] = function (this: unknown, ...args: unknown[]) {
      notInBatch(name);
      openStep(true);
      beforeWrite(name);
      inline++;
      // Only its synchronous part: memory.index awaits embeddings for minutes, and other writes meanwhile go to the worker.
      try {
        return f.apply(this, args);
      } finally {
        inline--;
      }
    };
  }
  for (const name of ASYNC_WRITES) {
    const { obj, method } = owner(store, name);
    const f = obj[method];
    if (typeof f !== 'function') throw new Error(`db-writer: no ${name} to send to the write worker`);
    here.set(name, (args) => f.apply(obj, args));
    obj[method] = function (this: unknown, ...args: unknown[]) {
      notInBatch(name);
      openStep();
      if (gone() || inline || db.isTransaction) return f.apply(this, args);
      const n = send(name, args);
      if (n === null) {
        beforeWrite(name);
        return f.apply(this, args);
      }
      hot.sent(n, name, args);
      return new Promise((resolve, reject) => pending.set(n, { name, args, resolve, reject }));
    };
  }
  // Post a write to the worker as the next in the queue; null if postMessage can't copy its arguments.
  const send = (name: string, args: unknown[]) => {
    const n = seq + 1;
    try {
      thread.worker.postMessage({ seq: n, name, args });
    } catch (e) {
      console.error(`DB write ${name} can't go to the write worker (${thrown(e).message ?? e}): run on the server's thread.`);
      return null;
    }
    seq = n;
    Atomics.store(shared, 2, BigInt(n));
    const req = writes.request.getStore();
    if (req && !req.done) req.seq = n;
    return n;
  };
  for (const name of WRITES) {
    const { obj, method } = owner(store, name);
    const f = obj[method];
    if (typeof f !== 'function') throw new Error(`db-writer: no ${name} to send to the write worker`);
    here.set(name, (args) => f.apply(obj, args));
    obj[method] = function (this: unknown, ...args: unknown[]) {
      openStep();
      // Inside a transaction or another write on this thread it runs with that, or the worker would wait on our lock.
      if (gone() || inline || db.isTransaction) return f.apply(this, args);
      if (batch) {
        batch.push([name, args]);
        hot.sent(seq + 1, name, args);
        return Promise.resolve();
      }
      const n = send(name, args);
      if (n === null) {
        // An argument postMessage can't copy: run it here, after the queue.
        beforeWrite(name);
        return f.apply(this, args);
      }
      hot.sent(n, name, args);
      // The server's connection must not checkpoint either while the checkpoint worker does (src/checkpoint.ts).
      if (name === 'autoCheckpoint') exec(`PRAGMA wal_autocheckpoint = ${args[0] ? 1000 : 0}`);
      FORGETS[name]?.(store, args as number[]);
      const p = new Promise<unknown>((resolve, reject) => pending.set(n, { name, args, resolve, reject }));
      p.catch(() => {
        /* logged by the worker; a caller that awaits sees it */
      });
      return p;
    };
  }

  // However the server stops, what it queued is written first (the worker runs until the process is gone), and
  // writes made later at exit (the runner-load samples, #791) run here.
  process.on('exit', () => {
    exiting = true;
    if (alive && !drain(10_000, 'the exit')) console.error(`DB write worker: ${seq - applied()} queued writes not written by exit.`);
    alive = false;
  });
  // Code that is already async waits for the queue here, off the event loop, before a write on this thread (#1877).
  store.allWritten = () => writes.landed?.(true) ?? null;
  console.log(`DB writes run on a worker thread (started in ${readyMs - (until - Date.now())} ms).`);
  const serving = (on = true) => {
    limitMs = on ? SERVING_DRAIN_MS : drainMs;
    lockMs = on ? SERVING_DRAIN_MS : WRITER_BUSY_MS;
    if (!on) (refusedTo = 0), (lockSeen = false); // each write waits for itself again
    exec(`PRAGMA busy_timeout = ${lockMs}`);
  };
  const stop = () => ((stopping = true), thread.worker.terminate());
  return { drain, serving, queued: () => seq - applied(), waited: () => waitedMs, stop, thread: () => thread.worker, shared };
}

if (!isMainThread && workerData?.writer) {
  const { path, shared, delayMs } = workerData.writer as { path: string; shared: BigInt64Array; delayMs: number };
  // Sooner than the server's handler, which can't run while that thread is blocked in a drain.
  process.on('exit', () => markGone(shared));
  const store = new Store(path, { writer: true });
  Atomics.store(shared, 5, BigInt(threadId()));
  Atomics.store(shared, 1, 1n);
  Atomics.notify(shared, 1);
  const pause = delayMs ? new Int32Array(new SharedArrayBuffer(4)) : null;
  // How long the write waited for another connection's write lock: a try with no busy wait first, so a free lock costs
  // two statements, and only a held one (SQLITE_BUSY) is waited out and timed. Lock first, then the write: what is left of a
  // slow write is time inside it, the disk. shortcut: a connection that takes the lock between the two is counted as writing.
  // Only the lock of the file it writes first: BEGIN IMMEDIATE took all three, so a blob being saved to state.db held every
  // write (#3080). A delete that matches nothing takes the lock.
  const chatFile = eventsHome(store.db) ?? 'main';
  const lockWait = (name: string) => {
    const take = `BEGIN; DELETE FROM ${CHAT_WRITES.includes(name) ? `${chatFile}.events` : 'main.projects'} WHERE 0; ROLLBACK;`;
    try {
      store.db.exec(`PRAGMA busy_timeout = 0; ${take}`);
      return 0;
    } catch {
      if (store.db.isTransaction) store.db.exec('ROLLBACK');
    } finally {
      store.db.exec(`PRAGMA busy_timeout = ${WRITER_BUSY_MS}`);
    }
    const t0 = performance.now();
    // However long: the write was queued and answered for, and giving up would lose it (#3080).
    for (let held = true; held; ) {
      try {
        store.db.exec(take);
        held = false;
      } catch (e) {
        held = lockHeld(e);
        if (store.db.isTransaction) store.db.exec('ROLLBACK');
      }
    }
    return Math.max(1, Math.round(performance.now() - t0));
  };
  const run = async ({ seq, name, args, step }: { seq: number; name: string; args: unknown[]; step?: bigint }) => {
    // Every write of the step was sent before this, so all of them have run.
    if (step) return (Atomics.store(shared, 6, 0n), Atomics.store(shared, 3, step), Atomics.notify(shared, 3));
    const t0 = performance.now();
    const locked = lockWait(name);
    // Only now: one still waiting for the lock has written nothing, so readers may read what was there before it.
    Atomics.store(shared, 6, 1n);
    if (pause) Atomics.wait(pause, 0, 0, delayMs);
    let error: string | undefined;
    let value: unknown;
    try {
      const { obj, method } = owner(store, name);
      // An ASYNC_WRITES method's body runs at once; awaiting it only unwraps the value.
      value = await obj[method](...args);
    } catch (e) {
      error = String(thrown(e).message ?? e);
      console.error(`DB write ${name} failed on the write worker: ${thrown(e).stack ?? e}`);
      try {
        store.addHealthEvent('db-write-error', Date.now(), null, `${name}: ${error}`.slice(0, 2000));
      } catch {
        /* the health log is best effort */
      }
    }
    const took = Math.round(performance.now() - t0);
    // Before it says the write ran: the server's thread, done waiting, would run into this one's lock.
    if (took >= SLOW_DRAIN_MS) {
      // Which setting, and how big: most slow rows were setSetting, and none said of what (#3080).
      const what = name === 'setSetting' ? `${name} ${args[0]} (${JSON.stringify(args[1])?.length ?? 0} characters)` : name;
      const text = `${what} took ${took} ms on the write worker: ${locked ? `${locked} ms waiting for another connection's write lock (SQLITE_BUSY)` : 'the write lock was free'}; ${took - locked} ms writing`;
      console.error(`DB write: ${text}.`);
      try {
        store.addHealthEvent('db-write-slow', Date.now(), null, text);
      } catch {
        /* the health log is best effort */
      }
    }
    Atomics.store(shared, 0, BigInt(seq));
    Atomics.notify(shared, 0);
    try {
      parentPort!.postMessage({ seq, error, value });
    } catch (e) {
      parentPort!.postMessage({ seq, error: `its value can't go back to the server's thread: ${thrown(e).message ?? e}` });
    }
  };
  // One at a time, in the order sent: the chain keeps an awaited value write's successor from starting before it ends.
  let chain: Promise<unknown> = Promise.resolve();
  parentPort!.on('message', (m) => {
    chain = chain.then(() => run(m)).catch((e) => console.error(`DB write worker: ${thrown(e).stack ?? e}`));
  });
}
