// The one outbox (ADR 0021, #1385): the deliveries table and its dispatcher, proved on wake_at. A fake runner stands in
// for the real one here (sends are recorded, its lane runs a step at once); test/restart-anywhere.test.ts runs the kind on
// a real Runner, killed at each saved step.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, beforeEach, test } from 'node:test';
import { boxNews } from '../src/box-jobs.ts';
import { Store } from '../src/db.ts';
import { Outbox, type OutboxRunner, RETRY_MINUTES } from '../src/outbox.ts';
import { pacificTime, TimedWakes } from '../src/wake.ts';
import { testPins } from './helpers.ts';
import { writeOffThread } from '../src/db-writer.ts';
import { until } from './wait.ts';
testPins();

const root = mkdtempSync(join(tmpdir(), 'outbox-'));
after(() => rmSync(root, { recursive: true, force: true }));

const T0 = Date.UTC(2026, 10, 14, 20, 0); // 12:00 PST
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let store: Store;
let project: { id: number };
let n = 0;
let boxes: Outbox[] = [];
beforeEach(() => {
  store = new Store(join(root, `test${++n}.db`));
  project = store.createProject('P', null);
});
afterEach(() => {
  for (const b of boxes) b.stop();
  boxes = [];
});

const minion = () => {
  const id = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' }).id;
  store.updateTicket(id, { status: 'idle' });
  return id;
};

type Sent = { id: number; text: string; event: number };
/** A runner that records each send and hands back an event id. `holding`: the events its queues still hold (a restored
 * queue, a usage-limit wait); `stall` keeps lane steps from running (a minion's turn holds its lane); `failOn` throws on
 * a send whose text matches. */
function fakeRunner(firstEvent = 0) {
  let events = firstEvent;
  const r = {
    sent: [] as Sent[],
    holding: new Set<number>(),
    stall: false,
    failOn: null as RegExp | null,
    refuse: null as string | null,
    send(ticketId: number, _author: string, text: string) {
      if (r.failOn?.test(text)) throw new Error('send failed');
      const event = { id: ++events };
      r.sent.push({ id: ticketId, text, event: event.id });
      return { event };
    },
    holds: (_ticketId: number, eventId: number) => r.holding.has(eventId),
    unqueue: (_ticketId: number, eventId: number) => r.holding.delete(eventId),
    onLane(_id: number, _what: string, step: () => unknown) {
      return r.stall ? new Promise(() => {}) : Promise.resolve().then(step);
    },
    refuseTurn: () => r.refuse,
    /** Set: an idle minion's turn starts inside send, as the real runner's does, and reports its events. */
    starts: null as Outbox | null,
  };
  const send = r.send;
  r.send = (ticketId, author, text) => {
    const out = send(ticketId, author, text);
    if (!r.holding.has(out.event.id)) r.starts?.turnStarted(ticketId, [out.event.id]);
    return out;
  };
  return r;
}

/** A server: an outbox on the store with wake_at registered, at the clock `now`. */
function server(runner: ReturnType<typeof fakeRunner>, now: { t: number }) {
  const outbox = new Outbox(store, runner as unknown as OutboxRunner, { author: 'Citadel', now: () => now.t });
  boxes.push(outbox);
  const wakes = new TimedWakes(store, outbox);
  return { outbox, wakes };
}

const rows = (ticket: number) => store.listDeliveries({ kind: 'wake_at', to: ticket });

test('a server killed between sending and sent sends the wake again once, marked as a possible repeat', async () => {
  const id = minion();
  const now = { t: T0 };
  const first = fakeRunner();
  const a = server(first, now);
  await a.outbox.boot();
  const w = a.wakes.add(id, T0 + HOUR, 'check the deploy', `minion:${id}`);
  now.t += HOUR;
  await a.outbox.poke({ type: 'tick' });
  // Handed to the runner, but its turn hasn't started: in memory only, so the row stays sending.
  assert.equal(first.sent.length, 1);
  assert.equal(rows(id)[0].state, 'sending');
  a.outbox.stop(); // killed here

  // Killed again at once, before the minion's lane let the resend through: still sending, so the next boot marks it too.
  const stalled = fakeRunner();
  stalled.stall = true;
  const s = server(stalled, now);
  void s.outbox.boot();
  await new Promise((done) => setImmediate(done));
  assert.equal(stalled.sent.length, 0);
  s.outbox.stop();

  const second = fakeRunner(100);
  const b = server(second, now);
  await b.outbox.boot();
  assert.equal(second.sent.length, 1, 'sent again at boot');
  assert.match(second.sent[0].text, /check the deploy/);
  assert.match(second.sent[0].text, new RegExp(`may repeat delivery #${w.id}\\b`));
  b.outbox.turnStarted(id, [second.sent[0].event]);
  assert.equal(rows(id)[0].state, 'sent');
  b.outbox.stop();

  const third = fakeRunner();
  await server(third, now).outbox.boot();
  assert.equal(third.sent.length, 0, 'once sent, never again');
});

test('a wake missed while the server was down is sent at boot, saying how late', async () => {
  const id = minion();
  const now = { t: T0 };
  const a = server(fakeRunner(), now);
  await a.outbox.boot();
  a.wakes.add(id, T0 + HOUR, 'start the retire minion', `minion:${id}`);
  a.outbox.stop();
  now.t = T0 + HOUR + 2 * HOUR + 5 * 60_000; // down from before its time until 2 h 5 min after it
  const r = fakeRunner();
  await server(r, now).outbox.boot();
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].text, new RegExp(`Wake you set for ${pacificTime(T0 + HOUR)}`));
  assert.match(r.sent[0].text, /2 h 5 min late: the server was down when it came due/);
  assert.match(r.sent[0].text, /start the retire minion/);
});

test("a dismissed minion's wake is held: delivered on a reopen on day 2, dropped on day 4", async () => {
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  await outbox.boot();

  const kept = minion();
  wakes.add(kept, T0 + HOUR, 'kept for the reopen', `minion:${kept}`);
  const lost = minion();
  wakes.add(lost, T0 + HOUR, 'dropped after 3 days', `minion:${lost}`);
  for (const id of [kept, lost]) {
    store.updateTicket(id, { status: 'closed' });
    await outbox.poke({ type: 'closed', ticket: id });
  }
  now.t += HOUR;
  await outbox.poke({ type: 'tick' });
  assert.deepEqual(r.sent, [], 'nothing goes to a dismissed minion');
  assert.deepEqual([rows(kept)[0].state, rows(lost)[0].state], ['held', 'held']);

  now.t = T0 + 2 * DAY;
  store.updateTicket(kept, { status: 'idle' });
  await outbox.poke({ type: 'reopened', ticket: kept });
  assert.equal(r.sent.length, 1);
  assert.equal((r.sent as Sent[])[0].id, kept);
  assert.match((r.sent as Sent[])[0].text, /kept for the reopen/);
  assert.match((r.sent as Sent[])[0].text, /came due while this minion was dismissed/);

  now.t = T0 + 4 * DAY;
  await outbox.poke({ type: 'tick' });
  const [gone] = rows(lost);
  assert.equal(gone.state, 'dropped');
  assert.equal(gone.reason, 'minion dismissed');
  store.updateTicket(lost, { status: 'idle' });
  await outbox.poke({ type: 'reopened', ticket: lost });
  assert.equal(r.sent.length, 1, 'a dropped wake stays dropped');

  // Dismissed and reopened before its time: it says nothing about a dismissal when it comes due.
  const back = minion();
  wakes.add(back, now.t + DAY, 'after a short dismissal', `minion:${back}`);
  store.updateTicket(back, { status: 'closed' });
  await outbox.poke({ type: 'closed', ticket: back });
  store.updateTicket(back, { status: 'idle' });
  await outbox.poke({ type: 'reopened', ticket: back });
  now.t += DAY;
  await outbox.poke({ type: 'tick' });
  assert.equal((r.sent as Sent[]).at(-1)!.id, back);
  assert.doesNotMatch((r.sent as Sent[]).at(-1)!.text, /dismissed/);
});

test('a far-off wake outlives a dismissal until 3 days past its own time', async () => {
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  await outbox.boot();
  const back = minion();
  wakes.add(back, T0 + 10 * DAY, 'reopened on day 5', `minion:${back}`);
  const gone = minion();
  wakes.add(gone, T0 + 10 * DAY, 'never reopened', `minion:${gone}`);
  for (const id of [back, gone]) {
    store.updateTicket(id, { status: 'closed' });
    await outbox.poke({ type: 'closed', ticket: id });
  }
  now.t = T0 + 5 * DAY;
  await outbox.poke({ type: 'tick' });
  assert.deepEqual([rows(back)[0].state, rows(gone)[0].state], ['held', 'held'], 'not dropped 3 days after the dismissal');
  store.updateTicket(back, { status: 'idle' });
  await outbox.poke({ type: 'reopened', ticket: back });
  assert.deepEqual(r.sent, [], 'it waits for its own time');
  now.t = T0 + 10 * DAY;
  await outbox.poke({ type: 'tick' });
  assert.equal(r.sent.length, 1);
  assert.equal((r.sent as Sent[])[0].id, back);
  assert.doesNotMatch((r.sent as Sent[])[0].text, /dismissed/);
  now.t = T0 + 12 * DAY;
  await outbox.poke({ type: 'tick' });
  assert.equal(rows(gone)[0].state, 'held', 'still held 2 days past its time');
  now.t = T0 + 13 * DAY + 1;
  await outbox.poke({ type: 'tick' });
  assert.equal(rows(gone)[0].state, 'dropped');
});

test("a send that fails is retried 1, 5, 30, 120 and 360 minutes on, then fails and wakes the setter's Taskmaster", async () => {
  const id = minion();
  const tm = store.createTicket({ project_id: project.id, title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara', kind: 'coordinator' }).id;
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  await outbox.boot();
  wakes.add(id, T0 + HOUR, 'retry me', `minion:${id}`);
  r.refuse = 'No Claude login';
  now.t += HOUR;
  await outbox.poke({ type: 'tick' });
  for (const m of RETRY_MINUTES) {
    const [row] = rows(id);
    assert.equal(row.state, 'waiting');
    assert.equal(row.due, now.t + m * 60_000);
    assert.ok(row.met_at, 'its time came: retried by due alone');
    now.t = row.due!;
    await outbox.poke({ type: 'tick' });
  }
  const [row] = rows(id);
  assert.equal(row.state, 'failed');
  assert.match(row.last_error ?? '', /No Claude login/);
  assert.equal(r.sent.length, 1, 'only the Taskmaster heard');
  assert.equal(r.sent[0].id, tm);
  assert.match(r.sent[0].text, /retry me/);
});

test('a handed wake the runner still holds (a usage-limit wait) is never sent twice, across restarts; one it dropped is retried, unmarked', async () => {
  const id = minion();
  const now = { t: T0 };
  const a = fakeRunner();
  const first = server(a, now);
  await first.outbox.boot();
  first.wakes.add(id, T0 + HOUR, 'held by the limit', `minion:${id}`);
  now.t += HOUR;
  await first.outbox.poke({ type: 'tick' });
  const event = a.sent[0].event;
  a.holding.add(event); // saved in limit-resumes until the limit resets
  assert.equal(rows(id)[0].event_id, event, 'the event is saved on the row');
  for (let i = 0; i < 3; i++) {
    now.t += 10 * 60_000;
    await first.outbox.poke({ type: 'tick' });
  }
  assert.equal(a.sent.length, 1, 'rechecked, not resent');
  first.outbox.stop();
  for (let boot = 0; boot < 3; boot++) {
    const r = fakeRunner(100);
    r.holding.add(event); // recover() restored it
    await server(r, now).outbox.boot();
    assert.equal(r.sent.length, 0, `restart ${boot + 1}: the runner still holds it`);
    now.t += HOUR;
  }
  const last = fakeRunner(100);
  last.holding.add(event);
  const c = server(last, now);
  await c.outbox.boot();
  c.outbox.turnStarted(id, [event]); // the limit reset and its turn started
  assert.equal(rows(id)[0].state, 'sent');

  // The runner dropped one (its turn was refused when it came to run): retried after the check, without a repeat line.
  c.wakes.add(id, now.t + HOUR, 'dropped by the runner', `minion:${id}`);
  now.t += HOUR;
  await c.outbox.poke({ type: 'tick' });
  assert.equal(last.sent.length, 1);
  now.t += 5 * 60_000;
  await c.outbox.poke({ type: 'tick' });
  const [, row] = rows(id);
  assert.equal(row.state, 'waiting');
  assert.equal(row.attempts, 1);
  now.t = row.due!;
  await c.outbox.poke({ type: 'tick' });
  assert.equal(last.sent.length, 2);
  assert.match(last.sent[1].text, new RegExp(`\\(delivery #${row.id}\\)$`));
});

test('a wake its runner refused and that is then cancelled is taken back there too, so no later turn reads it (#3092)', async () => {
  const id = minion();
  const now = { t: T0 };
  const r = fakeRunner();
  const a = server(r, now);
  await a.outbox.boot();
  a.wakes.add(id, T0 + HOUR, 'check the deploy', `minion:${id}`);
  now.t += HOUR;
  await a.outbox.poke({ type: 'tick' });
  now.t += HOUR;
  await a.outbox.poke({ type: 'tick' }); // the runner no longer holds it: refused at its turn's start
  assert.equal(rows(id)[0].state, 'waiting');
  r.holding.add(r.sent[0].event);
  assert.equal(a.outbox.cancel(rows(id)[0].id), true);
  assert.equal(r.holding.size, 0);
});

test('a send that throws retries only its own row; the others in the batch stay handed', async () => {
  const id = minion();
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  await outbox.boot();
  wakes.add(id, T0 + HOUR, 'goes', `minion:${id}`);
  wakes.add(id, T0 + HOUR, 'throws', `minion:${id}`);
  r.failOn = /throws/;
  now.t += HOUR;
  await outbox.poke({ type: 'tick' });
  const [ok, bad] = rows(id);
  assert.deepEqual([ok.state, ok.event_id], ['sending', r.sent[0].event]);
  assert.deepEqual([bad.state, bad.attempts, bad.last_error], ['waiting', 1, 'send failed']);
});

test('the old timed-wakes key moves into the table on boot in one go, keeping ids; one turning up later moves too', async () => {
  const a = minion();
  const b = minion();
  store.updateTicket(b, { status: 'closed' });
  const old = [
    { id: 3, ticket: a, at: T0 + HOUR, note: 'one', setBy: 'Minion' },
    { id: 7, ticket: a, at: T0 + 2 * HOUR, note: 'two', setBy: 'Minion' },
    { id: 4, ticket: b, at: T0 + HOUR, note: 'closed one', setBy: 'Minion' },
  ];
  store.setSetting('timed-wakes', old);
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  await outbox.boot();
  assert.equal(store.getSetting('timed-wakes'), null, 'the old key is emptied');
  assert.deepEqual(
    wakes.list(a).map((w) => [w.id, w.note, w.at]),
    [
      [3, 'one', T0 + HOUR],
      [7, 'two', T0 + 2 * HOUR],
    ],
  );
  assert.equal(rows(b)[0].state, 'held', "a closed minion's migrated wake is held, not dropped");
  assert.ok(rows(a).every((d) => d.origin?.startsWith('timed-wakes:')));
  // An older release after a rollback writes the old key again: the next poke moves it, once.
  store.setSetting('timed-wakes', [{ id: 1, ticket: a, at: T0 + 3 * HOUR, note: 'from the rollback', setBy: 'Minion' }]);
  await outbox.poke({ type: 'tick' });
  await outbox.poke({ type: 'tick' });
  assert.equal(store.getSetting('timed-wakes'), null);
  const later = wakes.list(a).find((w) => w.note === 'from the rollback')!;
  assert.ok(later.id > 7, 'an id the table already used is not reused');
  assert.equal(wakes.list(a).length, 3);
});

test('limits still hold, cancel works only in its own chat, and sent rows are pruned after a day', async () => {
  const a = minion();
  const b = minion();
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  await outbox.boot();
  assert.throws(() => wakes.add(a, T0 - 1, 'x', 'm'), /already past/);
  assert.throws(() => wakes.add(a, T0 + 91 * DAY, 'x', 'm'), /90 days/);
  assert.throws(() => wakes.add(a, NaN, 'x', 'm'), /not a time/);
  for (let i = 0; i < 20; i++) wakes.add(a, T0 + 1000 + i, 'x', 'm');
  assert.throws(() => wakes.add(a, T0 + 5000, 'x', 'm'), /20 wakes/);
  const w = wakes.add(b, T0 + HOUR, 'mine', 'm');
  assert.equal(wakes.cancel(a, w.id), false);
  assert.equal(wakes.cancel(b, w.id), true);
  assert.equal(wakes.cancel(b, w.id), false);
  assert.equal(wakes.list(b).length, 0);
  now.t += 10_000;
  await outbox.poke({ type: 'tick' });
  assert.equal(r.sent.length, 20);
  outbox.turnStarted(
    a,
    r.sent.map((m) => m.event),
  );
  assert.equal(wakes.list(a).length, 0);
  now.t += DAY + 1;
  await outbox.poke({ type: 'tick' });
  assert.equal(rows(a).length, 0, 'sent rows go after a day');
  assert.equal(rows(b)[0].state, 'dropped', 'a cancelled row stays, greyed, for 7 days');
  now.t += 7 * DAY;
  await outbox.poke({ type: 'tick' });
  assert.equal(rows(b).length, 0);
});

test('a wake whose turn starts inside the send is marked sent at once and never sent again (#1385 follow-up)', async () => {
  const id = minion();
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  r.starts = outbox;
  await outbox.boot();
  const w = wakes.add(id, T0 + HOUR, 'once only', `minion:${id}`);
  now.t = T0 + HOUR;
  await outbox.poke({ type: 'tick' });
  assert.equal(r.sent.length, 1);
  assert.equal(store.getDelivery(w.id)!.state, 'sent');
  for (const m of [6, 30, 120, 400]) {
    now.t = T0 + HOUR + m * 60_000;
    await outbox.poke({ type: 'tick' });
  }
  assert.equal(r.sent.length, 1, 'the 5-minute check never sends it again');
});

test('a wake handed to a busy minion is off the list, as cancel says', async () => {
  const id = minion();
  const now = { t: T0 };
  const r = fakeRunner();
  const { outbox, wakes } = server(r, now);
  await outbox.boot();
  const w = wakes.add(id, T0 + HOUR, 'queued behind a turn', `minion:${id}`);
  r.holding.add(1); // the first event: queued behind the minion's running turn
  now.t = T0 + HOUR;
  await outbox.poke({ type: 'tick' });
  assert.equal(store.getDelivery(w.id)!.state, 'sending');
  assert.equal(wakes.cancel(id, w.id), false);
  assert.deepEqual(wakes.list(id), [], 'the list shows only what cancel can still stop');
});

test('rows left sending or retried whose turn already ran are marked sent, not sent again, at boot', async () => {
  const id = minion();
  const now = { t: T0 };
  const first = fakeRunner();
  const a = server(first, now);
  await a.outbox.boot();
  const w = a.wakes.add(id, T0 + HOUR, 'already read', `minion:${id}`);
  const posted = store.addEvent(id, 'user_message', { author: 'Citadel', text: 'Wake you set' }).id;
  store.updateDelivery(w.id, { state: 'sending', event_id: posted, attempts: 1, due: T0 + HOUR + 5 * 60_000 }, undefined, T0 + HOUR);
  const retried = a.wakes.add(id, T0 + HOUR, 'already read, then retried', `minion:${id}`);
  const posted2 = store.addEvent(id, 'user_message', { author: 'Citadel', text: 'Wake you set' }).id;
  store.updateDelivery(retried.id, { state: 'waiting', event_id: posted2, attempts: 2, due: T0 + HOUR + 6 * 60_000 }, undefined, T0 + HOUR);
  store.addEvent(id, 'claude', { type: 'system', subtype: 'init' });
  a.outbox.stop();

  now.t = T0 + 2 * HOUR;
  const second = fakeRunner();
  const b = server(second, now);
  await b.outbox.boot();
  assert.deepEqual(second.sent, [], 'their turn ran: no repeat');
  assert.equal(store.getDelivery(w.id)!.state, 'sent');
  assert.equal(store.getDelivery(retried.id)!.state, 'sent', 'a row the bug put back on the retry ladder too');
});

test('a row left sending behind a turn that was already running is sent again, marked, not taken as read', async () => {
  const id = minion();
  const now = { t: T0 };
  const first = fakeRunner();
  const a = server(first, now);
  await a.outbox.boot();
  const w = a.wakes.add(id, T0 + HOUR, 'queued behind a turn', `minion:${id}`);
  store.addEvent(id, 'claude', { type: 'system', subtype: 'init' });
  const posted = store.addEvent(id, 'user_message', { author: 'Citadel', text: 'Wake you set' }).id;
  store.addEvent(id, 'claude', { type: 'assistant' }); // the running turn's output, after the post
  store.updateDelivery(w.id, { state: 'sending', event_id: posted, attempts: 1, due: T0 + HOUR + 5 * 60_000 }, undefined, T0 + HOUR);
  a.outbox.stop();

  now.t = T0 + 2 * HOUR;
  const second = fakeRunner();
  const b = server(second, now);
  await b.outbox.boot();
  assert.equal(second.sent.length, 1);
  assert.match(second.sent[0].text, /may repeat delivery/);
});

test('a retried wake sent after a restart does not claim the server was down when it came due', async () => {
  const id = minion();
  const now = { t: T0 };
  const a = server(fakeRunner(), now);
  await a.outbox.boot();
  const w = a.wakes.add(id, T0 + HOUR, 'retried', `minion:${id}`);
  store.updateDelivery(w.id, { state: 'waiting', attempts: 3, due: T0 + 2 * HOUR }, undefined, T0 + HOUR);
  a.outbox.stop();
  now.t = T0 + 3 * HOUR;
  const second = fakeRunner();
  const b = server(second, now);
  await b.outbox.boot();
  assert.equal(second.sent.length, 1);
  assert.doesNotMatch(second.sent[0].text, /server was down/);
});

test("a row handed to an idle minion waiting for room or a usage limit is withdrawn from the runner's queue, and not sent again; one a turn has is left (#3063)", async () => {
  const r = fakeRunner();
  const { outbox } = server(r, { t: T0 });
  const news = boxNews(store, outbox);
  await outbox.boot();
  const id = minion();
  r.holding.add(1);
  news.tell(id, 'started', '1:ab', true);
  await outbox.poke({ type: 'tick' });
  news.tell(id, 'other started', '1:cd', true);
  await outbox.poke({ type: 'tick' });
  assert.deepEqual(
    r.sent.map((s) => s.event),
    [1, 2],
  );
  news.tell(id, 'ended', '1:ab');
  await outbox.poke({ type: 'tick' });
  assert.equal(r.holding.size, 0, 'the start left the queue');
  news.drop(id, '1:cd', false);
  const rows = store.listDeliveries({ kind: 'box_job' });
  assert.deepEqual(
    rows.map((d) => d.state),
    ['dropped', 'sending', 'sending'],
  );
  assert.equal(r.sent.length, 3);
});

test('news taken back while an earlier kind in the same pass is still delivering is not sent after it (#3063)', async () => {
  const r = fakeRunner();
  const { outbox } = server(r, { t: T0 });
  const slow = Promise.withResolvers<void>();
  let began = false;
  outbox.register({
    kind: 'file_wake',
    deliver: async (rows) => {
      began = true;
      await slow.promise;
      return rows.map(() => ({ state: 'accepted' }));
    },
  });
  const news = boxNews(store, outbox);
  await outbox.boot();
  const id = minion();
  r.stall = true; // both rows wait for the minion's turn, then go in one pass
  outbox.add({ project_id: project.id, kind: 'file_wake', to_kind: 'minion', to_id: id, when_kind: 'at', when_arg: '', due: T0, payload: { reason: '' }, set_by: 'server' });
  news.tell(id, 'started', '1:ab', true);
  r.stall = false;
  const pass = outbox.poke({ type: 'tick' });
  await until('the earlier kind to be delivering', () => began);
  news.tell(id, 'ended', '1:ab');
  slow.resolve();
  await pass;
  await outbox.poke({ type: 'tick' });
  assert.deepEqual(
    r.sent.map((s) => s.text.split('\n')[0]),
    ['ended'],
  );
});

test("a message goes out only once its claim is on disk, off the server's thread; a claim the disk refuses is not sent (#3080)", async () => {
  const id = minion();
  const w = writeOffThread(store, { delayMs: 60 })!;
  try {
    const r = fakeRunner();
    const file = new DatabaseSync(store.db.location()!);
    const saved = () => (file.prepare('SELECT state FROM deliveries ORDER BY id').all() as { state: string }[]).map((d) => d.state);
    const atSend: string[][] = [];
    const send = r.send;
    r.send = (...a) => (atSend.push(saved()), send(...a));
    const now = { t: T0 };
    const { outbox, wakes } = server(r, now);
    await outbox.boot();
    const waited = w.waited();
    wakes.add(id, T0 + HOUR, 'one', 'cara');
    now.t += HOUR;
    void outbox.poke({ type: 'tick' });
    await until('it is sent', () => r.sent.length === 1);
    assert.deepEqual(atSend, [['sending']]);
    assert.equal(w.waited(), waited, 'the thread waited for none of it');
    await until('all of it is written', () => !w.queued());
    file.exec("CREATE TRIGGER refuse BEFORE UPDATE ON deliveries WHEN NEW.state = 'sending' AND OLD.state = 'waiting' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    wakes.add(id, now.t + HOUR, 'two', 'cara');
    now.t += HOUR;
    await outbox.poke({ type: 'tick' });
    await until('its claim is refused', () => store.healthCount('db-write-error', 0, Date.now() + 1000).count > 0 && !w.queued());
    assert.equal(r.sent.length, 1, 'not sent');
    assert.equal(saved().at(-1), 'waiting', 'and still waiting for the next pass');
    file.close();
  } finally {
    await w.stop();
  }
});

test('a claim still not on disk after the 30 s wait holds its message back until it is (#3080)', async () => {
  const id = minion();
  const r = fakeRunner();
  const now = { t: T0 };
  const { outbox, wakes } = server(r, now);
  await outbox.boot();
  wakes.add(id, T0 + HOUR, 'one', 'cara');
  now.t += HOUR;
  // The disk is stuck for two waits of 30 s, then takes the claim.
  let waits = 0;
  store.allWritten = () => (++waits > 4 ? null : Promise.resolve(waits > 3).then((ok) => (assert.equal(r.sent.length, 0, 'not sent yet'), ok)));
  void outbox.poke({ type: 'tick' });
  await until('it is sent', () => r.sent.length === 1);
  assert.ok(waits > 3, `after every wait: ${waits}`);
});
