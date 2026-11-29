import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SCRIPT_ENV, offlineEnv, scriptEnv } from './script-env.ts';

const root = join(import.meta.dirname, '..');
const tools = join(root, 'tools');

test('scriptEnv drops every variable the scripts export and keeps the rest', () => {
  for (const name of SCRIPT_ENV) process.env[name] = 'leaked';
  process.env.SCRIPT_ENV_KEEP = 'yes';
  try {
    const env = scriptEnv({ EXTRA: 'x' });
    for (const name of SCRIPT_ENV) assert.equal(env[name], undefined, `${name} leaked`);
    assert.equal(env.SCRIPT_ENV_KEEP, 'yes');
    assert.equal(env.EXTRA, 'x');
  } finally {
    for (const name of SCRIPT_ENV) delete process.env[name];
    delete process.env.SCRIPT_ENV_KEEP;
  }
});

test("scriptEnv drops a person's own DEPLOY_*, LAND_* and CITADEL_HEAVY_* knobs, and extra can still set them", () => {
  const knobs = { DEPLOY_BACKUPS: '5', LAND_CI_TIMEOUT: '1', CITADEL_HEAVY_SLOTS: '1' };
  Object.assign(process.env, knobs);
  try {
    const env = scriptEnv();
    for (const name of Object.keys(knobs)) assert.equal(env[name], undefined, `${name} leaked`);
    const set = scriptEnv({ DEPLOY_BACKUPS: '2', LAND_CI_TIMEOUT: '9' });
    assert.equal(set.DEPLOY_BACKUPS, '2');
    assert.equal(set.LAND_CI_TIMEOUT, '9');
    assert.equal(set.CITADEL_HEAVY_SLOTS, undefined);
  } finally {
    for (const name of Object.keys(knobs)) delete process.env[name];
  }
});

test('the list covers everything the scripts export or pass to a child by assignment', () => {
  const found = new Set<string>();
  for (const f of readdirSync(tools).filter((n) => n === 'citadel-heavy' || n.endsWith('.sh'))) {
    const text = readFileSync(join(tools, f), 'utf8');
    // `export NAME=...` and `NAME=value command` / `LAND_REBASED=1 exec ...` prefixes on a DEPLOY_/LAND_/CITADEL_ name, the
    // command on the same line and a quoted value read as one word (a plain `NAME='a b'` sets nothing for a child).
    for (const m of text.matchAll(/^[^#\n]*?(?:\bexport\s+|(?:^|[;&|]\s*|\bif\s+!\s+|\s)(?=(?:DEPLOY|LAND|CITADEL)_\w+=(?:'[^'\n]*'|"[^"\n]*"|[^\s'"])+[ \t]+[./"$\w]))((?:DEPLOY|LAND|CITADEL)_\w+)=/gm)) found.add(m[1]);
  }
  // CITADEL_NODE and NODE_OPTIONS come from citadel-node, which every test already runs under on purpose.
  found.delete('CITADEL_NODE');
  // land.local.sh's `CITADEL_TOOLS=$(cd "…" && pwd)`: a plain variable whose `$(…)` has spaces, not a prefix on a command.
  found.delete('CITADEL_TOOLS');
  for (const name of found) assert.ok((SCRIPT_ENV as readonly string[]).includes(name), `tools/ sets ${name} for its children: add it to SCRIPT_ENV (test/script-env.ts), or say why not`);
});

// The suites that really run these scripts (the others only name their paths, or stand in for them). A new suite that
// runs one belongs here. Split suites build their env once, in a fixture of their own that they import.
const FIXTURES = ['land-fixture.ts', 'land-recover-fixture.ts', 'scheme-setup-land-fixture.ts'];
const RUNS_SCRIPTS = [
  'land.test.ts',
  'land-2.test.ts',
  'land-3.test.ts',
  'land-4.test.ts',
  'land-github.test.ts',
  'land-deploy.test.ts',
  'land-queue.test.ts',
  'land-recover.test.ts',
  'land-boot-check.test.ts',
  'deploy.test.ts',
  'run-tests.test.ts',
  'run-tests-scope.test.ts',
  'scheme-setup-land.test.ts',
  'scheme-setup-land-ci.test.ts',
  'scheme-setup-land-lanes.test.ts',
];

test('the suites that start land.sh, deploy.sh or run-tests.sh start them with scriptEnv', () => {
  for (const f of [...FIXTURES, ...RUNS_SCRIPTS]) {
    const text = readFileSync(join(import.meta.dirname, f), 'utf8');
    const from = FIXTURES.includes(f) ? ['script-env.ts'] : ['script-env.ts', ...FIXTURES];
    assert.ok(
      from.some((m) => text.includes(`from './${m}'`)),
      `${f} must build its env with scriptEnv (test/script-env.ts)`,
    );
    assert.doesNotMatch(text, /\.\.\.process\.env\b(?![^}]*\bscriptEnv)/, `${f} spreads process.env itself: use scriptEnv()`);
  }
});

test("offlineEnv drops the turn's server address, token and minion, and every *_TOKEN, as well as scriptEnv's", () => {
  const live = { COORDINATOR_API: 'http://127.0.0.1:8573', COORDINATOR_TOKEN: 't', COORDINATOR_TICKET: '1', CITADEL_POOL_PORT: '1', GH_TOKEN: 'g', CITADEL_HEAVY_HELD: '1' };
  const was = Object.fromEntries(Object.keys(live).map((n) => [n, process.env[n]]));
  Object.assign(process.env, live);
  try {
    const env = offlineEnv({ COORDINATOR_TICKET: '42', KEEP: 'x' });
    for (const n of Object.keys(live).filter((n) => n !== 'COORDINATOR_TICKET')) assert.equal(env[n], undefined, `${n} leaked`);
    assert.deepEqual([env.COORDINATOR_TICKET, env.KEEP], ['42', 'x'], 'extra can still set one on purpose');
  } finally {
    for (const [n, v] of Object.entries(was)) v === undefined ? delete process.env[n] : (process.env[n] = v);
  }
});

// The suites that start citadel-heavy where a job CI gives back may go to tools/heavy-builds.ts, which asks the server in
// COORDINATOR_API to place it on a real machine (#2426: 66 jobs reached a desktop). They build every env with offlineEnv.
// (citadel-heavy.test.ts and heavy-builds.test.ts set COORDINATOR_API themselves, to nothing or to a fake server.)
const OFFLINE = ['heavy-ci.test.ts'];

test('the suites that start citadel-heavy off --here start it offline', () => {
  for (const f of OFFLINE) {
    const text = readFileSync(join(import.meta.dirname, f), 'utf8');
    assert.ok(text.includes("from './script-env.ts'") && text.includes('offlineEnv('), `${f} must build its env with offlineEnv (test/script-env.ts)`);
    assert.doesNotMatch(text, /\.\.\.process\.env\b/, `${f} spreads process.env itself, which carries the turn's server and token: use offlineEnv()`);
  }
});
