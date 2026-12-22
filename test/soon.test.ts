// A deploy's reconnecting agents tell the pages once, not once each (#2832, src/soon.ts).
import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { MachineRelay } from '../src/machines.ts';
import { settled } from '../src/settled.ts';
import { soon } from '../src/soon.ts';
import { tempRoot } from './helpers.ts';

const tmp = tempRoot('soon-');
after(() => tmp.teardown());

test('eight PCs connecting at once read each machine’s roles a few times, and the pages hear once', async () => {
  const store = new Store(join(tmp.dir, 'soon.db'));
  const owner = store.createUser({ name: 'Cara', login: 'cara' }).id;
  const pcs = Array.from({ length: 8 }, (_, i) => store.createMachine(`pc${i}`, `hash${i}`, 'Cara', owner));
  const lists: string[][] = [];
  const relay: MachineRelay = new MachineRelay(
    store,
    soon('machines', 20, () => {
      lists.push(relay.list().map((m) => m.name));
    }),
  );
  let reads = 0;
  const read = store.machineRolesRead;
  store.machineRolesRead = function (id) {
    reads++;
    return read.call(this, id);
  };
  const links = pcs.map(() => new ServerResponse(new IncomingMessage(new Socket())));
  pcs.forEach((pc, i) => relay.connectAgent(pc, links[i]!, { host: pc.name, command: '' }));
  assert.equal(lists.length, 0, 'nothing is built while they dial in');
  assert.deepEqual(await settled(5000), []);
  assert.deepEqual(
    lists.map((l) => l.sort()),
    [pcs.map((p) => p.name)],
  );
  assert.ok(reads <= 2 * pcs.length, `${reads} role reads for ${pcs.length} machines`);
  // And they all drop at once, as on the server a deploy replaces.
  for (const link of links) link.emit('close');
  assert.deepEqual(await settled(5000), []);
  assert.equal(lists.length, 2);
  store.db.close();
});

test('a steady stream of changes can’t put the news off, and a change made while telling is told too', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let told = 0;
  const tell = soon('stream', 30, () => {
    if (++told === 1) tell();
  });
  for (let i = 0; i < 6; i++) {
    tell();
    t.mock.timers.tick(5);
  }
  assert.equal(told, 1, '30 ms after the first call, not the last');
  t.mock.timers.tick(30);
  assert.equal(told, 2);
  t.mock.timers.tick(300);
  assert.equal(told, 2);
});
