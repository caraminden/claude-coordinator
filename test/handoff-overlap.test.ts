import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// tools/handoff-overlap (#2608): the repo paths two handoffs of a set name, or one names while the leader's branch
// changes it, with no "ships second" between them. The Gemini set (Minions on Gemini retro, fix 1) is pinned as it was.
const root = join(import.meta.dirname, '..');
const tool = join(root, 'tools', 'handoff-overlap');
const fixtures = join(import.meta.dirname, 'fixtures', 'handoff-overlap');
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [tool, ...args], { cwd, encoding: 'utf8' });

test('the Gemini set: src/gemini-link.ts and the two other shared files, none ordered', () => {
  const r = run(root, ...['gemini-app-turns', 'gemini-second-opinion-review', 'gemini-image-tool'].map((n) => join(fixtures, `${n}.md`)));
  assert.equal(r.status, 1, r.stderr);
  assert.equal(
    r.stdout,
    [
      'handoff-overlap: 3 paths named by two or more with no order between them',
      '  deploy/claude-container/gemini/citadel-hook.mjs: gemini-app-turns.md, gemini-second-opinion-review.md',
      '  src/gemini-link.ts: gemini-app-turns.md, gemini-second-opinion-review.md, gemini-image-tool.md',
      '  src/gemini-turn.ts: gemini-app-turns.md, gemini-second-opinion-review.md',
      'Order them: in the one that ships second, a line naming the other handoff (or the path, when only two share it) that says it ships second and rebases on it; or move the edit into one handoff.',
      '',
    ].join('\n'),
  );
  // reports/agy-probe-findings.md is a shared-folder file all three name, and tools/ a folder: neither is a repo path.
  assert.doesNotMatch(r.stdout, /reports\/|tools\/:/);
});

const dir = mkdtempSync(join(tmpdir(), 'handoff-overlap-'));
after(() => rmSync(dir, { recursive: true, force: true })); // timing-ok: own temp dir
const repo = join(dir, 'repo');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
mkdirSync(join(repo, 'src'));
for (const f of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'README.md']) writeFileSync(join(repo, f), 'x\n');
git(repo, 'add', '.');
git(repo, 'commit', '-qm', 'base');
// The leader, #7: commits src/a.ts and still has src/b.ts open in its worktree.
const lead = join(dir, 't7');
git(repo, 'worktree', 'add', '-q', '-b', 'ticket/7-core', lead, 'main');
writeFileSync(join(lead, 'src/a.ts'), 'y\n');
git(lead, 'commit', '-qam', '#7');
writeFileSync(join(lead, 'src/b.ts'), 'open\n');
const hand = (name: string, text: string) => {
  const p = join(dir, `${name}.md`);
  writeFileSync(p, text);
  return p;
};

test('a line naming the path or the other handoff with "ships second" orders the pair; a root file counts', () => {
  const one = hand('alpha-ui', 'Edit `README.md` and src/c.ts:12 and `src/`.\n');
  const two = hand('beta-ui', 'Edit README.md, src/c.ts and https://example.com/src/c.ts.\n');
  let r = run(repo, one, two);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^ {2}README\.md: alpha-ui\.md, beta-ui\.md$/m);
  assert.match(r.stdout, /^ {2}src\/c\.ts: alpha-ui\.md, beta-ui\.md$/m);
  const ordered = hand('gamma-ui', 'Edit README.md and src/c.ts.\n- src/c.ts: this one ships second and rebases.\n');
  r = run(repo, one, ordered);
  assert.match(r.stdout, /README\.md/);
  assert.doesNotMatch(r.stdout, /src\/c\.ts/);
  r = run(repo, one, hand('delta-ui', 'Edit README.md and src/c.ts. Ships after alpha-ui, rebasing on it.\n'));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /no unordered shared paths across 2 handoffs/);
});

test('--after orders a pair, through a chain too; rules files count only when the leader changes them', () => {
  const [a, b, c] = ['one', 'two', 'three'].map((n) => hand(`chain-${n}`, 'Edit src/c.ts.\n'));
  assert.equal(run(repo, a, b, c, '--after', b, a, '--after', c, b).status, 0);
  const r = run(repo, a, b, c, '--after', b, a);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /src\/c\.ts: .*chain-three\.md/);
  const wt = join(dir, 'rules');
  git(repo, 'worktree', 'add', '-q', '-b', 'ticket/8-rules', wt, 'main');
  writeFileSync(join(wt, 'CLAUDE.md'), 'x\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', '#8');
  const [x, y] = ['x', 'y'].map((n) => hand(`rules-${n}`, 'Read CLAUDE.md.\n'));
  assert.equal(run(wt, x, y).status, 0);
  assert.match(run(wt, x, '--leader', '#8').stdout, /CLAUDE\.md: rules-x\.md, ticket\/8-rules \(leader\)/);
});

test('a path-only line orders only a pair; three sharing a file need lines naming each other, as whole words', () => {
  const second = (n: string) => hand(n, 'Edit src/c.ts.\n- src/c.ts: this one ships second and rebases.\n');
  let r = run(repo, hand('first-ui', 'Edit src/c.ts.\n'), second('second-ui'), second('third-ui'));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^ {2}src\/c\.ts: first-ui\.md, second-ui\.md, third-ui\.md$/m);
  r = run(repo, hand('first-ui', 'Edit src/c.ts.\n'), hand('second-ui', 'Edit src/c.ts. Ships after first-ui.\n'), hand('third-ui', 'Edit src/c.ts. Ships after second-ui and rebases on it.\n'));
  assert.equal(r.status, 1, 'first-ui and third-ui still have no order between them');
  assert.match(r.stdout, /^ {2}src\/c\.ts: first-ui\.md, third-ui\.md$/m);
  // src/c.tsx is not src/c.ts, and "start once it ships" is not an order.
  r = run(repo, hand('ab-ui', 'Edit src/c.ts.\n'), hand('cd-ui', 'Edit src/c.ts.\nsrc/c.tsx ships second.\nStart once ab-ui ships.\n'));
  assert.equal(r.status, 1);
});

test('a "ships second" line can name the other handoff by its path', () => {
  const one = hand('path-ui', 'Edit src/c.ts and README.md.\n');
  const cites = (by: string) => run(repo, one, hand('citing-ui', `Edit src/c.ts and README.md.\nShips second, rebases on ${by}.\n`)).status;
  for (const by of ['`handoffs/path-ui.md`', 'project/handoffs/path-ui.md', '/home/x/project/handoffs/path-ui.md', '../path-ui.md']) assert.equal(cites(by), 0, by);
  for (const by of ['handoffs/other-path-ui.md', 'handoffs/path-ui.md.bak', 'handoffs/path-ui.md/notes', 'handoffs/path-ui-two.md', 'other-path-ui']) assert.equal(cites(by), 1, by);
});

test('a longer path ending in a shared path does not order it', () => {
  const r = run(repo, hand('long-one', 'Edit src/c.ts.\n'), hand('long-two', 'Edit src/c.ts.\nx/src/c.ts ships second.\n'));
  assert.equal(r.status, 1);
});

test("--leader reads the leader's branch, committed and still open, by #N or branch name", () => {
  const one = hand('lead-one', 'Edit src/a.ts, src/b.ts and src/c.ts.\n');
  let r = run(repo, one, '--leader', '#7');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^ {2}src\/a\.ts: lead-one\.md, ticket\/7-core \(leader\)$/m);
  assert.match(r.stdout, /^ {2}src\/b\.ts: lead-one\.md, ticket\/7-core \(leader\)$/m);
  assert.doesNotMatch(r.stdout, /src\/c\.ts/);
  r = run(repo, hand('lead-two', 'Edit src/a.ts and src/b.ts. Ships after #7 and rebases on it.\n'), '--leader', 'ticket/7-core');
  assert.equal(r.status, 0, r.stdout);
  r = run(repo, hand('lead-three', 'Edit src/a.ts.\nShips after #71 and rebases on it.\nStart once #7 ships.\n'), '--leader', '#7');
  assert.equal(r.status, 1, 'neither #71 nor a start line orders it after #7');
  r = run(repo, one, '--leader', '#9');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no branch ticket\/9-/);
});
