import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolSight, SeenJob } from '../src/ci-ships.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Store } from '../src/db.ts';
import { ciPoolRoutes } from '../src/routes/ci-pool.ts';
import { agentBusy, line, machineOfRunner, noConsole, osOfLabel, place, POOL, type PoolPc, RECONNECT_MS, RunnerPool, settle } from '../src/runner-pool.ts';
import type { Profile } from '../src/job-profile.ts';
import { POOL_NAME } from '../src/runner-slots.ts';
import type { GateAsk } from '../src/sched-gate.ts';
import { books, CITADEL, deskPc, job, MANDATE, NOW, PEEK, poolWorld, TOC } from './pool-fixtures.ts';
import type { PoolRow } from '../src/db/runner-pool.ts';

// A 10-minute run's trace at `threads` throughout: its kind's profile, whose steady level sizes the kind since #2672.
const flat = (threads: number | null) => (threads === null ? null : JSON.stringify(Array.from({ length: 20 }, () => [threads, null])));

test('the watcher keeps the books, counts running jobs as used room, and logs each would-start once', () => {
  const repo = 'caraminden/peek-auras';
  let now = NOW;
  const logs: string[] = [];
  const store = books();
  const desk = deskPc({ id: 1 });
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

test("traces are kept a kind and OS, read back newest first, and pruned past each one's newest; the model's rows go after keepMs (#2542)", () => {
  const store = new Store(':memory:');
  const job = (job_id: number) => ({ repo: 'o/peek', job_id, run_id: job_id, project_id: PEEK, name: 'build', labels: '[]', size: 4, ship: 0, first_seen: NOW });
  const ran = (job_id: number, runner: string) => ({ repo: 'o/peek', job_id, runner, ran_on: 7, started_at: NOW });
  store.poolLook({ seen: [1, 2, 3, 4, 5].map(job), ran: [ran(1, 'pool-m7-l1-1-0'), ran(2, 'pool-m7-w1-2-0'), ran(3, 'pool-m7-l1-3-0'), ran(5, 'gh-runner-1')], placed: [], ended: [], at: NOW });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 1, cores: 5, trace: '[[5,null]]' }], at: NOW + 1 });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 2, cores: 6, trace: '[[1,2],[6,3]]' }], at: NOW + 2 });
  store.poolLook({
    seen: [],
    ran: [],
    placed: [],
    ended: [
      { repo: 'o/peek', job_id: 3, cores: 7, trace: '[[7,null]]' },
      { repo: 'o/peek', job_id: 4 },
    ],
    at: NOW + 3,
  });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: 5, cores: 3, trace: '[[3,null]]' }], at: NOW + 4 });
  assert.deepEqual(
    store.poolTraces(10).map((r) => [r.runner, r.ran_on, r.trace]),
    [
      ['pool-m7-l1-3-0', 7, '[[7,null]]'],
      ['pool-m7-w1-2-0', 7, '[[1,2],[6,3]]'],
      ['pool-m7-l1-1-0', 7, '[[5,null]]'],
    ],
    "each OS's newest first; a run on another runner (no OS known) is no kind's",
  );
  assert.deepEqual(
    store.poolTraces(1).map((r) => r.runner),
    ['pool-m7-l1-3-0', 'pool-m7-w1-2-0'],
    'a newer Linux run leaves the Windows trace in its own last runs',
  );
  const would = (job_id: number, at: number) => ({ repo: 'o/peek', job_id, at, pool: null, pool_why: 'waits', would: 7, steady: 12.5, risk: 0.02, why: 'cara-desktop: fits' });
  store.poolWouldSave([would(1, NOW), would(1, NOW + POOL.keepMs + 5), would(1, NOW)]);
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM pool_would').get() as { n: number }).n, 2, 'one row a job and moment');
  store.poolPrune(NOW + POOL.keepMs, 1);
  assert.deepEqual(
    (store.db.prepare('SELECT job_id FROM pool_jobs ORDER BY job_id').all() as { job_id: number }[]).map((r) => r.job_id),
    [2, 3, 5],
    "5 is the kind's newest measured run, its learned size's; 3 and 2 are each OS's newest trace; 1 and 4 go",
  );
  assert.deepEqual(
    (store.db.prepare('SELECT at FROM pool_would').all() as { at: number }[]).map((r) => r.at),
    [NOW + POOL.keepMs + 5],
  );
  store.db.close();
});

test("a look seats a run's shard whose compile finished before a fresh run's first job, and marks only that run as begun (#2579)", () => {
  const w = poolWorld({ limit: 4 });
  const fresh = w.j(w.toc, 21, { created: NOW - 5 * 60_000 });
  const compile = w.j(w.peek, 31, { run: 30, status: 'completed', created: NOW - 8 * 60_000 });
  const shard = w.j(w.peek, 32, { run: 30, created: NOW - 60_000 });
  const v = w.pool.pass(w.sight([fresh, compile, shard]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [32],
    'room for one: the shard of the started run',
  );
  assert.deepEqual(
    v.line.map((x) => [x.id, x.starting]),
    [
      [32, true],
      [21, false],
    ],
  );
});

test("a run begun on GitHub's own runners (a finished hosted job) counts as started too (#2579)", () => {
  const w = poolWorld({ limit: 4 });
  const fresh = w.j(w.toc, 21, { created: NOW - 5 * 60_000 });
  const shard = w.j(w.peek, 32, { run: 30, created: NOW - 60_000 });
  w.pool.pass({ ...w.sight([fresh, shard]), begun: new Set([`${w.peek}#30`]) });
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [32],
  );
});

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
  const jobs = () => w.sight([w.j(w.toc, 11), w.j(w.toc, 12), w.j(w.toc, 13)]);
  w.pool.pass(jobs());
  assert.deepEqual(waits(), ['Runner pool: caraminden/theory-of-crafting "job 12" (job 12) waits: room on cara-desktop: needs 4 threads, 0 free', 'Runner pool: caraminden/theory-of-crafting "job 13" (job 13) waits: room on cara-desktop: needs 4 threads, 0 free'], 'job 11 started; the other two wait for its room');
  w.tick(POOL.pollMs);
  w.pool.pass(jobs());
  assert.equal(waits().length, 2, 'the same reasons again: nothing new');
  // The scheduler's books get each reason too, when it changes (#2406: ToC's check waited 10 minutes with wait_why empty).
  assert.deepEqual(
    w.store.looks.flatMap((l) => l.waits ?? []),
    [12, 13].map((job_id) => ({ repo: 'caraminden/theory-of-crafting', job_id, why: 'room on cara-desktop: needs 4 threads, 0 free' })),
  );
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
  // One retry after POOL.badSlotMs (its scheme's bad slot, Cara, 2026-11-29); a start that works clears it at once.
  w.tick(POOL.badSlotMs);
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
  const w = poolWorld({ more: [vm] });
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

// One PC (CI limit 4) that is off, one test VM that is on, one plain job: the VM may take it only when the PC never could. CI
// health and the ship scripts must say what place() does (#2877).
for (const [what, pool, onPc, takes] of [
  ['bigger across the pool than on the PC: it waits for the PC', 6, 3, false],
  ['smaller across the pool than on the PC, over its limit there: the VM runs it', 3, 6, true],
] as const)
  test(`CI health agrees with place() on a job kind measured ${what}`, () => {
    const vm: PoolPc = { id: 12, name: 'citadel-test-vm', priority: null, os: ['windows'], session: true, vm: true, schemes: [PEEK], limit: 8, off: null, hosts: ['VM'] };
    const flatly = (steady: number): Profile => ({ runs: [[steady]], steady, peak: steady, burstSec: 0, burstAt: 0, memGb: null });
    const none: boolean[] = [];
    const w = poolWorld({ limit: 4, more: [vm], fallback: { look: (jobs) => none.push(...jobs.map((f) => f.none)) }, model: () => ({ profile: () => ({ ...flatly(pool), on: new Map([[1, flatly(onPc)]]) }), kwin: () => 1, risk: () => 0.05 }) });
    Object.assign(w.desk, { session: false, off: 'is paused', pc: { threads: 32, used: 0 } });
    const [placed] = w.pool.pass(w.sight([w.j(w.peek, 31)])).line;
    assert.equal(w.starts.length, takes ? 1 : 0, placed.why ?? 'placed');
    assert.deepEqual(w.pool.able(PEEK), takes ? ['citadel-test-vm'] : []);
    assert.deepEqual(none, [!takes], 'kept for a PC that is off, it counts towards the fallback (#2882)');
  });

test("CI health and the ship scripts agree with place() that a test VM takes a plain job while the only PC keeps refusing the scheme's starts", async () => {
  const vm: PoolPc = { id: 12, name: 'citadel-test-vm', priority: null, os: ['windows'], session: true, vm: true, schemes: [PEEK], limit: 8, off: null, hosts: ['VM'] };
  const w = poolWorld({ more: [vm] });
  w.desk.session = false;
  for (let n = 0; n < POOL.refusedAfter; n++) {
    w.pool.pass(w.sight([w.j(w.peek, 31)]));
    w.answers.at(-1)!({ ok: false, output: 'refused: no such op\n' });
    await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
    w.tick(POOL.startAgainMs);
  }
  assert.deepEqual(
    w.starts.map((s) => s.machine),
    [1, 1, 1],
  );
  w.pool.pass(w.sight([w.j(w.peek, 31)]));
  assert.equal(w.starts.at(-1)!.machine, 12, 'the VM takes it');
  assert.deepEqual(w.pool.able(PEEK), ['citadel-test-vm']);
  assert.deepEqual(w.pool.room(w.peek, 'peek-auras-ci'), { able: 1, free: 0 });
});

test("the ship scripts' room for a label: a pool scheme's machines that could take it, and those running no pool job; null when no scheme has the repo (#2305)", () => {
  const w = poolWorld();
  const linux = 'theory-of-crafting-ci-linux';
  assert.deepEqual(w.pool.room('CaraMinden/Theory-of-Crafting', linux), { able: 1, free: 1 }, 'any case, as GitHub has it');
  assert.deepEqual(w.pool.room(w.toc, `${linux}-check`), { able: 1, free: 1 }, 'the check and side labels are Linux jobs too');
  assert.equal(w.pool.room('someone/else', linux), null, 'no scheme has the repo');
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
  assert.deepEqual({ ...row(1)!, labels: JSON.parse(row(1)!.labels) }, { ...seen(1, PEEK), labels: ['self-hosted'], placed_machine: 4, placed_at: NOW, runner: 'DESK-1', ran_on: 4, started_at: NOW + 1, ended_at: null, cores: null, mem_gb: null, trace: null });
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

test("/api/ci/pool shows a person only the jobs of the schemes they can see, with the whole line's count; another scheme's running job by its size only", async () => {
  const lineJob = (id: number, scheme: number) => ({ repo: `r/${scheme}`, scheme, id, run: id, name: `job ${id}`, labels: [], ship: false, since: NOW, size: 4, place: id, step: 2, machine: null, why: 'room', pool: false, starting: false });
  const running = (scheme: number) => ({ repo: `r/${scheme}`, scheme, name: `tests ${scheme}`, size: 4, measured: { threads: 3.2, runs: 5 }, since: NOW, pool: true, starting: false });
  const view = { at: NOW, watching: false, line: [lineJob(1, PEEK), lineJob(2, MANDATE), lineJob(3, PEEK)], machines: [{ id: 1, name: 'cara-desktop', limit: 16, used: 8, free: 8, off: null, running: [running(PEEK), running(MANDATE)] }] };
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
    const app = { pool, store: { canSee: (_: unknown, scheme: number) => scheme === PEEK, getMachine: (id: number) => ({ id, owner_id: 1 }) } };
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
  assert.deepEqual((await read({ view: () => view }, 'josh')).machines, [], 'a machine shows only to whom its Machines page does: its owner, and admins');
  assert.equal(await read(undefined), null);
});

test("a pool scheme's desktop jobs start in the signed-in session, one at a time per machine, beside its plain jobs (P6)", () => {
  const w = poolWorld({ limit: 16 });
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
  assert.equal(v.line.find((x) => x.id === 22)?.why, "its scheme's desktop jobs ahead of it in line get the screen first on cara-desktop", 'the look that places the first: nothing runs yet (#2484)');
  w.tick(POOL.pollMs);
  const starting = w.pool.pass(w.sight([desk(21), desk(22), w.j(w.peek, 23)]));
  assert.match(String(starting.line.find((x) => x.id === 22)?.why), /^its scheme's desktop jobs ahead of it in line get the screen first/, 'its runner started but not on the job yet');
  w.tick(POOL.pollMs);
  const next = w.pool.pass(w.sight([{ ...desk(21), status: 'in_progress', runner: 'pool-m1-w1-j21' }, desk(22), w.j(w.peek, 23)]));
  assert.equal(next.line.find((x) => x.id === 22)?.why, 'its scheme already runs a desktop job on cara-desktop', 'once the first is on its runner');
  assert.equal(w.starts.length, 2);
  // The first desktop runner ends: the second starts.
  w.pool.onSlot({ runner: 'pool-m1-w1-j21', event: 'ended' });
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([desk(22), w.j(w.peek, 23, { status: 'in_progress', runner: 'pool-m1-w2-j23' })]));
  assert.deepEqual(w.starts.at(-1), { repo: w.peek, slot: 1, labels: ['self-hosted', 'peek-auras-desktop'], job: 22, machine: 1, os: 'windows' });
});

test("a job's second runner gets a name of its own: the first one's cleanup takes its name off GitHub, which would stop the second mid-job (#2305)", () => {
  // 2026-11-28 23:14 PST: pool-m12-w1-j141233986962, started for Peek's "windows", took "capture" (any job its labels fit).
  // The one started for "windows" next had the same name, and the first one's cleanup took it off GitHub as it took the job.
  const w = poolWorld({ limit: 16 });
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
  let w = poolWorld({ limit: 16, store });
  const desk = (id: number, o: Partial<SeenJob> = {}) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'], ...o });
  w.pool.pass(w.sight([desk(41), desk(42)]));
  w.answers[0]({ ok: true, output: '' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'took' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'ended' });
  const before = w.names[0];
  assert.equal(before, 'pool-m1-w1-j41');
  // Citadel restarts: a new pool on the same books. Job 41 still waits.
  w = poolWorld({ limit: 16, store, at: w.now() + POOL.pollMs });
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
  w = poolWorld({ limit: 16, store, at: w.now() + POOL.pollMs });
  w.pool.pass(w.sight([desk(41)]));
  assert.ok(![before, second].includes(w.names[0]), `a third name: ${w.names[0]}`);
});

test('a job started before its starts were kept gets a name past any count, on the first restart with #2364 (Codex review)', () => {
  const store = books();
  let w = poolWorld({ limit: 16, store });
  const desk = (id: number) => w.j(w.peek, id, { labels: ['self-hosted', 'peek-auras-desktop'] });
  w.pool.pass(w.sight([desk(41)]));
  w.answers[0]({ ok: true, output: '' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'took' });
  w.pool.onSlot({ runner: 'pool-m1-w1-j41', event: 'ended' });
  // The books from a server before #2364: the job's row says it was placed, but no count was kept.
  store.tries = {};
  w = poolWorld({ limit: 16, store, at: w.now() + POOL.pollMs });
  w.pool.pass(w.sight([desk(41)]));
  assert.deepEqual(w.names, [`pool-m1-w1-j41r${POOL.unkeptTries}`]);
  assert.match(w.names[0]!, POOL_NAME);
});

test("a job's kept names go once it has ended and its newest start is a day old, not before (#2364)", () => {
  const store = books();
  const w = poolWorld({ limit: 16, store });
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
  const w = poolWorld({ limit: 16 });
  w.pool.pass(w.sight([w.j(w.peek, 31, { labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] })]));
  assert.equal(w.pool.holds(w.peek.toUpperCase(), 31), true, 'booked but not yet on its runner: still the pool’s');
  assert.equal(w.pool.holds(w.peek, 32), false, 'another run');
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([w.j(w.peek, 31, { status: 'in_progress', runner: 'pool-m1-w1-j31' })]));
  assert.equal(w.pool.holds(w.peek, 31), false, 'on its runner: nothing waits');
});

// #2523: land.sh asks the same to keep a ship waiting rather than park, so it must turn no when no runner can ever take it.
test('a held run is no longer held once the machine that could take it is off, or a job of its scheme fits no machine', () => {
  const w = poolWorld({ limit: 16 });
  const job = w.j(w.peek, 31, { labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] });
  w.pool.pass(w.sight([job]));
  assert.equal(w.pool.holds(w.peek, 31), true);
  w.desk.off = 'is off';
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([job]));
  assert.equal(w.pool.holds(w.peek, 31), false, 'its one machine is off');
  w.desk.off = null;
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([job, w.j(w.peek, 32, { labels: ['self-hosted', 'peek-auras-heavy'] })]));
  assert.equal(w.pool.holds(w.peek, 31), false, 'a job of its scheme fits no machine');
});

// #2816: TWIReader's kit sync parked 15 s after a restart: the books weren't read back yet and no machine had reconnected.
test('a run held for room is still held right after a restart: before the first pass, and while its machine reconnects', () => {
  const store = books();
  const before = poolWorld({ limit: 16, store });
  const job = before.j(before.peek, 31, { labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] });
  // Its machine has run a Windows job before.
  before.pool.pass(before.sight([before.j(before.peek, 30, { status: 'in_progress', runner: 'pool-m1-w1-j30' })]));
  before.tick(POOL.pollMs);
  before.pool.pass(before.sight([job]));
  assert.equal(before.pool.holds(before.peek, 31), true);

  const w = poolWorld({ limit: 16, store, at: before.now() + 5000 });
  assert.equal(w.pool.holds(w.peek, 31), true, 'before the first pass, its machine back already');
  Object.assign(w.desk, { off: 'is offline', hosts: [] });
  assert.equal(w.pool.holds(w.peek, 31), true, 'before the first pass, its machine not back yet');
  assert.equal(w.pool.holds(w.peek, 32), false, 'a run the books never had');
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([job]));
  assert.equal(w.pool.holds(w.peek, 31), true, 'after a pass, its machine not back yet');
  Object.assign(w.desk, { off: null, hosts: ['DESK'], os: ['linux'] });
  assert.equal(w.pool.holds(w.peek, 31), true, 'only its Linux agent is back, and the job needs Windows');
  w.tick(RECONNECT_MS);
  assert.equal(w.pool.holds(w.peek, 31), false, 'still not back: it is off');
});

test('after a restart a run is not held for a machine that is back but paused, or one that lends its scheme nothing', () => {
  const store = books();
  const before = poolWorld({ limit: 16, store });
  before.pool.pass(before.sight([before.j(before.peek, 31, { labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] })]));
  const w = poolWorld({ limit: 16, store, at: before.now() + 5000 });
  w.desk.off = 'is paused';
  assert.equal(w.pool.holds(w.peek, 31), false, 'its agent is back, so its word counts');
  Object.assign(w.desk, { off: 'is offline', hosts: [], schemes: [TOC] });
  assert.equal(w.pool.holds(w.peek, 31), false, 'its one machine lends the scheme no CI');
});

test('#2385: a queued job whose labels name no runner is listed as stranded; one on the scheme label is not', () => {
  const w = poolWorld({ limit: 16 });
  w.pool.pass(w.sight([w.j(w.peek, 41, { name: 'heavy', labels: ['self-hosted', 'peek-auras-heavy'] }), w.j(w.peek, 42, { labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] })]));
  assert.deepEqual(w.pool.stranded(PEEK), [{ job: 'heavy', labels: ['self-hosted', 'peek-auras-heavy'] }]);
});

// #2554 (Cara, 2026-11-30: "make sure all schemes follow this pattern so we can more effectively balance the job load";
// "slicing the jobs up into smaller chunks so they can fit alongside each other and on smaller machines"): Peek's build
// measured 12.6 to 19.3 threads in its last 10 runs (the books, Nov 30): its profile's steady level, 15.7 since #2672
// (the old p90 rule said 20), is still over the line. Its line is half the CI room of
// caras-laptop (16 threads, room 12.8): 6. A Linux job's is cara-desktop's (32, room 25.6): 12.
test('#2554: a job kind over half the CI room of the smallest PC lending its kind of job is flagged, with its line', () => {
  const at = NOW + 3_600_000;
  const peekBuild = [19.2, 19.3, 15.3, 14.8, 14.5, 15.1, 12.6, 14.6, 14.2, 16.9];
  const row = (job_id: number, repo: string, project_id: number, name: string, labels: string[], cores: number, runner: string, ended_at: number): PoolRow => ({
    repo,
    job_id,
    run_id: job_id,
    project_id,
    name,
    labels: JSON.stringify(labels),
    size: 4,
    ship: 0,
    first_seen: ended_at - 600_000,
    placed_machine: null,
    placed_at: null,
    runner,
    ran_on: Number(/^pool-m(\d+)/.exec(runner)![1]),
    started_at: ended_at - 300_000,
    ended_at,
    cores,
    mem_gb: null,
    trace: flat(cores),
  });
  const peek = (id: number, name: string, cores: number, runner = 'pool-m7-w1-j1') => row(id, 'caraminden/peek-auras', PEEK, name, ['self-hosted', 'peek-auras-ci'], cores, runner, NOW - id * 60_000);
  const toc = (id: number, cores: number) => row(id, 'caraminden/theory-of-crafting', TOC, 'check', ['self-hosted', 'theory-of-crafting-ci-linux'], cores, 'pool-m7-l1-j1', NOW - id * 60_000);
  const store = books([
    ...peekBuild.map((c, i) => peek(i + 1, 'build', c)),
    ...[3, 2.5, 3.1].map((c, i) => peek(20 + i, 'lint', c, 'pool-m2-w1-j1')),
    // Linux: only the desktop has run Linux jobs, so ToC's 21-thread check is held to the desktop's line.
    ...[21, 20.3, 19].map((c, i) => toc(30 + i, c)),
    // 6 threads fit beside another on the laptop: not flagged.
    ...[6, 5.5, 4].map((c, i) => peek(50 + i, 'build-windows', c, 'pool-m2-w1-j1')),
    // A desktop job holds a VM's screen alone, whatever its size.
    ...[7, 7, 7].map((c, i) => ({ ...peek(60 + i, 'e2e', c, 'pool-m12-w1-j1'), labels: JSON.stringify(['self-hosted', 'peek-auras-desktop']) })),
    // Never measured (each run too short for enough samples): its spec, 8 for an apk build, is over the line too.
    ...[1, 2].map((i) => ({ ...peek(70 + i, 'apk', 0), cores: null, trace: null, labels: JSON.stringify(['self-hosted', 'peek-auras-ci', 'citadel-heavy-apk']) })),
    // A kind not seen in POOL.keepMs (Peek split it away) is not flagged any more.
    ...[18, 18, 18].map((c, i) => ({ ...peek(40 + i, 'old-build', c), ended_at: at - POOL.keepMs - 1 })),
  ]);
  const laptop = deskPc({ id: 2, name: 'caras-laptop', os: ['windows'], session: false, schemes: [TOC, PEEK], limit: 16, cap: 16, hosts: ['LAPTOP'] });
  const vm = deskPc({ id: 12, name: 'citadel-test-vm', os: ['windows'], session: true, vm: true, schemes: [TOC, PEEK], limit: 6, hosts: ['BOX'] });
  const w = poolWorld({ limit: 32, store, at, more: [laptop, vm] });
  w.desk.name = 'cara-desktop';
  w.desk.session = false;
  w.desk.cap = 32;
  w.pool.pass(w.sight([]));
  assert.deepEqual(
    w.pool.oversize(PEEK),
    [
      { job: 'apk', size: 8, line: 6, machine: 'caras-laptop', threads: 16 },
      { job: 'build', size: 15.7, line: 6, machine: 'caras-laptop', threads: 16 },
    ],
    'lint and build-windows are within 6; the VM (6 threads) lends plain jobs only when no PC does',
  );
  assert.deepEqual(w.pool.oversize(TOC), [{ job: 'check', size: 20.1, line: 12, machine: 'cara-desktop', threads: 32 }], 'only the desktop runs Linux jobs');
  // Its owner keeps 4 threads for themselves: room 12 - 4, so two jobs fit beside each other at 4.
  laptop.keep = 4;
  assert.deepEqual(
    w.pool.oversize(PEEK).map((x) => [x.job, x.line]),
    [
      ['apk', 4],
      ['build', 4],
      ['build-windows', 4],
    ],
  );
  laptop.keep = undefined;
  // Its owner busy (share 0.7 for now) is no new line: the problem would close and open, waking the Taskmaster each time.
  laptop.share = 0.7;
  assert.deepEqual(
    w.pool.oversize(PEEK).map((x) => [x.job, x.line]),
    [
      ['apk', 6],
      ['build', 6],
    ],
  );
  laptop.share = undefined;
  // Offline, its OS unread, the laptop still lends: the flag doesn't come and go with it (each return would wake the Taskmaster again).
  laptop.off = 'is offline';
  laptop.os = ['windows', 'linux'];
  laptop.hosts = [];
  assert.deepEqual(
    w.pool.oversize(PEEK).map((x) => [x.job, x.line, x.machine]),
    [
      ['apk', 6, 'caras-laptop'],
      ['build', 6, 'caras-laptop'],
    ],
    'its Windows runs in the books say it lends Windows jobs',
  );
  assert.deepEqual(
    w.pool.oversize(TOC).map((x) => x.line),
    [12],
    'an offline machine is no Linux lender on its unread OS',
  );
  // Connected, the OS its agents report wins over what it ran before: Linux runs from a WSL runner it no longer lends.
  const wsl = poolWorld({ limit: 32, store: books([toc(1, 21), { ...toc(2, 9), runner: 'pool-m2-l1-j2', ran_on: 2 }]), at, more: [deskPc({ id: 2, name: 'caras-laptop', os: ['windows'], session: false, schemes: [TOC], limit: 16, cap: 16, hosts: ['LAPTOP'] })] });
  wsl.desk.cap = 32;
  wsl.pool.pass(wsl.sight([]));
  assert.deepEqual(
    wsl.pool.oversize(TOC).map((x) => [x.line, x.machine]),
    [[12, 'cara-desktop']],
  );
  // Split to 6 or under (Peek Auras #1136): no longer flagged.
  const split = poolWorld({ limit: 32, store: books(peekBuild.map((_, i) => peek(i + 1, 'build', 5.5))), at, more: [laptop] });
  split.pool.pass(split.sight([]));
  assert.deepEqual(split.pool.oversize(PEEK), []);
});

test("osOfLabel: a scheme's labels say which runner OS it asks for; another scheme's or a session runner's don't count", () => {
  assert.equal(osOfLabel('Delve', 'delve-ci-linux'), 'linux');
  assert.equal(osOfLabel('Delve', 'Delve-CI'), 'windows');
  assert.equal(osOfLabel('Delve', 'delve-ci-side'), 'windows');
  assert.equal(osOfLabel('Delve', 'delve-ci-linux-long'), 'linux');
  assert.equal(osOfLabel('Delve', 'delve-desktop'), null);
  assert.equal(osOfLabel('Delve', 'delve-ci-other'), null);
});

// Peek Auras, 2026-11-30 12:35-12:40 PST (#2522): every Windows job asks for [self-hosted, peek-auras-ci], so GitHub handed
// the runner started for a ship's 4-thread `bench` the 12-thread `build` waiting with the same labels, on a PC with room for 4.
test('a runner GitHub may hand a bigger waiting job of the same labels is started only where that job fits; a job with a label of its own is bound and starts at once (#2522)', () => {
  const ranBuild = {
    repo: 'caraminden/peek-auras',
    job_id: 900,
    run_id: 900,
    project_id: PEEK,
    name: 'build',
    labels: '[]',
    size: 4,
    ship: 0,
    first_seen: NOW - 7_200_000,
    placed_machine: 1,
    placed_at: NOW - 7_200_000,
    runner: 'pool-m1-w1-j900',
    ran_on: 1,
    started_at: NOW - 7_200_000,
    ended_at: NOW - 3_600_000,
    cores: 7,
    mem_gb: null,
    trace: flat(7),
  };
  const w = poolWorld({ store: books([ranBuild]) });
  // ToC runs 4 threads on the desk; main's `build` (7 threads, learned) waits; the ship's `bench` (4) is queued after it.
  const toc = w.j(w.toc, 9, { status: 'in_progress', runner: 'DESK-l1' });
  const build = w.j(w.peek, 1, { run: 100, name: 'build' });
  const bench = (labels = ['self-hosted', 'peek-auras-ci']) => w.j(w.peek, 2, { run: 200, name: 'bench', ship: true, labels });
  let v = w.pool.pass(w.sight([toc, build, bench()]));
  assert.equal(w.starts.length, 0, "no runner for the ship's bench: GitHub could hand it the 7-thread build, and the desk has 4 free");
  const why = v.line.find((x) => x.id === 2)!.why!;
  assert.match(why, /needs 7 threads, 4 free/);
  assert.match(why, /"build"/, 'its wait names the job its runner could be handed');
  // Only the ship's job naming a label of its own binds nothing: its runner still covers the build's labels.
  w.tick(POOL.pollMs);
  const own = ['self-hosted', 'peek-auras-ci', 'job-200-bench'];
  w.pool.pass(w.sight([toc, build, bench(own)]));
  assert.equal(w.starts.length, 0);
  // Every job names one (the kit's per-job label): no other job fits the bench's runner, so it starts in its own 4.
  w.tick(POOL.pollMs);
  const built = w.j(w.peek, 1, { run: 100, name: 'build', labels: ['self-hosted', 'peek-auras-ci', 'job-100-build'] });
  w.pool.pass(w.sight([toc, built, bench(own)]));
  assert.deepEqual(
    w.starts.map((s) => [s.job, s.labels]),
    [[2, own]],
  );
  // A runner that took another job than its own says so once, and its own job goes back in line.
  w.tick(POOL.pollMs);
  const stolen = w.j(w.peek, 3, { run: 300, name: 'lane' });
  w.pool.pass(w.sight([toc, built, bench(own), stolen]));
  w.tick(POOL.pollMs);
  const name = w.names[0];
  w.pool.pass(w.sight([toc, built, bench(own), w.j(w.peek, 3, { run: 300, name: 'lane', status: 'in_progress', runner: name })]));
  w.tick(POOL.pollMs);
  v = w.pool.pass(w.sight([toc, built, bench(own), w.j(w.peek, 3, { run: 300, name: 'lane', status: 'in_progress', runner: name })]));
  assert.deepEqual(
    v.line.filter((x) => x.id === 2).map((x) => [x.starting, x.why]),
    [[false, 'room on cara-desktop: needs 4 threads, 0 free; nothing smaller starts there meanwhile']],
    'the ship waits in line again, for room the stolen job now holds',
  );
  assert.deepEqual(
    w.logs.filter((l) => l.includes(' took ')),
    [`Runner pool: ${name} (started for caraminden/peek-auras "bench", job 2, a ship) took "lane" (job 3) instead: GitHub hands a runner any waiting job its labels fit, so "bench" goes back in line`],
  );
});

test("on a machine the scheduler books, a runner that took another job than its own moves its booking at that job's own size, as the pool books it (#2536)", () => {
  const moved: [string, string, number | undefined][] = [];
  const gate = { on: () => true, ask: () => new Map<string, string | null>(), release: () => {}, moved: (_k: string, from: string, to: string, size?: number) => void moved.push([from, to, size]), held: () => {}, screensHeld: () => new Set<number>() };
  const w = poolWorld({ limit: 16, gate });
  // A 6-thread suite's runner started; GitHub hands it the 4-thread lane, whose labels its own cover.
  const suite = w.j(w.peek, 1, { run: 100, name: 'suite', labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-suite'] });
  const lane = (o = {}) => w.j(w.peek, 2, { run: 200, name: 'lane', ...o });
  w.pool.pass(w.sight([suite]));
  assert.deepEqual(
    w.starts.map((x) => x.job),
    [1],
  );
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([suite, lane()]));
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([suite, lane({ status: 'in_progress', runner: w.names[0] })]));
  assert.deepEqual(moved, [['caraminden/peek-auras#1', 'caraminden/peek-auras#2', 4]]);
});

test("a job waiting for a bigger same-label job's room is judged by its own size for the fallback: a machine that fits it is no reason to send it away (#2522)", () => {
  const ranBuild = {
    repo: 'caraminden/peek-auras',
    job_id: 900,
    run_id: 900,
    project_id: PEEK,
    name: 'build',
    labels: '[]',
    size: 4,
    ship: 0,
    first_seen: NOW - 7_200_000,
    placed_machine: 1,
    placed_at: NOW - 7_200_000,
    runner: 'DESK-9',
    ran_on: 1,
    started_at: NOW - 7_200_000,
    ended_at: NOW - 3_600_000,
    cores: 12,
    mem_gb: null,
    trace: null,
  };
  const looked: { job: number; none: boolean }[] = [];
  // The desk (16 threads) is paused; the laptop (8) is on: it can run the 4-thread bench, never the 12-thread build.
  const laptop = deskPc({ id: 2, name: 'caras-laptop', hosts: ['LAP'], os: ['windows'], session: false, schemes: [PEEK], limit: 8 });
  const w = poolWorld({ limit: 16, store: books([ranBuild]), more: [laptop], fallback: { look: (jobs) => looked.push(...jobs.map((f) => ({ job: f.job.id, none: f.none }))) } });
  w.desk.off = 'is paused';
  const toc = w.j(w.toc, 9, { status: 'in_progress', runner: 'LAP-1', labels: ['self-hosted', 'peek-auras-ci'] });
  w.pool.pass(w.sight([toc, w.j(w.peek, 1, { run: 100, name: 'build' }), w.j(w.peek, 2, { run: 200, name: 'bench', ship: true })]));
  assert.deepEqual(
    looked.filter((l) => l.job === 2),
    [{ job: 2, none: false }],
  );
});

// #2541: a swap set's runners on a machine start biggest first, the n-th sized as the n-th biggest job GitHub may hand it.
const ranAs = (id: number, name: string, cores: number) => ({
  repo: 'caraminden/peek-auras',
  job_id: id,
  run_id: id,
  project_id: PEEK,
  name,
  labels: '[]',
  size: 4,
  ship: 0,
  first_seen: NOW - 7_200_000,
  placed_machine: 1,
  placed_at: NOW - 7_200_000,
  runner: `pool-m1-w1-j${id}`,
  ran_on: 1,
  started_at: NOW - 7_200_000,
  ended_at: NOW - 3_600_000,
  cores,
  mem_gb: null,
  trace: flat(cores),
});

// #2907: main's daily suite went red when GitHub handed a runner opened for one of its halves to a flake proof the same labels
// cover: the smallest of the set by threads, its biggest by memory, and refused for memory for hours. Peaks in GB by job kind.
const memWorld = (used: number, gb: Record<string, number>, threads: Record<string, number>) => {
  const kind = (name: string): Profile => ({ runs: [Array(20).fill(threads[name])], steady: threads[name], peak: threads[name], burstSec: 0, burstAt: 0, memGb: gb[name] });
  const w = poolWorld({ limit: 32, model: () => ({ profile: (_repo, name) => kind(name), kwin: () => 1, risk: () => 0.05 }) });
  Object.assign(w.desk, { session: false, pc: { threads: 32, used: 0 }, mem: { total: 100 * 1024 ** 3, free: (100 - used) * 1024 ** 3 } });
  return w;
};
const HALVES = { 'half 1': 6, 'half 2': 5, proof: 4, lint: 1 };

test("same-label jobs: a runner starts only when the memory of any job GitHub may hand it fits, not just its own job's", () => {
  // 90 GB may be planned into and 50 are used: the halves' 8 each fit, the proof's 45 don't.
  const w = memWorld(50, { 'half 1': 8, 'half 2': 8, proof: 45, lint: 1 }, HALVES);
  const v = w.pool.pass(w.sight([w.j(w.peek, 1, { name: 'half 1' }), w.j(w.peek, 2, { name: 'half 2' }), w.j(w.peek, 3, { name: 'proof' })]));
  assert.equal(w.starts.length, 0, 'either runner could be handed the proof');
  assert.match(v.line[0].why!, /memory for this proof .*95 GB, over the 90 GB/, 'the words name the job that needs it');
  // With no proof waiting, both halves start.
  const alone = memWorld(50, { 'half 1': 8, 'half 2': 8, proof: 45, lint: 1 }, HALVES);
  alone.pool.pass(alone.sight([alone.j(alone.peek, 1, { name: 'half 1' }), alone.j(alone.peek, 2, { name: 'half 2' })]));
  assert.equal(alone.starts.length, 2);
});

test('same-label jobs: only one runner is held to the biggest memory, and it stays booked at it until its job is known', () => {
  // 55 GB free to plan into: the proof's 45 and one half's 8 fit, a second half's don't.
  const w = memWorld(35, { 'half 1': 8, 'half 2': 8, proof: 45, lint: 5 }, HALVES);
  const jobs = [w.j(w.peek, 1, { name: 'half 1' }), w.j(w.peek, 2, { name: 'half 2' }), w.j(w.peek, 3, { name: 'proof' })];
  w.pool.pass(w.sight(jobs));
  assert.equal(w.starts.length, 2);
  // Neither runner is on a job at the next look, so a job with a label of its own still finds 2 GB, not 39.
  w.tick(POOL.pollMs);
  const v = w.pool.pass(w.sight([...jobs, w.j(w.peek, 4, { name: 'lint', labels: ['self-hosted', 'peek-auras-ci', 'job-4-lint'] })]));
  assert.equal(w.starts.length, 2);
  assert.match(v.line.find((x) => x.id === 4)!.why!, /no memory for this \w+/);
});

test('same-label jobs: a runner still waiting for its job keeps its place next look, so the next one is sized as the next biggest (#2541)', () => {
  const w = poolWorld({ limit: 16, store: books([ranAs(900, 'build', 12), ranAs(901, 'check', 6)]) });
  const jobs = [w.j(w.peek, 1, { name: 'lane' }), w.j(w.peek, 2, { name: 'check' }), w.j(w.peek, 3, { name: 'build' })];
  let v = w.pool.pass(w.sight(jobs));
  assert.deepEqual(
    v.machines[0].running.map((r) => [r.name, r.size]),
    [['lane', 12]],
    "the first in line starts, booked for the build GitHub may hand it; the next needs the check's 6 and 4 are left",
  );
  w.tick(POOL.pollMs);
  v = w.pool.pass(w.sight(jobs));
  assert.equal(w.starts.length, 1);
  assert.equal(v.line.find((x) => x.id === 2)!.why, 'room on cara-desktop: needs 6 threads, 4 free', 'the check is the next biggest itself: no other job to name');
});

test("same-label jobs: a waiting runner is booked again each look as its set's next biggest, so one handed a smaller job leaves no room the bigger ones may need (#2541)", () => {
  const w = poolWorld({ limit: 22, store: books([ranAs(900, 'build', 16), ranAs(901, 'check', 6)]) });
  const lane = w.j(w.peek, 1, { name: 'lane' });
  const build = w.j(w.peek, 3, { name: 'build' });
  const lint = w.j(w.peek, 4, { name: 'lint' });
  w.pool.pass(w.sight([lane, w.j(w.peek, 2, { name: 'check' }), build, lint]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [1, 2],
    'booked 16 and 6',
  );
  // GitHub hands the 16's runner the check: booked at the check's 6 now. The other runner may still take the build.
  w.tick(POOL.pollMs);
  const v = w.pool.pass(w.sight([lane, w.j(w.peek, 2, { name: 'check', status: 'in_progress', runner: w.names[0] }), build, lint]));
  assert.deepEqual(
    v.machines[0].running.map((r) => [r.name, r.size]),
    [
      ['check', 6],
      ['check', 16],
    ],
  );
  assert.equal(w.starts.length, 2, 'no room for a runner the lint would start: 6 and 16 of 22 taken');
});

test("on a machine the scheduler books, the gate is asked each runner's place size, and a set's smaller runner doesn't start once its bigger one waits (#2541)", () => {
  const released: string[] = [];
  const asked: [string, number][] = [];
  const gate = {
    on: () => true,
    ask: (asks: readonly { key: string; size: number }[]) => {
      asked.push(...asks.map((a): [string, number] => [a.key, a.size]));
      return new Map(asks.map((a, k): [string, string | null] => [a.key, k === 0 ? 'waits for room' : null]));
    },
    release: (_k: string, key: string) => {
      released.push(key);
    },
    moved: () => {},
    held: () => {},
    screensHeld: () => new Set<number>(),
  };
  const w = poolWorld({ limit: 24, gate, store: books([ranAs(900, 'build', 12), ranAs(901, 'check', 6)]) });
  const v = w.pool.pass(w.sight([w.j(w.peek, 1, { name: 'check' }), w.j(w.peek, 2, { name: 'build' })]));
  assert.deepEqual(
    asked,
    [
      ['caraminden/peek-auras#1', 12],
      ['caraminden/peek-auras#2', 6],
    ],
    "the check's runner is asked at the build's 12: GitHub may hand it the build",
  );
  assert.equal(w.starts.length, 0, "the build's runner, booked for 6, could be handed the build");
  assert.deepEqual(released, ['caraminden/peek-auras#2']);
  assert.equal(v.line.find((x) => x.id === 2)!.why, 'starts after "build" (job 2) on cara-desktop, the next biggest of the jobs GitHub may hand its runner');
});

test("a desktop start refused for nobody signed in at the console frees its booking, keeps the PC's desktop jobs off it, not its others, and checks again every 2 min (#2594)", async () => {
  const freed: string[] = [];
  const gate = { on: () => true, ask: (asks: readonly GateAsk[]) => new Map(asks.map((a) => [a.key, null])), release: (_k: string, key: string) => void freed.push(key), moved: () => {}, held: () => {}, screensHeld: () => new Set<number>() };
  const w = poolWorld({ gate });
  const desk = (id: number) => w.j(w.peek, id, { name: 'e2e', labels: ['self-hosted', 'peek-auras-desktop'] });
  const settled = () => new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
  const refuse = async (words = 'runner-slot: [no-console] nobody is signed in at the console, so a desktop job has no session to run in.') => {
    w.answers.at(-1)!({ ok: false, output: `${words}\n` });
    await settled();
  };
  w.pool.pass(w.sight([desk(61)]));
  assert.equal(w.starts.length, 1);
  await refuse();
  assert.deepEqual(freed, ['caraminden/peek-auras#61'], 'its booking frees at once');
  assert.equal(w.pool.signedOut(1), true);
  // The next looks: the desktop job isn't started there, and says why; a plain job on the same PC still starts.
  w.tick(POOL.pollMs);
  let v = w.pool.pass(w.sight([desk(61), w.j(w.toc, 11)]));
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [61, 11],
    'the plain job starts; the desktop one waits',
  );
  const line = v.line.find((j) => j.id === 61)!;
  assert.equal(line.machine, null);
  assert.match(line.why!, /nobody is signed in at cara-desktop's console: checked again every 2 min/);
  assert.deepEqual(w.pool.refusals(PEEK), [], 'not a refusal: no 15 min wait, no CI health red for refusing');
  assert.deepEqual(w.pool.able(PEEK), [], 'CI health: nothing can take its desktop job now');
  assert.ok(w.logs.some((l) => /nobody is signed in at its console; its desktop jobs wait 2 min/.test(l)));
  // Refused three times in a row (the words of a runner-slot.ps1 from before the marker too): never the scheme's 15 min wait.
  for (let k = 0; k < 3; k++) {
    w.tick(POOL.consoleRecheckMs);
    w.pool.pass(w.sight([desk(61)]));
    assert.equal(w.starts.at(-1)!.job, 61, `checked again after ${POOL.consoleRecheckMs / 60_000} min`);
    await refuse('runner-slot: nobody is signed in at the console, so a desktop job has no session to run in.');
  }
  // Someone signs in: the next check starts, and the PC takes desktop jobs again.
  w.tick(POOL.consoleRecheckMs);
  w.pool.pass(w.sight([desk(61)]));
  assert.equal(w.starts.at(-1)!.job, 61);
  w.answers.at(-1)!({ ok: true, output: '' });
  await settled();
  assert.equal(w.pool.signedOut(1), false);
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([desk(61), desk(62)]));
  assert.equal(w.pool.able(PEEK).length, 1);
});

test("a PC refused for nobody signed in stops reading as signed out once no desktop job asked for it in 10 min; a plain job's start doesn't clear it (#2594)", async () => {
  const w = poolWorld();
  w.pool.pass(w.sight([w.j(w.peek, 71, { labels: ['self-hosted', 'peek-auras-desktop'] })]));
  w.answers.at(-1)!({ ok: false, output: 'runner-slot: [no-console] nobody is signed in at the console, so a desktop job has no session to run in.\n' });
  await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([w.j(w.toc, 12)]));
  w.answers.at(-1)!({ ok: true, output: '' });
  await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
  assert.equal(w.pool.signedOut(1), true, "a plain job's start says nothing of the console");
  w.tick(POOL.consoleForgetMs);
  assert.equal(w.pool.signedOut(1), false);
  assert.equal(noConsole('runner-slot: the runner copy v2.1 is incomplete: run Update.'), false);
});

test("traces are kept and read back on each PC: a busier PC's newer runs don't push out another PC's own (#2671)", () => {
  const store = new Store(':memory:');
  const job = (job_id: number) => ({ repo: 'o/peek', job_id, run_id: job_id, project_id: PEEK, name: 'build', labels: '[]', size: 4, ship: 0, first_seen: NOW });
  const ran = (job_id: number, on: number) => ({ repo: 'o/peek', job_id, runner: `pool-m${on}-l1-${job_id}-0`, ran_on: on, started_at: NOW });
  store.poolLook({ seen: [1, 2, 3].map(job), ran: [ran(1, 2), ran(2, 7), ran(3, 7)], placed: [], ended: [], at: NOW });
  for (const id of [1, 2, 3]) store.poolLook({ seen: [], ran: [], placed: [], ended: [{ repo: 'o/peek', job_id: id, cores: id, trace: `[[${id},null]]` }], at: NOW + id });
  assert.deepEqual(
    store.poolTraces(1).map((r) => [r.ran_on, r.ended_at]),
    [
      [7, NOW + 3],
      [2, NOW + 1],
    ],
    "each PC's newest, newest first",
  );
  store.poolPrune(NOW + POOL.keepMs + 10, 1);
  assert.deepEqual(
    (store.db.prepare('SELECT job_id FROM pool_jobs ORDER BY job_id').all() as { job_id: number }[]).map((r) => r.job_id),
    [1, 3],
    "the laptop's one run stays beside the desktop's newest",
  );
  store.db.close();
});

test("a scheme's one retry on a PC that kept refusing, itself refused for nobody signed in, lets later tries go there", async () => {
  const w = poolWorld();
  const desk = () => w.j(w.peek, 61, { name: 'e2e', labels: ['self-hosted', 'peek-auras-desktop'] });
  const refuse = async (output: string) => {
    w.answers.at(-1)!({ ok: false, output });
    await new Promise((r) => setImmediate(r)); // timing-ok: lets the start's answer settle
  };
  for (let k = 0; k < POOL.refusedAfter; k++) {
    w.pool.pass(w.sight([desk()]));
    await refuse('runner-slot: the runner copy is broken');
    w.tick(POOL.startAgainMs + 1);
  }
  w.tick(POOL.badSlotMs);
  w.pool.pass(w.sight([desk()]));
  const tried = w.starts.length;
  assert.equal(tried, POOL.refusedAfter + 1, 'its one retry');
  await refuse('runner-slot: [no-console] nobody is signed in at the console');
  w.tick(POOL.consoleRecheckMs);
  w.pool.pass(w.sight([desk()]));
  assert.equal(w.starts.length, tried + 1, 'checked again once the console may have someone');
});

test('#2956: a job with no machine for POOL.stuckMs is stuck, with the reason kept, until it leaves the queue', () => {
  const w = poolWorld({ limit: 4 });
  const queued = () => w.sight([w.j(w.toc, 11), w.j(w.toc, 12)]);
  const stuck = () => w.pool.stuck(TOC, w.toc);
  assert.equal(stuck(), null, 'not looked yet');
  w.pool.pass(queued());
  assert.deepEqual(stuck(), []);
  w.desk.off = 'is offline';
  w.tick(POOL.stuckMs);
  w.pool.pass(queued());
  const s = stuck()!.find((x) => x.job === 'job 12')!;
  assert.match(s.why, /cara-desktop is offline/);
  // A number that moves leaves the words for an hour, then they are taken again.
  w.desk.off = 'is offline since 2';
  w.tick(POOL.pollMs);
  w.pool.pass(queued());
  w.desk.off = 'is offline since 3';
  w.tick(POOL.pollMs);
  w.pool.pass(queued());
  const why = () => stuck()!.find((x) => x.job === 'job 12')!.why;
  assert.match(why(), /since 2/);
  w.tick(3600_000);
  w.pool.pass(queued());
  assert.match(why(), /since 3/);
  // A look that didn't read the repo keeps it.
  w.tick(POOL.pollMs);
  w.pool.pass({ jobs: [], runs: new Set(), known: new Set(), repos: new Set() });
  assert.ok(stuck()!.some((x) => x.job === 'job 12'));
  // It starts: gone.
  w.tick(POOL.pollMs);
  w.pool.pass(w.sight([w.j(w.toc, 12, { status: 'in_progress', runner: 'DESK-2' })]));
  assert.ok(!stuck()!.some((x) => x.job === 'job 12'));
  assert.deepEqual(w.pool.stuck(PEEK, w.toc), [], "another scheme's");
});

test('a run whose job GitHub gives to none of 3 runners started for it is named, until the job starts (#3117)', () => {
  const w = poolWorld({ limit: 8 });
  const look = (f = {}) => {
    w.pool.pass(w.sight([w.j(w.toc, 12, f)]));
    w.tick(POOL.pollMs);
  };
  for (let i = 0; i < POOL.untakenAfter; i++) {
    assert.deepEqual(w.pool.untaken(w.toc), [], `after ${i}`);
    look();
    assert.equal(w.starts.length, i + 1);
    w.pool.onSlot({ runner: w.names[i], event: 'stopped' });
  }
  const run = w.j(w.toc, 12).run;
  assert.deepEqual([w.pool.untaken(w.toc), w.pool.untaken(w.peek)], [[run], []]);
  look();
  assert.deepEqual(w.pool.untaken(w.toc), [run], 'still queued');
  w.pool.onSlot({ runner: w.names[3], event: 'took' });
  look({ status: 'in_progress', runner: w.names[3] });
  assert.deepEqual(w.pool.untaken(w.toc), []);
});
