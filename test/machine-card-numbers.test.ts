import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lentRows, withMeter } from '../src/routes/machines.ts';
import { bootServer } from './helpers.ts';

// The Machines page's card numbers: the meter on every row the server sends, and the lent line a member sees.

test('withMeter gives every row its meter, null when the PC has none', () => {
  const rows = withMeter(
    [
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ],
    new Map([[1, { jobs: 3 }]]),
  );
  assert.deepEqual(rows, [
    { id: 1, name: 'a', meter: { jobs: 3 } },
    { id: 2, name: 'b', meter: null },
  ]);
  assert.equal(withMeter([{ id: 5 }], undefined)[0].meter, null);
});

test('GET /api/machines and the live stream both send rows with their meter', { timeout: 60_000 }, async (t) => {
  const srv = await bootServer();
  const ctl = new AbortController();
  try {
    const stream = await fetch(`${srv.base}/api/stream`, { headers: { Cookie: srv.cookie, Accept: 'text/event-stream' }, signal: AbortSignal.any([ctl.signal, t.signal]) });
    const made = await srv.call('/api/machines', { name: 'metered-pc' });
    assert.equal(made.status, 201);
    let got = '';
    let rows: { name: string }[] | undefined;
    for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
      got += chunk;
      const events = got.split('\n\n');
      got = events.pop()!;
      rows = events
        .filter((e) => e.startsWith('data: '))
        .map((e) => JSON.parse(e.slice(6)))
        .find((m) => m.type === 'machines' && m.machines.length)?.machines;
      if (rows) break;
    }
    assert.ok(rows, 'the stream sent the machines list');
    for (const list of [rows, (await srv.call('/api/machines')).data as { name: string }[]]) {
      assert.deepEqual(
        list.map((m) => [m.name, 'meter' in m]),
        [['metered-pc', true]],
      );
    }
  } finally {
    ctl.abort();
    await srv.stop();
  }
});

const role = (name: string, on: boolean, projects: number[]) => ({ name, on, projects });
const rows = [
  { id: 1, name: 'mine', owner_id: 7, roles: [role('CI runners', true, [10])] },
  { id: 2, name: 'pc-of-ann', owner_id: 8, roles: [role('CI runners', true, [10, 11]), role('GPU', false, [10]), role('Builds', true, [12])] },
  { id: 3, name: 'unlent', owner_id: 8, roles: [role('CI runners', false, [10])] },
  { id: 4, name: 'added-by', owner_id: null, created_by: 'Bo', roles: [role('Tools', true, [10])] },
];
const canSee = (id: number) => id !== 12;

test("a member sees others' computers lent to schemes they are in: names, owner and scheme ids, nothing of their own", () => {
  const out = lentRows({ uid: 7, admin: false }, rows, canSee, (id) => ({ 8: 'Ann' })[id]);
  assert.deepEqual(out, [
    { id: 2, name: 'pc-of-ann', owner: 'Ann', roles: [{ name: 'CI runners', projects: [10, 11] }] },
    { id: 4, name: 'added-by', owner: 'Bo', roles: [{ name: 'Tools', projects: [10] }] },
  ]);
});

test('an admin gets the same line for computers that are not theirs', () => {
  assert.deepEqual(
    lentRows({ uid: 7, admin: true }, rows, canSee, () => 'X').map((m) => m.id),
    [2, 4],
  );
});
