import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ShipWatch, type PoolSight } from '../src/ci-ships.ts';
import { BACKUP, type KnownRef, PoolBackup } from '../src/pool-backup.ts';
import { github, MIN, NOW, PEEK, poolWorld, TOC } from './pool-fixtures.ts';

// The runner pool's backup for when GitHub's run lists lie (#2638): Peek's ship's run is left out of every list, and found
// through the Checks API; with the lists right, it asks nothing more.
const peek = 'caraminden/peek-auras';
const toc = 'caraminden/theory-of-crafting';
const REF = 'land/2700-peek-fix';
const checksOf = (repo: string, ref: string) => `repos/${repo}/commits/${encodeURIComponent(ref)}/check-runs?filter=latest&per_page=100`;
const jobsOf = (repo: string, id: number) => `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
const lists = (repo: string, runs: { queued?: unknown[]; in_progress?: unknown[] } = {}) => ({
  [`repos/${repo}/actions/runs?status=queued&per_page=20`]: { workflow_runs: runs.queued ?? [] },
  [`repos/${repo}/actions/runs?status=in_progress&per_page=50`]: { workflow_runs: runs.in_progress ?? [] },
});
const check = (run: number, status = 'queued') => ({ status, app: { slug: 'github-actions' }, details_url: `https://github.com/${peek}/actions/runs/${run}/job/${run * 10 + 1}` });
const peekJob = { id: 771, name: 'test', status: 'queued', labels: ['self-hosted', 'peek-auras-ci', 'job-77-test'], created_at: new Date(NOW).toISOString() };

/** A backup with a known ref list, a counted status page and its told lines. */
function backupOf(known: KnownRef[], says: string | null = 'operational') {
  const status: number[] = [];
  const told: { what: string; refs: KnownRef[]; line: string }[] = [];
  const logs: string[] = [];
  const b = new PoolBackup({
    known: () => known,
    status: async () => {
      status.push(1);
      return says;
    },
    told: (what, refs, line) => void told.push({ what, refs, line }),
    log: (l) => void logs.push(l),
  });
  return { b, status, told, logs, known };
}

function watchOf(gh: ReturnType<typeof github>, b: PoolBackup | undefined, repos: string[], on: (s: PoolSight) => void) {
  return new ShipWatch({ repos: () => repos, as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, queued: () => {}, pool: on, ...(b ? { backup: b } : {}) });
}

test("a ship's run every list leaves out is found through the Checks API after 60 s, and the pool starts its job with its own label", async () => {
  const gh = github({ ...lists(peek), [checksOf(peek, REF)]: { check_runs: [check(77)] }, [jobsOf(peek, 77)]: { jobs: [peekJob] } });
  const { b, status, logs } = backupOf([{ repo: peek, ref: REF, since: NOW, minion: 2700 }]);
  const w = poolWorld({ limit: 16 });
  const sw = watchOf(gh, b, [peek], (s) => void w.pool.pass(s));
  for (let t = 0; t < BACKUP.missingMs; t += 15_000) {
    await sw.tick(NOW + t);
    assert.equal(b.view().lists, null, `still off ${t / 1000} s in`);
  }
  assert.ok(!gh.asked.some((p) => p.includes('check-runs')), 'Checks is asked only once the run has been missing 60 s');
  assert.equal(status.length, 0);
  w.tick(BACKUP.missingMs);
  await sw.tick(NOW + BACKUP.missingMs);
  assert.equal(b.view().lists, NOW + BACKUP.missingMs, 'on at 60 s');
  assert.equal(status.length, 1, "GitHub's status page is read once the ref has gone missing");
  assert.ok(gh.asked.includes(jobsOf(peek, 77)), 'the run is read by id');
  assert.deepEqual(
    w.starts.map((s) => ({ repo: s.repo, job: s.job, labels: s.labels })),
    [{ repo: peek, job: 771, labels: ['self-hosted', 'peek-auras-ci', 'job-77-test'] }],
  );
  assert.ok(logs.some((l) => /Runner pool backup: on; .*run 77 of land\/2700-peek-fix/.test(l)));
});

test("a ship's run CiRuns found by its branch that the pool's lists leave out 60 s is followed by id, with no Checks read; an ended one is let be", async () => {
  const gh = github({ ...lists(peek), [jobsOf(peek, 77)]: { jobs: [peekJob] } });
  const known: KnownRef[] = [{ repo: peek, ref: REF, since: NOW, minion: 2700, runs: [77], open: [77] }];
  const { b, status } = backupOf(known);
  const w = poolWorld({ limit: 16 });
  const sw = watchOf(gh, b, [peek], (s) => void w.pool.pass(s));
  for (let t = 0; t < BACKUP.missingMs; t += 15_000) await sw.tick(NOW + t);
  assert.equal(b.view().lists, null, 'off while hidden under 60 s');
  w.tick(BACKUP.missingMs);
  await sw.tick(NOW + BACKUP.missingMs);
  assert.equal(b.view().lists, NOW + BACKUP.missingMs, 'on at 60 s');
  assert.ok(!gh.asked.some((p) => p.includes('check-runs')), 'CiRuns had the run: Checks is never asked');
  assert.equal(status.length, 0);
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [771],
  );
  // Its jobs ended (CiRuns read them): a later ship of the same ref with nothing open adds nothing.
  known[0] = { ...known[0]!, open: [] };
  const asked = gh.asked.length;
  await b.repo(
    peek,
    () => false,
    async () => assert.fail('nothing to read'),
    NOW + BACKUP.missingMs + 15_000,
  );
  assert.equal(gh.asked.length, asked);
});

test("while GitHub's status page says Actions isn't operational, a missing ref is asked of Checks after 15 s", async () => {
  const gh = github({ ...lists(peek), ...lists(toc), [checksOf(peek, REF)]: { check_runs: [] }, [checksOf(toc, 'land/2701')]: { check_runs: [check(88)] }, [jobsOf(toc, 88)]: { jobs: [] } });
  const known: KnownRef[] = [{ repo: peek, ref: REF, since: NOW }];
  const { b, status } = backupOf(known, 'major_outage');
  const sw = watchOf(gh, b, [peek, toc], () => {});
  // Peek's ship has waited 60 s with no run anywhere (GitHub is slow to make it): the status page is read, and says so.
  await sw.tick(NOW + BACKUP.missingMs);
  assert.equal(b.view().lists, null, 'no run in Checks either: nothing to say the lists lie');
  assert.equal(status.length, 1, 'the status page was read');
  assert.equal(b.view().says, null, 'nor shown while the backup is off');
  known.push({ repo: toc, ref: 'land/2701', since: NOW + BACKUP.missingMs });
  await sw.tick(NOW + BACKUP.missingMs + BACKUP.missingFastMs);
  assert.equal(b.view().lists, NOW + BACKUP.missingMs + BACKUP.missingFastMs, 'on at 15 s');
  assert.equal(b.view().says, 'major_outage', "on: GitHub's word is this incident's, shown");
});

test('the backup goes off after 10 min with the lists right, not before, and then reads Checks no more', async () => {
  const pages: Record<string, unknown> = { ...lists(peek), [checksOf(peek, REF)]: { check_runs: [check(77)] }, [jobsOf(peek, 77)]: { jobs: [peekJob] } };
  const gh = github(pages);
  const known: KnownRef[] = [{ repo: peek, ref: REF, since: NOW }];
  const { b, logs } = backupOf(known);
  const sw = watchOf(gh, b, [peek], () => {});
  await sw.tick(NOW + BACKUP.missingMs);
  const on = b.view().lists;
  assert.equal(on, NOW + BACKUP.missingMs);
  // The lists catch up: the run is listed, and 5 min on the next ship's run is listed on time.
  Object.assign(pages, lists(peek, { queued: [{ id: 77, head_branch: REF }] }));
  let t = on! + 15_000;
  for (; t < on! + BACKUP.offMs; t += 15_000) {
    if (t === on! + 5 * 60_000) {
      known.push({ repo: peek, ref: 'land/2702', since: t });
      Object.assign(
        pages,
        lists(peek, {
          queued: [
            { id: 77, head_branch: REF },
            { id: 78, head_branch: 'land/2702' },
          ],
        }),
      );
    }
    await sw.tick(t);
    assert.equal(b.view().lists, on, `still on ${(t - on!) / 60_000} min in`);
  }
  await sw.tick(t);
  assert.equal(b.view().lists, null, `off once 10 min have passed with the lists right: ${logs.join(' / ')}`);
  assert.ok(logs.some((l) => l.startsWith('Runner pool backup: off;')));
  const asked = gh.asked.length;
  await sw.tick(t + 15_000);
  assert.ok(!gh.asked.slice(asked).some((p) => p.includes('check-runs')));
});

test("S1: GitHub's status lists leaving out runs its plain list has, on two repos for two looks, turns the backup on", async () => {
  const { b } = backupOf([]);
  b.missed(peek);
  await b.endLook(NOW);
  b.missed(peek);
  b.missed(toc);
  await b.endLook(NOW + 15_000);
  assert.equal(b.view().lists, null, 'one repo two looks, the other one: not yet');
  b.missed(peek);
  b.missed(toc);
  await b.endLook(NOW + 30_000);
  assert.equal(b.view().lists, NOW + 30_000);
});

test("S1 through the ship watch: both repos' queued lists leave out a run their plain lists have, two looks running, and the backup turns on", async () => {
  const plain = (repo: string, id: number) => ({ [`repos/${repo}/actions/runs?per_page=50`]: { workflow_runs: [{ id, status: 'queued', head_branch: 'main' }] } });
  const gh = github({ ...lists(peek), ...lists(toc), ...plain(peek, 5), ...plain(toc, 6), [jobsOf(peek, 5)]: { jobs: [] }, [jobsOf(toc, 6)]: { jobs: [] } });
  const { b, status } = backupOf([]);
  const sw = watchOf(gh, b, [peek, toc], () => {});
  await sw.tick(NOW);
  assert.equal(b.view().lists, null, 'one look: not yet');
  await sw.tick(NOW + 15_000);
  assert.equal(b.view().lists, NOW + 15_000, 'on at the second look');
  assert.equal(status.length, 0, 'S1 needs no status page read');
});

test('a ship whose push started no workflow, with GitHub fine, costs a Checks call and a status read every 2 min, not every look, and holds nothing', async () => {
  const gh = github({ ...lists(peek), [checksOf(peek, REF)]: { check_runs: [] } });
  const { b, status, told } = backupOf([{ repo: peek, ref: REF, since: NOW, minion: 2700 }]);
  const sw = watchOf(gh, b, [peek], () => {});
  for (let t = 0; t < 30 * MIN; t += 15_000) await sw.tick(NOW + t);
  const checks = gh.asked.filter((p) => p.includes('check-runs')).length;
  assert.ok(checks <= 15, `${checks} Checks calls in 30 min`);
  assert.ok(status.length <= 15, `${status.length} status page reads in 30 min`);
  assert.deepEqual(b.view(), { lists: null, queue: null, says: null });
  assert.equal(told.length, 0);
  assert.equal(b.mayStart(PEEK, NOW + 30 * MIN), null);
});

test('with GitHub fine, the backup asks GitHub and its status page nothing more, over many looks, and sets no timer', async () => {
  const pages = (): Record<string, unknown> => ({
    ...lists(peek, { in_progress: [{ id: 77, head_branch: REF, updated_at: 'a' }] }),
    ...lists(toc, { queued: [{ id: 90, head_branch: 'main' }] }),
    [jobsOf(peek, 77)]: { jobs: [{ ...peekJob, status: 'in_progress', runner_name: 'pool-m1-l-1-771' }] },
    [jobsOf(toc, 90)]: { jobs: [{ id: 901, name: 'build', status: 'queued', labels: ['self-hosted', 'theory-of-crafting-ci-linux'] }] },
  });
  const plain = github(pages());
  const backed = github(pages());
  // A ship listed on time, one whose run CiRuns found (it ran between looks), and one pushed just now.
  const known: KnownRef[] = [
    { repo: peek, ref: REF, since: NOW },
    { repo: toc, ref: 'land/2703', since: NOW, runs: [91] },
  ];
  const { b, status } = backupOf(known);
  const a = watchOf(plain, undefined, [peek, toc], () => {});
  const c = watchOf(backed, b, [peek, toc], () => {});
  const timers: string[] = [];
  const { setTimeout: st, setInterval: si } = globalThis;
  for (let n = 0; n < 60; n++) {
    if (n === 30) known.push({ repo: toc, ref: 'land/2704', since: NOW + n * 15_000 });
    if (n === 31)
      Object.assign(
        backed.pages,
        lists(toc, {
          queued: [
            { id: 90, head_branch: 'main' },
            { id: 92, head_branch: 'land/2704' },
          ],
        }),
      );
    if (n === 31)
      Object.assign(
        plain.pages,
        lists(toc, {
          queued: [
            { id: 90, head_branch: 'main' },
            { id: 92, head_branch: 'land/2704' },
          ],
        }),
      );
    await a.tick(NOW + n * 15_000);
    // Only the backed watch's look is counted: any timer it sets is one the backup added.
    globalThis.setTimeout = ((...args: Parameters<typeof st>) => (timers.push('setTimeout'), st(...args))) as typeof st;
    globalThis.setInterval = ((...args: Parameters<typeof si>) => (timers.push('setInterval'), si(...args))) as typeof si;
    try {
      await c.tick(NOW + n * 15_000);
    } finally {
      Object.assign(globalThis, { setTimeout: st, setInterval: si });
    }
  }
  assert.deepEqual(timers, [], 'no timer is set');
  assert.deepEqual(backed.asked, plain.asked, 'every GitHub call is one the pool makes without the backup');
  assert.equal(status.length, 0, "GitHub's status page is never read");
  assert.equal(b.view().lists, null);
  assert.equal(b.view().queue, null);
  assert.equal(b.mayStart(PEEK, NOW), null);
});

test("one sign of ours alone, with GitHub's status page saying Actions is fine, is no queue down", async () => {
  const { b, told } = backupOf([], 'operational');
  for (const [repo, at] of [
    [peek, 0],
    [peek, 1000],
    [toc, 2000],
  ] as const)
    b.idle(repo, NOW + at);
  await b.endLook(NOW + 3000);
  assert.equal(b.view().queue, null);
  assert.equal(told.length, 0);
  assert.equal(b.mayStart(PEEK, NOW + 3000), null);
});

test("GitHub's queue down: runners taking nothing in two repos, with GitHub saying major outage, tell people once, starts drop to one canary per scheme every 5 min, and a take ends it", async () => {
  const known: KnownRef[] = [{ repo: peek, ref: REF, since: NOW, minion: 2700 }];
  const { b, told } = backupOf(known, 'major_outage');
  // Its ship's run was listed: it still waits on CI, so it is told.
  await b.repo(
    peek,
    () => true,
    async () => null,
    NOW,
  );
  b.idle(peek, NOW);
  b.idle(peek, NOW + 1000);
  await b.endLook(NOW + 2000);
  assert.equal(b.view().queue, null, 'two runners in one repo: not yet');
  b.idle(toc, NOW + 3000);
  await b.endLook(NOW + 4000);
  assert.equal(b.view().queue, NOW + 4000);
  await b.endLook(NOW + 19_000);
  assert.deepEqual(
    told.map((t) => t.what),
    ['down'],
    'told once',
  );
  assert.deepEqual(told[0].refs, known);
  assert.match(told[0].line, /^GitHub isn't handing out CI jobs .*GitHub says: Actions, major outage\. Jobs wait; nothing is lost\.$/);
  // The pool's starts: one per scheme, then held for 5 min.
  const w = poolWorld({ limit: 16, backup: b });
  w.pool.pass(w.sight([w.j(peek, 1), w.j(peek, 2), w.j(toc, 3)]));
  assert.deepEqual(w.starts.map((s) => s.job).sort(), [1, 3], "one canary each for Peek's and Theory of Crafting's");
  assert.ok(w.pool.view().line.some((j) => j.id === 2 && /one test runner per scheme every 5 min/.test(String(j.why))));
  assert.equal(b.mayStart(PEEK, NOW + BACKUP.canaryMs - 1), "GitHub isn't handing out CI jobs: one test runner per scheme every 5 min until it does");
  assert.equal(b.mayStart(PEEK, NOW + BACKUP.canaryMs + 1), null);
  b.took(NOW + 6 * 60_000);
  await b.endLook(NOW + 6 * 60_000);
  assert.deepEqual(
    told.map((t) => t.what),
    ['down', 'up'],
  );
  assert.equal(b.view().queue, null);
  assert.equal(b.mayStart(TOC, NOW + 6 * 60_000), null, 'starts are free again');
});

test("while GitHub's queue is down, its signs fading as the canaries mint fewer runners doesn't call it back up", async () => {
  const known: KnownRef[] = [{ repo: peek, ref: REF, since: NOW, minion: 2700 }];
  const { b, told } = backupOf(known, 'major_outage');
  for (const [repo, at] of [
    [peek, 0],
    [peek, 1000],
    [toc, 2000],
  ] as const)
    b.idle(repo, NOW + at);
  await b.endLook(NOW + 3000);
  assert.notEqual(b.view().queue, null);
  await b.endLook(NOW + 3000 + BACKUP.idleMs);
  assert.notEqual(b.view().queue, null, 'still down: no runner took a job');
  assert.deepEqual(
    told.map((t) => t.what),
    ['down'],
  );
  b.took(NOW + BACKUP.idleMs + 5000);
  await b.endLook(NOW + BACKUP.idleMs + 5000);
  assert.equal(b.view().queue, null, 'a take ends it');
  assert.deepEqual(
    told.map((t) => t.what),
    ['down', 'up'],
  );
});

test('a ship with no run in the lists or the Checks API 5 min after its push, with GitHub saying major outage, is the queue down', async () => {
  const gh = github({ ...lists(peek), [checksOf(peek, REF)]: { check_runs: [] } });
  const { b, told } = backupOf([{ repo: peek, ref: REF, since: NOW, minion: 2700 }], 'major_outage');
  const sw = watchOf(gh, b, [peek], () => {});
  for (let t = BACKUP.missingMs; t < BACKUP.noSuiteMs; t += 15_000) await sw.tick(NOW + t);
  assert.equal(told.length, 0);
  await sw.tick(NOW + BACKUP.noSuiteMs);
  assert.equal(b.view().queue, NOW + BACKUP.noSuiteMs);
  assert.match(told[0].line, /land\/2700-peek-fix has no CI run 5 min after its push/);
});

test("a Checks read GitHub rate-limits pauses the ship watch as its lists' would, never asked again each look", async () => {
  const gh = github({ ...lists(peek), [checksOf(peek, REF)]: 403 });
  const { b } = backupOf([{ repo: peek, ref: REF, since: NOW }]);
  const sw = watchOf(gh, b, [peek], () => {});
  assert.equal(await sw.tick(NOW + BACKUP.missingMs), null, 'paused');
  const asked = gh.asked.length;
  await sw.tick(NOW + BACKUP.missingMs + 15_000);
  assert.equal(gh.asked.length, asked, 'nothing is asked while paused');
});

test("while GitHub's queue is down, a start that found no free slot doesn't use up its scheme's canary", async () => {
  const { b } = backupOf([{ repo: peek, ref: REF, since: NOW }], 'major_outage');
  for (const [repo, at] of [
    [peek, 0],
    [peek, 1],
    [toc, 2],
  ] as const)
    b.idle(repo, NOW - 10 + at);
  await b.endLook(NOW);
  assert.notEqual(b.view().queue, null);
  assert.equal(b.mayStart(PEEK, NOW), null);
  assert.equal(b.mayStart(PEEK, NOW + 1000), null, 'asked again: nothing started, so still free');
  b.started(PEEK, NOW + 1000);
  assert.match(String(b.mayStart(PEEK, NOW + 2000)), /one test runner per scheme/);
});
