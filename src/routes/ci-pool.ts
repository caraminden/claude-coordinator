// The runner pool (Build 11, src/runner-pool.ts): GET /api/ci/pool, read by the CI page beside /api/ci and by the Machines
// page. Every scheme's CI jobs are the pool's: the per-scheme switch and the parked old runners retired in P7 (#2426).
import { HttpError, json, type Route } from '../http.ts';
import { managesMachine } from '../access.ts';
import { lowDisk } from '../runner-pool.ts';
import { machineOff } from '../machine-fit.ts';

export const ciPoolRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/ci/pool',
    who: ['person'],
    refuse: 'Only people read the runner pool',
    // The jobs of the schemes they can see, each with its place in the whole line; the room and what runs there of each
    // machine their Machines page shows (their own; an admin's all), another scheme's job by its size only. Null with no pool.
    handler: ({ res, app, session }) => {
      const pool = app.pool?.view();
      if (!pool) return json(res, 200, null);
      const sees = (id: number) => app.store.canSee(session, id);
      json(res, 200, {
        ...pool,
        // GitHub's lists behind, or its queue down, for the CI page's banner (#2638).
        github: app.poolBackup?.view() ?? null,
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
            // Its disk (friends' PCs F3) holds it too when neither does. Online is the pool's last pass, in machineOff's words.
            const off = use ? (machineOff({ removing: !!app.machineCopies?.removing(m.id), links: { runner: m.off !== 'is offline' }, use }, 'ci') ?? lowDisk(m.disk?.free)) : m.off;
            return { ...m, use, off, running: m.running.map((r) => (sees(r.scheme) ? r : { ...r, repo: '', scheme: 0, name: "another scheme's job", measured: null })) };
          }),
      });
    },
  },
  // tools/land/common.sh pool_room, from the ship scripts (no Citadel token): whether the repo is a scheme's, and how many
  // machines could take a job with the label and how many run none, which they read in place of GitHub's runners with it.
  // Only numbers. pooled false (no scheme has the repo): count GitHub's.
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
