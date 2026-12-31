import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ASYNC_WRITES, WRITES, writeOffThread, type Writer } from '../src/db-writer.ts';
import { HOT_WRITES } from '../src/hot-reads.ts';
import { Store } from '../src/db.ts';
import { askerKey } from '../src/db-keys.ts';
import { readScope } from '../src/read-scope.ts';

// #2404 (Cara, 2026-11-29, "Patch only the worst reads"): the three reads that most often went on past queued writes
// (#1656's recount: a minion by id, a setting by key, a scheme's or minion's open cards) see the writes still queued for
// the write worker at once, with no wait, even on a stalled disk. Each case stalls the worker far past any wait a read
// takes, reads before the writes land, then compares with what the file holds once they have.
const root = mkdtempSync(join(tmpdir(), 'hot-reads-'));
const writers: Writer[] = [];
after(async () => {
  for (const w of writers) await w.stop();
  rmSync(root, { recursive: true, force: true });
});
let n = 0;
/** A store whose every write takes `delayMs` on the worker; a read waits at most `readWaitMs` for queued writes. */
const open = (delayMs = 300, readWaitMs = 1) => {
  const dir = join(root, String(++n));
  mkdirSync(dir, { recursive: true });
  const store = new Store(join(dir, 'coordinator.db'));
  const w = writeOffThread(store, { delayMs, readWaitMs, staleNoteMs: 0 })!;
  writers.push(w);
  const p = store.createProject(`p${n}`, null);
  const mk = (title = 'a minion') => store.createTicket({ project_id: p.id, title, permission_mode: 'default', created_by: 'cara' });
  return { store, w, p, mk };
};
// The columns a write sets from its arguments; updated_at, closed_at and note_at are stamped by the clock of whichever thread runs it.
const row = (t: object | undefined) => t && Object.fromEntries(Object.entries(t).filter(([k]) => !['updated_at', 'closed_at', 'note_at'].includes(k)));

test('a minion read by id sees every queued write to its row before it lands, then the file agrees', () => {
  const { store, w, mk } = open();
  const t = mk();
  const gone = mk('to delete');
  assert.ok(w.drain());
  store.updateTicket(t.id, { title: 'renamed', state: 'ready', note: 'a note' });
  store.setTicketDir(t.id, '/work/t', 'ticket/t');
  store.setLastActivity(t.id, 'Reading');
  store.updateTicketQuietly(t.id, { last_model: 'opus' });
  store.updateTicket(t.id, { status: 'closed' });
  store.deleteTicket(gone.id);
  assert.ok(w.queued() > 0, 'the writes are still queued');
  const seen = store.getTicket(t.id)!;
  assert.equal(seen.title, 'renamed');
  assert.equal(seen.cwd, '/work/t');
  assert.equal(seen.branch, 'ticket/t');
  assert.equal(seen.last_activity, 'Reading');
  assert.equal(seen.last_model, 'opus');
  assert.equal(seen.status, 'closed');
  assert.ok(seen.closed_at, 'closing stamps closed_at');
  assert.ok(seen.updated_at >= t.updated_at);
  assert.equal(store.getTicket(gone.id), undefined, 'a queued delete reads as gone');
  assert.ok(w.queued() > 0, 'read without waiting them out');
  assert.ok(w.drain());
  assert.deepEqual(row(store.getTicket(t.id)), row(seen), 'the file agrees once they land');
  assert.equal(store.getTicket(gone.id), undefined);
  store.updateTicket(t.id, { status: 'idle' });
  assert.equal(store.getTicket(t.id)!.closed_at, null, 'reopening clears closed_at before it lands too');
});

test('a setting read by key sees the settings a queued write changes inside it (a minion deleted), before it lands', () => {
  const { store, w, mk } = open();
  const t = mk();
  store.setSetting(askerKey(t.id), 7);
  assert.ok(w.drain());
  store.deleteTicket(t.id);
  assert.ok(w.queued() > 0);
  assert.equal(store.getSetting(askerKey(t.id)), null, "the delete's own settings go with it");
  assert.ok(w.drain());
  assert.equal(store.getSetting(askerKey(t.id)), null);
});

test("a scheme's and a minion's open cards see queued cards, answers, settles, closes and deletes before they land", () => {
  const { store, w, p, mk } = open();
  const a = mk('a'),
    b = mk('b'),
    c = mk('c');
  const old = store.addEvent(a.id, 'question', { id: 'q-old', questions: [] });
  assert.ok(w.drain());
  const ids = () => store.openCards(p.id).map((e) => e.id);
  const q = store.addEvent(a.id, 'question', { id: 'q1', questions: [] });
  const plan = store.addEvent(b.id, 'plan', { id: 'p1', status: 'pending' });
  const settled = store.addEvent(b.id, 'question', { id: 'q2', questions: [] });
  const onC = store.addEvent(c.id, 'question', { id: 'q3', questions: [] });
  assert.ok(w.queued() > 0);
  assert.deepEqual(ids(), [old.id, q.id, plan.id, settled.id, onC.id], 'queued cards are open at once');
  assert.deepEqual(
    store.openCardsOf(b.id).map((e) => e.id),
    [plan.id, settled.id],
  );
  store.addEvent(a.id, 'user_message', { author: 'cara', text: 'picked', answer: { questionId: 'q-old' } });
  store.setEventData(plan.id, { id: 'p1', status: 'approved' });
  store.setEventData(settled.id, { id: 'q2', questions: [], settled: 'by the minion' });
  store.updateTicket(c.id, { status: 'closed' });
  const d = mk('d');
  const onD = store.addEvent(d.id, 'question', { id: 'q4', questions: [] });
  store.deleteTicket(d.id);
  assert.ok(w.queued() > 0, 'still queued: every read above went without waiting');
  assert.deepEqual(ids(), [q.id], 'an answer, a settle, an approval, a closed minion and a deleted one each take their cards off');
  assert.equal(store.openCardsOf(c.id).length, 0);
  assert.equal(store.openCardAt(a.id), q.created_at);
  assert.ok(w.drain());
  assert.deepEqual(ids(), [q.id], 'the file agrees once they land');
  assert.ok(onD.id > 0);
});

test("the three reads don't wait on queued writes that change nothing they read, nor count as stale", () => {
  // A write takes a second and a read would wait two for it: a read that waited lets it land.
  const reads = (readWaitMs: number) => {
    const { store, w, p, mk } = open(1000, readWaitMs);
    const t = mk();
    store.setSetting('k', 1);
    assert.ok(w.drain());
    store.addHealthEvent('busy', Date.now(), null, 'an unrelated write');
    assert.equal(store.getTicket(t.id)!.title, 'a minion');
    assert.equal(store.getSetting('k'), 1);
    assert.deepEqual(store.openCards(p.id), []);
    assert.deepEqual(store.openCardsOf(t.id), []);
    const waited = !w.queued();
    assert.ok(w.drain());
    return { waited, stale: store.healthEventsSince(['db-read-stale'], 0).length };
  };
  assert.equal(reads(2000).waited, false, 'no read waited for a write it does not read');
  assert.equal(reads(1).stale, 0, 'nor counted as reading past one');
});

test("a person's delete, the app instructions and a setup round opening are read before they land", () => {
  const { store, w, p, mk } = open();
  const t = mk();
  const u = store.createUser({ name: 'Gone', login: 'gone' });
  store.db.prepare('UPDATE tickets SET person_id = ? WHERE id = ?').run(u.id, t.id);
  assert.ok(w.drain());
  store.deleteUser(u.id, 1);
  store.setAppInstructions('be kind', 'cara');
  store.setProjectSettings(p.id, { onboarding: 'interview' });
  assert.ok(w.queued() > 0);
  assert.equal(store.getTicket(t.id)!.person_id, null, 'ON DELETE SET NULL, before it runs');
  assert.equal(store.getSetting('user_id_high'), u.id);
  assert.equal(store.appInstructions().text, 'be kind');
  assert.equal(store.appInstructions().by, 'cara');
  assert.ok(store.onboardingOpenedAt(p.id) > 0, "the round's opening is stamped");
  assert.ok(w.queued() > 0, 'none of them waited');
  assert.ok(w.drain());
  assert.equal(store.getTicket(t.id)!.person_id, null);
  assert.equal(store.appInstructions().text, 'be kind');
  assert.ok(store.onboardingOpenedAt(p.id) > 0);
});

test('open cards: a minion opened again, a card posted settled and opened by an edit, and a typed answer to an old card', () => {
  const { store, w, p, mk } = open();
  const shut = mk('shut'),
    old = mk('old');
  const waiting = store.addEvent(shut.id, 'question', { id: 'q-shut', questions: [] });
  const legacy = store.addEvent(old.id, 'question', { id: 'q-legacy', questions: [] });
  const named = store.addEvent(old.id, 'question', { id: 'q-named', questions: [], to: 'josh' });
  store.updateTicket(shut.id, { status: 'closed' });
  store.typedHandlesUpTo = named.id; // both read as cards from before #812, which a person's typed message settles
  assert.ok(w.drain());
  const ids = () => store.openCards(p.id).map((e) => e.id);
  assert.deepEqual(ids(), [legacy.id, named.id]);
  store.updateTicket(shut.id, { status: 'idle' });
  const later = store.addEvent(old.id, 'question', { id: 'q-later', questions: [], settled: { at: 1 } });
  store.setEventData(later.id, { id: 'q-later', questions: [] });
  store.addEvent(old.id, 'user_message', { author: 'Taskmaster', text: 'not a person' });
  store.addEvent(old.id, 'user_message', { author: 'cara', text: 'relayed', from: '#12' });
  assert.ok(w.queued() > 0);
  assert.deepEqual(ids(), [waiting.id, legacy.id, named.id, later.id], 'opened again, and a card a queued edit opens');
  store.addEvent(old.id, 'user_message', { author: 'cara', text: 'typed, no click' });
  assert.ok(w.queued() > 0);
  assert.deepEqual(ids(), [waiting.id, named.id, later.id], "a person's typed message settles the old card that names no one");
  assert.ok(w.drain());
  assert.deepEqual(ids(), [waiting.id, named.id, later.id], 'the file agrees once they land');
});

test('inside a read scope, a write that lands between two reads of a row is still seen by the second', () => {
  const { store, w, mk } = open();
  const t = mk();
  store.setSetting('k', 'old');
  assert.ok(w.drain());
  store.updateTicket(t.id, { title: 'renamed' });
  store.setSetting('k', 'new');
  readScope(store.db, () => {
    store.warmSettings(['k']); // a batch read keeps the file's 'old' for the scope
    assert.equal(store.getTicket(t.id)!.title, 'renamed');
    assert.ok(w.drain(), 'the writes land in the middle of the scope');
    assert.equal(store.getTicket(t.id)!.title, 'renamed', "the scope's kept row, with the write laid over it");
    assert.equal(store.getSetting('k'), 'new');
  });
});

test('every queued write that changes a minion row, a setting or the events table is one the three reads lay over the file', () => {
  // Each write's own code and every Store method it calls, read for SQL that writes those tables.
  // shortcut: a helper called as a plain function (scheduleFirstWeek(this, id)) isn't followed; follow those if one ever writes these tables.
  const store = new Store(':memory:');
  const fn = (space: string, name: string) => {
    const owner: unknown = space ? Reflect.get(store, space) : store;
    const f: unknown = owner && typeof owner === 'object' ? Reflect.get(owner, name) : undefined;
    return typeof f === 'function' ? f : null;
  };
  const reach = (space: string, name: string, seen = new Set<string>()): string => {
    const key = `${space}.${name}`;
    const f = fn(space, name);
    if (seen.has(key) || !f) return '';
    seen.add(key);
    const src = String(f);
    let all = src;
    for (const [, a, b] of src.matchAll(/this\.(\w+)\.(\w+)\(/g)) all += a === 'store' ? reach('', b, seen) : space ? '' : reach(a, b, seen);
    for (const [, a] of src.matchAll(/this\.(\w+)\(/g)) all += reach(space, a, seen);
    return all;
  };
  // A write to the table, or to one whose rows a foreign key's ON DELETE or ON UPDATE carries into it (tickets.person_id).
  const writesTo = (table: string) => {
    const fks = store.db.prepare(`SELECT "table" AS parent, on_delete, on_update FROM pragma_foreign_key_list(?)`).all(table) as { parent: string; on_delete: string; on_update: string }[];
    const acts = (a: string) => a !== 'NO ACTION' && a !== 'RESTRICT';
    const also = fks.flatMap((f) => [...(acts(f.on_delete) ? [`DELETE FROM\\s+${f.parent}`] : []), ...(acts(f.on_update) ? [`UPDATE\\s+${f.parent}`] : [])]);
    return new RegExp([`\\b(UPDATE|INTO|DELETE FROM)\\s+${table}\\b`, ...also.map((a) => `\\b${a}\\b`)].join('|'));
  };
  const tables = { tickets: writesTo('tickets'), settings: writesTo('settings'), cards: writesTo('events'), deliveries: writesTo('deliveries') };
  assert.match('DELETE FROM users WHERE id = ?', tables.tickets, "a person's delete clears person_id on their minions");
  const found: Record<keyof typeof tables, string[]> = { tickets: [], settings: [], cards: [], deliveries: [] };
  for (const name of [...WRITES, ...ASYNC_WRITES]) {
    const [space, method] = name.includes('.') ? name.split('.') : ['', name];
    assert.ok(fn(space, method), `${name} is on the Store`);
    const src = reach(space, method);
    for (const [table, re] of Object.entries(tables) as [keyof typeof tables, RegExp][]) if (re.test(src)) found[table].push(name);
  }
  // The open cards read the minion's status too: updateTicket is theirs for that.
  found.cards.push('updateTicket');
  for (const table of Object.keys(tables) as (keyof typeof tables)[]) {
    assert.deepEqual(found[table].sort(), [...HOT_WRITES[table]].sort(), `the queued writes to ${table}: add a new one to HOT_WRITES in src/hot-reads.ts, with what it changes in sent()`);
  }
  const sent = readFileSync(new URL('../src/hot-reads.ts', import.meta.url), 'utf8');
  for (const name of new Set(Object.values(HOT_WRITES).flat())) assert.match(sent, new RegExp(`case '${name}':`), `sent() notes what ${name} changes`);
});
