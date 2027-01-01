// Shared test plumbing: boot the real server.ts on a scratch data dir and the port it picks.
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import { chmodSync, closeSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Auth } from '../src/auth.ts';
import { Store } from '../src/db.ts';
import { freePort, listeningPort } from '../src/ports.ts';
import { MAX_STRETCH, within } from '../src/load-stretch.ts';
import { supervisorHome } from '../src/reaper.ts';
import { procsUnder } from './leak-file.ts';
import { pinTurnFiles, type TurnPins } from '../src/turn-launch.ts';
import { until } from './wait.ts';
import { freeBytes } from './shm-root.ts';
import { holds } from './holds.ts';
import { settled as settledInProcess } from '../src/settled.ts';
import { isTurnNote } from '../src/codex.ts';
import type { Resumes } from '../src/resumes.ts';
import type { StartingTurns } from '../src/starting-turns.ts';
import { dayZone, knownZone } from '../src/host-signals.ts';

/**
 * The pinned turn files (src/turn-launch.ts) for a test that starts turns or builds their hooks: server.ts
 * makes them at start. Without `dataDir` they go in a scratch folder removed when the process exits.
 */
export function testPins(dataDir?: string): TurnPins {
  const dir = dataDir ?? mkdtempSync(join(resolve(tmpdir()), 'test-pins-'));
  if (!dataDir) process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return pinTurnFiles(dir);
}

/** A reviewer Grunt's call and its answer in a minion's chat, which the review gate (src/review-gate.ts) wants before a ship. */
export function addReview(store: Pick<Store, 'addEvent'>, ticketId: number, id = 'toolu_review') {
  store.addEvent(ticketId, 'claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'citadel:reviewer', prompt: 'review' } }] } });
  store.addEvent(ticketId, 'claude', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'No findings.' }] } });
}

/** A fresh judge's Grunt and its report in a minion's chat, which the judge gate (src/judge-gate.ts) wants before a plan, page or report reaches a person. */
export function addJudge(store: Pick<Store, 'addEvent'>, ticketId: number, brief = 'judge the plan', result: object = {}, agent = 'citadel:fresh-eyes', id = `toolu_judge_${++judges}`) {
  store.addEvent(ticketId, 'claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: agent, prompt: brief } }] } });
  store.addEvent(ticketId, 'claude', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Fresh eyes: none', ...result }] } });
  return id;
}
let judges = 0;
/** addJudge on a booted server's database, for a test that reaches it only over HTTP. */
export function judged(root: string, ticketId: number) {
  const store = new Store(join(root, 'data', 'coordinator.db'));
  addJudge(store, ticketId);
  store.db.close();
}

const exited = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;
/** What a bootServer server is still doing, asked before it is stopped. */
const stillBusy = new WeakMap<ChildProcess, () => Promise<string[]>>();

/**
 * Stop servers a test started and wait until they have exited: a server still finishing its requests
 * can write into its folder while the test deletes it (ENOTEMPTY on a disk-backed TMPDIR, #218).
 * One from bootServer finishes its background work first: killed mid-way it leaves a half-written folder, and
 * the programs it was running (#3248). Work that never ends fails the test, once everything is stopped.
 */
export async function stopProcs(procs: ChildProcess[]) {
  const left = await Promise.all(
    procs.map(async (p) => {
      if (exited(p)) return [];
      const ask = stillBusy.get(p);
      const busy = ask ? await ask().catch((e) => [`the settled check failed: ${e?.message ?? e}`]) : [];
      if (exited(p)) return [];
      await new Promise((r) => {
        p.once('exit', r);
        p.kill();
      });
      return busy;
    }),
  );
  if (left.flat().length) throw new Error(`The server was still busy when the test stopped it: ${left.flat().join(', ')}`);
}

export type TempRoot = {
  /** The scratch folder. */
  dir: string;
  /** A path inside it. */
  path: (...parts: string[]) => string;
  /** child_process.spawn, with the child tracked: teardown waits for it to exit (killing it if it hasn't) before the delete. */
  spawn: (cmd: string, args: string[], opts?: SpawnOptions) => ChildProcess;
  /** A child started some other way (execFile, a ChildProcess a helper returned) that teardown must wait for too. */
  track: <T extends ChildProcess>(proc: T) => T;
  /** Listen with `server` on 127.0.0.1, port 0, and return the port the kernel gave it. Teardown closes it (and its connections). */
  serve: (server: Server | NetServer) => Promise<number>;
  /**
   * A port that refuses connections for as long as the test runs, for "the app is down": a socket on port 0 that is
   * closed straight away is a port the kernel may hand to the next listen(0), so this keeps the port held by a listener
   * that resets every connection it gets instead (the caller sees a reset, never someone else's server).
   */
  down: () => Promise<number>;
  /** Stop every tracked child (waiting for it to exit), close every server, kill what still names the folder, then delete it. */
  teardown: () => Promise<void>;
};

/**
 * A scratch folder with the teardown in the right order (#1445): its children exit first, then its servers close, then
 * the folder goes, so nothing is still writing into it when it is deleted ("directory not empty"), and a test never
 * picks a port and binds it later ("address in use"). Call `await tmp.teardown()` in `after`/`finally`. A test that
 * boots a server uses bootServer, whose stop() does the same plus the settled drain.
 */
export function tempRoot(prefix = 'test-', dir = mkdtempSync(join(resolve(tmpdir()), prefix))): TempRoot {
  const procs: ChildProcess[] = [];
  const servers: (Server | NetServer)[] = [];
  const track = <T extends ChildProcess>(proc: T): T => {
    procs.push(proc);
    return proc;
  };
  const serve = async (server: Server | NetServer) => {
    servers.push(server);
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', fail);
        ok();
      });
    });
    return (server.address() as AddressInfo).port;
  };
  return {
    dir,
    path: (...parts) => join(dir, ...parts),
    // A server.ts started this way exits with the test (#1546); other children (a Codex shim forwards CITADEL_* names) don't get the variable.
    spawn: (cmd, args, opts) => track(spawn(cmd, args, opts?.env && args.some((a) => /server\.ts$/.test(a)) ? { ...opts, env: { CITADEL_EXIT_WITH_PARENT: String(process.pid), ...opts.env } } : (opts ?? {}))),
    track,
    serve,
    down: () => serve(createNetServer((sock) => sock.destroy())),
    teardown: async () => {
      // Each step runs even if an earlier one throws, so a failed stop never leaves servers up or the folder behind.
      try {
        await stopProcs(procs);
      } finally {
        try {
          for (const s of servers) {
            (s as Server).closeAllConnections?.();
            await new Promise((r) => (s.listening ? s.close(r) : r(undefined)));
          }
        } finally {
          try {
            await stopTurns(dir);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    },
  };
}

/**
 * Kill every process of this user that names a path in one of `dirs` (a turn's wrapper and claude name
 * its turn folder), then wait until they have gone and this process's own background work is done. Turns are detached so they outlive a server restart;
 * a fake claude still waiting for its release would otherwise run forever once its test has deleted the
 * folder (#271). It goes by the command line, not pid.json: a turn the server started just before it
 * was stopped may not have written that yet.
 */
export async function stopTurns(...dirs: string[]) {
  for (let i = 0; i < 100; i++) {
    let left = procsUnder(dirs);
    if (!left.size) {
      // Nor is this process itself still writing in there: a finished turn's session save runs on a worker thread of
      // its own, which opens state.db in the folder, and put the file back while the teardown's delete walked it
      // (ENOTEMPTY, #1619). What is still busy after the wait is left to the delete to report, as before.
      await settledInProcess(10_000);
      // A launch it waited out (#1998) has started a turn by now: that one is stopped too.
      left = procsUnder(dirs);
      if (!left.size) return;
    }
    // Freeze them all first (#2979): a claude killed while its wrapper still ran had its exit noted, and the next server
    // took the turn for killed from outside instead of cut off by the restart.
    for (const pid of left.keys()) if (!isSupervisor(pid)) signalGroup(pid, 'SIGSTOP');
    for (const pid of left.keys()) {
      // A turn supervisor gets TERM, which its unit's Restart=on-failure leaves stopped; KILLed, it came back (#1758). KILL after 2 s.
      const signal = i < 40 && isSupervisor(pid) ? 'SIGTERM' : 'SIGKILL';
      signalGroup(pid, signal); // claude leads a process group of its own, with its tools in it
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Processes under ${dirs.join(', ')} would not exit`);
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function isSupervisor(pid: number): boolean {
  try {
    return !!supervisorHome(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'));
  } catch {
    return false; // gone meanwhile
  }
}

export { freePort, listeningPort, procsUnder };

// Every test request gets a fresh connection. Under load a test's synchronous step can hold its event
// loop past a server's 5 s keep-alive; fetch then sends the next request on the idle socket the server
// closed meanwhile and fails with "other side closed" (#235).
const keepAliveFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const req = new Request(input, init);
  req.headers.set('Connection', 'close');
  return keepAliveFetch(req);
};

export const REPO = join(import.meta.dirname, '..');

/** The lines a fake's log file holds, leaving out a last line it is still writing. */
export function lines(path: string): string[] {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean);
}

/** fakeClaude's `log.record` for the many files that read back each turn's prompt and the token it ran with. */
export const PROMPT_AND_TOKEN = 'JSON.stringify({ prompt: JSON.parse(line), token: process.env.COORDINATOR_TOKEN })';

/**
 * The plain stand-in for `claude -p`, written to `root/<name>` and returned: it reads the prompt line, appends
 * `log.record` (a JS expression over `line`, the raw prompt; `line` by default) and a newline to `log.path`, prints the stream lines in `says`, waits for
 * `release` to exist when one is given, then prints one success result, "done", and exits 0. A fake with more to it (several events, a
 * session, an error) is releaseFake or the file's own.
 */
export function fakeClaude(root: string, { log, says = [], release, name = 'claude-fake' }: { log?: { path: string; record?: string }; says?: string[]; release?: string; name?: string } = {}) {
  const fake = join(root, name);
  const done = `console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }));\n    process.exit(0);`;
  const body = `require('node:readline').createInterface({ input: process.stdin }).once('line', (line) => {
  ${log ? `require('node:fs').appendFileSync(${JSON.stringify(log.path)}, ${log.record ?? 'line'} + '\\n');` : ''}
  for (const said of ${JSON.stringify(says)}) console.log(said);
  const end = () => {
    ${done}
  };
  ${release ? `const poll = setInterval(() => require('node:fs').existsSync(${JSON.stringify(release)}) && end(), 20);` : 'end();'}
});`;
  writeFileSync(fake, `#!${process.execPath}\n${body}\n`);
  chmodSync(fake, 0o755);
  return fake;
}

/**
 * A stand-in for `claude -p` in `root`: it waits for the release file, ends with its words as its result (an error
 * unless they are "ok"; a FAKE_RESULT in its env, a second account's, wins) and appends the prompt it got to `prompts`.
 * setRelease(null) holds turns running.
 */
export function releaseFake(root: string) {
  const fake = join(root, 'claude-fake');
  const release = join(root, 'release');
  const prompts = join(root, 'prompts.log');
  writeFileSync(
    fake,
    `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
const wait = setInterval(() => {
  if (!input.includes('\\n') || !existsSync(${JSON.stringify(release)})) return;
  clearInterval(wait);
  appendFileSync(${JSON.stringify(prompts)}, input);
  const result = process.env.FAKE_RESULT ?? readFileSync(${JSON.stringify(release)}, 'utf8');
  if (result.startsWith('stderr:')) return process.stderr.write(result.slice(7) + '\\n', () => process.exit(1)); // dies before its first line
  console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'm-main' }));
  const reply = existsSync(${JSON.stringify(release + '.reply')}) ? [{ type: 'text', text: readFileSync(${JSON.stringify(release + '.reply')}, 'utf8') }] : [];
  console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: reply, usage: { input_tokens: 5, cache_read_input_tokens: 120000, cache_creation_input_tokens: 2000 } } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: result !== 'ok', result, modelUsage: { 'm-grunt': { contextWindow: 200000 }, 'm-main': { contextWindow: 1000000 } } }));
  process.exit(0);
}, 20);
`,
  );
  chmodSync(fake, 0o755);
  /** Sets the release file whole: a fake polling for it would otherwise read it between create and write, empty. */
  const setRelease = (words: string | null) => {
    if (words === null) return rmSync(release, { force: true });
    writeFileSync(`${release}.tmp`, words);
    renameSync(`${release}.tmp`, release);
  };
  /** The words of the turn's one reply (a status trailer, say), or null for none. */
  const setReply = (words: string | null) => (words === null ? rmSync(`${release}.reply`, { force: true }) : writeFileSync(`${release}.reply`, words));
  return { fake, prompts, setRelease, setReply, turnsRun: () => lines(prompts).length };
}

export const jsonLines = (path: string): any[] => lines(path).map((l) => JSON.parse(l));

/** A turn message's blocks without the [System] note of the minion's own lines that opens it (#878), for tests about the rest. */
export const withoutTurnNote = (content: any[]): any[] => content.filter((c) => !isTurnNote(c?.text ?? ''));
/**
 * The zone a server this test boots reads its day and hour in, in place of Pacific (#1536): one per test process,
 * picked once (Pacific's date, its clock between 12:00 and 19:59, src/host-signals.ts's dayZone) and handed to every
 * server as CITADEL_ZONE. A fixture that reads the day or hour to match the server's uses it (`pacificClock(now,
 * TEST_ZONE)`), so the two never read different days after midnight or different hours across one. CITADEL_ZONE in
 * the runner's env picks it instead, to run every booted server across a day boundary on purpose.
 */
export const TEST_ZONE = knownZone(process.env.CITADEL_ZONE) ? process.env.CITADEL_ZONE : dayZone(Date.now());
/** `ms` as its day ("2026-11-21") in a test server's zone, TEST_ZONE by default: the day that server calls today. */
export const zoneDay = (ms = Date.now(), zone = TEST_ZONE) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(ms);
/** A zone's short name at `ms` ("PST", "GMT-4"): what a server in that zone labels its times with. */
export const zoneLabel = (zone: string, ms = Date.now()) => new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(ms).find((p) => p.type === 'timeZoneName')!.value;
export const PASSWORD = 'test-password-123';
export const SECRET = 'x'.repeat(40);

/** The token minion `id`'s current turn holds on the server whose DATA_DIR is `data`. */
export function agentToken(data: string, id: number): string {
  const row = nonceRow(data, id);
  return new Auth(PASSWORD, SECRET).agentToken(id, row ? (JSON.parse(row.value).current ?? undefined) : undefined);
}

function nonceRow(data: string, id: number) {
  return settingRow(data, `agent-nonce:${id}`);
}

function settingRow(data: string, key: string) {
  const db = new DatabaseSync(join(data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  db.close();
  return row;
}

/** Whether minion `id`'s turn is saved and followed on the server whose DATA_DIR is `data`: its status shows running from the start of the launch, before then (#1808). */
export function turnSaved(data: string, id: number): boolean {
  return !!settingRow(data, `turn:${id}`);
}

/** agentToken once minion `id`'s first turn has minted it: the launch runs after the send returns (#1808), so a read at the send can come first. */
export async function mintedAgentToken(data: string, id: number): Promise<string> {
  await until(`#${id}'s turn token`, () => !!nonceRow(data, id));
  return agentToken(data, id);
}

export { until, holds };

/**
 * Wait until this process's own background work is done (#1437): its DB write workers' queues, session saves and
 * restores, WAL checkpoint rounds, app deploys and their install-check retries. For a test with an in-process Store; a
 * booted server has `srv.settled()`. Throws, naming what was still busy, after `ms`. Only what reports to src/settled.ts
 * counts: other background work (a machine's check, a preview's boot, a turn) needs its own wait, or a track() there.
 */
export async function settled(ms = 30_000): Promise<void> {
  const busy = await settledInProcess(ms);
  if (busy.length) throw new Error(`Still busy after ${ms} ms: ${busy.join(', ')}`);
}

/** A call's answer's body, or a throw naming its status and error: for a test that treats any non-2xx as a failure. */
export function ok(r: { status: number; data: any }): any {
  if (r.status < 200 || r.status >= 300) throw new Error(`${r.status} ${r.data?.error ?? JSON.stringify(r.data)}`);
  return r.data;
}

export type Caller = (path: string, body?: unknown, method?: string) => Promise<{ status: number; data: any }>;

export type Booted = {
  base: string;
  port: number;
  /** The scratch folder: `data` is the server's DATA_DIR, `claude` its CLAUDE_CONFIG_DIR. */
  root: string;
  data: string;
  proc: ChildProcess;
  /** The zone it reads its day and hour in: TEST_ZONE unless the test's `env` handed it another CITADEL_ZONE. */
  zone: string;
  /** The session cookie of a person signed in as `name`. */
  cookie: string;
  /** A JSON call as that person: GET without a body, else `method` (POST by default). */
  call: Caller;
  /** The same call as someone else: a session `cookie` or a Bearer `token` (a minion's, from `agentToken`). */
  as: (who: { cookie?: string; token?: string }) => Caller;
  /**
   * Wait until the server has finished everything it was doing (#1437): its DB write queue, session saves and restores,
   * WAL checkpoint rounds, app deploys and every request not yet answering. Wait on this, not on a first sign of the
   * work (a row, a log line). Throws, naming what was still busy, after `ms`. Only what reports to src/settled.ts counts:
   * a machine's check, a preview's boot or a turn needs its own wait (or a track() call where it starts).
   */
  settled: (ms?: number) => Promise<void>;
  /**
   * Wait for the server to settle, kill it and its turns (all but `keepTurns`, for a restart), then delete the scratch
   * folder. Throws, after cleaning up, naming what the server was still doing if it didn't settle.
   */
  stop: (opts?: { keepTurns?: boolean }) => Promise<void>;
};

/**
 * Start server.ts (or a copy of it, `script`) on a fresh scratch folder (or `root`, which is then the
 * caller's to delete) and sign in as `name`. Turns can't run (CLAUDE_BIN is /bin/false) unless `env`
 * says otherwise; `env` entries override the defaults, and an undefined one removes it.
 */
/** The compile cache every checkout on this machine shares, in memory, and the room it needs there (11 MB for each Node version). */
const RAM_CACHE = `/dev/shm/citadel-compile-cache-${process.getuid?.()}`;
export const CACHE_ROOM = 32 * 1024 * 1024;
/** Entries it holds before it starts over: about 1,100 is the whole app, and files of other branches and temp folders add up. */
const CACHE_MAX = 5000;

/**
 * Where `repo`'s compile cache goes (compileCache below): a link in its node_modules to `ram`, else (no packages, or no
 * `room` in memory) the linked packages or its git dir, on disk, or null when it has none of these.
 */
export function compileCacheFor(repo: string, ram = RAM_CACHE, room = CACHE_ROOM, max = CACHE_MAX): string | null {
  const packages = join(repo, 'node_modules');
  if (existsSync(packages) && freeBytes(dirname(ram)) >= room) {
    const link = join(packages, '.compile-cache-ram');
    try {
      if (existsSync(ram) && readdirSync(ram, { recursive: true }).length > max) rmSync(ram, { recursive: true, force: true }); // timing-ok: a cache, and a server writing there now only loses entries
      mkdirSync(ram, { recursive: true, mode: 0o700 });
      if (!lstatSync(link, { throwIfNoEntry: false })) symlinkSync(ram, link);
    } catch {
      /* another test file made it first, or it can't be written: the check below tells */
    }
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === ram) return link;
  }
  if (lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink()) return join(packages, '.compile-cache');
  try {
    return resolve(repo, execFileSync('git', ['-C', repo, 'rev-parse', '--git-path', 'compile-cache'], { encoding: 'utf8', timeout: 10_000 }).trim());
  } catch {
    return null;
  }
}
let compileCacheDir: string | null | undefined;
/**
 * NODE_COMPILE_CACHE for booted servers, or nothing when compileCacheFor finds no place. In memory, because Node writes it inside
 * process.exit, about 1,000 files after a cold boot: on a busy disk that held a stopped server past the 60 s a test's after
 * hook has (#3090). Portable, so Node keys each entry by the file's path from the cache folder, not its full path: the link
 * sits at the same place in every checkout, so a new worktree boots warm from the others' entries, and so does a copy laid
 * out the same way (mirroredCopy).
 */
export function compileCache(): { NODE_COMPILE_CACHE?: string; NODE_COMPILE_CACHE_PORTABLE?: string } {
  if (compileCacheDir === undefined) compileCacheDir = compileCacheFor(REPO);
  return compileCacheDir ? { NODE_COMPILE_CACHE: compileCacheDir, NODE_COMPILE_CACHE_PORTABLE: '1' } : {};
}

/**
 * Where under `base` a copy of `repo` and a link to its portable compile cache go, so the copy sits where the cache's entries
 * expect it: the same path from the link as `repo` has from `cache`. Makes the link (and the folders above both); the caller
 * copies the files into `copy`. A server booted from a copy at any other path compiles the whole app again, about twice a warm
 * boot's CPU, which 10 copies at once under load stretched past listeningPort's 20 s (#1895).
 */
export function mirroredCopy(base: string, repo: string, cache: string): { copy: string; cache: string } {
  let above = repo;
  while (relative(above, cache).startsWith(`..${sep}`)) above = dirname(above);
  const copy = join(base, relative(above, repo));
  const link = join(base, relative(above, cache));
  mkdirSync(cache, { recursive: true });
  mkdirSync(copy, { recursive: true });
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(cache, link);
  return { copy, cache: link };
}

/** mirroredCopy for this checkout: where its copy goes under `base`, and the `env` its server boots warm with (bootServer). */
export function repoCopy(base: string): { copy: string; env: NodeJS.ProcessEnv } {
  const dir = compileCache().NODE_COMPILE_CACHE;
  if (!dir) return { copy: join(base, 'copy'), env: {} };
  const at = mirroredCopy(base, REPO, dir);
  return { copy: at.copy, env: { NODE_COMPILE_CACHE: at.cache } };
}

/** How long askAgain keeps asking: the page's GET_MS (public/base.js). */
const ASK_AGAIN_MS = 60_000;
/**
 * `ask`'s answer, asked again while it is the front's "try again" 503: a page read no reader thread answered in time
 * (src/front.ts, #2003; the front sends it for GETs only). The page does the same, each second for a minute (public/base.js,
 * send): on a loaded runner a test's read otherwise failed on an answer no person would have seen (#2012). bootServer's
 * client goes through this; a test that calls fetch itself wraps its reads in it (#2901).
 */
export async function askAgain(ask: () => Promise<Response>): Promise<Response> {
  const until = Date.now() + ASK_AGAIN_MS;
  for (;;) {
    const res = await ask();
    if (res.status !== 503 || Date.now() >= until) return res;
    // Or main's own, for a route only a reader answers that a busy reader handed back (src/routes/attention.ts, #2881).
    if (res.headers.get('x-citadel-answered') !== 'front' && !/A reader thread answers this one/.test(await res.clone().text())) return res;
    await res.body?.cancel();
    // timing-ok: the page's own pause between asks (public/base.js), not a wait for a state
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function bootServer(opts: { env?: NodeJS.ProcessEnv; root?: string; name?: string; stdout?: boolean; script?: string; wrap?: string[]; log?: string; portMs?: number; fds?: number[] } = {}): Promise<Booted> {
  const root = opts.root ?? mkdtempSync(join(resolve(tmpdir()), 'boot-'));
  const data = join(root, 'data');
  // `wrap`: a command the server runs under, that execs it (systemd-run --scope for a CPU limit); `log`: a file its stdout and stderr are appended to.
  const [bin, ...pre] = [...(opts.wrap ?? []), process.execPath];
  const err = opts.log ? openSync(opts.log, 'a') : 'inherit';
  const proc = spawn(bin, [...pre, opts.script ?? join(REPO, 'server.ts')], {
    env: {
      ...process.env,
      MACHINES_URL: undefined,
      PORT: '0',
      DATA_DIR: data,
      CLAUDE_BIN: '/bin/false',
      CLAUDE_CONFIG_DIR: join(root, 'claude'),
      COORDINATOR_PASSWORD: PASSWORD,
      SESSION_SECRET: SECRET,
      // No scheme has id 0, so none is indexed: a test server never calls the box's live embedding service.
      CITADEL_MEMORY_SCHEMES: '0',
      // A CI runner that is itself a systemd service sets INVOCATION_ID, which turns the shared tool server on (#1259):
      // test turns keep their own helpers unless a test asks for the pool.
      TURN_POOL: '0',
      // The box's pressure, load, memory and cgroups are fixed (src/host-signals.ts, #1485): a busy box paused a
      // test server's indexers (#1301, #1349). A test of the gate passes its own CITADEL_PSI_CPU file (none comes in from
      // the runner's env); test/host-signals-guards.test.ts checks every test that starts server.ts itself sets this too.
      // It exits, and stops its turns and supervisors, when the test's process does, however that ends (#1546).
      CITADEL_EXIT_WITH_PARENT: String(process.pid),
      CITADEL_HOST_SIGNALS: 'fixed',
      // No disk syncs: on a busy disk a new database's 22 took a boot past listeningPort's 20 s (src/host-signals.ts, #3131).
      CITADEL_TEST_NO_SYNC: '1',
      CITADEL_PSI_CPU: undefined,
      CITADEL_PSI_MEMORY: undefined,
      CITADEL_PSI_IO: undefined,
      // Its day and hour, in the zone this test's fixtures use too (TEST_ZONE above, #1536).
      CITADEL_ZONE: TEST_ZONE,
      // GitHub reads go through the `gh` on PATH, which tests stub, not a helper reaching api.github.com (#1542).
      GH_HELPER: '0',
      // No server tools (src/server-tools.ts): a test scheme with Delve's id would start the real Godot bridge.
      CITADEL_SERVER_TOOLS: '0',
      // GET /api/test/settled, for settled() and stop() below (#1437).
      CITADEL_TEST_SETTLED: '1',
      // Node's compile cache for the server's modules (#1518): a cold boot type-strips and compiles the whole app, about
      // 4 s of CPU, which a loaded box stretched past listeningPort's 20 s (access-matrix's smoke flake). Outside the checkout's own
      // files (checkoutMountsAsync won't mount one with over 50 ignored); Node rechecks each file's content.
      ...compileCache(),
      // A copy at a path of its own (repoCopy's passes its cache in `env`) never finds an entry there, so its own go with it.
      ...(opts.script && !opts.script.startsWith(`${REPO}/`) ? { NODE_COMPILE_CACHE: join(root, 'compile-cache') } : {}),
      ...opts.env,
    },
    // `fds`: the server's fd 3 on, as a held socket (test/handover.test.ts).
    stdio: ['ignore', 'pipe', err, ...(opts.fds ?? [])],
  });
  if (typeof err === 'number') closeSync(err);
  let base = '';
  const busy = async (ms = 30_000): Promise<string[]> => {
    const r = await fetch(`${base}/api/test/settled?ms=${ms}`);
    // The route answers before sign-in, so these mean a server without it (CITADEL_TEST_SETTLED unset, or a copy from before it).
    if (r.status === 401 || r.status === 404) return [];
    if (!r.ok) return [`the settled check answered ${r.status}`];
    return (await r.json()).busy;
  };
  const settled = async (ms = 30_000) => {
    const left = await busy(ms);
    if (left.length) throw new Error(`The server was still busy after ${ms} ms: ${left.join(', ')}`);
  };
  const stop = async ({ keepTurns = false } = {}) => {
    try {
      await stopProcs([proc]);
    } finally {
      if (!keepTurns) await stopTurns(data);
      if (!opts.root) rmSync(root, { recursive: true, force: true });
    }
  };
  if (opts.stdout) proc.stdout!.pipe(process.stdout);
  if (opts.log) proc.stdout!.pipe(createWriteStream(opts.log, { flags: 'a' }));
  // Its limit follows the load, as the boot check's does (#2009): on a box with 4 runnable processes a core a boot gets a quarter
  // of one, and a flat 20 s failed 28 of 30 copies of a test with nothing hung (#2948). listeningPort's own limit is only a backstop.
  const portMs = opts.portMs ?? 20_000;
  const port = await within(listeningPort(proc, 2 * MAX_STRETCH * portMs), portMs, (limit) => `The server did not say which port it listens on within ${limit}`).catch(async (err) => {
    await stop();
    throw err;
  });
  base = `http://127.0.0.1:${port}`;
  stillBusy.set(proc, busy);
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: opts.name ?? 'Cara', password: PASSWORD }),
  });
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) {
    await stop();
    throw new Error(`Signing in answered ${login.status} without a cookie`);
  }
  const as =
    (who: { cookie?: string; token?: string }): Caller =>
    async (path, body, method) => {
      const verb = method ?? (body === undefined ? 'GET' : 'POST');
      const res = await askAgain(() =>
        fetch(base + path, {
          method: verb,
          headers: {
            ...(who.cookie ? { Cookie: who.cookie } : {}),
            ...(who.token ? { Authorization: `Bearer ${who.token}` } : {}),
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      const text = await res.text();
      let data: any = text;
      try {
        data = JSON.parse(text);
      } catch {}
      return { status: res.status, data };
    };
  const call = as({ cookie });
  return { base, port, root, data, proc, zone: opts.env?.CITADEL_ZONE ?? TEST_ZONE, cookie, call, as, settled, stop };
}

/** A stand-in systemctl: logs each call to $FAKE_SYSTEMD/calls and keeps units' states as files there (<unit>.failed: its last run failed). */
export function fakeSystemd(dir: string) {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'systemctl');
  writeFileSync(
    bin,
    `#!/bin/sh
d="${dir}"; echo "$*" >> "$d/calls"; shift; verb=$1; shift
case $verb in
  show) u=$1; a=inactive; s=dead; e=disabled; l=loaded
    [ -f "$d/$u.active" ] && a=active && s=running; [ -f "$d/$u.enabled" ] && e=enabled; r=success; x=0; t=
    [ -f "$d/$u.failed" ] && a=failed && s=failed && r=exit-code && x=1 && t=@1794380400
    printf 'LoadState=%s\\nActiveState=%s\\nSubState=%s\\nUnitFileState=%s\\nResult=%s\\nExecMainStatus=%s\\nExecMainExitTimestamp=%s\\n' $l $a $s $e $r $x "$t";;
  enable|disable|start|restart|stop) now=; for u; do
      [ "$u" = --now ] && now=1 && continue
      case $verb in enable) touch "$d/$u.enabled"; [ -n "$now" ] && touch "$d/$u.active";;
        disable) rm -f "$d/$u.enabled"; [ -n "$now" ] && rm -f "$d/$u.active";;
        start|restart) touch "$d/$u.active";; stop) rm -f "$d/$u.active";; esac; done;;
  daemon-reload|set-property|status|list-units) ;;
  *) echo "unknown $verb" >&2; exit 1;;
esac
exit 0
`,
  );
  chmodSync(bin, 0o755);
  const journal = join(dir, 'journalctl');
  writeFileSync(journal, '#!/bin/sh\necho "journal $*"\n');
  chmodSync(journal, 0o755);
  // systemd-run --user --wait for a build step (#847): the unit shows active to the systemctl above while it runs, which
  // runs the command with only the --setenv environment, its output appended to the StandardOutput file.
  const run = join(dir, 'systemd-run');
  writeFileSync(
    run,
    `#!/bin/bash
d="${dir}"; echo "run $*" >> "$d/calls"; unit= cwd=. out=/dev/null; envs=()
while [ $# -gt 0 ]; do case $1 in
  --) shift; break;;
  --unit=*) unit=\${1#--unit=};; --working-directory=*) cwd=\${1#--working-directory=};;
  --setenv=*) envs+=("\${1#--setenv=}");; --property=StandardOutput=append:*) out=\${1#--property=StandardOutput=append:};;
esac; shift; done
touch "$d/$unit.active"; trap 'rm -f "$d/$unit.active"' EXIT
(cd "$cwd" && env -i "\${envs[@]}" "$@") >>"$out" 2>&1
`,
  );
  chmodSync(run, 0o755);
  return { bin, journal, run, calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []), state: (f: string) => existsSync(join(dir, f)) };
}

/** A Runner's private turn maps, for tests that wait past a launch (#1808): `turns` holds a followed turn, `launching` one still launching. */
interface RunnerInsides {
  turns: Map<number, { dir: string }>;
  launching: StartingTurns;
  resumes: Resumes;
  noTurnDeferred: (id: number, mark: { stopped: boolean; keepalive?: true }) => void;
  launchTurn: (...args: unknown[]) => Promise<undefined>;
}
export const runnerInsides = (runner: object) => runner as unknown as RunnerInsides;
/** Whether minion `id`'s turn is past its launch and followed: a launch writes its files and mints its token before then. */
export const followed = (runner: object, id: number) => runnerInsides(runner).turns.has(id);

/** Another connection holds the database's write lock, as a stuck disk would (#3080): the server's own writes are refused. Call what it returns to let go. */
export function holdWrites(store: Store): () => void {
  const other = new DatabaseSync(store.path);
  other.exec('BEGIN IMMEDIATE');
  return () => {
    if (other.isOpen) other.close(); // rolls back
  };
}
