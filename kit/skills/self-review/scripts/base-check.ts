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
//   can't compile   a Gradle test that doesn't compile on the base (it uses something the branch adds): never red, since no assertion ran
//   skipped         not checked, and why: a stack it doesn't know (Lua and the like: every file in a test folder but helpers), a missing tool, a timeout, no changed case
//                   found in a changed file, a case the run's output never names (it may never have run: never
//                   read as a pass), a new Rust test module the base can't compile in. All files together stop
//                   within 540 s, or 1740 s when one is a Rust or Gradle test (a cold build takes minutes): run it in the
//                   background. One file gets 300 s, a Rust test or a module's Gradle tests 900 s, unless --timeout says.
// Runners, picked per test file: node --test (the package.json test script's launcher and flags kept), vitest,
// cargo test (one crate's test target, a module under tests/<target>/ running that target, through citadel-heavy when it is on PATH, sharing the worktree's target/
// so only the repo's own crates rebuild, and they're cleaned after so the branch's next build is its own), pytest (the worktree's .venv when there is one; a module that resolves into the branch's checkout is skipped, not run),
// Gradle (.kt and .java under src/test: the module's own gradlew, one run per module, a line per case from an init script; an
// androidTest needs a device, so it's skipped),
// shell tests (tools/*-test.sh: run with bash, the exit status decides). --cmd overrides the
// runner with a shell command run through sh -c from the scratch tree's root ({file} is the file's absolute path there); its output is read with
// every parser (citadel-test's too, though it names failures only), and with none matching, a failing exit fails
// the whole file while a 0 passes no case. node --test runs with the package script's own flags: --test-force-exit
// only when the script has it, since it ends a file whose top-level await follows a test before its later tests exist.
// A changed JSON file in a test folder: the rows it adds or changes are judged one by one in the vitest test.each suites that
// take them, and by the @Test method that names their key in a Gradle test (which stops at its first failing row).
// Exit: 0 nothing passes on the base, 1 something does, 2 a usage or setup error. Never the full suite.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Runner = 'node' | 'vitest' | 'cargo' | 'pytest' | 'gradle' | 'sh' | 'cmd';
export type Result = { name: string; ok: boolean | 'skip'; why?: string };
type Lang = 'js' | 'rs' | 'py' | 'jvm';
type Change = { status: string; path: string; old: string };
type Entry = { path: string; runner: Runner | null; why?: string; cases: string[] | null; spliced?: boolean; own?: string[]; builtOwner?: (reported: string) => string | null; rows?: RowBlock[]; edited?: boolean; data?: Map<string, DataCase> };
/** A JUnit case that reads changed rows: which (for people), their file, and whether its own text is the base's, so only the rows can turn it red. */
type DataCase = { rows: string; file: string; same: boolean };
/** A test.each over a data file's rows: where it sits (lines), its rows on HEAD, and which of them are new or changed. */
export type RowBlock = { from: number; to: number; title: string; source: string; rows: unknown[]; changed: number[]; edited: boolean };
type Verdict = { kind: 'flag' | 'red' | 'uncompiled' | 'skipped'; label: string; detail: string };
type Run = { status: number | null; out: string; timedOut: boolean; parsed: boolean; shown: string; report?: string };

const BUDGET = 540; // seconds for all files together: ends inside a 600 s Bash call
const FILE = 300; // seconds for one file
// Rust: 19 in 20 one-crate cargo tests that built for over a minute were done in 740 s, their wait in line for a heavy slot
// included (548 on perigee, 2026-11-27 to 12-24). RUST_BUDGET fits two such crates and ends inside the 30 min a background Bash call gets.
const RUST_FILE = 900;
const RUST_BUDGET = 1740;
const SLOW = /\.(?:rs|kt|java)$/; // a Gradle module gets a crate's time: on perigee, 90 to 120 s with nothing to compile (2026-12-29)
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
  [/\.kts$/, 'Gradle and JVM tests'],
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

const JVM_ARGS = String.raw`(?:\((?:[^()"]|"(?:\\.|[^"\\])*"|\((?:[^()"]|"(?:\\.|[^"\\])*")*\))*\))?`;
const JVM_WORDS = 'public|private|protected|internal|open|override|final|static|suspend|abstract|data|inner|sealed';
const CASE_RE: Record<Lang, RegExp> = {
  js: /^[ \t]*(?:it|test|\w+\.test)(?:\.(?:only|skip|todo|concurrent|sequential|fails))*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gm,
  rs: /#\[(?:[\w:]+::)?test\]\s*(?:#\[[^\]]*\]\s*)*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/g,
  py: /^[ \t]*(?:async\s+)?def\s+(test\w*)\s*\(/gm,
  // JUnit 4 and 5, kotlin.test, TestNG: the annotation, what may stand between it and the method, then Kotlin's `a name` or name, or Java's.
  jvm: new RegExp(
    String.raw`^[ \t]*(?:@[\w.]+${JVM_ARGS}[ \t]+)*@(?:[\w.]+\.)?(?:Test|ParameterizedTest|RepeatedTest|TestFactory|Theory)\b[ \t]*${JVM_ARGS}\s*(?:(?:@[\w.:]+${JVM_ARGS}|//[^\n]*|/\*[^]*?\*/|(?:${JVM_WORDS})\b)\s*)*` +
      String.raw`(?:fun\s+(?:<[^>]*>\s*)?(?:\x60([^\x60\n]+)\x60|(\w+))|(?!fun\b)\w[\w.]*(?:<[^(){};]*>)?(?:\[\])*\s+(\w+))\s*\(`,
    'gm',
  ),
};

function langOf(p: string): Lang | null {
  return /\.[cm]?[jt]sx?$/.test(p) ? 'js' : p.endsWith('.rs') ? 'rs' : p.endsWith('.py') ? 'py' : /\.(?:kt|java)$/.test(p) ? 'jvm' : null;
}

const COMMENT = { js: /^\s*(?:\/\/|\/?\*)/, rs: /^\s*(?:\/\/|\/?\*)/, py: /^\s*#/, jvm: /^\s*(?:\/\/|\/?\*)/ };
// Outside a string that can span lines: what may hold its quote without opening one, then the quote (a Rust raw string's hashes before it).
const OPENS = {
  js: /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\/\/.*|(?<=(?:^|[(,=:[!&|?{};>])\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/|(`)/g,
  rs: /'(?:\\.|[^'\\])'|\/\/.*|\br(?=#*")(#*)(")|(")/g,
  py: /'(?!'')(?:\\.|[^'\\])*'|"(?!"")(?:\\.|[^"\\])*"|#.*|("""|''')/g,
  jvm: /'(?:\\.|[^'\\])*'|"(?!"")(?:\\.|[^"\\])*"|\/\/.*|(""")/g,
};

/** What closes the string still open at the end of a line, or null; `open` is what closes the one it starts in. */
function openAfter(line: string, open: string | null, lang: Lang): string | null {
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
function caseEnd(text: string, from: number, named: number, lang: Lang): number {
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

/** The class a JUnit method at `at` sits in, by indentation: Outer$Inner for a nested one, as the JVM names it. */
function jvmClass(text: string, at: number): string {
  const chain: string[] = [];
  let depth = /^[ \t]*/.exec(text.slice(at))![0].length;
  for (const m of [...text.slice(0, at).matchAll(new RegExp(String.raw`^([ \t]*)(?:@[\w.:]+${JVM_ARGS}\s+|(?:${JVM_WORDS})\s+)*(?:class|object|interface|record)\s+(\w+)`, 'gm'))].reverse()) {
    if (m[1].length >= depth) continue;
    chain.unshift(m[2]);
    depth = m[1].length;
  }
  return chain.join('$');
}

/** Each test case's name and its own text: a case nested in another (t.test) is left out of the outer one's. */
export function casesOf(text: string, lang: Lang): Map<string, string> {
  const re = new RegExp(CASE_RE[lang].source, CASE_RE[lang].flags);
  const hits = [...text.matchAll(re)].map((m) => ({ m, end: caseEnd(text, m.index, m.index + m[0].length, lang) }));
  const out = new Map<string, string>();
  hits.forEach(({ m, end }, k) => {
    const name = lang === 'js' ? m[2].replace(/\\(.)/g, '$1') : lang === 'jvm' ? `${jvmClass(text, m.index)}.${m[1] ?? m[2] ?? m[3]}` : m[1];
    // Its attributes or decorators (a pytest.mark.parametrize's rows, say) are its own.
    const lead =
      lang === 'js'
        ? ''
        : text
            .slice(hits[k - 1]?.end ?? 0, m.index)
            .split(/\n[ \t]*\n/)
            .at(-1)!;
    const mark = lead.search(lang !== 'rs' ? /^[ \t]*@/m : /(?:^[ \t]*#\[.*\n)+[ \t]*$(?![^])/m);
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
export function changedCases(base: string | null, head: string, lang: Lang): string[] {
  const before = base === null ? new Map<string, string>() : casesOf(base, lang);
  return [...casesOf(head, lang)].filter(([n, body]) => before.get(n) !== body).map(([n]) => n);
}

// One line of a case's exception or its causes. "Not mocked" and "Stub!" are android.jar's: the real class is a dependency the base lacks.
const SETUP_ERROR =
  /^(?:java\.lang\.(?:NoClassDefFoundError|ClassNotFoundException|ExceptionInInitializerError|UnsatisfiedLinkError|OutOfMemoryError)\b|java\.io\.FileNotFoundException\b|java\.nio\.file\.NoSuchFileException\b|java\.net\.(?:UnknownHost|Connect|SocketTimeout)Exception\b|java\.lang\.RuntimeException: (?:Method .* not mocked|Stub!)|java\.lang\.AssertionError: Failed to fetch maven)/;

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
    // Our own line from GRADLE_INIT: [class, method, result, the exception and its causes, one to a line].
    m = /^base-check-case\t(\[.*\])$/.exec(line);
    if (m) {
      const [cls, method, result, error] = JSON.parse(m[1]) as [string, string, string, string | null];
      // A class, file or host the run lacks says nothing about the code under test: not judged, never red.
      const lines = (error ?? '').split('\n');
      const setup = result === 'FAILURE' && lines.find((l) => SETUP_ERROR.test(l));
      const why = (setup || lines[0]).slice(0, 200);
      // Kotlin's internal fun gets "$module" on its name; JUnit 5 adds the parameters' types and the row's number.
      res.push({ name: `${cls}.${method.replace(/(?<=\S)(?:\([^()]*\))?(?:\[[^\]]*\])?$/, '').replace(/\$\w+$/, '')}`, ok: setup || result === 'SKIPPED' ? 'skip' : result === 'SUCCESS', ...(setup ? { why: `it failed on the base before it could judge the code (${why})` } : why ? { why } : {}) });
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
export function judge(entry: Pick<Entry, 'path' | 'cases' | 'own' | 'builtOwner' | 'data'> & { runner?: Runner | null }, run: { status: number | null; out: string; timedOut: boolean; parsed: boolean }): Verdict[] {
  const { path, cases } = entry;
  if (run.timedOut) return [{ kind: 'skipped', label: path, detail: entry.runner === 'gradle' ? 'timed out on the base: not checked' : 'timed out on the base' }];
  const results = run.parsed ? parseResults(run.out, path) : [];
  if (cases?.length === 0) return [{ kind: 'skipped', label: path, detail: "no new or changed case found, so this file's cases were not checked (they may come from a data file, or only shared setup or helpers changed): judge it by hand" }];
  if (cases === null) {
    if (run.status === 0 && run.parsed && results.length === 0) return [{ kind: 'skipped', label: path, detail: 'ran no tests on the base' }];
    if (run.status !== 0 && langOf(path) === 'jvm') {
      const errors = [...compileErrors(run.out)];
      const own = errors.find(([f]) => f.endsWith(`/${path}`));
      if (own) return [{ kind: 'uncompiled', label: path, detail: `it uses something the base lacks: ${own[1]}` }];
      if (errors.length) return [{ kind: 'skipped', label: path, detail: `something else doesn't compile on the base, so nothing was checked: ${basename(errors[0][0])}: ${errors[0][1]}` }];
      if (/\* What went wrong:/.test(run.out) && !/There were failing tests/.test(run.out)) return [{ kind: 'skipped', label: path, detail: `Gradle stopped before a test failed, so nothing was checked: ${gradleError(run.out)}` }];
    }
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
    const failed = mine.find((r) => r.ok === false);
    const data = entry.data?.get(name);
    if (failed) return { kind: 'red', label, detail: [failed.why, data && `it stops at its first failing row of ${data.rows}`].filter(Boolean).join('; ') };
    const setup = mine.find((r) => r.ok === 'skip' && r.why)?.why;
    if (setup || mine.every((r) => r.ok === 'skip')) return { kind: 'skipped', label, detail: setup ?? 'skipped or todo on the base' };
    if (data) return { kind: 'flag', label, detail: `it names ${data.rows}, and every row passes there, the new and changed ones too` };
    const detail = entry.own?.includes(name) ? "it calls code in this test file, which the base run gets too: if that code is what changed, break it by hand and see the case go red; if the case checks the repo's files, it missed what the branch fixes" : '';
    return { kind: 'flag', label, detail };
  });
}

/** The value at a path of keys in parsed JSON, or undefined. */
const at = (v: unknown, keys: string[]): unknown => keys.reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), v);

/** Which rows of a data file's array HEAD adds or changes: not one of the base's rows, wherever it sat. */
function newRows(before: unknown, rows: unknown[]): number[] {
  const had = new Set((Array.isArray(before) ? before : []).map((r) => JSON.stringify(r)));
  return rows.flatMap((r, i) => (had.has(JSON.stringify(r)) ? [] : [i]));
}

/** A data file's top-level lists and objects HEAD adds to or changes ('' when the file is one list): a note's text isn't a case. */
export function changedKeys(before: unknown, head: unknown): string[] {
  if (Array.isArray(head)) return newRows(before, head).length ? [''] : [];
  if (!head || typeof head !== 'object') return [];
  return Object.entries(head)
    .filter(([k, v]) => v && typeof v === 'object' && (Array.isArray(v) ? newRows(at(before, [k]), v).length : JSON.stringify(v) !== JSON.stringify(at(before, [k]))))
    .map(([k]) => k);
}

/** The names used inside a data file's lists and objects, below its top level. */
function innerKeys(head: unknown): string[] {
  const walk = (v: unknown): string[] => (v && typeof v === 'object' ? [...(Array.isArray(v) ? [] : Object.keys(v)), ...Object.values(v).flatMap(walk)] : []);
  return head && typeof head === 'object' ? Object.values(head).flatMap(walk) : [];
}

/** The JSON files a JS test reads into a name, by import or JSON.parse(…'x.json'…): the name and the path as written. */
export function jsonNames(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/^import\s+(?:\*\s+as\s+)?(\w+)\s+from\s+(['"])([^'"\n]+\.json)\2/gm)) out.set(m[1], m[3]);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+(\w+)\b[^;=]*=\s*JSON\.parse\((?:(?!\b(?:const|let|var|import|function)\s)[^;]){0,300}?(['"`])([^'"`\n]+\.json)\2/g)) out.set(m[1], m[3]);
  return out;
}

/** The test.each calls that take a data file's list as it is (cases.x, cases['x'] or cases), with their own text to compare. */
export function eachCalls(text: string): { name: string; keys: string[]; title: string; from: number; to: number; body: string }[] {
  const re = /\b(?:it|test)(?:\.(?:only|concurrent|sequential|fails))*\.each(?:<[^()]*>)?\s*\(\s*(\w+)((?:\.\w+|\[['"]\w+['"]\])*)(?:\s+as\s+[^()]*)?\s*,?\s*\)\s*\(\s*(['"`])((?:\\.|(?!\3)[^\\])*)\3/g;
  const line = (i: number) => text.slice(0, i).split('\n').length;
  return [...text.matchAll(re)].map((m) => {
    const named = m.index + m[0].length;
    return { name: m[1], keys: [...m[2].matchAll(/\w+/g)].map((k) => k[0]), title: m[4].replace(/\\(.)/g, '$1'), from: line(m.index), to: line(named), body: text.slice(m.index, caseEnd(text, m.index, named, 'js')) };
  });
}

/** Whether a reported title can be this row's: the title's fixed text and the row's plain values, which vitest may quote and cut short. */
export function titleFits(title: string, row: unknown, reported: string): boolean {
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = title.split(/(\$[\w.]+|%[a-zA-Z#$%])/).map((p, i) => {
    if (i % 2 === 0) return esc(p);
    const v = p[0] === '$' ? at(row, p.slice(1).split('.')) : undefined;
    if (typeof v === 'number' || typeof v === 'boolean') return `${esc(String(v))}`;
    // Quotes, escapes and long text are where versions of vitest print a value differently: only its plain start counts.
    return typeof v === 'string' ? `['"]?${esc(/^[\w ,.:;-]{0,20}/.exec(v)![0])}.*` : '.*';
  });
  return new RegExp(`^${parts.join('')}$`, 's').test(reported);
}

/** The new and changed rows' verdicts, from vitest's JSON report: the i-th result of a test.each call is its i-th row. */
export function judgeRows(entry: Pick<Entry, 'path' | 'rows' | 'edited' | 'cases'>, run: { status: number | null; out: string; timedOut: boolean; report?: string }): Verdict[] {
  const { path } = entry;
  const blocks = entry.rows ?? [];
  if (run.timedOut) return [{ kind: 'skipped', label: path, detail: 'timed out on the base' }];
  type Case = { title: string; status: string; location?: { line: number } | null };
  let cases: Case[] | null = null;
  try {
    const files = (JSON.parse(run.report ?? '') as { testResults: { assertionResults: Case[] }[] }).testResults;
    cases = files.length === 1 ? files[0].assertionResults : null;
  } catch {} // no report: said below
  const rows = `${blocks.reduce((n, b) => n + b.changed.length, 0)} new or changed rows`;
  if (!cases) return [{ kind: 'skipped', label: path, detail: `vitest wrote no report to match ${rows} with (it needs a version with --includeTaskLocation): run it on the base by hand` }];
  if (!cases.length && run.status !== 0) {
    if (entry.cases?.length) return []; // judge() says it
    // The base's own test file that can't load there says nothing about the rows.
    return entry.edited ? [{ kind: 'red', label: path, detail: `didn't run on the base (${rows}): ${firstError(run.out)}` }] : [{ kind: 'skipped', label: path, detail: `it doesn't load on the base (${rows} not checked): ${firstError(run.out)}` }];
  }
  return blocks.flatMap((b): Verdict[] => {
    const got = cases.filter((c) => c.location && c.location.line >= b.from && c.location.line <= b.to);
    if (got.length !== b.rows.length || !got.every((c, i) => titleFits(b.title, b.rows[i], c.title))) {
      return [{ kind: 'skipped', label: `${path} › ${b.title}`, detail: `its results on the base don't line up with the rows of ${b.source} (${got.length} for ${b.rows.length}), so ${b.changed.length} new or changed can't be told apart: run it on the base by hand` }];
    }
    const old = got.filter((_, i) => !b.changed.includes(i));
    if (!b.edited && old.length && old.every((c) => c.status === 'failed')) {
      return [{ kind: 'skipped', label: `${path} › ${b.title}`, detail: `every unchanged row of ${b.source} fails on the base too, so a failing new one proves nothing: run it on the base by hand` }];
    }
    return b.changed.map((i): Verdict => {
      const label = `${path} › ${got[i].title} (${b.source}[${i}])`;
      if (got[i].status === 'failed') return { kind: 'red', label, detail: '' };
      return got[i].status === 'passed' ? { kind: 'flag', label, detail: '' } : { kind: 'skipped', label, detail: 'skipped or todo on the base' };
    });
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
    if (lang === 'jvm' && !casesOf(head, 'jvm').size && !ANY_TEST.test(name) && !/Spec\.\w+$/.test(name)) continue; // a helper: copied in
    const other = OTHER_TEST.find(([re]) => re.test(name));
    let runner: Runner | null = null;
    let why: string | undefined;
    if (cmd && (JS_TEST.test(name) || PY_TEST.test(name) || SH_TEST.test(name) || c.path.endsWith('.rs') || lang === 'jvm' || other || ANY_TEST.test(name))) runner = 'cmd';
    else if (JS_TEST.test(name)) {
      const dir = nearest(root, c.path, ['package.json']);
      const script: string = dir === null ? '' : (JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).scripts?.test ?? '');
      if (/\bjest\b/.test(script)) why = 'jest is not supported yet';
      else runner = /\bvitest\b/.test(script) ? 'vitest' : 'node';
    } else if (PY_TEST.test(name)) runner = 'pytest';
    else if (c.status === 'A' && /(?:^|\/)src\/.*\.rs$/.test(c.path)) why = "a new Rust test module: the base's code doesn't declare it, so it can't run there: can't judge, show its red by hand";
    else if (cargoTest(root, c.path)) runner = 'cargo';
    else if (lang === 'jvm') {
      const g = gradleTask(root, c.path);
      if (!casesOf(head, 'jvm').size) why = 'no JUnit @Test found in it: run it on the base by hand';
      else if (typeof g === 'string') why = g;
      else runner = 'gradle';
    } else if (other) why = `${other[1]} are not supported yet: run it on the base by hand`;
    else if (SH_TEST.test(name)) runner = 'sh';
    else if (ANY_TEST.test(name)) why = 'no runner for this kind of test file: run it on the base by hand';
    else if (lang && changedCases(baseText, head, lang).length) why = 'it holds tests, but no runner here is known to run it: run it on the base by hand';
    else continue; // a helper or fixture: copied in, run through the tests that use it
    entries.push({ path: c.path, runner, why, cases: lang && runner && !(lang === 'jvm' && runner === 'cmd') ? changedCases(baseText, head, lang) : null, edited: true, own: lang === 'js' ? ownCodeCases(head) : [], builtOwner: lang === 'js' ? builtOwner(head) : undefined });
  }
  planData(root, base, changes, cmd, entries, writes);
  return { entries, writes };
}

/** Adds the rows changed data files bring to the entries of the tests that read them, making an entry for an unchanged test file. */
function planData(root: string, base: string, changes: Change[], cmd: string | null, entries: Entry[], writes: Map<string, string | null>): void {
  const parse = (text: string | null): unknown => {
    try {
      return text === null ? undefined : JSON.parse(text);
    } catch {
      return undefined; // not JSON on one side: no rows to compare
    }
  };
  const oldPath = new Map(changes.filter((c) => c.status !== 'A').map((c) => [c.path, c.old]));
  const json = (p: string) => ({ head: parse(show(root, 'HEAD', p)), before: oldPath.has(p) || !changes.some((c) => c.path === p) ? parse(show(root, base, oldPath.get(p) ?? p)) : undefined });
  const changed = new Set(changes.filter((c) => c.path.endsWith('.json')).map((c) => c.path));
  const readers = new Set(entries.filter((e) => e.runner === 'vitest').map((e) => e.path));
  for (const p of changed) {
    const r = spawnSync('git', ['grep', '-lzF', '-e', basename(p), 'HEAD', '--', '*.ts', '*.tsx', '*.mts', '*.js', '*.jsx', '*.mjs', '*.kt', '*.java'], { cwd: root, encoding: 'utf8' });
    for (const f of (r.stdout ?? '').split('\0').filter(Boolean)) readers.add(f.slice('HEAD:'.length));
  }
  for (const path of [...readers].sort()) {
    const jvm = langOf(path) === 'jvm';
    let entry = entries.find((e) => e.path === path);
    if (entry && entry.runner !== 'vitest' && entry.runner !== 'gradle') continue; // its own line already says why, or --cmd decides
    if (!entry && (!isTestPath(path, pkgScript(root, path), pkgRel(root, path)) || (!jvm && (!JS_TEST.test(path) || !/\bvitest\b/.test(pkgScript(root, path)))))) continue;
    const text = show(root, 'HEAD', path)!;
    const task = jvm ? gradleTask(root, path) : '';
    const add = (e: Partial<Entry>) => {
      if (!entry) entries.push((entry = { path, runner: jvm ? 'gradle' : 'vitest', cases: [], edited: false }));
      Object.assign(entry, e);
    };
    const note = (file: string, keys: string[], why: string) => entries.push({ path: `${path} with ${file}`, runner: null, why: `new or changed rows${keys[0] ? ` in ${keys.join(', ')}` : ''}: ${why}: run it on the base by hand`, cases: null });
    const dirs = [dirname(path), nearest(root, path, jvm ? ['build.gradle', 'build.gradle.kts'] : ['package.json']) ?? '.', '.'];
    const find = (written: string) => {
      const p = dirs.map((d) => join(d, written)).find((q) => changed.has(q) || existsSync(join(root, q)));
      // A classpath resource, named from its resources folder.
      return p ?? (jvm ? [...changed].find((q) => q.startsWith(`${dirs[1] === '.' ? '' : `${dirs[1]}/`}src/`) && q.endsWith(`/${written.replace(/^\//, '')}`)) : undefined);
    };
    // Every changed data file the test names, each once, or one of that name when the path leads nowhere here.
    const written = [...new Set([...text.matchAll(/(['"`])([^'"`\n]+\.json)\1/g)].map((m) => m[2]))];
    const found = new Set(written.map(find));
    const named = new Set(written.map((w) => find(w) ?? [...changed].find((q) => basename(q) === basename(w))).filter((f) => f !== undefined));
    if (jvm) {
      for (const file of named) {
        if (!changed.has(file)) continue;
        const { head, before } = json(file);
        const keys = changedKeys(before, head);
        if (!keys.length) continue;
        // A name another of its data files has too, or a row's field: a method that says it may mean that one.
        const shared = new Set([...named].flatMap((f) => (f === file ? innerKeys(head) : [...Object.keys(Object(json(f).head)), ...innerKeys(json(f).head)])));
        if (cmd) note(file, keys, '--cmd runs only changed test files');
        else if (typeof task === 'string') note(file, keys, task);
        else if (!found.has(file)) note(file, keys, 'it names a file of that name by a path that leads nowhere here, so whether it reads this one is a guess');
        else if (!writes.has(file)) note(file, keys, 'the file sits outside a test folder, so the base would read its own copy');
        else {
          const all = casesOf(text, 'jvm');
          const own = new Set(entry?.edited ? changedCases(show(root, base, oldPath.get(path) ?? path), text, 'jvm') : []);
          const loose = keys.filter((k) => {
            const mine = [...all].filter(([, body]) => !shared.has(k) && (k ? body.includes(`"${k}"`) : all.size === 1 && named.size === 1)).map(([n]) => n);
            if (mine.length) add({ cases: [...new Set([...(entry?.cases ?? []), ...mine])], data: new Map([...(entry?.data ?? []), ...mine.map((n) => [n, { rows: basename(file) + (k && ` ${k}`), file, same: !own.has(n) }] as const)]) });
            return !mine.length;
          });
          if (loose.length) note(file, loose, "no @Test method names them, or the name stands for something else in its data too, so it can't tell which case reads them");
        }
      }
      continue;
    }
    const names = jsonNames(text);
    const baseText = entry?.edited && !changes.some((c) => c.path === path && c.status === 'A') ? show(root, base, oldPath.get(path) ?? path) : entry?.edited ? null : text;
    const had = new Set(eachCalls(baseText ?? '').map((c) => `${c.name} ${c.keys} ${c.body}`));
    const calls = eachCalls(text);
    const files = new Map([...names].map(([name, w]) => [name, find(w)]));
    for (const file of named) {
      const keys = changed.has(file) && ![...files.values()].includes(file) ? changedKeys(json(file).before, json(file).head) : [];
      if (keys.length) note(file, keys, "it isn't read into a name of its own, so it can't tell which case reads them");
    }
    for (const [name, file] of files) {
      if (!file) continue;
      const { head, before } = json(file);
      const blocks = calls.flatMap((c): RowBlock[] => {
        const rows = c.name === name ? at(head, c.keys) : null;
        if (!Array.isArray(rows)) return [];
        const edited = !had.has(`${c.name} ${c.keys} ${c.body}`);
        const which = edited ? rows.map((_, i) => i) : newRows(at(before, c.keys), rows);
        return which.length ? [{ from: c.from, to: c.to, title: c.title, source: [basename(file), ...c.keys].join(' '), rows, changed: which, edited }] : [];
      });
      const keys = changed.has(file) ? changedKeys(before, head) : [];
      if (changed.has(file) && !writes.has(file)) {
        if (blocks.length) note(file, [], 'the file sits outside a test folder, so the base would read its own copy');
        continue;
      }
      if (blocks.length) add({ rows: [...(entry?.rows ?? []), ...blocks] });
      // A test that only ever takes other lists of the file by name has nothing to do with this one.
      const whole = [...text.matchAll(new RegExp(`\\b${name}\\b(?!\\s*(?:\\.\\w|\\[['"]))`, 'g'))].length > 1;
      const loose = keys.filter((k) => !calls.some((c) => c.name === name && (c.keys[0] ?? '') === k) && (!k || whole || new RegExp(`\\b${k.replace(/\W/g, '\\$&')}\\b`).test(text)));
      if (loose.length) note(file, loose, "no test.each takes them as they are, so it can't tell which case reads them");
    }
  }
}

/** A Gradle test file's build: the folder of its gradlew, its module's test task, and its module's folder; or why it has none. */
export function gradleTask(root: string, path: string): { dir: string; task: string; module: string } | string {
  const by = 'run it on the base by hand';
  const dir = nearest(root, path, ['gradlew']);
  if (dir === null) return `no gradlew above it: ${by}`;
  const module = nearest(root, path, ['build.gradle', 'build.gradle.kts']);
  if (module === null) return `no build.gradle above it: ${by}`;
  const set = /^src\/(\w+)\//.exec(relative(module, path))?.[1];
  if (set?.startsWith('androidTest')) return `an ${set} test needs a device: ${by}`;
  if (set !== 'test') return `it isn't under src/test of its module: ${by}`;
  const build = readFileSync(join(root, module, existsSync(join(root, module, 'build.gradle')) ? 'build.gradle' : 'build.gradle.kts'), 'utf8');
  const android = /^\s*android\s*\{/m.test(build);
  return {
    dir,
    module,
    task: `${relative(dir, module)
      .split(sep)
      .filter(Boolean)
      .map((s) => `:${s}`)
      .join('')}:${android ? 'testDebugUnitTest' : 'test'}`,
  };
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
export const fileLimit = (path: string) => (SLOW.test(path) ? RUST_FILE : FILE);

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
  const gone: string[] = []; // JVM test files the branch deleted or moved: left in the base's tree, a moved class would be declared twice
  for (let i = 0; i < tok.length && tok[i]; ) {
    const s = tok[i++];
    const two = s[0] === 'R' || s[0] === 'C';
    const a = tok[i++];
    const b = two ? tok[i++] : undefined;
    if ((s[0] === 'D' || s[0] === 'R') && langOf(a) === 'jvm' && isTestPath(a)) gone.push(a);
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
  const budget = entries.some((e) => e.runner && SLOW.test(e.path)) ? RUST_BUDGET : BUDGET;
  const deadline = Date.now() + budget * 1000;
  try {
    git(root, 'worktree', 'add', '--detach', '-q', tree, base);
    for (const [p, text] of writes) {
      mkdirSync(dirname(join(tree, p)), { recursive: true });
      if (text !== null) writeFileSync(join(tree, p), text);
      else copyFromHead(root, tree, p);
    }
    for (const p of gone) if (!writes.has(p)) rmSync(join(tree, p), { force: true });
    const gradle = new Map<string, Promise<Gradle>>();
    for (const e of entries) {
      if (!e.runner) {
        verdicts.push({ kind: 'skipped', label: e.path, detail: e.why! });
        continue;
      }
      // Nothing in it to judge: say so without a build (minutes, for a Rust crate).
      if (e.cases?.length === 0 && !e.rows) {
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
      const most = Math.min(limit ?? fileLimit(e.path), left);
      if (e.runner === 'gradle') {
        const g = gradleTask(root, e.path) as Exclude<ReturnType<typeof gradleTask>, string>;
        let run = gradle.get(`${g.dir} ${g.task}`);
        if (!run) {
          const together = entries.filter((o) => o.runner === 'gradle' && o.cases?.length && gradleSame(root, o.path, g));
          gradle.set(`${g.dir} ${g.task}`, (run = runGradle(root, tree, g, together, most, links)));
          const shown = (await run).shown;
          if (shown) console.log(`  ran ${together.map((o) => o.path).join(', ')}: ${shown}`);
        }
        verdicts.push(...judgeGradle(e, await run, show(root, 'HEAD', e.path)!));
        continue;
      }
      const r = await runOne(root, tree, e, cmd, most, links);
      if (typeof r === 'string') verdicts.push({ kind: 'skipped', label: e.path, detail: r });
      else {
        console.log(`  ran ${e.path}${e.spliced ? " (HEAD's test module on the base's code)" : ''}: ${r.shown}`);
        if (e.cases?.length || !e.rows) verdicts.push(...judge(e, r));
        if (e.rows) verdicts.push(...judgeRows(e, r));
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
  const tag = { flag: 'PASSES ON BASE', red: 'red', uncompiled: "can't compile", skipped: 'skipped' };
  for (const v of verdicts) console.log(`${tag[v.kind].padEnd(15)} ${v.label}${v.detail ? `: ${v.detail}` : ''}`);
  const n = (k: Verdict['kind']) => verdicts.filter((v) => v.kind === k).length;
  console.log(`Result: ${n('flag')} pass on the base${n('flag') ? " (findings: fix each test, or say why it's fine)" : ''}, ${n('red')} red, ${n('skipped')} skipped${n('uncompiled') ? `, ${n('uncompiled')} can't compile on the base (not red: no assertion ran)` : ''}`);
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
      // `timeout` signals twice: with nobody listening, even for a moment, the second would end this process halfway through the cleanup.
      for (const s of signals) process.on(s, () => {});
      stop();
      settle();
      reject(new Error(`stopped by ${signal}`));
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;
    for (const s of signals) process.on(s, onSignal); // not once(): it stops listening before it calls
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

/** The base's tree has no installed packages: borrow the worktree's, from the folder up. */
function linkPackages(root: string, tree: string, dir: string, links: string[]): void {
  for (let d = dir; ; d = dirname(d)) {
    const from = join(root, d, 'node_modules');
    const to = join(tree, d, 'node_modules');
    if (existsSync(from) && !existsSync(to)) {
      symlinkSync(from, to);
      links.push(to);
    }
    if (d === '.' || d === '') break;
  }
}

// One line per case on stdout, whatever the project logs. A project that sits outside the base's tree (a Capacitor plugin in the
// borrowed node_modules) builds in the scratch folder, so nothing of the base's lands in the branch's checkout. One that a link in
// node_modules leads back to the branch's own source would be the branch's code under test: refused.
const GRADLE_INIT = `allprojects { p ->
  def at = p.projectDir.canonicalPath
  def own = System.getenv('BASE_CHECK_ROOT') + '/'
  if (at.startsWith(System.getenv('BASE_CHECK_TREE') + '/')) {}
  else if (p.projectDir.path.contains('/node_modules/') && at.startsWith(own) && !at.substring(own.length() - 1).contains('/node_modules/')) throw new GradleException('the build uses the branch\\'s own copy of ' + at.substring(own.length()) + ' (a link in node_modules), not the base\\'s')
  else p.layout.buildDirectory.set(new File(System.getenv('BASE_CHECK_OUT') + p.path.replace(':', '/')))
  p.tasks.withType(Test).configureEach { t ->
    t.outputs.upToDateWhen { false }
    t.outputs.cacheIf { false }
    t.afterTest { d, r ->
      def why = []
      for (def e = r.exception; e != null && why.size() < 10; e = e.cause) why << e.toString()
      println('\\nbase-check-case\\t' + groovy.json.JsonOutput.toJson([d.className, d.name, r.resultType.toString(), why ? why.join('\\n') : null]))
    }
  }
}
`;
type Gradle = { shown: string; why: string | null; run: Run | null; uncompiled: Map<string, string>; unproven: Map<string, string> };

const gradleSame = (root: string, path: string, g: { dir: string; task: string }) => {
  const o = gradleTask(root, path);
  return typeof o !== 'string' && o.dir === g.dir && o.task === g.task;
};

/** The compiler's errors in a failed Gradle run (kotlinc's and javac's), by file. */
export function compileErrors(out: string): Map<string, string> {
  const by = new Map<string, string>();
  for (const line of out.split('\n')) {
    const m = /^e: (?:file:\/\/)?(\/.+?\.(?:kt|java)):(?: \(\d+, \d+\):|\d+:\d+:?)? *(.*)$/.exec(line) ?? /^(\/.+?\.java):\d+: error: (.*)$/.exec(line);
    if (!m) continue;
    const file = line.startsWith('e: file:') ? decodeURI(m[1]) : m[1];
    if (!by.has(file)) by.set(file, m[2].slice(0, 200));
  }
  return by;
}

/** Why a Gradle run that named no case stopped: its "What went wrong", or what gradlew itself said. */
export function gradleError(out: string): string {
  const said = /\* What went wrong:\n([^]*?)(?:\n\s*\n|$)/.exec(out)?.[1];
  return (said ? said.replace(/\s*\n[\s>]*/g, ' ') : firstError(out)).trim().slice(0, 300);
}

/**
 * One module's tests on the base, all its files in one run. A test file that doesn't compile there would stop every other one,
 * so it is taken away and the rest run again. Never the base's version in its place: a helper's old values would judge the new tests.
 */
async function runGradle(root: string, tree: string, g: { dir: string; task: string }, files: Entry[], limit: number, links: string[]): Promise<Gradle> {
  const until = Date.now() + limit * 1000;
  const uncompiled = new Map<string, string>();
  const done = (why: string | null, run: Run | null = null, shown = ''): Gradle => ({ shown, why, run, uncompiled, unproven });
  const unproven = new Map<string, string>();
  const cwd = join(tree, g.dir);
  if (!existsSync(join(cwd, 'gradlew'))) return done('the base has no gradlew here: nothing to run it with');
  linkPackages(root, tree, g.dir, links);
  // What git ignores but the build needs (local.properties, what `cap sync` writes): the branch's own, never its build output.
  for (const p of git(root, 'ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory', '--', g.dir).split('\0')) {
    const rel = p.replace(/\/$/, '');
    if (!rel || /(?:^|\/)(?:build|node_modules|captures|\.\w+)(?:\/|$)|\.(?:apk|aab|log)$/.test(rel) || existsSync(join(tree, rel)) || !existsSync(join(tree, dirname(rel)))) continue;
    symlinkSync(join(root, rel), join(tree, rel));
    links.push(join(tree, rel));
  }
  const init = join(dirname(tree), 'base-check.init.gradle');
  writeFileSync(init, GRADLE_INIT);
  const real = realpathSync(tree);
  const heavy = onPath('citadel-heavy');
  // The scratch tree is here, not on the scheme's CI.
  const env: NodeJS.ProcessEnv = { ...process.env, CITADEL_HEAVY_HERE: '1', BASE_CHECK_TREE: real, BASE_CHECK_ROOT: realpathSync(root), BASE_CHECK_OUT: join(dirname(tree), 'gradle-build') };
  for (;;) {
    const left = files.filter((e) => !uncompiled.has(e.path)); // each round takes at least one file away, so it ends
    if (!left.length) return done(null);
    const filters = left.flatMap((e) => {
      const text = readFileSync(join(tree, e.path), 'utf8');
      const tops = new Set([...casesOf(text, 'jvm').keys()].map((k) => k.split(/[.$]/)[0]));
      return [...tops].flatMap((t) => ['--tests', jvmPackage(text) + t, '--tests', `${jvmPackage(text)}${t}$*`]);
    });
    // No daemon, Gradle's or Kotlin's, outlives the run.
    const args = ['--init-script', init, '--console=plain', '--no-daemon', '--no-configuration-cache', '-Pkotlin.compiler.execution.strategy=in-process', g.task, ...filters];
    const go = () => runGroup([...(heavy ? [heavy] : []), './gradlew', ...args], { cwd, env }, Math.max(1, Math.floor(until - Date.now())));
    const r = await go();
    if (r.missing) return done("gradlew can't be started here");
    const shown = `./gradlew ${[g.task, ...filters].join(' ')}${uncompiled.size ? " (again, without what can't compile there)" : ''}`;
    const out = `${r.stdout}\n${r.stderr}`;
    const run: Run = { status: r.status, out, timedOut: r.timedOut, parsed: true, shown };
    if (r.timedOut) return done(`timed out on the base after ${Math.round(limit)} s, the wait in line for a heavy slot included: not checked`, null, shown);
    const results = parseResults(out);
    if (results.length) {
      // A case red for its data alone: it stops at the first failing row, which may be an old one. With the base's rows it has to pass.
      const full = (e: Entry, name: string) => jvmPackage(readFileSync(join(tree, e.path), 'utf8')) + name;
      const doubt = left.flatMap((e) => [...(e.data ?? [])].filter(([n, d]) => d.same && results.some((x) => x.name === full(e, n) && x.ok === false)).map(([n, d]) => ({ name: full(e, n), file: d.file })));
      if (doubt.length) {
        const kept = [...new Set(doubt.map((d) => d.file))].map((f) => ({ f, head: readFileSync(join(tree, f)), old: show(tree, 'HEAD', f) }));
        for (const k of kept) if (k.old !== null) writeFileSync(join(tree, k.f), k.old);
        const c = await go();
        for (const k of kept) writeFileSync(join(tree, k.f), k.head);
        const old = c.timedOut ? [] : parseResults(c.stdout);
        for (const d of doubt) if (!old.some((x) => x.name === d.name && x.ok === true) || old.some((x) => x.name === d.name && x.ok !== true)) unproven.set(d.name, c.timedOut ? 'the time ran out before it could run there with' : "didn't pass there with");
      }
      return done(null, run, shown);
    }
    const errors = [...compileErrors(out)].map(([f, why]) => [relative(f.startsWith(real) ? real : tree, f), why] as const);
    const ours = errors.filter(([f]) => isTestPath(f) && !f.startsWith('..'));
    if (!errors.length) return done(r.status === 0 ? 'ran no tests on the base' : `Gradle ran no tests on the base, so nothing was checked: ${gradleError(out)}`, null, shown);
    if (ours.length < errors.length) return done(`the base's own code doesn't compile here, so nothing was checked: ${errors.find((e) => !ours.includes(e))!.join(': ')}`, null, shown);
    const away = [...uncompiled.keys()].map((f) => basename(f)).join(', ');
    for (const [f, why] of ours) {
      uncompiled.set(f, why.replace(/\.$/, '') + (away && ` (without ${away}, which doesn't compile there either)`));
      rmSync(join(tree, f));
    }
  }
}

const jvmPackage = (text: string) => {
  const p = /^\s*package\s+([\w.`]+)/m.exec(text)?.[1].replaceAll('`', '');
  return p ? `${p}.` : '';
};

/** One Gradle test file's verdicts from its module's run. */
export function judgeGradle(e: Pick<Entry, 'path' | 'cases' | 'data'>, g: Gradle, text: string): Verdict[] {
  const n = `${e.cases?.length} new or changed case${e.cases?.length === 1 ? '' : 's'}`;
  const broken = g.uncompiled.get(e.path);
  if (broken !== undefined) return [{ kind: 'uncompiled', label: e.path, detail: `it uses something the base lacks (${n} not judged): ${broken}: put the old behaviour behind the new code by hand to see them red` }];
  if (g.why || !g.run) return [{ kind: 'skipped', label: e.path, detail: g.why ?? 'it never ran on the base: not checked' }];
  // Only this file's package: another module file's class can have the same name.
  const pkg = jvmPackage(text);
  const names = (e.cases ?? []).map((c) => pkg + c);
  const data = new Map([...(e.data ?? [])].map(([k, v]) => [pkg + k, v]));
  return names.flatMap((name) => {
    const label = `${e.path} › ${name.slice(pkg.length)}`;
    const doubt = g.unproven.get(name);
    if (doubt) return [{ kind: 'skipped', label, detail: `it fails on the base, but ${doubt} the old rows of ${data.get(name)?.rows}, so nothing shows the new ones are what fails: run it on the base by hand` }];
    return judge({ path: e.path, cases: [name], data, runner: 'gradle' }, g.run!).map((v): Verdict => ({ ...v, label }));
  });
}

async function runOne(root: string, tree: string, e: Entry, cmd: string | null, limit: number, links: string[]): Promise<Run | string> {
  let cwd = tree;
  let argv: string[];
  let report: string | undefined;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // set inside a node --test run, it makes a nested node --test talk to a parent that isn't there
  if (e.runner === 'cmd') {
    // From the tree's root, so a `cd app && …` works; {file} is absolute, so it still points at the file after that cd.
    argv = ['sh', '-c', cmd!.replaceAll('{file}', `'${join(tree, e.path).replace(/'/g, `'\\''`)}'`)];
  } else if (e.runner === 'node' || e.runner === 'vitest') {
    const dir = nearest(root, e.path, ['package.json']) ?? '.';
    cwd = join(tree, dir);
    linkPackages(root, tree, dir, links);
    const file = relative(dir, e.path);
    if (e.runner === 'vitest') {
      const bin = join(cwd, 'node_modules', '.bin', 'vitest');
      if (e.rows) report = join(dirname(tree), 'vitest.json');
      const args = ['run', '--reporter=tap-flat', ...(report ? ['--reporter=json', `--outputFile.json=${report}`, '--includeTaskLocation'] : []), file];
      argv = existsSync(bin) ? [bin, ...args] : ['npx', '--no-install', 'vitest', ...args];
      if (report) rmSync(report, { force: true });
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
  // An option this vitest doesn't know ends it before any test: that is no red either.
  if (report && !existsSync(report) && !timedOut) return `vitest ran without writing a report (it needs a version with --includeTaskLocation): ${firstError(out)}: run it on the base by hand`;
  const parsed = (e.runner !== 'cmd' && e.runner !== 'sh') || parseResults(out).length > 0;
  return { status: r.status, out, timedOut, parsed, report: report && existsSync(report) ? readFileSync(report, 'utf8') : undefined, shown: argv.map((a) => (a.startsWith(tree + '/') ? relative(tree, a) : a.startsWith(root) ? relative(root, a) || '.' : a)).join(' ') };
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
