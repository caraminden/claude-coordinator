// What each lent PC has booked now, for the Workers tile (#2491): the books' open rows by machine, so a PC full of CI
// never reads as empty. Builds and GPU jobs keep their lines in heavy-now.ts; here they only count in the threads.
import type { SchedJob } from './books.ts';
import { placeOf, type WatchPlace } from './sched-watch.ts';
import { SCHED } from './scheduler.ts';

export interface BookedHolder {
  /** '' for a scheme the viewer can't see. */
  scheme: string;
  what: string;
  threads: number;
  /** Booked, not yet running. */
  starting: boolean;
}

export interface BookedMachine {
  id: number;
  name: string;
  /** Its threads; null: no report yet. */
  threads: number | null;
  /** Threads the books hold there, every kind. */
  booked: number;
  /** The whole PC's measured use, when the scheduler has it. */
  measured: number | null;
  turns: number;
  /** Its CI jobs and screen sessions. */
  jobs: BookedHolder[];
}

export interface BookedWait {
  scheme: string;
  /** Who asked: a minion's #N, in the books' words. */
  who: string;
  /** The scheduler's own reason (wait_why). */
  why: string;
  since: number;
}

export interface BookedNow {
  machines: BookedMachine[];
  /** Turns the scheduler holds back, with its reason; a waiting row names no machine, so they list together. */
  waiting: BookedWait[];
}

export interface BookedNowInput {
  /** The books' rows not ended. */
  rows: readonly SchedJob[];
  places: readonly WatchPlace[];
  /** Jobs holding a fresh booking now, `kind\0key` (SchedGate.leased): a row's booked_at stays after its lease is released. */
  leased: ReadonlySet<string>;
  scheme: (projectId: number) => string;
  canSee: (projectId: number) => boolean;
}

export function bookedNow(i: BookedNowInput): BookedNow {
  const seen = (r: SchedJob) => r.project_id === null || i.canSee(r.project_id);
  const name = (r: SchedJob) => (r.project_id !== null && i.canSee(r.project_id) ? i.scheme(r.project_id) : '');
  const machines = i.places
    .filter((p) => /^m\d+$/.test(p.id))
    .map((p): BookedMachine => {
      // Booked counts what its board counts: started jobs and fresh leases; a Taskmaster's turn takes no worker.
      const held = i.rows.filter((r) => !r.exempt && (r.started_at !== null || i.leased.has(`${r.kind}\0${r.key}`)) && placeOf(r) === p.id);
      const size = (r: SchedJob) => r.size ?? SCHED.sizes[r.kind];
      return {
        id: Number(p.id.slice(1)),
        name: p.name,
        threads: p.threads,
        booked: held.reduce((n, r) => n + size(r), 0),
        measured: p.measured ?? null,
        turns: held.filter((r) => r.kind === 'turn').length,
        jobs: held
          .filter((r) => r.kind === 'ci' || r.kind === 'screen')
          .map((r) => ({ scheme: name(r), what: r.project_id !== null && !i.canSee(r.project_id) ? (r.kind === 'screen' ? 'A screen session' : 'A CI job') : (r.label ?? (r.kind === 'screen' ? 'A screen session' : 'A CI job')), threads: size(r), starting: r.started_at === null })),
      };
    });
  const waiting = i.rows
    .flatMap((r) => (r.kind === 'turn' && !r.exempt && r.started_at === null && r.wait_why && !i.leased.has(`turn\0${r.key}`) ? [seen(r) ? { scheme: name(r), who: r.asker ?? '', why: r.wait_why, since: r.asked_at } : { scheme: '', who: 'Another scheme', why: 'a minion waits for room', since: r.asked_at }] : []))
    .sort((a, b) => a.since - b.since);
  return { machines, waiting };
}
