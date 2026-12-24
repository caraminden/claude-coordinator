// Releases, app deploys and what shipped (#1313: src/db.ts by area).
import type { ContraptionDeployRow, ReleaseRow, TicketKind } from '../db-rows.ts';
import type { Store } from '../db.ts';
import type { DatabaseSync } from 'node:sqlite';
import { parseShipNote } from '../ship-risk.ts';

export type BugBrief = { project_id: number; number: number; title: string; at: number; brief: string };

export const releaseQueries = {
  /** A scheme's releases of one target started or live since `since`, oldest first (#1123). */
  releasesSince(this: Store, projectId: number, target: string, since: number): ReleaseRow[] {
    return this.db.prepare('SELECT * FROM releases WHERE project_id = ? AND target = ? AND coalesce(live_at, started_at) >= ? ORDER BY id').all(projectId, target, since) as unknown as ReleaseRow[];
  },

  /** Every scheme's releases that went live since `since`, with a start (#1132). */
  liveReleasesSince(this: Store, since: number): ReleaseRow[] {
    return this.db.prepare("SELECT * FROM releases WHERE outcome = 'live' AND live_at >= ? AND started_at IS NOT NULL ORDER BY id").all(since) as unknown as ReleaseRow[];
  },

  /** A scheme's releases that went live in [from, to) and carried minions (#1996, the day strips). */
  liveReleasesIn(this: Store, projectId: number, from: number, to: number): ReleaseRow[] {
    return this.db.prepare("SELECT * FROM releases WHERE project_id = ? AND outcome = 'live' AND live_at >= ? AND live_at < ? AND changes != '[]' ORDER BY live_at").all(projectId, from, to) as unknown as ReleaseRow[];
  },

  /** Every app's deploys that went live since `since`, with their stages (#1132). */
  deployedSince(this: Store, since: number): ContraptionDeployRow[] {
    return this.db.prepare("SELECT * FROM contraption_deploys WHERE outcome = 'deployed' AND finished_at >= ? ORDER BY id").all(since) as unknown as ContraptionDeployRow[];
  },

  /** An app's deploys started since `since`, oldest first (#1123). */
  appDeploysSince(this: Store, name: string, since: number): { started_at: number; finished_at: number | null; outcome: string; to_sha: string | null; by: string }[] {
    return this.db.prepare('SELECT started_at, finished_at, outcome, to_sha, by FROM contraption_deploys WHERE name = ? AND started_at >= ? ORDER BY started_at, id').all(name, since) as unknown as { started_at: number; finished_at: number | null; outcome: string; to_sha: string | null; by: string }[];
  },

  /**
   * Bug minions of every scheme created since `since`, with their brief's first 4,000 characters: the third-fix flag's pool (#1157).
   * `this` is any connection: a worker's read-only one runs it off the server's thread (#2564), each row's brief a cold read from events.db.
   */
  bugBriefs(this: { db: DatabaseSync }, since: number): BugBrief[] {
    return this.db
      .prepare(`SELECT k.project_id, k.number, k.title, k.created_at AS at,
          coalesce((SELECT substr(json_extract(e.data, '$.text'), 1, 4000) FROM events e WHERE e.ticket_id = k.id AND e.kind = 'user_message' ORDER BY e.id LIMIT 1), '') AS brief
        FROM tickets k JOIN properties p ON p.target_type = 'minion' AND p.target_id = k.id JOIN property_keys pk ON pk.id = p.key_id AND pk.key = 'type'
        WHERE k.created_at >= ? AND k.kind != 'coordinator' AND k.number IS NOT NULL AND p.value = 'bug'`)
      .all(since) as unknown as BugBrief[];
  },

  /** The "Shipped …" notes posted at or after `since`, newest first, each with its minion's scheme, number and title: Home's "Shipped since your last visit" (#1140). A push that failed isn't one; one waiting for the restart is (main has it).
   * `ids`, [from, to): only the notes of those event ids, `since` aside: Home's paced first read, a range at a time (#1414). */
  shippedNotes(this: Store, since: number, ids?: [number, number]): { ticket_id: number; project_id: number; number: number | null; kind: TicketKind; title: string; text: string; at: number }[] {
    return this.db
      .prepare(`SELECT e.ticket_id, t.project_id, t.number, t.kind, t.title, json_extract(e.data, '$.text') AS text, e.created_at AS at
      FROM events e JOIN tickets t ON t.id = e.ticket_id WHERE e.id >= ? AND e.id < ? AND e.kind = 'note' AND e.data LIKE '{"text":"Shipped %'
      AND e.data NOT LIKE '%not pushed to origin: the push failed.%' ORDER BY e.id DESC`)
      .all(...(ids ?? [this.eventIdAt(since), Number.MAX_SAFE_INTEGER])) as ReturnType<Store['shippedNotes']>;
  },

  /** Every ship note ("Shipped …", "Merged …") posted at or after `since`, with its scheme and minion (#1196): the input of ship-risk and ship-unfixed. */
  shipNotesSince(this: Store, since: number): { id: number; project_id: number; number: number | null; created_at: number; text: string }[] {
    const rows = this.db
      .prepare(`SELECT e.id, t.project_id, t.number, e.created_at, e.data FROM events e JOIN tickets t ON t.id = e.ticket_id
      WHERE e.id >= ? AND e.created_at >= ? AND e.kind = 'note' AND (e.data LIKE '{"text":"Shipped %' OR e.data LIKE '{"text":"Merged %') ORDER BY e.id`)
      .all(this.eventIdAt(since), since) as { id: number; project_id: number; number: number | null; created_at: number; data: string }[];
    return rows.map((r) => ({ id: Number(r.id), number: r.number, project_id: Number(r.project_id), created_at: Number(r.created_at), text: String(JSON.parse(r.data).text ?? '') }));
  },

  /** A scheme's handled "Not fixed" ships (src/ship-unfixed.ts, #2926), by their note's event id. */
  unfixedTakes(this: Store, projectId: number): Map<number, { at: number; note: string }> {
    const rows = this.db.prepare('SELECT event_id, at, note FROM ship_unfixed_takes WHERE project_id = ?').all(projectId) as { event_id: number; at: number; note: string }[];
    return new Map(rows.map((r) => [r.event_id, { at: r.at, note: r.note }]));
  },

  /** Mark this scheme's ship notes `ids` handled, with their owner or the no. Ids that aren't its ship notes, or already marked, are skipped. Returns the ids marked. */
  takeUnfixed(this: Store, projectId: number, ids: number[], note: string, now = Date.now()): number[] {
    const mark = this.db.prepare(`INSERT OR IGNORE INTO ship_unfixed_takes (event_id, project_id, at, note)
      SELECT e.id, t.project_id, ?, ? FROM events e JOIN tickets t ON t.id = e.ticket_id
      WHERE e.id = ? AND t.project_id = ? AND e.kind = 'note' AND (e.data LIKE '{"text":"Shipped %' OR e.data LIKE '{"text":"Merged %')`);
    return [...new Set(ids)].filter((id) => Number(mark.run(now, note, id, projectId).changes));
  },

  /**
   * Reads every note the first release poll looks through (lastShippedNote, shipNotes), so they come from memory then
   * (src/warm-up.ts, #2869): those of the minions in each target's newest releases (PREVIOUS + 1 in src/releases.ts) and
   * in the failed ships. Per outcome for an app: its live release can be older than its newest failed deploys. Answers the characters read.
   */
  warmReleaseNotes(this: Store): number {
    const ids = this.db
      .prepare(`WITH shown(changes) AS (
        SELECT changes FROM (SELECT changes, row_number() OVER (PARTITION BY project_id, target ORDER BY id DESC) AS n FROM releases) WHERE n <= 11
        UNION ALL SELECT changes FROM (SELECT changes, row_number() OVER (PARTITION BY name, outcome ORDER BY id DESC) AS n FROM contraption_deploys) WHERE n <= 11
        UNION ALL SELECT value FROM settings WHERE key LIKE 'ship-failures:%')
      SELECT DISTINCT json_extract(c.value, '$.ticketId') AS id FROM shown, json_each(shown.changes) c WHERE json_extract(c.value, '$.ticketId') IS NOT NULL`)
      .all() as { id: number }[];
    const notes = this.db.prepare("SELECT coalesce(sum(length(data)), 0) AS n FROM events WHERE ticket_id = ? AND kind = 'note'");
    return ids.reduce((sum, { id }) => sum + (notes.get(id) as { n: number }).n, 0);
  },

  /** A minion's newest ship note ("Shipped …" or "Merged into …"), for its risk label on a cabal board (#2090). */
  lastShipNote(this: Store, ticketId: number): string | null {
    return this.shipNotes(ticketId).at(-1)?.text ?? null;
  },

  /**
   * A minion's ship notes, oldest first: a cabal's timeline (#2096). Only what parseShipNote reads: a dismissing server
   * then posts "Shipped and live, so the server dismissed this minion.", which is no ship (#2546).
   */
  shipNotes(this: Store, ticketId: number): { text: string; at: number }[] {
    const rows = this.db.prepare(`SELECT data, created_at FROM events WHERE ticket_id = ? AND kind = 'note' AND (data LIKE '{"text":"Shipped %' OR data LIKE '{"text":"Merged %') ORDER BY id`).all(ticketId) as { data: string; created_at: number }[];
    return rows.map((r) => ({ text: String(JSON.parse(r.data).text ?? ''), at: r.created_at })).filter((n) => parseShipNote(n.text));
  },

  /** Record a release of a scheme's target (src/releases.ts). */
  addRelease(this: Store, r: Omit<ReleaseRow, 'id'>): number {
    return Number(this.db.prepare('INSERT INTO releases (project_id, target, version, changes, started_at, live_at, outcome, stages) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(r.project_id, r.target, r.version, r.changes, r.started_at, r.live_at, r.outcome, r.stages).lastInsertRowid);
  },

  /** Record a finished contraption deploy (src/release-readers.ts). */
  addContraptionDeploy(this: Store, r: Omit<ContraptionDeployRow, 'id'>): number {
    return Number(this.db.prepare('INSERT INTO contraption_deploys (name, from_sha, to_sha, by, started_at, finished_at, outcome, stages, changes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(r.name, r.from_sha, r.to_sha, r.by, r.started_at, r.finished_at, r.outcome, r.stages, r.changes).lastInsertRowid);
  },

  /** A contraption's newest deploys (only those that ended as `outcome`, when given), newest first. */
  listContraptionDeploys(this: Store, name: string, limit: number, outcome?: string): ContraptionDeployRow[] {
    return (outcome ? this.db.prepare('SELECT * FROM contraption_deploys WHERE name = ? AND outcome = ? ORDER BY id DESC LIMIT ?').all(name, outcome, limit) : this.db.prepare('SELECT * FROM contraption_deploys WHERE name = ? ORDER BY id DESC LIMIT ?').all(name, limit)) as unknown as ContraptionDeployRow[];
  },

  /**
   * How many releases a contraption has had, its newest deploy's number: its deploys that went live, plus the one it
   * served before its first recorded deploy (that deploy started from a commit), so numbers don't move once recording began.
   */
  contraptionReleases(this: Store, name: string): number {
    return (
      this.db
        .prepare(`SELECT (SELECT COUNT(*) FROM contraption_deploys WHERE name = ? AND outcome = 'deployed')
      + COALESCE((SELECT from_sha IS NOT NULL FROM contraption_deploys WHERE name = ? ORDER BY id LIMIT 1), 0) AS n`)
        .get(name, name) as { n: number }
    ).n;
  },

  /** How many releases a target has recorded: its newest one's release number. */
  countReleases(this: Store, projectId: number, target: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM releases WHERE project_id = ? AND target = ?').get(projectId, target) as { n: number }).n;
  },

  /** A target's newest releases, newest first. */
  listReleases(this: Store, projectId: number, target: string, limit: number): ReleaseRow[] {
    return this.db.prepare('SELECT * FROM releases WHERE project_id = ? AND target = ? ORDER BY id DESC LIMIT ?').all(projectId, target, limit) as unknown as ReleaseRow[];
  },
};
