// A turn a connected computer took and never starts (#3198): its worker's syncs keep its beat fresh, so nothing else
// sees it. Taken back once nothing of the start has moved for a while, and run elsewhere; a slow copy is left to it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { stopTurns, tempRoot, testPins, until } from './helpers.ts';
import { fake } from './typed.ts';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import type { MachinePools } from '../src/machine-pools.ts';
import { awayLine } from '../src/machine-away.ts';
import { filesSent, folderSent, machineStarts, startTimes, syncCall } from '../src/machine-start.ts';
import { awayTimes, machineLink, placeTurn, syncTurns, type MachineLaunch } from '../src/machine-turn.ts';
import { wrapperAlive } from '../src/running-turn.ts';
import { Worker } from '../public/machine-worker.mjs';
import { WorkerAgent } from '../public/worker-agent.mjs';

testPins();
const tmp = tempRoot('machine-start-');
process.env.CLAUDE_CONFIG_DIR = tmp.path('claude');
after(async () => {
  await stopTurns(tmp.dir);
  await tmp.teardown();
});
const was = { ...startTimes };
machineLink.online = () => true;
awayTimes.back = 0;
let failed: [number, string][] = [];
let clock = 0;
const pass = (s: number) => void (clock += s * 1000);
beforeEach(() => {
  clock = Date.now();
  Object.assign(startTimes, was, { now: () => clock });
  failed = [];
  machineStarts.failed = (id, step) => void failed.push([id, step]);
});

let n = 0;
const cwd = (scheme: number) => `/data/projects/${scheme}/tickets/${++n}`;
async function placed(id: number, scheme = 1) {
  const dir = tmp.path(`unit/turn-${++n}`);
  mkdirSync(dir, { recursive: true });
  const launch: MachineLaunch = { wrapper: ['node', 'w.mjs', 'dir'], cwd: cwd(scheme), home: '/home/x', roots: ['/data/turns'] };
  await placeTurn(dir, { id, name: 'laptop' }, launch);
  return dir;
}
/** A sync of a worker that holds `dirs`, each alive and on the step given. */
const sync = async (id: number, dirs: Record<string, string | undefined>, more = {}) => (await syncTurns(id, { worker: { claude: '1', max: 9 }, turns: Object.entries(dirs).map(([dir, start]) => ({ dir, alive: true, start, ...more })) })).turns as Record<string, { giveUp?: true }>;
const exit = (dir: string) => JSON.parse(readFileSync(join(dir, 'exit.json'), 'utf8'));
/** A call of a sync there, its bytes moved by the test. */
function call(id: number, op: string, answered = true) {
  const socket = { bytesRead: 0, bytesWritten: 0 };
  const req = { socket: fake<Socket>(socket), complete: true };
  const res = new ServerResponse(fake<IncomingMessage>(req));
  if (answered) res.writeHead(200);
  syncCall(id, '/data/projects/1/tickets', op, fake<IncomingMessage>(req), res);
  return { socket, end: () => res.emit('close') };
}

test('a start with nothing moving is asked back though its beat is fresh, ended only once the worker gave it up, and its computer is told of', async () => {
  const dir = await placed(1);
  assert.equal((await sync(1, { [dir]: 'files' }))[dir]!.giveUp, undefined);
  pass(130);
  assert.equal(wrapperAlive(dir), true, 'by its beat it runs');
  assert.equal((await sync(1, { [dir]: 'files' }))[dir]!.giveUp, true);
  assert.equal(existsSync(join(dir, 'exit.json')), false, 'its process may be on its way: not before the worker says so');
  assert.deepEqual(failed, []);
  await sync(1, { [dir]: 'files' }, { gaveUp: 'files' });
  assert.deepEqual(exit(dir), { code: null, signal: null, stuck: 'files' });
  await sync(1, { [dir]: undefined }, { gaveUp: 'files' });
  assert.deepEqual(failed, [[1, 'files']], 'told once');
});

test('a slow copy is left alone while its bytes move, and so is the turn waiting behind it', async () => {
  const [first, behind, other] = [await placed(2), await placed(2), await placed(2, 7)];
  const all = { [first]: 'files', [behind]: 'line', [other]: 'files' };
  const c = call(2, 'get');
  await sync(2, all);
  for (let i = 0; i < 4; i++) {
    pass(50);
    c.socket.bytesWritten += 1000;
    const r = await sync(2, all);
    assert.deepEqual([r[first]!.giveUp, r[behind]!.giveUp], [undefined, undefined]);
  }
  assert.equal((await sync(2, all))[other]!.giveUp, true, "another scheme's copy is not its own");
  pass(130);
  const r = await sync(2, all);
  assert.deepEqual([r[first]!.giveUp, r[behind]!.giveUp], [true, true], 'an open call with nothing on it is not progress');
});

test("a turn's folder still coming down over a slow line is not a stuck start", async () => {
  const dir = await placed(5);
  const socket = { bytesRead: 0, bytesWritten: 0 };
  const req = fake<IncomingMessage>({ socket: fake<Socket>(socket), complete: true });
  folderSent(dir, req, new ServerResponse(req).writeHead(200));
  await sync(5, { [dir]: 'folder' });
  for (let i = 0; i < 4; i++) {
    pass(50);
    socket.bytesWritten += 1000;
    assert.equal((await sync(5, { [dir]: 'folder' }))[dir]!.giveUp, undefined);
  }
  pass(130);
  assert.equal((await sync(5, { [dir]: 'folder' }))[dir]!.giveUp, true);
});

test("this server's own wait, a big checkout, a slow container and a computer back from sleep are not a stuck start", async () => {
  const dir = await placed(3);
  const c = call(3, 'look', false);
  await sync(3, { [dir]: 'files' });
  pass(130);
  assert.equal((await sync(3, { [dir]: 'files' }))[dir]!.giveUp, undefined, 'its call is not answered yet');
  c.end();
  call(3, 'worktree').end();
  pass(130);
  assert.equal((await sync(3, { [dir]: 'files' }))[dir]!.giveUp, undefined, 'git makes no calls');
  for (const step of ['box', 'packages']) {
    await sync(3, { [dir]: step });
    pass(130);
    assert.equal((await sync(3, { [dir]: step }))[dir]!.giveUp, undefined, step);
  }
  await sync(3, { [dir]: 'launch' });
  pass(130);
  assert.equal((await sync(3, { [dir]: 'launch' }))[dir]!.giveUp, true);
});

test('the minion says what its computer is doing until the turn runs there', async () => {
  const dir = await placed(4);
  let told = 0;
  machineStarts.moved = (d) => void (d === dir && told++);
  assert.equal(awayLine(dir), 'Waiting for laptop to start it');
  await sync(4, { [dir]: 'files' });
  assert.equal(awayLine(dir), 'Waiting for laptop: copying files');
  filesSent(dir, 340e6, 1.06e9);
  assert.equal(awayLine(dir), 'Copied 340 MB of 1.4 GB to laptop');
  assert.equal(told, 2, 'open pages hear of it');
  filesSent(dir, 1, 1.06e9);
  await sync(4, { [dir]: 'files' });
  assert.equal(told, 2, 'but not at every file');
  filesSent(dir, 1, 0);
  filesSent(dir, 5e6, 45e6);
  assert.equal(awayLine(dir), 'Copied 5 MB of 50 MB to laptop', 'the next folder counts from its own start');
  await sync(4, { [dir]: 'line' });
  assert.equal(awayLine(dir), "Waiting for laptop: copying another minion's files first");
  await sync(4, { [dir]: undefined }, { put: { 'pid.json': '{"claude":1}' } });
  assert.equal(awayLine(dir), null);
  assert.equal(told, 4);
  // A worker from before the steps: until its process is there, the plain words.
  const old = await placed(4);
  await sync(4, { [old]: undefined });
  assert.equal(awayLine(old), 'Waiting for laptop to start it');
  await sync(4, { [old]: undefined }, { put: { 'pid.json': '{"claude":1}' } });
  assert.equal(awayLine(old), null);
});

/** A computer's worker, in the program that runs it there, with one turn whose start hangs at `stuckAt` and a podman that says what it was asked. */
function worker(stuckAt: 'box' | 'files' | 'launch') {
  const root = tmp.path(`worker-${++n}`);
  const dir = '/data/turns/t1';
  const asked: string[] = [];
  let freed = false;
  let release = () => {};
  const { worker: w } = new WorkerAgent({
    config: { root, workers: 6, threads: 8, memory_gb: 24, disk_gb: 60 },
    appUrl: 'http://127.0.0.1:9',
    token: 't',
    Worker,
    run: async (_cmd: string, args: string[], _timeout?: number, signal?: AbortSignal) => {
      const hangs = stuckAt === 'files' ? args.some((a) => a.includes('machine-sync')) : args.includes('-d') && args[0] === (stuckAt === 'box' ? 'run' : 'exec');
      if (stuckAt === 'box' && args.includes('inspect')) return args[0] === 'image' ? { code: 0, out: '1', err: '' } : { code: 1, out: '', err: 'no such container' };
      asked.push(args.join(' '));
      if (hangs) await new Promise<void>((done) => ((release = done), signal?.addEventListener('abort', () => ((freed = true), done()))));
      return hangs && signal?.aborted ? { code: 1, out: '', err: 'aborted' } : { code: 0, out: args.includes('inspect') ? 'true x' : '{"ok":true}', err: '' };
    },
  });
  w.cfg.image = 'img';
  if (stuckAt !== 'box') w.ensureBox = async () => {};
  w.deps = async () => {};
  w.syncProgram = async () => '/data/state/machine-sync-1.mjs';
  w.fetchFolder = async (t: { local: string }) => {
    mkdirSync(t.local, { recursive: true });
    writeFileSync(join(t.local, 'spec.json'), '{"env":{}}');
  };
  const begun = w.begin(dir, { wrapper: ['node', `${dir}/pin/turn-wrapper.mjs`, dir], cwd: '/data/projects/1/tickets/1', home: '/home/x', roots: ['/data'], sync: { at: '/data/state', key: '/data/projects/1/tickets' } });
  const t = () => w.turns.get(dir)!;
  const said = () => w.report(t()).body as { start?: string; gaveUp?: string; put: Record<string, string> };
  const launched = () => asked.some((a) => a.startsWith('exec -d'));
  return { w, t, begun, said, asked, launched, freed: () => freed, release: () => release(), spec: join(root, 'fs', dir, 'spec.json') };
}

test('a worker asked to give up a start stuck copying drops it for good: nothing launches, its line is free, and no end of its own is told', async () => {
  const s = worker('files');
  await until('it copies', () => s.said().start === 'files');
  await s.w.heard(s.t(), { put: {} }, { sizes: {}, signals: [], giveUp: true });
  assert.equal(s.said().gaveUp, 'files');
  await s.begun;
  assert.deepEqual([s.freed(), s.launched()], [true, false]);
  assert.equal(s.said().put['exit.json'], undefined);
  assert.equal(s.said().gaveUp, 'files', 'said until the app has it');
});

test('a container that never comes up is given up too, and leaves the way free for the next', async () => {
  const s = worker('box');
  await until('its container starts', () => s.said().start === 'box' && s.asked.some((a) => a.startsWith('run -d')));
  await s.w.heard(s.t(), { put: {} }, { sizes: {}, signals: [], giveUp: true });
  await s.begun;
  assert.deepEqual([s.said().gaveUp, s.freed(), s.w.ensuring.size], ['box', true, 0]);
  assert.equal(await s.w.bootsSystemd('img'), true, 'its image is not blamed for it');
  assert.ok(s.asked.at(-1)?.startsWith('rm -f'), 'and nothing half started is left');
});

test('a command its worker gives up ends there', async () => {
  const agent = new WorkerAgent({ config: { root: tmp.path('agent'), workers: 6, threads: 8, memory_gb: 24, disk_gb: 60 }, appUrl: 'http://127.0.0.1:9', token: 't', Worker });
  const stop = new AbortController();
  const ran = agent.podman('sleep', ['600'], 600_000, stop.signal);
  stop.abort();
  assert.equal((await ran).code, 1);
});

/** The tar of this process that unpacks into `local`. */
const unpacks = (local: string) =>
  readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8')
    .split(' ')
    .find((p) => p.trim() && existsSync(`/proc/${p}/cmdline`) && readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(local));
/** A turn's folder on its way to a worker, as `body` sends it. */
function fetched(body: (signal: AbortSignal) => ReadableStream) {
  const w = new Worker({ config: { root: tmp.path(`worker-${++n}`), image: 'img', max: 1 }, appUrl: 'http://127.0.0.1:9', token: 't' });
  const stop = new AbortController();
  w.call = async (_path: string, init: RequestInit) => new Response(body(init.signal!));
  const local = tmp.path(`worker-${n}/t`);
  return { local, stop, got: w.fetchFolder(fake<Parameters<Worker['fetchFolder']>[0]>({ dir: '/data/turns/t', local, stop })) };
}

test('given up while its folder comes down, its unpacking there ends too', async () => {
  const f = fetched((signal) => new ReadableStream({ start: (c) => signal.addEventListener('abort', () => c.error(new Error('aborted'))) }));
  const got = assert.rejects(f.got, /aborted/);
  await until('it unpacks', () => unpacks(f.local));
  f.stop.abort();
  await got;
  await until('its tar is gone', () => !unpacks(f.local));
});

test('a folder whose download ends a moment after its last file is whole; one cut short is not', async () => {
  const from = tmp.path(`folder-${++n}`);
  mkdirSync(from, { recursive: true });
  writeFileSync(join(from, 'spec.json'), '{}'.padEnd(20_000));
  const all = execFileSync('tar', ['-C', from, '-cf', '-', '.']);
  let end = () => {};
  const f = fetched(() => new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(all)), (end = () => c.close())) }));
  await until('it is unpacked', () => existsSync(join(f.local, 'spec.json')) && !unpacks(f.local));
  end();
  await f.got;
  await assert.rejects(fetched(() => new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(all.subarray(0, 9_000))), c.close()) })).got, /tar: /);
  let more = () => {};
  const killed = fetched(() => new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(all.subarray(0, 9_000))), (more = () => (c.enqueue(new Uint8Array(all.subarray(9_000))), c.close()))) }));
  const half = assert.rejects(killed.got, /tar: SIGKILL/);
  await until('it unpacks', () => unpacks(killed.local));
  process.kill(Number(unpacks(killed.local)), 'SIGKILL');
  await until('its tar is gone', () => !unpacks(killed.local));
  more();
  await half;
});

test('at its launch a start is given up only by taking its spec, which is what the wrapper runs from', async () => {
  const stuck = worker('launch');
  await until('it launches', () => stuck.launched());
  await stuck.w.heard(stuck.t(), { put: {} }, { sizes: {}, signals: [], giveUp: true });
  assert.deepEqual([stuck.said().gaveUp, existsSync(stuck.spec)], ['launch', false]);
  await stuck.begun;

  const late = worker('launch');
  await until('it launches', () => late.launched());
  renameSync(late.spec, `${late.spec}.77`); // its wrapper took it (src/turn-run.mjs)
  await late.w.heard(late.t(), { put: {} }, { sizes: {}, signals: [], giveUp: true });
  assert.equal(late.said().gaveUp, undefined, 'its Claude is on its way there: never run twice');
  late.release();
  await late.begun;
});

test('taken back, its message runs again as a plain turn, with the reason in the chat', async () => {
  const id = 90;
  const store = new Store(tmp.path('again.db'));
  const project = store.createProject('P', null);
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, tmp.dir, null);
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    '/bin/false',
  );
  r.turnsDir = tmp.path('again-turns');
  r.pollMs = 5;
  r.personOf = () => cara.id;
  (r.turnLine as { placeOf: (id: number) => number }).placeOf = () => id;
  const pools: Partial<MachinePools> = { launch: () => ({ id, name: 'laptop' }), accountsAt: () => undefined, nameOf: () => 'laptop', notHere: () => null, github: () => null, machines: () => [], refuses: () => null };
  r.pools = pools as MachinePools;
  r.placeFor = () => ({ host: true });
  const offered = async () => (await syncTurns(id, { worker: { claude: '1', max: 9 } })).start.map((s) => s.dir);
  try {
    r.send(t.id, 'Cara', 'the ask');
    let first = '';
    await until('the turn is offered', async () => !!(first = (await offered())[0] ?? ''));
    await sync(id, { [first]: 'files' });
    pass(130);
    assert.equal((await sync(id, { [first]: 'files' }))[first]!.giveUp, true);
    await sync(id, { [first]: 'files' }, { gaveUp: 'files' });
    let second = '';
    await until('it is placed again', async () => !!(second = (await offered()).find((d) => d !== first) ?? ''));
    assert.match(readFileSync(join(second, 'prompt.jsonl'), 'utf8'), /the ask/);
    assert.equal(store.getSetting<{ retries?: unknown }>(`turn:${t.id}`)?.retries, undefined, 'counted towards no cap');
    const said = store.eventsOfKinds(t.id, ['note', 'error']).map((e) => String(JSON.parse(e.data).text));
    assert.ok(
      said.some((s) => s === "laptop didn't start this turn: it got stuck copying its files. No Claude ran, so it is back in line, and laptop gets no turns until it passes a test (set up by hand: for up to an hour)."),
      said.join('\n'),
    );
  } finally {
    r.stop(t.id);
  }
});
