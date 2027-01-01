// Dismissing a minion and what comes before and after: what keeps it open, a close_self's wait for its turn's end, a live
// deploy's dismissal, the queue and rows a dismissed one leaves, its claims passing on, and a reopen's worktree.
// Moved out of runner.ts (#1840): it takes what it needs from the Runner as `ClosingDeps`.
import { untilSaved } from './http.ts';
import { clip } from './minion-relay.ts';
import { ACTIVE } from './machine-jobs.ts';
import type { MinionJobs } from './minion-jobs.ts';
import { type LongJob, longOwed } from './long-jobs.ts';
import type { BoxWatch } from './machines.ts';
import { pacificWeekday } from './pacific.ts';
import type { WaitRow } from './waits-readout.ts';
import { isArmedNote } from './armed-handoff.ts';
import { armedKey, proofKey } from './db-keys.ts';
import { askerKey, pagePlanKey, planKey, type EventRow, type Project, type Store, type Ticket } from './db.ts';
import { APP_NAME } from './appname.ts';
import type { Claim } from './claims.ts';
import { SHIP_LANE, SKIP_AFTER_MS } from './ship-lane.ts';
import type { Approvals } from './approvals.ts';
import { cardText, type CardLink } from './card-links.ts';
import type { Lanes } from './lanes.ts';
import type { DismissedCleanup } from './dismissed-cleanup.ts';
import { thrown } from './thrown.ts';
import { size } from './build-output.ts';
import { keepaliveKey } from './keepalive.ts';
import { startHoldKey } from './minion-budget.ts';
import type { MinionQueue } from './minion-queue.ts';
import { KILL_NOTE, NET_NOTE, type Resumes } from './resumes.ts';
import type { LinePlaces } from './line-place.ts';
import type { TurnLine } from './turn-line.ts';
import type { RunsOn } from './runs-on.ts';
import type { Urgent } from './urgent.ts';
import { owedWhy } from './owed-steps.ts';
import { contextKey, windowKey, closeCancelledKey, sealKey, cutSealKey, type Seal, turnKey, talkedKey, commandsKey, DEPLOY_WAIT_PREFIX } from './turn-keys.ts';
import type { Broadcast, TurnState } from './runner.ts';

/**
 * The minions whose live deploy waits for a turn to end (deployLive), each also a setting: a deploy that waited for a
 * queued message lost its wait to the next restart, and the turn's end dismissed nothing and said nothing (#1855, #2312).
 */
export class DeployWaits extends Set<number> {
  private store: Pick<Store, 'setSetting' | 'deleteSetting' | 'settingKeys'>;

  constructor(store: Pick<Store, 'setSetting' | 'deleteSetting' | 'settingKeys'>) {
    super();
    this.store = store;
    for (const key of store.settingKeys(DEPLOY_WAIT_PREFIX)) super.add(Number(key.slice(DEPLOY_WAIT_PREFIX.length)));
  }

  override add(ticketId: number) {
    if (!this.has(ticketId)) this.store.setSetting(DEPLOY_WAIT_PREFIX + ticketId, true);
    return super.add(ticketId);
  }

  override delete(ticketId: number) {
    if (this.has(ticketId)) this.store.deleteSetting(DEPLOY_WAIT_PREFIX + ticketId);
    return super.delete(ticketId);
  }
}

/** A server close's reason without the part that says it closed, for a note that it stays open after all. */
export const withoutClose = (reason: string) => reason.replace(/,? so it dismissed this fix minion\.?$/, '.');

/** The waits in the outbox a minion set to be woken by; what others wait to send it (a relay, its brief) is not its own work. */
const OWN_WAKES = new Set(['wake_at', 'wake_when_live', 'file_wake', 'runners_back']);

/** What closing a minion needs from the Runner. */
export interface ClosingDeps {
  store: Store;
  queue: MinionQueue;
  lanes: Lanes;
  turnLine: TurnLine;
  runsOn: Pick<RunsOn, 'over'>;
  urgent: Urgent;
  places: LinePlaces;
  resumes: Resumes;
  approvals: Pick<Approvals, 'waiting'>;
  turns: ReadonlyMap<number, unknown>;
  /** Minions to dismiss once their running turn ends, → why. */
  closing: Map<number, string | null>;
  deployedMidTurn: Set<number>;
  emit: (ticketId: number, kind: string, data: unknown) => EventRow;
  broadcast: Broadcast;
  broadcastTicket: (ticketId: number) => void;
  setStatus: (ticketId: number, status: Ticket['status']) => void;
  saveTurn: (ticketId: number, patch: Partial<TurnState>) => void;
  isRunning: (ticketId: number) => boolean;
  queued: (ticketId: number) => number;
  heldFor: (ticketId: number) => string | null;
  send: (ticketId: number, author: string, text: string, images?: [], extra?: { hold?: boolean }, steer?: boolean) => unknown;
  leaveMail: (to: number, author: string, text: string) => void;
  dropCard: (ticketId: number, reason: string) => unknown;
  forgetMaps: (ticketId: number) => void;
  jobs: () => Pick<MinionJobs, 'unheard'> | null;
  waits: (ticket: Ticket) => WaitRow[];
  followed: () => { longs: LongJob[]; watches: BoxWatch[] };
  onClose: (ticketId: number) => Promise<void> | void;
  endStartNow: (ticketId: number) => void;
  clearBuild: DismissedCleanup['clearBuild'];
  restoreDir: (ticket: Ticket, project: Project) => Promise<void>;
  cardLinks: (ticket: Ticket) => CardLink[];
  ciHold: (ticketId: number) => string | null | undefined;
  /** A claim passed to `ticketId`: ship its armed hand-off (#2046, fireArmed); true when it had one, and `fallback` wakes it if that is ruled out. */
  armed: (ticketId: number, claim: string, fallback: (why: string) => void) => boolean;
}

export class Closing {
  private d: ClosingDeps;
  /** The closes waiting for a turn's end that the server set, not the minion's own close_self (closeAfterTurn); read only while `closing` has the minion. */
  private byServer = new Set<number>();
  constructor(d: ClosingDeps) {
    this.d = d;
  }

  /**
   * A claim holder's work shipped (#1334, the land's `landed` hook) as `commit`: its claims pass on once that is live
   * (holdersLive), or as shipped when it is dismissed, which the time estimate counts, not as an unshipped dismissal.
   */
  holderShipped(ticketId: number, commit: string) {
    this.d.store.claims.shipped(ticketId, commit);
  }

  /**
   * Pass on each claim whose holder's ship is live (#1985), even when the holder stays open for checks: the dismissal
   * alone left the pipeline lane idle for 41 min in one morning. `live`: whether a holder's commit is live.
   */
  async holdersLive(live: (ticketId: number, commit: string) => Promise<boolean>) {
    for (const c of this.d.store.claims.shippedClaims()) {
      const seenLive = async (id: number, landed: string) => {
        const went: string[] = [];
        for (const commit of landed.split(' ').filter(Boolean)) if (await live(id, commit)) went.push(commit);
        return went;
      };
      const went = await seenLive(c.holder, c.landed);
      const ahead = await seenLive(c.beside, c.beside_landed);
      if (await untilSaved(() => this.d.store.claims.besideLive(c, ahead))) {
        this.d.emit(c.beside, 'note', { text: `Its change is live, so its turn beside the ${c.name} claim's holder is over.` });
        this.d.broadcast({ type: 'claims', projectId: c.project_id });
      }
      const holder = this.d.store.getTicket(c.holder);
      const passed = await untilSaved(() => this.d.store.claims.holderLive(c, went));
      if (!passed || !holder) {
        if (went.length) this.d.broadcast({ type: 'claims', projectId: c.project_id });
        continue;
      }
      const next = passed.to && this.d.store.getTicket(passed.to.holder);
      this.d.emit(holder.id, 'note', { text: `Its change is live, so the ${c.name} claim ${next ? `passed to #${next.number}` : 'is free'}.` });
      this.claimPassed(c.project_id, [passed], `#${holder.number}'s change, its holder's, is live`, `#${holder.number} ${holder.title}`);
    }
  }

  /** A dismissed minion's claims (#921) pass to the next in each one's queue, or free themselves (#1334: claimPassed). */
  private async freeClaims(ticketId: number) {
    const minion = this.d.store.getTicket(ticketId);
    const shipped = this.d.store.claims.shippedClaims().some((c) => c.landed && c.holder === ticketId);
    // On the write worker: a locked database held everyone up while one minion was dismissed (#3080).
    const passed = await this.d.store.claims.releaseHeldBy(ticketId, shipped ? 'live' : 'dismissed');
    if (minion) this.claimPassed(minion.project_id, passed, `#${minion.number}, its holder, ${shipped ? 'shipped and was dismissed' : 'was dismissed'}`, `#${minion.number} ${minion.title}`);
  }

  /**
   * Claims that changed hands (#1334). The new holder hears it in one chat line, which wakes it, sealed or not. One wake
   * when a chain or wake_when_live fires for it at the same go-live (Cara, 2026-11-20, "Separate, one wake"): a chained
   * minion still holding its brief gets the line as held mail, read with its brief when its chain starts it, and one
   * already running (just started by its chain or wake) takes it mid-turn. Whoever keeps the scheme's claims hears it as
   * held mail. A scheme's page redraws either way.
   */
  claimPassed(projectId: number, passed: ({ from: Claim; to?: Claim } | { from?: undefined; to: Claim })[], why: string, author: string) {
    if (!passed.length) return;
    const keeper = this.d.store.getOverlord(projectId);
    for (const { from, to } of passed) {
      const next = to && this.d.store.getTicket(to.holder);
      if (next && next.status !== 'closed' && from?.beside === next.id && from.beside_handed) {
        // Handed off beside it already: its ship may be running (a message would count as one to answer).
        this.d.emit(next.id, 'note', { text: `It holds the ${to!.name} claim now: ${why}.` });
      } else if (next && next.status !== 'closed') {
        const line = `You hold the ${to!.name} claim now: ${why}. It passes to the next in its queue when your change is live, or you are dismissed. More than one piece to ship? Before the first ships, ask your Taskmaster (message_coordinator, need: ask) to keep it for you (claim's keep).${to!.name === SHIP_LANE ? ` Hand off within ${SKIP_AFTER_MS / 60_000} min: past that, one that is ready goes first and you are next after it.` : ''}`;
        const tell = (extra = '') => {
          if (this.d.heldFor(next.id)) this.d.send(next.id, APP_NAME, line + extra, [], { hold: true });
          else {
            if (this.d.store.getTicket(next.id)?.state === 'parked') this.d.store.updateTicket(next.id, { state: null });
            this.d.send(next.id, APP_NAME, line + extra, [], {}, this.d.isRunning(next.id));
          }
        };
        // An armed hand-off (#2046) ships now with no turn; the line goes only if that is ruled out, saying why.
        if (!this.d.armed(next.id, to!.name, (no) => tell(`\n\nYour armed hand-off didn't ship by itself: ${no}. Hand it off again once it's ready.`))) tell();
      }
      if (keeper && keeper.id !== to?.holder) {
        this.d.leaveMail(keeper.id, author, `(nothing to do unless something waits on it) ${(from ?? to)!.name} ${next ? `passed to #${next.number} ${next.title}, next in its queue` : 'is free'}: ${why}.`);
      }
    }
    this.d.broadcast({ type: 'claims', projectId });
  }

  /**
   * Close a ticket that is not running. Its worktree and branch are kept, and its temp folder for a day (#3167,
   * DismissedCleanup.sweepTmp). Its preview and build output (#336) go on its lane, after its last turn's save; resolves once they are gone.
   */
  close(ticketId: number, text: string): Promise<void> {
    // A wait's messages stay in the queue: dropQueue below names them.
    this.d.resumes.cancelLimitWait(ticketId);
    this.d.resumes.cancelNetWait(ticketId);
    this.d.resumes.cancelKillWait(ticketId);
    this.d.resumes.cancelFailWait(ticketId);
    // The wait's label goes with it, or a reopened minion promises a resume nobody holds (#2941): one still sealed reads as sealed.
    const was = this.d.store.getTicket(ticketId);
    const seal = this.d.heldFor(ticketId) ? this.d.store.getSetting<Seal>(sealKey(ticketId)) : null;
    if (was?.state === 'limited') this.d.store.updateTicket(ticketId, seal ?? { state: null, note: null });
    else if (was?.note === NET_NOTE || was?.note === KILL_NOTE) this.d.store.updateTicket(ticketId, seal ?? { note: null });
    this.d.dropCard(ticketId, 'The minion was dismissed while this waited.');
    this.d.store.deleteSetting(closeCancelledKey(ticketId));
    // Nor wait on its start card (#1674): a person's reopen is its start.
    this.d.store.deleteSetting(startHoldKey(ticketId));
    // Nor ship an armed hand-off (#2046) once the lane comes.
    this.d.store.deleteSetting(armedKey(ticketId));
    if (isArmedNote(this.d.store.getTicket(ticketId)?.note)) this.d.store.updateTicket(ticketId, { state: null, note: null });
    this.d.store.deleteSetting(proofKey(ticketId));
    this.d.store.deleteSetting(sealKey(ticketId));
    this.d.store.deleteSetting(cutSealKey(ticketId));
    // A reopened minion shouldn't offer the go-ahead it had when dismissed.
    if (this.d.store.getTicket(ticketId)?.replies) this.d.store.updateTicket(ticketId, { replies: null });
    this.d.setStatus(ticketId, 'closed');
    this.d.emit(ticketId, 'note', { text });
    // At once, not on the lane: a closed minion holds nothing for a next turn, and next() must find nothing to start.
    this.dropQueue(ticketId);
    void this.freeClaims(ticketId).catch((err) => console.error(`Ticket ${ticketId}: could not pass its claims on: ${thrown(err).message}`));
    this.d.forgetMaps(ticketId);
    // A split scheme's Taskmasters read it in their next turn's digest (#919's noteDigest).
    const gone = this.d.store.getTicket(ticketId);
    if (gone && gone.kind !== 'coordinator' && this.d.store.isSplit(gone.project_id)) this.d.store.noteDigest(gone.project_id, 0, `#${gone.number} ${gone.title} was dismissed`);
    return this.d.lanes.run(ticketId, 'dismissal cleanup', async () => {
      await this.d.onClose(ticketId);
      // Read again: it may have been reopened while its preview stopped.
      const still = this.d.store.getTicket(ticketId);
      if (still?.status === 'closed') {
        this.closedRows(ticketId);
        await this.d.clearBuild(still).then(
          (r) => r?.dirs && console.log(`Ticket ${ticketId}: cleared ${size(r.bytes)} of build output on dismissal.`),
          (err) => console.error(`Ticket ${ticketId}: could not clear its build output: ${err.message}`),
        );
      }
    });
  }

  /**
   * A dismissed minion's queue and the per-minion rows nothing else deletes (#1378). What still waited in the queue,
   * held mail included, is named in a chat line (no-action notices aside): each already has its own message in the chat, marked unread.
   */
  closedCleanup(ticketId: number, keepHeld = false) {
    this.dropQueue(ticketId, keepHeld);
    this.closedRows(ticketId);
  }

  private dropQueue(ticketId: number, keepHeld = false) {
    this.d.turnLine.leave(ticketId);
    this.d.runsOn.over(ticketId);
    this.d.urgent.done(ticketId);
    this.d.endStartNow(ticketId);
    this.d.places.refused(ticketId, false);
    // A no-action notice (its own PR merged, #619) was never meant to be read before a close: it isn't named.
    const left = this.d.queue.clear(ticketId, keepHeld).filter((m) => !m.fyi);
    if (left.length) {
      const what = left.map((m) => clip(`${m.author}: ${m.text}`)).join('; ');
      this.d.emit(ticketId, 'note', { text: `Dismissed before ${left.length === 1 ? 'this message was' : `these ${left.length} messages were`} read: ${what}` });
    }
  }

  private closedRows(ticketId: number) {
    // Not its budget marks: each is once ever per minion, so a reopen isn't asked and its Taskmaster woken again (2R1).
    this.d.deployedMidTurn.delete(ticketId);
    for (const key of [contextKey(ticketId), windowKey(ticketId), commandsKey(ticketId), planKey(ticketId), pagePlanKey(ticketId), keepaliveKey(ticketId), askerKey(ticketId)]) this.d.store.deleteSetting(key);
  }

  /** A reopened minion gets its worktree back now, not at its next turn, so its files and preview are there (#660). */
  reopened(ticketId: number): Promise<void> {
    return this.d.lanes.run(ticketId, 'worktree restore', () => {
      const ticket = this.d.store.getTicket(ticketId);
      const project = ticket && this.d.store.getProject(ticket.project_id);
      if (ticket && ticket.status !== 'closed' && project) return this.d.restoreDir(ticket, project);
    });
  }

  /**
   * A deploy this minion queued is live (tools/deploy.sh reported ok). A minion waiting on it in state
   * pending-deploy is dismissed, unless something is still open: a question card, a step owed by hand (owed-steps.ts),
   * work the server still does for it (stillWorks), a failed last turn, or a person who wrote to it since it went into pending-deploy.
   * Mid-turn or with messages queued (approval cards only exist mid-turn), it waits for the last of
   * those turns to end. Returns whether it was dismissed.
   */
  deployLive(ticketId: number): boolean {
    if (this.d.isRunning(ticketId) || this.d.queued(ticketId) || this.d.turnLine.has(ticketId)) {
      this.d.deployedMidTurn.add(ticketId);
      if (this.d.turns.has(ticketId)) this.d.saveTurn(ticketId, { deployed: true });
      return false;
    }
    const t = this.d.store.getTicket(ticketId);
    // shortcut: also takes the interim "outside" + "pending deploy" note, for minions that deployed before this state existed; drop it once none are left.
    const pending = t?.state === 'pending-deploy' || (t?.state === 'outside' && /pending deploy/i.test(t.note ?? ''));
    if (!t || t.status === 'closed' || t.status === 'error' || !pending) return false;
    if (this.d.store.getSetting(talkedKey(ticketId))) {
      this.d.store.deleteSetting(talkedKey(ticketId));
      this.d.store.updateTicket(ticketId, { state: null });
      this.d.broadcastTicket(ticketId);
      this.d.emit(ticketId, 'note', { text: 'The deploy is live, but someone wrote to this minion after it deployed, so it stays open.' });
      return false;
    }
    if (this.d.store.openCards(t.project_id).some((e) => e.ticket_id === ticketId && e.kind === 'question')) {
      this.d.emit(ticketId, 'note', { text: 'The deploy is live, but a question card is still open, so this minion stays open.' });
      return false;
    }
    const owed = owedWhy(this.d.store, ticketId);
    if (owed) {
      this.d.store.updateTicket(ticketId, { state: null });
      this.d.broadcastTicket(ticketId);
      this.d.emit(ticketId, 'note', { text: `The deploy is live, but ${owed}, so this minion stays open.` });
      return false;
    }
    const works = this.stillWorks(ticketId);
    if (works) {
      this.d.store.updateTicket(ticketId, { state: null });
      this.d.broadcastTicket(ticketId);
      this.d.emit(ticketId, 'note', { text: `The deploy is live, but ${works}, so this minion stays open.` });
      return false;
    }
    const work = this.d.store.cabalOpenWork(ticketId);
    if (work.length) {
      this.d.store.updateTicket(ticketId, { state: null });
      this.d.broadcastTicket(ticketId);
      this.d.emit(ticketId, 'note', { text: `The deploy is live, but its Plot is still open (${work.join('; ')}), so this minion stays open.` });
      return false;
    }
    const held = this.d.ciHold(ticketId);
    if (held) {
      this.d.store.updateTicket(ticketId, { state: 'outside', note: 'live; waiting on the CI re-run on main' });
      this.d.broadcastTicket(ticketId);
      this.d.emit(ticketId, 'note', { text: `The deploy is live, but ${held}, so this minion stays open.` });
      return false;
    }
    this.d.store.updateTicket(ticketId, { state: null });
    this.close(ticketId, 'The deploy is live, so it dismissed this minion.');
    return true;
  }

  /** A person wrote to this minion (a message, a comment or a card answer). */
  personWrote(ticketId: number) {
    if (this.d.store.getTicket(ticketId)?.state === 'pending-deploy') this.d.store.setSetting(talkedKey(ticketId), true);
  }

  /** The minion went into pending-deploy: a new deploy to wait on, so earlier talk no longer counts. */
  deployPending(ticketId: number) {
    this.d.store.deleteSetting(talkedKey(ticketId));
  }

  /**
   * Why close_self must leave this minion open for people, or null: a question, plan or approval card still
   * waiting on them, a step by hand still owed (owed-steps.ts), or a state (try, ready, complete) that tells them something is theirs to do. The deploy's
   * own dismissal (deployLive) has its own checks. `atCall`, for close_self's own answer: the card
   * reason carries the card's link, and ready doesn't count, since a finished minion sets it by habit
   * before close_self (closeAfterTurn clears it, #480). At the turn end it does count: a ready set
   * after close_self is the minion changing its mind.
   */
  keptOpen(ticketId: number, atCall = false): string | null {
    if (this.d.store.openCardAt(ticketId) !== null || this.d.approvals.waiting(ticketId)) {
      const card = atCall && this.d.cardLinks(this.d.store.getTicket(ticketId)!)[0];
      return card ? `${card.kind === 'approval' ? 'an' : 'a'} ${cardText(card)} is still waiting on people` : 'a question, plan or approval card is still waiting on people';
    }
    const owed = owedWhy(this.d.store, ticketId);
    if (owed) return owed;
    // A Plot's lead stays open until its last member is dismissed (#2325): its Plot card, and the starts it still owns, live on it.
    const work = this.d.store.cabalOpenWork(ticketId);
    if (work.length) return `its Plot still has open work (${work.join('; ')}): seal it until every member is dismissed (Citadel wakes it), start or remove its unstarted rows, then close`;
    const state = this.d.store.getTicket(ticketId)?.state;
    if (state === 'try' || (state === 'ready' && !atCall)) return `its state is ${state}, which tells people something is waiting for them`;
    // Complete is finished work kept open on purpose (#547): a report to read, or a person's close.
    if (state === 'complete') return 'its state is complete: it closes once a member has seen it';
    // Its running turn's own close_self closes after it; a turn still waiting is work nobody has done.
    if (!(atCall && this.d.isRunning(ticketId)) && this.d.turnLine.has(ticketId)) return 'a turn of its own waits for a worker';
    return this.d.ciHold(ticketId) ?? null;
  }

  /**
   * What the server still does for this minion past its turns, which wakes it when it ends, or null: a citadel-job, a wait
   * it handed over, a job on a lent computer, a wake it set. Every close the server makes by itself asks (#3167: one ended a
   * film's render); a person's dismiss and the minion's own close_self say it is done, so they don't.
   */
  stillWorks(ticketId: number): string | null {
    const job = this.d.jobs()?.unheard(ticketId)[0];
    if (job?.ended !== undefined) return `the ${job.kind === 'wait' ? 'wait' : 'job'} it handed over has just ended (\`${job.what}\`) and it hasn't heard how`;
    if (job) return job.kind === 'wait' ? `the wait it handed over is still running (\`${job.what}\`)` : `its job is still running (\`${job.what}\`)`;
    const [lent] = this.d.store.machineJobs({ ticket: ticketId, states: ['needs-go', 'queued', ...ACTIVE] }, 1);
    if (lent) return `its job on a lent computer hasn't ended (${lent.kind_name})`;
    const { longs, watches } = this.d.followed();
    const long = longs.find((j) => j.ticket === ticketId && longOwed(j));
    if (long) return `its long job hasn't ended (${long.what})`;
    const watch = watches.find((w) => w.ticket === ticketId);
    if (watch) return `its job on a lent computer hasn't ended (${watch.what})`;
    const wake = this.d.waits(this.d.store.getTicket(ticketId)!).find((w) => OWN_WAKES.has(w.kind) && (w.state === 'waiting' || w.state === 'held'));
    return wake ? `a wake it set is still to come (${wake.due ? pacificWeekday(wake.due) : wake.headline}: ${clip(wake.what)})` : null;
  }

  /** Why a dismissal that waited for its turn's end leaves the minion open after all, or null: work the turn handed over keeps it from the server's close, not from its own. */
  keptAtTurnEnd(ticketId: number): string | null {
    return this.keptOpen(ticketId) ?? (this.byServer.has(ticketId) ? this.stillWorks(ticketId) : null);
  }

  /** A restart mid-turn found a close the server had set (TurnState.closingByServer). */
  serverSetClose(ticketId: number) {
    this.byServer.add(ticketId);
  }

  /** Whether the close its running turn waits for is the server's. */
  closeIsServers(ticketId: number): boolean {
    return this.d.closing.has(ticketId) && this.byServer.has(ticketId);
  }

  /**
   * #1074: the red this minion fixed is green again, so dismiss it as its live deploy would have: after a running
   * turn, and not past a card or a state that keeps it open for people.
   */
  ciGreen(ticketId: number, text: string) {
    const t = this.d.store.getTicket(ticketId);
    if (!t || t.status === 'closed') return;
    if (this.d.isRunning(ticketId) || this.d.queued(ticketId) || this.d.turnLine.has(ticketId)) {
      if (!this.closeAfterTurn(ticketId, text, true)) this.d.emit(ticketId, 'note', { text: `${withoutClose(text)} It stays open for the work still under way.` });
      return;
    }
    const kept = this.keptOpen(ticketId) ?? this.stillWorks(ticketId);
    if (kept) {
      if (t.state === 'outside') this.d.store.updateTicket(ticketId, { state: null, note: null });
      this.d.broadcastTicket(ticketId);
      this.d.emit(ticketId, 'note', { text: `${withoutClose(text)} It stays open: ${kept}.` });
      return;
    }
    this.d.store.updateTicket(ticketId, { state: null });
    void this.close(ticketId, text);
  }

  /**
   * Close a running ticket once its current turn finishes cleanly. A turn that fails or is
   * stopped, or a message that arrives during it, leaves the ticket open instead. A state ready
   * is cleared here (keptOpen's atCall). `byServer`: the server's own close (its ship is in, its red is green), which work
   * handed over in that turn still stops (keptAtTurnEnd); one the minion asked for first stays its own.
   */
  closeAfterTurn(ticketId: number, reason: string | null, byServer = false): boolean {
    if (!this.d.isRunning(ticketId) || this.keptOpen(ticketId, true)) return false;
    if (this.d.store.getTicket(ticketId)?.state === 'ready') this.d.store.updateTicket(ticketId, { state: null });
    if (!byServer) this.byServer.delete(ticketId);
    else if (!this.d.closing.has(ticketId)) this.byServer.add(ticketId);
    this.d.closing.set(ticketId, reason);
    if (this.d.turns.has(ticketId)) this.d.saveTurn(ticketId, { closing: reason, closingByServer: this.closeIsServers(ticketId) || undefined });
    this.d.broadcastTicket(ticketId);
    return true;
  }

  /**
   * The minion handed off a ship (started or armed): a dismissal waiting for its turn's end, set as an earlier ship ended,
   * is off, since it would close the minion over this one (#2912). This ship's own end dismisses it.
   */
  shipHandedOff(ticketId: number) {
    if (this.d.closing.has(ticketId)) this.dropClosing(ticketId);
  }

  private dropClosing(ticketId: number) {
    this.d.closing.delete(ticketId);
    const { closing: _, ...turn } = this.d.store.getSetting<TurnState>(turnKey(ticketId)) ?? {};
    this.d.store.setSetting(turnKey(ticketId), turn);
  }

  /**
   * Close a finished minion once a member has read it (#811): its state is complete, no turn is running or queued,
   * no card waits, no step by hand is owed, the server works on nothing for it (stillWorks), and `name` had it open at its latest update (seen_at is at least updated_at, the sidebar's own
   * isSeen). Called when they leave it, so nobody is closed out from under their reading. Try, ready and by-hand
   * work are never complete, so they stay open. A message to the closed minion reopens it as before.
   * It saves why it closed (#3219): done, or replaced when its note says another took its work over (src/schedule-cards.ts); a word already saved stays.
   */
  closeIfSeen(ticketId: number, name: string): boolean {
    const t = this.d.store.getTicket(ticketId);
    if (!t || t.state !== 'complete' || t.status === 'closed' || t.status === 'running' || this.d.isRunning(ticketId) || this.d.store.cabalOpenWork(ticketId).length) return false;
    if (this.d.queue.size(ticketId) || this.d.queue.get(ticketId).paused || this.d.turnLine.has(ticketId) || this.d.store.openCardAt(ticketId) !== null || this.d.approvals.waiting(ticketId) || owedWhy(this.d.store, ticketId) || this.stillWorks(ticketId)) return false;
    if (this.d.store.seenAt(name, ticketId) < t.updated_at) return false;
    void this.close(ticketId, `Closed: ${name} saw its result`);
    const { props } = this.d.store;
    if (!props.forTarget('minion', ticketId).closedAs)
      props.set('minion', ticketId, t.project_id, { closedAs: /^replaced by #\d/.test(t.note ?? '') ? 'replaced' : 'done' }, name).then(
        () => this.d.broadcastTicket(ticketId),
        (err) => console.error(`Ticket ${ticketId}: could not save why it closed: ${err.message}`),
      );
    return true;
  }

  /**
   * A state set after close_self that keeps the minion open (complete, try, ready) cancels the pending close
   * there and then (#604), so the view and the state tool's reply stop promising a dismissal the turn end
   * would refuse. Returns why it was cancelled, or null when nothing was. `byOther`: a person (not the
   * minion's own state call, whose reply says so) set it, so the next turn is told (#619).
   */
  closeCancelled(ticketId: number, byOther = false): string | null {
    if (!this.d.closing.has(ticketId)) return null;
    const kept = this.keptOpen(ticketId);
    if (!kept?.startsWith('its state')) return null;
    this.dropClosing(ticketId);
    this.d.emit(ticketId, 'note', { text: `Claude's close_self was cancelled: ${kept}, so it stays open.` });
    if (byOther) this.d.store.setSetting(closeCancelledKey(ticketId), kept);
    this.d.broadcastTicket(ticketId);
    return kept;
  }
}
