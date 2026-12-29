// GET /api/attention (#2352): the items that need a person, are stuck or are moving in every scheme the viewer can see
// (or ?scheme=<id>), and each scheme's one verdict, gathered here from the readers the pages already use; the sorting
// is src/attention.ts's.
import { managesMachine } from '../access.ts';
import { attention, type Facts } from '../attention.ts';
import { front, HttpError, json, type Route } from '../http.ts';
import { pausedRoles, pausedUntil } from '../machine-pause.ts';
import { ROLE_NAMES } from '../machine-roles.ts';
import { orLast } from '../last-known.ts';
import { nothingTicked } from '../machine-notices.ts';
import { CITADEL_TARGET } from '../releases.ts';
import { type Run, turnsFailure } from '../role-setup.ts';
import { signInTrouble } from '../worker-join.ts';

/** How a Pause all reads in the strip: its end too, when it has one (#3035). */
const withAll = (p: ReturnType<typeof pausedUntil>) => (p?.until ? `with Pause all, ${p.words}` : 'with Pause all');

type Ctx = Parameters<Route['handler']>[0];

/** Each person's last Status read, for when the next one fails. */
const lastStatus = new Map<string, { at: number; full: Facts['status'] }>();
/** A slow read gets the last verdicts instead while they are this fresh (src/last-known.ts): a reader builds the whole Status page for them. */
const STATUS_RECENT_MS = 2 * 60_000;

/** The viewer's Status verdicts, each on its scheme. Builds the whole Status page, so behind the front thread only a reader runs it (#2881). */
async function verdicts({ app, session }: Pick<Ctx, 'app' | 'session'>): Promise<Facts['status']> {
  const { store } = app;
  // Citadel-only (every-scheme §1, CITADEL_TARGET): the server's own Status verdict sits on the scheme that ships it.
  const server = app.releases.view(() => true).find((s) => s.targets.some((tv) => tv.target.id === CITADEL_TARGET))?.projectId ?? null;
  // The viewer's whole scope, as /api/status reads it: Status caches its read by key, so a narrower one would leave schemes out of theirs.
  const st = await app.status?.read({ canSee: (id) => store.canSee(session, id), admin: !!session.admin, key: String(session.uid) });
  // The tiles an open minion is on (#1273's looks): their readings move by themselves.
  const fixing = (v: { tiles: string[] }, looks: Record<string, { minion: { closed: boolean } | null }>) => v.tiles.filter((k) => looks[k]?.minion && !looks[k].minion.closed);
  const full: Facts['status'] = [];
  if (st && server !== null && store.canSee(session, server)) full.push({ scheme: server, name: 'Citadel', target: 'citadel', verdict: st.citadel.verdict, fixing: fixing(st.citadel.verdict, st.citadel.looks) });
  for (const a of st?.apps ?? []) if (a.scheme !== null) full.push({ scheme: a.scheme, name: a.title, target: `app:${a.name}`, verdict: a.verdict, fixing: fixing(a.verdict, a.looks) });
  return full;
}

/** Null when the Status verdicts can't be read and this person has no last ones. */
async function facts({ app, session, req }: Pick<Ctx, 'app' | 'session' | 'req'>, only: number | null): Promise<Facts | null> {
  const { store } = app;
  const now = Date.now();
  const canSee = (id: number) => store.canSee(session, id) && (only === null || id === only);
  const schemes = store
    .listProjects()
    .filter((p) => canSee(p.id))
    .map((p) => ({ id: p.id, name: p.name }));

  const views = app.releases.view(canSee);
  const releases = views.flatMap((s) => s.targets.map((tv) => ({ target: tv.target, next: tv.next })));
  const ci = (app.ciHealth?.snapshot(canSee) ?? []).map((s) => ({ scheme: s.id, problems: s.problems }));

  const who = String(session.uid ?? session.name);
  const last = lastStatus.get(who);
  let full: Facts['status'];
  try {
    const read = (front.on ? app.readerVerdicts!(req.headers.cookie) : verdicts({ app, session })).then((v) => (lastStatus.set(who, { at: Date.now(), full: v }), v));
    full = await orLast(read, last && now - last.at < STATUS_RECENT_MS ? last.full : undefined);
  } catch {
    // Status's read failing keeps this person's last one, as its pill kept its last colour, rather than reading all clear.
    if (!last) return null;
    full = last.full;
  }
  const status = full.filter((s) => canSee(s.scheme));

  const pool = app.pool?.view();
  const pauses: Facts['pauses'] = [];
  const machines: Facts['machines'] = [];
  const signIns: Facts['signIns'] = [];
  for (const m of store.listMachines()) {
    const roles = store.machineRoles(m.id);
    const lent = roles.find((r) => r.role === 'ci')?.projects ?? [];
    const use = app.ownerBusy?.use(m.id) ?? pool?.machines.find((x) => x.id === m.id)?.use ?? null;
    const manages = managesMachine(session, m);
    if (use?.pause) pauses.push({ machine: m.id, name: m.name, by: use.pause.by ?? null, words: use.pause.words, kind: 'ci', schemes: lent, manages });
    else if (pausedRoles(store, m.id)?.includes('ci')) pauses.push({ machine: m.id, name: m.name, by: null, words: withAll(pausedUntil(store, m.id)), kind: 'all', schemes: lent, manages });
    const { blocks } = app.machines.demand(m);
    for (const r of roles) {
      const run = r.setup?.run as Run | undefined;
      const why = r.role === 'turns' ? turnsFailure(run ?? null) : null;
      const failed = r.on && (r.role === 'turns' ? why !== null : run?.ok === false && !run.interrupted && !nothingTicked(r));
      // A Set up running now replaced the failed run: the item stays, moving, until it ends.
      const setting = r.on && !!run && (run.kind === 'setup' || r.role === 'turns') && !run.done;
      // Set up runs installers on that PC, so only its owner may press it (src/role-setup.ts start), admins included.
      const setsUp = m.owner_id !== null && m.owner_id === session.uid;
      if (failed || blocks.includes(r.role)) machines.push({ machine: m.id, name: m.name, role: r.role, roleName: ROLE_NAMES[r.role], schemes: r.projects, blocks: blocks.includes(r.role), failed, setting, manages: setsUp, run: run?.id || null, why });
    }
    // The viewer's own worker with a sign-in to make (signInTrouble): what public/machine-worker-row.js workerState checks first stays its own.
    const w = m.owner_id !== null && m.owner_id === session.uid ? app.machines.workers?.view(m) : null;
    const before = !w?.on || !w.here || w.twice || !w.image || w.image.state === 'failed' || w.image.state === 'building' || w.full || !!w.claude_wanted;
    const trouble = w && !before ? signInTrouble(w) : null;
    if (trouble) signIns.push({ machine: m.id, name: m.name, schemes: roles.find((r) => r.role === 'turns')?.projects ?? [], ...trouble });
  }
  // A job is a pause's only when no machine lending its scheme CI is free of one (a busy or full one frees by itself).
  const lenders = (scheme: number) => store.listMachines().filter((m) => store.machineRoles(m.id).some((r) => r.role === 'ci' && r.projects.includes(scheme)));
  const paused = new Set(pauses.map((p) => p.machine));
  const waiting = (pool?.line ?? [])
    .filter((j) => j.pool && j.machine === null && !j.starting)
    .map((j) => {
      const by = lenders(j.scheme);
      const free = by.some((m) => !paused.has(m.id) && !pool?.machines.find((x) => x.id === m.id)?.off);
      return { scheme: j.scheme, since: j.since, ship: j.ship, heldBy: free ? [] : by.filter((m) => paused.has(m.id)).map((m) => m.id) };
    });

  // A failed ship try of the last 12 hours that hasn't shipped, been tried again or closed (as public/releases.js's releaseTrouble read it before #2353).
  const failedTries = views.flatMap((s) =>
    s.targets.flatMap((tv) =>
      tv.recent.flatMap((r) => {
        const next = r.failure?.next;
        if (!r.failure || (next?.kind !== 'fixing' && next?.kind !== 'idle') || now - (r.started ?? 0) >= 12 * 3_600_000) return [];
        const c = r.changes[0];
        return [{ scheme: s.projectId, target: tv.target.id, minion: c?.number ?? null, title: c?.title ?? tv.target.name, kind: r.failure.kind, at: r.started ?? now, fixing: next.kind === 'fixing' }];
      }),
    ),
  );

  return { schemes, releases, ci, status, pauses, waiting, failedTries, machines, signIns, now };
}

export const attentionRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/attention',
    who: ['person'],
    refuse: 'Only people read what needs them',
    handler: async ({ req, res, url, app, session }) => {
      const raw = url.searchParams.get('scheme');
      const only = raw === null ? null : Number(raw);
      if (only !== null && (!Number.isSafeInteger(only) || !app.store.getProject(only) || !app.store.canSee(session, only))) throw new HttpError(404, 'No such scheme');
      const f = await facts({ app, session, req }, only);
      // Never "all clear" from a read that failed: the page asks again (public/base.js).
      if (!f) return json(res, 503, { error: 'The Status verdicts are not ready: try again in a moment', retry: true });
      json(res, 200, { ...attention(f), now: Date.now() });
    },
  },
  // What the route above asks a reader thread for. One a reader hands back is refused here, never built on the main thread.
  {
    method: 'GET',
    path: '/api/status/verdicts',
    who: ['person'],
    refuse: 'Only people read what needs them',
    handler: async ({ res, app, session }) => {
      if (front.on) throw new HttpError(503, 'A reader thread answers this one: try again in a moment', true);
      json(res, 200, await verdicts({ app, session }));
    },
  },
];
