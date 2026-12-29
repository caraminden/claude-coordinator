// One stuck step fails by its limit and the next one runs (#3085): each chain that others queue behind.
import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { after, test, type TestContext } from 'node:test';
import { CiStore } from '../src/ci-store.ts';
import { jsonLines } from '../src/json-lines.ts';
import { KitSync, type KitSyncDeps } from '../src/kit-sync.ts';
import { forward } from '../src/proxy.ts';
import { type Reader, Releases } from '../src/releases.ts';
import type { Store } from '../src/db.ts';
import { within } from '../src/within.ts';
import { tempRoot } from './helpers.ts';

const tmp = tempRoot('time-limits-');
after(() => tmp.teardown());

const settle = () => new Promise((r) => setImmediate(r));
const never = () => new Promise<never>(() => {});
const quiet = (t: TestContext) => (t.mock.timers.enable({ apis: ['setTimeout'] }), t.mock.method(console, 'error', () => {}));

test('a release refresh whose reader never finishes goes on, and the next one asks it again', async (t) => {
  quiet(t);
  let asked = 0;
  const reader: Reader = { read: () => [], refresh: () => (asked++, never()) };
  const releases = new Releases({ store: {} as Store, readers: [reader], broadcast: () => {}, testCopies: () => new Map() });
  releases.pollA = async () => {};
  for (const n of [1, 2]) {
    const done = releases.refresh();
    await settle();
    t.mock.timers.tick(releases.stepMs);
    await done;
    assert.equal(asked, n);
  }
});

test('a kit sync step that never finishes fails by its limit, and the next one runs', async (t) => {
  quiet(t);
  const sync = new KitSync({} as KitSyncDeps);
  const stuck = assert.rejects(sync['serial'](never), /Kit sync step ran past/);
  const next = sync['serial'](async () => 'ran');
  await settle();
  t.mock.timers.tick(sync.stepMs);
  await stuck;
  assert.equal(await next, 'ran');
});

test('a CI store step that never finishes frees the lock by its limit', async (t) => {
  quiet(t);
  const store = new CiStore({} as Store, tmp.dir);
  const stuck = assert.rejects(store['locked'](never), /CI store step ran past/);
  const next = store['locked'](async () => 'ran');
  await settle();
  t.mock.timers.tick(store.lockMs);
  await stuck;
  assert.equal(await next, 'ran');
});

test('within names what ran out of time, and gives back what finished', async (t) => {
  quiet(t);
  assert.equal(await within(10, 'quick', Promise.resolve(1)), 1);
  const slow = assert.rejects(within(2000, 'The slow one', never()), /The slow one ran past 2 s/);
  t.mock.timers.tick(2000);
  await slow;
});

test('a service that never starts its answer is a 504 once the limit passes', async () => {
  const listen = async (s: Server) => (await tmp.serve(s), (s.address() as AddressInfo).port);
  const app = await listen(createServer(() => {}));
  const front = await listen(createServer((req, res) => forward(req, res, app, '/x', {}, { what: 'App', answerMs: 100 })));
  const status = await new Promise<number>((ok, fail) =>
    request({ host: '127.0.0.1', port: front, path: '/x' }, (res) => (res.resume(), ok(res.statusCode!)))
      .on('error', fail)
      .end(),
  );
  assert.equal(status, 504);
});

test('a line that never ends is dropped at its cap, and the next one still arrives', async () => {
  const stream = new PassThrough();
  const got: unknown[] = [];
  jsonLines(stream, (m) => got.push(m), 8);
  for (const c of ['"0123456', '789', 'more"\n', '[1]\n']) stream.write(c);
  stream.end();
  await new Promise((done) => stream.once('end', done));
  assert.deepEqual(got, [[1]]);
});
