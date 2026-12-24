// The profile model (#2542): traces from samples, profiles, the Windows correction, and fits()'s two lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FitPlace, fits, type Profile, PROFILE, parseTrace, profileOf, type Step, traceOf, windowsFactor } from '../src/job-profile.ts';

const S = PROFILE.stepMs;
const T0 = 1_000_000_000_000;
const steps = (xs: number[]): Step[] => xs.map((x) => [x, null]);
// A build: quiet, a 10-thread burst at steps 2 and 3, quiet again. Steady (mean) 2.8.
const BUILD = profileOf([steps([1, 1, 10, 10, 1, 1, 1, 1, 1, 1])])!;
// A 32-thread PC with 10 threads of its owner's own use: the share is 25.6, the burst line 28.8.
const pc = (o: Partial<FitPlace> = {}): FitPlace => ({ threads: 32, share: 0.8, used: 10, ci: 0, now: T0, ...o });
const job = (profile: Profile | null, spec = 4) => ({ profile, spec });
const running = (stepsIn: number, profile: Profile | null = BUILD) => ({ profile, spec: 4, startedAt: T0 - stepsIn * S });

test('traceOf: one step per 30 s, the most of its samples, a step with none carrying the one before; under 3 samples none', () => {
  const t = traceOf(T0, T0 + 4 * S, [
    { at: T0 + 30_000, threads: 2, mem: 2 * 1024 ** 3 },
    { at: T0 + 40_000, threads: 5 },
    { at: T0 + 100_000, threads: 3.333, mem: 1024 ** 3 },
  ]);
  assert.deepEqual(t, [
    [2, 2],
    [5, 2],
    [5, 2],
    [3.33, 1],
  ]);
  assert.equal(traceOf(T0, T0 + 4 * S, [{ at: T0 + 30_000, threads: 2 }]), null);
});

test('a step whose memory counted shared memory once says so, through the books and back (#2905)', () => {
  const GB = 1024 ** 3;
  const t = traceOf(T0, T0 + 3 * S, [
    { at: T0 + 30_000, threads: 2, mem: 40 * GB, pss: true },
    { at: T0 + 50_000, threads: 2, mem: 9 * GB, pss: true },
    { at: T0 + 55_000, threads: 2, mem: 12 * GB },
  ]);
  // The last step carries the one before; a step whose highest is an old summed reading isn't marked.
  assert.deepEqual(t, [
    [2, 40, 1],
    [2, 12],
    [2, 12],
  ]);
  assert.deepEqual(parseTrace(JSON.stringify(t)), t);
});

test('parseTrace reads what the books keep and refuses what is not a trace', () => {
  assert.deepEqual(parseTrace('[[1.5,2],[3,null]]'), [
    [1.5, 2],
    [3, null],
  ]);
  for (const bad of [null, '', 'x', '[]', '{"a":1}', '[["a",1]]']) assert.equal(parseTrace(bad), null, String(bad));
});

test('profileOf: the steady level, the peak, how long and when bursts come, its last 10 runs only, a PC correction applied', () => {
  assert.equal(BUILD.steady, 2.8);
  assert.equal(BUILD.peak, 10);
  assert.equal(BUILD.burstSec, 60);
  assert.equal(BUILD.burstAt, 60);
  const many = Array.from({ length: 12 }, (_, i) => steps([i]));
  assert.equal(profileOf(many)!.runs.length, 10);
  assert.equal(profileOf(many)!.peak, 9);
  assert.equal(profileOf([steps([2, 4])], 1.5)!.peak, 6);
  assert.equal(profileOf([]), null);
});

test('windowsFactor: the PC above its quiet level over its Windows slots, the median, held between 1 and 2', () => {
  // Quiet at 3 threads; with 10 threads read in Windows slots the PC is 17: a factor of 1.4.
  const r = [
    { used: 3, windows: 0, linux: 0 },
    { used: 3, windows: 0.2, linux: 0 },
    { used: 17, windows: 10, linux: 0 },
    { used: 17, windows: 10, linux: 0 },
    { used: 8, windows: 1, linux: 0 }, // under 2 threads: not read
  ];
  assert.equal(windowsFactor(r), 1.4);
  // WSL's own slots are taken off the PC's use first.
  assert.equal(windowsFactor([...r.slice(0, 2), { used: 21, windows: 10, linux: 4 }]), 1.4);
  assert.equal(windowsFactor([{ used: 40, windows: 4, linux: 0 }]), 2);
  assert.equal(windowsFactor([{ used: 1, windows: 4, linux: 0 }]), 1);
  assert.equal(windowsFactor([]), 1);
});

test('fits: a job past its burst frees its room; a job before its burst does not', () => {
  // Past (step 4): its burst is over, the new build's comes alone: 10 + 1 + 10 = 21.
  const past = fits(pc(), [running(4)], job(BUILD));
  assert.equal(past.ok, true, past.why);
  assert.equal(past.risk, 0);
  // Before (step 1): its burst at the next two steps meets the new one's at step 2: 10 + 10 + 10 = 30, over 28.8.
  const before = fits(pc(), [running(1)], job(BUILD));
  assert.equal(before.ok, false);
  assert.equal(before.risk, 1);
  assert.match(before.why, /200 of 200 draws pass 90% \(28\.8 threads\) in the next 8 min/);
  // The steady line alone would have let it start: 10 + the running build's rest over the 16-step horizon (27 / 16, levelAt)
  // + the new one's 2.8.
  assert.equal(before.steady, 14.49);
});

test('fits: two jobs started together line up their bursts', () => {
  assert.equal(fits(pc(), [running(0)], job(BUILD)).ok, false);
  assert.equal(fits(pc(), [running(2)], job(BUILD)).ok, true);
});

test('fits: a kind never measured counts at its spec size, flat, on both lines', () => {
  const f = fits(pc(), [], job(null, 8));
  assert.equal(f.steady, 18);
  assert.equal(f.ok, true);
  // 10 own + 16 + 4 = 30: over the share on the steady line.
  const g = fits(pc(), [running(0, null)], job(null, 16));
  assert.equal(g.ok, false);
  assert.match(g.why, /steady use would be 30 threads, over the share of 25\.6/);
});

test('fits: a job bigger than the share counts as the share', () => {
  const big = profileOf([steps([40, 40, 40])])!;
  const f = fits(pc({ used: 0 }), [], job(big));
  assert.equal(f.steady, 25.6);
  assert.equal(f.ok, true, f.why);
  assert.equal(fits(pc({ used: 0 }), [], job(null, 30)).ok, true);
});

test('fits: in the draws a burst bigger than the room the share leaves fills that room, no more', () => {
  // Steady 6.75, bursting to 40: 10 own + 6.75 holds the steady line; its burst counts as 15.6, the room past 10 own: 25.6 of 28.8.
  const spike = profileOf([steps([2, 40, 2, 2, 2, 2, 2, 2])])!;
  const f = fits(pc(), [], job(spike));
  assert.deepEqual([f.ok, f.steady, f.risk], [true, 16.75, 0], f.why);
  // Beside a running build mid-burst there is no room past it: 10 own + 15.6 + 10 > 28.8.
  assert.equal(fits(pc(), [running(1)], job(spike)).ok, false);
});

test("fits: the owner's CI limit bounds CI's steady use", () => {
  const f = fits(pc({ limit: 4 }), [running(4)], job(BUILD));
  assert.equal(f.ok, false);
  assert.match(f.why, /over the owner's CI limit of 4/);
});

test('fits: own use is the PC less what CI reads now', () => {
  // 20 used with 10 of it CI's: own use is 10. The running build ends inside the 16-step horizon, so it counts its last 6
  // steps (6 threads) spread over it (levelAt); the new one its steady 2.8: 10 + 0.38 + 2.8.
  assert.equal(fits(pc({ used: 20, ci: 10 }), [running(4)], job(BUILD)).steady, 13.18);
});

test('fits: draws take a seed, so an uncertain answer is exact', () => {
  // Half their runs burst to 20 at step 1. Two started together on a PC with 10 own: only when both draw the burst (1 in 4)
  // does it pass 28.8 (10 + 15.6 + 15.6, each at most the room past own use); one burst alone is 10 + 15.6 + 1.
  const mixed = profileOf([steps([1, 20, 1]), steps([1, 1, 1])])!;
  const together = [{ profile: mixed, spec: 4, startedAt: T0 }];
  const a = fits(pc(), together, job(mixed), { seed: 7 });
  assert.deepEqual(fits(pc(), together, job(mixed), { seed: 7 }), a);
  assert.ok(a.risk > 0.15 && a.risk < 0.35, String(a.risk));
  assert.equal(a.ok, false);
  assert.equal(fits(pc(), together, job(mixed), { seed: 7, risk: 0.4 }).ok, true);
});

// Memory (#2544): a kind's run peaks, as profileOf reads them from its traces.
const memKind = (gb: number): Profile =>
  profileOf([
    [
      [1, gb],
      [1, gb],
      [1, gb],
    ],
  ])!;
// caras-laptop: 16 threads, 31.5 GB. CI may plan into 27.5 GB of it (the floor is 4 GB, more than a tenth).
const laptop = (o: Partial<FitPlace> = {}): FitPlace => ({ threads: 16, share: 0.8, used: 2, ci: 2, now: T0, mem: { total: 31.5, used: 8, ci: 2 }, ...o });
const peekBuilds = [0, 1].map(() => ({ profile: memKind(5.1), spec: 1, startedAt: T0 - 4 * S }));

test("fits: memory, ToC's check (12.5 GB) beside two Peek builds on a 31.5 GB laptop: own memory plus every job's peak stays under all of it less 4 GB", () => {
  // 6 own (8 in use, 2 of it the builds') + 5.1 + 5.1 + 12.5 = 28.7, over 27.5.
  const f = fits(laptop(), peekBuilds, job(memKind(12.5), 1));
  assert.deepEqual([f.ok, f.line], [false, 'memory'], f.why);
  assert.match(f.why, /would be 28\.7 GB, over the 27\.5 GB CI may plan into of 31\.5 GB \(1\.2 GB short\)/);
  // 4 own: 26.7 fits.
  assert.equal(fits(laptop({ mem: { total: 31.5, used: 6, ci: 2 } }), peekBuilds, job(memKind(12.5), 1)).ok, true);
  // The CPU lines alone would have started it.
  assert.equal(fits(laptop({ mem: undefined }), peekBuilds, job(memKind(12.5), 1)).ok, true);
});

test("fits: memory counts a kind by the PC's own runs too: a build that peaked at 16 GB on a bigger PC and 6 GB here (#2671)", () => {
  const kind = { ...memKind(16)!, on: new Map([[2, memKind(6)!]]) };
  // 6 own + 16 is 22 of 27.5 alone; with a 10 GB job beside it, 32 is over, but 6 + 6 + 10 = 22 fits on the laptop's own runs.
  const beside = [{ profile: memKind(10), spec: 1, startedAt: T0 }];
  assert.equal(fits(laptop(), beside, job(kind, 1)).line, 'memory');
  assert.equal(fits(laptop({ id: 2 }), beside, job(kind, 1)).ok, true);
});

test('fits: memory, the floor is a tenth on a big PC, and a kind never measured counts 1 GB a thread, at most 3/4 of the PC', () => {
  const big = (used: number): FitPlace => ({ threads: 32, share: 0.8, used: 0, ci: 0, now: T0, mem: { total: 64, used, ci: 0 } });
  // 64 less 6.4: 57.6. A 4-thread kind never measured (no profile) counts 4 GB.
  assert.equal(fits(big(53.6), [], job(null, 4)).ok, true);
  assert.equal(fits(big(53.7), [], job(null, 4)).line, 'memory');
  // A profile with no memory sample is a kind never measured for memory: its spec size counts too.
  assert.equal(fits(big(53.7), [], job(profileOf([steps([1, 1, 1])]), 4)).line, 'memory');
  // On an 8 GB PC a 12-thread kind never measured counts 6 GB (3/4 of it), not 12; CI may plan into 4 of the 8.
  const small: FitPlace = { threads: 16, share: 0.8, used: 0, ci: 0, now: T0, mem: { total: 8, used: 0, ci: 0 } };
  assert.match(fits(small, [], job(null, 12)).why, /would be 6 GB, over the 4 GB/);
});

test('fits: memory, a measured peak bigger than the PC counts as 3/4 of it, so a kind that peaked on a bigger PC can still start', () => {
  // 14 GB measured on a 31 GB PC, asked of a 16 GB one: it counts 12, all CI may plan into (16 less 4).
  const sixteen: FitPlace = { threads: 16, share: 0.8, used: 0, ci: 0, now: T0, mem: { total: 16, used: 0, ci: 0 } };
  assert.equal(fits(sixteen, [], job(memKind(14), 1)).ok, true);
  assert.equal(fits({ ...sixteen, mem: { total: 16, used: 0.5, ci: 0 } }, [], job(memKind(14), 1)).line, 'memory');
});

test('fits: "Keep for me" lowers both lines by its threads', () => {
  // The steady line: 10 own + 8 is under 25.6, over 25.6 - 10.
  assert.equal(fits(pc(), [], job(null, 8)).ok, true);
  const steady = fits(pc({ keep: 10 }), [], job(null, 8));
  assert.deepEqual([steady.ok, steady.line], [false, 'steady']);
  assert.match(steady.why, /over the share of 15\.6/);
  // The burst line: two builds started together beside 4 own burst to 24, under 28.8 and 28.8 - 4, over 28.8 - 8; the steady line holds at 9.6.
  assert.equal(fits(pc({ used: 4 }), [running(0)], job(BUILD)).ok, true);
  assert.equal(fits(pc({ used: 4, keep: 4 }), [running(0)], job(BUILD)).ok, true);
  const burst = fits(pc({ used: 4, keep: 8 }), [running(0)], job(BUILD));
  assert.deepEqual([burst.ok, burst.line], [false, 'burst'], burst.why);
  assert.match(burst.why, /pass 90% \(20\.8 threads\)/);
});

test('fits: a running job that ends inside the next 8 minutes frees its room on the steady line (#2671)', () => {
  // A 4-step job at 14 threads, 2 steps in: it ends in a minute. Its whole-run level (14) beside 10 own and a long 4-thread
  // job passed the 25.6 share; its rest spread over the 16-step horizon is 28 / 16 = 1.75: 10 + 1.75 + 4.
  const short = profileOf([steps([14, 14, 14, 14])])!;
  const long = profileOf([steps(Array(40).fill(4))])!;
  const f = fits(pc(), [{ profile: short, spec: 4, startedAt: T0 - 2 * S }], job(long));
  assert.deepEqual([f.ok, f.steady], [true, 15.75], f.why);
  // A job that runs on past the horizon still counts its whole rest: 10 + 14 + 4 is over the share.
  const longRunning = profileOf([steps(Array(40).fill(14))])!;
  const g = fits(pc(), [{ profile: longRunning, spec: 4, startedAt: T0 - 2 * S }], job(long));
  assert.deepEqual([g.ok, g.line, g.steady], [false, 'steady', 28]);
  // The new job counts its whole level, not its run spread over the horizon: a 2-minute 12-thread job beside 20 threads of own
  // use would take the PC to 32, and the draws cap it at the room past own use, so only the steady line can refuse it.
  const burst = profileOf([steps([12, 12, 12, 12])])!;
  assert.deepEqual([fits(pc({ used: 20 }), [], job(burst)).line, fits(pc({ used: 20 }), [], job(burst)).steady], ['steady', 32]);
  // The owner's CI limit caps CI while it runs, so there the short job counts whole: 14 + 4 is over 16.
  assert.equal(fits(pc({ limit: 16 }), [{ profile: short, spec: 4, startedAt: T0 - 2 * S }], job(long)).line, 'limit');
});

test("fits: a PC counts a kind by its own runs where it has them, not a bigger PC's (#2671)", () => {
  // The build reads 12 threads on the 32-thread desktop and 3 on the 16-thread laptop; the pool-wide profile mixes them (7.5).
  const desk = profileOf([steps(Array(20).fill(12))])!;
  const lap = profileOf([steps(Array(20).fill(3))])!;
  const build = {
    ...profileOf([steps(Array(20).fill(12)), steps(Array(20).fill(3))])!,
    on: new Map([
      [2, lap],
      [7, desk],
    ]),
  };
  const laptop = (id?: number): FitPlace => ({ ...(id === undefined ? {} : { id }), threads: 16, share: 0.8, used: 5, ci: 0, now: T0 });
  // On the laptop: 5 own + 3 + 3 fits its 12.8; counted at the mix it would be 5 + 7.5 + 7.5, over it.
  const running = [{ profile: build, spec: 4, startedAt: T0 }];
  assert.deepEqual([fits(laptop(2), running, job(build)).ok, fits(laptop(2), running, job(build)).steady], [true, 11]);
  assert.equal(fits(laptop(), running, job(build)).ok, false, 'a place with no id counts the pool-wide profile');
  assert.equal(fits(laptop(9), running, job(build)).ok, false, 'a PC with none of its own runs counts the pool-wide profile');
});
