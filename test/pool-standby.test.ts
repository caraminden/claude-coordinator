// Standby runners while GitHub's run lists look wrong (#2639, src/pool-standby.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsOf, place } from '../src/pool-place.ts';
import { giveWay, STANDBY, standbyId, standbyJob, standbySets, standbyTag } from '../src/pool-standby.ts';
import type { GateAsk } from '../src/sched-gate.ts';
import { idleOf, SLOT_IDLE_MS } from '../public/runner-agent.mjs';
import { POOL_NAME } from '../src/runner-slots.ts';
import { job, MIN, NOW, PEEK, pc, poolWorld, TOC } from './pool-fixtures.ts';
import { until } from './wait.ts';

const HOUR = 60 * MIN;
const kind = (repo: string, name: string, labels: string[], last = NOW, scheme = PEEK) => ({ repo, name, scheme, labels, last });

test('the active sets: shared labels that ran a job in the last day, one per label set, newest first, at most 8', () => {
  const sets = standbySets(
    [
      kind('o/peek', 'build', ['self-hosted', 'peek-auras-ci']),
      kind('o/peek', 'test', ['self-hosted', 'peek-auras-ci'], NOW - HOUR),
      kind('o/peek', 'lint', ['self-hosted', 'peek-auras-ci', 'job-99-lint']),
      kind('o/peek', 'proof', ['self-hosted', 'proof-pc-3']),
      kind('o/peek', 'old', ['self-hosted', 'peek-auras-ci-linux'], NOW - 25 * HOUR),
      kind('o/toc', 'suite', ['self-hosted', 'theory-of-crafting-ci-linux'], NOW - 2 * HOUR, TOC),
    ],
    NOW,
  );
  assert.deepEqual(
    sets.map((s) => [s.repo, s.labels, s.names, s.scheme]),
    [
      ['o/peek', ['self-hosted', 'peek-auras-ci'], ['build', 'test'], PEEK],
      ['o/toc', ['self-hosted', 'theory-of-crafting-ci-linux'], ['suite'], TOC],
    ],
  );
  const many = standbySets(
    Array.from({ length: 12 }, (_, i) => kind('o/peek', `j${i}`, ['self-hosted', `set-${i}`], NOW - i * MIN)),
    NOW,
  );
  assert.equal(many.length, STANDBY.most);
  assert.deepEqual(
    many.map((s) => s.names[0]),
    ['j0', 'j1', 'j2', 'j3', 'j4', 'j5', 'j6', 'j7'],
  );
  assert.ok(standbyId(sets[0].key) < 0 && standbyId(sets[0].key) === standbyId(sets[0].key));
  assert.match(`pool-m12-w3-${standbyTag(NOW)}`, POOL_NAME);
});

test('a standby goes last in line, sized as its set, only where room is free, and is never held for', () => {
  const [set] = standbySets([kind('o/peek', 'build', ['self-hosted', 'peek-auras-ci'])], NOW);
  const needs = { ...needsOf(set.labels, 'Peek Auras'), size: 6 };
  const spare = standbyJob(set, needs, NOW);
  const real = (id: number) => job({ scheme: PEEK, id, repo: 'o/peek', since: NOW - 30 * MIN, needs: { os: 'windows', session: false, size: 4 } });
  const desk = pc({ id: 1, os: ['windows'], schemes: [PEEK], limit: 16, free: 8 });
  // Listed first, placed last: the real jobs take the room, so the standby waits, holding nothing.
  let out = place({ jobs: [spare, real(1), real(2)], machines: [desk], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    out.map((p) => [p.job.id, p.machine]),
    [
      [1, 1],
      [2, 1],
      [spare.id, null],
    ],
  );
  assert.match(out[2].why!, /needs 6 threads, 0 free$/);
  // Room for the real jobs and the standby's whole size: it starts.
  out = place({ jobs: [spare, real(1)], machines: [{ ...desk, free: 10 }], now: NOW, lastStart: new Map(), warm: new Map() });
  assert.deepEqual(
    out.map((p) => [p.job.id, p.machine, p.size]),
    [
      [1, 1, 4],
      [spare.id, 1, 6],
    ],
  );
  // Short of its size: it waits, and a real job behind it in time still fits what is left.
  out = place({ jobs: [spare, real(1)], machines: [{ ...desk, free: 9 }], now: NOW + 10 * MIN, lastStart: new Map(), warm: new Map() });
  assert.equal(out.find((p) => p.job.standby)!.machine, null);
  assert.doesNotMatch(out.find((p) => p.job.standby)!.why!, /nothing smaller starts/);
});

test("give way: a job that starts only in idle standbys' room stops them, biggest first, as many as it needs", () => {
  const real = job({ scheme: PEEK, id: 7, needs: { os: 'windows', session: false, size: 6 } });
  const other = job({ scheme: PEEK, id: 8, needs: { os: 'windows', session: false, size: 2 } });
  const waits = [
    { job: real, place: 1, step: 2, machine: null, why: 'room' },
    { job: other, place: 2, step: 2, machine: 1, why: null },
  ];
  const freed = [
    { job: real, place: 1, step: 2, machine: 1, why: null, size: 6 },
    { job: other, place: 2, step: 2, machine: 1, why: null },
  ];
  const idle = [
    { name: 'a', machine: 1, size: 2 },
    { name: 'b', machine: 1, size: 4 },
    { name: 'c', machine: 1, size: 1 },
    { name: 'd', machine: 2, size: 8 },
  ];
  assert.deepEqual(giveWay(waits, freed, idle), ['b', 'a']);
  assert.deepEqual(giveWay(freed, freed, idle), [], 'nothing waits: nothing gives way');
});

function world() {
  let on = false;
  const idles: string[] = [];
  const asks: string[] = [];
  const freed: string[] = [];
  const moved: [string, string][] = [];
  const held: string[] = [];
  const gate = {
    on: () => true,
    ask: (a: readonly GateAsk[]) => {
      asks.push(...a.map((x) => x.key));
      return new Map(a.map((x) => [x.key, null]));
    },
    release: (_k: string, key: string) => void freed.push(key),
    moved: (_k: string, from: string, to: string) => void moved.push([from, to]),
    held: (_k: string, key: string) => void held.push(key),
    screensHeld: () => new Set<number>(),
  };
  const backup = { idle: (repo: string) => void idles.push(repo), took: () => {}, mayStart: () => null, started: () => {}, listsWrong: () => on };
  const w = poolWorld({ gate, backup });
  return { ...w, idles, asks, freed, moved, held, set: (v: boolean) => (on = v) };
}

const isStandby = (key: string) => Number(key.slice(key.lastIndexOf('#') + 1)) < 0;

test('with GitHub fine, no standby ever exists, starts, is booked or holds room, over many looks', () => {
  const w = world();
  for (let i = 0; i < 60; i++) {
    const jobs = [w.j(w.toc, 1, { status: 'in_progress', runner: 'elsewhere-1' }), w.j(w.peek, 2, { status: 'in_progress', runner: 'elsewhere-2' })];
    // Now and then a real job waits: it starts, as it always did.
    if (i % 10 === 5) jobs.push(w.j(w.peek, 100 + i));
    const v = w.pool.pass(w.sight(jobs));
    assert.ok(v.machines.every((m) => m.running.every((r) => !/-i\d+s/.test(r.runner ?? ''))));
    w.tick(15_000);
  }
  assert.ok(w.starts.length > 0, 'the real jobs started');
  assert.deepEqual(w.sweeps, [], 'nothing asks GitHub for old standbys');
  assert.ok(w.starts.every((s) => s.standby === undefined && s.job > 0));
  assert.ok(!w.asks.some(isStandby), 'nothing booked for a standby');
  assert.deepEqual(w.stops, []);
  assert.ok(!w.logs.some((l) => /standby/.test(l)));
});

test('backup on: a standby per active set, booked through the gate; it gives way to a seen job, is booked to the job it takes, is placed again, and all go the look the backup is off', () => {
  const w = world();
  // The sets ran jobs today (on runners not the pool's).
  w.pool.pass(w.sight([w.j(w.toc, 1, { status: 'in_progress', runner: 'elsewhere-1' }), w.j(w.peek, 2, { status: 'in_progress', runner: 'elsewhere-2' })]));
  w.tick(15_000);
  w.set(true);
  // The lists now show nothing: one standby per set, each 4 threads, filling the desk's 8.
  w.pool.pass(w.sight([]));
  assert.deepEqual(
    w.starts.map((s) => [s.repo, s.os, s.labels]),
    [
      [w.peek, 'windows', ['self-hosted', 'peek-auras-ci']],
      [w.toc, 'linux', ['self-hosted', 'theory-of-crafting-ci-linux']],
    ],
  );
  assert.deepEqual(
    w.starts.map((s) => s.standby),
    [standbyTag(w.now()), standbyTag(w.now() + 1)],
    'each name its own time',
  );
  assert.equal(w.asks.filter(isStandby).length, 2, 'booked through the gate');
  assert.deepEqual(w.sweeps.sort(), [w.peek, w.toc].sort(), "a restart's standbys are swept once per repo, the first look the backup is on");
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  const [peekStandby, tocStandby] = w.names;
  // The same look again: they stand, nothing new starts.
  w.tick(15_000);
  w.pool.pass(w.sight([]));
  assert.equal(w.starts.length, 2);
  // A waiting job of the toc set goes to its standby: no second runner.
  w.tick(15_000);
  w.pool.pass(w.sight([w.j(w.toc, 3)]));
  assert.equal(w.starts.length, 2);
  assert.deepEqual(w.stops, []);
  // A seen job of another set needs a standby's room: one standby stops and comes off GitHub, its booking freed.
  w.tick(15_000);
  const big = w.j(w.toc, 4, { labels: ['self-hosted', 'theory-of-crafting-ci-linux', 'gpu'] });
  w.pool.pass(w.sight([big]));
  assert.deepEqual(w.stops, [peekStandby]);
  assert.ok(w.freed.some(isStandby));
  assert.ok(w.logs.some((l) => l.includes(`stopping standby ${peekStandby}`) && l.includes('needs its room')));
  // Next look: the seen job starts in that room; the peek set's new standby, last in line, finds none.
  w.tick(15_000);
  w.pool.pass(w.sight([big]));
  assert.deepEqual(
    w.starts.slice(2).map((s) => [s.job, s.standby]),
    [[4, undefined]],
  );
  const bigRunner = w.names[2];
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  // The toc standby takes a job no list showed: booked to that job, as a swap is.
  w.tick(15_000);
  w.pool.onSlot({ runner: tocStandby, event: 'took' });
  w.pool.pass(w.sight([w.j(w.toc, 4, { ...big, status: 'in_progress', runner: bigRunner }), w.j(w.toc, 5, { status: 'in_progress', runner: tocStandby })]));
  assert.deepEqual(w.moved.at(-1), [`${w.toc}#${standbyId(`${w.toc}|self-hosted,theory-of-crafting-ci-linux`)}`, `${w.toc}#5`]);
  assert.equal(w.starts.length, 3, 'no room for a new standby yet');
  // Job 4 ends: a new standby starts in its room while the backup is on.
  w.tick(15_000);
  w.pool.pass(w.sight([w.j(w.toc, 5, { status: 'in_progress', runner: tocStandby })]));
  assert.equal(w.starts.length, 4);
  assert.equal(w.starts[3].repo, w.toc, 'the set that ran a job most recently first');
  assert.ok(w.starts[3].standby);
  const fresh = w.names[3];
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  // An older agent reaps it at 2 minutes: no "queue down" sign, and the pool places another.
  w.tick(2 * MIN);
  w.pool.onSlot({ runner: fresh, event: 'stopped' });
  assert.deepEqual(w.idles, []);
  w.tick(15_000);
  w.pool.pass(w.sight([w.j(w.toc, 5, { status: 'in_progress', runner: tocStandby })]));
  assert.equal(w.starts.length, 5);
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  // Backup off: every idle standby stops and comes off GitHub within one look, and none starts again.
  w.set(false);
  const stopsBefore = w.stops.length;
  w.tick(15_000);
  w.pool.pass(w.sight([w.j(w.toc, 5, { status: 'in_progress', runner: tocStandby })]));
  assert.deepEqual(w.stops.slice(stopsBefore), [w.names[4]]);
  for (let i = 0; i < 20; i++) {
    w.tick(15_000);
    w.pool.pass(w.sight([]));
  }
  assert.equal(w.starts.length, 5);
  assert.equal(w.stops.length, stopsBefore + 1);
  assert.equal(w.sweeps.length, 2, 'swept once only');
});

test('a standby stopped before its start answered comes off GitHub again once it does; its slot stays busy till its runner stops, and its books row ends', async () => {
  const w = world();
  w.pool.pass(w.sight([w.j(w.toc, 1, { status: 'in_progress', runner: 'elsewhere-1' }), w.j(w.peek, 2, { status: 'in_progress', runner: 'elsewhere-2' })]));
  w.tick(15_000);
  w.set(true);
  w.pool.pass(w.sight([]));
  assert.equal(w.starts.length, 2);
  const first = [...w.names];
  const firstKeys = w.asks.filter(isStandby);
  // The backup goes off before the agent answered either start.
  w.set(false);
  w.tick(15_000);
  w.pool.pass(w.sight([]));
  assert.deepEqual(w.stops, first);
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  await until('both taken off again', () => w.stops.length === 4);
  assert.deepEqual(w.stops, [...first, ...first], 'taken off again once they are on GitHub');
  // Their books rows end with them.
  const ended = w.store.looks.flatMap((l) => l.ended.map((e) => `${e.repo}#${e.job_id}`));
  assert.deepEqual(ended.filter(isStandby).sort(), [...firstKeys].sort());
  // On again: their runners haven't stopped yet, so the new standbys take the next slot, with ids of their own.
  w.set(true);
  w.tick(15_000);
  w.pool.pass(w.sight([]));
  assert.equal(w.starts.length, 4);
  assert.deepEqual(
    w.starts.slice(2).map((s) => s.slot),
    [2, 2],
  );
  const secondKeys = w.asks.filter(isStandby).slice(2);
  assert.equal(secondKeys.length, 2);
  assert.ok(
    secondKeys.every((k) => !firstKeys.includes(k)),
    'a new standby is booked under its own key',
  );
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  // The old runners stop: their slots are free again (shown by a third round after these two are taken off).
  for (const n of first) w.pool.onSlot({ runner: n, event: 'stopped' });
  w.set(false);
  w.tick(15_000);
  w.pool.pass(w.sight([]));
  for (const n of w.names.slice(2)) w.pool.onSlot({ runner: n, event: 'stopped' });
  w.set(true);
  w.tick(15_000);
  w.pool.pass(w.sight([]));
  assert.deepEqual(
    w.starts.slice(4).map((s) => s.slot),
    [1, 1],
  );
});

test(`only the ${STANDBY.most} most recently active sets keep a standby: one whose set falls out stops`, () => {
  const most = STANDBY.most;
  STANDBY.most = 1;
  try {
    const w = world();
    w.pool.pass(w.sight([w.j(w.toc, 1, { status: 'in_progress', runner: 'elsewhere-1' })]));
    w.tick(15_000);
    w.pool.pass(w.sight([w.j(w.peek, 2, { status: 'in_progress', runner: 'elsewhere-2' })]));
    w.tick(15_000);
    w.set(true);
    w.pool.pass(w.sight([]));
    assert.deepEqual(
      w.starts.map((s) => s.repo),
      [w.peek],
    );
    for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
    // The toc set runs a job: it is the newest now, so the peek standby makes way for its.
    w.tick(15_000);
    w.pool.pass(w.sight([w.j(w.toc, 3, { status: 'in_progress', runner: 'elsewhere-3' })]));
    assert.deepEqual(w.stops, [w.names[0]]);
    assert.ok(w.logs.some((l) => l.includes('no longer among the 1 most recently active')));
    assert.deepEqual(
      w.starts.slice(1).map((s) => s.repo),
      [w.toc],
    );
  } finally {
    STANDBY.most = most;
  }
});

test("a standby starts only where the memory of its set's biggest usual job fits, and is booked at it (#2907)", () => {
  // 90 GB may be planned into and 40 are used. `proof` is its set's smallest by threads and its biggest by memory.
  const look = (proofGb: number, more: string[] = []) => {
    const labels = ['self-hosted', 'peek-auras-ci', ...more];
    let on = false;
    const gb: Record<string, number> = { half: 8, proof: proofGb, lint: 10, bench: 45 };
    const model = () => ({ profile: (_repo: string, name: string) => (name in gb ? { runs: [Array(20).fill(name === 'half' ? 5 : 4)], steady: name === 'half' ? 5 : 4, peak: 5, burstSec: 0, burstAt: 0, memGb: gb[name] } : null), kwin: () => 1, risk: () => 0.05 });
    const w = poolWorld({ limit: 32, model, backup: { idle: () => {}, took: () => {}, mayStart: () => null, started: () => {}, listsWrong: () => on } });
    Object.assign(w.desk, { session: false, pc: { threads: 32, used: 0 }, mem: { total: 100 * 1024 ** 3, free: 60 * 1024 ** 3 } });
    w.pool.pass(w.sight([w.j(w.peek, 1, { name: 'half', labels, status: 'in_progress', runner: 'elsewhere-1' }), w.j(w.peek, 2, { name: 'proof', labels, status: 'in_progress', runner: 'elsewhere-2' })]));
    w.tick(15_000);
    on = true;
    w.pool.pass(w.sight([]));
    return w;
  };
  assert.equal(look(55).starts.length, 0, 'GitHub may hand it the proof, whose 55 GB do not fit in 50');
  const w = look(45);
  assert.equal(w.starts.length, 1);
  // 5 GB are left beside it: a job of 10 with a label of its own finds no room until the standby gives way to it.
  w.tick(15_000);
  const v = w.pool.pass(w.sight([w.j(w.peek, 3, { name: 'lint', labels: ['self-hosted', 'peek-auras-ci', 'job-3-lint'] })]));
  assert.match(v.line.find((x) => x.id === 3)!.why!, /no memory for this lint/);
  assert.equal(w.stops.length, 1, 'the standby gives way');
  // One job of its set listed: GitHub may still hand it the proof the lists don't show, so it stays booked at the proof's 45.
  const one = look(45);
  one.tick(15_000);
  const half = one.j(one.peek, 4, { name: 'half' });
  one.pool.pass(one.sight([half]));
  one.tick(15_000);
  one.pool.pass(one.sight([half, one.j(one.peek, 5, { name: 'lint', labels: ['self-hosted', 'peek-auras-ci', 'job-5-lint'] })]));
  assert.ok(!one.starts.some((s) => s.job === 5), 'no room beside the proof it may take');
  // The one job listed is bigger than any of its set's and asks for fewer labels: its runner covers it all the same.
  const wide = look(8, ['wide']);
  wide.tick(15_000);
  wide.pool.pass(wide.sight([wide.j(wide.peek, 6, { name: 'bench' })]));
  wide.tick(15_000);
  wide.pool.pass(wide.sight([wide.j(wide.peek, 6, { name: 'bench' }), wide.j(wide.toc, 7, { name: 'lint' })]));
  assert.ok(!wide.starts.some((s) => s.job === 7), 'no room beside the bench it may take');
});

test('a standby that takes a job late in its 15 minutes is kept, and no longer counts as covering a waiting job', () => {
  const w = world();
  w.pool.pass(w.sight([w.j(w.toc, 1, { status: 'in_progress', runner: 'elsewhere-1' }), w.j(w.peek, 2, { status: 'in_progress', runner: 'elsewhere-2' })]));
  w.tick(15_000);
  w.set(true);
  w.pool.pass(w.sight([]));
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  const tocStandby = w.names[1];
  // Each look, a booked idle standby's booking is held: it waits longer than a lease lasts.
  w.tick(15_000);
  w.pool.pass(w.sight([]));
  assert.equal(w.held.filter(isStandby).length, 2);
  // It takes a job no list shows 12 minutes in.
  w.tick(12 * MIN);
  w.pool.onSlot({ runner: tocStandby, event: 'took' });
  w.tick(15_000);
  const v = w.pool.pass(w.sight([w.j(w.toc, 7)]));
  assert.equal(v.line.find((j) => j.id === 7)?.starting, false, 'the waiting job is not counted as starting on the busy standby');
  // The busy standby still holds its room (forgotten, job 7 would fit at once): the idle peek standby gives way instead.
  assert.equal(w.starts.length, 2);
  assert.deepEqual(w.stops, [w.names[0]]);
  w.tick(2 * MIN);
  w.pool.pass(w.sight([w.j(w.toc, 7)]));
  assert.deepEqual(
    w.starts.slice(2).map((s) => s.job),
    [7],
  );
  assert.deepEqual(w.stops, [w.names[0]], 'the busy standby is kept');
});

test("two schemes' standbys starting on one machine and OS in one look get names of their own", () => {
  const w = world();
  const win = ['self-hosted', 'theory-of-crafting-ci'];
  w.pool.pass(w.sight([w.j(w.toc, 1, { status: 'in_progress', runner: 'elsewhere-1', labels: win }), w.j(w.peek, 2, { status: 'in_progress', runner: 'elsewhere-2' })]));
  w.tick(15_000);
  w.set(true);
  w.pool.pass(w.sight([]));
  assert.deepEqual(
    w.starts.map((s) => [s.os, s.slot]),
    [
      ['windows', 1],
      ['windows', 1],
    ],
  );
  assert.equal(new Set(w.names).size, 2);
  assert.ok(w.names.every((n) => POOL_NAME.test(n)));
});

test('the runner agent keeps a standby 15 minutes idle; every other runner 2', () => {
  assert.equal(idleOf('pool-m7-w1-j123'), SLOT_IDLE_MS);
  assert.equal(idleOf('pool-m7-w1-3fa9c1'), SLOT_IDLE_MS);
  assert.equal(idleOf(`pool-m7-w1-${standbyTag(NOW)}`), 15 * MIN);
  assert.equal(idleOf('pool-m7-w1-i99s1'), 30 * MIN, 'at most 30');
  assert.equal(idleOf('pool-m7-w1-i0s1'), 2 * MIN, 'at least 2');
  assert.equal(idleOf(undefined), SLOT_IDLE_MS);
});

test('an idle standby on a machine that takes no new job stops at once: it would keep a test box about to shut down up (#3162)', () => {
  const w = world();
  w.pool.pass(w.sight([w.j(w.toc, 1, { status: 'in_progress', runner: 'elsewhere-1' })]));
  w.tick(15_000);
  w.set(true);
  w.pool.pass(w.sight([]));
  for (const a of w.answers.splice(0)) a({ ok: true, output: 'started' });
  assert.ok(w.pool.bookedOn(1, 'linux', []) > 0);
  w.desk.off = 'is paused: Cara is in a game';
  w.tick(15_000);
  w.pool.pass(w.sight([]));
  assert.deepEqual(w.stops, [w.names[0]]);
  assert.equal(w.pool.bookedOn(1, 'linux', []), 0);
  assert.equal(w.starts.length, 1, 'and none starts in its place');
});
