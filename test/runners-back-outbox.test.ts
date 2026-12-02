// wake_when_runners_back on the one outbox (ADR 0021, step 4, #1390): a wait is a row (kind runners_back), met by the
// ci-health poll, sent and retried by the outbox, held for a dismissed minion, and moved from the old key at boot.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { CiHealth, type CiHealthDeps } from '../src/ci-health.ts';
import { addRunnerWaiter, registerRunnersBack, RUNNER_WAITERS, runnerWaiters } from '../src/runners-back.ts';
import { type Project, Store } from '../src/db.ts';
import { Outbox, type OutboxRunner } from '../src/outbox.ts';
import { testPins } from './helpers.ts';
import { fake } from './typed.ts';
import { deliveriesOf } from '../src/outbox.ts';
testPins();

const root = mkdtempSync(join(tmpdir(), 'rb-outbox-'));
after(() => rmSync(root, { recursive: true, force: true }));
const T0 = Date.UTC(2026, 10, 14, 20, 0);
const now = { t: T0 };
let store: Store;
let project: Project;
let k = 0;
let boxes: Outbox[] = [];
beforeEach(() => {
  now.t = T0;
  store = new Store(join(root, `test${++k}.db`));
  project = store.getProject(store.createProject('Peek Auras', null).id)!;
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
function world() {
  // The runner pool's machines that can take the scheme's jobs now.
  const able = { now: [] as string[] };
  const pool: CiHealthDeps['pool'] = (p) => (p.id === project.id ? able.now : null);
  const sent: { id: number; text: string }[] = [];
  let events = 0;
  const runner = {
    send: (id: number, _a: string, text: string) => (sent.push({ id, text }), { event: { id: ++events } }),
    holds: () => false,
    onLane: (_id: number, _w: string, step: () => unknown) => Promise.resolve().then(step),
    leaveMail: () => {},
  };
  const outbox = new Outbox(store, runner as unknown as OutboxRunner, { author: 'Citadel', now: () => now.t });
  boxes.push(outbox);
  registerRunnersBack(store, outbox);
  const health = new CiHealth(store, fake<CiHealthDeps>({ outbox, pool }));
  return { sent, outbox, health, able };
}

test("a wait set while no machine can take the scheme's jobs fires on the poll after one can, naming it", async () => {
  const w = world();
  await w.outbox.boot();
  const id = minion();
  addRunnerWaiter(store, id, 'run tools/land.sh again.', w.outbox);
  w.health.wakeParked(project);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 0, 'no machine can take its jobs: it stays sealed');
  now.t += 5 * 60_000;
  w.able.now = ['cara-desktop'];
  w.health.wakeParked(project);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /^Peek Auras's CI can run again: cara-desktop can take its jobs now: run tools\/land\.sh again\. If land seals/);
  w.health.wakeParked(project);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 1, 'once');
});

test('a dismissed minion keeps its wait for 3 days, and hears it after a reopen', async () => {
  const w = world();
  await w.outbox.boot();
  const id = minion();
  addRunnerWaiter(store, id, 'go.', w.outbox);
  store.updateTicket(id, { status: 'closed' });
  w.able.now = ['cara-desktop'];
  w.health.wakeParked(project);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 0);
  assert.equal(store.listDeliveries({ kind: 'runners_back' })[0].state, 'held');
  store.updateTicket(id, { status: 'idle' });
  await w.outbox.poke({ type: 'reopened', ticket: id });
  w.health.wakeParked(project);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 1);
});

test('saved waits move into the table at boot in one go, none dropped, and the key is emptied', async () => {
  const a = minion();
  const b = minion();
  store.setSetting(RUNNER_WAITERS, [
    { ticket: a, reason: 'one.' },
    { ticket: b, reason: 'two.' },
  ]);
  const w = world();
  await w.outbox.boot();
  assert.deepEqual(
    deliveriesOf(store, 'runners_back').map((r) => [r.to_id, r.payload.reason, r.when_kind]),
    [
      [a, 'one.', 'runners'],
      [b, 'two.', 'runners'],
    ],
  );
  assert.deepEqual(runnerWaiters(store), []);
  await w.outbox.poke({ type: 'tick' }); // a second pass moves nothing twice
  assert.equal(store.listDeliveries({ kind: 'runners_back' }).length, 2);
  w.able.now = ['cara-desktop'];
  w.health.wakeParked(project);
  await w.outbox.poke({ type: 'tick' });
  assert.deepEqual(
    w.sent.map((s) => s.id),
    [a, b],
  );
});

// #2350: Peek's ships were woken into runners that showed online but took jobs and ran nothing, four or five times each.
const job = (labels: string[], completed: number, conclusion = 'success') => ({
  id: completed,
  run_id: 1,
  name: 'build',
  status: 'completed',
  conclusion,
  created_at: new Date(completed - 60_000).toISOString(),
  started_at: new Date(completed - 60_000).toISOString(),
  completed_at: new Date(completed).toISOString(),
  runner_name: 'DESKTOP',
  labels,
});

test('a seal on starved runners wakes once a job has finished on them since it, not on a machine able alone', async () => {
  const w = world();
  w.able.now = ['cara-desktop'];
  await w.outbox.boot();
  const id = minion();
  const sealed = now.t;
  addRunnerWaiter(store, id, 'run tools/land.sh again.', w.outbox, sealed);
  now.t += 5 * 60_000;
  // A machine able, a job of theirs that finished before the seal, one on GitHub's own runners since, and one cancelled: none counts.
  w.health.wakeParked(project, [job(['peek-auras-ci'], sealed - 60_000), job(['ubuntu-latest'], sealed + 60_000), job(['peek-auras-ci'], sealed + 60_000, 'cancelled')]);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 0, 'a machine able alone wakes nobody');
  w.health.wakeParked(project, [job(['peek-auras-ci'], sealed + 2 * 60_000)]);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /^Peek Auras's CI can run again: cara-desktop can take its jobs now: run tools\/land\.sh again\./);
});

test('a seal on starved runners with no job finished since never wakes on a machine able alone, a day on either', async () => {
  const w = world();
  w.able.now = ['cara-desktop'];
  await w.outbox.boot();
  addRunnerWaiter(store, minion(), 'run tools/land.sh again.', w.outbox, now.t);
  now.t += 24 * 3600_000;
  w.health.wakeParked(project, []);
  await w.outbox.poke({ type: 'tick' });
  assert.equal(w.sent.length, 0, 'its problem tells people instead');
});
