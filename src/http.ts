// HTTP plumbing for the API: one error type, JSON in and out, and the checks on what a request sends.
import { setTimeout as sleep } from 'node:timers/promises';
import type { RepoToolsReader } from './ci-tools-repo.ts';
import type { HeavyPlacer } from './heavy-place.ts';
import type { RunnerPool } from './runner-pool.ts';
import type { PoolBackup } from './pool-backup.ts';
import type { Answer, Ask } from './scheduler.ts';
import type { OwnerCount } from './sched-outside.ts';
import type { PcMeter } from './pc-meter.ts';
import type { OwnerBusy } from './owner-busy.ts';
import type { TestBoxes } from './test-box.ts';
import type { YouTubeReads } from './youtube-reads.ts';
import type { BuildPlacer } from './heavy-builds.ts';
import type { HeavyBook } from './heavy-book.ts';
import type { BookedNow } from './booked-now.ts';
import type { HeavyNow } from './heavy-now.ts';
import type { MachineCopies } from './machine-away.ts';
import type { HeldStarts } from './held-starts.ts';
import type { TestCounts } from './waits.ts';
import type { Presence } from './presence.ts';
import type { ClaudeLink } from './claude-link.ts';
import type { CodexLink } from './codex-link.ts';
import type { GeminiLink } from './gemini-link.ts';
import type { Contraptions } from './contraptions.ts';
import type { Fcm } from './fcm.ts';
import type { AppServices } from './app-services.ts';
import type { ContraptionTurns } from './contraption-turns.ts';
import type { ErrorDigest } from './contraption-errors.ts';
import type { Landings } from './land.ts';
import type { MinionJobs } from './minion-jobs.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { gzip, gzipSync } from 'node:zlib';
import { LOCAL_HEADER, MIN_GZIP_BYTES, PEER_HEADER } from './front.ts';
// ownPath's one copy is the front thread's, which serves the front end's files by it (#1628).
export { ownPath } from './front.ts';
// Types only: this module loads nothing of the app's, so any module can import it.
import type { Auth, Session } from './auth.ts';
import type { BranchStatus } from './branch.ts';
import type { Builds } from './builds.ts';
import type { CabalCards } from './cabal-cards.ts';
import type { Artifact, ContraptionRow, Machine, Project, Store, Ticket, TicketFields, User } from './db.ts';
import type { FilesPage } from './files-page.ts';
import type { MachineRelay } from './machines.ts';
import type { ServerToolSessions } from './server-tools.ts';
import type { MachineJobs } from './machine-jobs.ts';
import type { KitSync } from './kit-sync.ts';
import type { GithubLink } from './github-link.ts';
import type { OpenRouter } from './openrouter.ts';
import type { OutsideSpend } from './outside-spend.ts';
import type { Secrets } from './secrets.ts';
import type { RepoAccess } from './repo-access.ts';
import type { CiLoad } from './ci-load.ts';
import type { CiHealth } from './ci-health.ts';
import type { RunnerJobs, RunnerTokens } from './ci-runner.ts';
import type { RunnerSlots } from './runner-slots.ts';
import type { ChunkedUploads } from './chunked-uploads.ts';
import type { CiNumbers } from './ci-numbers.ts';
import type { CodeCounts } from './code-counts.ts';
import type { WorkFlow } from './work-flow.ts';
import type { CiStore } from './ci-store.ts';
import type { Previews } from './previews.ts';
import type { Reaper } from './reaper.ts';
import type { Releases } from './releases.ts';
import type { ApkBuilds } from './apk-build.ts';
import type { DesktopFeeds } from './desktop-feed.ts';
import type { Launchers } from './desktop-launcher.ts';
import type { AutoDeploy } from './auto-deploy.ts';
import type { Rollback } from './rollback.ts';
import type { FastMode } from './fast-mode.ts';
import type { ShipHolds } from './ship-hold.ts';
import type { UrgentFixes } from './urgent-fixes.ts';
import type { Waits } from './waits.ts';
import type { Pusher, PushTrigger } from './push.ts';
import type { Runner } from './runner.ts';
import type { Schedule } from './schedules.ts';
import type { Embed } from './memory.ts';
import type { UltraReviews } from './ultrareview.ts';
import type { SideAsks } from './side-ask.ts';
import type { Outbox } from './outbox.ts';
import type { Chain, LiveWaiters, TimedWakes } from './wake.ts';
import type { ClientErrors, DeployWatch } from './deploy-watch.ts';
import type { Facts } from './attention.ts';
import type { StatusPage } from './status-page.ts';
import { cleanMachineNames, machineNamesFor, namedTools } from './turn-tools.ts';

/** An answer with a status: what any route or module throws to refuse a request. */
export class HttpError extends Error {
  status: number;
  /** A 5xx the server gives on purpose about something outside it (a lent machine that's offline): not a server fault, so the deploy watch doesn't count it. */
  expected: boolean;
  /** Fields sent beside `error`, for the page to act on. */
  extra?: Record<string, unknown>;

  constructor(status: number, message: string, expected = false, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.expected = expected;
    this.extra = extra;
  }
}

export const SECURITY_HEADERS = {
  // blob: lets the composer preview pasted images before they are sent. frame-ancestors 'self': a
  // contraption's installed window shows Citadel's page in a frame over its own (rail.js, #311).
  'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};

/** With APPS_DOMAIN (src/apps.ts): Citadel's pages frame contraptions on their own hosts, and a contraption's installed window frames Citadel's. */
export function framedWithApps(domain: string) {
  SECURITY_HEADERS['Content-Security-Policy'] = SECURITY_HEADERS['Content-Security-Policy'].replace("frame-ancestors 'self'", `frame-src 'self' *.${domain}; frame-ancestors 'self' *.${domain}`);
}

// Responses to browsers that accept gzip. Caddy passes bodies through as they are, and a long
// thread's history is megabytes of JSON that gzips about 4x.
export const acceptsGzip = new WeakSet<ServerResponse>();

/**
 * The DB writes each request made, for the write worker (src/db-writer.ts, #795): `request` holds the last one's number
 * until its response is sent (`done`: work it started that outlives it, a turn, no longer counts), and `landed`, set by
 * the worker, is null once they have all landed, else a promise of it, or of false after 30 s. The response to a write
 * waits for them, off the event loop (#1244), so the client's next request, or a client reading the file, finds them;
 * past those 30 s it says they aren't saved yet, never OK. A GET's doesn't wait (#3080: one whose saves the next
 * request needs awaits `ownWrites()`). Then a moment for everyone else's, as a read does. A handler that answers from rows it just wrote awaits `ownWrites()`
 * first: a read on the server's thread waits only READ_WAIT_MS for them, so it never holds every other request.
 */
export const writes = {
  request: new AsyncLocalStorage<{ seq: number; done?: boolean }>(),
  landed: null as ((everyone?: boolean) => Promise<boolean> | null) | null,
  /** Waits a moment for anyone's queued writes, as a read does (#795). */
  settle: null as (() => void) | null,
};
/**
 * Wait for this request's own DB writes, however long they take: a handler that re-reads rows it just wrote awaits this
 * first. It never gives up, as what comes after it (a kickoff, ending a session) must still happen (#3080).
 */
export const ownWrites = async () => {
  while ((await writes.landed?.()) === false);
};
/** Not a 503, which some callers send again by themselves: the write is still queued, so that could do it twice. */
const STILL_SAVING = 'Not saved yet: the disk is very slow right now. It may still go through, so check before you try again';
/** Whether no one's DB writes are queued within `ms`: work that saves on the server's thread is put off while one is stuck (#3080). */
export const landedWithin = async (ms: number): Promise<boolean> => {
  const until = Date.now() + ms;
  for (let p; (p = writes.landed?.(true)); ) {
    if (Date.now() >= until) return false;
    await Promise.race([p, sleep(until - Date.now(), undefined, { ref: false })]);
  }
  return true;
};
/** A write on the server's thread that gave up on a stuck disk (src/db-writer.ts): nothing of it was saved. */
export class NotSaved extends HttpError {}
/** Why an insert whose name must be new failed: `taken`, unless the disk refused it (#3080). */
export const nameTaken = (err: unknown, taken: string) => (err instanceof NotSaved ? err : new HttpError(409, taken));
/**
 * `f`, one write on the server's thread that nobody would ask for again (a ship landed, a machine connected): run now, and
 * if a stuck disk refuses it, again once the queue has moved, off the event loop. All of `f` runs again, so it holds that
 * write and nothing that can't be repeated (#3080).
 */
export const untilSaved = async <T>(f: () => T): Promise<T> => {
  for (;;) {
    try {
      return f();
    } catch (err) {
      if (!(err instanceof NotSaved)) throw err;
    }
    await sleep(250);
    await landedWithin(30_000);
  }
};
/**
 * Run `f` once no one's DB writes are queued: for a read-then-write of a row another request may have just written
 * (two strikes on one message, sent at once). The last check and `f` run with no await between, so two of these never
 * both read before either has written. Still queued after 30 s: a 503 rather than `f` on stale data.
 */
export const afterAllWrites = async <T>(f: () => T): Promise<T> => {
  const until = Date.now() + 30_000;
  for (let p; (p = writes.landed?.(true)); ) {
    if (Date.now() >= until) throw new HttpError(503, 'The database is still writing: try again in a moment');
    await p;
  }
  return f();
};
// Responses held back for their request's writes: a second send (the error handler's, after a throw) is dropped.
const held = new WeakSet<ServerResponse>();

/** Send a whole body, gzipped when the browser accepts it and it is big enough to be worth it. */
export function send(res: ServerResponse, status: number, headers: Record<string, string>, body: string | Buffer) {
  if (held.has(res)) return;
  // A read only notes things (a visit, a first look), so its answer never waits for the disk to take them (#3080).
  // Nor does a 503, which says nothing was done: it waited its 2 s already.
  const own = res.req?.method === 'GET' || status === 503 ? null : writes.landed?.();
  const req = writes.request.getStore();
  if (req) req.done = true;
  if (own) {
    held.add(res);
    return void own.then((saved) => {
      held.delete(res);
      // A fallback that writes its own headers (an error page) may have answered meanwhile. Sent now even if the
      // wait timed out: a second hold would wait again, and again.
      if (res.destroyed || res.headersSent) return;
      if (saved || status >= 400) return deliver(res, status, headers, body);
      deliver(res, 500, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify({ error: STILL_SAVING }));
    });
  }
  deliver(res, status, headers, body);
}

/**
 * Bodies up to this are gzipped right here: 0.4 ms for 40 KB, 1.5 ms at the limit. Node's shared thread pool, the other
 * way, costs a wait for a core, which on a busy box held the smallest answers for 0.1 to 2 s (#2892).
 */
const GZIP_HERE_BYTES = 128 * 1024;

function deliver(res: ServerResponse, status: number, headers: Record<string, string>, body: string | Buffer) {
  writes.settle?.();
  const buf = typeof body === 'string' ? Buffer.from(body) : body;
  if (buf.length < MIN_GZIP_BYTES || !acceptsGzip.has(res)) {
    res.writeHead(status, { Vary: 'Accept-Encoding', ...headers });
    return res.end(buf);
  }
  if (buf.length <= GZIP_HERE_BYTES) {
    res.writeHead(status, { Vary: 'Accept-Encoding', ...headers, 'Content-Encoding': 'gzip' });
    return res.end(gzipSync(buf, { level: 6 }));
  }
  gzip(buf, { level: 6 }, (err, zipped) => {
    if (res.destroyed) return;
    if (err) {
      res.writeHead(status, { Vary: 'Accept-Encoding', ...headers });
      return res.end(buf);
    }
    res.writeHead(status, { Vary: 'Accept-Encoding', ...headers, 'Content-Encoding': 'gzip' });
    res.end(zipped);
  });
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body);
  const answer = () => send(res, status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }, text);
  const wait = holds.get(res)?.();
  if (wait) void wait.then(answer);
  else answer();
}

const holds = new WeakMap<ServerResponse, () => Promise<unknown> | undefined>();

/** json() answers `res` only once what `pending` then names has settled (it must not reject): a minion's card, written for its link check. */
export function holdReply(res: ServerResponse, pending: () => Promise<unknown> | undefined) {
  holds.set(res, pending);
}

/** An answer whose JSON a worker already wrote (src/off-thread-reads.ts). */
export function jsonText(res: ServerResponse, text: string) {
  send(res, 200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, text);
}

/**
 * JSON for work that may outlast a fetch's patience (undici: 5 minutes for the headers, and 5 between pieces of the body):
 * once it runs past `beatMs`, a 200 goes out with a space every beat, which JSON.parse skips, and the value follows.
 * Past the first beat the status can't change, so work that fails then cuts the answer off.
 */
export async function slowJson(res: ServerResponse, work: Promise<unknown>, beatMs = 60_000) {
  const beat = setInterval(() => {
    if (!res.headersSent) res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.write(' ');
  }, beatMs);
  try {
    const value = await work;
    if (res.headersSent) res.end(JSON.stringify(value));
    else json(res, 200, value);
  } catch (err) {
    if (!res.headersSent) throw err;
    res.destroy();
  } finally {
    clearInterval(beat);
  }
}

/** A request's JSON body: always an object, so a route reads its fields and narrows each one it uses. */
export type JsonBody = Record<string, unknown>;

export async function readJson(req: IncomingMessage, maxBytes = 1_000_000): Promise<JsonBody> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'Expected application/json');
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  // Every route reads fields off it: `null` would be a TypeError there, answered as a 500.
  if (!isRecord(body)) throw new HttpError(400, 'Expected a JSON object');
  return body;
}

/** A request's URL; a 400 for one that can't be parsed or decoded (`//`, `/%`) rather than a crash. */
export function requestUrl(req: IncomingMessage): URL {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    decodeURIComponent(url.pathname);
    return url;
  } catch {
    throw new HttpError(400, 'Bad request');
  }
}

export function clientIp(req: IncomingMessage): string {
  // Caddy appends the real client address, so only the right-most entry is trustworthy.
  const fwd = req.headers['x-forwarded-for'];
  const last = typeof fwd === 'string' ? fwd.split(',').pop()!.trim() : '';
  return last || connection(req).remote || '?';
}

/** Answer with a whole file, no ranges. A client that goes away mid-file ends it quietly. */
export async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, size: number, headers: Record<string, string>): Promise<void> {
  res.writeHead(200, { ...headers, 'Content-Length': size, 'X-Content-Type-Options': 'nosniff' });
  if (req.method === 'HEAD') return void res.end();
  await pipeline(createReadStream(file), res).catch(() => {});
}

/** True once the main thread listens behind the front thread (src/front.ts), on a local socket only it can reach. */
export const front = { on: false };

/**
 * The client connection's addresses. Behind the front thread the main thread's connection is a local socket with
 * none, so they come from the front thread's headers, which it always replaces: a client can't set them.
 */
export function connection(req: IncomingMessage): { remote?: string; localAddress?: string; localPort?: number } {
  if (!front.on) return { remote: req.socket.remoteAddress, localAddress: req.socket.localAddress, localPort: req.socket.localPort };
  const [localAddress, localPort] = String(req.headers[LOCAL_HEADER] ?? '').split(' ');
  return { remote: String(req.headers[PEER_HEADER] ?? '') || undefined, localAddress: localAddress || undefined, localPort: Number(localPort) || undefined };
}

/**
 * Citadel's public address where there is no request (a prompt's links): CITADEL_PUBLIC_URL, else https://citadel.zip.
 * Null in a dev copy or preview (`preview`) without that setting, which answers on its own host.
 */
export function publicAddress(preview = false): string | null {
  return process.env.CITADEL_PUBLIC_URL?.trim().replace(/\/+$/, '') || (preview ? null : 'https://citadel.zip');
}

/**
 * Citadel's public address, for a link that goes out to someone else (invites, resets, a machine's setup line, the desktop feed,
 * previews), whichever address the person making it opened: publicAddress, else the host a dev copy or preview was reached at.
 * Links that only work on the page already open stay on location.origin.
 */
export function publicOrigin(req: IncomingMessage, preview = false): string {
  return publicAddress(preview) ?? `${isSecure(req) ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`;
}

export function isSecure(req: IncomingMessage): boolean {
  return req.headers['x-forwarded-proto'] === 'https';
}

/** One of a fixed set of values, or null when empty. */
export function oneOf(v: unknown, allowed: readonly string[], field: string): string | null {
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new HttpError(400, `${field} must be one of: ${allowed.join(', ')}`);
  return v;
}

/** A JSON object (not an array or null), its fields read as unknown. */
export function isRecord(v: unknown): v is JsonBody {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** `Number.isInteger` as a type guard, for a body's field. */
export function isInt(v: unknown): v is number {
  return Number.isInteger(v);
}

export function buildNumber(v: unknown): number | null {
  if (v === null || v === '') return null;
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 9999) throw new HttpError(400, 'Build must be a whole number from 1 to 9999');
  return v as number;
}

/** A minion's Workflow switch (#359) as stored: true is 1; false, null or "" is 0. A Taskmaster never gets it. */
export function workflowSwitch(v: unknown, ticket?: { kind: string }): number {
  if (v === null || v === '' || v === false) return 0;
  if (v !== true) throw new HttpError(400, 'Workflow must be true or false');
  if (ticket?.kind === 'coordinator') throw new HttpError(400, 'Only minions can use the Workflow tool');
  return 1;
}

/**
 * The machines a minion names (#2351), checked against what its scheme can name (src/turn-tools.ts machineNamesFor). A name already on
 * the minion's list stays allowed, so a machine since removed or no longer lent can be kept while another is taken off.
 */
export function machinePicks(store: Store, ticket: { kind: string; project_id: number; machines?: string }, v: unknown): string {
  if (ticket.kind === 'coordinator') throw new HttpError(400, 'Only minions name machines');
  try {
    return cleanMachineNames(v, [...new Set([...machineNamesFor(store, ticket.project_id), ...namedTools(ticket.machines)])]);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
}

/** The media switch (#2351): true lists a minion's image and sound tools; false or null takes them off. */
export function mediaSwitch(v: unknown): number {
  if (v === null || v === '' || v === false) return 0;
  if (v !== true) throw new HttpError(400, 'media must be true or false');
  return 1;
}

/** One-tap replies: up to 3 short texts, stored as JSON; none (null or []) clears them. */
export function replyList(v: unknown): string | null {
  if (v === null || (Array.isArray(v) && !v.length)) return null;
  if (!Array.isArray(v) || v.length > 3) throw new HttpError(400, 'Replies must be a list of at most 3');
  return JSON.stringify(v.map((r) => str(r, 'Reply', 40)));
}

/** What a hand_off_land refusal for a missing summary says to do (#1820), so the second call is right first time. */
export const HANDOFF_FIX = ': call hand_off_land again with summary (what ships, one line), risk (low, medium or high), risk_reason (one line) and learned';

export function str(v: unknown, field: string, max = 200, fix = ''): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${field} is required${fix}`);
  if (v.length > max) throw new HttpError(400, `${field} is too long: ${v.length.toLocaleString('en')} characters, at most ${max.toLocaleString('en')}`);
  return v.trim();
}

// ---------- the route table ----------

/**
 * Who may call a route, besides a signed-in person ('person'): a scheme's Taskmaster, on its own scheme
 * and not on itself except to read ('taskmaster'); a minion, on itself or its own scheme ('minion'); any
 * thread on its own chat, the Taskmaster included ('self').
 */
export type Who = 'person' | 'taskmaster' | 'minion' | 'self';

/** A file in a scheme's shared folder, as the Shared list shows it; `path` is relative to the folder. */
export interface SharedFile {
  path: string;
  name: string;
  kind: string;
  display_path: string;
  size: number;
  mtime: number;
  pinned_at: number | null;
  pinned_by: string | null;
  missing: number;
}

/** What the routes reach of the running server (built once in server.ts). */
export interface App {
  store: Store;
  /** Items the usage ledger lists though nothing has used them yet (#1306): route groups, schedules, kit skills and Grunt types. */
  usageKnown?: () => Promise<{ kind: 'route' | 'schedule' | 'skill' | 'grunt'; name: string }[]>;
  runner: Runner;
  auth: Auth;
  waiters: LiveWaiters;
  /** Briefs Citadel's own minions hold while the box is starved (#1302). */
  held: Pick<HeldStarts, 'has' | 'release'>;
  /** wake_at's timed wakes (#722). */
  timedWakes: TimedWakes;
  outbox?: Outbox;
  /** The post-deploy watch and the beacon's limits (src/deploy-watch.ts, #724); absent in tests that build no server. */
  health?: { watch: DeployWatch | null; clientErrors: ClientErrors };
  previews: Previews | null;
  /** The release monitor's data: each scheme's targets and test copies (src/releases.ts, #625). */
  releases: Releases;
  /** Auto-deploy and the release cards' Deploy button (src/auto-deploy.ts, #629). */
  autoDeploy: AutoDeploy;
  rollback: Rollback;
  /** Fast mode's testing behind (src/fast-mode.ts, #1017). Absent in tests that build no server. */
  fastMode?: FastMode;
  /** The hold on high-risk ships that go by themselves (src/ship-hold.ts, #2848); absent, they ask a person. */
  shipHolds?: ShipHolds;
  /** The server's own Urgent tags (#1888); absent in a test's app. */
  urgentFixes?: UrgentFixes;
  /** What each minion waits on, the land line among them (src/waits.ts): the Releases page reorders the line through it (#1002). Absent in tests that build no server. */
  waits?: Waits;
  apkBuilds: ApkBuilds;
  /** Desktop apps' update feeds and their launcher (src/desktop-feed.ts, #1148); absent in tests that build no server. */
  desktop?: { feeds: DesktopFeeds; launchers: Launchers };
  machines: MachineRelay;
  /** Tools the server itself runs for some schemes' minions (src/server-tools.ts, #2179); absent in tests that build no server. */
  serverTools?: ServerToolSessions;
  /** What worker machines hold of each minion (src/machine-away.ts, Build 7 T6); absent in tests that build no server. */
  machineCopies?: MachineCopies;
  /** Jobs on people's own machines (src/machine-jobs.ts, #857). */
  jobs: MachineJobs;
  /** The kit's scheme files syncing themselves (src/kit-sync.ts, #1100). */
  kitSync: KitSync;
  pusher: Pusher;
  /** People's own GitHub links (src/github-link.ts). */
  github: GithubLink;
  /** Scheme members' collaborator invites on the scheme's GitHub repo (src/repo-access.ts, #310). */
  repoAccess: RepoAccess;
  /** CI runner registration tokens, minted with a scheme owner's GitHub login (src/ci-runner.ts, #320). */
  runnerTokens: RunnerTokens;
  /** The CI desktop's load: the runner agents' samples, each PC's view and verdict (src/ci-load.ts, #534). */
  ciLoad: CiLoad;
  /** citadel-heavy's folder, for the CI page's host load (#1060); absent in tests that don't need it. */
  heavyDir?: string;
  /** Closed minions' processes (src/reaper.ts, #1365): what runs from which minion, for the host load; absent in tests that don't need it. */
  reaper?: Pick<Reaper, 'running'>;
  /** Reads each scheme's repo for the CI tools it needs (src/ci-tools-repo.ts); absent in tests that don't need it. */
  repoTools?: Pick<RepoToolsReader, 'look'>;
  /** The CI page's snapshot (#968); absent in tests that don't need it. */
  ciHealth?: Pick<CiHealth, 'snapshot' | 'redBrief' | 'named' | 'runsSince' | 'broken' | 'acceptOversize' | 'undoOversize'>;
  /** The Status page's data and perigee's memory and disk sampler (#1123); absent in tests that don't need it. */
  status?: StatusPage;
  /** The Status verdicts from a reader thread, for the person `cookie` signs in (src/routes/attention.ts); set where the front thread runs. */
  readerVerdicts?: (cookie: string | undefined) => Promise<Facts['status']>;
  /** Big uploads in chunks, for the shared folder and contraptions (src/chunked-uploads.ts, #832). */
  chunked: ChunkedUploads;
  /** CI output the schemes' runners upload, kept per scheme and swept by rule (src/ci-store.ts, #658). */
  ciStore: CiStore;
  /** A CI job's test counts for its run's wait (CiRuns.testCounts, #1368); absent in tests that don't need it. */
  ciTests?: (repo: string, runId: number, c: TestCounts) => void;
  /** Windows test runs' room on a PC, and a suite's room for citadel-cloud (src/heavy-place.ts, #2120); absent in tests that don't need it. */
  heavy?: Pick<HeavyPlacer, 'agentAsk' | 'agentDone' | 'room'>;
  /** GitHub's room per account and the scheduler's look at a cloud step (Plot 13 S6, src/sched-outside.ts); absent in tests that don't need it. */
  outside?: { busy(repo: string): string | null; counts(): Map<string, OwnerCount>; isPublic(repo: string): Promise<boolean | null>; look(ask: Ask): Answer };
  /** The runner pool's line (src/runner-pool.ts, Build 11 P1: watching only); absent in tests that don't need it. */
  pool?: Pick<RunnerPool, 'view' | 'holds' | 'room'>;
  /** The runner pool's backup for when GitHub's run lists lie (#2638): the CI page's banner; absent in tests and previews. */
  poolBackup?: Pick<PoolBackup, 'view'>;
  /** What each lent PC adds, for its card (friends' PCs F6, src/pc-meter.ts); absent in a test that builds none. */
  meter?: Pick<PcMeter, 'views'>;
  /** Each CI machine's pause and its owner's busy spells (src/owner-busy.ts, Build 11 P4); absent in tests that don't need it. */
  ownerBusy?: Pick<OwnerBusy, 'front' | 'pause' | 'resume' | 'anyway' | 'use' | 'held' | 'lendsNow' | 'forget'>;
  /** The test boxes Citadel makes on lent PCs, held while their PC is (src/test-box.ts); absent in tests that don't need them. */
  testBoxes?: Pick<TestBoxes, 'want' | 'boxHold'>;
  /** The heavy jobs each place holds or has waiting (src/heavy-now.ts, #2109); absent in tests that don't need it. */
  heavyNow?: (canSee: (projectId: number) => boolean, owns: (machineId: number) => boolean) => HeavyNow;
  /** What each lent PC has booked and which turns wait, from the books (src/booked-now.ts, #2491); absent in tests that don't need it. */
  bookedNow?: (canSee: (projectId: number) => boolean) => BookedNow;
  /** Where citadel-heavy's heavy jobs go, and the Builds role's container jobs (src/heavy-builds.ts, H2); absent in tests that don't need it. */
  buildPlacer?: Pick<BuildPlacer, 'place' | 'buildsMay'>;
  /** citadel-heavy's bookings on perigee while the sched-perigee switch is on (src/heavy-book.ts, Plot 13 S5); absent in tests that don't need it. */
  heavyBook?: Pick<HeavyBook, 'ask' | 'renew' | 'end'>;
  /** Numbers the schemes' CI sends per run, kept for months and flagged on a step up (src/ci-numbers.ts, #1369). */
  ciNumbers: CiNumbers;
  /** Each scheme's files by size and by how many minions changed them, counted daily (src/code-counts.ts, #1988). */
  codeCounts: CodeCounts;
  /** Each scheme's minions from kind to ending, for the Flow tab (src/work-flow.ts, #1989). */
  workFlow: WorkFlow;
  /** Jobs for the CI runner agent on a CI PC: add, list, remove a scheme's runners (src/ci-runner.ts, #328). */
  runnerJobs: RunnerJobs;
  /** One-job runners in slot folders (src/runner-slots.ts, runner pool P2): their start, the one-time config handover, the agents' reports. */
  runnerSlots: RunnerSlots;
  /** People's own Claude plans, in a container each (src/claude-link.ts, #213). */
  claude: ClaudeLink;
  /** People's own OpenRouter keys and caps, and the media tools that spend them (src/openrouter.ts, #717). */
  openrouter: OpenRouter;
  /** Spend on outside APIs and a scheme's cap on it (src/outside-spend.ts, #839). */
  outsideSpend: OutsideSpend;
  /** Secrets people saved (#838). */
  secrets: Secrets;
  /** People's own Codex sign-ins, in their Claude container (src/codex-link.ts, #330). */
  codex: CodexLink;
  /** People's own Gemini (Antigravity) sign-ins, in their container (src/gemini-link.ts, #2583). */
  gemini: GeminiLink;
  /** Contraptions' keys and who each is enabled for (src/contraptions.ts). */
  contraptions: Contraptions;
  /** Push to contraptions' Android apps through Firebase (src/fcm.ts, #1138). */
  fcm: Fcm;
  /** Contraptions' systemd user services (src/app-services.ts). */
  services: AppServices;
  /** Contraption turns: the turn API's engine (src/contraption-turns.ts). */
  contraptionTurns: ContraptionTurns;
  /** Contraptions' daily error digest (#835): yesterday's count goes in the scheme's list_tickets. Absent in tests that build no server. */
  errorDigest?: ErrorDigest;
  /** land.sh runs for container turns' land tool (src/land.ts). */
  landings: Landings;
  minionJobs: MinionJobs;
  /** Ultra reviews people start on their own Claude login (src/ultrareview.ts, #432). */
  ultrareviews: UltraReviews;
  /** Side questions to minions, in read-only forks of their sessions (src/side-ask.ts, #932). */
  sideAsks: SideAsks;
  /** Who has each minion open or wrote in it lately (#695, src/presence.ts). */
  presence: Presence;
  /** Open event streams (GET /api/stream), with whose they are. */
  clients: Map<ServerResponse, Session>;
  /** Semantic memory's model (#331): what embeds a search, and which schemes are indexed. */
  memory: { embed: Embed; model: string; indexed: (projectId: number) => boolean };
  /** Video transcripts for turns (src/youtube-reads.ts, #2936); absent in tests that build none. */
  youtube?: YouTubeReads;
  dataDir: string;
  preview: boolean;
  machinesUrl: URL | null;
  /** This server's own address as turns' tools call it (COORDINATOR_API): where a machine turn's tool calls are passed on (routes/machines.ts turnCall). */
  turnApi: () => string;
  /** The commit the server runs: its boot commit, moved on by each SIGHUP reload (a front-end-only or light deploy). */
  liveCommit: string | null;
  readonly assetVersion: string;
  broadcast(msg: object): void;
  notify(ticketId: number, trigger: PushTrigger, except?: string | null): void;
  newMinion(project: Project, m: { title: string; props: Record<string, unknown>; model?: string | null; effort?: string | null; build?: number | null; picked?: boolean }, by: string): Promise<{ id: number; number: number; notes: string[]; cwd: string }>;
  /** Start a schedule's run by hand on `hand`'s login (ScheduledRuns.runNow). */
  runSchedule(id: number, hand: User): Promise<{ number: number }>;
  startChained(c: Chain, why: string): Promise<void>;
  ticketBranch(ticketId: number): Promise<BranchStatus | null>;
  /** Build branches' headers (src/builds.ts). */
  builds: Pick<Builds, 'get'>;
  /** Open cabals' cards in the minions list (src/cabal-cards.ts). */
  cabals: Pick<CabalCards, 'get' | 'refresh'> & Partial<Pick<CabalCards, 'warm'>>;
  sharedFiles(projectId: number): Promise<SharedFile[]>;
  sharedPage(projectId: number, q: URLSearchParams): Promise<FilesPage<SharedFile> & { walked: number }>;
  pinnedFiles(projectId: number): Promise<SharedFile[]>;
  sharedDir(ticket: TicketFields): string;
  registryChanged(projectId: number, global: boolean): void;
  /** One of the API's own routes, called as the person whose click this is (src/collect.ts pageCall, #3111). */
  pageCall(session: Session, method: string, path: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
}

export type TicketView = ReturnType<Runner['view']>;

/** One request as a route's handler sees it, with the rows its path names already loaded. */
export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  app: App;
  /** Null only on 'anyone', 'machine' and 'contraption' routes. */
  session: Session;
  /** The minion or Taskmaster calling, or null for a person. */
  caller: Ticket | null;
  /** Path parameters as sent (still percent-encoded). */
  params: Record<string, string>;
  ticket: TicketView;
  project: Project;
  schedule: Schedule;
  artifact: Artifact;
  machine: Machine;
  /** The contraption calling, on 'contraption' routes. */
  contraption: ContraptionRow;
}

export interface Route {
  method: string | readonly string[];
  /**
   * Segments, with `:name` for a parameter; :ticket, :project, :schedule, :artifact and :machine load that row.
   * A last segment `*name` takes the rest of the path, slashes and all.
   */
  path: string;
  /**
   * 'anyone' needs no login; 'machine' is a machine's agent, which checks its own token; 'contraption' is
   * a contraption's own server, local and with its key (src/contraptions.ts caller), and no one else.
   */
  who: readonly Who[] | 'anyone' | 'machine' | 'contraption';
  /** The 403 for a caller `who` leaves out (a minion always gets "A minion may only update itself"). */
  refuse?: string;
  /**
   * For a person, beyond seeing the scheme the path names: 'admin' for admins only, 'owner' for the
   * scheme's owner (and admins). Threads keep to `who`.
   */
  access?: 'admin' | 'owner';
  /**
   * Also a contraption's own server with its key (as 'contraption' routes), for its home scheme only: the
   * path's :project must be its home_scheme (#665, so a contraption reads its own scheme's CI files).
   */
  homeContraption?: true;
  /** A GET the Citadel scheme's Taskmaster may make in every scheme, on a turn a Citadel member or admin asked for (#656). */
  everyScheme?: true;
  handler(ctx: Ctx): unknown;
}

/** A minion as the API shows it; 404 when it is gone. */
export function ticketView(app: App, id: number): TicketView {
  const t = app.store.getTicket(id);
  if (!t) throw new HttpError(404, 'No such minion');
  return app.runner.view(t);
}

const LOADED = ['ticket', 'project', 'schedule', 'artifact', 'machine'];
const GONE: Record<string, string> = { ticket: 'No such minion', project: 'No such scheme', schedule: 'No such schedule', artifact: 'No such artifact' };
const NUMERIC = new Set([...LOADED, 'machineId']);

/** Load a row a path names, onto ctx; returns the scheme it belongs to, if any. */
function load(ctx: Ctx, name: string, id: number): number | undefined {
  const { store } = ctx.app;
  if (name === 'ticket') {
    ctx.ticket = ticketView(ctx.app, id);
    return ctx.ticket.project_id;
  }
  if (name === 'project') {
    const p = store.getProject(id);
    if (!p) throw new HttpError(404, 'No such scheme');
    ctx.project = p;
    return p.id;
  }
  if (name === 'schedule') {
    const s = store.schedules.get(id);
    if (!s) throw new HttpError(404, 'No such schedule');
    ctx.schedule = s;
    return s.project_id;
  }
  if (name === 'artifact') {
    const a = store.getArtifact(id);
    if (!a) throw new HttpError(404, 'No such artifact');
    ctx.artifact = a;
    return a.project_id;
  }
  const m = store.getMachine(id);
  if (!m) throw new HttpError(404, 'No such machine');
  ctx.machine = m;
}

/**
 * The 403 for a caller the route's `who` leaves out, checked before any row is loaded so a refused
 * caller learns nothing of what exists. A minion's reach is all in the path: its own ticket, or its own scheme.
 */
function checkRole(route: Route, caller: Ticket | null, params: Record<string, string>) {
  const who = route.who as readonly Who[];
  if (!caller) {
    if (!who.includes('person')) throw new HttpError(403, route.refuse ?? 'Not for people');
    return;
  }
  const ticket = params.ticket === undefined ? undefined : Number(params.ticket);
  if (who.includes('self') && ticket === caller.id) return;
  if (caller.kind === 'coordinator') {
    if (!who.includes('taskmaster')) throw new HttpError(403, route.refuse ?? 'Not available to the Taskmaster');
    return;
  }
  const own = ticket !== undefined ? ticket === caller.id : params.project === undefined || Number(params.project) === caller.project_id;
  if (!who.includes('minion') || !own) throw new HttpError(403, 'A minion may only update itself');
}

/**
 * Once its rows are loaded: a Taskmaster stays in its own scheme, and only reads itself, GET or HEAD (its 'self' routes aside).
 * The Citadel scheme's reads other schemes' minions through `everyScheme` routes (#656, Josh: "the Citadel taskmaster should
 * have full read access to all schemes"), on a Citadel member's or admin's ask (as access.ts adminAskRefusal), never writes.
 */
function checkScope(store: Store, route: Route, caller: Ticket, method: string, project: number | undefined, ticket: number | undefined) {
  if (caller.kind !== 'coordinator' || (ticket === caller.id && (route.who as readonly Who[]).includes('self'))) return;
  const reads = route.everyScheme && method === 'GET' && store.readsEveryScheme(caller);
  if (project !== undefined && project !== caller.project_id && !reads) {
    throw new HttpError(403, `Outside this Taskmaster's scheme${route.everyScheme && method === 'GET' ? ": only the Citadel scheme's reads other schemes, on a turn a Citadel member or admin asked for" : ''}`);
  }
  if (ticket === caller.id && method !== 'GET' && method !== 'HEAD') throw new HttpError(403, 'The Taskmaster cannot act on itself');
}

/** A route's group for the usage ledger (#1306): its path without the parameters, at most four segments (`/api/projects/:project/tickets` is `/api/projects/tickets`). */
export function routeGroup(path: string): string {
  return `/${path
    .split('/')
    .filter((s) => s && !/^[:*]/.test(s))
    .slice(0, 4)
    .join('/')}`;
}

/**
 * The API as one table: match the path and method, check the login and the origin, load the rows the
 * path names (404 when gone), check who may call it, then run its handler.
 */
export function router(routes: Route[]) {
  const table = routes.map((route) => ({
    route,
    methods: typeof route.method === 'string' ? [route.method] : route.method,
    names: route.path
      .split('/')
      .filter((s) => /^[:*]/.test(s))
      .map((s) => s.slice(1)),
    re: new RegExp(
      `^${route.path
        .split('/')
        .map((s) => (s.startsWith(':') ? (NUMERIC.has(s.slice(1)) ? '(\\d+)' : '([^/]+)') : s.startsWith('*') ? '(.+)' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('/')}$`,
    ),
  }));
  const dispatch = async (app: App, req: IncomingMessage, res: ServerResponse, url: URL, session: Session | null) => {
    const method = req.method ?? 'GET';
    const onPath = table.filter((r) => r.re.test(url.pathname));
    const hit = onPath.find((r) => r.methods.includes(method));
    const { route } = hit ?? {};
    const ctx = { req, res, url, app, session, caller: null, params: {} } as unknown as Ctx;
    if (hit)
      hit.re
        .exec(url.pathname)!
        .slice(1)
        .forEach((v, i) => (ctx.params[hit.names[i]] = v));
    if (route?.who === 'anyone' || route?.who === 'machine') return route.handler(ctx);
    if (route?.who === 'contraption') {
      ctx.contraption = app.contraptions.caller(req);
      return route.handler(ctx);
    }
    // A bearer that isn't a minion's token leaves no session: on these routes it may be a contraption's key.
    if (!session && route?.homeContraption && req.headers.authorization) {
      ctx.contraption = app.contraptions.caller(req);
      if (ctx.contraption.home_scheme === null || Number(ctx.params.project) !== ctx.contraption.home_scheme) {
        throw new HttpError(403, 'A contraption may only read its own home scheme here');
      }
      for (const name of hit!.names) if (LOADED.includes(name)) load(ctx, name, Number(ctx.params[name]));
      return route.handler(ctx);
    }
    if (!session) throw new HttpError(401, 'Not logged in');

    // Reject cross-site writes (SameSite=Lax and the JSON content type cover most of this already).
    if (method !== 'GET') {
      const origin = req.headers.origin;
      const host = req.headers['x-forwarded-host'] ?? req.headers.host;
      let originHost: string | null = null;
      try {
        originHost = origin ? new URL(origin).host : null;
      } catch {
        throw new HttpError(403, 'Cross-origin request');
      }
      if (origin && originHost !== host) throw new HttpError(403, 'Cross-origin request');
    }
    if (!route) throw onPath.length ? new HttpError(405, 'Method not allowed') : new HttpError(404, 'Not found');

    if (session.agent !== undefined) {
      ctx.caller = app.store.getTicket(session.agent) ?? null;
      if (!ctx.caller) throw new HttpError(403, 'No such minion');
      const caller = ctx.caller.id;
      holdReply(res, () => app.runner?.cardWritten(caller));
    }
    checkRole(route, ctx.caller, ctx.params);
    // A Taskmaster on an admin route is checked by the route, after its own scheme check (src/access.ts adminAskRefusal).
    if (!ctx.caller && route.access === 'admin' && !session.admin) throw new HttpError(403, 'Only an admin can do that');
    let project: number | undefined;
    for (const name of hit!.names) {
      if (!LOADED.includes(name)) continue;
      project = load(ctx, name, Number(ctx.params[name])) ?? project;
      // A scheme someone isn't in answers as if it didn't exist.
      if (!ctx.caller && project !== undefined && !app.store.canSee(session, project)) throw new HttpError(404, GONE[name]);
    }
    if (ctx.caller) checkScope(app.store, route, ctx.caller, method, project, ctx.ticket?.id);
    else if (route.access === 'owner' && !session.admin && app.store.getProject(project!)?.owner_id !== session.uid) throw new HttpError(403, "Only the scheme's owner can do that");
    try {
      app.store.usage.used('route', routeGroup(route.path), session.uid ?? session.name);
    } catch {
      /* counting never fails a request */
    }
    return route.handler(ctx);
  };
  // Whether the table has a path at all, for a listener that serves more than its table.
  return Object.assign(dispatch, { groups: () => [...new Set(routes.map((r) => routeGroup(r.path)))], knows: (path: string) => table.some((r) => r.re.test(path)) });
}
