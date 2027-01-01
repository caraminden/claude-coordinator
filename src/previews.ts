// Previews: a minion's branch served for people to try before it merges. The live server runs the
// worktree's server.ts in preview mode (PREVIEW=1, see server.ts) on a copy of the database, on a
// spare local port, and proxies /preview/<ticket id>/ to it behind the live login. A build's preview
// (build branches, specs/build-branches.md) is the same, keyed by build: /preview/build/<n>/ serves
// the tip of build/<n> from a worktree of the live server's own.
//
// What keeps a preview from acting on the copy is set here, by the live server's code, so it holds
// even if the branch's own preview mode is wrong: no claude to run, no push subscriptions, no secrets.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { access, mkdir, readdir, rm } from 'node:fs/promises';
import { get, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { copyDb } from './db-copy.ts';
import { Auth, type Session } from './auth.ts';
import type { Project, Store, TicketFields } from './db.ts';
import { HttpError } from './http.ts';
import { freePort } from './ports.ts';
import { forward } from './proxy.ts';
import { projectDir } from './workspace.ts';
import { every } from './every.ts';
import { thrown } from './thrown.ts';
import { execFile } from './program-thread.ts';

/** The setting that says a minion offers a preview (its view shows the Open preview button). */
export const previewKey = (ticketId: number) => `preview:${ticketId}`;
/** Where a ticket's preview is served, relative to the app's root. */
export const previewPath = (ticketId: number) => `preview/${ticketId}/`;
/** Where a build's preview is served, relative to the app's root. */
export const buildPreviewPath = (n: number) => `preview/build/${n}/`;

const IDLE_MS = 60 * 60 * 1000;
const SWEEP_MS = 5 * 60 * 1000;
const MAX_RUNNING = 5;
const BOOT_TIMEOUT_MS = 30_000;
const KILL_AFTER_MS = 2000;

export class PreviewError extends HttpError {}

interface Running {
  proc: ChildProcess;
  port: number;
  auth: Auth;
  dir: string;
  head: string | null;
  lastUsed: number;
}

/** For a checkout, which mustn't hold up the live server's other requests; throws on a failure. */
const gitAsync = promisify(execFile);

/** Git's trimmed output, or null when it fails. */
async function git(args: string[], cwd: string): Promise<string | null> {
  try {
    return (await gitAsync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 })).stdout.trim();
  } catch {
    return null;
  }
}

const head = (cwd: string) => git(['rev-parse', 'HEAD'], cwd);

/** The commit build/<n> points at in a repo, the local branch first, else origin's; null when there is none. */
export async function buildTip(repoDir: string, n: number): Promise<string | null> {
  return (await git(['rev-parse', '--verify', '--quiet', `refs/heads/build/${n}^{commit}`], repoDir)) ?? git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/build/${n}^{commit}`], repoDir);
}

const buildKey = (n: number) => `build-${n}`;

/**
 * A preview's /api/health, or null unless it answers 2xx with JSON within `ms`. Its own timer destroys the
 * request: fetch with AbortSignal.timeout sometimes never ended against a server that accepts and never
 * answers (seen on the CI runner, #1197), which held the boot loop past its deadline.
 */
function health(port: number, ms = 3000): Promise<{ preview?: unknown } | null> {
  return new Promise((resolve) => {
    const req = get({ host: '127.0.0.1', port, path: '/api/health' }, (res) => {
      let body = '';
      res
        .setEncoding('utf8')
        .on('data', (d) => (body += d))
        .on('error', () => resolve(null))
        .on('close', () => resolve(null))
        .on('end', () => {
          try {
            resolve(res.statusCode! >= 200 && res.statusCode! < 300 ? JSON.parse(body) : null);
          } catch {
            resolve(null);
          }
        });
    });
    const timer = setTimeout(() => req.destroy(), ms);
    req.on('error', () => resolve(null)).on('close', () => (clearTimeout(timer), resolve(null)));
  });
}

/** End a preview's process and wait until it has exited, so nothing writes into its folder as we delete it. */
async function end(proc: ChildProcess, killAfterMs = KILL_AFTER_MS): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((r) => proc.once('exit', r));
  proc.kill();
  const timer = setTimeout(() => proc.kill('SIGKILL'), killAfterMs);
  await exited;
  clearTimeout(timer);
}

/**
 * Copy the live database file for a preview that runs on it beside the live one, then scrub it. The copy
 * goes through copyDb (src/db-copy.ts): a fresh read-only connection, one backup step. A stepped backup
 * restarts whenever another connection writes the source, and since #795 the db-writer worker writes on
 * its own connection, so a stepped copy of the busy live database never finished (#1204).
 */
export async function copyData(fromFile: string, to: string): Promise<void> {
  await copyDb(fromFile, to);
  await scrubLater(to);
}

/**
 * Drop from a copy what only the live server may act on: the push subscriptions, the running turns'
 * records (their systemd units) and the running ultra reviews' (their folders).
 */
export function scrub(to: string): void {
  const copy = new DatabaseSync(to);
  copy.exec(SCRUB_SQL);
  copy.close();
}

const SCRUB_SQL = "DELETE FROM push_subscriptions; DELETE FROM settings WHERE key LIKE 'turn:%' OR key IN ('ultrareview_running', 'ultrareview_batch', 'start-now')";

/** scrub() in a child: the server's copy is hundreds of MB, and its commit and close wait on the disk. Rejects when it fails. */
async function scrubLater(to: string): Promise<void> {
  const code = "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec(process.argv[2]); db.close();";
  await promisify(execFile)(process.execPath, ['-e', code, to, SCRUB_SQL], { timeout: 5 * 60_000 });
}

/**
 * A preview-mode server.ts's environment, on `port` with its data in `dir`: no turns, no pushes, no
 * new minions. Only what it needs: not this server's secrets, MACHINES_URL or Claude's login.
 */
export function previewEnv(port: number, dir: string, password: string, secret: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dir,
    PREVIEW: '1',
    BOOT_CHECK: '1',
    CLAUDE_BIN: '/bin/false',
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    COORDINATOR_PASSWORD: password,
    SESSION_SECRET: secret,
    CITADEL_HOST_SIGNALS: process.env.CITADEL_HOST_SIGNALS, // a test server's preview stays pinned (#1485); unset live
    CITADEL_TEST_NO_SYNC: process.env.CITADEL_TEST_NO_SYNC, // and off the disk's log (#3131); unset live
    CITADEL_ZONE: process.env.CITADEL_ZONE, // and in its test's zone (#1536); unset live
  };
}

export class Previews {
  private store: Store;
  readonly root: string;
  private dataDir: string;
  // Keyed by ticket id, or buildKey(n) for a build's.
  private running = new Map<string, Running>();
  private starting = new Map<string, Promise<Running>>();
  /** Boots that passed the cap check but are not in `running` yet: they count against `max`. */
  private booting = new Set<string>();
  private stopping = new Map<string, Promise<void>>();
  /** A ticket's offer changed (its view's preview flag). */
  onChange: (ticketId: number) => void = () => {};
  /** The scheme whose code this server runs: only its builds have previews (server.ts sets it). */
  buildScheme: () => Project | null = () => null;
  idleMs = IDLE_MS;
  max = MAX_RUNNING;
  /** How long one health check may hang, and how long a stopping preview gets before SIGKILL: tests turn them down. */
  healthMs = 3000;
  killAfterMs = KILL_AFTER_MS;
  private sweeping = false;

  constructor(store: Store, dataDir: string) {
    this.store = store;
    this.dataDir = dataDir;
    this.root = join(dataDir, 'previews');
    // Previews die with the server that started them (same service, same cgroup), so any folder here is stale.
    rmSync(this.root, { recursive: true, force: true });
    every('previews sweep', SWEEP_MS, () => this.sweep());
    process.on('exit', () => {
      for (const r of this.running.values()) r.proc.kill();
    });
  }

  offered(ticketId: number): boolean {
    return !!this.store.getSetting(previewKey(ticketId));
  }

  /** A running preview by its key (a ticket id, or build-<n> for a build's), with the commit it runs; null when it isn't running. */
  runningAt(key: string): { commit: string | null } | null {
    const r = this.running.get(key);
    return r ? { commit: r.head } : null;
  }

  isRunning(ticketId: number): boolean {
    return this.running.has(String(ticketId));
  }

  /** (Re)start a ticket's preview from its worktree as it is now, and offer it. */
  async start(ticket: TicketFields): Promise<void> {
    if (ticket.kind !== 'ticket' || !ticket.cwd || !ticket.branch) throw new PreviewError(400, 'Only a minion with a worktree can have a preview');
    if (ticket.status === 'closed') throw new PreviewError(409, 'This minion is dismissed');
    if (!existsSync(join(ticket.cwd, 'server.ts'))) throw new PreviewError(400, 'This worktree has no server.ts to preview');
    await this.boot(String(ticket.id), ticket.cwd);
    // Dismissed while it booted: runner.onClose's stop came before there was anything to stop.
    const now = this.store.getTicket(ticket.id);
    if (!now || now.status === 'closed') {
      await this.stop(ticket.id, true);
      throw new PreviewError(409, 'This minion is dismissed');
    }
    if (!this.offered(ticket.id)) {
      this.store.setSetting(previewKey(ticket.id), { at: Date.now() });
      this.onChange(ticket.id);
    }
  }

  /**
   * Stop a ticket's preview and, once its process has exited, delete its copy of the data; `forget`
   * also withdraws the offer. Resolves when the folder is gone.
   */
  stop(ticketId: number, forget = false): Promise<void> {
    const job = this.halt(String(ticketId));
    if (forget && this.offered(ticketId)) {
      this.store.deleteSetting(previewKey(ticketId));
      this.onChange(ticketId);
    }
    return job;
  }

  private halt(key: string): Promise<void> {
    const r = this.running.get(key);
    if (r) {
      this.running.delete(key);
      const job = end(r.proc, this.killAfterMs)
        .then(() => rm(r.dir, { recursive: true, force: true }))
        .finally(() => this.stopping.delete(key));
      this.stopping.set(key, job);
    }
    return this.stopping.get(key) ?? Promise.resolve();
  }

  /** Stop previews nobody has used for idleMs; a page load starts them again. Drop builds whose branch went. */
  async sweep(now = Date.now()) {
    // Its git calls wait now: a slow sweep must not overlap the next tick's.
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const idle = [...this.running].filter(([, r]) => now - r.lastUsed > this.idleMs);
      await Promise.all(idle.map(([key]) => this.halt(key)));
      const scheme = this.buildScheme();
      if (!scheme?.repo_dir) return;
      for (const name of await readdir(this.buildsDir(scheme)).catch(() => [])) {
        const n = Number(name);
        if (!Number.isInteger(n) || n < 1 || !(await buildTip(scheme.repo_dir, n))) await this.dropBuild(scheme, n, name);
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** Where a scheme's build previews keep their worktrees: its data folder, as build/<n> is checked out nowhere else. */
  private buildsDir(scheme: Project): string {
    return join(projectDir(this.dataDir, scheme.id), 'build-previews');
  }

  /** A build that landed or was dropped: stop its preview and remove its worktree (its copy of the data goes with the stop). */
  private async dropBuild(scheme: Project, n: number, name = String(n)) {
    // A boot under way would otherwise come up after the halt, on a worktree removed under it.
    await this.starting.get(buildKey(n))?.catch(() => {});
    await this.halt(buildKey(n));
    const dir = join(this.buildsDir(scheme), name);
    if (
      !(await access(dir).then(
        () => true,
        () => false,
      ))
    )
      return;
    if (scheme.repo_dir) await git(['worktree', 'remove', '--force', dir], scheme.repo_dir);
    await rm(dir, { recursive: true, force: true });
    if (scheme.repo_dir) await git(['worktree', 'prune'], scheme.repo_dir);
  }

  /** One boot at a time per preview: a page load during a start waits for it. */
  private boot(key: string, cwd: string, prepare?: () => Promise<void>): Promise<Running> {
    const pending = this.starting.get(key);
    if (pending) return pending;
    const job = this.spawnPreview(key, cwd, prepare).finally(() => {
      this.starting.delete(key);
      this.booting.delete(key);
    });
    this.starting.set(key, job);
    return job;
  }

  /** `prepare` runs once the old process is gone, so a build's worktree moves only under a stopped server. */
  private async spawnPreview(key: string, cwd: string, prepare?: () => Promise<void>): Promise<Running> {
    // Also waits out a stop already under way, which would otherwise delete the new copy.
    await this.halt(key);
    await prepare?.();
    while (this.running.size + this.booting.size >= this.max) {
      if (this.running.size) {
        const [lru] = [...this.running].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        await this.halt(lru);
      } else {
        // Only boots under way hold the slots: wait for one to come up (then it can be halted) or fail.
        await Promise.race([...this.booting].map((k) => this.starting.get(k)?.catch(() => {}) ?? Promise.resolve()));
      }
    }
    this.booting.add(key);
    const dir = join(this.root, key);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    try {
      await copyData(join(this.dataDir, 'coordinator.db'), join(dir, 'coordinator.db'));
    } catch (err) {
      await rm(dir, { recursive: true, force: true }); // an unscrubbed copy is not left lying
      throw err;
    }

    const port = await freePort();
    const password = randomBytes(16).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const proc = spawn(process.execPath, [join(cwd, 'server.ts')], {
      cwd,
      env: previewEnv(port, dir, password, secret),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const keep = (d: Buffer) => (log = (log + d).slice(-3000));
    proc.stdout!.on('data', keep);
    proc.stderr!.on('data', keep);
    const r: Running = { proc, port, auth: new Auth(password, secret), dir, head: await head(cwd), lastUsed: Date.now() };
    proc.on('exit', () => {
      if (this.running.get(key) !== r) return;
      this.running.delete(key);
      // In `stopping`, so a boot right after waits it out and its new copy is not deleted.
      const job = rm(dir, { recursive: true, force: true })
        .catch((err) => console.error(`Could not delete the preview folder ${dir}: ${thrown(err).message}`))
        .finally(() => this.stopping.delete(key));
      this.stopping.set(key, job);
    });
    const fail = async (why: string) => {
      await end(proc, this.killAfterMs);
      await rm(dir, { recursive: true, force: true });
      return new PreviewError(502, `${why}${log ? `\n--- preview output ---\n${log}` : ''}`);
    };
    for (const deadline = Date.now() + BOOT_TIMEOUT_MS; ; await sleep(100)) {
      if (proc.exitCode !== null || proc.signalCode) throw await fail(`The preview exited during boot (code ${proc.exitCode})`);
      if (Date.now() > deadline) throw await fail(`The preview did not answer within ${BOOT_TIMEOUT_MS / 1000} s`);
      // A server that accepts and never answers must not hold the loop past its deadline: http alone waits for ever.
      const answer = await health(port, this.healthMs);
      if (!answer) continue;
      // A branch from before preview mode would serve with turns and pushes switched on.
      if (answer.preview !== true) throw await fail("This branch's server has no preview mode; rebase it onto main first");
      break;
    }
    this.running.set(key, r);
    return r;
  }

  /**
   * Serve /preview/<id>/... for a signed-in person. A page load starts a stopped preview (or restarts
   * one whose branch moved on); anything else to a stopped one gets a 503, so a forgotten tab's
   * stream doesn't keep it alive.
   */
  async proxy(req: IncomingMessage, res: ServerResponse, ticketId: number, rest: string, session: Session | null) {
    const ticket = this.store.getTicket(ticketId);
    if (!ticket || ticket.status === 'closed' || !this.offered(ticketId)) throw new PreviewError(404, 'There is no preview for this minion');
    const page = req.method === 'GET' && /text\/html/.test(String(req.headers.accept ?? ''));
    let r = this.running.get(String(ticketId));
    // Only a person's page load starts one; a file token's request reaches a running preview only.
    if (page && session && (!r || r.head !== (await head(ticket.cwd!)))) r = await this.boot(String(ticketId), ticket.cwd!);
    this.serve(req, res, r, rest, session);
  }

  /**
   * Serve /preview/build/<n>/... for a signed-in person: build/<n>'s tip, in the scheme whose code this
   * server runs. A page load starts it, and the first one after the tip moved checks out the new tip and
   * restarts it on a fresh copy of the data. A build with no branch has none, and loses what it had.
   */
  async proxyBuild(req: IncomingMessage, res: ServerResponse, n: number, rest: string, session: Session | null) {
    const scheme = this.buildScheme();
    const repo = scheme?.repo_dir;
    const tip = repo ? await buildTip(repo, n) : null;
    if (!scheme || !repo || !tip) {
      if (scheme) await this.dropBuild(scheme, n);
      throw new PreviewError(404, `There is no build/${n} branch to preview`);
    }
    const page = req.method === 'GET' && /text\/html/.test(String(req.headers.accept ?? ''));
    const key = buildKey(n);
    let r = this.running.get(key);
    if (page && session && (!r || r.head !== tip)) {
      const cwd = join(this.buildsDir(scheme), String(n));
      r = await this.boot(key, cwd, async () => {
        const opts = { cwd: repo, timeout: 60_000 };
        try {
          // Detached, so build/<n> stays free for the feeders' merges to move; nobody edits this worktree, so --force loses nothing.
          if (existsSync(join(cwd, '.git'))) await gitAsync('git', ['checkout', '--quiet', '--force', '--detach', tip], { ...opts, cwd });
          else {
            await rm(cwd, { recursive: true, force: true });
            await gitAsync('git', ['worktree', 'prune'], opts);
            await gitAsync('git', ['worktree', 'add', '--quiet', '--detach', cwd, tip], opts);
          }
        } catch (err) {
          throw new PreviewError(502, `Could not check out build/${n} for its preview: ${String(thrown(err).stderr || thrown(err).message).trim()}`);
        }
        if (!existsSync(join(cwd, 'server.ts'))) throw new PreviewError(400, `build/${n} has no server.ts to preview`);
      });
    }
    this.serve(req, res, r, rest, session);
  }

  private serve(req: IncomingMessage, res: ServerResponse, r: Running | undefined, rest: string, session: Session | null) {
    if (!r) throw new PreviewError(503, 'This preview stopped after an hour unused; reload the page to start it again');
    // A file token's request comes from anyone holding the link, so only a person keeps a preview up.
    if (session) r.lastUsed = Date.now();

    const headers = { ...req.headers };
    delete headers.authorization;
    // The live cookie means nothing to the preview; it gets its own, for the same person (none for a file token's request).
    if (session) headers.cookie = r.auth.issueCookie({ id: session.uid ?? -1, name: session.name }, false).split(';')[0];
    else delete headers.cookie;
    // Never let the preview set or clear the live session cookie.
    forward(req, res, r.port, rest, headers, { what: 'The preview', answer: (h) => delete h['set-cookie'] });
  }
}
