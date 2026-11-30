// Cloud helpers' routes (#2187): Citadel's cloud helpers switch, which a minion's turn reads before it hands work to a cloud session
// (src/cloud-flakes.ts, HELPERS_SWITCH; #2200 reuses it), and the nightly cloud sweep's: which files tools/cloud-flake.ts reruns, the
// flakiest of 14 days counting only sightings off the cloud (its own don't pick themselves), and the night it posts back, on the
// Test health tab. While the switch is off (the default) the sweep's are refused.
import { HELPERS_OFF, helpersOn, keepNights, nightSightings, readNight, SWEEP, type SweepNight, sweepsKey } from '../cloud-flakes.ts';
import { FLAKE_WINDOW_MS } from '../flakes.ts';
import { HttpError, json, readJson, type Route } from '../http.ts';
import { repoSlug } from '../prlinks.ts';
import type { TurnState } from '../runner.ts';
import { cloudRefusal, outsideOn, readStepAsk, stepNews, stepPick, stepRow } from '../sched-outside.ts';
import { turnKey } from '../turn-keys.ts';

/** citadel-cloud reads this 409 as "pick as before". */
export const OUTSIDE_OFF = "the scheduler doesn't place cloud steps (its switch is off), so citadel-cloud picks as before";

export const cloudHelperRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/tickets/:ticket/cloud-helpers/switch',
    who: ['minion'],
    refuse: "Only a minion's turn hands work to a cloud helper",
    handler({ res, app }) {
      json(res, 200, { on: helpersOn(app.store) });
    },
  },
  {
    // What only the server sees for citadel-cloud's pick of a place (#2200, Cara's "Helper checks first"): the switch, and
    // whether a PC lending this scheme CI has room for a suite now with no ship or CI waiting there.
    method: 'GET',
    path: '/api/tickets/:ticket/cloud-helpers/place',
    who: ['minion'],
    refuse: "Only a minion's turn hands work to a cloud helper",
    handler({ res, app, ticket }) {
      const slug = repoSlug(app.store.getProject(ticket.project_id)?.repo_url ?? null);
      json(res, 200, { on: helpersOn(app.store), machine: !!slug && (app.heavy?.room(slug) ?? false) });
    },
  },
  {
    // Plot 13 S6: citadel-cloud asks the server where a step runs, with what only it can see, and the server answers as
    // pickPlace does (src/cloud-pick.ts) with GitHub's room, the asker's own login and the scheduler's reason when the
    // step waits added, booking the step as it asks. Switched off: 409, and citadel-cloud picks as before.
    method: 'POST',
    path: '/api/tickets/:ticket/cloud-helpers/ask',
    who: ['minion'],
    refuse: "Only a minion's turn hands work to a cloud helper",
    async handler({ req, res, app, ticket }) {
      if (!outsideOn(app.store)) throw new HttpError(409, OUTSIDE_OFF);
      const ask = readStepAsk(await readJson(req));
      if (typeof ask === 'string') throw new HttpError(400, ask);
      const slug = repoSlug(app.store.getProject(ticket.project_id)?.repo_url ?? null);
      const on = helpersOn(app.store);
      const machine = !!slug && (app.heavy?.room(slug) ?? false);
      // Read only where it could change the pick, as citadel-cloud did.
      const pub = on && ask.kind === 'run' && ask.workflow && ask.runnerInput && !ask.files && !machine && !!slug && (await app.outside?.isPublic(slug)) === true;
      const turn = app.store.getSetting<TurnState>(turnKey(ticket.id));
      const person = turn?.person ?? null;
      const job = { kind: ask.kind, files: Array.from({ length: ask.files }, () => '') };
      const { place, why } = stepPick({ on, machine, workflow: ask.workflow, public: pub, slower: ask.slower }, job, { github: slug ? (app.outside?.busy(slug) ?? null) : null, cloud: cloudRefusal(turn) });
      const at = Date.now();
      const key = `${ticket.id}:${at}`;
      // Perigee's room for it as the scheduler sees it: the reason it waits there, if it does (citadel-heavy then waits for its slot).
      const look = place === 'home' && ask.kind === 'run' ? app.outside?.look({ kind: 'cloud-step', key, scheme: ticket.project_id, asker: { person }, where: 'perigee', since: at }) : undefined;
      const wait = look?.state === 'waiting' ? look.why : null;
      app.store.bookJobs([stepRow({ key, scheme: ticket.project_id, ticket: ticket.id, number: ticket.number ?? null, person, what: ask.what, at }, place, wait)]);
      json(res, 200, { place, why, wait, key });
    },
  },
  {
    // A step's news for its row (S6): it started in its cloud session, or it ended.
    method: 'POST',
    path: '/api/tickets/:ticket/cloud-helpers/step',
    who: ['minion'],
    refuse: "Only a minion's turn hands work to a cloud helper",
    async handler({ req, res, app, ticket, url }) {
      const key = url.searchParams.get('key') ?? '';
      // Only this minion's own steps.
      if (!new RegExp(`^${ticket.id}:\\d{1,15}$`).test(key)) throw new HttpError(404, "No such step of this minion's");
      const row = stepNews(key, await readJson(req), Date.now());
      if (typeof row === 'string') throw new HttpError(400, row);
      app.store.bookJobs([row]);
      json(res, 200, { ok: true });
    },
  },
  {
    // citadel-cloud's live line in the minion's chat (#2200, Cara's "Live line per step"): one note per step, with its
    // output's end behind the toggle, rewritten in place (note_edit, as #1055's daily note) as the step goes.
    method: 'POST',
    path: '/api/tickets/:ticket/cloud-helpers/line',
    who: ['minion'],
    refuse: "Only a minion's turn hands work to a cloud helper",
    async handler({ req, res, app, ticket }) {
      const body = await readJson(req);
      const { text, detail, event } = body as { text?: unknown; detail?: unknown; event?: unknown };
      if (typeof text !== 'string' || !text.trim() || text.length > 400) throw new HttpError(400, 'text is a line of at most 400 characters');
      if (detail !== undefined && (typeof detail !== 'string' || detail.length > 8000)) throw new HttpError(400, 'detail is at most 8000 characters');
      const data = { text, detail: detail || '…', helper: true };
      if (event === undefined) return json(res, 200, { event: app.runner.emit(ticket.id, 'note', data).id });
      const row = Number.isInteger(event) ? app.store.getEvent(event as number) : undefined;
      if (!row || row.ticket_id !== ticket.id || row.kind !== 'note' || JSON.parse(row.data).helper !== true) throw new HttpError(404, "No such cloud helper line in this minion's chat");
      app.store.setEventData(row.id, data);
      app.runner.emit(ticket.id, 'note_edit', { event: row.id, text, detail: data.detail });
      json(res, 200, { event: row.id });
    },
  },
  {
    method: 'GET',
    path: '/api/tickets/:ticket/cloud-sweep/picks',
    who: ['minion'],
    refuse: "Only a minion's turn runs the cloud sweep",
    handler({ res, url, app, ticket }) {
      if (!helpersOn(app.store)) throw new HttpError(409, HELPERS_OFF);
      const n = Math.min(50, Math.max(1, Number(url.searchParams.get('n')) || SWEEP.files));
      json(res, 200, { files: app.store.flakeCounts(ticket.project_id, Date.now() - FLAKE_WINDOW_MS, n, true).map((f) => f.file) });
    },
  },
  {
    method: 'POST',
    path: '/api/tickets/:ticket/cloud-sweep',
    who: ['minion'],
    refuse: "Only a minion's turn runs the cloud sweep",
    async handler({ req, res, app, ticket }) {
      if (!helpersOn(app.store)) throw new HttpError(409, HELPERS_OFF);
      const night = readNight(await readJson(req), ticket.number ?? null, Date.now());
      if (typeof night === 'string') throw new HttpError(400, night);
      const { store } = app;
      const last = store.getSetting<SweepNight[]>(sweepsKey(ticket.project_id))?.[0];
      // A retried post of the same night would count its sightings twice.
      if (last && last.minion === night.minion && last.sha === night.sha && last.minutes === night.minutes && last.error === night.error && JSON.stringify(last.files) === JSON.stringify(night.files)) throw new HttpError(409, 'That night is already posted');
      store.setSetting(sweepsKey(ticket.project_id), keepNights(store.getSetting<SweepNight[]>(sweepsKey(ticket.project_id)) ?? [], night));
      const seen = nightSightings(night);
      if (seen.length) store.addFlakeEvents(ticket.project_id, ticket.id, night.sha, night.at, seen);
      json(res, 200, { ok: true, sightings: seen.length, costUsd: night.costUsd });
    },
  },
];
