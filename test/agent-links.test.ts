// Why a PC's agent lost its connection (#3150, src/agent-links.ts): what the server saw, what the agent said, and whether
// the PC's CI runner held through it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentLinks } from '../src/agent-links.ts';

test("each drop keeps why it ended: the program started again, the agent's own error, or what the server saw", () => {
  const l = new AgentLinks();
  assert.equal(l.connected(1, { started: 10 }, 100), null, "the first connect after a server start is the server's");
  l.ended(1, 'closed', 2, false, 200);
  const same = l.connected(1, { started: 10, why: 'terminated (ECONNRESET)' }, 205)!;
  assert.deepEqual([same.ended, same.at, same.restarted, same.cut], [200, 205, false, 2]);
  assert.match(same.why, /the agent said “terminated \(ECONNRESET\)” \(Citadel saw: the connection closed\)/);
  l.ended(1, 'closed', 0, false, 300);
  const anew = l.connected(1, { started: 299 }, 310)!;
  assert.deepEqual([anew.restarted, anew.cut], [true, 0]);
  assert.match(anew.why, /its program started again/);
  l.ended(1, 'closed', 0, true, 400);
  assert.equal(l.connected(1, { started: 401 }, 410)!.why, 'it updated itself');
  l.ended(1, 'silent', 0, false, 500);
  const old = l.connected(1, {}, 510)!;
  assert.deepEqual([old.restarted, old.why], [null, 'nothing was heard from it for over a minute'], 'an agent from before says neither');
});

test('a CI runner connected since well before the first drop held; one that came back about then or later did not; none says nothing', () => {
  const l = new AgentLinks();
  const t = 1_000_000;
  l.connected(1, {}, 100);
  assert.equal(l.since(1, 0, [{ since: 50 }]).runner, null, 'no drop to judge');
  l.ended(1, 'closed', 0, false, t);
  l.connected(1, {}, t + 10);
  const runner = (since: number) => l.since(1, 0, [{ since }]).runner;
  assert.deepEqual([runner(t - 100_000), runner(t - 60_000), runner(t + 5), l.since(1, 0).runner], ['held', 'back', 'back', null], 'a silent drop is noticed up to a minute late');
  assert.equal(l.since(1, t + 11).list.length, 0, 'only those since the time asked');
});
