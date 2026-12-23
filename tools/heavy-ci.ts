// Heavy jobs on the scheme's own CI (#1160, Josh 2026-11-20: "make it part of CI, the goal is to NOT hammer perigee"):
//   node heavy-ci.ts --repo                 prints owner/repo when this repo can take heavy jobs on CI
//   node heavy-ci.ts <command> [args...]    runs the command there and exits with its status
// tools/citadel-heavy calls it; it is not for people. A repo takes heavy jobs when it has
// .github/workflows/citadel-heavy.yml (the kit's scheme-setup/templates/citadel-heavy.yml) on GitHub's default branch and an
// origin on github.com. The job runs the minion's working copy as it is, uncommitted files included: a snapshot
// commit (the branch and index are left alone) pushed to refs/citadel-heavy/<id>, which no push trigger sees, and
// deleted again at the end. It runs in the same folder of the repo, but the caller's environment doesn't go along;
// untracked key and .env files are left out of the snapshot. The workflow prints the command's output between two markers; GitHub only hands a
// job's log over once the job ends, so the output comes then, all at once.
// When nothing ran on CI (no workflow, no gh login, a push or dispatch refused, or no runner took the job within
// CITADEL_HEAVY_CI_QUEUE s, default 600, while nothing else on the repo's CI ran either: the desktop is off) it says why, writes the reason to the file
// CITADEL_HEAVY_FALLBACK_FILE names and exits FALLBACK, and citadel-heavy runs it in perigee's small slot instead.
// Once a run has started it never falls back: a stop or a lost run is reported, not run twice.
//   node heavy-ci.ts --long <command> [args...]   queues a long job and exits at once (#1363, below)
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { GhJob, GhJobsBody, GhRun, GhRunsBody } from '../src/gh-bodies.ts';

export const FALLBACK = 120;
export const BEGIN = '=== citadel-heavy: the command starts ===';
export const END = '=== citadel-heavy: the command exited ';
/** The end marker whole, at its line's end. */
const ENDED = new RegExp(`${END}\\D*(\\d+) ===$`);
const WORKFLOW = 'citadel-heavy.yml';
/** Turns run this file alone (src/turn-launch.ts): it imports only types. */
const say = (text: string) => process.stderr.write(`citadel-heavy: ${text}\n`);

/** owner/repo from a github.com remote URL (https or ssh), else null. */
export function slugOf(url: string): string | null {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1] : null;
}

/** POSIX shell quoting of an argv, for the workflow's `bash -c`. */
export function commandLine(argv: string[]): string {
  return argv.map((a) => (/^[\w./:=+,@%-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** The command's output and status from a job log: the lines between the markers, timestamps cut. No end marker, or a 0 from a run that didn't succeed: code null. */
export function commandOutput(log: string, conclusion: string | null): { lines: string[]; code: number | null } {
  const lines = log
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ''));
  const from = lines.findIndex((l) => l === BEGIN);
  if (from < 0) return { lines: [], code: null };
  // The marker can share its line with output that had no newline at its end (CB3, #1519): the workflow prints a newline
  // before it now, and that added line goes again here; a workflow copied before that still ends mid-line.
  // The last whole one that agrees with the run's conclusion: the command's own output, or the clean-up after it, may quote the marker (#1954, 2CA12).
  const to = lines.findLastIndex((l, i) => i > from && ENDED.test(l) && (Number(ENDED.exec(l)?.[1]) === 0) === (conclusion === 'success'));
  if (to < 0) return { lines: lines.slice(from + 1), code: null };
  const at = lines[to].lastIndexOf(END);
  const code = Number(ENDED.exec(lines[to])?.[1]);
  const out = lines.slice(from + 1, to);
  if (at > 0) out.push(lines[to].slice(0, at));
  else if (out.length && out[out.length - 1] === '') out.pop();
  return { lines: out, code };
}

/** One run as GitHub answers it by id: these two are always there. */
type RunBody = GhRun & { html_url: string; conclusion: string | null };

/** A caught git or gh failure. Not src/thrown.ts: this file also runs copied on its own, so it imports only types. */
const failure = (e: unknown) => e as { stderr?: string | Buffer; message: string };

class Fallback extends Error {}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim();
const pollSeconds = () => Number(process.env.CITADEL_HEAVY_CI_POLL) || 10;
const sleepSync = (s: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);
/** A gh call, tried up to `tries` times a poll apart: one blip in GitHub's answers isn't an answer (CB1, #1519). A POST
 *  that starts something (the dispatch) passes 1, since a try that timed out may have started it. */
function retried<T>(what: string, tries: number, call: () => T): T {
  for (let n = 1; ; n++) {
    try {
      return call();
    } catch (e) {
      if (n >= tries)
        throw new Error(
          `${what}: ${String(failure(e).stderr || failure(e).message)
            .trim()
            .split('\n')
            .pop()}`,
        );
      sleepSync(pollSeconds());
    }
  }
}
function gh<T = unknown>(args: string[], what: string, tries = 3): T {
  return retried(what, tries, () => {
    const out = execFileSync('gh', ['api', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    return out.trim() ? JSON.parse(out) : null;
  });
}
function ghText(path: string, what: string): string {
  // gh refuses to print a body with terminal escapes in it unless told to, and job logs carry colour codes.
  return retried(what, 3, () => execFileSync('gh', ['api', '--allow-escape-sequences', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 256 << 20 }));
}

export type CiOs = 'windows' | 'linux';
/** The pool's labels for a scheme's runners (src/pool-place.ts osOfLabel): `<slug>-ci` Windows, `<slug>-ci-linux` Linux, either with a role suffix. */
const POOL_WINDOWS = /^[a-z0-9][a-z0-9-]*-ci(?:-(?:land|side|long|check))?$/;
const POOL_LINUX = /^[a-z0-9][a-z0-9-]*-ci-linux(?:-(?:land|side|long|check))?$/;

/**
 * Which OS a citadel-heavy workflow's runners run (#2643): windows when every runner its `runs-on` lines name is a
 * Windows one (GitHub's windows-*, the pool's `<slug>-ci`), linux when every one is Linux (ubuntu-*, `<slug>-ci-linux`),
 * null when they name both or neither (the kit template's placeholder). Stricter than src/cloud-helper.ts's windowsCi,
 * which asks whether a workflow may run on Windows at all: this one asks whether it can run anything else.
 */
export function workflowOs(yml: string): CiOs | null {
  let windows = false;
  let linux = false;
  // The line and a block list under it (`runs-on:` then `- label` lines indented deeper).
  for (const m of yml.matchAll(/^([ \t]*)runs-on:(.*(?:\n\1[ \t]+-[ \t].*)*)/gm)) {
    // A YAML comment (` #` to the line's end) names no runner.
    for (const word of m[2]
      .replace(/(^|\s)#.*$/gm, '')
      .toLowerCase()
      .split(/[\s"'`,()[\]{}$|&=!]+/)) {
      // As src/pool-place.ts reads a job's labels: a `<slug>-desktop` or `-perf` job runs in a Windows session, and a
      // self-hosted runner's own `windows` or `linux` label names its OS.
      if (word === 'windows' || /^windows-/.test(word) || POOL_WINDOWS.test(word) || /-(?:desktop|perf)$/.test(word)) windows = true;
      else if (word === 'linux' || /^ubuntu-/.test(word) || POOL_LINUX.test(word)) linux = true;
    }
  }
  return windows === linux ? null : windows ? 'windows' : 'linux';
}

/**
 * Whether this job may go to a Windows-only workflow: the turn asked for Windows (citadel-heavy --windows, citadel-cloud
 * run --windows), runs on Windows itself, or it is a ship's own light check (CITADEL_HEAVY_SHIP), which is built for its
 * scheme's CI whatever it runs. A minion's lent machines don't count: Peek's minions get the Windows test box for
 * screenshots and still run Linux suites.
 */
const wantsWindows = () => process.env.CITADEL_HEAVY_WINDOWS === '1' || process.env.CITADEL_HEAVY_SHIP === '1' || process.platform === 'win32';

/** The workflow GitHub dispatches: the default branch's copy (origin's, else the local main), else the working copy's. */
function dispatchedWorkflow(file: string): string {
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    try {
      return git('show', `${ref}:.github/workflows/${WORKFLOW}`);
    } catch {
      /* not on that ref */
    }
  }
  return readFileSync(file, 'utf8');
}

/** The repo's slug and its workflow's runner OS when it can take this heavy job on CI; a Fallback says why not. */
function checkout(): { slug: string; os: CiOs | null } {
  let root: string;
  try {
    root = git('rev-parse', '--show-toplevel');
  } catch {
    throw new Fallback('this is not a git checkout');
  }
  const file = join(root, '.github', 'workflows', WORKFLOW);
  if (!existsSync(file)) throw new Fallback(`this repo has no .github/workflows/${WORKFLOW} (the kit's scheme-setup template citadel-heavy.yml shows how to add one)`);
  let url = '';
  try {
    url = git('config', '--get', 'remote.origin.url');
  } catch {
    /* none */
  }
  const slug = slugOf(url);
  if (!slug) throw new Fallback(`its origin (${url || 'none'}) is not on github.com`);
  // A Linux turn's job on a Windows-only workflow (Peek #1207, 2026-12-02: a plain `npm test` failed 20 path-shaped tests
  // on a Windows pool runner): it stays off CI, so a Linux machine or perigee runs it, unless the turn asked for Windows.
  let os: CiOs | null = null;
  try {
    os = workflowOs(dispatchedWorkflow(file));
  } catch {
    /* unreadable: as before, it goes */
  }
  if (os === 'windows' && !wantsWindows()) throw new Fallback(`${slug}'s ${WORKFLOW.replace('.yml', '')} workflow runs only on Windows and this turn is on ${process.platform}, so it stays off it (citadel-heavy --windows sends it there)`);
  return { slug, os };
}
const repo = () => checkout().slug;

/** "machine 7, Windows slot 1" for a runner-pool runner's name (`pool-m7-w1-j…`, src/runner-slots.ts slotPrefix), else nothing. */
export function poolSpot(runner: string): string {
  const m = /^pool-m(\d+)-([wl])(\d+)-/.exec(runner);
  return m ? `: machine ${m[1]}, ${m[2] === 'w' ? 'Windows' : 'Linux'} slot ${m[3]}` : '';
}

// Files a snapshot leaves out: an untracked secret pushed to GitHub would outlive the scratch ref.
export const SECRETS = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.jks', '**/*.keystore', '**/id_rsa*', '**/id_ed25519*'];

/** A commit of the working copy as it is (tracked and untracked files, .gitignore kept), on top of HEAD. */
function snapshot(): string {
  const tmp = mkdtempSync(join(tmpdir(), 'heavy-ci-'));
  try {
    const index = join(tmp, 'index');
    // A copy of the real index, so git add only hashes what changed.
    try {
      copyFileSync(git('rev-parse', '--path-format=absolute', '--git-path', 'index'), index);
    } catch {
      /* none yet */
    }
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const run = (...args: string[]) => execFileSync('git', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000 }).trim();
    run('add', '-A', '--', ':/', ...SECRETS.map((g) => `:(top,exclude,glob)${g}`));
    const tree = run('write-tree');
    return run('commit-tree', tree, '-p', 'HEAD', '-m', 'citadel-heavy snapshot');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** How many ship runs (land/* branches, tools/land.sh) are queued or running on the repo's CI now; 0 when GitHub doesn't say. */
function shipRuns(slug: string): number {
  // Only runs from the last 15 minutes count: GitHub keeps some abandoned ones queued.
  const since = Date.now() - 15 * 60_000;
  let n = 0;
  for (const status of ['queued', 'in_progress']) {
    try {
      const runs = gh<GhRunsBody>([`repos/${slug}/actions/runs?status=${status}&per_page=50`], 'reading the ship runs').workflow_runs ?? [];
      n += runs.filter((r) => String(r.head_branch || '').startsWith('land/') && Date.parse(r.created_at) >= since).length;
    } catch {
      /* unread: the job goes ahead rather than wait on a blip */
    }
  }
  return n;
}

/** Ships first (#1347, Cara 2026-11-20: "maybe heavy jobs should wait if they are slowing down the ship train?"): while a
 *  ship's run is queued or running, a new heavy job waits here, up to CITADEL_HEAVY_SHIP_WAIT s (default 1800), before it
 *  is dispatched. It waits rather than run on perigee, where a ship that fell back runs its suite too; a job already on
 *  CI goes on. After the limit it goes to CI's queue anyway, so a stuck run never holds it for good. CITADEL_HEAVY_SHIP=1
 *  skips it, for a ship's own light check (tools/light-check.sh, #1620), which is there to spare the ships' runs. */
async function waitForShips(slug: string, poll: number) {
  const limit = Number(process.env.CITADEL_HEAVY_SHIP_WAIT) || 1800;
  const from = Date.now();
  let told = 0;
  for (let n = shipRuns(slug); n > 0; n = shipRuns(slug)) {
    if (Date.now() - from >= limit * 1000) {
      say(`a ship's CI run is still going after ${Math.round(limit / 60)} min; starting anyway`);
      return;
    }
    if (Date.now() - told >= 300_000) {
      say(`waiting for ${n} ship run(s) on CI to finish first (${Math.round((Date.now() - from) / 60000)} min)`);
      told = Date.now();
    }
    await sleep(poll * 1000);
  }
}

/** Write a job for the server's queue (src/long-jobs.ts). */
function writeJob(job: Record<string, unknown> & { id: string }) {
  const dir = longDir();
  // Open to every account: turns in people's containers write here, and the server rewrites the files as jobs move.
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    try {
      chmodSync(dir, 0o777);
    } catch {
      /* not ours */
    }
  }
  writeFileSync(join(dir, `.${job.id}.tmp`), JSON.stringify(job) + '\n', { mode: 0o666 });
  renameSync(join(dir, `.${job.id}.tmp`), join(dir, `${job.id}.json`));
}

/**
 * A command line with a local `main` at origin's made first (#2706; Peek #1255, #1288): actions/checkout of the snapshot
 * leaves origin/main but no local main, and a runner that keeps its folder between jobs keeps old ones, so a script's
 * `git merge-base HEAD main` failed there; the kit's template checks out one commit deep, so a shallow checkout is deepened
 * as main is fetched fresh (that deepens the snapshot too, though it sits outside refs/heads). It sits in the command, not the workflow, so every scheme's copy of the kit's
 * workflow gets it. Quiet and never fatal: the command's own output and status are all that shows.
 */
export const onRunner = (line: string) => `{ u=; [ "$(git rev-parse --is-shallow-repository)" != true ] || u=--unshallow; git fetch -q $u origin +refs/heads/main:refs/remotes/origin/main; git update-ref refs/heads/main refs/remotes/origin/main; } >/dev/null 2>&1; ${line}`;

/** The command line the workflow runs: in the same folder of the repo as here. */
function remoteCommand(argv: string[]): string {
  const prefix = git('rev-parse', '--show-prefix');
  return onRunner(prefix ? `cd ${commandLine([prefix])} && ${commandLine(argv)}` : commandLine(argv));
}
const newId = () => `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;

/** Where long jobs wait, beside citadel-heavy's slots: <CITADEL_HEAVY_DIR>/long/<id>.json (and <id>.log once it ends). */
export const longDir = (env: NodeJS.ProcessEnv = process.env) => join(env.CITADEL_HEAVY_DIR || join(homedir(), '.local/share/claude-coordinator/projects/.heavy'), 'long');

/**
 * A long job (#1363; Cara, 2026-11-20: "maybe we need a lane for LONG jobs like this to run while I am sleeping?"):
 * snapshot and push the working copy now, write the job's file and exit; the server (src/long-jobs.ts) starts it on CI
 * at night, from 2am until the job hours of the PC with the repo's runners end, and wakes this minion
 * with its status and output when it ends. Prints the job's id.
 */
function queueLong(argv: string[]): number {
  const ticket = Number(process.env.COORDINATOR_TICKET);
  if (!Number.isInteger(ticket) || ticket <= 0) {
    say("--long is for a minion's turn (it needs COORDINATOR_TICKET): the minion that queues it is woken when it ends");
    return 2;
  }
  const command = remoteCommand(argv);
  // The server drops a job file it can't trust (src/long-jobs.ts cleanJob), so a job it would drop is refused here instead.
  if (command.length > 20_000) {
    say(`the command is ${command.length} characters; a long job takes at most 20000: put it in a script`);
    return 2;
  }
  let slug: string;
  try {
    slug = repo();
  } catch (e) {
    say(`a long job runs only on the scheme's CI, and ${(e as Error).message}; run it without --long`);
    return 2;
  }
  const id = newId();
  let sha: string;
  try {
    sha = snapshot();
    git('push', '-q', '--no-verify', 'origin', `${sha}:refs/citadel-heavy/${id}`);
  } catch (e) {
    say(
      `pushing the snapshot to GitHub failed (${String(failure(e).stderr || failure(e).message)
        .trim()
        .split('\n')
        .pop()}), so nothing is queued`,
    );
    return 1;
  }
  const what = (process.env.CITADEL_HEAVY_WHAT || argv.join(' ')).slice(0, 100);
  const job = { id, ticket, slug, sha, command, what, who: (process.env.CITADEL_HEAVY_WHO || 'someone').slice(0, 200), queued_at: Date.now(), state: 'queued' };
  const dir = longDir();
  writeJob(job);
  process.stdout.write(`${id}\n`);
  say(`queued long job ${id} (${what}) for ${slug}'s CI. It starts at night (from 2am, in the CI PC's job hours), so end your turn now: you are woken with its exit status and output (${join(dir, `${id}.log`)}) when it ends`);
  return 0;
}

/** Whether Citadel holds this run's heavy job for room on a PC (src/heavy-place.ts); no answer in five asks, `wait` ms apart, counts as no (a restart takes about 5 s, #2816). */
export async function heldByCitadel(slug: string, run: number | string, wait = Math.min(4, pollSeconds()) * 1000): Promise<boolean> {
  const store = (process.env.CITADEL_STORE_URL || 'http://perigee.tail59477f.ts.net:8574').replace(/\/$/, '');
  for (let left = 4; ; left--) {
    try {
      const res = await fetch(`${store}/api/heavy/held?repo=${encodeURIComponent(slug)}&run=${encodeURIComponent(String(run))}`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return ((await res.json()) as { held?: unknown }).held === true;
    } catch {
      /* asked again below */
    }
    if (!left) return false;
    await sleep(wait);
  }
}

/** How long a run whose machine was lost is waited for: Citadel looks every 5 minutes. */
const MOVE_MS = (Number(process.env.CITADEL_HEAVY_CI_MOVE) || 900) * 1000;
/** Whether a failed run's job was lost with its machine, in GitHub's words; false when it won't say. */
function lostWithMachine(slug: string, run: number): boolean {
  try {
    const job = gh<GhJobsBody>([`repos/${slug}/actions/runs/${run}/jobs`], 'reading the job').jobs?.[0];
    return !!job && gh<{ message?: string }[]>([`repos/${slug}/check-runs/${job.id}/annotations`], 'reading why it ended').some((n) => /self-hosted runner lost communication/i.test(n.message ?? ''));
  } catch {
    return false;
  }
}

async function main(argv: string[]): Promise<number> {
  const poll = pollSeconds();
  const findLimit = Number(process.env.CITADEL_HEAVY_CI_FIND) || 60;
  const queueLimit = Number(process.env.CITADEL_HEAVY_CI_QUEUE) || 600;
  const parent = process.ppid; // before the snapshot's push: a caller killed during it still counts as gone
  const { slug, os } = checkout();
  const command = remoteCommand(argv);
  const ship = process.env.CITADEL_HEAVY_SHIP === '1'; // a ship's own light check (#1620): stopped only, never handed over
  // GitHub's own runners (#2200, citadel-cloud's pick on a public repo): the PCs' ships and holds don't touch them.
  const github = process.env.CITADEL_HEAVY_GITHUB === '1';
  const id = `${ship ? 'ship' : ''}${newId()}`;
  const ref = `refs/citadel-heavy/${id}`;
  let sha: string;
  try {
    sha = snapshot();
    // --no-verify: a repo's own pre-push hook (Peek's runs its whole check) is for its branches, not this scratch ref (#1254).
    git('push', '-q', '--no-verify', 'origin', `${sha}:${ref}`);
  } catch (e) {
    throw new Fallback(
      `pushing the snapshot to GitHub failed (${String(failure(e).stderr || failure(e).message)
        .trim()
        .split('\n')
        .pop()})`,
    );
  }
  const unref = () => {
    try {
      git('push', '-q', '--no-verify', 'origin', `:${ref}`);
    } catch {
      /* a stray ref costs nothing */
    }
  };
  let runId: number | null = null;
  let dispatched = false;
  let started = false;
  let completed = false;
  let cancelled = false;
  /** The dispatch answers with no run id: the run is found by its name, which carries the id. */
  const findRun = (tries = 3): number | null => {
    const runs = gh<GhRunsBody>([`repos/${slug}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=30`], 'finding the run', tries).workflow_runs ?? [];
    return runs.find((r) => r.display_title === `heavy ${id}`)?.id ?? null;
  };
  /** False when a run exists, or may, and GitHub refused to cancel it: it may still run, so nothing runs here too. A run
   *  dispatched but not found yet is looked for a while first, so a stop or a fallback can't leave it to start later (CB4). */
  const cancel = () => {
    for (let n = 0; dispatched && !runId && n < 15; n++) {
      try {
        runId = findRun(1);
      } catch {
        /* looked again below: one try each, so a stop waits about 30 s, not minutes */
      }
      if (!runId) sleepSync(Math.min(2, poll));
    }
    if (dispatched && !runId) return false;
    if (!runId || cancelled) return true;
    try {
      gh(['-X', 'POST', `repos/${slug}/actions/runs/${runId}/cancel`], 'cancel');
      return (cancelled = true);
    } catch {
      try {
        return gh<RunBody>([`repos/${slug}/actions/runs/${runId}`], 'reading the run').status === 'completed';
      } catch {
        return false;
      }
    }
  };
  const stop = (signal: number) => {
    say(`stopped; cancelling the CI run`);
    if (!cancel()) say(`GitHub wouldn't cancel the CI run, or it couldn't be found yet: look for "heavy ${id}" in ${slug}'s Actions and cancel it there`);
    unref();
    process.exit(128 + signal);
  };
  process.on('SIGINT', () => stop(2));
  process.on('SIGTERM', () => stop(15));
  // A caller killed past its traps (Peek #1261) leaves this an orphan: the run it waits on is no one's, so it is cancelled.
  setInterval(() => {
    if (process.ppid === parent) return;
    say('its caller is gone');
    stop(15);
  }, 1000).unref();
  try {
    if (!ship && !github) {
      await waitForShips(slug, poll); // the repo's own ships
    }
    try {
      const branch = gh<{ default_branch: string }>([`repos/${slug}`], 'reading the repo').default_branch;
      // From here a run may exist even if the call failed (it timed out after GitHub took it), so it is looked for.
      dispatched = true;
      gh(['-X', 'POST', `repos/${slug}/actions/workflows/${WORKFLOW}/dispatches`, '-f', `ref=${branch}`, '-f', `inputs[sha]=${sha}`, '-f', `inputs[command]=${command}`, '-f', `inputs[id]=${id}`, ...(github ? ['-f', 'inputs[runner]=github'] : [])], 'starting the workflow', 1);
    } catch (e) {
      // GitHub answering 4xx refused it outright: no run to look for.
      if (/HTTP 4\d\d/.test(failure(e).message)) dispatched = false;
      throw new Fallback(`${failure(e).message} (is ${WORKFLOW} on the default branch yet?)`);
    }
    for (const from = Date.now(); !runId; ) {
      try {
        runId = findRun();
      } catch {
        /* a blip: looked again until the limit */
      }
      if (!runId && Date.now() - from >= findLimit * 1000) throw new Fallback(`GitHub took the workflow but showed no run for it in ${findLimit} s`);
      if (!runId) await sleep(Math.min(2, poll) * 1000);
    }
    let queued = Date.now();
    const asked = queued;
    // A blip in GitHub's answers is waited out: three misses in a row end it (gh tries three times).
    const read = async () => gh<RunBody>([`repos/${slug}/actions/runs/${runId}`], 'reading the run');
    let run = await read();
    say(`placed on ${slug}'s CI${os ? ` (a ${os === 'windows' ? 'Windows' : 'Linux'} runner)` : ''}, not here: ${run.html_url}`);
    let told = 0;
    let lostAt = 0;
    for (;;) {
      if (run.status === 'completed' && !ship && run.conclusion === 'failure' && (!lostAt || Date.now() - lostAt < MOVE_MS) && lostWithMachine(slug, runId)) {
        // Citadel runs it again where there is room (#2909, src/ci-lost.ts): the same run, its next attempt. The snapshot stays for it.
        if (!lostAt) say('its machine dropped off the network; waiting for Citadel to run it again on one with room');
        lostAt ||= Date.now();
        started = false;
        told = queued = Date.now();
        await sleep(poll * 1000);
        run = await read();
        continue;
      }
      if (run.status !== 'completed') lostAt = 0;
      if (run.status === 'completed') {
        completed = true;
        break;
      }
      if (!started && run.status !== 'completed' && run.status !== 'queued' && run.status !== 'waiting' && run.status !== 'pending' && run.status !== 'requested') {
        started = true;
        // Only for the runner's name: an unread answer here must not cancel a run a runner just took.
        let job: GhJob | undefined;
        try {
          job = gh<GhJobsBody>([`repos/${slug}/actions/runs/${runId}/jobs`], 'reading the job').jobs?.[0];
        } catch {
          /* named nowhere, that's all */
        }
        say(`a runner took it${job?.runner_name ? ` (${job.runner_name}${poolSpot(job.runner_name)})` : ''}; its output comes when it ends`);
      }
      if (!started && run.status !== 'completed' && Date.now() - queued >= queueLimit * 1000) {
        // Busy runners mean wait (Josh: "things slow down, but perigee is fine"); only a CI running nothing at all,
        // the desktop off, sends the job back here. Reading the runners themselves needs admin, so other runs tell.
        // A ship's light check (#2242) waits no longer than its limit, whatever else runs (since #2209 mostly ships on
        // GitHub's runners, which say nothing of the desktop): its ship joins the line without it.
        if (ship) {
          if (!cancel()) {
            say(`no runner took the job and GitHub wouldn't cancel the run (${run.html_url}); nothing runs here`);
            return 1;
          }
          throw new Fallback(`no runner took it within ${queueLimit} s (busy with a longer job, or off), so the CI run is cancelled`);
        }
        if (gh<{ total_count: number }>([`repos/${slug}/actions/runs?status=in_progress&per_page=1`], 'reading the runs').total_count > 0) {
          queued = Date.now();
        } else if (await heldByCitadel(slug, runId)) {
          // Citadel holds it for room on a PC that's up (#2120): it starts there within 30 min, late if it must.
          queued = Date.now();
          say('Citadel is holding it until a PC has room for it');
        } else {
          if (!cancel()) {
            say(`no runner took the job and GitHub wouldn't cancel the run (${run.html_url}); nothing runs here`);
            return 1;
          }
          throw new Fallback(`no runner took the job in ${Math.round(queueLimit / 60)} min and nothing else ran on CI (the desktop may be off), so the CI run is cancelled`);
        }
      }
      if (Date.now() - told >= 300_000) {
        if (told) say(`still ${started ? 'running' : 'waiting for a runner'} (${Math.round((Date.now() - asked) / 60000)} min)`);
        told = Date.now();
      }
      await sleep(poll * 1000);
      run = await read();
    }
    const job = gh<GhJobsBody>([`repos/${slug}/actions/runs/${runId}/jobs`], 'reading the job').jobs?.[0];
    if (!started && !job?.runner_name) {
      // Cancelled before any runner had it (by a person on GitHub): nothing ran, so it runs here.
      throw new Fallback(`the CI run ended ${run.conclusion} before a runner took it`);
    }
    // A short job can start and end between two looks: it still says where it ran.
    if (!started && job?.runner_name) say(`a runner took it (${job.runner_name}${poolSpot(job.runner_name)}) and it has ended`);
    started = true;
    const took = Math.round((Date.parse(job?.completed_at ?? '') - Date.parse(job?.started_at ?? '')) / 1000);
    // For the history line (#2109): a minute or more from the run's dispatch to a runner starting it is a wait for one.
    const waited = Date.parse(job?.started_at ?? '') - Date.parse(run.created_at ?? '');
    if (waited >= 60_000 && process.env.CITADEL_HEAVY_WAITED_FILE) writeFileSync(process.env.CITADEL_HEAVY_WAITED_FILE, 'runner');
    // The light check's retro line says how long its ship waited for a runner (#2242).
    if (waited >= 0 && process.env.CITADEL_HEAVY_QUEUED_FILE) writeFileSync(process.env.CITADEL_HEAVY_QUEUED_FILE, `${Math.round(waited / 1000)}\n`);
    if (took >= 0 && process.env.CITADEL_HEAVY_RAN_FILE) writeFileSync(process.env.CITADEL_HEAVY_RAN_FILE, `${took}\n`);
    const out = job ? commandOutput(ghText(`repos/${slug}/actions/jobs/${job.id}/logs`, 'reading the log'), run.conclusion) : { lines: [], code: null };
    if (out.lines.length) process.stdout.write(out.lines.join('\n') + '\n');
    if (out.code === null) {
      say(`the CI run ended ${run.conclusion} before the command finished (${run.html_url}); nothing more runs here`);
      return 1;
    }
    if (out.code !== 0) {
      // Peek #1203: a script that died at once on a Windows runner exited 1 with no word of why.
      const where = `${job?.runner_name ?? 'its runner'}${os === 'windows' ? ' (Windows, under Git Bash)' : ''}`;
      if (out.lines.some((l) => l.trim())) say(`the command exited ${out.code} on ${where}: ${run.html_url}`);
      else say(`the command exited ${out.code} on ${where} and printed nothing: ${run.html_url} has the runner's setup. It ran in a checkout of your working copy's snapshot, with none of the caller's environment`);
    }
    return out.code;
  } catch (e) {
    // Once the run completed it never runs here: a read that failed after that can't tell whether the command ran on
    // CI (a run can go from queued to completed between two looks, leaving `started` false: CB1, #1519).
    if (e instanceof Fallback || (!started && !completed)) {
      // A run still queued must not start after this runs here.
      if (!cancel()) {
        say(`${(e as Error).message}, and GitHub wouldn't cancel the CI run, or it couldn't be found yet; nothing runs here: look for "heavy ${id}" in ${slug}'s Actions and cancel it there`);
        return 1;
      }
      throw e instanceof Fallback ? e : new Fallback(String((e as Error).message));
    }
    say(`${(e as Error).message}; the CI run is cancelled and nothing more runs here`);
    cancel();
    return 1;
  } finally {
    unref();
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const fallback = (why: string) => {
    if (process.env.CITADEL_HEAVY_FALLBACK_FILE) writeFileSync(process.env.CITADEL_HEAVY_FALLBACK_FILE, `${why}\n`);
    process.exitCode = FALLBACK;
  };
  if (argv[0] === '--long') {
    process.exitCode = argv.length > 1 ? queueLong(argv.slice(1)) : (say('usage: citadel-heavy --long <command> [args...]'), 2);
  } else if (argv[0] === '--repo') {
    try {
      process.stdout.write(repo() + '\n');
    } catch (e) {
      say(`not on CI: ${(e as Error).message}`);
      fallback((e as Error).message);
    }
  } else if (!argv.length) {
    say('usage: heavy-ci.ts --repo | <command> [args...]');
    process.exit(2);
  } else {
    // exitCode, not exit(): a long log piped to the caller is written out in full first.
    main(argv).then(
      (code) => {
        process.exitCode = code;
      },
      (e) => {
        say(`not on CI: ${(e as Error).message}; running it here in perigee's small slot`);
        fallback((e as Error).message);
      },
    );
  }
}
