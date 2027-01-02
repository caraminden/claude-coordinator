// @ts-check
// A cloud helper's command job, run inside the Claude Code cloud session's VM (#2200, src/cloud-helper.ts). The helper sends
// this file in the session's brief (base64), so it works in any scheme's repo; node is there, as Claude Code runs on it.
// Plain JS on node's built-ins: nothing to install on the VM.
//
//   node cloud-run-vm.mjs <job, base64 JSON>
//
// The session's model runs that in the foreground with a 10-minute timeout, again and again until it prints DONE. The first
// call checks out the minion's commit and starts the job detached; every call waits up to WAIT_MS for it. So the model's
// turn stays open while the job runs (a turn that ends takes its commands with it), and the job never depends on the model:
// the job's own process pushes a progress commit every BEAT_MS to the beat branch, and pushes the result itself when it ends.
// Stop: the helper deletes `ref` when it's stopped, and the next beat that finds it gone kills the job and pushes nothing.
//   job: { ref: the branch with the minion's commit, branch: the result branch, beat: the progress branch, cmd: the command
//   (bash), minutes: its time limit, files: paths it makes that come home (each at most 5 MB, at most 19), node: the Node
//   version the step has at home, or null when its repo uses none }.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const DIR = process.env.CITADEL_RUN_DIR || '/tmp/citadel-run';
const BEAT_MS = Number(process.env.CITADEL_RUN_BEAT_MS) || 120_000;
const WAIT_MS = Number(process.env.CITADEL_RUN_WAIT_MS) || 540_000;
const MAX_BYTES = 5 * 1024 * 1024;
const LOG = join(DIR, 'output.log');
const CODE = join(DIR, 'code');
const SKIP = '[skip ci]';

/** @typedef {{ ref: string, branch: string, beat: string, cmd: string, minutes: number, files: string[], node?: string | null }} VmJob */

/** @param {string[]} args @param {Record<string, string>} [env] */
const git = (args, env = {}) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'citadel', GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'citadel@localhost', GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'citadel', GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'citadel@localhost', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();

/** A file's last `bytes`, read without loading the rest (a verbose build's log can outgrow the VM's memory). @param {string} file @param {number} bytes */
function end(file, bytes) {
  const size = statSync(file).size;
  const buf = Buffer.alloc(Math.min(size, bytes));
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buf, 0, buf.length, size - buf.length);
  } finally {
    closeSync(fd);
  }
  return buf;
}

/** The last `n` lines of the output so far. @param {number} n */
export function tail(n) {
  if (!existsSync(LOG)) return '';
  const buf = end(LOG, 64 * 1024);
  return String(buf)
    .split('\n')
    .slice(-n - 1)
    .join('\n')
    .trim();
}

/** A blob of `body` in the repo's objects. @param {string | Buffer} body */
const blob = (body) => execFileSync('git', ['hash-object', '-w', '--stdin'], { input: body, encoding: 'utf8' }).trim();

/** A commit of these files (path → blob) with no parent, never touching the checkout or its index. @param {Record<string, string>} files @param {string} message */
function commitOf(files, message) {
  const index = join(DIR, 'index');
  const env = { GIT_INDEX_FILE: index };
  git(['read-tree', '--empty'], env);
  for (const [path, sha] of Object.entries(files)) git(['update-index', '--add', '--cacheinfo', `100644,${sha},${path}`], env);
  const tree = git(['write-tree'], env);
  return git(['commit-tree', tree, '-m', message]);
}

/** --no-verify: a cloud session turns the repo's push hook on, and Peek's refuses any commit but HEAD (#3257). @param {string} sha @param {string} branch */
const push = (sha, branch) => git(['push', '-q', '--no-verify', '-f', 'origin', `${sha}:refs/heads/${branch}`]);

/**
 * Home's Node for the step when this machine has another major (#3257: a session had 22, Peek's tests need 26): downloaded from
 * nodejs.org into DIR. Its bin folder, or null to use what is here. Throws when it can't be had. @param {VmJob} job
 */
function homeNode(job) {
  if (!job.node || job.node.split('.')[0] === process.version.split('.')[0]) return null;
  const at = join(DIR, 'node');
  mkdirSync(at, { recursive: true });
  const url = `${process.env.CITADEL_RUN_NODE_DIST || 'https://nodejs.org/dist'}/${job.node}/node-${job.node}-linux-${process.arch}.tar.xz`;
  const r = spawnSync('bash', ['-c', 'set -o pipefail; curl -fsS --retry 1 --max-time 30 "$0" | tar -xJ -C "$1" --strip-components=1', url, at], { encoding: 'utf8', timeout: 90_000 });
  const got = r.status === 0 ? spawnSync(join(at, 'bin/node'), ['-v'], { encoding: 'utf8' }).stdout?.trim() : '';
  if (got !== job.node) throw new Error((r.stderr || r.error?.message || 'it does not start here').trim().slice(-200));
  return join(at, 'bin');
}

/**
 * A cloud session's steps run as root, which writes a read-only folder and reads any file, so a test of refused access fails
 * there and passes at home (TripPresenter #176). Said when a step fails; why it stays root: ADR 0042. @param {number} code @param {string} cmd @param {number} [uid]
 */
export function rootNote(code, cmd, uid = process.getuid?.()) {
  if (uid !== 0 || code === 0 || code === 124 || cmd.includes('setpriv')) return '';
  return 'It ran as root, which no file permission stops: a test that expects a read-only folder or file to refuse it fails here. To check those, put `setpriv --bounding-set -dac_override,-dac_read_search --inh-caps -dac_override,-dac_read_search bash -c "…"` around the command (apt-get fails under it).';
}

/** The result the helper reads: a reply with the exit code and the output's end, the whole output, and the files asked for. @param {VmJob} job @param {number} code @param {number} minutes @param {string} [node] which Node it ran on */
export function resultFiles(job, code, minutes, node = '') {
  /** @type {Record<string, string>} */
  const files = {};
  /** @type {string[]} */
  const listed = [];
  /** @type {string[]} */
  const left = [];
  files['.citadel/out/output.log'] = blob(existsSync(LOG) ? end(LOG, MAX_BYTES) : Buffer.alloc(0));
  listed.push('.citadel/out/output.log');
  for (const f of job.files.slice(0, 19)) {
    const out = `.citadel/out/${basename(f)}`;
    if (!existsSync(f) || statSync(f).size > MAX_BYTES || files[out]) {
      left.push(f);
      continue;
    }
    files[out] = blob(readFileSync(f));
    listed.push(out);
  }
  const why = code === 124 ? `stopped at its ${job.minutes}-minute limit` : `exit ${code}`;
  const reply = [`\`${job.cmd}\`: ${why}; the step itself took ${minutes ? `${minutes} min` : 'under a minute'}.`, node, rootNote(code, job.cmd), left.length ? `Not found, or over 5 MB: ${left.map((f) => `\`${f}\``).join(', ')}.` : '', `The output's end:\n\n\`\`\`\n${tail(40)}\n\`\`\``].filter(Boolean).join('\n\n');
  files['.citadel/result.json'] = blob(JSON.stringify({ job: job.branch, code, reply, card: null, files: listed }));
  return files;
}

/** The job's own process: run the command, beat while it runs, push the result. @param {VmJob} job */
async function child(job) {
  /** @type {string | null} */
  let bin = null;
  let node = job.node ? `Node ${process.version}.` : '';
  try {
    bin = homeNode(job);
    if (bin) node = `Node ${job.node}, as at home (the cloud machine came with ${process.version}).`;
  } catch (err) {
    // It runs anyway: many suites that ask for a newer Node pass on an older one (TripPresenter's did).
    node = `⚠ Node ${process.version}, not home's ${job.node}: getting that failed (${err instanceof Error ? err.message : String(err)}), so a failure here may be the version's.`;
  }
  if (node) appendFileSync(LOG, `citadel-cloud: ${node}\n`);
  const gone = () => spawnSync('git', ['ls-remote', '--exit-code', 'origin', `refs/heads/${job.ref}`], { stdio: 'ignore' }).status === 2;
  // A Stop while Node was downloading: the step must not start at all.
  if (gone()) return writeFileSync(CODE, 'stopped');
  const out = openSync(LOG, 'a');
  const began = Date.now();
  const p = spawn('bash', ['-c', job.cmd], { stdio: ['ignore', out, out], detached: true, env: bin ? { ...process.env, PATH: `${bin}:${process.env.PATH}` } : process.env });
  const minutes = () => Math.round((Date.now() - began) / 60_000);
  let timedOut = false;
  /** @type {Promise<number>} */
  const ended = new Promise((r) => p.once('exit', (c, sig) => r(c ?? (sig ? 128 + (constants.signals[sig] ?? 15) : 1))));
  const limit = setTimeout(() => {
    timedOut = true;
    try {
      if (p.pid) process.kill(-p.pid, 'SIGKILL');
    } catch {}
  }, job.minutes * 60_000);
  let stopped = false;
  const stop = () => {
    stopped = true;
    // Idempotent: a beat left by a Stop whose recheck failed on the network still goes (#2230).
    spawnSync('git', ['push', '-q', '--no-verify', 'origin', '--delete', job.beat], { stdio: 'ignore' });
    try {
      if (p.pid) process.kill(-p.pid, 'SIGKILL');
    } catch {}
  };
  const beat = async () => {
    // ls-remote's exit 2: the branch is gone, so the helper was stopped (a network error is 128, and the job goes on).
    if (gone()) return stop();
    try {
      const last = tail(3).split('\n').at(-1)?.slice(0, 300) ?? '';
      push(commitOf({}, `${SKIP} ${minutes()} min into the step${last ? `: ${last}` : ''}`), job.beat);
    } catch (err) {
      writeFileSync(join(DIR, 'beat-error'), String(err));
      return;
    }
    // The helper's Stop deletes the source, then the beat branch: a Stop between the check above and this push would
    // leave the beat branch on origin for good, so look again and delete it ourselves (#2230).
    if (gone()) stop();
  };
  await beat();
  const timer = setInterval(beat, BEAT_MS);
  const c = await ended;
  clearTimeout(limit);
  clearInterval(timer);
  let final = timedOut ? 124 : c;
  if (final === 0 && ranNoTests(LOG)) {
    appendFileSync(LOG, `\n${NO_TESTS}\n`);
    final = 1;
  }
  if (stopped) return writeFileSync(CODE, 'stopped');
  // The result is pushed before `code` is written: DONE means it went (or its push failed, said in `push-error`).
  for (let i = 0; i < 3; i++) {
    try {
      push(commitOf(resultFiles(job, final, minutes(), node), `${SKIP} result`), job.branch);
      writeFileSync(join(DIR, 'pushed'), '');
      break;
    } catch (err) {
      writeFileSync(join(DIR, 'push-error'), String(err));
      await sleep(5000);
    }
  }
  writeFileSync(CODE, String(final));
}

/** Test summaries a test runner prints, each with the count of tests that ran: node's, cargo's and go's, and those of others
 * a command may run beside them (pytest, unittest, jest, vitest), so their tests count. An exit 0 only matters, so passed is enough there. @type {[RegExp, (m: RegExpExecArray) => number][]} */
const SUMMARIES = [
  [/^\s*(?:ℹ|#)\s*(?:pass|fail)\s+(\d+)\s*$/, (m) => Number(m[1])], // node --test, spec or tap: its tests line counts skipped ones too
  [/^test result: \w+\. (\d+) passed; (\d+) failed;/, (m) => Number(m[1]) + Number(m[2])], // cargo test, one per test binary
  [/^ok\s+\S+\s+.*\[no tests to run\]/, () => 0], // go test -run that matched nothing in a package
  [/^\?\s+\S+\s+\[no test files\]/, () => 0], // go test, a package with none
  [/^ok\s+\S+\s+(?:[\d.]+s\b|\(cached\))/, () => 1], // go test, a package that ran some, now or cached
  [/^=+ .*?\b(\d+) passed\b/, (m) => Number(m[1])], // pytest
  [/^Ran (\d+) tests? in /, (m) => Number(m[1])], // python unittest
  [/^\s*Tests:?\s+.*?\b(\d+) passed\b/, (m) => Number(m[1])], // jest, vitest
];

/**
 * Whether a run's output says it ran no tests (#2706; Peek #1252: a glob that matched nothing "passed"): it printed test
 * summaries and every one counts 0. Output with no summary isn't a test run, so it is never judged. Fed in pieces as the
 * output streams, so a long log is read once and never held whole.
 */
export function testCount() {
  let seen = false;
  let ran = false;
  let rest = '';
  /** @param {string} line */
  const read = (line) => {
    for (const [re, count] of SUMMARIES) {
      const m = re.exec(line);
      if (!m) continue;
      seen = true;
      if (count(m) > 0) ran = true;
      return;
    }
  };
  return {
    /** @param {string} text */
    feed(text) {
      const lines = (rest + text).split('\n');
      rest = lines.pop() ?? '';
      // Colour codes out (CARGO_TERM_COLOR, FORCE_COLOR): `test result: \x1b[32mok\x1b[0m.` is still a summary.
      for (const l of lines) read(l.replace(/\r$/, '').replace(/\x1b\[[0-9;]*m/g, ''));
    },
    /** What the output said once it has all come: whether it had test summaries, and whether any counted a test. */
    end() {
      if (rest) read(rest);
      rest = '';
      return { seen, ran };
    },
    none() {
      const e = this.end();
      return e.seen && !e.ran;
    },
  };
}

/** What a run that ran no tests says, at the end of its output and on its chat line. */
export const NO_TESTS = "citadel-cloud: ⚠ ran no tests? exit 0, but every test summary in its output says 0 tests ran, so it counts as a failure (exit 1): check the command's filter, glob or folder";

/** A log file's verdict, read in pieces. @param {string} file */
function ranNoTests(file) {
  if (!existsSync(file)) return false;
  const c = testCount();
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    const dec = new TextDecoder();
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) c.feed(dec.decode(buf.subarray(0, n), { stream: true }));
  } finally {
    closeSync(fd);
  }
  return c.none();
}

/** Each call of the model's: start the job once, then wait for it up to WAIT_MS. @param {VmJob} job */
async function waiter(job) {
  mkdirSync(DIR, { recursive: true });
  if (!existsSync(join(DIR, 'started'))) {
    // Whole history, and a local main at origin's (#2706; Peek #1255, #1288): a --depth=1 fetch cut the commit off from
    // main, so `git merge-base HEAD main` failed. A shallow clone is deepened first, else a fetch keeps its cut. Main may be
    // missing on the remote (another default branch): the job runs anyway.
    if (git(['rev-parse', '--is-shallow-repository']) === 'true') spawnSync('git', ['fetch', '-q', '--unshallow', 'origin'], { stdio: 'ignore' });
    git(['fetch', '-q', 'origin', job.ref]);
    git(['checkout', '-q', '--detach', 'FETCH_HEAD']);
    spawnSync('git', ['fetch', '-q', 'origin', '+refs/heads/main:refs/heads/main'], { stdio: 'ignore' });
    writeFileSync(join(DIR, 'started'), String(Date.now()));
    spawn(process.execPath, [process.argv[1], '--child', process.argv[2]], { detached: true, stdio: 'ignore' }).unref();
  }
  const until = Date.now() + WAIT_MS;
  while (!existsSync(CODE) && Date.now() < until) await sleep(5000);
  const mins = Math.round((Date.now() - Number(readFileSync(join(DIR, 'started'), 'utf8'))) / 60_000);
  if (!existsSync(CODE)) return console.log(`STILL RUNNING after ${mins} min. Run the same command again, in the foreground.\n${tail(3)}`);
  if (readFileSync(CODE, 'utf8') === 'stopped') return console.log('STOPPED: Citadel stopped this job. Stop now.');
  const err = existsSync(join(DIR, 'push-error')) && !existsSync(join(DIR, 'pushed')) ? readFileSync(join(DIR, 'push-error'), 'utf8') : '';
  console.log(`DONE: exit ${readFileSync(CODE, 'utf8')} after ${mins} min. Its result is pushed to ${job.branch}${err ? ` (the last push failed: ${err.slice(0, 300)})` : ''}. Stop now.`);
}

if (import.meta.url === pathToFileURL(String(process.argv[1])).href) {
  const child_ = process.argv[2] === '--child';
  /** @type {VmJob} */
  const job = JSON.parse(Buffer.from(String(process.argv[child_ ? 3 : 2]), 'base64').toString('utf8'));
  (child_ ? child(job) : waiter(job)).catch((err) => {
    console.log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
