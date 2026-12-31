import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import { agentToken, bootServer, holds, stopProcs, stopTurns, testPins } from './helpers.ts';
import { scriptEnv } from './script-env.ts';
testPins();

// Safe deploys (tools/deploy.sh): the server reloads public/ on SIGHUP, answers /api/health, and takes
// deploy reports; the script tells front-end-only changes from the rest.
const repo = join(import.meta.dirname, '..');
// The scripts refuse to run in a person's Claude container (COORDINATOR_CONTAINER=1); these tests stand in for the host.
// DEPLOY_LOCKED and DEPLOY_TESTED leak in when this suite runs under a deploy (#514).
// COORDINATOR_SHARED_DIR: a minion's or a landing's real one would get the test restarts' timing lines (#565).
const hostEnv = { ...scriptEnv(), COORDINATOR_CONTAINER: undefined, COORDINATOR_SHARED_DIR: undefined };
const root = mkdtempSync(join(tmpdir(), 'deploy-test-'));
const procs: ChildProcess[] = [];
after(async () => {
  await stopProcs(procs);
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});

// The server serves the public/ beside its own server.ts, so run a copy whose front end we can edit.
const app = join(root, 'app');
for (const d of ['server.ts', 'src', 'public']) cpSync(join(repo, d), join(app, d), { recursive: true });
const data = join(root, 'data');
mkdirSync(data);
const store = new Store(join(data, 'coordinator.db'));
const project = store.createProject('Test', null);
const ticket = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
const token = agentToken(data, ticket.id);

let base = '';
let cookie = '';
let server: ChildProcess;
const health = async () => (await fetch(`${base}/api/health`)).json() as Promise<{ ok: boolean; commit: string | null; version: string; reload: string; fallbacks: number }>;

before(async () => {
  const srv = await bootServer({ root, script: join(app, 'server.ts'), stdout: true });
  base = srv.base;
  cookie = srv.cookie;
  server = srv.proc;
  procs.push(server);
});

test('/api/health answers without a login and says the server reloads on SIGHUP', async () => {
  const h = await health();
  assert.equal(h.ok, true);
  assert.equal(h.reload, 'sighup');
  assert.match(h.version, /^[0-9a-f]{12}$/);
  assert.equal(h.commit, null, 'the copy is not a git checkout');
  assert.equal(h.fallbacks, 0, 'no job has fallen back to running in the server since it started (#519)');
});

test('SIGHUP swaps the served front end and its fingerprint, and tells open tabs', async () => {
  const before = await health();
  // An open tab's stream: its first message is the hello with the version it loaded.
  const stream = await fetch(`${base}/api/stream`, { headers: { Cookie: cookie } });
  const reader = stream.body!.getReader();
  let seen = '';
  const hellos = async (n: number) => {
    for (const end = Date.now() + 5000; (seen.match(/"type":"hello"/g) ?? []).length < n; ) {
      if (Date.now() > end) throw new Error(`Timed out waiting for hello #${n}: ${seen}`);
      seen += new TextDecoder().decode((await reader.read()).value);
    }
  };
  await hellos(1);
  assert.ok(seen.includes(before.version));

  appendFileSync(join(app, 'public', 'index.html'), '\n<!-- deployed by SIGHUP -->\n');
  server.kill('SIGHUP');
  let after = before;
  for (const end = Date.now() + 5000; after.version === before.version; await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() > end) throw new Error('The front end did not change after SIGHUP');
    after = await health();
  }
  assert.equal(server.exitCode, null, 'the server is still running');
  assert.match(await (await fetch(`${base}/`)).text(), /deployed by SIGHUP/);
  await hellos(2);
  assert.ok(seen.includes(`"version":"${after.version}"`), 'open tabs hear the new version');
  await reader.cancel();
});

test('after a SIGHUP reload /api/health reports the checkout\'s new commit, so a revert of it is not "nothing to deploy" (#468 S10-1)', async () => {
  const gitRoot = join(root, 'git-app');
  const gitApp = join(gitRoot, 'app');
  for (const d of ['server.ts', 'src', 'public']) cpSync(join(repo, d), join(gitApp, d), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: gitApp, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'boot');
  const booted = git('rev-parse', 'HEAD');
  const srv = await bootServer({ root: gitRoot, script: join(gitApp, 'server.ts') });
  procs.push(srv.proc);
  const h = async () => (await fetch(`${srv.base}/api/health`)).json() as Promise<{ commit: string | null; version: string }>;
  const first = await h();
  assert.equal(first.commit, booted);
  appendFileSync(join(gitApp, 'public', 'index.html'), '\n<!-- front end only -->\n');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'front end');
  const deployed = git('rev-parse', 'HEAD');
  srv.proc.kill('SIGHUP');
  let after = first;
  for (const end = Date.now() + 5000; after.version === first.version; await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() > end) throw new Error('The front end did not change after SIGHUP');
    after = await h();
  }
  assert.equal(after.commit, deployed);
  await srv.stop();
});

test('a SIGHUP with a broken public/ keeps serving the old front end', async () => {
  const before = await health();
  writeFileSync(join(app, 'public', 'manifest.webmanifest'), '{ not json');
  server.kill('SIGHUP');
  await holds('the server keeps serving the old front end', async () => server.exitCode === null && (await health()).version === before.version, { ms: 300 });
  assert.equal(server.exitCode, null);
  assert.equal((await health()).version, before.version);
  assert.equal((await fetch(`${base}/`)).status, 200);
});

test('a minion reports its deploy: failures show as errors, only for its own chat', async () => {
  const post = (id: number, body: object) =>
    fetch(`${base}/api/tickets/${id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await post(ticket.id, { ok: true, text: 'Deployed abc1234' })).status, 201);
  assert.equal((await post(ticket.id, { ok: false, text: 'Deploy of def5678 failed; rolled back' })).status, 201);
  assert.equal((await post(ticket.id + 1, { ok: true, text: 'not mine' })).status, 403);
  const events = store.listEvents(ticket.id).map((e) => ({ kind: e.kind, text: JSON.parse(e.data).text }));
  assert.deepEqual(events.slice(-2), [
    { kind: 'note', text: 'Deployed abc1234' },
    { kind: 'error', text: 'Deploy of def5678 failed; rolled back' },
  ]);
});

test('an ok report dismisses a minion in pending-deploy; a failed one leaves it be', async () => {
  const post = (ok: boolean) =>
    fetch(`${base}/api/tickets/${ticket.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok, text: 'x' }),
    }).then((r) => r.json());
  store.updateTicket(ticket.id, { status: 'idle', state: 'pending-deploy' });
  assert.deepEqual(await post(false), { dismissed: false });
  assert.equal(store.getTicket(ticket.id)!.state, 'pending-deploy');
  assert.deepEqual(await post(true), { dismissed: true });
  assert.equal(store.getTicket(ticket.id)!.status, 'closed');
});

test('a warning (live, but not pushed to GitHub) shows as an error and still dismisses', async () => {
  const t = store.createTicket({ project_id: project.id, title: 'W', permission_mode: 'default', created_by: 'Cara' });
  store.updateTicket(t.id, { status: 'idle', state: 'pending-deploy' });
  const text = 'Deployed abc1234. Not pushed to GitHub: rejected. The next deploy will retry.';
  const res = await fetch(`${base}/api/tickets/${t.id}/deploy`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${agentToken(data, t.id)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: true, warn: true, text }),
  });
  assert.deepEqual(await res.json(), { dismissed: true });
  assert.equal(store.getTicket(t.id)!.status, 'closed');
  assert.ok(store.listEvents(t.id).some((e) => e.kind === 'error' && JSON.parse(e.data).text === text));
});

test("deploy.sh refuses to run in a person's container, before touching anything", () => {
  const r = spawnSync('bash', [join(repo, 'tools', 'deploy.sh')], { encoding: 'utf8', env: { ...hostEnv, COORDINATOR_CONTAINER: '1', DEPLOY_LIVE: join(root, 'no-live') } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /runs in a container: land with the land tool/);
});

test('deploy.sh tells front-end-only changes from the rest', () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', join(root, 'g'), ...args], { encoding: 'utf8' }).trim();
  mkdirSync(join(root, 'g', 'public'), { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  const commit = (file: string) => {
    writeFileSync(join(root, 'g', file), String(Math.random()));
    git('add', '-A');
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  const a = commit('server.ts');
  const b = commit('public/app.js');
  const c = commit('public/style.css');
  const d = commit('server.ts');
  const kind = (from: string, to: string) => execFileSync('bash', [join(repo, 'tools', 'deploy.sh'), 'change-kind', join(root, 'g'), from, to], { encoding: 'utf8', env: hostEnv }).trim();
  assert.equal(kind(a, c), 'frontend');
  assert.equal(kind(b, c), 'frontend');
  assert.equal(kind(a, d), 'server', 'any change outside public/ restarts');
  assert.equal(kind(c, d), 'server');
  assert.equal(kind(c, c), 'none');
  assert.equal(kind('', c), 'server', 'an unknown running commit restarts');
});

test('deploy.sh tells a light change (tools/lanes, as the running commit has it) from the rest, and needs no restart for it (#753)', () => {
  const g = join(root, 'light');
  const git = (...args: string[]) => execFileSync('git', ['-C', g, ...args], { encoding: 'utf8' }).trim();
  mkdirSync(join(g, 'tools'), { recursive: true });
  mkdirSync(join(g, 'docs'));
  mkdirSync(join(g, 'public'));
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  const commit = (file: string, text = String(Math.random())) => {
    writeFileSync(join(g, file), text);
    git('add', '-A');
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  const bare = commit('docs/a.md'); // no map yet
  cpSync(join(repo, 'tools', 'lane.sh'), join(g, 'tools', 'lane.sh'));
  const mapped = commit('tools/lanes', 'light docs/*\n');
  const docs = commit('docs/a.md');
  const front = commit('public/app.js');
  const both = commit('docs/b.md');
  const kind = (from: string, to: string) => execFileSync('bash', [join(repo, 'tools', 'deploy.sh'), 'change-kind', g, from, to], { encoding: 'utf8', env: hostEnv }).trim();
  assert.equal(kind(mapped, docs), 'light');
  assert.equal(kind(docs, front), 'frontend');
  assert.equal(kind(mapped, both), 'server', 'light with public/ is not light, and restarts as before');
  assert.equal(kind(bare, docs), 'server', 'the running commit had no map, and the map itself is full');
  git('mv', 'public/app.js', 'docs/app.md');
  git('commit', '-qm', 'rename');
  assert.equal(kind(both, git('rev-parse', 'HEAD')), 'server', 'a file renamed into docs/ counts where it came from too');
});

test('deploy.sh restarts nothing for a change to test/ alone, and judges test/ with the rest by the rest (#1416)', () => {
  // The running server never reads test/ (checked by grep 2026-11-22), so a test-only ship is a tests change (tested,
  // but no boot check and no restart) and test/ next to public/ only reloads the front end. kit/ and tools/ re-pin on
  // SIGHUP (repin), except the files the server itself imports and keeps in memory.
  const g = join(root, 'tests-only');
  const git = (...args: string[]) => execFileSync('git', ['-C', g, ...args], { encoding: 'utf8' }).trim();
  mkdirSync(join(g, 'tools'), { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  const commit = (...files: string[]) => {
    for (const file of files) {
      mkdirSync(dirname(join(g, file)), { recursive: true });
      writeFileSync(join(g, file), String(Math.random()));
    }
    git('add', '-A');
    git('commit', '-qm', files.join(' '));
    return git('rev-parse', 'HEAD');
  };
  cpSync(join(repo, 'tools', 'lane.sh'), join(g, 'tools', 'lane.sh'));
  writeFileSync(join(g, 'tools', 'lanes'), 'light docs/*\nkit kit/*\n');
  const base = commit('src/a.ts');
  const kind = (to: string, from = base) => execFileSync('bash', [join(repo, 'tools', 'deploy.sh'), 'change-kind', g, from, to], { encoding: 'utf8', env: hostEnv }).trim();
  const at = (...files: string[]) => {
    git('checkout', '-q', '--detach', base);
    return commit(...files);
  };
  assert.equal(kind(at('test/a.test.ts', 'test/b.ts')), 'tests', 'tests only: no restart, no boot check');
  assert.equal(kind(at('test/a.test.ts', 'docs/a.md')), 'tests', 'tests and docs: still tested');
  assert.equal(kind(at('docs/a.md')), 'light', 'docs alone stay light');
  assert.equal(kind(at('test/a.test.ts', 'public/app.js')), 'frontend', 'tests and the front end: reload only');
  assert.equal(kind(at('test/a.test.ts', 'src/a.ts')), 'server', 'tests and server code: restart');
  assert.equal(kind(at('test/a.test.ts', 'tools/x.sh')), 'repin', 'tests and tools/: re-pin, no restart');
  assert.equal(kind(at('tools/x.sh')), 'repin', 'tools/ only: re-pin');
  assert.equal(kind(at('kit/a.md')), 'repin', 'kit/ only: re-pin (the kit lane is for tests, not for the deploy)');
  assert.equal(kind(at('kit/a.md', 'public/app.js')), 'repin', 'kit/ and the front end: one SIGHUP does both');
  assert.equal(kind(at('kit/a.md', 'src/a.ts')), 'server', 'kit/ with server code: restart');
  assert.equal(kind(at('kit/a.md', 'docs/a.md')), 'server', 'kit/ with light files: restart, as front end with docs does');
  assert.equal(kind(at('tools/heavy-ci.ts')), 'server', 'a tools/ file the server imports: restart');
  assert.equal(kind(at('kit/skills/contraption-ui/new-app/new-app.ts', 'kit/a.md')), 'server', 'a kit/ file the server imports: restart');
  assert.equal(kind(at('test/a.test.ts', 'public/app.js', 'docs/a.md')), 'server', 'front end with docs restarts, as before');
  assert.equal(kind(at('src/test/a.ts')), 'server', 'only the top-level test/ folder');
  assert.equal(kind(at('test/a.test.ts'), ''), 'server', 'an unknown running commit still restarts');
  git('checkout', '-q', '--detach', base);
  mkdirSync(join(g, 'test'), { recursive: true });
  git('mv', 'src/a.ts', 'test/a.ts');
  git('commit', '-qm', 'rename');
  assert.equal(kind(git('rev-parse', 'HEAD')), 'server', 'a file moved into test/ counts where it came from too');
});

test('deploy.sh restarts for a public/ file the server runs too, whatever ships with it (#3173)', () => {
  // The server keeps the copy it started with: #3170 changed public/progress.js, only the tabs took it, and list rows went by the old rules.
  const g = join(root, 'held-pages');
  const git = (...args: string[]) => execFileSync('git', ['-C', g, ...args], { encoding: 'utf8' }).trim();
  mkdirSync(g);
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  const commit = (...files: string[]) => {
    for (const file of files) {
      mkdirSync(dirname(join(g, file)), { recursive: true });
      writeFileSync(join(g, file), String(Math.random()));
    }
    git('add', '-A');
    git('commit', '-qm', files.join(' '));
    return git('rev-parse', 'HEAD');
  };
  const base = commit('src/a.ts');
  const kind = (...files: string[]) => {
    git('checkout', '-q', '--detach', base);
    return execFileSync('bash', [join(repo, 'tools', 'deploy.sh'), 'change-kind', g, base, commit(...files)], { encoding: 'utf8', env: hostEnv }).trim();
  };
  assert.equal(kind('public/progress.js'), 'server', 'a file src/ imports');
  assert.equal(kind('public/machine-setup.js', 'public/app.js', 'test/a.test.ts'), 'server', 'with other front end files and tests');
  assert.equal(kind('public/ui/marks.js'), 'server', 'in a folder of public/');
  assert.equal(kind('public/progress.js', 'kit/a.md'), 'server', 'with kit/: a re-pin would leave the old copy running');
  assert.equal(kind('public/progress-ui.js', 'public/ui/tip.js'), 'frontend', 'files only the page runs still just reload');
  assert.equal(kind('public/progress-ui.js', 'tools/x.sh'), 'repin', 'and with tools/ still re-pin');
});

test("deploy.sh's SERVER_HELD names every kit/, tools/ and public/ file the server runs itself, at any remove (#1416, #3173)", () => {
  const held = /^SERVER_HELD="([^"]*)"/m
    .exec(readFileSync(join(repo, 'tools', 'deploy.sh'), 'utf8'))![1]!
    .split(/\s+/)
    .sort();
  const src = readdirSync(join(repo, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|mjs|js)$/.test(f));
  const seen = new Set(['server.ts', ...src.map((f) => join('src', f))]);
  // A Set's loop also visits what is added on the way. Types are stripped first: a type-only import runs nothing.
  for (const file of seen) {
    const text = readFileSync(join(repo, file), 'utf8');
    const js = file.endsWith('.ts') ? stripTypeScriptTypes(text) : text;
    for (const m of js.matchAll(/^\s*(?:import|export)\s[^'";]*?from\s*['"](\.[^'"]+)['"]|^\s*import\s*['"](\.[^'"]+)['"]|(?:\bawait|\breturn|\bvoid|=>?)\s*import\(['"](\.[^'"]+)['"]\)/gm)) seen.add(join(dirname(file), (m[1] ?? m[2] ?? m[3])!));
  }
  const found = [...seen].filter((f) => /^(kit|tools|public)\//.test(f)).sort();
  assert.ok(found.includes('public/machine-setup.js'), 'the walk follows imports');
  assert.deepEqual(held, found, 'the server keeps these files as they were when it started, so a change to one must restart it: SERVER_HELD in tools/deploy.sh is this list');
});

// A command on PATH that notes each call's arguments, then runs the real one: how a test sees which wait deploy.sh asked
// for without timing it (a bound on time goes red on a loaded box).
function noting(bin: string, cmd: string, log: string) {
  const real = execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim();
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, cmd), `#!/bin/sh\necho "$*" >>'${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  return () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
}

test('deploy.sh waits only for turns a restart would cut off; a server from before units counts every running turn', async () => {
  // Async, so the stand-in server below (in this process) can answer.
  // DEPLOY_SERVICE names no unit, so the service reads as down; extra PATH entries stand in for systemctl.
  // Each /api/health ask gives up after 0.3 s, not health's 3 s: the silent server below costs two asks per count.
  const noted = join(root, 'count-bin');
  const curls = noting(noted, 'curl', join(root, 'count-curl.log'));
  const count = async (url: string, path = '') =>
    (
      await promisify(execFile)('bash', [join(repo, 'tools', 'deploy.sh'), 'interruptible'], { encoding: 'utf8', env: { ...hostEnv, PATH: `${path}${noted}:${process.env.PATH}`, DEPLOY_URL: url, DEPLOY_DB: join(data, 'coordinator.db'), DEPLOY_SERVICE: 'no-such-citadel-unit', DEPLOY_TEST_HEALTH_TIMEOUT: '0.3' } })
    ).stdout.trim();
  assert.equal(await count(base), '0');
  assert.equal(await count('http://127.0.0.1:9'), '0', 'a server that is down has no turns to cut off');
  // One that doesn't answer while its unit is up is slow or stuck, not down: keep waiting (#468 S10-6).
  const active = join(root, 'active-bin');
  mkdirSync(active, { recursive: true });
  writeFileSync(join(active, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(await count('http://127.0.0.1:9', `${active}:`), '?', 'refused while its unit is active');
  const silent = createHttpServer(() => {}); // takes the request, never answers
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(silent.address() as any).port}`;
    assert.equal(await count(url, `${active}:`), '?', 'a server too slow to answer is not counted as having no turns');
    assert.equal(await count(url), '0', 'nor is one whose unit is down kept waiting on');
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
  const old = createHttpServer((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"reload":"sighup"}'));
  await new Promise<void>((r) => old.listen(0, '127.0.0.1', r));
  const running = store.createTicket({ project_id: project.id, title: 'Busy', permission_mode: 'default', created_by: 'Cara' });
  store.updateTicket(running.id, { status: 'running' });
  try {
    assert.equal(await count(`http://127.0.0.1:${(old.address() as any).port}`), '1');
  } finally {
    store.updateTicket(running.id, { status: 'idle' });
    old.close();
  }
  const asks = curls().filter((a) => a.includes('/api/health'));
  assert.ok(asks.length >= 6 && asks.every((a) => a.includes('--max-time 0.3')), `every ask waits DEPLOY_TEST_HEALTH_TIMEOUT s: ${asks.join(' | ')}`);
});

// #584: the restart's waiting lines say which turns, so people know whom to ask and what --now would cut off.
test('/api/health gives the ids of the turns a restart would cut off, and deploy.sh names them; an older server keeps the count', async () => {
  // Ids only: /api/health answers without a login, and a minion's title is for its scheme's members.
  assert.deepEqual((await (await fetch(`${base}/api/health`)).json()).interruptibleTurns, []);
  const r = new Runner(
    store,
    () => {},
    () => ({}),
  );
  const minion = store.createTicket({ project_id: project.id, title: 'Usage bar\nin the top bar', permission_mode: 'default', created_by: 'Cara' });
  const tm = store.createTicket({ project_id: project.id, title: 'Coordinator', permission_mode: 'default', created_by: 'Cara', kind: 'coordinator' });
  const turns = (r as any).turns as Map<number, unknown>;
  turns.set(minion.id, { unit: null, container: null });
  turns.set(tm.id, { unit: null, container: null });
  turns.set(-1, { unit: 'citadel-turn-x', container: null }); // in a unit of its own: a restart doesn't cut it off
  turns.set(-2, { unit: null, container: 'citadel-claude-x' }); // nor in a container
  assert.deepEqual(r.interruptibleTurns(), [minion.id, tm.id]);

  const say = async (body: object) => {
    const srv = createHttpServer((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)));
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    try {
      return (await promisify(execFile)('bash', [join(repo, 'tools', 'deploy.sh'), 'waiting-on'], { encoding: 'utf8', env: { ...hostEnv, DEPLOY_URL: `http://127.0.0.1:${(srv.address() as any).port}`, DEPLOY_DB: join(data, 'coordinator.db'), DEPLOY_SERVICE: 'no-such-citadel-unit' } })).stdout.trim();
    } finally {
      srv.close();
    }
  };
  const named = `Test #${minion.number} Usage bar in the top bar`;
  assert.equal(await say({ ok: true, interruptible: 4, interruptibleTurns: [minion.id, tm.id] }), `4 running turns (${named}, Test Taskmaster, 2 server jobs)`);
  assert.equal(await say({ ok: true, interruptible: 1, interruptibleTurns: [tm.id] }), '1 running turn (Test Taskmaster)');
  const more = Array.from({ length: 6 }, (_, i) => store.createTicket({ project_id: project.id, title: `More ${i}`, permission_mode: 'default', created_by: 'Cara' }).id);
  assert.equal(await say({ ok: true, interruptible: 8, interruptibleTurns: [minion.id, ...more, 99999] }), `8 running turns (${named}, ${[0, 1, 2, 3].map((i) => `Test #${store.getTicket(more[i])!.number} More ${i}`).join(', ')}, 3 more)`, 'at most 5 named; the rest, and one gone from the database, as how many more');
  assert.equal(await say({ ok: true, interruptible: 2 }), '2 running turns', 'a server from before the ids keeps the count');
  assert.equal(await say({ ok: true, interruptible: 2, interruptibleTurns: [] }), '2 running turns (2 server jobs)', 'what the count holds besides turns');
});

test("deploy.sh names the same turn units as the runner, so a rollback stops only this server's", () => {
  const units = execFileSync('bash', [join(repo, 'tools', 'deploy.sh'), 'turn-units'], { encoding: 'utf8', env: { ...hostEnv, DEPLOY_DB: join(data, 'coordinator.db') } }).trim();
  const tag = (
    new Runner(
      store,
      () => {},
      () => ({}),
    ) as any
  ).unitTag;
  assert.equal(units, `citadel-turn-${tag}-*`);
});

test('deploy.sh pushes the live commit to main, never forced, and a failed push only reports', () => {
  const live = join(root, 'live');
  const remote = join(root, 'remote.git');
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', live]);
  git(live, 'config', 'user.email', 't@t');
  git(live, 'config', 'user.name', 't');
  // A Claude session started in the live clone turns the pre-push hook on (tools/guard.sh --install); this push is the one meant to reach main.
  cpSync(join(repo, '.githooks'), join(live, '.githooks'), { recursive: true });
  git(live, 'config', 'core.hooksPath', '.githooks');
  const commit = () => {
    git(live, 'commit', '-q', '--allow-empty', '-m', String(Math.random()));
    return git(live, 'rev-parse', 'HEAD');
  };
  // Failed pushes go to the journal; a test tag keeps them out of the real deploy unit's log.
  const env = { ...hostEnv, DEPLOY_LIVE: live, DEPLOY_UNIT: 'deploy-test-push' };
  // Status 1 makes the deploy report a warning; the deploy itself carries on.
  const push = (sha: string, to = remote) => {
    const r = spawnSync('bash', [join(repo, 'tools', 'deploy.sh'), 'push-github', sha], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, DEPLOY_REMOTE: to },
    });
    return { status: r.status, out: r.stdout.trimEnd() };
  };
  const a = commit();
  assert.deepEqual(push(a), { status: 0, out: ' Pushed to GitHub.' });
  assert.equal(git(remote, 'rev-parse', 'main'), a);
  const b = commit();
  assert.deepEqual(push(b), { status: 0, out: ' Pushed to GitHub.' }, 'a fast-forward');
  assert.equal(git(remote, 'rev-parse', 'main'), b);

  git(live, 'reset', '-q', '--hard', a);
  const c = commit();
  assert.deepEqual(push(c), {
    status: 1,
    out: " Not pushed to GitHub: its main has commits that aren't live, so nothing was forced. The next deploy will retry. GitHub main has diverged: a person needs to look.",
  });
  assert.equal(git(remote, 'rev-parse', 'main'), b, 'a diverged main is left alone');

  const gone = push(c, join(root, 'nowhere.git'));
  assert.equal(gone.status, 1);
  assert.match(gone.out, /^ Not pushed to GitHub: fatal: .*nowhere\.git.* The next deploy will retry\.$/, 'the reason, and no fix to offer');

  // A login GitHub refuses gets the fix line (simulated by a remote hook that denies the push).
  const denied = join(root, 'denied.git');
  execFileSync('git', ['init', '-q', '--bare', denied]);
  writeFileSync(join(denied, 'hooks', 'pre-receive'), '#!/bin/sh\necho "Permission denied to someone." >&2\nexit 1\n', { mode: 0o755 });
  assert.match(push(c, denied).out, /The next deploy will retry\. GitHub refused the login: run gh auth status/);

  assert.deepEqual(
    spawnSync('bash', [join(repo, 'tools', 'deploy.sh'), 'push-github', c], {
      encoding: 'utf8',
      env: { ...env, DEPLOY_REMOTE: '' },
    }).stdout,
    '',
    'an empty DEPLOY_REMOTE skips the push',
  );
});

test('deploy.sh copies the database before a restart, keeps a copy already there, and rotates to 3', () => {
  const live = join(root, 'backup-live');
  const dir = join(root, 'backup-data');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main', live]);
  const file = join(dir, 'coordinator.db');
  const db = new Store(file);
  const scheme = db.createProject('Saved', null);
  // The contraption turn audit (#844) never reaches a copy (#850); long, so it spills into overflow pages.
  const words = `a-player-said-this-before-a-deploy-${'x'.repeat(20_000)}`;
  const user = db.createUser({ name: 'Josh', login: 'josh' });
  const app = db.createContraption({ name: 'voice', title: 'Voice', icon: null, port: 9, home_scheme: scheme.id, open_paths: '[]', relay_paths: '[]', repo: null, branch: null, folder: null, default_model: null, turn_cap: null, identity_public: 'x', identity_private: 'x', key_hash: 'h', keys_at: 0 });
  const turn = db.startContraptionTurn(app.id, user.id, 's1');
  db.putTurnAudit(turn, { model: null, blind: false, images: 0, system: 'sys', prompt: words, output: 'reply' });
  const commits = [1, 2, 3, 4].map((n) => {
    execFileSync('git', ['-C', live, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', String(n)]);
    return execFileSync('git', ['-C', live, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  });
  const deploySh = (args: string[], db = file) => execFileSync('bash', [join(repo, 'tools', 'deploy.sh'), ...args], { encoding: 'utf8', env: { ...hostEnv, DEPLOY_LIVE: live, DEPLOY_DB: db } }).trim();
  for (const [i, c] of commits.entries()) {
    const out = deploySh(['backup-db', c]);
    assert.equal(out, join(dir, 'backups', `pre-deploy-${c}.db`));
    utimesSync(out, 1e9 + i, 1e9 + i); // in deploy order, without waiting out ls -t's resolution
  }
  assert.equal(readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('pre-deploy-')).length, 4, 'nothing rotates until a deploy is healthy');
  const first = join(dir, 'backups', `pre-deploy-${commits[0]}.db`);
  db.createProject('After the deploy', null);
  deploySh(['backup-db', commits[0]]);
  const kept = new Store(first);
  assert.deepEqual(
    kept.listProjects().map((p) => p.name),
    ['Saved'],
    'a retry keeps the clean copy',
  );
  assert.equal(kept.db.prepare('SELECT count(*) AS n FROM contraption_turn_audit').get()!.n, 0, 'the copy holds no turn audit');
  assert.ok(db.turnAudit(turn), 'the live database keeps its audit');
  assert.ok(!readFileSync(first).includes(words.slice(0, 40)), 'nor any trace of it');
  kept.db.close();

  deploySh(['rotate-backups']);
  const saved = readdirSync(join(dir, 'backups'))
    .filter((f) => f.startsWith('pre-deploy-') && f.endsWith('.db'))
    .sort(); // opening a copy adds its state.db and its own chat log, <copy>.events (#1169)
  assert.deepEqual(
    saved,
    commits
      .slice(1)
      .map((c) => `pre-deploy-${c}.db`)
      .sort(),
    'the oldest copy goes',
  );
  assert.equal(statSync(join(dir, 'backups', saved[0])).mode & 0o777, 0o600);
  assert.equal(deploySh(['backup-db', commits[0]], join(dir, 'missing.db')), '', 'no database, nothing to copy');
  assert.ok(!existsSync(join(dir, 'missing.db')), 'and none is created');
  assert.equal(deploySh(['rotate-backups'], join(root, 'nowhere', 'coordinator.db')), '', 'no copies, nothing to rotate');
});

test('the restart refuses to restart when it cannot copy the database first', () => {
  const live = join(root, 'refuse-live');
  const dir = join(root, 'refuse-data');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main', live]);
  execFileSync('git', ['-C', live, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
  new Store(join(dir, 'coordinator.db')).db.close();
  writeFileSync(join(dir, 'backups'), 'not a folder');
  const copy = join(root, 'refuse-deploy.sh');
  cpSync(join(repo, 'tools', 'deploy.sh'), copy);
  const r = spawnSync('bash', [copy, 'restart'], {
    encoding: 'utf8',
    env: { ...hostEnv, DEPLOY_LIVE: live, DEPLOY_DB: join(dir, 'coordinator.db'), DEPLOY_NOW: '1', DEPLOY_URL: 'http://127.0.0.1:1', DEPLOY_SERVICE: 'no-such-citadel-unit', DEPLOY_REMOTE: '' },
  });
  assert.equal(r.status, 1);
  // F12e: the report names the file and the cause, not only the journal.
  assert.match(r.stderr, /FAILED: Could not copy the database to \S+\/refuse-data\/backups\/pre-deploy-\w+\.db \(mkdir: (?:[^)]*backups[^)]*|Already exists)\) before restarting on .*so nothing restarted/);
  assert.doesNotMatch(r.stderr, /restarting no-such-citadel-unit/);
  // Run by hand as tools/deploy.sh restart, it must not delete the tracked script: only the unit's private copy goes.
  assert.ok(existsSync(copy), 'a script that is not the private copy stays');
  const own = join(live, '.git', 'cc-deploy', 'restart-abc-1.sh');
  cpSync(copy, own);
  assert.equal(spawnSync('bash', [own, 'restart'], { encoding: 'utf8', env: { ...hostEnv, DEPLOY_LIVE: live, DEPLOY_DB: join(dir, 'coordinator.db'), DEPLOY_NOW: '1', DEPLOY_URL: 'http://127.0.0.1:1', DEPLOY_SERVICE: 'no-such-citadel-unit', DEPLOY_REMOTE: '' } }).status, 1);
  assert.ok(!existsSync(own), 'the private copy is deleted');
  const usage = spawnSync('bash', [copy, 'no-such-command'], { encoding: 'utf8', env: hostEnv });
  assert.equal(usage.status, 2);
  assert.doesNotMatch(usage.stderr, /restart/, 'the usage line does not offer the restart');
});

// M11: two minions that ride one restart were both told about its tip commit, so the one whose own commit was older
// read only about the other's.
test("each minion's report of a restart names its own commit when the restart carried newer ones too", { timeout: 30_000 }, async () => {
  const live = join(root, 'ride-live');
  const dir = join(root, 'ride-data');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main', live]);
  const commit = (m: string) => {
    execFileSync('git', ['-C', live, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', m]);
    return execFileSync('git', ['-C', live, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  };
  const mine = commit('mine');
  const theirs = commit('theirs');
  new Store(join(dir, 'coordinator.db')).db.close();
  writeFileSync(join(dir, 'backups'), 'not a folder'); // the restart fails at its first step, and reports
  const srv = await standIn(() => 201);
  try {
    mkdirSync(join(live, '.git', 'cc-deploy'), { mode: 0o700 });
    // Three fields in reporters, as a restart queued by an older deploy.sh reads them; the commits beside them.
    writeFileSync(join(live, '.git', 'cc-deploy', 'reporters'), `${srv.url} tok 7\n${srv.url} tok 8\n`);
    writeFileSync(join(live, '.git', 'cc-deploy', 'reporter-commits'), `7 ${mine}\n8 ${theirs}\n`);
    const copy = join(root, 'ride-deploy.sh');
    cpSync(join(repo, 'tools', 'deploy.sh'), copy);
    await promisify(execFile)('bash', [copy, 'restart'], { encoding: 'utf8', env: { ...hostEnv, DEPLOY_LIVE: live, DEPLOY_DB: join(dir, 'coordinator.db'), DEPLOY_NOW: '1', DEPLOY_URL: 'http://127.0.0.1:1', DEPLOY_SERVICE: 'no-such-citadel-unit', DEPLOY_REMOTE: '' } }).catch((e) => e);
    const text = (t: string) => JSON.parse(srv.seen.find((s) => s.url === `/api/tickets/${t}/deploy`)!.body).text as string;
    const s7 = mine.slice(0, 7),
      s8 = theirs.slice(0, 7);
    assert.match(text('7'), new RegExp(`^Could not copy the database .* This restart was for your ${s7}\\w* "mine" and the newer commits up to ${s8}\\w* "theirs"\\.$`));
    assert.doesNotMatch(text('8'), /This restart was for your/, 'the tip is its own');
    assert.ok(!existsSync(join(live, '.git', 'cc-deploy', 'reporter-commits')), 'gone with reporters');
  } finally {
    srv.close();
  }
});

// F12b for #566's restart lock: a restart that couldn't open it died on set -e, and the minion that deployed heard nothing.
test("a queued restart that can't open the restart lock tells the minions, and restarts nothing", { timeout: 30_000 }, async () => {
  const live = join(root, 'rlock-live');
  const dir = join(root, 'rlock-data');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main', live]);
  execFileSync('git', ['-C', live, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one']);
  new Store(join(dir, 'coordinator.db')).db.close();
  const srv = await standIn(() => 201);
  try {
    mkdirSync(join(live, '.git', 'cc-deploy'), { mode: 0o700 });
    mkdirSync(join(live, '.git', 'cc-deploy', 'restart.lock')); // a folder, not a 0444 file: root opens that (#2726)
    writeFileSync(join(live, '.git', 'cc-deploy', 'reporters'), `${srv.url} tok 7\n`);
    const copy = join(root, 'rlock-deploy.sh');
    cpSync(join(repo, 'tools', 'deploy.sh'), copy);
    const res = await promisify(execFile)('bash', [copy, 'restart'], { encoding: 'utf8', env: { ...hostEnv, DEPLOY_LIVE: live, DEPLOY_DB: join(dir, 'coordinator.db'), DEPLOY_NOW: '1', DEPLOY_URL: 'http://127.0.0.1:1', DEPLOY_SERVICE: 'no-such-citadel-unit', DEPLOY_REMOTE: '' } }).catch((e) => e);
    assert.notEqual(res.code ?? 0, 0, 'a failed restart');
    const sent = srv.seen.find((s) => s.url === '/api/tickets/7/deploy');
    assert.ok(sent, `minion 7 hears of it: ${res.stderr}`);
    assert.match(JSON.parse(sent.body).text, /^Could not open the restart lock \S+restart\.lock, so nothing restarted/);
    assert.ok(!existsSync(join(dir, 'backups')), 'no database copy');
  } finally {
    srv.close();
  }
});

test('deploy.sh copies the database while the live server keeps writing it (#497)', { timeout: 60_000 }, async () => {
  const live = join(root, 'busy-live');
  const dir = join(root, 'busy-data');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main', live]);
  execFileSync('git', ['-C', live, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', '1']);
  const commit = execFileSync('git', ['-C', live, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  const file = join(dir, 'coordinator.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE events (id INTEGER PRIMARY KEY, data TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO events (data) SELECT randomblob(1000) FROM n');
  const write = db.prepare('INSERT INTO events (data) VALUES (randomblob(100))');
  // A stepped copy (sqlite3's .backup) restarts on every write from another connection, so it never ends.
  const writer = setInterval(() => write.run(), 1);
  const out = await promisify(execFile)('bash', [join(repo, 'tools', 'deploy.sh'), 'backup-db', commit], { encoding: 'utf8', timeout: 20_000, env: { ...hostEnv, DEPLOY_LIVE: live, DEPLOY_DB: file } }).finally(() => clearInterval(writer));
  db.close();
  const saved = out.stdout.trim();
  assert.equal(saved, join(dir, 'backups', `pre-deploy-${commit}.db`));
  const copy = new DatabaseSync(saved, { readOnly: true });
  assert.equal(copy.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  assert.ok((copy.prepare('SELECT count(*) n FROM events').get()!.n as number) >= 20000);
  copy.close();
});

// A stand-in server whose answer to each request the test picks: 'reset' drops the connection unanswered,
// 'hang' never answers, a number is the status to answer with, a string is a 200 JSON body. Each request's
// `at` is performance.now(), not Date.now(): tests time deploy.sh by the gaps between them, and a wall clock
// can step (CI's WSL runner steps back ~2.2 s every ~32 s, which made a 3 s gap read as 0.8 s, #528).
async function standIn(answer: (req: import('node:http').IncomingMessage, body: string) => 'reset' | 'hang' | number | string | Promise<string>) {
  const seen: { url: string; body: string; at: number }[] = [];
  const srv = createHttpServer((req, res) => {
    let body = '';
    req
      .on('data', (d) => (body += d))
      .on('end', async () => {
        seen.push({ url: req.url ?? '', body, at: performance.now() });
        const a = await answer(req, body);
        if (a === 'reset') return req.socket.destroy();
        if (a === 'hang') return;
        if (typeof a === 'number') return res.writeHead(a).end('{}');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(a);
      });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(srv.address() as any).port}`,
    seen,
    close: () => {
      srv.closeAllConnections();
      srv.close();
    },
  };
}

test('deploy.sh retries a report the server never got, but not one it may already have (#520)', { timeout: 60_000 }, async () => {
  // A curl that notes a turn token on its command line, where any process on the box could read it, then runs the real one.
  const bin = join(root, 'curl-bin');
  const leaked = join(root, 'curl-leaked');
  mkdirSync(bin);
  const curl = execFileSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
  const tries = join(root, 'curl-tries');
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\necho >>'${tries}'\ncase "$*" in *tok-secret*) echo "$*" >>'${leaked}' ;; esac\nexec '${curl}' "$@"\n`, { mode: 0o755 });
  const tried = () => (existsSync(tries) ? readFileSync(tries, 'utf8').length : 0);
  const sleeps = noting(bin, 'sleep', join(root, 'report-sleeps'));
  // 0.1 s between tries in place of the 1, 2, 4 s backoff.
  const post = (url: string, env: object = {}) => promisify(execFile)('bash', [join(repo, 'tools', 'deploy.sh'), 'post-report', url, 'tok-secret', '7', 'ok', 'Deployed abc1234'], { encoding: 'utf8', env: { ...hostEnv, PATH: `${bin}:${process.env.PATH}`, DEPLOY_TEST_REPORT_PAUSE: '0.1', ...env } });
  // Dropped unanswered, then a 503: neither got the report in, so it goes again, with the same body.
  const auth: (string | undefined)[] = [];
  const flaky = await standIn((req) => (auth.push(req.headers.authorization), flaky.seen.length === 1 ? 'reset' : flaky.seen.length === 2 ? 503 : 201));
  try {
    const r = await post(flaky.url);
    assert.equal(flaky.seen.length, 3);
    assert.deepEqual(auth, Array(3).fill('Bearer tok-secret'), 'the token still reaches the server');
    assert.ok(!existsSync(leaked), "and is not on curl's command line");
    assert.ok(flaky.seen.every((s) => s.url === '/api/tickets/7/deploy' && JSON.parse(s.body).text === 'Deployed abc1234'));
    assert.doesNotMatch(r.stderr, /could not post/);
    assert.deepEqual(sleeps(), ['0.1', '0.1'], 'paused DEPLOY_TEST_REPORT_PAUSE s between tries, not the 1, 2 s backoff');
  } finally {
    flaky.close();
  }
  // No answer in time: the server has the request (a slow restart handles it seconds later), so a retry would post it twice.
  const slow = await standIn(() => 'hang');
  try {
    const r = await post(slow.url, { DEPLOY_REPORT_WAIT: '0.5' });
    assert.equal(slow.seen.length, 1);
    assert.match(r.stderr, /no answer from the server within 0\.5 s/);
  } finally {
    slow.close();
  }
  // A connection never made in time is a report the server never got: it goes again.
  const t0 = performance.now();
  const triedBefore = tried();
  const slept = sleeps().length;
  const r = await post('http://10.255.255.1:9', { DEPLOY_REPORT_WAIT: '0.5', DEPLOY_REPORT_RETRY: '2', DEPLOY_TEST_REPORT_PAUSE: '' });
  assert.equal(sleeps()[slept], '1', "the knob unset, the first pause is the backoff's 1 s");
  assert.match(r.stderr, /could not post the report to minion 7's chat \(curl exit (28|7)\)/);
  assert.doesNotMatch(r.stderr, /no answer from the server/);
  // bash's SECONDS counts whole wall-clock seconds, so 2 s of retries end after 1 to 2 s (#564: 2.05 s of 3 when started
  // just before a second ticks over). One try with no retry takes about 0 s (refused) or 0.5 s (timed out).
  assert.ok(performance.now() - t0 >= 1000, 'retried until DEPLOY_REPORT_RETRY ran out');
  assert.ok(tried() - triedBefore >= 2, 'more than one try');
  // A refusal won't change on a retry.
  const refused = await standIn(() => 403);
  try {
    const r = await post(refused.url);
    assert.equal(refused.seen.length, 1);
    assert.match(r.stderr, /could not post the report to minion 7's chat \(HTTP 403\)/);
  } finally {
    refused.close();
  }
});

// The queued restart against a stand-in server and systemctl: commits good (last-good) and target (HEAD).
async function restartWith(name: string, health: (restarts: number, n: number, ctx: { good: string; target: string; pidFile: string }) => 'hang' | number | string | Promise<string>, extra: Record<string, string> | ((c: { good: string; target: string }) => Record<string, string>) = {}, goodFile?: string) {
  const live = join(root, `${name}-live`);
  const git = (...args: string[]) => execFileSync('git', ['-C', live, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', live]);
  if (goodFile) {
    mkdirSync(dirname(join(live, goodFile)), { recursive: true });
    writeFileSync(join(live, goodFile), '');
    git('add', goodFile);
  }
  git('commit', '-q', '--allow-empty', '-m', 'good');
  const good = git('rev-parse', 'HEAD');
  git('tag', 'last-good');
  git('commit', '-q', '--allow-empty', '-m', 'target');
  const target = git('rev-parse', 'HEAD');
  const bin = join(root, `${name}-bin`);
  const log = join(root, `${name}-systemctl.log`);
  mkdirSync(bin);
  const pidFile = join(root, `${name}-mainpid`);
  writeFileSync(pidFile, '100');
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >>'${log}'\n[ "$4" = EnvironmentFiles ] && echo "$TEST_ENVF (ignore_errors=no)" && exit 0\n[ "$2" = show ] && cat '${pidFile}'\nexit 0\n`, { mode: 0o755 });
  const sleeps = noting(bin, 'sleep', join(root, `${name}-sleeps`));
  const restarts = () => (existsSync(log) ? String(readFileSync(log, 'utf8').split(' restart ').length - 1) : '0');
  let n = 0;
  const state = join(live, '.git', 'cc-deploy');
  // What a waiting landing would see: the restart's phase at each request. Each report's answer is held until all
  // three minions' reports are in (or 5 s: posted one after another, the first would wait on the others for ever),
  // and each notes whether the restart still held the lock: letting go there has the next deploy find the unit
  // "already" queued, with its restart behind it.
  const phases = new Set<string>();
  const lockHeldAtReport: boolean[] = [];
  const held: (() => void)[] = [];
  let together = true;
  const srv = await standIn((req) => {
    try {
      phases.add(readFileSync(join(state, 'restart'), 'utf8').split('\n')[1]);
    } catch {}
    if (req.url === '/api/health') return health(Number(restarts()), ++n, { good, target, pidFile });
    lockHeldAtReport.push(spawnSync('flock', ['-n', join(state, 'restart.lock'), 'true']).status !== 0);
    return new Promise<string>((ok) => {
      const late = setTimeout(() => {
        together = false;
        ok('{}');
      }, 5000);
      held.push(() => {
        clearTimeout(late);
        ok('{}');
      });
      if (held.length === 3) for (const go of held) go();
    });
  });
  mkdirSync(state);
  writeFileSync(join(state, 'reporters'), `${srv.url} tok 9\n${srv.url} tok 10\n${srv.url} tok 11\n`);
  const copy = join(root, `${name}-deploy.sh`);
  cpSync(join(repo, 'tools', 'deploy.sh'), copy);
  try {
    const r = await promisify(execFile)('bash', [copy, 'restart'], {
      encoding: 'utf8',
      env: {
        ...hostEnv,
        PATH: `${bin}:${process.env.PATH}`,
        DEPLOY_LIVE: live,
        DEPLOY_DB: join(root, `${name}-no.db`),
        DEPLOY_NOW: '1',
        DEPLOY_URL: srv.url,
        DEPLOY_SERVICE: 'citadel-test',
        DEPLOY_REMOTE: '',
        DEPLOY_HEALTHY_WAIT: '3',
        DEPLOY_TEST_HEALTH_POLL: '0.1',
        DEPLOY_SETTLE: '0.5',
        ...(typeof extra === 'function' ? extra({ good, target }) : extra),
      },
    }).then(
      (o) => ({ status: 0, stderr: o.stderr }),
      (e) => ({ status: e.code as number, stderr: e.stderr as string }),
    );
    const reports = srv.seen.filter((s) => s.url === '/api/tickets/9/deploy').map((s) => ({ ...JSON.parse(s.body), at: s.at }));
    const healthAt = srv.seen.filter((s) => s.url === '/api/health').map((s) => s.at);
    return {
      ...r,
      good,
      target,
      reports,
      healthAt,
      phases: [...phases],
      lockHeldAtReport,
      together: () => together,
      noteLeft: existsSync(join(state, 'restart')),
      head: git('rev-parse', 'HEAD'),
      lastGood: git('rev-parse', 'last-good'),
      restarts: Number(restarts()),
      sleeps: sleeps(),
      systemctl: existsSync(log) ? readFileSync(log, 'utf8') : '',
    };
  } finally {
    srv.close();
  }
}

// F6: after a failed rollback the unit can read "active" while health is silent; the restart then waited its whole
// 2 h on a server that could not say whether a turn was running, with nothing logged.
test('a restart whose server stays up but silent stops waiting after a short while, says why, and restarts', { timeout: 60_000 }, async () => {
  const health = (commit: string) => JSON.stringify({ ok: true, commit });
  const r = await restartWith('silent', (restarts, _n, { target }) => (restarts >= 1 ? health(target) : 503), { DEPLOY_NOW: '', DEPLOY_IDLE_TRIES: '15', DEPLOY_IDLE_POLL: '0.2', DEPLOY_UNKNOWN_WAIT: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /the server has not answered for 1 s while its unit is up, so it can't say which turns are running: restarting now/);
  assert.equal(r.restarts, 1);
  assert.equal(r.lastGood, r.target);
});

test("a rollback stops the running turns only when last-good predates turn units, whatever its wrapper's name (#1343)", { timeout: 60_000 }, async () => {
  const health = (commit: string) => JSON.stringify({ ok: true, commit });
  const rollback = (restarts: number, _n: number, { good }: { good: string }) => (restarts >= 2 ? health(good) : 503);
  const stops = (r: { systemctl: string }) => r.systemctl.split('\n').filter((l) => /\bstop citadel-turn-/.test(l)).length;
  // The three restarts share nothing (each its own checkout, stand-in server and systemctl), so they run side by side.
  const wrappers = ['src/turn-wrapper.ts', 'src/turn-wrapper.mjs'];
  const [none, ...wrapped] = await Promise.all([restartWith('units-none', rollback), ...wrappers.map((wrapper) => restartWith(`units-${wrapper.split('.').pop()}`, rollback, {}, wrapper))]);
  assert.match(none.stderr, /last-good predates turn units/);
  assert.equal(stops(none), 1);
  wrapped.forEach((r, i) => {
    const wrapper = wrappers[i];
    assert.equal(r.head, r.good, r.stderr);
    assert.doesNotMatch(r.stderr, /predates turn units/, wrapper);
    assert.equal(stops(r), 0, `${wrapper}: ${r.systemctl}`);
  });
});

test('the restart checks health again a little after the first OK, and rolls back if it has gone (#520)', { timeout: 60_000 }, async () => {
  const health = (commit: string) => JSON.stringify({ ok: true, commit });
  // Healthy once, then gone (crashed in its first minute): the rollback path, as if the first check had failed.
  // Ask 1 is the warm handover's check (#1170), which this server, with no handover field, turns down.
  // Two restarts that share nothing run side by side.
  const [r, back] = await Promise.all([
    restartWith('gone', (restarts, n, { good, target }) => (restarts >= 2 ? health(good) : n <= 2 ? health(target) : 503)),
    restartWith('respawned', (restarts, n, { good, target, pidFile }) => {
      if (restarts === 1 && n === 3) writeFileSync(pidFile, '200'); // ask 1 is the warm handover's check
      return health(restarts >= 2 ? good : target);
    }),
  ]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /rolling back to last-good/);
  assert.equal(r.restarts, 2);
  assert.equal(r.head, r.good);
  assert.equal(r.lastGood, r.good);
  assert.equal(r.reports.length, 1);
  assert.equal(r.reports[0].ok, false);
  assert.match(r.reports[0].text, /answered healthy on it, then stopped answering or was restarted within 0\.5 s\. Rolled back to last-good/);
  // healthy() pauses DEPLOY_TEST_HEALTH_POLL s before each ask (1 s unset); the second check comes DEPLOY_SETTLE s after the first.
  assert.ok(r.sleeps.includes('0.1') && r.sleeps.includes('0.5') && !r.sleeps.includes('1'), r.sleeps.join(' '));
  // The drill's F4 (#553): waiting landings see the restart move, and its reports go out together, not one by one.
  assert.equal(r.phases.length, 3, r.phases.join(' | '));
  assert.match(r.phases[0], /^restarting citadel-test on [0-9a-f]{7} since \d\d:\d\d$/);
  assert.match(r.phases[1], /^rolling back to [0-9a-f]{7} since \d\d:\d\d$/);
  assert.match(r.phases[2], /^posting its reports since \d\d:\d\d$/);
  assert.deepEqual(r.lockHeldAtReport, [true, true, true], 'the restart still held the lock at each report');
  assert.ok(r.together(), 'all three reports were in before any was answered: posted at once');
  assert.equal(r.noteLeft, false);
  // Healthy at both checks, but systemd brought it back in between (Restart=always): it died, so it rolls back too.
  assert.equal(back.status, 1, back.stderr);
  assert.equal(back.lastGood, back.good);
  assert.match(back.reports[0].text, /stopped answering or was restarted/);
});

test('a server that is only slow at the second check is not rolled back, and the report waits for that check (#520)', { timeout: 60_000 }, async () => {
  const health = (commit: string) => JSON.stringify({ ok: true, commit });
  // The second check's first ask goes unanswered past health's limit (1 s here), as in a restart's busy first minute.
  // Ask 1 is the warm handover's check (#1170).
  // It answers when the ask after it arrives (curl gave up on it at 1 s and asked again), not on a timer: no guess at how long the wait is.
  let answerSlow = () => {};
  const r = await restartWith(
    'slow',
    (_restarts, n, { target }) => {
      if (n === 4) answerSlow();
      return n === 3 ? new Promise<string>((res) => (answerSlow = () => res(health(target)))) : health(target);
    },
    { DEPLOY_TEST_HEALTH_TIMEOUT: '1' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.restarts, 1);
  assert.equal(r.lastGood, r.target);
  assert.equal(r.reports.length, 1);
  assert.equal(r.reports[0].ok, true);
  assert.ok(r.healthAt.length >= 4 && r.healthAt[2] - r.healthAt[1] >= 500, 'checked again DEPLOY_SETTLE s after the first OK');
  assert.ok(r.reports[0].at > r.healthAt.at(-1)!, 'reported only after the second check');
  assert.deepEqual(r.lockHeldAtReport, [true, true, true], 'the restart still held the lock at each report');
  assert.equal(r.noteLeft, false);
});

// Roll back to last green (#1016): deploy.sh --to's restart carries DEPLOY_PIN, the commit it rolled back from. Healthy,
// it holds lands with <state>/bad until the fix (tools/land.sh bad_check, tagged "rollback" for its message) and pushes
// nothing; failed, it goes back to what ran, which main still holds, so there's nothing to hold.
test("a roll back's healthy restart holds lands until the fix, and a failed one holds nothing", { timeout: 60_000 }, async () => {
  const health = (commit: string) => JSON.stringify({ ok: true, commit });
  const from = 'f'.repeat(40);
  const bad = (name: string) => join(root, `${name}-live`, '.git', 'cc-deploy', 'bad');
  const ok = await restartWith('pinned', (_restarts, _n, { target }) => health(target), { DEPLOY_PIN: from });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.lastGood, ok.target);
  assert.match(readFileSync(bad('pinned'), 'utf8'), new RegExp(`^${from} ${ok.target} \\d+ ${from} rollback\\n$`));
  assert.match(ok.reports[0].text, /^Rolled back to [0-9a-f]{7} \"target\": the server restarted and is healthy\. Lands wait for the fix to fffffff\.$/);
  const failed = await restartWith('pinned-failed', (restarts, _n, { good }) => (restarts >= 2 ? health(good) : 503), { DEPLOY_PIN: from });
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.head, failed.good);
  assert.equal(existsSync(bad('pinned-failed')), false);
});

// #1271: a roll back's restart that finds the checkout moved off the commit it was queued for (a deploy that came while it
// waited) goes back to that commit, so it never calls another commit "Rolled back" or holds lands on the wrong files.
test("a roll back's restart goes back to the commit it was queued for when the checkout moved under it", { timeout: 60_000 }, async () => {
  const health = (commit: string) => JSON.stringify({ ok: true, commit });
  const from = 'f'.repeat(40);
  const r = await restartWith(
    'pinned-moved',
    (_restarts, _n, { good }) => health(good),
    ({ good }) => ({ DEPLOY_PIN: from, DEPLOY_TARGET: good }),
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /the checkout moved to [0-9a-f]{7} "target" while this roll back's restart waited; putting it back on [0-9a-f]{7} "good"/);
  assert.equal(r.head, r.good);
  assert.equal(r.lastGood, r.good);
  assert.match(r.reports[0].text, /^Rolled back to [0-9a-f]{7} "good": the server restarted and is healthy\./);
  assert.match(readFileSync(join(root, 'pinned-moved-live', '.git', 'cc-deploy', 'bad'), 'utf8'), new RegExp(`^${from} ${r.good} \\d+ ${from} rollback\\n$`));
});

// #1170: a deploy hands over warm when the running server can (its health has a handover field), and restarts as
// before when it is off, refused, too slow, or the server predates it.
test('a deploy hands over warm, and restarts as before when the handover is off, refused, slow or unknown (#1170)', { timeout: 120_000 }, async () => {
  const health = (commit: string, handover?: string) => JSON.stringify({ ok: true, commit, handover });
  const killed = (name: string) => {
    try {
      return readFileSync(join(root, `${name}-systemctl.log`), 'utf8').includes('kill -s USR2 --kill-whom=main citadel-test');
    } catch {
      return false;
    }
  };

  // Taken: the new process answers from the target, and nothing restarts.
  const taken = await restartWith('warm', (_restarts, _n, { good, target, pidFile }) => {
    if (!killed('warm')) return health(good, 'refused 1 an old one'); // an earlier refusal doesn't stop a new try
    writeFileSync(pidFile, '200');
    return health(target, 'ready');
  });
  assert.equal(taken.status, 0, taken.stderr);
  assert.equal(taken.restarts, 0, taken.systemctl);
  assert.equal(taken.lastGood, taken.target);

  // Refused (the copy's schema differs): restart at once, with the reason.
  const refused = await restartWith(
    'warm-refused',
    (restarts, _n, { good, target }) => {
      if (restarts >= 1) return health(target, 'ready');
      return health(good, killed('warm-refused') ? `refused ${Date.now()} the new code changes the database schema` : 'ready');
    },
    { DEPLOY_HANDOVER_WAIT: '60' },
  );
  assert.equal(refused.status, 0, refused.stderr);
  assert.match(refused.stderr, /warm handover refused: the new code changes the database schema, so restarting/);
  assert.equal(refused.restarts, 1);

  // Never finishes: restart after HANDOVER_WAIT.
  const slow = await restartWith('warm-slow', (restarts, _n, { good, target }) => health(restarts >= 1 ? target : good, 'ready'), { DEPLOY_HANDOVER_WAIT: '1' });
  assert.equal(slow.status, 0, slow.stderr);
  assert.match(slow.stderr, /warm handover didn't finish in 1 s, so restarting/);
  assert.equal(slow.restarts, 1);

  // Off: one file in the deploy's state folder.
  const off = await restartWith(
    'warm-off',
    (restarts, _n, { good, target }) => health(restarts >= 1 ? target : good, 'ready'),
    () => {
      writeFileSync(join(root, 'warm-off-live', '.git', 'cc-deploy', 'no-handover'), '');
      return {};
    },
  );
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stderr, /warm handover is off/);
  assert.equal(killed('warm-off'), false);
  assert.equal(off.restarts, 1);

  // The env file: the new server takes the old one's environment, so an edit since the last cold restart restarts.
  const envf = join(root, 'warm-env-file');
  writeFileSync(envf, 'X=1\n');
  const edited = await restartWith('warm-env', (restarts, _n, { good, target }) => health(restarts >= 1 ? target : good, 'ready'), { TEST_ENVF: envf });
  assert.equal(edited.status, 0, edited.stderr);
  assert.match(edited.stderr, /warm-env-file changed since the last restart, so restarting/);
  assert.equal(killed('warm-env'), false);
  assert.equal(edited.restarts, 1);
  // ...and one older than that restart hands over.
  const kept = await restartWith(
    'warm-env-old',
    (_restarts, _n, { good, target, pidFile }) => {
      if (!killed('warm-env-old')) return health(good, 'ready');
      writeFileSync(pidFile, '200');
      return health(target, 'ready');
    },
    () => {
      utimesSync(envf, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      writeFileSync(join(root, 'warm-env-old-live', '.git', 'cc-deploy', 'cold-restart'), '');
      return { TEST_ENVF: envf };
    },
  );
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(kept.restarts, 0, kept.systemctl);

  // A server from before handovers: no field, so no USR2 (it would kill it).
  const old = await restartWith('warm-old', (restarts, _n, { good, target }) => health(restarts >= 1 ? target : good));
  assert.equal(old.status, 0, old.stderr);
  assert.equal(killed('warm-old'), false);
  assert.equal(old.restarts, 1);
});

// #2988, #3093: 96 % CPU pressure and a load of 62 with 6.5 of 16 cores in use held a finished ship on Dec 29. Each health ask is 6 s of
// the box's counters, so the looks between them measure it.
test('a restart is not held by CPU pressure or load while cores are free, and is on a busy box (#2988, #3093)', { timeout: 120_000 }, async () => {
  const run = (name: string, busyCores: number) => {
    const proc = join(root, `${name}-proc`);
    mkdirSync(proc);
    let secs = 0;
    const tick = () => {
      secs += 6;
      writeFileSync(join(proc, 'stat.new'), `cpu  ${busyCores * secs * 100} 0 0 ${(16 - busyCores) * secs * 100} 0 0 0 0 0 0\n${'cpu0 0 0 0 0 0 0 0 0 0 0\n'.repeat(16)}`);
      renameSync(join(proc, 'stat.new'), join(proc, 'stat'));
    };
    tick();
    writeFileSync(join(proc, 'cpu'), 'some avg10=96.00 avg60=96.21 avg300=1.00 total=1\n');
    writeFileSync(join(proc, 'loadavg'), '62.12 28.00 20.00 3/2454 1\n');
    writeFileSync(join(proc, 'cpuinfo'), 'processor\t: 0\n\n'.repeat(16));
    return restartWith(
      name,
      (restarts, _n, c) => {
        tick();
        return JSON.stringify({ ok: true, commit: restarts >= 1 ? c.target : c.good, interruptible: 0 });
      },
      {
        DEPLOY_NOW: '',
        DEPLOY_IDLE_POLL: '0.2',
        DEPLOY_TEST_IDLE_RECHECK: '0',
        DEPLOY_PRESSURE_HOLD: '1',
        DEPLOY_TEST_PSI_CPU: join(proc, 'cpu'),
        DEPLOY_TEST_PSI_MEMORY: join(proc, 'none'),
        DEPLOY_TEST_PROC: proc,
      },
    );
  };
  const [idle, busy] = await Promise.all([run('idle-cores', 6.5), run('busy-cores', 15)]);
  assert.equal(idle.status, 0, idle.stderr);
  assert.doesNotMatch(idle.stderr, /starved/);
  assert.equal(idle.restarts, 1);
  assert.equal(busy.status, 0, busy.stderr);
  assert.match(busy.stderr, /the box is starved \(CPU pressure 96%\), so the restart waits/);
  assert.match(busy.reports[0].text, /The restart held [1-9]\d* s for a starved box, CPU pressure 96%, then went anyway\./);
});

// #1417: once no turn would be cut off, a box starved by src/pressure.ts's line (CPU "some avg60" at 50 %, memory at 20 %)
// holds the restart, at most DEPLOY_PRESSURE_HOLD s, then it goes anyway and says so in the report and the ship log. A roll
// back, a fix's restart (<state>/urgent) and one while lands wait for a fix (<state>/bad) never wait.
test('a restart waits for a starved box at most its hold, then goes anyway and says so; roll backs and fixes never wait (#1417)', { timeout: 120_000 }, async () => {
  const psi = (name: string, cpu: number, mem = 0) => {
    const f = (kind: string, v: number) => {
      const p = join(root, `${name}-psi-${kind}`);
      writeFileSync(p, `some avg10=${v}.00 avg60=${v}.21 avg300=1.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
      return p;
    };
    return { DEPLOY_TEST_PSI_CPU: f('cpu', cpu), DEPLOY_TEST_PSI_MEMORY: f('mem', mem) };
  };
  const shared = (name: string) => join(root, `${name}-shared`);
  const state = (name: string) => join(root, `${name}-live`, '.git', 'cc-deploy');
  const waiting = { DEPLOY_NOW: '', DEPLOY_IDLE_POLL: '0.2', DEPLOY_TEST_IDLE_RECHECK: '0' };
  const health = (restarts: number, { good, target }: { good: string; target: string }) => JSON.stringify({ ok: true, commit: restarts >= 1 ? target : good, interruptible: 0 });
  const restartLine = (name: string) =>
    readdirSync(join(shared(name), 'retro-log'))
      .flatMap((d) => readFileSync(join(shared(name), 'retro-log', d, 'land.md'), 'utf8').split('\n'))
      .filter((l) => l.includes(' · restart · '));

  // Starved past the hold: it goes anyway, and the report and the ship log say so.
  const anyway = await restartWith('starved', (restarts, _n, c) => health(restarts, c), { ...waiting, ...psi('starved', 63), DEPLOY_PRESSURE_HOLD: '1', COORDINATOR_SHARED_DIR: shared('starved') });
  assert.equal(anyway.status, 0, anyway.stderr);
  assert.match(anyway.stderr, /the box is starved \(CPU pressure 63%\), so the restart waits for it to ease, at most 0 min, then goes anyway/);
  assert.match(anyway.stderr, /the box is still starved \(CPU pressure 63%\) after [1-9]\d* s in all: restarting anyway/);
  assert.equal(anyway.restarts, 1);
  assert.equal(anyway.lastGood, anyway.target);
  assert.match(anyway.reports[0].text, /^Deployed [0-9a-f]{7} "target": the server restarted and is healthy\. The restart held [1-9]\d* s for a starved box, CPU pressure 63%, then went anyway\./);
  assert.match(restartLine('starved')[0], /· restart · live · held [1-9]\d* s for a starved box, CPU pressure 63%, then went anyway$/);
  assert.equal(existsSync(join(state('starved'), 'hold')), false, 'the hold note goes once it ends');

  // The box eases during the hold: it goes then, before the hold is out. The hold note says when it would go at the latest.
  let latest = 0;
  const eased = await restartWith(
    'eased',
    (restarts, _n, c) => {
      const hold = join(state('eased'), 'hold');
      if (!latest && existsSync(hold)) {
        latest = Number(readFileSync(hold, 'utf8').split(' ')[0]);
        writeFileSync(join(root, 'eased-psi-cpu'), 'some avg10=5.00 avg60=5.00 avg300=1.00 total=1\n');
      }
      return health(restarts, c);
    },
    { ...waiting, ...psi('eased', 63), DEPLOY_PRESSURE_HOLD: '600', COORDINATOR_SHARED_DIR: shared('eased') },
  );
  assert.equal(eased.status, 0, eased.stderr);
  assert.ok(latest > Date.now() / 1000 + 500, `the hold note names its latest go, 600 s on: ${latest}`);
  assert.doesNotMatch(eased.stderr, /restarting anyway/);
  assert.equal(eased.restarts, 1);
  assert.match(eased.reports[0].text, /The restart held \d+ s for a starved box\./);
  assert.match(restartLine('eased')[0], /· restart · live · held \d+ s for a starved box$/);

  // A turn starts during the hold: the hold's note goes at once (it would promise a time the turn's wait doesn't keep),
  // and the report counts only the starved wait. The box eases while the turn runs, and it restarts once the turn ends.
  let phase = 0;
  let noteDuringTurn: boolean | undefined;
  const turned = await restartWith(
    'turned',
    (restarts, _n, c) => {
      const hold = join(state('turned'), 'hold');
      if (restarts === 0 && phase === 0 && existsSync(hold)) phase = 1;
      else if (phase === 1) {
        noteDuringTurn = existsSync(hold);
        writeFileSync(join(root, 'turned-psi-cpu'), 'some avg10=5.00 avg60=5.00 avg300=1.00 total=1\n');
        phase = 2;
      } else if (phase === 2) phase = 3;
      return restarts === 0 && (phase === 1 || phase === 2) ? JSON.stringify({ ok: true, commit: c.good, interruptible: 1 }) : health(restarts, c);
    },
    { ...waiting, ...psi('turned', 63), DEPLOY_PRESSURE_HOLD: '600', COORDINATOR_SHARED_DIR: shared('turned') },
  );
  assert.equal(turned.status, 0, turned.stderr);
  assert.equal(noteDuringTurn, false, 'the hold note goes once a turn starts');
  assert.match(turned.stderr, /waiting for 1 running turn a restart would cut off/);
  assert.equal(turned.restarts, 1);
  assert.match(restartLine('turned')[0], /· restart · live · held \d+ s for a starved box$/);

  // A box that stays starved while turns keep starting: each turn ends one stretch of holding and the next starved look
  // starts another, but HOLD caps the stretches together, so it still goes anyway (ultra review 2026-11-23, fix B). Before,
  // each stretch got a fresh HOLD and held polls didn't count toward IDLE_TRIES, so it waited until the turn polls ran
  // out and gave up with nothing live.
  // The hold counts whole seconds, so a turn starts only once a stretch is over 1 s old: each stretch then counts at least 1.
  // Stretches of 0.25 s in a cycle near 0.5 s could all miss the second's tick: 6.6 s held counted as 0, and it gave up (#2863).
  // A hold of 4 s is more than one such stretch counts, so only the stretches together reach it.
  let brokenUp = 0;
  const flickering = (restarts: number, _n: number, c: { good: string; target: string }) => {
    const note = statSync(join(state('flicker'), 'hold'), { throwIfNoEntry: false });
    if (restarts > 0 || !note || Date.now() - note.mtimeMs <= 1100) return health(restarts, c);
    brokenUp++;
    return JSON.stringify({ ok: true, commit: c.good, interruptible: 1 });
  };
  const flicker = await restartWith('flicker', flickering, {
    ...waiting,
    ...psi('flicker', 63),
    DEPLOY_PRESSURE_HOLD: '4',
    DEPLOY_IDLE_TRIES: '30',
    COORDINATOR_SHARED_DIR: shared('flicker'),
  });
  assert.equal(flicker.status, 0, flicker.stderr);
  assert.ok(brokenUp > 0, 'a turn broke up the hold');
  assert.doesNotMatch(flicker.stderr, /Gave up/);
  assert.match(flicker.stderr, /the box is still starved \(CPU pressure 63%\) after (?:[4-9]|\d{2,}) s in all: restarting anyway/);
  assert.equal(flicker.restarts, 1);
  assert.match(restartLine('flicker')[0], /· restart · live · held (?:[4-9]|\d{2,}) s for a starved box, CPU pressure 63%, then went anyway$/);

  // Two stretches with a turn between, then the box eases: the report counts both (#3093: it gave the first alone, 255 s of a wait of
  // about 11 minutes). Each stretch lasts over 2 s, so together they are at least 4 and the first alone is not.
  let stretch = 0;
  let turnAsks = 0;
  let firstHeld = 0;
  const twice = await restartWith(
    'twice',
    (restarts, _n, c) => {
      const note = statSync(join(state('twice'), 'hold'), { throwIfNoEntry: false });
      if (restarts > 0) return health(restarts, c);
      if (turnAsks > 0) {
        turnAsks--;
        return JSON.stringify({ ok: true, commit: c.good, interruptible: 1 });
      }
      if (note && Date.now() - note.mtimeMs > 2100) {
        if (++stretch === 1) {
          firstHeld = Date.now() - note.mtimeMs;
          turnAsks = 1;
          return JSON.stringify({ ok: true, commit: c.good, interruptible: 1 });
        }
        writeFileSync(join(root, 'twice-psi-cpu'), 'some avg10=5.00 avg60=5.00 avg300=1.00 total=1\n');
      }
      return health(restarts, c);
    },
    { ...waiting, ...psi('twice', 63), DEPLOY_PRESSURE_HOLD: '600', COORDINATOR_SHARED_DIR: shared('twice') },
  );
  assert.equal(twice.status, 0, twice.stderr);
  const held = Number(/· held (\d+) s for a starved box$/.exec(restartLine('twice')[0])?.[1]);
  assert.ok(held >= firstHeld / 1000 + 1, `both stretches: ${held} s, the first alone ${firstHeld / 1000} s`);

  // Memory pressure at its line starves the box too.
  const mem = await restartWith('starved-mem', (restarts, _n, c) => health(restarts, c), { ...waiting, ...psi('starved-mem', 10, 25), DEPLOY_PRESSURE_HOLD: '1' });
  assert.equal(mem.status, 0, mem.stderr);
  assert.match(mem.stderr, /the box is starved \(memory pressure 25%\)/);

  // Never held: under the line, a roll back, a fix's restart, a restart while lands wait for a fix.
  const quiet = async (name: string, cpu: number, extra: Record<string, string> = {}, file?: string) => {
    const r = await restartWith(
      name,
      (restarts, _n, c) => health(restarts, c),
      () => {
        if (file) writeFileSync(join(state(name), file), file === 'bad' ? `${'e'.repeat(40)} x 1 y\n` : '');
        return { ...waiting, ...psi(name, cpu), DEPLOY_PRESSURE_HOLD: '600', ...extra };
      },
    );
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /starved/, name);
    assert.equal(r.restarts, 1, name);
    return r;
  };
  await quiet('calm', 49);
  const rollBack = await quiet('starved-rollback', 90, { DEPLOY_PIN: 'f'.repeat(40) });
  assert.match(rollBack.reports[0].text, /^Rolled back to /);
  await quiet('starved-fix', 90, {}, 'urgent');
  assert.equal(existsSync(join(state('starved-fix'), 'urgent')), false, "a fix's mark is used up by the restart that carries it");
  await quiet('starved-bad', 90, {}, 'bad');
});
