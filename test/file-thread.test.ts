import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { ArtifactScanner, findArtifacts } from '../src/artifact-scan.ts';
import { sharedListable } from '../src/artifacts.ts';
import { onFileThread } from '../src/file-thread.ts';
import { readyFile } from '../src/front.ts';
import { acceptsGzip, json } from '../src/http.ts';
import { iconVersion } from '../src/scheme-icon.ts';
import { projectSharedDir } from '../src/workspace.ts';
import { until } from './wait.ts';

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
  shared: (await findArtifacts(join(root, 'shared'), false, sharedListable, Infinity)).map((f) => f.path).sort(),
  icon: typeof (await iconVersion(join(root, 'repo'))),
});

test("the shared folder's list and a scheme's icon never wait for Node's shared thread pool", async () => {
  const want = { shared: ['game/shot.png', 'plan.md'], icon: 'number' };
  assert.deepEqual(await look(), want); // the file thread is up, as on a running server
  assert.deepEqual(await poolStuck(look), want);
});

test("a page's answer is gzipped without waiting for Node's shared thread pool", async () => {
  const big = { rows: 'a scheme '.repeat(8000) }; // 72 KB, more than any scheme list yet
  const server = createServer((req, res) => {
    acceptsGzip.add(res);
    json(res, 200, big);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const ask = () =>
    new Promise<{ encoding?: string; body: Buffer }>((resolve, reject) => {
      get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port }, async (res) => {
        const parts: Buffer[] = [];
        for await (const part of res) parts.push(part);
        resolve({ encoding: res.headers['content-encoding'], body: Buffer.concat(parts) });
      }).on('error', reject);
    });
  try {
    const got = await poolStuck(ask);
    assert.equal(got.encoding, 'gzip');
    assert.deepEqual(JSON.parse(gunzipSync(got.body).toString()), big);
  } finally {
    server.close();
  }
});

test('while the file thread is behind, a page gets the last list and icon, then hears of what changed; an agent waits for the folder as it is', async () => {
  const dir = projectSharedDir(root, 1);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'old.md'), 'old');
  const told: object[] = [];
  const scanner = new ArtifactScanner({ sharedPins: () => [] } as never, root, (m) => told.push(m));
  const names = async (quick: boolean) => (quick ? (await scanner.sharedPage(1, new URLSearchParams('fresh'))).files : await scanner.sharedFiles(1)).map((f) => f.path).sort();
  const icon = await iconVersion(join(root, 'repo'));
  assert.deepEqual(await names(true), ['old.md'], 'the first ask has no last list, so it waits');
  // The thread stuck in a read: a pipe nobody writes to.
  mkdirSync(join(root, 'stuck'));
  const pipe = join(root, 'stuck/citadel-app.json');
  execFileSync('mkfifo', [pipe]);
  const stuck = onFileThread('icon', join(root, 'stuck'));
  writeFileSync(join(dir, 'new.md'), 'new');
  const agent = names(false);
  const wrote = Date.now();
  await until('the clock to move', () => Date.now() > wrote);
  try {
    const page = await scanner.sharedPage(1, new URLSearchParams('fresh'));
    assert.deepEqual(
      page.files.map((f) => f.path),
      ['old.md'],
    );
    assert.ok(page.walked <= wrote, 'the answer says its walk began before the new file');
    assert.equal(await iconVersion(join(root, 'repo')), icon);
    assert.deepEqual(told, []);
  } finally {
    closeSync(openSync(pipe, 'r+'));
  }
  await stuck;
  assert.deepEqual(await agent, ['new.md', 'old.md']);
  await until('open pages are told', () => told.length > 0);
  assert.deepEqual(told, [{ type: 'artifacts', projectId: 1 }]);
  assert.ok((await scanner.sharedPage(1, new URLSearchParams())).walked > wrote);
  // A rewritten file alone tells nobody: one written all the time would have every page asking again and again.
  rmSync(pipe);
  execFileSync('mkfifo', [pipe]);
  const stuckAgain = onFileThread('icon', join(root, 'stuck'));
  writeFileSync(join(dir, 'new.md'), 'rewritten, longer');
  const size = async (quick: boolean) => (quick ? (await scanner.sharedPage(1, new URLSearchParams('fresh'))).files : await scanner.sharedFiles(1)).find((f) => f.path === 'new.md')!.size;
  try {
    assert.equal(await size(true), 3, 'the last list');
  } finally {
    closeSync(openSync(pipe, 'r+'));
  }
  await stuckAgain;
  assert.equal(await size(false), 17); // queued after the walk behind, so that one has ended
  assert.equal(told.length, 1);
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
