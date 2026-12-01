import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { adminOwned, lendsRole, ownerAsked } from '../src/access.ts';
import { ciSchemes, lendsCi, mayFetch } from '../src/ci-runner.ts';
import { type Machine, type Project, Store } from '../src/db.ts';
import { legacyFromRoles, parseLegacyLend, roleCannot, rolesCannot, rolesFromLegacy, sameLend, setupFailed } from '../src/machine-roles.ts';
import { patchRoles } from '../src/routes/machines.ts';

// A machine's roles (Build 7 M1, specs/machine-connections.md section 8): today's rows move over with nothing granted differently.
const dir = mkdtempSync(join(tmpdir(), 'machine-roles-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));

/** The rules before roles (build/7 at 659a81d4a), read from the old columns: what the migration must keep. */
const old = {
  list: (s: Store, id: number) => (s.db.prepare('SELECT project_id FROM machine_projects WHERE machine_id = ?').all(id) as { project_id: number }[]).map((r) => r.project_id),
  runners: (m: Machine) => /"runners":true/.test(m.last_check ?? ''),
  lendsMachine(s: Store, m: Machine, p: Project, askers: number[]) {
    if (old.runners(m) || !old.list(s, m.id).includes(p.id)) return false;
    return m.owner_id === null || ownerAsked(s, m.owner_id, askers, p.id);
  },
  mayFetch(s: Store, m: Machine, p: Project) {
    if (m.owner_id === null) return m.scoped ? old.list(s, m.id).includes(p.id) : adminOwned(s, p);
    const owner = s.getUser(m.owner_id);
    if (!owner || owner.disabled_at || !s.canSee({ uid: owner.id, admin: !!owner.admin }, p.id)) return false;
    return !old.runners(m) || old.list(s, m.id).includes(p.id);
  },
  /** A worker machine takes a scheme's turn (machine-pools.ts refuses): its switch, and lent there to its owner's turn. */
  worker: (s: Store, m: Machine, p: Project) => parseLegacyLend(m.lend)?.worker === true && m.owner_id !== null && old.lendsMachine(s, m, p, [m.owner_id]),
};

/** The live rows on 2026-11-25 (owners, scoped, lend, runner flag, list), plus two shapes no live row has: a worker, and GPU jobs off before ticks. */
const LIVE = [
  { name: 'perigee-godot', owner: null, scoped: 1, lend: null, runners: false, list: [1, 3] },
  { name: 'caras-laptop', owner: null, scoped: 1, lend: null, runners: false, list: [1, 3] },
  { name: 'josh-laptop2', owner: 'josh', scoped: 1, lend: null, runners: false, list: [1, 3, 4] },
  { name: 'cara-desktop-ci-runners', owner: null, scoped: 0, lend: null, runners: true, list: [] },
  { name: 'citadel-test-box', owner: null, scoped: 1, lend: { server: null, workspaces: ['peek-auras', 'claude-coordinator', 'cantrips'] }, runners: false, list: [2, 3, 15] },
  { name: 'josh-desktop', owner: 'josh', scoped: 1, lend: { server: null, workspaces: ['vexavault'] }, runners: false, list: [1, 3, 4] },
  { name: 'cara-desktop-linux', owner: null, scoped: 1, lend: null, runners: true, list: [2, 6, 10, 11] },
  { name: 'dragonbox', owner: 'mike', scoped: 1, lend: { server: 'godot', workspaces: ['spellautocombat'] }, runners: false, list: [13] },
  { name: 'josh-worker', owner: 'josh', scoped: 1, lend: { server: null, workspaces: [], worker: true }, runners: false, list: [1, 4, 13] },
  { name: 'gpu-off-box', owner: 'mike', scoped: 1, lend: { server: null, workspaces: [], before_ticks: true, gpu_off: true }, runners: false, list: [13] },
] as const;

/** Who added each shared (ownerless) live row: Cara, but perigee-godot, which #28's minion added. */
const BY: Record<string, string> = { 'perigee-godot': 'Claude (#28)' };

/** A store with the live rows as an older release left them: no role rows, schema 120. */
function oldStore(file: string) {
  const s = new Store(join(dir, file));
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = s.createUser({ name: 'Josh', login: 'josh' });
  const mike = s.createUser({ name: 'Mike', login: 'mike' });
  const gone = s.createUser({ name: 'Gone', login: 'gone' });
  const projects = Array.from({ length: 15 }, (_, i) => s.createProject(`scheme-${i + 1}`, null, i % 4 === 3 ? josh.id : cara.id));
  for (const n of [1, 3, 13]) s.addMember(projects[n - 1].id, josh.id);
  for (const n of [13, 6]) s.addMember(projects[n - 1].id, mike.id);
  s.updateUser(gone.id, { disabled_at: Date.now() });
  const who = { josh: josh.id, mike: mike.id } as const;
  for (const r of LIVE) {
    const m = s.createMachine(r.name, '', r.owner === null ? (BY[r.name] ?? 'Cara') : r.owner, r.owner === null ? cara.id : who[r.owner]);
    s.db.prepare('UPDATE machines SET owner_id = ?, scoped = ?, lend = ?, last_check = ? WHERE id = ?').run(r.owner === null ? null : who[r.owner], r.scoped, r.lend ? JSON.stringify(r.lend) : null, r.runners ? JSON.stringify({ at: 1, results: [], runners: true }) : null, m.id);
    for (const n of r.list) s.db.prepare('INSERT INTO machine_projects (machine_id, project_id) VALUES (?, ?)').run(m.id, projects[n - 1].id);
  }
  s.db.exec('DELETE FROM machine_roles; DELETE FROM machine_role_projects');
  s.setSetting('schema_version', 120);
  return { s, people: [cara.id, josh.id, mike.id, gone.id], projects };
}

test('the migrations grant every turn, tool and runner token exactly as before, on the live rows', () => {
  const { s: before, people, projects } = oldStore('grants.db');
  // Every grant the old rules give, for every machine, scheme and asker.
  const askers = [[], ...people.map((p) => [p])];
  const grants = (s: Store, rule: 'old' | 'new') =>
    s.listMachines().flatMap((m) =>
      projects.flatMap((p) => [
        ...askers.map((a) => `${m.name} ${p.name} tools ${a}: ${rule === 'old' ? old.lendsMachine(s, m, p, a) : lendsRole(s, m, 'tools', p, a)}`),
        `${m.name} ${p.name} runner token: ${rule === 'old' ? old.mayFetch(s, m, p) : mayFetch(s, m, p)}`,
        `${m.name} ${p.name} turns: ${rule === 'old' ? old.worker(s, m, p) : s.machineRoles(m.id).some((r) => r.role === 'turns' && r.on) && m.owner_id !== null && lendsRole(s, m, 'turns', p, [m.owner_id])}`,
        // Machine jobs go by the GPU jobs role (spec section 3), so GPU jobs off now also stops new machine jobs: no live row has it off.
        `${m.name} ${p.name} machine jobs: ${rule === 'old' ? old.list(s, m.id).includes(p.id) && !parseLegacyLend(m.lend)?.gpu_off : s.roleGrants(m.id, 'gpu', p.id)}`,
      ]),
    );
  const was = grants(before, 'old');
  const lends = before.listMachines().map((m) => parseLegacyLend(m.lend));
  before.db.close();
  const s = new Store(join(dir, 'grants.db'));
  // Every machine has an owner (Build 10 H1): a shared row its created_by's person, still lent to every turn in its
  // schemes. perigee-godot names no person, so it has none and lends nothing (H5 makes it a server tool before this
  // ships). Cara's two PCs that were shared and host no runners now fetch a runner token as any PC of hers does: for
  // every scheme she's in (an admin: all), not only the schemes a role was lent to.
  const byName = (name: string) => s.listMachines().find((m) => m.name === name)!;
  assert.equal(byName('citadel-test-box').owner_id, people[0]);
  assert.equal(byName('caras-laptop').owner_id, people[0]);
  assert.equal(byName('cara-desktop-ci-runners').owner_id, people[0]);
  assert.equal(byName('perigee-godot').owner_id, null);
  assert.deepEqual(
    grants(s, 'new'),
    was.map((g) => {
      if (/^perigee-godot .* (tools|runner token)/.test(g)) return g.replace(/: true$/, ': false');
      if (/^(caras-laptop|citadel-test-box) .* runner token: /.test(g)) return g.replace(/: false$/, ': true');
      // #2387 (Cara, on its card: "Every scheme, follow new"): a CI role that's on is lent to every scheme its owner (an admin) sees.
      if (/^(cara-desktop-ci-runners|cara-desktop-linux) .* runner token: /.test(g)) return g.replace(/: false$/, ': true');
      return g;
    }),
  );
  assert.ok(was.filter((g) => g.endsWith('true')).length > 40, 'the comparison covers real grants, not only refusals');
  for (const [i, m] of s.listMachines().entries()) assert.ok(sameLend(s.machineLend(m.id), lends[i]), `${m.name}: lends what it did`);
  // The roles as the spec maps them.
  const roles = (name: string) => Object.fromEntries(s.machineRoles(s.listMachines().find((m) => m.name === name)!.id).map((r) => [r.role, r.on]));
  assert.deepEqual(roles('cara-desktop-linux'), { tools: false, screen: false, ci: true, turns: false, gpu: true, builds: false });
  assert.deepEqual(roles('josh-worker'), { tools: true, screen: false, ci: false, turns: true, gpu: true, builds: false });
  assert.deepEqual(roles('gpu-off-box'), { tools: true, screen: false, ci: false, turns: false, gpu: false, builds: false });
  assert.ok(Number(s.getSetting('schema_version')) >= 121, 'the roles migration ran'); // later builds add their own numbers
  s.db.close();
});

test('every write keeps the old columns as a rollback reads them, and an older release’s change wins at the next boot', () => {
  const { s: first } = oldStore('rollback.db');
  first.db.close();
  const s = new Store(join(dir, 'rollback.db'));
  const box = s.listMachines().find((m) => m.name === 'josh-desktop')!;
  s.setMachineRole(box.id, 'turns', { on: true, everyScheme: [1, 3] });
  s.setMachineRole(box.id, 'ci', { on: true, projects: [4] });
  let row = s.getMachine(box.id)!;
  assert.deepEqual(parseLegacyLend(row.lend), { server: null, workspaces: ['vexavault'], worker: true });
  assert.deepEqual(old.list(s, box.id), [1, 3, 4], "the old list: every role that's on's schemes");
  // Its owner lent Tools to everyone (Build 10 H1), which the old columns don't hold.
  s.setMachineRole(box.id, 'tools', { caps: { everyone: true } });
  // An older release (a rollback) switches GPU jobs off and takes scheme 4 off the one list.
  s.db.prepare('UPDATE machines SET lend = ? WHERE id = ?').run(JSON.stringify({ server: null, workspaces: ['vexavault'], gpu_off: true }), box.id);
  s.db.prepare('DELETE FROM machine_projects WHERE machine_id = ? AND project_id = 4').run(box.id);
  s.db.close();
  const again = new Store(join(dir, 'rollback.db'));
  row = again.getMachine(box.id)!;
  assert.deepEqual(Object.fromEntries(again.machineRoles(box.id).map((r) => [r.role, r.on ? r.projects : 'off'])), { tools: [1, 3], screen: 'off', ci: 'off', turns: 'off', gpu: 'off', builds: 'off' }, 'its roles are migrated again from what the older release left');
  assert.equal(again.machineRoles(box.id).find((r) => r.role === 'tools')?.caps.everyone, true, 'still lent to everyone');
  // An older release makes it a CI runner host (a runner agent connecting during a rollback): the next boot gives it CI.
  again.db.prepare('UPDATE machines SET last_check = ? WHERE id = ?').run(JSON.stringify({ at: 2, results: [], runners: true }), box.id);
  again.db.close();
  const third = new Store(join(dir, 'rollback.db'));
  assert.deepEqual(Object.fromEntries(third.machineRoles(box.id).map((r) => [r.role, r.on ? r.projects : 'off'])), { tools: 'off', screen: 'off', ci: [1, 3], turns: 'off', gpu: 'off', builds: 'off' });
  assert.equal(mayFetch(third, third.getMachine(box.id)!, third.getProject(3)!), true, 'its tokens go where the older release sent them');
  third.db.close();
  const fourth = new Store(join(dir, 'rollback.db'));
  // A machine the older release added has roles before anything writes them.
  const added = fourth.createMachine('added-later', '', 'Cara', fourth.listUsers()[0].id);
  assert.equal(fourth.machineRoles(added.id).find((r) => r.role === 'tools')?.on, true);
  fourth.db.close();
});

test("the old write paths go into the roles: the one list and a lend; a runner host's flag goes", () => {
  const s = new Store(join(dir, 'writes.db'));
  const josh = s.createUser({ name: 'Josh', login: 'josh' });
  const a = s.createProject('a', null, josh.id);
  const b = s.createProject('b', null, josh.id);
  const m = s.createMachine('pc', '', 'Josh', josh.id);
  s.setMachineProjects(m.id, [a.id]);
  s.updateMachine(m.id, { lend: JSON.stringify({ server: null, workspaces: ['w'], worker: true }) });
  assert.deepEqual(
    s.machineRoles(m.id).find((r) => r.role === 'turns'),
    { role: 'turns', on: true, caps: {}, setup: null, projects: [a.id] },
    'switched on: the one list, as the old column lent it',
  );
  s.setMachineProjects(m.id, [a.id, b.id]);
  assert.deepEqual(
    s
      .machineRoles(m.id)
      .filter((r) => r.on)
      .map((r) => [r.role, r.projects]),
    [
      ['tools', [a.id, b.id]],
      ['turns', [a.id, b.id]],
      ['gpu', [a.id, b.id]],
    ],
  );
  // A runner host's flag (from a release before Build 10 H6) goes at the next boot and changes no role: its CI role is as it was.
  s.db.prepare('UPDATE machines SET last_check = ? WHERE id = ?').run(JSON.stringify({ at: 1, results: [], runners: true }), m.id);
  s.runnerHostRows();
  assert.deepEqual([s.getMachine(m.id)!.last_check, s.machineRoles(m.id).find((r) => r.role === 'ci')], [null, { role: 'ci', on: false, caps: {}, setup: null, projects: [] }]);
  assert.equal(lendsRole(s, s.getMachine(m.id)!, 'tools', a, [josh.id]), true, 'no row is a runner host that lends turns nothing');
  s.db.close();
});

test('the one list saves only its change: one more scheme for Tools leaves CI and GPU jobs their own lists', () => {
  const s = new Store(join(dir, 'one-list-change.db'));
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => s.createProject(n, null, cara.id));
  const m = s.createMachine('pc', '', 'Cara', cara.id);
  s.setMachineRole(m.id, 'tools', { on: true, projects: [a.id] });
  s.setMachineRole(m.id, 'gpu', { on: true, projects: [a.id, b.id] });
  s.setMachineRole(m.id, 'ci', { on: true, projects: [a.id, b.id, c.id] });
  const lists = () =>
    Object.fromEntries(
      s
        .machineRoles(m.id)
        .filter((r) => r.on)
        .map((r) => [r.role, r.projects]),
    );
  // A lend card for d (or a page tab from before roles) saves the whole one list plus d.
  s.setMachineProjects(m.id, [...s.machineProjects(m.id), d.id]);
  assert.deepEqual(lists(), { tools: [a.id, d.id], gpu: [a.id, b.id, d.id], ci: [a.id, b.id, c.id, d.id] }, 'd added to each role, nothing else spread');
  // Taken from b: it comes off every role, and the rest stay as they were.
  s.setMachineProjects(m.id, [a.id, c.id, d.id]);
  assert.deepEqual(lists(), { tools: [a.id, d.id], gpu: [a.id, d.id], ci: [a.id, c.id, d.id] });
  s.db.close();
});

/** The app patchRoles reads, with only what it uses; `calls` hears its told and pump. */
const patchApp = (s: Store, calls: string[] = []) =>
  ({
    store: s,
    machines: { rolesChanged: () => calls.push('told'), endSessionsWhere: () => {}, list: () => [], view: () => ({}), gpuFound: () => false },
    runner: { turnLine: { pump: () => calls.push('pump') } },
    jobs: { drop: () => {} },
    broadcast: () => {},
  }) as unknown as Parameters<typeof patchRoles>[0];

test('PATCH roles: owner and admins only; on with no list is every scheme its owner is in; caps checked', async () => {
  const s = new Store(join(dir, 'patch.db'));
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = s.createUser({ name: 'Josh', login: 'josh' });
  const dana = s.createUser({ name: 'Dana', login: 'dana' });
  const mine = s.createProject('josh-scheme', null, josh.id);
  s.createProject('Citadel', null, cara.id); // id 2, Citadel's: its members see every scheme
  const shared = s.createProject('shared', null, cara.id);
  s.addMember(shared.id, josh.id);
  const other = s.createProject('other', null, cara.id);
  const m = s.createMachine('josh-pc', '', 'Josh', josh.id);
  const calls: string[] = [];
  const app = patchApp(s, calls);
  const as = (u: { id: number; admin?: number | boolean }) => ({ uid: u.id, admin: !!u.admin }) as Parameters<typeof patchRoles>[1];
  await assert.rejects(patchRoles(app, as(dana), m, { role: 'turns', on: true }), /No such machine/);
  await assert.rejects(patchRoles(app, as(josh), m, { role: 'wifi', on: true }), /role must be one of/);
  await assert.rejects(patchRoles(app, as(cara), m, { role: 'turns', on: true }), /Only its owner can switch Minion turns on/);
  const removing = { removing: () => true };
  await assert.rejects(patchRoles({ ...app, machineCopies: removing } as unknown as typeof app, as(josh), m, { role: 'turns', on: true }), /being removed/);
  const on = await patchRoles(app, as(josh), m, { role: 'turns', on: true });
  assert.deepEqual(on.roles.find((r) => r.role === 'turns')?.projects, [mine.id, shared.id], "every scheme he's in, not one he isn't");
  assert.deepEqual(calls, ['told', 'pump']);
  await assert.rejects(patchRoles(app, as(josh), m, { role: 'ci', on: true, projects: [other.id] }), /projects must be a list/);
  await assert.rejects(patchRoles(app, as(josh), m, { role: 'ci', caps: { threads: -1 } }), /whole number/);
  await assert.rejects(patchRoles(app, as(josh), m, { role: 'tools', caps: { ticks: null } }), /caps can only set/);
  const ci = await patchRoles(app, as(josh), m, { role: 'ci', on: true, projects: [shared.id], caps: { threads: 2 } });
  assert.deepEqual(
    ci.roles.find((r) => r.role === 'ci'),
    { role: 'ci', on: true, caps: { threads: 2 }, setup: null, projects: [shared.id], name: 'CI runners' },
  );
  await assert.rejects(patchRoles(app, as(cara), m, { role: 'ci', caps: { threads: 4 } }), /Only its owner can set its caps/);
  // For my schemes (Build 10 H1): only its owner lends a role to every turn there, never Minion turns, and takes it back.
  await assert.rejects(patchRoles(app, as(josh), m, { role: 'tools', everyone: 'yes' }), /everyone must be true or false/);
  await assert.rejects(patchRoles(app, as(josh), m, { role: 'turns', everyone: true }), /can't be lent to everyone/);
  await assert.rejects(patchRoles(app, as(cara), m, { role: 'tools', everyone: true }), /Only its owner can lend it to everyone/);
  const lent = await patchRoles(app, as(josh), m, { role: 'tools', everyone: true });
  assert.equal(lent.roles.find((r) => r.role === 'tools')?.caps.everyone, true);
  assert.equal(lent.roles.find((r) => r.role === 'gpu')?.caps.everyone, undefined, 'one role at a time');
  const taken = await patchRoles(app, as(josh), m, { role: 'tools', everyone: false });
  assert.equal(taken.roles.find((r) => r.role === 'tools')?.caps.everyone, undefined);
  // Off and on again: its list stays.
  await patchRoles(app, as(cara), m, { role: 'ci', on: false });
  const back = await patchRoles(app, as(josh), m, { role: 'ci', on: true });
  assert.deepEqual(back.roles.find((r) => r.role === 'ci')?.projects, [shared.id]);
  // The Builds role (H1) starts off, and round-trips through machine_roles: on, every scheme he's in, its threads cap.
  assert.deepEqual(
    s.machineRoles(m.id).find((r) => r.role === 'builds'),
    { role: 'builds', on: false, caps: {}, setup: null, projects: [] },
  );
  const builds = await patchRoles(app, as(josh), m, { role: 'builds', on: true, caps: { threads: 6 } });
  assert.deepEqual(
    builds.roles.find((r) => r.role === 'builds'),
    { role: 'builds', on: true, caps: { threads: 6, every_scheme: true }, setup: null, projects: [mine.id, shared.id], name: 'Builds' },
  );
  s.db.close();
  const again = new Store(join(dir, 'patch.db'));
  assert.deepEqual(
    again.machineRoles(m.id).find((r) => r.role === 'builds'),
    { role: 'builds', on: true, caps: { threads: 6, every_scheme: true }, setup: null, projects: [mine.id, shared.id] },
  );
  again.db.close();
});

test('each role decides alone: Tools for sessions, GPU jobs for machine jobs, CI for runner tokens', async () => {
  const s = new Store(join(dir, 'per-role.db'));
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const a = s.createProject('a', null, cara.id);
  const b = s.createProject('b', null, cara.id);
  const box = s.createMachine('box', '', 'Cara', cara.id);
  s.setMachineProjects(box.id, [a.id, b.id]);
  let ended: (id: number) => boolean = () => false;
  let dropped: (j: { state: string; project_id: number }) => boolean = () => false;
  const app = {
    store: s,
    machines: { rolesChanged: () => {}, endSessionsWhere: (_: number, gone: typeof ended) => (ended = gone), list: () => [], view: () => ({}), gpuFound: () => false },
    runner: { turnLine: { pump: () => {} } },
    jobs: { drop: (_: number, __: string, gone: typeof dropped) => (dropped = gone) },
    broadcast: () => {},
  } as unknown as Parameters<typeof patchRoles>[0];
  // Tools taken off b: b's sessions end and it can't open one again, but GPU jobs still lend it machine jobs.
  await patchRoles(app, { uid: cara.id, admin: true } as Parameters<typeof patchRoles>[1], box, { role: 'tools', projects: [a.id] });
  assert.equal(ended(b.id), true);
  assert.equal(ended(a.id), false);
  assert.equal(dropped({ state: 'queued', project_id: b.id }), false);
  assert.equal(lendsRole(s, s.getMachine(box.id)!, 'tools', b), false);
  assert.equal(s.roleGrants(box.id, 'gpu', b.id), true);
  // GPU jobs taken off b: its queued machine jobs leave the line.
  await patchRoles(app, { uid: cara.id, admin: true } as Parameters<typeof patchRoles>[1], box, { role: 'gpu', projects: [a.id] });
  assert.equal(dropped({ state: 'queued', project_id: b.id }), true);
  // CI: a runner host fetches for the schemes on its CI list only while CI is on (machines.scoped is read no more,
  // Build 10 H1: the owner backfill lists an unscoped one's schemes).
  const ci = s.createMachine('ci-box', '', 'Cara', cara.id);
  // A runner host's row from before, as the boot step leaves it (Build 10 H6): CI on, lent where its owner picks.
  s.setMachineRole(ci.id, 'ci', { on: true, projects: [], setup: { runner_agent: true } });
  s.db.prepare('UPDATE machines SET scoped = 0 WHERE id = ?').run(ci.id);
  assert.equal(mayFetch(s, s.getMachine(ci.id)!, a), false, 'not on its CI list');
  s.setMachineRole(ci.id, 'ci', { projects: [a.id] });
  assert.equal(mayFetch(s, s.getMachine(ci.id)!, a), true);
  s.setMachineRole(ci.id, 'ci', { on: false });
  assert.equal(mayFetch(s, s.getMachine(ci.id)!, a), false, 'CI switched off');
  // A machine that isn't a runner host yet, with CI on: its CI list decides.
  s.setMachineRole(box.id, 'ci', { on: true, projects: [a.id] });
  assert.equal(mayFetch(s, s.getMachine(box.id)!, a), true);
  assert.equal(mayFetch(s, s.getMachine(box.id)!, b), false);
  s.db.close();
});

test("a CI runner host's row from before becomes one PC's row at boot, its CI role and schemes as they were (Build 10 H6)", () => {
  const s = new Store(join(dir, 'runner-hosts.db'));
  const cara = s.createUser({ name: 'Cara', login: 'cara' });
  const a = s.createProject('a', null, cara.id);
  const host = s.createMachine('cara-desktop-ci-runners', '', 'Cara', cara.id);
  const pc = s.createMachine('josh-desktop', '', 'Cara', cara.id);
  s.db.prepare('UPDATE machines SET last_check = ? WHERE id = ?').run(JSON.stringify({ at: 1, results: [], runners: true, host: 'DESK', os: 'linux' }), host.id);
  s.writeMachineRoles(host.id, (roles) => roles.map((r) => (r.role === 'ci' ? { ...r, on: true, projects: [a.id], setup: { runner_host: true, run: { id: 'x' } } } : r)));
  const before = s.machineRoles(pc.id);
  s.runnerHostRows();
  assert.equal(s.getMachine(host.id)!.last_check, null, 'the runners flag goes');
  assert.deepEqual(
    s.machineRoles(host.id).find((r) => r.role === 'ci'),
    { role: 'ci', on: true, caps: {}, setup: { run: { id: 'x' }, runner_agent: true }, projects: [a.id] },
  );
  assert.deepEqual(s.machineRoles(pc.id), before, 'a row that never was one is left alone');
  s.runnerHostRows();
  assert.deepEqual(s.machineRoles(host.id).find((r) => r.role === 'ci')?.setup, { run: { id: 'x' }, runner_agent: true }, 'again: nothing changes');
});

test('rolesFromLegacy and legacyFromRoles round-trip every lend shape', () => {
  for (const lend of [null, { server: null, workspaces: [] }, { server: 'godot', workspaces: ['a', 'b'] }, { server: null, workspaces: [], before_ticks: true, gpu_off: true }, { server: 'x', workspaces: ['a'], worker: true, gpu_off: true }]) {
    const back = legacyFromRoles(rolesFromLegacy({ lend: lend && JSON.stringify(lend), last_check: null }, [3, 1]));
    assert.ok(sameLend(back.lend, lend as never), JSON.stringify(lend));
    assert.deepEqual(back.projects, [1, 3]);
  }
});

// Capabilities decide the roles (One kind of machine H2): what the agent reported rules a role out, with why.
test("a PC's report rules out what it can't do, with why; no report rules out nothing", async () => {
  const mac = { os: 'macos' as const, os_name: 'macOS 14.5', gpu: null };
  assert.deepEqual(Object.keys(rolesCannot(mac)).sort(), ['builds', 'ci', 'gpu', 'screen', 'turns']);
  assert.equal(roleCannot(mac, 'screen'), 'Windows only, and this computer runs macOS 14.5.');
  const linux = { os: 'linux' as const, os_name: 'Ubuntu 24.04', gpu: null };
  assert.deepEqual(rolesCannot(linux), { screen: 'Windows only, and this computer runs Ubuntu 24.04.', gpu: 'No GPU found on this PC.' });
  assert.equal(roleCannot(linux, 'gpu', true), null, "its jobs block's GPU outranks a report that found none");
  assert.deepEqual(rolesCannot({ os: 'windows', gpu: 'RTX 4080' }), {});
  assert.deepEqual(rolesCannot(null), {}, 'an agent from before reports nothing: nothing is ruled out');
  // The roles PATCH refuses to switch on what the report rules out, and still switches it off.
  const s = new Store(join(dir, 'cannot.db'));
  const josh = s.createUser({ name: 'Josh', login: 'josh' });
  const m = s.createMachine('josh-mac', '', 'Josh', josh.id);
  s.updateMachine(m.id, { report: JSON.stringify({ host: 'mac', os: 'macos', os_name: 'macOS 14.5', threads: 8, memory_gb: 16, agent: 5 }) });
  const app = patchApp(s);
  const as = { uid: josh.id, admin: false } as Parameters<typeof patchRoles>[1];
  await assert.rejects(patchRoles(app, as, s.getMachine(m.id)!, { role: 'ci', on: true }), /CI runners can't go on for josh-mac: CI runners need Windows or Linux/);
  const tools = await patchRoles(app, as, s.getMachine(m.id)!, { role: 'tools', on: true });
  assert.equal(tools.roles.find((r) => r.role === 'tools')?.on, true);
  s.db.close();
});

// Cara, 2026-11-29: "We should not try to send jobs to a machine that has failed setup for the job, even if it has the box checked".
test('a role whose Set up failed gets no work with its box ticked; a CI line about one scheme keeps off only that scheme', () => {
  const s = new Store(join(dir, 'failed-setup.db'));
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const peek = s.createProject('Peek Auras', null, cara.id);
  const spam = s.createProject('FuckSpamTexts', null, cara.id);
  const box = s.createMachine('citadel-test-vm-2', '', 'Cara', cara.id);
  const run = (ok: boolean | null, steps: { text: string; state: string; scheme?: number }[] = [], more = {}) => ({ run: { ok, steps, ...more } });
  for (const role of ['ci', 'gpu', 'screen'] as const) s.setMachineRole(box.id, role, { on: true, projects: [peek.id, spam.id] });
  const m = () => s.getMachine(box.id)!;
  assert.equal(lendsCi(s, m(), peek), true, 'never set up: it may');
  s.setMachineRole(box.id, 'gpu', { setup: run(false, [{ text: 'No NVIDIA GPU answered (nvidia-smi)', state: 'fail' }]) });
  assert.equal(s.roleGrants(box.id, 'gpu', peek.id), false);
  assert.equal(s.roleTicked(box.id, 'gpu', peek.id), true, 'its box still: what ends work already there reads that');
  s.setMachineRole(box.id, 'gpu', { setup: run(false, [], { interrupted: true }) });
  assert.equal(s.roleGrants(box.id, 'gpu', peek.id), true, 'a restart cut it short: not a failure');
  s.setMachineRole(box.id, 'gpu', { setup: run(true) });
  assert.equal(s.roleGrants(box.id, 'gpu', peek.id), true);
  // One scheme's repo can't take a runner: only its jobs stay off, by its id or, for a run before lines carried one, its name.
  const peekOk = { text: 'Peek Auras: no runner here yet; one registers by itself when its CI first asks', state: 'ok', scheme: peek.id };
  for (const spamLine of [
    { text: "FuckSpamTexts: Josh's GitHub login isn't an admin", state: 'fail', scheme: spam.id },
    { text: "FuckSpamTexts: Josh's GitHub login isn't an admin", state: 'fail' },
  ]) {
    s.setMachineRole(box.id, 'ci', { setup: run(false, [{ text: 'The Windows runner agent answers a job', state: 'ok' }, peekOk, spamLine]) });
    assert.equal(lendsCi(s, m(), peek), true);
    assert.equal(lendsCi(s, m(), spam), false);
  }
  // A failed line about the PC itself, or a failed run with no failed line (it went offline), keeps every scheme's off.
  s.setMachineRole(box.id, 'ci', { setup: run(false, [{ text: 'The Windows runner agent answers a job: it failed', state: 'fail' }, peekOk]) });
  assert.equal(lendsCi(s, m(), peek), false);
  s.setMachineRole(box.id, 'ci', { setup: run(false, [peekOk]) });
  assert.equal(lendsCi(s, m(), peek), false);
  // The pool's desktop jobs read the screen's (server.ts session): no scheme of its own.
  assert.equal(
    setupFailed({ role: 'screen', setup: run(false, [{ text: 'Notepad opens', state: 'fail' }]) }, 0, () => new Map()),
    true,
  );
  assert.equal(
    setupFailed({ role: 'screen', setup: run(null) }, 0, () => new Map()),
    false,
    'still running',
  );
  s.db.close();
});

// #2587: the pool's machine list ran lendsCi for every machine and scheme, up to 3 times a look, and held the server for up to a second.
test('the schemes a PC lends CI to are read with its roles once and the scheme names once, however many schemes there are', () => {
  const s = new Store(join(dir, 'ci-schemes.db'));
  const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
  const schemes = Array.from({ length: 10 }, (_, i) => s.createProject(`Scheme ${i}`, null, cara.id));
  const boxes = Array.from({ length: 5 }, (_, i) => s.createMachine(`box-${i}`, '', 'Cara', cara.id));
  const failed = { run: { ok: false, steps: [{ text: 'Scheme 3: no runner', state: 'fail', scheme: schemes[3].id }] } };
  for (const b of boxes) s.setMachineRole(b.id, 'ci', { on: true, projects: schemes.map((p) => p.id), setup: failed });
  let reads = 0;
  let lists = 0;
  const [roles, list] = [s.machineRoles.bind(s), s.listProjects.bind(s)];
  s.machineRoles = (id: number) => (reads++, roles(id));
  s.listProjects = () => (lists++, list());
  const all = s.listProjects();
  lists = 0;
  for (const b of boxes) {
    const got = ciSchemes(s, s.getMachine(b.id)!, all);
    assert.deepEqual(
      got,
      schemes.filter((p) => p.id !== schemes[3].id).map((p) => p.id),
      'a failed line keeps only its scheme off',
    );
    assert.deepEqual(
      got,
      all.filter((p) => lendsCi(s, s.getMachine(b.id)!, p)).map((p) => p.id),
      'the same answer as lendsCi',
    );
  }
  reads = 0;
  lists = 0;
  for (const b of boxes) ciSchemes(s, s.getMachine(b.id)!, all);
  assert.equal(reads, boxes.length, 'one roles read per machine');
  assert.equal(lists, 0, 'the names come from the schemes it was given');
  s.setMachineRole(boxes[0].id, 'ci', { on: false });
  assert.deepEqual(ciSchemes(s, s.getMachine(boxes[0].id)!, all), []);
});
