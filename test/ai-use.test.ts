// Each person's AI use settings (#2597): the review box per AI, each person's own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiUse, aiUseKey, claudeCeiling, codexPast, geminiPast, reviewOff, setAiUse, turnUse } from '../src/ai-use.ts';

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

test('ceilings: Claude and Codex take a 5-hour and a weekly number, Gemini one; null goes back to today’s numbers', () => {
  const s = fakeStore();
  assert.deepEqual(setAiUse(s, 1, { ai: 'claude', session: 60, week: 85 }), { claude: { session: 60, week: 85 } });
  setAiUse(s, 1, { ai: 'gemini', quota: 50 });
  assert.deepEqual(aiUse(s, 2), {}, "another person's are their own");
  assert.deepEqual(setAiUse(s, 1, { ai: 'claude', session: null }), { claude: { week: 85 }, gemini: { quota: 50 } });
  setAiUse(s, 1, { ai: 'claude', week: null });
  setAiUse(s, 1, { ai: 'gemini', quota: null });
  assert.equal(s.rows.has(aiUseKey(1)), false, 'nothing set: no row');
});

test('a ceiling the AI has not, or not a whole percent from 1 to 100, is refused', () => {
  const s = fakeStore();
  assert.throws(() => setAiUse(s, 1, { ai: 'gemini', week: 80 }), /Gemini has no week ceiling: it has quota/);
  assert.throws(() => setAiUse(s, 1, { ai: 'codex', quota: 80 }), /Codex has no quota ceiling/);
  for (const bad of [0, 101, 50.5, '80', true, Number.NaN]) assert.throws(() => setAiUse(s, 1, { ai: 'claude', week: bad }), /whole percent from 1 to 100/, String(bad));
  assert.equal(s.rows.size, 0);
});

test('Claude’s ceilings reach account-pick as fractions, only those set', () => {
  assert.equal(claudeCeiling({}), undefined);
  assert.equal(claudeCeiling({ claude: { review: true } }), undefined);
  assert.deepEqual(claudeCeiling({ claude: { week: 85 } }), { week: 0.85 });
  assert.deepEqual(claudeCeiling({ claude: { session: 50, week: 100 } }), { session: 0.5, week: 1 });
});

test('Codex past a ceiling: each window against its own number, a window past its reset counts as empty', () => {
  const now = 1_000_000_000_000;
  const five = (usedPercent: number, resetsAt = now / 1000 + 3600) => ({ usedPercent, windowDurationMins: 300, resetsAt });
  const week = (usedPercent: number) => ({ usedPercent, windowDurationMins: 10080, resetsAt: now / 1000 + 86400 });
  assert.equal(codexPast({}, { primary: five(99), secondary: week(99) }, now), null, 'none set: today’s behaviour');
  assert.equal(codexPast({ codex: { week: 90 } }, { primary: five(99), secondary: week(89) }, now), null, 'the 5-hour has no number of its own');
  assert.match(codexPast({ codex: { week: 90 } }, { primary: five(10), secondary: week(90) }, now)!, /your Codex weekly usage is 90%, past the 90% ceiling you set/);
  assert.match(codexPast({ codex: { session: 50 } }, { primary: five(60), secondary: week(10) }, now)!, /5-hour usage is 60%/);
  assert.equal(codexPast({ codex: { session: 50 } }, { primary: five(60, now / 1000 - 1), secondary: null }, now), null, 'reset since: empty');
  assert.equal(codexPast({ gemini: { quota: 1 } }, { primary: five(60) }, now), null, "Gemini's number isn't Codex's");
  assert.equal(codexPast({ codex: { session: 50 } }, null, now), null, 'no usage read yet');
});

test('Gemini past its one ceiling: any quota at it, named', () => {
  const usage = {
    quotas: [
      { name: 'Daily requests', usedPercent: 30 },
      { name: 'Weekly limit', usedPercent: 72 },
      { name: 'Odd', usedPercent: null },
    ],
  };
  assert.equal(geminiPast({}, usage), null);
  assert.equal(geminiPast({ gemini: { quota: 73 } }, usage), null);
  assert.match(geminiPast({ gemini: { quota: 72 } }, usage)!, /your Gemini Weekly limit quota is 72%, past the 72% ceiling you set/);
  assert.equal(geminiPast({ gemini: { quota: 10 } }, null), null);
});
