// The worker pool (#1868, src/turn-line.ts) as the Status page's Workers tile reads and sets it: its size, the pause and
// the limits Auto steers by (#1892, src/turn-limits.ts). Any person, admin or not: the pool is all of Citadel's. A connected
// machine's own size and limits (Build 7 T4) are its owner's or an admin's. And where one minion's turns run (src/runs-on.ts).
import { ANYWHERE, HOME } from '../runs-on.ts';
import type { Session } from '../auth.ts';
import type { Ticket } from '../db.ts';
import { HttpError, json, readJson, type App, type Route } from '../http.ts';
import { checkNeeds, MINION_NEEDS, ownNeeds, SCHEME_NEEDS, schemeSet, setOwnNeeds, setSchemeNeeds } from '../machine-needs.ts';
import { POOLED_WINDOWS } from '../machine-pick.ts';
import { namedTools } from '../turn-tools.ts';
import { cores } from '../host-signals.ts';
import { BUSY_SHARE } from '../pressure.ts';
import { DEFAULT_LIMITS, LIMIT_INFO, MACHINE_LIMITS, type LimitKey } from '../turn-limits.ts';

const SIZE_MAX = 50;
const WEEK_MS = 7 * 24 * 3_600_000;

/** Each limit with its default, who changed it and when, and, at perigee, for the pressure and memory lines how often the last 7 days crossed it. */
function limitRows({ runner, store }: Pick<App, 'runner' | 'store'>, place = 0) {
  const now = runner.turnLine.limits(place);
  const saved = runner.turnLine.savedLimits(place);
  const lines = (share: 'cpu' | 'mem' | 'free') => LIMIT_INFO.filter((i) => i.share === share);
  // A week of samples, perigee's alone.
  const crossed = place
    ? null
    : store.hostCrossings(
        Date.now() - WEEK_MS,
        lines('cpu').map((i) => now[i.key]),
        lines('mem').map((i) => now[i.key]),
        lines('free').map((i) => now[i.key]),
        cores() * BUSY_SHARE,
      );
  const at = (share: 'cpu' | 'mem' | 'free', key: LimitKey) => (crossed?.[share][lines(share).findIndex((i) => i.key === key)] ?? 0) / (crossed?.total || 1);
  // How long a wait may hold a worker is the server's own; a machine has no say in it.
  return LIMIT_INFO.filter(({ key }) => !place || key !== 'waitHold').map(({ key, label, unit, lo, hi, share }) => ({
    key,
    // Only perigee knows its cores in use (#2988).
    label: share === 'cpu' && !place ? `${label} (counts if cores are busy)` : label,
    unit,
    lo,
    hi,
    value: now[key],
    default: (place ? MACHINE_LIMITS : DEFAULT_LIMITS)[key],
    ...(saved.by[key] && saved.values[key] !== undefined ? { by: saved.by[key].by, at: saved.by[key].at } : {}),
    ...(share && crossed?.total ? { share: Math.round(at(share, key) * 1000) / 10 } : {}),
  }));
}

/** The waits handed to the server that ended in the last 7 days (#1890): how many, how long the middle one ran, and how many woke a cold minion. */
function waitsEnded(jobs: ReturnType<App['minionJobs']['stats']>) {
  if (!jobs.length) return { count: 0, median: null, woken: 0, cold: 0 };
  const ms = jobs.map((j) => j.ms).sort((a, b) => a - b);
  const woken = jobs.filter((j) => j.cold !== null);
  return { count: jobs.length, median: ms[Math.floor(ms.length / 2)], woken: woken.length, cold: woken.filter((j) => j.cold).length };
}

/** A PC's owner alone sets how much of it minions get (the page Josh picked from: "theirs alone to set"). */
const mine = (session: Session, owner: number) => session.uid === owner;

function tile(app: Pick<App, 'runner' | 'store' | 'minionJobs' | 'heavyNow' | 'bookedNow'>, session: Session) {
  const { people, machines, ...rest } = app.runner.turnLine.summary();
  const places = machines.map(({ owner, ...m }) => ({ ...m, owner: app.store.getUser(owner)?.name ?? null, mine: mine(session, owner), limits: limitRows(app, m.id) }));
  const { min, max } = app.runner.turnLine.limits();
  return {
    ...rest,
    heavy: app.heavyNow?.(
      (id) => app.store.canSee(session, id),
      (id) => !!session.admin || app.store.getMachine(id)?.owner_id === session.uid,
    ) ?? { home: [], machines: [] },
    booked: app.bookedNow?.((id) => app.store.canSee(session, id)) ?? { machines: [] },
    machines: places,
    min,
    max,
    limits: limitRows(app),
    waits: waitsEnded(app.minionJobs.stats()),
    people: people.map(({ person, ...p }) => ({ name: app.store.getUser(person)?.name ?? 'Automatic', ...p })),
  };
}

export const workerRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/workers',
    who: ['person'],
    handler: ({ res, app, session }) => json(res, 200, tile(app, session)),
  },
  {
    method: 'PUT',
    path: '/api/workers',
    who: ['person'],
    handler: async ({ req, res, app, session }) => {
      const body: unknown = await readJson(req);
      const { size, pause, limits, place = 0 } = (body ?? {}) as { size?: unknown; pause?: unknown; limits?: unknown; place?: unknown };
      // One at a time: a wider pool with a pause would start turns on the way to the pause.
      if ([size, pause, limits].filter((x) => x !== undefined).length !== 1) throw new HttpError(400, 'size, pause or limits is needed, one of them');
      if (size !== undefined && size !== null && !(Number.isInteger(size) && Number(size) >= 1 && Number(size) <= SIZE_MAX)) throw new HttpError(400, `size is a whole number from 1 to ${SIZE_MAX}, or null for Auto`);
      if (pause !== undefined && pause !== true && pause !== false && pause !== 'stop') throw new HttpError(400, "pause is true, 'stop' or false");
      const line = app.runner.turnLine;
      const machine = place === 0 ? null : app.runner.pools?.machines().find((m) => m.id === place);
      if (machine === undefined) throw new HttpError(404, 'That machine runs no minion turns now');
      if (machine && pause !== undefined) throw new HttpError(400, 'The pause is for every place');
      if (machine && !mine(session, machine.owner)) throw new HttpError(403, `Only ${app.store.getUser(machine.owner)?.name ?? 'its owner'} sets ${machine.name}'s workers`);
      if (machine && Number(size) > machine.cap) throw new HttpError(400, `${machine.name} takes at most ${machine.cap} turns at once`);
      const at = machine?.id ?? 0;
      if (limits !== undefined) {
        const keys = new Set<string>(LIMIT_INFO.map((i) => i.key));
        if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new HttpError(400, 'limits is an object of limit names to a number, or null for the default');
        for (const [k, v] of Object.entries(limits)) {
          if (!keys.has(k)) throw new HttpError(400, `${k} is not a limit`);
          if (v !== null && typeof v !== 'number') throw new HttpError(400, `${k} is a number, or null for the default`);
        }
        try {
          line.setLimits(limits as Partial<Record<LimitKey, number | null>>, session.name, Date.now(), at);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
      }
      if (size !== undefined) line.setSize(size === null ? null : Number(size), session.name, at);
      if (pause !== undefined) line.setPause(pause, session.name);
      return json(res, 200, tile(app, session));
    },
  },
  {
    // Where its turns run, and what this person could pick: their own machines, each with why it can't be picked now.
    method: 'GET',
    path: '/api/tickets/:ticket/runs-on',
    who: ['person'],
    handler: ({ res, app, session, ticket }) =>
      json(res, 200, {
        runs_on: app.runner.runsOn.view(ticket.id),
        machines: app.runner.pools?.choices(ticket.project_id, session.uid ?? null) ?? [],
        // Its needs (its scheme's, then its own) and each place's answer, for the dialog's list (machine needs N2).
        needs: needsView(app, ticket),
      }),
  },
  {
    // { on }: 'anywhere', 'perigee' or a machine's name.
    method: 'PUT',
    path: '/api/tickets/:ticket/runs-on',
    who: ['person'],
    refuse: "Only people change where a minion runs; a new minion's is create_ticket's runs_on",
    async handler({ req, res, app, session, ticket }) {
      if (ticket.kind === 'coordinator') throw new HttpError(400, 'A Taskmaster always runs at perigee');
      const on = runsOnPick(app, ticket.project_id, ((await readJson(req)) as { on?: unknown } | null)?.on, session.uid ?? null);
      app.runner.runsOn.set(ticket.id, on, session.name);
      return json(res, 200, { runs_on: app.runner.runsOn.view(ticket.id) });
    },
  },
  {
    // The scheme's Machine needs (machine needs N2, spec section 6): those found from its repo, and the list people or the Taskmaster set.
    method: 'GET',
    path: '/api/projects/:project/machine-needs',
    who: ['person', 'taskmaster', 'minion'],
    handler: ({ res, app, project }) => json(res, 200, schemeNeedsView(app, project.id)),
  },
  {
    // { needs }: the set list, replaced; null or [] for none. From each minion's next turn.
    method: 'PUT',
    path: '/api/projects/:project/machine-needs',
    who: ['person', 'taskmaster'],
    refuse: "Only people and the Taskmaster set a scheme's machine needs",
    async handler({ req, res, app, session, project }) {
      const body = (await readJson(req)) as { needs?: unknown } | null;
      // Only a named null or [] clears: a body without needs (a typo) is no wipe.
      if (!body || !('needs' in body)) throw new HttpError(400, 'Pass needs: the whole list, or null for none');
      const r = checkNeeds(body.needs ?? [], SCHEME_NEEDS);
      if ('error' in r) throw new HttpError(400, r.error);
      const was = schemeSet(app.store, project.id);
      setSchemeNeeds(app.store, project.id, r.needs);
      app.runner.needs?.changed();
      const tm = app.store.getOverlord(project.id);
      if (tm && was.join('\n') !== r.needs.join('\n')) app.runner.emit(tm.id, 'note', { everyone: true, text: `${session.name} set the scheme's machine needs to ${r.needs.length ? r.needs.join(', ') : 'none'}; they apply from each minion's next turn.` });
      return json(res, 200, schemeNeedsView(app, project.id));
    },
  },
  {
    // The minion's own need tool (machine needs N2, spec section 8): { needs, on, carry_on }. Needs are added for its next
    // turns; `on` is a Runs on pick among its owner's machines; by default one carry-on turn is queued behind this one.
    method: 'POST',
    path: '/api/tickets/:ticket/needs',
    who: ['self'],
    refuse: "Only the minion itself says what it needs this way; the Taskmaster uses update_ticket's needs, people the Runs on dialog",
    async handler({ req, res, app, ticket }) {
      if (ticket.kind === 'coordinator') throw new HttpError(400, 'A Taskmaster always runs at perigee');
      const body = ((await readJson(req)) ?? {}) as { needs?: unknown; on?: unknown; carry_on?: unknown };
      if (body.needs == null && body.on == null) throw new HttpError(400, 'Pass needs (what its turns need), on (anywhere, perigee or a machine), or both');
      const add = needsPick(body.needs ?? null)!;
      const needs = needsPick([...ownNeeds(app.store, ticket.id), ...add])!;
      // Checked as the minion's owner (spec section 8): only their own machines, lent to this scheme for turns.
      const on = body.on == null ? undefined : runsOnPick(app, ticket.project_id, body.on, app.store.minionOwner(ticket) ?? null);
      if (!add.length && on === undefined) throw new HttpError(400, 'needs adds to what its turns need, so it lists at least one; the Taskmaster takes needs off with update_ticket');
      const who = `#${ticket.number}`;
      if (on !== undefined) app.runner.runsOn.set(ticket.id, on, who);
      if (add.length) setMinionNeeds(app, ticket.id, needs, who);
      const where = on ? `on ${on.name}` : on === null && !add.length ? 'anywhere' : `where ${needs.join(', ')} ${needs.length === 1 ? 'is' : 'are'}`;
      const carry = body.carry_on !== false;
      if (carry) app.runner.send(ticket.id, 'System', `Carry on: your turns now run ${where}. This turn is the one your need call queued, with your session: pick up where you left off.`);
      return json(res, 200, { needs, runs_on: app.runner.runsOn.view(ticket.id), where: whereLine(app, ticket), carry_on: carry });
    },
  },
];

/** A scheme's needs: `set` by people or the Taskmaster, `found` from its repo (a mise.toml's mise), null while its repo is still read. */
function schemeNeedsView(app: Pick<App, 'store' | 'runner'>, projectId: number) {
  const set = schemeSet(app.store, projectId);
  const all = app.runner.needs?.of({ project_id: projectId }) ?? null;
  return { set, found: all && all.filter((n) => !set.includes(n)) };
}

/** A minion's needs (its scheme's, then its own) and each place's answer, for the Runs on dialog. */
function needsView(app: Pick<App, 'store' | 'runner'>, ticket: { id: number; project_id: number }) {
  const all = app.runner.needs?.of(ticket) ?? [];
  const w = all.length ? app.runner.whereMet(ticket.id) : null;
  return { all, own: ownNeeds(app.store, ticket.id), where: w?.text ?? null, places: w?.places ?? [] };
}

/** A minion's own needs from a body: checked, [] for null (none), undefined when left out. */
export function needsPick(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (v === null) return [];
  const r = checkNeeds(v, MINION_NEEDS);
  if ('error' in r) throw new HttpError(400, r.error);
  return r.needs;
}

/** A brief's `Machine needs: cargo, ~/data` line, as given (`none` for none), or undefined with no such line (spec section 6). */
export function briefNeeds(text: string): string[] | undefined {
  const m = /^[ \t>*-]*\**Machine needs\**:\**[ \t]*(.*)$/im.exec(text);
  if (!m) return undefined;
  const items = m[1]
    .replace(/[`*]/g, '')
    .split(',')
    .map((n) =>
      n
        .trim()
        .replace(/[.;:!)]+$/, '')
        .trim(),
    )
    .filter(Boolean);
  return items.length === 1 && /^(none|nothing)$/i.test(items[0]!) ? [] : items;
}

/** Set a minion's own needs (checked first, needsPick): `windows` switches its scheme's lent Windows tools on for it (spec section 5). */
export function setMinionNeeds(app: Pick<App, 'store' | 'runner'>, ticketId: number, needs: string[], who: string) {
  const { store, runner } = app;
  const was = ownNeeds(store, ticketId);
  setOwnNeeds(store, ticketId, needs);
  const named = namedTools(store.getTicket(ticketId)?.machines);
  if (needs.includes(POOLED_WINDOWS) && !named.includes(POOLED_WINDOWS)) store.updateTicket(ticketId, { machines: [...named, POOLED_WINDOWS].join('\n') });
  runner.needs?.changed();
  if (was.join('\n') !== needs.join('\n')) runner.emit(ticketId, 'note', { text: needs.length ? `${who} set this minion's machine needs: ${needs.join(', ')}.` : `${who} took this minion's machine needs off.` });
}

/** Where a minion's turns can go, for the reply of the call that declared or moved it (spec section 7's wording); null with no needs. */
export function whereLine(app: Pick<App, 'runner'>, ticket: { id: number; project_id: number }): string | null {
  const all = app.runner.needs?.of(ticket);
  const w = all?.length ? app.runner.whereMet(ticket.id) : null;
  if (!w) return null;
  const head = { now: 'a place that has them all can take its turns now', later: "a place has them all but can't take a turn now, so its turns wait for it", none: 'no place that may run its turns has them all yet: it waits until one does' }[w.met];
  return `Its turns need ${all!.join(', ')}: ${head}. Place by place: ${w.text}.`;
}

/**
 * update_ticket's needs and runs_on (machine needs N2, spec section 8), checked now and set by the function it returns,
 * which answers where its turns can go. runs_on is checked as the caller's person: a Taskmaster's, or the person's own.
 */
export function placeChange(app: Pick<App, 'store' | 'runner'>, ticket: { id: number; project_id: number; kind: string }, body: { needs?: unknown; runs_on?: unknown }, caller: Pick<Ticket, 'id' | 'kind' | 'coordinator_of' | 'person_id'> | null, session: Pick<Session, 'name' | 'uid'>): () => string[] {
  if (body.needs === undefined && body.runs_on === undefined) return () => [];
  if (ticket.kind === 'coordinator') throw new HttpError(400, 'A Taskmaster always runs at perigee: it takes no needs or runs_on');
  if (caller?.id === ticket.id) throw new HttpError(400, 'A minion says what it needs, or where it moves, with its own need tool');
  const needs = needsPick(body.needs);
  const on = body.runs_on === undefined ? undefined : body.runs_on === null ? null : runsOnPick(app, ticket.project_id, body.runs_on, caller ? taskmasterPerson(app, caller) : (session.uid ?? null));
  return () => {
    // The mark first: setting needs wakes the line, which must see the new mark.
    if (on !== undefined) app.runner.runsOn.set(ticket.id, on, session.name);
    if (needs !== undefined) setMinionNeeds(app, ticket.id, needs, session.name);
    const where = whereLine(app, ticket);
    return where ? [where] : [];
  };
}

/** Whose machines a Taskmaster may move a minion to: its own person's, or for a scheme's one Taskmaster, whom its turn runs for. */
function taskmasterPerson(app: Pick<App, 'runner'>, caller: Pick<Ticket, 'id' | 'kind' | 'coordinator_of' | 'person_id'>): number | null {
  return caller.kind === 'coordinator' ? (caller.coordinator_of ?? app.runner.placePerson(caller.id)) : caller.person_id;
}

/** A "Runs on" value as a mark to set, null for anywhere: a machine is picked by its owner alone, for a scheme it is lent to. */
export function runsOnPick(app: Pick<App, 'runner'>, projectId: number, value: unknown, person: number | null): { machine: number | null; name: string } | null {
  if (value === ANYWHERE) return null;
  if (value === HOME) return { machine: null, name: HOME };
  const machines = app.runner.pools?.choices(projectId, person) ?? [];
  const m = machines.find((x) => x.name === value);
  if (!m) throw new HttpError(400, `runs_on is ${[ANYWHERE, HOME, ...machines.map((x) => x.name)].join(', ').replace(/, ([^,]*)$/, ' or $1')}`);
  if (m.why) throw new HttpError(403, `It can't run only on ${m.name}: ${m.why}`);
  return { machine: m.id, name: m.name };
}
