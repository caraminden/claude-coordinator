// One minion's (or Taskmaster's) chat and state: what people, its Taskmaster and the minion itself
// may do to it. Who may call each route is its `who` (src/http.ts).
import { tapRefusal } from '../card-hold.ts';
import { money, startHoldKey } from '../minion-budget.ts';
import { isAbsolute, join, sep } from 'node:path';
import { cleanPluginPicks, lines } from '../approvals.ts';
import { APP_NAME } from '../appname.ts';
import { AGENT_NAME, type Session } from '../auth.ts';
import { commentMessage } from '../artifacts.ts';
import { replyToKey } from '../ci-armed.ts';
import { CLAUDE_MODELS, pickReason } from '../../public/model-table.js';
import { EFFORTS, MODELS, PERSON_NOTE_MAX, TICKET_STATES, type Ticket, type TicketState } from '../db.ts';
import { unsealedBy } from '../held-mail.ts';
import { eventsAfter, gapPage, historyPage } from '../history.ts';
import { factsText, liveFacts } from '../live-facts.ts';
import { shipRisk, shipRiskText } from '../ship-risk.ts';
import { readOff } from '../off-thread-reads.ts';
import { GLOBAL_OWNER } from '../properties.ts';
import { NOTIFY_STATES } from '../push.ts';
import { addMention, clearMentions, mentionedIn } from '../mentions.ts';
import { MAX_UPLOAD_BYTES, saveUpload } from '../uploads.ts';
import { cleanPaths, defaultBranch, diffSize, LIMITS, overLimit, type BatchRow, type ReviewSpec } from '../ultrareview.ts';
import { sendIdOf, sendOnce } from '../send-ids.ts';
import { SIDE_MAX_CHARS } from '../side-ask.ts';
import { chatCommands } from '../slash-commands.ts';
import { buildNumber, HttpError, json, jsonText, type JsonBody, oneOf, ownWrites, readJson, replyList, str, ticketView, workflowSwitch, machinePicks, mediaSwitch, type App, type Ctx, type Route, type TicketView } from '../http.ts';
import { fileUploadsDir, messageFiles, resolveTicketFile, saveImages } from './files.ts';
import { postPlan } from '../plan-cards.ts';

export { postPlan };
import { ensureCoordinatorFor } from './projects.ts';
import { takeOffChain } from '../wake.ts';
import { thrown } from '../thrown.ts';
import { stopMinionShip } from '../ship-stop.ts';
import { cabalLead, putOnCabal } from './cabals.ts';
import { placeChange } from './workers.ts';

/** A minion's plugin picks (#361) as stored, from its scheme's optional folders; a Taskmaster loads none. */
/**
 * Set a minion's label fields from a PATCH body or a reply's status trailer (#711): any of title, state, note, replies,
 * build, model, effort, workflow and plugin_dirs, with their checks (a bad one throws HttpError). `name` is who set
 * them and `caller` the agent's ticket, if an agent did. Returns why a pending close_self was cancelled, if it was.
 */
export function setLabels(app: App, ticket: Ticket | TicketView, body: Record<string, unknown>, name: string, caller: number | null): string | null {
  const { id } = ticket;
  const { store, runner } = app;
  // Any of title, state, note, replies, build, model, effort, workflow and plugin_dirs; null (or "") clears all but the title.
  const fields: Partial<Pick<Ticket, 'title' | 'state' | 'note' | 'replies' | 'build' | 'model' | 'effort' | 'workflow' | 'plugin_dirs' | 'machines' | 'media' | 'picked_because'>> = {};
  if (body.model !== undefined) fields.model = oneOf(body.model, MODELS, 'Model');
  if (body.workflow !== undefined) fields.workflow = workflowSwitch(body.workflow, ticket);
  if (body.plugin_dirs !== undefined) fields.plugin_dirs = pluginPicks(store, ticket, body.plugin_dirs);
  if (body.machines !== undefined || body.media !== undefined) {
    if (ticket.kind === 'coordinator') throw new HttpError(400, 'Only minions name machines and media tools');
    if (caller === id) throw new HttpError(400, "A minion can't hand itself machines or media tools: ask the Taskmaster");
  }
  if (body.machines !== undefined) fields.machines = machinePicks(store, ticket, body.machines);
  if (body.media !== undefined) fields.media = mediaSwitch(body.media);
  if (body.effort !== undefined) fields.effort = oneOf(body.effort, EFFORTS, 'Effort');
  if (body.title !== undefined) fields.title = str(body.title, 'Title', 120);
  if (body.state !== undefined) fields.state = oneOf(body.state === 'sealed' ? 'parked' : body.state, TICKET_STATES, 'State') as TicketState | null;
  if (body.note !== undefined) fields.note = body.note ? str(body.note, 'Note', 60) : null;
  if (body.build !== undefined) fields.build = buildNumber(body.build);
  if (body.replies !== undefined) fields.replies = replyList(body.replies);
  // Complete always says what's left (#547; Josh, 2026-11-11): its note comes with it, and stays while it holds.
  const clearsNote = ticket.state === 'complete' && body.state === undefined && body.note !== undefined;
  if ((body.state === 'complete' || clearsNote) && !fields.note) {
    throw new HttpError(400, 'State complete needs a note in the same call saying what is left: "nothing left", or what people should read now ("read: the PR #12 report"), at most 60 characters. Link the files themselves in your reply');
  }
  // Off its start_after chain, still sealed (#1823): its held brief becomes held mail, read when it is unsealed or messaged with unpark.
  if (body.start_after !== undefined) {
    if (body.start_after !== null) throw new HttpError(400, 'start_after can only be set to null here: it takes a minion off its chain (a chain is made by create_ticket)');
    if (ticket.kind === 'coordinator' || caller === id) throw new HttpError(400, `A minion can't take itself, or the ${AGENT_NAME}, off a chain`);
    if (!takeOffChain(ticket, name, { store, runner, waiters: app.waiters }, body.note === undefined)) throw new HttpError(409, `#${ticket.number} isn't sealed waiting on another minion's work`);
  }
  // A cabal's board (#2090): the Taskmaster or a person puts a minion on one, never the minion itself.
  // Checked here, done after the other fields: a refused field leaves it where it was.
  if (body.cabal !== undefined) {
    if (caller === id) throw new HttpError(400, "A minion can't put itself on a Plot or take itself off one: ask the Taskmaster");
    if (body.cabal !== null) cabalLead(store, ticket.project_id, body.cabal, id, typeof body.title === 'string' ? body.title : ticket.title);
  }
  // The view's replies are a list; compare the stored JSON. Nor does a minion's own status line touch a seal its turn carries on under (#2980).
  const stored = store.getTicket(id)!;
  for (const k of Object.keys(fields) as (keyof typeof fields)[]) if (fields[k] === stored[k] || ((k === 'state' || k === 'note') && caller === id && runner.sealKept(id))) delete fields[k];
  // Clearing a sealed minion's state unseals it (#718): update_ticket's way for the Taskmaster. Not the minion's own.
  const unparks = 'state' in fields && fields.state === null && caller !== id && runner.parked(stored);
  if (unparks) delete fields.state;
  let closeCancelled: string | null = null;
  if (Object.keys(fields).length) {
    // A new model or effort changes why it runs where it does (#1061): a Taskmaster's change is a step-up after a stall, a person's is theirs.
    if ('model' in fields || 'effort' in fields) {
      fields.picked_because = pickReason(caller !== null && caller !== id ? 'step-up' : name, null, 'model' in fields ? (fields.model ?? null) : stored.model, 'effort' in fields ? (fields.effort ?? null) : stored.effort, typeof body.pick_reason === 'string' ? body.pick_reason.slice(0, 200) : '');
      store.addPick(id, 'model' in fields ? (fields.model ?? null) : stored.model, 'effort' in fields ? (fields.effort ?? null) : stored.effort, caller !== null && caller !== id ? 'Taskmaster' : name, fields.picked_because!);
    }
    store.updateTicket(id, fields, caller === id ? { kind: 'minion' } : { kind: caller === null ? 'person' : 'agent', name });
    if (fields.state === 'pending-deploy') runner.deployPending(id);
    if (fields.state) closeCancelled = runner.closeCancelled(id, caller !== id);
    if ('build' in fields) store.props.setBuild(id, fields.build ?? null, name);
    const who = caller === id ? 'Claude' : name;
    if (fields.title) runner.emit(id, 'note', { text: `${who} renamed this minion from "${ticket.title}" to "${fields.title}".` });
    const next = runner.isRunning(id) ? 'from the next turn' : 'from now on';
    if ('model' in fields) runner.emit(id, 'note', { text: `${who} set this minion to ${fields.model ? modelName(fields.model) : 'the default model'} ${next}.` });
    if ('effort' in fields) runner.emit(id, 'note', { text: `${who} set this minion to ${fields.effort ? `${fields.effort} effort` : 'the default effort'} ${next}.` });
    if ('workflow' in fields) runner.emit(id, 'note', { text: `${who} turned the Workflow tool ${fields.workflow ? 'on' : 'off'} for this minion ${next}.` });
    if ('plugin_dirs' in fields) {
      const text = fields.plugin_dirs ? `set this minion's extra plugin folders to ${lines(fields.plugin_dirs).join(', ')}` : "took this minion's extra plugin folders off";
      runner.emit(id, 'note', { text: `${who} ${text} ${next}.` });
    }
    if ('machines' in fields) {
      const text = fields.machines ? `set this minion's machines to ${lines(fields.machines).join(', ')}` : "took this minion's machines off";
      runner.emit(id, 'note', { text: `${who} ${text} ${next}.` });
    }
    if ('media' in fields) runner.emit(id, 'note', { text: `${who} turned the media tools ${fields.media ? 'on' : 'off'} for this minion ${next}.` });
    runner.broadcastTicket(id);
    // A result or a blocker is worth a ping; whoever set it by hand already knows. The state and note are the ones
    // just written, never read back: a read that gives up on the write queue (src/db-writer.ts) answers from the row
    // before them, which said the old note or, for a state of null, dropped the ping altogether (#1634).
    // shortcut: a state with no note of its own still falls back to the row read above, so a note write still queued
    // when this one arrives pings the note before it; upgrade when a write can hand back the row it wrote.
    if (fields.state && NOTIFY_STATES[fields.state]) {
      app.notify(id, { kind: 'state', state: fields.state, note: 'note' in fields ? (fields.note ?? null) : stored.note }, caller ? null : name);
    }
  }
  if (body.cabal !== undefined) putOnCabal(app, ticket, body.cabal, name);
  if (unparks) {
    unparkTicket(app, stored, name, caller ? APP_NAME : name).catch((err) => {
      runner.emit(id, 'note', { text: `Unparking failed: ${err.message}` });
      runner.broadcastTicket(id);
    });
  }
  return closeCancelled;
}

function pluginPicks(store: App['store'], ticket: { kind: string; project_id: number }, v: unknown): string {
  if (ticket.kind === 'coordinator') throw new HttpError(400, 'Only minions pick plugin folders');
  try {
    return cleanPluginPicks(v, store.getProject(ticket.project_id)?.optional_plugin_dirs ?? '');
  } catch (err) {
    throw new HttpError(400, thrown(err).message!);
  }
}

/** One area of a batch ask as sent. */
interface RawArea {
  paths?: unknown;
  name?: unknown;
  question?: unknown;
}

const ULTRAREVIEW_REFUSE = 'Only a person can start an ultra review: it is billed to their own Claude account';
const ULTRAREVIEW_PREP_REFUSE = "Only a person, or this chat's own minion for the person its turn runs for, can prep ultra reviews";

/** Whose batch a prep call works on (#1399): the signed-in person, or for the chat's own minion the person its turn runs for. */
function prepper(app: App, session: Session, caller: Ticket | null, ticket: TicketView): { uid: number; name: string } | null {
  if (!caller) return session.uid ? { uid: session.uid, name: session.name } : null;
  if (caller.kind === 'coordinator') throw new HttpError(403, 'Only a minion preps ultra reviews for its person, not a Taskmaster');
  const uid = app.store.getTicket(ticket.id)?.person_id;
  const user = uid == null ? undefined : app.store.getUser(uid);
  return user ? { uid: user.id, name: user.name } : null;
}
/** At most this many areas in one batch ask (#1399). */
const BATCH_MAX = 20;
/** A batch row as the panel sees it: no repo path or user id. */
const rowView = ({ repo, uid, ...row }: BatchRow) => row;
const hasGithub = (app: App, uid: number) => {
  const person = app.store.getUser(uid);
  return !!(person && app.github.token(person));
};

/** The stop button: the turn, its waiting test-box job and its running ship (unless past moving main: `ship` says which). */
export async function stopMinion(app: App, ticket: Ticket | TicketView, by: string) {
  const stopped = app.runner.stop(ticket.id);
  // Its test-box job still waiting for the screen leaves the line, turn or no turn: Citadel follows it after the turn ends (#1425).
  const followed = app.machines.minionStopped(ticket.id);
  // Its running ship stops too (#1168).
  const ship = ticket.kind === 'ticket' ? await stopMinionShip(app, ticket.id, by) : null;
  return { stopped: stopped || followed > 0, ship };
}

/** The calling turn's own token, for what it starts: a new one would cut the turn off its tools. */
export const bearer = (req: Ctx['req']) => String(req.headers.authorization).replace(/^Bearer /, '');

/**
 * Unpark (#718; Cara, 2026-11-14: "there should be an "unpark" button ... The taskmaster should still be able to choose
 * to unpark them"). A minion chained on start_after starts now, its brief first; one in state parked has the state
 * cleared and, unless a message follows (`quiet`), starts a turn. What was held for it rides along either way.
 * `author` is whom the waking message comes from: the person who pressed Unseal, or the app for the Taskmaster.
 */
export async function unparkTicket(app: App, ticket: Ticket | TicketView, by: string, author: string, quiet = false): Promise<void> {
  if (ticket.kind === 'coordinator') throw new HttpError(400, `The ${AGENT_NAME} is never sealed`);
  if (ticket.status === 'closed') throw new HttpError(409, `#${ticket.number} is dismissed: reopen it instead`);
  // A brief expected over START_CARD_USD (#1674) starts on a person's OK: a person's Unseal (`author` is their name) is one and
  // settles its start card; the Taskmaster's or a minion's isn't.
  const hold = app.store.getSetting<{ usd: number; card: string }>(startHoldKey(ticket.id));
  if (hold) {
    if (author !== by) throw new HttpError(409, `#${ticket.number} waits for a person's start card (its brief expects about ${money(hold.usd)}): only a person's answer or Unseal starts it`);
    app.store.deleteSetting(startHoldKey(ticket.id));
    app.runner.settleCard(ticket.id, hold.card, by);
    // Not sealed since #1757 and not chained: this Unseal is its go.
    if (ticket.state !== 'parked' && !app.runner.heldFor(ticket.id)) {
      if (!quiet) app.runner.startHeld(ticket.id, author, "I OK'd your start.");
      await ownWrites();
      return;
    }
  }
  const who = unsealedBy(by, author);
  // A scheduled run or flaky-test fixer waiting for the box (#1302): Unseal is its "Start now", with no pressure check.
  if (app.held?.release(ticket.id, `${by} unsealed it`, who)) return;
  if (app.runner.heldFor(ticket.id)) {
    const chained = app.waiters.claim(ticket.id); // released by startChained as it sends the brief
    if (!chained) throw new HttpError(409, `#${ticket.number} is starting already`);
    await app.startChained(chained, `${by} unsealed it before its leader's work was in`);
    // Its brief is sent: what comes next goes to that turn, not held (the turn clears the state as it starts).
    if (!app.runner.heldFor(ticket.id) && app.store.getTicket(ticket.id)?.state === 'parked') app.store.updateTicket(ticket.id, { state: null }, who);
    await ownWrites();
    return;
  }
  if (!app.runner.unpark(ticket.id, by, author, quiet)) throw new HttpError(409, `#${ticket.number} isn't sealed`);
  // The message that wakes it, and the reply, re-read the state just cleared: a read waits only READ_WAIT_MS for the
  // write worker, so on a busy box they'd see it sealed still and hold the waking message (#1244, #1585).
  await ownWrites();
}

/** "Opus 5.5" for "claude-opus-5-5"; a model with an advisor (#817) by the model table's own name for it. */
function modelName(id: string): string {
  const named = CLAUDE_MODELS.find(([m]) => m === id)?.[1];
  if (named) return named;
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : id;
}

/**
 * A person wrote into a chat, which counts as continuing the loop guard there: for a minion's chat,
 * that minion; for the Taskmaster's, every minion of its scheme and its exchanges with other Taskmasters.
 */
export function personWrote({ app: { store, runner, presence }, caller, session, ticket }: Ctx) {
  if (caller) return;
  runner.personWrote(ticket.id);
  presence.wroteIn(ticket.id, session.name);
  // Writing in a minion's chat (or answering its card) touches it: its updates reach their Taskmaster too (#919).
  if (ticket.kind !== 'coordinator' && session.uid != null) store.touch(ticket.id, session.uid);
  // It keeps a worker they gave it (#1957).
  runner.startNow.touch(ticket.id, session.uid);
  const minions = ticket.kind === 'coordinator' ? store.minionLines(ticket.project_id) : [ticket]; // dismissed ones too: their held reports to the Taskmaster go through
  runner.continueLoops(
    minions.map((t) => t.id),
    session.name,
  );
}

/**
 * What an ultra review would review (#432): a minion's branch against the default branch, or an area of
 * the scheme's repo (`paths`), with how big its diff is. 400 with the reason when there's nothing to review.
 */
async function ultrareviewSpec(app: App, ticket: TicketView, mode: unknown, rawPaths: unknown): Promise<{ spec: ReviewSpec; size: { files: number; lines: number } }> {
  const repo = app.store.getProject(ticket.project_id)?.repo_dir;
  if (!repo) throw new HttpError(400, 'This scheme has no repo to review');
  const base = await defaultBranch(repo);
  let spec: ReviewSpec;
  if (mode === 'branch') {
    if (ticket.kind !== 'ticket' || !ticket.branch) throw new HttpError(400, 'Only a minion with a branch has a branch to review');
    spec = { mode, repo, base, branch: ticket.branch };
  } else if (mode === 'area') {
    try {
      spec = { mode, repo, base, paths: cleanPaths(rawPaths) };
    } catch (err) {
      throw new HttpError(400, thrown(err).message!);
    }
  } else throw new HttpError(400, 'mode must be branch or area');
  let size;
  try {
    size = await diffSize(spec);
  } catch (err) {
    throw new HttpError(
      400,
      String(thrown(err).stderr || thrown(err).message)
        .trim()
        .split('\n')[0],
    );
  }
  if (!size.files) throw new HttpError(400, spec.mode === 'branch' ? `Nothing to review: ${spec.branch} has no changes against ${base}` : 'Nothing to review: those paths hold no files');
  return { spec, size };
}

/** When a person marked a minion unread, by their own clock: `<id>:<name>` → time, until they read it. Kept in memory: it only settles marks that cross on the way. */
const unreadAt = new Map<string, number>();

export const ticketRoutes: Route[] = [
  {
    // An ultra review's size, before the person confirms (#432). Person-only like starting one.
    method: 'GET',
    path: '/api/tickets/:ticket/ultrareview',
    who: ['person'],
    refuse: ULTRAREVIEW_REFUSE,
    async handler({ res, url, app, session, ticket }) {
      const paths = url.searchParams.getAll('path');
      const { spec, size } = await ultrareviewSpec(app, ticket, url.searchParams.get('mode'), paths);
      const linked = !!(session.uid && app.claude.place(session.uid));
      return json(res, 200, { mode: spec.mode, base: spec.base, ...(spec.mode === 'branch' ? { branch: spec.branch } : { paths: spec.paths }), size, limits: LIMITS, linked, running: !!session.uid && app.ultrareviews.busy(session.uid) });
    },
  },
  {
    // Start an ultra review on the clicker's own Claude login (#432). It spends a free run or usage credits,
    // so it is person-only: no minion, Taskmaster, schedule or contraption reaches this route, and the
    // body must carry the confirmation the button shows.
    method: 'POST',
    path: '/api/tickets/:ticket/ultrareview',
    who: ['person'],
    refuse: ULTRAREVIEW_REFUSE,
    async handler({ req, res, app, session, ticket }) {
      if (!session.uid) throw new HttpError(403, 'Sign in as yourself to run an ultra review: it runs on your own Claude login');
      const body = await readJson(req);
      if (body.confirm !== true) throw new HttpError(400, 'Confirm first: an ultra review uses one of your free runs, or costs about $5-25 in usage credits after');
      const { spec, size } = await ultrareviewSpec(app, ticket, body.mode, body.paths);
      const row = app.store.getTicket(ticket.id)!;
      try {
        const ev = await app.ultrareviews.start(ticket.id, session.uid, session.name, spec, size, app.sharedDir(row));
        return json(res, 202, ev);
      } catch (err) {
        throw new HttpError(409, thrown(err).message!);
      }
    },
  },
  {
    // A person's prepped ultra reviews in this chat (#1399): one draft PR per area, each waiting for its Start.
    method: 'GET',
    path: '/api/tickets/:ticket/ultrareview/batch',
    who: ['person', 'self'],
    refuse: ULTRAREVIEW_PREP_REFUSE,
    async handler({ res, app, session, caller, ticket }) {
      const uid = prepper(app, session, caller, ticket)?.uid;
      return json(res, 200, {
        rows: uid ? app.ultrareviews.rows(ticket.id, uid).map(rowView) : [],
        limits: LIMITS,
        linked: !!(uid && app.claude.place(uid)),
        github: !!(uid && hasGithub(app, uid)),
      });
    },
  },
  {
    // Prep a batch (#1399): each area is measured, one over the CLI's caps is refused with its size, and the rest each
    // get a draft PR as the asker's own GitHub login. Prepping costs nothing, so the chat's own minion may prep too, for
    // the person its turn runs for (Cara, 2026-11-20, "Yes, minions prep too"): the rows wait for that person's Start,
    // which stays person-only.
    method: 'POST',
    path: '/api/tickets/:ticket/ultrareview/batch',
    who: ['person', 'self'],
    refuse: ULTRAREVIEW_PREP_REFUSE,
    async handler({ req, res, app, session, caller, ticket }) {
      const who = prepper(app, session, caller, ticket);
      if (!who) throw new HttpError(403, caller ? 'No person to prep for: this chat has not run a turn for anyone yet, so nobody would get the Start' : 'Sign in as yourself to prep ultra reviews: their pull requests go out as your own GitHub login');
      if (caller && !hasGithub(app, who.uid)) throw new HttpError(409, `${who.name} has no GitHub login linked in Citadel, so there is nobody to open the draft PRs as. Ask them to link one in Settings; never borrow someone else's.`);
      const body = await readJson(req);
      if (!Array.isArray(body.areas) || !body.areas.length) throw new HttpError(400, 'areas must list at least one area');
      if (body.areas.length > BATCH_MAX) throw new HttpError(400, `At most ${BATCH_MAX} areas at once`);
      const repo = app.store.getProject(ticket.project_id)?.repo_dir;
      if (!repo) throw new HttpError(400, 'This scheme has no repo to review');
      const base = await defaultBranch(repo);
      const refused: { index: number; name: string; error: string; size?: { files: number; lines: number } }[] = [];
      for (const [index, a] of (body.areas as RawArea[]).entries()) {
        let name = '';
        try {
          const paths = cleanPaths(a?.paths);
          name = typeof a?.name === 'string' && a.name.trim() ? a.name.trim().slice(0, 80) : paths.join(', ').slice(0, 80);
          const question = typeof a?.question === 'string' && a.question.trim() ? a.question.trim().slice(0, 2000) : undefined;
          const size = await diffSize({ mode: 'area', repo, base, paths }).catch((err: unknown) => {
            throw new Error(
              String(thrown(err).stderr || thrown(err).message)
                .trim()
                .split('\n')[0],
            );
          });
          if (!size.files) throw new Error('Nothing to review: those paths hold no files');
          if (overLimit(size)) {
            refused.push({ index, name, size, error: `${size.lines.toLocaleString('en-US')} lines in ${size.files.toLocaleString('en-US')} files: over the CLI's limit of ${LIMITS.lines.toLocaleString('en-US')} lines and ${LIMITS.files} files. Split it.` });
            continue;
          }
          await app.ultrareviews.prep(ticket.id, who.uid, who.name, { repo, base, name, paths, question, size });
        } catch (err) {
          refused.push({ index, name, error: thrown(err).message! });
        }
      }
      return json(res, 200, { rows: app.ultrareviews.rows(ticket.id, who.uid).map(rowView), refused, for: who.name });
    },
  },
  {
    // Start one prepped review (#1399): billed to the clicker, so person-only and confirmed, like the single start.
    method: 'POST',
    path: '/api/tickets/:ticket/ultrareview/batch/:row/start',
    who: ['person'],
    refuse: ULTRAREVIEW_REFUSE,
    async handler({ req, res, app, session, ticket, params }) {
      if (!session.uid) throw new HttpError(403, 'Sign in as yourself to run an ultra review: it runs on your own Claude login');
      const body = await readJson(req);
      if (body.confirm !== true) throw new HttpError(400, 'Confirm first: an ultra review uses one of your free runs, or costs about $5-25 in usage credits after');
      const row = app.ultrareviews.rows(ticket.id, session.uid).find((x) => x.id === params.row);
      if (!row) throw new HttpError(404, 'No such prepped review in this chat');
      try {
        return json(res, 202, await app.ultrareviews.startRow(row.id, session.uid, session.name, app.sharedDir(app.store.getTicket(ticket.id)!)));
      } catch (err) {
        throw new HttpError(409, thrown(err).message!);
      }
    },
  },
  {
    // Discard a prepped review (#1399): its row goes now; its PR is closed and its branches deleted behind it.
    method: 'DELETE',
    path: '/api/tickets/:ticket/ultrareview/batch/:row',
    who: ['person'],
    refuse: ULTRAREVIEW_REFUSE,
    async handler({ res, app, session, ticket, params }) {
      if (!session.uid) throw new HttpError(403, 'Sign in as yourself');
      const row = app.ultrareviews.rows(ticket.id, session.uid).find((x) => x.id === params.row);
      try {
        if (row) app.ultrareviews.discard(row.id, session.uid);
      } catch (err) {
        throw new HttpError(409, thrown(err).message!);
      }
      return json(res, 200, { ok: true });
    },
  },
  {
    // Ask a minion on the side (#932): a read-only fork of its session answers in a side thread, on the asker's own
    // login (sender pays), so only a signed-in person reaches it. `thread` follows up the asker's own thread.
    method: 'POST',
    path: '/api/tickets/:ticket/side',
    who: ['person'],
    async handler({ req, res, app, session, ticket }) {
      if (!session.uid) throw new HttpError(403, 'Sign in as yourself to ask on the side: it runs on your own Claude login');
      if (ticket.kind === 'coordinator') throw new HttpError(400, 'Side questions are for minions, not the Taskmaster');
      const body = await readJson(req);
      const text = str(body.text, 'text', SIDE_MAX_CHARS);
      const thread = body.thread === undefined || body.thread === null ? undefined : Number(body.thread);
      if (thread !== undefined && !Number.isSafeInteger(thread)) throw new HttpError(400, "thread must be a side thread's id");
      app.runner.startNow.touch(ticket.id, session.uid);
      try {
        return json(res, 202, await app.sideAsks.ask(ticket.id, session.uid, session.name, text, thread));
      } catch (err) {
        throw new HttpError(409, thrown(err).message!);
      }
    },
  },
  // The slash commands this chat's turns load, with a line on each (#937): the composer's menu and its check of what it sends.
  {
    method: 'GET',
    path: '/api/tickets/:ticket/commands',
    who: ['person'],
    async handler({ res, app, ticket }) {
      return json(res, 200, await chatCommands(app.store, ticket));
    },
  },
  {
    method: 'GET',
    path: '/api/tickets/:ticket',
    who: ['person', 'taskmaster', 'minion'],
    everyScheme: true,
    async handler(ctx) {
      const { res, ticket, app } = ctx;
      const { store } = app;
      return json(res, 200, { ticket, picks: store.picksOf(ticket.id), project: store.getProject(ticket.project_id) });
    },
  },
  {
    // A waiting heavy run's newest output lines (#1681), for the readout under the wait; the page asks every few seconds.
    method: 'GET',
    path: '/api/tickets/:ticket/wait-tail',
    who: ['person', 'taskmaster', 'minion'],
    everyScheme: true,
    async handler({ res, ticket, app }) {
      return json(res, 200, { lines: (await app.waits?.tail(ticket.id, 20)) ?? [] });
    },
  },
  {
    method: 'PATCH',
    path: '/api/tickets/:ticket',
    who: ['person', 'taskmaster', 'minion'],
    async handler(ctx) {
      const { req, res, app, session, caller, ticket } = ctx;
      const body = await readJson(req);
      const place = placeChange(app, ticket, body, caller ?? null, session); // checked before anything is set
      const closeCancelled = setLabels(app, ticket, body, session.name, caller?.id ?? null);
      const notes = place();
      await ownWrites(); // the reply re-reads the row it just wrote (#1244)
      return json(res, 200, { ...ticketView(app, ticket.id), ...(closeCancelled && { close_cancelled: closeCancelled }), ...(notes.length && { notes }) });
    },
  },
  {
    // People's own note (#146): one plain line, shown only to people, never in a ticket's JSON or its chat.
    method: 'PUT',
    path: '/api/tickets/:ticket/person-note',
    who: ['person'],
    refuse: 'Only people write person notes',
    async handler({ req, res, app, session, ticket }) {
      if (ticket.kind !== 'ticket') throw new HttpError(400, `The ${AGENT_NAME} has no person note`);
      const body = await readJson(req);
      if (typeof body.text !== 'string') throw new HttpError(400, 'Text is required');
      const text = body.text.replace(/\s+/g, ' ').trim();
      if (text.length > PERSON_NOTE_MAX) throw new HttpError(400, `A person note is at most ${PERSON_NOTE_MAX} characters`);
      const note = app.store.setPersonNote(ticket.id, text, session.name);
      app.broadcast({ type: 'person_note', projectId: ticket.project_id, ticketId: ticket.id, note });
      return json(res, 200, { note });
    },
  },
  {
    // A person's own pin (#179): the minion shows in a Pinned section atop their list, for them only.
    method: 'PUT',
    path: '/api/tickets/:ticket/pin',
    who: ['person'],
    refuse: 'Only people pin minions',
    async handler({ req, res, app, session, ticket }) {
      if (ticket.kind !== 'ticket') throw new HttpError(400, `The ${AGENT_NAME} can't be pinned`);
      const body = await readJson(req);
      if (typeof body.pinned !== 'boolean') throw new HttpError(400, 'pinned must be true or false');
      app.store.setTicketPinned(session.name, ticket.id, body.pinned);
      // Every stream gets it; each tab keeps only its own person's pins.
      app.broadcast({ type: 'ticket_pin', name: session.name, projectId: ticket.project_id, ticketId: ticket.id, pinned: body.pinned });
      return json(res, 200, { pinned: body.pinned });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/seen',
    who: ['person'],
    refuse: 'Only people mark minions seen',
    async handler(ctx) {
      const { req, res, session, app, ticket } = ctx;
      const { id } = ticket;
      const { store } = app;
      // `left`: they've left it (navigated away, hid the tab). That records nothing new: a finished minion
      // they had open at its latest update closes (#811).
      const body = await readJson(req).catch((): JsonBody => ({}));
      if (body?.left === true) return json(res, 200, { seen_at: store.seenAt(session.name, id), closed: app.runner.closeIfSeen(id, session.name) });
      // `unread`: marked unread from its menu (#3245), on all their tabs. It stays so until they open it or mark it read.
      // A look (`at`) from before that, arriving after it (a tab that had the chat open), leaves it on (#3259).
      const key = `${id}:${session.name}`;
      if (body?.unread === true) unreadAt.set(key, Number(body.at) || Date.now());
      if (body?.unread === true || Number(body?.at) < (unreadAt.get(key) ?? -Infinity)) {
        const seen_at = await store.markUnread(session.name, id);
        app.broadcast({ type: 'seen', name: session.name, projectId: ticket.project_id, ticketId: id, seen_at, mention: false });
        return json(res, 200, { seen_at });
      }
      unreadAt.delete(key);
      const unread = (store.seenAt(session.name, id) ?? 0) < ticket.updated_at;
      const mention = clearMentions(store, session.name, id);
      const seen_at = await store.markSeen(session.name, id);
      // Their other tabs and devices take its unread mark off too; each tab keeps only its own person's, like ticket_pin.
      if (unread || mention) app.broadcast({ type: 'seen', name: session.name, projectId: ticket.project_id, ticketId: id, seen_at, mention });
      return json(res, 200, { seen_at });
    },
  },
  {
    method: 'GET',
    path: '/api/tickets/:ticket/branch',
    who: ['person', 'taskmaster'],
    async handler(ctx) {
      const { res, app, ticket } = ctx;
      const { id } = ticket;
      return json(res, 200, { status: await app.ticketBranch(id) });
    },
  },
  {
    // ship_risk (#1196): ships by risk per scheme and Pacific week. The Citadel scheme's minions and Taskmaster read every scheme (its process digest); another scheme's, its own.
    method: 'GET',
    path: '/api/tickets/:ticket/ship-risk',
    who: ['person', 'taskmaster', 'minion'],
    async handler({ res, url, app, ticket }) {
      const weeks = Math.min(26, Math.max(1, Math.floor(Number(url.searchParams.get('weeks'))) || 4));
      const r = await shipRisk(app.store, ticket.project_id === GLOBAL_OWNER ? null : [ticket.project_id], weeks);
      return json(res, 200, { ...r, text: shipRiskText(r) });
    },
  },
  {
    // live_facts (#1113): a minion's live facts in one read. A minion asks as itself, for a minion of its scheme by ?number=.
    method: 'GET',
    path: '/api/tickets/:ticket/facts',
    who: ['person', 'taskmaster', 'minion'],
    everyScheme: true,
    async handler({ res, url, app, caller, ticket }) {
      let id = ticket.id;
      if (caller && caller.kind !== 'coordinator' && url.searchParams.has('number')) {
        const n = Number(url.searchParams.get('number'));
        const target = Number.isInteger(n) && n > 0 ? app.store.getTicketByNumber(ticket.project_id, n) : undefined;
        if (!target || target.kind === 'coordinator') throw new HttpError(404, `There is no minion #${n} in this scheme`);
        id = target.id;
      }
      const facts = await liveFacts(app, id);
      return json(res, 200, { facts, text: factsText(facts) });
    },
  },
  {
    method: 'PUT',
    path: '/api/tickets/:ticket/uploads',
    who: ['person'],
    refuse: 'Only people attach files',
    async handler(ctx) {
      const { req, res, url, app, ticket } = ctx;
      // A file from the composer, streamed to disk as it arrives; the message that sends it names it.
      if (Number(req.headers['content-length'] ?? 0) > MAX_UPLOAD_BYTES) throw new HttpError(413, 'Files must be under 200 MB');
      const saved = await saveUpload(fileUploadsDir(app, ticket), url.searchParams.get('name') ?? '', req);
      return json(res, 201, { name: saved.name, size: saved.size });
    },
  },
  {
    method: 'GET',
    path: '/api/tickets/:ticket/events',
    who: ['person', 'taskmaster'],
    everyScheme: true,
    async handler(ctx) {
      const { res, url, app, ticket } = ctx;
      const { id } = ticket;
      const { store } = app;
      // ?after=: everything since (catch-up), or the first ?limit= of it. With ?until=, the next part of a gap. Else a page of whole turns before ?before= (history.ts).
      const num = (k: string) => Number(url.searchParams.get(k)) || undefined;
      if (url.searchParams.has('after')) {
        const after = num('after');
        if (after && num('until')) return json(res, 200, gapPage(store, [{ id }], after, num('until')!));
        if (after || num('limit')) return json(res, 200, eventsAfter(store, id, after, num('limit')));
        await store.allWritten();
        return jsonText(res, await readOff(store.db, 'allEvents', { id }));
      }
      return json(res, 200, historyPage(store, id, { before: num('before'), limit: num('limit'), around: num('around'), until: num('until') }));
    },
  },
  {
    // One event whole: what an opened action row fetches when the page sent its input or result cut (public/eventcut.js).
    method: 'GET',
    path: '/api/tickets/:ticket/events/:event',
    who: ['person', 'taskmaster'],
    everyScheme: true,
    async handler({ res, app, ticket, params }) {
      const row = app.store.getEvent(Number(params.event));
      if (!row || row.ticket_id !== ticket.id) throw new HttpError(404, 'Not found');
      return json(res, 200, row);
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/messages',
    who: ['person', 'taskmaster'],
    async handler(ctx) {
      const { req, res, app, session, caller } = ctx;
      const { runner } = app;
      // A person writes to their own Taskmaster (#919): one in another person's chat goes to theirs (R5, "Answer
      // cards only"), the first from a second member splits the scheme. The Overlord takes the words of anyone who has a
      // Taskmaster of their own (or no way to get one); a member without one gets theirs made first.
      const overlord = ctx.ticket.coordinator_of == null && app.store.isSplit(ctx.ticket.project_id);
      if (!caller && ctx.ticket.kind === 'coordinator' && !(overlord && app.store.coordinatorFor(ctx.ticket.project_id, session.uid!)?.coordinator_of === session.uid)) {
        const own = await ensureCoordinatorFor(app, app.store.getProject(ctx.ticket.project_id)!, session.uid);
        if (own.id !== ctx.ticket.id) ctx = { ...ctx, ticket: ticketView(app, own.id) };
      }
      const { ticket } = ctx;
      const { id } = ticket;
      // Room for MAX_IMAGES images at 5 MB each, base64-encoded.
      const body = await readJson(req, 45_000_000);
      const attached = (Array.isArray(body.images) && body.images.length > 0) || (Array.isArray(body.files) && body.files.length > 0);
      const text = attached && (typeof body.text !== 'string' || !body.text.trim()) ? '' : str(body.text, 'Message', 100_000);
      // A retry of a message already taken (its reply lost on the way) is answered, not sent again (send-ids.ts); `again` asks the chat itself, for after a restart (#3084).
      const sendId = caller ? undefined : sendIdOf(body.sendId);
      let held: unknown;
      await sendOnce(id, sendId, async () => {
        if (sendId && body.again === true && app.store.tookSend(id, sendId, 1000)) return;
        const refused = !caller && body.tap === true ? tapRefusal(app.store, id, text) : null;
        if (refused) throw refused;
        const files = await messageFiles(app, ticket, body.files);
        // message_ticket with unseal (#718): the Taskmaster unseals it, and this message is what wakes it.
        // A person's "Send and unseal" does the same: held for nothing, the message is what wakes it.
        const unparks = body.unpark === true && runner.parked(ticket);
        if (unparks) await unparkTicket(app, ticket, session.name, caller ? APP_NAME : session.name, true); // quiet: author only tells a person from an agent
        // The Taskmaster's messages to a minion go through the loop guard; a person's never wait.
        if (caller && ticket.kind !== 'coordinator') {
          held = runner.relay(id, id, session.name, text, body.urgent === true || unparks, true, undefined, caller.id);
          // Its next message_coordinator answers this Taskmaster (#919), whose person now touches it.
          if (held !== true) {
            app.store.setSetting(replyToKey(id), caller.id);
            if (caller.coordinator_of != null) app.store.touch(id, caller.coordinator_of);
          }
          // The loop guard held the message meant to wake it: it stays sealed, so Unseal still shows.
          if (unparks && held === true && ticket.state === 'parked' && !runner.isRunning(id)) {
            app.store.updateTicket(id, { state: 'parked' });
            runner.emit(id, 'note', { text: 'The loop guard held the message that unsealed it, so it stays sealed.' });
            runner.broadcastTicket(id);
          }
          return;
        }
        // Mid-turn, a person's message steers the running turn unless they chose "Send after this turn".
        // Only here is a message a person's own typed words, the one kind that can be a go to merge (#201).
        // Its sendId goes on the message too, so the chat swaps in the server's copy for that exact message.
        // A sealed minion keeps it for its next turn (#718).
        // A person's @mentions (#1149) of members who can open this chat: a minion's, or the scheme's shared Taskmaster.
        const mentions = !caller && (ticket.kind !== 'coordinator' || ticket.coordinator_of == null) ? mentionedIn(text, app.store.listMembers(ticket.project_id), session.name) : [];
        const r = runner.send(id, session.name, text, await saveImages(app, ticket, body.images), { ...(caller ? {} : { typed: true }), ...(!caller && body.tap === true ? { tap: true } : {}), ...(sendId ? { sendId } : {}), ...(mentions.length ? { mentions } : {}), hold: true }, !caller && body.after !== true, files);
        if (r.parked) held = 'parked';
        // The message just sent, as written: a re-read could miss it while the disk is slow.
        const sent = r.event;
        for (const name of mentions) {
          addMention(app.store, name, { ticketId: id, projectId: ticket.project_id, eventId: sent.id, at: sent.created_at, by: session.name, text });
          app.notify(id, { kind: 'mention', by: session.name, text, eventId: sent.id, to: name }, session.name);
        }
      });
      if (held !== undefined && held !== 'parked') return json(res, 202, { ...ticketView(app, id), held });
      personWrote(ctx);
      return json(res, 202, held === 'parked' ? { ...ticketView(app, id), held } : ticketView(app, id));
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/unqueue',
    who: ['person'],
    refuse: 'Only people can take back a queued message',
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { runner } = app;
      const body = await readJson(req);
      if (!runner.unqueue(id, Number(body.id), session.name)) throw new HttpError(409, 'That message is no longer queued');
      return json(res, 200, ticketView(app, id));
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/continue',
    who: ['person'],
    refuse: 'Only people continue a paused minion',
    async handler(ctx) {
      const { res, session, app, ticket } = ctx;
      const { id } = ticket;
      const { runner } = app;
      // Continue button on a loop-guard pause: the minion's held messages go through.
      return json(res, 200, { released: runner.continueLoop(id, session.name) });
    },
  },
  {
    // Deliver now on the Held list (#1059): a ticket's held mail runs as a turn without waiting for the cold hold.
    method: 'POST',
    path: '/api/tickets/:ticket/deliver-mail',
    who: ['person'],
    refuse: 'Only people deliver held mail',
    async handler(ctx) {
      const { res, session, app, ticket } = ctx;
      if (app.runner.isRunning(ticket.id)) return json(res, 409, { error: 'It is running: its held mail reaches it with its next turn' });
      if (app.runner.startHold(ticket.id)) return json(res, 409, { error: 'It waits for a person to answer its start card: the answer starts it with its mail' });
      const project = app.store.getProject(ticket.project_id)!;
      return json(res, 200, { delivered: app.runner.releaseMail(ticket, project, session.name) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/comments',
    who: ['person'],
    refuse: 'Only people comment on files',
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { runner } = app;
      // A comment from a file's viewer: a chat message to the ticket that made the file, saying which file.
      const body = await readJson(req);
      if (typeof body.path !== 'string') throw new HttpError(404, 'That file is no longer there');
      const found = await resolveTicketFile(app, ticket, body.path);
      if (!found) throw new HttpError(404, 'That file is no longer there');
      const quote = typeof body.quote === 'string' ? body.quote.slice(0, 2000) : '';
      // Named as the ticket would write it: relative to its working directory, else in full.
      const path = found.abs.startsWith(ticket.cwd + sep) ? found.abs.slice(ticket.cwd.length + 1) : found.abs;
      const { about, text } = commentMessage(path, str(body.text, 'Comment', 10_000), quote);
      runner.send(id, session.name, text, [], { comment: { path: body.path, about }, hold: true });
      personWrote(ctx);
      return json(res, 202, ticketView(app, id));
    },
  },
  {
    method: 'PUT',
    path: '/api/tickets/:ticket/properties',
    who: ['person', 'taskmaster', 'minion'],
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      const { id } = ticket;
      const { store, runner } = app;
      // On the minion itself, or with `file` on one of the files it showed people (an artifact).
      const body = await readJson(req);
      if (body.file != null) {
        const file = str(body.file, 'file', 4096);
        const a = store.findArtifact(id, [isAbsolute(file) ? file : join(ticket.cwd, file), join(app.sharedDir(ticket), file)]);
        if (!a) throw new HttpError(404, `#${ticket.number} has shown no file ${file}; link it in a reply first`);
        return json(res, 200, await store.props.set('artifact', a.id, a.project_id, body.properties, session.name));
      }
      const owner = () => String(store.props.forTarget('minion', id).assigned ?? '');
      await store.allWritten(); // a handover still queued isn't this one's to announce
      const before = owner();
      const r = await store.props.set('minion', id, ticket.project_id, body.properties, session.name);
      // A handover (#690) is said in the minion's chat and the Taskmaster's: "Josh took over #612".
      const after = String(r.properties.assigned ?? ''); // as this write left it
      if (after !== before && ticket.kind === 'ticket') {
        const agent = session.agent != null ? store.getTicket(session.agent) : null;
        const by = !agent ? session.name : agent.kind === 'coordinator' ? 'The Taskmaster' : `#${agent.number}`;
        const text = !agent && after.toLowerCase() === by.toLowerCase() ? `${by} took over #${ticket.number}` : after ? `${by} handed #${ticket.number} to ${after}` : `${by} unassigned #${ticket.number}`;
        runner.emit(id, 'note', { text });
        // The old owner stays touched, so its updates still reach their Taskmaster (#919).
        const was = store.findUser('name', store.props.personName(before) || '')?.id;
        if (was != null) store.touch(id, was);
        if (!store.isSplit(ticket.project_id)) {
          const coordinator = store.getCoordinator(ticket.project_id);
          if (coordinator) runner.emit(coordinator.id, 'note', { text });
        } else {
          // Split: both owners' Taskmasters hear it as held mail.
          const tms = new Set([was ?? null, store.minionOwner(ticket)].map((uid) => store.coordinatorFor(ticket.project_id, uid)?.id));
          for (const tm of tms) if (tm != null) runner.leaveMail(tm, by, text);
          store.noteDigest(ticket.project_id, agent?.kind === 'coordinator' ? agent.id : 0, text);
        }
      }
      runner.broadcastTicket(id);
      return json(res, 200, r);
    },
  },
  {
    // Leave a minion (#919): its updates stop reaching your Taskmaster until you write in it again. The menu item is #920's.
    method: 'POST',
    path: '/api/tickets/:ticket/leave',
    who: ['person'],
    refuse: 'Only a person can leave a minion',
    async handler({ res, app, session, ticket }) {
      if (ticket.kind === 'coordinator') throw new HttpError(400, `Only a minion can be left, not a ${AGENT_NAME}`);
      app.store.leaveTouched(ticket.id, session.uid!);
      return json(res, 200, { left: ticket.id });
    },
  },
  {
    // Sleep or wake a minion (#1636): { asleep: boolean }. Out of Needs you and keepalives until this, or any turn, wakes it.
    method: 'POST',
    path: '/api/tickets/:ticket/sleep',
    who: ['person'],
    refuse: 'Only a person can put a minion to sleep',
    async handler({ req, res, app, session, ticket }) {
      if (ticket.kind === 'coordinator') throw new HttpError(400, `Only a minion can sleep, not a ${AGENT_NAME}`);
      if (ticket.status === 'closed') throw new HttpError(409, 'This minion is dismissed');
      const body = await readJson(req);
      if (typeof body.asleep !== 'boolean') throw new HttpError(400, 'asleep must be true or false');
      app.runner.sleep(ticket.id, session.name, body.asleep);
      return json(res, 200, { asleep: body.asleep });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/stop',
    who: ['person', 'taskmaster'],
    async handler(ctx) {
      const { res, app, ticket, session } = ctx;
      return json(res, 200, await stopMinion(app, ticket, session?.agent !== undefined ? 'the Taskmaster' : (session?.name ?? 'a member')));
    },
  },
  // "Is this still going?" on a quiet turn's chip (#906): a look at its process, no message and no model call.
  {
    method: 'POST',
    path: '/api/tickets/:ticket/check',
    who: ['person'],
    async handler(ctx) {
      const { res, app, ticket } = ctx;
      const check = await app.runner.checkTurn(ticket.id);
      return check ? json(res, 200, check) : json(res, 409, { error: 'No turn is running.' });
    },
  },
  // A spend alert card's Stop and Keep going (#723): each names its turn's start, so a card left over from an earlier
  // turn can't stop or mute a later one.
  {
    method: 'POST',
    path: '/api/tickets/:ticket/spend-stop',
    who: ['person'],
    async handler(ctx) {
      const { req, res, app, ticket } = ctx;
      const turn = Number((await readJson(req))?.turn);
      const stopped = app.runner.turnStartedAt(ticket.id) === turn && app.runner.stop(ticket.id);
      if (stopped) app.machines.minionStopped(ticket.id);
      return json(res, 200, { stopped });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/spend-mute',
    who: ['person'],
    async handler(ctx) {
      const { req, res, app, session, ticket } = ctx;
      return json(res, 200, { muted: app.runner.muteSpend(ticket.id, session.name, Number((await readJson(req))?.turn)) });
    },
  },
  // A Taskmaster's fresh session (#406): a person asks for one (the chat's button), or the Taskmaster's turn hands off (fresh_session).
  {
    method: 'POST',
    path: '/api/tickets/:ticket/fresh-session',
    who: ['person', 'self'],
    async handler(ctx) {
      const { req, res, app, session, caller, ticket } = ctx;
      const body = await readJson(req);
      const why = caller ? app.runner.recordHandoff(ticket.id, str(body.summary, 'Summary', 20_000)) : app.runner.requestFresh(ticket.id, `${session.name} asked for it`);
      if (why) throw new HttpError(409, why);
      return json(res, 202, ticketView(app, ticket.id));
    },
  },
  // Unseal (#718): the chat header's button and update_ticket's state change; for a chained minion, as Start now.
  {
    method: 'POST',
    path: '/api/tickets/:ticket/unpark',
    who: ['person', 'taskmaster'],
    async handler(ctx) {
      const { res, app, session, caller, ticket } = ctx;
      await unparkTicket(app, ticket, session.name, caller ? APP_NAME : session.name);
      return json(res, 200, ticketView(app, ticket.id));
    },
  },
  // Start now (#261): a minion sealed on start_after starts before its leader's work is in, its held brief first.
  {
    method: 'POST',
    path: '/api/tickets/:ticket/start',
    who: ['person', 'taskmaster'],
    async handler(ctx) {
      const { res, app, session, ticket } = ctx;
      if (ticket.kind === 'coordinator') throw new HttpError(400, "The Taskmaster never waits on another minion's work");
      const chained = app.waiters.claim(ticket.id); // released by startChained as it sends the brief
      if (!chained) throw new HttpError(409, `#${ticket.number} isn't sealed waiting on another minion's work`);
      await app.startChained(chained, `${session.name} started it before its leader's work was in`);
      return json(res, 200, ticketView(app, ticket.id));
    },
  },
];
