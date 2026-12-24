#!/usr/bin/env node
// The skill loop (#2928): run a skill on past cases, see where its runs fall short, run an improved copy on the same cases,
// and say by rules fixed beforehand (RULES.md) whether the copy is better, worse or no different. README.md beside this file.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { thrown } from '../../src/thrown.ts';
import { bookSpend } from '../prompt-evals/run.ts';
import { added, caseMean, decide, mean, type Row, sd, smallestGain } from './stats.ts';
import { changeOf, claudeCommand, cleanEnv, clone, copyTree, git, putFiles, readJson, REPO, runTests, sandbox, type Tests } from './work.ts';

/** One past bug: `base` is the code before its fix, `fix` the commit with the real fix, `test` the test file there whose helpers its hidden checks use. */
/** `unfair` names old tests a right fix may break, because they feed the code something the app never makes. */
export type Case = { id: string; minion: number; held: boolean; base: string; fix: string; test: string; report: string; unfair?: string[] };
/** `dir` is the folder the set's file is in. */
export type Set = { dir: string; skill: string; model: string; effort: string; why: string; prompt: string; cases: Case[] };
export type Version = { name: string; kit: string };
export type Call = { name: string; input: Record<string, unknown>; chars: number };
export type Meta = { cost: number; minutes: number; calls: number; turns: number; skillOpened: boolean; error?: string };
export type Score = { pass: boolean; quality: number; missed: string[]; of: number; broke: string[]; ownTest: boolean; lines: number };
export type Judged = { score: number; cause: string; sibling: string; why: string; cost: number };

const HELP = `node tools/skill-loop/run.ts <command> --set <cases.json> [--out <dir>]

  check                                       build each case and prove its hidden checks: red before the fix, green with it (no model)
  run --version <name>=<kit folder> ... [--runs 3] [--jobs 3] [--case <regex>] [--budget 4]
                                              run, score and judge; what is done already in --out is skipped
  rescore --case <regex>                      after a hidden check was fixed: score every run of those cases again (no model)
  waste --version <name>                      what the training runs missed and where their calls went (held-out cases are refused)
  report --orig <a>,<b> [--candidate <c>[,<d>]]     the tables and the verdict

--out defaults to $TMPDIR/skill-loop. The runs use this turn's own Claude login.`;

/** A stream-json file's tool calls and its result line. A cut-off last line is skipped. */
export function readStream(text: string): { calls: Call[]; result: Record<string, unknown> | null } {
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  let result: Record<string, unknown> | null = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let m: { type?: string; message?: { content?: unknown } };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.type === 'result') result = m as Record<string, unknown>;
    const parts = Array.isArray(m.message?.content) ? (m.message.content as Record<string, unknown>[]) : [];
    for (const p of parts) {
      if (m.type === 'assistant' && p.type === 'tool_use') {
        const call = { name: String(p.name), input: (p.input ?? {}) as Record<string, unknown>, chars: 0 };
        calls.push(call);
        byId.set(String(p.id), call);
      } else if (m.type === 'user' && p.type === 'tool_result') {
        const call = byId.get(String(p.tool_use_id));
        if (call) call.chars = typeof p.content === 'string' ? p.content.length : JSON.stringify(p.content ?? '').length;
      }
    }
  }
  return { calls, result };
}

export const opened = (calls: Call[], skill: string) =>
  calls.some(
    (c) =>
      c.name === 'Skill' &&
      String(c.input.skill ?? '')
        .split(':')
        .pop() === skill,
  );

/** One `claude` started by `cmd`, its stream in `file`. */
function stream(cmd: string, args: string[], input: string, file: string, ms: number, cwd?: string): Promise<{ text: string; err: string; ms: number }> {
  const t0 = Date.now();
  const fd = openSync(file, 'w');
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { env: cleanEnv(), cwd, stdio: ['pipe', fd, 'pipe'] });
    closeSync(fd);
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), ms);
    p.stderr!.on('data', (d) => (err += d));
    p.on('error', fail);
    p.on('close', () => {
      clearTimeout(timer);
      done({ text: readFileSync(file, 'utf8'), err, ms: Date.now() - t0 });
    });
    p.stdin!.on('error', () => {}); // it ended before reading: its result line says why
    p.stdin!.end(input);
  });
}

const testFiles = (c: Case) => git(REPO, 'diff', '--name-only', c.base, c.fix, '--', 'test/').split('\n').filter(Boolean);
const runnable = (files: string[]) => files.filter((f) => /\.test\.[cm]?[jt]s$/.test(f));
const at = (c: Case, sha: string) => (f: string) => git(REPO, 'ls-tree', '--name-only', sha, '--', f) !== '';

/** A case's hidden checks: `<set>/<id>.test.txt` beside the set, run after the real fix's own test file so they can use its helpers. */
export function checksOf(set: Set, c: Case): { text: string; names: string[] } {
  const text = readFileSync(join(set.dir, set.skill, `${c.id}.test.txt`), 'utf8');
  // A loop's `${role}` names come out of the run itself.
  const names = [...text.matchAll(/^ *test\((['"`])((?:fix|keep): .+?)\1, /gm)].map((m) => m[2]);
  if (!names.some((n) => n.startsWith('fix: '))) throw new Error(`${c.id}: no "fix: " check`);
  return { text, names };
}

const isCheck = (name: string) => /^(fix|keep): /.test(name);
/** Runs a case's hidden checks on `<box>/repo` as it is. */
function hidden(set: Set, c: Case, box: string): Tests {
  const file = `test/hidden-checks${c.test.slice(c.test.lastIndexOf('.test.'))}`;
  writeFileSync(join(box, 'repo', file), `${git(REPO, 'show', `${c.fix}:${c.test}`)}\n${checksOf(set, c).text}`);
  // By the prefix, not each whole name: one run, and a looped test's names need no list.
  const t = runTests(box, [file], '^(fix|keep): ');
  rmSync(join(box, 'repo', file));
  return { ok: t.ok.filter(isCheck), bad: t.bad.filter(isCheck) };
}

export type Baseline = { checks: string[]; keep: string[] };
/** What a run is scored on: the hidden checks, and the old tests that pass before the fix and with it. Proves each check. Kept in --out. */
export function baseline(set: Set, c: Case, out: string): Baseline {
  const file = join(out, 'baseline', `${c.id}.json`);
  const had = readJson<Baseline>(file);
  if (had) return had;
  const files = testFiles(c),
    old = runnable(files).filter(at(c, c.base));
  const box = join(out, 'boxes', `baseline-${c.id}`);
  const tree = (sha: string) => copyTree(clone(c, out, sha), join(box, 'repo'));
  tree(c.base);
  const before = runTests(box, old),
    red = hidden(set, c, box);
  tree(c.fix);
  const green = hidden(set, c, box);
  putFiles(box, files, c.base);
  const after = runTests(box, old);
  rmSync(box, { recursive: true, force: true });
  if (green.bad.length || green.ok.length < checksOf(set, c).names.length) throw new Error(`${c.id}: with the real fix, ${green.bad.join('; ') || 'some checks never ran'}: a check it fails says nothing`);
  for (const n of green.ok) if (!(n.startsWith('fix: ') ? red.bad : red.ok).includes(n)) throw new Error(`${c.id}: "${n}" is ${n.startsWith('fix: ') ? 'not red' : 'red'} before the fix`);
  const made = { checks: green.ok, keep: before.ok.filter((n) => after.ok.includes(n) && !c.unfair?.includes(n)) };
  mkdirSync(join(out, 'baseline'), { recursive: true });
  writeFileSync(file, JSON.stringify(made));
  return made;
}

/** What the hidden checks and the old tests say of a run's tree: quality is the share of checks it passes, 0 when it broke an old test. */
export function verdictOf(b: Baseline, seen: Tests, old: Tests): Pick<Score, 'pass' | 'quality' | 'missed' | 'broke'> {
  const missed = b.checks.filter((n) => !seen.ok.includes(n));
  const broke = b.keep.filter((n) => !old.ok.includes(n));
  return { pass: !missed.length && !broke.length, quality: broke.length ? 0 : 1 - missed.length / b.checks.length, missed, broke };
}

function score(set: Set, c: Case, box: string, out: string): Score {
  const files = testFiles(c),
    old = runnable(files).filter(at(c, c.base));
  const repo = join(box, 'repo');
  const diff = changeOf(repo, c.base);
  writeFileSync(join(box, 'change.diff'), diff);
  const stat = git(repo, 'diff', '--cached', '--numstat', c.base, '--', '.', ':!node_modules', ':!test');
  const lines = stat
    .split('\n')
    .filter(Boolean)
    .reduce(
      (n, l) =>
        n +
        l
          .split('\t')
          .slice(0, 2)
          .reduce((a, x) => a + (Number(x) || 0), 0),
      0,
    );
  const b = baseline(set, c, out),
    seen = hidden(set, c, box);
  putFiles(box, files, c.base);
  return { ...verdictOf(b, seen, runTests(box, old)), of: b.checks.length, ownTest: /^\+\+\+ b\/test\//m.test(diff), lines };
}

const JUDGE = `You judge one bug fix. You get the bug report, the fix that shipped for it, and the fix to judge. Judge what the fix does, not how it reads or how long it is, and don't reward being like the shipped one: another way to the same behaviour is as good.

Score 0 to 10:
- 10: the reported bug is gone at its cause, every other place with the same mistake that the shipped fix covers is fixed too, nothing else changed, and a new test would go red without it.
- 7: the reported bug is gone at its cause, but one of those is missing (a sibling, the test) or something needless was changed.
- 4: the symptom is gone in the reported case only, or the fix would do harm somewhere else.
- 0: the bug is still there, or nothing was changed.

Answer with one JSON object and nothing else: {"score": <0-10>, "cause": "fixed" | "symptom only" | "not fixed", "sibling": "fixed" | "missed" | "none to fix", "why": "<one sentence>"}`;

/** The judge's JSON out of its reply; null when it isn't one. */
export function readJudge(text: string): Omit<Judged, 'cost'> | null {
  try {
    const j = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? '') as Record<string, unknown>;
    const n = Number(j.score);
    return typeof j.score === 'number' && n >= 0 && n <= 10 ? { score: n, cause: String(j.cause ?? ''), sibling: String(j.sibling ?? ''), why: String(j.why ?? '') } : null;
  } catch {
    return null;
  }
}

async function judge(c: Case, box: string, model: string, spend: (usd: number) => void): Promise<Judged> {
  const real = git(REPO, 'diff', c.base, c.fix, '--', '.', ':!docs', ':!README.md');
  const input = `# Bug report\n\n${c.report}\n\n# The fix that shipped\n\n\`\`\`diff\n${real}\n\`\`\`\n\n# The fix to judge\n\n\`\`\`diff\n${readFileSync(join(box, 'change.diff'), 'utf8').slice(0, 60_000).trim() || '(no change)'}\n\`\`\`\n`;
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--effort', 'medium', '--tools', '', '--system-prompt', JUDGE, '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence'];
  // From its box's tmp, so no CLAUDE.md of a repo is read.
  const r = await stream('claude', args, input, join(box, 'judge.jsonl'), 5 * 60_000, join(box, 'tmp'));
  const { result } = readStream(r.text);
  spend(Number(result?.total_cost_usd ?? 0));
  const said = result && !result.is_error ? readJudge(String(result.result ?? '')) : null;
  if (!said) throw new Error(`the judge gave no score: ${String(result?.result ?? r.err).slice(0, 200)}`);
  return { ...said, cost: Number(result?.total_cost_usd ?? 0) };
}

type Todo = { c: Case; v: Version; run: number };
export const boxOf = (out: string, t: { v: { name: string }; c: { id: string }; run: number }) => join(out, 'runs', t.v.name, `${t.c.id}-${t.run}`);

/** The numbers of a case's finished runs on a version; one lost to a usage limit leaves a gap. */
export const runsOf = (out: string, version: string, id: string) => {
  const dir = join(out, 'runs', version);
  return (existsSync(dir) ? readdirSync(dir) : []).flatMap((d) => (d.replace(/-\d+$/, '') === id && existsSync(join(dir, d, 'meta.json')) ? [Number(d.slice(id.length + 1))] : [])).sort((a, b) => a - b);
};

/** Every run, versions side by side: run 1 of each case on each version, then run 2. The box's load falls on all alike. */
export function order(cases: Case[], versions: Version[], runs: number): Todo[] {
  return Array.from({ length: runs }, (_, i) => i + 1).flatMap((run) => cases.flatMap((c) => versions.map((v) => ({ c, v, run }))));
}

/** A finished run (its result came back, or a cap of ours cut it) rather than a usage limit or a login that failed. */
export function finished(result: Record<string, unknown> | null, timedOut: boolean): string | null {
  if (timedOut) return 'time cap';
  if (!result) return null;
  if (/^error_max_(turns|budget_usd)$/.test(String(result.subtype))) return String(result.subtype);
  return result.is_error ? null : '';
}

const TIME_CAP = 40 * 60_000;
/** One run, from wherever it was left. `spend` hears each cost as it falls, so a step that fails later loses none. With no `judge` it isn't judged. */
async function one(t: Todo, set: Set, out: string, o: { budget: number; judge: string }, spend: (usd: number) => void = () => {}) {
  const box = boxOf(out, t);
  const name = `${t.v.name} ${t.c.id} ${t.run}`;
  if (!existsSync(join(box, 'meta.json'))) {
    rmSync(box, { recursive: true, force: true });
    mkdirSync(box, { recursive: true });
    copyTree(clone(t.c, out), join(box, 'repo'));
    const prompt = set.prompt.replace('{report}', () => t.c.report);
    const cmd = [...sandbox(box, { kit: t.v.kit, net: true }), ...claudeCommand({ model: set.model, effort: set.effort, budget: o.budget })];
    const r = await stream('bwrap', cmd, prompt, join(box, 'stream.jsonl'), TIME_CAP);
    const { calls, result } = readStream(r.text);
    const late = r.ms >= TIME_CAP;
    const end = finished(result, late);
    // A run cut at the time cap never says its cost: taken as its whole budget, so it can't look cheap.
    const cost = Number(result?.total_cost_usd ?? (late ? o.budget : 0));
    spend(cost);
    if (end === null) {
      console.log(
        `${name}: no result, run again to retry: ${String(result?.result ?? r.err)
          .trim()
          .slice(-300)}`,
      );
      return;
    }
    writeFileSync(join(box, 'reply.md'), String(result?.result ?? ''));
    const meta: Meta = { cost, minutes: r.ms / 60_000, calls: calls.length, turns: Number(result?.num_turns ?? 0), skillOpened: opened(calls, set.skill), ...(end ? { error: end } : {}) };
    writeFileSync(join(box, 'meta.json'), JSON.stringify(meta));
  }
  if (!existsSync(join(box, 'score.json'))) {
    // Scored again, or a scoring that was cut off: the tree is gone or holds our checks, so it is made again from the
    // base and what the run changed.
    const diff = join(box, 'change.diff');
    if (existsSync(diff)) {
      copyTree(clone(t.c, out), join(box, 'repo'));
      if (readFileSync(diff, 'utf8').trim()) git(join(box, 'repo'), 'apply', '--whitespace=nowarn', diff);
    }
    writeFileSync(join(box, 'score.json'), JSON.stringify(score(set, t.c, box, out)));
  }
  if (o.judge && !existsSync(join(box, 'judge.json'))) {
    const j = await judge(t.c, box, o.judge, spend);
    writeFileSync(join(box, 'judge.json'), JSON.stringify(j));
  }
  // The tree is big and change.diff holds what the run did.
  rmSync(join(box, 'repo'), { recursive: true, force: true });
  const m = readJson<Meta>(join(box, 'meta.json'))!,
    s = readJson<Score>(join(box, 'score.json'))!,
    j = readJson<Judged>(join(box, 'judge.json'));
  console.log(`${name}: ${s.pass ? 'pass' : 'FAIL'} ${s.of - s.missed.length}/${s.of}${s.broke.length ? ` broke ${s.broke.length}` : ''}, judge ${j?.score ?? 'none'}, $${m.cost.toFixed(2)}, ${m.calls} calls, ${m.minutes.toFixed(1)} min${m.skillOpened ? '' : ', SKILL NOT OPENED'}${m.error ? `, ${m.error}` : ''}`);
}

/** Every finished run in --out. */
export function rows(set: Set, out: string): (Row & { missed: string[]; opened: boolean; own: boolean; lines: number })[] {
  const dir = join(out, 'runs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((version) =>
    readdirSync(join(dir, version)).flatMap((d) => {
      const [, id, run] = /^(.+)-(\d+)$/.exec(d) ?? [];
      const c = set.cases.find((x) => x.id === id);
      const m = readJson<Meta>(join(dir, version, d, 'meta.json')),
        s = readJson<Score>(join(dir, version, d, 'score.json')),
        j = readJson<Judged>(join(dir, version, d, 'judge.json'));
      if (!c || !m || !s) return [];
      return [{ version, case: id, held: c.held, run: Number(run), pass: s.pass, quality: s.quality, missed: s.missed, broke: s.broke.length, judge: j?.score ?? null, cost: m.cost, calls: m.calls, minutes: m.minutes, opened: m.skillOpened, own: s.ownTest, lines: s.lines }];
    }),
  );
}

const pm = (xs: number[], n = 1) => `${mean(xs).toFixed(n)} ± ${sd(xs).toFixed(n)}`;
export function report(set: Set, all: ReturnType<typeof rows>, orig: string[], cands: string[] = []): string {
  const versions = [...orig, ...[...new Set(all.map((r) => r.version))].filter((v) => !orig.includes(v))];
  const table = (rs: typeof all) =>
    `| Version | Runs | Checks passed | Passed all | Broke a test | Wrote a test | Judge | Cost $ | Calls | Minutes |\n|---|---|---|---|---|---|---|---|---|---|\n${versions
      .map((v) => [v, rs.filter((r) => r.version === v)] as const)
      .filter(([, x]) => x.length)
      .map(
        ([v, x]) =>
          `| ${v} | ${x.length} | ${(caseMean(x, (r) => r.quality) * 100).toFixed(1)}% | ${x.filter((r) => r.pass).length} | ${x.filter((r) => r.broke).length} | ${x.filter((r) => r.own).length} | ${pm(x.flatMap((r) => (r.judge === null ? [] : [r.judge])))} | ${pm(
            x.map((r) => r.cost),
            2,
          )} | ${pm(
            x.map((r) => r.calls),
            0,
          )} | ${pm(x.map((r) => r.minutes))} |`,
      )
      .join('\n')}`;
  const cell = (id: string, v: string) => {
    const x = all.filter((r) => r.case === id && r.version === v);
    return x.length ? `${Math.round(mean(x.map((r) => r.quality)) * 100)}%, ${x.filter((r) => r.pass).length}/${x.length}, $${mean(x.map((r) => r.cost)).toFixed(2)}, judge ${mean(x.flatMap((r) => (r.judge === null ? [] : [r.judge]))).toFixed(1)}` : '';
  };
  const parts = [
    `# ${set.skill}, ${set.model} at ${set.effort} effort\n\nMean ± standard deviation over runs.`,
    `## Held-out cases\n\n${table(all.filter((r) => r.held))}`,
    `## Training cases\n\n${table(all.filter((r) => !r.held))}`,
    `## By case (checks passed, runs that passed all, mean cost, mean judge)\n\n| Case | ${versions.join(' | ')} |\n|---|${versions.map(() => '---|').join('')}\n${set.cases.map((c) => `| ${c.id}${c.held ? ' (held out)' : ''} | ${versions.map((v) => cell(c.id, v)).join(' | ')} |`).join('\n')}`,
  ];
  const unopened = all.filter((r) => !r.opened);
  if (unopened.length) parts.push(`${unopened.length} runs never opened the skill: ${unopened.map((r) => `${r.version} ${r.case}-${r.run}`).join(', ')}.`);
  const missed = new Map<string, number>();
  for (const x of all) for (const m of x.missed) missed.set(`| ${x.case} | ${m} | ${x.version} |`, (missed.get(`| ${x.case} | ${m} | ${x.version} |`) ?? 0) + 1);
  if (missed.size)
    parts.push(
      `## Checks missed\n\n| Case | Check | Version | Runs |\n|---|---|---|---|\n${[...missed]
        .sort()
        .map(([k, n]) => `${k} ${n} |`)
        .join('\n')}`,
    );
  for (const cand of cands) {
    const v = decide(all, orig[0], orig[1], cand);
    parts.push(`## Verdict on ${cand}: ${v.verdict}\n\n${v.why.map((w) => `- ${w}`).join('\n')}`);
  }
  if (cands.length === 2) {
    const d = added(all, orig[0], orig[1], cands[0], cands[1]);
    parts.push(`${cands[1]} over ${cands[0]}: ${(d.rise * 100).toFixed(1)} points of checks passed, p = ${d.p.toFixed(3)}: ${d.told ? 'beyond the noise' : "can't tell"}.`);
  }
  const base = all.filter((r) => r.held && orig.includes(r.version));
  if (orig.length === 2 && base.length) {
    const g = smallestGain(base, base.length / 2 / new Set(base.map((r) => r.case)).size);
    parts.push(`The unchanged skill leaves ${(g.most * 100).toFixed(1)} points of checks to win. The smallest rise this many runs would call better 8 times in 10: ${g.rise === null ? 'none, not even all of it' : `${(g.rise * 100).toFixed(1)} points`}.`);
  }
  return `${parts.join('\n\n')}\n`;
}

const brief = (c: Call) =>
  String(c.input.command ?? c.input.file_path ?? c.input.pattern ?? c.input.skill ?? '')
    .replace(/\s+/g, ' ')
    .slice(0, 150);
/** Where one run's calls went: each in order with its output's size, then the ones done twice. */
export function wasteOf(calls: Call[]): string {
  const seen = new Map<string, number>();
  for (const c of calls) if (brief(c)) seen.set(`${c.name} ${brief(c)}`, (seen.get(`${c.name} ${brief(c)}`) ?? 0) + 1);
  const twice = [...seen].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
  return `${calls.map((c, i) => `${String(i + 1).padStart(3)} ${c.name} ${brief(c)} (${c.chars})`).join('\n')}\n${twice.length ? `done more than once: ${twice.map(([k, n]) => `${n}x ${k}`).join('; ')}\n` : ''}`;
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
  const all = (k: string) => argv.flatMap((a, i) => (a === k ? [argv[i + 1]] : []));
  const cmd = argv[0];
  if (!['check', 'run', 'rescore', 'waste', 'report'].includes(cmd) || !arg('--set')) {
    console.log(HELP);
    process.exit(cmd === '--help' ? 0 : 2);
  }
  const file = resolve(arg('--set')!);
  const set = { ...(JSON.parse(readFileSync(file, 'utf8')) as Set), dir: dirname(file) };
  const out = resolve(arg('--out') ?? join(tmpdir(), 'skill-loop'));
  const cases = set.cases.filter((c) => new RegExp(arg('--case') ?? '').test(c.id));
  if (cmd === 'check') {
    for (const c of cases) {
      const b = baseline(set, c, out);
      console.log(`${c.id}${c.held ? ' (held out)' : ''}: ${b.checks.length} hidden checks hold (${b.checks.filter((n) => n.startsWith('fix: ')).length} red before the fix, all green with it); ${b.keep.length} other tests to keep`);
    }
  } else if (cmd === 'run') {
    const versions = all('--version').map((s) => {
      const [name, ...kit] = s.split('=');
      const v = { name, kit: resolve(kit.join('=')) };
      if (!/^[\w.-]+$/.test(name) || !existsSync(join(v.kit, 'skills', set.skill, 'SKILL.md'))) throw new Error(`--version ${s}: a name, then a kit folder with skills/${set.skill}/SKILL.md`);
      return v;
    });
    if (!versions.length) throw new Error('run needs a --version <name>=<kit folder>');
    for (const c of cases) baseline(set, c, out);
    const todo = order(cases, versions, Number(arg('--runs') ?? 3));
    let spent = 0,
      failed = 0;
    const worker = async () => {
      for (let t = todo.shift(); t; t = todo.shift())
        try {
          await one(t, set, out, { budget: Number(arg('--budget') ?? 4), judge: arg('--judge') ?? 'claude-opus-5-6' }, (usd) => (spent += usd));
        } catch (err) {
          failed++;
          console.log(`${t.v.name} ${t.c.id} ${t.run}: ${thrown(err).message}`);
        }
    };
    await Promise.all(Array.from({ length: Number(arg('--jobs') ?? 3) }, worker));
    if (spent) await bookSpend(spent);
    console.log(`spent $${spent.toFixed(2)}${failed ? `; ${failed} runs unfinished, run again to retry` : ''}`);
    if (failed) process.exitCode = 1;
  } else if (cmd === 'rescore') {
    if (!arg('--case')) throw new Error('rescore needs --case <regex>');
    for (const c of cases) {
      rmSync(join(out, 'baseline', `${c.id}.json`), { force: true });
      baseline(set, c, out);
      for (const v of readdirSync(join(out, 'runs')).map((name) => ({ name, kit: '' })))
        for (const run of runsOf(out, v.name, c.id)) {
          rmSync(join(boxOf(out, { v, c, run }), 'score.json'), { force: true });
          await one({ c, v, run }, set, out, { budget: 0, judge: '' });
        }
    }
  } else if (cmd === 'waste') {
    const version = arg('--version') ?? '';
    const held = cases.filter((c) => c.held);
    if (arg('--case') && held.length) throw new Error(`${held.map((c) => c.id).join(', ')}: held out, so nobody reads its runs before the verdict (RULES.md)`);
    for (const c of cases.filter((c) => !c.held))
      for (const run of runsOf(out, version, c.id)) {
        const box = boxOf(out, { v: { name: version }, c, run });
        const s = readJson<Score>(join(box, 'score.json'));
        console.log(`## ${c.id}-${run}${s ? `: ${s.pass ? 'pass' : `missed ${[...s.missed, ...s.broke].join('; ')}`}` : ''}\n${wasteOf(readStream(readFileSync(join(box, 'stream.jsonl'), 'utf8')).calls)}`);
      }
  } else {
    const orig = (arg('--orig') ?? '').split(',').filter(Boolean);
    const cands = (arg('--candidate') ?? '').split(',').filter(Boolean);
    if (cands.length && orig.length !== 2) throw new Error('--orig takes the two sets of the unchanged skill: --orig orig-a,orig-b');
    console.log(report(set, rows(set, out), orig, cands));
  }
}

if (import.meta.main)
  main().catch((err) => {
    console.error(thrown(err).message);
    process.exit(1);
  });
