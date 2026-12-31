#!/usr/bin/env bash
# Safe deploys for Citadel. Run it from a minion once its work is on main:
#   tools/deploy.sh          (--now: restart even if that cuts off running turns; only with a person's OK)
# 1. Fast-forwards the live checkout to main, runs the tests (unless tools/land.sh just ran them on that
#    same commit, DEPLOY_TESTED), and boots the new code on a spare port
#    against a copy of the database (tools/boot-check.ts). Any failure, or a kill, puts the checkout
#    back; nothing restarts.
# 2. A change to public/ only, no file of it one the server runs itself (SERVER_HELD): SIGHUP, and the server reloads its front end. No restart, no killed turns.
# 3. Anything else: queues the fixed-name restart unit, which restarts straight away (running turns
#    carry on in their own units and the new server re-attaches; it only waits while turns a restart
#    would cut off are running, see interruptible, or for 60 s on a server that is up but doesn't answer), waits up to 60 s for a healthy server, checks it is still
#    healthy 30 s later, and tags it last-good. If the new code doesn't come up or stay up, it rolls the checkout back to last-good and restarts
#    again. It reports how it went in the deploying minion's chat (failures as errors, which push) and
#    in the journal. Before restarting it copies the database to backups/pre-deploy-<commit>.db (newest
#    3 kept, rotated only after a healthy deploy), so a rollback that can't read what the new code
#    wrote can be restored by hand. No copy, no restart.
#    The restart holds the restart lock (tools/deploy-queue.sh) from the database copy until it ends, and this takes
#    it before the pull: no pull, reload or restart while another restart is still being judged (#566).
# 4. Once the new code is live (either way), pushes that commit to GitHub's main, never forced. A failed
#    push is logged and shows in the report, but the deploy stands.
# 5. --to <commit> (Roll back to last green, #1016): the same boot check and restart for an older commit of main, which
#    passed the full suite in CI, so no tests. Main stays as it is and nothing is pushed. Once it is live, <state>/bad
#    holds the commit it rolled back from, so tools/land.sh lands only a fix for it until the fix's own deploy clears it.
#    While its restart waits (for turns, up to 2 h), <state>/rolling-back has every deploy and landing refuse, and --to
#    waits for that restart's verdict, so it exits 0 only once last green is live (#1271). deploy.sh --now then only
#    lets that restart go at once.
# Every path and name can be overridden with DEPLOY_* variables, which is how it is tested on a dev copy.
set -euo pipefail

# A turn in its person's Claude container (#213) can't deploy: the land tool runs land.sh (and this) on the host.
[ "${COORDINATOR_CONTAINER:-}" != 1 ] || { echo "deploy: this turn runs in a container: land with the land tool (mcp__thread) instead" >&2; exit 1; }
LIVE=${DEPLOY_LIVE:-$HOME/claude-coordinator}
SOURCE=${DEPLOY_SOURCE:-$HOME/.local/share/claude-coordinator/projects/2/repo}
SERVICE=${DEPLOY_SERVICE:-claude-coordinator}
URL=${DEPLOY_URL:-http://127.0.0.1:8573}
DB=${DEPLOY_DB:-$HOME/.local/share/claude-coordinator/coordinator.db}
UNIT=${DEPLOY_UNIT:-cc-restart-when-idle}
IDLE_TRIES=${DEPLOY_IDLE_TRIES:-720} # 10 s apart: 2 h
BOOT_TIMEOUT=${DEPLOY_BOOT_TIMEOUT:-600} # past boot-check.ts's own limit: 180 s, three times over (its arm())
IDLE_POLL=${DEPLOY_IDLE_POLL:-10} # seconds between looks at the running turns (tests shrink it)
UNKNOWN_WAIT=${DEPLOY_UNKNOWN_WAIT:-60} # how long a restart waits on a server that is up but doesn't answer
NOW=${DEPLOY_NOW:-} # set: restart without waiting for interruptible turns (--now)
TO='' # --to <commit>: roll back to it (#1016)
PIN=${DEPLOY_PIN:-} # the queued restart of a roll back: the commit it rolls back from, for <state>/bad once it is live
WANT=${DEPLOY_TARGET:-} # and the commit it rolls back to (#1271)
HEALTHY_WAIT=${DEPLOY_HEALTHY_WAIT:-60} # a start answers in ~1 s; one that migrates waits for it: dropping events_old took 12-29 s on copies (#1169 ship 3)
HANDOVER_WAIT=${DEPLOY_HANDOVER_WAIT:-160} # a warm handover's longest: the new server's 90 s to ready + 60 s to live (src/handover.ts)
SETTLE=${DEPLOY_SETTLE:-30} # after the first healthy answer, check again this much later (#520); tests use fractions
RESTART_WAIT=${DEPLOY_RESTART_WAIT:-900} # the longest a deploy watches a restart under way, as long as the next one waits for its lock (deploy-queue.sh)
REPORT_WAIT=${DEPLOY_REPORT_WAIT:-30} # seconds to wait for the server to take a deploy report
REPORT_RETRY=${DEPLOY_REPORT_RETRY:-60} # and how long to keep trying one that never reached it
REMOTE=${DEPLOY_REMOTE-origin} # set it empty to skip the push (dev copies)
BACKUPS=${DEPLOY_BACKUPS:-3} # pre-deploy copies of the database to keep
HOLD=${DEPLOY_PRESSURE_HOLD:-600} # the longest a restart waits for a starved box, then it goes anyway (#1417)
# The starved line is src/pressure.ts's (and citadel-heavy's): "some avg60" CPU pressure at 50 % with the cores busy too (look_cores), memory at 20 %.
MAX_CPU=${CITADEL_HEAVY_MAX_PRESSURE:-50} MAX_MEM=${CITADEL_HEAVY_MAX_MEM_PRESSURE:-20}
# Tests only (test/deploy.test.ts, test/land-deploy.test.ts, test/land-recover-fixture.ts), so their waits take tenths of a second. Only tests set these
# (scriptEnv drops every DEPLOY_* a person exports), and the queued restart unit is never handed them.
HEALTH_TIMEOUT=${DEPLOY_TEST_HEALTH_TIMEOUT:-3} # seconds one /api/health ask waits for its answer
HEALTH_POLL=${DEPLOY_TEST_HEALTH_POLL:-1} # seconds before each of healthy()'s HEALTHY_WAIT asks
LIVE_GRACE=${DEPLOY_TEST_LIVE_GRACE:-15} # seconds a deploy watches for live past its restart's own waits
LIVE_POLL=${DEPLOY_TEST_LIVE_POLL:-1} # seconds between a deploy's looks for live; a test's fraction keeps the watch's length (#1615)
IDLE_RECHECK=${DEPLOY_TEST_IDLE_RECHECK:-2} # seconds the restart waits before it asks again that no turn started (#1615)
REPORT_PAUSE=${DEPLOY_TEST_REPORT_PAUSE:-} # set: every pause between a report's tries, in place of the 1, 2, 4 s backoff
PSI_CPU=${DEPLOY_TEST_PSI_CPU:-/proc/pressure/cpu} PSI_MEM=${DEPLOY_TEST_PSI_MEMORY:-/proc/pressure/memory} # the box's pressure files (#1417)
PROC=/proc; [ -z "${DEPLOY_TEST_PSI_CPU:-}" ] || PROC=${DEPLOY_TEST_PROC:-/nowhere} # look_cores's; a made-up pressure never meets the real cores

say() { echo "deploy: $*" >&2; }
git_live() { git -C "$LIVE" "$@"; }
short() { git_live log -1 --format='%h "%s"' "$1"; }

# For land.sh's timing line (#565): "queued <t>" once the restart is queued or the front end reloaded, "live <t>" once
# it is live, in the file land.sh names in DEPLOY_TIMES (trusted with DEPLOY_LOCKED only). Never fails the deploy.
TIMES=
mark() { [ -z "$TIMES" ] || { echo "$1 $(date +%s)" >>"$TIMES"; } 2>/dev/null || true; }

# A line in the scheme's retro log, as tools/land.sh's retro_log writes it (the same header: test/land.test.ts pins
# it). The queued restart's timing line goes there. Best effort: any failure is swallowed.
retro_log() { (
  set +eu
  [ -n "${COORDINATOR_SHARED_DIR:-}" ] || exit 0
  dir=$COORDINATOR_SHARED_DIR/retro-log/$(date -u +%F)
  mkdir -p "$dir" || exit 0
  [ -e "$dir/land.md" ] || printf '%s\n\n' '# Retro log: land.sh' 'Written by tools/land.sh, tools/run-tests.sh and the queued restart in tools/deploy.sh (no session id, so one file per day). One line per rebase conflict, per landing that fell back from CI to the suite on perigee, per test file that failed in a land or deploy run and passed alone (flake), and per fresh CI run after a red of flakes only (flake rerun: green, red, no answer or not started), a `broken test` line per file tools/known-flakes.ts calls a broken test, not a flake (#1487), and per fresh CI run after one cut off before any test failed (cut-off rerun, the same results), and a `bisect run` line per CI run of a red train'"'"'s bisect that gave a verdict. A `smoke` line per landing the smoke check refused before the line (#1012: what failed, its seconds; no timing line for it). Phase times in whole seconds (#565), - for a phase never reached: a `timing` line per landing that got in line, landed or not (line: waiting for the deploy lock; rebase; ci-queue: until a runner took the job; ci-run; fallback: the wait for a CI that gave no answer + the suite on perigee; deploy: pull, boot check and tests if any, until the restart was queued or the front end reloaded; live: from then until the deploy saw it live, the restart'"'"'s settle check included), and a `restart` line per queued restart (idle-wait: for the turns it would cut off and the lock; backup: the database copy; healthy: restart to the first healthy answer; settle: the check after it; then restart or handover: how the new server took over, #1170; then the outcome, and held <n> s for a starved box when it waited for one, #1417).' >>"$dir/land.md"
  printf -- '- %sZ · %s\n' "$(date -u +%T)" "$1" >>"$dir/land.md"
) >/dev/null 2>&1 || true; }

# A field of the running server's /api/health, or nothing if it doesn't answer (or predates it).
# kit/, tools/ and public/ files the server process imports, itself or through another, and keeps in memory, so a change
# to one still restarts (#1416, #3173); test/deploy.test.ts checks this list against the imports.
SERVER_HELD="tools/heavy-ci.ts kit/skills/critique/scripts/ui-measure.mjs kit/skills/contraption-ui/new-app/new-app.ts
public/approval-words.js public/briefs.js public/eventcut.js public/machine-setup.js public/machine-sync.mjs
public/model-table.js public/progress.js public/propfilter.js public/reorder.js public/role-setup.js
public/schemecounts.js public/shipping.js public/ui/markdown.js public/ui/marks.js"

health() {
  curl -fsS --max-time "$HEALTH_TIMEOUT" "$URL/api/health" 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[process.argv[1]]??"")}catch{}})' "$1" || true
}

# frontend if every file changed between two commits is under public/, none if nothing changed, light if every one
# is in tools/lanes' light lane as <from> has it (#753: no server code reads them; the tests that do run at ship time, #1864), server otherwise (and
# whenever the running commit is unknown, or a file is SERVER_HELD). Files under test/ are judged apart (#1416): the running server never reads
# them, so test/ next to public/ is frontend, and test/ alone or with light files is tests: no boot check and no
# restart, but the tests run as for any change (land.sh doesn't always test the exact commit). repin: only kit/, tools/
# (and public/) beyond those: tested and boot-checked, then a SIGHUP re-pins turn files.
change_kind() {
  local dir=$1 from=$2 to=$3 files rest
  if [ -z "$from" ] || ! git -C "$dir" cat-file -e "$from^{commit}" 2>/dev/null; then echo server; return; fi
  files=$(git -C "$dir" diff --no-renames --name-only "$from" "$to")
  if [ -z "$files" ]; then echo none; return; fi
  rest=$(grep -v '^test/' <<<"$files" || true)
  if [ -z "$rest" ] || { [ -x "$dir/tools/lane.sh" ] && [ "$(cd "$dir" && tools/lane.sh "$from" <<<"$rest" | cut -d' ' -f1)" = light ]; }; then
    if [ "$rest" = "$files" ]; then echo light; else echo tests; fi
  elif grep -qxF -f <(printf '%s\n' $SERVER_HELD) <<<"$rest"; then echo server
  elif ! grep -qv '^public/' <<<"$rest"; then echo frontend
  elif ! grep -qvE '^(public|kit|tools)/' <<<"$rest"; then echo repin
  else echo server; fi
}

STATE=""
init_state() {
  STATE=$(git_live rev-parse --absolute-git-dir)/cc-deploy
  mkdir -p -m 700 "$STATE"
}

# Post a deploy report in one minion's chat: ok, warn (live, but something needs a look: shows as an
# error and notifies) or fail. ok and warn dismiss a minion in pending-deploy.
# A server just restarted can take a while to answer (#520: 10 s stalls, so the old 10 s limit gave up on
# reports it then posted), so each try waits REPORT_WAIT s. One that never reached the server (dropped, or a
# 5xx, or no connection made in time) goes again with backoff for about a minute; one sent with no answer
# in time doesn't, since the server has it queued and a second would post twice.
post_report() {
  local api=$1 token=$2 ticket=$3 ok=$4 text=$5 body out code connected rc left pause=1 start=$SECONDS
  body=$(node -e 'const k=process.argv[1];console.log(JSON.stringify({ok:k!=="fail",warn:k==="warn",text:process.argv[2]}))' "$ok" "$text")
  while :; do
    rc=0
    out=$(curl -sS -o /dev/null -w '%{http_code} %{time_connect}' --max-time "$REPORT_WAIT" -X POST "$api/api/tickets/$ticket/deploy" \
      -K - -H 'Content-Type: application/json' -d "$body" 2>/dev/null <<<"header = \"Authorization: Bearer $token\"") || rc=$? # the token on stdin: a command line is readable by every process
    read -r code connected <<<"$out"
    [ "$rc" = 0 ] && [ "${code:0:1}" = 2 ] && return 0
    # curl's 28 is any timeout: only one after the connection was made means the server has the report.
    if [ "$rc" = 28 ] && [ "${connected//[0.]/}" != "" ]; then
      say "no answer from the server within $REPORT_WAIT s to the report for minion $ticket's chat; it likely still arrives"
      return 0
    fi
    [ "$rc" = 0 ] && [ "${code:0:1}" != 5 ] && break
    left=$((REPORT_RETRY - (SECONDS - start)))
    [ "$left" -gt 0 ] || break
    sleep "${REPORT_PAUSE:-$((pause < left ? pause : left))}"
    pause=$((pause * 2))
  done
  say "could not post the report to minion $ticket's chat ($([ "$rc" = 0 ] && echo "HTTP $code" || echo "curl exit $rc"))"
}

# Live already, so the minion running this deploy hears now (and is dismissed when its turn ends).
report_me() {
  if [ -n "${COORDINATOR_TICKET:-}" ] && [ -n "${COORDINATOR_TOKEN:-}" ]; then
    post_report "${COORDINATOR_API:-$URL}" "$COORDINATOR_TOKEN" "$COORDINATOR_TICKET" "${2:-ok}" "$1"
  fi
}

# A deploy whose range (<from> <to>) changes a kit template schemes copy (land.sh, guard.sh, pre-push, ponytail.md)
# tells the Taskmaster in one message, as the deploying minion (a deploy run by hand only prints it), with the schemes
# whose tools/land.sh now differ (tools/kit-land-drift.sh, #602). The server syncs them itself (src/kit-sync.ts, #1100):
# and ships them on a standing go (#2833), so the message only says that is coming. Sent once the tests and the boot check passed. Best effort: it never
# stops a deploy.
# shortcut: a restart that is then rolled back has still sent it; the list is only ever read as "sync these".
kit_land_drift() {
  local changed list text body
  changed=$(git_live diff --name-only "$1" "$2" -- kit/skills/scheme-setup/templates/{land.sh,guard.sh,pre-push,ponytail.md} 2>/dev/null) || return 0
  [ -n "$changed" ] || return 0
  list=$("$LIVE/tools/kit-land-drift.sh" "$(dirname "$(dirname "$SOURCE")")" 2>&1) || { say "the kit's scheme files changed, but the land.sh drift check failed: $list"; return 0; }
  # Only land.sh is a byte copy: a change to the adapted files may still be a sync for the server to make.
  if [ -z "$list" ] && [ "$changed" = kit/skills/scheme-setup/templates/land.sh ]; then
    say "the kit's land.sh changed; every scheme's tools/land.sh already matches it"
    return 0
  fi
  [ -n "$list" ] || list='(none; the change is in the files schemes adapt)'
  say "the kit's scheme files changed; the server syncs and ships them by itself. Schemes whose tools/land.sh differ: $(tr '\n' ';' <<<"$list" | sed 's/;$//; s/;/; /g')"
  [ -n "${COORDINATOR_TICKET:-}" ] && [ -n "${COORDINATOR_TOKEN:-}" ] || return 0
  text="tools/deploy.sh: $(short "$2") changes the kit's scheme files (kit/skills/scheme-setup/templates/: land.sh, guard.sh, pre-push or ponytail.md): the server syncs and ships them by itself (#1100, #2833). Within 10 minutes it merges the change into every scheme that is behind, keeping each scheme's own edits, runs each one's quick check, and ships every green one through its own land script on the standing go (docs/adr/0015-kit-files-sync-themselves.md), with one line in Citadel's Taskmaster chat saying which ship and which don't. A card comes only where a person is needed. Start no sync minions. Schemes whose tools/land.sh differ now (project number, repo):
$(sed 's/^/- /' <<<"$list")"
  body=$(node -e 'console.log(JSON.stringify({text:process.argv[1]}))' "$text")
  curl -fsS -o /dev/null --max-time "$REPORT_WAIT" -X POST "${COORDINATOR_API:-$URL}/api/tickets/$COORDINATOR_TICKET/coordinator" \
    -K - -H 'Content-Type: application/json' -d "$body" 2>/dev/null <<<"header = \"Authorization: Bearer $COORDINATOR_TOKEN\"" ||
    say "could not tell the Taskmaster about the drifted land.sh copies (above)"
}

# What the landings waiting in line see of the queued restart, which holds the lock with no ticket (deploy-queue.sh).
restart_phase() {
  local stat
  stat=$(cat "/proc/$$/stat") && stat=${stat##*) } || return 0
  # shellcheck disable=SC2206
  stat=($stat)
  printf '%s\n' "$$ ${stat[19]}" "$1 since $(date +%H:%M)" >"$STATE/restart.tmp" && mv -f "$STATE/restart.tmp" "$STATE/restart"
}

# Tell the minions that asked for this deploy, and the journal. $1 is ok, warn or fail. All at once (#553): the
# restart still holds its lock here (letting go first would let the next deploy find this unit "already" queued,
# with its restart behind it), and a server that is down costs REPORT_RETRY s a report, which one after another
# outlasted the landings waiting in line.
# A minion whose own commit is older than what this restart was for hears which was its own (#553 M11): the report is
# about the tip, and the failure may be in either. The commits are in reporter-commits ("<ticket> <commit>"), not a field of
# reporters, which a restart queued by an older copy of this file reads as three fields.
report() {
  local ok=$1 text=$2 api token ticket mine tip own
  case "$ok" in ok) say "$text" ;; warn) say "WARNING: $text" ;; *) say "FAILED: $text" ;; esac
  [ -f "$STATE/reporters" ] || return 0
  restart_phase "posting its reports"
  tip=${R_TARGET:-$(git_live rev-parse HEAD)}
  while read -r api token ticket; do
    mine=$(awk -v t="$ticket" '$1 == t { c = $2 } END { print c }' "$STATE/reporter-commits" 2>/dev/null) || mine=
    own=
    [ -z "$mine" ] || [ "$mine" = "$tip" ] || own=" This restart was for your $(short "$mine") and the newer commits up to $(short "$tip")."
    post_report "$api" "$token" "$ticket" "$ok" "$text$own" &
  done < <(tac "$STATE/reporters" | sort -su -k3,3) # one note per minion, with the newest of its turns' tokens
  wait
  rm -f "$STATE/reporters" "$STATE/reporter-commits"
}

# Push live commit $1 to $REMOTE's main, so GitHub matches what runs and keeps a copy off the box.
# Never forced: if GitHub's main has commits that aren't live, git rejects it and we only report that.
# Prints a sentence to add to the deploy's report; a failed push returns 1 (a warn report), but never
# fails the deploy.
push_github() {
  [ -n "$REMOTE" ] || return 0
  local out why fix=""
  # Main goes out as the box's own gh login, not the GitHub account of the turn that ran the deploy (#182).
  # --no-verify: .githooks/pre-push refuses every push to main on purpose; this is the one meant to make it.
  if out=$(env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/gh" GIT_TERMINAL_PROMPT=0 timeout 60 git -C "$LIVE" push -q --no-verify "$REMOTE" "$1:refs/heads/main" 2>&1); then
    say "pushed $(git_live rev-parse --short "$1") to $REMOTE main"
    echo " Pushed to GitHub."
    return 0
  fi
  if grep -qE '\[rejected\]|non-fast-forward|fetch first' <<<"$out"; then
    why="its main has commits that aren't live, so nothing was forced"
    fix="GitHub main has diverged: a person needs to look."
  else
    # git's first fatal/error line names the cause; the last line is often just advice.
    why=$(awk '/^(fatal|error):/ && !e {e=$0} NF {l=$0} END {print e != "" ? e : l != "" ? l : "no answer within 60 s"}' <<<"$out")
    grep -qiE 'could not read Username|Authentication failed|Invalid username|error: 40[13]|Permission denied' <<<"$out" &&
      fix="GitHub refused the login: run gh auth status as $(id -un) and log in again if it has expired."
  fi
  local msg="Not pushed to GitHub: $why. The next deploy will retry.${fix:+ $fix}"
  say "$msg"
  logger -t "$UNIT" -- "$msg" 2>/dev/null || true
  echo " $msg"
  return 1
}

running_minions() {
  (cd /tmp && node -e "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync(process.argv[1],{readOnly:true}).prepare(\"select count(*) c from tickets where status='running'\").get().c)" "$DB") 2>/dev/null || echo '?'
}

# Running turns a restart would cut off: those not in a unit of their own. A server from before turn
# units doesn't say, and every one of its turns would be cut off; a server that is down has none left.
# One that doesn't answer while its unit is still up (slow or stuck) is not down: ? keeps the wait going, but only
# for DEPLOY_UNKNOWN_WAIT s (60) of unbroken silence (#553): after that the restart goes ahead.
interruptible() {
  local n
  n=$(health interruptible)
  if [ -n "$n" ]; then echo "$n"
  elif [ -n "$(health ok)" ]; then running_minions
  elif systemctl --user is-active -q "$SERVICE" 2>/dev/null; then echo '?'
  else echo 0; fi
}

# The units of the turns this server runs (src/runner.ts names them after its data dir).
turn_units() {
  local tag
  tag=$(printf %s "$(dirname "$DB")/run/turns" | sha256sum | cut -c1-8)
  echo "citadel-turn-$tag-*"  # a wrapper's .service or, since #1343, a supervisor turn's .scope
}

# Drop the contraption turn audit (#844) from database copy $1: it holds players' words for 14 days only, so
# no copy keeps it (#850). secure_delete zeroes the freed pages, so no trace is left without a second VACUUM.
strip_audit() {
  [ "$(sqlite3 "$1" "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'contraption_turn_audit'")" = 0 ] && return 0 # a probe that errors falls through, and the DELETE fails the copy
  sqlite3 "$1" "PRAGMA journal_mode = MEMORY" "PRAGMA secure_delete = ON" "DELETE FROM contraption_turn_audit" >/dev/null
}

# Copy the database to backups/pre-deploy-<commit $1>.db before the new code migrates it. Prints the
# copy's path; no database (a dev copy) prints nothing. A copy already there stays: a retry after a
# rollback would otherwise replace the clean copy with what the failed code left. VACUUM INTO copies in
# one read transaction: sqlite3's .backup steps 100 pages at a time and restarts on every write the
# live server makes in between, so on a busy box it ran for minutes (#497). The copy is set back to WAL
# like the live file, so restoring it by hand is a drop-in.
backup_db() {
  [ -f "$DB" ] || return 0
  local dir out tmp
  dir=$(dirname "$DB")/backups
  out=$dir/pre-deploy-$(git_live rev-parse --short "$1").db || return 1
  echo "$out" # first, so a copy that fails still names its file
  if [ ! -e "$out" ]; then
    tmp=$dir/.pre-deploy.db.tmp
    (umask 077 && mkdir -p "$dir" && rm -f "$tmp" && sqlite3 "$DB" ".timeout 30000" "VACUUM INTO '$tmp'" && strip_audit "$tmp" && sqlite3 "$tmp" "PRAGMA journal_mode = WAL" >/dev/null && mv -f "$tmp" "$out") || { rm -f "$tmp"; return 1; }
  fi
}

# Keep the newest $BACKUPS pre-deploy copies. Only after a healthy deploy, so fixing forward after a
# failed one never rotates out the clean copy its report named.
rotate_backups() {
  { ls -1t "$(dirname "$DB")"/backups/pre-deploy-*.db 2>/dev/null || true; } | tail -n +$((BACKUPS + 1)) | xargs -r rm -f -- || true
}

# Wait up to HEALTHY_WAIT s for the service to answer healthy from commit $1.
healthy() {
  for _ in $(seq "$HEALTHY_WAIT"); do
    sleep "$HEALTH_POLL"
    [ "$(health commit)" = "$1" ] && systemctl --user is-active -q "$SERVICE" && return 0
  done
  return 1
}

main_pid() { systemctl --user show -p MainPID --value "$SERVICE" 2>/dev/null || true; }

# A warm handover (#1170, src/handover.ts): the running server starts commit $1's code beside itself and hands it the
# socket, so open pages and turns' calls never wait out a restart. 0 once another process answers from $1. 1 when it's
# off ($STATE/no-handover), the running server predates it, or it refused or ran past HANDOVER_WAIT: the old server
# is still serving then (or systemd is restarting it), and the caller restarts as before.
handover() {
  if [ -e "$STATE/no-handover" ]; then say "warm handover is off ($STATE/no-handover), so restarting"; return 1; fi
  case $(health handover) in ready | "refused "*) ;; *) return 1 ;; esac # an older server has no handover field
  # The new server takes the old one's environment: an env file edited since the last cold restart needs systemd to read it.
  local envf
  envf=$(systemctl --user show -p EnvironmentFiles --value "$SERVICE" 2>/dev/null | head -n 1 | sed 's/ (.*//') || true
  if [ -f "$envf" ] && [ ! "$STATE/cold-restart" -nt "$envf" ]; then say "$envf changed since the last restart, so restarting"; return 1; fi
  local old t0 st at deadline=$((SECONDS + HANDOVER_WAIT))
  old=$(main_pid) t0=$(date +%s%3N)
  systemctl --user kill -s USR2 --kill-whom=main "$SERVICE" || return 1
  while [ "$SECONDS" -lt "$deadline" ]; do
    sleep "$HEALTH_POLL"
    [ "$(main_pid)" != "$old" ] && [ "$(health commit)" = "$1" ] && return 0
    st=$(health handover)
    if [[ $st == "refused "* ]]; then
      at=${st#refused } at=${at%% *}
      if [ "$at" -ge "$t0" ]; then say "warm handover refused: ${st#refused * }, so restarting"; return 1; fi
    fi
  done
  say "warm handover didn't finish in ${HANDOVER_WAIT} s, so restarting"
  return 1
}

# Restart the service (with $2 = warm, by a warm handover if it takes) and wait for it to answer healthy from
# commit $1 (else 1), then again SETTLE s later
# from the same process (else 2): a server can answer once and die in its first minute, and systemd's
# Restart=always would bring it back healthy-looking (#520). The second check gets the same wait, as that
# first minute is slow (re-attaching turns, startup checks) and slow isn't down.
restart_healthy() {
  R_UP='' R_SETTLED='' R_HOW=restart # for the restart's timing line
  if [ "${2-}" = warm ] && handover "$1"; then R_HOW=handover
  else touch "$STATE/cold-restart"; systemctl --user restart "$SERVICE" || return 1; fi
  healthy "$1" || return 1
  R_UP=$(date +%s)
  local pid
  pid=$(main_pid)
  sleep "$SETTLE"
  healthy "$1" && [ "$(main_pid)" = "$pid" ] || return 2
  R_SETTLED=$(date +%s)
}

# The queued restart's line in the retro log (#565), when it ends however it ends.
restart_timing() (
  set +eu
  local now up settled
  now=$(date +%s)
  span() { if [ -n "$1" ]; then echo $((${2:-$now} - $1)); else echo -; fi; } # <start> [<end>, else now]; - if it never started
  read -r up settled <<<"${R_FIRST-$R_UP $R_SETTLED}"
  retro_log "restart · ${R_COMMIT:-$(git_live rev-parse --short HEAD)} · idle-wait $(span "$R_START" "$R_LOCK") · backup $(span "$R_LOCK" "$R_BACKUP") · healthy $([ -n "$up" ] && span "$R_RESTART" "$up" || echo -) · settle $([ -n "$settled" ] && span "$up" "$settled" || echo -) · ${R_FIRST_HOW:-${R_HOW:-restart}} · $R_OUT${R_HOLD:+ · $R_HOLD}"
) >/dev/null 2>&1

# How many running turns a restart would cut off ($1), and which (#584): "2 running turns (Citadel #412 Usage bar,
# Citadel Taskmaster)". The server gives the turns' minion ids, not names (/api/health answers without a login, and the
# minions list shows a scheme only to its members), so the names come from the database: 5 at most, then how many
# more, then the server jobs the count holds besides turns. An older server that gives no ids, or a database that
# can't be read, leaves the count alone.
turns() {
  local names
  if [ "$1" = 1 ]; then printf '1 running turn'; else printf '%s running turns' "${1:-some}"; fi
  names=$(curl -fsS --max-time "$HEALTH_TIMEOUT" "$URL/api/health" 2>/dev/null | (cd /tmp && node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const h = JSON.parse(s), ids = h.interruptibleTurns;
      if (!Array.isArray(ids)) return;
      const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true });
      const q = db.prepare("select t.kind, t.number, t.title, p.name from tickets t left join projects p on p.id = t.project_id where t.id = ?");
      const named = ids.map((id) => q.get(Number(id))).filter(Boolean)
        .map((t) => `${t.name ?? "?"} ${t.kind === "coordinator" ? "Taskmaster" : `#${t.number} ${String(t.title).replace(/\s+/g, " ").trim().slice(0, 40)}`}`);
      const more = ids.length - Math.min(named.length, 5), jobs = (Number(h.interruptible) || 0) - ids.length;
      const out = [...named.slice(0, 5), ...(more > 0 ? [`${more} more`] : []), ...(jobs > 0 ? [`${jobs} server job${jobs === 1 ? "" : "s"}`] : [])];
      if (out.length) console.log(out.join(", "));
    });' "$DB") 2>/dev/null || true)
  if [ -n "$names" ]; then echo " ($names)"; else echo; fi
}

# Sets $cores: "idle" with under 3/4 of them in use since the last look at /proc/stat, 5 to 60 s ago by its own ticks, else "busy";
# empty until two looks have measured it, "busy" when it can't be read. src/pressure.ts's coresLook (#2988: a container held to its
# own CPU cap reads as pressure on an idle box; #3093: so does the load after a burst of tasks). $used: the percent in use.
cores='' cores_at='' used=''
look_cores() {
  local f n v ticks all=0 idle was_all was_idle was
  n=$(grep -c '^cpu[0-9]' "$PROC/stat" 2>/dev/null) || n=0
  read -ra f < <(grep -m 1 '^cpu ' "$PROC/stat" 2>/dev/null) || f=()
  if [ "$n" = 0 ] || [ ${#f[@]} -lt 9 ]; then cores=busy cores_at=; return 0; fi
  for v in "${f[@]:1:8}"; do all=$((all + v)); done
  idle=$((f[4] + f[5])) was=$cores_at
  read -r was_all was_idle <<<"$was" || true
  ticks=$((all - ${was_all:-0}))
  [ -z "$was" ] || [ "$ticks" -le $((-500 * n)) ] || [ "$ticks" -ge $((500 * n)) ] || return 0
  cores_at="$all $idle"
  if [ -z "$was" ] || [ "$ticks" -lt 0 ] || [ "$ticks" -gt $((6000 * n)) ]; then cores=; return 0; fi
  used=$(((ticks - idle + was_idle) * 100 / ticks))
  if [ $(((ticks - idle + was_idle) * 4)) -lt $((ticks * 3)) ]; then cores=idle; else cores=busy; fi
}

# "CPU pressure 63%" while the box is starved by src/pressure.ts's line, else nothing. No pressure file: not starved.
starved() {
  local name f max v
  for name in CPU memory; do
    if [ "$name" = CPU ]; then f=$PSI_CPU max=$MAX_CPU; else f=$PSI_MEM max=$MAX_MEM; fi
    [[ $(grep -m1 '^some' "$f" 2>/dev/null) =~ avg60=([0-9]+) ]] || continue
    v=$((10#${BASH_REMATCH[1]}))
    [ "$v" -ge "$max" ] || continue
    [ "$name" = memory ] || [ "$cores" != idle ] || continue
    echo "$name pressure $v%"
    return 0
  done
}

# "live by about 14:05 PST": a starved restart's latest go (<state>/hold's first field) plus a minute to come up.
live_by() { echo "live by about $(TZ=America/Los_Angeles date -d "@$(($1 + 60))" '+%H:%M %Z')"; }

# The starved-box hold (#1417): once no turn would be cut off, a starved box holds the restart, at most HOLD s in all
# (held_total carries the stretches a running turn broke up, so a box that stays starved while turns keep starting
# can't hold it for good), then it goes anyway and says so. A roll back, an urgent fix's restart (<state>/urgent: LAND_URGENT
# or LAND_FIX, the land tool's outage: true or fix: true) and one while lands wait for a fix (<state>/bad) never wait; --now skips the whole wait loop.
# Returns 0 while it holds. <state>/hold ("<latest go> <why>") tells the deploy and the riders when it expects to go.
held_since='' held_total=0 measured='' R_HOLD=''
# Ends a hold that didn't run out: the box eased, or a turn started (its own wait follows, and a later starved look holds
# again with what is left of HOLD). The report gives every stretch together (#3093).
unhold() {
  rm -f "$STATE/hold"
  [ -z "$held_since" ] || { held_total=$((held_total + SECONDS - held_since)); R_HOLD="held $held_total s for a starved box"; }
  held_since=''
}
hold() {
  local why
  if [ -n "$PIN" ] || [ -e "$STATE/urgent" ] || [ -s "$STATE/bad" ] || ! why=$(starved) || [ -z "$why" ]; then
    unhold
    return 1
  fi
  # The cores aren't measured yet: one more look at the turns first, then what is known decides.
  if [ -z "$cores$held_since$measured" ] && [[ $why = CPU* ]]; then measured=1; return 0; fi
  if [ -z "$held_since" ] && [ "$held_total" -lt "$HOLD" ]; then
    held_since=$SECONDS
    echo "$(($(date +%s) + HOLD - held_total)) $why" >"$STATE/hold"
    say "the box is starved ($why), so the restart waits for it to ease, at most $(((HOLD - held_total) / 60)) min, then goes anyway"
  fi
  local spent=$held_total
  [ -z "$held_since" ] || spent=$((spent + SECONDS - held_since))
  [ "$spent" -ge "$HOLD" ] || return 0
  R_HOLD="held $spent s for a starved box, $why, then went anyway"
  say "the box is still starved ($why) after $spent s in all: restarting anyway"
  held_since=''
  rm -f "$STATE/hold"
  return 1
}

# Queued as the restart unit: restart once no turn would be cut off (at once with --now) and the box isn't starved
# (hold), roll back if the new code doesn't come up or stay up.
restart() {
  case "$0" in */cc-deploy/restart-*.sh) rm -f "$0" ;; esac # the unit's private copy (see deploy), never the tracked script; bash keeps reading it from the open file
  init_state
  # Its timing line (#565): epoch seconds of each step, and how it ended (any exit not given one was cut off).
  unset R_FIRST
  R_START=$(date +%s) R_LOCK='' R_BACKUP='' R_RESTART='' R_UP='' R_SETTLED='' R_COMMIT='' R_TARGET='' R_OUT=stopped
  trap 'restart_timing || true; rm -f "$STATE/restart" "$STATE/hold"; [ -z "$PIN" ] || rm -f "$STATE/rolling-back"' EXIT
  local i=0 n unknown='' told=''
  # $STATE/now: a --now deploy that found this restart already queued and waiting.
  while [ -z "$NOW" ] && [ ! -e "$STATE/now" ]; do
    look_cores
    n=$(interruptible)
    if [ "$n" = 0 ]; then
      sleep "$IDLE_RECHECK"
      n=$(interruptible)
      if [ "$n" = 0 ]; then hold || break; sleep "$IDLE_POLL"; continue; fi
    fi
    unhold # a turn runs: its wait isn't the starved box's, so the hold's note mustn't promise a time
    # A server that stays up but silent (#553: seen after a failed rollback) can't say whether a turn runs, and
    # would never say none does: after a short while that is a broken server, which a restart is the cure for.
    if [ "$n" = '?' ]; then
      unknown=${unknown:-$SECONDS}
      if [ $((SECONDS - unknown)) -ge "$UNKNOWN_WAIT" ]; then
        say "the server has not answered for $((SECONDS - unknown)) s while its unit is up, so it can't say which turns are running: restarting now"
        break
      fi
    else
      unknown=
    fi
    # Said at the start and every 15 min (#553): the wait is up to 2 h, and the journal showed nothing of it.
    if [ -z "$told" ] || [ $((SECONDS - told)) -ge 900 ]; then
      told=$SECONDS
      if [ "$n" = '?' ]; then say "the server is not answering while its unit is up; waiting at most $UNKNOWN_WAIT s for it to say which turns are running"
      else say "waiting for $(turns "$n") a restart would cut off to finish, at most $(((IDLE_TRIES - i) * 10 / 60)) min more; tools/deploy.sh --now restarts without waiting"; fi
    fi
    i=$((i + 1))
    if [ "$i" -ge "$IDLE_TRIES" ]; then
      R_OUT="gave up waiting for turns"
      report fail "Gave up after $((IDLE_TRIES * 10 / 60)) min waiting for the turns a restart would cut off (ones not in a unit of their own) to finish, so nothing restarted. The checkout is at $(short HEAD), but the server still runs $(health commit | cut -c1-7). Run tools/deploy.sh again to queue another restart, or with a person's OK, tools/deploy.sh --now."
      exit 1
    fi
    sleep "$IDLE_POLL"
  done
  unhold # a --now that ended the wait mid-hold

  # The restart lock, not the deploy lock (#566, tools/deploy-queue.sh): the next landing rebases and passes its gate
  # beside this, and takes this lock before it moves main or the checkout.
  if ! exec 7>"$STATE/restart.lock"; then # under set -e it would end here with no word to anyone (#553 F12b)
    R_OUT="could not open the restart lock"
    report fail "Could not open the restart lock $STATE/restart.lock, so nothing restarted: a person needs to look at it. The checkout is at $(short HEAD), but the server still runs $(health commit | cut -c1-7)."
    exit 1
  fi
  flock 7
  R_LOCK=$(date +%s)
  rm -f "$STATE/now" "$STATE/urgent"
  local target good saved
  restart_phase "copying the database"
  target=$(git_live rev-parse HEAD)
  # A roll back restarts on the commit it was queued for (#1271): deploy refuses while this waits, so only a hand on
  # the checkout moves it, and the restart must not take that live as the roll back, nor hold lands on its files.
  if [ -n "$PIN" ] && [ -n "$WANT" ] && [ "$target" != "$WANT" ]; then
    say "the checkout moved to $(short "$target") while this roll back's restart waited; putting it back on $(short "$WANT")"
    git_live reset -q --hard "$WANT"
    target=$WANT
  fi
  R_COMMIT=${target:0:7} R_TARGET=$target
  # The copy's own error goes in the report (#553 F12e), not only the journal.
  if ! saved=$(backup_db "$target" 2>"$STATE/backup.err"); then
    local cause
    cause=$(grep -v '^[[:space:]]*$' "$STATE/backup.err" 2>/dev/null | head -n 1 | cut -c1-200) || true
    cat "$STATE/backup.err" >&2 2>/dev/null || true
    R_OUT="no database copy"
    report fail "Could not copy the database to ${saved:-$(dirname "$DB")/backups/}${cause:+ ($cause)} before restarting on $(short "$target"), so nothing restarted. The checkout is at $(short "$target"), but the server still runs $(health commit | cut -c1-7). Free some disk or fix the copy, then run tools/deploy.sh again."
    exit 1
  fi
  cat "$STATE/backup.err" >&2 2>/dev/null || true # what the copy said, for the journal, as before
  rm -f "$STATE/backup.err"
  R_BACKUP=$(date +%s)
  [ -n "$saved" ] && say "database copied to $saved"
  say "restarting $SERVICE on $(short "$target")"
  restart_phase "restarting $SERVICE on ${target:0:7}"
  local rc=0
  R_RESTART=$(date +%s)
  restart_healthy "$target" warm || rc=$? # the rollback below restarts cold
  R_OUT=$([ "$rc" = 0 ] && echo live || echo "rolled back") R_FIRST="$R_UP $R_SETTLED" R_FIRST_HOW=$R_HOW # the rollback's restart_healthy sets them again
  if [ "$rc" = 0 ]; then
    git_live tag -f last-good "$target" >/dev/null
    rotate_backups
    if [ -n "$PIN" ]; then
      echo "$PIN $target $(date +%s) $PIN rollback" >"$STATE/bad" # the hold until the fix (#1016), as after a rolled-back restart
      echo "$target" >"$STATE/rolled-back" # the roll back's verdict (#1271): last-good moves on once the fix lands
      report ok "Rolled back to $(short "$target"): the server restarted and is healthy. Lands wait for the fix to ${PIN:0:7}."
      return 0
    fi
    rm -f "$STATE/bad"
    local pushed kind=ok
    pushed=$(push_github "$target") || kind=warn
    report "$kind" "Deployed $(short "$target"): the server restarted and is healthy.${R_HOLD:+ The restart $R_HOLD.}$pushed"
    return 0
  fi
  local why="the server did not answer healthy on it within ${HEALTHY_WAIT} s"
  [ "$rc" = 2 ] && why="the server answered healthy on it, then stopped answering or was restarted within ${SETTLE} s"
  good=$(git_live rev-parse -q --verify 'last-good^{commit}' || true)
  if [ -z "$good" ] || [ "$good" = "$target" ]; then
    R_OUT="failed, nothing to roll back to"
    report fail "Deploy of $(short "$target") failed: $why, and there is no older last-good commit to roll back to. Check journalctl --user -u $SERVICE."
    exit 1
  fi
  say "rolling back to last-good $(short "$good")"
  restart_phase "rolling back to ${good:0:7}"
  git_live reset -q --hard "$good"
  # Written once the checkout is back, so land.sh finds its commit gone from it. For the deploy that waits on this restart, and for the landings after it while main keeps the commit (land.sh).
  # The commit stays the first one that failed while it is still part of what failed now: a landing on top of it
  # that is rolled back too goes off main again, and the first is what main still holds.
  # A roll back that didn't come up goes back to what ran, which main still holds: nothing to hold lands for.
  if [ -z "$PIN" ]; then
    local held=
    [ ! -s "$STATE/bad" ] || read -r held _ <"$STATE/bad" || true
    { [ -n "$held" ] && git_live merge-base --is-ancestor "$held" "$target" 2>/dev/null && ! git_live merge-base --is-ancestor "$held" "$good" 2>/dev/null; } || held=$target
    echo "$held $good $(date +%s) $target" >"$STATE/bad"
  fi
  # Code from before turn units can't re-attach: it would resume turns that still run. Stop them, so
  # it resumes them alone.
  # (The wrapper is turn-wrapper.mjs since #1343.)
  if ! git_live cat-file -e "$good:src/turn-wrapper.ts" 2>/dev/null && ! git_live cat-file -e "$good:src/turn-wrapper.mjs" 2>/dev/null; then
    say "last-good predates turn units; stopping the running turns so it resumes them"
    systemctl --user stop "$(turn_units)" || true
  fi
  if restart_healthy "$good"; then
    report fail "Deploy of $(short "$target") failed: $why. Rolled back to last-good $(short "$good"), which is up and healthy.${saved:+ The database from before the deploy is in $saved, should the rollback have trouble with what the new code wrote.} A landing takes its commit back off main; after a deploy by hand main still has it: fix forward and deploy again. Details: journalctl --user -u $SERVICE."
  else
    R_OUT="failed, and so did the rollback"
    touch "$STATE/FAILED"
    report fail "Deploy of $(short "$target") failed: $why, and the rollback to $(short "$good") did not come up healthy either. The service is likely down: check journalctl --user -u $SERVICE.${saved:+ The database from before the deploy is in $saved.}"
  fi
  exit 1
}

deploy() {
  init_state
  # The line for the lock, shared with tools/land.sh. Sourced here, not at the top: the queued restart
  # runs a private copy of this file alone, and takes the lock outside the line.
  # shellcheck source=tools/deploy-queue.sh
  . "$(dirname "${BASH_SOURCE[0]}")/deploy-queue.sh"
  # DEPLOY_LOCKED: run by tools/land.sh, which already holds the lock on fd 9 and its place in the line. Trusted
  # (DEPLOY_TESTED with it) only when fd 9 really is this lock file: a leaked env (a test run under a deploy, a
  # nested run) must still wait in line and lock (#514).
  local inherited=
  if [ -n "${DEPLOY_LOCKED:-}" ]; then
    if [ /dev/fd/9 -ef "$STATE/lock" ]; then inherited=1 TIMES=${DEPLOY_TIMES:-}; else say "DEPLOY_LOCKED is set but fd 9 isn't the deploy lock; taking the lock"; fi
  fi
  if [ -z "$inherited" ]; then
    DEPLOY_TESTED=
    queue_lock "$STATE" "tools/deploy.sh" || exit 1
  fi
  # The restart lock too (#566), unless land.sh holds it on fd 7: a restart still being judged has its verdict first.
  if [ -z "$inherited" ] || ! [ /dev/fd/7 -ef "$STATE/restart.lock" ]; then
    restart_lock "$STATE" || exit 1
  fi
  [ -n "$inherited" ] || deploy_unchecked_back "$STATE" "$LIVE" # a deploy killed outright (#553); land.sh has done it when the lock is its own
  [ -f "$STATE/FAILED" ] && say "warning: the last rollback failed too (see journalctl --user -u $UNIT); carrying on" && rm -f "$STATE/FAILED"
  if [ -n "$(git_live status --porcelain --untracked-files=no)" ]; then
    say "$LIVE has local changes; refusing to deploy over them"
    exit 1
  fi
  # A Roll back to last green waiting for its restart (#1271): a deploy now would move the checkout under it, and that
  # restart would take this commit live as the roll back, or a SIGHUP would before it woke. Left by a killed one: gone.
  if [ -s "$STATE/rolling-back" ]; then
    local rb_to=''
    read -r _ rb_to _ <"$STATE/rolling-back" || true
    if systemctl --user is-active -q "$UNIT" 2>/dev/null && [ -n "$NOW" ]; then
      touch "$STATE/now"
      say "a Roll back to last green ($(short "$rb_to" 2>/dev/null || echo "${rb_to:0:7}")) waits for its restart as $UNIT; with --now it goes ahead at once. Nothing else deployed: deploy again once it is live"
      exit 1
    fi
    if systemctl --user is-active -q "$UNIT" 2>/dev/null; then
      say "a Roll back to last green ($(short "$rb_to" 2>/dev/null || echo "${rb_to:0:7}")) waits for its restart as $UNIT; nothing deployed. Deploy once it is live (the Releases page shows it)"
      exit 1
    fi
    rm -f "$STATE/rolling-back"
  fi
  if [ -n "$TO" ]; then
    # A landing's note first, with both locks (deploy-queue.sh): a roll back moves the checkout off the commit it names.
    main_moving_back "$STATE" "$LIVE" "$SOURCE"
    git -C "$SOURCE" merge-base --is-ancestor "$TO" main 2>/dev/null || { say "$TO isn't on main; nothing changed"; exit 1; }
    ! systemctl --user is-active -q "$UNIT" 2>/dev/null || { say "a restart is queued as $UNIT already; roll back once it has gone live"; exit 1; }
  fi

  local prev new running kind version
  prev=$(git_live rev-parse HEAD)
  # The first deploy has nothing to roll back to; what's running now is the best last-good there is.
  if ! git_live rev-parse -q --verify last-good >/dev/null && systemctl --user is-active -q "$SERVICE"; then
    git_live tag last-good "$(health commit | grep . || echo "$prev")"
  fi
  # Killed (a person's Stop, a time limit) from the pull until the restart is queued: put the checkout
  # back too, so it never sits on untested code with nothing queued.
  # $STATE/unchecked: for a kill no trap sees (SIGKILL), the next holder of the lock does the same (deploy-queue.sh).
  local boot_pid=''
  undo() { [ -z "$boot_pid" ] || kill "$boot_pid" 2>/dev/null || true; say "putting the checkout back to $(short "$prev")"; git_live reset -q --hard "$prev"; rm -f "$STATE/unchecked"; }
  trap 'undo; exit 130' INT
  trap 'undo; exit 143' TERM
  trap 'undo; exit 129' HUP
  echo "$prev" >"$STATE/unchecked"
  if [ -n "$TO" ]; then
    git_live fetch -q "$SOURCE" main
    git_live reset -q --hard "$TO"
  else
    git_live -c gc.auto=0 pull -q --ff-only "$SOURCE" main # a git gc --auto detaches and would keep the locks it inherits
  fi
  new=$(git_live rev-parse HEAD)
  running=$(health commit)
  kind=$(change_kind "$LIVE" "$running" "$new")
  if [ "$kind" = none ]; then
    trap - INT TERM HUP
    rm -f "$STATE/unchecked"
    [ -n "$TO" ] || rm -f "$STATE/bad" # a revert of the commit that was rolled back ends here: main is good again
    say "nothing to deploy: the server already runs $(short "$new")"
    mark queued
    mark live
    # The same code under a new commit (a revert of one rolled back late): take it as live, and send it to GitHub.
    local pushed='' none=ok
    if [ -z "$TO" ] && [ "$running" != "$new" ]; then
      [ "$(health reload)" != sighup ] || systemctl --user kill -s HUP --kill-whom=main "$SERVICE" || true
      [ "$(git_live rev-parse -q --verify 'last-good^{commit}')" != "$running" ] || git_live tag -f last-good "$new" >/dev/null
      pushed=$(push_github "$new") || none=warn
    fi
    report_me "Nothing to deploy: the server already runs $(short "$new").$pushed" "$none"
    return 0
  fi
  say "deploying $(short "$new") ($kind change)"

  # Put the checkout back on any failure from here until the restart is queued.
  trap undo ERR
  # DEPLOY_TESTED: the commit tools/land.sh just tested, so the same commit isn't tested twice under the lock;
  # a stray file here (an untracked test) wasn't in that run, so then it tests again.
  if [ "$kind" = light ]; then
    say "skipping the tests and the boot check: nothing changed but docs and config no test or server code reads"
  elif [ -n "$TO" ]; then
    say "skipping the tests: $(short "$new") is last green, so CI passed the full suite on it"
  elif [ "${DEPLOY_TESTED:-}" = "$new" ] && [ -z "$(git_live status --porcelain --ignored -- . ':(exclude)node_modules')" ]; then
    say "skipping the tests: land.sh just ran them on $(short "$new")"
  else
    say "running the tests"
    queue_phase "deploying: running the tests since $(date +%H:%M)"
    local trc=0
    (cd "$LIVE" && tools/run-tests.sh "$STATE/test.log" 9>&- 7>&-) || trc=$? # without the locks' fds: a run that outlives a killed deploy must not hold it
    if [ "$trc" = 3 ]; then
      say "no test ran: the test run could not write its files (the run-tests line above says which); nothing deployed"
      false
    elif [ "$trc" = 4 ]; then
      say "no test ran: the packages the tests import could not be installed (the run-tests line above says why); nothing deployed"
      false
    elif [ "$trc" != 0 ]; then
      tail -n 40 "$STATE/test.log" >&2
      say "tests failed (full log: $STATE/test.log); nothing deployed"
      false
    fi
  fi
  # A light or tests change has no server code to check, and leaves a refusing deploy's note where it is.
  if [ "$kind" != light ] && [ "$kind" != tests ]; then
    queue_phase "deploying: boot check since $(date +%H:%M)"
    say "boot check: the new code on a spare port with a copy of the database"
    # A limit from outside (#553): boot-check.ts's own is a timer, which a blocking call in the new code defeats, and a
    # check that never returns would hold the lock until a person killed it. timeout stops the check's whole process
    # group, the server and browser it started included. In the background with a wait, so a TERM here runs undo at
    # once (it stops the check) rather than after the check ends. Not as `node`: ananicy would idle it
    # (deploy/priority.md); no lock fd, as with the tests.
    local boot_rc=0 boot_since=$SECONDS
    timeout -k 10 "$BOOT_TIMEOUT" "$LIVE/tools/citadel-node" "$LIVE/tools/boot-check.ts" "$LIVE" "$DB" >"$STATE/boot.out" 9>&- 7>&- &
    boot_pid=$!
    wait "$boot_pid" || boot_rc=$?
    boot_pid=
    version=$(cat "$STATE/boot.out")
    if [ "$boot_rc" != 0 ]; then
      # 124: timeout stopped it. 137 only past the limit (its KILL after a TERM that didn't take): sooner, something else killed it.
      # For the landings behind (#646): land.sh runs this check before its CI run while the file is there. The first
      # failure's time stays.
      local hung=
      if [ "$boot_rc" = 124 ] || { [ "$boot_rc" = 137 ] && [ $((SECONDS - boot_since)) -ge "$BOOT_TIMEOUT" ]; }; then hung=1; fi
      [ -s "$STATE/refusing" ] || echo "$(date +%s) the boot check $([ -n "$hung" ] && echo hung || echo failed) on $(git_live rev-parse --short "$new")" >"$STATE/refusing" || true
      if [ -n "$hung" ]; then
        say "the boot check hung: stopped after $BOOT_TIMEOUT s, far past its own limit. That is not a verdict on the change (a failed check says what broke): run it again, and if it hangs again, look for a call in the new code that blocks the server's start. Nothing deployed"
      else
        say "boot check failed; nothing deployed"
      fi
      false
    fi
    rm -f "$STATE/refusing"
  fi
  trap - ERR INT TERM HUP
  rm -f "$STATE/unchecked"
  [ -n "$TO" ] || kit_land_drift "$prev" "$new" || true

  queue_phase "deploying: going live"
  # SIGHUP for light and tests too: it re-reads an unchanged public/ and takes the checkout's HEAD as live, so no restart.
  local same= # the front end is unchanged
  [ "$kind" = frontend ] || same=1
  # repin (#1416): only kit/ and tools/ (and public/) changed; the server re-pins on SIGHUP, so turns that start from now take them.
  if { [ "$kind" = frontend ] || [ "$kind" = light ] || [ "$kind" = tests ] || { [ "$kind" = repin ] && [ "$(health repin)" = true ]; }; } && [ "$(health reload)" = sighup ]; then
    systemctl --user kill -s HUP --kill-whom=main "$SERVICE"
    mark queued
    for _ in $(seq 10); do
      sleep 1
      # Light and tests: the front end is unchanged, so only the server's live commit says the reload took.
      if { [ -n "$same" ] && [ "$(health commit)" = "$new" ]; } || { [ -z "$same" ] && [ "$(health version)" = "$version" ]; }; then
        mark live
        git_live tag -f last-good "$new" >/dev/null
        local what="docs and config only, nothing to reload" pushed
        [ "$kind" != tests ] || what="tests, docs and config only, nothing to reload"
        [ "$kind" != repin ] || what="the server re-pinned kit/ and tools/ for turns that start from now; running turns keep theirs"
        [ -n "$same" ] || what="the server reloaded the front end ($version); open tabs reload when idle"
        say "live now: $what. No restart."
        if [ -n "$TO" ]; then
          echo "$prev $new $(date +%s) $prev rollback" >"$STATE/bad" # the hold until the fix (#1016)
          report_me "Rolled back to $(short "$new"): ${what%%;*}, no restart. Lands wait for the fix to $(short "$prev")."
          return 0
        fi
        rm -f "$STATE/bad"
        local kind=ok
        pushed=$(push_github "$new") || kind=warn
        report_me "Deployed $(short "$new"): ${what%%;*}, no restart.$pushed" "$kind"
        return 0
      fi
    done
    say "the server did not pick up the new $([ -n "$same" ] && echo commit || echo 'front end') on SIGHUP; queuing a restart instead"
  fi

  # The restart runs after this turn ends, so remember who to tell how it went, and which commit was this deploy's.
  # Only once a restart is queued (#553 M10): a line for none would go to whichever restart came next. The restart
  # reads it only once it has the lock, which this holds until below, or after its 2 h wait for turns.
  reporter() {
    if [ -n "${COORDINATOR_TICKET:-}" ] && [ -n "${COORDINATOR_TOKEN:-}" ]; then
      (umask 077 && echo "${COORDINATOR_API:-$URL} $COORDINATOR_TOKEN $COORDINATOR_TICKET" >>"$STATE/reporters" && echo "$COORDINATOR_TICKET $new" >>"$STATE/reporter-commits")
    fi
    # The ships riding this one's train hear it as it does (#1865; tools/land.sh train_reporter).
    [ -s "${DEPLOY_RIDERS:-}" ] || return 0
    (umask 077 && awk '{ print $1, $2, $3 }' "$DEPLOY_RIDERS" >>"$STATE/reporters" && awk '{ print $3, $4 }' "$DEPLOY_RIDERS" >>"$STATE/reporter-commits")
  }
  # The unit runs a private copy of the version just pulled, so a later pull or a rollback can't
  # rewrite the script under it.
  # A roll back's checkout holds an older deploy.sh: its unit runs this one (#1271), which knows DEPLOY_TARGET.
  local copy="$STATE/restart-$new-$$.sh"
  if [ -n "$TO" ]; then cp "${BASH_SOURCE[0]}" "$copy"; else cp "$LIVE/tools/deploy.sh" "$copy"; fi
  # Before the unit can start, under both locks: deploys and lands refuse while it is there and the unit runs.
  [ -z "$TO" ] || { echo "$prev $new $(date +%s)" >"$STATE/rolling-back"; rm -f "$STATE/rolled-back"; }
  local out
  [ -z "${LAND_URGENT:-}${LAND_FIX:-}" ] || touch "$STATE/urgent" # an urgent fix's restart skips the starved-box hold, this one or the one it rides (#1417)
  if out=$(systemd-run --user --collect --unit="$UNIT" --description="Restart $SERVICE (tools/deploy.sh)" \
    --setenv=DEPLOY_LIVE="$LIVE" --setenv=DEPLOY_SERVICE="$SERVICE" --setenv=DEPLOY_URL="$URL" --setenv=DEPLOY_DB="$DB" \
    --setenv=DEPLOY_IDLE_TRIES="$IDLE_TRIES" --setenv=DEPLOY_HEALTHY_WAIT="$HEALTHY_WAIT" --setenv=DEPLOY_SETTLE="$SETTLE" --setenv=DEPLOY_HANDOVER_WAIT="$HANDOVER_WAIT" --setenv=DEPLOY_REPORT_WAIT="$REPORT_WAIT" --setenv=DEPLOY_REMOTE="$REMOTE" \
    --setenv=DEPLOY_NOW="$NOW" --setenv=DEPLOY_UNKNOWN_WAIT="$UNKNOWN_WAIT" --setenv=DEPLOY_IDLE_POLL="$IDLE_POLL" --setenv=DEPLOY_BACKUPS="$BACKUPS" --setenv=PATH="$PATH" \
    --setenv=COORDINATOR_SHARED_DIR="${COORDINATOR_SHARED_DIR:-}" --setenv=DEPLOY_PIN="${TO:+$prev}" --setenv=DEPLOY_TARGET="${TO:+$new}" \
    bash "$copy" restart 2>&1 9>&- 7>&-); then
    reporter
    mark queued
    if [ -n "$NOW" ]; then say "restart queued as $UNIT with --now: it restarts at once, cutting off turns not in a unit of their own (this one too, if so)"
    else say "restart queued as $UNIT: running turns carry on through it, and it reports here"; fi
  elif grep -qi 'already' <<<"$out"; then
    rm -f "$copy"
    [ -z "$TO" ] || rm -f "$STATE/rolling-back"
    if [ -n "$TO" ]; then # that restart would deploy it as a plain deploy, with no hold: put the checkout back
      git_live reset -q --hard "$prev"
      say "a restart was queued as $UNIT meanwhile, so nothing rolled back; try again once it has gone live"
      exit 1
    fi
    reporter
    mark queued
    if [ -n "$NOW" ]; then
      touch "$STATE/now"
      say "a restart is already queued as $UNIT; with --now it goes ahead at once and deploys this too, and reports here"
    else say "a restart is already queued as $UNIT; it will deploy this too and report here"; fi
    return 0
  else
    rm -f "$copy" "$STATE/urgent"
    [ -z "$TO" ] || rm -f "$STATE/rolling-back"
    say "could not queue the restart ($(grep -v '^[[:space:]]*$' <<<"$out" | head -n 1 | cut -c1-200)), so nothing restarted: the live checkout is at $(short "$new"), but the server still runs $(health commit | cut -c1-7). Run tools/deploy.sh again to queue it"
    exit 1
  fi
  # The queued restart takes the restart lock before it restarts: let go, or it waits out the wait below. The deploy
  # lock goes with it, so the next in line rebases and passes its gate while that restart is judged (#566).
  queue_done ok
  flock -u 9
  flock -u 7
  # Usually it is live within seconds and checked again SETTLE s later (last-good moves); say how that went here, as
  # this turn carries on through the restart. A rollback fails this deploy (#553), so land.sh takes the commit off main.
  local bad was limit=$((HEALTHY_WAIT * 2 + ${SETTLE%.*} + LIVE_GRACE)) # whole seconds: a test's SETTLE can be a fraction
  # A restart under way (it has the restart lock, queue_restart) is watched past that, to its verdict: a server that hangs
  # at its start takes minutes to fail, and "not live yet" counted it as shipped. Read before each look, so the look after it ends sees its verdict.
  local looks i=0 phase='' from=$SECONDS
  looks=$(awk -v l="$limit" -v p="$LIVE_POLL" 'BEGIN { print int(l / p + 0.5) }')
  was=$(cat "$STATE/bad" 2>/dev/null || true)
  while [ "$i" -lt "$looks" ] || { [ -n "$phase" ] && [ $((SECONDS - from)) -lt "$RESTART_WAIT" ]; }; do
    i=$((i + 1))
    sleep "$LIVE_POLL"
    [ "$i" -lt "$looks" ] || phase=$(queue_restart "$STATE")
    # A roll back's verdict is its own restart's, read below (#1271): the checkout and last-good move once that lets go.
    if [ -n "$TO" ]; then
      systemctl --user is-active -q "$UNIT" 2>/dev/null || break
      continue
    fi
    [ ! -s "$STATE/hold" ] || break # held for a starved box: not live within this watch, so say so now (#1417)
    if git_live merge-base --is-ancestor "$new" last-good 2>/dev/null; then
      mark live
      say "live now: the server restarted on $(short "$new") and stayed healthy"
      return 0
    fi
    bad=$(cat "$STATE/bad" 2>/dev/null || true)
    if [ -n "$bad" ] && [ "$bad" != "$was" ] && git_live merge-base --is-ancestor "$new" "${bad##* }" 2>/dev/null; then
      # The train's riders go back in line and ship on their own: the restart, still bringing last-good up, tells them no failure.
      if [ -s "${DEPLOY_RIDERS:-}" ] && [ -f "$STATE/reporters" ]; then
        (umask 077 && awk 'NR == FNR { r[$1 " " $2 " " $3]; next } !($0 in r)' "$DEPLOY_RIDERS" "$STATE/reporters" >"$STATE/reporters.$$") && mv "$STATE/reporters.$$" "$STATE/reporters"
      fi
      say "the restart on $(short "${bad##* }") failed and was rolled back; its report in this chat says why (see journalctl --user -u $UNIT)"
      exit 1
    fi
  done
  # The usual reason (#553): the restart waits for running turns, up to 2 h, and this line was all the landing heard.
  local n hold_at hold_why
  n=$(interruptible)
  if [ -n "$TO" ] && ! systemctl --user is-active -q "$UNIT" 2>/dev/null; then :
  elif [ -z "$TO" ] && [ -s "$STATE/hold" ] && read -r hold_at hold_why <"$STATE/hold"; then
    say "not live yet: the box is starved ($hold_why), so the restart waits for it to ease, $(live_by "$hold_at") at the latest, and reports here when it is live"
  elif [ -z "$NOW" ] && [[ $n =~ ^[1-9][0-9]*$ ]]; then
    say "not live yet: the restart is waiting for $(turns "$n") a restart would cut off to finish (at most $((IDLE_TRIES * 10 / 60)) min more), and reports here when it is live. To restart without waiting: tools/deploy.sh --now (see journalctl --user -u $UNIT)"
  else
    say "not live yet after $((SECONDS - from)) s; the restart reports here when it is (see journalctl --user -u $UNIT)"
  fi
  # A roll back waits for its restart's verdict (#1271): the Releases card reads this exit, so "not live yet" can't end it.
  [ -n "$TO" ] || return 0
  while systemctl --user is-active -q "$UNIT" 2>/dev/null; do sleep "$IDLE_POLL"; done
  if [ "$(cat "$STATE/rolled-back" 2>/dev/null)" = "$new" ]; then
    mark live
    say "live now: the server restarted on $(short "$new") and stayed healthy"
    return 0
  fi
  if [ "$(git_live rev-parse HEAD)" != "$new" ]; then
    say "the restart on $(short "$new") failed, so it went back to $(short "$(git_live rev-parse HEAD)") (see journalctl --user -u $UNIT)"
  else
    say "the restart on $(short "$new") ended without going live; its report says why (see journalctl --user -u $UNIT)"
  fi
  exit 1
}

case "${1:-}" in
  '') deploy ;;
  --now) NOW=1 deploy ;;
  --to) [[ ${2:-} =~ ^[0-9a-f]{40}$ ]] || { echo "usage: $0 --to <full commit>" >&2; exit 2; }; TO=$2 REMOTE='' deploy ;;
  restart) restart ;;
  interruptible) interruptible ;;
  waiting-on) turns "$(interruptible)" ;;
  turn-units) turn_units ;;
  change-kind) change_kind "$2" "$3" "$4" ;;
  push-github) push_github "$2" ;;
  post-report) post_report "$2" "$3" "$4" "$5" "$6" ;;
  kit-land-drift) kit_land_drift "$2" "$3" ;;
  backup-db) backup_db "$2" ;;
  rotate-backups) rotate_backups ;;
  *) echo "usage: $0 [--now | --to <commit> | interruptible | waiting-on | turn-units | change-kind <dir> <from> <to> | push-github <commit> | post-report <api> <token> <ticket> <ok|warn|fail> <text> | kit-land-drift <from> <to> | backup-db <commit> | rotate-backups]" >&2; exit 2 ;;
esac
