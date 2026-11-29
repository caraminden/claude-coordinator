// Which lent machines and server tools a minion's turn gets (#2351, src/turn-tools.ts): only the names on its list.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TurnMachine } from '../src/prompts.ts';
import type { ServerTool } from '../src/server-tools.ts';
import { cleanMachineNames, handedTools, namedTools, notOnLine, unnamedServers } from '../src/turn-tools.ts';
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

test('a named machine keeps everything it lends; windows keeps the screen machines for the pool alone', () => {
  const one = handedTools(['laptop', 'perigee-godot'], lent, [godot]);
  assert.deepEqual(one.machines, [laptop], 'its servers and its screen');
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
  assert.throws(() => cleanMachineNames(['nope'], ['gpu', 'windows']), /No machine or server tool named nope here\. It can name: gpu, windows/);
  assert.throws(() => cleanMachineNames('gpu', ['gpu']), /a list of names/);
});

test('the prompt names what is off, media too, so the minion can ask', () => {
  assert.deepEqual(notOnLine([]), []);
  const [line, media] = notOnLine(['gpu', 'windows'], true);
  assert.match(line, /not on this minion: gpu, windows \(the pooled Windows test machines\)\. If your work needs one, ask the Taskmaster/);
  assert.match(media, /Media tools \(generate_image, edit_image, generate_audio, generate_speech\) are off/);
});

test('the guard flags a machine, its -ws server, a server tool or the pool the minion did not name, and nothing else', () => {
  const started = ['thread', 'laptop', 'laptop-ws', 'gpu', 'windows', 'perigee-godot', 'plugin:devtools:chrome-devtools', 'claude.ai Gmail'];
  assert.deepEqual(unnamedServers(started, ['laptop'], ['laptop', 'gpu']), ['gpu', 'windows', 'perigee-godot']);
  assert.deepEqual(unnamedServers(started, ['laptop', 'gpu', 'windows', 'perigee-godot'], ['laptop', 'gpu']), []);
});
