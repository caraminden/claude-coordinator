// What a turn's stream says when one of Claude's safeguards fires (src/safeguards.ts, #2815), read from what Claude Code 2.1.354
// wrote against a stub API that answered with the documented refusal (test/fixtures/safeguards/, trimmed). No real one was set off.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ClaudeEvent } from '../src/claude-events.ts';
import { categoryName, isSafeguardEcho, safeguardAppLine, safeguardLine, SafeguardReader } from '../src/safeguards.ts';
import { jsonLines } from './helpers.ts';

const recorded = (name: string): ClaudeEvent[] => jsonLines(join(import.meta.dirname, 'fixtures', 'safeguards', `${name}.jsonl`));
/** Each message's hits in turn, as their lines. */
const told = (events: ClaudeEvent[], stays = false) => {
  const reader = new SafeguardReader();
  const turns: string[][] = [[]];
  for (const ev of events) {
    turns.at(-1)!.push(...reader.read(ev).map((h) => safeguardLine(h, stays)));
    if (ev.type === 'result') turns.push([]);
  }
  return turns.slice(0, -1);
};

test('a switch is one line with the safeguard and both models, and the next message in the same process adds none', () => {
  assert.deepEqual(told(recorded('switch')), [["Claude's cybersecurity safeguard flagged this turn on Opus 5.6, so Opus 4.8 took over."], []]);
  assert.match(told(recorded('switch'), true)[0][0], /Opus 4\.8 took over\. This chat stays on Opus 4\.8 until someone picks a model\.$/);
});

test('a stop says so, once a message, after the switch that did not help', () => {
  const stopped = "Claude's cybersecurity safeguard stopped this turn on Opus 4.8, and no other model took over. Citadel won't retry it: reword the ask or pick another model, then send a message.";
  assert.deepEqual(told(recorded('stop')), [["Claude's cybersecurity safeguard flagged this turn on Opus 5.6, so Opus 4.8 took over.", stopped], [stopped]]);
  assert.match(told(recorded('unnamed'))[0].join(), /^Claude's safeguards stopped this turn on Opus 5\.6, and no other/);
});

test('a restart between the stop and the end of the turn does not tell it twice', () => {
  const events = recorded('unnamed');
  const at = events.findIndex((e) => e.subtype === 'model_refusal_no_fallback') + 1;
  const after = (reader: SafeguardReader) => events.slice(at).flatMap((e) => reader.read(e)).length;
  assert.deepEqual([at > 0, after(new SafeguardReader(true)), after(new SafeguardReader())], [true, 0, 1]);
});

test('a reply cut off that the same model carried on from is one line at the end', () => {
  const [lines] = told(recorded('cut'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /cut off a reply on Opus 5\.6\. The same model carried on without it\.$/);
  // A minion's turn doesn't ask for partial messages, the one place a cut names its safeguard.
  assert.deepEqual(told(recorded('cut').filter((e) => e.type !== 'stream_event')), [["Claude's safeguards cut off a reply on Opus 5.6. The same model carried on without it."]]);
});

test("a Grunt's switch and stop say it was a Grunt's", () => {
  assert.deepEqual(told(recorded('grunt-switch')), [["Claude's safeguards flagged a Grunt on Opus 5.6, so Opus 4.8 took over for it."]]);
  assert.deepEqual(told(recorded('grunt-stop')), [["Claude's cybersecurity safeguard stopped a Grunt on Opus 4.8. The turn went on without it."]]);
});

test('a normal turn, and an ordinary error, say nothing', () => {
  const init: ClaudeEvent = { type: 'system', subtype: 'init', model: 'claude-opus-5-6' };
  const reply: ClaudeEvent = { type: 'assistant', message: { model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } };
  assert.deepEqual(told([init, reply, { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'Done.' }]), [[]]);
  assert.deepEqual(told([init, { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500' }]), [[]]);
  assert.equal(isSafeguardEcho(reply), false);
});

test("a server that re-attaches mid-turn doesn't tell again what was told before", () => {
  const after = recorded('switch').slice(recorded('switch').findIndex((e) => e.subtype === 'model_refusal_fallback') + 1);
  assert.deepEqual(told(after), [[], []]);
});

test("only Claude Code's own words about a stop are kept out of the chat", () => {
  const echoes = recorded('stop').filter(isSafeguardEcho);
  assert.deepEqual(
    echoes.map((e) => e.type),
    ['user', 'assistant', 'user', 'assistant'],
  );
  assert.deepEqual(recorded('grunt-stop').filter(isSafeguardEcho), []);
});

test('a category Anthropic adds later reads as its own word, and one that is no word is not named', () => {
  assert.equal(categoryName('new_kind'), 'new kind');
  const [hit] = new SafeguardReader().read({ type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'claude-opus-5-6', api_refusal_category: '<b>x</b>' });
  assert.equal(hit.category, null);
  assert.equal(safeguardAppLine(hit), "Claude's safeguards stopped this reply on Opus 5.6, and no other model took over. Try asking it another way.");
});
