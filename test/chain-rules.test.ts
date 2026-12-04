import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_DIR } from '../src/skills.ts';

// The chain guard (#2657, from Peek's "Objective arrow" retro): two rules sit at the step a session meets them.
// Each assertion reads one section, so a line moved out of its step, or deleted, goes red.
const skill = (name: string) => readFileSync(join(KIT_DIR, 'skills', name, 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
const between = (text: string, from: string, to: string) => {
  const a = text.indexOf(from);
  assert.ok(a >= 0, `missing section ${from}`);
  const b = text.indexOf(to, a + from.length);
  return text.slice(a, b < 0 ? undefined : b);
};

test('briefing part 4: a piece that parks or reshapes rewrites later handoffs and sends one card', () => {
  const part = between(skill('briefing'), '4. **Already shipped on this**', '5. **Leave alone**');
  assert.match(part, /parks, drops or reshapes/);
  assert.match(part, /edits each open or sealed later handoff's Done when and inputs/);
  assert.match(part, /messages each open later minion/);
  assert.match(part, /one card: build the rest as rewritten, or seal them/);
});

test('briefing part 4: a stacked start says it waits for the base review or re-reads its diff', () => {
  const part = between(skill('briefing'), '4. **Already shipped on this**', '5. **Leave alone**');
  assert.match(part, /unshipped branch/);
  assert.match(part, /waits for #N's review" or "re-reads #N's review diff first/);
});

test("self-review: the Done-when step carries the rewrite rule, step 1 the base's review", () => {
  const sr = skill('self-review');
  assert.match(between(sr, '**Done when, line by line**', '## 5.'), /parks, drops or reshapes its promise.*rewritten each open or sealed later piece's handoff.*messaged each open one.*one card/);
  assert.match(between(sr, '## 1. Size the diff', '## 2.'), /unshipped branch: unless its brief says it waited for that base's review, read what the base gained/);
});

test('cabal: a member started on a sibling branch waits for its review or re-reads its diff', () => {
  assert.match(between(skill('cabal'), '## 2. Starting and running members', '## 3.'), /unshipped branch waits for that base's self-review, or its brief says it re-reads that review's diff/);
});
