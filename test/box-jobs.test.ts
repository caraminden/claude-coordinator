// Reading a finished job's result on a test PC (#2856): it books no screen and no thread, so it is answered while
// another minion holds the PC or its cores are busy, and so is stopping a job (#3049); new work and another scheme's
// job still wait.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { BoxJobs } from '../src/box-jobs.ts';
import { Store } from '../src/db.ts';
import { MachineRelay } from '../src/machines.ts';

const HELD = "The screen on test-vm is busy: another minion's Windows tools have held it for 12 min, until that minion's turn ends. Nothing was run.";
const FULL = 'The screen on test-vm is busy: room on test-vm: needs 1 thread, 0 free. Nothing was run.';
const JOB = '1a2b3c4d';
const ENDED = `run in citadel succeeded (exit 0) after 3 s. Job ${JOB}; full log on that computer: C:\\jobs\\${JOB}.log\n--- last 1 lines ---\nall good`;

type Sink = EventEmitter & ServerResponse & { said: string[] };
const sink = (): Sink => {
  const said: string[] = [];
  const s = new EventEmitter() as Sink;
  return Object.assign(s, { said, writableLength: 0, writeHead: () => s, write: (d: string) => (said.push(d), true), end: () => (s.emit('close'), s) });
};
const last = (s: Sink) => JSON.parse(s.said.at(-1)!.replace(/^data: /, ''));

/** A PC with its agent connected, and minions' pooled Windows tools on it; `busy`: what the scheduler says to a new screen ask. */
function world(t: TestContext) {
  const store = new Store(':memory:');
  const box = store.createMachine('test-vm', 'x', 'Cara', store.createUser({ name: 'Cara', login: 'cara' }).id);
  const w = { store, box, busy: null as string | null, asks: 0, relay: new MachineRelay(store, () => {}), agent: sink() };
  const start = () => {
    w.relay = new MachineRelay(store, () => {});
    w.agent = sink();
    w.relay.connectAgent(box, w.agent, { host: 'h', command: '', managed: true });
    w.relay.setInfo(box, { v: 2, workspaces: [{ name: 'citadel', tasks: [{ name: 'run', run: ['run.ps1'] }] }] });
    w.relay.setLend(box.id, { server: null, workspaces: ['citadel'] });
    w.relay.screens = { take: () => (w.asks++, w.busy) };
  };
  start();
  t.after(() => w.relay.disconnect(box.id)); // its open sessions' pings would keep a failed run alive
  const open = (ticketId: number, projectId: number) => {
    const out = sink();
    assert.equal(w.relay.openSession(box.id, { ticketId, projectId }, 'ws', `#${ticketId}`, out, true), true);
    const { session } = last(out) as { session: string };
    let id = 0;
    return {
      out,
      /** A tool call: whether it reached the PC, and what the minion heard (`reply`: the PC's answer). */
      call(name: string, args: object, reply = 'ok') {
        const sent = w.agent.said.length;
        w.relay.fromSession(session, { ticketId, projectId }, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
        const reached = w.agent.said.length > sent;
        if (reached) w.relay.fromAgent(box, session, { message: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: reply }] } } });
        return { reached, heard: String(last(out).message.result.content[0].text) };
      },
    };
  };
  /** Minion 1 of scheme 1 ran a job in `citadel`, it ended, and so did its turn. */
  const ran = () => {
    const a = open(1, 1);
    assert.equal(a.call('run_task', { workspace: 'citadel', task: 'run' }, ENDED).reached, true);
    a.out.end();
    w.asks = 0;
  };
  return Object.assign(w, { open, ran, restart: () => (w.relay.disconnect(box.id), start()) });
}

for (const [what, busy] of [
  ["while another minion's tools hold the PC", HELD],
  ['while the PC has no free thread', FULL],
] as const) {
  test(`a minion reads its finished job's status, output and pictures ${what}, booking nothing`, (t) => {
    const w = world(t);
    w.ran();
    w.busy = busy;
    const a = w.open(1, 1);
    assert.deepEqual(a.call('job', { id: JOB }, ENDED), { reached: true, heard: ENDED });
    for (const [tool, args] of [
      ['workspaces', {}],
      ['list_files', { workspace: 'citadel', path: 'shots' }],
      ['read_file', { workspace: 'citadel', path: 'out.log' }],
      ['fetch_file', { workspace: 'citadel', path: 'shots/a.png' }],
    ] as const)
      assert.equal(a.call(tool, args).reached, true, tool);
    assert.equal(w.asks, 0, 'the scheduler was asked for nothing');
    assert.equal(w.store.schedJobs({ kind: 'screen' }).filter((r) => r.ended_at === null).length, 0, 'and the PC is not taken from its holder');
    for (const tool of ['run_task', 'git_sync', 'screenshot']) assert.deepEqual(a.call(tool, { workspace: 'citadel', task: 'run', id: JOB }), { reached: false, heard: busy }, `${tool} still waits its turn`);
  });
}

test("a minion's own hung job stops while the PC has no free thread, booking nothing; an unknown job or another scheme's still waits", (t) => {
  const w = world(t);
  const a = w.open(1, 1);
  a.call('run_task', { workspace: 'citadel', task: 'run' }, `run in citadel is still running after 50 s (job ${JOB}). Call job with id "${JOB}" to wait for it.\n--- latest output ---\n`);
  a.out.end();
  w.asks = 0;
  w.busy = FULL;
  const stopped = `run in citadel was stopped after 60 s: Stopped by #1. Job ${JOB}; full log on that computer: C:\\jobs\\${JOB}.log`;
  const later = w.open(1, 1);
  assert.deepEqual(later.call('stop_job', { id: JOB }, stopped), { reached: true, heard: stopped });
  assert.equal(w.asks, 0, 'the scheduler was asked for nothing');
  assert.equal(w.store.schedJobs({ kind: 'screen' }).filter((r) => r.ended_at === null).length, 0, 'and nothing is booked');
  assert.deepEqual(later.call('stop_job', { id: 'ffffffff' }), { reached: false, heard: FULL }, 'a job Citadel never saw start');
  assert.deepEqual(w.open(2, 2).call('stop_job', { id: JOB }), { reached: false, heard: FULL }, "another scheme's");
});

test("another scheme's job and folder don't skip the wait, nor does a job named only in a busy folder's refusal", (t) => {
  const w = world(t);
  w.ran();
  const b = w.open(2, 2);
  b.call('run_task', { workspace: 'citadel', task: 'run' }, `Workspace citadel is busy: task run for #1 in Citadel, started 4 s ago (job ${JOB}). Try again once it finishes.`);
  b.call('job', { id: JOB }, ENDED);
  b.out.end();
  w.busy = HELD;
  const again = w.open(2, 2);
  assert.equal(again.call('job', { id: JOB }).reached, false);
  assert.equal(again.call('fetch_file', { workspace: 'citadel', path: 'shots/a.png' }).reached, false);
});

test('a job still in line for room or the screen, or still running, when its turn ended is read the same way, after a restart too', (t) => {
  for (const said of [
    `run in citadel is waiting for room on this computer (job ${JOB}), 50 s so far: Citadel is holding it`,
    `run in citadel is waiting in line for the screen (job ${JOB}), 50 s so far: #9 has the screen`,
    `run in citadel is still running after 50 s (job ${JOB}). Call job with id "${JOB}" to wait for it.\n--- latest output ---\n`,
  ]) {
    const w = world(t);
    const a = w.open(1, 1);
    a.call('run_task', { workspace: 'citadel', task: 'run' }, said);
    a.out.end();
    w.restart();
    w.busy = FULL;
    assert.equal(w.open(1, 1).call('job', { id: JOB }, ENDED).heard, ENDED, said);
    assert.equal(
      w.relay.windows.pick(1, [
        { id: 99, name: 'free-pc', busy: 0, priority: 1 },
        { id: w.box.id, name: 'test-vm', busy: 1, priority: null },
      ])?.machine.id,
      w.box.id,
      'its tools go back to the PC that has the job',
    );
  }
});

test("a job still running holds the screen for its minion again when it's read, unless another has it", (t) => {
  const w = world(t);
  const running = `run in citadel is still running after 50 s (job ${JOB}). Call job with id "${JOB}" to wait for it.\n--- latest output ---\n`;
  const a = w.open(1, 1);
  a.call('run_task', { workspace: 'citadel', task: 'run' }, running);
  a.out.end();
  const held = () => w.store.schedJobs({ kind: 'screen' }).filter((r) => r.ended_at === null).length;
  w.busy = HELD;
  const b = w.open(1, 1);
  assert.equal(b.call('job', { id: JOB }, running).heard, running, 'read all the same');
  assert.equal(held(), 0, 'another minion keeps the PC');
  w.busy = null;
  b.call('job', { id: JOB }, running);
  assert.equal(held(), 1);
  assert.equal(b.call('screenshot', {}).reached, true);
});

test("a busy PC's jobs never push out a quiet PC's", () => {
  const jobs = new BoxJobs(new Store(':memory:'));
  const ran = (machine: number, job: string) => jobs.started({ machine, ticket: machine, project: 1, workspace: 'w' }, { result: { content: [{ text: `run in w is still running after 50 s (job ${job}).` }] } });
  ran(1, 'aa');
  for (let i = 0; i < 100; i++) ran(2, `b${i.toString(16)}`);
  const reads = (machine: number, id: string) => jobs.needsNoRoom(machine, 1, { name: 'job', arguments: { id } });
  assert.deepEqual([reads(1, 'aa'), reads(2, 'b63'), reads(2, 'b0')], [true, true, false]);
});

test("a run's minion is known before the PC answers its run_task, and after its turn ended; two asking at once name neither (#3062)", (t) => {
  const w = world(t);
  const asking = (ticketId: number) => ({ machineId: w.box.id, ticketId, jobAsks: new Map<unknown, string | null>([[1, 'citadel']]) });
  const reading = { machineId: w.box.id, ticketId: 9, jobAsks: new Map<unknown, string | null>([[1, null]]) };
  const jobs = new BoxJobs(w.store);
  assert.equal(jobs.ticketOf(w.box.id, JOB, [asking(1), reading]), 1, 'a job or stop_job call starts no run');
  assert.equal(jobs.ticketOf(w.box.id + 1, JOB, [asking(1)]), null, 'on another PC');
  assert.equal(jobs.ticketOf(w.box.id, JOB, [asking(1), asking(2)]), null);
  w.ran();
  assert.equal(jobs.ticketOf(w.box.id, JOB, [asking(2)]), 1, 'recorded: whoever asks now');
});
