// The fresh-judge gate's route (#3000, src/judge-gate.ts): the reply check (src/link-check.ts) asks here before a turn ends.
import { json, readJson, type Route } from '../http.ts';
import { replyCheck, sayUnjudged, unjudgedNote } from '../judge-gate.ts';

export const judgeRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/judge-check',
    who: ['minion'],
    refuse: "Only a minion's own turn asks whether its work was judged",
    async handler({ req, res, app, ticket }) {
      // files: what the reply links, absolute; state: its status line's (left out: the minion's own); last: it was already sent back once.
      const body = await readJson(req);
      const files = (Array.isArray(body.files) ? body.files : []).filter((f): f is string => typeof f === 'string' && f.startsWith('/')).slice(0, 50);
      const state = body.state === undefined ? ticket.state : typeof body.state === 'string' ? body.state : null;
      const v = await replyCheck(app.store, ticket, files, state, app.runner.turnStartedAt(ticket.id) ?? Date.now());
      if (v.note) sayUnjudged(app, ticket, v.note);
      else if (v.refusal && body.last === true) sayUnjudged(app, ticket, unjudgedNote(v.files!));
      return json(res, 200, { refusal: body.last === true ? null : (v.refusal ?? null) });
    },
  },
];
