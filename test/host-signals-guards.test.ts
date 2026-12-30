// The static halves of test/host-signals.test.ts (#1485, #1536), split out in #1621 so they run on every citadel-test run
// (tools/always-tests.txt): they read every file of the repo, so no map picks them, and they take well under a second.
// The tests that boot a server stay in host-signals.test.ts, on the map.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { REPO, TEST_ZONE } from './helpers.ts';

// The booted check above only sees what runs at boot and on those two pages; this one sees every reader in the code.
const HOST_READ = /\/proc\/(pressure|loadavg|meminfo|stat['/`]|self\/cgroup)|\/sys\/fs\/cgroup|\b(loadavg|availableParallelism|cpus|freemem|totalmem)\b[^\n]*from 'node:os'|from 'node:os'[^\n]*\b(loadavg|availableParallelism|cpus|freemem|totalmem)\b/;
const OK = /\/\/\s*host-signal-ok:\s*\S/;

/** "file:line" for each row that reads a host signal itself, without a `// host-signal-ok: <why>` on the row. */
export function directReads(file: string, text: string): string[] {
  return text.split('\n').flatMap((row, i) => (HOST_READ.test(row) && !OK.test(row) && !/^\s*(\/\/|\*|\/\*)/.test(row) ? [`${file}:${i + 1}`] : []));
}

const walk = (dir: string): string[] => readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.ts$/.test(e.name) ? [join(dir, e.name)] : []));

test('the server reads host signals only through src/host-signals.ts', () => {
  assert.deepEqual(directReads('a.ts', "import { loadavg } from 'node:os';\nreadFile('/proc/pressure/cpu');\nreadFile('/proc/stat')\n// /proc/loadavg in prose\nx('/sys/fs/cgroup'); // host-signal-ok: a test\nimport { homedir } from 'node:os';"), ['a.ts:1', 'a.ts:2', 'a.ts:3']);
  const hits = [...walk('src'), 'server.ts'].filter((f) => f !== join('src', 'host-signals.ts')).flatMap((f) => directReads(f, readFileSync(join(REPO, f), 'utf8')));
  assert.deepEqual(hits, [], 'read it through src/host-signals.ts, or say why not with // host-signal-ok: <why>');
});

/** "file:line" for each spawn of server.ts whose call (up to its first `})`) doesn't set CITADEL_HOST_SIGNALS: 'fixed' and CITADEL_TEST_NO_SYNC: '1' (src/host-signals.ts) and hand it the test's CITADEL_ZONE. */
export function unpinnedStarts(file: string, text: string): string[] {
  return [...text.matchAll(/spawn\([^\n]*server\.ts'/g)].flatMap((m) => {
    const end = text.indexOf('})', m.index);
    const call = text.slice(m.index, end === -1 ? undefined : end);
    return call.includes("CITADEL_HOST_SIGNALS: 'fixed'") && call.includes("CITADEL_TEST_NO_SYNC: '1'") && call.includes('CITADEL_ZONE: ') ? [] : [`${file}:${text.slice(0, m.index).split('\n').length}`];
  });
}

test('every test that starts server.ts itself pins its host signals, skips the disk syncs and hands it its zone', () => {
  assert.deepEqual(
    unpinnedStarts(
      'a.ts',
      "spawn(node, [join(r, 'server.ts')], {\n  env: { PORT: '0' },\n});\nspawn(node, [join(r, 'server.ts')], { env: { CITADEL_HOST_SIGNALS: 'fixed', CITADEL_TEST_NO_SYNC: '1', CITADEL_ZONE: TEST_ZONE } });\nspawn(node, ['-e', `spawn(x, [${s(join(r, 'server.ts'))}], { env: {} })`]); // CITADEL_HOST_SIGNALS: 'fixed', CITADEL_TEST_NO_SYNC: '1', CITADEL_ZONE: \nspawn(node, [join(r, 'server.ts')], { env: { CITADEL_HOST_SIGNALS: 'fixed', CITADEL_TEST_NO_SYNC: '1' } });\nspawn(node, [join(r, 'server.ts')], { env: { CITADEL_HOST_SIGNALS: 'fixed', CITADEL_ZONE: TEST_ZONE } });",
    ),
    ['a.ts:1', 'a.ts:5', 'a.ts:6', 'a.ts:7'],
  );
  const missing = readdirSync(join(REPO, 'test'))
    .filter((f) => f.endsWith('.ts') && f !== 'host-signals.test.ts' && f !== 'host-signals-guards.test.ts')
    .flatMap((f) => unpinnedStarts(join('test', f), readFileSync(join(REPO, 'test', f), 'utf8')));
  assert.deepEqual(missing, [], "start it with bootServer, or put CITADEL_HOST_SIGNALS: 'fixed', CITADEL_TEST_NO_SYNC: '1' and CITADEL_ZONE: TEST_ZONE in its env");
});

test('nothing outside test/ turns the database syncs off: not the live server, a deploy, the boot check or a dev copy', () => {
  // src/host-signals.ts reads the switch; src/previews.ts hands a test server's own on to its previews.
  const files = execFileSync('git', ['grep', '-liE', 'CITADEL_TEST_NO_SYNC|synchronous *= *(OFF|0)', '--', '.', ':!test', ':!docs', ':!*.json', ':!*.md'], { cwd: REPO, encoding: 'utf8' });
  assert.deepEqual(files.trim().split('\n'), ['src/host-signals.ts', 'src/previews.ts']);
});

// #2914 (#2895): the server imports a few public/ modules, and whatever those import loads with them. One that names the real
// Pacific zone (base.js's formatter) reads the box's day at boot, which only host-signals.test.ts caught, in CI.
/** The public/ files that the given server files load, directly or through another import, that name the Pacific zone. */
export function pacificLoads(files: string[], read: (file: string) => string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const visit = (file: string, via: string) => {
    const text = read(file);
    for (const m of text.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'";]*?\bfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]/gm)) {
      const dep = join(dirname(file), m[1] ?? m[2]);
      if (seen.has(dep) || !dep.startsWith('public/')) continue;
      seen.add(dep);
      if (/America\/Los_Angeles/.test(read(dep))) out.push(`${via || file} loads ${dep}`); // pacific-ok: the zone looked for
      visit(dep, via || file);
    }
  };
  for (const f of files) visit(f, '');
  return out;
}

test('the server loads no public/ module that names the real Pacific zone', () => {
  const read = (f: string) => readFileSync(join(REPO, f), 'utf8');
  assert.deepEqual(pacificLoads(['server.ts', ...walk('src')], read), [], 'copy the one function into src/ instead (src/time-log.ts does)');
  const fake: Record<string, string> = {
    'src/a.ts': "import { x } from '../public/b.js';\n",
    'public/b.js': "import { y } from './c.js';\n",
    'public/c.js': "export const y = new Intl.DateTimeFormat('en', { timeZone: 'America/Los_Angeles' });\n", // pacific-ok: a fixture
    'src/d.ts': "import type { T } from '../public/c.js';\n",
  };
  assert.deepEqual(
    pacificLoads(['src/a.ts', 'src/d.ts'], (f) => fake[f]),
    ['src/a.ts loads public/c.js'],
  );
});
