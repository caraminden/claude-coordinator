// The books' queries (Plot 13 S0): the rows and the one write, bookRows, are src/books.ts.
import type { Store } from '../db.ts';
import { type BookRow, bookRows, type SchedJob, type SchedKind } from '../books.ts';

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
  booksPrune(this: Store, before: number) {
    this.db.prepare('DELETE FROM sched_jobs WHERE ended_at IS NOT NULL AND ended_at < ?').run(before);
  },
  /** A minion's newest open row of a kind: the turn a restart re-attaches. */
  openJobKey(this: Store, kind: SchedKind, ticketId: number): string | null {
    return (this.db.prepare('SELECT key FROM sched_jobs WHERE kind = ? AND ticket_id = ? AND ended_at IS NULL ORDER BY asked_at DESC LIMIT 1').get(kind, ticketId) as { key: string } | undefined)?.key ?? null;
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
};
