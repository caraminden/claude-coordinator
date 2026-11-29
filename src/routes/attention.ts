// GET /api/attention (#2352): the items that need a person, are stuck or are moving in every scheme the viewer can see
// (or ?scheme=<id>), and each scheme's one verdict, gathered here from the readers the pages already use; the sorting
// is src/attention.ts's.
import { managesMachine } from '../access.ts';
import { attention, type Facts } from '../attention.ts';
import { cardHref, cardWhat } from '../card-links.ts';
import { HttpError, json, type Route } from '../http.ts';
import { pausedRoles } from '../machine-pause.ts';
import { ROLE_NAMES } from '../machine-roles.ts';
import { CITADEL_TARGET } from '../releases.ts';

type Ctx = Parameters<Route['handler']>[0];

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

  const shipCards = schemes.flatMap((s) =>
    store.openCards(s.id).flatMap((e) => {
      const data = JSON.parse(e.data) as { to?: string };
      const t = store.getTicket(e.ticket_id);
      if (!t || cardWhat(e.kind as 'question', data) !== 'ship') return [];
      return [{ scheme: s.id, minion: t.kind === 'coordinator' ? null : t.number, title: t.title, href: cardHref(t, e.id), since: e.created_at, to: data.to ?? null }];
    }),
  );

  const ci = (app.ciHealth?.snapshot(canSee) ?? []).map((s) => ({
    scheme: s.id,
    problems: s.problems,
    asleep: (s.view.runners ?? []).flatMap((r) => ('asleep' in r && r.asleep ? [{ name: r.name, since: r.waitsOn?.since ?? s.view.at }] : [])),
  }));

  const status: Facts['status'] = [];
  try {
    const st = await app.status?.read({ canSee, admin: !!session.admin, key: String(session.uid) });
    const fixing = (v: { tiles: string[] }, looks: Record<string, { minion: { closed: boolean } | null }>) => v.tiles.some((k) => looks[k]?.minion && !looks[k].minion.closed);
    if (st && server !== null && canSee(server)) status.push({ scheme: server, name: 'Citadel', verdict: st.citadel.verdict, fixing: fixing(st.citadel.verdict, st.citadel.looks) });
    for (const a of st?.apps ?? []) if (a.scheme !== null) status.push({ scheme: a.scheme, name: a.title, verdict: a.verdict, fixing: fixing(a.verdict, a.looks) });
  } catch {
    // Status's read failing leaves its items out; the other pages' still count.
  }

  const pool = app.pool?.view();
  const pauses: Facts['pauses'] = [];
  const machines: Facts['machines'] = [];
  for (const m of store.listMachines()) {
    const roles = store.machineRoles(m.id);
    const lent = roles.find((r) => r.role === 'ci')?.projects ?? [];
    const use = app.ownerBusy?.use(m.id) ?? pool?.machines.find((x) => x.id === m.id)?.use ?? null;
    const manages = managesMachine(session, m);
    if (use?.pause) pauses.push({ machine: m.id, name: m.name, by: use.pause.by ?? null, words: use.pause.words, kind: 'ci', schemes: lent, manages });
    else if (pausedRoles(store, m.id)?.includes('ci')) pauses.push({ machine: m.id, name: m.name, by: null, words: 'with Pause all', kind: 'all', schemes: lent, manages });
    const { blocks } = app.machines.demand(m);
    for (const r of roles) {
      const failed = r.on && (r.setup?.run as { ok?: boolean } | undefined)?.ok === false;
      if (failed || blocks.includes(r.role)) machines.push({ machine: m.id, name: m.name, role: r.role, roleName: ROLE_NAMES[r.role], schemes: r.projects, blocks: blocks.includes(r.role), failed });
    }
  }
  const waiting = (pool?.line ?? []).filter((j) => j.pool && j.machine === null && !j.starting).map((j) => ({ scheme: j.scheme, since: j.since, ship: j.ship }));

  return { schemes, releases, shipCards, ci, status, pauses, waiting, machines, now };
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
