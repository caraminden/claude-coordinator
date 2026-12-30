import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Contraptions } from '../src/contraptions.ts';
import { Store } from '../src/db.ts';
import { DOWN_SENDER, DownAlerts } from '../src/down-alerts.ts';
import { watchState, type WatchState } from '../src/watchdog-state.ts';
import { tempRoot } from './helpers.ts';

// What the watchdog calls down is one Mandate alert, for every admin and the app's owner, cleared once all is back (#3098).
const tmp = tempRoot('down-alerts-');
after(() => tmp.teardown());

test('one item for all that is down, ringing for something new, quiet when it was pushed already, cleared when all is back', async () => {
  const store = new Store(join(tmp.dir, 'coordinator.db'));
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  store.createUser({ name: 'Rachel', login: 'rachel', admin: true }); // no Mandate
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const amy = store.createUser({ name: 'Amy', login: 'amy' });
  const scheme = store.createProject('Peek things', null, josh.id);
  const c = new Contraptions(store, 's'.repeat(40), join(tmp.dir, 'keys'));
  const add = (name: string, title: string, port: number, home_scheme: number | null) => c.register({ name, title, port, icon: '/icon.svg', home_scheme, open_paths: '[]', default_model: 'haiku', turn_cap: 200 });
  const mandate = add('mandate', 'Mandate', 9101, null);
  add('peek', 'Peek', 9102, scheme.id);
  for (const u of [cara, josh, amy]) store.setContraptionUser(mandate.id, u.id, true, cara.id);

  let state: WatchState | null = {};
  let missed = '';
  let calls: string[] = [];
  const alerts = new DownAlerts(store, {
    state: async () => state,
    mandate: async (from, person, key, title, quiet) => (assert.deepEqual([from, key], [DOWN_SENDER, 'down.open']), calls.push(`${person.name}: ${title ?? 'cleared'}${quiet ? ' (quiet)' : ''}`), person.name !== missed),
  });
  const tick = async () => ((calls = []), await alerts.tick(), calls);
  const entry = (title: string, why: string, more = {}) => ({ title, why, since: 0, alerted: true, ...more });
  const [backup, peek] = [entry('Nightly backup', 'Peek has nothing to copy'), entry('Peek', 'failed')];
  const both = '2 things are down. Nightly backup: Peek has nothing to copy; Peek is down: failed.';

  state = { backup, citadel: entry('Citadel', 'x'), 'app:mandate': entry('Mandate', 'x', { alerted: false }) };
  assert.deepEqual(await tick(), ['Cara: Nightly backup: Peek has nothing to copy.'], 'not Citadel, which is up to say so, nor one not called down yet');
  assert.deepEqual(await tick(), []);

  missed = 'Josh';
  state = { backup, 'app:peek': peek };
  assert.deepEqual(await tick(), ['Cara: cleared', `Cara: ${both}`, 'Josh: Peek is down: failed.'], 'something new rings, all in one item; an owner hears about their own');
  missed = '';
  assert.deepEqual(await tick(), ['Josh: Peek is down: failed.'], 'only who Mandate missed');

  state = null;
  assert.deepEqual(await tick(), [], 'no rounds lately says nothing about what is back');

  missed = 'Josh';
  state = { 'app:peek': peek };
  assert.deepEqual(await tick(), ['Cara: Peek is down: failed.'], 'one is back: the words change in place');
  state = {};
  assert.deepEqual(await tick(), ['Cara: cleared', 'Josh: cleared']);
  missed = '';
  assert.deepEqual(await tick(), ['Josh: cleared'], 'a clear Mandate missed is tried again');

  const long = entry('Nightly backup', 'x'.repeat(600));
  state = { backup: long, a: peek };
  await tick();
  state = { backup: long, b: peek };
  assert.deepEqual(
    (await tick()).map((c) => c.slice(0, 26)),
    ['Cara: cleared', 'Cara: 2 things are down. N'],
    'something new past where the words are cut rings too',
  );
  state = {};
  await tick();

  state = { 'app:peek': { ...peek, pushed: [cara.id] } };
  assert.deepEqual(await tick(), ['Cara: Peek is down: failed. (quiet)', 'Josh: Peek is down: failed.'], "rings only for who the watchdog's own push missed");
  state = { 'app:peek': { ...peek, why: 'timeout', pushed: [cara.id] } };
  assert.deepEqual(await tick(), ['Cara: Peek is down: timeout. (quiet)', 'Josh: Peek is down: timeout.']);
});

test("the system watchdog's state counts while it is fresh, then the account's own, then nothing", async () => {
  mkdirSync(join(tmp.dir, 'state'));
  const [system, own] = ['system.json', 'own.json'].map((f) => join(tmp.dir, 'state', f));
  assert.equal(await watchState([system, own]), null);
  writeFileSync(own, '{"backup":{}}');
  writeFileSync(system, '{}');
  assert.deepEqual(await watchState([system, own]), {});
  const old = new Date(Date.now() - 6 * 60_000);
  utimesSync(system, old, old);
  assert.deepEqual(await watchState([system, own]), { backup: {} });
  utimesSync(own, old, old);
  assert.equal(await watchState([system, own]), null);
});
