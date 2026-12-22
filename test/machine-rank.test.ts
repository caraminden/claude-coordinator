// Which machine a job goes to first (src/machine-rank.ts), and who sets the order.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/db.ts';
import { rank } from '../src/machine-rank.ts';
import { patchMachine } from '../src/routes/machines.ts';

// Josh, 2026-11-25: "users with multiple machines should be able to prio them, like say put work on machine 1 before using
// machine 2". Taskmaster's pick, the same day: the owner's order beats the warm cache.
test('machine 1 is filled to its budget before machine 2', () => {
  const one = { id: 1, priority: 1, free: 2 };
  const two = { id: 2, priority: 2, free: 5 };
  assert.deepEqual(
    rank([two, one]).map((m) => m.id),
    [1, 2],
    'order beats more room',
  );
  assert.deepEqual(
    rank([two, one], { warm: 2 }).map((m) => m.id),
    [1, 2],
    'order beats the warm cache',
  );
  assert.deepEqual(
    rank([two, { ...one, free: 0 }]).map((m) => m.id),
    [2],
    'full: the next one',
  );
  assert.deepEqual(
    rank([two, one], { mark: 2 }).map((m) => m.id),
    [2],
    'marked for one: only there',
  );
  assert.deepEqual(
    rank([{ id: 3, priority: null, free: 9 }, two]).map((m) => m.id),
    [2, 3],
    'no order stands after an order',
  );
});

test('equal priority: where it last ran while it has room, else the most free room', () => {
  const a = { id: 1, priority: 1, free: 1 };
  const b = { id: 2, priority: 1, free: 4 };
  assert.deepEqual(
    rank([a, b]).map((m) => m.id),
    [2, 1],
  );
  assert.deepEqual(
    rank([a, b], { warm: 1 }).map((m) => m.id),
    [1, 2],
  );
  assert.deepEqual(
    rank([{ ...a, free: 0 }, b], { warm: 1 }).map((m) => m.id),
    [2],
  );
  assert.deepEqual(
    rank(
      [
        { ...a, priority: null },
        { ...b, priority: null },
      ],
      { warm: 1 },
    ).map((m) => m.id),
    [1, 2],
    'no order at all is today: warm, then room',
  );
});

test("the order is set on the machine's row by its owner alone, 1 to 99 or none", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'machine-order-'));
  const store = new Store(join(dir, 'c.db'));
  try {
    const josh = store.createUser({ name: 'Josh', login: 'josh' });
    const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
    const m = store.createMachine('desk', 'h', 'Josh', josh.id);
    const pumped: number[] = [];
    const app = {
      store,
      runner: { turnLine: { pump: () => void pumped.push(1) } },
      machines: { list: () => [], view: (x: { priority?: number | null }) => ({ priority: x.priority ?? null }) },
      broadcast: () => {},
    } as unknown as Parameters<typeof patchMachine>[0];
    const as = (u: { id: number; admin?: number | boolean }) => ({ uid: u.id, admin: !!u.admin }) as Parameters<typeof patchMachine>[1];
    assert.deepEqual(await patchMachine(app, as(josh), m, { priority: 1 }), { priority: 1 });
    assert.equal(store.getMachine(m.id)!.priority, 1);
    assert.equal(pumped.length, 1, 'the line looks again');
    await assert.rejects(patchMachine(app, as(cara), m, { priority: 2 }), /Only its owner can set its order/);
    for (const bad of [0, 100, 1.5, '1']) await assert.rejects(patchMachine(app, as(josh), m, { priority: bad }), /whole number from 1 to 99/);
    await patchMachine(app, as(josh), m, { priority: null });
    assert.equal(store.getMachine(m.id)!.priority, null, 'back to no order');
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
