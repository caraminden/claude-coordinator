import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import { gruntName as pageGruntName } from '../public/ui/chat.js';
import { tempRoot, testPins } from './helpers.ts';
import { checkProcess, descendants, GRACE_MS, gruntName, lifeOf, longestTool, noteEvent, QUIET_MS, quietAt, replayed, runningGrunts, toolLimit } from '../src/quiet.ts';
import { until } from './wait.ts';

const use = (id: string, name: string, input: object) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

test("quiet 5 min after the last output, or 2 min past an open tool's own timeout when that is later (#906)", () => {
  let a = noteEvent({ at: 0, tools: [] }, { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }, 1000);
  assert.equal(quietAt(a), 1000 + QUIET_MS, 'thinking: 5 min');
  a = noteEvent(a, use('t1', 'Bash', { command: 'npm test', timeout: 600_000 }), 2000);
  assert.equal(quietAt(a), 2000 + 600_000 + GRACE_MS, 'a 10 min test run: quiet at 12 min');
  assert.equal(longestTool(a)?.label, 'Bash: npm test');
  a = noteEvent(a, use('t2', 'Read', { file_path: 'src/db.ts' }), 3000);
  assert.equal(longestTool(a)?.id, 't1', 'the longest-open call is named');
  a = noteEvent(a, result('t1'), 4000);
  a = noteEvent(a, result('t2'), 5000);
  assert.deepEqual(a.tools, []);
  assert.equal(quietAt(a), 5000 + QUIET_MS, 'results close their calls; the clock restarts at the last line');
});

test('a Grunt has the same name in a Plot row as in a chat (#3196)', () => {
  const inputs = [{ description: ' Draw the maps ', subagent_type: 'Explore' }, { description: '  ', subagent_type: 'Explore' }, { subagent_type: ' citadel:scout ' }, { description: 7 }, {}, null, undefined];
  assert.deepEqual(inputs.map(gruntName), ['Draw the maps', 'Explore', 'citadel:scout', 'Grunt', 'Grunt', 'Grunt', 'Grunt']);
  assert.deepEqual(inputs.map(gruntName), inputs.map(pageGruntName));
});

// A Plot's row (#3196). The events' shapes are a real turn's, of 2026-12-30.
const launched = (id: string, agent: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `Async agent launched successfully. (This tool result is internal metadata)\nagentId: ${agent} (internal ID)` }] }] } });
const tasks = (...list: [string, string][]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: list.map(([task_id, description]) => ({ task_id, task_type: 'local_agent', description })) });
const from = <T extends object>(grunt: string, ev: T) => ({ ...ev, parent_tool_use_id: grunt });
type Noted = Parameters<typeof noteEvent>[1];
const run = (...evs: [number, Noted][]) => evs.reduce((a, [at, ev]) => noteEvent(a, ev, at), { at: 0, tools: [] } as Parameters<typeof noteEvent>[0]);

test("a Grunt's calls are its minion's sign of life, named by the Grunt that called last", () => {
  let a = run([1000, use('g1', 'Agent', { description: 'Draw the maps' })], [1100, use('g2', 'Agent', { description: 'Check the text' })]);
  assert.deepEqual(lifeOf(a), { grunt: 'Check the text', more: 1, doing: null, call: 1100, quiet_at: 1100 + QUIET_MS });
  a = noteEvent(a, from('g1', use('b1', 'Bash', { command: 'draw' })), 50_000);
  assert.deepEqual([lifeOf(a).grunt, lifeOf(a).call], ['Draw the maps', 50_000]);
  a = noteEvent(a, result('g1'), 60_000);
  assert.deepEqual([lifeOf(a).grunt, lifeOf(a).more], ['Check the text', 0], 'one that reported is not running');
  a = noteEvent(a, result('g2'), 61_000);
  assert.equal(lifeOf(a).grunt, null);
});

test("a stuck command's heartbeats and thinking don't count as calls: the age keeps growing", () => {
  const a = run([1000, use('b1', 'Bash', { command: 'npm test', timeout: 60_000 })], [31_000, { type: 'tool_progress', parent_tool_use_id: 'b1' }], [900_000, { type: 'tool_progress', parent_tool_use_id: 'b1' }], [900_001, { type: 'system', subtype: 'thinking_tokens' }]);
  assert.equal(a.at, 900_001);
  assert.equal(lifeOf(a).call, 1000);
  assert.equal(lifeOf(a).quiet_at, 1000 + QUIET_MS);
  assert.ok(lifeOf(a).doing);
});

test('a long command is not quiet before its own timeout is past', () => {
  assert.equal(lifeOf(run([1000, use('b1', 'Bash', { command: 'npm test', timeout: 600_000 })])).quiet_at, 1000 + 600_000 + GRACE_MS);
});

test("a background Grunt runs until Claude Code's list drops it, one carried on with a message included", () => {
  let a = run([1000, use('g1', 'Agent', { description: 'Draw the maps', run_in_background: true })], [1001, tasks(['a5f', 'Draw the maps'])], [1002, launched('g1', 'a5f')]);
  assert.deepEqual(runningGrunts(a), ['a5f'], 'what a restart is told');
  assert.deepEqual([lifeOf(a).grunt, lifeOf(a).more], ['Draw the maps', 0], 'listed once');
  a = noteEvent(a, from('g1', use('b1', 'Bash', { command: 'draw' })), 9000);
  assert.equal(lifeOf(a).call, 9000);
  a = noteEvent(a, from('g1', result('b1')), 9500);
  a = noteEvent(a, tasks(), 10_000);
  assert.deepEqual([lifeOf(a).grunt, lifeOf(a).call], [null, 9500]);
  assert.equal(lifeOf(noteEvent(a, tasks(['a5f', 'Draw the maps']), 11_000)).grunt, 'Draw the maps');
});

test('after a restart the last call keeps its time, and only the background Grunts that ran stay', () => {
  const kept = [
    { created_at: 10, data: JSON.stringify(use('old', 'Agent', { description: 'The turn before' })) },
    { created_at: 1000, data: JSON.stringify(use('g1', 'Agent', { description: 'Draw the maps' })) },
    { created_at: 1002, data: JSON.stringify(launched('g1', 'a5f')) },
  ];
  const back = replayed({ at: 900_000, tools: [] }, kept, 500, ['a5f']);
  assert.deepEqual([back.at, lifeOf(back).call, lifeOf(back).grunt, lifeOf(back).more], [900_000, 1002, 'Draw the maps', 0]);
  assert.equal(lifeOf(replayed({ at: 900_000, tools: [] }, kept, 500, [])).grunt, null);
  // Of two, one had finished: the one still running stays, though the other called last.
  const two = [...kept, { created_at: 1003, data: JSON.stringify(use('g2', 'Agent', { description: 'Check the text' })) }, { created_at: 1004, data: JSON.stringify(launched('g2', 'b6e')) }];
  const one = lifeOf(replayed({ at: 900_000, tools: [] }, two, 500, ['a5f']));
  assert.deepEqual([one.grunt, one.more], ['Draw the maps', 0]);
});

test('a turn with no call yet has no age to show', () => {
  assert.deepEqual(lifeOf({ at: 5000, tools: [] }), { grunt: null, more: 0, doing: null, call: null, quiet_at: null });
});

test('tool limits: Bash by its timeout (default 2 min, at most 10), background calls none, MCP 10 min, the rest none', () => {
  assert.equal(toolLimit('Bash', {}), 120_000);
  assert.equal(toolLimit('Bash', { timeout: 9_999_999 }), 600_000);
  assert.equal(toolLimit('Bash', { timeout: 300_000, run_in_background: true }), 0);
  assert.equal(toolLimit('mcp__thread__hand_off_land', {}), 600_000);
  assert.equal(toolLimit('Read', {}), 0);
});

test('descendants walks the process tree from a pid', () => {
  const all = new Map([
    [1, { pid: 1, ppid: 0 }],
    [2, { pid: 2, ppid: 1 }],
    [3, { pid: 3, ppid: 2 }],
    [4, { pid: 4, ppid: 9 }],
  ]);
  assert.deepEqual(descendants(all, 1).sort(), [1, 2, 3]);
  assert.deepEqual(descendants(all, 7), []);
});

test('checkProcess: unknown with no pid, gone for a dead one, busy for a process burning CPU', async () => {
  assert.equal((await checkProcess(null)).verdict, 'unknown');
  assert.equal((await checkProcess(2 ** 22 + 12345)).verdict, 'gone');
  const own = tempRoot('quiet-');
  const busy = own.spawn(process.execPath, ['-e', 'const t = Date.now(); while (Date.now() - t < 3000);'], { stdio: 'ignore' });
  try {
    const c = await checkProcess(busy.pid!, 300);
    assert.equal(c.verdict, 'busy', c.text);
  } finally {
    await own.teardown();
  }
});

// The runner end: a real turn (a stand-in claude that says one line when told, and ends when released).
testPins();
const tmp = tempRoot('quiet-');
const root = tmp.dir;
after(() => tmp.teardown());
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const fake = join(root, 'claude-fake');
writeFileSync(
  fake,
  `#!${process.execPath}
const { existsSync, readFileSync, rmSync } = require('node:fs');
process.stdin.resume();
const tick = setInterval(() => {
  if (existsSync(${JSON.stringify(join(root, 'talk'))})) {
    const say = readFileSync(${JSON.stringify(join(root, 'talk'))}, 'utf8');
    rmSync(${JSON.stringify(join(root, 'talk'))});
    console.log(say || JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'still here' }] } }));
  }
  if (!existsSync(${JSON.stringify(join(root, 'release'))})) return;
  clearInterval(tick);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }));
  process.exit(0);
}, 20);
`,
);
chmodSync(fake, 0o755);

test('the runner saves a turn going quiet, not while it waits on a person, and clears it when the turn talks again (#906)', async () => {
  const store = new Store(join(root, 'test.db'));
  const project = store.createProject('Test', null);
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, root, null);
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  r.pollMs = 10;
  r.send(t.id, 'Cara', 'go');
  await until('!!(r as any).turns.get(t.id)', () => !!(r as any).turns.get(t.id));
  const live = (r as any).turns.get(t.id);
  const saved = () => store.getSetting<{ quiet?: number }>(`turn:${t.id}`)?.quiet ?? null;
  const goQuiet = () => {
    live.activity = { at: Date.now() - QUIET_MS - 60_000, tools: [] };
    (r as any).checkQuiet(t.id, live);
  };

  goQuiet();
  assert.equal(saved(), live.activity.at + QUIET_MS);
  assert.equal(r.activityOf(t.id)!.quiet_since, saved());

  // An approval waiting: the silence is the person's, and the clock restarts.
  const waiting = (r as any).approvals.waiting;
  (r as any).approvals.waiting = (id: number) => id === t.id;
  const restartedAt = 4_000_000_000_000;
  live.activity = { ...live.activity, call: 5, grunts: [{ id: 'g1', task: null, name: 'Draw the maps', call: 5 }] };
  (r as any).checkQuiet(t.id, live, restartedAt);
  assert.deepEqual([r.lifeOf(t.id)!.grunt, r.lifeOf(t.id)!.call], ['Draw the maps', restartedAt], 'the wait keeps its Grunt, and its silence starts once the person answers');
  assert.equal(saved(), null);
  assert.equal(live.activity.at, restartedAt, 'the quiet clock restarted at the time it was given');
  goQuiet();
  assert.equal(saved(), null, 'never quiet while it waits on a person');
  assert.equal(r.lifeOf(t.id)!.waits, true, "its Plot's row says so too (#3196)");
  (r as any).approvals.waiting = waiting;

  goQuiet();
  assert.ok(saved());
  writeFileSync(join(root, 'talk'), '');
  await until('saved() === null', () => saved() === null);
  assert.deepEqual(r.lifeOf(t.id), { grunt: null, more: 0, doing: null, call: null, quiet_at: live.startedAt + QUIET_MS, started: live.startedAt, waits: false }, 'words alone are no call');
  // Renamed into place, so the stand-in never reads it half written.
  writeFileSync(join(root, 'grunt-line'), JSON.stringify({ ...use('b1', 'Bash', { command: 'draw' }), parent_tool_use_id: 'g1' }));
  renameSync(join(root, 'grunt-line'), join(root, 'talk'));
  await until("a Grunt's line from the stream reaches the row", () => (r.lifeOf(t.id)?.call ?? 0) > Date.now() - 60_000);
  assert.equal(r.activityOf(t.id)!.quiet_since, null);
  writeFileSync(join(root, 'grunt-line'), JSON.stringify(tasks(['a5f', 'Draw the maps'])));
  renameSync(join(root, 'grunt-line'), join(root, 'talk'));
  await until("the turn's record keeps which Grunts run, for a restart", () => store.getSetting<{ grunts?: string[] }>(`turn:${t.id}`)?.grunts?.join() === 'a5f');

  writeFileSync(join(root, 'release'), '');
  await until('!r.isRunning(t.id)', () => !r.isRunning(t.id));
  assert.equal(r.lifeOf(t.id), null, 'no turn, no sign of life');
});
