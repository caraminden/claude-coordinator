import type { Project, Store, Ticket } from './db.ts';
import type { TurnPlace } from './claude-link.ts';
import { claudeConfigDir, restoreAhead } from './sessions.ts';
import { warmKey } from './turn-keys.ts';
import { thrown } from './thrown.ts';

/** A turn that is starting: whether a Stop came meanwhile, and whether it is only a keepalive, which nobody sees. */
export interface StartMark {
  stopped: boolean;
  keepalive?: true;
  /** Launching: whether it is a fresh start's own turn. A Stop calls a pending fresh start off, but for another turn's launch. */
  fresh?: boolean;
  /** The minion's status before it was shown running. */
  was?: Ticket['status'];
}

/** What a start waits on for good once its server has handed over: its lane stays taken, so nothing here acts on a minion that is the next server's (#3112). */
export const HANDED_OVER = new Promise<never>(() => {});

interface StartHost {
  store(): Store;
  noTurns(): boolean;
  detached(): boolean;
  placeFor(person: number | null, warm: string | undefined): TurnPlace | { refused: string };
  broadcastTicket(id: number): void;
  /** A start that ended with no turn and no launch: stopped, or its step had nothing to run. */
  startedNone(id: number, mark: StartMark): void;
}

/**
 * The turns that have left the line and aren't followed yet (#2844): waiting for a stray turn's check or their session's
 * restore, or launching (#1808). The one place that says a turn is starting: Stop, the list and the chat all ask it.
 */
export class StartingTurns extends Map<number, StartMark> {
  // Tests hold it open.
  restore = restoreAhead;
  private host: StartHost;

  constructor(host: StartHost) {
    super();
    this.host = host;
  }

  /** The minion's turn is starting: its mark, the same one from the first wait to the launch's end. */
  begin(id: number, keepalive = false): StartMark {
    const mark = this.get(id) ?? { stopped: false };
    if (keepalive) mark.keepalive = true;
    if (!this.has(id)) this.set(id, mark);
    return mark;
  }

  /** Over, if it still is `mark`'s start. */
  end(id: number, mark: StartMark): boolean {
    return this.get(id) === mark && this.delete(id);
  }

  /** Whether people see a turn of it starting. */
  shows(id: number): boolean {
    const mark = this.get(id);
    return !!mark && !mark.keepalive && !mark.stopped;
  }

  /** `go` once `wait` is in, the turn counting as starting meanwhile; a Stop by then means no `go`. */
  during<T>(id: number, wait: Promise<T>, go: (got: T) => unknown, keepalive = false): Promise<unknown> {
    const mark = this.begin(id, keepalive);
    if (!mark.keepalive) this.host.broadcastTicket(id);
    return wait
      .then((got) => (this.host.detached() ? HANDED_OVER : mark.stopped ? undefined : go(got)))
      .finally(() => {
        // A launch that took the mark on has ended it.
        if (this.end(id, mark)) this.host.startedNone(id, mark);
      });
  }

  /**
   * Run a lane's turn step once the minion's stored session is back in the config dir its turn will use
   * (restoreAhead: on a worker thread, as a 60 MB transcript held the event loop for seconds, #612). With nothing
   * to restore, as on most turns, the step runs at once, so a turn still counts as running as soon as it starts.
   * startTurn's own restore stays: it finds the files in place, and retries and reports a restore that failed here.
   * `person` guesses whose turn it is; a wrong guess only leaves the work to startTurn's restore.
   */
  afterRestore(id: number, person: (ticket: Ticket, project: Project) => number | null, step: () => unknown, keepalive = false): unknown {
    const store = this.host.store();
    let ahead: Promise<number> | null = null;
    try {
      const ticket = this.host.noTurns() ? undefined : store.getTicket(id);
      const project = ticket && store.getProject(ticket.project_id);
      // Nothing stored, nothing to restore: no need to ask whose Claude it runs on.
      if (ticket && project && ticket.status !== 'closed' && store.hasClaudeState(project.id, ticket.id)) {
        const place = this.host.placeFor(person(ticket, project), warmKey(ticket));
        if (!('refused' in place)) ahead = this.restore(store, ticket, project, place.host ? (place.configDir ?? claudeConfigDir(process.env)) : place.configDir);
      }
    } catch (err) {
      // The turn's start meets the same trouble itself, and says so.
      console.error(`Ticket ${id}: could not check its session files before the turn: ${thrown(err).message}`);
    }
    if (!ahead) return step();
    const restored = ahead.then(
      (n) => n && console.log(`Ticket ${id}: restored the Claude session from the database off the event loop (${n} file${n === 1 ? '' : 's'}).`),
      (err) => console.error(`Ticket ${id}: restoring the session off the event loop failed, so the turn's start tries again: ${err.message}`),
    );
    // Dismissed meanwhile, which a running turn would have refused: no turn; the dismissal's cleanup notes the queue.
    return this.during(id, restored, () => (store.getTicket(id)?.status === 'closed' ? undefined : step()), keepalive);
  }
}
