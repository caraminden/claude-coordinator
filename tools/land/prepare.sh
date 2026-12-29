# shellcheck shell=bash
# Before the line: the base a branch builds on, ship-time merges, conflict fixes, rerere, early checks and the smoke run.
# Sourced by tools/land.sh up front: definitions only (#2099).

# A commit that came off main again (its restart was rolled back) but is still under this branch would be carried back
# onto main by a plain rebase (#566). This prints the newest such commit not the branch's own, for the rebase's --onto.
under_of() {
  local t b u=''
  [ "$mode" = land ] || return 0
  while read -r t b; do
    [ "$b" != "$branch" ] && git merge-base --is-ancestor "$t" HEAD 2>/dev/null && ! git merge-base --is-ancestor "$t" main 2>/dev/null || continue
    { [ -n "$u" ] && git merge-base --is-ancestor "$t" "$u"; } || u=$t
  done < <(cat "$state/taken-back" 2>/dev/null || true)
  echo "$u"
}

# Ship-time merges (#1221, #1418): git with the kit core's driver (tools/land-core.sh --merge, MERGES in land.local.sh) on
# tools/ship-numbers.attributes's files: a taken SCHEMA_HISTORY number moves on, both sides' MIGRATIONS lines and Layout
# rows stay, counts add up, the prompt baseline (and a lowered type baseline) is main's; the rest conflicts as before.
# <main side>: ours for merge-tree and a rebase, theirs for --build's merge of main. No core (mid-rebase): renumbers only.
numbers_git() {
  local side=$1 over=()
  shift
  [ -z "${regen_attrs-}" ] || over=("${regen_over[@]}") # a Regenerate ship's stand-ins for the repo's own drivers
  git -c "core.attributesFile=${regen_attrs:-$tools/ship-numbers.attributes}" -c "merge.citadel-regen.name=land.sh: a Regenerate file, made again after the rebase" -c merge.citadel-regen.driver=true \
    -c "merge.citadel-numbers.name=land.sh's ship-time merges" \
    -c "merge.citadel-numbers.driver=if [ -f '$tools/land-core.sh' ]; then CITADEL_TOOLS='$tools' bash '$tools/land-core.sh' --merge $side %O %A %B %P %L; elif [ -f '$tools/ship-numbers.ts' ]; then '$tools/citadel-node' --no-warnings '$tools/ship-numbers.ts' merge $side %O %A %B; else git merge-file %A %O %B; fi" "${top_over[@]}" "${over[@]}" "$@"
}
# drv_top <driver command>: it run from $LAND_TOP, %O %A %B whole (trial()'s scratch folder hid a relative one: Peek, Dec 9)
drv_top() { local c=$1 p; for p in O A B; do c=${c//\'%$p\'/%$p} c=${c//\"%$p\"/%$p} c=${c//%$p/\"\$land_d\"/%$p}; done; printf '%s' "land_d=\$PWD; [ -z \"\${LAND_TOP:-}\" ] || { unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; cd \"\$LAND_TOP\"; } && $c"; }

# A src/db.ts conflict the driver couldn't sort out: the number to take, from <onto>'s history.
number_hint() {
  local n
  case ", $1, " in *", src/db.ts, "*) ;; *) return 0 ;; esac
  n=$(git show "$2:src/db.ts" 2>/dev/null | sed -n '/^export const SCHEMA_HISTORY = \[$/,/^\] as const;$/p' | grep -oE '^  \[[0-9]+' | tail -n 1 | tr -dc 0-9)
  [ -z "$n" ] || echo " SCHEMA_HISTORY ends at $n on ${2#refs/heads/}: number this branch's new lines from $((n + 1)), and its schema_version checks with them."
}

conflict_fix() {
  case $mode in
    land) echo "On conflicts: run git rebase ${under:+--onto }main${under:+ $(git rev-parse --short "$under")}, resolve them keeping the other minions' changes, re-test, commit, then run this again.$regen_hint" ;;
    into) echo "On conflicts: run git rebase $build, resolve them keeping the other feeders' changes, re-test, commit, then run this again.$regen_hint" ;;
    build) echo "Take main in on your branch by hand (tools/citadel-node tools/ship-numbers.ts take main: git merge main that renumbers the build's schema lines main took), resolve it keeping both sides, run tools/land.sh --into $build --full, then this again" ;;
  esac
}

# <onto>: git merge-tree's trial of that rebase. 1 on a conflict, its files in $mt_files.
trial() {
  local out rc=0 at gd k top_over=()
  mt_files=''
  gd=$(git rev-parse --absolute-git-dir) && at=$(attrs_of "$1") || return 0
  while read -r k; do top_over+=(-c "$k=$(drv_top "$(git config --get "$k")")"); done < <(git config --name-only --get-regexp '^merge\..*\.driver$')
  out=$(top=$(git rev-parse --show-toplevel) && cd "$at" && LAND_TOP=$top GIT_INDEX_FILE=$at/.index numbers_git ours --git-dir="$gd" --work-tree="$at" merge-tree --write-tree --name-only --no-messages ${under:+"--merge-base=$under"} "$1" HEAD 2>/dev/null) || rc=$?
  rm -rf "$at"
  [ "$rc" = 1 ] || return 0
  mt_files=$(sed -n '2,${/^$/q;p}' <<<"$out" | sort -u | sed ':a;N;$!ba;s/\n/, /g')
  return 1
}

# <dir> <git or numbers_git ours>: after a rebase in <dir> stopped, go on while every stop is one rerere fully resolved
# 1 at any other stop, the rebase left for the caller.
rerere_on() {
  local d=$1 n step
  shift
  [ ${#rr[@]} -gt 0 ] || return 1
  for ((n = 0; n < 1000; n++)); do
    [ -d "$(git -C "$d" rev-parse --absolute-git-dir)/rebase-merge" ] && [ -z "$(git -C "$d" diff --name-only --diff-filter=U)" ] || return 1
    # Nothing staged: the recorded fix kept the other side whole, so the commit drops out.
    if git -C "$d" diff --cached --quiet; then step=--skip; else step=--continue; fi
    GIT_EDITOR=true "$@" -C "$d" "${rr[@]}" rebase "$step" >/dev/null 2>&1 && return 0
  done
  return 1
}

# <onto> <commit>: the stack early_next or tools/own-check.sh made of that commit on that one, if still there.
stacked_of() {
  local c
  c=$({ cat "$state/stacked" "$state/own-checked" 2>/dev/null; ! quick_on || cat "$state/quick-stacked" 2>/dev/null; true; } | awk -v k="$1 $2" '$1 " " $2 == k { print $3; exit }') && [ -n "$c" ] && git cat-file -e "$c^{commit}" 2>/dev/null && echo "$c"
}

# <onto>: a scratch worktree of HEAD rebased onto <onto> as a ship does, path printed; 1 if it stops.
rebased_wt() {
  local wt base
  base=${under:-$(git merge-base "$1" HEAD)} && wt=$(mktemp -d "${TMPDIR:-/tmp}/land-prep.XXXXXX") || return 1
  git worktree add -q --detach "$wt" HEAD &>/dev/null &&
    { numbers_git ours -C "$wt" "${rr[@]}" rebase -q --onto "$1" "$base" &>/dev/null || rerere_on "$wt" numbers_git ours; } && echo "$wt" && return
  drop_wt "$wt"
  return 1
}
drop_wt() {
  git -C "$1" "${rr[@]}" rebase --abort &>/dev/null || true
  git worktree remove --force "$1" &>/dev/null || true
  rmdir "$1" 2>/dev/null || true
}

# <onto>: whether the rebase onto <onto>, which trial() says stops, goes through with the fixes git rerere recorded.
rerere_covers() {
  local wt
  [ ${#rr[@]} -gt 0 ] && wt=$(rebased_wt "$1") && drop_wt "$wt"
}

# The early check (#770): <onto> <when>. Whether the rebase onto <onto> would stop (trial, rerere_covers): refused as
# conflict() does. shortcut: a merge, not a replay: a rare branch passes it and stops in the rebase.
early_check() {
  local files at
  trial "$1" && return 0
  files=$mt_files
  if rerere_covers "$1"; then
    say "$branch conflicts with ${1#refs/heads/} by git merge-tree $2 (${files:-no files named}), but a fix recorded ahead of time (git rerere, conflict prep) resolves it"
    return 0
  fi
  at=$(git log -1 --format='%h "%s"' "$1")
  retro_log "land conflict · $label onto ${at%% *}: ${files:-no conflicted files named} · $2"
  say "$branch won't $([ "$mode" = build ] && echo "merge ${1#refs/heads/} in" || echo "rebase onto ${1#refs/heads/}") ($at) cleanly, by git merge-tree $2, so nothing landed${files:+; conflicted files: $files}.$(number_hint "$files" "$1") $(conflict_fix)"
  return 1
}

# The smoke check (#1012): the checks that fail in seconds, before the line, so a refused land never waits there or for
# CI. It reads the branch's own tools (a repo without one skips that check). Tests past LAND_SMOKE_TIMEOUT (300 s) don't
# decide. A plain ship's tests run on its rebase onto main (#2500). Off: LAND_SMOKE=0.
smoke() {
  local t0=$SECONDS out rc=0 tests=() f lost left=() wt='' here=$PWD
  smoke_fail() {
    local on=${wt:+ on its rebase onto main (rebase first)}
    retro_log "smoke · $label · $1 · $((SECONDS - t0))s"
    refuse "smoke: $1$on, before the line ($((SECONDS - t0)) s), so nothing landed and nobody waited on it. Fix it, re-test (citadel-test), commit, then run this again${formatted:+. tools/land.sh $formatted}"
  }
  say "smoke: checking $branch before it queues"
  if [ "$mode" != full ]; then
    under=$(under_of)
    early_check main "before the line" || smoke_fail "it conflicts with main"
  fi
  # (#1983) A plain ship's commits not already on main, minus under_of's; one its rebase would empty is named.
  [ "$mode" != land ] || left=(--cherry-pick --right-only main...HEAD ${under:+"^$under"})
  lost_title "${left[@]}" || { say "smoke: $lost. If main already has that commit's change, git rebase main drops it"; smoke_fail "a commit title is wrong"; }
  # Size room (#2139): a file only the ships in line together take over is refused here (tools/size-room.ts).
  if [ "$mode" != full ] && [ -f "$tools/size-room.ts" ] && [ -f test/size-budget.test.ts ]; then
    out=$("$tools/citadel-node" --no-warnings "$tools/size-room.ts" --queue "$state/queue" 2>&1) && rc=0 || rc=$?
    [ -z "$out" ] || sed 's/^/land: smoke: /' <<<"$out" >&2
    [ "$rc" != 1 ] || smoke_fail "a file it grows would be over its size limit after the ships in line"
    rc=0
  fi
  if [ -f tools/parse-check.ts ]; then
    out=$("$tools/citadel-node" --no-warnings tools/parse-check.ts 2>/dev/null) || true
    [ -z "$out" ] || { sed 's/^/land: smoke: /' <<<"$out" >&2; smoke_fail "a .ts file does not parse"; }
  fi
  # Instruction files naming a gone repo path (#1395): only paths this branch adds. A missing or erroring tool is skipped.
  if [ -x "$tools/stale-docs" ] && [ "$mode" = land ]; then
    out=$("$tools/citadel-node" "$tools/stale-docs" refs --new-since "$(git merge-base main HEAD)" 2>/dev/null) && rc=0 || rc=$?
    if [ "$rc" = 1 ]; then sed 's/^/land: smoke: /' <<<"$out" >&2; smoke_fail "an instruction file names a path that is not in the repo (tools/stale-docs refs: fix the line, or allow-list it in .stale-docs-allow with a reason)"; fi
    rc=0
  fi
  # Tests run on the tree that ships (npm packages linked), or the branch if its rebase stops.
  if [ "$mode" = land ] && ! git merge-base --is-ancestor main HEAD && wt=$(rebased_wt main) && cd "$wt"; then
    trap 'cd "$here"; drop_wt "$wt"' EXIT
    "$tools/test-deps.sh" . &>/dev/null || true
    say "smoke: testing $branch rebased onto main ($(git rev-parse --short main)), as it ships"
  fi
  if [ -x tools/citadel-test ] && [ -f tools/always-tests.txt ]; then
    # The always-tests, and in a plain land the branch's changed test files.
    mapfile -t tests < <(grep -vE '^[[:space:]]*(#|$)' tools/always-tests.txt; [ "$mode" != land ] || git diff --name-only --diff-filter=d "$(git merge-base main HEAD)" HEAD -- 'test/*.test.*s'; [ -z "$formatted" ] || ls test/size-budget.test.ts 2>/dev/null)
    # The map's @pinned tests when it picks them for this branch (#1544, #2037; an older map: the route test alone).
    if [ -f tools/affected.ts ]; then
      local pinned=" $(sed -n 's/^@pinned[[:space:]]//p' tools/affected-map.txt 2>/dev/null | tr '\n' ' ') " && [ -n "${pinned// /}" ] || pinned=" test/access-matrix.test.ts "
      if aff=$("$tools/citadel-node" --no-warnings tools/affected.ts --root . --base "$(git merge-base main HEAD)" 2>/dev/null); then
        for f in $(awk -F'\t' '$1 == "run" { print $2 }' <<<"$aff"); do case "$pinned" in *" $f "*) [ ! -f "$f" ] || tests+=("$f") ;; esac; done
      else
        say "smoke: the affected map couldn't answer, so its pinned tests run"; for f in $pinned; do [ ! -f "$f" ] || tests+=("$f"); done
      fi
    fi
    # Tests that sent it back from its last ship (pulled_out) pass here first.
    while read -r f; do
      [ ! -f "$f" ] || { say "smoke: $f failed $branch's last ship, so it runs here first"; tests+=("$f"); }
    done < <(cat "$state/pulled/${branch//\//-}" 2>/dev/null)
    if [ ${#tests[@]} -gt 0 ]; then
      say "smoke: running ${#tests[@]} test files"
      out=$(CITADEL_TEST_FILES=0 tools/citadel-test --timeout "${LAND_SMOKE_TIMEOUT:-300}" "${tests[@]}" 2>&1) || rc=$?
      if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then
        say "smoke: the tests ran past ${LAND_SMOKE_TIMEOUT:-300} s, so they don't decide: getting in line, and CI runs them all"
      elif [ "$rc" = 2 ]; then # citadel-test couldn't start them: says nothing about the branch
        say "smoke: citadel-test couldn't run the tests ($(grep -m1 '^citadel-test: ' <<<"$out" || echo exit 2)), so they don't decide: getting in line"
      elif [ "$rc" != 0 ]; then
        # Each failed file once more alone, as run-tests.sh does: one that passes is a likely load flake and doesn't
        # decide (ADR 0006), but one the branch changed refuses: likely its own flake (#2896). A failure no file names fails.
        local failed=() still=() own=''
        mapfile -t failed < <(sed -nE 's/^✖ ([^ :]+\.test\.m?[jt]s)(:[0-9]+)? › .*/\1/p' <<<"$out" | sort -u)
        for f in "${failed[@]}"; do
          CITADEL_TEST_FILES=0 CITADEL_TEST_ALWAYS=/dev/null tools/citadel-test --timeout "${LAND_SMOKE_TIMEOUT:-300}" "$f" >/dev/null 2>&1 || still+=("$f")
        done
        if [ ${#failed[@]} -gt 0 ] && [ ${#still[@]} -eq 0 ]; then
          own=$(git diff --name-only "$(git merge-base main HEAD)" HEAD -- test | grep -xF "$(printf '%s\n' "${failed[@]}")" | paste -sd' ' -) || own=''
          [ -z "$own" ] || own="$own failed, then passed alone, and $branch changed it, so it is likely flaky, not load"
        fi
        if [ ${#failed[@]} -gt 0 ] && [ ${#still[@]} -eq 0 ] && [ -z "$own" ]; then
          # What each printed, for the flake record (parseFlakes, #3055): × not ✖, which readers take for a refusal's red.
          grep -A40 '^✖ [^ ]*\.test\.' <<<"$out" | sed -n 's/^✖/land: flake: ×/p; s/^  /land: flake:   /p' >&2
          for f in "${failed[@]}"; do retro_log "flake · $f · smoke · $label"; say "flake: $f · smoke"; done
          say "smoke: ${failed[*]} failed, then passed alone: likely load, not your change, so it doesn't decide: getting in line"
        else
          grep -v '^full output: ' <<<"$out" | tail -n 60 | sed 's/^/land: smoke: /' >&2
          smoke_fail "${own:-tests failed (exit $rc)}"
        fi
      fi
    fi
  fi
  [ -z "$wt" ] || { cd "$here" && drop_wt "$wt" && trap - EXIT; }
  [ "$rc" != 0 ] || rm -f "$state/pulled/${branch//\//-}" # past its limit they haven't passed
  say "smoke: passed in $((SECONDS - t0)) s"
}

prep_check() {
  local top fb fp key files c b cause='' head base
  [ ${#rr[@]} -gt 0 ] && read -r top fb fp 2>/dev/null <"$state/train-top" && [ -n "$top" ] && [ "$fb" != "$branch" ] && kill -0 "$fp" 2>/dev/null || return 0
  [ "$top" != "$(git rev-parse -q --verify refs/heads/main)" ] && git cat-file -e "$top^{commit}" 2>/dev/null || return 0
  head=$(git rev-parse HEAD)
  key="$top $head $(find "$(git rev-parse --path-format=absolute --git-common-dir)/rr-cache" -name 'postimage*' 2>/dev/null | wc -l)"
  [ "$key" != "$prepped" ] || return 0
  prepped=$key under=$(under_of)
  trial "$top" && return 0
  files=$mt_files
  while read -r c b; do trial "$c" || { cause=$b; break; }; done < <(tail -n +2 "$state/train-top" 2>/dev/null)
  if rerere_covers "$top"; then
    say "prep: $branch conflicts with ${cause:-a ship} on $fb's ship train ($files), but the fix recorded ahead of time (git rerere) resolves it, so its rebase goes through once that train ships"
    return 0
  fi
  base=${under:-$(git merge-base "$top" HEAD)}
  retro_log "train prep conflict · $label onto $fb's train ($(git rev-parse --short "$top")) · ${cause:-?}: $files"
  say "prep: $branch will conflict with ${cause:-a ship} once $fb's ship train ships; conflicted files: ${files:-none named}; record the fix against $top from $base to $head"
  return 0
}

# <onto> <rebase|merge> <refusal>: a rebase or merge that stopped; the colliding files go to the retro log.
conflict() {
  local conflicted what
  conflicted=$(git diff --name-only --diff-filter=U 2>/dev/null | sed ':a;N;$!ba;s/\n/, /g' || true)
  if [ -n "$conflicted" ]; then what=" onto $(git log -1 --format=%h "$1"): $conflicted"; else what=": no conflicted files found (the $2 may not have started)"; fi
  retro_log "land conflict · $label$what"
  git "${rr[@]}" "$2" --abort 2>/dev/null || true # nothing to abort if it never started (an untracked file in the way)
  refuse "$3${conflicted:+; conflicted files: $conflicted}.$(number_hint "$conflicted" "$1") $(conflict_fix)"
}

# <commit title> <command> <patterns...>: run a Regenerate command (land.sh's Regenerate comment) on the rebased branch and
# commit what it changed. It may change only files the patterns name: else the worktree is put back and the land refused.
# Its lock fds 6, 7 and 9 are closed, so a process it leaves behind can't hold the line. regen_why: a failure refuses with
# it and the whole output. A Stop meanwhile (in the background, so it is heard at once) ends the command and puts back too.
regen_run() {
  local title=$1 cmd=$2 log rc=0 was chk out=() bad=() new=() why full pid=''
  shift 2
  was=$(git -c core.quotePath=false ls-files --others --exclude-standard)
  log=$(mktemp "${TMPDIR:-/tmp}/land-regen.XXXXXX")
  [ -n "$quiet" ] || say "making ${*} again on main ($(git rev-parse --short HEAD)): $cmd"
  trap regen_stop TERM INT HUP
  timeout "${LAND_REGEN_TIMEOUT:-900}" bash -c "$cmd" </dev/null >"$log" 2>&1 9>&- 7>&- 6>&- &
  pid=$!
  wait "$pid" || rc=$?
  pid=''
  regen_new
  mapfile -t out < <({ git -c core.quotePath=false diff --name-only HEAD; printf '%s\n' "${new[@]}"; } | awk 'NF && !seen[$0]++')
  if [ ${#out[@]} -gt 0 ]; then
    chk=$(git rev-parse --absolute-git-dir)/land-regen-check.attributes
    printf '%s citadel-regen\n' "$@" >"$chk"
    mapfile -t bad < <(printf '%s\n' "${out[@]}" | git -c "core.attributesFile=$chk" check-attr --stdin citadel-regen | awk -F': ' '$NF != "set" { print $1 }')
  fi
  if [ "$rc" != 0 ] || [ ${#bad[@]} -gt 0 ]; then
    regen_back
    trap - TERM INT HUP
    why=$(tail -n 5 "$log" | tr '\n' ' ') full=$(cat "$log")
    rm -f "$log"
    [ "$rc" = 0 ] || [ "$rc" = 124 ] || [ -z "${regen_why:-}" ] || refuse "$regen_why:"$'\n'"$full"
    [ "$rc" = 0 ] || refuse "the Regenerate command \`$cmd\` $([ "$rc" = 124 ] && echo "ran past ${LAND_REGEN_TIMEOUT:-900} s" || echo "failed (exit $rc)") on main ($(git rev-parse --short HEAD)), so nothing landed and what it wrote was put back${why:+. Its output ended: $why}. Run it on your rebased branch, fix it, commit, then this again"
    refuse "the Regenerate command \`$cmd\` changed files outside Regenerate-files ($*): $(echo "${bad[@]}"), so nothing landed and they were put back. Add them to Regenerate-files: or stop the command writing them, then this again"
  fi
  rm -f "$log"
  [ ${#out[@]} -eq 0 ] || git --literal-pathspecs add -A -- "${out[@]}"
  git diff --cached --quiet || git commit -q -m "$title" -m "Made again on main ($(git rev-parse --short main)) by tools/land.sh (#1827)." ||
    { regen_back; refuse "the commit of what the Regenerate command made failed (above), so nothing landed"; }
  trap - TERM INT HUP
}
# In regen_run: the untracked files the command made, into new; those and its changes put back; a Stop (timeout leads
# the command's own process group).
regen_new() { mapfile -t new < <(comm -13 <(sort <<<"$was") <(git -c core.quotePath=false ls-files --others --exclude-standard | sort) | awk NF); }
regen_back() {
  git reset -q --hard HEAD
  [ ${#new[@]} -eq 0 ] || git --literal-pathspecs clean -fq -- "${new[@]}"
}
regen_stop() {
  trap '' TERM INT HUP
  [ -z "$pid" ] || { kill -KILL -- "-$pid" "$pid" 2>/dev/null; wait "$pid"; } || true
  regen_new
  regen_back
  rm -f "$log"
  exit 143
}

# The undo guard (#677, after Peek Auras #361's tools/undo-guard.sh): prints, and exits 1 on, the commits among
# <onto>'s last 60 that this branch reverts without seeing them. A stale squash does that behind a clean
# fast-forward with CI green: `git reset --soft main` from a branch that started further back keeps its old files
# (Peek Auras #309 undid six landings so). A commit counts when the branch removes 90% of the lines it added (4 or
# more, repeats included, of 12+ characters, compared trimmed; a removed line is a move, not a removal, only as
# many times as the branch adds that text back in any file, so a revert that also puts back older copies of a
# repeated line like "linked: null" still counts: The Trans Agenda #66) and, if it removed lines, puts at least half
# of those back. shortcut: the add-backs go to the branch's other removals of that text first, so merging two
# identical files, one of them recent, reads as undoing it (none in ~1,090 landings); if one shows up, credit the
# add-backs to the commit's own lines first, which scores a stale squash of several exports lower (96% to 93%).
# Commits of the branch's own ticket don't count (ticket/N-… against a subject's leading "#N" or "WIP #N" or last
# "#N)"); an undo that is meant names each one in a message line "Undoes: <sha>" (git revert's "This reverts commit
# <sha>" counts too). Tried on 2026-11-14 over ~690 landings in four schemes: it refused the stale squash, two
# deliberate removals of another minion's work (what the trailer is for), and nothing else; the line counts of
# 2026-11-15 refused the same over ~1,090 landings in seven.
undo_guard() {
  local base
  base=$(git merge-base HEAD "$1") || return 2
  perl -e '
    use strict; use warnings; use List::Util qw(min max);
    my ($base, $ticket) = @ARGV;
    sub run { my $out = `$_[0]`; $? == 0 or die "undo guard: $_[0] failed\n"; $out }
    sub lines { # how many times a diff adds (+) or removes (-) each trimmed line of 12+ characters, keyed by file
      my ($sign, $cmd) = @_; my (%set, $f);
      for (split /\n/, run("git -c core.quotePath=false $cmd")) {
        if (/^diff /) { undef $f; next }
        if (/^--- (?:a\/(.*)|\/dev\/null)$/) { $f = $1; next } # a deleted file is named here only
        if (/^\+\+\+ (?:b\/(.*)|\/dev\/null)$/) { $f = $1 // $f; next }
        next if /^@@/ || !defined $f;
        $set{"$f\0$1"}++ if /^\Q$sign\E\s*(.*?)\s*$/ && length $1 >= 12;
      }
      \%set;
    }
    sub text { (split /\0/, $_[0], 2)[1] }
    sub ticket { my $s = shift; return $1 if $s =~ /^(?:WIP:? )?#(\d+)\b/; my @t = $s =~ /#(\d+)\)/g; @t ? $t[-1] : "" }
    my @named = run("git log --format=%B $base..HEAD") =~ /^(?:Undoes: *|This reverts commit )([0-9a-f]{7,40})\b/mg;
    my $diff = "diff -U0 --no-renames --no-color $base HEAD";
    my ($removed, $added) = (lines("-", $diff), lines("+", $diff));
    my %net; # per text, how many more lines the branch removes than adds back anywhere
    $net{text($_)} += $removed->{$_} for keys %$removed;
    $net{text($_)} -= $added->{$_} for keys %$added;
    my @bad;
    for (split /\n/, run("git log --no-merges --format=\"%H %s\" -60 $base")) {
      my ($c, $s) = /^(\S+) (.*)/ or next;
      next if $ticket ne "" && ticket($s) eq $ticket;
      next if grep { index($c, $_) == 0 } @named;
      my $show = "diff-tree -p --root -U0 --no-renames --no-color --format= $c";
      my $put = lines("+", $show);
      my ($n, $gone, %here) = (0, 0);
      for (keys %$put) { $n += $put->{$_}; $here{text($_)} += min($put->{$_}, $removed->{$_} // 0) }
      next if $n < 4;
      $gone += min($here{$_}, max(0, $net{$_} // 0)) for keys %here;
      next if $gone < 0.9 * $n;
      my $took = lines("-", $show);
      my $back = grep { $added->{$_} } keys %$took;
      next if keys %$took && $back < 0.5 * keys %$took;
      push @bad, sprintf("  %s %s (%d of the %d lines it added are removed here)", substr($c, 0, 12), $s, $gone, $n);
    }
    exit 0 unless @bad;
    print join("\n", @bad), "\n";
    exit 1;
  ' "$base" "$(sed -nE 's|^ticket/([0-9]+)-.*|\1|p' <<<"$branch")"
}

# attrs_of <onto>: a scratch folder holding <onto>'s .gitattributes files, printed, for trial()'s merge-tree to run in
# with an empty index: git before 2.40 ignores attr.tree (#2071).
attrs_of() {
  local d m o p
  d=$(mktemp -d "${TMPDIR:-/tmp}/land-attrs.XXXXXX") && d=$(cd "$d" && pwd -P) || return 1
  # A symlink's text isn't read as attributes, so only plain files are copied.
  while IFS=$'\t' read -r -d '' m p; do
    read -r m _ o <<<"$m"
    case $m:/$p in 1006??:*/.gitattributes) ;; *) continue ;; esac
    mkdir -p "$d/$(dirname "$p")" && git cat-file blob "$o" >"$d/$p" || { rm -rf "$d"; return 1; }
  done < <(git ls-tree -r -z "$1")
  echo "$d"
}

# Commit titles (#1489): a rebase continued on a conflict with GIT_EDITOR=true read "#N: ..." as a comment and dropped it.
# One line in $lost naming the first commit that lost its title while a sibling kept theirs; a plain scheme has none.
lost_title() { # <git log's range...>: what it reads, instead of everything from main or the build
  [ $# -gt 0 ] || set -- "$([ "$mode" = into ] && echo "refs/heads/$build" || echo main)"
  [ "$mode" = build ] || [ ! -x "$tools/commit-titles.sh" ] || lost=$("$tools/commit-titles.sh" "$@" 2>&1)
}

# ADR numbers at ship time (#1221): a docs/adr/NNNN-*.md this branch adds whose number main (a feeder: the build) took
# while it waited goes to the next free number, with its links and the branch's own "ADR NNNN" lines, in one commit.
# <onto> <branch> [<onto's name>]: sets renamed, the renames it committed; fails with what it left in the worktree.
adr_commit() {
  local n=${2#ticket/}
  renamed=''
  [ -f "$tools/ship-numbers.ts" ] || return 0
  renamed=$("$tools/citadel-node" --no-warnings "$tools/ship-numbers.ts" adr "$1" ${3:+"$3"} </dev/null) || return 1
  [ -n "$renamed" ] || return 0
  n=${n%%-*}
  git commit -q -m "${n:+#$n: }$(head -n 1 <<<"$renamed")" -m "Numbered at ship time by tools/land.sh (#1221):" -m "$renamed" || return 1
  sed 's/^/land: /' <<<"$renamed" >&2
}

mode_checks() {
  label=$branch # for the retro log's lines: which kind of run this is
  untouched="main is untouched"
  case $mode in
    into | full)
      label="$branch · into $build"
      [ "$mode" = into ] || label="$label, full"
      untouched="$build is untouched"
      # The main the build took in: schema-compat checks against it, not a later release main (#2067).
      if [ "$mode" = full ]; then LAND_BUILD_BASE=$(git merge-base HEAD main) && export LAND_BUILD_BASE; fi
      [[ $branch != build/* ]] || refuse "run it from a feeder's branch or the build minion's own, not from a build branch"
      git show-ref -q --verify "refs/heads/$build" || refuse "$build doesn't exist: its build minion makes it (git branch $build main), so nothing merged"
      for f in "${files[@]}"; do { [[ $f != -* ]] && [ -f "$f" ]; } || refuse "$f is not a file in $here: name the test files this change touched"; done
      if [ "$mode" = into ] && [ ${#files[@]} -eq 0 ]; then
        code=$(git diff --name-only "refs/heads/$build...HEAD" | grep -vE '\.md$|^docs/' || true)
        [ -z "$code" ] || refuse "name the test files this change touched (tools/land.sh --into $build <test files>): only a docs-only change (*.md, docs/) merges in untested, and it changes $(head -n 3 <<<"$code" | sed ':a;N;$!ba;s/\n/, /g')$([ "$(wc -l <<<"$code")" -le 3 ] || echo ' and more'). Nothing merged"
      fi
      claims_gate
      # This run changes the claims: its mark, written whole then moved into place (a half-written one reads as a dead run's).
      if [ "$mode" = into ] && [ -z "$check" ] && ! git diff --quiet "$(git merge-base "refs/heads/$build" HEAD)" HEAD -- build-claims.md; then
        claims_flag=$(claims_mark).$$ claims_new=$(claims_mark)-new.$$ # not a name claims_inflight's glob takes: it would drop it as a dead run's
        trap 'rm -f "$claims_flag" "$claims_new"' EXIT # then land_timing's
        queue_proc $$ >"$claims_new" && mv -f "$claims_new" "$claims_flag"
      fi ;;
    land)
      # A branch on a build's commits would put part of that build live. Not commits that came off main (a rolled-back
      # restart) after a merge of main took them into the build: the rebase below leaves those behind.
      taken=$(cut -d' ' -f1 "$state/taken-back" 2>/dev/null || true)
      while read -r ref; do
        for mb in $(git merge-base --all HEAD "$ref" 2>/dev/null); do
          git merge-base --is-ancestor "$mb" main && continue
          for t in $taken; do git merge-base --is-ancestor "$mb" "$t" 2>/dev/null && continue 2; done
          refuse "$branch carries commits of ${ref#refs/heads/} that main doesn't have, so landing it would put part of that build live; nothing landed. Merge it into the build instead: tools/land.sh --into ${ref#refs/heads/} <the test files you touched>"
        done
      done < <(git for-each-ref --format='%(refname)' 'refs/heads/build/')
  esac
  return 0
}
