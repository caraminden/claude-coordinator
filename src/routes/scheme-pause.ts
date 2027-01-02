// The scheme-wide pause (#2803): its switch, and running a schedule by hand: one whose slot the pause made miss, or any (#3246).
import { HttpError, json, readJson, type Route } from '../http.ts';
import { tellWaiting } from '../schedule-cards.ts';
import { kitRoundAt, pauseEnd, pauseScheme, resumeScheme, schemePause, setPauseEnd } from '../scheme-pause.ts';

export const schemePauseRoutes: Route[] = [
  {
    // Pause a scheme for everyone, or resume it: any member's to press. `event`: the catch-up a resume posted in the Taskmaster's chat.
    // `until`: the day a pause ends by itself ("2026-12-28"), null for none; on a scheme already paused it only moves that.
    method: 'PUT',
    path: '/api/projects/:project/pause',
    who: ['person'],
    async handler({ req, res, app, session, project }) {
      const { paused, until } = await readJson(req);
      if (typeof paused !== 'boolean') throw new HttpError(400, 'paused must be true or false');
      const end = until == null ? null : typeof until === 'string' ? pauseEnd(until) : NaN;
      if (paused && until != null && !(end! > Date.now())) throw new HttpError(400, 'Pick a day after today for the pause to end');
      const { store, runner } = app;
      let event: number | null = null;
      if (!paused) event = resumeScheme(store, runner, project.id, session.name, kitRoundAt(store))?.event ?? null;
      else if (!pauseScheme(store, runner, project.id, session.name, Date.now(), end ?? undefined) && until !== undefined) setPauseEnd(store, runner, project.id, session.name, end);
      app.broadcast({ type: 'scheme_pause', projectId: project.id });
      app.broadcast({ type: 'schedules', projectId: project.id });
      return json(res, 200, { paused: schemePause(store, project.id), event });
    },
  },
  {
    // Run a schedule's missed slot now, from the catch-up: the scheduler takes it within half a minute, with its usual checks,
    // on the presser's own login (#3255).
    // `anyway` (#2842): over an unanswered card of an earlier run, which the new run takes in.
    method: 'POST',
    path: '/api/schedules/:schedule/run',
    who: ['person'],
    async handler({ req, res, app, session, schedule }) {
      const { anyway } = req.headers['content-type'] ? await readJson(req) : {}; // the catch-up's Run now sends no body
      if (schemePause(app.store, schedule.project_id)) throw new HttpError(409, 'This scheme is paused: resume it first');
      if (schedule.paused) throw new HttpError(409, 'This schedule is paused: resume it first');
      const by = app.store.findUser('name', session.name);
      if (!by) throw new HttpError(403, 'Sign in again to run a schedule');
      if (anyway === true) app.store.schedules.runAnyway(schedule.id, by.id);
      else app.store.schedules.runSoon(schedule.id, by.id);
      tellWaiting(app, schedule.id);
      app.broadcast({ type: 'schedules', projectId: schedule.project_id });
      return json(res, 200, { running: schedule.id });
    },
  },
  {
    // Run now (#3246), from its menu or page: a run at once on the presser's own login, paused or not. Its next time stays.
    method: 'POST',
    path: '/api/schedules/:schedule/run-now',
    who: ['person'],
    async handler({ res, app, session, schedule }) {
      const hand = app.store.findUser('name', session.name);
      if (!hand) throw new HttpError(403, 'Sign in again to run a schedule');
      if (app.preview) throw new HttpError(409, 'a preview starts no minions');
      return json(res, 200, await app.runSchedule(schedule.id, hand));
    },
  },
];
