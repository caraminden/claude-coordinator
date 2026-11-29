import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolSight, SeenJob } from '../src/ci-ships.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Store } from '../src/db.ts';
import { ciPoolRoutes } from '../src/routes/ci-pool.ts';
import { agentBusy, line, machineOfRunner, osOfLabel, place, POOL, type PoolPc, RunnerPool, settle } from '../src/runner-pool.ts';
import { POOL_NAME } from '../src/runner-slots.ts';
import { books, CITADEL, deskPc, job, MANDATE, NOW, PEEK, poolWorld, TOC } from './pool-fixtures.ts';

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

test("osOfLabel: a scheme's labels say which runner OS it asks for; another scheme's or a session runner's don't count", () => {
  assert.equal(osOfLabel('Delve', 'delve-ci-linux'), 'linux');
  assert.equal(osOfLabel('Delve', 'Delve-CI'), 'windows');
  assert.equal(osOfLabel('Delve', 'delve-ci-side'), 'windows');
  assert.equal(osOfLabel('Delve', 'delve-ci-linux-long'), 'linux');
  assert.equal(osOfLabel('Delve', 'delve-desktop'), null);
  assert.equal(osOfLabel('Delve', 'delve-ci-other'), null);
});
