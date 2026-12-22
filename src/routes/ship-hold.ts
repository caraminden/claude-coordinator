// The hold on high-risk ships that go by themselves (src/ship-hold.ts, #2848): what the Releases page and Minion rules read of it, and Ship now.
import { heldShips, shipNow } from '../armed-handoff.ts';
import { json, type App, type Route } from '../http.ts';

/** Null where high-risk ships always ask. */
export function holdView(app: App, projectId: number) {
  const hold = app.shipHolds?.view(projectId);
  return hold ? { ...hold, ships: heldShips(app, projectId).map(({ ticket }) => ({ id: ticket.id, number: ticket.number, title: ticket.title })) } : null;
}

export const shipHoldRoutes: Route[] = [
  {
    // Any member ships a held one at once: the press is its go.
    method: 'POST',
    path: '/api/tickets/:ticket/ship-now',
    who: ['person'],
    async handler({ res, app, session, ticket }) {
      await shipNow(app, app.store.getTicket(ticket.id)!, session.name);
      return json(res, 200, { ok: true });
    },
  },
];
