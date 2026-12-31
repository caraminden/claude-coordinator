import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { Store } from '../src/db.ts';
import { clearTmpDirLater, makeTmpDir, sweepTmpDirs, tmpDirFor } from '../src/turn-tmp.ts';
import { stopTurns, testPins } from './helpers.ts';
import { until } from './wait.ts';

const root = mkdtempSync(join(tmpdir(), 'turn-tmp-'));
after(async () => {
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const { Runner } = await import('../src/runner.ts');
testPins();

test('a temp folder is only ever a ticket id directly under an absolute root', async () => {
  assert.equal(tmpDirFor('/data/tmp', 7), '/data/tmp/7');
  for (const bad of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => tmpDirFor('/data/tmp', bad), /Not a ticket id/);
  assert.throws(() => tmpDirFor('tmp', 7), /absolute/);
  assert.throws(() => tmpDirFor('', 7), /absolute/);
  await assert.rejects(() => clearTmpDirLater('/data/tmp', '..' as any), /Not a ticket id/);
});

test('clearing a folder removes what is in it but never what its symlinks point at', async () => {
  const tmpRoot = join(root, 'links');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  const dir = await makeTmpDir(tmpRoot, 3);
  mkdirSync(join(dir, 'build'));
  writeFileSync(join(dir, 'build', 'out.dll'), 'x');
  symlinkSync(outside, join(dir, 'link'));
  await clearTmpDirLater(tmpRoot, 3);
  assert.ok(!existsSync(dir));
  assert.ok(existsSync(join(outside, 'keep.txt')));
  assert.ok(existsSync(tmpRoot), 'the root stays');
});

test('clearing a folder removes read-only folders in it, and changes nothing outside it (#3179)', async () => {
  const tmpRoot = join(root, 'read-only');
  const outside = join(root, 'outside-read-only');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  const dir = await makeTmpDir(tmpRoot, 5);
  const kit = join(dir, 'sl', 'kit');
  mkdirSync(join(kit, 'deep'), { recursive: true });
  writeFileSync(join(kit, 'deep', 'file'), 'x');
  symlinkSync(outside, join(kit, 'link'));
  // A hard link shares its mode with the file outside, so files must keep theirs.
  linkSync(join(outside, 'keep.txt'), join(kit, 'hard'));
  chmodSync(join(outside, 'keep.txt'), 0o444);
  chmodSync(outside, 0o555);
  chmodSync(join(kit, 'deep'), 0o000);
  chmodSync(kit, 0o555);
  try {
    await clearTmpDirLater(tmpRoot, 5);
    assert.ok(!existsSync(dir));
    assert.equal(statSync(outside).mode & 0o777, 0o555);
    assert.equal(statSync(join(outside, 'keep.txt')).mode & 0o777, 0o444);
  } finally {
    chmodSync(outside, 0o755);
    if (existsSync(kit)) for (const d of [kit, join(kit, 'deep')]) chmodSync(d, 0o755);
  }
});

test("clearing a minion's or a turn's folder of many files doesn't grow the server's memory (#2983)", async () => {
  // In a process of its own, so nothing else this file does moves the reading. Node's own fs.rm kept about 80 MB for these.
  const run = join(root, 'clear-many.mjs');
  writeFileSync(
    run,
    `import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { clearTmpDirLater, dropTurnDir } from ${JSON.stringify(new URL('../src/turn-tmp.ts', import.meta.url).href)};
const [root, which] = process.argv.slice(2);
for (let d = 0; d < 60; d++) {
  mkdirSync(root + '/7/d' + d, { recursive: true });
  for (let f = 0; f < 500; f++) writeFileSync(root + '/7/d' + d + '/some-file-name-' + f, '');
}
globalThis.gc();
const before = process.memoryUsage.rss();
await (which === 'turn' ? dropTurnDir(root + '/7') : clearTmpDirLater(root, 7));
console.log(JSON.stringify({ left: existsSync(root + '/7'), grew: (process.memoryUsage.rss() - before) / 2 ** 20 }));`,
  );
  for (const which of ['minion', 'turn']) {
    const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', run, join(root, `many-${which}`), which]);
    const { left, grew } = JSON.parse(stdout);
    assert.equal(left, false, which);
    assert.ok(grew < 30, `deleting a ${which}'s 30,000 files grew the process by ${grew.toFixed(0)} MB`);
  }
});

test('the sweep removes only ticket folders it is told to, and leaves anything else in the root alone', async () => {
  const tmpRoot = join(root, 'sweep');
  for (const id of [1, 2, 3]) await makeTmpDir(tmpRoot, id);
  for (const other of ['notes', '01', '2-old', '.hidden']) mkdirSync(join(tmpRoot, other));
  writeFileSync(join(tmpRoot, '4'), 'a file named like a ticket');
  const gone = await sweepTmpDirs(tmpRoot, (id) => id === 2);
  assert.deepEqual(gone.sort(), [1, 3, 4]);
  for (const kept of ['2', 'notes', '01', '2-old', '.hidden']) assert.ok(existsSync(join(tmpRoot, kept)), kept);
  assert.deepEqual(await sweepTmpDirs(join(root, 'missing'), () => false), []);
});

test('a folder the sweep cannot delete is logged and left, and the others still go (#2985)', async (t) => {
  const tmpRoot = join(root, 'stuck');
  // The bad one sits in the middle, so whichever way the folder lists, a good one comes after it.
  for (const id of [1, 2, 3]) await makeTmpDir(tmpRoot, id);
  const locked = join(tmpRoot, '2', 'locked');
  mkdirSync(locked);
  for (const f of ['file', 'file2', 'file3']) writeFileSync(join(locked, f), 'x');
  chmodSync(locked, 0o500);
  // Unlocking can't help with a folder another account owns; a test can't make one, so here `chmod` fails.
  const bin = join(root, 'no-unlock');
  mkdirSync(bin);
  symlinkSync('/bin/false', join(bin, 'chmod'));
  const logged = t.mock.method(console, 'error', () => {});
  // Root (the cloud sweep's VM) deletes through any mode, so there nothing is stuck and all three go.
  if (process.getuid?.() === 0) {
    assert.deepEqual((await sweepTmpDirs(tmpRoot, () => false)).sort(), [1, 2, 3]);
    assert.ok(!existsSync(join(tmpRoot, '2')));
    assert.equal(logged.mock.callCount(), 0);
    return;
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.deepEqual((await sweepTmpDirs(tmpRoot, () => false)).sort(), [1, 3]);
    assert.ok(existsSync(join(locked, 'file')));
    for (const id of ['1', '3']) assert.ok(!existsSync(join(tmpRoot, id)), id);
    assert.equal(logged.mock.callCount(), 1);
    assert.match(String(logged.mock.calls[0]!.arguments[0]), /stuck\/2: rm: [^\n]*Permission denied$/);
  } finally {
    process.env.PATH = path;
    chmodSync(locked, 0o700);
  }
});

test("a dismissal leaves the temp folder (#3167), and a restart sweeps those of minions dismissed over a day ago (#218), not of minions it can't find (#259)", async () => {
  const data = join(root, 'data');
  mkdirSync(data);
  const store = new Store(join(data, 'test.db'));
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    '/bin/false',
  );
  const project = store.createProject('Test', null);
  const tmpRoot = runner.tmpRoot(project.id);
  assert.equal(tmpRoot, join(data, 'projects', String(project.id), 'tmp'));
  const ticket = () => store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' }).id;

  const dismissed = ticket();
  writeFileSync(join(await makeTmpDir(tmpRoot, dismissed), 'leftover'), 'x');
  await runner.close(dismissed, 'Dismissed.');
  assert.equal(store.getTicket(dismissed)!.status, 'closed');

  // Dismissed two days ago; and one of a minion deleted since, which stays.
  const taskmaster = store.createTicket({ project_id: project.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara' }).id;
  const open = ticket();
  const closedEarlier = ticket();
  store.updateTicket(closedEarlier, { status: 'closed' });
  store.db.prepare('UPDATE tickets SET closed_at = ? WHERE id = ?').run(Date.now() - 48 * 3_600_000, closedEarlier);
  const deleted = ticket();
  for (const id of [taskmaster, open, closedEarlier, deleted]) await makeTmpDir(tmpRoot, id);
  store.deleteTicket(deleted);
  // A folder in the wrong scheme's root belongs to no open minion there.
  const other = store.createProject('Other', null);
  await makeTmpDir(runner.tmpRoot(other.id), open);
  const stray = join(tmpRoot, 'not-a-ticket');
  mkdirSync(stray);
  runner.recover(); // its sweep runs on after it
  await until('the sweep', () => !existsSync(join(tmpRoot, String(closedEarlier))) && !existsSync(join(runner.tmpRoot(other.id), String(open))));
  assert.ok(existsSync(join(tmpRoot, String(open))), 'an open minion keeps its folder');
  assert.ok(existsSync(join(tmpRoot, String(taskmaster))), 'so does the Taskmaster');
  assert.ok(existsSync(join(tmpRoot, String(dismissed), 'leftover')), 'dismissed just now: kept for a reopen');
  // A minion the database doesn't know is no proof its folder is stale (#259): a restored backup lacks the newest minions.
  assert.ok(existsSync(join(tmpRoot, String(deleted))));
  assert.ok(existsSync(stray));
});
