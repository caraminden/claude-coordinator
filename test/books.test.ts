// The books (Plot 13 S0, src/books.ts): each placer's rows for a placed, a waiting and an ended job, through bookRows.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { bookRows, machineJobBook, runnerPlace } from '../src/books.ts';
import { BooksIngest, historyBook } from '../src/books-ingest.ts';
import { Store } from '../src/db.ts';
import { MachineRelay } from '../src/machines.ts';
import { TurnLine, keyOfTurn, type LineHost } from '../src/turn-line.ts';
import { TurnCpu, treeTicks } from '../src/turn-cpu.ts';

const root = mkdtempSync(join(tmpdir(), 'books-'));
after(() => rmSync(root, { recursive: true, force: true }));

const row = (store: Store, kind: Parameters<Store['schedJob']>[0], key: string) => {
  const r = store.schedJob(kind, key);
  assert.ok(r, `a ${kind} row ${key}`);
  return r;
};

test('bookRows fills only what each piece of news knows, keeps the earliest ask, and moves place and machine together', () => {
  const store = new Store(':memory:');
  bookRows(store.db, [{ kind: 'ci', key: 'a', asked_at: 100, label: 'test', size: 4 }]);
  bookRows(store.db, [{ kind: 'ci', key: 'a', place: 'machine', machine_id: 7 }]);
  bookRows(store.db, [{ kind: 'ci', key: 'a', place: 'github', started_at: 200 }]);
  bookRows(store.db, [{ kind: 'ci', key: 'a', ended_at: 300, cores: 2.5, asked_at: 150 }]);
  const r = row(store, 'ci', 'a');
  assert.deepEqual([r.asked_at, r.started_at, r.ended_at, r.place, r.machine_id, r.label, r.size, r.cores], [100, 200, 300, 'github', null, 'test', 4, 2.5]);
  // Heard of only as it ended: asked when it started.
  bookRows(store.db, [{ kind: 'build', key: 'b', started_at: 50, ended_at: 90 }]);
  assert.equal(row(store, 'build', 'b').asked_at, 50);
});

/** A turn line of `size` perigee workers on a fake host whose books are a real store, under a mocked clock. */
function line(t: TestContext, size = 1) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const books = new Store(':memory:');
  books.setSetting('turn-pool', { size, at: 0, fixed: { size, by: 'cara' } });
  const ends = new Map<number, () => void>();
  const exempt = new Set<number>();
  const forced = new Set<number>();
  const host: LineHost = {
    store: books,
    exempt: (id) => exempt.has(id),
    busy: () => false,
    asks: (id) => ({ person: id * 10, rank: id % 3 }),
    forced: (id) => (forced.has(id) ? { user: 7, by: 'Josh' } : null),
    start: (e) => void run(e.ticket),
    pauseTurn: () => {},
    changed: () => {},
    carded: () => [],
    books,
    gapMs: 0,
    detached: false,
  };
  let l = new TurnLine(host);
  function run(id: number): boolean {
    if (!l.enter(id)) return false;
    void l.hold(id, () => new Promise<void>((r) => ends.set(id, r)));
    return true;
  }
  return {
    books,
    exempt,
    forced,
    get l() {
      return l;
    },
    run,
    restart: () => void (l = new TurnLine(host)),
    async end(id: number) {
      ends.get(id)!();
      for (let i = 0; i < 5; i++) await Promise.resolve();
      t.mock.timers.tick(1);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
    tick: (ms: number) => t.mock.timers.tick(ms),
    turns: () => books.schedJobs({ kind: 'turn' }),
  };
}

test('turns: one placed at once, one that waits for the worker and why, and each ended, with whose share and its step', async (t) => {
  const x = line(t);
  assert.equal(x.run(1), true);
  x.tick(2000);
  assert.equal(x.run(2), false);
  const [one, two] = x.turns();
  assert.deepEqual([one!.key, one!.place, one!.started_at, one!.asked_at, one!.wait_why, one!.person_id, one!.size, one!.over], [keyOfTurn({ ticket: 1, since: 1_000_000 }), 'perigee', 1_000_000, 1_000_000, null, 10, 3, null]);
  assert.deepEqual([two!.started_at, two!.place, two!.wait_why, two!.rank], [null, null, "perigee's 1 worker is taken", 2]);
  x.tick(5000);
  await x.end(1);
  const [ended, placed] = x.turns();
  assert.deepEqual([ended!.ended_at, ended!.outcome], [1_007_000, 'done']);
  assert.deepEqual([placed!.key, placed!.asked_at, placed!.started_at, placed!.place, placed!.wait_why], [two!.key, 1_002_000, 1_007_001, 'perigee', "perigee's 1 worker is taken"], 'the same row, started: its wait is 5 s');
});

test("turns: a Start now past perigee's size is booked over it; one taken out of the line unstarted ends as left", async (t) => {
  const x = line(t);
  x.run(1);
  x.run(2);
  x.run(3);
  x.forced.add(2);
  x.l.force(2);
  await x.end(1); // frees nothing for 3: 2 went first
  const two = x.turns().find((r) => r.ticket_id === 2)!;
  assert.deepEqual([two.started_at !== null, two.over, two.place], [true, 'forced', 'perigee']);
  assert.equal(x.l.leave(3), true);
  const three = x.turns().find((r) => r.ticket_id === 3)!;
  assert.deepEqual([three.started_at, three.outcome], [null, 'left']);
});

test("turns: a Taskmaster's takes no worker and is booked exempt; a restart ends rows nothing runs or waits for, and a re-attached turn keeps its row", async (t) => {
  const x = line(t);
  x.exempt.add(9);
  x.run(9);
  x.run(1);
  x.run(2);
  const nine = x.turns().find((r) => r.ticket_id === 9)!;
  assert.deepEqual([nine.exempt, nine.place, nine.started_at], [1, 'perigee', 1_000_000]);
  // A restart: 1 is re-attached, 2 still waits (the line is saved), 9's process was lost.
  x.restart();
  x.exempt.delete(9);
  x.l.close();
  void x.l.reattach(1, () => new Promise(() => {}));
  x.l.open(0);
  const by = (id: number) => x.turns().find((r) => r.ticket_id === id)!;
  assert.deepEqual([by(1).ended_at, by(1).outcome], [null, null], "the re-attached turn's row runs on");
  assert.equal(x.turns().filter((r) => r.ticket_id === 1).length, 1);
  assert.deepEqual([by(2).ended_at, by(2).started_at], [null, null], 'the waiting one still waits');
  assert.deepEqual([by(9).outcome, by(9).ended_at !== null], ['lost', true]);
});

test('turns: a restart re-attaches a running turn to its own row, not to the newer row of a turn of its that waits', (t) => {
  const x = line(t, 2);
  x.books.bookJobs([
    { kind: 'turn', key: '4:1', ticket_id: 4, asked_at: 1, started_at: 1, place: 'perigee' },
    { kind: 'turn', key: '4:2', ticket_id: 4, asked_at: 2 },
  ]);
  x.restart();
  x.l.close();
  void x.l.reattach(4, () => new Promise(() => {}));
  x.l.open(0);
  assert.equal(x.l.bookKey(4), '4:1');
  assert.deepEqual(
    x.turns().map((r) => [r.key, r.outcome]),
    [
      ['4:1', null],
      ['4:2', 'lost'],
    ],
  );
});

test('turns: a restart keeps a re-attached turn its first start, so the books show no wait it never had (#2498)', async (t) => {
  const x = line(t, 2);
  x.run(1);
  x.tick(60_000);
  x.run(2);
  x.tick(60_000);
  x.run(3); // both workers taken: 3 really waits
  x.tick(20 * 60_000);
  x.restart();
  x.l.close();
  let endOne = () => {};
  void x.l.reattach(1, () => new Promise<void>((r) => (endOne = r)));
  void x.l.reattach(2, () => new Promise(() => {}));
  x.l.open(0);
  const by = (id: number) => x.turns().find((r) => r.ticket_id === id)!;
  assert.deepEqual([by(1).asked_at, by(1).started_at], [1_000_000, 1_000_000], 'turn 1 started when it asked, before the restart');
  assert.deepEqual([by(2).asked_at, by(2).started_at], [1_060_000, 1_060_000]);
  // Every turn whose row shows a wait says why it waited.
  endOne();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  x.tick(1);
  for (const r of x.turns()) if (r.started_at !== null && r.started_at > r.asked_at) assert.ok(r.wait_why, `row ${r.key} waited ${r.started_at - r.asked_at} ms with no reason`);
  assert.ok(by(3).started_at! > by(3).asked_at, '3 waited for a worker');
});

test("turns: a turn's measured threads are its samples' 90th percentile, on its row", async (t) => {
  // A fake /proc: the wrapper (its command line names the folder) and one child, each with CPU ticks.
  const proc = join(root, 'proc');
  const dir = join(root, 'turn-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pid.json'), JSON.stringify({ wrapper: 11, claude: 12 }));
  const put = (pid: number, ticks: number, kids: number[]) => {
    mkdirSync(join(proc, String(pid), 'task', String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'cmdline'), pid === 11 ? `node\0turn-wrapper.mjs\0${dir}\0` : 'claude\0');
    // pid (comm) state ppid ... utime is field 14; its four CPU fields split between own and reaped children.
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (n o) S 1 ${Array(9).fill(0).join(' ')} ${ticks / 2} ${ticks / 2} 0 0 20 0`);
    writeFileSync(join(proc, String(pid), 'task', String(pid), 'children'), kids.join(' '));
  };
  put(11, 0, [12]);
  put(12, 0, []);
  assert.equal(await treeTicks(11, proc), 0);
  let now = 0;
  const cpu = new TurnCpu(proc, () => now);
  cpu.watch(1, dir);
  await cpu.tick();
  for (const [at, ticks] of [
    [10_000, 1000], // 1 thread
    [20_000, 3000], // 2
    [30_000, 3400], // 0.4
  ] as const) {
    now = at;
    put(12, ticks, []);
    await cpu.tick();
  }
  const x = line(t);
  x.run(1);
  cpu.end(1, x.l.bookKey(1), x.books);
  x.l.ended(1, 'failed');
  await x.end(1);
  assert.deepEqual([x.turns()[0]!.cores, x.turns()[0]!.outcome], [2, 'failed'], "the runner's word on how it ended wins over the line's done");
});

test("turns: a row its turn's resume goes on in (a usage limit, an account switch) ends as its last turn did, not its first (#2498)", async (t) => {
  const x = line(t);
  const ends: (() => void)[] = [];
  const step = () => void x.l.hold(1, () => new Promise<void>((r) => ends.push(r)));
  assert.equal(x.l.enter(1), true);
  step();
  // The turn hits its 5-hour limit (the runner calls that a failed exit) and its resume on another login starts in its lane, holding the same worker.
  assert.equal(x.l.enter(1, 'switch'), true);
  step();
  x.l.ended(1, 'failed');
  ends[0]!();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  x.l.ended(1, 'done');
  ends[1]!();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const rows = x.turns();
  assert.equal(rows.length, 1, 'one row for both turns');
  assert.deepEqual([rows[0]!.ended_at !== null, rows[0]!.outcome], [true, 'done']);
});

// Cara, 2026-11-29, on #2431's card ("Add it to S4's brief"): a turn on a PC books its CPU the same way, from its wrapper's cpu.json there.
test("turns on a PC: the cpu.json its wrapper writes there, kept in step by its agent, gives its row's cores by the PC's clock", async (t) => {
  const dir = join(root, 'turn-pc');
  mkdirSync(dir, { recursive: true });
  const cpu = new TurnCpu(join(root, 'no-proc'), () => 5);
  cpu.watch(2, dir, true);
  await cpu.tick();
  writeFileSync(join(dir, 'cpu.json'), 'not yet whole');
  await cpu.tick();
  // The PC's clock, not this server's (fixed at 5 here): 1, 3, then 0.5 threads; a reading not newer than the last adds nothing.
  for (const [at, ticks] of [
    [1_000_000, 0],
    [1_010_000, 1000],
    [1_010_000, 9999],
    [1_020_000, 4000],
    [1_030_000, 4500],
  ] as const) {
    writeFileSync(join(dir, 'cpu.json'), JSON.stringify({ at, ticks }));
    await cpu.tick();
  }
  const x = line(t);
  x.run(2);
  cpu.end(2, x.l.bookKey(2), x.books);
  await x.end(2);
  assert.equal(x.turns()[0]!.cores, 3, 'the 90th percentile of 1, 3 and 0.5 threads, nearest rank as for perigee turns');
});

test('CI jobs: the runner pool books a job as it is seen (waiting), placed and taken (started), and ended with what it measured', () => {
  const store = new Store(':memory:');
  const seen = { repo: 'o/r', run_id: 1, project_id: null, labels: '[]', size: 4, ship: 1, first_seen: 1000 };
  store.poolLook({
    seen: [
      { ...seen, job_id: 1, name: 'a' },
      { ...seen, job_id: 2, name: 'b' },
      { ...seen, job_id: 3, name: 'c', ship: 0 },
    ],
    ran: [],
    placed: [],
    ended: [],
    at: 1000,
  });
  store.poolLook({
    seen: [],
    ran: [
      { repo: 'o/r', job_id: 1, runner: 'pool-m5-1', ran_on: 5, started_at: 2000 },
      { repo: 'o/r', job_id: 2, runner: 'GitHub Actions 3', ran_on: null, started_at: 2500 },
    ],
    placed: [{ repo: 'o/r', job_id: 1, machine: 5 }],
    ended: [],
    at: 2000,
  });
  // Out of GitHub's list for a look (booked ended), then back: open again, as pool_jobs is.
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/r', job_id: 2, cores: null }], at: 3000 });
  store.poolLook({ seen: [{ ...seen, job_id: 2, name: 'b' }], ran: [], placed: [], ended: [], at: 4000 });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/r', job_id: 1, cores: 3.2 }], at: 9000 });
  const [a, b, c] = ['o/r#1', 'o/r#2', 'o/r#3'].map((k) => row(store, 'ci', k));
  assert.deepEqual([a!.asker, a!.label, a!.asked_at, a!.started_at, a!.ended_at, a!.place, a!.machine_id, a!.cores, a!.size], ['ship', 'a', 1000, 2000, 9000, 'machine', 5, 3.2, 4]);
  assert.deepEqual([b!.place, b!.machine_id, b!.started_at, b!.ended_at], ['github', null, 2500, null]);
  assert.deepEqual([c!.asker, c!.place, c!.started_at, c!.wait_why], [null, null, null, null], 'still waiting for a runner');
  store.poolLook({ seen: [], ran: [], placed: [], ended: [], waits: [{ repo: 'o/r', job_id: 3, why: 'room on pc: needs 4 threads, 0 free' }], at: 9500 });
  assert.equal(row(store, 'ci', 'o/r#3')!.wait_why, 'room on pc: needs 4 threads, 0 free', "the pool's own reason, which only its log had (#2406)");
  assert.deepEqual([runnerPlace('perigee-12', null), runnerPlace('someone-else', null)], ['perigee', 'other']);
});

test('builds and GPU jobs: every change to a machine job reaches its row, waiting with why, placed on its machine, ended with how', () => {
  const store = new Store(':memory:');
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const p = store.createProject('P', null);
  const m = store.createMachine('box', 'h', 'Cara', cara.id);
  const base = { machine_id: m.id, project_id: p.id, ticket_id: null, contraption_id: null, asked_by: '#3 in P', kind_hash: 'h', inputs: '[]', limit_s: 60, reason: '', created_at: 1000 };
  const gpu = store.addMachineJob({ ...base, kind_name: 'sd', kind: JSON.stringify({ name: 'sd', gpu: true }), run_when: 'hours', state: 'needs-go' });
  const build = store.addMachineJob({ ...base, kind_name: 'apk', kind: JSON.stringify({ name: 'apk', lane: 'builds', threads: 8 }), run_when: 'now', state: 'queued', go: 'builds', go_by: 'the Builds role' });
  assert.deepEqual([row(store, 'gpu', String(gpu.id)).wait_why, row(store, 'gpu', String(gpu.id)).size, row(store, 'gpu', String(gpu.id)).started_at], ["waiting for its machine owner's go", 4, null]);
  store.updateMachineJob(build.id, { state: 'running', started_at: 5000 });
  store.updateMachineJob(build.id, { state: 'done', ended_at: 8000 });
  const b = row(store, 'build', String(build.id));
  assert.deepEqual([b.place, b.machine_id, b.asked_at, b.started_at, b.ended_at, b.outcome, b.size, b.wait_why, b.asker], ['machine', m.id, 1000, 5000, 8000, 'done', 8, 'waiting for room on its machine', '#3 in P']);
  assert.equal(machineJobBook({ ...gpu, state: 'queued' }).wait_why, 'waiting for its job hours or the job ahead');
});

/** An event stream as the relay writes it. */
function stream() {
  const res = new EventEmitter() as EventEmitter & ServerResponse & { ended: boolean };
  res.ended = false;
  Object.assign(res, { writableLength: 0, writeHead() {}, write: () => true, end: () => void (res.ended || ((res.ended = true), res.emit('close'))) });
  return res;
}

test("screen sessions: the pooled Windows tools' session is booked on its machine as it opens and ended as it closes; a restart ends what was open", () => {
  const store = new Store(':memory:');
  const relay = new MachineRelay(store, () => {});
  const box = store.createMachine('box', 'x', 'Cara', store.createUser({ name: 'Cara', login: 'cara' }).id);
  relay.connectAgent(box, stream(), { host: 'h', command: 'fake-mcp' });
  const named = stream();
  assert.equal(relay.openSession(box.id, { ticketId: 1, projectId: 1 }, 'mcp', '#1', named), true);
  const pooled = stream();
  assert.equal(relay.openSession(box.id, { ticketId: 2, projectId: 1 }, 'mcp', '#2', pooled, true), true);
  const [s] = store.schedJobs({ kind: 'screen' });
  assert.equal(store.schedJobs({ kind: 'screen' }).length, 1, "a named machine's tools are no screen job");
  assert.deepEqual([s!.ticket_id, s!.place, s!.machine_id, s!.started_at !== null, s!.ended_at, s!.asker], [2, 'machine', box.id, true, null, '#2']);
  pooled.end();
  assert.equal(row(store, 'screen', s!.key).outcome, 'done');
  relay.openSession(box.id, { ticketId: 3, projectId: 1 }, 'mcp', '#3', stream(), true);
  new MachineRelay(store, () => {});
  assert.deepEqual(
    store.schedJobs({ kind: 'screen' }).map((r) => r.outcome),
    ['done', 'lost'],
  );
  relay.disconnect(box.id);
});

test("screen sessions on a machine switched on to the scheduler: booked at the tools' first call, a busy screen refuses the call with why, and held to the turn's end", () => {
  const store = new Store(':memory:');
  const relay = new MachineRelay(store, () => {});
  const box = store.createMachine('test-vm', 'x', 'Cara', store.createUser({ name: 'Cara', login: 'cara' }).id);
  relay.connectAgent(box, stream(), { host: 'h', command: 'fake-mcp' });
  let busy: string | null = 'The screen on test-vm is busy: a CI desktop job (peek#9) has been on it for 4 min.';
  const took: string[] = [];
  relay.screens = { on: (id) => id === box.id, take: (s) => (took.push(s.key), busy) };
  const said: string[] = [];
  const pooled = Object.assign(stream(), { write: (d: string) => (said.push(d), true) });
  assert.equal(relay.openSession(box.id, { ticketId: 2, projectId: 1 }, 'mcp', '#2', pooled, true), true);
  const id = (JSON.parse(said[0]!.slice(6)) as { session: string }).session;
  assert.deepEqual(store.schedJobs({ kind: 'screen' }), [], 'opened but unused: no screen held, so CI may take it');
  const call = (n: number) => relay.fromSession(id, { ticketId: 2, projectId: 1 }, { jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'screenshot', arguments: {} } });
  assert.equal(call(1), true);
  const refused = JSON.parse(said.at(-1)!.slice(6)) as { message: { id: number; result: { isError: boolean; content: { text: string }[] } } };
  assert.deepEqual([refused.message.id, refused.message.result.isError], [1, true]);
  assert.equal(refused.message.result.content[0]!.text, busy, "the scheduler's words, as the minion's tool result");
  assert.deepEqual(store.schedJobs({ kind: 'screen' }), [], 'still not held');
  busy = null;
  call(2);
  const [s] = store.schedJobs({ kind: 'screen' });
  assert.deepEqual([s!.key, s!.machine_id, s!.started_at !== null, s!.ended_at, s!.asker], [id, box.id, true, null, '#2'], 'booked at the call that got the screen');
  call(3);
  assert.equal(took.length, 2, 'held from then on: later calls ask nothing');
  pooled.end();
  assert.equal(row(store, 'screen', id).outcome, 'done');
  // Switched on, a session never used ends with nothing in the books.
  const idle = stream();
  relay.openSession(box.id, { ticketId: 3, projectId: 1 }, 'mcp', '#3', idle, true);
  idle.end();
  assert.equal(store.schedJobs({ kind: 'screen' }).length, 1);
  relay.disconnect(box.id);
});

test("perigee's heavy jobs and cloud steps: booked from their history lines as they end, once each, and none another placer books", async () => {
  const dir = join(root, 'heavy');
  mkdirSync(dir, { recursive: true });
  const store = new Store(':memory:');
  const citadel = store.createProject('Citadel', null);
  const lines = [
    '2026-11-29T13:58:18-0800\tCitadel #2426 (cara)\tnode --test a\there\t0\t15\t0\t3\t30\tnone',
    '2026-11-29T14:00:00-0800\tCitadel #2426 (cara)\tnode --test b\there\t40\t10\t1\t3\t-\tslots',
    '2026-11-29T14:01:00-0800\tCitadel #2426 (cara)\tcargo build\ton:box\t0\t100\t0\t-\t-\tnone',
    '2026-11-29T14:02:00-0800\tCitadel #2426 (cara)\tnode --test c\tci:o/r\t0\t100\t0\t-\t-\tnone',
    '2026-11-29T14:03:00-0800\tCI fallback\tjob 5\there\t0\t100\t0\t-\t9\tnone',
  ];
  writeFileSync(join(dir, 'history'), `${lines.join('\n')}\n2026-11-29T14:04:00-0800\tCitadel half a li`);
  writeFileSync(join(dir, 'cloud-history'), '2026-11-29T22:10:00.000Z\tCitadel #2431\tnpm test\tcloud\t0\t600\t0\t-\n2026-11-29T22:11:00.000Z\tCitadel #2437\tnpm test\tcloud\t0\t60\t0\tk:7:100\n');
  const ingest = new BooksIngest(store, dir);
  await ingest.run();
  await ingest.run();
  const builds = store.schedJobs({ kind: 'build' });
  assert.equal(builds.length, 2, "perigee's own lines only, and the half-written line waits");
  const [a, b] = builds;
  const at = Date.parse('2026-11-29T13:58:18-0800');
  assert.deepEqual([a!.place, a!.project_id, a!.asked_at, a!.started_at, a!.ended_at, a!.cores, a!.wait_why, a!.outcome, a!.label], ['perigee', citadel.id, at, at, at + 15_000, 2, null, 'done', 'node --test a']);
  assert.deepEqual([b!.started_at! - b!.asked_at, b!.wait_why, b!.outcome, b!.cores], [40_000, 'slots', 'exit 1', null]);
  const [c, ...more] = store.schedJobs({ kind: 'cloud-step' });
  assert.deepEqual(more, [], 'a step the server booked as it asked (k:) is not booked again from its history line');
  assert.deepEqual([c!.place, c!.started_at, c!.ended_at], ['cloud', Date.parse('2026-11-29T22:10:00.000Z') - 600_000, Date.parse('2026-11-29T22:10:00.000Z')]);
  // The rest of the half line comes, then a trim (the newest half kept, by a rename) reads it all again, once each.
  appendFileSync(join(dir, 'history'), 'ne\tx\there\t0\t1\t0\t-\t-\tnone\n');
  await ingest.run();
  assert.equal(store.schedJobs({ kind: 'build' }).length, 3);
  writeFileSync(join(dir, 'history'), `${lines.slice(1).join('\n')}\n`);
  await ingest.run();
  assert.equal(store.schedJobs({ kind: 'build' }).length, 3);
  assert.equal(historyBook('not a line', 'history', new Map()), null);
});
