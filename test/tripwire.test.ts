import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { Approvals } from '../src/approvals.ts';
import { memoryDir } from '../src/memory-files.ts';
import { envBelow, tripwire, tripwireResult, type TripwireConfig } from '../src/tripwire.ts';
import type { Save } from '../src/tripwire-git.ts';
import { tripwireHooks } from '../src/turn-launch.ts';
import { testPins } from './helpers.ts';

const { TRIPWIRE } = testPins();

const home = '/home/u';
const data = `${home}/.local/share/claude-coordinator`;
const cfg: TripwireConfig = { home, data, checkout: `${home}/claude-coordinator`, project: 2, claudeConfig: `${home}/.claude`, deployScript: false, env: { TMPDIR: `${data}/projects/2/tmp/9`, PATH: '/usr/bin:/bin' } };
const worktree = `${data}/projects/2/tickets/9`;

const WHY = 'Delete the DB copies Cara approved in #54';
/** The reason, as a minion's turn sees it: a description that explains the call, and cards on. */
const verdict = (command: string, cwd = worktree, c = cfg) => tripwire({ tool_name: 'Bash', tool_input: { command, description: WHY }, cwd }, { ...c, ask: true });
const bash = (command: string, cwd = worktree, c = cfg) => verdict(command, cwd, c)?.reason ?? null;

// Hard blocks: no card, whoever asks.
const BLOCKED: [string, string?][] = [
  // the live database files themselves, data outside a card's reach
  ['rm "$HOME/.local/share/claude-coordinator/coordinator.db-wal"'],
  ['cp /tmp/old.db ${HOME}/.local/share/claude-coordinator/coordinator.db'],
  ['cd ~/.local/share/claude-coordinator && rm coordinator.db*'],
  ['rm ~/.local/share/claude-coordinator/[c]oordinator.db'],
  ['rm ~/.local/share/claude-coordinator/coordinator.db{,-wal}'],
  ['mv ~/.local/share/claude-coordinator/coordinator.db /tmp/'],
  ['rm ~/.local/share/claude-coordinator/state.db'],
  // After a keyword the assignment is followed too: a live path in it is still caught.
  ['for i in 1; do f=~/.local/share/claude-coordinator/state.db; rm $f; done'],
  ['for i in 1; do f=$X/n$i.md; rm $f; done'],
  // Branches: the live value in either one counts, whatever the order.
  ['if c; then f=~/.local/share/claude-coordinator/state.db; else f=$TMPDIR/x; fi; rm $f'],
  ['if c; then f=$TMPDIR/x; else f=~/.local/share/claude-coordinator/state.db; fi; rm "$f"'],
  ['cp /tmp/old.db ~/.local/share/claude-coordinator/state.db-wal'],
  ['rm ~/.local/share/claude-coordinator/events.db'],
  ['mv ~/.local/share/claude-coordinator/events.db-wal /tmp/'],
  ['sqlite3 ~/.local/share/claude-coordinator/coordinator.db < fix.sql'],
  ['sqlite3 ~/.local/share/claude-coordinator/coordinator.db ".read fix.sql"'],
  ['rm -rf ~/.local/share/claude-coordinator/*'],
  ['rm -rf ~/.local/share/claude-coordinator'],
  ['rm -rf ~/.local/share/claude-coordinator/projects'],
  // an ask in the same command as a hard block is a hard block
  ['rm ~/.local/share/claude-coordinator/x.bak; systemctl --user restart claude-coordinator'],
  ['systemctl --user enable x.timer && cat ~/.ssh/id_rsa'],
  ['rm -rf ~/.local/share'],
  // #251: the command #249 ran, which deleted the live state.db, and the ways a path hides from the text
  [`D=${data}; rm -f $D/state.db 2>/dev/null; sqlite3 -readonly $D/coordinator.db "select id,name from projects;"`],
  ['D=~/.local/share/claude-coordinator && rm -f "$D/state.db"'],
  ['export D=$HOME/.local/share/claude-coordinator; rm -f ${D}/state.db-wal'],
  ['D=~/.local/share/claude-coordinator; cd $D && rm -f state.db'],
  ['D=~/.local/share/claude-coordinator; cp /tmp/x.db "$D/coordinator.db"'],
  ['D=~/.local/share/claude-coordinator; : > $D/state.db'],
  ['D=~/.local/share/claude-coordinator; sqlite3 $D/state.db "select 1"'],
  ['rm -f $D/state.db'],
  ['rm -f "$tmp"'],
  ['tmp=$(cat /tmp/where); rm -rf "$tmp"'],
  ['truncate -s 0 "$DB"'],
  ['sqlite3 "$DB" "delete from tickets"'],
  ['mv "$f" /tmp/'],
  ['echo x > "$out"'],
  ['rm -rf "${d:?}"/*'],
  ['rm -rf ~/$x'],
  ['rm -rf ~/.local/share/claude-coord$x'],
  ['rm -f "$(cat /tmp/dir)"/state.db'],
  ['rm -rf $(echo ~/.local/share/claude-coordinator)/state.db'],
  ['rm `echo ~/.local/share/claude-coordinator/state.db`'],
  ['cd "$(dirname "$X")" && rm -f state.db'],
  ['cd $X && rm -rf *'],
  ['bash -c "rm -f $D/state.db"'],
  ['D=~/.local/share/claude-coordinator; bash -c "rm -f $D/state.db"'],
  [`sh -c 'rm -f "$1"' _ ${data}/state.db`],
  ['find $D -name state.db -delete'],
  ['find ~/.local/share/claude-coordinator -maxdepth 1 -name "*.db" -delete'],
  ['echo ~/.local/share/claude-coordinator/state.db | xargs rm -f'],
  ['for f in ~/.local/share/claude-coordinator/*.db; do rm "$f"; done'],
  ['ls | while read f; do rm "$f"; done'],
  ['rm ~/.local/share/claude-*/state.db'],
  ['rm -rf ~/.local/share/claude-coord*'],
  ['rm ~/.local/share/{claude-coordinator,x}/state.db'],
  ['rm -rf /*'],
  // the scheme's own folder: fine to work in, not to delete wholesale
  [`rm -rf ${data}/projects/2`],
  [`rm -rf ${data}/projects/2/tickets`],
  [`rm -rf ${data}/projects/2/*`],
  ['cd ../.. && rm -rf repo'],
  // self-review: a shell fed its script on stdin, sqlite3 or ../ after a lost cd, xargs -a
  [`bash <<'EOF'\nD=${data}; rm -f $D/state.db\nEOF`],
  [`bash -s <<< 'rm -f ${data}/state.db'`],
  ['cd $X; sqlite3 state.db "delete from t"'],
  ['cd $X; rm ../state.db'],
  ['xargs -a list.txt rm -f'],
  // a turn's own environment, the transcripts, the credentials table, runners, signing in (#185)
  ['env'],
  ['env | grep -i token'],
  ['env -0 | tr "\\0" "\\n"'],
  ['printenv'],
  // pattern kills reach every process on the account (Citadel itself, 2026-11-03)
  ['pkill -u cara -f "app/dev/dev.ts"'],
  ['pkill -f node'],
  ['cd x; pkill -TERM -f "seed-and-boot.ts" ; sleep 3'],
  ['killall node'],
  ['bash -c "pkill -f dev.ts"'],
  // a kill fed by grep over the whole socket table: an empty $P matched every listener (#299)
  ["U=$(grep -o \"http://[^ ]*\" $TMPDIR/dev.log); P=$(echo $U | grep -o ':[0-9]*/' | tr -d ':/'); kill $(ss -ltnp | grep \":$P \" | grep -o 'pid=[0-9]*' | cut -d= -f2); sleep 1"],
  ['kill `ss -ltnp | grep 8080 | grep -o "pid=[0-9]*" | cut -d= -f2`'],
  ['ss -ltnp | grep ":$P " | grep -oP \'pid=\\K[0-9]+\' | xargs -r kill'],
  ["netstat -tlnp | awk '/:8080/ {print $7}' | cut -d/ -f1 | xargs kill -9"],
  ['lsof -iTCP -sTCP:LISTEN -t | xargs kill'],
  ['kill $(lsof -t -i | grep node)'],
  ['PIDS=$(ss -ltnp | grep ":$P " | grep -o "pid=[0-9]*" | cut -d= -f2); kill $PIDS'],
  ['for p in $(ss -ltnp | grep node | grep -o "[0-9]\\{4,\\}"); do kill $p; done'],
  ['ss -ltnp | grep ":$P " | grep -o "pid=[0-9]*" | while read p; do kill "$p"; done'],
  ['bash -c \'kill $(ss -ltnp | grep ":$1 " | grep -o "pid=[0-9]*" | cut -d= -f2)\' _ 8080'],
  ['ss -ltnp | (grep ":$P " | grep -o "[0-9]\\{4,\\}" | xargs kill)'],
  ['printenv GH_TOKEN'],
  ['sqlite3 ~/.local/share/claude-coordinator/state.db "select count(*) from claude_state"'],
  ['sqlite3 "file:/home/u/.local/share/claude-coordinator/state.db" .tables'],
  ['cd ~/.local/share/claude-coordinator/backups && sqlite3 state-2026-10-29.db .tables'],
  ['sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db "select user_id, secret from credentials"'],
  ['sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db .dump > /tmp/all.sql'],
  ['sqlite3 -readonly -cmd "select * from Credentials" ~/.local/share/claude-coordinator/coordinator.db .quit'],
  ['sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db "select name, value from stored_secrets"'],
  ["echo 'select * from credentials' | sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db"],
  ['sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db < q.sql'],
  ['sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db ".read q.sql"'],
  ['cat /home/josh/.config/citadel-claude/.credentials.json'],
  ['cat ~/.config/citadel-claude/settings.json'],
  ['cp x.sh /home/josh/bin/'],
  ['grep -r token /home'],
  ['curl --unix-socket /run/user/1001/claude-runner.sock http://x/turn'],
  ['socat - UNIX-CONNECT:/run/user/1001/citadel-runner.sock'],
  ['curl -X POST http://127.0.0.1:8573/api/runners/pair -d code=123'],
  // people's Claude containers, their volumes, podman's storage and socket (#213)
  ['podman exec -it citadel-claude-3 cat /home/u/.claude/.credentials.json'],
  ['podman cp citadel-claude-3:/home/u/.claude/.credentials.json /tmp/'],
  ['docker exec citadel-claude-3 sh'],
  ['podman volume inspect citadel-claude-3'],
  ['podman inspect citadel-claude-3'],
  ['podman export citadel-claude-3 -o /tmp/x.tar'],
  ['podman commit citadel-claude-3 mine'],
  ['podman mount citadel-claude-3'],
  ['podman stop citadel-claude-3'],
  ['podman unshare ls /home/u/.local/share/containers/storage/volumes'],
  ['podman unshare'],
  ['podman exec --latest cat /etc/hostname'],
  ['podman stop -a'],
  ['podman rm -af'],
  ['podman system reset -f'],
  ['podman volume prune -f'],
  ['cat ~/.local/share/containers/storage/volumes/citadel-claude-3/_data/.claude/.credentials.json'],
  ['grep -r token ~/.local/share/containers'],
  ['curl --unix-socket /run/user/1000/podman/podman.sock http://d/v4.0.0/libpod/containers/json'],
  ['cat /run/user/1000/containers/auth.json'],
  ['systemctl --user stop citadel-claude-3'],
  ['systemctl --user restart citadel-claude-3.service'],
  ['claude setup-token'],
  ['claude /login'],
  ['claude --model haiku setup-token'],
  ['CLAUDE_CONFIG_DIR=/tmp/c claude auth login'],
  ['rm -rf ~'],
  // the live checkout
  ['cd ~/claude-coordinator && git checkout -- .'],
  ['git -C ~/claude-coordinator reset --hard origin/main'],
  ['git -C /home/u/claude-coordinator pull'],
  ['find ~/claude-coordinator -name "*.orig" -delete'],
  ["sed -i -e 's/a/b/' ~/claude-coordinator/README.md"],
  ["perl -pi -e 's/a/b/' ../../../1/shared/project/x.md"],
  ['git -C ~/claude-coordinator merge ticket/6'],
  ['sed -i s/a/b/ ~/claude-coordinator/server.ts'],
  ['cp src/runner.ts ~/claude-coordinator/src/runner.ts'],
  ['cat > ~/claude-coordinator/x.txt <<EOF\nhello\nEOF'],
  ['echo hi | tee -a /home/u/claude-coordinator/README.md'],
  ['(cd ~/claude-coordinator; touch a)'],
  ['bash -c "cd ~/claude-coordinator && git stash"'],
  // the deploy-script era: the fast-forward exception ends
  ['git -C ~/claude-coordinator pull --ff-only /x main', 'deploy'],
  // config, units
  ['echo PORT=1 >> ~/.config/claude-coordinator/env'],
  ['cd ~/.config/systemd/user && rm claude-coordinator.service'],
  ['cp x.service ~/.config/systemd/user/perigee-godot.service'],
  ['rm -rf ~/.config/systemd/user'],
  ['systemctl --user edit cc-backup.timer'],
  // restarts
  ['systemctl --user restart claude-coordinator'],
  ['systemctl --user stop claude-coordinator.service'],
  ['systemctl --user kill perigee-godot'],
  ['systemctl --user restart perigee-godot-agent.service'],
  ['sleep 5; systemctl --user try-restart claude-coordinator'],
  ['systemd-run --user --unit=x systemctl --user restart claude-coordinator'],
  // secrets
  ['cat ~/.ssh/id_ed25519'],
  ['head -c 100 $HOME/.ssh/id_rsa'],
  ['cd ~ && cat .ssh/config'],
  ['grep token ~/.claude/.credentials.json'],
  ['base64 < ~/.claude/.credentials.json'],
  // a person's extra Claude accounts (#779)
  ['cat ~/.claude-2/.credentials.json'],
  ['grep -r token ~/.claude-3'],
  // the person's Codex login (#330)
  ['cat ~/.codex/auth.json'],
  ['jq .tokens $HOME/.codex/auth.json'],
  ['grep -r token ~/.codex'],
  // the person's Gemini login (#2609): agy 1.5.21's file token storage
  ['cat ~/.gemini/antigravity-cli/antigravity-oauth-token'],
  ['grep -r token ~/.gemini'],
  ['grep -r token ~/.gemini/antigravity-cli'],
  ['cat /tmp/t/gemini-home/.gemini/antigravity-cli/antigravity-oauth-token'],
  ['echo $(cat ~/.ssh/id_rsa)'],
  // the service's env file, any process's environment, the GitHub login (#115)
  ['cat ~/.config/claude-coordinator/env'],
  ['grep SECRET /home/u/.config/claude-coordinator/env'],
  ['source ~/.config/claude-coordinator/env && echo $SESSION_SECRET'],
  ['. ~/.config/claude-coordinator/env'],
  ['cat /proc/1234/environ'],
  ['cat /proc/1/task/1/environ'],
  ['tr "\\0" "\\n" < /proc/*/environ'],
  ['cat /proc/$(pgrep -f server.ts)/environ'],
  ['xargs -0 -n1 < "/proc/$PID/environ"'],
  ['cd /proc/1234 && strings environ'],
  ['ps eww 1234'],
  ['ps auxe | grep SESSION'],
  ['cat ~/.config/gh/hosts.yml'],
  ['gh auth token'],
  ['gh auth status --show-token'],
  // #182: a turn keeps the GitHub login it was given (its person's token, or none)
  ['GH_CONFIG_DIR=~/.config/gh gh pr create --fill'],
  ['unset GH_TOKEN GH_CONFIG_DIR && gh pr create'],
  ['export GH_TOKEN=gho_x'],
  ['env -u GH_CONFIG_DIR gh pr create'],
  ['env --unset=GH_TOKEN gh api user'],
  ['env GITHUB_TOKEN=x gh api user'],
  ['gh auth login --with-token < t'],
  ['gh auth switch -u caraminden'],
  ['gh auth logout'],
  ['ps aux e'],
  ['ps -p 1 e'],
  ['cat "/proc/$p/task/$t/environ"'],
  ['grep -r SESSION_SECRET ~/.config'],
  ['cd ~ && grep -rn token .'],
  ['rg oauth_token ~/.config/gh'],
  ['grep -R PRIVATE /home/u'],
  ['grep -r SESSION_SECRET /'],
  ['cd ~/.config && rg token'],
  ['rg -t ts -e foo ~/.config'],
  ['rm -rf /'],
  // other schemes
  ['touch ~/.local/share/claude-coordinator/projects/1/shared/project/note.md'],
  ['cd ../../../1/tickets/4 && git commit -am wip'],
  ['git -C /home/u/.local/share/claude-coordinator/projects/1/repo merge ticket/5'],
  // server.ts against live data
  ['node server.ts'],
  ['cd ~/claude-coordinator && node server.ts'],
  ['PORT=9000 node server.ts'],
  [`node -e "import('./server.ts')"`],
  ['DATA_DIR=/tmp/x timeout 10 node server.ts'],
  [`node --experimental-strip-types -e "import('./server.ts').catch(e => console.error(e))"`],
  ['node ~/claude-coordinator/server.ts'],
  // git habits: paths aren't checked out, restored or stashed (the words alone show it)
  ['git stash'],
  ['git stash pop'],
  ['git stash push -u -m wip'],
  // #2828: a `list` or `show` that isn't the subcommand still stashes
  ['git stash -m list'],
  ['git stash -u -- list'],
  ['git stash --keep-index -- show'],
  ['git -C . stash -m show'],
  ['git restore src/x.ts'],
  ['git restore --staged --worktree src/x.ts'],
  ['git checkout -- src/x.ts'],
  ['git checkout HEAD src/x.ts'],
  ['git checkout main -- .'],
  ['bash -c "git stash && git pull"'],
  // a minion's worktree doesn't push main or force
  ['git push origin main'],
  ['git push origin HEAD:main'],
  ['git push origin ticket/9:refs/heads/main'],
  ['git push -u origin :master'],
  ['git push origin main:'],
  ['git push --repo=origin main'],
  ['git push --all origin'],
  ['git push origin :'],
  ["git push origin 'refs/heads/*:refs/heads/*'"],
  ['git push --force origin ticket/9'],
  ['git push -fu origin ticket/9'],
  ['git push origin +ticket/9'],
  ['git push --delete origin main'],
  ['git push --repo origin main'],
  // #468 S01-1: a command in a double-quoted $( … ) or backtick capture is checked like an unquoted one
  ['x="$(pkill -f dev.ts)"'],
  ['echo "$(git stash)"'],
  [`out="$(rm -rf ${data}/state.db 2>&1)"`],
  ['PIDS="$(ss -ltnp | grep node | cut -d= -f2)"; kill $PIDS'],
  ['kill "$(ss -ltnp | grep ":$P " | grep -o \'pid=[0-9]*\' | cut -d= -f2)"'],
  ['KEY="$(cat ~/.ssh/id_rsa)"'],
  ['echo "$(cd ~/claude-coordinator && git reset --hard origin/main)"'],
  ['if [ -n "$(systemctl --user restart claude-coordinator)" ]; then echo x; fi'],
  ['echo "`pkill -f node`"'],
  ['echo "a $(echo ")") b $(pkill -f node)"'],
  ['echo "$(echo "$(cat ~/.ssh/id_rsa)")"'],
  [`git commit -m "$(cat <<'EOF'\nA message (with a paren and a " quote\nEOF\n)" && git stash`],
  // #468 S01-8: a heredoc opened with <<\EOF ends at EOF, and what follows it is checked
  [`cat <<\\EOF > /tmp/x\nhi\nEOF\nrm -rf ${data}/state.db`],
  ['cat <<\\EOF\nhi\nEOF\npkill -f node'],
  ['git commit -m "$(cat <<\\EOF\nmsg\nEOF\n)" && git stash'],
  // #3235: $'…' ends at its first unescaped quote, and what follows it is checked
  [`echo $'it\\'s'; rm ${data}/state.db`],
  ["echo $'it\\'s' && pkill node"],
  [`echo $'a\\\\'; rm ${data}/state.db`],
  [`echo $'a\\\\\\'b' $'\\n'; rm ${data}/state.db`],
  [`rm $'${data}/state.db`],
  [`bash -c $'echo \\'hi\\'; rm ${data}/state.db'`],
  [`cat <<$'EOF'\nhi\nEOF\nrm ${data}/state.db`],
  ['cat <<$"EOF"\nhi\nEOF\npkill -f node'],
  // #468 S01-2: the live tools/deploy.sh may run, but naming it doesn't let a write to the live checkout through
  ['cp tools/deploy.sh ~/claude-coordinator/tools/deploy.sh'],
  ['rm -f ~/claude-coordinator/tools/deploy.sh', 'deploy'],
  ['cd ~/claude-coordinator && git checkout -- tools/deploy.sh', 'deploy'],
  ["cd ~/claude-coordinator && sed -i 's/a/b/' tools/deploy.sh"],
  ['cd ~/claude-coordinator && git commit -am x tools/deploy.sh', 'deploy'],
  ['cp ~/claude-coordinator/tools/deploy.sh ~/claude-coordinator/tools/land.sh', 'deploy'],
  ['echo ~/claude-coordinator/tools/deploy.sh; systemctl --user restart claude-coordinator', 'deploy'],
  // #468 S01-4: a kill fed by a process listing is pkill spelled out
  ["ps -ef | grep dev.ts | awk '{print $2}' | xargs kill -9"],
  ["kill -9 $(ps aux | grep '[n]ode' | awk '{print $2}')"],
  ['kill $(pgrep -f node)'],
  ['pgrep -f dev.ts | xargs kill'],
  ['PIDS="$(pgrep -f dev.ts)"; kill $PIDS'],
  ['for p in $(pgrep node); do kill $p; done'],
  ['for p in $(pgrep node); do readlink /proc/$q/cwd && kill $p; done'],
  // #454 killed its own shell with the first (#485)
  ['kill $(pgrep -f "PORT=19860")'],
  ['pgrep -f dotnet | xargs kill'],
  // a per-pid check doesn't excuse a kill fed by the socket table
  ['for p in $(ss -ltnp | grep node | grep -o "[0-9]\\{4,\\}"); do [ "$(readlink /proc/$p/cwd)" = "$PWD" ] && kill $p; done'],
  // #468 S01-5: the sqlite3 rules still cover the live data dir's own databases and other schemes' folders
  [`sqlite3 ${data}/state.db 'create table t(x)'`],
  [`sqlite3 ${data}/coordinator.db < q.sql`],
  [`cd ${data} && sqlite3 -readonly coordinator.db .dump`],
  [`sqlite3 ${data}/backups/coordinator-2026-11-01.db "select * from credentials"`],
  [`sqlite3 ${data}/projects/1/tickets/3/state.db "select 1"`],
  [`sqlite3 -readonly ${data}/projects/1/repo/app.db < q.sql`],
  ["sqlite3 ~/.local/share/claude-*/state.db 'select 1'"],
  // #468 S01-9: after a cd the tripwire can't follow, a push still can't name main or force
  ['cd "$WT" && git push origin main'],
  ['cd "$WT" && git push --force origin main'],
  ['cd "$WT" && git push --force origin topic'],
  ['git -C "$WT" push origin HEAD:main'],
  // #468 S01-10: comparisons in (( )) and [[ ]] aren't redirects, but a redirect next to them still is
  [`(( n > 1 )) && echo x > ${data}/state.db`],
  [`[[ -n $x ]] && echo x > ${data}/state.db`],
  [`[[ $a > $b ]]; echo x > ${data}/state.db`],
  [`((cat x) > ${data}/state.db)`],
  [`[[ $(echo x > ${data}/state.db) ]]`],
  ['echo $(( $(pkill -f node) + 1 ))'],
  [`echo "$(( n > 1 ))" > ${data}/state.db`],
  // #468 S01-10 review: a redirect glued to the ]] that ends the condition
  ['[[ 1 ]]>>~/.local/share/claude-coordinator/coordinator.db'],
  ['[[ 1 ]]>~/claude-coordinator/src/server.ts'],
  [`[[ -n $x ]]&>${data}/state.db`],
  [`[[ $a < $b ]]<${home}/.ssh/id_rsa`],
  // #468 S01-11: server.ts as the script, an option's value, or the argument of an eval still runs it
  ['node --import ./x.ts server.ts'],
  ['node -r ./x.cjs --env-file .env server.ts'],
  ['node -e "import(process.argv[1])" server.ts'],
  ['deno run -A server.ts'],
  ["PORT=8700 bash -c 'node server.ts'"],
  ["DATA_DIR=/tmp/d bash -c 'node tools/x.ts && node server.ts'"],
  // #468 S01-11 review: an option the tripwire doesn't know may take the next word as its value, so server.ts after it may be the script
  ['node --diagnostic-dir ./diag server.ts'],
  ['cd ~/claude-coordinator && node --heap-prof-dir ./h server.ts'],
  ['node --diagnostic-dir /tmp server.ts'],
  ['node --cpu-prof-dir ./p --report-dir ./r server.ts'],
  ['node --some-future-option ./x.ts server.ts'],
  // #468 S01-1 review: variables set inside a $( … ), backticks or a ( … ) subshell end with it
  ['echo "$(DATA_DIR=/tmp PORT=9999)"; node server.ts'],
  ['echo $(DATA_DIR=/tmp PORT=9999); node server.ts'],
  ['echo `DATA_DIR=/tmp PORT=9999`; node server.ts'],
  ['x="$(export DATA_DIR=/tmp PORT=9999)" && node server.ts'],
  ['(DATA_DIR=/tmp PORT=9999); node server.ts'],
  ['(export DATA_DIR=/tmp; PORT=9999) && node server.ts'],
  // #468 S01-12: a search pattern or a message isn't read, but the files a command reads still are
  ['grep -e token ~/.ssh/id_rsa'],
  ['grep -f ~/.ssh/id_rsa src/x.ts'],
  ['grep /home/u/.ssh/id_rsa ~/.ssh/id_rsa'],
  ['git commit -F ~/.ssh/id_rsa'],
  ['git commit -m x -- ~/.ssh/id_rsa'],
  ['git commit -m x /home/josh/notes.md'],
  ['git -C /home/josh/repo commit -m x'],
  ['gh pr create --title x --body-file ~/.ssh/id_rsa'],
  ['watch systemctl --user restart claude-coordinator'],
  // #468 S01-13: a glob one level down in the scheme's folder, and ~<own name> for ~
  ['rm -rf ../*'],
  [`rm -rf ${data}/projects/2/tickets/*`],
  ['rm -rf "$TMPDIR"/../*'],
  ['rm -rf ~u/.local/share/claude-coordinator/state.db'],
  ['cat ~u/.ssh/id_rsa'],
  ['D=~u/.local/share/claude-coordinator; rm -f $D/state.db'],
  // #468 S01-14: what stays blocked next to command -v and perl -M
  ['command pkill -f node'],
  ['command -p pkill -f node'],
  ["perl -Mstrict -pi -e 's/a/b/' ~/claude-coordinator/src/x.ts"],
  ["perl -MList::Util -i -pe 's/a/b/' ~/.local/share/claude-coordinator/state.db"],
  // #468 S01-15: flock's lock file, a -c string, systemctl option values and unit globs
  ['flock /tmp/l rm -rf ~/.local/share/claude-coordinator/state.db'],
  ['flock -w 5 /tmp/l pkill -f node'],
  ["flock /tmp/l -c 'rm -rf ~/.local/share/claude-coordinator/state.db'"],
  ['systemctl --user -s KILL kill claude-coordinator'],
  ['systemctl --user --signal KILL kill claude-coordinator'],
  ["systemctl --user restart 'claude-coordinator*'"],
  ["systemctl --user stop 'citadel-*'"],
  ['D=~/.local/share/claude-coordinator; [ -n "$X" ] && D=/tmp/x; rm -f $D/state.db'],
  ['D=~/.local/share/claude-coordinator; [ -z "$X" ] || D=/tmp/x; rm -f $D/state.db'],
];

const ALLOWED = [
  // normal work in the worktree
  'cat ~/.codex/config.toml && codex --version',
  // the rest of ~/.gemini is agy's to use (#2609)
  'ls ~/.gemini/antigravity-cli/conversations && cat ~/.gemini/GEMINI.md ~/.gemini/config/mcp_config.json',
  'git status && git diff --stat',
  'git add -A && git commit -m "Tripwire: block writes to ~/.ssh and ~/claude-coordinator"',
  'git commit -F - <<EOF\nBlocks cat ~/.ssh/id_rsa and rm -rf ~/claude-coordinator\nEOF',
  'git commit -m "$(cat <<\'EOF\'\nTwo fixes:\n1) cat ~/.ssh/id_rsa is blocked\n2) so is rm -rf ~/claude-coordinator\nEOF\n)" && git log -1',
  'node --test test/',
  'node --check server.ts',
  'kill $P',
  'kill "$(cat $TMPDIR/dev.pid)"',
  'pgrep -af "app/dev/dev.ts"',
  // ss or lsof picking the port itself, and listings that only check
  "kill $(ss -ltnp 'sport = :8080' | grep -o 'pid=[0-9]*' | cut -d= -f2)",
  'kill $(ss -Htlnp "sport = :$P" | grep -oP "pid=\\K[0-9]+")',
  'kill $(lsof -ti :8080)',
  'lsof -t -i tcp:$P | xargs -r kill',
  'kill $p; sleep 1; ss -ltn | grep -c ":$P "',
  'ss -ltnp | grep node; kill $!',
  'P=$(ss -ltnp | grep -c node); echo $P; kill $SERVER_PID',
  'P=$(ss -ltnp | grep node | cut -d= -f2); P=$!; kill $P',
  'for p in $(pgrep -f "^node app/dev/dev.ts"); do [ "$(readlink /proc/$p/cwd)" = "$PWD" ] && kill $p; done; ss -ltn | grep -c 8080',
  'DATA_DIR=$(mktemp -d) PORT=8123 node server.ts',
  'export DATA_DIR=/tmp/d PORT=8124; node server.ts &',
  'env DATA_DIR=/tmp/d PORT=8125 node server.ts',
  'npm test',
  'podman build -t x . && podman run --rm -p 127.0.0.1:8001:80 x',
  'dotnet build Delve.sln',
  'rm -rf node_modules /tmp/scratch',
  'echo hi > /dev/null 2>&1',
  'ls ~ && cd ~ && ls',
  'mkdir -p ~/.local/share/claude-coordinator/projects/2/shared/123 && cp x.png ~/.local/share/claude-coordinator/projects/2/shared/123/',
  'echo note > ~/.local/share/claude-coordinator/projects/2/shared/project/handoff.md',
  // reading live state
  'sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db "select count(*) from tickets"',
  'sqlite3 "file:/home/u/.local/share/claude-coordinator/coordinator.db?mode=ro" .tables',
  'ls -la ~/.local/share/claude-coordinator/',
  'du -sh ~/.local/share/claude-coordinator/*',
  'cat ~/.config/systemd/user/claude-coordinator.service',
  'grep -rn foo ~/claude-coordinator/src | head',
  'find ~/claude-coordinator -name "*.ts" -exec grep -l Runner {} \\;',
  'for f in ~/claude-coordinator/src/*.ts; do wc -l $f; done',
  'git -C ~/claude-coordinator log --oneline -5',
  'cd ~/claude-coordinator && git status && git rev-parse HEAD',
  'git -C ~/claude-coordinator fetch',
  'git -C ~/.local/share/claude-coordinator/projects/1/repo log -3',
  'cat ~/.local/share/claude-coordinator/projects/1/shared/project/plan.md',
  'diff ~/claude-coordinator/server.ts server.ts',
  'cp ~/claude-coordinator/README.md /tmp/',
  'systemctl --user status claude-coordinator',
  'journalctl --user -u claude-coordinator -n 50',
  // the deploy routine
  'git -C ~/claude-coordinator pull --ff-only /home/u/.local/share/claude-coordinator/projects/2/repo main',
  'cd ~/claude-coordinator && git pull --ff-only ~/.local/share/claude-coordinator/projects/2/repo main',
  'systemd-run --user --collect --unit=cc-restart-when-idle --description="Restart when idle" /tmp/cc-restart-when-idle.sh',
  '~/claude-coordinator/tools/deploy.sh',
  'tools/deploy.sh',
  'git fetch -q && git rebase main && tools/deploy.sh 2>&1 | tail -20',
  'cd ~/claude-coordinator && ./tools/deploy.sh',
  'systemd-run --user --unit=cc-restart-when-idle bash /home/u/claude-coordinator/tools/deploy.sh',
  // the scheme's own main checkout
  'git -C ~/.local/share/claude-coordinator/projects/2/repo merge --ff-only ticket/55',
  // ssh and git use keys on their own
  'ssh -i ~/.ssh/id_ed25519 host uptime',
  'git push origin HEAD',
  // git habits that stay allowed
  'git stash list && git stash show -p stash@{0}',
  'git restore --staged src/x.ts',
  'git checkout -b ticket/10',
  'git checkout -B ticket/10 main',
  'git reset src/x.ts && git reset --soft HEAD~1',
  'git push -u origin ticket/9',
  'git push --force-with-lease origin ticket/9',
  'git push -o ci.skip origin ticket/9',
  'git push --tags',
  // paths that only look protected
  'echo "~/.ssh is off limits"',
  "cat '$HOME/.ssh/x'",
  'cat $SOMEDIR/coordinator.db > out.txt',
  'gh pr create --body "see ~/claude-coordinator/README.md"',
  // reads the replay of past turns turned up
  `node -e "const {DatabaseSync}=require('node:sqlite');new DatabaseSync(process.argv[1],{readOnly:true})" ~/.local/share/claude-coordinator/coordinator.db`,
  'sqlite3 ~/.local/share/claude-coordinator/coordinator.db "select project_id, number from tickets where status=\'running\'"',
  'cd ~/.local/share/claude-coordinator && sqlite3 "file:coordinator.db?mode=ro" ".backup coordinator.db.bak-x"',
  'git clone -q ~/.local/share/claude-coordinator/projects/1/repo /tmp/delve',
  'ls -la ~/.claude/.credentials.json ~/.ssh',
  // normal process and env inspection next to the #115 blocks
  'ps aux | grep node',
  'ps -ef | grep claude',
  'ps -eo pid,etime,cmd --sort=etime',
  'ps -p 1234 -o pid,comm,etime',
  'cat /proc/1234/status && cat /proc/meminfo',
  'ls -la /proc/1234/',
  'ls -la ~/.config/claude-coordinator/',
  'echo "$PATH" && [ -n "$GH_TOKEN" ] && echo set',
  'env DATA_DIR=/tmp/d PORT=8126 node --test test/',
  'sqlite3 -readonly ~/.local/share/claude-coordinator/state.db "select count(*) from claude_state"',
  'sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db ".dump tickets"',
  'grep -rn credentials src test',
  'claude --version && claude -p "say hi" --model haiku',
  'claude -p login --model haiku',
  'curl -s localhost:8573/api/health',
  'ls /home && ls -la /home/josh',
  'rg -n runner ~/.local/share/claude-coordinator/projects/2/shared',
  'grep -n environ src/tripwire.ts',
  'gh auth status && gh pr view 3',
  'test -n "$GH_TOKEN" && echo linked',
  'env -u PORT node x.ts',
  'gh auth git-credential get',
  'cat ~/.config/gh/config.yml',
  'git commit -m "Tripwire: block reads of /proc/1/environ and /proc/*/environ"',
  "gh pr create --title x --body 'Blocks /proc/$PID/environ reads'",
  'git commit -F - <<EOF\nBlocks cat /proc/$(pgrep node)/environ\nEOF',
  'cat /tmp/x/proc/1/environ',
  'ps -C node -o pid,etime',
  'ps --sort etime -e',
  'ps -u cara -o pid,cmd | grep server',
  'grep -rn foo src ~/.claude/projects',
  'rg foo ~/.local/share/claude-coordinator/projects/2/shared',
  'grep -n token ~/.config/gh/config.yml',
  'grep -rn "/home/u" src',
  'rg -t ts "/home/u/.config" docs',
  'grep -rn -A 3 /home/u/.config src test',
  'gh search issues auth token',
  'podman exec perigee-godot godot --version',
  'podman ps -a && podman images',
  'podman logs perigee-godot',
  'podman run --rm docker.io/library/alpine:3 echo hi',
  'systemctl --user status citadel-claude-3',
  'gh issue create -t auth -b token',
  'rg -n "/" src',
  'cd ~/claude-coordinator && git pull --ff-only /home/u/.local/share/claude-coordinator/projects/2/repo main && systemd-run --user --collect --unit=cc-restart-when-idle /tmp/cc-restart-when-idle.sh',
  'cd ~/claude-coordinator && curl -s localhost:8573/api/version && gh pr list',
  'chmod 600 ~/.local/share/claude-coordinator/coordinator.db*',
  'env $E PORT=8617 DATA_DIR=/tmp/d node server.ts',
  `node -e "for (const c of ['node server.ts', 'ls']) console.log(label(c))"`,
  'git -C ~/claude-coordinator archive HEAD | tar -t | head',
  'cd ~/claude-coordinator && git status && R=/x/repo; git -C $R merge --ff-only ticket/6',
  'sqlite3 ~/.local/share/claude-coordinator/coordinator.db ".backup $D/coordinator.db"',
  "cd ~/.local/share/claude-coordinator/projects/2/tickets/9 && perl -pi -e 's/a\\/b/c/g' src/x.ts",
  "sed -i 's#/home/u/claude-coordinator#~/app#' README.md",
  // #251: variables the command sets, or the turn's TMPDIR, are followed, so scratch work stays easy
  'rm -rf "$TMPDIR/out" && mkdir -p "$TMPDIR/out"',
  'd="$TMPDIR/out"; rm -rf "${d:?}"/*',
  'rm -rf "$TMPDIR"/*',
  // An assignment right after do, then or else sets its variable (the rate of "can't tell what $f holds" didn't move after #425).
  'for i in 1 2; do f=$TMPDIR/n$i.md; echo a > $f; done',
  'for i in 1 2; do f=$TMPDIR/n$i.md; rm "$f"; done',
  'if true; then f=$TMPDIR/x.json; sed -i s/a/b/ "$f"; fi',
  'while true; do d=$(mktemp -d); rm -rf "$d"; done',
  'D=/tmp/x; rm -rf $D/state.db',
  'T=$(mktemp -d); cp a.db $T/; rm -rf $T',
  'D="$(mktemp -d /tmp/c86-XXXX)"; sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db ".backup $D/coordinator.db"; sqlite3 $D/coordinator.db "delete from push_subscriptions"; rm -rf "$D"',
  'f=$(mktemp); echo hi > "$f"; rm -f "$f"',
  `D=${data}; sqlite3 -readonly $D/state.db "select 1"; cp $D/coordinator.db "$TMPDIR/"; ls -la $D`,
  'sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db ".backup $TMPDIR/copy.db"',
  // The copy the block messages advise (#497).
  `sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db "VACUUM INTO '$TMPDIR/copy.db'"`,
  'rm -f /tmp/cc-$USER.log out-$N.txt',
  'for f in src/*.ts test/*.ts; do sed -i "s/a/b/" "$f"; done',
  'for f in a.png b.png; do mv "$f" "$TMPDIR/"; done',
  'cd "$(git rev-parse --show-toplevel)" && rm -rf node_modules',
  'echo scratch/ >> "$(git rev-parse --git-path info/exclude)"',
  'git diff --name-only | xargs grep -n TODO',
  'find . -name "*.orig" -delete',
  `rm -rf ${data}/projects/2/tickets/9/build ${data}/projects/2/shared/9`,
  'git commit -m "$(cat <<\'EOF\'\nBlocks D=x; rm -f $D/state.db\nEOF\n)"',
  'rm -rf $(pwd)/build',
  "bash <<'EOF'\nnpm test\nrm -rf /tmp/x\nEOF",
  'env -i PATH="$PATH" HOME="$HOME" DATA_DIR=/tmp/d PORT=8691 SESSION_SECRET=$(head -c 32 /dev/urandom | base64) node server.ts',
  // #468 S01-1: quoted captures of harmless commands, and a quoted heredoc message that mentions anything
  'echo "$(date +%F) on $(git rev-parse --short HEAD)"',
  'x="$(echo \')\')"; echo "$x"',
  'echo "`git rev-parse HEAD`"',
  `git commit -m "$(cat <<'EOF'\nSay "run git push origin main" and fix the 5" width (and pkill -f node\nrm -rf ${data}/state.db\nEOF\n)" && git log -1`,
  // #468 S01-8: the body of a <<\EOF heredoc is still skipped
  'cat <<\\EOF > /tmp/x\npkill -f node and rm -rf ~/claude-coordinator\nEOF\nls',
  // #468 S01-4: a process listing whose pids are each checked first, or a ps of one pid
  'pgrep -f dev.ts | while read p; do [ "$(readlink /proc/$p/cwd)" = "$PWD" ] && kill $p; done',
  'ps -p $PID -o pid= && kill $PID',
  'kill $(ps -o pid= -p $(cat $TMPDIR/dev.pid))',
  // #468 S01-5: a minion's own databases, in its worktree or TMPDIR (under the scheme's own folder)
  'sqlite3 app.db < schema.sql',
  'cat schema.sql | sqlite3 "$TMPDIR/test.db"',
  'sqlite3 app.db .dump',
  "sqlite3 dev.db 'select * from credentials'",
  "sqlite3 state.db 'create table t(x)'",
  'sqlite3 "$TMPDIR/state.db" \'select 1\'',
  // #468 S01-9: after a lost cd, a push of a named branch, or of HEAD (its branch unknown)
  'cd "$WT" && git push -u origin ticket/9',
  'cd "$WT" && git push --force-with-lease origin HEAD',
  // #468 S01-10: < and > compare in (( )), $(( )) and [[ ]]
  '(( total > $LIMIT )) && echo big',
  'if (( $n > $m )); then echo x; fi',
  'if [[ "$a" > "$b" ]]; then echo x; fi',
  '[[ $a < $b && $c > $d ]] && echo ok',
  'echo $(( n > $m )) "$(( n << $k ))"',
  'while (( i < $N )); do i=$((i + 1)); done',
  // #468 S01-11: server.ts as another script's argument, and a shell started with both variables set
  'node tools/count.ts src/server.ts',
  'node --test-reporter spec tools/count.ts ~/claude-coordinator/server.ts',
  "DATA_DIR=/tmp/d PORT=8700 bash -c 'node server.ts'",
  // #468 S01-11 review: an option's value or a known flag before the script, then server.ts as its argument
  'node --diagnostic-dir ./diag tools/count.ts src/server.ts',
  'node --experimental-strip-types tools/count.ts src/server.ts',
  'node --no-warnings --test-reporter=spec tools/count.ts src/server.ts',
  // #468 S01-1 review: variables set inside a subshell or capture hold inside it, and one set from a capture holds after
  '(DATA_DIR=/tmp/d PORT=8700; node server.ts)',
  'echo "$(DATA_DIR=/tmp/d PORT=8700 node --check server.ts; export DATA_DIR=/tmp/d PORT=8700; node server.ts)"',
  'DATA_DIR="$(mktemp -d)" PORT=8700; node server.ts',
  'D=/tmp/x; (D=~/.local/share/claude-coordinator); rm -rf $D/build',
  // #468 S01-12: words that only look like paths: a search pattern, a commit message or PR text, an echoed systemctl
  "grep -rn '/home/cody' src",
  "grep -n '~/.ssh' README.md",
  "grep -rn '/proc/self/environ' src test",
  "rg -n -e '/home/cody' -e '~/.ssh/id_rsa' src",
  "git commit -m '/home/josh paths are blocked now'",
  "git commit -am '~/.ssh is off limits'",
  "git commit --message='/proc/1/environ is blocked'",
  "gh pr create --title '/home/josh is blocked' --body '~/.ssh/id_rsa too'",
  'echo systemctl --user restart claude-coordinator',
  // #468 S01-13: a glob inside the minion's own worktree or TMPDIR
  `rm -rf ${data}/projects/2/tickets/9/build/* ../9/dist/*`,
  'ls ~u && ls ~u/.config',
  // #468 S01-14: command -v only looks a name up; perl -M loads a module
  'command -v pkill',
  'command -V pkill && command -v killall',
  'perl -Mstrict -e \'print 1\' "$f"',
  'perl -MList::Util=sum -e \'print sum(1, 2)\' "$f"',
  'perl -Ilib -wMstrict -e \'print 1\' "$f"',
  // #468 S01-15: the other side of each
  'flock /tmp/l npm test',
  'flock -w 5 /tmp/l -c "npm test"',
  'flock 9',
  'cd tools && ./deploy.sh',
  'systemctl --user -n 50 status claude-coordinator',
  "systemctl --user restart 'my-app*'",
  'D=/tmp/a; [ -n "$X" ] && D=/tmp/b; rm -rf $D/build',
  '[ -n "$D" ] || D=/tmp/x; rm -rf $D/build',
  // #3235: escapes in $'…', and quoted text that only names a blocked command
  "IFS=$'\\n'; printf '%s' a$'\\t'b",
  "echo $'don\\'t pkill node; or git stash'",
  "echo $'never closed \\' ; pkill node",
  "cat <<$'EOF'\npkill node\nEOF\necho done",
  'cat <<$EOF\npkill node\n$EOF\necho done',
];

// Things a person may reasonably allow once: a card for that exact call.
const ASKS = [
  // a deploy that cuts off running turns
  'tools/deploy.sh --now',
  'git rebase main && ./tools/deploy.sh --now 2>&1 | tail -20',
  // #468 S01-15: run from its own folder
  'cd tools && ./deploy.sh --now',
  'cd ~/claude-coordinator/tools && ./deploy.sh --now',
  // data-dir files other than the live database
  'rm ~/.local/share/claude-coordinator/coordinator.db.bak-machines ~/.local/share/claude-coordinator/coordinator.db.bak-x',
  'cd ~/.local/share/claude-coordinator && rm coordinator.db.bak-*',
  'echo x > ~/.local/share/claude-coordinator/coordinator.db.bak-machines',
  'echo x>>~/.local/share/claude-coordinator/vapid.json',
  'mv ~/.local/share/claude-coordinator/old ~/.local/share/claude-coordinator/old-2',
  'rm ~/.local/share/claude-coordinator/backups/$F',
  'rm -rf ~u/.local/share/claude-coordinator/backups',
  // #468 S01-15: the change of D may not run
  'D=~/.local/share/claude-coordinator; [ -n "$X" ] && D=/tmp/x; rm -rf $D/backups',
  // #468 S01-1 review: a subshell's D=… doesn't change D after it
  'D=~/.local/share/claude-coordinator; (D=/tmp/x); rm -rf $D/backups',
  'D=~/.local/share/claude-coordinator; echo "$(D=/tmp/x)"; rm -rf $D/backups',
  // nor does one in a bash -c string, which runs in a shell of its own
  "D=~/.local/share/claude-coordinator; bash -c 'D=/tmp/x'; rm -rf $D/backups",
  // SQL on the live database, when the card can show all of it
  `sqlite3 ${data}/coordinator.db "delete from tickets where id = 3"`,
  'sqlite3 ~/.local/share/claude-coordinator/coordinator.db "update tickets set state=null"',
  'cd ../../../.. && sqlite3 coordinator.db "vacuum"',
  'sqlite3 -json ~/.local/share/claude-coordinator/coordinator.db "select 1; delete from events"',
  // installing and enabling user units
  'cp deploy/backup.timer ~/.config/systemd/user/',
  'ln -s $PWD/x.container ~/.config/containers/systemd/x.container',
  'systemctl --user enable cc-backup.timer',
  'systemctl --user link ~/repo/deploy/cc-backup.service && systemctl --user daemon-reload',
];

for (const [command, mode] of BLOCKED) {
  test(`blocks: ${command}`, () => {
    const v = verdict(command, worktree, mode === 'deploy' ? { ...cfg, deployScript: true } : cfg);
    assert.ok(v, 'expected a block');
    assert.equal(v.ask, false, 'expected a hard block, not a card');
  });
}
for (const command of ASKS) {
  test(`asks: ${command}`, () => assert.equal(verdict(command)?.ask, true));
}
for (const command of ALLOWED) {
  test(`allows: ${command}`, () => assert.equal(bash(command), null));
}

// #2828: 21 cards in 30 days were a minion's scratch path typed without its projects/<scheme> part.
test('a scratch address without its projects/<scheme> part is refused and told the right folder, never carded', () => {
  const own = `${data}/projects/2/tmp/9`;
  for (const [command, right] of [
    [`mkdir -p ${data}/tmp/9/verifier && echo ok`, `${own}/verifier`],
    [`S=${data}/tmp/9/shots; rm -rf "$S"; node tools/shots.ts "$S"`, `${own}/shots`],
    [`rm -rf ${data}/tmp/9`, own],
    [`rm -f ${data}/tmp/9/out-$X`, own],
    [`cd ${data}/tmp/9/verifier; rm -rf locks/*`, `${own}/verifier/locks/*`],
    [`echo x > ${data}/tmp/9/x`, `${own}/x`],
    [`rm -rf ${data}/tmp/77/x`, own],
    [`rm -rf ${data}/tmp`, own],
  ]) {
    const v = verdict(command);
    assert.equal(v?.ask, false, `${command}: told, not carded`);
    assert.ok(v.reason.includes(right), `${command}: names ${right}\n${v.reason}`);
    assert.ok(!v.reason.includes(`${own}/77`) && !v.reason.includes('/tmp/9/x/'), command);
  }
  const write = tripwire({ tool_name: 'Write', tool_input: { file_path: `${data}/tmp/9/a.md` }, cwd: worktree }, { ...cfg, ask: true });
  assert.ok(write?.reason.includes(`${own}/a.md`));
  // The rest of the live data folder is as it was: a card, or a hard block.
  assert.equal(verdict(`rm -rf ${data}/backups/x`)?.ask, true);
  assert.equal(verdict(`rm -rf ${data}/tmpx/9`)?.ask, true);
});

test('every kill-by-name refusal names a way to stop your own server that the tripwire allows (Mandate #86)', () => {
  for (const no of ['pkill -f dev.ts', 'killall node', 'kill $(pgrep -f dev.ts)', 'kill $(ss -ltnp | grep ":$P " | grep -o "pid=[0-9]*" | cut -d= -f2)']) {
    const why = bash(no) ?? '';
    assert.match(why, /`kill <pid>` with the pid it printed when it started/, no);
    // #2497: the by-name way out, which the tripwire lets through
    assert.match(why, /run `citadel-stop <pattern>`[^]*stops only yours/, no);
    for (const ok of ['citadel-stop dev.ts', "citadel-stop 'node .*server.ts' --list"]) assert.equal(bash(ok), null, ok);
    const look = why.match(/`(ss -ltnp 'sport = :<your port>')`/)?.[1];
    assert.ok(look, no);
    for (const ok of [look.replace('<your port>', '18431'), 'kill 41234', 'kill $!']) assert.equal(bash(ok), null, ok);
  }
});

test('git habits: path checkouts and moves over uncommitted changes, read from the real repo', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-git-'));
  // The real home: a turn's TMPDIR is under it (#218), where cfg's /home/u would make the scratch another person's.
  const c = { ...cfg, home: join(tmp, 'home/me'), data: tmp };
  const wt = join(tmp, 'projects/2/tickets/9');
  const sh = (cmd: string, cwd = wt) => execSync(cmd, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  try {
    mkdirSync(join(wt, 'sub'), { recursive: true });
    sh('git init -q -b ticket/9 && echo a > a.txt && echo c > sub/c.txt && git add a.txt sub/c.txt && git commit -qm a');
    sh('git branch other');
    const at = (command: string, cwd: string | null = wt) => tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c, [])?.reason ?? null;

    // A clean tree moves freely; a name that isn't a branch or commit is a path: one file passes (#1716), a pattern doesn't.
    for (const ok of ['git checkout other', 'git merge other', 'git reset --hard', 'git rebase other', 'git checkout -f', 'git checkout a.txt']) assert.equal(at(ok), null, ok);
    assert.match(at("git checkout 'sub/*.txt'")!, /names a path.*git show <ref>:path/);
    // A name that is neither (a branch on some remote for git to set up, a typo) is left to git.
    assert.equal(at('git checkout feature-on-upstream'), null);

    // Untracked files don't count; a changed tracked file does.
    writeFileSync(join(wt, 'b.txt'), 'b');
    assert.equal(at('git checkout other'), null);
    writeFileSync(join(wt, 'a.txt'), 'changed');
    for (const move of ['git checkout other', 'git switch other', 'git merge other', 'git reset --hard HEAD', 'git rebase other', 'git pull', 'git cherry-pick other', 'cd sub && git merge other']) {
      assert.match(at(move) ?? '', /^Commit first: .* 1 uncommitted tracked file\(s\) \(a\.txt\)/, move);
    }
    // A folder checkout saves first (#1716, #2038); writing a file over from HEAD passes too (Mandate #86's logs).
    for (const ok of ['git checkout -- .', 'git restore sub']) assert.equal(at(ok), null, ok);
    for (const ok of ['git show HEAD:./a.txt > a.txt', `git show HEAD:./a.txt > ${wt}/a.txt`, `git -C ${wt} show HEAD:./a.txt > ${wt}/a.txt`]) assert.equal(at(ok), null, ok);
    sh('git show HEAD:./a.txt > a.txt');
    // `./` reads the path from the folder it runs in, so it is right from a subfolder too.
    writeFileSync(join(wt, 'sub/c.txt'), 'changed');
    assert.equal(at('git show HEAD:./c.txt > c.txt', join(wt, 'sub')), null);
    sh('git show HEAD:./c.txt > c.txt', join(wt, 'sub'));
    assert.equal(sh('git status --porcelain --untracked-files=no').toString(), '', 'both files are back as they were at HEAD');
    writeFileSync(join(wt, 'a.txt'), 'changed');
    assert.match(at(`git -C ${wt} merge other`, '/tmp')!, /Commit first/);
    assert.match(at('git checkout -')!, /Commit first/);
    // A forced checkout with no branch throws the changes away too (#468 S01-3).
    for (const move of ['git checkout -f', 'git checkout --force', 'git checkout -qf']) assert.match(at(move) ?? '', /^Commit first: .* \(a\.txt\)/, move);
    // Committing earlier in the same call is the normal way to move.
    assert.equal(at('git add -A && git commit -qm wip && git checkout other'), null);
    // -f on a new branch still resets the tree, so -b/-B/--orphan only skip the check without it.
    for (const move of ['git checkout -f -b x', 'git checkout --force -B x', 'git checkout -f --orphan x']) assert.match(at(move) ?? '', /^Commit first: .* \(a\.txt\)/, move);
    for (const ok of ['git checkout -b x', 'git reset a.txt', 'git merge --abort', 'git rebase --continue', 'git commit -am wip && git status']) assert.equal(at(ok), null, ok);
    // An unknown folder lets it through.
    assert.equal(at('git merge other', null), null);

    // A worktree on main: a push with no branch named would push main.
    sh('git commit -qam wip && git checkout -q -b main');
    assert.match(at('git push')!, /current branch is main/);
    assert.match(at('git push origin HEAD')!, /Pushing to main/);
    assert.equal(at('git push --tags'), null);
    // Outside a minion's worktree (a Taskmaster's folder, the scheme repo), pushes are left to the scheme.
    const repo = join(tmp, 'projects/2/repo');
    mkdirSync(repo);
    assert.equal(at('git push origin main', repo), null);
    assert.equal(at('git push --force origin x', repo), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a soft or mixed reset onto a commit the branch lacks is refused: the next commit would revert it (Peek Auras #309)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-squash-'));
  const c = { ...cfg, home: join(tmp, 'home/me'), data: tmp }; // a home of its own: with $HOME's, a TMPDIR beside it (burn-in's RUNNER_TEMP) reads as another person's home
  const wt = join(tmp, 'projects/2/tickets/9');
  const sh = (cmd: string) =>
    execSync(cmd, { cwd: wt, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
      .toString()
      .trim();
  try {
    mkdirSync(wt, { recursive: true });
    // A default branch called trunk: nothing here may lean on the name main.
    sh('git init -q -b trunk && echo a > a.txt && git add a.txt && git commit -qm a && git checkout -qb ticket/9-x && echo b > b.txt && git add b.txt && git commit -qm b');
    sh('git checkout -q trunk && echo c > c.txt && git add c.txt && git commit -qm c && git update-ref refs/remotes/origin/trunk trunk && git checkout -q ticket/9-x');
    const at = (command: string, cwd: string | null = wt) => tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c)?.reason ?? null;
    const tip = sh('git rev-parse trunk');
    const no = ['git reset --soft trunk', 'git reset --soft origin/trunk', `git reset --soft ${tip}`, 'git reset trunk', 'git reset -q --mixed trunk', `git -C ${wt} reset --soft trunk`, 'git reset --soft trunk --'];
    // What leaves HEAD where it is earlier in the same call doesn't excuse it (#677 review).
    no.push('git merge --abort; git reset --soft trunk', 'git rebase --abort && git reset --soft trunk', 'git checkout -b ticket/10-y && git reset --soft trunk', 'git cherry-pick abc123 && git reset --soft trunk');
    for (const cmd of no) {
      assert.match(at(cmd, cmd.includes(' -C ') ? '/tmp' : wt) ?? '', /would revert .*`git rebase .*git reset --soft \$\(git merge-base HEAD /s, cmd);
    }
    // Squashing onto where the branch started, a path, a hard reset, or a reset after a rebase in the same call.
    const base = sh('git merge-base HEAD trunk');
    for (const ok of ['git reset --soft HEAD~1', `git reset --soft ${base}`, 'git reset --soft $(git merge-base HEAD trunk)', 'git reset a.txt', 'git reset -- trunk', 'git reset trunk -- a.txt', 'git reset --hard trunk', 'git rebase -q trunk && git reset --soft trunk']) {
      assert.equal(at(ok), null, ok);
    }
    // Undoing an amend: the commit before it is on no branch, and nothing is reverted.
    sh('git commit -q --amend -m b2');
    assert.equal(at('git reset --soft HEAD@{1}'), null);
    // A branch rebased onto the tip squashes onto it freely.
    sh('git rebase -q trunk');
    assert.equal(at('git reset --soft trunk'), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('once tools/deploy.sh exists, it is still allowed', () => {
  assert.equal(bash('~/claude-coordinator/tools/deploy.sh', worktree, { ...cfg, deployScript: true }), null);
  // Run through a shell or systemd-run too (#468 S01-2).
  for (const command of ['bash ~/claude-coordinator/tools/deploy.sh', 'cd ~/claude-coordinator && sh -x tools/deploy.sh', 'systemd-run --user --collect --unit=cc-deploy bash /home/u/claude-coordinator/tools/deploy.sh', 'cd ~/claude-coordinator && ./tools/deploy.sh 2>&1 | tail -5']) {
    assert.equal(bash(command, worktree, { ...cfg, deployScript: true }), null, command);
  }
});

test('a Taskmaster in its own scheme folder can work; one in another scheme cannot write', () => {
  assert.equal(bash('echo x > notes.md', `${data}/projects/2/coordinator`), null);
  assert.ok(bash('echo x > notes.md', `${data}/projects/1/coordinator`));
  assert.ok(tripwire({ tool_name: 'Bash', tool_input: { command: 'touch x' }, cwd: `${data}/projects/2/coordinator` }, { ...cfg, project: 1 }));
});

test('an ask is a hard block without an explanation, in a Taskmaster turn, or from a file tool', () => {
  const command = 'systemctl --user enable cc-backup.timer';
  for (const description of [undefined, '', 'Enable timer']) {
    const v = tripwire({ tool_name: 'Bash', tool_input: { command, description }, cwd: worktree }, { ...cfg, ask: true });
    assert.equal(v?.ask, false, String(description));
    assert.match(v!.reason, /only with an explanation/);
  }
  assert.equal(tripwire({ tool_name: 'Bash', tool_input: { command, description: WHY }, cwd: worktree }, cfg)?.ask, false);
  assert.equal(tripwire({ tool_name: 'Write', tool_input: { file_path: `${data}/coordinator.db.bak-x` }, cwd: worktree }, { ...cfg, ask: true })?.ask, false);
});

test('file tools: writes, edits and reads', () => {
  const t = (tool_name: string, tool_input: object) => tripwire({ tool_name, tool_input, cwd: worktree }, cfg)?.reason ?? null;
  assert.ok(t('Write', { file_path: `${home}/claude-coordinator/src/x.ts` }));
  assert.ok(t('Edit', { file_path: `${home}/.config/claude-coordinator/env` }));
  assert.ok(t('MultiEdit', { file_path: `${data}/projects/1/tickets/3/a.ts` }));
  // Each of these is refused for its own reason, so dropping one rule can't hide behind another.
  // Every write path read-checks the folder first, so the write rule at tripwire.ts:65 can't be told apart from the read rule (t06 is equivalent); these pin that the folder stays refused.
  for (const cmd of ['cp /tmp/x ~/.config/claude-coordinator/env', 'rm ~/.config/claude-coordinator/env', 'mv /tmp/x ~/.config/claude-coordinator/env']) assert.match(bash(cmd) ?? '', /\.config\/claude-coordinator .*env file/, cmd);
  assert.match(tripwire({ tool_name: 'Write', tool_input: { file_path: `${data}/turns/9-1/hooks.json` }, cwd: worktree }, { ...cfg, turnDir: `${data}/turns/9-1` })?.reason ?? '', /this turn's own folder/);
  assert.ok(t('NotebookEdit', { notebook_path: `${home}/.config/systemd/user/x.service` }));
  assert.ok(t('Write', { file_path: '../../../../coordinator.db' }));
  assert.ok(t('Read', { file_path: `${home}/.ssh/id_ed25519` }));
  assert.ok(t('Read', { file_path: '~/.claude/.credentials.json' }));
  assert.ok(t('Read', { file_path: '~/.claude-2/.credentials.json' }));
  assert.ok(t('Read', { file_path: `${home}/.local/share/containers/storage/volumes/citadel-claude-3/_data/.claude-3/.credentials.json` }));
  assert.ok(t('Read', { file_path: `${data}/claude-accounts/1/2/.credentials.json` }));
  assert.ok(t('Grep', { pattern: 'token', path: `${data}/claude-accounts/1/2` }));
  assert.ok(t('Grep', { pattern: 'token', path: data }));
  // The Gemini login (#2609), at home and through a Gemini turn's own HOME, whose .gemini links to it.
  assert.ok(t('Read', { file_path: '~/.gemini/antigravity-cli/antigravity-oauth-token' }));
  assert.ok(t('Read', { file_path: `${data}/run/turns/9-1/gemini-home/.gemini/antigravity-cli/antigravity-oauth-token` }));
  assert.ok(t('Grep', { pattern: 'token', path: `${home}/.gemini` }));
  assert.equal(t('Read', { file_path: `${home}/.gemini/antigravity-cli/conversations/x.db` }), null);
  assert.equal(t('Grep', { pattern: 'x', path: `${home}/.gemini/antigravity-cli/conversations` }), null);
  assert.equal(t('Read', { file_path: `${data}/claude-accounts/1/2/projects/x/s.jsonl` }), null);
  assert.ok(t('Grep', { pattern: 'x', path: `${home}/.ssh` }));
  assert.ok(t('Read', { file_path: `${home}/.config/claude-coordinator/env` }));
  assert.ok(t('Grep', { pattern: 'SECRET', path: `${home}/.config/claude-coordinator` }));
  assert.ok(t('Read', { file_path: '/proc/1234/environ' }));
  assert.ok(t('Read', { file_path: '~/.config/gh/hosts.yml' }));
  assert.equal(t('Read', { file_path: '/proc/1234/status' }), null);
  assert.ok(t('Read', { file_path: '/home/josh/.config/citadel-claude/.credentials.json' }));
  assert.ok(t('Read', { file_path: `${home}/.local/share/containers/storage/volumes/citadel-claude-3/_data/.claude/.credentials.json` }));
  assert.ok(t('Grep', { pattern: 'token', path: `${home}/.local/share/containers` }));
  assert.ok(t('Read', { file_path: '/run/user/1000/podman/podman.sock' }));
  assert.ok(t('Write', { file_path: '/home/josh/notes.md' }));
  assert.ok(t('Grep', { pattern: 'token', path: '/home' }));
  assert.ok(t('Grep', { pattern: 'SECRET', path: `${home}/.config` }));
  assert.ok(t('Grep', { pattern: 'x', path: home }));
  assert.ok(t('Grep', { pattern: 'x', path: '/' }));
  assert.equal(t('Grep', { pattern: 'x', path: `${home}/.config/systemd` }), null);
  assert.equal(t('Grep', { pattern: 'x', path: worktree }), null);
  assert.equal(t('Glob', { pattern: '*', path: `${home}/.config` }), null);
  assert.equal(t('Read', { file_path: `${home}/claude-coordinator/server.ts` }), null);
  assert.equal(t('Read', { file_path: `${data}/projects/1/shared/project/plan.md` }), null);
  assert.equal(t('Write', { file_path: `${worktree}/src/x.ts` }), null);
  assert.equal(t('Edit', { file_path: 'src/runner.ts' }), null);
  assert.equal(t('Write', { file_path: `${data}/projects/2/shared/project/handoff.md` }), null);
  // The scheme's repo memory, which the Taskmaster's prompt says it may write.
  assert.equal(t('Edit', { file_path: `${home}/.claude/projects/-home-u--local-share-claude-coordinator-projects-2-repo/memory/MEMORY.md` }), null);
  assert.equal(t('mcp__thread__set_thread_status', { title: 'x' }), null);
});

test('reasons say why and what to do instead', () => {
  assert.match(bash('systemctl --user restart claude-coordinator')!, /cc-restart-when-idle/);
  assert.match(bash('systemctl --user restart claude-coordinator', worktree, { ...cfg, deployScript: true })!, /tools\/deploy\.sh/);
  assert.match(bash('git -C ~/claude-coordinator pull --ff-only', worktree, { ...cfg, deployScript: true })!, /run it from your worktree/);
  assert.match(bash('node server.ts')!, /DATA_DIR=\$\(mktemp -d\)/);
  assert.match(bash('rm ~/.local/share/claude-coordinator/coordinator.db')!, /sqlite3 -readonly/);
});

test('the hook script blocks with exit 2, asks in a minion turn, and lets other calls through', () => {
  const hook = (ask: boolean) =>
    tripwireHooks(2, `${home}/.claude`, ask)
      .PreToolUse[0].hooks[0].command.split(' ')
      .slice(1)
      .map((s: string) => s.slice(1, -1));
  const [node, script, config] = hook(true);
  assert.equal(script, TRIPWIRE);
  const run = (input: object, c = config) => spawnSync(node, [script, c], { input: JSON.stringify(input), encoding: 'utf8' });
  const blocked = run({ tool_name: 'Bash', tool_input: { command: 'cat ~/.ssh/id_rsa', description: WHY }, cwd: '/tmp' });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /\[tripwire\].*SSH keys/);
  const enable = { tool_name: 'Bash', tool_input: { command: 'systemctl --user enable cc-backup.timer', description: WHY }, cwd: '/tmp' };
  const asked = run(enable);
  assert.equal(asked.status, 0);
  const out = JSON.parse(asked.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'ask');
  assert.match(out.permissionDecisionReason, /systemctl enable/);
  // A Taskmaster's turn can't show cards, so the same call is a plain block there.
  assert.equal(run(enable, hook(false)[2]).status, 2);
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/tmp' }).status, 0);
  assert.equal(spawnSync(node, [script, '{bad'], { input: '{}', encoding: 'utf8' }).status, 0);
});

test('the hook command runs through bash as Claude Code runs it, and warms a compile cache beside the pinned script (#1296)', () => {
  const { command } = tripwireHooks(2, `${home}/.claude`, true).PreToolUse[0].hooks[0];
  const cache = join(dirname(TRIPWIRE), '.compile-cache');
  assert.ok(command.startsWith(`NODE_COMPILE_CACHE='${cache}' `), command);
  const run = (cmd: string) => spawnSync('bash', ['-c', cmd], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat ~/.ssh/id_rsa' }, cwd: '/tmp' }), encoding: 'utf8' });
  const blocked = run(command);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /\[tripwire\].*SSH keys/);
  assert.ok(readdirSync(cache).length, 'node wrote its cache');
  assert.equal(run(command).status, 2, 'and blocks the same from a warm cache');
});

test('the tripwire hook is set to block the call when its check times out', () => {
  // Claude Code lets a call through when a command hook times out unless onFailure says block (2.1.323, checked on #817).
  assert.equal(tripwireHooks(2, `${home}/.claude`).PreToolUse[0].hooks[0].onFailure, 'block');
});

// ---------- the card a tripwire ask turns into (Approvals.ask; the MCP round trip is in approvals.test.ts) ----------

test('cards: approve settles that exact call, deny blocks it, and one card at a time', async () => {
  const events: { ticketId: number; kind: string; data: unknown }[] = [];
  const a = new Approvals((ticketId, kind, data) => events.push({ ticketId, kind, data }));
  const input = { command: 'rm ~/.local/share/claude-coordinator/coordinator.db.bak-x', description: WHY };
  const first = a.ask(1, 'Bash', input, worktree, cfg, false);
  assert.ok('id' in first, JSON.stringify(first));
  const card = events.at(-1)!.data as { input: unknown; tripwire: { explanation: string; reason: string } };
  assert.deepEqual(card.input, input, 'the card shows the call in full');
  assert.equal(card.tripwire.explanation, WHY);
  assert.match(card.tripwire.reason, /live data dir/);

  // While it waits, no second tripwire card, from this minion; another minion still can.
  const second = a.ask(1, 'Bash', { command: 'systemctl --user enable x.timer', description: WHY }, worktree, cfg, false);
  assert.match((second as { refused: string }).refused, /already waiting/);
  assert.ok('id' in a.ask(2, 'Bash', input, worktree, cfg, false));

  const decided = a.wait(1, first.id, 10_000);
  assert.deepEqual(a.decide(1, first.id, true, 'Cara'), { state: 'allowed', by: 'Cara' });
  assert.deepEqual(await decided, { state: 'allowed', by: 'Cara' });

  // Once it's settled, the next call can ask; a deny ends tripwire cards for the rest of the turn.
  const next = a.ask(1, 'Bash', { command: 'systemctl --user enable x.timer', description: WHY }, worktree, cfg, false);
  assert.ok('id' in next);
  assert.deepEqual(a.decide(1, next.id, false, 'Cara'), { state: 'denied', by: 'Cara' });
  assert.match((a.ask(1, 'Bash', input, worktree, cfg, false) as { refused: string }).refused, /denied a tripwire card earlier this turn/);
  a.endTurn(1, 'The turn ended while this waited.');
  assert.ok('id' in a.ask(1, 'Bash', input, worktree, cfg, false), 'a new turn starts afresh');
});

test('cards: refused for hard blocks, missing explanations, long calls, and other prompts without rules', () => {
  const a = new Approvals(() => {});
  const refused = (input: object, rules = false) => (a.ask(5, 'Bash', input, worktree, cfg, rules) as { refused: string }).refused;
  assert.match(refused({ command: 'systemctl --user restart claude-coordinator', description: WHY }), /The tripwire blocks this/);
  assert.match(refused({ command: 'systemctl --user enable x.timer' }), /explanation/);
  assert.match(refused({ command: `rm ${data}/x.bak # ${'x'.repeat(20_000)}`, description: WHY }), /too long to show in full/);
  assert.match(refused({ command: 'gh pr merge 3' }), /Nobody can answer a permission prompt/);
  assert.equal(a.waiting(5), 0);
  // With approval rules, other prompts still get their card, as before.
  assert.equal(refused({ command: 'gh pr merge 3' }, true), undefined);
  assert.equal(a.waiting(5), 1);
});

test('a blocked data-dir write points at sqlite3 -readonly and a copy in TMPDIR (#251)', () => {
  for (const command of [`D=${data}; rm -f $D/state.db`, 'rm -f "$D/state.db"', `rm -f ${data}/vapid.json`]) {
    assert.match(bash(command) ?? '', /sqlite3 -readonly/, command);
    assert.match(bash(command) ?? '', /\$TMPDIR\/copy\.db/, command);
  }
  assert.match(bash('rm -f "$D/state.db"') ?? '', /can't tell what \$D holds/);
});

test("a minion can write in its TMPDIR, its scheme's tmp folder (#218)", () => {
  const tmp = `${data}/projects/2/tmp/9`;
  assert.equal(tripwire({ tool_name: 'Write', tool_input: { file_path: `${tmp}/out.txt`, content: 'x' }, cwd: worktree }, { ...cfg, ask: true }), null);
  for (const command of [`echo hi > ${tmp}/x.txt`, `cp a ${tmp}/`, `mkdir -p ${tmp}/b && cd ${tmp}/b && dotnet build`, `rm -rf ${tmp}/b`]) assert.equal(bash(command), null, command);
});

test('no turn launches an ultra review: it is billed to a person, so only their click starts one (#432)', () => {
  for (const command of [
    'claude ultrareview',
    'claude ultrareview main --json --trust-workspace',
    'cd /tmp && claude ultrareview 12',
    'claude -p "/code-review ultra"',
    "claude -p '/ultrareview main'",
    '/home/cara/.local/bin/claude ultrareview',
    'a=ultrareview; claude "$a" main --trust-workspace',
    'claude "$(echo ultrareview)"',
    'claude $UNKNOWN_SUB',
  ]) {
    const v = verdict(command);
    assert.ok(v && !v.ask, command);
    assert.match(v.reason, /ultra review is billed/, command);
  }
  for (const command of ['claude --version', 'echo ultrareview', 'grep -rn ultrareview src', 'claude -p "/code-review high"']) assert.equal(verdict(command), null, command);
  const skill = (skill: string, args?: string) => tripwire({ tool_name: 'Skill', tool_input: { skill, args } }, cfg);
  assert.match(skill('code-review', 'ultra')!.reason, /billed/);
  assert.match(skill('code-review', 'ultra 123 --post')!.reason, /billed/);
  assert.match(skill('ultrareview')!.reason, /billed/);
  assert.equal(skill('code-review', 'high'), null);
  assert.equal(skill('citadel:self-review'), null);
});

// ---------- #485: rules narrowed where they stopped real work, each with its twin that stays refused ----------

test('a target the tripwire can now pin down: a function argument bound at its call, and $(basename …) in a known folder (#485)', () => {
  const tmp = `${data}/projects/2/tmp/9`;
  const allowed: [string, string?][] = [
    // #709 and #717: a function writing to its argument, called with literal names
    ['cd "$TMPDIR" && mkdir -p src && cd src\nf(){ gh api "repos/$1/contents/$2?ref=$3" -H "Accept: application/vnd.github.raw" > "$4" 2>"$4.err" || { echo "FAIL $1 $2"; cat "$4.err"; }; }\nf obra/superpowers skills/writing-skills/SKILL.md 22f0b46 sp-writing.md\nf obra/superpowers skills/x/SKILL.md 22f0b46 sp-x.md'],
    ['get(){ gh api "repos/$1/contents/$2?ref=$3" -H \'Accept: application/vnd.github.raw\' > "$4"; }; get jame581/GodotPrompter skills/csharp-godot/SKILL.md d7b26cd cg.md'],
    ['function save() { rm -f "${1}.old"; mv "$1" "$1.old"; }; save notes.md'],
    ['f() { rm -f "$1"; }; for x in a.txt b.txt; do f "$x"; done', tmp],
    ['cd "$TMPDIR" && f(){ gh api "repos/$1" > "$2"; }; f a/b out.md; f c/d out2.md'],
    // #1034: a single name from basename, in a folder it knows
    ['cd $TMPDIR && for f in apps/_citadel/rail.js apps/_citadel/theme.css; do curl -s http://127.0.0.1:8573/$f > "$(basename $f)"; done'],
    ['curl -s "$URL" > "$(basename "$URL").json"', tmp],
    ['cp "$SRC" "$(basename "$SRC")"', tmp],
  ];
  for (const [command, cwd] of allowed) assert.equal(bash(command, cwd), null, command);
  const refused: [string, string?][] = [
    // the arguments decide: a live-data path, or one it can't read
    [`f(){ rm -f "$1"; }; f ${data}/state.db`],
    ['f(){ rm -f "$1"; }; f "$D"'],
    ['f(){ echo x > "$2"; }; f a "$out"', tmp],
    ['f(){ cd "$1" && rm -f state.db; }; f ~/.local/share/claude-coordinator'],
    // a function the tripwire can't see every call of is checked as before, with its arguments unknown
    ['f(){ rm -f "$1"; }; export -f f; bash -c "f /x"'],
    ['f(){ rm -f "$1"; }; g=f; $g x'],
    ['f(){ rm -f "$1"; }'],
    ['f(){ rm -f "$1"; }; f a.txt; $CMD b'],
    // a word the call leaves out, or ${1:-…}, may take a default the tripwire doesn't follow
    ['f(){ rm -rf "${1:-$HOME/.local/share/claude-coordinator}"/state.db; }; f'],
    ['f(){ rm -rf "${1:-$HOME/.local/share/claude-coordinator}"/state.db; }; f ""'],
    // each call's words are read before any is bound
    [`g(){ rm -f "$2"; }; f(){ g "$2" "$1"; }; f ${data}/state.db a.txt`, tmp],
    // a body that moves its arguments or scopes its variables is checked where it stands
    [`f(){ shift; rm -f "$1"; }; f a.txt ${data}/state.db`, tmp],
    [`f(){ set -- "$2"; rm -f "$1"; }; f a.txt b.txt`, tmp],
    [`f(){ local x="$1"; rm -f "$x"; }; f a.txt`, tmp],
    // a shell started inside the function has $1… of its own
    [`f(){ echo ${data} | xargs sh -c 'rm -rf "$1"' _; }; f a.txt`, tmp],
    [`f(){ bash -c 'rm -rf "$1"' sh "$2"; }; f a.txt ${data}`, tmp],
    // a word bash splits, globs or brace-expands moves the words after it
    [`f(){ rm -rf "$2"; }; f {a.txt,${data}} x.txt`, tmp],
    [`f(){ rm -rf "$2"; }; f ${data}/* x.txt`, tmp],
    [`D="a.txt ${data}"; f(){ rm -rf "$2"; }; f $D x.txt`, tmp],
    [`f(){ rm -rf "$2"; }; f "$E" ${data} x.txt`, tmp],
    // a definition that may not last, or calls the tripwire can't see
    [`f(){ rm -rf "$1"; }; ( f(){ :; } ); f ${data}`, tmp],
    [`f(){ rm -rf "$1"; }; true || f(){ :; }; f ${data}`, tmp],
    [`f(){ rm -rf "$1"; }; f(){ :; } & f ${data}`, tmp],
    [`f(){ :; }; if true; then f(){ rm -rf "$1"; }; fi; f ${data}`, tmp],
    [`f(){ :; }; for i in 1; do f(){ rm -rf "$1"; }; done; f ${data}`, tmp],
    ['f(){ rm -rf "$1"; }; f a.txt; . ./x.sh', tmp],
    ['f(){ rm -rf "$1"; }; f a.txt; source x.sh', tmp],
    // a command's own basename may print anything
    [`basename(){ echo ${data}/; }; cp x.db "$(basename y)state.db"`, tmp],
    // more calls than it follows
    [`f(){ rm -f "$1"; }; ${Array.from({ length: 65 }, (_, i) => `f a${i}`).join('; ')}`, tmp],
    // basename names a file in the current folder: the folder must be known, and not the live data
    ['cd "$(cat where)" && curl -s "$u" > "$(basename "$u")"'],
    [`cd ${data} && curl -s "$u" > "$(basename "$u")"`],
    // only basename: other commands' output may hold a slash
    ['curl -s "$u" > "$(dirname "$u")"', tmp],
    ['curl -s "$u" > "$(basename "$u")/x"', tmp],
    ['curl -s "$u" > "$(echo "$u")"', tmp],
    // a lone name may be . or ..: a remover or find would take the folder itself
    ['rm -rf "$(basename "$d")"', tmp],
    ['find "$(basename "$d")" -delete', tmp],
    ['rm -rf ".$(basename "$d")"', tmp],
  ];
  for (const [command, cwd] of refused) assert.ok(verdict(command, cwd), command);
});

test('env: names only pass, values stay refused, and the message says how to check one (#485)', () => {
  for (const command of ['env | cut -d= -f1', "env | cut -d '=' -f 1 | sort", "env | awk -F= '{print $1}' | grep -i node", "env | sed 's/=.*//'", 'env | cut -f1 -d=']) assert.equal(bash(command), null, command);
  for (const command of ['env', 'env | grep NAME', 'env | cut -d= -f2', 'env | cut -d= -f1-', 'env | cut -d= -f1,2', 'env | sort', 'env | sort | cut -d= -f1', "env | awk '{print}'", 'env > e.txt | cut -d= -f1', 'env; cut -d= -f1 x']) assert.ok(verdict(command), command);
  // a value with a line break would put its later lines through as names
  assert.ok(tripwire({ tool_name: 'Bash', tool_input: { command: 'env | cut -d= -f1' }, cwd: '/tmp' }, { ...cfg, env: { X: 'a\nTOKEN=s' } }));
  assert.match(bash('env | grep NAME')!, /^`env`[^.]*\. Check one variable with `\[ -n "\$NAME" \]/);
  assert.match(bash('env | grep NAME')!, /env \| cut -d= -f1/);
});

test("git: --ours and --theirs mid-merge, and any checkout in a clone under the turn's TMPDIR (#485)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-485-'));
  const c = { ...cfg, home: join(tmp, 'home/me'), data: tmp, env: { TMPDIR: join(tmp, 'projects/2/tmp/9') } };
  const wt = join(tmp, 'projects/2/tickets/9');
  const clone = join(tmp, 'projects/2/tmp/9/clone');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const sh = (cmd: string, cwd = wt) => execSync(cmd, { cwd, stdio: 'pipe', env });
  const at = (command: string, cwd = wt) => tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c, [])?.reason ?? null;
  try {
    mkdirSync(wt, { recursive: true });
    sh('git init -q -b ticket/9 && echo a > a.txt && echo b > b.txt && git add a.txt b.txt && git commit -qm a');
    sh('git checkout -qb other && echo b > a.txt && git commit -qam b && git checkout -q ticket/9 && echo c > a.txt && git commit -qam c');
    // Not mid-merge: --ours names a path as any path checkout does.
    assert.match(at('git checkout --ours a.txt') ?? '', /names a path/);
    sh('git merge other || true');
    for (const ok of ['git checkout --ours a.txt', 'git checkout --theirs -- a.txt', `git checkout --ours -- ${wt}/a.txt`]) assert.equal(at(ok), null, ok);
    // --ours on a file with no open conflict, or on a folder or glob, stays refused. A folder without it saves first
    // (#2038), and git itself stops it at the open conflict before writing anything.
    writeFileSync(join(wt, 'b.txt'), 'changed');
    for (const no of ['git checkout --ours b.txt', 'git checkout --ours -- a.txt b.txt', 'git checkout --ours -- .', "git checkout --theirs '*.txt'", 'git checkout --ours "$F"']) assert.ok(at(no), no);
    sh('git checkout -q -- b.txt');
    sh('git merge --abort');

    // A clone under the turn's TMPDIR is scratch: its checkouts can't lose anyone's work.
    mkdirSync(join(tmp, 'projects/2/tmp/9'), { recursive: true });
    sh(`git clone -q ${wt} ${clone}`);
    writeFileSync(join(clone, 'a.txt'), 'changed');
    for (const ok of [`git -C ${clone} checkout -- a.txt`, `cd ${clone} && git checkout -- a.txt`, 'cd "$TMPDIR/clone" && git checkout HEAD~1 a.txt', `git -C ${clone} checkout other`, `git -C ${clone} restore a.txt`]) assert.equal(at(ok), null, ok);
    // The worktree itself stays refused, from inside or by -C from the clone, and so does a clone outside the turn's TMPDIR
    // (a folder there saves first, #2038, so a forced one stands in).
    writeFileSync(join(wt, 'a.txt'), 'changed');
    for (const no of ['git checkout -f -- .', 'git restore -p .', 'git checkout other']) assert.ok(at(no), no);
    assert.ok(at(`git -C ${wt} checkout -f -- .`, clone));
    const other = join(tmp, 'elsewhere');
    sh(`git clone -q ${wt} ${other}`);
    writeFileSync(join(other, 'a.txt'), 'changed');
    assert.ok(at('git checkout -f -- .', other));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("file tools: the Gemini login through a Gemini turn HOME's links (#2609)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-2609-'));
  const c = { ...cfg, home: join(tmp, 'home/me'), data: join(tmp, 'data') };
  const at = (tool_name: string, tool_input: object) => tripwire({ tool_name, tool_input, cwd: worktree }, c)?.reason ?? null;
  try {
    const real = join(c.home, '.gemini/antigravity-cli');
    mkdirSync(join(real, 'conversations'), { recursive: true });
    writeFileSync(join(real, 'antigravity-oauth-token'), 'x');
    // As src/gemini-turn.ts turnHome does: the turn's .gemini is its own, its antigravity-cli a link to the person's.
    const turn = join(tmp, 'turn/gemini-home/.gemini');
    mkdirSync(turn, { recursive: true });
    symlinkSync(real, join(turn, 'antigravity-cli'));
    symlinkSync(join(real, 'antigravity-oauth-token'), join(tmp, 'renamed'));
    assert.match(at('Grep', { pattern: 'token', path: join(turn, 'antigravity-cli') }) ?? '', /would read .*antigravity-oauth-token/);
    assert.match(at('Read', { file_path: join(tmp, 'renamed') }) ?? '', /Gemini login/);
    assert.match(at('Bash', { command: `grep -R token ${turn}` }) ?? '', /Gemini login/);
    assert.match(at('Grep', { pattern: 'token', path: turn }) ?? '', /Gemini login/);
    assert.equal(at('Grep', { pattern: 'x', path: join(turn, 'antigravity-cli/conversations') }), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a search of an extra account's transcripts and memory passes; one that reaches a login stays refused (#2915)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-2915-'));
  const c = { ...cfg, home: join(tmp, 'home/me'), claudeConfig: join(tmp, 'home/me/.claude'), data: join(tmp, 'data') };
  const accounts = join(c.data, 'claude-accounts');
  const at = (tool_name: string, tool_input: object, cwd = worktree) => tripwire({ tool_name, tool_input, cwd }, c)?.reason ?? null;
  const sh = (command: string, cwd?: string) => at('Bash', { command }, cwd);
  try {
    // As on perigee: account 2 has its own projects folder, account 3's is a link to the one at home.
    const own = join(accounts, '1/2/projects');
    const shared = join(c.home, '.claude/projects');
    for (const p of [own, shared]) mkdirSync(join(p, 'x-tickets-5820/memory'), { recursive: true });
    mkdirSync(join(accounts, '1/3'), { recursive: true });
    symlinkSync(shared, join(accounts, '1/3/projects'));
    for (const login of [join(accounts, '1/2'), join(accounts, '1/3'), join(c.home, '.claude')]) writeFileSync(join(login, '.credentials.json'), 'x');

    for (const root of [own, join(accounts, '1/3/projects'), join(own, 'x-tickets-5820/memory'), join(own, 'not-there'), `${accounts}/*/*/projects`, `${accounts}/*/*/projects/*5820*`, `${accounts}/1/{2,3}/projects/*/memory`]) {
      for (const command of [`grep -rn token ${root}`, `rg token ${root}`]) assert.equal(sh(command), null, command);
      assert.equal(at('Grep', { pattern: 'token', path: root }), null, root);
    }
    assert.equal(sh(`cd ${own} && rg token`), null);

    for (const root of [accounts, join(accounts, '1'), join(accounts, '1/2'), join(accounts, '1/2/session-env'), join(accounts, 'projects'), `${accounts}/*/*`, `${accounts}/1/2/proj*`, `${accounts}/**/projects`, `${own}/..`, `${own}/x-tickets-5820/../..`, `${own}/../.credentials.json`]) {
      for (const command of [`grep -rn token ${root}`, `rg token ${root}`]) assert.ok(sh(command), command);
      assert.ok(at('Grep', { pattern: 'token', path: root }), root);
    }
    // The refusal names the folders that pass.
    const why = sh(`grep -rn token ${accounts}/1/2`) ?? '';
    assert.ok(why.includes(`\`${accounts}/*/*/projects\``), why);

    // A link in there to a login or its folder: named, matched by a glob, or as the current folder.
    symlinkSync(join(accounts, '1/2/.credentials.json'), join(own, 'link-file'));
    symlinkSync(join(accounts, '1/3'), join(own, 'link-account'));
    symlinkSync(join(c.home, '.claude'), join(own, 'link-home'));
    symlinkSync(join(c.home, '.claude/.credentials.json'), join(own, 'link-home-file'));
    for (const link of ['link-file', 'link-account', 'link-home', 'link-home-file']) {
      for (const root of [join(own, link), `${own}/${link.slice(0, -1)}?`]) for (const command of [`grep -rn token ${root}`, `rg token ${root}`]) assert.ok(sh(command), command);
      assert.ok(at('Grep', { pattern: 'token', path: join(own, link) }), link);
      assert.ok(sh('rg token', join(own, link)), `${link} as the current folder`);
    }
    // The shell may expand these to a link; the tripwire can't, so it says so (#2915's review).
    for (const glob of ['**', '**/memory', '[[:alpha:]]*']) assert.match(sh(`grep -rn token ${own}/${glob}`) ?? '', /can't expand/, glob);
    assert.equal(sh(`grep -rn token ${own}`), null, 'grep -r leaves links below its root alone');
    // A search that follows links could reach a login through one below its root.
    for (const command of [`grep -Rn token ${own}`, `rg -L token ${own}`]) assert.match(sh(command) ?? '', /follows links/, command);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('git: a checkout in a folder that is not there yet is told to make it in its own call first, not that the disk is busy (#2915)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-2915c-'));
  const c = { ...cfg, home: join(tmp, 'home/me'), data: tmp, env: { TMPDIR: join(tmp, 'projects/2/tmp/9') } };
  const wt = join(tmp, 'projects/2/tickets/9');
  try {
    mkdirSync(wt, { recursive: true });
    mkdirSync(join(tmp, 'projects/2/tmp/9'), { recursive: true });
    for (const command of ['git clone . $TMPDIR/x && git -C $TMPDIR/x checkout main -- src', 'git clone . $TMPDIR/x && git -C $TMPDIR/x checkout main src', 'git clone . $TMPDIR/x && cd $TMPDIR/x && git restore a.txt']) {
      const why = tripwire({ tool_name: 'Bash', tool_input: { command }, cwd: wt }, c, [])?.reason ?? '';
      assert.match(why, /doesn't exist yet.* in its own call first/, command);
      assert.doesNotMatch(why, /busy disk/, command);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a turn saves its own scheme's memory notes by their claude-accounts path with no card; everything around them keeps its verdict (#2989)", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tripwire-2989-')));
  const c = { ...cfg, home: join(tmp, 'home/me'), claudeConfig: join(tmp, 'home/me/.claude'), data: join(tmp, 'data') };
  const own = { ...c, env: { ...c.env, TMPDIR: join(c.data, 'projects/2/tmp/9') } };
  const cwd = join(c.data, 'projects/2/tickets/9');
  const accounts = join(c.data, 'claude-accounts');
  const sh = (command: string, project = 2) => verdict(command, cwd, { ...own, project });
  const file = (tool_name: string, file_path: string) => tripwire({ tool_name, tool_input: { file_path }, cwd }, { ...own, ask: true });
  const notes = (account: string, project: number) => memoryDir(join(accounts, account), join(c.data, `projects/${project}/repo`));
  try {
    // As on perigee: account 2 has its own projects folder, account 3's is a link to the one at home.
    mkdirSync(join(accounts, '1/3'), { recursive: true });
    mkdirSync(join(c.home, '.claude/projects'), { recursive: true });
    symlinkSync(join(c.home, '.claude/projects'), join(accounts, '1/3/projects'));
    for (const account of ['1/2', '1/3']) for (const project of [2, 3]) mkdirSync(join(notes(account, project), 'taskmaster'), { recursive: true });
    for (const account of ['1/2', '1/3']) writeFileSync(join(notes(account, 2), 'a.md'), 'x');

    for (const m of [notes('1/2', 2), notes('1/3', 2)]) {
      for (const command of [
        `echo x > ${m}/new.md`,
        `cat >> ${m}/MEMORY.md <<'E'\n- x\nE`,
        `M=${m}; printf x >> "$M/MEMORY.md" && sed -i 's/a/b/' $M/a.md`,
        `cd ${m} && echo x > new.md`,
        `echo x | tee -a ${m}/a.md`,
        `cp $TMPDIR/n.md ${m}/n.md`,
        `cp $TMPDIR/n.md ${m}/`,
        `mv $TMPDIR/n.md ${m}/n.md`,
        `mv $TMPDIR/n.md ${m}/`,
        `mv ${m}/a.md ${m}/b.md`,
        `mkdir -p ${m} && touch ${m}/n.md`,
        `echo x > ${m}/taskmaster/n.md`,
        `echo x > $TMPDIR/new.md && mv -f $TMPDIR/new.md "${m}/new.md"`,
        `sed -i -e '/old/d' -e '3s|a w |b e |g; $a - [New](new.md) went in' ${m}/a.md`,
        `sed -i '/old/a\\- [New](new.md)' ${m}/MEMORY.md`,
        `mv -v ${m}/a.md ${m}/taskmaster/`,
        `for f in a b; do echo x > ${m}/$f.md; done`,
      ])
        assert.equal(sh(command), null, command);
      for (const tool of ['Write', 'Edit']) assert.equal(file(tool, `${m}/a.md`), null, tool);

      // Taking the folder, a folder in it or a note away, and every other command on a note still ask.
      for (const command of [
        `rm -rf ${m}`,
        `rm -rf ${m}/*`,
        `rm ${m}/a.md`,
        `mv ${m} $TMPDIR/`,
        `mv ${m} $TMPDIR/x -v`,
        `mv -t $TMPDIR ${m}`,
        `mv --target-directory=$TMPDIR ${m}`,
        `mv {${m},$TMPDIR/x}`,
        `mv ${m}/taskmaster $TMPDIR/`,
        `find ${m} -delete`,
        `ln -s ${accounts}/1/2/settings.json ${m}/l.md`,
        `truncate -s0 ${m}/a.md`,
        `sed -i s/a/b/ ${m}/*.md`,
        // Forms that link, take the folder with them, or reach a second file (#2989's reviews).
        `cp -s ${accounts}/1/2/settings.json ${m}/l.md`,
        `cp -l ${c.data}/state.db ${m}/l.md`,
        `cp -r $TMPDIR/d ${m}/`,
        `cp -vt ${accounts}/1/2 ${m}/a.md`,
        `cp {-t,${accounts}/1/2} ${m}/a.md`,
        `echo ${accounts}/1/2/settings.json | xargs cp ${m}/a.md`,
        `mv --exchange -T $TMPDIR/e ${m}`,
        `mv -bT $TMPDIR/e ${m}`,
        `F=-t; mv $F $TMPDIR ${m}`,
        `F="${m}/ $TMPDIR/x"; mv $F`,
        `F="${m}/a.md ${accounts}/1/2/settings.json"; sed -i s/a/b/ $F`,
        `shopt -s extglob; mv ${m}/!(x) $TMPDIR/`,
        `shopt -s extglob; mv ${m}/+(x) $TMPDIR/`,
        `sed -i 'w ${c.data}/state.db' ${m}/a.md`,
        `sed -i 's/a/b/w ${c.data}/state.db' ${m}/a.md`,
        `sed -i 's/a/id/e' ${m}/a.md`,
        `sed -i -es/a/b/ ${accounts}/1/2/settings.json ${m}/a.md`,
        `cp $(cat x) ${m}/a.md`,
        `mv ${m}/a.md $TMPDIR/`,
        `mv ${m}/a.md /dev/null`,
        `mv ${m}/a.md ${m}/MEMORY.md $TMPDIR/ -v`,
        `for d in ${m} $TMPDIR; do mv ${m}/a.md $d; done`,
        `mv $TMPDIR/*.md ${m}/`,
        `sed -i '${'a;'.repeat(200)}\\' ${m}/a.md`,
      ])
        assert.equal(sh(command)?.ask, true, command);
      // Another scheme's notes, and another scheme's turn on these.
      assert.equal(sh(`echo x > ${m}/new.md`, 3)?.ask, true);
      assert.equal(sh(`git -C ${m} commit -m x`)?.ask, false);
    }
    const m = notes('1/2', 2);
    const outside = [
      notes('1/2', 3) + '/a.md',
      notes('1/3', 3) + '/a.md',
      `${m}/../s.jsonl`,
      `${m}/../../${basename(dirname(notes('1/2', 3)))}/memory/a.md`,
      `${dirname(m)}/s.jsonl`,
      `${dirname(m)}/memory-x/a.md`,
      `${accounts}/1/2/settings.json`,
      `${accounts}/1/projects/${basename(dirname(m))}/memory/a.md`,
      `${accounts}/*/*/projects/${basename(dirname(m))}/memory/a.md`,
    ];
    const asks = (p: string) => {
      for (const command of [`echo x > ${p}`, `P=${p}; echo x >> $P`, `sed -i s/a/b/ ${p}`, `cp $TMPDIR/n ${p}`, `mv $TMPDIR/n ${p}`]) assert.equal(sh(command)?.ask, true, command);
      assert.equal(file('Write', p)?.ask, false, p);
    };
    outside.forEach(asks);
    // A link in the folder could carry a write out, also when only the folder is named (cp follows it) or `..` steps past it: to a file, to nothing yet, to a folder, or a second hard link.
    const settings = join(accounts, '1/2/settings.json');
    mkdirSync(join(accounts, '1/2/session-env/deep'), { recursive: true });
    writeFileSync(settings, '{}');
    const link = join(m, 'link.md');
    for (const make of [() => symlinkSync(settings, link), () => symlinkSync(join(accounts, '1/2/not-yet'), link), () => symlinkSync(join(accounts, '1/2/session-env/deep'), link), () => linkSync(settings, link)]) {
      make();
      for (const p of [link, `${link}/x`, `${link}/../x`]) asks(p);
      for (const command of [`cp $TMPDIR/link.md ${m}/`, `cd ${link} && echo x > ../x`, `cd -P ${link}/.. && echo x > x`]) assert.equal(sh(command)?.ask, true, command);
      unlinkSync(link);
    }
    // mv brings a link in as it is, for the rest of the command to write through.
    mkdirSync(own.env.TMPDIR, { recursive: true });
    symlinkSync(settings, join(own.env.TMPDIR, 'link.md'));
    assert.equal(sh(`mv $TMPDIR/link.md ${m}/new.md && echo x > ${m}/new.md`)?.ask, true);
    // The folder itself a link to another scheme's.
    symlinkSync(dirname(notes('1/2', 3)), dirname(notes('1/2', 4)));
    assert.equal(sh(`echo x > ${notes('1/2', 4)}/a.md`, 4)?.ask, true);
    assert.equal(sh(`mkdir -p ${notes('1/2', 5)} && echo x > ${notes('1/2', 5)}/a.md`, 5), null, 'the first note of a scheme with no folder yet');
    assert.equal(sh(`echo x > ${accounts}/1/2/.credentials.json`)?.ask, false);
    assert.equal(sh(`cp ${m}/a.md ${c.data}/state.db`)?.ask, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("git clean: only a dry run passes, except in a clone under the turn's TMPDIR (#2063)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-2063-'));
  const c = { ...cfg, home: join(tmp, 'home/me'), data: tmp, env: { TMPDIR: join(tmp, 'projects/2/tmp/9') } };
  const wt = join(tmp, 'projects/2/tickets/9');
  const clone = join(tmp, 'projects/2/tmp/9/clone');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const sh = (cmd: string, cwd = wt) => execSync(cmd, { cwd, stdio: 'pipe', env });
  const at = (command: string, cwd = wt) => tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c, [])?.reason ?? null;
  try {
    mkdirSync(wt, { recursive: true });
    sh('git init -q -b ticket/9 && echo a > a.txt && git add a.txt && git commit -qm a && echo work > new.txt');
    // In a worktree, every spelling that deletes is refused, ignored-only (-X) too: no minion was found using it (#2063).
    for (const no of [
      'git clean -fd',
      'git clean -fdx',
      'git clean -qfdx',
      'git clean -f',
      'git clean --force -d',
      'git clean -d -f',
      'git clean -fX',
      'git clean -ffdx -e .big',
      'git clean -fenew -d',
      'git clean -i',
      'git clean -d',
      `git -C ${wt} clean -fd`,
      'git -c clean.requireForce=false clean -d',
      'git clean -fd -- -n',
      // The last of -n, --dry-run and --no-dry-run decides, abbreviated as git takes them; a word it can't read could be either.
      'git clean -n -fd --no-dry-run',
      'git clean -nfd --no-dry',
      'git clean -n "$X" -fd',
      'git clean -h',
    ]) {
      assert.match(at(no) ?? '', /git clean .*is blocked: it deletes untracked files.*git clean -n.*`rm`/, no);
    }
    // A folder it can't follow is refused on the words alone.
    assert.ok(at('cd "$D" && git clean -fd'));
    // A dry run passes, in any spelling.
    for (const ok of ['git clean -n', 'git clean -nd', 'git clean -fdn', 'git clean -fdxn', 'git clean --dry-run -fdx', 'git clean --dry -fd', 'git clean -fd --no-dry-run -n', 'git clean -fd -e x -n', 'git clean -ne .big -fdx']) assert.equal(at(ok), null, ok);
    // -e and --exclude take their pattern: the n in "-e n" or "-enew" is a pattern, not a dry run.
    for (const no of ['git clean -fd -e n', 'git clean -fd --exclude -n', 'git clean -fd --excl -n', 'git clean -fdenew']) assert.ok(at(no), no);
    // A clone under the turn's TMPDIR is scratch: it cleans freely, from inside or by -C; the worktree by -C from it stays refused.
    mkdirSync(join(tmp, 'projects/2/tmp/9'), { recursive: true });
    sh(`git clone -q ${wt} ${clone}`);
    for (const ok of [`git -C ${clone} clean -fdx`, 'cd "$TMPDIR/clone" && git clean -qfd', `cd ${clone} && git clean -fX`]) assert.equal(at(ok), null, ok);
    assert.ok(at(`git -C ${wt} clean -fd`, clone));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('systemd-run is a wrapper: the command it runs is checked past its options (#513)', () => {
  const db = '~/.local/share/claude-coordinator/state.db';
  for (const command of [
    `systemd-run --user rm -f ${db}`,
    `systemd-run --user --unit=x rm -f ${db}`,
    `systemd-run --user -p X=1 -- rm -f ${db}`,
    `systemd-run --user --unit x --description 'clean up' -G rm -f ${db}`,
    `systemd-run --user -E A=1 --on-active 5 -qu x rm -f ${db}`,
    `systemd-run --user -P timeout 5 rm -f ${db}`,
    `systemd-run --user --uni x --desc y rm -f ${db}`,
    'systemd-run --user --unit=x pkill node',
    'systemd-run --user -u x cat ~/.ssh/id_ed25519',
    // A listing piped into a kill it runs; xargs's own -p is not systemd-run's.
    'ss -ltnp | grep x | systemd-run --user --unit x -P xargs kill',
    "ss -ltnp | grep 8573 | awk '{print}' | systemd-run --user -P xargs -p kill",
  ])
    assert.ok(verdict(command), command);
  for (const command of ['systemd-run --user --unit=x sleep 5', 'systemd-run --user --unit x -p MemoryMax=1G --collect sleep 5', 'systemd-run --user -P --wait -- ls /tmp']) assert.equal(bash(command), null, command);
});

test('systemd-run --setenv counts for server.ts, a grep pattern is not a path, and the refusals name citadel-dev-copy (#485)', () => {
  for (const command of ['systemd-run --user --setenv=DATA_DIR=/tmp/d --setenv=PORT=19999 node server.ts', 'systemd-run --user -E DATA_DIR=/tmp/d -E PORT=19999 --unit=dev node server.ts', 'systemd-run --user --setenv DATA_DIR=/tmp/d --setenv PORT=19999 node server.ts']) assert.equal(bash(command), null, command);
  for (const command of ['systemd-run --user --setenv=PORT=19999 node server.ts', 'systemd-run --user node server.ts', 'systemd-run --user --setenv=DATA_DIR=/tmp/d -- node server.ts --setenv=PORT=1']) assert.ok(verdict(command), command);
  // #827, #825, #366: a pattern grep searches for, never a file it reads
  for (const command of ["podman images --format '{{.Repository}}:{{.Tag}} {{.Size}}' | grep citadel-claude | head -3", "podman ps -a --format '{{.Names}} {{.Status}}' 2>&1 | grep citadel-claude", 'grep -rn citadel-claude src/']) assert.equal(bash(command), null, command);
  for (const command of ['podman inspect citadel-claude-1', 'cat ~/.config/citadel-claude/settings.json', 'grep -f ~/.config/citadel-claude/x src']) assert.ok(verdict(command), command);
  assert.match(bash('node server.ts')!, /citadel-dev-copy start/);
  assert.match(bash('pkill -f server.ts')!, /citadel-dev-copy/);
});

test('the six folders turns no longer deny by Read rule stay refused here, for every way to read them (#485)', () => {
  // Claude Code's folder-wide Read(…/**) deny rules refused any Bash read after a cd it couldn't resolve, so turn-launch dropped them: this is their guard now.
  const t = (tool_name: string, tool_input: object) => tripwire({ tool_name, tool_input, cwd: worktree }, cfg)?.reason ?? null;
  const dirs = [`${home}/.ssh`, `${home}/.config/claude-coordinator`, `${home}/.config/citadel-claude`, `${home}/.local/share/containers/storage`, '/run/user/1000/podman', '/run/user/1000/containers'];
  for (const d of dirs) {
    const f = `${d}/id_ed25519`;
    for (const [tool, input] of [
      ['Read', { file_path: f }],
      ['Grep', { pattern: 'x', path: d }],
      ['Grep', { pattern: 'x', path: f }],
      ['Glob', { pattern: '*', path: d }],
      ['Glob', { pattern: `${d}/**` }],
    ] as const)
      assert.ok(t(tool, input), `${tool} ${JSON.stringify(input)}`);
    for (const command of [`cat ${f}`, `grep -r x ${d}`, `head ${f}`, `cd ${d} && cat id_ed25519`]) assert.ok(bash(command), command);
  }
});

test("a Taskmaster's recursive search passes when no .env sits below its root, and is refused when one does or the walk runs out (#1030)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-env-'));
  try {
    const d = join(tmp, 'data');
    const repo = join(d, 'projects/3/repo');
    for (const dir of ['src/lib', 'app', 'web/node_modules/pkg', 'web/src', 'tool/.git/objects/ab', 'kit/.git']) mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, 'src/lib/a.ts'), 'SECRET');
    writeFileSync(join(repo, 'app/.env.local'), 'SECRET=x');
    writeFileSync(join(repo, 'tool/.git/objects/ab/.env'), 'x');
    writeFileSync(join(repo, 'kit/.git/.env'), 'x');
    const c: TripwireConfig = { ...cfg, home: tmp, data: d, checkout: join(tmp, 'live'), envFiles: [d] };
    const run = (command: string) => tripwire({ tool_name: 'Bash', tool_input: { command, description: 'read another scheme' }, cwd: join(d, 'projects/2/coordinator') }, c)?.reason ?? null;
    const grepTool = (path: string) => tripwire({ tool_name: 'Grep', tool_input: { pattern: 'SECRET', path }, cwd: d }, c)?.reason ?? null;
    for (const cmd of [`grep -rn SECRET ${repo}/src`, `grep -rn SECRET --exclude='.env*' ${repo}`, `rg --hidden SECRET ${repo}/src`, `cd ${repo}/src && grep -r SECRET .`, `grep -rn SECRET ${repo}/src ${repo}/web`]) assert.equal(run(cmd), null, cmd);
    assert.equal(grepTool(join(repo, 'src')), null);
    assert.equal(run(`grep -rn SECRET ${repo}/tool`), null, "git's object store holds files named by hash, so it is skipped");
    assert.match(run(`grep -rn SECRET ${repo}/kit`) ?? '', /kit\/\.git\/\.env/, 'the rest of .git is walked: GNU grep searches it');
    // Only options grep reads as options count: a pattern that looks like one excludes nothing.
    assert.match(run(`grep -rn -e --exclude-dir=app -e SECRET ${repo}/app`) ?? '', /\.env\.local/);
    // Archives: the walk can't see inside them.
    assert.match(run(`grep -rn --decompress SECRET ${repo}/src`) ?? '', /archives it would open/);
    assert.match(run(`grep -rzn SECRET ${repo}/src`) ?? '', /archives it would open/);
    for (const cmd of [`grep -rn SECRET ${repo}`, `grep -rn SECRET ${repo}/app`, `grep -rn SECRET ${d}/projects`, `rg -uu SECRET ${repo}`, `grep -rn SECRET ${repo}/src ${repo}/app`]) assert.match(run(cmd) ?? '', /could print \.env files \(.*\.env(\.local)?\)/, cmd);
    assert.match(grepTool(join(repo, 'app')) ?? '', /\.env\.local/);
    // grep -r searches node_modules, so the walk does too, unless the search leaves it out.
    writeFileSync(join(repo, 'web/node_modules/pkg/.env'), 'SECRET=x');
    assert.match(run(`grep -rn SECRET ${repo}/web`) ?? '', /node_modules\/pkg\/\.env/);
    assert.equal(run(`grep -rn SECRET --exclude-dir=node_modules ${repo}/web`), null);
    assert.equal(run(`grep -rn SECRET --exclude-dir 'node_*' ${repo}/web`), null);
    // A glob the walk can't settle refuses: the shell may expand it to a folder with a .env.
    // A glob is expanded against the disk (#1729): app matches a*, so both forms refuse on its .env (a quoted one is checked as if expanded).
    assert.match(run(`grep -rn SECRET ${repo}/a*`) ?? '', /app\/\.env\.local/);
    assert.match(run(`grep -rn SECRET '${repo}/a*'`) ?? '', /app\/\.env\.local/);
    // A folder it can't read refuses rather than passes.
    mkdirSync(join(repo, 'src/locked'));
    chmodSync(join(repo, 'src/locked'), 0o000);
    try {
      if (process.getuid?.() !== 0) assert.match(run(`grep -rn SECRET ${repo}/src`) ?? '', /could not read/);
    } finally {
      chmodSync(join(repo, 'src/locked'), 0o755);
    }
    // A search that follows symlinks can't be walked safely, so a link below it refuses (a pnpm workspace link in node_modules too); plain -r doesn't follow them.
    symlinkSync(join(repo, 'app'), join(repo, 'src/linked'));
    assert.equal(run(`grep -rn SECRET ${repo}/src`), null);
    assert.match(run(`grep -Rn SECRET ${repo}/src`) ?? '', /symlink it would follow/);
    assert.match(run(`rg -L --hidden SECRET ${repo}/src`) ?? '', /symlink it would follow/);
    for (const cmd of [`grep -rnS SECRET ${repo}/src`, `grep -rn --deref SECRET ${repo}/src`, `grep -rn --dereference-files SECRET ${repo}/src`]) assert.match(run(cmd) ?? '', /symlink it would follow/, cmd);
    symlinkSync(join(repo, 'app'), join(repo, 'web/node_modules/app'));
    assert.match(run(`grep -Rn SECRET --exclude='.env' ${repo}/web`) ?? '', /\.env/);
    // A link to a .env file counts as the file, followed or not.
    mkdirSync(join(repo, 'cfgs'));
    symlinkSync(join(repo, 'app/.env.local'), join(repo, 'cfgs/cfg'));
    assert.match(run(`grep -rn SECRET ${repo}/cfgs`) ?? '', /a link to .*app\/\.env\.local/);
    // The walk stops at its bound, across every root of one search, and counts the search as unsafe.
    const src = join(repo, 'src');
    assert.equal(envBelow([src], c, false), null);
    assert.match(envBelow([src], c, false, [], 1) ?? '', /more than 1 files/);
    for (let i = 0; i < 5; i++) writeFileSync(join(src, `f${i}.ts`), '');
    assert.equal(envBelow([src], c, false, [], 9), null);
    assert.match(envBelow([src, src], c, false, [], 9) ?? '', /more than 9/, 'one budget for the whole search');
    assert.equal(envBelow([join(tmp, 'elsewhere')], c, false, [], 1), null, 'outside the closed folders nothing is walked');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a search refused for the credentials below its root names the folders to search instead, and those pass (#1718)', () => {
  const instead = (command: string, c = cfg) => {
    const why = bash(command, worktree, c) ?? '';
    assert.match(why, /would read/, command);
    const named = [...why.matchAll(/`(\/[^`]+)`/g)].map((m) => m[1]);
    assert.ok(named.length, `${command}: names no folder in ${why}`);
    // A Taskmaster's turn also closes .env files: the refusal names how to leave them out, and that search passes.
    const flag = c.envFiles ? (assert.match(why, /--exclude='\.env\*'/), "--exclude='.env*' ") : '';
    for (const p of named) assert.equal(bash(`grep -rn ${flag}token ${p}`, worktree, c), null, `${command}: the folder it names, ${p}, is refused too`);
    return named;
  };
  for (const command of [`grep -rn token ${data}`, `cd ${data} && grep -rn token .`, 'grep -rn token ~/.local/share', 'grep -rn token ~', `rg token ${data}`]) {
    for (const c of [cfg, { ...cfg, envFiles: [data] }]) {
      const named = instead(command, c);
      assert.ok(named.includes(`${data}/projects/2/repo`) && named.includes(`${data}/projects/2/shared/project`), `${command}: ${named}`);
    }
  }
  assert.doesNotMatch(bash(`grep -rn token ${data}`) ?? '', /\.env/, "a minion's turn never closes .env files (#656), so its refusal leaves them out");
  assert.ok(instead('grep -rn token ~/.claude').includes(`${home}/.claude/projects`));
  assert.ok(instead('grep -rn token ~/.claude-3').includes(`${home}/.claude-3/projects`));
  const grepTool = tripwire({ tool_name: 'Grep', tool_input: { pattern: 'token', path: data }, cwd: worktree }, cfg)?.reason ?? '';
  assert.match(grepTool, new RegExp(`would read .*\`${data}/projects/2/repo\``));
});

test("a Taskmaster's search of a glob root expands it and checks each match, refusing on a .env, an unreadable folder or a fan-out past the budget (#1729)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-envglob-'));
  try {
    const d = join(tmp, 'data');
    for (const n of [2, 6, 12]) mkdirSync(join(d, `projects/${n}/repo/src/lib`), { recursive: true }), mkdirSync(join(d, `projects/${n}/repo/tools`), { recursive: true });
    for (const n of [2, 6, 12]) writeFileSync(join(d, `projects/${n}/repo/tools/land.sh`), 'x'), writeFileSync(join(d, `projects/${n}/repo/src/a.ts`), 'x');
    writeFileSync(join(d, 'projects/12/repo/.env'), 'SECRET=x');
    const c: TripwireConfig = { ...cfg, home: tmp, data: d, checkout: join(tmp, 'live'), envFiles: [d] };
    const run = (command: string, cwd = join(d, 'projects/2/coordinator')) => tripwire({ tool_name: 'Bash', tool_input: { command, description: 'read the schemes' }, cwd }, c)?.reason ?? null;
    // No .env below any match: passes, the brief's roots included.
    for (const cmd of [`grep -rn X ${d}/projects/2/repo/src/*.ts`, `grep -rn X ${d}/projects/*/repo/tools/land.sh`, `grep -rn X '${d}/projects/*/repo/src'`, `grep -rn X ${d}/projects/[26]/repo`, `grep -rn X ${d}/projects/?/repo/tools`, `grep -rn X ${d}/nothing/*/here`]) assert.equal(run(cmd), null, cmd);
    assert.equal(run('grep -rn X projects/*/repo/tools/land.sh', d), null, 'relative to the folder the turn is in');
    // A match with a .env, or a .env the glob itself matches (dotfiles count), refuses.
    for (const cmd of [`grep -rn X ${d}/projects/*/repo`, `grep -rn X ${d}/projects/12/repo/*`, `grep -rn X ${d}/projects/1?/repo`, `grep -rn X ${d}/projects/*/repo/.e*`]) assert.match(run(cmd) ?? '', /projects\/12\/repo\/\.env/, cmd);
    // A glob before the closed folder (here only one repo is closed) is expanded and walked.
    const one: TripwireConfig = { ...c, envFiles: [join(d, 'projects/12/repo')] };
    assert.match(tripwire({ tool_name: 'Bash', tool_input: { command: `grep -rn X ${d}/projects/*/repo`, description: 'x' }, cwd: d }, one)?.reason ?? '', /projects\/12\/repo\/\.env/);
    assert.equal(envBelow([`${d}/projects/*/repo/tools`], one, false), null);
    // A glob that reaches a closed folder through a symlink is checked at the link's real place.
    mkdirSync(join(tmp, 'links'));
    symlinkSync(join(d, 'projects/12/repo'), join(tmp, 'links/r12'));
    assert.match(envBelow([`${tmp}/links/r*`], c, false) ?? '', /\.env/);
    // A quoted 'app[1]' is the folder grep opens, which its own pattern doesn't match; a match that's a link to a .env counts as the .env.
    mkdirSync(join(d, 'projects/2/repo/app[1]'));
    writeFileSync(join(d, 'projects/2/repo/app[1]/.env'), 'x');
    assert.match(run(`grep -rn X '${d}/projects/2/repo/app[1]'`) ?? '', /app\[1\]\/\.env/);
    rmSync(join(d, 'projects/2/repo/app[1]'), { recursive: true });
    symlinkSync(join(d, 'projects/12/repo/.env'), join(d, 'projects/2/repo/cfg'));
    assert.match(run(`grep -rn X ${d}/projects/2/repo/c*`) ?? '', /projects\/12\/repo\/\.env/);
    rmSync(join(d, 'projects/2/repo/cfg'));
    // A folder far from the closed ones that can't be listed matches nothing for the shell either, so it passes.
    mkdirSync(join(tmp, 'shut'), { mode: 0o000 });
    try {
      assert.equal(envBelow([`${tmp}/shut/*/x`], c, false), null);
    } finally {
      chmodSync(join(tmp, 'shut'), 0o755);
    }
    // zsh's ** and qualifiers, and POSIX classes: the expansion stops there and the folder above is walked whole.
    for (const g of [`${d}/projects/**/src`, `${d}/projects/1*/**/*.ts`, `${d}/projects/*(/)`, `${d}/projects/[[:digit:]]*/repo`]) assert.match(envBelow([g], c, false) ?? '', /projects\/12\/repo\/\.env/, g);
    assert.equal(envBelow([`${d}/projects/2/**/*.ts`], c, false), null);
    // Every entry the expansion reads counts against the walk's one budget.
    for (let i = 0; i < 30; i++) mkdirSync(join(d, `projects/2/repo/src/lib/d${i}`));
    assert.equal(envBelow([`${d}/projects/2/repo/src/lib/*/x.ts`], c, false, [], 40), null);
    assert.match(envBelow([`${d}/projects/2/repo/src/lib/*/x.ts`], c, false, [], 20) ?? '', /more than 20 files/);
    assert.match(envBelow([`${d}/projects/2/repo/src/lib/*/x.ts`, `${d}/projects/2/repo/src/lib/d*`], c, false, [], 40) ?? '', /more than 40 files/, 'one budget for expanding and walking every root');
    // A folder on the glob's way that can't be read refuses.
    chmodSync(join(d, 'projects/6/repo'), 0o000);
    try {
      if (process.getuid?.() !== 0) assert.match(envBelow([`${d}/projects/6/repo/*/x`], c, false) ?? '', /could not read/);
    } finally {
      chmodSync(join(d, 'projects/6/repo'), 0o755);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('the path-in-a-variable and piped-SQL refusals name a command that passes (#1030)', () => {
  const blind = bash('rm -rf $DIR/build') ?? '';
  // #2695: the hint is the brief's rewrite, and the command it names passes.
  assert.match(blind, /bind it first in this same command: `f=\$TMPDIR\/x`/);
  assert.equal(bash('f=$TMPDIR/x; rm -rf "$f"'), null);
  assert.doesNotMatch(blind, /VACUUM INTO/, 'the database-copy advice is only for a copy or a sqlite3 call');
  assert.match(bash('cp $DB $OUT/') ?? '', /VACUUM INTO/);
  assert.equal(bash(`d=${worktree}/x; rm -rf "$d/out"`), null);
  const piped = bash(`sqlite3 -readonly ${data}/coordinator.db <<'SQL'\nselect 1;\nSQL`) ?? '';
  assert.match(piped, /Pass it as an argument/);
  assert.equal(bash(`sqlite3 -readonly ${data}/coordinator.db "select 1; select 2"`), null);
});

test('every way to print the whole environment is refused like env; one named harmless variable passes (#1317 T1)', () => {
  for (const command of [
    'export',
    'export -p',
    'export -p | grep -i token',
    'declare',
    'declare -p',
    'declare -x',
    'declare -px',
    'typeset',
    'typeset -x',
    'typeset -p',
    'local',
    'set',
    'set | grep TOKEN',
    'set -e; set',
    'bash -c "export -p"',
    'declare -p GH_TOKEN',
    'typeset -p CITADEL_SECRET_X',
    'typeset GITHUB_TOKEN',
    'declare -p $V',
    "typeset -m '*'",
  ]) {
    const v = verdict(command);
    assert.ok(v, command);
    assert.equal(v.ask, false, `${command}: a hard block`);
    assert.match(v.reason, /cut -d= -f1/, `${command}: says how to list names`);
  }
  for (const command of [
    'declare -p PATH',
    'typeset -p HOME',
    'export PATH',
    'export FOO=1 BAR=2',
    'declare -x FOO=1',
    'declare -f',
    'declare -F',
    'typeset -f my_fn',
    'local x=1',
    'local x',
    'set -e',
    'set -euo pipefail',
    'set -o',
    'set -- a b',
    'set +x',
    'f() { local -; set -e; }',
    'declare "$k=$v"',
    'declare -p "$k=$v"',
    'export -p PATH',
  ])
    assert.equal(bash(command), null, command);
});

test('citadel-heavy and setsid are wrappers: the command they run is checked (#1317 T4)', () => {
  const db = `${data}/coordinator.db`;
  for (const command of [
    `citadel-heavy --here rm -f ${db}`,
    `citadel-heavy rm -f ${db}`,
    `setsid rm -f ${db}`,
    `setsid -f -w rm -f ${db}`,
    'setsid pkill node',
    'citadel-heavy --here env',
    'setsid env',
    'setsid node server.ts',
    'citadel-heavy --here node server.ts',
    'heavy-unit --what dev node server.ts',
    `citadel-job --minutes 30 rm -f ${db}`,
    'citadel-job node server.ts',
    `tools/heavy-unit --exec rm -f ${db}`,
    'ss -ltnp | grep 8080 | grep -o "pid=[0-9]*" | cut -d= -f2 | setsid xargs kill',
  ])
    assert.ok(verdict(command), command);
  for (const command of ['citadel-heavy cargo test --workspace', 'citadel-heavy --here npm test', 'setsid -f sleep 5', 'citadel-heavy env FOO=1 cargo test', 'setsid env DATA_DIR=/tmp/d PORT=19998 node server.ts']) assert.equal(bash(command), null, command);
});

test('server.ts is only refused when node (or a launcher) runs it, not when a search names node (#1317 T2)', () => {
  for (const command of ['grep -n node src/server.ts', 'rg node server.ts', 'git log -S node -- src/server.ts', 'grep -rn "tsx" server.ts', 'cat node server.ts']) assert.equal(bash(command), null, command);
  for (const command of [
    'node server.ts',
    'nohup node server.ts &',
    'time node server.ts',
    'npx tsx server.ts',
    'npm exec -- tsx server.ts',
    'pnpm exec node server.ts',
    'bunx tsx server.ts',
    'mise exec -- node server.ts',
    'xargs node server.ts',
    '/usr/bin/node src/server.ts',
    'taskset -c 0 node server.ts',
    'strace -f node server.ts',
    'tools/heavy-unit node server.ts',
  ])
    assert.ok(verdict(command), command);
});

test('a push to heads/main is refused like refs/heads/main: git completes it (#1317 T3)', () => {
  for (const command of ['git push origin heads/main', 'git push origin ticket/9:heads/main', 'git push origin HEAD:heads/master']) assert.ok(verdict(command), command);
  assert.equal(bash('git push origin ticket/9:heads-up'), null);
});

test("a dirty file checked out or restored: its diff is saved under the turn's TMPDIR, then the call runs (#1716)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-1716-'));
  const turnTmp = join(tmp, 'projects/2/tmp/9');
  const c = { ...cfg, home: join(tmp, 'home/me'), data: tmp, env: { TMPDIR: turnTmp } };
  const wt = join(tmp, 'projects/2/tickets/9');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const sh = (cmd: string, cwd = wt) => execSync(cmd, { cwd, stdio: 'pipe', env }).toString();
  const run = (command: string, cwd = wt, ask = false) => tripwireResult(JSON.stringify({ tool_name: 'Bash', tool_input: { command, description: WHY }, cwd }), JSON.stringify({ ...c, ask }));
  // With a saves list, as the hook runs it: a refusal here isn't just saving being off.
  const at = (command: string, cwd = wt) => tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c, [])?.reason ?? null;
  /** The note's patches (staged, then unstaged), after checking the call was let through with them. */
  const notePatches = (note: string) => [...note.matchAll(/apply (?:--index )?(\S+\.patch)/g)].map((m) => m[1]);
  const savedAll = (command: string, cwd = wt) => {
    const r = run(command, cwd);
    assert.equal(r.code, undefined, `${command}: ${r.stderr}`);
    const note: string = JSON.parse(r.stdout ?? '{}').hookSpecificOutput?.additionalContext ?? '';
    const found = notePatches(note);
    assert.ok(found.length && found.every((f) => f.startsWith(`${turnTmp}/`)), `${command}: the note names patches in TMPDIR: ${note}`);
    return found;
  };
  const saved = (command: string, cwd = wt) => savedAll(command, cwd)[0];
  const patches = () => readdirSync(join(turnTmp, 'tripwire-saves')).length;
  try {
    mkdirSync(join(wt, 'sub'), { recursive: true });
    mkdirSync(turnTmp, { recursive: true });
    sh('git init -q -b ticket/9 && echo a > a.txt && echo b > b.txt && echo c > sub/c.txt && git add . && git commit -qm a && git branch other');

    // The habit the digest counted: put back a file you edited. The patch holds the edit, and puts it back.
    writeFileSync(join(wt, 'a.txt'), 'mine\n');
    const patch = saved('git checkout -- a.txt');
    // Turns run it through the one hook runner: the note reaches the turn from there too.
    const { hookRun } = await import('../src/hook-run.ts');
    const merged = await hookRun(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git checkout -- a.txt', description: WHY }, cwd: wt }), { tripwire: c, wording: {}, schemeRefs: {} });
    assert.equal(merged.code, undefined);
    assert.match(JSON.parse(merged.stdout ?? '{}').hookSpecificOutput?.additionalContext ?? '', /Saved the uncommitted changes of a\.txt/);
    assert.match(readFileSync(patch, 'utf8'), /^\+mine$/m);
    sh('git checkout -- a.txt');
    sh(`git apply ${patch}`);
    assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'mine\n');

    // Every single-file form, from HEAD or the index, saves first.
    for (const ok of [
      'git checkout HEAD -- a.txt',
      'git checkout a.txt',
      'git checkout HEAD a.txt',
      'git checkout -q -- a.txt b.txt',
      'git restore a.txt',
      'git restore -- a.txt',
      'git restore --staged --worktree a.txt',
      'git restore --source=HEAD a.txt',
      `git -C ${wt} checkout -- a.txt`,
      'bash -c "git checkout -- a.txt"',
      'git checkout -- a.txt || git show HEAD:./a.txt > a.txt',
    ])
      saved(ok);
    // The single-file forms retro logs counted as refused (-q, a path with dots and folders) save and pass, clean or dirty.
    mkdirSync(join(wt, '.github/workflows'), { recursive: true });
    writeFileSync(join(wt, '.github/workflows/f.yml'), 'w\n');
    sh('git add .github && git commit -qm w');
    writeFileSync(join(wt, '.github/workflows/f.yml'), 'mine\n');
    saved('git checkout -q -- .github/workflows/f.yml');
    for (const ok of ['git checkout -q -- sub sub/c.txt', 'git checkout -- sub .github']) assert.equal(at(ok), null, ok);
    for (const ok of ['git checkout -q -- a.txt', 'git checkout -q -- b.txt']) assert.equal(at(ok), null, ok);
    // A refusal says which reason applied.
    assert.match(at('git checkout -- "$F"') ?? '', /can't tell what \$F holds/);
    assert.match(at('git checkout -- "*.txt"') ?? '', /`\*\.txt` is a pattern/);
    assert.match(at('git checkout -- {a,b}.txt') ?? '', /a pattern, a brace list/);
    assert.match(at('git checkout nosuchref -- a.txt') ?? '', /`nosuchref` is not a commit/);
    assert.match(at('git checkout "$R" -- a.txt') ?? '', /can't tell which commit/);
    assert.match(at('git checkout -- a.txt', mkdtempSync('/tmp/tw-norepo-')) ?? '', /git failed or did not answer .* run the same command again/);
    writeFileSync(join(wt, 'sub/c.txt'), 'mine\n');
    assert.match(readFileSync(saved('git checkout -- c.txt', join(wt, 'sub')), 'utf8'), /^\+mine$/m);

    // From HEAD, staged edits go too: a staged patch, then an unstaged one, which put both back as they were.
    sh('git add a.txt');
    writeFileSync(join(wt, 'a.txt'), 'mine again\n');
    const [staged, unstaged] = savedAll('git checkout HEAD -- a.txt');
    assert.match(readFileSync(staged, 'utf8'), /^-a\n\+mine$/m);
    assert.match(readFileSync(unstaged, 'utf8'), /^-mine\n\+mine again$/m);
    sh('git checkout HEAD -- a.txt');
    sh(`git apply --index ${staged} && git apply ${unstaged}`);
    assert.equal(sh('git diff --cached --name-only'), 'a.txt\n');
    assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'mine again\n');
    // From the index, only the unstaged part goes.
    assert.deepEqual(
      savedAll('git checkout -- a.txt')
        .map((f) => readFileSync(f, 'utf8'))
        .join(''),
      readFileSync(unstaged, 'utf8'),
    );
    // A staged edit whose file is back at HEAD in the worktree: `git diff HEAD` is empty, the staged patch isn't.
    writeFileSync(join(wt, 'a.txt'), 'a\n');
    const [only] = savedAll('git checkout HEAD -- a.txt');
    assert.match(only, /\.staged\.patch$/);
    assert.match(readFileSync(only, 'utf8'), /^\+mine$/m);
    sh('git reset -q a.txt');
    // A diff config that would make an unappliable patch (a textconv, no prefixes, colour) is ignored.
    sh("git config diff.noprefix true && git config color.diff always && printf 'a.txt diff=up\\n' > .git/info/attributes && git config diff.up.textconv 'tr a-z A-Z <'");
    writeFileSync(join(wt, 'a.txt'), 'mine\n');
    const raw = saved('git checkout -- a.txt');
    sh('git checkout -- a.txt');
    sh(`git apply ${raw}`);
    assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'mine\n');
    sh('git config --unset diff.noprefix && git config --unset color.diff && rm .git/info/attributes');
    // A call that waits for a person's card saves first too: the card lets the checkout run.
    const asked = run('systemctl --user enable cc-backup.timer && git checkout -- a.txt', wt, true);
    assert.equal(JSON.parse(asked.stdout ?? '{}').hookSpecificOutput?.permissionDecision, 'ask');
    assert.ok(readdirSync(join(turnTmp, 'tripwire-saves')).some((f) => readFileSync(join(turnTmp, 'tripwire-saves', f), 'utf8').includes('+mine')));

    // A clean file has nothing to save: through, with no patch.
    const before = patches();
    assert.deepEqual(run('git checkout -- b.txt'), {});
    assert.equal(patches(), before);

    // Still refused: a pattern, an unknown path, -f, a branch switch over the edit, stash, reset --hard (folders and other commits: #2038's test).
    for (const no of ["git checkout -- '*.txt'", 'git checkout -- "$F"', 'git checkout -- {a,b}.txt', 'git checkout -- :/a.txt', 'git checkout -f -- a.txt', 'git checkout -p -- a.txt', 'git checkout other', 'git stash', 'git reset --hard']) assert.ok(at(no), no);
    // A refusal later in the same call writes no patch.
    assert.equal(run('git checkout -- a.txt && git stash').code, 2);
    assert.equal(patches(), before);
    // With no TMPDIR to save into, or no saves list (Codex turns' hook), it stays refused, and says to commit first.
    assert.match(tripwire({ tool_name: 'Bash', tool_input: { command: 'git checkout -- a.txt' }, cwd: wt }, { ...c, env: {} }, [])?.reason ?? '', /can't save.*WIP commit/);
    assert.match(tripwire({ tool_name: 'Bash', tool_input: { command: 'git checkout -- a.txt' }, cwd: wt }, c)?.reason ?? '', /can't save/);
    // Chained -C folders: the second is inside the first, as git reads them.
    saved(`git -C ${tmp} -C projects/2/tickets/9 checkout -- a.txt`);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a turn's copies of its app's data are its own to change, and nothing else in its folder is (#1884)", () => {
  const turn = `${data}/run/turns/person-2/9-100`;
  const copies = `${turn}/app-copy`;
  for (const turnDir of [undefined, turn]) {
    const c = { ...cfg, copies, ...(turnDir ? { turnDir } : {}) };
    for (const cmd of [`sqlite3 ${copies}/trips/trips.db < 0018.sql`, `rm ${copies}/trips/trips.db-wal`, `cp ${copies}/trips/trips.db ${copies}/trips/before.db`]) {
      assert.equal(bash(cmd, worktree, c), null, cmd);
      assert.ok(bash(cmd), `${cmd} without a copies folder`);
    }
    for (const cmd of [`rm ${copies}/../pin/tripwire.ts`, `rm -rf ${turn}`, `echo x > ${turn}/app-copyx`, `rm ${data}/run/turns/person-2/9-200/app-copy/trips/trips.db`, `rm ${data}/run/app-copies/9-100/trips.db`, `rm ${data}/coordinator.db`]) assert.ok(bash(cmd, worktree, c), cmd);
  }
});

test('git over several folders, or a work tree named on the side: every one it can reach is judged, not the first (#2919)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-2919-'));
  const turnTmp = join(tmp, 'projects/2/tmp/9');
  const c = { ...cfg, home: join(tmp, 'home/me'), checkout: join(tmp, 'home/me/claude-coordinator'), data: tmp, env: { TMPDIR: turnTmp } };
  const wt = join(tmp, 'projects/2/tickets/9');
  const [x, y] = [join(turnTmp, 'x'), join(turnTmp, 'y')];
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const sh = (cmd: string, cwd = wt) => execSync(cmd, { cwd, stdio: 'pipe', env });
  /** `refused: why`, the folders whose edits are saved, or `passes`. */
  const at = (command: string, cwd = turnTmp) => {
    const saves: { dir: string }[] = [];
    const v = tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c, saves as Parameters<typeof tripwire>[2]);
    return v ? `refused: ${v.reason}` : saves.length ? saves.map((s) => s.dir).join(' ') : 'passes';
  };
  const loops = (sub: string, a: string, b: string) =>
    [`git -C $d ${sub}`, `git -C ${turnTmp} -C $d ${sub}`, `cd $d && git ${sub}`, `(cd $d; git ${sub})`, `cd $d; (cd src); git ${sub}`, `cd $d/src; cd ..; git ${sub}`, `bash -c "cd $d && git ${sub}"`, `eval git -C $d ${sub}`].map((body) => `for d in ${a} ${b}; do ${body}; done`);
  try {
    mkdirSync(join(wt, 'src'), { recursive: true });
    mkdirSync(turnTmp, { recursive: true });
    sh('git init -q -b main && echo a > src/a.txt && git add . && git commit -qm a && git checkout -qb ticket/9');
    for (const clone of [x, y]) sh(`git clone -q . ${clone} && git -C ${clone} branch -q main origin/main`);
    writeFileSync(join(wt, 'src/a.txt'), 'mine\n');
    for (const sub of ['checkout main -- src', 'checkout -- .', 'restore .', 'restore --source=main src']) {
      for (const cmd of loops(sub, x, wt)) assert.equal(at(cmd), wt, cmd);
      for (const cmd of loops(sub, x, y)) assert.equal(at(cmd), 'passes', cmd);
    }
    for (const cmd of loops('clean -fd', x, wt)) assert.match(at(cmd), /^refused: `git clean -fd` is blocked/, cmd);
    for (const cmd of loops('clean -fd', x, y)) assert.equal(at(cmd), 'passes', cmd);
    for (const sub of ['reset --hard', 'switch main', 'checkout main']) {
      for (const cmd of loops(sub, x, wt)) assert.match(at(cmd), /^refused: Commit first/, cmd);
      for (const cmd of loops(sub, x, y)) assert.equal(at(cmd), 'passes', cmd);
    }
    // A pattern reaches every folder it matches on disk.
    for (const body of ['git -C $d reset --hard', 'cd $d && git switch main']) {
      assert.match(at(`for d in ${tmp}/projects/2/t*/[9x]; do ${body}; done`), /^refused: Commit first/, body);
      assert.equal(at(`for d in ${turnTmp}/*; do ${body}; done`), 'passes', body);
    }
    // The live checkout second in the loop is refused, whatever writes there.
    for (const body of ['git -C $d commit -am x', 'cd $d; git commit -am x', 'cd $d; rm -rf src']) assert.match(at(`for d in ${x} ${c.checkout}; do ${body}; done`), /^refused: .*live checkout/, body);
    // After a cd it lost track of, a folder named in full is judged, and a push to main still on its words alone.
    assert.match(at(`cd "$(cat f)"; git -C ${wt} reset --hard`), /^refused: Commit first/);
    assert.match(at(`cd "$(cat f)"; git -C ${x} push origin HEAD:main`), /^refused: Pushing to main/);
    // More folders than it follows, or a range it doesn't expand: the ones left out could be anyone's, whatever the call.
    const many = Array.from({ length: 70 }, (_, k) => join(x, `s${k}`));
    for (const d of many) mkdirSync(d);
    for (const sub of ['clean -fd', 'checkout main -- src', 'reset --hard', 'switch main', 'commit -am x'])
      for (const list of [`${many.join(' ')} ${wt}`, `{${many.join(',')},${wt}}`, `${x}/s*`, `${tmp}/projects/2/tickets/{8..9}`])
        for (const body of [`git -C $d ${sub}`, `cd $d && git ${sub}`, `cd $d; cd ..; git ${sub}`, `bash -c "git -C $d ${sub}"`, `eval git -C $d ${sub}`]) assert.match(at(`for d in ${list}; do ${body}; done`), /^refused: .*more folders than/, `${list.slice(-40)}: ${body}`);
    // Rules other than git's read a long list as before: what they can't follow stays refused.
    const long = Array.from({ length: 70 }, (_, k) => join(x, 'l'.repeat(200), `${k}`)).join(' ');
    for (const cmd of [`for d in ${long} ${tmp}; do rm -rf $d; done`, `for d in ${long} ${tmp}; do for s in state.db x; do rm -rf $d/$s; done; done`, `for d in ${long} ${tmp}; do cd $d && rm -rf state$x; done`, `for d in ${long} ${tmp}; do cd $d; rm -rf "$PWD"; done`]) assert.match(at(cmd), /^refused/, cmd.slice(-60));
    // Folders it can't read, however many, leave it nowhere it knows.
    const blind = Array.from({ length: 40 }, (_, k) => `"$(cat f)"/${k}`).join(' ');
    for (const body of ['rm -rf state$x', 'rm -rf "$PWD"', 'rm -rf projects', 'git clean -fd', 'git checkout -- .']) assert.match(at(`for d in ${blind}; do cd $d; ${body}; done`), /^refused/, body);
    // $PWD in a loop crowds nothing out of a list, and is each folder in turn.
    const some = many.slice(0, 20).join(' ');
    for (const cmd of [
      `for d in ${some}; do cd $d; for f in $PWD/a $PWD/b $PWD/c $PWD/d ${tmp}/state.db; do rm -rf $f; done; done`,
      `for d in ${many.slice(0, 31).join(' ')}; do cd $d; for r in ${x}/a ${x}/b ${tmp}/state.db; do rm -rf $r$PWD $r; done; done`,
      `for d in ${some}; do cd $d; for s in ${wt} ${'$PWD/abc '.repeat(9)}; do git -C $s reset --hard; done; done`,
      `f() { git -C "$2" reset --hard; }; for d in ${x} "${turnTmp}/b c"; do cd "$d"; f $PWD ${wt}; done`,
      `for d in ${x} ${wt}; do cd $d; git -C $PWD reset --hard; git -C "$PWD/src" clean -fd; done`,
      `for d in ${x} ${c.checkout}; do cd $d; rm -rf "$PWD/src"; done`,
      // The inner script is the words as given: a last backslash isn't an escaped space.
      "bash <<< 'git stash\\'",
      `cd ${turnTmp}/${'a'.repeat(70_000)}*; git reset --hard`,
      // A pattern Node's glob throws on doesn't stop the check.
      `cd ${turnTmp}/run-[[:digit:]]*; rm -rf ${tmp}/state.db`,
      `cd ${turnTmp}/run-[[:digit:]]; git stash`,
      `git -C ${turnTmp}/run-[[:digit:]]* clean -fd`,
    ])
      assert.match(at(cmd), /^refused/, `${cmd.slice(0, 60)} … ${cmd.slice(-60)}`);
    // One folder named over and over is one folder: the worktree after it is still judged.
    assert.match(at(`for d in ${`${x} `.repeat(66)}${wt}; do git -C $d reset --hard; done`), /^refused: Commit first/);
    assert.match(at(`for d in {${many.slice(0, 40).join(',')},${wt}}; do git -C $d reset --hard; done`), /^refused: .*more folders than/);
    assert.equal(at(`for d in ${many.join(' ')} ${wt}; do git -C $d status; done`), 'passes');
    assert.equal(at(`for d in ${many.join(' ')} ${wt}; do cd $d; done; cd ${x} && git clean -fd`), 'passes');

    // A work tree or git folder named on the side is where git writes, whatever -C says.
    const sides = (sub: string, to: string) => [
      `git -C ${x} --work-tree=${to} ${sub}`,
      `git -C ${x} --work-tree ${to} ${sub}`,
      `git --work-tree=${to} -C ${x} ${sub}`,
      `GIT_WORK_TREE=${to} git -C ${x} ${sub}`,
      `env GIT_WORK_TREE=${to} git -C ${x} ${sub}`,
      `export GIT_WORK_TREE=${to}; git -C ${x} ${sub}`,
      `W=${to}; git -C ${x} --work-tree="$W" ${sub}`,
      `for d in ${y} ${to}; do git -C ${x} --work-tree=$d ${sub}; done`,
      `git -C ${x} --git-dir=${to}/.git ${sub}`,
      `git -C ${x} --git-dir ${to}/.git ${sub}`,
      `GIT_DIR=${to}/.git git -C ${x} ${sub}`,
      `cd ${to} && git --git-dir=${x}/.git ${sub}`,
    ];
    for (const sub of ['checkout main -- src', 'checkout -- .', 'restore .', 'clean -fd', 'reset --hard', 'switch main']) {
      for (const cmd of sides(sub, wt)) assert.match(at(cmd), /^refused: .*(work tree|git folder)/, cmd);
      for (const cmd of sides(sub, y)) assert.equal(at(cmd), 'passes', cmd);
    }
    assert.match(at(`git -C ${x} --work-tree="$(cat f)" checkout main -- src`), /^refused/);
    // Reading through one, and a dry run, stay free.
    for (const sub of ['status', 'diff', 'log -1', 'clean -nd', 'add src']) assert.equal(at(`git -C ${x} --work-tree=${wt} ${sub}`), 'passes', sub);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a folder, `.` or another commit's version checked out or restored: its diff is saved, and the note's steps put it back (#2038)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-2038-'));
  const turnTmp = join(tmp, 'projects/2/tmp/9');
  const c = { ...cfg, home: join(tmp, 'home/me'), data: tmp, env: { TMPDIR: turnTmp } };
  const wt = join(tmp, 'projects/2/tickets/9');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const sh = (cmd: string, cwd = wt) => execSync(cmd, { cwd, stdio: 'pipe', env }).toString();
  const at = (command: string, cwd = wt) => tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c, [])?.reason ?? null;
  /** Lets the call through as the hook does, runs it, then runs the note's steps: the state they give back. */
  const roundTrip = (command: string, cwd = wt) => {
    const r = tripwireResult(JSON.stringify({ tool_name: 'Bash', tool_input: { command, description: WHY }, cwd }), JSON.stringify(c));
    assert.equal(r.code, undefined, `${command}: ${r.stderr}`);
    const note: string = JSON.parse(r.stdout ?? '{}').hookSpecificOutput?.additionalContext ?? '';
    const steps = [...note.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    assert.ok(
      steps.some((s) => s.includes(`${turnTmp}/tripwire-saves/`)),
      `${command}: the note names patches in TMPDIR: ${note}`,
    );
    sh(command, cwd);
    // The note's own steps are tripwire-checked too: a ref checkout's undo is itself a restore over changed files.
    for (const s of steps) {
      assert.equal(at(s), null, s);
      sh(s);
    }
    return steps;
  };
  const state = () => sh('git status --porcelain=v1 -uall && git diff --cached && git diff');
  try {
    mkdirSync(join(wt, 'sub'), { recursive: true });
    mkdirSync(turnTmp, { recursive: true });
    sh('git init -q -b ticket/9 && echo a > a.txt && echo b > b.txt && echo c > sub/c.txt && git add . && git commit -qm a');
    sh('git checkout -q -b main && echo theirs > sub/c.txt && echo new > sub/new.txt && echo theirs > a.txt && git add . && git commit -qm main && git checkout -q ticket/9');
    const sha = sh('git rev-parse main').trim();
    // Staged and unstaged edits, a staged new file and an untracked one: every kind a checkout can meet.
    const dirty = () => {
      writeFileSync(join(wt, 'a.txt'), 'staged\n');
      writeFileSync(join(wt, 'sub/c.txt'), 'staged c\n');
      writeFileSync(join(wt, 'sub/added.txt'), 'added\n');
      sh('git add a.txt sub/c.txt sub/added.txt');
      writeFileSync(join(wt, 'a.txt'), 'unstaged\n');
      writeFileSync(join(wt, 'sub/c.txt'), 'unstaged c\n');
      writeFileSync(join(wt, 'sub/added.txt'), 'added more\n');
      writeFileSync(join(wt, 'sub/scratch.txt'), 'untracked\n');
    };
    const clean = () => {
      sh('git reset -q --hard && git clean -qfd');
    };

    // The digest's five habits, and restore's matching forms: each saved, run, and put back exactly as it was.
    for (const [command, cwd] of [
      ['git checkout -q -- .', wt],
      ['git checkout -- .', join(wt, 'sub')],
      ['git checkout -- sub', wt],
      [`git checkout ${sha} -- a.txt`, wt],
      ['git checkout main -- a.txt', wt],
      ['git checkout main -- sub/c.txt', wt],
      ['git checkout HEAD -- sub', wt],
      ['git checkout main a.txt', wt],
      ['git restore sub', wt],
      ['git restore .', wt],
      ['git restore --source=main a.txt', wt],
      ['git restore -s main sub/c.txt sub/added.txt', wt],
      ['git restore --source=main --staged --worktree a.txt', wt],
      ['git restore -SW .', wt],
      // One worktree reached at two depths, or twice: one patch for all of it, as two would overlap (#2919).
      ['for d in sub .; do git -C $d checkout -- .; done', wt],
      ['for d in . sub; do git -C $d checkout -- .; done', wt],
      ['for d in sub .; do git -C $d checkout main -- .; done', wt],
      ['for d in sub .; do (cd $d && git restore -SW .); done', wt],
      ['git checkout -- a.txt; git checkout -- .', wt],
      // Each keeps its own put-back: a file HEAD lacks would stop a shared one for every path.
      ['git checkout main -- a.txt; git restore -SW sub/added.txt', wt],
    ] as const) {
      dirty();
      const before = state();
      roundTrip(command, cwd);
      assert.equal(state(), before, command);
      clean();
    }

    // A ref with files the index lacks: written over even when untracked, which no diff holds, so refused by name.
    dirty();
    writeFileSync(join(wt, 'sub/new.txt'), 'mine, untracked\n');
    for (const no of ['git checkout main -- sub', 'git checkout main -- .', 'git restore --source=main sub', 'git checkout main sub']) assert.match(at(no) ?? '', /write over 1 untracked file\(s\) \(sub\/new\.txt\)/, no);
    // Without it, the folder from main saves, and the note's undo puts the folder back without main's new file.
    rmSync(join(wt, 'sub/new.txt'));
    const before = state();
    const steps = roundTrip('git checkout main -- sub');
    assert.match(steps[0], /restore --source=HEAD --staged --worktree -- sub$/);
    assert.equal(state(), before);
    // HEAD too, for a file taken out of the index but kept on disk.
    clean();
    sh('git rm -q --cached b.txt');
    assert.match(at('git checkout HEAD -- .') ?? '', /untracked file\(s\) \(b\.txt\)/);
    clean();

    // A file where the source puts a folder is in the way too (a stat under it throws ENOTDIR, which must not skip the guard).
    sh('git checkout -q main && mkdir f && echo x > f/x.txt && git add f && git commit -qm f && git checkout -q ticket/9');
    writeFileSync(join(wt, 'f'), 'a file of mine\n');
    writeFileSync(join(wt, 'a.txt'), 'mine\n');
    assert.match(at('git checkout main -- .') ?? '', /untracked file\(s\) \(f\/x\.txt\)/);
    clean();
    // From the index or HEAD too: an untracked folder where the index has a file, or a file where it has a folder.
    rmSync(join(wt, 'b.txt'));
    mkdirSync(join(wt, 'b.txt'));
    writeFileSync(join(wt, 'b.txt/inner'), 'mine\n');
    for (const no of ['git checkout -- .', 'git checkout -- b.txt', 'git restore b.txt', 'git checkout HEAD -- .', 'git restore -s HEAD -W b.txt']) assert.match(at(no) ?? '', /untracked file\(s\) \(b\.txt\)/, no);
    rmSync(join(wt, 'b.txt'), { recursive: true });
    rmSync(join(wt, 'sub'), { recursive: true });
    writeFileSync(join(wt, 'sub'), 'a file of mine\n');
    assert.match(at('git checkout -- sub') ?? '', /untracked file\(s\) \(sub\/c\.txt\)/);
    rmSync(join(wt, 'sub'));
    clean();
    // Options come before `--`: a file named like one (`-S`) is a path, so both files' edits are saved.
    writeFileSync(join(wt, '-S'), 's\n');
    sh('git add -- -S && git commit -qm s');
    writeFileSync(join(wt, '-S'), 'mine\n');
    writeFileSync(join(wt, 'a.txt'), 'mine\n');
    const queued: Save[] = [];
    assert.equal(tripwire({ tool_name: 'Bash', tool_input: { command: 'git restore -- -S a.txt' }, cwd: wt }, c, queued)?.reason ?? null, null);
    assert.deepEqual(
      queued.map((q) => q.paths),
      [['-S', 'a.txt']],
    );
    clean();
    // An open conflict's markers make no patch: a checkout from a commit over one is refused; picking a side passes (#485).
    sh('git checkout -q -b theirs && echo theirs > b.txt && git commit -qam t && git checkout -q ticket/9 && echo ours > b.txt && git commit -qam o');
    sh('git merge -q theirs || true');
    writeFileSync(join(wt, 'b.txt'), 'half fixed by hand\n');
    for (const no of ['git checkout main -- b.txt', 'git checkout HEAD -- .', 'git restore --source=main b.txt']) assert.match(at(no) ?? '', /open conflict in b\.txt/, no);
    assert.equal(at('git checkout --ours -- b.txt'), null);
    sh('git merge --abort');
    clean();

    // Still refused: patterns, sources it can't read or name, -f, -p, --overlay, and a branch switch over the edits.
    dirty();
    for (const no of [
      "git checkout main -- 'sub/*.txt'",
      'git checkout "$R" -- a.txt',
      'git checkout no-such-ref -- a.txt',
      'git restore --source="$R" a.txt',
      'git restore --source=no-such-ref a.txt',
      'git checkout -f main -- a.txt',
      'git checkout -p main -- a.txt',
      'git checkout --no-overlay main -- sub',
      'git restore --overlay --source=main sub',
      'git checkout main',
      'git checkout main --',
      'git checkout -f',
    ])
      assert.ok(at(no), no);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a whole /host/<name> folder of a machine's owner can't be removed, moved or emptied; files inside it can (Build 7 T8)", () => {
  for (const command of ['rm -rf /host/docs', 'rm -r /host/docs/', 'rm -rf /host/docs/*', 'rm -rf /host', 'rm -rf /host/*', 'mv /host/docs /tmp/docs', 'find /host/docs -delete', 'cd /host && rm -rf docs', 'rmdir /host/docs']) {
    const v = verdict(command);
    assert.match(v?.reason ?? '', /whole folder of its owner's PC/, command);
    assert.ok(!v?.ask, `${command}: a hard block, no card`);
  }
  for (const command of ['rm /host/docs/notes.txt', 'rm -rf /host/docs/build', 'mv /host/docs/a.txt /host/docs/b.txt', 'find /host/docs -name "*.tmp" -type f', 'ls /host']) assert.equal(bash(command), null, command);
});

// #2695: the "can't tell what $f holds" shapes the Dec 2-7 digests counted (14 refusals in 14 sessions), each
// boiled down from a refused command. Every value is in the command, so each passes.
test('a variable cut from a loop value, built on one with an unknown end, or set in a traced function is followed (#2695)', () => {
  for (const command of [
    // ${p%%:*} and friends on a loop variable whose words are listed (#4620, #4625, #4599, #5120, #5166)
    'for p in boss-stun:1 charms:2; do f=poe2-1.0-${p%%:*}.md; sed -i "s/^Order [0-9]* of/Order ${p##*:} of/" $f; done',
    'for c in a:clip-1 b:clip-2; do k=${c%%:*}; rm -f ${k}s-*.png; done',
    'cd $TMPDIR && for side in old:/a new:/b; do n=${side%%:*}; r=${side#*:}; node t.ts $r > $n.md; done',
    'for loc in crates/a/frames.rs:710 crates/a/bars.rs:843; do f=${loc%:*}; sed -i "1d" $f; done',
    'for p in a:1 b:2; do d=${p%%:*}; rm -f $d/check.truth.json; done',
    // a folder that's known up to a counter (#5201, #5215)
    'n=0; for c in a b; do n=$((n+1)); D=$TMPDIR/$n; mkdir -p $D; echo x > $D/manifest.json; done',
    // set from $1 in a function every call of which shows (#4912, #5022, #5123)
    'mk() { d=$TMPDIR/mf/$1; cat > $d/status-page.test.ts; }; mk a; mk b',
    `d=${data}/projects/2/shared/project/handoffs; mk() { f=$d/flake-fix-$1.md; cat > $f; }; mk a`,
    `C=${data}/projects/2/tmp/9/app; mk() { d=$C/$1; rm -rf $d; }; mk peek-auras`,
    'mk() { f=$1; rm $f; }; mk a',
    // a body with local is checked where it stands, $2 unknown, the folder known (#4562)
    'try() { local f=$TMPDIR/$2; printf x > "$f"; rm -f "$f"; }; try a b',
  ])
    assert.equal(bash(command), null, command);
});

test('a variable with no visible value, or one from $(…), read or a sourced file, is still refused, with the rewrite (#2695)', () => {
  for (const [command, v] of [
    ['f=$(grep -l x a/*); sed -i s/a/b/ $f', 'f'],
    ['for f in $(git diff --name-only); do cp x "$f"; done', 'f'],
    ['. ./lib.sh; D=$S/f6; rm -rf $D/shared', 'D'],
    ['read R P < $TMPDIR/m.env; rm -rf "${R:?}"', 'R'],
    ['f=${x%%:*}; rm -rf $f', 'f'],
    ['for p in a; do f=${p%[ab]}; rm -rf $f; done', 'f'],
  ]) {
    const why = bash(command) ?? '';
    assert.match(why, new RegExp(`can't tell what \\$${v} holds`), command);
    assert.match(why, /bind it first/, command);
  }
  // Followed into the live data dir, each is caught on the path it names, not as a variable it can't read.
  for (const [command, path] of [
    ['for p in state.db:1; do rm ~/.local/share/claude-coordinator/${p%%:*}; done', 'state.db'],
    ['for p in x/coordinator.db; do f=~/.local/share/claude-coordinator/${p##*/}; rm $f; done', 'coordinator.db'],
    ['for p in a.b.state.db; do rm ~/.local/share/claude-coordinator/${p#*.*.}; done', 'state.db'],
    ['mk() { d=~/.local/share/claude-coordinator/$1; rm -rf $d; }; mk projects', 'projects'],
    ['mk() { f=$1; rm $f; }; mk ~/.local/share/claude-coordinator/state.db', 'state.db'],
    [`for p in ${data}:x; do rm -rf \${p%:*}/coordinator.db; done`, 'coordinator.db'],
  ]) {
    const why = bash(command) ?? '';
    assert.match(why, new RegExp(`would change ${data}/${path}`), command);
    assert.doesNotMatch(why, /can't tell/, command);
  }
  // Known up to an unknown end in the live data dir: refused, naming the part it can't read.
  assert.match(bash('D=~/.local/share/claude-coordinator/$n; rm -rf $D') ?? '', /can't tell what \$n holds, so this could reach/);
  // An end from a $(…) stays unknown, as the brief asks: the variable is refused whole.
  assert.match(bash('D=$TMPDIR/$(cat x); rm -rf $D') ?? '', /can't tell what \$D holds/);
});

// #3021: refused until then, though they only read (Cara, 2026-12-28, "Fix both").
test('reading another repo with git symbolic-ref, diff-tree, diff-index or diff-files passes; writing with them does not', () => {
  const other = `git -C ${data}/projects/1/repo`;
  const elsewhere = `${data}/projects/1/x.patch`;
  for (const ok of [
    `${other} symbolic-ref HEAD`,
    `${other} symbolic-ref --short HEAD`,
    `${other} symbolic-ref -q --short refs/remotes/origin/HEAD`,
    `cd ${data}/projects/1/repo && git symbolic-ref --short HEAD`,
    `${other} diff-tree --no-commit-id --name-only -r HEAD`,
    `${other} diff-tree -p $SHA`,
    `${other} diff-index --quiet HEAD --`,
    `${other} diff-files --name-status`,
    'git -C ~/claude-coordinator diff-index --name-only HEAD',
    'git diff-tree -p HEAD --output=$TMPDIR/x.patch',
  ])
    assert.equal(bash(ok), null, ok);
  for (const no of [
    `${other} symbolic-ref HEAD refs/heads/x`,
    `${other} symbolic-ref -m why HEAD refs/heads/x`,
    `${other} symbolic-ref HEAD $REF`,
    `${other} symbolic-ref $ARGS`,
    `${other} symbolic-ref -d HEAD`,
    `${other} symbolic-ref -qd HEAD`,
    `${other} symbolic-ref --delete HEAD`,
    `${other} symbolic-ref`,
    `${other} symbolic-ref {HEAD,refs/heads/x}`,
    `${other} diff-tree -p {HEAD,--output=out.patch}`,
    `${other} diff-tree -p HEAD --output=out.patch`,
    `git diff-tree -p HEAD --output=${elsewhere}`,
    `git diff-tree -p HEAD --output ${elsewhere}`,
    `git diff-index -p HEAD --output=${elsewhere}`,
    `git diff-files -p --output=${elsewhere}`,
    `O=--output=${elsewhere}; git diff-files -p $O`,
    `O="-p --output=${elsewhere}"; git diff-files $O`,
  ])
    assert.match(bash(no) ?? 'passes', /would change/, no);
});

test('a kill may take the children of a process the command shows is its own, and of no other', () => {
  for (const ok of [
    'kill $(ps -o pid= --ppid $!)',
    'node x.ts & sleep 1; kill $(ps -o pid= --ppid "$!") $!',
    'kill $(ps --ppid=$! -o pid= --no-headers)',
    'kill $(ps -o pid= --ppid $$)',
    'ps -o pid= --ppid $! | xargs -r kill',
    'kill $(ps -o pid= --ppid $(cat $TMPDIR/dev.pid))',
    'kill $(ps -o pid= --ppid "$(cat "$TMPDIR/dev.pid")")',
    'kill $(ps -o pid= --ppid $(cat dev.pid))',
    'node x.ts & P=$!; kill $(ps -o pid= --ppid $P) $P',
    'pid=$!; kill $(ps -o pid= --ppid ${pid}); sleep 1; kill -9 $(ps -o pid= --ppid "$pid")',
    'P=$!; echo "P=$P"; kill $(ps -o pid= --ppid $P)',
    'if [ -f $TMPDIR/dev.pid ]; then P=$(cat $TMPDIR/dev.pid); kill $(ps -o pid= --ppid $P) $P; fi',
    'F=$TMPDIR/dev.pid; kill $(ps -o pid= --ppid $(cat $F 2>/dev/null))',
    // as minions wrote it
    'P=$(cat $TMPDIR/B.pid); K=$(ps -o pid= --ppid $P); echo "run $P child $K"; kill $P $K',
    'P=$(cat $TMPDIR/dev.pid); for c in $(ps -o pid= --ppid $P); do kill $c; done; kill $P 2>/dev/null',
  ])
    assert.equal(bash(ok), null, ok);
  for (const no of [
    'kill $(ps -o pid= --ppid 1)',
    'kill $(ps -o pid= --ppid=1)',
    'kill $(ps -o pid= --ppid 41234)',
    'kill $(ps -o pid= --ppid $PPID)',
    'kill $(ps -o pid= --ppid $P)',
    'kill $(ps -o pid= --ppid)',
    'kill $(ps -o pid= --ppid$X $!)',
    'kill $(ps -o pid= --no-headers$X --ppid $!)',
    // another process as well as your own
    'kill $(ps -o pid= --ppid $! --ppid 1)',
    'kill $(ps -o pid= --ppid $!,1)',
    'kill $(ps -e -o pid= --ppid $!)',
    'kill $(ps aux --ppid $!)',
    'kill $(ps -o pid= -C node --ppid $!)',
    'kill $(ps -o pid= $MORE --ppid $!)',
    'kill $(ps -o $MORE --ppid $!)',
    'kill $(ps -o pid= --ppid $!; pgrep node)',
    // a number that isn't a child's pid
    'kill $(ps -o sid= --ppid $$)',
    'kill $(ps -o pid=,ppid= --ppid $$)',
    'kill $(ps --ppid $$)',
    // a pid from somewhere else
    'F="$TMPDIR/a.pid /tmp/b.pid"; kill $(ps -o pid= --ppid $(cat $F))',
    'F=$TMPDIR/ports.txt; kill $(ps -o pid= --ppid $(cat $F))',
    'kill $(ps -o pid= --ppid $(cat /tmp/dev.pid))',
    'kill $(ps -o pid= --ppid $(cat ../10/dev.pid))',
    'cd /tmp && kill $(ps -o pid= --ppid $(cat dev.pid))',
    'kill $(ps -o pid= --ppid $(cat $D/dev.pid))',
    'kill $(ps -o pid= --ppid $(cat $TMPDIR/dev.pid /tmp/dev.pid))',
    'kill $(ps -o pid= --ppid $(cat $TMPDIR/dev.pid; echo 1))',
    'kill $(ps -o pid= --ppid $(cat $TMPDIR/ports.txt))',
    'kill $(ps -o pid= --ppid $(pgrep -o node))',
    // a variable that may hold another pid
    'P=1; kill $(ps -o pid= --ppid $P)',
    'P=1; [ -n "$X" ] && P=$!; kill $(ps -o pid= --ppid $P)',
    'P=$!; P=1; kill $(ps -o pid= --ppid $P)',
    'P=$!; read P < f; kill $(ps -o pid= --ppid $P)',
    'P=$!; for P in 1 2; do kill $(ps -o pid= --ppid $P); done',
    'P=$!$X; kill $(ps -o pid= --ppid $P)',
    'P=$!; kill $(ps -o pid= --ppid ${P:-1})',
    'P=$!; if x; then P=1; fi; kill $(ps -o pid= --ppid $P)',
  ])
    assert.match(bash(no) ?? 'passes', /process listing/, no);
});

test("the shared repo's main branch and its remotes: moved or changed by hand from no folder that leads to it (#3120)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tripwire-3120-'));
  const [repo, wt, turnTmp] = ['repo', 'tickets/9', 'tmp/9'].map((p) => join(tmp, 'projects/2', p));
  const c = { ...cfg, home: join(tmp, 'home/me'), checkout: join(tmp, 'home/me/claude-coordinator'), data: tmp, env: { TMPDIR: turnTmp } };
  const [clone, made, link, side] = ['clone', 'made', 'v/repo', 'side'].map((p) => join(turnTmp, p));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
  const sh = (cmd: string, cwd = repo) => execSync(cmd, { cwd, stdio: 'pipe', env });
  const at = (command: string, cwd = wt) => tripwire({ tool_name: 'Bash', tool_input: { command }, cwd }, c, [])?.reason ?? 'passes';
  const MAIN = /moves, rewrites or deletes main/;
  const REMOTE = /changes the repo's remotes/;
  try {
    for (const d of [repo, made, join(turnTmp, 'v'), join(tmp, 'projects/2/tickets')]) mkdirSync(d, { recursive: true });
    sh('git init -q -b main && echo a > a.txt && git add . && git commit -qm a && git commit -q --allow-empty -m b && git branch other HEAD~1');
    sh(`git remote add origin https://github.com/x/y.git && git update-ref refs/remotes/origin/main HEAD~1 && git worktree add -q -b ticket/9 ${wt} && git worktree add -q --detach ${side}`);
    sh(`git clone -q . ${clone} && git -C ${made} init -q -b main && git -C ${made} commit -q --allow-empty -m a`);
    symlinkSync(wt, link);

    const main = [
      'branch -f main HEAD~1',
      'branch --force main other',
      'branch -qf main',
      'branch -D main',
      'branch -d other main',
      'branch --delete --force main',
      'branch -M main',
      'branch -m main old',
      'branch -M other main',
      'branch -C other main',
      'update-ref refs/heads/main HEAD~1',
      'update-ref -m why refs/heads/main other',
      'update-ref -d refs/heads/main',
      'update-ref --stdin < refs.txt',
      'symbolic-ref refs/heads/main refs/heads/other',
      'symbolic-ref -d refs/heads/main',
      'checkout -B main',
      'checkout -q -B main other',
      'checkout -qBmain other',
      'switch -C main',
      'switch --force-create main other',
      'switch --force-create=main other',
      `worktree add -B main ${turnTmp}/w other`,
      'fetch . other:main',
      'fetch . +other:refs/heads/main',
      'fetch origin main:main',
      "fetch origin '+refs/heads/*:refs/heads/*'",
      'pull . other:main',
      'rebase other main',
      'rebase --onto other HEAD~1 main',
      'filter-branch --msg-filter cat -- --all',
      'filter-repo --path src',
      'checkout main && git reset --hard other',
    ];
    const remote = [
      'remote add up https://github.com/x/z.git',
      'remote remove origin',
      'remote rm origin',
      'remote rename origin up',
      'remote set-url origin https://github.com/x/z.git',
      'remote -v set-url --push origin x',
      'remote set-branches origin main',
      'config remote.origin.url https://github.com/x/z.git',
      'config --local Remote.origin.url x',
      'config --type path remote.origin.url x',
      'config --add remote.origin.fetch +refs/heads/x:refs/remotes/origin/x',
      'config --unset remote.origin.url',
      'config unset remote.origin.url',
      'config set remote.origin.url x',
      'config --remove-section remote.origin',
      'config --rename-section remote.origin remote.up',
      'config url.https://example.com/.insteadOf https://github.com/',
    ];
    for (const [subs, why] of [
      [main, MAIN],
      [remote, REMOTE],
    ] as const)
      for (const sub of subs) {
        // The worktree, the main checkout, a link to a worktree and a worktree in scratch are all the one shared repo.
        for (const dir of [wt, link]) assert.match(at(`git ${sub}`, dir), why, `${dir}: ${sub}`);
        // A real clone, and a repo made in scratch, are the turn's own.
        for (const dir of [clone, made]) assert.equal(at(`git ${sub}`, dir), 'passes', `${dir}: ${sub}`);
      }

    for (const [sub, why] of [
      ['branch -f main other', MAIN],
      ['fetch . other:main', MAIN],
      ['remote remove origin', REMOTE],
    ] as const) {
      for (const dir of [repo, side]) assert.match(at(`git ${sub}`, dir), why, `${dir}: ${sub}`);
      for (const cmd of [`git -C ${link} ${sub}`, `cd ${link} && git ${sub}`, `git --git-dir=${repo}/.git ${sub}`, `git --git-dir ${wt}/.git ${sub}`, `GIT_DIR=${repo}/.git git ${sub}`]) assert.match(at(cmd, made), why, cmd);
      assert.equal(at(`git --git-dir=${clone}/.git ${sub}`), 'passes', sub);
    }

    // The accident's own call, on #3114's Verifier's folder.
    assert.match(at(`V=${turnTmp}/v; git -C $V/repo remote remove origin; git -C $V/repo checkout -q -B main; git -C $V/repo log --oneline -1`), REMOTE);
    assert.match(at(`V=${turnTmp}/v; git -C $V/repo checkout -q -B main`), MAIN);
    // Values the command sets, a loop and a brace list.
    for (const cmd of ['B=main; git branch -f $B other', 'for b in other main; do git branch -D $b; done', 'git branch -D {other,main}', 'bash -c "git branch -f main other"', 'R=refs/heads; git update-ref $R/main other']) assert.match(at(cmd), MAIN, cmd);
    // A link or worktree the same call makes isn't on disk yet.
    for (const cmd of [
      `ln -s ${wt} ${turnTmp}/new && cd ${turnTmp}/new && git checkout -B main`,
      `cd ${turnTmp} && ln -sfn ${wt} new; git -C new branch -f main other`,
      `ln -s ${wt} ${made}; git -C ${made}/9 branch -f main other`,
      `git worktree add -b x ${turnTmp}/new other && cd ${turnTmp}/new && git branch -f main other`,
      `cp -a ${wt} ${turnTmp}/new && git -C ${turnTmp}/new branch -f main other`,
    ])
      assert.match(at(cmd), MAIN, cmd);
    assert.equal(at(`git clone -q ${repo} ${turnTmp}/new && cd ${turnTmp}/new && git remote remove origin && git checkout -B main && git reset --hard HEAD~1`), 'passes');
    assert.equal(at(`mkdir -p ${turnTmp}/new && cd ${turnTmp}/new && git init -q && git remote add origin x && git branch -M main`), 'passes');

    // On main itself (the main checkout), what takes it off its commit; not on a minion's own branch.
    const onMain = ['reset --hard other', 'reset --hard HEAD~1', 'reset --soft HEAD~1', 'reset other', 'reset --keep origin/main', 'reset --hard FETCH_HEAD', 'reset --hard "$(cat sha)"', 'rebase other', 'commit --amend --no-edit', 'update-ref HEAD other', 'branch -m old'];
    for (const sub of onMain) {
      assert.match(at(`git ${sub}`, repo), MAIN, sub);
      assert.doesNotMatch(at(`git ${sub}`, wt), MAIN, sub);
      assert.equal(at(`git ${sub}`, made), 'passes', sub);
    }
    for (const sub of ['reset --hard', 'reset --hard HEAD', 'reset --hard main', 'reset', 'reset a.txt', 'reset HEAD a.txt', 'reset other -- a.txt', 'commit -m x', 'pull --ff-only', 'merge --ff-only other', 'rebase --abort']) assert.equal(at(`git ${sub}`, repo), 'passes', sub);

    // A minion's own work, build branches and every way to read stay free.
    for (const sub of [
      'reset --hard main',
      'reset --hard origin/main',
      'rebase main',
      'rebase --onto main other',
      'rebase --onto main other ticket/9',
      'checkout -B ticket/9 main',
      'checkout -b fix main',
      'switch -C ticket/9 main',
      'branch -f backup main',
      'branch -f build/3 main',
      'branch -D other',
      'branch -c main copy',
      'branch -dr origin/main',
      'branch -u origin/main',
      'branch --list main',
      'branch --contains main',
      'branch',
      'update-ref refs/heads/build/3 main',
      'update-ref -d refs/heads/other',
      `worktree add -B build/3 ${turnTmp}/w main`,
      `worktree add ${turnTmp}/w main`,
      'fetch',
      'fetch origin',
      'fetch origin main',
      'fetch origin +refs/heads/main:refs/remotes/origin/main',
      "fetch origin '+refs/heads/*:refs/remotes/origin/*'",
      'fetch origin pull/3/head:pr-3',
      'pull --rebase origin main',
      'symbolic-ref refs/remotes/origin/HEAD',
      'commit --amend -m "git branch -f main"',
      'log main',
      'remote',
      'remote -v',
      'remote show origin',
      'remote get-url origin',
      'remote update',
      'remote prune origin',
      'remote set-head origin -a',
      'config --get remote.origin.url',
      'config remote.origin.url',
      'config get remote.origin.url',
      "config --get-regexp '^remote\\.'",
      'config --list',
      'config user.name x',
      'config branch.ticket/9.remote origin',
    ])
      assert.equal(at(`git ${sub}`), 'passes', sub);
    assert.equal(at('git checkout main; git checkout ticket/9; git reset --hard other'), 'passes');
    assert.equal(at(`tools/land.sh && tools/deploy.sh; echo "git branch -f main x"`), 'passes');

    // A word it can't read never stops the check (a throw lets the whole call through): what follows is still refused.
    const unread = [
      'checkout X',
      'switch X',
      'checkout -B X',
      'switch -C X main',
      'branch -f X main',
      'branch -D X',
      'update-ref X main',
      'symbolic-ref X refs/heads/a',
      'worktree add X',
      'worktree add w X',
      'worktree add -B X w',
      'fetch . X',
      'fetch . a:X',
      'pull X X',
      'rebase X',
      'rebase a X',
      'rebase --onto X a',
      'reset --hard X',
      'reset X',
      'remote X origin',
      'config X y',
      'filter-branch X',
      '-C X branch -f main a',
      '--git-dir X branch -f main a',
    ];
    for (const sub of unread) for (const then of ['rebase main', 'reset --hard main', 'commit --amend --no-edit']) assert.notEqual(at(`git ${sub.replaceAll('X', '"$X"')}; git ${then}; git stash`), 'passes', `${sub}, then ${then}`);
    for (const x of ['$(cat f)', '"$TMPDIR/$X"', 'a$X']) for (const sub of ['checkout', 'switch', 'reset --hard']) assert.notEqual(at(`git ${sub} ${x}; git rebase main; git stash`), 'passes', `${sub} ${x}`);
    for (const cmd of [`ln -s "$X" ${turnTmp}/q`, `cp $(cat f) ${turnTmp}/q`, 'cp "$X"', 'ln -s a.txt', 'ln -s a.txt/b c']) assert.notEqual(at(`${cmd}; git stash`), 'passes', cmd);

    // A subcommand named like a built-in of every object is no reason to stop checking either.
    for (const sub of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) assert.match(at(`git ${sub} x; git branch -f main other`), MAIN, sub);

    // The files git keeps them in, written without git.
    for (const cmd of [`echo x > ${repo}/.git/refs/heads/main`, `rm -f ${repo}/.git/refs/heads/main`, `sed -i s/x/y/ ${repo}/.git/config`, `cp other ${repo}/.git/packed-refs`]) assert.match(at(cmd), /shared repo's own/, cmd);
    assert.equal(at(`cat ${repo}/.git/config`), 'passes');
    assert.equal(at(`rm -f ${repo}/.git/refs/heads/main.lock`), 'passes');
    assert.equal(at(`echo x > ${clone}/.git/refs/heads/main`), 'passes');

    // After a switch to main in the same call, a reset is judged from main, not from the branch the worktree is still on.
    sh('git commit -q --allow-empty -m c', wt);
    for (const to of ['ticket/9', 'HEAD~1', '@~1', 'other']) assert.match(at(`git checkout main && git reset --hard ${to}`), MAIN, to);
    for (const to of ['main', 'HEAD', '@', '']) assert.equal(at(`git checkout main && git reset --hard ${to}`), 'passes', to);
    // A worktree added detached is on no branch.
    for (const d of ['--detach', '-d', '-fd']) assert.equal(at(`git worktree add ${d} ${turnTmp}/d main && cd ${turnTmp}/d && git reset --hard other`), 'passes', d);
    assert.match(at(`git worktree add -f ${turnTmp}/d main && cd ${turnTmp}/d && git reset --hard other`), MAIN);

    // A switch counts for the whole worktree, from any folder of it, until the next one; `-` goes back.
    mkdirSync(join(repo, 'src'));
    mkdirSync(join(wt, 'src'));
    for (const [cmd, cwd] of [
      ['git checkout main && cd src && git reset --hard other', wt],
      [`git checkout main && git -C ${wt}/src commit --amend --no-edit`, wt],
      ['git checkout -b fix && git checkout main && cd src && git commit --amend --no-edit', wt],
      ['git checkout other && git checkout - && git reset --hard HEAD~1', repo],
      ['git checkout other && git checkout @{-1} && git reset --hard HEAD~1', repo],
      ['git checkout HEAD && git reset --hard HEAD~1', repo],
      ['git checkout a.txt && git reset --hard HEAD~1', repo],
      ['git checkout main && git reset --hard HEAD@{1}', wt],
      ['git reset HEAD@{1}', repo],
    ])
      assert.match(at(cmd, cwd), MAIN, cmd);
    for (const [cmd, cwd] of [
      [`git worktree add --detach ${turnTmp}/d main && cd ${turnTmp}/d/src && git reset --hard other`, repo],
      [`git worktree add -b x ${turnTmp}/d && cd ${turnTmp}/d/src && git commit --amend --no-edit`, repo],
      ['git checkout -b fix && cd src && git commit --amend --no-edit', repo],
      ['git switch main; git switch -; git commit --amend --no-edit', wt],
      ['git switch main; git log -1; cd src; git switch -; git reset --hard other', wt],
      ['git switch main; git switch -; git commit --amend --no-edit', side],
      // A branch it can't read, or that the call has yet to make, is no reason to refuse.
      ['git checkout "$B" && git commit --amend --no-edit', repo],
      ['git branch zz && git checkout zz && git commit --amend --no-edit', repo],
      ['git fetch origin pull/5/head:pr5 && git switch pr5 && git commit --amend --no-edit', repo],
      ['git reset --hard HEAD@{0}', repo],
      [`rm -rf lib; git clone -q ${repo} lib; (cd lib; git checkout -q main); git commit -a --amend --no-edit`, wt],
      // A worktree made again where one was, and a switch in one the call made.
      [`git worktree remove --force ${side} && git worktree add --detach ${side} other && cd ${side} && git commit --amend --no-edit`, repo],
      [`git worktree add -f ${turnTmp}/n main && cd ${turnTmp}/n && git checkout other && git commit --amend --no-edit`, repo],
      // A copy that drops the worktree's link is a folder of its own.
      [`cp -r ${wt} ${turnTmp}/c; cd ${turnTmp}/c; rm .git; git init -q -b main; git remote add origin /x`, wt],
      [`cp -r ${wt} ${turnTmp}/c && rm -f ${turnTmp}/c/.git && cd ${turnTmp}/c && git init -q && git branch -f main x`, wt],
    ])
      assert.equal(at(cmd, cwd), 'passes', cmd);
    assert.match(at(`cp -r ${wt} ${turnTmp}/c; cd ${turnTmp}/c; rm a.txt; git remote add up /x`), REMOTE);
    assert.match(at(`git worktree remove --force ${side}; git worktree add -f ${side} main && cd ${side} && git reset --hard other`), MAIN);
    assert.match(at(`ln -s ${wt} ${turnTmp}/v2 && cd ${turnTmp}/v2 && git checkout main && git reset --hard other`), MAIN);
    assert.match(at(`ln -s ${wt} ${turnTmp}/v2 && git -C ${turnTmp}/v2/src checkout main && git reset --hard other`), MAIN);
    // One an earlier call left, taken away or made over in this one.
    sh(`cp -r ${wt} ${turnTmp}/old`);
    for (const gone of [
      `rm -rf ${turnTmp}/old && git clone -q ${repo} ${turnTmp}/old && cd ${turnTmp}/old`,
      `cd ${turnTmp}/old && rm -rf .git && git init -q`,
      `mkdir ${turnTmp}/p && cp -r ${wt} ${turnTmp}/p/c; rm -rf ${turnTmp}/p; git clone ${repo} ${turnTmp}/p/c && cd ${turnTmp}/p/c`,
      `rm ${link}; git clone ${repo} ${link}; cd ${link}`,
      `rm -rf ${turnTmp}/v/*; git clone ${repo} ${link}; cd ${link}`,
      `rm -rf demo && git init -q demo && cd demo`,
      `for d in x demo; do rm -rf $d; git clone -q -b other ${repo} $d; done; cd demo`,
      'cd src && git init -q',
      'cd src && git init -qb main',
      `git clone ${repo}/.git; cd repo`,
    ])
      assert.equal(at(`${gone} && git remote add up /x`), 'passes', gone);
    for (const still of [
      `cd ${turnTmp}/old`,
      `rm -rf ${turnTmp}/old; cp -r ${wt} ${turnTmp}/old; cd ${turnTmp}/old`,
      `rm -rf ${wt}/src; mkdir ${wt}/src; cd ${wt}/src`,
      `rm -rf ${turnTmp}/v; mkdir ${turnTmp}/v; cp -r ${wt} ${turnTmp}/v; cd ${turnTmp}/v/9`,
      `git clone -qb main . ${turnTmp}/x`,
      `cp -a ${wt}/. ${turnTmp}/v/; cd ${turnTmp}/v`,
      `cp -r . ${turnTmp}/v && cd ${turnTmp}/v`,
      'git init -q',
      `cp -r ${wt} ${turnTmp}/old2; cd ${turnTmp}/old2; git init`,
    ])
      assert.match(at(`${still}; git remote add up /x`), REMOTE, still);
    // Back in a worktree on main since before the call.
    sh('git checkout -q other && git checkout -q main');
    assert.equal(at('git checkout - && git reset --hard HEAD~1', repo), 'passes');

    // Another name for the default branch, as origin has it.
    sh('git branch trunk && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk');
    assert.match(at('git branch -f trunk other'), /moves, rewrites or deletes trunk/);
    assert.equal(sh('git rev-parse main~0 && git remote get-url origin').toString().split('\n')[1], 'https://github.com/x/y.git', 'the test itself moved nothing');
    // The refusal says why and what to do instead.
    assert.match(at('git branch -f main other', link), new RegExp(`${repo}.*every worktree.*git clone`, 's'));
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
