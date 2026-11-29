// Heavy jobs' sizes and Windows test runs' room on a PC (src/heavy-place.ts, #2120): a real MachineBalancer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_LEASE_MS, HeavyPlacer, heavyKind } from '../src/heavy-place.ts';
import { MachineBalancer } from '../src/machine-balancer.ts';

const REPO = 'cara/peek';

function world() {
  let now = 1_000_000;
  // Turns running on each PC; 8 threads each, a turn 3: two turns leave 2 threads, too few for a suite.
  const threads = new Map<number, number>();
  const running = new Map<number, number>([
    [1, 2],
    [2, 2],
  ]);
  const balancer = new MachineBalancer({
    machines: () => [1, 2],
    input: (id) => ({ threads: threads.get(id) ?? 8, caps: { workers: null, runners: null, turnThreads: null, ciThreads: null }, ship: false, ciWaiting: 0, running: running.get(id) ?? 0 }),
    changed: () => {},
    now: () => now,
  });
  const placer = new HeavyPlacer({ balancer, machines: () => [{ id: 2 }, { id: 1 }], now: () => now });
  return { balancer, placer, threads, running, tick: (ms: number) => (now += ms) };
}

test('heavyKind reads the heavy label and its kind, in any case', () => {
  assert.deepEqual(heavyKind(['self-hosted', 'Citadel-Heavy-APK']), { label: 'citadel-heavy-apk', kind: 'apk' });
  assert.equal(heavyKind(['self-hosted', 'citadel-heavy-']), null);
  assert.equal(heavyKind(['self-hosted', 'peek-ci']), null);
});

test("a Windows test run holds its PC's room while its agent asks, and lets go when the agent stops", () => {
  const w = world();
  w.running.set(1, 0);
  assert.equal(w.placer.agentAsk(1, 'job-a', 'Windows test run'), 'start');
  assert.equal(w.balancer.plan(1)!.workers, 1, '4 threads held: one turn fits in the 4 left');
  w.tick(AGENT_LEASE_MS);
  w.placer.expire();
  assert.equal(w.balancer.plan(1)!.workers, 2);
  w.placer.agentAsk(1, 'job-b', 'Windows test run');
  w.placer.agentDone(1, 'job-b');
  assert.equal(w.balancer.plan(1)!.workers, 2);
});

test("room: a PC lending the repo CI has a suite's room now (citadel-cloud's first place, #2200); full PCs have none", () => {
  const w = world();
  assert.equal(w.placer.room(REPO), false, 'two turns on 8 threads leave 2, under a suite');
  w.threads.set(2, 14);
  assert.equal(w.placer.room(REPO), true);
});
