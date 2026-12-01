// A Windows CI PC's CI tools install (#2529, #2576, src/tool-install.ts): Citadel's own ask for the tools a lent scheme needs and
// the PC lacks, or its owner's click; sent once to its runner agent, the agent's word kept, and an ask or run that went quiet
// reads failed with what to do.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RETRY_MS, ToolInstalls, toInstall } from '../src/tool-install.ts';

const make = () => {
  const sent: string[] = [];
  const agents = new Map([['7:windows', { res: { write: (c: string) => void sent.push(c) } }]]);
  const words = new Map<number, boolean>([[7, false]]);
  let changes = 0;
  const i = new ToolInstalls(agents, words, () => changes++);
  return { i, sent, words, changes: () => changes };
};

test("the owner's click: sent once to the Windows agent, refused where it cannot help, failed once it goes quiet", () => {
  const { i, sent, words, changes } = make();
  assert.deepEqual(i.row(7), { msvc: false, tools_install: null });
  assert.equal(i.ask(8, ['msvc'], 0), 'No Windows CI runner agent is connected on that PC');
  assert.deepEqual(i.ask(7, ['msvc'], 1000), { state: 'asked', since: 1000, tools: ['msvc'] });
  assert.deepEqual(sent, ['data: {"tools_install":["msvc"]}\n\n']);
  assert.deepEqual(i.ask(7, ['msvc'], 2000), { state: 'asked', since: 1000, tools: ['msvc'] }, 'a second click is the same ask');
  assert.equal(sent.length, 1);
  // Never taken (an agent from before this, or mid-update): failed after 2 minutes, and the button is back.
  assert.equal(i.view(7, 1000 + 2 * 60_000 + 1)?.state, 'failed');

  assert.equal(i.note(7, { state: 'running' }), false, 'a word with no time is refused');
  assert.equal(i.note(7, { state: 'rebooting', since: 1 }), false);
  assert.equal(i.note(7, { state: 'running', since: 1500, tools: ['msvc', 'rm -rf'] }, 10_000), true);
  assert.deepEqual(i.view(7, 10_000 + 4 * 60_000), { state: 'running', since: 1500, tools: ['msvc'] }, 'only catalog ids are kept');
  assert.match(i.view(7, 10_000 + 5 * 60_000 + 1)?.why ?? '', /stopped telling Citadel how it goes/);

  // Done: the MSVC word changes at once, so the pool sends Rust builds without waiting for the next probe.
  assert.equal(i.note(7, { state: 'done', since: 1500, at: 900_000, tools: ['msvc'], found: { msvc: true, 'dotnet-8': false }, why: 'x'.repeat(400) }, 900_000), true);
  assert.equal(words.get(7), true);
  assert.equal(i.row(7).tools_install?.why?.length, 300);
  assert.equal(i.ask(7, ['msvc'], 1e6), 'That PC already has the C++ Build Tools');
  assert.equal(changes(), 3, 'the ask and each word the agent sent');
});

test('what Citadel asks for by itself: a lent scheme’s picks the PC said it lacks, MSVC for a Rust scheme, never a GPU or an unsaid tool', () => {
  const delve = { rust: false, tools: ['dotnet-8', 'godot-4.7.2-mono', 'gpu'] as const };
  const peek = { rust: true, tools: [] as const };
  assert.deepEqual(toInstall({ 'dotnet-8': false, 'godot-4.7.2-mono': false, gpu: false, msvc: false }, [delve]), ['dotnet-8', 'godot-4.7.2-mono']);
  assert.deepEqual(toInstall({ 'dotnet-8': true, 'godot-4.7.2-mono': false, msvc: false }, [delve, peek]), ['msvc', 'godot-4.7.2-mono']);
  assert.deepEqual(toInstall({ 'godot-4.7.2-mono': false }, [delve]), ['godot-4.7.2-mono'], ".NET not said either way: an agent from before the look isn't asked");
  assert.deepEqual(toInstall(null, [delve, peek]), []);
  assert.deepEqual(toInstall({ msvc: false, 'dotnet-8': false }, [{ rust: false, tools: [] }]), [], 'a scheme that picked nothing asks nothing');
});

test("Citadel's own ask: once while one runs, not again soon after a failure the agent told, again later", () => {
  const { i, sent } = make();
  const t0 = 1_000_000;
  assert.equal(i.auto(7, [], t0), null, 'nothing missing');
  assert.equal(i.auto(8, ['dotnet-8'], t0), null, 'no Windows agent there');
  assert.deepEqual(i.auto(7, ['dotnet-8', 'godot-4.7.2-mono'], t0), { state: 'asked', since: t0, tools: ['dotnet-8', 'godot-4.7.2-mono'] });
  assert.equal(i.auto(7, ['dotnet-8'], t0 + 1000), null, 'asked already');
  i.note(7, { state: 'failed', since: t0, at: t0 + 60_000, tools: ['dotnet-8', 'godot-4.7.2-mono'], why: 'no network' }, t0 + 60_000);
  assert.equal(i.auto(7, ['godot-4.7.2-mono'], t0 + 2 * 3_600_000), null, 'the same tools failed lately: a person reads why first');
  assert.equal(i.auto(7, ['godot-4.7.2-mono'], t0 + 60_000 + RETRY_MS + 1)?.state, 'asked', 'and asked again later');
  // A new tool picked meanwhile is asked for at once.
  i.note(7, { state: 'failed', since: t0, at: t0, tools: ['godot-4.7.2-mono'], why: 'x' }, t0 + RETRY_MS + 120_000);
  assert.deepEqual(i.auto(7, ['msvc', 'godot-4.7.2-mono'], t0 + RETRY_MS + 180_000)?.tools, ['msvc', 'godot-4.7.2-mono']);
  // Done, but the sample that says so hasn't come yet: not asked again for 10 minutes.
  i.note(7, { state: 'done', since: t0, at: t0 + RETRY_MS + 200_000, tools: ['msvc', 'godot-4.7.2-mono'] }, t0 + RETRY_MS + 200_000);
  assert.equal(i.auto(7, ['godot-4.7.2-mono'], t0 + RETRY_MS + 230_000), null);
  assert.equal(sent.length, 3);
});
