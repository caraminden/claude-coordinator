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

const run = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), 'program-thread-'));
before(() => startProgramThread());
after(async () => {
  await stopProgramThread();
  rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
});

// Holds a write lease on a program: the kernel makes anyone starting it wait until the lease is let go, here 1 s later.
const LEASE = `
import fcntl, os, signal, sys, time
fd = os.open(sys.argv[1], os.O_RDONLY)
signal.signal(signal.SIGIO, lambda *a: (time.sleep(1), os._exit(0)))
fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
print("held", flush=True)
signal.pause()
`;

/** A program whose next start waits a second. */
async function slowProgram(): Promise<string> {
  const bin = join(dir, 'slow');
  copyFileSync('/bin/true', bin);
  chmodSync(bin, 0o755);
  const lease = spawn('python3', ['-c', LEASE, bin], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(lease.stdout, 'data');
  return bin;
}

test('a program that takes a second to load leaves the event loop answering', async () => {
  const bin = await slowProgram();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const began = performance.now();
  const r = await execResult(bin, []);
  const took = performance.now() - began;
  clearInterval(timer);
  assert.deepEqual(r, { code: 0, out: '', err: '', fail: '' });
  assert.ok(took > 900, `the lease held the start (${took} ms)`);
  assert.ok(ticks >= 10, `the event loop ran while the program loaded (${ticks} ticks in ${took} ms)`);
});

test("the watchdog's ping doesn't wait behind a program slow to load", async () => {
  const ended: string[] = [];
  const slow = run(await slowProgram(), []).then(() => ended.push('slow program'));
  await run('true', [], { lane: 'ping' }).then(() => ended.push('ping'));
  await slow;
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

test('a program thread that stops fails what it was running, and the next program starts another', async () => {
  const cut = run('sleep', ['1']);
  const failed = assert.rejects(cut, /program thread stopped/);
  await stopProgramThread();
  await failed;
  startProgramThread();
  assert.equal((await run('echo', ['again'])).stdout, 'again\n');
});
