// The one ask call (Plot 13 S7, specs/one-job-scheduler.md section 8; ADR 0046): a minion or an app asks for a job of any
// kind it may start itself, and gets one answer back: placed (where, and its key), waiting (why, in plain words) or
// refused (why no place could ever take it). citadel-heavy (through tools/heavy-book.ts), citadel-cloud and queue_job keep
// their names and are fronts on this call; an app asks it through the contraption API.
//   - Kinds keep their own rules: a build books perigee's room (src/heavy-book.ts), a GPU job queues on a lent machine for
//     its owner's go and job hours (src/machine-jobs.ts), a cloud step is picked between a machine, GitHub, a cloud
//     session and perigee (src/sched-outside.ts). Turns, CI jobs and screen sessions are asked by the turn line, the CI
//     watcher and the Windows tools, so this call refuses them, saying where they are asked.
//   - Priority is never passed: the order's step comes from the kind and who asks (section 7).
//   - `off`: the kind's scheduler switch is off, so its old placer still decides (a build takes citadel-heavy's file
//     locks); it goes once the switches are deleted.
import type { SchedKind } from '../books.ts';
import type { ContraptionRow, Project, TicketFields } from '../db.ts';
import { HttpError, json, readJson, type App, type Route } from '../http.ts';
import { repoSlug } from '../prlinks.ts';
import type { TurnState } from '../runner.ts';
import { cloudRefusal, outsideOn, readStepAsk, stepPick, stepRow } from '../sched-outside.ts';
import { turnKey } from '../turn-keys.ts';
import { helpersOn } from '../cloud-flakes.ts';
import { queueGpu } from './jobs.ts';

/** The one answer every asker gets. `place`: perigee, a machine's name, github, cloud. */
export interface JobAnswer {
  state: 'placed' | 'waiting' | 'refused' | 'off';
  kind: SchedKind;
  /** The books' key: renew and end a build with it; a GPU job's id; a cloud step's key. Null when nothing was booked. */
  key: string | null;
  place: string | null;
  why: string | null;
  /** Why it went to that place, when the kind picks between places (a cloud step). */
  chose?: string;
}

/** Who asks: a minion's turn, or an app (for one of its people, when it says). */
export interface Asker {
  scheme: Project;
  ticket: (TicketFields & { id: number; project_id: number; number: number | null; title: string; cwd: string }) | null;
  contraption: ContraptionRow | null;
  /** The person it is for: a minion's turn's person, or the person an app names. */
  person: number | null;
  /** How the books and the Jobs page name it. */
  who: string;
}

/** The kinds this call takes, and where the others are asked. */
export const ASKED_ELSEWHERE: Readonly<Partial<Record<SchedKind, string>>> = {
  turn: 'a turn is asked by the turn line when its minion is woken, not by this call',
  ci: 'a CI job is asked by the CI watcher when GitHub queues it, not by this call',
  screen: "a screen session is asked when a minion's Windows tools open one, not by this call",
};
const KINDS: readonly SchedKind[] = ['build', 'gpu', 'cloud-step', 'turn', 'ci', 'screen'];

const answer = (kind: SchedKind, state: JobAnswer['state'], o: Partial<Omit<JobAnswer, 'kind' | 'state'>> = {}): JobAnswer => ({ state, kind, key: o.key ?? null, place: o.place ?? null, why: o.why ?? null, ...(o.chose ? { chose: o.chose } : {}) });

/** A build's answer while its kind's switch is off, in words. */
const BUILD_OFF = "perigee's builds take citadel-heavy's slots as before (the sched-perigee switch is off)";
/** A cloud step's while S6's switch is off. */
export const STEP_OFF = "the scheduler doesn't place cloud steps (its switch is off), so citadel-cloud picks as before";

/** Ask for a job. Throws HttpError(400) only for a body it can't read; every answer about room is a JobAnswer. */
export async function askJob(app: App, who: Asker, body: Record<string, unknown>): Promise<JobAnswer> {
  const kind = body.kind as SchedKind;
  if (!KINDS.includes(kind)) throw new HttpError(400, `kind is one of ${KINDS.join(', ')}`);
  const elsewhere = ASKED_ELSEWHERE[kind];
  if (elsewhere) return answer(kind, 'refused', { why: elsewhere });
  const notAfter = body.not_after === undefined ? null : Number(body.not_after);
  if (notAfter !== null && !Number.isFinite(notAfter)) throw new HttpError(400, 'not_after is a time in ms');
  if (kind === 'build') return askBuild(app, who, body, notAfter);
  if (notAfter !== null) throw new HttpError(400, 'not_after is for builds only: a GPU job has its job hours and limit, and a cloud step never waits here');
  if (kind === 'gpu') return askGpu(app, who, body);
  return askStep(app, who, body);
}

/**
 * The name a build is booked under, and owned by: a minion's turn's ticket, or an app's title (not who it asked for, so
 * a renewal that leaves `person` out still finds it).
 * shortcut: two apps with the same title in one scheme could renew each other's builds; key the books by the app's id if that ever happens.
 */
const bookedAs = (who: Asker) => (who.contraption ? who.contraption.title : who.who);

const line = (v: unknown, what: string) => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${what} is a line of text`);
  return v.replace(/[\t\n\r]/g, ' ').slice(0, 200);
};

export function askBuild(app: Pick<App, 'store' | 'heavyBook'>, who: Asker, body: Record<string, unknown>, notAfter: number | null): JobAnswer {
  const book = app.heavyBook;
  if (!book) return answer('build', 'off', { why: BUILD_OFF });
  const key = typeof body.key === 'string' ? body.key.slice(0, 60) : undefined;
  if (key) owned(app, who, 'build', key);
  // A deadline refuses, never jumps the line (section 8): one asked again past it leaves the line before it could be booked.
  if (key && notAfter !== null && Date.now() >= notAfter) {
    book.end(key, null);
    return answer('build', 'refused', { key, why: 'still waiting at its deadline' });
  }
  const a = book.ask({ key, who: who.contraption ? bookedAs(who) : body.who === undefined ? who.who : line(body.who, 'who'), what: line(body.what, 'what'), ticket: who.ticket?.id ?? null, scheme: who.scheme.id, person: who.person });
  if (a.state === 'off') return answer('build', 'off', { why: BUILD_OFF });
  if (a.state === 'placed') return answer('build', 'placed', { key: a.key, place: 'perigee' });
  if (notAfter !== null && Date.now() >= notAfter) {
    book.end(a.key, null);
    return answer('build', 'refused', { key: a.key, why: `still waiting at its deadline (${a.why})` });
  }
  return answer('build', 'waiting', { key: a.key, place: 'perigee', why: a.why });
}

/** A build's lease, once placed: renew it while it runs, end it with its status. */
export function leaseBuild(app: Pick<App, 'store' | 'heavyBook'>, who: Asker, body: Record<string, unknown>): { ok: boolean } {
  const book = app.heavyBook;
  const key = typeof body.key === 'string' ? body.key.slice(0, 60) : '';
  if (!key) throw new HttpError(400, 'key is the one ask gave');
  if (!book) return { ok: false };
  owned(app, who, 'build', key);
  if (body.do === 'renew') return { ok: book.renew(key) };
  if (body.do === 'end') {
    book.end(key, Number.isInteger(body.status) ? (body.status as number) : null);
    return { ok: true };
  }
  throw new HttpError(400, 'do is ask, renew or end');
}

/** Only the asker's own job: another minion's or app's key answers as if it didn't exist. A key the books never had passes (the book itself says it's unknown). */
function owned(app: Pick<App, 'store'>, who: Asker, kind: SchedKind, key: string) {
  const row = app.store.schedJob(kind, key);
  if (!row) return;
  const mine = who.ticket ? row.ticket_id === who.ticket.id : row.ticket_id === null && row.project_id === who.scheme.id && row.asker === bookedAs(who);
  if (!mine) throw new HttpError(404, `No such job of ${who.who}'s`);
}

const GPU_PLACED = new Set(['starting', 'running', 'paused', 'uploading', 'done']);

/** A GPU job on a lent machine: queued for its owner's go and job hours, as queue_job always did. */
async function askGpu(app: App, who: Asker, body: Record<string, unknown>): Promise<JobAnswer> {
  try {
    // queue_job's `kind` is the recipe; here `kind` is the job's kind, so the recipe comes as `recipe`.
    return gpuAnswer(await queueGpu(app, who, { ...body, kind: body.recipe }));
  } catch (err) {
    // No machine lends this scheme GPU jobs: refused. None is online to pick: it waits, unqueued, so ask again (or name one).
    if (err instanceof HttpError && err.status === 404) return answer('gpu', 'refused', { why: err.message });
    if (err instanceof HttpError && err.status === 503) return answer('gpu', 'waiting', { why: err.message });
    throw err;
  }
}

/** A queued GPU job's view as the one answer. */
export function gpuAnswer(v: { id: number; state: string; machine: string | null; waits: string | null; error: string | null; auto?: boolean }): JobAnswer {
  const o = { key: String(v.id), place: v.machine };
  if (v.state === 'needs-go') return answer('gpu', 'waiting', { ...o, why: v.auto ? `for ${v.machine}'s job hours, when it starts by itself; its owner's card offers to run it sooner` : `for ${v.machine}'s owner's go on its card` });
  if (v.state === 'queued') return answer('gpu', 'waiting', { ...o, why: v.waits ?? 'next in its line' });
  if (GPU_PLACED.has(v.state)) return answer('gpu', 'placed', o);
  return answer('gpu', 'refused', { ...o, why: v.error ?? `it ended ${v.state}` });
}

let lastStepAt = 0;

/** A citadel-cloud step: where it runs, picked on the server, booked as it asks (Plot 13 S6). */
async function askStep(app: App, who: Asker, body: Record<string, unknown>): Promise<JobAnswer> {
  const ticket = who.ticket;
  if (!ticket) return answer('cloud-step', 'refused', { why: "a cloud step is one step of a minion's turn: an app asks for a build or a GPU job" });
  if (!outsideOn(app.store)) return answer('cloud-step', 'off', { why: STEP_OFF });
  const ask = readStepAsk(body.step ?? body);
  if (typeof ask === 'string') throw new HttpError(400, ask);
  const slug = repoSlug(who.scheme.repo_url ?? null);
  const on = helpersOn(app.store);
  const machine = !!slug && (app.heavy?.room(slug) ?? false);
  // Read only where it could change the pick, as citadel-cloud did.
  const pub = on && ask.kind === 'run' && ask.workflow && ask.runnerInput && !ask.files && !machine && !!slug && (await app.outside?.isPublic(slug)) === true;
  const turn = app.store.getSetting<TurnState>(turnKey(ticket.id));
  const job = { kind: ask.kind, files: Array.from({ length: ask.files }, () => '') };
  const { place, why } = stepPick({ on, machine, workflow: ask.workflow, public: pub, slower: ask.slower }, job, { github: slug ? (app.outside?.busy(slug) ?? null) : null, cloud: cloudRefusal(turn) });
  // Never the same millisecond twice: two steps asked at once would share one row in the books.
  const at = (lastStepAt = Math.max(Date.now(), lastStepAt + 1));
  const key = `${ticket.id}:${at}`;
  // Perigee's room for it as the scheduler sees it: the reason it waits there, if it does (citadel-heavy then waits for its slot).
  const look = place === 'home' && ask.kind === 'run' ? app.outside?.look({ kind: 'cloud-step', key, scheme: who.scheme.id, asker: { person: who.person }, where: 'perigee', since: at }) : undefined;
  const wait = look?.state === 'waiting' ? look.why : null;
  app.store.bookJobs([stepRow({ key, scheme: who.scheme.id, ticket: ticket.id, number: ticket.number ?? null, person: who.person, what: ask.what, at }, place, wait)]);
  const where = place === 'home' ? 'perigee' : place;
  return wait ? answer('cloud-step', 'waiting', { key, place: where, why: wait, chose: why }) : answer('cloud-step', 'placed', { key, place: where, why, chose: why });
}

/** A minion's turn as the asker. */
export function minionAsker(app: App, ticket: NonNullable<Asker['ticket']>): Asker {
  const scheme = app.store.getProject(ticket.project_id);
  if (!scheme) throw new HttpError(404, 'No such scheme');
  return { scheme, ticket, contraption: null, person: app.store.getSetting<TurnState>(turnKey(ticket.id))?.person ?? null, who: `#${ticket.number} ${ticket.title}`.slice(0, 120) };
}

/** An app as the asker, in its home scheme, for the person it names (when it's one Citadel knows). */
export function appAsker(app: App, c: ContraptionRow, person: unknown): Asker {
  const scheme = c.home_scheme === null ? undefined : app.store.getProject(c.home_scheme);
  if (!scheme) throw new HttpError(409, `${c.title} has no home scheme: an admin sets one in Settings → Contraptions`);
  const user = Number.isInteger(Number(person)) && person !== null && person !== undefined ? app.store.getUser(Number(person)) : undefined;
  return { scheme, ticket: null, contraption: c, person: user?.id ?? null, who: `${c.title}${user ? ` for ${user.name}` : ''}`.slice(0, 120) };
}

const ask = async (app: App, who: Asker, body: Record<string, unknown>) => (body.do === 'renew' || body.do === 'end' ? leaseBuild(app, who, body) : askJob(app, who, body));

export const schedAskRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/tickets/:ticket/sched/ask',
    who: ['minion'],
    refuse: 'Only a minion asks for its own jobs here',
    async handler({ req, res, app, ticket }) {
      json(res, 200, await ask(app, minionAsker(app, ticket), (await readJson(req, 100_000)) ?? {}));
    },
  },
  {
    method: 'POST',
    path: '/api/contraptions/sched/ask',
    who: 'contraption',
    async handler({ req, res, app, contraption }) {
      const body = (await readJson(req, 100_000)) ?? {};
      json(res, 200, await ask(app, appAsker(app, contraption, body.person), body));
    },
  },
];
