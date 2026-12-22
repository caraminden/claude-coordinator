// Plot 13 S4: turns ask the scheduler for room on machines (specs/one-job-scheduler.md section 6).
// Cara, 2026-11-29, picked "Spill before it's full", adding "Turns should start to prio your own PC if/when other users
// are filling up Perigee". With no scheduler set (a test), the line goes by pool sizes: test/worker-pool.test.ts holds that.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TurnLine, type LinePlace, type TurnSched } from '../src/turn-line.ts';
import type { MachinePlace } from '../src/machine-pools.ts';
import { until } from './wait.ts';

const DESK = 7;
/** Cara (person 1) owns the desk; Josh (2) has no PC. `size`: perigee's workers. */
function world(size: number, o: { sched?: false; room?: (id: number) => string | null; exempt?: number[]; refuses?: number[]; mark?: (id: number) => number | null } = {}) {
  const saved: Record<string, unknown> = {};
  const person = new Map<number, number>();
  const asked: { machine: number; key: string; person: number }[] = [];
  const released: string[] = [];
  const desk: MachinePlace = { id: DESK, name: 'cara-desktop', owner: 1, cap: 8, block: null, away: null, load: { reading: { cpu: 10, mem: 0 }, box: { freeGb: 16, level: 'ok' }, at: Date.now() }, priority: null };
  const turns: TurnLine = new TurnLine({
    store: { getSetting: <T>(k: string) => saved[k] as T, setSetting: (k: string, v: unknown) => void (saved[k] = v), deleteSetting: (k: string) => void delete saved[k], addHealthEvent: () => {} },
    exempt: (id) => (o.exempt ?? []).includes(id),
    busy: () => false,
    asks: (id): LinePlace => ({ person: person.get(id) ?? 1, rank: 1 }),
    forced: () => null,
    start: (e) => void turns.enter(e.ticket, e.via),
    pauseTurn: () => {},
    changed: () => {},
    carded: () => [],
    gapMs: 0,
    detached: false,
    pools: {
      machines: () => [desk],
      mark: (id) => o.mark?.(id) ?? null,
      nameOf: () => 'cara-desktop',
      // A machine runs only its owner's turns; `refuses`: what MachinePools.refuses says no to (a repo pinned with mise on a PC without it, #2456).
      takes: (_m, id) => ((person.get(id) ?? 1) !== 1 ? { why: "it runs only Cara's turns", never: true } : (o.refuses ?? []).includes(id) ? { why: 'mise is not installed there', never: true } : null),
      stuck: () => {},
    },
  });
  const sched: TurnSched = {
    room: (machine, t) => {
      asked.push({ machine, key: t.key, person: t.person });
      return o.room?.(t.ticket) ?? null;
    },
    release: (key) => void released.push(key),
  };
  if (o.sched !== false) turns.sched = sched;
  turns.setSize(size, 'Cara');
  /** Start `n` turns at perigee for `who`, numbered from `from`. */
  const fill = (from: number, n: number, who: number) => {
    for (let id = from; id < from + n; id++) {
      person.set(id, who);
      assert.equal(turns.enter(id), true);
      assert.equal(turns.placeOf(id), 0, `turn ${id} at perigee`);
    }
  };
  return { turns, person, asked, released, fill, desk, at: (id: number) => turns.placeOf(id) };
}

test("perigee's turns start up to its line's count and never ask the scheduler for room (Cara, 2026-12-08, \"Turn line's count decides\")", () => {
  // Turns of a person with no PC here, and a scheduler that would refuse every one.
  const w = world(4, { room: () => 'no room' });
  w.fill(1, 4, 2);
  w.person.set(5, 2);
  assert.equal(w.turns.enter(5), false, 'the fifth waits: four is the size');
  assert.deepEqual(w.asked, []);
});

test("perigee down to its last quarter: Cara's turn starts on her own PC, booked there; with no scheduler, at perigee", () => {
  const w = world(4);
  w.fill(1, 2, 1);
  assert.equal(w.turns.enter(3), true);
  assert.equal(w.at(3), 0, 'half of perigee left: perigee still takes it');
  assert.equal(w.turns.enter(4), true);
  assert.equal(w.at(4), DESK, 'one worker of four left: her PC first');
  assert.deepEqual(w.asked.at(-1), { machine: DESK, key: w.turns.bookKey(4), person: 1 }, 'its room booked under its books key');
  const off = world(4, { sched: false });
  off.fill(1, 3, 1);
  assert.equal(off.turns.enter(4), true);
  assert.equal(off.at(4), 0, 'no scheduler: the line by pool sizes');
  assert.equal(off.asked.length, 0, 'and the scheduler is never asked');
  w.turns.stop();
  off.turns.stop();
});

test("other people's turns holding more than half of perigee: Cara's next starts on her PC", () => {
  const w = world(10);
  w.fill(1, 5, 2);
  assert.equal(w.turns.enter(20), true);
  assert.equal(w.at(20), 0, 'Josh holds half, not more: perigee');
  w.fill(6, 1, 2);
  assert.equal(w.turns.enter(21), true);
  assert.equal(w.at(21), DESK, 'Josh holds 6 of 10: her PC first');
  w.person.set(30, 2);
  assert.equal(w.turns.enter(30), true);
  assert.equal(w.at(30), 0, 'Josh has no PC: perigee, while it has room');
  w.turns.stop();
});

test("no room on her PC: a spilled turn takes perigee's free worker; perigee full too, it waits and says both whys", () => {
  const w = world(4, { room: () => 'room on cara-desktop: needs 3 threads, 1 free' });
  w.fill(1, 3, 1);
  assert.equal(w.turns.enter(4), true);
  assert.equal(w.at(4), 0, 'the scheduler said no room there: perigee');
  assert.equal(w.turns.enter(5), false, 'nowhere fits: it waits');
  assert.equal(w.turns.has(5), true);
  assert.equal(w.turns.used(), 4, 'perigee not past its size');
  w.turns.stop();
});

test("a turn its PC refuses as it launches waits while perigee is full, not past perigee's size; with no scheduler, it comes home over", () => {
  const w = world(1);
  w.fill(1, 1, 1);
  assert.equal(w.turns.enter(2), true);
  assert.equal(w.at(2), DESK);
  assert.equal(w.turns.comeHome(2), false, 'perigee is full: it waits (its caller puts it back in the line)');
  assert.equal(w.at(2), DESK);
  const off = world(1, { sched: false });
  off.fill(1, 1, 1);
  off.turns.enter(2);
  assert.equal(off.turns.comeHome(2), true);
  assert.deepEqual([off.at(2), off.turns.summary().over?.home], [0, 1], 'no scheduler: home, over the size');
  w.turns.stop();
  off.turns.stop();
});

test("a Taskmaster's turn never waits, everything full and the scheduler saying no", () => {
  const w = world(1, { room: () => 'no room', exempt: [9] });
  w.fill(1, 1, 1);
  w.turns.enter(2);
  assert.equal(w.turns.enter(3), false);
  assert.equal(w.turns.enter(9), true);
  assert.equal(
    w.asked.some((a) => a.key.startsWith('9:')),
    false,
    'never asked: it takes no worker',
  );
  w.turns.stop();
});

test("#2456's mise check holds: a PC the machine pools refuse is never asked, nor spilled to", () => {
  const w = world(4, { refuses: [4] });
  w.fill(1, 3, 1);
  assert.equal(w.turns.enter(4), true);
  assert.equal(w.at(4), 0, 'its scheme needs mise and the PC lacks it: perigee');
  assert.equal(w.asked.length, 0);
  w.turns.stop();
});

test('a waiting turn the line admits to a PC is booked there first', async () => {
  let room: string | null = 'no room yet';
  const w = world(1, { room: () => room });
  w.fill(1, 1, 1);
  assert.equal(w.turns.enter(2), false, 'perigee full and her PC said no room');
  room = null;
  // Its join set the line's next look going; the room there opened meanwhile.
  await until('it starts on her PC', () => !w.turns.has(2));
  assert.equal(w.at(2), DESK, 'room opened there: it starts, booked');
  assert.deepEqual(w.released, []);
  w.turns.stop();
});

test("a turn marked for a PC that has a free worker but no threads says it waits for threads, not that it's next there", () => {
  let why: string | null = 'room on cara-desktop: needs 3 threads, 1 free';
  const w = world(4, { mark: () => DESK, room: () => why });
  assert.equal(w.turns.enter(1), false);
  assert.deepEqual(w.turns.wait(1)?.machine, { name: 'cara-desktop', why });
  assert.equal(w.turns.wait(1)?.held, `it runs only on cara-desktop: ${why}`);
  why = null;
  assert.equal(w.turns.enter(1), true, 'the threads are free: it starts there');
  assert.equal(w.at(1), DESK);
  w.turns.stop();
});

test('a turn sent home to perigee as it launches frees its booking on the PC at once', () => {
  const w = world(4);
  w.fill(1, 3, 1);
  assert.equal(w.turns.enter(4), true);
  assert.equal(w.at(4), DESK);
  assert.equal(w.turns.comeHome(4), true);
  assert.deepEqual([w.at(4), w.released], [0, [w.turns.bookKey(4)]]);
  w.turns.stop();
});
