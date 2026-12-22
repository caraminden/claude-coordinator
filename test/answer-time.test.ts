// The answer-time probe (#1559): the window's numbers, the alert's three-in-a-row rule, and a real probe against a real server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { Worker } from 'node:worker_threads';
import { bootServer, tempRoot } from './helpers.ts';
import { stampServerTime } from '../src/front.ts';
import { until } from './wait.ts';
import { AnswerProbe, summarize, alertStep, percentile, parseWindow, type AnswerWindow, type ProbeMessage, type ProbeSteps } from '../src/answer-time.ts';

const msg = (ms: number | null, over: Partial<ProbeMessage> = {}): ProbeMessage => ({ ms, run: 0, wait: 0, samples: 0, blocked: 0, wallMs: 1000, ...over });

test('percentiles are nearest rank; a failed probe counts as the worst answer', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  const w = summarize(
    [...Array(98).fill(10), 600, null].map((x) => msg(x as number | null)),
    20,
    5,
  )!;
  assert.equal(w.n, 99);
  assert.equal(w.fail, 1);
  assert.equal(w.p50, 10);
  assert.equal(w.max, 60_000);
  assert.equal(w.over, 0.02);
  assert.equal(summarize([], 1, 1), null);
});

test('the thread split sums CPU, waiting, blocked and idle to the window', () => {
  const w = summarize([msg(5, { run: 300e6, wait: 200e6, samples: 50, blocked: 5 }), msg(5, { run: 100e6, wait: 0, samples: 50, blocked: 5 })], 1, 1)!;
  assert.deepEqual(w.split, { cpu: 400, wait: 200, blocked: 200, idle: 1200 });
});

const win = (p95: number, p99 = 0, load = 10, turns = 5): AnswerWindow => ({ v: 1, n: 300, fail: 0, p50: 1, p95, p99, max: p99, over: 0, split: null, load, turns });
const line = { p95: 250, p99: 1000 };

test('three windows outside the line raise once; three inside clear, busy windows included', () => {
  assert.equal(alertStep([win(300), win(300)], line, false), null);
  assert.equal(alertStep([win(10), win(300), win(10, 2000), win(300)], line, false), 'slow');
  assert.equal(alertStep([win(300), win(300), win(300)], line, true), null);
  assert.equal(alertStep([win(300), win(10), win(10), win(10)], line, true), 'ok');
  assert.equal(alertStep([win(9000, 0, 150), win(9000, 0, 150), win(9000, 0, 150)], line, false), 'slow');
  assert.equal(parseWindow('{"v":1,"p95":3}')?.p95, 3);
  assert.equal(parseWindow('nope'), null);
});

test('the probe makes a real request on a fresh connection each time, and a slow answer does not delay the next probe', async () => {
  const sockets = new Set<unknown>();
  let hits = 0;
  let slow: (() => void) | null = null;
  const server = createServer((req, res) => {
    sockets.add(req.socket);
    ++hits;
    // The first answer is held until seven more probes have come in (at least 700 ms on the probe's 100 ms clock);
    // after that nothing answers, so the slow one is the last to land and stays the newest reading.
    if (hits === 1) slow = () => res.end('ok');
    else if (hits < 8) res.end('ok');
    else if (hits === 8) slow?.();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const probe = new AnswerProbe({ everyMs: 100, lookMs: 20 });
  probe.start((server.address() as { port: number }).port);
  await until(
    'the slow answer lands',
    () => probe.lastMs != null && probe.lastMs >= 650,
    30_000,
    () => `hits ${hits}, last ${probe.lastMs}`,
  );
  const w = probe.take(1, 1)!;
  probe.stop();
  server.close();
  server.closeAllConnections();
  assert.ok(hits >= 8, `probes kept coming while one was slow: ${hits}`);
  assert.equal(sockets.size, hits, 'one connection per probe');
  assert.ok(w.max >= 650, `the slow one is the worst: ${w.max}`);
  assert.ok(w.p50 < 100, `the rest were quick: ${w.p50}`);
});

test('behind the front thread it also times a reader: its time when a reader answered, null when main did (#1628)', async () => {
  let reader = true;
  const server = createServer((req, res) => {
    if (req.url === '/r' && reader) res.setHeader('X-Citadel-Answered', 'reader');
    res.writeHead(req.url === '/r' ? 401 : 200).end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const probe = new AnswerProbe({ everyMs: 50, lookMs: 20 });
  try {
    probe.start((server.address() as { port: number }).port, '127.0.0.1', '/r');
    await until('a reader reading', () => probe.readerMs != null);
    assert.ok(probe.readerMs! >= 0);
    reader = false; // no reader alive: the front passed it to main
    await until('the reading drops', () => probe.readerMs == null);
    assert.ok(probe.lastMs != null, 'main is still timed');
  } finally {
    probe.stop();
    server.close();
    server.closeAllConnections();
  }
});

test("a window holds its slowest probe's start and steps; a failed one is the slowest; rows from before it still read (#2868)", () => {
  const w = summarize([msg(5, { at: 100, steps: { connect: 1 } }), msg(900, { at: 200, steps: { connect: 1, main: 890 } }), msg(7, { at: 300 })], 1, 1)!;
  assert.deepEqual(w.worst, { at: 200, connect: 1, main: 890 });
  assert.deepEqual(parseWindow(JSON.stringify(w)), w);
  assert.deepEqual(summarize([msg(900, { at: 200 }), msg(null, { at: 300, steps: { connect: 2 } })], 1, 1)!.worst, { at: 300, connect: 2 });
  const old = win(3);
  assert.deepEqual(parseWindow(JSON.stringify(old)), old);
  assert.ok(!('worst' in old));
});

/** The window's slowest probe once one took `ms` or more: the step it waited longest in, and the whole. */
async function slowest(probe: AnswerProbe, ms: number) {
  let w: AnswerWindow | null = null;
  await until('a slow probe lands', () => {
    const got = probe.take(1, 1);
    if (got && got.max >= ms) w = got;
    return !!w;
  });
  const { at, ...steps } = w!.worst!;
  const [step] = Object.entries(steps).sort((a, b) => b[1] - a[1])[0] as [keyof ProbeSteps, number];
  return { step, at, steps, max: w!.max };
}
const listen = async (server: Server) => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as { port: number }).port;
};

test('a probe held by the front thread or the main thread says which (#2868)', async () => {
  const tmp = tempRoot('answer-time-');
  const srv = await bootServer({ root: tmp.dir });
  try {
    for (const [path, step] of [
      ['/api/test/block?ms=2000', 'main'],
      ['/api/health?citadel-test-front-block=2000', 'front'],
    ]) {
      // A probe of its own for each hold: one the last hold kept can land late, and would name that hold's thread.
      const probe = new AnswerProbe({ everyMs: 50, lookMs: 20 });
      try {
        const from = Date.now();
        probe.start(Number(new URL(srv.base).port));
        await until('a first probe', () => probe.lastMs != null);
        const held = fetch(srv.base + path);
        const got = await slowest(probe, 1000);
        await held;
        assert.equal(got.step, step, JSON.stringify(got));
        assert.ok(got.at >= from && got.at <= Date.now(), 'its start time');
        const sum = Object.values(got.steps).reduce((a, b) => a + b, 0);
        assert.ok(Math.abs(sum - got.max) < 100, `the steps add up to its time: ${JSON.stringify(got)}`);
      } finally {
        probe.stop();
      }
    }
  } finally {
    await srv.stop();
    tmp.teardown();
  }
});

test('a probe whose answer is slow to make, or slow to arrive, says which; an ordinary request gets no stamp (#2868)', async () => {
  let hold: 'handler' | 'read' | 'main' = 'handler';
  const server = createServer((_req, res) => {
    stampServerTime(res, hold === 'main' ? 'front' : 'main'); // the front's alone: its own 502, main never having taken it
    if (hold === 'read') res.write('o');
    setTimeout(() => res.end('k'), 300);
  });
  const port = await listen(server);
  const probe = new AnswerProbe({ everyMs: 50, lookMs: 20 });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).headers.get('x-citadel-main-at'), null);
    probe.start(port);
    // Until one says so, here and below: on a starved runner a probe can wait longer elsewhere than the answer is held.
    await until('its answers are slow to make', async () => (await slowest(probe, 250)).step === 'handler');
    hold = 'read';
    await until('its answers are held after the head', async () => (await slowest(probe, 250)).step === 'read');
    hold = 'main';
    await until('the front gave up on main', async () => (await slowest(probe, 250)).step === 'main');
  } finally {
    probe.stop();
    server.close();
    server.closeAllConnections();
  }
});

test('a probe that waits for its connection says so (#2868)', async () => {
  // A listener that takes nobody: its thread sleeps until told, and its queue of one is full.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const { workerData: gate, parentPort } = require('node:worker_threads');
     const s = require('node:http').createServer((q, r) => { const n = Number(process.hrtime.bigint()) / 1e6; r.setHeader('X-Citadel-Main-At', n + ' ' + n); r.end('ok'); });
     s.listen({ port: 0, host: '127.0.0.1', backlog: 1 }, () => { parentPort.postMessage(s.address().port); setImmediate(() => Atomics.wait(gate, 0, 0)); });`,
    { eval: true, workerData: gate },
  );
  const port = await new Promise<number>((r) => worker.once('message', r));
  const fill = Array.from({ length: 8 }, () => connect(port, '127.0.0.1').on('error', () => {}));
  // Linux's own word for a connection still asking (state 02, SYN_SENT) to this port.
  const asking = () => readFileSync('/proc/net/tcp', 'utf8').split(`:${port.toString(16).toUpperCase().padStart(4, '0')} 02 `).length - 1;
  const probe = new AnswerProbe({ everyMs: 50, lookMs: 20 });
  try {
    await until('the queue is full', () => asking() > 0);
    const before = asking();
    probe.start(port);
    await until('a probe is waiting to connect', () => asking() > before);
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const got = await slowest(probe, 500);
    assert.equal(got.step, 'connect', JSON.stringify(got));
  } finally {
    probe.stop();
    for (const s of fill) s.destroy();
    await worker.terminate();
  }
});
