import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { lacks, NEEDS_MS, RepoNeedsCache, repoNeeds } from '../src/toolchain.ts';

// #2456: a repo that pins its tools with mise runs its turns only where the worker said it has mise.
const root = mkdtempSync(join(tmpdir(), 'toolchain-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir

test('a repo needs mise when mise.toml, .mise.toml or a config folder of mise is at its root', async () => {
  const repo = (name: string, file?: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    if (file) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), '[tools]\n');
    }
    return dir;
  };
  assert.deepEqual(await repoNeeds(repo('peek', 'mise.toml')), { mise: true }, "Peek Auras' own");
  assert.deepEqual(await repoNeeds(repo('dotted', '.mise.toml')), { mise: true });
  assert.deepEqual(await repoNeeds(repo('config', '.config/mise.toml')), { mise: true });
  assert.deepEqual(await repoNeeds(repo('plain', 'package.json')), { mise: false });
  assert.deepEqual(await repoNeeds(join(root, 'gone')), { mise: false }, 'no checkout: no file');
  const eio = Object.assign(new Error('EIO'), { code: 'EIO' });
  await assert.rejects(
    repoNeeds('/repo', () => Promise.reject(eio)),
    /EIO/,
    'a file that can\'t be looked at is no "not there": the cache holds to the stricter rule',
  );
});

test('only a yes from the worker lets a mise repo in; a no is never, not knowing waits', () => {
  const mise = { mise: true };
  assert.equal(lacks(mise, { mise: true }), null);
  assert.equal(lacks(mise, { mise: false })?.never, true);
  assert.equal(lacks(mise, { mise: null })?.never, undefined);
  assert.equal(lacks(mise, {})?.never, undefined, 'an agent from before');
  assert.equal(lacks(mise, null)?.never, undefined, 'no worker facts');
  assert.equal(lacks({ mise: false }, { mise: false }), null, 'a repo with none runs anywhere');
});

test('the cache reads a repo off the thread, says so once the first read is in, and reads it again as it ages', async () => {
  let now = 0;
  let changed = 0;
  let has = true;
  const reads: string[] = [];
  const pending: (() => void)[] = [];
  const cache = new RepoNeedsCache((id) => (id === 1 ? '/repo' : null), {
    changed: () => void changed++,
    now: () => now,
    read: (dir) => {
      reads.push(dir);
      return new Promise((r) => pending.push(() => r({ mise: has })));
    },
  });
  assert.equal(cache.get(1), null, 'not read yet');
  cache.get(1);
  assert.equal(reads.length, 1, 'one read at a time');
  pending.shift()!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([cache.get(1), changed], [{ mise: true }, 1]);
  has = false;
  now += NEEDS_MS;
  assert.deepEqual(cache.get(1), { mise: true }, 'the last read holds while the next one runs');
  pending.shift()!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([cache.get(1), changed], [{ mise: false }, 1], 'a later read is no first one');
  assert.deepEqual(cache.get(2), { mise: false }, 'a scheme with no checkout here');
  const failing = new RepoNeedsCache(() => '/x', { read: () => Promise.reject(new Error('EIO')) });
  failing.get(1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(failing.get(1), { mise: true }, 'unreadable: held to the stricter rule');
});
