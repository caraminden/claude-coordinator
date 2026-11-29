// GET /api/attention (#2352): the items that need a person, are stuck or are moving in every scheme the viewer can see
// (or ?scheme=<id>), and each scheme's one verdict, gathered here from the readers the pages already use; the sorting
// is src/attention.ts's.
import { managesMachine } from '../access.ts';
import { attention, type Facts } from '../attention.ts';
import { HttpError, json, type Route } from '../http.ts';
import { pausedRoles } from '../machine-pause.ts';
import { ROLE_NAMES } from '../machine-roles.ts';
import { CITADEL_TARGET } from '../releases.ts';

type Ctx = Parameters<Route['handler']>[0];

/** Each person's last Status read, for when the next one fails. */
const lastStatus = new Map<string, Facts['status']>();

async function facts({ app, session }: Pick<Ctx, 'app' | 'session'>, only: number | null): Promise<Facts> {
  const { store } = app;
  const now = Date.now();
  const canSee = (id: number) => store.canSee(session, id) && (only === null || id === only);
  const schemes = store
    .listProjects()
    .filter((p) => canSee(p.id))
    .map((p) => ({ id: p.id, name: p.name }));

  const views = app.releases.view(canSee);
  const releases = views.flatMap((s) => s.targets.map((tv) => ({ target: tv.target, next: tv.next })));
  // Citadel-only (every-scheme §1, CITADEL_TARGET): the server's own Status verdict sits on the scheme that ships it.
  const server = app.releases.view(() => true).find((s) => s.targets.some((tv) => tv.target.id === CITADEL_TARGET))?.projectId ?? null;

  const ci = (app.ciHealth?.snapshot(canSee) ?? []).map((s) => ({
    scheme: s.id,
    problems: s.problems,
    asleep: (s.view.runners ?? []).flatMap((r) => ('asleep' in r && r.asleep ? [{ name: r.name, since: r.waitsOn?.since ?? s.view.at }] : [])),
  }));

  let full: Facts['status'] = [];
  try {
    // The viewer's whole scope, as /api/status reads it: Status caches its read by key, so a narrower one would leave schemes out of theirs.
    const st = await app.status?.read({ canSee: (id) => store.canSee(session, id), admin: !!session.admin, key: String(session.uid) });
    // The tiles an open minion is on (#1273's looks): their readings move by themselves.
    const fixing = (v: { tiles: string[] }, looks: Record<string, { minion: { closed: boolean } | null }>) => v.tiles.filter((k) => looks[k]?.minion && !looks[k].minion.closed);
    if (st && server !== null && store.canSee(session, server)) full.push({ scheme: server, name: 'Citadel', target: 'citadel', verdict: st.citadel.verdict, fixing: fixing(st.citadel.verdict, st.citadel.looks) });
    for (const a of st?.apps ?? []) if (a.scheme !== null) full.push({ scheme: a.scheme, name: a.title, target: `app:${a.name}`, verdict: a.verdict, fixing: fixing(a.verdict, a.looks) });
    lastStatus.set(String(session.uid ?? session.name), full);
  } catch {
    // Status's read failing keeps this person's last one, as its pill kept its last colour, rather than reading all clear.
    full = lastStatus.get(String(session.uid ?? session.name)) ?? [];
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
    else if (pausedRoles(store, m.id)?.includes('ci')) pauses.push({ machine: m.id, name: m.name, by: null, words: 'with Pause all', kind: 'all', schemes: lent, manages });
    const { blocks } = app.machines.demand(m);
    for (const r of roles) {
      const run = r.setup?.run as { id?: string; ok?: boolean | null; done?: number | null; kind?: string } | undefined;
      const failed = r.on && run?.ok === false;
      // A Set up running now replaced the failed run: the item stays, moving, until it ends.
      const setting = r.on && run?.kind === 'setup' && !run.done;
      // Set up runs installers on that PC, so only its owner may press it (src/role-setup.ts start), admins included.
      const setsUp = m.owner_id !== null && m.owner_id === session.uid;
      if (failed || blocks.includes(r.role)) machines.push({ machine: m.id, name: m.name, role: r.role, roleName: ROLE_NAMES[r.role], schemes: r.projects, blocks: blocks.includes(r.role), failed, setting, manages: setsUp, run: run?.id || null });
    }
    // The viewer's own worker whose row reads "Needs a Claude sign-in": what public/machine-worker-row.js workerState checks first stays its own.
    const w = m.owner_id !== null && m.owner_id === session.uid ? app.machines.workers?.view(m) : null;
    const before = !w?.on || !w.here || w.twice || !w.image || w.image.state === 'failed' || w.image.state === 'building' || w.full || !!w.claude_wanted;
    if (w && !before && (w.signed_in === false || (w.accounts?.length && !w.accounts.some((a) => a.there === 'in')))) signIns.push({ machine: m.id, name: m.name, schemes: roles.find((r) => r.role === 'turns')?.projects ?? [] });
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
    handler: async ({ res, url, app, session }) => {
      const raw = url.searchParams.get('scheme');
      const only = raw === null ? null : Number(raw);
      if (only !== null && (!Number.isSafeInteger(only) || !app.store.getProject(only) || !app.store.canSee(session, only))) throw new HttpError(404, 'No such scheme');
      json(res, 200, { ...attention(await facts({ app, session }, only)), now: Date.now() });
    },
  },
];
