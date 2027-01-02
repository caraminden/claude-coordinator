// What each PC can take now (src/pool-sight.ts, #2874): readings in, the pool's PCs, the scheduler's places and a build's
// whole-PC say out. A real store holds the machines, roles and lends; the agents' and the owner's readings are stand-ins.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Sample } from '../src/ci-load.ts';
import { Store } from '../src/db.ts';
import type { Role } from '../src/machine-roles.ts';
import { BUSY, type OwnerUse } from '../src/owner-busy.ts';
import type { PcUse, PoolLineJob } from '../src/pool-place.ts';
import { poolSight } from '../src/pool-sight.ts';

const NOW = Date.UTC(2026, 11, 22, 20, 0);
const GB = 1024 ** 3;
const FREE: OwnerUse = { pause: null, busy: null };
const busy = (o: { memory?: boolean; anyway?: boolean } = {}): OwnerUse => ({ pause: null, busy: { why: 'Cara is in a game', since: NOW, memory: false, anyway: false, ...o } });

/** One machine's readings: a connected Windows PC with both agents, nobody busy, until a case says otherwise. */
interface Readings {
  agent: boolean;
  windows: boolean;
  linux: boolean;
  removing: boolean;
  use: OwnerUse;
  pc: PcUse | null;
  quiet: number;
  msvc?: boolean;
}

/** A PC of Cara's with 16 threads and a VM on it, the scheme Peek, and nothing lent yet. */
function world() {
  const store = new Store(':memory:');
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const peek = store.createProject('Peek', null, cara.id).id;
  const add = (name: string, threads: number) => {
    const { id } = store.createMachine(name, `hash-${name}`, 'Cara', cara.id);
    store.updateMachine(id, { report: JSON.stringify({ os: 'windows', threads }) });
    store.setMachineRole(id, 'gpu', { on: false }); // a new machine starts with it on
    return id;
  };
  const desk = add('desk', 16);
  const vm = add('vm', 8);
  store.db.prepare('UPDATE machines SET vm_of = ? WHERE id = ?').run(desk, vm);
  const base = (): Readings => ({ agent: true, windows: true, linux: false, removing: false, use: FREE, pc: { threads: 16, used: 3 }, quiet: 0 });
  const is = new Map([desk, vm].map((id) => [id, base()]));
  const of = (id: number) => is.get(id)!;
  const line: Pick<PoolLineJob, 'scheme' | 'starting' | 'size' | 'measured'>[] = [];
  /** Memory needs the owner-busy watch was asked about, and the `since` each load reading was read from. */
  const looks: [number, number][] = [];
  const since = new Map<number, number>();
  const sample = (id: number): Sample => ({ at: NOW, host: `h${id}`, os: 'windows', cores: 16, cpu: 10, mem_total: 64 * GB, mem_free: 20 * GB, disk_total: 1000 * GB, disk_free: 400 * GB, queue: null, pressure: null, idle_sec: null, temp: null, hv: null, runners: [], restarts: [] });
  const sight = poolSight({
    store,
    machines: {
      isOnline: (id) => of(id).agent,
      runnerHost: (id, os = 'windows') => (of(id)[os] ? `${os}-${id}` : undefined),
      get runnerMsvc() {
        return new Map([...is].flatMap(([id, r]) => (r.msvc === undefined ? [] : [[id, r.msvc] as const])));
      },
    },
    removing: (id) => of(id).removing,
    load: {
      fresh: (id, os) => (of(id)[os] ? sample(id) : null),
      pcThreads: (id, _now, _window, _windows, from = 0) => (since.set(id, from), of(id).pc),
      runnerThreads: () => [],
      tools: new Map(),
    },
    owner: { look: (id, gb) => (looks.push([id, gb]), of(id).use), use: (id) => of(id).use },
    disk: () => ({ windows: null, linux: null, worker_gb: null }),
    pool: { line: () => line as PoolLineJob[], quietSince: (id) => of(id).quiet },
    turnSize: (id) => (id === undefined ? 12 : 3),
    has: () => null,
    now: () => NOW,
  });
  const lend = (id: number, role: Role, caps: Record<string, number> = {}) => store.setMachineRole(id, role, { on: true, projects: [peek], caps });
  const build = (id: number, threads: number, startedAt: number) => {
    const row = { machine_id: id, project_id: peek, ticket_id: null, contraption_id: null, asked_by: 'x', kind_hash: 'h', inputs: '[]', limit_s: 60, run_when: 'now', reason: 'r', created_at: 1 } as const;
    const j = store.addMachineJob({ ...row, kind_name: 'cargo', kind: JSON.stringify({ threads }), go: 'builds', state: 'running' });
    store.updateMachineJob(j.id, { started_at: startedAt });
  };
  const places = (outside: Parameters<typeof sight.schedPlaces>[1] = null) => sight.schedPlaces({ has: null, threads: 16, room: { measured: 1, reserve: 2, memFree: null } }, outside);
  return { store, cara, peek, desk, vm, of, line, looks, since, lend, build, sight, places, pc: (id: number) => sight.poolPcs().find((m) => m.id === id), place: (id: number) => places().find((p) => p.id === `m${id}`) };
}

// Why a PC starts nothing new, as CI, a build and the scheduler's place each say it, and the busy share that only narrows it.
// CI runs through the runner agent and a build through the machine agent, so losing one stops only its own kind.
const share = BUSY.ciShare;
const OFF: [name: string, readings: Partial<Readings>, ci: string | null, build: string | null, share?: number, place?: string][] = [
  ['free', {}, null, null],
  ['being removed', { removing: true }, 'is being removed', 'is being removed'],
  ['being removed and offline: removal is the reason', { removing: true, windows: false, agent: false }, 'is being removed', 'is being removed'],
  ['offline', { windows: false, agent: false }, 'is offline', 'is offline'],
  ['no runner agent', { windows: false }, 'is offline', null],
  ['no machine agent: the pool may start CI, the place as a whole is offline', { agent: false }, null, 'is offline', undefined, 'is offline'],
  ['paused', { use: { pause: { until: null, by: 'Cara', at: NOW, words: 'until resumed' }, busy: null } }, 'is paused until resumed', 'is paused until resumed'],
  ['outside its owner’s manners', { use: { ...FREE, held: 'on battery' } }, 'is on battery', 'is on battery'],
  ['owner busy: a smaller share, not off', { use: busy() }, null, null, share],
  ['owner busy, Run CI anyway', { use: busy({ anyway: true }) }, null, null],
  ['owner busy and short of memory', { use: busy({ memory: true }) }, 'is stepping back: Cara is in a game', 'is stepping back: Cara is in a game'],
];
for (const [name, readings, ci, build, sh, whole] of OFF)
  test(`off: ${name}`, () => {
    const w = world();
    w.lend(w.desk, 'ci');
    Object.assign(w.of(w.desk), readings);
    const [pc, place, b] = [w.pc(w.desk)!, w.place(w.desk)!, w.sight.buildPc(w.desk, 4)];
    assert.deepEqual([pc.off, place.off, b.off], [ci, whole ?? ci, build]);
    assert.deepEqual([pc.share, place.share, b.share], [sh, sh, sh]);
  });

test('with no runner agent its OS is unknown, it has no reading, and a build there goes by the books alone', () => {
  const w = world();
  w.lend(w.desk, 'ci');
  w.of(w.desk).windows = false;
  const pc = w.pc(w.desk)!;
  assert.deepEqual([pc.os, pc.hosts, pc.pc], [['windows', 'linux'], [], undefined]);
  assert.equal('use' in w.sight.buildPc(w.desk, 4), false);
});

test('only a machine with an owner and its CI switched on is a pool PC, and lending nobody reads no owner', () => {
  const w = world();
  assert.deepEqual(w.sight.poolPcs(), []);
  w.store.setMachineRole(w.desk, 'ci', { on: true, projects: [] });
  w.of(w.desk).use = busy({ memory: true });
  assert.deepEqual([w.pc(w.desk)!.schemes, w.pc(w.desk)!.use, w.pc(w.desk)!.off], [[], null, null]);
  w.store.db.prepare('UPDATE machines SET owner_id = NULL WHERE id = ?').run(w.desk);
  assert.deepEqual([w.pc(w.desk), w.place(w.desk)], [undefined, undefined]);
});

test('a test VM takes desktop jobs while signed in, not once its screen failed Set up; a PC of a person never does', () => {
  const w = world();
  w.lend(w.desk, 'ci');
  w.lend(w.vm, 'ci');
  assert.deepEqual([w.pc(w.desk)!.session, w.pc(w.vm)!.session], [false, true]);
  assert.deepEqual([w.pc(w.desk)!.vm, w.pc(w.vm)!.vm], [false, true]);
  w.of(w.vm).agent = false;
  assert.equal(w.pc(w.vm)!.session, false, 'nobody signed in');
  w.of(w.vm).agent = true;
  w.store.setMachineRole(w.vm, 'screen', { setup: { run: { ok: false, steps: [{ text: 'no screen', state: 'fail' }] } } });
  assert.deepEqual([w.pc(w.vm)!.session, w.pc(w.vm)!.off, w.place(w.vm)!.session], [false, null, false], 'its other jobs still go there');
});

test('a VM names the PC it runs on, for the pool and the scheduler', () => {
  const w = world();
  w.lend(w.desk, 'ci');
  w.lend(w.vm, 'ci');
  assert.deepEqual([w.pc(w.vm)!.host, w.place(w.vm)!.host], [w.desk, `m${w.desk}`]);
  assert.deepEqual(['host' in w.pc(w.desk)!, 'host' in w.place(w.desk)!], [false, false]);
});

// CI's cap is at most the PC's own threads; "Keep for me" is the PC's, so a VM keeps none.
const CAPS: [name: string, on: 'desk' | 'vm', caps: Record<string, number>, cap: number, keep: number | undefined][] = [
  ['none', 'desk', {}, 16, undefined],
  ['under its threads', 'desk', { threads: 6 }, 6, undefined],
  ['over its threads', 'desk', { threads: 64 }, 16, undefined],
  ['threads kept for its owner', 'desk', { keep_threads: 4 }, 16, 4],
  ['threads kept on a VM', 'vm', { keep_threads: 4 }, 8, undefined],
];
for (const [name, on, caps, cap, keep] of CAPS)
  test(`caps: ${name}`, () => {
    const w = world();
    w.lend(w[on], 'ci', caps);
    const pc = w.pc(w[on])!;
    assert.deepEqual([pc.limit, pc.cap, pc.keep, w.place(w[on])!.takes.ci!.threads], [cap, cap, keep, cap]);
  });

test("the owner's memory is read for the first waiting job of a scheme it lends to, else for a plain CI job", () => {
  const w = world();
  w.lend(w.desk, 'ci');
  w.pc(w.desk);
  w.line.push({ scheme: w.peek, starting: true, size: 2, measured: null }, { scheme: w.peek + 1, starting: false, size: 3, measured: null }, { scheme: w.peek, starting: false, size: 5, measured: null });
  w.pc(w.desk);
  assert.deepEqual(w.looks, [
    [w.desk, 4 * BUSY.memPerThreadGb],
    [w.desk, 5 * BUSY.memPerThreadGb],
  ]);
});

test('what its agents found there reaches the pool and the scheduler: MSVC, the CI tools and free memory', () => {
  const w = world();
  w.lend(w.desk, 'ci');
  assert.deepEqual([w.pc(w.desk)!.msvc, w.pc(w.desk)!.tools, w.pc(w.desk)!.mem], [null, null, { total: 64 * GB, free: 20 * GB }]);
  w.of(w.desk).msvc = false;
  assert.deepEqual([w.pc(w.desk)!.msvc, w.pc(w.desk)!.tools, w.place(w.desk)!.msvc, w.place(w.desk)!.tools], [false, { msvc: false }, false, { msvc: false }]);
});

test("a build on a PC lending CI reads its owner's last use, and leaves the memory watch to the pool's own look", () => {
  const w = world();
  w.lend(w.desk, 'ci');
  w.of(w.desk).use = busy();
  assert.equal(w.sight.buildPc(w.desk, 6).share, share);
  assert.deepEqual(w.looks, []);
});

test("a build gets the PC's CPU reading as its agent sent it, and null, which holds it, once none is fresh", () => {
  const w = world();
  w.lend(w.desk, 'builds');
  assert.deepEqual(w.sight.buildPc(w.desk, 6).use, { threads: 16, used: 3 });
  w.of(w.desk).pc = null;
  assert.equal(w.sight.buildPc(w.desk, 6).use, null);
});

test('a build just started counts on top of the reading; one the reading can show does not', () => {
  const w = world();
  w.lend(w.desk, 'ci');
  w.build(w.desk, 6, NOW - 1000);
  w.build(w.desk, 5, NOW - 3_600_000);
  assert.deepEqual([w.pc(w.desk)!.pc, w.place(w.desk)!.measured], [{ threads: 16, used: 9 }, 9]);
  w.of(w.desk).pc = null;
  assert.equal(w.pc(w.desk)!.pc, null, 'no fresh sample stays none');
});

test("a VM's readings from before its CI went quiet don't count, unless a build runs there; a PC's always do", () => {
  const w = world();
  w.lend(w.desk, 'ci');
  w.lend(w.vm, 'ci');
  w.of(w.desk).quiet = w.of(w.vm).quiet = NOW - 5000;
  w.sight.poolPcs();
  assert.deepEqual([w.since.get(w.desk), w.since.get(w.vm)], [0, NOW - 5000]);
  w.build(w.vm, 2, NOW - 1000);
  w.sight.poolPcs();
  assert.equal(w.since.get(w.vm), 0);
});

test('a PC lending only builds is a place for builds, not a pool PC, and off only when removed or without its machine agent', () => {
  const w = world();
  w.lend(w.desk, 'builds', { threads: 6 });
  w.of(w.desk).use = busy();
  assert.equal(w.pc(w.desk), undefined);
  const p = w.place(w.desk)!;
  assert.deepEqual(p.takes, { build: { schemes: [w.peek], threads: 6 } });
  assert.deepEqual([p.off, p.share, p.threads, p.measured, 'os' in p], [null, share, 16, 3, false]);
  w.sight.buildPc(w.desk, 6);
  assert.deepEqual(w.looks, [[w.desk, 6 * BUSY.memPerThreadGb]], "the watch is read for this build's own memory");
  w.of(w.desk).agent = false;
  assert.equal(w.place(w.desk)!.off, 'is offline');
});

test('every other role is a take of its own, and a PC lending nothing is no place', () => {
  const w = world();
  assert.equal(w.place(w.desk), undefined);
  w.lend(w.desk, 'turns', { threads: 8 });
  w.lend(w.desk, 'gpu');
  w.lend(w.desk, 'screen');
  assert.deepEqual(w.place(w.desk)!.takes, { turn: { schemes: [w.peek], jobs: 3, threads: 8 }, gpu: { schemes: [w.peek], jobs: 1 }, screen: { schemes: [w.peek], jobs: 1 } });
  assert.equal(w.place(w.desk)!.gpu, true);
});

test('perigee is always the first place; the cloud and GitHub steps are places only while outside places are on', () => {
  const w = world();
  const [perigee, github, ...rest] = w.places();
  assert.deepEqual([perigee!.id, perigee!.threads, perigee!.measured, perigee!.reserve, perigee!.takes.turn!.jobs], ['perigee', 16, 1, 2, 12]);
  assert.deepEqual([github!.id, Object.keys(github!.takes), rest], ['github', ['ci'], []]);
  const people = [
    { id: w.cara.id, name: 'Cara', login: true },
    { id: 99, name: 'Josh', login: false },
  ];
  const on = w.places({ people, switches: { helpers: true, sessions: false } });
  assert.deepEqual(
    on.map((p) => [p.id, Object.keys(p.takes)]),
    [
      ['perigee', ['turn', 'build', 'ci', 'cloud-step']],
      ['github', ['ci', 'cloud-step']],
      [`cloud:${w.cara.id}`, ['cloud-step']],
    ],
  );
});

test("one look at the places reads each machine's roles once, however many schemes there are (#3266)", () => {
  const w = world();
  const projects = [w.peek, ...Array.from({ length: 6 }, (_, i) => w.store.createProject(`S${i}`, null, w.cara.id).id)];
  for (const id of [w.desk, w.vm]) for (const role of ['ci', 'turns', 'builds', 'gpu', 'screen'] as const) w.store.setMachineRole(id, role, { on: true, projects });
  const reads = new Map<number, number>();
  const read = w.store.machineRolesRead;
  w.store.machineRolesRead = function (id) {
    reads.set(id, (reads.get(id) ?? 0) + 1);
    return read.call(this, id);
  };
  const seen = w.places();
  assert.deepEqual(seen.find((p) => p.id === `m${w.desk}`)?.takes.turn?.schemes, projects, 'every scheme it is lent to is listed');
  assert.deepEqual(
    [...reads].sort((a, b) => a[0] - b[0]),
    [
      [w.desk, 1],
      [w.vm, 1],
    ],
  );
  w.store.setMachineRole(w.desk, 'turns', { on: false });
  assert.equal(w.places().find((p) => p.id === `m${w.desk}`)?.takes.turn, undefined, 'the next look sees a role switched off since');
});
