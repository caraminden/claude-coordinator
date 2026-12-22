// Each time one of Claude's safeguards stopped a turn, moved it to another model or cut off a reply (#2815, src/safeguards.ts).
import type { Store } from '../db.ts';
import type { SafeguardHit } from '../safeguards.ts';

export type SafeguardRow = SafeguardHit & { at: number; ticket_id: number | null; number: number | null; ticket_kind: string | null; app: string | null };

export const safeguardQueries = {
  /** `project_id` is the minion's scheme, or its app's home scheme; null for an app with none. */
  addSafeguard(this: Store, where: { project_id: number | null; ticket_id?: number; contraption_id?: number }, h: SafeguardHit, at: number) {
    this.db.prepare('INSERT INTO safeguard_hits (at, project_id, ticket_id, contraption_id, outcome, grunt, category, model, to_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(at, where.project_id, where.ticket_id ?? null, where.contraption_id ?? null, h.outcome, h.grunt ? 1 : 0, h.category, h.model, h.to);
  },
  /** A scheme's in [from, to), newest first. */
  safeguards(this: Store, projectId: number, from: number, to: number): SafeguardRow[] {
    const rows = this.db
      .prepare(`SELECT s.at, s.ticket_id, t.number, t.kind AS ticket_kind, c.title AS app, s.outcome, s.grunt, s.category, s.model, s.to_model AS "to"
        FROM safeguard_hits s LEFT JOIN tickets t ON t.id = s.ticket_id LEFT JOIN contraptions c ON c.id = s.contraption_id
        WHERE s.project_id = ? AND s.at >= ? AND s.at < ? ORDER BY s.at DESC, s.id DESC`)
      .all(projectId, from, to) as unknown as (Omit<SafeguardRow, 'grunt'> & { grunt: number })[];
    return rows.map((r) => ({ ...r, grunt: !!r.grunt }));
  },
};
