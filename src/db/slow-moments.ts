// Pauses over 2 s a person's page noticed (#1752, public/slow-moments.js): a request, opening Citadel, or a frozen
// tab, and where the time went. Small rows, the newest SLOW_KEEP kept, shown on the Status page.
import type { Store } from '../db.ts';

// Over a day of rows, so the Status page's "in the last day" is whole: people's pages sent 1,924 in the first 36 h (2026-11-25).
// shortcut: a worse day than this is counted short, raise it if one comes.
export const SLOW_KEEP = 3000;

export type SlowMoment = {
  id: number;
  at: number;
  person: string;
  device: string;
  tab: string;
  /** 'request', 'open' (opening a page inside Citadel), 'load' (opening Citadel) or 'freeze' (the tab blocked with nothing asked). */
  kind: string;
  /** The request (`GET /api/projects/2`; for an opening, its slowest), or '' for a load, a freeze or an opening with none. */
  what: string;
  /** The page's address then (`#/p/2/t/394`), and its scheme when it names one. */
  page: string;
  project_id: number | null;
  total_ms: number;
  server_ms: number | null;
  network_ms: number;
  /** The tries the server refused as busy and the page's waits between them (#3220); null when none was, and on rows from before it was kept (theirs is in `network_ms`). */
  refused_ms?: number | null;
  tab_ms: number;
  /** What held the tab (#3108); null on rows from before it was kept, and when there was nothing to say. */
  held?: SlowHeld | null;
};
/** Milliseconds by our scripts, `by` the longest as [name, ms, ms of it laying the page out], by drawing, by the rest of those frames (`busy`: restyling between scripts, or an extension), and by neither; absent where the browser can't tell. `mostly` is the functions most of the scripts' time went into, and the ms in the last of them. Then the chat items drawn (messages, tool steps, notes), and in which view of a Taskmaster's chat. */
export type SlowHeld = { by?: [string, number, number][]; script?: number; render?: number; busy?: number; other?: number; mostly?: [string, number]; drawn?: number; view?: 'mine' | 'everyone' };

export const slowMomentQueries = {
  /** How many host samples since `since` had CPU pressure (with `busyCores` or more in use on average since the sample before: under it cores are free, #2988; a sample with no average counts), memory pressure at or over each line, and free memory under each (#1892). */
  hostCrossings(this: Store, since: number, cpu: number[], mem: number[], freeGb: number[], busyCores: number): { total: number; cpu: number[]; mem: number[]; free: number[] } {
    const GB = 1024 ** 3;
    const sums = [...cpu.map(() => '(cpu_psi >= ? AND COALESCE(used >= ?, 1))'), ...mem.map(() => 'mem_psi >= ?'), ...freeGb.map(() => 'mem_avail < ?')].map((c, i) => `COALESCE(SUM(${c}), 0) AS c${i}`);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, ${sums.join(', ')} FROM (SELECT *, CASE WHEN ms >= was THEN 1.0 * (ms - was) / (at - prev) END AS used FROM (SELECT *, LAG(ms) OVER (ORDER BY at) AS was, LAG(at) OVER (ORDER BY at) AS prev FROM (SELECT at, cpu_psi, mem_psi, mem_avail, json_extract(cpu_ledger, '$.h[0]') AS ms FROM host_samples WHERE at >= ?)))`,
      )
      .all(...cpu.flatMap((c) => [c, busyCores]), ...mem, ...freeGb.map((g) => g * GB), since)[0] as Record<string, number>;
    const v = [row.total, ...sums.map((_, i) => row[`c${i}`])];
    return { total: v[0], cpu: v.slice(1, 1 + cpu.length), mem: v.slice(1 + cpu.length, 1 + cpu.length + mem.length), free: v.slice(1 + cpu.length + mem.length) };
  },

  /** One page's report, then everything older than the newest SLOW_KEEP dropped. */
  addSlowMoments(this: Store, rows: Omit<SlowMoment, 'id'>[]) {
    const add = this.db.prepare('INSERT INTO slow_moments (at, person, device, tab, kind, what, page, project_id, total_ms, server_ms, network_ms, refused_ms, tab_ms, held) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN');
    try {
      for (const r of rows) add.run(r.at, r.person, r.device, r.tab, r.kind, r.what, r.page, r.project_id, r.total_ms, r.server_ms, r.network_ms, r.refused_ms ?? null, r.tab_ms, r.held ? JSON.stringify(r.held) : null);
      this.db.prepare('DELETE FROM slow_moments WHERE id <= (SELECT MAX(id) FROM slow_moments) - ?').run(SLOW_KEEP);
      if (!nested) this.db.exec('COMMIT');
    } catch (err) {
      if (!nested)
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* no transaction was open */
        }
      throw err;
    }
  },
  /** The newest since `since`, newest first. */
  slowMoments(this: Store, since: number, limit = 30): SlowMoment[] {
    const rows = this.db.prepare('SELECT * FROM slow_moments WHERE at >= ? ORDER BY at DESC LIMIT ?').all(since, limit) as (Omit<SlowMoment, 'held'> & { held: string | null })[];
    return rows.map((r) => ({ ...r, held: r.held ? JSON.parse(r.held) : null }));
  },
};
