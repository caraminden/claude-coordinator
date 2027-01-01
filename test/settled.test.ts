import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { writeOffThread, type Writer } from '../src/db-writer.ts';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import { busyNow, track } from '../src/settled.ts';
import { bootServer, procsUnder, settled, stopProcs, stopTurns, testPins, until } from './helpers.ts';
testPins();

// #1437: a test waits until the work it started is finished, not for its first sign. settled() only resolves once the
// DB write worker has applied every queued write.
const root = mkdtempSync(join(tmpdir(), 'settled-'));
const writers: Writer[] = [];
after(async () => {
  for (const w of writers) await w.stop();
  // timing-ok: in root are in-process Stores' databases, their writers stopped above, and a turn its own test stops; bootServer cleans its own
  rmSync(root, { recursive: true, force: true });
});

test('settled() waits for a write held on the worker, and only resolves once it is applied', async () => {
  const path = join(root, 'coordinator.db');
  const store = new Store(path);
  const w = writeOffThread(store, { delayMs: 400 })!;
  writers.push(w);
  // A second connection reads the file itself, as a test reading the database does: no wait for the queue.
  const onDisk = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return (db.prepare("SELECT value FROM settings WHERE key = 'settled-test'").get() as { value: string } | undefined)?.value;
    } finally {
      db.close();
    }
  };
  const t0 = Date.now();
  void store.setSetting('settled-test', 'written');
  assert.deepEqual(busyNow(), ['1 queued DB writes']);
  assert.equal(onDisk(), undefined, 'still held on the worker');
  await settled();
  assert.equal(onDisk(), '"written"', 'applied by the time settled() resolves');
  assert.ok(Date.now() - t0 >= 350, `it waited out the held write (${Date.now() - t0} ms)`);
  assert.deepEqual(busyNow(), []);
});

test('settled() names what is still busy when it runs out of time, and counts tracked jobs', async () => {
  let finish!: () => void;
  const job = track('session saves', new Promise<void>((r) => (finish = r)));
  await assert.rejects(settled(50), /Still busy after 50 ms: 1 session saves/);
  finish();
  await job;
  await settled(1000);
});

// #3248: 32 test files stop their server with stopProcs alone, which killed it with its compiler still running.
test('stopProcs asks a booted server what it is still doing before it stops it, and names it', async () => {
  const script = join(root, 'busy-server.mjs');
  writeFileSync(
    script,
    `import { createServer } from 'node:http';
const s = createServer((req, res) => {
  res.setHeader('set-cookie', 'session=x');
  res.end(JSON.stringify({ busy: req.url.startsWith('/api/test/settled') ? ['running cc'] : [] }));
}).listen(0, '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + s.address().port));
`,
  );
  const srv = await bootServer({ root: join(root, 'busy'), script });
  await assert.rejects(stopProcs([srv.proc]), /still busy when the test stopped it: running cc/);
  assert.equal(srv.proc.signalCode, 'SIGTERM', 'stopped all the same');
  await stopProcs([srv.proc]); // already gone: nothing to ask
});

// #1998: a launch awaits its file calls (#1808), so it has no process for stopTurns to find yet. Not counted as busy, it
// made its folders again after the teardown's delete (loop-guard, in CI), and its turn ran on in them.
test("stopTurns waits out a turn that is still launching, then stops it, so nothing is made after the teardown's delete", async () => {
  const dir = mkdtempSync(join(root, 'launching-'));
  const fake = join(dir, 'claude');
  writeFileSync(fake, '#!/bin/sh\nexec sleep 600\n');
  chmodSync(fake, 0o755);
  const store = new Store(join(dir, 'coordinator.db'));
  const project = store.createProject('P', null);
  const minion = store.createTicket({ project_id: project.id, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(minion.id, dir, null);
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  let started = 0;
  runner.onTurnStart = () => started++;
  try {
    runner.relay(minion.id, minion.id, 'Taskmaster', 'go');
    assert.equal(started, 0, 'still launching');
    await stopTurns(dir);
    assert.equal(started, 1, 'the launch is over, so it has nothing left to make');
    assert.deepEqual([...procsUnder([dir]).values()], [], 'and the turn it started is stopped');
  } finally {
    await until('its launch to be over', () => started > 0);
    runner.noTurns = true; // its killed turn isn't resumed in the folder the teardown deletes
    await stopTurns(dir);
  }
});
