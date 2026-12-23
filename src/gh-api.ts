// GitHub through the gh CLI, and reads through a helper per login that stays up (src/gh-helper.ts, #1542).
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { asEnv, type GithubEnv } from './scheme-repo.ts';
import { thrown } from './thrown.ts';

const run = promisify(execFile);

export interface GhAnswer {
  status: number;
  etag: string | null;
  body: unknown;
}
/** `fresh`: always ask GitHub (with the shared etag), never another reader's answer of a moment ago (ghShare). */
export type GhGet = (path: string, etag: string | null, as: GithubEnv, fresh?: boolean) => Promise<GhAnswer>;

/** Which login a read runs as (its token, or for none gh's own config folder), as a short hash: never the token itself. */
function loginKey(as: GithubEnv): string {
  const env = asEnv(as) ?? process.env;
  return createHash('sha256')
    .update(`${env.GH_TOKEN || env.GITHUB_TOKEN || ''}\0${env.GH_CONFIG_DIR ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}

/** After a helper couldn't start (no login), reads for that login go through gh this long before it is tried again. */
const NO_HELPER_MS = 10 * 60_000;

/**
 * The GitHub readers that stay up, one per login (the token, or for none, gh's own config folder). The server sets `dir`
 * (its run folder); until then, and in tests and tools, every read goes through gh. A read never waits for a helper to
 * start: it goes through gh while one starts, and through gh again whenever the helper fails, which drops it so the next
 * read starts another.
 */
export class GhHelpers {
  dir: string | null = null;
  /** GitHub's API address, for tests. */
  api: string | undefined;
  idleMs: number | undefined;
  private live = new Map<string, { proc: ChildProcess; socket: string; nonce: string; ready: boolean }>();
  private off = new Map<string, number>();
  private starting = new Set<string>();

  /** The helper's answer, or null to read through gh instead. Never throws. */
  async get(path: string, etag: string | null, as: GithubEnv): Promise<GhAnswer | null> {
    if (!this.dir) return null;
    const env = { ...(asEnv(as) ?? process.env) };
    const token = env.GH_TOKEN || env.GITHUB_TOKEN || null;
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    const key = loginKey(as);
    const h = this.live.get(key);
    if (!h) {
      if ((this.off.get(key) ?? 0) < Date.now() && !this.starting.has(key)) {
        this.starting.add(key);
        void this.start(key, token, env).finally(() => this.starting.delete(key));
      }
      return null;
    }
    if (!h.ready) return null;
    let got: GhAnswer | null;
    try {
      got = await ask(h.socket, h.nonce, path, etag);
    } catch {
      this.drop(key, h.proc);
      return null;
    }
    // A token GitHub no longer takes (a new `gh auth login`, a revoked link): gh reads it fresh, and the helper rests a while.
    if (got?.status === 401) {
      this.off.set(key, Date.now() + NO_HELPER_MS);
      this.drop(key, h.proc);
      return null;
    }
    return got;
  }

  private async start(key: string, token: string | null, env: NodeJS.ProcessEnv) {
    const socket = join(this.dir!, `${key}.sock`);
    if (Buffer.byteLength(socket) > 107) return; // past a unix socket path's limit (a dev copy's long DATA_DIR): reads go through gh
    if (
      !(await mkdir(this.dir!, { recursive: true, mode: 0o700 }).then(
        () => true,
        () => false,
      ))
    )
      return;
    const nonce = randomBytes(24).toString('hex');
    // argv0 is not node: ananicy runs anything named node at idle priority (deploy/priority.md).
    const proc = spawn(process.execPath, [join(import.meta.dirname, 'gh-helper.ts')], { argv0: 'citadel-gh', env, stdio: ['pipe', 'pipe', 'ignore'] });
    const h = { proc, socket, nonce, ready: false };
    this.live.set(key, h);
    proc.on('error', () => this.drop(key, proc));
    proc.stdin!.on('error', () => {});
    proc.stdout!.setEncoding('utf8').on('data', (d: string) => {
      if (d.includes('ready')) h.ready = true;
    });
    proc.on('exit', (code) => {
      if (code === 3) this.off.set(key, Date.now() + NO_HELPER_MS);
      this.drop(key, proc);
    });
    proc.stdin!.write(`${JSON.stringify({ socket, nonce, token, api: this.api, idleMs: this.idleMs })}\n`);
    // Unref'd: an idle helper never keeps the server's process from exiting; its stdin closing then ends it.
    proc.unref();
    (proc.stdin as Partial<Socket>).unref?.();
    (proc.stdout as Partial<Socket>).unref?.();
  }

  private drop(key: string, proc: ChildProcess) {
    if (this.live.get(key)?.proc !== proc) return;
    this.live.delete(key);
    proc.kill();
  }

  /** Stop every helper (tests). */
  stop() {
    for (const [key, h] of this.live) this.drop(key, h.proc);
  }
}

/**
 * One GET through a helper's socket: a header line, then the body to the end. Null when the helper says GitHub itself
 * failed (unreachable, timed out, too big): the helper is fine and gh tries. Throws when the helper doesn't answer right.
 */
function ask(socket: string, nonce: string, path: string, etag: string | null): Promise<GhAnswer | null> {
  return new Promise((done, fail) => {
    const conn = connect(socket);
    const chunks: Buffer[] = [];
    conn.setTimeout(35_000, () => conn.destroy(new Error('helper timed out')));
    conn.on('error', fail);
    conn.on('data', (d: Buffer) => chunks.push(d));
    conn.on('end', () => {
      const all = Buffer.concat(chunks);
      const nl = all.indexOf(10);
      try {
        const head = JSON.parse(all.subarray(0, nl < 0 ? all.length : nl).toString('utf8'));
        if (typeof head.error === 'string') return done(null);
        if (typeof head.status !== 'number') throw new Error('helper gave no status');
        const rest = nl < 0 ? '' : all.subarray(nl + 1).toString('utf8');
        let body: unknown = null;
        try {
          body = rest.trim() ? JSON.parse(rest) : null;
        } catch {}
        done({ status: head.status, etag: typeof head.etag === 'string' ? head.etag : null, body });
      } catch (err) {
        fail(err);
      }
    });
    conn.end(`${JSON.stringify({ nonce, path, etag })}\n`);
  });
}

export const ghHelpers = new GhHelpers();

/** A REST path as a poller's name: run and issue numbers become N, a commit sha SHA, a query keeps its names only. */
export function pathShape(path: string): string {
  const [p, q] = path.replace(/^\//, '').split('?', 2);
  const shape = p
    .split('/')
    .map((s) => (/^\d+$/.test(s) ? 'N' : /^[0-9a-f]{40}$/i.test(s) ? 'SHA' : s))
    .join('/');
  return q
    ? `${shape}?${q
        .split('&')
        .map((kv) => kv.split('=')[0])
        .join('&')}`
    : shape;
}

/**
 * The server's GitHub calls by path shape since the last report (#1722): every login's calls draw on one hour of
 * quota, and a 304 is the only answer GitHub doesn't count, so the next "API rate limit exceeded" names who spent it.
 */
export class GhTally {
  #paths = new Map<string, { counted: number; free: number; shared: number }>();
  /** `shared`: answered from another reader's answer a moment ago (ghShare, #2511), no call made. */
  add(path: string, status: number | 'shared'): void {
    const shape = pathShape(path);
    const n = this.#paths.get(shape) ?? { counted: 0, free: 0, shared: 0 };
    if (status === 'shared') n.shared++;
    else if (status === 304) n.free++;
    else n.counted++;
    this.#paths.set(shape, n);
  }
  /** "<counted> counted, <free> free (304): <busiest paths>", or null when nothing was asked; starts the next one afresh. */
  report(top = 8): string | null {
    if (!this.#paths.size) return null;
    const rows = [...this.#paths].sort(([, a], [, b]) => b.counted - a.counted || b.free - a.free);
    this.#paths = new Map();
    const sum = (rs: typeof rows, k: 'counted' | 'free' | 'shared') => rs.reduce((t, [, n]) => t + n[k], 0);
    const shown = rows.slice(0, top).map(([s, n]) => `${s} ${n.counted}${n.free ? `+${n.free} free` : ''}${n.shared ? `+${n.shared} shared` : ''}`);
    const rest = rows.slice(top);
    if (rest.length) shown.push(`and ${rest.length} more paths ${sum(rest, 'counted')}`);
    const shared = sum(rows, 'shared');
    return `${sum(rows, 'counted')} counted, ${sum(rows, 'free')} free (304)${shared ? `, ${shared} shared` : ''}: ${shown.join(', ')}`;
  }
}

export const ghTally = new GhTally();

/** How long one reader's answer serves every other reader of the same path as the same login, with no call. */
export const SHARE_MS = 15_000;
/** The most answers kept: their etags turn a reader's first look into a free 304. The oldest go first. */
const SHARE_MAX = 400;
/** An answer no one has asked about for this long goes: every poller looks within 2 min, so it's a run that ended. */
const SHARE_KEEP_MS = 5 * 60_000;

/**
 * The last answer to each path, per login (#2511): a read within SHARE_MS of another is that answer, with no call, and a
 * later one asks with the shared etag, so a body another poller already has comes back as a free 304. Why: CI wait, CI
 * health, pre-ship, ship and incident polls each keep their own etag cache, and an in-flight run's jobs change between
 * their polls, so on Nov 29 the server spent about 1,300 of the login's 2,250 calls in 54 min, mostly the same runs' jobs.
 * A reader that acts on a run having just ended asks `fresh`: a shared answer can be up to SHARE_MS old. `at` is when the
 * read that got it began, so a slow read never replaces an answer asked for after it.
 */
export const ghShare = {
  ms: SHARE_MS,
  got: new Map<string, { at: number; etag: string; body: unknown }>(),
  keep(key: string, at: number, etag: string, body: unknown) {
    const was = this.got.get(key);
    if (was && was.at > at) return;
    this.got.delete(key);
    this.got.set(key, { at, etag, body });
    // At most SHARE_MAX entries, so a whole sweep per new answer is cheap.
    for (const [k, v] of this.got) if (v.at < Date.now() - SHARE_KEEP_MS || this.got.size > SHARE_MAX) this.got.delete(k);
  },
};

/**
 * One REST GET, conditional on `etag`, through the login's helper when it is up, else the gh CLI; any HTTP status comes
 * back, only a failure to ask throws. Shares answers with every other reader of the path (ghShare).
 */
export async function ghGet(path: string, etag: string | null, as: GithubEnv, fresh = false): Promise<GhAnswer> {
  // GitHub's jobs list is filter=latest by default, so the ship polls' explicit one is the same answer as the others'.
  const key = `${loginKey(as)}\0${path.replace(/[?&]filter=latest$/, '').replace(/([?&])filter=latest&/, '$1')}`;
  const had = ghShare.got.get(key);
  if (had && !fresh && Date.now() - had.at < ghShare.ms) {
    ghTally.add(path, 'shared');
    return etag === had.etag ? { status: 304, etag, body: null } : { status: 200, etag: had.etag, body: had.body };
  }
  const asked = had?.etag ?? etag;
  const began = Date.now();
  const a = await ghGetOnce(path, asked, as);
  if (a.status === 200 && a.etag) ghShare.keep(key, began, a.etag, a.body);
  if (a.status !== 304 || !had || asked !== had.etag) return a;
  // Still the answer GitHub gives: it counts as asked now (unless a newer one replaced it meanwhile).
  if (ghShare.got.get(key) === had) ghShare.keep(key, began, had.etag, had.body);
  return etag === had.etag ? a : { status: 200, etag: had.etag, body: had.body };
}

async function ghGetOnce(path: string, etag: string | null, as: GithubEnv): Promise<GhAnswer> {
  const helped = await ghHelpers.get(path, etag, as);
  if (helped) {
    ghTally.add(path, helped.status);
    return helped;
  }
  let out: string;
  try {
    ({ stdout: out } = await run('gh', ['api', '-i', path, ...(etag ? ['-H', `If-None-Match: ${etag}`] : [])], { env: asEnv(as), timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }));
  } catch (err) {
    // gh exits 1 on a 304 or an error status, but still prints the answer.
    const { stdout } = thrown(err);
    out = typeof stdout === 'string' ? stdout : '';
    if (!/^HTTP\/\S+ \d+/.test(out)) throw err;
  }
  const split = /\r?\n\r?\n/.exec(out);
  const head = split ? out.slice(0, split.index) : out;
  const rest = split ? out.slice(split.index + split[0].length) : '';
  const status = Number(/^HTTP\/\S+ (\d+)/.exec(head)?.[1] ?? 0);
  let body: unknown = null;
  try {
    body = rest.trim() ? JSON.parse(rest) : null;
  } catch {}
  ghTally.add(path, status);
  return { status, etag: /^etag:\s*(.+?)\s*$/im.exec(head)?.[1] ?? null, body };
}

/** One REST POST through the gh CLI; the status of the answer, 0 when gh printed none. */
export async function ghPost(path: string, as: GithubEnv, fields: Record<string, string> = {}): Promise<{ status: number }> {
  ghTally.add(path, 0);
  try {
    const { stdout } = await run('gh', ['api', '-i', '-X', 'POST', path, ...Object.entries(fields).flatMap(([k, v]) => ['-f', `${k}=${v}`])], { env: asEnv(as), timeout: 30_000 });
    return { status: Number(/^HTTP\/\S+ (\d+)/.exec(stdout)?.[1] ?? 0) };
  } catch (err) {
    const { stdout } = thrown(err);
    const out = typeof stdout === 'string' ? stdout : '';
    if (!/^HTTP\/\S+ \d+/.test(out)) throw err;
    return { status: Number(/^HTTP\/\S+ (\d+)/.exec(out)![1]) };
  }
}

/**
 * A call with a JSON body whose answer's JSON is wanted too (P5's one-job runner config for perigee, src/runner-fallback.ts).
 * The answer can hold a credential: it is returned, never logged. Rejects when gh prints no HTTP status at all.
 */
export async function ghSend(method: 'POST' | 'DELETE', path: string, as: GithubEnv, body?: object): Promise<{ status: number; body: unknown }> {
  ghTally.add(path, 0);
  const p = run('gh', ['api', '-i', '-X', method, path, ...(body ? ['--input', '-'] : [])], { env: asEnv(as), timeout: 30_000, maxBuffer: 1 << 22 });
  p.child.stdin?.on('error', () => {}); // it died first: its exit says why
  p.child.stdin?.end(body ? JSON.stringify(body) : '');
  let out: string;
  try {
    out = (await p).stdout;
  } catch (err) {
    const { stdout } = thrown(err);
    out = typeof stdout === 'string' ? stdout : '';
    if (!/^HTTP\/\S+ \d+/.test(out)) throw err;
  }
  const status = Number(/^HTTP\/\S+ (\d+)/.exec(out)?.[1] ?? 0);
  const at = out.search(/\r?\n\r?\n/);
  let parsed: unknown = null;
  try {
    parsed = at < 0 ? null : JSON.parse(out.slice(at).trim() || 'null');
  } catch {
    parsed = null;
  }
  return { status, body: parsed };
}

export class RateLimited extends Error {}

/** GitHub's rate limits are a login's own: one pauses what reads as it (schemes sharing the login together), no one else. */
export class LoginPauses {
  /** Login (loginKey's hash) → when it may ask again; plain data, so a caller can keep it across restarts. */
  readonly saved: Record<string, number>;
  constructor(saved: Record<string, number> | null = null) {
    this.saved = { ...saved };
  }
  pause(as: GithubEnv, until: number) {
    this.saved[loginKey(as)] = until;
  }
  until(as: GithubEnv): number {
    return this.saved[loginKey(as)] ?? 0;
  }
  paused(as: GithubEnv, now: number): boolean {
    return now < this.until(as);
  }
}

/** Whether GitHub's answer says to slow down: a 429, or a 403 whose message names the rate limit. */
export function rateLimited(r: { status: number; body: unknown }): boolean {
  return r.status === 429 || (r.status === 403 && /rate limit/i.test(String((r.body as { message?: unknown } | null)?.message ?? '')));
}

/** A status GitHub answered that skips the scheme's round. */
export class GhError extends Error {
  status: number;
  constructor(status: number, path: string) {
    super(`GitHub answered ${status} for ${path}`);
    this.status = status;
  }
}

/** `gh api rate_limit`'s answer; throws when gh fails. GitHub doesn't count this read, so it stays out of the tally. */
export async function ghRate(as: GithubEnv): Promise<unknown> {
  return JSON.parse((await run('gh', ['api', 'rate_limit'], { env: asEnv(as), timeout: 30_000 })).stdout);
}

/** Under this many calls left in the login's hour, the Taskmaster hears of it (#2511): lands stall once it runs out. */
export const LOW_QUOTA = 1000;

/**
 * Once per GitHub hour, the line that wakes Citadel's Taskmaster when the server's login is under LOW_QUOTA calls
 * left; null otherwise. `rate` is `gh api rate_limit`'s answer (that read itself is free).
 */
export class GhQuotaWatch {
  #told = 0;
  check(rate: unknown, now = Date.now()): string | null {
    const core = (rate as { resources?: { core?: { remaining?: unknown; limit?: unknown; reset?: unknown } } } | null)?.resources?.core;
    if (typeof core?.remaining !== 'number' || typeof core.reset !== 'number' || core.remaining >= LOW_QUOTA) return null;
    if (this.#told === core.reset) return null;
    this.#told = core.reset;
    const mins = Math.max(0, Math.ceil((core.reset * 1000 - now) / 60_000));
    return (
      `GitHub quota low: the server's login has ${core.remaining} of ${core.limit ?? 5000} API calls left this hour, ` +
      `refilling in ${mins} min. Lands stall when it runs out. The journal's "github:" lines (every 10 min) name the server's ` +
      `busiest paths; lands log theirs in the retro log's land.md. Find who is spending it before the next hour does the same.`
    );
  }
}
