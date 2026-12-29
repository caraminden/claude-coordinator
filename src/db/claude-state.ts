// Claude state saved for people's containers (#1313: src/db.ts by area).
import { type ClaudeStateRow, PUT_CLAUDE_STATE } from '../db-rows.ts';
import type { Store } from '../db.ts';

export const claudeStateQueries = {
  /** Session state rows without their data: a ticket's own, or the project's shared ones (ticketId null); not one being deleted (stateDrops). */
  listClaudeState(this: Store, projectId: number, ticketId: number | null): ClaudeStateRow[] {
    const rows = (ticketId === null
      ? this.db.prepare('SELECT path, project_id, ticket_id, size, mtime FROM claude_state WHERE project_id = ? AND ticket_id IS NULL').all(projectId)
      : this.db.prepare('SELECT path, project_id, ticket_id, size, mtime FROM claude_state WHERE project_id = ? AND ticket_id = ?').all(projectId, ticketId)) as unknown as ClaudeStateRow[];
    return rows.filter((r) => this.stateDrops.get(r.path) !== r.mtime);
  },

  /** Whether a ticket has any session state to restore, its own or its project's shared: from the index alone. */
  hasClaudeState(this: Store, projectId: number, ticketId: number): boolean {
    const any = (own: string, ...args: number[]) => !!this.db.prepare(`SELECT 1 FROM claude_state WHERE project_id = ? AND ticket_id ${own} LIMIT 1`).get(...args);
    return any('= ?', projectId, ticketId) || any('IS NULL', projectId);
  },

  getClaudeState(this: Store, path: string, withData = false): ClaudeStateRow | undefined {
    const cols = withData ? '*' : 'path, project_id, ticket_id, size, mtime';
    const row = this.db.prepare(`SELECT ${cols} FROM claude_state WHERE path = ?`).get(path) as unknown as ClaudeStateRow | undefined;
    return row && this.stateDrops.get(path) !== row.mtime ? row : undefined;
  },

  putClaudeState(this: Store, row: Required<ClaudeStateRow>) {
    this.db.prepare(PUT_CLAUDE_STATE).run(row.path, row.project_id, row.ticket_id, row.size, row.mtime, row.data);
  },

  /** For an in-memory store and tests: it waits for state.db's write lock on this thread. The server's go through dropStored (src/sessions.ts, #3080). */
  deleteClaudeState(this: Store, path: string) {
    this.db.prepare('DELETE FROM claude_state WHERE path = ?').run(path);
  },
};
