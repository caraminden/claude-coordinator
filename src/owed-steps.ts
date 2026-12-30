// What a minion still owes people by hand (#3141): a step someone said they were doing, or would do later, and a steps card
// not finished. An answered card no longer waits on anyone, so a ship closed the minion over it and the step was lost.
import type { Store } from './db.ts';
import { HttpError, str } from './http.ts';
import { stepsProgress, currentStep, type Steps } from './step-card.ts';

interface Card {
  id: string;
  questions?: { question: string; header?: string; options?: { label: string }[] }[];
  steps?: Steps;
  /** On a steps card that carries on from another: that card's id. */
  continues?: string;
  settled?: { by?: string; dismissed?: boolean };
  /** The minion's word (settle_question's `done`) that its steps are done or no longer wanted. */
  stepDone?: { at: number; note: string };
}
export interface Owed {
  event: number;
  card: string;
  what: string;
  /** Why it is owed, to follow "but". */
  why: string;
}

// The answers a by-hand card offers (the Citadel-wide instructions, "Replies"). Later alone doesn't make one: "Start now, or Later?" asks for no step.
const BY_HAND = /^(doing it now|done|can['’]t)\b/i;
const OWED = /^(doing it now|later)\b/i;

/** Whether a card asks for a step by hand: a steps card, or one whose answers say so. */
export const asksByHand = (card: Pick<Card, 'questions' | 'steps'>) => !!card.steps || !!card.questions?.some((q) => q.options?.some((o) => BY_HAND.test(o.label)));

/** The steps still owed on this minion's cards, oldest first. The newest answer about a step (a card's header, a steps card's title) counts. */
export function owedSteps(store: Pick<Store, 'eventsOfKinds'>, ticketId: number): Owed[] {
  const cards = store.eventsOfKinds(ticketId, ['question']).map((e) => ({ event: e.id, card: JSON.parse(e.data) as Card }));
  const mine = cards.filter(({ card }) => asksByHand(card));
  if (!mine.length) return [];
  const answers = new Map<string, { by: string; picks: { selected?: string[] }[] }>();
  for (const e of store.eventsOfKinds(ticketId, ['user_message'], mine[0].event)) {
    const d = JSON.parse(e.data);
    if (d.answer?.questionId && d.answer.answers) answers.set(d.answer.questionId, { by: d.author ?? 'Someone', picks: d.answer.answers });
  }
  let owed: Owed[] = [];
  for (const { event, card } of mine) {
    // What this card asks, as answered; it replaces what earlier cards said of the same step, never another question of its own.
    let asked: { what: string; why: string; over: boolean }[];
    if (card.steps) {
      const { title, list } = card.steps;
      // Settled with no name is the minion's own: it withdrew the card, or a typed reply answered it.
      const over = !!card.settled?.dismissed || (!!card.settled && !card.settled.by) || currentStep(card.steps) === list.length;
      asked = [{ what: title, why: `the steps card "${title}" isn't finished (${stepsProgress(card.steps)})`, over }];
    } else {
      const answer = answers.get(card.id);
      asked = (card.questions ?? []).flatMap((q, i) => {
        const pick = answer?.picks[i]?.selected?.[0];
        if (!pick || !asksByHand({ questions: [q] })) return [];
        const what = q.header || q.question;
        return [{ what, why: `${answer.by} picked "${pick}" on "${what}" and nothing since says it's done`, over: !OWED.test(pick) }];
      });
    }
    owed = owed.filter((o) => o.card !== card.continues && !asked.some((a) => a.what === o.what));
    if (!card.stepDone) owed.push(...asked.filter((a) => !a.over).map(({ what, why }) => ({ event, card: card.id, what, why })));
  }
  return owed;
}

/** Why a ship leaves this minion open, or null when it owes nothing. */
export const owedWhy = (store: Pick<Store, 'eventsOfKinds'>, ticketId: number): string | null =>
  owedSteps(store, ticketId)
    .map((o) => o.why)
    .join('; ') || null;

/** How the minion says a step isn't owed any more, or '' when it owes none: the card is answered, so settling it takes `done`. */
export function owedHint(store: Pick<Store, 'eventsOfKinds'>, ticketId: number): string {
  const ids = [...new Set(owedSteps(store, ticketId).map((o) => o.card))].join(', ');
  return ids && ` If the step is done or no longer wanted, call settle_question with question_id (${ids}) and done: one line on who said so.`;
}

/** hand_off_land's refusal: a clean ship would close the minion over these. */
export function owedRefusal(store: Pick<Store, 'eventsOfKinds'>, ticketId: number): string | null {
  const why = owedWhy(store, ticketId);
  return why && `${why}, and this ship would close you over it. Hand it off again with stay_open: true and waiting_on naming the step: you are woken once it is live.${owedHint(store, ticketId)}`;
}

/** settle_question's `done`: the minion says an owed card's steps are done or no longer wanted, and who said so. Shown in the chat. */
export function stepDone(app: { store: Store; runner: { emit(id: number, kind: string, data: unknown): unknown } }, ticketId: number, cardId: unknown, said: unknown): string {
  const note = str(said, 'done', 300);
  const owed = owedSteps(app.store, ticketId);
  const want = String(cardId ?? '').trim();
  const event = Number(/(?:[?&]e=|^)(\d+)(?!\w)/.exec(want)?.[1] ?? NaN);
  const mine = owed.filter((o) => o.card === want || o.event === event);
  if (!mine.length) throw new HttpError(404, `No card with that id owes a step.${owed.length ? ` Owed: ${owed.map((o) => `${o.card} ("${o.what}")`).join('; ')}` : ' None of yours does.'}`);
  const row = app.store.eventsOfKinds(ticketId, ['question'], mine[0].event - 1)[0];
  app.store.setEventData(row.id, { ...JSON.parse(row.data), stepDone: { at: Date.now(), note } });
  app.runner.emit(ticketId, 'note', { text: `No longer owed: ${mine.map((o) => `"${o.what}"`).join(', ')}. ${note}` });
  return mine[0].card;
}
