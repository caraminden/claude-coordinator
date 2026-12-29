// Keeps coordinator.db and its -wal in the box's memory (#1560). perigee evicts file cache from the server's group even with
// gigabytes free, so the server's one thread spent 8 to 9% of its time waiting for database pages to come off disk (#1537).
// Measured there: a file read once was 5% in memory 16 s later; re-read every 5 s it stayed at 100%, every 15 s it did not.
// So a worker thread reads both files end to end every WARM_MS, never on the event loop.
//
// events.db is several GB, too big to keep whole, so on a timer of its own the worker asks SQLite for the part the server's
// thread reads all day (ChatWarmer, #3075): what people, notes and cards said in every open minion's chat, and its newest events.
//
// It limits itself: a pass that read at under SLOW_MB_S means the pages were coming off disk. After SLOW_PASSES of those in a row
// it waits BACKOFF_MS before the next pass (and counts that), so it can't become the box's top disk reader. One pass at a time:
// a pass longer than the period just delays the next, nothing queues.
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import type { Store } from './db.ts';
import { attachEventsIfThere } from './events-db.ts';
import { thrown } from './thrown.ts';

export const WARM_MS = 5000;
export const SLOW_MB_S = 200;
export const SLOW_PASSES = 3;
export const BACKOFF_MS = 30_000;
/** A pass smaller than this says nothing about the disk's speed: it is not counted as slow. */
export const MIN_MB_FOR_SPEED = 8;
export const WARMER_SETTING = 'db-warmer';
/** The newest events it keeps of an open chat, whatever their kind: opening it reads 200 and back to where that turn began (src/history.ts). */
export const RECENT_EVENTS = 400;
/** And of a Taskmaster's: the backup page looks through them for the last 200 things said. */
export const RECENT_OF_TASKMASTER = 3000;
/** Each scheme's newest cards, on open minions or closed: Store.recentCards reads them and their answers as a card is posted. */
const RECENT_CARDS = 200;
/** A chat log pass this long is logged: its pages were coming off a slow disk. */
const SLOW_CHAT_MS = 10_000;
const CHUNK = 1 << 20;

/** The last pass; backoffs counts since the server started. The Status page's sample stores the first three. */
export interface WarmStats {
  ms: number;
  mb: number;
  backoffs: number;
  /** The chat log's last pass (ChatWarmer): how long it took and how many events it read. */
  chat_ms: number;
  chat_rows: number;
}

/** Reads `fd` to its end, `chunk` bytes at a time into `buf`; the bytes read. */
export function readThrough(fd: number, buf: Buffer): number {
  let pos = 0;
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) return pos;
    pos += n;
  }
}

/** Decides the wait after a pass: tracks passes in a row that were slower than SLOW_MB_S, and says when to back off. */
export class Pacer {
  private slow = 0;
  /** Returns the ms to wait before the next pass, and whether this pass began a backoff. */
  after(mb: number, ms: number, everyMs = WARM_MS): { wait: number; backoff: boolean } {
    const speed = (mb / Math.max(ms, 0.001)) * 1000;
    if (mb >= MIN_MB_FOR_SPEED && speed < SLOW_MB_S) this.slow++;
    else this.slow = 0;
    if (this.slow >= SLOW_PASSES) {
      this.slow = 0;
      return { wait: BACKOFF_MS, backoff: true };
    }
    return { wait: Math.max(0, everyMs - ms), backoff: false };
  }
}

/**
 * Reads through SQLite the chat log's pages that reads on the server's thread touch, so none of those waits for the disk
 * (#3075: finding the open cards, or one card's answer, held everyone up to 7.7 s). For the 173 open chats that was 27,000
 * rows of 17 MB and their newest events, 55 MB (Dec 29); a chat's older Claude events, nearly all of the file, are left out.
 */
export class ChatWarmer {
  private db: DatabaseSync;
  private hasState: boolean;
  constructor(path: string, statePath: string) {
    this.db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    attachEventsIfThere(this.db, path);
    this.hasState = existsSync(statePath);
    if (this.hasState) this.db.prepare('ATTACH DATABASE ? AS state').run(statePath);
    // No cache of its own: a page it already held would not be read again, and the box would drop it from memory.
    for (const { name } of this.db.prepare('PRAGMA database_list').all() as { name: string }[]) this.db.exec(`PRAGMA "${name}".cache_size = 0`);
  }

  /**
   * One pass; the events read. A statement per chat, so no read holds a snapshot (and the WAL's reset) for long, and the
   * thread's other timer gets its turn between two of them: a slow disk here never makes the database's own pass late.
   */
  async pass(): Promise<number> {
    const count = (sql: string, ...args: number[]) => Number((this.db.prepare(sql).get(...args) as { n: number }).n);
    let rows = 0;
    // length() of a text reads all of it, its overflow pages too.
    for (const { id, kind } of this.db.prepare("SELECT id, kind FROM tickets WHERE status != 'closed'").all() as { id: number; kind: string }[]) {
      rows += count("SELECT COUNT(length(data)) AS n FROM events INDEXED BY events_ticket_kind WHERE ticket_id = ? AND kind != 'claude'", id);
      count('SELECT COUNT(*) AS n FROM events INDEXED BY events_ticket WHERE ticket_id = ?', id);
      count('SELECT COUNT(length(data)) AS n FROM (SELECT data FROM events INDEXED BY events_ticket WHERE ticket_id = ? ORDER BY id DESC LIMIT ?)', id, kind === 'coordinator' ? RECENT_OF_TASKMASTER : RECENT_EVENTS);
      await setImmediate();
    }
    const asked = this.db
      .prepare(`SELECT DISTINCT id FROM (SELECT e.ticket_id AS id, ROW_NUMBER() OVER (PARTITION BY t.project_id ORDER BY e.id DESC) AS n
        FROM events e INDEXED BY events_cards JOIN tickets t ON t.id = e.ticket_id WHERE e.kind IN ('question', 'plan', 'approval')) WHERE n <= ?`)
      .all(RECENT_CARDS) as { id: number }[];
    for (const { id } of asked) {
      count("SELECT COUNT(length(data)) AS n FROM events INDEXED BY events_ticket_kind WHERE ticket_id = ? AND kind IN ('user_message', 'question', 'plan', 'approval', 'approval_result')", id);
      await setImmediate();
    }
    // Which session files are saved, looked up as a turn starts and ends. Never the files themselves, up to 60 MB each.
    if (this.hasState) count("SELECT COUNT(mtime) AS n FROM state.claude_state INDEXED BY claude_state_owner WHERE ticket_id IS NULL OR ticket_id IN (SELECT id FROM tickets WHERE status != 'closed')");
    return rows;
  }
}

export interface Warmer {
  worker: Worker;
  stats: () => WarmStats;
  stop: () => void;
}

/**
 * Starts the warmer for the store's database. The `db-warmer` setting (false turns it off, no restart: a timer here carries it to the
 * worker every 5 s). Null for an in-memory store.
 */
export function warmDatabase(store: Store, everyMs = WARM_MS, settingMs = 5000): Warmer | null {
  if (!store.statePath) return null;
  // [last pass ms, last pass MB, backoffs, the chat log's last pass ms, its rows]; and one flag, 1 = on.
  const shared = new Float64Array(new SharedArrayBuffer(8 * 5));
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), { workerData: { warm: { path: store.path, statePath: store.statePath, everyMs, shared, flag } }, trackUnmanagedFds: false });
  worker.unref();
  const apply = () => {
    try {
      Atomics.store(flag, 0, store.getSetting<boolean>(WARMER_SETTING) === false ? 0 : 1);
    } catch {
      /* keep the last value */
    }
  };
  apply();
  const timer = setInterval(apply, settingMs);
  timer.unref();
  worker.on('error', (err: unknown) => console.error(`Database warmer failed: ${thrown(err).message ?? err}`));
  worker.once('exit', () => clearInterval(timer));
  return {
    worker,
    stats: () => ({ ms: shared[0], mb: shared[1], backoffs: shared[2], chat_ms: shared[3], chat_rows: shared[4] }),
    stop: () => {
      clearInterval(timer);
      void worker.terminate();
    },
  };
}

if (!isMainThread && workerData?.warm) {
  const { path, statePath, everyMs, shared, flag } = workerData.warm as { path: string; statePath: string; everyMs: number; shared: Float64Array; flag: Int32Array };
  const buf = Buffer.allocUnsafe(CHUNK);
  // The database's own fd is opened once and never closed: closing any fd on a file drops the process's SQLite locks on it (#860).
  // The Worker is made with trackUnmanagedFds: false, so even this worker's exit leaves it open.
  // The -wal takes none, so it is opened afresh each pass (a checkpoint can restart it).
  let dbFd: number | null = null;
  const pacer = new Pacer();
  const pass = () => {
    const t0 = performance.now();
    let bytes = 0;
    try {
      dbFd ??= openSync(path, 'r');
      bytes += readThrough(dbFd, buf);
    } catch (err) {
      if (thrown(err).code !== 'ENOENT') console.error(`Database warmer: reading the database: ${thrown(err).message ?? err}`);
    }
    try {
      const fd = openSync(`${path}-wal`, 'r');
      try {
        bytes += readThrough(fd, buf);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if (thrown(err).code !== 'ENOENT') console.error(`Database warmer: reading the WAL: ${thrown(err).message ?? err}`);
    }
    return { bytes, ms: performance.now() - t0 };
  };
  let chat: ChatWarmer | null = null;
  // On its own timer: a backoff is about the database's 500 MB, so it never holds this small share up. It reads at most half the time.
  const chatLoop = async () => {
    const t0 = performance.now();
    let rows = 0;
    try {
      if (Atomics.load(flag, 0) === 1) rows = await (chat ??= new ChatWarmer(path, statePath)).pass();
    } catch (err) {
      console.error(`Database warmer: reading the chat log: ${thrown(err).message ?? err}`);
    }
    const ms = performance.now() - t0;
    shared[3] = rows && Math.round(ms * 10) / 10; // off or failed: 0
    shared[4] = rows;
    if (ms > SLOW_CHAT_MS) console.warn(`Database warmer: reading the chat log took ${Math.round(ms / 1000)} s`);
    setTimeout(() => void chatLoop(), Math.max(ms, everyMs - ms));
  };
  const loop = () => {
    let wait = everyMs;
    if (Atomics.load(flag, 0) !== 1) {
      shared[0] = 0;
      shared[1] = 0; // off: no stale pass for the Status page to show
    } else {
      const { bytes, ms } = pass();
      const mb = bytes / 1048576;
      const p = pacer.after(mb, ms, everyMs);
      shared[0] = Math.round(ms * 10) / 10;
      shared[1] = Math.round(mb * 10) / 10;
      if (p.backoff) shared[2]++;
      wait = p.wait;
    }
    setTimeout(loop, wait);
  };
  loop();
  void chatLoop();
}
