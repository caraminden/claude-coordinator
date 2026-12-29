// Page reads while the readers are stalled on a swamped disk (#2003, src/front.ts): they wait for a reader, or fail in
// a way the page retries, and never run on the main thread, which would freeze every other request. The main thread's
// page reads are made slow here (citadel-test-main-read) and say so in the log: the tests count those lines. They don't time
// /api/health against the hold: a starved runner answers it that slowly with no page read on the main thread (#2165).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { bootServer, tempRoot, type Booted } from './helpers.ts';
import { until } from './wait.ts';

const tmp = tempRoot('reader-stall-');
after(() => tmp.teardown());
const root = tmp.dir;
mkdirSync(join(root, 'data'), { recursive: true });
const store = new Store(join(root, 'data', 'coordinator.db'));
const scheme = store.createProject('A', null);
const M = store.createTicket({ project_id: scheme.id, kind: 'ticket', title: 'One', permission_mode: 'default', created_by: 'Cara' });
const cwd = join(root, 'work', String(M.id));
mkdirSync(cwd, { recursive: true });
store.setTicketDir(M.id, cwd, null);
store.addEvent(M.id, 'note', { text: 'first' });
// More than the sockets between the main thread and a page hold.
const LONG = store.createTicket({ project_id: scheme.id, kind: 'ticket', title: 'Two', permission_mode: 'default', created_by: 'Cara' });
const long = store.addEvent(LONG.id, 'note', { text: 'x'.repeat(32 * 1024 * 1024) });
store.db.close();

// A reader is late after 1 s, replaced after 3 s, and a page read waits 4 s for one (2, 10 and 8 s live).
const KNOBS = { CITADEL_READER_ANSWER_MS: '1000', CITADEL_READER_STUCK_MS: '3000' };
const HELD = 2000;
const PAGE = `/api/tickets/${M.id}/events?citadel-test-main-read=${HELD}`;
type Got = { status: number; by: string | null; body: string };
const get = async (srv: Booted, path: string, signal?: AbortSignal): Promise<Got> => {
  const res = await fetch(srv.base + path, { headers: { Cookie: srv.cookie }, signal });
  return { status: res.status, by: res.headers.get('x-citadel-answered'), body: await res.text() };
};
const readersAnswer = async (srv: Booted, log: string) => {
  await until('both readers are up', () => readFileSync(join(root, log), 'utf8').split('Reader test hook: ready').length === 3);
  await until('a reader answers', async () => (await get(srv, PAGE)).by === 'reader');
};
/** Stall both readers for `ms`: two requests, which go to a reader each, both given up at once by the page that sent them. */
async function stall(srv: Booted, log: string, ms: number) {
  const gone = new AbortController();
  const sent = [1, 2].map((n) => get(srv, `/api/tickets/${M.id}/events?citadel-test-reader=stall-${ms}&n=${n}`, gone.signal).catch(() => null));
  await until('both readers are stalled', () => readFileSync(join(root, log), 'utf8').split('Reader test hook: stalled').length === 3);
  gone.abort();
  await Promise.all(sent);
}
/** Asks /api/health, a main-thread answer, until `done` settles: it answers throughout. */
async function healthAnswers(srv: Booted, done: Promise<unknown>) {
  let over = false;
  void done.finally(() => (over = true)).catch(() => {});
  while (!over) {
    assert.equal((await fetch(`${srv.base}/api/health`)).status, 200);
    // timing-ok: how often the main thread is asked, not a wait for anything
    await new Promise((r) => setTimeout(r, 50));
  }
}
/** How many page reads the main thread has run (server.ts says each on stderr, written to the log before it holds). */
const mainReads = (log: string) => readFileSync(join(root, log), 'utf8').split('Main test hook: holding a page read').length - 1;

test('with both readers stalled, page reads are answered by the readers started in their place, the main thread free throughout', { timeout: 90_000 }, async () => {
  const srv = await bootServer({ root, env: KNOBS, log: join(root, 'one.log') });
  try {
    await readersAnswer(srv, 'one.log');
    const before = mainReads('one.log');
    await stall(srv, 'one.log', 15_000);
    const t0 = Date.now();
    // As the page asks (public/base.js): again on a 503 that says so.
    const pages = Promise.all(
      [1, 2, 3].map(async () => {
        for (;;) {
          const got = await get(srv, PAGE);
          if (got.status !== 503) return got;
          assert.equal(JSON.parse(got.body).retry, true);
        }
      }),
    );
    await healthAnswers(srv, pages);
    for (const got of await pages) assert.deepEqual([got.status, got.by], [200, 'reader']);
    assert.equal(mainReads('one.log'), before, 'a page read ran on the main thread');
    // timing-ok: the stalled readers are stuck for 15 s, so these answers came from new ones
    assert.ok(Date.now() - t0 < 14_000, `pages took ${Date.now() - t0} ms`);
    // Each new one was ready before an old one went.
    await until('the stalled readers are gone', () => readFileSync(join(root, 'one.log'), 'utf8').split('Reader thread replaced').length === 3);
    const lines = readFileSync(join(root, 'one.log'), 'utf8').match(/Reader thread (started again|replaced)/g)!;
    assert.deepEqual(lines[0], 'Reader thread started again');
    assert.deepEqual(lines.slice().sort(), [...Array(2).fill('Reader thread replaced'), ...Array(2).fill('Reader thread started again')]);
  } finally {
    await srv.stop();
  }
});

// #2086 (Nov 25): both live readers were alive and answered nothing for 30 minutes; every page read was a 503 and the journal was empty.
test('readers that are alive but answer nothing are replaced, and the journal and the health log say what they waited on', { timeout: 90_000 }, async () => {
  // The tests share one database, and the one above leaves a reader-busy row when its new readers start slowly (#2165).
  const booted = Date.now();
  const srv = await bootServer({ root, env: KNOBS, log: join(root, 'wedge.log') });
  const log = () => readFileSync(join(root, 'wedge.log'), 'utf8');
  try {
    await readersAnswer(srv, 'wedge.log');
    const before = mainReads('wedge.log');
    const gone = new AbortController();
    const sent = [1, 2].map((n) => get(srv, `/api/tickets/${M.id}/events?citadel-test-reader=wedge&n=${n}`, gone.signal).catch(() => null));
    await until('both readers are wedged', () => log().split('Reader test hook: wedged').length === 3);
    const pages = Promise.all(
      [1, 2, 3].map(async () => {
        for (;;) {
          const got = await get(srv, PAGE);
          if (got.status !== 503) return got;
          assert.equal(JSON.parse(got.body).retry, true);
        }
      }),
    );
    await healthAnswers(srv, pages);
    for (const got of await pages) assert.deepEqual([got.status, got.by], [200, 'reader']);
    assert.equal(mainReads('wedge.log'), before, 'a page read ran on the main thread');
    gone.abort();
    await Promise.all(sent);
    await until('the wedged readers are gone', () => log().split('Reader thread replaced').length === 3);
    // Said once for the two of them, with the steps, the queue and each reader's unanswered asks.
    const said = log().match(/^.*Page reads: a reader thread is alive but hasn't answered.*$/gm) ?? [];
    assert.equal(said.length, 1, log());
    assert.match(said[0], /steps opened \d+, closed \d+, -?\d+ queued DB writes; readers' unanswered asks: \d/);
  } finally {
    await srv.stop();
  }
  const after = new Store(join(root, 'data', 'coordinator.db'));
  try {
    const rows = after.healthEventsSince(['reader-stuck', 'reader-busy'], booted);
    assert.equal(rows.filter((r) => r.kind === 'reader-stuck').length, 1);
    assert.match(rows.find((r) => r.kind === 'reader-stuck')!.detail, /replacing it once another is ready; \d+ page reads told to retry/);
    // The pages were told to retry meanwhile: that is recorded too, once.
    assert.equal(rows.filter((r) => r.kind === 'reader-busy').length, 1);
  } finally {
    after.db.close();
  }
});

test('with no reader to be had, a page read fails within its wait, saying to retry, and a reader that comes back answers again', { timeout: 90_000 }, async () => {
  const may = join(root, 'readers-may-start');
  writeFileSync(may, '');
  const srv = await bootServer({ root, env: { ...KNOBS, CITADEL_READER_BOOT_WAIT: may }, log: join(root, 'two.log') });
  try {
    await readersAnswer(srv, 'two.log');
    const before = mainReads('two.log');
    rmSync(may); // the ones started in their place don't get ready
    await stall(srv, 'two.log', 10_000);
    const first = get(srv, PAGE);
    // The tests' own client (bootServer's call) asks again on that answer, as the page does, so a read on a loaded
    // runner waits for a reader rather than failing its test (#2012).
    const asked = srv.call(PAGE);
    await healthAnswers(srv, first);
    const got = await first;
    assert.deepEqual([got.status, got.by], [503, 'front']);
    assert.equal(JSON.parse(got.body).retry, true);
    assert.equal(mainReads('two.log'), before, 'a page read ran on the main thread');
    // Slow, not stuck: the same readers answer once their disk does, neither thrown away.
    await until('a reader answers again', async () => (await get(srv, PAGE)).by === 'reader');
    assert.equal((await asked).status, 200, "the tests' client asked again until a reader answered");
    const log = readFileSync(join(root, 'two.log'), 'utf8');
    assert.match(log, /Reader thread silent for \d+ s: replacing it/);
    assert.doesNotMatch(log, /Reader thread (stopped|replaced|started again)/);
    assert.ok(!existsSync(may));
  } finally {
    writeFileSync(may, '');
    await srv.stop();
  }
});

test('a page read before the first reader is up waits for it past its usual wait, the main thread free throughout', { timeout: 90_000 }, async () => {
  const may = join(root, 'first-readers-may-start');
  const srv = await bootServer({ root, env: { ...KNOBS, CITADEL_READER_BOOT_WAIT: may }, log: join(root, 'four.log') });
  try {
    // Its reader, once up, takes 1.5 s over it: it has the whole wait from then, not what was left of the read's own.
    const before = mainReads('four.log');
    const first = get(srv, `${PAGE}&citadel-test-reader=stall-1500`);
    const sent = Date.now();
    const health = healthAnswers(srv, first);
    // timing-ok: past the 4 s a read waits for readers that have been up, where it got a 503
    await until('the usual wait to be over', () => Date.now() - sent > 5000);
    writeFileSync(may, '');
    const got = await first;
    assert.deepEqual([got.status, got.by], [200, 'reader']);
    await health;
    assert.equal(mainReads('four.log'), before, 'a page read ran on the main thread');
  } finally {
    writeFileSync(may, '');
    await srv.stop();
  }
});

test('while writes are backed up, page reads wait for them in a reader, the main thread free throughout', { timeout: 90_000 }, async () => {
  const srv = await bootServer({ root, env: { ...KNOBS, CITADEL_DB_WRITE_DELAY_MS: '300' }, log: join(root, 'three.log') });
  try {
    await readersAnswer(srv, 'three.log');
    const before = mainReads('three.log');
    const sent = srv.call(`/api/tickets/${M.id}/messages`, { text: 'read your writes' });
    let over = false;
    void sent.finally(() => (over = true));
    const seen: (string | null)[] = [];
    const reads = (async () => {
      while (!over) seen.push((await get(srv, PAGE)).by);
    })();
    await healthAnswers(srv, reads);
    assert.equal(mainReads('three.log'), before, 'a page read ran on the main thread');
    assert.equal((await sent).status, 202);
    assert.ok(seen.length > 0 && seen.every((by) => by === 'reader' || by === 'front'), seen.join());
    // The message's answer came once its writes ran (#1244): the next read has it.
    const next = await until('a reader answers', async () => {
      const got = await get(srv, PAGE);
      return got.by === 'reader' && got;
    });
    assert.match(next.body, /read your writes/);
  } finally {
    await srv.stop();
  }
});

// #3081: with every read a reader can't answer sent to the main thread at once, a page's worth of them held it for as long as they all took.
test("reads no reader can answer run on the main thread two at a time, the rest told to retry in their wait's time, and are counted", { timeout: 90_000 }, async () => {
  const booted = Date.now();
  const srv = await bootServer({ root, env: KNOBS, log: join(root, 'five.log') });
  const ASKED = 24;
  try {
    await readersAnswer(srv, 'five.log');
    const before = mainReads('five.log');
    // 12 s of the main thread's time, against the 4 s a read waits.
    const got = await Promise.all(Array.from({ length: ASKED }, (_, n) => get(srv, `/api/tickets/${M.id}/events?citadel-test-reader=main&citadel-test-main-read=500&n=${n}`)));
    const answered = got.filter((g) => g.status === 200);
    assert.ok(answered.length > 0 && answered.length < ASKED, `${answered.length} of ${ASKED} answered`);
    for (const g of got) if (g.status !== 200) assert.deepEqual([g.status, g.by, JSON.parse(g.body).retry], [503, 'front', true]);
    assert.equal((await fetch(`${srv.base}/api/health`)).status, 200);
    assert.equal(mainReads('five.log') - before, answered.length, 'a read told to retry ran all the same');
    // The pages go: the reads they left don't make room for more while the main thread still has them to run.
    const then = mainReads('five.log');
    const gone = new AbortController();
    const left = Array.from({ length: 20 }, (_, n) => get(srv, `/api/tickets/${M.id}/events?citadel-test-reader=main&citadel-test-main-read=500&n=${n}`, gone.signal).catch(() => null));
    await until('the main thread is at one', () => mainReads('five.log') > then);
    gone.abort();
    await Promise.all(left);
    assert.equal((await fetch(`${srv.base}/api/health`)).status, 200);
    await until('a read of the main thread is answered', async () => (await get(srv, `/api/tickets/${M.id}/events?citadel-test-reader=main`)).status === 200);
    assert.ok(mainReads('five.log') - then <= 2, `${mainReads('five.log') - then} ran`);
  } finally {
    await srv.stop();
  }
  const after = new Store(join(root, 'data', 'coordinator.db'));
  try {
    const rows = after.healthEventsSince(['reader-fallback'], booted);
    assert.match(rows.map((r) => r.detail).join(), /\d+ x \/api\/tickets\/N\/events \(a reader couldn't\)/);
  } finally {
    after.db.close();
  }
});

test("a page that goes halfway through the main thread's answer gives its place there back (#3081)", { timeout: 90_000 }, async () => {
  // A place is taken back from a read after 4 x this at the latest: well past the deadline below.
  const srv = await bootServer({ root, env: { CITADEL_READER_ANSWER_MS: '8000' }, log: join(root, 'seven.log') });
  try {
    await readersAnswer(srv, 'seven.log');
    for (const n of [1, 2]) {
      const gone = new AbortController();
      const res = await fetch(`${srv.base}/api/tickets/${LONG.id}/events/${long.id}?citadel-test-reader=main&n=${n}`, { headers: { Cookie: srv.cookie, 'Accept-Encoding': 'identity' }, signal: gone.signal });
      assert.equal(res.status, 200);
      gone.abort();
    }
    assert.equal((await get(srv, `/api/tickets/${M.id}/events?citadel-test-reader=main`, AbortSignal.timeout(20_000))).status, 200);
  } finally {
    await srv.stop();
  }
});

test('reads whose pages go while the readers are busy are not run after them (#3081)', { timeout: 90_000 }, async () => {
  const srv = await bootServer({ root, env: KNOBS, log: join(root, 'six.log') });
  const ran = () => readFileSync(join(root, 'six.log'), 'utf8').split('Reader test hook: slow').length - 1;
  const ASKED = 60;
  try {
    await readersAnswer(srv, 'six.log');
    const gone = new AbortController();
    const sent = Array.from({ length: ASKED }, (_, n) => get(srv, `/api/tickets/${M.id}/events?citadel-test-reader=slow&n=${n}`, gone.signal).catch(() => null));
    await until('the readers are busy', () => ran() >= 8);
    gone.abort();
    await Promise.all(sent);
    await until('a reader answers', async () => (await get(srv, PAGE)).by === 'reader');
    // Eight at a time, each for half a second: a few more may start before their pages go.
    assert.ok(ran() < ASKED / 2, `${ran()} of ${ASKED} ran`);
  } finally {
    await srv.stop();
  }
});
