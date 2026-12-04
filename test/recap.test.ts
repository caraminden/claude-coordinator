import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { RECAP_AWAY_MS, Store } from '../src/db.ts';

const root = mkdtempSync(join(tmpdir(), 'recap-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('the scheme recap: your last action in the scheme, and turns finished since, per minion', async () => {
  const store = new Store(join(root, 'db.sqlite'));
  const minion = (projectId: number, title: string) => store.createTicket({ project_id: projectId, title, permission_mode: 'bypassPermissions', created_by: 'Cara' }).id;
  const p1 = store.createProject('One', null).id;
  const p2 = store.createProject('Two', null).id;
  const a = minion(p1, 'a'),
    b = minion(p1, 'b'),
    elsewhere = minion(p2, 'elsewhere');
  const turn = (id: number) => store.addEvent(id, 'claude', { type: 'result', is_error: false });
  const tick = () => new Promise((r) => setTimeout(r, 2));

  assert.deepEqual(await store.recap('Cara', p1), { since: null, turns: {} });
  turn(a);
  await tick();
  store.addEvent(a, 'user_message', { author: 'Cara', text: 'go' });
  store.addEvent(b, 'user_message', { author: 'Taskmaster', text: 'not you' });
  await tick();
  const clicked = store.addEvent(b, 'approval_result', { id: 'x', state: 'allowed', by: 'Cara' });
  store.addEvent(elsewhere, 'user_message', { author: 'Cara', text: 'other scheme' });
  await tick();
  turn(a);
  turn(a);
  turn(b);
  turn(elsewhere);
  store.addEvent(b, 'claude', { type: 'assistant', message: { content: [] } });

  // Not away yet (#538): the turns aren't counted, as the page shows no recap until RECAP_AWAY_MS.
  assert.deepEqual(await store.recap('Cara', p1), { since: clicked.created_at, turns: {} });
  const back = RECAP_AWAY_MS + 60_000;
  store.db.prepare('UPDATE events SET created_at = created_at - ?').run(back);
  store.db.prepare('UPDATE last_actions SET at = at - ?').run(back);
  const since = clicked.created_at - back;
  // The turn that ended before your action bounds the count's scan (turns_ended); it isn't counted itself.
  const first = store.db.prepare("SELECT id, created_at FROM events WHERE ticket_id = ? AND kind = 'claude' ORDER BY id LIMIT 1").get(a) as { id: number; created_at: number };
  store.db.prepare('INSERT INTO turns (ticket_id, event_id, ended_at, cost_usd, session_cost_usd) VALUES (?, ?, ?, 0, 0)').run(a, first.id, first.created_at);
  assert.deepEqual(await store.recap('Cara', p1), { since, turns: { [a]: 2, [b]: 1 } });
  assert.deepEqual(await store.recap('Josh', p1), { since: null, turns: {} });
  // A database from before last_actions: the first recap reads the time from the events, and keeps it.
  store.db.exec('DELETE FROM last_actions');
  assert.deepEqual(await store.recap('Cara', p1), { since, turns: { [a]: 2, [b]: 1 } });
  assert.equal((store.db.prepare("SELECT at FROM last_actions WHERE name = 'Cara' AND project_id = ?").get(p1) as { at: number }).at, since);
  // Acting again brings you back: no recap, and the new time.
  const now = store.addEvent(b, 'user_message', { author: 'Cara', text: 'back' });
  assert.deepEqual(await store.recap('Cara', p1), { since: now.created_at, turns: {} });
});

test("the recap's counts and a schedule's ship count read events on a worker's own connection, never the server's thread (#2663)", async () => {
  const store = new Store(join(root, 'off-thread.db'));
  const p = store.createProject('Off Thread', null).id;
  const t = store.createTicket({ project_id: p, title: 't', permission_mode: 'bypassPermissions', created_by: 'Cara' }).id;
  const from = Date.now() - RECAP_AWAY_MS - 60_000;
  store.addEvent(t, 'user_message', { author: 'Cara', text: 'go' });
  store.db.prepare('UPDATE events SET created_at = ?').run(from);
  store.addEvent(t, 'claude', { type: 'result', is_error: false });
  store.addEvent(t, 'note', { text: 'Shipped abc123: a thing.' });
  const schedule = store.schedules.create({ project_id: p, name: 's', cron: '0 0 1 1 *', brief: 'b', type: 'chore', created_by: 'Cara' });
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = ((sql: string) => {
    assert.doesNotMatch(sql, /\bevents\b/, 'read on the main thread');
    return prepare(sql);
  }) as typeof store.db.prepare;
  // No last_actions row yet either, so the first-time read of when they last acted is covered too.
  store.db.exec('DELETE FROM last_actions');
  assert.deepEqual(await store.recap('Cara', p), { since: from, turns: { [t]: 1 } });
  assert.equal(await store.schedules.shipsSince({ ...schedule, last_run_at: from }), 1);
  store.db.prepare = prepare;
  store.db.close();
});

test('acting while the recap is still counting means you are back: no counts, the new time (#2663)', async () => {
  const store = new Store(join(root, 'meanwhile.db'));
  const p = store.createProject('Meanwhile', null).id;
  const t = store.createTicket({ project_id: p, title: 't', permission_mode: 'bypassPermissions', created_by: 'Cara' }).id;
  store.addEvent(t, 'user_message', { author: 'Cara', text: 'go' });
  store.db.prepare('UPDATE last_actions SET at = at - ?').run(RECAP_AWAY_MS + 60_000);
  store.addEvent(t, 'claude', { type: 'result', is_error: false });
  const counting = store.recap('Cara', p);
  const back = store.addEvent(t, 'user_message', { author: 'Cara', text: 'back' });
  assert.deepEqual(await counting, { since: back.created_at, turns: {} });
  store.db.close();
});
