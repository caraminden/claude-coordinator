import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Job } from '../src/ci-health.ts';
import { pace, shipCiText, shipJobs } from '../src/ship-jobs.ts';

// src/ship-jobs.ts (#2600): a ship's CI jobs on the Releases card, and stalled told apart from slow.
const T0 = Date.parse('2026-12-01T17:00:00-08:00');
const M = 60_000;
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const job = (name: string, over: Partial<Job> = {}): Job => ({ id: 1, run_id: 7, name, status: 'queued', conclusion: null, created_at: iso(0), runner_name: null, labels: [], steps: [], ...over });
/** Steps: `done` completed (each 1 min from the job's start), the next underway since `onSince` ms. */
const steps = (done: number, of: number, onSince = done * M) =>
  Array.from({ length: of }, (_, i) => ({
    name: i === 0 ? 'Set up job' : `step ${i + 1}`,
    status: i < done ? 'completed' : i === done ? 'in_progress' : 'queued',
    started_at: i < done ? iso(i * M) : i === done ? iso(onSince) : null,
    completed_at: i < done ? iso((i + 1) * M) : null,
  }));

test('pace: within its usual is ok; past it but moving is slow; well past it, or stuck on one step, is stalled', () => {
  const step = (n: number, sinceMin: number) => ({ n, name: `step ${n}`, since: T0 + sinceMin * M });
  const now = (min: number) => T0 + min * M;
  // usual 12 min (Peek's "test 2"): at 10 min, ok.
  assert.equal(pace(10 * M, 720, step(6, 8), now(10)).pace, 'ok');
  // at 18 min, steps still moving (this one started 2 min ago): slow, not stalled.
  assert.deepEqual(pace(18 * M, 720, step(8, 16), now(18)), { pace: 'slow', why: '6m past its usual 12m, still moving' });
  // at 23 min: twice its usual but only 11 min past it is slow until both hold. 24 min = 2x and 12 min past: stalled.
  assert.equal(pace(23 * M, 720, step(9, 21), now(23)).pace, 'slow');
  assert.deepEqual(pace(24 * M, 720, step(9, 22), now(24)), { pace: 'stalled', why: '12m past its usual 12m' });
  // A short job (usual 2 min) 6 min in is 3x its usual but only 4 min past: slow, not a false stall.
  assert.equal(pace(6 * M, 120, step(3, 5), now(6)).pace, 'slow');
  // No progress: one step for 15 min (longer than its usual 12 min) is stalled while the job is barely past its usual.
  assert.deepEqual(pace(16 * M, 720, step(5, 1), now(16)), { pace: 'stalled', why: 'on one step for 15m' });
  // A long job (usual 40 min) on one 20 min step is fine: the step limit is the job's usual when that's longer.
  assert.equal(pace(25 * M, 2400, step(4, 5), now(25)).pace, 'ok');
  // No usual known: never slow; stalled only on one step for 30 min.
  assert.equal(pace(50 * M, null, step(4, 25), now(50)).pace, 'ok');
  assert.equal(pace(50 * M, null, step(4, 20), now(50)).pace, 'stalled');
  // A runner that took it and ran nothing past "Set up job" for 5 min (land.sh's CI_STARVE): stalled.
  assert.deepEqual(pace(5 * M, 720, { n: 1, name: 'Set up job', since: T0 }, now(5)), { pace: 'stalled', why: 'no step has run in 5m' });
  assert.equal(pace(4 * M, 720, { n: 1, name: 'Set up job', since: T0 }, now(4)).pace, 'ok');
});

test('shipJobs: running jobs with step, machine and usual, stalled first; queued ones say what they wait for; skipped left out', () => {
  const usual = (j: Job) => ({ 'test 1': 480, 'test 2': 720, lint: 60 })[j.name] ?? null;
  const jobs = [
    job('lint', { status: 'completed', conclusion: 'success', started_at: iso(0), completed_at: iso(M) }),
    job('release', { status: 'completed', conclusion: 'skipped' }),
    job('test 1', { id: 2, status: 'in_progress', started_at: iso(0), runner_name: 'pool-m7-w2-j1', steps: steps(4, 10) }),
    job('test 2', { id: 3, status: 'in_progress', started_at: iso(0), runner_name: 'pool-m7-w1-j2', steps: steps(5, 10, 5 * M) }),
    job('bench', { id: 4 }),
    job('compliance', { id: 5 }),
  ];
  const pool = (_repo: string, j: { id: number }) => (j.id === 4 ? { why: 'room on m2: needs 4 threads, 1 free', machine: null, starting: false, none: false } : j.id === 5 ? { why: null, machine: null, starting: false, none: true } : null);
  const out = shipJobs('o/peek', jobs, usual, T0 + 26 * M, pool, (r) => (r.startsWith('pool-m7') ? 'cara-desktop' : undefined));
  assert.deepEqual(
    out.map((j) => [j.name, j.state, j.pace ?? null, j.step ? `${j.step.n}/${j.step.of} ${j.step.name}` : null, j.machine ?? null, j.why ?? null]),
    [
      ['test 1', 'running', 'stalled', '5/10 step 5', 'cara-desktop', '18m past its usual 8m'],
      ['test 2', 'running', 'stalled', '6/10 step 6', 'cara-desktop', '14m past its usual 12m'],
      ['bench', 'queued', null, null, null, 'waiting for room on m2: needs 4 threads, 1 free'],
      ['compliance', 'queued', null, null, null, 'no machine can take it'],
      ['lint', 'passed', null, null, null, null],
    ],
  );
  assert.equal(out[0].usual, 480);
  assert.equal(shipCiText({ runs: [], jobs: out }), 'CI: 1 of 5 jobs done · test 1, test 2 look stalled · 1 with no machine · 1 waiting');
  // At 9 min: test 1 just past its 8 min (slow), test 2 within its 12 (ok); a queued job the pool doesn't know waits for a runner.
  const early = shipJobs('o/peek', jobs.slice(0, 4).concat(job('e2e', { id: 9 })), usual, T0 + 9 * M);
  assert.deepEqual(
    early.map((j) => [j.name, j.pace ?? j.state, j.machine ?? null, j.why ?? null]),
    [
      ['test 1', 'slow', 'pool-m7-w2-j1', '1m past its usual 8m, still moving'],
      ['test 2', 'ok', 'pool-m7-w1-j2', null],
      ['e2e', 'queued', null, 'waiting for a runner'],
      ['lint', 'passed', null, null],
    ],
  );
  assert.equal(shipCiText({ runs: [], jobs: early }), 'CI: 1 of 4 jobs done · test 1 step 5/10, test 2 step 6/10 · 1 waiting');
  // Just taken by a runner, its steps not listed yet: no "step 1/0".
  const fresh = shipJobs('o/peek', [job('e2e', { status: 'in_progress', started_at: iso(0) })], usual, T0 + M);
  assert.deepEqual([fresh[0].state, fresh[0].step], ['running', undefined]);
  assert.equal(shipCiText({ runs: [], jobs: fresh }), 'CI: 0 of 1 jobs done · e2e starting');
  assert.equal(shipCiText({ runs: [], jobs: [{ name: 'a', state: 'passed', since: 0, usual: null }] }), 'CI passed: going onto main');
  assert.equal(shipCiText({ runs: [], jobs: [{ name: 'a', state: 'failed', since: 0, usual: null }] }), 'CI failed in a');
});
