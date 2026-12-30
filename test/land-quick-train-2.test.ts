// The gap train (#2243, tools/land/quick.sh), part 2 of 2: a red quick check, the full run kept, an empty line, and
// at most one quick train between full ones. The shared setup is in land-quick-train-setup.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, landAsync } from './land-fixture.ts';
import { line } from './land-train-fixture.ts';
import { scriptEnv } from './script-env.ts';
import { until } from './wait.ts';
import { retro } from './land-train-early-setup.ts';
import { mixed, on, quick, quickCalls } from './land-quick-train-setup.ts';

const low = { LAND_RISK: 'low' };

test('gap train: a red quick check sends the ship that changed the failing file back to the full train, and the rest ship on a second check', async () => {
  const l = await line(mixed, (d) => ({ ...quick(d), FAKE_QUICK_OUT_1: 'light check: red: f6.txt' }), on);
  const done = await l.go();
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.match(done[4].stderr, /land: quick train: ticket\/6-x changed f6.txt, red in its quick check, so it leaves for the full train/);
  assert.match(done[4].stderr, /land: quick train: checked again without them, green on/);
  assert.match(done[4].stderr, /land: no CI run: a quick train, green on its quick check/);
  assert.doesNotMatch(done[5].stderr, /it was a quick train/);
  // 5 alone on the quick train; 6 back in line, behind 4, on the full trains.
  assert.deepEqual(l.subjects().slice(0, 5), ['base', 'f1.txt: 1', 'f2.txt: 2', 'f3.txt: 3', 'f5.txt: 5']);
  assert.deepEqual(l.subjects().slice(5).sort(), ['f4.txt: 4', 'f6.txt: 6', 's7.txt: 7']);
  const calls = quickCalls(l.r.dir);
  assert.equal(calls.length, 2, calls.join('\n'));
  assert.match(calls[0], /^head f6.txt: 6 /);
  assert.match(calls[1], /^head f5.txt: 5 /);
  assert.ok(retro(l.r.dir, 'quick train · ticket/5-x · red: f6.txt · pinned: ').length === 1, retro(l.r.dir, 'quick train').join('\n'));
  l.done();
});

test('gap train: a red quick check in a file the front changed sends the whole quick train to CI as a full train', async () => {
  const l = await line(mixed, (d) => ({ ...quick(d), FAKE_QUICK_OUT: 'light check: red: f5.txt' }), on);
  const done = await l.go();
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.match(done[4].stderr, /land: quick train: its quick check was red in f5.txt, which ticket\/5-x changed, so it goes on as a full train's front/);
  assert.doesNotMatch(done.map((d) => d.stderr).join('\n'), /no CI run: a quick train/);
  const at = [...done[4].stderr.matchAll(/main is now at ([0-9a-f]{7,40}) /g)].pop()?.[1];
  assert.ok(at, done[4].stderr);
  assert.match(l.c.calls(), new RegExp(`head_sha=${at}`), "5's train ran on CI");
  assert.doesNotMatch(done.map((d) => d.stderr).join('\n'), /unbound variable|command not found/);
  // 5's full train took 4 and planned 6 as a gap train of its own: 6's check is the second call, red too here.
  const calls = quickCalls(l.r.dir);
  assert.equal(calls.length, 2, calls.join('\n'));
  assert.match(calls[0], /^head f6.txt: 6 /);
  assert.match(done[4].stderr, /land: quick train: ticket\/6-x goes right after this train/);
  assert.ok(!existsSync(join(l.state, 'quick-untested')));
  l.done();
});

test('gap train: a full run already stacked for a qualifying ship is kept, never thrown away for a quick train', async () => {
  // Ship 2 plans no gap train (LAND_QUICK=0 for it), so it stacks the next full train, 4, early on its top.
  const l = await line([{}, { env: { ...low, LAND_QUICK: '0' } }, { env: low }, { env: low }], quick, on);
  const done = await l.go();
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.match(done[1].stderr, /land: early next train: ticket\/4-x is stacked on this train's top/);
  assert.equal(retro(l.r.dir, 'early train · ticket/4-x · counted').length, 1, retro(l.r.dir, 'early train').join('\n'));
  assert.deepEqual(quickCalls(l.r.dir), []);
  assert.doesNotMatch(done[3].stderr, /quick train/);
  assert.deepEqual(l.subjects(), ['base', 'f1.txt: 1', 'f2.txt: 2', 'f3.txt: 3', 'f4.txt: 4']);
  l.done();
});

test('gap train: with nothing in line that needs the full suite it ships at once, and the ship after it goes on CI as a full one', async () => {
  const l = await line([{}, { env: low }, { env: low }], quick, on);
  const done = await l.go();
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.match(done[1].stderr, /land: quick train: nothing in line needs the full suite, so ticket\/2-x ships at once/);
  assert.match(done[1].stderr, /land: no CI run: a quick train, green on its quick check/);
  assert.match(done[2].stderr, /shipped in ticket\/2-x's ship train of 2 ships/);
  assert.equal(quickCalls(l.r.dir).length, 1);
  assert.doesNotMatch(l.c.calls(), new RegExp(`head_sha=${git(l.r.source, 'rev-parse', 'ticket/3-x')}`), 'CI was never asked about the quick top');
  const top = git(l.r.source, 'rev-parse', 'main');
  assert.equal(readFileSync(join(l.state, 'quick-untested'), 'utf8').trim(), top);
  // The full run it owes (#2244): its base, its top, and each ship's top with its #N, for src/fast-mode.ts.
  const at = (b: string) => git(l.r.source, 'rev-parse', b);
  assert.match(readFileSync(join(l.state, 'quick-behind'), 'utf8'), new RegExp(`^\\d+ ${at('main~2')} ${top} ${at('ticket/2-x')}:2 ${at('ticket/3-x')}:3\n$`));
  // The next qualifying ship, alone in line: a quick top is on main with no full run over it, so this one goes full.
  const wt = join(l.r.dir, 'wt4');
  git(l.r.source, 'worktree', 'add', '-q', '-b', 'ticket/4-x', wt, 'main');
  l.r.commit(wt, 'f4.txt', '4\n');
  const four = await landAsync(wt, { ...l.env, ...low }, 150_000);
  assert.equal(four.status, 0, four.stderr);
  assert.doesNotMatch(four.stderr, /quick train/);
  assert.match(l.c.calls(), new RegExp(`head_sha=${git(l.r.source, 'rev-parse', 'main')}`), '4 ran on CI');
  assert.equal(quickCalls(l.r.dir).length, 1);
  assert.ok(!existsSync(join(l.state, 'quick-untested')), "the full ship's CI run cleared the quick top's mark");
  assert.ok(!existsSync(join(l.state, 'quick-behind')), "and its green run counted as the quick train's run behind");
  assert.deepEqual(l.subjects(), ['base', 'f1.txt: 1', 'f2.txt: 2', 'f3.txt: 3', 'f4.txt: 4']);
  l.done();
});

// #3166: ships lost 6 minutes to a full desktop, for a check that saves 1 to 3. The light check keeps its 360 s
// (land-train-early-2.test.ts, "queue 360").
test('gap train: a quick check gives up on a runner after 60 s and its ship goes on to the full suite; one free sooner is waited for', async () => {
  for (const [free, more, quickly] of [
    ['61', {}, false],
    ['60', {}, true],
    ['61', { LAND_QUICK_QUEUE: '90' }, true],
  ] as [string, Record<string, string>, boolean][]) {
    const l = await line([{}, { env: low }], (d) => ({ ...quick(d), FAKE_QUICK_FREE: free, ...more }), on);
    const done = await l.go();
    done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
    assert.equal(quickCalls(l.r.dir).length, 1);
    const onCi = l.c.calls().includes(`head_sha=${git(l.r.source, 'rev-parse', 'ticket/2-x')}`);
    if (quickly) {
      assert.match(done[1].stderr, /land: no CI run: a quick train, green on its quick check/);
      assert.ok(!onCi, 'no full suite');
    } else {
      assert.match(done[1].stderr, /nothing ran on CI \(no runner took it within 60 s\)\), so CI runs on it as a full train/);
      assert.ok(onCi, 'the full suite ran on it');
    }
    assert.deepEqual(l.subjects(), ['base', 'f1.txt: 1', 'f2.txt: 2']);
    l.done();
  }
});

test("gap train: a front its quick check sent to the full suite isn't checked again with nothing else in line", async () => {
  // 2 and 3 are full ones, so 4 is planned as a quick train on them, and is alone in line once they land.
  const full = { env: { LAND_RISK: 'medium' } };
  // FAKE_NEW_LAND: its rebase brought a new land.sh, so it starts over in it.
  for (const [out, said] of [
    [{ FAKE_QUICK_FREE: '999', FAKE_NEW_LAND: '1' }, /its quick check gave no verdict \(nothing ran on CI \(no runner took it within 60 s\)\), so it goes on as a full train's front/],
    [{ FAKE_QUICK_OUT: 'light check: red: f4.txt' }, /its quick check was red in f4.txt, which ticket\/4-x changed, so it goes on as a full train's front/],
  ] as [Record<string, string>, RegExp][]) {
    const l = await line([{}, full, full, { env: low }], (d) => ({ ...quick(d), ...out }), on);
    const done = await l.go();
    done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
    assert.match(done[3].stderr, said);
    assert.equal(quickCalls(l.r.dir).length, 1, done[3].stderr);
    assert.match(l.c.calls(), new RegExp(`head_sha=${git(l.r.source, 'rev-parse', 'main')}`), '4 ran on CI');
    assert.deepEqual(l.subjects(), ['base', 'f1.txt: 1', 'f2.txt: 2', 'f3.txt: 3', 'f4.txt: 4']);
    l.done();
  }
});

test('gap train: LAND_QUICK_MAX caps a quick train at that many ships, its front included', async () => {
  const l = await line(mixed, (d) => ({ ...quick(d), LAND_QUICK_MAX: '1' }), on);
  const done = await l.go();
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.match(done[1].stderr, /land: quick train: ticket\/5-x goes right after this train, on a quick check/);
  assert.doesNotMatch(done[5].stderr, /it was a quick train/);
  assert.deepEqual(l.subjects().slice(0, 5), ['base', 'f1.txt: 1', 'f2.txt: 2', 'f3.txt: 3', 'f5.txt: 5']);
  l.done();
});

test("gap train: a second quick check that isn't green sends what is left to CI as a full train, its riders kept on it", async () => {
  // 5, 6 and 8 qualify (7 is sensitive): 6 changed the first red's file and leaves; 5 and 8, checked again, aren't green.
  const l = await line([...mixed, { env: low }], (d) => ({ ...quick(d), LAND_QUICK_MAX: '3', FAKE_QUICK_OUT_1: 'light check: red: f6.txt', FAKE_QUICK_OUT_2: 'light check: red: f9.txt' }), on);
  const done = await l.go();
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.match(done[4].stderr, /land: quick train: checked again without the ships it pointed at, it wasn't green/);
  assert.match(done[7].stderr, /shipped in ticket\/5-x's ship train of 2 ships/);
  assert.doesNotMatch(done[7].stderr, /back in line on its own/);
  assert.doesNotMatch(done[4].stderr, /no CI run: a quick train/);
  l.done();
});

test('gap train: turned off while its front waits on a running check, the check stops, leaves nothing behind, and the front goes on as a full one', async () => {
  const l = await line(mixed, (d) => ({ ...quick(d), FAKE_QUICK_SLEEP: '60' }), on);
  const shipping = l.go();
  await until('the quick check running', () => quickCalls(l.r.dir).length === 1);
  rmSync(join(l.state, 'quick-train-on'));
  const done = await shipping;
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.doesNotMatch(done.map((d) => d.stderr).join('\n'), /no CI run: a quick train/);
  assert.match(done[4].stderr, /quick train: its plan went, so ticket\/5-x is back in line|land: rebasing ticket\/5-x/);
  assert.deepEqual(
    readdirSync(tmpdir()).filter((f) => f.startsWith('land-quick-check.')),
    [],
    'the stopped check left no scratch worktree',
  );
  assert.equal(quickCalls(l.r.dir).length, 1);
  l.done();
});

test("gap train: the full train it was planned onto stopping takes its front's place in line with it, so the line keeps today's order", async () => {
  const l = await line(mixed, (d) => ({ ...quick(d), FAKE_QUICK_SLEEP: '3' }), on);
  const shipping = l.go();
  await until('the gap train planned', () => existsSync(join(l.state, 'quick-train')));
  l.stop(2);
  const done = await shipping;
  done.forEach((d, i) => i === 1 || assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  // As with it off: 3 and 4 were waiting ahead of 5, and nothing planned a quick train for 5 once 2's train went.
  assert.deepEqual(l.subjects(), ['base', 'f1.txt: 1', 'f3.txt: 3', 'f4.txt: 4', 'f5.txt: 5', 'f6.txt: 6', 's7.txt: 7']);
  l.done();
});

test('gap train: a front whose rebase brings a new land.sh starts over in it still as a quick train, its riders kept on it (LS-1)', async () => {
  const l = await line(
    mixed.map((s, i) => (i === 4 ? { env: { ...low, FAKE_NEW_LAND: '1' } } : s)),
    quick,
    on,
  );
  const done = await l.go();
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  assert.match(done[4].stderr, /no CI run: a quick train, green on its quick check/);
  assert.match(done[5].stderr, /shipped in ticket\/5-x's ship train/);
  assert.equal(quickCalls(l.r.dir).length, 1);
  l.done();
});

// Stopped just before its wait began, the ticker sat the whole wait out, and the ship with it; on bash 5.2 (CI's), one
// stopped in its first instants ran the ship's own cleanup, which drops the quick train's plan.
test("a phase ticker stopped as soon as it starts ends at once, and never runs the ship's cleanup (LS-2)", () => {
  const res = spawnSync(
    'bash',
    [
      '-euc',
      `trap 'echo cleanup' EXIT
ticker=''; queue_phase() { :; }
eval "$(sed -n '/^phase_ticker() {/,/^}/p; /^phase_ticker_end() {/,/^}/p' tools/land/common.sh)"
exec 9>/dev/null 7>/dev/null 6>/dev/null
for ((i = 0; i < 300; i++)); do
  phase_ticker x
  for ((k = 0; k < i % 40 * 20; k++)); do :; done
  phase_ticker_end
done`,
    ],
    { cwd: join(import.meta.dirname, '..'), env: scriptEnv({ LAND_PHASE_EVERY: '600' }), encoding: 'utf8', timeout: 45_000 },
  );
  assert.equal(res.signal, null, 'it hung');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'cleanup\n', 'once, at the end');
});

test("gap train: a front's quick checks under the lock keep its phase moving, so the line behind doesn't give up on it (LS-2)", async () => {
  const gate = (d: string) => join(d, 'quick-gate');
  const l = await line(mixed, (d) => ({ ...quick(d), FAKE_QUICK_GATE: gate(d), FAKE_QUICK_OUT_1: 'light check: red: f6.txt', LAND_PHASE_EVERY: '0.2' }), on);
  const shipping = l.go();
  const phase = () =>
    readdirSync(join(l.state, 'queue'))
      .filter((t) => /^\d+$/.test(t))
      .map((t) => readFileSync(join(l.state, 'queue', t), 'utf8').split('\n'))
      .find((t) => t[2] === 'ticket/5-x')?.[3] ?? '';
  const ticks = /^waiting for its (second )?quick check.*, \d+ min so far$/;
  try {
    await until('the phase moving during its check', () => ticks.test(phase()));
    writeFileSync(`${gate(l.r.dir)}-1`, '');
    await until('the second check', () => quickCalls(l.r.dir).length === 2);
    await until('the phase moving during the second check', () => /second quick check, /.test(phase()));
  } finally {
    for (const n of [1, 2]) writeFileSync(`${gate(l.r.dir)}-${n}`, '');
  }
  const done = await shipping;
  done.forEach((d, i) => assert.equal(d.status, 0, `ship ${i + 1}: ${d.stderr}`));
  l.done();
});

test('gap train: a ship back in line after a requeue still takes a quick place planned for it, and carries it into its next start (LS-3)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'land-requeue-'));
  const tools = join(import.meta.dirname, '..', 'tools');
  writeFileSync(join(dir, 'land.sh'), 'echo "again: $LAND_QUICK_KEPT, now $LAND_RETRY_NOW"\n');
  const script = `set -euo pipefail
. ${tools}/land/common.sh
eval "$(sed -n '/^land_again() {/,/^}/p' ${tools}/land.sh)"
for f in train_drop train_release top_done early_end ci_done queue_done quick_end land_timing prep_check train_verdict say; do eval "$f() { :; }"; done
queue_lock() { echo "in line, yield \${QUEUE_YIELD:-}"; queue_wait_check; }
quick_wait() { echo 'its place'; }
quick_at_lock() { quick_go=1 quick_only=' 12 14 ' quick_again='' quick_full=1; }
tools=${dir} state=${dir} branch=ticket/5-x build='' pre=abc retried='' flake_kept='' aside='' DEPLOY_QUEUE_TICKET=${dir}/3 args=()
exec 9>${dir}/lock
requeue back`;
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: scriptEnv() });
  rmSync(dir, { recursive: true });
  assert.equal(res.stderr, '');
  assert.equal(res.stdout, 'in line, yield yield\nits place\nagain: 1,, 12 14 ,1, now 1\n');
});
