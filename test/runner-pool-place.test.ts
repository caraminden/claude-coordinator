import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { line, needsOf, place, POOL, poolRoom, type PoolJob, type PoolMachine, settle, stepOf, swapSets } from '../src/runner-pool.ts';
import { CITADEL, job, MANDATE, MIN, NOW, PEEK, pc } from './pool-fixtures.ts';

// The pool's line and placing rule (Build 11 P1, specs/one-runner-pool.md sections 3 and 4). Cara, 2026-11-27, #2264's
// card Q2: "Citadel's ships first", "But dont make other schemes or even non-ships wait too long, let them take turns,
// just prio ships and citadel"; and "if a machine doesnt have room, we can wait and load balance, not run the job starved".
const ids = (xs: { job: PoolJob }[]) => xs.map((x) => x.job.id);

test("the line: Citadel's ships, other ships oldest first, then the rest", () => {
  const check = job({ id: 1, scheme: CITADEL, since: NOW - 3 * MIN });
  const peekShipNew = job({ id: 2, scheme: PEEK, ship: true, since: NOW - 1 * MIN });
  const peekShipOld = job({ id: 3, scheme: MANDATE, ship: true, since: NOW - 4 * MIN });
  const citadelShip = job({ id: 4, scheme: CITADEL, ship: true, first: true, since: NOW });
  assert.deepEqual(ids(line([check, peekShipNew, peekShipOld, citadelShip], NOW, new Map())), [4, 3, 2, 1]);
});

test('waiting 10 minutes moves a job up one step, each 10 minutes again', () => {
  assert.equal(stepOf({ ship: false, first: false, since: NOW - (POOL.moveUpMs - 1) }, NOW), 2);
  assert.equal(stepOf({ ship: false, first: false, since: NOW - POOL.moveUpMs }, NOW), 1);
  assert.equal(stepOf({ ship: false, first: false, since: NOW - 2 * POOL.moveUpMs }, NOW), 0);
  assert.equal(stepOf({ ship: true, first: true, since: NOW - 5 * POOL.moveUpMs }, NOW), 0);
  // A check held 10 minutes by a stream of ships goes before the newer ones.
  const check = job({ id: 1, scheme: PEEK, since: NOW - 10 * MIN });
  const ships = [2, 3].map((id) => job({ id, scheme: MANDATE, ship: true, since: NOW - MIN }));
  assert.deepEqual(ids(line([...ships, check], NOW, new Map())), [1, 2, 3]);
  // Another scheme's ship stuck 10 minutes behind Citadel's moves level with it: oldest first.
  const citadel = job({ id: 4, scheme: CITADEL, ship: true, first: true, since: NOW - MIN });
  const peek = job({ id: 5, scheme: PEEK, ship: true, since: NOW - 11 * MIN });
  assert.deepEqual(ids(line([citadel, peek], NOW, new Map())), [5, 4]);
});

test('the rest take turns: the scheme that has waited longest since its last start goes next', () => {
  const peek = [1, 2, 3].map((id) => job({ id, scheme: PEEK, since: NOW - (5 - id) * MIN }));
  const mandate = [4, 5].map((id) => job({ id, scheme: MANDATE, since: NOW - MIN }));
  // Mandate never started, Peek did a minute ago: Mandate first, then they alternate, Peek's last ones at the end.
  assert.deepEqual(ids(line([...peek, ...mandate], NOW, new Map([[PEEK, NOW - MIN]]))), [4, 1, 5, 2, 3]);
  // Neither started: Peek's oldest job is older, so Peek goes first.
  assert.deepEqual(ids(line([...peek, ...mandate], NOW, new Map())), [1, 4, 2, 5, 3]);
});

// Cara, 2026-12-01: "give priority to jobs that are split such that we dont have them unnecessarily wait with only half
// dont which is useless on its own" (#2579; Peek #1136's shards waited 19 min behind fresh runs' first jobs).
test("a started run's next job is seated before a fresh run's first job: the shard wins the one free spot (#2579)", () => {
  // Mandate's fresh run queued 5 minutes ago and Mandate never started: today's turns would seat it first.
  const fresh = job({ id: 1, scheme: MANDATE, since: NOW - 5 * MIN });
  // Peek's shard was queued a minute ago, when its run's compile (queued 8 minutes ago) finished.
  const shard = job({ id: 2, scheme: PEEK, since: NOW - MIN, runBegan: NOW - 8 * MIN });
  const out = place({ jobs: [fresh, shard], machines: [pc({ id: 1, free: 4 })], now: NOW, lastStart: new Map([[PEEK, NOW - MIN]]), warm: new Map() });
  assert.deepEqual(
    out.map((p) => [p.job.id, p.machine]),
    [
      [2, 1],
      [1, null],
    ],
  );
  // An order, not a reservation: with no room for the shard, the fresh run's smaller job still takes what is free.
  const big = { ...shard, needs: { os: 'linux' as const, session: false, size: 8 } };
  const small = { ...fresh, needs: { os: 'linux' as const, session: false, size: 2 } };
  const order = place({ jobs: [small, big], machines: [pc({ id: 1, free: 4 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    order.map((p) => [p.job.id, p.machine]),
    [
      [2, null],
      [1, 1],
    ],
  );
});

test("started runs' jobs go first in each step, the oldest run first; the steps (ships first) stand (#2579)", () => {
  const freshOld = job({ id: 1, scheme: PEEK, since: NOW - 6 * MIN });
  const newerRun = job({ id: 2, scheme: MANDATE, since: NOW - 2 * MIN, runBegan: NOW - 4 * MIN });
  const olderRun = job({ id: 3, scheme: PEEK, since: NOW - MIN, runBegan: NOW - 7 * MIN });
  const ship = job({ id: 4, scheme: MANDATE, ship: true, since: NOW });
  const startedShip = job({ id: 5, scheme: MANDATE, ship: true, since: NOW, runBegan: NOW - 3 * MIN });
  assert.deepEqual(ids(line([freshOld, newerRun, olderRun, ship, startedShip], NOW, new Map())), [5, 4, 3, 2, 1]);
});

test('a job starts only where its size is free, and room is taken as jobs are placed', () => {
  const jobs = [1, 2, 3].map((id) => job({ id, scheme: PEEK, since: NOW - id }));
  const out = place({ jobs, machines: [pc({ id: 1, free: 9 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    out.map((p) => p.machine),
    [1, 1, null],
  );
  assert.equal(out[2].why, 'room on pc1: needs 4 threads, 1 free');
  const short = place({ jobs: [job({ scheme: PEEK, needs: { os: 'linux', session: false, size: 8 } })], machines: [pc({ id: 1, free: 7 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.equal(short[0].machine, null);
});

test('a big job gets its room: after 2 minutes, nothing smaller starts on the machine it waits for', () => {
  const big = (since: number) => job({ id: 1, scheme: MANDATE, since, needs: { os: 'linux', session: false, size: 8 } });
  const small = job({ id: 2, scheme: PEEK, since: NOW });
  const machines = [pc({ id: 1, free: 6 })];
  const early = place({ jobs: [big(NOW - POOL.bigHoldMs + 1), small], machines, now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    early.map((p) => p.machine),
    [null, 1],
    'before 2 minutes the smaller job behind it still starts',
  );
  const late = place({ jobs: [big(NOW - POOL.bigHoldMs), small], machines, now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    late.map((p) => p.machine),
    [null, null],
  );
  assert.match(late[0].why!, /nothing smaller starts there meanwhile/);
  assert.equal(late[1].why, 'held for a bigger job ahead of it on pc1', "the held job isn't named: it may be another scheme's");
  // Another machine with room still takes the small one.
  const two = place({ jobs: [big(NOW - POOL.bigHoldMs), small], machines: [pc({ id: 1, free: 6, priority: 1 }), pc({ id: 2, free: 4, priority: 2 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    two.map((p) => p.machine),
    [null, 2],
  );
});

test("a big job isn't held for while its owner's own use leaves it too little, so a game never freezes the small jobs (#2333 review)", () => {
  const big = job({ id: 1, scheme: MANDATE, since: NOW - POOL.bigHoldMs, needs: { os: 'linux', session: false, size: 6 } });
  const small = job({ id: 2, scheme: PEEK, since: NOW, needs: { os: 'linux', session: false, size: 2 } });
  // 32 threads at the busy 70%: most 22, 18 in use, 4 free. A game's 18: even once CI there ends, 6 never fit.
  const game = place({ jobs: [big, small], machines: [pc({ id: 1, limit: 16, free: 4, most: 22, left: 4 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    game.map((p) => p.machine),
    [null, 1],
  );
  assert.equal(game[0].why, "room on pc1: needs 6 threads, 4 free; the PC's own use leaves too little to hold it for");
  // CI's own 14 of the 18: once those end there is room, so it holds as ever.
  const ci = place({ jobs: [big, small], machines: [pc({ id: 1, limit: 16, free: 4, most: 22, left: 18 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    ci.map((p) => p.machine),
    [null, null],
  );
});

test("a big job never holds a machine it can't ever fit: it waits for one that can, or says it's too big", () => {
  const big = job({ id: 1, scheme: MANDATE, since: NOW - POOL.bigHoldMs, needs: { os: 'linux', session: false, size: 8 } });
  const small = job({ id: 2, scheme: PEEK, since: NOW });
  // pc1 comes first by its owner's order but can only ever lend 4; pc2 can lend 8 and is full: pc2 is the one held.
  const out = place({ jobs: [big, small], machines: [pc({ id: 1, priority: 1, limit: 4, free: 4 }), pc({ id: 2, priority: 2, limit: 8, free: 0 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    out.map((p) => p.machine),
    [null, 1],
  );
  assert.equal(out[0].why, 'room on pc2: needs 8 threads, 0 free; nothing smaller starts there meanwhile');
  const none = place({ jobs: [big, small], machines: [pc({ id: 1, limit: 4, free: 4 })], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    none.map((p) => p.machine),
    [null, 1],
  );
  assert.equal(none[0].why, 'too big for now: needs 8 threads, and the most CI may use on any machine for it is 4');
});

test("the owner's order first, then the warm machine, then the most room", () => {
  const j = () => job({ scheme: PEEK });
  const at = (machines: PoolMachine[], warm?: number) => place({ jobs: [j()], machines, now: NOW, lastStart: new Map(), warm: new Map(warm ? [[PEEK, warm]] : []) })[0].machine;
  assert.equal(at([pc({ id: 1, priority: 2, free: 20 }), pc({ id: 2, priority: 1, free: 4 })]), 2);
  assert.equal(at([pc({ id: 1, free: 20 }), pc({ id: 2, free: 4 })], 2), 2);
  assert.equal(at([pc({ id: 1, free: 8 }), pc({ id: 2, free: 12 })]), 2);
});

// #2362: with two test-box VMs, the one with more room but its scheme's desktop job already on its screen was picked,
// refused at the start, and the job waited beside the other VM, idle.
test("a desktop job goes to a VM whose screen its scheme isn't using, one a VM in a look (two VMs)", () => {
  const desk = (id: number) => job({ id, scheme: PEEK, needs: { os: 'windows', session: true, size: 4 } });
  const vm = (id: number, o: Partial<PoolMachine> = {}) => pc({ id, name: `citadel-test-vm-${id}`, free: 12, ...o });
  const at = (jobs: PoolJob[], machines: PoolMachine[]) => place({ jobs, machines, now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.job.id, p.machine, p.why]);
  assert.deepEqual(at([desk(1)], [vm(1, { free: 16, desktop: [PEEK] }), vm(2)]), [[1, 2, null]], 'vm 1 has more room, but Peek is already on its screen');
  assert.deepEqual(at([desk(1)], [vm(1, { desktop: [MANDATE] }), vm(2, { free: 8 })]), [[1, 1, null]], "another scheme's desktop job is its own business");
  assert.deepEqual(
    at([desk(1), desk(2), desk(3)], [vm(1), vm(2)]),
    [
      [1, 1, null],
      [2, 2, null],
      [3, null, "its scheme's desktop jobs ahead of it in line get the screen first on citadel-test-vm-1, citadel-test-vm-2"],
    ],
    'one each, and the third says why: nothing of its scheme runs there yet (#2484)',
  );
  // #2484, 2026-11-29: Peek's capture and windows were given the two screens each look and then turned back by the
  // scheduler for room, and e2e read "already runs a desktop job" for 93 minutes while none of the three ran anywhere.
  assert.equal(at([desk(3)], [vm(1, { desktop: [PEEK] }), vm(2, { desktop: [PEEK] })])[0][2], 'its scheme already runs a desktop job on citadel-test-vm-1, citadel-test-vm-2', 'said only of jobs really on the screens');
  assert.match(String(at([desk(2), desk(3)], [vm(1, { desktop: [PEEK] }), vm(2)])[1][2]), /^its scheme's desktop jobs ahead of it in line get the screen first on /, 'one running, one placed this look');
  assert.deepEqual(at([job({ id: 4, scheme: PEEK })], [vm(1, { desktop: [PEEK] })]), [[4, 1, null]], 'a plain job still runs beside it');
});

test('a plain job never goes to a test-box VM while a PC lending its scheme CI runs its OS: it waits there for room; a VM is the fallback only with no such PC (#2363 follow-up)', () => {
  // Peek run 46243771681, 2026-11-29: `bench` (peek-auras-ci) ran on citadel-test-vm-2, which has no MSVC, and failed to link.
  const build = (id: number, since = NOW) => job({ id, scheme: PEEK, since, needs: { os: 'windows', session: false, size: 4 } });
  const vm = (id: number, o: Partial<PoolMachine> = {}) => pc({ id, name: `citadel-test-vm-${id}`, limit: 8, free: 8, ...o });
  const cara = (o: Partial<PoolMachine> = {}) => pc({ id: 7, name: 'cara-desktop', session: false, limit: 8, free: 8, ...o });
  const at = (jobs: PoolJob[], machines: PoolMachine[]) => place({ jobs, machines, now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.job.id, p.machine, p.why]);
  const away = 'test-box VMs take only desktop and perf jobs while cara-desktop can run it';
  assert.deepEqual(at([build(1)], [vm(12), vm(13), cara({ free: 0 })]), [[1, null, `room on cara-desktop: needs 4 threads, 0 free (${away})`]], 'cara-desktop full, both VMs free: it waits');
  assert.deepEqual(at([build(1, NOW - 60 * MIN)], [vm(12), cara({ free: 0 })]), [[1, null, `room on cara-desktop: needs 4 threads, 0 free; nothing smaller starts there meanwhile (${away})`]], 'however long it has waited');
  assert.deepEqual(at([build(1)], [vm(12), cara({ off: 'is paused' })]), [[1, null, `cara-desktop is paused (${away})`]], 'a paused PC is waited for too: its VMs share its CPU');
  assert.deepEqual(at([build(1)], [vm(12), cara({ os: ['linux'] })]), [[1, 12, null]], 'no PC of its OS: the VM is the fallback');
  assert.deepEqual(at([build(1)], [vm(12), cara({ limit: 2, free: 2 })]), [[1, 12, null]], 'nor one it can never fit');
  assert.deepEqual(at([build(1)], [vm(12), cara()]), [[1, 7, null]]);
  // Run 46252154759, 2026-11-29 02:24 PST: `build` went to citadel-test-vm-2 after this rule was live, and failed to link.
  assert.deepEqual(at([build(1)], [vm(13, { session: false, vm: true }), cara({ free: 0 })]), [[1, null, `room on cara-desktop: needs 4 threads, 0 free (${away})`]], "a VM whose screen isn't ready is still a VM, not a PC");
  assert.deepEqual(at([build(1)], [vm(12), cara({ limit: 2, free: 0, cap: 8 })]), [[1, null, `too big for now: needs 4 threads, and the most CI may use on any machine for it is 2 (${away})`]], "minion turns there for now don't make the PC one it can never fit");
});

test("a desktop job gets the VM while Peek's builds wait for cara-desktop, two VMs too (#2363)", () => {
  // Run 46225170699, 2026-11-28 23:28 PST: build-e2e took the VM for 5.8 min while `screen` waited, cara-desktop's slots free soon after.
  const build = (id: number) => job({ id, scheme: PEEK, needs: { os: 'windows', session: false, size: 4 } });
  const desk = (id: number, scheme = PEEK) => job({ id, scheme, needs: { os: 'windows', session: true, size: 4 } });
  const vm = (id: number) => pc({ id, name: `citadel-test-vm-${id}`, limit: 4, free: 4 });
  const cara = (o: Partial<PoolMachine> = {}) => pc({ id: 7, name: 'cara-desktop', session: false, limit: 8, free: 8, ...o });
  const at = (jobs: PoolJob[], machines: PoolMachine[]) => place({ jobs, machines, now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.job.id, p.machine, p.why]);
  const waits = 'room on cara-desktop: needs 4 threads, 0 free (test-box VMs take only desktop and perf jobs while cara-desktop can run it)';
  assert.deepEqual(
    at([build(1), build(2), build(3), desk(4)], [vm(12), cara()]),
    [
      [1, 7, null],
      [2, 7, null],
      [3, null, waits],
      [4, 12, null],
    ],
    'the third build waits for cara-desktop, and `screen` gets the VM',
  );
  assert.deepEqual(
    at([build(1), build(2), desk(4), desk(5, MANDATE)], [vm(12), vm(13), cara({ limit: 4, free: 4 })]),
    [
      [1, 7, null],
      [5, 12, null],
      [2, null, waits],
      [4, 13, null],
    ],
    "two VMs: both go to desktop jobs (Mandate's takes its turn in line)",
  );
});

test("a Rust scheme's Windows build never goes to a PC whose runner agent reports no MSVC: it waits for one that has it (#2390)", () => {
  // Peek runs 46248687951 and 46249544185, 2026-11-29: build and bench (peek-auras-ci) went to caras-laptop, which has no
  // Visual Studio Build Tools, and Git's GNU `link` failed them ("link: extra operand").
  const build = (id: number) => job({ id, scheme: PEEK, needs: needsOf(['self-hosted', 'peek-auras-ci'], 'Peek Auras', true) });
  const laptop = (o: Partial<PoolMachine> = {}) => pc({ id: 2, name: 'caras-laptop', session: false, limit: 16, free: 16, msvc: false, ...o });
  const cara = (o: Partial<PoolMachine> = {}) => pc({ id: 7, name: 'cara-desktop', session: false, limit: 8, free: 8, msvc: true, ...o });
  const vm = (o: Partial<PoolMachine> = {}) => pc({ id: 13, name: 'citadel-test-vm-2', limit: 8, free: 8, msvc: false, ...o });
  const at = (jobs: PoolJob[], machines: PoolMachine[]) => place({ jobs, machines, now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.job.id, p.machine, p.why]);
  assert.deepEqual(at([build(1)], [laptop(), cara()]), [[1, 7, null]], 'the laptop has more room, but cara-desktop links');
  assert.deepEqual(at([build(1)], [laptop(), cara({ free: 0 })]), [[1, null, 'room on cara-desktop: needs 4 threads, 0 free']], 'it waits for cara-desktop, not the free laptop');
  assert.deepEqual(at([build(1)], [laptop(), vm()]), [[1, null, 'it builds Rust, which links with MSVC (Visual Studio Build Tools), and no machine lending its scheme CI has it: caras-laptop, citadel-test-vm-2']], 'no machine with MSVC: it waits, saying what to install');
  assert.deepEqual(at([build(1)], [laptop({ msvc: null })]), [[1, 2, null]], 'an agent from before the probe is not refused');
  assert.deepEqual(
    at([build(1)], [laptop(), vm({ msvc: null })]),
    [[1, null, 'it builds Rust, which links with MSVC (Visual Studio Build Tools), and no machine lending its scheme CI has it: caras-laptop, citadel-test-vm-2']],
    'a test-box VM has no build tools (#2363): it takes one only once its agent reported MSVC there',
  );
  assert.deepEqual(at([build(1)], [laptop(), vm({ msvc: true })]), [[1, 13, null]]);
  assert.deepEqual(
    at([build(1)], [laptop(), vm({ msvc: null, session: false, vm: true })]).map(([id, m]) => [id, m]),
    [[1, null]],
    "nor while its screen isn't signed in: it's still a VM",
  );
  const plain = job({ id: 2, scheme: PEEK, needs: needsOf(['self-hosted', 'peek-auras-ci'], 'Peek Auras') });
  assert.deepEqual(at([plain], [laptop(), cara()]), [[2, 2, null]], "a scheme that doesn't build Rust still goes where the room is");
  const desk = job({ id: 3, scheme: PEEK, needs: needsOf(['self-hosted', 'peek-auras-desktop'], 'Peek Auras', true) });
  assert.deepEqual(at([desk], [vm(), cara()]), [[3, 13, null]], "a desktop job keeps the VM rule (#2363): it isn't held to MSVC");
  assert.deepEqual(needsOf(['self-hosted', 'citadel-ci-linux'], 'Citadel', true).msvc, undefined, 'a Linux job never needs MSVC');
});

test('why a job waits when no machine can take it', () => {
  const why = (j: PoolJob, machines: PoolMachine[]) => place({ jobs: [j], machines, now: NOW, lastStart: new Map(), warm: new Map() })[0].why;
  assert.equal(why(job({ scheme: 99 }), [pc({ id: 1 })]), 'no machine lends CI to its scheme');
  assert.equal(why(job({ scheme: PEEK, needs: { os: 'windows', session: false, size: 4 } }), [pc({ id: 1, os: ['linux'] })]), 'no machine lending its scheme CI runs Windows');
  assert.equal(why(job({ scheme: PEEK, needs: { os: 'windows', session: true, size: 4 } }), [pc({ id: 1, session: false })]), "no test-box VM lending its scheme CI is signed in on Windows (a desktop job never runs on a person's own screen)");
  assert.equal(why(job({ scheme: PEEK }), [pc({ id: 1, name: 'cara-desktop', off: 'is offline' })]), 'cara-desktop is offline');
  assert.match(why(job({ scheme: PEEK, needs: { os: null, session: false, size: 4 } }), [pc({ id: 1 })])!, /name no Windows or Linux runner/);
  // A machine that is off never takes it, even with room.
  assert.equal(place({ jobs: [job({ scheme: PEEK })], machines: [pc({ id: 1, off: 'is paused' })], now: NOW, lastStart: new Map(), warm: new Map() })[0].machine, null);
});

test("a job's needs come from its labels", () => {
  assert.deepEqual(needsOf(['self-hosted', 'peek-auras-ci'], 'Peek Auras'), { os: 'windows', session: false, size: POOL.sizes.ci });
  assert.deepEqual(needsOf(['self-hosted', 'citadel-ci-linux', 'citadel-ci-linux-side'], 'Citadel'), { os: 'linux', session: false, size: 4 });
  assert.deepEqual(needsOf(['self-hosted', 'citadel-ci-linux-check'], 'Citadel'), { os: 'linux', session: false, size: 4 });
  assert.deepEqual(needsOf(['self-hosted', 'Peek-Auras-Desktop'], 'Peek Auras'), { os: 'windows', session: true, size: 4 });
  // #2360: Delve's perf and screenshot jobs draw a window, so they go to a VM's session too; another scheme's perf label doesn't.
  assert.deepEqual(needsOf(['self-hosted', 'delve-perf'], 'Delve'), { os: 'windows', session: true, size: 4 });
  assert.deepEqual(needsOf(['self-hosted', 'delve-perf'], 'Peek Auras'), { os: null, session: false, size: 4 });
  assert.deepEqual(needsOf(['self-hosted', 'citadel-ci-linux', 'citadel-ci-linux-long', 'citadel-heavy-suite'], 'Citadel'), { os: 'linux', session: false, size: 6 });
  assert.deepEqual(needsOf(['self-hosted', 'citadel-ci-linux', 'citadel-heavy-desktop'], 'Citadel'), { os: 'linux', session: false, size: 8 });
  assert.deepEqual(needsOf(['self-hosted', 'mandate-ci-linux', 'citadel-heavy-what'], 'Mandate'), { os: 'linux', session: false, size: POOL.sizes.heavyUnknown });
  assert.deepEqual(needsOf(['self-hosted', 'linux', 'x64'], 'Mandate'), { os: 'linux', session: false, size: 4 });
  assert.deepEqual(needsOf(['self-hosted'], 'Mandate'), { os: null, session: false, size: 4 });
});

test('the books follow the job each runner really took: a same-repo swap books neither job twice', () => {
  const r = (name: string, job: number, at = NOW, labels = ['self-hosted', 'peek-auras-ci']) => ({ name, repo: 'o/peek', machine: 1, job, labels, at });
  // s2 was made for job 20 but took job 10 (s1's); s1 hasn't taken one yet: s1 now stands for job 20.
  const a = settle([r('s1', 10), r('s2', 20)], [{ repo: 'O/Peek', id: 10, runner: 's2' }], NOW);
  assert.deepEqual(Object.fromEntries(a.holds), { s1: { machine: 1, job: 20 }, s2: { machine: 1, job: 10 } });
  assert.deepEqual(a.free, []);
  assert.deepEqual(a.reap, []);
  // Both swapped: each holds the other's.
  const b = settle(
    [r('s1', 10), r('s2', 20)],
    [
      { repo: 'o/peek', id: 20, runner: 's1' },
      { repo: 'o/peek', id: 10, runner: 's2' },
    ],
    NOW,
  );
  assert.deepEqual(Object.fromEntries(b.holds), { s1: { machine: 1, job: 20 }, s2: { machine: 1, job: 10 } });
  // s2 took s1's job and s1 is past the 2 minutes: s1 is reaped, and job 20 waits again.
  const c = settle([r('s1', 10, NOW - POOL.reapMs), r('s2', 20)], [{ repo: 'o/peek', id: 10, runner: 's2' }], NOW);
  assert.deepEqual(c.reap, ['s1']);
  assert.deepEqual(c.free, [20]);
  assert.deepEqual(Object.fromEntries(c.holds), { s2: { machine: 1, job: 10 } });
  // Another repo's runner of the same name takes nothing of this one's.
  const d = settle([r('s1', 10)], [{ repo: 'o/mandate', id: 10, runner: 's1' }], NOW);
  assert.deepEqual(Object.fromEntries(d.holds), { s1: { machine: 1, job: 10 } });
  // s2 (a -side runner) took s1's job; s1 (-long) can't take s2's -side job, so it holds none and job 20 waits again.
  const e = settle([r('s1', 10, NOW, ['self-hosted', 'peek-auras-ci-long']), r('s2', 20, NOW, ['self-hosted', 'peek-auras-ci-side'])], [{ repo: 'o/peek', id: 10, runner: 's2' }], NOW);
  assert.deepEqual(Object.fromEntries(e.holds), { s1: { machine: 1, job: null }, s2: { machine: 1, job: 10 } });
  assert.deepEqual(e.free, [20]);
});

// #2530, 2026-11-30 16:34 to 16:56 PST: Peek's 16-thread build read "needs 16 threads, 15 free" on cara-desktop (32 threads,
// 7 to 10 of them its owner's work and test VMs) and "needs 12 threads, 10 free" on caras-laptop (16 threads, its share 12),
// each "the PC's own use leaves too little to hold it for", look after look; each run in the workflow's concurrency group
// paid that wait in turn. One thread after 10 minutes was too little for a PC that size, and too late.
test("a build at a PC's whole share starts 3 minutes on beside a thread or two of the PC's own use (#2530)", () => {
  const build = (waited: number, id = 1) => job({ id, scheme: PEEK, since: NOW - waited, needs: { os: 'windows', session: false, size: 16 } });
  // As the pool reads a PC (poolRoom): its CI limit, its share of the whole PC, and its own use, with no CI job there.
  const read = (id: number, name: string, limit: number, most: number, own: number) => pc({ id, name, limit, free: Math.min(limit, most - own), ...poolRoom(limit, { used: 0, pc: { used: own, most } }) });
  const laptop = (own: number) => read(2, 'caras-laptop', 16, 12, own);
  const desktop = (own: number) => read(7, 'cara-desktop', 32, 25, own);
  const at = (jobs: PoolJob[], m: PoolMachine) => place({ jobs, machines: [m], now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.machine, p.why]);
  assert.deepEqual(at([build(3 * MIN - 1)], laptop(2)), [[null, "room on caras-laptop: needs 12 threads, 10 free; the PC's own use leaves too little to hold it for"]], 'before the bound it waits');
  assert.deepEqual(at([build(3 * MIN)], laptop(2)), [[2, null]], 'the laptop: 2 threads of its own use, 3 minutes on');
  assert.deepEqual(at([build(3 * MIN)], laptop(1)), [[2, null]]);
  assert.deepEqual(at([build(3 * MIN)], desktop(11)), [[7, null]], 'the desktop: 14 of the 16 it needs free');
  // The allowance is a thread for each 10 of the PC's share (2 of the laptop's 12, 3 of the desktop's 25): past it, it waits as ever.
  assert.deepEqual(at([build(60 * MIN)], laptop(3)), [[null, "room on caras-laptop: needs 12 threads, 9 free; the PC's own use leaves too little to hold it for"]]);
  assert.deepEqual(at([build(60 * MIN)], desktop(13)), [[null, "room on cara-desktop: needs 16 threads, 12 free; the PC's own use leaves too little to hold it for"]]);
  // A small job gets a thread for each 4 it needs at most, as it always did: a 4-thread job 2 short of the desktop's room waits.
  const small = job({ id: 3, scheme: PEEK, since: NOW - 60 * MIN, needs: { os: 'windows', session: false, size: 4 } });
  assert.deepEqual(at([small], desktop(23)), [[null, "room on cara-desktop: needs 4 threads, 2 free; the PC's own use leaves too little to hold it for"]]);
  assert.deepEqual(at([small], desktop(22)), [[7, null]]);
  // Nothing is forgiven while its owner is busy (70% of the laptop's 16 is 11) or while the PC is past its share already.
  const busy70 = pc({ id: 2, name: 'caras-laptop', limit: 16, free: 10, ...poolRoom(16, { used: 0, pc: { used: 1, most: 11 } }, 0.7) });
  assert.deepEqual(at([build(60 * MIN)], busy70), [[null, "room on caras-laptop: needs 11 threads, 10 free; the PC's own use leaves too little to hold it for"]]);
  assert.equal(poolRoom(32, { used: 0, pc: { used: 26, most: 25 } }).aged, 0, 'past its share: 26 of 25');
  // Short of the room only by another job's use, it holds the PC from the same 3 minutes: no smaller job takes the room meanwhile.
  const busy = { ...laptop(2), free: 6, ...poolRoom(16, { used: 4, pc: { used: 6, most: 12 } }) };
  assert.deepEqual(at([build(3 * MIN), job({ id: 2, scheme: PEEK, since: NOW, needs: { os: 'windows', session: false, size: 4 } })], busy), [
    [null, 'room on caras-laptop: needs 12 threads, 6 free; nothing smaller starts there meanwhile'],
    [null, 'held for a bigger job ahead of it on caras-laptop'],
  ]);
});

// #2484, 2026-11-29: Peek's desktop jobs need all 4 threads of a test VM. With about 1 thread of the VM's own use measured
// they read "needs 4 threads, 3 free; the PC's own use leaves too little to hold it for" from 15:17 PST on, look after look.
test("a job short only by a sliver of the PC's own use gets the room once it has waited POOL.ownSlack.afterMs (#2484)", () => {
  const vm = (o: Partial<PoolMachine> = {}) => pc({ id: 1, name: 'citadel-test-vm', limit: 4, free: 3, most: 4, left: 3, aged: 4, ...o });
  const desk = (waited: number, id = 1) => job({ id, scheme: PEEK, since: NOW - waited, needs: { os: 'windows', session: true, size: 4 } });
  const at = (jobs: PoolJob[], m: PoolMachine) => place({ jobs, machines: [m], now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.machine, p.why]);
  assert.deepEqual(at([desk(POOL.ownSlack.afterMs - 1)], vm()), [[null, "room on citadel-test-vm: needs 4 threads, 3 free; the PC's own use leaves too little to hold it for"]], 'before the bound it waits, as ever');
  assert.deepEqual(at([desk(POOL.ownSlack.afterMs)], vm()), [[1, null]], 'at the bound it starts');
  assert.equal(POOL.ownSlack.afterMs, 3 * MIN);
  // Two threads of own use is past the sliver: it still waits, and says why.
  assert.deepEqual(at([desk(60 * MIN)], vm({ free: 2, left: 2, aged: 3 })), [[null, "room on citadel-test-vm: needs 4 threads, 2 free; the PC's own use leaves too little to hold it for"]]);
  // The forgiven thread is given once: a second old job behind the first finds nothing, and no room reads below 0.
  const plain = (id: number, size: number) => job({ id, scheme: PEEK, since: NOW - 60 * MIN, needs: { os: 'windows', session: false, size } });
  assert.deepEqual(at([plain(1, 4), plain(2, 1)], vm()), [
    [1, null],
    [null, 'room on citadel-test-vm: needs 1 thread, 0 free; nothing smaller starts there meanwhile'],
  ]);
});

// #2541 (specs/ci-sizing-from-profiles.md section 6): GitHub hands a runner any waiting job its labels cover, so a swap set's
// runners on a machine are sized biggest first, the n-th as the n-th biggest job, and stop at the first that doesn't fit.
const swapped = (sizes: number[], labels: (k: number) => string[] = () => ['self-hosted', 'peek-auras-ci']) => {
  const jobs = sizes.map((size, k) => job({ id: k + 1, scheme: PEEK, name: `j${k + 1}`, since: NOW - (10 - k) * 1000, needs: { os: 'windows', session: false, size } }));
  swapSets(jobs, (j) => labels(j.id - 1));
  return jobs;
};
const desk = (free: number) => pc({ id: 1, schemes: [PEEK], os: ['windows'], session: false, limit: 64, free });
const started = (ps: { machine: number | null; size?: number }[]) => ps.filter((p) => p.machine !== null).map((p) => p.size);

test('same-label jobs sized 17, 9, 6, 4, 4, 4: 30 threads free starts runners for the 17 and the 9 and no more; 44 free starts all six', () => {
  // Line order is the jobs' own (oldest first), not their size: the runners are sized by how many of the set start before them.
  const jobs = swapped([4, 6, 17, 4, 9, 4]);
  const at30 = place({ jobs, machines: [desk(30)], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(started(at30), [17, 9]);
  assert.equal(at30[2].why, 'room on pc1: needs 6 threads, 4 free; starts after "j2" (job 2), the next biggest of the jobs GitHub may hand its runner', "the 17 waits for the third runner's room: either runner started may take it");
  assert.match(at30[3].why!, /needs 6 threads, 4 free; starts after "j2" \(job 2\), the next biggest of the jobs GitHub may hand its runner/);
  assert.match(at30[5].why!, /needs 6 threads, 4 free; starts after "j2"/, 'a 4 behind the 6 waits for the 6 too, not for 4 free');
  assert.deepEqual(at30[0].after, { id: 3, name: 'j3' }, 'the first runner is booked for the 17 GitHub may hand it');
  assert.deepEqual(started(place({ jobs, machines: [desk(44)], now: NOW, lastStart: new Map(), warm: new Map() })), [17, 9, 6, 4, 4, 4]);
  // A runner of the set already waiting for its job holds the first place: the next one is the 9.
  assert.deepEqual(started(place({ jobs, machines: [desk(9)], now: NOW, lastStart: new Map(), warm: new Map(), runners: new Map([[`1:${jobs[0].swap!.set}`, 1]]) })), [9]);
});

test('a job with a label of its own is a set of one and is placed as itself; one whose labels cover a smaller set still counts it', () => {
  const own = swapped([4, 6, 17], (k) => ['self-hosted', 'peek-auras-ci', `job-${k}`]);
  assert.deepEqual(
    own.map((j) => j.swap),
    [undefined, undefined, undefined],
  );
  assert.deepEqual(started(place({ jobs: own, machines: [desk(10)], now: NOW, lastStart: new Map(), warm: new Map() })), [4, 6]);
  // The bench's own label binds nothing: its runner still covers the build's labels, so the build's 17 sizes it.
  const [bench, build] = swapped([4, 17], (k) => (k === 0 ? ['self-hosted', 'peek-auras-ci', 'job-0'] : ['self-hosted', 'peek-auras-ci']));
  assert.deepEqual(
    bench.swap?.jobs.map((j) => j.size),
    [17, 4],
  );
  assert.equal(build.swap, undefined, "the build's runner can't take the bench");
});

test('property: whichever jobs GitHub hands the runners a look starts, each machine runs no more than the room checked there', () => {
  const labelSets = [['a'], ['a', 'b'], ['a', 'c'], ['a', 'b', 'c']];
  fc.assert(
    fc.property(fc.array(fc.record({ size: fc.integer({ min: 1, max: 20 }), set: fc.integer({ min: 0, max: 3 }) }), { minLength: 1, maxLength: 6 }), fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 1, maxLength: 2 }), (specs, frees) => {
      const jobs = swapped(
        specs.map((s) => s.size),
        (k) => labelSets[specs[k].set],
      );
      const machines = frees.map((free, k) => pc({ id: k + 1, schemes: [PEEK], os: ['windows'], session: false, limit: 64, free }));
      const placed = place({ jobs, machines, now: NOW, lastStart: new Map(), warm: new Map() });
      for (const m of machines) {
        const runners = placed.filter((p) => p.machine === m.id);
        assert.ok(runners.reduce((a, p) => a + p.size!, 0) <= m.free, 'booked within the room checked');
        // The worst handout: distinct waiting jobs, each one its runner's labels cover.
        const covers = (r: PoolJob, j: PoolJob) => labelSets[specs[j.id - 1].set].every((l) => labelSets[specs[r.id - 1].set].includes(l));
        const worst = (k: number, used: Set<PoolJob>): number => (k === runners.length ? 0 : Math.max(0, ...jobs.filter((j) => !used.has(j) && covers(runners[k].job, j)).map((j) => j.needs.size + worst(k + 1, new Set([...used, j])))));
        assert.ok(worst(0, new Set()) <= m.free, `handed jobs fit ${m.name}'s ${m.free} free`);
      }
    }),
  );
});
