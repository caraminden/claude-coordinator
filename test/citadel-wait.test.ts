import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { until } from './wait.ts';

// tools/citadel-wait (#481): the one blocking command a minion waits with, since Claude Code refuses `sleep N; check`.
const bin = join(import.meta.dirname, '..', 'tools', 'citadel-wait');
const root = mkdtempSync(join(tmpdir(), 'citadel-wait-'));
after(() => rmSync(root, { recursive: true, force: true }));

function wait(args: string[], seconds = 20): Promise<{ code: number | null; err: string; ms: number }> {
  const start = Date.now();
  const child = spawn(bin, args, { env: { ...process.env, CITADEL_WAIT_SECONDS: String(seconds) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (b) => (err += b));
  return new Promise((r) => child.on('close', (code) => r({ code, err, ms: Date.now() - start })));
}
const soon = (f: () => void) => setTimeout(f, 700);

test('pid: returns once the process has exited', async () => {
  const sleeper = spawn('sleep', ['30']);
  const waiting = wait(['pid', String(sleeper.pid)]);
  soon(() => sleeper.kill());
  const r = await waiting;
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms >= 600, 'it waited for the exit');
  assert.match(r.err, /done waiting for process/);
});

test('port: returns once something listens', async () => {
  const server = createServer();
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const port = (probe.address() as any).port;
  await new Promise((r) => probe.close(r));
  const waiting = wait(['port', String(port)]);
  soon(() => server.listen(port, '127.0.0.1'));
  const r = await waiting;
  server.close();
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms >= 600, 'it waited for the listener');
});

test('file: returns once the file exists', async () => {
  const file = join(root, 'done');
  const waiting = wait(['file', file]);
  soon(() => writeFileSync(file, ''));
  const r = await waiting;
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms >= 600);
});

test('cmd: returns once the test succeeds', async () => {
  const flag = join(root, 'flag');
  const waiting = wait(['cmd', `grep -q ready '${flag}'`]);
  soon(() => writeFileSync(flag, 'ready\n'));
  const r = await waiting;
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms >= 600);
});

test('gives up with 124 and says so; bad usage is 2', async () => {
  const r = await wait(['cmd', 'false'], 1);
  assert.equal(r.code, 124);
  assert.match(r.err, /still waiting for `false` to succeed after \d+s; run it again/);
  const hung = await wait(['cmd', 'sleep 30'], 2);
  assert.equal(hung.code, 124, 'a test that hangs is cut off at the limit');
  assert.ok(hung.ms < 10_000, `took ${hung.ms} ms`);
  assert.equal((await wait(['pid', 'abc'])).code, 2);
  assert.equal((await wait(['soon'])).code, 2);
});

test('cmd: a test that asks GitHub is checked every 20 s, not every 2 s, and still stops at the limit', async () => {
  // A minion's `citadel-wait cmd '[ "$(gh run view …)" = completed ]'` at 2 s spent ~2,900 of a person's 5,000 GitHub calls an hour (#562).
  const dir = join(root, 'ghbin');
  const calls = join(root, 'gh-calls');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho x >> '${calls}'\necho in_progress\n`, { mode: 0o755 });
  const start = Date.now();
  const child = spawn(bin, ['cmd', '[ "$(gh run view 1 --json status -q .status)" = completed ]'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CITADEL_WAIT_SECONDS: '7' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (b) => (err += b));
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 124, err);
  assert.ok(Date.now() - start < 12_000, 'the 20 s gap is cut short by the limit');
  assert.equal(readFileSync(calls, 'utf8').split('\n').filter(Boolean).length, 1, 'one GitHub call in 7 s');
  assert.match(err, /every 20s/);
});

// #2772 waited 1 h 37 min on a test whose query failed each time: the pipe hid the exit code and the wait hid the error (#2805).
const notices = (err: string) => err.split('\n').filter((l) => l.includes('the test printed an error'));

test('cmd: a test that errors behind a pipe says so at the first check, once, and again at the limit', async () => {
  const broken = `[ -n "$({ echo 'no such column: claude_update' >&2; false; } | tail -n +2)" ]`;
  const first = await wait(['cmd', broken], 3);
  assert.equal(first.code, 124);
  assert.equal(notices(first.err).length, 1, first.err);
  assert.match(notices(first.err)[0], /may never come true: no such column: claude_update/);
  const longer = await wait(['cmd', broken], 6);
  assert.equal(notices(longer.err).length, 1, 'the same error is said once over several checks');
  assert.match(longer.err, /still waiting for .* run it again to keep waiting \(its test's last error: no such column: claude_update\)/);
});

test('cmd: a quiet test that is not true yet prints nothing new', async () => {
  const r = await wait(['cmd', 'echo not yet; false'], 3);
  assert.equal(r.code, 124);
  assert.match(r.err, /^citadel-wait: still waiting for `echo not yet; false` to succeed after \d+s; run it again to keep waiting\n$/);
});

// A test that counts its own checks in a file and comes true at the nth, so no assertion rests on the clock.
const nth = (name: string, n: number, error: string) => {
  const file = join(root, name);
  return `echo x >> '${file}'; n=$(wc -l < '${file}'); [ "$n" -ge ${n} ] || { echo "${error}" >&2; false; }`;
};

test('cmd: a noisy test that comes true later still exits 0', async () => {
  const r = await wait(['cmd', nth('noisy', 2, 'not there')]);
  assert.equal(r.code, 0, r.err);
  assert.equal(notices(r.err).length, 1, r.err);
  assert.match(r.err, /done waiting for/);
});

test('cmd: an error that only changes its numbers is said once, and one that keeps changing three times at most', async () => {
  const numbers = await wait(['cmd', nth('numbers', 3, 'refused after $n ms')], 60);
  assert.equal(numbers.code, 0, numbers.err);
  assert.equal(notices(numbers.err).length, 1, numbers.err);
  const changing = await wait(['cmd', nth('changing', 6, "$(printf '%*s' $n | tr ' ' x)")], 60);
  assert.equal(changing.code, 0, changing.err);
  assert.equal(notices(changing.err).length, 3, changing.err);
});

test('cmd: a long error is trimmed to one short line', async () => {
  const r = await wait(['cmd', `for i in $(seq 5000); do echo "line $i of a long error"; done >&2; false`], 3);
  const [line] = notices(r.err);
  assert.match(line, /line 1 of a long error line 2 of a long error$/);
  const wide = await wait(['cmd', `head -c 100000 /dev/zero | tr '\\0' x >&2; false`], 3);
  assert.ok(notices(wide.err)[0].length < 350, 'one endless line is cut');
});

test('cmd: a process the test leaves running does not hold the wait', async () => {
  const [go, ended] = [join(root, 'go'), join(root, 'ended')];
  const r = await wait(['cmd', `{ for i in $(seq 100); do [ -e '${go}' ] && break; sleep 0.2; done; echo > '${ended}'; } & true`], 60);
  const held = existsSync(ended);
  writeFileSync(go, '');
  await until('the left process ended', () => existsSync(ended));
  assert.equal(r.code, 0, r.err);
  assert.equal(held, false, 'the wait ended while the process still ran');
});
