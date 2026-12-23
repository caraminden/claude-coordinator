import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { findArtifacts } from '../src/artifact-scan.ts';
import { MAX_SHARED_FILES, sharedListable } from '../src/artifacts.ts';
import { readyFile } from '../src/front.ts';
import { iconVersion } from '../src/scheme-icon.ts';

const root = mkdtempSync(join(tmpdir(), 'file-thread-'));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, 'shared/game'), { recursive: true });
writeFileSync(join(root, 'shared/plan.md'), '# Plan');
writeFileSync(join(root, 'shared/game/shot.png'), 'png');
mkdirSync(join(root, 'repo/public'), { recursive: true });
writeFileSync(join(root, 'repo/public/icon.svg'), '<svg/>');

/** Every thread of Node's shared pool stuck, as on a swamped box: opening a pipe nobody writes to waits until one does. */
async function poolStuck<T>(f: () => Promise<T>): Promise<T> {
  const pipe = join(root, 'pipe');
  execFileSync('mkfifo', [pipe]);
  const stuck = Array.from({ length: Number(process.env.UV_THREADPOOL_SIZE) || 4 }, () => open(pipe, 'r'));
  const late = new Promise<never>((_, no) => setTimeout(() => no(new Error('waited for the shared thread pool')), 10_000).unref());
  try {
    return await Promise.race([f(), late]);
  } finally {
    const writer = openSync(pipe, 'r+'); // doesn't wait, and lets every reader go
    for (const h of await Promise.all(stuck)) await h.close();
    closeSync(writer);
    rmSync(pipe);
  }
}

const look = async () => ({
  shared: (await findArtifacts(join(root, 'shared'), false, sharedListable, MAX_SHARED_FILES)).map((f) => f.path).sort(),
  icon: typeof (await iconVersion(join(root, 'repo'))),
});

test("the shared folder's list and a scheme's icon never wait for Node's shared thread pool", async () => {
  const want = { shared: ['game/shot.png', 'plan.md'], icon: 'number' };
  assert.deepEqual(await look(), want); // the file thread is up, as on a running server
  assert.deepEqual(await poolStuck(look), want);
});

test('a front-end file whose bytes a light deploy left alone keeps its gzipped copy; a changed one gets its own', async () => {
  const [old, next] = [Buffer.from('a'.repeat(5000)), Buffer.from('b'.repeat(5000))];
  const was = await readyFile({ 'X-Front-Version': '1' }, old);
  const same = await poolStuck(() => readyFile({ 'X-Front-Version': '2' }, Buffer.from(old), was));
  assert.equal(same.gz, was.gz);
  assert.equal(same.headers['X-Front-Version'], '2');
  const changed = await readyFile({}, next, was);
  assert.notDeepEqual(changed.gz, was.gz);
  assert.notEqual(changed.headers.ETag, was.headers.ETag);
});
