// The scheme-setup template land.sh: the land itself, numbered things and the line for the land lock.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { root, env, git, n, setup, landLockFree, until, queueSetup, sleep, timingLines } from './scheme-setup-land-fixture.ts';
import { queueCases } from './queue-cases.ts';

// The day's land.md in the retro log (#1320): Citadel's timing fields, the ones the kit's landings have.
const timings = (shared: string) => timingLines(join(shared, 'retro-log'));
const TIMING = /^- \d\d:\d\d:\d\dZ · timing · ticket\/1-x · line \d+ · rebase \d+ · ci-queue - · ci-run - · /;

test('rebases onto main, checks, fast-forwards main and pushes it past the pre-push hook; logs its timing and ends on the ship line', () => {
  const r = setup();
  r.commit(r.wt, 'b.txt', 'mine\n');
  r.commit(r.main, 'c.txt', 'someone else\n');
  const shared = join(r.dir, 'shared');
  const res = r.run({ COORDINATOR_SHARED_DIR: shared });
  assert.equal(res.status, 0, res.stderr);
  const tip = git(r.wt, 'rev-parse', 'HEAD');
  assert.equal(git(r.main, 'rev-parse', 'main'), tip);
  assert.equal(git(r.origin, 'rev-parse', 'main'), tip);
  assert.equal(git(r.main, 'log', '--format=%s', '-3'), 'b.txt: mine\nc.txt: someone else\nbase');
  assert.equal(res.stderr.trimEnd().split('\n').pop(), `ship: landed ${tip.slice(0, 12)} batch 1 of 1 deploy none`);
  const [line, ...more] = timings(shared);
  assert.match(line, TIMING);
  assert.ok(line.endsWith(' · landed'), line);
  assert.deepEqual(more, []);
});

test('a red check leaves main and origin untouched, and the ship line and timing line say refused', () => {
  const r = setup();
  const before = git(r.main, 'rev-parse', 'main');
  r.commit(r.wt, 'red', 'x\n');
  const shared = join(r.dir, 'shared');
  const res = r.run({ COORDINATOR_SHARED_DIR: shared });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /check failed/);
  assert.equal(git(r.main, 'rev-parse', 'main'), before);
  assert.equal(git(r.origin, 'rev-parse', 'main'), before);
  assert.match(res.stderr.trimEnd().split('\n').pop()!, /^ship: refused [0-9a-f]{12} batch 1 of 1 deploy none$/);
  const [line] = timings(shared);
  assert.match(line, TIMING);
  assert.ok(line.endsWith(' · refused at check'), line);
});

// The check runs under the land lock, so it must end and must not take the lock with it (#468 S10-2).

test('a check that hangs is stopped at the time limit, says so, and lets go of the lock', () => {
  const r = setup('sleep 30');
  const before = git(r.main, 'rev-parse', 'main');
  r.commit(r.wt, 'b.txt', 'mine\n');
  const t = Date.now();
  const res = r.run({ LAND_CHECK_TIMEOUT: '2' });
  assert.ok(Date.now() - t < 20_000, `stopped at the limit, not run out: ${Date.now() - t} ms`);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /the check ran past 2s and was stopped/);
  assert.match(res.stderr, /check failed/);
  assert.equal(git(r.main, 'rev-parse', 'main'), before);
  assert.ok(landLockFree(r), 'the land lock is free');
});

test('a process the check leaves running does not hold the land lock', () => {
  const pidFile = join(root, `left-${n + 1}.pid`);
  const r = setup('sleep 30 >/dev/null 2>&1 & echo $! >"$LEFT_PID"');
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = r.run({ LEFT_PID: pidFile });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  try {
    assert.equal(res.status, 0, res.stderr);
    assert.ok(landLockFree(r), 'the land lock is free while the leftover process runs');
  } finally {
    process.kill(pid);
  }
});

// Theory of Crafting, 2026-11-11: a landing run inside a person's container can't see the host's pids (its own pid
// namespace), so it swept every live ticket ahead of it as dead. The land tool runs it on the host instead.
test("refuses in a person's container, before it takes a place in line", () => {
  const r = setup();
  r.commit(r.wt, 'b.txt', 'two\n');
  const res = r.run({ COORDINATOR_CONTAINER: '1' });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /runs in a container: call the land tool/);
  assert.equal(existsSync(join(r.main, '.git', 'land-queue')), false, 'it never joined the line');
  assert.equal(git(r.main, 'log', '-1', '--format=%s'), 'base');
});

// The smoke check (#1012): before the line, so its refusals never wait in it.
test('the smoke check refuses a conflict before the line, with main and the branch untouched (#1012)', () => {
  const r = setup();
  r.commit(r.wt, 'a.txt', 'mine\n');
  r.commit(r.main, 'a.txt', 'theirs\n');
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  const main = git(r.main, 'rev-parse', 'main');
  const res = r.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /by git merge-tree before the line, so nothing landed; conflicted files: a\.txt\./);
  assert.match(res.stderr, /^land: smoke: it conflicts with main, before the line \(\d+ s\), so nothing landed and nobody waited on it\./m);
  assert.doesNotMatch(res.stderr, /^queue: /m, 'it never got in line');
  assert.equal(git(r.main, 'rev-parse', 'main'), main);
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine);
  assert.equal(git(r.wt, 'branch', '--show-current'), 'ticket/1-x');
});

test("SMOKE_CMD, the scheme's quick check, runs in the worktree before the line: red refuses there, past SMOKE_TIMEOUT it doesn't decide (#1012)", () => {
  const cmd = 'echo "smoke in $PWD" >>"$SMOKE_LOG"; sleep "${SMOKE_SLEEP:-0}"; [ -z "$SMOKE_RED" ] || { echo "lint: b.txt is wrong"; exit 3; }';
  const r = setup('test ! -e red', { SMOKE_CMD: cmd, SMOKE_TIMEOUT: '2' });
  r.commit(r.wt, 'b.txt', 'mine\n');
  const log = join(r.dir, 'smoke-log');
  const main = git(r.main, 'rev-parse', 'main');
  const red = r.run({ SMOKE_LOG: log, SMOKE_RED: '1' });
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stderr, /^land: smoke: lint: b\.txt is wrong$/m);
  assert.match(red.stderr, /^land: smoke: SMOKE_CMD failed \(exit 3\), before the line \(\d+ s\), so nothing landed/m);
  assert.doesNotMatch(red.stderr, /^queue: /m);
  assert.equal(git(r.main, 'rev-parse', 'main'), main);
  assert.equal(readFileSync(log, 'utf8'), `smoke in ${r.wt}\n`);

  const slow = r.run({ SMOKE_LOG: log, SMOKE_RED: '1', SMOKE_SLEEP: '5' });
  assert.match(slow.stderr, /smoke: SMOKE_CMD ran past 2 s, so it doesn't decide: getting in line/);
  assert.doesNotMatch(slow.stderr, /smoke: passed/, 'a smoke check that ran out did not pass');
  assert.equal(slow.status, 0, slow.stderr);
  assert.equal(git(r.main, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'), 'it landed');
});

test('a rebase conflict aborts and leaves main untouched', () => {
  const r = setup();
  r.commit(r.wt, 'a.txt', 'mine\n');
  r.commit(r.main, 'a.txt', 'theirs\n');
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  const main = git(r.main, 'rev-parse', 'main');
  const res = r.run({ LAND_SMOKE: '0' }); // the rebase at the head of the line, which the smoke check before it would beat
  assert.equal(res.status, 1);
  assert.match(res.stderr, /rebase onto main failed/);
  assert.equal(git(r.main, 'rev-parse', 'main'), main);
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine);
  assert.equal(git(r.wt, 'status', '--porcelain'), '');
});

test('--check (#770) says whether the rebase onto main would conflict, naming the files, and changes nothing', () => {
  const r = setup();
  const check = (...args: string[]) => spawnSync('bash', [join(r.wt, 'tools', 'land.sh'), '--check', ...args], { cwd: r.wt, encoding: 'utf8', env });
  r.commit(r.wt, 'a.txt', 'mine\n');
  r.commit(r.main, 'b.txt', 'clean\n');
  let res = check();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  r.commit(r.main, 'a.txt', 'theirs\n');
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  const main = git(r.main, 'rev-parse', 'main');
  res = check();
  assert.equal(res.status, 3);
  assert.equal(
    res.stderr,
    `land: ticket/1-x won't rebase onto main (${main.slice(0, 7)} "a.txt: theirs") cleanly, by git merge-tree at hand-off, so nothing landed; conflicted files: a.txt. On conflicts: run git rebase main, resolve them keeping the other minions' changes, re-test, commit, then run this again. If every conflicted file is a command's output (a reformat, a baseline, generated files), declare it instead: a commit with the trailers Regenerate: <command> and Regenerate-files: <those files>, and the ship makes them again after its rebase\n`,
  );
  assert.equal(git(r.main, 'rev-parse', 'main'), main);
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine);
  assert.equal(git(r.wt, 'status', '--porcelain'), '');
  assert.ok(!existsSync(join(git(r.main, 'rev-parse', '--absolute-git-dir'), 'land-queue')), 'no place in line');
  assert.equal(check('x').status, 1, 'nothing else after it');
  assert.match(check('x').stderr, /takes no arguments/);
});

test('a stale squash, which reverts what landed since the branch started, is refused until it names each undo (#677)', () => {
  const r = setup();
  r.commit(r.wt, 'b.txt', 'mine\n');
  r.commit(r.main, 'c.txt', [1, 2, 3, 4, 5].map((k) => `someone else landed this, line ${k}\n`).join(''));
  const main = git(r.main, 'rev-parse', 'main');
  git(r.wt, 'reset', '--soft', 'main');
  git(r.wt, 'commit', '-qm', 'squashed');
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  const res = r.run();
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, new RegExp(`removes what these landed, without naming them:\\nland:   ${main.slice(0, 12)} c\\.txt: .*\\(5 of the 5 lines[^]*"Undoes: <sha>"`));
  assert.equal(git(r.main, 'rev-parse', 'main'), main);
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine, 'the branch is back where it was');
  git(r.wt, 'commit', '-q', '--amend', '-m', `squashed\n\nUndoes: ${main}`);
  const again = r.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(git(r.main, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'));
});

// The Trans Agenda #66, 2026-11-15: a nightly export repeats lines like "linked: null" in every record, so its
// revert put back the old records' copies and those counted as moves of the new ones: 89% removed, under the bar.
const records = (dir: string, names: string[]) => {
  for (const name of names) {
    writeFileSync(join(dir, `${name}.yaml`), [`id: record-${name}`, `title: the ${name} record`, `source: https://example.org/${name}`, `notes: none for ${name}`, 'linked: null', "answer: 'no' given"].join('\n') + '\n');
  }
  git(dir, 'add', '-A');
};

test('a stale squash that reverts an export of records repeating lines is still refused (Trans Agenda #66)', () => {
  const r = setup();
  records(r.main, ['old']);
  git(r.main, 'commit', '-qm', 'nightly export 1');
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, 'b.txt', 'mine\n');
  git(r.main, 'rm', '-q', 'old.yaml');
  records(r.main, ['new1', 'new2', 'new3', 'new4']);
  git(r.main, 'commit', '-qm', 'nightly export 2');
  const main = git(r.main, 'rev-parse', 'main');
  git(r.wt, 'reset', '--soft', 'main');
  git(r.wt, 'commit', '-qm', 'squashed');
  const res = r.run();
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, new RegExp(`removes what these landed, without naming them:\\nland:   ${main.slice(0, 12)} nightly export 2 \\(22 of the 24 lines`));
  assert.equal(git(r.main, 'rev-parse', 'main'), main);
});

test('moving records with repeated lines into one file is a move, not an undo', () => {
  const r = setup();
  records(r.main, ['one', 'two']);
  git(r.main, 'commit', '-qm', 'two records');
  git(r.wt, 'rebase', '-q', 'main');
  const both = readFileSync(join(r.wt, 'one.yaml'), 'utf8') + readFileSync(join(r.wt, 'two.yaml'), 'utf8');
  git(r.wt, 'rm', '-q', 'one.yaml', 'two.yaml');
  writeFileSync(join(r.wt, 'all.yaml'), both);
  git(r.wt, 'add', '-A');
  git(r.wt, 'commit', '-qm', 'one file for the records');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(git(r.main, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'));
});

test("a WIP commit of the branch's own ticket is the branch's, not an undo", () => {
  const r = setup();
  writeFileSync(join(r.main, 'c.txt'), [1, 2, 3, 4, 5].map((k) => `an earlier part of #1, line ${k}\n`).join(''));
  git(r.main, 'add', '-A');
  git(r.main, 'commit', '-qm', 'WIP #1: the first part');
  git(r.wt, 'rebase', '-q', 'main');
  git(r.wt, 'rm', '-q', 'c.txt');
  git(r.wt, 'commit', '-qm', 'the first part goes');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
});

test('a failed push keeps main moved and says so', () => {
  const r = setup();
  git(r.main, 'remote', 'set-url', 'origin', join(r.dir, 'missing.git'));
  r.commit(r.wt, 'b.txt', 'mine\n');
  const res = r.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /main moved, but the push to origin failed/);
  assert.equal(git(r.main, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'));
});

test('the pre-push template refuses a push to main from the same clone', () => {
  const r = setup();
  r.commit(r.main, 'b.txt', 'unlanded\n');
  const res = spawnSync('git', ['push', '-q', 'origin', 'main'], { cwd: r.main, encoding: 'utf8', env });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /push to main refused/);
});

// The numbered-things check: a scheme whose Project facts name its migrations, a version and a ledger.
// The line wraps onto a second line, as Project facts bullets do.
const facts = ['## Project facts', '', '- **Check commands:** none.', '- **Numbered things:** `files db/migrations/NNNN-*.sql`; `ids docs/ledger.md "^- \\*\\*U(\\d+)\\."`;', '  `version addons/*/*.toc "^## Version: (.+)"`', '- **Glossary:** none.', ''].join('\n');
const ledger = (open: string, proven: string) => `# Ledger\n\n## Open\n\n${open}\n## Proven\n\n${proven}\n## End\n`;
function numbered(check?: string) {
  const r = setup(check);
  r.commit(r.main, 'CLAUDE.md', facts);
  r.commit(r.main, 'db/migrations/0001-base.sql', 'create\n');
  r.commit(r.main, 'docs/ledger.md', ledger('- **U1.** one\n', '- **U2.** two\n'));
  r.commit(r.main, 'addons/beacon/beacon.toc', '## Title: Beacon\n## Version: 0.2.0\n');
  git(r.wt, 'rebase', '-q', 'main');
  return r;
}
function refused(r: ReturnType<typeof setup>, res: ReturnType<typeof r.run>, mine: string, main: string, says: RegExp) {
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, says);
  assert.match(res.stderr, /takes a number main already has .*back where it was\. Renumber yours past main's highest/);
  assert.equal(git(r.main, 'rev-parse', 'main'), main, 'main untouched');
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine, 'the branch is put back unrebased');
  assert.equal(git(r.wt, 'status', '--porcelain'), '');
}

// #3079 (Cara, 2026-12-29: "Have shipping renumber it").
const shipped = (r: ReturnType<typeof setup>, dir = 'db/migrations') => git(r.main, 'ls-tree', '-r', '--name-only', 'main', `${dir}/`).split('\n');
const show = (r: ReturnType<typeof setup>, path: string) => git(r.main, 'show', `main:${path}`);

test("numbered things: a migration whose number main took ships as main's highest + 1, in its own commit, renamed before the check, with its mentions", () => {
  const r = numbered('ls db/migrations >>"$RAN"; test ! -e red');
  r.commit(r.wt, 'db/migrations/0002-mine.sql', '-- mine (2026-12-02), 2 rows\n');
  r.commit(r.wt, 'load.ts', "run('0002-mine.sql'); // 0002-mine, not 10002-mine or 0002-mine-too; 0002 stays\n");
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  r.commit(r.main, 'db/migrations/0003-theirs.sql', 'theirs too\n');
  const ran = join(r.dir, 'ran');
  const res = r.run({ RAN: ran });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /^land: db\/migrations\/0002-mine\.sql → 0004-mine\.sql: main took 0002$/m);
  assert.deepEqual(
    shipped(r),
    ['0001-base', '0002-theirs', '0003-theirs', '0004-mine'].map((f) => `db/migrations/${f}.sql`),
  );
  assert.equal(readFileSync(ran, 'utf8'), '0001-base.sql\n0002-theirs.sql\n0003-theirs.sql\n0004-mine.sql\n', 'the check saw the new name');
  assert.equal(show(r, 'load.ts'), "run('0004-mine.sql'); // 0004-mine, not 10002-mine or 0002-mine-too; 0002 stays");
  assert.equal(git(r.main, 'log', '-1', '--format=%s', 'main'), 'db/migrations/0002-mine.sql → 0004-mine.sql: main took 0002');
  assert.equal(git(r.main, 'log', '-1', '--format=', '--name-status', '-M', 'main'), 'R100\tdb/migrations/0002-mine.sql\tdb/migrations/0004-mine.sql\nM\tload.ts');
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), git(r.main, 'rev-parse', 'main'));
});

test("numbered things: several files one branch adds keep their order past main's highest, with no gap or repeat, even onto each other's old names", () => {
  const r = numbered();
  r.commit(r.wt, 'db/migrations/0002-step.sql', 'first\n');
  r.commit(r.wt, 'db/migrations/0003-step.sql', 'second, after 0002-step.sql\n');
  r.commit(r.wt, 'db/migrations/0007-step.sql', 'third, after 0003-step\n');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(
    shipped(r),
    ['0001-base', '0002-theirs', '0003-step', '0004-step', '0005-step'].map((f) => `db/migrations/${f}.sql`),
  );
  assert.deepEqual(
    [3, 4, 5].map((i) => show(r, `db/migrations/000${i}-step.sql`)),
    ['first', 'second, after 0003-step.sql', 'third, after 0004-step'],
  );
});

test('numbered things: a red check after the renumbering keeps it on the branch, so a fix for the new number ships', () => {
  const r = numbered('grep -qx "latest 3" version.txt');
  r.commit(r.wt, 'db/migrations/0002-mine.sql', 'mine\n');
  r.commit(r.wt, 'version.txt', 'latest 2\n');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  assert.equal(r.run().status, 1);
  assert.equal(git(r.wt, 'status', '--porcelain'), '');
  assert.ok(existsSync(join(r.wt, 'db/migrations/0003-mine.sql')));
  r.commit(r.wt, 'version.txt', 'latest 3\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /→/, 'already numbered');
  assert.equal(shipped(r).at(-1), 'db/migrations/0003-mine.sql');
});

test('numbered things: a Stop as the renumbering commits leaves nothing half renamed, and the next ship lands', () => {
  const r = numbered();
  r.commit(r.wt, 'db/migrations/0002-mine.sql', 'mine\n');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  // git's own hook, run as the commit starts: it stops the ship once. Only a process that is the ship: were it gone, git's
  // parent would be the account's service manager, and a TERM there stops everything the account runs (#3088).
  const hook = join(r.main, '.githooks', 'pre-commit');
  writeFileSync(hook, `#!/bin/sh\n[ -e ../stopped ] || { : >../stopped; p=$(ps -o ppid= -p "$PPID" | tr -d ' '); case "$p $(ps -o args= -p "\${p:-0}")" in [1-9]*land.sh*) kill -TERM "$p" ;; esac; exit 1; }\n`, { mode: 0o755 });
  git(r.wt, 'config', 'core.hooksPath', join(r.main, '.githooks'));
  assert.equal(r.run().status, 143);
  assert.equal(git(r.wt, 'status', '--porcelain'), '');
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine);
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
});

test('numbered things: a search for the old name that fails stops the ship with nothing renamed, and a version-only raise makes no search', () => {
  const r = numbered();
  git(r.wt, 'config', 'grep.threads', 'nonsense'); // git grep exits 128
  r.commit(r.wt, TOC, '## Title: Beacon\n## Version: 0.2.1\n');
  r.commit(r.wt, 'mine.lua', 'x\n');
  r.commit(r.main, 'theirs.lua', 'y\n'); // else the two version commits are one and the same
  r.commit(r.main, TOC, '## Title: Beacon\n## Version: 0.2.1\n');
  const raised = r.run();
  assert.equal(raised.status, 0, raised.stderr);
  assert.equal(show(r, TOC), '## Title: Beacon\n## Version: 0.2.2');
  r.commit(r.wt, 'db/migrations/0002-mine.sql', 'mine\n');
  r.commit(r.wt, 'load.ts', "run('0002-mine.sql');\n");
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  const main = git(r.main, 'rev-parse', 'main');
  const bin = join(r.dir, 'badgit'); // a git whose grep exits 2, which renumber reads as a line that doesn't parse
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n[ "$1" != grep ] || exit 2\nPATH='${process.env.PATH}' exec git "$@"\n`, { mode: 0o755 });
  const faults: Record<string, string>[] = [{}, { PATH: `${bin}:${process.env.PATH}` }];
  for (const extra of faults) {
    const res = r.run(extra);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /git grep .*0002-mine failed/);
    assert.match(res.stderr, /renumbering this branch's files failed \(above\), and what it changed was put back/);
    assert.equal(git(r.main, 'rev-parse', 'main'), main, 'main untouched');
    assert.equal(git(r.wt, 'status', '--porcelain'), '');
    assert.ok(existsSync(join(r.wt, 'db/migrations/0002-mine.sql')), 'not renamed');
  }
  git(r.wt, 'config', '--unset', 'grep.threads');
  const again = r.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(show(r, 'load.ts'), "run('0003-mine.sql');");
});

test("numbered things: the renumbering's title starts with #N when the branch's commits do, so the title check passes it", () => {
  const r = numbered();
  r.commit(r.wt, 'db/migrations/0002-mine.sql', 'mine\n');
  git(r.wt, 'commit', '-q', '--amend', '-m', '#1: mine');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(git(r.main, 'log', '-1', '--format=%s', 'main'), /^#1: db/);
});

test('numbered things: a clash it cannot rewrite safely is refused, naming the number to take, and nothing is renamed', () => {
  for (const [files, why] of [
    [{ 'db/migrations/0002-mine.sql': "INSERT INTO source VALUES ('migration:0002');\n" }, /0002-mine\.sql writes out a number that would move \(line 1\)/],
    [{ 'db/migrations/0002-mine.sql': "INSERT INTO done VALUES ('migration_0002');\n" }, /0002-mine\.sql writes out a number that would move \(line 1\)/],
    [{ 'db/migrations/0002-mine.sql': "INSERT INTO meta VALUES ('version', 'v2');\n" }, /0002-mine\.sql writes out a number that would move \(line 1\)/],
    [{ 'db/migrations/0002-mine.sql': 'mine;\nPRAGMA user_version = 2;\n' }, /0002-mine\.sql writes out a number that would move \(line 2\)/],
    [{ 'db/migrations/0002-mine.sql': 'mine;\nINSERT INTO schema_version (version, name)\nVALUES (2);\n' }, /0002-mine\.sql writes out a number that would move \(line 3\)/],
    [{ 'db/migrations/0002-mine.sql': "INSERT INTO migrations (id, name, applied_by) VALUES (2, 'mine');\n" }, /0002-mine\.sql writes out a number that would move \(line 1\)/],
    [{ 'db/migrations/0002-mine.sql': 'mine\n', 'db/undo/0002-mine.down.sql': 'undo\n' }, /db\/undo\/0002-mine\.down\.sql goes by the same name/],
    [{ 'db/migrations/0002-mine.sql': 'mine\n', 'db/migrations/0002-other.sql': 'other\n' }, /this branch gives number 2 to more than one file/],
  ] as [Record<string, string>, RegExp][]) {
    const r = numbered();
    for (const [f, text] of Object.entries(files)) r.commit(r.wt, f, text);
    r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
    const [mine, main] = [git(r.wt, 'rev-parse', 'HEAD'), git(r.main, 'rev-parse', 'main')];
    const res = r.run();
    refused(r, res, mine, main, /db\/migrations\/0002-mine\.sql takes number 2, which .*db\/migrations\/0002-theirs\.sql already has \(the highest so far is 2\)/);
    assert.match(res.stderr, why);
    assert.match(res.stderr, /not renumbered: .*Take 0003/);
  }
});

test("numbered things: a file of main's that the branch renames keeps its number while the new one beside it moves", () => {
  const r = numbered();
  git(r.wt, 'mv', 'db/migrations/0001-base.sql', 'db/migrations/0001-start.sql');
  git(r.wt, 'commit', '-qm', 'a better name');
  r.commit(r.wt, 'db/migrations/0002-mine.sql', 'mine\n');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(
    shipped(r),
    ['0001-start', '0002-theirs', '0003-mine'].map((f) => `db/migrations/${f}.sql`),
  );
});

test('numbered things: added lines that say the old number on its own are left as written and named', () => {
  const r = numbered();
  r.commit(r.main, 'notes.md', 'Migration 0002 is next.\n');
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, 'db/migrations/0002-mine.sql', 'mine\n');
  r.commit(r.wt, 'notes.md', 'Migration 0002 is next.\n0002-mine.sql and 2 rows\nsee migration 2\nand 0002\n');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(show(r, 'notes.md'), 'Migration 0002 is next.\n0003-mine.sql and 2 rows\nsee migration 2\nand 0002');
  assert.match(res.stderr, /^land: left as written, so check them: notes\.md:3, notes\.md:4 still say the old number$/m);
});

test("numbered things: a number written with its name's letters (V0002) is seen: refused in the file itself, named elsewhere", () => {
  const r = numbered();
  r.commit(r.main, 'CLAUDE.md', facts.replace('db/migrations/NNNN-*.sql', 'db/migrations/VNNNN__*.sql'));
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, 'db/migrations/V0002__mine.sql', "INSERT INTO done VALUES ('V0002');\n");
  r.commit(r.main, 'db/migrations/V0002__theirs.sql', 'theirs\n');
  assert.match(r.run().stderr, /V0002__mine\.sql writes out a number that would move \(line 1\).*Take 0003/);
  r.commit(r.wt, 'db/migrations/V0002__mine.sql', 'mine\n');
  r.commit(r.wt, 'notes.md', 'V0002__mine.sql\nafter V0002\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(show(r, 'notes.md'), 'V0003__mine.sql\nafter V0002');
  assert.match(res.stderr, /^land: left as written, so check them: notes\.md:2 still say the old number$/m);
});

test('numbered things: a file named only by its number, or with an untracked file at its new name, is refused saying so', () => {
  const r = numbered();
  r.commit(r.wt, 'db/migrations/0002-.sql', 'mine\n');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  assert.match(r.run().stderr, /not renumbered: db\/migrations\/0002-\.sql has no name besides its number\. Take 0003/);
  git(r.wt, 'mv', 'db/migrations/0002-.sql', 'db/migrations/0002-mine.sql');
  git(r.wt, 'commit', '-qm', 'a name');
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  writeFileSync(join(r.wt, 'db/migrations/0003-mine.sql'), 'kept\n');
  assert.match(r.run().stderr, /not renumbered: db\/migrations\/0003-mine\.sql is in the way/);
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine);
  assert.equal(readFileSync(join(r.wt, 'db/migrations/0003-mine.sql'), 'utf8'), 'kept\n');
});

test('numbered things: a number in a folder name is refused, not half renamed', () => {
  const r = numbered();
  r.commit(r.main, 'CLAUDE.md', facts.replace('NNNN-*.sql', 'NNNN-*/up.sql'));
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, 'db/migrations/0002-mine/up.sql', 'mine\n');
  r.commit(r.main, 'db/migrations/0002-theirs/up.sql', 'theirs\n');
  const [mine, main] = [git(r.wt, 'rev-parse', 'HEAD'), git(r.main, 'rev-parse', 'main')];
  refused(r, r.run(), mine, main, /not renumbered: the number is in a folder name.*Take 0003/);
});

// #3134 (Cara, 2026-12-29, picked "Raise a taken version").
const toc = (version: string, title = 'Beacon', eol = '\n') => `## Title: ${title}${eol}## Version: ${version}${eol}## Notes: x${eol}`;
const TOC = 'addons/beacon/beacon.toc';

test("numbered things: a version main took ships as main's plus one, in its own commit, before the check, and the added lines saying the old one are named", () => {
  const r = numbered(`cat ${TOC} >"$RAN"`);
  r.commit(r.wt, TOC, '## Title: Beacon\n## Version: 0.2.1\n');
  r.commit(r.wt, 'CHANGES.md', '0.2.1: mine\n');
  r.commit(r.main, 'theirs.lua', 'y\n');
  r.commit(r.main, TOC, '## Title: Beacon\n## Version: 0.2.1\n');
  const ran = join(r.dir, 'ran');
  const res = r.run({ RAN: ran });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /^land: addons\/beacon\/beacon\.toc: version 0\.2\.1 → 0\.2\.2: main is at 0\.2\.1$/m);
  assert.match(res.stderr, /left as written, so check them: CHANGES\.md:1 still say/);
  assert.equal(show(r, TOC), '## Title: Beacon\n## Version: 0.2.2');
  assert.equal(readFileSync(ran, 'utf8'), '## Title: Beacon\n## Version: 0.2.2\n', 'the check saw the new version');
  assert.equal(git(r.main, 'log', '-1', '--format=%s', 'main'), `${TOC}: version 0.2.1 → 0.2.2: main is at 0.2.1`);
  assert.equal(git(r.main, 'log', '-1', '--format=', '--name-only', 'main'), TOC);
  assert.equal(show(r, 'CHANGES.md'), '0.2.1: mine');
});

test("numbered things: a version main moved further, which git calls a conflict, ships past main's with both sides' other lines, each file apart", () => {
  const r = numbered();
  const files = { taken: 'addons/taken/taken.toc', spaced: 'addons/two words/crlf.toc', mine: 'addons/mine/mine.toc', theirs: 'addons/theirs/theirs.toc' };
  for (const f of Object.values(files)) r.commit(r.main, f, toc('0.2.9', 'Base', f === files.spaced ? '\r\n' : '\n'));
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, files.taken, toc('0.2.10', 'Mine'));
  r.commit(r.wt, files.spaced, toc('0.2.10', 'Base', '\r\n'));
  r.commit(r.wt, files.mine, toc('0.5.0'));
  r.commit(r.main, files.taken, toc('0.2.10', 'Base').replace('Notes: x', 'Notes: theirs'));
  r.commit(r.main, files.taken, toc('0.2.11', 'Base').replace('Notes: x', 'Notes: theirs'));
  r.commit(r.main, files.spaced, toc('1.0.0', 'Base', '\r\n'));
  r.commit(r.main, files.theirs, toc('0.3.0'));
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(show(r, files.taken) + '\n', toc('0.2.12', 'Mine').replace('Notes: x', 'Notes: theirs'));
  assert.equal(git(r.main, 'cat-file', '-p', `main:${files.spaced}`), toc('1.0.1', 'Base', '\r\n').trim());
  assert.equal(show(r, files.mine) + '\n', toc('0.5.0'));
  assert.equal(show(r, files.theirs) + '\n', toc('0.3.0'));
});

test('numbered things: a minor or major raise, a last part that is no plain number, a lowered version and a main that went back are refused, and nothing changes', () => {
  for (const [was, mine, theirs] of [
    ['0.2.0', '0.3.0', '0.2.1'], // git's own conflict, whose advice (rebase, resolve) is the way out
    ['0.2.0', '1.0.0', '1.0.0'],
    ['0.2.0', '0.2.1', '0.2.1-beta'],
    ['0.2.0-1', '0.2.0-2', '0.2.0-2'],
    ['0.2.5', '0.2.4', '0.2.6'],
    ['0.2.5', '0.2.6', '0.2.3'],
    ['0.2.5', '0.2.6', '0.1.9'],
  ]) {
    const r = numbered();
    r.commit(r.main, TOC, toc(was));
    git(r.wt, 'rebase', '-q', 'main');
    r.commit(r.wt, TOC, toc(mine));
    r.commit(r.main, 'theirs.lua', 'y\n');
    r.commit(r.main, TOC, toc(theirs));
    const at = git(r.main, 'rev-parse', 'main');
    const branch = git(r.wt, 'rev-parse', 'HEAD');
    const res = r.run();
    if (mine === theirs) {
      assert.ok(res.stderr.includes(`${TOC}: this branch moves its version from ${was} to ${mine}, but main moved it to ${theirs} since`), res.stderr);
      refused(r, res, branch, at, /bump the version past main's/);
    } else {
      assert.equal(res.status, 1, `${was} ${mine} ${theirs}: ${res.stderr}`);
      assert.match(res.stderr, /conflicted files: addons\/beacon\/beacon\.toc/);
      assert.equal(git(r.main, 'rev-parse', 'main'), at);
      assert.equal(git(r.wt, 'rev-parse', 'HEAD'), branch);
    }
  }
});

test("numbered things: a version already past main's ships as it is", () => {
  const r = numbered();
  r.commit(r.main, TOC, toc('0.2.0'));
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, TOC, toc('0.2.5'));
  r.commit(r.main, TOC, toc('0.2.1'));
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /→/);
  assert.equal(show(r, TOC) + '\n', toc('0.2.5'));
});

test('numbered things: a file and a version raised in one ship both name the added lines that still say the old version, v1.2.3 too', () => {
  const r = numbered();
  r.commit(r.wt, TOC, '## Title: Beacon\n## Version: 0.2.1\n');
  r.commit(r.wt, 'db/migrations/0002-mine.sql', "values ('0.2.1')\n");
  r.commit(r.wt, 'notes.md', '0.2.1 adds 0002-mine.sql\nget v0.2.1\nnot 10.2.1\n');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  r.commit(r.main, TOC, '## Title: Beacon\n## Version: 0.2.1\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /left as written, so check them: db\/migrations\/0003-mine\.sql:1, notes\.md:1, notes\.md:2 still say the old number/);
  assert.equal(show(r, TOC), '## Title: Beacon\n## Version: 0.2.2');
  assert.equal(show(r, 'notes.md').split('\n')[0], '0.2.1 adds 0003-mine.sql');
});

test('numbered things: a second version line that git merged as the same on both sides is named when its twin is raised', () => {
  const r = numbered();
  const gradle = (n: number) => `android {\n  versionCode = ${n}\n  versionName = "0.${n}"\n}\n`;
  r.commit(r.main, 'CLAUDE.md', '- **Numbered things:** version app/build.gradle.kts "versionCode = (\\d+)"\n');
  r.commit(r.main, 'app/build.gradle.kts', gradle(10));
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, 'app/build.gradle.kts', gradle(11));
  r.commit(r.main, 'theirs.lua', 'y\n');
  r.commit(r.main, 'app/build.gradle.kts', gradle(11));
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /left as written, so check them: app\/build\.gradle\.kts:3 still say the old number/);
  assert.equal(show(r, 'app/build.gradle.kts') + '\n', gradle(11).replace('Code = 11', 'Code = 12'));
});

test("numbered things: a version file with another real clash still stops the rebase, with git's own markers named", () => {
  const r = numbered();
  r.commit(r.main, TOC, toc('0.2.0'));
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.wt, TOC, toc('0.2.1', 'Mine'));
  r.commit(r.main, TOC, toc('0.2.2', 'Theirs'));
  const res = r.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /conflicted files: addons\/beacon\/beacon\.toc/);
  assert.equal(git(r.wt, 'show', `HEAD:${TOC}`) + '\n', toc('0.2.1', 'Mine'));
});

test('numbered things: a raise kept after a red check is raised again only when main took that one too', () => {
  const r = numbered('test -e fixed');
  r.commit(r.wt, TOC, toc('0.2.1'));
  r.commit(r.main, 'theirs.lua', 'y\n');
  r.commit(r.main, TOC, toc('0.2.1'));
  assert.equal(r.run().status, 1);
  assert.equal(git(r.wt, 'show', `HEAD:${TOC}`) + '\n', toc('0.2.2'));
  r.commit(r.main, TOC, toc('0.2.2'));
  r.commit(r.wt, 'fixed', 'x\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(show(r, TOC) + '\n', toc('0.2.3'));
});

test('numbered things: two identical minor bumps, which git merges silently, are refused and stay refused', () => {
  const r = numbered();
  r.commit(r.wt, 'addons/beacon/beacon.toc', '## Title: Beacon\n## Version: 0.3.0\n');
  r.commit(r.wt, 'mine.lua', 'x\n');
  // Main's bump comes second, or it would be the very same commit as the branch's (same parent, message and second).
  r.commit(r.main, 'theirs.lua', 'y\n');
  r.commit(r.main, 'addons/beacon/beacon.toc', '## Title: Beacon\n## Version: 0.3.0\n');
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  const main = git(r.main, 'rev-parse', 'main');
  const says = /addons\/beacon\/beacon\.toc: this branch moves its version from 0\.2\.0 to 0\.3\.0, but main moved it to 0\.3\.0/;
  refused(r, r.run(), mine, main, says);
  // Running it again without renumbering is refused again, since the branch went back unrebased.
  refused(r, r.run(), mine, main, says);
  // Bumped past main's, it lands.
  git(r.wt, 'rebase', '-q', '-X', 'theirs', 'main');
  r.commit(r.wt, 'addons/beacon/beacon.toc', '## Title: Beacon\n## Version: 0.3.1\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(git(r.main, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'));
});

test('numbered things: a ledger id main already has is refused, even in another section', () => {
  const r = numbered();
  r.commit(r.wt, 'docs/ledger.md', ledger('- **U1.** one\n- **U3.** mine\n', '- **U2.** two\n'));
  r.commit(r.main, 'docs/ledger.md', ledger('- **U1.** one\n', '- **U2.** two\n- **U3.** theirs\n'));
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  const main = git(r.main, 'rev-parse', 'main');
  refused(r, r.run(), mine, main, /docs\/ledger\.md has id 3 twice: this branch adds one and main already has it \(the highest so far is 3\)/);
});

test("numbered things: new numbers past main's, a version only the branch bumps and edits to old entries land", () => {
  const r = numbered();
  // A duplicate main already had is not this branch's to fix, even when the branch edits that entry.
  r.commit(r.main, 'docs/ledger.md', ledger('- **U1.** one\n- **U1.** old duplicate\n', '- **U2.** two\n'));
  git(r.wt, 'rebase', '-q', 'main');
  r.commit(r.main, 'db/migrations/0002-theirs.sql', 'theirs\n');
  r.commit(r.main, 'docs/ledger.md', ledger('- **U1.** one\n- **U1.** old duplicate\n', '- **U2.** two\n- **U3.** theirs\n'));
  r.commit(r.wt, 'db/migrations/0003-mine.sql', 'mine\n');
  r.commit(r.wt, 'docs/ledger.md', ledger('- **U1.** one, reworded\n- **U1.** old duplicate\n- **U4.** mine\n', '- **U2.** two\n'));
  r.commit(r.wt, 'addons/beacon/beacon.toc', '## Title: Beacon\n## Version: 0.2.1\n');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(git(r.main, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'));
});

test('numbered things: a line that does not parse refuses and names it; "none" checks nothing', () => {
  const r = numbered();
  r.commit(r.wt, 'CLAUDE.md', facts.replace('`files db/migrations/NNNN-*.sql`', '`files db/migrations/*.sql`'));
  const mine = git(r.wt, 'rev-parse', 'HEAD');
  const res = r.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /does not parse: "files db\/migrations\/\*\.sql": files takes one glob with NNNN/);
  assert.equal(git(r.wt, 'rev-parse', 'HEAD'), mine);
  // Only the line changes: the whole file swapped for it would undo the facts main just landed (the undo guard, #677).
  r.commit(r.wt, 'CLAUDE.md', facts.replace(/- \*\*Numbered things:\*\*.*\n.*\n/, '- **Numbered things:** none.\n'));
  r.commit(r.wt, 'db/migrations/0001-again.sql', 'dup\n');
  const ok = r.run();
  assert.equal(ok.status, 0, ok.stderr);
});

// The queue cases outside the table (test/queue-cases.ts), down to the .order ones: whole landings here, and Citadel's twins run deploy.sh's fake.
test('ten landings started together land in the order they arrived, each told its place in line', async () => {
  const q = queueSetup(10);
  const lands: ReturnType<typeof q.land>[] = [];
  try {
    for (let i = 1; i <= 10; i++) {
      lands.push(q.land(i));
      await until(`landing ${i}'s ticket`, () => q.issued() === i); // arrival order is the order of the tickets
    }
    // The first holds the lock, in its check, until all ten are in line and the last has been told its place.
    await until('the last to say its place', () => /queue: 10th in line for the land lock, about 45 min \(ahead: ticket\/1-x, running the check since \d\d:\d\d\)/.test(lands[9].stderr()));
  } finally {
    q.open();
  }
  const codes = await Promise.all(lands.map((l) => l.exit));
  codes.forEach((code, i) => assert.equal(code, 0, `landing ${i + 1}: ${lands[i].stderr()}`));
  assert.deepEqual(
    q.landed(),
    lands.map((_, i) => `f${i + 1}.txt: ${i + 1}`),
  );
  assert.equal(git(q.origin, 'rev-parse', 'main'), git(q.main, 'rev-parse', 'main'), 'the last push carried them all');
  assert.doesNotMatch(lands[0].stderr(), /in line/, 'the first had nobody to wait for');
  assert.match(lands[9].stderr(), /queue: 2nd in line for the land lock, about \d+ min \(ahead: ticket\/9-x, /);
  assert.match(lands[9].stderr(), /queue: got the land lock/);
  assert.deepEqual(q.tickets(), [], 'every ticket is gone');
  assert.equal(
    readFileSync(join(q.state, 'land-queue', '.took'), 'utf8')
      .trim()
      .split('\n').length,
    5,
    'the newest five landings were timed, for the estimate',
  );
  assert.ok(landLockFree(q), 'the land lock is free');
});

test('a landing waiting in line rechecks each time main moves, and leaves the line at once when it would conflict (#770)', async () => {
  // 1 and 3 change files of their own; 2 and 4 both change a.txt. Each check waits for a gate of its own.
  const q = queueSetup(4, undefined, {}, (i) => (i % 2 ? `f${i}.txt` : 'a.txt'));
  const gate = (i: number) => join(q.dir, `gate${i}`);
  const lands: ReturnType<typeof q.land>[] = [];
  try {
    for (let i = 1; i <= 4; i++) {
      lands.push(q.land(i, { GATE: gate(i) }));
      await until(`landing ${i}'s ticket`, () => q.issued() === i);
    }
    await until('landing 4 to wait in line', () => /4th in line/.test(lands[3].stderr()));
    writeFileSync(gate(1), '');
    assert.equal(await lands[0].exit, 0, lands[0].stderr());
    await until('landing 2 to take the lock', () => /got the land lock/.test(lands[1].stderr()));
    await sleep(300);
    assert.equal(q.tickets().length, 3, 'a clean move of main keeps landing 4 in line');
    writeFileSync(gate(2), '');
    assert.equal(await lands[1].exit, 0, lands[1].stderr());
    const main = git(q.main, 'rev-parse', 'main');
    assert.equal(await lands[3].exit, 1, 'landing 4 leaves while landing 3 still holds the lock');
    assert.match(lands[3].stderr(), new RegExp(`land: ticket/4-x won't rebase onto main \\(${main.slice(0, 7)} "a\\.txt: 2"\\) cleanly, by git merge-tree waiting in line, so nothing landed; conflicted files: a\\.txt\\. On conflicts: run git rebase main`));
    assert.equal(q.tickets().length, 1, 'only landing 3 is left in line');
    assert.equal(git(q.wts[3], 'branch', '--show-current'), 'ticket/4-x');
    assert.equal(git(q.wts[3], 'status', '--porcelain'), '');
    writeFileSync(gate(3), '');
    assert.equal(await lands[2].exit, 0, lands[2].stderr());
    assert.deepEqual(q.landed(), ['f1.txt: 1', 'a.txt: 2', 'f3.txt: 3']);
  } finally {
    for (let i = 1; i <= 4; i++) writeFileSync(gate(i), '');
    for (const l of lands) l.child.kill('SIGKILL'); // a failed check must not leave landings running past the test
  }
});

test('the waiters follow land-queue/.order (#1007): the ones it names first, the rest in arrival order; the holder stays', async () => {
  const q = queueSetup(4);
  const lands: ReturnType<typeof q.land>[] = [];
  try {
    for (let i = 1; i <= 4; i++) {
      lands.push(q.land(i));
      await until(`landing ${i}'s ticket`, () => q.issued() === i);
    }
    await until('the 4th to see its place', () => /4th in line/.test(lands[3].stderr()));
    const [t1, , , t4] = q.tickets();
    assert.equal(readFileSync(join(q.state, 'land-queue', t4), 'utf8').split('\n')[7], 'order', 'its ticket says it follows .order');
    // The Releases page's write: the 4th to land next, and the holder named too (it stays first whatever .order says).
    writeFileSync(join(q.state, 'land-queue', '.order'), `# Cara moved ticket/4-x to land next\n${t4}\n${t1}\n`);
    await until('the 4th to move up', () => /queue: Cara moved ticket\/4-x to land next\nqueue: 2nd in line for the land lock/.test(lands[3].stderr()));
    await until('the 2nd to move back', () => /queue: 3rd in line for the land lock[^\n]*\(ahead: ticket\/1-x/.test(lands[1].stderr()));
  } finally {
    q.open();
  }
  const codes = await Promise.all(lands.map((l) => l.exit));
  codes.forEach((code, i) => assert.equal(code, 0, `landing ${i + 1}: ${lands[i].stderr()}`));
  assert.deepEqual(q.landed(), ['f1.txt: 1', 'f4.txt: 4', 'f2.txt: 2', 'f3.txt: 3']);
  assert.doesNotMatch(lands[0].stderr(), /Cara moved/, 'the holder is not told: it stays where it is');
});

// A land.sh from a branch before #1007: its tickets have no "order" line and it waits for every lower ticket, .order or
// not. One that arrived first is a barrier (The Trans Agenda #76): had the 3rd, ranked by .order, counted itself ahead
// of it, both would take the lock when the holder left.
const before1007 = `queue_order() { local t l keys=(); Q_ORDER=() Q_ORDER_BY=''; for t in "$Q_DIR"/[0-9]*; do t=\${t##*/}; [[ $t =~ ^[0-9]+$ ]] && mapfile -t l 2>/dev/null <"$Q_DIR/$t" || continue; if [ "\${l[1]:-0}" != 0 ]; then keys+=("0 $t"); else keys+=("2 $t"); fi; done; [ \${#keys[@]} = 0 ] || mapfile -t Q_ORDER < <(printf '%s\\n' "\${keys[@]}" | LC_ALL=C sort | cut -d' ' -f2); }
queue_write() { printf '%s\\n' "$2" "$3" "$4" "$5" "$6" "$7" "$8" >"$1.tmp$$" && mv -f "$1.tmp$$" "$1"; }
`;
test('a waiter .order ranks stays behind one from a land.sh before .order that arrived first', async () => {
  const q = queueSetup(3);
  const old = join(q.dir, 'old-land.sh');
  writeFileSync(
    old,
    readFileSync(join(q.wts[1], 'tools', 'land.sh'), 'utf8').replace(/^queue_ordinal\(\) \{/m, () => `${before1007}queue_ordinal() {`),
  );
  const lands: { child: ReturnType<typeof spawn>; exit: Promise<number | null>; stderr: () => string }[] = [];
  try {
    lands.push(q.land(1));
    await until("landing 1's ticket", () => q.issued() === 1);
    const child = spawn('bash', [old], { cwd: q.wts[1], stdio: ['ignore', 'ignore', 'pipe'], env: { ...env, GATE: join(q.dir, 'gate'), LAND_QUEUE_POLL: '0.05' } });
    let said = '';
    child.stderr!.on('data', (d) => (said += d));
    lands.push({ child, exit: new Promise((ok) => child.on('close', ok)), stderr: () => said });
    await until("landing 2's ticket", () => q.issued() === 2);
    lands.push(q.land(3));
    await until('the 3rd to see its place', () => /3rd in line/.test(lands[2].stderr()));
    const [t1, t2, t3] = q.tickets();
    assert.notEqual(readFileSync(join(q.state, 'land-queue', t2), 'utf8').split('\n')[7], 'order', "the old one's ticket has no order line");
    writeFileSync(join(q.state, 'land-queue', '.order'), `# Cara moved ticket/3-x to land next\n${t3}\n${t1}\n`);
    await until('the 3rd to say its place again', () => /queue: Cara moved ticket\/3-x to land next\nqueue: \d\w+ in line/.test(lands[2].stderr()));
    assert.match(lands[2].stderr(), /queue: Cara moved ticket\/3-x to land next\nqueue: 3rd in line/, 'the old one is still ahead of it');
  } finally {
    q.open();
  }
  const codes = await Promise.all(lands.map((l) => l.exit));
  codes.forEach((code, i) => assert.equal(code, 0, `landing ${i + 1}: ${lands[i].stderr()}`));
  assert.deepEqual(q.landed(), ['f1.txt: 1', 'f2.txt: 2', 'f3.txt: 3']);
});

// The cases Citadel's deploy-queue.sh has too (test/queue-cases.ts): every landing's check waits for its gate file.
queueCases({
  name: 'the template',
  line: (parties) => {
    const q = queueSetup(parties, 'until [ -e "$GATE" ]; do sleep 0.05; done; [ -z "$HOLD" ] || sleep "$HOLD"');
    const gate = join(q.dir, 'gate');
    return {
      lock: join(q.state, 'land.lock'),
      queue: join(q.state, 'land-queue'),
      dir: q.dir,
      gate,
      argv: (i, o = {}) => ({ args: [join(q.wts[i - 1], 'tools', 'land.sh')], cwd: q.wts[i - 1], env: { ...env, GATE: o.gate ?? gate, LAND_QUEUE_POLL: '0.05', ...(o.hold ? { HOLD: String(o.hold) } : {}), ...o.env } }),
      holds: (i) =>
        q.tickets().some((t) => {
          const [, , who, phase] = readFileSync(join(q.state, 'land-queue', t), 'utf8').split('\n');
          return who === `ticket/${i}-x` && /running the check/.test(phase ?? '');
        }),
      // Each landing's own commit, "f<i>.txt: <i>", or -1 for any other subject.
      served: () => q.landed().map((s) => (/^f(\d+)\.txt: \1$/.test(s) ? Number(s.split(': ')[1]) : -1)),
      tickets: q.tickets,
      issued: q.issued,
    };
  },
  lock: 'land lock',
  label: (i) => `ticket/${i}-x`,
  holding: 'running the check since \\d\\d:\\d\\d',
  outside: 'a landing started from a branch whose land\\.sh is older',
  stall: { LAND_CHECK_TIMEOUT: '1', LAND_QUEUE_SLACK: '1' }, // the stall is the check's limit and the slack
  stalled: '1 min', // whole minutes, rounded up
  nothing: 'nothing landed',
  notTaking: (pid) => `pid ${pid}, which is first in line and is not taking the lock,`,
  quietOpen: true,
  cgroup: 'LAND_QUEUE_CGROUP',
  ticket: (pid, start, label) => `${pid} ${start}\n0\n${label}\nwaiting\n-\n`,
});

// The template's only: its stall comes from the check's limit (Citadel's has a knob of its own, DEPLOY_QUEUE_STALL).
test('a waiter gives up once nothing has moved for the stall limit, with nothing landed', async () => {
  const q = queueSetup(2);
  const a = q.land(1);
  try {
    await until('a to run its check', () => /running the check/.test(q.phase(q.tickets()[0] ?? '')));
    const b = q.land(2, { LAND_CHECK_TIMEOUT: '1', LAND_QUEUE_SLACK: '1' });
    assert.equal(await b.exit, 1, 'it gives up in the end');
    assert.match(b.stderr(), /2nd in line for the land lock, about 5 min \(ahead: ticket\/1-x, running the check since/);
    assert.match(b.stderr(), /nothing has moved for 1 min \(ahead: ticket\/1-x, running the check since .*\), so this gave up and nothing landed/);
    assert.equal(q.tickets().length, 1, 'its ticket went with it');
    q.open();
    assert.equal(await a.exit, 0, a.stderr());
    assert.deepEqual(q.landed(), ['f1.txt: 1']);
  } finally {
    q.open();
  }
});

// The template's only, as above.
test('the stall limit is longer than the check limit, so a waiter outlasts a check that runs to its limit', async () => {
  // The holder's branch has a file that makes the check hang; the waiter's does not.
  const q = queueSetup(2, '[ ! -e f1.txt ] || sleep 30');
  const limits = { LAND_CHECK_TIMEOUT: '3', LAND_QUEUE_SLACK: '4' }; // slack to spare: bash counts whole seconds, and the box may be busy
  const a = q.land(1, limits);
  await until('a to run its check', () => /running the check/.test(q.phase(q.tickets()[0] ?? '')));
  const b = q.land(2, limits);
  assert.equal(await a.exit, 1);
  assert.match(a.stderr(), /the check ran past 3s and was stopped/);
  assert.equal(await b.exit, 0, b.stderr());
  assert.match(b.stderr(), /2nd in line/);
  assert.deepEqual(q.landed(), ['f2.txt: 2']);
  assert.equal(spawnSync('bash', [join(q.wt, 'tools', 'land.sh')], { cwd: q.wt, encoding: 'utf8', env: { ...env, LAND_CHECK_TIMEOUT: '30m' } }).stderr.trim(), 'land: LAND_CHECK_TIMEOUT is in whole seconds, not "30m"');
});

// merge-tree reads .gitattributes from the worktree it runs in, but the rebase sees main's: a union file main gained
// after the branch forked must not make --check refuse a branch that appends to it too.
test("--check reads main's .gitattributes, so both appending to a union file is no conflict", () => {
  const r = setup();
  r.commit(r.wt, 'log.md', 'base\nmine\n');
  for (const d of [r.wt, r.main]) mkdirSync(join(d, 'docs'));
  r.commit(r.wt, 'docs/notes.md', 'base\nmine\n');
  r.commit(r.main, '.gitattributes', 'log.md merge=union\n');
  r.commit(r.main, 'log.md', 'base\ntheirs\n');
  r.commit(r.main, 'docs/.gitattributes', 'notes.md merge=union\n'); // a folder's own, as git reads it
  r.commit(r.main, 'docs/notes.md', 'base\ntheirs\n');
  const res = spawnSync('bash', [join(r.wt, 'tools', 'land.sh'), '--check'], { cwd: r.wt, encoding: 'utf8', env });
  assert.equal(res.status, 0, res.stderr);
});

// #1489's lost-title guard (#1617): a branch whose commits all start "#N:" is the normal case, and its grep -v finds nothing,
// which killed the script under pipefail before it landed anything.
const commitAs = (r: ReturnType<typeof setup>, file: string, subject: string) => {
  writeFileSync(join(r.wt, file), 'x\n');
  git(r.wt, 'add', '-A');
  git(r.wt, 'commit', '-qm', subject);
};

test('ships a branch whose only commit has a "#N:" title', () => {
  const r = setup();
  commitAs(r, 'b.txt', '#1: x');
  const res = r.run();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(git(r.main, 'rev-parse', 'main'), git(r.wt, 'rev-parse', 'HEAD'));
  assert.equal(git(r.main, 'log', '--format=%s', '-1'), '#1: x');
});

test('a commit that lost its "#N:" title beside one that has it is refused by name, and nothing lands', () => {
  const r = setup();
  const before = git(r.main, 'rev-parse', 'main');
  commitAs(r, 'b.txt', '#1: x');
  commitAs(r, 'c.txt', 'no number here');
  const res = r.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /lost its #N: title/);
  assert.doesNotMatch(res.stderr, /^(queue|land: rebasing)/m, 'before the line (#1983)');
  assert.match(res.stderr, /^land: smoke: a commit title is wrong, before the line \(\d+ s\), so nothing landed and nobody waited on it\./m, 'the wording landResult (src/land.ts) reads');
  assert.equal(git(r.main, 'rev-parse', 'main'), before);
  const late = r.run({ LAND_SMOKE: '0' }); // and at the front, for what the rebase did
  assert.equal(late.status, 1);
  assert.match(late.stderr, /^land: rebasing [^]*lost its #N: title/m);
  assert.equal(git(r.main, 'rev-parse', 'main'), before);
});

test('the smoke check does not blame a title the rebase leaves out: one main has cherry-picked, or one land_under names (#1983)', () => {
  for (const kind of ['cherry-picked', 'land_under']) {
    const r = setup('true', {}, 'land_under() { [ ! -e "$UNDER" ] || cat "$UNDER"; }\n');
    const under = join(r.dir, 'under');
    commitAs(r, 'x.txt', 'no number in this title');
    const x = git(r.wt, 'rev-parse', 'HEAD');
    if (kind === 'cherry-picked') {
      r.commit(r.main, 'm.txt', 'main moved');
      git(r.main, 'cherry-pick', x);
    } else writeFileSync(under, `${x}\n`);
    commitAs(r, 'b.txt', '#1: mine');
    const res = r.run({ UNDER: under });
    assert.equal(res.status, 0, `${kind}: ${res.stderr}`);
    assert.equal(git(r.main, 'log', '-1', '--format=%s'), '#1: mine');
  }
});

// #1626: in a scheme whose titles end in "(#N)", none starts "#N", so only an empty subject is a lost title.
test('"(#N)"-style titles: the empty-subject commit is named, not the newest one, and the advice does not say "#N:"', () => {
  const r = setup();
  const before = git(r.main, 'rev-parse', 'main');
  writeFileSync(join(r.wt, 'b.txt'), 'x\n');
  git(r.wt, 'add', '-A');
  git(r.wt, 'commit', '-q', '--allow-empty-message', '-m', '');
  const empty = git(r.wt, 'rev-parse', '--short', 'HEAD');
  commitAs(r, 'c.txt', 'Fix X (#170)');
  const good = git(r.wt, 'rev-parse', '--short', 'HEAD');
  const res = r.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, new RegExp(`commit ${empty} has an empty subject`));
  assert.doesNotMatch(res.stderr, new RegExp(`commit ${good}`));
  assert.doesNotMatch(res.stderr, /start with #N:/);
  assert.equal(git(r.main, 'rev-parse', 'main'), before);
});

test('a failed read of the commits refuses instead of skipping the title check', () => {
  const r = setup();
  const before = git(r.main, 'rev-parse', 'main');
  commitAs(r, 'b.txt', '#1: x');
  // A git that fails only for the title check's log.
  const real = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = join(root, `shim${n}`);
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/bash\ncase "$*" in *"log --no-merges --format=%h %s"*) echo "fatal: shimmed" >&2; exit 128;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const res = r.run({ PATH: `${bin}:${env.PATH}` });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /could not read the commits/);
  assert.equal(git(r.main, 'rev-parse', 'main'), before);
});
