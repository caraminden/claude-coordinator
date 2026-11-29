// #2340: when nothing waits for a runner the CI page says the busy ones free by themselves, and about when.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freesIn } from '../public/ci-why.js';

test('frees by itself, with the usual time of the same workflow less how long it has run', () => {
  const now = Date.parse('2026-11-28T12:30:00Z');
  const v = {
    runs: [
      { name: 'tests', secs: 600, conclusion: 'success' },
      { name: 'tests', secs: 900, conclusion: 'success' },
      { name: 'tests', secs: 300, conclusion: 'success' },
      { name: 'tests', secs: 5, conclusion: 'cancelled' },
      { name: 'other', secs: 5000, conclusion: 'success' },
    ],
  };
  const w = freesIn(v as never, [{ workflow: 'tests', since: '2026-11-28T12:26:00Z' }] as never, now);
  assert.equal(w.on, 'self');
  assert.equal(w.chip, 'Frees by itself · ~6m');
});

test('no finished run to go by: it still frees by itself, with no minutes', () => {
  const w = freesIn({ runs: [] } as never, [{ workflow: 'tests', since: '2026-11-28T12:26:00Z' }] as never, Date.now());
  assert.equal(w.chip, 'Frees by itself');
});

test('a job already past its usual time leaves the minutes off, not an eternal "~1m"', () => {
  const w = freesIn({ runs: [{ name: 'tests', secs: 60, conclusion: 'success' }] } as never, [{ workflow: 'tests', since: '2026-11-28T12:00:00Z' }] as never, Date.parse('2026-11-28T12:30:00Z'));
  assert.equal(w.chip, 'Frees by itself');
});
