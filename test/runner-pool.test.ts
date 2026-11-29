import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { line, needsOf, place, POOL, type PoolJob, type PoolMachine, settle, stepOf } from '../src/runner-pool.ts';

// The pool's line and placing rule (Build 11 P1, specs/one-runner-pool.md sections 3 and 4). Cara, 2026-11-27, #2264's
// card Q2: "Citadel's ships first", "But dont make other schemes or even non-ships wait too long, let them take turns,
// just prio ships and citadel"; and "if a machine doesnt have room, we can wait and load balance, not run the job starved".
const NOW = Date.UTC(2026, 10, 28, 6, 0);
const MIN = 60_000;
const CITADEL = 2;
const PEEK = 5;
const MANDATE = 7;

let nextId = 100;
function job(o: Partial<PoolJob> & { scheme: number }): PoolJob {
  const id = o.id ?? nextId++;
  return { repo: `r/${o.scheme}`, id, run: id, name: `job ${id}`, ship: false, first: false, since: NOW, needs: { os: 'linux', session: false, size: 4 }, ...o };
}
function pc(o: Partial<PoolMachine> & { id: number }): PoolMachine {
  return { name: `pc${o.id}`, priority: null, os: ['windows', 'linux'], session: true, schemes: [CITADEL, PEEK, MANDATE], limit: 16, free: 16, off: null, ...o };
}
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
      [3, null, 'its scheme already runs a desktop job on citadel-test-vm-1, citadel-test-vm-2'],
    ],
    'one each, and the third says why',
  );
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

// ---------- the watcher (P1: watching only) and the poll that feeds it ----------

import { ShipWatch, type PoolSight, type SeenJob } from '../src/ci-ships.ts';
import type { PoolLook, PoolRow, PoolTries } from '../src/db/runner-pool.ts';
import { agentBusy, RunnerPool, learnedSize, machineOfRunner, percentile, runnerCpuOf, type PoolPc, type RunnerCpu } from '../src/runner-pool.ts';
import { Store } from '../src/db.ts';
import { CiLoad } from '../src/ci-load.ts';
import { readFileSync } from 'node:fs';
import { BusyWatch, busyShare, offWords } from '../src/owner-busy.ts';
import { POOL_NAME, poolName } from '../src/runner-slots.ts';

/**
 * A fake GitHub that answers 304 to a path asked again with the ETag it gave, and counts the calls GitHub would count. A
 * repo's pending runs list is empty unless a test gives one, as it mostly is on GitHub.
 */
function github(pages: Record<string, unknown>) {
  const counted: string[] = [];
  const asked: string[] = [];
  const get = async (path: string, etag: string | null) => {
    asked.push(path);
    const body = pages[path] ?? (/^repos\/[^/]+\/[^/]+\/actions\/runs\?status=pending&per_page=20$/.test(path) ? { workflow_runs: [] } : undefined);
    if (body === undefined) return { status: 404, etag: null, body: { message: 'Not Found' } };
    const tag = `"${JSON.stringify(body)}"`;
    if (etag === tag) return { status: 304, etag: tag, body: null };
    counted.push(path);
    return { status: 200, etag: tag, body };
  };
  return { get, counted, asked, pages };
}

test('the job poll asks with ETags: an unchanged answer makes no counted call, and a running run is read again only once it changed', async () => {
  const repo = 'caraminden/peek-auras';
  const queuedRuns = `repos/${repo}/actions/runs?status=queued&per_page=20`;
  const runningRuns = `repos/${repo}/actions/runs?status=in_progress&per_page=50`;
  const jobsOf = (id: number) => `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
  const gh = github({
    [queuedRuns]: { workflow_runs: [{ id: 1, head_branch: 'land/9-x' }] },
    [jobsOf(1)]: { jobs: [{ id: 11, name: 'build', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'], created_at: '2026-11-28T05:00:00Z' }] },
    [runningRuns]: { workflow_runs: [{ id: 2, head_branch: 'main', updated_at: 'a' }] },
    [jobsOf(2)]: {
      jobs: [
        { id: 21, name: 'test', status: 'in_progress', labels: ['self-hosted', 'peek-auras-ci'], runner_name: 'DESK-2', steps: [{ name: 'a', status: 'in_progress' }] },
        { id: 22, name: 'after', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] },
        { id: 23, name: 'hosted', status: 'queued', labels: ['ubuntu-latest'] },
      ],
    },
  });
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.equal(gh.counted.length, 5, 'the first look reads each path once (the pending list too, #2364): the in-progress list serves the ships and the pool');
  assert.deepEqual(
    sights[0].jobs.map((j: SeenJob) => [j.id, j.status, j.runner, j.ship]),
    [
      [11, 'queued', null, true],
      [21, 'in_progress', 'DESK-2', false],
      [22, 'queued', null, false],
    ],
  );
  assert.deepEqual([...sights[0].known].sort(), [`${repo}#1`, `${repo}#2`]);
  // Unchanged: every path answers 304, and the running run's jobs aren't asked at all.
  gh.counted.length = 0;
  gh.asked.length = 0;
  await w.tick(POOL.pollMs);
  assert.deepEqual(gh.counted, []);
  assert.ok(!gh.asked.includes(jobsOf(2)), "a running run GitHub says didn't change isn't read again");
  assert.equal(sights[1].jobs.length, 3, 'its jobs still come from the last read');
  // Its steps moved (a new ETag) but the run didn't: read again once POOL.runningMs has gone by.
  (gh.pages[jobsOf(2)] as { jobs: { steps?: unknown }[] }).jobs[0].steps = [{ name: 'a', status: 'completed' }];
  await w.tick(2 * POOL.pollMs);
  assert.deepEqual(gh.counted, []);
  await w.tick(POOL.runningMs + POOL.pollMs);
  assert.deepEqual(gh.counted, [jobsOf(2)]);
  // The run changed (a job ended): read at once.
  gh.counted.length = 0;
  gh.pages[runningRuns] = { workflow_runs: [{ id: 2, head_branch: 'main', updated_at: 'b' }] };
  (gh.pages[jobsOf(2)] as { jobs: { status?: string }[] }).jobs[0].status = 'completed';
  await w.tick(POOL.runningMs + 2 * POOL.pollMs);
  assert.deepEqual(gh.counted.sort(), [jobsOf(2), runningRuns].sort());
  // Run 1 started between the two lists, so both name it: its job is in sight once.
  gh.pages[runningRuns] = {
    workflow_runs: [
      { id: 1, head_branch: 'land/9-x', updated_at: 'c' },
      { id: 2, head_branch: 'main', updated_at: 'b' },
    ],
  };
  await w.tick(POOL.runningMs + 3 * POOL.pollMs);
  assert.deepEqual(sights.at(-1)!.jobs.filter((j) => j.id === 11).length, 1);
});

test("a queued run's running and finished jobs are in the pool's sight with their runners, so the books see where they ran", async () => {
  // GitHub still lists a run as queued while a job of it runs (Peek's capture, Nov 29: it ran 4 min, the books ended it 9 s in).
  const repo = 'caraminden/peek-auras';
  const gh = github({
    [`repos/${repo}/actions/runs?status=queued&per_page=20`]: { workflow_runs: [{ id: 1, head_branch: 'main' }] },
    [`repos/${repo}/actions/runs/1/jobs?filter=latest&per_page=100`]: {
      jobs: [
        { id: 11, name: 'lane', status: 'completed', labels: ['self-hosted', 'peek-auras-ci'], runner_name: 'pool-m12-w1-j11' },
        { id: 12, name: 'capture', status: 'in_progress', labels: ['self-hosted', 'peek-auras-ci'], runner_name: 'pool-m12-w1-j13' },
        { id: 13, name: 'screen', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] },
        { id: 14, name: 'hosted', status: 'completed', labels: ['ubuntu-latest'], runner_name: 'GitHub Actions 1' },
      ],
    },
    [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: { workflow_runs: [{ id: 1, head_branch: 'main' }] },
  });
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: (m) => assert.deepEqual([...m], [[repo, 1]], 'the queued count is still only the queued job'), pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.deepEqual(
    sights[0].jobs.map((j) => [j.id, j.status, j.runner]),
    [
      [11, 'completed', 'pool-m12-w1-j11'],
      [12, 'in_progress', 'pool-m12-w1-j13'],
      [13, 'queued', null],
    ],
  );
});

test("a run that drops off GitHub's lists is read on its own until its jobs end, so a job starting as its run leaves the queued list is booked where it ran", async () => {
  // Nov 29: every miss after the first fix was a run's first job, ended by the books 6-11 s after GitHub started it: for a
  // look its run was in no list, so its jobs looked gone, and they finished before the next look.
  const repo = 'caraminden/peek-auras';
  const queuedRuns = `repos/${repo}/actions/runs?status=queued&per_page=20`;
  const runningRuns = `repos/${repo}/actions/runs?status=in_progress&per_page=50`;
  const jobsOf = `repos/${repo}/actions/runs/1/jobs?filter=latest&per_page=100`;
  const lane = (o: Record<string, unknown>) => ({ jobs: [{ id: 11, name: 'lane', labels: ['self-hosted', 'peek-auras-ci'], created_at: '2026-11-29T11:39:26Z', ...o }] });
  const gh = github({ [queuedRuns]: { workflow_runs: [{ id: 1, head_branch: 'main' }] }, [runningRuns]: { workflow_runs: [] }, [jobsOf]: lane({ status: 'queued' }) });
  let now = NOW;
  const store = books();
  const m7: PoolPc = { id: 7, name: 'cara-desktop', priority: null, os: ['windows'], session: true, schemes: [PEEK], limit: 8, off: null, hosts: ['DESK'] };
  const pool = new RunnerPool({ scheme: (r) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => null, machines: () => [m7], store, log: () => {}, now: () => now });
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void pool.pass(s) });
  const row = () => store.rows.find((r) => r.job_id === 11)!;
  await w.tick(now);
  assert.equal(row().ended_at, null);
  // It starts on a runner made for another job; its run is in neither list for this look.
  now += POOL.pollMs;
  gh.pages[queuedRuns] = { workflow_runs: [] };
  gh.pages[jobsOf] = lane({ status: 'in_progress', runner_name: 'pool-m7-w1-j12' });
  await w.tick(now);
  assert.deepEqual([row().runner, row().ran_on, row().ended_at], ['pool-m7-w1-j12', 7, null]);
  // It finished, and the run with it, before the run was ever listed as in progress.
  now += POOL.pollMs;
  gh.pages[jobsOf] = lane({ status: 'completed', runner_name: 'pool-m7-w1-j12' });
  await w.tick(now);
  assert.equal(row().ended_at, now);
  // All its jobs ended: it isn't read again.
  gh.asked.length = 0;
  now += POOL.pollMs;
  await w.tick(now);
  assert.ok(!gh.asked.includes(jobsOf));
});

test('a run that drops off the lists having finished in between is read once, and its short job is booked where it ran', async () => {
  const repo = 'caraminden/peek-auras';
  const queuedRuns = `repos/${repo}/actions/runs?status=queued&per_page=20`;
  const jobsOf = `repos/${repo}/actions/runs/1/jobs?filter=latest&per_page=100`;
  const gh = github({
    [queuedRuns]: { workflow_runs: [{ id: 1, head_branch: 'land/9-x' }] },
    [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: { workflow_runs: [] },
    [jobsOf]: { jobs: [{ id: 11, name: 'plan', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] }] },
  });
  let now = NOW;
  const store = books();
  const m7: PoolPc = { id: 7, name: 'cara-desktop', priority: null, os: ['windows'], session: true, schemes: [PEEK], limit: 8, off: null, hosts: ['DESK'] };
  const pool = new RunnerPool({ scheme: (r) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => null, machines: () => [m7], store, log: () => {}, now: () => now });
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void (sights.push(s), pool.pass(s)) });
  await w.tick(now);
  now += POOL.pollMs;
  gh.pages[queuedRuns] = { workflow_runs: [] };
  gh.pages[jobsOf] = { jobs: [{ id: 11, name: 'plan', status: 'completed', labels: ['self-hosted', 'peek-auras-ci'], runner_name: 'pool-m7-w2-j11' }] };
  await w.tick(now);
  const r = store.rows.find((x) => x.job_id === 11)!;
  assert.deepEqual([r.runner, r.ran_on, r.ended_at], ['pool-m7-w2-j11', 7, now]);
  assert.equal(sights.at(-1)!.jobs[0].ship, true, "a ship's run read on its own is still a ship's");
  gh.asked.length = 0;
  await w.tick(now + POOL.pollMs);
  assert.ok(!gh.asked.includes(jobsOf));
  // A run no list names again, with a job that never ends, is read on its own only for POOL.droppedMs, then let go.
  const stuck = `repos/${repo}/actions/runs/2/jobs?filter=latest&per_page=100`;
  gh.pages[queuedRuns] = { workflow_runs: [{ id: 2 }] };
  gh.pages[stuck] = { jobs: [{ id: 21, name: 'stuck', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] }] };
  now += 2 * POOL.pollMs;
  await w.tick(now);
  const listedAt = now;
  gh.pages[queuedRuns] = { workflow_runs: [] };
  gh.pages[stuck] = { jobs: [{ id: 21, name: 'stuck', status: 'in_progress', labels: ['self-hosted', 'peek-auras-ci'], runner_name: 'pool-m7-w3-j21' }] };
  now = listedAt + POOL.droppedMs - 1;
  await w.tick(now);
  assert.equal(store.rows.find((x) => x.job_id === 21)!.ended_at, null);
  gh.asked.length = 0;
  now = listedAt + POOL.droppedMs;
  await w.tick(now);
  assert.ok(!gh.asked.includes(stuck));
  assert.equal(store.rows.find((x) => x.job_id === 21)!.ended_at, now);
});

test("a dropped run whose read fails keeps its jobs open and is read again; after a restart the pool's open runs are followed; a pending run's job stays held (Codex review)", async () => {
  const repo = 'caraminden/peek-auras';
  const queuedRuns = `repos/${repo}/actions/runs?status=queued&per_page=20`;
  const pendingRuns = `repos/${repo}/actions/runs?status=pending&per_page=20`;
  const jobsOf = (id: number) => `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
  const job = (id: number, o: Record<string, unknown>) => ({ jobs: [{ id, name: `job ${id}`, labels: ['self-hosted', 'peek-auras-ci'], ...o }] });
  const gh = github({ [queuedRuns]: { workflow_runs: [{ id: 1 }] }, [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: { workflow_runs: [] }, [pendingRuns]: { workflow_runs: [{ id: 3 }] }, [jobsOf(1)]: job(11, { status: 'queued' }), [jobsOf(3)]: job(31, { status: 'queued' }) });
  let now = NOW;
  const store = books();
  const m7: PoolPc = { id: 7, name: 'cara-desktop', priority: null, os: ['windows'], session: true, schemes: [PEEK], limit: 8, off: null, hosts: ['DESK'] };
  const deps = () => ({ scheme: (r: string) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => null, machines: () => [m7], store, log: () => {}, now: () => now });
  let pool = new RunnerPool(deps());
  const sights: PoolSight[] = [];
  const watch = () => new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: () => {}, openRuns: (r) => pool.openRuns(r), pool: (s) => void (sights.push(s), pool.pass(s)) });
  let w = watch();
  const row = (id: number) => store.rows.find((r) => r.job_id === id)!;
  await w.tick(now);
  // Both runs drop off the lists; run 1's read fails (a 404 here, a 502 live): its job stays open. Run 3 was pending: its job stays held.
  now += POOL.pollMs;
  gh.pages[queuedRuns] = { workflow_runs: [] };
  gh.pages[pendingRuns] = { workflow_runs: [] };
  delete gh.pages[jobsOf(1)];
  await w.tick(now);
  assert.equal(row(11).ended_at, null);
  assert.equal(sights.at(-1)!.jobs.find((j) => j.id === 31)?.pending, true);
  now += POOL.pollMs;
  gh.pages[jobsOf(1)] = job(11, { status: 'completed', runner_name: 'pool-m7-w1-j11' });
  await w.tick(now);
  assert.deepEqual([row(11).ran_on, row(11).ended_at], [7, now]);
  // A restart: a new pool and watcher, with run 3's job open in the books and its run on no list. It finished meanwhile.
  pool = new RunnerPool(deps());
  w = watch();
  gh.pages[jobsOf(3)] = job(31, { status: 'completed', runner_name: 'pool-m7-w2-j31' });
  now += POOL.pollMs;
  await w.tick(now);
  assert.deepEqual([row(31).ran_on, row(31).ended_at], [7, now]);
});

test("the books record where a job ran when its runner was made for another job, or it was first seen finished, and a finished job's row isn't opened again", () => {
  const repo = 'caraminden/peek-auras';
  let now = NOW;
  const store = books();
  const vm: PoolPc = { id: 12, name: 'VM-2', priority: null, os: ['windows'], session: true, schemes: [PEEK], limit: 8, off: null, hosts: ['VM-2'] };
  const pool = new RunnerPool({ scheme: (r) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => null, machines: () => [vm], store, log: () => {}, now: () => now });
  const j = (id: number, o: Partial<SeenJob> = {}): SeenJob => ({ repo, id, run: 1, name: `job ${id}`, labels: ['self-hosted', 'peek-auras-ci'], ship: false, created: NOW - MIN, status: 'queued', runner: null, ...o });
  const sight = (jobs: SeenJob[]): PoolSight => ({ jobs, runs: new Set([`${repo}#1`]), known: new Set([`${repo}#1`]), repos: new Set([repo]) });
  const row = (id: number) => store.rows.find((r) => r.job_id === id)!;
  pool.pass(sight([j(1), j(2), j(3)]));
  // Job 2 runs on the runner made for job 3 (a swap); job 1 ran and finished between two looks.
  now += POOL.pollMs;
  pool.pass(sight([j(1, { status: 'completed', runner: 'pool-m12-w1-j1' }), j(2, { status: 'in_progress', runner: 'pool-m12-w1-j3' }), j(3)]));
  assert.deepEqual([row(1).runner, row(1).ran_on, row(1).started_at, row(1).ended_at], ['pool-m12-w1-j1', 12, now, now]);
  assert.deepEqual([row(2).runner, row(2).ran_on, row(2).ended_at], ['pool-m12-w1-j3', 12, null]);
  // Both finished: GitHub keeps listing them in the run, and neither row opens again; a finished job never seen gets no row.
  now += POOL.pollMs;
  pool.pass(sight([j(1, { status: 'completed', runner: 'pool-m12-w1-j1' }), j(2, { status: 'completed', runner: 'pool-m12-w1-j3' }), j(3), j(4, { status: 'completed', runner: 'pool-m12-w1-j4' })]));
  now += POOL.pollMs;
  pool.pass(sight([j(1, { status: 'completed', runner: 'pool-m12-w1-j1' }), j(2, { status: 'completed', runner: 'pool-m12-w1-j3' }), j(3)]));
  assert.deepEqual([row(1).ended_at, row(2).ended_at, row(2).ran_on], [NOW + POOL.pollMs, NOW + 2 * POOL.pollMs, 12]);
  assert.equal(row(3).ended_at, null);
  assert.equal(
    store.rows.find((r) => r.job_id === 4),
    undefined,
  );
});

test("the pool reads every queued run's jobs, past the five the queued counts read", async () => {
  const repo = 'caraminden/peek-auras';
  const runs = Array.from({ length: 7 }, (_, k) => ({ id: k + 1, head_branch: 'main' }));
  const pages: Record<string, unknown> = { [`repos/${repo}/actions/runs?status=queued&per_page=20`]: { workflow_runs: runs }, [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: { workflow_runs: [] } };
  for (const r of runs) pages[`repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100`] = { jobs: [{ id: r.id * 10, name: 'build', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] }] };
  const gh = github(pages);
  const sights: PoolSight[] = [];
  let counts = new Map<string, number>();
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: (q) => void (counts = q), pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.deepEqual(
    sights[0].jobs.map((j) => j.id),
    [10, 20, 30, 40, 50, 60, 70],
  );
  assert.equal(counts.get(repo), 5, 'the queued counts read as before');
});

test("a repo whose scheme isn't on the pool costs GitHub what it did without the pool: five queued runs' jobs, no in-progress list, nothing in the pool's sight", async () => {
  const [off, on] = ['caraminden/peek-auras', 'caraminden/delve'];
  const runs = Array.from({ length: 7 }, (_, k) => ({ id: k + 1, head_branch: 'main' }));
  const pages: Record<string, unknown> = {};
  for (const repo of [off, on]) {
    pages[`repos/${repo}/actions/runs?status=queued&per_page=20`] = { workflow_runs: runs };
    pages[`repos/${repo}/actions/runs?status=in_progress&per_page=50`] = { workflow_runs: [] };
    for (const r of runs) pages[`repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100`] = { jobs: [{ id: r.id * 10, name: 'build', status: 'queued', labels: ['self-hosted', 'ci'] }] };
  }
  const gh = github(pages);
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [off, on], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s), pooled: (repo) => repo === on });
  await w.tick(0);
  const asked = (repo: string) => gh.asked.filter((p) => p.includes(repo));
  // What ShipWatch asked before the pool existed, for the same repo.
  const before = github(pages);
  await new ShipWatch({ repos: () => [off], as: () => ({}), send: () => {}, get: before.get, log: () => {}, queued: () => {} }).tick(0);
  assert.deepEqual(asked(off), before.asked);
  assert.ok(asked(on).length > before.asked.length, 'the pooled repo reads all seven runs and the in-progress list too');
  // Read, with nothing listed: a job the pool still had open for it (its scheme just switched off) ends, never stays open for good.
  assert.deepEqual([...sights[0].repos].sort(), [on, off].sort());
  assert.ok(sights[0].jobs.length === 7 && sights[0].jobs.every((j) => j.repo === on));
  assert.ok([...sights[0].runs].every((r) => r.startsWith(`${on}#`)));
});

test("a job GitHub made in a run it still lists as pending is in the pool's sight, marked pending, read once (#2364)", async () => {
  // Nov 28 23:50 PST: Peek's desktop run 46238141901 had its plan job made (GitHub showed it started) while the run stayed
  // pending in its concurrency group; neither the queued nor the in-progress list named it, so the pool never saw the job.
  const repo = 'caraminden/peek-auras';
  const pendingRuns = `repos/${repo}/actions/runs?status=pending&per_page=20`;
  const jobsOf = (id: number) => `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
  const gh = github({
    [`repos/${repo}/actions/runs?status=queued&per_page=20`]: { workflow_runs: [] },
    [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: { workflow_runs: [] },
    [pendingRuns]: {
      workflow_runs: [
        { id: 5, head_branch: 'main' },
        { id: 6, head_branch: 'main' },
      ],
    },
    [jobsOf(5)]: { jobs: [{ id: 51, name: 'plan', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'], created_at: '2026-11-29T07:50:10Z' }] },
    [jobsOf(6)]: { jobs: [] },
  });
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.deepEqual(
    sights[0].jobs.map((j) => [j.id, j.name, j.status, !!j.pending]),
    [[51, 'plan', 'queued', true]],
  );
  assert.ok(sights[0].repos.has(repo));
  assert.deepEqual([...sights[0].known].sort(), [`${repo}#5`, `${repo}#6`], 'both pending runs are read, so a job gone from one ends');
  // Unchanged: answered 304, nothing counted.
  gh.counted.length = 0;
  await w.tick(POOL.pollMs);
  assert.deepEqual(gh.counted, []);
  assert.equal(sights[1].jobs.length, 1);
});

test("a pending run's job is held with GitHub's reason, logged, and in the books, and starts once its run does (#2364)", async () => {
  const w = poolWorld({ pooled: new Set([PEEK]), limit: 16 });
  const plan = (o: Partial<SeenJob> = {}) => w.j(w.peek, 51, { name: 'plan', ...o });
  const v = w.pool.pass(w.sight([plan({ pending: true })]));
  assert.equal(w.starts.length, 0, 'no runner for a job GitHub hands out to none');
  assert.match(v.line[0].why!, /^GitHub still has its run pending/);
  assert.ok(
    w.logs.some((l) => /"plan" \(job 51\) waits: GitHub still has its run pending/.test(l)),
    'the journal says why, so the next one can be read',
  );
  assert.ok(
    w.store.rows.some((r) => r.job_id === 51),
    'it has a row in the books',
  );
  assert.equal(v.line[0].place, 1, 'last in line, numbered');
  // GitHub starts the run: the job starts as any other.
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([plan()]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [51],
  );
});

test("a pending run's desktop job takes no room or screen from one that can run (#2364, Codex review)", () => {
  const w = poolWorld({ pooled: new Set([PEEK]), limit: 8 });
  const desk = (id: number, o: Partial<SeenJob> = {}) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'], ...o });
  // The pending one is older, so it would be first in line.
  const v = w.pool.pass(w.sight([desk(51, { pending: true, created: NOW - 600_000, labels: ['self-hosted', 'peek-auras-desktop', 'citadel-heavy-suite'] }), desk(52)]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [52],
  );
  assert.deepEqual(
    v.line.map((x) => [x.id, x.starting]),
    [
      [52, true],
      [51, false],
    ],
  );
});

test("a failed read isn't passed off as new: the repo isn't counted as read, so no job is ended on it", async () => {
  const repo = 'caraminden/peek-auras';
  const runningRuns = `repos/${repo}/actions/runs?status=in_progress&per_page=50`;
  const gh = github({ [`repos/${repo}/actions/runs?status=queued&per_page=20`]: { workflow_runs: [] }, [runningRuns]: { workflow_runs: [] } });
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), send: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.ok(sights[0].repos.has(repo));
  delete gh.pages[runningRuns];
  await w.tick(POOL.pollMs);
  assert.ok(!sights[1].repos.has(repo), 'the in-progress list failed: none of its jobs can be called ended');
});

/** An in-memory pool_jobs with the store's three calls. */
function books(rows: PoolRow[] = []) {
  const looks: PoolLook[] = [];
  return {
    looks,
    rows,
    poolLook(l: PoolLook) {
      looks.push(l);
      for (const r of l.seen) {
        const had = rows.find((x) => x.repo === r.repo && x.job_id === r.job_id);
        if (had) had.ended_at = null;
        else rows.push({ ...r, placed_machine: null, placed_at: null, runner: null, ran_on: null, started_at: null, ended_at: null, cores: null });
      }
      for (const r of l.placed) Object.assign(rows.find((x) => x.repo === r.repo && x.job_id === r.job_id)!, { placed_machine: r.machine, placed_at: l.at });
      for (const r of l.ran) Object.assign(rows.find((x) => x.repo === r.repo && x.job_id === r.job_id)!, { runner: r.runner, ran_on: r.ran_on, started_at: r.started_at, ...(r.size === undefined ? {} : { size: r.size }) });
      for (const r of l.ended) Object.assign(rows.find((x) => x.repo === r.repo && x.job_id === r.job_id)!, { ended_at: l.at, ...(r.cores == null ? {} : { cores: r.cores }) });
    },
    tries: {} as Record<string, PoolTries>,
    poolTries() {
      return structuredClone(this.tries);
    },
    poolSaveTries(t: Record<string, PoolTries>) {
      this.tries = structuredClone(t);
    },
    poolOpen: () => rows.filter((r) => r.ended_at === null),
    poolLastStarts: () => [],
    poolMeasured: (runs: number) => {
      const out: { repo: string; name: string; cores: number }[] = [];
      for (const r of rows.filter((x) => x.cores !== null && x.ended_at !== null).sort((a, b) => b.ended_at! - a.ended_at!)) if (out.filter((o) => o.repo === r.repo && o.name === r.name).length < runs) out.push({ repo: r.repo, name: r.name, cores: r.cores! });
      return out;
    },
  };
}

test('the watcher keeps the books, counts running jobs as used room, and logs each would-start once', () => {
  const repo = 'caraminden/peek-auras';
  let now = NOW;
  const logs: string[] = [];
  const store = books();
  const desk: PoolPc = { id: 1, name: 'cara-desktop', priority: null, os: ['windows'], session: true, schemes: [PEEK], limit: 8, off: null, hosts: ['DESK'] };
  const pool = new RunnerPool({ scheme: (r) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => 'caraminden/claude-coordinator', machines: () => [desk], store, log: (l) => logs.push(l), now: () => now });
  const j = (id: number, o: Partial<SeenJob> = {}): SeenJob => ({ repo, id, run: id, name: `job ${id}`, labels: ['self-hosted', 'peek-auras-ci'], ship: false, created: NOW - 60_000, status: 'queued', runner: null, ...o });
  const sight = (jobs: SeenJob[], runs = jobs.map((x) => x.run)): PoolSight => ({ jobs, runs: new Set(runs.map((r) => `${repo}#${r}`)), known: new Set(runs.map((r) => `${repo}#${r}`)), repos: new Set([repo]) });

  let v = pool.pass(sight([j(1), j(2), j(3)]));
  assert.deepEqual(
    v.line.map((x) => [x.id, x.machine, x.why]),
    [
      [1, 'cara-desktop', null],
      [2, 'cara-desktop', null],
      [3, null, 'room on cara-desktop: needs 4 threads, 0 free'],
    ],
  );
  assert.equal(store.rows.length, 3);
  assert.deepEqual(
    store.rows.map((r) => r.placed_machine),
    [1, 1, null],
    'placed where',
  );
  assert.equal(logs.length, 2);
  assert.match(logs[0], /^Runner pool \(watching\): would start caraminden\/peek-auras "job 1" \(job 1\) on cara-desktop, place 1 of 3$/);
  // The same look again: nothing new written or logged.
  now += POOL.pollMs;
  pool.pass(sight([j(1), j(2), j(3)]));
  assert.equal(store.looks.length, 1);
  assert.equal(logs.length, 2);
  // A standing runner on DESK took job 1: booked to the machine, and its 4 threads are in use.
  now += POOL.pollMs;
  v = pool.pass(sight([j(1, { status: 'in_progress', runner: 'DESK-2' }), j(2), j(3)]));
  assert.deepEqual(
    store.rows.find((r) => r.job_id === 1),
    { ...store.rows.find((r) => r.job_id === 1)!, runner: 'DESK-2', ran_on: 1, started_at: now, ended_at: null },
  );
  assert.deepEqual(
    v.line.map((x) => [x.id, x.machine]),
    [
      [2, 'cara-desktop'],
      [3, null],
    ],
  );
  // Job 1's run is gone from the lists: it ended, and its room is free again. Job 3's run is listed but unread: still open.
  now += POOL.pollMs;
  const s = sight([j(2)], [2]);
  s.runs.add(`${repo}#3`);
  v = pool.pass(s);
  assert.equal(store.rows.find((r) => r.job_id === 1)!.ended_at, now);
  assert.equal(store.rows.find((r) => r.job_id === 3)!.ended_at, null);
  assert.equal(v.watching, true);
  // Job 1 listed again (its run had fallen off a list): its row opens again.
  now += POOL.pollMs;
  pool.pass(sight([j(1, { status: 'in_progress', runner: 'DESK-2' }), j(2)], [1, 2, 3]));
  assert.equal(store.rows.find((r) => r.job_id === 1)!.ended_at, null);
});

test('ended pool_jobs rows go after POOL.keepMs; open rows and recent ended ones stay', () => {
  const store = new Store(':memory:');
  const job = (job_id: number) => ({ repo: 'o/peek', job_id, run_id: 9, project_id: PEEK, name: `job ${job_id}`, labels: '[]', size: 4, ship: 0, first_seen: NOW });
  store.poolLook({ seen: [job(1), job(2), job(3)], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 1 }], at: NOW });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 2 }], at: NOW + POOL.keepMs });
  store.poolPrune(NOW + 1);
  const left = () => (store.db.prepare('SELECT job_id FROM pool_jobs ORDER BY job_id').all() as { job_id: number }[]).map((r) => r.job_id);
  assert.deepEqual(left(), [2, 3], 'job 1 ended a keepMs ago; 2 just now; 3 is open');
});

test("the prune keeps each kind's newest measured runs, however old: a weekly job's size outlives keepMs (#2333)", () => {
  const store = new Store(':memory:');
  const job = (job_id: number, name: string) => ({ repo: 'o/peek', job_id, run_id: job_id, project_id: PEEK, name, labels: '[]', size: 4, ship: 0, first_seen: NOW });
  store.poolLook({ seen: [job(1, 'weekly'), job(2, 'weekly'), job(3, 'weekly'), job(4, 'lint')], ran: [], placed: [], ended: [], at: NOW });
  store.poolLook({ seen: [], ran: [{ repo: 'o/peek', job_id: 4, runner: 'r', ran_on: 1, started_at: NOW, size: 6 }], placed: [], ended: [], at: NOW });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 1, cores: 5 }], at: NOW + 1 });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 2, cores: 6 }], at: NOW + 2 });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 3 }], at: NOW + 3 });
  store.poolPrune(NOW + POOL.keepMs, 1);
  const left = () => (store.db.prepare('SELECT job_id, size FROM pool_jobs ORDER BY job_id').all() as { job_id: number; size: number }[]).map((r) => [r.job_id, r.size]);
  assert.deepEqual(
    left(),
    [
      [2, 4],
      [4, 6],
    ],
    "2 is weekly's newest measured run; 1 is older, 3 unmeasured; 4 is open and booked at the size it started at",
  );
  store.db.close();
});

// P3 (#2275): the pool starts one-job runners for a scheme switched to it; the rest it only watches.
const TOC = 9;
function poolWorld(o: { pooled?: Set<number>; standing?: Set<string>; limit?: number; store?: ReturnType<typeof books>; at?: number; more?: PoolPc[] } = {}) {
  const toc = 'caraminden/theory-of-crafting';
  const peek = 'caraminden/peek-auras';
  let now = o.at ?? NOW;
  const logs: string[] = [];
  const starts: { repo: string; slot: number; labels: string[]; job: number; machine: number; os: string }[] = [];
  const names: string[] = [];
  const answers: ((r: { ok: boolean; output: string } | Error) => void)[] = [];
  const store = o.store ?? books();
  const desk: PoolPc = { id: 1, name: 'cara-desktop', priority: null, os: ['windows', 'linux'], session: true, schemes: [TOC, PEEK], limit: o.limit ?? 8, off: null, hosts: ['DESK'] };
  const pool = new RunnerPool({
    scheme: (r) => (r === toc ? { id: TOC, name: 'Theory of Crafting' } : r === peek ? { id: PEEK, name: 'Peek Auras' } : null),
    first: () => 'caraminden/claude-coordinator',
    machines: () => [desk, ...(o.more ?? [])],
    store,
    log: (l) => logs.push(l),
    now: () => now,
    pooled: (id) => (o.pooled ?? new Set([TOC])).has(id),
    standing: (r) => (o.standing?.has(r) ? ['on cara-desktop'] : []),
    start: (ask) => {
      starts.push({ repo: ask.repo, slot: ask.slot, labels: ask.labels, job: ask.job, machine: ask.machine, os: ask.os });
      names.push(poolName(ask.machine, ask.os, ask.slot, ask.job, ask.again));
      return new Promise((resolve, reject) => answers.push((r) => (r instanceof Error ? reject(r) : resolve({ name: '', ...r }))));
    },
  });
  const j = (repo: string, id: number, o2: Partial<SeenJob> = {}): SeenJob => ({ repo, id, run: id, name: `job ${id}`, labels: repo === toc ? ['self-hosted', 'theory-of-crafting-ci-linux'] : ['self-hosted', 'peek-auras-ci'], ship: false, created: NOW - 60_000, status: 'queued', runner: null, ...o2 });
  const sight = (jobs: SeenJob[]): PoolSight => {
    const runs = new Set(jobs.map((x) => `${x.repo}#${x.run}`));
    return { jobs, runs, known: new Set(runs), repos: new Set([toc, peek]) };
  };
  return { toc, peek, pool, starts, names, answers, logs, j, sight, tick: (ms: number) => (now += ms), now: () => now, desk, store };
}

test("a pool scheme's placed job gets a one-job runner in the lowest free slot, with its exact labels, booked so the next look starts no second (Build 11 P3)", async () => {
  const w = poolWorld();
  let v = w.pool.pass(w.sight([w.j(w.toc, 11), w.j(w.toc, 12), w.j(w.toc, 13)]));
  assert.deepEqual(
    w.starts.map((s) => [s.job, s.slot, s.os, s.machine]),
    [
      [11, 1, 'linux', 1],
      [12, 2, 'linux', 1],
    ],
    'two fit in 8 threads, slots 1 and 2',
  );
  assert.deepEqual(w.starts[0].labels, ['self-hosted', 'theory-of-crafting-ci-linux'], 'the runner gets exactly the labels the job asks for');
  assert.deepEqual(
    v.line.map((x) => [x.id, x.place, x.starting, x.machine, x.pool]),
    [
      [11, 0, true, 'cara-desktop', true],
      [12, 0, true, 'cara-desktop', true],
      [13, 1, false, null, true],
    ],
  );
  assert.match(v.line[2].why!, /^room on cara-desktop: needs 4 threads, 0 free/, 'the starting runners hold their room');
  assert.deepEqual(
    v.machines[0].running.map((r) => [r.name, r.starting, r.pool]),
    [
      ['job 11', true, true],
      ['job 12', true, true],
    ],
  );
  assert.equal(v.machines[0].used, 8);
  // The same look again: nothing new is started.
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([w.j(w.toc, 11), w.j(w.toc, 12), w.j(w.toc, 13)]));
  assert.equal(w.starts.length, 2);
  // Job 11 runs on its runner: its room is counted once, from the running job. Job 12's runner ends without a job (the agent's report): its slot and room are free again, so job 12 starts again in slot 2, and 13 still has no room.
  w.pool.onSlot({ runner: 'pool-m1-l2-j12', event: 'stopped' });
  w.tick(POOL.pollMs);
  v = w.pool.pass(w.sight([w.j(w.toc, 11, { status: 'in_progress', runner: 'pool-m1-l1-j11' }), w.j(w.toc, 12), w.j(w.toc, 13)]));
  assert.deepEqual(
    w.starts.slice(2).map((s) => [s.job, s.slot]),
    [[12, 2]],
  );
  assert.equal(v.machines[0].used, 8);
  assert.deepEqual(
    v.machines[0].running.map((r) => [r.name, r.starting]),
    [
      ['job 11', false],
      ['job 12', true],
    ],
  );
  // Job 11 ends: its runner is forgotten with it, and job 13 starts in slot 1, the warm one.
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([w.j(w.toc, 12), w.j(w.toc, 13)]));
  assert.deepEqual(w.starts.at(-1), { ...w.starts.at(-1)!, job: 13, slot: 1 });
});

test("each waiting pool job's reason is logged when it changes, not every look, so a stall can be read afterwards (#2362)", () => {
  const w = poolWorld({ limit: 4 });
  const waits = () => w.logs.filter((l) => l.includes(' waits: '));
  const jobs = () => w.sight([w.j(w.toc, 11), w.j(w.toc, 12), w.j(w.toc, 13), w.j(w.peek, 21)]);
  w.pool.pass(jobs());
  assert.deepEqual(
    waits(),
    ['Runner pool: caraminden/theory-of-crafting "job 12" (job 12) waits: room on cara-desktop: needs 4 threads, 0 free', 'Runner pool: caraminden/theory-of-crafting "job 13" (job 13) waits: room on cara-desktop: needs 4 threads, 0 free'],
    "job 11 started; Peek's job is its standing runners', which take it, so it isn't the pool's to explain",
  );
  w.tick(POOL.pollMs);
  w.pool.pass(jobs());
  assert.equal(waits().length, 2, 'the same reasons again: nothing new');
  w.desk.off = 'is stepping back: only 3.8 GB of memory free, and the next job needs 4 GB';
  w.tick(POOL.pollMs);
  w.pool.pass(jobs());
  assert.deepEqual(waits().slice(2), [
    'Runner pool: caraminden/theory-of-crafting "job 12" (job 12) waits: cara-desktop is stepping back: only 3.8 GB of memory free, and the next job needs 4 GB',
    'Runner pool: caraminden/theory-of-crafting "job 13" (job 13) waits: cara-desktop is stepping back: only 3.8 GB of memory free, and the next job needs 4 GB',
  ]);
  w.desk.off = 'is stepping back: only 3.6 GB of memory free, and the next job needs 4 GB';
  w.tick(POOL.pollMs);
  w.pool.pass(jobs());
  assert.equal(waits().length, 4, 'only a number moved: the same reason');
  for (const name of ['citadel-test-vm-1', 'citadel-test-vm-2']) {
    w.desk.name = name;
    w.tick(POOL.pollMs);
    w.pool.pass(jobs());
  }
  assert.equal(waits().length, 8, "a machine's name is no number: another machine is another reason");
  assert.match(waits()[7], /waits: citadel-test-vm-2 is stepping back: only 3\.6 GB/);
});

test("a runner that doesn't start frees its room, says why on the job, and is tried again after a minute (Build 11 P3)", async () => {
  const w = poolWorld();
  w.pool.pass(w.sight([w.j(w.toc, 11)]));
  w.answers[0]({ ok: false, output: 'starting slot\nthe runner copy is 30 days old\n' });
  await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
  w.tick(POOL.pollMs);
  let v = w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.equal(w.starts.length, 1, 'not again within the minute');
  assert.match(v.line[0].why!, /its runner didn't start \(the runner copy is 30 days old\)/);
  assert.equal(v.machines[0].used, 0);
  assert.ok(w.logs.some((l) => l.startsWith("Runner pool: couldn't start pool-m1-l1-j11")));
  w.tick(POOL.startAgainMs);
  v = w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.equal(w.starts.length, 2);
  assert.equal(v.line[0].starting, true);
});

test('a machine that refuses its last 3 starts in a row stops counting as able, says why, and one start that works makes it able again (#2320)', async () => {
  const w = poolWorld();
  assert.deepEqual(w.pool.able(TOC), ['cara-desktop']);
  const refuse = async (job: number) => {
    w.pool.pass(w.sight([w.j(w.toc, job)]));
    w.answers.at(-1)!({ ok: false, output: 'refused: this agent only adds, lists and removes runners (got op "start")\n' });
    await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
    w.tick(POOL.startAgainMs);
  };
  await refuse(11);
  await refuse(11);
  assert.deepEqual(w.pool.able(TOC), ['cara-desktop'], 'two refusals: still able');
  await refuse(11);
  assert.deepEqual(w.pool.able(TOC), [], 'three in a row: not able');
  assert.match(w.pool.refusals(TOC)[0].why, /this agent only adds, lists and removes runners/);
  assert.equal(w.pool.refusals(TOC)[0].machine, 'cara-desktop');
  // The pool keeps trying; one start that works clears it at once.
  w.pool.pass(w.sight([w.j(w.toc, 11)]));
  w.answers.at(-1)!({ ok: true, output: '' });
  await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
  assert.deepEqual(w.pool.able(TOC), ['cara-desktop']);
  assert.deepEqual(w.pool.refusals(TOC), []);
});

test("an agent busy with another start, or draining to update, isn't refusing: it never makes the machine unable (#2360)", async () => {
  const w = poolWorld();
  for (const busy of ['runner agent: busy with start for scheme 3, slot 5; try again when it ends', 'runner agent: draining slots to update the runner copy; try again when it ends', 'runner agent: busy with start for scheme 1, slot 2; try again when it ends']) {
    w.pool.pass(w.sight([w.j(w.toc, 11)]));
    w.answers.at(-1)!({ ok: false, output: `${busy}\n` });
    await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
    w.tick(POOL.startAgainMs);
  }
  assert.equal(w.starts.length, 3, 'each was tried again');
  assert.deepEqual(w.pool.able(TOC), ['cara-desktop']);
  assert.deepEqual(w.pool.refusals(TOC), []);
  assert.equal(agentBusy('refused: this agent only adds, lists and removes runners (got op "start")'), false);
});

test("a standing scheme's jobs are only watched and take none of the pool's room; standing runners' running jobs do (Build 11 P3)", () => {
  const w = poolWorld();
  // Peek's two waiting jobs are older but on standing runners: Theory of Crafting's job still starts. Taking turns, ToC's job
  // comes between Peek's two, so to the watcher Peek's second has no room left.
  const v = w.pool.pass(w.sight([w.j(w.peek, 1, { created: NOW - 5 * 60_000 }), w.j(w.peek, 2, { created: NOW - 4 * 60_000 }), w.j(w.toc, 11)]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [11],
  );
  assert.deepEqual(
    v.line.filter((x) => !x.pool).map((x) => [x.id, x.machine]),
    [
      [1, 'cara-desktop'],
      [2, null],
    ],
    'Peek still shows where the pool would start it',
  );
  assert.ok(w.logs.some((l) => /^Runner pool \(watching\): would start caraminden\/peek-auras "job 1"/.test(l)));
  // Peek's standing runner on DESK runs job 1: 4 of the 8 threads, so with ToC's starting one the machine is full.
  w.tick(POOL.pollMs);
  const v2 = w.pool.pass(w.sight([w.j(w.peek, 1, { status: 'in_progress', runner: 'DESK-2' }), w.j(w.toc, 11), w.j(w.toc, 12)]));
  assert.equal(w.starts.length, 1, "no room for ToC's second job");
  assert.match(v2.line.find((x) => x.id === 12)!.why!, /0 free/);
  assert.deepEqual(
    v2.machines[0].running.map((r) => [r.repo, r.pool]),
    [
      [w.peek, false],
      [w.toc, true],
    ],
  );
});

test('a pool scheme whose standing runners are still on a PC starts nothing yet, and says so (Build 11 P3)', () => {
  const w = poolWorld({ standing: new Set(['caraminden/theory-of-crafting']) });
  const v = w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.equal(w.starts.length, 0);
  assert.match(v.line[0].why!, /standing runners are still there \(on cara-desktop\); the pool starts its jobs once they're gone/);
  assert.equal(v.line[0].pool, true);
});

test("which machines could take a pool scheme's jobs: lending it CI, not off, and able to run each job it has waiting", () => {
  const w = poolWorld();
  assert.deepEqual(w.pool.able(TOC), ['cara-desktop']);
  assert.deepEqual(w.pool.able(42), []);
  // A Windows-only PC can't take ToC's waiting Linux job, so ToC isn't fine there; nor a desktop job where nobody is signed in (P6).
  w.desk.os = ['windows'];
  w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.deepEqual(w.pool.able(TOC), []);
  w.desk.os = ['windows', 'linux'];
  w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.deepEqual(w.pool.able(TOC), ['cara-desktop']);
  w.pool.pass(w.sight([w.j(w.toc, 12, { labels: ['self-hosted', 'theory-of-crafting-desktop'] })]));
  assert.deepEqual(w.pool.able(TOC), ['cara-desktop'], 'a desktop job runs in the signed-in session there');
  w.desk.session = false;
  assert.deepEqual(w.pool.able(TOC), []);
  w.desk.session = true;
  w.pool.pass(w.sight([]));
  w.desk.off = 'is offline';
  assert.deepEqual(w.pool.able(TOC), []);
});

test("a paused PC's plain jobs aren't fine because a test-box VM is on: the VM takes only desktop and perf jobs while the PC can run them (#2363 follow-up)", () => {
  const vm: PoolPc = { id: 12, name: 'citadel-test-vm', priority: null, os: ['windows'], session: true, schemes: [PEEK], limit: 6, off: null, hosts: ['VM'] };
  const w = poolWorld({ pooled: new Set([PEEK]), more: [vm] });
  w.desk.session = false;
  w.desk.off = 'is paused';
  w.pool.pass(w.sight([w.j(w.peek, 31)]));
  assert.deepEqual(w.pool.able(PEEK), [], 'its build waits for cara-desktop');
  w.pool.pass(w.sight([w.j(w.peek, 32, { labels: ['self-hosted', 'peek-auras-desktop'] })]));
  assert.deepEqual(w.pool.able(PEEK), ['citadel-test-vm'], "a desktop job is the VM's");
  w.desk.off = null;
  w.pool.pass(w.sight([w.j(w.peek, 31)]));
  assert.deepEqual(w.pool.able(PEEK), ['cara-desktop', 'citadel-test-vm']);
});

test("the ship scripts' room for a label: a pool scheme's machines that could take it, and those running no pool job; null when GitHub's runners count (#2305)", () => {
  const w = poolWorld({ standing: new Set(['caraminden/peek-auras']) });
  const linux = 'theory-of-crafting-ci-linux';
  assert.deepEqual(w.pool.room('CaraMinden/Theory-of-Crafting', linux), { able: 1, free: 1 }, 'any case, as GitHub has it');
  assert.deepEqual(w.pool.room(w.toc, `${linux}-check`), { able: 1, free: 1 }, 'the check and side labels are Linux jobs too');
  assert.equal(w.pool.room(w.peek, 'peek-auras-ci'), null, "not on the pool: GitHub's count");
  assert.equal(w.pool.room('someone/else', linux), null, 'no scheme has the repo');
  assert.equal(poolWorld({ pooled: new Set([TOC, PEEK]), standing: new Set(['caraminden/peek-auras']) }).pool.room(w.peek, 'peek-auras-ci'), null, 'standing runners still there take its jobs');
  w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.equal(w.starts.length, 1);
  assert.deepEqual(w.pool.room(w.toc, linux), { able: 1, free: 0 }, 'a job starting there leaves it able but not free');
  w.desk.os = ['windows'];
  assert.deepEqual(w.pool.room(w.toc, linux), { able: 0, free: 0 }, 'no machine runs Linux');
  w.desk.os = ['windows', 'linux'];
  w.desk.session = false;
  assert.deepEqual(w.pool.room(w.toc, 'theory-of-crafting-desktop'), { able: 0, free: 0 }, 'a desktop job needs a signed-in test-box VM');
  w.desk.off = 'is offline';
  assert.deepEqual(w.pool.room(w.toc, linux), { able: 0, free: 0 }, 'an offline machine takes nothing');
  const vm: PoolPc = { id: 12, name: 'citadel-test-vm', priority: null, os: ['windows'], session: true, schemes: [TOC], limit: 6, off: null, hosts: ['VM'] };
  const v = poolWorld({ more: [vm] });
  v.desk.session = false;
  assert.deepEqual(v.pool.room(v.toc, 'theory-of-crafting-ci'), { able: 1, free: 1 }, 'as able(): a plain job leaves the test-box VM be while a PC can run it (#2363)');
  assert.deepEqual(v.pool.room(v.toc, 'theory-of-crafting-desktop'), { able: 1, free: 1 }, "a desktop job is the VM's");
});

test('a runner that took its job but is never seen running on it (too short to read, or its end report lost) gives its room back after a while (Build 11 P3)', () => {
  const w = poolWorld();
  w.pool.pass(w.sight([w.j(w.toc, 11)]));
  assert.equal(w.starts.length, 1);
  w.pool.onSlot({ runner: 'pool-m1-l1-j11', event: 'took' });
  // The job is gone from the queued list and was never read in progress; the runner's record keeps its room for now.
  w.tick(POOL.pollMs);
  assert.equal(w.pool.pass(w.sight([])).machines[0].used, 4);
  w.tick(POOL.tookMs);
  const v = w.pool.pass(w.sight([]));
  assert.equal(v.machines[0].used, 0);
  assert.deepEqual(v.machines[0].running, []);
});

test("a job's runner starts are kept in the real store and read back by a new one, as after a restart (#2364)", () => {
  const dir = mkdtempSync(join(tmpdir(), 'pool-tries-'));
  try {
    const file = join(dir, 'c.db');
    const a = new Store(file);
    assert.deepEqual(a.poolTries(), {}, 'none kept yet');
    a.poolSaveTries({ 'o/peek#41': { n: 2, at: NOW } });
    a.db.close();
    const b = new Store(file);
    assert.deepEqual(b.poolTries(), { 'o/peek#41': { n: 2, at: NOW } });
    b.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pool's books in the real table: seen, placed, ran, ended, seen again, and each scheme's last start", () => {
  const store = new Store(':memory:');
  const seen = (job_id: number, project_id: number) => ({ repo: 'o/peek', job_id, run_id: 9, project_id, name: `job ${job_id}`, labels: '["self-hosted"]', size: 4, ship: 0, first_seen: NOW });
  store.poolLook({ seen: [seen(1, PEEK), seen(2, PEEK), seen(3, MANDATE)], ran: [], placed: [{ repo: 'o/peek', job_id: 1, machine: 4 }], ended: [], at: NOW });
  store.poolLook({
    seen: [],
    ran: [
      { repo: 'o/peek', job_id: 1, runner: 'DESK-1', ran_on: 4, started_at: NOW + 1 },
      { repo: 'o/peek', job_id: 2, runner: 'DESK-2', ran_on: 6, started_at: NOW + 2 },
    ],
    placed: [],
    ended: [{ repo: 'o/peek', job_id: 3 }],
    at: NOW + 3,
  });
  const row = (id: number) => store.poolOpen().find((r) => r.job_id === id);
  assert.deepEqual({ ...row(1)!, labels: JSON.parse(row(1)!.labels) }, { ...seen(1, PEEK), labels: ['self-hosted'], placed_machine: 4, placed_at: NOW, runner: 'DESK-1', ran_on: 4, started_at: NOW + 1, ended_at: null, cores: null });
  assert.equal(row(3), undefined, 'ended');
  // A second start doesn't move started_at; a job seen again after it ended opens again, the rest of its row kept.
  store.poolLook({ seen: [seen(3, MANDATE)], ran: [{ repo: 'o/peek', job_id: 1, runner: 'DESK-9', ran_on: 4, started_at: NOW + 50 }], placed: [], ended: [], at: NOW + 4 });
  assert.equal(row(1)!.started_at, NOW + 1);
  assert.equal(row(3)!.first_seen, NOW);
  assert.deepEqual(
    store.poolLastStarts().map((r) => ({ ...r })),
    [{ project_id: PEEK, at: NOW + 2, machine: 6 }],
  );
});

test("a runner's machine is the one whose hostname its name starts with", () => {
  const pcs = [
    { id: 1, hosts: ['DESK'] },
    { id: 2, hosts: ['DESK-2', 'desk-2-linux'] },
  ];
  assert.equal(machineOfRunner('desk', pcs), 1);
  assert.equal(machineOfRunner('DESK-3', pcs), 1);
  assert.equal(machineOfRunner('desk-2-linux-1', pcs), 2);
  assert.equal(machineOfRunner('laptop', pcs), null);
  // A pool slot (P2) names its machine by id.
  assert.equal(machineOfRunner('pool-m2-w1-j55', pcs), 2);
  assert.equal(machineOfRunner('pool-m7-l1-ab12cd', pcs), null);
});

import { ciPoolRoutes } from '../src/routes/ci-pool.ts';
import { poolKey, poolOn } from '../src/runner-pool.ts';
import { Readable } from 'node:stream';

test("/api/ci/pool shows a person only the jobs of the schemes they can see, with the whole line's count; another scheme's running job by its size only", async () => {
  const lineJob = (id: number, scheme: number) => ({ repo: `r/${scheme}`, scheme, id, run: id, name: `job ${id}`, labels: [], ship: false, since: NOW, size: 4, place: id, step: 2, machine: null, why: 'room', pool: false, starting: false });
  const running = (scheme: number) => ({ repo: `r/${scheme}`, scheme, name: `tests ${scheme}`, size: 4, measured: { threads: 3.2, runs: 5 }, since: NOW, pool: true, starting: false });
  const view = { at: NOW, watching: false, line: [lineJob(1, PEEK), lineJob(2, MANDATE), lineJob(3, PEEK)], machines: [{ id: 1, name: 'cara-desktop', limit: 16, used: 8, free: 8, off: null, running: [running(PEEK), running(MANDATE)] }] };
  const settings = new Map<string, unknown>([[poolKey(PEEK), true]]);
  const read = async (pool: { view(): typeof view } | undefined, who: 'cara' | 'josh' = 'cara') => {
    const res = {
      body: '',
      headersSent: false,
      setHeader() {},
      writeHead() {
        return this;
      },
      end(b?: string) {
        this.body = b ?? '';
      },
    };
    const app = { pool, store: { canSee: (_: unknown, scheme: number) => scheme === PEEK, listProjects: () => [{ id: PEEK }, { id: MANDATE }, { id: CITADEL }], getSetting: (k: string) => settings.get(k) ?? null, getMachine: (id: number) => ({ id, owner_id: 1 }) } };
    await ciPoolRoutes[0].handler({ res, app, session: { name: who === 'cara' ? 'Cara' : 'Josh', uid: who === 'cara' ? 1 : 2, admin: false } } as never);
    return JSON.parse(res.body);
  };
  const got = await read({ view: () => view });
  assert.deepEqual(
    got.line.map((j: { id: number }) => j.id),
    [1, 3],
  );
  assert.equal(got.total, 3);
  assert.deepEqual(
    got.machines[0].running.map((r: { name: string; scheme: number; size: number; measured: unknown }) => [r.name, r.scheme, r.size, r.measured]),
    [
      [`tests ${PEEK}`, PEEK, 4, { threads: 3.2, runs: 5 }],
      ["another scheme's job", 0, 4, null],
    ],
  );
  assert.deepEqual(got.pooled, [PEEK]);
  assert.deepEqual((await read({ view: () => view }, 'josh')).machines, [], 'a machine shows only to whom its Machines page does: its owner, and admins');
  assert.equal(await read(undefined), null);
});

test('the switch: a scheme is on the pool only once a member turns it on, and off again takes the setting away (Build 11 P3)', async () => {
  const store = new Store(':memory:');
  const p = store.getProject(store.createProject('Theory of Crafting', null).id)!;
  assert.equal(poolOn(store, p.id), false, 'every scheme starts on its standing runners');
  const patch = async (body: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } });
    const res = {
      status: 0,
      body: '',
      headersSent: false,
      setHeader() {},
      writeHead(s: number) {
        this.status = s;
        return this;
      },
      end(b?: string) {
        this.body = b ?? '';
      },
    };
    await ciPoolRoutes[1].handler({ req, res, app: { store }, project: p } as never);
    return res;
  };
  await patch({ on: true });
  assert.equal(poolOn(store, p.id), true);
  await patch({ on: false });
  assert.equal(poolOn(store, p.id), false);
  assert.equal(store.getSetting(poolKey(p.id)), null);
  await assert.rejects(patch({ on: 'yes' }), /on must be true/);
});

test('the switch parks the old runners only when it was off; keep ends the trial, and only on the pool (P6)', async () => {
  const store = new Store(':memory:');
  const p = store.getProject(store.createProject('Peek Auras', null).id)!;
  const calls: string[] = [];
  const park = {
    begin: (id: number) => void calls.push(`begin ${id}`),
    keep: (id: number) => (calls.push(`keep ${id}`), true),
    state: () => null,
    tick: async () => {},
  };
  const patch = async (body: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } });
    const res = {
      status: 0,
      body: '',
      headersSent: false,
      setHeader() {},
      writeHead(s: number) {
        this.status = s;
        return this;
      },
      end(b?: string) {
        this.body = b ?? '';
      },
    };
    await ciPoolRoutes[1].handler({ req, res, app: { store, park }, project: p } as never);
    return res;
  };
  await assert.rejects(patch({ on: true, keep: true }), /isn't on the runner pool/);
  await patch({ on: true });
  await patch({ on: true });
  assert.deepEqual(calls, [`begin ${p.id}`], 'a switch already on parks nothing again');
  await assert.rejects(patch({ on: true, keep: 'yes' }), /keep must be true/);
  await patch({ on: true, keep: true });
  assert.deepEqual(calls, [`begin ${p.id}`, `keep ${p.id}`]);
  assert.equal(poolOn(store, p.id), true);
});

test("a pool scheme's desktop jobs start in the signed-in session, one at a time per machine, beside its plain jobs (P6)", () => {
  const w = poolWorld({ pooled: new Set([PEEK]), limit: 16 });
  const desk = (id: number) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'] });
  const v = w.pool.pass(w.sight([desk(21), desk(22), w.j(w.peek, 23)]));
  assert.deepEqual(
    w.starts.map((s) => [s.job, s.slot, s.os]),
    [
      [21, 1, 'windows'],
      [23, 2, 'windows'],
    ],
    "the second desktop job waits for the first; the plain job takes the next slot of the scheme's warm folders",
  );
  assert.equal(v.line.find((x) => x.id === 22)?.why, 'its scheme already runs a desktop job on cara-desktop');
  // The first desktop runner ends: the second starts.
  w.pool.onSlot({ runner: 'pool-m1-w1-j21', event: 'ended' });
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([desk(22), w.j(w.peek, 23, { status: 'in_progress', runner: 'pool-m1-w2-j23' })]));
  assert.deepEqual(w.starts.at(-1), { repo: w.peek, slot: 1, labels: ['self-hosted', 'peek-auras-desktop'], job: 22, machine: 1, os: 'windows' });
});

test("a job's second runner gets a name of its own: the first one's cleanup takes its name off GitHub, which would stop the second mid-job (#2305)", () => {
  // 2026-11-28 23:14 PST: pool-m12-w1-j141233986962, started for Peek's "windows", took "capture" (any job its labels fit).
  // The one started for "windows" next had the same name, and the first one's cleanup took it off GitHub as it took the job.
  const w = poolWorld({ pooled: new Set([PEEK]), limit: 16 });
  const desk = (id: number, o: Partial<SeenJob> = {}) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'], ...o });
  w.pool.pass(w.sight([desk(41), desk(42)]));
  assert.deepEqual(w.names, ['pool-m1-w1-j41'], 'the first start keeps the plain name');
  w.answers[0]({ ok: true, output: '' });
  // Its runner took job 42 instead, ran it and ended; job 41 is still queued.
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'took' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'ended' });
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([desk(41)]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [41, 41],
  );
  assert.equal(w.names.length, 2);
  assert.notEqual(w.names[1], w.names[0], "a second runner for job 41 never reuses the first one's name");
  assert.match(w.names[1]!, POOL_NAME, 'still a pool name every agent takes');
  assert.ok(w.names[1]!.startsWith('pool-m1-w1-j41'), 'it still says its machine, slot and job');
});

test("a job's runner after a restart gets a name no runner from before the restart had, so their cleanups can't cross (#2364)", () => {
  // 2026-11-28: pool-m12-w1-j141233986962 (23:07:46 PST) took "capture"; Citadel restarted at 23:11; the job's next runner
  // (23:13:43) was named pool-m12-w1-j141233986962 again, and the first one's cleanup kept finding that name on GitHub.
  const store = books();
  let w = poolWorld({ pooled: new Set([PEEK]), limit: 16, store });
  const desk = (id: number, o: Partial<SeenJob> = {}) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'], ...o });
  w.pool.pass(w.sight([desk(41), desk(42)]));
  w.answers[0]({ ok: true, output: '' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'took' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'ended' });
  const before = w.names[0];
  assert.equal(before, 'pool-m1-w1-j41');
  // Citadel restarts: a new pool on the same books. Job 41 still waits.
  w = poolWorld({ pooled: new Set([PEEK]), limit: 16, store, at: w.now() + POOL.pollMs });
  w.pool.pass(w.sight([desk(41)]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [41],
  );
  assert.notEqual(w.names[0], before, "the first start after the restart doesn't take back the name from before it");
  assert.match(w.names[0]!, POOL_NAME);
  // And again after a second restart: each one carries on from the last.
  const second = w.names[0];
  w.answers[0]({ ok: true, output: '' });
  w.pool.onSlot({ runner: second!, event: 'took' });
  w.pool.onSlot({ runner: second!, event: 'ended' });
  w = poolWorld({ pooled: new Set([PEEK]), limit: 16, store, at: w.now() + POOL.pollMs });
  w.pool.pass(w.sight([desk(41)]));
  assert.ok(![before, second].includes(w.names[0]), `a third name: ${w.names[0]}`);
});

test('a job started before its starts were kept gets a name past any count, on the first restart with #2364 (Codex review)', () => {
  const store = books();
  let w = poolWorld({ pooled: new Set([PEEK]), limit: 16, store });
  const desk = (id: number) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'] });
  w.pool.pass(w.sight([desk(41)]));
  w.answers[0]({ ok: true, output: '' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'took' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'ended' });
  // The books from a server before #2364: the job's row says it was placed, but no count was kept.
  store.tries = {};
  w = poolWorld({ pooled: new Set([PEEK]), limit: 16, store, at: w.now() + POOL.pollMs });
  w.pool.pass(w.sight([desk(41)]));
  assert.deepEqual(w.names, [`pool-m1-w1-j41r${POOL.unkeptTries}`]);
  assert.match(w.names[0]!, POOL_NAME);
});

test("a job's kept names go once it has ended and its newest start is a day old, not before (#2364)", () => {
  const store = books();
  const w = poolWorld({ pooled: new Set([PEEK]), limit: 16, store });
  const desk = (id: number) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'] });
  w.pool.pass(w.sight([desk(41)]));
  assert.deepEqual(Object.keys(store.tries), [`${w.peek}#41`], 'kept as it starts');
  w.answers[0]({ ok: true, output: '' });
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([]));
  assert.deepEqual(Object.keys(store.tries), [`${w.peek}#41`], 'ended, but its runner could still be running another job');
  w.tick(POOL.namesMs);
  w.pool.pass(w.sight([]));
  assert.deepEqual(store.tries, {}, 'a day after its last start: gone');
});

test("a pool scheme's run is held while one of its jobs waits in the pool for a machine that can take it, so heavy-ci keeps waiting (P6)", () => {
  const w = poolWorld({ pooled: new Set([PEEK]), limit: 16 });
  w.pool.pass(w.sight([w.j(w.peek, 31, { labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] })]));
  assert.equal(w.pool.holds(w.peek.toUpperCase(), 31), true, 'booked but not yet on its runner: still the pool’s');
  assert.equal(w.pool.holds(w.peek, 32), false, 'another run');
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([w.j(w.peek, 31, { status: 'in_progress', runner: 'pool-m1-w1-j31' })]));
  assert.equal(w.pool.holds(w.peek, 31), false, 'on its runner: nothing waits');
});

test('#2385: a queued job whose labels name no runner is listed as stranded; one on the scheme label is not', () => {
  const w = poolWorld({ pooled: new Set([PEEK]), limit: 16 });
  w.pool.pass(w.sight([w.j(w.peek, 41, { name: 'heavy', labels: ['self-hosted', 'peek-auras-heavy'] }), w.j(w.peek, 42, { labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] })]));
  assert.deepEqual(w.pool.stranded(PEEK), [{ job: 'heavy', labels: ['self-hosted', 'peek-auras-heavy'] }]);
});

// #2333 (Cara, 2026-11-28, #2275's card: "Shouldnt the idea with a single pool be that we can better manage resources on the
// machine as to not overrun ourselves and mange load better?"): room counts what CI really uses, and each job kind its own size.
const slotCpu = (at: number, threads: number, slot = 1): RunnerCpu => ({ os: 'linux', repo: '', name: '', dir: `/opt/citadel-pool/theory-of-crafting/slot-${slot}`, threads, at });
const standingCpu = (at: number, threads: number): RunnerCpu => ({ os: 'linux', repo: 'caraminden/claude-coordinator', name: 'DESKTOP-G248IJ8-linux-2', dir: '/opt/actions-runner-claude-coordinator-2', threads, at });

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

test("a job kind's size is learned from its runners' samples while it ran, kept in the books, and read back after a restart (#2333)", () => {
  const w = poolWorld({ limit: 16 });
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
  // The look that finds it ended brings its last sample, which counts; job 12 is sized by the run in that same look.
  w.tick(POOL.pollMs);
  w.desk.cpu = [slotCpu(w.now() - 1, 15)];
  v = w.pool.pass(w.sight([suite(12)]));
  assert.equal(w.store.rows.find((r) => r.job_id === 11)!.cores, 15, "the run's 90th percentile of 9, 14, 15");
  assert.deepEqual([v.line[0].size, v.line[0].measured], [15, { threads: 15, runs: 1 }]);
  w.tick(POOL.pollMs);
  w.desk.cpu = [];
  v = w.pool.pass(w.sight([suite(12)]));
  assert.equal(w.starts.at(-1)!.job, 12, '15 of 16 free');
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([suite(12, { status: 'in_progress', runner: 'pool-m1-l1-j12' })]));
  assert.equal(w.store.rows.find((r) => r.job_id === 12)!.size, 15, 'the size it started at is kept for a restart');
  // Another kind of the same repo keeps the spec's number; after a restart the books give the learned size again.
  const again = poolWorld({ limit: 16, store: w.store });
  v = again.pool.pass(again.sight([again.j(again.toc, 13, { name: 'test' }), again.j(again.toc, 14, { name: 'lint' })]));
  assert.deepEqual(
    v.line.map((x) => [x.name, x.size]),
    [
      ['test', 15],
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
    const w = poolWorld({ pooled: new Set([PEEK]), limit: 6, at: pst('23:36:00') });
    w.desk.os = ['windows'];
    const desktop = (id: number, o: Partial<SeenJob> = {}) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'], ...o });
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
    { repo: 'caraminden/theory-of-crafting', job_id: 900 + n, run_id: 900 + n, project_id: TOC, name: 'check', labels: '[]', size: 4, ship: 0, first_seen: 0, placed_machine: null, placed_at: null, runner: null, ran_on: null, started_at: null, ended_at: n, cores: 13 },
    { repo: 'caraminden/theory-of-crafting', job_id: 910 + n, run_id: 910 + n, project_id: TOC, name: 'lint', labels: '[]', size: 4, ship: 0, first_seen: 0, placed_machine: null, placed_at: null, runner: null, ran_on: null, started_at: null, ended_at: n, cores: 1.6 },
  ]);
  const w = poolWorld({ limit: 32, store: books(rows) });
  // Rebuilt, not read: no stored sample is known to be her game alone. Windowed (a full-screen game steps the PC back
  // whole, owner-busy's own rule), Windows at 40% of 32 threads, under owner-busy's
  // half-the-CPU line, WSL idle; the agent samples every 30 seconds.
  const game = (at: number, pct: number) => {
    load.add(desk, { host: 'DESKTOP-G248IJ8', os: 'windows', cores: 32, cpu: pct, mem_total: 192 * 1024 * MiB, mem_free: 100 * 1024 * MiB, hv: { total: pct, vms: {} }, runners: [] }, at);
    load.add(desk, { host: 'DESKTOP-G248IJ8', os: 'linux', cores: 24, cpu: 1, mem_total: 96 * 1024 * MiB, mem_free: 90 * 1024 * MiB, runners: [] }, at);
  };
  // A started job runs on its runner from the next look on, as GitHub then lists it.
  const jobs = () =>
    [w.j(w.toc, 1, { name: 'check', ship: true }), w.j(w.toc, 2, { name: 'lint' }), w.j(w.toc, 3, { name: 'lint' })].map((x) => {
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
  assert.match(v.line.find((x) => x.id === 1)!.why!, /^room on cara-desktop: needs 13 threads, 9 free/, "25 of 32 less the game's 13 and the lints' 3");
  // She stops playing: the check fits.
  for (let n = 0; n < 3; n++) v = look(8);
  assert.equal(w.starts.at(-1)!.job, 1);
  load.stop();
  db.db.close();
});

test("a job bigger than the PC's share waits for all of the share, not for room it never leaves, and doesn't hold the machine for ever (#2333 review)", () => {
  // ToC's check measured 8 threads on an 8-thread PC: 80% of it is 6, so it could never find 8 free.
  const rows: PoolRow[] = [1, 2, 3].map((n) => ({ repo: 'caraminden/theory-of-crafting', job_id: 900 + n, run_id: 900 + n, project_id: TOC, name: 'check', labels: '[]', size: 4, ship: 0, first_seen: 0, placed_machine: null, placed_at: null, runner: null, ran_on: null, started_at: null, ended_at: n, cores: 8 }));
  const w = poolWorld({ store: books(rows) });
  w.desk.pc = { threads: 8, used: 2 };
  let v = w.pool.pass(w.sight([w.j(w.toc, 1, { name: 'check' })]));
  assert.equal(w.starts.length, 0);
  assert.equal(v.line[0].size, 8);
  assert.match(v.line[0].why!, /^room on cara-desktop: needs 6 threads, 4 free/, "the PC's whole share is what it waits for");
  w.tick(POOL.pollMs);
  w.desk.pc = { threads: 8, used: 0 };
  v = w.pool.pass(w.sight([w.j(w.toc, 1, { name: 'check' })]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [1],
    'a quiet PC starts it',
  );
});

test("the pool's jobs too new for a load reading count in the Builds lane's room, until a reading can show them (#2333 verifier)", () => {
  const w = poolWorld();
  w.pool.pass(w.sight([w.j(w.toc, 11), w.j(w.toc, 12)]));
  assert.equal(w.pool.unseenOn(1, w.now()), 8, 'two runners starting, 4 threads each');
  assert.equal(w.pool.unseenOn(2, w.now()), 0, 'another machine has none');
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([w.j(w.toc, 11, { status: 'in_progress', runner: 'pool-m1-l1-j11' }), w.j(w.toc, 12, { status: 'in_progress', runner: 'pool-m1-l2-j12' })]));
  assert.equal(w.pool.unseenOn(1, w.now()), 8, 'just running: no reading shows them yet');
  w.tick(POOL.unseenMs);
  w.pool.pass(w.sight([w.j(w.toc, 11, { status: 'in_progress', runner: 'pool-m1-l1-j11' }), w.j(w.toc, 12, { status: 'in_progress', runner: 'pool-m1-l2-j12' })]));
  assert.equal(w.pool.unseenOn(1, w.now()), 0, "past POOL.unseenMs the PC's reading has them");
});

test("a machine's booked CI threads on one OS: what its owner's own use is reckoned without, standing runners' by their sample (#2382)", () => {
  const w = poolWorld();
  w.pool.pass(w.sight([w.j(w.toc, 11), w.j(w.peek, 1)]));
  const os = w.starts[0].os as 'windows' | 'linux';
  const other = os === 'windows' ? 'linux' : 'windows';
  assert.equal(w.pool.bookedOn(1, os, []), 4, 'a runner starting, not on its job yet, is booked on its own OS');
  assert.equal(w.pool.bookedOn(1, other, []), 0);
  assert.equal(w.pool.bookedOn(2, os, []), 0, 'another machine has none');
  w.tick(POOL.pollMs);
  const name = `pool-m1-${os[0]}${w.starts[0].slot}-j11`;
  w.pool.pass(w.sight([w.j(w.toc, 11, { status: 'in_progress', runner: name }), w.j(w.peek, 1, { status: 'in_progress', runner: 'DESK-2' })]));
  const desk2 = (o: 'windows' | 'linux'): RunnerCpu => ({ os: o, repo: w.peek.toLowerCase(), name: 'DESK-2', dir: 'C:\\r2', threads: 0, at: w.now() });
  assert.equal(w.pool.bookedOn(1, os, []), 4, "the pool's runner on its job, by its name's OS; the standing one no sample lists isn't counted");
  assert.equal(w.pool.bookedOn(1, 'windows', [desk2('windows')]), (os === 'windows' ? 4 : 0) + 4, "a standing runner's job, on the OS its sample lists it under, though it reads 0");
  assert.equal(w.pool.bookedOn(1, 'linux', [desk2('windows')]), os === 'linux' ? 4 : 0);
});

test('Done line (#2275, Cara: "run a few at a time while I am playing a game"): while a windowed game keeps her busy, the pool runs fewer CI jobs, not zero and not all', () => {
  const { db, desk, fresh } = replayWorld();
  const load = fresh();
  const lint = (n: number): PoolRow => ({ repo: 'caraminden/theory-of-crafting', job_id: 910 + n, run_id: 910 + n, project_id: TOC, name: 'lint', labels: '[]', size: 4, ship: 0, first_seen: 0, placed_machine: null, placed_at: null, runner: null, ran_on: null, started_at: null, ended_at: n, cores: 1.6 });
  const w = poolWorld({ limit: 32, store: books([1, 2, 3].map(lint)) });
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
  // 70% of 32 is 22: the game's 18 leaves room for two 2-thread lints, and their own load then fills it.
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [1, 2],
    'two of the five lints: not zero, not all',
  );
  load.stop();
  db.db.close();
});
