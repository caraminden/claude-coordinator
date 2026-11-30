// tools/citadel-stop.ts (#2497): a turn stops its own processes by name, and nobody else's. Which are its own: a turn
// scope of the same minion, a heavy scope bound to one, or a working folder inside its $TMPDIR or linked worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessOf, parseArgs, tooWide, turnScopesOf, whyMine, type Proc, type Self } from '../tools/citadel-stop.ts';

const TURNS = '/user.slice/user-1002.slice/user@1002.service/citadel.slice/citadel-turns.slice';
const ME = `${TURNS}/citadel-turn-80e7ef5d-4698-1796023941871.scope`;
const proc = (pid: number, cgroup: string, cwd: string | null = '/home/x', ppid = 1, cmd = 'node dev.ts'): Proc => ({ pid, ppid, start: '1', cmd, cgroup, cwd });

test('a process is yours by its turn scope, a heavy scope bound to it, or its folder; never by anything wider', () => {
  const me: Self = {
    turnScopes: turnScopesOf(ME),
    roots: ['/data/tmp/4698', '/data/tickets/4698'],
    skip: new Set([7]),
    harness: new Set([30, 31]),
    boundTo: (u) => ({ 'citadel-heavy-1-2.scope': 'citadel-turn-80e7ef5d-4698-1796023941871.scope', 'citadel-heavy-3-4.scope': 'citadel-turn-80e7ef5d-4700-1796023941999.scope' })[u] ?? null,
  };
  assert.equal(whyMine(proc(10, ME), me), 'your turn');
  // an earlier turn of the same minion left its dev server running
  assert.equal(whyMine(proc(11, `${TURNS}/citadel-turn-80e7ef5d-4698-1796000000000.scope`), me), 'your turn');
  assert.equal(whyMine(proc(12, `/x/citadel-heavy.slice/citadel-heavy-1-2.scope`), me), 'your heavy command');
  assert.equal(whyMine(proc(13, `${TURNS}/citadel-turn-80e7ef5d-4700-1796023941999.scope`), me), null, "another minion's turn");
  assert.equal(whyMine(proc(14, `${TURNS}/citadel-turn-80e7ef5d-46980-1796023941871.scope`), me), null, 'a minion id that only starts like yours');
  assert.equal(whyMine(proc(15, `${TURNS}/citadel-turn-0badc0de-4698-1796023941871.scope`), me), null, "a dev copy's minion 4698");
  assert.equal(whyMine(proc(16, `/x/citadel-heavy.slice/citadel-heavy-3-4.scope`), me), null, "another minion's heavy command");
  assert.equal(whyMine(proc(17, '/user.slice/user@1002.service/citadel.slice/citadel.service', '/home/cara/claude-coordinator'), me), null, 'Citadel itself');
  assert.equal(whyMine(proc(18, '/other.scope', '/data/tmp/4698/dev'), me), 'works in /data/tmp/4698');
  assert.equal(whyMine(proc(19, '/other.scope', '/data/tickets/4698'), me), 'works in /data/tickets/4698');
  assert.equal(whyMine(proc(20, '/other.scope', '/data/tickets/46980'), me), null, 'a folder that only starts like yours');
  assert.equal(whyMine(proc(21, '/other.scope', null), me), null);
  assert.equal(whyMine(proc(7, ME), me), null, 'this command and its ancestors (the shell, the turn’s claude)');
  assert.equal(whyMine(proc(30, ME, '/data/tmp/4698'), me), null, "the turn's own tools, even in its folder");
  assert.equal(whyMine(proc(32, '/x/citadel-heavy.slice/citadel-heavy-31-99.scope', '/data/tmp/4698'), me), null, 'a heavy scope one of them started');
  assert.equal(whyMine(proc(33, `${TURNS}/citadel-turn-80e7ef5d-4698-1796000000000.service`), me), 'your turn', 'a turn the supervisor declined runs in a .service');
  // Outside a turn scope only folders count.
  assert.equal(whyMine(proc(22, ME, '/elsewhere'), { ...me, turnScopes: turnScopesOf('/user.slice/session-3.scope') }), null);
  for (const wide of ['/', '/tmp', '/home', '/home/cara', '/var/tmp']) assert.ok(tooWide(wide, '/home/cara'), wide);
  assert.equal(tooWide('/home/cara/.local/share/claude-coordinator/projects/2/tmp/4698', '/home/cara'), false);
});

test("the turn's own tools are its claude's children other than a Bash call's shell, and everything under them", () => {
  const procs = [
    proc(1000, ME, '/w', 999, '/home/cara/.local/bin/claude -p --model x'),
    proc(1001, ME, '/w', 1000, '/usr/bin/zsh -c source /home/cara/.claude/shell-snapshots/snapshot-zsh-1.sh && eval citadel-stop node'),
    proc(1002, ME, '/w', 1001, 'node tools/citadel-stop.ts node'),
    proc(1003, ME, '/w', 1000, '/bin/bash -c npm run dev'),
    proc(1004, ME, '/w', 1003, 'node app/dev/dev.ts'),
    proc(1005, ME, '/w', 1000, 'bash /run/turns/4698-1/pin/bin/heavy-unit --what mise x npm:typescript -- tsc --lsp'),
    proc(1006, '/x/citadel-heavy-1005-7.scope', '/w', 1005, 'node tsc --lsp'),
    proc(1007, ME, '/w', 1000, 'node /run/turns/4698-1/pin/mcp.ts'),
    proc(1008, ME, '/w', 1007, 'node child-of-mcp.ts'),
    proc(1009, ME, '/w', 1, 'node daemonized.ts'),
  ];
  assert.deepEqual([...harnessOf(procs, new Set([1002, 1001, 1000, 999]))].sort(), [1005, 1006, 1007, 1008]);
  assert.equal(harnessOf(procs, new Set([1002, 1001])).size, 0, 'no claude among the ancestors: nothing to carve out');
});

test('the pattern is a regex over the whole command line, and a lone option is refused, not taken as a pattern', () => {
  assert.equal(parseArgs(['dev\\.ts']).pattern.source, 'dev\\.ts');
  assert.deepEqual(parseArgs(['x', '--list', '-s', 'int']).signal, 'SIGINT');
  assert.equal(parseArgs(['--', '-f']).pattern.source, '-f');
  for (const bad of [[], ['-f'], ['a', 'b'], ['x', '--signal'], ['x', '-s', 'TREM'], ['--help']]) assert.throws(() => parseArgs(bad), /usage: citadel-stop/, bad.join(' '));
});

test("it stops its own match and leaves another worktree's process with the same command line running", async () => {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'citadel-stop-')));
  const mine = join(base, 'mine');
  const other = join(base, 'other-worktree');
  mkdirSync(mine);
  mkdirSync(other);
  const marker = `${1000 + (process.pid % 100000)}.${Date.now() % 100000}`; // at least 1000 s, unique to this run
  const start = (cwd: string) => spawn('sleep', [marker], { cwd, stdio: 'ignore' });
  const a = start(mine);
  const b = start(other);
  const aExit = new Promise((r) => a.once('exit', (_c, s) => r(s)));
  try {
    // Both run in the test's own cgroup, so a cgroup that isn't a turn scope leaves only the folder rule: $TMPDIR is mine.
    const out = execFileSync(process.execPath, [join(import.meta.dirname, '..', 'tools', 'citadel-stop.ts'), `^sleep ${marker.replace('.', '\\.')}$`], {
      cwd: mine,
      env: { ...process.env, TMPDIR: mine, CITADEL_STOP_CGROUP: '/test.slice/not-a-turn.scope' },
      encoding: 'utf8',
    });
    const [stopped, left] = out.split('left running');
    assert.ok(stopped.includes(` ${a.pid} `) && !stopped.includes(` ${b.pid} `), out);
    assert.ok(left?.trim().endsWith(`: ${b.pid}`), out);
    assert.equal(await aExit, 'SIGTERM');
    assert.equal(b.exitCode, null);
    assert.doesNotThrow(() => process.kill(b.pid!, 0), "the other worktree's process is still running");
  } finally {
    a.kill('SIGKILL');
    b.kill('SIGKILL');
    await new Promise((r) => (b.exitCode !== null || b.signalCode !== null ? r(null) : b.once('exit', r)));
    rmSync(base, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
