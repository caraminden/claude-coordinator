import assert from 'node:assert/strict';
import { test } from 'node:test';
import { notDoneProblem } from '../src/mcp-ship.ts';

// An unmet Done when line at ship time (#2401; docs/retros/effort-chain-from-2352-2026-11-28.md, fix 2): #2355's ship
// note said "Not done: ..." and ended on "Needs from you: nothing", with no card for anyone to answer.
test('a hand-off saying Not done with no card link is refused; with the link, or none unmet, it goes', () => {
  const r2355 = { summary: 'Settings → Machines opens with the attention strip.', risk_reason: "Front end only. Not done: 'Resume <scheme> only' (needs a per-scheme pause API)." };
  assert.match(notDoneProblem(r2355)!, /Not shipped.*card's link/);
  assert.match(notDoneProblem({ summary: 'Strip ships; not-done: the shot' })!, /Not shipped/, 'in the summary too, any spelling');
  assert.equal(notDoneProblem({ ...r2355, risk_reason: `${r2355.risk_reason} Card: [the card](#/p/2/t/2355?e=91234)` }), null);
  assert.equal(notDoneProblem({ summary: 'All four Done when lines met.', risk_reason: 'Front end only.' }), null);
  assert.equal(notDoneProblem({ summary: 'Fixes a sync that was not done before a restart.' }), null, 'prose without the label is not a Not done');
  assert.match(notDoneProblem({ summary: 'See [the alert](#/p/2/t/9?e=5).', risk_reason: 'Not done: the shot.' })!, /Not shipped/, 'a card link before the Not done is not its card');
  assert.equal(notDoneProblem({}), null);
});
