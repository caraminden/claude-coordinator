import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { SERVING_DRAIN_MS, writeOffThread, type Writer } from '../src/db-writer.ts';
import { Store } from '../src/db.ts';
import { HttpError, json, nameTaken, ownWrites, untilSaved, writes } from '../src/http.ts';
import { until } from './wait.ts';

// #3080: once the server answers people, a write on its thread that can't be made gives up in about 2 s, says so, and
// loses nothing queued before it. A second connection holding the write lock stands in for the stuck disk.
const root = mkdtempSync(join(tmpdir(), 'db-writer-limit-'));
const writers: Writer[] = [];
after(async () => {
  for (const w of writers) await w.stop();
  rmSync(root, { recursive: true, force: true });
});
let n = 0;
const open = (drainMs?: number) => {
  const dir = join(root, String(++n));
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  const w = writeOffThread(store, { drainMs })!;
  writers.push(w);
  return { store, w };
};
const hold = (store: Store) => {
  const other = new DatabaseSync(store.path);
  other.exec('BEGIN IMMEDIATE');
  return () => {
    if (other.isOpen) other.close(); // rolls back
  };
};
const timed = (f: () => unknown) => {
  const t0 = performance.now();
  assert.throws(f, (e: Error) => e instanceof HttpError && e.status === 503 && /^Not saved: the disk is slow/.test(e.message));
  return performance.now() - t0;
};

test('a write behind a stuck queue gives up in about 2 s, the next ones at once, and the queue is all saved after', async () => {
  const { store, w } = open();
  w.serving();
  const release = hold(store);
  try {
    store.setSetting('k', 'queued');
    const first = timed(() => store.createProject('late', null));
    assert.ok(first >= SERVING_DRAIN_MS - 50 && first < SERVING_DRAIN_MS + 3000, `gave up after ${first} ms`);
    assert.ok(timed(() => store.createProject('later', null)) < 500, 'the next one waits for nothing');
    assert.ok(timed(() => store.db.exec("DELETE FROM settings WHERE key = 'k'")) < 500, 'nor does SQL of its own');
  } finally {
    release();
  }
  await until('the queue is written', () => !w.queued());
  assert.equal(store.getSetting('k'), 'queued');
  assert.equal(store.createProject('now', null).name, 'now');
  assert.deepEqual(
    store.listProjects().map((p) => p.name),
    ['now'],
    'a refused write left nothing',
  );
});

test("a write that meets another connection's lock itself gives up in about 2 s, the next ones at once until the worker gets through", async () => {
  const { store, w } = open();
  w.serving();
  const release = hold(store);
  try {
    const first = timed(() => store.createProject('late', null));
    assert.ok(first >= SERVING_DRAIN_MS - 50 && first < SERVING_DRAIN_MS + 2500, `gave up after ${first} ms`);
    assert.ok(timed(() => store.createProject('at once', null)) < 500);
    await new Promise((r) => setImmediate(r));
    assert.ok(timed(() => store.createProject('and later', null)) < 500);
  } finally {
    release();
  }
  await until('the worker wrote past the lock', () => !w.queued());
  assert.equal(store.createProject('now', null).name, 'now');
});

test('shutting down, a write waits the queue out again, even right after one was refused', async () => {
  const { store, w } = open();
  w.serving();
  const release = hold(store);
  store.setSetting('k', 'queued');
  timed(() => store.createProject('refused', null));
  w.serving(false);
  assert.equal((store.db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 30_000);
  release(); // the worker may not have written yet: this waits for it
  assert.equal(store.createProject('late', null).name, 'late');
  assert.equal(store.getSetting('k'), 'queued');
});

test('an answer whose saves are still queued when its wait ends says so, never OK, and they are saved after', async () => {
  const { store, w } = open(300);
  w.serving();
  const server = createServer((req, res) =>
    writes.request.run({ seq: 0 }, async () => {
      try {
        store.setSetting(req.url!, 'sent');
        if (req.url === '/reads-back') await ownWrites();
        if (req.url === '/create')
          try {
            store.createProject('new', null);
          } catch (e) {
            throw nameTaken(e, 'A scheme with that name already exists');
          }
        json(res, 200, { ok: true });
      } catch (e) {
        json(res, (e as HttpError).status, { error: (e as Error).message });
      }
    }),
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const release = hold(store);
  try {
    const res = await fetch(`${url}/plain`, { method: 'POST' });
    assert.equal(res.status, 500);
    assert.match(((await res.json()) as { error: string }).error, /^Not saved yet: .*It may still go through/);
    // A refusal goes out at once, with its own reason, though a save the request made first is still queued.
    const landed = writes.landed!;
    let waits = 0;
    writes.landed = (everyone) => (waits++, landed(everyone));
    const refused = await fetch(`${url}/create`, { method: 'POST' });
    assert.equal(refused.status, 503);
    assert.equal(waits, 0, 'its answer waited for the save before it');
    assert.match(((await refused.json()) as { error: string }).error, /^Not saved: the disk is slow/);
    // One with more to do once its rows are saved waits on, and does it.
    const reads = fetch(`${url}/reads-back`, { method: 'POST' });
    await until('it waits again after its first wait ended', () => waits >= 2);
    release();
    assert.equal((await reads).status, 200);
  } finally {
    release();
    server.close();
  }
  await until('both are saved', () => !w.queued());
  assert.equal(store.getSetting('/plain'), 'sent');
  assert.equal(store.getSetting('/reads-back'), 'sent');
  assert.equal(nameTaken(new Error('UNIQUE constraint failed'), 'taken').status, 409);
});

test("a write nobody would ask for again waits a stuck disk out off the server's thread, and is made once", async () => {
  const { store, w } = open();
  w.serving();
  const release = hold(store);
  store.setSetting('k', 'queued');
  const made = untilSaved(() => store.createProject('once', null));
  setTimeout(release, 1000);
  assert.equal((await made).name, 'once');
  assert.equal(store.listProjects().length, 1);
  await assert.rejects(
    untilSaved(() => {
      throw new Error('its own fault');
    }),
    /its own fault/,
  );
});
