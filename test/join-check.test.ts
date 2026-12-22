// The join checklist (#2802): only the lines a scheme needs, ticking from what the server knows, and an owner-only
// blocker shown to the owner while the member is told who they wait on.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store, type User } from '../src/db.ts';
import { joinAct, joinLeft, joinStart, joinView, type JoinDeps } from '../src/join-check.ts';

const root = mkdtempSync(join(tmpdir(), 'join-check-'));
const store = new Store(join(root, 'coordinator.db'));
after(() => {
  store.db.close();
  rmSync(root, { recursive: true, force: true });
});

const owner = store.createUser({ name: 'Own', login: 'own' });
const repo = store.createProject('Repo', 'https://github.com/o/r', owner.id);
const bare = store.createProject('Bare', null, owner.id);
const linked = new Set<number>([owner.id]);
let limited = false;
let repos: string[] = [];
let apps: Awaited<ReturnType<NonNullable<JoinDeps['desktop']>['feeds']['apps']>> = [];
const deps: JoinDeps = {
  store,
  github: {
    configured: true,
    login: (uid) => (linked.has(uid) ? { login: `gh${uid}`, failed: false } : null),
    token: (u: User) => (linked.has(u.id) ? { secret: `s${u.id}`, login: `gh${u.id}`, limited } : null),
    reach: async () => repos,
    installUrl: 'https://github.com/apps/c/installations/new',
  },
  repoAccess: { sync: async () => {} },
  desktop: { feeds: { apps: async () => apps } },
};

async function member(name: string, project = repo) {
  const u = store.createUser({ name, login: name.toLowerCase() });
  store.addMember(project.id, u.id);
  await joinStart(deps, project, store.getUser(u.id)!);
  return u;
}
const invite = (u: User, state: 'added' | 'invited' | 'failed', error: string | null = null) => store.putRepoCollaborator({ project_id: repo.id, user_id: u.id, slug: 'o/r', login: `gh${u.id}`, state, invitation_id: null, error });

test('a scheme with a repo: link GitHub, accept the invite, then it ticks and the panel goes', async () => {
  const u = await member('Ann');
  let v = await joinView(deps, repo, u);
  assert.deepEqual(
    v?.lines.map((l) => [l.key, l.done, l.button]),
    [['github', false, 'Link GitHub']],
  );
  assert.equal(joinLeft(store, repo.id, u.id), 1);
  linked.add(u.id);
  invite(u, 'invited');
  v = await joinView(deps, repo, u);
  assert.equal(v?.lines[0].button, 'Accept the invite');
  invite(u, 'added');
  v = await joinView(deps, repo, u);
  assert.equal(v?.done, true);
  assert.equal(v?.lines[0].done, true);
  assert.equal(await joinView(deps, repo, u), null, 'gone once said');
  joinAct(deps, repo.id, u.id, { open: true });
  assert.ok(await joinView(deps, repo, u), 'a member opens it again');
});

test('a scheme without a repo or desktop app shows no lines', async () => {
  const u = await member('Bob', bare);
  assert.deepEqual(await joinView(deps, bare, u), { lines: [], waiting: [], done: true });
});

test('a desktop app adds download and PC lines; downloading and a connected PC tick them', async () => {
  apps = [{ app: 'peek', title: 'Peek', current: 1, builds: [] }];
  const u = await member('Cat', bare);
  let v = await joinView(deps, bare, u);
  assert.deepEqual(
    v?.lines.map((l) => l.key),
    ['app:peek', 'pc'],
  );
  joinAct(deps, bare.id, u.id, { got: 'peek' });
  const m = store.createMachine('catpc', '', 'Cat', u.id);
  store.updateMachine(m.id, { last_seen_at: 1 });
  v = await joinView(deps, bare, u);
  assert.equal(v?.done, true);
  apps = [];
});

test('only the owner can fix it: the owner gets the fix, the member is told who they wait on', async () => {
  const u = await member('Dee');
  linked.add(u.id);
  invite(u, 'failed', 'GitHub said no (422)');
  const v = await joinView(deps, repo, u);
  assert.equal(v!.lines[0].waits, 'Own');
  assert.equal(v!.lines[0].href, undefined);
  const o = await joinView(deps, repo, owner);
  assert.deepEqual(o?.lines, [], 'the owner was never added, so has no lines of their own');
  assert.equal(o?.waiting[0].href, 'https://github.com/o/r/settings/access');
  joinAct(deps, repo.id, owner.id, { dismiss: true });
  assert.equal(await joinView(deps, repo, owner), null);
  await member('Eve');
  assert.ok(await joinView(deps, repo, owner), 'someone new brings the list back');
});

test("a limited link without the app on the repo is the owner's to install", async () => {
  const u = await member('Fay');
  linked.add(u.id);
  invite(u, 'added');
  limited = true;
  repos = ['other/repo'];
  const v = await joinView(deps, repo, u);
  assert.equal(v?.done, false);
  assert.equal(v!.lines[0].waits, 'Own');
  assert.match(v!.lines[0].sub, /isn't installed/);
});

test('an old repo, a silent GitHub and an owner without the app never read as done', async () => {
  limited = false;
  const u = await member('Gus');
  linked.add(u.id);
  store.putRepoCollaborator({ project_id: repo.id, user_id: u.id, slug: 'o/old', login: `gh${u.id}`, state: 'added', invitation_id: null, error: null });
  assert.equal((await joinView(deps, repo, u))?.lines[0].done, false);
  invite(u, 'added');
  limited = true;
  const unsure = { ...deps, github: { ...deps.github, reach: async () => null, token: () => ({ secret: 'silent', login: 'x', limited: true }) } };
  assert.equal((await joinView(unsure, repo, u))?.done, false);
  assert.equal(joinLeft(store, repo.id, u.id), 1, 'the count follows the last look');
  joinAct(deps, repo.id, owner.id, { open: true });
  repos = [];
  const mine = await joinView({ ...deps, github: { ...deps.github, token: () => ({ secret: 'own-no-app', login: 'o', limited: true }) } }, repo, owner);
  assert.equal(mine?.lines[0].button, 'Install the app');
  limited = false;
});

test('reopening a finished checklist leaves it for the chat to say', async () => {
  const u = await member('Hal', bare);
  joinAct(deps, bare.id, u.id, { open: true });
  assert.equal((await joinView(deps, bare, u, false))?.done, true);
  assert.equal((await joinView(deps, bare, u))?.done, true);
  assert.equal(await joinView(deps, bare, u), null);
});
