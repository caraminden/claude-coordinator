// The one job scheduler's core (Plot 13 S1, specs/one-job-scheduler.md sections 6 to 8): place() answers, for every job
// asked of any kind (a turn, a CI job, a build, a GPU job, a screen session, a cloud step) and every place (a machine,
// perigee, GitHub's runners, a person's cloud sessions), where it starts now, or why it waits, or why no place could
// ever take it. Pure: S1 only watches with it (src/sched-watch.ts); S3 on place through it.
//   - Room (section 6, Plot 11's rule made the only one): a job starts only where its size fits in the place's limit for
//     its kind, and the whole place stays under its share with the job added, and there is memory for it. A kind's use is
//     the larger of its books and its measure; the whole place's is what it measures, plus the books of jobs no sample
//     has seen. Kinds no longer subtract from each other: all draw on the same measured room.
//   - Order (section 7; Cara, 2026-11-29: "Ships, then people, then the rest"): the rungs below, a job moving up one step
//     each SCHED.moveUpMs it has waited. A job never names its own priority: its rung comes from its kind and its asker.
//   - Nothing running is ever stopped, slowed or moved: no room means the job waits (Cara, 2026-11-27).
// For CI jobs on machines it answers as Plot 11's place() in src/runner-pool.ts does, reason for reason
// (test/scheduler.test.ts holds the two together).
import { lacking, type ToolId, type ToolsFound, toolName } from './ci-tools.ts';
import type { SchedKind } from './books.ts';
import { type Fit, type FitJob, type FitPlace, type FitRunning, fits as modelFits, steadyOn, waitWords } from './job-profile.ts';
import { rank } from './machine-rank.ts';
import { SPILL, spillsAt } from './turn-limits.ts';
import { POOL, runFirst, SCREENS_AHEAD, slackOf, type Os } from './runner-pool.ts';
import { type Has, lacks } from './machine-needs.ts';

/** The scheduler's numbers, in one place: starting values, changed only here. */
export const SCHED = {
  /** Each this long a job has waited moves it up one step (Plot 11's). */
  moveUpMs: POOL.moveUpMs,
  /** A job too big for the room that keeps opening holds its place after this long (Plot 11's). */
  bigHoldMs: POOL.bigHoldMs,
  /** The bound on a job missing its room by a sliver of the place's own use (Plot 11's, #2484): measures count in whole threads, and a job that has waited `afterMs` counts some of the place's own use as free: slackOf(), sized by the place and the job. */
  ownSlack: POOL.ownSlack,
  /** A running job no sample has shown yet counts by its books on top of the measure this long (Plot 11's). */
  unseenMs: POOL.unseenMs,
  /** New jobs start only while the whole place stays under this share of its threads (the caller passes 0.7 while its owner is busy). */
  share: POOL.pcShare,
  /** Threads a job counts as until its kind key is measured: a turn's 3 is Plot 7's guess, a GPU job's 4 the spec's. */
  sizes: { turn: 3, ci: 4, build: 4, gpu: 4, screen: 1, 'cloud-step': 1 } as Readonly<Record<SchedKind, number>>,
  /**
   * Where a turn starts (Cara, 2026-11-29: "Spill before it's full", "Turns should start to prio your own PC if/when other
   * users are filling up Perigee"): a person's own PC goes first once perigee is down to this share of its turn room, or
   * other people's turns hold more than `others` of it. Both are #2357's starting values.
   */
  spill: SPILL,
  /** A placed job's lease: one not renewed this long frees its booking (section 8; S3 keeps the leases). */
  leaseMs: 5 * 60_000,
  /** An owner's turn waiting on their own PC holds CI off it while it keeps asking: one that hasn't asked this long (the turn line asks every 10 s) holds it no longer (#2492). */
  ownerHoldMs: 60_000,
} as const;

/**
 * The order's rungs. Section 7's six steps, with the ships' step split in two as Plot 11 had it (Citadel's, then other
 * schemes') and turns a person waits on standing between other ships and other checks. One step up is two rungs, so a CI
 * job climbs exactly as in Plot 11 (rest, other ships, Citadel's ships). A turn's first step up puts it level with other
 * schemes' ships, oldest first, not past them (Cara, 2026-11-29, picked "Level with other schemes' ships"); its next,
 * level with Citadel's. Nothing waits its way onto `urgent`.
 */
export const RUNG = { urgent: 0, firstShip: 2, ship: 4, turn: 5, check: 6, auto: 8, background: 10 } as const;
/** The rungs whose schemes take turns (section 7: "within step 4 and 6 schemes take turns"). */
const TURNS_BETWEEN_SCHEMES: readonly number[] = [RUNG.check, RUNG.background];

export type PlaceType = 'machine' | 'perigee' | 'github' | 'cloud';

/** What a job asks for (section 8). No priority: the order's step comes from `kind` and `asker`. */
export interface Ask {
  kind: SchedKind;
  /** The asker's own id for it, as the books key it. */
  key: string;
  scheme: number | null;
  asker: {
    /** The person it is for: a machine runs only its owner's turns, a cloud session only its person's work. */
    person?: number | null;
    /** A ship's tests or build; `first`: of the scheme whose ships go first (Citadel's own). */
    ship?: boolean;
    first?: boolean;
    /** A person marked it urgent or pressed Start now, or it fixes shipping that is broken; a turn so marked (or resumed after a restart) may start past its place's room. */
    urgent?: boolean;
    /** A turn resumed after a restart: it may start past its place's room too, in its own place in the order (section 6). */
    resumed?: boolean;
    /** A turn nobody is waiting on: a schedule's, a wake's. */
    auto?: boolean;
    /** A burn-in, a flake proof, a nightly run. */
    background?: boolean;
  };
  needs?: {
    /** null: a CI job whose labels name no Windows or Linux runner; left out: either will do. */
    os?: Os | null;
    /** It draws in a window: a CI job's only on a test VM signed in, never a person's own screen (#2305). */
    screen?: boolean;
    gpu?: boolean;
    /** A Windows build that links with MSVC. */
    msvc?: boolean;
    /** The CI tools its scheme picked (src/ci-tools.ts, #2576). */
    tools?: readonly ToolId[];
    /** With `where`: a few-second proof that the named place runs a job. First in line, and it takes no room. */
    proof?: boolean;
    /** Machine needs (specs/machine-needs.md): commands on its PATH and paths there, every one met where it runs. */
    cmds?: readonly string[];
    paths?: readonly string[];
    /** It needs Windows tools: true, a Windows machine lent to its scheme serves them now; null, none does. Never moves the job. */
    windowsTools?: boolean | null;
  };
  /** Threads; left out, the caller's learned size for its kind key, else SCHED.sizes. */
  size?: number;
  /** Memory in GB, checked only where the place's free memory is known. */
  mem?: number;
  /** A deadline: still waiting then, it is refused. It never jumps the line. */
  notAfter?: number;
  /** A place's id, only for what exists today: a minion's "runs on" mark, a proof on a named PC, `--here`. */
  where?: string;
  /** When it was asked (ms). */
  since: number;
  /** A CI job whose run already has a started or finished job: when that run began (ms). Ahead of fresh runs' on its rung, the oldest run first (#2579, Plot 11's line). */
  runBegan?: number;
  /** Its kind's own gate, in words ("outside its job hours"): it is not in line yet. */
  gate?: string | null;
  /** It takes no worker (a Taskmaster's turn): placed at once, booked nowhere. */
  exempt?: boolean;
  /** Breaks a tie between two asked at the same moment (a CI job's id). */
  seq?: number;
  /** A CI job's kind as the profile model counts it (#2543): on a place with `fit`, fits() decides its CPU room, not `size`. */
  job?: FitJob;
}

/** A job that runs on a place now, as the books have it. */
export interface Booked {
  kind: SchedKind;
  size: number;
  scheme?: number | null;
  person?: number | null;
  /** false: no sample of the place has seen it yet (it started under SCHED.unseenMs ago), so it counts on top of the measure. */
  seen?: boolean;
  /** Booked but not started yet (a lease): it holds its room and screen, and isn't said to "already run" (#2484). */
  starting?: boolean;
  /** A turn beside perigee's line (its quick lane's first minutes, src/turn-line.ts): it uses threads, but isn't one of the turns its count takes. */
  beside?: boolean;
  /** A CI job that draws on the place's screen: one per scheme at a time (#2362). */
  screen?: boolean;
}

/** What a place takes of one kind: "at most this much for this kind" (the owner's limits; perigee's turn size). */
export interface Take {
  schemes: readonly number[] | 'all';
  threads?: number;
  jobs?: number;
  /** Threads this kind's jobs there measured at the newest sample; left out, only its books count. */
  measured?: number | null;
}

export interface Place {
  /** `perigee`, `m<machine id>`, `github`, `cloud:<person id>`. */
  id: string;
  type: PlaceType;
  name: string;
  /** Its owner: only their turns run there. */
  owner?: number | null;
  /** Its owner's order among machines (null: none, after every one with an order). */
  priority?: number | null;
  /** Left out: any. */
  os?: readonly Os[];
  /** A test VM signed in on Windows, for CI jobs that draw in a window. */
  session?: boolean;
  /** A test VM, signed in or not: a plain job keeps off it while a PC can run it (#2363). Left out: `session`. */
  vm?: boolean;
  /**
   * The PC it is a VM of (that place's id): its jobs count on that PC's whole-machine room too, one count for the PC and
   * its VMs (Cara, 2026-11-29, "Count on the PC"), while its own limits and screen stay its own.
   * shortcut: a host that is not among the places (the server leaves out a PC that lends nothing) is not counted: its VMs count alone, as before.
   */
  host?: string;
  gpu?: boolean;
  /** What its agent said of MSVC; null or left out: nothing. */
  msvc?: boolean | null;
  /** Which CI tools its agent found (#2576); null or left out: nothing. */
  tools?: ToolsFound | null;
  /** What it said of the needs asked of it, each with its time (src/machine-needs.ts); null or left out: nothing yet. */
  has?: Has | null;
  takes: Partial<Record<SchedKind, Take>>;
  /** Its threads; null: no CPU of ours to count (GitHub's runners, a cloud session). */
  threads: number | null;
  /** The share of its threads new jobs stay under; left out, SCHED.share. */
  share?: number;
  /** Threads set aside first (perigee: the server's own share). */
  reserve?: number;
  /** Threads the whole place used at its newest sample, everything on it counted; null or left out: its books stand in. */
  measured?: number | null;
  /** Free memory in GB at its newest sample; null or left out: not checked. */
  memFree?: number | null;
  /** Why it takes no new job now ("is offline", "is paused"); null: it may. */
  off?: string | null;
  /** Its owner's turn waits for room here (src/sched-gate.ts keeps the claim): no new CI job starts here meanwhile (#2492). */
  ownerTurn?: boolean;
  /**
   * A PC's CI is placed by the profile model (#2543; every PC since #2672): the PC as fits() asks of it, the CI jobs there
   * with their starts, and its allowed chance. A CI ask with `job` is placed here by fits() alone on CPU room; every other
   * kind, and a test-box VM's CI, by the books-or-measure room below.
   */
  fit?: { place: FitPlace; running: readonly FitRunning[]; risk?: number };
  jobs: readonly Booked[];
}

export interface PlaceIn {
  asks: readonly Ask[];
  places: readonly Place[];
  now: number;
  /** Each scheme's last start (ms), for taking turns. */
  lastStart?: ReadonlyMap<number, number>;
  /** Each scheme's place where its last job ran: its warm folder. */
  warm?: ReadonlyMap<number, string>;
}

export interface Answer {
  ask: Ask;
  /** placed: it starts on `place` now. waiting: `why` says for what. refused: no place could ever take it, and `why` says so. */
  state: 'placed' | 'waiting' | 'refused';
  place: string | null;
  why: string | null;
  /** Its place in line, 1 the first; 0: not in line (exempt, or behind its kind's own gate). */
  line: number;
  rung: number;
  /** The threads it was booked at there (0: none). */
  size: number;
  /** A turn started past its place's room (Start now, or resumed after a restart). */
  over?: true;
  /** An owner's turn waiting for room on their own PC that CI's ending would free: no new CI job starts there meanwhile (#2492). */
  holds?: string;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const OS_WORD: Record<Os, string> = { windows: 'Windows', linux: 'Linux' };
const WORD: Record<SchedKind, string> = { ci: 'CI', build: 'builds', turn: 'turns', gpu: 'GPU jobs', screen: 'screen sessions', 'cloud-step': 'cloud steps' };
const ONE: Record<SchedKind, string> = { ci: 'CI job', build: 'build', turn: 'turn', gpu: 'GPU job', screen: 'screen session', 'cloud-step': 'cloud step' };

/**
 * Where a kind looks, in order. A CI job goes on to the next only when no place before could ever take it (perigee is
 * CI's last place; a job a machine can take waits for room there, as in Plot 11); every other kind goes on when none
 * before has room now. A turn's two swap when it spills (SCHED.spill). A place type not listed takes the kind only
 * when the ask names the place.
 */
const TIERS: Record<SchedKind, readonly PlaceType[]> = {
  ci: ['machine', 'github', 'perigee'],
  build: ['machine', 'perigee'],
  turn: ['perigee', 'machine'],
  gpu: ['machine'],
  screen: ['machine'],
  'cloud-step': ['machine', 'github', 'cloud', 'perigee'],
};

/** A job's rung now: its kind's and asker's, less one step (two rungs) each SCHED.moveUpMs it has waited, never onto `urgent`. */
export function rungOf(a: Pick<Ask, 'kind' | 'asker' | 'since'>, now: number): number {
  const k = a.asker;
  if (k.urgent) return RUNG.urgent;
  const base = k.background || a.kind === 'gpu' ? RUNG.background : a.kind === 'turn' ? (k.auto ? RUNG.auto : RUNG.turn) : k.ship ? (k.first ? RUNG.firstShip : RUNG.ship) : RUNG.check;
  const steps = Math.floor(Math.max(0, now - a.since) / SCHED.moveUpMs);
  // A rung between two steps (a turn's) climbs onto the step above it first, level with the jobs there.
  return Math.max(RUNG.firstShip, (steps ? base - (base % 2) : base) - 2 * (steps ? steps - (base % 2) : 0));
}

/**
 * The line: proofs, then by rung, oldest first; on the rungs where schemes take turns, the scheme whose last start is
 * oldest (never: before any) next, each its own oldest job, and a scheme that goes moves to the back.
 * shortcut: turns stand oldest first among themselves; the turn line's own order (fair shares, the quick lane) is its
 * caller's to keep by asking for its pick alone (S4).
 */
export function line(asks: readonly Ask[], now: number, lastStart: ReadonlyMap<number, number> = new Map()): { ask: Ask; rung: number }[] {
  const old = (a: Ask, b: Ask) => a.since - b.since || (a.seq ?? 0) - (b.seq ?? 0);
  const proofs = asks.filter((a) => a.needs?.proof && a.where !== undefined).sort(old);
  const by = new Map<number, Ask[]>();
  for (const a of asks) {
    if (proofs.includes(a)) continue;
    const r = rungOf(a, now);
    (by.get(r) ?? by.set(r, []).get(r)!).push(a);
  }
  const out: { ask: Ask; rung: number }[] = proofs.map((ask) => ({ ask, rung: RUNG.urgent }));
  const turn = new Map<number | null, number>();
  let tick = now;
  for (const rung of [...by.keys()].sort((a, b) => a - b)) {
    const at = by.get(rung)!.sort(old);
    // A started run's jobs go first on their rung, the oldest run first (#2579), as Plot 11's line has it.
    for (const ask of at.filter((a) => a.runBegan !== undefined).sort(runFirst(old))) out.push({ ask, rung });
    const fresh = at.filter((a) => a.runBegan === undefined);
    if (!TURNS_BETWEEN_SCHEMES.includes(rung)) {
      for (const ask of fresh) out.push({ ask, rung });
      continue;
    }
    const queues = new Map<number | null, Ask[]>();
    for (const a of fresh) (queues.get(a.scheme) ?? queues.set(a.scheme, []).get(a.scheme)!).push(a);
    const when = (s: number | null) => turn.get(s) ?? (s === null ? undefined : lastStart.get(s)) ?? -Infinity;
    while (queues.size) {
      const [s] = [...queues.keys()].sort((a, b) => when(a) - when(b) || old(queues.get(a)![0], queues.get(b)![0]));
      const q = queues.get(s)!;
      out.push({ ask: q.shift()!, rung });
      if (!q.length) queues.delete(s);
      turn.set(s, ++tick);
    }
  }
  return out;
}

/** A place's room while a look places jobs on it. */
interface Room {
  p: Place;
  /** rank()'s id: machines by their own, the rest after them. */
  n: number;
  /** The most the whole place may use: its share of its threads, less its reserve. */
  most: number;
  /** What the whole place uses: the larger of its measure and its books but its turns' (wholeOf), plus the books of jobs no sample has seen; a PC's holds its VMs' jobs too. */
  pc: number;
  /** Its books: the sizes of its jobs a sample has seen (`turns`: its turns' part of that), and of those none has. */
  books: { seen: number; unseen: number; turns: number };
  /** The PC it runs on, when that is a place too. */
  up: Room | null;
  /** Of `pc`, what its VMs' jobs are booked at: not its own use. */
  guests: number;
  kinds: Map<SchedKind, { booked: number; unseen: number; count: number }>;
  mem: number | null;
  /** The schemes with a CI job on its screen, and whether a screen session holds it. */
  screens: Set<number | null>;
  /** Those of `screens` that were on it before this look placed any. */
  ran: Set<number | null>;
  session: boolean;
  /** Turns there by person. */
  turns: Map<number | null, number>;
  /** On a place the model places on: its CI jobs, this look's starts added. */
  fitRan: FitRunning[];
}

/**
 * What a whole place uses of the jobs its samples have seen: the larger of its measure and their books (section 6), but a
 * turn's books, which the measure alone counts (Josh, 2026-11-30, picked "Larger, except turns": a turn waiting on Claude
 * is booked at 3 threads and uses none, so 8 of them would book a PC's CI out). With no measure, all their books.
 */
const wholeOf = (b: { seen: number; busy: number }, measured: number | null | undefined) => (measured == null ? b.seen : Math.max(b.busy, Math.round(measured)));
/** Its books for the whole place's count: `busy` is `seen` less its turns'. */
const booksOf = (r: Room) => ({ seen: r.books.seen, busy: Math.max(0, r.books.seen - r.books.turns) });

function roomOf(p: Place, n: number): Room {
  const r: Room = {
    p,
    n,
    most: p.threads === null ? Infinity : Math.floor(p.threads * (p.share ?? SCHED.share)) - (p.reserve ?? 0),
    pc: 0,
    books: { seen: 0, unseen: 0, turns: 0 },
    up: null,
    guests: 0,
    kinds: new Map(),
    mem: p.memFree ?? null,
    screens: new Set(),
    ran: new Set(),
    session: false,
    turns: new Map(),
    fitRan: [...(p.fit?.running ?? [])],
  };
  let seen = 0;
  let unseen = 0;
  let turns = 0;
  for (const j of p.jobs) {
    book(r, j.kind, j.size, j.seen === false, j);
    if (j.seen === false) unseen += j.size;
    else seen += j.size;
    if (j.kind === 'turn' && j.seen !== false) turns += j.size;
  }
  r.books = { seen, unseen, turns };
  // Whole threads, as Plot 11 counted them: an idle VM's 0.1 of a thread never kept a 4-thread job off its 4 threads (#2484).
  r.pc = wholeOf(booksOf(r), p.measured) + unseen;
  r.ran = new Set(p.jobs.filter((j) => j.kind !== 'screen' && j.screen && !j.starting).map((j) => j.scheme ?? null));
  return r;
}

function book(r: Room, kind: SchedKind, size: number, unseen: boolean, j: Pick<Booked, 'scheme' | 'person' | 'screen' | 'beside'>) {
  const k = r.kinds.get(kind) ?? r.kinds.set(kind, { booked: 0, unseen: 0, count: 0 }).get(kind)!;
  // CI sizes are tenths of a thread since #2672: summed, they're rounded back to a tenth.
  k.booked = Math.round((k.booked + size) * 10) / 10;
  if (!j.beside) k.count++;
  if (unseen) k.unseen = Math.round((k.unseen + size) * 10) / 10;
  if (kind === 'screen') r.session = true;
  else if (j.screen) r.screens.add(j.scheme ?? null);
  if (kind === 'turn') r.turns.set(j.person ?? null, (r.turns.get(j.person ?? null) ?? 0) + 1);
}

const limitOf = (r: Room, kind: SchedKind) => r.p.takes[kind]?.threads ?? r.p.threads ?? Infinity;
/**
 * A kind's use there: the larger of its books and its measure (with the books of its jobs no sample has seen). Spec rules 6
 * and 11 of specs/ci-sizing-from-profiles.md, kept where the profile model doesn't place: turns, builds, GPU jobs, and a
 * test-box VM's CI (#2672).
 */
function usedOf(r: Room, kind: SchedKind): number {
  const k = r.kinds.get(kind);
  return Math.max(k?.booked ?? 0, Math.round(r.p.takes[kind]?.measured ?? 0) + (k?.unseen ?? 0));
}
/** Threads free there for one more job of a kind: within the kind's limit and the whole place's share. */
const freeOf = (r: Room, kind: SchedKind, forgiven = 0) => Math.max(0, Math.min(limitOf(r, kind) - usedOf(r, kind), r.most - r.pc + forgiven, upFree(r)));
/** What the PC a VM runs on has left for it: the PC's share, with every job on it and its VMs counted. */
const upFree = (r: Room) => (r.up ? r.up.most - r.up.pc : Infinity);
/** A job above the place's share waits for all of it, not for room the share never leaves. */
const needOf = (r: Room, size: number) => Math.min(size, r.most);
/** Whether its count of this kind is at the most it takes. */
const full = (r: Room, kind: SchedKind) => (r.kinds.get(kind)?.count ?? 0) >= (r.p.takes[kind]?.jobs ?? Infinity);
/** The place's own use: what it uses that no job there accounts for. */
const ownOf = (r: Room) => Math.max(0, r.pc - r.guests - [...r.kinds.keys()].reduce((n, k) => n + usedOf(r, k), 0));
/** Every place's room with the jobs there booked. */
function roomsOf(places: readonly Place[]): Room[] {
  const rooms = places.map((p, k) => roomOf(p, /^m\d+$/.test(p.id) ? Number(p.id.slice(1)) : 1e9 + k));
  // A PC and its VMs are one machine with one count: the PC's holds its VMs' books, under the one measure it takes of them all.
  for (const r of rooms) r.up = r.p.host === undefined ? null : (rooms.find((x) => x !== r && x.p.id === r.p.host && x.p.host === undefined) ?? null);
  for (const r of rooms) {
    const vms = rooms.filter((v) => v.up === r);
    if (!vms.length) continue;
    const sum = (f: (v: Room) => number) => vms.reduce((n, v) => n + f(v), 0);
    r.guests = sum((v) => v.books.seen + v.books.unseen);
    r.pc = wholeOf({ seen: r.books.seen + sum((v) => v.books.seen), busy: booksOf(r).busy + sum((v) => booksOf(v).busy) }, r.p.measured) + r.books.unseen + sum((v) => v.books.unseen);
  }
  return rooms;
}

/** A place's room for one more job of a kind: its free threads now, the most the whole place may use, and all it has. */
export interface FreeOn {
  free: number;
  most: number;
  threads: number;
}

/** What place() would count as free there for one more job of `kind`; null: no such place, or it hasn't said its threads. */
export function freeOn(places: readonly Place[], id: string, kind: SchedKind): FreeOn | null {
  const r = roomsOf(places).find((x) => x.p.id === id);
  return r && r.p.threads !== null ? { free: freeOf(r, kind), most: r.most, threads: r.p.threads } : null;
}

/** Whether a job of `size` fits in that room: one above the place's share waits for all of it, as place() has it (needOf). */
export const fitsIn = (r: FreeOn, size: number) => r.free >= Math.min(size, r.most);

/** What the share leaves once every job there ends: the place's own use taken off it, and for a VM no more than its PC would leave. */
const leftOf = (r: Room): number => Math.min(r.most - ownOf(r), r.up ? leftOf(r.up) : Infinity);

type Try = { state: 'placed'; r: Room } | { state: 'waiting'; why: string; hold?: Room; at?: Room; owner?: true } | { state: 'refused'; why: string };

/**
 * Where each ask starts now, and why each other one waits or is refused. Room is taken as jobs are placed, so no place is
 * booked past its room in one look (but a turn marked urgent, which says `over`). A job that has waited SCHED.bigHoldMs
 * for thread room holds the place it waits for: no later job starts there in this look.
 */
export function place(i: PlaceIn): Answer[] {
  const rooms = roomsOf(i.places);
  const held = new Set<Room>();
  // Its owner's turn goes ahead of CI on their own PC (Cara, 2026-11-29, picked "Owner's turns first"): held from the gate's claims, and from turns this look.
  const ownerHeld = new Set(rooms.filter((r) => r.p.ownerTurn));
  const sizeOf = (a: Ask) => a.size ?? SCHED.sizes[a.kind];
  const lends = (r: Room, a: Ask) => {
    const t = r.p.takes[a.kind];
    if (!t || (t.schemes !== 'all' && (a.scheme === null || !t.schemes.includes(a.scheme)))) return false;
    // A machine runs only its owner's turns (Josh, 2026-11-25); a cloud session runs on its own person's login.
    return r.p.type === 'cloud' || (r.p.type === 'machine' && a.kind === 'turn') ? r.p.owner != null && r.p.owner === a.asker.person : true;
  };
  const names = (rs: readonly Room[]) => rs.map((r) => r.p.name).join(', ');

  /** One tier of places for one ask: Plot 11's place(), a kind's own count and the screen's one session added. */
  const tryTier = (a: Ask, cands: readonly Room[]): Try => {
    const n = a.needs ?? {};
    const size = sizeOf(a);
    const word = WORD[a.kind];
    if (n.os === null) return { state: 'refused', why: 'its labels name no Windows or Linux runner (a `<scheme>-ci` or `<scheme>-ci-linux` label)' };
    const window = !!n.screen && a.kind !== 'screen';
    const os = cands.filter((r) => !n.os || !r.p.os || r.p.os.includes(n.os));
    const runs = os.filter((r) => (!window || r.p.session) && (!n.gpu || r.p.gpu));
    const vm = (r: Room) => r.p.vm ?? !!r.p.session;
    const built = runs.filter((r) => (!n.msvc || (vm(r) ? r.p.msvc === true : r.p.msvc !== false)) && !lacking(r.p.tools, vm(r), n.tools ?? []).length);
    if (runs.length && !built.length && !n.tools?.length) return { state: 'refused', why: `it builds Rust, which links with MSVC (Visual Studio Build Tools), and no machine lending its scheme ${word} has it: ${names(runs)}` };
    if (runs.length && !built.length) return { state: 'refused', why: `it needs ${n.tools!.map(toolName).join(', ')} (its scheme's CI tools), and no machine lending its scheme ${word} has them: ${names(runs)}` };
    // Its machine needs, by the one matcher (lacks): perigee's unsaid ones pass, its turn's start check answers them.
    const tools = [...(n.cmds ?? []), ...(n.paths ?? []), ...(n.windowsTools === undefined ? [] : ['windows'])];
    const lack = (r: Room) => (tools.length ? lacks(tools, r.p.has ?? null, { windows: n.windowsTools === true, unsaidOk: r.p.type === 'perigee' }) : null);
    const fits = built.filter((r) => !lack(r));
    if (built.length && !fits.length) {
      const lacking = built.map((r) => ({ r, l: lack(r)! }));
      const gone = [...new Set(lacking.flatMap(({ l }) => l.missing.filter((m) => m !== 'windows')))];
      const why = gone.length ? `no machine lending its scheme ${word} has ${gone.join(', ')}` : `${lacking[0].l.why}: ${names(built)}`;
      return lacking.every(({ l }) => l.never) ? { state: 'refused', why } : { state: 'waiting', why };
    }
    // A test VM takes only jobs that need its screen while a PC could fit the job: a VM has no build tools and shares its host's CPU anyway (#2363).
    // On a place the model places on (Place.fit), fits() is the one answer on a CI job's CPU room; its limit is asked of the job's steady level.
    const fj = a.kind === 'ci' && !window ? a.job : undefined;
    const asked = new Map<Room, Fit>();
    // The pool's seed: both placers draw the same futures for a job within a look.
    const seed = ((a.seq ?? 0) ^ Math.floor(i.now / 30_000)) >>> 0;
    const fitOn = (r: Room): Fit | null => {
      if (!r.p.fit || !fj) return null;
      const f = asked.get(r) ?? modelFits(r.p.fit.place, r.fitRan, fj, { seed, risk: r.p.fit.risk });
      asked.set(r, f);
      return f;
    };
    const roomOn = (r: Room, f: Fit) => Math.max(0.1, r.p.fit!.place.share * r.p.fit!.place.threads - f.steady);
    const sizeOn = (r: Room) => (r.p.fit && fj ? steadyOn(fj, r.p.fit.place.id) : size);
    const pcs = window || a.kind === 'screen' ? [] : fits.filter((r) => r.p.type === 'machine' && !vm(r) && limitOf(r, a.kind) >= needOf(r, sizeOn(r)));
    const can = pcs.length ? pcs : fits;
    const away = can === pcs && pcs.length < fits.length ? ` (test-box VMs take only desktop and perf jobs while ${names(pcs)} can run it)` : '';
    if (!can.length) {
      if (window) return { state: 'refused', why: `no test-box VM lending its scheme ${word} is signed in on Windows (a desktop job never runs on a person's own screen)` };
      return { state: 'refused', why: n.gpu && os.length ? `no place lending its scheme ${word} has a GPU` : `no machine lending its scheme ${word} runs ${n.os ? OS_WORD[n.os] : 'it'}` };
    }
    const on = can.filter((r) => !r.p.off);
    if (!on.length) return { state: 'waiting', why: can.map((r) => `${r.p.name} ${r.p.off}`).join('; ') + away };
    // One screen, one set of books: a minion's session holds it whole; CI jobs that draw on it go one per scheme (#2362).
    const screen = window ? on.filter((r) => !r.session && !r.screens.has(a.scheme)) : a.kind === 'screen' ? on.filter((r) => !r.session && !r.screens.size) : on;
    if (!screen.length) {
      if (a.kind === 'screen') return { state: 'waiting', why: `the screen on ${names(on)} is in use` };
      if (!on.every((r) => r.screens.has(a.scheme))) return { state: 'waiting', why: `a minion's tools hold the screen on ${names(on)}` };
      return { state: 'waiting', why: on.every((r) => r.ran.has(a.scheme)) ? `its scheme already runs a desktop job on ${names(on)}` : `${SCREENS_AHEAD} on ${names(on)}` };
    }
    const forOwner = a.kind === 'ci' ? screen.filter((r) => ownerHeld.has(r)) : [];
    const open = screen.filter((r) => !held.has(r) && !forOwner.includes(r));
    // The held job isn't named: it may be another scheme's, which this job's people can't see.
    if (!open.length) return { state: 'waiting', why: forOwner.length ? `held for its owner's turn on ${names(forOwner)}` : `held for a bigger job ahead of it on ${names(screen)}` };
    const warm = a.scheme === null ? undefined : i.warm?.get(a.scheme);
    // A job that has waited long enough counts a little of the place's own use as free (SCHED.ownSlack).
    const slack = (r: Room) => (i.now - a.since >= SCHED.ownSlack.afterMs ? Math.min(slackOf(r.most, needOf(r, size), r.p.share), ownOf(r)) : 0);
    // To start now, a place past its share already forgives nothing; to be held for, the room its jobs' ending would leave counts (as the pool's `aged` and `slack`).
    const forgiven = (r: Room) => (r.most >= r.pc ? slack(r) : 0);
    // Perigee's turns: its turn line's count decides, not its threads (Cara, 2026-12-08, "Turn line's count decides").
    const counted = (r: Room) => a.kind === 'turn' && r.p.type === 'perigee';
    const ranked = (rs: readonly Room[], more: number) => {
      const [best] = rank(
        rs.map((r) => ({ id: r.n, priority: r.p.priority ?? null, free: Math.max(counted(r) ? 1 : 0, (fitOn(r) ? roomOn(r, fitOn(r)!) : freeOf(r, a.kind, more ? 0 : forgiven(r))) + more) })),
        { warm: rs.find((r) => r.p.id === warm)?.n ?? null },
      );
      return best ? rs.find((r) => r.n === best.id)! : null;
    };
    const mem = (r: Room) => a.mem === undefined || r.mem === null || r.mem >= a.mem;
    const fit = ranked(
      open.filter((r) => !full(r, a.kind) && mem(r) && (counted(r) || (fitOn(r)?.ok ?? freeOf(r, a.kind, forgiven(r)) >= needOf(r, size)))),
      0,
    );
    if (fit) return { state: 'placed', r: fit };
    // Only a place whose whole limit fits it is waited for (held): holding one it can never fit would starve it.
    const big = open.filter((r) => counted(r) || limitOf(r, a.kind) >= (r.p.fit && fj ? needOf(r, sizeOn(r)) : size));
    // Never, when no place that runs it has the limit; while the only one that has is held or its screen is busy, it waits.
    if (!big.length) return { state: can.some((r) => limitOf(r, a.kind) >= size) ? 'waiting' : 'refused', why: `too big for now: needs ${plural(size, 'thread')}, and the most ${word} may use on any machine for it is ${Math.max(...open.map((r) => limitOf(r, a.kind)))}${away}` };
    // rank() leaves out places with nothing free: one more thread each keeps their order and lets a full one be waited for.
    const best = ranked(big, 1)!;
    if (full(best, a.kind)) return { state: 'waiting', at: best, why: `room on ${best.p.name}: it runs ${plural(best.kinds.get(a.kind)?.count ?? 0, ONE[a.kind])}, the most it takes${away}` };
    if (!mem(best)) return { state: 'waiting', at: best, why: `memory on ${best.p.name}: needs ${a.mem} GB, ${best.mem} free${away}` };
    const refused = fitOn(best);
    if (refused && fj) {
      // The model's words for the wait; held for only when it would fit once the CI there ends.
      const words = waitWords(best.p.name, fj.name ?? ONE.ci, best.fitRan.length, refused) + away;
      // A short kind's job (#2819) is over in seconds: it takes the first room that opens, and stops no other job for it.
      if (i.now - a.since < SCHED.bigHoldMs || fj.profile?.short !== undefined) return { state: 'waiting', at: best, why: words };
      if (!modelFits(best.p.fit!.place, [], fj, { seed, risk: best.p.fit!.risk }).ok) return { state: 'waiting', at: best, why: `${words}; the PC's own use leaves too little to hold it for` };
      return { state: 'waiting', at: best, hold: best, why: `${words}; nothing smaller starts there meanwhile` };
    }
    // A VM short of room only because the PC it runs on is: the reason names the PC.
    const onPc = best.up && upFree(best) < Math.min(limitOf(best, a.kind) - usedOf(best, a.kind), best.most - best.pc) ? `, which runs on ${best.up.p.name}` : '';
    const room = `room on ${best.p.name}${onPc}: needs ${plural(needOf(best, size), 'thread')}, ${freeOf(best, a.kind)} free`;
    // An owner's turn on their own PC (lends() lets no one else's there) holds CI off it only for room CI's ending would free: not its own turn limit, nor the PC's own use.
    const owner = a.kind === 'turn' && best.p.type === 'machine' && limitOf(best, 'turn') - usedOf(best, 'turn') >= needOf(best, size) && leftOf(best) + slack(best) >= needOf(best, size) ? { owner: true as const } : {};
    if (i.now - a.since < SCHED.bigHoldMs) return { state: 'waiting', at: best, why: room + away, ...owner };
    // Its place's own use (a game, say) leaves less than it needs even once every job there ends: holding would only stop the jobs that fit.
    if (leftOf(best) + slack(best) < needOf(best, size)) return { state: 'waiting', at: best, why: `${room}; the PC's own use leaves too little to hold it for${away}` };
    return { state: 'waiting', at: best, hold: best, why: `${room}; nothing smaller starts there meanwhile${away}`, ...owner };
  };

  /** A turn's own PC goes before perigee once perigee is down to its last share of turns, or other people's turns hold more than half of it: by its turn count, not its threads, as the turn line (Cara, 2026-12-08, "Turn line's count decides"). */
  const spills = (a: Ask, perigee: readonly Room[]) => perigee.every((r) => spillsAt({ jobs: r.p.takes.turn!.jobs, count: r.kinds.get('turn')?.count ?? 0, mine: r.turns.get(a.asker.person ?? null) ?? 0 }));

  let k = 0;
  const one = (ask: Ask, rung: number): Answer => {
    const out = (state: Answer['state'], at: string | null, why: string | null, size = 0): Answer => ({ ask, state, place: at, why, line: ask.exempt || ask.gate ? 0 : k, rung, size });
    if (ask.exempt) return out('placed', ask.where ?? i.places.find((p) => p.type === 'perigee')?.id ?? null, null);
    if (ask.gate) return out('waiting', null, ask.gate);
    k++;
    const size = sizeOf(ask);
    const take = (r: Room, booked: number, over = false): Answer => {
      if (booked) {
        book(r, ask.kind, booked, true, { scheme: ask.scheme, person: ask.asker.person, screen: !!ask.needs?.screen });
        // A job placed this look is one no sample has seen: it counts at its books on top, a turn too, until one has.
        r.pc += booked;
        if (r.up) {
          r.up.pc += booked;
          r.up.guests += booked;
        }
        if (r.mem !== null && ask.mem !== undefined) r.mem -= ask.mem;
        if (r.p.fit && ask.job) r.fitRan.push({ ...ask.job, startedAt: i.now });
      }
      return { ...out('placed', r.p.id, null, booked), ...(over ? { over: true as const } : {}) };
    };
    if (ask.needs?.proof && ask.where !== undefined) {
      // A proof runs on the place it names and nowhere else, whatever room it has: it lasts seconds (F9).
      const r = rooms.find((x) => x.p.id === ask.where && x.p.takes[ask.kind]);
      if (!r) return out('refused', null, `the place it names (${ask.where}) lends no ${WORD[ask.kind]}`);
      const os = ask.needs.os;
      if (os === null || (os && r.p.os && !r.p.os.includes(os))) return out('refused', null, `${r.p.name} runs no ${os ? OS_WORD[os] : 'Windows or Linux job'}`);
      return r.p.off ? out('waiting', null, `${r.p.name} ${r.p.off}`) : take(r, 0);
    }
    const lent = rooms.filter((r) => lends(r, ask));
    if (!lent.length) return out('refused', null, `no ${ask.kind === 'turn' || ask.kind === 'cloud-step' ? 'place' : 'machine'} lends ${WORD[ask.kind]} to its scheme`);
    let tiers: Room[][];
    if (ask.where !== undefined) {
      tiers = [lent.filter((r) => r.p.id === ask.where)];
      if (!tiers[0].length) return out('refused', null, `the place it names (${ask.where}) lends no ${WORD[ask.kind]} to its scheme`);
    } else {
      tiers = TIERS[ask.kind].map((t) => lent.filter((r) => r.p.type === t)).filter((t) => t.length);
      if (!tiers.length) return out('refused', null, `no place that takes ${WORD[ask.kind]} unasked lends them to its scheme`);
      if (ask.kind === 'turn' && tiers.length === 2 && spills(ask, tiers[0])) tiers.reverse();
    }
    let wait: Extract<Try, { state: 'waiting' }> | null = null;
    let never: string | null = null;
    for (const t of tiers) {
      const x = tryTier(ask, t);
      if (x.state === 'placed') return take(x.r, needOf(x.r, size));
      if (x.state === 'refused') never ??= x.why;
      else {
        wait ??= x;
        if (ask.kind === 'ci') break;
      }
    }
    if (!wait) return out('refused', null, never);
    // Start now, and a turn resumed after a restart, still may go past (section 6): on the place it waits for.
    if (ask.kind === 'turn' && (ask.asker.urgent || ask.asker.resumed) && wait.at) return take(wait.at, needOf(wait.at, size), true);
    if (ask.notAfter !== undefined && i.now >= ask.notAfter) return out('refused', null, `past its deadline, still waiting: ${wait.why}`);
    if (wait.hold) held.add(wait.hold);
    if (wait.owner && wait.at) {
      ownerHeld.add(wait.at);
      return { ...out('waiting', null, wait.why), holds: wait.at.p.id };
    }
    return out('waiting', null, wait.why);
  };
  return line(i.asks, i.now, i.lastStart).map(({ ask, rung }) => one(ask, rung));
}
