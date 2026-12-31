// A Plot board's pulse (#3196): what its open pages ask every few seconds, so a row shows its member at work while the
// member's own session only waits on Grunts or a long command. Which turns run and what they last called is in memory
// (Runner.lifeOf); the only reads are the board's rows and, by id, their minions. No git, spend or cards, as readBoard has.
import type { Store } from './db.ts';
import type { Life } from './quiet.ts';

export interface Pulse {
  /** The parts of the members a page can't see change by itself (state, seal, ship, notes): when it differs, the page reads the board again. */
  mark: string;
  /** The server's clock at the read: ages count from it, so neither a page's own clock nor an old pulse adds to a silence. */
  now: number;
  /** The members whose turn runs now, by board row. */
  live: Record<number, Life & { waits: boolean }>;
}

export interface PulseDeps {
  life: (ticketId: number) => (Life & { waits: boolean }) | null;
  shipping: (ticketId: number) => boolean;
}

/** The lead's board's pulse, only of the rows its reader sees (as src/access.ts cabalBoardFor): what runs is named only where the member's chat opens for them. */
export function readPulse(store: Store, leadId: number, deps: PulseDeps, sees: (projectId: number) => boolean): Pulse {
  const lead = store.getTicket(leadId)!;
  const live: Pulse['live'] = {};
  const marks: unknown[] = [];
  for (const r of store.cabalRows(leadId)) {
    const t = r.ticket_id == null ? undefined : store.getTicket(r.ticket_id);
    const open = sees(t?.project_id ?? r.project_id ?? lead.project_id);
    if (!open && !sees(lead.project_id)) continue;
    marks.push([r.id, t?.status, t?.state, open && t?.note_at, t && deps.shipping(t.id)]);
    const life = t?.status === 'running' ? deps.life(t.id) : null;
    if (life) live[r.id] = open ? life : { ...life, grunt: null, more: 0, doing: null };
  }
  return { mark: JSON.stringify(marks), now: Date.now(), live };
}
