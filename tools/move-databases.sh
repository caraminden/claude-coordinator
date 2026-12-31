#!/usr/bin/env bash
# Move Citadel's three live databases to another drive, or back (#3186). A person runs it, at a quiet hour:
#   tools/move-databases.sh /data/cara/citadel     # there
#   tools/move-databases.sh --check                # after the next nightly backup: may the old files go? Changes nothing
#   tools/move-databases.sh --back                 # into the data folder again, with everything written since
# It restarts the service with one extra step before the server starts (ExecStartPre, from a drop-in under
# $XDG_RUNTIME_DIR that it removes again): copy each file, compare the copy byte for byte, then put a link at the old name.
# Requests wait in claude-coordinator.socket meanwhile. Stopping the service instead would not hold: the socket starts it
# again at the next request. Any failure before the links leaves every file where it was and the server starts on them;
# one while linking leaves each file whole in one place or the other, and running this again finishes it.
# The old files stay, in backups/before-move/<time>/ (or, coming back, in the other folder). Nothing deletes those but a person.
set -euo pipefail
umask 077

DATA=${DATA_DIR:-$HOME/.local/share/claude-coordinator}
SERVICE=${MOVE_SERVICE:-claude-coordinator.service}
LIVE=${MOVE_LIVE:-$HOME/claude-coordinator}
URL=${MOVE_URL:-http://127.0.0.1:8573}
SYSTEMCTL=${CITADEL_SYSTEMCTL:-systemctl}
LIMIT=${MOVE_LIMIT:-900} # seconds the copy may hold the start
NAMES=(coordinator.db events.db state.db)
say() { echo "move-databases: $*"; }
die() { say "$*" >&2; exit 1; }

# The folder the databases are linked to, or nothing.
linked() {
  local n
  for n in "${NAMES[@]}"; do
    if [[ -L $DATA/$n ]]; then dirname "$(readlink "$DATA/$n")"; return; fi
  done
}

# Fails while a process has $1 or its -wal open: a reader would see pages of one file with the log of the other.
unused() {
  local real i
  real=$(realpath "$1")
  for i in $(seq "${MOVE_OPEN_WAIT:-15}"); do
    [[ -n $(find /proc/[0-9]*/fd -maxdepth 1 \( -lname "$real" -o -lname "$real-wal" \) -print -quit 2>/dev/null) ]] || return 0
    sleep 1
  done
  die "$1 is still open in another process"
}

# Copy $1 to $2 and prove it.
copy() {
  local from=$1 to=$2 busy
  unused "$from"
  busy=$(sqlite3 "$from" ".timeout 10000" "PRAGMA wal_checkpoint(TRUNCATE);")
  [[ $busy == 0\|* ]] || die "$from: a reader held its log"
  rm -f "$to"
  : >"$to"
  chattr +C "$to" 2>/dev/null || true # btrfs only, and only while empty (src/db-nocow.ts)
  cat "$from" >"$to"
  sync "$to"
  dd if="$to" iflag=nocache count=0 status=none 2>/dev/null || true # so the comparison reads the drive, not memory
  cmp "$from" "$to"
  unused "$from"
  [[ ! -s $from-wal ]] || die "$from was written to during the copy"
}

# Link $1's log and its index too: the checkpoint and warm-up workers open those by name (src/checkpoint.ts).
logs() { local s; for s in -wal -shm; do ln -sfnT "$there/$1$s" "$DATA/$1$s"; done; }

# The step inside the restart: $1 is the folder, or --back. Run plainly, never in an if or with ||, so set -e ends it at any failure.
swap() {
  local back='' stamp aside n s todo=()
  there=$1
  if [[ $1 == --back ]]; then back=1 there=$(linked); fi
  [[ -n $there ]] || die "the databases are not on another drive"
  stamp=$(date +%Y%m%d-%H%M%S)
  if [[ $back ]]; then aside=$there/before-move/$stamp; else aside=$DATA/backups/before-move/$stamp; fi

  # A run cut off between a database's link and its log's leaves the log's out.
  if [[ ! $back ]]; then for n in "${NAMES[@]}"; do [[ ! -L $DATA/$n ]] || logs "$n"; done; fi

  # Every copy first, so a failure in one moves none.
  for n in "${NAMES[@]}"; do
    if [[ $back ]]; then
      [[ -L $DATA/$n ]] || continue
      copy "$there/$n" "$DATA/$n.moving"
    else
      [[ ! -L $DATA/$n && -f $DATA/$n ]] || continue
      copy "$DATA/$n" "$there/$n.moving"
    fi
    todo+=("$n")
    say "$n copied and compared ($SECONDS s so far)"
  done
  [[ ${#todo[@]} -gt 0 ]] || { say "nothing left to move"; return; }

  mkdir -p "$aside"
  for n in "${todo[@]}"; do
    if [[ $back ]]; then
      rm -f "$DATA/$n-wal" "$DATA/$n-shm" # links
      mv -fT "$DATA/$n.moving" "$DATA/$n"
      mv -T "$there/$n" "$aside/$n"
      rm -f "$there/$n-wal" "$there/$n-shm" # empty: copy saw to it
    else
      # What an interrupted run left there: an old log beside the new file would be played into it.
      for s in "$n" "$n-wal" "$n-shm"; do
        [[ ! -e $there/$s ]] || { mkdir -p "$there/leftover-$stamp"; mv -T "$there/$s" "$there/leftover-$stamp/$s"; }
      done
      # A second name for the old file, so at every moment the old name leads to a whole database.
      ln "$DATA/$n" "$aside/$n"
      mv -T "$there/$n.moving" "$there/$n"
      ln -s "$there/$n" "$DATA/$n.moving"
      mv -fT "$DATA/$n.moving" "$DATA/$n"
      logs "$n"
    fi
  done
  sync "$DATA" "$there" "$aside"
  say "moved ${todo[*]} in $SECONDS s; the old files are in $aside"
}

if [[ ${1-} == --swap ]]; then
  # To the result file, which the person's own run prints, then to the journal: this one runs as the service.
  result=$3 there=''
  finish() {
    local rc=$? n
    # Copies not in place yet, never the only one of anything.
    for n in "${NAMES[@]}"; do rm -f "$DATA/$n.moving" ${there:+"$there/$n.moving"}; done
    echo "exit $rc"
    cat "$result" >&3
  }
  exec 3>&1 >"$result" 2>&1
  trap finish EXIT
  trap 'say "ran out of its $LIMIT s"; exit 124' TERM # $? alone can be 0 there
  swap "$2"
  exit 0
fi

# May the old files go? Each old file, the live one and the newest nightly backup made from the new place must be whole and hold
# the same tables, with most of their rows: the app deletes some of its own, so a table that shrank is named, and one of 20 rows or
# more that lost over half fails.
check() {
  local n old live night since f label bad='' shrank='' was now table rows
  there=$(linked)
  [[ -n $there ]] || die "the databases are in $DATA: nothing to check"
  curl -fsS --max-time 10 "$URL/api/health" >/dev/null || die "Citadel isn't answering"
  for n in "${NAMES[@]}"; do
    [[ -L $DATA/$n ]] || { say "$n: still on the old drive"; bad=1; continue; }
    since=$(stat -c %Y "$DATA/$n") # the link's own time: when it moved
    old=$(find "$DATA/backups/before-move" -name "$n" | sort | tail -n 1)
    night=$(find "$DATA/backups" -maxdepth 1 -name "${n%.db}-[0-9]*.db" | sort | tail -n 1)
    [[ -n $old ]] || { say "$n: no old file to compare with"; bad=1; continue; }
    if [[ -z $night || $(stat -c %Y "$night") -lt $since ]]; then say "$n: no nightly backup since the move yet"; bad=1; night=''; fi
    was=$(tables "file:$old?immutable=1") || { say "$n: the old file can't be read"; bad=1; continue; }
    for label in old live nightly; do
      case $label in old) f="file:$old?immutable=1" ;; live) f="file:$there/$n?mode=ro" ;; nightly) f=${night:+"file:$night?immutable=1"} ;; esac
      [[ -n $f ]] || continue
      if [[ $(calm "$f" "PRAGMA integrity_check;" 2>&1) != ok ]]; then say "$n: the $label file FAILS its integrity check"; bad=1; continue; fi
      now=$(tables "$f") || { say "$n: the $label file can't be read"; bad=1; continue; }
      while IFS='|' read -r table rows; do
        f=$(awk -F'|' -v t="$table" '$1 == t { print $2 }' <<<"$now")
        if [[ -z $f ]]; then say "$n: the $label file has no table $table"; bad=1
        elif ((f < rows)) && [[ $label != nightly || $table != contraption_turn_audit ]]; then # backup.sh leaves that one out
          say "$n: $table had $rows rows and the $label file has $f"
          shrank=1
          [[ $table == card_fates || $table == deliveries ]] || ((rows < 20 || f * 2 >= rows)) || bad=1 # Citadel empties those two itself
        fi
      done <<<"$was"
      say "$n: the $label file is whole ($(wc -l <<<"$now") tables, $(awk -F'|' '{ s += $2 } END { print s + 0 }' <<<"$now") rows)"
    done
  done
  [[ ! $bad ]] || die "keep the old files: not everything above passed"
  say "all three are whole in the old files, the live ones and a nightly backup made since. The old files in $DATA/backups/before-move can go, once a person says so."
  [[ ! $shrank ]] || say "But some tables have fewer rows than in the old files (above): be sure Citadel deleted those itself."
}
# Behind the app's own reads: these go through whole files.
calm() { nice ionice -c 3 sqlite3 -readonly -cmd ".timeout 30000" "$@"; }
# Each table of $1 with its rows, as name|rows.
tables() {
  local q
  q=$(calm "$1" "SELECT group_concat('SELECT ' || quote(name) || ', count(*) FROM \"' || name || '\"', ' UNION ALL ') FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';") && calm "$1" "$q;"
}

[[ $# == 1 ]] || { sed -n '2,6p' "$0"; exit 2; }
if [[ $1 == --check ]]; then check; exit; fi
if [[ $1 == --back ]]; then
  there=$(linked)
  [[ -n $there ]] || die "the databases are in $DATA already"
  into=$DATA
else
  [[ $1 == /* && $1 != *[[:space:]%\"\'\\]* ]] || die "give the folder as a full, plain path"
  there=${1%/} into=${1%/}
  [[ $there != "$DATA" && $there != "$DATA"/* ]] || die "$there is in the data folder"
  now=$(linked)
  [[ -z $now || $now == "$there" ]] || die "the databases are in $now: bring them back first with --back"
  up=$(dirname "$there")
  [[ -d $up ]] || die "$up isn't there. Is its drive mounted?"
  [[ $(stat -c %d "$up") != "$(stat -c %d "$DATA")" ]] || die "$up is on the same drive as $DATA. Is the other drive mounted?"
  mkdir -p "$there"
  chmod 700 "$there"
fi

need=0
for n in "${NAMES[@]}"; do [[ ! -e $DATA/$n ]] || need=$((need + $(stat -Lc %s "$DATA/$n"))); done
free=$(($(stat -f -c '%a * %S' "$into")))
((free > need * 3 / 2)) || die "$into has $((free >> 20)) MB free, and this needs $((need * 3 / 2 >> 20)) MB"

# Not beside a backup or a prune, which hold the databases open for minutes.
for u in claude-coordinator-backup claude-coordinator-prune; do
  state=$("$SYSTEMCTL" --user show -p ActiveState --value "$u.service")
  [[ $state != activ* ]] || die "$u is running: try again when it's done"
done
# Nor beside a deploy, whose restart takes the same lock (tools/deploy.sh).
deploys=$(git -C "$LIVE" rev-parse --absolute-git-dir)/cc-deploy
mkdir -p "$deploys"
exec 7>"$deploys/restart.lock"
flock -n 7 || die "a deploy is restarting Citadel: try again in a few minutes"
turns() { curl -fsS --max-time 10 "$URL/api/health" | sed -n 's/.*"interruptible":\([0-9]*\).*/\1/p'; }
cut=$(turns 2>/dev/null) || true
# A Citadel that answers nobody for 30 s can't start or hangs, and going back may be the way out.
if [[ $1 == --back ]]; then
  for _ in $(seq "${MOVE_ANSWER_WAIT:-30}"); do [[ -z $cut ]] || break; sleep 1; cut=$(turns 2>/dev/null) || true; done
  cut=${cut:-0}
fi
[[ $cut == 0 ]] || die "a restart would cut off ${cut:-an unknown number of} running turns: try again in a few minutes"

self=$(realpath "$0")
result=$deploys/move-databases.out
dropin=${XDG_RUNTIME_DIR:?}/systemd/user/$SERVICE.d/move-databases.conf
rm -f "$result"
mkdir -p "$(dirname "$dropin")"
undo() { rm -f "$dropin"; "$SYSTEMCTL" --user daemon-reload || true; }
trap undo EXIT
# The leading - starts the server whatever happens in the step; timeout ends a copy that takes too long.
cat >"$dropin" <<UNIT
[Service]
TimeoutStartSec=$((LIMIT + 120))
ExecStartPre=-/usr/bin/env DATA_DIR=$DATA MOVE_LIMIT=$LIMIT /usr/bin/timeout -k 10 $LIMIT /usr/bin/bash $self --swap $([[ $1 == --back ]] && echo --back || echo "$there") $result
UNIT
"$SYSTEMCTL" --user daemon-reload
say "restarting Citadel with the copy in between ($((need >> 20)) MB). Pages wait until it's done."
touch "$deploys/cold-restart"
"$SYSTEMCTL" --user restart "$SERVICE" || true

sed '/^exit /d' "$result" 2>/dev/null || true
up=''
for _ in $(seq "${MOVE_HEALTHY_WAIT:-120}"); do
  if curl -fsS --max-time 5 "$URL/api/health" >/dev/null 2>&1; then up=1; break; fi
  sleep 1
done
[[ $up ]] || die "Citadel hasn't answered yet. Look at: journalctl --user -u $SERVICE -n 50"
# Where the files are, not only what the step said.
placed=1
for n in "${NAMES[@]}"; do
  if [[ $1 == --back ]]; then [[ ! -L $DATA/$n ]] || placed=''
  else [[ ! -e $DATA/$n || $(readlink "$DATA/$n") == "$there/$n" ]] || placed=''; fi
done
{ [[ $placed ]] && grep -qx 'exit 0' "$result" 2>/dev/null; } || die "the move didn't finish. Citadel is up; every database is whole, and running this again is safe."
say "done: Citadel is up, with its databases in $into"
[[ $1 != --back ]] || say "the copies left in $there/before-move hold every minion's sessions, and Citadel guards that folder no longer: delete them once this has settled"
