// A Taskmaster holds, withdraws or lifts the hold on a minion's Ship It card (#3125); a person can lift one. The rules: src/card-hold.ts.
import { armedShipCard, cardName, heldBy, isShipReply, newerQuestion, openShipCards, replies, shipCard, type CardHold } from '../card-hold.ts';
import type { Armed } from '../ci-armed.ts';
import { cardWhat } from '../card-links.ts';
import { cardHoldKey } from '../db-keys.ts';
import { HttpError, json, oneOf, readJson, str, type App, type Route } from '../http.ts';
import { pacificClock } from '../pacific.ts';
import { deciding } from '../plan-cards.ts';

// Its turn is running and waits on that card, so there is nothing to hold: the turn is stopped instead.
const MERGE_ASK = 'Its running turn also asks people to approve a merge, on a card of its own that this does not hold: stop_ticket stops that turn, and the ask with it.';

/** Why a minion has no ship card to hold: the one it had was answered (by whom, what and when), or there is none. */
function noCard(store: App['store'], id: number, asksToMerge: boolean): HttpError {
  const last = store.eventsOfKinds(id, ['question']).findLast((e) => shipCard(e));
  const card = last && shipCard(last);
  const answer = last && store.eventsOfKinds(id, ['user_message'], last.id).find((e) => JSON.parse(e.data).answer?.questionId === card!.id);
  if (answer) {
    const { author, answer: a } = JSON.parse(answer.data);
    const pick = [...a.answers[0].selected, a.answers[0].other].filter(Boolean).join('; ');
    return new HttpError(409, `Too late to hold: ${author} already answered it: ${pick}, at ${pacificClock(answer.created_at)}. If a ship is under way, stop_ticket stops it while it hasn't gone live; tell the person either way.`);
  }
  const tap = replies(store.getTicket(id)).some(isShipReply) ? ' Its "Ship it" is a one-tap reply, not a card: message the minion instead.' : '';
  return new HttpError(409, `It has no open Ship It card.${tap}${asksToMerge ? ` ${MERGE_ASK}` : ''}`);
}

export const cardHoldRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/ship-card',
    who: ['person', 'taskmaster'],
    refuse: "Only the scheme's Taskmaster holds or withdraws a minion's Ship It card",
    async handler({ req, res, app, session, caller, ticket }) {
      const { store, runner } = app;
      const { id } = ticket;
      const body = await readJson(req);
      const action = oneOf(body.action, ['hold', 'withdraw', 'lift'], 'action');
      if (!action) throw new HttpError(400, 'action is hold, withdraw or lift');
      if (!caller && action !== 'lift') throw new HttpError(403, "Only the scheme's Taskmaster holds or withdraws a card; you can answer it, dismiss it or take it off hold");
      if (ticket.kind !== 'ticket') throw new HttpError(400, "Only a minion's Ship It card can be held");
      // Its cards are out of everyone's lists, and a hold changed here would miss them.
      if (ticket.status === 'closed') throw new HttpError(409, 'It is dismissed, so its cards wait on nobody. Reopen it first');
      const why = action === 'lift' ? '' : str(body.why, 'why', 300).replace(/[.\s]+$/, '');
      if (action === 'hold' && !body.question) throw new HttpError(400, 'question is required for a hold: the link of the newer question card (ask_question returns it)');
      const ask = action !== 'lift' && body.question ? newerQuestion(store, caller!, String(body.question).trim()) : null;
      // From here to the last write there is no wait, and /answer has none between its check and `deciding`: a press and a hold can't both win.
      const cards = openShipCards(store, id);
      const armed = armedShipCard(store, id);
      const asksToMerge = runner.approvals.cards(id).some((c) => cardWhat('approval', c) === 'ship');
      const was = heldBy(store, id);
      if (!cards.length && !armed && !was) throw noCard(store, id, asksToMerge);
      if (cards.some((e) => deciding.has(e.id))) throw new HttpError(409, 'Too late to hold: someone is answering that card right now. Read the minion again in a moment to see their pick');
      const card = cards.length ? shipCard(cards.at(-1)!) : armed?.card;
      const name = card ? cardName(card) : was!.name;
      const at = Date.now();
      if (action === 'lift') {
        if (!was) throw new HttpError(409, `Its ${name} card isn't on hold`);
      } else if (action === 'hold' && (armed?.card.doc || cards.some((e) => shipCard(e)!.doc))) throw new HttpError(409, 'Its card is answered on a page of its own, where a hold does not show: withdraw it instead');
      const hold: CardHold | null = action === 'hold' ? { at, name, why, href: ask!.href, taskmaster: caller!.id, ask: { event: ask!.event, ticket: ask!.ticket } } : null;
      // A card CI is about to post is dropped whole; a message to the Taskmaster armed with it goes too, and both are told.
      const unsent = action === 'withdraw' && (armed?.row.payload as Armed | undefined)?.coordinator ? 'The message to the Taskmaster armed with it for CI was dropped too.' : '';
      if (armed && action === 'withdraw' && !app.outbox!.withdraw(armed.row.id, 'the Taskmaster withdrew it')) throw new HttpError(409, 'CI just passed and its card is being posted right now: call this again in a moment');
      if (hold) store.setSetting(cardHoldKey(id), hold);
      else store.deleteSetting(cardHoldKey(id));
      for (const e of cards) {
        const { hold: _, ...card } = shipCard(e)!;
        if (action === 'withdraw') {
          const settled = { at, withdrawn: true, by: session.name, why, ...(ask ? { href: ask.href } : {}) };
          store.setEventData(e.id, { ...card, settled });
          runner.emit(id, 'question_result', { id: card.id, settled });
        } else {
          store.setEventData(e.id, { ...card, ...(hold ? { hold } : {}) });
          runner.emit(id, 'question_hold', { id: card.id, hold });
        }
      }
      // The one-tap "Ship it" beside the card would be the same press.
      const kept = replies(store.getTicket(id)).filter((r) => !isShipReply(r));
      if (action !== 'lift') store.updateTicket(id, { replies: kept.length ? JSON.stringify(kept) : null });
      // Held mail: read on its next turn, and wakes nothing.
      const text =
        {
          hold: `The Taskmaster put your ${name} card on hold: ${why}. A press on it ships nothing until it is lifted. Don't post it again or ask for the go another way; you are told when it is lifted or withdrawn. A go a person types to you still counts.`,
          withdraw: `The Taskmaster withdrew your ${name} card: ${why}. Don't post the same card again: ask for a new go only once what it names is settled. A go a person types to you still counts.`,
          lift: `${caller ? 'The Taskmaster' : session.name} took your ${name} card off hold: it can be answered again. Nothing for you to do.`,
        }[action as 'hold' | 'withdraw' | 'lift'] + (unsent && ` ${unsent} Send it again if it still holds.`);
      runner.queue.hold(id, { author: session.name, text, images: [], fyi: true, asker: null });
      runner.broadcastTicket(id);
      const also = [asksToMerge && action !== 'lift' && MERGE_ASK, unsent].filter(Boolean).join(' ');
      return json(res, 200, { action, cards: cards.length + (armed ? 1 : 0), ...(also ? { also } : {}) });
    },
  },
];
