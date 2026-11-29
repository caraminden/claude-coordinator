// Citadel's disk on a lent PC (friends' PCs F3; Cara, 2026-11-29, picked "Good-guest limits": "Disk and cache caps and
// cleanup on lent PCs"): the runner agent deletes a slot folder unused 14 days and, over the cap, the coldest first, never
// one in use; the pool starts nothing on a PC with under 20 GB free and says why; the CI card's numbers.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PoolSight, SeenJob } from '../src/ci-ships.ts';
import { DISK, diskBudget, diskCap, diskUse, lowDisk, RunnerPool } from '../src/runner-pool.ts';
import { checkJob, DISK_EVERY_MS, DiskBudget, folderBytes, jobCommand, JobRunner, pickDeletes, SlotWatch } from '../public/runner-agent.mjs';
import { books, deskPc, NOW, PEEK } from './pool-fixtures.ts';

const DAY = 86_400_000;
const GB = 1e9;
type Folder = { repo: string; folder: string; slot: number; bytes: number; used: number };
const f = (repo: string, slot: number, daysAgo: number, gb: number): Folder => ({ repo, folder: `slot-${slot}`, slot, bytes: gb * GB, used: NOW - daysAgo * DAY });
const names = (xs: Folder[]) => xs.map((x) => `${x.repo}/${x.folder}`);

test('a slot unused 14 days is deleted, oldest first; one used since stays while Citadel is under its cap', () => {
  const folders = [f('peek', 1, 3, 5), f('peek', 2, 20, 5), f('toc', 1, 15, 5), f('toc', 2, 13.9, 5)];
  const picks = pickDeletes({ folders, inUse: () => false, now: NOW, unusedMs: 14 * DAY, overBytes: -100 * GB });
  assert.deepEqual(names(picks), ['peek/slot-2', 'toc/slot-1']);
  assert.match(picks[0].why, /^unused 20 days$/);
});

test('over the cap the coldest slots go first, only as many as bring it under, and never one in use', () => {
  const folders = [f('peek', 1, 1, 10), f('peek', 2, 5, 10), f('toc', 1, 2, 10), f('toc', 2, 9, 10)];
  // toc/slot-2 is the coldest but runs a job: skipped. 15 GB over: peek/slot-2 (10) then toc/slot-1 (10).
  const busy = (x: Folder) => x.repo === 'toc' && x.slot === 2;
  const picks = pickDeletes({ folders, inUse: busy, now: NOW, unusedMs: 14 * DAY, overBytes: 15 * GB });
  assert.deepEqual(names(picks), ['peek/slot-2', 'toc/slot-1']);
  assert.equal(picks[0].why, 'the coldest while Citadel is over its disk cap');
  // Every slot in use: nothing, even far over the cap.
  assert.deepEqual(pickDeletes({ folders, inUse: () => true, now: NOW, unusedMs: 14 * DAY, overBytes: 500 * GB }), []);
});

test("the cap: the owner's, else the lesser of 60 GB and 15% of the drive; the total counts every pool folder and the worker", () => {
  assert.equal(diskCap(25, 2e12), 25);
  assert.equal(diskCap(undefined, 2e12), DISK.capGb, 'a 2 TB drive: 60');
  assert.equal(diskCap(undefined, 256e9), 38, 'a 256 GB drive: 15%');
  assert.equal(diskCap(undefined, null), null);
  const said = { windows: { disk_free: 300 * GB, disk_total: 1e12, pool_bytes: 30 * GB }, linux: { disk_free: 900 * GB, disk_total: 1.1e12, pool_bytes: 8 * GB }, worker_gb: 3 };
  // Windows' drive is the one free space is read from: WSL's own disk reads as its virtual size.
  assert.deepEqual(diskUse(said, undefined), { free: 300 * GB, used_gb: 41, cap_gb: 60 });
  // Each agent is told what the rest of Citadel's holds, so the two pools and the worker share one cap.
  assert.deepEqual(diskBudget(said, undefined, 'windows'), { cap_gb: 60, other_gb: 11, unused_days: DISK.unusedDays });
  assert.deepEqual(diskBudget(said, 40, 'linux'), { cap_gb: 40, other_gb: 33, unused_days: DISK.unusedDays });
  assert.deepEqual(diskUse({ windows: null, linux: null, worker_gb: null }, undefined), { free: null, used_gb: null, cap_gb: null });
});

test('the gate: under 20 GB free, the pool places nothing on the PC and the line says why', () => {
  assert.equal(lowDisk(14.6 * GB), 'has only 14 GB free on disk (CI starts nothing under 20 GB)');
  assert.equal(lowDisk(20 * GB), null);
  assert.equal(lowDisk(null), null, 'not measured: no gate');
  const repo = 'caraminden/peek-auras';
  const sight = (jobs: SeenJob[]): PoolSight => ({ jobs, runs: new Set(jobs.map((x) => `${repo}#${x.run}`)), known: new Set(jobs.map((x) => `${repo}#${x.run}`)), repos: new Set([repo]) });
  const job: SeenJob = { repo, id: 1, run: 1, name: 'test', labels: ['self-hosted', 'peek-auras-ci'], ship: false, created: NOW - 60_000, status: 'queued', runner: null };
  let free = 14.6 * GB;
  const pool = new RunnerPool({
    scheme: (r) => (r === repo ? { id: PEEK, name: 'Peek Auras' } : null),
    first: () => 'caraminden/claude-coordinator',
    machines: () => [deskPc({ id: 1, name: 'sams-pc', disk: { free, used_gb: 41, cap_gb: 60 } })],
    store: books(),
    log: () => {},
    now: () => NOW,
  });
  let v = pool.pass(sight([job]));
  assert.deepEqual([v.line[0].machine, v.line[0].why], [null, 'sams-pc has only 14 GB free on disk (CI starts nothing under 20 GB)']);
  assert.deepEqual(v.machines[0].disk, { free, used_gb: 41, cap_gb: 60 }, 'the card reads its disk from the view');
  free = 25 * GB;
  v = pool.pass(sight([job]));
  assert.deepEqual([v.line[0].machine, v.line[0].why], ['sams-pc', null]);
});

test("delete is the agent's own op: its command names the slot folder, and Citadel can never send one", () => {
  const win = jobCommand({ op: 'delete', repo: 'peek', slot: 3, desktop: true }, 'C:\\agent', 'u', 'C:\\Windows', 'windows');
  assert.deepEqual(win.args.slice(win.args.indexOf('-Op')), ['-Op', 'Delete', '-Repo', 'peek', '-Slot', '3', '-Desktop']);
  assert.deepEqual(jobCommand({ op: 'delete', repo: 'peek', slot: 3 }, '/agent', 'u', undefined, 'linux').args.slice(1), ['delete', 'peek', '3']);
  assert.throws(() => jobCommand({ op: 'delete', repo: '../x', slot: 3 }, '/agent', 'u', undefined, 'linux'), /repo name/);
  assert.throws(() => checkJob({ id: 'a'.repeat(24), op: 'delete', repo: 'peek', slot: 1 }), /refused/);
});

test('folderBytes counts a hard-linked file once and never follows a link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'disk-bytes-'));
  try {
    const { writeFileSync, linkSync, symlinkSync } = await import('node:fs');
    mkdirSync(join(dir, 'a'));
    mkdirSync(join(dir, 'outside'));
    writeFileSync(join(dir, 'a', 'one'), 'x'.repeat(1000));
    linkSync(join(dir, 'a', 'one'), join(dir, 'a', 'two'));
    writeFileSync(join(dir, 'outside', 'big'), 'y'.repeat(5000));
    symlinkSync(join(dir, 'outside'), join(dir, 'a', 'link'));
    assert.equal(await folderBytes(join(dir, 'a')), 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

/** A pool folder with slot folders, a SlotWatch over a fake slot script, and a DiskBudget measuring by a table. */
function world(sizes: Record<string, number>, ages: Record<string, number>) {
  const root = mkdtempSync(join(tmpdir(), 'disk-budget-'));
  const pool = join(root, 'pool');
  for (const k of Object.keys(sizes)) mkdirSync(join(pool, k), { recursive: true });
  mkdirSync(join(pool, 'runner', '2.330.0'), { recursive: true });
  const w = { now: NOW, ran: [] as string[][], logs: [] as string[], fail: new Set<string>(), root };
  const run = async ({ args }: { args: string[] }) => {
    const op = args[1];
    w.ran.push(args.slice(1));
    if (op === 'state') return { code: 0, output: '' };
    if (op === 'start') return { code: 0, output: `started\nslot: ${pool}/peek/slot-${args[3]}` };
    if (op === 'delete' && w.fail.has(`${args[2]}/slot-${args[3]}`)) return { code: 1, output: 'runner-slot: it is running' };
    if (op === 'delete') rmSync(join(pool, args[2], `slot-${args[3]}`), { recursive: true }); // timing-ok: own temp dir
    return { code: 0, output: 'ok' };
  };
  const jobs = new JobRunner({ dir: root, appUrl: 'http://citadel', token: 'ccm_1_x', run, os: 'linux' });
  const slots = new SlotWatch({ jobs, now: () => w.now, post: async () => true });
  const rel = (p: string) => p.slice(pool.length + 1).replaceAll('\\', '/');
  const disk = new DiskBudget({
    jobs,
    slots,
    os: 'linux',
    pool,
    now: () => w.now,
    log: (l: string) => w.logs.push(l),
    measure: async (p: string) => (rel(p) === 'runner' ? GB : (sizes[rel(p)] ?? 0)),
    mtime: (p: string) => {
      const k = rel(p).replace(/\/slot\.log$/, '');
      if (!(k in ages)) throw new Error('none');
      return NOW - ages[k] * DAY;
    },
  });
  return { w, jobs, slots, disk };
}

test('the sweep: measured every 30 minutes, the old slot and then the coldest deleted under the job lock, a running one kept', async () => {
  const { w, jobs, slots, disk } = world({ 'peek/slot-1': 10 * GB, 'peek/slot-2': 10 * GB, 'toc/slot-1': 10 * GB, 'toc/slot-2': 10 * GB }, { 'peek/slot-1': 1, 'peek/slot-2': 20, 'toc/slot-1': 3, 'toc/slot-2': 9 });
  try {
    // No budget from Citadel yet: it measures and deletes nothing.
    await disk.tick();
    assert.equal(disk.bytes, 41 * GB);
    assert.deepEqual(w.ran, []);
    // A job is running in peek/slot-1 (the coldest after toc/slot-2 would be it, if it weren't in use).
    assert.equal((await jobs.handle({ id: 'b'.repeat(24), op: 'start', scheme: 3, slot: 1, once: 'c'.repeat(48), name: 'pool-m1-l1-abc' })).ok, true);
    w.ran.length = 0;
    // Cap 40 GB with 4 GB of the worker's: 45 GB, 5 over. peek/slot-2 (20 days) goes for its age, which is enough.
    disk.set({ cap_gb: 40, other_gb: 4, unused_days: 14 });
    w.now += DISK_EVERY_MS - 1;
    await disk.tick();
    assert.deepEqual(w.ran, [], 'not before 30 minutes');
    w.now += 1;
    await disk.tick();
    assert.deepEqual(w.ran, [['delete', 'peek', '2']]);
    assert.equal(disk.bytes, 31 * GB);
    assert.match(w.logs.at(-1)!, /^Deleted peek\/slot-2, 10 GB: unused 20 days\.$/);
    // The cap drops to 20: the coldest free slot (toc/slot-2) goes, then toc/slot-1; peek/slot-1 runs a job and stays.
    w.ran.length = 0;
    disk.set({ cap_gb: 20, other_gb: 4, unused_days: 14 });
    // The job lock is held (a start): the picks wait for it, with no new measure.
    jobs.busy = 'start for scheme 3';
    w.now += DISK_EVERY_MS;
    await disk.tick();
    assert.deepEqual(w.ran, []);
    jobs.busy = null;
    await disk.tick();
    assert.deepEqual(w.ran, [
      ['delete', 'toc', '2'],
      ['delete', 'toc', '1'],
    ]);
    assert.equal(jobs.busy, null, 'the lock is let go');
    assert.ok(slots.inUse('peek', 1));
  } finally {
    rmSync(w.root, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a delete the script refuses is logged and left for the next sweep; a slot's last use is the newest of its job, its log and its folder", async () => {
  const { w, slots, disk } = world({ 'peek/slot-1': 5 * GB, 'peek/slot-2': 5 * GB }, { 'peek/slot-1': 30, 'peek/slot-2': 30 });
  try {
    // SlotWatch saw a job end in peek/slot-2 two days ago: that outranks its old folder.
    slots.used['peek/slot-2'] = NOW - 2 * DAY;
    w.fail.add('peek/slot-1');
    disk.set({ cap_gb: null, other_gb: 0, unused_days: 14 });
    await disk.tick();
    assert.deepEqual(w.ran, [['delete', 'peek', '1']]);
    assert.match(w.logs.at(-1)!, /^Couldn't delete peek\/slot-1 \(unused 30 days\): runner-slot: it is running$/);
  } finally {
    rmSync(w.root, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("runner-slot.sh's delete: takes the slot's folder and its version mark, refuses one whose unit runs, a link and the runner copy", { skip: process.platform === 'win32' }, async () => {
  const { chmodSync, existsSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'slot-delete-'));
  try {
    // A stand-in id (root) and systemctl (the unit named in ACTIVE runs), so the root half runs as a person.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'id'), '#!/bin/sh\necho 0\n');
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\n[ "$1" = is-active ] && [ "$3" = "$ACTIVE" ] && exit 0\nexit 3\n');
    for (const f of ['id', 'systemctl']) chmodSync(join(bin, f), 0o755);
    const pool = join(root, 'pool');
    for (const s of ['slot-3', 'slot-4']) {
      mkdirSync(join(pool, 'peek', s, 'tools'), { recursive: true });
      writeFileSync(join(pool, 'peek', s, 'tools', 'cache'), 'x');
    }
    writeFileSync(join(pool, 'peek', '.slot-3.version'), '2.330.0');
    mkdirSync(join(root, 'owners'));
    symlinkSync(join(root, 'owners'), join(pool, 'peek', 'slot-5'));
    const run = (args: string[], active = '') => spawnSync('bash', ['tools/ci-runner/runner-slot.sh', ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CITADEL_POOL: pool, ACTIVE: active } });

    const busy = run(['delete', 'peek', '3'], 'citadel-slot-peek-3.service');
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /is running; a slot in use is never deleted/);
    assert.ok(existsSync(join(pool, 'peek', 'slot-3')), 'a running slot stays');

    const ok = run(['delete', 'peek', '3']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(!existsSync(join(pool, 'peek', 'slot-3')), 'its folder is gone');
    assert.ok(!existsSync(join(pool, 'peek', '.slot-3.version')), 'and its version mark');
    assert.ok(existsSync(join(pool, 'peek', 'slot-4', 'tools', 'cache')), 'the next slot is untouched');

    assert.match(run(['delete', 'peek', '5']).stderr, /is a link, not a slot folder/);
    assert.ok(existsSync(join(root, 'owners')), 'what a link names stays');
    assert.match(run(['delete', 'runner', '1']).stderr, /repo must be/);
    assert.match(run(['delete', '..', '1']).stderr, /repo must be/);
  } finally {
    rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
