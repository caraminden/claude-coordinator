// citadel-cloud (#2200, src/cloud-helper.ts) against a fake `claude` that runs the real runner (src/cloud-run-vm.mjs) the
// brief carries, in a clone of a bare origin, as a cloud VM would: progress lines, the result and files back, exit 69 for
// every way the cloud can't be used or goes quiet, and Stop, which ends the runner's job through its deleted source branch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { AT_HOME, cloud, collect, due, type Facts, HAND_MINUTES, helper, io, ON_ITS_OWN, type Job, MAX_MINUTES, parse, pickPlace, ranNothing, bashScript, SLOWER, sessionText, slower, stop } from '../src/cloud-helper.ts';
import { rootNote, testCount } from '../src/cloud-run-vm.mjs';
import type { StepAsk } from '../src/cloud-pick.ts';
import { stepPick } from '../src/sched-outside.ts';
import { until } from './wait.ts';

const root = mkdtempSync(join(tmpdir(), 'cloud-helper-'));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();
const origin = join(root, 'origin.git');
const work = join(root, 'work');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' });
git(work, 'commit', '-q', '--allow-empty', '-m', 'start');
git(work, 'push', '-q', 'origin', 'HEAD:main');
// The minion's own commit, never pushed: the cloud job must run on it.
writeFileSync(join(work, 'marker.txt'), 'the minion commit\n');
git(work, 'add', 'marker.txt');
git(work, 'commit', '-q', '-m', 'mine');
const head = git(work, 'rev-parse', 'HEAD');

// The VM: a clone of origin running the brief's runner the way the session's model would, again until it isn't STILL RUNNING.
const vmScript = join(root, 'vm.cjs');
writeFileSync(
  vmScript,
  `const { execFileSync, spawnSync } = require('node:child_process');
const { appendFileSync, mkdtempSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [text] = process.argv.slice(2);
const vm = mkdtempSync(join(${JSON.stringify(root)}, 'vm-'));
writeFileSync(join(${JSON.stringify(root)}, 'vm-dir'), vm);
// As a cloud session's may be: one commit deep, with no local main (#2706).
execFileSync('git', ['clone', '-q', '--depth=1', 'file://' + ${JSON.stringify(origin)}, join(vm, 'repo')]);
execFileSync('git', ['-C', join(vm, 'repo'), 'checkout', '-q', '--detach']);
execFileSync('git', ['-C', join(vm, 'repo'), 'branch', '-q', '-D', 'main']);
writeFileSync(join(vm, 'run.mjs'), Buffer.from(/echo (\\S+) \\| base64 -d/.exec(text)[1], 'base64'));
const arg = /node \\/tmp\\/citadel-run\\.mjs (\\S+)/.exec(text)[1];
for (;;) {
  const r = spawnSync(process.execPath, [join(vm, 'run.mjs'), arg], { cwd: join(vm, 'repo'), encoding: 'utf8', env: { ...process.env, CITADEL_RUN_DIR: join(vm, 'run'), CITADEL_RUN_BEAT_MS: '300', CITADEL_RUN_WAIT_MS: '1000' } });
  appendFileSync(join(vm, 'said'), r.stdout + r.stderr);
  if (!/STILL RUNNING/.test(r.stdout)) break;
}
`,
);
const fake = join(root, 'claude');
writeFileSync(
  fake,
  `#!${process.execPath}
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, 'claude.log'))}, args[0] + '\\n');
const mode = process.env.FAKE_MODE || 'run';
if (args[0] === '--teleport') process.stdout.write('transcript, no result\\n');
else if (args[0] === '--cloud') {
  process.stdout.write('Welcome\\n\\x1b[1mPress Enter to continue\\x1b[0m\\n');
  process.stdin.setRawMode?.(true);
  process.stdin.once('data', () => {
    process.stdout.write('Created https://claude.ai/code/session_01FAKEhelper\\n');
    // The VM outlives this screen, which the driver closes once it has the link.
    if (mode === 'run') spawn(process.execPath, [${JSON.stringify(vmScript)}, args[1]], { detached: true, stdio: 'ignore' }).unref();
    setInterval(() => {}, 1000);
  });
}
`,
);
chmodSync(fake, 0o755);
// citadel-heavy: says how it was called, and exits with FAKE_HEAVY_CODE.
const fakeHeavy = join(root, 'citadel-heavy');
writeFileSync(
  fakeHeavy,
  `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(join(root, 'heavy.log'))}, JSON.stringify({ args: process.argv.slice(2), github: process.env.CITADEL_HEAVY_GITHUB ?? null, windows: process.env.CITADEL_HEAVY_WINDOWS ?? null, judge: process.env.CITADEL_HEAVY_JUDGE ?? null, what: process.env.CITADEL_HEAVY_WHAT }) + '\\n');
if (process.env.FAKE_HEAVY_CHILD) require('node:child_process').spawn(process.execPath, [${JSON.stringify(join(root, 'grandchild.js'))}], { stdio: 'inherit' });
if (process.env.FAKE_HEAVY_OUT !== '') process.stdout.write((process.env.FAKE_HEAVY_OUT ?? 'ran') + '\\n');
if (process.env.FAKE_HEAVY_ERR) process.stderr.write(process.env.FAKE_HEAVY_ERR + '\\n');
setTimeout(() => process.exit(Number(process.env.FAKE_HEAVY_CODE || 0)), Number(process.env.FAKE_HEAVY_MS || 0));
`,
);
chmodSync(fakeHeavy, 0o755);
// The command citadel-heavy runs: it notes its pid, and its finish only once it outlives a stop.
writeFileSync(
  join(root, 'grandchild.js'),
  `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(root, 'grandchild.pid'))}, String(process.pid));
setTimeout(() => fs.writeFileSync(${JSON.stringify(join(root, 'grandchild.finished'))}, 'finished'), Number(process.env.FAKE_HEAVY_MS));
`,
);
function heavyCalls(): { args: string[]; github: string | null; windows: string | null; judge: string | null; what: string }[] {
  if (!existsSync(join(root, 'heavy.log'))) return [];
  const text = readFileSync(join(root, 'heavy.log'), 'utf8'); // raw-read-ok: read only after the fake citadel-heavy has exited
  return text
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
}
const heavyDir = join(root, 'heavy');

const said: string[] = [];
/** The chat line's posts: [text, the event it rewrites]. */
const lines: [string, number | null][] = [];
let lastDetail = '';
const kept = { ...io };
beforeEach(() => {
  said.length = 0;
  lines.length = 0;
  Object.assign(io, kept, {
    claude: fake,
    cwd: () => work,
    helpersOff: async () => null,
    log: (l: string) => said.push(l),
    pollMs: 100,
    everyMs: 500,
    place: async () => ({ on: true, machine: false }),
    ask: async () => null,
    step: async () => {},
    isPublic: () => false,
    heavy: fakeHeavy,
    heavyDir: () => heavyDir,
    line: async (text: string, detail: string, event: number | null) => ((lastDetail = detail), lines.push([text, event]), event ?? 41),
    // The home step's "N min" rewrite stays at its real 2 minutes: turned down, it added a line to the exact lists below
    // whenever the fake citadel-heavy took longer than it to boot (#2654). The one test of it turns it down itself.
  });
  rmSync(join(root, 'claude.log'), { force: true });
  rmSync(join(root, 'heavy.log'), { force: true });
  rmSync(heavyDir, { recursive: true, force: true }); // timing-ok: own temp dir
  rmSync(join(work, '.github'), { recursive: true, force: true }); // timing-ok: own temp dir
  delete process.env.FAKE_HEAVY_CODE;
  delete process.env.FAKE_HEAVY_MS;
  delete process.env.FAKE_HEAVY_OUT;
  delete process.env.FAKE_HEAVY_ERR;
  rmSync(join(root, 'vm-dir'), { force: true });
  delete process.env.CITADEL_JOB;
  delete process.env.CITADEL_CLOUD;
  delete process.env.FAKE_MODE;
  process.env.COORDINATOR_TICKET = '7';
  process.env.CITADEL_CLOUD_ORIGIN = origin;
});
after(() => {
  rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
});

const job = (cmd: string, more: Partial<Job> = {}): Job => ({ kind: 'run', cmd, brief: '', minutes: 5, files: [], out: mkdtempSync(join(root, 'out-')), model: 'sonnet', ...more });
const cloudBranches = () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/cloud', 'refs/heads/claude');
const claudeCalls = () => (existsSync(join(root, 'claude.log')) ? readFileSync(join(root, 'claude.log'), 'utf8').trim().split('\n') : []);

test('a command runs on the minion commit in the cloud: progress lines, its output and files back, exit 0, no branch left', async () => {
  // The job holds until the test has seen a progress line, so a beat and the result never arrive in one look.
  const go = join(root, 'go-progress');
  const j = job(`cat marker.txt; while [ ! -e ${go} ]; do sleep 0.1; done; echo made > out.txt; echo all done`, { files: ['out.txt', 'nope.txt'] });
  const ran = cloud(j);
  await until('a progress line', () => said.some((l) => /^citadel-cloud: \d+ min into the step: the minion commit/.test(l)));
  writeFileSync(go, '');
  assert.equal(await ran, 0);
  assert.ok(!said.some((l) => /step:\s*$/.test(l)), `a beat before any output has no bare colon: ${said.join('\n')}`);
  const reply = said.find((l) => l.includes('the step itself took under a minute')) ?? '';
  assert.match(reply, /exit 0/);
  assert.match(reply, /the minion commit[\s\S]*all done/, 'ran on the unpushed commit');
  assert.match(reply, /Not found, or over 5 MB: `nope\.txt`/);
  assert.equal(readFileSync(join(j.out, 'out.txt'), 'utf8'), 'made\n');
  assert.match(readFileSync(join(j.out, 'output.log'), 'utf8'), /all done/);
  assert.equal(cloudBranches(), '', 'source, beat and result branches all deleted');
  assert.equal(git(work, 'rev-parse', 'HEAD'), head);
});

test('a command that fails in the cloud exits with its own code, as at home, and says so in the reply', async () => {
  assert.equal(await cloud(job('echo broke; exit 3')), 3);
  assert.match(said.join('\n'), /exit 3; the step itself took/);
  assert.equal(cloudBranches(), '');
});

test("a cloud command that itself exits 69 or 76 is reported with that code and isn't run again", async () => {
  for (const n of [69, 76]) {
    io.place = async () => ({ on: true, machine: false });
    assert.equal(await helper(job(`exit ${n}`)), n);
  }
  assert.equal(heavyCalls().length, 0);
});

test('every way the cloud cannot be used is exit 69 before anything starts', async () => {
  const cases: [string, () => void][] = [
    ['switch off', () => (io.helpersOff = async () => "Citadel's cloud helpers are off")],
    ['CITADEL_CLOUD=0', () => (process.env.CITADEL_CLOUD = '0')],
    ['under citadel-job', () => (process.env.CITADEL_JOB = '1')],
    ['no claude CLI', () => (io.claude = join(root, 'no-such-claude'))],
    ['origin not on GitHub', () => delete process.env.CITADEL_CLOUD_ORIGIN],
  ];
  for (const [name, set] of cases) {
    said.length = 0;
    Object.assign(io, { helpersOff: async () => null, claude: fake });
    delete process.env.CITADEL_CLOUD;
    delete process.env.CITADEL_JOB;
    process.env.CITADEL_CLOUD_ORIGIN = origin;
    set();
    assert.equal(await cloud(job('echo hi')), AT_HOME, name);
    assert.match(said.join('\n'), /exit 69: run this step at home now/, name);
  }
  assert.deepEqual(claudeCalls(), [], 'no session started');
  assert.equal(cloudBranches(), '', 'nothing pushed');
});

test('a session that never runs the job (no progress) is caught at the quiet limit, read back once, and is exit 69', async () => {
  process.env.FAKE_MODE = 'quiet';
  io.quietMs = 1500;
  assert.equal(await cloud(job('echo hi', { minutes: 60 })), AT_HOME);
  assert.match(said.join('\n'), /No progress from the cloud session session_01FAKEhelper/);
  assert.deepEqual(claudeCalls(), ['--cloud', '--teleport']);
  assert.equal(cloudBranches(), '');
});

test('Stop ends the helper and the cloud job: the deleted source branch makes the runner kill it and push nothing', async () => {
  const done = cloud(job('echo started; sleep 60'));
  await until('a progress line', () => said.some((l) => /^citadel-cloud: \d+ min into the step: /.test(l)));
  stop();
  assert.equal(await done, 143);
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the runner stopped', () => existsSync(join(vm, 'said')) && /STOPPED/.test(readFileSync(join(vm, 'said'), 'utf8')));
  assert.equal(readFileSync(join(vm, 'run', 'code'), 'utf8'), 'stopped');
  assert.equal(cloudBranches(), '', 'no result pushed after the stop');
});

test("a Stop that lands between the runner's check and its beat push leaves no beat branch (#2230)", async () => {
  const ref = 'cloud/src-t7-race';
  const beat = 'cloud/t7-race-beat';
  git(work, 'push', '-q', 'origin', `${head}:refs/heads/${ref}`);
  // A `git` that deletes the source branch the moment the runner pushes its beat: the helper's Stop, at the worst moment.
  const bin = join(root, 'race-bin');
  mkdirSync(bin, { recursive: true });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
case "$*" in *"push -q --no-verify -f origin"*"refs/heads/${beat}"*) ${realGit} --git-dir=${origin} update-ref -d refs/heads/${ref};; esac
exec ${realGit} "$@"
`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  const dir = join(root, 'race-run');
  const arg = Buffer.from(JSON.stringify({ ref, branch: 'cloud/t7-race', beat, cmd: 'sleep 60', minutes: 5, files: [] })).toString('base64');
  mkdirSync(dir, { recursive: true });
  execFileSync(process.execPath, [join(import.meta.dirname, '../src/cloud-run-vm.mjs'), '--child', arg], { cwd: work, env: { ...env, PATH: `${bin}:${process.env.PATH}`, CITADEL_RUN_DIR: dir, CITADEL_RUN_BEAT_MS: '300' }, timeout: 20_000 });
  assert.equal(readFileSync(join(dir, 'code'), 'utf8'), 'stopped');
  assert.equal(cloudBranches(), '', 'the beat pushed after the delete is deleted again, and nothing else is left');
});

// A stand-in for nodejs.org: one release, a `node` that says its version, as this machine's tar.xz is named.
const dist = join(root, 'dist');
function release(v: string) {
  const name = `node-${v}-linux-${process.arch}`;
  mkdirSync(join(dist, v, name, 'bin'), { recursive: true });
  writeFileSync(join(dist, v, name, 'bin/node'), `#!/bin/sh\necho ${v}\n`, { mode: 0o755 });
  execFileSync('tar', ['-cJf', join(dist, v, `${name}.tar.xz`), '-C', join(dist, v), name]);
}

test('a step that failed as root says so, with the prefix that brings permission checks back; a pass, a time limit, a normal user and a command that has it say nothing', () => {
  assert.match(rootNote(1, 'npm test', 0), /It ran as root.*setpriv --bounding-set -dac_override,-dac_read_search/);
  assert.deepEqual([rootNote(0, 'npm test', 0), rootNote(124, 'npm test', 0), rootNote(1, 'npm test', 1000), rootNote(1, 'setpriv --bounding-set -dac_override npm test', 0)], ['', '', '', '']);
});

test("a step runs on home's Node when the cloud machine has another major, and says which (Peek asks for 26, a session has 22)", async (t) => {
  process.env.CITADEL_RUN_NODE_DIST = `file://${dist}`;
  t.after(() => delete process.env.CITADEL_RUN_NODE_DIST);
  release('v99.1.0');
  io.node = () => 'v99.1.0';
  assert.equal(await cloud(job('node -v')), 0);
  assert.match(said.join('\n'), new RegExp(`Node v99\\.1\\.0, as at home \\(the cloud machine came with ${process.version}\\)`));
  assert.match(said.join('\n'), /```\n[^`]*^v99\.1\.0$/m, 'the command itself got it');
});

test("a step whose Node can't be had there still runs, with a warning naming both versions", async (t) => {
  process.env.CITADEL_RUN_NODE_DIST = `file://${dist}`;
  t.after(() => delete process.env.CITADEL_RUN_NODE_DIST);
  io.node = () => 'v98.0.0';
  assert.equal(await cloud(job('node -v')), 0);
  assert.match(said.join('\n'), new RegExp(`⚠ Node ${process.version}, not home's v98\\.0\\.0: getting that failed`));
});

test("home's Node is asked for only where the repo has a package.json", () => {
  const repo = mkdtempSync(join(root, 'node-repo-'));
  git(repo, 'init', '-q');
  assert.equal(kept.node(repo), null, 'nothing here uses Node');
  mkdirSync(join(repo, 'companion'));
  writeFileSync(join(repo, 'companion/package.json'), '{}');
  git(repo, 'add', '.');
  assert.equal(kept.node(repo), execFileSync('node', ['-v'], { encoding: 'utf8' }).trim(), 'one in a subfolder counts');
  mkdirSync(join(repo, 'docs'));
  assert.ok(kept.node(join(repo, 'docs')), 'a step started in another subfolder counts it too');
});

test("a Stop while home's Node is still downloading never starts the step", () => {
  // The source branch is already gone when the download ends, as the helper's Stop leaves it.
  const dir = join(root, 'stopped-download');
  const arg = Buffer.from(JSON.stringify({ ref: 'cloud/src-t7-gone', branch: 'cloud/t7-gone', beat: 'cloud/t7-gone-beat', cmd: `touch ${join(root, 'step-started')}`, minutes: 5, files: [], node: 'v98.0.0' })).toString('base64');
  mkdirSync(dir, { recursive: true });
  execFileSync(process.execPath, [join(import.meta.dirname, '../src/cloud-run-vm.mjs'), '--child', arg], { cwd: work, env: { ...env, CITADEL_RUN_DIR: dir, CITADEL_RUN_NODE_DIST: `file://${dist}` }, timeout: 20_000 });
  assert.equal(readFileSync(join(dir, 'code'), 'utf8'), 'stopped');
  assert.ok(!existsSync(join(root, 'step-started')), 'the command never ran');
  assert.equal(cloudBranches(), '');
});

test('parse: the two kinds, and a bad call is a usage error', () => {
  const r = parse(['run', '--minutes', '40', '--files', 'a,b', '--', 'npm', 'test']);
  assert.equal(typeof r, 'object');
  assert.deepEqual([(r as Job).cmd, (r as Job).minutes, (r as Job).files], ['npm test', 40, ['a', 'b']]);
  writeFileSync(join(root, 'brief.md'), 'Look into X.');
  assert.equal((parse(['brief', join(root, 'brief.md'), '--model', 'opus']) as Job).brief, 'Look into X.');
  for (const bad of [[], ['run', 'npm', 'test'], ['run', '--minutes', String(MAX_MINUTES + 1), '--', 'x'], ['brief'], ['brief', join(root, 'none.md')], ['brief', join(root, 'brief.md'), '--model', 'gpt']]) assert.equal(typeof parse(bad), 'string', bad.join(' '));
});

test("a command job's session text carries the runner whole and its job; a brief's carries the brief and the result's shape", () => {
  const text = sessionText(job('npm test'), 'cloud/t7-x', 'cloud/src-t7-x', 'cloud/t7-x-beat', 7);
  assert.equal(Buffer.from(/echo (\S+) \| base64 -d/.exec(text)![1], 'base64').toString(), readFileSync(join(import.meta.dirname, '../src/cloud-run-vm.mjs'), 'utf8'));
  const vm = JSON.parse(Buffer.from(/node \/tmp\/citadel-run\.mjs (\S+)/.exec(text)![1], 'base64').toString());
  assert.deepEqual(vm, { ref: 'cloud/src-t7-x', branch: 'cloud/t7-x', beat: 'cloud/t7-x-beat', cmd: 'npm test', minutes: 5, files: [], node: null }, 'no package.json in this repo, so no Node is asked for');
  const brief = sessionText(job('', { kind: 'brief', brief: 'Look into X.' }), 'cloud/t7-y', '', '', 7);
  assert.match(brief, /Look into X\.[\s\S]*"job": "cloud\/t7-y"[\s\S]*git push origin HEAD:refs\/heads\/cloud\/t7-y/);
});

test("pickPlace: Cara's order, a PC with room, GitHub on a public repo, the cloud unless WAY slower, else perigee; with helpers off, perigee for all", () => {
  const f = (more: Partial<Facts>): Facts => ({ on: true, machine: false, workflow: true, public: false, slower: null, ...more });
  const run = { kind: 'run' as const, files: [] };
  const cases: [Partial<Facts>, Pick<Job, 'kind' | 'files'>, string][] = [
    [{ machine: true, public: true }, run, 'machine'],
    [{ public: true }, run, 'github'],
    [{ machine: true, public: true, workflow: false }, run, 'cloud'],
    [{ machine: true, public: true }, { kind: 'run', files: ['out.txt'] }, 'cloud'],
    [{ slower: SLOWER - 0.1 }, run, 'cloud'],
    [{ slower: SLOWER }, run, 'home'],
    [{ on: false }, run, 'home'],
    [{ on: false, machine: true, public: true }, run, 'home'],
    [{ machine: true }, { kind: 'brief', files: [] }, 'cloud'],
    [{ on: false, machine: true }, { kind: 'brief', files: [] }, 'home'],
  ];
  for (const [facts, job, place] of cases) assert.equal(pickPlace(f(facts), job).place, place, JSON.stringify([facts, job]));
});

test("slower: the cloud's runs of a command over this scheme's runs of it on perigee, newest 5 of each, failures and CI left out", () => {
  const dir = mkdtempSync(join(root, 'hist-'));
  process.env.CITADEL_HEAVY_WHO = 'Citadel #9 (x)';
  const line = (who: string, what: string, reason: string, secs: number, status: number) => `2026-11-27T00:00:00-0800\t${who}\t${what}\t${reason}\t0\t${secs}\t${status}\t-\n`;
  assert.equal(slower('npm test', dir), null, 'no runs');
  writeFileSync(join(dir, 'history'), [line('Citadel #1 (a)', 'npm test', 'none', 100, 0), line('Citadel #2 (b)', 'npm test', 'slots', 100, 1), line('Citadel #3', 'npm test', 'ci:o/r', 9, 0), line('Delve #4', 'npm test', 'none', 9, 0), line('Citadel #5', 'npm test', 'none', 9, 2)].join(''));
  assert.equal(slower('npm test', dir), null, 'no cloud runs yet');
  writeFileSync(join(dir, 'cloud-history'), [line('Citadel #6', 'npm test', 'cloud', 900, 0), line('Citadel #7', 'npm test', 'cloud', 300, 0), line('Citadel #8', 'npm test', 'cloud', 300, 0)].join(''));
  assert.equal(slower('npm test', dir), 3);
  assert.equal(slower('npm run other', dir), null);
  delete process.env.CITADEL_HEAVY_WHO;
  rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
});

test('a command goes through citadel-heavy to a PC with room, to GitHub on a public repo, or to perigee when helpers are off', async () => {
  mkdirSync(join(work, '.github/workflows'), { recursive: true });
  writeFileSync(join(work, '.github/workflows/citadel-heavy.yml'), 'on:\n  workflow_dispatch:\n    inputs:\n      runner:\n');
  io.place = async () => ({ on: true, machine: true });
  process.env.FAKE_HEAVY_CODE = '75';
  assert.equal(await helper(job('npm test')), 75, "citadel-heavy's exit code, 75 included");
  io.place = async () => ({ on: true, machine: false });
  io.isPublic = () => true;
  process.env.FAKE_HEAVY_CODE = '3';
  assert.equal(await helper(job('npm test')), 3);
  io.place = async () => ({ on: false, machine: true });
  delete process.env.FAKE_HEAVY_CODE;
  assert.equal(await helper(job('npm test')), 0, 'helpers off: neither a PC nor GitHub');
  assert.deepEqual(
    heavyCalls().map((c) => [c.args.join(' '), c.github, c.judge, c.what]),
    // Away from home citadel-heavy doesn't judge it again (#2667): an unseen command would count as light and run here.
    [
      ['bash -c npm test', null, '0', 'npm test'],
      ['bash -c npm test', '1', '0', 'npm test'],
      ['--here bash -c npm test', null, null, 'npm test'],
    ],
  );
  assert.match(said.join('\n'), /runs on a machine lending this scheme CI[\s\S]*runs on GitHub's own runners[\s\S]*runs here, in perigee's heavy-job slot: cloud helpers are off/);
  assert.deepEqual(claudeCalls(), [], 'no session for any of them');
});

test("a public repo whose citadel-heavy workflow has no runner input (the kit's template) isn't sent to GitHub, which would refuse the run", async () => {
  mkdirSync(join(work, '.github/workflows'), { recursive: true });
  writeFileSync(join(work, '.github/workflows/citadel-heavy.yml'), 'on: workflow_dispatch\n');
  io.place = async () => ({ on: true, machine: false });
  io.isPublic = () => true;
  process.env.FAKE_MODE = 'quiet';
  io.quietMs = 1500;
  await helper(job('npm test', { minutes: 60 }));
  assert.match(said.join('\n'), /runs in a cloud session/);
  assert.ok(!heavyCalls().some((c) => c.github), 'never on GitHub');
});

// Peek Auras' citadel-heavy workflow (#1036, 2026-11-29): its PCs and GitHub's fallback are Windows, the command runs in Git Bash.
const WINDOWS_HEAVY = `on:\n  workflow_dispatch:\n    inputs:\n      runner:\njobs:\n  heavy:\n    runs-on: \${{ vars.CI_RUNNER == 'github' && 'windows-latest' || fromJSON('["self-hosted", "peek-auras-ci", "citadel-heavy-suite"]') }}\n    steps:\n      - name: lower priority\n        shell: powershell\n        run: echo low\n`;

test("a repo's .sh script or a bare bash command never goes to a scheme's Windows CI (Peek #1036); other commands, and --windows, still do", async () => {
  mkdirSync(join(work, '.github/workflows'), { recursive: true });
  writeFileSync(join(work, '.github/workflows/citadel-heavy.yml'), WINDOWS_HEAVY);
  // The server's pick as routes/cloud-helpers.ts makes it: a Windows PC with room, GitHub free, the cloud not this turn's.
  const asks: StepAsk[] = [];
  io.ask = async (a) => {
    asks.push(a);
    const { place, why } = stepPick({ on: true, machine: true, workflow: a.workflow, public: true, slower: a.slower }, { kind: a.kind, files: [] }, { github: null, cloud: 'no own login' });
    return { place, why, wait: null, key: `7:${asks.length}` };
  };
  for (const cmd of ['tools/test-touched.sh', 'FOO=1 ./tools/test-touched.sh --base main', 'cd crates && bash -c "cargo test"', 'sh tools/x']) assert.equal(await helper(job(cmd)), 0, cmd);
  process.env.FAKE_HEAVY_CODE = '75';
  assert.equal(await helper(job('cargo test --locked')), 75);
  assert.equal(await helper(job('tools/test-touched.sh', { windows: true })), 75);
  assert.deepEqual(
    heavyCalls().map((c) => c.args.slice(0, -1).join(' ')),
    ['--here bash -c', '--here bash -c', '--here bash -c', '--here bash -c', 'bash -c', 'bash -c'],
  );
  assert.deepEqual(
    asks.map((a) => a.workflow),
    [false, false, false, false, true, true],
    "the server's pick is told there's no CI place for it either",
  );
  assert.deepEqual(
    heavyCalls().map((c) => c.windows),
    [null, null, null, null, null, '1'],
    'only the --windows job tells citadel-heavy it may go to a Windows-only workflow (#2643)',
  );
  assert.match(said.join('\n'), /its citadel-heavy workflow runs on Windows/);
  // Picked here (the server unread), with room on a Windows PC and the cloud on: a cloud session (Linux), else perigee.
  io.ask = async () => null;
  io.place = async () => ({ on: true, machine: true });
  process.env.FAKE_MODE = 'quiet';
  io.quietMs = 1500;
  const before = heavyCalls().length;
  await helper(job('tools/test-touched.sh', { minutes: 60 }));
  assert.match(said.join('\n'), /runs in a cloud session/);
  assert.deepEqual(
    heavyCalls()
      .slice(before)
      .map((c) => c.args[0]),
    ['--here'],
    'its fallback is perigee, never the Windows PC',
  );
});

test('bashScript: a .sh or bash/sh run as a command, not a .sh named as an argument', () => {
  for (const yes of ['tools/test-touched.sh', './x.sh --base main', 'FOO=1 tools/x.sh', 'cd a && bash -c "cargo test"', 'sh tools/x', 'make; ./ci.sh', 'bash']) assert.equal(bashScript(yes), true, yes);
  for (const no of ['cargo test', 'git add run.sh', 'grep -r sh src', 'git push', 'mise exec -- cargo test', 'npm run fish']) assert.equal(bashScript(no), false, no);
});

test('parse: --windows asks for a Windows CI anyway', () => {
  assert.equal((parse(['run', '--windows', '--', 'tools/x.sh']) as Job).windows, true);
  assert.equal((parse(['run', '--', 'tools/x.sh']) as Job).windows, undefined);
});

test('an exit 0 in under a second with no output comes back flagged "ran nothing?" and counts as a failure; output, or a failure, stays as it is', async () => {
  io.place = async () => ({ on: false, machine: false });
  process.env.FAKE_HEAVY_OUT = '';
  assert.equal(await helper(job('tools/test-touched.sh')), 1);
  assert.match(said.join('\n'), /citadel-cloud: ⚠ ran nothing\? exit 0 in 0\.\d s with no output/);
  assert.match(lines.at(-1)![0], /⚠ ran nothing\? exit 0 in 0\.\d s with no output/);
  process.env.FAKE_HEAVY_CODE = '2';
  assert.equal(await helper(job('tools/test-touched.sh')), 2, 'a failure keeps its own code');
  delete process.env.FAKE_HEAVY_CODE;
  process.env.FAKE_HEAVY_OUT = 'test result: ok. 12 passed';
  said.length = 0;
  assert.equal(await helper(job('tools/test-touched.sh')), 0);
  assert.doesNotMatch(said.join('\n'), /ran nothing/);
});

test("ranNothing: only an exit 0, under a second, with no output but citadel-heavy's own lines", () => {
  assert.equal(ranNothing(0, '', 200), true);
  assert.equal(ranNothing(0, 'citadel-heavy: runs here\n\n', 200), true);
  assert.equal(ranNothing(0, 'ok\n', 200), false);
  assert.equal(ranNothing(1, '', 200), false);
  assert.equal(ranNothing(0, '', 5000), false);
});

test('at home --minutes still holds (exit 124) and --files come to --out, as from the cloud', async () => {
  io.place = async () => ({ on: false, machine: false });
  io.minuteMs = 200;
  process.env.FAKE_HEAVY_MS = '20000';
  assert.equal(await helper(job('npm test', { minutes: 1 })), 124);
  assert.match(lines.at(-1)![0], /stopped at its 1-minute limit$/);
  delete process.env.FAKE_HEAVY_MS;
  writeFileSync(join(work, 'made.txt'), 'made here');
  const j = job('make it', { files: ['made.txt', 'nope.txt'] });
  assert.equal(await helper(j), 0);
  assert.equal(readFileSync(join(j.out, 'made.txt'), 'utf8'), 'made here');
});

test("at home the chat line is rewritten while the step runs: its minutes and the output's last line", async () => {
  io.place = async () => ({ on: false, machine: false });
  io.lineMs = 50;
  process.env.FAKE_HEAVY_MS = '600000';
  process.env.FAKE_HEAVY_OUT = 'first\nlast';
  const running = () => lines.find(([t]) => / · \d+ min: last$/.test(t));
  // The step ends (as at its limit) only once the rewrite is seen, however slow the box.
  let over = false;
  io.limit = (_, end) => {
    const stop = () => over || end();
    void until('the running line', () => over || !!running()).then(stop, stop);
    return () => void (over = true);
  };
  assert.equal(await helper(job('npm test', { minutes: 1 })), 124);
  assert.match(running()![0], /^citadel-cloud: “npm test” here, .* · \d+ min: last$/);
  assert.equal(running()![1], 41, 'the first post, rewritten');
});

test('at home a stop or the limit ends the command citadel-heavy runs too, not only citadel-heavy', async () => {
  io.place = async () => ({ on: false, machine: false });
  io.minuteMs = 300;
  process.env.FAKE_HEAVY_MS = '30000';
  process.env.FAKE_HEAVY_CHILD = '1';
  // The clock starts once the command is running: under load the limit passed before the fake citadel-heavy and its
  // command had both booted, so there was no command to check (#2295).
  const pidFile = join(root, 'grandchild.pid');
  io.limit = (ms, end) => {
    let t: NodeJS.Timeout | undefined;
    let cleared = false;
    void until('the command running', () => existsSync(pidFile)).then(
      () => {
        if (!cleared) t = setTimeout(end, ms);
      },
      () => cleared || end(),
    );
    return () => ((cleared = true), clearTimeout(t));
  };
  try {
    assert.equal(await helper(job('npm test', { minutes: 1 })), 124);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try {
        return (process.kill(pid, 0), true);
      } catch {
        return false;
      }
    };
    await until('the command is gone', () => !alive());
    assert.ok(!existsSync(join(root, 'grandchild.finished')), 'the command ran on past its limit');
  } finally {
    delete process.env.FAKE_HEAVY_CHILD;
    delete process.env.FAKE_HEAVY_MS;
  }
});

test("a cloud session that goes quiet falls back to perigee's slot by itself; a brief the cloud can't take comes back 69 for a Grunt", async () => {
  process.env.FAKE_MODE = 'quiet';
  io.quietMs = 1500;
  const ends: unknown[] = [];
  io.step = async (_key, n) => (n.state === 'ended' && ends.push(n.ran), true);
  assert.equal(await helper(job('echo hi', { minutes: 60 })), 0, "the home run's exit code");
  assert.deepEqual(
    ends.map((r) => [(r as { place: string }).place, (r as { from: string }).from]),
    [['home', 'cloud']],
    'its record (#2667) says it ran here after the cloud',
  );
  assert.deepEqual(claudeCalls(), ['--cloud', '--teleport']);
  assert.deepEqual(
    heavyCalls().map((c) => c.args.join(' ')),
    ['--here bash -c echo hi'],
  );
  assert.match(said.join('\n'), /No progress from the cloud session[\s\S]*runs here, in perigee's heavy-job slot instead/);
  rmSync(join(root, 'claude.log'), { force: true });
  io.place = async () => ({ on: false, machine: true });
  assert.equal(await helper(job('', { kind: 'brief', brief: 'Look into X.', minutes: 60 })), AT_HOME);
  assert.equal(heavyCalls().length, 1, 'a brief never goes to citadel-heavy');
  assert.deepEqual(claudeCalls(), [], 'nor to a session with helpers off');
});

test("a repo whose pre-push hook refuses (Peek's runs its whole check there) still gets its step to the cloud and home: the throwaway branches skip it, in the VM too", async () => {
  const hooks = mkdtempSync(join(root, 'hooks-'));
  writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\necho "the check failed" >&2\nexit 1\n', { mode: 0o755 });
  // For this process's git and the VM's alike: a cloud session's start hook sets core.hooksPath there too (#3257).
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks });
  try {
    assert.equal(await helper(job('cat marker.txt; exit 4')), 4, said.join('\n'));
    assert.match(said.join('\n'), /the minion commit/);
    assert.equal(heavyCalls().length, 0);
    const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
    await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
    assert.equal(cloudBranches(), '', 'no branch left');
  } finally {
    for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) delete process.env[k];
  }
});

test("a step's record says why it isn't in the cloud: what git said of a refused push, a quiet session, the pick's own reason; a step that ran there has none", async () => {
  const why: (string | null | undefined)[] = [];
  io.step = async (_key, n) => (n.state === 'ended' && why.push(n.ran?.why), true);
  const refuse = join(origin, 'hooks/pre-receive');
  writeFileSync(refuse, '#!/bin/sh\nprintf "error: GH013: this repo is read-only today\\n\\n- Ask its owner.\\n\\n" >&2\nexit 1\n', { mode: 0o755 });
  try {
    assert.equal(await helper(job('echo hi')), 0);
  } finally {
    rmSync(refuse);
  }
  assert.match(why[0] ?? '', /^couldn't push your commit for the session: .*this repo is read-only today/);
  assert.ok(!/\n|Command failed|failed to push|remote:/.test(why[0] ?? ''), why[0] ?? '');
  assert.match(lastDetail, /Why it left the cloud: couldn't push.*read-only today/, 'the finished line in the chat keeps it');
  git(work, 'remote', 'set-url', 'origin', 'https://me:SECRET@gitlab.invalid/a/b.git');
  try {
    assert.equal(await helper(job('echo hi')), 0);
  } finally {
    git(work, 'remote', 'set-url', 'origin', origin);
  }
  assert.match(why.pop() ?? '', /origin is https:\/\/gitlab\.invalid\/a\/b\.git, not GitHub/);
  assert.ok(!`${said.join()}${lastDetail}`.includes('SECRET'), 'no login a URL carried reaches the chat');
  process.env.FAKE_MODE = 'quiet';
  io.quietMs = 1500;
  assert.equal(await helper(job('echo hi')), 0);
  assert.match(why[1] ?? '', /^No progress from the cloud session/);
  io.place = async () => ({ on: false, machine: false });
  assert.equal(await helper(job('echo hi')), 0);
  assert.equal(why[2], 'cloud helpers are off');
  delete process.env.FAKE_MODE;
  io.place = async () => ({ on: true, machine: false });
  assert.equal(await helper(job('echo hi')), 0);
  assert.equal(why[3], null);
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
});

test("switched on (S6), the server's answer picks: its place and its wait reason, and a cloud step's started and its record go to its books row", async () => {
  const asks: unknown[] = [];
  const news: [string, unknown][] = [];
  io.place = async () => ({ on: true, machine: true });
  io.ask = async (a) => (asks.push(a), { place: 'cloud', why: 'a cloud session on your own login', wait: "a ship's tests wait for a slot on GitHub's runners", key: '7:123' });
  // Its seconds depend on the box's load: the record is compared without them.
  io.step = async (key, n) => (news.push([key, 'ran' in n && n.ran ? { ...n, ran: { ...n.ran, seconds: 0 } } : n]), true);
  assert.equal(await helper(job('echo asked')), 0);
  assert.deepEqual(asks, [{ kind: 'run', files: 0, workflow: false, runnerInput: false, slower: null, what: 'echo asked' }]);
  assert.equal(heavyCalls().length, 0, 'the server said cloud, though io.place says a machine has room');
  assert.match(said.join('\n'), /waits there: a ship's tests wait/);
  assert.deepEqual(news, [
    ['7:123', { state: 'started' }],
    ['7:123', { state: 'ended', code: 0, ran: { place: 'cloud', from: null, why: null, seconds: 0, cost: 0.4, what: 'echo asked' } }],
  ]);
  const last = readFileSync(join(heavyDir, 'cloud-history'), 'utf8').trim().split('\n').at(-1)!.split('\t');
  assert.equal(last[7], 'k:7:123', 'the history line names its booked row, so the books skip it');
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
  // The server's home: perigee's slot; the run's record goes to the row the ask ended as left (#2667).
  news.length = 0;
  io.ask = async () => ({ place: 'home', why: "this turn runs on no person's own Claude login", wait: null, key: '7:124' });
  assert.equal(await helper(job('npm test')), 0);
  assert.deepEqual(
    heavyCalls().map((c) => c.args.join(' ')),
    ['--here bash -c npm test'],
  );
  assert.deepEqual(news, [['7:124', { state: 'ended', code: 0, ran: { place: 'home', from: null, why: "this turn runs on no person's own Claude login", seconds: 0, cost: null, what: 'npm test' } }]]);
});

test('every run sends its record (#2667): unbooked under its own key, wherever it ran, a fallback and a brief left for a Grunt too; a cloud line names the row only when the server took it', async () => {
  const news: [string, { state: string; code?: number; ran?: { place: string | null; from: string | null; cost: number | null } }][] = [];
  let take = true;
  io.step = async (key, n) => (news.push([key, n as (typeof news)[number][1]]), take);
  const sent = () => news.filter(([, n]) => n.state === 'ended').map(([k, n]) => [/^7:\d+$/.test(k), n.code, n.ran?.place, n.ran?.from, n.ran?.cost === null ? null : 'cost']);
  io.place = async () => ({ on: false, machine: false });
  assert.equal(await helper(job('echo here')), 0);
  assert.equal(await helper(job('', { kind: 'brief', brief: 'Look into X.' })), AT_HOME);
  assert.deepEqual(sent(), [
    [true, 0, 'home', null, null],
    [true, AT_HOME, null, null, null],
  ]);
  assert.ok(
    news.every(([, n]) => n.state === 'ended'),
    'perigee and a brief left for a Grunt send only the end',
  );
  // A cloud run the server didn't take: its history line books it, so it names no row.
  news.length = 0;
  take = false;
  io.place = async () => ({ on: true, machine: false });
  assert.equal(await helper(job('echo untaken')), 0);
  assert.deepEqual(sent().at(-1), [true, 0, 'cloud', null, 'cost']);
  const last = readFileSync(join(heavyDir, 'cloud-history'), 'utf8').trim().split('\n').at(-1)!.split('\t');
  assert.deepEqual([last[2], last[7]], ['echo untaken', '-']);
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
});

test('a cloud run is remembered for the next pick\'s "WAY slower" check', async () => {
  assert.equal(await helper(job('echo remembered')), 0);
  const lines = readFileSync(join(heavyDir, 'cloud-history'), 'utf8').trim().split('\n');
  assert.deepEqual(
    lines.map((l) => l.split('\t').slice(2, 4).concat(l.split('\t')[6])),
    [['echo remembered', 'cloud', '0']],
  );
  assert.equal(heavyCalls().length, 0);
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
});

test('the chat line names how a step ended: ✗ and its exit code on a failure, its time limit on 124', async () => {
  assert.equal(await helper(job('exit 3')), 3);
  assert.match(lines.at(-1)![0], /in a cloud session · ✗ failed \(exit 3\) after 0 min$/);
  lines.length = 0;
  assert.equal(await helper(job('exit 124')), 124);
  assert.match(lines.at(-1)![0], /in a cloud session · stopped at its time limit, after 0 min$/);
});

test('the chat line: one note for the step, rewritten from its start to its exit, and through a fallback home', async () => {
  assert.equal(await helper(job('echo lined; sleep 1')), 0);
  const texts = lines.map(([t]) => t);
  assert.equal(texts[0], 'citadel-cloud: “echo lined; sleep 1” in a cloud session · starting');
  assert.ok(texts.includes('citadel-cloud: “echo lined; sleep 1” in a cloud session · started'), texts.join('\n'));
  assert.match(texts.at(-1)!, /in a cloud session · ✔ done after 0 min$/);
  assert.deepEqual(
    lines.map(([, e]) => e),
    [null, ...lines.slice(1).map(() => 41)],
    'posted once, then rewritten',
  );
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
  lines.length = 0;
  process.env.FAKE_MODE = 'quiet';
  io.quietMs = 1500;
  assert.equal(await helper(job('echo hi', { minutes: 60 })), 0);
  assert.deepEqual(
    lines.map(([t]) => t.replace('citadel-cloud: “echo hi” ', '')),
    ['in a cloud session · starting', 'in a cloud session · started', "in a cloud session · the cloud session didn't deliver, so it runs here", "here, in perigee's heavy-job slot · ✔ done after 0 min"],
  );
});

test('a step allowed long but done before the hand-over time waits in the turn to its end (Cara\'s "Both, by length": how long it runs, not its cap)', async () => {
  io.canHand = () => true;
  const j = job('echo quick one', { minutes: HAND_MINUTES + 10 });
  assert.equal(await helper(j), 0);
  assert.ok(!existsSync(join(j.out, '.hand.json')), 'never handed over');
  assert.match(lines.at(-1)![0], /✔ done after 0 min$/);
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
});

test('a long cloud step runs on its own once it has run past the hand-over time: check says when, collect brings it home with its chat line', async () => {
  io.canHand = () => true;
  io.handMs = 0;
  const go = join(root, 'go-hand');
  const j = job(`echo long one; while [ ! -e ${go} ]; do sleep 0.1; done; echo made > out.txt`, { minutes: HAND_MINUTES + 10, files: ['out.txt'] });
  assert.equal(await helper(j), ON_ITS_OWN);
  assert.equal(await collect(j.out), ON_ITS_OWN, 'woken early, collect leaves it running');
  assert.match(cloudBranches(), /cloud\/src-t7-/, 'and its source branch stays');
  writeFileSync(go, '');
  const said1 = said.join('\n');
  assert.match(said1, new RegExp(`citadel-wait cmd 'citadel-cloud check ${j.out}'[\\s\\S]*citadel-cloud collect ${j.out}`));
  assert.match(lines.at(-1)![0], /runs on its own in the cloud; Citadel watches for its result$/);
  assert.equal(JSON.parse(readFileSync(join(j.out, '.hand.json'), 'utf8')).event, 41, 'collect rewrites the same line');
  assert.match(cloudBranches(), /cloud\/src-t7-/, 'its source branch stays: deleting it would stop the job');
  await until('check says collect', () => due(j.out) !== null);
  assert.equal(due(j.out), 'its result is pushed');
  lines.length = 0;
  assert.equal(await collect(j.out), 0);
  assert.match(said.join('\n'), /long one[\s\S]*done after \d+ min/);
  assert.equal(readFileSync(join(j.out, 'out.txt'), 'utf8'), 'made\n');
  assert.deepEqual(
    lines.map(([t, e]) => [t.replace(/^.*· /, ''), e]),
    [[/✔ done after \d+ min/.exec(lines[0][0])![0], 41]],
  );
  assert.equal(cloudBranches(), '');
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
});

test('check: a step on its own that goes quiet or passes its limit is due; collect then runs it here', async () => {
  const out = mkdtempSync(join(root, 'hand-'));
  const beat = 'cloud/t7-quiet-beat';
  const sha = git(work, 'commit-tree', git(work, 'write-tree'), '-m', 'beat');
  git(work, 'push', '-q', 'origin', `${sha}:refs/heads/${beat}`);
  const hand = { cwd: work, branch: 'cloud/t7-quiet', ref: 'cloud/src-t7-quiet', beat, url: 'https://claude.ai/code/session_q', began: Date.now(), minutes: 60, quietMs: 60_000, job: job('echo here', { out }), event: 9 };
  writeFileSync(join(out, '.hand.json'), JSON.stringify(hand));
  assert.equal(due(out), null, 'a fresh beat: still running');
  assert.match(due(out, Date.now() + 5 * 60_000) ?? '', /^no progress for [45] min$/);
  assert.equal(due(out, Date.now() + 76 * 60_000), 'it passed its time limit');
  assert.equal(await collect(out), ON_ITS_OWN, 'not due yet: collect stops nothing and runs nothing');
  assert.deepEqual(heavyCalls(), []);
  writeFileSync(join(out, '.hand.json'), JSON.stringify({ ...hand, began: Date.now() - 76 * 60_000 }));
  assert.equal(await collect(out), 0);
  assert.deepEqual(
    heavyCalls().map((c) => c.args.join(' ')),
    ['--here bash -c echo here'],
  );
  assert.deepEqual(
    lines.map(([t, e]) => [t.replace('citadel-cloud: “echo here” ', ''), e]),
    [
      ["in a cloud session · the cloud session didn't deliver, so it runs here", 9],
      ["here, in perigee's heavy-job slot · ✔ done after 0 min", 9],
    ],
  );
  assert.match(lastDetail, /Why it left the cloud: the session didn't deliver a result: it passed its time limit/);
  assert.equal(cloudBranches(), '', 'its beat branch deleted');
  process.env.FAKE_HEAVY_CODE = '5';
  assert.equal(due(out), 'it is already collected');
  assert.equal(await collect(out), 0, 'a second collect repeats the first exit code');
  assert.equal(heavyCalls().length, 1, 'and runs nothing again');
});

test('collect keeps a finished result: one file over the cap is left on its branch, the rest and the reply still come home, nothing reruns here', async () => {
  const out = mkdtempSync(join(root, 'hand-'));
  const branch = 'cloud/t7-big';
  const beat = 'cloud/t7-big-beat';
  const wt = mkdtempSync(join(root, 'wt-'));
  git(work, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
  mkdirSync(join(wt, '.citadel/out'), { recursive: true });
  writeFileSync(join(wt, '.citadel/out/small.txt'), 'small\n');
  writeFileSync(join(wt, '.citadel/out/big.bin'), Buffer.alloc(6 * 1024 * 1024 + 1, 1));
  writeFileSync(join(wt, '.citadel/result.json'), JSON.stringify({ reply: 'all done', code: 0, job: branch, files: ['.citadel/out/small.txt', '.citadel/out/big.bin'] }));
  git(wt, 'add', '-f', '.citadel');
  git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'result');
  git(wt, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  git(work, 'worktree', 'remove', '--force', wt);
  const hand = { cwd: work, branch, ref: 'cloud/src-t7-big', beat, url: 'https://claude.ai/code/session_b', began: Date.now(), minutes: 60, quietMs: 60_000, job: job('echo here', { out }), event: 9 };
  writeFileSync(join(out, '.hand.json'), JSON.stringify(hand));
  assert.equal(await collect(out), 0);
  assert.deepEqual(heavyCalls(), [], 'a delivered result never reruns at home');
  assert.equal(readFileSync(join(out, 'small.txt'), 'utf8'), 'small\n');
  assert.ok(!existsSync(join(out, 'big.bin')));
  assert.match(cloudBranches(), /cloud\/t7-big/, 'the branch stays while a file is missing');
  assert.match(lines.at(-1)![0], /done/);
});

// Peek #1252 and #1256 (Citadel #2706): `citadel-cloud run -- sh -c '<a && b>'` reached the runner joined with plain spaces, so
// `sh -c` ran only its first word, the rest ran outside it, and a glob in the wrong folder "passed" having run nothing.
test('parse: a command given as several words reaches bash as that argv, quotes and all; one word is a shell line as it is', () => {
  const argv = ['node', '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a b', "it's", 'x && y', '$HOME', '*.ts'];
  const cmd = (parse(['run', '--', ...argv]) as Job).cmd;
  assert.deepEqual(JSON.parse(execFileSync('bash', ['-c', cmd], { encoding: 'utf8' })), argv.slice(3));
  const sh = (parse(['run', '--', 'sh', '-c', `cd "$1" && printf '%s' "it's here"`, 'sh', root]) as Job).cmd;
  assert.equal(execFileSync('bash', ['-c', sh], { encoding: 'utf8' }), "it's here");
  assert.equal((parse(['run', '--', 'npm test && echo "a b"']) as Job).cmd, 'npm test && echo "a b"');
  assert.equal((parse(['run', '--', 'tools/test-crate.sh', 'peek-core', '--test', 'suite', '--', 'break_cooldown::']) as Job).cmd, 'tools/test-crate.sh peek-core --test suite -- break_cooldown::');
});

// Peek #1252: a test run whose every summary counts 0 tests exited 0 and read as a pass.
test('noTests: every test summary in the output counts 0 (node, cargo, go); any summary with a test, or none at all, is not', () => {
  const none = (text: string) => {
    const c = testCount();
    for (const part of text.match(/[\s\S]{1,7}/g) ?? []) c.feed(part); // in pieces, as a stream comes: a line may split anywhere
    return c.none();
  };
  assert.equal(none('ℹ tests 0\nℹ suites 0\nℹ pass 0\n'), true);
  assert.equal(none('# tests 0\n# pass 0\n'), true);
  assert.equal(none('running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 41 filtered out; finished in 0.00s\n'), true);
  assert.equal(none('ok  \tpeek/x\t0.01s [no tests to run]\n?   \tpeek/y\t[no test files]\n'), true);
  assert.equal(none('test result: ok. 3 passed; 0 failed; 0 ignored\n\n   Doc-tests peek\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored\n'), false);
  assert.equal(none('test result: FAILED. 0 passed; 2 failed; 0 ignored\n'), false);
  assert.equal(none('ℹ tests 12\n'), false);
  assert.equal(none('ok  \tpeek/x\t0.31s\n'), false);
  assert.equal(none('ok  \tpeek/x\t(cached)\n?   \tpeek/cmd\t[no test files]\n'), false, "go's cached packages ran their tests");
  assert.equal(none('# tests 1\n# suites 0\n# pass 0\n# fail 0\n# skipped 1\n'), true, "node's tests line counts a skipped test; none ran");
  assert.equal(none('test result: \x1b[32mok\x1b[0m. 0 passed; 0 failed; 0 ignored\n\x1b[34mℹ pass 0\x1b[39m\n'), true, 'colour codes are read through');
  assert.equal(none('built it\nall fine\n'), false, 'no summary: not a test run, nothing to judge');
  // Another runner's tests beside a 0-test cargo step count (the verifier's case: unittest, then a cargo filter).
  for (const other of ['Ran 2 tests in 0.001s', '============ 5 passed in 0.12s ============', 'Tests:       3 passed, 3 total', '      Tests  4 passed (4)']) assert.equal(none(`${other}\ntest result: ok. 0 passed; 0 failed; 0 ignored\n`), false, other);
  assert.equal(none('Ran 0 tests in 0.000s\n'), true);
});

test('a step whose test summaries count 0 tests fails at home and in the cloud, saying why; one that ran tests stays a pass', async () => {
  io.place = async () => ({ on: false, machine: false });
  process.env.FAKE_HEAVY_OUT = 'running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 12 filtered out';
  assert.equal(await helper(job('cargo test nope')), 1);
  assert.match(said.join('\n'), /citadel-cloud: ⚠ ran no tests\? exit 0, but every test summary in its output says 0 tests ran/);
  assert.match(lines.at(-1)![0], /⚠ ran no tests\?/);
  process.env.FAKE_HEAVY_OUT = 'test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out';
  said.length = 0;
  assert.equal(await helper(job('cargo test yes')), 0);
  assert.doesNotMatch(said.join('\n'), /ran no tests/);
  process.env.FAKE_HEAVY_OUT = '';
  process.env.FAKE_HEAVY_ERR = 'ℹ pass 0\nℹ fail 0';
  said.length = 0;
  assert.equal(await helper(job('node --test --test-reporter-destination=stderr nope')), 1, 'a summary on stderr counts too');
  assert.match(said.join('\n'), /ran no tests\?/);
  delete process.env.FAKE_HEAVY_ERR;
  said.length = 0;
  assert.equal(await cloud(job(`printf 'ℹ tests 0\\nℹ pass 0\\n'`)), 1);
  assert.match(said.join('\n'), /ran no tests\?/);
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
});

// Peek #1255, #1288: the runner's clone had no `main`, so `git merge-base HEAD main` and `git diff main...` failed there.
test("in the cloud the minion commit's history and main are both there: merge-base HEAD main works", async () => {
  assert.equal(await cloud(job('git merge-base HEAD main && git rev-parse main && git diff --stat main... && echo based')), 0, said.join('\n'));
  const reply = said.find((l) => l.includes('the step itself took')) ?? '';
  assert.match(reply, new RegExp(`${git(origin, 'rev-parse', 'main')}[\\s\\S]*based`));
  const vm = readFileSync(join(root, 'vm-dir'), 'utf8');
  await until('the VM saw DONE and ended', () => existsSync(join(vm, 'said')) && /DONE/.test(readFileSync(join(vm, 'said'), 'utf8')));
});
