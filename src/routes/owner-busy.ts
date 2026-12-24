// A machine's owner's own use, for CI (Build 11 P4, src/owner-busy.ts): the machine agent's word on what is in front of its
// person, and the card's Pause, Resume and "Run CI anyway"; its owner's manners (friends' PCs F4: lending hours, battery,
// metered, the upload cap). None of them touches a running job.
import { managesMachine } from '../access.ts';
import { HttpError, json, readJson, type Route } from '../http.ts';
import { cleanManners, FRONTS, mannersKey, mannersOf, PAUSE_FOR, type Front, type PauseFor, type Power } from '../owner-busy.ts';

/** The pool's owner-busy, or 503 in a server without one. */
const ownerBusy = (app: Parameters<Route['handler']>[0]['app']) => {
  if (!app.ownerBusy) throw new HttpError(503, 'The runner pool is not running here');
  return app.ownerBusy;
};

/** The PC's side, in routes/machines.ts's agentRoutes: on the machines' own address when it has one. */
export const ownerBusyAgentRoutes: Route[] = [
  {
    // A Windows machine agent says what is in front of its person, and its power and network (F4), every 30 seconds
    // (public/machine-agent.mjs watchFront); the answer says whether to keep the PC awake. An agent from before F4 sends front alone.
    method: 'POST',
    path: '/api/machines/front',
    who: 'machine',
    async handler({ req, res, app }) {
      const machine = app.machines.authenticate(req);
      if (!machine) throw new HttpError(401, 'Unknown machine token; make a new one in the Machines panel');
      const { front, power = null, metered = null } = await readJson(req, 1_000);
      if (!FRONTS.includes(front as Front)) throw new HttpError(400, 'front must be "game", "fullscreen", "presenting" or null');
      if (!['battery', 'ac', null].includes(power as string | null)) throw new HttpError(400, 'power must be "battery", "ac" or null');
      if (metered !== null && typeof metered !== 'boolean') throw new HttpError(400, 'metered must be true, false or null');
      json(res, 202, app.ownerBusy?.front(machine.id, front as Front, { power: power as Power, metered: metered as boolean | null }) ?? { awake: false });
    },
  },
];

export const ownerBusyRoutes: Route[] = [
  {
    // { for: "hour" | "tomorrow" | "resumed" } pauses CI there; { for: null } resumes. New jobs only: running ones finish.
    method: 'POST',
    path: '/api/machines/:machine/ci-pause',
    who: ['person'],
    refuse: 'Only people manage machines',
    async handler({ req, res, app, machine, session }) {
      if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
      const body = await readJson(req, 1_000);
      const busy = ownerBusy(app);
      if (body.for === null) {
        console.log(`Runner pool: ${session.name} resumed CI on ${machine.name}`);
        return json(res, 200, busy.resume(machine.id));
      }
      if (!PAUSE_FOR.includes(body.for as PauseFor)) throw new HttpError(400, 'for must be "hour", "tomorrow", "resumed" or null (resume)');
      const use = busy.pause(machine.id, body.for as PauseFor, session.name);
      console.log(`Runner pool: ${session.name} paused CI on ${machine.name} ${use.pause?.words}`);
      json(res, 200, use);
    },
  },
  {
    // Its owner's manners (F4): { hours?, battery?, metered?, upload_mbps?, scheduler? }, only the fields given change. New work only.
    method: 'POST',
    path: '/api/machines/:machine/manners',
    who: ['person'],
    refuse: 'Only people manage machines',
    async handler({ req, res, app, machine, session }) {
      if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
      const pc = machine.vm_of == null ? undefined : app.store.getMachine(machine.vm_of);
      if (pc) throw new HttpError(400, `${machine.name} follows ${pc.name}'s lending hours and manners: set them on ${pc.name}`);
      const body = await readJson(req, 2_000);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send the manners to change as an object');
      const next = cleanManners(mannersOf(app.store, machine.id), body as Record<string, unknown>);
      if (typeof next === 'string') throw new HttpError(400, next);
      app.store.setSetting(mannersKey(machine.id), next);
      console.log(`Machines: ${session.name} set ${machine.name}'s manners: ${JSON.stringify(next)}`);
      json(res, 200, { ...next, held: app.ownerBusy?.held(machine.id) ?? null });
    },
  },
  {
    // "Run CI anyway": this busy spell gets the usual room (or, short of memory, starts jobs again); the next one holds back again.
    method: 'POST',
    path: '/api/machines/:machine/ci-anyway',
    who: ['person'],
    refuse: 'Only people manage machines',
    handler({ res, app, machine, session }) {
      if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
      const busy = ownerBusy(app);
      if (!busy.anyway(machine.id)) throw new HttpError(409, `${machine.name} isn't busy now`);
      console.log(`Runner pool: ${session.name} runs CI on ${machine.name} anyway while it's busy`);
      json(res, 200, busy.use(machine.id));
    },
  },
];
