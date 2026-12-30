// What each ship changed for people (src/ship-words.ts): the words kept with a finished ship, in a tools/land.sh scheme and a
// pull-request one, and Citadel's failed deployments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import { NotSaved, type App } from '../src/http.ts';
import { keepWords, startLand } from '../src/ship-handoff.ts';
import { parseWords, prMerged, settlePrs, wordsReply } from '../src/ship-words.ts';
import { fake as stand } from './typed.ts';

function world(path: 'citadel' | 'pr-minion') {
  const dir = mkdtempSync(join(tmpdir(), 'ship-words-'));
  const store = new Store(join(dir, 'coordinator.db'));
  const p = store.createProject('Threadspace', null);
  store.setProjectSettings(p.id, { ship_path: path });
  const t = store.createTicket({ project_id: p.id, title: 'x', permission_mode: 'default', created_by: 'Cara' });
  return { store, p, t, rows: () => store.shipWords.of(t.id), [Symbol.dispose]: () => (store.db.close(), rmSync(dir, { recursive: true, force: true })) };
}
const W = { words: 'Stop works while a turn is still starting.', page: 'a minion', steps: ['Press Stop right away.'] };

test('words are tidied and never refused; missing and "nothing" are behind the scenes', () => {
  assert.deepEqual(parseWords({ words: ` ${W.words}\n`, words_page: 'a minion', words_try: ['Press Stop right away.', '', 7, 'b', 'c'] }), { ...W, steps: ['Press Stop right away.', 'b'] });
  assert.equal(parseWords({ words: 'x'.repeat(900) }).words.length, 300);
  for (const words of [undefined, 5, '', 'Nothing.', 'n/a']) assert.deepEqual(parseWords({ words, words_page: 'Home', words_try: ['a'] }), { words: '', page: '', steps: [] }, String(words));
  assert.match(wordsReply({}), /no words.*behind the scenes/);
  assert.match(wordsReply({ words: 'nothing' }), /^It counts as behind the scenes/);
  assert.match(wordsReply({ words: W.words }), /Stop works/);
  assert.match(wordsReply({}, W), /you gave before.*Stop works/);
  assert.match(wordsReply({ words: 'nothing' }, W), /you gave before.*Stop works/, 'a retry of work already on main keeps its words');
});

test('a handed-off ship leaves one row once it lands: its last words, or none', () => {
  using w = world('citadel');
  w.store.shipWords.say(w.t, { ...W, words: 'first try' }, 'ship');
  w.store.shipWords.say(w.t, W, 'ship', 'build/4');
  assert.deepEqual(
    w.rows().map((r) => [r.words, r.finished_at]),
    [[W.words, null]],
    'a refused ship handed off again replaces its words',
  );
  w.store.shipWords.say(w.t, null, 'ship', 'build/4');
  w.store.shipWords.say(w.t, parseWords({ words: 'nothing' }), 'ship', 'build/4');
  assert.deepEqual([w.rows().length, w.rows()[0].words], [1, W.words], 'a hand-off that leaves them out keeps the ones before');
  w.store.shipWords.landed(w.t, 50);
  assert.deepEqual(
    w.rows().map((r) => [r.words, r.page, r.steps, r.into_build, r.finished_at]),
    [[W.words, W.page, W.steps, 'build/4', 50]],
  );
  w.store.shipWords.landed(w.t, 60);
  assert.deepEqual(
    w.rows().map((r) => [r.words, r.finished_at]),
    [
      [W.words, 50],
      ['', 60],
    ],
    'one handed off before there were words',
  );
  w.store.shipWords.merged(w.t, 'citadel', 9);
  assert.equal(w.rows().length, 2, "GitHub calling a landed branch's pull request merged is no second ship");
});

test('in a pull-request scheme the row is finished by the merge, once, with or without words', () => {
  using w = world('pr-minion');
  w.store.shipWords.say(w.t, W, 'pr');
  assert.deepEqual(
    w.rows().map((r) => r.finished_at),
    [null],
    'an open pull request is not a ship',
  );
  w.store.shipWords.merged(w.t, 'pr-minion', 12, null, 70);
  w.store.shipWords.merged(w.t, 'pr-minion', 12, null, 80);
  w.store.shipWords.merged(w.t, 'pr-minion', 13, null, 90);
  assert.deepEqual(
    w.rows().map((r) => [r.words, r.pr, r.finished_at]),
    [
      [W.words, 12, 70],
      ['', 13, 90],
    ],
  );
});

test('a minion that merged its own pull request and closed gets its row; one whose branch has none does not', async () => {
  using w = world('pr-minion');
  let pr: number | null = null;
  const app = stand<App>({ store: w.store, waiters: stand<App['waiters']>({ mergedPr: async () => (pr === null ? null : { number: pr, head: 'a', commit: 'b' }), openPr: async () => false }) });
  w.store.shipWords.say(w.t, W, 'pr');
  pr = 12;
  await settlePrs(app);
  assert.equal(w.rows()[0].finished_at, null, 'an open minion is the GitHub watcher’s');
  w.store.updateTicket(w.t.id, { status: 'closed' });
  pr = null;
  await settlePrs(app, w.t.id);
  assert.equal(w.rows()[0].finished_at, null, 'not merged yet');
  pr = 12;
  await settlePrs(app);
  await settlePrs(app, w.t.id);
  assert.deepEqual(
    w.rows().map((r) => [r.words, r.pr, r.finished_at !== null]),
    [[W.words, 12, true]],
  );
});

test('a merge the GitHub watcher sees, or settlePrs, says which build it went into', async () => {
  using w = world('pr-minion');
  prMerged(w.store, w.t, 'build/4', 5);
  prMerged(w.store, w.t, 'main', 6);
  assert.deepEqual(
    w.rows().map((r) => [r.pr, r.into_build]),
    [
      [5, 'build/4'],
      [6, null],
    ],
  );
  using c = world('citadel');
  prMerged(c.store, c.t, 'main', 7);
  assert.deepEqual(c.rows(), [], 'in a tools/land.sh scheme the ship itself has the row');
});

test('one that closes with its pull request open and gave no words still gets its row once it merges', async () => {
  using w = world('pr-minion');
  let pr: Awaited<ReturnType<App['waiters']['mergedPr']>> = null;
  let open = false;
  const app = stand<App>({ store: w.store, waiters: stand<App['waiters']>({ mergedPr: async () => pr, openPr: async () => open }) });
  w.store.updateTicket(w.t.id, { status: 'closed' });
  await settlePrs(app, w.t.id);
  assert.deepEqual(w.rows(), [], 'no pull request, no ship');
  open = true;
  await settlePrs(app, w.t.id);
  assert.deepEqual(
    w.rows().map((r) => r.finished_at),
    [null],
  );
  pr = { number: 12, head: 'a', commit: 'b', base: 'build/4' };
  await settlePrs(app);
  assert.deepEqual(
    w.rows().map((r) => [r.words, r.pr, r.into_build, r.finished_at !== null]),
    [['', 12, 'build/4', true]],
  );
});

test('a failed deployment of Citadel is one record for all its minions, until a restart comes up', () => {
  using w = world('citadel');
  const other = w.store.createTicket({ project_id: w.p.id, title: 'y', permission_mode: 'default', created_by: 'Cara' });
  const say = (t: typeof other, ok: boolean, text: string, now: number) => w.store.shipWords.deployReported(t, ok, text, now);
  const seen = () => w.store.shipWords.failures(w.p.id).map((f) => [f.head, f.tickets, f.back, f.at, f.fixed_at]);
  const failed = 'Deploy of abc1234 failed: no health. Rolled back to last-good 9999999, which is up and healthy.';
  say(w.t, false, failed, 10);
  say(other, false, `${failed} This restart was for your def5678 and the newer commits up to abc1234.`, 11);
  assert.deepEqual(seen(), [['abc1234', [w.t.id, other.id], true, 10, null]]);
  say(other, true, 'Deployed bbb1234: front end only, no restart.', 12);
  assert.equal(seen()[0][4], null, 'no restart, so the failed code is still not live');
  say(other, true, 'Deployed bbb1234: the server restarted and is healthy.', 13);
  say(w.t, false, 'Deploy of ccc1234 failed: no health, and the rollback to 9999999 did not come up healthy either.', 14);
  say(w.t, false, 'Gave up after 120 min waiting for the turns a restart would cut off to finish, so nothing restarted. The checkout is at ddd1234, but the server still runs 9999999.', 15);
  assert.deepEqual(seen(), [
    ['ddd1234', [w.t.id], true, 15, null],
    ['ccc1234', [w.t.id], false, 14, null],
    ['abc1234', [w.t.id, other.id], true, 10, 13],
  ]);
});

test("the land tool's ship keeps its words when the disk refuses their first save (#3153)", async () => {
  using w = world('citadel');
  const say = w.store.shipWords.say.bind(w.store.shipWords);
  let tries = 0;
  w.store.shipWords.say = (...args) => {
    if (!tries++) throw new NotSaved(503, 'Not saved');
    say(...args);
  };
  const landings = stand<App['landings']>({ look: async () => null, start: async () => ({ output: '', code: null }) });
  const run = await startLand(stand<App>({ store: w.store, landings }), w.t, '/x', {}, [], { words: W.words });
  assert.match(String(run.words), /Stop works/);
  assert.deepEqual(
    w.rows().map((r) => r.words),
    [W.words],
  );
});

test('a refused save leaves the words said before, for a retry that brings none (#3153)', () => {
  using w = world('citadel');
  w.store.shipWords.say(w.t, W, 'ship');
  w.store.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON ship_words BEGIN SELECT RAISE(ABORT, 'refused'); END");
  assert.throws(() => w.store.shipWords.say(w.t, null, 'ship'));
  w.store.db.exec('DROP TRIGGER refuse');
  w.store.shipWords.say(w.t, null, 'ship');
  assert.deepEqual(
    w.rows().map((r) => r.words),
    [W.words],
  );
});

test("a new hand-off leaves an ended ship's words alone until that ship is reported (#3153)", async () => {
  using w = world('citadel');
  w.store.shipWords.say(w.t, W, 'ship', 'build/1');
  let reported = false;
  const landings = stand<App['landings']>({ look: async () => ({ output: '', code: 0 }), hasHandoff: () => !reported });
  const keep = () => keepWords(stand<App>({ store: w.store, landings }), w.store.getTicket(w.t.id)!, null);
  await keep();
  assert.equal(w.rows()[0].into_build, 'build/1');
  reported = true;
  await keep();
  assert.equal(w.rows()[0].into_build, null);
});

test("the next ship's words are kept while the last one, its words finished, still reports (#3153)", async () => {
  using w = world('citadel');
  w.store.shipWords.say(w.t, W, 'ship');
  w.store.shipWords.landed(w.t);
  const landings = stand<App['landings']>({ look: async () => ({ output: '', code: 0 }), hasHandoff: () => true });
  await keepWords(stand<App>({ store: w.store, landings }), w.store.getTicket(w.t.id)!, { ...W, words: 'The next one.' });
  assert.deepEqual(
    w.rows().map((r) => [r.words, r.finished_at !== null]),
    [
      [W.words, true],
      ['The next one.', false],
    ],
  );
});
