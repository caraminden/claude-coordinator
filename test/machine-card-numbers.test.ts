import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lentRows, withMeter } from '../src/routes/machines.ts';

// The Machines page's card numbers: the meter on every row the server sends, and the lent line a member sees.

test('withMeter gives every row its meter, null when the PC has none: GET /api/machines and the stream send the same rows', () => {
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
