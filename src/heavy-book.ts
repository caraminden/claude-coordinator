// Perigee joins the scheduler (Plot 13 S5, specs/one-job-scheduler.md section 9): perigee's room measured live with the
// server's own share set aside first, and tools/citadel-heavy's builds and suites booked there through the scheduler's
// gate (src/sched-gate.ts) instead of taking a flock slot, behind the `sched-perigee` switch, off by default (Cara,
// 2026-11-29, "Piece by piece, switched off").
//   - Room: the host's busy threads from /proc/stat between two readings, less the server's own (process.cpuUsage); the
//     server's share is the 90th percentile of its own recent readings, at least PERIGEE.serverFloor threads, set aside
//     first. Builds there take at most PERIGEE.buildThreads, the CPUs citadel-heavy pins a plain job to, so a second
//     suite never shares the first one's cores.
//   - A job asks as it waits: its books row is written at once (asked, then why it waits, then started), not only once
//     its history line is read when it ends (Cara, 2026-11-29, on #2431's card: "Leave it to S5 and S6").
//   - The server down or restarting: citadel-heavy falls back to its file locks, and their held slots count here as
//     builds on perigee (GateDeps.extra). A running job's renewals reach a restarted server, which takes it back from
//     its open row. One that stops renewing for SCHED.leaseMs is ended in the books, and its history line fills in how.
//   - Priority jobs (a deploy's build) and callers without a minion's token (the CI fallback runner, a ship script's
//     check, an app's build) keep the file locks as before.
import { randomBytes } from 'node:crypto';
import type { BookRow, SchedJob } from './books.ts';
import { readHost } from './cpu-ledger.ts';
import { hostText, MEMINFO } from './host-signals.ts';
import type { GateAsk } from './sched-gate.ts';
import { SCHED } from './scheduler.ts';

/** The switch's setting: true books citadel-heavy's jobs on the server. */
export const PERIGEE_SWITCH = 'sched-perigee';
/** The file in citadel-heavy's folder that says the switch is on, rewritten every PERIGEE.markMs while it is. */
export const SWITCH_FILE = 'sched-perigee';

/** S5's numbers, starting values, changed only here. */
export const PERIGEE = {
  /** The most threads builds take on perigee: citadel-heavy's CITADEL_HEAVY_CPUS, the CPUs a plain job is pinned to (#1928). */
  buildThreads: 4,
  /** The least set aside for the server, whatever it measured. */
  serverFloor: 2,
  /** Readings of the server's own CPU kept for its share (at sampleMs: ten minutes). */
  ring: 40,
  sampleMs: 15_000,
  /** A waiting job that hasn't asked again for this long has left the line (citadel-heavy asks every few seconds). */
  goneMs: 60_000,
  /** The switch file is rewritten this often; citadel-heavy trusts one at most twice this old. */
  markMs: 60_000,
  /** What a suite needs free, in GB: citadel-heavy's CITADEL_HEAVY_MEM_NEED (2000 MB). */
  memGb: 2,
  /** Booked jobs hold slot files from this index, past the ones citadel-heavy's file line uses (it caps slots at 64). */
  slotBase: 64,
} as const;

/** One reading: the host's busy ms (all CPUs) and the server's own CPU ms, at `at`. */
export interface CpuRead {
  at: number;
  host: number;
  server: number;
}

/** The 90th percentile of the server's readings, at least the floor, in whole threads. */
export function serverShare(threads: readonly number[]): number {
  if (!threads.length) return PERIGEE.serverFloor;
  const s = [...threads].sort((a, b) => a - b);
  return Math.max(PERIGEE.serverFloor, Math.ceil(s[Math.min(s.length - 1, Math.floor(0.9 * s.length))]!));
}

/** The most threads builds take on perigee, and so a booked job's size: PERIGEE.buildThreads, or less on a box whose room past the server's share is smaller (a job there still fits, as it did in the file line). */
export function perigeeBuildThreads(threads: number, reserve: number): number {
  return Math.max(1, Math.min(PERIGEE.buildThreads, Math.floor(threads * SCHED.share) - reserve));
}

/** Perigee's measured room: busy threads (the server's own taken out, since its share is set aside), and the share. */
export class PerigeeMeter {
  private last: CpuRead | null = null;
  private server: number[] = [];
  private used: number | null = null;
  private mem: number | null = null;
  private read: () => Promise<CpuRead | null>;
  private readMem: () => Promise<number | null>;

  constructor(read: () => Promise<CpuRead | null> = readCpu, readMem: () => Promise<number | null> = memFreeGb) {
    this.read = read;
    this.readMem = readMem;
  }

  async tick() {
    this.mem = await this.readMem();
    const r = await this.read();
    if (!r) return;
    const was = this.last;
    this.last = r;
    if (!was || r.at <= was.at) return;
    const ms = r.at - was.at;
    const server = Math.max(0, (r.server - was.server) / ms);
    this.used = Math.max(0, (r.host - was.host) / ms - server);
    this.server.push(server);
    if (this.server.length > PERIGEE.ring) this.server.shift();
  }

  /** Threads in use but the server's (null before two readings), the threads set aside for the server, and free memory in GB. */
  room(): { measured: number | null; reserve: number; memFree: number | null } {
    return { measured: this.used === null ? null : Math.round(this.used * 10) / 10, reserve: serverShare(this.server), memFree: this.mem };
  }
}

async function readCpu(): Promise<CpuRead | null> {
  const h = await readHost();
  if (!h) return null;
  const u = process.cpuUsage();
  return { at: Date.now(), host: h[0], server: (u.user + u.system) / 1000 };
}

/** MemAvailable in GB, or null without one. */
export async function memFreeGb(): Promise<number | null> {
  try {
    const kb = Number(/^MemAvailable:\s+(\d+)/m.exec(await hostText(MEMINFO))?.[1]);
    return Number.isFinite(kb) ? Math.round(kb / 1e5) / 10 : null;
  } catch {
    return null;
  }
}

export interface HeavyAsk {
  /** The key an earlier answer gave; left out on a job's first ask. */
  key?: string;
  who: string;
  what: string;
  ticket: number | null;
  scheme: number;
  person: number | null;
}

export type HeavyAnswer = { state: 'placed'; key: string } | { state: 'waiting'; key: string; why: string } | { state: 'off' };

export interface HeavyBookDeps {
  on(): boolean;
  gate: { ask(asks: readonly GateAsk[]): Map<string, string | null>; release(kind: 'build', key: string): void };
  book(rows: BookRow[]): void;
  /** The books' open build rows, to take running jobs back after a restart. */
  open(): SchedJob[];
  /** A booked job's threads: perigeeBuildThreads() of perigee now. */
  size(): number;
  /** Why perigee holds every new build now (memory easing off), or null. */
  hold(): string | null;
  now(): number;
}

interface Asker {
  scheme: number | null;
  person: number | null;
  since: number;
  seen: number;
}

/** citadel-heavy's bookings on perigee: its line, as each waiting job asks again, and its running jobs' renewals. */
export class HeavyBook {
  private d: HeavyBookDeps;
  private waiting = new Map<string, Asker>();
  /** Booked while another job asked: its lease waits in the gate for its own next ask. */
  private ready = new Map<string, number>();
  private running = new Map<string, number>();
  /** Each key's waiting reason as the books last heard it from here, so a look that says the same writes nothing. */
  private said = new Map<string, string>();

  constructor(deps: HeavyBookDeps) {
    this.d = deps;
    const now = deps.now();
    // A restart: each job the books have running on perigee renews within a lease, or is ended by the sweep; each one
    // waiting keeps its place in the line when it asks again, or leaves it.
    for (const r of deps.open()) {
      if (r.kind !== 'build' || !r.key.startsWith('heavy-')) continue;
      if (r.started_at !== null) this.running.set(r.key, now);
      else this.waiting.set(r.key, { scheme: r.project_id, person: r.person_id, since: r.asked_at, seen: now });
    }
  }

  ask(a: HeavyAsk): HeavyAnswer {
    if (!this.d.on()) return { state: 'off' };
    const now = this.d.now();
    this.sweep();
    let key = a.key && /^heavy-[0-9a-z-]{1,40}$/.test(a.key) ? a.key : '';
    if (key && this.running.has(key)) return { state: 'placed', key };
    if (key && this.ready.has(key)) return this.start(key);
    const was = key ? this.waiting.get(key) : undefined;
    if (!key || !was) {
      // A first ask, or one whose key ended (it stopped asking past PERIGEE.goneMs): a new row, written now, so the
      // books show it waiting. An ended row is never booked again: it no longer counts as open.
      key = `heavy-${now.toString(36)}-${randomBytes(4).toString('hex')}`;
      this.waiting.set(key, { scheme: a.scheme, person: a.person, since: now, seen: now });
      this.d.book([{ kind: 'build', key, project_id: a.scheme, ticket_id: a.ticket, person_id: a.person, asker: a.who, label: a.what, asked_at: now }]);
    } else was.seen = now;
    const hold = this.d.hold();
    if (hold) {
      this.say(key, hold);
      return { state: 'waiting', key, why: hold };
    }
    // The whole line asks together, oldest first, so two never book the same room. One booked while another asks keeps
    // its lease in the gate, ready, until it asks again a few seconds later.
    const size = this.d.size();
    const line = [...this.waiting].map(([k, w]): GateAsk => ({ kind: 'build', key: k, machine: null, scheme: w.scheme, person: w.person, size, mem: PERIGEE.memGb, since: w.since }));
    const out = this.d.gate.ask(line);
    for (const [k, why] of out)
      if (why === null) {
        this.waiting.delete(k);
        this.ready.set(k, now);
      }
    if (this.ready.has(key)) return this.start(key);
    return { state: 'waiting', key, why: out.get(key) ?? 'no room on perigee yet' };
  }

  /** Booked: it starts now (citadel-heavy runs it as soon as it hears), so its row is the booking from here on. */
  private start(key: string): HeavyAnswer {
    const now = this.d.now();
    this.ready.delete(key);
    this.running.set(key, now);
    this.said.delete(key);
    this.d.book([{ kind: 'build', key, place: 'perigee', machine_id: null, started_at: now, wait_why: null }]);
    return { state: 'placed', key };
  }

  /** A running job's renewal; false: not one this server knows (it never booked here, or the sweep ended it). */
  renew(key: string): boolean {
    if (!this.running.has(key)) return false;
    this.running.set(key, this.d.now());
    return true;
  }

  /** A job ended, with its command's status (a job that left the line unstarted ends `left`). */
  end(key: string, status: number | null) {
    const ran = this.running.delete(key);
    const ready = this.ready.delete(key);
    if (ready) this.d.gate.release('build', key);
    if (!this.waiting.delete(key) && !ran && !ready) return;
    this.said.delete(key);
    this.d.book([{ kind: 'build', key, ended_at: this.d.now(), outcome: ran ? (status === 0 ? 'done' : `exit ${status ?? '?'}`) : 'left' }]);
  }

  /** Waiting jobs that stopped asking leave the line; running ones that stopped renewing end, their outcome left to their history line. */
  sweep() {
    const now = this.d.now();
    const rows: BookRow[] = [];
    for (const [k, w] of this.waiting)
      if (now - w.seen >= PERIGEE.goneMs) {
        this.waiting.delete(k);
        this.said.delete(k);
        rows.push({ kind: 'build', key: k, ended_at: now, outcome: 'left' });
      }
    for (const [k, at] of this.ready)
      if (now - at >= PERIGEE.goneMs) {
        this.ready.delete(k);
        this.d.gate.release('build', k);
        rows.push({ kind: 'build', key: k, ended_at: now, outcome: 'left' });
      }
    for (const [k, at] of this.running)
      if (now - at >= SCHED.leaseMs) {
        this.running.delete(k);
        rows.push({ kind: 'build', key: k, ended_at: now });
      }
    if (rows.length) this.d.book(rows);
  }

  private say(key: string, why: string) {
    if (this.said.get(key) === why) return;
    this.said.set(key, why);
    this.d.book([{ kind: 'build', key, wait_why: why }]);
  }
}
