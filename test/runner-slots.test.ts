// One-job runners (runner pool P2, #2269): a just-in-time config only for a machine lending CI to the scheme, handed out
// once by a one-time id, never sent to the agent; an agent's slot reports checked; a slot's leftovers taken off GitHub.
// GitHub and the agent are faked; nothing here reaches either.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Listed, noSelfUpdate, RunnerTokens } from '../src/ci-runner.ts';
import { Credentials } from '../src/credentials.ts';
import { type Machine, Store } from '../src/db.ts';
import { GithubLink } from '../src/github-link.ts';
import type { RunnerJob } from '../src/machines.ts';
import { OneTime, POOL_NAME, poolName, RunnerSlots, slotReport } from '../src/runner-slots.ts';
import { until } from './wait.ts';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');
/** A config in GitHub's shape: base64 JSON of the runner's files, each base64 too. */
const CONFIG = b64({ '.runner': b64({ agentId: 7, agentName: 'x', poolId: 1, workFolder: '_work' }), '.credentials': b64({ scheme: 'OAuth' }), '.credentials_rsaparams': b64({ d: 'secret-ish' }) });

function world() {
  const store = new Store(':memory:');
  const creds = new Credentials(store, 'secret');
  const link = new GithubLink(store, creds, 'client', 'shh');
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const olive = store.createUser({ name: 'Olive', login: 'olive' });
  const scheme = store.createProject('Peek Auras', 'https://github.com/caraminden/peek-auras.git', cara.id);
  const other = store.createProject('Delve', 'https://github.com/caraminden/delve.git', cara.id);
  creds.put(cara.id, 'github', 'gho_cara', { login: 'caraminden', id: 1, name: null });
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace('https://api.github.com', '');
    calls.push({ path: `${init?.method} ${path}`, body: init?.body ? JSON.parse(String(init.body)) : {} });
    if (init?.method === 'POST' && path === '/repos/caraminden/peek-auras/actions/runners/generate-jitconfig') return Response.json({ runner: { id: 9 }, encoded_jit_config: CONFIG }, { status: 201 });
    return Response.json({ message: 'unfaked' }, { status: 500 });
  }) as typeof globalThis.fetch;
  const tokens = new RunnerTokens(store, link, true, fetch);
  /** A machine whose CI role is `on`, lent to `lent`. */
  const pc = (name: string, owner: number, on: boolean, lent: number[]) => {
    const m = store.createMachine(name, 'x', 'Cara', owner);
    store.writeMachineRoles(m.id, (roles) => roles.map((r) => (r.role === 'ci' ? { ...r, on, projects: lent } : r)));
    return store.getMachine(m.id)!;
  };
  return { store, cara, olive, scheme, other, tokens, calls, pc };
}

test('only a machine lending CI to the scheme gets a one-job config, minted as the owner with self-update off', async () => {
  const w = world();
  const desk = w.pc('desk', w.cara.id, true, [w.scheme.id]);
  const config = await w.tokens.jit(desk, w.scheme, 'pool-m1-w1-j5', ['peek-auras-ci']);
  assert.deepEqual(w.calls[0], { path: 'POST /repos/caraminden/peek-auras/actions/runners/generate-jitconfig', body: { name: 'pool-m1-w1-j5', runner_group_id: 1, labels: ['peek-auras-ci'], work_folder: '_work' } });
  const files = JSON.parse(Buffer.from(config, 'base64').toString());
  assert.equal(JSON.parse(Buffer.from(files['.runner'], 'base64').toString()).disableUpdate, true);
  assert.equal(files['.credentials_rsaparams'], JSON.parse(Buffer.from(CONFIG, 'base64').toString())['.credentials_rsaparams']);

  // CI off, lent only to another scheme, or its owner not in the scheme: refused before GitHub is asked.
  await assert.rejects(w.tokens.jit(w.pc('off', w.cara.id, false, [w.scheme.id]), w.scheme, 'n', ['l']), { status: 404 });
  await assert.rejects(w.tokens.jit(w.pc('elsewhere', w.cara.id, true, [w.other.id]), w.scheme, 'n', ['l']), { status: 404 });
  await assert.rejects(w.tokens.jit(w.pc('olive-pc', w.olive.id, true, [w.scheme.id]), w.scheme, 'n', ['l']), { status: 404 });
  w.store.updateUser(w.cara.id, { disabled_at: Date.now() });
  await assert.rejects(w.tokens.jit(desk, w.scheme, 'n', ['l']), { status: 404 });
  assert.equal(w.calls.length, 1);
});

test("a one-job runner's name GitHub already has, offline and idle, is a dead start's: taken off and asked again once; one online is left", async () => {
  const w = world();
  const desk = w.pc('desk', w.cara.id, true, [w.scheme.id]);
  const runners = [
    { id: 36, name: 'pool-m7-w1-j5', status: 'offline', busy: false, labels: [] },
    { id: 37, name: 'pool-m7-w2-j6', status: 'online', busy: false, labels: [] },
  ];
  const calls: string[] = [];
  w.tokens = new RunnerTokens(w.store, new GithubLink(w.store, new Credentials(w.store, 'secret'), 'client', 'shh'), true, (async (url: string, init?: RequestInit) => {
    const path = url.replace('https://api.github.com/repos/caraminden/peek-auras/actions/runners', '');
    calls.push(`${init?.method} ${path}`);
    if (init?.method === 'GET') return Response.json({ runners });
    if (init?.method === 'DELETE') {
      runners.splice(
        runners.findIndex((x) => `/${x.id}` === path),
        1,
      );
      return new Response(null, { status: 204 });
    }
    const { name } = JSON.parse(String(init?.body));
    if (runners.some((x) => x.name === name)) return Response.json({ message: 'Already exists - A runner with the name *** already exists.' }, { status: 409 });
    return Response.json({ runner: { id: 9 }, encoded_jit_config: CONFIG }, { status: 201 });
  }) as typeof globalThis.fetch);
  assert.ok(await w.tokens.jit(desk, w.scheme, 'pool-m7-w1-j5', ['peek-auras-ci']));
  assert.deepEqual(calls, ['POST /generate-jitconfig', 'GET ?per_page=100', 'DELETE /36', 'POST /generate-jitconfig']);
  calls.length = 0;
  // Online: a runner of that name is up (it may take the job), so it is left and the refusal stands.
  await assert.rejects(w.tokens.jit(desk, w.scheme, 'pool-m7-w2-j6', ['peek-auras-ci']), { status: 502, message: /Already exists/ });
  assert.deepEqual(calls, ['POST /generate-jitconfig', 'GET ?per_page=100']);
});

test('noSelfUpdate passes a config of another shape through unchanged', () => {
  for (const odd of ['not base64 json', b64({ other: 1 }), b64({ '.runner': b64([1, 2]) }), b64({ '.runner': 'bm90IGpzb24=' })]) assert.equal(noSelfUpdate(odd), odd);
});

test('a one-time id hands its config out once, to the first who holds it, and lapses', async () => {
  const once = new OneTime();
  const id = once.put('CFG');
  assert.match(id, /^[0-9a-f]{48}$/);
  assert.equal(once.take(id.toUpperCase()), null);
  assert.equal(once.take({ id }), null);
  assert.equal(once.take(id), 'CFG');
  assert.equal(once.take(id), null);
  const lapsing = once.put('CFG', 1);
  await until('the id lapsed', () => once.size === 0);
  assert.equal(once.take(lapsing), null);
});

test("an agent's slot report is checked field by field, names one of its own slot's runners, and a job's name is kept short and printable", () => {
  const m = { id: 4 } as Machine;
  const r = slotReport(m, { scheme: 2, slot: 3, os: 'linux', event: 'took', runner: 'pool-m4-l3-j77', job: `build\u0007\n${'x'.repeat(300)}`, code: 'no' }, 99);
  assert.deepEqual({ ...r, job: r.job?.slice(0, 7) }, { machineId: 4, scheme: 2, slot: 3, os: 'linux', event: 'took', runner: 'pool-m4-l3-j77', job: 'build  ', at: 99 });
  assert.equal(r.job?.length, 200);
  const ok = { scheme: 2, slot: 3, os: 'windows', event: 'ended', runner: 'pool-m4-w3-a1b2c3' };
  slotReport(m, ok);
  // Another machine's, another slot's or OS's runner, a standing runner, or none: a report can only end its own.
  const others = [{ runner: 'pool-m5-w3-a1b2c3' }, { runner: 'pool-m4-w2-a1b2c3' }, { runner: 'pool-m4-l3-a1b2c3' }, { runner: 'DESK-peek-auras' }, { runner: undefined }, { runner: 'pool-m4-w3-' }];
  for (const bad of [{ scheme: 0 }, { slot: 17 }, { slot: 1.5 }, { os: 'mac' }, { event: 'exploded' }, ...others]) {
    assert.throws(() => slotReport(m, { ...ok, ...bad }), { status: 400 }, JSON.stringify(bad));
  }
});

/** RunnerSlots over a faked GitHub list and a faked agent. */
function slots() {
  const store = new Store(':memory:');
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const project = store.createProject('Peek Auras', 'https://github.com/caraminden/peek-auras.git', cara.id);
  const desk = store.createMachine('desk', 'x', 'Cara', cara.id);
  store.writeMachineRoles(desk.id, (roles) => roles.map((r) => (r.role === 'ci' ? { ...r, on: true, projects: [project.id] } : r)));
  const machine = store.getMachine(desk.id)!;
  const listed: Listed[] = [];
  const removed: number[] = [];
  const sent: RunnerJob[] = [];
  let nextId = 100;
  const tokens = {
    jit: async (_m: Machine, _p: unknown, name: string) => {
      listed.push({ id: nextId++, name, status: 'offline', busy: false, labels: [] });
      return 'THE-CONFIG';
    },
    listed: async () => {
      if (w.listFails > 0) {
        w.listFails--;
        throw new Error('GitHub is away');
      }
      const now = listed.map((x) => ({ ...x }));
      w.afterList();
      return now;
    },
    removeById: async (_p: unknown, id: number) => {
      const at = listed.findIndex((x) => x.id === id);
      if (at >= 0 && listed[at].busy) throw new Error('busy');
      removed.push(id);
      if (at >= 0) listed.splice(at, 1);
      return at >= 0;
    },
  };
  const relay = {
    runnerJob: async (id: number, job: RunnerJob, os?: string) => {
      sent.push(job);
      const key = `${id}:${os}`;
      w.busy.set(key, (w.busy.get(key) ?? 0) + 1);
      w.most = Math.max(w.most, w.busy.get(key)!);
      try {
        await w.gate(job);
      } finally {
        w.busy.set(key, w.busy.get(key)! - 1);
      }
      return { ok: w.agentOk, output: w.agentOk ? 'started' : 'refused' };
    },
  };
  const rs = new RunnerSlots(store, tokens, relay, 0);
  const w = {
    store,
    project,
    machine,
    listed,
    removed,
    sent,
    rs,
    lists: 0,
    listFails: 0,
    agentOk: true,
    afterList: () => {},
    /** Each agent's (machine and OS) jobs at once, and the most any agent had. */
    busy: new Map<string, number>(),
    most: 0,
    /** Holds an agent's answer until it resolves. */
    gate: async (_job: RunnerJob): Promise<void> => {},
  };
  return w;
}

test("a standby start (#2639) is named for its tag, which carries its idle limit, and is no job's runner", async () => {
  const w = slots();
  const r = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 2, labels: ['peek-auras-ci-linux'], standby: 'i15smf2k1a' });
  assert.equal(r.name, `pool-m${w.machine.id}-l2-i15smf2k1a`);
  assert.match(r.name, POOL_NAME);
  await assert.rejects(w.rs.start(w.project, w.machine, { os: 'linux', slot: 2, labels: ['peek-auras-ci-linux'], standby: 'x; rm' }), { status: 400 });
  await assert.rejects(w.rs.start(w.project, w.machine, { os: 'linux', slot: 2, labels: ['peek-auras-ci-linux'], standby: 'i15s1', job: 5 }), { status: 400 });
});

test('after a restart, idle standbys named before it come off GitHub; busy, newer and other runners stay (#2639)', async () => {
  const w = slots();
  const m = w.machine.id;
  const at = (t: number) => t.toString(36);
  const names = [`pool-m${m}-l1-i15s${at(1000)}`, `pool-m${m}-w1-i15s${at(2000)}`, `pool-m${m}-l2-i15s${at(5000)}`, `pool-m${m}-l3-j77`, 'cara-desktop'];
  names.forEach((name, i) => w.listed.push({ id: i + 1, name, status: 'online', busy: false, labels: [] }));
  w.listed[1].busy = true;
  await w.rs.dropStandbys(w.project, 3000);
  assert.deepEqual(
    w.listed.map((x) => x.name),
    names.slice(1),
  );
});

test("a later start for the same job takes the pool's `again` into its name, which every agent still takes (#2305)", async () => {
  const w = slots();
  const r = await w.rs.start(w.project, w.machine, { os: 'windows', slot: 1, labels: ['peek-auras-ci'], job: 141233986962, again: 1 });
  assert.equal(r.name, `pool-m${w.machine.id}-w1-j141233986962r1`);
  assert.match(r.name, POOL_NAME);
  await assert.rejects(w.rs.start(w.project, w.machine, { os: 'windows', slot: 1, labels: ['peek-auras-ci'], job: 5, again: -1 }), { status: 400 });
});

test('a start mints for the slot, sends the agent only the one-time id, and the launcher swaps it for the config', async () => {
  const w = slots();
  const r = await w.rs.start(w.project, w.machine, { os: 'windows', slot: 2, labels: ['peek-auras-ci'], job: 555 });
  assert.equal(r.name, `pool-m${w.machine.id}-w2-j555`);
  assert.equal(w.sent.length, 1);
  const job = w.sent[0];
  assert.ok(job.op === 'start');
  assert.deepEqual(Object.keys(job).sort(), ['name', 'once', 'op', 'scheme', 'slot']);
  assert.equal(job.name, r.name);
  assert.ok(!JSON.stringify(job).includes('THE-CONFIG'), 'the config never goes to the agent');
  assert.equal(w.rs.once.take(job.once), 'THE-CONFIG');
  assert.equal(w.rs.once.take(job.once), null);
  // A desktop job needs a person's session, which only Windows has (P6).
  for (const bad of [{ slot: 0 }, { slot: 17 }, { labels: [] }, { labels: ['a b'] }, { job: -1 }, { labels: ['peek-auras-desktop'] }]) {
    await assert.rejects(w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['x'], ...bad }), { status: 400 }, JSON.stringify(bad));
  }
});

test("a desktop job's start asks a test-box VM's Windows agent for its signed-in session, and a plain one never does (P6)", async () => {
  const w = slots();
  const vm = w.store.createMachine('test-vm', 'x', 'Cara', Number(w.machine.owner_id));
  assert.ok(w.store.linkMachineVm(vm.id, w.machine.id));
  await w.rs.start(w.project, w.store.getMachine(vm.id)!, { os: 'windows', slot: 1, labels: ['self-hosted', 'Peek-Auras-desktop'], job: 7 });
  await w.rs.start(w.project, w.machine, { os: 'windows', slot: 2, labels: ['self-hosted', 'peek-auras-ci'], job: 8 });
  // Citadel's heavy desktop build is a size on a Linux runner, not a session (its desktop.yml).
  await w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['self-hosted', 'citadel-ci-linux', 'citadel-heavy-desktop'], job: 9 });
  assert.deepEqual(
    w.sent.map((j) => j.op === 'start' && [j.slot, j.session]),
    [
      [1, true],
      [2, undefined],
      [1, undefined],
    ],
  );
});

test("a desktop job never starts in a person's own session: on a PC that isn't a test-box VM it is refused before GitHub mints (#2305)", async () => {
  const w = slots();
  await assert.rejects(w.rs.start(w.project, w.machine, { os: 'windows', slot: 1, labels: ['self-hosted', 'peek-auras-desktop'], job: 7 }), { status: 409, message: /test-box VM/ });
  assert.deepEqual(w.listed, [], 'GitHub minted nothing');
  assert.deepEqual(w.sent, []);
});

test("starts on one agent go one at a time, each after the one before it answered, a failed one too; another agent's don't wait (#2360)", async () => {
  const w = slots();
  const open: (() => void)[] = [];
  w.gate = (job) => (job.op === 'start' && job.slot === 9 ? Promise.resolve() : new Promise<void>((r) => open.push(r)));
  const start = (os: 'windows' | 'linux', slot: number) => w.rs.start(w.project, w.machine, { os, slot, labels: ['x'] });
  // The agent turned three starts at once into two "busy with start" refusals (Peek Auras, 2026-11-28).
  const a = start('windows', 1);
  const b = start('windows', 2);
  const c = start('windows', 3);
  // Linux is the WSL agent: an agent of its own.
  const other = start('linux', 9);
  assert.equal((await other).ok, true, "the Linux agent's start didn't wait on Windows'");
  await until('the first start reaches the agent', () => open.length === 1);
  assert.deepEqual(w.sent.map((j) => j.op === 'start' && j.slot).sort(), [1, 9], 'slots 2 and 3 wait for 1');
  w.agentOk = false;
  open[0]();
  assert.equal((await a).ok, false);
  await until('the second goes once the first answered', () => open.length === 2);
  w.agentOk = true;
  open[1]();
  assert.equal((await b).ok, true);
  await until('then the third', () => open.length === 3);
  open[2]();
  assert.equal((await c).ok, true);
  assert.equal(w.most, 1, 'never two jobs on one agent at once');
  assert.deepEqual(
    w.sent.slice(2).map((j) => j.op === 'start' && j.slot),
    [2, 3],
  );
});

test('a start the agent refuses drops its id and takes off the runner it minted, and only that one', async () => {
  const w = slots();
  // Slot 1's runner is up and waiting for its job; a second start in that slot is refused (its script: still running).
  const first = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['x'] });
  w.agentOk = false;
  const r = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['x'] });
  assert.equal(r.ok, false);
  const job = w.sent[1];
  assert.ok(job.op === 'start');
  assert.equal(w.rs.once.take(job.once), null);
  await until('the refused runner is gone', () => w.listed.length === 1);
  assert.deepEqual(
    w.listed.map((x) => x.name),
    [first.name],
  );
});

test('an end takes off only the runner it names, and waits out one GitHub still calls busy or a list that failed', async () => {
  const w = slots();
  const one = await w.rs.start(w.project, w.machine, { os: 'windows', slot: 1, labels: ['x'] });
  await w.rs.start(w.project, w.machine, { os: 'windows', slot: 2, labels: ['x'] });
  // Another machine's runner and a standing runner share the repo: never touched.
  w.listed.push({ id: 1, name: poolName(w.machine.id + 1, 'windows', 1, 7), status: 'online', busy: false, labels: [] }, { id: 2, name: 'DESK-peek-auras', status: 'online', busy: false, labels: [] });
  const slot1 = w.listed[0];
  slot1.busy = true;
  // The first list fails; GitHub sees the killed runner go only on the look after.
  w.listFails = 1;
  w.afterList = () => {
    w.lists++;
    slot1.busy = false;
  };
  assert.equal(await w.rs.cleanUp(w.project, one.name), true);
  assert.equal(w.lists, 2);
  assert.deepEqual(
    w.listed.map((x) => x.name.replace(/[^-]+$/, '')),
    [`pool-m${w.machine.id}-w2-`, `pool-m${w.machine.id + 1}-w1-`, 'DESK-peek-'],
  );
  // Gone already (a one-job runner that ran its job): nothing to do.
  assert.equal(await w.rs.cleanUp(w.project, one.name), true);
});

test("a late end report takes off only its own runner, never the slot's next one", async () => {
  const w = slots();
  const old = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['x'] });
  // The agent's ended report for the old runner waits in its outbox while the slot's next runner starts.
  const next = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['x'] });
  w.rs.report(w.machine, { scheme: w.project.id, slot: 1, os: 'linux', event: 'ended', runner: old.name });
  await until('the old runner is gone', () => !w.listed.some((x) => x.name === old.name));
  assert.deepEqual(
    w.listed.map((x) => x.name),
    [next.name],
  );
});

test("an agent's ended report cleans up its runner; one for a scheme that's gone is refused", async () => {
  const w = slots();
  const seen: string[] = [];
  w.rs.onReport = (r) => seen.push(`${r.event}${r.code ?? ''}`);
  const { name } = await w.rs.start(w.project, w.machine, { os: 'windows', slot: 3, labels: ['x'] });
  w.rs.report(w.machine, { scheme: w.project.id, slot: 3, os: 'windows', event: 'took', runner: name, job: 'test' });
  assert.equal(w.listed.length, 1);
  w.rs.report(w.machine, { scheme: w.project.id, slot: 3, os: 'windows', event: 'ended', runner: name, code: 0 });
  await until('the ended runner is gone', () => w.listed.length === 0);
  assert.deepEqual(seen, ['took', 'ended0']);
  assert.throws(() => w.rs.report(w.machine, { scheme: 999, slot: 3, os: 'windows', event: 'ended', runner: name }), { status: 404 });
  // A machine that hosts no CI can't make Citadel list a scheme's runners.
  const laptop = w.store.createMachine('laptop', 'x', 'Cara', w.store.getProject(w.project.id)!.owner_id!);
  assert.throws(() => w.rs.report(laptop, { scheme: w.project.id, slot: 3, os: 'windows', event: 'ended', runner: poolName(laptop.id, 'windows', 3) }), { status: 404 });
});

test('a retry runner that takes the job takes off the offline runner it replaced, and leaves an online one (#2398)', async () => {
  const w = slots();
  const first = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['x'], job: 555 });
  const retry = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 1, labels: ['x'], job: 555, again: 1 });
  const other = await w.rs.start(w.project, w.machine, { os: 'linux', slot: 2, labels: ['x'], job: 556 });
  w.listed.find((x) => x.name === retry.name)!.status = 'online';
  w.rs.report(w.machine, { scheme: w.project.id, slot: 1, os: 'linux', event: 'took', runner: retry.name, job: 'bench' });
  await until('the first runner is gone', () => !w.listed.some((x) => x.name === first.name));
  assert.deepEqual(
    w.listed.map((x) => x.name),
    [retry.name, other.name],
  );
});
