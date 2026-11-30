// The books' queries (Plot 13 S0): the rows and the one write, bookRows, are src/books.ts.
import type { Store } from '../db.ts';
import { type BookRow, bookRows, type SchedJob, type SchedKind } from '../books.ts';
import type { Would } from '../sched-watch.ts';

export const schedJobQueries = {
  /** The placers' news (bookRows), on the writer. */
  bookJobs(this: Store, rows: BookRow[]) {
    bookRows(this.db, rows);
  },
  /**
   * End the open rows of a kind that aren't in `keep` (keys): what a restart cut. A turn's line knows, once its boot's
   * re-attached turns are in, which of its rows still run or wait; a screen session's stream never outlives the server.
   */
  booksSweep(this: Store, kind: SchedKind, keep: string[], at: number) {
    this.db.prepare(`UPDATE sched_jobs SET ended_at = ?, outcome = COALESCE(outcome, 'lost') WHERE kind = ? AND ended_at IS NULL AND key NOT IN (SELECT value FROM json_each(?))`).run(at, kind, JSON.stringify(keep));
  },
  /** A minion's newest open row of a kind that started: the turn a restart re-attaches (a turn of its that waits has a row too). */
  openJobKey(this: Store, kind: SchedKind, ticketId: number): string | null {
    return (this.db.prepare('SELECT key FROM sched_jobs WHERE kind = ? AND ticket_id = ? AND ended_at IS NULL AND started_at IS NOT NULL ORDER BY asked_at DESC LIMIT 1').get(kind, ticketId) as { key: string } | undefined)?.key ?? null;
  },
  schedJob(this: Store, kind: SchedKind, key: string): SchedJob | undefined {
    return this.db.prepare('SELECT * FROM sched_jobs WHERE kind = ? AND key = ?').get(kind, key) as SchedJob | undefined;
  },
  /** Rows asked since `since`, oldest first, at most `limit`: the Jobs page's and the scheduler's read. */
  schedJobs(this: Store, where: { since?: number; kind?: SchedKind; open?: boolean } = {}, limit = 1000): SchedJob[] {
    const conds = ['asked_at >= ?'];
    const args: (number | string)[] = [where.since ?? 0];
    if (where.kind) conds.push('kind = ?'), args.push(where.kind);
    if (where.open) conds.push('ended_at IS NULL');
    return this.db.prepare(`SELECT * FROM sched_jobs WHERE ${conds.join(' AND ')} ORDER BY asked_at, id LIMIT ?`).all(...args, limit) as SchedJob[];
  },
  /** The watching scheduler's answers (Plot 13 S1, src/sched-watch.ts), on the writer: one per job, its first kept. */
  schedWouldSave(this: Store, rows: Would[]) {
    const stmt = this.db.prepare('INSERT OR IGNORE INTO sched_would (kind, key, at, state, place, why, rung, line, size, measured) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    this.db.exec('BEGIN');
    try {
      for (const r of rows) stmt.run(r.kind, r.key, r.at, r.state, r.place, r.why, r.rung, r.line, r.size, r.measured);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  },
  schedWould(this: Store, kind: SchedKind, key: string): Would | undefined {
    return this.db.prepare('SELECT * FROM sched_would WHERE kind = ? AND key = ?').get(kind, key) as Would | undefined;
  },
  /** Rows asked from `since` to `until` that the watching scheduler has no answer for yet, oldest first. */
  schedUnwatched(this: Store, since: number, until: number, limit: number): SchedJob[] {
    return this.db.prepare('SELECT j.* FROM sched_jobs j WHERE j.asked_at >= ? AND j.asked_at <= ? AND NOT EXISTS (SELECT 1 FROM sched_would w WHERE w.kind = j.kind AND w.key = j.key) ORDER BY j.asked_at, j.id LIMIT ?').all(since, until, limit) as SchedJob[];
  },
  /** Rows asked by `t` and not ended by it: what ran and what waited then. */
  schedAt(this: Store, t: number): SchedJob[] {
    return this.db.prepare('SELECT * FROM sched_jobs WHERE ended_at IS NULL AND asked_at <= ? UNION ALL SELECT * FROM sched_jobs WHERE ended_at > ? AND asked_at <= ?').all(t, t, t) as SchedJob[];
  },
  /** Rows that ended since `since` with a measure, newest first: what each kind key's size is learned from. */
  schedMeasured(this: Store, since: number): Pick<SchedJob, 'kind' | 'project_id' | 'label' | 'cores'>[] {
    return this.db.prepare('SELECT kind, project_id, label, cores FROM sched_jobs WHERE ended_at >= ? AND cores IS NOT NULL ORDER BY ended_at DESC').all(since) as Pick<SchedJob, 'kind' | 'project_id' | 'label' | 'cores'>[];
  },
  /** A CI job's labels (a JSON array) from the pool's books, by the books' key `<repo>#<job>`; null: the pool never saw it. */
  poolLabels(this: Store, key: string): string | null {
    const cut = key.lastIndexOf('#');
    return (this.db.prepare('SELECT labels FROM pool_jobs WHERE repo = ? AND job_id = ?').get(key.slice(0, cut), Number(key.slice(cut + 1))) as { labels: string } | undefined)?.labels ?? null;
  },
};
