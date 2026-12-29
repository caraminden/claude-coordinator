// A choices card's preview (#821): each version of a page is shot once, kept on disk, shot one at a
// time, and a page that fails isn't shot again on every card render.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DocPreviews } from '../src/doc-preview.ts';

const root = mkdtempSync(join(tmpdir(), 'doc-preview-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('a version is shot once and kept on disk; an edited page gets a new shot', async () => {
  const dir = join(root, 'kept');
  const shots: string[] = [];
  const previews = new DocPreviews(dir, async (url) => (shots.push(url), Buffer.from(`img of ${url}`)));
  const k1 = DocPreviews.key('/w/page.html', 10, 1000);
  assert.equal(String(await previews.get(k1, () => 'http://x/page')), 'img of http://x/page');
  assert.equal(String(await previews.get(k1, () => 'http://x/page')), 'img of http://x/page');
  assert.deepEqual(shots, ['http://x/page']);
  assert.ok(existsSync(join(dir, `${k1}.jpg`)));
  // A restart keeps it: a new instance reads the file instead of shooting.
  const again = new DocPreviews(dir, async () => assert.fail('shot again after a restart'));
  assert.equal(String(await again.get(k1, () => 'http://x/page')), 'img of http://x/page');
  const k2 = DocPreviews.key('/w/page.html', 10, 2000);
  assert.notEqual(k1, k2);
  await previews.get(k2, () => 'http://x/page2');
  assert.deepEqual(shots, ['http://x/page', 'http://x/page2']);
});

test('requests for the same version share one shot, and shots run one at a time', async () => {
  let running = 0;
  let most = 0;
  const shots: string[] = [];
  const previews = new DocPreviews(join(root, 'queue'), async (url) => {
    shots.push(url);
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return Buffer.from(url);
  });
  const [a, b] = ['/a.html', '/b.html'].map((p) => DocPreviews.key(p, 1, 1));
  const got = await Promise.all([previews.get(a, () => 'A'), previews.get(a, () => 'A'), previews.get(b, () => 'B')]);
  assert.deepEqual(got.map(String), ['A', 'A', 'B']);
  assert.deepEqual(shots, ['A', 'B']);
  assert.equal(most, 1);
});

test('pages are shot in the order they were asked for, whichever disk read ends first', async () => {
  // Each round races three disk reads: enough rounds that a line joined after the read comes out wrong in some.
  for (let round = 0; round < 500; round++) {
    const shots: string[] = [];
    const previews = new DocPreviews(join(root, `order${round}`), async (url) => (shots.push(url), Buffer.from(url)));
    const names = ['a', 'b', 'c'].map((n) => `${n}${round}`);
    await Promise.all(names.map((n) => previews.get(DocPreviews.key(n, 1, 1), () => n)));
    assert.deepEqual(shots, names);
  }
});

test('a kept picture and a page that failed answer at once, with a shot still running', async () => {
  const dir = join(root, 'at-once');
  let finish = () => {};
  let begun = () => {};
  const started = new Promise<void>((r) => (begun = r));
  const previews = new DocPreviews(dir, (url) => {
    if (url === 'bad') return Promise.reject(new Error('net::ERR_FAILED'));
    if (url !== 'slow') return Promise.resolve(Buffer.from(url));
    begun();
    return new Promise((r) => (finish = () => r(Buffer.from(url))));
  });
  const [kept, bad, slow] = ['/kept.html', '/bad.html', '/slow.html'].map((p) => DocPreviews.key(p, 1, 1));
  await previews.get(kept, () => 'kept');
  await previews.get(bad, () => 'bad');
  const shooting = previews.get(slow, () => 'slow');
  await started;
  assert.equal(String(await previews.get(kept, () => 'kept')), 'kept');
  assert.equal(await previews.get(bad, () => 'bad'), null);
  finish();
  assert.equal(String(await shooting), 'slow');
});

test('a page that fails gives null, is not shot again, and does not stop the next', async () => {
  let tries = 0;
  const dir = join(root, 'fail');
  const previews = new DocPreviews(dir, async (url) => {
    if (url === 'bad') {
      tries++;
      throw new Error('net::ERR_FAILED');
    }
    return Buffer.from('ok');
  });
  const bad = DocPreviews.key('/bad.html', 1, 1);
  assert.equal(await previews.get(bad, () => 'bad'), null);
  assert.equal(await previews.get(bad, () => 'bad'), null);
  assert.equal(tries, 1);
  assert.equal(String(await previews.get(DocPreviews.key('/good.html', 1, 1), () => 'good')), 'ok');
  assert.deepEqual(readdirSync(dir).length, 1);
});
