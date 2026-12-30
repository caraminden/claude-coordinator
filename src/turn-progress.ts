// A minion's task list as its readout shows it: built once from the saved plan and the events since, the steps it
// finished (step_times) and the readout's ratio of what steps took to their guesses.
// Moved out of runner.ts (#2045): it takes what it needs from the Runner as `TurnProgressDeps`.
import { planKey, type FinishedStep, type Store, type Ticket } from './db.ts';
import { applyEvent, createProgress, progressLine, stepInfo } from '../public/progress.js';
import { packPlan, unpackPlan, type SavedPlan } from './history.ts';
import { STEP_RATIO } from './db-rows.ts';
import { readOff } from './off-thread-reads.ts';
import { track } from './settled.ts';
import { turnKey } from './turn-keys.ts';
import type { TurnState } from './runner.ts';

/** What the task lists need from the Runner. */
export interface TurnProgressDeps {
  store: Store;
  emit(ticketId: number, kind: string, data: unknown): { created_at: number };
  broadcastTicket(ticketId: number): void;
}

/**
 * The plan call the server makes for a minion whose ship went through (#2278): the first `ship` step still open and every
 * step before it are done. Later steps stay: with several ship steps (stay_open), a ship covers up to the first one.
 * null when the plan has no open ship step (no plan, or already ticked), so a plan saved without kinds is left as it is.
 */
export function shipTickInput(p: ReturnType<typeof createProgress>): { steps: { n: number; status: 'done' }[] } | null {
  const open = (t: { status: string }) => t.status !== 'completed' && t.status !== 'deleted';
  const at = p.tasks.findIndex((t: { kind?: string; status: string }) => t.kind === 'ship' && open(t));
  if (at < 0) return null;
  const steps = p.tasks
    .slice(0, at + 1)
    .filter(open)
    .map((t: { n?: number; id: string }) => ({ n: t.n ?? Number(t.id), status: 'done' as const }))
    .filter((s: { n: number }) => Number.isInteger(s.n) && s.n >= 1);
  return steps.length ? { steps } : null;
}

export type RebuiltPlans = { id: number; saved: SavedPlan }[];

/**
 * The open minions' task lists saved by other task-list rules, replayed by these on a worker thread. A deploy that changes
 * public/progress.js outdates every saved list at once, and rebuilt as each was first shown, the Taskmaster's 53,000 events
 * held the server 2.4 s (#2806). One never saved is left to progressFor: it's a new minion's few events.
 */
export async function rebuildPlans(store: Store): Promise<RebuiltPlans> {
  const ids = store
    .listProjects()
    .flatMap((p) => store.listTickets(p.id, true))
    .map((t) => t.id)
    .filter((id) => {
      const saved = store.getSetting<SavedPlan>(planKey(id));
      return saved !== null && !unpackPlan(saved);
    });
  if (!ids.length) return [];
  const start = performance.now();
  // Four at once: on a cold disk one took 7 s, and a cold restart waits for it.
  const plans = (await Promise.all([0, 1, 2, 3].map((n) => readOff(store.db, 'plans', { ids: ids.filter((_, i) => i % 4 === n) })))).flat();
  console.log(`Task lists rebuilt by new rules: ${ids.length} minions in ${Math.round(performance.now() - start)} ms, off the server's thread.`);
  return plans;
}

export class TurnProgress {
  /** Each minion's task list, built the first time it is needed (progressFor); the Runner forgets one with its minion. */
  readonly progress = new Map<number, ReturnType<typeof createProgress>>();
  private stepRatios = new Map<number, { at: number; ratio: number }>();
  private d: TurnProgressDeps;
  constructor(d: TurnProgressDeps) {
    this.d = d;
  }

  /**
   * A minion's progress as a contraption may see it (#421): the readout's line ("Showing the rune cost… · 1 of 6 done") and step,
   * built from its task list and tool calls. Never last_activity, which can be the first line of its reply.
   */
  progressOf(ticket: Ticket) {
    const p = this.progressFor(ticket.id);
    const { total, done, current, step } = stepInfo(p, ticket.status === 'running');
    return {
      line: progressLine(p, ticket.status === 'running') || null,
      step: total ? { n: step, of: total, done, label: current ? current.activeForm || current.subject : null } : null,
    };
  }

  /**
   * Task-list state for a ticket, built the first time it is needed: from the state saved when its last
   * turn ended plus the events since, or from all its events when nothing usable is saved (#530: a
   * Taskmaster's 6,000 events took 0.6 s to read cold, on the first scheme open after every restart).
   */
  progressFor(ticketId: number, ticket?: Ticket, rebuilt?: SavedPlan) {
    let p = this.progress.get(ticketId);
    if (!p) {
      const saved = unpackPlan(this.d.store.getSetting(planKey(ticketId)));
      const usable = saved != null;
      const from = saved ?? unpackPlan(rebuilt ?? null);
      p = from?.p ?? createProgress();
      const rows = this.d.store.planEvents(ticketId, undefined, from?.upTo ?? 0);
      for (const row of rows) applyEvent(p, row.kind, JSON.parse(row.data), row.created_at);
      // Steps finishing from here on are recorded (#571); those before were, live or by backfillStepTimes.
      p.finished = [];
      this.progress.set(ticketId, p);
      // The full replay is paid once: an idle minion would otherwise pay it after every restart.
      if (!usable) {
        this.savePlan(ticketId, p, rows.at(-1)?.id ?? from?.upTo ?? 0);
        // Rebuilt by new task-list rules, so the row's stored line, kept until its next event, says what they say
        // (#2201), and so does the caller's copy of the row, which view() shows with the rebuilt track.
        const t = ticket ?? this.d.store.getTicket(ticketId);
        const line = t && p.tasks.length ? progressLine(p, t.status === 'running') : '';
        if (t && line && line !== t.last_activity) {
          this.d.store.setLastActivity(ticketId, line);
          t.last_activity = line;
        }
      }
    }
    return p;
  }

  /**
   * Take rebuildPlans' lists: each is finished with the events since and saved. One built meanwhile stays as it is, and one whose
   * saved list is gone (its events rewritten, or the minion deleted) is left out.
   */
  adopt(plans: RebuiltPlans) {
    for (const { id, saved } of plans) if (this.d.store.getSetting(planKey(id)) !== null) this.progressFor(id, undefined, saved);
  }

  /** An Approve / Deny card asked or answered stops or restarts the step's clock (#2817). A list not built yet reads it from the store. */
  card(ticketId: number, row: { kind: string; data: string; created_at: number }) {
    if (row.kind !== 'approval' && row.kind !== 'approval_result') return;
    const p = this.progress.get(ticketId);
    if (p) applyEvent(p, row.kind, JSON.parse(row.data), row.created_at);
  }

  /**
   * A ship of the minion's went through (#2278): its open `ship` step and the steps before it are ticked, as a plan call the
   * server makes for it (an event, so a replay finds the same). A refused or queued hand-off never gets here.
   */
  tickShipped(ticketId: number) {
    const p = this.progressFor(ticketId);
    const input = shipTickInput(p);
    if (!input) return;
    const data = { type: 'assistant', message: { content: [{ type: 'tool_use', id: `server-ship-${Date.now()}`, name: 'mcp__thread__plan', input }] } };
    applyEvent(p, 'claude', data, this.d.emit(ticketId, 'claude', data).created_at);
    this.recordSteps(ticketId, p);
    const t = this.d.store.getTicket(ticketId);
    const line = t ? progressLine(p, t.status === 'running') : '';
    if (line) this.d.store.setLastActivity(ticketId, line);
    this.d.broadcastTicket(ticketId);
  }

  /** Save a ticket's task-list state, which holds every event up to `upTo`. */
  savePlan(ticketId: number, p: ReturnType<typeof createProgress>, upTo: number) {
    this.d.store.setSetting(planKey(ticketId), packPlan(p, upTo));
  }

  /** Write the steps a ticket's plan finished since the last call to step_times (#571). */
  recordSteps(ticketId: number, p: ReturnType<typeof createProgress>) {
    if (!p.finished?.length) return;
    const t = this.d.store.getTicket(ticketId);
    try {
      // The effort it ran at: a low-effort turn's steps (#951) are low, whatever the minion's own.
      const light = this.d.store.getSetting<TurnState>(turnKey(ticketId))?.light;
      this.d.store.addStepTimes(ticketId, p.finished, light ? 'low' : (t?.last_effort ?? t?.effort ?? null));
      p.finished.length = 0;
    } catch (err) {
      // Kept for the next event's try: the backfill has run, so nothing else would record them.
      console.error(`Ticket ${ticketId}: could not record its finished steps, will retry:`, err);
    }
  }

  /**
   * The readout's ratio of what steps took to their guesses (#571), per scheme, read at most once a minute:
   * every minion's view carries it. Read on a worker (#3156): the answer is the last one read, 1 before the first.
   */
  stepRatio(projectId: number): number {
    const hit = this.stepRatios.get(projectId);
    if (hit && Date.now() - hit.at < 60_000) return hit.ratio;
    const last = hit?.ratio ?? 1;
    this.stepRatios.set(projectId, { at: Date.now(), ratio: last });
    // Tracked, as nobody waits for it: a test's teardown deleted the folder under it (ENOTEMPTY, #3159).
    void track('step ratio reads', readOff(this.d.store.db, 'stepRatio', { projectId, limits: STEP_RATIO }))
      .then((ratio) => this.stepRatios.set(projectId, { at: Date.now(), ratio }))
      .catch((err) => console.error(`The steps' ratio of scheme ${projectId} wasn't read:`, err));
    return last;
  }

  /**
   * Fill step_times once from every minion's stored events (#571), so the ratio has data from its first day.
   * One minion per tick, off the boot's hot path; a restart part way starts over, and rows already there stay.
   */
  async backfillStepTimes() {
    if (this.d.store.getSetting('step_times_backfilled')) return;
    for (const project of this.d.store.listProjects()) {
      // every minion: a one-off backfill of closed ones too, once (step_times_backfilled), yielding after each.
      for (const t of this.d.store.listTickets(project.id)) {
        const p = { ...createProgress(), finished: [] as FinishedStep[] };
        // shortcut: effort is the minion's now, not when each step ran; nothing reads it yet, and live rows are right.
        for (const row of this.d.store.planEvents(t.id)) applyEvent(p, row.kind, JSON.parse(row.data), row.created_at);
        this.d.store.addStepTimes(t.id, p.finished, t.last_effort ?? t.effort ?? null);
        await new Promise((r) => setImmediate(r));
      }
    }
    this.d.store.setSetting('step_times_backfilled', true);
  }
}
