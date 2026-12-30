import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { exitWithParent, killNaming } from '../src/exit-with-parent.ts';
import { bootServer, compileCache, listeningPort, TEST_ZONE, PASSWORD, procsUnder, REPO, SECRET, tempRoot, until } from './helpers.ts';

// A server a test started goes when the test's process does (#1546), and so does what it started.
const tmp = tempRoot('exit-with-parent-');
after(() => tmp.teardown());

/** Running: one that has exited and waits for its new parent to reap it (a busy systemd) is gone, as procsUnder has it. */
const alive = (pid: number) => {
  try {
    return !/^\d+ \(.*\) [ZX]/s.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
};
const pidFrom = async (file: string) => {
  await until(`${file} to be written`, async () => existsSync(file));
  return Number(readFileSync(file, 'utf8'));
};
const gone = (dir: string, what: string) => until(what, async () => procsUnder([dir]).size === 0);

// A stand-in for a test run: it boots the server (on the same env as bootServer) and a stand-in supervisor, then waits to be killed.
const standIn = (root: string, data: string, pidFile: string, more: Record<string, string> = {}) => `
    const { spawn } = require('node:child_process');
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, CITADEL_EXIT_WITH_PARENT: '1', PORT: '0', DATA_DIR: ${JSON.stringify(data)}, CLAUDE_BIN: '/bin/false', CLAUDE_CONFIG_DIR: ${JSON.stringify(join(root, 'claude'))}, COORDINATOR_PASSWORD: ${JSON.stringify(PASSWORD)}, SESSION_SECRET: ${JSON.stringify(SECRET)}, ...${JSON.stringify({ ...compileCache(), ...more })} };
    const server = spawn(process.execPath, [${JSON.stringify(join(REPO, 'server.ts'))}], { stdio: ['ignore', 'inherit', 'ignore'], env: { ...env, CITADEL_HOST_SIGNALS: 'fixed', CITADEL_TEST_NO_SYNC: '1', CITADEL_ZONE: ${JSON.stringify(TEST_ZONE)} } });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(server.pid));
    // Detached, in a group of its own, as a supervisor in its unit is.
    spawn('sh', ['-c', 'sleep 300; :', 'supervisor', ${JSON.stringify(join(data, 'turns/.supervisor/v1'))}], { stdio: 'ignore', detached: true }).unref();
    setInterval(() => {}, 1000);
  `;

test('a test file that boots a server and hangs, ended by --test-force-exit, leaves no server behind', async () => {
  const root = tmp.path('hang');
  const file = tmp.path('hang.test.ts');
  writeFileSync(
    file,
    `import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { bootServer } from ${JSON.stringify(join(REPO, 'test/helpers.ts'))};
test('boots', async () => {
  const s = await bootServer({ root: ${JSON.stringify(root)} });
  writeFileSync(${JSON.stringify(tmp.path('hang.pid'))}, String(s.proc.pid));
});
// Its own limit, which starts once the server is up: one over the boot too ended the test before it on a busy box (#2818).
test('hangs', { timeout: 500 }, () => new Promise(() => {}));
`,
  );
  // The servers' compile cache, in memory, not the run's own: the file writes it inside its exit, about 390 files in a new
  // worktree (each smoke check's), which on a busy disk held it past this test's 60 s (#3123).
  spawnSync(process.execPath, ['--test', '--test-force-exit', file], { timeout: 60_000, stdio: 'ignore', env: { ...process.env, ...compileCache(), NODE_TEST_CONTEXT: undefined } });
  const pid = await pidFrom(tmp.path('hang.pid'));
  await until('the hung test file’s server to exit', async () => !alive(pid));
});

test('a test process killed from outside leaves no server and no turn supervisor behind', async () => {
  const root = tmp.path('killed');
  const data = join(root, 'data');
  mkdirSync(join(data, 'turns/.supervisor/v1'), { recursive: true });
  const parent = tmp.spawn(process.execPath, ['-e', standIn(root, data, tmp.path('killed.pid'))], { stdio: ['ignore', 'pipe', 'ignore'] });
  await listeningPort(parent);
  const pid = await pidFrom(tmp.path('killed.pid'));
  await until('the stand-in supervisor to run', async () => procsUnder([root]).size >= 1);
  parent.kill('SIGKILL');
  await until('the server to go with the killed parent', async () => !alive(pid));
  await gone(root, 'the supervisor to go with it');
});

// tools/run-tests.sh's limit (`timeout`) and a cancelled job's TERM reach the whole group: the server takes it for a restart
// and left its turns running, for a next server that never came (#1900). The test process is held stopped, its TERM waiting, as
// on a busy box, where the server was done leaving before its test had died and took it for alive (#2872).
test('a test process and its server stopped together by one TERM leave no turn supervisor behind', async () => {
  const root = tmp.path('termed');
  const data = join(root, 'data');
  mkdirSync(join(data, 'turns/.supervisor/v1'), { recursive: true });
  const parent = tmp.spawn(process.execPath, ['-e', standIn(root, data, tmp.path('termed.pid'))], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  await listeningPort(parent);
  const pid = await pidFrom(tmp.path('termed.pid'));
  await until('the stand-in supervisor to run', async () => procsUnder([root]).size >= 1);
  parent.kill('SIGSTOP');
  await until('the test process to stop', () => /^State:\s*T/m.test(readFileSync(`/proc/${parent.pid}/status`, 'utf8')));
  try {
    process.kill(-parent.pid!, 'SIGTERM');
    // Not alive(): its stopped parent can't reap it, so its pid stays.
    await until('the server to go', () => !procsUnder([join(REPO, 'server.ts')]).has(pid));
    await gone(root, 'the supervisor to go with it');
  } finally {
    parent.kill('SIGCONT'); // now it dies of its TERM
  }
});

// Reading a process's command line waits on that process's memory lock, which one stalled on a busy box holds for as long as it is
// stalled: the look through /proc never ended, nor did the exit, which waits for Node's file threads (#3089). The FIFOs are such processes.
for (const [id, how] of [
  ['stalled-kill', 'killed from outside'],
  ['stalled-term', 'stopped with its server by one TERM'],
])
  test(`processes whose command lines can't be read hold up no server whose test was ${how}, nor the look for its supervisor`, async () => {
    const root = tmp.path(id);
    const data = join(root, 'data');
    const proc = tmp.path(`${id}-proc`);
    mkdirSync(join(data, 'turns/.supervisor/v1'), { recursive: true });
    // Five: more than Node has file threads.
    for (const n of ['1', '2', '3', '4', '5']) {
      mkdirSync(join(proc, n), { recursive: true });
      assert.equal(spawnSync('mkfifo', [join(proc, n, 'cmdline')]).status, 0);
    }
    const parent = tmp.spawn(process.execPath, ['-e', standIn(root, data, tmp.path(`${id}.pid`), { CITADEL_PROC_DIR: proc })], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    await listeningPort(parent);
    const pid = await pidFrom(tmp.path(`${id}.pid`));
    await until('the stand-in supervisor to run', async () => procsUnder([root]).size >= 1);
    for (const p of procsUnder([root]).keys()) symlinkSync(`/proc/${p}`, join(proc, String(p)));
    try {
      if (id === 'stalled-kill') parent.kill('SIGKILL');
      else process.kill(-parent.pid!, 'SIGTERM');
      await until('the server to go', () => !alive(pid));
      await gone(root, 'the supervisor to go with it');
    } finally {
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

test('leaving stops what names the data folder when the test is gone, and nothing while it lives (a test restarting its server)', async () => {
  const data = tmp.path('leave');
  mkdirSync(data, { recursive: true });
  const supervisor = () => tmp.spawn('sh', ['-c', 'sleep 300; :', 'supervisor', join(data, 'v1')], { stdio: 'ignore', detached: true });
  const exits = () => assert.fail('the check never runs here');
  const dead = spawnSync('true').pid;
  const first = supervisor();
  await exitWithParent(data, () => {}, process.ppid, { CITADEL_EXIT_WITH_PARENT: String(process.pid) }, exits)();
  // Itself, not a count of 1: sh's fork for `sleep` carries sh's arguments until it execs (#2356).
  assert.ok(procsUnder([data]).has(first.pid!), 'left for the next server');
  await exitWithParent(data, () => {}, process.ppid, { CITADEL_EXIT_WITH_PARENT: String(dead) }, exits)();
  await gone(data, 'the supervisor of a dead test to go');
  assert.equal(first.exitCode ?? first.signalCode, 'SIGKILL');
});

test('a supervisor that starts after the first look finds nothing is stopped too', async () => {
  const data = tmp.path('late-start');
  mkdirSync(data, { recursive: true });
  const done = killNaming(data);
  let late: ReturnType<typeof tmp.spawn> | undefined;
  setTimeout(() => (late = tmp.spawn('sh', ['-c', 'sleep 300; :', 'supervisor', join(data, 'v1')], { stdio: 'ignore', detached: true })), 150);
  await done;
  assert.ok(late, 'it was still looking when the supervisor started');
  await gone(data, 'the late supervisor to go');
});

// A cancelled job's test file is killed while its server is still booting: by the time the server looks, its test is
// already dead, so it never sees its parent change (a mutation job's server, left for hours, #1900). Here the parent it
// never sees change is the shell that waits for its exit code, where #1900's was init: only the test's pid says it is alone.
test('a server that comes up after its test is dead exits', async () => {
  const root = tmp.path('late');
  mkdirSync(join(root, 'proc'), { recursive: true }); // empty, for its look: one of the box's own stalled would make it leave by SIGKILL, not 0 (#3089)
  const file = tmp.path('late.ts');
  writeFileSync(
    file,
    `import { tempRoot, PASSWORD, SECRET } from ${JSON.stringify(join(REPO, 'test/helpers.ts'))};
import { rmSync, writeFileSync } from 'node:fs';
const t = tempRoot('late-inner-');
rmSync(t.dir, { recursive: true }); // timing-ok: empty, and this process is about to be killed
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PORT: '0', DATA_DIR: ${JSON.stringify(join(root, 'data'))}, CLAUDE_BIN: '/bin/false', CLAUDE_CONFIG_DIR: ${JSON.stringify(join(root, 'claude'))}, COORDINATOR_PASSWORD: PASSWORD, SESSION_SECRET: SECRET, ...${JSON.stringify(compileCache())} };
const p = t.spawn('sh', ['-c', 'while kill -0 ' + process.pid + ' 2>/dev/null; do sleep 0.05; done; "$0" "$@" >"$OUT" 2>&1; echo $? >"$OUT.code"', process.execPath, ${JSON.stringify(join(REPO, 'server.ts'))}], { stdio: 'ignore', detached: true, env: { ...env, OUT: ${JSON.stringify(tmp.path('late.out'))}, CITADEL_PROC_DIR: ${JSON.stringify(join(root, 'proc'))}, CITADEL_HOST_SIGNALS: 'fixed', CITADEL_TEST_NO_SYNC: '1', CITADEL_ZONE: ${JSON.stringify(TEST_ZONE)} } });
writeFileSync(${JSON.stringify(tmp.path('late.pid'))}, String(p.pid));
process.kill(process.pid, 'SIGKILL');
`,
  );
  spawnSync(process.execPath, [file], { timeout: 30_000, stdio: 'ignore' });
  const pid = await pidFrom(tmp.path('late.pid'));
  try {
    await until('the server to start', async () => existsSync(tmp.path('late.out'))); // the shell starts it once its test is dead
    await until('the server to notice its test is gone', async () => !alive(pid));
    // Its exit code, not its output: a busy box's stall report names Node frames such as checkError (#2356).
    assert.equal(readFileSync(tmp.path('late.out.code'), 'utf8').trim(), '0', `it exited by itself:\n${readFileSync(tmp.path('late.out'), 'utf8')}`);
  } finally {
    if (alive(pid)) process.kill(-pid, 'SIGKILL'); // the shell's group: the server is in it
  }
});

test('a server that never reports its port is stopped when bootServer gives up', async () => {
  const root = tmp.path('noport');
  mkdirSync(root, { recursive: true });
  const script = join(root, 'silent-server.mjs');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  await assert.rejects(bootServer({ root, script, portMs: 300 }), /did not say which port/);
  await gone(root, 'the silent server to be stopped');
});
