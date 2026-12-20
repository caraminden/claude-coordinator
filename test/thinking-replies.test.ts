// A line the model meant for people but wrote into a thinking block reaches the chat as text (#2752, after #2751's app fix).
// With thinking summaries off (TURN_SETTINGS), real thinking comes back empty: a non-empty block is a reply, e.g. #2751's own
// "Codex flagged two real gaps: …", which its chat never showed.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ClaudeEvent, ContentBlock } from '../src/claude-events.ts';
import { Store } from '../src/db.ts';
import { Runner, slimEvent } from '../src/runner.ts';
import { testPins } from './helpers.ts';
testPins();

const root = mkdtempSync(join(tmpdir(), 'thinking-replies-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const store = new Store(join(root, 'test.db'));
const project = store.createProject('Test', null);
const runner = new Runner(
  store,
  () => {},
  () => ({}),
  '/bin/false',
);

const LINE = 'Codex flagged two real gaps: thinking blocks in a final-only event are still lost.';
const assistant = (...content: ContentBlock[]): ClaudeEvent => ({ type: 'assistant', message: { role: 'assistant', content } });
const thinking = (text: string): ContentBlock => ({ type: 'thinking', thinking: text });
const tool: ContentBlock = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } };

test('a non-empty thinking block is stored as reply text; empty and redacted thinking stay dropped', () => {
  assert.deepEqual(slimEvent(assistant(thinking(LINE), tool))?.message?.content, [{ type: 'text', text: LINE }, tool]);
  assert.equal(slimEvent(assistant(thinking(''))), null);
  assert.equal(slimEvent(assistant({ type: 'redacted_thinking' })), null);
  assert.deepEqual(slimEvent(assistant(thinking(''), tool))?.message?.content, [tool]);
});

test("a thinking block's words go through the same token hiding as text", () => {
  const token = `ghp_${'a'.repeat(36)}`;
  const [block] = (slimEvent(assistant(thinking(`pushed with ${token}`)))?.message?.content ?? []) as ContentBlock[];
  assert.equal(block?.type, 'text');
  assert.ok(!String(block?.text).includes(token));
});

test("a minion's line written as thinking shows in its chat after a reload and as its progress line", () => {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  runner['handleLine'](t.id, JSON.stringify(assistant(thinking(LINE), tool)), () => {});
  const stored = store
    .listEvents(t.id)
    .filter((e) => e.kind === 'claude')
    .map((e) => JSON.parse(e.data));
  assert.deepEqual(stored[0]?.message?.content?.[0], { type: 'text', text: LINE });
  // The readout's line reads the stored words too, not the raw event's tool call.
  runner['handleLine'](t.id, JSON.stringify(assistant(thinking(LINE))), () => {});
  assert.equal(store.getTicket(t.id)?.last_activity, LINE);
});

test("a reply written as thinking has its status trailer read and taken off, like a text reply's", () => {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  runner['handleLine'](t.id, JSON.stringify(assistant(thinking('Done.\n<!-- status: {"state":"ready","note":"look"} -->'))), () => {});
  const [ev] = store
    .listEvents(t.id)
    .filter((e) => e.kind === 'claude')
    .map((e) => JSON.parse(e.data));
  assert.deepEqual(ev?.message?.content, [{ type: 'text', text: 'Done.' }]);
  assert.equal(ev?.turn_state, 'ready', 'the state it named is read, as from a text reply');
});

test('every minion, Taskmaster and Overlord turn runs with thinking summaries off, so real thinking stays empty', () => {
  // turn-launch.test.ts holds this snapshot to what each kind of turn is really launched with.
  const launched = Object.entries(JSON.parse(readFileSync(join(import.meta.dirname, 'turn-launch.snapshot.json'), 'utf8')) as Record<string, { settings?: { showThinkingSummaries?: boolean } }>).filter(([, v]) => v.settings);
  assert.ok(launched.length >= 10);
  for (const [kind, v] of launched) assert.equal(v.settings?.showThinkingSummaries, false, kind);
});
