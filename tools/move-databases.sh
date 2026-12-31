#!/usr/bin/env bash
# Move Citadel's three live databases to another drive, or back (#3186). A person runs it, at a quiet hour:
#   tools/move-databases.sh /data/cara/citadel     # there
#   tools/move-databases.sh --back                 # into the data folder again, with everything written since
# It restarts the service with one extra step before the server starts (ExecStartPre, from a drop-in under
# $XDG_RUNTIME_DIR that it removes again): copy each file, compare the copy byte for byte, then put a link at the old name.
# Requests wait in claude-coordinator.socket meanwhile. Stopping the service instead would not hold: the socket starts it
# again at the next request. Any failure before the links leaves every file where it was and the server starts on them;
# one while linking leaves each file whole in one place or the other, and running this again finishes it.
# The old files stay, in backups/before-move-<time>/ (or, coming back, in the other folder). Nothing deletes those but a person.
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

# The step inside the restart: $1 is the folder, or --back. Run plainly, never in an if or with ||, so set -e ends it at any failure.
swap() {
  local back='' stamp aside n s todo=()
  there=$1
  if [[ $1 == --back ]]; then back=1 there=$(linked); fi
  [[ -n $there ]] || die "the databases are not on another drive"
  stamp=$(date +%Y%m%d-%H%M%S)
  if [[ $back ]]; then aside=$there/before-move-$stamp; else aside=$DATA/backups/before-move-$stamp; fi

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
      # The log and its index too: the checkpoint and warm-up workers open those by name (src/checkpoint.ts).
      ln -sfnT "$there/$n-wal" "$DATA/$n-wal"
      ln -sfnT "$there/$n-shm" "$DATA/$n-shm"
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

[[ $# == 1 ]] || { sed -n '2,5p' "$0"; exit 2; }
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
cut=$(curl -fsS --max-time 10 "$URL/api/health" | sed -n 's/.*"interruptible":\([0-9]*\).*/\1/p') || true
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
