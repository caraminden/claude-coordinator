// Heavy jobs' sizes and Windows test runs' room on a PC (src/heavy-place.ts, #2120).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_LEASE_MS, HEAVY, HEAVY_WAIT_MS, HeavyPlacer, heavyKind } from '../src/heavy-place.ts';

const REPO = 'cara/peek';

/** Two PCs with that many threads free, 8 each unless set; what runs there comes off them. */
function world() {
  let now = 1_000_000;
  const free = new Map<number, number | null>();
  let quiet = [2, 1];
  const placer: HeavyPlacer = new HeavyPlacer({
    fits: (id, size) => {
      const f = free.get(id) === undefined ? 8 : free.get(id)!;
      return f === null ? null : f - placer.on(id).filter((r) => r.startedAt !== null).length * HEAVY.windows >= size;
    },
    owner: () => null,
    quiet: () => quiet,
    now: () => now,
  });
  return { placer, free, only: (...ids: number[]) => (quiet = ids), tick: (ms: number) => (now += ms) };
}

test('heavyKind reads the heavy label and its kind, in any case', () => {
  assert.deepEqual(heavyKind(['self-hosted', 'Citadel-Heavy-APK']), { label: 'citadel-heavy-apk', kind: 'apk' });
  assert.equal(heavyKind(['self-hosted', 'citadel-heavy-']), null);
  assert.equal(heavyKind(['self-hosted', 'peek-ci']), null);
});

test("a Windows test run holds its PC's room while its agent asks, and lets go when the agent stops", () => {
  const { placer, tick } = world();
  assert.equal(placer.agentAsk(1, 'a', 'Windows test run'), 'start');
  assert.equal(placer.agentAsk(1, 'b', 'Windows test run'), 'start');
  assert.equal(placer.agentAsk(1, 'c', 'Windows test run'), 'wait', '8 threads hold two runs of 4');
  assert.equal(placer.agentAsk(1, 'a', 'Windows test run'), 'start', 'asking again keeps it, and renews its lease');
  assert.equal(placer.agentAsk(2, 'a', 'Windows test run'), 'start', "another PC's run of the same key is its own");
  placer.agentDone(1, 'a');
  assert.equal(placer.agentAsk(1, 'c', 'Windows test run'), 'start');
  tick(AGENT_LEASE_MS - 1);
  placer.agentAsk(1, 'c', 'Windows test run');
  tick(1);
  placer.expire();
  assert.equal(placer.on(1).length, 1, 'only the one whose agent still asks');
});

test('the run that asked first goes first, and one that waited HEAVY_WAIT_MS starts late', () => {
  const { placer, free, tick } = world();
  free.set(1, 0);
  assert.equal(placer.agentAsk(1, 'old', 'Windows test run'), 'wait');
  tick(60_000);
  assert.equal(placer.agentAsk(1, 'new', 'Windows test run'), 'wait');
  free.set(1, 4);
  assert.equal(placer.agentAsk(1, 'new', 'Windows test run'), 'wait', "the 4 free are the older one's");
  assert.equal(placer.agentAsk(1, 'old', 'Windows test run'), 'start');
  for (let t = 60_000; t < HEAVY_WAIT_MS; t += 60_000) {
    assert.equal(placer.agentAsk(1, 'new', 'Windows test run'), 'wait');
    tick(60_000);
  }
  tick(60_000);
  assert.equal(placer.agentAsk(1, 'new', 'Windows test run'), 'late', "its checkout is on that PC: it can't go elsewhere");
});

test('a PC that empties starts its waiting runs in the order they asked, whoever asks again first', () => {
  const { placer, free, tick } = world();
  free.set(1, 0);
  placer.agentAsk(1, 'old', 'Windows test run');
  tick(1);
  placer.agentAsk(1, 'new', 'Windows test run');
  free.set(1, 8);
  assert.equal(placer.agentAsk(1, 'new', 'Windows test run'), 'wait', 'a small PC caps what is asked for, so room for both can be room for one');
  assert.equal(placer.agentAsk(1, 'old', 'Windows test run'), 'start');
  assert.equal(placer.agentAsk(1, 'new', 'Windows test run'), 'start');
});

test('a PC the scheduler knows no threads of never holds a run', () => {
  const { placer, free } = world();
  free.set(1, null);
  assert.equal(placer.agentAsk(1, 'a', 'Windows test run'), 'start');
});

test("room: a quiet PC lending the repo CI has a suite's room now (citadel-cloud's first place, #2200)", () => {
  const { placer, free, only } = world();
  free.set(1, 2).set(2, 2);
  assert.equal(placer.room(REPO), false, '2 threads free on each, under a suite');
  free.set(2, 6);
  assert.equal(placer.room(REPO), true);
  only(1);
  assert.equal(placer.room(REPO), false, 'the one with room has a ship or CI waiting');
  only(1, 2);
  free.set(2, null);
  assert.equal(placer.room(REPO), false, 'its threads unknown: not a place to send a suite');
});

test('after a restart, a run that was going counts again from its next ask, on a full PC too (#2884)', () => {
  const { placer, free } = world();
  free.set(1, 0);
  assert.equal(placer.agentAsk(1, 'ran', 'Windows test run', true), 'start');
  assert.notEqual(placer.on(1)[0].startedAt, null);
  assert.equal(placer.agentAsk(1, 'queued', 'Windows test run'), 'wait', 'one that was waiting, or an older agent, still waits');
  assert.equal(placer.on(1).find((r) => r.startedAt === null)?.label, 'Windows test run');
});

test('a run the server has as waiting that says it runs counts as running (#2884)', () => {
  const { placer, free } = world();
  free.set(1, 0);
  assert.equal(placer.agentAsk(1, 'a', 'Windows test run'), 'wait');
  assert.equal(placer.agentAsk(1, 'a', 'Windows test run', true), 'start');
  assert.notEqual(placer.on(1)[0].startedAt, null);
});

test('a waiting run keeps its minion from its first ask, though its turn ends before the PC answers and another minion asks next (#3062)', () => {
  let asking: number | null = 7;
  let room = false;
  const asked: (number | null | undefined)[] = [];
  const placer = new HeavyPlacer({ fits: (_id, _size, ticket) => (asked.push(ticket), room), owner: () => asking, quiet: () => [], now: () => 1 });
  assert.equal(placer.agentAsk(1, 'a', 'Windows test run'), 'wait');
  asking = null;
  placer.agentAsk(1, 'a', 'Windows test run');
  asking = 8;
  room = true;
  assert.equal(placer.agentAsk(1, 'a', 'Windows test run'), 'start');
  assert.deepEqual(asked, [7, 7, 7]);
  assert.equal(placer.on(1)[0].ticket, 7);
});
