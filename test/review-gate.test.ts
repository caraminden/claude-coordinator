import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CODEX_MODELS } from '../src/codex.ts';
import { Store } from '../src/db.ts';
import { geminiModelFor } from '../src/gemini.ts';
import type { ClaudeEvent } from '../src/claude-events.ts';
import { reviewsSinceShip, reviewRefusal } from '../src/review-gate.ts';
import { slimEvent } from '../src/stream-events.ts';
import { addReview } from './helpers.ts';

const root = mkdtempSync(join(tmpdir(), 'review-gate-'));
const store = new Store(join(root, 'test.db'));
after(() => {
  store.db.close();
  rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
});
const scheme = store.createProject('Elsewhere', null);
const minion = () => store.createTicket({ project_id: scheme.id, title: 'M', permission_mode: 'default', created_by: 'Josh' });
let n = 0;
const call = (ticket: number, name: string, input: object, result: object | null) => {
  const id = `toolu_${++n}`;
  store.addEvent(ticket, 'claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  if (result) store.addEvent(ticket, 'claude', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...result }] } });
};
/** A turn starting, stored as the runner stores it (slimEvent): its model is on this row alone, never on its messages. */
const turn = (ticket: number, model: string) => store.addEvent(ticket, 'claude', slimEvent({ type: 'system', subtype: 'init', session_id: 's', model, cwd: '/w', tools: [] })!);

test('a ship with no reviewer is refused in any scheme, whatever else ran; a review that came back lets it through', () => {
  const t = minion();
  assert.match(reviewRefusal(store, t, []) ?? '', /^Not handed off: no reviewer has read this change/);
  call(t.id, 'Skill', { skill: 'citadel:self-review' }, {});
  call(t.id, 'Agent', { subagent_type: 'Explore', prompt: 'read kit/agents/reviewer.md' }, {});
  call(t.id, 'Agent', { subagent_type: 'citadel:reviewer' }, null);
  call(t.id, 'Agent', { subagent_type: 'citadel:reviewer' }, { is_error: true });
  call(t.id, 'Agent', { subagent_type: 'citadel:reviewer', run_in_background: true }, {});
  assert.match(reviewRefusal(store, t, []) ?? '', /in the foreground.*background or resumed.*only once its report is back.*turn of yours after that disarms it/s, 'it names what counts and the disarm');
  assert.ok(reviewRefusal(store, t, [], true), "a person's go is no review");
  assert.ok(reviewRefusal(store, t, []), 'the skill alone, another Grunt, an unfinished review, a failed one and one only launched are no review');
  assert.ok(reviewRefusal(store, t, ['--into', 'build/2']), "a feeder's merge too");
  assert.ok(reviewRefusal(store, t, ['--build']), "a build's ship too");
  assert.equal(reviewRefusal(store, t, ['--into', 'build/2', '--full']), null, "a build's take-in of main");
  addReview(store, t.id);
  assert.equal(reviewRefusal(store, t, []), null);
  assert.ok(reviewRefusal(store, minion(), []), "another minion's review doesn't count");
});

/** Real rows of a background reviewer (#2705, minion 5480), stored as the runner stores them. Its report is its own message, under its call's id: the chat holds no other word that it ended. */
const row = (ticket: number, ev: ClaudeEvent) => store.addEvent(ticket, 'claude', slimEvent(ev)!);
const launch = (ticket: number, input: object = { run_in_background: true }, type = 'citadel:reviewer') => {
  const id = `toolu_${++n}`;
  const agent = `a${String(n).padStart(16, '0')}`;
  row(ticket, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: type, prompt: 'review', ...input } }] } });
  row(ticket, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `Async agent launched successfully. (This tool result is internal metadata)\nagentId: ${agent} (internal ID - do not mention to user. Use SendMessage with to: '${agent}' to continue this agent.)` }] }] },
  });
  return { id, agent };
};
const says = (ticket: number, id: string, text: string) => row(ticket, { type: 'assistant', parent_tool_use_id: id, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const reads = (ticket: number, id: string, is_error = false) => {
  const use = `toolu_${++n}`;
  row(ticket, { type: 'assistant', parent_tool_use_id: id, message: { role: 'assistant', content: [{ type: 'tool_use', id: use, name: 'Bash', input: { command: 'git diff main...HEAD' } }] } });
  row(ticket, { type: 'user', parent_tool_use_id: id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: use, content: 'diff --git a/x b/x', is_error }] } });
};
const resume = (ticket: number, agent: string) => call(ticket, 'SendMessage', { to: agent, message: 'Re-review' }, { content: JSON.stringify({ success: true, message: `Resuming agent ${agent.slice(0, 7)}`, resumedAgentId: agent }) });
const REPORT = 'Audit: read the diff.\n\n1. Nice to have: x.\n\nRisk: medium: other code\nDoor: two-way · Blast radius: one page';

test('a background reviewer counts once its report is back, whether the call asked for the background or the result says so', () => {
  for (const input of [{ run_in_background: true }, {}]) {
    const t = minion();
    const { id } = launch(t.id, input);
    assert.ok(reviewRefusal(store, t, []), 'only launched');
    reads(t.id, id);
    says(t.id, id, 'Output is truncated; read the file directly.');
    says(t.id, id, 'CLAUDE.md lists this file as high risk: high by file. Now reading the diff itself.');
    assert.ok(reviewRefusal(store, t, []), 'still reading');
    says(t.id, id, REPORT);
    assert.equal(reviewRefusal(store, t, []), null);
  }
});

test('a background reviewer with an empty report, an error or nothing read does not count, nor another Grunt with a Risk line', () => {
  const t = minion();
  const empty = launch(t.id);
  reads(t.id, empty.id);
  says(t.id, empty.id, '');
  const broken = launch(t.id, {});
  reads(t.id, broken.id);
  says(t.id, broken.id, 'API Error: 529 Overloaded');
  says(t.id, launch(t.id).id, REPORT);
  const denied = launch(t.id);
  reads(t.id, denied.id, true);
  says(t.id, denied.id, 'I could not read the diff.\n\nRisk: high: unknown');
  const failed = 'toolu_failed';
  row(t.id, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: failed, name: 'Agent', input: { subagent_type: 'citadel:reviewer' } }] } });
  reads(t.id, failed);
  says(t.id, failed, 'Risk: medium so far, still checking.');
  row(t.id, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: failed, content: 'x', is_error: true }] } });
  const other = launch(t.id, {}, 'Explore');
  reads(t.id, other.id);
  says(t.id, other.id, REPORT);
  assert.ok(reviewRefusal(store, t, []));
});

test('a reviewer resumed with SendMessage counts when its reply is back, even one started before the last ship; without a resume that one does not', () => {
  const t = minion();
  const { id, agent } = launch(t.id);
  reads(t.id, id);
  says(t.id, id, REPORT);
  const late = launch(t.id);
  store.addEvent(t.id, 'note', { text: 'Shipped abc1234: x. Risk low: docs. Live now.' });
  assert.ok(reviewRefusal(store, t, []), 'from before the ship');
  reads(t.id, late.id);
  says(t.id, late.id, REPORT);
  assert.ok(reviewRefusal(store, t, []), 'started before the ship on the old change, back after it');
  const slow = minion();
  row(slow.id, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_slow', name: 'Agent', input: { subagent_type: 'citadel:reviewer' } }] } });
  store.addEvent(slow.id, 'note', { text: 'Shipped abc1234: x. Risk low: docs. Live now.' });
  row(slow.id, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_slow', content: REPORT }] } });
  reads(slow.id, 'toolu_slow');
  says(slow.id, 'toolu_slow', REPORT);
  assert.ok(reviewRefusal(store, slow, []), 'one whose result and report come after the ship it started before');
  resume(t.id, agent);
  assert.ok(reviewRefusal(store, t, []), 'only resumed');
  says(t.id, id, REPORT);
  assert.ok(reviewRefusal(store, t, []), 'answered without reading the new change');
  reads(t.id, id);
  says(t.id, id, REPORT);
  assert.equal(reviewRefusal(store, t, []), null);
});

test('a ship or a merge into a build uses the review up; a failed ship and other notes do not', () => {
  const t = minion();
  addReview(store, t.id);
  store.addEvent(t.id, 'note', { text: 'Your ship failed: main moved. Risk high.' });
  assert.ok(reviewsSinceShip(store, t.id).done);
  for (const text of ['Shipped abc1234: x. Risk low: docs. Live now.', 'Merged into build/2: x. Risk medium: y. ']) {
    store.addEvent(t.id, 'note', { text });
    assert.ok(!reviewsSinceShip(store, t.id).done, text);
    addReview(store, t.id, `toolu_r${++n}`);
    assert.ok(reviewsSinceShip(store, t.id).done);
  }
});

test('on a Codex turn, which has no Grunts, citadel-codex-review is the review, by the model its turn started on; its --check is not, nor a Claude turn running it', () => {
  const t = minion();
  turn(t.id, CODEX_MODELS[0][0]);
  call(t.id, 'Bash', { command: 'citadel-codex-review --check' }, {});
  call(t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, { is_error: true });
  turn(t.id, 'claude-opus-5-5');
  call(t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, {});
  assert.ok(reviewRefusal(store, t, []));
  assert.equal(reviewRefusal(store, t, [], true), null, "its review can't run, so a person's go ships it");
  turn(t.id, CODEX_MODELS[0][0]);
  call(t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, {});
  assert.equal(reviewRefusal(store, t, []), null);
});

test("on a Gemini turn, citadel-gemini-review is the review once agy's output says it exited 0; not its --check, a search naming it, a non-zero exit (side-check.sh's too), nor another turn running it", () => {
  const ran = (code: number, out = '') => ({ is_error: false, content: `Created At: 2026-12-01T21:08:36Z\nCompleted At: 2026-12-01T21:13:36Z\nCommand exited with code ${code}.\n\nCommand output:\n${out}` });
  const t = minion();
  turn(t.id, geminiModelFor('gemini-4-neon', 'high'));
  call(t.id, 'Bash', { command: 'citadel-gemini-review --check' }, ran(0, 'ready'));
  call(t.id, 'Bash', { command: 'citadel-gemini-review --timeout 540 < b.md' }, ran(4, 'skipped to save your Gemini quota'));
  call(t.id, 'Bash', { command: 'citadel-gemini-review --timeout 540 < b.md' }, { is_error: false, content: 'Command is running in the background.' });
  call(t.id, 'Bash', { command: 'rg -n citadel-gemini-review kit && cat kit/skills/self-review/SKILL.md' }, ran(0, 'kit/x.md:1: citadel-gemini-review'));
  call(t.id, 'Bash', { command: '$S gemini citadel-gemini-review --timeout 540 < b.md' }, ran(0, 'side-check gemini: exit 4; output in /tmp/side-checks/gemini.out, .err'));
  turn(t.id, CODEX_MODELS[0][0]);
  call(t.id, 'Bash', { command: 'citadel-gemini-review < b.md' }, {});
  turn(t.id, 'claude-opus-5-5');
  call(t.id, 'Bash', { command: 'citadel-gemini-review < b.md' }, {});
  assert.ok(reviewRefusal(store, t, []));
  assert.equal(reviewRefusal(store, t, [], true), null, "its review can't run, so a person's go ships it");
  turn(t.id, geminiModelFor('gemini-4-carbon', 'low'));
  call(t.id, 'Bash', { command: '"$S" gemini citadel-gemini-review --timeout 540 < "$TMPDIR/review-brief.md"' }, ran(0, 'side-check gemini: exit 0; output in /tmp/side-checks/gemini.out, .err'));
  assert.equal(reviewRefusal(store, t, []), null);
  store.addEvent(t.id, 'note', { text: 'Shipped abc1234: x. Risk low: docs. Live now.' });
  assert.ok(reviewRefusal(store, t, []), 'a ship uses the review up');
  call(t.id, 'Bash', { command: 'citadel-gemini-review < b.md' }, ran(0, 'No findings.'));
  assert.equal(reviewRefusal(store, t, []), null, "a review later in the turn that shipped runs on that turn's model");
});

test("a scheme whose people switched its pre-ship review off is not refused: each ship waits for a person's go there", () => {
  const t = minion();
  store.reviews.ensureBuiltIns(scheme.id);
  store.reviews.save(scheme.id, 'pre-ship-review', { enabled: false }, 'Josh', 'off');
  assert.equal(reviewRefusal(store, t, []), null);
});
