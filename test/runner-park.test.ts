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
  const w = { store, p, runners, pooled: true, down: false, puts: [] as string[], afterPut: () => {}, clock: 0 };
  const boot = () =>
    new RunnerPark({
      store,
      pooled: () => w.pooled,
      log: () => {},
      now: () => w.clock,
      tokens: {
        listed: async () => runners.map((r) => ({ ...r, labels: [...r.labels] })),
        setLabels: async (_p, id, labels) => {
          if (w.down) throw new Error('GitHub is down');
          w.puts.push(`${id}:${labels.join(',')}`);
          const r = runners.find((x) => x.id === id)!;
          r.labels = [...r.labels.filter((l) => ['self-hosted', 'Windows', 'X64'].includes(l)), ...labels];
          w.afterPut();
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
  assert.deepEqual(park.unparked(w.p.id), ['its old runners, being parked'], 'the pool waits for a whole pass, even after a restart with GitHub unread');
  assert.deepEqual(park.waitsOn(w.p.id, ['DESK', 'DESK-heavy']), ['its old runners, being parked', 'DESK on GitHub', 'DESK-heavy on GitHub'], 'the pool holds the jobs while they may still take one');
  await park.tick();
  assert.deepEqual(park.unparked(w.p.id), []);
  assert.deepEqual(park.waitsOn(w.p.id, ['DESK', 'DESK-heavy']), [], 'parked, they count as gone: the pool starts the jobs');
  assert.deepEqual(park.waitsOn(w.p.id, ['DESK', 'NEW-PC']), ['NEW-PC on GitHub'], 'one registered since, and not parked yet, still holds them');
  assert.equal(park.owes(1, 'peek-auras-ci'), true, 'remove-runner may take a parked runner off, though its label is gone');
  assert.equal(park.owes(2, 'peek-auras-heavy'), true);
  assert.equal(park.owes(1, 'peek-auras'), false, "unregister's own rule: the label or its check label, no wider");
  assert.equal(park.owes(1, 'delve-ci'), false);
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
  assert.deepEqual([...park.parked(w.p.id)], [], 'put back, none counts as parked');
  // A park the server before a handover sent lands late: the next pass undoes it, from what was written down.
  w.runners[0].labels = ['self-hosted', 'Windows', 'X64', PARK_LABEL];
  await park.tick();
  assert.deepEqual(w.custom(1), ['peek-auras-ci']);
  assert.equal(park.holds(w.p.id), true, 'kept until a pass finds nothing to put back');
  await park.tick();
  assert.equal(park.holds(w.p.id), true, 'nor straight away: a late park may still land within a poll');
  w.clock += 60_000;
  await park.tick();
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

test('switched on again while its labels go back, the trial stays and the pool waits for the runners to be parked again', async () => {
  const w = world();
  const park = w.boot();
  park.begin(w.p.id);
  await park.tick();
  w.pooled = false;
  // The switch goes back on while GitHub is putting the labels back.
  w.afterPut = () => {
    w.pooled = true;
  };
  await park.tick();
  assert.equal(park.trial(w.p.id), true, 'the trial is not lost, so remove() still leaves the runners installed');
  assert.ok(park.unparked(w.p.id).length > 0, 'the pool waits: a runner may take a job now');
  assert.equal(park.keep(w.p.id), false, "can't be kept before they are parked again");
  w.afterPut = () => {};
  await park.tick();
  assert.deepEqual(w.custom(1), [PARK_LABEL]);
  assert.deepEqual(w.custom(2), [PARK_LABEL]);
  assert.deepEqual(park.unparked(w.p.id), []);
  assert.equal(park.keep(w.p.id), true);
});

test('a runner deleted while it was being parked holds nothing once GitHub no longer lists it', async () => {
  const w = world();
  const park = w.boot();
  park.begin(w.p.id);
  w.down = true;
  await park.tick();
  w.down = false;
  w.runners.splice(0, 1);
  await park.tick();
  assert.deepEqual(park.unparked(w.p.id), []);
  assert.deepEqual(
    park.state(w.p.id)!.runners.map((r) => r.name),
    ['DESK-heavy'],
  );
  assert.equal(park.keep(w.p.id), true);
});

test('a scheme with no standing runners has nothing to undo, so no trial is held', async () => {
  const w = world();
  w.runners.splice(0, 2);
  const park = w.boot();
  park.begin(w.p.id);
  assert.equal(park.keep(w.p.id), false, 'not before a whole pass');
  await park.tick();
  assert.equal(park.holds(w.p.id), false);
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
