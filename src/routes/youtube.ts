// A video's transcript for a turn's citadel-youtube command, and the answers of the PCs that read one (#2936, src/youtube-reads.ts).
import { HttpError, json, readJson, type Route } from '../http.ts';
import { placedNow } from '../machine-turn.ts';
import { type Answer, VIDEO_ID } from '../youtube.ts';

export const youtubeRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/tickets/:ticket/youtube/:video',
    who: ['self'],
    refuse: 'Only a turn reads a video here',
    async handler({ res, app, ticket, params }) {
      if (!app.youtube || !VIDEO_ID.test(params.video)) throw new HttpError(404, 'No such video');
      // 200 either way: why YouTube gave none is an answer, and any other status tells the command to ask YouTube itself.
      const body: Answer = await app.youtube.read(params.video, ticket.project_id).then(
        (text) => ({ text }),
        async (err: Error) => {
          const dir = app.runner.turnDir(ticket.id);
          return { why: err.message, elsewhere: !!dir && !!(await placedNow(dir)) };
        },
      );
      json(res, 200, body);
    },
  },
];

/** The PC's side, in routes/machines.ts's agentRoutes: on the machines' own address when it has one. */
export const youtubeAgentRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/machines/youtube',
    who: 'machine',
    async handler({ req, res, app }) {
      const machine = app.machines.authenticate(req);
      if (!machine) throw new HttpError(401, 'Unknown machine token; make a new one in the Machines panel');
      if (!app.youtube?.answer(machine.id, await readJson(req, 25_000_000))) throw new HttpError(404, 'No such request waits for this machine');
      json(res, 202, {});
    },
  },
];
