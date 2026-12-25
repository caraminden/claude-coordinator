// #2819 (Dec 21): Peek's `plan`, 28 s of API calls, waited 29.4 minutes booked at the 4 threads and 4 GB of a kind never
// measured, and held cara-desktop while it did. #2526's own case (one short run sizes nothing) is in runner-pool-sizing.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolRow } from '../src/db/runner-pool.ts';
import { Store } from '../src/db.ts';
import { type FitJob, type FitPlace, fits, memOf, runningAs, SHORT, shortProfile } from '../src/job-profile.ts';
import { place as poolPlace, POOL, type RunnerCpu } from '../src/runner-pool.ts';
import { place, type Ask, type Place } from '../src/scheduler.ts';
import { books, job, MIN, NOW, PEEK, pc, poolWorld, TOC } from './pool-fixtures.ts';

const REPO = 'caraminden/theory-of-crafting';
const ran = (n: number, sec: number, trace: string | null = null): PoolRow => ({
  repo: REPO,
  job_id: 900 + n,
  run_id: 900 + n,
  project_id: TOC,
  name: 'plan',
  labels: '[]',
  size: 4,
  ship: 0,
  first_seen: 0,
  placed_machine: null,
  placed_at: null,
  runner: `pool-m1-l1-j${900 + n}`,
  ran_on: 1,
  started_at: NOW - n * 10 * MIN,
  ended_at: NOW - n * 10 * MIN + sec * 1000,
  cores: null,
  mem_gb: null,
  trace,
});
/** `n` runs of `plan`, the newest first, `sec` long each. */
const history = (n: number, sec = 28) => Array.from({ length: n }, (_, i) => ran(i + 1, sec));
const world = (rows: PoolRow[]) => {
  const w = poolWorld({ limit: 32, store: books(rows) });
  w.desk.vm = false;
  // A PC with no reading would book the old rules' size.
  w.desk.pc = { threads: 32, used: 0 };
  const plan = (id: number, o = {}) => w.j(w.toc, id, { name: 'plan', ...o });
  return { ...w, plan, line: () => w.pool.pass(w.sight([plan(1)])).line[0] };
};
const cpu = (at: number, threads: number, gb: number): RunnerCpu => ({ os: 'linux', repo: '', name: '', dir: '/opt/citadel-pool/theory-of-crafting/slot-1', threads, mem: gb * 1024 ** 3, at });

test('a kind whose last ten runs were all short books 1 thread and 1 GB; nine, or a long one among them, book the spec', () => {
  const short = world(history(10)).line();
  assert.deepEqual([short.size, short.measured], [1, null], 'a floor, and not said to be measured');
  const p = shortProfile(history(10).map(() => ({ ms: 28_000, read: null })))!;
  assert.deepEqual([memOf({ profile: p, spec: 4 }, 64), memOf({ profile: null, spec: 4 }, 64)], [1, 4]);
  assert.equal(world(history(9)).line().size, 4);
  assert.equal(world([ran(1, 300), ...history(11).slice(1)]).line().size, 4, 'it ran long last time, unsampled');
  assert.equal(world([...history(10), ran(11, 300)]).line().size, 1, 'only its last ten count');
  // A gap in the pool's looks reads one 28 s run as 128 s (Peek's, Dec 21 18:24): one is let pass, two are a longer kind.
  assert.equal(world([ran(1, 128), ...history(11).slice(1)]).line().size, 1);
  assert.equal(world([ran(1, 128), ran(2, 128), ...history(12).slice(2)]).line().size, 4);
  // Runs from before #2526 keep their one sample as cores (Cantrips' check, 14 threads).
  assert.equal(world([...history(9), { ...ran(10, 28), cores: 14, mem_gb: 3.1 }]).line().size, 14);
});

test('the one longer run let into a short kind sizes nothing, nor puts it over its line: its short runs do, else the spec', () => {
  // Cantrips' check, Dec 24: about 30 s and unsampled since its cap, its last run from before that 137 s at 14 threads.
  const old = { ...ran(10, 137), cores: 14, mem_gb: 3.1 };
  const cantrips = world([...history(9), old]);
  cantrips.desk.limit = 16;
  assert.equal(cantrips.line().size, 4);
  assert.deepEqual(cantrips.pool.oversize(TOC), []);
  const sampled = world([ran(1, 28, '[[6.62,0.31]]'), ...history(9).slice(1), old]).line();
  assert.deepEqual([sampled.size, sampled.measured?.threads], [6.7, 6.6]);
});

test("a short kind no run of which was sampled says nothing measured, whatever the same job's runs on the other OS read", () => {
  const long = { ...ran(12, 300, JSON.stringify(Array.from({ length: 10 }, () => [21, 9]))), cores: 21, mem_gb: 9, runner: 'pool-m1-w1-j912' };
  const line = world([...history(10), long]).line();
  assert.deepEqual([line.size, line.measured], [1, null]);
});

test('a short run keeps its highest sample, and a short kind that reads high is booked for it', () => {
  const w = world(history(10));
  const running = [w.plan(1, { status: 'in_progress', runner: 'pool-m1-l1-j1' })];
  w.line();
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight(running));
  for (const threads of [6.62, 3.1]) {
    w.tick(30_000);
    w.desk.cpu = [cpu(w.now() - 1, threads, 0.31)];
    w.pool.pass(w.sight(running));
  }
  w.tick(POOL.pollMs);
  w.desk.cpu = [];
  w.pool.pass(w.sight([]));
  const row = w.store.rows.find((r) => r.job_id === 1)!;
  assert.deepEqual([row.cores, row.trace], [null, '[[6.62,0.31]]'], 'still no measure of its own (#2526)');
  w.tick(POOL.pollMs);
  const next = w.pool.pass(w.sight([w.plan(2)])).line[0];
  assert.deepEqual([next.size, next.measured], [6.7, { threads: 6.6, runs: 1 }]);
});

test('a short kind that runs long goes back: past 105 s while it runs, by its own trace once that run ends', () => {
  const w = world(history(10));
  const running = [w.plan(1, { status: 'in_progress', runner: 'pool-m1-l1-j1' })];
  w.line();
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight(running));
  for (let i = 0; i < 4; i++) {
    w.tick(30_000);
    w.desk.cpu = [cpu(w.now() - 1, 21.4, 9)];
    w.pool.pass(w.sight(running));
  }
  w.tick(POOL.pollMs);
  w.desk.cpu = [];
  w.pool.pass(w.sight([]));
  w.tick(POOL.pollMs);
  assert.equal(w.pool.pass(w.sight([w.plan(2)])).line[0].size, 21.4);

  const kind: FitJob = { profile: shortProfile(history(10).map(() => ({ ms: 28_000, read: null }))), spec: 4, booked: 1 };
  assert.equal(runningAs(kind, NOW - SHORT.ms, NOW).profile, kind.profile);
  const over = runningAs(kind, NOW - SHORT.ms - 1, NOW);
  assert.deepEqual([over.profile, over.spec], [null, 4]);
  assert.equal(runningAs({ ...kind, booked: 22 }, NOW - SHORT.ms - 1, NOW).spec, 22, 'booked for what it was seen using');
  // Six of them running long leave a PC with 10 threads of its own use no room for a 4-thread job; six new ones do.
  const desk: FitPlace = { threads: 32, share: 0.8, used: 10, ci: 0, limit: 32, now: NOW };
  const six = (since: number) => Array.from({ length: 6 }, () => runningAs(kind, since, NOW));
  const four: FitJob = { profile: null, spec: 4 };
  assert.deepEqual([fits(desk, six(NOW), four).ok, fits(desk, six(NOW - 2 * MIN), four).ok], [true, false]);
});

test('six short runs a PC has going leave room for a 4-thread job, and none once they are past 105 s', () => {
  // The PC's own use is 10 of its 25.6 steady threads: six at 1 thread leave 9.6, six at their 4-thread spec nothing.
  const starts = (looks: number) => {
    const w = world(history(10));
    w.desk.pc = { threads: 32, used: 10 };
    const running = [1, 2, 3, 4, 5, 6].map((n) => w.plan(n, { status: 'in_progress', runner: `pool-m1-l${n}-j${n}` }));
    for (let i = 0; i < looks; i++) {
      w.pool.pass(w.sight(running));
      w.tick(POOL.pollMs);
    }
    w.pool.pass(w.sight([...running, w.j(w.toc, 9, { name: 'never' })]));
    return w.starts.map((x) => x.job);
  };
  assert.deepEqual([starts(2), starts(10)], [[9], []]);
});

test("a short kind's waiting job holds no PC, however long it waited, unless it needs over 8 threads: the job behind it that fits starts, by both placers", () => {
  // Reads 6 threads; the PC has 4 left on its steady line.
  const short: FitJob = { profile: shortProfile(history(10).map(() => ({ ms: 28_000, read: [6, 0.3] }))), spec: 4, name: 'compliance' };
  const big: FitJob = { ...short, profile: { ...short.profile!, short: undefined } };
  const wide: FitJob = { ...short, profile: shortProfile(history(10).map(() => ({ ms: 28_000, read: [12, 0.3] }))) };
  const lint: FitJob = { profile: shortProfile(history(10).map(() => ({ ms: 28_000, read: null }))), spec: 4, name: 'lint' };
  const suite: FitJob = { profile: null, spec: 16 };
  const fit = { place: { threads: 32, share: 0.8, used: 5.6, ci: 0, limit: 32, now: NOW }, running: [{ ...suite, startedAt: NOW }] };
  const needs = { os: 'linux', session: false, size: 4 } as const;
  const jobs = [job({ id: 1, scheme: PEEK, name: 'first', since: NOW - 30 * MIN, needs }), job({ id: 2, scheme: PEEK, name: 'lint', since: NOW - 1, needs })];
  const m = pc({ id: 1, name: 'cara-desktop', limit: 32, free: 0, most: 25, fit });
  const old = (first: FitJob) => poolPlace({ jobs, machines: [m], now: NOW, lastStart: new Map(), warm: new Map(), fitJob: (j) => (j.name === 'lint' ? lint : first) });
  assert.match(old(big)[0].why!, /nothing smaller starts there meanwhile$/);
  assert.equal(old(big)[1].machine, null);
  assert.match(old(short)[0].why!, /^cara-desktop has no steady room for this first/);
  assert.equal(old(short)[1].machine, 1);
  assert.match(old(wide)[0].why!, /nothing smaller starts there meanwhile$/, 'small jobs would pass it over for good');

  const at: Place = { id: 'm1', name: 'cara-desktop', type: 'machine', os: ['linux'], threads: 32, takes: { ci: { schemes: 'all', threads: 32 } }, off: null, jobs: [], measured: null, fit };
  const ask = (key: string, since: number, j: FitJob): Ask => ({ kind: 'ci', key, scheme: PEEK, asker: {}, size: 4, since, needs: { os: 'linux' }, job: j });
  const sched = (first: FitJob) => place({ places: [at], asks: [ask('a', NOW - 30 * MIN, first), ask('b', NOW - 1, lint)], now: NOW, lastStart: new Map() }).map((a) => a.state);
  assert.deepEqual(sched(big), ['waiting', 'waiting']);
  assert.deepEqual(sched(wide), ['waiting', 'waiting']);
  assert.deepEqual(sched(short), ['waiting', 'placed']);
});

test("the books: short runs come back newest first with their length, their one sample is no kind's trace, and they go after keepMs", () => {
  const store = new Store(':memory:');
  const go = (id: number, cores: number | null, trace: string | null) => {
    const at = NOW + id * MIN;
    store.poolLook({ seen: [{ repo: 'o/peek', job_id: id, run_id: id, project_id: PEEK, name: 'plan', labels: '[]', size: 4, ship: 0, first_seen: at }], ran: [{ repo: 'o/peek', job_id: id, runner: `pool-m7-w1-j${id}`, ran_on: 7, started_at: at }], placed: [], ended: [], at });
    store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: id, cores, trace }], at: at + 28_000 });
  };
  go(1, 2, '[[2,null],[2,null]]');
  go(2, null, '[[0.1,0.3]]');
  go(3, null, null);
  assert.deepEqual(
    store.poolEnded(2).map((r) => [r.ended_at - r.started_at, r.trace]),
    [
      [28_000, null],
      [28_000, '[[0.1,0.3]]'],
    ],
  );
  assert.deepEqual(
    store.poolTraces(10).map((r) => r.trace),
    ['[[2,null],[2,null]]'],
  );
  store.poolPrune(NOW + 10 * MIN + POOL.keepMs, 10);
  assert.equal(store.poolEnded(10).length, 1);
  store.db.close();
});
