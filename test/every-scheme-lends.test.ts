// A machine role lent to every scheme stays lent to every scheme (#2387; Cara, 2026-11-29: "things should scale more when
// more are connected"): it is saved as "every scheme", a scheme made or joined later is added to it, and unticking one
// makes it a fixed list, which never widens by itself.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import type { Role } from '../src/machine-roles.ts';

const root = mkdtempSync(join(tmpdir(), 'every-scheme-lends-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir

let n = 0;
function world() {
  const store = new Store(join(root, `${++n}.db`));
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  // Scheme 2 is Citadel's (GLOBAL_OWNER), whose members see every scheme; Delve and Peek are others (every-scheme skill, section 3).
  store.createProject('Mandate', null, cara.id);
  store.createProject('Citadel', null, cara.id);
  const delve = store.createProject('Delve', null, josh.id);
  const peek = store.createProject('Peek', null, josh.id);
  const role = (m: number, r: Role) => store.machineRoles(m).find((x) => x.role === r)!;
  const sees = (uid: number) =>
    store
      .listProjects()
      .filter((p) => store.canSee({ uid, admin: !!store.getUser(uid)?.admin }, p.id))
      .map((p) => p.id);
  return { store, cara, josh, delve, peek, role, sees };
}

test('switching a role on with nothing ticked saves it as every scheme, not a fixed list', () => {
  const w = world();
  const m = w.store.createMachine('josh-desktop', 'h', 'Josh', w.josh.id);
  w.store.setMachineRole(m.id, 'builds', { on: true, everyScheme: w.sees(w.josh.id) });
  assert.equal(w.role(m.id, 'builds').caps.every_scheme, true);
  assert.deepEqual(w.role(m.id, 'builds').projects, [w.delve.id, w.peek.id]);
});

test('a scheme made later, or one its owner joins, is added to every role lent to every scheme, whatever the role', () => {
  const w = world();
  const m = w.store.createMachine('josh-desktop', 'h', 'Josh', w.josh.id);
  for (const r of ['turns', 'builds', 'ci'] as const) w.store.setMachineRole(m.id, r, { on: true, everyScheme: w.sees(w.josh.id) });
  const own = w.store.createProject('Josh Own', null, w.josh.id);
  const later = w.store.createProject('Later', null, w.cara.id);
  assert.ok(!w.role(m.id, 'turns').projects.includes(later.id), "a scheme Josh isn't in isn't his to lend to");
  w.store.addMember(later.id, w.josh.id);
  for (const r of ['turns', 'builds', 'ci'] as const) assert.deepEqual(w.role(m.id, r).projects, [w.delve.id, w.peek.id, own.id, later.id], r);
  // An admin sees every scheme, so their every-scheme role gets one someone else makes too.
  const desk = w.store.createMachine('cara-desktop', 'h', 'Cara', w.cara.id);
  w.store.setMachineRole(desk.id, 'turns', { on: true, everyScheme: w.sees(w.cara.id) });
  const another = w.store.createProject('Another', null, w.josh.id);
  assert.ok(w.role(desk.id, 'turns').projects.includes(another.id));
  // Joining Citadel's scheme shows every scheme, so every one of them is added, not only Citadel's.
  const box = w.store.createMachine('josh-laptop', 'h', 'Josh', w.josh.id);
  w.store.setMachineRole(box.id, 'builds', { on: true, everyScheme: w.sees(w.josh.id) });
  w.store.addMember(2, w.josh.id);
  assert.deepEqual(
    w.role(box.id, 'builds').projects,
    w.store
      .listProjects()
      .map((p) => p.id)
      .sort((a, b) => a - b),
  );
});

test('unticking one scheme makes the list fixed: a later scheme is not added to it', () => {
  const w = world();
  const m = w.store.createMachine('josh-desktop', 'h', 'Josh', w.josh.id);
  w.store.setMachineRole(m.id, 'ci', { on: true, everyScheme: w.sees(w.josh.id) });
  w.store.setMachineRole(m.id, 'ci', { projects: [w.delve.id], everyScheme: w.sees(w.josh.id) });
  assert.equal(w.role(m.id, 'ci').caps.every_scheme, undefined);
  w.store.createProject('Josh Own', null, w.josh.id);
  assert.deepEqual(w.role(m.id, 'ci').projects, [w.delve.id], 'a hand-picked CI list is never widened');
  // Ticking every scheme it can see again makes it every scheme again.
  w.store.setMachineRole(m.id, 'ci', { projects: w.sees(w.josh.id), everyScheme: w.sees(w.josh.id) });
  assert.equal(w.role(m.id, 'ci').caps.every_scheme, true);
  // The one list (an old lend card) dropping a scheme fixes it too.
  w.store.setMachineProjects(m.id, [w.delve.id]);
  assert.equal(w.role(m.id, 'ci').caps.every_scheme, undefined);
});

test('lends saved before #2387: every CI role on gets every scheme and follows new ones; any other list stays as it was', () => {
  const path = join(root, 'old.db');
  const first = new Store(path);
  const cara = first.createUser({ name: 'Cara', login: 'cara', admin: true });
  const mike = first.createUser({ name: 'Mike', login: 'mike' });
  first.createProject('Mandate', null, cara.id);
  first.createProject('Citadel', null, cara.id);
  const a = first.createProject('A', null, mike.id);
  const b = first.createProject('B', null, cara.id);
  const full = first.createMachine('caras-laptop', 'h', 'Cara', cara.id);
  const part = first.createMachine('cara-desktop', 'h', 'Cara', cara.id);
  const mikes = first.createMachine('dragonbox', 'h', 'Mike', mike.id);
  const fixed = (m: number, role: Role, projects: number[]) => first.setMachineRole(m, role, { on: true, projects });
  const all = first.listProjects().map((p) => p.id);
  fixed(full.id, 'ci', all);
  fixed(full.id, 'screen', all);
  fixed(part.id, 'ci', [a.id]);
  fixed(mikes.id, 'screen', [a.id]);
  // As an older release left them: no mark, and the schema version from before.
  first.db.prepare('UPDATE machine_roles SET caps = ?').run('{}');
  first.setSetting('schema_version', 132);
  first.db.close();
  const s = new Store(path);
  const caps = (m: number, role: Role) => s.machineRoles(m).find((r) => r.role === role)!.caps;
  assert.equal(caps(full.id, 'ci').every_scheme, true, "today's CI joins new schemes: one lent to all of them keeps doing so");
  assert.equal(caps(full.id, 'screen').every_scheme, undefined, 'other roles never followed: left as their owner left them');
  assert.equal(caps(part.id, 'ci').every_scheme, true, 'Cara, on the card: any CI role on gets every scheme and follows');
  assert.equal(caps(mikes.id, 'screen').every_scheme, undefined);
  const c = s.createProject('C', null, mike.id);
  assert.ok(
    s
      .machineRoles(full.id)
      .find((r) => r.role === 'ci')!
      .projects.includes(c.id),
  );
  assert.ok(
    s
      .machineRoles(part.id)
      .find((r) => r.role === 'ci')!
      .projects.includes(c.id),
  );
  assert.deepEqual(s.machineRoles(mikes.id).find((r) => r.role === 'screen')!.projects, [a.id]);
  s.db.close();
});

test('a lend an older release narrowed keeps its mark through a rollback, and the next boot makes it a fixed list instead of widening it', () => {
  const w = world();
  const m = w.store.createMachine('josh-desktop', 'h', 'Josh', w.josh.id);
  w.store.setMachineRole(m.id, 'builds', { on: true, everyScheme: w.sees(w.josh.id) });
  // An older release takes Peek off: its write keeps caps as they were and knows nothing of the mark.
  w.store.writeMachineRoles(m.id, (roles) => roles.map((r) => (r.role === 'builds' ? { ...r, projects: [w.delve.id] } : r)));
  const path = w.store.db.location()!;
  w.store.db.close();
  const s = new Store(path);
  const builds = () => s.machineRoles(m.id).find((r) => r.role === 'builds')!;
  assert.equal(builds().caps.every_scheme, undefined);
  s.createProject('Josh Own', null, w.josh.id);
  assert.deepEqual(builds().projects, [w.delve.id], 'never widened back');
  s.db.close();
});

test("a scheme someone joins or makes later is lent their PCs' CI lent to every scheme; a hand-picked list stays as it is", () => {
  const store = new Store(':memory:');
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const delve = store.createProject('Delve', 'https://github.com/caraminden/delve.git', cara.id);
  store.addMember(delve.id, josh.id);
  const pc = (name: string, owner: number, lent: number[]) => {
    const m = store.createMachine(name, `h-${name}`, 'Cara', owner);
    store.writeMachineRoles(m.id, (roles) => roles.map((r) => (r.role === 'ci' ? { ...r, on: true, projects: lent, setup: { runner_agent: true } } : r)));
    return store.getMachine(m.id)!;
  };
  const every = (m: { id: number }) => store.writeMachineRoles(m.id, (roles) => roles.map((r) => (r.role === 'ci' ? { ...r, caps: { ...r.caps, every_scheme: true } } : r)));
  const m = pc('josh-desktop', josh.id, [delve.id]);
  every(m);
  const picked = pc('josh-laptop2', josh.id, [delve.id]);
  const off = store.createMachine('josh-laptop', 'h', 'Josh', josh.id);
  const later = store.createProject('Later', null, cara.id);
  store.addMember(later.id, josh.id);
  const own = store.createProject('Josh Own', null, josh.id);
  const ci = (id: number) => store.machineRoles(id).find((r) => r.role === 'ci')!;
  assert.deepEqual(ci(m.id).projects, [delve.id, later.id, own.id]);
  assert.deepEqual(ci(picked.id).projects, [delve.id], 'a hand-picked list is never widened (#2387)');
  // An admin sees every scheme, so their CI PC, lent to all they saw when it connected, gets a scheme someone else makes too.
  const admins = pc('cara-desktop', cara.id, [delve.id, later.id, own.id]);
  every(admins);
  const another = store.createProject('Another', null, josh.id);
  assert.deepEqual(ci(admins.id).projects, [delve.id, later.id, own.id, another.id]);
  assert.deepEqual(ci(off.id).projects, [], 'a PC with CI off is left alone');
});

// Build 11 P7 (#2426): the retired runner rules' saved rows go at boot, and a CI role keeps only the owner's limit.
test("a boot drops the retired runner rules' settings rows and a CI role's runners cap, keeping its threads and every other row", () => {
  const w = world();
  const m = w.store.createMachine('cara-desktop', 'h', 'Cara', w.cara.id);
  // An older release's CI role: a runners cap beside the owner's threads limit (a variable, as such a row was never typed so).
  const old = { runners: 3, threads: 6 };
  w.store.writeMachineRoles(m.id, (roles) => roles.map((r) => (r.role === 'ci' ? { ...r, on: true, caps: { ...r.caps, ...old } } : r.role === 'turns' ? { ...r, caps: { workers: 2 } } : r)));
  for (const key of ['runner-cap', 'runner-cap-main', 'ci-hold', 'ci-hold-noted', `ci_pool:${w.delve.id}`, `ci_park:${w.delve.id}`, `ci_auto_card:${w.peek.id}`, 'ci-health:2', 'ci_pooling']) w.store.setSetting(key, { x: 1 });
  const path = w.store.db.location()!;
  w.store.db.close();
  const s = new Store(path);
  for (const key of ['runner-cap', 'runner-cap-main', 'ci-hold', 'ci-hold-noted', `ci_pool:${w.delve.id}`, `ci_park:${w.delve.id}`, `ci_auto_card:${w.peek.id}`]) assert.equal(s.getSetting(key), null, key);
  assert.deepEqual([s.getSetting('ci-health:2'), s.getSetting('ci_pooling')], [{ x: 1 }, { x: 1 }], 'other rows stay, one whose name only starts alike too');
  const caps = (r: Role) => s.machineRoles(m.id).find((x) => x.role === r)!.caps;
  assert.equal('runners' in caps('ci'), false);
  assert.equal(caps('ci').threads, 6);
  assert.deepEqual(caps('turns'), { workers: 2 });
  s.db.close();
});
