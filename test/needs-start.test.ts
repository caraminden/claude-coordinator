import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import type { Has, RunnerNeeds } from '../src/machine-needs.ts';
import { DROP, KEEP, RUN_ANYWAY, SETTLE_MS } from '../src/needs-wait.ts';
import { Runner } from '../src/runner.ts';
import { fakeClaude, stopTurns, testPins } from './helpers.ts';
import { until } from './wait.ts';
testPins();

const root = mkdtempSync(join(tmpdir(), 'needs-start-'));
after(async () => {
  await stopTurns(root);
  rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');

// Machine needs N1 (specs/machine-needs.md section 5): a need that went missing since the place last answered stops
// the start in the turn's own box, before any model call. The place's answer is corrected and the turn goes back in
// line, where it now waits for a place that has it.
const log = join(root, 'claude.log');
const fake = fakeClaude(root, { log: { path: log } });

test('a need missing at turn start: no Claude starts, the place is corrected, and the turn waits in line saying why', async () => {
  const store = new Store(join(root, 'test.db'));
  const project = store.createProject('P', null);
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  const need = 'zig-not-on-any-path';
  let home: Has | null = null;
  const missed: unknown[] = [];
  let missedAt: number | null = null;
  const needs: RunnerNeeds = {
    of: () => [need],
    atPerigee: () => [need],
    own: () => [need],
    home: () => ({ box: 'host', has: home }),
    has: () => null,
    windows: () => false,
    missed: (at, missing) => {
      missedAt ??= Date.now();
      missed.push({ at, missing });
      home = { ...home, ...Object.fromEntries(missing.map((n) => [n, { ok: false, at: Date.now() }])) };
    },
    changed: () => {},
  };
  runner.needs = needs;
  runner.send(t.id, 'Cara', 'build it');
  await until('the start check to correct perigee', () => missed.length > 0);
  assert.deepEqual(missed, [{ at: { box: 'host' }, missing: [need] }], "perigee's host box, the one it was placed in");
  await until('the turn to be back in line', () => !runner.isRunning(t.id) && runner.turnLine.has(t.id));
  assert.equal(existsSync(log), false, 'no Claude process started');
  assert.ok(runner.turnLine.wait(t.id)!.since < missedAt!, 'it keeps the place it asked from, not a fresh one at the back');
  assert.equal(runner.turnLine.wait(t.id)?.held, `perigee: it has no ${need}, which this minion needs; it waits for a machine that has it`);
  const notes = store.eventsOfKinds(t.id, ['note']).map((e) => JSON.parse(e.data).text as string);
  assert.ok(
    notes.some((n) => n.startsWith(`Its turn didn't start on perigee: ${need} is missing there now`)),
    notes.join('\n'),
  );
  assert.notEqual(store.getTicket(t.id)!.status, 'error', 'a miss is no failure');
  // Once perigee has it again (installed, then answered at a refresh), the same turn runs there.
  home = { [need]: { ok: true, at: Date.now() } };
  runner.needs = { ...needs, atPerigee: () => [], of: () => [] };
  runner.turnLine.pump();
  await until('the turn to run once perigee has it', () => existsSync(log));
  await until('the turn to end', () => !runner.isRunning(t.id) && store.getTicket(t.id)!.status !== 'running');
});

// Machine needs N3: when no place has it, its line shows blocked and its owner is asked; Run this turn at perigee
// anyway starts that turn there with no start check, and the line clears.
test('none at all: blocked, a card; Run anyway starts the turn at perigee without the check', async () => {
  const store = new Store(join(root, 'n3.db'));
  const project = store.createProject('P', null);
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  const dir = join(root, 'n3');
  mkdirSync(dir);
  const ran = join(dir, 'claude.log');
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    fakeClaude(dir, { log: { path: ran } }),
  );
  let clock = Date.now();
  runner.now = () => clock;
  const need = 'zig-not-on-any-path';
  const cards: { id: number; labels: string[] }[] = [];
  const told: string[] = [];
  runner.onNeedsCard = (id, card) => {
    cards.push({ id, labels: card.options.map((o) => o.label) });
    return 'c1';
  };
  runner.onNeedsTell = (_id, text) => void told.push(text);
  runner.needs = {
    of: () => [need],
    atPerigee: () => [need],
    own: () => [need],
    home: () => ({ box: 'host', has: { [need]: { ok: false, at: clock } } }),
    has: () => null,
    windows: () => false,
    missed: () => {},
    changed: () => {},
  };
  runner.send(t.id, 'Cara', 'build it');
  await until('the turn to wait in line', () => runner.turnLine.has(t.id));
  const calm = { cpu: 5, mem: 0, io: 0, starved: false, why: '' };
  runner.turnLine.tick(calm);
  assert.deepEqual([runner.view(store.getTicket(t.id)!).state, runner.view(store.getTicket(t.id)!).note], ['blocked', `waits: no machine has ${need}`]);
  assert.equal(runner.turnLine.wait(t.id)?.held, `perigee: it has no ${need}, which this minion needs; no machine has ${need} either, so it waits until one does`);
  clock += SETTLE_MS;
  runner.turnLine.tick(calm);
  runner.turnLine.tick(calm);
  assert.deepEqual(cards, [{ id: t.id, labels: [RUN_ANYWAY, KEEP, DROP] }]);
  assert.equal(told.length, 1, 'its Taskmaster, once');
  assert.equal(runner.needsWait.answer(t.id, 'c1', RUN_ANYWAY), true);
  await until('the turn to run at perigee', () => existsSync(ran));
  await until('the turn to end', () => !runner.isRunning(t.id) && store.getTicket(t.id)!.status !== 'running');
  assert.notEqual(runner.view(store.getTicket(t.id)!).state, 'blocked');
});

test('none at all, then a place says yes: the line clears and the turn places by itself', async () => {
  const store = new Store(join(root, 'n3-yes.db'));
  const project = store.createProject('P', null);
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  const dir = join(root, 'n3-yes');
  mkdirSync(dir);
  const ran = join(dir, 'claude.log');
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    fakeClaude(dir, { log: { path: ran } }),
  );
  // One the box has, so the real turn-start check passes once perigee's answer says so.
  const need = 'sh';
  let ok = false;
  runner.needs = {
    of: () => [need],
    atPerigee: () => [need],
    own: () => [need],
    home: () => ({ box: 'host', has: { [need]: { ok, at: Date.now() } } }),
    has: () => null,
    windows: () => false,
    missed: () => {},
    changed: () => {},
  };
  runner.send(t.id, 'Cara', 'build it');
  await until('the turn to wait in line', () => runner.turnLine.has(t.id));
  const calm = { cpu: 5, mem: 0, io: 0, starved: false, why: '' };
  runner.turnLine.tick(calm);
  assert.equal(runner.view(store.getTicket(t.id)!).state, 'blocked');
  // Installed, and answered at a refresh.
  ok = true;
  runner.turnLine.tick(calm);
  await until('the turn to run at perigee', () => existsSync(ran));
  assert.equal(runner.needsWait.note(t.id), null);
  await until('the turn to end', () => !runner.isRunning(t.id) && store.getTicket(t.id)!.status !== 'running');
});

test("the runner says a PC's folder is there only for a minion set to run on it, on its owner's ask", () => {
  const store = new Store(join(root, 'reach.db'));
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const project = store.createProject('P', null);
  const m = store.createMachine('josh-desktop', 'h', 'Josh', josh.id);
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Josh' });
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  assert.match(runner.sealedAt(m.id, t.id, josh.id)!, /set Runs on to it/, 'not marked');
  runner.runsOn.set(t.id, { machine: m.id, name: m.name }, 'Josh');
  assert.equal(runner.sealedAt(m.id, t.id, josh.id), null);
  assert.match(runner.sealedAt(m.id, t.id, cara.id)!, /its owner has to ask/, "another person's turn: it is set to run there already");
  runner.queue.put(t.id, { author: 'Cara', text: 'hi', images: [], asker: cara.id });
  assert.match(runner.sealedAt(m.id, t.id, josh.id)!, /its owner has to ask/, "on the owner's login, but someone else's ask: no folders there either");
});
