// What each lent PC adds (friends' PCs F6, src/pc-meter.ts): its day books, online spells and the replay's days, kept for good.
import type { Store } from '../db.ts';
import type { PoolRow } from './runner-pool.ts';

export type MachineDay = {
  machine_id: number;
  day: string;
  project_id: number;
  jobs: number;
  job_hours: number;
  thread_hours: number;
  online_hours: number | null;
  lent_hours: number | null;
  wait_saved_hours: number | null;
  paid_minutes_saved: number | null;
  perigee_hours_saved: number | null;
};

export type ReplayDay = { day: string; jobs: number; real_wait_hours: number; replay_wait_hours: number; at: number };

/** One day's facts for a machine and scheme, from pool_jobs. */
export type DayFacts = Pick<MachineDay, 'machine_id' | 'day' | 'project_id' | 'jobs' | 'job_hours' | 'thread_hours'>;

/** One replayed day: each machine's spells, its rows' hours and saved figures, and the day's check against the real waits. */
export type DayReplay = {
  spells: { machine_id: number; start: number; end: number }[];
  rows: Pick<MachineDay, 'machine_id' | 'day' | 'project_id' | 'online_hours' | 'lent_hours' | 'wait_saved_hours' | 'paid_minutes_saved' | 'perigee_hours_saved'>[];
  check: ReplayDay;
};

export const meterQueries = {
  /** pool_jobs' rows of jobs that started in [start, end): a day's facts. */
  meterStarted(this: Store, start: number, end: number): PoolRow[] {
    return this.db.prepare('SELECT * FROM pool_jobs WHERE started_at >= ? AND started_at < ?').all(start, end) as PoolRow[];
  },
  /** A day's facts, written again each night while pool_jobs still holds the day (its counts only grow as late jobs end). */
  meterBookFacts(this: Store, facts: DayFacts[]) {
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN');
    try {
      const up = this.db.prepare(
        `INSERT INTO machine_days (machine_id, day, project_id, jobs, job_hours, thread_hours) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM machines WHERE id = ?)
         ON CONFLICT (machine_id, day, project_id) DO UPDATE SET jobs = excluded.jobs, job_hours = excluded.job_hours, thread_hours = excluded.thread_hours`,
      );
      for (const f of facts) up.run(f.machine_id, f.day, f.project_id, f.jobs, f.job_hours, f.thread_hours, f.machine_id);
      if (!nested) this.db.exec('COMMIT');
    } catch (err) {
      if (!nested) this.db.exec('ROLLBACK');
      throw err;
    }
  },
  /** One replayed day, all together: its spells, each row's hours and saved figures, and its check. */
  meterSaveReplay(this: Store, r: DayReplay) {
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN');
    try {
      const spell = this.db.prepare('INSERT INTO machine_spells (machine_id, start, end) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM machines WHERE id = ?) ON CONFLICT (machine_id, start) DO UPDATE SET end = MAX(end, excluded.end)');
      for (const s of r.spells) spell.run(s.machine_id, s.start, s.end, s.machine_id);
      const row = this.db.prepare(
        `INSERT INTO machine_days (machine_id, day, project_id, online_hours, lent_hours, wait_saved_hours, paid_minutes_saved, perigee_hours_saved) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM machines WHERE id = ?)
         ON CONFLICT (machine_id, day, project_id) DO UPDATE SET online_hours = excluded.online_hours, lent_hours = excluded.lent_hours, wait_saved_hours = excluded.wait_saved_hours, paid_minutes_saved = excluded.paid_minutes_saved, perigee_hours_saved = excluded.perigee_hours_saved`,
      );
      for (const x of r.rows) row.run(x.machine_id, x.day, x.project_id, x.online_hours, x.lent_hours, x.wait_saved_hours, x.paid_minutes_saved, x.perigee_hours_saved, x.machine_id);
      const c = r.check;
      this.db
        .prepare('INSERT INTO pool_replay_days (day, jobs, real_wait_hours, replay_wait_hours, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (day) DO UPDATE SET jobs = excluded.jobs, real_wait_hours = excluded.real_wait_hours, replay_wait_hours = excluded.replay_wait_hours, at = excluded.at')
        .run(c.day, c.jobs, c.real_wait_hours, c.replay_wait_hours, c.at);
      if (!nested) this.db.exec('COMMIT');
    } catch (err) {
      if (!nested) this.db.exec('ROLLBACK');
      throw err;
    }
  },
  /** The days replayed from `from` on (a Pacific day, inclusive). */
  meterReplayDays(this: Store, from: string): ReplayDay[] {
    return this.db.prepare('SELECT * FROM pool_replay_days WHERE day >= ? ORDER BY day').all(from) as ReplayDay[];
  },
  /** Every machine's rows from `from` on. */
  meterDays(this: Store, from: string): MachineDay[] {
    return this.db.prepare('SELECT * FROM machine_days WHERE day >= ? ORDER BY day, machine_id, project_id').all(from) as MachineDay[];
  },
  /** Whether a machine has ever run a job by the books, and when it was first online (null: no spell or sample kept). */
  meterSince(this: Store, machineId: number): { ran: boolean; first: number | null } {
    const ran = !!this.db.prepare('SELECT 1 FROM machine_days WHERE machine_id = ? AND jobs > 0 LIMIT 1').get(machineId);
    const kept = (this.db.prepare('SELECT MIN(start) AS s FROM machine_spells WHERE machine_id = ?').get(machineId) as { s: number | null }).s;
    // Spells are kept when a day is replayed, so on the day a PC joins its first load sample says when.
    const first = kept ?? (this.db.prepare('SELECT MIN(at) AS s FROM runner_load WHERE machine_id = ?').get(machineId) as { s: number | null }).s;
    return { ran, first };
  },
};
