import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SchedJob } from '../src/books.ts';
import { bookedNow } from '../src/booked-now.ts';
import type { WatchPlace } from '../src/sched-watch.ts';

const row = (id: number, over: Partial<SchedJob>) =>
  ({ id, kind: 'ci', key: `k${id}`, project_id: 5, ticket_id: null, person_id: null, asker: null, label: 'release', place: 'machine', machine_id: 7, asked_at: id, started_at: 1, ended_at: null, wait_why: null, over: null, size: 4, cores: null, outcome: null, rank: null, exempt: 0, booked_at: 1, ...over }) as SchedJob;
const pc = (id: number, threads: number | null): WatchPlace => ({ id: `m${id}`, type: 'machine', name: `pc${id}`, threads, measured: 2, takes: {} });

test('a PC says what CI and turns book there, and a waiting turn says why (#2491)', () => {
  const out = bookedNow({
    rows: [
      row(1, { label: 'release' }),
      row(2, { label: 'compliance', size: 5 }),
      row(3, { kind: 'turn', label: null, size: 3, machine_id: 2 }),
      row(4, { kind: 'ci', label: 'queued job', started_at: null, booked_at: 9 }),
      row(5, { kind: 'turn', place: null, machine_id: null, started_at: null, booked_at: null, asker: '#2489', wait_why: 'room on pc2: needs 3 threads, 0 free' }),
      row(7, { kind: 'turn', place: 'machine', machine_id: 2, started_at: null, booked_at: 5, asker: '#2490', wait_why: 'room on pc2: needs 3 threads, 0 free' }),
      row(6, { project_id: 6, label: 'secret job', machine_id: 2 }),
    ],
    leased: new Set(['ci\0k4']),
    places: [pc(7, 16), pc(2, 8), { ...pc(0, 4), id: 'perigee' }],
    scheme: (id) => (id === 5 ? 'Peek Auras' : 'Other'),
    canSee: (id) => id === 5,
  });
  const [desk, lap] = out.machines;
  assert.equal(desk?.booked, 13);
  assert.equal(desk?.threads, 16);
  assert.deepEqual(
    desk?.jobs.map((j) => [j.scheme, j.what, j.threads, j.starting]),
    [
      ['Peek Auras', 'release', 4, false],
      ['Peek Auras', 'compliance', 5, false],
      ['Peek Auras', 'queued job', 4, true],
    ],
  );
  assert.equal(lap?.turns, 1);
  assert.deepEqual(
    lap?.jobs.map((j) => [j.scheme, j.what]),
    [['', 'A CI job']],
  );
  assert.deepEqual(
    out.waiting.map((w) => [w.who, w.why]),
    [
      ['#2489', 'room on pc2: needs 3 threads, 0 free'],
      ['#2490', 'room on pc2: needs 3 threads, 0 free'],
    ],
  );
  assert.equal(lap?.booked, 7); // the released, unstarted turn adds nothing
  assert.equal(out.machines.length, 2);
  // a scheme the viewer can't see gives away neither its minion nor its reason
  const hid = bookedNow({ rows: [row(8, { project_id: 6, kind: 'turn', place: null, machine_id: null, started_at: null, booked_at: null, asker: '#9', wait_why: 'room on secret-pc' })], leased: new Set(), places: [], scheme: () => 'X', canSee: () => false });
  assert.deepEqual(
    hid.waiting.map((w) => [w.scheme, w.who, w.why.includes('secret')]),
    [['', 'Another scheme', false]],
  );
});
