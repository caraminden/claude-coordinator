// Cards waiting on people in a minion's chat: asking (questions, a secret's masked field), settling and dismissing one,
// and the answer that comes back. Who may call each route is its `who` (src/http.ts).
// Moved out of tickets.ts (#3210).
import { answerableCard, answerText } from '../card-answer.ts';
import { heldBy, shipCard, typedSince } from '../card-hold.ts';
import { type CardQuestion, choicesDoc, cleanQuestions, type SecretAsk, secretAsk, setWarning } from '../card-questions.ts';
import { CARD_STOP, money, SPLIT, splitCeiling, START, startHoldKey } from '../minion-budget.ts';
import { asksByHand, stepDone } from '../owed-steps.ts';
import { APP_NAME } from '../appname.ts';
import { AGENT_NAME } from '../auth.ts';
import { cardLabel, unanswered } from '../card-label.ts';
import { checkTwin } from '../card-twins.ts';
import { checkSettingAsk, questionTexts } from '../setting-asks.ts';
import { armForCi, type Card, mergeCard, postCard, tellTaskmaster } from '../ci-armed.ts';
import { probeCardAnswered } from './runner-probe.ts';
import { buildOwnerKey, type Ticket } from '../db.ts';
import { buildBranchLater } from '../workspace.ts';
import { isShipOption, prepareHandoff, refuseUnread, shipOnClick, wordlessCard } from '../ship-handoff.ts';
import { shipPrepKey, type ShipPrep } from '../waits-on.ts';
import { cleanStayOpen, leftForPeople, startPicked } from '../card-starts.ts';
import { sendIdOf, sendOnce } from '../send-ids.ts';
import { afterAllWrites, HttpError, json, oneOf, ownWrites, readJson, str, ticketView, type App, type Route, type TicketView } from '../http.ts';
import { SECRET_ENV_PREFIX, secretValue } from '../secrets.ts';
import { messageFiles, saveImages } from './files.ts';
import { answerOnce, stillGoing } from './answer-once.ts';
import { deciding, onlyTheirs } from '../plan-cards.ts';
import { thrown } from '../thrown.ts';
import { MachineJobs } from '../machine-jobs.ts';
import { NOT_NOW as KIT_NOT_NOW, SHIP as KIT_SHIP, TRY_AGAIN as KIT_TRY_AGAIN } from '../kit-sync.ts';
import { approveRoster, FORM_GO } from '../cabal-start.ts';
import { bearer, personWrote, stopMinion } from './tickets.ts';

/**
 * A direct card's addressee (#687): `to` names one member of the asking scheme, by name or login, and comes back
 * as their name (what the chat, the inbox and push go by); null for a card to everyone. Only the asking scheme's
 * members: a card never reaches anyone a message in its chat couldn't.
 */
export function addressee(app: App, ticket: Ticket | TicketView, raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const want = String(raw).trim().replace(/^@/, '').toLowerCase();
  const members = app.store.listMembers(ticket.project_id);
  const m = members.find((u) => u.name.toLowerCase() === want || u.login.toLowerCase() === want);
  if (!m) throw new HttpError(400, `to must be a member of this scheme: ${members.map((u) => u.login).join(', ')}`);
  return m.name;
}

/**
 * Hand a person's answer to a card back to the asking chat: it runs now, as a typed message does, whoever answers
 * and whether or not the card was addressed (`to`), so a cold asker wakes too (Cara, 2026-11-14: "normal cards in
 * your own minions should initiate a response from that minion"; #702 undid #687's held mail for answers).
 */
export function deliverAnswer(app: App, ticketId: number, author: string, text: string, extra: object, images: Awaited<ReturnType<typeof saveImages>> = [], files: Awaited<ReturnType<typeof messageFiles>> = []) {
  // A card's answer wakes a sealed minion (#718) and passes a pause (`go`, #2803; a caller no person clicked passes `go: undefined`).
  app.runner.send(ticketId, author, text, images, { go: true, ...extra, quick: true }, false, files);
}

/** A person's picks for each question of a card: chosen option labels, plus optional free text. */
function cleanAnswers(questions: CardQuestion[], raw: unknown, pictured = false) {
  if (!Array.isArray(raw) || raw.length !== questions.length) throw new HttpError(400, 'Answer every question on the card (a question may have joined it since you opened it)');
  return questions.map((q, i) => {
    const a: { selected?: unknown; other?: unknown } = raw[i] ?? {};
    const selected = Array.isArray(a.selected) ? ([...new Set(a.selected.filter((l: unknown) => q.options.some((o) => o.label === l)))] as string[]) : [];
    const other = typeof a.other === 'string' ? a.other.trim().slice(0, 2000) : '';
    if (!q.multiSelect && selected.length > 1) throw new HttpError(400, `Pick one answer for question ${i + 1}`);
    // A picture sent with the answer counts for every question left blank (Cara, 2026-11-18).
    if (!selected.length && !other && !pictured) throw new HttpError(400, `Answer question ${i + 1}`);
    return other ? { selected, other } : { selected };
  });
}

export const ticketCardRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/questions',
    who: ['self'],
    refuse: 'Only the minion itself can ask in its chat',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      // Claude asks people multiple-choice questions; the card shows in the chat until someone answers.
      const body = await readJson(req);
      // Addressed to one person (#687): only their Needs-you list and devices get it. With no questions it's a notice, answered with Got it.
      const to = addressee(app, ticket, body.to);
      // A choices page (#804): the card opens it, its pick bars ask, and its Send settles the card.
      const doc = body.doc != null && body.questions == null ? await choicesDoc(app, ticket, body.doc) : null;
      const notice = to && body.questions == null && !doc && body.secret == null ? str(body.notice, 'Notice', 500) : null;
      // A secret card (#838): a masked field whose value goes to the secret store, never the chat.
      const secret = body.secret != null && body.questions == null && !doc && !notice ? secretAsk(body.secret) : null;
      const questions = notice || doc || secret ? [] : await cleanQuestions(app, ticket, body.questions);
      // A card asking for the go to ship says so, for the minions list's chip (#575). "ship" is the word people read
      // (Cara, 2026-11-19, picked "Ship" on #1020's card); it is stored as the older kind "merge", and "land" still counts.
      const kind = oneOf(body.kind ?? null, ['merge', 'ship', 'land'], 'kind') ? ('merge' as const) : null;
      const held = kind && heldBy(app.store, ticket.id);
      if (held) throw new HttpError(409, `Your ship card is on hold: ${held.why}. Don't post another; you are told when the Taskmaster lifts or withdraws it`);
      // A feeder (a build whose branch exists, and not its owner) merges into the build: its go card says Merge, not Ship It.
      const proj = kind && ticket.build ? app.store.getProject(ticket.project_id) : null;
      const into = proj && ticket.kind !== 'coordinator' && (await buildBranchLater(proj.repo_dir, ticket.build)) && app.store.getSetting<number>(buildOwnerKey(proj.id, ticket.build!)) !== ticket.id ? ticket.build! : null;
      // A start (#2050) is a minion's plain card: a Taskmaster starts its own with create_ticket, and a ship card's pick is a go.
      const stayOpen = cleanStayOpen(body.stay_open, questions, !kind && ticket.kind !== 'coordinator' && body.for_everyone !== true);
      const mergeable = questions.length > 0 && !kind && body.when_ci_passes !== true;
      const card: Card = { questions, ...(stayOpen ? { stayOpen } : {}), ...(mergeable ? { mergeable: true as const } : {}), ...(kind ? { kind } : {}), ...(into ? { into } : {}), ...(to ? { to } : {}), ...(notice ? { notice } : {}), ...(doc ? { doc } : {}), ...(secret ? { secret } : {}) };
      if (!kind) checkSettingAsk(app.store, ticket, [...questionTexts(questions), notice ?? '']);
      const twinCheck = () => !kind && checkTwin(app.store, ticket, card, body.not_duplicate === true);
      // For everyone (#921): a person's Taskmaster asks a scheme-wide question in the Overlord's chat, where every member
      // sees it; its answer still comes back to the asker (Cara, 2026-11-17: "Asker acts on it").
      if (body.for_everyone === true) {
        if (ticket.kind !== 'coordinator' || !questions.length || to || body.when_ci_passes === true) throw new HttpError(400, "for_everyone is a Taskmaster's question card, with no to or when_ci_passes");
        twinCheck();
        const overlord = ticket.coordinator_of != null ? app.store.getOverlord(ticket.project_id) : undefined;
        if (overlord) {
          const forAll = { ...card, asker: ticket.id };
          return json(res, 201, mergeCard(app, overlord, ticket, forAll) ?? postCard(app, overlord, forAll));
        }
      }
      if (body.for_everyone !== true) twinCheck();
      // Held until CI passes on the pushed commit (#715): posted then with no turn, or now if it already passed.
      if (body.hand_off !== undefined) {
        if (!kind || !questions.length) throw new HttpError(400, 'hand_off goes with a question card of kind ship');
        card.handoff = await prepareHandoff(app, app.store.getTicket(ticket.id)!, body.hand_off, questions, bearer(req));
      } else if (kind && !into) await refuseUnread(app, app.store.getTicket(ticket.id)!);
      const armed = body.when_ci_passes === true ? await armForCi(app, ticket, { card }) : null;
      if (armed) return json(res, 202, { armed });
      const posted = mergeCard(app, ticket, ticket, card) ?? postCard(app, ticket, card);
      // A set of handoffs whose Done when names a thing nothing backs (#2401) warns the poster; the card is still posted.
      // A merged card is checked whole: its earlier call's starts and this one's make the set.
      const whole = 'merged' in posted ? JSON.parse(app.store.eventsOfKinds(ticket.id, ['question']).find((e) => JSON.parse(e.data).id === posted.id)?.data ?? '{}').questions : null;
      const warning = [await setWarning(whole ?? questions), card.handoff && wordlessCard(app, ticket.id, card.handoff)].filter(Boolean).join('\n');
      return json(res, 201, warning ? { ...posted, warning } : posted);
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/settle',
    who: ['self'],
    refuse: 'Only the minion itself can settle its question cards',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      // settle_question: the minion judged that a typed reply answered its card (or a newer card replaced
      // it). The card stops waiting on people: out of the inbox, no longer holding a deploy's dismissal.
      // A plan-type card (propose_plan, edit_instructions' held edit) is withdrawn instead (#1488).
      const { questionId: only, done } = await readJson(req);
      if (done != null) return json(res, 200, { settled: [stepDone(app, id, only, done)] });
      const open = store.openCardsOf(id);
      // By the id its tool returned, its event id, or its link (`?e=<event id>`): the held edit's tool gave only a link.
      const want = only == null ? null : String(only).trim();
      const event = want === null ? null : /^\d+$/.test(want) ? Number(want) : Number(/[?&]e=(\d+)/.exec(want)?.[1] ?? NaN);
      // Without an id only question cards count: a plan waiting on a person is withdrawn only by its id.
      const pool = want === null ? open.filter((e) => e.kind !== 'plan') : open;
      const picked = want === null ? pool : open.filter((e) => e.id === event || JSON.parse(e.data).id === want);
      const list = (cards = open) => cards.map((e) => `${JSON.parse(e.data).id} (${e.kind === 'plan' ? 'plan' : 'question'} card "${cardLabel(e.kind, JSON.parse(e.data))}")`).join('; ');
      if (want !== null && !picked.length) throw new HttpError(404, `No open card with that id.${open.length ? ` Open: ${list()}` : ' None of yours is open.'}`);
      // Without an id it settles only a lone open card (#1488): settling every one at once took cards still waiting.
      if (want === null && picked.length > 1) throw new HttpError(409, `${picked.length} cards are open, so say which: pass question_id. Open: ${list(pool)}`);
      const held = picked.find((e) => shipCard(e)?.hold);
      if (held && !typedSince(store, held, shipCard(held)!.hold!)) throw new HttpError(409, 'The Taskmaster put that card on hold, and nobody has written here since: only it (or a person) lifts or withdraws it');
      const busy = picked.find((e) => e.kind === 'plan' && deciding.has(e.id));
      if (busy) throw new HttpError(409, 'A person is answering that card right now');
      const at = Date.now();
      for (const e of picked) {
        const card = JSON.parse(e.data);
        if (e.kind === 'plan') {
          store.setEventData(e.id, { ...card, status: 'withdrawn', at });
          runner.emit(id, 'plan_result', { id: card.id, status: 'withdrawn', at });
        } else {
          store.setEventData(e.id, { ...card, settled: { at } });
          runner.emit(id, 'question_result', { id: card.id, settled: { at } });
        }
      }
      if (picked.length) runner.broadcastTicket(id);
      return json(res, 200, { settled: picked.map((e) => JSON.parse(e.data).id), ...(picked.some((e) => asksByHand(JSON.parse(e.data))) && { by_hand: true }) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/dismiss',
    who: ['person'],
    refuse: 'Only people dismiss cards',
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      // Cara, 2026-11-22: "there should be a way to dismiss a card that is no longer relevant". Whoever may answer it may dismiss it ('person', as /answer).
      const want = String((await readJson(req)).cardId ?? '');
      const event = store.openCardsOf(id).find((e) => JSON.parse(e.data).id === want);
      if (!event) {
        // Told how it ended, so two people racing read why theirs didn't count.
        const done = store
          .eventsOfKinds(id, ['question', 'plan'])
          .map((e) => JSON.parse(e.data))
          .find((d) => d.id === want);
        if (!done) throw new HttpError(404, 'No such card');
        const by = done.settled?.by ?? done.by;
        throw new HttpError(409, done.settled?.dismissed || done.status === 'dismissed' ? `${by} dismissed this card` : `This card was already ${done.status ?? (by ? 'handled by ' + by : 'answered or settled')}`);
      }
      const card = JSON.parse(event.data);
      // Ship and merge go cards keep their own buttons; a job's go, a notice's Got it and a memory tidy have their own way out.
      if (card.kind || card.job || card.kitSync || card.notice || card.memory) throw new HttpError(409, 'This card is answered with its own buttons, not dismissed');
      if (deciding.has(event.id)) throw new HttpError(409, 'A person is answering that card right now');
      onlyTheirs(card, session.name);
      const result = { at: Date.now(), by: session.name };
      if (event.kind === 'plan') {
        store.setEventData(event.id, { ...card, status: 'dismissed', ...result });
        runner.emit(id, 'plan_result', { id: card.id, status: 'dismissed', ...result });
      } else {
        store.setEventData(event.id, { ...card, settled: { ...result, dismissed: true } });
        runner.emit(id, 'question_result', { id: card.id, settled: { ...result, dismissed: true } });
      }
      // The minion hears it as it hears an answer (a Taskmaster's card for everyone: its asker), so one waiting only on this card moves on.
      const asker = card.asker != null ? store.getTicket(card.asker) : undefined;
      const to = asker && asker.status !== 'closed' ? asker.id : id;
      deliverAnswer(app, to, session.name, `${session.name} dismissed your card "${cardLabel(event.kind, card)}" as no longer relevant. ${unanswered(card.steps)}`, {});
      runner.broadcastTicket(id);
      personWrote(ctx);
      return json(res, 200, ticketView(app, id));
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/strike',
    who: ['self'],
    refuse: 'Only a thread itself can strike its words',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { id } = ticket;
      const { runner } = app;
      // strike_text: a minion or Taskmaster proven wrong strikes through its own words.
      const body = await readJson(req);
      const text = str(body.text, 'Text', 10_000);
      const reason = str(body.reason, 'Reason', 1000);
      try {
        // It rewrites the message's whole data: a strike still queued (two sent at once) would be written over.
        return json(res, 200, await afterAllWrites(() => runner.strike(id, text, reason)));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(/already/.test(thrown(err).message!) ? 409 : 404, thrown(err).message!);
      }
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/answer',
    who: ['person'],
    refuse: 'Only people answer question cards',
    handler: answerOnce(async (ctx, body) => {
      const { res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      const { card, data } = answerableCard(store, id, body.questionId);
      // A notice (#687): Got it takes it out of the addressee's list, and sends the asker nothing.
      if (data.notice) {
        runner.startNow.touch(id, session.uid);
        const settled = { at: Date.now(), by: session.name };
        store.setEventData(card.id, { ...data, settled });
        runner.emit(id, 'question_result', { id: data.id, settled });
        runner.broadcastTicket(id);
        return json(res, 202, ticketView(app, id));
      }
      if (deciding.has(card.id)) throw stillGoing(ctx, body.questionId);
      const { questions } = data;
      runner.startNow.touch(id, session.uid);
      const answers = cleanAnswers(questions, body.answers, (Array.isArray(body.images) && body.images.length > 0) || (Array.isArray(body.files) && body.files.length > 0));
      // A machine job's go card (#857): only the machine's owner or an admin answers it, and their pick is the job's go.
      // The minion that asked hears it held, with no turn: it is woken when the job ends or is refused.
      // Typed words (or a picture) with no option picked, on a card the server acts on itself: a message, not a decision. The card
      // stays open and its chat hears the words, naming the card.
      const picked0 = answers[0]?.selected[0] ?? '';
      const hasFiles = (Array.isArray(body.images) && body.images.length > 0) || (Array.isArray(body.files) && body.files.length > 0);
      const noPick = data.job ? !MachineJobs.choiceOf(picked0) : data.kitSync ? ![KIT_SHIP, KIT_TRY_AGAIN, KIT_NOT_NOW].includes(picked0) : data.startCost ? picked0 !== START && picked0 !== SPLIT : false;
      if (noPick && (answers[0]?.other || hasFiles)) {
        const about = /^.{0,120}/.exec(String(questions[0]?.question ?? 'its'))?.[0]; // its first line
        const text = `${session.name} wrote about your card "${about}" (it is still open; this is not a pick):${answers[0]?.other ? `\n\n${answers[0].other}` : ''}`;
        const sendId = sendIdOf(body.sendId);
        await sendOnce(id, sendId, async () => (sendId && store.tookSend(id, sendId, 1000) ? undefined : deliverAnswer(app, id, session.name, text, { sendId }, await saveImages(app, ticket, body.images), await messageFiles(app, ticket, body.files))));
        return json(res, 202, ticketView(app, id));
      }
      const addedNote = answers[0]?.other ? ` They added: ${answers[0].other}` : '';
      if (data.job) {
        const choice = MachineJobs.choiceOf(answers[0]?.selected[0] ?? '');
        if (!choice) throw new HttpError(400, "Pick one of the card's options");
        app.jobs.decide(data.job, choice, { uid: session.uid ?? -1, name: session.name, admin: !!session.admin }, true);
        runner.send(id, session.name, `My answer to job #${data.job}'s go card: ${answers[0].selected[0]}.${addedNote}`, [], { answer: { questionId: body.questionId, answers }, hold: true });
        runner.broadcastTicket(id);
        return json(res, 202, ticketView(app, id));
      }
      // A kit sync's ship card (#1100): the server ships or drops the syncs itself, pushed as whoever answered, with no
      // turn. The answer is held mail for the Taskmaster, as a machine job's is.
      if (data.kitSync) {
        const choice = answers[0]?.selected[0];
        if (choice !== KIT_SHIP && choice !== KIT_TRY_AGAIN && choice !== KIT_NOT_NOW) throw new HttpError(400, "Pick one of the card's options");
        let line: string;
        try {
          line = await app.kitSync.decide({ ticket: id, question: data.id }, choice, { id: session.uid ?? -1, name: session.name });
        } catch (err) {
          throw new HttpError(409, thrown(err).message!);
        }
        runner.send(id, session.name, `My answer to the kit sync card: ${choice}.${addedNote}`, [], { answer: { questionId: body.questionId, answers }, hold: true });
        runner.emit(id, 'note', { text: line });
        runner.broadcastTicket(id);
        return json(res, 202, ticketView(app, id));
      }
      // A start card (#1674): the server acts on it with no turn of its own. Start releases the held brief (a chained one
      // still waits for its leader); Split first dismisses it unrun and asks its Taskmaster to split the brief.
      if (data.startCost) {
        const pick = answers[0]?.selected[0];
        if (pick !== START && pick !== SPLIT) throw new HttpError(400, "Pick one of the card's options");
        if (ticket.status === 'closed') throw new HttpError(409, `#${ticket.number} is dismissed: reopen it instead`);
        store.deleteSetting(startHoldKey(id));
        const added = answers[0].other ? ` They added: ${answers[0].other}` : '';
        runner.recordAnswer(id, session.name, `My answer to your start card: ${pick}.${added}`, { answer: { questionId: body.questionId, answers } });
        if (pick === START) {
          if (runner.heldFor(id)) runner.emit(id, 'note', { text: `${session.name} OK'd its start; it starts once its leader's work is in.` });
          else if (store.getTicket(id)?.state === 'parked') runner.unpark(id, session.name, session.name);
          else runner.startHeld(id, session.name, `I picked ${START} on your start card: go ahead.`);
        } else {
          await runner.close(id, `${session.name} picked ${SPLIT} on its start card, so it was dismissed before it ran.`);
          await tellTaskmaster(
            app,
            ticket,
            `${session.name} picked "${SPLIT}" on the start card of #${ticket.number} ${ticket.title} (expected ${money(data.startCost)}): it was dismissed without running.${added} Split its brief (and the handoff it names) into minions expected at ${money(splitCeiling(data.startCost))} or less each, with an "Expected cost" line in each, and start those.`,
            false,
            true,
            'ask',
          );
        }
        await ownWrites();
        return json(res, 202, ticketView(app, id));
      }
      // A budget card's Stop (#1672): stopped as the stop button does. The answer is only recorded (it settles the card):
      // sent, it would start the very turn Stop is for.
      if (data.budget && answers[0]?.selected[0] === CARD_STOP) {
        await stopMinion(app, ticket, session.name);
        runner.recordAnswer(id, session.name, `My answer to your budget card: ${CARD_STOP}. I stopped your turn.`, { answer: { questionId: body.questionId, answers } });
        return json(res, 202, ticketView(app, id));
      }
      if (data.probe) probeCardAnswered(app, id, data.probe, session, answers[0]?.selected[0]); // runner_probe's card (#2608): only its person's Allow counts
      // A pick on the card of a turn that waits for its computer (Build 7 T4): recorded, as the turn it is about is the one that waits. Words or files added to it go in as a message too.
      const added = !!answers[0]?.other || (Array.isArray(body.images) && body.images.length > 0) || (Array.isArray(body.files) && body.files.length > 0);
      // The card of a turn whose needs no place has (machine needs N3) shares Runs on's flag; its own pick is tried first.
      // Its pick holds with words added too; the words then go in as the answer's message below.
      const needsCard = data.runsOn && runner.needsWait.answer(id, data.id, answers[0]?.selected[0]);
      if ((needsCard && !added) || (!needsCard && data.runsOn && runner.runsOn.answer(id, answers[0]?.selected[0]) && !added)) {
        runner.recordAnswer(id, session.name, `My answer to your ${needsCard ? 'Machine needs' : 'Runs on'} card: ${answers[0].selected[0]}.`, { answer: { questionId: body.questionId, answers } });
        return json(res, 202, ticketView(app, id));
      }
      const text = answerText(questions, answers).concat(data.cabalForm && [FORM_GO, 'Start the cabal'].includes(String(answers[0]?.selected[0])) ? `\n\n${approveRoster(app, data.cabalForm, session)}` : ''); // (the old label too, on cards asked before #2270) a Plot's forming card (#2091): its go approves the rows it showed, and the lead reads which
      const answer = { answer: { questionId: body.questionId, answers } };
      const asker = data.asker != null ? store.getTicket(data.asker) : undefined;
      // Held from here, before the first wait: a second answer while this one saves its pictures or a ship is checked is refused.
      deciding.add(card.id);
      try {
        // Pictures and files pasted into the card's box ride in the answer message, as in the composer.
        const files = await messageFiles(app, ticket, body.files);
        // A Taskmaster's card for everyone (#921): kept where the card is, acted on by the Taskmaster that asked.
        if (asker && asker.status !== 'closed') {
          // Saved in both chats: the card's chat shows them on the settled card, the asker's turn reads its own copy.
          const kept = await saveImages(app, ticket, body.images);
          runner.recordAnswer(id, session.name, `My answers to the question card:\n\n${text}`, { ...answer, ...(kept.length ? { images: kept.map((i) => i.name) } : {}) });
          deliverAnswer(app, asker.id, session.name, `My answers to your question card ${asker.project_id !== ticket.project_id ? `in ${store.getProject(ticket.project_id)?.name}'s ${AGENT_NAME} chat` : "for everyone (in the Overlord's chat)"}:\n\n${text}`, {}, await saveImages(app, asker, body.images), files);
        } else {
          // Ship It on a card with its hand-off prepared ships now, with no turn (#1930); else the minion gets the answer, with why.
          const mine = `My answers to your question card:\n\n${text}`;
          const images = await saveImages(app, ticket, body.images);
          // A pick of an option carrying a start (#2050) starts that minion with no turn; held mail for the owner when that was all.
          const starts = (questions as CardQuestion[]).some((q) => q.options.some((o) => o.start)) ? await startPicked(app, store.getTicket(id)!, questions, answers, session, images.length + files.length > 0 || answers.some((a) => a.other)) : null;
          if (starts?.held && !data.stayOpen) {
            runner.recordAnswer(id, session.name, mine, answer, { by: APP_NAME, text: `${mine}\n\n${starts.text}` });
            // Nothing left for people after it (#2175): dismissed now, not hours later by a Taskmaster.
            const left = await leftForPeople(app, id);
            if (!left) await runner.close(id, `Every pick on its card started, so the server dismissed this minion: ${starts.started.join('; ')}.`);
            else runner.emit(id, 'note', { text: `Every pick on its card started; this minion stays open because ${left}.` });
          } else if (starts) deliverAnswer(app, id, session.name, `${mine}\n\n${starts.text}${starts.held ? ` You stay open, as your card said (${data.stayOpen}): carry on.` : ''}`, answer, images, files);
          const why = starts
            ? null
            : await shipOnClick(
                app,
                store.getTicket(id)!,
                { event: card.id, data },
                {
                  by: session.name,
                  uid: session.uid ?? null,
                  picked: answers.flatMap((a) => a.selected),
                  added: images.length + files.length > 0 || answers.some((a) => a.other),
                  record: (held) => runner.recordAnswer(id, session.name, mine, answer, { by: APP_NAME, text: held }),
                },
              );
          if (why !== null) {
            // A go the server left to the minion (#2339): the readouts say it is preparing the ship until it hands off, ships, or its turn ends without.
            const picked = answers.flatMap((a) => a.selected);
            const go = data.kind === 'merge' && picked.length === 1 && isShipOption(picked[0]);
            if (go) store.setSetting(shipPrepKey(id), { by: session.name, at: Date.now(), note: store.getTicket(id)?.note ?? null } satisfies ShipPrep);
            deliverAnswer(app, id, session.name, `${mine}${why ? `\n\n(${APP_NAME} didn't ship it by itself: ${why}.)` : ''}`, answer, images, files);
            // A go that never reached it (a refused send: its payer's sign-in lapsed) has nobody preparing the ship.
            if (go && !runner.busy(id)) {
              store.deleteSetting(shipPrepKey(id));
              runner.broadcastTicket(id);
            }
          }
        }
      } finally {
        deciding.delete(card.id);
      }
      runner.echoOverlordAnswer(ticket, session.name, text, asker && asker.status !== 'closed' ? asker.id : id, session.uid);
      personWrote(ctx);
      return json(res, 202, ticketView(app, id));
    }),
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/secret',
    who: ['person'],
    refuse: 'Only people save secrets',
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { store, runner, secrets } = app;
      // A secret card's Save (#838): the value goes to the store, and the minion hears only the name it was saved as.
      const body = await readJson(req);
      const card = store.eventsOfKinds(id, ['question']).find((e) => JSON.parse(e.data).id === body.questionId);
      const data = card ? JSON.parse(card.data) : null;
      if (!data?.secret) throw new HttpError(404, 'No such secret card');
      if (data.settled) throw new HttpError(409, data.settled.saved ? `Already saved as ${data.settled.saved}` : 'This card was settled in the chat');
      const value = secretValue(body.value);
      const { name, scope } = data.secret as SecretAsk;
      if (scope === 'person' && !session.uid) throw new HttpError(403, 'Sign in as yourself to save your own secret');
      const owner = scope === 'scheme' ? ticket.project_id : session.uid!;
      secrets.put(scope, owner, name, value, session.uid ?? null);
      const settled = { at: Date.now(), by: session.name, saved: name, scope };
      store.setEventData(card!.id, { ...data, settled });
      runner.emit(id, 'question_result', { id: data.id, settled });
      const whose = scope === 'scheme' ? 'for this scheme: every turn in it gets' : `as my own: turns that run as me (${session.name}) get`;
      deliverAnswer(app, id, session.name, `I typed the secret into your card. It's saved as \`${name}\` ${whose} it in the env var $${SECRET_ENV_PREFIX}${name}, from the next turn on. Its value isn't in this chat: use the variable, and never print it.`, { answer: { questionId: data.id, secret: name } });
      personWrote(ctx);
      return json(res, 202, ticketView(app, id));
    },
  },
];
