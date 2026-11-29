// What a machine may know of a scheme's CI (#320): the repo and label a runner slot works for, found by scheme (names), who may
// act for a scheme, the clear errors when it can't, and the owner-login GitHub calls that remain (list, one-job config, remove by
// id). GitHub is faked; nothing here reaches it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findScheme, runnerLabel, RunnerTokens } from '../src/ci-runner.ts';
import { Credentials } from '../src/credentials.ts';
import { Store } from '../src/db.ts';
import { GithubLink } from '../src/github-link.ts';

/** A GitHub that lists and removes runners for repos whose admin holds the token, answering with `scopes`. */
function fakeGithub(tokens: Record<string, string>, admins: Record<string, string>) {
  const calls: string[] = [];
  const opts = { scopes: 'repo, workflow', down: false };
  /** The runners every faked repo lists. */
  const runners: { id: number; name: string; status: string; busy: boolean; labels: { name: string }[] }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace('https://api.github.com', '');
    calls.push(`${init?.method ?? 'GET'} ${path}`);
    if (opts.down) throw new Error('fetch failed');
    const me = tokens[String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace('Bearer ', '')];
    const headers = { 'X-OAuth-Scopes': opts.scopes };
    if (!me) return Response.json({ message: 'Bad credentials' }, { status: 401, headers });
    const m = /^\/repos\/([^/]+\/[^/]+)\/actions\/runners(?:\/(\d+)|\?per_page=(\d+))$/.exec(path);
    const method = init?.method ?? 'GET';
    if (!m || method !== (m[3] ? 'GET' : 'DELETE')) return Response.json({ message: 'unfaked' }, { status: 500 });
    if (!opts.scopes.includes('repo')) return Response.json({ message: 'Resource not accessible by integration' }, { status: 403, headers });
    if (admins[m[1]] !== me) return Response.json({ message: 'Not Found' }, { status: 404, headers });
    if (m[3]) return Response.json({ total_count: runners.length, runners: runners.slice(0, Number(m[3])) }, { headers });
    const at = runners.findIndex((r) => r.id === Number(m[2]));
    if (at < 0) return Response.json({ message: 'Not Found' }, { status: 404, headers });
    if (runners[at].busy) return Response.json({ message: 'Runner is currently running a job and cannot be deleted.' }, { status: 422, headers });
    runners.splice(at, 1);
    return new Response(null, { status: 204, headers });
  }) as typeof globalThis.fetch;
  return { fetch, calls, opts, runners };
}

function world(live = true) {
  const store = new Store(':memory:');
  const creds = new Credentials(store, 'secret');
  const link = new GithubLink(store, creds, 'client', 'shh');
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const olive = store.createUser({ name: 'Olive', login: 'olive' });
  const scheme = store.createProject('Peek Auras', 'https://github.com/caraminden/peek-auras.git', cara.id);
  const bare = store.createProject('No Repo', null, cara.id);
  store.addMember(scheme.id, josh.id);
  const gh = fakeGithub({ gho_cara: 'caraminden' }, { 'caraminden/peek-auras': 'caraminden' });
  creds.put(cara.id, 'github', 'gho_cara', { login: 'caraminden', id: 1, name: null });
  const tokens = new RunnerTokens(store, link, live, gh.fetch);
  const machine = (name: string, owner: number) => store.createMachine(name, 'x', 'Cara', owner);
  return { store, creds, cara, josh, olive, scheme, bare, gh, tokens, machine };
}

const runner = (id: number, name: string, ...labels: string[]) => ({ id, name, status: 'online', busy: false, labels: ['self-hosted', 'Windows', ...labels].map((l) => ({ name: l })) });

test('labels and scheme lookup follow the scheme name', () => {
  assert.equal(runnerLabel('Delve'), 'delve-ci');
  assert.equal(runnerLabel('Peek Auras'), 'peek-auras-ci');
  const w = world();
  for (const ref of ['Peek Auras', 'peek auras', 'peek-auras', 'peek-auras-ci', w.scheme.id, String(w.scheme.id)]) {
    assert.equal(findScheme(w.store, ref)?.id, w.scheme.id, String(ref));
  }
  assert.equal(findScheme(w.store, 'nope'), undefined);
  assert.equal(runnerLabel('日本'), '');
  w.store.createProject('peek-auras', null, w.cara.id);
  assert.throws(() => findScheme(w.store, 'peek-auras-ci'), { status: 409, message: /more than one scheme/ });
  assert.equal(findScheme(w.store, { id: 1 }), undefined);
});

test("a member's machine gets the scheme's repo and label, without asking GitHub", () => {
  const w = world();
  const got = w.tokens.names(w.machine('josh-pc', w.josh.id), 'Peek Auras');
  assert.deepEqual(got, { scheme: 'Peek Auras', repo: 'caraminden/peek-auras', label: 'peek-auras-ci' });
  assert.doesNotMatch(JSON.stringify(got), /gho_|caraminden"/, "the answer never carries the owner's token or login field");
  assert.equal(w.gh.calls.length, 0);
});

test('only machines whose person is in the scheme may ask, and one with no owner never', () => {
  const w = world();
  // Olive isn't in Peek Auras: her machine is told there's no such scheme.
  assert.throws(() => w.tokens.names(w.machine('olive-pc', w.olive.id), 'Peek Auras'), { status: 404 });
  // An admin's own machine reaches every scheme, whatever its list of schemes says.
  assert.equal(w.tokens.names(w.machine('cara-pc', w.cara.id), w.scheme.id).label, 'peek-auras-ci');
  // A row with no owner (one the owner backfill could name no one for, Build 10 H1) reaches nothing, listed or not.
  const vault = w.machine('vault', w.cara.id);
  w.store.db.prepare('UPDATE machines SET owner_id = NULL WHERE id = ?').run(vault.id);
  w.store.setMachineProjects(vault.id, [w.scheme.id]);
  assert.throws(() => w.tokens.names(w.store.getMachine(vault.id)!, 'Peek Auras'), { status: 404 });
  // A disabled person's machine reaches nothing.
  w.store.updateUser(w.josh.id, { disabled_at: Date.now() });
  assert.throws(() => w.tokens.names(w.machine('josh-pc', w.josh.id), 'Peek Auras'), { status: 404 });
  assert.equal(w.gh.calls.length, 0);
});

test('clear errors: no repo, no owner login', () => {
  const w = world();
  const pc = w.machine('cara-pc', w.cara.id);
  assert.throws(() => w.tokens.names(pc, 'No Repo'), { status: 409, message: /No Repo has no GitHub repo/ });
  w.creds.remove(w.cara.id, 'github');
  assert.throws(() => w.tokens.names(pc, 'Peek Auras'), { status: 409, message: /Cara \(who owns Peek Auras\) hasn't linked a working GitHub/ });
  assert.equal(w.gh.calls.length, 0);
});

test("clear errors from GitHub when listing a repo's runners: no admin, a missing scope, a dead link, GitHub down", async () => {
  const w = world();
  w.store.setProjectUpstream(w.scheme.id, 'https://github.com/someone-else/peek-auras.git', null);
  await assert.rejects(w.tokens.listed(w.store.getProject(w.scheme.id)!), { status: 502, message: /Cara's GitHub login isn't an admin of someone-else\/peek-auras.*needs admin/ });
  w.store.setProjectUpstream(w.scheme.id, 'https://github.com/caraminden/peek-auras.git', null);
  w.gh.opts.scopes = 'read:user';
  await assert.rejects(w.tokens.listed(w.store.getProject(w.scheme.id)!), { status: 502, message: /lacks the repo permission/ });
  w.gh.opts.scopes = 'repo';
  w.gh.opts.down = true;
  await assert.rejects(w.tokens.listed(w.store.getProject(w.scheme.id)!), { status: 502, message: /Couldn't reach GitHub/ });
  w.gh.opts.down = false;
  w.creds.put(w.cara.id, 'github', 'gho_revoked', { login: 'caraminden', id: 1, name: null });
  await assert.rejects(w.tokens.listed(w.store.getProject(w.scheme.id)!), { status: 502, message: /link stopped working/ });
  w.creds.remove(w.cara.id, 'github');
  await assert.rejects(w.tokens.listed(w.store.getProject(w.scheme.id)!), { status: 409, message: /Cara \(who owns Peek Auras\) hasn't linked a working GitHub/ });
});

test('a scheme with no label, or one another scheme shares, gets no names', () => {
  const w = world();
  const pc = w.machine('cara-pc', w.cara.id);
  const odd = w.store.createProject('日本', 'https://github.com/caraminden/nihon.git', w.cara.id);
  assert.throws(() => w.tokens.names(pc, odd.id), { status: 409, message: /no letters/ });
  w.store.createProject('PEEK  auras!', null, w.cara.id);
  assert.throws(() => w.tokens.names(pc, w.scheme.id), { status: 409, message: /would share the runner label peek-auras-ci/ });
  assert.equal(w.gh.calls.length, 0);
});

test('a boot check or preview never asks GitHub', async () => {
  const w = world(false);
  const pc = w.machine('cara-pc', w.cara.id);
  assert.throws(() => w.tokens.names(pc, 'Peek Auras'), { status: 403 });
  await assert.rejects(w.tokens.listed(w.scheme), { status: 403 });
  await assert.rejects(w.tokens.jit(pc, w.scheme, 'pool-1', ['peek-auras-ci']), { status: 404 });
  assert.equal(w.gh.calls.length, 0);
});

test("an owner's limited link that can't reach the repo says the App isn't installed there (#464)", async () => {
  const w = world();
  w.creds.put(w.cara.id, 'github', 'gho_cara', { login: 'caraminden', id: 1, name: null, app: true });
  const other = w.store.createProject('Elsewhere', 'https://github.com/someone/else.git', w.cara.id);
  await assert.rejects(w.tokens.listed(other), { status: 502, message: /limited kind, which reaches someone\/else only once its owner has installed Citadel's GitHub App/ });
});

test("listed gives the repo's runners with their labels, as the owner's login asked", async () => {
  const w = world();
  w.gh.runners.push(runner(7, 'DESK', 'peek-auras-ci'), { ...runner(8, 'wsl', 'peek-auras-ci-linux'), busy: true });
  assert.deepEqual(await w.tokens.listed(w.scheme), [
    { id: 7, name: 'DESK', status: 'online', busy: false, labels: ['self-hosted', 'Windows', 'peek-auras-ci'] },
    { id: 8, name: 'wsl', status: 'online', busy: true, labels: ['self-hosted', 'Windows', 'peek-auras-ci-linux'] },
  ]);
  assert.deepEqual(w.gh.calls, ['GET /repos/caraminden/peek-auras/actions/runners?per_page=100']);
});

test('removeById takes one runner off GitHub, false when it is gone, and says why GitHub refused', async () => {
  const w = world();
  w.gh.runners.push(runner(7, 'DESK', 'peek-auras-ci'), { ...runner(8, 'BUSY', 'peek-auras-ci'), busy: true });
  assert.equal(await w.tokens.removeById(w.scheme, 7), true);
  assert.equal(await w.tokens.removeById(w.scheme, 7), false);
  await assert.rejects(w.tokens.removeById(w.scheme, 8), { status: 502, message: /GitHub said "Runner is currently running a job and cannot be deleted\." \(422\)/ });
  w.gh.opts.down = true;
  await assert.rejects(w.tokens.removeById(w.scheme, 8), { status: 502, message: /Couldn't reach GitHub/ });
  assert.deepEqual(
    w.gh.runners.map((r) => r.name),
    ['BUSY'],
  );
});
