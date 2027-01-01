// A minion can be drawn from more than one object: the open scheme's list, the open chat, and Home's own list, whose
// schemes aren't open (#3242). A change that shows at once writes them all and draws them all.
/** @import { Ticket } from './types.js' */
import { view } from './base.js';
import { homeTicket, redrawHome } from './home.js';
import { renderSidebar } from './sidebar.js';
import { renderTicketHead } from './thread-head.js';

/** Every object this page draws minion `id` from, and `own`, the one the caller holds. @param {number} id @param {Ticket | null} [own] */
export const ticketCopies = (id, own) => new Set(/** @type {Ticket[]} */ ([own, view?.tickets?.get(id), view?.ticket?.id === id && view.ticket, homeTicket(id)].filter(Boolean)));

/** Draw minion `id` again wherever it shows. @param {number} id */
export function drawTicket(id) {
  renderSidebar();
  if (view?.id === id) renderTicketHead();
  redrawHome();
}
