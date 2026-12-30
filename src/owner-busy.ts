// The owner's own use of a machine lending CI (Build 11 P4, specs/one-runner-pool.md section 6; Cara, 2026-11-27, #2264's
// card: "Also step back when you're busy", and "if a machine doesnt have room, we can wait and load balance, not run the job
// starved"). The only lever is whether a new job may start there: a running job is never slowed or stopped.
//   - Pause: its owner presses Pause on the machine's card, for an hour, until tomorrow morning, or until resumed. Kept as a
//     setting, so a restart keeps it.
//   - Stepping back: the machine is busy while a full-screen game or app is in front (the PC's machine agent, which runs in
//     its owner's signed-in session, asks Windows: public/machine-agent.mjs frontNow; the runner agent runs as SYSTEM in
//     session 0, which can't see the person's screen), or its owner's own programs (the PC's CPU less CI's: ownerCpu) used
//     over half the CPU for 2 minutes, or its free memory is under what the next job there needs. It clears after 5 quiet
//     minutes, so it doesn't flicker. A busy spell doesn't stop CI (Cara, 2026-11-28, #2275: "cant we just load balance
//     and run a few at a time while I am playing a game and continue to make progress?"): new jobs start only while the
//     whole PC stays under BUSY.ciShare instead of the pool's usual share, so her own use, measured in the PC's reading,
//     takes room and the rest still runs. Only short memory steps back. "Run CI anyway" sets that spell aside until it clears.
//   - Manners (friends' PCs F4, specs/friends-pcs.md section 2; Cara, 2026-11-29, "Good-guest limits"): its owner's lending
//     hours, and on battery or on a connection Windows marks metered, for every role it lends others (CI, builds, GPU jobs, and
//     Tools and the Windows screen to a turn its owner didn't ask for): nothing new starts. A running job is never stopped or slowed by them, and the agent holds the PC awake only while one
//     runs (front's answer). The upload cap rides to each CI slot's .env for tools/ci-upload.sh.
// Every number here is #2264's starting value, not Cara's: tune them here and nowhere else.
import { pacificClock, pacificDay, pacificDayStart, pacificStamp } from './pacific.ts';
import type { Sample } from './ci-load.ts';

const MIN = 60_000;

export const BUSY = {
  /** The owner's own programs over this share of the whole PC's CPU... */
  ownerCpu: 50,
  /** ...for this long is busy. */
  cpuForMs: 2 * MIN,
  /** Busy clears once nothing has made it busy for this long. */
  quietMs: 5 * MIN,
  /** What a CI job needs in memory, per thread of its size (a plain 4-thread job: 4 GB). */
  memPerThreadGb: 1,
  /** A measured need counts at most this share of the PC's memory: a kind that peaked on a bigger PC must not wait for ever for room a small one never has (friends' PCs F5 review). */
  memNeedMaxShare: 0.75,
  /** A machine agent's word on what is in front holds this long (it says every 30 seconds). */
  frontStaleMs: 2 * MIN,
  /** A runner agent's load sample older than this says nothing about now (it sends one every 30 seconds). */
  sampleStaleMs: 3 * MIN,
  /** While busy, new CI jobs start only while the whole PC stays under this share of its threads: the rest is her headroom (the pool's usual share is 80%). */
  ciShare: 0.7,
  /** "Until tomorrow" ends at this hour, Pacific, the next morning. */
  tomorrowHour: 8,
} as const;

/** What a machine agent says is in front of its person: a game (Direct3D full screen), another full-screen app, a presentation, or nothing. */
export type Front = 'game' | 'fullscreen' | 'presenting' | null;
export const FRONTS: readonly Front[] = ['game', 'fullscreen', 'presenting', null];

/** What a Windows machine agent reads beside what is in front (public/machine-agent.mjs pcOf): on battery or mains, and whether Windows marks its connection metered; null: it couldn't tell (an agent from before F4 says neither). */
export type Power = 'battery' | 'ac' | null;
export interface PcState {
  power: Power;
  metered: boolean | null;
}
const NO_PC: PcState = { power: null, metered: null };

/** One look at a machine: what is in front, its owner's own CPU % (null: no fresh sample), its free memory in bytes and the next job's need. */
export interface BusyLook {
  now: number;
  front: Front;
  ownerCpu: number | null;
  memFree: number | null;
  memNeed: number;
}

export interface BusyState {
  /** Why, in plain words: the latest thing that made it busy, "Cara is in a game" while it does, "Cara was in a game until 3:12 PM PST" through the quiet minutes. */
  why: string;
  /** When this busy spell began (ms). */
  since: number;
  /** Its owner pressed "Run CI anyway" in this spell: jobs start there as if it weren't busy. */
  anyway: boolean;
  /** The latest thing that made it busy was short memory: the one busy reason that starts nothing, since no share of the CPU helps it. */
  memory: boolean;
}

/**
 * What the next job needs in memory, in GB (friends' PCs F5): its kind's measured peak (the 90th percentile of its last runs'),
 * else BUSY.memPerThreadGb a thread of its size, for a kind with no run that had a memory sample yet.
 */
export const memNeedGb = (job: { size: number; measured: { threads: number; mem?: { gb: number } } | null }): number => job.measured?.mem?.gb ?? job.size * BUSY.memPerThreadGb;

const gb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;

/** Why a look makes the machine busy right now (before the 2-minute CPU rule and the quiet minutes), or null; `past`: the same in the past tense, for the quiet minutes, before " until <time>". */
function trigger(look: BusyLook, owner: string, cpuHighSince: number | null): { why: string; past: string; memory: boolean } | null {
  const was = (why: string, past: string, memory = false) => ({ why, past, memory });
  // Memory first: a game with too little memory free still steps back, not just narrows (the next job may not fit at all).
  if (look.memFree !== null && look.memFree < look.memNeed) return was(`only ${gb(look.memFree)} GB of memory free, and the next job needs ${gb(look.memNeed)} GB`, `only ${gb(look.memFree)} GB of memory was free (the next job needs ${gb(look.memNeed)} GB)`, true);
  if (look.front === 'game') return was(`${owner} is in a game`, `${owner} was in a game`);
  if (look.front === 'presenting') return was(`${owner} is presenting`, `${owner} was presenting`);
  if (look.front === 'fullscreen') return was('a full-screen app is running', 'a full-screen app was running');
  const cpu = Math.round(look.ownerCpu ?? 0);
  if (cpuHighSince !== null && look.now - cpuHighSince >= BUSY.cpuForMs) return was(`${owner}'s own programs are using ${cpu}% of the CPU`, `${owner}'s own programs used ${cpu}% of the CPU`);
  return null;
}

/** One machine's busy spell, fed a look at every pool pass; its clock is the looks' `now`, so a test drives it with a fake one. */
export class BusyWatch {
  private cpuHighSince: number | null = null;
  private quietSince: number | null = null;
  private spell: BusyState | null = null;
  private past = '';

  see(look: BusyLook, owner: string): BusyState | null {
    const high = look.ownerCpu !== null && look.ownerCpu > BUSY.ownerCpu;
    this.cpuHighSince = high ? (this.cpuHighSince ?? look.now) : null;
    const t = trigger(look, owner, this.cpuHighSince);
    if (t) {
      this.quietSince = null;
      this.past = t.past;
      this.spell = { ...(this.spell ?? { since: look.now, anyway: false }), why: t.why, memory: t.memory };
    } else if (this.spell) {
      // Its reason no longer holds: said as past, so the card doesn't show a figure from minutes ago as now.
      if (this.quietSince === null) this.spell.why = `${this.past} until ${pacificClock(look.now)}`;
      this.quietSince ??= look.now;
      if (look.now - this.quietSince >= BUSY.quietMs) this.spell = this.quietSince = null;
    }
    return this.state();
  }

  state(): BusyState | null {
    return this.spell ? { ...this.spell } : null;
  }

  /** "Run CI anyway": this spell no longer holds jobs back; a new spell after it clears does. False when it isn't busy. */
  anyway(): boolean {
    if (!this.spell) return false;
    this.spell.anyway = true;
    return true;
  }
}

/**
 * The owner's own programs' share of the CPU in one sample: the PC's, less its Hyper-V guests' (WSL and the VMs: Citadel's CI
 * and turns), less CI's on Windows itself, the larger of what its runners measure and `ciBooked`, the threads its jobs on the sample's own OS are
 * booked for, as the pool's room counts CI (#2333). Windows' own reading holds the guests' work: over a day on cara-desktop it
 * averaged 20.9% and Hyper-V's total 21.4%, 9.7 of them guests', and WSL's CI read as Cara's programs 15 times (#3162).
 * shortcut: her own work inside WSL or a VM isn't counted as hers; upgrade when a PC's owner works in one. Windows can't see a runner's short-lived children, so its runners read
 * about 0 while builds fill the PC (#2382: Peek's builds read as Cara's own 51%).
 */
export function ownerCpu(s: Pick<Sample, 'cpu' | 'runners'> & Partial<Pick<Sample, 'cores' | 'hv'>>, ciBooked = 0): number {
  const measured = s.runners.reduce((a, r) => a + r.cpu, 0);
  const guests = s.cores ? Object.values(s.hv?.vms ?? {}).reduce((a, pct) => a + pct, 0) / s.cores : 0;
  return Math.max(0, s.cpu - guests - Math.max(measured, s.cores ? (ciBooked / s.cores) * 100 : 0));
}

export interface Pause {
  /** When it ends (ms); null: until its owner resumes it. */
  until: number | null;
  /** Who pressed it, and when. */
  by: string;
  at: number;
}
export type PauseFor = 'hour' | 'tomorrow' | 'resumed';
export const PAUSE_FOR: readonly PauseFor[] = ['hour', 'tomorrow', 'resumed'];
export const pauseKey = (machine: number) => `ci_pause:${machine}`;

const HOUR = 60 * MIN;

/** The first ms of the Pacific day after the one `ms` is in. */
const nextDayStart = (ms: number) => pacificDayStart(pacificDay(pacificDayStart(pacificDay(ms))! + 36 * HOUR))!;

/** When a pause pressed at `now` ends: an hour on, BUSY.tomorrowHour Pacific the next morning, or null (until resumed). */
export function pauseEnd(kind: PauseFor, now: number): number | null {
  if (kind === 'hour') return now + HOUR;
  if (kind === 'resumed') return null;
  const start = nextDayStart(now);
  // A DST day is 23 or 25 hours, changed at 2 AM, before the hour: the hour lost or gained comes before it.
  return start + BUSY.tomorrowHour * HOUR + (nextDayStart(start) - start - 24 * HOUR);
}

/** A pause that still holds at `now`, or null (none, or it ended). */
export function pauseNow(p: Pause | null | undefined, now: number): Pause | null {
  return p && (p.until === null || p.until > now) ? p : null;
}

/** "until 9:42 PM PST", "until tomorrow, 8:00 AM PST", "until Nov 30, 8:00 AM PST", or "until resumed". */
export function pauseWords(p: Pick<Pause, 'until'>, now: number): string {
  if (p.until === null) return 'until resumed';
  if (pacificDay(p.until) === pacificDay(now)) return `until ${pacificClock(p.until)}`;
  return pacificDay(p.until) === pacificDay(nextDayStart(now)) ? `until tomorrow, ${pacificClock(p.until)}` : `until ${pacificStamp(p.until)}`;
}

/** What the card and the pool read about one machine's owner's use. */
export interface OwnerUse {
  pause: (Pause & { words: string }) | null;
  busy: BusyState | null;
  /** A test box Citadel holds (src/test-box.ts TestBoxes.boxHold), the same words as `held`: said even once it is down. */
  box?: string | null;
  /** Its owner's manners holding new starts, after `${name} is `: "outside its lending hours (lending again at 22:00 PST)", "on battery", "on a metered connection"; null or left out: none. */
  held?: string | null;
}

/** Why the pool starts nothing new on a machine now, after `${name} `, or null: paused first, then its owner's manners, then stepping back for short memory unless "Run CI anyway". Any other busy spell only narrows the room: busyShare. */
export function offWords(use: OwnerUse): string | null {
  if (use.pause) return `is paused ${use.pause.words}`;
  if (use.held) return `is ${use.held}`;
  if (use.busy?.memory && !use.busy.anyway) return `is stepping back: ${use.busy.why}`;
  return null;
}

/** The share of the whole PC new CI jobs stay under while its owner is busy (BUSY.ciShare), or undefined: the pool's usual one. */
export function busyShare(use: OwnerUse | null): number | undefined {
  return use?.busy && !use.busy.anyway && !use.busy.memory ? BUSY.ciShare : undefined;
}

/** A machine owner's manners: when and how it lends (the card's "Lending hours and manners"). Kept as a setting by machine id. */
export interface Manners {
  /** New work starts only from `from` to `to` ("HH:MM", which may wrap midnight; equal: any time) in `zone`, the owner's IANA time zone; null: any time. */
  hours: { from: string; to: string; zone: string } | null;
  /** Start nothing new while the PC runs on battery. */
  battery: boolean;
  /** Start nothing new on a connection Windows marks metered. */
  metered: boolean;
  /** Its CI jobs' uploads to Citadel stay under this many Mbit/s (tools/ci-upload.sh --limit-rate); null: no cap. */
  upload_mbps: number | null;
  // Its switch onto the one job scheduler is gone (Cara, 2026-12-08, "Delete once 84 explained"): every machine books through it. A kept setting's `scheduler` key is ignored.
  // Its CI's switch onto the profile model (#2543) is gone: every PC is on it since #2672. A kept setting's `profile` key is ignored.
}
export const DEFAULT_MANNERS: Manners = { hours: null, battery: true, metered: true, upload_mbps: null };
export const mannersKey = (machine: number) => `machine_manners:${machine}`;
/** Where manners are read from: a store that can also name a machine's PC. */
export type MannersStore = Pick<Settings, 'getSetting'> & { getMachine?(id: number): { vm_of?: number | null } | undefined };
/** The machine whose manners a machine follows: a VM follows the PC it runs on (Cara, 2026-11-29, "Follow its PC"), keeping its own roles. */
export const mannersHost = (store: MannersStore, machine: number): number => store.getMachine?.(machine)?.vm_of ?? machine;
export const mannersOf = (store: MannersStore, machine: number): Manners => ({ ...DEFAULT_MANNERS, ...store.getSetting<Partial<Manners>>(mannersKey(mannersHost(store, machine))) });

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** A change from the card laid over what is kept, or a plain-words refusal: only the fields given change. */
export function cleanManners(was: Manners, body: Record<string, unknown>): Manners | string {
  const next = { ...was };
  if ('hours' in body) {
    const h = body.hours as Record<string, unknown> | null;
    if (h === null) next.hours = null;
    else if (typeof h !== 'object' || typeof h.from !== 'string' || typeof h.to !== 'string' || !HHMM.test(h.from) || !HHMM.test(h.to)) return 'hours must be null (any time) or { from, to, zone } with times as HH:MM';
    else if (typeof h.zone !== 'string' || h.zone.length > 64 || !isZone(h.zone)) return 'hours.zone must be a time zone such as Europe/Berlin';
    else next.hours = { from: h.from, to: h.to, zone: h.zone };
  }
  for (const k of ['battery', 'metered'] as const) {
    if (!(k in body)) continue;
    if (typeof body[k] !== 'boolean') return `${k} must be true or false`;
    next[k] = body[k];
  }
  if ('upload_mbps' in body) {
    const n = body.upload_mbps;
    if (n !== null && (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 10_000)) return 'upload_mbps must be a whole number of Mbit/s from 1 to 10000, or null (no cap)';
    next.upload_mbps = n as number | null;
  }
  return next;
}

/** The clock in a time zone: minutes since its midnight, and its short name ("PST", "EST", "GMT+1"). */
function clockIn(ms: number, zone: string): { minutes: number; name: string } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).formatToParts(ms);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { minutes: Number(get('hour')) * 60 + Number(get('minute')), name: get('timeZoneName') };
}
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** Whether its lending hours are open at `now`: none set, equal ends, or inside them (which may wrap midnight). */
export function lendingOpen(hours: Manners['hours'], now: number): boolean {
  if (!hours || hours.from === hours.to) return true;
  const m = clockIn(now, hours.zone).minutes;
  const [a, b] = [minutesOf(hours.from), minutesOf(hours.to)];
  return a < b ? m >= a && m < b : m >= a || m < b;
}

/** "Lending again at 22:00 PST" while its lending hours are closed, in its owner's own zone; null while open. */
export function hoursWords(hours: Manners['hours'], now: number): string | null {
  return lendingOpen(hours, now) ? null : `lending again at ${hours!.from} ${clockIn(now, hours!.zone).name}`;
}

/**
 * Which of its owner's manners holds new work back now, after `is `, or null. Lending hours first (said with when they
 * open), then battery, then a metered connection; `pc` is the agent's latest word, unknown holding nothing.
 * `skipHours`: the owner's own "Run now" on a GPU job, which passes hours (job hours and lending hours alike).
 */
export function heldWords(m: Manners, pc: PcState, now: number, skipHours = false): string | null {
  const closed = skipHours ? null : hoursWords(m.hours, now);
  if (closed) return `outside its lending hours (${closed})`;
  if (m.battery && pc.power === 'battery') return 'on battery';
  if (m.metered && pc.metered === true) return 'on a metered connection';
  return null;
}

interface Settings {
  getSetting<T>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
  deleteSetting(key: string): void;
}

export interface OwnerBusyDeps {
  store: Settings & MannersStore;
  now(): number;
  /** The newest load sample of the machine's runner agent for its own OS (Windows first, where the person is), or null. */
  sample(machine: number): Sample | null;
  /** Its owner's name, for "Cara is in a game". */
  owner(machine: number): string;
  /** A test-box VM: nobody sits at it, so what it shows (a full-screen window, short memory) is its CI jobs' own and never steps it back; a pause still holds it (#2362). Left out, none is. */
  vm?(machine: number): boolean;
  /** The threads CI's jobs on that OS of the machine are booked for (src/runner-pool.ts bookedOn), which aren't its owner's. Left out, none. */
  ci?(machine: number, os: Sample['os']): number;
  /** Whether any job, build or turn of Citadel's runs on the machine now, which its agent keeps the PC awake for (F4). Left out, none. */
  running?(machine: number): boolean;
  /** Why Citadel holds a test box it made, "paused: Cara is in a game", or null (src/test-box.ts TestBoxes). Left out, never. */
  boxHold?(machine: number): string | null;
}

/** Every machine's pause and busy spell. The pool calls look() at each pass; the routes call front(), pause() and anyway(). */
export class OwnerBusy {
  private watches = new Map<number, BusyWatch>();
  private fronts = new Map<number, { front: Front; pc: PcState; at: number }>();
  private d: OwnerBusyDeps;
  constructor(d: OwnerBusyDeps) {
    this.d = d;
  }

  /** A machine agent's word on what is in front of its person, and its power and network (every 30 seconds, on Windows). Answers whether to keep the PC awake: only while a job of Citadel's runs there, so it never holds an idle PC up. */
  front(machine: number, front: Front, pc: PcState = NO_PC): { awake: boolean } {
    this.fronts.set(machine, { front, pc, at: this.d.now() });
    return { awake: this.d.running?.(machine) ?? false };
  }

  /** The agent's latest power and network word, or unknown once it is stale. */
  private pcOf(machine: number, now: number): PcState {
    const f = this.fronts.get(machine);
    return f && now - f.at < BUSY.frontStaleMs ? f.pc : NO_PC;
  }

  /** A test box's hold, as a field to spread: nothing on any other machine. */
  private boxOf(machine: number): Pick<OwnerUse, 'box'> {
    const box = this.d.boxHold?.(machine);
    return box ? { box } : {};
  }

  /** Which of its owner's manners hold new work on the machine now (heldWords), for CI, builds and GPU jobs alike. */
  held(machine: number, skipHours = false): string | null {
    const box = this.d.boxHold?.(machine);
    if (box) return box;
    const now = this.d.now();
    // A VM's battery and network are its PC's.
    return heldWords(mannersOf(this.d.store, machine), this.pcOf(mannersHost(this.d.store, machine), now), now, skipHours);
  }

  /** Whether a turn starting now gets the machine's Tools or Windows screen: its owner's own always, anyone else's only while no manner holds it; nobody's on a test box about to be shut down. */
  lendsNow(machine: { id: number; owner_id: number | null }, askers: readonly number[]): boolean {
    if (this.d.boxHold?.(machine.id)) return false;
    return askers.includes(machine.owner_id ?? -1) || this.held(machine.id) === null;
  }

  private watch(machine: number): BusyWatch {
    let w = this.watches.get(machine);
    if (!w) this.watches.set(machine, (w = new BusyWatch()));
    return w;
  }

  /** Feed the machine's watch what it shows now, and say its pause and busy spell. `memNeedGb`: what the next job there needs. */
  look(machine: number, memNeedGb: number): OwnerUse {
    const now = this.d.now();
    if (this.d.vm?.(machine)) {
      // A spell from before it was linked as a VM would still show on its card (use()).
      this.watches.delete(machine);
      return { pause: this.pauseOf(machine, now), busy: null, held: this.held(machine), ...this.boxOf(machine) };
    }
    const f = this.fronts.get(machine);
    const s = this.d.sample(machine);
    const fresh = s && now - s.at < BUSY.sampleStaleMs ? s : null;
    const busy = this.watch(machine).see(
      { now, front: f && now - f.at < BUSY.frontStaleMs ? f.front : null, ownerCpu: fresh ? ownerCpu(fresh, this.d.ci?.(machine, fresh.os) ?? 0) : null, memFree: fresh ? fresh.mem_free : null, memNeed: Math.min(memNeedGb * 1024 ** 3, fresh ? fresh.mem_total * BUSY.memNeedMaxShare : Infinity) },
      this.d.owner(machine),
    );
    return { pause: this.pauseOf(machine, now), busy, held: this.held(machine) };
  }

  /** Its pause and busy spell as the last look left them, without feeding the watch. */
  use(machine: number): OwnerUse {
    return { pause: this.pauseOf(machine, this.d.now()), busy: this.watches.get(machine)?.state() ?? null, held: this.held(machine), ...this.boxOf(machine) };
  }

  private pauseOf(machine: number, now: number): OwnerUse['pause'] {
    // A VM is paused by its own Pause or its PC's: the PC's schedule is the VM's too.
    const host = mannersHost(this.d.store, machine);
    const p = pauseNow(this.d.store.getSetting<Pause>(pauseKey(machine)), now) ?? (host === machine ? null : pauseNow(this.d.store.getSetting<Pause>(pauseKey(host)), now));
    return p ? { ...p, words: pauseWords(p, now) } : null;
  }

  pause(machine: number, kind: PauseFor, by: string): OwnerUse {
    const now = this.d.now();
    this.d.store.setSetting(pauseKey(machine), { until: pauseEnd(kind, now), by, at: now } satisfies Pause);
    return this.use(machine);
  }

  resume(machine: number): OwnerUse {
    this.d.store.deleteSetting(pauseKey(machine));
    return this.use(machine);
  }

  /** A removed machine's pause, busy spell and last word go: ids are reused, and a new PC must not inherit them. */
  forget(machine: number) {
    this.d.store.deleteSetting(pauseKey(machine));
    this.watches.delete(machine);
    this.fronts.delete(machine);
  }

  /** "Run CI anyway" for this busy spell; false when it isn't busy. */
  anyway(machine: number): boolean {
    return this.watches.get(machine)?.anyway() ?? false;
  }
}
