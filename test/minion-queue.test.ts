import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MinionQueue, migrateQueues, queueKey } from '../src/minion-queue.ts';
import type { QueuedMessage } from '../src/runner.ts';
import { turnAsk } from '../src/turn-launch.ts';

// The one queue (#1378) over a plain map, the settings table's shape.
function mapStore(init: Record<string, unknown> = {}) {
  const m = new Map<string, string>(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    m,
    getSetting: <T>(k: string) => (m.has(k) ? (JSON.parse(m.get(k)!) as T) : null),
    setSetting: (k: string, v: unknown) => void m.set(k, JSON.stringify(v)),
    deleteSetting: (k: string) => void m.delete(k),
    settingsWithPrefix: <T>(p: string) =>
      [...m.keys()]
        .filter((k) => k.startsWith(p))
        .sort()
        .map((key) => ({ key, value: JSON.parse(m.get(key)!) as T })),
  };
}
const msg = (text: string, id?: number): QueuedMessage => ({ author: 'Cara', text, images: [], ...(id ? { id } : {}) });
const texts = (l: QueuedMessage[] | undefined) => (l ?? []).map((m) => m.text);

test('a taken batch stays in the record until its turn is done; a start that bails gives it back, ahead of what came since', () => {
  const s = mapStore();
  const q = new MinionQueue(s);
  q.put(1, msg('a'));
  q.hold(1, msg('mail'), 5);
  assert.deepEqual(texts(q.take(1)), ['a', 'mail'], 'queued first, then held mail');
  assert.deepEqual(texts(s.getSetting<{ taken: QueuedMessage[] }>(queueKey(1))!.taken), ['a', 'mail'], 'durable while the turn runs');
  assert.equal(s.getSetting<{ coldAt?: number }>(queueKey(1))!.coldAt, undefined, 'the cold hold ends with the take');
  q.put(1, msg('b'));
  q.giveBack(1);
  assert.deepEqual(texts(q.msgs(1)), ['a', 'mail', 'b']);
  q.take(1);
  q.giveBack(1, true);
  assert.deepEqual([texts(q.msgs(1)), texts(q.heldMail(1))], [[], ['a', 'mail', 'b']], 'as held mail, it starts no turn');
  q.take(1);
  q.done(1);
  assert.equal(s.m.size, 0, 'an empty record is deleted');
});

test('a batch given back to run again wakes nobody, across restarts and starts that bail; what is put after it does (#1958)', () => {
  const s = mapStore();
  const q = new MinionQueue(s);
  q.put(1, msg('brief'));
  assert.equal(q.wakes(1), true);
  q.take(1);
  q.giveBack(1, false, true);
  assert.equal(new MinionQueue(s).wakes(1), false, 'the next server knows too');
  q.take(1);
  q.giveBack(1);
  assert.equal(q.wakes(1), false, 'its rerun never started');
  q.hold(1, msg('mail'));
  assert.equal(q.wakes(1), false, 'held mail wakes nobody');
  q.put(1, msg('wake'));
  assert.equal(q.wakes(1), true);
  q.take(1);
  q.giveBack(1);
  assert.equal(q.wakes(1), true, "a wake's start that bailed still owes the wake");
});

test("a resume's take keeps the cut-off turn's batch beside its own, and returns only what is new", () => {
  const q = new MinionQueue(mapStore());
  q.put(1, msg('cut off'));
  q.take(1);
  q.owe(1, { resumes: 1 });
  q.put(1, msg('since'));
  assert.deepEqual(texts(q.take(1)), ['since']);
  assert.deepEqual(texts(q.get(1).taken), ['cut off', 'since']);
  assert.deepEqual(q.owed(1), { resumes: 1 }, 'the debt stays until its turn is saved (launchTurn pays it)');
});

test('steers: the unsent ones join the queue at the turn end; a stop drops queue, steers and debt but keeps held mail', () => {
  const s = mapStore();
  const q = new MinionQueue(s);
  q.steered(1, { end: 10, msg: msg('sent') });
  q.steered(1, { end: 20, msg: msg('late') });
  q.endSteers(1, [msg('late')]);
  assert.deepEqual([texts(q.msgs(1)), q.steers(1)], [['late'], []]);
  q.hold(1, msg('parked'));
  q.owe(1, { resumes: 2 });
  q.steered(1, { end: 30, msg: msg('x') });
  assert.deepEqual(texts(q.drop(1)), ['late']);
  assert.deepEqual(q.get(1), { held: [msg('parked')] });
});

test('remove takes back one queued message; refuse empties the queue but keeps held mail; clear empties all and says what was left', () => {
  const s = mapStore();
  const q = new MinionQueue(s);
  q.put(1, msg('a', 11));
  q.put(1, msg('b', 12));
  assert.equal(q.remove(1, 11), true);
  assert.equal(q.remove(1, 11), false);
  q.hold(1, msg('old mail'));
  q.put(1, msg('c'));
  assert.deepEqual(texts(q.clear(1, true)), ['b', 'c'], "a boot keeps a closed minion's held mail");
  assert.deepEqual(q.get(1), { held: [msg('old mail')] });
  q.put(1, msg('d'));
  q.refuse(1);
  assert.deepEqual([texts(q.msgs(1)), texts(q.heldMail(1))], [[], ['old mail']]);
  assert.deepEqual(texts(q.clear(1)), ['old mail', 'd']);
  assert.equal(s.m.size, 0);
});

test('a refused message wakes nothing, goes with the next take behind what woke it, and survives a start that bails, a stop and a boot', () => {
  const s = mapStore();
  const q = new MinionQueue(s);
  q.put(1, msg('late', 11));
  q.put(1, { ...msg('the answer', 12), card: 'c1' });
  q.refuse(1);
  q.keepRefused(1, msg('at once', 13));
  q.put(1, msg('before it', 12));
  q.refuse(1);
  assert.deepEqual([q.size(1), q.wakes(1), texts(q.peek(1)), q.release(1)], [0, false, [], 0]);
  assert.deepEqual(texts(q.refused(1)), ['late', 'before it', 'at once'], "a card's answer goes: a later turn must not get its pass");
  q.drop(1);
  q.put(1, msg('go'));
  assert.deepEqual(texts(q.take(1)), ['go', 'late', 'before it', 'at once']);
  q.giveBack(1, true);
  assert.deepEqual([texts(q.heldMail(1)), texts(q.refused(1))], [['go'], ['late', 'before it', 'at once']]);
  q.clear(1, true);
  assert.deepEqual(texts(q.refused(1)), ['late', 'before it', 'at once'], "a boot keeps a closed minion's");
  assert.equal(q.remove(1, 13), true);
  assert.deepEqual(texts(q.dropWhere(1, (m) => m.text !== 'go')), ['late', 'before it']);
  assert.deepEqual(texts(q.clear(1)), ['go']);
  assert.equal(s.m.size, 0);
});

test('a refused message never adds a person to a turn, and one whose turn never began is refused again (#3092)', () => {
  const q = new MinionQueue(mapStore());
  const by = (text: string, asker: number | null) => ({ ...msg(text), asker });
  q.keepRefused(1, by('of 1', 1));
  q.keepRefused(1, by('of 2', 2));
  q.keepRefused(1, by('of nobody', null));
  q.put(1, by('wake', null));
  const paidBy = (person: number) => (m: QueuedMessage) => m.asker === person;
  assert.deepEqual(texts(q.take(1, paidBy(1))), ['wake', 'of 1', 'of nobody'], "with the payer's own turn");
  assert.deepEqual(texts(q.refused(1)), ['of 2']);
  // Back in the queue it could pick who pays for the wake.
  assert.deepEqual(texts(q.giveBack(1, false, true)), ['wake']);
  assert.deepEqual([texts(q.msgs(1)), texts(q.refused(1))], [['wake'], ['of 1', 'of nobody', 'of 2']]);
  q.hold(1, by('mail of 2', 2));
  assert.deepEqual(texts(q.take(1, paidBy(3))), ['wake', 'mail of 2', 'of nobody', 'of 2'], 'one whose person the turn answers already');
  assert.deepEqual(texts(q.refused(1)), ['of 1']);
});

test('a refused message sent again goes, unless it carried something the new one may lack', () => {
  const q = new MinionQueue(mapStore());
  const image = { name: 'image.png', path: '/tmp/a.png', mediaType: 'image/png' };
  q.keepRefused(1, msg('do it', 1));
  q.keepRefused(1, { ...msg('do it', 2), author: 'Josh' });
  q.keepRefused(1, { ...msg('look', 3), images: [image] });
  assert.deepEqual(texts(q.sentAgain(1, msg('do it', 4))), ['do it']);
  assert.deepEqual(
    q.refused(1).map((m) => m.id),
    [2, 3],
    "only its author's own",
  );
  assert.deepEqual(q.sentAgain(1, msg('look', 6)), []);
  assert.deepEqual(
    q.refused(1).map((m) => m.id),
    [2, 3],
  );
});

test("held mail: the cold clock runs from the first one, a release puts it behind what is queued, a disabled person's goes with its clock", () => {
  const s = mapStore();
  const q = new MinionQueue(s);
  q.hold(1, msg('first mail'), 5);
  q.hold(1, msg('second mail'), 9);
  assert.equal(q.get(1).coldAt, 5, 'later mail never puts the cap off');
  q.put(1, msg('queued'));
  assert.equal(q.release(1), 2);
  assert.deepEqual(q.get(1), { msgs: [msg('queued'), msg('first mail'), msg('second mail')] });
  q.take(1);
  q.done(1);
  q.put(1, { ...msg('theirs'), author: 'Gone' });
  q.hold(1, { ...msg('their mail'), author: 'Gone' }, 5);
  assert.deepEqual(texts(q.dropWhere(1, (m) => m.author === 'Gone')), ['theirs', 'their mail']);
  assert.equal(s.m.size, 0, 'nothing of theirs is left to run later, nor a clock for mail that is gone');
});

// shortcut: a one-off recovery path; delete this test together with its code once every deployed database (and any backup worth restoring) is past it.
test('migration folds every old store into one record each, keeps each message once, and leaves the rest of the rows alone', () => {
  const late = { end: 9, msg: msg('steered') };
  const s = mapStore({
    'waiting:1': [msg('q1', 1), msg('q2', 2)],
    'resume-owed:1': { resumes: 1, killTries: 1, queued: [msg('q1', 1), msg('q2', 2)] },
    'mail:1': [msg('mail', 3)],
    'cold:1': 77,
    'turn:2': { resumes: 0, dir: '/x', queued: [msg('t', 4)], steered: [late] },
    'turn:3': { resumes: 0, dir: '/y' },
    'net-resumes': [{ ticket: 2, tries: 1, queued: [msg('net', 5)] }],
    'limit-resumes': [
      { ticket: 4, at: 1, tries: 1, queued: [msg('limit', 6)] },
      { ticket: 5, at: 1, tries: 1 },
    ],
    'mail:7': [msg('closed minion', 7)],
    'context:1': 1000,
  });
  assert.equal(migrateQueues(s), 4);
  assert.deepEqual(s.getSetting(queueKey(1)), { msgs: [msg('q1', 1), msg('q2', 2)], held: [msg('mail', 3)], coldAt: 77, owed: { resumes: 1, killTries: 1 } });
  assert.deepEqual(s.getSetting(queueKey(2)), { msgs: [msg('net', 5), msg('t', 4)], steered: [late] }, "a network wait's messages had left the queue: they go first");
  assert.deepEqual(s.getSetting(queueKey(4)), { msgs: [msg('limit', 6)] });
  assert.deepEqual(s.getSetting(queueKey(7)), { held: [msg('closed minion', 7)] });
  assert.deepEqual(s.getSetting('turn:2'), { resumes: 0, dir: '/x' });
  assert.deepEqual(s.getSetting('turn:3'), { resumes: 0, dir: '/y' }, 'untouched');
  assert.deepEqual(s.getSetting('net-resumes'), [{ ticket: 2, tries: 1 }]);
  assert.deepEqual(s.getSetting('limit-resumes'), [
    { ticket: 4, at: 1, tries: 1 },
    { ticket: 5, at: 1, tries: 1 },
  ]);
  for (const k of ['waiting:1', 'resume-owed:1', 'mail:1', 'cold:1', 'mail:7']) assert.equal(s.getSetting(k), null, k);
  assert.equal(s.getSetting('context:1'), 1000);
  const after = JSON.stringify([...s.m]);
  assert.equal(migrateQueues(s), 0, 'the second boot finds nothing to move');
  assert.equal(JSON.stringify([...s.m]), after);
});

// shortcut: a one-off recovery path; delete this test together with its code once every deployed database (and any backup worth restoring) is past it.
test('a migration cut off after its new rows were written runs again without doubling a message', () => {
  const s = mapStore({ 'waiting:1': [msg('a', 1)], 'mail:1': [msg('m', 2)] });
  const del = s.deleteSetting;
  s.deleteSetting = () => {
    throw new Error('cut');
  };
  assert.throws(() => migrateQueues(s));
  s.deleteSetting = del;
  migrateQueues(s);
  assert.deepEqual(s.getSetting(queueKey(1)), { msgs: [msg('a', 1)], held: [msg('m', 2)] });
  assert.equal(s.m.size, 1);
});

test("a cut-off turn's message lends a turn someone else starts nothing of its sender's: whose ask it is, their secrets and their word come from what started it", () => {
  const ids: Record<string, number> = { Cara: 1, Josh: 2 };
  const ask = (batch: QueuedMessage[], person: number) => turnAsk({ batch, resumed: false, keepalive: false, before: null, relay: undefined, person, personOf: (author) => ids[author] ?? null, isAdmin: () => true });
  const unheard = () => {
    const q = new MinionQueue(mapStore());
    q.put(1, { ...msg('mine'), typed: true, own: true });
    q.take(1);
    q.giveBack(1, true, true);
    return q;
  };
  const alone = unheard().take(1);
  assert.equal(ask(alone, 1).secretPerson, 1, 'run again by itself, it is still her own');
  assert.equal(alone[0].typed, true);

  const relayed = unheard();
  relayed.put(1, { author: 'Minion #7', text: 'a relay', images: [], from: 7, asker: 2 });
  const batch = relayed.take(1);
  assert.deepEqual(texts(batch), ['a relay', 'mine'], 'what started the turn is first, so it picks who pays');
  assert.deepEqual(ask(batch, 1), { asker: 2, askers: [2], secretPerson: null, from: 7 });
  assert.ok(!batch.some((m) => m.typed));

  relayed.giveBack(1, false, true);
  assert.deepEqual(texts(relayed.msgs(1)), ['a relay', 'mine'], 'and still, once a restart gives both back');

  const delivered = unheard();
  delivered.hold(1, { author: 'Minion #7', text: 'held mail', images: [], from: 7, asker: 2 }, 5);
  assert.deepEqual(texts(delivered.heldMail(1)), ['held mail', 'mine']);
  delivered.release(1, true);
  assert.equal(ask(delivered.take(1), 1).secretPerson, null, 'nor when held mail beside it is let through');

  const other = unheard();
  other.put(1, { author: 'Josh', text: 'and mine', images: [], typed: true, own: true });
  assert.deepEqual(ask(other.take(1), 2), { asker: 2, askers: [2], secretPerson: 2, from: undefined });
});
