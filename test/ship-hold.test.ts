import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { Armed } from '../src/armed-handoff.ts';
import { armedKey, ciReadKey, SWITCHED_KEY } from '../src/db-keys.ts';
import { Store } from '../src/db.ts';
import type { App } from '../src/http.ts';
import { LastGreen } from '../src/last-green.ts';
import { RISK_KINDS } from '../src/risk-kinds.ts';
import { asksAnyway, CLEAN_MS, RED_HOLD_MS, riskFiles, SETTLED_MS, ShipHolds, shipCheck, UNREAD_MS, WORSE_MAX_MS } from '../src/ship-hold.ts';
import { git } from './git.ts';
import { addReview, agentToken, bootServer, type Booted, lines, releaseFake, stopProcs, tempRoot, until } from './helpers.ts';
import { fake as stand } from './typed.ts';

// #2848 (Cara, 2026-12-22, "everything autoships unless we are hitting certain thresholds of issues with deployments and
// then autoships are held until the deployment pipeline cleans up"): a high-risk change ships with no card while ships and
// main are healthy, waits while either is in trouble, and always asks for the kinds she named.
const tmp = tempRoot('ship-hold-');
const root = tmp.dir;
const MIN = 60_000;
after(() => tmp.teardown());

let dbs = 0;
/** A scheme on `auto` with a green on record, GitHub read just now, and a clock. `own`: this server runs its code. */
function holds(own = false) {
  const store = new Store(join(root, `u-${++dbs}.db`));
  const scheme = store.createProject('Peek', null);
  const clock = { now: Date.parse('2026-12-22T20:00:00Z') };
  const at = { reds: [] as { at: number }[], fixes: [] as { project: number; ticket: number }[], newest: clock.now - 60 * MIN, worse: [] as string[], told: [] as string[], boot: 0 };
  store.setSetting(`last-green:${scheme.id}`, { sha: 'a'.repeat(40), at: clock.now });
  const read = () => store.setSetting(ciReadKey(scheme.id), clock.now);
  read();
  const h = new ShipHolds({
    store,
    fastReds: () => at.reds,
    redFixes: () => at.fixes,
    server: () => (own ? { newest: at.newest, worse: (_at, names) => names.filter((n) => at.worse.includes(n)) } : null),
    get bootAt() {
      return at.boot;
    },
    now: () => clock.now,
    changed: () => {},
    tell: (_id, text) => void at.told.push(text),
  });
  /** `ms` later, with GitHub read again. */
  const later = (ms: number) => {
    clock.now += ms;
    read();
  };
  const red = (file = 'tests.yml') => store.setSetting(`ci-health:red:${scheme.id}`, { [file]: { run: 1, at: new Date(clock.now).toISOString(), file } });
  const boot = (ms: number) => void (at.boot = ms);
  return { store, id: scheme.id, h, clock, at, later, boot, red, green: () => store.setSetting(`ci-health:red:${scheme.id}`, {}) };
}

test('main red for 30 minutes holds, one note is left, and green tests end it', () => {
  const { h, id, red, green, later, at } = holds();
  assert.equal(h.check(id), null);
  red();
  later(RED_HOLD_MS - 1);
  assert.equal(h.check(id), null, 'a red just under 30 minutes is no trouble yet');
  later(1);
  assert.equal(h.check(id)?.why, 'tests are red on main');
  assert.deepEqual(h.view(id), { state: 'held', line: 'Held since 12:30 PM PST: tests are red on main. Ends when they pass.' });
  later(MIN);
  h.check(id);
  assert.equal(at.told.length, 1, 'one note as it starts');
  assert.match(at.told[0], /Low and medium ones ship as usual/);
  green();
  assert.equal(h.check(id), null);
  assert.equal(h.view(id)?.state, 'healthy');
  assert.equal(at.told.length, 1);
});

test("a red pinned by fast mode counts, and a flake proof's red doesn't", () => {
  const { h, id, red, later, at, clock } = holds();
  red('flake-proof.yml');
  later(RED_HOLD_MS);
  assert.equal(h.check(id), null);
  at.reds.push({ at: clock.now - RED_HOLD_MS });
  assert.equal(h.check(id)?.why, 'tests are red on main');
});

test("only the workflows its ship branches run count as a scheme's tests, and main's newest commit has to finish them", () => {
  const { h, id, store, red, green, later } = holds();
  const run = (branch: string, file: string, status: string, sha = 'a') => ({ head_sha: sha, head_branch: branch, workflow_id: 1, status, conclusion: null, created_at: '', file });
  red('desktop.yml');
  later(RED_HOLD_MS);
  assert.ok(h.check(id), 'none seen yet: any red counts');
  h.sawRuns(id, 'a', [run('land/ticket/1-x', 'ci.yml', 'completed'), run('main', 'desktop.yml', 'in_progress')]);
  assert.equal(h.check(id), null, 'a packaging run is not its tests, red or still going');
  store.setProjectSettings(id, { ci_watch: 'desktop.yml' });
  assert.equal(h.check(id)?.why, 'tests are red on main', 'unless its members watch it');
  store.setProjectSettings(id, { ci_watch: '' });
  h.check(id);
  red('ci.yml');
  later(RED_HOLD_MS);
  assert.equal(h.check(id)?.why, 'tests are red on main');
  green();
  h.sawRuns(id, 'b', [run('main', 'ci.yml', 'in_progress', 'b')]);
  assert.match(h.check(id)!.why, /newest commit is still being tested/);
  h.sawRuns(id, 'b', [run('main', 'ci.yml', 'completed', 'b')]);
  assert.equal(h.check(id), null);
  h.sawRuns(id, 'c', [run('main', 'ci.yml', 'queued', 'c')]);
  assert.equal(h.check(id), null, 'a run under way starts no hold');
});

test('a new red during a hold keeps it, however young', () => {
  const { h, id, red, later } = holds();
  h.deployEnded(id, 'web', false, null);
  const first = h.check(id)!;
  assert.equal(first.why, 'the last deploy of web failed');
  h.deployEnded(id, 'web', true, null);
  red();
  later(MIN);
  const next = h.check(id)!;
  assert.equal(next.why, 'tests are red on main');
  assert.equal(next.since, first.since, 'the same hold');
});

test('a failed deploy holds until one of the same thing works', () => {
  const { h, id } = holds();
  h.deployEnded(id, 'web', false, 7);
  h.deployEnded(id, 'api', true, null);
  assert.equal(h.check(id)?.why, 'the last deploy of web failed');
  assert.ok(h.fixing(id, 7), 'the minion whose deploy failed passes');
  assert.ok(!h.fixing(id, 8));
  h.deployReported(id, 'web', 7, true, 'Nothing to deploy');
  assert.ok(h.check(id), 'a report of nothing deployed proves nothing');
  h.deployReported(id, 'web', 7, true, 'Deployed abc1234: front end only, no restart.');
  assert.ok(h.check(id), 'nor does one with no restart');
  h.deployReported(id, 'web', 7, true, 'Deployed abc1234: the server restarted and is healthy.');
  assert.equal(h.check(id), null);
});

test('a failed restart reported to each minion in it lets through the one whose commit is the tip, and one that gave up is no failure', () => {
  const { h, id } = holds();
  h.deployReported(id, 'citadel', 7, false, 'Gave up after 20 min waiting for the turns a restart would cut off');
  assert.equal(h.check(id), null);
  h.deployReported(id, 'citadel', 7, false, 'Deploy of abc1234 failed: no health.');
  h.deployReported(id, 'citadel', 8, false, 'Deploy of abc1234 failed: no health. This restart was for your def5678 and the newer commits up to abc1234.');
  assert.ok(h.check(id));
  assert.ok(h.fixing(id, 7));
  assert.ok(!h.fixing(id, 8));
});

test('a rolled-back app holds until its fix is live', () => {
  const { h, id, store } = holds();
  const green = new LastGreen(store);
  green.pin(id + 1, 'app:web', { sha: 'b'.repeat(40), from: 'c'.repeat(40) } as Parameters<LastGreen['pin']>[2]);
  assert.equal(h.check(id), null, "another scheme's rolled-back app holds nothing here");
  green.pin(id, 'app:web', { sha: 'b'.repeat(40), from: 'c'.repeat(40) } as Parameters<LastGreen['pin']>[2]);
  assert.equal(h.check(id)?.why, 'web was rolled back');
  green.unpin(id, 'app:web');
  assert.equal(h.check(id), null);
});

test('here, a confirmed rise holds until the readings are down and the newest deploy has run clean for 20 minutes', () => {
  const { h, id, at, clock, later } = holds(true);
  at.newest = clock.now - 5 * MIN;
  assert.equal(h.check(id), null, 'a young deploy alone starts no hold');
  h.gotWorse(id, { at: at.newest, names: ['server errors'], tickets: [9] });
  assert.equal(h.check(id)?.why, 'server errors went up after a deploy');
  assert.ok(h.fixing(id, 9));
  at.newest = clock.now;
  later(CLEAN_MS - 1);
  assert.ok(h.check(id), 'the fix is still proving itself');
  at.worse = ['server errors'];
  later(1);
  assert.equal(h.check(id)?.why, 'server errors went up after a deploy');
  at.worse = [];
  assert.equal(h.check(id), null);
  at.worse = ['server errors'];
  assert.equal(h.check(id), null, 'a rise that ended is forgotten: the same readings later start no hold');
});

test('here, a red that goes green still waits for the newest deploy to run clean', () => {
  const { h, id, at, clock, later, red, green } = holds(true);
  red();
  later(RED_HOLD_MS);
  assert.ok(h.check(id));
  green();
  at.newest = clock.now;
  assert.match(h.view(id)!.line, /red on main/);
  assert.equal(h.view(id)!.watched, true, 'the page names the watch here only');
  const proving = h.check(id)!;
  assert.match(proving.why, /newest deploy is proving itself/);
  assert.equal(proving.ends, 'at 12:50 PM PST if it runs clean');
  later(CLEAN_MS);
  assert.equal(h.check(id), null);
});

test('readings still up a day later are the new normal', () => {
  const { h, id, at, clock, later } = holds(true);
  h.gotWorse(id, { at: clock.now, names: ['stalls'], tickets: [] });
  at.worse = ['stalls'];
  assert.equal(h.check(id)?.ends, 'when they are back down, or Dec 23, 12:00 PM PST at the latest');
  later(WORSE_MAX_MS);
  assert.equal(h.check(id), null);
});

test("GitHub that can't be read counts as held, and says so", () => {
  const { h, id, clock, later } = holds();
  clock.now += UNREAD_MS;
  assert.match(h.check(id)!.why, /GitHub can't be read/);
  later(0);
  assert.equal(h.check(id), null);
});

test('a restart ends no hold for an unread GitHub, and starts none', () => {
  const { h, id, clock, boot } = holds();
  clock.now += UNREAD_MS;
  boot(clock.now);
  assert.equal(h.check(id), null, 'just started: not read yet');
  boot(0);
  assert.ok(h.check(id));
  boot(clock.now);
  assert.match(h.check(id)!.why, /GitHub can't be read/);
});

test('a scheme with no green run on record is never put on hold: its high-risk ships ask', () => {
  const { h, id, store, clock, at } = holds();
  store.deleteSetting(`last-green:${id}`);
  clock.now += UNREAD_MS;
  assert.equal(h.check(id), null);
  assert.deepEqual(at.told, []);
});

test('a red on main lets its own fix minion through', () => {
  const { h, id, at } = holds();
  at.fixes = [{ project: id, ticket: 5 }];
  assert.ok(h.fixing(id, 5));
  assert.ok(!h.fixing(id + 1, 5), "another scheme's");
});

test('the view: null where high risk always asks, asking with no green run on record', () => {
  const { h, id, store } = holds();
  store.deleteSetting(`last-green:${id}`);
  assert.equal(h.view(id)?.state, 'asking');
  store.setProjectSettings(id, { go_from: 'high' });
  assert.equal(h.view(id), null);
});

test('schemes that asked on high risk and ship through Citadel move once the release has settled, and each is told; others keep theirs', () => {
  const { h, id, store, at, clock, boot, later } = holds();
  store.setProjectSettings(id, { go_from: 'high' });
  const kept = (['medium', 'never', 'all'] as const).map((go_from) => {
    const p = store.createProject(go_from, null);
    store.setProjectSettings(p.id, { go_from });
    return p.id;
  });
  const pr = store.createProject('PR', null).id;
  store.setProjectSettings(pr, { ship_path: 'pr-auto', go_from: 'high' });
  boot(clock.now);
  h.switchOver();
  assert.equal(store.getProject(id)?.go_from, 'high', 'a release that just started may still be rolled back');
  later(SETTLED_MS);
  h.switchOver();
  assert.equal(store.getProject(id)?.go_from, 'auto');
  assert.deepEqual(
    [...kept, pr].map((p) => store.getProject(p)?.go_from),
    ['medium', 'never', 'all', 'high'],
  );
  assert.equal(at.told.length, 1);
  assert.match(at.told[0], /now ship by themselves.*A member can switch back/);
  store.setProjectSettings(id, { go_from: 'high' });
  h.switchOver();
  assert.equal(store.getProject(id)?.go_from, 'high', 'one a member set back stays there');
  assert.equal(at.told.length, 1);
});

test("CLAUDE.md's by-file list ends at its first full stop, and folders keep their slash", () => {
  const md = '- **UI:** `public/`.\n- **High risk by file (self-review):** auth (`src/auth.ts`); deploy\n  (`tools/land.sh` and its parts in `tools/land/`, `turnPerson` in `src/runner.ts`). `src/db.ts` is judged by what it does.\n- **Next:** `src/x.ts`';
  assert.deepEqual(riskFiles(md), ['src/auth.ts', 'tools/land.sh', 'tools/land/', 'src/runner.ts']);
  assert.deepEqual(riskFiles('# no such line'), []);
});

test('the kinds Cara named always ask, one with no kind asks, and here a listed file asks too', async () => {
  const { store, id, h } = holds(true);
  const cwd = join(root, 'files');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'CLAUDE.md'), '- **High risk by file (self-review):** auth (`src/auth.ts`).\n');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'init');
  git(cwd, 'checkout', '-q', '-b', 'ticket/1-m');
  writeFileSync(join(cwd, 'src', 'x.ts'), 'x\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'x');
  const t = store.createTicket({ project_id: id, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, cwd, 'ticket/1-m');
  const app = stand<App>({ store, shipHolds: h });
  const why = (kind: unknown) => asksAnyway(app, store.getTicket(t.id)!, kind);
  for (const kind of ['data', 'ship', 'signin', 'access', 'guards']) assert.ok(await why(kind), kind);
  assert.match((await why(undefined))!, /what kind of risk/);
  assert.match((await why('toString'))!, /what kind of risk/);
  assert.equal(await why('other'), null);
  writeFileSync(join(cwd, 'src', 'auth.ts'), 'x\n');
  writeFileSync(join(cwd, 'CLAUDE.md'), 'its own branch took the list away\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'auth');
  assert.match((await why('other'))!, /src\/auth\.ts/);
  assert.equal(await asksAnyway(stand<App>({ store, shipHolds: holds().h }), store.getTicket(t.id)!, 'other'), null, 'another scheme is judged by the kind it names');
  const elsewhere = () => asksAnyway(stand<App>({ store, shipHolds: holds().h }), store.getTicket(t.id)!, 'other');
  // ADR 0062: the server reads no direction off a scheme's own check: the kind named decides (`other` when stricter, `guards` when looser).
  mkdirSync(join(cwd, 'tools'));
  writeFileSync(join(cwd, 'tools', 'compliance-check.sh'), 'x\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'check');
  assert.equal(await elsewhere(), null, 'its own check file, named other');
  assert.match((await asksAnyway(stand<App>({ store, shipHolds: holds().h }), store.getTicket(t.id)!, 'guards'))!, /loosens a safety check/);
  mkdirSync(join(cwd, '.githooks'));
  writeFileSync(join(cwd, '.githooks', 'pre-push'), 'x\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'hook');
  assert.match((await elsewhere())!, /\.githooks/, "the push guards' own files ask either way");
  git(cwd, 'reset', '-q', '--hard', 'HEAD~1');
  writeFileSync(join(cwd, 'tools', 'land.sh'), 'x\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'land');
  assert.match((await elsewhere())!, /tools\/land\.sh, part of how changes ship/, 'the ship script asks in every scheme');
  git(cwd, 'reset', '-q', '--hard', 'HEAD~1');
  git(cwd, 'checkout', '-q', 'main');
  mkdirSync(join(cwd, 'tools'), { recursive: true });
  writeFileSync(join(cwd, 'tools', 'pipeline-files.txt'), '# ours\nsrc/x.ts\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'list');
  git(cwd, 'checkout', '-q', 'ticket/1-m');
  assert.match((await elsewhere())!, /src\/x\.ts, part of how changes ship/, "and so does what main's own list names");
  git(cwd, 'branch', '-qm', 'main', 'trunk');
  assert.match((await elsewhere())!, /git couldn't read/, 'no main branch to compare with');
  store.deleteSetting(`last-green:${id}`);
  assert.match((await why('other'))!, /no passing test run on main/);
});

/** A minion's branch off a main holding these files, in a scheme with a green on record whose code this server runs; `why` takes another scheme's `ShipHolds`. */
function branched(files: Record<string, string>) {
  const s = holds(true);
  const cwd = join(root, `branch-${dbs}`);
  git(root, 'init', '-q', '-b', 'main', cwd);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  }
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'init');
  git(cwd, 'checkout', '-q', '-b', 'ticket/1-m');
  const t = s.store.createTicket({ project_id: s.id, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  s.store.setTicketDir(t.id, cwd, 'ticket/1-m');
  const commit = () => {
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', 'change');
  };
  const why = (shipHolds = s.h) => asksAnyway(stand<App>({ store: s.store, shipHolds }), s.store.getTicket(t.id)!, 'other');
  return { cwd, commit, why };
}
const LISTED = '- **High risk by file (self-review):** auth (`src/auth.ts`).\n';

test('renaming a listed file away still asks', async () => {
  const { cwd, commit, why } = branched({ 'CLAUDE.md': LISTED, 'src/auth.ts': 'export const auth = 1;\n' });
  renameSync(join(cwd, 'src', 'auth.ts'), join(cwd, 'src', 'login.ts'));
  commit();
  assert.match((await why())!, /src\/auth\.ts, which CLAUDE\.md lists/);
});

test("another scheme's ship, deploy and guard scripts ask", async () => {
  for (const file of ['tools/land/prepare.sh', 'tools/deploy.sh', 'tools/guard.sh']) {
    const { cwd, commit, why } = branched({ 'README.md': 'x\n' });
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), 'x\n');
    commit();
    assert.equal(await why(holds().h), `it changes ${file}, part of how changes ship`);
  }
});

test("here, a main whose by-file list can't be read asks", async () => {
  const { cwd, commit, why } = branched({ 'CLAUDE.md': 'High-risk files: `src/auth.ts`.\n' });
  writeFileSync(join(cwd, 'x.ts'), 'x\n');
  commit();
  assert.match((await why())!, /no "High risk by file" list/);
});

// ADR 0063 (Cara, 2026-12-23, "Yes, count them"): with no tests on GitHub, the full check each ship runs vouches for it.
const KIT = "CHECK='npm test'\nCI_WORKFLOWS=''\nCI_STATUS=''\nLANES=''\n";
/** A scheme's repo on main with this land.local.sh, and no green run on record. */
function selfTested(local: string | null, core: string | null = KIT) {
  const s = holds();
  s.store.deleteSetting(`last-green:${s.id}`);
  const cwd = join(root, `self-${dbs}`);
  mkdirSync(join(cwd, 'tools'), { recursive: true });
  const commit = (file: string, text: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', file);
  };
  git(cwd, 'init', '-q', '-b', 'main');
  commit('README.md', 'x\n');
  if (core !== null) commit('tools/land.sh', core);
  if (local !== null) commit('tools/land.local.sh', local);
  s.store.setProjectRepoDir(s.id, cwd);
  const t = s.store.createTicket({ project_id: s.id, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  s.store.setTicketDir(t.id, cwd, 'ticket/1-m');
  git(cwd, 'checkout', '-q', '-b', 'ticket/1-m');
  commit('app.ts', 'x\n');
  const app = stand<App>({ store: s.store, shipHolds: s.h });
  return { ...s, cwd, commit, why: (kind: unknown = 'other') => asksAnyway(app, s.store.getTicket(t.id)!, kind) };
}

test('with no tests on GitHub, a high-risk change ships by itself where every ship runs the full check', async () => {
  const { why, h, id, commit } = selfTested("# CHECK='true'\nexport CHECK='tools/check.sh' # all of it\n# CI_WORKFLOWS='ci.yml'\n");
  assert.equal(h.view(id)?.state, 'asking', 'not read yet');
  assert.equal(await why(), null);
  assert.deepEqual(h.view(id), { ownTests: true, state: 'healthy', line: 'Deploys work, and each ship runs the tests itself and stops if they fail.' });
  for (const kind of ['data', 'ship', 'signin', 'access', 'guards', undefined]) assert.ok(await why(kind ?? null), String(kind));
  commit('tools/land.local.sh', "CHECK='npm test'\n");
  assert.match((await why())!, /tools\/land\.local\.sh, part of how changes ship/);
});

test("a scheme whose ships don't always run the full check still asks", async () => {
  const cases: [string, string | null, string?][] = [
    ['no check', "CHECK='true'\n"],
    ['an empty one', 'CHECK=\n'],
    ['the last one wins', "CHECK='npm test'\nCHECK=true\n"],
    ['it waits for GitHub', "CHECK='npm test'\nCI_WORKFLOWS='ci.yml'\n"],
    ['by its own verdict', "CI_STATUS='tools/ci-status.sh'\n"],
    ['a lane may run less', 'LANES=tools/lanes\n'],
    ['a land.sh with no such setting', null, 'exec make ship\n'],
  ];
  for (const [name, local, core] of cases) {
    const { why, h, id } = selfTested(local, core);
    assert.match((await why())!, /no passing test run on main on record/, name);
    assert.equal(h.view(id)?.state, 'asking', name);
  }
  const github = selfTested(null);
  git(github.cwd, 'checkout', '-q', 'main');
  github.commit('.github/workflows/citadel-heavy.yml', 'on: workflow_dispatch\n');
  assert.equal(await github.h.readCheck(github.id), true, "Citadel's own heavy-job workflow tests nothing");
  github.commit('.github/workflows/ci.yml', 'on: push\n');
  assert.equal(await github.h.readCheck(github.id), false, 'it tests on GitHub: its first green run there decides, as before');
  const none = selfTested(null, null);
  assert.ok(await none.why(), 'no land.sh');
  const fast = selfTested(null);
  assert.equal(await fast.why(), null, "the kit's default check counts");
  fast.store.setProjectSettings(fast.id, { land_mode: 'fast' });
  assert.match((await fast.why())!, /no passing test run on main on record/, 'fast mode lets known reds through');
  assert.equal(await shipCheck(fast.cwd, 'no-such-ref'), null, "git couldn't say");
});

test('a change to a file the check command names asks: it could empty the check that vouches for it', async () => {
  const { why, commit } = selfTested("CHECK='cd app && node ../tools/check.mjs && ./gradlew test'\n");
  commit('app/tools.ts', 'x\n');
  assert.equal(await why(), null);
  commit('app/gradlew', 'exit 0\n');
  assert.match((await why())!, /changes app\/gradlew, part of the test check/);
  const script = selfTested("CHECK='bash tools/check.sh --all'\n");
  script.commit('tools/check.sh', 'exit 0\n');
  assert.match((await script.why())!, /changes tools\/check\.sh, part of the test check/);
  script.store.setSetting(`last-green:${script.id}`, { sha: 'a'.repeat(40), at: Date.now() });
  assert.equal(await script.why(), null, 'as before where a green run on main vouches');
});

test("a moment git can't read main leaves the scheme as it was", async () => {
  const { h, id, cwd } = selfTested(null);
  assert.equal(await h.readCheck(id), true);
  h.deployEnded(id, 'web', false, 7);
  renameSync(join(cwd, '.git'), join(cwd, 'gone'));
  assert.equal(await h.readCheck(id), true);
  assert.ok(h.check(id), 'the hold stays');
  renameSync(join(cwd, 'gone'), join(cwd, '.git'));
});

test("a branch that adds a GitHub workflow, takes the check out, or that git can't read asks, and says which", async () => {
  const flow = selfTested(null);
  flow.commit('.github/workflows/ci.yml', 'on: push\n');
  assert.match((await flow.why())!, /changes \.github\/workflows\/ci\.yml, and a scheme that tests on GitHub/);
  const out = selfTested(null);
  out.commit('tools/land.local.sh', 'CHECK=true\n');
  assert.match((await out.why())!, /tools\/land\.local\.sh, part of how changes ship/);
  // land.sh's text gone from git while its trees still read: the diff works, the check doesn't.
  const lost = selfTested("CHECK='npm test'\n");
  assert.equal(await lost.why(), null);
  const blob = git(lost.cwd, 'rev-parse', 'HEAD:tools/land.local.sh').trim();
  rmSync(join(lost.cwd, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  assert.match((await lost.why())!, /git couldn't read the test check/);
});

test('a branch from before main got its check asks for a rebase: its own land.sh is what runs', async () => {
  const { why, cwd, commit } = selfTested("CHECK='true'\n");
  git(cwd, 'checkout', '-q', 'main');
  commit('tools/land.local.sh', "CHECK='npm test'\n");
  git(cwd, 'checkout', '-q', 'ticket/1-m');
  assert.match((await why())!, /rebase onto main/);
  git(cwd, 'rebase', '-q', 'main');
  assert.equal(await why(), null);
  git(cwd, 'checkout', '-q', 'main');
  commit('tools/land.local.sh', "CHECK='npm run lint && npm test'\n");
  git(cwd, 'checkout', '-q', 'ticket/1-m');
  assert.match((await why())!, /rebase onto main/, 'and one with the weaker check main had');
});

test('where ships run the tests themselves a failed deploy holds, GitHub unread does not, and a green run on record comes first', async () => {
  const { h, id, clock, store } = selfTested(null);
  h.deployEnded(id, 'web', false, 7);
  assert.equal(h.check(id), null, 'not read yet: its ships ask');
  assert.equal(await h.readCheck(id), true);
  assert.equal(h.check(id)?.why, 'the last deploy of web failed');
  assert.equal(h.view(id)?.state, 'held');
  clock.now += UNREAD_MS;
  h.deployEnded(id, 'web', true, null);
  assert.equal(h.check(id), null, 'GitHub unread says nothing of its tests');
  store.setSetting(`ci-health:red:${id}`, { 'pages.yml': { run: 1, at: new Date(clock.now - RED_HOLD_MS).toISOString(), file: 'pages.yml' } });
  assert.equal(h.check(id), null, 'nor does a red workflow there');
  store.deleteSetting(`ci-health:red:${id}`);
  store.setSetting(`last-green:${id}`, { sha: 'a'.repeat(40), at: clock.now });
  assert.match(h.check(id)!.why, /GitHub can't be read/, 'as in any scheme that tests there');
});

// On a server, in schemes that aren't Citadel's.
const fake = releaseFake(root);
const LIVE = 'land: main is now at abc1234 "#9: change"\ndeploy: live now: the server reloaded the front end (v2); open tabs reload when idle. No restart.\n';
let srv: Booted;
let store: Store;
let projectId = 0;
let schemes = 0;

before(async () => {
  mkdirSync(join(root, 'data'), { recursive: true });
  const seed = new Store(join(root, 'data', 'coordinator.db'));
  seed.setSetting('turn-pool', { size: 1, at: 0, fixed: { size: 1, by: 'test' } });
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake.fake, CITADEL_SHIP_HOLDS_EVERY_MS: '200' } });
  fake.setRelease('ok');
  store = new Store(join(srv.data, 'coordinator.db'));
});
beforeEach(async () => {
  projectId = (await srv.call('/api/projects', { name: `Other scheme ${++schemes}` })).data.id;
  store.setSetting(`last-green:${projectId}`, { sha: 'a'.repeat(40), at: Date.now() });
});
after(() => stopProcs([srv.proc]));

/** A minion with a reviewed commit; its land.sh notes the ship in one list. */
const shipped = join(root, 'shipped');
/** `gate`: its `land.sh --check` waits until that file is there, and says so in `.on`. */
function minion(gate?: string) {
  const t = store.createTicket({ project_id: projectId, title: 'M', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(srv.data, 'projects', String(projectId), 'tickets', String(t.id));
  mkdirSync(join(cwd, 'tools'), { recursive: true });
  writeFileSync(join(cwd, 'tools', 'land.sh'), `if [ "$1" = --check ]; then ${gate ? `while [ ! -e '${gate}' ]; do touch '${gate}.on'; sleep 0.05; done; ` : ''}exit 0; fi\necho ${t.id} >> '${shipped}'\nprintf '%b' ${JSON.stringify(LIVE)}\n`);
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'init');
  git(cwd, 'checkout', '-q', '-b', `ticket/${t.number}-m`);
  writeFileSync(join(cwd, 'a.txt'), 'x\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'change');
  store.setTicketDir(t.id, cwd, `ticket/${t.number}-m`);
  addReview(store, t.id);
  const handOff = (extra: object = {}) => srv.as({ token: agentToken(srv.data, t.id) })(`/api/tickets/${t.id}/land/handoff`, { summary: 'Change', risk: 'high', risk_reason: 'the sync loop', risk_kind: 'other', learned: 'nothing', ...extra });
  const texts = () => store.listEvents(t.id).map((e) => String(JSON.parse(e.data).text ?? ''));
  const closed = () => store.getTicket(t.id)!.status === 'closed';
  const line = () => texts().find((x) => x.startsWith('Shipped abc1234')) ?? '';
  return { id: t.id, cwd, handOff, texts, closed, line, state: () => store.getTicket(t.id)! };
}
type Minion = ReturnType<typeof minion>;
/** Main has been red for over 30 minutes; and green again. */
const red = () => store.setSetting(`ci-health:red:${projectId}`, { 'tests.yml': { run: 1, at: new Date(Date.now() - RED_HOLD_MS).toISOString(), file: 'tests.yml' } });
const green = () => {
  store.setSetting(`ci-health:red:${projectId}`, {});
  store.setSetting(ciReadKey(projectId), Date.now());
};
async function held(m: Minion) {
  const r = await m.handOff();
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.match(String(r.data.armed), /^Armed, not started\. High-risk ships wait in this scheme now\. Held since .*: tests are red on main\. Ends when they pass\./);
  assert.equal(store.getSetting<Armed>(armedKey(m.id))?.when, 'healthy');
  assert.match(m.state().note!, /^held since .*: tests are red on main$/);
}

test('healthy: a high-risk change ships with nobody asked, and its line says so', async () => {
  const m = minion();
  const r = await m.handOff();
  assert.equal(r.status, 202, JSON.stringify(r.data));
  await until('it ships', m.closed);
  assert.match(m.line(), /Risk high: the sync loop\. Shipped by itself: nobody was asked\./);
});

test('one that names no kind, or a kind that always asks, is refused without a go; with one it ships', async () => {
  const m = minion();
  const bare = await m.handOff({ risk_kind: undefined });
  assert.equal(bare.status, 400);
  assert.match(bare.data.error, /risk_kind: data, ship, signin, access, guards, other/);
  const data = await m.handOff({ risk_kind: 'data' });
  assert.equal(data.status, 400);
  assert.ok(data.data.error.includes(RISK_KINDS.data));
  assert.equal((await m.handOff({ risk_kind: 'data', go: 'Cara, 3:05 PM PST' })).status, 202);
  await until('it ships', m.closed);
  assert.doesNotMatch(m.line(), /nobody was asked/);
});

test('with self-review off, or nothing labelling risk, a high-risk change still waits for a go', async () => {
  store.setProjectSettings(projectId, { skills_off: 'self-review' });
  const off = await minion().handOff();
  assert.equal(off.status, 400, JSON.stringify(off.data));
  assert.match(off.data.error, /ships only on a person's go/);
  store.setProjectSettings(projectId, { skills_off: '' });
  assert.equal((await srv.call(`/api/projects/${projectId}/reviews/pre-ship-review`, { enabled: false }, 'PATCH')).status, 200);
  const unlabelled = await minion().handOff();
  assert.equal(unlabelled.status, 400, JSON.stringify(unlabelled.data));
  assert.match(unlabelled.data.error, /nothing else gives the risk label/);
});

test("a feeder's merge into its build branch is not asked about: the build's go card covers it", async () => {
  const m = minion();
  git(m.cwd, 'branch', 'build/2', 'main');
  const r = await m.handOff({ risk_kind: 'data', into: 'build/2', files: [] });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  await until('its merge runs', () => lines(shipped).map(Number).includes(m.id));
});

test('with no green run on record it still asks', async () => {
  store.deleteSetting(`last-green:${projectId}`);
  const r = await minion().handOff();
  assert.equal(r.status, 400);
  assert.match(r.data.error, /no passing test run on main on record/);
});

test('with no green run but a full check in every ship it goes by itself, and a failed deploy holds it until one works', async () => {
  store.deleteSetting(`last-green:${projectId}`);
  const m = minion();
  git(m.cwd, 'checkout', '-q', 'main');
  writeFileSync(join(m.cwd, 'tools', 'land.local.sh'), "CHECK='npm test'\n");
  git(m.cwd, 'add', '.');
  git(m.cwd, 'commit', '-qm', 'check');
  git(m.cwd, 'checkout', '-q', `ticket/${m.state().number}-m`);
  git(m.cwd, 'rebase', '-q', 'main');
  store.setProjectRepoDir(projectId, m.cwd);
  store.setSetting(`ship-trouble:${projectId}`, { deploys: { web: { at: Date.now(), tickets: [] } } });
  const r = await m.handOff();
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.match(String(r.data.armed), /the last deploy of web failed/);
  store.setSetting(`ship-trouble:${projectId}`, {});
  await until('it ships', m.closed);
  assert.match(m.line(), /Shipped by itself: nobody was asked/);
});

test('on hold, high-risk ships wait and then go in order with no turn, while low, medium and one with a go ship', async () => {
  red();
  const [a, b, low, medium, went] = [minion(), minion(), minion(), minion(), minion()];
  await held(a);
  await held(b);
  const view = await srv.call(`/api/projects/${projectId}/claims`);
  assert.equal(view.data.hold.state, 'held');
  assert.deepEqual(
    view.data.hold.ships.map((s: { id: number }) => s.id),
    [a.id, b.id],
  );
  assert.equal((await low.handOff({ risk: 'low' })).status, 202);
  assert.equal((await medium.handOff({ risk: 'medium' })).status, 202);
  assert.equal((await went.handOff({ go: 'Cara, 3:05 PM PST' })).status, 202);
  await until('those three ship', () => low.closed() && medium.closed() && went.closed());
  assert.ok(!a.closed() && !b.closed(), 'the held ones wait');
  const turns = fake.turnsRun();
  green();
  await until('the held ones ship', () => a.closed() && b.closed());
  const order = lines(shipped).map(Number);
  assert.ok(order.indexOf(a.id) < order.indexOf(b.id), 'in the order they were handed off');
  assert.match(a.line(), /nobody was asked/);
  assert.equal(fake.turnsRun(), turns, 'no turn');
});

test('Ship now ships a held one as that person, and says so when it is no longer held', async () => {
  red();
  const m = minion();
  await held(m);
  assert.equal((await srv.call(`/api/tickets/${m.id}/ship-now`, {})).status, 200);
  await until('it ships', m.closed);
  assert.ok(m.texts().some((x) => /pressed Ship now/.test(x)));
  assert.match(m.line(), /by Ship now/);
  assert.doesNotMatch(m.line(), /nobody was asked/);
  assert.equal((await srv.call(`/api/tickets/${m.id}/ship-now`, {})).status, 409);
});

test('a message to a held one hands it back once its turn is over, while the hold is still on', async () => {
  red();
  const m = minion();
  await held(m);
  assert.equal((await srv.call(`/api/tickets/${m.id}/messages`, { text: 'why is this waiting?' })).status, 202);
  await until('the wake', () => m.texts().some((x) => /it didn't ship by itself: .* wrote to you after you armed it\. Hand it off again/.test(x)));
  assert.deepEqual((await srv.call(`/api/projects/${projectId}/claims`)).data.hold.ships, [], 'the page no longer promises it');
  assert.ok(!m.closed());
});

test('a sealed minion with a held ship stays sealed when a message rules the ship out', async () => {
  red();
  const m = minion();
  await held(m);
  store.updateTicket(m.id, { state: 'parked', note: 'until Monday' });
  assert.equal((await srv.call(`/api/tickets/${m.id}/messages`, { text: 'leave this until Monday' })).status, 202);
  await until('it is off hold', () => !store.getSetting(armedKey(m.id)));
  await until('the note is kept for its next turn', () => m.texts().some((x) => /it didn't ship by itself: .* wrote to you/.test(x)));
  assert.equal(m.state().state, 'parked');
  assert.equal(m.state().note, 'until Monday');
});

test('Ship now on one while the ships before it start ships it once, with that go', async () => {
  red();
  const gate = join(root, 'gate');
  const [a, b] = [minion(gate), minion()];
  writeFileSync(gate, '');
  await held(a);
  rmSync(gate);
  rmSync(`${gate}.on`, { force: true });
  await held(b);
  green();
  await until("the first one's checks run", () => existsSync(`${gate}.on`));
  assert.equal((await srv.call(`/api/tickets/${b.id}/ship-now`, {})).status, 200);
  writeFileSync(gate, '');
  await until('both ship', () => a.closed() && b.closed());
  assert.match(b.line(), /by Ship now/);
  assert.equal(lines(shipped).filter((x) => Number(x) === b.id).length, 1);
  assert.ok(!b.texts().some((x) => /didn't ship by itself/.test(x)));
});

test('a branch that moved while it was held is handed back with why, never shipped', async () => {
  red();
  const m = minion();
  await held(m);
  writeFileSync(join(m.cwd, 'b.txt'), 'x\n');
  git(m.cwd, 'add', '.');
  git(m.cwd, 'commit', '-qm', 'more');
  green();
  await until('the wake', () => m.texts().some((x) => x.startsWith("Your high-risk ship was on hold, and it didn't ship by itself")));
  assert.equal(store.getSetting(armedKey(m.id)) ?? null, null);
  assert.ok(!m.closed());
});

test('on hold, the fix for the trouble ships with no go: the minion whose deploy failed, and one that says it is the outage', async () => {
  const [owner, outage, fix, other] = [minion(), minion(), minion(), minion()];
  store.setSetting(`ship-trouble:${projectId}`, { deploys: { web: { at: Date.now(), tickets: [owner.id] } } });
  assert.equal((await other.handOff()).status, 202);
  assert.equal((await owner.handOff()).status, 202);
  assert.equal((await outage.handOff({ outage: true })).status, 202);
  assert.equal((await fix.handOff({ fix: true })).status, 202);
  await until('the fixes ship', () => owner.closed() && outage.closed() && fix.closed());
  assert.match(owner.line(), /nobody was asked/);
  assert.ok(!other.closed(), 'the rest wait');
  assert.match(other.state().note!, /^held since .*: the last deploy of web failed$/);
});

test('one armed on something going live joins the hold when that comes during one, and takes no pipeline lane', async () => {
  const leader = store.createTicket({ project_id: projectId, title: 'Leader', permission_mode: 'default', created_by: 'Cara' });
  const m = minion();
  assert.match(String((await m.handOff({ when: { live: `#${leader.number}` } })).data.armed), /^Armed/);
  red();
  await srv.call(`/api/tickets/${leader.id}/status`, { status: 'closed' });
  await until('it is on hold', () => store.getSetting<Armed>(armedKey(m.id))?.when === 'healthy');
  assert.equal(store.claims.get(projectId, 'pipeline-lane'), undefined);
  green();
  await until('it ships', m.closed);
});
