// A second copy of a lingering test shard, in parallel (#2359; Cara, 2026-11-28: "should we just automatically start
// another run if we have a test that is lingering and the rest are done? do we even need to wait 10 minutes? just try
// again in parallel?"). On a ship's run on GitHub's runners (.github/workflows/tests.yml), the burn-in job's runner, set
// up and done with its burn-in, waits; when every other shard is done and one is still in its suite well past them (3 min
// after the last other one finished, and twice the slowest one's time), it runs that shard's files. The first of the two to pass
// decides the shard and stops the other. A shard that ended its suite red (it reruns its failed files alone, as
// before) gets no copy, and a copy's pass counts for nothing once a test of the shard's own run failed (CI_HEDGE_LOG,
// its log): a red goes to the reruns and the flake rules alone. The copy never turns a run red: when it fails, the
// shard's own run decides, so both failing refuses the ship on the shard's own log.
//   node tools/ci-hedge.ts pick                  the burn-in job: waits for a lingering shard; GITHUB_OUTPUT gets shard= and total=
//   node tools/ci-hedge.ts copy <k> -- <cmd…>    the copy: <cmd>'s exit, or 10 once shard <k> passed (or ended) first
//   node tools/ci-hedge.ts original -- <cmd…>    a shard: <cmd>'s exit, or 0 once its copy passed first (CI_HEDGE_MARK is
//                                                then written); <cmd> out of time (124) waits for a copy still running
// It reads the run's jobs with the job's own token (GITHUB_TOKEN, actions: read). CI_HEDGE_POLL: seconds between asks
// (10); CI_HEDGE_AFTER: seconds after the last other shard (180); CI_HEDGE_GRACE: seconds from TERM to KILL (10);
// CI_HEDGE_JOB_S: seconds into its job a shard waits, or the copy runs, at most (900).
// A shard asks only once it has run CI_HEDGE_WATCH (170) s, as no copy can start sooner: the run's token has 1,000
// calls an hour for the whole repo, and a shard that ends in 2 min makes none.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export const SUITE = 'the full suite'; // the shard job's suite step: land.sh reads it by this name too
export const COPY_JOB = 'burn-in'; // the job whose runner runs the copy
export const PICK_STEP = 'wait for a lingering shard';
export const COPY_STEP = "the lingering shard's copy";
export const PASSED_STEP = 'the copy passed';

export interface Step {
  name: string;
  status: string;
  conclusion: string | null;
}
export interface Job {
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  steps?: Step[];
}

const shardNo = (j: Job) => /^shard \((\d+)\)$/.exec(j.name)?.[1];
const step = (j: Job | undefined, name: string) => j?.steps?.find((s) => s.name === name);
const ms = (t: string | null) => (t ? Date.parse(t) : Number.NaN);

/** The shard to copy at <now>, 'wait' to ask again, or 'none' when no copy will be needed. */
export function pick(jobs: Job[], now: number, afterS = 180): number | 'wait' | 'none' {
  const shards = jobs.filter(shardNo);
  if (!shards.length || shards.some((j) => !j.started_at || (j.status !== 'in_progress' && j.status !== 'completed'))) return 'wait';
  const open = shards.filter((j) => j.status !== 'completed');
  const done = shards.filter((j) => j.status === 'completed');
  if (!open.length) return 'none';
  if (!done.length) return 'wait'; // this job's burn-in can end before any shard does
  if (done.some((j) => j.conclusion !== 'success')) return 'none'; // a red elsewhere decides the run, whatever a copy says
  if (open.length > 1) return 'wait';
  const suite = step(open[0], SUITE);
  if (suite?.status === 'completed') return 'none'; // ended on a red test: its reruns alone, as before
  if (suite?.status !== 'in_progress') return 'wait';
  const last = Math.max(...done.map((j) => ms(j.completed_at)));
  const slowest = Math.max(...done.map((j) => ms(j.completed_at) - ms(j.started_at)));
  return now >= Math.max(last + afterS * 1000, ms(open[0].started_at) + 2 * slowest) ? Number(shardNo(open[0])) : 'wait';
}

/** For the lingering shard: its copy passed, is running (or about to), or there is none to wait for. */
export function copyState(jobs: Job[]): 'passed' | 'running' | 'none' {
  const copy = jobs.find((j) => j.name === COPY_JOB);
  if (step(copy, PASSED_STEP)?.conclusion === 'success') return 'passed';
  if (!copy || copy.status === 'completed' || step(copy, PICK_STEP)?.status !== 'completed') return 'none';
  if (step(copy, COPY_STEP)?.status !== 'completed') return 'running';
  // The copy ended: its pass shows a step later, so it is still to come until that step is done (skipped: no pass).
  return step(copy, PASSED_STEP)?.status === 'completed' ? 'none' : 'running';
}

/** For the copy: the shard it copies passed its suite, ended some other way, or is still going. */
export function originalState(jobs: Job[], k: number): 'passed' | 'done' | 'running' {
  const j = jobs.find((x) => x.name === `shard (${k})`);
  if (step(j, SUITE)?.conclusion === 'success') return 'passed';
  return !j || j.status === 'completed' ? 'done' : 'running';
}

const env = process.env;
const poll = (Number(env.CI_HEDGE_POLL) || 10) * 1000;
const watch = Number(env.CI_HEDGE_WATCH ?? 170) * 1000;
const say = (s: string) => console.log(`ci-hedge: ${s}`);
// How long into its job a shard or the copy may go on, leaving the steps after it time before the job's 16 min limit
// (tests.yml timeout-minutes): a job GitHub stops is a lost run to land.sh, not a red one naming its files.
const jobS = Number(env.CI_HEDGE_JOB_S) || 900;
const pastJob = (jobs: Job[], name: string) => Date.now() > ms(jobs.find((j) => j.name === name)?.started_at ?? null) + jobS * 1000;

/** This run attempt's jobs, or null when GitHub doesn't answer. */
async function runJobs(): Promise<Job[] | null> {
  const url = `${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT || 1}/jobs?per_page=100`;
  try {
    const r = await fetch(url, { headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return null;
    const body = (await r.json()) as { jobs?: Job[] };
    return Array.isArray(body.jobs) ? body.jobs : null;
  } catch {
    return null;
  }
}

/** <pid> and every process under it (timeout puts the tests in a process group of their own, so no group kill). */
function tree(pid: number): number[] {
  const out = [pid];
  for (let i = 0; i < out.length; i++) {
    try {
      for (const t of readdirSync(`/proc/${out[i]}/task`)) out.push(...readFileSync(`/proc/${out[i]}/task/${t}/children`, 'utf8').split(' ').filter(Boolean).map(Number));
    } catch {} // gone already
  }
  return out;
}

async function stop(pid: number) {
  const pids = tree(pid);
  const kill = (sig: NodeJS.Signals) =>
    pids.forEach((p) => {
      try {
        process.kill(p, sig);
      } catch {}
    });
  kill('SIGTERM'); // the suite runner names the files still running on TERM
  const end = Date.now() + (Number(env.CI_HEDGE_GRACE) || 10) * 1000;
  while (
    Date.now() < end &&
    pids.some((p) => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    })
  )
    await sleep(100);
  kill('SIGKILL');
}

/** Runs <cmd>; every poll, <stopWhen> on the run's jobs may stop it: then the code is its answer, else <cmd>'s exit. */
async function run(cmd: string[], stopWhen: (jobs: Job[]) => number | null, from = 0): Promise<{ code: number; stopped: boolean }> {
  const t0 = Date.now();
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit' });
  const exit = new Promise<number>((r) => child.on('exit', (c, sig) => r(c ?? (sig ? 128 + 15 : 1))));
  let stopped: number | null = null;
  let ended = false;
  void exit.then(() => (ended = true));
  while (!ended) {
    await Promise.race([exit, sleep(poll, undefined, { ref: false })]);
    if (ended) break;
    if (Date.now() - t0 < from) continue;
    const jobs = await runJobs();
    stopped = jobs && stopWhen(jobs);
    if (stopped !== null && child.pid) {
      await stop(child.pid);
      break;
    }
  }
  const code = await exit;
  return stopped === null ? { code, stopped: false } : { code: stopped, stopped: true };
}

/** A test of this shard's own run failed already (the spec reporter's ✖): then a copy's pass decides nothing, as a red
 * goes to the reruns and the flake rules alone. */
function redSoFar(): boolean {
  try {
    return /^\s*✖ /m.test(readFileSync(env.CI_HEDGE_LOG ?? '', 'utf8'));
  } catch {
    return false;
  }
}

async function original(cmd: string[]): Promise<number> {
  const me = `shard (${(env.CITADEL_TEST_SHARD ?? '').split('/')[0]})`;
  const r = await run(cmd, (jobs) => (copyState(jobs) === 'passed' && !redSoFar() ? 0 : null), watch);
  const passed = () => {
    say(`its copy on another runner passed first, so this shard counts as green (the copy's tests: the job "${COPY_JOB}", its step "${COPY_STEP}")`);
    if (env.CI_HEDGE_MARK) writeFileSync(env.CI_HEDGE_MARK, 'copy passed\n');
    return 0;
  };
  if (r.stopped) return passed();
  // Only out of time (run-tests.sh's 124) with no test red waits: a copy already running may still pass first.
  if (r.code !== 124 || redSoFar()) return r.code;
  let told = false;
  for (let misses = 0; misses < 3; ) {
    const jobs = await runJobs();
    const s = jobs && (pastJob(jobs, me) ? 'none' : copyState(jobs));
    if (s === 'passed') return passed();
    if (s === 'none') break;
    if (s === null) misses++;
    else if (!told) {
      say(`this shard ended with exit ${r.code} and waits for its copy on another runner, which is still running: the first to pass decides`);
      told = true;
    }
    await sleep(poll);
  }
  if (told) say("its copy didn't pass in time, so this shard's own exit decides");
  return r.code;
}

async function copy(k: number, cmd: string[]): Promise<number> {
  const r = await run(cmd, (jobs) => (originalState(jobs, k) === 'running' && !pastJob(jobs, COPY_JOB) ? null : 10));
  if (r.stopped) say(`shard ${k} passed on its own runner first (or ended, or this job ran out of time), so its copy stopped: the shard's own run decides`);
  return r.code;
}

async function pickMain(): Promise<number> {
  const end = Date.now() + (Number(env.CI_HEDGE_LIMIT) || 14 * 60) * 1000;
  while (Date.now() < end) {
    const jobs = await runJobs();
    const k = jobs ? pick(jobs, Date.now(), Number(env.CI_HEDGE_AFTER) || 180) : 'wait';
    if (k === 'none') {
      say('no shard lingered, so no copy runs');
      return 0;
    }
    if (k !== 'wait' && jobs) {
      const total = jobs.filter(shardNo).length;
      say(`shard ${k} is still in its suite well after the other ${total - 1} finished: running a copy of it here, the first to pass decides`);
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `shard=${k}\ntotal=${total}\n`);
      return 0;
    }
    await sleep(poll);
  }
  say('gave up waiting: no copy runs');
  return 0;
}

if (import.meta.main) {
  const [what, ...rest] = process.argv.slice(2);
  const cmd = rest.slice(rest.indexOf('--') + 1);
  let code: number;
  if (what === 'pick') code = await pickMain();
  else if (what === 'original' && rest[0] === '--' && cmd.length) code = await original(cmd);
  else if (what === 'copy' && /^\d+$/.test(rest[0] ?? '') && rest[1] === '--' && cmd.length) code = await copy(Number(rest[0]), cmd);
  else {
    console.error('usage: node tools/ci-hedge.ts pick | copy <shard> -- <cmd…> | original -- <cmd…>');
    code = 2;
  }
  process.exit(code);
}
