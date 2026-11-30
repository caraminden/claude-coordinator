import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountLine, combineWindows } from '../public/claudeusage.js';

// The tooltip's per-account lines use the bar's rule: a window past its reset counts as 0% (#1433).
const now = 1_800_000_000_000;
const w = (utilization: number, resetsAt: number | null) => ({ utilization, resetsAt });
const stale = { n: 1, label: 'server login', usage: { weekly: w(1, now - 1000), session: w(0.5, now - 1000) } };
const fresh = { n: 2, label: 'cara', usage: { weekly: w(0.84, now + 86400000), session: w(0.2, now + 3600000) } };

test('an account whose week already reset shows 0% with a note, so the lines add up to the combined one', () => {
  assert.equal(accountLine(stale, false, now), 'server login: week 0% (week reset, no turns since), 5 hours 0%');
  assert.equal(accountLine(fresh, true, now), '▸ cara: week 84%, 5 hours 20%');
  assert.equal(accountLine({ ...fresh, same: 'server login' }, false, now), 'cara: week 84%, 5 hours 20% (the same Claude account as server login)', 'two links to one account (#1461)');
  assert.equal(combineWindows([stale, fresh], 'weekly', now)?.utilization, 0.42);
  assert.equal(accountLine({ n: 3, label: 'new', usage: null }, false, now), 'new: no turns yet');
});

// Cara, 2026-11-29, picked "Weight by plan size" (#2486): a Max 5x account is a quarter of a Max 20x one.
test('the combined bar weighs each account by its plan size; one of unknown size counts as the known ones average', () => {
  const ahead = now + 86400000;
  const acct = (n: number, u: number, size?: number | null) => ({ n, label: `a${n}`, usage: { weekly: w(u, ahead), session: null }, size });
  const cara = [acct(1, 0.88, 20), acct(2, 0.97, 20), acct(3, 0, 5)];
  // (20 × 0.88 + 20 × 0.97 + 5 × 0) / 45 = 37 / 45
  assert.equal(combineWindows(cara, 'weekly', now)?.utilization, 37 / 45);
  assert.equal(Math.round((combineWindows(cara, 'weekly', now)?.utilization ?? 0) * 100), 82);
  // Saved before sizes: all unknown is today's equal weight; a mix fills the unknown with the known ones' average (20).
  assert.equal(Math.round((combineWindows([acct(1, 0.88), acct(2, 0.97), acct(3, 0)], 'weekly', now)?.utilization ?? 0) * 100), 62);
  assert.equal(combineWindows([acct(1, 0.8, 20), acct(2, 0.2, null)], 'weekly', now)?.utilization, 0.5);
});

test('an account line names its plan size', () => {
  assert.equal(accountLine({ ...fresh, size: 5 }, false, now), 'cara (Max 5x): week 84%, 5 hours 20%');
  assert.equal(accountLine({ ...fresh, size: 1 }, false, now), 'cara (Pro): week 84%, 5 hours 20%');
});
