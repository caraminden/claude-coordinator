import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { namesWarning } from '../src/brief-names.ts';
import { agentToken, bootServer, tempRoot } from './helpers.ts';
import { json } from './typed.ts';

// The names check on new briefs (#2790): a warning, never a refusal, for a repo file, function or tool that isn't there.
const tmp = tempRoot('brief-names-');
const repo = tmp.dir;
after(() => tmp.teardown());
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
mkdirSync(join(repo, 'src'));
mkdirSync(join(repo, 'godot'));
writeFileSync(join(repo, 'godot/a.gd'), '\n');
mkdirSync(join(repo, 'apps/web/src/courier'), { recursive: true });
writeFileSync(join(repo, 'src/a.ts'), 'export function openBox() {}\n');
writeFileSync(join(repo, 'src/b.ts'), 'export function shutBox() {}\n');
writeFileSync(join(repo, 'apps/web/src/courier/routes.ts'), '\n');
git('init', '-qb', 'main');
git('add', '.');
git('commit', '-qm', 'x');
git('checkout', '-qb', 'build/7');
writeFileSync(join(repo, 'src/c.ts'), 'export function fromTheBuild() {}\n');
git('add', '.');
git('commit', '-qm', 'y');
git('checkout', '-q', 'main');

const named = async (text: string) => [...((await namesWarning(text, { repo })) ?? '').split(', which')[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test('a missing file, function or tool is named; real ones are quiet', async () => {
  assert.deepEqual(await named('Fix `src/no-such.ts`. Report with the `message_taskmaster` tool.'), ['src/no-such.ts', 'message_taskmaster']);
  assert.deepEqual(await named('Use `message_taskmaster` when done.'), ['message_taskmaster'], "told to use another role's tool");
  assert.deepEqual(await named('The `deps()` helper in `src/a.ts` is wrong.'), ['deps()']);
  assert.deepEqual(await named('Then call `list_taskmaster` for it.'), ['list_taskmaster'], 'a tool-shaped name no role has');
  assert.equal(await namesWarning('Fix `src/a.ts:1`, `src/` and `src/courier/`: `openBox()` and `shutBox()` in `src/a.ts`. Use `message_minion` and the `mcp__thread__plan` tool.', { repo }), null);
});

test("another scheme's folders, a build branch, and adding to a file that isn't there", async () => {
  assert.deepEqual(await named('Fix `godot/no-such.gd`, not `origin/main`.'), ['godot/no-such.gd']);
  assert.deepEqual(await named('Add a button to `src/no-such.ts`.'), ['src/no-such.ts']);
  assert.equal(await namesWarning('Add a `list_taskmaster` tool. Add a module:\n`src/zz.ts`', { repo }), null);
  assert.equal(await namesWarning('`fromTheBuild()` in `src/a.ts`.', { repo, refs: ['main', 'build/7'] }), null);
  assert.match((await namesWarning('Use the `cabal_start` tool.', { repo }))!, /cabal_start/, "only an Overseer's");
});

test('what the work makes, a code subject and a fenced block are quiet; no repo checks tools only', async () => {
  assert.equal(await namesWarning('Create `src/new.ts`, then wire `src/new.ts` in.', { repo }), null, 'made here');
  assert.equal(await namesWarning('The column is `session_id`; see `docs/x.md` in the Peek Auras repo.\n```\ncat `src/no.ts`\n```', { repo }), null);
  assert.match((await namesWarning('Send a `message_taskmaster` fyi once it is live.', { repo }))!, /message_taskmaster/);
  assert.equal(await namesWarning('Fix `src/no-such.ts`.', { repo: null }), null);
  assert.match((await namesWarning('Use the `message_taskmaster` tool.', { repo: null }))!, /^Names check .*`message_taskmaster`, which isn't there/);
  assert.equal(await namesWarning('Use `message_taskmaster`.', { repo: null, lead: true }), null, 'an Overseer has it');
});

test('create_ticket in any scheme gets the warning in its notes and the minion is still made', async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Another scheme' });
    const tm = (await s.call(`/api/projects/${p.id}`)).data.coordinator;
    const res = await fetch(`${s.base}/api/projects/${p.id}/tickets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken(s.data, tm.id)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', effort: 'medium', properties: { type: 'feature' }, title: 'Retry', message: 'Report with the `message_taskmaster` tool.' }),
    });
    assert.equal(res.status, 201);
    const { notes } = await json<{ notes: string[] }>(res);
    assert.equal(notes.filter((n) => n.startsWith('Names check') && n.includes('message_taskmaster')).length, 1, notes.join('\n'));
  } finally {
    await s.stop();
  }
});
