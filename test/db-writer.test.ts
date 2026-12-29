import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { ASYNC_WRITES, READ_WAIT_MS, SLOW_DRAIN_MS, VALUE_WRITES, WRITES, writeOffThread, type Writer } from '../src/db-writer.ts';
import { Store } from '../src/db.ts';
import { json, ownWrites, writes } from '../src/http.ts';
import { MinionIndexer } from '../src/minion-index.ts';
import { ideasView } from '../src/routes/projects.ts';
import { dropStored, storedDrops } from '../src/sessions.ts';
import { attachEventsIfThere } from '../src/events-db.ts';
import { Closing } from '../src/closing.ts';
import { makeMinion } from '../src/new-minion.ts';
import { atWholeStep, wholeSteps } from '../src/reader.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { until } from './wait.ts';

// #795: with WAL and synchronous=NORMAL, the first write after a checkpoint fsyncs the WAL's new header on the
// writer's thread, and on the event loop a stalled disk held the whole server (14.3 s, #791). The server's void
// writes run on a worker of their own; `delayMs` stands in for the stalled fsync.
const root = mkdtempSync(join(tmpdir(), 'db-writer-'));
const writers: Writer[] = [];
after(async () => {
  for (const w of writers) await w.stop();
  rmSync(root, { recursive: true, force: true });
});
let n = 0;
const open = (delayMs = 0, drainMs?: number, readWaitMs?: number, staleNoteMs?: number) => {
  const dir = join(root, String(++n));
  execFileSync('mkdir', ['-p', dir]);
  const store = new Store(join(dir, 'coordinator.db'));
  const w = writeOffThread(store, { delayMs, drainMs, readWaitMs, staleNoteMs })!;
  writers.push(w);
  return { store, w };
};
const ticket = (store: Store) => {
  const p = store.createProject(`p${n}`, null);
  return store.createTicket({ project_id: p.id, title: 'a minion', permission_mode: 'default', created_by: 'cara' });
};

test('a write on a stalled disk never holds the event loop; reads go on, stale, until it lands', async () => {
  const { store, w } = open(400);
  const t = ticket(store);
  // Not getTicket, which lays queued writes over the file (#2404): any other read, as this one.
  const title = () => (store.db.prepare('SELECT title FROM tickets WHERE id = ?').get(t.id) as { title: string }).title;
  w.drain();
  // The server's thread is held only while it waits on the worker; a timer's gaps would count a loaded box too (#2634).
  const waited0 = w.waited();
  const t0 = performance.now();
  for (let i = 0; i < 4; i++) store.updateTicket(t.id, { title: `new ${i}` }); // 1.6 s of writes on the worker
  // Sending didn't wait for the worker: the writes are still queued, and no time went to waiting.
  assert.ok(w.waited() - waited0 < 1, `sending them waited ${Math.round(w.waited() - waited0)} ms for the worker`);
  assert.ok(w.queued(), 'sending writes is instant: they are still queued');
  // The first read waits READ_WAIT_MS for them, then reads without (stale, the queue still there); the next don't wait again.
  assert.equal(title(), 'a minion');
  assert.ok(w.queued(), 'the read gave up waiting instead of waiting out the queue');
  const first = w.waited() - waited0;
  assert.ok(first >= READ_WAIT_MS - 2, `the first read waited ${Math.round(first)} ms, not its READ_WAIT_MS`);
  // Waiting READ_WAIT_MS on every read would let the 1.6 s of writes land within ~32 reads and the title flip to 'new 3'.
  for (let i = 0; i < 60; i++) assert.equal(title(), 'a minion', 'later reads skip the wait while the disk is stalled');
  // Held only by that first wait: the reads after it didn't wait at all (counted, so a descheduled runner can't trip it).
  const later = w.waited() - waited0 - first;
  assert.ok(later < 1, `the event loop was held ${Math.round(later)} ms more by later reads waiting for the worker`);
  await until('the queued writes to land', () => !w.queued(), 15_000);
  assert.ok(performance.now() - t0 >= 1500, 'the writes really were slow');
  assert.equal(title(), 'new 3', 'they landed in order');
});

test('a read right after a write sees it, and writes land in the order they were made', () => {
  // The read waits for its write however long a loaded box takes over it: the 50 ms a live read waits is its "the disk
  // is stalled" line, and a CI runner crossed it (#1656). What a read does past that line is the test above's.
  const { store } = open(0, undefined, 30_000);
  for (let i = 0; i < 50; i++) {
    store.setSetting('k', i);
    if (i % 3 === 0) store.deleteSetting('k');
    assert.equal(store.getSetting('k'), i % 3 === 0 ? null : i);
  }
  const t = ticket(store);
  store.updateTicket(t.id, { title: 'renamed' });
  assert.equal(store.getTicket(t.id)!.title, 'renamed');
});

// #1628: a reader thread reads in a transaction begun at a whole step of the server's thread (src/reader.ts).
const stepsClosed = (w: Writer) => until('the steps close', () => Atomics.load(w.shared, 3) >= Atomics.load(w.shared, 4));

test('a reader pinned at a whole step keeps the main, state and chat files as they were, until it ends', async () => {
  const { store, w } = open();
  const t = ticket(store);
  await stepsClosed(w);
  const reader = new Store(store.path, { reader: true });
  const states = () => (reader.db.prepare('SELECT count(*) AS n FROM state.claude_state').get() as { n: number }).n;
  const before = reader.listEvents(t.id).length;
  assert.notEqual(atWholeStep(reader.db, w.shared), null);
  store.updateTicket(t.id, { title: 'later' });
  store.addEvent(t.id, 'note', { text: 'later' });
  store.db.prepare('INSERT INTO state.claude_state (path, project_id, size, mtime, data) VALUES (?, ?, 0, 0, ?)').run('x', t.project_id, new Uint8Array());
  assert.ok(w.drain());
  assert.deepEqual([reader.getTicket(t.id)!.title, reader.listEvents(t.id).length, states()], ['a minion', before, 0]);
  reader.db.exec('ROLLBACK');
  assert.deepEqual([reader.getTicket(t.id)!.title, reader.listEvents(t.id).length, states()], ['later', before + 1, 1]);
});

// #2086: the live server's readers each got stuck here for 30 minutes (Nov 25): the transaction was made with no
// holder, the step that opened in that instant made the request wait for it to end, and nothing ever ended it.
test('a step opened in the instant a reader pins its transaction holds up neither that request nor the ones after', async () => {
  const { store, w } = open();
  const t = ticket(store);
  await stepsClosed(w);
  const reader = new Store(store.path, { reader: true });
  let raced = false;
  const inWholeStep = wholeSteps(reader.db, w.shared, (db, shared, ms) => {
    const at = atWholeStep(db, shared, ms);
    // The server's thread writes right after the pin's own check: a new step is open before the request takes its place.
    if (at !== null && !raced) (raced = true), store.updateTicket(t.id, { title: 'later' });
    return at;
  });
  const within = <T>(p: Promise<T>) => Promise.race([p, sleep(2000).then(() => 'never answered' as const)]);
  // Pinned before the write, at a whole step: it answers from there.
  assert.equal(await within(inWholeStep(async () => reader.getTicket(t.id)!.title)), 'a minion');
  assert.ok(raced);
  await stepsClosed(w);
  assert.equal(await within(inWholeStep(async () => reader.getTicket(t.id)!.title)), 'later');
});

test("a step the server's thread opened holds readers off until its last write has run, then they see all of it", async () => {
  const { store, w } = open(200);
  const t = ticket(store);
  await stepsClosed(w);
  const reader = new Store(store.path, { reader: true });
  store.updateTicket(t.id, { title: 'one' });
  store.updateTicket(t.id, { status: 'running' });
  // Held 200 ms on the writer: no whole step within a reader's wait.
  assert.equal(atWholeStep(reader.db, w.shared, 20), null);
  await until('the step closes', () => atWholeStep(reader.db, w.shared, 20) !== null);
  const seen = reader.getTicket(t.id)!;
  reader.db.exec('ROLLBACK');
  assert.deepEqual([seen.title, seen.status], ['one', 'running']);
});

test('a get-then-set of a setting on a stalled disk keeps every update', () => {
  const { store, w } = open(300);
  const push = (v: string) => store.setSetting('goes', [...(store.getSetting<string[]>('goes') ?? []), v]);
  push('cara');
  push('josh');
  push('cody');
  assert.deepEqual(store.getSetting('goes'), ['cara', 'josh', 'cody'], 'read before they land');
  store.deleteSetting('goes');
  assert.equal(store.getSetting('goes'), null);
  store.setSetting('goes', ['again']);
  assert.ok(w.drain());
  assert.deepEqual(store.getSetting('goes'), ['again'], 'and the file agrees once they land');
});

test("a write inside a transaction on the server's thread goes with it, rolled back or kept", () => {
  const { store, w } = open();
  const keys = () =>
    store.db
      .prepare("SELECT key FROM settings WHERE key LIKE 'tx-%' ORDER BY key")
      .all()
      .map((r) => (r as { key: string }).key);
  for (const end of ['ROLLBACK', 'COMMIT']) {
    store.db.exec('BEGIN IMMEDIATE');
    store.setSetting(`tx-${end}`, 1);
    store.db.exec(end);
  }
  assert.ok(w.drain());
  assert.deepEqual(keys(), ['tx-COMMIT']);
});

test("SQL run straight on the server's connection, and a write the worker can't be sent, come after what is queued", () => {
  const { store, w } = open(50);
  store.setSetting('by-sql', 'queued');
  store.db.exec(`UPDATE settings SET value = '"sql"' WHERE key = 'by-sql'`);
  store.setSetting('unsendable', 'queued');
  store.setSetting('unsendable', { last: true, f() {} }); // a function: postMessage can't copy it
  assert.ok(w.drain());
  assert.deepEqual([store.getSetting('by-sql'), store.getSetting('unsendable')], ['sql', { last: true }]);
});

test('a key setSettings removes reads as gone at once, on a stalled disk', () => {
  const { store } = open(300);
  store.setSettings({ kept: 1, removed: 1 });
  store.setSettings({ kept: 2 }, ['removed']);
  assert.deepEqual([store.getSetting('kept'), store.getSetting('removed')], [2, null]);
});

test("a card's cached row is dropped when its change is sent, so a read that waits for the write sees it", () => {
  const { store } = open(0, undefined, 30_000); // the read waits until the write lands, before the server hears it has
  const t = ticket(store);
  const e = store.addEvent(t.id, 'plan', { id: 'c1', status: 'pending' });
  const card = () => JSON.parse(store.recentCards(t.project_id, 10).find((c) => c.id === e.id)!.data).status;
  assert.equal(card(), 'pending');
  store.setEventData(e.id, { id: 'c1', status: 'approved' });
  assert.equal(card(), 'approved');
});

test("a card's cached row is dropped again when its change lands, not only when it is sent", async () => {
  const { store, w } = open(150);
  const t = ticket(store);
  const e = store.addEvent(t.id, 'plan', { id: 'c1', status: 'pending' });
  w.drain();
  const card = () => JSON.parse(store.recentCards(t.project_id, 10).find((c) => c.id === e.id)!.data).status;
  assert.equal(card(), 'pending');
  const landed = store.setEventData(e.id, { id: 'c1', status: 'approved' }) as unknown as Promise<void>;
  assert.equal(card(), 'pending', 'read while the change is still queued');
  await landed;
  assert.equal(card(), 'approved');
});

test("a machine's or a job's write is read back at once even on a stalled disk: the code acts on it next (main red, Nov 21)", () => {
  const { store, w } = open(200);
  const id = store.createMachine('box', 'x', 'cara', store.createUser({ name: 'Cara', login: 'cara' }).id).id;
  w.drain();
  // A queued write would leave these stale past READ_WAIT_MS: setLend then told the agent the lend from before.
  store.updateMachine(id, { lend: JSON.stringify({ server: 'own', workspaces: [] }) });
  assert.equal(JSON.parse(store.getMachine(id)!.lend!).server, 'own');
  store.allowJobKind(id, 'h', 'k', '{}', 'cara');
  assert.ok(store.jobKind(id, 'h'), 'a standing go is there for the start that follows it');
});

test("turning autocheckpoint off reaches the server's own connection at once", () => {
  const { store } = open(200);
  const pragma = () => (store.db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint;
  store.autoCheckpoint(false);
  assert.equal(pragma(), 0);
  store.autoCheckpoint(true);
  assert.equal(pragma(), 1000);
});

test("a write on the server's thread that can't wait out the queue is refused, not run ahead of it", () => {
  const { store, w } = open(300, 50);
  store.setSetting('k', 'queued');
  assert.throws(() => store.createProject('late', null), /refused.*1 writes behind/);
  assert.ok(w.drain(2000));
  assert.equal(store.createProject('late', null).name, 'late');
  assert.equal(store.getSetting('k'), 'queued');
});

test("a write on the server's thread that waits long for the queue is named in the health log (#1495)", () => {
  const { store, w } = open(SLOW_DRAIN_MS + 200);
  store.setSetting('k', 'queued');
  store.createProject('late', null); // a VALUE_WRITES call: waits out the slow write ahead of it
  assert.ok(w.drain(5000), 'the wait record, queued behind it, lands');
  const rows = store.healthEventsSince(['db-write-wait'], 0);
  assert.equal(rows.length, 1);
  assert.match(rows[0].detail, /^createProject on the server's thread waited \d+ ms for 1 queued writes$/);
});

// #1877: on Nov 24 a db-write-wait said the server waited 20.5 s for 3 queued writes, and nothing said why the worker took
// that long. The worker names each slow write itself: the time it waited for another connection's write lock, and the
// time inside the write (the disk).
test('the write worker names each slow write: its method, the wait for the write lock, and the time writing (#1877)', async () => {
  const { store, w } = open(SLOW_DRAIN_MS + 100);
  store.setSetting('k', 'slow');
  assert.ok(w.drain(5000));
  await until('the slow-write row lands', () => store.healthEventsSince(['db-write-slow'], 0).length > 0);
  const [row] = store.healthEventsSince(['db-write-slow'], 0);
  assert.match(row.detail, /^setSetting k \(\d+ characters\) took (\d+) ms on the write worker: the write lock was free; (\d+) ms writing$/);
  assert.ok(Number(/(\d+) ms writing/.exec(row.detail)![1]) >= SLOW_DRAIN_MS, 'the stalled "disk" counts as time writing');
});

test("a slow write that waited for another connection's write lock says so (SQLITE_BUSY), apart from its time writing (#1877)", async () => {
  const { store, w } = open();
  const other = new DatabaseSync(store.path);
  other.exec('BEGIN IMMEDIATE');
  const freed = setTimeout(() => other.exec('COMMIT'), SLOW_DRAIN_MS + 200);
  store.setSetting('k', 'behind a lock');
  await until('the write lands once the lock is let go', () => !w.queued());
  clearTimeout(freed);
  other.close();
  await until('the slow-write row lands', () => store.healthEventsSince(['db-write-slow'], 0).length > 0);
  const [row] = store.healthEventsSince(['db-write-slow'], 0);
  const m = /^setSetting k \(\d+ characters\) took \d+ ms on the write worker: (\d+) ms waiting for another connection's write lock \(SQLITE_BUSY\); (\d+) ms writing$/.exec(row.detail);
  assert.ok(m, row.detail);
  assert.ok(Number(m[1]) >= SLOW_DRAIN_MS, `the lock wait is named: ${row.detail}`);
  assert.ok(Number(m[2]) < SLOW_DRAIN_MS, `and kept apart from the time writing: ${row.detail}`);
});

// #3080: BEGIN IMMEDIATE takes the write lock of every attached file, so a session blob being saved to state.db held
// every write to the other two, on the worker and on the server's thread.
test("a connection holding state.db's write lock holds up no write to the other two files, nor the server's thread (#3080)", async () => {
  const { store, w } = open();
  const t = ticket(store);
  const gone = store.createTicket({ project_id: t.project_id, title: 'half made', permission_mode: 'default', created_by: 'cara' });
  assert.ok(w.drain());
  const other = new DatabaseSync(store.statePath!);
  other.exec('BEGIN IMMEDIATE');
  try {
    store.setSetting('k', 'main file');
    const e = store.addEvent(t.id, 'note', { text: 'chat file' });
    store.deleteTicket(gone.id); // no session rows: nothing of state.db to delete
    await until('the worker writes to the main and chat files while state.db is held', () => !w.queued());
    assert.equal(store.getEvent(e.id)?.id, e.id);
    assert.equal(store.getTicket(gone.id), undefined);
    // On the server's thread: a transaction of the main file.
    assert.equal(
      store.deliveryTransaction(() => store.getSetting('k')),
      'main file',
    );
    assert.ok(other.isTransaction, 'all while the lock was held');
  } finally {
    other.close();
  }
});

test("deleting stored session files waits for state.db off every other write's way; reads leave them out at once (#3080)", async () => {
  const { store, w } = open();
  const t = ticket(store);
  const other = new DatabaseSync(store.statePath!);
  const put = other.prepare('INSERT INTO claude_state (path, project_id, ticket_id, size, mtime, data) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime = excluded.mtime');
  for (const p of ['a', 'b', 'kept']) put.run(p, t.project_id, t.id, 1, new Uint8Array(1));
  const left = () => (other.prepare('SELECT path FROM claude_state ORDER BY path').all() as { path: string }[]).map((r) => r.path);
  other.exec('BEGIN IMMEDIATE');
  dropStored(store, 'a');
  dropStored(store, 'b');
  assert.deepEqual(
    store.listClaudeState(t.project_id, t.id).map((r) => r.path),
    ['kept'],
  );
  assert.equal(store.getClaudeState('a'), undefined);
  store.setSetting('k', 'after the deletes');
  await until('a write sent after them lands', () => !w.queued());
  put.run('b', t.project_id, t.id, 2, new Uint8Array(1)); // a save lands between the ask and the delete
  assert.deepEqual(left(), ['a', 'b', 'kept'], 'the deletes still wait for the lock');
  other.exec('COMMIT');
  await until('the deletes land', () => !store.stateDrops.size);
  assert.deepEqual(left(), ['kept'], 'a save that lands between the ask and the delete does not bring it back');
  // A delete that fails stays asked for: reads still leave the file out, and the next one takes both.
  store.db.exec("CREATE TRIGGER state.refuse BEFORE DELETE ON claude_state BEGIN SELECT RAISE(ABORT, 'refused'); END");
  dropStored(store, 'kept');
  await storedDrops(store);
  assert.equal(store.getClaudeState('kept'), undefined);
  assert.deepEqual(left(), ['kept']);
  const row = store.db.prepare("SELECT detail FROM health_events WHERE kind = 'db-write-error'").get() as { detail: string };
  assert.match(row.detail, /deleting 1 stored session files: .*refused/);
  store.db.exec('DROP TRIGGER state.refuse');
  await storedDrops(store);
  assert.deepEqual(left(), []);
  assert.equal(store.stateDrops.size, 0);
  other.close();
});

test('deleting a minion with stored session files waits for a session being saved, and then goes through (#3080)', async () => {
  const { store, w } = open();
  const gone = ticket(store);
  const other = new DatabaseSync(store.statePath!);
  other.prepare('INSERT INTO claude_state (path, project_id, ticket_id, size, mtime, data) VALUES (?, ?, ?, 1, 1, ?)').run('a', gone.project_id, gone.id, new Uint8Array(1));
  other.exec('BEGIN IMMEDIATE');
  other.prepare('UPDATE claude_state SET mtime = 2').run();
  store.deleteTicket(gone.id);
  await sleep(300); // timing-ok: the delete reaches the held lock; passing sooner proves less, never fails
  other.exec('COMMIT');
  await until('the delete lands', () => !w.queued());
  assert.equal(store.getTicket(gone.id), undefined);
  assert.equal(other.prepare('SELECT count(*) AS n FROM claude_state').get()!.n, 0);
  other.close();
});

// #1877, #795's step 2: recordTurn, markSeen and syncArtifacts waited on the server's thread for the whole queue (15.4 s
// on Nov 24). They run on the worker now, in order, and their callers await the value.
test('recordTurn, markSeen and syncArtifacts on a stalled disk never hold the event loop; each resolves with its value, after the writes before it (#1877)', async () => {
  const { store, w } = open(600);
  const t = ticket(store);
  w.drain();
  const waited0 = w.waited();
  store.setSetting('before', 1); // queued ahead of them: 600 ms of "disk"
  const turn = store.recordTurn(t.id, { session_id: 's', ended_at: Date.now(), session_cost_usd: 2 });
  const seen = store.markSeen('cara', t.id);
  const synced = store.syncArtifacts(t, [{ path: 'a.html', size: 1, mtime: 1 }]);
  // They are sent, not run, here; before #1877 each waited out the 600 ms queue on this thread.
  assert.ok(w.waited() - waited0 < 1, `sending them held the server's thread ${Math.round(w.waited() - waited0)} ms`);
  assert.ok(w.queued() >= 3, 'they are queued on the worker, behind the setting');
  const [row, at, changed] = await Promise.all([turn, seen, synced]);
  // Awaited off the event loop: no time on the server's thread went to waiting for them (#2634: not a timer's gaps).
  const held = w.waited() - waited0;
  assert.equal(row.ticket_id, t.id);
  assert.equal(row.cost_usd, 2);
  assert.ok(at > 0);
  assert.equal(changed, true);
  // Each resolved once it had landed: a read sees it, and the setting queued ahead of them landed first.
  assert.equal(store.getSetting('before'), 1);
  assert.equal(store.ticketCost(t.id), 2);
  assert.equal(store.seenAt('cara', t.id), at);
  assert.deepEqual(
    store.listArtifacts(t.project_id).map((a) => a.path),
    ['a.html'],
  );
  assert.ok(held < 1, `the event loop was held ${Math.round(held)} ms waiting for the worker`);
});

test('a value write sent to the worker that fails rejects at its caller, and the writes after it still land (#1877)', async () => {
  const { store, w } = open();
  const t = ticket(store);
  w.drain();
  await assert.rejects(store.recordTurn(t.id + 1000, { session_id: 's', ended_at: Date.now(), session_cost_usd: 1 }), /FOREIGN KEY/);
  store.setSetting('after', 1);
  assert.ok(w.drain(5000));
  assert.equal(store.getSetting('after'), 1);
});

test("the usage ledger's flush never waits for the queue on the server's thread: its counts go to the worker (#1877)", async () => {
  const { store, w } = open(SLOW_DRAIN_MS * 2);
  store.setSetting('k', 'queued'); // 1 s of "disk" ahead of the flush
  store.usage.used('page', 'home', 1);
  const waited0 = w.waited();
  store.usage.flush();
  // Before #1877 the flush's BEGIN waited out the queue here.
  assert.ok(w.waited() - waited0 < 1, `the flush held the server's thread ${Math.round(w.waited() - waited0)} ms`);
  assert.ok(w.drain(5000));
  assert.deepEqual(
    store.usage.rows().map((r) => [r.kind, r.name, r.n]),
    [['page', 'home', 1]],
  );
});

test('a read that gives up waiting for queued writes is in the health log, named, with the reads since the last row; one row per minute at most (#1656)', () => {
  // The write takes a second and the read waits 1 ms: only a second's hold of this thread inside that wait could let it see the write.
  const rows = (staleNoteMs?: number) => {
    const { store, w } = open(1000, undefined, 1, staleNoteMs);
    const t = ticket(store);
    // Not getTicket, which reads queued writes without waiting (#2404).
    const read = () => store.db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id) as { title: string };
    assert.ok(w.drain());
    store.updateTicket(t.id, { title: 'new' });
    assert.equal(read().title, 'a minion', 'the read went on without the write');
    read(); // doesn't wait again: counted, no row of its own
    assert.ok(w.drain());
    store.updateTicket(t.id, { title: 'newer' });
    read(); // gives up again
    assert.ok(w.drain(), 'the records, queued behind the writes, land');
    return store.healthEventsSince(['db-read-stale'], 0).map((r) => r.detail);
  };
  const each = rows(0);
  assert.equal(each.length, 2);
  assert.match(each[0], /^SQL SELECT .* on the server's thread waited 1 ms for 1 queued writes and read without them; 0 more reads passed queued writes since the last record$/);
  assert.match(each[1], /; 1 more reads passed queued writes since the last record$/);
  assert.equal(rows().length, 1, 'a second give-up inside the minute is counted, not recorded');
});

test('a void write returns a promise of its own write; a failed one rejects and is in the health log', async () => {
  const { store } = open();
  await store.setSetting('k', 1);
  store.createUser({ name: 'One', login: 'one' });
  const two = store.createUser({ name: 'Two', login: 'two' });
  await assert.rejects(store.updateUser(two.id, { name: 'One' }) as unknown as Promise<void>, /UNIQUE/);
  assert.equal(store.getUser(two.id)!.name, 'Two');
  assert.equal(store.healthCount('db-write-error', 0, Date.now() + 1000).count, 1);
});

test('addEvent hands out ids at once, past any row another connection wrote', () => {
  const { store, w } = open(50);
  const t = ticket(store);
  const a = store.addEvent(t.id, 'note', { text: 'a' });
  const b = store.addEvent(t.id, 'user_message', { text: 'b', author: 'cara' });
  assert.equal(b.id, a.id + 1);
  w.drain();
  const other = new DatabaseSync(store.path);
  attachEventsIfThere(other, store.path); // the chat log lives in events.db (#1169)
  other.prepare('INSERT INTO events (ticket_id, kind, data, created_at) VALUES (?, ?, ?, ?)').run(t.id, 'note', '{}', Date.now());
  other.close();
  const c = store.addEvent(t.id, 'note', { text: 'c' });
  assert.equal(c.id, b.id + 2);
  w.drain();
  assert.deepEqual(
    store.listEvents(t.id).map((e) => [e.id, JSON.parse(e.data).text ?? null]),
    [
      [a.id, 'a'],
      [b.id, 'b'],
      [b.id + 1, null],
      [c.id, 'c'],
    ],
  );
});

test('a write that returns a value waits for the queue, and what it writes inside runs with it', () => {
  const { store } = open(30);
  store.setSetting('before', 1);
  const t = ticket(store); // createTicket: after the queued setting, on this thread
  assert.equal(store.getSetting('before'), 1);
  assert.equal(store.getTicket(t.id)!.title, 'a minion');
});

test('a read in a request still waits only READ_WAIT_MS; awaiting its own writes, it sees them, off the event loop (#1244)', async () => {
  const { store, w } = open(READ_WAIT_MS * 3);
  const has = (key: string) => store.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key) !== undefined;
  await writes.request.run({ seq: 0 }, async () => {
    store.setSetting('mine', 1);
    assert.equal(has('mine'), false, 'a read gives up waiting: the disk is "stalled"');
    assert.ok(w.queued(), 'and never holds the server for the queue: the write is still queued');
    await ownWrites();
    assert.equal(has('mine'), true, 'once it has awaited its own writes, it sees them');
    writes.request.getStore()!.done = true;
    store.setSetting('later', 1);
    assert.equal(writes.landed!(), null, 'once its response is sent, work it started is no longer its own');
  });
  assert.ok(w.drain());
});

test("a response waits for its own request's writes, however slow, off the event loop (#1244)", async () => {
  const { store, w } = open(READ_WAIT_MS * 3);
  const seen = () => {
    const other = new DatabaseSync(store.path, { readOnly: true });
    try {
      return other.prepare("SELECT value FROM settings WHERE key = 'seen'").get()?.value;
    } finally {
      other.close();
    }
  };
  store.setSetting('other', "not this request's");
  assert.equal(
    writes.request.run({ seq: 0 }, () => writes.landed!()),
    null,
    'a request that wrote nothing waits for nothing',
  );
  await writes.request.run({ seq: 0 }, async () => {
    store.setSetting('seen', 'yes');
    const waited0 = w.waited();
    const landed = writes.landed!();
    // A wait that blocks some other way than the counted one would return only once the write had landed.
    assert.ok(w.queued(), 'it returns while the write is still queued: the response waits off the event loop');
    await landed;
    // Off the event loop: no time on the server's thread went to waiting (#2634: not a timer's gaps, which count a loaded box).
    const held = w.waited() - waited0;
    assert.equal(seen(), '"yes"', 'a client reading the file sees it');
    assert.ok(held < 1, `the event loop was held ${Math.round(held)} ms waiting for the worker`);
    assert.equal(writes.landed!(), null, 'once they have landed, nothing to wait for');
  });
  w.drain();
});

test('a page read that notes something (a visit) is answered while that save is still queued (#3080)', () => {
  const { store, w } = open(READ_WAIT_MS * 20);
  let queued: number | null = null;
  const res = { req: { method: 'GET' }, writeHead() {}, end: () => void (queued = w.queued()) };
  writes.request.run({ seq: 0 }, () => {
    store.setSetting('a visit', 1);
    json(res as never, 200, { ok: true });
  });
  assert.ok(queued, 'answered with the save still queued');
  assert.ok(w.drain(5000), 'the write lands');
});

test('a response whose own writes outlast the wait goes out once, without them (#1244)', async () => {
  const { store, w } = open(READ_WAIT_MS * 20, READ_WAIT_MS * 2);
  const sent: boolean[] = []; // was the write still queued when the reply went out
  const res = {
    destroyed: false,
    headersSent: false,
    writeHead() {
      this.headersSent = true;
    },
    end() {
      sent.push(!!w.queued());
    },
  };
  writes.request.run({ seq: 0 }, () => {
    store.setSetting('slow', 1);
    json(res as never, 200, { ok: true });
  });
  await until('the reply goes out', () => sent.length > 0);
  assert.equal(sent[0], true, 'sent while the write was still queued, not held until it landed');
  assert.ok(w.drain(5000), 'the write lands');
  assert.equal(sent.length, 1, 'sent once, never held again');
});

test("if the worker stops, writes run on the server's thread again", async () => {
  const { store, w } = open();
  await w.stop();
  const r = store.setSetting('k', 'inline');
  assert.equal(r, undefined, 'run here, not sent');
  assert.equal(store.getSetting('k'), 'inline');
  assert.equal(store.healthCount('db-writer-stopped', 0, Date.now() + 1000).count, 1);
});

test('writes still queued when the process exits are written first, and writes made at exit too', () => {
  const dir = join(root, 'exit');
  execFileSync('mkdir', ['-p', dir]);
  const script = join(dir, 'exit.ts');
  writeFileSync(
    script,
    `
    import { Store } from ${JSON.stringify(join(import.meta.dirname, '..', 'src', 'db.ts'))};
    import { writeOffThread } from ${JSON.stringify(join(import.meta.dirname, '..', 'src', 'db-writer.ts'))};
    const store = new Store(${JSON.stringify(join(dir, 'coordinator.db'))});
    writeOffThread(store, { delayMs: 20 });
    for (let i = 0; i < 10; i++) store.setSetting('k' + i, i);
    process.on('exit', () => store.setSetting('at exit', 1));
    process.exit(0);
  `,
  );
  execFileSync(process.execPath, [script]);
  const db = new DatabaseSync(join(dir, 'coordinator.db'), { readOnly: true });
  assert.equal((db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'k%' OR key = 'at exit'").get() as { n: number }).n, 11);
  db.close();
});

// Slow saves never stall the server (#3080): queued messages were the writes that waited on the server's thread most.
test('queued messages on a stalled disk: added, claimed once, dropped and listed at once, the event loop never held, and the file ends the same (#3080)', async () => {
  const { store, w } = open(400);
  const t = ticket(store);
  await until('the setup is written', () => !w.queued());
  const to = { project_id: t.project_id, to_kind: 'minion', to_id: t.id, when_kind: 'at', set_by: 'x' } as const;
  store.setSetting('k', 1); // in line before them
  const waited = w.waited();
  const a = store.addDelivery({ ...to, kind: 'wake_at', when_arg: 5, payload: { note: 'a', setBy: 'x' }, dedupe_key: 'a' });
  const b = store.addDelivery({ ...to, kind: 'wake_at', when_arg: 6, payload: { note: 'b', setBy: 'x' }, dedupe_key: 'b' });
  assert.equal(b.id, a.id + 1);
  assert.equal(store.updateDelivery(a.id, { state: 'sending' }, ['waiting']), true);
  assert.equal(store.updateDelivery(a.id, { state: 'sending' }, ['waiting']), false, 'claimed once');
  assert.throws(() => store.addDelivery({ ...to, kind: 'wake_at', dedupe_key: 'b' }), /already waiting/);
  store.addDelivery({ ...to, kind: 'wake_at', when_arg: 7, payload: { note: 'newer', setBy: 'x' }, dedupe_key: 'a' });
  assert.equal(store.updateDelivery(a.id, { state: 'waiting' }, ['sending']), true);
  assert.equal(store.getDelivery(a.id)?.state, 'dropped', 'its key is taken by a newer row (#1431)');
  assert.equal(store.updateDelivery(9999, { state: 'sent' }), false);
  const list = () => store.listDeliveries({ to: t.id }).map((d) => [d.id, d.state, (d.payload as { note: string }).note]);
  const seen = list();
  assert.deepEqual(seen, [
    [a.id, 'dropped', 'a'],
    [b.id, 'waiting', 'b'],
    [b.id + 1, 'waiting', 'newer'],
  ]);
  assert.deepEqual(
    store.listDeliveries({ to: t.id, states: ['waiting'] }).map((d) => d.id),
    [b.id, b.id + 1],
  );
  assert.ok(w.queued() > 0, 'all of it while the worker was held');
  assert.equal(w.waited(), waited, 'and the thread never waited for it');
  await until('the rows are written', () => !w.queued());
  assert.deepEqual(list(), seen, 'the file holds what was read while they waited');
  assert.deepEqual(store.healthCount('db-write-error', 0, Date.now() + 1000).count, 0);
});

test("a transaction of queued messages and settings goes to the worker whole; one that throws leaves nothing, and the queue's own values stay (#3080)", async () => {
  const { store, w } = open(300);
  const t = ticket(store);
  await until('the setup is written', () => !w.queued());
  const row = { project_id: t.project_id, kind: 'wake_at', to_kind: 'minion', to_id: t.id, when_kind: 'at', set_by: 'x' } as const;
  store.setSetting('told', 'before');
  const waited = w.waited();
  assert.throws(
    () =>
      store.deliveryTransaction(() => {
        store.setSetting('told', 'never');
        store.addDelivery(row);
        throw new Error('no');
      }),
    /no/,
  );
  assert.equal(store.getSetting('told'), 'before');
  assert.equal(store.listDeliveries().length, 0);
  const seen = store.deliveryTransaction(() => {
    store.setSetting('told', 'after');
    store.addDelivery(row);
    return [store.getSetting('told'), store.listDeliveries().length];
  });
  assert.deepEqual(seen, ['after', 1], 'it reads its own writes');
  assert.throws(() => store.deliveryTransaction(() => store.db.exec("DELETE FROM settings WHERE key = 'told'")), /part of a transaction/);
  assert.equal(w.queued(), 2, 'the setting, and the transaction as one write');
  assert.equal(w.waited(), waited);
  await until('both are written', () => !w.queued());
  assert.equal(store.getSetting('told'), 'after');
  assert.equal(store.listDeliveries().length, 1);
  // Refused halfway on the worker: none of it is kept.
  store.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'refused'); END");
  store.deliveryTransaction(() => {
    store.setSetting('told', 'half');
    store.addDelivery(row);
  });
  await until('it is refused', () => !w.queued());
  await until('and forgotten', () => store.getSetting('told') === 'after');
  assert.equal(store.listDeliveries().length, 1);
});

test('app turns, app requests, tool spend, properties and review records on a stalled disk never hold the event loop; each answers with its value (#3080)', async () => {
  const { store, w } = open(120);
  const t = ticket(store);
  const user = store.createUser({ login: 'mia', name: 'Mia' });
  const app = store.createContraption({ name: 'peek', title: 'Peek', key_hash: 'k', port: 8123, identity_public: '', identity_private: '', keys_at: 1 });
  const key = store.reviews.create(t.project_id, { slug: 'look', name: 'Look', kind: 'critic', body: 'x' } as Parameters<Store['reviews']['create']>[1], 'Mia');
  store.putContraptionSession(app.id, user.id, 's1', 'claude-1');
  for (const id of ['rq_1', 'rq_2']) store.addAppRequest({ id, project_id: t.project_id, ticket_id: t.id, contraption: 'peek', request: 'r', title: 'R', args: '{}', why: 'w', asked: null, created_at: 1 });
  await until('the setup is written', () => !w.queued());
  const waited = w.waited();
  let ticks = 0;
  const beat = setInterval(() => ticks++, 10);
  try {
    const turn = store.startContraptionTurn(app.id, user.id, 's1');
    assert.equal(store.startContraptionTurn(app.id, user.id, 's2'), turn + 1, 'two turns at once have their own ids');
    store.endContraptionTurn(turn, 'done', null);
    const [open, mine, theirs, ended, again, ask, link, relink, first, second, props, run, verdict, gone] = await Promise.all([
      store.setAppRequestWaiting('rq_1', '/x', null, null),
      store.claimAppRequest('rq_1', user.id),
      store.claimAppRequest('rq_1', user.id + 1),
      store.endAppRequest('rq_1', 'answered', 'app', null, 5),
      store.endAppRequest('rq_1', 'declined', 'app', null, 6),
      store.addContraptionAsk({ id: 'ask_1', contraption_id: app.id, project_id: t.project_id, person_id: user.id, kind: 'bug' }),
      store.linkContraptionAsk('ask_1', t.id),
      store.linkContraptionAsk('ask_1', t.id),
      store.bookOpenrouterCall({ user_id: user.id, ticket_id: t.id, project_id: t.project_id, model: 'm', kind: 'image', estimate_usd: 3 }, 5, 0),
      store.bookOpenrouterCall({ user_id: user.id, ticket_id: t.id, project_id: t.project_id, model: 'm', kind: 'image', estimate_usd: 3 }, 5, 0),
      store.props.set('minion', t.id, t.project_id, { type: 'other' }, 'Mia'),
      store.reviews.recordRun(t.project_id, 'look', { ticketId: t.id, minion: '#1', round: 1, verdict: 'fail' }),
      store.reviews.recordVerdict(t.project_id, 'look', { person: 'Mia', words: 'too loose', ticketId: t.id, minion: '#1' }),
      store.deleteContraptionSession(app.id, user.id, 's1'),
      store.addOutsideSpend(t.project_id, { service: 's', usd: 2, units: null, note: null }, 'x', 7),
    ]);
    assert.deepEqual({ open, mine, theirs, ended, again }, { open: true, mine: true, theirs: false, ended: true, again: false }, 'one claim, one end');
    assert.deepEqual({ ask, link, relink }, { ask: 'ask_1', link: true, relink: false });
    assert.ok(first.id !== null && second.id === null && second.spent === 3, 'two calls at once never both fit under the cap');
    assert.equal(props.properties.type, 'other');
    assert.equal(props.notes.length, 1);
    assert.ok(run.id > 0 && verdict.id > 0 && gone);
    assert.ok(w.waited() - waited < 2 * READ_WAIT_MS, `at most one read's short wait (the checks read the scheme's keys), never a wait for the queue: ${w.waited() - waited} ms`);
    assert.ok(ticks > 50, `the event loop turned throughout (${ticks})`);
    assert.equal(store.getContraptionTurn(turn)?.outcome, 'done');
    assert.equal(store.getContraptionTurn(turn + 1)?.session, 's2');
    assert.equal(store.reviews.get(t.project_id, 'look')?.id, key.id);
    await assert.rejects(store.props.set('minion', t.id, t.project_id, { type: 'nope' }, 'Mia'), (e: { status?: number }) => e.status === 400);
    assert.equal(store.healthCount('db-write-error', 0, Date.now() + 1000).count, 0);
  } finally {
    clearInterval(beat);
  }
});

/** Another connection holds the database's write lock while `f` runs; the longest the event loop stood still meanwhile. */
const whileLocked = async (store: Store, ms: number, f: () => unknown) => {
  const other = new DatabaseSync(store.path);
  other.exec('BEGIN IMMEDIATE');
  let last = performance.now(),
    held = 0;
  const beat = setInterval(() => {
    held = Math.max(held, performance.now() - last);
    last = performance.now();
  }, 10);
  try {
    void Promise.resolve(f()).catch(() => {}); // its caller awaits it
    await sleep(ms);
    held = Math.max(held, performance.now() - last);
    assert.ok(other.isTransaction);
  } finally {
    clearInterval(beat);
    other.close();
  }
  return held;
};
/** Far over what a loaded box adds, far under the 5 s the server's own connection waits for a lock. */
const HELD_MS = 1000;

test('making a minion on a locked database waits off the event loop, and then makes it (#3080)', async () => {
  const { store, w } = open();
  const p = store.createProject('One', null);
  assert.ok(w.drain());
  let made!: ReturnType<typeof makeMinion>;
  const held = await whileLocked(store, 1500, () => (made = makeMinion(store, p, { title: 't', props: { type: 'chore' } }, 'x', async () => ({ cwd: '/w', branch: 'b' }))));
  assert.ok(held < HELD_MS, `the event loop stood still for ${Math.round(held)} ms`);
  const { id, number } = await made;
  assert.ok(w.drain());
  assert.deepEqual([store.getTicket(id)?.title, store.getTicket(id)?.number, store.getTicket(id)?.cwd], ['t', number, '/w']);
});

test('dismissing a minion on a locked database waits off the event loop; its claims pass on and the next holder is told (#3080)', async () => {
  const { store, w } = open();
  const holder = ticket(store);
  const next = store.createTicket({ project_id: holder.project_id, title: 'next', permission_mode: 'default', created_by: 'cara' });
  store.claims.take(holder.project_id, 'pipeline', holder.id, 'cara');
  store.claims.setQueue(holder.project_id, 'pipeline', [next.id], 'cara');
  assert.ok(w.drain());
  const told: number[] = [];
  const noop = () => undefined;
  const parts: Record<string, unknown> = {
    store,
    setStatus: (id: number, status: string) => void store.updateTicket(id, { status } as never),
    queue: { clear: () => [] },
    lanes: { run: async () => {} },
    armed: () => false,
    send: (id: number) => void told.push(id),
  };
  // The runner's other parts do nothing here.
  const anything = new Proxy(noop, { get: () => noop });
  const closing = new Closing(new Proxy(parts, { get: (o, k: string) => o[k] ?? anything }) as never);
  const held = await whileLocked(store, 1500, () => closing.close(holder.id, 'Dismissed.'));
  assert.ok(held < HELD_MS, `the event loop stood still for ${Math.round(held)} ms`);
  await until('the next holder is told', () => told.length > 0);
  assert.deepEqual(told, [next.id]);
  assert.ok(w.drain());
  assert.equal((store.db.prepare("SELECT holder FROM claims WHERE name = 'pipeline'").get() as { holder: number }).holder, next.id);
});

// Every page read waited for the stuck save, 8 s, then got a 503 (#3080).
test('while a save waits for the disk, a page read takes the last whole step after a second, and says so', async () => {
  const { store, w } = open();
  const t = ticket(store);
  await stepsClosed(w);
  const reader = new Store(store.path, { reader: true });
  const inWholeStep = wholeSteps(reader.db, w.shared);
  const read = async () => (await inWholeStep(async (behind) => ({ title: reader.getTicket(t.id)!.title, behind })))!;
  const other = new DatabaseSync(store.path);
  other.exec('BEGIN IMMEDIATE');
  try {
    store.updateTicket(t.id, { title: 'later' });
    const [a, b] = await Promise.all([read(), read()]);
    assert.deepEqual([a.title, a.behind, b.title, b.behind], ['a minion', true, 'a minion', true]);
    const c = await read();
    assert.deepEqual([c.title, c.behind], ['a minion', true]);
    assert.ok(w.queued(), 'all while the save was stuck');
  } finally {
    other.close();
  }
  await stepsClosed(w);
  const d = await read();
  assert.deepEqual([d.title, d.behind], ['later', false]);
  reader.db.close();
});

test('a step stuck half written is read as it stands only after the longer wait', async () => {
  const { store, w } = open(2000);
  const t = ticket(store);
  await stepsClosed(w);
  const reader = new Store(store.path, { reader: true });
  const inWholeStep = wholeSteps(reader.db, w.shared, atWholeStep, { behind: 20, half: 400 });
  store.updateTicket(t.id, { title: 'one' });
  await until('the write is begun', () => Atomics.load(w.shared, 6) === 1n);
  const t0 = performance.now();
  const got = await inWholeStep(async (behind) => ({ title: reader.getTicket(t.id)!.title, behind }));
  assert.ok(w.queued(), 'the step was still open');
  assert.deepEqual(got, { title: 'a minion', behind: true });
  assert.ok(performance.now() - t0 >= 390, 'the shorter wait was enough only for a step with nothing written');
  await stepsClosed(w);
  assert.deepEqual(await inWholeStep(async (behind) => ({ title: reader.getTicket(t.id)!.title, behind })), { title: 'one', behind: false });
  reader.db.close();
});

test('Ideas opened while a save is stuck shows what it has; the scan, which saves on the thread, is left for the next look (#3080)', async () => {
  const { store, w } = open();
  const p = store.createProject('One', null);
  store.createTicket({ project_id: p.id, title: 't', permission_mode: 'default', created_by: 'cara' });
  assert.ok(w.drain());
  const app = { store, dataDir: root } as never;
  const mark = () => store.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(`ideas_scanned:${p.id}`);
  let seen: Awaited<ReturnType<typeof ideasView>> | undefined;
  const held = await whileLocked(store, 2500, async () => {
    store.setSetting('stuck', 1);
    seen = await ideasView(app, p, null, '');
  });
  assert.ok(held < HELD_MS, `the event loop stood still for ${Math.round(held)} ms`);
  assert.ok(seen, 'answered during the lock');
  assert.ok(w.drain());
  assert.equal(mark(), undefined);
  await ideasView(app, p, null, '');
  assert.ok(mark(), 'the next look scans');
});

test('the closed-minion index waits off the event loop for a stuck save, then goes on (#3080)', async () => {
  const { store, w } = open();
  const t = ticket(store);
  store.updateTicket(t.id, { status: 'closed' });
  assert.ok(w.drain());
  let run!: Promise<void>;
  const held = await whileLocked(store, 1500, () => {
    store.setSetting('stuck', 1);
    return (run = new MinionIndexer(store, root).run());
  });
  assert.ok(held < HELD_MS, `the event loop stood still for ${Math.round(held)} ms`);
  await run;
  assert.ok(store.db.prepare('SELECT 1 FROM minion_index WHERE rowid = ?').get(t.id), 'indexed once the save is in');
});
