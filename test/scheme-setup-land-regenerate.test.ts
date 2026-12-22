// Regenerated files (#1827) on the scheme-setup template land.sh: the cases both ship scripts share are in
// regenerate-cases.ts; these are the ones only the template says or has.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { env, git, setup } from './scheme-setup-land-fixture.ts';
import { FMT, declare, reformat, regenerateCases, stopper, write as writeWith } from './regenerate-cases.ts';

regenerateCases({
  name: 'the kit template',
  git,
  setup: (local?: string) => {
    const r = setup('true', {}, local);
    return { ...r, check: () => spawnSync('bash', [join(r.wt, 'tools', 'land.sh'), '--check'], { cwd: r.wt, encoding: 'utf8', timeout: 90_000, env }) };
  },
  making: /making \*\.txt again on [0-9a-f]+: for f in/,
  failed: /the Regenerate command `.*exit 4` failed \(exit 4\) on the rebased branch, and what it wrote was put back\. Its output ended: formatter broke/,
  outside: /changed files outside Regenerate-files \(\*\.txt\): (made\.log notes\.md|notes\.md made\.log), and they were put back/,
  refused: /the Regenerate command failed on the rebased branch \(above\), so main is untouched/,
  // The template's own: such a ship holds the line and ships alone, and with MERGES and a land_rebased of the scheme's
  // own the Regenerate files join MERGES's attributes, and the hook runs after.
  declared: {
    local: `MERGES='notes.md main'\nland_rebased() { cat a.txt >"$(git rev-parse --absolute-git-dir)/seen"; }\n`,
    more: (r, res) => {
      assert.match(res.stderr, /declares Regenerate files \(\*\.txt\), so it holds the line/);
      assert.equal(readFileSync(join(git(r.wt, 'rev-parse', '--absolute-git-dir'), 'seen'), 'utf8'), 'ONE\nTWO\n', 'land_rebased ran on the regenerated files');
    },
  },
});

const write = (where: string, files: Record<string, string>, msg: string, body?: string) => writeWith(git, where, files, msg, body);
const show = (r: { main: string }, f: string) => git(r.main, 'show', `main:${f}`);

// The template's only, from its fix for refusing ships as lost their titles (#1866); Citadel's lost-title check is
// tools/land/prepare.sh's and is not this case.
test("a refused ship's regenerated commit leaves with it, so titles ending in (#N) aren't refused as lost on the next try", () => {
  // The check fails once, after the command ran.
  const r = setup('[ -e "$(git rev-parse --absolute-git-dir)/tried" ] || { touch "$(git rev-parse --absolute-git-dir)/tried"; exit 1; }', {});
  write(r.wt, { 'a.txt': 'ONE\n' }, 'format the txt files (#1)', declare(FMT, '*.txt'));
  write(r.main, { 'b.txt': 'bee\n' }, 'b.txt');
  const res = r.run();
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /making \*\.txt again/);
  assert.equal(git(r.wt, 'log', '-1', '--format=%s'), 'format the txt files (#1)', 'the branch is left without the commit the script made');
  assert.equal(git(r.wt, 'branch', '--show-current'), 'ticket/1-x');
  const again = r.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(show(r, 'b.txt'), 'BEE');
});

const gitDir = (r: { wt: string }) => git(r.wt, 'rev-parse', '--absolute-git-dir');
const side = { git, setup: (local?: string) => ({ ...setup('true', {}, local), check: () => assert.fail('no hand-off check here') as never }) };

// The template's only: it ships from a detached HEAD, so a kill leaves the worktree off its branch (Citadel's stays on it).
test('a landing killed while a second declared command runs is put back on its branch, clean, by the next one, which keeps the edits it found', () => {
  const r = reformat(side);
  const kill = `${FMT}; echo half >>a.txt; ${stopper(git, r.wt, 'KILL')}`;
  git(r.wt, 'commit', '-q', '--amend', '-m', '#1: format the txt files', '-m', `Regenerate: ${FMT}\n${declare(kill, '*.txt')}`);
  const res = r.run({ TMPDIR: r.dir }); // the killed run leaves its log there
  assert.equal(res.signal, 'SIGKILL', res.stderr);
  assert.equal(git(r.wt, 'branch', '--show-current'), '', 'killed outright, it left the worktree detached');
  assert.notEqual(git(r.wt, 'status', '--porcelain'), '');
  const again = r.run();
  assert.equal(again.status, 0, again.stderr);
  const kept = /its uncommitted changes are kept in (\S+)/.exec(again.stderr)?.[1];
  assert.ok(kept, again.stderr);
  assert.match(readFileSync(kept, 'utf8'), /^\+half$/m);
  assert.equal(show(r, 'a.txt'), 'ONE\nTWO\nhalf'); // each command once: the killed run's half write is only in the patch
  assert.equal(git(r.wt, 'status', '--porcelain'), '');
});

test('a new file a killed command left is named by the next try, which ships it once the leftover is deleted', () => {
  const r = reformat(side);
  const kill = `${FMT}; echo made >made.txt; ${stopper(git, r.wt, 'KILL')}`;
  git(r.wt, 'commit', '-q', '--amend', '-m', '#1: format the txt files', '-m', declare(kill, '*.txt'));
  assert.equal(r.run({ TMPDIR: r.dir }).signal, 'SIGKILL');
  for (const which of ['the next try', 'the one after']) {
    const res = r.run();
    assert.equal(res.status, 1, `${which}: ${res.stderr}`);
    assert.match(res.stderr, /left files that wouldn't ship: made\.txt\./, which);
  }
  assert.equal(show(r, 'a.txt'), 'one\ntwo');
  const note = join(gitDir(r), 'land-regen-was');
  const killed = readFileSync(note, 'utf8');
  const [, start] = /^\d+ \(.*\) (?:\S+ ){19}(\d+)/.exec(readFileSync('/proc/self/stat', 'utf8'))!;
  writeFileSync(note, killed.replace(/^.*$/m, `${process.pid} ${start}`));
  assert.match(r.run().stderr, /a landing is still running in .*making its Regenerate files/, 'one still at it is no killed one');
  writeFileSync(note, killed);
  rmSync(join(r.wt, 'made.txt'));
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(show(r, 'made.txt'), 'made');
  r.commit(r.wt, 'c.md', 'c\n');
  writeFileSync(join(r.wt, 'mine.txt'), 'a scratch file\n');
  assert.equal(r.run().status, 0, 'an untracked file made later is no leftover');
});

test('a landing stopped after its check changed a tracked file goes back on its branch, its changes kept, with nothing left to recover', () => {
  const r = setup('true', {}, `CHECK='if [ -e "$STOP" ]; then echo dirt >>a.txt; bash "$STOP"; fi'\n`);
  stopper(git, r.wt, 'TERM');
  r.commit(r.wt, 'c.txt', 'c\n');
  r.commit(r.main, 'a.txt', 'one\ntwo\n');
  const res = r.run({ STOP: join(gitDir(r), 'stop-ship') });
  assert.notEqual(res.status, 0, res.stderr);
  assert.equal(git(r.wt, 'branch', '--show-current'), 'ticket/1-x', res.stderr);
  assert.equal(git(r.wt, 'status', '--porcelain'), '');
  assert.match(res.stderr, /its uncommitted changes are kept in/);
  assert.ok(!existsSync(join(gitDir(r), 'land-branch')));
  const again = r.run();
  assert.equal(again.status, 0, again.stderr);
});

test("a worktree killed while stacked on another ship's Regenerate commit doesn't take that ship's command", () => {
  const r = setup('true', {});
  r.commit(r.wt, 'c.txt', 'c\n');
  // Where a kill behind ticket/2-other leaves it: its own commit on top of the other ship's, which main doesn't have yet.
  git(r.wt, 'checkout', '-q', '--detach', 'main');
  write(r.wt, { 'a.txt': 'ONE\n' }, '#2: format the txt files', declare(FMT, '*.txt'));
  git(r.wt, 'cherry-pick', 'ticket/1-x');
  writeFileSync(join(gitDir(r), 'land-branch'), `ticket/1-x\n${git(r.wt, 'rev-parse', 'HEAD')}\n`);
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /is back on ticket\/1-x as it was/);
  assert.doesNotMatch(res.stderr, /declares Regenerate files|making \*\.txt again/);
  assert.equal(show(r, 'c.txt'), 'c');
});
