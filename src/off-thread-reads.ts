/**
 * Reads that fetch thousands of rows scattered across events.db, run on a worker thread with its own read-only
 * connection (#2663): on the server's thread the scheme recap held everyone 5 s and a schedule's ship count 3 s when
 * the disk was slow. An in-memory database (tests) has no file a worker could open, so it reads on the caller's.
 */
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { type ClosedText, closedText, judgeRuns, reviewsSinceShip, stepRatio } from './chat-reads.ts';
import type { ContentBlock } from './claude-events.ts';
import { eventQueries } from './db/events.ts';
import { releaseQueries } from './db/releases.ts';
import type { Store } from './db.ts';
import { attachEventsIfThere } from './events-db.ts';
import { ideaRows, type IdeasAsk } from './idea-rows.ts';
import { replayPlan, type SavedPlan } from './history.ts';

/** Tokens summed: `rest` is fresh input and cache writes; `unknown` rows had no count. */
export type TokenSum = { output: number; cacheRead: number; rest: number; unknown: number };
export type TokenSums = { turns: TokenSum; grunts: TokenSum };

export type SendRow = { ticket: number; data: string; number: number | null; kind: string };

const reads = {
  /** Store.stepRatio, for the readout (#3156): hundreds of scattered pages across two tables. */
  stepRatio(db: DatabaseSync, { projectId, limits }: { projectId: number; limits: Parameters<typeof stepRatio>[2] }): number {
    return stepRatio(db, projectId, limits);
  },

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

  /** A whole chat as its answer's JSON text, for read_ticket: thousands of rows, so the text is made here too. */
  allEvents(db: DatabaseSync, { id }: { id: number }): string {
    return JSON.stringify(eventQueries.listEvents.call({ db } as Store, id));
  },

  /** What a minion said and was told, for read_minion: the newest `last`, and how many came before them. */
  readableEvents(db: DatabaseSync, { id, last }: { id: number; last: number }): { events: { kind: string; data: string }[]; skipped: number } {
    const rows = eventQueries.listEvents.call({ db } as Store, id);
    const events = rows.flatMap((e) => {
      const d = JSON.parse(e.data);
      const keep =
        e.kind === 'user_message'
          ? { author: d.author, text: d.text ?? '', ...(d.comment ? { comment: { about: d.comment.about } } : {}) }
          : e.kind === 'note' || e.kind === 'error'
            ? { text: d.text ?? '' }
            : e.kind === 'claude' && d.type === 'assistant' && !d.replaced && (d.message?.content ?? []).some((b: ContentBlock) => b.type === 'text' && b.text!.trim())
              ? { type: 'assistant', message: { content: d.message.content.filter((b: ContentBlock) => b.type === 'text') }, ...(d.parent_tool_use_id ? { parent_tool_use_id: d.parent_tool_use_id } : {}) }
              : e.kind === 'claude' && d.type === 'result'
                ? { type: 'result', is_error: !!d.is_error, ...(d.stop_reason ? { stop_reason: d.stop_reason } : {}) }
                : null;
      return keep ? [{ kind: e.kind, data: JSON.stringify(keep) }] : [];
    });
    return { events: events.slice(-last), skipped: Math.max(events.length - last, 0) };
  },

  /** What the minion index keeps of each closed minion, or why its chat couldn't be read. */
  closedTexts(db: DatabaseSync, { ids }: { ids: number[] }): (ClosedText | string)[] {
    return ids.map((id) => {
      try {
        return closedText(db, id);
      } catch (e) {
        return (e as Error).message;
      }
    });
  },

  /** The Ideas ledger's rows as JSON (src/idea-rows.ts): thousands, each with its links looked up. */
  ideaRows(db: DatabaseSync, ask: IdeasAsk): string {
    return ideaRows(db, ask);
  },

  /**
   * The Send messages of a scheme past event `after`, up to the newest, `top` (src/ideas.ts keeps them between passes).
   * `after` past the newest means the newest were deleted and their ids may come back: `from` 0 says read afresh.
   */
  sends(db: DatabaseSync, { projectId, after }: { projectId: number; after: number }): { from: number; top: number; rows: SendRow[] } {
    // On the primary key, one row: MIN and MAX in one query scan the table (eventIdAt).
    const top = (db.prepare('SELECT id FROM events ORDER BY id DESC LIMIT 1').get() as { id: number } | undefined)?.id ?? 0;
    const from = after > top ? 0 : after;
    // CROSS JOIN keeps events first, on events_asks: from tickets, it read every event of the scheme's minions to check its kind.
    const rows = db
      .prepare(`SELECT t.id AS ticket, e.data, t.number, t.kind FROM events e CROSS JOIN tickets t ON t.id = e.ticket_id
      WHERE e.kind = 'user_message' AND e.id > ? AND e.id <= ? AND t.project_id = ? AND e.data LIKE '%Picks on %' ORDER BY e.id`)
      .all(from, top, projectId) as SendRow[];
    return { from, top, rows };
  },

  /** The reviews a ship is checked against (reviewRefusal, src/review-gate.ts). */
  reviewsSinceShip(db: DatabaseSync, { id }: { id: number }): ReturnType<typeof reviewsSinceShip> {
    return reviewsSinceShip({ db }, id);
  },

  /** The judges a card or a reply is checked against (src/judge-gate.ts). */
  judgeRuns(db: DatabaseSync, { ticket }: { ticket: Parameters<typeof judgeRuns>[1] }): ReturnType<typeof judgeRuns> {
    return judgeRuns({ db }, ticket);
  },

  /**
   * What a payer's turns used on `accounts` in each window [since, until), main turns and their Grunts apart (#3254). A
   * Grunt counts once, in the window of the turn that started it. An API key's, Codex's and Gemini's turns have no such account.
   */
  accountTokens(db: DatabaseSync, { payer, windows }: { payer: number | null; windows: { accounts: number[]; since: number; until: number }[] }): TokenSums[] {
    const sums = (t: string) => `coalesce(sum(${t}.output_tokens), 0) AS output, coalesce(sum(${t}.cache_read_tokens), 0) AS cacheRead,
        coalesce(sum(${t}.input_tokens), 0) + coalesce(sum(${t}.cache_write_tokens), 0) AS rest, count(*) - count(${t}.input_tokens) AS unknown`;
    // Keepalive pings keep no account: they count under the first, as in accountSpend.
    const where = `t.payer IS ? AND t.ended_at >= ? AND t.ended_at < ? AND coalesce(t.account, iif(t.keepalive, 1, NULL)) IN (SELECT value FROM json_each(?))`;
    const turns = db.prepare(`SELECT ${sums('t')} FROM turns t WHERE ${where}`);
    const grunts = db.prepare(`SELECT ${sums('g')} FROM turns t JOIN turn_grunts g ON g.turn_id = t.id WHERE ${where}`);
    return windows.map(({ accounts, since, until }) => {
      const args = [payer, since, until, JSON.stringify(accounts)] as const;
      return { turns: turns.get(...args) as TokenSum, grunts: grunts.get(...args) as TokenSum };
    });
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
