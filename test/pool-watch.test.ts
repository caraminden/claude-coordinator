// The profile model watching the pool (#2542): the model's answer beside the pool's, written only when one moves.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROFILE, SHORT } from '../src/job-profile.ts';
import { judge, kindOf, kwinReadings, type PoolWould, PoolWatch, profilesOf, type TraceRow } from '../src/pool-watch.ts';
import { POOL, type PoolLineJob, type PoolMachineView, type PoolPc, type PoolView } from '../src/runner-pool.ts';

const NOW = PROFILE.winFrom + 86_400_000;
const PEEK = 5;
const REPO = 'o/peek';
// Peek's build on a Linux slot: a 10-thread burst at its steps 2 and 3, else 1 (steady 2.8).
const BUILD = JSON.stringify([1, 1, 10, 10, 1, 1, 1, 1, 1, 1].map((t) => [t, null]));
const traces: TraceRow[] = [{ repo: REPO, name: 'build', runner: 'pool-m7-l1-1-0', ran_on: 7, trace: BUILD }];

const pc = (o: Partial<PoolPc> = {}): PoolPc => ({ id: 7, name: 'cara-desktop', priority: null, os: ['windows', 'linux'], session: false, schemes: [PEEK], limit: 32, off: null, hosts: ['DESK'], pc: { threads: 32, used: 10 }, cpu: [], ...o });
const lineJob = (id: number, o: Partial<PoolLineJob> = {}): PoolLineJob => ({
  repo: REPO,
  scheme: PEEK,
  id,
  run: 1,
  name: 'build',
  labels: ['self-hosted', 'peek-ci-linux'],
  ship: false,
  since: NOW,
  size: 4,
  measured: null,
  place: 1,
  step: 0,
  machine: null,
  why: 'needs 4 threads, 0 free',
  pool: true,
  starting: false,
  ...o,
});
const machineView = (running: PoolMachineView['running'] = []): PoolMachineView => ({ id: 7, name: 'cara-desktop', limit: 32, used: 0, booked: 0, measured: null, free: 32, pc: null, off: null, disk: null, use: null, running });
const view = (line: PoolLineJob[], running: PoolMachineView['running'] = [], at = NOW): PoolView => ({ at, line, machines: [machineView(running)], watching: false });
const facts = { scheme: () => ({ name: 'Peek', rust: false }), profiles: profilesOf(traces, new Map()), kwin: new Map<number, number>() };

test('judge: the line in order, each start the model would make counted for the jobs after it', () => {
  const rows = judge(view([lineJob(1), lineJob(2)]), [pc()], facts, NOW);
  assert.deepEqual(
    rows.map((r) => [r.job_id, r.pool, r.would]),
    [
      [1, null, 7],
      [2, null, null],
    ],
    'the second build would start beside the first: their bursts line up, so it waits',
  );
  assert.match(rows[0].why, /^cara-desktop: fits: steady 12\.8 of 25\.6 threads/);
  assert.match(rows[1].why, /^waits: nearest cara-desktop: 200 of 200 draws pass 90%/);
  assert.equal(rows[1].pool_why, 'needs 4 threads, 0 free');
});

test('judge: a running job past its burst leaves room; a job the pool is starting is judged without itself', () => {
  const past = [{ repo: REPO, scheme: PEEK, name: 'build', size: 4, measured: null, since: NOW - 4 * PROFILE.stepMs, pool: true, starting: false, runner: 'pool-m7-l1-1-0' }];
  assert.equal(judge(view([lineJob(2)], past), [pc()], facts, NOW)[0].would, 7);
  // The same build before its burst (its runner's OS read for its profile) leaves none: their bursts would meet.
  assert.equal(judge(view([lineJob(2)], [{ ...past[0], since: NOW - PROFILE.stepMs }]), [pc()], facts, NOW)[0].would, null);
  const starting = [{ repo: REPO, scheme: PEEK, name: 'build', size: 4, measured: null, since: NOW, pool: true, starting: true }];
  const [r] = judge(view([lineJob(3, { starting: true, machine: 'cara-desktop', place: 0, why: null })], starting), [pc()], facts, NOW);
  assert.deepEqual([r.pool, r.would, r.pool_why], [7, 7, null]);
  // Started in an earlier look and not yet taken: its answer was written then; it is one of the jobs there now.
  const earlier = [{ ...starting[0], since: NOW - 15_000 }];
  assert.deepEqual(judge(view([lineJob(3, { starting: true, machine: 'cara-desktop', place: 0, why: null })], earlier), [pc()], facts, NOW), []);
});

test("judge: a short kind's jobs past 105 s count at their spec, not their small booking (#2819)", () => {
  const ended = Array.from({ length: SHORT.runs }, (_, i) => ({ repo: REPO, name: 'plan', runner: 'pool-m7-l1-1-0', ran_on: 7, trace: null, cores: null, mem_gb: null, started_at: NOW - (i + 2) * 600_000, ended_at: NOW - (i + 2) * 600_000 + 28_000 }));
  const short = { ...facts, profiles: profilesOf([], new Map(), ended), spec: () => 4 };
  // Six of them beside the owner's 10 threads: 16 of 25.6 at a thread each, 34 at 4.
  const would = (since: number) => {
    const six = [1, 2, 3, 4, 5, 6].map((n) => ({ repo: REPO, scheme: PEEK, name: 'plan', size: 1, measured: null, since, pool: true, starting: false, runner: `pool-m7-l${n}-1-0` }));
    return judge(view([lineJob(9, { name: 'never' })], six), [pc()], short, NOW)[0].would;
  };
  assert.deepEqual([would(NOW - 30_000), would(NOW - 120_000)], [7, null]);
});

test("judge: two builds the pool starts in one look are judged from before its starts, the model's own first start counted for the second", () => {
  const two = [1, 2].map(() => ({ repo: REPO, scheme: PEEK, name: 'build', size: 4, measured: null, since: NOW, pool: true, starting: true }));
  const rows = judge(view([lineJob(1, { starting: true, machine: 'cara-desktop', place: 0, why: null }), lineJob(2, { starting: true, machine: 'cara-desktop', place: 0, why: null })], two), [pc()], facts, NOW);
  assert.deepEqual(
    rows.map((r) => [r.job_id, r.pool, r.would]),
    [
      [1, 7, 7],
      [2, 7, null],
    ],
  );
});

test('judge: only plain jobs on PCs that lend the scheme CI and run their OS', () => {
  const desktopJob = lineJob(4, { labels: ['self-hosted', 'peek-desktop'] });
  const winJob = lineJob(5, { labels: ['self-hosted', 'peek-ci'] });
  assert.deepEqual(judge(view([desktopJob]), [pc()], facts, NOW), [], 'desktop jobs are the pool alone');
  assert.equal(judge(view([winJob]), [pc({ os: ['linux'] })], facts, NOW)[0].why, 'waits: no PC lends it CI now');
  assert.equal(judge(view([lineJob(6)]), [pc({ off: 'is paused' })], facts, NOW)[0].would, null);
  assert.equal(judge(view([lineJob(6)]), [pc({ vm: true })], facts, NOW)[0].why, 'waits: no PC lends it CI now');
  assert.equal(judge(view([lineJob(6)]), [pc({ pc: null })], facts, NOW)[0].why, 'waits: no PC lends it CI now');
  assert.equal(judge(view([lineJob(6)]), [pc({ disk: { free: 5 * 1024 ** 3, used_gb: null, cap_gb: null } })], facts, NOW)[0].why, 'waits: no PC lends it CI now', 'the pool starts nothing on a PC low on disk');
});

test("judge: the PC's own use is its CPU less what its runners read, a Windows slot's reading corrected", () => {
  const cpu = [{ os: 'windows' as const, repo: REPO, name: 'r', dir: 'peek/slot-1', threads: 10, at: NOW }];
  // 30 used, 10 of it a Windows slot read as 10 and corrected to 15: own use is 15, plus 2.8 for the build.
  const [r] = judge(view([lineJob(1)]), [pc({ pc: { threads: 32, used: 30 }, cpu })], { ...facts, kwin: new Map([[7, 1.5]]) }, NOW);
  assert.equal(r.steady, 17.8);
});

test("profilesOf: a kind a repo, job and OS; a Windows run's trace times the correction of the PC it ran on, a Linux one's as read", () => {
  const rows: TraceRow[] = [
    { repo: 'O/Peek', name: 'build', runner: 'pool-m7-w1-1-0', ran_on: 7, trace: '[[10,null]]' },
    { repo: REPO, name: 'build', runner: 'pool-m7-l1-1-0', ran_on: 7, trace: '[[10,null]]' },
    { repo: REPO, name: 'build', runner: 'gh-runner-1', ran_on: null, trace: '[[30,null]]' },
    { repo: REPO, name: 'lint', runner: 'pool-m7-l1-2-0', ran_on: 7, trace: 'not json' },
  ];
  const p = profilesOf(rows, new Map([[7, 1.5]]));
  assert.deepEqual(p.get(`${REPO}\0build\0windows`)!.runs, [[15]]);
  assert.deepEqual(p.get(`${REPO}\0build\0linux`)!.runs, [[10]], "a run on no pool runner is no OS's");
  assert.equal(p.has(`${REPO}\0lint\0linux`), false);
});

test("judge: a kind never traced on the job's OS counts at its labels' spec size, not the size the pool learned", () => {
  // Peek's build is traced on Linux only: its Windows job, which the pool counts as 15, counts at the spec size.
  const [win] = judge(view([lineJob(1, { labels: ['self-hosted', 'peek-ci'], size: 15 })]), [pc()], facts, NOW);
  assert.equal(win.steady, 10 + POOL.sizes.ci);
  // A running job with no profile counts at the spec size the watcher saw in line, else the size the pool counts it as.
  const running = [{ repo: REPO, scheme: PEEK, name: 'lint', size: 15, measured: null, since: NOW - 60_000, pool: true, starting: false, runner: 'pool-m7-l1-2-0' }];
  assert.equal(judge(view([lineJob(2)], running), [pc()], facts, NOW)[0].steady, 10 + 15 + 2.8);
  assert.equal(judge(view([lineJob(2)], running), [pc()], { ...facts, spec: () => 4 }, NOW)[0].steady, 10 + 4 + 2.8);
});

test("kwinReadings: each Windows reading with its slots and the nearest WSL reading's, none before Nov 30", () => {
  const row = (at: number, os: string, cpu: number, slots: number[]) => ({ machine_id: 7, at, data: JSON.stringify({ os, cores: 10, cpu, hv: null, runners: slots.map((c) => ({ cpu: c })) }) });
  const r = kwinReadings([row(PROFILE.winFrom - 1, 'windows', 50, [10]), row(NOW, 'windows', 50, [20, 10]), row(NOW + 10_000, 'linux', 30, [20]), row(NOW + 60_000, 'windows', 10, [])]);
  assert.deepEqual(r.get(7), [
    { used: 5, windows: 3, linux: 2, threads: 10 },
    { used: 1, windows: 0, linux: 0, threads: 10 },
  ]);
});

test('PoolWatch: a row when a pair of answers moves, none while they hold, and none after the pool started the job', () => {
  const saved: PoolWould[] = [];
  let now = NOW;
  const w = new PoolWatch({ store: { poolTraces: () => traces, poolWouldSave: (r) => saved.push(...r), runnerLoadSince: () => [] }, scheme: () => ({ name: 'Peek', rust: false }), now: () => now, log: () => {} });
  w.tick(view([lineJob(1)]), [pc({ pc: { threads: 32, used: 30 } })]);
  now += 15_000;
  w.tick(view([lineJob(1)]), [pc({ pc: { threads: 32, used: 30 } })]);
  now += 15_000;
  w.tick(view([lineJob(1)]), [pc()]);
  now += 15_000;
  const starting = [{ repo: REPO, scheme: PEEK, name: 'build', size: 4, measured: null, since: now, pool: true, starting: true }];
  w.tick(view([lineJob(1, { starting: true, machine: 'cara-desktop', why: null })], starting, now), [pc()]);
  now += 15_000;
  w.tick(view([lineJob(1, { starting: true, machine: 'cara-desktop', why: null })], starting, now), [pc({ pc: { threads: 32, used: 30 } })]);
  assert.deepEqual(
    saved.map((r) => [r.at - NOW, r.pool, r.would]),
    [
      [0, null, null],
      [30_000, null, 7],
      [45_000, 7, 7],
    ],
  );
});

test('PoolWatch: rows a write lost are written again at the next look', () => {
  const saved: PoolWould[] = [];
  let fail = true;
  const save = (r: PoolWould[]) => {
    if (fail) throw new Error('database is locked');
    saved.push(...r);
  };
  const lines: string[] = [];
  const w = new PoolWatch({ store: { poolTraces: () => traces, poolWouldSave: save, runnerLoadSince: () => [] }, scheme: () => ({ name: 'Peek', rust: false }), now: () => NOW, log: (l) => lines.push(l) });
  w.tick(view([lineJob(1)]), [pc()]);
  fail = false;
  w.tick(view([lineJob(1)]), [pc()]);
  assert.deepEqual(
    saved.map((r) => [r.job_id, r.would]),
    [[1, 7]],
  );
  assert.deepEqual(lines, ['[pool watch] database is locked']);
});

test('PoolWatch: trouble is one log line, said once, and no throw', () => {
  const lines: string[] = [];
  const w = new PoolWatch({
    store: {
      poolTraces: () => {
        throw new Error('no table');
      },
      poolWouldSave: () => {},
      runnerLoadSince: () => [],
    },
    scheme: () => null,
    now: () => NOW,
    log: (l) => lines.push(l),
  });
  assert.deepEqual(w.tick(view([]), []), []);
  w.tick(view([]), []);
  assert.deepEqual(lines, ['[pool watch] no table']);
});

test("profilesOf: a PC with PROFILE.ownRuns of a kind's traces gets the kind from them alone; the pool-wide one is the newest of all (#2671)", () => {
  const row = (on: number, at: number, t: number): TraceRow => ({ repo: REPO, name: 'build', runner: `pool-m${on}-l1-${at}-0`, ran_on: on, ended_at: at, trace: `[[${t},null]]` });
  const rows = [row(7, 1, 12), row(7, 2, 12), row(7, 3, 12), row(2, 4, 3), row(2, 5, 3), row(2, 6, 3), row(4, 7, 20)];
  const p = profilesOf(rows, new Map())!.get(`${REPO}\0build\0linux`)!;
  assert.deepEqual(p.runs[0], [20], 'newest first across PCs, by when each ended');
  assert.deepEqual([p.on?.get(7)?.steady, p.on?.get(2)?.steady, p.on?.has(4)], [12, 3, false], 'machine 4 has one run: the pool-wide profile');
  assert.equal(p.runs.length, 7);
});

test("an old Linux reading over 25 GB, each process's shared memory added up, counts at what the PC really held; a marked one and a Windows one count whole (#2905)", () => {
  const row = (runner: string, trace: string) => ({ repo: 'Cara/Citadel', name: 'proof', runner, ran_on: 7, trace });
  const mem = (runner: string, ...traces: string[]) =>
    profilesOf(
      traces.map((t) => row(runner, t)),
      new Map(),
    ).get(kindOf('Cara/Citadel', 'proof', runner.includes('-l') ? 'linux' : 'windows'))!.memGb!;
  // The proof's peak of Dec 23: 68.61 GB summed, while all of WSL held 43.2 GB at the nearest sample's 73.7.
  const booked = mem('pool-m7-l1-j1', '[[4,68.61]]', '[[4,10.36]]');
  assert.ok(booked > 43.2 && booked < 45, String(booked));
  // Old readings up to 25 GB were near what was held, so they stand, and a higher old reading never counts for less than a lower one.
  assert.equal(mem('pool-m7-l1-j1', '[[4,24.29]]'), 24.29);
  assert.equal(mem('pool-m7-l1-j1', '[[4,26]]'), 25);
  // The new agent's readings are what is held.
  assert.equal(mem('pool-m7-l1-j1', '[[4,60,1]]', '[[4,68.61]]'), 60);
  assert.equal(mem('pool-m7-w1-j1', '[[4,68.61]]'), 68.61);
});
