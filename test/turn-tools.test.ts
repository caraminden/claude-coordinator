// Which lent machines and server tools a minion's turn gets (#2351, src/turn-tools.ts): only the names on its list.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Machine } from '../src/db.ts';
import type { TurnMachine } from '../src/prompts.ts';
import type { ServerTool } from '../src/server-tools.ts';
import { cleanMachineNames, handedTools, namedTools, notOnLine, offeredMachineNames, unbuiltServers } from '../src/turn-tools.ts';
import { fake } from './typed.ts';

const laptop = fake<TurnMachine>({ id: 1, name: 'laptop', servers: ['mcp', 'ws'], screen: true });
const screenOnly = fake<TurnMachine>({ id: 2, name: 'testvm', servers: [], screen: true });
const gpu = fake<TurnMachine>({ id: 3, name: 'gpu', servers: ['mcp'] });
const godot = fake<ServerTool>({ name: 'perigee-godot', schemes: [1], notes: '' });
const lent = [laptop, screenOnly, gpu];

test('naming nothing hands nothing, and says what is lent but off', () => {
  const got = handedTools([], lent, [godot]);
  assert.deepEqual(got.machines, []);
  assert.deepEqual(got.serverTools, []);
  assert.deepEqual(got.notOn, ['perigee-godot', 'laptop', 'gpu', 'windows']);
});

test('a named machine keeps its servers, and its screen only with windows named; windows keeps the screen machines for the pool alone', () => {
  const one = handedTools(['laptop', 'perigee-godot'], lent, [godot]);
  assert.deepEqual(
    one.machines.map((m) => [m.name, m.servers, !!m.screen]),
    [['laptop', ['mcp', 'ws'], false]],
    'its servers, not its screen: that would start the pooled windows server it did not name',
  );
  assert.deepEqual(
    handedTools(['laptop', 'windows'], lent, []).machines.map((m) => [m.name, !!m.screen]),
    [
      ['laptop', true],
      ['testvm', true],
    ],
  );
  assert.deepEqual(one.serverTools, [godot]);
  assert.deepEqual(one.notOn, ['gpu', 'windows']);
  const pool = handedTools(['windows'], lent, []);
  assert.deepEqual(
    pool.machines.map((m) => [m.name, m.servers, m.screen]),
    [
      ['laptop', [], true],
      ['testvm', [], true],
    ],
  );
});

test("a machine that isn't lent stays off even when named", () => {
  assert.deepEqual(handedTools(['elsewhere'], lent, []).machines, []);
});

test('a saved list reads clean, and a sent one is checked against what the scheme can name', () => {
  assert.deepEqual(namedTools(' laptop\n\nlaptop\ngpu '), ['laptop', 'gpu']);
  assert.equal(cleanMachineNames(['gpu', 'laptop', 'gpu'], ['laptop', 'gpu', 'windows']), 'gpu\nlaptop');
  assert.equal(cleanMachineNames(null, []), '');
  assert.equal(cleanMachineNames([], ['gpu']), '');
  assert.throws(
    () => cleanMachineNames(['nope'], ['gpu', 'windows']),
    (err: Error) => err.message.includes('nope') && err.message.includes('gpu, windows'),
  );
  assert.throws(() => cleanMachineNames('gpu', ['gpu']));
});

test('the Tools menu offers only the machines lent to the scheme, and windows only when one lends it a screen and its tools (#2427)', () => {
  const rows = [fake<Machine>({ id: 1, name: 'laptop' }), fake<Machine>({ id: 2, name: 'elsewhere' }), fake<Machine>({ id: 3, name: 'testvm' })];
  const grants: Record<string, boolean> = { '1:tools': true, '3:screen': true, '3:tools': true };
  const store = fake<Parameters<typeof offeredMachineNames>[0]>({ listMachines: () => rows, roleGrants: (id: number, role: string) => !!grants[`${id}:${role}`] });
  assert.deepEqual(offeredMachineNames(store, 99), ['laptop', 'testvm', 'windows']);
  delete grants['3:tools'];
  assert.deepEqual(offeredMachineNames(store, 99), ['laptop'], 'a screen with no tools lent hands the pool nothing to run');
  grants['3:tools'] = true;
  delete grants['3:screen'];
  assert.deepEqual(offeredMachineNames(store, 99), ['laptop', 'testvm']);
});

test('the prompt names what is off, media too, so the minion can ask', () => {
  assert.deepEqual(notOnLine([]), []);
  const [line, media] = notOnLine(['gpu', 'windows'], true);
  for (const name of ['gpu', 'windows', 'message_coordinator']) assert.ok(line.includes(name), name);
  for (const name of ['generate_image', 'message_coordinator']) assert.ok(media.includes(name), name);
});

test('the guard flags a server the launch did not build, a plugin server aside', () => {
  const started = ['thread', 'laptop', 'laptop-ws', 'gpu', 'windows', 'perigee-godot', 'plugin:devtools:chrome-devtools', 'claude.ai Gmail'];
  assert.deepEqual(unbuiltServers(started, ['thread', 'laptop', 'laptop-ws']), ['gpu', 'windows', 'perigee-godot', 'claude.ai Gmail']);
  assert.deepEqual(unbuiltServers(['thread', 'laptop'], ['thread', 'laptop', 'windows']), [], 'a built server that did not start is the load-error check, not this one');
});
