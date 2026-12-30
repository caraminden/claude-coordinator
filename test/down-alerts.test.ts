import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Contraptions } from '../src/contraptions.ts';
import { Store } from '../src/db.ts';
import { DownAlerts } from '../src/down-alerts.ts';
import { watchState, type WatchState } from '../src/watchdog-state.ts';
import { tempRoot } from './helpers.ts';

// What the watchdog calls down is one Mandate alert each, for every admin and the app's owner, cleared once it is back (#3098).
const tmp = tempRoot('down-alerts-');
after(() => tmp.teardown());

test('one item for each thing down, retried for who Mandate missed, quiet when it was pushed already, cleared when it is back', async () => {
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
  let missed = 'Josh';
  let calls: [string, string, string, string | null, boolean][] = [];
  const alerts = new DownAlerts(store, {
    state: async () => state,
    own: () => ({ id: 99, name: 'Citadel' }),
    mandate: async (from, person, key, title, quiet) => (calls.push([from.name, person.name, key, title, !!quiet]), person.name !== missed),
  });
  const tick = async () => ((calls = []), await alerts.tick(), calls);
  const entry = (title: string, why: string, more = {}) => ({ title, why, since: 0, alerted: true, ...more });

  state = { backup: entry('Nightly backup', 'Peek has nothing to copy'), 'app:peek': entry('Peek', 'failed'), citadel: entry('Citadel', 'x'), 'app:mandate': entry('Mandate', 'x', { alerted: false }) };
  assert.deepEqual(await tick(), [
    ['Citadel', 'Cara', 'down.backup', 'Nightly backup: Peek has nothing to copy.', false],
    ['Peek things', 'Cara', 'down.app:peek', 'Peek is down: failed.', false],
    ['Peek things', 'Josh', 'down.app:peek', 'Peek is down: failed.', false],
  ]);
  missed = '';
  assert.deepEqual(await tick(), [['Peek things', 'Josh', 'down.app:peek', 'Peek is down: failed.', false]], 'only who it missed');
  assert.deepEqual(await tick(), []);

  state = null;
  assert.deepEqual(await tick(), [], 'no rounds lately says nothing about what is back');

  missed = 'Josh';
  state = { phones: entry('Down alerts to phones', 'broken', { pushed: true }) };
  assert.deepEqual(await tick(), [
    ['Citadel', 'Cara', 'down.phones', 'Down alerts to phones: broken.', true],
    ['Citadel', 'Cara', 'down.backup', null, false],
    ['Peek things', 'Cara', 'down.app:peek', null, false],
    ['Peek things', 'Josh', 'down.app:peek', null, false],
  ]);
  missed = '';
  assert.deepEqual(await tick(), [['Peek things', 'Josh', 'down.app:peek', null, false]], 'a clear Mandate missed is tried again');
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
