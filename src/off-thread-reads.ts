/**
 * Reads that fetch thousands of rows scattered across events.db, run on a worker thread with its own read-only
 * connection (#2663): on the server's thread the scheme recap held everyone 5 s and a schedule's ship count 3 s when
 * the disk was slow. An in-memory database (tests) has no file a worker could open, so it reads on the caller's.
 */
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { eventQueries } from './db/events.ts';
import { releaseQueries } from './db/releases.ts';
import type { Store } from './db.ts';
import { attachEventsIfThere } from './events-db.ts';
import { replayPlan, type SavedPlan } from './history.ts';

const reads = {
  /** When `name` last wrote or clicked in a scheme, from its events, or 0 for never. */
  lastActed(db: DatabaseSync, { name, projectId }: { name: string; projectId: number }): number {
    const { since } = db
      .prepare(`
      SELECT MAX(e.created_at) AS since FROM events e INDEXED BY events_ticket_kind JOIN tickets t ON t.id = e.ticket_id
      WHERE t.project_id = ? AND e.kind IN ('user_message', 'approval_result') AND (
        (e.kind = 'user_message' AND json_extract(e.data, '$.author') = ?)
        OR (e.kind = 'approval_result' AND json_extract(e.data, '$.by') = ?))`)
      .get(projectId, name, name) as { since: number | null };
    return since ?? 0;
  },

  /** How many turns each of a scheme's threads has finished since `since`: it reads every Claude event since. */
  turnsSince(db: DatabaseSync, { projectId, since }: { projectId: number; since: number }): Record<number, number> {
    // Event ids grow with time, so start after the last turn that ended by `since` (turns_ended finds it): the index skips everything older.
    const before = db.prepare('SELECT event_id FROM turns WHERE ended_at <= ? AND event_id IS NOT NULL ORDER BY ended_at DESC LIMIT 1').get(since) as { event_id: number } | undefined;
    const rows = db
      .prepare(`
      SELECT e.ticket_id, COUNT(*) AS n FROM events e INDEXED BY events_ticket_kind JOIN tickets t ON t.id = e.ticket_id
      WHERE t.project_id = ? AND e.kind = 'claude' AND e.id > ? AND e.created_at > ? AND json_extract(e.data, '$.type') = 'result'
      GROUP BY e.ticket_id`)
      .all(projectId, before?.event_id ?? 0, since) as { ticket_id: number; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.ticket_id, r.n]));
  },

  /**
   * Minions with a "Shipped <commit>" note since `since`, in one scheme or (null) every scheme, each once, since a busy
   * minion's follow-ups post several. A merge into a build branch ("Merged …") and a ship whose push failed don't count.
   */
  shipCount(db: DatabaseSync, { since, projectId }: { since: number; projectId: number | null }): number {
    // The first event id of the window (Store.eventIdAt), so only its notes are read.
    const first = eventQueries.eventIdAt.call({ db } as Store, since);
    const scope = projectId === null ? '' : 'AND t.project_id = ?';
    const args = projectId === null ? [] : [projectId];
    return Number(
      (
        db
          .prepare(`SELECT COUNT(DISTINCT e.ticket_id) AS n FROM events e JOIN tickets t ON t.id = e.ticket_id WHERE e.id >= ? AND e.created_at > ? AND e.kind = 'note'
      AND e.data LIKE '{"text":"Shipped %' AND e.data NOT LIKE '%not pushed to origin: the push failed.%' ${scope}`)
          .get(first, since, ...args) as { n: number }
      ).n,
    );
  },

  /** Store.shipNotesSince, for shipRisk (#2869). */
  shipNotesSince(db: DatabaseSync, { since }: { since: number }): ReturnType<Store['shipNotesSince']> {
    return releaseQueries.shipNotesSince.call({ db, eventIdAt: eventQueries.eventIdAt } as Store, since);
  },

  /** The most each agent's pool folder held each day from `since` on (friends' PCs F3's default disk cap, #2528), for CiLoad.readPeaks. */
  poolPeaks(db: DatabaseSync, { since }: { since: number }): { machine_id: number; os: string; day: number; bytes: number }[] {
    return db.prepare("SELECT machine_id, json_extract(data, '$.os') AS os, at / 86400000 AS day, max(json_extract(data, '$.pool_bytes')) AS bytes FROM runner_load WHERE at >= ? AND json_extract(data, '$.pool_bytes') IS NOT NULL GROUP BY 1, 2, 3").all(since) as {
      machine_id: number;
      os: string;
      day: number;
      bytes: number;
    }[];
  },

  /** Minions' task lists replayed from all their events, for rebuildPlans (src/turn-progress.ts). */
  plans(db: DatabaseSync, { ids }: { ids: number[] }): { id: number; saved: SavedPlan }[] {
    const store = { db, planEvents: eventQueries.planEvents } as Store;
    return ids.map((id) => ({ id, saved: replayPlan(store, id) }));
  },
};

type Reads = typeof reads;
type Job = { name: keyof Reads; path: string; args: unknown };

const run = (db: DatabaseSync, name: keyof Reads, args: unknown) => (reads[name] as (db: DatabaseSync, args: unknown) => unknown)(db, args);

/** One of the reads above, off the server's thread. `db` is the caller's connection, used only when it has no file. */
export async function readOff<K extends keyof Reads>(db: DatabaseSync, name: K, args: Parameters<Reads[K]>[1]): Promise<ReturnType<Reads[K]>> {
  const path = db.location();
  if (!path) return run(db, name, args) as ReturnType<Reads[K]>;
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { offThreadRead: { name, path, args } satisfies Job } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`the ${name} worker stopped (exit code ${code}) before it finished`)));
  });
}

if (!isMainThread && workerData?.offThreadRead) {
  const { name, path, args } = workerData.offThreadRead as Job;
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  attachEventsIfThere(db, path);
  try {
    parentPort!.postMessage(run(db, name, args));
  } finally {
    db.close();
  }
}
