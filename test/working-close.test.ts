import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { leftForPeople } from '../src/card-starts.ts';
import { Store, type Ticket } from '../src/db.ts';
import type { LongJob } from '../src/long-jobs.ts';
import type { BoxWatch } from '../src/machines.ts';
import type { MinionJob } from '../src/minion-jobs.ts';
import { Runner } from '../src/runner.ts';
import { makeTmpDir } from '../src/turn-tmp.ts';
import { waitsFor } from '../src/waits-readout.ts';
import { runnerInsides, stopTurns, testPins } from './helpers.ts';
testPins();

// #3167: a start card's pick closed a minion whose render the server still ran, and the close deleted its files. A close
// the server makes by itself asks first what the server still does for the minion, and its temp folder outlives it a day.
const root = mkdtempSync(join(tmpdir(), 'working-close-'));
after(async () => {
  await stopTurns(root);
  rmSync(root, { recursive: true, force: true });
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');

const store = new Store(join(root, 'test.db'));
const project = store.createProject('Test', null);
const pc = store.createMachine('pc', 'x', 'Cara', store.createUser({ name: 'Cara', login: 'cara' }).id);
const jobs: MinionJob[] = [];
const longs: LongJob[] = [];
const watches: BoxWatch[] = [];
const newRunner = () => {
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    '/bin/false',
  );
  r.jobs = { stop: () => false, turnLine: () => null, running: () => [], unheard: (id) => jobs.filter((j) => j.ticket === id) };
  r.followed = () => ({ longs, watches });
  r.outboxWaits = (t) => waitsFor(store, t);
  return r;
};
const runner = newRunner();

function minion(state: Ticket['state'] = null) {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  store.updateTicket(t.id, { status: 'idle', state });
  return t.id;
}
const job = (ticket: number, kind: MinionJob['kind'], what: string): MinionJob => ({ id: `j${ticket}`, ticket, kind, what, dir: root, container: null, started: Date.now(), limitMs: 60_000 });
const wake = (id: number, note: string) => store.addDelivery({ project_id: project.id, kind: 'wake_at', to_kind: 'minion', to_id: id, when_kind: 'at', when_arg: Date.now() + 3_600_000, due: Date.now() + 3_600_000, payload: { note, setBy: 'x' }, set_by: `minion:${id}` });
const long = (ticket: number, more: Partial<LongJob>): LongJob => ({ id: `l${ticket}`, ticket, slug: 'x/y', sha: 'a'.repeat(40), command: 'npm test', what: 'the soak test', who: 'Cara', queued_at: Date.now(), state: 'queued', ...more });
const status = (id: number) => store.getTicket(id)!.status;
const notes = (id: number) =>
  store
    .listEvents(id)
    .filter((e) => e.kind === 'note')
    .map((e) => JSON.parse(e.data).text as string);

/** Each thing the server can still be doing for a minion, and what its chat note must name. */
const work: [string, (id: number) => unknown, RegExp][] = [
  ['a citadel-job', (id) => jobs.push(job(id, 'job', 'node render.mjs')), /job.*node render\.mjs/],
  ['a handed-over wait', (id) => jobs.push(job(id, 'wait', 'file /x/done')), /wait.*file \/x\/done/],
  ['a job that ended with its wake still owed', (id) => jobs.push({ ...job(id, 'job', 'node render.mjs'), ended: Date.now(), code: 0 }), /has just ended.*node render\.mjs/],
  ['a long job in line for the night', (id) => longs.push(long(id, {})), /long job.*the soak test/],
  ['a long job whose end it has not heard', (id) => longs.push(long(id, { state: 'done', woke: false })), /long job.*the soak test/],
  ['a job followed on a lent computer', (id) => watches.push({ machine: 1, job: 'ab', ticket: id, what: 'the Unity build', since: Date.now() }), /lent computer.*the Unity build/],
  ['a machine job', (id) => store.addMachineJob({ machine_id: pc.id, project_id: project.id, ticket_id: id, contraption_id: null, asked_by: 'x', kind_hash: 'h', inputs: '[]', limit_s: 60, run_when: 'now', reason: 'r', created_at: Date.now(), kind_name: 'render', kind: '{}', state: 'queued' }), /lent computer.*render/],
  ['a wake_at', (id) => wake(id, 'look at the film'), /wake.*look at the film/],
  ['a wake_when_live', (id) => store.addDelivery({ project_id: project.id, kind: 'wake_when_live', to_kind: 'minion', to_id: id, when_kind: 'live', when_arg: 'a'.repeat(40), payload: { reason: 'try the fix', since: null }, set_by: `minion:${id}` }), /wake.*try the fix/],
];

for (const [name, start, says] of work) {
  test(`a minion with ${name} stays open through every close the server makes, and is told which`, async () => {
    const picked = minion('ready');
    start(picked);
    assert.match((await leftForPeople({ store, runner }, picked)) ?? '', says, 'every pick on its card started');

    const live = minion('pending-deploy');
    start(live);
    assert.equal(runner.deployLive(live), false);
    assert.equal(status(live), 'idle');
    assert.match(notes(live).at(-1)!, says, 'its deploy went live');

    const green = minion('outside');
    start(green);
    runner.ciGreen(green, 'main is green again, so it dismissed this fix minion.');
    assert.equal(status(green), 'idle');
    assert.match(notes(green).at(-1)!, says, 'the red it fixed is green');

    const read = minion('complete');
    start(read);
    store.markSeen('Cara', read);
    assert.equal(runner.closeIfSeen(read, 'Cara'), false, 'a member saw its result');
    assert.equal(status(read), 'idle');
  });
}

test('with none of these the server still closes it, and what others wait to send it holds nothing open', async () => {
  const id = minion('ready');
  const other = minion();
  store.addDelivery({ project_id: project.id, kind: 'relay', to_kind: 'minion', to_id: id, when_kind: 'live', when_arg: 'b'.repeat(40), payload: { ticket: other, to: 'taskmaster' as never, text: 'mine is live' }, set_by: `minion:${other}` });
  longs.push(long(id, { state: 'done', woke: true }));
  assert.equal(await leftForPeople({ store, runner }, id), null);
  store.updateTicket(id, { state: 'pending-deploy' });
  assert.equal(runner.deployLive(id), true);
});

test("work handed over in the turn a server's close waits for keeps the minion open; its own close_self still closes it", () => {
  const ends = (id: number, byServer: boolean, why = byServer ? 'Shipped and live.' : 'done') => {
    const insides = runnerInsides(runner);
    insides.launching.set(id, { stopped: false });
    assert.ok(runner.closeAfterTurn(id, why, byServer));
    jobs.push(job(id, 'wait', 'file /x/done'));
    insides.launching.delete(id);
    insides.noTurnDeferred(id, { stopped: false, keepalive: true });
  };
  const servers = minion();
  ends(servers, true);
  assert.equal(status(servers), 'idle');
  assert.match(notes(servers).at(-1)!, /stays open.*file \/x\/done/);
  const green = minion();
  ends(green, true, 'main is green again, so it dismissed this fix minion.');
  assert.match(notes(green).at(-1)!, /^main is green again\. It stays open: /);
  const own = minion();
  ends(own, false);
  assert.equal(status(own), 'closed');
});

test('a minion dismissed and reopened within a day finds its temp folder as it left it, across a restart; after the day it goes', async () => {
  const tmpRoot = runner.tmpRoot(project.id);
  const make = async () => {
    const id = minion();
    const dir = await makeTmpDir(tmpRoot, id);
    mkdirSync(join(dir, 'pieces'));
    writeFileSync(join(dir, 'pieces', '18.mp4'), 'frames');
    await runner.close(id, 'Dismissed.');
    assert.ok(existsSync(join(dir, 'pieces', '18.mp4')), 'the close itself deletes nothing in it');
    return { id, dir };
  };
  const age = (id: number, ms: number) => store.db.prepare('UPDATE tickets SET closed_at = ? WHERE id = ?').run(Date.now() - ms, id);
  const HOUR = 3_600_000;
  const back = await make();
  const old = await make();
  const reopenedLate = await make();
  age(back.id, 23 * HOUR);
  age(old.id, 25 * HOUR);
  age(reopenedLate.id, 25 * HOUR);
  store.updateTicket(reopenedLate.id, { status: 'idle' });

  await newRunner().sweepTmp(); // what a boot and every hour after it run
  assert.equal(readFileSync(join(back.dir, 'pieces', '18.mp4'), 'utf8'), 'frames');
  assert.ok(existsSync(reopenedLate.dir), 'open again: its folder is in use');
  assert.ok(!existsSync(old.dir), 'a day after its dismissal it is cleared');

  store.updateTicket(back.id, { status: 'idle' });
  await runner.reopened(back.id);
  assert.equal(readFileSync(join(back.dir, 'pieces', '18.mp4'), 'utf8'), 'frames');
});
