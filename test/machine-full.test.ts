import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { stopTurns, tempRoot, testPins, until } from './helpers.ts';
import { Store } from '../src/db.ts';
import type { MachinePools } from '../src/machine-pools.ts';
import { awayTimes, machineFollows, machineLink, type MachineLaunch, placeTurn, syncTurns, workerInfo } from '../src/machine-turn.ts';
import { Runner } from '../src/runner.ts';
import { wrapperAlive } from '../src/running-turn.ts';
import { endFiles } from '../src/turn-files.ts';
import { settled } from '../src/settled.ts';
import { freshKey } from '../src/turn-keys.ts';
testPins();

// A turn sent to a connected computer whose agent is at its cap (#3112): the agent leaves it for a later sync and says
// nothing, so it was taken for dead after 30 s and shown as killed. And a turn a restart lost: nothing may start it, or
// keep its slot. The agent's side is played here by its syncs, as an agent from before this fix sends them.
const tmp = tempRoot('machine-full-');
process.env.CLAUDE_CONFIG_DIR = tmp.path('claude');
after(async () => {
  await stopTurns(tmp.dir);
  await tmp.teardown();
});
const wasFull = awayTimes.full;
machineLink.online = () => true;
awayTimes.back = 0; // the grace after a start is the away tests'
beforeEach(() => {
  awayTimes.full = wasFull;
  machineFollows.dir = () => true;
});

const launch: MachineLaunch = { wrapper: ['node', 'w.mjs', 'dir'], cwd: null, home: '/home/x', roots: ['/data/turns'] };
let n = 0;
async function placed(id: number) {
  const dir = tmp.path(`unit/turn-${++n}`);
  mkdirSync(dir, { recursive: true });
  await placeTurn(dir, { id, name: `box-${id}` }, launch);
  return dir;
}
/** A sync of an agent with room for `max` that holds `dirs`. */
const sync = (id: number, max: number, dirs: string[]) => syncTurns(id, { worker: { claude: '1', max }, turns: dirs.map((dir) => ({ dir, alive: true })) });
const offered = (r: Awaited<ReturnType<typeof sync>>) => r.start.map((s) => s.dir);
const age = (dir: string) => utimesSync(join(dir, 'beat'), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));

test('a turn waits for a slot on a full computer, alive though silent, and starts once one frees', async () => {
  const id = 100 + ++n;
  const [busy, late] = [await placed(id), await placed(id)];
  await sync(id, 1, [busy]);
  age(late);
  assert.equal(wrapperAlive(late), true, 'not taken for dead: its computer is only full');
  assert.deepEqual(offered(await sync(id, 1, [])).sort(), [busy, late].sort(), 'still offered');
  assert.equal(wrapperAlive(late), true, 'nor in the moment between the free slot and its first beat');
  await sync(id, 1, [late]);
  assert.ok(statSync(join(late, 'beat')).mtimeMs > statSync(join(late, 'machine')).mtimeMs, 'it runs there');
  assert.equal(existsSync(join(late, 'exit.json')), false);
});

test('a turn a computer stays full for is taken back, never to start there, and the computer takes no more until it has room', async () => {
  const id = 100 + ++n;
  const [busy, late] = [await placed(id), await placed(id)];
  await sync(id, 1, [busy]);
  assert.equal(workerInfo(id)?.full, undefined, 'a wait of a moment is no trouble');
  awayTimes.full = 0;
  assert.deepEqual(offered(await sync(id, 1, [busy])), [], 'not offered in the answer that takes it back');
  assert.deepEqual(JSON.parse(readFileSync(join(late, 'exit.json'), 'utf8')), { code: null, signal: null, full: true });
  assert.equal(workerInfo(id)?.full, true);
  await sync(id, 1, [busy]);
  assert.equal(workerInfo(id)?.full, true, 'until it has room');
  await sync(id, 1, []);
  assert.equal(workerInfo(id)?.full, undefined);
});

test('a computer with room that never takes its turn is still found out', async () => {
  const id = 100 + ++n;
  const dir = await placed(id);
  await sync(id, 1, []);
  age(dir);
  assert.equal(wrapperAlive(dir), false);
});

test('a turn its computer never took is told apart from one that ran there', async () => {
  const id = 100 + ++n;
  const dir = await placed(id);
  await sync(id, 1, []);
  assert.equal((await endFiles({ dir })).neverTaken, `box-${id}`);
  const given = statSync(join(dir, 'machine')).mtimeMs;
  await until('a later clock tick', () => Date.now() > given + 1);
  await sync(id, 1, [dir]);
  assert.equal((await endFiles({ dir })).neverTaken, null, 'it ran, so its end is a real one');
});

test('a turn that waited for its slot is never taken for dead while its first beat lands', async () => {
  const id = 100 + ++n;
  const [busy, late] = [await placed(id), await placed(id)];
  await sync(id, 1, [busy]);
  age(late);
  let over = false;
  const first = sync(id, 1, [late]).finally(() => (over = true));
  const looks: (boolean | null)[] = [];
  while (!over) {
    looks.push(wrapperAlive(late));
    await new Promise((r) => setImmediate(r));
  }
  await first;
  assert.ok(looks.length > 1);
  assert.deepEqual([...new Set(looks)], [true]);
});

test('a server that hands over while it writes the turn tells no computer of it', async () => {
  const id = 100 + ++n;
  const dir = tmp.path(`unit/turn-${n}`);
  mkdirSync(dir, { recursive: true });
  await placeTurn(dir, { id, name: 'desk' }, launch, () => false);
  assert.deepEqual(offered(await sync(id, 1, [])), []);
});

test('a turn nothing here follows is not offered because someone looked at it, and one held is let go', async () => {
  const id = 100 + ++n;
  const dir = tmp.path(`unit/turn-${++n}`);
  mkdirSync(dir, { recursive: true });
  for (const f of ['signals', 'beat']) writeFileSync(join(dir, f), '');
  writeFileSync(join(dir, 'machine'), JSON.stringify({ id, name: 'box', ...launch })); // the last server's
  assert.equal(wrapperAlive(dir), true);
  assert.deepEqual(offered(await sync(id, 1, [])), []);
  assert.ok('sizes' in (await sync(id, 1, [dir])).turns[dir], 'before this server has found its turns, it says nothing of any');
  machineFollows.dir = () => false;
  assert.deepEqual((await sync(id, 1, [dir])).turns[dir], { gone: true });
  machineFollows.dir = (d) => d === dir;
  assert.ok('sizes' in (await sync(id, 1, [dir])).turns[dir], 'a followed one never is');
});

/** A minion whose turns the line puts on machine `id`, and its runner. */
function minion(name: string, id: number) {
  const store = new Store(tmp.path(`${name}.db`));
  const project = store.createProject('P', null);
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, tmp.dir, null);
  const runner = () => {
    const r = new Runner(
      store,
      () => {},
      () => ({}),
      '/bin/false',
    );
    r.turnsDir = tmp.path(`${name}-turns`);
    r.pollMs = 5;
    r.personOf = () => cara.id;
    (r.turnLine as { placeOf: (id: number) => number }).placeOf = () => id;
    const pools: Partial<MachinePools> = { launch: () => ({ id, name: 'desk' }), accountsAt: () => undefined, nameOf: () => 'desk', notHere: () => null, github: () => null, machines: () => [], refuses: () => null } as never;
    r.pools = pools as MachinePools;
    r.placeFor = () => ({ host: true });
    return r;
  };
  const said = () => store.eventsOfKinds(t.id, ['note', 'error']).map((e) => String(JSON.parse(e.data).text));
  return { store, t, runner, said };
}

test('taken back, its message runs again as a plain turn: no kill, no resume used up', async () => {
  const id = 100 + ++n;
  const { store, t, runner, said } = minion('full', id);
  const r = runner();
  try {
    r.send(t.id, 'Cara', 'the ask');
    let first: string | undefined;
    await until('the turn is offered', async () => (first = offered(await sync(id, 1, []))[0]));
    awayTimes.full = 0;
    const other = tmp.path('unit/other');
    await sync(id, 1, [other]);
    await sync(id, 1, [other]);
    awayTimes.full = wasFull;
    let second: string | undefined;
    await until('it is placed again', async () => (second = offered(await sync(id, 1, [])).find((d) => d !== first)));
    assert.match(readFileSync(join(second!, 'prompt.jsonl'), 'utf8'), /the ask/);
    const turn = store.getSetting<{ retries?: unknown }>(`turn:${t.id}`);
    assert.equal(turn?.retries, undefined);
    assert.ok(
      said().some((s) => s.startsWith('desk had no room for this turn after all')),
      said().join('\n'),
    );
    assert.ok(!said().some((s) => /killed/.test(s)), said().join('\n'));
  } finally {
    r.detachAll();
    await stopTurns(tmp.dir);
    store.db.close();
  }
});

test('a turn launching as the server hands over is not placed; the next server runs its message once', async () => {
  const id = 100 + ++n;
  const { store, t, runner } = minion('handover', id);
  const old = runner();
  const next = runner();
  next.turnsDir = tmp.path('handover-next'); // a turn's folder is named by the millisecond, and these two start in one
  try {
    old.send(t.id, 'Cara', 'the ask');
    assert.equal(store.getTicket(t.id)?.status, 'running', 'launching');
    old.detachAll();
    next.recover();
    const seen = new Set<string>();
    await until('the next server places it', async () => {
      for (const d of offered(await sync(id, 3, []))) seen.add(d);
      return seen.size;
    });
    await until('the old launch is over', () => !old['launching'].get(t.id));
    for (const d of offered(await sync(id, 3, []))) seen.add(d);
    assert.equal(seen.size, 1, [...seen].join(' '));
    assert.equal(store.getTicket(t.id)?.status, 'running', "the old server's launch leaves the minion as the next one has it");
    assert.equal(store.getSetting<{ dir: string }>(`turn:${t.id}`)?.dir, [...seen][0]);
  } finally {
    next.detachAll();
    await stopTurns(tmp.dir);
    store.db.close();
  }
});

/** A Taskmaster two servers share, whose turns run at home. */
function taskmaster(name: string) {
  const { store, runner } = minion(name, 100 + ++n);
  const t = store.createTicket({ project_id: store.listProjects()[0].id, title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara', kind: 'coordinator' });
  store.setTicketDir(t.id, tmp.dir, null);
  const [old, next] = [runner(), runner()];
  for (const r of [old, next]) (r.turnLine as { placeOf: (id: number) => number }).placeOf = () => 0;
  next.turnsDir = tmp.path(`${name}-next`);
  next.resumeGapMs = 1;
  next['next'] = next['resume'] = () => {}; // its start is still to come: what is there now is what it will find
  const said = () => store.eventsOfKinds(t.id, ['note', 'error']).map((e) => String(JSON.parse(e.data).text));
  const over = async () => {
    next.detachAll();
    await stopTurns(tmp.dir);
    store.db.close();
  };
  return { store, t, old, next, said, over };
}

for (const fresh of [false, true])
  test(`a Taskmaster's ${fresh ? 'fresh start' : 'message'} launching as the server hands over is the next server's alone`, async () => {
    const { store, t, old, next, said, over } = taskmaster(`taskmaster-${fresh}`);
    try {
      if (fresh) store.setSetting(freshKey(t.id), { why: 'asked' });
      old.send(t.id, 'Cara', 'the ask');
      assert.ok(old['launching'].get(t.id), 'launching');
      if (fresh) assert.equal(old.queued(t.id), 1, 'the ask waits behind the handoff');
      old.detachAll();
      next.recover();
      await until('the old launch is over', () => !old['launching'].get(t.id));
      await settled();
      assert.equal(next.queued(t.id), 1, 'the ask still waits for the next server');
      if (fresh) assert.ok(store.getSetting(freshKey(t.id)), 'and so does the fresh start');
      assert.deepEqual(said(), []);
    } finally {
      await over();
    }
  });

for (const restoring of [false, true])
  test(`a fresh start stopped ${restoring ? 'while its session is restored' : 'in its launch'}, just before the server hands over, stays off`, async () => {
    const { store, t, old, next, said, over } = taskmaster(`fresh-stopped-${restoring}`);
    let restored = () => {};
    if (restoring) {
      store.hasClaudeState = () => true;
      old['launching'].restore = () => new Promise((r) => (restored = () => r(0)));
    }
    try {
      store.setSetting(freshKey(t.id), { why: 'asked' });
      old.send(t.id, 'Cara', 'the ask');
      assert.equal(old.stop(t.id), true);
      old.stop(t.id);
      old.detachAll();
      next.recover();
      restored();
      await settled();
      assert.ok(!store.getSetting(freshKey(t.id)));
      assert.equal(said().filter((s) => s.startsWith('The handoff turn was stopped')).length, 1);
    } finally {
      await over();
    }
  });

test('a launch that fails once its server has handed over says nothing', async () => {
  const { store, t, old, next, said, over } = taskmaster('late-failure');
  try {
    writeFileSync(tmp.path('no-folder'), '');
    old.turnsDir = tmp.path('no-folder'); // a file: no turn can be written in it
    old.send(t.id, 'Cara', 'the ask');
    old.detachAll();
    next.recover();
    const row = store.getTicket(t.id)?.status;
    await until('the old launch is over', () => !old['launching'].get(t.id));
    await settled();
    assert.deepEqual(said(), []);
    assert.equal(store.getTicket(t.id)?.status, row);
  } finally {
    await over();
  }
});

test('a resume due on a server that has handed over leaves its messages to the next one', async () => {
  const { store, t, old, next, said, over } = taskmaster('late-resume');
  try {
    old['resumes'].limit.put({ ticket: t.id, at: Date.now(), tries: 1 });
    old['queue'].hold(t.id, { author: 'Cara', text: 'held ask', images: [], asker: null });
    const before = store.getTicket(t.id)?.status;
    old.detachAll();
    old['resume'](t.id, 'limit', { limit: 1 });
    await settled();
    assert.deepEqual(said(), []);
    assert.equal(store.getTicket(t.id)?.status, before);
    assert.equal(next['queue'].giveBack(t.id, true).length, 0, 'none was taken');
  } finally {
    await over();
  }
});

for (const limited of [false, true])
  test(`a launch stopped just before the server hands over stays stopped${limited ? ", a usage limit's resume too" : ''}`, async () => {
    const id = 100 + ++n;
    const { store, t, runner } = minion(`stopped-${limited}`, id);
    const old = runner();
    const next = runner();
    next.turnsDir = tmp.path(`stopped-next-${limited}`);
    try {
      const was = store.getTicket(t.id)?.status;
      old.send(t.id, 'Cara', 'the ask');
      assert.equal(store.getTicket(t.id)?.status, 'running', 'launching');
      if (limited) old['resumes'].limit.put({ ticket: t.id, at: Date.now(), tries: 1 });
      assert.equal(old.stop(t.id), true);
      old.detachAll();
      next.recover();
      await until('the old launch is over', () => !old['launching'].get(t.id));
      assert.equal(next.isRunning(t.id), false);
      assert.equal(next.turnLine.has(t.id), false, 'nor waits to start');
      if (limited) assert.equal(store.getTicket(t.id)?.note, 'Usage limit: stopped, send a message to carry on');
      else assert.equal(store.getTicket(t.id)?.status, was);
      assert.deepEqual(offered(await sync(id, 3, [])), []);
    } finally {
      next.detachAll();
      await stopTurns(tmp.dir);
      store.db.close();
    }
  });

test("a computer's turn the last server lost goes at the next start, and its computer is told to let go", async () => {
  const id = 100 + ++n;
  const { store, runner } = minion('leftover', id);
  const r = runner();
  const dir = tmp.path('leftover-turns/77-1798583413977');
  try {
    mkdirSync(dir, { recursive: true });
    for (const f of ['signals', 'beat']) writeFileSync(join(dir, f), '');
    writeFileSync(join(dir, 'exit.json'), '{"code":0,"signal":null}');
    writeFileSync(join(dir, 'machine'), JSON.stringify({ id, name: 'desk', ...launch }));
    r.recover();
    await until('its folder is gone', () => !existsSync(dir));
    assert.deepEqual((await sync(id, 3, [dir])).turns[dir], { gone: true });
  } finally {
    r.detachAll();
    store.db.close();
  }
});
