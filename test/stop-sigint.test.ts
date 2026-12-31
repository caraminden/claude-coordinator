import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import { stopTurns, testPins } from './helpers.ts';
import { FakeClock } from './fake-clock.ts';
import { holds } from './holds.ts';
import { until } from './wait.ts';
testPins();

// AG-04: SIGTERM leaves claude's turn unfinished with no result, so a stopped turn recorded no cost.
// A stop sends SIGINT first, gives claude a grace period to write its result, then SIGTERM, then SIGKILL.
const root = mkdtempSync(join(tmpdir(), 'stop-sigint-'));
after(async () => {
  await stopTurns(root);
  rmSync(root, { recursive: true, force: true });
});
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const fake = join(root, 'claude-fake');
writeFileSync(
  fake,
  `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).once('line', (input) => {
  if (input.includes('result-on-sigint')) process.on('SIGINT', () => {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', total_cost_usd: 0.42, duration_ms: 5, usage: { input_tokens: 10, output_tokens: 20 } }));
    process.exit(130);
  });
  else process.on('SIGINT', () => {});
  if (input.includes('ignore-sigterm')) process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
  // Said last: the test stops the turn as soon as it sees this line, so the handlers above must already be in place
  // (said first, a SIGINT landing before them killed claude with no result: the 03:52 red on Nov 22).
  console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }));
});
`,
);
chmodSync(fake, 0o755);

const store = new Store(join(root, 'test.db'));
const project = store.createProject('Test', null);
const runner = new Runner(
  store,
  () => {},
  () => ({}),
  fake,
);
runner.pollMs = 10;
// The grace and kill timers run on a clock the test moves (#1444): what's checked is which signal goes when, in order,
// not how many real milliseconds a stop took.
const clock = new FakeClock();
runner.clock = clock;
const { stopGraceMs, stopKillMs } = runner;
let sent: string[] = [];
const signal = runner.signal.bind(runner);
runner.signal = (live, sig) => {
  sent.push(sig);
  return signal(live, sig);
};

async function started(text: string, r = runner) {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  r.send(t.id, 'Cara', text);
  await until('the first claude event', async () => store.listEvents(t.id).some((e) => e.kind === 'claude'), 10000);
  sent = [];
  return t.id;
}

/** Stop a started turn, and wait for the stop to act: it asks the turn's folder off the server's thread first (#2134). */
let stops = 0;
const stopSignals = runner['following']['stopSignals'].bind(runner['following']);
runner['following']['stopSignals'] = (live, id) => {
  stopSignals(live, id);
  stops++;
};
async function stop(id: number) {
  const before = stops;
  runner.stop(id);
  await until('the stop to signal the turn', () => stops > before);
}

async function ended(id: number) {
  await until('the turn to stop', async () => !runner.isRunning(id), 10000);
  return store.getTicket(id)!;
}

test('a stopped turn records its result: cost and usage', async () => {
  const id = await started('result-on-sigint');
  runner.stop(id);
  const ticket = await ended(id);
  assert.deepEqual(sent, ['SIGINT'], 'SIGINT alone ended it: no time passed, so no SIGTERM');
  assert.equal(ticket.status, 'idle');
  const turns = store.listTurns(id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].session_cost_usd, 0.42);
});

test('a claude that ignores SIGINT still dies by SIGTERM after the grace period', async () => {
  const id = await started('plain');
  await stop(id);
  assert.deepEqual(sent, ['SIGINT']);
  assert.deepEqual(
    clock.pending().map((p) => p.ms),
    [stopGraceMs, stopKillMs],
    'SIGTERM after the grace, SIGKILL after the kill wait',
  );
  clock.advance(stopGraceMs - 1);
  assert.deepEqual(sent, ['SIGINT'], 'nothing more before the grace period is up');
  clock.advance(1);
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM']);
  const ticket = await ended(id);
  assert.equal(ticket.status, 'idle');
  assert.deepEqual(clock.pending(), [], 'SIGTERM ended it, and the SIGKILL retry was called off');
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM']);
});

test('a claude that ignores SIGINT and SIGTERM is SIGKILLed', async () => {
  const id = await started('ignore-sigterm');
  await stop(id);
  clock.advance(stopGraceMs);
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM']);
  clock.advance(stopKillMs - stopGraceMs);
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM', 'SIGKILL'], 'killed by the SIGKILL retry');
  const ticket = await ended(id);
  assert.equal(ticket.status, 'idle');
});

test('a second Stop does not push the SIGKILL out', async () => {
  const id = await started('ignore-sigterm');
  await stop(id);
  clock.advance(stopGraceMs + 700);
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM']);
  await stop(id);
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM'], 'the second Stop sends nothing new');
  assert.deepEqual(clock.pending(), [{ ms: stopKillMs, in: stopKillMs - stopGraceMs - 700 }], "the SIGKILL still comes on the first Stop's schedule");
  clock.advance(stopKillMs - stopGraceMs - 700);
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM', 'SIGKILL']);
  await ended(id);
});

test('a turn that left an empty exit.json ends as one that was killed', async () => {
  const id = await started('plain');
  const { dir } = store.getSetting<{ dir: string }>(`turn:${id}`)!;
  const { wrapper } = JSON.parse(readFileSync(join(dir, 'pid.json'), 'utf8'));
  process.kill(wrapper, 'SIGKILL');
  writeFileSync(join(dir, 'exit.json'), '');
  await until('the turn to end', () => !runner.isRunning(id));
  assert.ok(store.listEvents(id).some((e) => e.kind === 'note' && e.data.includes('killed')));
  runner.stop(id);
});

/** A server of its own: its clock too, so what a restart sets again is told apart from what the last one had. */
function server() {
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  r.pollMs = 10;
  const itsClock = new FakeClock();
  r.clock = itsClock;
  return { r, itsClock };
}

for (const how of ['stopped', 'paused'] as const) {
  test(`a turn ${how} just before a restart is ended by the next server, though claude ignores SIGINT`, async () => {
    const old = server().r;
    const id = await started('plain', old);
    // The pause's own write: pausing for real would pause every scheme of this store.
    if (how === 'stopped') old.stop(id);
    else store.setSetting(`turn:${id}`, { ...store.getSetting<object>(`turn:${id}`), paused: true });
    old.detachAll();
    const { r: next, itsClock } = server();
    next.recover();
    const live = next['turns'].get(id);
    assert.ok(live, 'claude outlived the server');
    await until('the grace and the kill to be set again', () => itsClock.pending().length === 2);
    itsClock.advance(stopGraceMs);
    await until('the turn to end', () => next['turns'].get(id) !== live); // a paused one may already carry on: nothing here is paused
    next.stop(id);
    await until('the minion to be idle', () => !next.isRunning(id) && !next.busy(id) && store.getTicket(id)!.status === 'idle');
    next.detachAll();
  });
}

for (const where of ['ended while the server was down', 'runs on another computer'] as const) {
  test(`a stopped turn that ${where} is sent nothing by the next server`, async () => {
    const old = server().r;
    const id = await started('plain', old);
    const { dir } = old['turns'].get(id)!;
    const { claude } = JSON.parse(readFileSync(join(dir, 'pid.json'), 'utf8'));
    old.detachAll();
    store.setSetting(`turn:${id}`, { ...store.getSetting<object>(`turn:${id}`), stopped: true, machine: undefined });
    if (where === 'runs on another computer') writeFileSync(join(dir, 'machine'), JSON.stringify({ id: 1, name: 'pc', wrapper: [] }));
    else writeFileSync(join(dir, 'exit.json'), JSON.stringify({ code: 0, signal: null }));
    const { r: next, itsClock } = server();
    const signals: string[] = [];
    next.signal = async (_live, sig) => void signals.push(sig);
    next.recover();
    assert.ok(next['turns'].has(id));
    await holds('nothing is signalled', () => !signals.length && !itsClock.pending().length, { ms: 300 });
    next.detachAll();
    process.kill(-claude, 'SIGKILL');
  });
}
