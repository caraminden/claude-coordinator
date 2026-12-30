import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SeenJob } from '../src/ci-ships.ts';
import type { PoolRow } from '../src/db/runner-pool.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CiLoad } from '../src/ci-load.ts';
import { Store } from '../src/db.ts';
import { BusyWatch, busyShare, memNeedGb, offWords } from '../src/owner-busy.ts';
import { countedRuns, learnedSize, percentile, POOL, runnerCpuOf, type RunnerCpu, sizeOfKind } from '../src/runner-pool.ts';
import { books, deskPc, job, MIN, NOW, PEEK, poolWorld, TOC } from './pool-fixtures.ts';

// #2333 (Cara, 2026-11-28, #2275's card: "Shouldnt the idea with a single pool be that we can better manage resources on the
// machine as to not overrun ourselves and mange load better?"): room counts what CI really uses, and each job kind its own size.
const slotCpu = (at: number, threads: number, slot = 1): RunnerCpu => ({ os: 'linux', repo: '', name: '', dir: `/opt/citadel-pool/theory-of-crafting/slot-${slot}`, threads, at });
const standingCpu = (at: number, threads: number): RunnerCpu => ({ os: 'linux', repo: 'caraminden/claude-coordinator', name: 'DESKTOP-G248IJ8-linux-2', dir: '/opt/actions-runner-claude-coordinator-2', threads, at });

// A 10-minute run of a kind on cara-desktop's first Linux slot, its trace `threads` throughout: its profile's steady level (#2672).
const traced = (threads: number) => ({ runner: 'pool-m1-l1-j1', ran_on: 1, trace: JSON.stringify(Array.from({ length: 20 }, () => [threads, null])) });

test("a machine's free room is its limit less what its runners really use when that is more than the books: a standing runner's suite using 14 threads leaves a 4-thread job waiting (#2333)", () => {
  const w = poolWorld({ limit: 16 });
  w.desk.cpu = [standingCpu(w.now(), 14)];
  let v = w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.equal(w.starts.length, 0, 'the books say 16 free; the PC has 2');
  assert.match(v.line[0].why!, /^room on cara-desktop: needs 4 threads, 2 free/);
  assert.deepEqual([v.machines[0].booked, v.machines[0].measured, v.machines[0].used, v.machines[0].free], [0, 14, 14, 2]);
  // Its suite winds down: the job starts, and its starting runner counts by its books on top of the measure.
  w.tick(POOL.pollMs);
  w.desk.cpu = [standingCpu(w.now(), 3)];
  v = w.pool.pass(w.sight([w.j(w.toc, 11), w.j(w.toc, 12), w.j(w.toc, 13)]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [11, 12, 13],
    '3 measured, 12 free: three 4-thread jobs',
  );
  assert.deepEqual([v.machines[0].booked, v.machines[0].measured, v.machines[0].used], [12, 15, 15]);
  // Less measured than booked: the books count.
  w.tick(POOL.pollMs);
  w.desk.cpu = [standingCpu(w.now(), 0.4)];
  v = w.pool.pass(w.sight([w.j(w.toc, 11), w.j(w.toc, 12), w.j(w.toc, 13), w.j(w.toc, 14)]));
  assert.equal(w.starts.at(-1)!.job, 14, '12 booked, 4 free');
  assert.deepEqual([v.machines[0].booked, v.machines[0].used, v.machines[0].free], [16, 16, 0]);
});

test("a job kind's size is its profile's steady level, from the trace its runner's samples left in the books, and read back after a restart (#2333, #2672)", () => {
  const w = poolWorld({ limit: 16 });
  w.desk.vm = false;
  const suite = (id: number, o = {}) => w.j(w.toc, id, { name: 'test', ...o });
  let v = w.pool.pass(w.sight([suite(11)]));
  assert.equal(v.line[0].size, 4, "the spec's number until a run is measured");
  assert.equal(v.line[0].measured, null);
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([suite(11, { status: 'in_progress', runner: 'pool-m1-l1-j11' })]));
  // Samples: one taken before it was seen running is left out; each sample counts once however many looks see it. Job 12
  // waits behind them (slot 2's 20 threads fill the PC), booked at the spec's number.
  for (const threads of [9, 14]) {
    w.tick(POOL.pollMs);
    w.desk.cpu = [slotCpu(w.now() - 1, threads), slotCpu(w.now() - 1, 20, 2)];
    v = w.pool.pass(w.sight([suite(11, { status: 'in_progress', runner: 'pool-m1-l1-j11' }), suite(12)]));
    w.pool.pass(w.sight([suite(11, { status: 'in_progress', runner: 'pool-m1-l1-j11' }), suite(12)]));
  }
  assert.equal(v.machines[0].running[0].measured, null, 'no run of its kind has ended yet');
  assert.equal(w.store.rows.find((r) => r.job_id === 12)!.size, 4);
  // The look that finds it ended brings its last sample, which counts.
  w.tick(POOL.pollMs);
  w.desk.cpu = [slotCpu(w.now() - 1, 15)];
  v = w.pool.pass(w.sight([suite(12)]));
  assert.equal(w.store.rows.find((r) => r.job_id === 11)!.cores, 15, "the run's 90th percentile of 9, 14, 15");
  // Its trace, step by step from its start, is its kind's profile (#2542); since #2672 the steady level of that profile
  // is the size, read on the next look as the live model reads the books' traces.
  assert.equal(w.store.rows.find((r) => r.job_id === 11)!.trace, '[[14,null],[15,null]]', 'samples 9 and 14 fall in its first 30 s, 15 in its second');
  w.tick(POOL.pollMs);
  w.desk.cpu = [];
  // A quiet PC's reading: the model places it (a PC with no reading starts nothing live; here it would book the old rules' size).
  w.desk.pc = { threads: 32, used: 0 };
  v = w.pool.pass(w.sight([suite(12)]));
  assert.deepEqual([v.line[0].size, v.line[0].measured], [14.5, { threads: 14.5, runs: 1 }], 'the mean of its steps, 14 and 15');
  assert.equal(w.starts.at(-1)!.job, 12, '14.5 of 16 free');
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([suite(12, { status: 'in_progress', runner: 'pool-m1-l1-j12' })]));
  assert.equal(w.store.rows.find((r) => r.job_id === 12)!.size, 14.5, 'the size it started at is kept for a restart');
  // Another kind of the same repo keeps the spec's number; after a restart the books give the learned size again.
  const again = poolWorld({ limit: 16, store: w.store });
  again.desk.vm = false;
  again.desk.pc = { threads: 32, used: 0 };
  v = again.pool.pass(again.sight([again.j(again.toc, 13, { name: 'test' }), again.j(again.toc, 14, { name: 'lint' })]));
  assert.deepEqual(
    v.line.map((x) => [x.name, x.size]),
    [
      ['test', 14.5],
      ['lint', 4],
    ],
  );
});

test("a runner's sample: a pool slot's by its folder, on Windows too; a standing runner's by name and repo, since one PC's runners of two repos share a name (#2333)", () => {
  const at = NOW;
  const cpu: RunnerCpu[] = [
    { os: 'windows', repo: 'caraminden/mandate', name: 'DESKTOP-G248IJ8', dir: 'C:\\actions-runner-mandate', threads: 1, at },
    { os: 'windows', repo: 'caraminden/peek-auras', name: 'DESKTOP-G248IJ8', dir: 'C:\\actions-runner-peek-auras', threads: 2, at },
    { os: 'windows', repo: '', name: 'pool-m1-w1-j5', dir: 'C:\\citadel-pool\\peek-auras\\slot-1', threads: 3, at },
    { os: 'linux', repo: '', name: '', dir: '/opt/citadel-pool/peek-auras/slot-1', threads: 4, at },
    { os: 'linux', repo: '', name: '', dir: '/opt/citadel-pool/peek-auras/slot-12', threads: 5, at },
  ];
  assert.equal(runnerCpuOf('DESKTOP-G248IJ8', 'CaraMinden/Peek-Auras', cpu)?.threads, 2);
  assert.equal(runnerCpuOf('pool-m1-w1-j99', 'caraminden/peek-auras', cpu)?.threads, 3, "a slot's name in the sample is its first runner's");
  assert.equal(runnerCpuOf('pool-m1-l1-j99', 'caraminden/peek-auras', cpu)?.threads, 4);
  assert.equal(runnerCpuOf('pool-m1-l2-j99', 'caraminden/peek-auras', cpu), null, 'slot-12 is not slot-2');
  assert.equal(runnerCpuOf('pool-m1-l1-j99', 'caraminden/mandate', cpu), null);
  assert.equal(runnerCpuOf('DESKTOP-G248IJ8-2', 'caraminden/peek-auras', cpu), null);
});

// #2825 (Dec 21): Peek's windows, capture and e2e ran on the test VMs for weeks with no trace: their samples were never matched.
test("a desktop job on a test VM is measured: its slot's folder is desktop-<n>, and its run ends with a trace", () => {
  const vm = deskPc({ id: 14, name: 'cara-desktop-box', vm: true, host: 1, hosts: ['CITADEL-BOX'] });
  const w = poolWorld({ more: [vm] });
  const sample = (threads: number, dir = 'C:\\citadel-pool\\peek-auras\\desktop-1'): RunnerCpu => ({ os: 'windows', repo: 'caraminden/peek-auras', name: 'pool-m14-w1-j7', dir, threads, mem: 0.2 * 1024 ** 3, at: w.now() - 1 });
  const running = [w.j(w.peek, 8, { name: 'windows', status: 'in_progress', runner: 'pool-m14-w1-j8' })];
  w.pool.pass(w.sight(running));
  for (const threads of [3.3, 1.9, 0.3, 0.1]) {
    w.tick(30_000);
    vm.cpu = [sample(9, 'C:\\citadel-pool\\peek-auras\\desktop-12'), sample(threads)];
    w.pool.pass(w.sight(running));
  }
  w.tick(POOL.pollMs);
  vm.cpu = [];
  w.pool.pass(w.sight([]));
  const row = w.store.rows.find((r) => r.job_id === 8)!;
  assert.equal(row.cores, 3.3);
  assert.deepEqual(
    JSON.parse(row.trace!).map((s: number[]) => s[0]),
    [3.3, 1.9, 0.3, 0.1, 0.1],
  );
});

// #3162 (Dec 30): the box stays up while its owner plays, so its jobs must stay within what the PC gives CI meanwhile.
test("a test VM takes a job only within its PC's narrower share while the PC's owner is busy, less what it has just started", () => {
  // A second box on the PC takes the second job, a look later.
  const starts = (used: number, share: number | undefined, jobs = 1, together = false) => {
    const vm = (id: number, host: string) => deskPc({ id, name: `box-${id}`, vm: true, host: 1, hosts: [host], limit: 8, pc: { used: 0, threads: 8 } });
    const w = poolWorld({ limit: 32, more: [vm(14, 'BOX'), vm(15, 'BOX-2')] });
    Object.assign(w.desk, { session: false, pc: { used, threads: 32 }, ...(share === undefined ? {} : { share }) });
    const job = (id: number) => w.j(w.peek, id, { name: 'windows', labels: ['self-hosted', 'peek-auras-desktop'], created: w.now() - 60 * 60_000 });
    for (let n = together ? jobs : 1; n <= jobs; n++) w.pool.pass(w.sight(Array.from({ length: n }, (_, i) => job(7 + i))));
    return w.starts.length;
  };
  assert.equal(starts(21, undefined), 1, 'nobody busy: the VM has its own room, as before');
  assert.equal(starts(21, 0.7), 0, '70% of 32 is 22: one thread is left');
  assert.equal(starts(10, 0.7, 2), 2, 'a game that leaves room lets both work');
  assert.equal(starts(17, 0.7, 2), 1, 'room for one: the PC does not show the first yet');
  assert.equal(starts(17, 0.7, 2, true), 1, 'nor when both wait in the same look');
});

// #2858 (Dec 22): a job running through a restart was booked at 0.3 threads, from the samples after it alone; it had used 2.3.
for (const endsWhileDown of [false, true])
  test(`a job running when Citadel restarts is booked from all its samples, each once${endsWhileDown ? ', also when it ended while Citadel was down' : ''}`, () => {
    const db = new Store(':memory:');
    const owner = db.createUser({ name: 'Cara', login: 'cara', admin: true });
    const desk = db.createMachine('desk', '', 'Cara', owner.id).id;
    const fresh = () => new CiLoad(db, { jobs: () => [], hosts: () => [], mandate: async () => true });
    const store = books();
    let load = fresh();
    let w = poolWorld({ store });
    assert.equal(desk, w.desk.id);
    const running = () => w.sight([w.j(w.toc, 8, { name: 'check', status: 'in_progress', runner: 'pool-m1-l1-j8' })]);
    const reads: number[] = [];
    const add = (threads: number, gb: number) =>
      load.add(desk, { os: 'linux', host: 'DESK', cores: 16, cpu: 50, mem_total: 1, mem_free: 1, runners: [2, 1].map((slot) => ({ name: 'x', repo: '', dir: `/opt/citadel-pool/theory-of-crafting/slot-${slot}`, cpu: slot === 2 ? 100 : (threads / 16) * 100, mem: gb * 1024 ** 3 })) }, w.now());
    const look = (threads: number, gb: number) => {
      w.tick(30_000);
      add(threads, gb);
      w.desk.cpu = load.runnerThreads(desk, w.now());
      w.pool.pass(running());
    };
    add(12, 9); // the job before it in its slot
    w.tick(1000);
    w.pool.pass(running());
    for (const threads of [4, 5, 6]) look(threads, 3);

    load.stop();
    load = fresh();
    w = poolWorld({
      store,
      at: w.now(),
      samples: (since) => {
        reads.push(since);
        return load.runnerSamples(since);
      },
    });
    if (!endsWhileDown) for (const threads of [1, 1, 1]) look(threads, 1);
    w.tick(30_000);
    w.desk.cpu = [];
    w.pool.pass(w.sight([]));
    const row = store.rows.find((r) => r.job_id === 8)!;
    assert.deepEqual([row.cores, row.mem_gb], [6, 3]);
    assert.deepEqual(
      JSON.parse(row.trace!).map((s: number[]) => s[0]),
      endsWhileDown ? [4, 5, 6, 6] : [4, 5, 6, 1, 1, 1, 1],
    );
    assert.deepEqual(reads, [row.started_at], "read once, from the job's start");
    db.db.close();
  });

test("a learned size is the 90th percentile of its runs, rounded up to a whole thread; a Windows job's never under the spec's number, none over the most a machine lends (#2333)", () => {
  assert.equal(percentile([], 0.9), null);
  assert.equal(percentile([3, 1, 2], 0.9), 3);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 30], 0.9), 9, 'one outlier in ten runs is left out');
  assert.equal(learnedSize(4, [], 'linux'), 4);
  assert.equal(learnedSize(4, [13.2, 8], 'linux'), 14);
  assert.equal(learnedSize(4, [14.05], 'linux'), 14, 'a tenth over is noise');
  assert.equal(learnedSize(4, [1.5], 'linux'), 2, 'a light Linux kind shrinks');
  assert.equal(learnedSize(4, [0.05], null), 1, 'never under one thread');
  assert.equal(learnedSize(4, [1.5], 'windows'), 4, 'Windows misses short-lived processes: never under the spec');
  assert.equal(learnedSize(8, [20], 'linux'), 20, 'a heavy kind grows too');
  assert.equal(learnedSize(4, [30], 'linux', 16), 16, 'no more than any machine lending its scheme lets CI use');
  assert.equal(learnedSize(4, [30], 'linux', 2), 4, "a cap under the spec's number leaves the spec's number");
});

test("a CI job counts its profile's steady level, in tenths, the spec's number before any trace; a Windows job's under the spec too, none over the most a machine lends (#2672)", () => {
  assert.equal(sizeOfKind(4, null), 4, 'never traced: the spec size from its labels (rule 1)');
  assert.equal(sizeOfKind(4, 13.21), 13.3, 'rounded up to a tenth, not a whole thread (rule 11 gone on a PC)');
  assert.equal(sizeOfKind(4, 6.3), 6.3);
  assert.equal(sizeOfKind(4, 0.01), 0.1, 'never under a tenth of a thread');
  // Rule 5 gone on a PC: a Windows kind's profile is already corrected by its PC's measured factor, so a light one counts light.
  assert.equal(sizeOfKind(4, 1.5), 1.5, 'a light Windows kind counts 1.5, not the old floor of 4');
  assert.equal(sizeOfKind(8, 20), 20, 'a heavy kind grows');
  assert.equal(sizeOfKind(4, 30, 16), 16, 'no more than any machine lending its scheme lets CI use');
  assert.equal(sizeOfKind(4, 30, 2), 4, "a cap under the spec's number leaves the spec's number");
});

test('an old run over half again everything the five or more runs since it measured stops counting, so a kind that takes fewer workers shrinks though its new runs vary (#2406)', () => {
  // ToC's check, 2026-11-29: five runs on a quiet cara-desktop read 19.0 to 20.3 threads, so it counted 21 and by day,
  // with 19 or 20 of the PC's 25 free, never started. Cara picked "ToC uses fewer workers"; its runs since then, newest
  // first, as pool_jobs.cores has them. They vary 2.2 to 12.2, so no old run was ever twice all the newer ones (#2406's
  // first rule), and at 00:30 PST on Nov 30 it still asked for 20 threads and its ship got no CI verdict.
  const quiet = [20.0, 20.1, 20.3];
  const capped = [2.2, 6.1, 2.5, 12.2, 5.2, 4.8, 10.9];
  assert.equal(learnedSize(4, [...capped, ...quiet], 'linux'), 13, 'the capped runs alone: 12.2 is their 90th percentile');
  assert.equal(learnedSize(4, [...capped.slice(2), ...quiet, 20.0, 19.0], 'linux'), 13, 'from the fifth capped run on (16:14 PST, Nov 29)');
  assert.equal(learnedSize(4, [...capped.slice(3), ...quiet, 20.0, 19.0], 'linux'), 21, 'four lower runs are not enough yet');
  assert.equal(learnedSize(4, [1, 12, 12, 12, 12], 'linux'), 12, 'one low run alone (cancelled, or failed fast) moves nothing');
  assert.equal(learnedSize(4, [2, 2, 2, 2, 2, ...quiet], 'windows'), 4, "a Windows kind's floor still holds");
  // An old run a little over the newest three no longer waits five (#2569: three runs are enough for a step down of up to a
  // third), and a step up counts at once, as before.
  assert.equal(learnedSize(4, [10, 9, 11, 10, 9, 14], 'linux'), 11);
  assert.equal(learnedSize(4, [20, 8, 8, 8, 8, 8], 'linux'), 20);
  // Only the stale peak goes: the runs older than it that the newer ones bear out still count.
  assert.deepEqual(countedRuns([5, 6, 5, 6, 5, 20, 6]), [5, 6, 5, 6, 5, 6]);
});

test('a kind capped under its old name steps down within three runs, by at most a third; a cliff still waits five (#2569)', () => {
  // Cantrips' check, 2026-12-01: its uncapped runs, newest first as pool_jobs.cores has them, booked 15 threads. Capped to
  // 12 (Cantrips #34), its runs read about 11 to 12, and p90 over ten runs held 15 until the old ones aged out: ~9 runs.
  const old = [14, 13.5, 0.4, 12.6, 14.2];
  const capped = [11.6, 12.1, 11.3];
  // Uncapped it booked 15 by p90 over ten runs; now the 14.2 four back, a hair over every newer run, is a step down too.
  assert.equal(learnedSize(4, old, 'linux'), 14);
  assert.equal(learnedSize(4, [...capped.slice(2), ...old], 'linux'), 14, 'one capped run moves nothing');
  assert.equal(learnedSize(4, [...capped.slice(1), ...old], 'linux'), 14, 'nor two');
  assert.equal(learnedSize(4, [...capped, ...old], 'linux'), 12, 'three do');
  assert.deepEqual(countedRuns([...capped, ...old]), [...capped, 0.4], 'the old runs over every newer one go; one they bear out stays');
  // Three cancelled or failed-fast runs are not a step down: an old run over half again the newest three still waits five.
  assert.equal(learnedSize(4, [0.4, 0.5, 0.3, ...old], 'linux'), 15);
  assert.equal(learnedSize(4, [0.4, 0.5, 0.3, 8, ...old], 'linux'), 15, 'nor four, with a partly measured one');
  assert.equal(learnedSize(4, [0.4, 0.5, 0.3, 0.4, 0.4, ...old], 'linux'), 1, 'five do, as since #2406');
  // A step up counts at once.
  assert.equal(learnedSize(4, [14.2, ...capped, ...old], 'linux'), 15);
});

test("the books' measured runs: each kind's newest first, at most the number asked for, only those measured (#2333)", () => {
  const store = new Store(':memory:');
  const seen = (job_id: number, name: string) => ({ repo: 'o/toc', job_id, run_id: job_id, project_id: TOC, name, labels: '[]', size: 4, ship: 0, first_seen: NOW });
  store.poolLook({ seen: [1, 2, 3, 4].map((n) => seen(n, 'test')).concat([seen(5, 'lint')]), ran: [], placed: [], ended: [], at: NOW });
  store.poolLook({
    seen: [],
    ran: [],
    placed: [],
    ended: [
      { repo: 'o/toc', job_id: 1, cores: 10 },
      { repo: 'o/toc', job_id: 5, cores: 1.5 },
    ],
    at: NOW + 1,
  });
  store.poolLook({
    seen: [],
    ran: [],
    placed: [],
    ended: [
      { repo: 'o/toc', job_id: 2, cores: 12 },
      { repo: 'o/toc', job_id: 3 },
    ],
    at: NOW + 2,
  });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/toc', job_id: 4, cores: 14 }], at: NOW + 3 });
  assert.deepEqual(
    store.poolMeasured(2).map((r) => [r.name, r.cores]),
    [
      ['lint', 1.5],
      ['test', 14],
      ['test', 12],
    ],
  );
  // #2554: every kind ended since then, measured or not, with its newest labels; each machine's runner names cut of their numbers.
  store.poolLook({ seen: [{ ...seen(6, 'test'), labels: '["new"]' }], ran: [{ repo: 'o/toc', job_id: 6, runner: 'pool-m7-l2-j60', ran_on: 7, started_at: NOW + 4 }], placed: [], ended: [{ repo: 'o/toc', job_id: 6 }], at: NOW + 5 });
  store.poolLook({ seen: [], ran: [{ repo: 'o/toc', job_id: 3, runner: 'pool-m7-l2-j61', ran_on: 7, started_at: NOW + 4 }], placed: [], ended: [], at: NOW + 6 });
  const kinds = store.poolKinds(NOW + 2);
  assert.deepEqual(kinds.kinds.map((k) => [k.name, k.labels, k.ended_at]).sort(), [['test', '["new"]', NOW + 5]], 'lint ended before then; test is unmeasured now and keeps its newest labels');
  assert.deepEqual(
    kinds.ran.map((r) => [r.ran_on, r.runner]),
    [[7, 'pool-m7-l2-j']],
    'two runs on one slot are one row',
  );
  store.db.close();
});

// Replays (#2333; Cara's plan of 2026-11-28 14:50 PST: "replay today's overload first"). The samples are cara-desktop's
// runner agents' own, read from runner_load for 13:30-14:40 PST: each line is [at ms, os w|l, cores, cpu %, hv.total %,
// mem_free MiB, mem_total MiB, runners [dir, name, repo, cpu %]], keeping the runners that read 0.5% or more and the pool's
// slots. Peek's four Windows runners ran builds the whole hour and read under 0.5%: the agent can't see their child
// processes, so only the whole PC's CPU shows them. Citadel's tests.yml is the claude-coordinator runner in WSL; ToC's
// pool jobs are the theory-of-crafting slots; Cara's game is in Windows's own CPU.
const REPLAY = readFileSync(new URL('./fixtures/pool-replay/desktop-2026-11-28.jsonl', import.meta.url), 'utf8') // raw-read-ok: a checked-in fixture, written by no process
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as [number, 'w' | 'l', number, number, number | null, number, number, [string, string, string, number][]]);
const MiB = 2 ** 20;
const agentSample = ([, os, cores, cpu, hv, free, total, runners]: (typeof REPLAY)[number]) => ({
  host: 'DESKTOP-G248IJ8',
  os: os === 'w' ? 'windows' : 'linux',
  cores,
  cpu,
  mem_total: total * MiB,
  mem_free: free * MiB,
  hv: hv === null ? null : { total: hv, vms: {} },
  runners: runners.map(([dir, name, repo, c]) => ({ dir, name, repo, cpu: c, mem: 0 })),
});
const pst = (hms: string) => Date.parse(`2026-11-28T${hms}-08:00`);
/** Citadel's restarts that hour (deploys), from its journal: each started the pool and the load readings afresh. */
const BOOTS = ['13:35:07', '13:38:16', '13:53:33', '14:05:18', '14:13:11', '14:26:12'].map(pst);

function replayWorld() {
  const db = new Store(':memory:');
  const desk = db.createMachine('cara-desktop', '', 'Cara', db.createUser({ name: 'Cara', login: 'cara', admin: true }).id);
  const fresh = () => new CiLoad(db, { jobs: () => [], hosts: () => [], mandate: async () => true });
  return { db, desk: desk.id, fresh };
}

test("today's overload replayed: ToC's job waits for room on cara-desktop while the PC is full, after each restart too, and starts once the PC has room (#2333)", () => {
  const { db, desk, fresh } = replayWorld();
  const books_ = books();
  let load = fresh();
  // The fixture's PC counts as a test-box VM (session, no vm: false), so this pins the books-or-measure room where it stays
  // (#2672). It can't replay the model: the replay feeds only the PC's readings, not the job running on slot 1, and fits()
  // reads a runner's use with no job behind it as CI's, with nothing ahead of it.
  let w = poolWorld({ limit: 32, store: books_, at: pst('13:34:00') });
  let fed = 0;
  let boot = 0;
  const waits: string[] = [];
  let started: { at: number; pc: number } | null = null;
  for (let t = pst('13:34:00'); t <= pst('14:36:30') && !started; t += POOL.pollMs) {
    if (boot < BOOTS.length && t >= BOOTS[boot]) {
      // A restart: whatever the old server held is written (its exit flush), and a new pool and load start from the books.
      load.stop();
      load = fresh();
      w = poolWorld({ limit: 32, store: books_, at: t });
      boot++;
    }
    while (fed < REPLAY.length && REPLAY[fed][0] <= t) load.add(desk, agentSample(REPLAY[fed]), REPLAY[fed++][0]);
    w.tick(t - w.now());
    w.desk.cpu = load.runnerThreads(desk, t);
    w.desk.pc = load.pcThreads(desk, t, POOL.pcWindowMs);
    const v = w.pool.pass(w.sight([w.j(w.toc, 1, { name: 'check' })]));
    if (w.starts.length) started = { at: t, pc: v.machines[0].pc?.used ?? Number.NaN };
    else waits.push(v.line[0].why ?? `${v.machines[0].off}`);
  }
  load.stop();
  db.db.close();
  assert.ok(started, 'it starts once the PC has room');
  assert.ok(started.at > pst('14:28:00'), `it waited out the overload: started at ${new Date(started.at).toISOString()}`);
  assert.ok(started.pc <= 25, `its 4 threads, counted until a sample shows them, keep the PC within 80% of its 32: ${started.pc}`);
  assert.ok(waits.length > 200);
  assert.ok(
    waits.every((why) => /^room on cara-desktop: needs 4 threads, [0-3] free/.test(why)),
    [...new Set(waits)].join('\n'),
  );
});

test("a desktop job starts on the test VM's first quiet reading after the last one ended, not once a minute of its readings aged out (#2363)", () => {
  // citadel-test-vm (6 cores) on 2026-11-28, run 46225170699: `screen` ran on slot 1 until 23:36:28; e2e waited; the VM's
  // readings (whole-PC CPU %), every ~30.6 s, from the books. Its `starting` came at 23:37:37, on the second quiet one.
  const readings: [string, number][] = [
    ['23:35:24', 1.3],
    ['23:35:54', 1.1],
    ['23:36:25', 13.7],
    ['23:36:56', 2.0],
    ['23:37:26', 1.0],
    ['23:37:57', 1.2],
  ];
  const run = (cut: boolean) => {
    const { db, desk, fresh } = replayWorld();
    const load = fresh();
    const w = poolWorld({ limit: 6, at: pst('23:36:00') });
    w.desk.os = ['windows'];
    // Queued that minute, as it was: a job 3 minutes old would count a thread of the VM's own use as free (POOL.ownSlack).
    const desktop = (id: number, o: Partial<SeenJob> = {}) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'], created: pst('23:36:00'), ...o });
    let fed = 0;
    const look = (jobs: SeenJob[]) => {
      const t = w.now();
      while (fed < readings.length && pst(readings[fed][0]) <= t) load.add(desk, { host: 'VM', os: 'windows', cores: 6, cpu: readings[fed][1], mem_total: 8 * 2 ** 30, mem_free: 6 * 2 ** 30, hv: null, runners: [] }, pst(readings[fed++][0]));
      w.desk.pc = load.pcThreads(desk, t, POOL.pcWindowMs, true, cut ? w.pool.quietSince(w.desk.id) : 0);
      return w.pool.pass(w.sight(jobs));
    };
    look([desktop(1)]);
    assert.deepEqual(
      w.starts.map((x) => x.job),
      [1],
      '`screen` starts on a quiet VM',
    );
    w.answers[0]({ ok: true, output: '' });
    w.tick(15_000);
    look([desktop(1, { status: 'in_progress', runner: w.names[0] }), desktop(2)]);
    assert.equal(w.pool.quietSince(w.desk.id), 0, 'nothing is cut while a job runs there');
    // `screen` ends at 23:36:28: its agent says so, and GitHub's lists drop it.
    w.tick(pst('23:36:28') - w.now());
    w.pool.onSlot({ runner: w.names[0], event: 'ended' });
    let started: number | null = null;
    for (w.tick(2_000); w.now() <= pst('23:38:30') && started === null; w.tick(POOL.pollMs)) {
      look([desktop(2)]);
      if (w.starts.length > 1) started = w.now();
    }
    load.stop();
    db.db.close();
    assert.deepEqual(
      w.starts.map((x) => [x.job, x.slot]),
      [
        [1, 1],
        [2, 1],
      ],
      'e2e goes to the same warm slot',
    );
    return started!;
  };
  const before = run(false);
  const after = run(true);
  assert.ok(before >= pst('23:37:26'), `without the cut it waits for the 23:36:25 reading to age out: ${new Date(before).toISOString()}`);
  assert.ok(after >= pst('23:36:56') && after < pst('23:37:15'), `it starts on the first reading after the end, 23:36:56: ${new Date(after).toISOString()}`);
});

test("a game on a quiet PC, rebuilt: one or two small jobs run, and ToC's big job waits until the game lets it fit (#2333)", () => {
  const { db, desk, fresh } = replayWorld();
  const load = fresh();
  // ToC's check measured 13 threads over its runs (today's slots read 12.6 to 14.7 under it), its lint 1.6.
  const rows: PoolRow[] = [1, 2, 3].flatMap((n) => [
    { repo: 'caraminden/theory-of-crafting', job_id: 900 + n, run_id: 900 + n, project_id: TOC, name: 'check', labels: '[]', size: 4, ship: 0, first_seen: 0, placed_machine: null, placed_at: null, started_at: null, ended_at: n, cores: 13, mem_gb: null, ...traced(13) },
    { repo: 'caraminden/theory-of-crafting', job_id: 910 + n, run_id: 910 + n, project_id: TOC, name: 'lint', labels: '[]', size: 4, ship: 0, first_seen: 0, placed_machine: null, placed_at: null, started_at: null, ended_at: n, cores: 1.6, mem_gb: null, ...traced(1.6) },
  ]);
  const w = poolWorld({ limit: 32, store: books(rows) });
  // A PC lending CI, not a test VM: the model places on it.
  w.desk.vm = false;
  // Rebuilt, not read: no stored sample is known to be her game alone. Windowed (a full-screen game steps the PC back
  // whole, owner-busy's own rule), Windows at 40% of 32 threads, under owner-busy's
  // half-the-CPU line, WSL idle; the agent samples every 30 seconds.
  const game = (at: number, pct: number) => {
    load.add(desk, { host: 'DESKTOP-G248IJ8', os: 'windows', cores: 32, cpu: pct, mem_total: 192 * 1024 * MiB, mem_free: 100 * 1024 * MiB, hv: { total: pct, vms: {} }, runners: [] }, at);
    load.add(desk, { host: 'DESKTOP-G248IJ8', os: 'linux', cores: 24, cpu: 1, mem_total: 96 * 1024 * MiB, mem_free: 90 * 1024 * MiB, runners: [] }, at);
  };
  // A started job runs on its runner from the next look on, as GitHub then lists it. Each names a label of its own (the kit's
  // per-job label, #2522): with only the shared ones, GitHub could hand a lint's runner the check, so no lint would start.
  const own = (id: number) => ['self-hosted', 'theory-of-crafting-ci-linux', `job-${id}`];
  const jobs = () =>
    [w.j(w.toc, 1, { name: 'check', ship: true, labels: own(1) }), w.j(w.toc, 2, { name: 'lint', labels: own(2) }), w.j(w.toc, 3, { name: 'lint', labels: own(3) })].map((x) => {
      const s = w.starts.find((y) => y.job === x.id);
      return s ? { ...x, status: 'in_progress' as const, runner: `pool-m1-l${s.slot}-j${x.id}` } : x;
    });
  const look = (gamePct: number) => {
    // Each running lint adds its 1.6 threads (5% of the PC) to the PC's reading.
    const lints = w.starts.filter((s) => s.job !== 1).length;
    game(w.now(), gamePct + 5 * lints);
    w.desk.pc = load.pcThreads(desk, w.now(), POOL.pcWindowMs);
    w.desk.cpu = load.runnerThreads(desk, w.now());
    const out = w.pool.pass(w.sight(jobs()));
    w.tick(30_000);
    return out;
  };
  // Before its agent's first sample (a new PC, or an agent that stopped), it can't tell quiet from full: nothing starts.
  w.desk.pc = load.pcThreads(desk, w.now(), POOL.pcWindowMs);
  let v = w.pool.pass(w.sight(jobs()));
  assert.equal(w.starts.length, 0);
  assert.equal(v.machines[0].off, 'has sent no fresh load reading (its runner agent sends one every 30 seconds)');
  for (let n = 0; n < 8; n++) v = look(40);
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [2, 3],
    'the two lint jobs, 2 threads each',
  );
  assert.equal(v.line.find((x) => x.id === 1)!.size, 13);
  // The model's steady line (#2672): the PC reads 16 threads (the game's 12.8 and the lints' 3.2, which no runner sample
  // lists, so they read as her own), plus the lints' 3.2 and the check's 13 ahead, is 31.8, over 80% of 32.
  assert.match(v.line.find((x) => x.id === 1)!.why!, /^cara-desktop has no steady room for this check beside the 2 running \(steady use would be 31\.8 threads, over the share of 25\.6\)/);
  // She stops playing: the check fits.
  for (let n = 0; n < 3; n++) v = look(8);
  assert.equal(w.starts.at(-1)!.job, 1);
  load.stop();
  db.db.close();
});

test("a job bigger than the PC's share waits for all of the share, not for room it never leaves, and doesn't hold the machine for ever (#2333 review)", () => {
  // ToC's check measured 8 threads on an 8-thread PC: 80% of it is 6, so it could never find 8 free.
  const rows: PoolRow[] = [1, 2, 3].map((n) => ({
    repo: 'caraminden/theory-of-crafting',
    job_id: 900 + n,
    run_id: 900 + n,
    project_id: TOC,
    name: 'check',
    labels: '[]',
    size: 4,
    ship: 0,
    first_seen: 0,
    placed_machine: null,
    placed_at: null,
    started_at: null,
    ended_at: n,
    cores: 8,
    mem_gb: null,
    ...traced(8),
  }));
  const w = poolWorld({ store: books(rows) });
  // A PC lending CI, not a test VM: the model places on it.
  w.desk.vm = false;
  w.desk.pc = { threads: 8, used: 2 };
  let v = w.pool.pass(w.sight([w.j(w.toc, 1, { name: 'check' })]));
  assert.equal(w.starts.length, 0);
  assert.equal(v.line[0].size, 8);
  assert.match(v.line[0].why!, /^cara-desktop has no steady room for this check on top of the PC's own use \(steady use would be 8\.4 threads, over the share of 6\.4\)/);
  w.tick(POOL.pollMs);
  w.desk.pc = { threads: 8, used: 0 };
  v = w.pool.pass(w.sight([w.j(w.toc, 1, { name: 'check' })]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [1],
    'a quiet PC starts it',
  );
});

test("a machine's booked CI threads on one OS: what its owner's own use is reckoned without, another runner's by its sample (#2382)", () => {
  const w = poolWorld();
  w.pool.pass(w.sight([w.j(w.toc, 11)]));
  const os = w.starts[0].os as 'windows' | 'linux';
  const other = os === 'windows' ? 'linux' : 'windows';
  assert.equal(w.pool.bookedOn(1, os, []), 4, 'a runner starting, not on its job yet, is booked on its own OS');
  assert.equal(w.pool.bookedOn(1, other, []), 0);
  assert.equal(w.pool.bookedOn(2, os, []), 0, 'another machine has none');
  w.tick(POOL.pollMs);
  const name = `pool-m1-${os[0]}${w.starts[0].slot}-j11`;
  w.pool.pass(w.sight([w.j(w.toc, 11, { status: 'in_progress', runner: name }), w.j(w.peek, 1, { status: 'in_progress', runner: 'DESK-2' })]));
  const desk2 = (o: 'windows' | 'linux'): RunnerCpu => ({ os: o, repo: w.peek.toLowerCase(), name: 'DESK-2', dir: 'C:\\r2', threads: 0, at: w.now() });
  assert.equal(w.pool.bookedOn(1, os, []), 4, "the pool's runner on its job, by its name's OS; another runner no sample lists isn't counted");
  assert.equal(w.pool.bookedOn(1, 'windows', [desk2('windows')]), (os === 'windows' ? 4 : 0) + 4, "another runner's job, on the OS its sample lists it under, though it reads 0");
  assert.equal(w.pool.bookedOn(1, 'linux', [desk2('windows')]), os === 'linux' ? 4 : 0);
});

test('Done line (#2275, Cara: "run a few at a time while I am playing a game"): while a windowed game keeps her busy, the pool runs fewer CI jobs, not zero and not all', () => {
  const { db, desk, fresh } = replayWorld();
  const load = fresh();
  const lint = (n: number): PoolRow => ({
    repo: 'caraminden/theory-of-crafting',
    job_id: 910 + n,
    run_id: 910 + n,
    project_id: TOC,
    name: 'lint',
    labels: '[]',
    size: 4,
    ship: 0,
    first_seen: 0,
    placed_machine: null,
    placed_at: null,
    started_at: null,
    ended_at: n,
    cores: 1.6,
    mem_gb: null,
    ...traced(1.6),
  });
  const w = poolWorld({ limit: 32, store: books([1, 2, 3].map(lint)) });
  // A PC lending CI, not a test VM: the model places on it.
  w.desk.vm = false;
  // Rebuilt: a windowed game (no full-screen signal) at 55% of 32 threads, over owner-busy's half-the-CPU line; each
  // running lint adds its 1.6 threads (5%). The pool's passes feed the owner's busy watch, as server.ts does.
  const watch = new BusyWatch();
  const jobs = () =>
    [1, 2, 3, 4, 5].map((id) => {
      const x = w.j(w.toc, id, { name: 'lint' });
      const s = w.starts.find((y) => y.job === id);
      return s ? { ...x, status: 'in_progress' as const, runner: `pool-m1-l${s.slot}-j${id}` } : x;
    });
  let busy = null;
  // She has been playing for 2 minutes before ToC's lints queue: the busy spell has begun.
  for (let n = 0; n < 13; n++) {
    const pct = 55 + 5 * w.starts.length;
    load.add(desk, { host: 'DESKTOP-G248IJ8', os: 'windows', cores: 32, cpu: pct, mem_total: 192 * 1024 * MiB, mem_free: 100 * 1024 * MiB, hv: { total: pct, vms: {} }, runners: [] }, w.now());
    busy = watch.see({ now: w.now(), front: null, ownerCpu: pct, memFree: 100 * 1024 ** 3, memNeed: 4 * 1024 ** 3 }, 'Cara');
    w.desk.pc = load.pcThreads(desk, w.now(), POOL.pcWindowMs, true);
    // As server.ts's machines(): her use gives the machine its off words and its share.
    w.desk.off = offWords({ pause: null, busy });
    w.desk.share = busyShare({ pause: null, busy });
    if (n >= 5) w.pool.pass(w.sight(jobs()));
    w.tick(30_000);
  }
  assert.match(busy?.why ?? '', /^Cara's own programs are using \d+% of the CPU$/, 'the windowed game made her busy by its CPU alone');
  assert.equal(w.desk.share, 0.7);
  // 70% of 32 is 22.4: the game's 17.6 leaves the model's steady line room for three lints at 1.6, and their own load then fills it.
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [1, 2, 3],
    'three of the five lints: not zero, not all',
  );
  load.stop();
  db.db.close();
});

// Friends' PCs F5 (Cara, 2026-11-29, "job sizes that are measured, not guessed"): each kind's memory is measured like its threads.
const GIB = 1024 ** 3;
test("a run's trace says its memory counted shared memory once, and a kind's memory figure is never over its profile's (#2905)", () => {
  const w = poolWorld({ limit: 16 });
  const run = (id: number, gib: number, pss: boolean) => {
    const job = w.j(w.toc, id, { name: 'proof', status: 'in_progress', runner: `pool-m1-l1-j${id}` });
    w.tick(POOL.pollMs);
    w.pool.pass(w.sight([job]));
    for (let i = 0; i < POOL.measure.samples; i++) {
      w.tick(POOL.pollMs);
      w.desk.cpu = [{ ...slotCpu(w.now() - 1, 2), mem: gib * GIB, ...(pss ? { pss } : {}) }];
      w.pool.pass(w.sight([job]));
    }
    w.tick(POOL.pollMs);
    w.desk.cpu = [];
    w.pool.pass(w.sight([]));
    return JSON.parse(w.store.rows.find((r) => r.job_id === id)!.trace!).at(-1);
  };
  const measured = () => w.pool.pass(w.sight([w.j(w.toc, 99, { name: 'proof' })])).line[0].measured?.mem?.gb;
  // An old agent's 68 GB, summed: the books keep what it said, the figure is what the PC held.
  assert.deepEqual(run(11, 68, false), [2, 68]);
  assert.equal(measured(), 44.2);
  assert.deepEqual(run(12, 60, true), [2, 60, 1]);
  assert.equal(measured(), 60);
});

test("a job kind's memory size is the 90th percentile of its runs' peaks, kept in the books, shown on the line and read back after a restart; the gate uses it, else a GB a thread (friends' PCs F5)", () => {
  const w = poolWorld({ limit: 16 });
  const suite = (id: number, o = {}) => w.j(w.toc, id, { name: 'test', ...o });
  const run = (id: number, peaks: number[]) => {
    w.tick(POOL.pollMs);
    w.pool.pass(w.sight([suite(id, { status: 'in_progress', runner: `pool-m1-l1-j${id}` })]));
    for (const gib of peaks) {
      w.tick(POOL.pollMs);
      w.desk.cpu = [{ ...slotCpu(w.now() - 1, 2), mem: gib * GIB }];
      w.pool.pass(w.sight([suite(id, { status: 'in_progress', runner: `pool-m1-l1-j${id}` })]));
    }
    w.tick(POOL.pollMs);
    w.desk.cpu = [];
    return w.pool.pass(w.sight([]));
  };
  let v = w.pool.pass(w.sight([suite(11)]));
  assert.equal(memNeedGb(v.line[0]), 4, 'no run measured: a GB a thread of its size');
  run(11, [1.2, 3.14, 2]);
  assert.equal(w.store.rows.find((r) => r.job_id === 11)!.mem_gb, 3.1, "the run's peak, not its last sample");
  v = w.pool.pass(w.sight([suite(12)]));
  assert.deepEqual(v.line[0].measured?.mem, { gb: 3.1, runs: 1 });
  assert.equal(memNeedGb(v.line[0]), 3.1, 'measured: its own, whatever its threads');
  // Ten runs more: the 90th percentile of the last 10 (the first, 3.1, is the 11th and drops out).
  for (let i = 0; i < 10; i++) run(100 + i, Array(POOL.measure.samples).fill(i === 9 ? 9 : i + 1));
  v = w.pool.pass(w.sight([suite(12)]));
  assert.deepEqual(v.line[0].measured?.mem, { gb: 9, runs: 10 }, '1, 2, … 8, 9, 9: nearest rank 9 of 10');
  // A run whose samples carried no memory keeps what was measured and adds no run.
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([suite(13, { status: 'in_progress', runner: 'pool-m1-l1-j13' })]));
  w.tick(POOL.pollMs);
  w.desk.cpu = [slotCpu(w.now() - 1, 2)];
  w.pool.pass(w.sight([suite(13, { status: 'in_progress', runner: 'pool-m1-l1-j13' })]));
  w.tick(POOL.pollMs);
  w.desk.cpu = [];
  w.pool.pass(w.sight([]));
  assert.equal(w.store.rows.find((r) => r.job_id === 13)!.mem_gb, null);
  // After a restart the books give it again; a kind measured before memory was kept has none until a run has one.
  const again = poolWorld({ limit: 16, store: w.store });
  v = again.pool.pass(again.sight([again.j(again.toc, 14, { name: 'test' }), again.j(again.toc, 15, { name: 'lint' })]));
  assert.deepEqual(
    v.line.map((x) => [x.name, x.measured?.mem?.gb ?? null]),
    [
      ['test', 9],
      ['lint', null],
    ],
  );
});

test("the books keep a run's memory peak with its run, and each kind's last runs' peaks come back newest first (friends' PCs F5)", () => {
  const store = new Store(':memory:');
  const seen = (job_id: number) => ({ repo: 'o/toc', job_id, run_id: job_id, project_id: TOC, name: 'test', labels: '[]', size: 4, ship: 0, first_seen: NOW });
  store.poolLook({ seen: [1, 2, 3].map(seen), ran: [], placed: [], ended: [], at: NOW });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/toc', job_id: 1, cores: 4, mem_gb: 2.5 }], at: NOW + 1 });
  store.poolLook({
    seen: [],
    ran: [],
    placed: [],
    ended: [
      { repo: 'o/toc', job_id: 2, cores: 5 },
      { repo: 'o/toc', job_id: 3, cores: 6, mem_gb: 3 },
    ],
    at: NOW + 2,
  });
  assert.deepEqual(
    store.poolMeasured(5).map((r) => [r.cores, r.mem_gb]),
    [
      [6, 3],
      [5, null],
      [4, 2.5],
    ],
  );
});

// #2526 (Cara, 2026-11-30, picked "Fix it"): on Nov 30 ToC's first "flake" job ran 30 s (one 0.8-thread sample, a clean
// success), its kind's only run, so the three flakes seen next were booked at 1 thread each; one ran at 21.4 for 33 min.
test("a run too short to measure doesn't size its kind: ToC's 30-second flake left the next three at the spec's 4, not 1; a job using more than its booking is booked for what it uses; three traced runs size it by their profile (#2526, #2672)", () => {
  const w = poolWorld({ limit: 32 });
  const flake = (id: number, o = {}) => w.j(w.toc, id, { name: 'flake', ...o });
  const running = (id: number, slot: number) => flake(id, { status: 'in_progress', runner: `pool-m1-l${slot}-j${id}` });
  w.pool.pass(w.sight([flake(1)]));
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([running(1, 1)]));
  w.tick(30_000);
  w.desk.cpu = [slotCpu(w.now() - 1, 0.8)];
  w.pool.pass(w.sight([running(1, 1)]));
  // It ends; the three flakes of the next run are sized in the same look.
  w.tick(POOL.pollMs);
  w.desk.cpu = [];
  let v = w.pool.pass(w.sight([flake(2), flake(3), flake(4)]));
  assert.deepEqual(
    v.line.map((x) => x.size),
    [4, 4, 4],
    'booked at the spec, not the 1 thread its one short run read',
  );
  assert.equal(v.line[0].measured, null);
  assert.equal(w.store.rows.find((r) => r.job_id === 1)!.cores, null, 'one sample is no measure, so a restart reads none either');
  // One of them runs at 21.4 threads, the others light: its own booking grows to what it uses, so the light ones' room
  // isn't counted as free while it runs (booked 4 + 4 + 22, measured 25).
  w.tick(POOL.pollMs);
  const three = [running(2, 1), running(3, 2), running(4, 3)];
  w.pool.pass(w.sight(three));
  const sample = () => {
    w.tick(10 * MIN);
    w.desk.cpu = [slotCpu(w.now() - 1, 2.2, 1), slotCpu(w.now() - 1, 0.9, 2), slotCpu(w.now() - 1, 21.4, 3)];
    return w.pool.pass(w.sight(three));
  };
  v = sample();
  assert.deepEqual(
    v.machines[0].running.map((r) => r.size),
    [4, 4, 22],
  );
  assert.deepEqual([v.machines[0].booked, v.machines[0].measured, v.machines[0].used, v.machines[0].free], [30, 25, 30, 2]);
  // Runs sampled three times are traced: the three end, and from the next look the kind is sized by its profile (#2672)
  // on a PC; the fixture's PC has been a test-box VM until now, which keeps the old rules.
  sample();
  sample();
  w.desk.vm = false;
  w.tick(POOL.pollMs);
  w.desk.cpu = [];
  w.pool.pass(w.sight([flake(6)]));
  w.tick(POOL.pollMs);
  v = w.pool.pass(w.sight([flake(6)]));
  // Its steady level is the mean of its three runs' means (each run's first 10 minutes read 0, before its first sample),
  // shown to a tenth and booked rounded up to one; the 21.4-thread run's height is the burst line's to weigh, not its size.
  assert.deepEqual([v.line[0].size, v.line[0].measured], [5.7, { threads: 5.6, runs: 3 }]);
});

test("tonight's cara-desktop (#2536), on the model (#2672): three jobs whose booked sizes fill its CI limit while the whole PC idles don't hold the next one; their profiles do only when they fill it", () => {
  // A 16-thread PC lending CI 12: three 4-thread jobs book all 12, and the whole PC reads 2 threads (Cara, 2026-11-30 17:47
  // PST: Task Manager at 12% while the pool said "needs 17 threads, 0 free"). Rule 16 reclaimed the idle books after a
  // wait; the model reads the kind's profile (0.3 threads throughout) and starts the fourth at once.
  const world = (threads: number) => {
    const w = poolWorld({
      limit: 12,
      store: books([1, 2, 3].map((n) => ({ repo: 'caraminden/theory-of-crafting', job_id: 900 + n, run_id: 900 + n, project_id: TOC, name: 'test', labels: '[]', size: 4, ship: 0, first_seen: 0, placed_machine: null, placed_at: null, started_at: null, ended_at: n, cores: threads, mem_gb: null, ...traced(threads) }))),
    });
    w.desk.vm = false;
    w.desk.pc = { threads: 16, used: 0 };
    const queued = (id: number) => w.j(w.toc, id, { name: 'test', labels: ['self-hosted', 'theory-of-crafting-ci-linux', `job-${id}`] });
    w.pool.pass(w.sight([queued(1), queued(2), queued(3)]));
    const running = w.starts.map((s) => ({ ...queued(s.job), status: 'in_progress' as const, runner: `pool-m1-l${s.slot}-j${s.job}` }));
    w.tick(POOL.pollMs);
    w.desk.cpu = w.starts.map((s) => slotCpu(w.now() - 1, threads, s.slot));
    w.desk.pc = { threads: 16, used: 2 };
    const v = w.pool.pass(w.sight([...running, queued(4)]));
    return { w, v };
  };
  const light = world(0.3);
  assert.deepEqual(
    light.w.starts.map((s) => s.job),
    [1, 2, 3, 4],
    'booked 4 each by the old rules, measured 0.3: the fourth starts on the first look, with no reclaim wait',
  );
  // The same three jobs whose profile is their whole 4 threads fill the limit, so the fourth waits in the model's words.
  const heavy = world(4);
  assert.deepEqual(
    heavy.w.starts.map((s) => s.job),
    [1, 2, 3],
  );
  assert.match(heavy.v.line[0].why!, /^cara-desktop has no steady room for this test beside the 3 running \(steady use would be 16 threads, over the share of 12\.8\)/);
});

test('a test-box VM keeps the old rules: a kind booked there at its runs\' 90th percentile, a desktop job sized by it anywhere, and a kind with no trace still shows its runs and memory (#2672: "Test VMs stay as they are")', () => {
  const run = (job: number, name: string, trace: boolean) => ({
    repo: 'caraminden/theory-of-crafting',
    job_id: job,
    run_id: job,
    project_id: TOC,
    name,
    labels: '[]',
    size: 4,
    ship: 0,
    first_seen: 0,
    placed_machine: null,
    placed_at: null,
    started_at: null,
    ended_at: job,
    cores: 7,
    mem_gb: 2.5,
    ...(trace ? traced(3) : { runner: 'pool-m1-l1-j1', ran_on: 1, trace: null }),
  });
  const w = poolWorld({ limit: 16, store: books([1, 2, 3].flatMap((n) => [run(900 + n, 'test', true), run(910 + n, 'game', false)])) });
  // The fixture's PC is a test-box VM (session, no vm: false): the model never places there.
  const test = (o = {}) => w.j(w.toc, 11, { name: 'test', ...o });
  let v = w.pool.pass(w.sight([test()]));
  assert.deepEqual([v.line[0].size, v.line[0].measured], [7, { threads: 3, runs: 3, mem: { gb: 2.5, runs: 3 } }], "the line says what it books on the VM; measured, its profile's steady level");
  assert.equal(w.starts.at(-1)!.job, 11);
  // A second waits there for the room it books, and its line says that size, as its why does.
  w.desk.cpu = [slotCpu(w.now() - 1, 12)];
  w.tick(POOL.pollMs);
  v = w.pool.pass(w.sight([test({ status: 'in_progress', runner: 'pool-m1-l1-j11' }), w.j(w.toc, 15, { name: 'test' })]));
  const waits = v.line.find((l) => l.id === 15)!;
  assert.match(waits.why!, /needs 7 threads/);
  assert.equal(waits.size, 7);
  assert.equal(w.store.rows.find((r) => r.job_id === 11)!.size, 7, "the VM books its runs' 90th percentile, as before #2672");
  // A desktop job of a kind never traced: its learned size, and its runs and memory, read from the runs alone.
  w.tick(POOL.pollMs);
  v = w.pool.pass(w.sight([test({ status: 'in_progress', runner: 'pool-m1-l1-j11' }), w.j(w.toc, 12, { name: 'game', labels: ['self-hosted', 'theory-of-crafting-desktop'] })]));
  const game = v.line.find((l) => l.id === 12)!;
  assert.deepEqual([game.size, game.measured], [7, { threads: 7, runs: 3, mem: { gb: 2.5, runs: 3 } }]);
});
