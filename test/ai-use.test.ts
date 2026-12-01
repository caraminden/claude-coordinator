// Each person's AI use settings (#2597): the review box per AI, each person's own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiUse, aiUseKey, reviewOff, setAiUse, turnUse } from '../src/ai-use.ts';

function fakeStore() {
  const rows = new Map<string, unknown>();
  return {
    rows,
    getSetting: <T>(k: string) => (rows.get(k) as T | undefined) ?? null,
    setSetting: (k: string, v: unknown) => void rows.set(k, structuredClone(v)),
    deleteSetting: (k: string) => void rows.delete(k),
  };
}

test('unset is reviews on for every AI; unticking one is that person’s alone', () => {
  const s = fakeStore();
  assert.deepEqual(aiUse(s, 1), {});
  assert.equal(reviewOff(aiUse(s, 1), 'codex'), null);
  setAiUse(s, 1, { ai: 'codex', review: false });
  assert.match(reviewOff(aiUse(s, 1), 'codex')!, /turned off Codex for automatic code reviews/);
  assert.equal(reviewOff(aiUse(s, 1), 'gemini'), null, "Gemini's box is its own");
  assert.equal(reviewOff(aiUse(s, 2), 'codex'), null, "another person's turns keep theirs");
  assert.equal(reviewOff(aiUse(s, null), 'codex'), null, 'no person: nothing to read');
});

test('ticking it again goes back to unset, and the row goes once nothing is set', () => {
  const s = fakeStore();
  setAiUse(s, 1, { ai: 'gemini', review: false });
  setAiUse(s, 1, { ai: 'codex', review: false });
  assert.deepEqual(setAiUse(s, 1, { ai: 'gemini', review: true }), { codex: { review: false } });
  setAiUse(s, 1, { ai: 'codex', review: true });
  assert.equal(s.rows.has(aiUseKey(1)), false);
});

test('a bad body is refused with why, and Claude’s review, the one every ship needs, cannot be turned off', () => {
  const s = fakeStore();
  assert.throws(() => setAiUse(s, 1, { ai: 'gpt', review: false }), /ai must be one of claude, codex, gemini/);
  assert.throws(() => setAiUse(s, 1, { ai: 'codex', review: 'no' }), /review must be true or false/);
  assert.throws(() => setAiUse(s, 1, { ai: 'claude', review: false }), /every ship needs/);
  assert.throws(() => setAiUse(s, 1, null), /ai must be/);
  assert.equal(s.rows.size, 0);
});

test("a turn running on Codex or Gemini keeps that AI's review, its only reviewer; the other box still holds", () => {
  const use = { codex: { review: false }, gemini: { review: false } };
  assert.deepEqual(turnUse(use, null), { use });
  assert.deepEqual(turnUse(use, 'codex'), { use: { gemini: { review: false } } });
  assert.deepEqual(turnUse(use, 'gemini'), { use: { codex: { review: false } } });
  assert.deepEqual(turnUse({ codex: { review: false } }, 'codex'), {}, 'nothing left: no use key at all');
  assert.deepEqual(turnUse({}, null), {});
  assert.deepEqual(turnUse(undefined, 'codex'), {});
  assert.deepEqual(use, { codex: { review: false }, gemini: { review: false } }, "the person's own settings aren't changed");
});
