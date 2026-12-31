// The front thread (#1563): it owns the listening socket so a click never waits for the main thread. People's
// read-only page requests on READER_PATHS go to reader threads (src/reader.ts), which answer from their own
// read-only connection with the real router, Auth and access checks; everything else is piped as it is (bodies,
// live streams, websocket upgrades) to the main thread, which listens on a local socket. This file loads no app code
// and reads no database, so nothing here can block. Design: the shared folder's specs/reader-threads.md.
import { createHash } from 'node:crypto';
import { Worker, isMainThread, parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, Server as NetServer, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { shellOff } from './shell.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolsFound } from './ci-tools.ts';
import type { ToolInstallState } from './tool-install.ts';
import type { SchemeReleases } from './releases.ts';
import { thrown } from './thrown.ts';
import type { Storm } from './memory-storms.ts';
import type { EaseNow } from './memory-ease.ts';
import type { PcView } from './ci-load.ts';
import type { DiskUse, UnitState } from './app-services.ts';
import type { JobRow } from './every.ts';
import type { CabalCard } from './cabal-cards.ts';

/**
 * The people's GETs readers answer, as their routes' paths: a minion's history pages and single events, memory search
 * (#1563), a scheme's minions list, a minion's own page and the Status page (#1590), and the rest of the page reads
 * (#1628). A route goes here once nothing it runs reads the main thread's memory or does more than read the database.
 */
export const READER_ROUTES: readonly string[] = [
  '/api/tickets/:ticket',
  '/api/tickets/:ticket/events',
  '/api/tickets/:ticket/events/:event',
  '/api/projects/:project',
  '/api/projects/:project/memory',
  '/api/status',
  '/api/status/verdicts',
  '/api/box-capacity',
  // #1628: the rest that answer from the database and the snapshot. The main thread keeps the GETs that read its
  // memory or the disk, start a process (git), write, or reach a part a reader lacks once there are rows:
  // /api/me, costs, releases, people, the me/* logins, machines, catalogue, ideas, recap, shared, spend,
  // memory-files, instructions/sources, schedules, app/settings, facts, push/key, secrets, welcome, a minion's jobs,
  // artifacts, the ci-files, ci-numbers and ci-runners, contraptions, reviews/schemes, and the Taskmaster-only GETs.
  '/api/tickets/:ticket/commands',
  '/api/tickets/:ticket/ship-risk',
  '/api/tickets/:ticket/time-log',
  '/api/projects/:project/day-strips',
  '/api/ship-lines',
  '/api/app/instructions',
  '/api/app/instructions/history',
  '/api/projects/:project/members',
  '/api/projects/:project/taskmaster-events',
  '/api/projects/:project/instructions/history',
  '/api/projects/:project/my-instructions',
  '/api/projects/:project/my-instructions/history',
  '/api/projects/:project/repo-setup',
  '/api/projects/:project/plugins',
  '/api/projects/:project/properties',
  '/api/projects/:project/views',
  '/api/projects/:project/search',
  '/api/projects/:project/past-minions',
  '/api/projects/:project/schedule-audits',
  '/api/projects/:project/ship-lessons',
  '/api/projects/:project/claims',
  '/api/projects/:project/contraption-turns',
  '/api/ci',
  '/api/ci-desktop',
  '/api/units',
  // #3081: the scheme list, Home and Needs you.
  '/api/projects',
  '/api/home',
  '/api/projects/:project/inbox',
];
/**
 * Their paths, with or without the front end's /c prefix. A parameter matches any segment: a reader matches the main
 * thread's whole table (src/routes/all.ts) and hands back any path whose route isn't one of these.
 */
export const READER_PATHS = new RegExp(`^(?:/c)?(?:${READER_ROUTES.map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:\w+/g, '[^/]+')).join('|')})$`);
/** Headers the front thread sets on every request it passes to the main thread; a client's own copies are dropped. */
export const PEER_HEADER = 'x-citadel-peer';
export const LOCAL_HEADER = 'x-citadel-local';
/** On an answer-time probe's request (src/answer-time.ts): stampServerTime then says when each thread had it. */
export const PROBE_HEADER = 'x-citadel-probe';
/** The box's monotonic clock in ms: the same in every thread, unlike performance.now(). */
const monoMs = () => Number(process.hrtime.bigint()) / 1e6;
/**
 * A request a reader hasn't answered in this long is asked of another one too (a GET is safe to ask twice). It waits
 * four times this for a reader in all, then gets a 503 its page retries (#2003): never the main thread, where one slow
 * read on a swamped disk holds up everyone.
 */
export const READER_ANSWER_MS = 2000;
/**
 * A reader whose thread hasn't said it is alive for this long gets a replacement, and goes once that is ready. With
 * none heard from for six times this, requests go to the main thread.
 */
export const READER_STUCK_MS = 10_000;
/** How often, at most, the front thread records page reads going wrong, per kind (reader-stuck, reader-busy, reader-died). */
const READER_NOTE_MS = 60_000;
/** Reads a reader is asked at once, memory searches aside (they mostly wait on their embedding); the rest wait here, so one whose page has gone is never run. */
const READER_ASKS = 4;
/** Page reads the main thread runs at once: the few no reader can answer (#3081). The rest wait their turn, or get the 503. */
const MAIN_READS = 2;
/** How long a page (its URL) a reader died on is remembered: asked again by a reload, it is still what may be killing them. */
const KILLER_MS = 60_000;
/** n: 2 once a page is what kills readers. alone: a reader has died with only that page to answer. */
type Deaths = { n: number; alone: boolean; at: number };
/**
 * What a reader's death says of the pages it had open. One kills them when two have died on it and it was alone on either:
 * the other can have had any read beside it, such as the server's own look at Status every second (#3177). Beside others
 * both times, it may be one of them, so it is asked once more, alone.
 */
export const onDeath = (open: string[], before: (url: string) => Deaths | undefined): [string, Deaths][] => {
  const pages = [...new Set(open)];
  return pages.map((url) => {
    const was = before(url);
    const alone = pages.length === 1 || !!was?.alone;
    return [url, { n: was && alone ? 2 : 1, alone, at: Date.now() }];
  });
};
/** How often the front thread records the page reads the main thread answered (reader-fallback); at a stop too. */
const FALLBACK_NOTE_MS = 15 * 60_000;

/**
 * Citadel's own pages live under /c/ (manifest scope and start_url), so its installed app doesn't claim
 * /apps/ and each contraption installs as its own app (#270: browsers won't install an app inside an
 * installed one's scope). For a raw request URL: `{ redirect }` from the old root "/" (relative, so a
 * preview's copy stays under its /preview/N/; browsers keep the #route), `{ url }` with the /c taken off
 * for anything under /c/, so the front end's relative URLs (api/, app.js) reach the same routes; else null.
 * A share from the phone's Share sheet (the manifest's share_target, #375) goes to the front end's #/share.
 */
export function ownPath(url: string): { redirect: string } | { url: string } | null {
  const root = /^\/c?(\?.*)?$/.exec(url);
  if (root) return { redirect: `c/${root[1] ?? ''}` };
  const share = /^\/c\/share(\?.*)?$/.exec(url);
  if (share) {
    // Re-encoded, so the Location header is plain ASCII whatever the share sent.
    const q = new URLSearchParams(share[1] ?? '').toString();
    return { redirect: `./#/share${q ? `?${q}` : ''}` };
  }
  if (url.startsWith('/c/') && !/^\/c\/(apps|preview)\//.test(url)) return { url: url.slice(2) };
  return null;
}

/** Citadel UI's files, which contraptions load from /apps/_citadel/ (on their own hosts too), each with an ETag. */
export const KIT_FILE = /^\/apps\/_citadel\/((rail|drawers)\.(js|d\.ts)|appswitch\.js|reorder\.js|extlinks\.js|app-menu\.js|last-minute\.js|pick-crop\.js|theme\.css|ui\/[a-z][a-z0-9-]*\.(js|css|d\.ts))$/;
/** Bodies smaller than this go out as they are: gzip isn't worth it. */
export const MIN_GZIP_BYTES = 1400;

/** One front-end file ready to send (#1628): its headers (Vary and X-Front-Hash among them), body and gzipped body. */
export type StaticFile = { headers: Record<string, string>; body: Uint8Array; gz: Uint8Array | null };
/**
 * public/ as the main thread loaded it, which the front thread serves with no hop to the main thread: each file by
 * name, and the variants a request picks, the dark manifest and the service worker the off switch's flag file asks for.
 */
export type Statics = { files: Record<string, StaticFile>; darkManifest: StaticFile; swOff: StaticFile; dataDir: string };
const gzipped = promisify(gzip);
/**
 * Every file's ETag is the hash of the bytes it sends (#1697), so a reload revalidates (no-cache) and gets a 304 for
 * what it has, while a ship's changed bytes are a new tag: never stale. Per variant, so the dark manifest and the off
 * switch's worker never answer a 304 for the other one. `was` is the file as last loaded: with the same bytes its gzipped
 * copy is kept, since a light deploy gzipping all of public/ at once held up every answer's own gzip for seconds (#2892).
 */
export const readyFile = async (headers: Record<string, string>, body: Uint8Array, was?: StaticFile): Promise<StaticFile> => ({
  headers: { Vary: 'Accept-Encoding', ...headers, ETag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"` },
  body,
  gz: body.length < MIN_GZIP_BYTES ? null : was?.gz && Buffer.compare(was.body, body) === 0 ? was.gz : await gzipped(body, { level: 6 }),
});

/** The front-end file a request's URL names (Citadel UI's under /apps/_citadel/ too); null for anything else. */
export function staticName(url: string, onAppHost: boolean): string | null {
  const kit = (path: string) => (KIT_FILE.test(path) ? path.slice('/apps/_citadel/'.length) : null);
  // A contraption's own host serves only Citadel UI's files of Citadel's.
  if (onAppHost) return kit(url.split('?')[0]);
  const own = ownPath(url);
  if (own && 'redirect' in own) return null;
  let path: string;
  try {
    path = new URL(own?.url ?? url, 'http://localhost').pathname;
    decodeURIComponent(path);
  } catch {
    return null;
  }
  return kit(path) ?? (path.startsWith('/api/') || path.startsWith('/apps/') ? null : path === '/' ? 'index.html' : path.slice(1));
}

/** The answer to a GET or HEAD for front-end file `name`, or null when there is no such file. One copy for both threads. */
export function staticAnswer(s: Statics, name: string, req: IncomingHttpHeaders, off = false): { status: number; headers: Record<string, string>; body: Uint8Array } | null {
  if (!Object.hasOwn(s.files, name)) return null;
  let f = s.files[name];
  if (name === 'sw.js' && off) f = s.swOff;
  if (name === 'manifest.webmanifest' && /dark/.test(String(req['sec-ch-prefers-color-scheme'] ?? ''))) f = s.darkManifest;
  const headers = f.headers;
  const asked = String(req['if-none-match'] ?? '')
    .split(',')
    .map((t) => t.trim().replace(/^W\//, ''));
  if (asked.includes(headers.ETag) || asked.includes('*')) return { status: 304, headers, body: new Uint8Array() };
  if (f.gz && /\bgzip\b/.test(String(req['accept-encoding'] ?? ''))) return { status: 200, headers: { ...headers, 'Content-Encoding': 'gzip' }, body: f.gz };
  return { status: 200, headers, body: f.body };
}

// Hop-by-hop headers belong to one connection, not the request.
// Upgrade stays on a request that isn't one (no Connection: upgrade): the main thread answers it as it would have.
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer']);

/** The contraption a request's host names (<name>.<domain>), or null on any other host: one of Citadel's own (src/apps.ts re-exports it). */
export function appHost(req: IncomingMessage, domain: string | null): string | null {
  if (!domain) return null;
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').toLowerCase();
  const suffix = `.${domain.toLowerCase()}`;
  return host.endsWith(suffix) ? host.slice(0, -suffix.length) : null;
}

/**
 * The requests the main thread upgrades (contraptions' websockets): an /apps/ path or a contraption's own host. One
 * copy for both threads: the front thread pipes exactly these raw, so no request on a raw pipe reaches the main
 * thread's HTTP parser carrying peer headers a client wrote.
 */
export const upgrades = (req: IncomingMessage, appsDomain: string | null) => (req.url ?? '').startsWith('/apps/') || appHost(req, appsDomain) !== null;

/**
 * What readers build pages from that lives in the main thread's memory, not the database (#1590): each minion's
 * Runner.live(), the Status page's inputs (src/reader.ts statusPage), each scheme's build headers and Citadel's own
 * scheme. Main posts what changed (publish); the front thread keeps the whole and passes each change on to the readers.
 * `ready`: main has posted every minion once, so a minion missing from `live` is new and its page is main's to answer.
 */
/** `ships`: the ship lines' inputs main keeps in memory (#1628): the Citadel line's queue folder and every scheme's releases. */
export type Ships = { queue: string | null; releases: SchemeReleases[] };
/** What each machine's runner agents last said of its CI tools, for the CI page (toolsView, src/routes/machines.ts), by machine id. */
export type MachineTools = Record<number, { found?: ToolsFound; msvc?: boolean; install: ToolInstallState | null }>;
/** The Status page's inputs as main posts them (reader-live.ts), for a reader's StatusPage (reader.ts). */
export interface StatusSnap {
  bootAt: number;
  commit: string;
  cores: number;
  probing: boolean;
  lastMs: number | null;
  readerMs: number | null;
  storms: Storm[];
  easing: EaseNow | null;
  desktops: PcView[];
  disk: Record<string, DiskUse | null>;
  units: UnitState[] | null;
  jobs: JobRow[];
}
export type Snapshot = { ready: boolean; live: Record<number, unknown>; status: StatusSnap | null; builds: Record<number, unknown>; cabals: Record<number, CabalCard[]>; ownScheme: number | null; previews: boolean; ships: Ships | null; tools: MachineTools | null };
export type SnapDelta = { ready?: true; live?: Record<number, unknown>; status?: StatusSnap; builds?: Record<number, unknown>; cabals?: Record<number, CabalCard[]>; ownScheme?: number | null; previews?: boolean; ships?: Ships; tools?: MachineTools };
export const emptySnapshot = (): Snapshot => ({ ready: false, live: {}, status: null, builds: {}, cabals: {}, ownScheme: null, previews: false, ships: null, tools: null });
export function applySnap(s: Snapshot, d: SnapDelta) {
  if (d.ready) s.ready = true;
  if (d.live) Object.assign(s.live, d.live);
  if (d.status) s.status = d.status;
  if (d.builds) Object.assign(s.builds, d.builds);
  if (d.cabals) Object.assign(s.cabals, d.cabals);
  if (d.ownScheme !== undefined) s.ownScheme = d.ownScheme;
  if (d.previews !== undefined) s.previews = d.previews;
  if (d.ships) s.ships = d.ships;
  if (d.tools) s.tools = d.tools;
}

type Answer = { status: number; headers: Record<string, string | string[]>; body: Uint8Array };
export type FrontOptions = {
  /** systemd's socket, fd 3, or else this host and port (0: a free one). */
  fd?: number;
  host?: string;
  port?: number;
  /** How many readers; 0 sends everything to the main thread. */
  readers: number;
  /** Start data for each reader (src/reader.ts): the database path, sign-in keys, the writer's shared counter. */
  reader: Record<string, unknown>;
  /** APPS_DOMAIN: a contraption's own host goes to the main thread whatever its path. */
  appsDomain: string | null;
  /** READER_ANSWER_MS and READER_STUCK_MS, turned down by a test server (test/front.test.ts). */
  answerMs?: number;
  stuckMs?: number;
};

/** Where the socket's folder goes: XDG_RUNTIME_DIR, else tmpdir(), else /tmp when that makes the path pass a unix socket's 107 bytes (a CI runner's long TMPDIR). */
export function socketBase(env = process.env, tmp = tmpdir()) {
  const base = env.XDG_RUNTIME_DIR || tmp;
  return Buffer.byteLength(join(base, 'citadel-XXXXXX', 'main.sock')) > 107 ? '/tmp' : base;
}

/**
 * Serve `server` (the main thread's) through a front thread: it listens on a local socket, and the front thread on
 * the real one. `onListening` gets the port the front thread bound. `onUsage`/`onSetting` take the counts and cache
 * writes readers post (the main thread and its writer do every write). The process exits if the front thread dies.
 * `stop()`, for a restart, resolves once the front thread has let go of the port and answered what it took; `quiet`
 * once its reader threads have gone, which the exit waits for (#1625).
 * `publish()` posts a change to the readers' snapshot (Snapshot); `statics()` the front end's files, which it serves (Statics).
 */
export function listenThroughFront(
  server: Server,
  opts: FrontOptions,
  on: { listening: (port: number) => void; usage: (args: unknown[]) => void; setting: (key: string, value: unknown) => void; seen: (name: string, projectId: number, keys: string[]) => void; look: (projectId: number) => void; health: (kind: string, text: string) => void },
) {
  // A private folder (0700) for the socket: only this account can reach it, so only the front thread sets the peer header.
  const dir = mkdtempSync(join(socketBase(), 'citadel-'));
  const sock = join(dir, 'main.sock');
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  let stopping = false;
  let front: Worker | null = null;
  let stopped!: () => void;
  const drained = new Promise<void>((r) => (stopped = r));
  let quieted!: () => void;
  const quiet = new Promise<void>((r) => (quieted = r));
  // How many snapshot changes main has posted: the front thread reads what it hasn't applied yet before it asks a reader,
  // so a reader never answers from older state than main had when the request came (a person's own click included).
  // The second count is the front end's files, which a read has no need to wait for.
  const posted = new Int32Array(new SharedArrayBuffer(8));
  let early: ({ snap: SnapDelta } | { statics: Statics })[] | null = [];
  // Counted before it is sent, and a snapshot change as soon as main has made it (`coming`): a reader asked in between
  // answered from the state before it, a page without the click its person had just made (#1963). Counted but not yet
  // applied, the front thread holds the request until it is.
  let announced = 0;
  const post = (m: { snap: SnapDelta } | { statics: Statics }, counted = false) => {
    if (early) return void early.push(m);
    const slot = 'snap' in m ? 0 : 1;
    if (counted && announced) announced--;
    else Atomics.add(posted, slot, 1);
    try {
      front!.postMessage(m);
    } catch (err) {
      Atomics.sub(posted, slot, 1); // never sent: a count the front thread can't reach would hold every read
      throw err;
    }
  };
  // The front thread's pooled connections stay open until it closes them, so a reused one is never closed under a request.
  server.keepAliveTimeout = 0;
  server.listen(sock, () => {
    front = new Worker(new URL(import.meta.url), { workerData: { front: { ...opts, sock, posted } } });
    const held = early!;
    early = null;
    for (const m of held) post(m);
    front.on('message', (m: { listening?: number; usage?: unknown[][]; setting?: [string, unknown]; seen?: [string, number, string[]]; look?: number; health?: [string, string]; stopped?: true; quiet?: true }) => {
      if (m.stopped) stopped();
      if (m.quiet) quieted();
      if (m.listening !== undefined) on.listening(m.listening);
      for (const args of m.usage ?? []) on.usage(args);
      if (m.setting) on.setting(m.setting[0], m.setting[1]);
      if (m.seen) on.seen(...m.seen);
      if (m.look) on.look(m.look);
      if (m.health) on.health(m.health[0], m.health[1]);
    });
    front.on('error', (err) => console.error(`Front thread failed: ${thrown(err).stack ?? err}`));
    // It holds the port: without it nothing answers, so the server exits and systemd starts it again, the socket holding requests meanwhile.
    front.once('exit', (code) => {
      stopped();
      quieted();
      if (stopping) return;
      console.error(`Front thread stopped (exit code ${code}): exiting so systemd starts the server again.`);
      process.exit(1);
    });
  });
  return {
    stop() {
      stopping = true;
      if (!front) {
        stopped();
        quieted();
      } else front.postMessage('stop');
      return drained;
    },
    /** Resolves once no reader thread is still starting: the process must not exit while one is (src/reader.ts, #1625). */
    quiet,
    /** A warm handover (#1170): stop accepting, keep open connections, and send all their requests to the main thread. */
    release() {
      front?.postMessage('release');
    },
    /** `counted`: the change `coming()` already counted. */
    publish(d: SnapDelta, counted = false) {
      post({ snap: d }, counted);
    },
    /** A snapshot change is made and will be published within this run of the main thread: no reader answers without it. */
    coming() {
      if (early) return; // counted when it is posted: nothing is asked before the front thread exists
      announced++;
      Atomics.add(posted, 0, 1);
    },
    /** The front end's files as loaded (at the start and on each SIGHUP): the front thread serves them from then on. */
    statics(s: Statics) {
      post({ statics: s });
    },
  };
}

if (!isMainThread && workerData?.front) runFront(workerData.front as FrontOptions & { sock: string; posted: Int32Array });

/**
 * Every answer carries the server's own time (#1752): `Server-Timing: app;dur=<ms>`, from the request's arrival to its
 * head going out, so the page's slow-load recorder (public/slow-moments.js) can tell server time from network and tab
 * time. The front thread stamps all it answers (its files, readers' answers, main's, whose own stamp it replaces); the
 * main thread stamps its own for when it listens alone (CITADEL_FRONT=0). An answer-time probe's (PROBE_HEADER) also
 * says when it reached each thread and when its answer left, `X-Citadel-<who>-At: <in> <out>` (src/answer-time.ts).
 */
export function stampServerTime(res: ServerResponse, who: 'front' | 'main'): void {
  const t0 = performance.now(),
    arrived = res.req.headers[PROBE_HEADER] ? monoMs() : null;
  const writeHead = res.writeHead;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    if (!this.headersSent) this.setHeader('Server-Timing', `app;dur=${(performance.now() - t0).toFixed(1)}`);
    if (!this.headersSent && arrived !== null) this.setHeader(`X-Citadel-${who}-At`, `${arrived} ${monoMs()}`);
    return (writeHead as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as ServerResponse['writeHead'];
}

/** Bodies up to this size are read whole before going to the main thread (pass, in runFront). */
const SMALL_BODY = 1024 * 1024;

function runFront(opts: FrontOptions & { sock: string; posted: Int32Array }) {
  const toMain = new Agent({ keepAlive: true });
  const answerMs = opts.answerMs ?? READER_ANSWER_MS,
    stuckMs = opts.stuckMs ?? READER_STUCK_MS;

  /** The request's headers for the main thread: any client copy of its own two headers dropped, the connection's own addresses set. */
  const mainHeaders = (req: IncomingMessage, keepUpgrade = false) => {
    const h: IncomingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (k !== PEER_HEADER && k !== LOCAL_HEADER && (keepUpgrade || !HOP.has(k))) h[k] = v;
    h[PEER_HEADER] = req.socket.remoteAddress ?? '';
    h[LOCAL_HEADER] = `${req.socket.localAddress ?? ''} ${req.socket.localPort ?? ''}`;
    return h;
  };

  // over: told once main is done with a read of its own. A client that goes doesn't end it: main may be about to run it all the same.
  const pass = (req: IncomingMessage, res: ServerResponse, over?: () => void) => {
    const up = request({ agent: toMain, socketPath: opts.sock, method: req.method, path: req.url, headers: mainHeaders(req) }, (r) => {
      if (over && res.destroyed) return void r.resume();
      const headers: IncomingHttpHeaders = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.has(k) && k !== 'server-timing'));
      if (/\bclose\b/i.test(r.headers.connection ?? '')) headers.connection = 'close'; // the main thread ends this connection: so does the front
      res.writeHead(r.statusCode ?? 502, r.statusMessage, headers as Record<string, string | string[]>);
      res.flushHeaders(); // a live stream's headers go now, before its first event
      r.pipe(res, { end: false });
      if (over) res.once('close', () => r.resume()); // after pipe's own, which pauses it
      // An answer before the whole body (a refused upload) ends once the rest is read: ended with it unread, the
      // connection resets and a client still sending never sees the answer. requestTimeout bounds it.
      r.once('end', () => {
        if (req.complete) return void res.end();
        req.unpipe(up);
        req.resume();
        req.once('end', () => res.end());
      });
      r.once('close', () => {
        if (!r.complete) res.destroy();
      });
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' }).end('The server is restarting: try again in a moment');
      else res.destroy();
    });
    // A client that goes (a closed page's live stream) closes the main thread's side too.
    res.once('close', () => {
      if (!res.writableFinished && !over) up.destroy();
    });
    if (over) up.once('close', over);
    // A small body goes with its head in one write: main may refuse from the head alone and close, and a body written
    // after that would fail the request here (a 502) before main's answer is read. Anything else streams, its head
    // sent at once, since main may answer from it alone (an upload refused by its size) before any body comes.
    const size = Number(req.headers['content-length']);
    if (size > 0 && size <= SMALL_BODY) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.once('end', () => up.end(Buffer.concat(chunks)));
    } else {
      up.flushHeaders();
      req.pipe(up);
    }
  };

  // The readers' snapshot (Snapshot), whole for a reader that starts, and each change main posts passed on in order.
  const snap = emptySnapshot();
  const applied = [0, 0]; // as opts.posted: snapshot changes, the front end's files
  let statics: Statics | null = null;
  // Every change main posted before this request is applied first: false if one is still on its way.
  const caughtUp = (slot: 0 | 1) => {
    for (let m; Atomics.load(opts.posted, slot) !== applied[slot] && (m = receiveMessageOnPort(parentPort!)); ) fromMain(m.message);
    return Atomics.load(opts.posted, slot) === applied[slot];
  };

  // Readers: started here, so their answers never wait on the main thread.
  // open: what it was asked and hasn't answered, oldest first: the oldest is the one it is busy with.
  // late: it missed an answer's deadline and gets no more requests until it posts something again.
  // silent: it was silent for stuckMs and another was started in its place; it stays until that is ready, or it is heard
  // again (one that was only slow on disk, #2003). ended: terminated here.
  // stuck: its thread is alive but a read it was asked 2 x stuckMs ago has no answer (#2086); replaced like a silent
  // one, and nothing takes it back: what it holds is lost to it.
  // starting: resolves when the thread has said it is ready, or has died. A thread that hasn't is still evaluating its
  // module (it opens the database and hashes the sign-in keys there), and killing one then aborts the whole process:
  // V8's "Check failed: !is_null()", SIGTRAP, so the server dies on a signal instead of exiting 0 (#1625).
  type Reader = { worker: Worker; ready: boolean; late: boolean; silent: boolean; stuck: boolean; ended: boolean; heard: number; open: Map<number, { a: Ask; at: number; done: (got: Answer | null) => void }>; starting: Promise<void> };
  // A page read, and the readers asked for it so far. want: the snapshot changes main had posted when it came, which a
  // reader needs first. why: no reader can answer it, so it is main's.
  type Ask = { req: IncomingMessage; res: ServerResponse; asked: Set<Reader>; timer: NodeJS.Timeout; want: number; why?: string };
  const readers = new Set<Reader>();
  const asks = new Set<Ask>();
  let nextId = 1;
  // When the first reader of this process was ready; 0 until then.
  let upAt = 0;
  let failures = 0;
  let stopping = false;
  let released = false; // a warm handover's: every request goes to the main thread, which passes it on
  const end = (r: Reader) => {
    r.ended = true;
    void r.worker.terminate();
  };
  // Once there are enough that answer, the silent ones go, and any over: a silent one that came back outlives its replacement.
  const trim = () => {
    const up = [...readers].filter((r) => r.ready && !r.silent && !r.ended);
    if (up.length < opts.readers) return;
    for (const r of readers) if (r.ready && r.silent && !r.ended) end(r);
    for (const r of up.slice(opts.readers)) end(r);
  };
  // At most twice opts.readers threads: one stuck in a disk read outlives its termination until the read ends.
  const fill = () => {
    const coming = () => [...readers].filter((r) => !r.ended && !(r.ready && r.silent)).length;
    while (!stopping && coming() < opts.readers && readers.size < 2 * opts.readers) startReader(true);
  };
  const startReader = (again = false) => {
    let started_up!: () => void;
    const r: Reader = {
      worker: new Worker(new URL('./reader.ts', import.meta.url), { workerData: { reader: opts.reader, snap } }),
      ready: false,
      late: false,
      silent: false,
      stuck: false,
      ended: false,
      heard: Date.now(),
      open: new Map(),
      starting: new Promise<void>((done) => (started_up = done)),
    };
    readers.add(r);
    const started = Date.now();
    r.worker.on('message', (m: { ready?: true; alive?: true; id?: number; answer?: Answer | null; usage?: unknown[][]; setting?: [string, unknown]; seen?: [string, number, string[]]; look?: number }) => {
      const back = !r.stuck && (r.late || r.silent || m.ready);
      r.heard = Date.now();
      if (!r.stuck) r.late = r.silent = false;
      if (m.ready) {
        r.ready = true;
        upAt ||= Date.now();
        started_up();
        failures = 0;
        if (again) console.log('Reader thread started again: ready.');
      }
      if (m.id !== undefined) {
        const [first] = r.open.keys();
        r.open.get(m.id)?.done(m.answer ?? null);
        r.open.delete(m.id);
        // The next one starts now: its wait behind this one is no sign of a stuck thread.
        const next = r.open.values().next().value;
        if (first === m.id && next) next.at = Date.now();
      }
      if (m.usage || m.setting || m.seen || m.look) parentPort!.postMessage({ usage: m.usage, setting: m.setting, seen: m.seen, look: m.look });
      if (back) trim();
      if (back || m.id !== undefined) for (const a of asks) give(a);
    });
    r.worker.on('error', (err) => console.error(`Reader thread failed: ${thrown(err).stack ?? err}`));
    r.worker.once('exit', (code) => {
      readers.delete(r);
      started_up();
      const left = [...r.open.values()];
      r.open.clear();
      // One that died: another reader is asked, but a page that kills them (onDeath) is refused, since asked again it would
      // kill more, and in the main thread it would take the server down. One replaced: the read it was stuck on is asked
      // again by the page, the rest of another reader here.
      const urls = left.map(({ a }) => a.req.url ?? '');
      if (!r.ended) for (const [url, d] of onDeath(urls, recent)) died.set(url, d);
      else if (left.length) settle(left[0].a, () => busy(left[0].a.res));
      if (stopping) {
        for (const a of asks) give(a);
        return;
      }
      if (r.ended) {
        console.log('Reader thread replaced: the old one is gone.');
        for (const a of asks) give(a);
        return fill(); // the cap may have held one back
      }
      // One that dies at once again and again (a database it can't open) waits longer each time, at most a minute.
      if (Date.now() - started < stuckMs) failures++;
      const wait = Math.min(60_000, failures ? 1000 * 2 ** Math.min(failures, 6) : 0);
      console.error(`Reader thread stopped (exit code ${code}): starting another${wait ? ` in ${wait / 1000} s` : ''}.`);
      setTimeout(fill, wait).unref();
      for (const a of asks) give(a);
    });
  };
  for (let i = 0; i < opts.readers; i++) startReader();
  // A reader whose thread stopped answering (a read that never ends, or a swamped disk) is replaced.
  setInterval(() => {
    for (const r of readers) {
      // Alive, and a read it was asked long ago still has no answer: every read gets one within 6 x answerMs (src/reader.ts,
      // wholeSteps: null at 5, let go after 1 more), so its requests are waiting on something that never comes (#2086).
      const oldest = r.open.values().next().value;
      if (r.ready && !r.silent && !r.ended && oldest && Date.now() - oldest.at > 2 * stuckMs) {
        r.stuck = r.silent = r.late = true;
        note('reader-stuck', `a reader thread is alive but hasn't answered a page read it was asked ${Math.round((Date.now() - oldest.at) / 1000)} s ago: replacing it once another is ready`);
        fill();
        continue;
      }
      if (r.silent || r.ended || Date.now() - r.heard <= stuckMs) continue;
      r.silent = r.late = true; // said once
      // One that has never said it is ready is still evaluating its module, and terminating it then aborts the whole
      // process (see Reader above), so it is left alone. Accepted: while a thread is wedged there (a database it can't
      // open) the reads it would have answered wait for the other readers, or the main thread (heardFrom), which beats
      // what this did before (#1625), which was to kill the server. The message that says it is ready puts it back
      // under this watch.
      if (!r.ready) console.error(`Reader thread hasn't started in ${Math.round((Date.now() - r.heard) / 1000)} s: leaving it to finish.`);
      else console.error(`Reader thread silent for ${Math.round((Date.now() - r.heard) / 1000)} s: replacing it once another is ready.`);
      fill();
    }
  }, 1000).unref();

  const forReader = (req: IncomingMessage) => req.method === 'GET' && !req.headers.authorization && !req.headers.upgrade && appHost(req, opts.appsDomain) === null && READER_PATHS.test((req.url ?? '').split('?')[0]);

  // Whether a reader can still be hoped for. None that can't ever open its database holds up the pages for good: they
  // go to the main thread, as before there were readers.
  const heardFrom = () => [...readers].some((r) => !r.ended && Date.now() - r.heard < 6 * stuckMs);
  const settle = (a: Ask, how: () => void) => {
    if (!asks.delete(a)) return;
    clearTimeout(a.timer);
    if (!a.res.destroyed) how();
  };
  // How many reads the main thread answered, by path and why, since the last record (#3081).
  const fallbacks = new Map<string, number>();
  const noteFallbacks = () => {
    if (!fallbacks.size) return;
    const what = [...fallbacks].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} x ${k}`);
    fallbacks.clear();
    parentPort!.postMessage({ health: ['reader-fallback', `Page reads the main thread answered since the last record: ${what.join('; ')}`] });
  };
  setInterval(noteFallbacks, FALLBACK_NOTE_MS).unref();
  let onMain = 0;
  /** Give the main thread the reads that are its own, at most MAIN_READS at once: between them it answers everyone else. */
  const pump = () => {
    for (const a of asks) {
      if (onMain >= MAIN_READS) return;
      if (!a.why) continue;
      const what = `${(a.req.url ?? '').split('?')[0].replace(/\d+/g, 'N')} (${a.why})`;
      fallbacks.set(what, (fallbacks.get(what) ?? 0) + 1);
      onMain++;
      // One still open after that long is waiting on something outside (a search's embedding), not holding the thread.
      const slow = setTimeout(() => over(), 4 * answerMs);
      let done = false;
      const over = () => {
        if (done) return;
        done = true;
        clearTimeout(slow);
        onMain--;
        pump();
      };
      settle(a, () => pass(a.req, a.res, over));
    }
  };
  // The pages readers died on.
  const died = new Map<string, Deaths>();
  const recent = (url: string) => {
    const d = died.get(url);
    return d && Date.now() - d.at < KILLER_MS ? d : undefined;
  };
  const deaths = (a: Ask) => recent(a.req.url ?? '')?.n ?? 0;
  // Never the main thread's: a page a reader died on, whatever its query (a chat's catch-up asks for newer events each time).
  const suspect = (a: Ask) => {
    const page = (url?: string) => (url ?? '').split('?')[0];
    return [...died].some(([url, d]) => page(url) === page(a.req.url) && Date.now() - d.at < KILLER_MS);
  };
  const pagesOpen = (r: Reader) => [...r.open.values()].filter((o) => !/\/memory(\?|$)/.test(o.a.req.url ?? '')).length;
  const main = (a: Ask, why: string) => {
    if (suspect(a)) return settle(a, () => busy(a.res)); // it may be what killed the reader, and would take the server down
    if (stopping || released) return settle(a, () => pass(a.req, a.res));
    a.why ??= why;
    pump();
  };
  /**
   * Ask a reader that is free to answer, if it has none yet or the one it has is stuck on another read; else it waits for
   * one. The read a reader is stuck on stays with it, so one that never ends can't take every reader.
   */
  const give = (a: Ask) => {
    if (!asks.has(a)) return;
    if (deaths(a) > 1) return settle(a, () => fatal(a));
    if (a.why) return main(a, a.why);
    if ([...a.asked].some((r) => !r.ended && readers.has(r) && (!r.late || [...r.open.values()][0]?.a === a))) return;
    // One a reader has died on waits for the next reader, and has it to itself: another that dies then was killed by this read.
    if (stopping || released || (!heardFrom() && !suspect(a))) return main(a, 'no reader is up');
    if (applied[0] < a.want && Atomics.load(opts.posted, 0) !== applied[0]) return; // fromMain gives it once they are here
    const room = (r: Reader) => (deaths(a) ? !r.open.size : pagesOpen(r) < READER_ASKS && ![...r.open.values()].some((o) => deaths(o.a)));
    let best: Reader | null = null;
    for (const r of readers) if (r.ready && !r.late && !r.ended && room(r) && !a.asked.has(r) && (!best || r.open.size < best.open.size)) best = r;
    if (!best) return;
    const r = best,
      id = nextId++;
    a.asked.add(r);
    const timer = setTimeout(() => {
      r.late = true;
      give(a);
    }, answerMs);
    const done = (got: Answer | null) => {
      clearTimeout(timer);
      if (!got) return main(a, "a reader couldn't");
      died.delete(a.req.url ?? '');
      settle(a, () => {
        a.res.setHeader('X-Citadel-Answered', 'reader'); // for tests and probes: who answered
        a.res.writeHead(got.status, got.headers);
        a.res.end(got.body);
      });
    };
    r.open.set(id, { a, at: Date.now(), done });
    r.worker.postMessage({ id, method: a.req.method, url: a.req.url, headers: a.req.headers, deaths: deaths(a) });
  };
  // After a start on a busy box the first reader takes longer than that to load: a read waits for it (or, once none can be
  // hoped for, goes to the main thread), since callers that aren't the page don't ask again.
  const tooLong = (a: Ask) => {
    // One that came up meanwhile gets the whole wait to answer, counted from then.
    const left = upAt ? upAt + 4 * answerMs - Date.now() : answerMs;
    if (left <= 0 || a.why) return settle(a, () => busy(a.res, a.why && `the main thread had no time for a page read that is its own (${a.why})`));
    a.timer = setTimeout(() => tooLong(a), left);
    give(a);
  };
  const ask = (req: IncomingMessage, res: ServerResponse) => {
    // So every change main posted reaches the reader before the request does (give).
    caughtUp(0);
    const a: Ask = { req, res, asked: new Set(), timer: setTimeout(() => tooLong(a), 4 * answerMs), want: Atomics.load(opts.posted, 0) };
    asks.add(a);
    res.once('close', () => settle(a, () => {}));
    give(a);
  };
  // Loud (#2086: 30 minutes of 503s left nothing in the journal): one journal line and one health_events row per kind a
  // minute at most, like db-read-stale, with what the readers were waiting on.
  const noted = new Map<string, number>();
  let busied = 0;
  const note = (kind: string, what: string) => {
    if (Date.now() - (noted.get(kind) ?? 0) < READER_NOTE_MS) return;
    noted.set(kind, Date.now());
    const s = opts.reader.shared as BigInt64Array | null | undefined;
    const steps = s ? `steps opened ${Atomics.load(s, 4)}, closed ${Atomics.load(s, 3)}, ${Atomics.load(s, 2) - Atomics.load(s, 0)} queued DB writes` : 'no write worker';
    const open = [...readers].map((r) => `${r.open.size}${r.ended ? ' (ended)' : r.stuck ? ' (stuck)' : r.silent ? ' (silent)' : r.late ? ' (late)' : ''}`).join(', ');
    const text = `${what}; ${busied} page reads told to retry (503) since the last record; ${steps}; readers' unanswered asks: ${open || 'no readers'}`;
    busied = 0;
    console.error(`Page reads: ${text}.`);
    parentPort!.postMessage({ health: [kind, text] });
  };
  // No reader in time: the page asks again (public/base.js).
  const busy = (res: ServerResponse, what = 'no reader answered a page read in time') => {
    busied++;
    note('reader-busy', what);
    return busyAnswer(res);
  };
  const fatal = (a: Ask) => {
    note('reader-died', `two reader threads died on one page read, refused: ${(a.req.url ?? '').split('?')[0]}`);
    a.res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Citadel-Answered': 'front' }).end(JSON.stringify({ error: 'This page crashed what was reading it, twice. It is in the health log' }));
  };
  const busyAnswer = (res: ServerResponse) => res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '1', 'X-Citadel-Answered': 'front' }).end(JSON.stringify({ error: 'The server is waiting for its disk: try again in a moment', retry: true }));

  // The front end's files (#1628), as main last loaded them; a test's `citadel-test-reader=main` asks main for the reference.
  const testHooks = !!opts.reader.testHooks;
  const serveStatic = (req: IncomingMessage, res: ServerResponse) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.upgrade || (testHooks && /[?&]citadel-test-reader=main\b/.test(req.url ?? ''))) return false;
    const file = staticName(req.url ?? '/', appHost(req, opts.appsDomain) !== null);
    const held = statics;
    if (!file || !caughtUp(1) || !held || !Object.hasOwn(held.files, file)) return false;
    const answer = (off: boolean) => {
      const a = staticAnswer(held, file, req.headers, off)!;
      res.writeHead(a.status, { ...a.headers, 'X-Citadel-Answered': 'front' });
      res.end(a.body);
    };
    // Only the service worker looks at the disk, for its off switch (src/shell.ts), and not on this thread.
    if (file === 'sw.js') void shellOff(held.dataDir).then(answer);
    else answer(false);
    return true;
  };

  const front = createServer({ shouldUpgradeCallback: (req) => upgrades(req, opts.appsDomain) }, (req, res) => {
    stampServerTime(res, 'front');
    // test/answer-time.test.ts: this thread held busy, as /api/test/block holds main.
    const held = testHooks && /[?&]citadel-test-front-block=(\d+)/.exec(req.url ?? '');
    if (held) for (const until = Date.now() + Math.min(Number(held[1]), 5000); Date.now() < until; );
    try {
      if (released) pass(req, res);
      else if (forReader(req)) ask(req, res);
      else if (!serveStatic(req, res)) pass(req, res);
    } catch (err) {
      console.error(`Front thread: ${(err as Error)?.stack ?? err}`);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  // Websockets (contraptions'): the request head goes to the main thread as it came, then the bytes both ways.
  front.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const up = connect(opts.sock);
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (const [k, v] of Object.entries(mainHeaders(req, true))) for (const one of Array.isArray(v) ? v : [v]) if (one !== undefined) lines.push(`${k}: ${one}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) up.write(head);
    up.pipe(socket).pipe(up);
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    up.once('close', () => socket.destroy());
    socket.once('close', () => up.destroy());
  });
  front.requestTimeout = 30 * 60_000; // as the main thread's: a 200 MB attachment on a slow uplink
  front.on('error', (err) => {
    console.error(`Front thread can't listen: ${err.message}`);
    process.exit(1);
  });
  const listening = () => parentPort!.postMessage({ listening: (front.address() as { port: number }).port });
  if (opts.fd !== undefined) front.listen({ fd: opts.fd }, listening);
  else front.listen(opts.port ?? 0, opts.host, listening);

  function fromMain(m: 'stop' | 'release' | { snap: SnapDelta } | { statics: Statics }) {
    if (m === 'release') {
      // net's close, not http's, which would also close an idle connection whose request isn't read yet (ECONNRESET).
      released = true;
      for (const a of asks) give(a);
      NetServer.prototype.close.call(front);
      return;
    }
    if (m !== 'stop' && 'statics' in m) {
      statics = m.statics;
      applied[1]++;
      return;
    }
    if (m !== 'stop') {
      applySnap(snap, m.snap);
      applied[0]++;
      for (const r of readers) r.worker.postMessage(m);
      for (const a of asks) give(a);
      return;
    }
    // New connections wait in systemd's socket for the next server; open ones finish what they asked, readers' and
    // the main thread's alike (it keeps listening until told this is done), then the main thread exits.
    stopping = true;
    noteFallbacks();
    for (const a of asks) give(a); // those no reader has: the main thread's, within the stop's grace
    front.close(() => {
      // At once: the main thread closes its own connections when it hears this, and holding it back for the readers
      // below would hold every open connection open with it.
      parentPort!.postMessage({ stopped: true });
      void (async () => {
        // Each reader finishes starting first: one killed mid-start takes the whole process down with it (see Reader
        // above). The main thread waits for `quiet` before it exits, with a cap, so a reader that never starts only
        // slows the restart down.
        await Promise.all([...readers].map((r) => r.starting));
        for (const r of readers) void r.worker.terminate();
        parentPort!.postMessage({ quiet: true });
      })();
    });
    front.closeIdleConnections();
    setInterval(() => front.closeIdleConnections(), 50).unref();
  }
  parentPort!.on('message', fromMain);
}
