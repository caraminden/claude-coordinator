// A ship's run on GitHub's runners and its desktop fallback (#2209, ADR 0043), beside the land tests' parts (#2208).
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, setup, ci, write } from './land-fixture.ts';
import { landLog, ciDown, offlineRunners } from './land-setup.ts';

// #2209 (Cara, 2026-11-27: "github should actually be the main CI? with my desktop as the fallback"): main's tests.yml
// with the shard job sends a ship's run to GitHub's runners; the desktop takes it when GitHub can't, with no person.
const onGitHub = (r: ReturnType<typeof setup>) => write(r.source, { '.github/workflows/tests.yml': 'jobs:\n  shard:\n' }, 'shards');

test("a ship's run on GitHub needs no desktop runner online, and lands on its green", () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_RUNNERS: '0', LAND_CI_GH_START: '0', FAKE_CI_SLOW: '1' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /the full suite on GitHub's runners, 20 ways .*CI passed on \w+ in \d+s \(https:\/\/ci\/7\)/s);
  assert.doesNotMatch(c.calls(), /dispatches|cancel/);
  assert.equal(c.localRuns(), 0);
  // #2210: before its push the landing marks itself (pre-yield.<its pid>), so Citadel's pre-ship runs give it GitHub's slots.
  assert.equal(readdirSync(join(git(r.live, 'rev-parse', '--absolute-git-dir'), 'cc-deploy')).filter((f) => /^pre-yield\.\d+$/.test(f)).length, 1);
});

test("a ship's run on GitHub with shards not started, or failed before any test, goes to the desktop and lands on its run", () => {
  for (const [extra, why] of [
    [{ FAKE_CI: 'queued', FAKE_GH_JOBS: '0 20 5' }, /GitHub started only 15 of 20 shards within 0s \(its slots are taken, or it is having trouble\), so the run goes to Cara's desktop instead/],
    [{ FAKE_CI: 'red', FAKE_STEP: 'the tools the tests need' }, /GitHub's run failed in its step "the tools the tests need", before its tests ran \(https:\/\/ci\/7\), so the run goes to Cara's desktop/],
    // A shard red in its tests beside one that never ran them: the run's verdict is the desktop's.
    [{ FAKE_CI: 'red', FAKE_STEP: 'the full suite\tthe tools the tests need' }, /failed in its step "the tools the tests need", before its tests ran/],
    [{ FAKE_CI: 'queued', FAKE_LAG: '1' }, /GitHub listed no run within 0s, so the run goes to Cara's desktop/],
    [{ FAKE_CI: 'queued', FAKE_GH_JOBS: 'down' }, /GitHub didn't say whether the run's shards had started \(3 asks\)/],
    [{ FAKE_CI: 'running', LAND_CI_TIMEOUT: '0', LAND_CI_GH_START: '600' }, /CI didn't finish within 0s of starting, so the run goes to Cara's desktop/],
    [{ FAKE_CI: 'cancelled', FAKE_STEP: '-' }, /GitHub's run ended as cancelled, with no failed step, so the run goes to Cara's desktop/],
  ] as const) {
    const r = setup();
    const c = ci(r);
    onGitHub(r);
    r.commit(r.wt, 'b.txt', 'mine\n');
    const shared = join(r.dir, 'shared');
    const res = c.run({ FAKE_CI_RERUN: 'green', LAND_CI_GH_START: '0', COORDINATOR_SHARED_DIR: shared, ...extra });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, why);
    assert.match(res.stderr, /CI passed on \w+ in \d+s \(https:\/\/ci\/8\)/);
    assert.equal(git(r.source, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'));
    assert.match(c.calls(), /dispatches -f ref=land\/ticket\/1-x -f inputs\[where\]=desktop/);
    assert.equal(/runs\/7\/cancel/.test(c.calls()), !('FAKE_LAG' in extra) && extra.FAKE_CI !== 'red' && extra.FAKE_CI !== 'cancelled', 'only a listed run still going is cancelled');
    assert.match(landLog(shared), /· ci to desktop · ticket\/1-x · /);
    assert.equal(c.localRuns(), 0);
  }
});

// #2629: on 2026-12-02 GitHub's runs list filtered by head_sha missed two ships' runs for over an hour (its Actions
// incident) while its plain list had them; each ship called its run missing at 60s and sent CI to the desktop.
test("a ship's run GitHub's head_sha list misses but its plain list has is found: it stays on GitHub", () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_LIST_LAG: '99', LAND_CI_GH_START: '0', FAKE_CI_SLOW: '1' });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /listed no run|goes to Cara's desktop/);
  assert.match(res.stderr, /CI passed on \w+ in \d+s \(https:\/\/ci\/7\)/);
  assert.doesNotMatch(c.calls(), /dispatches/);
});

// The case a non-empty filtered list hid (#2629's review): it shows only an older red run of the same commit, so the
// new run had to come from the plain list, or the ship called it missing and its desktop run was left queued.
test("a ship's new run is found though GitHub's head_sha list shows only an older red run of the same commit", () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  git(r.wt, 'rebase', '-q', 'main');
  const res = c.run({ FAKE_LIST_LAG: '99', FAKE_OLD_RUN: `${git(r.wt, 'rev-parse', 'HEAD')} completed failure`, LAND_CI_GH_START: '0', FAKE_CI_SLOW: '1' });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /listed no run|goes to Cara's desktop/);
  assert.match(res.stderr, /CI passed on \w+ in \d+s \(https:\/\/ci\/7\)/);
  assert.doesNotMatch(c.calls(), /dispatches/);
});

test("the desktop's run GitHub's head_sha list misses is still cancelled once the suite runs on perigee instead", () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_LIST_LAG: '99', FAKE_CI: 'queued', FAKE_GH_JOBS: '0 20 5', LAND_CI_GH_START: '0', LAND_CI_START: '1', LAND_CI_START_ONLINE: '2' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /so the run goes to Cara's desktop instead.*CI FALLBACK: no runner started the job within 2s/s);
  assert.match(c.calls(), /runs\/7\/cancel/);
  assert.match(c.calls(), /runs\/8\/cancel/, 'the queued desktop run nobody waits on is cancelled');
});

test('a red on GitHub in the full suite is a verdict: refused, and the desktop is not asked', () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_CI: 'red', FAKE_CI_RERUN: 'green' });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /test\/real\.test\.ts/);
  assert.doesNotMatch(c.calls(), /dispatches/);
});

test('GitHub broken with no desktop runner online: the suite runs here, loudly, and the next ship asks GitHub again', () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_CI: 'red', FAKE_STEP: 'the tools the tests need', FAKE_RUNNERS: '0' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /CI FALLBACK: GitHub's run failed in its step "the tools the tests need", before its tests ran \(https:\/\/ci\/7\), and no citadel-ci-linux runner is registered/);
  assert.doesNotMatch(c.calls(), /dispatches/);
  assert.equal(c.localRuns(), 1);
  assert.ok(!existsSync(ciDown(r)), 'no note that skips CI for the next ships');
});

// #2299: the desktop's registered runners offline on GitHub can still take the run: it goes there, and the runner pool
// starts one for the queued job, rather than the suite running on perigee.
test("GitHub broken with the desktop's runners offline: the run goes to the desktop for the runner pool to start one (#2299)", () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_CI: 'red', FAKE_STEP: 'the tools the tests need', FAKE_CI_RERUN: 'green', FAKE_RUNNERS_FILE: offlineRunners(r.dir, 3) });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /before its tests ran \(https:\/\/ci\/7\), so the run goes to Cara's desktop instead \(the runner pool starts a runner for it\)/);
  assert.match(res.stderr, /CI passed on \w+ in \d+s \(https:\/\/ci\/8\)/);
  assert.match(c.calls(), /dispatches -f ref=land\/ticket\/1-x -f inputs\[where\]=desktop/);
  assert.doesNotMatch(res.stderr, /CI FALLBACK/);
  assert.equal(c.localRuns(), 0);
});

// #2299 review: offline is the desktop's idle state, so slow shards still go there.
test("shards slow to start with the desktop's runners offline: the run goes to the desktop, where the job starts one (#2299)", () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_CI: 'queued', FAKE_GH_JOBS: '0 20 5', FAKE_CI_RERUN: 'green', LAND_CI_GH_START: '0', FAKE_RUNNERS_FILE: offlineRunners(r.dir, 3) });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /GitHub started only 15 of 20 shards within 0s .*, so the run goes to Cara's desktop instead \(the runner pool starts a runner for it\)/);
  assert.match(res.stderr, /CI passed on \w+ in \d+s \(https:\/\/ci\/8\)/);
  assert.match(c.calls(), /runs\/7\/cancel/);
  assert.equal(c.localRuns(), 0);
});

test('shards slow to start with no desktop runner online: the ship keeps waiting on GitHub and lands on its run', () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_CI_SLOW: '1', FAKE_GH_JOBS: '0 20 5', FAKE_RUNNERS: '0', LAND_CI_GH_START: '0' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /GitHub started only 15 of 20 shards within 0s .*, and no citadel-ci-linux runner is registered, so this keeps waiting on GitHub's run \(https:\/\/ci\/7\).*CI passed on \w+ in \d+s \(https:\/\/ci\/7\)/s);
  assert.doesNotMatch(c.calls(), /dispatches|cancel/);
  assert.equal(c.localRuns(), 0);
});

// #2378: a run that failed before any job started (Theory of Crafting's kit sync, 2026-11-29: a GitHub outage) says nothing
// about the commit, so it gets one fresh run; a workflow file GitHub can't run fails the same way twice, and that is red.
test('a run that failed before any job started gets one fresh run: green ships, the same failure again is red', () => {
  for (const [rerun, status] of [
    ['green', 0],
    ['red', 1],
  ] as const) {
    const r = setup();
    const c = ci(r);
    r.commit(r.wt, 'b.txt', 'mine\n');
    const shared = join(r.dir, 'shared');
    const res = c.run({ FAKE_CI: 'red', FAKE_STEP: 'no jobs', FAKE_CI_RERUN: rerun, COORDINATOR_SHARED_DIR: shared });
    assert.equal(res.status, status, res.stderr);
    assert.match(res.stderr, /the CI run on \w+ failed before any job started, as a GitHub outage does too \(https:\/\/ci\/7\), so it says nothing about this commit: running CI once more/, rerun);
    assert.doesNotMatch(res.stderr, /ci\/9/, `one fresh run only: ${rerun}`);
    assert.match(landLog(shared), new RegExp(`· no-jobs rerun · ticket/1-x · https://ci/7 · ${rerun}$`, 'm'), 'its own retro line, not a cut-off');
    if (rerun === 'green') assert.match(res.stderr, /CI passed on \w+ in \d+s \(https:\/\/ci\/8\)/);
    else assert.match(res.stderr, /failed before any job started a second time \(https:\/\/ci\/7, then https:\/\/ci\/8\), so not a GitHub outage: a workflow file GitHub cannot run, or an account problem/);
    assert.equal(c.localRuns(), 0);
  }
});

// #2378: on GitHub's runners the desktop's run is that fresh run (#2209), so failing there the same way is red, with no third.
test('a run on GitHub that failed before any job started goes to the desktop, and failing there the same way is red', () => {
  const r = setup();
  const c = ci(r);
  onGitHub(r);
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = c.run({ FAKE_CI: 'red', FAKE_STEP: 'no jobs', FAKE_CI_RERUN: 'red', LAND_CI_GH_START: '0' });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /GitHub's run failed before any job started \(https:\/\/ci\/7\), so the run goes to Cara's desktop/);
  assert.match(res.stderr, /failed before any job started a second time \(https:\/\/ci\/7, then https:\/\/ci\/8\), so not a GitHub outage/);
  assert.doesNotMatch(res.stderr, /ci\/9|running CI once more/);
  assert.equal(c.calls().match(/dispatches/g)?.length, 1);
  assert.equal(c.localRuns(), 0);
});
