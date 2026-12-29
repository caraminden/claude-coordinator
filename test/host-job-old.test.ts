import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { until } from './wait.ts';
import { HostJobs } from '../src/host-job.ts';

// #1734: a job's start wiped the last run's folder (thousands of files under load) on the server's thread, holding it 9.9 s.
const root = mkdtempSync(join(tmpdir(), 'host-job-old-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir

test("a job's start renames the last run's folder away and deletes it, and any a restart left, off the thread", async () => {
  const dir = join(root, '7');
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  for (let i = 0; i < 300; i++) writeFileSync(join(dir, 'tmp', `f${i}`), 'x');
  writeFileSync(join(dir, 'last-run'), '');
  mkdirSync(join(root, '7.old-1'));
  writeFileSync(join(root, '7.old-1', 'left'), 'by a restart mid-delete');
  mkdirSync(join(root, '70'));
  // Deleting is held open: the start resolves all the same, with the last run renamed away.
  const real = fs.promises.rm;
  const gate = Promise.withResolvers<void>();
  fs.promises.rm = async (...args) => (await gate.promise, real(...args));
  syncBuiltinESMExports();
  try {
    await new HostJobs(() => false).startLater({ dir, cwd: root, argv: ['true'], env: {}, unit: 'u', description: 'd', ticketId: 7 });
    assert.equal(readdirSync(root).filter((n) => n.startsWith('7.old-')).length, 2, 'the last run is renamed away, not yet deleted');
  } finally {
    gate.resolve();
    fs.promises.rm = real;
    syncBuiltinESMExports();
  }
  assert.ok(!readdirSync(dir).includes('last-run'), "the new folder starts empty of the last run's files");
  await until('the old folders are deleted in the background', () => readdirSync(root).sort().join() === '7,70');
  await until('the job ends', () => readdirSync(dir).includes('code'));
});

test('startLater() builds the folder off the thread: it reads as running meanwhile, and two starts of one job take turns', async () => {
  const dir = join(root, 'later');
  mkdirSync(dir);
  writeFileSync(join(dir, 'code'), '1'); // the last run's
  const jobs = new HostJobs(() => false);
  const job = (argv: string[]) => ({ dir, cwd: root, argv, env: { PATH: process.env.PATH! }, unit: 'u', description: 'd', ticketId: 7 });
  const first = jobs.startLater(job(['true']));
  const second = jobs.startLater(job(['echo', 'second']));
  assert.deepEqual(await jobs.look(dir, 100), { output: '', code: null });
  assert.ok(jobs.running() > 0, 'a job being set up would be cut off by a restart');
  await Promise.all([first, second]);
  await until('the second job ends', async () => (await jobs.look(dir, 100))?.code === 0 && jobs.running() === 0);
  assert.equal((await jobs.look(dir, 100))!.output, 'second\n');
});
