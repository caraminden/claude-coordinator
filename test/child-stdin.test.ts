// #2902: a helper program that quits before reading its input fails its own call and nothing else. Without a listener on the
// child's stdin, the write's EPIPE is an uncaught exception, which node:test fails the running test for.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { namesWarning } from '../src/brief-names.ts';
import { review } from '../src/codex-review.ts';
import { gitEdits } from '../src/decisions.ts';
import { ghSend } from '../src/gh-api.ts';
import { hostCheck } from '../src/host-check.ts';
import { diesUnread } from './dies-unread.ts';
import { tempRoot } from './helpers.ts';

const tmp = tempRoot('child-stdin-');
after(() => tmp.teardown());

/** Run `ask` with every child that has `arg` dying unread, and check that at least one did. */
async function unread<T>(arg: string, ask: () => Promise<T>): Promise<T> {
  const undo = diesUnread(arg);
  try {
    return await ask();
  } finally {
    assert.ok(undo() > 0, `no child with ${arg} was written to`);
  }
}

test("a brief's names check whose tool server dies unread rejects", async () => {
  await assert.rejects(
    unread('/src/mcp.ts', () => namesWarning('Use `x_y`.', { repo: null })),
    /Command failed/,
  );
});

test('a host check whose command dies unread says it was cut off', async () => {
  const end: { failed?: boolean } = {};
  assert.match(await unread('/src/db-view.ts', () => hostCheck({ db: join(tmp.dir, 'none.db'), systemctl: 'false', journalctl: 'false' }, { what: 'db', sql: 'SELECT 1' }, end)), /cut off by SIGKILL/);
  assert.equal(end.failed, true);
});

test('a decisions history whose git cat-file dies unread has the commits without their text', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: tmp.dir });
  git('init', '-qb', 'main');
  writeFileSync(join(tmp.dir, 'CLAUDE.md'), 'A rule (Cara, 2026-11-19).\n');
  git('add', '.');
  git('commit', '-qm', 'x');
  const edits = await unread('cat-file', () => gitEdits(tmp.dir, ['CLAUDE.md'], () => null));
  assert.deepEqual(
    edits.get('CLAUDE.md')?.map((e) => [e.before, e.after]),
    [['', '']],
  );
});

test('a GitHub call whose gh dies unread rejects', async (t) => {
  // Any program will do for gh (a machine may have none): it is killed before it could answer.
  const bin = join(tmp.dir, 'bin');
  mkdirSync(bin);
  symlinkSync('/bin/cat', join(bin, 'gh'));
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => (process.env.PATH = path));
  await assert.rejects(
    unread('--input', () => ghSend('POST', 'repos/o/r/x', {}, { a: 1 })),
    /Command failed/,
  );
});

test('a Codex review whose app-server dies unread says so', async () => {
  const r = await unread('app-server', () => review('look', { cwd: tmp.dir, timeoutMs: 20_000, bin: 'cat', env: { ...process.env, CODEX_HOME: join(tmp.dir, 'codex') } }));
  assert.equal(r.code, 1);
  // 1: cat refuses the arguments, and may be gone before the kill.
  assert.match(r.text, /^codex app-server exited \((null|1)\) before the review finished/);
});
