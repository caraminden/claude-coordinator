// Citadel's disk on a lent PC (friends' PCs F3; Cara, 2026-11-29, picked "Good-guest limits": "Disk and cache caps and
// cleanup on lent PCs"): the runner agent deletes a slot folder unused 14 days and, over the cap, the coldest first, never
// one in use; the pool starts nothing on a PC with under 20 GB free and says why; the CI card's numbers.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PoolSight, SeenJob } from '../src/ci-ships.ts';
import { cleanSample } from '../src/ci-load.ts';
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
  assert.deepEqual(diskUse(said, undefined), { free: 300 * GB, used_gb: 41, cap_gb: 60, cap_own: false, cut: [] });
  // Each agent is told what the rest of Citadel's holds, so the two pools and the worker share one cap.
  assert.deepEqual(diskBudget(said, undefined, 'windows'), { cap_gb: 60, other_gb: 11, unused_days: DISK.unusedDays });
  assert.deepEqual(diskBudget(said, 40, 'linux'), { cap_gb: 40, other_gb: 33, unused_days: DISK.unusedDays });
  assert.deepEqual(diskUse({ windows: null, linux: null, worker_gb: null }, undefined), { free: null, used_gb: null, cap_gb: null, cap_own: false, cut: [] });
});

// caras-laptop on 2026-11-30 (#2528): a 992 GB drive with 491 GB free, the minion worker at 69 GB of its own 100 GB cap, and
// Peek's 3 slots at ~7.5 GB each plus a 0.3 GB runner copy. The old 60 GB default sat under the 84.1 GB in use, so every sweep
// deleted Peek's slots ("Deleted peek-auras/slot-N, 7.5 GB: the coldest while Citadel is over its disk cap").
const laptop = (poolGb: number, peakGb: number, workerGb = 69) => ({
  windows: { disk_free: 491 * GB, disk_total: 992e9, pool_bytes: poolGb * GB },
  linux: null,
  worker_gb: workerGb,
  worker_cap_gb: 100,
  peaks: { windows: peakGb * GB, linux: null },
});

test("the default cap counts what Citadel needs there: every pool at its fullest these 14 days, with headroom, and the worker's own cap", () => {
  const peek = 3 * 7.5 + 0.3;
  // Right after the slots were deleted: the peak still remembers them.
  const after = diskUse(laptop(0.3, peek), undefined);
  assert.equal(after.cap_gb, Math.ceil(peek * DISK.headroom + 100), "22.8 GB of pool × 1.25 + the worker's 100 GB: 129");
  // With all 3 slots warm and the worker grown to its own cap, it is still under: nothing of Peek's is deleted.
  const full = diskUse(laptop(peek, peek, 100), undefined);
  assert.ok(full.used_gb! <= full.cap_gb!, `${full.used_gb} GB in use fits under ${full.cap_gb}`);
  assert.equal(diskBudget(laptop(peek, peek, 100), undefined, 'windows').cap_gb! * GB - (100 + peek) * GB > 0, true, 'the agent sees itself under the cap');
  // A pool bigger now than its recorded peak (a slot just made) counts as it is.
  assert.equal(diskUse(laptop(40, peek), undefined).cap_gb, Math.ceil(40 * DISK.headroom + 100));
  // A 4th scheme's slots raise it the same way: the formula has no fixed size to outgrow.
  assert.equal(diskUse(laptop(peek, peek + 30), undefined).cap_gb, Math.ceil((peek + 30) * DISK.headroom + 100));
});

test('the default is at least the old floor, but never passes a share of the drive or eats into the free-space floor', () => {
  // Little in use: the old default, the lesser of 60 GB and 15% of the drive.
  assert.equal(diskUse({ ...laptop(2, 2, 3), worker_cap_gb: null }, undefined).cap_gb, DISK.capGb);
  // A huge need on the laptop: held to 30% of the 992 GB drive.
  assert.equal(diskUse({ ...laptop(2, 400), worker_cap_gb: null }, undefined).cap_gb, Math.floor(992 * DISK.maxShare), '297, not rounded up past it');
  // A nearly full drive: Citadel grows only as far as leaves DISK.minFreeGb free (90 used + 30 free - 20 = 100).
  const tight = { windows: { disk_free: 30 * GB, disk_total: 1e12, pool_bytes: 20 * GB }, linux: null, worker_gb: 70, worker_cap_gb: 100, peaks: { windows: 20 * GB, linux: null } };
  assert.equal(diskUse(tight, undefined).cap_gb, 100);
  // The free-space floor wins over the old floor too: 30 used + 25 free - 20 leaves 35, so Citadel gives back slot folders.
  assert.equal(diskUse({ ...tight, windows: { ...tight.windows, disk_free: 25 * GB, pool_bytes: 10 * GB }, worker_gb: 20 }, undefined).cap_gb, 35);
  assert.equal(diskUse({ ...tight, windows: { ...tight.windows, disk_free: 1 * GB, pool_bytes: 2 * GB }, worker_gb: 3 }, undefined).cap_gb, 0, 'never under 0');
});

test("until a restarted server has read the peaks, agents are told no default cap, so no warm slot is deleted for one that's too low (#2832)", () => {
  const unread = { ...laptop(0.3, 22.8), peaks: false as const };
  assert.equal(diskUse(unread, undefined).cap_gb, null);
  assert.equal(diskBudget(unread, undefined, 'windows').cap_gb, null);
  assert.equal(diskBudget(unread, 40, 'windows').cap_gb, 40, "the owner's own cap needs no peaks");
});

test("an owner's typed cap stays theirs, whatever the need", () => {
  const use = diskUse(laptop(0.3, 22.8), 40);
  assert.deepEqual([use.cap_gb, use.cap_own], [40, true]);
  assert.equal(diskBudget(laptop(0.3, 22.8), 40, 'windows').cap_gb, 40);
});

test("the slot folders an agent deleted for the cap reach the card, newest first, in GB, at the server's clock", () => {
  const s = cleanSample(
    {
      os: 'windows',
      host: 'LAPTOP',
      cores: 16,
      cpu: 5,
      mem_total: 32e9,
      mem_free: 16e9,
      disk_total: 992e9,
      disk_free: 491e9,
      runners: [],
      pool_bytes: 0.3e9,
      pool_cut: [
        { folder: 'peek-auras/slot-1', bytes: 7.5e9, ago_s: 600 },
        { folder: 'peek-auras/slot-2', bytes: 7.46e9, ago_s: 60 },
      ],
    },
    NOW,
  );
  assert.deepEqual(s.pool_cut, [
    { folder: 'peek-auras/slot-1', bytes: 7.5e9, at: NOW - 600_000 },
    { folder: 'peek-auras/slot-2', bytes: 7.46e9, at: NOW - 60_000 },
  ]);
  assert.throws(() => cleanSample({ ...s, pool_cut: [{ folder: 'x/slot-1', bytes: 1, ago_s: 2 * 86_400 }] }, NOW), /ago_s/, 'only the last day');
  assert.deepEqual(diskUse({ windows: s, linux: null, worker_gb: 69 }, undefined).cut, [
    { folder: 'peek-auras/slot-2', gb: 7.5, at: NOW - 60_000 },
    { folder: 'peek-auras/slot-1', gb: 7.5, at: NOW - 600_000 },
  ]);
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

test('over the cap, the coldest go only at the second measure in a row: the first gives Citadel time to raise its default; the card hears of each', async () => {
  const { w, jobs, slots, disk } = world({ 'peek/slot-1': 10 * GB, 'peek/slot-2': 10 * GB }, { 'peek/slot-1': 1, 'peek/slot-2': 2 });
  try {
    disk.set({ cap_gb: 15, other_gb: 0, unused_days: 14 });
    await disk.tick();
    assert.deepEqual(w.ran, [], 'over at its first measure: nothing deleted yet');
    assert.match(w.logs.at(-1)!, /^Citadel's files here are 21 GB, over the 15 GB cap: the next measure deletes the coldest slot folders if it still is\.$/);
    // Citadel raised the cap in between: under it at the next measure, nothing goes.
    disk.set({ cap_gb: 30, other_gb: 0, unused_days: 14 });
    w.now += DISK_EVERY_MS;
    await disk.tick();
    assert.deepEqual(w.ran, []);
    // Over again: a first measure over once more, then the second deletes the coldest.
    disk.set({ cap_gb: 15, other_gb: 0, unused_days: 14 });
    w.now += DISK_EVERY_MS;
    await disk.tick();
    assert.deepEqual(w.ran, []);
    w.now += DISK_EVERY_MS;
    await disk.tick();
    assert.deepEqual(w.ran, [['delete', 'peek', '2']]);
    w.now += 60_000;
    assert.deepEqual(disk.cuts(), [{ folder: 'peek/slot-2', bytes: 10 * GB, ago_s: 60 }]);
    // They are in the slot watch's file: an agent restarted within the day still reports them.
    slots.save();
    assert.deepEqual(new SlotWatch({ jobs, now: () => w.now, post: async () => true }).cut, [{ folder: 'peek/slot-2', bytes: 10 * GB, at: w.now - 60_000 }]);
    w.now += 86_400_000;
    assert.deepEqual(disk.cuts(), [], 'a day later the card no longer hears of it');
  } finally {
    rmSync(w.root, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('a new cap drops the picks made for the old one still waiting on the job lock', async () => {
  const { w, jobs, disk } = world({ 'peek/slot-1': 10 * GB, 'peek/slot-2': 10 * GB }, { 'peek/slot-1': 1, 'peek/slot-2': 2 });
  try {
    disk.set({ cap_gb: 5, other_gb: 0, unused_days: 14 });
    await disk.tick();
    w.now += DISK_EVERY_MS;
    jobs.busy = 'start for scheme 3';
    await disk.tick();
    assert.deepEqual(
      disk.waiting.map((f: Folder) => f.folder),
      ['slot-2', 'slot-1'],
      'over at two measures: both picked, held by the lock',
    );
    disk.set({ cap_gb: 100, other_gb: 0, unused_days: 14 });
    jobs.busy = null;
    await disk.tick();
    assert.deepEqual(w.ran, [], 'Citadel raised the cap before the lock let go: nothing deleted');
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
