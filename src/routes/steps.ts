// The steps card (#2847; src/step-card.ts): ask_steps posts one, and people tick it. "Worked" is kept on the card; the
// last one, or "Something's off", closes it and goes to the minion as one message.
import { optionImageProblem } from '../artifacts.ts';
import { postCard } from '../ci-armed.ts';
import { cardHref } from '../card-links.ts';
import { afterAllWrites, HttpError, json, readJson, str, ticketView, type Route } from '../http.ts';
import { carryOn, cleanSteps, currentStep, markStep, MAX_STEPS, stepsText, type Steps } from '../step-card.ts';
import { IMAGE_CAP, messageFiles, savedImages, saveImages, ticketRoots } from './files.ts';
import { addressee, deliverAnswer, personWrote, untaggedFence } from './tickets.ts';

export const stepRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/steps',
    who: ['self'],
    refuse: 'Only the minion itself can ask in its chat',
    async handler({ req, res, app, ticket }) {
      const body = await readJson(req);
      const to = addressee(app, ticket, body.to);
      let old: Steps | null = null;
      if (body.continues != null) {
        const want = String(body.continues).trim();
        const cards = app.store.eventsOfKinds(ticket.id, ['question']).map((e) => ({ href: cardHref(ticket, e.id), data: JSON.parse(e.data) }));
        const card = cards.find((c) => c.data.steps && (c.data.id === want || c.href === want))?.data;
        if (!card) throw new HttpError(404, 'continues names no steps card of yours: pass its id or link');
        if (!card.settled) throw new HttpError(409, 'That steps card is still open. Withdraw it first with settle_question, then carry on from it');
        old = card.steps as Steps;
      }
      const done = old ? currentStep(old) : 0;
      const rest = old && body.steps == null ? null : cleanSteps(body.steps, untaggedFence, MAX_STEPS - done);
      for (const [i, s] of (rest ?? []).entries()) {
        const problem = s.image && (await optionImageProblem(s.image, ticket.cwd, ticketRoots(app, ticket)));
        if (problem) throw new HttpError(400, `Step ${i + 1} image ${problem}`);
      }
      const unblocks = body.unblocks ?? old?.unblocks;
      if (unblocks != null) {
        if (!Array.isArray(unblocks) || unblocks.length > 10) throw new HttpError(400, 'unblocks must be a list of up to 10 minion numbers');
        for (const n of unblocks) if (!Number.isInteger(n) || !app.store.getTicketByNumber(ticket.project_id, n)) throw new HttpError(400, `unblocks: no minion #${n} in this scheme`);
      }
      const steps: Steps = {
        title: str(body.title ?? old?.title, 'title', 120),
        why: str(body.why ?? old?.why, 'why', 500),
        ...(unblocks?.length ? { unblocks } : {}),
        ...(body.changed ? { changed: str(body.changed, 'changed', 500) } : {}),
        list: old ? carryOn(old, rest) : rest!,
      };
      return json(res, 201, postCard(app, ticket, { questions: [], steps, ...(to ? { to } : {}) }));
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/step',
    who: ['person'],
    refuse: 'Only people tick steps',
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { store, runner } = app;
      const { id } = ticket;
      const body = await readJson(req, 45_000_000);
      const find = () => {
        const event = store.eventsOfKinds(id, ['question']).find((e) => JSON.parse(e.data).id === body.cardId);
        const data = event && JSON.parse(event.data);
        if (!data?.steps) throw new HttpError(404, 'No such steps card');
        if (data.settled) throw new HttpError(409, data.settled.by ? `${data.settled.by} already closed this card` : 'This card was settled in the chat');
        return { event: event!, data };
      };
      find(); // refused before its pictures are saved
      const note = body.note ? str(body.note, 'note', 10_000) : '';
      const images = (await saveImages(app, ticket, body.images)).map((i) => i.name);
      const files = (await messageFiles(app, ticket, body.files)).map(({ name, type }) => ({ name, type }));
      if (body.worked !== true && !note && !images.length && !files.length) throw new HttpError(400, "Say what's off, or add a picture");
      runner.startNow.touch(id, session.uid);
      // Two people on one step: the read and the write run with nothing between, so the second is refused, not lost.
      const ended = await afterAllWrites(() => {
        const { event, data } = find();
        const result = { by: session.name, at: Date.now(), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
        const steps = markStep(data.steps, body.step, body.worked === true ? { worked: result } : { off: { ...result, ...(note ? { note } : {}) } });
        const off = steps.list.findIndex((s) => s.off);
        const over = off >= 0 || currentStep(steps) === steps.list.length;
        const settled = { at: result.at, by: session.name };
        store.setEventData(event.id, { ...data, steps, ...(over ? { settled } : {}) });
        runner.emit(id, 'question_step', { id: data.id, step: body.step, mark: steps.list[body.step as number] });
        if (over) runner.emit(id, 'question_result', { id: data.id, settled });
        return over ? { steps, cardId: data.id as string, off } : null;
      });
      if (ended) {
        const results = ended.steps.list.flatMap((s) => s.off ?? s.worked ?? []);
        const answer = { questionId: ended.cardId, steps: { of: ended.steps.list.length, ...(ended.off >= 0 ? { off: ended.off + 1 } : {}) } };
        // The newest pictures when there are more than one message takes: the step that ended it comes last.
        const shots = savedImages(app, ticket, results.flatMap((r) => r.images ?? []).slice(-IMAGE_CAP));
        const attached = await messageFiles(app, ticket, results.flatMap((r) => r.files ?? []).slice(-20)).catch(() => []);
        deliverAnswer(app, id, session.name, stepsText(ended.steps, ended.cardId), { answer }, shots, attached);
      }
      runner.broadcastTicket(id);
      personWrote(ctx);
      return json(res, 202, ticketView(app, id));
    },
  },
];
