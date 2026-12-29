// Bringing back a removed minion's folder runs git while the server keeps answering (#3083). A slow stand-in git on
// PATH (it waits, then runs the real one) shows the event loop still turning while each step waits.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { DismissedCleanup } from '../src/dismissed-cleanup.ts';
import { recoverTicketDir, restoreTicketDir } from '../src/workspace.ts';

const root = mkdtempSync(join(tmpdir(), 'restore-dir-'));
after(() => rmSync(root, { recursive: true, force: true }));
const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const bin = join(root, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'git'), `#!/bin/sh\nsleep 0.2\nexec ${real} "$@"\n`);
chmodSync(join(bin, 'git'), 0o755);

const repo = join(root, 'repo');
const git = (args: string[], cwd = repo) => execFileSync(real, args, { cwd, encoding: 'utf8' });
mkdirSync(repo);
git(['init', '-q', '-b', 'main']);
git(['config', 'user.email', 't@t']);
git(['config', 'user.name', 't']);
writeFileSync(join(repo, 'a.txt'), 'a\n');
git(['add', 'a.txt']);
git(['commit', '-q', '-m', 'a']);

/** Run `step` with the slow git, counting the event loop's turns while it runs. */
async function ticking<T>(step: () => T | Promise<T>): Promise<{ out: T; ticks: number }> {
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  try {
    const out = await step();
    return { out, ticks };
  } finally {
    clearInterval(timer);
    process.env.PATH = path;
  }
}

test('restoring a removed worktree with saved work leaves the server answering, and brings all of it back', async () => {
  const cwd = join(root, 'wt');
  git(['worktree', 'add', '-q', '-b', 'ticket/1-x', cwd, 'main']);
  writeFileSync(join(cwd, 'a.txt'), 'staged\n');
  git(['add', 'a.txt'], cwd);
  writeFileSync(join(cwd, 'a.txt'), 'unstaged\n');
  writeFileSync(join(cwd, 'new.txt'), 'new\n');
  git(['add', '-N', 'new.txt'], cwd);
  // The sweep's saved ref: a commit of the work tree whose parents are the branch tip and the index.
  const index = git(['commit-tree', git(['write-tree'], cwd).trim(), '-p', 'HEAD', '-m', 'index'], cwd).trim();
  git(['add', '-A'], cwd);
  const saved = git(['commit-tree', git(['write-tree'], cwd).trim(), '-p', 'HEAD', '-p', index, '-m', 'work'], cwd).trim();
  git(['update-ref', 'refs/saved/1', saved]);
  git(['worktree', 'remove', '--force', cwd]);

  const { out, ticks } = await ticking(() => restoreTicketDir(cwd, repo, 'ticket/1-x', 'refs/saved/1'));
  assert.match(out ?? '', /^Recreated this minion's worktree .*uncommitted work is back/);
  assert.ok(ticks > 20, `the event loop turned only ${ticks} times during ${'a restore of several slow git calls'}`);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), 'unstaged\n');
  assert.equal(git(['show', ':a.txt'], cwd), 'staged\n');
  assert.equal(readFileSync(join(cwd, 'new.txt'), 'utf8'), 'new\n');
  assert.equal(git(['for-each-ref', 'refs/saved']), '');
});

test('making the folder a cut-off minion never had leaves the server answering', async () => {
  const { out, ticks } = await ticking(() => recoverTicketDir(join(root, 'data'), 1, repo, 7, 7, 'Some title'));
  assert.equal(out.branch, 'ticket/7-some-title');
  assert.ok(existsSync(join(out.cwd, 'a.txt')));
  assert.ok(ticks > 20, `the event loop turned only ${ticks} times`);
});

test('a second caller waits for the restore under way, which a deploy waits for too', async () => {
  const cwd = join(root, 'wt2');
  git(['branch', 'ticket/2-y', 'main']);
  const ticket = { id: 2, kind: 'ticket', cwd, branch: 'ticket/2-y' };
  const deps: unknown = { store: { getTicket: () => ticket }, emit: () => {}, dataDir: root };
  const cleanup = new DismissedCleanup(deps as ConstructorParameters<typeof DismissedCleanup>[0]);
  const project = { id: 1, repo_dir: repo } as Parameters<DismissedCleanup['restoreDir']>[1];
  await ticking(async () => {
    const call = () => cleanup.restoreDir({ ...ticket } as Parameters<DismissedCleanup['restoreDir']>[0], project);
    const first = call();
    assert.equal(cleanup.restores(), 1);
    assert.ok(cleanup.isRestoring(2));
    await call();
    assert.ok(existsSync(join(cwd, 'a.txt')), 'the second caller came back before the folder was whole');
    await first;
  });
  assert.equal(cleanup.restores(), 0);
});
