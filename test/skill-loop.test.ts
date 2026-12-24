// The skill loop (tools/skill-loop, #2928): reading a run, scoring it, resuming, and the verdict's arithmetic. No model runs here.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { boxOf, checksOf, finished, legible, opened, order, readJudge, readKey, readStream, report, rows, proofOf, runsOf, sure, type Bug, type Case, type Set as CaseSet, verdictOf } from '../tools/skill-loop/run.ts';
import { added, decide, permutation, type Row, smallestGain } from '../tools/skill-loop/stats.ts';
import { changeOf, claudeCommand, cleanEnv, sandbox } from '../tools/skill-loop/work.ts';

const root = mkdtempSync(join(tmpdir(), 'skill-loop-'));
after(() => rmSync(root, { recursive: true, force: true }));
// GitHub's runners have no claude, and the sandbox binds the one on PATH.
mkdirSync(join(root, 'bin'));
writeFileSync(join(root, 'bin', 'claude'), '');
chmodSync(join(root, 'bin', 'claude'), 0o755);
process.env.PATH = `${join(root, 'bin')}:${process.env.PATH}`;
// Nor a ~/.claude, and a test has no business in a real one.
process.env.CLAUDE_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.CLAUDE_CONFIG_DIR);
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

test('a run that ended, woke and ended again: its words, minutes and turns add up, its cost already does', () => {
  const end = (result: string, duration_ms: number, total_cost_usd: number) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, duration_ms, total_cost_usd, num_turns: 2 });
  const { result } = readStream([end('The answer.', 60_000, 0.4), end('The tests ended green.', 6_000, 0.5)].join('\n'));
  assert.deepEqual([result?.result, result?.duration_ms, result?.total_cost_usd, result?.num_turns], ['The answer.\n\nThe tests ended green.', 66_000, 0.5, 4]);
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

test('a red counts only when it is red twice, and a green is not run again', async () => {
  const runs = [
    { ok: ['a'], bad: ['b', 'c'] },
    { ok: ['a', 'b'], bad: ['c'] },
  ];
  assert.deepEqual(await sure(['a', 'b', 'c'], async () => runs.shift()!), { ok: ['a', 'b'], bad: ['c'] });
  let n = 0;
  await sure(['a'], async () => ({ ok: ['a'], bad: [`${n++}`] }));
  assert.equal(n, 1);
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
    assert.ok(c.fix !== undefined);
    assert.ok(checksOf(bugs, c).names.length >= 3, c.id);
    assert.match(`${c.base} ${c.fix}`, /^[0-9a-f]{9} [0-9a-f]{9}$/, c.id);
    assert.ok(!c.report.includes(c.fix) && !/hidden/i.test(c.report), c.id);
  }
  assert.throws(() => checksOf({ ...bugs, dir: root, skill: '.' }, { id: 'none' } as Bug));
});

test("reading a held-out case's runs is refused", () => {
  const held = bugs.cases.find((c) => c.held)!.id;
  const r = spawnSync(process.execPath, [join(TOOL, 'run.ts'), 'waste', '--set', SET, '--out', root, '--version', 'orig-a', '--case', held], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /held out/);
});

/** Rows of `version`, a run per quality given, for each case. */
const of = (version: string, cases: Record<string, number[]>, o: Partial<Row> = {}): Row[] => Object.entries(cases).flatMap(([id, qs]) => qs.map((quality, i) => ({ version, case: id, held: true, run: i + 1, pass: quality === 1, quality, broke: 0, judge: 8, cost: 0.5 + i / 100, calls: 20, minutes: 2, ...o })));
const six = ['a', 'b', 'c', 'd', 'e', 'f'];
const some = (qs: number[]) => Object.fromEntries(six.map((k) => [k, qs]));

test('the verdict: a real rise is better though dearer, a fall is worse though cheaper', () => {
  const orig = [...of('orig-a', some([0.5, 0.5, 0.75])), ...of('orig-b', some([0.5, 0.75, 0.5]))];
  const say = (cand: Row[]) => decide([...orig, ...cand], 'orig-a', 'orig-b', 'new', six).verdict;
  assert.equal(say(of('new', some([1, 1, 1]), { cost: 2 })), 'better');
  assert.equal(say(of('new', some([0.25, 0.25, 0.25]), { cost: 0.1 })), 'worse');
  assert.equal(say(of('new', some([0.5, 0.5, 0.75]), { cost: 0.1 })), 'as good and cheaper');
  assert.equal(say(of('new', some([0.5, 0.5, 0.75]))), "can't tell");
  assert.equal(say(of('new', some([1, 1, 1]), { broke: 1 })), 'worse', 'more broken old tests lose whatever else rose');
  assert.equal(say(of('new', some([1, 1, 1]), { judge: 5 })), 'worse', 'a judge far below loses');
  assert.equal(say(of('new', some([0.5, 0.5, 0.75]), { judge: 10 })), "can't tell", 'a judge alone wins nothing');
  assert.throws(() => say(of('new', some([1, 1]))), /uneven/);
  assert.throws(() => say(of('new', some([1, 1, 1]), { judge: null })), /no judge's score on new a-1/, 'a missing judge is not a good one');
  assert.throws(() => decide([...orig, ...of('new', some([1, 1, 1]))], 'orig-a', 'orig-b', 'new', [...six, 'g']), /no held-out run on g/);
});

test('one lucky case is not a rise, and the noise between the two original sets has to be passed', () => {
  const orig = [...of('orig-a', some([0.5, 1, 0.5])), ...of('orig-b', some([1, 0.5, 1]))];
  const lucky = of('new', { ...some([0.5, 1, 1]), a: [1, 1, 1] });
  assert.equal(decide([...orig, ...lucky], 'orig-a', 'orig-b', 'new', six).verdict, "can't tell");
});

test('training rows never reach the verdict', () => {
  const held = [...of('orig-a', some([0.5, 0.5])), ...of('orig-b', some([0.5, 0.5])), ...of('new', some([0.5, 0.5]))];
  const trained = of('new', { t: [1, 1, 1, 1] }, { held: false });
  assert.deepEqual(decide([...held, ...trained], 'orig-a', 'orig-b', 'new', six), decide(held, 'orig-a', 'orig-b', 'new', six));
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
  save('screen', 1, { 'meta.json': meta, 'score.json': { pass: false, quality: 0, missed: ['fix: old'], of: 2, broke: [], ownTest: true, lines: 4 } });
  const text = report({ ...bugs, cases: [c] }, rows(bugs, out), ['orig-a', 'orig-b'], ['new']);
  assert.match(text, /Verdict on new: can't tell/);
  assert.doesNotMatch(text, /screen|fix: old/, 'only the versions named');
  assert.match(report(bugs, rows(bugs, out), ['orig-a', 'orig-b'], ['new']), /No verdict on new\n\nno held-out run on /);
  assert.ok(text.includes(`| ${c.id} | fix: it | new | 1 |`), text);
  assert.ok(!existsSync(join(out, 'boxes')));
});

test('an edited check, commit or unfair list is proved again', () => {
  const c = bugs.cases[0] as Bug;
  const name = proofOf(bugs, c, root);
  assert.equal(proofOf(bugs, { ...c }, root), name);
  for (const edit of [{ fix: c.base }, { unfair: ['x'] }]) assert.notEqual(proofOf(bugs, { ...c, ...edit }, root), name);
});

test('the judge reads the files, not a picture in front of them, and is told of a cut', () => {
  const diff = 'diff --git a/a.png b/a.png\nnew file mode 100644\nGIT binary patch\nliteral 9\nzcmabc\n\nliteral 0\nHcmV\n\ndiff --git a/b.md b/b.md\n+the answer\n';
  assert.equal(legible(diff), 'diff --git a/a.png b/a.png\nnew file mode 100644\n(a binary file)\ndiff --git a/b.md b/b.md\n+the answer');
  assert.match(legible('x'.repeat(200_005)), /x\n\(cut here: 5 more characters\)$/);
});

test('the key is marked line by line, or not at all', () => {
  assert.deepEqual(readKey('{"met": [true, false], "score": 5}', 2), [true, false]);
  for (const bad of ['', '{"met": [true]}', '{"met": [true, "no"]}', '{"met": "all"}']) assert.equal(readKey(bad, 2), null, bad);
});

test('a set gives its runs back a tool it needs, and the guard lets that one through', () => {
  const o = { model: 'm', effort: 'medium', budget: 4 };
  const off = (cmd: string[]) => cmd[cmd.indexOf('--disallowedTools') + 1];
  const matcher = (cmd: string[]) => new RegExp(JSON.parse(cmd[cmd.indexOf('--settings') + 1]).hooks.PreToolUse[0].matcher);
  assert.equal(off(claudeCommand(o)), 'Agent,Task,WebFetch,WebSearch');
  const web = claudeCommand({ ...o, allow: ['WebSearch', 'Agent'] });
  assert.equal(off(web), 'WebFetch');
  assert.deepEqual(
    ['WebSearch', 'Agent', 'Task', 'WebFetch', 'Bash', 'AgentX'].filter((t) => matcher(web).test(t)),
    ['WebFetch', 'Bash', 'AgentX'],
  );
});

test('asks end to end: scored by their key, a lost run fails the command, and running it again does only what is missing', () => {
  const dir = join(root, 'asks'),
    out = join(dir, 'out'),
    bin = join(dir, 'bin');
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: TOOL, encoding: 'utf8' }).stdout.trim();
  for (const d of [bin, join(dir, 'research', 'q.given'), join(dir, 'kit', 'skills', 'research')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, 'kit', 'skills', 'research', 'SKILL.md'), 'x');
  writeFileSync(join(dir, 'research', 'q.key.md'), '# Key\n\n- Says it costs $5.\n- Names the source.\n');
  const ask = { minion: 1, held: true, base: sha, report: 'What does it cost?' };
  writeFileSync(join(dir, 'research.json'), JSON.stringify({ skill: 'research', model: 'm', effort: 'medium', why: '', prompt: '{report}', cases: [{ id: 'q', ...ask }] }));
  // The run is `bwrap`, the judge `claude`; each writes down that it was called.
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\ncat > /dev/null\necho ${name} >> '${dir}/calls'\necho "$*" >> '${dir}/args'\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const says = (result: string, o = {}) => `cat <<'END'\n${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.25, num_turns: 1, ...o })}\nEND`;
  const go = (cmd = 'run') =>
    spawnSync(process.execPath, [join(TOOL, 'run.ts'), cmd, '--case', 'q', '--set', join(dir, 'research.json'), '--out', out, '--version', `new=${join(dir, 'kit')}`, '--runs', '2'], { env: { ...cleanEnv(), CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  fake('claude', says('{"met": [true, false], "score": 6, "why": "no source"}'));
  fake('bwrap', says("You've hit your limit", { is_error: true }));
  const lost = go();
  assert.equal(lost.status, 1, 'a run lost to a limit is not a finished one');
  assert.match(lost.stdout, /new q 1: no result, run again/);
  assert.match(lost.stdout, /2 runs unfinished/);
  fake('bwrap', says('It costs $5.'));
  const done = go();
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /new q 2: FAIL 1\/2, judge 6, \$0\.25/);
  assert.match(readFileSync(join(dir, 'args'), 'utf8'), /--ro-bind \S+q\.given \S+\/given/);
  assert.deepEqual(calls().sort(), ['bwrap', 'bwrap', 'bwrap', 'bwrap', 'claude', 'claude']);
  rmSync(join(out, 'runs', 'new', 'q-2', 'judge.json'));
  assert.match(go().stdout, /spent \$0\.25/);
  assert.equal(calls().length, 7, 'only the lost judging was done again');
  // Marked again after the key was fixed: one judging fails, the other still counts, and what was paid is said.
  fake('claude', `[ -e '${dir}/once' ] || { touch '${dir}/once'; echo '{"type":"result","is_error":true,"result":"limit","total_cost_usd":0.5}'; exit; }\n${says('{"met": [true, true], "score": 9, "why": ""}')}`);
  const again = go('rescore');
  assert.equal(again.status, 1);
  assert.match(again.stdout + again.stderr, /the judge gave no score: limit[\s\S]*the eval cost \$0\.75[\s\S]*1 runs have no score now/);
  assert.equal(go('rescore').status, 0);
  const got = rows(JSON.parse(readFileSync(join(dir, 'research.json'), 'utf8')) as CaseSet, out);
  assert.deepEqual(
    got.map((r) => [r.quality, r.missed]),
    [
      [1, []],
      [1, []],
    ],
  );
});

test('a --case that names none is refused, not a round that did nothing', () => {
  const r = spawnSync(process.execPath, [join(TOOL, 'run.ts'), 'check', '--set', SET, '--out', root, '--case', 'no-such'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no case of the set/);
});
