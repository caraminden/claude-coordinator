import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextStep, TIERS } from '../public/model-table.js';
import { NO_CODE } from '../src/land.ts';
import { checkCommand, editedFiles, failingTests, refusalKind, testCommand } from '../src/stall-signals.ts';

// The parsers the retired stall suggestions (#1139; retired by Cara, 2026-12-03) read a minion's turns with, and the
// model table's step-up (nextStep), which the third-fix flag uses.
const RED = 'Exit code 1\n✖ 24 passed, 1 failed in 3 s\n\n✖ test/land.test.ts:91 › keeps the queue\n  expected 1';
const GREEN = '✔ 25 passed in 3 s';

test('failingTests reads each runner it knows', () => {
  assert.deepEqual(failingTests(RED), ['test/land.test.ts › keeps the queue']);
  assert.deepEqual(failingTests('✖ test/a.test.ts:3 › one\n✖ test/a.test.ts:9 › two\n✖ test/b.test.ts'), ['test/a.test.ts › one', 'test/a.test.ts › two', 'test/b.test.ts']);
  assert.deepEqual(failingTests('TAP version 13\nnot ok 3 - parses the header # time=2ms\nok 4 - other'), ['parses the header']);
  assert.deepEqual(failingTests('test snaps::crop_keeps_field ... FAILED\ntest a::b ... ok'), ['snaps::crop_keeps_field']);
  assert.deepEqual(failingTests('FAILED tests/test_api.py::test_login - AssertionError'), ['tests/test_api.py::test_login']);
  assert.deepEqual(failingTests('--- FAIL: TestParse (0.00s)'), ['TestParse']);
  assert.deepEqual(failingTests(' FAIL src/app.test.ts > adds'), ['src/app.test.ts']);
  assert.deepEqual(failingTests(GREEN), []);
});

test('a test command counts only as the command a segment runs', () => {
  for (const yes of [
    'citadel-test test/a.test.ts',
    'cd /w && npx tsc --noEmit',
    'citadel-heavy cargo test --workspace',
    'citadel-job --minutes 30 npm test',
    'citadel-job cargo test',
    'citadel-heavy --here ./gradlew :app:testDebug',
    'FOO=1 npm test',
    'timeout 300 node --test test/',
    'make x; pytest -q',
    './gradlew :app:testDebug',
  ])
    assert.ok(testCommand(yes) || /tsc/.test(yes), yes);
  for (const no of ['cat $TMPDIR/citadel-test.log', 'grep -rn pytest pyproject.toml', 'rg jest package.json', 'echo "npm test"', 'git log --grep cargo test']) assert.ok(!testCommand(no), no);
});

test('a check is a test run, a build, a type check or a lint', () => {
  for (const yes of ['npm test', 'npx tsc --noEmit', 'cargo clippy', 'pnpm run lint', './gradlew assembleDebug']) assert.ok(checkCommand(yes), yes);
  for (const no of ['git status', 'cat tsc.log']) assert.ok(!checkCommand(no), no);
});

test('Codex edits count too: apply_patch lists its files', () => {
  assert.deepEqual(editedFiles({ type: 'tool_use', name: 'apply_patch', input: { files: ['update /w/src/a.ts', 'add /w/src/b.ts'] } }), ['/w/src/a.ts', '/w/src/b.ts']);
  assert.deepEqual(editedFiles({ type: 'tool_use', name: 'Edit', input: { file_path: '/w/a.ts' } }), ['/w/a.ts']);
  assert.deepEqual(editedFiles({ type: 'tool_use', name: 'Read', input: { file_path: '/w/a.ts' } }), []);
});

test('a run that gave no exit code or no CI verdict has its own kind', () => {
  const red = 'land: smoke: ✖ test/a.test.ts › b';
  assert.equal(refusalKind(red, 1), 'own-test');
  assert.equal(refusalKind(`${red}${NO_CODE}`, 1), 'cut-off', 'a red printed before the cut still counts as cut off');
  assert.equal(refusalKind(red, 75), 'no-answer');
  assert.equal(refusalKind('something else', 1), null);
  // Run by the minion, the exit code is only in the text.
  for (const head of ['tools/land.sh exited 75 (read its output).', 'Exit code 75']) assert.equal(refusalKind(`${head}\n${red}`), 'no-answer', head);
  // A conflict the recorded fix resolved did not refuse the ship: what came after it did.
  const resolved = "CONFLICT (content): Merge conflict in a.ts\nland: the fix recorded ahead of time (git rerere, conflict prep) resolved the rebase's conflicts";
  assert.equal(refusalKind(`${resolved}\n${red}`, 1), 'own-test');
  // A run the minion made itself is read from its text alone: a conflict, a cut-off.
  const own = 'tools/land.sh exited 1 (read its output: main only moved if it says so).';
  assert.equal(refusalKind(`${own}\nCONFLICT (content): Merge conflict in src/a.ts`), 'conflict');
  assert.equal(refusalKind(`${own}\n\n✖ test/a.test.ts › b${NO_CODE}`), 'cut-off');
});

test('nextStep follows the tiers: Sonnet up to Opus medium, then high, then Fable; Fable off stops at Opus high', () => {
  const after = '2026-12-15';
  assert.deepEqual(nextStep('claude-sonnet-5-5', 'medium', true, after), { model: 'claude-opus-5-6', effort: 'medium' });
  assert.deepEqual(nextStep('claude-sonnet-5-6', 'medium', true, after), { model: 'claude-opus-5-6', effort: 'medium' }, 'the Sonnet 5.6 trial steps up the same way');
  assert.deepEqual(nextStep('claude-opus-5-6', 'medium'), { model: 'claude-opus-5-6', effort: 'high' });
  assert.deepEqual(nextStep('claude-opus-5-6', 'high'), { model: 'claude-fable-5-2', effort: 'medium' });
  assert.deepEqual(nextStep('claude-sonnet-5-5', 'medium', true, '2026-11-20'), { model: 'claude-sonnet-5-5+opus-advisor', effort: 'medium' }, 'the advisor trial comes first while it runs');
  assert.deepEqual(nextStep('claude-opus-5-5', 'medium'), { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(nextStep('claude-opus-5-5', 'high'), { model: 'claude-fable-5-2', effort: 'medium' });
  assert.equal(nextStep('claude-opus-5-5', 'high', false), null);
  assert.deepEqual(nextStep('claude-fable-5-2', 'medium'), { model: 'claude-fable-5-2', effort: 'xhigh' });
  assert.equal(nextStep('claude-fable-5-2', 'xhigh'), null);
  assert.equal(nextStep(null, null), null);
  assert.equal(nextStep('gpt-6-astra', 'high'), null);
  // Every step it names is a model the table uses, so renaming one in TIERS fails here.
  const models = new Set(TIERS.map((t) => t.model));
  for (const [m, e] of TIERS.map((t) => [t.model, t.effort]).concat([
    ['claude-haiku-5-5', 'low'],
    ['claude-opus-5-5', 'high'],
    ['claude-fable-5-2', 'medium'],
  ]))
    for (const day of ['2026-11-20', '2026-12-01']) {
      const next = nextStep(m, e, true, day);
      if (next) assert.ok(models.has(next.model), `${m} ${e} → ${next.model}`);
    }
});
