import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { offlineEnv } from './script-env.ts';
import { after, test } from 'node:test';
import { BEGIN, END, commandLine, commandOutput, heldByCitadel, onRunner, poolSpot, slugOf, workflowOs } from '../tools/heavy-ci.ts';

// citadel-heavy on the scheme's CI (#1160): tools/heavy-ci.ts's parsers, then the whole path through tools/citadel-heavy
// against a fake `gh` and a local bare repo standing in for GitHub.
test('slugOf reads github.com remotes only', () => {
  assert.equal(slugOf('https://github.com/caraminden/claude-coordinator'), 'caraminden/claude-coordinator');
  assert.equal(slugOf('https://x-access-token@github.com/o/r.git'), 'o/r');
  assert.equal(slugOf('git@github.com:o/peek-auras.git'), 'o/peek-auras');
  assert.equal(slugOf('/srv/git/r.git'), null);
  assert.equal(slugOf('https://gitlab.com/o/r'), null);
});

test("a turn's copy of heavy-ci.ts runs alone, with no src/ beside it (src/turn-launch.ts)", () => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-alone-'));
  try {
    writeFileSync(join(dir, 'heavy-ci.ts'), readFileSync(join(import.meta.dirname, '../tools/heavy-ci.ts')));
    const r = spawnSync(process.execPath, [join(dir, 'heavy-ci.ts'), '--repo'], { cwd: dir, encoding: 'utf8' });
    assert.match(r.stderr, /not a git checkout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('commandLine quotes for bash, and commandOutput takes the lines between the markers with the status', () => {
  assert.equal(commandLine(['cargo', 'test', '--workspace']), 'cargo test --workspace');
  assert.equal(commandLine(['sh', '-c', "echo 'a b'"]), `sh -c 'echo '\\''a b'\\'''`);
  const ts = (l: string) => `2026-11-20T10:00:00.1234567Z ${l}`;
  const log = ['﻿' + ts('##[group]Run actions/checkout@v4'), ts(BEGIN), ts('one'), ts(''), ts('two'), ts(`${END}3 ===`), ts('##[error]Process completed with exit code 3.')].join('\r\n');
  assert.deepEqual(commandOutput(log, 'failure'), { lines: ['one', '', 'two'], code: 3 });
  assert.deepEqual(commandOutput([ts(BEGIN), ts('half')].join('\n'), 'failure'), { lines: ['half'], code: null });
  assert.deepEqual(commandOutput(ts('nothing'), 'failure'), { lines: [], code: null });
  // CB3 (#1519): output with no newline at its end. A workflow copied before the fix ends it mid-line; the fixed one
  // prints a newline first, and that added line goes again.
  assert.deepEqual(commandOutput([ts(BEGIN), ts('one'), ts(`no newline${END}0 ===`), ts('Post job cleanup.')].join('\n'), 'success'), { lines: ['one', 'no newline'], code: 0 });
  assert.deepEqual(commandOutput([ts(BEGIN), ts('done'), ts(''), ts(`${END}0 ===`)].join('\n'), 'success'), { lines: ['done'], code: 0 });
});

// 2CA12 (#1954): a command's own output may quote the marker; only the last whole one, which the step prints, ends it.
test("commandOutput: output that quotes the end marker isn't cut there, and its quoted status isn't the command's", () => {
  const quoted = [BEGIN, `- '${END}0 ==='`, `${END}0 ===`, '1 test failed', '', `${END}1 ===`, `Post job: see ${END}`];
  assert.deepEqual(commandOutput(quoted.join('\n'), 'failure'), { lines: quoted.slice(1, 4), code: 1 });
  const after = [BEGIN, 'fine', '', `${END}0 ===`, `left over: node -e ${END}1 ===`];
  assert.deepEqual(commandOutput(after.join('\n'), 'success'), { lines: ['fine'], code: 0 }, 'a marker quoted by the clean-up after it');
  const unfinished = [BEGIN, `${END}0 ===`, 'still running'];
  assert.equal(commandOutput(unfinished.join('\n'), 'cancelled').code, null, "a run that didn't succeed never reads as 0");
  assert.deepEqual(commandOutput([BEGIN, `grep: ${END}%s`, 'still running'].join('\n'), 'cancelled'), { lines: [`grep: ${END}%s`, 'still running'], code: null });
});

// CB3 (#1519): the workflow's own step, Citadel's and the kit template's, run with a command whose output has no newline
// at its end: the end marker still comes on a line of its own, so the status reads.
test("both citadel-heavy workflows' command step keeps the end marker readable after output with no trailing newline", () => {
  for (const f of ['.github/workflows/citadel-heavy.yml', 'kit/skills/scheme-setup/templates/citadel-heavy.yml']) {
    const yml = readFileSync(join(import.meta.dirname, '..', f), 'utf8');
    const step = /- name: the command\n(?:.*\n)*?\s+run: \|\n((?:\s{10}.*\n|\n)+)/.exec(yml);
    assert.ok(step, f);
    const script = step[1].replace(/^ {10}/gm, '');
    const res = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: offlineEnv({ COMMAND: 'printf "last words"; exit 4' }) });
    assert.equal(res.status, 4, f);
    const log = res.stdout
      .split('\n')
      .map((l) => `2026-11-20T10:00:00Z ${l}`)
      .join('\n');
    assert.deepEqual(commandOutput(log, 'failure'), { lines: ['last words'], code: 4 }, f);
  }
});

const root = mkdtempSync(join(tmpdir(), 'heavy-ci-'));
after(() => rmSync(root, { recursive: true, force: true }));
const heavy = join(import.meta.dirname, '..', 'tools', 'citadel-heavy');
const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();

// A fake gh: the API calls heavy-ci.ts makes, a run that goes queued -> in_progress -> completed (or stays queued), a
// job log with the markers. It keeps what it was sent in its folder.
const fakeGh = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const dir = process.env.FAKE_GH_DIR, mode = process.env.FAKE_GH_MODE || 'ok';
const a = process.argv.slice(2).filter((x) => x !== 'api' && x !== '--allow-escape-sequences');
const escapes = process.argv.includes('--allow-escape-sequences');
const post = a[0] === '-X' ? a.splice(0, 2)[1] : '';
const url = a.shift();
const out = (o) => process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o));
const state = path.join(dir, 'dispatch.json');
const id = () => JSON.parse(fs.readFileSync(state, 'utf8'))['inputs[id]'];
if (/^repos\\/o\\/r$/.test(url)) out({ default_branch: 'main' });
else if (url.endsWith('/dispatches')) {
  if (mode === 'refuse') { process.stderr.write('HTTP 404: Not Found\\n'); process.exit(1); }
  const f = {}; for (let i = 0; i < a.length; i += 2) { const [k, ...v] = a[i + 1].split('='); f[k] = v.join('='); }
  f.shipLooks = fs.existsSync(path.join(dir, 'ship-looks')) ? fs.readFileSync(path.join(dir, 'ship-looks'), 'utf8') : '0';
  fs.writeFileSync(state, JSON.stringify(f));
} else if (url.includes('/workflows/citadel-heavy.yml/runs')) {
  // mode late: the run shows only from the 9th look; lost: never.
  const f = path.join(dir, 'finds'), k = Number(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 0) + 1;
  fs.writeFileSync(f, String(k));
  const hidden = mode === 'lost' || (mode === 'late' && k < 9);
  out({ workflow_runs: fs.existsSync(state) && !hidden ? [{ id: 7, display_title: 'heavy ' + id() }] : [] });
}
else if (url.includes('/actions/runs?status=')) {
  // mode ship: a ship's run is queued for the first three looks, then gone; each look is counted, and the dispatch notes the count.
  const f = path.join(dir, 'ship-looks'), n = Number(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 0) + (url.includes('status=queued') ? 1 : 0);
  fs.writeFileSync(f, String(n));
  const ship = mode === 'ship' && url.includes('status=queued') && n <= 3 ? [{ head_branch: 'land/ticket/1-x', created_at: new Date().toISOString() }] : [];
  out({ total_count: mode === 'busy' && url.includes('in_progress') ? 1 : ship.length, workflow_runs: ship });
}
else if (url.endsWith('/runs/7/cancel')) fs.writeFileSync(path.join(dir, 'cancelled'), '');
else if (url.endsWith('/runs/7')) {
  const n = Number(fs.existsSync(path.join(dir, 'polls')) ? fs.readFileSync(path.join(dir, 'polls'), 'utf8') : 0) + 1;
  fs.writeFileSync(path.join(dir, 'polls'), String(n));
  // mode moved: lost with its machine at look 3, run again as attempt 2 from look 5, done at look 7. gone: lost, and never run again.
  // mode skip: queued, then completed at the next look, never seen in progress.
  const status = mode === 'moved' ? ['queued', 'in_progress', 'completed', 'completed', 'queued', 'in_progress'][n - 1] ?? 'completed' : mode === 'queued' || (mode === 'busy' && n < 12) ? 'queued' : mode === 'busy' ? 'completed' : mode === 'skip' ? (n < 2 ? 'queued' : 'completed') : ['queued', 'in_progress'][n - 1] ?? 'completed';
  out({ id: 7, status, conclusion: status === 'completed' ? 'failure' : null, html_url: 'https://github.com/o/r/actions/runs/7', created_at: process.env.FAKE_GH_CREATED });
} else if (/\\/runs\\/7\\/jobs$|\\/jobs\\/9\\/logs$/.test(url) && (mode === 'skip' || (mode === 'blip' && !fs.existsSync(path.join(dir, 'blip-' + url.split('/').pop()))))) {
  // mode blip: the first read of the jobs and of the log each fail once; skip: the jobs never read.
  fs.writeFileSync(path.join(dir, 'blip-' + url.split('/').pop()), '');
  process.stderr.write('HTTP 502: Bad Gateway\\n'); process.exit(1);
} else if (url.endsWith('/runs/7/jobs')) out({ jobs: [{ id: 9, runner_name: mode === 'queued' ? null : 'ci-r-1', started_at: '2026-11-20T10:00:00Z', completed_at: '2026-11-20T10:00:' + (process.env.FAKE_GH_TOOK || '00') + 'Z' }] });
else if (url.endsWith('/check-runs/9/annotations')) {
  const looks = Number(fs.readFileSync(path.join(dir, 'polls'), 'utf8'));
  out(mode === 'gone' || (mode === 'moved' && looks < 5) ? [{ message: 'The self-hosted runner lost communication with the server.' }] : []);
} else if (url.endsWith('/jobs/9/logs') && !escapes) { process.stderr.write('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway\\n'); process.exit(1); }
else if (url.endsWith('/jobs/9/logs') && mode === 'silent') out(['2026-11-20T10:00:01Z ${BEGIN}', '2026-11-20T10:00:02Z ', '2026-11-20T10:00:03Z ${END}1 ==='].join('\\n'));
else if (url.endsWith('/jobs/9/logs') && mode === 'gone') out('2026-11-20T10:00:01Z ${BEGIN}');
else if (url.endsWith('/jobs/9/logs')) out(['2026-11-20T10:00:00Z \x1b[36;1mset -e\x1b[0m', '2026-11-20T10:00:01Z ${BEGIN}', '2026-11-20T10:00:02Z hello from CI', '2026-11-20T10:00:03Z ${END}3 ==='].join('\\n'));
else { process.stderr.write('fake gh: no ' + url + '\\n'); process.exit(1); }
`;
const bin = join(root, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'gh'), fakeGh);
chmodSync(join(bin, 'gh'), 0o755);

let n = 0;
function repo(workflow: boolean | string = true) {
  const d = join(root, `r${n++}`);
  const bare = `${d}-github.git`;
  spawnSync('git', ['init', '-q', '--bare', bare]);
  mkdirSync(join(d, '.github', 'workflows'), { recursive: true });
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.email', 't@t');
  git(d, 'config', 'user.name', 't');
  if (workflow) writeFileSync(join(d, '.github', 'workflows', 'citadel-heavy.yml'), typeof workflow === 'string' ? workflow : 'name: citadel-heavy\n');
  writeFileSync(join(d, 'a.txt'), 'committed\n');
  git(d, 'add', '-A');
  git(d, 'commit', '-qm', 'one');
  git(d, 'remote', 'add', 'origin', 'https://github.com/o/r');
  git(d, 'config', `url.${bare}.pushInsteadOf`, 'https://github.com/o/r');
  writeFileSync(join(d, 'a.txt'), 'edited, not committed\n');
  writeFileSync(join(d, 'new.txt'), 'untracked\n');
  const gh = join(root, `gh${n}`);
  mkdirSync(gh);
  return { d, bare, gh };
}
const run = (r: ReturnType<typeof repo>, mode: string, extra: NodeJS.ProcessEnv = {}, cwd = r.d) =>
  spawnSync(heavy, ['sh', '-c', 'echo ran here; exit 5'], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: heavyEnv(r, mode, extra),
  });
/** A citadel-heavy run's env: offline (no server, no token: test/script-env.ts), the fake gh first on PATH. */
const heavyEnv = (r: ReturnType<typeof repo>, mode: string, extra: NodeJS.ProcessEnv = {}) =>
  offlineEnv({
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_GH_DIR: r.gh,
    FAKE_GH_MODE: mode,
    CITADEL_HEAVY_DIR: join(r.gh, 'locks'),
    CITADEL_HEAVY_HELD: undefined,
    CITADEL_HEAVY_HERE: undefined,
    CITADEL_HEAVY_PRIORITY: undefined,
    CITADEL_HEAVY_WINDOWS: undefined,
    CITADEL_HEAVY_CI_POLL: '0.05',
    CITADEL_HEAVY_PRESSURE: join(root, 'no-psi'),
    CITADEL_HEAVY_JUDGE: undefined,
    CITADEL_HEAVY_GUESS: 'heavy',
    CITADEL_HEAVY_WHO: 'Peek #9',
    CITADEL_STORE_URL: 'http://127.0.0.1:9', // no Citadel: it holds nothing (#2120)
    ...extra,
  });

test('a job runs the working copy on CI, prints its output, exits with its status and leaves the branch alone', () => {
  const r = repo();
  const before = git(r.d, 'status', '--porcelain');
  const res = run(r, 'ok');
  assert.equal(res.status, 3, res.stderr);
  assert.equal(res.stdout, 'hello from CI\n');
  assert.doesNotMatch(res.stdout, /ran here/);
  assert.match(res.stderr, /placed on o\/r's CI, not here: https:\/\/github.com\/o\/r\/actions\/runs\/7/);
  const sent = JSON.parse(readFileSync(join(r.gh, 'dispatch.json'), 'utf8'));
  assert.equal(sent.ref, 'main');
  assert.equal(sent['inputs[command]'], onRunner(`sh -c 'echo ran here; exit 5'`));
  assert.equal(git(r.bare, 'show', `${sent['inputs[sha]']}:a.txt`), 'edited, not committed', 'the snapshot has the uncommitted edit');
  assert.equal(git(r.bare, 'show', `${sent['inputs[sha]']}:new.txt`), 'untracked');
  assert.equal(git(r.bare, 'for-each-ref'), '', 'the scratch ref is gone again');
  assert.equal(git(r.d, 'status', '--porcelain'), before, 'the branch and index are as they were');
  assert.equal(git(r.d, 'rev-list', '--count', 'HEAD'), '1');
  const line = readFileSync(join(r.gh, 'locks', 'history'), 'utf8')
    .trim()
    .split('\t');
  assert.deepEqual([line[1], line[3], line[6]], ['Peek #9', 'ci:o/r', '3']);
});

// Peek's pre-push hook runs its whole check.sh and failed every snapshot push, so its jobs always ran on perigee (#1254).
test("the repo's own pre-push hook doesn't stop the snapshot push or its clean-up: the job still runs on CI", () => {
  const r = repo();
  const hooks = join(r.d, '.git', 'hooks');
  writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\necho "warning: tools/land.sh has 1662 lines" >&2\nexit 1\n');
  chmodSync(join(hooks, 'pre-push'), 0o755);
  const res = run(r, 'ok');
  assert.equal(res.status, 3, res.stderr);
  assert.match(res.stderr, /placed on o\/r's CI, not here/);
  assert.doesNotMatch(res.stdout, /ran here/);
  assert.equal(git(r.bare, 'for-each-ref'), '', 'the scratch ref is gone again');
});

test('a job no runner takes is cancelled on CI and runs here instead', () => {
  const r = repo();
  const res = run(r, 'queued', { CITADEL_HEAVY_CI_QUEUE: '0.3' });
  assert.equal(res.status, 5, res.stderr);
  assert.equal(res.stdout, 'ran here\n');
  assert.ok(existsSync(join(r.gh, 'cancelled')), 'the queued run is cancelled, so it never runs twice');
  assert.match(res.stderr, /no runner took the job/);
  assert.equal(git(r.bare, 'for-each-ref'), '');
});

// #2426: a turn's COORDINATOR_API, COORDINATOR_TOKEN and COORDINATOR_TICKET reached these runs by spreading the parent env,
// so each job CI gave back went to tools/heavy-builds.ts and the live server placed it on a real desktop (66 jobs).
test('a turn with a Citadel server in its env sends nothing to it: a job CI gives back still runs here', async () => {
  const asked: string[] = [];
  const citadel = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.statusCode = 500;
    res.end('{}');
  });
  await new Promise<void>((ok) => citadel.listen(0, '127.0.0.1', ok));
  const names = ['COORDINATOR_API', 'COORDINATOR_TOKEN', 'COORDINATOR_TICKET', 'CITADEL_POOL_PORT', 'GH_TOKEN'] as const;
  const was = names.map((n) => process.env[n]);
  try {
    const { port } = citadel.address() as { port: number };
    Object.assign(process.env, { COORDINATOR_API: `http://127.0.0.1:${port}`, COORDINATOR_TOKEN: 'live-token', COORDINATOR_TICKET: '2426', CITADEL_POOL_PORT: String(port), GH_TOKEN: 'gho_live' });
    const r = repo();
    const env = heavyEnv(r, 'queued', { CITADEL_HEAVY_CI_QUEUE: '0.3' });
    for (const n of names) assert.equal(env[n], undefined, `${n} reaches citadel-heavy`);
    // Run without blocking this process, so the server above could answer if anything asked it.
    const child = spawn(heavy, ['sh', '-c', 'echo ran here; exit 5'], { cwd: r.d, env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const status = await new Promise<number | null>((done) => child.on('close', done));
    assert.equal(status, 5, err);
    assert.equal(out, 'ran here\n', "it ran in perigee's line, not on a machine the server picked");
    assert.deepEqual(asked, [], 'nothing reached the server');
  } finally {
    names.forEach((n, i) => (was[i] === undefined ? delete process.env[n] : (process.env[n] = was[i])));
    citadel.close();
  }
});

test('without the workflow, or when GitHub refuses the dispatch, it runs here and says why', () => {
  const none = run(repo(false), 'ok');
  assert.equal(none.status, 5);
  assert.equal(none.stdout, 'ran here\n');
  assert.match(none.stderr, /not on CI: this repo has no \.github\/workflows\/citadel-heavy\.yml/);
  const r = repo();
  const refused = run(r, 'refuse');
  assert.equal(refused.status, 5);
  assert.match(refused.stderr, /starting the workflow: HTTP 404/);
  assert.equal(git(r.bare, 'for-each-ref'), '', 'the snapshot ref is deleted');
  const here = run(repo(), 'ok', { CITADEL_HEAVY_HERE: '1' });
  assert.equal(here.stdout, 'ran here\n', 'CITADEL_HEAVY_HERE keeps it on perigee');
});

test('busy runners keep the job waiting on CI: it never comes back to perigee', () => {
  const r = repo();
  const res = run(r, 'busy', { CITADEL_HEAVY_CI_QUEUE: '0.1' });
  assert.equal(res.status, 3, res.stderr);
  assert.equal(res.stdout, 'hello from CI\n');
  assert.ok(!existsSync(join(r.gh, 'cancelled')));
});

// HE3 (#1863): the light/heavy judge reads the run column, and a quick job that waited long for a runner read as a long one.
test("a CI job's history line counts its wait for a runner as waiting, and only the runner's time on it as its run", () => {
  const r = repo();
  const at = (t: string) => {
    assert.equal(run(r, 'busy', { CITADEL_HEAVY_CI_POLL: '0.2', FAKE_GH_TOOK: t, CITADEL_HEAVY_CI_QUEUE: '60' }).status, 3);
    rmSync(join(r.gh, 'polls'));
    return readFileSync(join(r.gh, 'locks', 'history'), 'utf8')
      .trim()
      .split('\n')
      .at(-1)!
      .split('\t')
      .slice(4, 6)
      .map(Number);
  };
  const [wait, ran] = at('01');
  assert.equal(ran, 1, 'the second the runner worked on it');
  assert.ok(wait >= 1, `it waited ${wait} s`);
  const [, odd] = at('59');
  assert.ok(odd < 59, 'never more than the time that passed here');
});

test("a CI job's history line says runner only when the run waited a minute for one, not when reading it was slow (#2109)", () => {
  const r = repo();
  const waited = (created: string) => {
    assert.equal(run(r, 'busy', { CITADEL_HEAVY_CI_POLL: '0.2', FAKE_GH_CREATED: created, CITADEL_HEAVY_CI_QUEUE: '60' }).status, 3);
    rmSync(join(r.gh, 'polls'));
    return readFileSync(join(r.gh, 'locks', 'history'), 'utf8')
      .trim()
      .split('\n')
      .at(-1)!
      .split('\t')[9];
  };
  assert.equal(waited('2026-11-20T09:58:00Z'), 'runner');
  assert.equal(waited('2026-11-20T09:59:30Z'), 'none');
});

test("CITADEL_HEAVY_QUEUED_FILE gets the seconds from the run's dispatch to a runner starting it, for the light check's retro line (#2242)", () => {
  const r = repo();
  const f = join(r.gh, 'queued-secs');
  assert.equal(run(r, 'busy', { CITADEL_HEAVY_CI_POLL: '0.2', FAKE_GH_CREATED: '2026-11-20T09:59:46Z', CITADEL_HEAVY_CI_QUEUE: '60', CITADEL_HEAVY_QUEUED_FILE: f }).status, 3);
  assert.equal(readFileSync(f, 'utf8'), '14\n');
});

test("a ship's light check waits for a runner no longer than its queue limit, other runs on CI or not: then it is cancelled as nothing ran (#2242)", () => {
  const r = repo();
  // busy: other runs are in progress, which keeps any other job waiting past its limit (the test above); this one goes.
  const res = run(r, 'busy', { CITADEL_HEAVY_CI_QUEUE: '0.1', CITADEL_HEAVY_SHIP: '1' });
  assert.match(res.stderr, /no runner took it within 0\.1 s \(busy with a longer job, or off\), so the CI run is cancelled/);
  assert.ok(existsSync(join(r.gh, 'cancelled')), 'the queued run is cancelled, so it never runs late');
});

test("a ship's CI run goes first: a new heavy job waits for it before it is dispatched, and never runs on perigee", () => {
  const r = repo();
  const res = run(r, 'ship', { CITADEL_HEAVY_CI_POLL: '0.05' });
  assert.equal(res.status, 3, res.stderr);
  assert.equal(res.stdout, 'hello from CI\n');
  assert.equal(JSON.parse(readFileSync(join(r.gh, 'dispatch.json'), 'utf8')).shipLooks, '4', 'dispatched only once the ship run was gone');
  assert.match(res.stderr, /waiting for 1 ship run\(s\) on CI/);
});

test("a ship run that never ends holds the job only up to the limit, then it goes to CI's queue", () => {
  const r = repo();
  const res = run(r, 'ship', { CITADEL_HEAVY_SHIP_WAIT: '0.01' });
  assert.equal(res.status, 3, res.stderr);
  assert.match(res.stderr, /starting anyway/);
});

test('from a subfolder it runs there on CI, with every edit in the repo and no untracked secrets', () => {
  const r = repo();
  mkdirSync(join(r.d, 'sub dir'));
  writeFileSync(join(r.d, 'sub dir', 'b.txt'), 'b\n');
  writeFileSync(join(r.d, '.env'), 'TOKEN=x\n');
  writeFileSync(join(r.d, 'sub dir', 'deploy.pem'), 'key\n');
  const res = run(r, 'ok', {}, join(r.d, 'sub dir'));
  assert.equal(res.status, 3, res.stderr);
  const sent = JSON.parse(readFileSync(join(r.gh, 'dispatch.json'), 'utf8'));
  assert.equal(sent['inputs[command]'], onRunner(`cd 'sub dir/' && sh -c 'echo ran here; exit 5'`));
  assert.equal(git(r.bare, 'show', `${sent['inputs[sha]']}:a.txt`), 'edited, not committed', 'an edit outside the folder goes too');
  assert.equal(git(r.bare, 'show', `${sent['inputs[sha]']}:sub dir/b.txt`), 'b');
  assert.equal(
    git(r.bare, 'ls-tree', '-r', '--name-only', sent['inputs[sha]'])
      .split('\n')
      .filter((f) => /\.env|\.pem/.test(f)).length,
    0,
    'no .env or key file pushed',
  );
});

// Long jobs (#1363): --long only queues; the server's pump (src/long-jobs.ts, test/long-jobs.test.ts) starts and watches them.
test('--long pushes the snapshot, writes the job for the server and returns at once without dispatching', () => {
  const r = repo();
  const env = offlineEnv({ PATH: `${bin}:${process.env.PATH}`, FAKE_GH_DIR: r.gh, CITADEL_HEAVY_DIR: join(r.gh, 'locks'), CITADEL_HEAVY_HERE: undefined, CITADEL_HEAVY_JUDGE: undefined, CITADEL_HEAVY_GUESS: 'heavy', CITADEL_HEAVY_WHO: 'Peek #9 (cara)', COORDINATOR_TICKET: '42' });
  const res = spawnSync(heavy, ['--long', 'sh', '-c', 'echo ran here; exit 5'], { cwd: r.d, encoding: 'utf8', timeout: 30_000, env });
  assert.equal(res.status, 0, res.stderr);
  const id = res.stdout.trim();
  assert.match(id, /^[a-z0-9]+-\d+-[a-z0-9]+$/);
  assert.match(res.stderr, /end your turn/);
  assert.ok(!existsSync(join(r.gh, 'dispatch.json')), 'nothing is dispatched yet');
  const job = JSON.parse(readFileSync(join(r.gh, 'locks', 'long', `${id}.json`), 'utf8'));
  assert.deepEqual([job.ticket, job.slug, job.state, job.who, job.command], [42, 'o/r', 'queued', 'Peek #9 (cara)', onRunner(`sh -c 'echo ran here; exit 5'`)]);
  assert.equal(git(r.bare, 'show', `refs/citadel-heavy/${id}:a.txt`), 'edited, not committed', 'the snapshot stays on GitHub for the run');
  assert.equal(git(r.bare, 'rev-parse', `refs/citadel-heavy/${id}`), job.sha);
  assert.doesNotMatch(res.stdout, /ran here/);

  const noTicket = spawnSync(heavy, ['--long', 'true'], { cwd: r.d, encoding: 'utf8', timeout: 30_000, env: { ...env, COORDINATOR_TICKET: undefined } });
  assert.equal(noTicket.status, 2, 'only a minion can queue one: nobody else could be woken');
  const here = spawnSync(heavy, ['--here', '--long', 'true'], { cwd: r.d, encoding: 'utf8', timeout: 30_000, env });
  assert.equal(here.status, 2);
  const none = spawnSync(heavy, ['--long', 'true'], { cwd: repo(false).d, encoding: 'utf8', timeout: 30_000, env });
  assert.equal(none.status, 2, 'a repo without the workflow cannot take long jobs');
  const huge = spawnSync(heavy, ['--long', 'echo', 'x'.repeat(20_001)], { cwd: r.d, encoding: 'utf8', timeout: 30_000, env });
  assert.equal(huge.status, 2, 'a command the server would drop is refused, not queued to wait forever');
  assert.match(huge.stderr, /at most 20000/);
});

// CB1 (#1519): one failed read of the job or its log is tried again, not the run reported lost; and once the run has
// completed the command never runs here as well, even when it went queued to completed between two looks.
test('a blip reading the job or its log is tried again, and a run that completed is never run here too', () => {
  const blip = run(repo(), 'blip');
  assert.equal(blip.status, 3, blip.stderr);
  assert.equal(blip.stdout, 'hello from CI\n');
  const r = repo();
  const skip = run(r, 'skip');
  assert.equal(skip.status, 1, skip.stderr);
  assert.doesNotMatch(skip.stdout, /ran here/);
  assert.doesNotMatch(skip.stderr, /running it here/);
  assert.match(skip.stderr, /reading the job: HTTP 502/);
});

// #2909: Citadel runs a job lost with its machine again as the run's next attempt, from the same snapshot.
test('a run lost with its machine is followed into its next attempt; one never run again is given up, and nothing runs here', () => {
  const r = repo();
  const moved = run(r, 'moved');
  assert.equal(moved.status, 3, moved.stderr);
  assert.match(moved.stdout, /hello from CI/);
  assert.equal(moved.stderr.match(/its machine dropped off the network; waiting for Citadel/g)?.length, 1, 'said once');
  assert.equal(moved.stderr.match(/a runner took it/g)?.length, 2);
  const g = repo();
  const gone = run(g, 'gone', { CITADEL_HEAVY_CI_MOVE: '0.3' });
  assert.equal(gone.status, 1, gone.stderr);
  assert.match(gone.stderr, /ended failure before the command finished/);
  assert.doesNotMatch(gone.stdout, /ran here/);
});

// CB4 (#1519): a fallback before the dispatched run was found looks for it and cancels it, so the command doesn't run
// on CI later as well as here; one that can't be found at all runs nothing here.
test('a dispatched run found only after the fallback is cancelled before it runs here; one never found runs nothing here', () => {
  const r = repo();
  const late = run(r, 'late', { CITADEL_HEAVY_CI_FIND: '0.1' });
  assert.equal(late.status, 5, late.stderr);
  assert.equal(late.stdout, 'ran here\n');
  assert.ok(existsSync(join(r.gh, 'cancelled')), 'the run found late is cancelled');
  const l = repo();
  const lost = run(l, 'lost', { CITADEL_HEAVY_CI_FIND: '0.1' });
  assert.equal(lost.status, 1, lost.stderr);
  assert.doesNotMatch(lost.stdout, /ran here/);
  assert.match(lost.stderr, /or it couldn't be found yet; nothing runs here: look for "heavy /);
});

// Peek Auras' citadel-heavy.yml as it was on 2026-12-02: Windows runners only (GitHub's or the pool's `<slug>-ci`).
const WINDOWS_ONLY = `name: citadel-heavy
jobs:
  heavy:
    runs-on: \${{ vars.CI_RUNNER == 'github' && 'windows-latest' || fromJSON(format('["self-hosted", "peek-auras-ci", "citadel-heavy-suite", "job-{0}-heavy"]', github.run_id)) }}
    steps:
      - name: lower priority
        shell: powershell
        run: echo low
`;

test('workflowOs: Windows only when every runner the workflow names is a Windows one; Linux, mixed or unknown is not (#2643)', () => {
  assert.equal(workflowOs(WINDOWS_ONLY), 'windows');
  assert.equal(workflowOs('jobs:\n  heavy:\n    runs-on: [self-hosted, peek-auras-ci-side, citadel-heavy-suite]\n'), 'windows', 'a role suffix on the Windows label');
  assert.equal(workflowOs('jobs:\n  heavy:\n    runs-on: windows-2025\n'), 'windows');
  // Citadel's own: GitHub's Ubuntu or the Linux pool labels, with role suffixes.
  const citadel = `    runs-on: \${{ (vars.CI_RUNNER == 'github' || inputs.runner == 'github') && 'ubuntu-latest' || (inputs.long == 'true' && fromJSON('["self-hosted", "citadel-ci-linux", "citadel-ci-linux-long", "citadel-heavy-suite"]') || fromJSON('["self-hosted", "citadel-ci-linux", "citadel-ci-linux-side", "citadel-heavy-suite"]')) }}\n`;
  assert.equal(workflowOs(citadel), 'linux');
  assert.equal(workflowOs(`    runs-on: \${{ vars.CI_RUNNER == 'github' && 'ubuntu-latest' || fromJSON('["self-hosted", "twireader-ci-linux", "citadel-heavy-suite"]') }}\n`), 'linux');
  assert.equal(workflowOs('    runs-on: [self-hosted, peek-auras-ci, citadel-heavy-suite]\n  linux:\n    runs-on: [self-hosted, peek-auras-ci-linux]\n'), null, 'a Windows leg and a Linux leg');
  assert.equal(workflowOs('    runs-on: [self-hosted, <runner-label>, citadel-heavy-suite, "job-${{ github.run_id }}-heavy"]\n'), null, "the kit template's placeholder names no OS");
  assert.equal(workflowOs('name: citadel-heavy\n'), null);
  // A step's shell or a comment saying Windows is not a runner.
  assert.equal(workflowOs('# runs on windows-latest once\n    runs-on: ubuntu-latest\n'), 'linux');
  assert.equal(workflowOs('    runs-on: windows-latest # was ubuntu-latest\n'), 'windows', 'a comment after the runner names none');
  assert.equal(workflowOs('    runs-on: [self-hosted, windows]\n'), 'windows', "a self-hosted runner's own OS label");
  assert.equal(workflowOs('    runs-on: [self-hosted, linux, x64]\n'), 'linux');
  assert.equal(workflowOs('    runs-on: [self-hosted, peek-auras-desktop]\n'), 'windows', 'a desktop job runs in a Windows session');
  assert.equal(workflowOs('    runs-on:\n      - self-hosted\n      - peek-auras-ci\n    steps: []\n'), 'windows', 'a block list under runs-on');
  // The runner a pool slot ran it on, for the "a runner took it" line.
  assert.equal(poolSpot('pool-m7-w1-j144029715935'), ': machine 7, Windows slot 1');
  assert.equal(poolSpot('pool-m2-l3-j1'), ': machine 2, Linux slot 3');
  assert.equal(poolSpot('ci-r-1'), '');
});

test("a Linux turn's job stays off a citadel-heavy workflow that runs only on Windows unless it asks for Windows, and says where it went (#2643)", () => {
  // Peek #1207, 2026-12-02: a plain `citadel-heavy npm test` went to Peek's Windows pool runner and 20 path-shaped tests failed there.
  const r = repo(WINDOWS_ONLY);
  const res = run(r, 'ok');
  assert.equal(res.status, 5, res.stderr);
  assert.equal(res.stdout, 'ran here\n');
  assert.match(res.stderr, /not on CI: .*runs only on Windows.*--windows/);
  assert.match(res.stderr, /placed on perigee, heavy slot 1/);
  assert.ok(!existsSync(join(r.gh, 'dispatch.json')), 'nothing was dispatched');
  // Asked for Windows, by the flag or its variable, or a ship's own light check (CITADEL_HEAVY_SHIP, built for its
  // scheme's CI): it goes to CI as before, and says it's a Windows runner.
  for (const [args, extra] of [
    [['--windows'], {}],
    [[], { CITADEL_HEAVY_WINDOWS: '1' }],
    [[], { CITADEL_HEAVY_SHIP: '1' }],
  ] as const) {
    const w = repo(WINDOWS_ONLY);
    const res = spawnSync(heavy, [...args, 'sh', '-c', 'echo ran here; exit 5'], { cwd: w.d, encoding: 'utf8', timeout: 30_000, env: heavyEnv(w, 'ok', extra) });
    assert.equal(res.status, 3, res.stderr);
    assert.equal(res.stdout, 'hello from CI\n');
    assert.match(res.stderr, /placed on o\/r's CI \(a Windows runner\), not here/);
  }
  // --windows isn't judged light (no past runs, no guess): running it here would be the wrong OS.
  const unseen = repo(WINDOWS_ONLY);
  const fresh = spawnSync(heavy, ['--windows', 'sh', '-c', 'echo ran here; exit 5'], { cwd: unseen.d, encoding: 'utf8', timeout: 30_000, env: heavyEnv(unseen, 'ok', { CITADEL_HEAVY_GUESS: undefined }) });
  assert.equal(fresh.status, 3, fresh.stderr);
  assert.doesNotMatch(fresh.stderr, /without a heavy slot/);
  // GitHub dispatches the default branch's copy, so that's the one read: a branch that only edits it changes nothing yet.
  const edited = repo();
  writeFileSync(join(edited.d, '.github', 'workflows', 'citadel-heavy.yml'), WINDOWS_ONLY);
  const goes = run(edited, 'ok');
  assert.equal(goes.status, 3, goes.stderr);
  // A --long job from a Linux turn is refused the same way, and runs nothing.
  const long = spawnSync(heavy, ['--long', 'sh', '-c', 'echo ran here'], { cwd: repo(WINDOWS_ONLY).d, encoding: 'utf8', timeout: 30_000, env: heavyEnv(r, 'ok', { COORDINATOR_TICKET: '42' }) });
  assert.equal(long.status, 2, long.stderr);
  assert.doesNotMatch(long.stdout, /ran here/);
  assert.match(long.stderr, /runs only on Windows/);
});

test("a job for GitHub's own runners (citadel-cloud's pick, #2200) asks for them", () => {
  const r = repo();
  const res = run(r, 'ok', { COORDINATOR_TICKET: '42', CITADEL_HEAVY_GITHUB: '1' });
  assert.equal(res.status, 3, res.stderr);
  assert.equal(res.stdout, 'hello from CI\n');
  assert.equal(JSON.parse(readFileSync(join(r.gh, 'dispatch.json'), 'utf8'))['inputs[runner]'], 'github');
});

test('a job Citadel holds for room on a PC (#2120) keeps waiting on CI past the queue limit, then goes back as before', async () => {
  const r = repo();
  const asked: string[] = [];
  const citadel = createServer((req, res) => {
    asked.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ held: asked.length <= 2 }));
  });
  await new Promise<void>((ok) => citadel.listen(0, '127.0.0.1', ok));
  try {
    const { port } = citadel.address() as { port: number };
    const child = spawn(heavy, ['sh', '-c', 'echo ran here; exit 5'], {
      cwd: r.d,
      env: heavyEnv(r, 'queued', { CITADEL_HEAVY_CI_QUEUE: '0.2', CITADEL_STORE_URL: `http://127.0.0.1:${port}` }),
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (err += b));
    const status = await new Promise<number | null>((ok) => child.on('close', ok));
    assert.equal(asked.length, 3, err);
    assert.match(asked[0], /^\/api\/heavy\/held\?repo=o%2Fr&run=\d+$/);
    assert.match(err, /Citadel is holding it until a PC has room/);
    assert.equal(status, 5, err);
    assert.equal(out, 'ran here\n', 'once Citadel holds it no more, a job no runner takes comes back here');
  } finally {
    citadel.close();
  }
});

// Peek #1255, #1288 (Citadel #2706): actions/checkout of the snapshot leaves origin/main but no local main, and a runner that
// keeps its folder between jobs (clean: false) keeps an old one, so `git merge-base HEAD main` failed or read a stale main.
test("onRunner: the command runs with a local main at origin's main: made, brought up to date, or fetched; its own output and status untouched", () => {
  const d = mkdtempSync(join(root, 'runner-'));
  const env = offlineEnv({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  const sh = (cwd: string, line: string) => spawnSync('bash', ['-c', line], { cwd, encoding: 'utf8', env });
  const origin = join(d, 'origin.git');
  const src = join(d, 'src');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  sh(d, `git init -q -b main src && cd src && git commit -q --allow-empty -m one && git push -q ${origin} main && git checkout -q -b mine && git commit -q --allow-empty -m mine && git push -q ${origin} mine`);
  const main = git(origin, 'rev-parse', 'main');
  const snap = git(origin, 'rev-parse', 'mine');
  // As actions/checkout does: fetch-depth 0 brings every branch as origin/*, then the snapshot detached.
  const checkout = (name: string, refspec: string) => {
    const w = join(d, name);
    sh(d, `git init -q ${name} && cd ${name} && git remote add origin ${origin} && git fetch -q origin '${refspec}' && git checkout -q --detach ${snap}`);
    return w;
  };
  const full = checkout('full', '+refs/heads/*:refs/remotes/origin/*');
  const r = sh(full, onRunner(commandLine(['sh', '-c', 'git merge-base HEAD main; echo out; exit 4'])));
  assert.equal(r.stdout, `${main}\nout\n`);
  assert.equal(r.stderr, '');
  assert.equal(r.status, 4);
  // An old main and origin/main left by an earlier job on the same runner are moved to origin's.
  sh(full, 'git branch -f main HEAD && git update-ref refs/remotes/origin/main HEAD');
  assert.equal(sh(full, onRunner('git rev-parse main')).stdout.trim(), main);
  // A checkout that fetched only the snapshot (fetch-depth 1, no origin/*) fetches main.
  const bare = checkout('bare', snap);
  assert.equal(sh(bare, onRunner('git rev-parse main')).stdout.trim(), main);
  // The kit's template checks out one commit deep (fetch-depth 1): main alone isn't enough, merge-base needs the history.
  const shallow = join(d, 'shallow');
  sh(d, `git init -q shallow && cd shallow && git remote add origin file://${origin} && git fetch -q --depth=1 origin mine && git checkout -q --detach ${snap}`);
  assert.equal(sh(shallow, 'git rev-parse --is-shallow-repository').stdout.trim(), 'true');
  assert.equal(sh(shallow, onRunner('git merge-base HEAD main')).stdout.trim(), main);
  // No main anywhere (another default branch): the command still runs, as it is.
  assert.equal(sh(d, onRunner('echo still')).stdout, 'still\n');
});

test("a killed citadel-heavy frees the repo's CI turn at once, and its heavy-ci.ts child cancels the run (Peek #1261)", async () => {
  const { until } = await import('./wait.ts');
  const r = repo();
  // queued, with no queue limit to speak of: the child would wait for a runner as long as the test lets it.
  // Its own TMPDIR: a wrapper killed this way can't remove its mktemp files, and root goes at the end.
  const tmp = join(r.gh, 'tmp');
  mkdirSync(tmp);
  const wrapper = spawn(heavy, ['sh', '-c', 'echo ran here; exit 5'], { cwd: r.d, env: heavyEnv(r, 'queued', { CITADEL_HEAVY_CI_QUEUE: '3600', TMPDIR: tmp }), stdio: 'ignore' });
  const slot = join(r.gh, 'locks', 'ci-o-r-0');
  const free = () => spawnSync('flock', ['-n', slot, 'true']).status === 0;
  let kids: number[] = [];
  try {
    await until('the run dispatched and found', () => existsSync(join(r.gh, 'polls')));
    assert.ok(!free(), 'the job holds the CI turn while it runs');
    kids = spawnSync('ps', ['-o', 'pid=', '--ppid', String(wrapper.pid)], { encoding: 'utf8' })
      .stdout.split('\n')
      .map(Number)
      .filter(Boolean);
    assert.ok(kids.length, 'heavy-ci.ts runs as a child of the wrapper');
    wrapper.kill('SIGKILL'); // a stopped turn, a timeout: no trap of the wrapper's runs
    await until('the CI turn free again', () => free());
    await until('the orphaned run cancelled on GitHub', () => existsSync(join(r.gh, 'cancelled')));
  } finally {
    for (const k of kids) {
      try {
        process.kill(k, 'SIGKILL');
      } catch {
        /* gone already, as it should be */
      }
    }
  }
});

test("a command that fails on CI and prints nothing says where it ran, with the run's log, and what it ran in (Peek #1203)", () => {
  // Peek #1203, Dec 2: tools/test-touched.sh exited 1 in 0.3 s on a Windows pool runner, its checkout one commit deep, and the minion saw no word.
  const r = repo();
  const res = run(r, 'silent');
  assert.equal(res.status, 1, res.stderr);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /the command exited 1 on ci-r-1 and printed nothing: https:\/\/github.com\/o\/r\/actions\/runs\/7/);
  assert.match(res.stderr, /none of the caller's environment/);
  const loud = run(r, 'ok');
  assert.match(loud.stderr, /the command exited 3 on ci-r-1: https:\/\/github.com\/o\/r\/actions\/runs\/7\n/, 'a failure with output names its run too');
});

test('a heavy job Citadel holds is still held when Citadel misses an ask, as it does while restarting; a no, or no answer at all, is not held (#2816)', async () => {
  const replies: (boolean | null)[] = [];
  const server = createServer((_req, res) => {
    const held = replies.shift() ?? null;
    if (held === null) return void res.destroy();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ held }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const was = process.env.CITADEL_STORE_URL;
  process.env.CITADEL_STORE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    replies.push(null, null, true);
    assert.equal(await heldByCitadel('o/r', 7, 1), true);
    replies.push(false, true);
    assert.equal(await heldByCitadel('o/r', 7, 1), false, 'a no is an answer');
    replies.length = 0;
    assert.equal(await heldByCitadel('o/r', 7, 1), false, 'never an answer');
  } finally {
    if (was === undefined) delete process.env.CITADEL_STORE_URL;
    else process.env.CITADEL_STORE_URL = was;
    server.close();
  }
});
