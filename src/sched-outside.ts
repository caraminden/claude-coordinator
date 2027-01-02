// GitHub's runners and each person's cloud sessions as the scheduler's places (Plot 13 S6, specs/one-job-scheduler.md
// sections 5 and 14), behind one Citadel-wide switch that ships off (Cara, 2026-11-29, "Piece by piece, switched off").
//   - GitHub: Citadel counts its own jobs on GitHub's runners (the hosted jobs the ship watch already reads in every run it
//     lists), per account against GITHUB.jobs at once, and books each as a CI row placed there. A pool job no machine can
//     take is not sent to GitHub while a ship's tests wait for a slot there, or while the account is full; it goes once
//     they're in (src/runner-fallback.ts).
//   - Cloud: each person with a Claude login is a place of their own, which takes cloud steps while `cloud-helpers` is on
//     and cloud turns while `cloud-sessions` is on; neither switch is changed here. A cloud job runs only on its asker's
//     own login: the scheduler's lends() gives a cloud place only its owner's jobs, and a step whose turn runs on no
//     person's own Claude login never goes to one.
//   - citadel-cloud asks the server where a step runs (stepPick): the same place as pickPlace (src/cloud-pick.ts) for
//     the same facts, unless GitHub has no room or the cloud isn't this person's to use, and each step is booked as it
//     asks.
// shortcut: GitHub's count is what Citadel sees in the repos the ship watch reads (repos with runners on a PC); the
// account's other use, and repos no runner serves, are invisible (spec section 12).
import type { BookRow, SchedJob } from './books.ts';
import { type Facts, pickPlace, type Place as StepPlace, type StepAsk, type StepJob, type StepRan } from './cloud-pick.ts';
import type { WatchPlace } from './sched-watch.ts';

/** The switch: off (the default), GitHub's overflow and the cloud picker behave as before S6. */
export const OUTSIDE_SWITCH = 'sched-outside';
export const outsideOn = (store: { getSetting<T>(key: string): T | null }) => store.getSetting<boolean>(OUTSIDE_SWITCH) === true;

/** S6's numbers, starting values, changed only here. */
export const GITHUB = {
  /** Jobs at once on GitHub's hosted runners per account (the spec's 20: the Free plan's; Pro's is 40). */
  jobs: 20,
};

/** A job on GitHub's own runners, queued or running, as the ship watch read it. */
export interface HostedJob {
  /** owner/name, lowercase. */
  repo: string;
  id: number;
  run: number;
  name: string;
  /** Its run is a ship's. */
  ship: boolean;
  /** When GitHub queued it (ms); NaN when it doesn't say. */
  created: number;
  status: 'queued' | 'in_progress';
}

/** One account's jobs on GitHub's runners now. */
export interface OwnerCount {
  running: number;
  queued: number;
  /** A ship's jobs queued there, waiting for a slot. */
  shipQueued: number;
}

const ownerOf = (repo: string) => repo.split('/')[0]!.toLowerCase();
const jobWord = (n: number) => `${n} job${n === 1 ? '' : 's'}`;
/** The lane's line: "12 of 20 jobs". */
export const inUse = (c: Pick<OwnerCount, 'running'> | undefined) => `${c?.running ?? 0} of ${GITHUB.jobs} jobs`;

/**
 * Why GitHub's runners can't take one more job of an account now, or null when they can. A ship's own job is never held:
 * GitHub's queue serves ships in order, and ships go first (section 7).
 */
export function githubBusy(c: OwnerCount | undefined, ship = false): string | null {
  if (!c || ship) return null;
  if (c.shipQueued) return `a ship's tests wait for ${c.shipQueued === 1 ? 'a slot' : `${c.shipQueued} slots`} on GitHub's runners (${inUse(c)} in use)`;
  if (c.running >= GITHUB.jobs) return `GitHub's runners are full (${inUse(c)} in use)`;
  return null;
}

export interface TallyDeps {
  /** The scheme a repo is, for its rows. */
  scheme(repo: string): number | null;
  /**
   * The books' open CI rows placed on GitHub (after a restart, the jobs it had). Only the tally books these: the pool's rows
   * (books.ts poolBooks) are self-hosted jobs, which never run on a "GitHub Actions" runner.
   */
  open(): SchedJob[];
  book(rows: BookRow[]): void;
  now(): number;
}

type Seen = { owner: string; ship: boolean; running: boolean };

/** Citadel's jobs on GitHub's runners, per account, kept from each ship-watch pass and booked as CI rows placed there. */
export class GithubTally {
  private d: TallyDeps;
  private jobs = new Map<string, Seen>();
  private loaded = false;

  constructor(d: TallyDeps) {
    this.d = d;
  }

  /** One pass: the hosted jobs seen, and the repos read (a repo whose read failed keeps its jobs). */
  pass(hosted: readonly HostedJob[], read: ReadonlySet<string> | 'all') {
    const now = this.d.now();
    if (!this.loaded) {
      for (const r of this.d.open()) this.jobs.set(r.key, { owner: ownerOf(r.key), ship: r.asker === 'ship', running: r.started_at !== null });
      this.loaded = true;
    }
    const rows: BookRow[] = [];
    const seen = new Set<string>();
    for (const h of hosted) {
      const key = `${h.repo}#${h.id}`;
      seen.add(key);
      const was = this.jobs.get(key);
      const running = h.status === 'in_progress';
      if (!was) {
        rows.push({
          ...{ kind: 'ci', key, project_id: this.d.scheme(h.repo), label: h.name, asker: h.ship ? 'ship' : null, place: 'github', machine_id: null },
          ...{ asked_at: Number.isFinite(h.created) ? Math.min(h.created, now) : now, ...(running ? {} : { wait_why: "waiting for a slot on GitHub's runners" }) },
        });
      }
      if (running && !was?.running) rows.push({ kind: 'ci', key, started_at: now });
      this.jobs.set(key, { owner: ownerOf(h.repo), ship: h.ship, running });
    }
    for (const [key, j] of [...this.jobs]) {
      const repo = key.slice(0, key.lastIndexOf('#'));
      if (seen.has(key) || (read !== 'all' && !read.has(repo))) continue;
      this.jobs.delete(key);
      rows.push({ kind: 'ci', key, ended_at: now, ...(j.running ? {} : { outcome: 'left' }) });
    }
    if (rows.length) this.d.book(rows);
  }

  /** The switch off: every job it has open ends (`left` if it never ran), and nothing more is booked until it's on. */
  drop() {
    this.pass([], 'all');
  }

  /** Each account's count now. */
  counts(): Map<string, OwnerCount> {
    const out = new Map<string, OwnerCount>();
    for (const j of this.jobs.values()) {
      const c = out.get(j.owner) ?? out.set(j.owner, { running: 0, queued: 0, shipQueued: 0 }).get(j.owner)!;
      if (j.running) c.running++;
      else {
        c.queued++;
        if (j.ship) c.shipQueued++;
      }
    }
    return out;
  }

  /** githubBusy for a repo's account. */
  busy(repo: string, ship = false): string | null {
    return githubBusy(this.counts().get(ownerOf(repo)), ship);
  }
}

/** GitHub's runners as the scheduler's place: CI and cloud steps, each account's GITHUB.jobs at once. */
export function githubPlace(): WatchPlace {
  return { id: 'github', type: 'github', name: "GitHub's runners", os: ['linux', 'windows'], threads: null, takes: { ci: { schemes: 'all', jobs: GITHUB.jobs }, 'cloud-step': { schemes: 'all', jobs: GITHUB.jobs } } };
}

/** The cloud switches, as the scheduler honours them; it never changes either. */
export interface CloudSwitches {
  /** `cloud-helpers`: citadel-cloud may hand a step to a session. */
  helpers: boolean;
  /** `cloud-sessions`: a minion's turn may run as one. */
  sessions: boolean;
}

/** Each person with a Claude login of their own is a place of their own: their cloud sessions, on their login only. */
export function cloudPlaces(people: readonly { id: number; name: string; login: boolean }[], sw: CloudSwitches): WatchPlace[] {
  const takes: WatchPlace['takes'] = { ...(sw.helpers ? { 'cloud-step': { schemes: 'all' } } : {}), ...(sw.sessions ? { turn: { schemes: 'all' } } : {}) };
  if (!Object.keys(takes).length) return [];
  return people.filter((p) => p.login).map((p) => ({ id: `cloud:${p.id}`, type: 'cloud', name: `${p.name}'s cloud sessions`, owner: p.id, threads: null, takes }));
}

/** What the server adds to a step's facts: GitHub's room for its account, and whether the cloud is this asker's to use. */
export interface Outside {
  /** githubBusy's words, or null with room. */
  github: string | null;
  /** Why no cloud session of the asker's may run it (no person's own login runs this turn), or null. */
  cloud: string | null;
}

/**
 * Where a citadel-cloud step runs, on the server: pickPlace's answer for the same facts, except that a GitHub pick with no
 * room there, or a cloud session not on the asker's own login, goes on down pickPlace's order, saying why.
 */
export function stepPick(f: Facts, job: StepJob, o: Outside): { place: StepPlace; why: string } {
  const notes: string[] = [];
  let facts = f;
  for (;;) {
    const p = pickPlace(facts, job);
    if (p.place === 'github' && o.github) {
      notes.push(o.github);
      facts = { ...facts, public: false };
      continue;
    }
    if (p.place === 'cloud' && o.cloud) {
      notes.push(o.cloud);
      // Past the cloud, pickPlace's last place is home: a command in perigee's slot, a brief for a Grunt.
      return { place: 'home', why: notes.join('; ') };
    }
    return notes.length ? { place: p.place, why: `${notes.join('; ')}; ${p.why}` } : p;
  }
}

/** The books' place for a step's place. */
const STEP_PLACE: Record<StepPlace, NonNullable<BookRow['place']>> = { machine: 'machine', github: 'github', cloud: 'cloud', home: 'perigee' };

/** A step's ask from the request body, or why it can't be read. */
export function readStepAsk(b: unknown): StepAsk | string {
  const o = (b ?? {}) as Record<string, unknown>;
  if (o.kind !== 'run' && o.kind !== 'brief') return 'kind is run or brief';
  if (!Number.isInteger(o.files) || (o.files as number) < 0 || (o.files as number) > 1000) return 'files is how many files it brings back';
  if (typeof o.workflow !== 'boolean' || typeof o.runnerInput !== 'boolean') return 'workflow and runnerInput are true or false';
  if (o.slower !== null && (typeof o.slower !== 'number' || !Number.isFinite(o.slower) || o.slower < 0)) return 'slower is a ratio or null';
  if (typeof o.what !== 'string' || !o.what.trim() || o.what.length > 200) return 'what is the command, at most 200 characters';
  return { kind: o.kind, files: o.files as number, workflow: o.workflow, runnerInput: o.runnerInput, slower: o.slower as number | null, what: o.what };
}

/** Why a step's turn may not hand it to a cloud session: it runs on no person's own Claude login (a Codex turn has none). */
export function cloudRefusal(turn: { person?: number | null; account?: number } | null): string | null {
  return turn?.person != null && turn.account != null ? null : "this turn runs on no person's own Claude login, so no cloud session may take it";
}

/**
 * A step's books row as it asks (`<minion id>:<asked ms>`): one going to a cloud session stays open until citadel-cloud
 * says it started and ended; one handed to citadel-heavy (a machine, GitHub, perigee) or a Grunt ends at once, `left`,
 * since that run books its own row.
 */
export function stepRow(a: { key: string; scheme: number; ticket: number; number: number | null; person: number | null; what: string; at: number }, place: StepPlace, wait: string | null): BookRow {
  const row: BookRow = { kind: 'cloud-step', key: a.key, project_id: a.scheme, ticket_id: a.ticket, person_id: a.person, asker: a.number === null ? null : `#${a.number}`, label: a.what, place: STEP_PLACE[place], machine_id: null, asked_at: a.at, size: 1 };
  return place === 'cloud' ? { ...row, wait_why: wait ?? 'starting a cloud session' } : { ...row, wait_why: wait, ended_at: a.at, outcome: 'left' };
}

const PLACES = new Set<unknown>(['machine', 'github', 'cloud', 'home']);
const FROM_WORDS: Record<StepPlace, string> = { cloud: 'a cloud session', machine: 'a machine', github: "GitHub's runners", home: "perigee's slot" };

/** A run's record from the request, or why it can't be read. */
function readRan(r: unknown): StepRan | string {
  const o = (r ?? {}) as Record<string, unknown>;
  if (o.place !== null && !PLACES.has(o.place)) return 'ran.place is machine, github, cloud, home or null';
  if (o.from !== null && !PLACES.has(o.from)) return 'ran.from is a place or null';
  // A turn pinned to an older citadel-cloud sends none.
  if (o.why !== undefined && o.why !== null && typeof o.why !== 'string') return 'ran.why is words or null';
  if (!Number.isInteger(o.seconds) || (o.seconds as number) < 0 || (o.seconds as number) > 86_400) return 'ran.seconds is whole seconds, at most a day';
  if (o.cost !== null && (typeof o.cost !== 'number' || !Number.isFinite(o.cost) || o.cost < 0 || o.cost > 1000)) return 'ran.cost is dollars or null';
  if (typeof o.what !== 'string' || !o.what.trim() || o.what.length > 200) return 'ran.what is the command, at most 200 characters';
  return { place: o.place as StepPlace | null, from: o.from as StepPlace | null, why: o.why ? (o.why as string).slice(0, 300) : null, seconds: o.seconds as number, cost: o.cost as number | null, what: o.what };
}

/**
 * A step's news from citadel-cloud, as its row's: it started, or it ended with a code (0 done, else `exit N`, as the
 * history's). An end with `ran` is the whole run's record (#2667), which every run sends wherever it ran: its row is
 * reopened first, so a step's row the ask ended at once as `left` (handed to citadel-heavy) says how the run went.
 * The fallback, why it isn't in the cloud and the usage estimate ride in its label, in words; the books have no column for them. A step that ran
 * nowhere (a brief left for a Grunt) is `other`, not the place it was booked for.
 */
export function stepNews(key: string, b: unknown, now: number): BookRow | string {
  const o = (b ?? {}) as Record<string, unknown>;
  if (o.state === 'started') return { kind: 'cloud-step', key, started_at: now };
  if (o.state !== 'ended') return 'state is started or ended';
  if (!Number.isInteger(o.code) || (o.code as number) < 0 || (o.code as number) > 255) return 'code is its exit code';
  const end: BookRow = { kind: 'cloud-step', key, ended_at: now, outcome: o.code === 0 ? 'done' : `exit ${o.code}` };
  if (o.ran === undefined) return end;
  const ran = readRan(o.ran);
  if (typeof ran === 'string') return ran;
  const label = [
    ran.what,
    ran.from ? `fell back from ${FROM_WORDS[ran.from]}${ran.why ? `: ${ran.why}` : ''}` : ran.why ? `not sent to the cloud: ${ran.why}` : null,
    ran.place === null ? 'not run: a Grunt takes it' : null,
    o.code === 75 ? 'finished as a minion job' : null,
    ran.cost !== null ? `about $${ran.cost.toFixed(2)} of plan usage` : null,
  ];
  return { ...end, reopen: true, place: ran.place === null ? 'other' : STEP_PLACE[ran.place], started_at: now - ran.seconds * 1000, label: label.filter(Boolean).join(' · ') };
}
