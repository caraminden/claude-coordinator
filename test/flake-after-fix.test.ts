import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { FlakeFixes } from '../src/flake-fixes.ts';
import { latestFix } from '../src/flakes.ts';
import { projectRoutes } from '../src/routes/projects.ts';

// A sighting counts against a test file only if it ran on code holding the file's latest fix (#2640): twice (Nov 25, Dec 2)
// minions were started on files whose every red came from code older than a fix already on main. A row with its commit is
// judged by git ancestry, one without by its time against the fix commit's. Pre-fix rows are kept and shown apart.
const root = mkdtempSync(join(tmpdir(), 'flake-after-fix-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const store = new Store(join(root, 'coordinator.db'));
const HOUR = 3_600_000;
const FILE = 'test/x.test.ts';

/** A repo whose main has the file's first version (`old`) then its fix (`fix`, committed `fixAt`), and a branch made from `old` later (`stale`): it lacks the fix though it ran after it. */
function repo(name: string, fixAt: number) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'test'), { recursive: true });
  const git = (args: string[], at = Date.now()) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `@${Math.floor(at / 1000)}`, GIT_COMMITTER_DATE: `@${Math.floor(at / 1000)}` } }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  writeFileSync(join(dir, FILE), 'flaky\n');
  git(['add', '.']);
  git(['commit', '-qm', 'old'], fixAt - 5 * HOUR);
  const old = git(['rev-parse', 'HEAD']);
  writeFileSync(join(dir, FILE), 'fixed\n');
  git(['commit', '-qam', 'fix'], fixAt);
  const fix = git(['rev-parse', 'HEAD']);
  git(['checkout', '-qb', 'stale', old]);
  writeFileSync(join(dir, 'other.txt'), 'x\n');
  git(['add', '.']);
  git(['commit', '-qm', 'stale work'], fixAt + HOUR);
  const stale = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', 'main']);
  return { dir, old, fix, stale };
}

/** A scheme whose repo is `dir`. */
function scheme(name: string, dir: string) {
  const p = store.createProject(name, null);
  store.setProjectRepoDir(p.id, dir);
  return store.getProject(p.id)!;
}

const sight = (projectId: number, commit: string | null, at: number) => store.addFlakeEvents(projectId, null, commit, at, [{ file: FILE, source: 'in CI', detail: '' }]);

async function health(projectId: number, repoDir: string) {
  const route = projectRoutes.find((r) => r.method === 'GET' && r.path === '/api/projects/:project/test-health')!;
  let body = '';
  const res = { destroyed: false, writeHead() {}, end: (b: Buffer | string) => (body += b), setHeader() {}, on() {} };
  const app = { store, dataDir: root, ciHealth: null, fastMode: null };
  const project = { ...store.getProject(projectId)!, repo_dir: repoDir, land_mode: 'land' };
  await route.handler({ res, app, project } as never);
  return JSON.parse(body) as { flakes: { file: string; count: number; before: number }[]; beforeFix: { file: string; before: number }[] };
}

test("the Test health tab counts a file's sightings only on code holding its latest fix; the older ones are counted apart", async () => {
  const now = Date.now();
  const r = repo('tab', now - 2 * HOUR);
  const p = scheme('Tab', r.dir);
  for (const h of [1.5, 1, 0.5]) sight(p.id, r.stale, now - h * HOUR); // after the fix in time, but on a branch without it
  sight(p.id, null, now - 3 * HOUR); // no commit, before the fix's time
  sight(p.id, r.old, now - 4 * HOUR);
  let tab = await health(p.id, r.dir);
  assert.deepEqual(tab.flakes, [], 'every sighting predates the fix: no flaky file');
  assert.deepEqual(
    tab.beforeFix.map((f) => [f.file, f.before]),
    [[FILE, 5]],
    'kept, and counted as before the fix',
  );

  sight(p.id, r.fix, now - 0.2 * HOUR);
  sight(p.id, null, now - 0.1 * HOUR); // no commit, after the fix's time: counts
  tab = await health(p.id, r.dir);
  assert.deepEqual(
    tab.flakes.map((f) => [f.file, f.count, f.before]),
    [[FILE, 2, 5]],
  );
  assert.deepEqual(tab.beforeFix, []);
});

test('the auto-start counts only sightings on code holding the fix: pre-fix ones start no minion, three after it start one', async () => {
  const now = Date.now();
  const r = repo('start', now - 2 * HOUR);
  const p = scheme('Start', r.dir);
  for (const h of [1.5, 1, 0.5]) sight(p.id, r.stale, now - h * HOUR);
  sight(p.id, null, now - 3 * HOUR);
  const started: string[] = [];
  const fx = new FlakeFixes({
    store,
    sharedDir: () => null,
    runs: async () => [],
    jobs: async () => [],
    now: () => now,
    start: async (_p, b) => (started.push(b.message), { id: store.createTicket({ project_id: p.id, title: b.title, permission_mode: 'x', created_by: 'T' }).id }),
  });
  await fx.escalate(p, now);
  assert.deepEqual(started, [], 'four sightings, none on code with the fix');

  for (const h of [0.3, 0.2, 0.1]) sight(p.id, r.fix, now - h * HOUR);
  await fx.escalate(p, now);
  assert.equal(started.length, 1, 'three after the fix start one');
  assert.match(started[0], /passed alone 3 times in the last 14 days/, 'its brief counts the three after the fix, not the four before');
});

test('a held fix reopens only on a sighting from code holding its fix', async () => {
  const now = Date.now();
  const r = repo('held', now - 2 * HOUR);
  const p = scheme('Held', r.dir);
  const done = store.createTicket({ project_id: p.id, title: 'old fix', permission_mode: 'x', created_by: 'T' });
  store.updateTicket(done.id, { status: 'closed' });
  store.addFlakeFix(p.id, FILE, done.id, now - 6 * HOUR, { state: 'held', held_at: now - 3 * HOUR });
  sight(p.id, r.stale, now - HOUR); // after the proof, but without the fix
  const started: string[] = [];
  const fx = new FlakeFixes({
    store,
    sharedDir: () => null,
    runs: async () => [],
    jobs: async () => [],
    now: () => now,
    start: async (_p, b) => (started.push(b.title), { id: store.createTicket({ project_id: p.id, title: b.title, permission_mode: 'x', created_by: 'T' }).id }),
  });
  await fx.escalate(p, now);
  assert.deepEqual(started, []);
  assert.equal(store.flakeFix(p.id, FILE)?.state, 'held');
  sight(p.id, r.fix, now - 0.5 * HOUR);
  await fx.escalate(p, now);
  assert.equal(started.length, 1, 'one on the fixed code reopens it');
});

test("a fix minion's shipped branch is the file's latest fix when it is newer than the file's own last commit (a fix in the code under test)", async () => {
  const now = Date.now();
  const r = repo('branch', now - 4 * HOUR);
  const git = (args: string[], at: number) => execFileSync('git', args, { cwd: r.dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `@${Math.floor(at / 1000)}`, GIT_COMMITTER_DATE: `@${Math.floor(at / 1000)}` } }).trim();
  git(['checkout', '-qb', 'ticket/9-fix', 'main'], now);
  writeFileSync(join(r.dir, 'src.txt'), 'the code under test, fixed\n');
  git(['add', '.'], now);
  git(['commit', '-qm', 'fix the code under test'], now - HOUR);
  const tip = git(['rev-parse', 'HEAD'], now);
  git(['checkout', '-q', 'main'], now);
  assert.equal((await latestFix(r.dir, FILE, 'ticket/9-fix'))?.sha, r.fix, "not on main yet: the file's own commit");
  git(['merge', '-q', '--ff-only', 'ticket/9-fix'], now);
  assert.deepEqual(await latestFix(r.dir, FILE, 'ticket/9-fix'), { sha: tip, at: Math.floor((now - HOUR) / 1000) * 1000 }, 'shipped: its tip');
  assert.equal((await latestFix(r.dir, FILE, null))?.sha, r.fix, "no fix minion: the file's own commit");
});

test('reading the Test health tab again starts one git, however many flaky files it lists (#3248)', async () => {
  const r = repo('many', Date.now() - 2 * HOUR);
  const p = scheme('Many', r.dir);
  const files = Array.from({ length: 30 }, (_, i) => ({ file: `test/${i}.test.ts`, source: 'in CI', detail: '' }));
  store.addFlakeEvents(p.id, null, null, Date.now(), files);
  await health(p.id, r.dir);
  const bin = join(root, 'bin');
  const log = join(root, 'git.log');
  mkdirSync(bin);
  writeFileSync(log, '');
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.equal((await health(p.id, r.dir)).flakes.length, 10);
  } finally {
    process.env.PATH = path;
  }
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['rev-parse -q --verify refs/heads/main']);
});
