// News of a minion's test PC job (#1425) reaches it only while it is news, and never counts as someone writing (#3063).
// A real Runner, outbox and machines relay; the fake claude's turn runs until it is let go.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { boxNews } from '../src/box-jobs.ts';
import { Store } from '../src/db.ts';
import { MachineRelay } from '../src/machines.ts';
import { Outbox } from '../src/outbox.ts';
import { Runner } from '../src/runner.ts';
import { followed, releaseFake, stopTurns, testPins } from './helpers.ts';
import { until } from './wait.ts';
testPins();

const root = mkdtempSync(join(tmpdir(), 'box-news-'));
after(async () => {
  await stopTurns(root);
  rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const { fake, prompts, setRelease } = releaseFake(root);

const JOB = 'ab12cd34';
const QUEUED = `run in w is waiting in line for the screen (job ${JOB}), 50 s so far: a CI job has the screen; it is next, 1 in line. Nothing has started yet.`;
const RUNNING = `run in w is still running after 3 s (job ${JOB}). Call job with id "${JOB}" to wait for it.`;
const ENDED = `run in w FAILED (exit 2) after 40 s. Job ${JOB}; full log on that computer: C:\\jobs\\${JOB}.log\n--- last 1 lines ---\nassert failed`;
const STARTED = /has started and is running/;
const OVER = /has ended\. Its report/;

type Said = { session: string; who?: string; message: { id?: number; method?: string; result?: unknown } };
type Sink = EventEmitter & ServerResponse & { said: Said[] };
const sink = (): Sink => {
  const said: Said[] = [];
  const s = new EventEmitter() as Sink;
  return Object.assign(s, { said, writableLength: 0, writeHead: () => s, write: (d: string) => (d.startsWith('data: ') && said.push(JSON.parse(d.slice(6))), true), end: () => (s.emit('close'), s) });
};

let n = 0;
/** A minion with a job waiting on a test PC, which Citadel follows. During a turn its news waits in the outbox; `busy`: in the middle of a turn. */
async function world(t: TestContext, busy: boolean) {
  const store = new Store(join(root, `${++n}.db`));
  const project = store.createProject('P', root);
  const id = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' }).id;
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  runner.pollMs = 10;
  let wrote = 0;
  runner.onMessage = () => void wrote++;
  const outbox = new Outbox(store, runner, { author: 'Citadel' });
  runner.onTurnStart = (ticket, events) => outbox.turnStarted(ticket, events);
  const relay = new MachineRelay(store, () => {});
  relay.watchBoxes(boxNews(store, outbox));
  await outbox.boot();
  const box = store.createMachine('vm', 'x', 'Cara', store.createUser({ name: 'Cara', login: `cara${n}` }).id);
  store.setMachineProjects(box.id, [project.id]);
  const agent = sink();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  relay.setInfo(box, { v: 2, workspaces: [{ name: 'w', tasks: [{ name: 'run', run: ['run.ps1'] }] }] });
  relay.setLend(box.id, { server: null, workspaces: ['w'] });
  t.after(() => {
    relay.minionStopped(id);
    relay.disconnect(box.id);
    outbox.stop();
  });
  const holder = { ticketId: id, projectId: project.id };
  const proxy = sink();
  relay.openSession(box.id, holder, 'ws', '#1', proxy);
  const { session } = proxy.said[0];
  const say = (to: string, rpc: number, text: string) => relay.fromAgent(box, to, { message: { jsonrpc: '2.0', id: rpc, result: { content: [{ type: 'text', text }] } } });
  let rpc = 0;
  /** The minion calls a tool, and hears `text`. */
  const calls = (name: string, args: object, text: string) => {
    relay.fromSession(session, holder, { jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } });
    say(session, rpc, text);
  };
  if (busy) {
    setRelease(null);
    runner.send(id, 'Cara', 'go');
    await until('the turn to run', () => followed(runner, id));
  } else setRelease('ok');
  calls('run_task', { workspace: 'w', task: 'run' }, QUEUED);
  const own = agent.said.find((m) => /^Citadel, following/.test(m.who ?? ''))!.session;
  const asked = () => agent.said.filter((m) => m.session === own && m.message?.id).at(-1)!.message;
  /** Citadel's own ask after the job is answered, and it has asked again or stopped following. */
  const hears = async (text: string) => {
    const ask = asked();
    if (ask.method === 'initialize') relay.fromAgent(box, own, { message: { jsonrpc: '2.0', id: ask.id, result: {} } });
    else say(own, ask.id!, text);
    await until('Citadel to take the answer in', () => asked().id !== ask.id || !relay.boxWatches().length);
  };
  await hears('');
  const waiting = () =>
    store
      .listDeliveries({ kind: 'box_job' })
      .filter((r) => r.state === 'waiting' || (r.event_id != null && runner.holds(id, r.event_id)))
      .map((r) => String((r.payload as { text: string }).text));
  const states = () => store.listDeliveries({ kind: 'box_job' }).map((r) => r.state);
  /** The turn ends, and whatever waited runs. */
  const ends = async () => {
    setRelease('ok');
    await until('its turns to end and what waited to go', () => !runner.isRunning(id) && !runner.queued(id) && states().every((x) => x === 'sent' || x === 'dropped'));
  };
  return { id, store, runner, calls, hears, waiting, states, ends, wrote: () => wrote - (busy ? 1 : 0) };
}

for (const how of ['job', 'stop_job'])
  test(`news waiting for the turn to end is taken back once the minion hears of the job's end from ${how}`, async (t) => {
    const w = await world(t, true);
    await w.hears(RUNNING);
    await until('the start to wait behind the turn', () => w.waiting().some((m) => STARTED.test(m)));
    w.calls(how, { id: JOB }, ENDED);
    assert.deepEqual(w.waiting(), []);
    await w.ends();
    assert.deepEqual(w.states(), ['dropped']);
    assert.equal(w.store.listEvents(w.id).filter((e) => e.kind === 'user_message').length, 1, 'only what Cara said');
  });

test("the end's own message is taken back too when the minion reads the end before its turn is over", async (t) => {
  const w = await world(t, true);
  await w.hears(ENDED);
  await until('the end to wait behind the turn', () => w.waiting().some((m) => OVER.test(m)));
  w.calls('job', { id: 'ffff0000' }, ENDED.replaceAll(JOB, 'ffff0000'));
  assert.equal(w.waiting().length, 1, "another job's end changes nothing");
  w.calls('job', { id: JOB }, ENDED);
  assert.deepEqual(w.waiting(), []);
  await w.ends();
});

test('a start still waiting when the job ends gives way to the end', async (t) => {
  const w = await world(t, true);
  await w.hears(RUNNING);
  await until('the start to wait', () => w.waiting().length === 1);
  await w.hears(ENDED);
  await until('the end to wait', () => w.waiting().some((m) => OVER.test(m)));
  assert.equal(w.waiting().length, 1, 'only the end');
  w.calls('job', { id: JOB }, RUNNING); // a reading from before the end
  assert.equal(w.waiting().length, 1, 'a running job leaves its end alone');
  await w.ends();
  assert.deepEqual(w.states(), ['dropped', 'sent']);
});

test('a start the minion then sees for itself is taken back, and the end is still told', async (t) => {
  const w = await world(t, true);
  await w.hears(RUNNING);
  await until('the start to wait', () => w.waiting().length === 1);
  w.calls('job', { id: JOB }, RUNNING);
  assert.deepEqual(w.waiting(), []);
  await w.hears(ENDED);
  await until('the end to wait', () => w.waiting().some((m) => OVER.test(m)));
  await w.ends();
  assert.deepEqual(w.states(), ['dropped', 'sent']);
});

test('a minion that ended its turn is woken by the start and by the end, and neither counts as someone writing to it', async (t) => {
  const w = await world(t, false);
  const before = existsSync(prompts) ? readFileSync(prompts, 'utf8').length : 0; // earlier tests' turns
  const heard = () => readFileSync(prompts, 'utf8').slice(before);
  await w.hears(RUNNING);
  await until('the start to wake it', () => w.states()[0] === 'sent' && !w.runner.isRunning(w.id));
  assert.match(heard(), STARTED);
  assert.doesNotMatch(heard(), OVER);
  await w.hears(ENDED);
  await until('the end to wake it', () => w.states()[1] === 'sent' && !w.runner.isRunning(w.id));
  assert.match(heard(), OVER);
  assert.equal(w.wrote(), 0, 'a ship in line still closes it');
  w.runner.send(w.id, 'Cara', 'one more thing');
  assert.equal(w.wrote(), 1, 'a person writing still counts');
  await w.ends();
});
