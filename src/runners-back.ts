import { createHash } from 'node:crypto';
import { runnerLabel } from './ci-runner.ts';
import type { Store } from './db.ts';
import type { Outbox } from './outbox.ts';

// wake_when_runners_back (#541), moved out of ci-health.ts: its waiters and the `runners_back` outbox kind.
// A landing whose CI gate got no verdict (the kit's land.sh exits 75: no runner took the run, nearly always the
// machines it runs on off) seals its minion. Its CI ran on a scratch branch the PR watcher never sees, so this poll wakes it:
// once a machine of the runner pool can take its scheme's jobs again (src/runner-pool.ts able).

/** A minion sealed until its scheme's runners are back; in the settings table, so it outlives a restart. */
export interface RunnerWaiter {
  ticket: number;
  reason: string;
}
export const RUNNER_WAITERS = 'wake-runners-back';

export function runnerWaiters(store: Store): RunnerWaiter[] {
  return store.getSetting<RunnerWaiter[]>(RUNNER_WAITERS) ?? [];
}

/** Wait for `ticket`'s scheme's runners; a second call replaces the first. With the outbox (the server's) the wait is a row (ADR 0021, step 4). */
/** `starvedAt`: the seal was on starved runners (#2350), which wait for a job to finish on them. */
export function addRunnerWaiter(store: Store, ticket: number, reason: string, outbox?: Outbox, starvedAt?: number): void {
  if (outbox) {
    const project_id = store.getTicket(ticket)?.project_id ?? 0;
    outbox.add({ project_id, kind: 'runners_back', to_kind: 'minion', to_id: ticket, when_kind: 'runners', when_arg: runnerLabel(store.getProject(project_id)?.name ?? ''), payload: { reason, ...(starvedAt ? { starved_at: starvedAt } : {}) }, set_by: `minion:${ticket}`, dedupe_key: String(ticket) });
    return;
  }
  store.setSetting(RUNNER_WAITERS, [...runnerWaiters(store).filter((w) => w.ticket !== ticket), { ticket, reason }]);
}

/** The `runners_back` kind (ADR 0021, step 4): registered with the outbox before it boots, so a row a killed server left sending is sent again. */
export function registerRunnersBack(store: Store, outbox: Outbox): void {
  outbox.register({
    kind: 'runners_back',
    // The dual read: move the old key's waits into the table, in one transaction that empties the key: none dropped.
    migrate: () => {
      const old = store.getSetting<RunnerWaiter[]>(RUNNER_WAITERS);
      if (!old?.length) return;
      store.importDeliveries(
        RUNNER_WAITERS,
        old.map((w) => {
          const t = store.getTicket(w.ticket);
          return {
            project_id: t?.project_id ?? 0,
            kind: 'runners_back',
            to_kind: 'minion' as const,
            to_id: w.ticket,
            when_kind: 'runners',
            when_arg: runnerLabel(store.getProject(t?.project_id ?? 0)?.name ?? ''),
            payload: { reason: w.reason },
            set_by: `minion:${w.ticket}`,
            dedupe_key: String(w.ticket),
            origin: `${RUNNER_WAITERS}:${createHash('sha256').update(JSON.stringify(w)).digest('hex').slice(0, 16)}`,
          };
        }),
        outbox.clock(),
      );
    },
    describe: (r) => `wake_when_runners_back: ${r.payload.reason}`,
    // A wait the poll already met (its send is being retried) keeps the text it saved.
    merge: (row, incoming) => (row.met_at != null ? row.payload : incoming.payload),
    // The poll saved the text when it met the row (an unreadable list: ask a person); a row without one was never met.
    deliver: (rows, ctx) => rows.map((r) => ctx.send(r, r.payload.text ?? r.payload.reason)),
  });
}
