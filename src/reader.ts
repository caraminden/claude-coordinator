// A reader thread (#1563), started by the front thread (src/front.ts): it answers people's read-only page requests
// on READER_PATHS from its own read-only connection, with the real router, Auth, access checks and route objects, so
// who sees what has one copy. What those pages show from the main thread's memory (a turn's steps, its approval
// cards, the ship line, the Status page's live numbers) comes from main's snapshot (#1590, src/reader-live.ts). Anything it can't answer the same way the main thread would (a request it doesn't
// know, a failure) it hands back, and the front thread asks the main thread instead, two at a time (#3081). Waiting is never a reason to
// hand one back (#2003): the disk that slows a reader slows the main thread too, and there it holds up everyone.
// First, so every module after it already sees a reader thread's guards (src/only-reads.ts).
import { refusals, refusal } from './only-reads.ts';
import { existsSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Store } from './db.ts';
import { Auth } from './auth.ts';
import { acceptsGzip, HttpError, isSecure, json, ownPath, requestUrl, router, type App, type Route } from './http.ts';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { READ_WAIT_MS } from './db-writer.ts';
import { CHAT } from './events-db.ts';
import { llamaEmbed, type Embed } from './memory.ts';
import { apiRoutes } from './routes/all.ts';
import { READER_ANSWER_MS, READER_ROUTES, applySnap, type Snapshot, type SnapDelta } from './front.ts';
import { Runner } from './runner.ts';
import { TurnRefs } from './turn-refs.ts';
import { TurnSpend } from './turn-spend.ts';
import { PlanUsage } from './plan-usage.ts';
import { MinionQueue } from './minion-queue.ts';
import { LIMIT_RESUMES, WaitList } from './resumes.ts';
import { ShipHolds } from './ship-hold.ts';
import { StatusPage } from './status-page.ts';
import { CiHealth } from './ci-health.ts';
import { MachineNotices } from './machine-notices.ts';
import { homeBuckets } from './inbox.ts';
import { PAGE_READ_SETTING } from './db-keys.ts';
import { RepoAccess } from './repo-access.ts';
import { labelTicket } from './waits.ts';
import type { Ticket } from './db.ts';

export type ReaderData = {
  dbPath: string;
  password: string;
  secret: string;
  /** The write worker's counter (src/db-writer.ts): [0] the last write run, [1] its state, [2] the last write sent. */
  shared: BigInt64Array | null;
  embedUrl: string;
  embedModel: string;
  memorySchemes: number[] | null;
  /** DATA_DIR, where the Status page reads backups from. */
  dataDir: string;
  /** A test server's (CITADEL_TEST_SETTLED): `citadel-test-reader=exit`, `=hang`, `=wedge`, `=stall-<ms>` or `=slow` in a query ends, hangs, stops answering (the thread alive), stalls or slows (500 ms) this thread mid-request, and `=main` sends it to the main thread. */
  testHooks?: boolean;
  /** A test server's (CITADEL_READER_BOOT_WAIT): a path this thread waits for while it starts, so a test can stop the server while a reader still is (#1625). */
  bootWait?: string;
};

// Only the GETs: the front thread sends no other method here, and answer() hands any back.
const taken = (r: Route) => [r.method].flat().includes('GET') && READER_ROUTES.includes(r.path);
/** The routes readers answer: the GETs READER_ROUTES names. */
export const readerRoutes = () => apiRoutes.filter(taken);
/** The main thread's table with every other route's handler handing the request back, so a path is never answered by a route main wouldn't run. */
const readerTable = () =>
  router(
    apiRoutes.map((r) =>
      taken(r)
        ? r
        : {
            ...r,
            handler: () => {
              throw new Error('The main thread answers this one');
            },
          },
    ),
  );

/**
 * The Runner a reader's views run on: the real view() and views(), their database reads on this thread's connection,
 * and live() from main's snapshot. A minion main hasn't posted yet throws, and so does anything else read from memory
 * (a field added outside Runner.live), which sends the request to the main thread.
 */
export function readerRunner(store: Store, snap: Snapshot): Runner {
  type Live = ReturnType<Runner['live']>;
  const live = (id: number) => {
    const l = snap.ready ? (snap.live[id] as Live | undefined) : undefined;
    if (!l) throw new Error(`No live state for minion ${id} yet`);
    return l;
  };
  return Object.assign(Object.create(Runner.prototype), {
    store,
    queue: new MinionQueue(store),
    resumes: { limit: new WaitList(store, LIMIT_RESUMES) },
    onLive: () => {},
    // Unused: live() below carries main's ratio as step_ratio, so a reader keeps no cache of its own.
    turnProgress: { stepRatio: () => 1 },
    // The parts view() reads of runner.ts's split-out helpers (#2045), each with only the store, as this stand-in has.
    refs: Object.assign(Object.create(TurnRefs.prototype), { d: { store } }),
    turnSpend: Object.assign(Object.create(TurnSpend.prototype), { d: { store } }),
    planUsage: Object.assign(Object.create(PlanUsage.prototype), { d: { store } }),
    live: (t: Ticket) => live(t.id),
    // What the scheme list, Home and Needs you ask beside a view (#3081), from the same copy.
    shownStatus: (t: Ticket) => (live(t.id).in_line ? 'running' : t.status),
    cardsHolding: (id: number) => live(id).approvals,
    serverWork: (id: number) => live(id).server_work,
    ship: (id: number) => live(id).ship,
    approvals: {
      pending: () => {
        if (!snap.ready) throw new Error('No live state yet');
        return Object.entries(snap.live).flatMap(([id, l]) => (l as Live).asks.map((a) => ({ ticketId: Number(id), ...a })));
      },
    },
  });
}

/** The Status page on a reader: the database's parts read here, the memory's from main's snapshot; none before main posts one. */
export function readerStatus(store: Store, snap: Snapshot, dataDir: string): () => StatusPage | null {
  let page: StatusPage | null = null;
  const s = () => snap.status!;
  return () =>
    snap.status &&
    (page ??= new StatusPage({
      store,
      dataDir,
      bootAt: s().bootAt,
      commit: s().commit,
      cores: s().cores,
      ownScheme: () => snap.ownScheme,
      ciSnapshot: (canSee) => CiHealth.prototype.snapshot.call({ store } as unknown as CiHealth, canSee),
      desktops: () => s().desktops,
      storms: () => s().storms,
      easing: () => s().easing,
      diskUse: (row) => s().disk[row.name] ?? null,
      unitsNow: () => s().units,
      jobs: () => s().jobs,
      answer: s().probing
        ? {
            probe: {
              get lastMs() {
                return s().lastMs;
              },
              get readerMs() {
                return s().readerMs;
              },
              take: () => null,
            },
            turns: () => 0,
          }
        : undefined,
    }));
}

/** `o`, but reading a part it lacks throws (the request goes to the main thread) instead of giving undefined. */
export const mainOnly = <T extends object>(o: T): T =>
  new Proxy(o, {
    get: (t, k, r) => {
      if (typeof k === 'string' && !(k in t)) throw new Error(`app.${k} is the main thread's`);
      return Reflect.get(t, k, r);
    },
  });

/** The steps the main thread has opened (src/db-writer.ts); 0 with no write worker (then readers answer nothing). */
export const stepsOpened = (shared: BigInt64Array | null) => (shared && Atomics.load(shared, 1) === 1n ? Atomics.load(shared, 4) : 0n);

const writerUp = (shared: BigInt64Array | null) => !!shared && Atomics.load(shared, 1) === 1n;
/** One read of each file starts its snapshot: the transaction keeps the three as they were here. */
const pin = (db: DatabaseSync) => (db.exec('BEGIN'), db.prepare(`SELECT (SELECT count(*) FROM main.sqlite_master), (SELECT count(*) FROM state.sqlite_master), (SELECT count(*) FROM ${CHAT}.sqlite_master)`).get());
/**
 * Begin a read transaction on `db` at a whole step of the main thread's (#1628): every write of every step it opened
 * so far has run and none of a later one's has, so a read never sees half of one (a turn's queue taken but the next
 * turn not yet running). Waits at most `ms`; the steps it is at, or null if no whole step came or there is no write
 * worker to count them (the main thread answers).
 */
export function atWholeStep(db: DatabaseSync, shared: BigInt64Array | null, ms = READ_WAIT_MS): bigint | null {
  // With no write worker the main thread writes in place, where a step can't be told from the next: it answers.
  if (!shared || !writerUp(shared)) return null;
  const until = Date.now() + ms;
  for (;;) {
    const opened = Atomics.load(shared, 4),
      closed = Atomics.load(shared, 3);
    if (closed >= opened) {
      pin(db);
      // No step opened while it pinned, so nothing committed since the check. The worker still up: once it is gone the
      // server writes in place and opens no steps, and it marks that before its first such write.
      if (Atomics.load(shared, 4) === opened && writerUp(shared)) return opened;
      db.exec('ROLLBACK');
    }
    const left = until - Date.now();
    if (left <= 0 || Atomics.load(shared, 1) !== 1n) return null;
    Atomics.wait(shared, 3, closed, left);
  }
}

/** No write of a step still open has begun: the files hold the last closed step, whole. */
const stepClean = (shared: BigInt64Array) => Atomics.load(shared, 6) === 0n && Atomics.load(shared, 7) <= Atomics.load(shared, 3);
/** Saves this far behind: a read takes the last whole step instead, if nothing of the next is written yet (#3080). */
export const BEHIND_MS = 1000;
/** And this far: it reads what is there, as the main thread's reads do. The page asks again (BEHIND_HEADER). */
export const HALF_STEP_MS = 3000;
/** On an answer read without saves still waiting: the page refreshes soon after (public/resync.js). */
export const BEHIND_HEADER = 'x-citadel-behind';
/** Begin a read transaction at the last closed step while a later one waits for the disk; null when part of that one is written, unless `half`. */
function pinBehind(db: DatabaseSync, shared: BigInt64Array, half: boolean): bigint | null {
  const closed = Atomics.load(shared, 3);
  if (!half && !stepClean(shared)) return null;
  pin(db);
  if (writerUp(shared) && (half || (stepClean(shared) && Atomics.load(shared, 3) === closed))) return closed;
  db.exec('ROLLBACK');
  return null;
}

/**
 * Runs a request's read in a read transaction at a whole step (atWholeStep). The requests running at once share one;
 * one that needs a newer step (main opened one since) waits for them to finish. Null: the main thread answers.
 * While a save is stuck no newer step comes, so after BEHIND_MS `run` gets `behind` true and reads without it (#3080).
 * `pin` is atWholeStep, a test's own to open a step at a moment it picks; `limits` a test's shorter waits.
 */
export function wholeSteps(db: DatabaseSync, shared: BigInt64Array | null, pin = atWholeStep, limits = { behind: BEHIND_MS, half: HALF_STEP_MS }) {
  // The step the saves are stuck after, and since when, so only the first request waits BEHIND_MS.
  let stuck = { after: -1n, since: 0 };
  const lateBy = (start: number) => {
    const closed = Atomics.load(shared!, 3);
    if (closed >= stepsOpened(shared)) return 0;
    if (stuck.after !== closed) stuck = { after: closed, since: Date.now() };
    return Date.now() - Math.min(stuck.since, start);
  };
  let tx: { at: bigint; half: boolean; refs: number; done: Promise<void>; end: () => void } | null = null;
  return async <T>(run: (behind: boolean) => Promise<T>): Promise<T | null> => {
    // No write worker: a read from before may still hold its snapshot, older than what main has written in place since.
    if (!writerUp(shared)) return null;
    const start = Date.now();
    let behind = false;
    // `behind` is this request's, so it is set only where the loop ends.
    for (let wait = READ_WAIT_MS; !tx || tx.at < stepsOpened(shared); wait = 0) {
      // The front thread answered it long since (four times READER_ANSWER_MS): a writer far behind must not pile these up here.
      if (Date.now() - start > 5 * READER_ANSWER_MS) return null;
      const late = lateBy(start);
      const old = late >= limits.behind;
      // The one open is that same step, and nothing is written since.
      if (tx && old && !tx.half && tx.at === Atomics.load(shared!, 3) && stepClean(shared!)) {
        behind = true;
        break;
      }
      if (tx) {
        await tx.done;
        continue;
      }
      let at = pin(db, shared, old ? 0 : wait);
      let half = false;
      if (at === null && old) {
        at = pinBehind(db, shared!, false);
        if (at === null && late >= limits.half) (half = true), (at = pinBehind(db, shared!, true));
        behind = at !== null;
      }
      if (at === null) {
        // No write worker: the main thread answers.
        if (!writerUp(shared)) return null;
        await sleep(20);
        continue;
      }
      let end!: () => void;
      tx = { at, half, refs: 0, done: new Promise<void>((r) => (end = r)), end };
      // Pinned after this request came, so new enough for it whatever opened since: no second check against the steps
      // opened. With one, a step that opened in this instant sent the request to wait for a transaction nobody holds,
      // which never ends, and every later request on this thread behind it (#2086: every page read a 503 for 30 minutes, Nov 25).
      break;
    }
    const mine = tx!;
    mine.refs++;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      if (--mine.refs === 0) {
        if (tx === mine) tx = null;
        try {
          db.exec('ROLLBACK');
        } catch {
          /* already ended */
        }
        mine.end();
      }
    };
    // A slow one (a memory search waits on its embedding) lets go after a while, so it doesn't keep everyone else at an
    // old step: its answer, null here, goes to the main thread's.
    const free = freeFor(READER_ANSWER_MS);
    try {
      return await Promise.race([run(behind), free.done]);
    } finally {
      free.stop();
      release();
    }
  };
}

type Answer = { status: number; headers: Record<string, string | string[]>; body: Uint8Array };

/** Just enough of a ServerResponse for json() and send(): the answer is collected and posted back whole. */
class Collect {
  headersSent = false;
  destroyed = false;
  private status = 200;
  private headers: Record<string, string | string[]> = {};
  private done: (a: Answer) => void;
  constructor(done: (a: Answer) => void) {
    this.done = done;
  }
  setHeader(k: string, v: string | string[]) {
    this.headers[k.toLowerCase()] = v;
    return this;
  }
  getHeader(k: string) {
    return this.headers[k.toLowerCase()];
  }
  writeHead(status: number, headers: Record<string, string | number | string[]> = {}) {
    this.status = status;
    for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = typeof v === 'number' ? String(v) : v;
    this.headersSent = true;
    return this;
  }
  end(body?: string | Uint8Array) {
    this.headersSent = true;
    this.done({ status: this.status, headers: this.headers, body: typeof body === 'string' ? Buffer.from(body) : (body ?? new Uint8Array()) });
    return this;
  }
}

/**
 * Null once this thread has been free for `ms`: time it was stuck in a disk read doesn't count, so an answer it comes
 * back with is sent, not thrown away for the main thread to read again (#2003). `stop` ends the wait.
 */
function freeFor(ms: number) {
  let left = Math.ceil(ms / 50),
    timer!: NodeJS.Timeout;
  const done = new Promise<null>((r) => (timer = setInterval(() => --left <= 0 && r(null), 50)));
  return { done, stop: () => clearInterval(timer) };
}

/** `embed`, keeping the last few searches' vectors, so one worked out before its read begins is there for the read. */
export function keepEmbeds(embed: Embed): Embed {
  const kept = new Map<string, ReturnType<Embed>>();
  return (texts, query) => {
    const key = JSON.stringify([query, texts]);
    const had = kept.get(key);
    if (had) return had;
    const vecs = embed(texts, query);
    kept.set(key, vecs);
    vecs.catch(() => kept.delete(key)); // a failed one is asked again
    if (kept.size > 20) kept.delete(kept.keys().next().value!);
    return vecs;
  };
}

/** Answer one request, or null to hand it to the main thread. */
export async function answer(app: App, auth: Auth, routes: ReturnType<typeof router>, m: { method: string; url: string; headers: Record<string, string | string[] | undefined> }): Promise<Answer | null> {
  // Agents' tokens and contraptions' keys are the main thread's: their nonces and keys live there.
  if (m.headers.authorization || m.method !== 'GET') return null;
  const req = { method: m.method, url: m.url, headers: m.headers, socket: {} } as unknown as IncomingMessage;
  const own = ownPath(m.url);
  if (own && 'redirect' in own) return null;
  if (own) req.url = own.url;
  let url: URL;
  try {
    url = requestUrl(req);
  } catch {
    return null;
  }
  if (!routes.knows(url.pathname)) return null;
  let resolve!: (a: Answer) => void;
  const answered = new Promise<Answer>((r) => (resolve = r));
  const collect = new Collect(resolve);
  const res = collect as unknown as ServerResponse;
  if (/\bgzip\b/.test(String(m.headers['accept-encoding'] ?? ''))) acceptsGzip.add(res);
  const refused = refusals();
  try {
    const session = auth.session(req);
    const renewed = auth.renewal(session, isSecure(req));
    if (renewed) res.setHeader('Set-Cookie', renewed);
    await routes(app, req, res, url, session);
  } catch (err) {
    // What the main thread's own catch answers for a refusal; anything else (a write this connection refused, a
    // fault the main thread records) is asked again there.
    if (!(err instanceof HttpError) || err.status >= 500 || collect.headersSent) return null;
    json(res, err.status, { error: err.message });
  }
  // A gzipped answer comes a moment later; one that never comes is the main thread's to find out.
  const free = freeFor(1500);
  const a = await Promise.race([answered, free.done]);
  free.stop();
  // A refusal while it ran, caught or not (one in a request beside it too), sends it to the main thread.
  return a && a.status < 500 && refusals() === refused ? a : null;
}

if (workerData?.reader) {
  const data = workerData.reader as ReaderData;
  if (data.testHooks && data.bootWait) {
    // Blocking, like the real work here (opening the database, the sign-in keys): it holds this thread mid-start.
    console.log('Reader test hook: starting slowly');
    const idle = new Int32Array(new SharedArrayBuffer(4));
    for (const until = Date.now() + 30_000; !existsSync(data.bootWait) && Date.now() < until; ) Atomics.wait(idle, 0, 0, 50);
  }
  const store = new Store(data.dbPath, { reader: true });
  const auth = new Auth(data.password, data.secret, undefined, store);
  // The reads' writes go to the main thread, which makes every write: route counts in batches, and what a page read saves (history's page-plan cache, a person's Home visit, time zone and first-seen items).
  let usage: unknown[][] = [];
  store.usage.used = (...args: unknown[]) => void usage.push(args);
  store.setSetting = (key: string, value: unknown) => {
    // Only what a page read saves (src/db-keys.ts); any other write is the main thread's.
    if (!PAGE_READ_SETTING.test(key)) throw refusal(`write setting ${key}`);
    parentPort!.postMessage({ setting: [key, value] });
  };
  store.setSeenItems = (name: string, projectId: number, keys: string[], keep = false) => {
    // The scheme list's first look at a scheme; it never replaces what the person saw since.
    if (!keep) throw refusal('replace seen items');
    parentPort!.postMessage({ seen: [name, projectId, keys] });
  };
  setInterval(() => {
    parentPort!.postMessage(usage.length ? { alive: true, usage } : { alive: true });
    usage = [];
  }, 1000);
  const schemes = data.memorySchemes;
  const snap = workerData.snap as Snapshot;
  const status = readerStatus(store, snap, data.dataDir);
  const indexed = (id: number) => !schemes || schemes.includes(id);
  const embed = keepEmbeds(llamaEmbed(data.embedUrl));
  // A memory search's words as a vector first, outside the read: waited on inside it, a slow one outlasted the read's time
  // and the main thread did the whole search (#3081).
  const searchVector = async (m: { url: string; headers: Record<string, string | string[] | undefined> }) => {
    const at = /\/api\/projects\/(\d+)\/memory\?(.*)/.exec(m.url);
    const q = (at && new URLSearchParams(at[2]).get('q')?.trim().slice(0, 1000)) ?? '';
    const session = at && auth.session({ headers: m.headers } as IncomingMessage);
    if (at && q.length >= 2 && session && indexed(Number(at[1])) && store.canSee(session, Number(at[1]))) await Promise.race([embed([q], true).catch(() => {}), sleep(2 * READER_ANSWER_MS)]);
  };
  // Home's ship notes, this thread's own copy: read ahead and waited on outside the read too, as the first one is long.
  void homeBuckets.ready(store).catch((err) => console.error("Reader: reading Home's ship notes failed:", err));
  const homeNotes = async (m: { url: string }) => {
    if (/^(?:\/c)?\/api\/home(?:\?|$)/.test(m.url)) await Promise.race([homeBuckets.ready(store), sleep(2 * READER_ANSWER_MS)]);
  };
  const ships = () => {
    if (!snap.ships) throw new Error('No ship lines snapshot yet');
    return snap.ships;
  };
  // No dataDir on purpose: a scheme's first open makes its Taskmaster's folder and row (ensureCoordinator), which throws here and the main thread does.
  // Any other part of the main thread's App throws too (mainOnly), so a route never quietly takes another branch here.
  const app = mainOnly({
    store,
    runner: readerRunner(store, snap),
    memory: { embed, model: data.embedModel, indexed },
    builds: { get: (id: number) => snap.builds[id] ?? [] },
    cabals: { get: (id: number) => snap.cabals[id] ?? [] },
    // The ship lines' (/api/ship-lines): main's queue folder and releases, the queue's files read here.
    releases: { view: (visible: (id: number) => boolean) => ships().releases.filter((s) => visible(s.projectId)) },
    waits: {
      get queue() {
        return ships().queue;
      },
      ticketFor: (label: string) => labelTicket(store, label)?.id ?? null,
    },
    // The Members page's: a member's repo invite, from the database.
    repoAccess: { view: (projectId: number, userId: number) => RepoAccess.prototype.view.call({ store } as unknown as RepoAccess, projectId, userId) },
    // The Releases page's hold on high-risk ships (/api/projects/:project/claims): in the database, but for which scheme this server's code is.
    shipHolds: Object.assign(Object.create(ShipHolds.prototype), {
      d: {
        store,
        server: (id: number) => {
          if (!snap.ready) throw new Error('No snapshot yet');
          return snap.ownScheme === id ? {} : null;
        },
      },
    }),
    // The CI page's (/api/ci, /api/ci-desktop): CI health is in the database, the desktops' load in the Status snapshot.
    ciHealth: Object.assign(Object.create(CiHealth.prototype), { store }),
    // Home's lines about a person's own machines, from the database.
    machines: mainOnly({ notices: Object.assign(Object.create(MachineNotices.prototype), { d: { store, now: Date.now } }) }),
    ciLoad: {
      views: () => {
        if (!snap.status) throw new Error('No Status snapshot yet');
        return snap.status.desktops;
      },
    },
    // None in a preview server, as main has none there.
    previews: { buildScheme: () => (!snap.previews || snap.ownScheme == null ? null : { id: snap.ownScheme }) },
    // None yet: main answers (its own would never be missing).
    get status() {
      const page = status();
      if (!page) throw new Error('No Status snapshot yet');
      return page;
    },
  }) as unknown as App;
  const routes = readerTable();
  // A history page or one event reads only the minion's row, which the route loads through view(): the row as it is
  // stands in, so these answer before main's first snapshot, as they did in slice 1.
  const rowOnly = Object.assign(Object.create(app), { runner: { view: (t: Ticket) => t } }) as App;
  const inWholeStep = wholeSteps(store.db, data.shared);
  let wedged = false; // a test's: no request is answered from here on
  parentPort!.on('message', async (m: { snap?: SnapDelta; id: number; deaths: number; method: string; url: string; headers: Record<string, string | string[] | undefined> }) => {
    if (m.snap) return applySnap(snap, m.snap);
    let a: Answer | null = null;
    if (data.testHooks && /[?&]citadel-test-reader=main\b/.test(m.url)) return parentPort!.postMessage({ id: m.id, answer: null });
    if (data.testHooks && /[?&]citadel-test-reader=exit\b/.test(m.url)) process.exit(1);
    if (data.testHooks && !m.deaths && /[?&]citadel-test-reader=once-exit\b/.test(m.url)) process.exit(1);
    if (data.testHooks && /[?&]citadel-test-reader=once-exit-cannot\b/.test(m.url)) return parentPort!.postMessage({ id: m.id, answer: null });
    if (data.testHooks && /[?&]citadel-test-reader=hang\b/.test(m.url)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    // Alive, and this request never answered (#2086).
    if (data.testHooks && /[?&]citadel-test-reader=wedge\b/.test(m.url)) (wedged = true), console.log('Reader test hook: wedged');
    if (wedged) return;
    // A disk that answers nothing for that many ms.
    const stall = data.testHooks && /[?&]citadel-test-reader=stall-(\d+)/.exec(m.url);
    if (stall) console.log('Reader test hook: stalled');
    if (stall) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(stall[1]));
    if (data.testHooks && /[?&]citadel-test-reader=slow\b/.test(m.url)) {
      console.log('Reader test hook: slow');
      await sleep(500);
    }
    try {
      await searchVector(m);
      await homeNotes(m);
      // Never older than the person's own last write, nor half of one main step unless that is stuck (HALF_STEP_MS): or the main thread answers.
      a = await inWholeStep(async (behind) => {
        const got = await answer(/\/events(?:\/\d+)?(?:\?|$)/.test(m.url) ? rowOnly : app, auth, routes, m);
        if (got && behind) got.headers[BEHIND_HEADER] = '1';
        return got;
      });
    } catch (err) {
      console.error(`Reader: ${m.method} ${m.url.split('?')[0]}: ${(err as Error)?.stack ?? err}`);
    }
    parentPort!.postMessage({ id: m.id, answer: a });
  });
  if (data.testHooks) console.log('Reader test hook: ready');
  parentPort!.postMessage({ ready: true });
}
