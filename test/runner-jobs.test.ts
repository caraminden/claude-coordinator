// CI runner agent list jobs (#328): the hub sends a list job down the agent's stream and waits for its answer; RunnerJobs
// lets only members ask, picks the agents that may act for the scheme (by OS and host) and runs one job per scheme and per agent.
// Add and remove retired with standing runners (Build 11 P7). The agent is faked; GitHub is never asked.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, test } from 'node:test';
import { runnerAsk, RunnerJobs, RunnerTokens } from '../src/ci-runner.ts';
import { Credentials } from '../src/credentials.ts';
import { Store } from '../src/db.ts';
import { GithubLink } from '../src/github-link.ts';
import { MachineRelay } from '../src/machines.ts';

/** A job as the hub writes it to an agent. */
type AgentJob = { id: string; op: string; os?: string };

/** An agent's event stream: what the hub writes to it, parsed. */
function stream() {
  const res = new EventEmitter() as EventEmitter & ServerResponse & { sent: { runners: AgentJob }[] };
  res.sent = [];
  Object.assign(res, {
    writableLength: 0,
    writeHead() {},
    write(chunk: string) {
      for (const line of String(chunk).split('\n')) if (line.startsWith('data: ')) res.sent.push(JSON.parse(line.slice(6)));
      return true;
    },
    end() {
      res.emit('close');
    },
  });
  return res;
}

/** A GitHub no list job may reach: RunnerJobs holds no token. */
const noGithub = (() => Promise.reject(new Error('GitHub was asked'))) as typeof globalThis.fetch;

// Each connected agent holds a ping timer until its stream closes.
const relays: { relay: MachineRelay; store: Store }[] = [];
afterEach(() => {
  for (const { relay, store } of relays.splice(0)) for (const m of store.listMachines()) relay.disconnect(m.id);
});

function world() {
  const store = new Store(':memory:');
  const creds = new Credentials(store, 'secret');
  const link = new GithubLink(store, creds, 'client', 'shh');
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const olive = store.createUser({ name: 'Olive', login: 'olive' });
  const scheme = store.createProject('Peek Auras', 'https://github.com/caraminden/peek-auras.git', cara.id);
  const other = store.createProject('Other', 'https://github.com/caraminden/other.git', cara.id);
  store.addMember(scheme.id, josh.id);
  creds.put(cara.id, 'github', 'gho_cara', { login: 'caraminden', id: 1, name: null });
  const tokens = new RunnerTokens(store, link, true, noGithub);
  const relay = new MachineRelay(store, () => {});
  relays.push({ relay, store });
  const jobs = new RunnerJobs(store, relay);
  const pc = store.createMachine('cara-desktop-runners', 'x', 'Cara', cara.id);
  const agent = stream();
  // An owned CI host acts for the schemes on its list (#1933).
  store.setMachineProjects(pc.id, [scheme.id, other.id]);
  relay.connectAgent(pc, agent, { host: 'DESKTOP-G248IJ8', command: 'citadel runner agent', runners: true });
  /** Answer the last job the agent got. */
  const answer = (ok: boolean, output: string) => {
    const job = agent.sent.filter((m) => m.runners).at(-1)!.runners;
    assert.equal(relay.runnerResult(pc, { id: job.id, ok, output }), true);
    return job;
  };
  return { store, link, cara, josh, olive, scheme, other, relay, jobs, tokens, pc, agent, answer };
}

const tick = () => new Promise((r) => setTimeout(r, 30));
const LIST = { op: 'list', os: 'windows' } as const;

test('asks are checked: op list or logs (a slot with logs only), add and remove refused as retired, an os, a host', () => {
  assert.deepEqual(runnerAsk({ op: 'list' }), { op: 'list', os: 'windows' });
  assert.deepEqual(runnerAsk({ op: 'list', os: 'windows' }), { op: 'list', os: 'windows' });
  assert.deepEqual(runnerAsk({ op: 'list', os: 'linux' }), { op: 'list', os: 'linux' });
  assert.deepEqual(runnerAsk({ op: 'list', os: 'linux', host: 'DESK' }), { op: 'list', os: 'linux', host: 'DESK' });
  assert.deepEqual(runnerAsk({ op: 'list', host: '' }), { op: 'list', os: 'windows' });
  for (const op of ['add', 'remove']) assert.throws(() => runnerAsk({ op, os: 'windows' }), { status: 400, message: /retired/ }, op);
  for (const bad of [{ op: 'run' }, {}, { op: 'list', os: 'macos' }, { op: 'list', os: 'Linux' }, { op: 'list', host: 7 }, { op: 'list', host: 'a\nb' }, { op: 'list', host: 'x'.repeat(65) }, { op: 'logs', slot: 0 }, { op: 'logs', slot: 17 }, { op: 'logs', slot: '1' }, { op: 'list', slot: 1 }]) {
    assert.throws(() => runnerAsk(bad), { status: 400 }, JSON.stringify(bad));
  }
});

test('a runner agent is never offered to turns as an MCP machine, and whatever it says it offers is ignored', () => {
  const w = world();
  assert.deepEqual(w.relay.online(), []);
  w.relay.setInfo(w.pc, { servers: ['mcp', 'ws'] });
  assert.deepEqual(w.relay.online(), []);
  assert.deepEqual(
    w.relay.runnerMachines().map((m) => m.name),
    ['cara-desktop-runners'],
  );
  assert.equal(w.relay.view(w.pc).runners, true);
});

test('only members ask; one job per scheme and per agent; a failed or lost job comes back as failed', async () => {
  const w = world();
  await assert.rejects(w.jobs.start(w.scheme, w.olive.id, LIST), { status: 403, message: /Only Peek Auras's members/ });
  await assert.rejects(w.jobs.start(w.scheme, null, LIST), { status: 403 });
  w.store.updateUser(w.josh.id, { disabled_at: Date.now() });
  await assert.rejects(w.jobs.start(w.scheme, w.josh.id, LIST), { status: 403 });
  assert.equal(w.agent.sent.filter((m) => m.runners).length, 0, 'a refused ask never reaches the PC');

  await w.jobs.start(w.scheme, w.cara.id, LIST);
  await assert.rejects(w.jobs.start(w.scheme, w.cara.id, LIST), { status: 409, message: /already has a runner job running/ });
  await assert.rejects(w.jobs.start(w.other, w.cara.id, LIST), { status: 409, message: /busy with another scheme's job/ });
  const job = w.answer(false, 'list-runners: no runner of this scheme here');
  assert.deepEqual({ ...job, id: undefined }, { id: undefined, op: 'list' });
  const done = (await w.jobs.wait(w.scheme.id, 1000))!;
  assert.equal(done.ok, false);
  assert.match(done.text, /no runner of this scheme here/);

  // The agent drops mid-job: the job ends as failed instead of hanging.
  await w.jobs.start(w.other, w.cara.id, LIST);
  w.relay.disconnect(w.pc.id);
  const lost = (await w.jobs.wait(w.other.id, 1000))!;
  assert.equal(lost.ok, false);
  assert.match(lost.text, /went offline/);
  await assert.rejects(w.jobs.start(w.other, w.cara.id, LIST), { status: 409, message: /No CI runner agent that may act for Other is online/ });
});

test('an agent only answers its own jobs, and a machine that may not act for the scheme is never picked', async () => {
  const w = world();
  await w.jobs.start(w.scheme, w.josh.id, LIST);
  const job = w.agent.sent.find((m) => m.runners)!.runners;
  const stranger = w.store.createMachine('olive-pc', 'y', 'Olive', w.olive.id);
  assert.equal(w.relay.runnerResult(stranger, { id: job.id, ok: true, output: 'forged' }), false);
  assert.equal(w.relay.runnerResult(w.pc, { id: 'nope', ok: true, output: '' }), false);
  w.answer(true, 'actions.runner.x Running');
  assert.equal((await w.jobs.wait(w.scheme.id, 1000))!.ok, true);

  // Olive's own runner agent can't act for Peek Auras, so with Cara's gone there is none to pick.
  const w2 = world();
  w2.relay.disconnect(w2.pc.id);
  const olivePc = w2.store.createMachine('olive-pc', 'y', 'Olive', w2.olive.id);
  w2.relay.connectAgent(olivePc, stream(), { host: 'h', command: 'c', runners: true });
  await assert.rejects(w2.jobs.start(w2.scheme, w2.josh.id, LIST), { status: 409, message: /No CI runner agent/ });
});

test('logs (#2443): the agent log alone, or a slot of the scheme named by its repo, asking GitHub nothing', async () => {
  const w = world();
  assert.deepEqual(runnerAsk({ op: 'logs', slot: 3, os: 'linux' }), { op: 'logs', os: 'linux', slot: 3 });
  await w.jobs.start(w.scheme, w.josh.id, { op: 'logs', os: 'windows' });
  assert.deepEqual(w.answer(true, 'agent line'), { id: w.agent.sent.at(-1)!.runners.id, op: 'logs' });
  assert.equal((await w.jobs.wait(w.scheme.id, 1000))!.text, 'agent line');
  await w.jobs.start(w.scheme, w.josh.id, { op: 'logs', os: 'windows', slot: 3 });
  assert.deepEqual(w.answer(true, 'slot line'), { id: w.agent.sent.at(-1)!.runners.id, op: 'logs', repo: 'peek-auras', slot: 3 });
  await w.jobs.wait(w.scheme.id, 1000);
  // A slot is named by its repo, so a scheme with none fails before the PC is asked.
  const bare = w.store.createProject('Bare', null, w.cara.id);
  w.store.setMachineProjects(w.pc.id, [bare.id]);
  const sent = w.agent.sent.length;
  await assert.rejects(w.jobs.start(bare, w.cara.id, { op: 'logs', os: 'windows', slot: 1 }), { status: 409, message: /no GitHub repo/ });
  assert.equal(w.agent.sent.length, sent);
});

test('a Linux list (#510) goes only to the Linux agent in WSL, and a Windows one never reaches it', async () => {
  const w = world();
  // With only the Windows agent online, a Linux ask has nowhere to go.
  await assert.rejects(w.jobs.start(w.scheme, w.josh.id, { op: 'list', os: 'linux' }), (e: Error & { status: number }) => e.status === 409 && /Linux CI runner agent/.test(e.message));
  const wsl = w.store.createMachine('cara-desktop-linux', 'y', 'Cara', w.cara.id);
  w.store.setMachineProjects(wsl.id, [w.scheme.id]);
  const agent = stream();
  w.relay.connectAgent(wsl, agent, { host: 'DESKTOP-G248IJ8', command: 'citadel runner agent', runners: true, os: 'linux' });
  assert.deepEqual(
    w.relay.runnerMachines('linux').map((m) => m.name),
    ['cara-desktop-linux'],
  );
  assert.deepEqual(
    w.relay.runnerMachines().map((m) => m.name),
    ['cara-desktop-runners'],
    'a Windows ask never reaches the Linux agent',
  );

  const started = await w.jobs.start(w.scheme, w.josh.id, { op: 'list', os: 'linux' });
  assert.equal(started.os, 'linux');
  assert.equal(started.machine, 'cara-desktop-linux');
  assert.equal(w.agent.sent.filter((m) => m.runners).length, 0, 'the Windows agent got nothing');
  const job = agent.sent.filter((m) => m.runners).at(-1)!.runners;
  assert.deepEqual({ ...job, id: undefined }, { id: undefined, op: 'list' }, 'the same job shape: the agent picks its scripts');
  assert.equal(w.relay.runnerResult(wsl, { id: job.id, ok: true, output: 'actions.runner.linux Running' }), true);
  const done = (await w.jobs.wait(w.scheme.id, 5000))!;
  assert.equal(done.ok, true, done.text);
  assert.equal(done.text, 'actions.runner.linux Running');
  w.relay.disconnect(wsl.id);
});

/** A second PC with a runner agent, as a second host (C1 of the worker machines plan). */
function secondPc(w: ReturnType<typeof world>, host = 'LAPTOP-JOSH') {
  const pc = w.store.createMachine('josh-laptop-runners', 'z', 'Cara', w.cara.id);
  w.store.setMachineProjects(pc.id, [w.scheme.id]);
  const agent = stream();
  w.relay.connectAgent(pc, agent, { host, command: 'citadel runner agent', runners: true });
  const answer = (ok: boolean, output: string) => {
    const job = agent.sent.filter((m) => m.runners).at(-1)!.runners;
    assert.equal(w.relay.runnerResult(pc, { id: job.id, ok, output }), true);
    return job;
  };
  return { pc, agent, answer };
}

test('a host is named by its machine or its hostname; a list with none reaches every host; an unknown host says which exist', async () => {
  const w = world();
  const two = secondPc(w);
  await assert.rejects(w.jobs.start(w.scheme, w.cara.id, { ...LIST, host: 'nope' }), { status: 409, message: /No CI runner host named nope.*cara-desktop-runners.*josh-laptop-runners/s });
  await w.jobs.start(w.scheme, w.cara.id, LIST);
  w.answer(true, 'one');
  await tick();
  two.answer(true, 'two');
  const done = (await w.jobs.wait(w.scheme.id, 3000))!;
  assert.equal(done.ok, true);
  assert.match(done.text, /cara-desktop-runners[\s\S]*one[\s\S]*josh-laptop-runners[\s\S]*two/);
  await w.jobs.start(w.scheme, w.cara.id, { ...LIST, host: 'laptop-josh' });
  assert.equal(two.agent.sent.filter((m) => m.runners).length, 2);
  assert.equal(w.agent.sent.filter((m) => m.runners).length, 1, 'the desktop got nothing');
});

test("a member's own CI host runs CI only for the schemes they lent it to and are in (#1933)", async () => {
  const w = world();
  // Josh, no admin, adds his own PC. Its runner agent joining switches its CI on for every scheme he is in, and no other
  // (Build 7 M2b; Josh, 2026-11-25, "Every scheme you're in"): Peek Auras's CI may use it, the other scheme's may not.
  const pc = w.store.createMachine('josh-pc', 'x', 'Josh', w.josh.id);
  const agent = stream();
  w.relay.connectAgent(pc, agent, { host: 'JOSH-PC', command: 'citadel runner agent', runners: true, os: 'linux' });
  const list = () => w.jobs.start(w.scheme, w.josh.id, { op: 'list', os: 'linux' });
  // The same rule holds for the names its own scripts ask for.
  const names = () => w.tokens.names(w.store.getMachine(pc.id)!, w.scheme.id);
  assert.equal(names().label, 'peek-auras-ci');
  assert.throws(() => w.tokens.names(w.store.getMachine(pc.id)!, w.other.id), { status: 404 });
  // Unticked, it acts for no scheme.
  w.store.setMachineProjects(pc.id, []);
  assert.throws(names, { status: 404 });
  await assert.rejects(list(), { status: 409 });
  // Lent to a scheme he is not in: still nothing for it.
  w.store.setMachineProjects(pc.id, [w.other.id]);
  await assert.rejects(w.jobs.start(w.other, w.cara.id, { op: 'list', os: 'linux' }), { status: 409 });
  w.store.setMachineProjects(pc.id, [w.scheme.id]);
  assert.equal(names().label, 'peek-auras-ci');
  assert.equal((await list()).machine, 'josh-pc');
  const job = agent.sent.find((m) => m.runners)!.runners;
  w.relay.runnerResult(pc, { id: job.id, ok: true, output: 'none' });
  await tick();
  w.store.setMachineProjects(pc.id, []);
  assert.throws(names, { status: 404 }, 'un-lent again');
  w.store.setMachineProjects(pc.id, [w.scheme.id]);
  // He leaves the scheme: the lend stays on the list and reaches nothing.
  w.store.removeMember(w.scheme.id, w.josh.id);
  await assert.rejects(w.jobs.start(w.scheme, w.cara.id, { op: 'list', os: 'linux' }), { status: 409 });
});
