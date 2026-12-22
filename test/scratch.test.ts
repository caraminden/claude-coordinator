// An `rm` of a minion's own scratch never puts a card up (#2828): which calls src/scratch.ts guards, which it leaves as they
// were, and what the real calls behind the cards of late 2026 get now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askRules, guardedRm, misread, scratchResult } from '../src/scratch.ts';
import { tripwire } from '../src/tripwire.ts';
import type { TripwireConfig } from '../src/tripwire-base.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'scratch-')));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
const data = `${home}/.local/share/claude-coordinator`;
const scheme = `${data}/projects/2`;
const own = `${scheme}/tmp/9`;
const worktree = `${scheme}/tickets/9`;
for (const d of [`${own}/a/b`, `${own}/work/out`, `${scheme}/tmp/77/a`, `${worktree}/tools`, `${scheme}/shared/project`, `${scheme}/shared/9`]) mkdirSync(d, { recursive: true });
writeFileSync(`${worktree}/keep`, 'k');
symlinkSync(`${scheme}/shared/project`, `${own}/link`);
const cfg: TripwireConfig = { home, data, checkout: `${home}/claude-coordinator`, project: 2, claudeConfig: `${home}/.claude`, ask: true, env: { TMPDIR: own, HOME: home, PATH: '/usr/bin:/bin' } };

const GUARDED: [string, string][] = [
  // the variable in the rm, and the one its value is made of
  ['O=$TMPDIR/out; rm -rf $O/*', 'O=${TMPDIR:?}/out; rm -rf ${O:?}/*'],
  ['O=$TMPDIR/out; rm -rf "$O"/* "${O}/x"', 'O=${TMPDIR:?}/out; rm -rf "${O:?}"/* "${O:?}/x"'],
  ['export O=$TMPDIR/out; export J=$O/logs K=x; rm -rf $J/a', 'export O=${TMPDIR:?}/out; export J=${O:?}/logs K=x; rm -rf ${J:?}/a'],
  ['O=$TMPDIR/out J=$O/logs; rm -rf $J/a', 'O=${TMPDIR:?}/out J=${O:?}/logs; rm -rf ${J:?}/a'],
  ['D=$TMPDIR/a && mkdir -p $D || exit; rm -rf "$D"', 'D=${TMPDIR:?}/a && mkdir -p $D || exit; rm -rf "${D:?}"'],
  ['rm -rf $TMPDIR/*', 'rm -rf ${TMPDIR:?}/*'],
  ['N=out; rm -rf "$TMPDIR/$N"', 'N=out; rm -rf "${TMPDIR:?}/${N:?}"'],
  // nowhere else: not the same name in another command, in '…' or in a script it writes
  ["D=$TMPDIR/a; echo $D '$D'; rm -rf $D/x; ls $D", "D=${TMPDIR:?}/a; echo $D '$D'; rm -rf ${D:?}/x; ls $D"],
  ["D=$TMPDIR/a; cat > $D/go.sh <<'E'\nrm -rf $D/x\nE\nrm -f $D/y", "D=${TMPDIR:?}/a; cat > $D/go.sh <<'E'\nrm -rf $D/x\nE\nrm -f ${D:?}/y"],
  ['O=$TMPDIR/work/out; for j in c e; do for v in old new; do rm -rf $O/$j-$v; ./run.sh $j; done; done', 'O=${TMPDIR:?}/work/out; for j in c e; do for v in old new; do rm -rf ${O:?}/${j:?}-${v:?}; ./run.sh $j; done; done'],
  // set on a step that may not run: either value is in scratch, and with neither the shell stops
  ['D=$TMPDIR/a; [ -n "$X" ] && D=$TMPDIR/b; rm -rf $D/*', 'D=${TMPDIR:?}/a; [ -n "$X" ] && D=${TMPDIR:?}/b; rm -rf ${D:?}/*'],
  ['[ -n "$X" ] && D=$TMPDIR/a; rm -rf $D/*', '[ -n "$X" ] && D=${TMPDIR:?}/a; rm -rf ${D:?}/*'],
  ['cd $TMPDIR && python3 mk.py && O=$TMPDIR/a; rm -rf $O/x', 'cd $TMPDIR && python3 mk.py && O=${TMPDIR:?}/a; rm -rf ${O:?}/x'],
  // one guarded already, as the prompt asks for: the rest are too
  ['d=$TMPDIR/out; for j in a b; do rm -rf "${d:?}"/$j; done', 'd=${TMPDIR:?}/out; for j in a b; do rm -rf "${d:?}"/${j:?}; done'],
  ['d=${TMPDIR:?no scratch}/out; rm -rf "$d"', 'd=${TMPDIR:?no scratch}/out; rm -rf "${d:?}"'],
  // set after a cd or a mkdir: when that fails, stopping is right
  ['cd $TMPDIR && D=$TMPDIR/a; mkdir -p $D; rm -rf $D', 'cd $TMPDIR && D=${TMPDIR:?}/a; mkdir -p $D; rm -rf ${D:?}'],
  ['cd $TMPDIR && D=$(mktemp -d); rm -rf $D', 'cd $TMPDIR && D=$(mktemp -d); rm -rf ${D:?}'],
  ['for j in a b; do D=$TMPDIR/$j; [ -d $D ] && rm -rf $D; done', 'for j in a b; do D=${TMPDIR:?}/${j:?}; [ -d $D ] && rm -rf ${D:?}; done'],
  ['clean() {\n  local x\n  D=$TMPDIR/a\n  rm -rf $D\n}\nclean', 'clean() {\n  local x\n  D=${TMPDIR:?}/a\n  rm -rf ${D:?}\n}\nclean'],
  // set and removed in the same steps
  ['mkdir -p x && D=$TMPDIR/a && rm -rf "$D"', 'mkdir -p x && D=${TMPDIR:?}/a && rm -rf "${D:?}"'],
  ['npm test &&\nD=$TMPDIR/a &&\nrm -rf "$D"', 'npm test &&\nD=${TMPDIR:?}/a &&\nrm -rf "${D:?}"'],
  ['D=$TMPDIR/a; case x in x) rm -rf "$D";; esac', 'D=${TMPDIR:?}/a; case x in x) rm -rf "${D:?}";; esac'],
  ['if [ -f x ]; then D=$(mktemp -d); rm -rf $D; fi', 'if [ -f x ]; then D=$(mktemp -d); rm -rf ${D:?}; fi'],
  // a folder mktemp makes there: with nothing after it, a failed one is empty and the shell stops
  ['D=$(mktemp -d); touch $D/x; rm -rf $D', 'D=$(mktemp -d); touch $D/x; rm -rf ${D:?}'],
  ['D="$(mktemp -d "$TMPDIR/x.XXXX")"; rm -rf "$D/a"', 'D="$(mktemp -d "${TMPDIR:?}/x.XXXX")"; rm -rf "${D:?}/a"'],
  // a $( … ) elsewhere doesn't hide the command around it
  ['D=$TMPDIR/a; echo $(date) $(ls $D | wc -l); rm -rf $D/x', 'D=${TMPDIR:?}/a; echo $(date) $(ls $D | wc -l); rm -rf ${D:?}/x'],
  // the rest of the call, another rm too, is for the rules, Claude Code's caution and the tripwire to judge, as before
  ['O=$TMPDIR/out; rm -rf $O/* && git push', 'O=${TMPDIR:?}/out; rm -rf ${O:?}/* && git push'],
  [`D=${data}; rm -rf $TMPDIR/a; rm -rf $D/backups/x`, `D=${data}; rm -rf \${TMPDIR:?}/a; rm -rf $D/backups/x`],
  ['j=src; rm -rf $TMPDIR/a; cd $TMPDIR/a; rm -rf $j/*', 'j=src; rm -rf ${TMPDIR:?}/a; cd $TMPDIR/a; rm -rf $j/*'],
];
for (const [command, want] of GUARDED) test(`guards: ${command}`, () => assert.equal(guardedRm(command, cfg), want));

/** Calls it leaves as they were, for the tripwire, the rules, Claude Code's own caution and a card. */
const LEFT = [
  // another minion's scratch, the scratch root itself, the scheme's and the data folder
  `D=${scheme}/tmp/77; rm -rf $D/a`,
  `D=${scheme}/tmp/77; rm -rf $TMPDIR/a $D/a`,
  'rm -rf $TMPDIR',
  'rm -rf "$TMPDIR/"',
  'D=$TMPDIR; rm -rf $D',
  `D=${scheme}/tmp; rm -rf $D/*`,
  `D=${scheme}/shared/9; rm -rf $D/*`,
  'for f in keep x; do rm -f $f; done',
  // out by .. or by a link, one the command makes itself too
  'rm -rf $TMPDIR/../77/a',
  'U=..; rm -rf $TMPDIR/$U/77',
  'rm -rf $TMPDIR/link/x',
  'rm -rf $TMPDIR/*/x',
  `ln -s ${scheme}/shared $TMPDIR/s; rm -rf $TMPDIR/s/9`,
  'rm -rf $TMPDIR/.*',
  'rm -rf $TMPDIR/{a,../77}',
  // a variable changed where a plain NAME=value isn't: the reviewer's two, then the rest of their kind
  `L=$TMPDIR/a; L+=" ${worktree}/keep"; rm -rf $L`,
  'D=$TMPDIR/a; D+=/../../77; rm -rf $D',
  'D=$TMPDIR/a; D[0]=/c1/x; rm -rf $D',
  'D=$TMPDIR/a; echo $((D=77)); rm -rf $D',
  'D=$TMPDIR/a; [[ D=77 -eq 77 ]]; rm -rf $D',
  'D=$TMPDIR/a; printf -vD %s src; rm -rf $D',
  'D=$TMPDIR/a; read -aD <<< src; rm -rf $D',
  'D=$TMPDIR/a; wait -p D; rm -rf $D',
  'D=$TMPDIR/a; ls {D}>x; rm -rf $D',
  'PWD=$TMPDIR/a; cd /; rm -rf $PWD/x',
  'REPLY=$TMPDIR/a; read; rm -rf $REPLY',
  'for i in 1; do D=src; break; D=$TMPDIR/b; done; rm -rf $D',
  // file names, which may hold a space
  'for f in $TMPDIR/a/*; do rm -rf $f; done',
  'P="$TMPDIR/a/*"; for f in $P; do rm -rf $f; done',
  // a path that isn't full, wherever a cd went: it may have failed, or its folder be gone
  'cd $TMPDIR/a && for j in b c; do rm -rf $j/*; done',
  'j=src; (cd $TMPDIR/a); rm -rf $j/*',
  'j=src; ! cd $TMPDIR/a && rm -rf $j/*',
  'rm -rf $TMPDIR/$j $PWD/x keep',
  // mktemp prints nothing when it fails: these would be /out, /x and another minion's
  'D=$(mktemp -d "$TMPDIR/work/x.XXXX")/out; rm -rf "$D"',
  'rm -rf "$(mktemp -d)/x"',
  'D=`mktemp -d`/out; rm -rf $D',
  `D=$(mktemp -d -p ${scheme}/tmp/77); rm -rf $D`,
  'read TMPDIR < f; D=$(mktemp -d); rm -rf $D',
  // more of the rm after a ( … ) or a $( … )
  'rm -rf $TMPDIR/a/*(N) ../keep',
  'O=$TMPDIR/a; rm -rf $O/(a|b)/../../../77',
  'rm -rf $TMPDIR/a $(cat f) ../keep',
  'rm -rf $TMPDIR/a "$(cat f)"',
  'D=$TMPDIR/a; echo $(true) $(eval "$X"); rm -rf $D',
  // empty on purpose: the guard would stop a call that works
  'for s in "" -b; do D=$TMPDIR/out$s; rm -rf $D; done',
  'S=; [ -n "$X" ] && S=-b; rm -rf $TMPDIR/out$S',
  // the same where a skipped step leaves it unset: with nothing after the variable, the rm does nothing and the call goes on
  'if [ -f nope ]; then D=$(mktemp -d); fi\nrm -rf "$D"\necho next',
  '[ -d nope ] && D=$(mktemp -d); rm -rf $D; echo next',
  '[ -d nope ] &&\nD=$TMPDIR/a; rm -rf $D; echo next',
  '[ -d nope ] && { touch x; D=$TMPDIR/a; }; rm -rf "$D"; echo next',
  'case x in a) D=$(mktemp -d);; esac; rm -rf "$D"; echo next',
  '[ -d nope ] && D=$TMPDIR/a; [ -n "$KEEP" ] || rm -rf "$D"; echo next',
  '[ -d nope ] && O=$TMPDIR/a; D=$O; rm -rf "$D"; echo next',
  'D=$TMPDIR/a; [ -d nope ] && O=$TMPDIR/b; D=$O; rm -rf "$D"; echo next',
  'for j in a b; do [ -f nope$j ] && D=$TMPDIR/$j; rm -rf "$D"; done; echo next',
  'clean() { [ -d nope ] && D=$TMPDIR/a; rm -rf "$D"; }; clean; echo next',
  'if [ -d nope ]; then D=$TMPDIR/a; else rm -rf "$D"; fi; echo next',
  'case x in (a) D=$TMPDIR/a;; (x) rm -rf "$D";; esac; echo next',
  'LC_ALL=C grep -q x f && D=$TMPDIR/a; rm -rf "$D"; echo next',
  'V=$(grep x f) && D=$TMPDIR/a; rm -rf "$D"; echo next',
  '! cd $TMPDIR && D=$TMPDIR/a; rm -rf "$D"; echo next',
  '[ -d nope ] && D=$TMPDIR/a || rm -rf "$D"; echo next',
  'true || D=$TMPDIR/a && rm -rf "$D"; echo next',
  '(D=$TMPDIR/a; mkdir -p $D); rm -rf "$D"; echo next',
  'D=$TMPDIR/a & rm -rf "$D"; echo next',
  'D=$TMPDIR/a | true; rm -rf "$D"; echo next',
  '[ -n "$X" ] && S=-b; rm -rf "$TMPDIR/out$S"; echo next',
  '[ -d nope ] && O=$(mktemp -d); D=$O/x; if [ -n "$O" ]; then rm -rf "$D"; fi; echo next',
  '[ -d nope ] && P=pkg; F=$P/out; rm -rf "$TMPDIR/$F"; echo next',
  '[ -d nope ] && O=$TMPDIR/b; for j in $O/x; do [ -d "$j" ] && rm -rf "$j"; done; echo next',
  'D=$TMPDIR/a && mkdir -p $D && node s.js | tee $D/log & sleep 1; rm -rf "$D"; echo next',
  'D=$TMPDIR/a || true & rm -rf "$D"; echo next',
  // both shells read all of an export before they set any of it: J is /logs here
  'export O=$TMPDIR/out J=$O; rm -rf "$J"; echo next',
  'export O=$TMPDIR/out J=$O/logs; rm -rf $J/a',
  // guarded already
  'rm -rf "${TMPDIR:?}/a"',
  // a zsh number glob, which reads as two redirects, and a list too long to spell out
  'rm -rf $TMPDIR/shard<-> /c1/keep',
  `for j in {${Array.from({ length: 32 }, (_, i) => `a${i}`)},../../x}; do rm -rf $TMPDIR/$j; done`,
  // set by a command, in an expression, or where one of its values may be another
  'D=$TMPDIR/a; for i in 1 2; do rm -rf $D; read D < f; done',
  'for TMPDIR in /c1 /c2; do O=$TMPDIR/out; rm -rf $O; done',
  'O=$TMPDIR/out; read TMPDIR < f; O=$TMPDIR/out; rm -rf $O',
  'D=$TMPDIR/a; [[ -n x && D=1 -eq 1 ]]; rm -rf $D',
  'D=$TMPDIR/a; printf "%n" D; rm -rf $D',
  'D=$TMPDIR/a; : ${D:=/c1}; rm -rf $D',
  'D=$TMPDIR/a; export $(cat .env); rm -rf $D',
  'D=$TMPDIR/a; trap "$X" DEBUG; rm -rf $D',
  "D=$TMPDIR/a; trap 'D=/c1' DEBUG; rm -rf $D",
  'D=$TMPDIR/a; declare -n E=D; E=/c1; rm -rf $D',
  'D=$TMPDIR/a; D=(/c1 /c2); rm -rf $D',
  'D=$TMPDIR/a; D=/c1 true; rm -rf $D',
  'D=$TMPDIR/$"a"; rm -rf $D',
  'D=$TMPDIR/`cat f`; rm -rf $D',
  // what only zsh does (the Bash tool's shell where that is the person's)
  'path=$TMPDIR/a; PATH=/c1; rm -rf $path',
  'PS1=$TMPDIR/a; prompt=/c1; rm -rf $PS1',
  'D=$TMPDIR/a; N=D; : ${(P)N::=/c1}; rm -rf $D',
  'D=$TMPDIR/a; if [ 1 ] { eval "$X" }; rm -rf $D',
  'D=$TMPDIR/a; noglob eval "$X"; rm -rf $D',
  'D=$TMPDIR/a; echo src | read D; rm -rf $D',
  'D=$TMPDIR/a; E=$D[1]; rm -rf $E',
  'D=$TMPDIR/a; E=$D:h; rm -rf $E',
  'D=$TMPDIR/a; repeat 1 D=src; rm -rf $D',
  'D=$TMPDIR/a; if [ 1 ] { D=src }; rm -rf $D',
  'D=$TMPDIR/a; for D in src; { true; }; rm -rf $D',
  'j=a; rm -rf $TMPDIR/$j =ls',
  // a variable that can't be followed, may be empty or splits
  'rm -rf $O/*',
  'rm -rf $TMPDIR/$X',
  'rm -rf $TMPDIR/a $X/*',
  'rm -rf $TMPDIR/$(cat x)',
  'D=$TMPDIR/a; read D < f; rm -rf $D/x',
  'D=$TMPDIR/a/b; while true; do rm -rf $D/x; D=${D%/*}; done',
  'D="$TMPDIR/a /"; rm -rf $D',
  'TMPDIR=/; rm -rf $TMPDIR/a',
  'D=$TMPDIR/a; unset D; rm -rf $D/*',
  'IFS=/; rm -rf $TMPDIR/a',
  // words it can't see
  'D=$TMPDIR/a; eval "D=/"; rm -rf $D/*',
  'D=$TMPDIR/a; . ./env; rm -rf $D/*',
  'D=$TMPDIR/a; echo x | xargs rm -rf $D',
  'sudo rm -rf $TMPDIR/a',
  'f() { rm -rf $TMPDIR/$1; }; f a',
  "rm -rf $TMPDIR/$'\\056\\056'/77",
  'D=$TMPDIR/a; rm -f $D/\\$D',
  // nothing to guard
  'cd $TMPDIR && rm -rf a/*',
  'ls $TMPDIR',
];
for (const command of LEFT) test(`left as it was: ${command}`, () => assert.equal(guardedRm(command, cfg), null));

test("only where TMPDIR is this scheme's own <data>/projects/<n>/tmp/<minion>", () => {
  const at = (TMPDIR: string | undefined) => guardedRm('rm -rf $TMPDIR/a', { ...cfg, env: { TMPDIR } }) !== null;
  assert.equal(at(own), true);
  for (const t of [undefined, '', '/tmp', scheme, `${scheme}/tmp`, `${own}/a`, `${data}/projects/3/tmp/9`, `${data}/tmp/9`]) assert.equal(at(t), false, String(t));
});

test('the hook answers with the guarded call and the rest of its input, never an allow; or nothing', () => {
  const answer = (command: unknown) => scratchResult(JSON.stringify({ tool_name: 'Bash', tool_input: { command, timeout: 5 }, cwd: worktree }), cfg).stdout;
  assert.deepEqual(JSON.parse(answer('rm -rf $TMPDIR/*')!), { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'rm -rf ${TMPDIR:?}/*', timeout: 5 } } });
  for (const c of ['rm -rf $X/*', 7, undefined]) assert.equal(answer(c), undefined);
});

// The minion calls that put a card up from Nov 20 to Dec 21 2026 (the audit's 35 scratch cards and the rest, merges left
// out), each cut to the lines that decide its answer, with other schemes' names taken out. `bad` is the mistyped address.
const bad = `${data}/tmp/9`;
const memory = `${data}/claude-accounts/1/2/projects/x/memory`;
const verifier = `cd ${bad}/verifier\n`;
const REPLAY: [string, 'told' | 'guarded' | 'asks' | 'as before', string][] = [
  ['scheme 12 #65', 'told', `cd ${bad} && mkdir -p critic && python3 -I -c "im.save('${bad}/critic/after-edge.png')"`],
  ['#2430, 1 of 3', 'told', `mkdir -p ${bad}/verifier && echo ok`],
  ['#2430, 2 of 3', 'told', `cd ${bad}/verifier; set -a; . ./dev.env; set +a\nW=$PWD/agentwork; mkdir -p $W; echo $! > $W/pid; cat $W/agent.log | tail -5`],
  ['#2430, 3 of 3', 'told', `cd ${bad}/verifier; W=$PWD/agentwork\nkill $(cat $W/pid); sleep 1\ncat > fwd.mjs <<'EOF'\nimport net from 'node:net';\nEOF\ncat $W/agent.log`],
  ['scheme 1 #136', 'told', `T=${bad}/mem; mkdir -p $T; ls *.md > $T/all.txt; split -n l/5 -d $T/all.txt $T/batch`],
  ['scheme 14 #22, 1 of 4', 'told', `git add -A; S=${bad}/shots; rm -rf "$S"; npm run shots -- "$S"`],
  ['scheme 14 #22, 2 of 4', 'told', `rm -rf ${bad}/shots; npm run shots -- ${bad}/shots`],
  ['scheme 14 #22, 3 of 4', 'told', `rm -rf ${bad}/shots; (PLAYWRIGHT_BROWSERS_PATH="$TMPDIR/pw" npm run shots -- ${bad}/shots)`],
  ['scheme 14 #22, 4 of 4', 'told', `rm -rf ${bad}/shots; npm run build >/dev/null 2>&1; echo build $?; npm run shots -- ${bad}/shots`],
  ['#2698, 1 of 12', 'told', `mkdir -p ${bad}/verifier && echo ok`],
  ['#2698, 2 of 12', 'told', `${verifier}W=${worktree}\ncat > mk.ts <<EOF\nimport { BEGIN } from '$W/t.ts';\nEOF\nnode mk.ts && node --check bin/gh 2>&1|head`],
  ['#2698, 3 of 12', 'told', `${verifier}cat > mkrepo.sh <<'EOF'\nrm -rf $d $d-gh.git\nEOF\nchmod +x *.sh; mkdir -p tmp locks\nfor i in a b; do ./mkrepo.sh $i; done`],
  ['#2698, 4 of 12', 'told', `${verifier}./mkrepo.sh a; rm -rf locks/*\nsetsid ./h.sh a queued >out-a 2>&1 & \nW=$!; echo wrapper=$W`],
  ['#2698, 5 of 12', 'told', `${verifier}for i in a b; do ./mkrepo.sh $i; done; rm -rf locks/* out-*\necho > pids`],
  ['#2698, 6 of 12', 'told', `${verifier}for i in a b; do ./mkrepo.sh $i; done; rm -rf locks/* out-*\nE="A=2 B=6"`],
  ['#2698, 7 of 12', 'told', `${verifier}cat > two.sh <<'EOF'\nrm -rf locks/* out-*\nEOF\nchmod +x two.sh; ./two.sh`],
  ['#2698, 8 of 12', 'told', `${verifier}cat > term.sh <<'EOF'\nkill -9 $PA; sleep 2\nEOF\nchmod +x term.sh; ./term.sh`],
  ['#2698, 9 of 12', 'told', `${verifier}cat > int.sh <<'EOF'\nrm -rf locks/* out-*\nEOF\nchmod +x int.sh; ./int.sh`],
  ['#2698, 10 of 12', 'told', `${verifier}./mkrepo.sh a; rm -rf locks/*\n./h.sh a queued 2>&1 | tail -3; ls locks`],
  ['#2698, 11 of 12', 'told', `${verifier}cat > win.sh <<'EOF'\nrm -rf locks/*\nEOF\nchmod +x win.sh; ./win.sh`],
  ['#2698, 12 of 12', 'told', `${verifier}cat > frz.sh <<'EOF'\nrm -rf locks/* out-*\nEOF\nchmod +x frz.sh; ./frz.sh`],

  ['scheme 4 #37, 3 of 5', 'guarded', 'cd $TMPDIR/work && O=$TMPDIR/work/out; NEW=$(git -C $TMPDIR/a rev-parse HEAD); for j in a c; do rm -rf $O/$j-re; ./run.sh $NEW $j $O/$j-re >/dev/null; python3 -c "print(1)"; done'],
  // O is only set if the python step worked: without it this was `rm -rf /e-new`, and now the shell stops.
  ['scheme 4 #37, 4 of 5', 'guarded', "cd $TMPDIR/work && python3 - <<'E'\nprint(1)\nE\npython3 mk.py && O=$TMPDIR/work/out; for j in e f; do rm -rf $O/$j-new; done"],
  ['scheme 4 #37, 5 of 5: eval', 'as before', 'cd $TMPDIR/work && O=$TMPDIR/work/out; for j in c e; do rm -rf $O/$j; eval C=\\$${j^^}; ./run.sh $C $j; done'],
  ['scheme 4 #23: a folder named by $3', 'as before', 'cd $TMPDIR; for x in "a b c-before"; do set -- $x; rm -f "$TMPDIR/$3"/*.png; ./run.sh $1; done'],

  // Scripts in its own scratch, with no rm to guard: the tripwire passes them. Claude Code misread the full calls: MISREAD below.
  ['scheme 4 #31, a script', 'as before', `cd "${own}/a"; cat > ${own}/work/rx.js <<'E'\nconst fs=require("fs");\nE\nfor f in x y; do echo "$f $(node ${own}/work/rx.js "$f" | wc -l)"; done`],
  ['scheme 4 #31, inline code', 'as before', `cd "${own}/a/"; wc -c x.md 2>/dev/null; cd "${own}/work"; python3 - <<'E'\nfrom lib import *\nE`],
  ['scheme 4 #34', 'as before', "cd $TMPDIR; cat > e2.py <<'EOF'\nfrom ed import ed\nEOF\npython3 e2.py && git -C a commit -qam x; git grep -h x -- $TMPDIR/a | sort"],
  ['scheme 4 #37, 1 of 5', 'as before', "cd \"$TMPDIR/a/b\" && python3 - <<'E'\nprint('ok')\nE\nnode --check x.js && sed -n 1,114p y.js"],
  ['scheme 4 #37, 2 of 5', 'as before', "cd \"$TMPDIR/a/b\" && python3 - <<'E'\nprint('ok')\nE\nnode --check y.js && grep -n z y.js | head -20"],
  // its nobin/node was a link into the turn's own tools, which the tripwire asks about on purpose; the link isn't made here
  ['scheme 12 #101', 'as before', 'ln -sf /usr/bin/node $TMPDIR/work/node && rm -rf "$TMPDIR/home" && mkdir -p "$TMPDIR/home" && PATH=$TMPDIR/work PORT=7391 exec /usr/bin/node app/standalone.ts > $TMPDIR/noff.log 2>&1'],

  ['scheme 1 #130: its worktree', 'as before', `cd ${worktree}/tools && rm -f ../leak-runs/idle.* ../leak-runs/long.*; export H="$TMPDIR/leakhome"`],
  ['scheme 4 #10: the shared folder', 'as before', `git worktree remove "$TMPDIR/a"\nrm ${scheme}/shared/project/x.md; ls "$TMPDIR"`],
  ['scheme 4 #45, 1 of 2: the shared folder', 'as before', `O=${scheme}/shared/9/shots; rm -f "$O"/*.png-*.png; cd $TMPDIR/a && cp x $O/x.png`],
  ['scheme 4 #45, 2 of 2: the shared folder', 'as before', `G=${scheme}/shared/9; python3 - <<'EOF'\nprint(1)\nEOF\ncd $G && convert a.png -append sheet1.png`],
  // its own file is guarded; the literal shared folder beside it goes on as before
  ['scheme 4 #48: the shared folder', 'guarded', `rm -f "$TMPDIR/build.py"; rm -rf ${scheme}/shared/9/*`],

  ['#1268: a unit setting', 'asks', 'systemctl --user set-property --runtime probe.service CPUQuota='],
  ['#1338: a unit setting', 'asks', 'systemctl --user set-property --runtime probe.slice MemoryLow=1G'],
  ['#1283: memory notes', 'asks', `M=${memory}; cat > $M/clock.md <<'EOF'\nx\nEOF\nsed -i 's/a/b/' $M/MEMORY.md`],
  ['scheme 3 #925: memory notes', 'asks', `cd ${memory} && sed -i 's/a/b/' MEMORY.md`],
  ['scheme 3 #1217: memory notes', 'asks', `d=${memory}; echo x >> $d/MEMORY.md`],
  ['scheme 3 #1234: memory notes', 'asks', `M=${memory}/MEMORY.md; echo x >> $M`],
  ['#2717: memory notes', 'asks', `M=${memory}/MEMORY.md; echo "- x" >> $M`],
];
test('the real calls that put a card up: which are told, guarded, still ask, or go on as before', () => {
  const got = REPLAY.map(([name, , command]) => {
    const v = tripwire({ tool_name: 'Bash', tool_input: { command, description: 'What it does and why' }, cwd: worktree }, cfg);
    return [name, v ? (v.ask ? 'asks' : 'told') : guardedRm(command, cfg) ? 'guarded' : 'as before'];
  });
  assert.deepEqual(
    got,
    REPLAY.map(([name, want]) => [name, want]),
  );
});

// Lines cut from the real calls Claude Code 2.1.355 stopped with "can't be sure it read this command the way the shell will"
// (#2855: replayed in the real Claude Code, each asks as it stands here).
const MISREAD: [string, string][] = [
  ['scheme 4 #37: a price in a JS template', 'cd "$TMPDIR/a" && python3 - <<\'E\'\nif (newPrice) front.price = `$${newPrice}`;\nE\nnode --check y.js && grep -n "Rebased\\|yesNo" y.js | head -20'],
  ["#2738: a page's $$ helper", "cat > click.mjs <<'EOF'\nconst btns = await p.$$('[data-pick] button');\nEOF\nNODE_PATH=$(npm root -g 2>/dev/null) node click.mjs"],
  ['scheme 4 #31: quoted names in a brace list', 'for h in "a *="; do echo "$h: $(grep -lE "$h" Scripts/{a,b}.js templates/{"a New Sleep","New Vitals"}.md | wc -l)"; done'],
  ['sums in sums', 'for t in "a|b"; do e=${t#*|}; E=$(($(date -u -d "$e UTC" +%s)000+28800000)); echo $E; done'],
  ["zsh's flags", 'FS=(${(u)FS}); for k in ${=ks}; do echo ${${k#*:}%%:*}; done'],
];
test('a call Claude Code only misread runs with no card, and one that may remove something, or that a rule asks about, never does (#2855)', () => {
  for (const [name, command] of MISREAD) {
    assert.equal(misread(command, []), true, name);
    assert.equal(misread(command, ['Bash(gh pr merge:*)', 'mcp__*__merge_pull_request']), true, `${name}, beside a merge rule`);
    for (const more of ['rm -rf $O/a', '/bin/rm x', "r''m x", 'r\\m x', 'rmdir a', 'unlink a', 'find . -delete', 'git clean -fd', 'git -C a clean -fd', 'rsync -a --delete a b', 'echo x > ~/.claude/settings.json', 'echo x > .git/hooks/pre-commit'])
      assert.equal(misread(`${command}\n${more}`, []), false, `${name}, with ${more}`);
    assert.equal(misread(`${command}\ngh pr merge 5`, ['Bash(gh pr merge:*)']), false, `${name}, with the merge a rule asks about`);
    assert.equal(misread(`${command}\necho height`, ['Bash(gh pr merge:*)']), true, `${name}: "gh" inside a word is not the rule's`);
    for (const rule of ['Bash', 'Bash(*)', 'Bash(*prod*)']) assert.equal(misread(command, [rule]), false, `${name}, beside ${rule}`);
  }
  assert.equal(misread('python3 manage.py migrate; echo $$(a)', ['Bash(python* manage.py migrate:*)']), false, 'a wildcard glued to the rule’s first word');
  // Nothing in it that Claude Code is known to misread, so why it asked isn't known: a card, as before.
  for (const command of ['echo $((n+1)) $(date)', `v=$(awk '{print "a", "b"}' f)`, 'node x.js', 'echo $$ ${x} $(ls a)', "python3 - <<'E'\nprint(1)\nE"]) assert.equal(misread(command, []), false, command);
});

test("a turn's own ask rules come from its worktree and its login, and one that can't be read is not taken for none (#2855)", async () => {
  const dir = join(home, 'asks');
  const login = join(home, 'login');
  mkdirSync(join(dir, '.claude'), { recursive: true });
  mkdirSync(login);
  const files = [join(dir, '.claude/settings.json'), join(dir, '.claude/settings.local.json'), join(login, 'settings.json')];
  assert.deepEqual(await askRules(files), []);
  writeFileSync(join(dir, '.claude/settings.json'), JSON.stringify({ permissions: { ask: ['Bash(git push:*)'] } }));
  writeFileSync(join(login, 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(npm publish)'] } }));
  assert.deepEqual(await askRules(files), ['Bash(git push:*)', 'Bash(npm publish)']);
  writeFileSync(join(dir, '.claude/settings.local.json'), '{ "permissions": ');
  assert.equal(await askRules(files), null);
});
