// The Jobs page's read (Plot 13 S2): lanes by place, running jobs in them, Waiting in the order they'd start with reasons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SchedJob } from '../src/books.ts';
import { buildPage } from '../src/routes/sched-jobs.ts';

const NOW = 1_000_000_000;
let n = 0;
const row = (o: Partial<SchedJob>): SchedJob =>
  ({ id: ++n, kind: 'ci', key: `k${n}`, project_id: 1, ticket_id: null, person_id: null, asker: null, label: `job ${n}`, place: null, machine_id: null, asked_at: NOW - 60_000, started_at: null, ended_at: null, wait_why: null, over: null, size: 4, cores: null, outcome: null, rank: null, exempt: 0, ...o }) as SchedJob;
const input = (jobs: SchedJob[], sees = (_p: number | null) => true) => ({
  now: NOW,
  jobs,
  machines: [
    { id: 7, name: 'cara-desktop' },
    { id: 8, name: 'josh-desktop' },
  ],
  rooms: new Map([[7, { limit: 25, used: 10, off: null }]]),
  sees,
  ticket: (id: number) => ({ number: id + 100, project_id: 1 }),
});

test('running jobs sit in their place; waiting ones keep their reason', () => {
  const p = buildPage(input([row({ place: 'machine', machine_id: 7, started_at: NOW - 1000 }), row({ wait_why: 'Room on cara-desktop in about 3 min' })]));
  assert.equal(p.running.length, 1);
  assert.equal(p.running[0]!.place, 'm7');
  assert.equal(p.waiting[0]!.why, 'Room on cara-desktop in about 3 min');
  assert.equal(p.places.find((x) => x.key === 'm7')!.room, '15 of 25 threads free');
});

test('waiting order: ships, then turns by their step, then the rest as asked', () => {
  const p = buildPage(input([row({ label: 'late ci', asked_at: NOW - 10 }), row({ kind: 'turn', label: 'auto turn', rank: 2, ticket_id: 5 }), row({ kind: 'turn', label: 'own words', rank: 0, ticket_id: 6 }), row({ label: 'a ship', asker: 'ship', asked_at: NOW - 5 }), row({ label: 'early ci', asked_at: NOW - 900 })]));
  assert.deepEqual(
    p.waiting.map((j) => j.what),
    ['a ship', 'own words', 'auto turn', 'early ci', 'late ci'],
  );
});

test("another scheme's job shows by kind alone, a turn links to its minion, stale rows and ended ones are left off", () => {
  const p = buildPage(input([row({ project_id: 2, label: 'secret', wait_why: 'x' }), row({ kind: 'turn', ticket_id: 5, wait_why: 'y' }), row({ ended_at: NOW }), row({ asked_at: NOW - 3 * 24 * 3_600_000 })], (id) => id === 1));
  assert.equal(p.waiting.length, 2);
  assert.equal(p.waiting.find((j) => j.what === "another scheme's job")!.href, null);
  assert.equal(p.waiting.find((j) => j.group === 'turn')!.href, '#/p/1/t/105');
});

test('with nothing open every place is still listed, off machines included', () => {
  const p = buildPage({
    ...input([]),
    rooms: new Map([
      [7, { limit: 25, used: 0, off: null }],
      [8, { limit: 8, used: 0, off: 'is offline' }],
    ]),
  });
  assert.equal(p.running.length + p.waiting.length, 0);
  assert.ok(p.places.some((x) => x.key === 'm8' && x.room === 'off: is offline'));
  assert.ok(p.places.some((x) => x.key === 'perigee'));
});

test("a job on a machine the page doesn't list for this person folds into Other machines", () => {
  const p = buildPage(input([row({ place: 'machine', machine_id: 99, started_at: NOW - 1000 })]));
  assert.equal(p.running[0]!.place, 'elsewhere');
  assert.equal(p.places.find((x) => x.key === 'elsewhere')!.room, '1 running');
});
