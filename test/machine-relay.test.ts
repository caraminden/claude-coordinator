// The app's half of a lent machine (src/machines.ts MachineRelay), with the agent's and the proxies' streams faked:
// what each side is told when the other goes away.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, mock, test } from 'node:test';
import { Store } from '../src/db.ts';
import { cleanLend, MachineRelay } from '../src/machines.ts';

/** The store's one person, made when there is none: a machine needs an owner. */
const owner = (store: Store): number => (store.listUsers()[0] ?? store.createUser({ name: 'Cara', login: 'cara', admin: true })).id;

/** An event stream: what the app writes to it, parsed, and whether it was ended. */
function stream() {
  const res = new EventEmitter() as EventEmitter & ServerResponse & { sent: any[]; ended: boolean };
  res.sent = [];
  res.ended = false;
  Object.assign(res, {
    writableLength: 0,
    writeHead() {},
    write(chunk: string) {
      if (res.ended) throw new Error('write after end');
      for (const line of String(chunk).split('\n')) if (line.startsWith('data: ')) res.sent.push(JSON.parse(line.slice(6)));
      return true;
    },
    end(chunk?: string) {
      if (res.ended) return;
      if (chunk) res.write(chunk);
      res.ended = true;
      res.emit('close');
    },
  });
  return res;
}

const relays: { relay: MachineRelay; store: Store }[] = [];
afterEach(() => {
  for (const { relay, store } of relays.splice(0)) for (const m of store.listMachines()) relay.disconnect(m.id);
});

function world() {
  const store = new Store(':memory:');
  const relay = new MachineRelay(store, () => {});
  relays.push({ relay, store });
  const box = store.createMachine('box', 'x', 'Cara', owner(store));
  return { store, relay, box };
}

test("when a machine's MCP server exits, its proxy is told so before its stream ends, so it does not reconnect", () => {
  const { relay, box } = world();
  relay.connectAgent(box, stream(), { host: 'h', command: 'fake-mcp' });
  const proxy = stream();
  assert.equal(relay.openSession(box.id, { ticketId: 1, projectId: 1 }, 'mcp', '#1', proxy), true);
  const session = proxy.sent[0].session;
  assert.equal(relay.fromAgent(box, session, { closed: true }), true);
  assert.equal(proxy.ended, true);
  assert.deepEqual(proxy.sent.at(-1), { closed: true });
});

test("when the agent goes away, its proxies' streams just end: they reconnect once it is back", () => {
  const { relay, box } = world();
  relay.connectAgent(box, stream(), { host: 'h', command: 'fake-mcp' });
  const proxy = stream();
  relay.openSession(box.id, { ticketId: 1, projectId: 1 }, 'mcp', '#1', proxy);
  relay.disconnect(box.id);
  assert.equal(proxy.ended, true);
  assert.deepEqual(
    proxy.sent.map((m) => Object.keys(m)),
    [['session']],
  );
});

test("a drop counts the tool connections of minions it cut, never Citadel's own checks (#3150)", () => {
  const { relay, box } = world();
  const agent = () => relay.connectAgent(box, stream(), { host: 'h', command: 'fake-mcp' });
  agent();
  relay.openSession(box.id, { check: 1 }, 'mcp', 'a check', stream());
  relay.disconnect(box.id);
  agent();
  relay.openSession(box.id, { check: 1 }, 'mcp', 'a check', stream());
  relay.openSession(box.id, { ticketId: 1, projectId: 1 }, 'mcp', '#1', stream());
  relay.disconnect(box.id);
  agent();
  assert.deepEqual(
    relay.drops(box.id, 0).list.map((d) => d.cut),
    [0, 1],
  );
});

test('a managed machine names the MCP server it lends, to a starting turn and on the session it opens (2MA6)', () => {
  const { relay, store, box } = world();
  relay.connectAgent(box, stream(), { host: 'h', command: '', managed: true });
  relay.setInfo(store.getMachine(box.id)!, { v: 2, found: [{ name: 'blender' }, { name: 'godot-ai' }] });
  const opened = () => {
    const proxy = stream();
    assert.equal(relay.openSession(box.id, { ticketId: 1, projectId: 1 }, 'mcp', '#1', proxy), true);
    return [relay.online()[0].lent, proxy.sent[0].lent];
  };
  relay.setLend(box.id, { server: 'blender', workspaces: [] });
  assert.deepEqual(opened(), ['blender', 'blender']);
  relay.setLend(box.id, { server: 'godot-ai', workspaces: [] });
  assert.deepEqual(opened(), ['godot-ai', 'godot-ai']);
});

test('with its jobs block broken, a machine still hears of a job it lists, and of no other (2MA10)', () => {
  const { relay, store, box } = world();
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  relay.setInfo(store.getMachine(box.id)!, { v: 2, known_jobs: [{ id: 5, state: 'running' }] });
  assert.equal(relay.sendJob(box.id, { type: 'job.stop', id: 5 }), true);
  assert.deepEqual(agent.sent.at(-1), { job: { type: 'job.stop', id: 5 } });
  assert.equal(relay.sendJob(box.id, { type: 'job.stop', id: 6 }), false);
  relay.setInfo(store.getMachine(box.id)!, { v: 2 });
  assert.equal(relay.sendJob(box.id, { type: 'job.stop', id: 5 }), false, 'it named none: Citadel ends the job itself');
});

test('with no GPU jobs block a machine still hears of a build job (H2), and its builds-only list is reconciled on its own', () => {
  const { relay, store, box } = world();
  const owner = store.createUser({ name: 'Owner', login: 'owner' });
  const p = store.createProject('U', null, owner.id);
  const row = { machine_id: box.id, project_id: p.id, ticket_id: null, contraption_id: null, asked_by: 'x', kind: '{}', kind_hash: 'h', inputs: '[]', limit_s: 60, run_when: 'now', reason: 'r', state: 'queued', created_at: 1 } as const;
  const build = store.addMachineJob({ ...row, kind_name: 'cargo', go: 'builds' });
  const gpu = store.addMachineJob({ ...row, kind_name: 'k', go: 'now' });
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  const seen: unknown[] = [];
  relay.jobHooks = { info: (_m, known, _since, builds) => void seen.push({ known, builds }), offline() {} };
  assert.equal(relay.sendJob(box.id, { type: 'job.stop', id: build.id }), true, 'a build needs no jobs block');
  assert.equal(relay.sendJob(box.id, { type: 'job.stop', id: gpu.id }), false);
  relay.setInfo(store.getMachine(box.id)!, { v: 2, known_builds: [{ id: build.id, state: 'running' }] });
  assert.deepEqual(seen, [{ known: null, builds: [{ id: build.id, state: 'running' }] }]);
});

test('an agent that beats and then goes quiet (a laptop asleep) is dropped within a couple of minutes; one that never beats is kept', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] });
  try {
    const { relay, store, box } = world();
    const old = store.createMachine('old', 'y', 'Cara', owner(store));
    relay.connectAgent(box, stream(), { host: 'h', command: 'fake-mcp' });
    relay.connectAgent(old, stream(), { host: 'h', command: 'fake-mcp' });
    assert.equal(relay.beat(box), true);
    for (let i = 0; i < 4; i++) {
      mock.timers.tick(20_000);
      relay.beat(box);
    }
    assert.equal(relay.isOnline(box.id), true, 'beating: online');
    mock.timers.tick(2 * 60_000);
    assert.equal(relay.isOnline(box.id), false, 'no beat for two minutes: offline');
    assert.equal(relay.isOnline(old.id), true, 'an agent from before beats is never dropped for missing them');
    assert.equal(relay.beat(box), false, 'a beat from a dropped agent says so');
  } finally {
    mock.timers.reset();
  }
});

test('a second PC on the same token stays off while the first is live (#2416), and takes over once the first goes quiet, telling it so', () => {
  mock.timers.enable({ apis: ['Date'] });
  try {
    const { relay, box } = world();
    const first = stream();
    relay.connectAgent(box, first, { host: 'laptop', command: 'fake-mcp' });
    const second = stream();
    relay.connectAgent(box, second, { host: 'desktop', command: 'fake-mcp' });
    assert.equal(first.ended, false, 'the live copy keeps the row');
    assert.equal(second.ended, true);
    assert.deepEqual(second.sent.at(-1), { replaced: true, standby: true, by: 'laptop' });
    mock.timers.tick(46_000); // past BEAT_LATE_MS with no beat
    relay.connectAgent(box, stream(), { host: 'desktop', command: 'fake-mcp' });
    assert.equal(first.ended, true);
    assert.deepEqual(first.sent.at(-1), { replaced: true, by: 'desktop' });
    assert.equal(relay.isOnline(box.id), true);
  } finally {
    mock.timers.reset();
  }
});

test('two copies on one token (#2416): the card shows both, Keep this one turns the other away for good, either way round', () => {
  mock.timers.enable({ apis: ['Date'] });
  try {
    const { relay, box, store } = world();
    const laptop = stream();
    relay.connectAgent(box, laptop, { host: 'laptop', command: 'fake-mcp', instance: 'aaaa', path: 'C:\\a' });
    relay.connectAgent(box, stream(), { host: 'desktop', command: 'fake-mcp', instance: 'bbbb', path: 'C:\\b', boot: true });
    const row = () => relay.view(store.getMachine(box.id)!);
    assert.deepEqual(row().copies, { here: { host: 'laptop', instance: 'aaaa', path: 'C:\\a', boot: false }, other: { host: 'desktop', instance: 'bbbb', path: 'C:\\b', boot: true, seen: Date.now() }, picked: false, kept: null });
    assert.equal(row().signed_out, false);
    assert.equal(relay.keepCopy(box, { host: 'nowhere', instance: '' }), false, 'a copy that is not on the card');
    // Keep that one: the connected copy is told it is kept off and dropped, and the kept one takes the row on its next try.
    assert.equal(relay.keepCopy(box, { host: 'desktop', instance: 'bbbb' }), true);
    assert.equal(laptop.ended, true);
    assert.deepEqual(laptop.sent.at(-1), { replaced: true, standby: true, by: 'desktop' });
    const desktop = stream();
    relay.connectAgent(box, desktop, { host: 'desktop', command: 'fake-mcp', instance: 'bbbb', boot: true });
    assert.equal(desktop.ended, false);
    assert.equal(row().signed_out, true, 'the boot copy holds it: Needs you to sign in');
    assert.deepEqual(row().copies?.picked, true);
    // The laptop stays off even once the desktop goes quiet: its owner turned it away.
    mock.timers.tick(60_000);
    const again = stream();
    relay.connectAgent(box, again, { host: 'laptop', command: 'fake-mcp', instance: 'aaaa' });
    assert.equal(again.ended, true);
    assert.deepEqual(again.sent.at(-1), { replaced: true, standby: true, by: 'desktop' });
    // Keep this one, back the other way: the pick is kept in the store and the desktop is the one turned away now.
    assert.equal(relay.keepCopy(box, { host: 'laptop', instance: 'aaaa' }), true);
    assert.deepEqual(store.getSetting(`machine-kept:${box.id}`), { keep: { host: 'laptop', instance: 'aaaa' }, off: [{ host: 'desktop', instance: 'bbbb' }] });
    assert.equal(desktop.ended, true);
    relay.connectAgent(box, stream(), { host: 'laptop', command: 'fake-mcp', instance: 'aaaa' });
    assert.equal(relay.isOnline(box.id), true);
    // A contender not seen for 5 minutes leaves the card.
    mock.timers.tick(5 * 60_000 + 1);
    assert.equal(row().copies, null);
  } finally {
    mock.timers.reset();
  }
});

test('the same install reconnecting takes its own row back at once (#2416), and an agent from before (no install id) on the same PC too', () => {
  const { relay, box } = world();
  const first = stream();
  relay.connectAgent(box, first, { host: 'pc', command: 'fake-mcp', instance: 'aaaa' });
  const again = stream();
  relay.connectAgent(box, again, { host: 'PC', command: 'fake-mcp', instance: 'aaaa' });
  assert.equal(first.ended, true);
  assert.equal(again.ended, false);
  const old = stream();
  relay.connectAgent(box, old, { host: 'pc', command: 'fake-mcp' });
  assert.equal(again.ended, true);
  assert.equal(old.ended, false);
});

test('at shutdown every agent and runner agent is told Citadel is restarting (#2416), so they redial at once', () => {
  const { relay, box } = world();
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'pc', command: 'fake-mcp' });
  const runner = stream();
  relay.connectAgent(box, runner, { host: 'pc', command: '', runners: true, os: 'windows' });
  relay.restarting();
  assert.deepEqual(agent.sent.at(-1), { restarting: true });
  assert.deepEqual(runner.sent.at(-1), { restarting: true });
  assert.ok(agent.ended && runner.ended, 'the streams end with it, so it is flushed and they redial now, not at the exit');
});

test("an agent from before (#2372) on another PC is kept off and shown on the card as the second copy (#2416); one on the same PC isn't", () => {
  const { relay, box, store } = world();
  relay.connectAgent(box, stream(), { host: 'laptop', command: 'fake-mcp', instance: 'aaaa', selfUpdate: true });
  const old = stream();
  relay.connectAgent(box, old, { host: 'laptop', command: 'fake-mcp' });
  assert.equal(old.ended, true);
  assert.equal(relay.view(store.getMachine(box.id)!).copies, null, 'an old copy on the same PC is just a stray');
  const elsewhere = stream();
  relay.connectAgent(box, elsewhere, { host: 'desktop', command: 'fake-mcp' });
  assert.equal(elsewhere.ended, true);
  assert.deepEqual(elsewhere.sent.at(-1), { replaced: true, by: 'laptop' });
  assert.equal(relay.view(store.getMachine(box.id)!).copies?.other.host, 'desktop');
});

test("a ticked folder the agent no longer lists is unticked on its next report, unless the report can't tell (#2793)", () => {
  const { relay, box, store } = world();
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  const w = (...names: string[]) => names.map((name) => ({ name, path: `/w/${name}`, tasks: [] }));
  const report = (body: object) => (relay.setInfo(store.getMachine(box.id)!, { v: 2, ...body }), relay.view(store.getMachine(box.id)!).lend);
  report({ workspaces: w('a', 'b', 'c') });
  const lend = { server: null, workspaces: ['a', 'b', 'c'], gpu_off: true as const };
  relay.setLend(box.id, lend);
  // A removal whose answer was lost: the next report has no b.
  assert.deepEqual(report({ workspaces: w('a', 'c') }), { ...lend, workspaces: ['a', 'c'] });
  assert.deepEqual(agent.sent.at(-1).lend.workspaces, ['a', 'c'], 'its agent hears it');
  // Still in the config, but its drive is unplugged: the agent names it as a problem.
  assert.deepEqual(report({ workspaces: w('a'), problems: ['workspace c: /w/c does not exist on this computer'] })!.workspaces, ['a', 'c']);
  // No folders at all: the config may be missing or half saved, so an agent says when it read it.
  assert.deepEqual(report({ workspaces: [] })!.workspaces, ['a', 'c']);
  assert.deepEqual(report({ workspaces: [], config_read: true })!.workspaces, []);
});

test('a folder ticked while the MCP server is still being checked is checked next, with no word from the agent (#2944)', async () => {
  const { relay, box, store } = world();
  store.setMachineProjects(box.id, [store.createProject('scheme', null, null).id]);
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  relay.setInfo(store.getMachine(box.id)!, { v: 2, found: [{ name: 'godot-ai' }], workspaces: [{ name: 'w', path: '/w', tasks: [] }] });
  const settle = () => new Promise((r) => setImmediate(r));
  const asked = (server: string, method: string) => agent.sent.filter((m) => m.server === server && m.message?.method === method);
  const answer = async (server: string) => {
    for (const [method, result] of [
      ['initialize', {}],
      ['tools/list', { tools: [{ name: 't' }] }],
    ] as const) {
      const m = asked(server, method).at(-1);
      assert.ok(m, `${server} is asked ${method}`);
      relay.fromAgent(box, m.session, { message: { jsonrpc: '2.0', id: m.message.id, result } });
      await settle();
    }
  };
  const status = () => relay.view(store.getMachine(box.id)!).status;

  await settle();
  relay.setLend(box.id, { server: 'godot-ai', workspaces: [] });
  relay.setLend(box.id, { server: 'godot-ai', workspaces: ['w'] });
  assert.equal(asked('ws', 'initialize').length, 0, 'one check at a time');
  await answer('mcp');
  assert.equal(status(), 'checking');
  await answer('ws');
  assert.equal(status(), 'ready');
  assert.deepEqual([asked('mcp', 'initialize').length, asked('ws', 'initialize').length], [1, 1], 'each is started once');
});

test("a folder's check that fails while another is ticked does not start the MCP server again (#2944)", async () => {
  const { relay, box, store } = world();
  const settle = () => new Promise((r) => setImmediate(r));
  // Its MCP server passed its check before this connection.
  const at = Date.now() - 60_000;
  store.updateMachine(box.id, { lend: JSON.stringify({ server: 'godot-ai', workspaces: [] }), last_check: JSON.stringify({ at, results: [{ server: 'mcp', ok: true, tools: ['t'], error: null, ms: 1 }] }) });
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  const folder = (name: string) => ({ name, path: `/${name}`, tasks: [] });
  relay.setInfo(store.getMachine(box.id)!, { v: 2, found: [{ name: 'godot-ai' }], workspaces: [folder('a'), folder('b')] });
  relay.setLend(box.id, { server: 'godot-ai', workspaces: ['a'] });
  relay.setLend(box.id, { server: 'godot-ai', workspaces: ['a', 'b'] });
  const started = () => agent.sent.filter((m) => m.message?.method === 'initialize').map((m) => m.server);
  assert.deepEqual(started(), ['ws']);
  const { session, message } = agent.sent.find((m) => m.message?.method === 'initialize');
  relay.fromAgent(box, session, { message: { jsonrpc: '2.0', id: message.id, error: { message: 'broken' } } });
  await settle();
  assert.deepEqual(
    relay.lastCheck(box.id)!.results.map((r) => [r.server, r.ok]),
    [
      ['mcp', true],
      ['ws', false],
    ],
  );
  assert.equal(relay.lastCheck(box.id)!.at, at, 'the time of the last whole check stands');
  assert.deepEqual(started(), ['ws']);
});

/** A connected machine with an MCP server ticked and its check begun; `folder` ticks one as well. */
async function midCheck(folder: boolean) {
  const { relay, box, store } = world();
  store.setMachineProjects(box.id, [store.createProject('scheme', null, null).id]);
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  relay.setInfo(store.getMachine(box.id)!, { v: 2, found: [{ name: 'godot-ai' }, { name: 'blender' }], workspaces: [{ name: 'w', path: '/w', tasks: [] }] });
  const settle = () => new Promise((r) => setImmediate(r));
  await settle();
  const lend = (server: string | null, workspaces: string[] = []) => relay.setLend(box.id, { server, workspaces });
  const started = () => agent.sent.filter((m) => m.message?.method === 'initialize').map((m) => m.server);
  const answer = async () => {
    for (const [method, result] of [
      ['initialize', {}],
      ['tools/list', { tools: [{ name: 't' }] }],
    ] as const) {
      const m = agent.sent.filter((x) => x.message?.method === method).at(-1);
      relay.fromAgent(box, m.session, { message: { jsonrpc: '2.0', id: m.message.id, result } });
      await settle();
    }
  };
  const row = () => relay.view(store.getMachine(box.id)!);
  const kept = () => (relay.lastCheck(box.id)?.results ?? []).map((r) => [r.server, r.ok]);
  lend('godot-ai', folder ? ['w'] : []);
  assert.deepEqual(started(), ['mcp']);
  const report = (workspaces: object[]) => relay.setInfo(store.getMachine(box.id)!, { v: 2, found: [{ name: 'godot-ai' }], workspaces, config_read: true });
  const end = (server: 'mcp' | 'ws') => relay.endServer(box.id, server);
  return { lend, started, answer, settle, row, kept, report, end };
}

test('an MCP server swapped away and back while it is being checked is checked again, not kept as failed (#2950)', async () => {
  const { lend, started, answer, settle, row, kept } = await midCheck(false);
  lend('blender');
  lend('godot-ai');
  await settle();
  assert.deepEqual(kept(), [], 'the check Citadel cut short says nothing');
  assert.equal(row().status, 'checking');
  assert.deepEqual(started(), ['mcp', 'mcp']);
  await answer();
  assert.equal(row().status, 'ready');
  assert.deepEqual(started(), ['mcp', 'mcp'], 'started once more, no loop');
});

test('a folder unticked before or during its check is not kept as failed, and ticked again it is checked (#2950)', async () => {
  for (const during of [false, true]) {
    const { lend, started, answer, settle, row, kept } = await midCheck(true);
    if (during) await answer();
    lend('godot-ai');
    if (!during) await answer();
    await settle();
    assert.deepEqual(kept(), [['mcp', true]]);
    assert.equal(row().status, 'ready');
    lend('godot-ai', ['w']);
    assert.equal(row().status, 'checking');
    await answer();
    assert.equal(row().status, 'ready');
    assert.deepEqual(started(), during ? ['mcp', 'ws', 'ws'] : ['mcp', 'ws']);
  }
});

test('a folder unticked and ticked again before its turn in the check is started once (#2950)', async () => {
  const { lend, started, answer, row } = await midCheck(true);
  lend('godot-ai');
  lend('godot-ai', ['w']);
  await answer();
  await answer();
  assert.equal(row().status, 'ready');
  assert.deepEqual(started(), ['mcp', 'ws']);
});

test('a folder gone from the computer mid-check is not kept as failed (#2950)', async () => {
  const { started, answer, settle, row, kept, report } = await midCheck(true);
  await answer();
  report([]);
  await settle();
  assert.deepEqual(kept(), [['mcp', true]]);
  assert.equal(row().status, 'ready');
  assert.deepEqual(started(), ['mcp', 'ws']);
});

test('a server still offered whose sessions Citadel ends mid-check is checked again when that check ends (#2950)', async () => {
  const { started, answer, settle, row, end } = await midCheck(true);
  await answer();
  end('ws');
  await settle();
  assert.deepEqual(started(), ['mcp', 'ws', 'ws']);
  await answer();
  assert.equal(row().status, 'ready');
});

test('everything unticked mid-check keeps no result, and the row says nothing is ticked (#2950)', async () => {
  const { lend, started, settle, row, kept } = await midCheck(true);
  lend(null);
  await settle();
  assert.deepEqual(kept(), []);
  assert.match(JSON.stringify(row()), /Lends nothing: nothing is ticked/);
  assert.deepEqual(started(), ['mcp']);
});

test('the GPU jobs switch (#1175): off, run-gpu is refused before it reaches the machine and a running one is stopped', async () => {
  const { relay, box, store } = world();
  const scheme = store.createProject('scheme', null, null); // id 1, the session's: its GPU jobs role lends it run-gpu (M1)
  store.setMachineProjects(box.id, [scheme.id]);
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  relay.setInfo(box, {
    v: 2,
    workspaces: [
      {
        name: 'w',
        tasks: [
          { name: 'run-gpu', run: ['gpu.ps1'] },
          { name: 'run', run: ['run.ps1'] },
        ],
      },
    ],
  });
  relay.setLend(box.id, { server: null, workspaces: ['w'] });
  const proxy = stream();
  assert.equal(relay.openSession(box.id, { ticketId: 1, projectId: 1 }, 'ws', '#1', proxy), true);
  const session = proxy.sent[0].session;
  const task = (id: number, name: string) => relay.fromSession(session, { ticketId: 1, projectId: 1 }, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'run_task', arguments: { workspace: 'w', task: name } } });
  const reached = (id: number) => agent.sent.some((m) => m.session === session && m.message?.id === id);

  // On: it goes through, and the machine's answer that it outlasted the wait names the job.
  task(5, 'run-gpu');
  assert.ok(reached(5));
  relay.fromAgent(box, session, { message: { jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: 'run-gpu in w is still running after 50 s (job ab12cd34). Call job with id "ab12cd34" to wait for it.' }] } } });
  assert.equal(proxy.sent.at(-1).message.id, 5, 'the answer still reaches the turn');

  // Off: Citadel opens a session of its own and stops that job.
  const seen = agent.sent.length;
  relay.setLend(box.id, { server: null, workspaces: ['w'], gpu_off: true });
  const init = agent.sent.slice(seen).find((m) => m.message?.method === 'initialize');
  assert.equal(init.who, 'the GPU jobs switch on the Machines page');
  relay.fromAgent(box, init.session, { message: { jsonrpc: '2.0', id: init.message.id, result: {} } });
  await new Promise((r) => setImmediate(r));
  const stop = agent.sent.find((m) => m.session === init.session && m.message?.method === 'tools/call');
  assert.deepEqual(stop.message.params, { name: 'stop_job', arguments: { id: 'ab12cd34' } });

  // While off, run-gpu is answered with an error at once; other tasks go on.
  task(6, 'run-gpu');
  assert.equal(reached(6), false);
  const refusal = proxy.sent.at(-1).message;
  assert.equal(refusal.id, 6);
  assert.equal(refusal.result.isError, true);
  assert.match(refusal.result.content[0].text, /GPU jobs are switched off for box/);
  task(7, 'run');
  assert.ok(reached(7));
  // GPU jobs on again but lent to no scheme of this session's (M1): refused the same way.
  relay.setLend(box.id, { server: null, workspaces: ['w'] });
  store.setMachineRole(box.id, 'gpu', { projects: [] });
  task(8, 'run-gpu');
  assert.equal(reached(8), false);
  assert.match(proxy.sent.at(-1).message.result.content[0].text, /not lent to this scheme/);
  relay.setLend(box.id, { server: null, workspaces: ['w'], gpu_off: true });

  // A job that outlasts its call's wait after the switch went off is stopped once its id comes back.
  relay.setLend(box.id, { server: null, workspaces: ['w'] });
  task(8, 'run-gpu');
  relay.setLend(box.id, { server: null, workspaces: ['w'], gpu_off: true });
  const late = agent.sent.length;
  relay.fromAgent(box, session, { message: { jsonrpc: '2.0', id: 8, result: { content: [{ type: 'text', text: 'run-gpu in w is still running after 50 s (job 99ff0011).' }] } } });
  assert.ok(agent.sent.slice(late).some((m) => m.message?.method === 'initialize' && m.who === 'the GPU jobs switch on the Machines page'));

  // So is one still waiting in the screen's line (#1422): the switch is checked before it joins, and stops it there too.
  relay.setLend(box.id, { server: null, workspaces: ['w'] });
  task(9, 'run-gpu');
  relay.setLend(box.id, { server: null, workspaces: ['w'], gpu_off: true });
  const queued = agent.sent.length;
  relay.fromAgent(box, session, { message: { jsonrpc: '2.0', id: 9, result: { content: [{ type: 'text', text: 'run-gpu in w is waiting in line for the screen (job 77aa0011), 50 s so far: desktop CI job for GitHub Actions has the screen; it is next, 1 in line.' }] } } });
  const stopper = agent.sent.slice(queued).find((m) => m.message?.method === 'initialize' && m.who === 'the GPU jobs switch on the Machines page');
  relay.fromAgent(box, stopper.session, { message: { jsonrpc: '2.0', id: stopper.message.id, result: {} } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(agent.sent.find((m) => m.session === stopper.session && m.message?.method === 'tools/call').message.params, { name: 'stop_job', arguments: { id: '77aa0011' } });

  // And one still waiting for room on the PC (#3014).
  relay.setLend(box.id, { server: null, workspaces: ['w'] });
  task(10, 'run-gpu');
  relay.fromAgent(box, session, { message: { jsonrpc: '2.0', id: 10, result: { content: [{ type: 'text', text: 'run-gpu in w is waiting for room on this computer (job 55ee0022), 50 s so far.' }] } } });
  const room = agent.sent.length;
  relay.setLend(box.id, { server: null, workspaces: ['w'], gpu_off: true });
  const stopped = [];
  for (const m of agent.sent.slice(room).filter((m) => m.message?.method === 'initialize')) {
    relay.fromAgent(box, m.session, { message: { jsonrpc: '2.0', id: m.message.id, result: {} } });
    await new Promise((r) => setImmediate(r));
    stopped.push(agent.sent.find((x) => x.session === m.session && x.message?.method === 'tools/call')?.message.params.arguments.id);
  }
  assert.ok(stopped.includes('55ee0022'), 'the switch stops it');
});

test("a test box's beats carry who has its screen and who waits (#1422), cut to size, to the Machines page", () => {
  const { relay, box } = world();
  relay.connectAgent(box, stream(), { host: 'h', command: 'fake-mcp' });
  assert.equal(relay.view(box).screen, null, 'nothing said yet');
  const changes: number[] = [];
  Object.assign(relay, { onChange: () => changes.push(1) });
  relay.beat(box, { holder: { what: 'desktop CI job build, run 1', who: 'GitHub Actions (caraminden/peek-auras)', since: 5 }, line: [{ what: 'task run in peek', who: 'Peek Auras #777 (Cara)', since: 6 }, ...Array(60).fill({ what: 'x'.repeat(300), who: 'y', since: 7 })] });
  const screen = relay.view(box).screen!;
  assert.equal(screen.holder!.who, 'GitHub Actions (caraminden/peek-auras)');
  assert.equal(screen.line[0].who, 'Peek Auras #777 (Cara)');
  assert.equal(screen.line.length, 50);
  assert.equal(screen.line[1].what.length, 200);
  relay.beat(box, { holder: { what: 'desktop CI job build, run 1', who: 'GitHub Actions (caraminden/peek-auras)', since: 5 }, line: screen.line });
  assert.equal(changes.length, 1, 'an unchanged screen redraws nothing');
  relay.beat(box, { holder: 'x', line: [5, null] });
  assert.deepEqual(relay.view(box).screen, { holder: null, line: [] });
  relay.beat(box);
  assert.equal(relay.view(box).screen, null, 'a beat that says nothing (an older agent) clears it');
});

test('a lend keeps gpu_off only when it is true', () => {
  assert.deepEqual(cleanLend({ server: null, workspaces: [], gpu_off: true }), { server: null, workspaces: [], gpu_off: true });
  assert.deepEqual(cleanLend({ server: null, workspaces: [], gpu_off: 'yes' }), { server: null, workspaces: [] });
});

test('a machine is testing a ship while one runs on its PC, its WSL distro included (Build 7 T4)', () => {
  const { store, relay } = world();
  const ids = ['pc', 'PC-Ubuntu-24', 'laptop'].map((host, i) => {
    const m = store.createMachine(`m${i}`, `h${i}`, 'Cara', owner(store));
    relay.connectAgent(m, stream(), { host, command: 'worker' });
    return m.id;
  });
  relay.setShips((host) => (host.toLowerCase() === 'pc' ? [{ repo: 'a/b', runner: 'PC' }] : []));
  assert.deepEqual(
    [...ids, 999].map((id) => relay.shipsThere(id)),
    [true, true, false, false],
  );
});

// The ship squeeze and the agents' per-PC ship lists retired with the runner pool (P7, #2426): the server keeps the ships
// for the balancer's worker half and sends them to no agent, one connecting while a ship runs included.
test('ships stay on the server: no runner agent is sent them, at a look or on connecting (P7)', () => {
  const { store, relay } = world();
  const win = store.createMachine('win-runners', 'y', 'Cara', owner(store));
  const wsl = store.createMachine('wsl-runners', 'z', 'Cara', owner(store));
  const windows = stream();
  relay.connectAgent(win, windows, { host: 'pc', command: 'citadel runner agent', runners: true, os: 'windows' });
  relay.setShips(() => [{ repo: 'caraminden/peek-auras', runner: 'pc' }]);
  const linux = stream();
  relay.connectAgent(wsl, linux, { host: 'pc', command: 'citadel runner agent', runners: true, os: 'linux' });
  assert.ok(![...windows.sent, ...linux.sent].some((m) => 'ships' in m));
});

test("a PC's row whose machine agent is off reads offline, whatever its runner agents do; one with only runner agents ever reads as CI (Build 10 H6)", () => {
  const { store, relay } = world();
  const desk = store.createMachine('desk', 'y', 'Cara', owner(store));
  store.updateMachine(desk.id, { report: JSON.stringify({ os: 'windows', threads: 8, memory_gb: 16, disk_gb: 100, gpu: null, v: 5 }) });
  const bare = store.createMachine('bare', 'z', 'Cara', owner(store));
  relay.connectAgent(store.getMachine(desk.id)!, stream(), { host: 'DESK', command: 'citadel runner agent', runners: true, os: 'windows' });
  relay.connectAgent(bare, stream(), { host: 'BARE', command: 'citadel runner agent', runners: true, os: 'linux' });
  const seen = (id: number) => {
    const v = relay.view(store.getMachine(id)!);
    return [v.online, v.runners];
  };
  assert.deepEqual(seen(desk.id), [false, false], 'its person signed out: offline, as any PC');
  assert.deepEqual(seen(bare.id), [true, true]);
});

/** A test box lending workspace w to a minion's turn, with Citadel following its jobs (#1425): what each side was told. */
function followed() {
  const { store, relay, box } = world();
  const owner = store.createProject('Peek', null, null);
  const minion = store.createTicket({ project_id: owner.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setMachineProjects(box.id, [owner.id]);
  const agent = stream();
  relay.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  relay.setInfo(box, { v: 2, workspaces: [{ name: 'w', tasks: [{ name: 'run', run: ['run.ps1'] }] }] });
  relay.setLend(box.id, { server: null, workspaces: ['w'] });
  const wakes: { id: number; text: string }[] = [];
  relay.watchBoxes({ tell: (id, text) => wakes.push({ id, text }), drop: () => {} });
  const holder = { ticketId: minion.id, projectId: owner.id };
  const proxy = stream();
  relay.openSession(box.id, holder, 'ws', '#1', proxy);
  const session = proxy.sent[0].session;
  const say = (s: string, id: number, text: string) => relay.fromAgent(box, s, { message: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } } });
  /** The minion calls a tool and the box answers. */
  const minionCalls = (id: number, name: string, args: object, text: string) => {
    relay.fromSession(session, holder, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    say(session, id, text);
    return proxy.sent.at(-1).message.result.content[0].text as string;
  };
  /** Citadel's own sessions on the box, by who opened them. */
  const opened = (who: RegExp) => agent.sent.filter((m) => m.message?.method === 'initialize' && who.test(m.who));
  /** The box answers Citadel's session's last call, then lets it make its next. */
  const answer = async (s: string, text: string | null) => {
    const last = agent.sent.filter((m) => m.session === s && m.message?.id).at(-1).message;
    if (text === null) relay.fromAgent(box, s, { message: { jsonrpc: '2.0', id: last.id, result: {} } });
    else say(s, last.id, text);
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    return agent.sent.filter((m) => m.session === s && m.message?.id).at(-1).message;
  };
  return { store, relay, box, owner, minion, agent, proxy, wakes, minionCalls, opened, answer };
}

const QUEUED = 'run in w is waiting in line for the screen (job ab12cd34), 50 s so far: desktop CI job for GitHub Actions has the screen; it is next, 1 in line. Nothing has started yet.';
const ROOM = 'run in w is waiting for room on this computer (job ab12cd34), 200 s so far: Citadel is holding it until this computer has room for it. Nothing has started yet.';
const RUNNING = 'run in w is still running after 3 s (job ab12cd34). Call job with id "ab12cd34" to wait for it.';
const ENDED = 'run in w FAILED (exit 2) after 40 s. Job ab12cd34; full log on that computer: C:\\jobs\\ab12cd34.log\n--- last 2 lines ---\nassert failed\nsee above';

test("a minion whose job waits for the test box's screen can end its turn (#1425): Citadel keeps asking after it and messages its chat when it starts and when it ends", async () => {
  const { store, relay, minion, wakes, minionCalls, opened, answer } = followed();
  const reply = minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, QUEUED);
  assert.match(reply, /^run in w is waiting in line.*\n\nCitadel is following job ab12cd34 for you.*you can end your turn now/s, 'the turn is told it can stop');
  assert.deepEqual(
    relay.boxWatches().map((w) => [w.job, w.ticket, w.what]),
    [['ab12cd34', minion.id, 'run in w']],
  );
  assert.equal(store.getSetting<unknown[]>('box-watches')!.length, 1, 'kept for a restart');

  const [init] = opened(/^Citadel, following job ab12cd34 for Peek #1$/);
  let call = await answer(init.session, null);
  assert.deepEqual(call.params, { name: 'job', arguments: { id: 'ab12cd34', wait: 10, lines: 40 } }, 'calling job keeps its place in line');
  call = await answer(init.session, QUEUED);
  assert.deepEqual(call.params.arguments.wait, 10);
  assert.equal(wakes.length, 0, 'still waiting: nothing said');

  call = await answer(init.session, RUNNING);
  assert.equal(call.params.arguments.wait, 50, 'running: it waits as long as the box allows');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].id, minion.id);
  assert.match(wakes[0].text, /^Your job ab12cd34 on box \(run in w\) has started and is running\./);
  await answer(init.session, RUNNING);
  assert.equal(wakes.length, 1, 'its start is told once');

  await answer(init.session, ENDED);
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].text, /^Your job ab12cd34 on box \(run in w\) has ended\. Its report:\n> run in w FAILED \(exit 2\)[^]*> assert failed\n> see above\n\(Quoted from box/);
  assert.deepEqual(relay.boxWatches(), []);
  assert.deepEqual(store.getSetting('box-watches'), []);
});

test("a job waiting for room on the PC is followed through the screen's line to its end, as its reply promises (#3014)", async () => {
  const { relay, wakes, minionCalls, opened, answer } = followed();
  const reply = minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, ROOM);
  assert.match(reply, /Citadel is following job ab12cd34 for you.*you can end your turn now/s);
  assert.deepEqual(
    relay.boxWatches().map((w) => [w.job, w.what]),
    [['ab12cd34', 'run in w']],
  );
  const [init] = opened(/^Citadel, following job ab12cd34 for Peek #1$/);
  await answer(init.session, null);
  for (const waiting of [ROOM, ROOM, QUEUED]) assert.equal((await answer(init.session, waiting)).params.name, 'job', 'it goes on asking, which keeps the job in line');
  assert.equal(relay.boxWatches().length, 1);
  assert.equal(wakes.length, 0);
  await answer(init.session, RUNNING);
  assert.match(wakes[0].text, /^Your job ab12cd34 on box \(run in w\) has started and is running\./);
  await answer(init.session, ENDED);
  assert.match(wakes[1].text, /^Your job ab12cd34 on box \(run in w\) has ended\./);
  assert.deepEqual(relay.boxWatches(), []);
});

test('a followed job that ends before it was seen running is not said to have started (#3014)', async () => {
  const { wakes, minionCalls, opened, answer } = followed();
  minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, ROOM);
  const [init] = opened(/^Citadel, following/);
  await answer(init.session, null);
  await answer(init.session, ENDED.replace('(exit 2)', '(Stopped by the GPU jobs switch on the Machines page)'));
  assert.match(wakes[0].text, /^Your job ab12cd34 on box \(run in w\) has ended\./);
});

test("a minion whose turn is stopped, or that is closed, takes its waiting job out of the screen's line (#1425)", async () => {
  for (const [how, waiting] of [
    ['stopped', QUEUED],
    ['closed', QUEUED],
    ['stopped', ROOM],
    ['closed', ROOM],
  ] as const) {
    const { store, relay, minion, wakes, minionCalls, opened, answer } = followed();
    minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, waiting);
    const [init] = opened(/^Citadel, following/);
    await answer(init.session, null);
    if (how === 'stopped') relay.minionStopped(minion.id);
    else {
      store.updateTicket(minion.id, { status: 'closed' });
      await answer(init.session, waiting);
    }
    const [stopper] = opened(how === 'stopped' ? /^Citadel, for Peek #1 \(its turn was stopped\)$/ : /^Citadel, for Peek #1 \(it was closed\)$/);
    assert.ok(stopper, how);
    assert.deepEqual((await answer(stopper.session, null)).params, { name: 'stop_job', arguments: { id: 'ab12cd34' } });
    assert.deepEqual(relay.boxWatches(), []);
    assert.equal(wakes.length, 0, `${how}: nothing to tell it`);
  }
});

test('a job the minion saw start or end itself is not told again; one the box forgot is (#1425)', async () => {
  const { relay, wakes, minionCalls, opened, answer } = followed();
  minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, QUEUED);
  const [init] = opened(/^Citadel, following/);
  await answer(init.session, null);
  assert.doesNotMatch(minionCalls(6, 'job', { id: 'ab12cd34' }, QUEUED), /Citadel is following/, 'said once, when it queued');
  minionCalls(6, 'job', { id: 'ab12cd34' }, RUNNING);
  await answer(init.session, RUNNING);
  assert.equal(wakes.length, 0, 'it saw the start');
  minionCalls(7, 'job', { id: 'ab12cd34' }, ENDED);
  assert.deepEqual(relay.boxWatches(), [], 'it saw the end');
  assert.equal(wakes.length, 0);

  minionCalls(8, 'run_task', { workspace: 'w', task: 'run' }, QUEUED.replaceAll('ab12cd34', 'cd34ef56'));
  const [again] = opened(/^Citadel, following job cd34ef56/);
  await answer(again.session, null);
  await answer(again.session, 'No job cd34ef56 here. Jobs are forgotten when the agent restarts; their logs stay in C:\\jobs.');
  assert.match(wakes[0].text, /^Your job cd34ef56 on box \(run in w\) is gone: the box's agent restarted and forgot it, so whether it ran is unknown/);
  assert.deepEqual(relay.boxWatches(), []);
});

test('a restart carries on following the jobs it was following (#1425)', async () => {
  const { store, relay, box, minion, minionCalls } = followed();
  minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, QUEUED);
  relay.minionStopped(-1); // someone else's stop changes nothing
  assert.equal(relay.boxWatches().length, 1);
  const next = new MachineRelay(store, () => {});
  relays.push({ relay: next, store });
  const agent = stream();
  next.connectAgent(box, agent, { host: 'h', command: '', managed: true });
  next.setInfo(box, { v: 2, workspaces: [{ name: 'w', tasks: [{ name: 'run', run: ['run.ps1'] }] }] });
  next.setLend(box.id, { server: null, workspaces: ['w'] });
  next.watchBoxes({ tell: () => {}, drop: () => {} });
  assert.deepEqual(
    next.boxWatches().map((w) => [w.job, w.ticket]),
    [['ab12cd34', minion.id]],
  );
  assert.ok(agent.sent.some((m) => m.message?.method === 'initialize' && /^Citadel, following job ab12cd34/.test(m.who)));
  relay.minionStopped(minion.id);
  next.minionStopped(minion.id);
});

test("a job still in line when Citadel's 12 hours of following run out leaves the line, and its minion is told nothing ran (#1819)", async () => {
  for (const started of [false, true]) {
    const { store, relay, box, minion, minionCalls } = followed();
    minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, QUEUED);
    const old = relay.boxWatches().map((w) => ({ ...w, since: Date.now() - 13 * 3_600_000, ...(started ? { started: true } : {}) }));
    relay.minionStopped(-1);
    store.setSetting('box-watches', old);
    const next = new MachineRelay(store, () => {});
    relays.push({ relay: next, store });
    const agent = stream();
    next.connectAgent(box, agent, { host: 'h', command: '', managed: true });
    next.setInfo(box, { v: 2, workspaces: [{ name: 'w', tasks: [{ name: 'run', run: ['run.ps1'] }] }] });
    next.setLend(box.id, { server: null, workspaces: ['w'] });
    const wakes: { id: number; text: string }[] = [];
    next.watchBoxes({ tell: (id, text) => wakes.push({ id, text }), drop: () => {} });
    const init = agent.sent.find((m) => m.message?.method === 'initialize' && /^Citadel, following job ab12cd34/.test(m.who));
    next.fromAgent(box, init.session, { message: { jsonrpc: '2.0', id: init.message.id, result: {} } });
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    assert.ok(!agent.sent.some((m) => m.session === init.session && m.message?.params?.name === 'job'), 'not asked after again');
    assert.deepEqual(next.boxWatches(), [], 'no longer followed');
    assert.deepEqual(store.getSetting('box-watches'), []);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].id, minion.id);
    const stopper = agent.sent.filter((m) => m.message?.method === 'initialize' && /^Citadel, for Peek #1 \(it waited 12 hours to start\)$/.test(m.who));
    if (started) {
      assert.match(wakes[0].text, /^Citadel stopped following your job ab12cd34 on box \(run in w\) after 12 hours\. Call job/);
      assert.equal(stopper.length, 0, 'a running job is left to its own 30 minute limit');
    } else {
      assert.match(wakes[0].text, /^Your job ab12cd34 on box \(run in w\) waited 12 hours without starting, so Citadel stopped it: nothing was started\. Run run_task again/);
      assert.equal(stopper.length, 1, 'it leaves the line now');
      next.fromAgent(box, stopper[0].session, { message: { jsonrpc: '2.0', id: stopper[0].message.id, result: {} } });
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
      assert.deepEqual(
        agent.sent.filter((m) => m.session === stopper[0].session && m.message?.params?.name).map((m) => m.message.params),
        [{ name: 'stop_job', arguments: { id: 'ab12cd34' } }],
      );
    }
    relay.minionStopped(minion.id);
    next.minionStopped(minion.id);
  }
});

test("a followed job ends on its report's head, not on box words its own output quotes; a box no longer lent to the scheme takes its job out of the line (#1425)", async () => {
  const { relay, wakes, minionCalls, opened, answer } = followed();
  minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, QUEUED);
  const [init] = opened(/^Citadel, following/);
  await answer(init.session, null);
  await answer(init.session, `${RUNNING}\n--- latest output ---\nlog: x. Job ab12cd34; full log on that computer: C:\\y`);
  assert.equal(relay.boxWatches().length, 1, 'its output quoting an end is no end');
  assert.match(wakes[0].text, /has started and is running/);
  await answer(init.session, `${ENDED}\nrun in w is waiting in line for the screen (job ab12cd34), 1 s so far`);
  assert.deepEqual(relay.boxWatches(), [], 'its tail quoting a wait is no wait');
  assert.match(wakes[1].text, /has ended\. Its report/);

  const next = followed();
  next.minionCalls(5, 'run_task', { workspace: 'w', task: 'run' }, QUEUED);
  const [watch] = next.opened(/^Citadel, following/);
  await next.answer(watch.session, null);
  next.store.setMachineProjects(next.box.id, []);
  await next.answer(watch.session, QUEUED);
  const [stopper] = next.opened(/^Citadel, for Peek #1 \(the box is no longer lent to its scheme\)$/);
  assert.deepEqual((await next.answer(stopper.session, null)).params, { name: 'stop_job', arguments: { id: 'ab12cd34' } });
  assert.match(next.wakes[0].text, /no longer lent to this scheme, so the job was stopped before it started/);
  assert.equal(next.relay.minionStopped(next.minion.id), 0, 'nothing left to stop');
});

test("gpuFound (One kind of machine H2): a workspace's run-gpu task counts as a GPU, as the card's check does", () => {
  const { relay, box } = world();
  assert.equal(relay.gpuFound(box), false, 'no agent, no jobs block');
  relay.connectAgent(box, stream(), { host: 'h', command: '', managed: true });
  relay.setInfo(box, { v: 2, workspaces: [{ name: 'w', tasks: [{ name: 'run', run: ['run.ps1'] }] }] });
  assert.equal(relay.gpuFound(box), false);
  relay.setInfo(box, { v: 2, workspaces: [{ name: 'w', tasks: [{ name: 'run-gpu', run: ['gpu.ps1'] }] }] });
  assert.equal(relay.gpuFound(box), true);
});

test('a row whose runner agent is from before self-update offers its update line, for that OS only', () => {
  const store = new Store(':memory:');
  const relay = new MachineRelay(store, () => {});
  relay.agentUrl = 'http://perigee:8574';
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const pc = store.createMachine('desk', 'x', 'Josh', josh.id);
  const stream = () => {
    const r = new EventEmitter() as EventEmitter & ServerResponse;
    Object.assign(r, { writeHead() {}, write: () => true, end: () => r.emit('close') });
    return r;
  };
  const win = stream();
  const wsl = stream();
  relay.connectAgent(pc, win, { host: 'DESK', command: 'citadel runner agent', runners: true, os: 'windows', selfUpdate: true });
  relay.connectAgent(pc, wsl, { host: 'DESK', command: 'citadel runner agent', runners: true, os: 'linux' });
  try {
    assert.deepEqual(relay.view(store.getMachine(pc.id)!).runner_update, { os: ['linux'], url: 'http://perigee:8574' });
  } finally {
    win.end();
    wsl.end();
  }
});

test('a runner agent hears whether a scheme uses its machine for CI, as it connects and at each look', () => {
  const store = new Store(':memory:');
  const relay = new MachineRelay(store, () => {});
  const pc = store.createMachine('desk', 'x', 'Josh', store.createUser({ name: 'Josh', login: 'josh' }).id);
  const sent: string[] = [];
  const r = new EventEmitter() as EventEmitter & ServerResponse;
  Object.assign(r, { writeHead() {}, write: (d: string) => (sent.push(d), true), end: () => r.emit('close') });
  try {
    relay.connectAgent(pc, r, { host: 'DESK', command: 'citadel runner agent', runners: true, os: 'windows' });
    const pools = () => sent.filter((d) => d.includes('"pool"')).map((d) => JSON.parse(d.slice(6)).pool);
    assert.deepEqual(pools(), [false], 'none until Citadel looks');
    relay.sendPool((id) => id === pc.id);
    assert.deepEqual(pools(), [false, true]);
    relay.sendPool(() => false);
    assert.deepEqual(pools(), [false, true, false]);
  } finally {
    r.end();
  }
});
