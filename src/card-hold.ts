// A Taskmaster's hold on a minion's Ship It card (#3125; Cara, 2026-12-29: "A Taskmaster can hold or withdraw a ship card
// in its own scheme. Pressing a held card ships nothing and points you to the newer question."). The hold sits on the card's
// own event, and every way to press one reads it here. Answering the newer question lifts nothing by itself: after "Fix
// first" that would arm the very press the hold stops. The Taskmaster hears of the leftover each turn (leftoverLine) until it decides.
import { cardHref } from './card-links.ts';
import type { Armed, Card } from './ci-armed.ts';
import type { EventRow, Store, Ticket } from './db.ts';
import type { Delivery } from './db/deliveries.ts';
import { personWrote } from './hot-reads.ts';
import { HttpError } from './http.ts';
import { SHIP_REPLY } from './pre-ship.ts';
import { mergeGo } from './approvals.ts';

/** On a held card's data. `ask`: the newer question it waits on. */
export interface CardHold {
  at: number;
  why: string;
  href: string;
  /** The Taskmaster (its ticket id) that must lift or withdraw it. */
  taskmaster: number;
  ask: { event: number; ticket: number };
}

/** What a refused press says back, for the page to link: `href` is the newer question. */
export interface HoldView {
  why: string;
  href?: string;
  withdrawn?: true;
}

interface ShipCard {
  id: string;
  kind?: string;
  into?: number;
  doc?: unknown;
  questions?: unknown[];
  hold?: CardHold;
  settled?: { at: number; withdrawn?: true; why?: string; href?: string };
}

export const shipCard = (e: EventRow): ShipCard | null => {
  const data = JSON.parse(e.data) as ShipCard;
  return e.kind === 'question' && data.kind === 'merge' ? data : null;
};

/** A minion's open cards asking for the go to ship (or to merge into a build), oldest first. */
export const openShipCards = (store: Pick<Store, 'openCardsOf'>, ticketId: number) => store.openCardsOf(ticketId).filter((e) => shipCard(e));

/** A ship card that isn't posted yet: it goes out by itself when CI passes (when_ci_passes), so a hold has to reach it here. */
export function armedShipCard(store: Pick<Store, 'listDeliveries'>, ticketId: number): { row: Delivery; armed: Armed; card: Card } | null {
  const [row] = store.listDeliveries({ kind: 'ci_armed', dedupe: String(ticketId), states: ['waiting'] });
  const armed = row?.payload as Armed | undefined;
  return armed?.card?.kind === 'merge' ? { row, armed, card: armed.card } : null;
}

/** The hold a minion's ship card is on, if any: one it posts next takes it too. */
export const heldBy = (store: Pick<Store, 'openCardsOf' | 'listDeliveries'>, ticketId: number): CardHold | undefined =>
  openShipCards(store, ticketId)
    .map((e) => shipCard(e)!.hold)
    .find(Boolean) ?? armedShipCard(store, ticketId)?.card.hold;

/** Whether a person wrote in the minion's chat since the hold: their typed go counts, so the minion may settle the card it answers. */
export const typedSince = (store: Pick<Store, 'eventsOfKinds'>, card: EventRow, hold: CardHold) => store.eventsOfKinds(card.ticket_id, ['user_message'], card.id).some((e) => e.created_at >= hold.at && personWrote(JSON.parse(e.data)));

export const cardName = (c: { into?: number }) => (c.into ? 'Merge' : 'Ship It');

/** Why a press on this card ships nothing, or null: it is neither held nor withdrawn. */
export function pressRefusal(card: ShipCard): HttpError | null {
  const { hold, settled } = card;
  if (settled?.withdrawn) return new HttpError(409, `The Taskmaster withdrew this ${cardName(card)} card: ${settled.why}. Nothing shipped.`, false, { hold: { why: settled.why!, href: settled.href, withdrawn: true } satisfies HoldView });
  if (hold) return new HttpError(409, `This ${cardName(card)} card is on hold: ${hold.why}. Nothing shipped. The Taskmaster's newer question comes first.`, false, { hold: { why: hold.why, href: hold.href } satisfies HoldView });
  return null;
}

/**
 * A one-tap "Ship it" reply (`tap`) under a card that is held, or was withdrawn with that button still on an open page. Words a
 * person types are their own go and pass (#3125's brief leaves those alone).
 */
export function tapRefusal(store: Pick<Store, 'eventsOfKinds' | 'getTicket'>, ticketId: number, text: string): HttpError | null {
  if (!isShipReply(text)) return null;
  const last = store.eventsOfKinds(ticketId, ['question']).findLast((e) => shipCard(e));
  const card = last && shipCard(last);
  // A reply the minion set after the withdrawal is a new ask.
  if (!card || (card.settled?.withdrawn && replies(store.getTicket(ticketId)).includes(text))) return null;
  return pressRefusal(card);
}

/** A reply button that is a go to ship, in any wording the server takes as one ("Yes, ship it", "Ship now"). */
export const isShipReply = (text: string) => SHIP_REPLY.test(text.trim()) || mergeGo(text) != null;

export const replies = (t: Pick<Ticket, 'replies'> | undefined): string[] => (t?.replies ? JSON.parse(t.replies) : []);

/** The question a hold waits on, in the Taskmaster's own chat or, for everyone, in the Overlord's: by its id, its event id or its link. */
export function newerQuestion(store: Pick<Store, 'openCards' | 'getTicket'>, taskmaster: Pick<Ticket, 'id' | 'project_id'>, want: string) {
  const event = /^\d+$/.test(want) ? Number(want) : Number(/[?&]e=(\d+)/.exec(want)?.[1] ?? NaN);
  const found = store.openCards(taskmaster.project_id).find((e) => {
    const data = JSON.parse(e.data);
    return e.kind === 'question' && (e.id === event || data.id === want) && (e.ticket_id === taskmaster.id || data.asker === taskmaster.id);
  });
  if (!found) throw new HttpError(404, 'No open question card of yours with that id or link: post the question with ask_question first, then pass the link it returns');
  return { event: found.id, ticket: found.ticket_id, href: cardHref(store.getTicket(found.ticket_id)!, found.id) };
}

/** A Taskmaster's turn line on the cards it holds whose question is no longer open, so none stays on hold with nobody told. A Taskmaster that is gone leaves its cards to every other one. */
export function leftoverLine(store: Pick<Store, 'openCards' | 'getTicket'>, taskmaster: Pick<Ticket, 'id' | 'project_id'>): string | null {
  const open = store.openCards(taskmaster.project_id);
  const ids = new Set(open.map((e) => e.id));
  const left = open.flatMap((e) => {
    const card = shipCard(e);
    if (!card?.hold || ids.has(card.hold.ask.event)) return [];
    const holder = store.getTicket(card.hold.taskmaster);
    if (card.hold.taskmaster !== taskmaster.id && holder && holder.status !== 'closed') return [];
    return [`#${store.getTicket(e.ticket_id)?.number}'s ${cardName(card)} card is still on hold ("${card.hold.why}")`];
  });
  return left.length ? `${left.join('; ')}, and the question it waited on is no longer open: this turn, lift or withdraw it with hold_ship_card, whichever that answer means.` : null;
}
