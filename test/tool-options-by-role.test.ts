// A tool list offers only what the server takes from that turn (#3039): when_ci_passes by ship path, review_set by role.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

type Tool = { name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[] }> } };

function tools(role: 'thread' | 'coordinator', prShips: boolean): Map<string, Tool> {
  const input = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`;
  const env = { ...process.env, COORDINATOR_ROLE: role, COORDINATOR_PROJECT: '1', COORDINATOR_TICKET: '1', COORDINATOR_APP_INSTRUCTIONS: '', COORDINATOR_PR_SHIPS: prShips ? '1' : '', TMPDIR: '' };
  const r = spawnSync(process.execPath, ['src/mcp.ts'], { input, encoding: 'utf8', env });
  const list = JSON.parse(r.stdout.split('\n')[0]).result.tools as Tool[];
  return new Map(list.map((t) => [t.name, t]));
}

const params = (t: Map<string, Tool>, name: string) => Object.keys(t.get(name)!.inputSchema.properties);

test('when_ci_passes is offered only where the scheme ships by pull request', () => {
  for (const [role, names] of [
    ['thread', ['ask_question', 'message_coordinator']],
    ['coordinator', ['ask_question']],
  ] as const) {
    const pr = tools(role, true);
    const landSh = tools(role, false);
    for (const name of names) {
      assert.ok(params(pr, name).includes('when_ci_passes'), `${role} ${name} on a pr-* ship path`);
      assert.ok(!params(landSh, name).includes('when_ci_passes'), `${role} ${name} on land.sh`);
      assert.doesNotMatch(JSON.stringify(landSh.get(name)), /when_ci_passes/, `${role} ${name} on land.sh names it in its text`);
    }
  }
});

test("a minion's review_set leaves out what only a Taskmaster may pass", () => {
  const taskmasterOnly = ['enabled', 'trial', 'kind', 'name', 'model', 'effort', 'panel', 'on_fail', 'context', 'add', 'extends', 'when'];
  const minion = tools('thread', false);
  const taskmaster = tools('coordinator', false);
  assert.deepEqual(params(minion, 'review_set'), ['slug', 'body', 'version', 'note', 'calibration', 'run', 'refuted']);
  for (const k of taskmasterOnly) assert.ok(params(taskmaster, 'review_set').includes(k), k);
  const said = minion.get('review_set')!.description;
  assert.match(said, /Taskmaster/);
  assert.doesNotMatch(said, /on_fail \(|add: true/);
  assert.match(taskmaster.get('review_set')!.description, /add: true/);
  for (const t of [minion, taskmaster]) assert.deepEqual(t.get('ci_runners')!.inputSchema.properties.op.enum, ['list', 'logs']);
});
