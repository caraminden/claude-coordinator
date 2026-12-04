#!/usr/bin/env bash
# The light check's run (#1620; tools/light-check.sh starts it): on CI's side runner, through heavy-ci.ts, in a snapshot of
# a ship's branch rebased onto main. Args: <main's commit> [--burn-in]. Runs the ship's own and affected test files once
# (citadel-test --affected against main; with a public/ change, test/instant-open-browser.test.ts too), then each file that failed alone, on this commit and on main, as land.sh's
# train_alone does. Its last line is the verdict light-check.sh reads:
#   light check: green
#   light check: red: <file>, <file>       failed in the run, failed again alone here, and pass alone on main (or main
#                                          hasn't got them): the ship's own
#   light check: no verdict: <why>         flakes, main's own red, a run cut off, a setup that failed
# --burn-in (the quick train's check, tools/land/quick.sh; #2664): once that run is green, tools/burn-in.sh --ship <main's
# commit> too, as full CI's burn-in step: red on a file with a failed copy; a file skipped, not started or stopped at its
# limit is no verdict, never green. The light check runs without it.
# Niced, as the own check's run is: at peaks it shares Cara's desktop with a land's run and an own check.
# It always exits 0 once it has a verdict, so heavy-ci.ts's own status means only "it didn't run".
# LIGHT_CHECK_LIMIT (240 s) is the affected run's limit, LIGHT_CHECK_BUDGET (600 s) the whole run's (no file is pinned
# past it), LIGHT_CHECK_FILES (4) the most files pinned. LIGHT_CHECK_TEST and LIGHT_CHECK_NODE stand in for
# tools/citadel-test and tools/citadel-node in tests, LIGHT_CHECK_NPM for npm.
set -uo pipefail
base=${1:?usage: light-check-run.sh <main commit> [--burn-in]} burn=${2:-}
ct=${LIGHT_CHECK_TEST:-tools/citadel-test} node=${LIGHT_CHECK_NODE:-tools/citadel-node}
budget=${LIGHT_CHECK_BUDGET:-600} pin=${LIGHT_CHECK_PIN:-90}
verdict() { echo "light check: $*"; exit 0; }
git cat-file -e "$base^{commit}" 2>/dev/null || verdict "no verdict: main's commit $base isn't in this checkout"
out=$(mktemp) main=''
trap 'rm -f "$out" "$out.alone" "$out.burn"; [ -z "$main" ] || git worktree remove --force "$main" >/dev/null 2>&1' EXIT
# citadel-heavy.yml's own npm ci (#1863) clears the marker below, so this is a second, quick one: a ship that adds a devDependency was red
# here for want of it (#1789). Install when this commit's lockfile isn't the one last installed.
lock=$(sha256sum package-lock.json 2>/dev/null | cut -d' ' -f1)
if [ -n "$lock" ] && [ "$(cat node_modules/.light-check-lock 2>/dev/null)" != "$lock" ]; then
  "${LIGHT_CHECK_NPM:-npm}" ci --ignore-scripts --no-audit --no-fund >"$out" 2>&1 </dev/null && echo "$lock" >node_modules/.light-check-lock \
    || { tail -n 20 "$out"; verdict "no verdict: npm ci failed (its lines above say why)"; }
fi
rc=0
# The wide pick (#1928): a citadel-test from before --wide existed picks it by itself.
wide=--affected; grep -q -- '--wide' "$ct" 2>/dev/null && wide=--wide
# A ship touching public/ runs the front end's browser test too (#2242; Cara, 2026-11-27, "Go, with both changes" on
# #1912's count): the map leaves it out for its 41 CPU-s, and it went red in burn-in on front-end ships twice.
extra=()
# Path-limited, not piped to grep -q: under pipefail a SIGPIPE'd git would drop the browser test from a long diff.
pub=$(git diff --name-only --no-renames "$base" HEAD -- public/) || pub=x
[ -z "$pub" ] || [ ! -e test/instant-open-browser.test.ts ] || extra+=(test/instant-open-browser.test.ts)
nice -n 10 "$ct" "$wide" --base "$base" --timeout "${LIGHT_CHECK_LIMIT:-240}" "${extra[@]}" >"$out" 2>&1 </dev/null || rc=$?
tail -n 60 "$out"
# The quick check's burn-in (Cara, 2026-12-04, "Add that check first" on #2661's card): the riders' new and changed
# tests, and those mapped to their change, each as copies at once, so a racy test turns the quick check red as it would
# full CI. Skipped or out of time is no verdict (#2661's pick). BURN_IN_TIMES: the same file tests.yml keeps on a runner.
# LIGHT_CHECK_BURN stands in for tools/burn-in.sh in tests; LIGHT_CHECK_BURN_LIMIT (240 s) stops a hung one.
burn_in() {
  local b=0 bad=()
  mkdir -p "$HOME/.cache" 2>/dev/null && export BURN_IN_TIMES=$HOME/.cache/citadel-burn-in-times.tsv
  export NODE_COMPILE_CACHE=${NODE_COMPILE_CACHE:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/node-compile-cache} # one for all copies, as tests.yml's
  timeout -k 10 "${LIGHT_CHECK_BURN_LIMIT:-240}" nice -n 10 "${LIGHT_CHECK_BURN:-tools/burn-in.sh}" --ship "$base" >"$out.burn" 2>&1 </dev/null || b=$?
  echo "--- burn-in:"; tail -n 80 "$out.burn"
  [ "$b" != 124 ] && [ "$b" != 137 ] || verdict "no verdict: the burn-in ran past ${LIGHT_CHECK_BURN_LIMIT:-240}s"
  mapfile -t bad < <(sed -n 's/^burn-in: \(test\/[^ :]*\): failed in [0-9]* of .*/\1/p' "$out.burn" | awk '!seen[$0]++')
  [ ${#bad[@]} = 0 ] || verdict "red: $(printf '%s, ' "${bad[@]}" | sed 's/, $//')"
  [ "$b" = 0 ] || verdict "no verdict: the burn-in failed (status $b) with no test file named"
  ! grep -q '^burn-in: \(NO VERDICT\|SKIPPED\)' "$out.burn" || verdict "no verdict: the burn-in skipped or stopped a file (its lines above say which)"
  verdict green
}
case $rc in
  0) [ "$burn" = --burn-in ] || verdict green; burn_in ;;
  124 | 137) verdict "no verdict: the affected tests ran past ${LIGHT_CHECK_LIMIT:-240}s" ;;
  2) verdict "no verdict: citadel-test couldn't run them (its lines above say why)" ;;
esac
# The failed files, as citadel-test's reporter names them ("✖ test/x.test.ts:12 › name"), the first few.
mapfile -t failed < <(sed -n 's/^✖ \(test\/[^ :]*\.test\.[a-z]*\).*/\1/p' "$out" | awk '!seen[$0]++' | head -n "${LIGHT_CHECK_FILES:-4}")
[ ${#failed[@]} -gt 0 ] || verdict "no verdict: red (status $rc) with no test file named"
# <dir> <file>: 0 passes alone, 1 fails, else no answer.
alone() {
  [ -e "$1/$2" ] || return 0
  (cd "$1" && timeout -k 10 "$pin" nice -n 10 "$node" --test --test-force-exit --test-timeout=60000 "$2") >>"$out.alone" 2>&1 </dev/null
  local s=$?
  [ $s = 0 ] && return 0
  [ $s = 124 ] || [ $s = 137 ] && return 2
  return 1
}
bad=() unsure=()
for f in "${failed[@]}"; do
  if [ $SECONDS -ge "$budget" ]; then unsure+=("$f (out of time)"); continue; fi
  s=0; alone . "$f" || s=$?
  [ $s = 1 ] || { [ $s = 0 ] || unsure+=("$f (hung alone)"); continue; }
  git cat-file -e "$base:$f" 2>/dev/null || { bad+=("$f"); continue; } # new with this ship
  if [ -z "$main" ]; then
    main=$(mktemp -d) && git worktree add -q --detach "$main" "$base" >/dev/null 2>&1 || { main=''; unsure+=("$f (no checkout of main)"); continue; }
    [ -d node_modules ] && ln -s "$PWD/node_modules" "$main/node_modules" # else a file needing a package is red on main too
  fi
  s=0; alone "$main" "$f" || s=$?
  case $s in 0) bad+=("$f") ;; 1) unsure+=("$f (red on main too)") ;; *) unsure+=("$f (hung on main)") ;; esac
done
if [ ${#bad[@]} -gt 0 ]; then
  echo "--- run alone:"; tail -n 40 "$out.alone"
  verdict "red: $(printf '%s, ' "${bad[@]}" | sed 's/, $//')"
fi
[ ${#unsure[@]} -gt 0 ] && verdict "no verdict: $(printf '%s, ' "${unsure[@]}" | sed 's/, $//')"
verdict "no verdict: $(printf '%s, ' "${failed[@]}" | sed 's/, $//') passed alone (flakes)"
