// tools/citadel-stop.ts (#2497): a turn stops its own processes by name, and nobody else's. Which are its own: a turn
// scope of the same minion, a heavy scope bound to one, or a working folder inside its $TMPDIR or linked worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, tooWide, turnScopesOf, whyMine, type Proc, type Self } from '../tools/citadel-stop.ts';

const TURNS = '/user.slice/user-1002.slice/user@1002.service/citadel.slice/citadel-turns.slice';
const ME = `${TURNS}/citadel-turn-80e7ef5d-4698-1796023941871.scope`;
const proc = (pid: number, cgroup: string, cwd: string | null = '/home/x'): Proc => ({ pid, ppid: 1, start: '1', cmd: 'node dev.ts', cgroup, cwd });

test('a process is yours by its turn scope, a heavy scope bound to it, or its folder; never by anything wider', () => {
  const me: Self = {
    turnScopes: turnScopesOf(ME),
    roots: ['/data/tmp/4698', '/data/tickets/4698'],
    skip: new Set([7]),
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
  // Outside a turn scope only folders count.
  assert.equal(whyMine(proc(22, ME, '/elsewhere'), { ...me, turnScopes: turnScopesOf('/user.slice/session-3.scope') }), null);
  for (const wide of ['/', '/tmp', '/home', '/home/cara', '/var/tmp']) assert.ok(tooWide(wide, '/home/cara'), wide);
  assert.equal(tooWide('/home/cara/.local/share/claude-coordinator/projects/2/tmp/4698', '/home/cara'), false);
});

test('the pattern is a regex over the whole command line, and a lone option is refused, not taken as a pattern', () => {
  assert.equal(parseArgs(['dev\\.ts']).pattern.source, 'dev\\.ts');
  assert.deepEqual(parseArgs(['x', '--list', '-s', 'int']).signal, 'SIGINT');
  assert.equal(parseArgs(['--', '-f']).pattern.source, '-f');
  for (const bad of [[], ['-f'], ['a', 'b'], ['x', '--signal'], ['--help']]) assert.throws(() => parseArgs(bad), /usage: citadel-stop/, bad.join(' '));
});

test("it stops its own match and leaves another worktree's process with the same command line running", async () => {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'citadel-stop-')));
  const mine = join(base, 'mine');
  const other = join(base, 'other-worktree');
  mkdirSync(mine);
  mkdirSync(other);
  const marker = `${process.pid % 1000}.${Date.now() % 100000}`;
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
    assert.match(out, new RegExp(`stopped 1 of yours[^]*${a.pid}  sleep ${marker}  \\(works in ${mine}\\)`));
    assert.match(out, new RegExp(`left running 1 that match but aren't yours[^]*: ${b.pid}$`, 'm'));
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
