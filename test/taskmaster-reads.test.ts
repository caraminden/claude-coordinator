// Which of a Taskmaster's shell calls run without a card (#2814): real calls from the log that asked and only read now pass, and
// whatever writes, deletes, runs another program or leaves its folders is left to the rules and a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onlyReads, readsResult } from '../src/taskmaster-reads.ts';
import { coordinatorAccess } from '../src/turn-launch.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'taskmaster-reads-Q-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const DATA = join(root, 'data');
const REPO = join(DATA, 'projects/2/repo');
const SHARED = join(DATA, 'projects/2/shared/project');
const TREE = join(DATA, 'projects/2/tickets/9');
const HOME = join(DATA, 'projects/2/coordinator');
const OUT = join(root, 'out');
const OWN = join(OUT, 'session/tool-results');
for (const d of [join(REPO, 'src'), join(SHARED, 'reports'), TREE, HOME, OWN, join(DATA, 'claude-accounts/1'), join(DATA, 'apps/mandate/src')]) mkdirSync(d, { recursive: true });
for (const f of ['a.ts', 'b.ts']) writeFileSync(join(REPO, 'src', f), 'x\n');
writeFileSync(join(OUT, 'secret.txt'), 'x');
writeFileSync(join(DATA, 'apps/mandate/contraption.key'), 'x');
symlinkSync(OUT, join(SHARED, 'way-out'));
symlinkSync(join(OUT, 'secret.txt'), join(SHARED, 'reports/link.md'));

const { reads: places } = coordinatorAccess(REPO, join(DATA, 'projects/2/tickets'), SHARED, null, null, [DATA]);
const passes = (command: string, cwd = HOME) => onlyReads(command, cwd, places, OWN);

test('the cards Cara was shown on 2026-12-21 for plain reads run without one, and the transcript search still asks', () => {
  for (const c of [
    `git -C ${REPO} log main --oneline -i --grep=refusal --grep=safeguard --grep='fallback model' | head; git -C ${REPO} grep -nE "turn-outcome|stream-events" main -- src | head -20`,
    `sed -n 85,120p ${SHARED}/reports/using-5-6-2026-12.md # allow_large`,
    `grep "^19:59\\|^20:0" ${OWN}/bdvvvz46o.txt | sed -E 's/The event loop was held for //; s/ \\([0-9:]+ to [^)]*\\)//; s/Running: //'`,
  ])
    assert.ok(passes(c), c);
  const transcripts = join(OUT, '.claude/projects');
  assert.ok(!passes(`grep -rlE "One of your commands was slow" ${transcripts} --include=*.jsonl | wc -l`));
});

test('real calls refused or carded in the 30 days before: the reads pass', () => {
  for (const c of [
    `git -C ${REPO} grep -n "sourceId\\|delete\\|DELETE\\|PATCH" main -- app/server/routes.ts`,
    'who-touches src/cabal-board.ts public/cabal-card.js 2>&1 | head -20',
    `cd ${REPO}; grep -rn "waitingOn" --include=*.js --include=*.ts . 2>/dev/null | grep -v node_modules | head -30; cat public/releasemath.js | head -80`,
    `git -C ${REPO} branch -r --list 'origin/cloud/t4254*' -v`,
    `git -C ${TREE} log --format=%h\\ %cd\\ %s --date=format:%H:%M main..HEAD`,
    'curl -s -m 20 http://127.0.0.1:8573/api/health',
    `find ${SHARED}/inbox -newermt "2026-11-15T21:46:08-08:00" \\( -name 'clip-*' -o -name '*buff-row*' \\)`,
    `grep -rn --include=*.{ts,js} waitingOn ${REPO}/src`,
    `cat ${REPO}/{README.md,CLAUDE.md} | wc -l`,
    `ls -la ${REPO}/src/*.ts && sed -n 1,5p ${REPO}/src/a.ts`,
    `cd ${REPO} && head -5 src/*.ts`,
    `awk -F: '$1 >= 3 || /x/ {n[$2]++} END {for (k in n) print n[k], k}' ${SHARED}/reports/a.txt | sort -rn | head`,
    `jq -r '.items[] | .name' ${SHARED}/a.json`,
    `git -C ${REPO} blame -L 5,9 src/a.ts; git -C ${REPO} stash list; git -C ${REPO} worktree list; git -C ${REPO} remote -v`,
    'gh -R o/r run list -w tests.yml -L 5',
    'gh api repos/o/r/actions/runs/1/jobs --jq ".jobs[].name"',
    "TZ=America/Los_Angeles date -d @1766000000 '+%H:%M'",
    'journalctl --user -u claude-coordinator --since "10 min ago" --no-pager | tail -5',
    `sqlite3 -readonly -safe ${DATA}/x.db 'select 1'`,
  ])
    assert.ok(passes(c), c);
});

test('what writes, deletes or runs another program is left to a card', () => {
  const f = `${SHARED}/a.md`;
  for (const c of [
    `sed -i s/a/b/ ${f}`,
    `sed -nsi 5p ${f}`,
    `sed -n --in-place 5p ${f}`,
    `sed -n 'w ${f}' ${f}`,
    `sed '1e rm x' ${f}`,
    `sed 's/a/b/e' ${f}`,
    `sed 's/a\\/b/;s/w out/c/' ${f}`,
    `sed -f ${f} ${f}`,
    `sed -n 5p ${f} > ${f}`,
    `sed -n 5p ${f} >> x`,
    `sed -n 5p ${f} | tee ${f}`,
    `sed -n 5p ${f}; rm ${f}`,
    `sed -n 5p ${f} && rm ${f}`,
    `sed -n 5p ${f} & rm ${f}`,
    `sed -n 5p ${f}\nrm ${f}`,
    `sed -n 5p ${f} | sh`,
    `sed -n 5p ${f} | xargs rm`,
    `cat ${f} # it's\nrm ${f}`,
    `rm -rf ${SHARED}`,
    `find ${SHARED} -delete`,
    `find ${SHARED} -exec rm {} +`,
    `find ${SHARED} -fprint ${f}`,
    `sort -o ${f} ${f}`,
    `sort --compress-program=sh ${f}`,
    `uniq ${f} ${f}2`,
    `uniq ${REPO}/src/*.ts`,
    `awk '{print > "x"}' ${f}`,
    `awk '{system("rm x")}' ${f}`,
    `awk '{"date" | getline d}' ${f}`,
    `awk -f ${f}`,
    `git -C ${REPO} commit -m "fix log"`,
    `git -C ${REPO} log --output=${f}`,
    `git -C ${REPO} grep -Osh x`,
    `git -C ${REPO} branch new`,
    `git -C ${REPO} branch -D old`,
    `git -C ${REPO} tag v1`,
    `git -C ${REPO} tag -l -d v1`,
    `git -C ${REPO} remote add x y`,
    `git -C ${REPO} stash drop`,
    `git -C ${REPO} stash -m list`,
    `git -C ${REPO} stash -u -- list .`,
    `git -C ${REPO} worktree list --expire x`,
    `sqlite3 -readonly -safe ${DATA}/x.db '.trace ${f}'`,
    `git -C ${REPO} reflog expire --all`,
    `git -C ${REPO} worktree remove x`,
    `git -C ${REPO} fetch origin main`,
    `git -c core.pager=sh -C ${REPO} log`,
    'gh pr merge 1',
    'gh run rerun 1',
    'gh pr view 1 --web',
    'gh api repos/o/r -X DELETE',
    'gh api repos/o/r/issues -f title=x',
    'curl -s http://127.0.0.1:8573/api/health -o x',
    "curl -s -w '%output{x}' http://127.0.0.1:8573/api/health",
    'curl -s http://127.0.0.1:8573/api/tickets',
    'journalctl --user --vacuum-time=1s',
    'journalctl --user -n --vacuum-time=1s',
    'systemctl --user restart claude-coordinator',
    'date 010203042026',
    'date -s tomorrow',
    `sqlite3 ${DATA}/x.db 'delete from t'`,
    `sqlite3 -readonly ${DATA}/x.db '.shell rm x'`,
    `python3 ${f}`,
    `LD_PRELOAD=x cat ${f}`,
    `bash -c 'cat ${f}'`,
    `for i in 1 2; do cat ${f}; done`,
    `cat $(ls ${SHARED})`,
    `cat "$(rm x)"`,
    'echo "`rm x`"',
    `cat <(rm x)`,
    `cat <<E\nx\nE`,
    `(cat ${f})`,
    `{ cat ${f}; }`,
    // bash and the check once disagreed on where a comment starts, so the redirect went unseen (the review of #2814).
    `echo hi \\ # > ${f}`,
    `cat ${f}\\\n# > ${f}`,
    `echo hi\u00a0# > ${f}`,
    `echo hi # it's\n> ${f}`,
    `echo a#b > ${f}`,
    `git -C ${REPO} remote show https://example.com/x`,
    '',
    '# only a comment',
  ])
    assert.ok(!passes(c), c);
});

test('a read outside its folders, of a secret, or of a place it was not given is left to a card', () => {
  for (const c of [
    'cat /etc/passwd',
    `cat ${OUT}/secret.txt`,
    `cat ${SHARED}/way-out/secret.txt`,
    `cat ${SHARED}/reports/link.md`,
    `cat ${SHARED}/reports/*.md`,
    `cat ${SHARED}/reports/{link,x}.md`,
    `cat ${SHARED}/../../../../../out/secret.txt`,
    `cat ${SHARED}/{x,../../../../../out/secret.txt}`,
    `cat ${REPO}/src/{a..c}.ts`,
    'cat ../../../../out/secret.txt',
    `cat "$HOME/x"`,
    'cat ~/x',
    `cat ${REPO}/.env`,
    `cat ${REPO}/.env.local`,
    `cat ${REPO}/.e*`,
    `grep -n KEY ${REPO}/.[e]nv`,
    `cat ${DATA}/apps/mandate/contraption.key`,
    `ls ${DATA}/claude-accounts/1`,
    `cat ${DATA}/backups/x.db`,
    `cat ${DATA}/vapid.json`,
    `grep -rn token ${DATA}`,
    `cd ${DATA} && grep -rn token`,
    `cd ${OUT} && cat secret.txt`,
    `cd ${SHARED}/way-out && cat secret.txt`,
    `cd ${SHARED}/missing; cat secret.txt`,
    `cat ${SHARED}/a.md && cd ${OUT} && cat secret.txt`,
    `cd ${REPO} && cd ${OUT} && cat secret.txt`,
    'cd ..; cat x',
    `grep -f ${OUT}/secret.txt ${SHARED}/a.md`,
    `grep ${OUT}/s* ${SHARED}/a.md`,
    `diff --from-file=${OUT}/secret.txt ${SHARED}/a.md`,
    `diff ${DATA} ${HOME}`,
    `diff -N ${SHARED}/a.md ${HOME}`,
    `git -C ${REPO} diff ${DATA} ${HOME}`,
    `git -C ${REPO} diff ${SHARED}/a.md ${SHARED}/b.md`,
    `grep -rn KEY ${DATA}/apps`,
    `cd ${DATA}/apps && grep -rn KEY`,
    `grep -rn KEY --include=*.key ${DATA}/apps`,
    `grep -rn KEY --include=*.{ts,local} ${DATA}/apps`,
    // Claude Code's grep reads a folder with no -r, and after an --exclude GNU's reads what the --include leaves out.
    `grep -h KEY ${DATA}/apps/mandate | tac`,
    `cd ${DATA}/apps/mandate; grep -h KEY . | tac`,
    `grep -h KEY ${DATA}/apps/*`,
    `awk '{print}' ${SHARED}/a.md -F ${REPO}/.env`,
    `awk '{print}' ${SHARED}/a.md -v ${OUT}/secret.txt`,
    `awk '{print}' --field-separator ${OUT}/secret.txt ${SHARED}/a.md`,
    `cd ${DATA}/apps && grep -r KEY -`,
    `cd ${DATA}/apps && grep --include= '*/.env' KEY`,
    `cd ${DATA}/apps && grep -r --exclude-dir= zzz KEY`,
    `cd ${DATA}/apps && grep -r --max-count 3 KEY`,
    `cd ${DATA}/apps && echo x | grep -3 KEY`,
    `cd ${DATA}/apps && grep -20 KEY -`,
    `cd ${DATA}/apps && grep KEY --include='*/.env'`,
    `cd ${DATA}/apps && echo x | grep --include='mandate/*' KEY`,
    `cd ${DATA}/apps && echo x | grep KEY - --recursive`,
    `egrep -rn --exclude=foo --include=*.ts KEY ${DATA}/apps`,
    `grep -rn --include=*.ts --exclude foo KEY ${DATA}/apps`,
    `sqlite3 -readonly -safe ${DATA}/x.db "select data from fsdir('${OUT}/secret.txt')"`,
    `sqlite3 -readonly -safe ${DATA}/x.db 'select data from "FSDIR" where path=1'`,
    `sqlite3 -readonly -safe ${DATA}/x.db "select data from zipfile('${OUT}/x.zip')"`,
    `sqlite3 -readonly -safe ${DATA}/x.db "create virtual table temp.z using csv(filename='${OUT}/x')"`,
    `cat ${REPO}/{.,x}e*`,
    `cat ${REPO}/{.,x}./{.,x}./x`,
    `sqlite3 -readonly -safe file:${OUT}/x.db 'select 1'`,
    `git -C ${OUT} log`,
    `git -C ${DATA}/projects/2/tickets log`,
    `git -C ${REPO} diff --no-index ${OUT}/secret.txt x`,
    `git -C ${REPO} diff ${OUT}/secret.txt x`,
    `git -C ${REPO} blame --contents ${OUT}/secret.txt a.ts`,
    `git -C ${REPO} grep --no-index x`,
    `git -C ${REPO} blame -S${OUT}/secret.txt a.ts`,
    `git -C ${REPO} blame --ignore-revs-file=.env a.ts`,
    `diff ${DATA}/{apps,projects}`,
    `diff ${DATA}/?*/ ${HOME}`,
    `git -C ${REPO} diff ../../../../../out/secret.txt x`,
  ])
    assert.ok(!passes(c), c);
  // A whole-folder search is fine once it can't reach a key, by what the folder holds or the names it asks for.
  assert.ok(passes(`cd ${DATA}/apps && grep -rn KEY --include=*.{ts,js} .`));
  assert.ok(passes(`cd ${DATA}/apps/mandate/src && grep -rn KEY`));
  assert.ok(passes(`grep -h KEY ${DATA}/apps/mandate/src | tac`));
  assert.ok(passes(`awk -F : -v n=2 '{print $n}' ${SHARED}/a.md`));
  assert.ok(passes(`egrep -rn --exclude-dir=foo --include=*.ts KEY ${DATA}/apps`));
  // The folder the shell is in counts, wherever the turn started.
  assert.ok(passes('cat src/a.ts', REPO));
  assert.ok(!passes('cat secret.txt', OUT));
  assert.ok(!passes('ls', OUT));
  // Another session's kept output isn't this one's.
  assert.ok(!passes(`cat ${OUT}/other/tool-results/x.txt`));
});

test('the hook allows a read, and says nothing about anything else', () => {
  const answer = (tool_input: Record<string, unknown>) => readsResult(JSON.stringify({ cwd: HOME, transcript_path: `${OUT}/session.jsonl`, tool_name: 'Bash', tool_input }), places);
  assert.equal(JSON.parse(answer({ command: `cat ${OWN}/x.txt`, description: 'd' }).stdout!).hookSpecificOutput.permissionDecision, 'allow');
  assert.deepEqual(answer({ command: `rm ${OWN}/x.txt` }), {});
  // A setting it doesn't know, like running outside the sandbox, is for a person.
  assert.deepEqual(answer({ command: `cat ${OWN}/x.txt`, dangerouslyDisableSandbox: true }), {});
});

test("the Read tool opens what the shell may: this session's own kept output, and no other session's, backup, key or link out", () => {
  // As on Cara's card of 2026-12-21, 10:03 PM PST: an extra login's `projects` is a link out of the data folder to Claude's own.
  mkdirSync(join(root, 'claude/projects'), { recursive: true });
  mkdirSync(join(DATA, 'claude-accounts/1/3'), { recursive: true });
  symlinkSync(join(root, 'claude/projects'), join(DATA, 'claude-accounts/1/3/projects'));
  const sessions = join(DATA, 'claude-accounts/1/3/projects/-p');
  const mine = join(sessions, 'mine/tool-results');
  const other = join(sessions, 'other/tool-results');
  for (const d of [mine, other, join(DATA, 'backups')]) mkdirSync(d, { recursive: true });
  for (const f of [join(mine, 'b.txt'), join(other, 'b.txt'), join(sessions, 'mine.jsonl'), join(DATA, 'backups/x.db')]) writeFileSync(f, 'x');
  symlinkSync(join(other, 'b.txt'), join(mine, 'link.txt'));
  const answer = (tool_input: Record<string, unknown>, tool_name = 'Read') => readsResult(JSON.stringify({ cwd: HOME, transcript_path: `${sessions}/mine.jsonl`, tool_name, tool_input }), places);
  const opens = (file_path: string) => !!answer({ file_path }).stdout?.includes('"allow"');
  assert.ok(opens(`${mine}/b.txt`));
  assert.ok(opens(join(root, 'claude/projects/-p/mine/tool-results/b.txt')));
  assert.ok(answer({ file_path: `${mine}/b.txt`, offset: 1, limit: 20 }).stdout);
  assert.ok(opens(`${SHARED}/r.md`));
  for (const f of [`${other}/b.txt`, `${mine}/../../other/tool-results/b.txt`, `${mine}/link.txt`, `${sessions}/mine.jsonl`, `${DATA}/backups/x.db`, `${mine}/.env`, `${REPO}/.env`, `${REPO}/.env `, `${REPO}/.env\n`, `${mine}/*`, 'b.txt', '/etc/hostname']) assert.ok(!opens(f), f);
  assert.deepEqual(answer({ file_path: `${mine}/b.txt`, shell: 'x' }), {});
  assert.deepEqual(answer({ file_path: `${mine}/b.txt` }, 'Write'), {});
});
