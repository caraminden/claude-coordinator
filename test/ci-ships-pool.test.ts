import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ShipWatch, type PoolSight, type SeenJob } from '../src/ci-ships.ts';
import { RunnerPool, type PoolPc, POOL } from '../src/runner-pool.ts';
import { books, deskPc, github, job, MIN, NOW, PEEK, poolWorld } from './pool-fixtures.ts';

// ---------- the watcher (P1: watching only) and the poll that feeds it ----------

test("a run whose job on GitHub's own runners finished is in sight as begun, so its self-hosted jobs go first (#2579)", async () => {
  const repo = 'caraminden/peek-auras';
  const jobsOf = (id: number) => `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
  const gh = github({
    [`repos/${repo}/actions/runs?status=queued&per_page=20`]: { workflow_runs: [] },
    [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: {
      workflow_runs: [
        { id: 3, head_branch: 'main', updated_at: 'a' },
        { id: 4, head_branch: 'main', updated_at: 'a' },
      ],
    },
    [jobsOf(3)]: {
      jobs: [
        { id: 31, name: 'lint', status: 'completed', labels: ['ubuntu-latest'] },
        { id: 32, name: 'test', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] },
      ],
    },
    [jobsOf(4)]: { jobs: [{ id: 41, name: 'test', status: 'queued', labels: ['self-hosted', 'peek-auras-ci'] }] },
  });
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.deepEqual([...(sights[0].begun ?? [])], [`${repo}#3`]);
});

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
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.equal(gh.counted.length, 6, 'the first look reads each path once (the pending list and the plain list too, #2364, #2629): the in-progress list serves the ships and the pool');
  assert.deepEqual(
    sights[0].jobs.map((j: SeenJob) => [j.id, j.status, j.runner, j.ship]),
    [
      [11, 'queued', null, true],
      [21, 'in_progress', 'DESK-2', false],
      [22, 'queued', null, false],
    ],
  );
  assert.deepEqual([...sights[0].known].sort(), [`${repo}#1`, `${repo}#2`]);
  // GitHub's own runners' jobs are in sight apart, for S6's count of Citadel's jobs there (src/sched-outside.ts).
  assert.deepEqual(
    sights[0].hosted?.map((h) => [h.id, h.run, h.status, h.ship]),
    [[23, 2, 'queued', false]],
  );
  // Unchanged: every path answers 304, and the running run's jobs aren't asked at all.
  gh.counted.length = 0;
  gh.asked.length = 0;
  await w.tick(POOL.pollMs);
  assert.deepEqual(gh.counted, []);
  assert.ok(!gh.asked.includes(jobsOf(2)), "a running run GitHub says didn't change isn't read again");
  assert.equal(sights[1].jobs.length, 3, 'its jobs still come from the last read');
  assert.equal(sights[1].hosted?.length, 1, 'and its hosted job too');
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
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: (m) => assert.deepEqual([...m], [[repo, 1]], 'the queued count is still only the queued job'), pool: (s) => void sights.push(s) });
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
  const m7 = deskPc();
  const pool = new RunnerPool({ scheme: (r) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => null, machines: () => [m7], store, log: () => {}, now: () => now });
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void pool.pass(s) });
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
  const m7 = deskPc();
  const pool = new RunnerPool({ scheme: (r) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => null, machines: () => [m7], store, log: () => {}, now: () => now });
  const sights: PoolSight[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void (sights.push(s), pool.pass(s)) });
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
  const m7 = deskPc();
  const deps = () => ({ scheme: (r: string) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null), first: () => null, machines: () => [m7], store, log: () => {}, now: () => now });
  let pool = new RunnerPool(deps());
  const sights: PoolSight[] = [];
  const watch = () => new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, openRuns: (r) => pool.openRuns(r), pool: (s) => void (sights.push(s), pool.pass(s)) });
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
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: (q) => void (counts = q), pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.deepEqual(
    sights[0].jobs.map((j) => j.id),
    [10, 20, 30, 40, 50, 60, 70],
  );
  assert.equal(counts.get(repo), 5, 'the queued counts read as before');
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
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s) });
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
  const w = poolWorld({ limit: 16 });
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
  const w = poolWorld({ limit: 8 });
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
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.ok(sights[0].repos.has(repo));
  delete gh.pages[runningRuns];
  await w.tick(POOL.pollMs);
  assert.ok(!sights[1].repos.has(repo), 'the in-progress list failed: none of its jobs can be called ended');
});

test("runs GitHub's status lists leave out but its plain list has are read: their self-hosted jobs reach the pool, and the miss is said once (#2629)", async () => {
  const repo = 'caraminden/peek-auras';
  const jobsOf = (id: number) => `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
  const asks = ['self-hosted', 'peek-auras-ci'];
  // Dec 2, 2026: ?status=queued and ?status=pending listed nothing for hours while these sat queued and pending.
  const gh = github({
    [`repos/${repo}/actions/runs?status=queued&per_page=20`]: { workflow_runs: [] },
    [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: { workflow_runs: [] },
    [`repos/${repo}/actions/runs?per_page=50`]: {
      workflow_runs: [
        { id: 8, status: 'pending', head_branch: 'land/full/ticket/1172-x' },
        { id: 7, status: 'queued', head_branch: 'land/full/ticket/1172-x' },
        { id: 6, status: 'completed', head_branch: 'main' },
      ],
    },
    [jobsOf(7)]: { jobs: [{ id: 71, name: 'windows', status: 'queued', labels: asks }] },
    [jobsOf(8)]: { jobs: [{ id: 81, name: 'windows', status: 'queued', labels: asks }] },
  });
  const sights: PoolSight[] = [];
  const counts: Map<string, number>[] = [];
  const logs: string[] = [];
  const w = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: (l) => void logs.push(l), queued: (m) => void counts.push(m), pool: (s) => void sights.push(s) });
  await w.tick(0);
  assert.deepEqual(
    sights[0].jobs.map((j: SeenJob) => [j.id, j.status, j.ship, !!j.pending]),
    [
      [71, 'queued', true, false],
      [81, 'queued', true, true],
    ],
  );
  assert.deepEqual([...counts[0]], [[repo, 1]]);
  assert.ok(!gh.asked.includes(jobsOf(6)), 'a finished run on the plain list is not read');
  assert.equal(logs.length, 2, `one line for each list that left a run out: ${logs.join(' | ')}`);
  assert.match(logs[0], /queued list leaves out run 7/);
  await w.tick(POOL.pollMs);
  assert.equal(logs.length, 2, 'still left out a look later: not said again');
  assert.deepEqual(
    sights[1].jobs.map((j: SeenJob) => j.id),
    [71, 81],
  );
});
