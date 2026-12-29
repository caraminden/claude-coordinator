// What went live from your own minions (#3104, src/gone-live.ts): the card over the Taskmaster's message box, and its
// buttons. Only ever your own card. The words of Something's off go out as your message by the usual routes first.
import { HttpError, json, readJson, type Route } from '../http.ts';

const whole = (v: unknown, field: string): number => {
  const n = Number(v);
  if (v === '' || v === null || !Number.isInteger(n) || n < 0) throw new HttpError(400, `${field} is a whole number`);
  return n;
};
const person = (uid: number | undefined): number => {
  if (uid === undefined) throw new HttpError(400, 'Sign in again first');
  return uid;
};

export const goneLiveRoutes: Route[] = [
  {
    // ?upto=<id>: only what an open card already shows, with `more` for the rest. ?clear=<id>: what that Got it cleared.
    method: 'GET',
    path: '/api/projects/:project/gone-live',
    who: ['person'],
    handler({ res, url, app, session, project }) {
      const ask = (k: string) => (url.searchParams.has(k) ? whole(url.searchParams.get(k), k) : undefined);
      const card = app.store.goneLive.card(person(session.uid), project.id, { upto: ask('upto'), clear: ask('clear') });
      if (!card) throw new HttpError(404, 'That was put back');
      return json(res, 200, card);
    },
  },
  {
    // One of: { got: <top> }, { undo: <clear> }, { on: true|false }, { words: <id>, mark: 'works'|'off'|null, text?, to?, fresh? }.
    method: 'PUT',
    path: '/api/projects/:project/gone-live',
    who: ['person'],
    async handler({ req, res, app, session, project }) {
      const { store } = app;
      const uid = person(session.uid);
      const body = await readJson(req);
      let clear: number | null = null;
      if (body.got !== undefined) clear = store.goneLive.gotIt(uid, project.id, whole(body.got, 'got'));
      else if (body.undo !== undefined) {
        if (!store.goneLive.undo(uid, project.id, whole(body.undo, 'undo'))) throw new HttpError(409, 'Only your newest Got it can be put back');
      } else if (typeof body.on === 'boolean') store.goneLive.turn(uid, project.id, body.on);
      else {
        const { mark, text = '' } = body;
        if (mark !== 'works' && mark !== 'off' && mark !== null) throw new HttpError(400, "mark is 'works', 'off' or null");
        if (typeof text !== 'string' || text.length > 10_000) throw new HttpError(400, 'text is at most 10,000 characters');
        const to = body.to == null ? null : whole(body.to, 'to');
        if (to !== null && store.getTicket(to)?.project_id !== project.id) throw new HttpError(404, 'No such minion in this scheme');
        if (!store.goneLive.setMark(uid, project.id, whole(body.words, 'words'), mark, text, to, body.fresh === true)) throw new HttpError(404, 'No such change in this scheme');
      }
      app.broadcast({ type: 'gone-live', projectId: project.id, to: uid }); // their other tabs
      return json(res, 200, { ok: true, clear });
    },
  },
];
