// A Windows CI PC's C++ Build Tools install from its CI card (#2529, src/msvc-install.ts): the click goes to its runner
// agent once, the agent's word is kept, and an ask or run that went quiet reads failed with what to do.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MsvcInstalls } from '../src/msvc-install.ts';

test('an install: sent once to the Windows agent, refused where it cannot help, failed once it goes quiet', () => {
  const sent: string[] = [];
  const agents = new Map([['7:windows', { res: { write: (c: string) => void sent.push(c) } }]]);
  const words = new Map<number, boolean>([[7, false]]);
  let changes = 0;
  const i = new MsvcInstalls(agents, words, () => changes++);
  assert.deepEqual(i.row(7), { msvc: false, msvc_install: null });
  assert.equal(i.ask(8, 0), 'No Windows CI runner agent is connected on that PC');
  assert.deepEqual(i.ask(7, 1000), { state: 'asked', since: 1000 });
  assert.deepEqual(sent, ['data: {"msvc_install":true}\n\n']);
  assert.deepEqual(i.ask(7, 2000), { state: 'asked', since: 1000 }, 'a second click is the same ask');
  assert.equal(sent.length, 1);
  // Never taken (an agent from before this, or mid-update): failed after 2 minutes, and the button is back.
  assert.equal(i.view(7, 1000 + 2 * 60_000 + 1)?.state, 'failed');

  assert.equal(i.note(7, { state: 'running' }), false, 'a word with no time is refused');
  assert.equal(i.note(7, { state: 'rebooting', since: 1 }), false);
  assert.equal(i.note(7, { state: 'running', since: 1500 }, 10_000), true);
  assert.deepEqual(i.view(7, 10_000 + 4 * 60_000), { state: 'running', since: 1500 });
  assert.match(i.view(7, 10_000 + 5 * 60_000 + 1)?.why ?? '', /stopped telling Citadel how it goes/);

  // Done: the MSVC word changes at once, so the pool sends Rust builds without waiting for the next probe.
  assert.equal(i.note(7, { state: 'done', since: 1500, at: 900_000, msvc: true, why: 'x'.repeat(400) }, 900_000), true);
  assert.equal(words.get(7), true);
  assert.equal(i.row(7).msvc_install?.why?.length, 300);
  assert.equal(i.ask(7, 1e6), 'That PC already has the C++ Build Tools');
  assert.equal(changes, 3, 'the ask and each word the agent sent');
});
