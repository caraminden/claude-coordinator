// The scheme-setup template land.sh's refusal lines in the day's retro log (#2464): a refused ship says why in
// land.md, as Citadel's own land.sh does (land conflict, smoke), so a scheme's retro can count them.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, setup, ciSetup } from './scheme-setup-land-fixture.ts';

/** Every line of every day's land.md in a retro-log folder but the timing lines, without the time. */
const reasons = (dir: string) =>
  readdirSync(dir)
    .sort()
    .flatMap((day) => readFileSync(join(dir, day, 'land.md'), 'utf8').split('\n'))
    .filter((l) => /^- \d\d:\d\d:\d\dZ · /.test(l) && !l.includes(' · timing · '))
    .map((l) => l.replace(/^- \d\d:\d\d:\d\dZ · /, ''));
const short = (where: string, ref: string) => git(where, 'rev-parse', '--short', ref);

test('a rebase conflict in line names the conflicted file, then the timing line says refused at rebase', () => {
  const r = setup();
  r.commit(r.wt, 'a.txt', 'mine\n');
  r.commit(r.main, 'a.txt', 'theirs\n');
  const shared = join(r.dir, 'shared');
  const res = r.run({ COORDINATOR_SHARED_DIR: shared, LAND_SMOKE: '0' });
  assert.equal(res.status, 1, res.stderr);
  assert.deepEqual(reasons(join(shared, 'retro-log')), [`land conflict · ticket/1-x onto ${short(r.main, 'main')}: a.txt · in line`]);
  const day = readdirSync(join(shared, 'retro-log'))[0];
  const lines = readFileSync(join(shared, 'retro-log', day, 'land.md'), 'utf8')
    .trimEnd()
    .split('\n');
  assert.match(lines.at(-1)!, / · timing · ticket\/1-x · .* · refused at rebase$/, 'the timing line comes after it, its format as before');
  assert.match(lines[2], /A line per refusal naming why/, 'the header names the new lines');
});

test('a conflict the smoke check finds before the line is one land conflict line, as Citadel words it', () => {
  const r = setup();
  r.commit(r.wt, 'a.txt', 'mine\n');
  r.commit(r.main, 'a.txt', 'theirs\n');
  const shared = join(r.dir, 'shared');
  const res = r.run({ COORDINATOR_SHARED_DIR: shared });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /smoke: it conflicts with main/);
  assert.deepEqual(reasons(join(shared, 'retro-log')), [`land conflict · ticket/1-x onto ${short(r.main, 'main')}: a.txt · before the line`]);
});

// A passing test's name can hold "error" or "fail" (Peek, Dec 5-9): node:test's ✔ lines and TAP's ok lines are skipped.
test("a red SMOKE_CMD names its first error line, not a passing summary or test above it, and the seconds; with no shared folder it goes in .git's land-log", () => {
  const r = setup('true', { SMOKE_CMD: 'echo "  ✔ a note written as the error ended a turn (12ms)"; echo "ok 2 - fails fast"; echo "tests: 0 failed so far"; echo "Error: the widget broke" >&2; echo "more noise"; exit 3' });
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = r.run();
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /smoke: SMOKE_CMD failed \(exit 3\)/);
  const [line, ...more] = reasons(join(git(r.main, 'rev-parse', '--absolute-git-dir'), 'land-log'));
  assert.match(line, /^smoke · ticket\/1-x · SMOKE_CMD \(exit 3\): Error: the widget broke · \d+s$/);
  assert.deepEqual(more, []);
  // With no error line, the last line that isn't a pass.
  const q = setup('true', { SMOKE_CMD: 'echo "it broke"; echo "  ✔ handles errors (3ms)"; exit 3' });
  q.commit(q.wt, 'b.txt', 'mine\n');
  assert.equal(q.run().status, 1);
  assert.match(reasons(join(git(q.main, 'rev-parse', '--absolute-git-dir'), 'land-log'))[0], /SMOKE_CMD \(exit 3\): it broke · \d+s$/);
});

test('a red check in line names its first error line; one with no output says so', () => {
  const r = setup('echo "starting"; echo "not ok 4 - the widget renders"; echo "# fail 1"; exit 1');
  r.commit(r.wt, 'b.txt', 'mine\n');
  const shared = join(r.dir, 'shared');
  let res = r.run({ COORDINATOR_SHARED_DIR: shared });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /the check failed on the rebased branch/);
  assert.deepEqual(reasons(join(shared, 'retro-log')), ['check · ticket/1-x · not ok 4 - the widget renders']);

  const q = setup(); // the default check: red, silently, while a file named "red" exists
  q.commit(q.wt, 'red', 'x\n');
  const quiet = join(q.dir, 'shared');
  res = q.run({ COORDINATOR_SHARED_DIR: quiet });
  assert.equal(res.status, 1, res.stderr);
  assert.deepEqual(reasons(join(quiet, 'retro-log')), ['check · ticket/1-x · no output']);
});

// A passing test can print an error on purpose, and most runners list the failures after it (#2923).
test('a red check in line names the failing test over an error printed above it, whatever the runner; with none, its first error line', () => {
  const noise = 'acolyte: turn failed Error: no such table: actions';
  const cases: [string[], string][] = [
    [[noise, '✔ a failed turn is told (3ms)', '  ✖ late events remind (8ms)', '✖ failing tests:', '✖ late events remind (8ms)'], '✖ late events remind (8ms)'],
    [['✖ failing tests:', '', 'test at test/a.test.ts:3:1', '✖ late events remind (8ms)'], '✖ late events remind (8ms)'],
    [[noise, 'ok 1 - a failed turn is told', 'not ok 2 - late events remind', '# fail 1'], 'not ok 2 - late events remind'],
    // Colours, as vitest prints them, and its passing test named after an error.
    [[noise, '\x1b[32m   \x1b[32m✓\x1b[39m tells an error\x1b[39m', '\x1b[31m   \x1b[31m×\x1b[31m late events remind\x1b[39m'], '× late events remind'],
    [['\x1b[32m ✓\x1b[39m tells an error', '\x1b[31mError: no config\x1b[39m'], 'Error: no config'],
    // A summary that starts like a failing test isn't one: the line above it says more.
    [['ERROR: test_late (cal.Late)', 'AssertionError: 1 != 2', 'FAILED (errors=1)'], 'ERROR: test_late (cal.Late)'],
    [['src/a.js', "  1:7  error  'x' is never used  no-unused-vars", '✖ 1 problem (1 error, 0 warnings)'], "1:7  error  'x' is never used  no-unused-vars"],
    [[noise, 'tests: 0 failed', 'bye'], noise],
    [['✔ handles errors (3ms)', 'it broke'], 'it broke'],
  ];
  const r = setup('cat "$CHECK_OUT"; exit 1');
  r.commit(r.wt, 'b.txt', 'mine\n');
  const shared = join(r.dir, 'shared');
  const out = join(r.dir, 'check-out');
  for (const [lines] of cases) {
    writeFileSync(out, `${lines.join('\n')}\n`);
    const res = r.run({ COORDINATOR_SHARED_DIR: shared, LAND_SMOKE: '0', CHECK_OUT: out });
    assert.equal(res.status, 1, res.stderr);
  }
  assert.deepEqual(
    reasons(join(shared, 'retro-log')),
    cases.map(([, want]) => `check · ticket/1-x · ${want}`),
  );
});

test("red CI names the commit and CI's first error line", async () => {
  const c = ciSetup(1, { builtin: true });
  const shared = join(c.dir, 'shared');
  try {
    writeFileSync(join(c.ci, 'failed-steps'), '1 1\n'); // one job, a failed step: red, not a lost runner
    writeFileSync(join(c.ci, 'runs.tsv'), '.github/workflows/ci.yml\t2\tcompleted\tsuccess\thttps://ci.test/2\n.github/workflows/slow.yml\t3\tcompleted\tfailure\thttps://ci.test/3\n');
    const a = c.land(1, { COORDINATOR_SHARED_DIR: shared });
    const sha = await c.tip(a);
    assert.equal(await a.exit, 1, a.stderr());
    assert.match(a.stderr(), /CI is red on/);
    const [line, ...more] = reasons(join(shared, 'retro-log'));
    assert.match(line, new RegExp(`^ci red · ticket/1-x · ${sha} · \\S*slow\\.yml: completed failure https://ci\\.test/3$`));
    assert.deepEqual(more, []);
  } finally {
    c.stop();
  }
});

test("red CI names the failed job log's first failing test or error with the run URL, else the watcher line", async () => {
  const gh = (...lines: string[]) => lines.map((l) => `build\tUNKNOWN STEP\t2026-12-20T01:02:03.4Z ${l}\n`).join('');
  // What a real log has ahead of its failure: step headers and passing tests that say "fail", and far more than 200 KB.
  const noise = ['##[group]Run set -euo pipefail', 'shell: bash -e -o pipefail {0}', '✓ fails a bad snippet', ...Array(5000).fill('✔ passes '.repeat(5))];
  const done = '##[error]Process completed with exit code 1.';
  for (const [log, first] of [
    [gh(...noise, 'not ok 3 - widget.test.ts renders', '# fail 1', done), 'not ok 3 - widget\\.test\\.ts renders · '],
    [gh(...noise, '##[error]AssertionError: the guide is stale', done), 'AssertionError: the guide is stale · '],
    [gh(...noise, 'ERROR: test_late (cal.Late)', 'FAILED (errors=1)', done), 'ERROR: test_late \\(cal\\.Late\\) · '],
    [gh(...noise, "  1:7  error  'x' is never used  no-unused-vars", '✖ 1 problem (1 error, 0 warnings)', done), "1:7  error  'x' is never used  no-unused-vars · "],
    [gh(...noise, done), ''],
    [null, ''],
  ] as const) {
    const c = ciSetup(1, { builtin: true });
    const shared = join(c.dir, 'shared');
    try {
      writeFileSync(join(c.ci, 'failed-steps'), '1 1\n');
      writeFileSync(join(c.ci, 'runs.tsv'), '.github/workflows/slow.yml\t3\tcompleted\tfailure\thttps://ci.test/3\n');
      if (log) writeFileSync(join(c.ci, 'failed-log'), log);
      const a = c.land(1, { COORDINATOR_SHARED_DIR: shared });
      const sha = await c.tip(a);
      assert.equal(await a.exit, 1, a.stderr());
      const [line] = reasons(join(shared, 'retro-log'));
      const watcher = '\\S*slow\\.yml: completed failure https://ci\\.test/3';
      assert.match(line, new RegExp(`^ci red · ticket/1-x · ${sha} · ${first}${watcher}$`));
    } finally {
      c.stop();
    }
  }
});

test('the early check red on the rebase is a smoke line with its first error line', () => {
  const check = 'test ! -e red || { echo "Error: main broke the widget"; exit 1; }';
  const r = setup(check, { EARLY_CHECK: '1', CHECK_LIGHT: check });
  r.commit(r.main, 'red', 'main broke it\n'); // red only once rebased onto main
  r.commit(r.wt, 'b.txt', 'b\n');
  const shared = join(r.dir, 'shared');
  const res = r.run({ COORDINATOR_SHARED_DIR: shared });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /smoke: the check failed on the rebased branch/);
  const [line, ...more] = reasons(join(shared, 'retro-log'));
  assert.match(line, /^smoke · ticket\/1-x · the check: Error: main broke the widget · \d+s$/);
  assert.deepEqual(more, []);
});

test('any other refusal in line says its first words: a land_preflight that refuses', () => {
  const r = setup('true', {}, 'land_preflight() { return 1; }\n');
  r.commit(r.wt, 'b.txt', 'mine\n');
  const shared = join(r.dir, 'shared');
  const res = r.run({ COORDINATOR_SHARED_DIR: shared, LAND_SMOKE: '0' });
  assert.equal(res.status, 1, res.stderr);
  const [line, ...more] = reasons(join(shared, 'retro-log'));
  assert.match(line, /^refused · ticket\/1-x · land\.local\.sh's land_preflight refused [0-9a-f]{12} \(exit 1, above\)$/);
  assert.deepEqual(more, []);
});
