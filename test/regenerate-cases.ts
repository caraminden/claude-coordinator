// Regenerated files (#1827), the cases both ship scripts run: tools/land.sh in land-regenerate.test.ts and the kit's
// template in scheme-setup-land-regenerate.test.ts, one table for the twin rule's "a test on each side" (Cara,
// 2026-11-22, "Keep both, port by rule"). A ship whose diff is a command's output declares it with the trailers
// Regenerate: and Regenerate-files:, and land.sh takes main's side of those files where they conflict, runs the command
// again after the rebase and commits what it wrote, instead of refusing the ship on the conflict. Each side hands in how
// it makes a repo and ships, and its words where the two scripts word a refusal differently; a case only one script
// has stays in that side's file.
import assert from 'node:assert/strict';
import type { SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

type Git = (cwd: string, ...args: string[]) => string;
// A side's repo: the worktree the ship runs in, the repo main lives in, a ship and the hand-off's --check.
export type Repo = { wt: string; main: string; run: () => SpawnSyncReturns<string>; check: () => SpawnSyncReturns<string> };
export type Side = {
  name: string;
  git: Git;
  // local: the scheme's own land.local.sh, for a side whose declared case runs with one.
  setup: (local?: string) => Repo;
  // Making the files again; the command failed, or wrote outside its files: each script's own words.
  making: RegExp;
  failed: RegExp;
  outside: RegExp;
  // Said besides on either refusal, where the script says more.
  refused?: RegExp;
  // What a side's declared reformat checks besides, and the land.local.sh it ships with.
  declared?: { local: string; more: (r: Repo, res: SpawnSyncReturns<string>) => void };
};

// The "formatter": every .txt file upper-cased in place.
export const FMT = 'for f in *.txt; do tr a-z A-Z <"$f" >"$f.tmp" && mv "$f.tmp" "$f"; done';
export const declare = (cmd: string, files: string) => `Regenerate: ${cmd}\nRegenerate-files: ${files}`;

// A script a command runs to stop the ship it runs under, once: SIGTERM to land.sh itself, as a person's Stop sends
// first (src/ship-stop.ts), or SIGKILL. land.sh is the nearest process above that isn't one of its subshells.
export function stopper(git: Git, wt: string, sig: 'TERM' | 'KILL'): string {
  const at = join(git(wt, 'rev-parse', '--absolute-git-dir'), 'stop-ship');
  writeFileSync(
    at,
    `rm -f "$0"
p=$PPID top=
while [ "$p" -gt 1 ]; do
  case $(sed -z -n 2p "/proc/$p/cmdline" | tr -d '\\0') in */tools/land.sh) top=$p ;; *) [ -z "$top" ] || break ;; esac
  p=$(ps -o ppid= -p "$p" | tr -d ' ')
done
kill -${sig} "$top"
sleep 1
`,
  );
  return `[ ! -e ${at} ] || bash ${at}`;
}

export function write(git: Git, where: string, files: Record<string, string>, msg: string, body?: string) {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(where, f, '..'), { recursive: true });
    writeFileSync(join(where, f), text);
  }
  git(where, 'add', '-A');
  git(where, 'commit', '-qm', msg, ...(body ? ['-m', body] : []));
}

// main with two .txt files and a note; the branch formats the .txt files (declared or not), and main then changes
// a.txt, which conflicts with the formatted copy.
export function reformat<R extends Repo>(side: { git: Git; setup: (local?: string) => R }, body?: string, extra: Record<string, string> = {}, local?: string): R {
  const { git } = side;
  const r = side.setup(local);
  write(git, r.main, { 'a.txt': 'one\n', 'b.txt': 'bee\n', 'notes.md': 'note\n' }, 'base files');
  git(r.wt, 'merge', '-q', '--ff-only', 'main');
  write(git, r.wt, { 'a.txt': 'ONE\n', 'b.txt': 'BEE\n', ...extra }, '#1: format the txt files', body);
  write(git, r.main, { 'a.txt': 'one\ntwo\n' }, 'a.txt: two');
  return r;
}

export function regenerateCases(side: Side) {
  const { git } = side;
  const show = (r: Repo, f: string) => git(r.main, 'show', `main:${f}`);

  test(`${side.name}: what a declared command made that a commit hook refuses stops the ship`, () => {
    const r = reformat(side, declare(FMT, '*.txt'));
    const hooks = join(git(r.wt, 'rev-parse', '--absolute-git-dir'), 'refusing-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho "the hook says no" >&2\nexit 1\n', { mode: 0o755 });
    git(r.wt, 'config', 'core.hooksPath', hooks);
    const res = r.run();
    assert.notEqual(res.status, 0, res.stderr);
    assert.match(res.stderr, /the hook says no/);
    assert.equal(show(r, 'a.txt'), 'one\ntwo', 'nothing shipped');
    assert.equal(git(r.wt, 'status', '--porcelain'), '', 'and nothing is left half made');
  });

  test(`${side.name}: without a declaration, a reformat main's newer change conflicts with is refused, with the hint`, () => {
    const r = reformat(side);
    const res = r.run();
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /conflicted files: a\.txt\..*declare it instead: a commit with the trailers Regenerate: <command> and Regenerate-files:/);
    assert.equal(show(r, 'a.txt'), 'one\ntwo');
  });

  test(`${side.name}: a declared reformat ships through main's change: the files take main's side and the command runs again after the rebase`, () => {
    const r = reformat(side, declare(FMT, '*.txt'), {}, side.declared?.local);
    assert.equal(r.check().status, 0, 'the hand-off check counts the declared conflict as clean');
    const res = r.run();
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, side.making);
    assert.equal(show(r, 'a.txt'), 'ONE\nTWO', "main's new line, formatted");
    assert.equal(show(r, 'b.txt'), 'BEE');
    assert.equal(git(r.main, 'log', '-1', '--format=%s', 'main'), `#1: regenerated at ship time: ${FMT}`);
    assert.equal(git(r.wt, 'status', '--porcelain'), '');
    side.declared?.more(r, res);
  });

  test(`${side.name}: a conflict outside the declared files still refuses, naming that file`, () => {
    const r = reformat(side, declare(FMT, '*.txt'), { 'notes.md': 'branch note\n' });
    write(git, r.main, { 'notes.md': 'main note\n' }, 'notes: main');
    const check = r.check();
    assert.equal(check.status, 3, check.stderr);
    assert.match(check.stderr, /conflicted files: notes\.md\./);
    const res = r.run();
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /conflicted files: notes\.md\./);
    assert.equal(show(r, 'notes.md'), 'main note');
  });

  test(`${side.name}: a declared command that fails, or writes outside its files, refuses and the worktree is put back`, () => {
    for (const [cmd, want] of [
      [`${FMT}; echo touched >new.txt; echo formatter broke >&2; exit 4`, side.failed],
      [`${FMT}; echo stray >>notes.md; echo made >made.log`, side.outside],
    ] as const) {
      const r = reformat(side, declare(cmd, '*.txt'));
      const main = git(r.main, 'rev-parse', 'main');
      const res = r.run();
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, want);
      if (side.refused) assert.match(res.stderr, side.refused);
      assert.equal(git(r.main, 'rev-parse', 'main'), main);
      assert.equal(git(r.wt, 'status', '--porcelain'), '');
      assert.equal(readFileSync(join(r.wt, 'notes.md'), 'utf8'), 'note\n');
      assert.ok(!existsSync(join(r.wt, 'new.txt')) && !existsSync(join(r.wt, 'made.log')));
    }
  });

  test(`${side.name}: a Stop while a declared command runs ends the command and leaves the branch checked out and clean, and the next try ships`, async () => {
    const r = reformat(side);
    // Half its work, the Stop, then the rest, which must not be written: the ship has put the tree back by then.
    git(r.wt, 'commit', '-q', '--amend', '-m', '#1: format the txt files', '-m', declare(`${FMT}; echo half >made.txt; ${stopper(git, r.wt, 'TERM')}; echo late >>b.txt; ${FMT}`, '*.txt'));
    const main = git(r.main, 'rev-parse', 'main');
    const res = r.run();
    assert.notEqual(res.status, 0, res.stderr);
    assert.match(res.stderr, side.making);
    await sleep(1500); // timing-ok: the command's late write comes 1 s after the Stop, or never
    assert.equal(git(r.main, 'rev-parse', 'main'), main);
    assert.equal(git(r.wt, 'branch', '--show-current'), 'ticket/1-x');
    assert.equal(git(r.wt, 'status', '--porcelain'), '');
    const again = r.run();
    assert.equal(again.status, 0, again.stderr);
    assert.equal(show(r, 'a.txt'), 'ONE\nTWO');
    assert.equal(show(r, 'made.txt'), 'HALF');
  });

  test(`${side.name}: a command with no files declared, or files with no command, is refused before anything moves`, () => {
    for (const [body, want] of [
      ['Regenerate: true', /a Regenerate: trailer but no Regenerate-files:/],
      ['Regenerate-files: *.txt', /a Regenerate-files: trailer but no Regenerate: <command>/],
      [declare('true', '!a.txt'), /plain \.gitattributes patterns, not "!a\.txt"/],
    ] as const) {
      const r = reformat(side, body);
      const main = git(r.main, 'rev-parse', 'main');
      const res = r.run();
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, want);
      assert.equal(git(r.main, 'rev-parse', 'main'), main);
    }
  });

  // A repo's own .gitattributes outranks land.sh's attributes file (Peek, Dec 9: ships refused on a declared
  // tools/affected-map.txt with merge=affected-map in its .gitattributes): its declared files take main's side all the
  // same, unregistered driver or not, and an undeclared file keeps its driver, registered or built in.
  test(`${side.name}: a declared file the repo's .gitattributes gives a merge driver still takes main's side, in the hand-off check and the ship; other files keep theirs`, () => {
    const r = side.setup();
    git(r.main, 'config', 'merge.both.driver', 'test %P = notes.md && cat %B >>%A');
    const base = { 'a.txt': 'one\n', 'b.txt': 'bee\n', 'notes.md': 'note\n', 'log.md': 'a\n' };
    write(git, r.main, { ...base, '.gitattributes': '*.txt merge=gen.map\nnotes.md merge=both\nlog.md merge=union\n' }, 'base files');
    git(r.wt, 'merge', '-q', '--ff-only', 'main');
    write(git, r.wt, { 'a.txt': 'ONE\n', 'b.txt': 'BEE\n', 'notes.md': 'note\nbranch\n', 'log.md': 'a\nb\n' }, '#1: format the txt files', declare(FMT, '*.txt'));
    write(git, r.main, { 'a.txt': 'one\ntwo\n', 'notes.md': 'note\nmain\n', 'log.md': 'a\nc\n' }, 'main: two, a note and a log line');
    const check = r.check();
    assert.equal(check.status, 0, check.stderr);
    const res = r.run();
    assert.equal(res.status, 0, res.stderr);
    assert.equal(show(r, 'a.txt'), 'ONE\nTWO', "main's new line, formatted");
    assert.equal(show(r, 'notes.md'), 'note\nmain\nnote\nbranch', 'the repo-registered driver merged the undeclared file');
    assert.equal(show(r, 'log.md'), 'a\nc\nb', 'the built-in union driver merged the undeclared file');
    assert.equal(git(r.wt, 'status', '--porcelain'), '');
  });

  // git runs a driver from the folder it merges in, and the early check's is a scratch one (Peek, Dec 9: a driver given
  // as tools/<script> counted every clash in its file as a conflict there): it runs from the repo's top, as in the rebase,
  // quoted placeholders and all.
  // A Regenerate ship's stand-in for the driver (regen_overrides) runs it the same way.
  for (const body of [undefined, declare('true', 'gen.out')]) {
    test(`${side.name}: a repo driver given as a relative command merges in the hand-off check and the ship${body ? ', on a Regenerate ship too' : ''}`, () => {
      const r = side.setup();
      git(r.main, 'config', 'merge.rel.driver', `tools/both.sh '%O' %A "%B"`);
      write(git, r.main, { 'notes.md': 'note\n', 'gen.out': '\n', 'tools/both.sh': 'cat "$3" >>"$2"\n', '.gitattributes': 'notes.md merge=rel\n' }, 'base files');
      chmodSync(join(r.main, 'tools/both.sh'), 0o755);
      git(r.main, 'commit', '-qam', 'the driver runs');
      git(r.wt, 'merge', '-q', '--ff-only', 'main');
      write(git, r.wt, { 'notes.md': 'note\nbranch\n' }, '#1: a note', body);
      write(git, r.main, { 'notes.md': 'note\nmain\n' }, 'main: a note');
      const check = r.check();
      assert.equal(check.status, 0, check.stderr);
      assert.doesNotMatch(check.stdout + check.stderr, /conflict/, 'merge-tree merged it, with no rebase to fall back on');
      const res = r.run();
      assert.equal(res.status, 0, res.stderr);
      assert.equal(show(r, 'notes.md'), 'note\nmain\nnote\nbranch', 'the driver merged it');
    });
  }

  // Made again on main with no conflict at all, and an unchanged result adds no commit.
  test(`${side.name}: a declared generated file with no conflict is made again on main all the same, and an unchanged result adds no commit`, () => {
    const r = side.setup();
    write(git, r.main, { 'list.txt': 'b\na\n', 'gen.out': 'a\nb\n' }, 'list and its sorted copy');
    git(r.wt, 'merge', '-q', '--ff-only', 'main');
    write(git, r.wt, { 'other.md': 'x\n' }, '#1: other', declare('sort list.txt >gen.out', 'gen.out'));
    write(git, r.main, { 'list.txt': 'c\nb\na\n' }, 'list: c, without its copy made again');
    const res = r.run();
    assert.equal(res.status, 0, res.stderr);
    assert.equal(show(r, 'gen.out'), 'a\nb\nc');
    const r2 = side.setup();
    write(git, r2.main, { 'gen.out': '\n' }, 'gen');
    git(r2.wt, 'merge', '-q', '--ff-only', 'main');
    write(git, r2.wt, { 'other.md': 'x\n' }, '#1: other', declare('true', 'gen.out'));
    const again = r2.run();
    assert.equal(again.status, 0, again.stderr);
    assert.equal(git(r2.main, 'log', '-1', '--format=%s', 'main'), '#1: other');
  });
}
