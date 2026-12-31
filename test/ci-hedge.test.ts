// A shard that lingers well past the rest gets one copy on another GitHub runner, and the first to pass decides (#2359;
// Cara, 2026-11-28: "just try again in parallel?"). tools/ci-hedge.ts and the copy job in .github/workflows/tests.yml.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { COPY_JOB, COPY_STEP, copyState, type Job, originalState, PASSED_STEP, PICK_STEP, pick, SUITE } from '../tools/ci-hedge.ts';
import { until } from './wait.ts';

const T0 = Date.parse('2026-11-28T03:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
// A shard that ran from <start> to <end> seconds (end null: still going), its suite step in <suite> state.
const shard = (k: number, start: number, end: number | null, conclusion = 'success', suite = end === null ? 'in_progress' : 'completed'): Job => ({
  name: `shard (${k})`,
  status: end === null ? 'in_progress' : 'completed',
  conclusion: end === null ? null : conclusion,
  started_at: at(start),
  completed_at: end === null ? null : at(end),
  steps: [{ name: SUITE, status: suite, conclusion: suite === 'completed' ? (end === null ? 'failure' : conclusion) : null }],
});
// 18 shards done in about 2 min, shard 2 still in its suite.
const run = (more: Job[] = []) => [...Array.from({ length: 19 }, (_, k) => (k === 2 ? shard(2, 10, null) : shard(k, 10, 120 + k))), ...more];
const lastDone = 120 + 18;

test('a shard still in its suite 3 min after the last other one finished, and past twice the slowest, gets a copy', () => {
  assert.equal(pick(run(), T0 + (lastDone + 179) * 1000), 'wait');
  assert.equal(pick(run(), T0 + (lastDone + 180) * 1000), 2);
});

test('the longer of the two thresholds holds: twice the slowest finished shard', () => {
  // The slowest took 400 s, so the copy waits for 10 + 800 s, not 3 min after the last one.
  const jobs = run().map((j) => (j.name === 'shard (5)' ? shard(5, 10, 410) : j));
  assert.equal(pick(jobs, T0 + 590 * 1000), 'wait');
  assert.equal(pick(jobs, T0 + 809 * 1000), 'wait');
  assert.equal(pick(jobs, T0 + 810 * 1000), 2);
});

test('no copy for a shard that ended its suite on a red test, nor while two shards still run, nor once another shard failed', () => {
  const late = T0 + 3600 * 1000;
  // Its suite failed and it is rerunning its failed files alone: today's rerun, no copy.
  const red = run().map((j) => (j.name === 'shard (2)' ? shard(2, 10, null, 'failure', 'completed') : j));
  assert.equal(pick(red, late), 'none');
  const two = run().map((j) => (j.name === 'shard (7)' ? shard(7, 10, null) : j));
  assert.equal(pick(two, late), 'wait');
  const other = run().map((j) => (j.name === 'shard (7)' ? shard(7, 10, 130, 'failure') : j));
  assert.equal(pick(other, late), 'none');
  assert.equal(
    pick(
      run().map((j) => (j.name === 'shard (2)' ? shard(2, 10, 140) : j)),
      late,
    ),
    'none',
  );
  // This job's burn-in can end before any shard does (5 of 14 land runs on Nov 28): it waits on.
  assert.equal(
    pick(
      run().map((j) => shard(Number(j.name.slice(7, -1)), 10, null)),
      late,
    ),
    'wait',
  );
  // Shards GitHub hasn't started yet: nothing to judge.
  assert.equal(pick([...run(), { name: 'shard (19)', status: 'queued', conclusion: null, started_at: null, completed_at: null }], late), 'wait');
});

const copyJob = (pickStep: string, copy: string, passed = 'skipped'): Job => ({
  name: COPY_JOB,
  status: 'in_progress',
  conclusion: null,
  started_at: at(130),
  completed_at: null,
  steps: [
    { name: PICK_STEP, status: pickStep, conclusion: pickStep === 'completed' ? 'success' : null },
    { name: COPY_STEP, status: copy, conclusion: copy === 'completed' ? 'success' : null },
    { name: PASSED_STEP, status: copy === 'completed' ? 'completed' : 'pending', conclusion: copy === 'completed' ? passed : null },
  ],
});

test('the lingering shard reads its copy: passed, running, or none to wait for', () => {
  assert.equal(copyState(run()), 'none');
  assert.equal(copyState(run([copyJob('in_progress', 'pending')])), 'none');
  assert.equal(copyState(run([copyJob('completed', 'pending')])), 'running');
  assert.equal(copyState(run([copyJob('completed', 'in_progress')])), 'running');
  assert.equal(copyState(run([copyJob('completed', 'completed', 'success')])), 'passed');
  assert.equal(copyState(run([copyJob('completed', 'completed', 'skipped')])), 'none');
  // The copy's step ended and its pass shows one step later: still to come, not none.
  const gap = copyJob('completed', 'completed');
  gap.steps = gap.steps?.map((s) => (s.name === PASSED_STEP ? { ...s, status: 'pending', conclusion: null } : s));
  assert.equal(copyState(run([gap])), 'running');
});

test('the copy reads the shard it copies: passed, ended, or running', () => {
  assert.equal(originalState(run(), 2), 'running');
  assert.equal(originalState(run(), 3), 'passed');
  assert.equal(
    originalState(
      run().map((j) => (j.name === 'shard (2)' ? shard(2, 10, 700, 'failure') : j)),
      2,
    ),
    'done',
  );
});

// The wrappers against a stand-in for GitHub's jobs API.
let jobs: Job[] = [];
let asks = 0;
const api = createServer((req, res) => {
  asks++;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ total_count: jobs.length, jobs, url: req.url }));
});
// In a before hook, not a top-level await: --test-force-exit ends the file once the tests registered before it are done.
before(() => new Promise<void>((r) => api.listen(0, '127.0.0.1', r)));
const dir = mkdtempSync(join(tmpdir(), 'ci-hedge-'));
after(() => {
  api.close();
  rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
});
// In CI this file runs under a real shard's hedge, whose CI_HEDGE_LOG holds any red of the shard so far: a stand-in that
// inherited it ignored its copy's pass and hung (#3201). A red log of our own here makes that leak fail on every run.
process.env.CI_HEDGE_LOG = join(dir, 'outer.log');
writeFileSync(process.env.CI_HEDGE_LOG, '✖ another file of the real shard (3ms)\n');
const env = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CI_HEDGE_'))),
  GITHUB_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
  GITHUB_REPOSITORY: 'o/r',
  GITHUB_RUN_ID: '9',
  GITHUB_TOKEN: 't',
  CI_HEDGE_POLL: '0.05',
  CI_HEDGE_GRACE: '1',
  CI_HEDGE_WATCH: '0',
});
const hedge = (args: string[], mark?: string) => {
  const p = spawn(process.execPath, ['tools/ci-hedge.ts', ...args], { env: { ...env(), CI_HEDGE_MARK: mark ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const done = new Promise<number | null>((r) => p.on('exit', (c) => r(c)));
  return { p, done, out: () => out };
};
const alive = (p: ChildProcess, file: string) => existsSync(file) && p.exitCode === null;

test('the copy passing first stops the lingering shard, which counts as green', async () => {
  jobs = run([copyJob('completed', 'in_progress')]);
  const mark = join(dir, 'copy-passed');
  const started = join(dir, 'started');
  const h = hedge(['original', '--', 'sh', '-c', `touch ${started}; sleep 60`], mark);
  await until('the tests to start', () => alive(h.p, started));
  jobs = run([copyJob('completed', 'completed', 'success')]);
  assert.equal(await h.done, 0, h.out());
  assert.ok(existsSync(mark));
});

test("a copy's pass decides nothing once a test of the shard's own run failed: the red goes to the reruns", async () => {
  jobs = run([copyJob('completed', 'completed', 'success')]);
  const log = join(dir, 'red.log');
  const mark = join(dir, 'red-mark');
  const h = spawn(process.execPath, ['tools/ci-hedge.ts', 'original', '--', 'sh', '-c', `printf '  ✖ boots (3ms)\\n' >${log}; sleep 1; exit 124`], {
    env: { ...env(), CI_HEDGE_LOG: log, CI_HEDGE_MARK: mark },
    stdio: 'ignore',
  });
  assert.equal(await new Promise((r) => h.on('exit', r)), 124);
  assert.ok(!existsSync(mark));
});

test("a shard red on a test, not out of time, doesn't wait for a running copy", async () => {
  jobs = run([copyJob('completed', 'in_progress')]);
  assert.equal(await hedge(['original', '--', 'sh', '-c', 'exit 1']).done, 1);
});

test("neither waits past its job's time: a job GitHub stops is a lost run, not a red naming its files", async () => {
  // Both jobs started over a day ago, so both are past CI_HEDGE_JOB_S.
  jobs = run([copyJob('completed', 'in_progress')]);
  const h = spawn(process.execPath, ['tools/ci-hedge.ts', 'original', '--', 'sh', '-c', 'exit 124'], { env: { ...env(), CITADEL_TEST_SHARD: '2/19' }, stdio: 'ignore' });
  assert.equal(await new Promise((r) => h.on('exit', r)), 124);
  const c = hedge(['copy', '2', '--', 'sleep', '60']);
  assert.equal(await c.done, 10, c.out());
});

test('a lingering shard that fails waits for its running copy: the copy passing makes it green, failing keeps it red', async () => {
  jobs = run([copyJob('completed', 'in_progress')]);
  const h = hedge(['original', '--', 'sh', '-c', 'exit 124']);
  await until('it to wait for the copy', () => /waits for its copy/.test(h.out()), undefined, h.out);
  jobs = run([copyJob('completed', 'completed', 'success')]);
  assert.equal(await h.done, 0, h.out());

  jobs = run([copyJob('completed', 'in_progress')]);
  const h2 = hedge(['original', '--', 'sh', '-c', 'exit 124']);
  await until('it to wait for the copy', () => /waits for its copy/.test(h2.out()), undefined, h2.out);
  jobs = run([copyJob('completed', 'completed', 'skipped')]);
  assert.equal(await h2.done, 124, h2.out());
});

test('a shard asks GitHub nothing before CI_HEDGE_WATCH: no copy can have started, and the run token has 1,000 calls an hour', async () => {
  jobs = run([copyJob('completed', 'completed', 'success')]);
  asks = 0;
  const h = spawn(process.execPath, ['tools/ci-hedge.ts', 'original', '--', 'sh', '-c', 'sleep 0.5; exit 1'], { env: { ...env(), CI_HEDGE_WATCH: '60' }, stdio: 'ignore' });
  assert.equal(await new Promise((r) => h.on('exit', r)), 1);
  assert.equal(asks, 0);
});

test('a shard red with no copy running ends red at once, and a green one green', async () => {
  jobs = run();
  assert.equal(await hedge(['original', '--', 'sh', '-c', 'exit 1']).done, 1);
  assert.equal(await hedge(['original', '--', 'true']).done, 0);
});

test('the original passing first stops the copy (exit 10), and a copy that runs to the end gives its own code', async () => {
  jobs = run();
  const started = join(dir, 'copy-started');
  const h = hedge(['copy', '2', '--', 'sh', '-c', `touch ${started}; sleep 60`]);
  await until('the copy to start', () => alive(h.p, started));
  jobs = run().map((j) => (j.name === 'shard (2)' ? shard(2, 10, 400) : j));
  assert.equal(await h.done, 10, h.out());
  jobs = run();
  assert.equal(await hedge(['copy', '2', '--', 'sh', '-c', 'exit 3']).done, 3);
});

test('pick writes the lingering shard and the shard count for the copy step', async () => {
  const out = join(dir, 'gh-output');
  jobs = run().map((j) => (j.name === 'shard (2)' ? j : { ...j, started_at: at(-1000), completed_at: at(-900) }));
  const p = spawn(process.execPath, ['tools/ci-hedge.ts', 'pick'], { env: { ...env(), GITHUB_OUTPUT: out }, stdio: 'ignore' });
  assert.equal(await new Promise((r) => p.on('exit', r)), 0);
  assert.equal(readFileSync(out, 'utf8'), 'shard=2\ntotal=19\n');
});

const yml = readFileSync('.github/workflows/tests.yml', 'utf8');
// A job's lines: from its key to the blank line before the next job (or its comment).
const block = (name: string) => {
  const start = yml.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `tests.yml has a ${name} job`);
  const end = yml.slice(start + 1).search(/\n\n {2}(#|[\w-]+:)/);
  return end < 0 ? yml.slice(start) : yml.slice(start, start + 1 + end);
};

test('tests.yml: the copy runs in the burn-in job, which it can never turn red, and has an off switch', () => {
  const burn = block('burn-in');
  assert.doesNotMatch(COPY_JOB, /^shard \(/); // land.sh counts jobs named "shard (" as the run's shards
  // After the burn-in step, on its runner: no 21st job for the account's 20 slots, and no setup of its own.
  assert.match(burn, new RegExp(`name: burn in new and changed tests\\n[^]*name: ${PICK_STEP}\\n`));
  assert.match(burn, new RegExp(`name: ${PICK_STEP}\\n\\s*id: pick\\n\\s*if: \\$\\{\\{ vars\\.CI_COPY != 'off' \\}\\}\\n\\s*continue-on-error: true[^\\n]*\\n[^]*?node tools/ci-hedge\\.ts pick\\n`));
  assert.match(burn, new RegExp(`name: ${COPY_STEP}\\n\\s*id: copy\\n\\s*if: [^\\n]*\\n\\s*continue-on-error: true\\n[^]*?tools/ci-hedge\\.ts copy [^\\n]*-- tools/run-tests\\.sh`));
  assert.match(burn, new RegExp(`name: ${PASSED_STEP}\\n\\s*if: steps\\.copy\\.outputs\\.passed == 'true'`));
  assert.doesNotMatch(burn, new RegExp(`name: ${SUITE}\\n`)); // land.sh reads that step's name as a shard's suite
  assert.match(yml, /\npermissions:\n(?: .*\n)*  actions: read/);
  const shardJob = block('shard');
  assert.match(shardJob, /tools\/ci-hedge\.ts original -- tools\/run-tests\.sh/);
  assert.match(shardJob, /CI_HEDGE_MARK/);
});
