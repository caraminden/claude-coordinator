// One-click undo for a scheme's move to the runner pool (P6): its old runners are parked by label, put back on switch-off,
// and come off for good only once the move is kept. GitHub is faked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PARK_LABEL, RunnerPark, parkKey } from '../src/runner-park.ts';
import type { Listed } from '../src/ci-runner.ts';
import { Store } from '../src/db.ts';

function world() {
  const store = new Store(':memory:');
  const p = store.createProject('Peek Auras', null);
  const runners: Listed[] = [
    { id: 1, name: 'DESK', status: 'online', busy: false, labels: ['self-hosted', 'Windows', 'X64', 'peek-auras-ci'] },
    { id: 2, name: 'DESK-heavy', status: 'offline', busy: false, labels: ['self-hosted', 'Windows', 'X64', 'peek-auras-heavy', 'extra'] },
    { id: 3, name: 'pool-m2-w1-j9', status: 'online', busy: true, labels: ['self-hosted', 'peek-auras-ci'] },
  ];
  const w = { store, p, runners, pooled: true, down: false, puts: [] as string[] };
  const boot = () =>
    new RunnerPark({
      store,
      pooled: () => w.pooled,
      log: () => {},
      tokens: {
        listed: async () => runners.map((r) => ({ ...r, labels: [...r.labels] })),
        setLabels: async (_p, id, labels) => {
          if (w.down) throw new Error('GitHub is down');
          w.puts.push(`${id}:${labels.join(',')}`);
          const r = runners.find((x) => x.id === id)!;
          r.labels = [...r.labels.filter((l) => ['self-hosted', 'Windows', 'X64'].includes(l)), ...labels];
        },
      },
    });
  const custom = (id: number) => runners.find((r) => r.id === id)!.labels.filter((l) => !['self-hosted', 'Windows', 'X64'].includes(l));
  return Object.assign(w, { boot, custom });
}

test('switched on, the old runners keep only the park label and their labels are written down; switched off, they get them back and the trial ends', async () => {
  const w = world();
  const park = w.boot();
  await park.tick();
  assert.deepEqual(w.puts, [], 'nothing is parked without a move');
  park.begin(w.p.id);
  assert.equal(park.trial(w.p.id), true);
  assert.deepEqual([...park.parked(w.p.id)], [], 'nothing counts as parked before GitHub has it');
  await park.tick();
  assert.deepEqual(w.custom(1), [PARK_LABEL]);
  assert.deepEqual(w.custom(2), [PARK_LABEL], 'an offline runner is parked too');
  assert.deepEqual(w.custom(3), ['peek-auras-ci'], "the pool's own one-job runner is left alone");
  assert.deepEqual([...park.parked(w.p.id)].sort(), ['DESK', 'DESK-heavy']);
  const puts = w.puts.length;
  await park.tick();
  assert.equal(w.puts.length, puts, 'a parked runner is not asked again');
  // The one-click undo.
  w.pooled = false;
  await park.tick();
  assert.deepEqual(w.custom(1), ['peek-auras-ci']);
  assert.deepEqual(w.custom(2), ['peek-auras-heavy', 'extra']);
  assert.equal(w.store.getSetting(parkKey(w.p.id)), null);
  assert.equal(park.holds(w.p.id), false);
});

test('a restart mid-trial picks up what was written down, and GitHub refusing leaves the runner unparked and the error shown until a pass goes through', async () => {
  const w = world();
  const first = w.boot();
  first.begin(w.p.id);
  w.down = true;
  await first.tick();
  assert.deepEqual([...first.parked(w.p.id)], [], 'a refused park does not count');
  assert.match(first.state(w.p.id)!.error!, /GitHub is down/);
  assert.deepEqual(
    first.state(w.p.id)!.runners.map((r) => [r.name, r.labels, r.done]),
    [
      ['DESK', ['peek-auras-ci'], false],
      ['DESK-heavy', ['peek-auras-heavy', 'extra'], false],
    ],
    'written down before GitHub was asked',
  );
  w.down = false;
  const again = w.boot();
  await again.tick();
  assert.equal(again.state(w.p.id)!.error, null);
  assert.deepEqual([...again.parked(w.p.id)].sort(), ['DESK', 'DESK-heavy']);
  w.pooled = false;
  await w.boot().tick();
  assert.deepEqual(w.custom(1), ['peek-auras-ci']);
  assert.deepEqual(w.custom(2), ['peek-auras-heavy', 'extra']);
});

test('a label something else puts back on a parked runner is taken off again and comes back with the rest on undo', async () => {
  const w = world();
  const park = w.boot();
  park.begin(w.p.id);
  await park.tick();
  w.runners[0].labels.push('peek-auras-ci-side');
  await park.tick();
  assert.deepEqual(w.custom(1), [PARK_LABEL]);
  assert.deepEqual(park.state(w.p.id)!.runners.find((r) => r.id === 1)!.labels, ['peek-auras-ci', 'peek-auras-ci-side']);
  w.pooled = false;
  await park.tick();
  assert.deepEqual(w.custom(1), ['peek-auras-ci', 'peek-auras-ci-side']);
});

test('kept, the trial ends but the runners stay parked until GitHub lists none of them, then nothing is held', async () => {
  const w = world();
  const park = w.boot();
  assert.equal(park.keep(w.p.id), false, 'nothing to keep without a move');
  park.begin(w.p.id);
  await park.tick();
  assert.equal(park.keep(w.p.id), true);
  assert.equal(park.trial(w.p.id), false, 'remove() may take them off now');
  assert.equal(park.holds(w.p.id), true);
  // remove() took DESK off; DESK-heavy's PC is offline, so it is still listed and stays parked.
  w.runners.splice(0, 1);
  await park.tick();
  assert.deepEqual(
    park.state(w.p.id)!.runners.map((r) => r.name),
    ['DESK-heavy'],
  );
  assert.deepEqual([...park.parked(w.p.id)], ['DESK-heavy']);
  w.runners.splice(0, 1);
  await park.tick();
  assert.equal(park.holds(w.p.id), false);
});
