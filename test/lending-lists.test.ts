import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { lendsRole, ownerAsked } from '../src/access.ts';
import { mayFetch } from '../src/ci-runner.ts';
import { Store } from '../src/db.ts';
import type { Machine } from '../src/db-rows.ts';

type OldScheme = { id: number; name: string; owner_id: number | null; machine_tools: number };

// The move to one lending list per machine (#438): a database from before it, opened by this code, lends every
// machine to exactly the turns that got it under the old rules, which this file keeps as its oracle.
const dir = mkdtempSync(join(tmpdir(), 'lending-lists-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A database as schema 33 left it: the scheme switch, scoped and unscoped machines, old rows. */
function before33(name: string) {
  const path = join(dir, name);
  const store = new Store(path);
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  // 'Admin on' is id 2, GLOBAL_OWNER: Josh is in neither it nor Citadel, whose members count as admins (#621).
  const off = store.createProject('Admin off', null, cara.id);
  const on = store.createProject('Admin on', null, cara.id);
  const joshOn = store.createProject('Josh on', null, josh.id);
  const joshOff = store.createProject('Josh off', null, josh.id);
  const both = store.createProject('Member on', null, cara.id);
  store.addMember(both.id, josh.id);
  store.addMember(off.id, josh.id);
  for (const p of [off, joshOff]) store.db.prepare('UPDATE projects SET machine_tools = 0 WHERE id = ?').run(p.id);
  // Shared machines had no owner then (Build 10 H1 gives them one: their created_by's person).
  const machine = (n: string, owner: number | null, scoped: number, rows: number[], check: string | null = null) => {
    const m = store.createMachine(n, '', 'Cara', owner ?? cara.id);
    store.db.prepare('UPDATE machines SET owner_id = ?, scoped = ?, last_check = ? WHERE id = ?').run(owner, scoped, check, m.id);
    for (const id of rows) store.db.prepare('INSERT INTO machine_projects (machine_id, project_id) VALUES (?, ?)').run(m.id, id);
  };
  machine('everywhere', null, 0, []);
  machine('everywhere-stale-row', null, 0, [joshOn.id, off.id]); // #62's leftovers, unread while unscoped
  machine('chosen', null, 1, [on.id, off.id, joshOn.id, joshOff.id]);
  machine('chosen-none', null, 1, []);
  const runners = JSON.stringify({ at: 1, results: [], runners: true });
  machine('ci-host', null, 0, [], runners);
  machine('ci-host-stale-row', null, 0, [joshOn.id], runners);
  machine('ci-chosen', null, 1, [on.id, off.id, joshOn.id], runners);
  machine('ci-removed-owner', null, 1, [], runners); // a removed person's runner PC: ownerless, nothing granted
  machine('bad-check', null, 0, [], '{not json');
  machine('joshs', josh.id, 1, []);
  machine('caras', cara.id, 1, [joshOff.id]);
  store.setSetting('schema_version', 33);
  const old = {
    machines: store.listMachines(),
    schemes: store.db.prepare('SELECT * FROM projects').all() as OldScheme[],
    rows: store.db.prepare('SELECT * FROM machine_projects').all() as { machine_id: number; project_id: number }[],
  };
  store.db.close();
  return { path, old, cara, josh };
}

// shortcut: a one-off recovery path; delete this test together with its code once every deployed database (and any backup worth restoring) is past it.
test('opening an older database gives every machine a list that lends it exactly as before (#438)', () => {
  const { path, old, cara, josh } = before33('a.db');
  const store = new Store(path);
  const admin = (p: OldScheme) => !!store.getUser(p.owner_id ?? -1)?.admin;
  const granted = (m: Machine, p: OldScheme) => old.rows.some((r) => r.machine_id === m.id && r.project_id === p.id);
  // The rules before #438: the scheme's switch, then a person's own / a scoped one's rows / every scheme an admin owns.
  const lentBefore = (m: Machine, p: OldScheme, askers: number[]) => !!p.machine_tools && (m.owner_id !== null ? ownerAsked(store, m.owner_id, askers, p.id) : m.scoped ? granted(m, p) : admin(p));
  const fetchedBefore = (m: Machine, p: OldScheme) => (m.owner_id !== null ? store.canSee({ uid: m.owner_id, admin: m.owner_id === cara.id }, p.id) : m.scoped ? granted(m, p) : admin(p));
  let lent = 0;
  for (const was of old.machines) {
    const m = store.getMachine(was.id)!;
    const ci = !!was.last_check?.includes('"runners":true');
    // A CI runner host is left alone: scoped reads the same to an older release. Its CI role, on, is lent to every
    // scheme its owner sees and follows new ones (#2387; Cara, 2026-11-29, on its card: "Every scheme, follow new"); a
    // removed person's PC, with no owner, keeps its empty list.
    assert.equal(m.scoped, ci ? was.scoped : 1, `${m.name} reads the same to an older release`);
    if (ci) assert.deepEqual(store.machineProjects(m.id), m.owner_id === null ? [] : old.schemes.map((p) => p.id), `${m.name}'s CI: every scheme its owner sees`);
    // Every machine has an owner now (Build 10 H1): a shared one its created_by's person.
    assert.equal(m.owner_id, was.owner_id ?? cara.id, `${m.name}'s owner`);
    for (const p of old.schemes) {
      const project = store.getProject(p.id)!;
      for (const askers of [[], [cara.id], [josh.id], [cara.id, josh.id]]) {
        const now = lendsRole(store, m, 'tools', project, askers);
        // The one change: a CI runner host, which offers turns no tools, is no longer lent to them on paper.
        assert.equal(now, !ci && lentBefore(was, p, askers), `${m.name} in ${p.name} for askers ${askers}`);
        lent += Number(now);
      }
      // A person's own machine's token fetch (which follows its owner) reaches the same schemes; a CI runner host with an
      // owner now fetches for every scheme that owner sees (#2387, above), and one with none for no scheme.
      if (ci) assert.equal(mayFetch(store, m, project), m.owner_id !== null && store.canSee({ uid: m.owner_id, admin: m.owner_id === cara.id }, p.id), `${m.name} fetching for ${p.name}`);
      else if (was.owner_id !== null) assert.equal(mayFetch(store, m, project), fetchedBefore(was, p), `${m.name} fetching for ${p.name}`);
    }
  }
  assert.ok(lent > 10, 'the table has lent cases, not only refusals');
  const list = (name: string) => store.machineProjects(store.listMachines().find((m) => m.name === name)!.id).map((id) => store.getProject(id)!.name);
  assert.deepEqual(list('everywhere'), ['Admin on', 'Member on']);
  assert.deepEqual(list('everywhere-stale-row'), ['Admin on', 'Member on'], 'old unread rows are replaced');
  assert.deepEqual(list('chosen'), ['Admin on', 'Josh on'], 'rows for schemes with the switch off got nothing, and go');
  assert.deepEqual(list('chosen-none'), []);
  assert.deepEqual(list('joshs'), ['Josh on', 'Member on'], 'the schemes he is in with the switch on');
  assert.deepEqual(list('caras'), ['Admin on', 'Josh on', 'Member on'], 'an admin is in every scheme');
  store.db.close();
});

// shortcut: a one-off recovery path; delete this test together with its code once every deployed database (and any backup worth restoring) is past it.
test('the move runs once: a later change to a list stays, and a machine an older release unscoped is converted again', () => {
  const { path } = before33('b.db');
  let store = new Store(path);
  const id = (name: string) => store.listMachines().find((m) => m.name === name)!.id;
  store.setMachineProjects(id('everywhere'), []);
  store.setMachineProjects(id('joshs'), []);
  // A rollback: the older release's "Every scheme an admin owns" radio unscopes a shared machine (one with no owner).
  store.db.prepare('UPDATE machines SET scoped = 0, owner_id = NULL WHERE id = ?').run(id('chosen'));
  // A list machine that connects as a runner agent keeps its list for tokens, and widens nothing.
  store.setMachineProjects(id('chosen-none'), [1]);
  store.updateMachine(id('chosen-none'), { last_check: JSON.stringify({ at: 2, results: [], runners: true }) });
  store.db.close();
  store = new Store(path);
  assert.deepEqual(store.machineProjects(id('everywhere')), [], 'a list emptied since stays empty');
  assert.deepEqual(store.machineProjects(id('joshs')), []);
  assert.deepEqual(
    store.machineProjects(id('chosen')).map((p) => store.getProject(p)!.name),
    ['Admin on', 'Member on'],
    'as the older release lent it',
  );
  assert.equal(store.getMachine(id('chosen'))!.scoped, 1);
  assert.equal(store.getMachine(id('chosen'))!.owner_id, store.listUsers().find((u) => u.name === 'Cara')!.id, 'and owned again, every boot (Build 10 H1)');
  const turned = store.getMachine(id('chosen-none'))!;
  assert.deepEqual(
    store
      .listProjects()
      .filter((p) => mayFetch(store, turned, p))
      .map((p) => p.id),
    [1],
  );
  // An older release's runner host comes back from its legacy columns, Tools off as it lent it; Build 10 H6 makes it one PC's row, whose owner can switch Tools on.
  assert.ok(!store.listProjects().some((p) => lendsRole(store, turned, 'tools', p, [1, 2])), 'Tools stays as the older release left it: off');
  assert.equal(turned.last_check, null, 'the runners flag is gone');
  assert.equal(store.getMachine(id('ci-host'))!.scoped, 0, 'a runner host is never converted');
  store.db.close();
});

test('a new database has nothing to move, and a new machine starts lent to no scheme', () => {
  const store = new Store(join(dir, 'c.db'));
  const m = store.createMachine('new', '', 'Cara', store.createUser({ name: 'Cara', login: 'cara', admin: true }).id);
  assert.deepEqual([m.scoped, store.machineProjects(m.id)], [1, []]);
  store.db.close();
});
