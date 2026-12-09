// The scheduler, watching only (Plot 13 S1, src/sched-watch.ts): what it writes beside the books' rows, and the replay.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookRows, type BookRow } from '../src/books.ts';
import { Store } from '../src/db.ts';
import { runsOf, SchedWatch, simulate, sizeOf, WATCH, type WatchPlace } from '../src/sched-watch.ts';

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const perigee = (turns: number, more: Partial<WatchPlace> = {}): WatchPlace => ({ id: 'perigee', type: 'perigee', name: 'perigee', threads: 16, takes: { turn: { schemes: 'all', jobs: turns }, build: { schemes: 'all' } }, ...more });
const desktop: WatchPlace = { id: 'm7', type: 'machine', name: 'cara-desktop', owner: 1, threads: 32, takes: { turn: { schemes: 'all', jobs: 8 } } };

function watcher(places: () => WatchPlace[]) {
  const store = new Store(':memory:');
  const clock = { now: T0 };
  const logs: string[] = [];
  const watch = new SchedWatch({ store, places, first: () => 2, now: () => clock.now, log: (l) => logs.push(l) });
  const would = (key: string) => store.schedWould('turn', key) ?? store.schedWould('build', key);
  const book = (...rows: BookRow[]) => bookRows(store.db, rows);
  return { store, clock, logs, watch, would, book };
}
const turn = (key: string, at: number, more: Partial<BookRow> = {}): BookRow => ({ kind: 'turn', key, project_id: 2, person_id: 2, place: 'perigee', asked_at: at, started_at: at, size: 3, ...more });

test('each job gets one answer, judged at the moment it was asked, beside where it really went', () => {
  const x = watcher(() => [perigee(2), desktop]);
  x.watch.tick();
  // Two of Josh's turns run on perigee, its size; a third started there anyway (over its size), and Cara's went there too.
  x.book(turn('a', T0 + 1000), turn('b', T0 + 2000), turn('c', T0 + 40_000, { over: 'home' }), turn('d', T0 + 41_000, { person_id: 1 }), turn('tm', T0 + 42_000, { exempt: true }));
  x.clock.now = T0 + 50_000;
  // Not yet: the books get WATCH.lagMs to hear where a job went.
  assert.deepEqual(
    x.watch.tick().map((w) => w.key),
    ['a', 'b'],
  );
  x.clock.now = T0 + 2 * MIN;
  x.watch.tick();
  assert.deepEqual([x.would('a')!.state, x.would('a')!.place, x.would('a')!.at], ['placed', 'perigee', T0 + 1000]);
  assert.equal(x.would('b')!.place, 'perigee');
  // Josh has no PC: his third waits, and the row says for what. The real one ran over perigee's size.
  assert.deepEqual([x.would('c')!.state, x.would('c')!.why], ['waiting', 'room on perigee: it runs 2 turns, the most it takes']);
  // Cara's goes to her own PC, where the real line sent it to perigee.
  assert.deepEqual([x.would('d')!.state, x.would('d')!.place], ['placed', 'm7']);
  assert.deepEqual([x.would('tm')!.state, x.would('tm')!.size], ['placed', 0]);
  // A job the books heard of as it ended, the instant it was asked, still gets its answer (and never blocks the rest).
  x.book({ kind: 'build', key: 'blip', project_id: 2, place: 'perigee', asked_at: T0 + 43_000, started_at: T0 + 43_000, ended_at: T0 + 43_000 });
  x.clock.now = T0 + 3 * MIN;
  assert.deepEqual(
    x.watch.tick().map((w) => w.key),
    ['blip'],
  );
  // Nothing is judged twice, and the books' own rows are untouched.
  assert.deepEqual(x.watch.tick(), []);
  assert.equal(x.store.schedJob('turn', 'c')!.place, 'perigee');
  assert.deepEqual(x.logs, []);
});

test('a job the books hear of late is judged at its asked time, by the places as seen then or else by the books alone', () => {
  let measured = 4;
  const x = watcher(() => [perigee(8, { measured })]);
  x.watch.tick();
  // A build ran from T0+10s to T0+5min; the books hear of it as it ends. Perigee measured 4 threads in use at its start.
  x.clock.now = T0 + 5 * MIN;
  measured = 16;
  x.watch.tick();
  x.book({ kind: 'build', key: 'b1', project_id: 2, place: 'perigee', asked_at: T0 + 10_000, started_at: T0 + 10_000, ended_at: T0 + 5 * MIN, cores: 2.5 });
  x.clock.now = T0 + 6 * MIN;
  x.watch.tick();
  assert.deepEqual([x.would('b1')!.state, x.would('b1')!.place, x.would('b1')!.measured], ['placed', 'perigee', 1]);
  // One from before the watcher's ring (the server was down): the places as now, with no measure, and the row says so.
  x.book({ kind: 'build', key: 'b0', project_id: 2, place: 'perigee', asked_at: T0 - 60 * MIN, started_at: T0 - 60 * MIN, ended_at: T0 - 50 * MIN });
  x.watch.tick();
  assert.deepEqual([x.would('b0')!.state, x.would('b0')!.measured], ['placed', 0]);
  // And at a full perigee (16 of 16 measured) a build asked now would wait.
  x.clock.now = T0 + 7 * MIN;
  x.watch.tick();
  x.book({ kind: 'build', key: 'b2', project_id: 2, place: 'perigee', asked_at: T0 + 7 * MIN + 1000, started_at: T0 + 7 * MIN + 1000 });
  x.clock.now = T0 + 8 * MIN;
  x.watch.tick();
  assert.deepEqual([x.would('b2')!.state, x.would('b2')!.why], ['waiting', 'room on perigee: needs 4 threads, 0 free']);
});

test("a minion's screen session is judged on the machine it named", () => {
  const vm: WatchPlace = { id: 'm12', type: 'machine', name: 'test-vm', owner: 1, threads: 8, vm: true, session: true, takes: { screen: { schemes: 'all' } } };
  const x = watcher(() => [perigee(2), { ...desktop, session: true, takes: { ...desktop.takes, screen: { schemes: 'all' } } }, vm]);
  x.book({ kind: 'screen', key: 's1', project_id: 2, place: 'machine', machine_id: 12, asked_at: T0 + 1000, started_at: T0 + 1000 }, { kind: 'screen', key: 's2', project_id: 2, place: 'machine', machine_id: 12, asked_at: T0 + 2000, started_at: T0 + 2000 });
  x.clock.now = T0 + 2 * MIN;
  x.watch.tick();
  const s = (key: string) => x.store.schedWould('screen', key)!;
  assert.deepEqual([s('s1').state, s('s1').place], ['placed', 'm12']);
  // The second waits for that screen; it is not sent to the desktop's.
  assert.deepEqual([s('s2').state, s('s2').why], ['waiting', 'the screen on test-vm is in use']);
});

test('a watcher in trouble says so once and breaks nothing', () => {
  const x = watcher(() => {
    throw new Error('no places');
  });
  assert.deepEqual(x.watch.tick(), []);
  x.watch.tick();
  assert.deepEqual(x.logs, ['[sched watch] no places']);
});

test("a kind key's size is the 90th percentile of its last 10 measured runs, a turn's by its scheme", () => {
  const rows = [...Array.from({ length: 12 }, (_, k) => ({ kind: 'turn' as const, project_id: 2, label: `turn ${k}`, cores: k < 10 ? 0.2 : 9 })), { kind: 'build' as const, project_id: 2, label: 'cargo build', cores: 5.4 }, { kind: 'build' as const, project_id: 2, label: 'npm test', cores: null }];
  const runs = runsOf(rows as Parameters<typeof runsOf>[0]);
  // The two oldest (9 threads) are past the last 10: a turn there counts 1 thread, not Plot 7's 3.
  assert.equal(sizeOf({ kind: 'turn', project_id: 2, label: 'any' }, runs), 1);
  assert.equal(sizeOf({ kind: 'turn', project_id: 3, label: null }, runs), 3);
  assert.equal(sizeOf({ kind: 'build', project_id: 2, label: 'cargo build' }, runs), 6);
  assert.equal(sizeOf({ kind: 'build', project_id: 2, label: 'npm test' }, runs), 4);
});

test('a replayed day: a job starts when the room it waits for opens, and runs as long as it really ran', () => {
  const ask = (key: string, since: number, person: number) => ({ kind: 'turn' as const, key, scheme: 2, asker: { person }, since, size: 1 });
  const out = simulate(
    [
      { ask: ask('a', T0, 2), runMs: 10 * MIN },
      { ask: ask('b', T0 + MIN, 2), runMs: 5 * MIN },
      { ask: ask('c', T0 + 2 * MIN, 1), runMs: MIN },
    ],
    [perigee(1), desktop],
    T0 + 60 * MIN,
  );
  const by = Object.fromEntries(out.jobs.map((j) => [j.key, [j.place, j.started === null ? null : (j.started - T0) / MIN]]));
  // Josh's second waits for his first to end; Cara's goes to her PC at once.
  assert.deepEqual(by, { a: ['perigee', 0], b: ['perigee', 10], c: ['m7', 2] });
  assert.deepEqual([out.peaks.perigee.turn, out.peaks.m7.turn], [1, 1]);
  assert.ok(WATCH.lagMs >= 0);
});

// S1's report, kinds 1-3 (Cara, 2026-12-08, on #2516's card): perigee's turns go by its turn line's count, a quick-lane
// turn sits beside that count for its first minutes, and a build is judged where it was asked.
test("perigee's turns go by its turn count, as the line counts them; a build is judged where it was asked", () => {
  const busy = { ...desktop, takes: { ...desktop.takes, build: { schemes: 'all' as const } } };
  const x = watcher(() => [perigee(2, { takes: { turn: { schemes: 'all', jobs: 2 }, build: { schemes: 'all' }, ci: { schemes: 'all' } } }), busy]);
  // Perigee's threads all taken by CI: a turn under its count still starts there.
  x.book({ kind: 'ci', key: 'c1', project_id: 2, place: 'perigee', asked_at: T0, started_at: T0, size: 16 }, turn('t1', T0 + 1000));
  // A quick-lane turn a minute old isn't one of the line's turns yet; one past LINE.laneMs is.
  x.book(turn('lane', T0 + 2000, { over: 'lane' }), turn('t2', T0 + 60_000));
  x.book(turn('t3', T0 + 2000 + 3 * MIN));
  // citadel-heavy's build ran on perigee: it is judged there, not sent to the PC that lends builds.
  x.book({ kind: 'build', key: 'b1', project_id: 2, place: 'perigee', asked_at: T0 + 1000, started_at: T0 + 1000, size: 1 });
  x.clock.now = T0 + 10 * MIN;
  x.watch.tick();
  assert.equal(x.would('t1')!.state, 'placed');
  assert.deepEqual([x.would('t2')!.state, x.would('t2')!.place], ['placed', 'perigee'], 'the lane turn is beside the count');
  assert.deepEqual([x.would('t3')!.state, x.would('t3')!.why], ['waiting', 'room on perigee: it runs 3 turns, the most it takes'], 'past its first minutes it counts');
  assert.equal(x.would('b1')!.place, 'perigee');
});
