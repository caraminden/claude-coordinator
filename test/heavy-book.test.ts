// Perigee joins the scheduler (Plot 13 S5, src/heavy-book.ts): citadel-heavy's jobs book perigee's measured room through
// the gate, with the server's share set aside, live rows in the books as they wait, and the file line's slots counted.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BooksIngest } from '../src/books-ingest.ts';
import { Store } from '../src/db.ts';
import { HeavyBook, PERIGEE, PerigeeMeter, perigeeBuildThreads, serverShare } from '../src/heavy-book.ts';
import { SchedGate } from '../src/sched-gate.ts';
import { SCHED } from '../src/scheduler.ts';
import type { WatchPlace } from '../src/sched-watch.ts';

const NOW = Date.UTC(2026, 10, 30, 3, 0);

/** perigee as server.ts makes it: 16 threads at the 80% share is 12, less the server's 2 is 10; builds at most 4. */
function world(o: { threads?: number; measured?: number | null; reserve?: number; buildThreads?: number; files?: number; on?: boolean; hold?: string | null } = {}) {
  const store = new Store(':memory:');
  const scheme = store.createProject('Citadel', null).id;
  let now = NOW;
  const perigee = (): WatchPlace => ({ id: 'perigee', type: 'perigee', name: 'perigee', os: ['linux'], threads: o.threads ?? 16, measured: o.measured ?? null, reserve: o.reserve ?? 2, takes: { build: { schemes: 'all', threads: o.buildThreads ?? perigeeBuildThreads(o.threads ?? 16, o.reserve ?? 2) } } });
  const gate = new SchedGate({
    on: () => true,
    places: () => [perigee()],
    open: () => store.schedJobs({ open: true }, 5000),
    book: (rows) => store.bookJobs(rows),
    extra: (p) => (p === 'perigee' ? Array.from({ length: o.files ?? 0 }, () => ({ kind: 'build' as const, size: PERIGEE.buildThreads })) : []),
    now: () => now,
  });
  const deps = { on: () => o.on ?? true, gate, book: (rows: Parameters<Store['bookJobs']>[0]) => store.bookJobs(rows), open: () => store.schedJobs({ kind: 'build', open: true }), hold: () => o.hold ?? null, size: () => perigeeBuildThreads(o.threads ?? 16, o.reserve ?? 2), now: () => now };
  const book = new HeavyBook(deps);
  const ask = (who: string, key?: string) => book.ask({ key, who, what: 'node --test', ticket: 9, scheme, person: null });
  const row = (key: string) => store.schedJobs({ kind: 'build' }).find((r) => r.key === key)!;
  return { store, scheme, book, ask, row, deps, tick: (ms: number) => (now += ms) };
}

test("the server's share is the 90th percentile of its own readings, at least 2 threads", () => {
  assert.equal(serverShare([]), PERIGEE.serverFloor);
  assert.equal(serverShare([0.2, 0.4, 0.3]), 2, 'a quiet server keeps the floor');
  assert.equal(serverShare([1, 1, 1, 1, 1, 1, 1, 1, 1, 3.2]), 4, 'its busy tenth rounds up');
});

test("perigee's measure is the host's busy threads less the server's own, which goes to its share instead", async () => {
  const reads = [
    { at: 0, host: 0, server: 0 },
    { at: 10_000, host: 60_000, server: 30_000 },
  ];
  const m = new PerigeeMeter(
    async () => reads.shift() ?? null,
    async () => 7.5,
  );
  await m.tick();
  assert.deepEqual(m.room(), { measured: null, reserve: 2, memFree: 7.5 }, 'one reading measures nothing yet');
  await m.tick();
  // 60 s of CPU in 10 s is 6 threads busy; 3 of them the server's.
  assert.deepEqual(m.room(), { measured: 3, reserve: 3, memFree: 7.5 });
});

test('a job asks: its row is in the books at once, booked on perigee if it fits, else waiting with why; the next starts when it ends', () => {
  const w = world();
  const a = w.ask('Citadel #1 (cara)');
  assert.equal(a.state, 'placed');
  const ra = w.row((a as { key: string }).key);
  assert.deepEqual([ra.place, ra.machine_id, ra.started_at, ra.booked_at, ra.asker, ra.label, ra.ticket_id], ['perigee', null, NOW, NOW, 'Citadel #1 (cara)', 'node --test', 9]);
  w.tick(1000);
  const b = w.ask('Citadel #2 (cara)');
  assert.equal(b.state, 'waiting', 'builds take at most 4 threads on perigee: one suite at a time');
  const kb = (b as { key: string }).key;
  assert.match((b as { why: string }).why, /room on perigee: needs 4 threads, 0 free/);
  const rb = w.row(kb);
  assert.deepEqual([rb.started_at, rb.asked_at, rb.ended_at], [null, NOW + 1000, null], 'the waiting job has a live row');
  assert.equal(rb.wait_why, (b as { why: string }).why, 'saying why it waits');
  w.tick(2000);
  assert.equal(w.ask('Citadel #2 (cara)', kb).state, 'waiting', 'asking again keeps its place');
  w.book.end(ra.key, 0);
  assert.deepEqual([w.row(ra.key).ended_at, w.row(ra.key).outcome], [NOW + 3000, 'done']);
  w.tick(2000);
  assert.deepEqual(w.ask('Citadel #2 (cara)', kb), { state: 'placed', key: kb });
  assert.deepEqual([w.row(kb).started_at, w.row(kb).wait_why], [NOW + 5000, rb.wait_why], 'it keeps why it waited');
  assert.equal(w.store.schedJobs({ kind: 'build' }).length, 2, 'one row a job');
});

test("the measure and the server's share leave no room: the job waits, and nothing running is moved", () => {
  // 10 threads to use (12 less the server's 2), 7 measured: 3 free, a suite needs 4.
  const w = world({ measured: 7 });
  const a = w.ask('Citadel #1 (cara)');
  assert.equal(a.state, 'waiting');
  assert.match((a as { why: string }).why, /perigee/);
  assert.equal(world({ measured: 6 }).ask('Citadel #1 (cara)').state, 'placed', 'one thread less used and it fits');
  assert.equal(world({ measured: 6, reserve: 3 }).ask('Citadel #1 (cara)').state, 'waiting', "a busier server's bigger share takes it back");
});

test("on a box with less room than a suite past the server's share, a job still fits alone, as in the file line", () => {
  assert.deepEqual([perigeeBuildThreads(16, 2), perigeeBuildThreads(16, 9), perigeeBuildThreads(4, 2), perigeeBuildThreads(2, 2)], [4, 3, 1, 1]);
  const w = world({ threads: 4 });
  assert.equal(w.ask('Citadel #1 (cara)').state, 'placed', 'not left waiting its whole hour for room that never comes');
  assert.equal(w.ask('Citadel #2 (cara)').state, 'waiting');
});

test("slots the file line holds (the server was down, a deploy's build) count as builds on perigee", () => {
  assert.equal(world({ files: 1 }).ask('Citadel #1 (cara)').state, 'waiting');
  assert.equal(world({ files: 1, buildThreads: 8 }).ask('Citadel #1 (cara)').state, 'placed', 'with room for two, it fits beside it');
});

test('with room for two suites, two run and a third waits', () => {
  const w = world({ buildThreads: 8, measured: 7 });
  const a = w.ask('Citadel #1 (cara)');
  const b = w.ask('Citadel #2 (cara)');
  assert.deepEqual([a.state, b.state], ['waiting', 'waiting'], '3 free: neither fits');
  const free = world({ buildThreads: 8 });
  const x = free.ask('Citadel #1 (cara)');
  assert.equal(x.state, 'placed');
  free.tick(1000);
  const y = free.ask('Citadel #2 (cara)');
  assert.equal(y.state, 'placed', 'two suites fit in 8');
  assert.equal(free.ask('Citadel #3 (cara)').state, 'waiting', 'a third does not');
});

test('off, nothing is booked; a memory hold waits with its words; switched on a restarted server takes running jobs back', () => {
  const off = world({ on: false });
  assert.deepEqual(off.ask('Citadel #1 (cara)'), { state: 'off' });
  assert.equal(off.store.schedJobs({ kind: 'build' }).length, 0);
  const held = world({ hold: 'Citadel is easing off memory (tight)' });
  const h = held.ask('Citadel #1 (cara)');
  assert.deepEqual([h.state, (h as { why: string }).why], ['waiting', 'Citadel is easing off memory (tight)']);
  assert.equal(held.row((h as { key: string }).key).wait_why, 'Citadel is easing off memory (tight)');
  const w = world();
  const a = w.ask('Citadel #1 (cara)') as { key: string };
  const again = new HeavyBook(w.deps);
  assert.equal(again.renew(a.key), true, 'its renewal reaches the restarted server, which knew it from its open row');
  assert.equal(again.renew('heavy-never'), false);
});

test("a restart keeps a waiting job's place: it is booked before one that asked after it", () => {
  const w = world();
  const a = w.ask('Citadel #1 (cara)') as { key: string };
  w.tick(1000);
  const b = w.ask('Citadel #2 (cara)') as { key: string; state: string };
  assert.equal(b.state, 'waiting');
  w.tick(1000);
  const again = new HeavyBook(w.deps);
  const c = again.ask({ who: 'Citadel #3 (cara)', what: 'node --test', ticket: 9, scheme: w.scheme, person: null }) as { key: string; state: string };
  assert.equal(c.state, 'waiting');
  again.end(a.key, 0);
  w.tick(1000);
  assert.equal(again.ask({ key: c.key, who: 'Citadel #3 (cara)', what: 'node --test', ticket: 9, scheme: w.scheme, person: null }).state, 'waiting', 'the room went to the job that asked first');
  assert.deepEqual(again.ask({ key: b.key, who: 'Citadel #2 (cara)', what: 'node --test', ticket: 9, scheme: w.scheme, person: null }), { state: 'placed', key: b.key });
  assert.equal(w.row(b.key).asked_at, NOW + 1000, 'its row keeps when it asked');
});

test('the sweep: a waiting job that stops asking leaves the line, a running one that stops renewing ends', () => {
  const w = world();
  const a = w.ask('Citadel #1 (cara)') as { key: string };
  const b = w.ask('Citadel #2 (cara)') as { key: string };
  w.tick(PERIGEE.goneMs);
  w.book.renew(a.key);
  w.book.sweep();
  assert.deepEqual([w.row(b.key).ended_at, w.row(b.key).outcome], [NOW + PERIGEE.goneMs, 'left']);
  assert.equal(w.row(a.key).ended_at, null, 'renewed, it runs on');
  const back = w.ask('Citadel #2 (cara)', b.key);
  assert.notEqual((back as { key: string }).key, b.key, 'asking again with its ended key starts a new row: the ended one no longer counts as open');
  w.tick(SCHED.leaseMs);
  w.book.sweep();
  assert.deepEqual([w.row(a.key).ended_at, w.row(a.key).outcome], [NOW + PERIGEE.goneMs + SCHED.leaseMs, null], 'ended, its outcome left to its history line');
});

test("a booked job's history line fills in its own row rather than booking a second", async () => {
  const w = world();
  const a = w.ask('Citadel #1 (cara)') as { key: string };
  const dir = mkdtempSync(join(tmpdir(), 'heavy-book-'));
  try {
    writeFileSync(join(dir, 'history'), `2026-11-29T19:00:00-0800\tCitadel #1 (cara)\tnode --test\there\t0\t60\t1\t-\t30\tnone\tk:${a.key}\n2026-11-29T19:01:00-0800\tCitadel #1 (cara)\tnode --test\there\t0\t60\t0\t-\t30\tnone\tk:not-ours\n`);
    await new BooksIngest(w.store, dir).run();
    const rows = w.store.schedJobs({ kind: 'build' });
    assert.equal(rows.length, 2, 'its own row, and the odd key booked as an unkeyed line');
    const r = w.row(a.key);
    assert.deepEqual([r.ended_at! - r.started_at!, r.outcome, r.cores], [60_000, 'exit 1', 0.5]);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
