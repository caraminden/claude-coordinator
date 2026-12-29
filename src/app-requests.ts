// Requests (#2459; the spec is shared/project/specs/minion-contraption-requests.md, sections 1 to 3): a minion asks a
// contraption for data with contraption_request (POST /api/contraption-requests/<app>), and Citadel calls the app itself,
// signed as the person asked, `from` scheme-<id>:
//   - GET  /apps/<app>/app-api/requests: what it takes (name, title, description, input_schema, answers).
//   - POST /apps/<app>/app-api/requests/<name> { id, args, why, from, anyone? }: 200 { done, note, files } answers at once
//     (files land in inbox/<app>/<login>/request-<id>/ with request.json); 202 { waiting, open, says, steps } needs a
//     person at `open`, a page under /apps/<app>/ (none, or one elsewhere, fails the request); a 4xx { error } refuses it.
//   - POST /apps/<app>/app-api/requests/<name>/<id>/cancel { why }: Citadel ended it (best effort, one retry).
// A waiting request ends by the app's callbacks (POST /api/contraptions/requests/<id>/progress | answer | decline, and
// claim for an "anyone" one), or by a cancel. The row's one move out of 'open' (endAppRequest) decides who acts, so a
// second answer gets 409 and the minion is woken once, through the outbox (kind app_request, keyed on the id).
// Who is asked: the minion's owner, a member it names, or "anyone" on its scheme with the app enabled; the first
// of those to claim it has it (claimed_by).
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ASK_FILES_MAX, askFiles, askLine, askUploadsDir, findAskUpload, saveAskFiles, sweepAskUploads, type AskFile } from './contraption-asks.ts';
import { capped } from './contraption-read.ts';
import { CONTRAPTION_NAME } from './contraptions.ts';
import type { ContraptionRow, Store, Ticket, User } from './db.ts';
import type { AppRequest } from './db/app-requests.ts';
import { HttpError, isInt, isRecord, json, readJson, type App, type Ctx } from './http.ts';
import { pacificStamp } from './pacific.ts';
import { thrown } from './thrown.ts';
import { projectSharedDir } from './workspace.ts';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ID = /^rq_[0-9a-f]{16}$/;
const TIMEOUT_MS = 15_000;
/** Open requests one minion may hold at once. */
export const OPEN_MAX = 10;
const NOTE_MAX = 4000;
const WHY_MAX = 200;
const OPEN_PATH_MAX = 1000;
const STEPS_MAX = 12;
const STEP_MAX = 120;
/** An answer's body: base64 files (4/3 of ASK_FILES_MAX) plus room for the note. */
const ANSWER_BYTES = Math.ceil((ASK_FILES_MAX * 4) / 3) + 1_000_000;
/** Progress kept at most once a second per request; the rest are answered kept: false. */
const lastProgress = new Map<string, number>();

type Listed = { name: string; title?: unknown; description?: unknown; input_schema?: unknown; answers?: unknown };
type Who = Pick<User, 'id' | 'login' | 'name'>;

/** Why `user` can't be asked on the minion's scheme for app `c`, or null when they can. */
function refusal(app: App, user: User | undefined, projectId: number, c: ContraptionRow): string | null {
  const scheme = app.store.getProject(projectId)!.name;
  if (!user) return 'No such person';
  if (user.disabled_at) return `${user.name}'s account is disabled`;
  if (!app.store.inScheme(user.id, projectId)) return `${user.name} isn't a member of ${scheme}`;
  if (!app.contraptions.enabled(c.name, user.id)) return `${user.name} doesn't have ${c.title} enabled`;
  return null;
}

/** Everyone an "anyone" request may go to: the scheme's members with the app enabled. */
function eligible(app: App, projectId: number, c: ContraptionRow): User[] {
  return app.store
    .listMembers(projectId)
    .map((m) => app.store.getUser(m.id)!)
    .filter((u) => u && !refusal(app, u, projectId, c));
}

/**
 * Whom the request asks (null: anyone) and whom Citadel signs its calls as: the owner by default, a named member,
 * or for "anyone" the owner if they can answer, else the first member who can. Refused with which and why.
 */
function askedOf(app: App, ticket: Ticket, c: ContraptionRow, ask: unknown): { asked: User | null; signer: User } {
  const { store } = app;
  if (ask === 'anyone') {
    const can = eligible(app, ticket.project_id, c);
    if (!can.length) throw new HttpError(403, `Nobody on ${store.getProject(ticket.project_id)!.name} has ${c.title} enabled`);
    const owner = store.minionOwner(ticket);
    return { asked: null, signer: can.find((u) => u.id === owner) ?? can[0] };
  }
  let user: User | undefined;
  if (ask === undefined || ask === null) {
    const owner = store.minionOwner(ticket);
    if (owner === null) throw new HttpError(409, `#${ticket.number} has no owner to ask: name a member with ask, or ask "anyone"`);
    user = store.getUser(owner);
  } else if (typeof ask === 'string' && ask.trim()) {
    user = store.findUser('login', ask.trim().replace(/^@/, ''));
    if (!user) throw new HttpError(404, `No one has the login ${ask}`);
  } else throw new HttpError(400, 'ask is a member\'s login, or "anyone"');
  const why = refusal(app, user, ticket.project_id, c);
  if (why) throw new HttpError(403, why);
  return { asked: user!, signer: user! };
}

function identityFor(app: App, c: ContraptionRow, user: Who, projectId: number): string {
  const project = app.store.getProject(projectId)!;
  const identity = app.contraptions.signIdentity(c.name, user, { name: `scheme-${project.id}`, title: project.name });
  if (!identity) throw new HttpError(503, `${c.title}'s keys don't open; an admin can rotate them in Settings → Contraptions`);
  return identity;
}

/** One call to the app's own service under /app-api/requests; its status and JSON (or text). Down or slow: an HttpError. */
async function callApp(c: ContraptionRow, identity: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; answer: unknown }> {
  try {
    const r = await fetch(`http://127.0.0.1:${c.port}/apps/${c.name}/app-api/requests${path}`, {
      method,
      headers: { 'X-Citadel-Identity': identity, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const { text, cut } = await capped(r, ANSWER_BYTES);
    if (cut) return { status: 502, answer: null };
    try {
      return { status: r.status, answer: JSON.parse(text) };
    } catch {
      return { status: r.status, answer: text.slice(0, 2000) };
    }
  } catch (err) {
    if (thrown(err).name === 'TimeoutError') throw new HttpError(504, `${c.title} didn't answer within ${TIMEOUT_MS / 1000} s`);
    throw new HttpError(502, `${c.title} is not answering`);
  }
}

/** Why `open` can't be a request's page in app `name` (the push `open` rule), or null when it can. */
export function badOpen(name: string, open: unknown): string | null {
  if (typeof open !== 'string' || !open) return 'a 202 needs open: the path of the page that asks the person';
  if (open.length > OPEN_PATH_MAX) return `open is at most ${OPEN_PATH_MAX} characters`;
  if (!open.startsWith(`/apps/${name}/`) || /[\\\u0000-\u001f\u007f]|%2e|%2f|%5c|\/\.\.?(\/|$|\?|#)/i.test(open)) return `open must be a path under /apps/${name}/`;
  return null;
}

/** Citadel's deep link to a request's page: the app view at `open` (public/extlinks.js appHash). */
export const pageLink = (name: string, open: string) => `/c/#/apps/${name}?to=${encodeURIComponent(open)}`;

const parse = (s: string | null): unknown => (s === null ? null : JSON.parse(s));

/** A request as the minion's tool and the app's rebuild read it. */
function shown(app: App, r: AppRequest) {
  const login = (id: number | null) => (id === null ? null : (app.store.getUser(id)?.login ?? null));
  const t = app.store.getTicket(r.ticket_id);
  const p = app.store.getProject(r.project_id);
  return {
    id: r.id,
    name: r.request,
    title: r.title,
    args: parse(r.args),
    why: r.why,
    from: { scheme: p?.name ?? null, minion: t?.number ?? null, title: t?.title ?? null, link: `/c/#/p/${r.project_id}/t/${t?.number}` },
    asked: login(r.asked) ?? 'anyone',
    claimed_by: login(r.claimed_by),
    status: r.status,
    open: r.open_path,
    says: r.says,
    steps: parse(r.steps),
    progress: parse(r.progress),
    note: r.note,
    files: parse(r.files),
    at: new Date(r.created_at).toISOString(),
  };
}

/** Who ended a request, in words for its card: a person's name, the minion's #N, or null (the app itself, or a failure). */
function endedBy(store: Store, r: AppRequest): string | null {
  if (r.ended_by === 'minion') return `#${store.getTicket(r.ticket_id)?.number ?? '?'}`;
  const login = /^(?:app|person):(.+)$/.exec(r.ended_by ?? '')?.[1];
  return login ? (store.findUser('login', login)?.name ?? login) : null;
}

/**
 * A request as its card in the minion's chat draws it (#2460, public/requestcard.js): the `request` event's data,
 * rewritten on each move and sent again as a `request_result`. `how` is where it ended: the app, Citadel's card
 * (citadel), the minion, or its dismissal.
 */
export function requestCard(store: Store, r: AppRequest, instant = false) {
  const c = store.getContraption(r.contraption);
  const person = (id: number | null) => {
    const u = id === null ? undefined : store.getUser(id);
    return u ? { login: u.login, name: u.name } : null;
  };
  const how = r.ended_by === null ? null : r.ended_by.startsWith('person:') ? 'citadel' : r.ended_by.startsWith('app') ? 'app' : r.ended_by;
  return {
    id: r.id,
    app: r.contraption,
    appTitle: c?.title ?? r.contraption,
    icon: !c?.icon ? null : /^https?:/.test(c.icon) ? c.icon : `/apps/_citadel/icon/${c.name}`,
    title: r.title,
    why: r.why,
    says: r.says,
    asked: person(r.asked),
    claimed: person(r.claimed_by),
    status: r.status,
    progress: parse(r.progress) as { line: string | null; done: number | null; of: number | null } | null,
    note: r.note,
    files: (parse(r.files) as string[] | null) ?? [],
    open: r.open_path ? `#/apps/${r.contraption}?to=${encodeURIComponent(r.open_path)}` : null,
    at: r.created_at,
    endedAt: r.ended_at,
    endedBy: endedBy(store, r),
    how,
    ...(instant ? { instant: true } : {}),
  };
}

/** Post request `id`'s card in its minion's chat: once it waits on a person, or as one line for an instant answer. */
function postCard(app: App, id: string, instant = false) {
  const r = app.store.appRequest(id);
  if (r) app.runner.emit(r.ticket_id, 'request', requestCard(app.store, r, instant));
}

/** Redraw request `id`'s card after a move: its event's data rewritten, and a request_result for open pages. */
function syncCard(app: App, id: string) {
  const r = app.store.appRequest(id);
  const e = r && app.store.eventsOfKinds(r.ticket_id, ['request']).find((ev) => JSON.parse(ev.data).id === id);
  if (!r || !e) return;
  const card = requestCard(app.store, r, JSON.parse(e.data).instant === true);
  app.store.setEventData(e.id, card);
  app.runner.emit(r.ticket_id, 'request_result', card);
}

/** Files the app sent, filed under inbox/<app>/<login>/request-<id>/ with request.json; returns their paths. */
async function fileAnswer(app: App, r: AppRequest, by: Who, files: AskFile[], note: string | null): Promise<string[]> {
  const shared = projectSharedDir(app.dataDir, r.project_id);
  const sub = `request-${r.id}`;
  const paths = await saveAskFiles(shared, r.contraption, by.login, files, sub);
  const t = app.store.getTicket(r.ticket_id);
  const record = { id: r.id, app: r.contraption, request: r.request, args: parse(r.args), why: r.why, minion: t?.number ?? null, asked: r.asked === null ? 'anyone' : (app.store.getUser(r.asked)?.login ?? null), answered_by: by.login, status: 'answered', note, files: paths, at: new Date().toISOString() };
  await saveAskFiles(shared, r.contraption, by.login, [{ name: 'request.json', data: Buffer.from(`${JSON.stringify(record, null, 2)}\n`) }], sub);
  app.store.setAppRequestFiles(r.id, JSON.stringify(paths));
  return paths;
}

/** A file list for people: "a.png (3.1 MB), b.txt (12 KB)". */
async function sizes(app: App, projectId: number, paths: string[]): Promise<string> {
  const shared = projectSharedDir(app.dataDir, projectId);
  const one = async (p: string) => {
    const b = await stat(join(shared, p)).then(
      (st) => st.size,
      () => null,
    );
    const size = b === null ? '' : b >= 1024 * 1024 ? ` (${(b / 1024 / 1024).toFixed(1)} MB)` : b >= 1024 ? ` (${Math.round(b / 1024)} KB)` : ` (${b} B)`;
    return `${p.split('/').pop()}${size}`;
  };
  return (await Promise.all(paths.map(one))).join(', ');
}

/** An answer's files and note, for the minion's wake. */
async function answered(app: App, r: AppRequest, paths: string[], note: string | null): Promise<string> {
  const what = paths.length ? `${paths.length} file${paths.length === 1 ? '' : 's'} in ${paths[0].replace(/[^/]*$/, '')}: ${await sizes(app, r.project_id, paths)}.` : 'No files.';
  return `${what}${note ? ` Note: ${JSON.stringify(note)}` : ''}`;
}

/** Wake the minion once with how its request ended: one outbox row keyed on the request id. */
function wake(app: App, r: AppRequest, text: string) {
  const now = Date.now();
  app.outbox?.add({ project_id: r.project_id, kind: 'app_request', to_kind: 'minion', to_id: r.ticket_id, when_kind: 'at', when_arg: now, due: now, payload: { text }, set_by: 'server', dedupe_key: `app_request:${r.id}` });
}

/** Tell the app Citadel ended a request: best effort, one retry, then forgotten (its next answer gets 409 anyway). */
export async function tellCancel(app: App, r: AppRequest, why: string) {
  const c = app.store.getContraption(r.contraption);
  const uid = r.claimed_by ?? r.asked ?? app.store.minionOwner({ id: r.ticket_id });
  const user = uid === null ? undefined : app.store.getUser(uid);
  if (!c || !user) return;
  for (const wait of [0, 5_000]) {
    if (wait) await sleep(wait, undefined, { ref: false });
    try {
      const identity = identityFor(app, c, user, r.project_id);
      const { status } = await callApp(c, identity, 'POST', `/${r.request}/${r.id}/cancel`, { why });
      if (status < 500) return;
    } catch {}
  }
}

/** A dismissed minion's open requests end as cancelled, each app told; nobody is woken (no expiry, Cara's F3). */
export async function cancelRequestsOf(app: App, ticketId: number) {
  // All sent at once: a stop while the disk is slow writes what is queued, and would never see one still to be sent.
  await Promise.all(
    app.store.ticketAppRequests(ticketId, true).map(async (r) => {
      lastProgress.delete(r.id);
      if (!(await app.store.endAppRequest(r.id, 'cancelled', 'dismissed', null, Date.now()))) return;
      syncCard(app, r.id);
      void tellCancel(app, r, 'cancelled');
    }),
  );
}

/** The request is no longer open: the app's or minion's call that tried to end it learns how it ended. */
const ended = (r: AppRequest) => new HttpError(409, `Request ${r.id} has already ended: ${r.status}${r.ended_by ? ` (${r.ended_by})` : ''}`);

/** The minion side: POST /api/contraption-requests/<app> { request?, args?, why?, ask?, cancel?, open? }. */
export async function contraptionRequest({ req, res, app, params, caller }: Ctx) {
  const { store } = app;
  const ticket = caller!;
  const body = (await readJson(req, 64 * 1024)) ?? {};
  if (!CONTRAPTION_NAME.test(params.app)) throw new HttpError(400, 'app must be a contraption name, like peek-auras');
  const c = store.getContraption(params.app);
  if (!c) throw new HttpError(404, `${params.app} isn't a contraption here`);

  if (body.cancel !== undefined) {
    const r = typeof body.cancel === 'string' ? store.appRequest(body.cancel) : undefined;
    if (!r || r.ticket_id !== ticket.id || r.contraption !== c.name) throw new HttpError(404, `No request ${String(body.cancel)} of yours in ${c.title}`);
    if (!(await store.endAppRequest(r.id, 'cancelled', 'minion', null, Date.now()))) throw ended(store.appRequest(r.id)!);
    lastProgress.delete(r.id);
    syncCard(app, r.id);
    void tellCancel(app, r, 'cancelled');
    return json(res, 200, { cancelled: r.id });
  }
  if (body.open === true)
    return json(res, 200, {
      requests: store
        .ticketAppRequests(ticket.id, true)
        .filter((r) => r.contraption === c.name)
        .map((r) => shown(app, r)),
    });

  const { asked, signer } = askedOf(app, ticket, c, body.ask);
  const identity = identityFor(app, c, signer, ticket.project_id);
  const list = await callApp(c, identity, 'GET', '');
  if (body.request === undefined) return json(res, 200, list);

  if (typeof body.request !== 'string' || !NAME.test(body.request)) throw new HttpError(400, 'request must be one of the names the app lists: letters, digits, . _ -');
  if (body.args !== undefined && !isRecord(body.args)) throw new HttpError(400, 'args must be a JSON object');
  const why = askLine(body.why, 'why', WHY_MAX);
  if (!why) throw new HttpError(400, `why is required: one line, at most ${WHY_MAX} characters, shown to the person`);
  if (store.ticketAppRequests(ticket.id, true).length >= OPEN_MAX) throw new HttpError(429, `At most ${OPEN_MAX} open requests a minion: cancel one first`);
  if (list.status === 404) throw new HttpError(404, `${c.title} takes no requests: it has no /app-api/requests`);
  if (list.status !== 200 || !Array.isArray(list.answer)) throw new HttpError(502, `${c.title} is not answering (its request list came back ${list.status})`);
  const entry = (list.answer as Listed[]).find((e) => e?.name === body.request);
  if (!entry) throw new HttpError(404, `${c.title} has no request "${body.request}": it takes ${(list.answer as Listed[]).map((e) => e?.name).join(', ') || 'none'}`);

  const project = store.getProject(ticket.project_id)!;
  const r: AppRequest = {
    id: `rq_${randomBytes(8).toString('hex')}`,
    project_id: project.id,
    ticket_id: ticket.id,
    contraption: c.name,
    request: body.request,
    title: typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim().slice(0, 100) : body.request,
    args: JSON.stringify(body.args ?? {}),
    why,
    asked: asked?.id ?? null,
    claimed_by: null,
    status: 'open',
    open_path: null,
    says: null,
    steps: null,
    progress: null,
    note: null,
    files: null,
    created_at: Date.now(),
    ended_at: null,
    ended_by: null,
  };
  store.addAppRequest(r);
  const fail = async (why: string, status = 502): Promise<never> => {
    lastProgress.delete(r.id);
    await store.endAppRequest(r.id, 'failed', 'app', why, Date.now());
    throw new HttpError(status, why);
  };
  const sent = { id: r.id, args: body.args ?? {}, why, from: shown(app, r).from, ...(asked ? {} : { anyone: true }) };
  let got: { status: number; answer: unknown };
  try {
    got = await callApp(c, identity, 'POST', `/${r.request}`, sent);
  } catch (err) {
    return fail(thrown(err).message ?? `${c.title} is not answering`, err instanceof HttpError ? err.status : 502);
  }
  const a = isRecord(got.answer) ? got.answer : {};
  if (got.status === 200 && a.done === true) {
    const note = typeof a.note === 'string' && a.note.trim() ? a.note.trim().slice(0, NOTE_MAX) : null;
    const uploads = askUploadsDir(app.dataDir);
    let files: AskFile[];
    try {
      await sweepAskUploads(uploads);
      files = await askFiles(a.files, (id) => findAskUpload(uploads, c.name, signer.id, id));
    } catch (err) {
      return fail(`${c.title}'s answer had bad files: ${thrown(err).message}`);
    }
    if (!(await store.endAppRequest(r.id, 'answered', 'app', note, Date.now()))) throw ended(store.appRequest(r.id)!);
    const paths = await fileAnswer(app, r, signer, files, note).catch((err) => {
      postCard(app, r.id, true);
      throw new HttpError(500, `${c.title} answered, but Citadel couldn't file its answer: ${thrown(err).message}`);
    });
    postCard(app, r.id, true);
    return json(res, 200, { done: true, id: r.id, note, files: paths });
  }
  if (got.status === 202 && a.waiting === true) {
    const bad = badOpen(c.name, a.open);
    if (bad) {
      void tellCancel(app, r, 'cancelled');
      return fail(`${c.title} needs a person but its answer can't be used: ${bad}`);
    }
    const says = typeof a.says === 'string' && a.says.trim() ? a.says.replace(/\s+/g, ' ').trim().slice(0, WHY_MAX) : null;
    const steps = Array.isArray(a.steps)
      ? a.steps
          .filter((s): s is string => typeof s === 'string' && !!s.trim())
          .slice(0, STEPS_MAX)
          .map((s) => s.trim().slice(0, STEP_MAX))
      : [];
    // An answer that raced the 202 already ended it: say how.
    if (!(await store.setAppRequestWaiting(r.id, a.open as string, says, steps.length ? JSON.stringify(steps) : null))) return json(res, 200, shown(app, store.appRequest(r.id)!));
    postCard(app, r.id);
    return json(res, 202, { waiting: true, id: r.id, says, steps, open: a.open, link: pageLink(c.name, a.open as string), asked: asked?.login ?? 'anyone' });
  }
  if (got.status >= 400 && got.status < 500) return fail(`${c.title} refused: ${typeof a.error === 'string' ? a.error.slice(0, 500) : `it answered ${got.status}`}`, 422);
  return fail(`${c.title} is not answering (it answered ${got.status}${got.status === 200 || got.status === 202 ? ' without done: true or waiting: true' : ''})`);
}

/** The app's person on a callback (?person=<id>): enabled for it, else refused. Null when the call names no one. */
function callbackPerson(app: App, c: ContraptionRow, url: URL): User | null {
  const raw = url.searchParams.get('person');
  if (raw === null) return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, "person must be a person's id");
  if (!app.contraptions.enabled(c.name, id)) throw new HttpError(403, 'not_enabled');
  return app.store.getUser(id) ?? null;
}

/** Who acts on request `r` in this callback: its asked person, or for "anyone" the one claiming it (claimed here). */
async function actorOf(app: App, c: ContraptionRow, r: AppRequest, person: User | null, need: boolean): Promise<User | null> {
  const { store } = app;
  if (r.asked !== null) {
    if (person && person.id !== r.asked) throw new HttpError(403, `This request asks ${store.getUser(r.asked)?.login ?? 'someone else'}, not ${person.login}`);
    return store.getUser(r.asked) ?? null;
  }
  if (person) {
    const why = refusal(app, person, r.project_id, c);
    if (why) throw new HttpError(403, why);
    if (!(await store.claimAppRequest(r.id, person.id))) {
      const now = store.appRequest(r.id)!;
      if (now.status !== 'open') throw ended(now);
      throw new HttpError(409, `${store.getUser(now.claimed_by!)?.name ?? 'Someone'} is on it`);
    }
    return person;
  }
  if (r.claimed_by !== null) return store.getUser(r.claimed_by) ?? null;
  if (need) throw new HttpError(400, 'person is required: anyone on the scheme may answer this request, so say who');
  return null;
}

/** GET /api/contraptions/requests?person=<id>: the app's open requests for that person, for an app that restarted. */
export function openForPerson({ res, app, url, contraption: c }: Ctx) {
  const person = callbackPerson(app, c!, url);
  if (!person) throw new HttpError(400, "person must be a person's id");
  const mine = app.store.openAppRequests(c!.name).filter((r) => r.asked === person.id || (r.asked === null && (r.claimed_by === null || r.claimed_by === person.id) && !refusal(app, person, r.project_id, c!)));
  json(
    res,
    200,
    mine.map((r) => shown(app, r)),
  );
}

/** POST /api/contraptions/requests/<id>/<claim | progress | answer | decline>[?person=<id>], with the app's key. */
export async function requestCallback({ req, res, app, url, params, contraption }: Ctx) {
  const { store } = app;
  const c = contraption!;
  const action = params.action;
  if (!['claim', 'progress', 'answer', 'decline'].includes(action)) throw new HttpError(404, 'A request takes claim, progress, answer or decline');
  const r = ID.test(params.id) ? store.appRequest(params.id) : undefined;
  if (!r || r.contraption !== c.name) throw new HttpError(404, `No request ${params.id} of ${c.title}'s`);
  const body = action === 'claim' ? {} : ((await readJson(req, action === 'answer' ? ANSWER_BYTES : 64 * 1024)) ?? {});
  if (r.status !== 'open') throw ended(r);
  const actor = await actorOf(app, c, r, callbackPerson(app, c, url), action !== 'progress');
  if (action === 'claim') {
    syncCard(app, r.id);
    return json(res, 200, { id: r.id, claimed_by: actor!.login });
  }
  if (action === 'progress') {
    const line = askLine(body.line, 'line', WHY_MAX);
    for (const k of ['done', 'of'] as const) if (body[k] !== undefined && (!isInt(body[k]) || (body[k] as number) < 0)) throw new HttpError(400, `${k} must be a whole number`);
    const now = Date.now();
    if (now - (lastProgress.get(r.id) ?? 0) < 1000) return json(res, 200, { kept: false });
    lastProgress.set(r.id, now); // before the wait, so a second one meanwhile isn't kept too
    if (!(await store.setAppRequestProgress(r.id, JSON.stringify({ line, done: body.done ?? null, of: body.of ?? null, at: new Date(now).toISOString() })))) {
      lastProgress.delete(r.id);
      throw ended(store.appRequest(r.id)!);
    }
    syncCard(app, r.id);
    return json(res, 200, { kept: true });
  }
  const at = pacificStamp(Date.now());
  if (action === 'decline') {
    const reason = askLine(body.reason, 'reason', WHY_MAX);
    if (!reason) throw new HttpError(400, `reason is required: one line, at most ${WHY_MAX} characters`);
    if (!(await store.endAppRequest(r.id, 'declined', `app:${actor!.login}`, reason, Date.now()))) throw ended(store.appRequest(r.id)!);
    lastProgress.delete(r.id);
    syncCard(app, r.id);
    wake(app, r, `[${c.title}: ${actor!.name} declined your request "${r.title}" (${r.id}) at ${at}: ${JSON.stringify(reason)}]`);
    return json(res, 200, { id: r.id, status: 'declined' });
  }
  if (body.note !== undefined && body.note !== null && (typeof body.note !== 'string' || body.note.length > NOTE_MAX)) throw new HttpError(400, `note is text of at most ${NOTE_MAX} characters`);
  const note = typeof body.note === 'string' ? body.note.trim() || null : null;
  const uploads = askUploadsDir(app.dataDir);
  await sweepAskUploads(uploads);
  const files = await askFiles(body.files, (id) => findAskUpload(uploads, c.name, actor!.id, id));
  if (!files.length && !note) throw new HttpError(400, 'An answer needs files or a note');
  if (!(await store.endAppRequest(r.id, 'answered', `app:${actor!.login}`, note, Date.now()))) throw ended(store.appRequest(r.id)!);
  lastProgress.delete(r.id);
  let paths: string[];
  try {
    paths = await fileAnswer(app, r, actor!, files, note);
  } catch (err) {
    syncCard(app, r.id);
    // The row has ended, so a retry gets 409: wake the minion anyway, or it waits on a request that is over.
    const why = thrown(err).message;
    wake(app, r, `[${c.title} answered your request "${r.title}" (${r.id}), for ${actor!.name} at ${at}, but Citadel couldn't file the answer: ${why}. Ask again if you still need it.]`);
    throw new HttpError(500, `Answer taken, but Citadel couldn't file it: ${why}`);
  }
  syncCard(app, r.id);
  wake(app, r, `[${c.title} answered your request "${r.title}" (${r.id}), for ${actor!.name} at ${at}:\n${await answered(app, r, paths, note)}]`);
  return json(res, 200, { id: r.id, status: 'answered', files: paths });
}

/**
 * A person's move on a request's card (#2460): POST /api/tickets/<ticket>/requests/<id>/<upload | decline | cancel>.
 * Any member of the minion's scheme may (friends, and the card says who it asks): Upload instead answers it with
 * files dropped on the card { files: [{ name, data }], note? }, Can't do it declines it { reason }, Cancel ends it.
 * The app is told (answered in Citadel, or cancelled) and the minion woken once, as for the app's own end.
 */
export async function personRequest({ req, res, app, params, session, ticket }: Ctx) {
  const { store } = app;
  const action = params.action;
  if (!['upload', 'decline', 'cancel'].includes(action)) throw new HttpError(404, 'A request takes upload, decline or cancel');
  const r = ID.test(params.id) ? store.appRequest(params.id) : undefined;
  if (!r || r.ticket_id !== ticket!.id) throw new HttpError(404, `No request ${params.id} on this minion`);
  const body = (await readJson(req, action === 'upload' ? ANSWER_BYTES : 64 * 1024)) ?? {};
  const person = typeof session.uid === 'number' ? store.getUser(session.uid) : undefined;
  if (!person || !store.inScheme(person.id, r.project_id)) throw new HttpError(403, `Only ${store.getProject(r.project_id)?.name ?? 'the scheme'}'s members answer its requests`);
  if (r.status !== 'open') throw ended(r);
  const title = store.getContraption(r.contraption)?.title ?? r.contraption;
  const by = `person:${person.login}`;
  const at = pacificStamp(Date.now());
  const end = async (status: 'answered' | 'declined' | 'cancelled', note: string | null) => {
    if (!(await store.endAppRequest(r.id, status, by, note, Date.now()))) throw ended(store.appRequest(r.id)!);
    lastProgress.delete(r.id);
  };
  if (action === 'cancel') {
    await end('cancelled', null);
    wake(app, r, `[${person.name} cancelled your request "${r.title}" (${r.id}) to ${title} from its card at ${at}.]`);
  } else if (action === 'decline') {
    const reason = askLine(body.reason, 'reason', WHY_MAX);
    if (!reason) throw new HttpError(400, `reason is required: one line, at most ${WHY_MAX} characters`);
    await end('declined', reason);
    wake(app, r, `[${person.name} declined your request "${r.title}" (${r.id}) to ${title} in Citadel at ${at}: ${JSON.stringify(reason)}]`);
  } else {
    if (body.note !== undefined && body.note !== null && (typeof body.note !== 'string' || body.note.length > NOTE_MAX)) throw new HttpError(400, `note is text of at most ${NOTE_MAX} characters`);
    const note = typeof body.note === 'string' ? body.note.trim() || null : null;
    const files = await askFiles(body.files);
    if (!files.length) throw new HttpError(400, 'Upload instead needs at least one file');
    await end('answered', note);
    let paths: string[];
    try {
      paths = await fileAnswer(app, r, person, files, note);
    } catch (err) {
      const why = thrown(err).message;
      syncCard(app, r.id);
      void tellCancel(app, r, 'answered in Citadel');
      wake(app, r, `[${person.name} answered your request "${r.title}" (${r.id}) in Citadel at ${at}, but Citadel couldn't file the answer: ${why}. Ask again if you still need it.]`);
      throw new HttpError(500, `Answer taken, but Citadel couldn't file it: ${why}`);
    }
    wake(app, r, `[${person.name} answered your request "${r.title}" (${r.id}) to ${title} in Citadel (Upload instead) at ${at}:\n${await answered(app, r, paths, note)}]`);
  }
  syncCard(app, r.id);
  void tellCancel(app, r, action === 'upload' ? 'answered in Citadel' : 'cancelled');
  return json(res, 200, requestCard(store, store.appRequest(r.id)!));
}
