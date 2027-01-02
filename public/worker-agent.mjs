#!/usr/bin/env node
// A minion worker's own program (Build 7 T5), on Linux or in a Windows PC's citadel-workers distro. tools/worker/install-worker.sh
// makes it a service there, run only by the PC's machine agent: its Set up on Minion turns, or on Linux its elevate script (H2). It runs the worker that syncs and starts turns (machine-worker.mjs, downloaded from the app), keeps
// that worker's image current (the app's build files, with the app's own claude version on top), holds the owner's caps from
// config.json, and runs the self-test the owner asks for on the Machines page. It is apart from machine-agent.mjs, and opens no
// connection of its own, because that computer's agent holds the machine's one connection.
//   node worker-agent.mjs <app url> <config.json>
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, homedir, hostname, totalmem } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REPORT_MS = 2_000;
const DISK_MS = 5 * 60_000;
/** Unused images are pruned at most this often (friends' PCs F3). */
const PRUNE_MS = 30 * 60_000;
/** The share of its disk cap past which it clears what can be made or fetched again (#2924), so it never gets to the cap where turns stop. */
const TIGHT = 0.85;
/** While short of space the package caches go at most this often (at the cap itself, every PRUNE_MS): each time costs the next builds a cold start. */
const CACHES_MS = 6 * 60 * 60_000;
/** The Builds role's images, by name, and its cache volumes (machine-agent.mjs BUILD_VOLUMES): on Windows they sit in this worker's podman. */
const BUILD_IMAGE = /^ghcr\.io\/caraminden\/citadel-build-[a-z0-9-]+@/;
const BUILD_CACHES = ['citadel-gradle', 'citadel-cargo', 'citadel-npm'];
const HOME_VOLUME = 'citadel-worker-home';
/** The package tools' folders in the turns' home and the cache in each, beside settings and sign-ins, which are never touched. */
const HOME_CACHES = [
  ['.npm', '_cacache'],
  ['.gradle', 'caches'],
  ['.cargo', 'registry'],
];
/** Podman's files for this user. */
const CONTAINERS = join(homedir(), '.local/share/containers');
const SIGN_IN_MS = 10_000;
/** How often Claude Code is asked to look at each login here (#3071); a login's own token lasts some eight hours. */
const LOGIN_MS = 6 * 60 * 60_000;
/** While its owner signs it in to Claude from the page (#3025), it reports this often. */
const SIGNING_MS = 500;
const SIGN_IN_AWAY_MS = 30_000;
/** The container a sign-in runs in, and the most it says of what one printed. */
const SIGN_IN_BOX = 'citadel-worker-signin';
const SIGN_IN_OUT = 8_000;
/**
 * Claude Code's own sign-in in its container, for the account folder $1, on a terminal wide enough for its link. While it
 * runs, a copy beside the login already there (in that same folder, with its time kept) brings that back should a
 * sign-in that failed leave none, or an empty one; one cut off by a power cut is put right by the next. It ends at a stop (TERM), and by itself after 15 minutes.
 */
export const SIGN_IN_SH = `c="$1/.credentials.json"
k="$1/.credentials.before-signin"
back() { [ -s "$c" ] || [ ! -s "$k" ] || mv -f "$k" "$c"; rm -f "$k"; }
mkdir -p "$1"
back
[ ! -s "$c" ] || cp -p "$c" "$k" || exit 1
exec 3<&0
timeout --foreground -k 5 900 script -qfec 'stty cols 4000; claude auth login --claudeai' /dev/null <&3 &
p=$!
trap 'kill "$p" 2>/dev/null; wait "$p"; back; exit 143' TERM INT HUP
wait "$p"
code=$?
back
exit $code`;
/** A failed image build is tried again after this long. */
const BUILD_AGAIN_MS = 10 * 60_000;
const BUILD_MS = 60 * 60_000;
const IMAGE = 'localhost/citadel-worker';
/** Before there is an image: never run, so podman doesn't go looking for it. */
const NO_IMAGE = `${IMAGE}:none`;
/** The worker layer's build file among the app's (src/worker-join.ts WORKER_LAYER_DIR, offered under worker/). */
const WORKER_LAYER = 'worker/Containerfile';
/** Exit status the service takes as "don't start me again" (RestartPreventExitStatus): a newer install has this machine's token. */
const REPLACED = 64;
/** The root helper's one command this user may run through sudo (install-worker.sh's sudoers file): the page's caps, raised. */
const PAGE_CAPS = ['-n', '/usr/local/bin/citadel-worker', 'page-caps'];
/** Where the self-test's folders show inside its container. */
const TEST_ROOT = '/citadel-self-test';
/** Where `citadel-worker folder add` mounts each of the owner's host folders in this distro, as root (T8). */
export const HOST_SRC = '/mnt/citadel-host';
/** A host folder's name: its place in a marked minion's container, /host/<name>. */
export const FOLDER_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** @param {string} cmd @param {string[]} args @param {number} [timeout] @param {AbortSignal} [signal] @returns {Promise<{ code: number, out: string, err: string }>} */
const run = (cmd, args, timeout = 60_000, signal = undefined) => new Promise((done) => execFile(cmd, args, { timeout, maxBuffer: 8 << 20, signal }, (err, out, stderr) => done({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(out), err: String(stderr || err?.message || '') })));
/** What a program's output ends on. A Node crash ends on its version, so that one is told by its error line. @param {string} s */
export const lastLine = (s) => {
  const lines = s.trim().split('\n');
  const crash = /^Node\.js v\d/.test(lines.at(-1) ?? '') && (lines.find((l) => /^\w*Error\b/.test(l)) ?? lines.slice(0, -1).findLast((l) => l.trim()));
  return (crash || lines.at(-1) || '').slice(0, 300);
};

/** The owner's config, checked; throws with what is wrong. @param {unknown} raw */
export function agentConfig(raw) {
  const c = /** @type {Record<string, unknown>} */ (raw ?? {});
  const num = (/** @type {string} */ k, /** @type {number} */ max) => {
    const n = Number(c[k]);
    if (!Number.isFinite(n) || n < 1 || n > max) throw new Error(`${k} must be a number from 1 to ${max}`);
    return Math.floor(n);
  };
  if (typeof c.root !== 'string' || !isAbsolute(c.root)) throw new Error('root must be a full path');
  return {
    root: c.root,
    /** An image of the owner's own in place of Citadel's; they keep it current. */
    image: typeof c.image === 'string' && c.image ? c.image : null,
    podman: typeof c.podman === 'string' ? c.podman : 'podman',
    caps: { workers: num('workers', 64), threads: num('threads', 1024), memory_gb: num('memory_gb', 4096), disk_gb: num('disk_gb', 100_000) },
    ...hostFolders(c.folders),
  };
}

/**
 * The caps the Machines page sent (Build 7 M3): whole numbers from 0, each a ceiling under config.json's; anything else is left out.
 * @param {unknown} raw @returns {Partial<Record<'workers' | 'threads' | 'memory_gb' | 'disk_gb', number>>}
 */
export function pageCaps(raw) {
  const c = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
  /** @type {Partial<Record<'workers' | 'threads' | 'memory_gb' | 'disk_gb', number>>} */
  const out = {};
  for (const k of /** @type {const} */ (['workers', 'threads', 'memory_gb', 'disk_gb'])) if (Number.isInteger(c[k]) && /** @type {number} */ (c[k]) >= 0) out[k] = /** @type {number} */ (c[k]);
  return out;
}

/**
 * The owner's host folders (T8, "Chosen folders + programs"): { <name>: { path, write? } } in config.json, which only
 * `citadel-worker folder` (as root) changes. A bad one is left out with a problem saying why; read-only unless write is true.
 * @param {unknown} raw @returns {{ folders: { name: string, path: string, write: boolean }[], problems: string[] }}
 */
export function hostFolders(raw) {
  /** @type {{ name: string, path: string, write: boolean }[]} */
  const folders = [];
  /** @type {string[]} */
  const problems = [];
  if (raw === undefined || raw === null) return { folders, problems };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { folders, problems: ['folders must be { <name>: { path, write } }'] };
  for (const [name, v] of Object.entries(raw)) {
    const f = /** @type {Record<string, unknown>} */ (v ?? {});
    if (!FOLDER_NAME.test(name)) problems.push(`folder "${name}": names are lower-case letters, digits, - and _`);
    else if (typeof f.path !== 'string' || !folderPath(f.path)) problems.push(`folder ${name}: its path must be a full Windows or Linux path to a folder, not a whole drive`);
    else if (f.write !== undefined && typeof f.write !== 'boolean') problems.push(`folder ${name}: write must be true or false`);
    else folders.push({ name, path: f.path, write: f.write === true });
  }
  return { folders: folders.slice(0, 20), problems: folders.length > 20 ? [...problems, 'only the first 20 folders are used'] : problems };
}

/** A folder's path as the owner gives it: C:\\Users\\me\\Photos, or /home/me/photos on Linux. Never a drive's root, nor / . @param {string} p */
export function folderPath(p) {
  if (/[\0-\x1f,]/.test(p)) return false;
  if (/^[A-Za-z]:\\/.test(p)) return /^[A-Za-z]:\\(?!\\)[^:*?"<>|]*[^\\:*?"<>|\s]$/.test(p) && !/(^|\\)\.\.(\\|$)/.test(p);
  return isAbsolute(p) && normalize(p) === p && p !== '/' && !p.endsWith('/');
}

/** Which of `folders` are mounted at HOST_SRC now (citadel-worker mount-folders), from this distro's mount table. @param {string} [table] */
export function mountedFolders(table = safeRead('/proc/self/mountinfo')) {
  const at = new Set(
    table
      .split('\n')
      .map((l) => l.split(' ')[4] ?? '')
      .filter((p) => p.startsWith(`${HOST_SRC}/`))
      .map((p) => p.slice(HOST_SRC.length + 1)),
  );
  return at;
}

/** The binds a marked minion's container gets: each mounted folder at /host/<name>, read-only unless the owner said write. @param {{ name: string, write: boolean }[]} folders @param {Set<string>} mounted */
export function hostMounts(folders, mounted) {
  return folders.filter((f) => mounted.has(f.name)).map((f) => ({ src: `${HOST_SRC}/${f.name}`, dst: `/host/${f.name}`, ro: !f.write }));
}

/** What `du` is asked, each part before the folder it is in: du counts a file once, under the first that has it. @param {string} root @param {string} containers */
const diskFolders = (root, containers) => {
  const vols = join(containers, 'storage/volumes');
  return [join(root, 'fs'), ...BUILD_CACHES.map((v) => join(vols, v, '_data')), ...HOME_CACHES.map(([d]) => join(vols, HOME_VOLUME, '_data', d)), vols, containers, root];
};

/**
 * What `du` said of diskFolders, in GB: the total, and what fills it (#2924). Null when it gave no total.
 * @param {string} out @param {string} root @param {string} containers
 * @returns {{ total: number, parts: { images: number, caches: number, minions: number, other: number } } | null}
 */
export function diskParts(out, root, containers) {
  const kb = new Map(
    out
      .trim()
      .split('\n')
      .map((l) => /** @type {[string, number]} */ ([l.slice(l.indexOf('\t') + 1), Number(l.split('\t')[0])])),
  );
  const gb = (/** @type {number} */ n) => Math.round(n / 104858) / 10;
  const total = kb.get('total');
  if (!total || !Number.isFinite(total)) return null;
  const sum = (/** @type {string[]} */ dirs) => dirs.reduce((a, d) => a + (kb.get(d) || 0), 0);
  const [fs, ...rest] = diskFolders(root, containers);
  const [minions, caches, images] = [sum([fs]), sum(rest.slice(0, -3)), sum([containers])];
  return { total: gb(total), parts: { images: gb(images), caches: gb(caches), minions: gb(minions), other: gb(Math.max(0, total - minions - caches - images)) } };
}

export class WorkerAgent {
  /** @param {{ config: unknown, appUrl: string, token: string, Worker: typeof import('./machine-worker.mjs').Worker, accounts?: { ACCOUNTS: number, accountDir: (n: number) => string }, installed?: number, log?: (...a: unknown[]) => void, run?: typeof run, exit?: (code: number) => void, spawn?: typeof spawn }} o */
  constructor(o) {
    this.cfg = agentConfig(o.config);
    this.appUrl = o.appUrl;
    this.token = o.token;
    this.Worker = o.Worker;
    /** The account folders: machine-worker.mjs's own (ACCOUNTS, accountDir), so a raised count follows. Without them (an older copy of it) only the first is watched for a sign-in, and none can be signed in from the page. */
    this.accounts = o.accounts;
    this.log = o.log ?? (() => {});
    this.exec = o.run ?? run;
    this.spawn = o.spawn ?? spawn;
    /** @type {typeof run} */
    this.podman = (cmd, args, timeout, signal) => (args.includes(NO_IMAGE) ? Promise.resolve({ code: 1, out: '', err: 'no image yet' }) : this.exec(cmd, args, timeout, signal));
    this.exit = o.exit ?? ((code) => process.exit(code));
    this.boot = randomBytes(8).toString('hex');
    this.installed = o.installed ?? 0;
    /** Another program spoke for this machine a moment ago: it ends its turns first. */
    this.wait = true;
    /** The caps its owner set on the Machines page (Build 7 M3), from each sync's reply: it holds these where set, else config.json's (want). */
    this.page = {};
    /** What this PC has: the page's threads and memory are held to it. */
    this.here = { threads: cpus().length, memory_gb: Math.floor(totalmem() / 1024 ** 3) };
    /** The threads and memory the root helper last set this PC's slice to (#2085); null: config.json's, as install and caps set it. */
    this.slice = null;
    /** The last threads and memory it asked the root helper for, so a refused ask is made once until they change. */
    this.asked = '';
    this.raising = false;
    // WSL2 says so in its kernel's name; the app then shows PowerShell commands.
    this.wsl = /microsoft/i.test(safeRead('/proc/sys/kernel/osrelease'));
    // No image yet: its claude is unknown, so the app places nothing here until it is.
    this.worker = this.newWorker('citadel-worker', this.cfg.root, this.cfg.image ?? NO_IMAGE);
    this.worker.cfg.max = 0;
    /** @type {{ state: string, text: string } | null} */
    this.image = this.cfg.image ? { state: 'own', text: this.cfg.image } : null;
    this.building = false;
    this.builtAt = 0;
    /** @type {boolean | null} */
    this.github = null;
    /** Why a sign-in could not be read (#2338), or null when both could. @type {string | null} */
    this.signInWhy = null;
    /** @type {number | null} */
    this.disk = null;
    /** What fills it (diskParts). @type {NonNullable<ReturnType<typeof diskParts>>['parts'] | null} */
    this.parts = null;
    /** The build images the app uses now, by digest: any other of its build images here is an old one. @type {string[]} */
    this.builds = [];
    this.measuring = false;
    /** The package caches are being cleared: no turn starts meanwhile. */
    this.clearing = false;
    /** Looks in a row that found it short of space. */
    this.shortFor = 0;
    this.at = { disk: 0, signIn: 0, logins: 0, worker: 0, prune: 0, caches: 0 };
    /** The agent code's hash as the app first gave it. @type {string | null} */
    this.code = null;
    /** @type {{ id: string, done: boolean, lines: { key: string, state: string, text: string }[] } | null} */
    this.test = null;
    /** The sign-in to Claude its owner started on the page (signIn). @type {{ id: string, n: number, out: string, code: string | null, exit: number | null, there: boolean | null, child: import('node:child_process').ChildProcess | null, stopped: boolean, stopping: boolean } | null} */
    this.signin = null;
    /** When a report last got an answer. */
    this.heardAt = Date.now();
    /** One an earlier run of this program left behind, being stopped: minions' containers outlive a restart, and so does its. @type {Promise<unknown>} */
    this.left = Promise.resolve();
    /** The look at the logins that runs now: a sign-in waits for it, so a refused old login never blanks the new one. @type {Promise<void>} */
    this.looking = Promise.resolve();
  }

  /** @param {string} container @param {string} root @param {string} image */
  newWorker(container, root, image) {
    // No link of the agent's here: a start, steer or stop reaches it at its next sync (SYNC_MS, half a second). Machines.pokeWorker
    // writes to the PC's other agent's stream, if it has one, whose worker is null without a worker block.
    const w = new this.Worker({ config: { root, image, container, podman: this.cfg.podman, max: this.cfg.caps.workers, node: 'node', claude: 'claude' }, appUrl: this.appUrl, token: this.token, log: this.log, run: this.podman });
    const call = w.call.bind(w);
    // Its syncs say they are this program's: another worker with this token (an agent's worker block) is refused.
    w.call = (path, init = {}) => call(path, { ...init, headers: { ...init.headers, 'X-Citadel-Worker': this.boot } });
    return w;
  }

  async start() {
    this.worker.cfg.host = hostMounts(this.cfg.folders, mountedFolders());
    await this.worker.start();
    this.left = this.exec(this.cfg.podman, ['stop', '-t', '5', SIGN_IN_BOX]);
    this.fit();
    this.log(`Minion turns: up to ${this.cfg.caps.workers} at once, in ${this.cfg.root}`);
    for (;;) {
      await this.report().catch((err) => this.unheard(err));
      if (this.stopped) return;
      await sleep(this.signin ? SIGNING_MS : REPORT_MS);
    }
  }

  /** A report that failed. Citadel gives a sign-in up once this is away 30 s, and a removed computer is never told so: it ends here. @param {Error} err */
  unheard(err) {
    this.quiet(`Could not reach the app (${err.message})`);
    if (Date.now() - this.heardAt > SIGN_IN_AWAY_MS) this.keepSignIn(null);
  }

  stop() {
    this.stopped = true;
    this.worker.stop();
  }

  /** Log a trouble once until it changes. @param {string} text */
  quiet(text) {
    if (text !== this.said) this.log((this.said = text));
  }

  /** @param {string} path @param {RequestInit} [init] */
  call(path, init = {}) {
    return fetch(new URL(path, this.appUrl), { ...init, headers: { Authorization: `Bearer ${this.token}`, ...init.headers }, signal: init.signal ?? AbortSignal.timeout(30_000) });
  }

  /** @param {string} path @param {RequestInit} [init] */
  async json(path, init) {
    const res = await this.call(path, init);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error ?? `it answered ${res.status}`);
    return body;
  }

  /** What its owner wants: the Machines page's caps where set, else config.json's (the PC's own); threads and memory within what this PC has. */
  want() {
    const c = this.cfg.caps;
    /** @param {'workers' | 'threads' | 'memory_gb' | 'disk_gb'} k */
    const pick = (k) => this.page[k] ?? c[k];
    return { workers: pick('workers'), threads: Math.min(pick('threads'), this.here.threads), memory_gb: Math.min(pick('memory_gb'), this.here.memory_gb), disk_gb: pick('disk_gb') };
  }

  /** The caps it holds now: what its owner wants, threads and memory as far as this PC's slice was set. */
  held() {
    const w = this.want();
    const slice = this.slice ?? this.cfg.caps;
    return { ...w, threads: Math.min(w.threads, slice.threads), memory_gb: Math.min(w.memory_gb, slice.memory_gb) };
  }

  /**
   * Set this PC's slice to the threads and memory its owner wants, through the root helper (citadel-worker page-caps), at
   * its first sync and whenever they change: config.json stays the PC's own, and the worker holds workers and disk itself.
   */
  async raise() {
    const w = this.want();
    const ask = `${w.threads} ${w.memory_gb}`;
    if (ask === this.asked || this.raising) return;
    this.asked = ask;
    this.raising = true;
    const got = await this.exec('sudo', [...PAGE_CAPS, '--threads', String(w.threads), '--memory', String(w.memory_gb)]).finally(() => (this.raising = false));
    if (!got.code) {
      this.slice = { threads: w.threads, memory_gb: w.memory_gb };
      this.log(lastLine(got.out));
    } else if (w.threads > (this.slice ?? this.cfg.caps).threads || w.memory_gb > (this.slice ?? this.cfg.caps).memory_gb)
      // Only a raise needs it: a PC set up before the helper holds lower ones on its containers (fit).
      this.log(`Could not raise this PC's threads and memory to the Machines page's (${lastLine(got.err || got.out)}). A PC set up before this could run its install command again, or citadel-worker caps sets them here.`);
    this.fit();
  }

  full() {
    return this.disk !== null && this.disk >= this.held().disk_gb;
  }

  /** Near its disk cap: it clears old images and caches (tidy), and the app has it clear closed minions' copies sooner (src/machine-away.ts). */
  tight() {
    return this.disk !== null && this.disk >= this.held().disk_gb * TIGHT;
  }

  /** The owner's most workers, or none while there is no image, it has only just taken this machine over, the disk cap is reached or its caches are being cleared: turns that run go on. */
  fit() {
    this.worker.cfg.max = this.wait || this.full() || this.clearing || !(this.image?.state === 'own' || this.image?.state === 'ready') ? 0 : this.held().workers;
    // Threads and memory below what the PC's slice holds go on its containers too (machine-worker.mjs containerArgs).
    const held = this.held();
    const slice = this.slice ?? this.cfg.caps;
    this.worker.cfg.limits = held.threads < slice.threads || held.memory_gb < slice.memory_gb ? { threads: held.threads, memory_gb: held.memory_gb } : null;
  }

  /** Tell the app how this worker stands, and do what it answers. */
  async report() {
    // The owner's folders as mounted now: a marked minion's turn starting next gets these (machine-worker.mjs boxOf).
    const mounted = mountedFolders();
    this.worker.cfg.host = hostMounts(this.cfg.folders, mounted);
    const folders = this.cfg.folders.map((f) => ({ ...f, ready: mounted.has(f.name) }));
    const body = {
      boot: this.boot,
      installed: this.installed,
      host: hostname(),
      wsl: this.wsl,
      caps: this.cfg.caps,
      held: this.held(),
      pc: this.here,
      image: this.image,
      github: this.github,
      signin_why: this.signInWhy ?? this.worker.signedIn.why ?? null,
      // It can be signed in to Claude from the page: true with an image to do it in. An older copy of this says nothing.
      signs: this.accounts ? this.worker.cfg.image !== NO_IMAGE : null,
      signin: this.signin && { id: this.signin.id, n: this.signin.n, out: this.masked(this.signin), coded: this.signin.code !== null, exit: this.signin.exit, there: this.signin.there },
      disk_gb: this.disk,
      disk_parts: this.parts,
      full: this.full(),
      tight: this.tight(),
      test: this.test,
      folders,
      folder_problems: this.cfg.problems,
    };
    const reply = await this.json('/api/machines/worker', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    this.said = null;
    this.heardAt = Date.now();
    if (!this.code && !reply.replaced) this.log(`Connected to ${this.appUrl} as ${hostname()}`);
    if (reply.replaced) {
      this.log('Another worker has this machine: this one stops, and its turns with it. (Run the install command here again to move it back.)');
      this.stop();
      // The other one is handed these turns: they must not run on both.
      await this.exec(this.cfg.podman, ['rm', '-f', '-t', '0', 'citadel-worker']);
      // And a marked minion's own container, with the owner's folders (T8).
      await this.exec(this.cfg.podman, ['rm', '-f', '-t', '0', 'citadel-worker-host']);
      await this.exec(this.cfg.podman, ['stop', '-t', '5', SIGN_IN_BOX]);
      this.worker.turns.clear();
      this.worker.save();
      return this.exit(REPLACED);
    }
    this.wait = reply.wait === true;
    this.page = pageCaps(reply.caps);
    this.builds = Array.isArray(reply.builds) ? reply.builds.filter((/** @type {unknown} */ i) => typeof i === 'string') : [];
    this.fit();
    this.keepSignIn(reply.signin);
    void this.raise();
    // Newer code at the app: the service starts this again, on it. Turns run on in the container, but a restart can wait for them.
    this.code ??= reply.agent;
    if (reply.agent !== this.code && !this.worker.turns.size && !this.building && !this.testing && !this.signin) {
      this.log('The app has newer worker code: starting again on it.');
      this.stop();
      return this.exit(0);
    }
    // Ships go first: a build would slow the tests a ship is waiting on.
    if (reply.ships && !this.building && !this.image) this.image = { state: 'building', text: "Waiting for a ship's tests on this PC to end." };
    else if (reply.claude && reply.image && !reply.ships) void this.keepImage(String(reply.claude).split(' ')[0], reply.image);
    void this.keepFacts();
    if (reply.test && reply.test !== this.test?.id && !this.testing) void this.selfTest(reply.test);
    else if (!reply.test && this.test?.done) this.test = null;
  }

  /** What a sign-in printed, as it may be told: its end, with the pasted code masked. @param {NonNullable<WorkerAgent['signin']>} s */
  masked(s) {
    return (s.code ? s.out.split(s.code).join('[code]') : s.out).slice(-SIGN_IN_OUT);
  }

  /** Run the sign-in the app asks for, hand it the code once it is pasted, and stop any other. @param {{ id: string, n: number, code?: string } | null | undefined} ask */
  keepSignIn(ask) {
    const s = this.signin;
    if (s && s.id !== ask?.id) {
      if (s.exit !== null) this.signin = null;
      else {
        s.stopped = true;
        // Asked again until it has ended: its container may not have been there yet.
        if (!s.stopping) {
          s.stopping = true;
          void this.exec(this.cfg.podman, ['stop', '-t', '5', SIGN_IN_BOX]).finally(() => (s.stopping = false));
        }
      }
    } else if (s && ask?.code && s.code === null && s.child?.stdin?.writable) {
      s.code = ask.code;
      s.child.stdin.write(`${s.code}\r`);
    } else if (!s && ask) void this.signIn(ask.id, ask.n);
  }

  /**
   * Sign account `n` in to Claude there: Claude Code's own sign-in, in a container of its own with the minions' home, in
   * that account's own folder (#3025). The app reads its link in what it prints; the login itself stays in that home.
   * @param {string} id @param {number} n
   */
  async signIn(id, n) {
    /** @type {NonNullable<WorkerAgent['signin']>} */
    const s = (this.signin = { id, n, out: '', code: null, exit: null, there: null, child: null, stopped: false, stopping: false });
    const { podman } = this.cfg;
    try {
      const image = this.worker.cfg.image;
      if (!this.accounts || !(Number.isInteger(n) && n >= 1 && n <= this.accounts.ACCOUNTS) || image === NO_IMAGE) throw new Error('This worker cannot sign that account in.');
      await this.left;
      await this.looking;
      if (s.stopped) throw new Error('stopped');
      const dir = `/home/worker/${this.accounts.accountDir(n)}`;
      // Account 1 is Claude Code's default folder, as a turn on it has it. podman's :U walks the whole home, and fails on a file
      // a turn takes away meanwhile; with a turn there the home is this user's already.
      const args = [
        'run',
        '--rm',
        '--replace',
        '-i',
        '--init',
        // The image's own (SIGRTMIN+3, for systemd) would end the script before it puts the old login back.
        '--stop-signal',
        'SIGTERM',
        '--name',
        SIGN_IN_BOX,
        '--userns=keep-id',
        '--network=host',
        '-e',
        'HOME=/home/worker',
        ...(n === 1 ? [] : ['-e', `CLAUDE_CONFIG_DIR=${dir}`]),
        '-w',
        '/home/worker',
        '-v',
        `${HOME_VOLUME}:/home/worker${this.worker.turns.size ? '' : ':U'}`,
        image,
        'sh',
        '-c',
        SIGN_IN_SH,
        'sh',
        dir,
      ];
      const child = (s.child = this.spawn(podman, args, { stdio: ['pipe', 'pipe', 'pipe'] }));
      child.stdin?.on('error', () => {}); // it may have ended already
      for (const from of [child.stdout, child.stderr]) from?.setEncoding('utf8').on('data', (/** @type {string} */ d) => (s.out = (s.out + d).slice(-20_000)));
      const code = await new Promise((done, failed) => child.on('error', failed).on('close', (c) => done(c ?? 1)));
      if (code === 0) {
        // Read at once, whichever accounts were there before: the page's chip follows, and a login to another organization shows.
        const got = await this.worker.readSignIns();
        s.there = got.slots && got.slots.some((/** @type {{ n: number }} */ a) => a.n === n);
        await this.worker.checkSignIn(got);
      }
      s.exit = code;
      this.log(`The sign-in to Claude account ${n} from the Machines page ended (${code}).`);
    } catch (err) {
      s.out += `\n${err.message}`;
      s.exit = 1;
    }
  }

  /** The disk it uses and which sign-ins are there. */
  async keepFacts() {
    const now = Date.now();
    if (now - this.at.disk >= DISK_MS && !this.measuring) {
      this.at.disk = now;
      this.measuring = true;
      await this.keepDisk(now).finally(() => (this.measuring = false));
    }
    if (now - this.at.signIn >= SIGN_IN_MS) {
      this.at.signIn = now;
      // Read inside podman's user namespace (#2392): the volume's folder isn't readable from here on every PC.
      const got = await this.worker.readSignIns();
      this.github = got.github;
      // A read that gave null says why (#2338), so the page never shows "checking" for a check that already failed.
      this.signInWhy = got.why;
      // The worker looks for itself every few minutes; a sign-in just made there shows at once.
      // Each account's folder (machine-worker.mjs accountDir): a sign-in made, made again (#3022) or gone in any of them is read again.
      const said = (/** @type {typeof got.slots} */ slots) => String(slots?.map((s) => `${s.n}@${s.changed}${s.dead ? ' dead' : ''}`) ?? null);
      if (got.slots && said(got.slots) !== said(this.worker.signedIn.slots)) await this.worker.checkSignIn(got);
      if (now - this.at.logins >= LOGIN_MS && got.slots && !this.signin && this.worker.cfg.image !== NO_IMAGE && (this.image?.state === 'own' || this.image?.state === 'ready')) {
        this.at.logins = now;
        // After one still under way: a self-test can ask for the next early.
        this.looking = this.looking.then(() => this.lookAtLogins(got.slots ?? []));
      }
    }
  }

  /**
   * Have Claude Code look at each login here, so one that ended is known before a turn fails on it (#3071). `/usage` is
   * answered by Claude Code itself, with no model turn; starting up, it renews a login whose token ran out, as any turn
   * does, and blanks one Anthropic refuses to renew. The next read of the files finds that. `claude auth status` won't do:
   * in a home that was used before it never asks Anthropic (tried on 2.1.358). The limit is long, since a renewal cut off
   * halfway could lose a good login. What it says stays out of the computer's journal, where podman logs by default.
   * @param {{ n: number, dead?: boolean }[]} slots
   */
  async lookAtLogins(slots) {
    for (const { n, dead } of slots) {
      if (dead || this.signin || !this.accounts) continue;
      const dir = n === 1 ? [] : ['-e', `CLAUDE_CONFIG_DIR=/home/worker/${this.accounts.accountDir(n)}`];
      await this.exec(
        this.cfg.podman,
        ['run', '--rm', '--log-driver=none', '--init', '--userns=keep-id', '--network=host', '-e', 'HOME=/home/worker', ...dir, '-w', '/home/worker', '-v', `${HOME_VOLUME}:/home/worker`, this.worker.cfg.image, 'timeout', '-k', '5', '120', 'claude', '-p', '/usage', '--strict-mcp-config', '--no-session-persistence'],
        150_000,
      );
    }
  }

  /** Measure the disk it uses, and make room when it is short. @param {number} now */
  async keepDisk(now) {
    // Unused build images go first (friends' PCs F3): the untagged ones a rebuild left behind; tagged images stay, so the
    // next job needn't build again. Never while an image builds (its layers are untagged until it ends) or a self-test runs.
    if (!this.building && !this.testing && this.image?.state !== 'building' && now - this.at.prune >= PRUNE_MS) {
      this.at.prune = now;
      const pruned = await this.exec('nice', ['-n', '19', this.cfg.podman, 'image', 'prune', '--force'], 10 * 60_000);
      if (pruned.code !== 0) this.log(`Couldn't prune unused images: ${(pruned.err || pruned.out).trim().slice(-200)}`);
    }
    // Inside podman's user namespace: an image's files belong to ids only that can read.
    const du = await this.exec('nice', ['-n', '19', this.cfg.podman, 'unshare', 'du', '-skxc', ...diskFolders(this.cfg.root, CONTAINERS)], 10 * 60_000);
    const got = diskParts(du.out, this.cfg.root, CONTAINERS);
    // No new number: nothing is thrown away on the last one.
    if (!got) return this.fit();
    this.disk = got.total;
    this.parts = got.parts;
    this.fit();
    if (this.full()) this.quiet(`Disk cap reached (${this.disk} of ${this.held().disk_gb} GB): no turn starts here.`);
    this.shortFor = this.tight() ? this.shortFor + 1 : 0;
    if (this.shortFor) await this.tidy(now);
  }

  /**
   * Make room with what can be made or fetched again (#2924): old images at once, and the package caches from the next
   * look on, if those and the closed minions' copies the app clears weren't enough. The next look measures it.
   * @param {number} now
   */
  async tidy(now) {
    if (this.building || this.testing || this.image?.state === 'building') return;
    if (this.image?.state === 'ready') await this.prune(/** @type {string} */ (this.worker.cfg.image));
    await this.pruneBuilds();
    // A turn may be reading its caches: only with none here.
    if (this.shortFor < 2 || this.worker.turns.size || now - this.at.caches < (this.full() ? PRUNE_MS : CACHES_MS)) return;
    this.at.caches = now;
    this.clearing = true;
    this.fit();
    try {
      const { podman } = this.cfg;
      /** @type {string[]} */
      const kept = [];
      // podman refuses to remove a volume a container has, so a build's cache is never taken from under it.
      for (const v of BUILD_CACHES) {
        const gone = await this.exec(podman, ['volume', 'rm', v]);
        const made = gone.code ? gone : await this.exec(podman, ['volume', 'create', v]);
        // One that was never made is no failure: this PC runs no builds.
        if (made.code && !/no such volume/.test(made.err)) kept.push(`${v}: ${(made.err || made.out).trim().slice(-120)}`);
      }
      const at = await this.exec(podman, ['volume', 'inspect', '--format', '{{.Mountpoint}}', HOME_VOLUME]);
      const home = at.out.trim();
      if (!at.code && isAbsolute(home)) {
        // find, which follows no link, rather than rm on a path a turn could have made one in. A folder not there is no failure.
        const names = HOME_CACHES.flatMap(([d, cache], i) => [...(i ? ['-o'] : []), '-path', join(home, d, cache)]);
        const gone = await this.exec(podman, ['unshare', 'find', ...HOME_CACHES.map(([d]) => join(home, d)), '-maxdepth', '1', '(', ...names, ')', '-exec', 'rm', '-rf', '{}', '+'], 10 * 60_000);
        const why = gone.err.split('\n').filter((l) => l.trim() && !/No such file or directory/.test(l));
        if (gone.code && (why.length || !gone.err.trim())) kept.push(`${HOME_VOLUME}'s caches: ${(why.at(-1) ?? 'stopped before it finished').trim().slice(-120)}`);
      } else kept.push(`${HOME_VOLUME}: ${at.err.trim().slice(-120)}`);
      this.log(`Short of disk: cleared the package caches${kept.length ? `, but not ${kept.join('; ')}` : ''}.`);
    } finally {
      this.clearing = false;
      this.fit();
    }
  }

  /** The Builds role's images a newer release replaced. None while the app hasn't said which it uses. */
  async pruneBuilds() {
    if (!this.builds.length) return;
    /** @type {{ Names?: string[] | null, RepoDigests?: string[] | null }[]} */
    let all = [];
    try {
      all = JSON.parse((await this.exec(this.cfg.podman, ['images', '--format', 'json'])).out);
    } catch {}
    for (const i of Array.isArray(all) ? all : []) {
      const names = i.Names ?? [];
      // One the owner gave a name of their own stays, and podman refuses one a container uses.
      if (names.length && names.every((n) => BUILD_IMAGE.test(n)) && ![...names, ...(i.RepoDigests ?? [])].some((n) => this.builds.includes(n))) await this.exec(this.cfg.podman, ['rmi', ...names]);
    }
  }

  /** Have the image the app's build files and claude make, and use it. @param {string} claude @param {{ hash: string, files: string[] }} want */
  async keepImage(claude, want) {
    if (this.cfg.image) {
      if (Date.now() - this.at.worker >= DISK_MS) {
        this.at.worker = Date.now();
        await this.worker.version(['run', '--rm', this.cfg.image]);
      }
      return;
    }
    if (!/^[\w.-]{1,40}$/.test(claude) || !/^[0-9a-f]{6,64}$/.test(want.hash)) return;
    const tag = `${IMAGE}:${want.hash}-${claude}`;
    if (this.building || (this.worker.cfg.image === tag && this.image?.state === 'ready')) return;
    if (this.image?.state === 'failed' && Date.now() - this.builtAt < BUILD_AGAIN_MS) return;
    this.building = true;
    this.builtAt = Date.now();
    try {
      if ((await this.exec(this.cfg.podman, ['image', 'exists', tag])).code) await this.build(tag, claude, want);
      const there = await this.exec(this.cfg.podman, ['container', 'inspect', '--format', '{{.ImageName}}', 'citadel-worker']);
      const from = there.code ? '' : there.out.trim();
      // Running turns keep the container they are in, and a turn started now would join them there: none is (fit), and the new image takes over when they end.
      // With no container (a reboot), the turns' next checkpoint makes one from the new image.
      if (this.worker.cfg.image !== tag && this.worker.turns.size && from && from !== tag) {
        if (this.worker.cfg.image === NO_IMAGE) this.worker.cfg.image = from;
        this.image = { state: 'building', text: 'Its new image is ready, and takes over when the turns running there end.' };
        return;
      }
      this.worker.cfg.image = tag;
      await this.worker.version(['run', '--rm', tag]);
      if (!this.worker.claude) throw new Error('claude does not start in the image it built');
      this.image = { state: 'ready', text: `claude ${claude}` };
      // What `citadel-worker signin` runs.
      writeFileSync(join(this.cfg.root, 'image-tag'), tag);
      this.log(`Image ready: ${tag}`);
      void this.prune(tag);
    } catch (err) {
      this.image = { state: 'failed', text: err.message.slice(0, 300) };
      this.log(`The image could not be built: ${err.message}`);
    } finally {
      this.building = false;
      this.fit();
    }
  }

  /** @param {string} tag @param {string} claude @param {{ hash: string, files: string[] }} want */
  async build(tag, claude, want) {
    const { podman, root } = this.cfg;
    const dir = join(root, 'image');
    const base = `${IMAGE}-base:${want.hash}`;
    // The worker's own layer (deploy/worker-image, #2249: systemd, pwsh, .NET, Chrome, mise), offered as worker/ by an app that has it.
    const layer = want.files.includes(WORKER_LAYER) ? `${IMAGE}-tools:${want.hash}` : null;
    const steps = layer ? 3 : 2;
    const step = async (/** @type {string} */ text, /** @type {string[]} */ args) => {
      this.image = { state: 'building', text };
      this.log(text);
      const r = await this.exec('nice', ['-n', '19', podman, 'build', ...args], BUILD_MS);
      if (r.code) throw new Error(lastLine(r.err) || lastLine(r.out) || `podman build ended with ${r.code}`);
    };
    const missing = async (/** @type {string} */ t) => (await this.exec(podman, ['image', 'exists', t])).code !== 0;
    const needBase = await missing(base);
    if (needBase || (layer && (await missing(layer)))) {
      rmSync(dir, { recursive: true, force: true });
      for (const f of want.files) {
        const to = join(dir, f);
        // Names come from the app; one that leaves the folder is never written.
        if (normalize(f) !== f || isAbsolute(f) || f.startsWith('..')) throw new Error('the app named a build file outside its folder');
        const res = await this.call(`/worker-image/${f}`);
        if (!res.ok) throw new Error(`could not download ${f} (${res.status})`);
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, Buffer.from(await res.arrayBuffer()));
      }
    }
    if (needBase) await step(`Building its image (1 of ${steps}): the tools turns use. The first build takes about 5 minutes.`, ['-t', base, dir]);
    if (layer && (await missing(layer))) await step(`Building its image (2 of 3): what perigee's turns have (systemd, pwsh, .NET 8, headless Chrome, mise). It takes a few minutes.`, ['-t', layer, '-f', join(dir, WORKER_LAYER), '--build-arg', `BASE=${base}`, dirname(join(dir, WORKER_LAYER))]);
    const top = join(root, 'image-claude');
    mkdirSync(top, { recursive: true });
    writeFileSync(join(top, 'Containerfile'), `FROM ${layer ?? base}\nRUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@${claude} && npm cache clean --force\n`);
    await step(`Building its image (${steps} of ${steps}): claude ${claude}`, ['-t', tag, top]);
  }

  /** Earlier images, but one a container still uses (podman refuses those). @param {string} tag */
  async prune(tag) {
    const { podman } = this.cfg;
    const all = (await this.exec(podman, ['images', '--format', '{{.Repository}}:{{.Tag}}'])).out.split('\n').filter((t) => t.startsWith(`${IMAGE}:`) || t.startsWith(`${IMAGE}-base:`) || t.startsWith(`${IMAGE}-tools:`));
    const hash = tag.split(':')[1].split('-')[0];
    const keep = [tag, `${IMAGE}-base:${hash}`, `${IMAGE}-tools:${hash}`];
    for (const old of all.filter((t) => !keep.includes(t))) await this.exec(podman, ['rmi', old]);
    await this.exec(podman, ['image', 'prune', '-f']);
  }

  /**
   * The self-test, in a container and folders of its own so no running turn feels it; each check is told as it ends.
   * @param {string} id
   */
  async selfTest(id) {
    this.testing = true;
    // Its checks pass with every login ended, so the logins are looked at now too, not at their next six hours.
    this.at.signIn = this.at.logins = 0;
    /** @type {NonNullable<WorkerAgent['test']>} */
    const test = (this.test = { id, done: false, lines: [] });
    const root = join(this.cfg.root, 'self-test');
    const container = 'citadel-worker-selftest';
    const { podman } = this.cfg;
    const line = (/** @type {string} */ key, /** @type {string} */ state, /** @type {string} */ text) => {
      const has = test.lines.find((l) => l.key === key);
      if (has) Object.assign(has, { state, text });
      else test.lines.push({ key, state, text });
    };
    /** One check: its text when it passes; what it throws says why it didn't. @param {string} key @param {() => Promise<string>} what */
    const check = async (key, what) => {
      line(key, 'running', '');
      try {
        line(key, 'ok', await what());
        return true;
      } catch (err) {
        line(key, 'fail', err.message.slice(0, 300));
        return false;
      }
    };
    const inside = (/** @type {string} */ sh, timeout = 60_000) => this.exec(podman, [...this.worker.inBox(container), 'sh', '-c', sh], timeout);
    try {
      line('image', 'running', 'Waiting for the image');
      while (this.building) await sleep(500);
      if (this.image?.state === 'failed') throw new Error(`its image is not built: ${this.image.text}`);
      const w = this.newWorker(container, root, this.worker.cfg.image);
      // It has this machine's token, and would be handed its turns.
      w.poke = () => {};
      // Left by a test cut short: its container would stand in for this one's.
      await this.exec(podman, ['rm', '-f', '-t', '0', container]);
      line('image', 'running', 'Starting a container from it');
      const said = await w.selfTest({ wrapper: [], cwd: null, home: '/home/worker', roots: [TEST_ROOT] });
      const of = (/** @type {string} */ name) => said.find((l) => l.name === name);
      const image = of('container');
      line('image', image?.ok ? 'ok' : 'fail', image?.ok ? `claude ${w.claude ?? 'not found'}` : (image?.text ?? 'it said nothing'));
      if (!image?.ok) throw new Error('not tried: the container did not start');
      await check('folders', async () => {
        const l = of('folders');
        if (!l?.ok) throw new Error(l?.text ?? 'it said nothing');
        const mount = (await this.exec('findmnt', ['-no', 'PROPAGATION', '/'])).out.trim();
        if (!mount.startsWith('shared')) throw new Error(`/ is mounted ${mount || 'unknown'}, not shared, so folders added later would not reach the container: run the install command again`);
        return 'A file made on either side shows on the other';
      });
      line('disk', of('no host disk')?.ok ? 'ok' : 'fail', of('no host disk')?.text ?? 'it said nothing');
      await check('programs', async () => {
        const l = of('no Windows programs');
        if (!l?.ok) throw new Error(l?.text ?? 'it said nothing');
        if (!this.wsl) return l.text;
        // With its drives off there is no Windows program here to try, so this reads what turns them off, and looks for a way round it.
        if (!interopOff(safeRead('/etc/wsl.conf'))) throw new Error('Windows programs are not switched off in /etc/wsl.conf: run the install command again');
        if ((await inside('test -e /run/WSL')).code === 0) throw new Error("the container can reach WSL's own sockets (/run/WSL)");
        return 'Windows drives and programs are off in this distro';
      });
      const there = w.local(join(TEST_ROOT, 'scratch'));
      const synced = await check('sync', async () => {
        const began = performance.now();
        const { bundle } = await this.json('/api/machines/worker/scratch');
        mkdirSync(there, { recursive: true });
        writeFileSync(join(there, 'in.bundle'), Buffer.from(bundle, 'base64'));
        const git = await inside(`cd ${TEST_ROOT}/scratch && git clone -q -b scratch in.bundle repo && cd repo && printf '%s back' "$(cat nonce)" > answer && git add answer && git -c user.name=worker -c user.email=worker@localhost commit -q -m answer && git bundle create -q ../out.bundle scratch`);
        if (git.code) throw new Error(`git there: ${lastLine(git.err) || `exit ${git.code}`}`);
        const back = await this.json('/api/machines/worker/scratch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bundle: readFileSync(join(there, 'out.bundle')).toString('base64') }) });
        if (!back.ok) throw new Error(back.why);
        return `${((performance.now() - began) / 1000).toFixed(1)} s`;
      });
      await check('process', async () => {
        const began = performance.now();
        const file = join(TEST_ROOT, 'pid');
        const r = await this.exec(podman, [...this.worker.inBox(container, '-d'), 'sh', '-c', `echo $$ > ${file}; exec sleep 300`]);
        if (r.code) throw new Error(`it did not start: ${lastLine(r.err)}`);
        const pid = await until(() => Number(safeRead(w.local(file))) || 0);
        if (!pid) throw new Error('it did not start');
        if ((await inside(`kill -0 ${pid} && kill ${pid}`)).code) throw new Error('it was not running a moment after it started');
        if (!(await until(async () => (await inside(`kill -0 ${pid}`)).code !== 0))) throw new Error('it did not stop');
        return `${((performance.now() - began) / 1000).toFixed(1)} s`;
      });
      await check('turn', async () => {
        const l = of('turn tools');
        if (!l?.ok) throw new Error(l?.text ?? 'it said nothing');
        return l.text;
      });
      await check('link', () => this.link());
      await check('tools', async () => {
        if (!synced) throw new Error('not tried: the scratch repo did not arrive');
        const r = await inside(`cd ${TEST_ROOT}/scratch/repo && node tools/host-tools.ts check`);
        if (r.code) throw new Error(r.out.trim().split('\n').join('; ').slice(0, 300) || lastLine(r.err));
        return lastLine(r.out);
      });
    } catch (err) {
      // What stopped it is the first check's failure; the rest were never reached.
      if (!test.lines.some((l) => l.state === 'fail')) line('image', 'fail', err.message);
      for (const key of ['image', 'folders', 'sync', 'process', 'turn', 'link', 'tools', 'disk', 'programs']) {
        const l = test.lines.find((t) => t.key === key);
        if (!l || l.state === 'running') line(key, 'fail', 'Not tried: the check before it failed');
      }
    } finally {
      await this.exec(podman, ['rm', '-f', '-t', '0', container]);
      await this.exec(podman, ['volume', 'rm', '-f', `${container}-home`]);
      rmSync(root, { recursive: true, force: true });
      test.done = true;
      this.testing = false;
      this.log(`Self-test: ${test.lines.map((l) => `${l.key} ${l.state}`).join(', ')}`);
    }
  }

  /** The link to the app, measured: a small round trip, and 16 MB each way. */
  async link() {
    const trips = [];
    for (let i = 0; i < 6; i++) {
      const began = performance.now();
      const res = await this.call('/api/machines/worker/blob?bytes=0');
      await res.arrayBuffer();
      if (!res.ok) throw new Error(`the app answered ${res.status}`);
      trips.push(performance.now() - began);
    }
    // The first opened the connection; the middle of the rest is the link.
    const ms = trips.slice(1).sort((a, b) => a - b)[2];
    const bytes = 16 * 1024 * 1024;
    const mbit = (/** @type {number} */ began) => Math.round((bytes * 8) / 1000 / Math.max(1, performance.now() - began));
    let began = performance.now();
    const down = await this.call(`/api/machines/worker/blob?bytes=${bytes}`, { signal: AbortSignal.timeout(300_000) });
    if (!down.ok || (await down.arrayBuffer()).byteLength !== bytes) throw new Error('the download did not arrive whole');
    const speed = mbit(began);
    began = performance.now();
    const up = await this.json('/api/machines/worker/blob', { method: 'POST', body: Buffer.alloc(bytes), signal: AbortSignal.timeout(300_000) });
    if (up.bytes !== bytes) throw new Error('the upload did not arrive whole');
    return `${speed} Mbit/s down, ${mbit(began)} up, ${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
  }
}

/** What `what` gives once it is truthy, within 10 s; else its last answer. @template T @param {() => T | Promise<T>} what */
async function until(what) {
  const end = Date.now() + 10_000;
  for (;;) {
    const got = await what();
    if (got || Date.now() > end) return got;
    await sleep(100);
  }
}

/** Whether a wsl.conf turns Windows programs off. @param {string} conf */
export function interopOff(conf) {
  const part = conf.split(/^\s*\[/m).find((p) => /^interop\s*\]/i.test(p)) ?? '';
  return /^\s*enabled\s*=\s*"?false\b/im.test(part);
}

/** @param {string} file */
function safeRead(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [appUrl, file] = process.argv.slice(2);
  const log = (/** @type {unknown[]} */ ...a) => console.log(...a);
  try {
    if (!appUrl || !file) throw new Error('usage: node worker-agent.mjs <app url> <config.json>');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const token = readFileSync(join(dirname(file), 'machine-token'), 'utf8').trim();
    // The sync's code, taken again at each start so it never falls behind the app's side; the copy here serves when the app can't be reached.
    const to = join(dirname(fileURLToPath(import.meta.url)), 'machine-worker.mjs');
    const res = await fetch(new URL('/machine-worker.mjs', appUrl), { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (res?.ok) writeFileSync(to, await res.text());
    else if (!existsSync(to)) throw new Error(`could not download machine-worker.mjs (${res?.status ?? 'no answer'})`);
    const mod = await import('./machine-worker.mjs');
    const { Worker } = mod;
    const installed = Number(safeRead(join(dirname(file), 'installed'))) || 0;
    await new WorkerAgent({ config, appUrl, token, installed, Worker, accounts: mod.accountDir && mod.ACCOUNTS ? { ACCOUNTS: mod.ACCOUNTS, accountDir: mod.accountDir } : undefined, log }).start();
  } catch (err) {
    log(`This worker can't start: ${err.message}`);
    process.exit(1);
  }
}
