#!/usr/bin/env node
// base-check: runs a branch's new and changed tests against the base's code, and says which pass there. A test
// that passes without the change proves nothing about it (Cara, 2026-11-16: "Check the result"). Run from the
// branch's worktree, with the branch committed:
//   node base-check.ts [--base <ref>] [--cmd '<command with {file}>'] [--timeout <seconds>]
// It diffs HEAD against the merge-base with main (or origin/main, or --base), checks the base out into a scratch
// worktree under $TMPDIR, copies in HEAD's version of every changed test file (Rust: HEAD's trailing
// #[cfg(test)] module spliced onto the base's file), runs each changed test file once there, and reports each new
// or changed test case as:
//   PASSES ON BASE  a finding: fix the test, or say why it's fine (it says so when the case calls code in the test file)
//   red             failed on the base, or the file didn't load or build there (a new file that can't compile
//                   without the change counts as red)
//   skipped         not checked, and why: a stack it doesn't know (Lua and the like: every file in a test folder but helpers), a missing tool, a timeout, no changed case
//                   found in a changed file, a case the run's output never names (it may never have run: never
//                   read as a pass), a new Rust test module the base can't compile in. All files together stop
//                   within 540 s, or 1740 s when one is a Rust test (a cold crate build takes minutes): run it in the
//                   background. One file gets 300 s, a Rust test 900 s, unless --timeout says.
// Runners, picked per test file: node --test (the package.json test script's launcher and flags kept), vitest,
// cargo test (one crate's test target, a module under tests/<target>/ running that target, through citadel-heavy when it is on PATH, sharing the worktree's target/
// so only the repo's own crates rebuild, and they're cleaned after so the branch's next build is its own), pytest (the worktree's .venv when there is one; a module that resolves into the branch's checkout is skipped, not run),
// shell tests (tools/*-test.sh: run with bash, the exit status decides). --cmd overrides the
// runner with a shell command run through sh -c from the scratch tree's root ({file} is the file's absolute path there); its output is read with
// every parser (citadel-test's too, though it names failures only), and with none matching, a failing exit fails
// the whole file while a 0 passes no case. node --test runs with the package script's own flags: --test-force-exit
// only when the script has it, since it ends a file whose top-level await follows a test before its later tests exist.
// Exit: 0 nothing passes on the base, 1 something does, 2 a usage or setup error. Never the full suite.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Runner = 'node' | 'vitest' | 'cargo' | 'pytest' | 'sh' | 'cmd';
export type Result = { name: string; ok: boolean | 'skip' };
type Change = { status: string; path: string; old: string };
type Entry = { path: string; runner: Runner | null; why?: string; cases: string[] | null; spliced?: boolean; own?: string[]; builtOwner?: (reported: string) => string | null };
type Verdict = { kind: 'flag' | 'red' | 'skipped'; label: string; detail: string };

const BUDGET = 540; // seconds for all files together: ends inside a 600 s Bash call
const FILE = 300; // seconds for one file
// Rust: 19 in 20 one-crate cargo tests that built for over a minute were done in 740 s, their wait in line for a heavy slot
// included (548 on perigee, 2026-11-27 to 12-24). RUST_BUDGET fits two such crates and ends inside the 30 min a background Bash call gets.
const RUST_FILE = 900;
const RUST_BUDGET = 1740;
const CLEAN = 40; // of those, kept for cleanOwnCrates
const JS_TEST = /(?:\.(?:test|spec)|[-_]test)\.[cm]?[jt]sx?$/;
const JS_DASH_TEST = /[-_]test\.[cm]?[jt]sx?$/; // also names a helper (self-test.ts): a test file only where the package's test script runs it
const SH_TEST = /[-_]test\.sh$/; // a shell test; test-lib.sh could be a helper, so only the suffix
const PY_TEST = /(?:^test_.*|_test)\.py$/;
// A test file by its name in any language (math_test.rb, test_x.lua, FooTest.php), as against a helper or fixture.
const ANY_TEST = /^tests?[_.-]|[._-](?:tests?|spec)\.\w+$|Tests?\.\w+$/;
// A stack with no runner here. Its test folder can hold tests with plain names (tests/probe.lua), so every file there that
// isn't named as a helper is said to be unjudged.
const NO_RUNNER = /\.(?:lua|rb|php|ps1|pl|exs?|swift|dart|c|cc|cpp)$/;
const HELPER = /helper|util|common|support|fixture|stub|mock|stand-?in/i;
const OTHER_TEST: [RegExp, string][] = [
  [/\.cs$/, 'dotnet tests'],
  [/\.(?:kt|kts|java)$/, 'Gradle and JVM tests'],
  [/_test\.go$/, 'Go tests'],
];

/**
 * A path that belongs to the tests: a test file, or anything in a test folder (helpers, fixtures). A `-test.ts` name
 * alone isn't enough (self-test.ts is a helper): the package's test `script` has to run that folder or file, `rel` being
 * the path from the package's folder.
 */
export function isTestPath(p: string, script = '', rel = p): boolean {
  const parts = p.split('/');
  const name = parts.at(-1)!;
  if (parts.slice(0, -1).some((s) => ['test', 'tests', '__tests__', 'spec', 'testdata', 'fixtures'].includes(s))) return true;
  if (JS_DASH_TEST.test(name) && !/\.(?:test|spec)\./.test(name)) {
    const d = dirname(rel);
    return script
      .split(/\s+/)
      .map((a) => a.replace(/^['"]|['"]$/g, ''))
      .some((a) => a === rel || globs(rel, a) || (d !== '.' && (a.replace(/\/$/, '') === d || a.startsWith(d + '/'))));
  }
  return SH_TEST.test(name) || JS_TEST.test(name) || PY_TEST.test(name) || /(?:^|\/|_)tests?\.rs$/.test(p) || /_test\.go$/.test(name) || /Tests?\.cs$/.test(name);
}

/** Lines of a Rust file from its trailing `#[cfg(test)] mod … {` to the end, or null when its tests aren't that shape. */
export function rustTestTail(text: string): number | null {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^#\[cfg\(test\)\]\s*$/.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === '' || lines[j].startsWith('#['))) j++;
    if (!/^(?:pub(?:\([\w:]+\))?\s+)?mod\s+\w+\s*\{/.test(lines[j] ?? '')) continue;
    // Everything after must sit inside the module: only its closing brace starts at column 0.
    const rest = lines.slice(j + 1).filter((l) => l.trim() !== '' && !/^\s/.test(l) && !l.startsWith('//'));
    if (rest.length === 1 && /^\}\s*$/.test(rest[0])) return i;
  }
  return null;
}

/** The base's code with HEAD's trailing test module, or null when either file's tests aren't one trailing module. */
export function spliceRust(base: string, head: string): string | null {
  const h = rustTestTail(head);
  if (h === null) return null;
  const headTail = head.split('\n').slice(h).join('\n');
  if (!/^#\[cfg\(test\)\]/m.test(base)) return base.replace(/\n*$/, '\n\n') + headTail;
  const b = rustTestTail(base);
  if (b === null) return null;
  return base.split('\n').slice(0, b).join('\n') + '\n' + headTail;
}

const CASE_RE: Record<'js' | 'rs' | 'py', RegExp> = {
  js: /^[ \t]*(?:it|test|\w+\.test)(?:\.(?:only|skip|todo|concurrent|sequential|fails))*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gm,
  rs: /#\[(?:[\w:]+::)?test\]\s*(?:#\[[^\]]*\]\s*)*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/g,
  py: /^[ \t]*(?:async\s+)?def\s+(test\w*)\s*\(/gm,
};

function langOf(p: string): 'js' | 'rs' | 'py' | null {
  return /\.[cm]?[jt]sx?$/.test(p) ? 'js' : p.endsWith('.rs') ? 'rs' : p.endsWith('.py') ? 'py' : null;
}

const COMMENT = { js: /^\s*(?:\/\/|\/?\*)/, rs: /^\s*(?:\/\/|\/?\*)/, py: /^\s*#/ };
// Outside a string that can span lines: what may hold its quote without opening one, then the quote (a Rust raw string's hashes before it).
const OPENS = {
  js: /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\/\/.*|(?<=(?:^|[(,=:[!&|?{};>])\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/|(`)/g,
  rs: /'(?:\\.|[^'\\])'|\/\/.*|\br(?=#*")(#*)(")|(")/g,
  py: /'(?!'')(?:\\.|[^'\\])*'|"(?!"")(?:\\.|[^"\\])*"|#.*|("""|''')/g,
};

/** What closes the string still open at the end of a line, or null; `open` is what closes the one it starts in. */
function openAfter(line: string, open: string | null, lang: 'js' | 'rs' | 'py'): string | null {
  for (let i = 0; ; ) {
    if (open) {
      const at = line.indexOf(open, i);
      const esc = open.includes('#') ? -1 : line.indexOf('\\', i); // a raw string has no escapes
      if (at < 0) return open;
      if (esc >= 0 && esc < at) {
        i = esc + 2;
        continue;
      }
      i = at + open.length;
      open = null;
      continue;
    }
    const re = OPENS[lang];
    re.lastIndex = i;
    const m = re.exec(line);
    if (!m) return null;
    i = m.index + m[0].length;
    if (lang === 'rs') open = m[2] ? `"${m[1]}` : (m[3] ?? null);
    else open = m[1] ?? null;
  }
}

/**
 * Where a case that starts at `from` (its name read up to `named`) ends, by indentation: at the first line of code no deeper
 * than its own that isn't a closer. What follows it (the next case's comment, a helper) isn't its text.
 * A line inside a string that spans lines never ends it.
 */
function caseEnd(text: string, from: number, named: number, lang: 'js' | 'rs' | 'py'): number {
  const indentOf = (l: string) => l.length - l.trimStart().length;
  const own = indentOf(text.slice(text.lastIndexOf('\n', from) + 1).split('\n', 1)[0]);
  let at = named;
  let end = named;
  let open: string | null = null;
  for (;;) {
    const nl = text.indexOf('\n', at);
    const stop = nl < 0 ? text.length : nl;
    const line = text.slice(at, stop);
    if (at !== named && !open && line.trim()) {
      const indent = indentOf(line);
      if (!COMMENT[lang].test(line) && (indent < own || (indent === own && !/^\s*[{})\]]/.test(line)))) return end;
    }
    // A comment moves the end only once code of this case follows it.
    if (line.trim() && (open || !COMMENT[lang].test(line))) {
      end = stop;
      open = openAfter(line, open, lang);
    }
    if (nl < 0) return end;
    at = nl + 1;
  }
}

/** Each test case's name and its own text: a case nested in another (t.test) is left out of the outer one's. */
export function casesOf(text: string, lang: 'js' | 'rs' | 'py'): Map<string, string> {
  const re = new RegExp(CASE_RE[lang].source, CASE_RE[lang].flags);
  const hits = [...text.matchAll(re)].map((m) => ({ m, end: caseEnd(text, m.index, m.index + m[0].length, lang) }));
  const out = new Map<string, string>();
  hits.forEach(({ m, end }, k) => {
    const name = lang === 'js' ? m[2].replace(/\\(.)/g, '$1') : m[1];
    // Its attributes or decorators (a pytest.mark.parametrize's rows, say) are its own.
    const lead =
      lang === 'js'
        ? ''
        : text
            .slice(hits[k - 1]?.end ?? 0, m.index)
            .split(/\n[ \t]*\n/)
            .at(-1)!;
    const mark = lead.search(lang === 'py' ? /^[ \t]*@/m : /(?:^[ \t]*#\[.*\n)+[ \t]*$(?![^])/m);
    let body = mark < 0 ? '' : lead.slice(mark);
    let at = m.index;
    for (const inner of hits.slice(k + 1)) {
      if (inner.m.index >= end) break;
      if (inner.m.index < at) continue;
      const lines = text.slice(at, inner.m.index).trimEnd().split('\n');
      while (lines.length > 1 && (!lines.at(-1)!.trim() || COMMENT[lang].test(lines.at(-1)!))) lines.pop(); // the nested case's own comment
      body += lines.join('\n');
      at = inner.end;
    }
    body = (body + text.slice(at, Math.max(at, end))).trimEnd();
    out.set(name, (out.get(name) ?? '') + body);
  });
  return out;
}

/**
 * The cases that call a function the test file itself exports, in a file that imports none of the repo's code (the kit's
 * size budget is one). The base run gets that function with the file, so a pass there may say nothing: their finding says so.
 */
export function ownCodeCases(head: string): string[] {
  if (/^(?:import\s|\}\s*from\s|export\s[^\n=(]*\sfrom\s|(?:const|let)\s[^\n]*=\s*(?:await\s+)?(?:import|require)\s*\()[^\n'"`]*['"`]\.{1,2}\//m.test(head)) return [];
  const own = [...head.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?\s*|const\s+(?=\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)(?:\s*:[^=\n]+)?|\w+)\s*=>))(\w+)/gm)].map((m) => m[1]);
  if (!own.length) return [];
  const calls = new RegExp(`\\b(?:${own.join('|')})\\s*\\(`);
  return [...casesOf(head, 'js')].filter(([, body]) => calls.test(body)).map(([n]) => n);
}

/** The cases HEAD adds or changes against the base's version of the file (all of them for a new file). */
export function changedCases(base: string | null, head: string, lang: 'js' | 'rs' | 'py'): string[] {
  const before = base === null ? new Map<string, string>() : casesOf(base, lang);
  return [...casesOf(head, lang)].filter(([n, body]) => before.get(n) !== body).map(([n]) => n);
}

/** Per-case results from node --test's TAP, vitest's tap-flat, cargo test's and pytest -rA's output. */
export function parseResults(out: string, path?: string): Result[] {
  const res: Result[] = [];
  for (const line of out.split('\n')) {
    let m = /^\s*(not ok|ok) \d+ - (.*?)(?: # (SKIP|TODO)\b.*| # time=.*)?$/.exec(line);
    if (m) {
      res.push({ name: m[2].replace(/\\#/g, '#').replace(/\\\\/g, '\\'), ok: m[3] ? 'skip' : m[1] === 'ok' });
      continue;
    }
    m = /^test (\S+) \.\.\. (ok|FAILED|ignored)\b/.exec(line);
    if (m) {
      res.push({ name: m[1], ok: m[2] === 'ignored' ? 'skip' : m[2] === 'ok' });
      continue;
    }
    m = /^(PASSED|FAILED|ERROR|XPASS|XFAIL) (\S+::\S+)/.exec(line);
    if (m) {
      res.push({ name: m[2], ok: m[1] === 'XFAIL' ? 'skip' : m[1] === 'PASSED' || m[1] === 'XPASS' });
      continue;
    }
    // citadel-test's "✖ test/a.test.ts:12 › suite › case": it lists failures only, never a passing case.
    // With a path, another file's failure with the same name is not this file's.
    m = /^✖ (\S+?)(?::\d+)? › (.+)$/.exec(line);
    if (m && (!path || m[1] === path || m[1].endsWith('/' + path) || path.endsWith('/' + m[1]))) res.push({ name: m[2].split(' › ').join(' > '), ok: false });
  }
  return res;
}

/** Whether a reported name is this case: equal, or its last part (vitest's " > ", cargo's and pytest's "::"). */
export function matches(reported: string, name: string): boolean {
  const r = reported.replace(/\[.*\]$/, '');
  return r === name || r.endsWith(' > ' + name) || r.endsWith('::' + name);
}

/** A template's text between its `${…}` parts, unescaped; null when a nested backtick cut the name short. */
function fixedParts(raw: string): string[] | null {
  const parts = [''];
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (depth) depth += raw[i] === '{' ? 1 : raw[i] === '}' ? -1 : 0;
    else if (raw.startsWith('${', i)) {
      parts.push('');
      depth = 1;
      i++;
    } else parts[parts.length - 1] += raw[i] === '\\' ? (raw[++i] ?? '') : raw[i];
  }
  return depth ? null : parts;
}

/**
 * Which case with a built name (test(`off: ${n}`, …)) a reported name belongs to: a literal case that matches keeps it,
 * then the template with the most fixed text (a tie is nobody's). A template with no letter or digit of its own would match nearly any name: none.
 */
export function builtOwner(head: string): (reported: string) => string | null {
  const literals: string[] = [];
  const built: { name: string; re: RegExp; fixed: number }[] = [];
  for (const m of head.matchAll(CASE_RE.js)) {
    const name = m[2].replace(/\\(.)/g, '$1');
    const parts = m[1] === '`' ? fixedParts(m[2]) : [name];
    if (parts?.length === 1) literals.push(name);
    else if (parts && /[\p{L}\p{N}]/u.test(parts.join(''))) {
      const re = new RegExp(`(?:^| > )${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
      built.push({ name, re, fixed: parts.join('').length });
    }
  }
  built.sort((a, b) => b.fixed - a.fixed);
  return (reported) => {
    // matches() drops a trailing [...], which a literal name may really have.
    if (literals.some((l) => matches(reported, l) || reported === l || reported.endsWith(` > ${l}`))) return null;
    const [first, ...rest] = built.filter((b) => b.re.test(reported));
    return !first || rest.some((b) => b.fixed === first.fixed && b.name !== first.name) ? null : first.name;
  };
}

/** The line of a failed run that says why: a load or build error before any generic one. */
export function firstError(out: string): string {
  const lines = out.split('\n').map((l) => l.replace(/^#\s?/, '').trim());
  // The error's own line ("SyntaxError: …", "Error [ERR_MODULE_NOT_FOUND]: …", rustc's "error[E0425]: …"), then any.
  const pick = [/^(?:\w*Error(?: \[\w+\])?:|error\[E\d+\]|E\s+\w*Error\b)/, /Cannot find|does not provide|No module named|^error\b|\bError:/i];
  for (const re of pick) {
    const hit = lines.find((l) => re.test(l) && !/^(?:throw |at |error: 'test failed'|code: 'ERR_TEST_FAILURE')/.test(l));
    if (hit) return hit.slice(0, 200);
  }
  return (lines.filter((l) => l && !/^full output:/.test(l)).at(-1) ?? '').slice(0, 200);
}

/** One file's verdicts from its run on the base. */
export function judge(entry: Pick<Entry, 'path' | 'cases' | 'own' | 'builtOwner'> & { runner?: Runner | null }, run: { status: number | null; out: string; timedOut: boolean; parsed: boolean }): Verdict[] {
  const { path, cases } = entry;
  if (run.timedOut) return [{ kind: 'skipped', label: path, detail: 'timed out on the base' }];
  const results = run.parsed ? parseResults(run.out, path) : [];
  if (cases?.length === 0) return [{ kind: 'skipped', label: path, detail: "no new or changed case found, so this file's cases were not checked (they may come from a data file, or only shared setup or helpers changed): judge it by hand" }];
  if (cases === null) {
    if (run.status === 0 && run.parsed && results.length === 0) return [{ kind: 'skipped', label: path, detail: 'ran no tests on the base' }];
    return [run.status === 0 ? { kind: 'flag', label: path, detail: 'the whole file passed on the base' } : { kind: 'red', label: path, detail: firstError(run.out) }];
  }
  if (run.status === 0 && run.parsed && results.length === 0) return [{ kind: 'skipped', label: path, detail: 'ran no tests on the base' }];
  const n = `${cases.length} new or changed case${cases.length === 1 ? '' : 's'}`;
  // A --cmd whose output names no case: its exit status can fail the file, but a 0 passes no case it may never have run.
  if (!run.parsed) {
    if (run.status !== 0) return [{ kind: 'red', label: path, detail: `failed on the base, and its output names no case (${n}): ${firstError(run.out)}` }];
    return cases.map((name) => ({ kind: 'skipped', label: `${path} › ${name}`, detail: "the command passed, but its output names no case, so it can't be judged: leave out --cmd, or run it on the base by hand" }));
  }
  const isMine = (r: Result, name: string) => matches(r.name, name) || entry.builtOwner?.(r.name) === name;
  // A file that failed with nothing reported but its own load or build: it never ran them. One line, with the reason.
  const fileOnly = (r: Result) => r.ok === false && (r.name === '(the file itself)' || r.name.endsWith(basename(path)));
  if (run.status !== 0 && !cases.some((name) => results.some((r) => isMine(r, name))) && results.every(fileOnly)) {
    return [{ kind: 'red', label: path, detail: `didn't run on the base (${n}): ${firstError(run.out)}` }];
  }
  return cases.map((name): Verdict => {
    const mine = results.filter((r) => isMine(r, name));
    const label = `${path} › ${name}`;
    // Unnamed, it wasn't judged: node may have ended the file early, a filter or cfg may have left it out (#1724).
    if (mine.length === 0) {
      const why = entry.runner === 'cmd' ? ' (a runner that lists only failures, like citadel-test, never names a passing case: leave out --cmd)' : '';
      return { kind: 'skipped', label, detail: `not named in the run's output, so it can't be judged (it may never have run)${why}: run it on the base by hand` };
    }
    if (mine.some((r) => r.ok === false)) return { kind: 'red', label, detail: '' };
    if (mine.every((r) => r.ok === 'skip')) return { kind: 'skipped', label, detail: 'skipped or todo on the base' };
    const detail = entry.own?.includes(name) ? "it calls code in this test file, which the base run gets too: if that code is what changed, break it by hand and see the case go red; if the case checks the repo's files, it missed what the branch fixes" : '';
    return { kind: 'flag', label, detail };
  });
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
}

function show(root: string, rev: string, path: string): string | null {
  const r = spawnSync('git', ['show', `${rev}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
}

/** HEAD's bytes and file mode for one path, into the scratch tree (binary fixtures and executable helpers survive). */
function copyFromHead(root: string, tree: string, path: string): void {
  const r = spawnSync('git', ['show', `HEAD:${path}`], { cwd: root, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git show HEAD:${path}: ${String(r.stderr).trim()}`);
  writeFileSync(join(tree, path), r.stdout);
  const mode = spawnSync('git', ['ls-tree', '-z', 'HEAD', '--', path], { cwd: root, encoding: 'utf8' }).stdout.split(' ')[0];
  if (mode === '100755') chmodSync(join(tree, path), 0o755);
}

function nearest(root: string, from: string, names: string[]): string | null {
  for (let d = dirname(from); ; d = dirname(d)) {
    if (names.some((n) => existsSync(join(root, d, n)))) return d;
    if (d === '.' || d === '/' || d === '') return null;
  }
}

function onPath(cmd: string): string | null {
  const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** The node --test command the package's test script uses, for one file: its launcher and flags, our reporter. */
export function nodeCommand(script: string, file: string): string[] {
  const first = script.trim().split(/\s+/)[0] ?? '';
  const launcher = /--test\b/.test(script) && first && first !== 'node' && !first.includes('=') ? first : 'node';
  // --test-force-exit only as the script has it: it ends a file whose top-level await follows a test before its later tests exist (#1724).
  const flags = [...script.matchAll(/(?:^|\s)(--test-force-exit|--test-global-setup=\S+|--test-timeout=\d+|--experimental-[\w-]+(?:=\S+)?|--(?:import|require)(?:=|\s+)\S+)/g)].flatMap((m) => m[1].split(/\s+/));
  return [launcher, '--test', '--test-reporter=tap', ...flags.map((f) => f.replace(/^['"]|['"]$/g, '')), file];
}

const globs = (rel: string, a: string): boolean => {
  try {
    return matchesGlob(rel, a);
  } catch {
    return false;
  }
};

/** The test script of the package.json nearest above a path ('' when none), and the path from that package's folder. */
function pkgScript(root: string, path: string): string {
  const dir = nearest(root, path, ['package.json']);
  if (dir === null) return '';
  try {
    return JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).scripts?.test ?? '';
  } catch {
    return '';
  }
}
function pkgRel(root: string, path: string): string {
  return relative(nearest(root, path, ['package.json']) ?? '.', path);
}

/** PYTHONPATH for the base's tree: its folder (and src/), then what the caller had, minus entries inside the branch's checkout. */
export function pyPath(cwd: string, root: string, inherited: string | undefined, hasSrc: boolean): string {
  const keep = (inherited ?? '').split(':').filter((e) => e && e !== root && !e.startsWith(root + '/'));
  return [...(hasSrc ? [join(cwd, 'src')] : []), cwd, ...keep].join(':');
}

/** Modules whose probe line ("MOD name path") resolves inside the branch's checkout, not the base's tree. */
export function pyLeaks(out: string, root: string, tree: string): string[] {
  const inside = (p: string, d: string) => p === d || p.startsWith(d + '/');
  return out.split('\n').flatMap((l) => {
    const m = /^MOD (\S+) (\S+)$/.exec(l);
    return m && inside(m[2], root) && !inside(m[2], tree) ? [m[1]] : [];
  });
}

const PY_PROBE = `import sys, os, importlib.util
for d in sys.argv[1:]:
    if not os.path.isdir(d): continue
    for n in os.listdir(d):
        m = n[:-3] if n.endswith('.py') else n if os.path.isfile(os.path.join(d, n, '__init__.py')) else None
        if m and m.isidentifier() and not m.startswith('test'):
            s = importlib.util.find_spec(m)
            print('MOD', m, getattr(s, 'origin', None) or '-')
`;

function plan(root: string, base: string, changes: Change[], cmd: string | null): { entries: Entry[]; writes: Map<string, string | null> } {
  // A text value is the file's content (a spliced Rust file); null means HEAD's own bytes and mode.
  const entries: Entry[] = [];
  const writes = new Map<string, string | null>();
  for (const c of changes) {
    const head = show(root, 'HEAD', c.path);
    if (head === null) continue;
    const baseText = c.status === 'A' ? null : show(root, base, c.old);
    const lang = langOf(c.path);
    const inTests = isTestPath(c.path, pkgScript(root, c.path), pkgRel(root, c.path));
    // A Rust source file holding its own tests: only its test module comes from HEAD.
    if (!inTests && c.path.endsWith('.rs') && /^#\[cfg\(test\)\]/m.test(head)) {
      // `mod tests;` keeps them in a file of their own, judged by itself: this one has none.
      if (!casesOf(head, 'rs').size && !/#\[cfg\([^\n]*\btest\b[^\n]*\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([\w:]+\))?\s+)?mod\s+\w+\s*\{/.test(head)) continue;
      const h = rustTestTail(head);
      const headTail = h === null ? null : head.split('\n').slice(h).join('\n');
      const b = baseText === null ? null : rustTestTail(baseText);
      const baseTail = baseText === null || b === null ? null : baseText.split('\n').slice(b).join('\n');
      if (headTail !== null && headTail === baseTail) continue; // only the code changed
      if (baseText === null) {
        entries.push({ path: c.path, runner: null, why: "a new source file: its tests can't run without it", cases: null });
        continue;
      }
      const spliced = spliceRust(baseText, head);
      if (spliced === null) {
        entries.push({ path: c.path, runner: null, why: "its tests aren't one trailing #[cfg(test)] module, so they can't be split from the code", cases: null });
        continue;
      }
      writes.set(c.path, spliced);
      entries.push({ path: c.path, runner: cmd ? 'cmd' : 'cargo', cases: changedCases(baseText, head, 'rs'), spliced: true });
      continue;
    }
    const name = basename(c.path);
    if (NO_RUNNER.test(name) && (ANY_TEST.test(name) || (inTests && !HELPER.test(name) && !/(?:^|\/)(?:fixtures|testdata)\//.test(c.path)))) {
      const runner = cmd && ANY_TEST.test(name) ? 'cmd' : null;
      if (inTests || runner) writes.set(c.path, null);
      entries.push({ path: c.path, runner, why: 'no runner for this kind of test file: run it on the base by hand', cases: null });
      continue;
    }
    if (!inTests) {
      // A Rust file its parent declares under #[cfg(test)], or whose tests sit among its code: its name doesn't say which.
      if (c.path.endsWith('.rs') && changedCases(baseText, head, 'rs').length) entries.push({ path: c.path, runner: null, why: 'it holds tests, but neither its name nor a #[cfg(test)] module sets them apart from code: run them on the base by hand', cases: null });
      continue;
    }
    writes.set(c.path, null);
    const other = OTHER_TEST.find(([re]) => re.test(name));
    let runner: Runner | null = null;
    let why: string | undefined;
    if (cmd && (JS_TEST.test(name) || PY_TEST.test(name) || SH_TEST.test(name) || c.path.endsWith('.rs') || other || ANY_TEST.test(name))) runner = 'cmd';
    else if (JS_TEST.test(name)) {
      const dir = nearest(root, c.path, ['package.json']);
      const script: string = dir === null ? '' : (JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).scripts?.test ?? '');
      if (/\bjest\b/.test(script)) why = 'jest is not supported yet';
      else runner = /\bvitest\b/.test(script) ? 'vitest' : 'node';
    } else if (PY_TEST.test(name)) runner = 'pytest';
    else if (c.status === 'A' && /(?:^|\/)src\/.*\.rs$/.test(c.path)) why = "a new Rust test module: the base's code doesn't declare it, so it can't run there: can't judge, show its red by hand";
    else if (cargoTest(root, c.path)) runner = 'cargo';
    else if (other) why = `${other[1]} are not supported yet: run it on the base by hand`;
    else if (SH_TEST.test(name)) runner = 'sh';
    else if (ANY_TEST.test(name)) why = 'no runner for this kind of test file: run it on the base by hand';
    else if (lang && changedCases(baseText, head, lang).length) why = 'it holds tests, but no runner here is known to run it: run it on the base by hand';
    else continue; // a helper or fixture: copied in, run through the tests that use it
    entries.push({ path: c.path, runner, why, cases: lang && runner ? changedCases(baseText, head, lang) : null, own: lang === 'js' ? ownCodeCases(head) : [], builtOwner: lang === 'js' ? builtOwner(head) : undefined });
  }
  return { entries, writes };
}

/** A Rust file cargo runs tests from: an integration test target, a module of a multi-file one, or a src/ test module. */
export function cargoTest(root: string, path: string): boolean {
  if (/(?:^|\/)tests\/[^/]+\.rs$/.test(path) || /(?:^|\/)tests\/[^/]+\/main\.rs$/.test(path) || /(?:^|\/)src\/.*tests?\.rs$/.test(path)) return true;
  // tests/<target>/…/x.rs belongs to the target tests/<target>/main.rs or tests/<target>.rs; with neither it's a shared helper (tests/common/).
  const m = /^(.*?(?:^|\/)tests)\/([^/]+)\/.+\.rs$/.exec(path);
  return !!m && (existsSync(join(root, m[1], m[2], 'main.rs')) || existsSync(join(root, m[1], `${m[2]}.rs`)));
}

/** The crate's name and the cargo target arguments that run this file's tests. */
export function cargoArgs(root: string, path: string, cases: string[] = []): string[] | string {
  const dir = nearest(root, path, ['Cargo.toml']);
  if (dir === null) return 'no Cargo.toml above it';
  const toml = readFileSync(join(root, dir, 'Cargo.toml'), 'utf8');
  const pkg = /\[package\][^[]*?\bname\s*=\s*"([^"]+)"/.exec(toml)?.[1];
  if (!pkg) return `${join(dir, 'Cargo.toml')} has no [package] name`;
  const rel = relative(dir, path).split(sep).join('/');
  let m = /^tests\/([^/]+?)(?:\.rs|\/main\.rs)$/.exec(rel);
  if (m) return ['-p', pkg, '--test', m[1]];
  // A module of a multi-file test target: that target, filtered to the module's changed cases (qualified, so another
  // module's test of the same name can't stand in for one that never ran).
  m = /^tests\/([^/]+)\/(.+)\.rs$/.exec(rel);
  if (m) {
    const mod = m[2]
      .split('/')
      .filter((s) => s !== 'mod')
      .join('::');
    return ['-p', pkg, '--test', m[1], '--', ...(cases.length ? cases.map((c) => `${mod}::${c}`) : [`${mod}::`])];
  }
  m = /^src\/(.*)\.rs$/.exec(rel);
  if (!m) return `${rel} is not under tests/ or src/ of ${pkg}`;
  // The changed cases as name filters, so only they run, not the whole lib or bin target.
  if (m[1] === 'main' || m[1].startsWith('bin/')) return ['-p', pkg, '--bins', ...(cases.length ? ['--', ...cases] : [])];
  // A crate with no library has only binaries: its src/ modules belong to the bin target, and `--lib` would fail with "no library targets found".
  if (!existsSync(join(root, dir, 'src', 'lib.rs'))) return ['-p', pkg, '--bins', ...(cases.length ? ['--', ...cases] : [])];
  const mod = m[1]
    .split('/')
    .filter((s) => s !== 'mod' && s !== 'lib')
    .join('::');
  return ['-p', pkg, '--lib', '--', ...(cases.length ? cases : mod ? [`${mod}::`] : [])];
}

/** Cargo's "no library targets found" line, when that is why a run failed: it never ran a test. */
export function cargoNoTarget(out: string): string | null {
  return /no (?:library|bin|binary|test|example|bench) targets? (?:found|named)[^\n]*/i.exec(out)?.[0].trim() ?? null;
}

/** Seconds one test file may take when --timeout doesn't say. By the file, not the command: a --cmd wrapper needn't name cargo. */
export const fileLimit = (path: string) => (path.endsWith('.rs') ? RUST_FILE : FILE);

async function main(argv: string[]): Promise<number> {
  let baseRef: string | null = null;
  let cmd: string | null = null;
  let limit: number | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') baseRef = argv[++i];
    else if (a === '--cmd') cmd = argv[++i];
    else if (a === '--timeout') limit = Number(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log(
        readFileSync(fileURLToPath(import.meta.url), 'utf8')
          .split('\nimport ')[0]
          .replace(/^#!.*\n/, '')
          .replace(/^\/\/ ?/gm, ''),
      );
      return 0;
    } else {
      console.error(`base-check: unknown argument ${a} (--help)`);
      return 2;
    }
  }
  if ((limit !== null && (!Number.isFinite(limit) || limit <= 0)) || (cmd !== null && !cmd.includes('{file}'))) {
    console.error('base-check: --timeout takes seconds; --cmd needs {file} where the test file goes');
    return 2;
  }
  let root: string;
  try {
    root = git(process.cwd(), 'rev-parse', '--show-toplevel').trim();
  } catch {
    console.error("base-check: run it inside the branch's worktree");
    return 2;
  }
  const ref = baseRef ?? ['main', 'origin/main'].find((r) => spawnSync('git', ['rev-parse', '--verify', '-q', r], { cwd: root }).status === 0);
  if (!ref) {
    console.error('base-check: no main or origin/main here: name the base with --base <ref>');
    return 2;
  }
  const base = git(root, 'merge-base', 'HEAD', ref).trim();
  // -z: a path with non-ASCII characters or a tab comes through as it is, not quoted.
  const tok = git(root, 'diff', '--name-status', '-z', '-M', base, 'HEAD').split('\0');
  const changes: Change[] = [];
  for (let i = 0; i < tok.length && tok[i]; ) {
    const s = tok[i++];
    const two = s[0] === 'R' || s[0] === 'C';
    const a = tok[i++];
    const b = two ? tok[i++] : undefined;
    if (s[0] !== 'D') changes.push({ status: s[0], path: b ?? a, old: a });
  }
  const { entries, writes } = plan(root, base, changes, cmd);
  console.log(`base-check: base ${base.slice(0, 8)} (merge-base of HEAD and ${ref})`);
  if (git(root, 'status', '--porcelain', '--untracked-files=no').trim()) console.log('base-check: uncommitted changes are not checked: it reads HEAD; commit first');
  if (entries.length === 0) {
    console.log('nothing to check: the diff changes no test files');
    return 0;
  }

  const scratch = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'base-check-'));
  const tree = join(scratch, 'tree');
  const links: string[] = [];
  const verdicts: Verdict[] = [];
  let cargoRan = false;
  // The whole check ends inside its budget, so the Bash call it runs in outlives it and the scratch worktree goes.
  const budget = entries.some((e) => e.runner && e.path.endsWith('.rs')) ? RUST_BUDGET : BUDGET;
  const deadline = Date.now() + budget * 1000;
  try {
    git(root, 'worktree', 'add', '--detach', '-q', tree, base);
    for (const [p, text] of writes) {
      mkdirSync(dirname(join(tree, p)), { recursive: true });
      if (text !== null) writeFileSync(join(tree, p), text);
      else copyFromHead(root, tree, p);
    }
    for (const e of entries) {
      if (!e.runner) {
        verdicts.push({ kind: 'skipped', label: e.path, detail: e.why! });
        continue;
      }
      // Nothing in it to judge: say so without a build (minutes, for a Rust crate).
      if (e.cases?.length === 0) {
        verdicts.push(...judge(e, { status: 0, out: '', timedOut: false, parsed: true }));
        continue;
      }
      // A --cmd may run cargo too (behind a wrapper, say); it shares a target only when the caller's CARGO_TARGET_DIR names one.
      const cargo = e.runner === 'cargo' || (e.runner === 'cmd' && !!process.env.CARGO_TARGET_DIR);
      const left = (deadline - Date.now()) / 1000 - (cargo || cargoRan ? CLEAN : 0);
      if (left < 30) {
        verdicts.push({ kind: 'skipped', label: e.path, detail: `out of time: base-check stops within ${budget} s` });
        continue;
      }
      if (cargo) cargoRan = true;
      const r = await runOne(root, tree, e, cmd, Math.min(limit ?? fileLimit(e.path), left), links);
      if (typeof r === 'string') verdicts.push({ kind: 'skipped', label: e.path, detail: r });
      else {
        console.log(`  ran ${e.path}${e.spliced ? " (HEAD's test module on the base's code)" : ''}: ${r.shown}`);
        verdicts.push(...judge(e, r));
      }
    }
  } finally {
    for (const l of links) if (lstatSync(l, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(l);
    spawnSync('git', ['worktree', 'remove', '--force', tree], { cwd: root });
    rmSync(scratch, { recursive: true, force: true });
    spawnSync('git', ['worktree', 'prune'], { cwd: root });
    // A relative CARGO_TARGET_DIR landed inside the scratch tree: the branch's own was never shared.
    if (cargoRan && isAbsolute(process.env.CARGO_TARGET_DIR ?? root)) {
      const lock = join(root, 'Cargo.lock');
      const before = existsSync(lock) ? readFileSync(lock) : null;
      cleanOwnCrates(root);
      // Cargo writes a missing or stale lockfile as it looks the crates up; a check leaves the person's tree as it was.
      if (before) writeFileSync(lock, before);
      else rmSync(lock, { force: true });
    }
  }
  const tag = { flag: 'PASSES ON BASE', red: 'red', skipped: 'skipped' };
  for (const v of verdicts) console.log(`${tag[v.kind].padEnd(15)} ${v.label}${v.detail ? `: ${v.detail}` : ''}`);
  const n = (k: Verdict['kind']) => verdicts.filter((v) => v.kind === k).length;
  console.log(`Result: ${n('flag')} pass on the base${n('flag') ? " (findings: fix each test, or say why it's fine)" : ''}, ${n('red')} red, ${n('skipped')} skipped`);
  return n('flag') ? 1 : 0;
}

const findCargo = () => onPath('cargo') ?? [join(homedir(), '.cargo/bin/cargo')].find(existsSync);

/**
 * Drops the repo's own crates from the shared target/ after a base run. Cargo names them the same in both checkouts and
 * judges them by file time, so the base's newer build looks fresh and the branch's next cargo test would link it (#2887).
 * Path crates outside the workspace count too; downloaded dependencies stay built. A build still
 * being stopped at its timeout holds the target's lock, and cargo clean waits for it.
 */
function cleanOwnCrates(root: string): void {
  const cargo = findCargo();
  if (!cargo || !existsSync(join(root, 'Cargo.toml'))) return;
  const env: NodeJS.ProcessEnv = { ...process.env, CITADEL_HEAVY_HERE: '1' };
  env.CARGO_TARGET_DIR ??= join(root, 'target');
  const run = (seconds: number, ...args: string[]) => spawnSync(cargo, args, { cwd: root, env, encoding: 'utf8', timeout: seconds * 1000, killSignal: 'SIGKILL', maxBuffer: 64 << 20 });
  let meta = run(15, 'metadata', '--format-version', '1');
  let why = meta.stderr;
  const whole = meta.status === 0;
  if (!whole) meta = run(5, 'metadata', '--format-version', '1', '--no-deps'); // offline, say: clear the workspace's crates at least
  if (meta.status === 0) {
    const own = (JSON.parse(meta.stdout).packages as { id: string; source: string | null }[]).filter((p) => p.source === null);
    const clean = run(20, 'clean', ...own.flatMap((p) => ['-p', p.id]));
    if (clean.status === 0 && whole) return;
    if (clean.status !== 0) why = clean.stderr;
  }
  console.log(`base-check: WARNING: couldn't clear all the base's crates from ${env.CARGO_TARGET_DIR} (${why?.trim().split('\n').at(-1) || 'timed out'}): run cargo clean before you trust the next cargo test`);
}

/** Every process `pid` started that still hangs off it, whatever group it moved to (`timeout`, `setsid`, a detached spawn). */
function descendants(pid: number): number[] {
  const rows = (spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout ?? '').split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const found = [pid];
  for (const parent of found) for (const [child, of] of rows) if (of === parent) found.push(child);
  return found.slice(1);
}

/**
 * Runs a command in a process group of its own, so the limit stops everything it started (node --test's file processes,
 * what a heavy-job shim wraps), not only the first process. The group is only signalled while its leader is unreaped or
 * within half a second of its exit: ids are handed out in turn, so its id can't have passed to someone else's processes.
 * shortcut: one that left the group and whose own parent has ended isn't reached; a cgroup per run would, if tests leave those.
 */
function runGroup(argv: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }, ms: number): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean; missing: boolean }> {
  return new Promise((resolve, reject) => {
    const p = spawn(argv[0], argv.slice(1), { ...opts, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const out = { stdout: '', stderr: '' };
    let timedOut = false;
    let over = false;
    const stop = () => {
      if (over || !p.pid) return;
      // Looked up before the kill: a process whose parent has gone can't be traced back. An ended leader has none.
      const moved = p.exitCode === null && p.signalCode === null ? descendants(p.pid) : [];
      for (const pid of [-p.pid, ...moved]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {} // already gone
      }
    };
    const dropPipes = () => {
      p.stdout.destroy();
      p.stderr.destroy();
    };
    // Ctrl-C and a stop reach this process only, now that the test has its own group: pass them on, and let main clean up.
    const onSignal = (signal: NodeJS.Signals) => {
      stop();
      settle();
      reject(new Error(`stopped by ${signal}`));
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;
    for (const s of signals) process.once(s, onSignal);
    const settle = () => {
      clearTimeout(timer);
      for (const s of signals) process.off(s, onSignal);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
      // A detached process can hold the pipes open for ever: take what was printed and go on.
      setTimeout(dropPipes, 1000).unref();
    }, ms);
    for (const name of ['stdout', 'stderr'] as const) {
      p[name].setEncoding('utf8').on('data', (d: string) => {
        out[name] += d;
        if (out[name].length <= 64 << 20) return;
        stop();
        dropPipes();
      });
    }
    // What it left in the background: half a second to finish printing (a `tee`, say), then it goes.
    const sweep = () => {
      stop();
      over = true;
    };
    p.on('exit', () => setTimeout(sweep, 500));
    p.on('error', (e: NodeJS.ErrnoException) => {
      settle();
      if (e.code === 'ENOENT') resolve({ status: null, ...out, timedOut, missing: true });
      else reject(e);
    });
    p.on('close', (status) => {
      sweep();
      settle();
      resolve({ status, ...out, timedOut, missing: false });
    });
  });
}

async function runOne(root: string, tree: string, e: Entry, cmd: string | null, limit: number, links: string[]): Promise<{ status: number | null; out: string; timedOut: boolean; parsed: boolean; shown: string } | string> {
  let cwd = tree;
  let argv: string[];
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // set inside a node --test run, it makes a nested node --test talk to a parent that isn't there
  if (e.runner === 'cmd') {
    // From the tree's root, so a `cd app && …` works; {file} is absolute, so it still points at the file after that cd.
    argv = ['sh', '-c', cmd!.replaceAll('{file}', `'${join(tree, e.path).replace(/'/g, `'\\''`)}'`)];
  } else if (e.runner === 'node' || e.runner === 'vitest') {
    const dir = nearest(root, e.path, ['package.json']) ?? '.';
    cwd = join(tree, dir);
    // The base's tree has no installed packages: borrow the worktree's, from the package's folder up.
    for (let d = dir; ; d = dirname(d)) {
      const from = join(root, d, 'node_modules');
      const to = join(tree, d, 'node_modules');
      if (existsSync(from) && !existsSync(to)) {
        symlinkSync(from, to);
        links.push(to);
      }
      if (d === '.' || d === '') break;
    }
    const file = relative(dir, e.path);
    if (e.runner === 'vitest') {
      const bin = join(cwd, 'node_modules', '.bin', 'vitest');
      argv = existsSync(bin) ? [bin, 'run', '--reporter=tap-flat', file] : ['npx', '--no-install', 'vitest', 'run', '--reporter=tap-flat', file];
    } else {
      const pkg = join(root, dir, 'package.json');
      argv = nodeCommand(existsSync(pkg) ? (JSON.parse(readFileSync(pkg, 'utf8')).scripts?.test ?? '') : '', file);
    }
  } else if (e.runner === 'pytest') {
    const dir = nearest(root, e.path, ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini']) ?? '.';
    cwd = join(tree, dir);
    const venv = [join(root, dir, '.venv/bin/python'), join(root, '.venv/bin/python')].find(existsSync);
    env.PYTHONPATH = pyPath(cwd, root, process.env.PYTHONPATH, existsSync(join(cwd, 'src')));
    argv = [venv ?? 'python3', '-m', 'pytest', '-rA', '-q', '-p', 'no:cacheprovider', relative(dir, e.path)];
    if (spawnSync(argv[0], ['-c', 'import pytest'], { cwd }).status !== 0) return `pytest isn't installed for ${argv[0]}`;
    // A shared venv can hold the branch's own package (an editable install): then the run would test the branch, not the base.
    const probe = spawnSync(argv[0], ['-c', PY_PROBE, cwd, join(cwd, 'src'), join(root, dir), join(root, dir, 'src')], { cwd, env, encoding: 'utf8' });
    if (probe.status !== 0) return `couldn't check which copy of the code python imports (${(probe.stderr ?? '').trim().split('\n').at(-1) ?? 'no output'}): run it on the base by hand`;
    const leaks = pyLeaks(probe.stdout ?? '', root, tree);
    if (leaks.length) return `python imports ${leaks.join(', ')} from the branch's checkout (a shared venv), not the base: run it on the base by hand`;
  } else if (e.runner === 'sh') {
    argv = ['bash', e.path];
  } else {
    const cargo = findCargo();
    if (!cargo) return "cargo isn't installed here";
    const args = cargoArgs(tree, e.path, e.cases ?? []);
    if (typeof args === 'string') return args;
    // Share the worktree's target/: only the repo's own crates rebuild, not every dependency. cleanOwnCrates clears them after.
    env.CARGO_TARGET_DIR ??= join(root, 'target');
    const heavy = onPath('citadel-heavy');
    env.CITADEL_HEAVY_HERE = '1'; // the shared target/ is here, not on the scheme's CI
    argv = [...(heavy ? [heavy] : []), cargo, 'test', ...args];
  }
  // Whole milliseconds, and never 0.
  const r = await runGroup(argv, { cwd, env }, Math.max(1, Math.floor(limit * 1000)));
  if (r.missing) return `${argv[0]} isn't installed here`;
  const { timedOut } = r;
  const out = `${r.stdout}\n${r.stderr}`;
  // Cargo never ran it: no such target in the crate. That is not a red test.
  if (e.runner === 'cargo' && r.status !== 0) {
    const none = cargoNoTarget(out);
    if (none) return `cargo ran no tests (${none}): run it on the base by hand`;
  }
  const parsed = (e.runner !== 'cmd' && e.runner !== 'sh') || parseResults(out).length > 0;
  return { status: r.status, out, timedOut, parsed, shown: argv.map((a) => (a.startsWith(root) ? relative(root, a) || '.' : a)).join(' ') };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // A setup error (no merge-base, a failed git call) is exit 2 with one line: exit 1 means "findings".
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    console.error(`base-check: ${(e as Error).message.split('\n')[0]}`);
    process.exit(2);
  }
}
