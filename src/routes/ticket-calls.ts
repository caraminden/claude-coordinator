// What a minion's own turn asks of the server about its minion: status, messages to others, shipping, waits and wakes,
// spend and closing. Who may call each route is its `who` (src/http.ts).
import { azureSpeech } from '../azure-speech.ts';
import { bookSpend, parseSpend } from '../outside-spend.ts';
import { owedHint } from '../owed-steps.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { adminAskRefusal } from '../access.ts';
import { APP_NAME } from '../appname.ts';
import { checkNeed } from '../needs.ts';
import { armForCi, tellTaskmaster } from '../ci-armed.ts';
import { addRunnerWaiter } from '../runners-back.ts';
import { runnerLabel, schemeLabels } from '../ci-runner.ts';
import type { Ticket } from '../db.ts';
import { moveEffort } from '../effort-retros.ts';
import { hostCheckAnswer, type ShotPlace } from '../host-check.ts';
import { readOff } from '../off-thread-reads.ts';
import { landArgs } from '../land.ts';
import { checkHandoff, keepWords, lookLand, startHandoff, startLand } from '../ship-handoff.ts';
import { holdHandoff, laneHandoff, triggerHandoff } from '../armed-handoff.ts';
import { reviewRefusal } from '../review-gate.ts';
import { criticRefusal } from '../critic-gate.ts';
import { parseLearned, queueLesson, touchedFiles } from '../ship-lessons.ts';
import { givenWords, wordsReply } from '../ship-words.ts';
import { MEDIA_TOOLS, refusal, type MediaTool } from '../openrouter.ts';
import { aiUse } from '../ai-use.ts';
import { containerPng } from '../contraption-media.ts';
import { MAX_SENT_REFS } from '../mcp-media.ts';
import { placedNow } from '../machine-turn.ts';
import type { TurnState } from '../runner.ts';
import { turnKey } from '../turn-keys.ts';
import { tripwireConfig, turnEnv } from '../turn-launch.ts';
import { previewPath } from '../previews.ts';
import { repoSlug } from '../prlinks.ts';
import { HttpError, isRecord, json, oneOf, ownWrites, publicOrigin, readJson, slowJson, str, ticketView, type App, type Route, type TicketView, untilSaved } from '../http.ts';
import { ticketRoots } from './files.ts';
import { ensureCoordinatorFor, LINE_FIELDS, schemeTarget } from './projects.ts';
import { fileWakeCall } from '../file-wake.ts';
import { pacificTime, parseWakeTime, relayAfter, type Relay, relayDests } from '../wake.ts';
import { gitOut } from '../git.ts';
import { thrown } from '../thrown.ts';
import { bearer, unparkTicket } from './tickets.ts';

/** Where a turn's screenshot of Citadel runs, and as whom it may shoot (#3251). */
const shotPlace = (app: App, caller: Ticket): ShotPlace => ({
  code: join(import.meta.dirname, '..', '..'),
  scratch: join(app.dataDir, 'shots'),
  files: app.sharedDir(caller),
  env: { ...turnEnv(process.env), COORDINATOR_TICKET: String(caller.id) },
  asker: app.store.getUser(app.store.turnAsker(caller.id) ?? 0)?.login ?? null,
  admin: adminAskRefusal(app.store, caller.id) === null,
});

/** The setting holding the last deploy report that failed (server.ts shows it in the ship line). */
export const DEPLOY_FAILURE = 'deploy-failure';

/** The minion a close's `into` names, where the closing one's ask moved; refused before anything closes. */
function movedInto(app: App, ticket: Ticket | TicketView, body: Record<string, unknown>): Ticket | null {
  if (body.into == null) return null;
  if (body.as !== 'replaced') throw new HttpError(400, 'into goes with as: replaced');
  const into = app.store.getTicketByNumber(ticket.project_id, Number(body.into));
  if (!into || into.id === ticket.id || into.kind === 'coordinator') throw new HttpError(400, `into: no other minion #${body.into} here`);
  return into;
}

export const ticketCallRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/status',
    who: ['person', 'taskmaster'],
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      const body = await readJson(req);
      if (body.status !== 'closed' && body.status !== 'idle') throw new HttpError(400, 'Status must be closed or idle');
      if (ticket.kind === 'coordinator') throw new HttpError(400, 'The Taskmaster cannot be dismissed');
      if (runner.isRunning(id)) throw new HttpError(409, 'Stop the minion before dismissing it');
      // Why it closed, in one word (#1989; Josh, 2026-11-25, "Save one word"): an agent says it, a person's one click doesn't.
      const as = body.status === 'closed' && body.as != null ? { closedAs: body.as } : null;
      if (as) store.props.check(ticket.project_id, as);
      const into = movedInto(app, ticket, body);
      // Already as asked: a second dismissal, or a reopen of a minion that isn't dismissed, changes nothing.
      if ((body.status === 'closed') === (ticket.status === 'closed')) {
        if (as) await store.props.set('minion', id, ticket.project_id, as, session.name);
        // A word said again about a closed minion replaces where its ask went.
        const joined = as && ticket.status === 'closed' ? moveEffort(store, ticket, into) : null;
        if (as) runner.broadcastTicket(id);
        if (joined) {
          await ownWrites();
          runner.broadcastTicket(into!.id);
        }
        return json(res, 200, { ...ticketView(app, id), ...(joined ? { joined } : {}) });
      }
      let joined: string | null = null;
      if (body.status === 'closed') {
        // Before the close, which hands the effort over.
        joined = moveEffort(store, ticket, into);
        const closed = runner.close(id, `${session.name} dismissed this minion.`);
        const word = as && store.props.set('minion', id, ticket.project_id, as, session.name).then(() => runner.broadcastTicket(id));
        await Promise.all([closed, word]);
        if (joined) runner.broadcastTicket(into!.id);
      } else {
        store.updateTicket(id, { status: body.status });
        await ownWrites(); // the broadcast, the worktree check and the reply read it back (#1244)
        runner.emit(id, 'note', { text: `${session.name} reopened this minion.` });
        runner.broadcastTicket(id);
        // Its worktree back now if the sweep removed it (#660), behind any dismissal cleanup on its lane.
        void runner.reopened(id);
        void app.outbox?.poke({ type: 'reopened', ticket: id }); // its held deliveries (wake_at, ADR 0021) go now
      }
      await ownWrites();
      return json(res, 200, { ...ticketView(app, id), ...(joined ? { joined } : {}) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/coordinator',
    who: ['minion'],
    refuse: 'Only a minion can message its Taskmaster',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      // A thread asks its project's coordinator for something only the coordinator can do (message_coordinator).
      const body = await readJson(req);
      const text = str(body.text, 'Message', 10_000);
      const checked = checkNeed(body);
      if ('error' in checked) throw new HttpError(400, checked.error);
      const { need } = checked;
      // A fyi is always held mail (#851), whatever wake says.
      const wake = body.wake !== false && need !== 'fyi';
      const armed = body.when_ci_passes === true ? await armForCi(app, ticket, { coordinator: { text, urgent: body.urgent === true, need, ...(wake ? {} : { wake: false }) } }) : null;
      if (armed) return json(res, 202, { sent: false, armed });
      const held = await tellTaskmaster(app, ticket, text, body.urgent === true, wake, need);
      if (held === true) return json(res, 202, { sent: false, held: true });
      return json(res, 202, { sent: true, ...(held === 'mail' ? { mail: true } : {}) });
    },
  },
  {
    // message_minion (#783): one minion messages another in its own scheme, with the Taskmaster's wake rules
    // (runner.relayMinion) and one loop guard per pair. It never reopens a dismissed one, and the Taskmaster
    // gets a one-line copy as held mail, which wakes nothing.
    method: 'POST',
    path: '/api/tickets/:ticket/minion-message',
    who: ['minion'],
    refuse: 'Only a minion messages another minion this way',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { store, runner } = app;
      const body = await readJson(req);
      const text = str(body.text, 'Message', 10_000);
      const to = Number(body.to);
      if (!Number.isInteger(to) || to <= 0) throw new HttpError(400, 'to must be a minion number');
      // By number in the sender's own scheme: no minion of another scheme can be named.
      const target = store.getTicketByNumber(ticket.project_id, to);
      if (!target || target.kind === 'coordinator') throw new HttpError(404, `There is no minion #${to} in this scheme. Another scheme's minions are reached through the Taskmaster (message_coordinator).`);
      if (target.id === ticket.id) throw new HttpError(400, 'That is you');
      if (target.status === 'closed') throw new HttpError(409, `#${to} is dismissed, and a message from a minion never reopens one. Ask the Taskmaster (message_coordinator) to reopen it or to pass this on.`);
      const author = `#${ticket.number} ${ticket.title}`;
      // unpark (Cara, 2026-11-16: "minions that are waiting on other minions should be woken without taskmaster involvement"):
      // the same unpark as the Taskmaster's, and this message is what wakes it. Not a chain a person put on hold.
      const unparks = body.unpark === true && runner.parked(target);
      if (unparks) {
        if (app.waiters.chains().some((c) => c.ticket === target.id && c.held)) throw new HttpError(409, `#${to} is on hold: only a person's Unseal or the Taskmaster starts it. Ask the Taskmaster (message_coordinator).`);
        await unparkTicket(app, target, `#${ticket.number}`, author, true);
      }
      const held = runner.relayMinion(ticket.id, target.id, author, text, body.urgent === true || unparks, body.wake !== false || unparks, unparks);
      if (unparks && held === true && target.state === 'parked' && !runner.isRunning(target.id)) {
        store.updateTicket(target.id, { state: 'parked' });
        runner.emit(target.id, 'note', { text: 'The loop guard held the message that unsealed it, so it stays sealed.' });
        runner.broadcastTicket(target.id);
      }
      if (held !== true) {
        const how = held === 'parked' ? 'Left for' : held ? 'Left held mail for' : unparks ? 'Unsealed and sent to' : 'Sent';
        runner.emit(ticket.id, 'note', { text: `${how} #${target.number} ${target.title}: ${text}` });
      }
      return json(res, 202, { held, number: target.number, title: target.title, state: target.state });
    },
  },
  {
    // read_minion (#783): another minion's line, worktree and recent chat, for its scheme's minions. Only
    // the chat's words: no cards, tool calls, approvals, attachments or costs.
    method: 'GET',
    path: '/api/tickets/:ticket/peer',
    who: ['minion'],
    refuse: 'Only a minion reads another this way',
    async handler({ res, url, app, ticket }) {
      const { store, runner } = app;
      const n = Number(url.searchParams.get('number'));
      const last = Math.min(Math.max(Number(url.searchParams.get('last')) || 10, 1), 50);
      const target = Number.isInteger(n) && n > 0 ? store.getTicketByNumber(ticket.project_id, n) : undefined;
      if (!target || target.kind === 'coordinator') throw new HttpError(404, `There is no minion #${n} in this scheme`);
      const v = runner.view(target);
      // Its spend against its budget too (#1114), which list_tickets' lines leave out.
      const line = { ...Object.fromEntries(LINE_FIELDS.map((k) => [k, v[k]])), cost: v.cost, budget: v.budget, ...(target.cwd ? { worktree: target.cwd } : {}) };
      await store.allWritten();
      return json(res, 200, { ticket: line, ...(await readOff(store.db, 'readableEvents', { id: target.id, last })) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/deploy',
    who: ['minion'],
    refuse: 'Only the deploying minion can report its deploy',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { id } = ticket;
      const { store, runner, waiters } = app;
      // tools/deploy.sh, run for this minion, reports how its queued restart went. A failure shows as
      // an error and pushes, so a deploy that rolled back or gave up is never silent. A warning (live,
      // but the push to GitHub failed) is just as loud, yet still counts as live.
      const body = await readJson(req);
      const text = str(body.text, 'Report', 4000);
      const failed = body.ok === false;
      const loud = failed || body.warn === true;
      (loud ? console.error : console.log)(`Deploy report for minion ${id}: ${text}`);
      const event = runner.emit(id, loud ? 'error' : 'note', { text });
      if (loud) app.notify(id, { kind: 'error', text, eventId: event.id });
      app.urgentFixes?.deployReported(APP_NAME, id, !failed, text);
      app.shipHolds?.deployReported(ticket.project_id, APP_NAME, id, !failed, text);
      await untilSaved(() => store.shipWords.deployReported(ticket, !failed, text)); // a refusal would have deploy.sh post it all again
      if (failed) store.setSetting(DEPLOY_FAILURE, { text, head: waiters.head });
      // A failed deploy leaves the minion in pending-deploy, so the error stays in view.
      const dismissed = !failed && runner.deployLive(id);
      return json(res, 201, { dismissed });
    },
  },
  {
    // The host_check tool (#621): the host's read-only checks (masked database, a user unit's journal and status) for a turn in a container.
    method: 'POST',
    path: '/api/host-check',
    who: ['minion', 'taskmaster'],
    refuse: 'Only a turn can run host checks',
    async handler({ req, res, app, caller }) {
      const body = await readJson(req);
      // The database holds every scheme's chat, so only a turn whose person sees every scheme reads it (db.ts canSee).
      // A judge replay reads it too (#2074), and runs in the caller's worktree with the environment a land gets.
      const reads = body?.what === 'db' || body?.what === 'judge_replay';
      const refused = reads ? adminAskRefusal(app.store, caller!.id) : null;
      if (refused) throw new HttpError(403, refused);
      const { systemctl, journalctl } = app.services.opts;
      const own = body?.what === 'judge_replay' && caller!.kind === 'ticket' && caller!.cwd ? caller! : null;
      const worktree = own ? { cwd: own.cwd!, env: app.runner.hostEnv(own, bearer(req)) } : null;
      // A turn's screenshot of Citadel (#3251): its asker's own view, or anyone's when they see every scheme.
      const shot = body?.what === 'shot' ? shotPlace(app, caller!) : null;
      // A slow judge's replay outlasts the MCP server's fetch unless the answer beats (#2100).
      return slowJson(res, hostCheckAnswer({ db: join(app.dataDir, 'coordinator.db'), systemctl, journalctl, worktree, shot }, body));
    },
  },
  {
    // The land tool (src/land.ts): run tools/land.sh in this minion's worktree on the host, for a turn in a container.
    method: 'POST',
    path: '/api/tickets/:ticket/land',
    who: ['minion'],
    refuse: 'Only the minion itself can ship its branch',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      // { fix: true }: LAND_FIX=1, for the fix of a commit whose deploy was rolled back (tools/land.sh's bad_check). No body from older tools.
      const body = (req.headers['content-type'] ?? '').startsWith('application/json') ? await readJson(req) : {};
      if (ticket.kind !== 'ticket' || !ticket.cwd) throw new HttpError(403, 'Only a minion with a worktree lands with tools/land.sh');
      // Any scheme's: a container turn that ran land.sh itself couldn't see the host's landings in line (#574).
      if (!existsSync(join(ticket.cwd, 'tools', 'land.sh'))) throw new HttpError(404, 'This worktree has no tools/land.sh: land the way the scheme instructions say');
      // Only a minion's own bearer token gets here (who: minion).
      const token = bearer(req);
      const env = app.runner.hostEnv(ticket, token);
      if (body?.fix === true) env.LAND_FIX = '1';
      if (body?.outage === true) env.LAND_URGENT = '1'; // { outage: true }: its restart skips deploy.sh's starved-box hold (#1417)
      // { into, files, full, build }: land.sh's build-branch forms (#597), checked to the shapes it accepts.
      let args: string[];
      try {
        args = landArgs(body ?? {}, ticket.cwd);
      } catch (err) {
        throw new HttpError(400, thrown(err).message!);
      }
      const unjudged = await criticRefusal(app.store.reviews, ticket, args, body?.fix === true);
      if (unjudged) throw new HttpError(400, unjudged);
      const unread = await reviewRefusal(app.store, ticket, args);
      if (unread) throw new HttpError(400, unread);
      return json(res, 202, await startLand(app, ticket, ticket.cwd, env, args, body ?? {}));
    },
  },
  {
    // generate_image, edit_image, generate_audio and generate_speech (#717, #808): the server calls OpenRouter on the key of the person this
    // turn runs for (ticket.person_id), booked against their monthly cap; the turn never sees the key.
    method: 'POST',
    path: '/api/tickets/:ticket/openrouter',
    who: ['minion'],
    refuse: 'Only the minion itself can make media in its folders',
    async handler({ req, res, app, ticket }) {
      const body = (await readJson(req)) ?? {};
      if (ticket.kind !== 'ticket' || !ticket.cwd) throw new HttpError(403, 'Only a minion with a worktree makes media');
      const tool = oneOf(body.tool, MEDIA_TOOLS, 'tool') as MediaTool | null;
      if (!tool) throw new HttpError(400, `tool must be one of: ${MEDIA_TOOLS.join(', ')}`);
      const args = isRecord(body.args) ? body.args : {};
      // provider "azure" (#842): any minion of the scheme spends the scheme's own key, with no per-person cap (the scheme's outside-spend cap only warns): raw SSML to Azure Speech on the scheme's own key, booked to the scheme as outside spend (#839), not OpenRouter.
      if (tool === 'generate_speech' && args.provider === 'azure') {
        return json(
          res,
          200,
          await azureSpeech(
            args,
            { roots: ticketRoots(app, ticket) },
            {
              secret: (name) => app.secrets.get('scheme', ticket.project_id, name),
              book: (s) => bookSpend(app, ticket, s),
            },
          ),
        );
      }
      if (args.provider !== undefined && args.provider !== 'openrouter') throw new HttpError(400, "provider is 'openrouter' (the default) or 'azure'");
      return json(res, 200, await app.openrouter.tool(tool, args, { userId: ticket.person_id, ticketId: ticket.id, projectId: ticket.project_id, roots: ticketRoots(app, ticket) }));
    },
  },
  {
    // generate_image_codex from a turn on a computer where Codex can't run (#3213): the picture is made here, in the own
    // container of the person that turn runs for, and goes back as bytes. No sign-in leaves this server.
    method: 'POST',
    path: '/api/tickets/:ticket/codex-image',
    who: ['minion'],
    refuse: "Only the minion itself can make pictures on its person's Codex",
    async handler({ req, res, app, ticket }) {
      // Room for the refs as base64, and the prompt.
      const body = await readJson(req, Math.ceil(MAX_SENT_REFS * 1.4) + 100_000);
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt || prompt.length > 8000) throw new HttpError(400, 'prompt is required, at most 8000 characters');
      if (!Array.isArray(body.refs) || body.refs.length > 5) throw new HttpError(400, 'refs is a list of up to 5 images');
      const refs = body.refs.map((r: unknown) => {
        if (!isRecord(r) || typeof r.data !== 'string' || !/^\.(png|jpe?g|gif|webp)$/.test(String(r.ext))) throw new HttpError(400, 'each ref is a png, jpg, gif or webp image: { ext, data }');
        return { ext: String(r.ext), bytes: Buffer.from(r.data, 'base64') };
      });
      if (ticket.kind !== 'ticket' || !app.runner.isRunning(ticket.id)) throw new HttpError(409, "Only a running minion turn makes pictures on its person's Codex");
      // Whose turn it is comes from the server's own record of the running turn, never from the call.
      const person = app.store.getUser(app.store.getSetting<TurnState>(turnKey(ticket.id))?.person ?? 0);
      if (!person) throw new HttpError(409, "This turn runs for nobody's own login, so there is no Codex sign-in to use");
      const why = app.runner.codexWhy(person.id);
      const at = app.claude.codexContainer(person.id);
      if (why || !at) {
        const dir = app.runner.turnDir(ticket.id);
        const machine = (dir && (await placedNow(dir))?.name) || 'the computer this turn runs on';
        throw refusal(
          503,
          'codex_not_ready',
          `No picture was made: Codex can't run for ${person.name} on either computer checked, ${machine} (this turn's) or perigee. On perigee, for ${person.name}: ${why ?? 'your own Claude container is not there yet, so link your Claude in Settings first'}. Once that is done, pictures work from any computer. Until then use generate_image_gemini, if they are signed in to Gemini on this turn's computer, else generate_image (OpenRouter).`,
        );
      }
      // The ceiling they set, by their last known usage; the driver reads the live limits before it draws (overPace).
      const past = app.runner.planUsage.altPast('codex', person.id);
      if (past) throw refusal(429, 'codex_over_pace', `${past}. Use generate_image_gemini for this one, if they are signed in to Gemini on this turn's computer, else generate_image (OpenRouter).`);
      // The caller hung up (its turn was stopped): stop drawing, so it doesn't go on spending their plan.
      const gone = new AbortController();
      res.once('close', () => gone.abort());
      const where = { ...at, tripwire: tripwireConfig(0, at.configDir, false), use: aiUse(app.store, person.id), podman: 'podman' };
      const made = containerPng('codex', where, prompt, refs, body.transparent === true ? ['--transparent'] : [], undefined, gone.signal);
      // A picture takes minutes, past which the status can't change (slowJson): a failure is an `error` in a 200.
      return slowJson(
        res,
        made.then(
          ({ png, usage }) => ({ png: png.toString('base64'), usage }),
          (err) => ({ error: thrown(err).message }),
        ),
      );
    },
  },
  {
    // report_spend (#839): a minion books what an outside API call cost to its scheme's month.
    method: 'POST',
    path: '/api/tickets/:ticket/spend',
    who: ['minion'],
    refuse: 'Only the minion itself can report its spend',
    async handler({ req, res, app, ticket }) {
      return json(res, 200, await bookSpend(app, ticket, parseSpend(await readJson(req))));
    },
  },
  {
    // log_learned (#1119): a pull-request ship's three lines; hand_off_land takes them as learned instead.
    method: 'POST',
    path: '/api/tickets/:ticket/learned',
    who: ['minion'],
    refuse: 'Only the minion itself logs what it learned',
    async handler({ req, res, app, ticket }) {
      const body = (await readJson(req)) ?? {};
      const lines = parseLearned(body.learned);
      if (lines === null) throw new HttpError(400, 'learned is text: up to three lines, or "nothing"');
      const files = ticket.cwd ? await touchedFiles(ticket.cwd) : [];
      const row = queueLesson(app.store, app.dataDir, ticket, lines, files, 'tool', (text) => void tellTaskmaster(app, ticket, text, false, true, 'fyi', true).catch((e) => console.error(`Ship lessons repeat alert failed: ${e?.message ?? e}`)));
      app.store.shipWords.say(ticket, givenWords(body), 'pr');
      return json(res, 200, { id: row.id, lines: row.lines, files: row.files.length, words: wordsReply(body, app.store.shipWords.waiting(ticket.id, 'pr')) });
    },
  },
  {
    // hand_off_land (#706): the server runs tools/land.sh and reports it (LandHandoffs in src/land.ts), so the minion ends its turn now.
    method: 'POST',
    path: '/api/tickets/:ticket/land/handoff',
    who: ['minion'],
    refuse: 'Only the minion itself can ship its branch',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const body = (await readJson(req)) ?? {};
      const mine = app.store.getTicket(ticket.id)!;
      const ready = await checkHandoff(app, mine, body, bearer(req));
      await keepWords(app, mine, ready.words ?? null);
      // `when` arms it on its flake proof or on something going live (#2089); a pipeline change waits for the pipeline lane,
      // armed (#2046): the server ships it when the lane is its own, or it may ship beside the holder.
      const armed = (await triggerHandoff(app, mine, body)) ?? (await laneHandoff(app, mine, body)) ?? holdHandoff(app, mine, body, ready.h);
      if (armed) return (app.runner.shipHandedOff(mine.id), json(res, 202, { ok: true, armed, words: wordsReply(body, app.store.shipWords.waiting(mine.id, 'ship')) }));
      if (!(await startHandoff(app, mine, ready, { kind: 'minion' }))) throw new HttpError(409, 'A landing already runs for this minion: wait for its report');
      return json(res, 202, { ok: true, words: wordsReply(body, app.store.shipWords.waiting(mine.id, 'ship')) });
    },
  },
  {
    method: 'GET',
    path: '/api/tickets/:ticket/land',
    who: ['minion'],
    refuse: 'Only the minion itself can ship its branch',
    handler: async ({ res, app, ticket }) => {
      const run = await lookLand(app, ticket.id);
      if (!run) throw new HttpError(404, 'Nothing has started shipping for this minion');
      return json(res, 200, run);
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/preview',
    who: ['person', 'taskmaster', 'minion'],
    async handler(ctx) {
      const { res, url, app, ticket } = ctx;
      const { id } = ticket;
      const { store } = app;
      // start_preview: (re)start this minion's preview from its worktree as it is now.
      if (!app.previews) throw new HttpError(403, 'A preview has no previews of its own');
      await app.previews.start(ticket);
      return json(res, 200, { url: `${publicOrigin(ctx.req, app.preview)}/${previewPath(id)}` });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/wake',
    who: ['person', 'taskmaster', 'minion'],
    async handler(ctx) {
      const { req, res, ticket, app } = ctx;
      const { id } = ticket;
      const { store, waiters } = app;
      // wake_when_live: the minion itself, or its Taskmaster for it, waits for a commit (or the next
      // deploy) to be live.
      if (ticket.kind === 'coordinator') throw new HttpError(403, 'Only minions wait on deploys');
      const body = await readJson(req);
      const reason = str(body.reason, 'Reason', 1000);
      let commit: string | null = null;
      const elsewhere = await waiters.elsewhere(id);
      if (body.commit == null || body.commit === '') {
        if (elsewhere) throw new HttpError(400, "This scheme has no deploys; give the commit you're waiting on");
      } else {
        // Elsewhere, only the scheme's own commits can ever be on its main.
        commit = await waiters.resolve(String(body.commit), store.getProject(ticket.project_id)?.repo_dir ?? null, !!elsewhere);
        if (!commit) throw new HttpError(400, `No commit ${String(body.commit).slice(0, 40)} in ${elsewhere ? '' : 'the live checkout or '}the scheme's repo`);
      }
      const waiting = await waiters.add(id, commit, reason);
      app.runner.broadcastTicket(id); // a sealed row moves to Waiting (#718)
      return json(res, 201, { waiting, commit, head: waiters.head, merged: !!elsewhere });
    },
  },
  {
    // relay_when_live: a note for another scheme's Taskmaster or a minion of this scheme, sent as held mail once a commit is live.
    // The minion's own Taskmaster sees the full text now (held mail, no wake), so it can notice if something is off.
    method: 'POST',
    path: '/api/tickets/:ticket/relay-when-live',
    who: ['minion'],
    refuse: 'Only a minion queues a relay',
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const { store, runner, waiters } = app;
      const body = await readJson(req);
      const mine = () => waiters.relays(ticket.id).map((r) => ({ id: r.id, to: 'scheme' in r.to ? r.to.scheme : `#${r.to.number}`, commit: r.commit, after: (r.after ?? []).map((a) => a.number), text: r.text }));
      if (body.cancel != null) {
        const r = waiters.cancelRelay(ticket.id, Number(body.cancel));
        if (!r) throw new HttpError(404, `No pending relay ${Number(body.cancel)} of yours`);
        const taskmaster = store.ownerCoordinator(ticket);
        if (taskmaster) runner.leaveMail(taskmaster.id, `#${ticket.number} ${ticket.title}`, `(for your tracking; nothing to do) #${ticket.number} cancelled its relay to ${'scheme' in r.to ? r.to.scheme : `#${r.to.number}`}.`);
        return json(res, 200, { cancelled: r.id, relays: mine() });
      }
      if (body.to == null) return json(res, 200, { relays: mine() });
      const text = str(body.text, 'Text', 10_000);
      const targets = [...new Set((Array.isArray(body.to) ? body.to : [body.to]).map((t: unknown) => String(t).trim()).filter(Boolean))] as string[];
      if (!targets.length) throw new HttpError(400, 'Say who it is for in `to`');
      if (targets.length > 20) throw new HttpError(400, 'At most 20 recipients in one call');
      const tos: Relay['to'][] = [];
      for (const target of targets) {
        if (/^#?\d+$/.test(target)) {
          const n = Number(target.replace('#', ''));
          const m = store.getTicketByNumber(ticket.project_id, n);
          if (!m || m.kind === 'coordinator') throw new HttpError(404, `There is no minion #${n} in this scheme`);
          if (m.id === ticket.id) throw new HttpError(400, 'That is you');
          tos.push({ minion: m.id, number: m.number! });
        } else {
          const { project } = schemeTarget(app, ticket, target);
          tos.push({ scheme: project.name, taskmaster: (await ensureCoordinatorFor(app, project, null)).id }); // not for a member: the Overlord (#919)
        }
      }
      const after = await relayAfter(store, waiters, ticket, body.after);
      const elsewhere = !!(await waiters.elsewhere(ticket.id)); // with `after` and no commit, the live head (elsewhere: the scheme's main) stands in for the caller's own work: a design minion has none
      const repoDir = store.getProject(ticket.project_id)?.repo_dir ?? null;
      const stand = body.after == null ? null : elsewhere ? repoDir && (await gitOut(['rev-parse', 'main'], repoDir)) : waiters.head;
      const own = stand || (ticket.cwd ? await gitOut(['rev-parse', 'HEAD'], ticket.cwd) : null);
      const commit = body.commit == null || body.commit === '' ? own : await waiters.resolve(String(body.commit), repoDir, elsewhere);
      if (!commit) throw new HttpError(400, body.commit ? `No commit ${String(body.commit).slice(0, 40)} in the live checkout or the scheme's repo` : 'No commit to wait for: commit the work first, or give a commit');
      const added = [];
      for (const to of tos) added.push({ to, ...(await waiters.addRelay({ ticket: ticket.id, to, text, commit, ...(after.length ? { after } : {}) })) });
      const taskmaster = store.ownerCoordinator(ticket);
      const queuedRs = added.filter((a) => a.queued).map((a) => a.relay);
      const sentRs = added.filter((a) => !a.queued).map((a) => a.relay);
      const dest = relayDests(added.map((a) => a.relay));
      const once = `${commit.slice(0, 7)}${after.length ? ` and ${after.map((a) => `#${a.number}`).join(', ')}'s work` : ''}`;
      // One note for the whole call, naming every recipient (#1001).
      if (queuedRs.length && taskmaster) runner.leaveMail(taskmaster.id, `#${ticket.number} ${ticket.title}`, `(for your tracking; nothing to do) #${ticket.number} will send this to ${relayDests(queuedRs)} once ${once} is live: ${text}`);
      if (sentRs.length) waiters.sent(sentRs);
      const short = text.length > 200 ? text.slice(0, 200) + '…' : text;
      if (queuedRs.length) runner.emit(ticket.id, 'note', { text: `Relay to ${relayDests(queuedRs)} queued until ${once} is live: ${short}` });
      if (sentRs.length) runner.emit(ticket.id, 'note', { text: `Relay to ${relayDests(sentRs)} sent: ${commit.slice(0, 7)} was live already: ${short}` });
      const queued = queuedRs.length > 0;
      const relay = queuedRs[0] ?? added[0].relay;
      return json(res, 201, { queued, id: relay.id, ids: queuedRs.map((r) => r.id), commit, ...(body.after != null ? { after: after.map((a) => a.number) } : {}), to: dest, relays: mine() });
    },
  },
  {
    // wake_at (#722): the minion or Taskmaster itself sets, lists or cancels timed wakes in its own chat.
    method: 'POST',
    path: '/api/tickets/:ticket/wake-at',
    who: ['self'],
    refuse: 'Only the minion or Taskmaster itself can set a wake in its chat',
    async handler(ctx) {
      const { req, res, ticket, app, session } = ctx;
      const { timedWakes: wakes, runner } = app;
      const body = await readJson(req);
      const view = (list = wakes.list(ticket.id)) => list.map((w) => ({ id: w.id, at: w.at, when: pacificTime(w.at), note: w.note }));
      if (body.cancel != null) {
        const w = wakes.list(ticket.id).find((o) => o.id === Number(body.cancel));
        if (!w || !wakes.cancel(ticket.id, w.id)) throw new HttpError(404, `No pending wake ${Number(body.cancel)} in this chat`);
        runner.emit(ticket.id, 'note', { text: `Wake cancelled: ${pacificTime(w.at)}: ${w.note}` });
        return json(res, 200, { cancelled: w.id, wakes: view() });
      }
      if (body.at == null) return json(res, 200, { wakes: view() });
      const note = str(body.note, 'Note', 1000);
      let w;
      try {
        w = wakes.add(ticket.id, parseWakeTime(String(body.at)), note, session.name);
      } catch (err) {
        throw new HttpError(400, thrown(err).message!);
      }
      // The row people see until it fires; the wake itself arrives as a message.
      runner.emit(ticket.id, 'note', { text: `Wake set for ${pacificTime(w.at)}: ${note}` });
      return json(res, 200, { set: view([w])[0], wakes: view() });
    },
  },
  {
    // wake_when_file (src/file-wake.ts): the minion itself arms, lists or cancels its waits on a shared-folder file.
    method: 'POST',
    path: '/api/tickets/:ticket/wake-file',
    who: ['self'],
    refuse: 'Only the minion or Taskmaster itself can set a file wake in its chat',
    handler: async ({ req, res, ticket, app, session }) => json(res, 200, await fileWakeCall(app, ticket, session.name, await readJson(req))),
  },
  {
    // The list chip's Cancel (ADR 0021 step 7): a person drops one of the outbox's waiting rows for this minion.
    method: 'POST',
    path: '/api/tickets/:ticket/waits/:wait/cancel',
    who: ['person'],
    refuse: 'Only people cancel a wait from the list',
    async handler({ res, app, ticket, params, session }) {
      const row = app.store.getDelivery(Number(params.wait));
      if (!row || row.to_kind !== 'minion' || row.to_id !== ticket.id) throw new HttpError(404, 'No such wait on this minion');
      // A chain's row is its held brief: dropping it would leave the minion sealed with nothing to start it.
      if (row.kind === 'chain') throw new HttpError(409, "That wait is this minion's brief: Start now starts it, or dismiss the minion");
      if (!app.outbox?.cancel(row.id, `cancelled by ${session.name}`)) throw new HttpError(409, 'It already went out or was cancelled');
      app.runner.broadcastTicket(ticket.id);
      return json(res, 200, { cancelled: row.id });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/wake-runners',
    who: ['minion'],
    async handler(ctx) {
      const { req, res, ticket, app } = ctx;
      // wake_when_runners_back (#541): a landing sealed because CI gave no verdict waits for the scheme's runners.
      const project = app.store.getProject(ticket.project_id);
      if (!repoSlug(project?.repo_url ?? null)) throw new HttpError(400, "This scheme's repo isn't on GitHub, so it has no runners to watch");
      const label = runnerLabel(project!.name);
      if (!label) throw new HttpError(409, `${project!.name}'s name has no letters a-z or digits to make a runner label from, so no runner can match`);
      const body = await readJson(req);
      addRunnerWaiter(app.store, ticket.id, str(body.reason, 'Reason', 1000), app.outbox, body.starved === true ? Date.now() : undefined); // #2350: waits for a finished job
      app.runner.broadcastTicket(ticket.id); // a sealed row moves to Waiting (#718)
      return json(res, 201, { label, labels: schemeLabels(project!.name) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/close',
    who: ['minion'],
    refuse: 'A minion may only be dismissed by itself',
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { runner } = app;
      // A thread closes itself once its current turn ends (close_self); the token decides which thread.
      const body = await readJson(req);
      const reason = typeof body.reason === 'string' && body.reason.trim() ? str(body.reason.trim(), 'Reason', 500) : null;
      // A state ready is cleared rather than refused (#480): a finished minion sets it by habit before close_self.
      const kept = runner.keptOpen(id, true);
      if (kept) throw new HttpError(409, `Not dismissed: ${kept}. Leave the minion open for them; if nothing is left for people (the card was answered in the chat, or there is nothing to try), settle the card or clear the state first. If it stays open, say why in your reply.${owedHint(app.store, id)}`);
      const cleared = app.store.getTicket(id)!.state === 'ready';
      // Checked before the close, written after it: a refused one leaves no word.
      if (body.as != null) app.store.props.check(ticket.project_id, { closedAs: body.as });
      const into = movedInto(app, ticket, body);
      if (!runner.closeAfterTurn(id, reason)) throw new HttpError(409, 'The minion is not mid-turn');
      const word = body.as != null ? app.store.props.set('minion', id, ticket.project_id, { closedAs: body.as }, session.name) : null;
      const joined = moveEffort(app.store, ticket, into); // before any wait: the turn may end, and close it, meanwhile
      await word;
      return json(res, 202, { ...ticketView(app, id), cleared, ...(joined ? { joined } : {}) });
    },
  },
];
