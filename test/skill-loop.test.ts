// The skill loop (tools/skill-loop, #2928): reading a run, scoring it, resuming, and the verdict's arithmetic. No model runs here.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { boxOf, checksOf, finished, opened, order, readJudge, readStream, report, rows, runsOf, type Case, type Set as CaseSet, verdictOf } from '../tools/skill-loop/run.ts';
import { added, decide, permutation, type Row, smallestGain } from '../tools/skill-loop/stats.ts';
import { changeOf, claudeCommand, cleanEnv, sandbox } from '../tools/skill-loop/work.ts';

const root = mkdtempSync(join(tmpdir(), 'skill-loop-'));
after(() => rmSync(root, { recursive: true, force: true }));
// GitHub's runners have no claude, and the sandbox binds the one on PATH.
mkdirSync(join(root, 'bin'));
writeFileSync(join(root, 'bin', 'claude'), '');
chmodSync(join(root, 'bin', 'claude'), 0o755);
process.env.PATH = `${join(root, 'bin')}:${process.env.PATH}`;
const TOOL = join(import.meta.dirname, '..', 'tools', 'skill-loop');
const SET = join(TOOL, 'cases', 'bug-fixing.json');
const bugs: CaseSet = { ...(JSON.parse(readFileSync(SET, 'utf8')) as CaseSet), dir: join(TOOL, 'cases') };

test("a run's stream gives its calls with their output sizes and its result, a cut-off last line skipped", () => {
  const { calls, result } = readStream(
    [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Skill', input: { skill: 'citadel:bug-fixing' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'four' }] } },
      { type: 'result', subtype: 'success', total_cost_usd: 0.5 },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n{"type":"assi',
  );
  assert.deepEqual(calls, [{ name: 'Skill', input: { skill: 'citadel:bug-fixing' }, chars: 4 }]);
  assert.equal(result?.total_cost_usd, 0.5);
  assert.ok(opened(calls, 'bug-fixing') && !opened(calls, 'fixing'));
});

test('quality is the share of hidden checks passed, and nothing when an old test broke', () => {
  const b = { checks: ['fix: a', 'fix: b', 'keep: c', 'keep: d'], keep: ['old'] };
  const old = { ok: ['old'], bad: [] };
  assert.deepEqual(verdictOf(b, { ok: b.checks, bad: [] }, old), { pass: true, quality: 1, missed: [], broke: [] });
  assert.deepEqual(verdictOf(b, { ok: b.checks.slice(1), bad: ['fix: a'] }, old), { pass: false, quality: 0.75, missed: ['fix: a'], broke: [] });
  // A file that never loaded names no test at all: every check is missed, the old test broken.
  assert.equal(verdictOf(b, { ok: [], bad: [] }, old).quality, 0);
  assert.deepEqual(verdictOf(b, { ok: b.checks, bad: [] }, { ok: [], bad: [] }), { pass: false, quality: 0, missed: [], broke: ['old'] });
});

test('a usage limit or a crash is no result; a cap of ours is one', () => {
  assert.equal(finished({ subtype: 'success', is_error: false }, false), '');
  assert.equal(finished({ subtype: 'error_max_budget_usd', is_error: true }, false), 'error_max_budget_usd');
  assert.equal(finished(null, true), 'time cap');
  assert.equal(finished({ subtype: 'success', is_error: true, result: "You've hit your limit" }, false), null);
  assert.equal(finished(null, false), null);
});

test("the judge's score is read out of its words, and anything else is no score", () => {
  assert.equal(readJudge('Here: {"score": 7, "cause": "fixed", "sibling": "missed", "why": "x"}')?.score, 7);
  for (const bad of ['', 'no', '{"score": "7"}', '{"score": 11}']) assert.equal(readJudge(bad), null, bad);
});

test('versions run side by side, run by run', () => {
  const v = (name: string) => ({ name, kit: '/k' });
  const got = order([{ id: 'x' }, { id: 'y' }] as Case[], [v('a'), v('b')], 2).map((t) => `${t.c.id}${t.v.name}${t.run}`);
  assert.deepEqual(got, ['xa1', 'xb1', 'ya1', 'yb1', 'xa2', 'xb2', 'ya2', 'yb2']);
});

test('a run is boxed in: its own folders to write, the kit read-only, no home, and no network when it is scored', () => {
  const box = join(root, 'box');
  mkdirSync(join(box, 'repo'), { recursive: true });
  const scoring = sandbox(box).join(' ');
  assert.match(scoring, /--unshare-net/);
  assert.ok(!scoring.includes(`--bind ${process.env.HOME} `), 'the home is not bound');
  const kit = join(root, 'kit');
  mkdirSync(kit, { recursive: true });
  const running = sandbox(box, { kit, net: true }).join(' ');
  assert.match(running, new RegExp(`--ro-bind ${kit} /kit`));
  assert.doesNotMatch(running, /--unshare-net/);
  const cmd = claudeCommand({ model: 'claude-sonnet-5-6', effort: 'medium', budget: 4 });
  assert.equal(cmd[cmd.indexOf('--max-budget-usd') + 1], '4');
  assert.match(cmd[cmd.indexOf('--settings') + 1], /guard\.ts/);
  assert.ok(
    Object.keys(cleanEnv()).every((k) => !/^COORDINATOR_|^CITADEL_SECRET/.test(k)),
    "no token of Citadel's reaches a run",
  );
});

test("the guard lets a run's ordinary commands through, and still keeps it to its own folders", () => {
  const cmd = claudeCommand({ model: 'claude-sonnet-5-6', effort: 'medium', budget: 4 });
  const hook = JSON.parse(cmd[cmd.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].command as string;
  const guard = hook.replace('/guard/guard.ts', join(TOOL, '..', 'review-escapes', 'verifier-guard.ts'));
  const says = (command: string) => spawnSync('sh', ['-c', guard], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' }).stdout;
  assert.equal(says("grep -rn '// why' src | cut -d / -f 2; awk '{ print $1 / 2 }' x"), '');
  assert.match(says(`ls ${process.env.HOME}/other`), /deny/);
});

test('a change is kept so that it can be put back: a blank last line, a new file and one the run committed', () => {
  const repo = join(root, 'change');
  mkdirSync(repo);
  const git = (...a: string[]) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a'), 'one\ntwo\n\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(repo, 'a'), 'ONE\ntwo\n\n');
  git('commit', '-qam', 'by the run, on main');
  writeFileSync(join(repo, 'b'), 'new\n');
  const diff = join(root, 'change.diff');
  writeFileSync(diff, changeOf(repo, base));
  git('reset', '-q', '--hard', base);
  assert.equal(git('apply', diff).status, 0);
  assert.deepEqual([readFileSync(join(repo, 'a'), 'utf8'), readFileSync(join(repo, 'b'), 'utf8')], ['ONE\ntwo\n\n', 'new\n']);
});

test("a run lost to a usage limit doesn't hide the ones after it", () => {
  for (const [d, done] of [
    ['x-1', false],
    ['x-2', true],
    ['x-10', true],
    ['x-y-3', true],
  ] as const) {
    mkdirSync(join(root, 'gap', 'runs', 'v', d), { recursive: true });
    if (done) writeFileSync(join(root, 'gap', 'runs', 'v', d, 'meta.json'), '{}');
  }
  assert.deepEqual(runsOf(join(root, 'gap'), 'v', 'x'), [2, 10]);
});

test('every case of the set has checks of its own, names a commit pair and keeps the answer out of its report', () => {
  assert.ok(bugs.cases.filter((c) => c.held).length >= 5 && bugs.cases.filter((c) => !c.held).length >= 3);
  assert.equal(new Set(bugs.cases.map((c) => c.id)).size, bugs.cases.length);
  for (const c of bugs.cases) {
    assert.ok(checksOf(bugs, c).names.length >= 3, c.id);
    assert.match(`${c.base} ${c.fix}`, /^[0-9a-f]{9} [0-9a-f]{9}$/, c.id);
    assert.ok(!c.report.includes(c.fix) && !/hidden/i.test(c.report), c.id);
  }
  assert.throws(() => checksOf({ ...bugs, dir: root, skill: '.' }, { id: 'none' } as Case));
});

test("reading a held-out case's runs is refused", () => {
  const held = bugs.cases.find((c) => c.held)!.id;
  const r = spawnSync(process.execPath, [join(TOOL, 'run.ts'), 'waste', '--set', SET, '--out', root, '--version', 'orig-a', '--case', held], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /held out/);
});

/** Rows of `version`, a run per quality given, for each case. */
const of = (version: string, cases: Record<string, number[]>, o: Partial<Row> = {}): Row[] => Object.entries(cases).flatMap(([id, qs]) => qs.map((quality, i) => ({ version, case: id, held: true, run: i + 1, pass: quality === 1, quality, broke: 0, judge: 8, cost: 0.5 + i / 100, calls: 20, minutes: 2, ...o })));
const some = (qs: number[]) => Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((k) => [k, qs]));

test('the verdict: a real rise is better though dearer, a fall is worse though cheaper', () => {
  const orig = [...of('orig-a', some([0.5, 0.5, 0.75])), ...of('orig-b', some([0.5, 0.75, 0.5]))];
  const say = (cand: Row[]) => decide([...orig, ...cand], 'orig-a', 'orig-b', 'new').verdict;
  assert.equal(say(of('new', some([1, 1, 1]), { cost: 2 })), 'better');
  assert.equal(say(of('new', some([0.25, 0.25, 0.25]), { cost: 0.1 })), 'worse');
  assert.equal(say(of('new', some([0.5, 0.5, 0.75]), { cost: 0.1 })), 'as good and cheaper');
  assert.equal(say(of('new', some([0.5, 0.5, 0.75]))), "can't tell");
  assert.equal(say(of('new', some([1, 1, 1]), { broke: 1 })), 'worse', 'more broken old tests lose whatever else rose');
  assert.equal(say(of('new', some([1, 1, 1]), { judge: 5 })), 'worse', 'a judge far below loses');
  assert.equal(say(of('new', some([0.5, 0.5, 0.75]), { judge: 10 })), "can't tell", 'a judge alone wins nothing');
  assert.throws(() => say(of('new', some([1, 1]))), /uneven/);
});

test('one lucky case is not a rise, and the noise between the two original sets has to be passed', () => {
  const orig = [...of('orig-a', some([0.5, 1, 0.5])), ...of('orig-b', some([1, 0.5, 1]))];
  const lucky = of('new', { ...some([0.5, 1, 1]), a: [1, 1, 1] });
  assert.equal(decide([...orig, ...lucky], 'orig-a', 'orig-b', 'new').verdict, "can't tell");
});

test('training rows never reach the verdict', () => {
  const held = [...of('orig-a', some([0.5, 0.5])), ...of('orig-b', some([0.5, 0.5])), ...of('new', some([0.5, 0.5]))];
  const trained = of('new', { t: [1, 1, 1, 1] }, { held: false });
  assert.deepEqual(decide([...held, ...trained], 'orig-a', 'orig-b', 'new'), decide(held, 'orig-a', 'orig-b', 'new'));
});

test('shuffling: p is small for a clear gap, near 1 for none, and the same each time', () => {
  const low = of('x', some([0, 0, 0])),
    high = of('y', some([1, 1, 1]));
  const q = (r: Row) => r.quality;
  assert.ok(permutation(low, high, q) < 0.01);
  assert.equal(permutation(low, of('y', some([0, 0, 0])), q), 1);
  assert.equal(permutation(low, high, q), permutation(low, high, q));
});

test('the smallest gain that would show: none when the unchanged skill leaves nothing, some when it leaves room', () => {
  const all = [...of('orig-a', some([1, 1, 1])), ...of('orig-b', some([1, 1, 1]))];
  assert.deepEqual(smallestGain(all, 3, 20), { rise: null, most: 0 });
  const room = [...of('orig-a', some([0.5, 0.5, 0.5])), ...of('orig-b', some([0.5, 0.5, 0.5]))];
  const g = smallestGain(room, 3, 20);
  assert.equal(g.most, 0.5);
  assert.ok(g.rise !== null && g.rise > 0 && g.rise <= 0.5, String(g.rise));
});

test('what the loop adds over the one-shot copy is told only beyond the noise', () => {
  const orig = [...of('orig-a', some([0.5, 0.5, 0.5])), ...of('orig-b', some([0.5, 0.5, 0.5]))];
  const shot = of('one-shot', some([0.5, 0.5, 0.5]));
  assert.equal(added([...orig, ...shot, ...of('looped', some([1, 1, 1]))], 'orig-a', 'orig-b', 'one-shot', 'looped').told, true);
  assert.equal(added([...orig, ...shot, ...of('looped', { ...some([0.5, 0.5, 0.5]), a: [1, 0.5, 0.5] })], 'orig-a', 'orig-b', 'one-shot', 'looped').told, false);
});

test('a report reads the finished runs, leaves an unscored one out and names the checks missed', () => {
  const out = join(root, 'out');
  const c = bugs.cases.find((x) => x.held)!;
  const save = (version: string, run: number, files: Record<string, object>) => {
    const box = boxOf(out, { v: { name: version }, c, run });
    mkdirSync(box, { recursive: true });
    for (const [f, x] of Object.entries(files)) writeFileSync(join(box, f), JSON.stringify(x));
  };
  const meta = { cost: 0.4, minutes: 2, calls: 20, turns: 9, skillOpened: true };
  for (const v of ['orig-a', 'orig-b', 'new']) save(v, 1, { 'meta.json': meta, 'score.json': { pass: false, quality: 0.5, missed: ['fix: it'], of: 2, broke: [], ownTest: true, lines: 4 }, 'judge.json': { score: 6 } });
  save('new', 2, { 'meta.json': meta });
  const got = rows(bugs, out);
  assert.equal(got.length, 3);
  const text = report(bugs, got, ['orig-a', 'orig-b'], ['new']);
  assert.match(text, /Verdict on new: can't tell/);
  assert.ok(text.includes(`| ${c.id} | fix: it | new | 1 |`), text);
  assert.ok(!existsSync(join(out, 'boxes')));
});
