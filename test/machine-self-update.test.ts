// The machine agent updates itself (#2337; Cara, 2026-11-28: "What about the auto update idea, I am still seeing an
// update button for the machine"), as the CI runner agent does (#2310): Citadel sends machine-agent.mjs's SHA-256, the
// agent fetches it when it differs, checks it, swaps it only while no task runs, starts again on it under its
// supervisor, and a version that never connects is put back. An agent that does this never shows Update.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runnerUpdate } from '../src/ci-runner.ts';
import { agentManifest } from '../src/machine-join.ts';
import { MachineRelay } from '../src/machines.ts';
import { AGENT_VERSION, backgroundService, checkFiles, filesVersion, rollBack, SelfUpdate, sha256, supervise, UPDATE_DRAIN_MS, UPDATE_RETRY_MS, UPDATED } from '../public/machine-agent.mjs';
import { machineJoinWindows, machineSetupWindows } from '../public/machine-setup.js';
import { Store } from '../src/db.ts';
import { stopProcs } from './helpers.ts';
import { until } from './wait.ts';

const repo = join(import.meta.dirname, '..');
const AGENT = 'machine-agent.mjs';
const manifest = (body: string) => ({ version: filesVersion({ [AGENT]: sha256(body) }), files: { [AGENT]: sha256(body) } });

/** An agent's folder with its file, and Citadel's newer copy. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'machine-update-'));
  const file = join(dir, AGENT);
  writeFileSync(file, 'old agent');
  const served: Record<string, string> = { '/machine-agent.mjs': 'new agent' };
  const want = manifest('new agent');
  const fetched: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const get = async (url: URL, init?: RequestInit) => {
    fetched.push(url.pathname);
    inits.push(init);
    state.onGet();
    const body = served[url.pathname];
    return body === undefined ? new Response('no', { status: 404 }) : new Response(body);
  };
  // What's running: a word, or one that depends on whether it has waited past the drain; and each drain on or off.
  const state = { busy: null as string | null | ((draining: boolean) => string | null), drains: [] as boolean[], onGet: () => {} };
  const reports: { state: string; version: string; why: string }[] = [];
  const exits: number[] = [];
  let clock = 1_000_000;
  const make = (supervised = true, exit = (c: number) => void exits.push(c)) =>
    new SelfUpdate({
      file,
      appUrl: 'http://citadel.test:8574',
      busy: (d: boolean) => (typeof state.busy === 'function' ? state.busy(d) : state.busy),
      drain: (on: boolean) => void state.drains.push(on),
      supervised,
      report: async (b: { state: string; version: string; why: string }) => void reports.push(b),
      exit,
      get,
      now: () => clock,
    });
  return { dir, file, served, want, fetched, inits, state, reports, exits, make, updater: make(), tick: (ms: number) => (clock += ms), done: () => rmSync(dir, { recursive: true, force: true }) }; // timing-ok: own temp dir
}

test("Citadel's manifest and the agent's: one version for the same file, and every install runs the agent supervised", () => {
  const body = readFileSync(join(repo, 'public', AGENT));
  const m = agentManifest(body);
  assert.deepEqual(checkFiles(m), m, 'the agent takes the manifest the server makes');
  assert.equal(m.files[AGENT], sha256(body));
  // Windows: the scheduled task, both the Update line and Connect a computer's.
  for (const line of [machineSetupWindows('https://c.test', 'desk', 'ccm_1_x'), machineJoinWindows('https://c.test', 'cj_222222222222')]) assert.match(line, /machine-agent\.mjs`" --supervise /);
  // Linux and macOS (and a VM's agent, which is one of them or Windows): --install's service.
  for (const platform of ['linux', 'darwin']) {
    const s = backgroundService({ platform, home: '/home/c', uid: 1000, name: 'desk', argv: ['/usr/bin/node', '/home/c/coordinator-agent/machine-agent.mjs', '--supervise', 'https://c.test', 'ccm_1_x', '--config', '/home/c/coordinator-agent/machine-agent.json'], env: {} });
    assert.match(s.text, /machine-agent\.mjs"?\s*(<\/string>\s*<string>)?"?--supervise/, platform);
  }
  // --install writes that service with --supervise in it.
  assert.match(readFileSync(join(repo, 'public', AGENT), 'utf8'), /installService\(installName \|\| joinedName, \[process\.execPath, agent, '--supervise', \.\.\.args\]\)/);
  assert.ok(AGENT_VERSION >= 8, 'the first version that updates itself (#2336 took 7, which does not)');
});

test('the agent refuses a manifest naming any file but its own, or with a hash or version that is wrong', () => {
  const ok = manifest('x');
  assert.deepEqual(checkFiles(ok), ok);
  const two = { [AGENT]: 'a'.repeat(64), 'other.mjs': 'b'.repeat(64) };
  assert.throws(() => checkFiles({ version: filesVersion(two), files: two }), /only machine-agent\.mjs/);
  const evil = { '../machine-agent.mjs': 'a'.repeat(64) };
  assert.throws(() => checkFiles({ version: filesVersion(evil), files: evil }), /only machine-agent\.mjs/);
  const upper = { [AGENT]: 'A'.repeat(64) };
  assert.throws(() => checkFiles({ version: filesVersion(upper), files: upper }), /not a SHA-256/);
  assert.throws(() => checkFiles({ ...ok, version: '000000000000' }), /version doesn't match/);
  assert.throws(() => checkFiles(null), /no files/);
});

test('a new version: fetched and checked, swapped in with the old kept, then it starts again', async () => {
  const s = setup();
  try {
    await s.updater.want(s.want);
    assert.deepEqual(s.fetched, ['/machine-agent.mjs']);
    assert.deepEqual(s.exits, [UPDATED]);
    assert.equal(readFileSync(s.file, 'utf8'), 'new agent');
    assert.equal(readFileSync(`${s.file}.old`, 'utf8'), 'old agent');
    assert.ok(!readdirSync(s.dir).some((f) => f.endsWith('.new')));
    assert.ok(
      s.inits.every((i) => i?.redirect === 'error'),
      'a redirect away from Citadel is refused, not followed',
    );
    assert.equal(s.reports.at(-1)?.state, 'updating');
    // Started again and connected: the old copy goes, and Citadel hears it is current.
    const again = s.make(true, () => assert.fail('no update left'));
    again.connected();
    assert.deepEqual(readdirSync(s.dir), [AGENT], 'only the agent is left');
    await again.want(s.want);
    assert.deepEqual(s.reports.at(-1), { version: s.want.version, state: 'current', why: '' });
  } finally {
    s.done();
  }
});

test("a download that doesn't match its SHA-256, or doesn't come, leaves the file as it was and says why", async () => {
  const s = setup();
  try {
    s.served['/machine-agent.mjs'] = 'tampered';
    await s.updater.want(s.want);
    assert.deepEqual(s.exits, []);
    assert.equal(readFileSync(s.file, 'utf8'), 'old agent');
    assert.deepEqual(readdirSync(s.dir), [AGENT]);
    assert.equal(s.reports.at(-1)?.state, 'failed');
    assert.match(s.reports.at(-1)!.why, /doesn't match its SHA-256.*the old agent runs on/);
    assert.equal(s.reports.at(-1)?.version, filesVersion({ [AGENT]: sha256('old agent') }), 'the version it still runs');
    // Not again until the retry is due; then it fails the same way while Citadel is away.
    s.fetched.length = 0;
    await s.updater.check();
    assert.deepEqual(s.fetched, []);
    delete s.served['/machine-agent.mjs'];
    s.tick(UPDATE_RETRY_MS + 1);
    await s.updater.check();
    assert.match(s.reports.at(-1)!.why, /Citadel answered 404/);
    // Citadel back with the right file: it swaps.
    s.served['/machine-agent.mjs'] = 'new agent';
    s.tick(UPDATE_RETRY_MS + 1);
    await s.updater.check();
    assert.deepEqual(s.exits, [UPDATED]);
  } finally {
    s.done();
  }
});

test('it waits while a task, a turn or an MCP session runs, and swaps once nothing does', async () => {
  const s = setup();
  try {
    s.state.busy = 'a workspace task';
    await s.updater.want(s.want);
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(s.reports.at(-1), { version: filesVersion({ [AGENT]: sha256('old agent') }), state: 'waiting', why: 'waits for a workspace task' });
    assert.deepEqual(s.state.drains, [], 'new tasks still start while the wait is short');
    s.state.busy = null;
    await s.updater.check();
    assert.deepEqual(s.exits, [UPDATED]);
  } finally {
    s.done();
  }
});

test('a task that starts while the new file downloads holds the swap: nothing is swapped and it waits', async () => {
  const s = setup();
  try {
    s.state.onGet = () => void (s.state.busy = '1 minion turn');
    await s.updater.want(s.want);
    assert.deepEqual(s.fetched, ['/machine-agent.mjs']);
    assert.deepEqual(s.exits, [], 'no restart under the turn');
    assert.equal(readFileSync(s.file, 'utf8'), 'old agent');
    assert.deepEqual(readdirSync(s.dir), [AGENT], 'no half swap left');
    assert.deepEqual(s.reports.at(-1)?.state, 'waiting');
    assert.match(s.reports.at(-1)!.why, /1 minion turn/);
    // Not a failure: once the turn ends the next look swaps, with no retry wait.
    s.state.onGet = () => {};
    s.state.busy = null;
    await s.updater.check();
    assert.deepEqual(s.exits, [UPDATED]);
  } finally {
    s.done();
  }
});

test('waiting past the drain, it takes no new task and stops waiting for MCP sessions, which reconnect; a build always holds it', async () => {
  const s = setup();
  try {
    // An MCP session that never closes, as on a box a minion keeps using.
    s.state.busy = (draining) => (draining ? null : '1 MCP session');
    await s.updater.want(s.want);
    assert.equal(s.reports.at(-1)?.state, 'waiting');
    s.tick(UPDATE_DRAIN_MS - 1);
    await s.updater.check();
    assert.deepEqual([s.exits, s.state.drains], [[], []], 'not yet');
    s.tick(2);
    await s.updater.check();
    assert.deepEqual(s.state.drains[0], true, 'new workspace tasks wait');
    assert.deepEqual(s.exits, [UPDATED]);

    // A build is failed by a restart: it holds the swap past the drain too.
    const b = setup();
    try {
      b.state.busy = '1 build';
      await b.updater.want(b.want);
      b.tick(UPDATE_DRAIN_MS + 1);
      await b.updater.check();
      assert.deepEqual(b.exits, []);
      assert.equal(b.state.drains.at(-1), true);
      b.state.busy = null;
      await b.updater.check();
      assert.deepEqual(b.exits, [UPDATED]);
    } finally {
      b.done();
    }
  } finally {
    s.done();
  }
});

test("an agent started without its supervisor doesn't swap, as it couldn't start itself again", async () => {
  const s = setup();
  try {
    await s.make(false, () => assert.fail('no swap')).want(s.want);
    assert.deepEqual(s.fetched, []);
    assert.match(s.reports.at(-1)!.why, /without --supervise/);
  } finally {
    s.done();
  }
});

test('the supervisor starts it again on UPDATED, rolls back a version that ends before it connects, and passes any other end on', async () => {
  const s = setup();
  try {
    await s.updater.want(s.want);
    const ends = [UPDATED, 3, 0];
    const started: string[][] = [];
    const lines: string[] = [];
    const start = (args: string[]) => {
      started.push([...args, readFileSync(s.file, 'utf8')]);
      const child = new EventEmitter() as ChildProcess;
      setImmediate(() => child.emit('exit', ends.shift()));
      return child;
    };
    assert.equal(await supervise(['http://citadel.test', 'ccm_1_x', '--config', 'c.json', '--', 'godot'], { file: s.file, log: (l: string) => lines.push(l), start }), 0);
    assert.deepEqual(
      started.map((a) => a.at(-1)),
      ['new agent', 'new agent', 'old agent'],
    );
    // --supervised goes before any "--", where the agent reads its own options.
    assert.deepEqual(started[0].slice(0, -1), [s.file, '--supervised', 'http://citadel.test', 'ccm_1_x', '--config', 'c.json', '--', 'godot']);
    assert.match(lines.join('\n'), /stopped before it connected \(exit 3\)/);
    // The old version, connected again, doesn't take the version that failed.
    const old = s.make(true, () => assert.fail('not the failed version again'));
    s.fetched.length = 0;
    await old.want(s.want);
    assert.deepEqual(s.fetched, []);
    assert.match(s.reports.at(-1)!.why, new RegExp(`version ${s.want.version} stopped before it connected \\(exit 3\\)`));
    assert.equal(rollBack(s.file, 1), false, 'nothing under way');
  } finally {
    s.done();
  }
});

test('a new version that runs on but never connects is stopped after connectMs and rolled back', async () => {
  const s = setup();
  try {
    await s.updater.want(s.want);
    const started: string[] = [];
    const lines: string[] = [];
    const start = () => {
      started.push(readFileSync(s.file, 'utf8'));
      const child = new EventEmitter() as ChildProcess;
      // The new one hangs until killed; the old one, back, ends at once.
      child.kill = () => (setImmediate(() => child.emit('exit', null)), true);
      if (started.length > 1) setImmediate(() => child.emit('exit', 0));
      return child;
    };
    assert.equal(await supervise([], { file: s.file, log: (l: string) => lines.push(l), start, connectMs: 20 }), 0);
    assert.deepEqual(started, ['new agent', 'old agent']);
    assert.match(lines.join('\n'), /hasn't connected in .* minutes: stopping it[\s\S]*stopped before it connected \(exit 1\)/);
    assert.ok(existsSync(join(s.dir, 'machine-agent.update-failed.json')), 'that version is not taken again');
  } finally {
    s.done();
  }
});

test('a swap cut off part way (the PC went down) goes back to the old file as the supervisor starts', async () => {
  const s = setup();
  try {
    // What a swap leaves after the copy, before the rename: the old file kept, the update marked not yet swapped.
    copyFileSync(s.file, `${s.file}.old`);
    writeFileSync(s.file, 'half');
    writeFileSync(join(s.dir, 'machine-agent.update.json'), JSON.stringify({ from: 'aaaaaaaaaaaa', to: s.want.version, swapped: false }));
    const lines: string[] = [];
    const seen: string[] = [];
    const start = () => {
      seen.push(readFileSync(s.file, 'utf8'));
      const child = new EventEmitter() as ChildProcess;
      setImmediate(() => child.emit('exit', 0));
      return child;
    };
    await supervise([], { file: s.file, log: (l: string) => lines.push(l), start });
    assert.deepEqual(seen, ['old agent']);
    assert.deepEqual(readdirSync(s.dir), [AGENT], 'not marked failed: it is tried again once connected');
    assert.match(lines.join('\n'), /cut off part way/);
  } finally {
    s.done();
  }
});

test('Citadel sends a self-updating machine agent its manifest on connect and after a reload that changed it; only one from before shows Update', () => {
  const store = new Store(':memory:');
  const streams: EventEmitter[] = [];
  const stream = () => {
    const res = Object.assign(new EventEmitter(), {
      written: [] as string[],
      writeHead() {},
      write(w: string) {
        this.written.push(w);
        return true;
      },
      end() {},
    });
    streams.push(res);
    return res;
  };
  try {
    const relay = new MachineRelay(store, () => {});
    let files = manifest('a');
    relay.agentFiles = () => files;
    const user = store.createUser({ name: 'Cara', login: 'cara', admin: true }).id;
    const desk = store.createMachine('desk', 'x', 'Cara', user);
    const old = store.createMachine('old', 'y', 'Cara', user);
    const res = stream();
    relay.connectAgent(desk, res as never, { host: 'desk', command: 'what is ticked on the Machines page', managed: true, selfUpdate: true });
    const sent = () => res.written.filter((w) => w.includes('"files"')).map((w) => JSON.parse(w.slice(6)).files.version);
    assert.deepEqual(sent(), [files.version]);
    relay.pushAgentFiles();
    assert.deepEqual(sent(), [files.version], 'a reload that changed nothing sends nothing');
    files = manifest('b');
    relay.pushAgentFiles();
    assert.deepEqual(sent(), [manifest('a').version, files.version]);

    const oldRes = stream();
    relay.connectAgent(old, oldRes as never, { host: 'old', command: 'what is ticked on the Machines page', managed: true });
    assert.ok(!oldRes.written.some((w) => w.includes('"files"')), 'one from before is sent no manifest');
    // Both report an old agent version: only the one that can't update itself shows Update.
    const report = { os: 'windows', agent: 6 };
    relay.setInfo(desk, { v: 2, found: [], report });
    relay.setInfo(old, { v: 2, found: [], report });
    const row = (id: number) => relay.list().find((m) => m.id === id)!;
    assert.equal(row(desk.id).update, false, 'it updates itself: no Update');
    assert.equal(row(old.id).update, true, 'from before: Update, the last time');
    assert.deepEqual([row(desk.id).agent_self_update, row(old.id).agent_self_update], [true, false], 'the Agent line shows from connect on, Checking until its first report');

    assert.ok(relay.agentUpdated(desk.id, runnerUpdate({ version: 'abcdef012345', state: 'failed', why: 'a\nb' }, 5)));
    assert.deepEqual(row(desk.id).agent_update, { version: 'abcdef012345', state: 'failed', why: 'a b', at: 5 });
    assert.equal(relay.agentUpdated(9999, runnerUpdate({ version: 'abcdef012345', state: 'current' })), false, 'not connected');
  } finally {
    for (const r of streams) r.emit('close');
  }
});

test("an agent that can't update itself doesn't take a live self-updating agent's row: it is told to wait, and the row keeps no Update", (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const store = new Store(':memory:');
  const streams: (EventEmitter & { written: string[]; ended: boolean; status?: number })[] = [];
  const stream = () => {
    const res = Object.assign(new EventEmitter(), {
      written: [] as string[],
      ended: false,
      status: undefined as number | undefined,
      writeHead(code: number) {
        this.status = code;
      },
      write(w: string) {
        this.written.push(w);
        return true;
      },
      end() {
        this.ended = true;
      },
    });
    streams.push(res);
    return res;
  };
  try {
    const relay = new MachineRelay(store, () => {});
    relay.agentFiles = () => manifest('a');
    const user = store.createUser({ name: 'Cara', login: 'cara', admin: true }).id;
    const desk = store.createMachine('desk', 'x', 'Cara', user);
    const live = stream();
    relay.connectAgent(desk, live as never, { host: 'DESK', command: 'what is ticked on the Machines page', managed: true, selfUpdate: true });
    relay.setInfo(desk, { v: 2, found: [], report: { os: 'windows', agent: AGENT_VERSION } });
    // A stray older copy on the same PC with the same token (#2372: a second task, unsupervised, holding agent 5).
    const stray = stream();
    relay.connectAgent(desk, stray as never, { host: 'DESK', command: 'what is ticked on the Machines page', managed: true });
    const said = (s: { written: string[] }) => s.written.filter((w) => w.startsWith('data: ')).map((w) => JSON.parse(w.slice(6)));
    assert.ok(!said(live).some((m) => m.replaced), 'the self-updating agent keeps its row');
    assert.deepEqual(said(stray), [{ replaced: true, by: 'DESK' }], 'the stray is told another agent has it, so it waits, with no hello to report after');
    assert.ok(stray.ended, "the stray's stream is closed");
    assert.equal(stray.status, 200, 'an ok answer, so the old agent reads the message and waits instead of retrying at once');
    const row = relay.list().find((m) => m.id === desk.id)!;
    assert.deepEqual([row.update, row.agent_self_update], [false, true], 'the row stays on the self-updating agent: no Update');

    // While it beats, the stray stays off.
    t.mock.timers.tick(30_000);
    relay.beat(desk);
    t.mock.timers.tick(30_000);
    const stray2 = stream();
    relay.connectAgent(desk, stray2 as never, { host: 'DESK', command: 'what is ticked on the Machines page', managed: true });
    assert.deepEqual(said(stray2), [{ replaced: true, by: 'DESK' }], '30 s after a beat the self-updating agent is still live');
    // Its beats stopped: it may be gone unseen, so the older agent may take the row rather than leave it offline.
    t.mock.timers.tick(30_000);
    const late = stream();
    relay.connectAgent(desk, late as never, { host: 'DESK', command: 'what is ticked on the Machines page', managed: true });
    assert.ok(
      said(live).some((m) => m.replaced),
      'with no beat for 60 s, a newer connection wins as before',
    );
    assert.ok(said(late).some((m) => m.hello));

    // A self-updating newcomer replaces as before.
    const again = stream();
    relay.connectAgent(desk, again as never, { host: 'DESK', command: 'what is ticked on the Machines page', managed: true, selfUpdate: true });
    assert.ok(
      said(late).some((m) => m.replaced),
      'a self-updating newcomer replaces as before',
    );
    assert.ok(said(again).some((m) => m.hello));
  } finally {
    for (const r of streams) r.emit('close');
  }
});

test('end to end: a supervised machine agent takes a new machine-agent.mjs from Citadel, starts again on it and says it is current', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-update-e2e-'));
  const installed = join(root, 'agent');
  mkdirSync(installed);
  copyFileSync(join(repo, 'public', AGENT), join(installed, AGENT));
  // Citadel's copy is the same agent with one line more.
  const newer = `${readFileSync(join(repo, 'public', AGENT), 'utf8')}\n// the newer one\n`;
  const want = manifest(newer);
  const connects: string[] = [];
  const updates: { state: string; version: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/machine-agent.mjs') return void res.end(newer);
      if (req.url === '/api/machines/agent-update') updates.push(JSON.parse(body));
      if (!req.url?.startsWith('/api/machines/connect')) return void res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      connects.push(req.url);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ hello: 'pc' })}\n\ndata: ${JSON.stringify({ files: want })}\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const agent = spawn(process.execPath, [join(installed, AGENT), '--supervise', `http://127.0.0.1:${port}`, 'ccm_1_test', '--config', join(installed, 'machine-agent.json'), '--log', join(root, 'agent.log')], { stdio: 'ignore' });
  try {
    await until('the agent to say it is current after starting again', async () => updates.some((u) => u.state === 'current'));
    assert.equal(readFileSync(join(installed, AGENT), 'utf8'), newer);
    assert.equal(connects.length, 2, 'it connected, updated and connected again');
    assert.ok(connects.every((u) => u.includes('update=1')));
    assert.equal(updates.find((u) => u.state === 'current')?.version, want.version);
    assert.ok(!existsSync(join(installed, `${AGENT}.old`)), 'the old copy goes once the new one connected');
    assert.match(readFileSync(join(root, 'agent.log'), 'utf8'), /Swapped in version .*starting again on it/);
  } finally {
    await stopProcs([agent]);
    await until('the supervised child to stop with it', async () => !(await psList()).split('\n').some((l) => l.includes(installed) && l.includes('--supervised')));
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

const psList = () =>
  new Promise<string>((done) => {
    const p = spawn('ps', ['-eo', 'args'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('close', () => done(out));
  });
