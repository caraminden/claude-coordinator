# shellcheck shell=bash
# Build branches (--into build/<n>): claims, the build's lock and the merge into it.
# Sourced by tools/land.sh up front: definitions only (#2099).

# Build claims (#1159): build-claims.md on build/<n> names each feeder's files ("#<n>: <paths>"; a path ending in / is
# a folder, longest match wins), files any feeder may add to ("shared: <paths>") and the build minion ("build: #<n>").
# --into refuses a file another feeder claimed, or the claims file; shared and unclaimed ones are anyone's (#2467; lines
# others wrote are named, #2533). Who merged: build/<n>'s reflog ("land.sh --into <branch>"), else a leading "#<n>".
# At --check and after the rebase; no file, no check. CLAIMS_GENERATED's (#2234) are anyone's.
claims_check() {
  local trunk=$1 names=${2-} claims me boss mb merged f who m a b ln why notes gen=${CLAIMS_GENERATED-}
  claims=$(git show "refs/heads/$build:build-claims.md" 2>/dev/null) || return 0
  [ -z "$gen" ] || [ -n "${CLAIMS_REGENERATE-}" ] || refuse "CLAIMS_GENERATED is set but CLAIMS_REGENERATE, the command making its files, is not, so nothing merged"
  me=$(sed -nE 's#^ticket/([0-9]+)(-.*)?$#\1#p' <<<"$branch")
  boss=$(sed -nE 's/^build:[[:space:]]*#?([0-9]+).*/\1/p' <<<"$claims" | head -n 1)
  [ -n "$boss" ] || { say "warning: $build's build-claims.md has no line build: #<n> naming its build minion, so its claims aren't checked"; return 0; }
  { [ -n "$me" ] && [ "$me" != "$boss" ]; } || return 0 # the build minion's own branch, or one with no minion number
  [ "$mode" != full ] || refuse "--full is the build minion's (#$boss): a feeder merges in with tools/land.sh --into $build <test files>. Nothing merged"
  mb=$(git merge-base "refs/heads/$build" HEAD) || return 0
  # "<commit> <minion>" for each commit a feeder's --into brought in, newest reflog entry first.
  merged=$(git reflog show --format='%H %gs' "refs/heads/$build" 2>/dev/null | awk 'NR > 1 { print $1, prev } { prev = $0 }' |
    while read -r old new tool flag who; do
      [ "$tool $flag" = "land.sh --into" ] || continue
      m=$(sed -nE 's#^ticket/([0-9]+)(-.*)?$#\1#p' <<<"$who")
      [ -z "$m" ] || git rev-list "$old..$new" 2>/dev/null | sed "s/\$/ $m/"
    done)
  # The minion that wrote a commit of the build, or nothing for main's commits and the build minion's.
  writer() {
    git merge-base --is-ancestor "$1" "refs/heads/$trunk" 2>/dev/null && return 0
    local m
    m=$(awk -v c="$1" '$1 == c { print $2; exit }' <<<"$merged")
    [ -n "$m" ] || m=$(git log -1 --format=%s "$1" | sed -nE 's/^#([0-9]+)([^0-9].*)?$/\1/p')
    [ "$m" = "$boss" ] || echo "$m"
  }
  gen=" ${gen//$'\n'/ } " # generated files: anyone's
  why=$(while IFS= read -r f; do
    [ -n "$f" ] || continue
    [[ $gen != *" $f "* ]] || continue
    if [ "$f" = build-claims.md ]; then
      echo "$f is the build minion's plan, so only it changes a claim"
      continue
    fi
    # A list mark, backticks and commas are read as spaces: "- #4: `a.ts`, `b.ts`" claims both.
    who=$(awk -v f="$f" '{ l = $0; sub(/^[-*][ \t]+/, "", l); gsub(/[`,]/, " ", l) } match(l, /^(#[0-9]+|shared):/) {
        w = substr(l, 1, RLENGTH - 1); sub(/^#/, "", w); n = split(substr(l, RLENGTH + 1), p, /[ \t]+/)
        for (i = 1; i <= n; i++) if (p[i] != "" && (p[i] == f || (p[i] ~ /\/$/ && index(f, p[i]) == 1)) && length(p[i]) > best) { best = length(p[i]); out = w }
      } END { print out }' <<<"$claims")
    if [ "$who" = shared ] || [ -z "$who" ]; then
      # Shared or unclaimed (#2467): anyone's; with names, lines another feeder wrote (blamed at $mb) are named (#2533).
      [ -n "$names" ] || continue
      [ -n "$who" ] || who=unclaimed
      if [ "$(git diff --numstat --no-renames "$mb" HEAD -- "$f" | cut -f1)" = - ]; then # a binary: no lines to blame
        for c in $(git rev-list "refs/heads/$trunk..$mb" -- "$f"); do
          m=$(writer "$c") && [ -n "$m" ] && [ "$m" != "$me" ] && { printf '\t%s\n' "$f ($who, binary), #$m's"; break; }
        done
        continue
      fi
      git -c core.quotePath=false diff -U0 --no-renames "$mb" HEAD -- "$f" | sed -nE 's/^@@ -([0-9]+)(,([0-9]+))? .*/\1 \3/p' | while read -r a b; do
        [ "${b:-1}" != 0 ] || continue
        git blame --porcelain -L "$a,+${b:-1}" "$mb" -- "$f" 2>/dev/null |
          awk 'length($1) >= 40 && $1 ~ /^[0-9a-f]+$/ && !($1 in l) { l[$1] = $3 } END { for (c in l) print c, l[c] }' | while read -r c ln; do
          m=$(writer "$c")
          [ -z "$m" ] || [ "$m" = "$me" ] || printf '\t%s\n' "$f ($who) line $ln, #$m's"
        done
      done | sort -u
    else
      [ "$who" = "$me" ] || echo "$f is #$who's in the claims"
    fi
  done < <(git -c core.quotePath=false diff --name-only --no-renames "$mb" HEAD))
  # Notes start with a tab, which git's paths never do.
  notes=$(awk 'sub(/^\t/, "")' <<<"$why") why=$(awk '!/^\t/' <<<"$why")
  [ -z "$names" ] || claims_named=$(sed ':a;N;$!ba;s/\n/; /g' <<<"$notes")
  [ -n "$why" ] || return 0
  why="$branch writes outside its claim in $build's build-claims.md, so nothing merged: $(sed ':a;N;$!ba;s/\n/; /g' <<<"$why"). A late need goes through the build minion: ask #${boss:-?} (message_minion) to move the claim, or leave those files to their owners, then run this again"
  [ -z "$check" ] || { say "$why"; exit 3; } # hand_off_land's early check: exit 3 stops the hand-off with this text
  refuse "$why"
}

# One writer per build branch, on fd 6: a merge, its --full run or its land. Merges wait only for each other, not in
# the lands' line; --full and --build take it before it, so no land waits on a feeder's tests.
build_lock() {
  local lock=$state/build-${build#build/}.lock wait=${LAND_BUILD_WAIT:-3600}
  exec 6>"$lock" || { say "can't open $lock for writing, so nothing merged: a person needs to look at it"; return 1; }
  flock -n 6 && return 0
  say "waiting for the run on $build ahead of this one (a merge into it, its full run or its land) to end"
  flock -w "$wait" 6 && return 0
  say "waited $((wait / 60)) min for the run on $build ahead of this one, so nothing merged: run it again later, or look at what holds $lock"
  return 1
}

# The end of --into: build/<n> moves to what was tested unless something moved it meanwhile (compare-and-swap).
merge_into() {
  git update-ref -m "land.sh --into $branch" "refs/heads/$build" "$tip" "$base" || refuse "$build moved while this ran (not by land.sh, which holds its lock), so nothing merged: run it again"
  land_mark merged
  queue_done ok
  [ -z "${claims_named-}" ] || say "changed other members' lines: $claims_named"
  say "$build is now at $(git log -1 --format='%h "%s"' "$tip"); main and the live checkout are untouched"
  exit 0
}

# A claims merge in flight (#1684): the build minion's --into of a changed build-claims.md marks itself with
# <state>/build-<n>.claims.<pid> (its queue_proc identity). claims_inflight prints a live one's pid, not this run's.
claims_mark() { echo "$state/build-${build#build/}.claims"; }

claims_inflight() {
  local f
  for f in "$(claims_mark)".*; do
    [ -f "$f" ] && [ "${f##*.}" != $$ ] || continue
    [ "$(queue_proc "${f##*.}")" != "$(cat "$f" 2>/dev/null)" ] || { echo "${f##*.}"; return 0; }
    rm -f "$f"
  done
  return 1
}

# claims_check, unless a claims merge is in flight: a hand-off (--check) goes ahead and the run waits for it, then
# checks the new plan. Under the build's lock claims_check runs again anyway.
claims_gate() {
  local pid t=$SECONDS
  if pid=$(claims_inflight); then
    say "claims merge in flight on $build (the build minion's run, pid $pid), waiting for it to end; the claims are checked against the new plan after"
    [ -z "$check" ] || return 0
    while pid=$(claims_inflight); do
      [ $((SECONDS - t)) -lt "${LAND_BUILD_WAIT:-3600}" ] || refuse "waited ${LAND_BUILD_WAIT:-3600} s for the claims merge on $build (pid $pid) to end, so nothing merged: run it again later"
      sleep "$QUEUE_POLL"
    done
    say "the claims merge on $build ended: checking the claims"
  fi
  claims_check main
}

build_tip() {
  if [ "$mode" = build ]; then
    # The rebased copy is past the merge of main, off the build's tip: the copy that merged names it.
    if [ -n "$resumed" ]; then build=${LAND_BUILD:-}; else build=$(git for-each-ref --points-at HEAD --format='%(refname:lstrip=2)' 'refs/heads/build/'); fi
    if ! [[ $build =~ ^build/[1-9][0-9]{0,5}$ ]]; then
      # One merge ahead of a build: a --build that stopped after merging main, or a merge by hand, maybe with its
      # ADR renumbering commit (below) on top.
      ahead= tip=HEAD
      ! grep -qF 'Numbered at ship time by tools/land.sh' <<<"$(git log -1 --format=%b HEAD)" || tip=HEAD^ # not a pipe: #646
      [ -n "$build" ] || ! git rev-parse -q --verify "$tip^2" >/dev/null || ahead=$(git for-each-ref --points-at "$tip^1" --format='%(refname:lstrip=2)' 'refs/heads/build/' | head -n 1)
      [ -z "$ahead" ] || refuse "$branch is one merge ahead of $ahead (a --build that stopped after merging main, or a merge of main by hand): run tools/land.sh --into $ahead --full first, then this again. Nothing landed"
      refuse "$branch is not at the tip of a build branch${build:+ (it is at more than one: $(echo $build))}: bring it to its build's tip first (git merge --ff-only build/<n>). Nothing landed"
    fi
    label="$branch · lands $build"
    ! git cat-file -e HEAD:build-claims.md 2>/dev/null || refuse "build-claims.md, the build's claims, is still on $branch and would ship to main: git rm it, commit, run tools/land.sh --into $build (a docs-only merge), then this again. Nothing landed"
  fi
  return 0
}
