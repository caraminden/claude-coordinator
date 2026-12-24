import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type PoolSight, ShipWatch } from '../src/ci-ships.ts';
import { Store } from '../src/db.ts';
import { levelAt } from '../src/job-profile.ts';
import { profileFor } from '../src/pool-fit.ts';
import { POOL } from '../src/runner-pool.ts';
import { books, github, PEEK, poolWorld } from './pool-fixtures.ts';

// #2961: every flake proof's job is named "proof", so on Dec 24, 2026 four proofs waited up to 19 h booked at the memory of the
// heaviest file ever proved. A dispatched run whose title names one test file is a job kind of its own.
const GIB = 1024 ** 3;
const repo = 'caraminden/peek-auras';
const runsOf = (status: string, per: number) => `repos/${repo}/actions/runs?status=${status}&per_page=${per}`;
const jobsOf = (id: number) => `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
type Run = { id: number; title: string; status: 'queued' | 'in_progress' | 'completed'; event?: string; unlisted?: true };

/** A pool fed by the real ShipWatch, from GitHub's own answers: a 100 GB PC with 40 in use, so CI may plan into 50 more. */
function proofWorld(store = books()) {
  const w = poolWorld({ limit: 32, store });
  Object.assign(w.desk, { session: false, pc: { threads: 32, used: 0 }, mem: { total: 100 * GIB, free: 60 * GIB } });
  const gh = github({});
  let last: PoolSight | null = null;
  const watch = new ShipWatch({ repos: () => [repo], as: () => ({}), onShips: () => {}, get: gh.get, log: () => {}, pool: (s) => void (last = s), openRuns: (r) => w.pool.openRuns(r) });
  const look = async (runs: Run[]) => {
    w.tick(POOL.pollMs);
    const list = (s: string) => ({ workflow_runs: runs.filter((r) => r.status === s && !r.unlisted).map((r) => ({ id: r.id, head_branch: 'ticket/1-x', event: r.event ?? 'workflow_dispatch', display_title: r.title, updated_at: String(w.now()) })) });
    Object.assign(gh.pages, { [runsOf('queued', 20)]: list('queued'), [runsOf('in_progress', 50)]: list('in_progress') });
    for (const r of runs) gh.pages[jobsOf(r.id)] = { jobs: [{ id: r.id, name: 'proof', status: r.status, labels: ['self-hosted', 'peek-auras-ci-linux', `job-${r.id}-proof`], ...(r.status === 'queued' ? {} : { runner_name: `pool-m1-l1-j${r.id}` }) }] };
    await watch.tick(w.now());
    return w.pool.pass(last!);
  };
  /** A proof of `file` run for `ms`, its runner holding `gib` at its peak. */
  const prove = async (id: number, title: string, gib: number, event?: string, ms = 120_000) => {
    await look([{ id, title, status: 'in_progress', event }]);
    for (let i = 0; i < ms / POOL.pollMs; i++) {
      w.desk.cpu = [{ os: 'linux', repo: '', name: '', dir: '/opt/citadel-pool/peek-auras/slot-1', threads: 2, at: w.now() + POOL.pollMs - 1, mem: gib * GIB, pss: true }];
      await look([{ id, title, status: 'in_progress', event }]);
    }
    w.desk.cpu = [];
    await look([{ id, title, status: 'completed', event }]);
  };
  return { ...w, look, prove };
}

test("a light file's proof is booked from that file's own runs, not a heavier file's", async () => {
  const w = proofWorld();
  await w.prove(1, 'flake-proof test/light.test.ts', 7);
  await w.prove(2, 'flake-proof test/heavy.test.ts', 60);
  const v = await w.look([
    { id: 3, title: 'flake-proof test/heavy.test.ts', status: 'queued' },
    { id: 4, title: 'flake-proof test/light.test.ts', status: 'queued' },
  ]);
  const at = (id: number) => v.line.find((x) => x.id === id)!;
  assert.equal(at(4).measured?.mem?.gb, 7);
  assert.equal(at(3).measured?.mem?.gb, 60);
  assert.deepEqual(
    w.starts.map((s) => s.job),
    [4],
    'the light one starts beside 40 GB in use; the heavy one waits',
  );
});

test('a file never proved starts at 26 GB, not the heaviest one, and is not shown as measured', async () => {
  const w = proofWorld();
  await w.prove(1, 'flake-proof test/heavy.test.ts', 60);
  const v = await w.look([{ id: 2, title: 'flake-proof test/new.test.ts', status: 'queued' }]);
  assert.equal(v.line[0].measured, null);
  assert.equal(v.line[0].size, 12);
  assert.equal(w.starts.length, 1, 'its 26 GB fit beside the 40 in use');
  // CI plans up to 90 of the 100 GB: 26 fit beside 63 in use, not beside 65.
  for (const [used, starts] of [
    [63, 1],
    [65, 0],
  ]) {
    const near = proofWorld();
    near.desk.mem!.free = (100 - used) * GIB;
    await near.look([{ id: 2, title: 'flake-proof test/new.test.ts', status: 'queued' }]);
    assert.equal(near.starts.length, starts, `${used} GB in use`);
  }
});

test("a proof cancelled while it set up doesn't size its file's next one", async () => {
  const w = proofWorld();
  await w.prove(1, 'flake-proof test/new.test.ts', 0.6, undefined, 60_000);
  assert.ok(w.store.rows[0].trace, 'long enough to be traced');
  // As a file never proved: 26 GB don't fit beside 65 in use, and it isn't shown as measured at 0.6.
  w.desk.mem!.free = 35 * GIB;
  const starts = w.starts.length;
  const v = await w.look([{ id: 2, title: 'flake-proof test/new.test.ts', status: 'queued' }]);
  assert.equal(w.starts.length, starts);
  assert.equal(v.line[0].size, 12);
  assert.equal(v.line[0].measured, null);
  // One cut short that already held more than the start keeps what it held.
  assert.equal(profileFor({ runs: [[10]], steady: 10, peak: 10, burstSec: 0, burstAt: 0, memGb: 40 }, 'proof test/new.test.ts')!.memGb, 40);
});

test('a file never proved holds its 12 threads for as long as a heavy proof takes', () => {
  const j = { profile: profileFor(undefined, 'proof test/new.test.ts'), spec: 4 };
  assert.deepEqual(
    [0, 12, 24].map((step) => levelAt(j, step)),
    [12, 12, 12],
  );
});

test("a push's title, or one naming two files, names no file: its jobs stay one kind", async () => {
  const w = proofWorld();
  await w.prove(1, 'Fix test/a.test.ts', 60, 'push');
  await w.prove(2, 'check test/a.test.ts test/b.test.ts', 7);
  assert.deepEqual(
    w.store.rows.map((r) => r.name),
    ['proof', 'proof'],
  );
});

test("a proof queued before names carried the file takes its file's name and size after the restart, and keeps it once no list names its run", async () => {
  const store = books();
  const before = proofWorld(store);
  await before.prove(1, 'flake-proof test/light.test.ts', 7);
  await before.look([{ id: 2, title: 'flake-proof test/light.test.ts', status: 'queued' }]);
  store.rows.find((r) => r.job_id === 2)!.name = 'proof';
  const w = proofWorld(store);
  const v = await w.look([{ id: 2, title: 'flake-proof test/light.test.ts', status: 'queued' }]);
  assert.equal(v.line[0].measured?.mem?.gb, 7);
  assert.equal(store.rows.find((r) => r.job_id === 2)!.name, 'proof test/light.test.ts');
  // Read by its id alone after another restart, without its title.
  const again = proofWorld(store);
  assert.equal((await again.look([{ id: 2, title: '', status: 'queued', unlisted: true }])).line[0].name, 'proof test/light.test.ts');
});

test("a file's proof over the line is no oversize problem: nobody can split it", async () => {
  const w = proofWorld();
  w.desk.limit = 16;
  await w.look([{ id: 2, title: 'flake-proof test/new.test.ts', status: 'queued' }]);
  assert.deepEqual(w.pool.oversize(PEEK), []);
  const job = w.j(w.peek, 3, { name: 'heavy build', labels: ['self-hosted', 'peek-auras-ci', 'citadel-heavy-apk'] });
  w.pool.pass(w.sight([job]));
  assert.equal(w.pool.oversize(PEEK)[0]?.job, 'heavy build', 'any other job as big still is');
});

test("the books' proofs from before #2961 get their file's name, once", () => {
  const dir = mkdtempSync(join(tmpdir(), 'pool-proofs-'));
  try {
    const path = join(dir, 'c.db');
    let store = new Store(path);
    const row = (job_id: number, run_id: number, name = 'proof') => ({ repo: 'caraminden/claude-coordinator', job_id, run_id, project_id: null, name, labels: '[]', size: 4, ship: 0, first_seen: 1 });
    store.poolLook({ seen: [row(1, 51318822581), row(2, 51163537436), row(3, 99), row(4, 51318822581, 'lint')], ran: [], placed: [], ended: [], at: 1 });
    store.setSetting('schema_version', 151);
    store.db.close();
    store = new Store(path);
    assert.deepEqual(
      store.poolOpen().map((r) => r.name),
      ['proof test/boot-check.test.ts', 'proof test/exit-with-parent.test.ts', 'proof', 'lint'],
    );
    // A row seen again under its fuller name takes it.
    store.poolLook({ seen: [row(3, 99, 'proof test/x.test.ts')], ran: [], placed: [], ended: [], at: 2 });
    assert.equal(store.poolOpen().find((r) => r.job_id === 3)!.name, 'proof test/x.test.ts');
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
