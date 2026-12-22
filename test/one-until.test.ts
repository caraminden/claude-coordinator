// A guard: test/wait.ts is the one `until` for tests. A file that defines its own copy gets a loop with a different
// timeout and no `what` in its failure; import the shared one instead.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SYNC_OK, syncSpawns } from './sync-spawn.ts';

const dir = import.meta.dirname;
const COPY = /^\s*(?:export\s+)?(?:async\s+)?function\s+until\b|^\s*(?:export\s+)?const\s+until\s*=\s*async\b/;
// rail-browser's `until` polls a page, not a condition: it is a different thing with the same name.
const EXEMPT = new Set(['wait.ts', 'one-until.test.ts', 'rail-browser.test.ts']);

/** "file:line" for each own `until` this text defines. */
export function untilCopies(file: string, text: string): string[] {
  return text.split('\n').flatMap((row, i) => (COPY.test(row) ? [`${file}:${i + 1}`] : []));
}

// An inline poll: a `for`/`while` whose whole body is one sleep, so a timeout falls through and the failure shows up later
// as a vaguer assert. Use `until('<what>', () => cond)`. A loop that polls on purpose for "nothing happened" says so with
// `// poll-ok: <why>` on its row or the row above. A loop with an assert in it (or a block body) fails on its own timeout.
const SLEEP = /^\s*(?:for|while)\s*\(.*\bsetTimeout\b/;
const POLL_OK = /\/\/\s*poll-ok:\s*\S/;

/** "file:line" for each inline sleep-poll loop this text has. */
export function inlinePolls(file: string, text: string): string[] {
  const rows = text.split('\n');
  return rows.flatMap((row, i) => {
    if (!SLEEP.test(row) || /\{\s*$/.test(row) || /\b(?:assert|throw)\b/.test(row)) return [];
    if (POLL_OK.test(row) || POLL_OK.test(rows[i - 1] ?? '')) return [];
    return [`${file}:${i + 1}`];
  });
}

test("no test file defines its own `until`: import it from './wait.ts'", () => {
  const hits = readdirSync(dir)
    .filter((f) => /\.(ts|js)$/.test(f) && !EXEMPT.has(f))
    .flatMap((f) => untilCopies(f, readFileSync(join(dir, f), 'utf8')));
  assert.deepEqual(hits, [], `${hits.join(', ')}: test/wait.ts is the one \`until\`. Import it (import { until } from './wait.ts') and give each wait a \`what\`.`);
});

test('the guard sees both shapes of a copy and leaves the shared one and look-alikes alone', () => {
  assert.deepEqual(untilCopies('a.ts', 'async function until(check: () => boolean) {\n}\nconst until = async (ok) => {};\nfunction until() {}'), ['a.ts:1', 'a.ts:3', 'a.ts:4']);
  assert.deepEqual(untilCopies('a.ts', "import { until } from './wait.ts';\nconst until = performance.now() + 5;\nawait until('x', () => 1);\nconst untilLayer = async () => {};"), []);
});

test("no test file polls with an inline sleep loop: use `until('<what>', () => cond)` from './wait.ts'", () => {
  const hits = readdirSync(dir)
    .filter((f) => /\.(ts|js)$/.test(f) && !EXEMPT.has(f))
    .flatMap((f) => inlinePolls(f, readFileSync(join(dir, f), 'utf8')));
  assert.deepEqual(hits, [], `${hits.join(', ')}: an inline poll loop falls through silently on a timeout. Use until('<what>', () => cond) from ./wait.ts, or mark a deliberate "nothing happened" poll with // poll-ok: <why>.`);
});

test('the inline-poll guard flags sleep loops and leaves look-alikes alone', () => {
  const poll = 'for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));';
  assert.deepEqual(inlinePolls('a.ts', `${poll}\n  while (!ok()) await new Promise((r) => setTimeout(r, 5));\nfor (const end = 1; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 5));`), ['a.ts:1', 'a.ts:2', 'a.ts:3']);
  // a single fixed sleep, a loop that asserts on timeout, a block body, and a marked deliberate poll
  assert.deepEqual(inlinePolls('a.ts', 'await new Promise((r) => setTimeout(r, 200));\nfor (const end = 1; !ok(); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end);\nfor (let i = 0; i < 9; i++) {\n  await new Promise((r) => setTimeout(r, 5));\n}\nfor (const f of fs) await run(f);'), []);
  assert.deepEqual(inlinePolls('a.ts', `// poll-ok: nothing should happen\n${poll}\n${poll} // poll-ok: still nothing`), []);
});

// A sync child that needs an answer from this process freezes the test (test/sync-spawn.ts has the scan). The escapes
// are counted like `timing-ok`, so a new one shows up here.
const SYNC_OKS: Record<string, number> = { 'citadel-android.test.ts': 4 };

test('no test runs a sync child against a server in its own process', () => {
  const files = readdirSync(dir).filter((f) => /\.(ts|js)$/.test(f));
  const hits = files.flatMap((f) => syncSpawns(readFileSync(join(dir, f), 'utf8')).map((line) => `${f}:${line}`));
  assert.deepEqual(hits, [], `${hits.join(', ')}: use \`spawn\` and await it: this process serves what the child loads. A child that never waits on it takes // sync-ok: <why> on the row or the row above.`);
  // any row, a trailing mark included; this file and the scan quote the mark, so they are not counted
  const marks = files.flatMap((f) => {
    if (f === 'one-until.test.ts' || f === 'sync-spawn.ts') return [];
    const n = readFileSync(join(dir, f), 'utf8')
      .split('\n')
      .filter((row) => SYNC_OK.test(row)).length;
    return n ? [[f, n] as const] : [];
  });
  assert.deepEqual(Object.fromEntries(marks), SYNC_OKS, 'the count of // sync-ok marks changed: put the new count in SYNC_OKS, in one-until.test.ts');
});

test('the sync-spawn guard sees the freezing shapes and leaves the rest alone', () => {
  const server = 'const app = await serve(handler);\nconst base = app.base;\n';
  // ui-measure's command-line test: as it froze, and as it is
  assert.deepEqual(syncSpawns(`${server}const r = spawnSync(process.execPath, [script, base + '/signin']);`), [3]);
  assert.deepEqual(syncSpawns(`${server}execFile(process.execPath, [script, base + '/signin'], done);`), []);
  // through a port, an env object, a template and a helper
  assert.deepEqual(syncSpawns("const s = createServer(h).listen(0);\nconst env = {\n  ...process.env,\n  URL: `http://x:${(s.address() as AddressInfo).port}`,\n};\nexecFileSync('sh', ['-c', 'x'], { env: { ...env } });"), [6]);
  assert.deepEqual(syncSpawns(`${server}const run = (...a: string[]) => spawnSync('node', a);\nrun(base);`), [4]);
  // block bodies (a helper, a factory), an aliased server, a destructured port, a ternary and env set after
  assert.deepEqual(syncSpawns(`${server}const run = (a: string) => {\n  log(a);\n  return spawnSync('node', [a]);\n};\nrun(base);`), [7]);
  assert.deepEqual(syncSpawns(`${server}function run(a: string) {\n  return spawnSync('node', [a]);\n}\nrun(base);`), [4 + 2]);
  assert.deepEqual(syncSpawns("async function start() {\n  const s = createServer(h);\n  return { url: u(s) };\n}\nconst { url } = await start();\nspawnSync('curl', [url]);"), [6]);
  assert.deepEqual(syncSpawns("const { server: mandate, seen } = standInMandate('m', answer);\nspawnSync('curl', [String(mandate.address())]);"), [2]);
  assert.deepEqual(syncSpawns("const m = standInMandate('m', answer);\nspawnSync('curl', [String(m.server.address())]);"), [2]);
  assert.deepEqual(syncSpawns("const srv = createServer(h);\nconst { port: p } = srv.address() as AddressInfo;\nspawnSync('curl', ['x:' + p]);"), [3]);
  assert.deepEqual(syncSpawns(`${server}spawnSync('curl', [x ? base : 'y']);\nspawnSync('git', [], { env: { base: 'main' } });`), [3]);
  assert.deepEqual(syncSpawns(`${server}const env = { ...process.env };\nenv.URL = base;\nspawnSync('sh', ['x'], { env });`), [5]);
  assert.deepEqual(syncSpawns("const url = (await serve(h)).base;\nspawnSync('curl', [url]);"), [2]);
  assert.deepEqual(syncSpawns("const { base: target } = await serve(h);\ncp.spawnSync('curl', [target]);"), [2]);
  assert.deepEqual(syncSpawns(`${server}const e = build(base);\nspawnSync('x', [], { env: e });\n/*`), []);
  assert.deepEqual(syncSpawns("const port = await tmp.serve(api);\nspawnSync('curl', ['x:' + port]);"), [2]);
  assert.deepEqual(syncSpawns("import { createServer as listen } from 'node:net';\nconst s = listen(h);\nspawnSync('curl', [s.address()]);"), [3]);
  // a file's own `serve` isn't a server, and a trailing mark counts as one
  assert.deepEqual(syncSpawns("function serve(x) {\n  return x;\n}\nconst a = serve(1);\nspawnSync('curl', [a.base]);"), []);
  assert.deepEqual(syncSpawns(`${server}spawnSync('echo', [base]); // sync-ok: only prints it`), []);
  // no address handed over, a server in its own process, a name from another block, and a marked call
  assert.deepEqual(syncSpawns(`${server}spawnSync('git', ['init']);`), []);
  assert.deepEqual(syncSpawns("const srv = await bootServer();\nspawnSync('curl', [srv.base]);"), []);
  assert.deepEqual(syncSpawns("test('a', async () => {\n  const url = (await serve(h)).base;\n  const { base } = await serve(h);\n});\ntest('b', () => {\n  const base = 'main';\n  spawnSync('git', [base]);\n});"), []);
  assert.deepEqual(syncSpawns(`${server}// sync-ok: the child only prints it\nspawnSync('echo', [base]);`), []);
});

// ---- Flake-prone patterns (#1442): counted per file, never allowed to rise ----
// Five patterns that make a test pass or fail by timing. test/flake-baseline.json holds today's count per file and
// pattern (`n` bare hits, `ok` hits with a `// timing-ok: <why>` on the row or the row above). A count that rises, or a new
// file with any, fails. A drop passes with a note (so a flake fix never goes red on a file it didn't touch): lower the numbers
// when convenient with `FLAKE_BASELINE=write node test/one-until.test.ts`, and commit the JSON. The baseline is keyed by file
// name: after a `git mv` of a test file, regenerate it.
export const FLAKE_RULES: Record<string, { re: (row: string) => boolean; why: string }> = {
  sleep: {
    re: (r) => /\bawait\b.*\bsetTimeout\b|\bawait\s+(?:sleep|delay|nap|pause)\w*\(\s*\d/.test(r),
    why: "a bare sleep guesses how long the thing takes. Wait on its done signal: until('<what>', () => cond) from ./wait.ts; to show nothing happens, use holds('<what>', () => stillTrue, { after: () => secondActionSeen }) from ./holds.ts.",
  },
  elapsed: {
    re: (r) => /\bassert\b.*(?:(?:Date|performance).now\(\)\s*-(?!\s*(?:Date\.parse|new Date))|\belapsed\w*|\btook\w*|\bwaitedMs\b|\bduration\w*|\.ms\b)[^;]*?<=?\s*\d/.test(r),
    why: 'asserting that something was fast fails on a busy box. A deadline means "it hung": give until(..) the wait, or inject a clock and assert on its ticks.',
  },
  freePort: {
    re: (r) => /\bfreePort\(/.test(r),
    why: 'a picked port can be taken between the pick and the bind. Listen on port 0 and read the port the server reports.',
  },
  shortUntil: {
    re: (r) => {
      // the number is the call's own deadline: it follows the closed predicate (`)`, `}`, a quote), not a `, 200)` inside it
      const m = /\buntil\(.*[)}\]'"`]\s*,\s*(\d[\d_]*)\s*(?:,\s*\(\)\s*=>.*)?\)\s*(?:\.catch\(.*\))?[;,)]*\s*(?:\/\/.*)?$/.exec(r);
      const ms = m ? Number(m[1].replace(/_/g, '')) : 0;
      return ms >= 100 && ms < 30_000;
    },
    why: 'a deadline under until\'s 30 s default fails when the box is loaded. Drop the number; a deadline means "it hung".',
  },
  rmTemp: {
    re: (r) => /\brmSync\(.*recursive:\s*true/.test(r),
    why: 'a hand-rolled recursive delete skips the leak check and races a child still writing. Let bootServer or stopTurns (./helpers.ts) tear down.',
  },
};
const TIMING_OK = /\/\/\s*timing-ok:\s*\S/;
const BASELINE = join(dir, 'flake-baseline.json');
const FLAKE_EXEMPT = new Set(['wait.ts', 'holds.ts', 'helpers.ts', 'one-until.test.ts']);

type Counts = Record<string, { n: number; ok: number }>;
type Hits = Record<string, { bare: number[]; ok: number[] }>;

/** Per pattern, the 1-based rows with a bare hit and the rows with a `timing-ok` escape. */
export function flakeHits(text: string): Hits {
  const rows = text.split('\n');
  const out: Hits = {};
  // rmTemp only counts in a file that boots a server: a plain unit test's own temp dir is fine (Cara, 2026-11-21, card on the guard)
  const boots = /\bbootServer\b/.test(text);
  rows.forEach((row, i) => {
    if (/^\s*\/\//.test(row)) return;
    for (const [name, rule] of Object.entries(FLAKE_RULES)) {
      if (name === 'rmTemp' && !boots) continue;
      if (!rule.re(row)) continue;
      const escaped = TIMING_OK.test(row) || TIMING_OK.test(rows[i - 1] ?? '');
      (out[name] ??= { bare: [], ok: [] })[escaped ? 'ok' : 'bare'].push(i + 1);
    }
  });
  return out;
}

function flakeScan(): Record<string, Hits> {
  const all: Record<string, Hits> = {};
  for (const f of readdirSync(dir).sort()) {
    if (!/\.(ts|js)$/.test(f) || FLAKE_EXEMPT.has(f)) continue;
    const h = flakeHits(readFileSync(join(dir, f), 'utf8'));
    if (Object.keys(h).length) all[f] = h;
  }
  return all;
}

const toCounts = (all: Record<string, Hits>): Record<string, Counts> => Object.fromEntries(Object.entries(all).map(([f, h]) => [f, Object.fromEntries(Object.entries(h).map(([p, v]) => [p, { n: v.bare.length, ok: v.ok.length }]))]));

/** Rises only: a count over the baseline names its rows. A drop or a changed escape count is a `note`, never a failure. */
export function flakeProblems(all: Record<string, Hits>, base: Record<string, Counts>, notes: string[] = []): string[] {
  const problems: string[] = [];
  const files = new Set([...Object.keys(all), ...Object.keys(base)]);
  for (const f of [...files].sort()) {
    for (const p of Object.keys(FLAKE_RULES)) {
      const have = all[f]?.[p] ?? { bare: [], ok: [] };
      const was = base[f]?.[p] ?? { n: 0, ok: 0 };
      if (have.bare.length > was.n) {
        const rows = have.bare.map((l) => `${f}:${l}`).join(', ');
        problems.push(`${rows}: ${have.bare.length} \`${p}\` hits, the baseline allows ${was.n}. ${FLAKE_RULES[p].why} If it truly must stay, add \`// timing-ok: <why>\` on its row or the row above.`);
      } else if (have.bare.length < was.n || have.ok.length !== was.ok) {
        notes.push(`${f}: \`${p}\` is now ${have.bare.length} (+${have.ok.length} timing-ok), the baseline has ${was.n} (+${was.ok})`);
      }
    }
  }
  return problems;
}

if (process.env.FLAKE_BASELINE === 'write') {
  writeFileSync(BASELINE, `${JSON.stringify(toCounts(flakeScan()), null, 1)}\n`);
  console.log(`wrote ${BASELINE}`);
}

test('no test file adds a timing-dependent pattern past test/flake-baseline.json (rules: .claude/rules/tests.md)', () => {
  const base = JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, Counts>;
  const notes: string[] = [];
  const problems = flakeProblems(flakeScan(), base, notes);
  if (notes.length) console.log(`flake baseline can be lowered (FLAKE_BASELINE=write node test/one-until.test.ts):\n${notes.join('\n')}`);
  assert.deepEqual(problems, [], `\n${problems.join('\n')}\n`);
});

test('the flake guard finds each pattern, honours timing-ok, and holds the number down', () => {
  const text = [
    'await new Promise((r) => setTimeout(r, 50));',
    'assert.ok(Date.now() - t0 < 3000, "fast");',
    'const port = await freePort();',
    "await until('x', () => ok(), 5_000);",
    'rmSync(root, { recursive: true, force: true });',
    "await until('x', () => buf.slice(0, 200).includes('a'));",
    'assert.ok(Date.now() - Date.parse(r.at) < 60_000);',
    '// timing-ok: the sleep is the thing under test',
    'await new Promise((r) => setTimeout(r, 50));',
    "await until('x', () => a.slice(0, 2));",
    "await until('x', () => ok(), 60_000);",
    '// await new Promise((r) => setTimeout(r, 50));',
  ].join('\n');
  assert.deepEqual(flakeHits('rmSync(d, { recursive: true, force: true });'), {}, 'a file with no bootServer may clean its own temp dir');
  const h = flakeHits(`${text}\n// a file that uses bootServer`);
  assert.deepEqual(Object.fromEntries(Object.entries(h).map(([p, v]) => [p, [v.bare, v.ok]])), {
    sleep: [[1], [9]],
    elapsed: [[2], []],
    freePort: [[3], []],
    shortUntil: [[4], []],
    rmTemp: [[5], []],
  });
  const base = toCounts({ 'a.ts': h });
  assert.deepEqual(flakeProblems({ 'a.ts': h }, base), []);
  assert.match(flakeProblems({ 'a.ts': h, 'b.ts': h }, base).join('\n'), /b\.ts:1.*sleep.*until\(/);
  // a drop passes and says so
  const notes: string[] = [];
  assert.deepEqual(flakeProblems({}, base, notes), []);
  assert.match(notes.join('\n'), /a\.ts: `sleep` is now 0/);
});
