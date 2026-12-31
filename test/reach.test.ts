import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { affected, parseMap } from '../tools/affected.ts';
import { back, changesOf, hunks, reach, type Change, type Reads } from '../tools/reach.ts';
import { merge, type Reach } from '../tools/test-reads.ts';
import { scriptEnv } from './script-env.ts';
import { jsonLines, tempRoot } from './helpers.ts';

// tools/reach.ts (#3209): citadel-test's picks from what each test really runs and reads, as the nightly record has it.
const repo = join(import.meta.dirname, '..');
const scratch = tempRoot('reach-');
after(() => scratch.teardown());

// The ships of Dec 28 to 31 whose tests only CI ran, each with the change that should have picked the test and the
// record's lines for it: a function's or a text's readers as whether the test is one (`me`) and how many there are.
type Crowd = { me: boolean; n: number } | number;
type Miss = { ship: number; test: string; secs: number; change: Change; files: Record<string, { read: Crowd; fns: [number, number, Crowd][] }> };
const misses: Miss[] = JSON.parse(readFileSync(join(import.meta.dirname, 'reach-misses.json'), 'utf8'));
for (const m of misses)
  test(`#${m.ship}'s change picks ${m.test}`, () => {
    const tests = [m.test, ...Array.from({ length: 200 }, (_, i) => `test/other${i}.test.ts`)];
    const crowd = (c: Crowd) => (typeof c === 'number' ? c : Array.from({ length: c.n }, (_, i) => (c.me ? i : i + 1)));
    const files: Reads['files'] = Object.fromEntries(Object.entries(m.files).map(([p, f]) => [p, { read: crowd(f.read) as number[], child: [], fns: f.fns.map(([a, b, c]): [number, number, number[] | number] => [a, b, crowd(c)]) }]));
    assert.ok(reach({ sha: '', at: 0, tests, secs: [m.secs, ...tests.slice(1).map(() => 1)], files }, [m.change], () => []).has(m.test));
  });

test('the two misses no reach shows: a server type imported into a page, and a message kept in the queue', () => {
  const typed = reach({ sha: '', at: 0, tests: ['test/typecheck.test.ts'], secs: [39], files: {} }, [{ path: 'public/selectact.js', added: false, lines: [], newImport: true }], () => []);
  assert.ok(typed.has('test/typecheck.test.ts'));
  const map = parseMap(readFileSync(join(repo, 'tools', 'affected-map.txt'), 'utf8'));
  assert.ok(affected(map, ['src/minion-queue.ts'], ['test/secrets.test.ts'], repo, true).run.some((r) => r.test === 'test/secrets.test.ts'));
});

const rec = (over: Partial<Reads['files'][string]>, secs = [1, 1, 30]): Reads => ({ sha: '', at: 0, tests: ['test/a.test.ts', 'test/b.test.ts', 'test/slow.test.ts'], secs, files: { 'src/x.ts': { read: [], child: [], fns: [], ...over } } });
const at = (l: number, n = 1): Change => ({ path: 'src/x.ts', added: false, lines: [[l, n]], newImport: false });
const picks = (r: Reads, c: Change) => [...reach(r, [c], () => []).keys()];

test('a changed line picks the tests that ran the innermost function around it, not those that ran the file', () => {
  const r = rec({
    fns: [
      [1, 50, [0, 1, 2]],
      [10, 20, [1]],
      [12, 13, []],
    ],
  });
  assert.deepEqual(picks(r, at(12)), ['test/b.test.ts'], 'the arrow no test ran leaves it to the function that holds it');
  assert.deepEqual(picks(r, at(20, 0)), ['test/a.test.ts', 'test/b.test.ts', 'test/slow.test.ts'], 'lines put after a function belong to what holds both sides');
});

test('a test many share, or a slow one several share, is left to CI', () => {
  const many = { sha: '', at: 0, tests: Array.from({ length: 80 }, (_, i) => `test/t${i}.test.ts`), secs: Array(80).fill(1), files: { 'src/x.ts': { read: [], child: [], fns: [[1, 9, Array.from({ length: 80 }, (_, i) => i)] as [number, number, number[]]] } } };
  assert.deepEqual(picks(many, at(5)), []);
  assert.deepEqual(picks(rec({ read: [0, 1, 2] }, [1, 1, 100]), at(5)), ['test/a.test.ts', 'test/b.test.ts']);
});

test('lines are looked up where the recorded file had them', () => {
  // Recorded, then main put 3 lines after line 2, and the branch rewrote what was line 10 and deleted line 20.
  const since = hunks('@@ -2,0 +3,3 @@\n@@ -10 +13 @@\n@@ -20 +22,0 @@\n');
  assert.deepEqual(back([[13, 1]], since), [[10, 1]]);
  assert.deepEqual(back([[22, 0]], since), [[20, 1]]);
  assert.deepEqual(back([[30, 1]], since), [[28, 1]]);
  assert.deepEqual(back([[1, 1]], since), [[1, 1]]);
});

test('the parts merge into one record: a file a test also ran is not text it reads', () => {
  const part = (over: Partial<Reach>): Reach => ({ test: 'test/a.test.ts', ok: true, secs: 1, own: [], child: [], fn: {}, all: {}, ...over });
  const all = { 'src/x.ts': ['1-9', '2-3'] };
  const r = merge([part({ own: ['src/x.ts', 'src/y.ts'], fn: { 'src/x.ts': ['1-9'] }, all }), part({ test: 'test/b.test.ts', child: ['src/y.ts'], fn: { 'src/x.ts': ['1-9', '2-3'] }, all })], 'abc', 5);
  assert.deepEqual(r.files, {
    'src/y.ts': { read: [0], child: [1], fns: [] },
    'src/x.ts': {
      read: [],
      child: [],
      fns: [
        [1, 9, [0, 1]],
        [2, 3, [1]],
      ],
    },
  });
});

test('recorded and picked for real: a run function, a text read, and an untracked file', () => {
  const root = scratch.path('proj');
  const put = (f: string, text: string) => (mkdirSync(dirname(join(root, f)), { recursive: true }), writeFileSync(join(root, f), text));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root, encoding: 'utf8' });
  for (const f of ['test-reads.ts', 'test-reads-hook.cjs', 'reach.ts']) {
    mkdirSync(join(root, 'tools'), { recursive: true });
    cpSync(join(repo, 'tools', f), join(root, 'tools', f));
  }
  put('package.json', '{"type":"module"}');
  put('src/x.ts', 'export function one() {\n  return 1;\n}\nexport function two() {\n  return 2;\n}\n');
  for (const f of ['p', 'q', 'r']) put(`public/${f}.js`, 'export {};\n');
  put('test/one.test.ts', "import { test } from 'node:test';\nimport { one } from '../src/x.ts';\ntest('1', () => void one());\n");
  put('test/two.test.ts', "import { test } from 'node:test';\nimport { two } from '../src/x.ts';\ntest('2', () => void two());\n");
  put('test/scan.test.ts', "import { test } from 'node:test';\nimport { readdirSync, readFileSync } from 'node:fs';\ntest('s', () => { for (const f of readdirSync('public')) readFileSync(`public/${f}`, 'utf8'); });\n");
  git('init', '-qb', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const env = scriptEnv({ TMPDIR: scratch.dir, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined });
  const node = (more: Record<string, string>, ...args: string[]) => {
    const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...env, ...more } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const parts = scratch.path('parts.jsonl');
  const out = scratch.path('reads.json.gz');
  node({}, 'tools/test-reads.ts', 'record', parts, '0/1');
  node({}, 'tools/test-reads.ts', 'merge', out, parts);
  // A recorder that broke is refused, so the last good record stays.
  const lines: Record<string, unknown>[] = jsonLines(parts);
  const refused = (change: Record<string, unknown>) => {
    const bad = scratch.path('bad.jsonl');
    writeFileSync(bad, lines.map((l) => JSON.stringify({ ...l, ...change })).join('\n'));
    const r = spawnSync(process.execPath, ['tools/test-reads.ts', 'merge', scratch.path('bad.json.gz'), bad], { cwd: root, encoding: 'utf8', env });
    assert.equal(r.status, 1, r.stdout);
    return r.stderr;
  };
  assert.match(refused({ ok: false }), /failed or ran nothing while recorded/);
  assert.match(refused({ all: {}, fn: {} }), /failed or ran nothing while recorded/);
  assert.match(refused({ own: [] }), /no test read a file/);
  git('checkout', '-qb', 'work');
  const pick = () =>
    node({ CITADEL_TEST_READS: out }, 'tools/reach.ts', '--root', root)
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('\t').slice(0, 2).join(' '));
  assert.deepEqual(pick(), [], 'nothing changed');
  // Lines above it moved, committed, and the change itself not.
  put('src/x.ts', '// a word\n// and another\nexport function one() {\n  return 1;\n}\nexport function two() {\n  return 2;\n}\n');
  git('commit', '-qam', 'words');
  put('src/x.ts', readFileSync(join(root, 'src/x.ts'), 'utf8').replace('return 2', 'return 1 + 1'));
  assert.ok(pick().includes('run test/two.test.ts'));
  assert.deepEqual(changesOf(root, 'HEAD')[0].lines, [[7, 1]]);
  git('checkout', '-q', 'main', '--', 'src/x.ts');
  put('public/new.js', 'export {};\n');
  assert.deepEqual(pick(), ['run test/scan.test.ts'], 'a new file is read by the test that reads every one beside it');
  const old = JSON.parse(gunzipSync(readFileSync(out)).toString());
  writeFileSync(out, gzipSync(JSON.stringify({ ...old, at: Date.now() - 9 * 86_400_000 })));
  assert.match(pick()[0], /^note the record of what tests reach is 9 days old/);
});

test("the record comes from the server by the turn's key, and none, a refusal or no answer is a note", async () => {
  const root = scratch.path('fetch');
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/x.ts'), 'export const x = 1;\n');
  writeFileSync(join(root, 'test/x.test.ts'), '');
  git('add', '-A');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'src/x.ts'), 'export const x = 2;\n');
  const record: Reads = { sha: git('rev-parse', 'HEAD'), at: Date.now(), tests: ['test/x.test.ts'], secs: [1], files: { 'src/x.ts': { read: [0], child: [], fns: [] } } };
  const asked: string[] = [];
  let status = 200;
  const server = createServer((req, res) => {
    asked.push(`${req.headers.authorization} ${req.url}`);
    // As the real route does: a redirect to the file itself.
    if (status === 200 && req.url!.includes('/latest?')) return res.writeHead(302, { location: '/file' }).end();
    res.writeHead(status).end(status === 200 ? gzipSync(JSON.stringify(record)) : '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pick = async (more: Record<string, string> = {}) => {
    const env = scriptEnv({ TMPDIR: scratch.dir, NODE_TEST_CONTEXT: undefined, CITADEL_TEST_READS: undefined, COORDINATOR_API: api, COORDINATOR_TOKEN: 'key', COORDINATOR_PROJECT: '7', ...more });
    return (await promisify(execFile)(process.execPath, [join(import.meta.dirname, '../tools/reach.ts'), '--root', root], { env })).stdout;
  };
  try {
    assert.match(await pick(), /^run\ttest\/x\.test\.ts\t/);
    assert.deepEqual(asked, ['Bearer key /api/projects/7/ci-files/latest?workflow=test-reads.yml&name=test-reads.json.gz', 'Bearer key /file']);
    status = 404;
    assert.match(await pick(), /^note\tno record .*makes it nightly/);
    status = 403;
    assert.match(await pick(), /^note\tno record .*the server said 403/);
  } finally {
    await new Promise((r) => server.close(r));
  }
  assert.match(await pick(), /^note\tno record .*didn't answer/);
  assert.match(await pick({ COORDINATOR_TOKEN: '' }), /^note\tno record .*isn't a turn/);
});
