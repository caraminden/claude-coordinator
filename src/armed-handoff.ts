// Armed hand-offs (#2046; Josh, 2026-11-25, picked "Start" on #2031's "Hand off once, ship when ready"): a minion hands
// off once, and the server ships it when its trigger comes, with no turn, through Ship It's guards (#1930, shipPrepared).
// The trigger here is the pipeline lane: a pipeline change from a minion that doesn't hold it joins the lane's queue by
// itself, marked ready (#1985), and ships when the lane passes to it or it is let in beside the holder (ShipLane). It
// fires once: a refusal wakes the minion and never re-arms.
// #2089 adds two triggers hand_off_land names with `when`: "proof" ships once the flake proof on the armed commit goes green
// (CI health's wake for a run the minion dispatched, fireProof), and {live} once another minion's work or a commit is live,
// as wake_when_live checks it (LiveWaiters' check, fireLive). Either one that meets the pipeline lane then waits there.
// #2848: a high-risk ship nobody gave a go for waits while its scheme's ships are on hold (when 'healthy', src/ship-hold.ts).
import { APP_NAME } from './appname.ts';
import { armedKey, proofKey } from './db-keys.ts';
import type { Ticket } from './db.ts';
import type { ChangeBy } from './db/wait-records.ts';
import type { Run } from './ci-health.ts';
import { workflowFile } from './ci-problems.ts';
import { gitOut } from './git.ts';
import { schemeGithub } from './github-link.ts';
import { HttpError, type App } from './http.ts';
import type { Handoff } from './land.ts';
import { laneRefusal, shipPrepared } from './ship-handoff.ts';
import { holdLine, shipHold, type Hold } from './ship-hold.ts';
import { holdsLane, pipelineChanges, SHIP_LANE } from './ship-lane.ts';
import { pacificStamp } from './pacific.ts';
import { thrown } from './thrown.ts';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

const LANE = SHIP_LANE;

/** A hand-off kept for its trigger (settings, armedKey). */
export interface Armed {
  when: 'lane' | 'proof' | 'live' | 'healthy';
  /** when 'live': the commit, or the minion (id and number, with follow()'s base and since), it waits on. */
  live?: { commit: string } | { after: number; number: number; base: string | null; since: number };
  /** hand_off_land's arguments, the go included. */
  args: Record<string, unknown>;
  /** The commit it was checked at: a branch that moved since doesn't ship. */
  head: string;
  /** Its chat line: nobody may write after it. */
  event: number;
  /** Whose login it ships on (a Ship It press); null: the minion's own. */
  person: number | null;
  at: number;
  /** Its trigger came and its ship is starting: nothing fires it again, and a restart now hands it back (wakeCutOff). */
  firing?: true;
}

/** A minion's hand-off still waiting for its trigger. */
const waitingArmed = (app: App, ticketId: number) => {
  const armed = app.store.getSetting<Armed>(armedKey(ticketId));
  return armed?.firing ? null : armed;
};

/** The minions list's note while it waits. */
export const ARMED_NOTE = 'armed: ships when the lane is yours';
export const PROOF_NOTE = 'armed: ships when the proof is green';
const liveNote = (what: string) => `armed: ships when ${what} is live`;
export const isArmedNote = (note: string | null | undefined) => !!note && /^(armed: ships when|held since) /.test(note);
const liveWhat = (on: NonNullable<Armed['live']>) => ('commit' in on ? `\`${on.commit.slice(0, 7)}\`` : `#${on.number}`);
/** The flake-proof workflow (#1120, src/flakes.ts), in any scheme that has one. */
const PROOF_WORKFLOW = 'flake-proof.yml';

const keeperMail = (app: App, ticket: Ticket, text: string) => {
  const keeper = app.store.getOverlord(ticket.project_id);
  if (keeper) app.runner.leaveMail(keeper.id, `#${ticket.number} ${ticket.title}`, text);
};

/** A free lane goes to a pipeline ship: with nobody waiting there is no order to keep. True when the minion holds it now. */
export function takeFreeLane(app: App, ticket: Ticket): boolean {
  const { claims } = app.store;
  if (claims.get(ticket.project_id, LANE)) return false;
  if (claims.take(ticket.project_id, LANE, ticket.id, APP_NAME, 'free, so taken to ship').held) return false;
  keeperMail(app, ticket, `(nothing to do) ${LANE} was free, so it went to #${ticket.number} ${ticket.title} to ship its pipeline change.`);
  app.broadcast({ type: 'claims', projectId: ticket.project_id });
  return true;
}

/**
 * Put it at the end of the pipeline lane's queue (or keep its place), ready (#1985): a holder slow to hand off is skipped for it, and it may
 * be let in beside one it shares no file with. A slow disk can refuse these writes (NotSaved), so they come before anything is said or
 * answered (#3153); once it is in and ready, this writes nothing.
 */
export function joinLane({ store: { claims } }: App, { id, project_id: pid }: Ticket) {
  const waiting = claims.waiting(pid, LANE);
  if (!waiting.includes(id)) claims.setQueue(pid, LANE, [...waiting, id], APP_NAME);
  if (!claims.queue(pid, LANE).some((q) => q.ticket === id && q.done_at == null && q.ready)) claims.setReady(pid, LANE, id);
}

/** Arm a lane ship: the minion waits in the lane's queue (joinLane) and its hand-off with it. What to tell it. */
export function armForLane(app: App, ticket: Ticket, args: Record<string, unknown>, head: string, person: number | null, who: string, by: ChangeBy = { kind: 'server' }): string {
  const { store, runner } = app;
  const pid = ticket.project_id;
  joinLane(app, ticket);
  const place = store.claims.waiting(pid, LANE).indexOf(ticket.id) + 1;
  const holder = store.getTicket(store.claims.get(pid, LANE)?.holder ?? 0);
  const where = `number ${place} in the pipeline lane's queue${holder ? ` (#${holder.number} holds it)` : ''}`;
  const ev = runner.emit(ticket.id, 'note', { text: `${ARMED_NOTE}. ${who} handed it off; it is ${where}, and ${APP_NAME} ships it then with no turn, unless someone writes here, a turn runs or the branch moves first.` });
  store.setSetting(armedKey(ticket.id), { when: 'lane', args, head, event: ev.id, person, at: Date.now() } satisfies Armed);
  store.updateTicket(ticket.id, { state: 'outside', note: ARMED_NOTE }, by);
  runner.broadcastTicket(ticket.id);
  app.broadcast({ type: 'claims', projectId: pid });
  keeperMail(app, ticket, `(nothing to do unless the order should change) #${ticket.number} ${ticket.title} joined the ${LANE} queue by itself, ${where}: its hand-off is armed and ships when the lane passes to it. Reorder the queue to change that.`);
  return `It is ${where}; the server ships it when the lane passes to you, with no turn of yours. End your turn now and don't hand off again. If something rules the ship out then (someone wrote to you, a turn of yours runs, your branch moved, or a check refuses), you are woken with why.`;
}

/**
 * A person or Taskmaster sets a claim's queue (the page, the queue tool), and the page hears. One taken out of the pipeline lane's queue with
 * a hand-off armed for it would wait for a lane that never comes: it is disarmed and woken to say so.
 */
export function setClaimQueue(app: App, projectId: number, name: string, queue: number[], by: string) {
  const { store } = app;
  const before = name === LANE ? store.claims.waiting(projectId, LANE) : [];
  store.claims.setQueue(projectId, name, queue, by);
  app.broadcast({ type: 'claims', projectId });
  for (const id of before) {
    const t = store.getTicket(id);
    if (!t || queue.includes(id) || holdsLane(store.claims, t) || waitingArmed(app, id)?.when !== 'lane') continue;
    store.deleteSetting(armedKey(id));
    if (isArmedNote(t.note)) store.updateTicket(id, { state: null, note: null }, { kind: 'server' });
    app.runner.send(id, APP_NAME, `${by} took you out of the pipeline lane's queue, so your armed hand-off won't ship by itself. Ask the Taskmaster (message_coordinator) when you may ship: handing off again puts you at the end of the queue.`);
  }
}

/**
 * hand_off_land's lane (#2046): a plain ship to main that changes a pipeline file, from a minion that doesn't hold the
 * lane, is armed instead of started (a free lane is taken). Null: ship now. Else what to tell the minion. An outage fix
 * and a rolled-back deploy's fix jump the line, as the lane's rule says; a merge into a build isn't a ship to main (a
 * build's own ship to main is).
 */
export async function laneHandoff(app: App, ticket: Ticket, body: Record<string, unknown>): Promise<string | null> {
  if (body.into !== undefined || body.outage === true || body.fix === true) return null;
  const why = await laneRefusal(app, ticket);
  // None, or git can't tell (no main to diff against): it ships, as such a hand-off always did.
  if (!why || !(await pipelineChanges(ticket.cwd!))?.length) return null;
  const head = await gitOut(['rev-parse', 'HEAD'], ticket.cwd!);
  if (!head) throw new HttpError(409, "Not handed off: git couldn't read your worktree's commit");
  // Read again after the git calls: the lane may have passed to it meanwhile, with nothing armed to fire.
  if (holdsLane(app.store.claims, ticket) || takeFreeLane(app, ticket)) return null;
  return `Armed, not started: ${why}. ${armForLane(app, ticket, body, head, null, 'You', { kind: 'minion' })}`;
}

/**
 * `claim` passed to `ticketId` (Closing.claimPassed), or it was let in beside the holder (ShipLane.letIn): ship its
 * armed hand-off now, with no turn. True when it had one (the line that would wake it isn't sent); `fallback` sends
 * that line, with why, if the ship is ruled out.
 */
export function fireArmed(app: App, ticketId: number, claim: string, fallback: (why: string) => void, started = `The pipeline lane is yours, so ${APP_NAME} started your armed hand-off with no turn.`): boolean {
  if (claim !== LANE) return false;
  const armed = waitingArmed(app, ticketId);
  if (armed?.when !== 'lane') return false;
  return fire(app, ticketId, armed, started, fallback);
}

/**
 * Ship `armed` now, with no turn, through Ship It's guards. Once: it is marked firing first, a refusal calls `fallback` with why
 * and never re-arms. A proof or live trigger that meets the pipeline lane takes it when free, else waits in its queue
 * (armForLane): that is the next trigger, not a second try. False when the minion is gone.
 */
function fire(app: App, ticketId: number, armed: Armed, started: string, fallback: (why: string) => void): boolean {
  const ticket = app.store.getTicket(ticketId);
  if (!ticket) return false;
  void fireNow(app, ticket, armed, started, fallback);
  return true;
}

/**
 * Why a message rules an armed ship out. Anyone at all, not only a person as for a Ship It press: a Taskmaster's "hold that" or a wake
 * (a turn of its) counts. Not Citadel's own held notes (leaveMail): no one spoke and no turn ran (#2089: CI's hold stopping a proof leaves one).
 */
function wroteSince(app: App, ticketId: number, event: number): string | null {
  const e = app.store
    .eventsOfKinds(ticketId, ['user_message'], event)
    .map((x) => JSON.parse(x.data) as { author: string; mail?: boolean; note?: boolean })
    .find((d) => !(d.mail && d.note));
  return e ? `${e.author} wrote to you after you armed it` : null;
}

/** fire, awaited: done once the ship started, went back to waiting, or was handed back with why. */
async function fireNow(app: App, ticket: Ticket, armed: Armed, started: string, fallback: (why: string) => void, by: ChangeBy = { kind: 'server' }) {
  const ticketId = ticket.id;
  // Once: only its next hand-off arms again. The ship's start (startHandoff) or a refusal takes the key; a restart before either finds it.
  app.store.setSetting(armedKey(ticketId), { ...armed, firing: true } satisfies Armed);
  // Gone once the minion was dismissed, handed off anew, or handed back by the new server of a warm handover (wakeCutOff) while the checks ran here.
  const mine = () => {
    const now = app.store.getSetting<Armed>(armedKey(ticketId));
    return !!now?.firing && now.event === armed.event;
  };
  const failed = (why: string) => {
    if (!mine()) return;
    app.store.deleteSetting(armedKey(ticketId));
    if (isArmedNote(app.store.getTicket(ticketId)?.note)) app.store.updateTicket(ticketId, { state: null, note: null }, { kind: 'server' });
    fallback(why);
  };
  const wrote = () => (mine() ? wroteSince(app, ticketId, armed.event) : 'it is off already');
  const ship = () => shipPrepared(app, ticket, armed, { since: armed.event, what: 'you armed it', person: armed.person, by, still: wrote });
  try {
    let why = await ship();
    const toLane = armed.when !== 'lane' && why !== null && typeof why !== 'string' && 'lane' in why && mine();
    if (toLane && (holdsLane(app.store.claims, ticket) || takeFreeLane(app, ticket))) why = await ship();
    if (why === null) app.runner.emit(ticketId, 'note', { text: started });
    else if (typeof why === 'string') failed(why);
    else if ('hold' in why) {
      if (mine()) armForHold(app, ticket, armed, why.hold);
    } else if (toLane) armForLane(app, ticket, armed.args, armed.head, armed.person, 'You', { kind: 'server' });
    else failed(why.lane);
  } catch (err) {
    failed(thrown(err).message!);
  }
}

const holdNote = (h: Hold) => holdLine(h).replace('Held', 'held').split('. ')[0].slice(0, 60);

/** Arm a high-risk ship nobody gave a go for until its scheme's hold ends. One that waited on it already waits on, with no new line. */
function armForHold(app: App, ticket: Ticket, armed: Pick<Armed, 'args' | 'head' | 'person'> & Partial<Armed>, hold: Hold, by: ChangeBy = { kind: 'server' }) {
  const { args, head, person } = armed;
  const kept = armed.when === 'healthy' ? armed.event : undefined;
  const event = kept ?? app.runner.emit(ticket.id, 'note', { text: `${holdLine(hold)} ${APP_NAME} ships this then with no turn, unless someone writes here, a turn runs or the branch moves first. A person can press Ship now on the Releases page.` }).id;
  app.store.setSetting(armedKey(ticket.id), { when: 'healthy', args, head, person, event, at: armed.at ?? Date.now() } satisfies Armed);
  app.store.updateTicket(ticket.id, { state: 'outside', note: holdNote(hold) }, by);
  app.runner.broadcastTicket(ticket.id);
  app.broadcast({ type: 'claims', projectId: ticket.project_id });
}

/** hand_off_land while its scheme's ships are on hold (#2848): a high-risk ship nobody gave a go for waits it out, armed. Null: ship now. Else what to tell the minion. */
export function holdHandoff(app: App, ticket: Ticket, body: Record<string, unknown>, h: Handoff): string | null {
  const hold = shipHold(app, ticket, h);
  if (!hold) return null;
  if (!h.head) throw new HttpError(409, "Not handed off: git couldn't read your worktree's commit");
  armForHold(app, ticket, { args: body, head: h.head, person: null }, hold, { kind: 'minion' });
  return `Armed, not started. High-risk ships wait in this scheme now. ${holdLine(hold)} The server ships yours then, with no turn of yours and no go needed. Only if it is itself the fix for that trouble, hand it off again with outage: true and it goes now. Otherwise end your turn now and don't hand off again. If something rules the ship out then (someone wrote to you, a turn of yours runs, your branch moved, or a check refuses), you are woken with why.`;
}

/** The ships a scheme's hold keeps, in the order they were handed off. */
export function heldShips(app: App, projectId: number): { ticket: Ticket; armed: Armed }[] {
  return app.store
    .settingsWithPrefix<Armed>(armedKey(0).replace(/0$/, ''))
    .filter((s) => s.value.when === 'healthy' && !s.value.firing)
    .flatMap(({ key, value }) => {
      const ticket = app.store.getTicket(Number(key.slice(key.lastIndexOf(':') + 1)));
      return ticket && ticket.status !== 'closed' && ticket.project_id === projectId ? [{ ticket, armed: value }] : [];
    })
    .sort((a, b) => a.armed.event - b.armed.event);
}

/** A sealed minion stays sealed: it reads this in its next turn. */
const handBack = (app: App, ticketId: number, why: string) => app.runner.send(ticketId, APP_NAME, `Your high-risk ship was on hold, and it didn't ship by itself: ${why}. Hand it off again once it's ready.`, [], { hold: true });

/** Ship what a hold kept. Why it didn't, once its minion is woken with that; else null. */
async function shipHeld(app: App, ticket: Ticket, armed: Armed, started: string, by?: ChangeBy): Promise<string | null> {
  let failed: string | null = null;
  await fireNow(
    app,
    ticket,
    armed,
    started,
    (why) => {
      failed = why;
      handBack(app, ticket.id, why);
    },
    by,
  );
  app.broadcast({ type: 'claims', projectId: ticket.project_id });
  return failed;
}

let looking = false;
/** Each minute: look at every scheme whose high-risk ships go by themselves, and once a hold is over ship what it kept, one after the other, so they keep their order. */
export async function checkHolds(app: App) {
  if (!app.shipHolds || looking) return;
  looking = true;
  try {
    app.shipHolds.switchOver();
    for (const p of app.store.listProjects()) {
      if (p.go_from === 'auto') await app.shipHolds.readCheck(p.id);
      const hold = p.go_from === 'auto' ? app.shipHolds.check(p.id) : null;
      for (const { ticket, armed } of heldShips(app, p.id)) {
        // Read again: an earlier one's ship took seconds, and a Ship now or a new hand-off may have come for this one.
        if (waitingArmed(app, ticket.id)?.event !== armed.event) continue;
        const wrote = hold && !app.runner.busy(ticket.id) && wroteSince(app, ticket.id, armed.event);
        if (!hold) await shipHeld(app, ticket, armed, `Ships are healthy again, so ${APP_NAME} started this one with no turn.`);
        else if (wrote) {
          // Handed back once its turn is over, not when the hold ends: until it hands off again the Releases page must not promise it.
          app.store.deleteSetting(armedKey(ticket.id));
          if (isArmedNote(app.store.getTicket(ticket.id)?.note)) app.store.updateTicket(ticket.id, { state: null, note: null }, { kind: 'server' });
          app.broadcast({ type: 'claims', projectId: p.id });
          handBack(app, ticket.id, wrote);
        } else if (isArmedNote(ticket.note) && ticket.note !== holdNote(hold)) {
          app.store.updateTicket(ticket.id, { note: holdNote(hold) }, { kind: 'server' });
          app.runner.broadcastTicket(ticket.id);
        }
      }
    }
  } finally {
    looking = false;
  }
}

/** A person pressed Ship now on a held ship: it goes with their go, hold or not. */
export async function shipNow(app: App, ticket: Ticket, name: string) {
  const armed = waitingArmed(app, ticket.id);
  if (armed?.when !== 'healthy') throw new HttpError(409, `#${ticket.number} is not on hold any more`);
  const go = `${name}, ${pacificStamp(Date.now())}, by Ship now`.slice(0, 200);
  // The press is the newest word, so what was written before it no longer rules the ship out; a turn that runs still does.
  const { id: event } = app.runner.emit(ticket.id, 'note', { text: `${name} pressed Ship now.` });
  const why = await shipHeld(app, ticket, { ...armed, event, args: { ...armed.args, go } }, `${APP_NAME} started this ship with no turn.`, { kind: 'person', name });
  if (why) throw new HttpError(409, `#${ticket.number} didn't ship: ${why}. It was woken to sort that out`);
}

/** At boot: a restart cut off these hand-offs between their trigger and their ship's start, and no trigger comes again, so each is handed back with a wake. */
export function wakeCutOff(app: App) {
  const { store } = app;
  for (const { key, value } of store.settingsWithPrefix<Armed>(armedKey(0).replace(/0$/, ''))) {
    if (!value.firing) continue;
    const id = Number(key.slice(key.lastIndexOf(':') + 1));
    const t = store.getTicket(id);
    // A closed one, or one whose ship did start, is told nothing.
    if (t && t.status !== 'closed' && !app.landings.hasHandoff(id)) {
      if (isArmedNote(t.note)) store.updateTicket(id, { state: null, note: null }, { kind: 'server' });
      app.runner.send(id, APP_NAME, `The server restarted while it was starting your armed hand-off, so it didn't ship. Hand it off again once it's ready.`);
    }
    store.deleteSetting(key); // last: a second restart before here wakes it twice, never not at all
  }
}

/** Arm a hand-off on its trigger (proof or live): it waits, with the chat line and the list's note naming the wait. What to tell the minion. */
function armFor(app: App, ticket: Ticket, armed: Omit<Armed, 'event' | 'at' | 'person'>, note: string, then: string): string {
  const ev = app.runner.emit(ticket.id, 'note', { text: `${note}. You handed it off; ${APP_NAME} ships it ${then} with no turn, unless someone writes here, a turn runs or the branch moves first.` });
  app.store.setSetting(armedKey(ticket.id), { ...armed, event: ev.id, person: null, at: Date.now() } satisfies Armed);
  app.store.updateTicket(ticket.id, { state: 'outside', note }, { kind: 'minion' });
  app.runner.broadcastTicket(ticket.id);
  return `Armed, not started: the server ships it ${then}, with no turn of yours (a pipeline change then waits for the pipeline lane by itself). End your turn now and don't hand off again. If something rules the ship out then (someone wrote to you, a turn of yours runs, your branch moved, or a check refuses), you are woken with why.`;
}

/**
 * hand_off_land's `when` (#2089): "proof" or {live: "#N" | "<commit>"} arms the hand-off on that trigger instead of
 * starting it. Null: no `when`, or what it waits on is live already, so it ships now. Else what to tell the minion.
 */
export async function triggerHandoff(app: App, ticket: Ticket, body: Record<string, unknown>): Promise<string | null> {
  const { when, ...args } = body;
  if (when === undefined) return null;
  const live = when && typeof when === 'object' && !Array.isArray(when) ? (when as { live?: unknown }).live : undefined;
  if (when !== 'proof' && typeof live !== 'string') throw new HttpError(400, 'Not handed off: when is "proof" or {"live": "#N" or a commit}');
  if (args.into !== undefined) throw new HttpError(400, 'Not handed off: a merge into a build goes at once, so leave out when');
  const head = await gitOut(['rev-parse', 'HEAD'], ticket.cwd!);
  if (!head) throw new HttpError(409, "Not handed off: git couldn't read your worktree's commit");
  if (when === 'proof') {
    // Each a wait with no end: no such workflow here (every scheme may arm), a commit GitHub hasn't got, or a proof already told.
    if (
      !(await access(join(ticket.cwd!, '.github', 'workflows', PROOF_WORKFLOW)).then(
        () => true,
        () => false,
      ))
    )
      throw new HttpError(400, `Not handed off: this repo has no .github/workflows/${PROOF_WORKFLOW}, so no proof would ever come; leave out when`);
    const remote = (await gitOut(['remote'], ticket.cwd!))?.split('\n').includes('origin');
    if (remote && (await gitOut(['rev-parse', '-q', '--verify', `refs/remotes/origin/${ticket.branch}`], ticket.cwd!)) !== head) {
      // A push from a lent computer moves that ref only in its own copy (#3122), so origin has the last word.
      const ref = `refs/heads/${ticket.branch}`;
      const repo = app.store.getProject(ticket.project_id)?.repo_dir;
      const env = repo ? schemeGithub(app.store, app.github, repo, app.dataDir) : undefined;
      const tip = await gitOut(['ls-remote', 'origin', ref], ticket.cwd!, { env: { GIT_TERMINAL_PROMPT: '0', ...env } });
      if (tip === null)
        throw new HttpError(
          409,
          `Not handed off: ${APP_NAME} couldn't check on GitHub that ${ticket.branch} is at your commit ${head.slice(0, 7)}: GitHub didn't answer, or refused the scheme's login. Hand it off again in a minute; if that fails too, end your turn without when and hand off once the proof's result wakes you`,
        );
      if (!tip.split('\n').includes(`${head}\t${ref}`)) throw new HttpError(409, `Not handed off: origin's ${ticket.branch} isn't at your commit ${head.slice(0, 7)}, so no proof of it can run. Push it, dispatch ${PROOF_WORKFLOW} on it, then hand off`);
    }
    const seen = app.store.getSetting<{ head: string; conclusion: string | null }>(proofKey(ticket.id));
    if (seen?.head === head) {
      if (seen.conclusion === 'success') return null; // proven already: it ships now
      throw new HttpError(409, `Not handed off: the ${PROOF_WORKFLOW} run on ${head.slice(0, 7)} ended ${seen.conclusion ?? 'without a result'}; fix it and prove it again`);
    }
    return armFor(app, ticket, { when: 'proof', args, head }, PROOF_NOTE, `once the ${PROOF_WORKFLOW} run on \`${head.slice(0, 7)}\` goes green`);
  }
  const { store, waiters } = app;
  let on: NonNullable<Armed['live']>;
  // `#N`, or a bare number too short for a commit prefix: an all-digit sha like 6445170933 is a commit, not a minion.
  const asked = /^(?:#(\d+)|(\d{1,6}))$/.exec(String(live).trim());
  const num = asked && (asked[1] ?? asked[2]);
  if (num) {
    const leader = store.getTicketByNumber(ticket.project_id, Number(num));
    if (!leader || leader.kind === 'coordinator') throw new HttpError(404, `Not handed off: there is no minion #${num} in this scheme`);
    if (leader.id === ticket.id) throw new HttpError(400, 'Not handed off: a hand-off waits on another minion, not your own');
    const f = await waiters.follow(leader.id, 'live');
    if (f.state === 'unshipped') throw new HttpError(409, `Not handed off: #${leader.number} was dismissed without shipping, so its work will never be live`);
    if (f.state === 'go') return null;
    on = { after: leader.id, number: leader.number ?? Number(num), base: f.base, since: f.since };
  } else {
    const elsewhere = await waiters.elsewhere(ticket.id);
    const commit = await waiters.resolve(String(live).trim(), store.getProject(ticket.project_id)?.repo_dir ?? null, !!elsewhere);
    if (!commit) throw new HttpError(400, `Not handed off: no commit ${String(live).slice(0, 40)} in ${elsewhere ? '' : 'the live checkout or '}the scheme's repo`);
    on = { commit };
    if ((await waiters.liveState(ticket.id, on)) === 'go') return null;
  }
  const said = armFor(app, ticket, { when: 'live', args, head, live: on }, liveNote(liveWhat(on)), `once ${liveWhat(on)} is live`);
  // A deploy or dismissal whose check ran while this one read git found nothing armed: look again now.
  void waiters.check().catch((err) => console.error(`Checking #${ticket.number}'s armed hand-off failed:`, err));
  return said;
}

/** The newest live check (each deploy and dismissal, LiveWaiters.armed): ship each hand-off armed on what is live now. How many fired. */
export async function fireLive(app: App): Promise<number> {
  const { store, waiters } = app;
  let fired = 0;
  for (const { key, value } of store.settingsWithPrefix<Armed>(armedKey(0).replace(/0$/, ''))) {
    if (value.when !== 'live' || !value.live || value.firing) continue;
    const id = Number(key.slice(key.lastIndexOf(':') + 1));
    const t = store.getTicket(id);
    if (!t || t.status === 'closed') continue;
    const state = await waiters.liveState(id, value.live);
    // Read again after git: a hand-off since, or a dismissal, replaced or dropped it.
    const now = waitingArmed(app, id);
    if (state === 'wait' || now?.event !== value.event) continue;
    const what = liveWhat(value.live);
    if (state === 'unshipped') {
      store.deleteSetting(armedKey(id));
      if (isArmedNote(store.getTicket(id)?.note)) store.updateTicket(id, { state: null, note: null }, { kind: 'server' });
      app.runner.send(id, APP_NAME, `${what} was dismissed without shipping, so the hand-off you armed on it being live won't ship by itself. Decide whether to ship without it.`);
      continue;
    }
    if (fire(app, id, now, `${what}'s work is live, so ${APP_NAME} started your armed hand-off with no turn.`, (why) => app.runner.send(id, APP_NAME, `${what} is live now.\n\nYour armed hand-off didn't ship by itself: ${why}. Hand it off again once it's ready.`))) fired++;
  }
  return fired;
}

/**
 * CI health's wake for a finished run the minion dispatched (#678), first offered here (#2089): a flake-proof run while a
 * hand-off is armed on its proof. Green on the armed commit ships it; any other end on that commit drops it and wakes the
 * minion with the run; a run on another commit is a chat note, since it proves nothing about what is armed (held mail would
 * count as someone writing, and rule the armed ship out). Any other run while armed is held mail. True when it
 * took the run, so CI health's own wake isn't sent.
 */
export function fireProof(app: App, ticketId: number, run: Pick<Run, 'path' | 'name' | 'head_sha' | 'conclusion'>, text: string): boolean {
  const armed = waitingArmed(app, ticketId);
  // Any other wake while armed, or a second green on a commit whose green already started the ship, is held mail: a turn
  // now would rule the armed ship out (a person reads it in the chat, the minion on its next turn).
  const held = () => (app.runner.leaveMail(ticketId, APP_NAME, text), true);
  if (workflowFile(run as Run) !== PROOF_WORKFLOW) return armed ? held() : false;
  const seen = app.store.getSetting<{ head: string; conclusion: string }>(proofKey(ticketId));
  app.store.setSetting(proofKey(ticketId), { head: run.head_sha, conclusion: run.conclusion });
  if (armed?.when !== 'proof') return armed || (seen?.head === run.head_sha && seen.conclusion === 'success' && run.conclusion === 'success') ? held() : false;
  const short = armed.head.slice(0, 7);
  if (run.head_sha !== armed.head) {
    app.runner.emit(ticketId, 'note', { text: `${text}\n\n(It ran on \`${String(run.head_sha).slice(0, 7)}\`, not \`${short}\`, the commit your armed hand-off waits on, so it changes nothing there.)` });
    return true;
  }
  if (run.conclusion === 'success') return fire(app, ticketId, armed, `The flake proof on ${short} went green, so ${APP_NAME} started your armed hand-off with no turn.`, (why) => app.runner.send(ticketId, APP_NAME, `${text}\n\nYour armed hand-off didn't ship by itself: ${why}. Hand it off again once it's ready.`));
  app.store.deleteSetting(armedKey(ticketId));
  if (isArmedNote(app.store.getTicket(ticketId)?.note)) app.store.updateTicket(ticketId, { state: null, note: null }, { kind: 'server' });
  app.runner.send(ticketId, APP_NAME, `${text}\n\nYour armed hand-off is off: the proof wasn't green. Fix it, prove it again and hand off again.`);
  return true;
}
