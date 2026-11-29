// #2340 (Cara, 2026-11-28: "why is it using all the runners?"): each running job says why it runs, the section counts the kinds,
// and a runner asleep on Citadel's plan carries its on-purpose wait.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { whyCounts } from '../public/ci-why.js';
import { sleepers, whyOfRunning } from '../src/ci-why.ts';
import { asleepWait } from '../src/waits-on.ts';

const job = (o: object) => ({ name: 'test', run: 1, workflow: 'tests', sha: 'a1', branch: 'main', event: 'push', minion: 1000, ...o });
const closed = (n: number) => (n === 1000 ? ('closed' as const) : ('open' as const));

test('a push to main is an after-ship check for the minion whose commit it is, closed or not', () => {
  const [a, b] = whyOfRunning([job({}), job({ name: 'lint', minion: 1001 })], 'main', closed);
  assert.equal(a.text, "after-ship check on main · for #1000's commit (shipped, closed)");
  assert.equal(b.text, "after-ship check on main · for #1001's commit (shipped)");
  assert.equal(a.kind, 'after-ship');
});

test('a pull request, a schedule, a hand-run and a branch push each say what they are', () => {
  const w = whyOfRunning([job({ run: 2, sha: 'b', event: 'pull_request', branch: 'ticket/5-x', minion: 5 }), job({ run: 3, sha: 'c', event: 'schedule', minion: null }), job({ run: 4, sha: 'd', event: 'workflow_dispatch', minion: null }), job({ run: 5, sha: 'e', branch: 'ticket/6-y', minion: 6 })], 'main', closed);
  assert.deepEqual(
    w.map((x) => x.kind),
    ['pr', 'scheduled', 'by-hand', 'branch'],
  );
  assert.equal(w[0].text, 'PR check on ticket/5-x · for #5');
});

test('the later run of the same job on the same commit is the duplicate; the first keeps its own why', () => {
  const w = whyOfRunning([job({ run: 9 }), job({ run: 7 })], 'main', closed);
  assert.equal(w[0].kind, 'duplicate');
  assert.match(w[0].text, /duplicate of run 7/);
  assert.equal(w[1].kind, 'after-ship');
});

test('the counts line names each kind once, in a fixed order', () => {
  const whys = whyOfRunning([job({ run: 1, name: 'a' }), job({ run: 1, name: 'b' }), job({ run: 1, name: 'c' }), job({ run: 1, name: 'd' }), job({ run: 2, name: 'a' })], 'main', closed);
  assert.equal(whyCounts(whys), '4 after-ship checks · 1 duplicate');
  assert.equal(whyCounts([]), '');
});

test('a runner asleep on the plan is a grey, on-purpose wait that wakes with a job', () => {
  const w = asleepWait(1000);
  assert.equal(w.on, 'rest');
  assert.equal(w.chip, 'On purpose');
  assert.match(w.why, /GitHub calls it offline/);
  assert.match(w.next, /wakes when a job comes/);
});

test('sleepers marks the offline runners a PC keeps asleep with the wait, and leaves the rest alone', () => {
  const runners = [
    { name: 'PC', status: 'online', offlineSince: null },
    { name: 'PC-2', status: 'offline', offlineSince: 500 },
    { name: 'PC-3', status: 'offline', offlineSince: 400 },
  ];
  const out = sleepers(runners, [{ host: 'PC', os: 'windows', n: 1 }], 9);
  assert.equal((out[0] as { asleep?: true }).asleep, undefined);
  assert.equal((out[1] as { asleep?: true }).asleep, true);
  assert.equal((out[1] as { waitsOn?: { since: number } }).waitsOn?.since, 500);
  assert.equal((out[2] as { asleep?: true }).asleep, undefined, 'offline for real: no sleep, no wait');
});
