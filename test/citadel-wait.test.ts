import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('cmd: of a long error it says the line that names it, cut to one short line', async () => {
  const says = async (name: string, text: string) => {
    const file = join(root, name);
    writeFileSync(file, text);
    const r = await wait(['cmd', `cat '${file}' >&2; false`], 4);
    return notices(r.err).map((l) => l.replace(/.*never come true: /, ''));
  };
  const node = '/w/q.js:2\ndb.prepare("select x").all();\n   ^\n\nError: no such column: x\n    at Object.<anonymous> (/w/q.js:2:4) {\n  errstr: \'SQL logic error\'\n}\n\nNode.js v24.1.0\n';
  const python = 'Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nsqlite3.OperationalError: no such column: x\n';
  const meter = '  % Total    % Received % Xferd  Average Speed  Time    Time    Time   Current\n                                 Dload  Upload  Total   Spent   Left   Speed\n\r  0      0   0      0   0      0      0      0 --:--:-- --:--:-- --:--:--     0\n';
  const [a, b, c, d, e] = await Promise.all([says('node-error', node), says('python-error', python), says('noise-first', `${'counting\n'.repeat(50_000)}\x1b[31mFATAL: real cause\x1b[0m\nchecking\n`), says('wide', `a${'é'.repeat(50_000)}`), says('curl-meter', meter)]);
  assert.deepEqual(a, ['Error: no such column: x']);
  assert.deepEqual(b, ['sqlite3.OperationalError: no such column: x']);
  assert.deepEqual(c, ['FATAL: real cause']);
  assert.match(d[0], /^aé{100,120}$/, 'cut short, and never through a character');
  assert.deepEqual(e, [], "curl's progress is no error");
});

test("cmd: the test keeps its caller's variables, may open /dev/stderr itself, and passes on a full disk", async () => {
  const names = ['tmp', 'error', 'errs', 'said', 'notices', 'line', 'reader', 'i'];
  const child = spawn(bin, ['cmd', names.map((n) => `[ "$${n}" = keep ]`).join(' && ')], {
    env: { ...process.env, ...Object.fromEntries(names.map((n) => [n, 'keep'])), CITADEL_WAIT_SECONDS: '4' },
    stdio: 'ignore',
  });
  assert.equal(await new Promise((r) => child.on('close', r)), 0);
  const r = await wait(['cmd', 'echo "REAL: no such column" >&2; echo checking >/dev/stderr; false'], 4);
  assert.match(notices(r.err)[0], /REAL: no such column$/);
  // No file may grow past 0 bytes: what a full disk does to the kept errors.
  const full = spawn('bash', ['-c', 'ulimit -f 0; exec "$0" cmd "echo checking >&2 && true"', bin], { env: { ...process.env, CITADEL_WAIT_SECONDS: '4' }, stdio: 'ignore' });
  assert.equal(await new Promise((r) => full.on('close', r)), 0);
});

// A test that leaves a process running at each check, which holds the errors open until `finish`; `left` lists their pids.
const leaver = (name: string, then: string) => {
  const [go, pids] = [join(root, `${name}-go`), join(root, `${name}-pids`)];
  const left = () => (existsSync(pids) ? readFileSync(pids, 'utf8').split('\n').filter(Boolean) : []).filter((pid) => existsSync(`/proc/${pid}`));
  const cmd = `{ for i in $(seq 100); do [ -e '${go}' ] && break; sleep 0.2; done; } & echo $! >> '${pids}'; ${then}`;
  const finish = async () => {
    writeFileSync(go, '');
    await until('the left processes ended', () => !left().length);
  };
  return { cmd, left, finish };
};

test('cmd: a process the test leaves running does not hold the wait', async () => {
  const l = leaver('true', 'true');
  const r = await wait(['cmd', l.cmd], 60);
  const running = l.left().length;
  await l.finish();
  assert.equal(r.code, 0, r.err);
  assert.equal(running, 1, 'the wait ended while the process still ran');
});

test('cmd: an error is said though the test leaves a process running that holds its errors open', async () => {
  const l = leaver('false', "echo 'no such table' >&2; false");
  const r = await wait(['cmd', l.cmd], 3);
  await l.finish();
  assert.equal(r.code, 124);
  assert.match(notices(r.err)[0], /no such table$/);
});

test('cmd: a wait handed over to the server repeats the error', async () => {
  const dir = join(root, 'handover');
  mkdirSync(dir);
  copyFileSync(bin, join(dir, 'citadel-wait'));
  writeFileSync(join(dir, 'citadel-job'), '#!/bin/sh\nexit 75\n', { mode: 0o755 });
  const handed = (cmd: string) =>
    new Promise<{ code: number | null; err: string }>((r) => {
      const child = spawn(join(dir, 'citadel-wait'), ['cmd', cmd], {
        env: { ...process.env, CLAUDE_PID: '1', COORDINATOR_TOKEN: 'x', CITADEL_WAIT_HANDOVER: '', CITADEL_WAIT_SECONDS: '300' },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      child.stderr.on('data', (b) => (err += b));
      child.on('close', (code) => r({ code, err }));
    });
  const [broken, quiet] = await Promise.all([handed('echo "no such column: x" >&2; false'), handed('false')]);
  assert.equal(broken.code, 75);
  assert.match(broken.err, /last error was: no such column: x; if the test is wrong, fix it/);
  assert.deepEqual(quiet, { code: 75, err: '' });
});
