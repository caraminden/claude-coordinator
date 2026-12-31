// The steps card (#2847; src/step-card.ts): ask_steps posts one, and people tick it. "Worked" is kept on the card; the
// last one, or "Something's off", closes it and goes to the minion as one message.
import { optionImageProblem } from '../artifacts.ts';
import { postCard } from '../ci-armed.ts';
import { cardHref } from '../card-links.ts';
import { untaggedFence } from '../card-questions.ts';
import { checkSettingAsk } from '../setting-asks.ts';
import { afterAllWrites, HttpError, json, readJson, str, ticketView, type Route } from '../http.ts';
import { currentStep, MAX_STEPS, type Step, type StepResult, type Steps, stepsText } from '../step-card.ts';
import { IMAGE_CAP, messageFiles, savedImages, saveImages, ticketRoots } from './files.ts';
import { MAX_UPLOADS } from '../uploads.ts';
import { addressee, deliverAnswer } from './ticket-cards.ts';
import { personWrote } from './tickets.ts';

/** The steps a call sent, checked; `room` is how many fit. */
function cleanSteps(raw: unknown, untagged: (text: string) => boolean, room = MAX_STEPS): Step[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > room) throw new HttpError(400, `steps must be a list of 1 to ${room} steps`);
  return raw.map((r: Record<string, unknown> | null, i) => {
    const n = `Step ${i + 1}`;
    if (!r || typeof r !== 'object') throw new HttpError(400, `${n} must be an object`);
    const step: Step = { title: str(r.title, `${n} title`, 100), do: str(r.do, `${n} do`, 2000), see: str(r.see, `${n} see`, 500) };
    if (untagged(step.do) || untagged(step.see)) throw new HttpError(400, `${n} has a code block with no tag: tag it with where it runs (\`\`\`powershell-admin, \`\`\`wsl, …)`);
    if (r.image != null && r.image !== '') step.image = str(r.image, `${n} image`, 1000);
    return step;
  });
}

/** The steps of a card that carries on from `old`: what worked stays ticked, and `rest`, when given, replaces the steps from there on. */
function carryOn(old: Steps, rest: Step[] | null): Step[] {
  const at = currentStep(old);
  if (at >= old.list.length) throw new HttpError(409, 'Every step on that card worked: post a new one without continues');
  return [...old.list.slice(0, at), ...(rest ?? old.list.slice(at).map(({ worked: _w, off: _o, ...s }) => s))];
}

/** `steps` with step `i` marked, or the HttpError that says why it can't be. */
function markStep(steps: Steps, i: unknown, mark: { worked: StepResult } | { off: StepResult & { note?: string } }): Steps {
  const at = currentStep(steps);
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= steps.list.length) throw new HttpError(400, 'No such step');
  if (i < at) throw new HttpError(409, `${steps.list[i].worked!.by} already ticked step ${i + 1}`);
  if (i > at) throw new HttpError(409, `Step ${at + 1} comes first`);
  return { ...steps, list: steps.list.map((s, j) => (j === i ? { ...s, ...mark } : s)) };
}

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
      let continues: string | undefined;
      if (body.continues != null) {
        const want = String(body.continues).trim();
        const cards = app.store.eventsOfKinds(ticket.id, ['question']).map((e) => ({ href: cardHref(ticket, e.id), data: JSON.parse(e.data) }));
        const card = cards.find((c) => c.data.steps && (c.data.id === want || c.href === want))?.data;
        if (!card) throw new HttpError(404, 'continues names no steps card of yours: pass its id or link');
        if (!card.settled) throw new HttpError(409, 'That steps card is still open. Withdraw it first with settle_question, then carry on from it');
        old = card.steps as Steps;
        continues = card.id;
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
      const twin = app.store.eventsOfKinds(ticket.id, ['question']).find((e) => {
        const card = JSON.parse(e.data);
        return card.steps?.title === steps.title && !card.settled;
      });
      if (twin) throw new HttpError(409, `That test is already waiting on people: ${cardHref(ticket, twin.id)}. Withdraw it with settle_question to post a new one`);
      checkSettingAsk(app.store, ticket, [steps.why, ...steps.list.flatMap((s) => [s.title, s.do, s.see])]);
      return json(res, 201, postCard(app, ticket, { questions: [], steps, continues, ...(to ? { to } : {}) }));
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
        const results = ended.steps.list.flatMap((s, i) => (s.off || s.worked ? [{ n: i + 1, r: (s.off ?? s.worked)! }] : []));
        const answer = { questionId: ended.cardId, steps: { of: ended.steps.list.length, ...(ended.off >= 0 ? { off: ended.off + 1 } : {}) } };
        // The newest pictures when there are more than one message takes: the step that ended it comes last.
        // What doesn't fit, or was deleted since, is named: the message says how many each step had.
        const gone: string[] = [];
        const shots = results.flatMap(({ n, r }) => savedImages(app, ticket, r.images ?? []).map((shot) => ({ n, shot })));
        for (const { n, shot } of shots.splice(0, Math.max(0, shots.length - IMAGE_CAP))) gone.push(`Step ${n}'s picture is at ${shot.path}`);
        const attached: Awaited<ReturnType<typeof messageFiles>> = [];
        for (const { n, r } of results.toReversed())
          for (const f of r.files ?? []) {
            const found = attached.length < MAX_UPLOADS ? await messageFiles(app, ticket, [f]).catch(() => null) : null;
            if (found) attached.push(...found);
            else gone.push(`Step ${n}'s file ${f.name} ${attached.length < MAX_UPLOADS ? 'is no longer there' : 'is one too many for a message'}`);
          }
        deliverAnswer(
          app,
          id,
          session.name,
          stepsText(ended.steps, ended.cardId, gone),
          { answer },
          shots.map((s) => s.shot),
          attached,
        );
      }
      runner.broadcastTicket(id);
      personWrote(ctx);
      return json(res, 202, ticketView(app, id));
    },
  },
];
