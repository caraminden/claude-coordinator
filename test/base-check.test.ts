// The self-review's base check (kit/skills/self-review/scripts/base-check.ts): a branch's new and changed tests run
// against the base's code, and the ones that pass there are flagged.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import {
  builtOwner,
  cargoArgs,
  cargoNoTarget,
  cargoTest,
  casesOf,
  changedCases,
  changedKeys,
  compileErrors,
  eachCalls,
  fileLimit,
  gradleError,
  gradleTask,
  isTestPath,
  jsonNames,
  judge,
  judgeGradle,
  judgeRows,
  matches,
  nodeCommand,
  parseResults,
  pyLeaks,
  pyPath,
  spliceRust,
  titleFits,
} from '../kit/skills/self-review/scripts/base-check.ts';
import { git } from './git.ts';
import { until } from './wait.ts';

const SCRIPT = join(import.meta.dirname, '..', 'kit', 'skills', 'self-review', 'scripts', 'base-check.ts');
const root = mkdtempSync(join(tmpdir(), 'base-check-'));
after(() => rmSync(root, { recursive: true, force: true }));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', TMPDIR: root };

test('reads per-case results from node TAP, vitest tap-flat, cargo and pytest', () => {
  const out = [
    'ok 1 - adds two',
    '    not ok 2 - a nested \\# case',
    'ok 3 - pending # SKIP not yet',
    'ok 4 - src/a.test.ts > math > doubles # time=1.2ms',
    'test parse::tests::rejects_empty ... ok',
    'test parse::tests::reads_one ... FAILED',
    'test slow ... ignored',
    'PASSED ingest/tests/test_load.py::test_reads[case-1]',
    'FAILED ingest/tests/test_load.py::Loader::test_writes - AssertionError',
  ].join('\n');
  assert.deepEqual(parseResults(out), [
    { name: 'adds two', ok: true },
    { name: 'a nested # case', ok: false },
    { name: 'pending', ok: 'skip' },
    { name: 'src/a.test.ts > math > doubles', ok: true },
    { name: 'parse::tests::rejects_empty', ok: true },
    { name: 'parse::tests::reads_one', ok: false },
    { name: 'slow', ok: 'skip' },
    { name: 'ingest/tests/test_load.py::test_reads[case-1]', ok: true },
    { name: 'ingest/tests/test_load.py::Loader::test_writes', ok: false },
  ]);
  assert.ok(matches('src/a.test.ts > math > doubles', 'doubles'));
  assert.ok(matches('parse::tests::rejects_empty', 'rejects_empty'));
  assert.ok(matches('ingest/tests/test_load.py::test_reads[case-1]', 'test_reads'));
  assert.ok(!matches('parse::tests::rejects_empty_list', 'rejects_empty'));
});

test('finds the new and changed cases, not the untouched ones', () => {
  const base = "test('keeps', () => {\n  assert.equal(f(1), 1);\n});\n\ntest('edits', () => {\n  assert.equal(f(2), 2);\n});\n";
  const head = base.replace('f(2), 2', 'f(2), 4') + '\nit("adds", async () => {\n  assert.ok(g());\n});\n';
  assert.deepEqual(changedCases(base, head, 'js'), ['edits', 'adds']);
  assert.deepEqual(changedCases(null, head, 'js'), ['keeps', 'edits', 'adds']);
  assert.deepEqual([...casesOf("t.test('it\\'s nested', () => {})", 'js').keys()], ["it's nested"]);
  const rs = '#[test]\nfn one() {\n    assert!(true);\n}\n\n#[tokio::test]\n#[ignore]\nasync fn two() {}\n';
  assert.deepEqual([...casesOf(rs, 'rs').keys()], ['one', 'two']);
  assert.deepEqual([...casesOf('class T:\n    def test_a(self):\n        pass\ndef helper(): pass\ndef test_b(): pass\n', 'py').keys()], ['test_a', 'test_b']);
});

test('a case added below another, with its comment or a helper, leaves the one above unchanged (#3051)', () => {
  const rs = 'mod tests {\n    #[test]\n    fn one() {\n        assert!(true);\n    }\n}\n';
  const rsAdded = rs.replace(/\}\n$/, '\n    /// Why two.\n    #[cfg(unix)]\n    #[test]\n    fn two() {}\n\n    fn helper() {}\n}\n');
  assert.deepEqual(changedCases(rs, rsAdded, 'rs'), ['two']);
  const js = "test('one', () => {\n  assert.ok(a);\n});\n";
  assert.deepEqual(changedCases(js, `${js}\n/**\n * Why two.\n */\nconst helper = () => 1;\n\n// And this.\ntest('two', () => assert.ok(b));\n`, 'js'), ['two']);
  const py = 'def test_one():\n    assert a\n';
  assert.deepEqual(changedCases(py, `${py}\n# Why two.\n@mark\ndef test_two():\n    assert b\n`, 'py'), ['test_two']);

  // Its own later lines still count: after a string or a comment at the margin, or on the closing line.
  const long = "test('one', () => {\n  const s = `\nat the margin\n});\n`;\n// at the margin too\n  assert.equal(s, 1);\n}, 500);\n";
  assert.deepEqual(changedCases(long, long.replace('s, 1', 's, 2'), 'js'), ['one']);
  assert.deepEqual(changedCases(long, long.replace('500', '900'), 'js'), ['one']);
  const raw = '#[test]\nfn one() {\n    let s = r#"\n{ "a": 1 }\nplain\n"#;\n    assert!(s);\n}\n';
  assert.deepEqual(changedCases(raw, raw.replace('assert!(s)', 'assert!(!s)'), 'rs'), ['one']);

  // A quote in a regex, a char, a comment or another string opens nothing: neither end moves.
  for (const [q, lang] of [
    ['const q = \'`\' + "`"; // `', 'js'],
    ['assert.match(s, /[`/]`/);', 'js'],
    ['let q = \'"\'; // "', 'rs'],
    ['let q = r#"a " b"#;', 'rs'],
  ] as const) {
    const [head, str] = lang === 'js' ? ["test('one', () => {", '`\nmargin\n`'] : ['#[test]\nfn one() {', '"\nmargin\n"'];
    const one = `${head}\n  ${q}\n  const s = ${str};\n  check(s, 1);\n}${lang === 'js' ? ')' : ''}\n`;
    assert.deepEqual(changedCases(one, one.replace('s, 1', 's, 2'), lang), ['one'], q);
    assert.deepEqual(changedCases(one, `${one}\nconst HELPER = 1;\n`, lang), [], q);
  }
  const tight = '#[cfg(test)]\nmod tests {\n    use super::a;\n    #[ignore]\n    #[test]\n    fn one() {}\n}\n';
  assert.deepEqual(changedCases(tight, tight.replace('super::a', 'super::b'), 'rs'), []);
  assert.deepEqual(changedCases(tight, tight.replace('    #[ignore]\n', ''), 'rs'), ['one']);
  const marked = `${py}\n@mark(\n    [1],\n)\ndef test_two(n):\n    assert n\n`;
  assert.deepEqual(changedCases(marked, marked.replace('[1]', '[1, 2]'), 'py'), ['test_two'], 'its decorator is its own');

  // Nested cases: the outer one keeps its own lines, before and after them, and not theirs.
  const nest = "test('outer', async (t) => {\n  await t.test('in', () => {});\n  t.test('inner', () => {\n    assert.ok(a);\n  });\n  assert.ok(end);\n});\n";
  assert.deepEqual(changedCases(nest, nest.replace('ok(a)', 'ok(b)'), 'js'), ['inner']);
  assert.deepEqual(changedCases(nest, nest.replace('ok(end)', 'ok(fin)'), 'js'), ['outer']);
  assert.deepEqual(changedCases(nest, nest.replace('  assert.ok(end)', "\n  // More.\n  t.test('more', () => {});\n  assert.ok(end)"), 'js'), ['more']);
});

test("splices the branch's trailing Rust test module onto the base's code", () => {
  const base = 'pub fn f() -> u8 { 1 }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn one() { assert_eq!(f(), 1); }\n}\n';
  const head = 'pub fn f() -> u8 { 2 }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn one() { assert_eq!(f(), 2); }\n}\n';
  assert.equal(spliceRust(base, head), 'pub fn f() -> u8 { 1 }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn one() { assert_eq!(f(), 2); }\n}\n');
  assert.equal(spliceRust('pub fn f() {}\n', head), 'pub fn f() {}\n\n' + head.slice(head.indexOf('#[cfg(test)]')), 'a base with no tests yet gets the module added');
  assert.equal(spliceRust(base, head.replace(/\n$/, '\n\npub fn g() {}\n')), null, 'code after the module: not one trailing module');
});

test("picks the runner's command and the cargo target", () => {
  assert.deepEqual(nodeCommand('tools/citadel-node --test --test-concurrency=${N:-2} --test-global-setup=test/leak-guard.ts test/', 'test/a.test.ts'), ['tools/citadel-node', '--test', '--test-reporter=tap', '--test-global-setup=test/leak-guard.ts', 'test/a.test.ts']);
  assert.deepEqual(nodeCommand('node --test --test-concurrency=1 --test-timeout=120000 test/', 'test/a.test.ts'), ['node', '--test', '--test-reporter=tap', '--test-timeout=120000', 'test/a.test.ts']);
  assert.deepEqual(nodeCommand('', 'a.test.ts'), ['node', '--test', '--test-reporter=tap', 'a.test.ts']);
  // --test-force-exit only when the package's own script has it: it ends a file whose top-level await follows its
  // first test before the later tests are even registered, so they would never run (#1724).
  assert.deepEqual(nodeCommand('node --test --test-force-exit test/', 'a.test.ts'), ['node', '--test', '--test-reporter=tap', '--test-force-exit', 'a.test.ts']);
  const ws = join(root, 'cargo-ws');
  mkdirSync(join(ws, 'crates', 'core', 'src', 'parse'), { recursive: true });
  writeFileSync(join(ws, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "peek-core"\nversion = "0.1.0"\n\n[dependencies]\nname = "x"\n');
  writeFileSync(join(ws, 'crates', 'core', 'src', 'lib.rs'), '');
  assert.deepEqual(cargoArgs(ws, 'crates/core/tests/busy_cara.rs'), ['-p', 'peek-core', '--test', 'busy_cara']);
  assert.deepEqual(cargoArgs(ws, 'crates/core/src/parse/mod.rs'), ['-p', 'peek-core', '--lib', '--', 'parse::']);
  assert.deepEqual(cargoArgs(ws, 'crates/core/src/lib.rs'), ['-p', 'peek-core', '--lib', '--']);
  assert.deepEqual(cargoArgs(ws, 'crates/core/src/main.rs'), ['-p', 'peek-core', '--bins']);
  // With the changed cases known, only those run, not the whole lib or bin target.
  assert.deepEqual(cargoArgs(ws, 'crates/core/src/lib.rs', ['clamps', 'rounds']), ['-p', 'peek-core', '--lib', '--', 'clamps', 'rounds']);
  assert.deepEqual(cargoArgs(ws, 'crates/core/src/main.rs', ['clamps']), ['-p', 'peek-core', '--bins', '--', 'clamps']);
  assert.deepEqual(cargoArgs(ws, 'crates/core/tests/busy_cara.rs', ['x']), ['-p', 'peek-core', '--test', 'busy_cara'], 'an integration test file is its own target');
  // A module of a multi-file test target (tests/suite/main.rs or tests/suite.rs mods it in): that target, its changed cases only (#1724).
  mkdirSync(join(ws, 'crates', 'core', 'tests', 'suite', 'deep'), { recursive: true });
  mkdirSync(join(ws, 'crates', 'core', 'tests', 'common'), { recursive: true });
  mkdirSync(join(ws, 'crates', 'core', 'tests', 'fake'), { recursive: true });
  writeFileSync(join(ws, 'crates', 'core', 'tests', 'suite', 'main.rs'), 'mod copied;\n');
  writeFileSync(join(ws, 'crates', 'core', 'tests', 'fake.rs'), 'mod keep;\n');
  assert.deepEqual(cargoArgs(ws, 'crates/core/tests/suite/copied.rs', ['keeps_copy']), ['-p', 'peek-core', '--test', 'suite', '--', 'copied::keeps_copy'], "qualified: another module's keeps_copy must not stand in");
  assert.deepEqual(cargoArgs(ws, 'crates/core/tests/suite/deep/more.rs'), ['-p', 'peek-core', '--test', 'suite', '--', 'deep::more::']);
  assert.deepEqual(cargoArgs(ws, 'crates/core/tests/fake/keep.rs', ['k']), ['-p', 'peek-core', '--test', 'fake', '--', 'keep::k'], 'tests/fake.rs mods in tests/fake/');
  assert.equal(cargoTest(ws, 'crates/core/tests/suite/copied.rs'), true);
  assert.equal(cargoTest(ws, 'crates/core/tests/common/mod.rs'), false, 'a shared helper module is not a test target');
  assert.equal(cargoTest(ws, 'crates/app/src/poe_log_tests.rs') && cargoTest(ws, 'crates/core/tests/busy_cara.rs') && cargoTest(ws, 'crates/core/tests/suite/main.rs'), true);
  // A crate with no library (a binary-only app crate): its modules' tests run as the bin target, never `--lib`.
  mkdirSync(join(ws, 'crates', 'app', 'src'), { recursive: true });
  writeFileSync(join(ws, 'crates', 'app', 'Cargo.toml'), '[package]\nname = "peek-app"\nversion = "0.1.0"\n');
  writeFileSync(join(ws, 'crates', 'app', 'src', 'main.rs'), 'fn main() {}\n');
  assert.deepEqual(cargoArgs(ws, 'crates/app/src/auras.rs', ['pulses']), ['-p', 'peek-app', '--bins', '--', 'pulses']);
  assert.deepEqual(cargoArgs(ws, 'crates/app/src/auras/mod.rs'), ['-p', 'peek-app', '--bins']);
  assert.match(cargoNoTarget('error: no library targets found in package `peek-app`\n') ?? '', /^no library targets found/);
  assert.equal(cargoNoTarget('error[E0425]: cannot find value\n'), null);
  assert.ok(isTestPath('crates/core/tests/common/mod.rs') && isTestPath('src/a.spec.ts') && !isTestPath('src/latest.ts'));
  assert.ok(isTestPath('crates/app/src/tools/copy_tests.rs') && !isTestPath('crates/app/src/contests.rs'), 'a suffixed Rust test module is a test file (#1724)');
});

test('judges a file: a case passing on the base is flagged; failing, not loading or skipped is not', () => {
  const run = (status: number, out: string) => ({ status, out, timedOut: false, parsed: true });
  const e = { path: 't.test.ts', cases: ['new', 'other'] };
  assert.deepEqual(
    judge(e, run(1, 'ok 1 - new\nnot ok 2 - other')).map((v) => v.kind),
    ['flag', 'red'],
  );
  const load = judge(e, run(1, "# SyntaxError: The requested module '../m.ts' does not provide an export named 'g'\nnot ok 1 - t.test.ts\n  error: 'test failed'"));
  assert.deepEqual(load, [{ kind: 'red', label: 't.test.ts', detail: "didn't run on the base (2 new or changed cases): SyntaxError: The requested module '../m.ts' does not provide an export named 'g'" }], 'a file that never loaded: one line, with the cause');
  assert.deepEqual(
    judge(e, run(0, 'ok 1 - new # SKIP\nok 2 - other')).map((v) => v.kind),
    ['skipped', 'flag'],
  );
  assert.deepEqual(
    judge(e, run(0, '')).map((v) => v.kind),
    ['skipped'],
    'a run that reports nothing proves nothing',
  );
  assert.deepEqual(
    judge(e, { ...run(0, ''), timedOut: true }).map((v) => v.kind),
    ['skipped'],
  );
  assert.deepEqual(
    judge({ path: 't', cases: null }, { status: 0, out: 'whatever', timedOut: false, parsed: false }).map((v) => v.kind),
    ['flag'],
    'a --cmd run with no parsed cases: the exit status decides',
  );
  // A case the output never names wasn't judged: it may never have run (#1724). Never a pass, and never a guessed red.
  assert.deepEqual(judge(e, run(0, 'ok 1 - other')), [
    { kind: 'skipped', label: 't.test.ts › new', detail: "not named in the run's output, so it can't be judged (it may never have run): run it on the base by hand" },
    { kind: 'flag', label: 't.test.ts › other', detail: '' },
  ]);
  assert.deepEqual(
    judge(e, run(1, 'not ok 1 - other')).map((v) => v.kind),
    ['skipped', 'red'],
  );
  assert.deepEqual(
    judge(e, { status: 0, out: 'all good', timedOut: false, parsed: false }).map((v) => v.kind),
    ['skipped', 'skipped'],
    'a --cmd whose output names no case: exit 0 is no pass for a case',
  );
  const unparsed = judge(e, { status: 1, out: 'boom\nfull output: /tmp/x.log', timedOut: false, parsed: false });
  assert.deepEqual(unparsed, [{ kind: 'red', label: 't.test.ts', detail: 'failed on the base, and its output names no case (2 new or changed cases): boom' }], 'a --cmd failure is not "didn\'t run"');
  assert.deepEqual(
    judge({ path: 't.test.ts', cases: [] }, run(0, 'ok 1 - old')),
    [{ kind: 'skipped', label: 't.test.ts', detail: "no new or changed case found, so this file's cases were not checked (they may come from a data file, or only shared setup or helpers changed): judge it by hand" }],
    'a file whose cases are all unchanged is not a finding',
  );
});

test("reads citadel-test's output, which names only failures (#1724)", () => {
  const out = '✖ 31 passed, 1 failed (+4 repo-wide files) in 22.5 s\n\n✖ test/u.test.ts:193 › only a person can start one\n  Expected values to be strictly equal:\n\n✖ test/v.test.ts:9 › menus › opens\nfull output: /tmp/citadel-test.log\n';
  assert.deepEqual(parseResults(out), [
    { name: 'only a person can start one', ok: false },
    { name: 'menus > opens', ok: false },
  ]);
  assert.deepEqual(parseResults(out, 'test/v.test.ts'), [{ name: 'menus > opens', ok: false }], "another file's failure is not this file's");
  assert.deepEqual(parseResults('✖ /tmp/t/test/v.test.ts:9 › opens\n', 'test/v.test.ts'), [{ name: 'opens', ok: false }], 'an absolute path');
  const e = { path: 'test/u.test.ts', cases: ['only a person can start one', 'other'] };
  assert.deepEqual(
    judge(e, { status: 1, out, timedOut: false, parsed: true }).map((v) => v.kind),
    ['red', 'skipped'],
    "a case it didn't list may have passed or never run",
  );
});

test('a reported name goes to the built case it came from, or to none (#2886)', () => {
  const owner = builtOwner(
    [
      "test('off: always', f);",
      "test('off: slow [x]', f);",
      'test(`${a} ties`, f);',
      'test(`${b} ties`, f);',
      'test(`off: ${n}`, f);',
      'test(`off: ${n}`, f);',
      'test(`off: ${n} twice`, f);',
      'test(`list [${f({ a: 1 })}] (x)`, f);',
      'test(`${a} > ${b}`, f);',
      'test(`cost \\${n}`, f);',
      "test('says ${n}', f);",
      'test(`cut ${a ? `b` : c}`, f);',
    ].join('\n'),
  );
  assert.equal(owner('off: paused'), 'off: ${n}');
  assert.equal(owner('menus > off: paused'), 'off: ${n}', "vitest's suite comes first");
  assert.equal(owner('off: paused twice'), 'off: ${n} twice', 'the template with more fixed text');
  assert.equal(owner('off: always'), null, 'the literal case owns it');
  assert.equal(owner('off: slow [x]'), null, 'a literal name that ends in brackets');
  assert.equal(owner('it ties'), null, 'two templates it could come from: not guessed');
  assert.equal(owner('list [3] (x)'), 'list [${f({ a: 1 })}] (x)');
  for (const none of ['turned off: paused', 'a > b', 'cost 3', 'says 3', 'cut b']) assert.equal(owner(none), null, none);
});

/** A repo with a little module and its test on main, and a branch on top. */
function repo(name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'test'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/' } }));
  writeFileSync(join(dir, 'math.ts'), 'export const double = (n: number) => n * 2;\n');
  writeFileSync(join(dir, 'test', 'math.test.ts'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { double } from '../math.ts';\n\ntest('doubles', () => assert.equal(double(2), 4));\n");
  git(dir, 'add', '-A');
  spawnSync('git', ['commit', '-qm', 'base'], { cwd: dir, env });
  git(dir, 'switch', '-q', '-c', 'feature');
  return dir;
}

const commit = (dir: string) => spawnSync('git', ['commit', '-qam', 'change'], { cwd: dir, env });
const check = (dir: string) => spawnSync(process.execPath, [SCRIPT], { cwd: dir, env, encoding: 'utf8' });

test('end to end: a fix whose new test fails on main is not flagged; a test that passes on main is', () => {
  // A real fix: double(-0) should be 0, not -0; its test fails on main's code.
  const fix = repo('fix');
  writeFileSync(join(fix, 'math.ts'), 'export const double = (n: number) => n * 2 + 0;\n');
  writeFileSync(join(fix, 'test', 'math.test.ts'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { double } from '../math.ts';\n\ntest('doubles', () => assert.equal(double(2), 4));\n\ntest('negative zero doubles to zero', () => assert.ok(Object.is(double(-0), 0)));\n");
  commit(fix);
  let r = check(fix);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^red +test\/math\.test\.ts › negative zero doubles to zero$/m);
  assert.doesNotMatch(r.stdout, /› doubles/, 'the untouched test is not judged');
  assert.match(r.stdout, /Result: 0 pass on the base, 1 red, 0 skipped/);
  assert.equal(git(fix, 'worktree', 'list').trim().split('\n').length, 1, 'the scratch worktree is gone');

  // A test that only pins what main already does: flagged.
  const pin = repo('pin');
  writeFileSync(join(pin, 'test', 'math.test.ts'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { double } from '../math.ts';\n\ntest('doubles', () => assert.equal(double(2), 4));\n\ntest('doubles three', () => assert.equal(double(3), 6));\n");
  commit(pin);
  r = check(pin);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASSES ON BASE +test\/math\.test\.ts › doubles three$/m);

  // A new test file that imports what only the branch adds: red, it can't load on main.
  const load = repo('load');
  writeFileSync(join(load, 'math.ts'), 'export const double = (n: number) => n * 2;\nexport const half = (n: number) => n / 2;\n');
  writeFileSync(join(load, 'test', 'half.test.ts'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { half } from '../math.ts';\n\ntest('halves', () => assert.equal(half(4), 2));\n");
  git(load, 'add', '-A');
  commit(load);
  r = check(load);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^red +test\/half\.test\.ts: didn't run on the base \(1 new or changed case\): SyntaxError: .*does not provide an export named 'half'/m);

  // A test file of a stack it can't name: said, never dropped.
  const ruby = repo('ruby');
  writeFileSync(join(ruby, 'test', 'math_test.rb'), 'assert true\n');
  writeFileSync(join(ruby, 'test', 'helper.rb'), '# shared\n');
  git(ruby, 'add', '-A');
  commit(ruby);
  r = check(ruby);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^skipped +test\/math_test\.rb: no runner for this kind of test file: run it on the base by hand$/m);
  assert.doesNotMatch(r.stdout, /helper\.rb/, 'a helper is not a test file');

  // No test changes: nothing to do.
  const none = repo('none');
  writeFileSync(join(none, 'math.ts'), 'export const double = (n: number) => n + n;\n');
  commit(none);
  r = check(none);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /nothing to check: the diff changes no test files/);
});

test('a test file it has no runner for is named, whatever it is called; a helper is not (#3051)', () => {
  const dir = repo('lua');
  mkdirSync(join(dir, 'addon', 'tests', 'fixtures'), { recursive: true });
  for (const f of ['addon/tests/fixtures/page.lua', 'addon/tests/probe.lua', 'addon/tests/standin.lua', 'addon/skin_test.lua', 'addon/Main.lua']) writeFileSync(join(dir, f), 'print(1)\n');
  git(dir, 'add', '-A');
  commit(dir);
  const r = check(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^skipped +addon\/tests\/probe\.lua: no runner for this kind of test file: run it on the base by hand$/m);
  assert.match(r.stdout, /^skipped +addon\/skin_test\.lua: no runner/m);
  assert.doesNotMatch(r.stdout, /standin|Main|page/);
  assert.match(r.stdout, /^Result: 0 pass on the base, 0 red, 2 skipped$/m);
  // With --cmd, one named as a test runs, from the branch's copy though it sits outside a test folder.
  const ran = spawnSync(process.execPath, [SCRIPT, '--cmd', 'grep print {file} && exit 3'], { cwd: dir, env, encoding: 'utf8' });
  assert.match(ran.stdout, /^red +addon\/skin_test\.lua: print\(1\)$/m, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^skipped +addon\/tests\/probe\.lua: no runner/m);
});

test("a Rust file whose tests live in a file of their own isn't reported; tests in a file nothing marks as one are (#3051)", () => {
  const dir = repo('rust-app');
  const write = (body: string) => {
    mkdirSync(join(dir, 'app', 'src', 'panel'), { recursive: true });
    writeFileSync(join(dir, 'app', 'src', 'panel', 'mod.rs'), `#[cfg(test)]\nuse crate::Rect;\n#[cfg(test)]\nmod tests;\npub fn f() -> u8 { ${body} }\n`);
    writeFileSync(join(dir, 'app', 'src', 'panel', 'tests.rs'), `// ${body}\n#[test]\nfn f_works() {}\n`);
    writeFileSync(join(dir, 'app', 'src', 'shots.rs'), `#[test]\nfn shot() {\n    assert!(${body} > 0);\n}\n`);
  };
  write('1');
  git(dir, 'add', '-A');
  commit(dir);
  git(dir, 'branch', '-f', 'main');
  write('2');
  commit(dir);
  const r = check(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /panel\/mod\.rs/);
  assert.match(r.stdout, /^skipped +app\/src\/shots\.rs: it holds tests, but neither its name nor/m);
  // Only a comment above its cases changed: said without building the crate.
  assert.match(r.stdout, /^skipped +app\/src\/panel\/tests\.rs: no new or changed case found/m);
  assert.doesNotMatch(r.stdout, /^ {2}ran /m);
});

test('a case whose name is built is judged by the names it reported; a literal case keeps its own (#2886)', () => {
  const dir = repo('built');
  writeFileSync(join(dir, 'math.ts'), 'export const double = (n: number) => n * 2 + 0;\n');
  const loop = (name: string, list: string, body: string) => `\nfor (const n of ${list}) {\n  test(\`${name}\`, () => ${body});\n}\n`;
  writeFileSync(
    join(dir, 'test', 'built.test.ts'),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { double } from '../math.ts';\n" +
      loop('all red: ${n}', "['paused', 'free']", 'assert.ok(Object.is(double(-0), 0), n)') +
      loop('mixed: ${Object.is(n, -0) ? "minus" : "plus"} zero', '[0, -0]', 'assert.ok(Object.is(double(n), 0))') +
      loop('all pass: ${n}', '[1, 2]', 'assert.equal(double(n), n + n)') +
      "\ntest('all pass: literal', () => assert.ok(Object.is(double(-0), 0)));\n" +
      loop('${n}', "['only a value']", 'assert.ok(n)'),
  );
  git(dir, 'add', '-A');
  commit(dir);
  const r = check(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^red +test\/built\.test\.ts › all red: \$\{n\}$/m);
  assert.match(r.stdout, /^red +test\/built\.test\.ts › mixed: /m, 'any built case failing is red');
  assert.match(r.stdout, /^PASSES ON BASE +test\/built\.test\.ts › all pass: \$\{n\}$/m, "the literal case's failure is not the template's");
  assert.match(r.stdout, /^red +test\/built\.test\.ts › all pass: literal$/m);
  assert.match(r.stdout, /^skipped +test\/built\.test\.ts › \$\{n\}: not named/m, 'a bare value would match every name');
  assert.match(r.stdout, /^Result: 1 pass on the base .*, 3 red, 1 skipped$/m);
});

test('a case that calls code in its own test file says so when it passes on base, and is still a finding', () => {
  const body = "\nexport const over = (n: number): boolean => n > 3;\n\ntest('over the limit', () => assert.ok(over(4)));\n\ntest('pins arithmetic', () => assert.equal(1 + 1, 2));\n";
  const head = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n";
  const dir = repo('inline');
  writeFileSync(join(dir, 'test', 'budget.test.ts'), head + body);
  // Imports the repo's code, so its exports are helpers: no note.
  writeFileSync(join(dir, 'test', 'helped.test.ts'), `${head}import { double } from '../math.ts';\n${body}`);
  git(dir, 'add', '-A');
  commit(dir);
  const r = check(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASSES ON BASE +test\/budget\.test\.ts › over the limit: it calls code in this test file/m);
  assert.match(r.stdout, /^PASSES ON BASE +test\/budget\.test\.ts › pins arithmetic$/m);
  assert.match(r.stdout, /^PASSES ON BASE +test\/helped\.test\.ts › over the limit$/m);
});

test("(a) a helper named self-test.ts is not a test file; a name the package's test script covers, and the usual names, still are", () => {
  assert.equal(isTestPath('app/shared/self-test.ts', 'node --test test/', 'shared/self-test.ts'), false);
  assert.equal(isTestPath('app/shared/self-test.ts'), false);
  assert.equal(isTestPath('app/shared/self-test.ts', 'node --test shared/', 'shared/self-test.ts'), true, 'the script runs that folder');
  assert.equal(isTestPath('app/x-test.ts', "node --test '**/*-test.ts'", 'x-test.ts'), true, 'a glob in the script');
  assert.doesNotThrow(() => isTestPath('app/x-test.ts', 'tools/citadel-node --test --test-concurrency=${N:-2} test/', 'x-test.ts'));
  assert.ok(isTestPath('test/x-test.ts') && isTestPath('src/a.spec.ts') && isTestPath('src/a.test.ts') && isTestPath('pkg/foo_test.py'));
});

test('(b) a tools/*-test.sh shell test is a test file, and its exit status judges it', () => {
  assert.ok(isTestPath('tools/land-test.sh') && isTestPath('scripts/a_test.sh'));
  assert.ok(!isTestPath('tools/land.sh') && !isTestPath('tools/test-lib.sh'));
  const sh = repo('shell');
  writeFileSync(join(sh, 'math.ts'), 'export const double = (n: number) => n * 2;\nexport const half = (n: number) => n / 2;\n');
  mkdirSync(join(sh, 'tools'));
  writeFileSync(join(sh, 'tools', 'half-test.sh'), '#!/bin/bash\ngrep -q half math.ts\n');
  writeFileSync(join(sh, 'tools', 'double-test.sh'), '#!/bin/bash\ngrep -q double math.ts\n');
  git(sh, 'add', '-A');
  commit(sh);
  const r = check(sh);
  assert.match(r.stdout, /^red +tools\/half-test\.sh/m, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASSES ON BASE +tools\/double-test\.sh: the whole file passed on the base$/m);
  assert.equal(r.status, 1);
});

test('(c) a Python run drops inherited paths into the branch and flags a module that resolves outside the base tree', () => {
  assert.equal(pyPath('/t/tree/app', '/r/repo', '/r/repo/app:/usr/lib/x', true), '/t/tree/app/src:/t/tree/app:/usr/lib/x');
  assert.equal(pyPath('/t/tree', '/r/repo', undefined, false), '/t/tree');
  assert.deepEqual(pyLeaks('MOD export /r/repo/app/export.py\nMOD util /t/tree/app/util.py\nMOD json /usr/lib/python3/json/__init__.py', '/r/repo', '/t/tree'), ['export']);
});

test('(d) --cmd runs from the repo root through sh -c, so `cd test && …` works', () => {
  const pin = repo('cmd');
  writeFileSync(join(pin, 'test', 'math.test.ts'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { double } from '../math.ts';\n\ntest('doubles', () => assert.equal(double(2), 4));\n\ntest('doubles three', () => assert.equal(double(3), 6));\n");
  commit(pin);
  const r = spawnSync(process.execPath, [SCRIPT, '--cmd', 'cd test && node --test --test-reporter=tap {file}'], { cwd: pin, env, encoding: 'utf8' });
  assert.match(r.stdout, /^PASSES ON BASE +test\/math\.test\.ts › doubles three$/m, r.stdout + r.stderr);
});

test('a setup error exits 2 with one line, not a stack trace and the findings code', () => {
  const dir = repo('nobase');
  git(dir, 'switch', '-q', '--orphan', 'island');
  writeFileSync(join(dir, 'x.txt'), 'x\n');
  git(dir, 'add', '-A');
  spawnSync('git', ['commit', '-qm', 'unrelated'], { cwd: dir, env });
  const r = spawnSync(process.execPath, [SCRIPT, '--base', 'feature'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /^base-check: git merge-base/m);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack');
});

test('changed fixtures reach the base as the same bytes and mode, and a non-ASCII path keeps its name', () => {
  const dir = repo('bytes');
  const blob = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x0a]);
  writeFileSync(join(dir, 'test', 'tést.bin'), blob);
  writeFileSync(join(dir, 'test', 'run.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
  writeFileSync(
    join(dir, 'test', 'fixtures.test.ts'),
    `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('binary fixture is intact', () => assert.deepEqual([...readFileSync(new URL('./tést.bin', import.meta.url))], [255, 254, 0, 128, 195, 40, 10]));
test('helper is executable', () => assert.equal(execFileSync(new URL('./run.sh', import.meta.url).pathname, { encoding: 'utf8' }), 'ok\\n'));
`,
  );
  git(dir, 'add', '-A');
  commit(dir);
  const r = check(dir);
  assert.match(r.stdout, /^PASSES ON BASE +test\/fixtures\.test\.ts › binary fixture is intact$/m, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASSES ON BASE +test\/fixtures\.test\.ts › helper is executable$/m, r.stdout + r.stderr);
});

test('a new case after a top-level await is judged red on the base, never passed for the cases that did run (#1724)', () => {
  // #1399's thread-identity.test.ts: a test, then `await` setup (a server's listen), then the new case. With --test-force-exit node
  // ended the file once the first test was done, before the new case was registered, and the unnamed case read as a pass.
  const dir = repo('await');
  writeFileSync(join(dir, 'math.ts'), 'export const double = (n: number) => n * 2 + 0;\n');
  writeFileSync(
    join(dir, 'test', 'math.test.ts'),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { double } from '../math.ts';\n\ntest('doubles', () => assert.equal(double(2), 4));\n\nconst s = (await import('node:http')).createServer();\nawait new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.close())));\n\ntest('negative zero doubles to zero', () => assert.ok(Object.is(double(-0), 0)));\n",
  );
  commit(dir);
  const r = check(dir);
  assert.match(r.stdout, /^red +test\/math\.test\.ts › negative zero doubles to zero$/m, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /› doubles/, "the await line after it is not the first case's text (#3051)");
});

test('a new Rust test module is "can\'t judge" on the base, not run and not dropped (#1724)', () => {
  const dir = repo('rsmod');
  mkdirSync(join(dir, 'crates', 'link', 'src', 'tools'), { recursive: true });
  writeFileSync(join(dir, 'crates', 'link', 'Cargo.toml'), '[package]\nname = "link"\nversion = "0.1.0"\n');
  writeFileSync(join(dir, 'crates', 'link', 'src', 'tools', 'mod.rs'), '#[cfg(test)]\nmod tests;\n');
  writeFileSync(join(dir, 'crates', 'link', 'src', 'tools', 'tests.rs'), '#[test]\nfn pairs() {}\n');
  git(dir, 'add', '-A');
  commit(dir);
  const r = check(dir);
  assert.match(r.stdout, /^skipped +crates\/link\/src\/tools\/tests\.rs: a new Rust test module: the base's code doesn't declare it, so it can't run there: can't judge, show its red by hand$/m, r.stdout + r.stderr);
});

test('a part-second time limit still gives verdicts, and one under a millisecond is still a limit', () => {
  const dir = repo('part-second');
  writeFileSync(join(dir, 'math.ts'), 'export const double = (n: number) => n * 2;\nexport const half = (n: number) => n / 2;\n');
  writeFileSync(join(dir, 'test', 'half.test.ts'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { half } from '../math.ts';\n\ntest('halves', () => assert.equal(half(4), 2));\n");
  git(dir, 'add', '-A');
  commit(dir);
  const within = (seconds: string) => spawnSync(process.execPath, [SCRIPT, '--timeout', seconds], { cwd: dir, env, encoding: 'utf8' });
  // What a budget nearly used up leaves: 117675.00000000001 ms, which spawnSync refuses.
  let r = within('117.67500000000001');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^red +test\/half\.test\.ts/m);
  // Rounded down to 0 it would be no limit at all, and this would come back red.
  r = within('0.0004');
  assert.match(r.stdout, /^skipped +test\/half\.test\.ts.*timed out/m, r.stdout + r.stderr);
});

test('a Rust test gets the whole check longer, and a cold build more time of its own; the out-of-time line names the limit', () => {
  // The clock jumps far ahead at every look, so the budget is gone before the first file runs (no cargo needed).
  const jump = 'data:text/javascript,let t = Date.now(); Date.now = () => (t += 1e7);';
  const spent = (dir: string, ...args: string[]) => spawnSync(process.execPath, ['--import', jump, SCRIPT, ...args], { cwd: dir, env, encoding: 'utf8' });
  const dir = repo('budgets');
  writeFileSync(join(dir, 'test', 'math.test.ts'), "import { test } from 'node:test';\n\ntest('new', () => {});\n");
  commit(dir);
  let r = spent(dir);
  assert.match(r.stdout, /^skipped +test\/math\.test\.ts: out of time: base-check stops within 540 s$/m, r.stdout + r.stderr);
  r = spent(dir, '--cmd', '~/.cargo/bin/run {file}');
  assert.match(r.stdout, /: out of time: base-check stops within 540 s$/m, r.stdout + r.stderr);

  mkdirSync(join(dir, 'app', 'tests'), { recursive: true });
  writeFileSync(join(dir, 'app', 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n');
  writeFileSync(join(dir, 'app', 'tests', 'sum.rs'), '#[test]\nfn sums() {}\n');
  git(dir, 'add', '-A');
  commit(dir);
  for (const args of [[], ['--cmd', 'just test {file}']]) {
    r = spent(dir, ...args);
    for (const file of ['app/tests/sum.rs', 'test/math.test.ts']) assert.ok(r.stdout.includes(`${file}: out of time: base-check stops within 1740 s\n`), r.stdout + r.stderr);
  }

  assert.deepEqual([fileLimit('app/tests/sum.rs'), fileLimit('app/src/test/java/ATest.kt'), fileLimit('test/math.test.ts')], [900, 900, 300]);
});

test('names JUnit cases by class, in Kotlin and Java, and sees which changed', () => {
  const kt = [
    'package a.b',
    '',
    'class FirstTest {',
    '    /** Why. */',
    '    @Test',
    '    fun `reads "one" (1)`() = check(1)',
    '',
    '    @Ignore @Test fun ig() {}',
    '',
    '    @Test(expected = IllegalStateException::class)',
    '    @Config(sdk = [33])',
    '    internal fun throws() {',
    '        val s = """',
    'margin',
    '"""',
    '        run(s)',
    '    }',
    '',
    '    // @Test',
    '    fun helper() {}',
    '',
    '    @Nested',
    '    inner class Deep {',
    '        @Test',
    '        fun ig() {}',
    '    }',
    '}',
    '',
    'class SecondTest {',
    '    @Test',
    '    fun ig() = check(2)',
    '}',
    '',
  ].join('\n');
  assert.deepEqual([...casesOf(kt, 'jvm').keys()], ['FirstTest.reads "one" (1)', 'FirstTest.ig', 'FirstTest.throws', 'FirstTest$Deep.ig', 'SecondTest.ig']);
  assert.deepEqual(changedCases(kt, kt.replace('run(s)', 'run(t)'), 'jvm'), ['FirstTest.throws'], 'a string at the margin does not end it');
  assert.deepEqual(changedCases(kt, kt.replace('check(2)', 'check(3)'), 'jvm'), ['SecondTest.ig']);
  assert.deepEqual(changedCases(kt, kt.replace('[33]', '[34]'), 'jvm'), ['FirstTest.throws']);
  assert.deepEqual(changedCases(kt, kt.replace('helper() {}', 'helper() { x() }'), 'jvm'), []);
  const java = 'package a;\n\npublic class ATest {\n    @ParameterizedTest\n    @CsvSource({"1, (2)", "3, 4"})\n    public void adds(int a, int b) {\n        go();\n    }\n\n    @Test public void one() throws Exception { go(); }\n\n    private void go() {}\n}\n';
  assert.deepEqual([...casesOf(java, 'jvm').keys()], ['ATest.adds', 'ATest.one']);
  assert.deepEqual(changedCases(java, java.replace('3, 4', '3, 5'), 'jvm'), ['ATest.adds']);
});

test("reads Gradle's cases and compile errors; a missing class or file is no red", () => {
  const line = (...c: (string | null)[]) => `base-check-case\t${JSON.stringify(c)}`;
  assert.deepEqual(parseResults([line('a.ATest', 'adds(int, int)[2]', 'SUCCESS', null), line('a.ATest', 'one$app_debug', 'FAILURE', 'java.lang.AssertionError: a\nb'), line('a.ATest$In', 'reads (1)', 'SKIPPED', null)].join('\n')), [
    { name: 'a.ATest.adds', ok: true },
    { name: 'a.ATest.one', ok: false, why: 'java.lang.AssertionError: a' },
    { name: 'a.ATest$In.reads (1)', ok: 'skip' },
  ]);
  const gone = judge({ path: 'ATest.kt', cases: ['ATest.x'], runner: 'gradle' }, { status: 1, out: line('ATest', 'x', 'FAILURE', 'java.io.FileNotFoundException: /nope'), timedOut: false, parsed: true });
  assert.equal(gone[0].kind, 'skipped');
  assert.match(gone[0].detail, /before it could judge the code \(java\.io\.FileNotFoundException: \/nope\)/);
  // The same through a wrapper, a static initialiser, or android.jar's stubs (a test dependency the base lacks).
  const kind = (error: string) => judge({ path: 'ATest.kt', cases: ['ATest.x'], runner: 'gradle' }, { status: 1, out: line('ATest', 'x', 'FAILURE', error), timedOut: false, parsed: true })[0].kind;
  for (const e of ['java.io.UncheckedIOException: x\njava.nio.file.NoSuchFileException: /x', 'java.lang.ExceptionInInitializerError\njava.lang.IllegalStateException: y', 'java.lang.RuntimeException: Method getString in org.json.JSONObject not mocked. See https://x', 'java.lang.RuntimeException: Stub!'])
    assert.equal(kind(e), 'skipped', e);
  assert.equal(kind('java.lang.RuntimeException: boom\njava.lang.IllegalStateException: y'), 'red');
  const out = "e: file:///t%20r/app/src/test/java/Y.kt:1:37 Unresolved reference 'Nope'.\ne: /t/Old.kt: (3, 4): Unresolved reference: X\n/t/Z.java:12: error: cannot find symbol\nw: file:///t/W.kt:1:1 unused\n";
  assert.deepEqual(
    [...compileErrors(out)],
    [
      ['/t r/app/src/test/java/Y.kt', "Unresolved reference 'Nope'."],
      ['/t/Old.kt', 'Unresolved reference: X'],
      ['/t/Z.java', 'cannot find symbol'],
    ],
  );
  assert.equal(gradleError("FAILURE: Build failed with an exception.\n\n* What went wrong:\nCould not determine the dependencies of task ':app:x'.\n> SDK location not found.\n\n* Try:\n> x\n"), "Could not determine the dependencies of task ':app:x'. SDK location not found.");
});

/** A Gradle app whose gradlew is a stand-in: it fails to compile a test using a name the main code lacks, else runs `expect("x")` as "main has x". */
function gradleRepo(name: string): string {
  const dir = repo(name);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, 'android', path)), { recursive: true });
    writeFileSync(join(dir, 'android', path), text);
  };
  put('app/build.gradle', 'android {\n}\n');
  put('app/src/main/java/a/Main.kt', 'package a\nval has = "old"\n');
  put('app/src/test/java/a/OldTest.kt', kt('OldTest', '    @Test\n    fun old() = expect("old")'));
  put('app/src/test/java/a/RowsTest.kt', kt('RowsTest', '    private val cases = File("../../test/rows.json")\n    @Test\n    fun words() = cases.rows("words").forEach { expect(it) }\n    @Test\n    fun other() = expect("old")'));
  put(
    'gradlew',
    `#!${process.execPath}
import { readFileSync, readdirSync } from 'node:fs';
const main = readFileSync('app/src/main/java/a/Main.kt', 'utf8');
if (main.includes('no sdk')) { console.error('* What went wrong:\\nSDK location not found.\\n\\n'); process.exit(1); }
if (main.includes('hang')) setTimeout(() => {}, 60000);
else {
  const files = readdirSync('app/src/test/java/a').map((f) => [process.cwd() + '/app/src/test/java/a/' + f, readFileSync('app/src/test/java/a/' + f, 'utf8')]);
  const helped = files.some(([, t]) => t.includes('fun helped'));
  const bad = files.filter(([, t]) => (t.includes('Fresh.') && !main.includes('object Fresh')) || (t.includes(' helped()') && !t.includes('fun helped') && !helped));
  for (const [f, t] of bad) console.log('e: file://' + f + ":5:9 Unresolved reference '" + (t.includes('Fresh.') ? 'Fresh' : 'helped') + "'.");
  if (bad.length) process.exit(1);
  let failed = 0;
  for (const [, t] of files) {
    const cls = 'a.' + /class (\\w+)/.exec(t)[1];
    if (!process.argv.includes(cls)) continue;
    for (const m of t.matchAll(/fun (\\w+)\\(\\) = (?:expect\\("(.*?)"\\)|(cases))/g)) {
      const want = m[3] ? JSON.parse(readFileSync('../test/rows.json', 'utf8')).words : [m[2]];
      const miss = want.find((w) => !main.includes(w));
      if (miss) failed = 1;
      console.log('base-check-case\\t' + JSON.stringify([cls, m[1], miss ? 'FAILURE' : 'SUCCESS', miss ? 'java.lang.AssertionError: no ' + miss : null]));
    }
  }
  process.exit(failed);
}
`,
  );
  chmodSync(join(dir, 'android', 'gradlew'), 0o755);
  writeFileSync(join(dir, 'test', 'rows.json'), JSON.stringify({ _note: 'x', words: ['old'] }));
  git(dir, 'add', '-A');
  commit(dir);
  git(dir, 'branch', '-f', 'main');
  return dir;
}
const kt = (cls: string, body: string) => `package a\nimport org.junit.Test\n\nclass ${cls} {\n${body}\n}\n`;
// No citadel-heavy on the way: its queue would make this a wait for the box.
const bare = { ...env, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
const checkGradle = (dir: string, ...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, env: bare, encoding: 'utf8' });
const src = 'android/app/src/test/java/a';

test('Gradle tests are judged per case on the base; one that needs the new code is set apart and stops no other', () => {
  const dir = gradleRepo('gradle');
  writeFileSync(join(dir, 'android/app/src/main/java/a/Main.kt'), 'package a\nval has = "old new"\nobject Fresh\n');
  writeFileSync(join(dir, src, 'OldTest.kt'), kt('OldTest', '    @Test\n    fun old() = expect("old")\n\n    @Test\n    fun fixed() = expect("new")\n\n    @Test\n    fun pinned() = expect("package")'));
  writeFileSync(join(dir, src, 'FreshTest.kt'), kt('FreshTest', '    @Test\n    fun fresh() = Fresh.go()'));
  writeFileSync(join(dir, src, 'Helper.kt'), 'package a\nclass Helper\n');
  mkdirSync(join(dir, 'android/app/src/androidTest/java/a'), { recursive: true });
  git(dir, 'add', '-A');
  commit(dir);
  let r = checkGradle(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^red +\S+OldTest\.kt › OldTest\.fixed: java\.lang\.AssertionError: no new$/m);
  assert.match(r.stdout, /^PASSES ON BASE +\S+OldTest\.kt › OldTest\.pinned$/m);
  assert.match(r.stdout, /^can't compile +\S+FreshTest\.kt: it uses something the base lacks \(1 new or changed case not judged\): Unresolved reference 'Fresh'/m);
  assert.doesNotMatch(r.stdout, /OldTest\.old|Helper/);
  assert.match(r.stdout, /^Result: 1 pass on the base .*, 1 red, 0 skipped, 1 can't compile on the base/m);
  assert.equal(git(dir, 'worktree', 'list').trim().split('\n').length, 1);

  // A changed helper that can't compile there takes its users with it: the base's older one would judge them by old values.
  const helper = gradleRepo('gradle-helper');
  git(helper, 'switch', '-q', 'main');
  writeFileSync(join(helper, src, 'Helper.kt'), 'package a\nfun helped() = 2\n');
  git(helper, 'add', '-A');
  commit(helper);
  git(helper, 'switch', '-q', '-C', 'feature');
  writeFileSync(join(helper, 'android/app/src/main/java/a/Main.kt'), 'package a\nval has = "old new"\nobject Fresh\n');
  writeFileSync(join(helper, src, 'Helper.kt'), 'package a\nfun helped() = Fresh.three()\n');
  writeFileSync(join(helper, src, 'UserTest.kt'), kt('UserTest', '    @Test\n    fun user() = expect("old") + helped()'));
  writeFileSync(join(helper, src, 'OldTest.kt'), kt('OldTest', '    @Test\n    fun fixed() = expect("new")'));
  git(helper, 'add', '-A');
  commit(helper);
  r = checkGradle(helper);
  assert.match(r.stdout, /^can't compile +\S+UserTest\.kt: .*Unresolved reference 'helped' \(without Helper\.kt, which doesn't compile there either\)/m, r.stdout + r.stderr);
  assert.match(r.stdout, /^Result: 0 pass on the base, 1 red, 0 skipped, 1 can't compile/m);
  // Through --cmd too: no assertion ran, so it isn't red.
  r = checkGradle(helper, '--cmd', 'cd android && ./gradlew test # {file}');
  assert.match(r.stdout, /^can't compile +\S+UserTest\.kt|^skipped +\S+UserTest\.kt: something else doesn't compile/m, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^red +/m);

  // A changed data file, its test untouched: the method that names the key is judged, no other.
  const rows = gradleRepo('gradle-rows');
  writeFileSync(join(rows, 'test', 'rows.json'), JSON.stringify({ _note: 'y', words: ['old', 'new'] }));
  commit(rows);
  r = checkGradle(rows);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^red +\S+RowsTest\.kt › RowsTest\.words: java\.lang\.AssertionError: no new; it stops at its first failing row of rows\.json words$/m);
  assert.match(r.stdout, /^Result: 0 pass on the base, 1 red, 0 skipped$/m);

  // The key is a row's field too, or no method names it: which case reads it is a guess, so it is said, not judged.
  for (const data of [
    { words: ['old', 'new'], other: [{ words: 1 }] },
    { words: ['old'], more: ['new'] },
  ]) {
    writeFileSync(join(rows, 'test', 'rows.json'), JSON.stringify(data));
    commit(rows);
    r = checkGradle(rows);
    assert.match(r.stdout, /^skipped +\S+RowsTest\.kt with test\/rows\.json: new or changed rows in .*it can't tell which case reads them/m, r.stdout + r.stderr);
    assert.match(r.stdout, /^Result: 0 pass on the base, 0 red, 1 skipped$/m);
  }

  // The base fails an old row too: the new ones prove nothing, so it is not called red.
  git(rows, 'switch', '-q', 'main');
  writeFileSync(join(rows, 'android/app/src/main/java/a/Main.kt'), 'package a\nval has = "none"\n');
  commit(rows);
  git(rows, 'switch', '-q', '-C', 'feature');
  writeFileSync(join(rows, 'test', 'rows.json'), JSON.stringify({ words: ['old', 'new'] }));
  commit(rows);
  r = checkGradle(rows);
  assert.match(r.stdout, /^skipped +\S+RowsTest\.kt › RowsTest\.words: it fails on the base, but didn't pass there with the old rows of rows\.json words, so nothing shows/m, r.stdout + r.stderr);
  assert.match(r.stdout, /^Result: 0 pass on the base, 0 red, 1 skipped$/m);

  // The path in the test leads nowhere, and only the file's name fits: a guess too.
  writeFileSync(join(rows, 'test', 'rows.json'), JSON.stringify({ words: ['old'] }));
  writeFileSync(join(rows, src, 'RowsTest.kt'), readFileSync(join(rows, src, 'RowsTest.kt'), 'utf8').replace('../../test/rows.json', 'tmp/rows.json'));
  git(rows, 'switch', '-q', '-C', 'main');
  commit(rows);
  git(rows, 'switch', '-q', '-C', 'feature');
  writeFileSync(join(rows, 'test', 'rows.json'), JSON.stringify({ words: ['old', 'package'] }));
  commit(rows);
  r = checkGradle(rows);
  assert.match(r.stdout, /^skipped +\S+RowsTest\.kt with test\/rows\.json: .*is a guess/m, r.stdout + r.stderr);
  assert.match(r.stdout, /^Result: 0 pass on the base, 0 red, 1 skipped$/m);
});

test('when Gradle, the SDK or the time runs out it says it did not check, and why', () => {
  const dir = gradleRepo('gradle-fails');
  const main = join(dir, 'android/app/src/main/java/a/Main.kt');
  const base = (text: string) => {
    git(dir, 'switch', '-q', 'main');
    writeFileSync(main, text);
    commit(dir);
    git(dir, 'switch', '-q', '-C', 'feature');
    writeFileSync(join(dir, src, 'OldTest.kt'), kt('OldTest', '    @Test\n    fun fixed() = expect("new")'));
    commit(dir);
  };
  base('package a // no sdk\n');
  let r = checkGradle(dir);
  assert.match(r.stdout, /^skipped +\S+OldTest\.kt: Gradle ran no tests on the base, so nothing was checked: SDK location not found\.$/m, r.stdout + r.stderr);
  assert.match(r.stdout, /^Result: 0 pass on the base, 0 red, 1 skipped$/m);
  r = checkGradle(dir, '--cmd', 'cd android && ./gradlew test # {file}');
  assert.match(r.stdout, /^skipped +\S+OldTest\.kt: Gradle stopped before a test failed, so nothing was checked: SDK location not found\.$/m, r.stdout + r.stderr);
  base('package a // hang\n');
  r = checkGradle(dir, '--timeout', '1');
  assert.match(r.stdout, /^skipped +\S+OldTest\.kt: timed out on the base after 1 s.*: not checked$/m, r.stdout + r.stderr);
  assert.match(r.stdout, /, 0 red, 1 skipped$/m);

  // The second run, with the old rows, ran out of time: said as that, not as a failure it never saw.
  const late = { shown: '', why: null, run: { status: 1, out: '', timedOut: false, parsed: true, shown: '' }, uncompiled: new Map<string, string>(), unproven: new Map([['a.B.x', 'the time ran out before it could run there with']]) };
  assert.match(judgeGradle({ path: 'B.kt', cases: ['B.x'], data: new Map([['B.x', { rows: 'r.json x', file: 'r.json', same: true }]]) }, late, 'package a\n')[0].detail, /but the time ran out before it could run there with the old rows of r\.json x/);

  assert.deepEqual(gradleTask(dir, `${src}/OldTest.kt`), { dir: 'android', module: 'android/app', task: ':app:testDebugUnitTest' });
  assert.match(gradleTask(dir, 'android/app/src/androidTest/java/a/B.kt') as string, /needs a device/);
  assert.match(gradleTask(dir, 'test/A.java') as string, /^no gradlew above it/);
});

test("finds a test.each call's list in its data file, and matches titles as vitest prints them", () => {
  const text =
    "import rows from './a.json' with { type: 'json' };\nconst b: Record<'x' | 'y', T[]> = JSON.parse(readFileSync(new URL('./b.json', import.meta.url), 'utf8'));\nconst z = JSON.parse(x)\nconst w = 1\n\ntest.each(rows.deep['list'])('$why', () => {});\nit.each<Case>(b.x as Case[])(\n  'n $n',\n  () => {},\n);\ntest.each(rows.list.filter(Boolean))('no', () => {});\n";
  assert.deepEqual(
    [...jsonNames(text)],
    [
      ['rows', './a.json'],
      ['b', './b.json'],
    ],
  );
  assert.deepEqual(
    eachCalls(text).map(({ name, keys, title, from, to }) => ({ name, keys, title, from, to })),
    [
      { name: 'rows', keys: ['deep', 'list'], title: '$why', from: 6, to: 6 },
      { name: 'b', keys: ['x'], title: 'n $n', from: 7, to: 8 },
    ],
  );
  const why = 'the speed changed, then the load failed';
  assert.ok(titleFits('$why', { why }, "'the speed changed, then the load fail…'") && titleFits('$why', { why }, why) && titleFits('n $a.n of %s', { a: { n: 5 } }, 'n 5 of x'));
  assert.ok(!titleFits('$why', { why: 'paused' }, "'the speed changed'") && !titleFits('n $n', { n: 5 }, 'n 6'));
  assert.deepEqual(changedKeys({ _n: 'a', x: [{ a: 1 }, { a: 2 }], y: [1] }, { _n: 'b', x: [{ a: 2 }], y: [1, 2], o: { z: 1 } }), ['y', 'o'], 'a note, a removed row and a moved one add no case');
});

test("a changed row is judged by its own result; rows that can't be told apart are not", () => {
  const block = { from: 3, to: 3, title: '$why', source: 'a.json x', rows: [{ why: 'one' }, { why: 'two' }], changed: [1], edited: false };
  const run = (...cases: [string, string, number?][]) => ({ status: 1, out: '', timedOut: false, report: JSON.stringify({ testResults: [{ assertionResults: cases.map(([title, status, line = 3]) => ({ title, status, location: { line } })) }] }) });
  const kinds = (r: ReturnType<typeof run>, b = block, edited = false) => judgeRows({ path: 'a.test.ts', rows: [b], edited, cases: [] }, r).map((v) => v.kind);
  assert.deepEqual(judgeRows({ path: 'a.test.ts', rows: [block], cases: [] }, run(['one', 'passed'], ['two', 'failed'], ['two', 'passed', 9])), [{ kind: 'red', label: 'a.test.ts › two (a.json x[1])', detail: '' }]);
  assert.deepEqual(kinds(run(['one', 'passed'], ['two', 'passed'])), ['flag']);
  assert.deepEqual(kinds(run(['two', 'failed'])), ['skipped'], 'fewer results than rows');
  assert.deepEqual(kinds(run(['two', 'passed'], ['one', 'failed'])), ['skipped'], 'another order');
  assert.deepEqual(kinds(run(['one', 'failed'], ['two', 'failed'])), ['skipped'], 'the old rows fail too: the base is broken here');
  assert.deepEqual(kinds(run()), ['skipped'], "an unchanged test file that can't load says nothing");
  assert.deepEqual(kinds(run(), { ...block, edited: true }, true), ['red'], "a changed one that can't load is red, as for any JS test");
  assert.deepEqual(kinds({ ...run(), report: '' }), ['skipped']);
});

test('end to end: a row added to a JSON file is judged in the test.each suite that reads it, its test file untouched', () => {
  const dir = repo('rows');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'vitest run' } }));
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  writeFileSync(join(dir, 'test', 'double-cases.json'), JSON.stringify({ doubles: [{ n: 1, want: 2 }], odd: [1], kept: [1] }));
  // One that only takes a list nobody changed is left alone; one that reads the file some other way is said.
  writeFileSync(join(dir, 'test', 'kept.test.ts'), "import cases from './double-cases.json' with { type: 'json' };\n\ntest.each(cases.kept)('kept', () => {});\n");
  writeFileSync(join(dir, 'test', 'spread.test.ts'), "const { doubles } = JSON.parse(readFileSync(new URL('./double-cases.json', import.meta.url), 'utf8'));\ntest.each(doubles)('x', () => {});\n");
  writeFileSync(join(dir, 'test', 'rows.test.ts'), "import cases from './double-cases.json' with { type: 'json' };\n\ntest.each(cases.doubles)('double $n', ({ n, want }) => expect(double(n)).toBe(want));\ntest('odd', () => cases.odd.forEach(check));\n");
  // A stand-in vitest: runs double() over the rows as the real one would, and writes the report it is asked for.
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  const bin = join(dir, 'node_modules', '.bin', 'vitest');
  writeFileSync(
    bin,
    `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs');
const out = process.argv.find((a) => a.startsWith('--outputFile.json='));
import(process.cwd() + '/math.ts').then(({ double }) => {
  const rows = JSON.parse(readFileSync('test/double-cases.json', 'utf8')).doubles;
  const cases = rows.map((r) => ({ title: 'double ' + r.n, status: double(r.n) === r.want ? 'passed' : 'failed', location: { line: 3 } }));
  if (out && process.argv.includes('--includeTaskLocation')) writeFileSync(out.split('=')[1], JSON.stringify({ testResults: [{ assertionResults: cases }] }));
  process.exit(cases.some((c) => c.status === 'failed') ? 1 : 0);
});
`,
  );
  chmodSync(bin, 0o755);
  git(dir, 'add', '-A');
  commit(dir);
  git(dir, 'branch', '-f', 'main');
  writeFileSync(join(dir, 'math.ts'), 'export const double = (n: number) => (n < 0 ? 0 : n * 2);\n');
  writeFileSync(
    join(dir, 'test', 'double-cases.json'),
    JSON.stringify({
      doubles: [
        { n: -1, want: 0 },
        { n: 1, want: 2 },
        { n: 3, want: 6 },
      ],
      odd: [1, 3],
      kept: [1],
    }),
  );
  commit(dir);
  const r = check(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^red +test\/rows\.test\.ts › double -1 \(double-cases\.json doubles\[0\]\)$/m);
  assert.match(r.stdout, /^PASSES ON BASE +test\/rows\.test\.ts › double 3 \(double-cases\.json doubles\[2\]\)$/m);
  assert.doesNotMatch(r.stdout, /double 1 /, 'the untouched row is not judged');
  assert.match(r.stdout, /^skipped +test\/rows\.test\.ts with test\/double-cases\.json: new or changed rows in odd: no test\.each takes them as they are/m);
  assert.match(r.stdout, /^skipped +test\/spread\.test\.ts with test\/double-cases\.json: new or changed rows in doubles, odd: it isn't read into a name of its own/m);
  assert.doesNotMatch(r.stdout, /kept/);
  assert.match(r.stdout, /^Result: 1 pass on the base .*, 1 red, 2 skipped$/m);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A branch whose new test hangs with two child processes, one of them in a session of its own; the pids go to the file `pids`. */
function hanging(name: string): { dir: string; pids: () => number[] } {
  const dir = repo(name);
  const file = join(root, `${name}-pids`);
  writeFileSync(
    join(dir, 'test', 'hang.test.ts'),
    `import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { test } from 'node:test';\n\ntest('hangs', async () => {\n  const child = spawn('sleep', ['60']);\n  const moved = spawn('sleep', ['60'], { detached: true });\n  writeFileSync(${JSON.stringify(file)}, [process.pid, child.pid, moved.pid].join(' '));\n  await new Promise((r) => child.on('exit', r));\n});\n`,
  );
  git(dir, 'add', '-A');
  commit(dir);
  return { dir, pids: () => (existsSync(file) ? readFileSync(file, 'utf8').split(' ').filter(Boolean).map(Number) : []) };
}

/** Waits until none of the pids is alive; a red run stops them, so it leaves nothing behind. */
async function allGone(pids: number[]): Promise<void> {
  try {
    await until('every process of the test is gone', () => !pids.some(alive));
  } finally {
    for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL');
  }
}

test('a test stopped at the time limit leaves none of its processes running', async () => {
  const { dir, pids } = hanging('hang');
  const r = spawnSync(process.execPath, [SCRIPT, '--timeout', '5'], { cwd: dir, env, encoding: 'utf8', timeout: 45_000 });
  assert.equal(pids().length, 3, `the test started: ${r.stdout}${r.stderr}`);
  await allGone(pids());
  assert.match(r.stdout, /^skipped +test\/hang\.test\.ts: timed out on the base$/m, r.stdout + r.stderr);
});

test('stopping the base check itself stops the test it is running', async () => {
  const { dir, pids } = hanging('stopped');
  const p = spawn(process.execPath, [SCRIPT], { cwd: dir, env, stdio: 'ignore' });
  const exited = new Promise((r) => p.once('exit', r));
  await until('the test started', () => pids().length === 3);
  // Again and again until it's gone, as `timeout` sends it twice: the cleanup still runs to its end.
  const again = setInterval(() => p.kill('SIGTERM'), 1);
  await exited;
  clearInterval(again);
  await allGone(pids());
  assert.equal(git(dir, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1, 'its scratch worktree is cleaned up');
});

test('a process the test left in the background is stopped once the test ends, after its last output', async () => {
  const dir = repo('background');
  const file = join(root, 'background-pids');
  mkdirSync(join(dir, 'tools'));
  writeFileSync(join(dir, 'tools', 'left-test.sh'), `sleep 60 & echo $! > '${file}'\n(sleep 0.1; echo late words) &\nexit 1\n`);
  git(dir, 'add', '-A');
  commit(dir);
  const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, env, encoding: 'utf8', timeout: 45_000 });
  assert.match(r.stdout, /^red +tools\/left-test\.sh.*late words/m, r.stdout + r.stderr);
  await allGone([Number(readFileSync(file, 'utf8'))]);
});

// A turn's cargo can be a shim with no toolchain behind it: ask for the version, not the file.
const noCargo = spawnSync('cargo', ['--version']).status === 0 ? false : "cargo isn't installed here";
// Citadel's own desktop runners have no Rust, and any skip turns a whole CI run red, so there these are left out, saying
// so. GitHub's runners, which ships use, come with cargo: missing there, the skip is right to refuse.
const leftOut = noCargo && process.env.RUNNER_ENVIRONMENT === 'self-hosted';
if (leftOut) console.log(`left out the base check's real cargo cases: ${noCargo} (a self-hosted runner)`);
// Hangs while the base's checkout is there and ends with it, so the timed-out run leaves no process behind.
const HANGS = '{ while std::path::Path::new(env!("CARGO_MANIFEST_DIR")).exists() { std::thread::sleep(std::time::Duration::from_millis(50)); } 1 }';
for (const [how, base, args, ownTarget] of [
  ['red', '1', [], null],
  ['timed out', HANGS, ['--timeout', '10'], null],
  ["red, in the caller's own CARGO_TARGET_DIR", '1', [], join(root, 'elsewhere')],
  ['red, a --cmd in that folder', '1', ['--cmd', 'cargo test --offline -p app --test sum # {file}'], join(root, 'cmd-target')],
  ['red, with a relative CARGO_TARGET_DIR', '1', [], 'target'],
] as const) {
  if (leftOut) break;
  test(`after a Rust base run (${how}), cargo test links the branch's own crates`, { skip: noCargo }, () => {
    const repo = mkdtempSync(join(root, 'rust-'));
    const cenv: NodeJS.ProcessEnv = { ...env, CITADEL_HEAVY_HERE: '1' };
    delete cenv.CARGO_TARGET_DIR;
    if (ownTarget) cenv.CARGO_TARGET_DIR = ownTarget;
    const put = (p: string, text: string) => {
      mkdirSync(join(repo, p, '..'), { recursive: true });
      writeFileSync(join(repo, p), text);
    };
    const run = (cmd: string, ...a: string[]) => {
      const r = spawnSync(cmd, a, { cwd: repo, env: cenv, encoding: 'utf8' });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const crate = (name: string, dep = '') => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${dep}\n`;
    put('Cargo.toml', '[workspace]\nmembers = ["app", "mylib"]\nexclude = ["ext"]\nresolver = "2"\n');
    put('.gitignore', 'target\nCargo.lock\n');
    put('app/Cargo.toml', crate('app', 'mylib = { path = "../mylib" }'));
    put('app/src/lib.rs', 'pub fn sum() -> i32 { mylib::one() + mylib::ext_one() }\n');
    put('mylib/Cargo.toml', crate('mylib', 'ext = { path = "../ext" }'));
    put('mylib/src/lib.rs', `pub fn one() -> i32 { ${base} }\npub fn ext_one() -> i32 { ext::one() }\n`);
    put('ext/Cargo.toml', crate('ext')); // in the repo, outside the workspace
    put('ext/src/lib.rs', 'pub fn one() -> i32 { 1 }\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'checkout', '-qb', 'branch');
    put('mylib/src/lib.rs', 'pub fn one() -> i32 { 2 }\npub fn ext_one() -> i32 { ext::one() }\n');
    put('ext/src/lib.rs', 'pub fn one() -> i32 { 20 }\n');
    put('app/tests/sum.rs', '#[test]\nfn sums() { assert_eq!(app::sum(), 22); }\n');
    const before = run('cargo', 'test', '--offline', '-p', 'app', '--test', 'sum');
    assert.equal(before.status, 0, before.out);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'branch');

    rmSync(join(repo, 'Cargo.lock'));
    const check = run(process.execPath, SCRIPT, ...args);
    assert.match(check.out, how === 'timed out' ? /timed out/ : /red +app\/tests\/sum\.rs/);
    assert.ok(!existsSync(join(repo, 'Cargo.lock')), "it leaves no lockfile in the person's tree");
    const next = run('cargo', 'test', '--offline', '-p', 'app', '--test', 'sum');
    assert.equal(next.status, 0, next.out);
    if (ownTarget === 'target') assert.doesNotMatch(next.out, /Compiling/, "the base never touched the branch's target, so nothing is cleared");
  });
}
