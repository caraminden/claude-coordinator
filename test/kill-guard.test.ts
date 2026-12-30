// The kill guard (src/kill-guard.c, #3088). Nothing here can signal a process it didn't start: `ps` is a stand-in that names only
// this file's own sleeps, and wherever a real pid or -1 is signalled the library is built with the system call swapped for a line.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { killGuardEnv, killGuardLib } from '../src/kill-guard.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kill-guard-')));
const groups = join(dir, 'cgroups'); // <pid>: that process's cgroup, as the guard reads it here; none means unreadable
mkdirSync(groups);
const source = fileURLToPath(new URL('../src/kill-guard.c', import.meta.url));
const build = (name: string, ...defs: string[]) => {
  const lib = join(dir, name);
  execFileSync('cc', ['-O2', '-Wall', '-Wextra', '-Werror', '-Wno-unused-parameter', '-Wno-unused-but-set-variable', '-shared', '-fPIC', `-DCGROUP_OF="${groups}/%d"`, ...defs, '-o', lib, source]);
  return lib;
};
const real = build('real.so');
const sent = (pid: string) => `=dprintf(1,"sent %d to %d\\n",(int)(sig),(int)(${pid}))<0`;
const dry = build('dry.so', `-DSEND(p,sig)${sent('p')}`, `-DSEND_FD(p,sig,i,f)${sent('p')}`, `-DSEND_INFO(p,sig,i)${sent('p')}`);

const MANAGER = '/user.slice/user-1002.slice/user@1002.service';
const TURNS = `${MANAGER}/citadel.slice/citadel-turns.slice`;
const since = Date.now() - 1000;
const unit = `citadel-turn-80e7ef5d-6176-${since}`;
const env = (lib: string, started = since) => ({ PATH: process.env.PATH, ...killGuardEnv(lib, unit.replace(String(since), String(started)), [join(dir, 'work')]) });

const sleeps: ChildProcess[] = [];
const shells: ChildProcess[] = [];
after(async () => {
  for (const c of sleeps) c.kill('SIGKILL');
  for (const c of shells) c.kill('SIGTERM');
  await Promise.all([...sleeps, ...shells].map(ended));
  rmSync(dir, { recursive: true, force: true });
});
/** A process of its own group in `cgroup`. */
function victim(cgroup: string | null, cwd = '/'): ChildProcess {
  const c = spawn('sleep', ['60'], { detached: true, stdio: 'ignore', cwd });
  sleeps.push(c);
  if (cgroup) writeFileSync(join(groups, String(c.pid)), `0::${cgroup}\n`);
  return c;
}
/** A heavy command in a scope of its own, started by a process in the turn `from`. */
async function heavyFrom(from: string): Promise<{ pid: number }> {
  const shell = spawn('bash', ['-c', `setsid sh -c 'echo $$; exec sleep 60' & trap "kill $!" TERM; wait`], { stdio: ['ignore', 'pipe', 'ignore'], cwd: '/' });
  shells.push(shell);
  const [line] = await once(shell.stdout, 'data');
  const pid = Number(line);
  writeFileSync(join(groups, String(shell.pid)), `0::${from}\n`);
  writeFileSync(join(groups, String(pid)), `0::${MANAGER}/citadel-heavy.slice/citadel-heavy-${shell.pid}-9.scope\n`);
  return { pid };
}
const ended = (c: ChildProcess) => new Promise<string | null>((done) => (c.exitCode !== null || c.signalCode ? done(c.signalCode) : c.once('exit', (_code, sig) => done(sig))));

/** The line that ran at 11:26:55 on 2026-12-29, its $p as given. ps with no pid prints every group the account has. */
function theLine(p: string, listed: ChildProcess[], lib: string | null) {
  const ps = `ps() { [ -n "$3" ] || printf '%7d\\n' ${listed.map((c) => c.pid).join(' ')}; }`;
  return spawnSync('bash', ['-c', `${ps}; p=${p}; kill -TERM -- -$(ps -o pgid= $p | tr -d ' ')`], { encoding: 'utf8', env: lib ? env(lib) : { PATH: process.env.PATH } });
}

test('a kill fed by ps with an empty pid leaves the manager, the server and other minions running', async () => {
  const manager = victim(`${MANAGER}/init.scope`);
  const server = victim(`${MANAGER}/citadel.slice/claude-coordinator.service`);
  const other = victim(`${TURNS}/citadel-turn-80e7ef5d-6167-1.scope`);
  const own = victim(`${TURNS}/${unit}.scope`);
  const r = theLine('', [manager, server, other, own], real);
  assert.equal(await ended(own), 'SIGTERM', 'its own process still stops');
  for (const c of [manager, server, other]) {
    assert.equal(c.signalCode, null, r.stderr);
    process.kill(c.pid!, 0);
  }
  assert.match(r.stderr, /not signalled: -?\d+ \(init\.scope\) isn't this turn's/);
});

test('the same line without the guard stops them all, so the test above can fail', async () => {
  const all = [victim(`${MANAGER}/init.scope`), victim(`${MANAGER}/citadel.slice/claude-coordinator.service`)];
  theLine('', all, null);
  assert.deepEqual(await Promise.all(all.map(ended)), ['SIGTERM', 'SIGTERM']);
});

// What follows is only safe with the stand-in loaded, so each shell first sees it answer for a harmless signal 0.
const LOADED = '[ "$(kill -0 $$)" = "sent 0 to $$" ] || exit 9; ';
const dryRun = (cmd: string, started = since) => spawnSync('bash', ['-c', LOADED + cmd], { encoding: 'utf8', env: env(dry, started) });
const send = (target: number | string, started = since, sig = 'TERM') => dryRun(`kill -${sig} -- ${target}`, started);

test('-1, every process on the account, is always refused', () => {
  const r = send(-1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /every process on the account/);
});

test('which processes a turn may signal, by pid and by group', async () => {
  mkdirSync(join(dir, 'work', 'sub'), { recursive: true });
  const cases: [string, { pid?: number }, boolean, number?][] = [
    ['its own turn', victim(`${TURNS}/${unit}.scope`), true],
    ['an earlier turn of the same minion', victim(`${TURNS}/citadel-turn-80e7ef5d-6176-5.scope`), true, Date.now() + 60_000],
    ['another minion whose number starts the same', victim(`${TURNS}/citadel-turn-80e7ef5d-61760-5.scope`), false],
    ["a test server's turn, started meanwhile", victim(`${TURNS}/citadel-turn-de53702d-1-5.scope`), true],
    ["a test server's turn from before", victim(`${TURNS}/citadel-turn-de53702d-2-5.scope`), false, Date.now() + 60_000],
    ['what a heavy command nobody can name left behind', victim(`${MANAGER}/citadel-heavy.slice/citadel-heavy-1-2.scope`), false],
    ['the same, in its worktree', victim(`${MANAGER}/citadel-heavy.slice/citadel-heavy-1-4.scope`, join(dir, 'work', 'sub')), true, Date.now() + 60_000],
    ["another minion's heavy command, started meanwhile", await heavyFrom(`${TURNS}/citadel-turn-80e7ef5d-6167-5.scope`), false],
    ['its own heavy command from an earlier turn', await heavyFrom(`${TURNS}/citadel-turn-80e7ef5d-6176-5.scope`), true, Date.now() + 60_000],
    ["another minion's ship, started meanwhile", victim(`${MANAGER}/citadel.slice/citadel-land-ce1e7bde-6167-5.service`), false],
    ['the systemd manager', victim(`${MANAGER}/init.scope`), false],
    ["this server's Taskmasters, started meanwhile", victim(`${MANAGER}/citadel-taskmasters.slice/citadel-supervisor-80e7ef5d-1.service`), false],
    ["a test server's Taskmasters", victim(`${MANAGER}/citadel-taskmasters.slice/citadel-supervisor-de53702d-1.service`), true],
    ['an installed service', victim(`${MANAGER}/app.slice/dbus-broker.service`), false],
    ["a container's process, in a folder below its service", victim(`${MANAGER}/citadel.slice/citadel-claude-7.service/libpod-payload-8f/x`), false],
    ["podman's pause process", victim(`${MANAGER}/user.slice/podman-pause-80.scope`), false],
    ['a login session', victim('/user.slice/user-1002.slice/session-4.scope'), false],
    ['one whose cgroup it cannot read', victim(null), true],
  ];
  for (const [what, c, may, started] of cases)
    for (const target of [c.pid!, -c.pid!]) {
      const r = send(target, started);
      assert.equal(r.stdout, may ? `sent 15 to ${target}\n` : '', `${what} (${target > 0 ? 'pid' : 'group'}): ${r.stderr}`);
      assert.equal(r.status, may ? 0 : 1, what);
    }
});

test('asking whether a process is there (signal 0) is never refused: podman takes a no for a dead one', () => {
  const manager = victim(`${MANAGER}/init.scope`);
  assert.equal(send(manager.pid!, since, '0').stdout, `sent 0 to ${manager.pid}\n`);
});

test('it holds however the signal is sent: node, python, zsh, killpg, sigqueue, and the file descriptor pkill and killall use', () => {
  const pid = victim(`${MANAGER}/init.scope`).pid!;
  const pidfd = 'import os, signal, sys\nsignal.pidfd_send_signal(os.pidfd_open(int(sys.argv[1])), 15)';
  const ways: Record<string, string> = {
    node: `'${process.execPath}' -e 'process.kill(-${pid}, "SIGTERM")'`,
    python3: `python3 -c 'import os; os.killpg(${pid}, 15)'`,
    'python3 pidfd': `python3 -c '${pidfd}' ${pid}`,
    'python3 sigqueue': `python3 -c 'import ctypes; ctypes.CDLL(None).sigqueue(${pid}, 15, 0)'`,
    zsh: `zsh -fc 'kill -TERM -${pid}'`,
    pkill: `pkill -g ${pid} sleep`,
    'pkill -q': `pkill -q 1 -g ${pid} sleep`,
  };
  for (const [way, cmd] of Object.entries(ways)) {
    const r = dryRun(cmd);
    if (r.status === 127 || /invalid option/.test(r.stderr)) continue; // no zsh here, or an older pkill
    assert.doesNotMatch(r.stdout, /sent/, way);
    assert.match(r.stderr, /citadel kill guard: not signalled/, way);
  }
  const own = victim(`${TURNS}/${unit}.scope`).pid!;
  assert.match(dryRun(`python3 -c '${pidfd}' ${own}`).stdout, /^sent 15 to \d+$/m, 'its own still goes');
});

test('the server builds it once; with no compiler turns run without it, and the log says so', async (t) => {
  const lib = await killGuardLib(join(dir, 'built'));
  assert.ok(lib && readFileSync(lib).subarray(1, 4).toString() === 'ELF');
  const said = t.mock.method(console, 'error', () => {});
  assert.equal(await killGuardLib(join(dir, 'nocc'), join(dir, 'no-such-cc')), null);
  assert.match(String(said.mock.calls[0].arguments[0]), /kill guard could not be built/);
  assert.ok(await killGuardLib(join(dir, 'nocc')), 'a build that failed once is tried again');
});
