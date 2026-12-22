// The Jobs page's read (Plot 13 S2, #2433; Cara's pick, 2026-11-29, take B "By machine"): every job open in the books
// (`sched_jobs`, src/books.ts), by place, with each place's room, and one Waiting list in the order they'd start. It reads
// only: nothing here places or stops a job. Another scheme's job shows by kind and size alone.
import type { Machine, Ticket, User } from '../db.ts';
import { helpersOn } from '../cloud-flakes.ts';
import { inUse, type OwnerCount, outsideOn } from '../sched-outside.ts';
import type { SchedJob, SchedKind } from '../books.ts';
import { json, type Route } from '../http.ts';
import { managesMachine } from '../access.ts';

/** What the filters and chips call a job: Ships are a CI job or build a ship asked for; the rest go by kind. */
export type JobGroup = 'ship' | 'turn' | 'ci' | 'build' | 'gpu' | 'cloud' | 'screen';
export interface PageJob {
  id: number;
  group: JobGroup;
  /** What it is, or "another scheme's job". */
  what: string;
  /** Who asked, in words. */
  sub: string;
  /** The lane it runs in (a place key), null while it waits. */
  place: string | null;
  size: number | null;
  asked_at: number;
  started_at: number | null;
  /** Why it waits, in plain words; null running. */
  why: string | null;
  /** Past its place's size (a turn started with Start now, say). */
  over: string | null;
  /** Where a click goes: the minion, the ship's runs or the machine's card. Null: not this person's to open. */
  href: string | null;
}
export interface PlaceRoom {
  key: string;
  name: string;
  /** A short line: "6 of 16 threads busy", "off: is offline". */
  room: string;
  /** Threads the place has and the share in use, for the bar; null for a place that has no count. */
  cap: number | null;
  off: string | null;
}
export interface PageRead {
  at: number;
  places: PlaceRoom[];
  running: PageJob[];
  waiting: PageJob[];
  /** Longest wait now, ms. */
  longest: number;
}

/** Open rows older than this are a restart's leftovers, not work. */
const STALE_MS = 2 * 24 * 3_600_000;
const GROUPS: Record<SchedKind, JobGroup> = { turn: 'turn', ci: 'ci', build: 'build', gpu: 'gpu', screen: 'screen', 'cloud-step': 'cloud' };

export interface PageInput {
  now: number;
  jobs: SchedJob[];
  machines: Pick<Machine, 'id' | 'name'>[];
  /** The pool's room per machine, from the runner pool's view; a machine it doesn't list shows no count. */
  rooms: Map<number, { limit: number; used: number; off: string | null }>;
  sees: (project: number | null) => boolean;
  /** A minion's number in its scheme, for its link. */
  ticket: (id: number) => Pick<Ticket, 'number' | 'project_id'> | undefined;
  /** A scheme's name, for its Taskmaster's turns: they have no minion number. */
  scheme: (project: number) => string | undefined;
  /** Citadel's jobs on GitHub's runners per account (Plot 13 S6, src/sched-outside.ts); left out, its lane counts its rows. */
  github?: ReadonlyMap<string, OwnerCount>;
  /** The person reading, whose own cloud sessions are always a lane, and each person's name for theirs. */
  me?: number | null;
  people?: readonly Pick<User, 'id' | 'name'>[];
  /** Why no cloud session takes work now (both cloud switches off), or null. */
  cloudOff?: string | null;
}

const PLACE_NAMES: Record<string, string> = { perigee: 'perigee', github: "GitHub's runners", cloud: 'Cloud sessions', other: 'Other runners', elsewhere: 'Other machines' };

/** The machine's key in the page's lanes. */
const placeKey = (j: SchedJob, known: Set<number>) => (j.place === 'machine' && j.machine_id != null ? (known.has(j.machine_id) ? `m${j.machine_id}` : 'elsewhere') : j.place === 'cloud' && j.person_id != null ? `cloud:${j.person_id}` : (j.place ?? null));

const fmtThreads = (n: number) => `${Math.round(n * 10) / 10}`;

/** Build the page's read from the books. Waiting order: ships first, then turns by their step in a person's share, then the rest as asked. */
export function buildPage(i: PageInput): PageRead {
  // A machine the page doesn't list for this person (not theirs, or gone) folds into one lane.
  const known = new Set(i.machines.map((m) => m.id));
  const open = i.jobs.filter((j) => !j.ended_at && i.now - j.asked_at < STALE_MS);
  const name = (id: number | null) => i.machines.find((m) => m.id === id)?.name ?? 'a machine';
  const asker = (j: SchedJob) => (j.asker === 'ship' ? 'for a ship' : j.asker ? (j.asker.startsWith('#') ? `for minion ${j.asker}` : j.asker) : j.kind === 'turn' ? '' : 'automatic');
  const wordsOf = (j: SchedJob) => j.wait_why ?? 'waiting for room';
  const view = (j: SchedJob): PageJob => {
    const seen = i.sees(j.project_id);
    const group: JobGroup = j.asker === 'ship' && (j.kind === 'ci' || j.kind === 'build') ? 'ship' : GROUPS[j.kind];
    const t = j.ticket_id ? i.ticket(j.ticket_id) : undefined;
    let href: string | null = null;
    if (seen && j.project_id) href = t ? `#/p/${t.project_id}${t.number == null ? '' : `/t/${t.number}`}` : j.kind === 'ci' ? `#/p/${j.project_id}/ci/runs` : j.kind === 'build' || j.kind === 'gpu' ? `#/p/${j.project_id}/machines` : null;
    const running = j.started_at != null;
    const where = placeKey(j, known);
    return {
      id: j.id,
      group,
      what: seen ? (j.label ?? (j.kind === 'turn' ? (!t ? 'A turn' : t.number != null ? `Minion #${t.number}` : `Taskmaster of ${i.scheme(t.project_id) ?? 'a scheme'}`) : 'A job')) : "another scheme's job",
      sub: seen ? asker(j) : '',
      place: running ? where : null,
      size: j.cores ?? j.size,
      asked_at: j.asked_at,
      started_at: j.started_at,
      why: running ? null : wordsOf(j),
      over: j.over,
      href,
    };
  };
  const all = open.filter((j) => !j.exempt || j.started_at != null).map(view);
  const running = all.filter((j) => j.started_at != null);
  const rank = (j: PageJob, row: SchedJob | undefined) => (j.group === 'ship' ? 0 : j.group === 'turn' ? 1 + (row?.rank ?? 2) : 4);
  const byId = new Map(open.map((j) => [j.id, j]));
  const waiting = all.filter((j) => j.started_at == null).sort((a, b) => rank(a, byId.get(a.id)) - rank(b, byId.get(b.id)) || a.asked_at - b.asked_at || a.id - b.id);

  const places: PlaceRoom[] = [{ key: 'perigee', name: PLACE_NAMES.perigee!, room: '', cap: null, off: null }];
  for (const m of i.machines) {
    const r = i.rooms.get(m.id);
    places.push({ key: `m${m.id}`, name: m.name, room: r ? (r.off ? r.off : `${fmtThreads(Math.max(0, r.limit - r.used))} of ${fmtThreads(r.limit)} threads free`) : '', cap: r?.limit ?? null, off: r?.off ?? null });
  }
  // GitHub's runners: each account's jobs against its GITHUB.jobs at once (S6), "3 of 20 jobs".
  const counts = [...(i.github ?? new Map<string, OwnerCount>())].filter(([, c]) => c.running || c.queued);
  const gh = !i.github ? '' : counts.length > 1 ? counts.map(([o, c]) => `${o}: ${inUse(c)}`).join(' · ') : inUse(counts[0]?.[1]);
  places.push({ key: 'github', name: PLACE_NAMES.github!, room: gh, cap: null, off: null });
  // Each person's cloud sessions are a place of their own, on their own login: the reader's always, anyone else's while it runs something.
  const cloudKeys = new Set([...(i.people && i.me != null ? [`cloud:${i.me}`] : []), ...running.flatMap((j) => (j.place?.startsWith('cloud:') ? [j.place] : []))]);
  const nameOf = (key: string) => i.people?.find((u) => `cloud:${u.id}` === key)?.name;
  for (const key of [...cloudKeys].sort()) places.push({ key, name: key === `cloud:${i.me}` ? 'Your cloud sessions' : `${nameOf(key) ?? 'Someone'}'s cloud sessions`, room: '', cap: null, off: i.cloudOff ?? null });
  for (const key of ['cloud', 'elsewhere', 'other']) if (running.some((j) => j.place === key) || (key === 'cloud' && !i.people)) places.push({ key, name: PLACE_NAMES[key]!, room: '', cap: null, off: null });
  // A lane with no count says what it holds.
  for (const p of places) {
    if (p.room) continue;
    const n = running.filter((j) => j.place === p.key).length;
    p.room = p.off ? `off: ${p.off}` : n ? `${n} running` : p.key === 'cloud' ? "a person's own Claude login" : p.key.startsWith('cloud:') ? `on ${p.key === `cloud:${i.me}` ? 'your' : `${nameOf(p.key) ?? 'their'}'s`} own Claude login` : '';
  }
  // A machine the pool doesn't count but that has jobs is still a lane; one with no jobs and no count is left off.
  const shown = places.filter((p) => p.cap != null || p.off || running.some((j) => j.place === p.key) || ['perigee', 'github', 'cloud'].includes(p.key) || p.key.startsWith('cloud:') || i.rooms.has(Number(p.key.slice(1))));
  return { at: i.now, places: shown, running, waiting, longest: waiting.reduce((m, j) => Math.max(m, i.now - j.asked_at), 0) };
}

export const schedJobsRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/sched/jobs',
    who: ['person'],
    refuse: 'Only people read the Jobs page',
    handler: ({ res, app, session }) => {
      const pool = app.pool?.view();
      const rooms = new Map((pool?.machines ?? []).map((m) => [m.id, { limit: m.limit, used: m.used, off: m.off }]));
      const read = buildPage({
        now: Date.now(),
        jobs: app.store.schedJobs({ since: Date.now() - STALE_MS, open: true }, 2000),
        // As the CI pool's view: a person's own machines (an admin's all); other jobs fold into "Other machines".
        machines: app.store.listMachines().filter((m) => managesMachine(session, m)),
        rooms,
        sees: (p) => p == null || app.store.canSee(session, p),
        ticket: (id) => app.store.getTicket(id),
        scheme: (id) => app.store.getProject(id)?.name,
        // Plot 13 S6: switched on, GitHub's count and each person's cloud sessions.
        ...(outsideOn(app.store)
          ? {
              github: app.outside?.counts() ?? new Map(),
              me: session.uid ?? null,
              people: app.store.listUsers().map((u) => ({ id: u.id, name: u.name })),
              cloudOff: !helpersOn(app.store) && !app.runner.cloud.on() ? 'cloud helpers and cloud sessions are switched off' : null,
            }
          : {}),
      });
      json(res, 200, read);
    },
  },
];
