// The runner pool (Build 11, src/runner-pool.ts): GET /api/ci/pool, read by the CI page beside /api/ci and by the Machines
// page; PATCH /api/projects/:project/ci-pool, the per-scheme switch between the pool and standing runners (P3).
import { HttpError, json, readJson, type Route } from '../http.ts';
import { managesMachine } from '../access.ts';
import { lowDisk, poolKey, poolOn } from '../runner-pool.ts';
import { offWords } from '../owner-busy.ts';

export const ciPoolRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/ci/pool',
    who: ['person'],
    refuse: 'Only people read the runner pool',
    // The jobs of the schemes they can see, each with its place in the whole line; the room and what runs there of each
    // machine their Machines page shows (their own; an admin's all), another scheme's job by its size only; the schemes they
    // see that are on the pool. Null with no pool.
    handler: ({ res, app, session }) => {
      const pool = app.pool?.view();
      if (!pool) return json(res, 200, null);
      const sees = (id: number) => app.store.canSee(session, id);
      json(res, 200, {
        ...pool,
        line: pool.line.filter((j) => sees(j.scheme)),
        total: pool.line.length,
        machines: pool.machines
          .filter((m) => {
            const row = app.store.getMachine(m.id);
            return !!row && managesMachine(session, row);
          })
          .map((m) => {
            // A Pause or "Run CI anyway" since the pool's last pass shows at once, not after the next one (P4).
            const use = m.use && app.ownerBusy ? app.ownerBusy.use(m.id) : m.use;
            // Its disk (friends' PCs F3) holds it too when neither does.
            const off = use && m.off !== 'is offline' ? (offWords(use) ?? lowDisk(m.disk?.free)) : m.off;
            return { ...m, use, off, running: m.running.map((r) => (sees(r.scheme) ? r : { ...r, repo: '', scheme: 0, name: "another scheme's job", measured: null })) };
          }),
        pooled: app.store
          .listProjects()
          .filter((p) => sees(p.id) && poolOn(app.store, p.id))
          .map((p) => p.id),
        // Each scheme's parked old runners while its move is on trial (P6): how many, kept or not, and what GitHub last refused.
        parked: app.store.listProjects().flatMap((p) => {
          const s = sees(p.id) ? app.park?.state(p.id) : null;
          const waiting = s?.runners.filter((r) => !r.done).length ?? 0;
          return s ? [{ scheme: p.id, runners: s.runners.length - waiting, waiting, kept: !!s.kept, ready: !!s.passed && !waiting, error: s.error ?? null }] : [];
        }),
      });
    },
  },
  {
    // Any member flips it, as any scheme setting (#621). On: the pool starts the scheme's jobs and its standing runners are
    // parked by label, still installed (src/runner-park.ts, P6); off: their labels go back and they take its jobs again at
    // once. With keep, the parked runners come off for good (src/ci-auto.ts, within its next pass). A runner already on a job finishes it.
    method: 'PATCH',
    path: '/api/projects/:project/ci-pool',
    who: ['person', 'taskmaster'],
    async handler({ req, res, app, project }) {
      // keep: the move passed, and its parked old runners come off for good (src/runner-park.ts, P6).
      const { on, keep } = await readJson(req, 1_000);
      if (typeof on !== 'boolean') throw new HttpError(400, 'on must be true (the runner pool) or false (standing runners)');
      if (keep !== undefined && keep !== true) throw new HttpError(400, 'keep must be true, or left out');
      const id = project!.id;
      if (keep) {
        if (!on || !poolOn(app.store, id)) throw new HttpError(409, `${project!.name} isn't on the runner pool, so there is no move to keep`);
        if (!app.park?.keep(id)) throw new HttpError(409, `${project!.name}'s old runners aren't all parked yet, so there is nothing to remove for good; try again in a minute`);
        console.log(`Runner pool: ${project!.name} keeps the pool; its parked runners come off`);
      } else if (on) {
        // A switch that was off parks the old runners (a trial); one already on changes nothing.
        if (!poolOn(app.store, id)) app.park?.begin(id);
        app.store.setSetting(poolKey(id), true);
      } else app.store.deleteSetting(poolKey(id));
      if (!keep) console.log(`Runner pool: ${project!.name} is now on ${on ? 'the runner pool' : 'its standing runners'}`);
      void app.park?.tick();
      json(res, 200, { on, park: app.park?.state(id) ?? null });
    },
  },
  // tools/land/common.sh pool_room, from the ship scripts (no Citadel token): whether the repo's jobs are the pool's, and how many
  // machines could take a job with the label and how many run none, which they read in place of GitHub's runners with it.
  // Only numbers. pooled false: count GitHub's.
  {
    method: 'GET',
    path: '/api/ci/pool/room',
    who: 'anyone',
    handler({ res, app, url }) {
      const repo = url.searchParams.get('repo') ?? '';
      const label = url.searchParams.get('label') ?? '';
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[\w.-]{1,100}$/.test(label)) throw new HttpError(400, 'Send ?repo=owner/name&label=<runner label>');
      const room = app.pool?.room(repo, label) ?? null;
      json(res, 200, room ? { pooled: true, ...room } : { pooled: false });
    },
  },
];
