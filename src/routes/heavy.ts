// Heavy jobs off the server and their room (Build 7 M6c, #2120, src/heavy-place.ts): a PC's agent, with the PC's token,
// asks before and while it runs a Windows test run (public/machine-agent.mjs); tools/heavy-ci.ts asks whether the pool
// holds a heavy job for room.
import { HttpError, json, readJson, type Route } from '../http.ts';

const KEY = /^[\w-]{1,40}$/;

// tools/heavy-ci.ts, from a turn or its job (which has no Citadel token): a heavy job Citadel holds for room keeps waiting,
// rather than going back to perigee after CITADEL_HEAVY_CI_QUEUE as one no runner is up for does. Only a yes or no. The ship
// scripts' pool_waits (#2523) ask it on the app's own address too, so routes/machines.ts serves it there as well (#2538).
export const heldRoute: Route = {
  method: 'GET',
  path: '/api/heavy/held',
  who: 'anyone',
  handler({ res, app, url }) {
    const repo = url.searchParams.get('repo') ?? '';
    const run = Number(url.searchParams.get('run'));
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(run)) throw new HttpError(400, 'Send ?repo=owner/name&run=<run id>');
    return json(res, 200, { held: app.pool?.holds(repo, run) ?? false });
  },
};

export const heavyRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/machines/heavy',
    who: 'machine',
    async handler({ req, res, app }) {
      const machine = app.machines.authenticate(req);
      if (!machine) throw new HttpError(401, 'Unknown machine token; make a new one in the Machines panel');
      const body = (await readJson(req, 2_000)) ?? {};
      if (typeof body.key !== 'string' || !KEY.test(body.key)) throw new HttpError(400, 'Send {op: ask or done, key, label?, running?}: key a job id');
      // An older server, or one that knows no room for this PC, lets it start: a run never waits on Citadel's absence.
      if (!app.heavy) return json(res, 200, { go: 'start' });
      if (body.op === 'done') {
        app.heavy.agentDone(machine.id, body.key);
        return json(res, 200, {});
      }
      if (body.op !== 'ask') throw new HttpError(400, 'op is ask or done');
      const label = typeof body.label === 'string' && body.label.length <= 100 ? body.label : 'Windows test run';
      return json(res, 200, { go: app.heavy.agentAsk(machine.id, body.key, label, body.running === true) });
    },
  },
  heldRoute,
];
