import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextStep, TIERS } from '../public/model-table.js';

// The model table's step-up, which the third-fix flag uses.
test('nextStep follows the tiers: Sonnet up to Opus medium, high, then xhigh, the last step', () => {
  const seen = ['claude-sonnet-5-6 low'];
  for (let n = nextStep('claude-sonnet-5-6', 'low'); n; n = nextStep(n.model, n.effort)) seen.push(`${n.model} ${n.effort}`);
  assert.deepEqual(seen, ['claude-sonnet-5-6 low', 'claude-sonnet-5-6 medium', 'claude-opus-5-6 medium', 'claude-opus-5-6 high', 'claude-opus-5-6 xhigh']);
  assert.equal(nextStep('claude-fable-5-2', 'medium'), null, 'a hand-picked Fable minion has no step');
  assert.deepEqual(nextStep('claude-opus-5-6', 'low'), { model: 'claude-opus-5-6', effort: 'medium' }, 'the Opus low trial');
  assert.deepEqual(nextStep('claude-opus-5-5', 'high'), { model: 'claude-opus-5-5', effort: 'xhigh' });
  assert.deepEqual(nextStep('claude-sonnet-5-5', 'medium'), { model: 'claude-opus-5-6', effort: 'medium' });
  assert.deepEqual(nextStep('claude-sonnet-5-5+opus-advisor', 'medium'), { model: 'claude-opus-5-6', effort: 'medium' });
  assert.equal(nextStep(null, null), null);
  assert.equal(nextStep('gpt-6-astra', 'high'), null);
  // Every step it names is a model the table uses, so renaming one in TIERS fails here.
  const models = new Set(TIERS.map((t) => t.model));
  for (const [m, e] of TIERS.map((t) => [t.model, t.effort]).concat([
    ['claude-haiku-5-5', 'low'],
    ['claude-opus-5-6', 'xhigh'],
    ['claude-fable-5-2', 'medium'],
  ])) {
    const next = nextStep(m, e);
    if (next) assert.ok(models.has(next.model), `${m} ${e} → ${next.model}`);
  }
});
