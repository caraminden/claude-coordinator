// What a person has seen and pinned, and the recap of what they missed (#1313: src/db.ts by area).
import { RECAP_AWAY_MS } from '../db-rows.ts';
import { readOff } from '../off-thread-reads.ts';
import { inScope, scoped } from '../read-scope.ts';
import type { Store } from '../db.ts';

export const seenQueries = {
  /** When `name` last looked at each of a project's threads: ticket id -> time, negative once they marked it unread (markUnread). */
  seenTimes(this: Store, name: string, projectId: number): Record<number, number> {
    // In a read scope (#1527) one read for every scheme: the scheme list asked twice a scheme, each walking all their marks.
    if (inScope(this.db)) {
      const all = scoped(this.db, `seen:${name}`, () => {
        const rows = this.db.prepare('SELECT s.ticket_id, s.seen_at, t.project_id FROM ticket_seen s JOIN tickets t ON t.id = s.ticket_id WHERE s.name = ?').all(name) as { ticket_id: number; seen_at: number; project_id: number }[];
        const by = new Map<number, Record<number, number>>();
        for (const r of rows) {
          let mine = by.get(r.project_id);
          if (!mine) by.set(r.project_id, (mine = {}));
          mine[r.ticket_id] = r.seen_at;
        }
        return by;
      });
      return { ...all.get(projectId) };
    }
    const rows = this.db.prepare('SELECT s.ticket_id, s.seen_at FROM ticket_seen s JOIN tickets t ON t.id = s.ticket_id WHERE s.name = ? AND t.project_id = ?').all(name, projectId) as { ticket_id: number; seen_at: number }[];
    return Object.fromEntries(rows.map((r) => [r.ticket_id, r.seen_at]));
  },

  /** When `name` last had this minion open, or 0; negative once they marked it unread. */
  seenAt(this: Store, name: string, ticketId: number): number {
    const row = this.db.prepare('SELECT seen_at FROM ticket_seen WHERE name = ? AND ticket_id = ?').get(name, ticketId) as { seen_at: number } | undefined;
    return row?.seen_at ?? 0;
  },

  async markSeen(this: Store, name: string, ticketId: number): Promise<number> {
    const now = Date.now();
    this.db.prepare('INSERT INTO ticket_seen (name, ticket_id, seen_at) VALUES (?, ?, ?) ON CONFLICT(name, ticket_id) DO UPDATE SET seen_at = excluded.seen_at').run(name, ticketId, now);
    return now;
  },

  /** `name` marks it unread: the time they last looked, turned negative, so it reads as never seen and the chat still opens at what came since. */
  async markUnread(this: Store, name: string, ticketId: number): Promise<number> {
    const row = this.db.prepare('INSERT INTO ticket_seen (name, ticket_id, seen_at) VALUES (?, ?, -1) ON CONFLICT(name, ticket_id) DO UPDATE SET seen_at = -ABS(seen_at) RETURNING seen_at').get(name, ticketId) as { seen_at: number };
    return row.seen_at;
  },

  /** The minions `name` pinned in a project, oldest pin first (#179). */
  pinnedTickets(this: Store, name: string, projectId: number): number[] {
    // A pin older than its minion belongs to a deleted one whose id was reused: a rolled-back release's deleteTicket leaves it behind.
    const rows = this.db.prepare('SELECT p.ticket_id FROM ticket_pins p JOIN tickets t ON t.id = p.ticket_id WHERE p.name = ? AND t.project_id = ? AND p.pinned_at >= t.created_at ORDER BY p.pinned_at, p.ticket_id').all(name, projectId) as { ticket_id: number }[];
    return rows.map((r) => r.ticket_id);
  },

  /** Whether `name` pinned this minion, by the same rule as pinnedTickets. */
  isTicketPinned(this: Store, name: string, ticketId: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM ticket_pins p JOIN tickets t ON t.id = p.ticket_id WHERE p.name = ? AND p.ticket_id = ? AND p.pinned_at >= t.created_at').get(name, ticketId);
  },

  setTicketPinned(this: Store, name: string, ticketId: number, pinned: boolean) {
    if (pinned) this.db.prepare('INSERT INTO ticket_pins (name, ticket_id, pinned_at) VALUES (?, ?, ?) ON CONFLICT(name, ticket_id) DO NOTHING').run(name, ticketId, Date.now());
    else this.db.prepare('DELETE FROM ticket_pins WHERE name = ? AND ticket_id = ?').run(name, ticketId);
  },

  /** Whether `name` has ever written or acted anywhere (#1151's welcome): recap leaves 0 for "never", so that doesn't count. */
  hasActed(this: Store, name: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM last_actions WHERE name = ? AND at > 0 LIMIT 1').get(name);
  },

  /** The recap's first read of when `name` last acted, kept; a newer one already there wins. */
  keepLastAction(this: Store, name: string, projectId: number, at: number) {
    this.db.prepare('INSERT INTO last_actions (name, project_id, at) VALUES (?, ?, ?) ON CONFLICT (name, project_id) DO UPDATE SET at = MAX(at, excluded.at)').run(name, projectId, at);
  },

  /**
   * For the scheme recap: when `name` last acted anywhere in the scheme (a message, a card answer or
   * plan verdict, which are messages too, or an approval click), and how many turns each thread
   * has finished since. `since` is null if they never have.
   */
  async recap(this: Store, name: string, projectId: number): Promise<{ since: number | null; turns: Record<number, number> }> {
    const kept = () => this.db.prepare('SELECT at FROM last_actions WHERE name = ? AND project_id = ?').get(name, projectId) as { at: number } | undefined;
    let row = kept();
    if (!row) {
      // Once per person and scheme: from before last_actions, read from the events (1.5 s cold for Citadel, #538). 0: never acted.
      const at = await readOff(this.db, 'lastActed', { name, projectId });
      this.keepLastAction(name, projectId, at);
      row = kept()!; // an action while the worker read wins
    }
    const since = row.at || null;
    // The page shows the recap only after RECAP_AWAY_MS without an action, so the count isn't read before then:
    // it reads every Claude event in the scheme since (5 s cold for Citadel, so on a worker, #2663).
    if (since == null || Date.now() - since < RECAP_AWAY_MS) return { since, turns: {} };
    const turns = await readOff(this.db, 'turnsSince', { projectId, since });
    const now = kept()!.at;
    return now === row.at ? { since, turns } : { since: now, turns: {} }; // they acted while it counted, so they're back
  },
};
