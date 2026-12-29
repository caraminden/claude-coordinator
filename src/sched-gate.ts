// The scheduler placing (Plot 13 S3, specs/one-job-scheduler.md section 14): on every machine (its per-machine switch
// went once its first week's over-starts were explained, Cara, 2026-12-08, "Delete once 84 explained"), the runner pool,
// the builds lane, GPU jobs and a minion's screen ask here before they start a job, and start it only once it is booked.
//   - Each placer keeps choosing its own job and machine, and its own rules (one-job runners, job hours and the owner's
//     go, one job per screen). What the gate decides is the room: place() (src/scheduler.ts) judges it
//     with every kind's jobs there booked, from the books' open rows and this gate's fresh leases, so a CI job, a build,
//     a GPU job and a screen session draw on one count, and a CI desktop job and a minion's Windows tools never share a
//     screen.
//   - Booked: a lease the job holds until the books say it started there (then its row is the booking) or ended, or
//     SCHED.leaseMs passes; the row's booked_at says when, so the books show none started there without one.
//   - Room only: a place's own holds (owner busy, lending hours, low disk) are each placer's to apply, as before, so a GPU
//     job's "Run now" isn't held to CI's lending hours.
//   - Waiting: the books' wait_why says why, in place()'s words.
// shortcut: each placer asks only for its own jobs, so the order across kinds is first come as room opens; one line
// across kinds waits for every caller asking through one call (S4, S7).
import type { BookRow, SchedJob, SchedKind } from './books.ts';
import { type FitJob, type FitPlace, type FitRunning, runningAs } from './job-profile.ts';
import { type GuestVm, guestsOf } from './pool-fit.ts';
import { type Answer, type Ask, type FreeOn, freeOn, type Place, place, SCHED } from './scheduler.ts';
import { placeOf, type WatchPlace } from './sched-watch.ts';

/** One placer's start on a machine, asked of the gate. */
export interface GateAsk {
  kind: SchedKind;
  /** The books' key for it (a CI job's `<repo>#<job>`, a machine job's id, a screen session's id). */
  key: string;
  /** null: perigee (Plot 13 S5, src/heavy-book.ts). */
  machine: number | null;
  scheme: number | null;
  person?: number | null;
  /** Threads, as its placer sized it. */
  size: number;
  since: number;
  /** A CI job whose run has a started or finished job: when the run began (#2579). */
  runBegan?: number;
  ship?: boolean;
  first?: boolean;
  needs?: Ask['needs'];
  /** Memory it needs there, in GB. */
  mem?: number;
  seq?: number;
  /** A CI job's kind as the profile model counts it, for a PC it places on (#2543). */
  job?: FitJob;
}

/** The profile model's facts from the runner pool (#2543): a PC it places on as fits() asks of it, and a CI job there (by its books' key) as it counts. */
export interface GateModel {
  place(machine: number): { place: FitPlace; risk?: number; guests?: { ci: number; vms: readonly GuestVm[] } } | undefined;
  job(key: string): FitJob | undefined;
}

export interface GateDeps {
  /** Every place as it is now (server.ts schedPlaces). */
  places(): WatchPlace[];
  /** The books' rows not ended. */
  open(): SchedJob[];
  /** Whether a CI job's row draws on its machine's screen (a desktop or perf job, from its labels). */
  screen?(row: SchedJob): boolean;
  book(rows: BookRow[]): void;
  /** Jobs a place holds that the books don't have (perigee: citadel-heavy's file-locked slots, Plot 13 S5). */
  extra?(place: string): Place['jobs'];
  now(): number;
}

interface Lease {
  kind: SchedKind;
  key: string;
  place: string;
  size: number;
  scheme: number | null;
  person: number | null;
  screen: boolean;
  at: number;
}

const id = (kind: SchedKind, key: string) => `${kind}\0${key}`;
const whereOf = (a: GateAsk) => (a.machine === null ? 'perigee' : `m${a.machine}`);

export class SchedGate {
  private d: GateDeps;
  private leases = new Map<string, Lease>();
  /** The wait_why last written per job, so a look that says the same writes nothing. */
  private said = new Map<string, string>();
  /**
   * Owners' turns waiting for room on their own PC (place()'s `holds`), each PC with when the turn last asked for it: no
   * new CI job starts there meanwhile (#2492). A claim ends once the turn is booked anywhere, starts (perigee too) or
   * ends, waits there for something else, or stops asking for SCHED.ownerHoldMs: so a held CI job waits only while an
   * owner's turn is waiting for that PC, never for perigee.
   */
  private owners = new Map<string, Map<string, number>>();

  constructor(deps: GateDeps) {
    this.d = deps;
  }

  /**
   * Book each ask on its machine, or say why it waits: a map from its key to null (booked: start it) or the reason.
   * Asks are judged together, in the scheduler's order, so two in one call never book the same room.
   */
  ask(asks: readonly GateAsk[], model?: GateModel | false): Map<string, string | null> {
    const out = new Map<string, string | null>();
    if (!asks.length) return out;
    const now = this.d.now();
    const rows = this.d.open();
    const byId = new Map(rows.map((r) => [id(r.kind, r.key), r]));
    this.sweepLeases(now, byId);
    for (const [k] of this.said) if (!byId.has(k)) this.said.delete(k);
    this.sweepOwners(now, byId);
    const places = this.board(now, rows, new Set(asks.map((a) => id(a.kind, a.key))), model || undefined);
    const ofAsk = (a: GateAsk): Ask => ({
      kind: a.kind,
      key: a.key,
      scheme: a.scheme,
      asker: { person: a.person ?? null, ship: !!a.ship, first: !!a.first },
      needs: a.needs ?? {},
      size: a.size,
      ...(a.mem === undefined ? {} : { mem: a.mem }),
      where: whereOf(a),
      since: a.since,
      ...(a.runBegan === undefined ? {} : { runBegan: a.runBegan }),
      ...(a.seq === undefined ? {} : { seq: a.seq }),
      ...(a.job ? { job: a.job } : {}),
    });
    const books: BookRow[] = [];
    for (const ans of place({ asks: asks.map(ofAsk), places, now })) {
      const a = asks.find((x) => x.kind === ans.ask.kind && x.key === ans.ask.key)!;
      const k = id(a.kind, a.key);
      if (a.kind === 'turn') {
        const claims = this.owners.get(k) ?? new Map<string, number>();
        if (ans.state === 'placed') claims.clear();
        else if (ans.holds) claims.set(ans.holds, now);
        else claims.delete(whereOf(a));
        if (claims.size) this.owners.set(k, claims);
        else this.owners.delete(k);
      }
      if (ans.state === 'placed' && ans.place === whereOf(a)) {
        this.leases.set(k, { kind: a.kind, key: a.key, place: ans.place, size: ans.size, scheme: a.scheme, person: a.person ?? null, screen: !!a.needs?.screen, at: now });
        this.said.delete(k);
        books.push({ kind: a.kind, key: a.key, place: a.machine === null ? 'perigee' : 'machine', machine_id: a.machine, size: ans.size, booked_at: now, ...(byId.has(k) ? {} : { project_id: a.scheme, asked_at: a.since }) });
        out.set(a.key, null);
        continue;
      }
      const why = ans.why ?? 'no room for it there yet';
      out.set(a.key, why);
      if (this.said.get(k) !== why) {
        this.said.set(k, why);
        // Only a job the books already have gets its reason: a screen session asked for is booked once it opens.
        if (byId.has(k)) books.push({ kind: a.kind, key: a.key, wait_why: why });
      }
    }
    if (books.length) this.d.book(books);
    return out;
  }

  /** Drops the leases that are done: the books have it running there (its row books it now), or ended (no open row: the gate books one as it leases), or it never started in time. */
  private sweepLeases(now: number, byId: ReadonlyMap<string, SchedJob>) {
    for (const [k, l] of this.leases) {
      const r = byId.get(k);
      if (now - l.at >= SCHED.leaseMs || !r || (r.started_at !== null && placeOf(r) === l.place)) this.leases.delete(k);
    }
  }

  /** Drops the owners' claims whose turn started or ended, or that weren't asked again in SCHED.ownerHoldMs. */
  private sweepOwners(now: number, byId: ReadonlyMap<string, SchedJob>) {
    for (const [k, claims] of this.owners) {
      const r = byId.get(k);
      for (const [at, when] of claims) if (!r || r.started_at !== null || now - when >= SCHED.ownerHoldMs) claims.delete(at);
      if (!claims.size) this.owners.delete(k);
    }
  }

  /** Every place with the jobs booked there now: the books' started rows and the fresh leases (but the asks' own). */
  private board(now: number, rows: readonly SchedJob[], asking: ReadonlySet<string>, model?: GateModel): Place[] {
    const jobs = new Map<string, Place['jobs'][number][]>();
    const add = (at: string, j: Place['jobs'][number]) => (jobs.get(at) ?? jobs.set(at, []).get(at)!).push(j);
    for (const r of rows) {
      const at = r.started_at === null || r.exempt ? null : placeOf(r);
      if (at) add(at, { kind: r.kind, size: r.size ?? SCHED.sizes[r.kind], scheme: r.project_id, person: r.person_id, seen: now - r.started_at! >= SCHED.unseenMs, screen: r.kind === 'ci' && !!this.d.screen?.(r) });
    }
    for (const l of this.leases.values()) if (!asking.has(id(l.kind, l.key))) add(l.place, { kind: l.kind, size: l.size, scheme: l.scheme, person: l.person, seen: false, starting: true, screen: l.screen });
    const owned = new Set([...this.owners.values()].flatMap((c) => [...c.keys()]));
    // A PC the profile model places on: the CI jobs the books have there, each with its start, for fits() (spec section 8).
    // One the pool no longer knows is left to the PC's measure, where its use already is.
    const fitOf = (at: string): Pick<Place, 'fit'> => {
      const f = model && /^m\d+$/.test(at) ? model.place(Number(at.slice(1))) : undefined;
      if (!f) return {};
      const there = new Set<string>();
      const on = (where: string): FitRunning[] => {
        const running: FitRunning[] = [];
        for (const r of rows) {
          if (r.kind !== 'ci' || r.started_at === null || r.exempt || placeOf(r) !== where) continue;
          there.add(r.key);
          const j = model!.job(r.key);
          if (j) running.push(runningAs(j, r.started_at, now));
        }
        // A booked job not started yet has its whole run ahead of it.
        for (const l of this.leases.values()) {
          const j = l.kind === 'ci' && l.place === where && !asking.has(id(l.kind, l.key)) && !there.has(l.key) ? model!.job(l.key) : undefined;
          if (j) running.push({ ...j, startedAt: now });
        }
        return running;
      };
      // Its test VMs' CI jobs count ahead on it too, by the books' rows: the VMs' part of CI's use is worked out again
      // from these jobs, so a job only the pool or only the books have is never both left out and taken off (guestsOf).
      const guests = guestsOf(f.guests?.vms ?? [], (vm) => on(`m${vm}`));
      const { guests: _, ...fit } = f;
      return { fit: { ...fit, place: { ...f.place, ci: f.place.ci - (f.guests?.ci ?? 0) + guests.ci }, running: [...on(at), ...guests.running] } };
    };
    return this.d.places().map((p) => ({ ...p, off: null, ...(owned.has(p.id) ? { ownerTurn: true } : {}), ...fitOf(p.id), jobs: [...(jobs.get(p.id) ?? []), ...(this.d.extra?.(p.id) ?? [])] }));
  }

  /**
   * What place() says of one ask now, booking nothing (Plot 13 S6: a citadel-cloud step's room, for its reason when it
   * waits). Its own row, if the books have one, isn't counted as running.
   */
  look(ask: Ask): Answer {
    const now = this.d.now();
    const rows = this.d.open();
    this.sweepOwners(now, new Map(rows.map((r) => [id(r.kind, r.key), r])));
    return place({ asks: [ask], places: this.board(now, rows, new Set([id(ask.kind, ask.key)])), now })[0]!;
  }

  /**
   * A machine's room for one more job of a kind now, every job booked there counted; null: no such place, or it hasn't said
   * its threads. Books nothing. `ticket`: the minion whose Windows run asks. The run and the screen it holds there to ask
   * are one use of the PC, so that screen isn't counted against it (#3062).
   */
  free(machine: number, kind: SchedKind, ticket: number | null = null): FreeOn | null {
    const now = this.d.now();
    const rows = this.d.open();
    this.sweepLeases(now, new Map(rows.map((r) => [id(r.kind, r.key), r])));
    const others = ticket === null ? rows : rows.filter((r) => !(r.kind === 'screen' && r.machine_id === machine && r.ticket_id === ticket));
    return freeOn(this.board(now, others, new Set()), `m${machine}`, kind);
  }

  /**
   * A machine job's start (src/machine-jobs.ts room(): its key `build:<id>` or `gpu:<id>`): booked, or false to wait. Its
   * books key is the job's id, for either kind.
   */
  machineJob(machine: number, job: { key: string; size: number; first?: boolean }, mj: { id: number; project_id: number; created_at: number } | undefined): boolean {
    if (!mj) return false;
    const build = job.key.startsWith('build:');
    const key = String(mj.id);
    // A build over the machine's builds cap starts there only alone: it books the cap, or the scheduler refuses it forever.
    const most = build ? this.d.places().find((p) => p.id === `m${machine}`)?.takes.build?.threads : undefined;
    const size = most ? Math.min(job.size, most) : job.size;
    return this.ask([{ kind: build ? 'build' : 'gpu', key, machine, scheme: mj.project_id, size, since: mj.created_at, first: !!job.first, needs: build ? {} : { gpu: true }, seq: mj.id }]).get(key) === null;
  }

  /**
   * A runner booked for one job took another of its repo (runner-pool.ts settle()): its booking moves to the job it took,
   * whose row then shows when it was booked. The pool asks once a runner: `from` may be booked again after, for another. `size`: the job it took's own,
   * as the pool books it (#2536: a 17-thread build's booking moved onto Peek's 4-thread release held 13 idle threads for
   * its whole run); left out, the booking's.
   */
  moved(kind: SchedKind, from: string, to: string, size?: number) {
    const l = this.leases.get(id(kind, from));
    if (!l || from === to) return;
    this.leases.delete(id(kind, from));
    const moved = { ...l, key: to, size: size ?? l.size };
    this.leases.set(id(kind, to), moved);
    this.d.book([{ kind, key: to, place: 'machine', machine_id: Number(l.place.slice(1)), size: moved.size, booked_at: l.at, project_id: l.scheme }]);
  }

  /** The machines whose screen a minion's Windows tools hold now (a screen job booked or running there), for the runner pool's placer. */
  screensHeld(): Set<number> {
    const held = new Set(this.d.open().flatMap((r) => (r.kind === 'screen' && r.started_at !== null && r.machine_id !== null ? [r.machine_id] : [])));
    for (const l of this.leases.values()) if (l.kind === 'screen') held.add(Number(l.place.slice(1)));
    return held;
  }

  /** The jobs holding a fresh booking now, by kind and key (`kind\0key`), for the Workers tile (#2491): a row's booked_at stays after a lease is released. */
  leased(): Set<string> {
    return new Set([...this.leases.values()].filter((l) => this.d.now() - l.at < SCHED.leaseMs).map((l) => id(l.kind, l.key)));
  }

  /** A booking still wanted though its job hasn't started: an idle standby runner's (#2639). Its lease runs from now. */
  held(kind: SchedKind, key: string) {
    const l = this.leases.get(id(kind, key));
    if (l) l.at = this.d.now();
  }

  /** A booked job that didn't start after all (its runner or agent refused): its lease frees at once. */
  release(kind: SchedKind, key: string) {
    this.leases.delete(id(kind, key));
  }
}
