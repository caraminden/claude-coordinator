// The kit sync's git side (#1100): which kit version a scheme's copy came from, and the 3-way merge that keeps the
// scheme's own edits while the kit's change comes in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { until } from './wait.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import type { CiRun, KitCi } from '../src/kit-sync-ci.ts';
import { type KitSyncDeps, type KitSyncState, byHandNote, CHECK_SCRIPT, dupCaseLabels, failedCheck, KIT_FILES, lineDistance, merge3, pickBase, planScheme, schemeRepos, STANDING_GO, standingGo, templateHistory, TRAILER, whatBroke } from '../src/kit-sync.ts';

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const LAND = KIT_FILES[0];
const GUARD = KIT_FILES[1];

function repo(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  return dir;
}
function commit(dir: string, files: Record<string, string>, msg: string): string {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  git(dir, ['add', '-A']);
  git(dir, [...ID, 'commit', '-q', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}
const lines = (n: number, tag = '') => Array.from({ length: n }, (_, i) => `line ${i}${tag}`).join('\n') + '\n';
const edit = (text: string, i: number, to: string) =>
  text
    .split('\n')
    .map((l, j) => (j === i ? to : l))
    .join('\n');

/**
 * A round's temp root holds the schemes' worktrees and the jobs' folders, and a check or ship job writes there until its
 * process exits (its output.log and exit code land last), so teardown waits for the jobs: deleting the tree under a live
 * one made this file fail with ENOTEMPTY in loaded runs (#1687).
 */
async function tidy(jobs: { running(): number }, root: string) {
  await until('the sync jobs to end', () => jobs.running() === 0);
  rmSync(root, { recursive: true, force: true });
}

/**
 * A round's job env. Its checks run under the real citadel-heavy, so every KitSync here takes this: a heavy folder of the
 * test's own, or they wait in the box's real line behind minions' jobs (#2112).
 */
function jobEnv(root: string) {
  return { PATH: process.env.PATH!, HOME: process.env.HOME!, CITADEL_HEAVY_DIR: join(root, 'heavy'), CITADEL_HEAVY_PLAIN_SLOTS: '4', CITADEL_HEAVY_MAX_PRESSURE: '101', CITADEL_HEAVY_MEM_NEED: '0' };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-test-'));
  const kit = repo(root, 'kit');
  const v1 = lines(40);
  const g1 = lines(30, ' guard');
  const c1 = commit(kit, { [LAND.template]: v1, [GUARD.template]: g1 }, 'v1');
  const v2 = edit(v1, 5, 'line 5 kit fix');
  const c2 = commit(kit, { [LAND.template]: v2 }, 'v2');
  return { root, kit, v1, v2, g1, c1, c2, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("kit sync carries the CI store's scripts to a scheme that copied them, and adds none to one that didn't (#2408)", async () => {
  const f = fixture();
  try {
    const store = ['tools/ci-upload.sh', 'tools/ci-download.sh', 'tools/ci-numbers.sh'];
    const ci = store.map((path) => KIT_FILES.find((k) => k.path === path)!);
    assert.deepEqual(
      ci.map((k) => k.template),
      store.map((p) => p.replace('tools/', 'kit/skills/ci-store/')),
    );
    const old = lines(20, ' store');
    commit(f.kit, Object.fromEntries(ci.map((k) => [k.template, old])), 'store v1');
    commit(f.kit, Object.fromEntries(ci.map((k) => [k.template, edit(old, 3, 'line 3 retry on a restart')])), 'store v2');
    const histories = Object.fromEntries(await Promise.all(ci.map(async (k) => [k.template, await templateHistory(f.kit, 'HEAD', k.template)] as const)));
    const s = repo(f.root, 'scheme');
    commit(s, { 'tools/ci-upload.sh': edit(old, 15, 'line 15 this scheme only') }, 'setup');
    const plan = await planScheme(f.kit, 'HEAD', histories, s);
    const up = plan.find((p) => p.path === 'tools/ci-upload.sh')!;
    assert.equal(up.status, 'merged');
    assert.equal(up.text, edit(edit(old, 3, 'line 3 retry on a restart'), 15, 'line 15 this scheme only'));
    for (const path of ['tools/ci-download.sh', 'tools/ci-numbers.sh']) assert.equal(plan.find((p) => p.path === path)!.status, 'missing');
  } finally {
    f.done();
  }
});

test('a copy that is a past version byte for byte takes that version as its base', async () => {
  const f = fixture();
  try {
    const s = repo(f.root, 'scheme');
    commit(s, { [LAND.path]: f.v1 }, 'setup');
    const base = await pickBase(f.kit, await templateHistory(f.kit, 'HEAD', LAND.template), s, 'HEAD', LAND);
    assert.deepEqual(base && { commit: base.commit, how: base.how }, { commit: f.c1, how: 'exact' });
  } finally {
    f.done();
  }
});

test("an adapted copy's base is the closest past version, and the merge keeps the scheme's edit", async () => {
  const f = fixture();
  try {
    const s = repo(f.root, 'scheme');
    // Adapted at setup from v1: its own line 30, which the kit never changes.
    const ours = edit(f.v1, 30, 'line 30 this scheme only');
    commit(s, { [LAND.path]: ours, [GUARD.path]: f.g1 }, 'setup');
    const [land, guard] = await planScheme(f.kit, 'HEAD', { [LAND.template]: await templateHistory(f.kit, 'HEAD', LAND.template) }, s);
    assert.equal(land.base, 'closest');
    assert.equal(land.status, 'merged');
    assert.equal(land.text, edit(f.v2, 30, 'line 30 this scheme only'));
    assert.equal(guard.status, 'same', 'a copy equal to the template is nothing to do');
  } finally {
    f.done();
  }
});

test('the Kit-Sync trailer names the base, so a kit change the scheme undid on purpose after a sync stays undone', async () => {
  const f = fixture();
  try {
    const s = repo(f.root, 'scheme');
    commit(s, { [LAND.path]: f.v2 }, `sync\n\n${TRAILER}: ${f.c2}`);
    // Undone by hand after the sync: the file is v1 again, byte for byte, which an exact match would take as its base.
    commit(s, { [LAND.path]: f.v1 }, 'we do not want the line 5 fix');
    const history = await templateHistory(f.kit, 'HEAD', LAND.template);
    const base = await pickBase(f.kit, history, s, 'HEAD', LAND);
    assert.deepEqual(base && { commit: base.commit, how: base.how }, { commit: f.c2, how: 'trailer' });
    const v3 = edit(f.v2, 20, 'line 20 newer kit fix');
    commit(f.kit, { [LAND.template]: v3 }, 'v3');
    const [land] = await planScheme(f.kit, 'HEAD', { [LAND.template]: await templateHistory(f.kit, 'HEAD', LAND.template) }, s);
    assert.equal(land.text, edit(f.v1, 20, 'line 20 newer kit fix'));
  } finally {
    f.done();
  }
});

test('a trailer base keeps an edit to the very lines the kit changed, since that change is already in', async () => {
  const f = fixture();
  try {
    const s = repo(f.root, 'scheme');
    const ours = edit(f.v2, 5, 'line 5 our own take on the kit fix');
    commit(s, { [LAND.path]: ours }, `sync\n\n${TRAILER}: ${f.c2}`);
    const v3 = edit(f.v2, 20, 'line 20 newer kit fix');
    commit(f.kit, { [LAND.template]: v3 }, 'v3');
    const [land] = await planScheme(f.kit, 'HEAD', { [LAND.template]: await templateHistory(f.kit, 'HEAD', LAND.template) }, s);
    assert.equal(land.base, 'trailer');
    assert.equal(land.text, edit(v3, 5, 'line 5 our own take on the kit fix'));
  } finally {
    f.done();
  }
});

test('the scheme and the kit changing the same lines is a conflict, with no text to commit', async () => {
  const f = fixture();
  try {
    const s = repo(f.root, 'scheme');
    commit(s, { [LAND.path]: edit(f.v1, 5, 'line 5 the scheme went its own way') }, 'setup');
    const [land] = await planScheme(f.kit, 'HEAD', { [LAND.template]: await templateHistory(f.kit, 'HEAD', LAND.template) }, s);
    assert.equal(land.status, 'conflict');
    assert.equal(land.text, undefined);
  } finally {
    f.done();
  }
});

test('a file the scheme does not have is left alone, and the repo holding the templates is no scheme', async () => {
  const f = fixture();
  try {
    const projects = join(f.root, 'projects');
    const s = repo(projects, '3/repo');
    commit(s, { [LAND.path]: f.v1 }, 'setup');
    const own = repo(projects, '2/repo');
    commit(own, { [LAND.template]: f.v2, [LAND.path]: 'its own\n' }, 'citadel');
    mkdirSync(join(projects, '4'), { recursive: true });
    assert.deepEqual(
      (await schemeRepos(projects, [2, 3, 4])).map((r) => r.project),
      [3],
    );
    const plan = await planScheme(f.kit, 'HEAD', { [LAND.template]: await templateHistory(f.kit, 'HEAD', LAND.template) }, s);
    assert.deepEqual(
      plan.map((p) => p.status),
      ['merged', ...Array(KIT_FILES.length - 1).fill('missing')],
    );
  } finally {
    f.done();
  }
});

test('merge3 and lineDistance on their own', async () => {
  assert.deepEqual(await merge3('a\nB\nc\nd\ne\n', 'a\nb\nc\nd\ne\n', 'a\nb\nc\nd\nE\n'), { text: 'a\nB\nc\nd\nE\n', conflict: false });
  assert.equal((await merge3('a\nX\nc\n', 'a\nb\nc\n', 'a\nY\nc\n')).conflict, true);
  assert.equal(lineDistance('a\nb\n', 'a\nb\n'), 0);
  assert.equal(lineDistance('a\nb\n', 'a\nc\n'), 2);
});

// A whole round on fixture repos (#1100's done-when): one green scheme, one red, one green the go's login can't push to.
// A fake land.sh that records what it was asked to ship, as whom.
const RECORDING_LAND = '#!/usr/bin/env bash\n# v1\necho "$(git rev-parse HEAD) $KIT_TEST_WHO" >>"$KIT_TEST_LOG"\n';

test('a round: one Citadel card, a failure note in the red scheme, a ship as the clicker, and a card of its own where it cannot push', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const { KitSync, SHIP } = await import('../src/kit-sync.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-round-'));
  const jobs = new HostJobs(() => false);
  try {
    const kit = repo(root, 'kit');
    const land1 = RECORDING_LAND;
    commit(kit, { [LAND.template]: land1 }, 'v1');
    const projectsDir = join(root, 'projects');
    for (const [n, smoke] of [
      [3, 'true'],
      [4, 'echo the check broke; exit 3'],
      [5, 'true'],
    ] as const) {
      const s = repo(projectsDir, `${n}/repo`);
      commit(s, { [LAND.path]: land1, 'tools/land.local.sh': `SMOKE_CMD='${smoke}'\n` }, 'setup');
      git(s, ['update-index', '--chmod=+x', LAND.path]);
      git(s, [...ID, 'commit', '-q', '-m', 'exec']);
    }
    const kitHead = commit(kit, { [LAND.template]: land1.replace('# v1', '# v2: a kit fix') }, 'v2');
    const log = join(root, 'shipped.log');
    writeFileSync(log, '');
    let saved: KitSyncState | undefined;
    const cards: { ticket: number; card: Parameters<KitSyncDeps['postCard']>[1] }[] = [];
    const mails: [number, string][] = [];
    const notes: [number, string][] = [];
    const ks = new KitSync({
      kitDir: kit,
      projectsDir,
      runDir: join(root, 'run'),
      jobs,
      load: () => saved && JSON.parse(JSON.stringify(saved)),
      save: (s) => (saved = s),
      projects: () => [
        { id: 2, name: 'Citadel' },
        { id: 3, name: 'Green' },
        { id: 4, name: 'Red' },
        { id: 5, name: 'Elsewhere' },
      ],
      home: () => 2,
      chat: async (p) => 100 + p,
      env: (person) => ({ ...jobEnv(root), KIT_TEST_LOG: log, KIT_TEST_WHO: String(person) }),
      canPush: async (dir) => !dir.includes('/5/'),
      postCard: (ticket, card) => (cards.push({ ticket, card }), `q${cards.length}`),
      settle: () => {},
      note: (t, text) => notes.push([t, text]),
      mail: (t, text) => mails.push([t, text]),
      ask: (t, text) => mails.push([t, text]),
    });
    const polled = (what: string, ok: () => boolean) => until(what, async () => (await ks.poll(), ok()), 10_000);
    await polled('the checks end and the card is posted', () => cards.length > 0);
    const states = () => Object.fromEntries(saved!.round!.schemes.map((x) => [x.name, x.state]));
    assert.deepEqual(states(), { Green: 'green', Red: 'red', Elsewhere: 'green' });
    assert.ok(existsSync(join(root, 'heavy', 'history')), "the checks queued in the test's own heavy folder, not the box's");
    assert.equal(saved!.round!.kit, kitHead);
    assert.deepEqual(
      cards.map((c) => [c.ticket, c.card.kind, c.card.kitSync]),
      [[102, 'merge', kitHead]],
    );
    assert.match(cards[0].card.questions[0].question, /Check failed \(its Taskmaster has the output\): Red\./);
    assert.deepEqual(
      mails.map(([t]) => t),
      [104],
    );
    assert.match(mails[0][1], /fails this scheme's check \(exit 3\)[\s\S]*the check broke/);

    await ks.poll();
    assert.equal(cards.length, 1, 'polling again posts no second card');
    await ks.decide({ ticket: 102, question: 'q1' }, SHIP, { id: 7, name: 'josh' });
    await polled('the green scheme ships', () => states().Green === 'shipped');
    const synced = saved!.round!.schemes.find((x) => x.name === 'Green')!.commit!;
    assert.equal(git(join(projectsDir, '3/repo'), ['branch', '--list', 'kit-sync/*']).trim(), '', 'a shipped sync leaves no branch behind');
    assert.equal(git(join(projectsDir, '3/repo'), ['log', '-1', '--format=%(trailers:key=Kit-Sync,valueonly)', synced]).trim(), kitHead);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [`${synced} 7`], 'land.sh ran once, on the sync commit, as the clicker');
    assert.equal(states().Elsewhere, 'elsewhere');
    assert.deepEqual(
      cards.map((c) => c.ticket),
      [102, 105],
      'the scheme it cannot push to gets its own card',
    );
    assert.ok(mails.some(([t, text]) => t === 105 && /couldn't push to this repo/.test(text)));
    assert.ok(notes.some(([t, text]) => t === 102 && /Green shipped/.test(text)));
    await assert.rejects(ks.decide({ ticket: 102, question: 'q1' }, SHIP, { id: 7, name: 'josh' }), /no longer waiting/);
  } finally {
    await tidy(jobs, root);
  }
});

test("a round waits out a deploy's unchecked window, a running check keeps its round, and land.sh's own CHECK runs where land.local.sh is missing", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const { KitSync } = await import('../src/kit-sync.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-wait-'));
  const jobs = new HostJobs(() => false);
  try {
    const kit = repo(root, 'kit');
    const land1 = "#!/usr/bin/env bash\n# v1\nCHECK='echo the default check ran; exit 4'\n";
    commit(kit, { [LAND.template]: land1 }, 'v1');
    const projectsDir = join(root, 'projects');
    const gate = join(root, 'gate');
    const gated = repo(projectsDir, '3/repo');
    commit(gated, { [LAND.path]: land1, 'tools/land.local.sh': `SMOKE_CMD='until [ -e ${gate} ]; do sleep 0.05; done'\n` }, 'setup');
    commit(repo(projectsDir, '4/repo'), { [LAND.path]: land1 }, 'setup, with no land.local.sh');
    const v2 = commit(kit, { [LAND.template]: land1.replace('# v1', '# v2') }, 'v2');
    let saved: KitSyncState | undefined;
    const cards: { ticket: number; card: Parameters<KitSyncDeps['postCard']>[1] }[] = [];
    const mails: [number, string][] = [];
    const ks = new KitSync({
      kitDir: kit,
      projectsDir,
      runDir: join(root, 'run'),
      jobs,
      load: () => saved && JSON.parse(JSON.stringify(saved)),
      save: (s) => (saved = s),
      projects: () => [
        { id: 3, name: 'Gated' },
        { id: 4, name: 'Bare' },
      ],
      home: () => 2,
      chat: async (p) => 100 + p,
      env: () => jobEnv(root),
      canPush: async () => true,
      postCard: (ticket, card) => (cards.push({ ticket, card }), `q${cards.length}`),
      settle: () => {},
      note: () => {},
      mail: (t, text) => mails.push([t, text]),
      ask: (t, text) => mails.push([t, text]),
    });
    const states = () => Object.fromEntries(saved!.round!.schemes.map((x) => [x.name, x.state]));
    const polled = (what: string, ok: () => boolean) => until(what, async () => (await ks.poll(), ok()));

    mkdirSync(join(kit, '.git', 'cc-deploy'));
    writeFileSync(join(kit, '.git', 'cc-deploy', 'unchecked'), 'prev\n');
    await ks.poll();
    assert.equal(saved, undefined, 'no round while deploy.sh has not finished checking the checkout');
    rmSync(join(kit, '.git', 'cc-deploy', 'unchecked'));

    await ks.poll();
    assert.equal(saved!.round!.kit, v2);
    await polled("the bare scheme's check to end", () => states().Bare !== 'checking');
    assert.equal(states().Bare, 'red');
    assert.match(mails.find(([t]) => t === 104)![1], /exit 4[\s\S]*the default check ran/);

    const v3 = commit(kit, { [LAND.template]: land1.replace('# v1', '# v3') }, 'v3');
    await ks.poll();
    assert.equal(saved!.round!.kit, v2, 'a newer kit change waits for the running check');
    assert.equal(states().Gated, 'checking');

    writeFileSync(gate, '');
    await polled("the gated scheme's check to end", () => saved!.round!.kit !== v2);
    assert.equal(saved!.round!.kit, v3, 'once the check ended, the newer change starts its own round');
  } finally {
    await tidy(jobs, root);
  }
});

// The pre-card check's guard step: when the self-test fails, it also runs main's guard, so a failure that main has too
// points at the scheme's own guard section, not the kit (#1547: Mandate's `..` through a slot link).
const FAILING = '#!/bin/bash\necho "FAIL: wanted 2, got 0: ls ~/apps/x/../mandate"\nexit 1\n';
const PASSING = '#!/bin/bash\nexit 0\n';
function checkGuard(mainGuard: string, syncGuard: string) {
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-check-'));
  try {
    const dir = repo(root, 'scheme');
    commit(dir, { 'tools/land.sh': '#!/bin/bash\nCHECK=true\n', 'tools/guard.sh': mainGuard }, 'main');
    commit(dir, { 'tools/guard.sh': syncGuard + '# sync\n' }, 'sync');
    git(dir, ['update-index', '--chmod=+x', 'tools/guard.sh']);
    spawnSync('chmod', ['+x', join(dir, 'tools/guard.sh')]);
    const r = spawnSync('bash', ['-c', CHECK_SCRIPT], { cwd: dir, env: { ...process.env, KIT_SYNC_GUARD: '1' }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
test('a guard self-test that fails on main too says so and names the failing case', () => {
  const r = checkGuard(FAILING, FAILING);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /main fails it too/);
  assert.match(r.out, /FAIL: wanted 2, got 0: ls ~\/apps\/x\/\.\.\/mandate/);
});
test('a guard self-test that fails only on the sync does not say main fails it', () => {
  const r = checkGuard(PASSING, FAILING);
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.out, /main fails it too/);
});

// The pre-card check runs the scheme's own tools/land-test.sh when the sync changed land.sh (#2642): Peek's hung one got past a
// smoke-only check and failed the ship.
function checkLand(landTest: string | null, landChanged: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-check-'));
  try {
    const dir = repo(root, 'scheme');
    commit(dir, { 'tools/land.sh': 'CHECK=true\n', ...(landTest === null ? {} : { 'tools/land-test.sh': landTest }) }, 'main');
    const r = spawnSync('bash', ['-c', CHECK_SCRIPT], { cwd: dir, env: { ...process.env, KIT_SYNC_GUARD: '0', KIT_SYNC_LAND: landChanged ? '1' : '0' }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
test("a sync that changes land.sh runs the scheme's land test, and a red one fails the check", () => {
  const r = checkLand('echo LAND-TEST-RAN\nexit 3\n', true);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /LAND-TEST-RAN/);
});
test('a passing land test lets the check go on to the smoke command', () => {
  const r = checkLand('echo LAND-TEST-RAN\n', true);
  assert.equal(r.code, 0);
  assert.match(r.out, /kit sync: running:/);
});
test("a sync that leaves land.sh alone doesn't run the land test; a scheme with none behaves as before", () => {
  const r = checkLand('echo LAND-TEST-RAN\nexit 3\n', false);
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.out, /LAND-TEST-RAN/);
  assert.equal(checkLand(null, true).code, 0);
});

test('a byte copy of the newest kit version is its own base, though only an older trailer is in the log (#1730)', async () => {
  const f = fixture();
  try {
    const s = repo(f.root, 'scheme');
    commit(s, { [LAND.path]: f.v1 }, `old machine sync\n\n${TRAILER}: ${f.c1}`);
    // A hand sync: byte-equal to v2, with the trailer in a paragraph of its own, so git reads no trailer from it.
    commit(s, { [LAND.path]: f.v2 }, `hand sync\n\n${TRAILER}: ${f.c2}\n\nCo-Authored-By: X <x@example.com>`);
    const base = await pickBase(f.kit, await templateHistory(f.kit, 'HEAD', LAND.template), s, 'HEAD', LAND);
    assert.deepEqual(base && { commit: base.commit, how: base.how }, { commit: f.c2, how: 'exact' });
  } finally {
    f.done();
  }
});

test('a Kit-Sync line outside the last paragraph is found by a body grep when the copy is not an exact version (#1730)', async () => {
  const f = fixture();
  try {
    const s = repo(f.root, 'scheme');
    commit(s, { [LAND.path]: edit(f.v2, 30, 'ours') }, `hand sync\n\n${TRAILER}: ${f.c2}\n\nCo-Authored-By: X <x@example.com>`);
    const base = await pickBase(f.kit, await templateHistory(f.kit, 'HEAD', LAND.template), s, 'HEAD', LAND);
    assert.deepEqual(base && { commit: base.commit, how: base.how }, { commit: f.c2, how: 'trailer' });
  } finally {
    f.done();
  }
});

// ---- #1769: a clean merge that leaves two arms of one case, and the note a clash sends ----------------------------

const CASE_BASE = ['#!/usr/bin/env bash', 'case "$1" in', '  a) echo a ;;', ...Array.from({ length: 12 }, (_, i) => `  # filler ${i}`), '  *) echo other ;;', 'esac', ''].join('\n');
const withArm = (text: string, after: string, arm: string) => text.replace(after, `${after}\n${arm}`);

test('a clean merge that leaves two arms with one label in a case is a conflict naming the label', async () => {
  const f = fixture();
  try {
    const base = CASE_BASE;
    const ours = withArm(base, '  a) echo a ;;', '  files) echo scheme block ;;');
    const theirs = withArm(base, '  # filler 11', '  files) echo kit block ;;');
    assert.equal((await merge3(ours, base, theirs)).conflict, false, 'git merge-file takes both');
    commit(f.kit, { [GUARD.template]: base }, 'guard base');
    const s = repo(f.root, 'scheme');
    commit(s, { [GUARD.path]: ours }, `sync\n\n${TRAILER}: ${git(f.kit, ['rev-parse', 'HEAD']).trim()}`);
    commit(f.kit, { [GUARD.template]: theirs }, 'guard v2');
    const g = (await planScheme(f.kit, 'HEAD', { [GUARD.template]: await templateHistory(f.kit, 'HEAD', GUARD.template) }, s)).find((p) => p.path === GUARD.path)!;
    assert.equal(g.status, 'conflict');
    assert.deepEqual(g.dupes, ['files']);
    assert.equal(g.text, undefined);
  } finally {
    f.done();
  }
});

test('a label the scheme already had twice does not turn a clean merge into a conflict', async () => {
  const f = fixture();
  try {
    const base = withArm(CASE_BASE, '  a) echo a ;;', '  a) echo dead arm ;;');
    const ours = base.replace('# filler 0', '# scheme filler');
    const theirs = base.replace('# filler 11', '# filler eleven');
    commit(f.kit, { [GUARD.template]: base }, 'guard base');
    const s = repo(f.root, 'scheme');
    commit(s, { [GUARD.path]: ours }, `sync\n\n${TRAILER}: ${git(f.kit, ['rev-parse', 'HEAD']).trim()}`);
    commit(f.kit, { [GUARD.template]: theirs }, 'guard v2');
    const g = (await planScheme(f.kit, 'HEAD', { [GUARD.template]: await templateHistory(f.kit, 'HEAD', GUARD.template) }, s)).find((p) => p.path === GUARD.path)!;
    assert.equal(g.status, 'merged');
  } finally {
    f.done();
  }
});

test('the by-hand note gives the template diff between the last sync and the kit, the 2-minute self-test, npm ci and the labels', () => {
  const note = byHandNote('/kit/repo', 'f'.repeat(40), [
    { path: GUARD.path, status: 'conflict', base: 'trailer', baseCommit: 'a'.repeat(40), dupes: ['files'] },
    { path: LAND.path, status: 'conflict' },
  ]);
  assert.ok(note.includes(`git -C /kit/repo diff ${'a'.repeat(7)} ${'f'.repeat(7)} -- ${GUARD.template}`), note);
  assert.match(note, /last "Kit-Sync" trailer[\s\S]*land\.sh/);
  assert.match(note, /case label[\s\S]*files/);
  assert.match(note, /--self-test[\s\S]*2 minutes[\s\S]*background/);
  assert.match(note, /npm ci/);
  assert.match(note, new RegExp(`${TRAILER}: ${'f'.repeat(40)}`));
});

test('a case line with a trailing comment still opens a case', () => {
  assert.deepEqual(dupCaseLabels('case "$1" in # kinds\n  a) : ;;\n  a) : ;;\nesac\n'), ['a']);
  assert.deepEqual(dupCaseLabels('case "$1" in # outer\n  a) case "$2" in # inner\n  *) : ;;\nesac ;;\n  *) : ;;\nesac\n'), []);
});

test("a round is saved as each scheme's check starts, so a restart mid-round finds the checks that run (ME2)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const { KitSync } = await import('../src/kit-sync.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-save-'));
  const jobs = new HostJobs(() => false);
  try {
    const kit = repo(root, 'kit');
    const land1 = "#!/usr/bin/env bash\n# v1\nCHECK='true'\n";
    commit(kit, { [LAND.template]: land1 }, 'v1');
    const projectsDir = join(root, 'projects');
    commit(repo(projectsDir, '3/repo'), { [LAND.path]: land1 }, 'setup');
    commit(repo(projectsDir, '4/repo'), { [LAND.path]: land1 }, 'setup');
    commit(kit, { [LAND.template]: land1.replace('# v1', '# v2') }, 'v2');
    type Saved = { round?: { schemes: { name: string; state: string }[] } };
    let saved: Saved | undefined;
    const seen: string[][] = [];
    const watching = { startLater: (o: Parameters<typeof jobs.startLater>[0]) => (seen.push((saved?.round?.schemes ?? []).map((x) => `${x.name}:${x.state}`)), jobs.startLater(o)), look: jobs.look.bind(jobs) };
    const ks = new KitSync({
      kitDir: kit,
      projectsDir,
      runDir: join(root, 'run'),
      jobs: watching,
      load: () => saved && JSON.parse(JSON.stringify(saved)),
      save: (s) => (saved = JSON.parse(JSON.stringify(s))),
      projects: () => [
        { id: 3, name: 'One' },
        { id: 4, name: 'Two' },
      ],
      home: () => 2,
      chat: async (p) => 100 + p,
      env: () => jobEnv(root),
      canPush: async () => true,
      postCard: () => 'q',
      settle: () => {},
      note: () => {},
      mail: () => {},
      ask: () => {},
    });
    await ks.poll();
    assert.deepEqual(seen[0], [], 'nothing is saved before the first check starts');
    assert.deepEqual(seen[1], ['One:checking'], "the second check starts with the first one's already saved");
  } finally {
    await tidy(jobs, root);
  }
});

test("a scheme's check runs in a citadel-heavy slot, so a round with several schemes behind can't start them all at once (#2112)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const { KitSync } = await import('../src/kit-sync.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-heavy-'));
  const jobs = new HostJobs(() => false);
  try {
    const kit = repo(root, 'kit');
    const land1 = "#!/usr/bin/env bash\n# v1\nCHECK='true'\n";
    commit(kit, { [LAND.template]: land1 }, 'v1');
    const projectsDir = join(root, 'projects');
    commit(repo(projectsDir, '3/repo'), { [LAND.path]: land1 }, 'setup');
    commit(kit, { [LAND.template]: land1.replace('# v1', '# v2') }, 'v2');
    const argvs: string[][] = [];
    const watching = { startLater: (o: Parameters<typeof jobs.startLater>[0]) => (argvs.push(o.argv), jobs.startLater(o)), look: jobs.look.bind(jobs) };
    let saved: unknown;
    const ks = new KitSync({
      kitDir: kit,
      projectsDir,
      runDir: join(root, 'run'),
      jobs: watching,
      load: () => saved && JSON.parse(JSON.stringify(saved)),
      save: (s: unknown) => (saved = JSON.parse(JSON.stringify(s))),
      projects: () => [{ id: 3, name: 'One' }],
      home: () => 2,
      chat: async (p: number) => 100 + p,
      env: () => jobEnv(root),
      canPush: async () => true,
      postCard: () => 'q',
      settle: () => {},
      note: () => {},
      mail: () => {},
      ask: () => {},
    } as never);
    await ks.poll();
    assert.equal(argvs.length, 1);
    assert.match(argvs[0][0], /tools\/citadel-heavy$/, 'the check is wrapped in citadel-heavy');
    assert.ok(argvs[0].includes('--here'), 'and stays on perigee, in the scheme worktree');
    assert.deepEqual(argvs[0].slice(-2), ['-c', CHECK_SCRIPT]);
  } finally {
    await tidy(jobs, root);
  }
});

// #2378: Theory of Crafting's sync ship failed on a GitHub outage (2026-11-29) and had no way back but a by-hand land.sh.
// A failed ship now gets a Try again card where its go was given, and a failed sync its scheme's main already holds (shipped
// by hand) counts as shipped at the next look, its card settled and its branch gone.
function failingRound(root: string, code = 1, says = `echo "land: running ! grep -q '^# v2' tools/land.sh" >&2; echo "not ok 3 - test/ship.test.ts: wanted 2, got 0"; echo "land: the check failed on the rebased branch (full log: /tmp/x.log), so main is untouched" >&2`) {
  const kit = repo(root, 'kit');
  // land.sh fails while <log>.fail exists, as a ship whose check (red only with the sync) refused it, or with exit 75 as CI
  // giving no verdict; it records each run.
  const land1 = `${RECORDING_LAND}[ ! -e "$KIT_TEST_LOG.fail" ] || { ${says}; exit ${code}; }\n`;
  commit(kit, { [LAND.template]: land1 }, 'v1');
  const projectsDir = join(root, 'projects');
  const s = repo(projectsDir, '6/repo');
  commit(s, { [LAND.path]: land1, 'tools/land.local.sh': "SMOKE_CMD='true'\n" }, 'setup');
  git(s, ['update-index', '--chmod=+x', LAND.path]);
  git(s, [...ID, 'commit', '-q', '-m', 'exec']);
  const kitHead = commit(kit, { [LAND.template]: land1.replace('# v1', '# v2: a kit fix') }, 'v2');
  const log = join(root, 'shipped.log');
  writeFileSync(log, '');
  writeFileSync(`${log}.fail`, '');
  return { kit, projectsDir, scheme: s, kitHead, log };
}

/** A ship that land.sh refused for a reason of its own, not a check: nobody can say whose it is, so a person gets the card. */
const REFUSED = `echo "land: the lock is held by pid 4 since 17:00" >&2`;

async function failingSync(root: string, jobs: KitSyncDeps['jobs'], code = 1, says?: string, deps: Partial<KitSyncDeps> = {}) {
  const { KitSync } = await import('../src/kit-sync.ts');
  const f = failingRound(root, code, says);
  const box = { saved: undefined as KitSyncState | undefined, cards: [] as { ticket: number; card: Parameters<KitSyncDeps['postCard']>[1] }[], settled: [] as [string, string][], mails: [] as [number, string][], asks: [] as [number, string][], notes: [] as [number, string][] };
  const ks = new KitSync({
    kitDir: f.kit,
    projectsDir: f.projectsDir,
    runDir: join(root, 'run'),
    jobs,
    load: () => box.saved && JSON.parse(JSON.stringify(box.saved)),
    save: (s) => (box.saved = s),
    projects: () => [
      { id: 2, name: 'Citadel' },
      { id: 6, name: 'Theory' },
    ],
    home: () => 2,
    chat: async (p) => 100 + p,
    env: (person) => ({ ...jobEnv(root), KIT_TEST_LOG: f.log, KIT_TEST_WHO: String(person) }),
    canPush: async () => true,
    postCard: (ticket, card) => (box.cards.push({ ticket, card }), `q${box.cards.length}`),
    settle: (card, line) => box.settled.push([card.question, line]),
    note: (t, text) => box.notes.push([t, text]),
    mail: (t, text) => box.mails.push([t, text]),
    ask: (t, text) => box.asks.push([t, text]),
    ...deps,
  });
  const state = () => box.saved?.round?.schemes[0]?.state;
  const polled = (what: string, ok: () => boolean) => until(what, async () => (await ks.poll(), ok()));
  if (!deps.go) {
    await polled('the check ends and the card is posted', () => box.cards.length > 0);
    await ks.decide({ ticket: 102, question: 'q1' }, 'Ship it', { id: 1, name: 'Cara' });
  }
  await polled('the ship fails', () => ['failed', 'retrying', 'waiting', 'rechecking'].includes(state() ?? ''));
  // A check on main is a job here; one in CI is the test's fake, moved on by its own polls.
  if (!deps.ci) await polled('the check on main ends', () => state() !== 'rechecking');
  return { ...f, ks, box, state, polled };
}

test('a failed kit sync ship gets a Try again card where its go was given, and Try again ships it again as the clicker (#2378)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const { TRY_AGAIN } = await import('../src/kit-sync.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-retry-'));
  const jobs = new HostJobs(() => false);
  try {
    const t = await failingSync(root, jobs, 1, REFUSED);
    assert.deepEqual(
      t.box.cards.map((c) => [c.ticket, c.card.kind, c.card.kitSync]),
      [
        [102, 'merge', t.kitHead],
        [102, 'merge', t.kitHead],
      ],
      'a Try again card in the chat the go came from',
    );
    const q = t.box.cards[1].card.questions[0];
    assert.match(q.question, /Theory's kit sync ship failed/);
    assert.match(q.question, /its land script said "the lock is held by pid 4 since 17:00"/);
    assert.doesNotMatch(q.question, /GitHub outage/);
    assert.deepEqual(
      (q.options ?? []).map((o) => o.label),
      [TRY_AGAIN, 'Not now'],
    );
    assert.ok(!q.options?.some((o) => o.recommended), 'nothing says another try can pass, so none is recommended (#2824)');
    assert.ok(
      t.box.mails.some(([n, text]) => n === 106 && /failed in tools\/land\.sh \(exit 1\)[\s\S]*Try again/.test(text)),
      'the scheme hears there is a Try again',
    );
    await t.ks.poll();
    assert.equal(t.box.cards.length, 2, 'polling again posts no second Try again card');
    rmSync(`${t.log}.fail`);
    await t.ks.decide({ ticket: 102, question: 'q2' }, TRY_AGAIN, { id: 9, name: 'josh' });
    await t.polled('the sync ships on its second try', () => t.state() === 'shipped');
    const runs = readFileSync(t.log, 'utf8').trim().split('\n');
    assert.deepEqual(
      runs.map((l) => l.split(' ')[1]),
      ['1', '9'],
      'land.sh ran twice: as the first go, then as the one who said try again',
    );
    await assert.rejects(t.ks.decide({ ticket: 102, question: 'q2' }, TRY_AGAIN, { id: 9, name: 'josh' }), /no longer waiting/);
  } finally {
    await tidy(jobs, root);
  }
});

test("a failed kit sync its scheme's main already holds, shipped by hand, counts as shipped at the next look (#2378)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-byhand-'));
  const jobs = new HostJobs(() => false);
  try {
    const t = await failingSync(root, jobs, 1, REFUSED);
    await t.ks.poll();
    assert.equal(t.state(), 'failed', 'main without the sync: still failed');
    // The by-hand land: the sync commit, rebased (a new sha), on the scheme's main.
    const sync = t.box.saved!.round!.schemes[0].commit!;
    git(t.scheme, ['checkout', '--', LAND.path]); // the fixture's +x is in the index only
    commit(t.scheme, { 'other.txt': 'main moved on\n' }, 'other');
    git(t.scheme, [...ID, 'cherry-pick', sync]);
    assert.notEqual(git(t.scheme, ['rev-parse', 'HEAD']).trim(), sync);
    await t.ks.poll();
    assert.equal(t.state(), 'shipped');
    assert.deepEqual(t.box.settled, [['q2', "Shipped: Theory's main already has this kit sync"]]);
    assert.equal(git(t.scheme, ['branch', '--list', 'kit-sync/*']).trim(), '', 'its sync branch is gone');
    assert.equal(readFileSync(t.log, 'utf8').trim().split('\n').length, 1, 'no second ship ran');
  } finally {
    await tidy(jobs, root);
  }
});

test('a kit sync ship that CI gave no verdict on for no known reason gets a card saying what land.sh said, and runs no check on main (#2476, #2538)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-75-'));
  const jobs = new HostJobs(() => false);
  try {
    const t = await failingSync(root, jobs, 75);
    const q = t.box.cards[1].card.questions[0].question;
    assert.match(q, /exit 75 \(CI gave no verdict\)/);
    assert.match(q, /CI gave no verdict: its land script said "the check failed on the rebased branch, so main is untouched"\./);
    assert.match(q, /Try again runs the same ship once more, unchanged\./);
    assert.doesNotMatch(q, /GitHub outage/, 'no guess at a cause');
    assert.ok(!existsSync(join(root, 'run', '6-main')), 'no check on main for a ship CI never judged');
  } finally {
    await tidy(jobs, root);
  }
});

test("a kit sync ship CI found red gets a card naming the failed job and its first failing line, read from GitHub's log as the person who said ship it (#2538)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-ci-red-'));
  const jobs = new HostJobs(() => false);
  const asked: [string, number, string | undefined][] = [];
  try {
    const says = `echo "ci.yml: completed failure https://github.com/caraminden/theory-of-crafting/actions/runs/46492170107"; echo "land: CI is red on 367e612e16f4 (above), so main is untouched. Fix it, commit, then run this again" >&2`;
    const ciLog: KitSyncDeps['ciLog'] = async (repo, run, env) => (asked.push([repo, run, env.KIT_TEST_WHO]), { job: 'test (ubuntu-latest)', text: 'Run npm test\nnot ok 7 - crafting loads' });
    const t = await failingSync(root, jobs, 1, says, { ciLog });
    assert.equal(t.state(), 'failed', 'a red CI is no outage: no retry');
    assert.deepEqual(asked, [['caraminden/theory-of-crafting', 46492170107, '1']], "the red run's log, as Cara's login");
    const q = t.box.cards[1].card.questions[0].question;
    assert.ok(!t.box.cards[1].card.questions[0].options?.some((o) => o.recommended), 'an unchanged red is no recommended retry (#2824)');
    assert.match(q, /CI's "test \(ubuntu-latest\)" job failed: the first failing line is "not ok 7 - crafting loads"\. Try again only helps once a fix is pushed/);
  } finally {
    await tidy(jobs, root);
  }
});

// #2476: Peek Auras, 2026-11-29. A fast-mode ship (smoke only, the full check behind it) left Peek's main red at 18:14 PST;
// the kit sync's ship rebased onto that main at 18:31 and its smoke check failed on Peek's own red, and Cara got a Try
// again card saying a GitHub outage might pass on a second try. A red the scheme's main has without the sync is its own:
// no card, its Taskmaster is told, and the sync ships by itself once main moves and passes.
// The fake land.sh rebases onto main and runs the scheme's SMOKE_CMD there, as the template's smoke check does.
// The fake land.sh rebases onto main and runs the scheme's CHECK_LIGHT there as the template's early check does, saying
// what it runs, then a long tail of the check's output (past the 6000 characters a job's look reads); SMOKE_CMD passes,
// as Peek's did, so only a rerun of the very command that failed finds main red.
const SMOKING_LAND = `#!/usr/bin/env bash
# v1
git -c user.name=t -c user.email=t@t -c commit.gpgsign=false rebase -q main || exit 1
SMOKE_CMD= CHECK_LIGHT=; . tools/land.local.sh
bash -c "$SMOKE_CMD" || exit 1
echo "land: smoke: running $CHECK_LIGHT on $(git branch --show-current) rebased onto main ($(git log -1 --format=%h main))" >&2
bash -c "$CHECK_LIGHT" || { seq 1 2000 | sed 's/^/  at a stack frame of the check, line /' >&2; echo "land: smoke: the check failed on the rebased branch (full log: /tmp/x.log), before the line (1 s), so nothing landed and nobody waited on it" >&2; exit 1; }
echo "$(git rev-parse HEAD) $KIT_TEST_WHO" >>"$KIT_TEST_LOG"
`;
// The check holds while <log>.hold exists, so a test can act while the check on main runs.
const RED_SMOKE = `SMOKE_CMD='true'\nCHECK_LIGHT='while [ -e "$KIT_TEST_LOG.hold" ]; do sleep 0.05; done; if [ -e red ]; then echo "FAIL test/red.test.ts: 2 sleep(s) of 100 ms or more"; exit 1; fi'\n`;

/** Peek's round up to its wait: the check passes, main goes red behind it, the go's ship fails on it and main fails it too. */
async function mainRedSync(root: string, jobs: KitSyncDeps['jobs']) {
  const { KitSync, SHIP } = await import('../src/kit-sync.ts');
  const kit = repo(root, 'kit');
  commit(kit, { [LAND.template]: SMOKING_LAND }, 'v1');
  const projectsDir = join(root, 'projects');
  const s = repo(projectsDir, '7/repo');
  commit(s, { [LAND.path]: SMOKING_LAND, 'tools/land.local.sh': RED_SMOKE }, 'setup');
  git(s, ['update-index', '--chmod=+x', LAND.path]);
  git(s, [...ID, 'commit', '-q', '-m', 'exec']);
  git(s, ['checkout', '--', LAND.path]);
  commit(kit, { [LAND.template]: SMOKING_LAND.replace('# v1', '# v2: a kit fix') }, 'v2');
  const log = join(root, 'shipped.log');
  writeFileSync(log, '');
  const box = { saved: undefined as KitSyncState | undefined, cards: [] as { ticket: number; card: Parameters<KitSyncDeps['postCard']>[1] }[], mails: [] as [number, string][], asks: [] as [number, string][], notes: [] as [number, string][] };
  const ks = new KitSync({
    kitDir: kit,
    projectsDir,
    runDir: join(root, 'run'),
    jobs,
    load: () => box.saved && JSON.parse(JSON.stringify(box.saved)),
    save: (x) => (box.saved = x),
    projects: () => [
      { id: 2, name: 'Citadel' },
      { id: 7, name: 'Peek' },
    ],
    home: () => 2,
    chat: async (p) => 100 + p,
    env: (person) => ({ ...jobEnv(root), KIT_TEST_LOG: log, KIT_TEST_WHO: String(person) }),
    canPush: async () => true,
    postCard: (ticket, card) => (box.cards.push({ ticket, card }), `q${box.cards.length}`),
    settle: () => {},
    note: (t, text) => box.notes.push([t, text]),
    mail: (t, text) => box.mails.push([t, text]),
    ask: (t, text) => box.asks.push([t, text]),
  });
  const state = () => box.saved?.round?.schemes[0]?.state;
  const polled = (what: string, ok: () => boolean) => until(what, async () => (await ks.poll(), ok()));
  await polled('the check passes and the card is posted', () => box.cards.length > 0);
  // Between the check and the go, a fast-mode ship leaves the scheme's main red.
  commit(s, { red: 'a sleep too many\n' }, 'a fast ship: red behind it');
  const redMain = git(s, ['rev-parse', 'HEAD']).trim();
  await ks.decide({ ticket: 102, question: 'q1' }, SHIP, { id: 1, name: 'Cara' });
  await polled("the ship fails and main's own check is red too", () => state() === 'waiting');
  assert.equal(box.cards.length, 1, "no Try again card: the red is the scheme's own");
  const told = box.asks.filter(([t]) => t === 107);
  assert.equal(told.length, 1, "the scheme's Taskmaster is asked once, waking it");
  assert.match(told[0][1], /smoke: the check failed on the rebased branch/, 'naming the failing check');
  assert.match(told[0][1], /main fails the same way without the sync[\s\S]*Main: `[^`]*if \[ -e red \]/, 'the very command that failed, rerun on main');
  assert.match(told[0][1], /FAIL test\/red\.test\.ts/, 'and the failing file');
  assert.match(told[0][1], new RegExp(`on main \\(${redMain.slice(0, 7)}\\), exit 1`));
  assert.ok(
    box.notes.some(([t, text]) => t === 102 && /Peek's main fails the same way without the sync/.test(text)),
    "the go's chat hears it waits on that main",
  );
  assert.equal(readFileSync(log, 'utf8'), '', 'nothing shipped');

  return { ks, box, s, log, state, polled, projectsDir };
}

test("a kit sync ship that fails on the scheme's own red main posts no card, tells its Taskmaster and ships once main passes (#2476)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-mainred-'));
  const jobs = new HostJobs(() => false);
  try {
    const { ks, box, s, log, state, polled, projectsDir } = await mainRedSync(root, jobs);
    await ks.poll();
    assert.equal(state(), 'waiting', 'main has not moved: it keeps waiting, with no new check');

    // The scheme's fix lands: main moves and passes.
    git(s, ['rm', '-q', 'red']);
    git(s, [...ID, 'commit', '-q', '-m', 'the fix']);
    await polled('the sync ships by itself', () => state() === 'shipped');
    assert.equal(box.cards.length, 1, 'still no card');
    const runs = readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(
      runs.map((l) => l.split(' ')[1]),
      ['1'],
      'it shipped once, as the go',
    );
    assert.equal(git(join(projectsDir, '7/repo'), ['worktree', 'list']).trim().split('\n').length, 1, 'no sync or main-check worktree is left');
  } finally {
    await tidy(jobs, root);
  }
});

test("a local check that fails with the sync and passes on main asks the scheme's Taskmaster for a fix on the branch, with no card (#2824)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-broke-'));
  const jobs = new HostJobs(() => false);
  try {
    const t = await failingSync(root, jobs);
    assert.equal(t.state(), 'waiting');
    assert.equal(t.box.cards.length, 1, 'only the go card');
    assert.equal(t.box.asks.length, 1);
    assert.match(t.box.asks[0][1], /the first failing line is "not ok 3 - test\/ship\.test\.ts: wanted 2, got 0"[\s\S]*the sync broke it\. Start a fix now on the sync's branch/);
    assert.match(t.box.asks[0][1], /`! grep -q '\^# v2' tools\/land\.sh` passes on main/);
  } finally {
    await tidy(jobs, root);
  }
});

test('a round saved before #2824, waiting on a red main, loads and ships once main passes', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-old-wait-'));
  const jobs = new HostJobs(() => false);
  try {
    const { box, s, state, polled } = await mainRedSync(root, jobs);
    delete box.saved!.round!.schemes[0].wait!.tip; // all that a waiting entry has now and hadn't then
    git(s, ['rm', '-q', 'red']);
    git(s, [...ID, 'commit', '-q', '-m', 'the fix']);
    await polled('the sync ships by itself', () => state() === 'shipped');
    assert.equal(box.cards.length, 1);
  } finally {
    await tidy(jobs, root);
  }
});

test('a sync shipped by hand while the check on main runs is not shipped again (#2476)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-mainred-hand-'));
  const jobs = new HostJobs(() => false);
  try {
    const { ks, box, s, log, state, polled } = await mainRedSync(root, jobs);
    writeFileSync(`${log}.hold`, '');
    git(s, ['rm', '-q', 'red']);
    git(s, [...ID, 'commit', '-q', '-m', 'the fix']);
    await ks.poll();
    assert.equal(state(), 'rechecking', 'main moved: its check runs, held');
    // A person ships the sync by hand meanwhile: its commit, with the trailer, on main.
    git(s, [...ID, 'cherry-pick', box.saved!.round!.schemes[0].commit!]);
    rmSync(`${log}.hold`);
    await polled('the check on main ends', () => state() !== 'rechecking');
    assert.equal(state(), 'shipped');
    assert.equal(readFileSync(log, 'utf8'), '', 'land.sh never ran again');
    assert.equal(git(s, ['branch', '--list', 'kit-sync/*']).trim(), '', 'its sync branch is gone');
  } finally {
    await tidy(jobs, root);
  }
});

test("a failed ship's output names the command to rerun on main, and what broke in people's words (#2476)", () => {
  const smoke = 'land: smoke: checking kit-sync/abc before it queues\nland: smoke: Error: tsc found 2 errors\nland: smoke: SMOKE_CMD failed (exit 2), before the line (9 s), so nothing landed and nobody waited on it. Fix it';
  assert.equal(failedCheck(smoke), '', "SMOKE_CMD: the check script's own default");
  assert.equal(whatBroke(smoke), 'land.sh said "smoke: SMOKE_CMD failed (exit 2)", and the first failing line is "Error: tsc found 2 errors"');
  const early = 'land: smoke: running A=1 tools/check.sh on kit-sync/abc rebased onto main (1234567)\nFAIL companion/test/x.test.ts: 2 sleep(s)\nland: smoke: the check failed on the rebased branch (full log: /x), before the line (36 s), so nothing landed';
  assert.equal(failedCheck(early), 'A=1 tools/check.sh');
  assert.equal(whatBroke(early), 'land.sh said "smoke: the check failed on the rebased branch", and the first failing line is "FAIL companion/test/x.test.ts: 2 sleep(s)"');
  assert.equal(failedCheck('land: running npm run check\nnot ok 1\nland: the check failed on the rebased branch (full log: /x), so main is untouched'), 'npm run check');
  assert.equal(failedCheck('land: ci red: test (ubuntu) failed on 1234567'), null, "CI's red isn't rerun here");
  assert.equal(failedCheck('land: smoke: it conflicts with main, before the line'), null);
});

// #2538: real land.sh output of failed kit sync ships (events.db, 2026-11-29 and 30), trimmed to the lines that matter.
const TOC_ROOM = `land: tools/land.sh is part of the pipeline, so this ships alone, in no batch
land: smoke: passed in 0 s
land: rebasing kit-sync/a792298 onto main (0ff0ca4 "Build chat screenshots: review fixes (#173)")
land: running true
land: waiting for CI on 83ba6ad59f73 (origin's land/full/kit-sync/a792298). GitHub calls left this hour: 3850/5000, resets in 32 min
ci.yml: queued - https://github.com/caraminden/theory-of-crafting/actions/runs/46554597067
ci.yml: not started on 83ba6ad59f73
land: no runner has started CI on 83ba6ad59f73 within 10 min (the machine they run on is probably off or busy), so nothing landed. Park, and run this again once a person says the runners are back
ship: refused 83ba6ad59f73 batch 1 of 1 deploy none`;
const TOC_DOWN = `land: waiting for CI on 5bfbbc3aa8c4 (origin's land/full/kit-sync/053e8ad). GitHub calls left this hour: 1755/5000, resets in 4 min
ci.yml: pending - https://github.com/caraminden/theory-of-crafting/actions/runs/46298605744
land: CI gave no answer to a landing 112 s ago (no runner started CI on 5bfbbc3aa8c4 within 10 min), so this one doesn't wait for it and nothing landed; CI is asked again from 11:11. Park, and run this again once a person says the runners are back`;
const VOICE_RED = `land: running tools/check.sh
\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m app/server/rated-set-isolation.test.ts\x1b[2m > \x1b[22mnothing but the rating route, the rating page and the research tools names the rated set or its folder
\x1b[31m\x1b[1mAssertionError\x1b[22m: expected [ 'tools/land.sh' ] to deeply equal []\x1b[39m
land: the check failed on the rebased branch (full log: /home/x/projects/11/repo/.git/land-check-kit-sync-6a6ed71.log), so main is untouched
ship: refused e94a7d22d864 batch 1 of 1 deploy none`;
const TOC_CI_RED = `ci.yml: completed failure https://github.com/caraminden/theory-of-crafting/actions/runs/46492170107
land: CI is red on 367e612e16f4
land: CI is red on 367e612e16f4 (above), so main is untouched. Fix it, commit, then run this again`;
// No kit sync ship has failed on these yet: land.sh's own wording (kit/skills/scheme-setup/templates/land.sh).
const GITHUB_DOWN = `land: GitHub didn't answer since 17:02 (6 polls failed in a row; exit 1 from gh; above), so nothing landed, and whether CI on 83ba6ad59f73 finished isn't known. That is GitHub or this box's gh login, not the runners or the branch. Park, and run this again once GitHub answers`;
const CONFLICT = `land: the rebase onto main failed (see git's output above), so nothing landed. On conflicts: run git rebase main, resolve them keeping the other minions' changes, re-test, commit, then run this again`;
const LATE = "land: CI on 83ba6ad59f73 hasn't finished within 40 min, so nothing landed. Park, and run this again later";
const PUSH_REFUSED = "land: couldn't push 83ba6ad59f73 to origin's land/full/kit-sync/a792298, so CI can't run on it and nothing landed";
const SMOKE_CONFLICT = 'land: smoke: it conflicts with main, before the line (3 s), so nothing landed and nobody waited on it. Fix it, re-test, commit, then run this again';

test('a failed kit sync ship is classified from its output and whether the runner pool holds its CI (#2538)', async () => {
  const { shipFailure } = await import('../src/kit-sync.ts');
  const asked: [string, number][] = [];
  const pool = (held: boolean) => (repo: string, run: number) => (asked.push([repo, run]), held);
  const room = shipFailure(75, TOC_ROOM, pool(true));
  assert.equal(room.cause, 'room', "Theory's Nov 30 park: CI waited for room behind Peek's builds");
  assert.deepEqual(asked, [['caraminden/theory-of-crafting', 46554597067]], 'the pool is asked about the run in the output');
  assert.match(room.why, /runner pool was holding it for room/);
  const off = shipFailure(75, TOC_ROOM, pool(false));
  assert.equal(off.cause, 'runners', 'not held: the machines are off');
  assert.match(off.retry, /once a machine that runs its CI is on again/);
  assert.equal(shipFailure(75, TOC_DOWN, pool(true)).cause, 'room', "a fresh ci-down note from a landing whose CI didn't start");
  assert.equal(shipFailure(75, GITHUB_DOWN, pool(true)).cause, 'github');
  assert.equal(shipFailure(75, "land: Citadel's runner pool held its run for room for 7300 s, past LAND_CI_ROOM (7200 s), so nothing landed. Park", pool(false)).cause, 'room', 'its land script waited for room and gave up');
  const voice = shipFailure(1, VOICE_RED, pool(false));
  assert.equal(voice.cause, 'check');
  assert.match(voice.why, /the first failing line is "FAIL app\/server\/rated-set-isolation\.test\.ts > nothing but the rating route/, "VoiceAnalyzer's failing test, named without its colours");
  const ci = shipFailure(1, TOC_CI_RED, pool(false));
  assert.equal(ci.cause, 'check');
  assert.match(ci.why, /CI is red on 367e612e16f4/);
  assert.equal(shipFailure(1, CONFLICT, pool(false)).cause, 'conflict');
  assert.equal(shipFailure(1, SMOKE_CONFLICT, pool(false)).cause, 'conflict');
  assert.match(shipFailure(1, CONFLICT, pool(false)).retry, /same clash/);
  const other = shipFailure(2, 'land: lane full: tools/land.sh\nland: the lock is held by pid 4 since 17:00', pool(false));
  assert.equal(other.cause, 'other');
  assert.match(other.why, /exit 2: its land script said "the lock is held by pid 4 since 17:00"/);
  const late = `ci.yml: in_progress - https://github.com/caraminden/theory-of-crafting/actions/runs/46554597067\n${LATE}`;
  assert.equal(shipFailure(75, late, pool(true)).cause, 'room', 'ran long because part of it waited for room');
  const slow = shipFailure(75, late, pool(false));
  assert.equal(slow.cause, 'other', "ran long with nothing held: not a machine that's off");
  assert.match(slow.why, /ran past its land script's time limit/);
  assert.equal(shipFailure(75, 'land: runners starved: 3 jobs queued 20 min on busy runners. Park', pool(false)).cause, 'room');
  const push = shipFailure(1, `fatal: unable to access 'https://github.com/caraminden/theory-of-crafting.git/': The requested URL returned error: 503\n${PUSH_REFUSED}`, pool(false));
  assert.equal(push.cause, 'github', "a push GitHub didn't take is GitHub down, so it ships again by itself");
  assert.match(push.why, /couldn't be reached when its land script pushed/);
  assert.equal(shipFailure(1, `remote: Permission to caraminden/theory-of-crafting.git denied to x.\n${PUSH_REFUSED}`, pool(false)).cause, 'other', 'a refused push is not an outage');
  const named = shipFailure(1, TOC_CI_RED, pool(false), { job: 'test (ubuntu-latest)', text: 'Run npm test\nnot ok 3 - crafting recipes load\n# fail 1' });
  assert.equal(named.cause, 'check');
  assert.equal(named.why, `CI's "test (ubuntu-latest)" job failed: the first failing line is "not ok 3 - crafting recipes load".`, "CI's failing test, read from GitHub's log");
  assert.equal(shipFailure(1, TOC_CI_RED, pool(false), null).why, ci.why, "no log from GitHub: the land script's own words");
  assert.match(whatBroke(VOICE_RED), /the first failing line is "FAIL {2}app\/server\/rated-set-isolation\.test\.ts/, "#2476's wording names it too, without colours");
});

test('a kit sync ship that parked while the runner pool held its CI ships again by itself, and gets a card only after 3 tries (#2538)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const { RETRY_WAITS_MIN, TRY_AGAIN } = await import('../src/kit-sync.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-room-'));
  const jobs = new HostJobs(() => false);
  let clock = Date.parse('2026-11-30T17:46:00-08:00');
  const runs = (log: string) => readFileSync(log, 'utf8').trim().split('\n');
  try {
    const says = TOC_ROOM.split('\n')
      .map((l) => `echo '${l.replace(/'/g, "'\\''")}'`)
      .join('; ');
    const t = await failingSync(root, jobs, 75, says, { held: () => true, now: () => clock });
    assert.equal(t.state(), 'retrying');
    assert.equal(t.box.cards.length, 1, 'no Try again card: only the first Ship it card');
    assert.ok(
      t.box.notes.some(([n, text]) => n === 102 && /never started because Citadel's runner pool was holding it for room[\s\S]*again by itself in 10 min \(try 1 of 3\)/.test(text)),
      'one line where people look',
    );
    assert.ok(
      t.box.mails.some(([n, text]) => n === 106 && /exit 75[\s\S]*nothing to do[\s\S]*no runner has started CI/.test(text)),
      "the scheme's Taskmaster still gets the output",
    );
    await t.ks.poll();
    assert.equal(runs(t.log).length, 1, 'not before its wait is up');
    assert.equal(t.ks.active(), false);
    for (const [i, wait] of RETRY_WAITS_MIN.entries()) {
      clock += wait * 60_000;
      assert.equal(t.ks.active(), true, 'a retry that is due is looked at on the fast timer');
      await t.polled(`retry ${i + 1} runs and parks again`, () => runs(t.log).length === i + 2 && (t.state() === 'retrying' || t.state() === 'failed'));
    }
    assert.equal(t.state(), 'failed', 'stops after the cap');
    assert.equal(t.box.cards.length, 2, 'a card only now');
    const q = t.box.cards[1].card.questions[0].question;
    assert.match(q, /never started because Citadel's runner pool was holding it for room/);
    assert.match(q, /shipped it again 3 times by itself over about 70 min/);
    assert.match(q, /Try again can pass once those builds are done/);
    assert.deepEqual(
      runs(t.log).map((l) => l.split(' ')[1]),
      ['1', '1', '1', '1'],
      "every try ran as the go's person",
    );
    // A person's Try again starts a fresh set of tries, and passes once CI has room.
    rmSync(`${t.log}.fail`);
    await t.ks.decide({ ticket: 102, question: 'q2' }, TRY_AGAIN, { id: 9, name: 'josh' });
    await t.polled('the sync ships', () => t.state() === 'shipped');
    assert.equal(t.box.saved!.round!.schemes[0].retry, undefined);
  } finally {
    await tidy(jobs, root);
  }
});

// #2665: Genesis Tree's only member paused it, and its Taskmaster still got kit sync cards and mail. A scheme with
// projects.kit_sync_hold set is left out of every round, and lifting it catches it up on the next kit change.
function heldSync(root: string, jobs: KitSyncDeps['jobs'], held: { on: boolean }) {
  const kit = repo(root, 'kit');
  const land1 = `${RECORDING_LAND}CHECK='true'\n${lines(20).replaceAll('line', '# line')}`;
  const first = commit(kit, { [LAND.template]: land1 }, 'v1');
  const projectsDir = join(root, 'projects');
  // The scheme took v1 by an earlier sync (its trailer) and keeps an edit of its own.
  commit(repo(projectsDir, '3/repo'), { [LAND.path]: edit(land1, 22, "# the scheme's own line") }, `Kit sync\n\n${TRAILER}: ${first}`);
  const box = { saved: undefined as KitSyncState | undefined, started: 0, mails: [] as string[], settled: [] as string[], notes: [] as string[], cards: 0 };
  const watching = { startLater: (o: Parameters<typeof jobs.startLater>[0]) => (box.started++, jobs.startLater(o)), look: jobs.look.bind(jobs) };
  const mk = async () => {
    const { KitSync } = await import('../src/kit-sync.ts');
    return new KitSync({
      kitDir: kit,
      projectsDir,
      runDir: join(root, 'run'),
      jobs: watching,
      load: () => box.saved && JSON.parse(JSON.stringify(box.saved)),
      save: (s: KitSyncState) => (box.saved = JSON.parse(JSON.stringify(s))),
      projects: () => [
        { id: 2, name: 'Citadel' },
        { id: 3, name: 'One', kit_sync_hold: held.on ? 1 : 0 },
      ],
      home: () => 2,
      chat: async (p: number) => 100 + p,
      env: () => jobEnv(root),
      canPush: async () => true,
      postCard: () => (box.cards++, `q${box.cards}`),
      settle: (_c: unknown, line: string) => box.settled.push(line),
      note: (_t: number, text: string) => box.notes.push(text),
      mail: (_t: number, text: string) => box.mails.push(text),
      ask: (_t: number, text: string) => box.mails.push(text),
    } as never);
  };
  // Each version changes a line of its own and keeps the earlier ones'.
  let now = land1;
  const bump = (n: number) => commit(kit, { [LAND.template]: (now = edit(now, n * 4, `# kit v${n}`)) }, `v${n}`);
  return { kit, projectsDir, box, mk, bump };
}

test('a held scheme is left out of a kit sync round: no check, no mail, and the next round after the hold catches it up (#2665)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-held-'));
  const jobs = new HostJobs(() => false);
  try {
    const held = { on: true };
    const t = heldSync(root, jobs, held);
    const ks = await t.mk();
    await ks.poll(); // the first look: nothing behind
    t.bump(2);
    await ks.poll();
    assert.equal(t.box.started, 0, 'no check starts for the held scheme');
    assert.equal(t.box.saved!.round!.schemes.length, 0, 'it is not in the round at all');
    assert.deepEqual(t.box.mails, []);
    assert.equal(t.box.cards, 0);
    // The hold lifts; the next kit change merges from its last trailer, which it never got, so it takes v2's and v3's both.
    held.on = false;
    t.bump(3);
    await ks.poll();
    assert.equal(t.box.started, 1, 'unheld, it is checked as before');
    assert.deepEqual(
      t.box.saved!.round!.schemes.map((x) => [x.name, x.state]),
      [['One', 'checking']],
    );
    const wt = join(t.projectsDir, '3', 'kit-sync');
    const merged = readFileSync(join(wt, LAND.path), 'utf8');
    for (const line of [/^# kit v2$/m, /^# kit v3$/m, /^# the scheme's own line$/m]) assert.match(merged, line, 'what the hold skipped came with the newest, over the trailer, and its own edit stays');
  } finally {
    await tidy(jobs, root);
  }
});

test("a scheme paused while its round is open has its entry dropped and its card settled, and a green one isn't shipped (#2665)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-held-mid-'));
  const jobs = new HostJobs(() => false);
  try {
    const held = { on: false };
    const t = heldSync(root, jobs, held);
    const ks = await t.mk();
    await ks.poll();
    t.bump(2);
    await until('the check ends and the card is posted', async () => (await ks.poll(), t.box.cards === 1));
    assert.equal(t.box.saved!.round!.schemes[0].state, 'green');
    held.on = true;
    await ks.poll();
    assert.equal(t.box.saved!.round!.schemes[0].state, 'dropped');
    assert.ok(
      t.box.settled.some((l) => /paused/.test(l)),
      "Citadel's card for the round settles, as nothing is left on it",
    );
    assert.ok(!existsSync(join(t.projectsDir, '3', 'kit-sync')), 'its sync worktree is gone');
    await assert.rejects(ks.decide({ ticket: 102, question: 'q1' }, 'Ship it', { id: 1, name: 'A' }), /no longer waiting/, 'a late Ship it ships nothing for it');
    assert.deepEqual(t.box.mails, []);
  } finally {
    await tidy(jobs, root);
  }
});

test('a scheme paused with its own card open has it settled, and its answer ships nothing (#2665)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-held-own-'));
  const jobs = new HostJobs(() => false);
  try {
    const held = { on: false };
    const t = heldSync(root, jobs, held);
    const ks = await t.mk();
    await ks.poll();
    t.bump(2);
    await until('the check ends and the card is posted', async () => (await ks.poll(), t.box.cards === 1));
    // As when Citadel's go couldn't push there: the scheme waits on a card of its own.
    Object.assign(t.box.saved!.round!.schemes[0], { state: 'elsewhere', by: { id: 1, name: 'A' }, card: { ticket: 103, question: 'own' } });
    held.on = true;
    await assert.rejects(ks.decide({ ticket: 103, question: 'own' }, 'Ship it', { id: 1, name: 'A' }), /paused for One/);
    await ks.poll();
    assert.equal(t.box.saved!.round!.schemes[0].state, 'dropped');
    assert.ok(t.box.settled.some((l) => /paused for One/.test(l)));
    assert.equal(t.box.started, 1, 'no ship started');
    assert.deepEqual(t.box.mails, []);
  } finally {
    await tidy(jobs, root);
  }
});

test('a scheme paused while its only check runs is dropped with no card, note or mail (#2665)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-held-check-'));
  const jobs = new HostJobs(() => false);
  try {
    const held = { on: false };
    const t = heldSync(root, jobs, held);
    const ks = await t.mk();
    await ks.poll();
    t.bump(2);
    await ks.poll();
    assert.equal(t.box.saved!.round!.schemes[0].state, 'checking');
    held.on = true;
    await until('the held check is dropped', async () => (await ks.poll(), t.box.saved!.round!.schemes[0].state === 'dropped'));
    assert.equal(t.box.cards, 0);
    assert.deepEqual(t.box.mails, []);
  } finally {
    await tidy(jobs, root);
  }
});

test("pausing after a go leaves the answered card alone: nothing more is shipped to it, and Citadel's chat gets one line (#2665)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-held-answered-'));
  const jobs = new HostJobs(() => false);
  try {
    const held = { on: false };
    const t = heldSync(root, jobs, held);
    const ks = await t.mk();
    await ks.poll();
    t.bump(2);
    await until('the check ends and the card is posted', async () => (await ks.poll(), t.box.cards === 1));
    await ks.decide({ ticket: 102, question: 'q1' }, 'Ship it', { id: 1, name: 'A' });
    held.on = true;
    await until('the held ship is let go', async () => (await ks.poll(), !['queued', 'shipping'].includes(t.box.saved!.round!.schemes[0].state)));
    assert.deepEqual(t.box.settled, [], 'the answered card is not settled again');
    assert.equal(t.box.notes.filter((n) => /paused/.test(n)).length, 1);
    assert.deepEqual(t.box.mails, []);
  } finally {
    await tidy(jobs, root);
  }
});

test('a scheme whose sync stays elsewhere across kit changes is mailed once, and each old card is settled (#2568)', async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const { KitSync, SHIP } = await import('../src/kit-sync.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-else-'));
  const jobs = new HostJobs(() => false);
  try {
    const kit = repo(root, 'kit');
    commit(kit, { [LAND.template]: RECORDING_LAND }, 'v1');
    const projectsDir = join(root, 'projects');
    const s = repo(projectsDir, '5/repo');
    commit(s, { [LAND.path]: RECORDING_LAND, 'tools/land.local.sh': "SMOKE_CMD='true'\n" }, 'setup');
    let saved: KitSyncState | undefined;
    const cards: number[] = [];
    const settled: string[] = [];
    const mails: [number, string][] = [];
    const ks = new KitSync({
      kitDir: kit,
      projectsDir,
      runDir: join(root, 'run'),
      jobs,
      load: () => saved && JSON.parse(JSON.stringify(saved)),
      save: (st) => (saved = st),
      projects: () => [
        { id: 2, name: 'Citadel' },
        { id: 5, name: 'Elsewhere' },
      ],
      home: () => 2,
      chat: async (p) => 100 + p,
      env: () => jobEnv(root),
      canPush: async () => false,
      postCard: (ticket) => (cards.push(ticket), `q${cards.length}`),
      settle: (card) => void settled.push(card.question),
      note: () => {},
      mail: (t, text) => mails.push([t, text]),
      ask: (t, text) => mails.push([t, text]),
    });
    const round = async (n: number) => {
      commit(kit, { [LAND.template]: RECORDING_LAND.replace('# v1', `# v${n}`) }, `v${n}`);
      const before = cards.length;
      await until('the round card', async () => (await ks.poll(), cards.length > before));
      const home = `q${cards.length}`;
      await ks.decide({ ticket: 102, question: home }, SHIP, { id: 7, name: 'cara' });
      await until('the scheme card', async () => (await ks.poll(), saved!.round!.schemes[0].state === 'elsewhere' && cards.length > before + 1));
    };
    await round(2);
    await round(3);
    assert.equal(cards.filter((t) => t === 105).length, 2, 'each round posts its own card');
    assert.equal(mails.filter(([t]) => t === 105).length, 1, "the scheme's Taskmaster is mailed once");
    assert.ok(settled.includes('q2'), "the first round's scheme card is settled when the second replaces it");
  } finally {
    await tidy(jobs, root);
  }
});

// #2824: Theory of Crafting's sync, 2026-12-21 23:03 PST. Its tests fetch Citadel's live UI kit, so main was red too, though main's
// last CI run on that very commit was green 90 min before; Cara got a card recommending Try again. The log is that run's, as
// `gh run view --log-failed` prints it: its escape bytes come as a literal ^[.
const TOC_LOG = `^[[31m⎯⎯⎯⎯^[[39m^[[1m^[[41m Unhandled Rejection ^[[49m^[[22m^[[31m⎯⎯⎯⎯⎯^[[39m
^[[31m^[[1mTypeError^[[22m: Cannot read properties of undefined (reading 'hide')^[[39m
^[[2m Test Files ^[[22m ^[[1m^[[32m146 passed^[[39m^[[22m^[[90m (146)^[[39m
^[[2m      Tests ^[[22m ^[[1m^[[32m1028 passed^[[39m^[[22m^[[90m (1028)^[[39m
##[error]TypeError: Cannot read properties of undefined (reading 'hide')
 ❯ showFailed .cache/citadel-ui/optimistic.js:101:5

This error originated in "app/web/support-values.test.ts" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.
##[error]Process completed with exit code 1.`;
const RED_RUN = 50995125429;
const TOC_SAYS = `echo "ci.yml: completed failure https://github.com/caraminden/theory-of-crafting/actions/runs/${RED_RUN}"; echo "land: CI is red on 8074166d0af4" >&2; echo "land: CI is red on 8074166d0af4 (above), so main is untouched. Fix it, commit, then run this again" >&2`;

type FakeRun = CiRun & { sha: string; log?: string };
/** GitHub for one repo: runs by id, a re-run and a scratch push each making one that ends as told. */
function fakeCi(end: { rerun: string; main: string; mainLog?: string }) {
  const path = '.github/workflows/ci.yml';
  const url = (id: number) => `https://github.com/caraminden/theory-of-crafting/actions/runs/${id}`;
  const runs: FakeRun[] = [];
  const calls: string[] = [];
  const add = (r: Partial<FakeRun> & { sha: string }) => {
    const id = r.id ?? 60000000000 + runs.length;
    runs.push({ id, status: 'completed', conclusion: 'success', attempt: 1, path, branch: 'land/full/x', at: Date.now(), url: url(id), ...r });
  };
  add({ id: RED_RUN, sha: '8074166d0af4', conclusion: 'failure', branch: 'land/full/kit-sync/82b7fca', log: TOC_LOG, at: Date.now() - 1000 });
  const ci: KitCi = {
    run: async (_repo, id) => runs.find((r) => r.id === id) ?? null,
    on: async (_repo, sha, p, since, _env, branch) => runs.findLast((r) => r.sha === sha && r.path === p && r.at >= since && (!branch || r.branch === branch)) ?? null,
    red: async () => runs.find((r) => r.conclusion === 'failure') ?? null,
    rerun: async (_repo, id) => {
      calls.push(`rerun ${id}`);
      const r = runs.find((x) => x.id === id)!;
      if (end.rerun !== 'never') Object.assign(r, { attempt: r.attempt + 1, conclusion: end.rerun });
      return true;
    },
    push: async (_dir, sha, branch) => {
      calls.push(sha ? `push ${branch}` : `delete ${branch}`);
      if (sha) add({ sha, branch, conclusion: end.main, log: end.mainLog ?? TOC_LOG });
      return true;
    },
  };
  const ciLog: KitSyncDeps['ciLog'] = async (_repo, id) => ({ job: 'check', text: runs.find((r) => r.id === id)?.log ?? '' });
  return { ci, ciLog, calls, add, end };
}

async function withCi(name: string, end: Parameters<typeof fakeCi>[0], body: (t: Awaited<ReturnType<typeof failingSync>>, gh: ReturnType<typeof fakeCi>) => Promise<void>, says = TOC_SAYS, deps: Partial<KitSyncDeps> = {}) {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), `kit-sync-${name}-`));
  const jobs = new HostJobs(() => false);
  const gh = fakeCi(end);
  try {
    await body(await failingSync(root, jobs, 1, says, { ci: gh.ci, ciLog: gh.ciLog, ...deps }), gh);
  } finally {
    await tidy(jobs, root);
  }
}
const goCardOnly = (t: { box: { cards: unknown[] } }) => assert.equal(t.box.cards.length, 1, 'no card beyond the go');

test("a CI red that the scheme's main has too, tested now and not by its old green run, asks its Taskmaster and ships once main passes (#2824)", () =>
  withCi('ci-main-red', { rerun: 'failure', main: 'failure' }, async (t, gh) => {
    // Main's own run on this commit was green, before the red.
    gh.add({ sha: git(t.scheme, ['rev-parse', 'HEAD']).trim(), at: Date.now() - 90 * 60_000 });
    await t.polled('main is tested', () => t.state() === 'waiting');
    goCardOnly(t);
    const ref = 'land/full/kit-sync-main/82b7fca';
    assert.deepEqual(gh.calls, [`rerun ${RED_RUN}`, `push ${ref}`, `delete ${ref}`], 'one re-run, one run of main, its scratch branch gone');
    assert.equal(t.box.asks.length, 1);
    const [to, ask] = t.box.asks[0];
    assert.equal(to, 106, "the scheme's Taskmaster is woken");
    assert.match(ask, /main fails the same way without the sync, tested just now/);
    assert.match(ask, /app\/web\/support-values\.test\.ts/, 'the failing test');
    assert.match(ask, /Cannot read properties of undefined \(reading 'hide'\)[\s\S]*optimistic\.js:101:5/, 'its log lines');
    assert.match(ask, new RegExp(`actions/runs/${RED_RUN}`), 'the run');
    assert.ok(
      t.box.notes.some(([n, text]) => n === 102 && /TypeError: Cannot read properties[\s\S]*Its Taskmaster is asked to fix main/.test(text)),
      'people see what broke and who is on it',
    );
    await t.ks.poll();
    assert.equal(gh.calls.length, 3, 'main has not moved: no new run');

    // The fix ships in the scheme: its own CI run on that commit is the proof, so kit sync starts none.
    rmSync(`${t.log}.fail`);
    git(t.scheme, ['checkout', '--', LAND.path]);
    gh.add({ sha: commit(t.scheme, { 'fix.txt': 'the mock returns a handle\n' }, 'the fix') });
    await t.polled('the sync ships by itself', () => t.state() === 'shipped');
    goCardOnly(t);
    assert.equal(gh.calls.length, 3);
    assert.deepEqual(
      readFileSync(t.log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => l.split(' ')[1]),
      ['1', '1'],
      'two ships, both on the go already given',
    );
  }));

test("a CI red that main doesn't have asks the Taskmaster for a fix on the sync branch and ships when the branch has it (#2824)", () =>
  withCi('ci-sync-red', { rerun: 'failure', main: 'success' }, async (t, gh) => {
    await t.polled('main is tested', () => t.state() === 'waiting');
    goCardOnly(t);
    assert.equal(t.box.asks.length, 1);
    assert.match(t.box.asks[0][1], /the sync broke it\. Start a fix now on the sync's branch, kit-sync\//);
    const calls = gh.calls.length;
    git(t.scheme, ['checkout', '--', LAND.path]);
    commit(t.scheme, { 'other.txt': 'unrelated\n' }, 'other');
    await t.ks.poll();
    assert.equal(t.state(), 'waiting', 'an unrelated ship on main is no fix');
    const wt = join(t.projectsDir, '6/kit-sync');
    writeFileSync(join(wt, LAND.path), `${readFileSync(join(wt, LAND.path), 'utf8')}# fixed\n`);
    await t.ks.poll();
    assert.equal(t.state(), 'waiting', 'nor is an edit not committed yet');
    rmSync(`${t.log}.fail`);
    git(wt, [...ID, 'commit', '-qam', 'the fix']);
    await t.polled('the sync ships by itself', () => t.state() === 'shipped');
    goCardOnly(t);
    assert.equal(gh.calls.length, calls, 'no CI of main for it');
  }));

test('a CI red whose failed job passes when run again is a flake: the sync ships with nobody asked and no run of main (#2824)', () =>
  withCi('ci-flake', { rerun: 'success', main: 'failure' }, async (t, gh) => {
    rmSync(`${t.log}.fail`);
    await t.polled('the sync ships', () => t.state() === 'shipped');
    goCardOnly(t);
    assert.deepEqual([t.box.asks.length, gh.calls], [0, [`rerun ${RED_RUN}`]]);
  }));

test('main red on something else is not called the same red (#2824)', () =>
  withCi('ci-other-red', { rerun: 'failure', main: 'failure', mainLog: 'not ok 9 - another test' }, async (t) => {
    await t.polled('main is tested', () => t.state() === 'waiting');
    goCardOnly(t);
    assert.match(t.box.asks[0][1], /couldn't tell whose red it is[\s\S]*red too but on something else[\s\S]*not ok 9 - another test/);
  }));

test("a main that stays red gets a bounded number of CI runs, then a card that doesn't recommend Try again (#2824)", () =>
  withCi('ci-bound', { rerun: 'failure', main: 'failure' }, async (t, gh) => {
    await t.polled('main is tested', () => t.state() === 'waiting');
    git(t.scheme, ['checkout', '--', LAND.path]);
    for (let i = 0; i < 8 && t.state() !== 'failed'; i++) {
      commit(t.scheme, { 'n.txt': `${i}\n` }, `move ${i}`);
      await t.ks.poll();
      await t.polled('its look ends', () => t.state() !== 'rechecking');
    }
    assert.equal(t.state(), 'failed');
    assert.equal(gh.calls.filter((c) => c.startsWith('push')).length, 6);
    assert.equal(t.box.asks.length, 1, 'asked once, not at each move');
    const q = t.box.cards[1].card.questions[0];
    assert.match(q.question, /main stayed red through 6 checks/);
    assert.ok(!q.options?.some((o) => o.recommended));
  }));

test('a main that moved and passes gets one ship with nobody asked, then the Taskmaster is asked (#2824)', () =>
  withCi('ci-main-moved', { rerun: 'failure', main: 'success' }, async (t) => {
    git(t.scheme, ['checkout', '--', LAND.path]);
    commit(t.scheme, { 'other.txt': 'unrelated\n' }, 'other');
    await t.polled('it stops shipping by itself', () => ['waiting', 'failed'].includes(t.state() ?? ''));
    assert.equal(t.state(), 'waiting');
    goCardOnly(t);
    assert.equal(readFileSync(t.log, 'utf8').trim().split('\n').length, 2, 'the go and one more');
    assert.equal(t.box.asks.length, 1);
    assert.match(t.box.asks[0][1], /the sync broke it/);
  }));

for (const [name, stuck, says] of [
  ['the re-run', 'rerun', /re-run of its failed job gave no answer in 90 min/],
  ["main's run", 'main', /its CI could not be run on main/],
] as const)
  test(`a CI that never answers for ${name} ends in an ask after its time limit, and holds up no newer kit change (#2824)`, () => {
    let clock = Date.now();
    return withCi(
      `ci-late-${stuck}`,
      { rerun: stuck === 'rerun' ? 'never' : 'failure', main: 'success' },
      async (t, gh) => {
        if (stuck === 'main') gh.ci.on = async () => null;
        for (let i = 0; i < 4; i++) await t.ks.poll();
        assert.equal(t.state(), 'rechecking', 'within the limit it waits');
        clock += 91 * 60_000;
        await t.polled('it stops waiting', () => t.state() !== 'rechecking');
        assert.equal(t.state(), 'waiting');
        assert.equal(t.ks.active(), false);
        goCardOnly(t);
        assert.equal(t.box.asks.length, 1);
        assert.match(t.box.asks[0][1], says);
      },
      TOC_SAYS,
      { now: () => clock },
    );
  });

test('a scratch push GitHub refuses ends in an ask at once (#2824)', () =>
  withCi('ci-push-refused', { rerun: 'failure', main: 'success' }, async (t, gh) => {
    gh.ci.push = async () => false;
    await t.polled('it stops waiting', () => t.state() !== 'rechecking');
    assert.equal(t.state(), 'waiting');
    goCardOnly(t);
    assert.match(t.box.asks[0][1], /couldn't tell whose red it is[\s\S]*its CI could not be run on main/);
  }));

test('fixes that never pass end in a card after 3 ships by itself (#2824)', () =>
  withCi('ci-tries', { rerun: 'failure', main: 'success' }, async (t) => {
    const wt = join(t.projectsDir, '6/kit-sync');
    for (let i = 0; i < 6 && t.state() !== 'failed'; i++) {
      await t.polled('it waits on a fix', () => t.state() === 'waiting');
      git(wt, [...ID, 'commit', '-q', '--allow-empty', '-m', `fix ${i}`]);
      await t.polled('the fix is taken up', () => t.state() !== 'waiting');
    }
    assert.equal(t.state(), 'failed');
    assert.equal(readFileSync(t.log, 'utf8').trim().split('\n').length, 4, 'the go and 3 more');
    assert.equal(t.box.cards.length, 2);
  }));

test("a scheme whose own CI reader names no run has its red run found by the ship's commit (#2824)", () =>
  withCi(
    'ci-no-url',
    { rerun: 'failure', main: 'failure' },
    async (t, gh) => {
      await t.polled('the ship ends', () => ['waiting', 'failed'].includes(t.state() ?? ''));
      assert.equal(t.state(), 'waiting');
      assert.equal(gh.calls[0], `rerun ${RED_RUN}`);
      goCardOnly(t);
    },
    // Peek Auras' script names jobs, not runs.
    `git remote add origin https://github.com/caraminden/theory-of-crafting.git; echo "windows: failure (12 min)"; echo "land: CI is red on $(git rev-parse --short=12 HEAD)" >&2; echo "land: CI is red on $(git rev-parse --short=12 HEAD) (above), so main is untouched" >&2`,
  ));

test("a scheme paused while its main's CI runs is dropped and leaves no scratch branch (#2824)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), 'kit-sync-ci-hold-'));
  const jobs = new HostJobs(() => false);
  const gh = fakeCi({ rerun: 'failure', main: 'failure' });
  let hold = 0;
  try {
    const t = await failingSync(root, jobs, 1, TOC_SAYS, {
      ci: { ...gh.ci, on: async () => null }, // main's run never shows
      ciLog: gh.ciLog,
      projects: () => [
        { id: 2, name: 'Citadel' },
        { id: 6, name: 'Theory', kit_sync_hold: hold },
      ],
    });
    await t.polled('main is pushed', () => gh.calls.some((c) => c.startsWith('push')));
    assert.equal(t.state(), 'rechecking');
    hold = 1;
    await t.ks.poll();
    assert.equal(t.state(), 'dropped');
    assert.match(gh.calls.at(-1)!, /^delete /);
    assert.equal(t.box.asks.length, 0);
  } finally {
    await tidy(jobs, root);
  }
});

// #2833: Cara, 2026-12-22: "Can we just auto ship the kit syncs? im never going to say no".
const CARA = { id: 1, name: 'Cara' };
/** A kit one version ahead of its schemes, by project id; a ship waits while <log>.hold exists. `mk` is a server start: the saved round and nothing else. */
function goRound(root: string, schemes: Record<number, { name: string; smoke?: string; land?: string | null }>) {
  const land1 = `${RECORDING_LAND}while [ -e "$KIT_TEST_LOG.hold" ]; do sleep 0.05; done\n[ ! -e "$KIT_TEST_LOG.down" ] || { cat "$KIT_TEST_LOG.down"; exit 75; }\n${lines(12).replaceAll('line', '# line')}`;
  const kit = repo(root, 'kit');
  const guard = (v: number) => `# guard v${v}\n`;
  const first = commit(kit, { [LAND.template]: land1, [GUARD.template]: guard(1) }, 'v1');
  const projectsDir = join(root, 'projects');
  for (const [n, x] of Object.entries(schemes)) {
    const s = repo(projectsDir, `${n}/repo`);
    // One that ships by pull request has no land.sh, only a guard that is behind.
    const land = x.land === null ? { [GUARD.path]: guard(1) } : { [LAND.path]: x.land ?? land1 };
    commit(s, { ...land, 'tools/land.local.sh': `SMOKE_CMD='${x.smoke ?? 'true'}'\n` }, `setup\n\n${TRAILER}: ${first}`);
    if (x.land !== null) {
      git(s, ['update-index', '--chmod=+x', LAND.path]);
      git(s, [...ID, 'commit', '-q', '-m', 'exec']);
    }
  }
  const bump = (n: number) => commit(kit, { [LAND.template]: land1.replace('# v1', `# v${n}: a kit fix`), [GUARD.template]: guard(n) }, `v${n}`);
  bump(2);
  const log = join(root, 'shipped.log');
  writeFileSync(log, '');
  const box = {
    saved: undefined as KitSyncState | undefined,
    cards: [] as { ticket: number; question: string }[],
    settled: [] as [string, string][],
    notes: [] as [number, string][],
    mails: [] as [number, string][],
    held: new Set<number>(),
    go: CARA as Awaited<ReturnType<NonNullable<KitSyncDeps['go']>>> | undefined,
    mostShipping: 0,
    late: 0,
  };
  const mk = async (jobs: KitSyncDeps['jobs']) => {
    const { KitSync } = await import('../src/kit-sync.ts');
    return new KitSync({
      kitDir: kit,
      projectsDir,
      runDir: join(root, 'run'),
      jobs,
      load: () => box.saved && JSON.parse(JSON.stringify(box.saved)),
      save: (x) => {
        box.saved = JSON.parse(JSON.stringify(x));
        box.mostShipping = Math.max(box.mostShipping, x.round?.schemes.filter((y) => y.state === 'shipping').length ?? 0);
      },
      now: () => Date.now() + box.late,
      projects: () => [{ id: 2, name: 'Citadel' }, ...Object.entries(schemes).map(([id, x]) => ({ id: Number(id), name: x.name, kit_sync_hold: box.held.has(Number(id)) ? 1 : 0 }))],
      home: () => 2,
      chat: async (p) => 100 + p,
      ...(box.go ? { go: async () => box.go! } : {}),
      env: (person) => ({ ...jobEnv(root), KIT_TEST_LOG: log, KIT_TEST_WHO: String(person) }),
      canPush: async (dir) => !dir.includes('/5/'),
      postCard: (ticket, card) => (box.cards.push({ ticket, question: card.questions[0].question }), `q${box.cards.length}`),
      settle: (card, line) => box.settled.push([card.question, line]),
      note: (t, text) => box.notes.push([t, text]),
      mail: (t, text) => box.mails.push([t, text]),
      ask: (t, text) => box.mails.push([t, text]),
    });
  };
  const states = () => Object.fromEntries((box.saved?.round?.schemes ?? []).map((x) => [x.name, x.state]));
  /** Who each ship ran as, in order. */
  const shippedAs = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(' ')[1]);
  const home = () => box.notes.filter(([t]) => t === 102).map(([, text]) => text);
  return { box, mk, states, shippedAs, home, log, bump };
}
async function withGo(name: string, schemes: Parameters<typeof goRound>[1], body: (t: ReturnType<typeof goRound> & { jobs: KitSyncDeps['jobs']; restarted: (what: string, ok: () => boolean) => Promise<void> }) => Promise<void>) {
  const { HostJobs } = await import('../src/host-job.ts');
  const root = mkdtempSync(join(tmpdir(), `kit-sync-${name}-`));
  const jobs = new HostJobs(() => false);
  try {
    const t = goRound(root, schemes);
    // Every look is by a server that just started, so each step also stands for a restart there.
    await body({ ...t, jobs, restarted: async (what, ok) => void (await until(what, async () => (await (await t.mk(jobs)).poll(), ok()))) });
  } finally {
    await tidy(jobs, root);
  }
}

test('a round ships what passed on the standing go with no card, one at a time and once each through restarts, and Citadel gets one line (#2833)', () =>
  withGo(
    'auto',
    { 3: { name: 'One' }, 4: { name: 'Red', smoke: 'echo broke; exit 3' }, 5: { name: 'Genesis' }, 6: { name: 'ByPull', land: null }, 7: { name: 'Resting' }, 8: { name: 'Clash', land: RECORDING_LAND.replace('# v1', '# its own') + lines(12).replaceAll('line', '# line') }, 9: { name: 'Two' } },
    async (t) => {
      t.box.held.add(7);
      await t.restarted('both ship', () => t.states().One === 'shipped' && t.states().Two === 'shipped');
      assert.deepEqual(t.states(), { One: 'shipped', Red: 'red', Genesis: 'elsewhere', ByPull: 'pr', Clash: 'conflict', Two: 'shipped' });
      assert.deepEqual(t.shippedAs(), ['1', '1'], 'each shipped once, as the standing go');
      assert.equal(t.box.mostShipping, 1);
      assert.deepEqual(
        t.box.cards.map((c) => c.ticket),
        [105],
        "the only card is the scheme's own, where that login can't push",
      );
      assert.deepEqual(t.box.mails.map(([n]) => n).sort(), [104, 105, 108], 'the red, the unpushable and the clashing schemes hear as before');
      await (await t.mk(t.jobs)).poll();
      assert.equal(t.home().length, 1, t.home().join('\n'));
      const [line] = t.home();
      assert.match(line, /pushed as Cara: One, Two\. Waiting on a card in the scheme's own chat, as Cara's GitHub login can't push there: Genesis\./);
      assert.match(line, /Check failed[^.]*: Red\. Clashes[^.]*: Clash\. Ships by pull request[^.]*: ByPull\. Paused, so left out: Resting\./);
    },
  ));

test('a round with nothing ready says so in one line, asks nothing and ships nothing (#2833)', () =>
  withGo('none', { 4: { name: 'Red', smoke: 'exit 3' } }, async (t) => {
    await t.restarted('the check fails', () => t.states().Red === 'red');
    await (await t.mk(t.jobs)).poll();
    assert.equal(t.box.cards.length, 0);
    assert.equal(t.home().length, 1);
    assert.match(t.home()[0], /nothing is ready to ship\. Check failed[^.]*: Red\.$/);
  }));

test("a standing go whose link is broken pushes nothing: Citadel's chat is told and a card asks; a working link settles it and ships (#2833)", () =>
  withGo('broken', { 3: { name: 'One' } }, async (t) => {
    t.box.go = { broken: "Cara's GitHub link stopped working" };
    await t.restarted('the card is posted', () => t.box.cards.length > 0);
    await (await t.mk(t.jobs)).poll();
    assert.deepEqual([t.states().One, t.box.cards.length, t.shippedAs().length], ['green', 1, 0]);
    assert.equal(t.box.cards[0].ticket, 102);
    assert.match(t.box.cards[0].question, /but Cara's GitHub link stopped working\. Ready: One\. Ship the 1 ready one, pushed as you\?/);
    assert.equal(t.home().length, 1, 'said once');
    assert.match(t.home()[0], /Cara's GitHub link stopped working, so the kit syncs can't ship by themselves/);
    t.box.go = CARA;
    await t.restarted('it ships', () => t.states().One === 'shipped');
    assert.deepEqual(t.shippedAs(), ['1']);
    assert.deepEqual(
      t.box.settled.map(([q]) => q),
      ['q1'],
    );
  }));

test("a link that breaks mid-round puts what hasn't shipped on a card, whose answer ships as the one who gave it (#2833)", () =>
  withGo('lapsed', { 3: { name: 'One' }, 9: { name: 'Two' } }, async (t) => {
    writeFileSync(`${t.log}.hold`, '');
    await t.restarted('the first ship runs', () => t.states().One === 'shipping');
    // A newer kit change waits for the round while a ship runs.
    const kit = t.box.saved!.round!.kit;
    t.bump(3);
    await (await t.mk(t.jobs)).poll();
    assert.equal(t.box.saved!.round!.kit, kit);
    t.bump(2);
    t.box.go = { broken: "Cara's GitHub link stopped working" };
    rmSync(`${t.log}.hold`);
    await t.restarted('the second is asked about', () => t.box.cards.length > 0);
    assert.deepEqual(t.states(), { One: 'shipped', Two: 'green' });
    assert.match(t.box.cards[0].question, /Ready: Two\. Ship the 1 ready one/);
    await (await t.mk(t.jobs)).decide({ ticket: 102, question: 'q1' }, 'Ship it', { id: 2, name: 'Josh' });
    await t.restarted('the second ships', () => t.states().Two === 'shipped');
    assert.deepEqual(t.shippedAs(), ['1', '2']);
  }));

for (const answered of [true, false])
  test(`a ship retried after the link broke is asked about on a card of its own when the first was ${answered ? 'answered' : 'still open'}, and ships once the link works (#2833)`, () =>
    withGo('lapsed-retry', { 3: { name: 'One' }, 9: { name: 'Two' } }, async (t) => {
      writeFileSync(`${t.log}.hold`, '');
      await t.restarted('the first ship runs', () => t.states().One === 'shipping');
      t.box.go = { broken: "Cara's GitHub link stopped working" };
      writeFileSync(`${t.log}.down`, GITHUB_DOWN);
      rmSync(`${t.log}.hold`);
      await t.restarted('the second is asked about', () => t.box.cards.length > 0);
      assert.deepEqual(t.states(), { One: 'retrying', Two: 'green' });
      rmSync(`${t.log}.down`);
      if (answered) {
        await (await t.mk(t.jobs)).decide({ ticket: 102, question: 'q1' }, 'Ship it', { id: 2, name: 'Josh' });
        await t.restarted('the second ships', () => t.states().Two === 'shipped');
      }
      t.box.late = 11 * 60_000;
      await t.restarted('the retry is asked about', () => t.box.cards.length > 1);
      assert.match(t.box.cards[1].question, answered ? /Ready: One\. Ship the 1 ready one/ : /Ready: One, Two\. Ship the 2 ready ones/);
      assert.deepEqual(
        t.box.settled.map(([q]) => q),
        answered ? [] : ['q1'],
      );
      assert.equal(t.home().filter((l) => /GitHub link stopped working/.test(l)).length, 1, 'said once');
      t.box.go = CARA;
      await t.restarted('both are shipped', () => t.states().One === 'shipped' && t.states().Two === 'shipped');
      assert.deepEqual(t.shippedAs(), answered ? ['1', '2', '1'] : ['1', '1', '1']);
      assert.ok(
        t.home().some((l) => /One shipped/.test(l)),
        'a ship whose trouble was told says it is over',
      );
    }));

test('a standing go that changes hands mid-round ships the rest as its new person (#2833)', () =>
  withGo('handover', { 3: { name: 'One' }, 9: { name: 'Two' } }, async (t) => {
    writeFileSync(`${t.log}.hold`, '');
    await t.restarted('the first ship runs', () => t.states().One === 'shipping');
    t.box.go = { id: 2, name: 'Josh' };
    rmSync(`${t.log}.hold`);
    await t.restarted('both ship', () => t.states().Two === 'shipped');
    assert.deepEqual(t.shippedAs(), ['1', '2']);
  }));

test('a scheme paused while it waits its turn on the standing go is not shipped (#2833)', () =>
  withGo('paused', { 3: { name: 'One' }, 9: { name: 'Two' } }, async (t) => {
    writeFileSync(`${t.log}.hold`, '');
    await t.restarted('the first ship runs', () => t.states().One === 'shipping');
    t.box.held.add(9);
    await (await t.mk(t.jobs)).poll();
    rmSync(`${t.log}.hold`);
    await t.restarted('the first ships', () => t.states().One === 'shipped');
    assert.equal(t.states().Two, 'dropped');
    assert.deepEqual(t.shippedAs(), ['1']);
  }));

test('a round saved with its card unanswered ships on the standing go and settles the card; an answered one keeps its answer (#2833)', async () => {
  const saved = (name: string, body: Parameters<typeof withGo>[2]) =>
    withGo(name, { 3: { name: 'One' }, 9: { name: 'Two' } }, async (t) => {
      t.box.go = undefined; // the server before this change: a card asks
      await t.restarted('the card is posted', () => t.box.cards.length > 0);
      await body(t);
    });
  await saved('old-open', async (t) => {
    t.box.go = CARA;
    await t.restarted('both ship', () => t.states().Two === 'shipped');
    assert.deepEqual(t.shippedAs(), ['1', '1']);
    assert.equal(t.box.settled.length, 1);
    assert.equal(t.box.settled[0][0], 'q1');
    assert.ok(t.box.settled[0][1].includes(`no longer wait for a go (${STANDING_GO.said})`), t.box.settled[0][1]);
    assert.equal(t.box.cards.length, 1);
  });
  await saved('old-broken', async (t) => {
    t.box.go = { broken: "Cara's GitHub link stopped working" };
    for (let i = 0; i < 2; i++) await (await t.mk(t.jobs)).poll();
    assert.deepEqual([t.box.cards.length, t.box.settled.length, t.home().length], [1, 0, 1], 'the card stays, and the chat hears once why');
    assert.match(t.home()[0], /GitHub link stopped working/);
  });
  await saved('old-no', async (t) => {
    await (await t.mk(t.jobs)).decide({ ticket: 102, question: 'q1' }, 'Not now', { id: 2, name: 'Josh' });
    t.box.go = CARA;
    await (await t.mk(t.jobs)).poll();
    assert.deepEqual(t.states(), { One: 'dropped', Two: 'dropped' });
    assert.deepEqual([t.shippedAs(), t.box.settled, t.home()], [[], [], []]);
  });
  await saved('old-yes', async (t) => {
    await (await t.mk(t.jobs)).decide({ ticket: 102, question: 'q1' }, 'Ship it', { id: 2, name: 'Josh' });
    t.box.go = CARA;
    await t.restarted('both ship', () => t.states().Two === 'shipped');
    assert.deepEqual(t.shippedAs(), ['2', '2'], 'as the one who answered');
    assert.deepEqual(t.box.settled, []);
  });
});

test("a failed ship on the standing go gets its card, or its Taskmaster's fix, as one on a person's go does (#2833)", async () => {
  const { HostJobs } = await import('../src/host-job.ts');
  for (const [name, says] of [
    ['refused', REFUSED],
    ['red', undefined],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), `kit-sync-go-${name}-`));
    const jobs = new HostJobs(() => false);
    try {
      const t = await failingSync(root, jobs, 1, says, { go: async () => CARA });
      if (says) {
        assert.equal(t.state(), 'failed');
        assert.deepEqual(
          t.box.cards.map((c) => [c.ticket, c.card.questions[0].options?.[0].label]),
          [[102, 'Try again']],
        );
        continue;
      }
      assert.deepEqual([t.state(), t.box.cards.length, t.box.asks.length], ['waiting', 0, 1]);
      rmSync(`${t.log}.fail`);
      const wt = join(t.projectsDir, '6/kit-sync');
      git(wt, [...ID, 'commit', '-q', '--allow-empty', '-m', 'the fix']);
      await t.polled('the fixed sync ships', () => t.state() === 'shipped');
      assert.match(t.box.notes.filter(([n]) => n === 102).at(-1)![1], /Theory shipped/, 'a ship whose trouble was told says it is over');
    } finally {
      await tidy(jobs, root);
    }
  }
});

test('the standing go is one person, only while GitHub takes their own link (#2833)', async () => {
  const user = (over = {}) => ({ id: 1, login: STANDING_GO.login, name: 'Cara', disabled_at: null, ...over }) as Parameters<typeof standingGo>[0][number];
  const link = (kept: boolean, takes: boolean) => {
    const works = kept && takes;
    let asked = false;
    return {
      check: async () => void (asked = true),
      token: () => (asked && works ? { secret: 's', login: 'gh', limited: false } : null),
      login: () => (kept ? { login: 'gh', failed: !works } : null),
    };
  };
  const other = user({ id: 2, login: 'josh', name: 'Josh' });
  assert.deepEqual(await standingGo([other, user()], link(true, true)), CARA);
  assert.deepEqual(await standingGo([user()], link(true, false)), { broken: "Cara's GitHub link stopped working" });
  assert.deepEqual(await standingGo([user()], link(false, false)), { broken: "Cara hasn't linked GitHub" });
  for (const users of [[other], [other, user({ disabled_at: 5 })]]) assert.ok('broken' in (await standingGo(users, link(true, true))), 'never someone else');
});
