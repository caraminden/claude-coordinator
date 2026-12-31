import assert from 'node:assert/strict';
import { BoxJobs } from '../src/box-jobs.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { pausedRoles, pausedUntil, pcPauseEnd } from '../src/machine-pause.ts';
import { OwnerBusy } from '../src/owner-busy.ts';
import { AgentLinks } from '../src/agent-links.ts';
import { dropMachine, endTimedPauses, machineRoutes, patchRoles, pauseMachine } from '../src/routes/machines.ts';
import { TurnLine } from '../src/turn-line.ts';
import { containerArgs, workerConfig } from '../public/machine-worker.mjs';
import { pageCaps, WorkerAgent } from '../public/worker-agent.mjs';
import { WorkerJoin } from '../src/worker-join.ts';
import { MachinePools } from '../src/machine-pools.ts';
import { syncTurns, workerInfo } from '../src/machine-turn.ts';

// The role cards on a machine's row (Build 7 M3, specs/machine-connections.md section 7): Pause all and its one click
// back, and the caps its owner sets on the page reaching the worker, which holds them where set (raising that PC's slice
// through its root helper, #2085) and its own where the page leaves one blank.
const dir = mkdtempSync(join(tmpdir(), 'machine-role-cards-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const s = new Store(join(dir, `cards-${Math.random().toString(36).slice(2)}.db`));
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = s.createUser({ name: 'Josh', login: 'josh' });
  const dana = s.createUser({ name: 'Dana', login: 'dana' });
  const mine = s.createProject('josh-scheme', null, josh.id);
  const m = s.createMachine('josh-pc', '', 'Josh', josh.id);
  const runner = { turnLine: { pump: () => {}, forget: () => {} }, pools: null as MachinePools | null };
  const links = new AgentLinks();
  const app = {
    store: s,
    machines: { rolesChanged: () => {}, endSessionsWhere: () => {}, list: () => [], view: () => ({}), links, disconnect: (id: number) => links.ended(id, 'removed', 0, false), gpuFound: () => false },
    runner,
    ciLoad: { forget: () => {} },
    jobs: { drop: () => {} },
    broadcast: () => {},
  } as unknown as Parameters<typeof patchRoles>[0];
  const as = (u: { id: number; admin?: number | boolean }) => ({ uid: u.id, admin: !!u.admin }) as Parameters<typeof patchRoles>[1];
  const on = () =>
    s
      .machineRoles(m.id)
      .filter((r) => r.on)
      .map((r) => r.role);
  return { s, app, links, runner, as, m, cara, josh, dana, mine, on };
}

test('Pause all switches every role that is on off, and Resume puts back those same roles with their schemes', async () => {
  const { s, app, as, m, josh, dana, mine, on } = setup();
  await patchRoles(app, as(josh), m, { role: 'turns', on: true });
  const was = on();
  assert.deepEqual(was, ['tools', 'turns', 'gpu']);
  await assert.rejects(pauseMachine(app, as(dana), m, { pause: true }), /No such machine/);
  await assert.rejects(pauseMachine(app, as(josh), m, { pause: 'yes' }), /pause must be true or false/);
  await pauseMachine(app, as(josh), m, { pause: true });
  assert.deepEqual(on(), []);
  assert.deepEqual(pausedRoles(s, m.id), was);
  await assert.rejects(pauseMachine(app, as(josh), m, { pause: true }), /Nothing is switched on/);
  // One switched back by hand is back already: Resume brings the rest.
  await patchRoles(app, as(josh), m, { role: 'gpu', on: true });
  assert.deepEqual(pausedRoles(s, m.id), ['tools', 'turns']);
  const res = await pauseMachine(app, as(josh), m, { pause: false });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(on(), was);
  assert.equal(pausedRoles(s, m.id), null);
  // Their schemes stayed through the pause.
  assert.deepEqual(s.machineRoles(m.id).find((r) => r.role === 'turns')?.projects, [mine.id]);
});

test("Resume by an admin brings back what it may; Minion turns, its owner's alone, stays off and says why", async () => {
  const { s, app, as, m, cara, josh, on } = setup();
  await patchRoles(app, as(josh), m, { role: 'turns', on: true });
  await pauseMachine(app, as(cara), m, { pause: true });
  const res = await pauseMachine(app, as(cara), m, { pause: false });
  assert.deepEqual(on(), ['tools', 'gpu']);
  assert.match(res.errors.join(), /Minion turns: Only its owner can switch Minion turns on/);
  assert.equal(pausedRoles(s, m.id), null);
});

test('a timed pause ends by itself, brings back only the roles it switched off, and survives a restart', async () => {
  const { s, app, as, m, josh, on } = setup();
  await patchRoles(app, as(josh), m, { role: 'gpu', on: false });
  const was = on();
  assert.ok(was.length && !was.includes('gpu'));
  await assert.rejects(pauseMachine(app, as(josh), m, { pause: true, for: 'week' }), /for must be/);
  const from = Date.now();
  await pauseMachine(app, as(josh), m, { pause: true, for: 'hour' });
  const until = pausedUntil(s, m.id)!.until!;
  assert.ok(until >= from + 3_600_000 && until <= Date.now() + 3_600_000);
  await endTimedPauses(app, until - 1);
  assert.deepEqual(on(), []);
  // A server started after the end knows it from the database alone.
  const again = new Store(s.path);
  await endTimedPauses({ ...app, store: again }, until + 86_400_000);
  assert.deepEqual(on(), was);
  assert.equal(pausedUntil(s, m.id), null);
  // Nothing left to end: a role its owner switches off afterwards stays off.
  await patchRoles(app, as(josh), m, { role: was[0], on: false });
  await endTimedPauses(app, until + 86_400_001);
  assert.deepEqual(on(), was.slice(1));
});

test("a paused PC's end can be changed, a pause with no end never ends by itself, and Resume drops the end", async () => {
  const { s, app, as, m, josh, on } = setup();
  const was = on();
  await pauseMachine(app, as(josh), m, { pause: true });
  assert.deepEqual(pausedUntil(s, m.id), { until: null, words: 'until resumed' });
  await endTimedPauses(app, Date.now() + 10 * 86_400_000);
  assert.deepEqual(on(), []);
  await pauseMachine(app, as(josh), m, { pause: true, for: 'morning' });
  assert.match(pausedUntil(s, m.id)!.words, /8:00 AM/);
  // Somebody else who manages it can't put an end on its owner's pause: the end switches Minion turns back on.
  const other = { ...as(josh), uid: josh.id + 1000, admin: true };
  await assert.rejects(pauseMachine(app, other, m, { pause: true, for: 'hour' }), /Only its owner/);
  assert.deepEqual(pausedRoles(s, m.id), was);
  await pauseMachine(app, as(josh), m, { pause: false });
  await pauseMachine(app, as(josh), m, { pause: true });
  assert.equal(pausedUntil(s, m.id)!.until, null);
});

test('a removed machine takes its Pause all with it, so a new PC given the same id has nothing to Resume', async () => {
  const { s, app, as, m, josh } = setup();
  await patchRoles(app, as(josh), m, { role: 'turns', on: true });
  await pauseMachine(app, as(josh), m, { pause: true });
  assert.ok(pausedRoles(s, m.id));
  const jobs = new BoxJobs(s);
  jobs.started({ machine: m.id, ticket: 1, project: 1, workspace: 'w' }, { result: { content: [{ text: 'run in w is still running after 50 s (job 1a2b).' }] } });
  assert.equal(jobs.lastMachine(1), m.id);
  await dropMachine(app, m);
  assert.equal(pausedRoles(s, m.id), null);
  assert.equal(jobs.lastMachine(1), null, "nor its minions' jobs (#2856)");
});

test("a new PC given a removed machine's id starts clean: not connected yet, and none of the old PC's answers", async () => {
  const { s, app, runner, m, josh } = setup();
  let now = Date.now();
  const pools = (info: typeof workerInfo) => new MachinePools({ store: s, online: () => false, lends: () => true, info, ships: () => false, claude: () => Promise.resolve(null), changed: () => {}, now: () => now });
  await syncTurns(m.id, { worker: { claude: '2.1.0', max: 2, signedIn: true, has: { mise: { ok: true, at: 1 } } }, turns: [] });
  s.setSetting('worker-seen' as never, { [m.id]: now - 60_000 } as never);
  const before = pools(() => null);
  runner.pools = before;
  now += 3_600_000;
  assert.match(before.machines()[0].block?.why ?? '', /^away since/, 'the old PC is away since it was last seen');
  await dropMachine(app, m);
  const pc = s.createMachine('new-pc', '', 'Josh', josh.id);
  assert.equal(pc.id, m.id, 'the id is reused');
  assert.equal(workerInfo(pc.id), null, "none of the old PC's answers");
  const after = pools(workerInfo);
  now += 3_600_000;
  assert.equal(after.machines()[0].block?.why, 'it has not connected yet', 'after a restart too');
  assert.equal(before.machines()[0].block?.why, 'it has not connected yet');
});

test("a new PC given a removed machine's id starts with no CI pause, busy spell or word on its power", async () => {
  const { s, app, m, josh } = setup();
  const busy = new OwnerBusy({ store: s, now: () => Date.now(), sample: () => null, owner: () => 'Josh' });
  app.ownerBusy = busy;
  busy.pause(m.id, 'resumed', 'Josh');
  busy.front(m.id, 'game', { power: 'battery', metered: false });
  const old = busy.look(m.id, 4);
  assert.ok(old.pause && old.busy && old.held, 'the old PC is paused, busy and on battery');
  await dropMachine(app, m);
  const pc = s.createMachine('new-pc', '', 'Josh', josh.id);
  assert.equal(pc.id, m.id, 'the id is reused');
  assert.deepEqual(busy.use(pc.id), { pause: null, busy: null, held: null });
  assert.equal(busy.look(pc.id, 4).busy, null, "nor the old PC's game at the next look");
});

test("the page's caps reach the worker: it holds them where set, and puts threads and memory below its slice's on its containers", async () => {
  assert.deepEqual(pageCaps({ workers: 2, threads: -1, memory_gb: 'x', disk_gb: 40, runners: 3 }), { workers: 2, disk_gb: 40 });
  assert.deepEqual(pageCaps(null), {});
  class FakeWorker {
    cfg: Record<string, unknown>;
    constructor(o: { config: Record<string, unknown> }) {
      this.cfg = { ...o.config };
    }
    call() {}
  }
  const agent = new WorkerAgent({ config: { root: '/w', workers: 6, threads: 8, memory_gb: 24, disk_gb: 60 }, appUrl: 'http://x', token: 't', Worker: FakeWorker as never, run: async () => ({ code: 0, out: '', err: '' }), exit: () => {} });
  agent.wait = false;
  agent.image = { state: 'ready', text: '' };
  agent.here = { threads: 16, memory_gb: 31 };
  agent.fit();
  assert.equal(agent.worker.cfg.max, 6);
  assert.equal(agent.worker.cfg.limits, null, 'with no page caps nothing goes on the container');
  agent.page = pageCaps({ workers: 2, threads: 4, disk_gb: 100 });
  agent.fit();
  assert.equal(agent.worker.cfg.max, 2);
  assert.deepEqual(agent.worker.cfg.limits, { threads: 4, memory_gb: 24 });
  assert.equal(agent.held().disk_gb, 100, 'a disk cap above its own is held: the worker holds disk itself, with no root');
  agent.disk = 61;
  assert.equal(agent.full(), false);
  agent.page = pageCaps({});
  assert.equal(agent.full(), true, "blank on the page: that PC's own disk cap");
  agent.page = pageCaps({ workers: 0 });
  agent.disk = 1;
  agent.fit();
  assert.equal(agent.worker.cfg.max, 0, 'workers 0 starts nothing there');

  const cfg = workerConfig({ root: '/w', image: 'img' });
  const launch = { home: '/home/x', roots: [] };
  const plain = containerArgs(cfg, launch);
  assert.equal(plain.includes('--cpus'), false);
  cfg.limits = { threads: 4, memory_gb: 16 };
  const held = containerArgs(cfg, launch);
  assert.deepEqual(held.slice(held.indexOf('--cpus'), held.indexOf('--cpus') + 4), ['--cpus', '4', '--memory', '16g']);
  // Another spec: an idle container is replaced with the new limits.
  const spec = (a: string[]) => a[a.indexOf('--label') + 1];
  assert.notEqual(spec(held), spec(plain));
});

test("the page's threads and memory are asked of the root helper for that PC's slice, within what the PC has; its own caps stay; a refused raise is said once", async () => {
  class FakeWorker {
    cfg: Record<string, unknown>;
    constructor(o: { config: Record<string, unknown> }) {
      this.cfg = { ...o.config };
    }
    call() {}
  }
  const calls: string[] = [];
  let answer = { code: 0, out: "This PC's minions now have 16 threads and 24 GB of memory.\n", err: '' };
  const log: string[] = [];
  const agent = new WorkerAgent({ config: { root: '/w', workers: 6, threads: 8, memory_gb: 24, disk_gb: 60 }, appUrl: 'http://x', token: 't', Worker: FakeWorker as never, run: async (cmd, args) => (calls.push([cmd, ...args].join(' ')), answer), log: (...a) => log.push(a.join(' ')), exit: () => {} });
  agent.wait = false;
  agent.image = { state: 'ready', text: '' };
  agent.here = { threads: 16, memory_gb: 31 };
  const own = { ...agent.cfg.caps };

  // Until the helper answers, threads and memory above its own are held at its own; workers and disk need no root.
  agent.page = pageCaps({ workers: 8, threads: 64, disk_gb: 90 });
  assert.deepEqual(agent.held(), { workers: 8, threads: 8, memory_gb: 24, disk_gb: 90 });
  await agent.raise();
  assert.deepEqual(calls, ['sudo -n /usr/local/bin/citadel-worker page-caps --threads 16 --memory 24'], 'threads held to what the PC has; memory blank on the page is its own');
  assert.deepEqual(agent.held(), { workers: 8, threads: 16, memory_gb: 24, disk_gb: 90 });
  assert.equal(agent.worker.cfg.max, 8);
  assert.equal(agent.worker.cfg.limits, null, 'the slice holds them: nothing more on the containers');
  assert.deepEqual(agent.cfg.caps, own, "the PC's own caps stay as its owner set them");
  await agent.raise();
  assert.equal(calls.length, 1, 'the same again: nothing more to ask');

  // A lower one is asked too, so the slice comes back down; the page cleared asks for the PC's own.
  agent.page = pageCaps({ threads: 4 });
  await agent.raise();
  assert.equal(calls.at(-1), 'sudo -n /usr/local/bin/citadel-worker page-caps --threads 4 --memory 24');
  agent.page = pageCaps({});
  await agent.raise();
  assert.equal(calls.at(-1), 'sudo -n /usr/local/bin/citadel-worker page-caps --threads 8 --memory 24');
  assert.deepEqual(agent.held(), { workers: 6, threads: 8, memory_gb: 24, disk_gb: 60 });

  // A PC installed before the helper: a refused raise is said once until it changes, and the slice is held as it was.
  answer = { code: 1, out: '', err: 'sudo: a password is required\n' };
  const said = log.length;
  agent.page = pageCaps({ threads: 12, memory_gb: 28 });
  await agent.raise();
  await agent.raise();
  assert.equal(calls.length, 4);
  assert.deepEqual(agent.held(), { workers: 6, threads: 8, memory_gb: 24, disk_gb: 60 });
  assert.equal(log.length, said + 1);
  assert.match(log.at(-1)!, /sudo: a password is required/);
  // A lower one refused is held on the containers, and isn't worth a line.
  agent.page = pageCaps({ threads: 2 });
  await agent.raise();
  assert.equal(calls.length, 5);
  assert.equal(log.length, said + 1);
  assert.deepEqual(agent.worker.cfg.limits, { threads: 2, memory_gb: 24 });
});

test("a worker's sync reply carries the Minion turns caps its owner set on the page, and no others", async () => {
  const { s, app, as, m, josh } = setup();
  const join = new WorkerJoin({ store: s, lends: () => true, info: () => null, ships: () => false, claude: async () => null, changed: () => {}, now: Date.now });
  assert.deepEqual(join.pageCaps(m.id), {});
  await patchRoles(app, as(josh), m, { role: 'turns', caps: { workers: 2, disk_gb: 40 } });
  await patchRoles(app, as(josh), m, { role: 'ci', caps: { threads: 6 } });
  assert.deepEqual(join.pageCaps(m.id), { workers: 2, disk_gb: 40 });
});

// #2341: a role nothing has asked for is grey, a failure that blocks nothing is amber, and red needs queued work.
test('standing: a role never asked for reads grey Not needed yet; its failed setup blocks nothing; red only with work queued', async () => {
  const { standing } = await import('../public/machine-role-cards.js');
  const role = (r: string, run: unknown) => ({ role: r, on: true, name: r, caps: {}, projects: [1], setup: run ? { run } : null });
  const m = (blocks: string[]) => ({ id: 1, online: true, blocks }) as never;
  assert.deepEqual(standing(m([]), role('gpu', null) as never), { text: 'not needed yet', tone: 'neutral' });
  assert.deepEqual(standing(m([]), role('gpu', { done: 1, ok: false }) as never), { text: 'set up failed · blocks nothing', tone: 'warn' });
  assert.deepEqual(standing(m(['gpu']), role('gpu', { done: 1, ok: false }) as never), { text: 'set up failed', tone: 'danger' });
  assert.deepEqual(standing(m(['gpu']), role('gpu', null) as never), { text: 'not set up yet', tone: 'danger' });
  assert.deepEqual(standing(m([]), { ...role('tools', null), role: 'tools' } as never), { text: 'nothing lent yet', tone: 'neutral' });
});

// #2596: the chip read "✓ GPU jobs ready" over a failed last Set up while the server refused the work.
test('standing: a GPU box with a run-gpu task and a failed last Set up is not ready; an interrupted run is', async () => {
  const { standing, roleNote } = await import('../public/machine-role-cards.js');
  const role = (run: unknown) => ({ role: 'gpu', on: true, name: 'GPU jobs', caps: {}, projects: [1], setup: { run } }) as never;
  const box = { id: 1, online: true, blocks: ['gpu'], workspaces: [{ tasks: [{ name: 'run-gpu' }] }] } as never;
  assert.deepEqual(standing(box, role({ done: 1, ok: false })), { text: 'set up failed', tone: 'danger' });
  assert.deepEqual(standing(box, role({ done: 1, ok: false, interrupted: true })), { text: '✓ GPU jobs ready', tone: 'ok' });
  assert.deepEqual(standing(box, role({ done: 1, ok: true })), { text: '✓ GPU jobs ready', tone: 'ok' });
  const quiet = { id: 1, online: true, blocks: [], workspaces: [{ tasks: [{ name: 'run-gpu' }] }] } as never;
  assert.match(roleNote(quiet, role({ done: 1, ok: false })) ?? '', /press Set up again/);
  for (const name of ['tools', 'screen']) {
    const r = { role: name, on: true, name, caps: {}, projects: [1], setup: { run: { done: 1, ok: false } } } as never;
    assert.equal(standing({ id: 1, online: true, blocks: [], screen: {}, lend: { server: 's' } } as never, r).text, 'set up failed · blocks nothing', name);
  }
  const wsl = { id: 1, online: true, blocks: [], jobs: { gpu: true } } as never;
  assert.match(roleNote(wsl, role({ done: 1, ok: false })) ?? '', /WSL/);
});

test("CI's row says plainly when its Windows runner agent found no MSVC, and what to install (#2390)", async () => {
  const { roleNote, standing } = await import('../public/machine-role-cards.js');
  const ci = { role: 'ci', on: true, name: 'CI runners', caps: {}, projects: [1], setup: null } as never;
  const m = (msvc: boolean | null) => ({ id: 2, online: true, blocks: [], runner_agents: [{ os: 'windows', host: 'LAPTOP', since: 1, msvc }] }) as never;
  assert.deepEqual(standing(m(false), ci), { text: 'connected · no MSVC', tone: 'warn' });
  assert.match(
    roleNote(m(false), ci) ?? '',
    /^No MSVC here, so Rust schemes' Windows builds run on other PCs\. (Its owner can add|Install C\+\+ Build Tools adds) Visual Studio Build Tools \(C\+\+\) and the Windows SDK: about \d+ GB to download, \d+ GB on disk, 10 to 30 minutes\. The runner agent installs them itself; nobody needs to be at the PC\.$/,
  );
  // #2529: the install from the card shows its progress, and a failure its reason, with the button back.
  const at = (i: Record<string, unknown>, tools = ['msvc']) => ({ id: 2, online: true, blocks: [], runner_agents: [{ os: 'windows', host: 'LAPTOP', since: 1, msvc: false, tools_install: { tools, ...i } }] }) as never;
  // #2576: an install of other tools only isn't the C++ Build Tools'.
  assert.deepEqual(standing(at({ state: 'running', since: Date.now() }, ['dotnet-8']), ci), { text: 'connected · no MSVC', tone: 'warn' });
  assert.deepEqual(standing(at({ state: 'running', since: Date.now() - 7 * 60_000 }), ci), { text: 'installing C++ Build Tools', tone: 'info' });
  assert.match(roleNote(at({ state: 'running', since: Date.now() - 7 * 60_000 }), ci) ?? '', /^Installing the C\+\+ Build Tools: 7 min so far, usually 10 to 30\. Nobody needs to be at the PC/);
  assert.equal(roleNote(at({ state: 'asked', since: Date.now() }), ci), 'Asking the PC to install the C++ Build Tools…');
  assert.match(
    roleNote(at({ state: 'failed', since: 1, why: 'Visual Studio is in use on the PC; close it, then press Install again' }), ci) ?? '',
    /^The C\+\+ Build Tools install didn't finish: Visual Studio is in use on the PC; close it, then press Install again\. Rust schemes' Windows builds run on other PCs until it does\.$/,
  );
  assert.deepEqual(standing(at({ state: 'failed', since: 1, why: 'x' }), ci), { text: 'connected · no MSVC', tone: 'warn' });
  for (const msvc of [true, null]) {
    assert.deepEqual(standing(m(msvc), ci), { text: '✓ runner agent connected', tone: 'ok' }, `msvc ${msvc}`);
    assert.equal(roleNote(m(msvc), ci), null);
  }
});

test("a part's chip and note: a Set up a restart cut short didn't fail, one needing an administrator says so, and a CI agent that is gone is said", async () => {
  const { failedRun, roleNote, standing } = await import('../public/machine-role-cards.js');
  const m = (more: object = {}) => ({ id: 1, online: true, blocks: [], ...more }) as never;
  const role = (key: string, setup: object, more: object = {}) => ({ role: key, on: true, name: key, caps: {}, projects: [1], setup, ...more }) as never;
  const cut = role('gpu', { run: { done: 1, ok: false, interrupted: true } });
  assert.deepEqual(standing(m(), cut), { text: 'not needed yet', tone: 'neutral' });
  assert.doesNotMatch(roleNote(m(), cut) ?? '', /failed/);
  // One cut short after a failure leaves that failure standing (#3087).
  assert.ok(failedRun({ setup: { run: { kind: 'test', done: 1, ok: false, interrupted: true, failed_before: 'Access is denied.' } } } as never));
  const { runWord } = await import('../public/role-setup-card.js');
  assert.deepEqual(runWord({ kind: 'setup', done: 1, ok: false, interrupted: true } as never), ['neutral', 'Set up cut short']);
  assert.deepEqual(runWord({ kind: 'setup', done: 1, ok: false } as never), ['danger', 'Set up failed']);
  // An old pass says when it was, beside a runner that stopped since (#3162).
  assert.deepEqual(runWord({ kind: 'test', done: Date.now() - 26 * 3_600_000, ok: true } as never), ['ok', '✓ Test passed 1d ago']);
  assert.deepEqual(runWord({ kind: 'test', done: Date.now(), ok: true } as never), ['ok', '✓ Test passed']);
  assert.match(roleNote(m(), role('gpu', { run: { done: 1, ok: false, admin: { needs: ['wsl'], pm: null, script: true } } })) ?? '', /administrator command/);
  const ci = role('ci', { runner_agent: true });
  assert.deepEqual(standing(m(), ci), { text: 'not connected', tone: 'warn' });
  assert.match(roleNote(m(), ci) ?? '', /No CI job starts here/);
  assert.equal(standing(m({ runner_agents: [{ os: 'windows' }] }), ci).tone, 'ok');
  const bare = role('tools', { run: { done: 1, ok: false } });
  assert.deepEqual(standing(m({ lend: { server: null, workspaces: [] } }), bare), { text: 'nothing lent yet', tone: 'neutral' });
  assert.equal(roleNote(m({ lend: { server: null, workspaces: [] } }), bare), 'Tick a server or folder to lend.');
});

test('demand: a queued GPU job or build asks for its role; it blocks only while that role is on and not ready', async () => {
  const { MachineRelay } = await import('../src/machines.ts');
  const jobs = [{ go: 'now' }, { go: 'builds' }];
  const roles = [
    { role: 'gpu', on: true, setup: null as { run: { ok: boolean } } | null },
    { role: 'builds', on: true, setup: { run: { ok: true } } },
  ];
  const fake = (gpu: boolean) => ({ store: { machineJobs: () => jobs, machineRoles: () => roles }, gpuFound: () => gpu });
  assert.deepEqual(MachineRelay.prototype.demand.call(fake(false) as never, { id: 1 } as never), { asked: ['gpu', 'builds'], blocks: ['gpu'] });
  assert.deepEqual(MachineRelay.prototype.demand.call(fake(true) as never, { id: 1 } as never), { asked: ['gpu', 'builds'], blocks: [] });
  // Its job is refused after a failed Set up (machine-jobs.ts waits), so it does block, GPU found or not.
  roles[0]!.setup = { run: { ok: false } };
  assert.deepEqual(MachineRelay.prototype.demand.call(fake(true) as never, { id: 1 } as never).blocks, ['gpu']);
});

test("'Until 8 AM' is the next 8 AM: today's in the small hours, tomorrow's after it", () => {
  const at = (h: number, min = 0) => Date.UTC(2026, 11, 29, h + 8, min); // Dec 29, Pacific
  assert.equal(pcPauseEnd('morning', at(1)), at(8));
  assert.equal(pcPauseEnd('morning', at(8)), at(32));
  assert.equal(pcPauseEnd('morning', at(23, 30)), at(32));
  assert.equal(pcPauseEnd('hour', at(1)), at(2));
});

test("a role that can't come back when a timed pause ends stays paused, so Resume still offers it and says why", async () => {
  const { s, app, as, m, josh } = setup();
  await pauseMachine(app, as(josh), m, { pause: true, for: 'hour' });
  const [first, ...rest] = pausedRoles(s, m.id)!;
  const fails = Object.assign(Object.create(s), { setMachineRole: (id: number, role: string, x: object) => (role === first ? assert.fail('gone from this PC') : s.setMachineRole(id, role as never, x as never)) });
  await endTimedPauses({ ...app, store: fails }, Date.now() + 7_200_000);
  assert.deepEqual(pausedRoles(s, m.id), [first]);
  assert.equal(pausedUntil(s, m.id)!.until, null);
  assert.ok(rest.every((r) => s.machineRoles(m.id).find((x) => x.role === r)?.on));
});

test("a PC's minions are the ones whose turns run there, and only those in schemes the asker can see", async () => {
  const { s, app, runner, as, m, josh, cara, mine } = setup();
  const hers = s.createProject('cara-scheme', null, cara.id);
  const minion = (project_id: number, title: string) => s.createTicket({ project_id, title, permission_mode: 'default', created_by: 'x' });
  const [there, elsewhere, hidden] = [minion(mine.id, 'there'), minion(mine.id, 'elsewhere'), minion(hers.id, 'hidden')];
  const line = new TurnLine({ store: s } as never);
  const at = { [there.id]: m.id, [elsewhere.id]: m.id + 1, [hidden.id]: m.id };
  Object.assign(line, { granted: new Map(Object.entries(at).map(([id, place]) => [Number(id), { place }])) });
  runner.turnLine = line as never;
  const route = machineRoutes.find((r) => r.path === '/api/machines/:machine/minions')!;
  let said = '';
  const res = { writeHead: () => res, setHeader: () => {}, end: (b: string) => void (said = b) };
  await route.handler({ req: { headers: {} }, res, app, machine: m, session: as(josh) } as never);
  assert.deepEqual(JSON.parse(said), [{ scheme: mine.id, number: there.number, title: 'there' }]);
});

test("a new PC given a removed machine's id starts with no reconnects: its first connection is a first one", async () => {
  const { s, app, links, m, josh } = setup();
  links.connected(m.id, { started: 10 }, 100);
  links.ended(m.id, 'closed', 0, false, 200);
  assert.ok(links.connected(m.id, { started: 10 }, 205), 'the old PC dropped once');
  await dropMachine(app, m);
  const pc = s.createMachine('new-pc', '', 'Josh', josh.id);
  assert.equal(pc.id, m.id, 'the id is reused');
  assert.deepEqual(links.since(pc.id, 0).list, []);
  assert.equal(links.connected(pc.id, { started: 300 }, 310), null);
});
