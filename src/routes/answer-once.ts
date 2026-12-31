// One answer to a card, sent more than once (#3187). A pick can take minutes to go through (it may start minions), longer than
// the page waits for a reply, so the page sends it again and the repeat gets the first one's outcome: nothing runs twice.
// In memory: after a restart a repeat runs as a new answer, unless the first was recorded (answerableCard refuses it then).
import { type Ctx, HttpError, json, type JsonBody, readJson, ticketView } from '../http.ts';
import { sendIdOf } from '../send-ids.ts';

const KEPT_MS = 10 * 60_000; // how long a repeat finds an answer that went through
interface Sent {
  card: string;
  uid: number | null | undefined;
  by: string;
  sendId?: string;
  /** Its picks and words, while it is on its way: a page loaded again sends them under a new sendId. Unset with files, which aren't compared. */
  said?: string;
  over?: number; // when it went through
  done: Promise<void>;
}
const sent = new Set<Sent>(); // oldest first

const cardOf = (ticketId: number, questionId: unknown) => `${ticketId}:${String(questionId)}`;

/** The /answer route's handler, run once per answer: a repeat of one from the same person waits for the first, and ends as it did. */
export const answerOnce = (answer: (ctx: Ctx, body: JsonBody) => Promise<void>) => async (ctx: Ctx) => {
  const { req, res, app, session, ticket } = ctx;
  // Room for pasted screenshots, as /messages has (the card's box takes images too).
  const body = await readJson(req, 45_000_000);
  for (const s of sent) if (s.over && Date.now() - s.over > KEPT_MS) sent.delete(s);
  const card = cardOf(ticket.id, body.questionId);
  const sendId = sendIdOf(body.sendId);
  const files = [body.images, body.files].some((list) => Array.isArray(list) && list.length > 0);
  const said = files ? undefined : JSON.stringify(body.answers);
  const first = [...sent].find((s) => s.card === card && s.uid === session.uid && ((sendId && s.sendId === sendId) || (said && s.said === said)));
  if (first) {
    await first.done;
    return json(res, 202, ticketView(app, ticket.id));
  }
  const mine: Sent = { card, uid: session.uid, by: session.name, sendId, said, done: Promise.resolve() };
  sent.add(mine); // before it runs, so its own refusal can name whoever came first
  mine.done = answer(ctx, body);
  try {
    await mine.done;
    mine.over = Date.now();
    mine.said = undefined;
  } catch (err) {
    sent.delete(mine); // forgotten, so a retry runs
    throw err;
  }
};

/** The refusal for an answer to a card whose first answer is still on its way: whose it is. */
export function stillGoing(ctx: Pick<Ctx, 'ticket' | 'session'>, questionId: unknown): HttpError {
  const card = cardOf(ctx.ticket.id, questionId);
  const first = [...sent].find((s) => s.card === card && !s.over);
  return new HttpError(409, first && first.uid === ctx.session.uid ? 'Your first answer to this card is still going through' : `${first?.by ?? 'Someone'} is answering this card right now`);
}
