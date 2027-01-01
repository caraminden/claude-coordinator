// closedlist.js mergeOpen: a reconnect's scheme answer against what the stream brought while it was on its way (#1854).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setView, view } from '../public/base.js';
import { closedState, mergeOpen } from '../public/closedlist.js';

const row = (id, updated_at, more) => ({ id, updated_at, created_at: 0, status: 'idle', ...more });

/** The list after the answer `open`/`dismissed` lands on `rows`, with `live` updates in between; ids it ends with, and its count. */
function merged(rows, live, open, dismissed) {
  setView({ kind: 'project', tickets: new Map(rows.map((t) => [t.id, t])) });
  const before = new Map(view.tickets);
  for (const t of live) view.tickets.set(t.id, t);
  const next = mergeOpen(open, dismissed, before);
  return { get: (id) => next.get(id), ids: [...next.keys()].sort(), ...closedState(next) };
}

test('a newer answer wins; an older one never overwrites a newer row', () => {
  assert.equal(merged([row(1, 10)], [], [row(1, 20, { title: 'answer' })], 0).get(1).title, 'answer');
  assert.equal(merged([row(1, 10)], [row(1, 20, { title: 'live' })], [row(1, 15, { title: 'answer' })], 0).get(1).title, 'live');
});

test('on a tie, a row that came live while the answer was on its way stays; one from before takes the answer', () => {
  assert.equal(merged([row(1, 10)], [row(1, 20, { title: 'live' })], [row(1, 20, { title: 'answer' })], 0).get(1).title, 'live');
  // Some changes leave updated_at alone (updateTicketQuietly), so a row that missed one is equal in time and behind.
  assert.equal(merged([row(1, 10, { title: 'old' })], [], [row(1, 10, { title: 'answer' })], 0).get(1).title, 'answer');
});

test('a dismissal or a reopen that came live stands, and the dismissed count with it', () => {
  const shut = merged([row(1, 10), row(2, 10)], [row(1, 20, { status: 'closed' })], [row(1, 10), row(2, 10)], 4);
  assert.equal(shut.get(1).status, 'closed');
  assert.equal(shut.total, 5);
  const back = merged([row(1, 10, { status: 'closed' })], [row(1, 20)], [], 4);
  assert.equal(back.get(1).status, 'idle');
  assert.equal(back.total, 3);
});

test('a minion started while the answer was on its way stays; one dismissed while offline goes and its page is read again', () => {
  const r = merged([row(1, 10), row(2, 10, { status: 'closed' })], [row(3, 20, { created_at: Date.now() })], [], 4);
  assert.deepEqual(r.ids, [2, 3]);
  assert.deepEqual([r.total, r.cursor, r.more], [4, null, true]);
});

// HP6 (#1861): a dismissed-minions read still out when the list is swapped must not leave the new list "busy" for good.
test('a reconnect during a read of dismissed minions leaves the new list free to read more', () => {
  setView({ kind: 'project', tickets: new Map([[1, row(1, 10)]]) });
  const before = new Map(view.tickets);
  Object.assign(closedState(view.tickets), { busy: Promise.resolve(false), failed: true });
  const next = mergeOpen([row(1, 10)], 0, before);
  assert.equal(closedState(next).busy, null);
  assert.equal(closedState(next).failed, false);
});

// #2553: Peek's Windows release waited on a CI runner while its four dismissed minions fell out of Deploying after a
// reload: the page held only the open minions until the Dismissed list opened. The release's ids are read in.
test('fetchClosedIds: the dismissed minions a release still waits on are read into the list, each once', async () => {
  const { fetchClosedIds } = await import('../public/closedlist.js');
  const asked = [];
  const read = async (path) => {
    asked.push(path);
    const ids = new URL(path, 'http://x').searchParams.get('ids').split(',').map(Number);
    return { tickets: ids.filter((id) => id !== 99).map((id) => row(id, 10, { status: 'closed' })) };
  };
  setView({ kind: 'project', projectId: 3, tickets: new Map([[1130, row(1130, 10)]]) });
  // The Windows release, waiting for a runner: #1121, #1123, #1125, #1133 dismissed, #1130 open, 99 not a minion here.
  assert.equal(await fetchClosedIds([1121, 1123, 1125, 1133, 1130, 99], view.tickets, read), true);
  assert.deepEqual([...view.tickets.keys()].sort(), [1121, 1123, 1125, 1130, 1133]);
  assert.match(asked[0], /tickets=closed&ids=1121,1123,1125,1133,99$/, 'one read, only the ones it lacks');
  assert.equal(await fetchClosedIds([1121, 1123, 1125, 1133, 1130, 99], view.tickets, read), false, 'nothing new');
  assert.equal(asked.length, 1, 'not asked again, the missing one included');
});

test('fetchLinkedClosed: unknown numbers go 100 to a read, each once per list; a failed read is asked again', async () => {
  const { fetchLinkedClosed, linkedClosed } = await import('../public/closedlist.js');
  const asked = [];
  let down = true;
  const read = async (path) => {
    if (down) throw new Error('offline');
    const numbers = new URL(path, 'http://x').searchParams.get('number').split(',').map(Number);
    asked.push(numbers);
    return { tickets: numbers.filter((n) => n === 7).map((n) => row(1000 + n, 10, { number: n, status: 'closed' })) };
  };
  setView({ kind: 'project', projectId: 4, tickets: new Map() });
  const numbers = Array.from({ length: 150 }, (_, i) => i + 1);
  assert.equal(await fetchLinkedClosed(numbers, read), false);
  down = false;
  while (await fetchLinkedClosed([...numbers, 7], read));
  assert.deepEqual(asked, [numbers.slice(0, 100), numbers.slice(100)]);
  assert.deepEqual([...linkedClosed(4).keys()], [7]);
  assert.equal(view.tickets.size, 0, 'the Dismissed list never sees it');
});
