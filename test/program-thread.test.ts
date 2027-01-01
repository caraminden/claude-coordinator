// The server's program starts (src/program-thread.ts, #3241): a program slow to load holds the program thread, not the event loop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { execResult } from '../src/exec.ts';
import { execFile, startProgramThread, stopProgramThread } from '../src/program-thread.ts';
import { busyNow } from '../src/settled.ts';

const run = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), 'program-thread-'));
before(() => startProgramThread());
after(async () => {
  await stopProgramThread();
  rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
});

// Holds a write lease on a program: the kernel makes anyone starting it wait until the lease is let go, here when stdin
// ends. It says "asked" once a start is waiting. Left alone, the kernel takes the lease away after 45 s.
const LEASE = `
import fcntl, os, signal, sys
fd = os.open(sys.argv[1], os.O_RDONLY)
signal.signal(signal.SIGIO, lambda *a: os.write(1, b"asked"))
fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
os.write(1, b"held")
sys.stdin.read()
`;

/** A program whose next start waits until `letGo`; `asked` resolves once one is waiting. */
async function slowProgram() {
  const bin = join(dir, 'slow');
  copyFileSync('/bin/true', bin);
  chmodSync(bin, 0o755);
  const lease = spawn('python3', ['-c', LEASE, bin], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(lease.stdout, 'data');
  return { bin, asked: once(lease.stdout, 'data'), letGo: () => lease.stdin.end() };
}

test('a program slow to load leaves the event loop answering', async () => {
  const slow = await slowProgram();
  const began = performance.now();
  const ended = execResult(slow.bin, []);
  await slow.asked; // the event loop hears of it while the program is still loading, and lets it go
  slow.letGo();
  assert.deepEqual(await ended, { code: 0, out: '', err: '', fail: '' });
  assert.ok(performance.now() - began < 40_000, 'the start held the event loop until the kernel took the lease away'); // timing-ok: the kernel's own 45 s, so it hung
});

test("the watchdog's ping doesn't wait behind a program slow to load", async () => {
  const slow = await slowProgram();
  const ended: string[] = [];
  const program = run(slow.bin, []).then(() => ended.push('slow program'));
  await slow.asked;
  await run('true', [], { lane: 'ping' }).then(() => ended.push('ping'));
  slow.letGo();
  await program;
  assert.deepEqual(ended, ['ping', 'slow program']);
});

test('errors carry what callers read: the exit code, the output, a timeout, a program that is not there', async () => {
  await assert.rejects(run('sh', ['-c', 'echo out; echo no >&2; exit 3']), { code: 3, killed: false, stdout: 'out\n', stderr: 'no\n', message: /Command failed/ });
  await assert.rejects(run('sleep', ['30'], { timeout: 50, killSignal: 'SIGKILL' }), { killed: true, signal: 'SIGKILL' });
  await assert.rejects(run('/no/such/bin', []), { code: 'ENOENT' });
  await assert.rejects(run('echo', ['123456'], { maxBuffer: 3 }), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  await assert.rejects(run('echo', ['a\0b']), { code: 'ERR_INVALID_ARG_VALUE' });
});

test("a program gets the server's environment as it is when it starts, or the one it was given", async () => {
  process.env.PROGRAM_THREAD_TEST = 'set late';
  assert.equal((await run('sh', ['-c', 'echo "$PROGRAM_THREAD_TEST"'])).stdout, 'set late\n');
  delete process.env.PROGRAM_THREAD_TEST;
  assert.equal((await run('sh', ['-c', 'echo "$PROGRAM_THREAD_TEST"'])).stdout, '\n');
  assert.equal((await run('/bin/sh', ['-c', 'echo "$A"'], { env: { A: 'mine' }, cwd: '/' })).stdout, 'mine\n');
  assert.equal((await run('cat', [], { input: 'typed in' })).stdout, 'typed in');
});

test('a running program counts as busy until it ends, so a test server is not stopped with it still running (#3248)', async () => {
  const cat = run('cat', [], { input: 'x' });
  assert.deepEqual(busyNow(), ['running cat']);
  await cat;
  assert.deepEqual(busyNow(), []);
  await assert.rejects(run('/no/such/bin', []));
  assert.deepEqual(busyNow(), [], 'one that could not start is over too');
});

test('a program thread that stops fails what it was running, and the next program starts another', async () => {
  const cut = run('sleep', ['1']);
  const failed = assert.rejects(cut, /program thread stopped/);
  await stopProgramThread();
  await failed;
  startProgramThread();
  assert.equal((await run('echo', ['again'])).stdout, 'again\n');
});
