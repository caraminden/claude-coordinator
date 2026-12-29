// The scheduler placing (Plot 13 S3, src/sched-gate.ts): on a machine, CI jobs, builds, GPU jobs and screen
// sessions book one room, and a job that doesn't fit waits with place()'s reason in the books.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BookRow, SchedJob } from '../src/books.ts';
import { SchedGate, type GateAsk } from '../src/sched-gate.ts';
import { SCHED } from '../src/scheduler.ts';
import type { WatchPlace } from '../src/sched-watch.ts';
import { CITADEL, job, PEEK, pc, poolWorld, TOC } from './pool-fixtures.ts';
import { place as poolPlace } from '../src/runner-pool.ts';
import { POOL } from '../src/runner-pool.ts';
import { until } from './wait.ts';

const NOW = Date.UTC(2026, 10, 29, 20, 0);
const MIN = 60_000;

const desk: WatchPlace = { id: 'm1', type: 'machine', name: 'cara-desktop', owner: 1, os: ['windows', 'linux'], threads: 20, takes: { ci: { schemes: [PEEK], threads: 12 }, build: { schemes: [PEEK], threads: 8 }, gpu: { schemes: [PEEK], jobs: 1 } }, gpu: true };
const vm: WatchPlace = { id: 'm3', type: 'machine', name: 'citadel-test-vm', owner: 1, os: ['windows'], vm: true, session: true, threads: 8, takes: { ci: { schemes: [PEEK], threads: 6 }, screen: { schemes: [PEEK], jobs: 1 } } };

function row(o: Partial<SchedJob> & Pick<SchedJob, 'kind' | 'key'>): SchedJob {
  return { id: 0, project_id: PEEK, ticket_id: null, person_id: null, asker: null, label: null, place: 'machine', machine_id: 1, asked_at: NOW - 5 * MIN, started_at: NOW - 5 * MIN, ended_at: null, wait_why: null, over: null, size: 4, cores: null, outcome: null, rank: null, booked_at: null, exempt: 0, ...o };
}

function world(rows: SchedJob[] = [], o: { screenKeys?: string[]; places?: WatchPlace[] } = {}) {
  let now = NOW;
  const booked: BookRow[] = [];
  const gate = new SchedGate({
    places: () => o.places ?? [desk, vm],
    open: () => rows,
    screen: (r) => (o.screenKeys ?? []).includes(r.key),
    book: (rs) => {
      booked.push(...rs);
      // As the books do: a booking for a job they don't have yet makes its row, not started.
      for (const b of rs) if (!rows.some((r) => r.kind === b.kind && r.key === b.key)) rows.push(row({ kind: b.kind, key: b.key, machine_id: b.machine_id ?? null, size: b.size ?? null, started_at: null }));
    },
    now: () => now,
  });
  return { gate, booked, rows, tick: (ms: number) => (now += ms) };
}

const ci = (key: string, o: Partial<GateAsk> = {}): GateAsk => ({ kind: 'ci', key, machine: 1, scheme: PEEK, size: 4, since: NOW - MIN, ...o });

test('every kind on a machine draws on one count: a build running there leaves CI only what is left', () => {
  // A build of 8 runs on the desktop; its 20 threads at the 80% share leave 16, so 8 are free for anything else.
  const w = world([row({ kind: 'build', key: '41', size: 8 })]);
  const got = w.gate.ask([ci('peek#1', { size: 4 }), ci('peek#2', { size: 4 }), ci('peek#3', { size: 4 })]);
  assert.equal(got.get('peek#1'), null, 'the first fits: booked');
  assert.equal(got.get('peek#2'), null, 'so does the second: 8 of 8 free');
  assert.match(got.get('peek#3')!, /^room on cara-desktop: needs 4 threads, 0 free/, 'the third waits, with the scheduler saying why');
  const books = w.booked.filter((b) => b.booked_at === NOW);
  assert.deepEqual(
    books.map((b) => [b.key, b.machine_id, b.size]),
    [
      ['peek#1', 1, 4],
      ['peek#2', 1, 4],
    ],
    'each booked one is in the books with when, where and its size',
  );
  // The lease holds its room until the books show it running: a GPU job asked now finds the desktop full.
  assert.match(w.gate.ask([{ kind: 'gpu', key: '77', machine: 1, scheme: PEEK, size: 4, since: NOW, needs: { gpu: true } }]).get('77')!, /^room on cara-desktop/);
});

test('a lease frees its room once it runs out, and at once when its start is released', () => {
  const w = world();
  assert.equal(w.gate.ask([ci('peek#1', { size: 12 })]).get('peek#1'), null);
  assert.match(w.gate.ask([ci('peek#2', { size: 4 })]).get('peek#2')!, /^room on cara-desktop/, "CI's 12 are booked");
  w.gate.release('ci', 'peek#1');
  assert.equal(w.gate.ask([ci('peek#2', { size: 4 })]).get('peek#2'), null, 'its runner refused: the room is free again');
  w.tick(SCHED.leaseMs);
  assert.equal(w.gate.ask([ci('peek#3', { size: 8 })]).get('peek#3'), null, 'a lease never seen running frees after SCHED.leaseMs');
});

test("a booking held each look keeps its room past SCHED.leaseMs: an idle standby runner's (#2639)", () => {
  const w = world();
  assert.equal(w.gate.ask([ci('peek#-5', { size: 12 })]).get('peek#-5'), null);
  for (let t = 0; t < SCHED.leaseMs * 2; t += 15_000) {
    w.tick(15_000);
    w.gate.held('ci', 'peek#-5');
  }
  assert.match(w.gate.ask([ci('peek#3', { size: 8 })]).get('peek#3')!, /^room on cara-desktop/, 'still booked');
  w.tick(SCHED.leaseMs);
  assert.equal(w.gate.ask([ci('peek#3', { size: 8 })]).get('peek#3'), null, 'no longer held: it runs out as any lease does');
});

test('a lease gives way to its books row once the job runs there, so it counts once', () => {
  const w = world();
  assert.equal(w.gate.ask([ci('peek#1', { size: 6 })]).get('peek#1'), null);
  w.rows.push(row({ kind: 'ci', key: 'peek#1', size: 6, started_at: NOW }));
  // 12 of CI's limit less the 6 running: 6 free, so a job of 6 fits (it would not if lease and row both counted).
  assert.equal(w.gate.ask([ci('peek#2', { size: 6 })]).get('peek#2'), null);
});

test("a CI desktop job and a minion's screen session never hold one VM's screen at once, and the one that waits says why", () => {
  const screen: GateAsk = { kind: 'screen', key: 's1', machine: 3, scheme: PEEK, size: 1, since: NOW };
  const desktop = ci('peek#9', { machine: 3, needs: { os: 'windows', screen: true } });
  // A minion's tools hold the VM's screen: the CI desktop job waits.
  const held = world([row({ kind: 'screen', key: 's0', machine_id: 3, size: 1 })]);
  assert.equal(held.gate.ask([desktop]).get('peek#9'), "a minion's tools hold the screen on citadel-test-vm");
  assert.deepEqual(held.booked, [], 'its books row is written once the pool has seen it (no row here yet)');
  // A CI desktop job runs on it: the minion's screen session waits.
  const busy = world([row({ kind: 'ci', key: 'peek#8', machine_id: 3, size: 4 })], { screenKeys: ['peek#8'] });
  assert.equal(busy.gate.ask([screen]).get('s1'), 'the screen on citadel-test-vm is in use');
  // A plain CI job on the VM takes no screen: the session may open.
  const plain = world([row({ kind: 'ci', key: 'peek#7', machine_id: 3, size: 4 })]);
  assert.equal(plain.gate.ask([screen]).get('s1'), null);
  // One booked this look counts for the next ask at once, before any books row shows it.
  const fresh = world();
  assert.equal(fresh.gate.ask([desktop]).get('peek#9'), null);
  assert.equal(fresh.gate.ask([screen]).get('s1'), 'the screen on citadel-test-vm is in use');
});

test("a waiting job's reason goes in its books row once, and again only when it changes", () => {
  const w = world([row({ kind: 'build', key: '41', size: 16 }), row({ kind: 'ci', key: 'peek#1', started_at: null, place: null, machine_id: null })]);
  w.gate.ask([ci('peek#1')]);
  w.gate.ask([ci('peek#1')]);
  assert.deepEqual(
    w.booked.map((b) => [b.key, b.wait_why]),
    [['peek#1', 'room on cara-desktop: needs 4 threads, 0 free']],
  );
});

test("the runner pool asks the gate for every machine, starts a job only once booked, and frees a refused start's booking", async () => {
  const asked: GateAsk[][] = [];
  const freed: string[] = [];
  let answer: string | null = 'room on cara-desktop: needs 4 threads, 2 free';
  const gate = {
    ask: (asks: readonly GateAsk[]) => (asked.push([...asks]), new Map(asks.map((a) => [a.key, answer]))),
    release: (_kind: string, key: string) => void freed.push(key),
    moved: () => {},
    held: () => {},
    screensHeld: () => new Set<number>(),
  };
  // No scheduler (a test's pool): it places and starts by its own room.
  const w = poolWorld({});
  w.pool.pass(w.sight([w.j(w.peek, 61, { name: 'test' })]));
  assert.deepEqual([w.starts.length, asked.length], [1, 0]);
  // The scheduler says wait: no runner, and the line says why.
  const w2 = poolWorld({ gate });
  const v = w2.pool.pass(w2.sight([w2.j(w2.peek, 62, { name: 'test' })]));
  assert.equal(w2.starts.length, 0);
  assert.equal(v.line[0].why, 'room on cara-desktop: needs 4 threads, 2 free (the scheduler books cara-desktop)');
  assert.deepEqual(
    asked.at(-1)!.map((a) => [a.kind, a.key, a.machine, a.scheme, a.needs?.os]),
    [['ci', 'caraminden/peek-auras#62', 1, PEEK, 'windows']],
  );
  // Booked: its runner starts; the agent refuses it, so its booking frees.
  answer = null;
  w2.tick(POOL.pollMs);
  w2.pool.pass(w2.sight([w2.j(w2.peek, 62, { name: 'test' })]));
  assert.deepEqual(
    w2.starts.map((s) => s.job),
    [62],
  );
  w2.answers[0]({ ok: false, output: 'no' });
  await until('the refused start is freed', () => freed.length === 1);
  assert.deepEqual(freed, ['caraminden/peek-auras#62']);
});

test("a build or GPU job on a machine books under its job's id and its kind, the GPU job needing the machine's GPU", () => {
  const w = world();
  assert.equal(w.gate.machineJob(1, { key: 'build:12', size: 8 }, { id: 12, project_id: PEEK, created_at: NOW - MIN }), true);
  assert.equal(w.gate.machineJob(1, { key: 'gpu:13', size: 4 }, { id: 13, project_id: PEEK, created_at: NOW - MIN }), true);
  assert.deepEqual(
    w.booked.map((b) => [b.kind, b.key, b.machine_id]),
    [
      ['build', '12', 1],
      ['gpu', '13', 1],
    ],
  );
  // One GPU job per machine: a second waits; and the VM has no GPU, so one asked there never books.
  assert.equal(w.gate.machineJob(1, { key: 'gpu:14', size: 4 }, { id: 14, project_id: PEEK, created_at: NOW }), false);
  assert.equal(w.gate.machineJob(3, { key: 'gpu:15', size: 4 }, { id: 15, project_id: PEEK, created_at: NOW }), false);
  assert.equal(w.gate.machineJob(1, { key: 'build:16', size: 4 }, undefined), false, 'a job gone from the store never starts');
});

test("a build over the machine's builds cap, which the builds lane lets start only alone, books the cap rather than waiting forever", () => {
  // The desktop's builds may use 8 threads; the lane has already checked no other build runs there.
  const w = world();
  assert.equal(w.gate.machineJob(1, { key: 'build:17', size: 12 }, { id: 17, project_id: PEEK, created_at: NOW - MIN }), true);
  assert.deepEqual(
    w.booked.map((b) => [b.key, b.size]),
    [['17', 8]],
  );
});

test("bad slots on a machine (Cara, 2026-11-29): 3 refused starts in a row skip that scheme's jobs there for 15 min, then one retry; CI health is red for that scheme only, and only its own start clears it", async () => {
  const gate = { ask: (asks: readonly GateAsk[]) => new Map(asks.map((a) => [a.key, null])), release: () => {}, moved: () => {}, held: () => {}, screensHeld: () => new Set<number>() };
  const w = poolWorld({ gate });
  const refuse = async (id: number) => {
    w.pool.pass(w.sight([w.j(w.peek, id)]));
    const n = w.answers.length;
    assert.equal(w.starts.at(-1)!.job, id, `peek job ${id} starts on the desk`);
    w.answers[n - 1]!({ ok: false, output: 'Runner registration failed: 404' });
    await until(`peek job ${id} refused`, () => w.logs.some((l) => l.includes(`couldn't start`) && l.includes(`job ${id})`)));
    w.tick(POOL.startAgainMs);
  };
  await refuse(81);
  await refuse(82);
  assert.deepEqual(w.pool.refusals(PEEK), [], 'two in a row: not yet');
  await refuse(83);
  assert.deepEqual(w.pool.refusals(PEEK), [{ machine: 'cara-desktop', why: 'Runner registration failed: 404' }], "Peek's CI health goes red on the desk");
  // Another scheme's start there works: Peek stays red, and Theory of Crafting was never red.
  w.pool.pass(w.sight([w.j(w.toc, 90)]));
  w.answers.at(-1)!({ ok: true, output: '' });
  await new Promise<void>((r) => setImmediate(r)); // its answer's handler has run
  assert.deepEqual([w.pool.refusals(PEEK).length, w.pool.refusals(TOC).length], [1, 0]);
  // Peek's jobs skip the desk, saying why, for 15 minutes from the last refusal.
  const starts = w.starts.length;
  const v = w.pool.pass(w.sight([w.j(w.peek, 84)]));
  assert.equal(w.starts.length, starts, 'no Peek start on the desk');
  assert.match(v.line.find((l) => l.id === 84)!.why!, /cara-desktop refused its scheme's last 3 starts: one more try 15 min after the last/);
  // Then one retry, not one per waiting job; it works, and Peek's red clears.
  w.tick(POOL.badSlotMs);
  w.pool.pass(w.sight([w.j(w.peek, 84), w.j(w.peek, 85)]));
  assert.deepEqual(
    w.starts.slice(starts).map((x) => x.job),
    [84],
  );
  w.answers.at(-1)!({ ok: true, output: '' });
  await until("Peek's red clears", () => w.pool.refusals(PEEK).length === 0);
});

test("a lease frees as soon as its job's row has ended, so a short job never holds its room or screen for minutes", () => {
  const w = world();
  assert.equal(w.gate.machineJob(1, { key: 'gpu:20', size: 4 }, { id: 20, project_id: PEEK, created_at: NOW }), true);
  w.rows.push(row({ kind: 'gpu', key: '20', size: 4, started_at: null }));
  assert.equal(w.gate.machineJob(1, { key: 'gpu:21', size: 4 }, { id: 21, project_id: PEEK, created_at: NOW }), false, 'one GPU job: 20 is booked');
  w.rows.splice(0); // 20 ran and ended between looks: its row is no longer open
  assert.equal(w.gate.machineJob(1, { key: 'gpu:21', size: 4 }, { id: 21, project_id: PEEK, created_at: NOW }), true);
});

test("the gate judges room only: a place's own holds (CI's lending hours) are its placer's, so a GPU Run now still books", () => {
  const w = world([], { places: [{ ...desk, off: 'is outside its lending hours' }, vm] });
  assert.equal(w.gate.machineJob(1, { key: 'gpu:30', size: 4, first: true }, { id: 30, project_id: PEEK, created_at: NOW }), true);
});

test('a runner booked for one job that took another: the booking moves to the job it took, once', () => {
  const w = world();
  assert.equal(w.gate.ask([ci('r#1', { size: 12 })]).get('r#1'), null);
  w.rows.push(row({ kind: 'ci', key: 'r#1', size: 12, started_at: null }), row({ kind: 'ci', key: 'r#2', size: 12, started_at: null }));
  w.gate.moved('ci', 'r#1', 'r#2');
  w.gate.moved('ci', 'r#1', 'r#2');
  assert.deepEqual(
    w.booked.filter((b) => b.key === 'r#2').map((b) => [b.machine_id, b.size, b.booked_at]),
    [[1, 12, NOW]],
    'the job that runs shows when it was booked',
  );
  assert.equal(
    w.gate
      .ask([ci('r#1', { size: 4 })])
      .get('r#1')!
      .startsWith('room on cara-desktop'),
    true,
    'its room is still booked, under r#2',
  );
});

test('a runner that took another job moves its booking once: the job left waiting keeps the booking it gets next', () => {
  const moves: string[][] = [];
  const gate = {
    ask: (asks: readonly GateAsk[]) => new Map(asks.map((a) => [a.key, null])),
    release: () => {},
    moved: (_kind: string, from: string, to: string) => void moves.push([from, to]),
    held: () => {},
    screensHeld: () => new Set<number>(),
  };
  const w = poolWorld({ gate });
  w.pool.pass(w.sight([w.j(w.peek, 71)]));
  const [first] = w.names;
  // GitHub hands its runner job 72; 71 goes back in line and is booked again, on a runner of its own.
  for (let look = 0; look < 3; look++) {
    w.tick(POOL.pollMs);
    w.pool.pass(w.sight([w.j(w.peek, 71), w.j(w.peek, 72, { status: 'in_progress', runner: first })]));
  }
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [71, 71],
    '71 got a second booking and runner',
  );
  assert.deepEqual(moves, [['caraminden/peek-auras#71', 'caraminden/peek-auras#72']], 'moved once, never the second booking');
});

test("a runner booked for a 12-thread build that took a 4-thread job: the booking moves at the job's own size, as the pool books it (#2536)", () => {
  const w = world();
  assert.equal(w.gate.ask([ci('r#1', { size: 12 })]).get('r#1'), null);
  w.gate.moved('ci', 'r#1', 'r#2', 4);
  assert.deepEqual(
    w.booked.filter((b) => b.key === 'r#2').map((b) => [b.machine_id, b.size]),
    [[1, 4]],
  );
  // Its lease holds 4, not 12: an 8-thread job fits beside it in CI's 12 there, where 12 would leave none.
  assert.equal(w.gate.ask([ci('r#3', { size: 8 })]).get('r#3'), null);
});

test("a minion's screen held on a VM: the gate names it, and the pool's placer sends a desktop job to another VM or says why it waits", () => {
  const w = world([row({ kind: 'screen', key: 's0', machine_id: 3, size: 1 })]);
  assert.deepEqual([...w.gate.screensHeld()], [3]);
  assert.equal(w.gate.ask([{ kind: 'screen', key: 's1', machine: 1, scheme: PEEK, size: 1, since: NOW }]).get('s1'), 'the place it names (m1) lends no screen sessions to its scheme');
  const desktop = job({ id: 1, scheme: PEEK, needs: { os: 'windows', session: true, size: 4 } });
  const at = (machines: ReturnType<typeof pc>[]) => poolPlace({ jobs: [desktop], machines, now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.machine, p.why]);
  assert.deepEqual(at([pc({ id: 3, free: 16, screenHeld: true }), pc({ id: 4, free: 8 })]), [[4, null]], 'the held VM has more room, but a minion is on its screen');
  assert.deepEqual(at([pc({ id: 3, name: 'citadel-test-vm', screenHeld: true })]), [[null, "a minion's tools hold the screen on citadel-test-vm"]]);
});

// Plot 13 S4: turns and CI on a PC share its measured room; CI's limit no longer falls 3 threads a turn.
test('eight turns on cara-desktop: CI keeps the room the measurements show', () => {
  const big: WatchPlace = { ...desk, threads: 24, measured: 3, takes: { ci: { schemes: [PEEK], threads: 24 }, turn: { schemes: [PEEK], jobs: 8 } } };
  // Eight turns waiting on Claude, seen by the samples: the PC measures 3 threads used in all.
  const turns = Array.from({ length: 8 }, (_, i) => row({ kind: 'turn', key: `${100 + i}:1`, size: 3, person_id: 1 }));
  const w = world(turns, { places: [big] });
  assert.deepEqual(
    [...w.gate.ask([ci('peek#1'), ci('peek#2'), ci('peek#3')])],
    [
      ['peek#1', null],
      ['peek#2', null],
      ['peek#3', null],
    ],
    '12 of the 19 threads the share leaves, beside 8 idle turns',
  );
});

test("a turn on a PC books its room there, and waits with the scheduler's words while the PC is busy", () => {
  const turnAsk = (key: string): GateAsk => ({ kind: 'turn', key, machine: 1, scheme: PEEK, person: 1, size: 3, since: NOW - MIN });
  const at = (measured: number): WatchPlace => ({ ...desk, threads: 20, measured, takes: { ...desk.takes, turn: { schemes: [PEEK], jobs: 4 } } });
  const calm = world([], { places: [at(2)] });
  assert.equal(calm.gate.ask([turnAsk('7:1')]).get('7:1'), null);
  assert.equal(calm.booked.at(-1)?.booked_at, NOW, 'booked as it is placed');
  const busy = world([], { places: [at(15)] });
  assert.match(busy.gate.ask([turnAsk('7:1')]).get('7:1') ?? '', /room on cara-desktop: needs 3 threads, 1 free/);
});

// #2492 (Cara, 2026-11-29, picked "Owner's turns first"): on a PC its owner lends, the owner's turn waiting there goes
// ahead of waiting CI jobs from any scheme; running ones are never stopped, and CI gets the PC back once no such turn waits.
const lent: WatchPlace = { ...desk, takes: { ...desk.takes, ci: { schemes: [PEEK], threads: 16 }, turn: { schemes: [CITADEL], jobs: 4 } } };
const ownTurn = (key: string, o: Partial<GateAsk> = {}): GateAsk => ({ kind: 'turn', key, machine: 1, scheme: CITADEL, person: 1, size: 3, since: NOW, ...o });
/** cara-desktop as it was at 22:35 PST: four of Peek's CI jobs fill the 16 threads its share leaves, and Cara's turn has its row in the books, waiting (perigee is full). */
function at2235() {
  const rows = [1, 2, 3, 4].map((n) => row({ kind: 'ci', key: `peek#${n}`, size: 4 }));
  rows.push(row({ kind: 'turn', key: '4681:1', project_id: CITADEL, person_id: 1, size: 3, started_at: null, machine_id: null, place: null }));
  return world(rows, { places: [lent] });
}
const end = (w: ReturnType<typeof at2235>, key: string) =>
  w.rows.splice(
    w.rows.findIndex((r) => r.key === key),
    1,
  );

test("the 22:35 case: the owner's turn waiting on cara-desktop gets the room a CI job frees, not the next CI job", () => {
  const w = at2235();
  assert.match(w.gate.ask([ownTurn('4681:1')]).get('4681:1')!, /^room on cara-desktop: needs 3 threads, 0 free/, 'the PC is full: the turn waits');
  end(w, 'peek#1');
  // Peek's next CI job (a ship's, ahead of turns in the line, its row in the books) asks for the 4 threads that just freed.
  w.rows.push(row({ kind: 'ci', key: 'peek#5', started_at: null }));
  const why = w.gate.ask([ci('peek#5', { ship: true, since: NOW - 30 * MIN })]).get('peek#5');
  assert.equal(why, "held for its owner's turn on cara-desktop", 'no new CI job starts there while its owner waits');
  assert.equal(w.booked.find((b) => b.key === 'peek#5')?.wait_why, why, "the CI job's wait in the books names why");
  assert.equal(w.gate.ask([ownTurn('4681:1')]).get('4681:1'), null, 'the turn places on its PC first');
});

test("a CI job held for the owner's turn starts once no such turn waits: the turn placed, gone home, or no longer asking", () => {
  const placed = at2235();
  placed.gate.ask([ownTurn('4681:1')]);
  end(placed, 'peek#1');
  end(placed, 'peek#2');
  assert.match(placed.gate.ask([ci('peek#5')]).get('peek#5')!, /^held for its owner's turn/);
  assert.equal(placed.gate.ask([ownTurn('4681:1')]).get('4681:1'), null);
  assert.equal(placed.gate.ask([ci('peek#5')]).get('peek#5'), null, 'the turn took 3 of the 8 freed: the CI job starts in the rest');

  const home = at2235();
  home.gate.ask([ownTurn('4681:1')]);
  end(home, 'peek#1');
  home.rows.find((r) => r.key === '4681:1')!.started_at = NOW;
  home.rows.find((r) => r.key === '4681:1')!.place = 'perigee';
  assert.equal(home.gate.ask([ci('peek#5')]).get('peek#5'), null, "a worker freed on perigee and the turn started there: the PC is CI's again");

  const gone = at2235();
  gone.gate.ask([ownTurn('4681:1')]);
  end(gone, 'peek#1');
  gone.tick(SCHED.ownerHoldMs);
  assert.equal(gone.gate.ask([ci('peek#5')]).get('peek#5'), null, 'a turn that stopped asking for the PC (stopped, or waiting for perigee only) holds it no longer');
});

test("an owner's turn holds CI off only for room CI's ending would free: not its own turn limit, nor the PC's own use", () => {
  // Its turn count is at the most the PC takes: holding CI back would free nothing for it.
  const capped: WatchPlace = { ...lent, takes: { ...lent.takes, turn: { schemes: [CITADEL], jobs: 1 } } };
  const rows = [row({ kind: 'turn', key: '1:1', project_id: CITADEL, person_id: 1, size: 3 }), row({ kind: 'turn', key: '4681:1', project_id: CITADEL, person_id: 1, size: 3, started_at: null, machine_id: null, place: null })];
  const w = world(rows, { places: [capped] });
  assert.match(w.gate.ask([ownTurn('4681:1')]).get('4681:1')!, /the most it takes/);
  assert.equal(w.gate.ask([ci('peek#5')]).get('peek#5'), null);
  // A game takes 15 of the 16 threads the share leaves: even with every job there ended the turn wouldn't fit.
  const game = world([row({ kind: 'turn', key: '4681:1', project_id: CITADEL, person_id: 1, size: 3, started_at: null, machine_id: null, place: null })], { places: [{ ...lent, measured: 15 }] });
  assert.match(game.gate.ask([ownTurn('4681:1', { since: NOW - 30 * MIN })]).get('4681:1')!, /^room on cara-desktop/);
  assert.match(game.gate.ask([ci('peek#5', { size: 1 })]).get('peek#5') ?? '', /^(?!held)/, 'a CI job is never held for a turn that can never fit');
});

test("a Windows run and its minion's own screen are one use of the PC: neither waits for the other, and everyone else's jobs still count (#3062)", () => {
  // citadel-test-vm: 6 threads, 4 to lend. Its samples show the run's own 4 once it goes.
  const six = (measured: number): WatchPlace => ({ ...vm, threads: 6, measured });
  const mine = row({ kind: 'screen', key: 's1', machine_id: 3, ticket_id: 7, size: 1 });
  const idle = world([mine], { places: [six(0)] });
  assert.equal(idle.gate.free(3, 'gpu', 7)!.free, 4, "its minion's run has the whole share");
  assert.equal(idle.gate.free(3, 'gpu', 8)!.free, 3, "another minion's run counts that screen");
  assert.equal(idle.gate.free(3, 'gpu')!.free, 3, 'so does a run of no known minion');
  const busy = world([mine, row({ kind: 'ci', key: 'peek#1', machine_id: 3, size: 2 })], { places: [six(0)] });
  assert.equal(busy.gate.free(3, 'gpu', 7)!.free, 2, 'CI there still fills it');

  const screen = (size: number): GateAsk => ({ kind: 'screen', key: 's2', machine: 3, scheme: PEEK, size, since: NOW });
  const full = world([], { places: [six(4)] });
  assert.match(full.gate.ask([screen(1)]).get('s2')!, /needs 1 thread, 0 free/, "another minion's screen waits for the run");
  assert.equal(full.gate.ask([screen(0)]).get('s2'), null, "the run's own minion's takes no more room");
  assert.match(
    world([mine], { places: [six(4)] })
      .gate.ask([screen(0)])
      .get('s2')!,
    /the screen on citadel-test-vm is in use/,
    'one session holds a screen, whatever its size',
  );
});
