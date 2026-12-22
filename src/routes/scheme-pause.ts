// The scheme-wide pause (#2803): its switch, and running a schedule the pause made miss its slot.
import { HttpError, json, readJson, type Route } from '../http.ts';
import type { KitSyncState } from '../kit-sync.ts';
import { pauseScheme, resumeScheme, schemePause } from '../scheme-pause.ts';

export const schemePauseRoutes: Route[] = [
  {
    // Pause a scheme for everyone, or resume it: any member's to press. `event`: the catch-up a resume posted in the Taskmaster's chat.
    method: 'PUT',
    path: '/api/projects/:project/pause',
    who: ['person'],
    async handler({ req, res, app, session, project }) {
      const { paused } = await readJson(req);
      if (typeof paused !== 'boolean') throw new HttpError(400, 'paused must be true or false');
      const { store, runner } = app;
      const kitAt = store.getSetting<KitSyncState>('kit-sync')?.round?.at ?? null;
      const event = paused ? (pauseScheme(store, runner, project.id, session.name), null) : (resumeScheme(store, runner, project.id, session.name, kitAt)?.event ?? null);
      app.broadcast({ type: 'scheme_pause', projectId: project.id });
      app.broadcast({ type: 'schedules', projectId: project.id });
      return json(res, 200, { paused: schemePause(store, project.id), event });
    },
  },
  {
    // Run a schedule's missed slot now, from the catch-up: the scheduler takes it within half a minute, with its usual checks.
    method: 'POST',
    path: '/api/schedules/:schedule/run',
    who: ['person'],
    handler({ res, app, schedule }) {
      if (schemePause(app.store, schedule.project_id)) throw new HttpError(409, 'This scheme is paused: resume it first');
      if (schedule.paused) throw new HttpError(409, 'This schedule is paused: resume it first');
      app.store.schedules.runSoon(schedule.id);
      app.broadcast({ type: 'schedules', projectId: schedule.project_id });
      return json(res, 200, { running: schedule.id });
    },
  },
];
