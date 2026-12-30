#!/usr/bin/env bash
# The test run land.sh and deploy.sh make while holding the deploy lock, so it must always end (#377):
#   tools/run-tests.sh <log>     (from the repo to test; exits with the tests' status)
# --test-force-exit ends a test file once its tests are done even if one leaked a handle (a server a
# failed test never closed), and the time limit stops a test that hangs outright, with a line saying so.
# A run killed from outside before that limit (exit 137, an out-of-memory kill) gets a line of its own instead, not a
# hang (#1393): land.sh reads it as a lost run, with no verdict on the change.
# DEPLOY_TEST_TIMEOUT sets the limit in seconds (default 600; the suite takes 1-2 minutes).
# Each test (and hook) also has its own limit, CITADEL_TEST_TIMEOUT seconds (default 60; the slowest without its own
# { timeout } takes about 14 s), so one hang fails in a minute by name instead of holding the deploy lock for the whole
# limit (#999; tools/citadel-test and npm test use it too). Before any test, tools/parse-check.ts fails the run on a
# tracked .ts file that doesn't parse, which would hang every test that starts it.
#
# Test files run at most half the cores at once (#521): node's default is about 15 at a time on the 16-core box, and since
# #506 took away the idle-priority brake one run could fill it. CITADEL_TEST_CONCURRENCY overrides the number (npm test
# reads it too).
#
# A red run stays red here (Cara, 2026-11-10, "Keep failing, log it"). When it fails, each failed file runs again alone,
# once, only to label it: one that passes alone is a likely flake from load, and gets a `flake` line with the load
# average in the scheme's retro log (retro-log/<date>/land.md) so flaky files get counted. A hang is never rerun.
# The labels are what land.sh's CI gate reads (Cara, 2026-11-15, #767's card: "2 Rerun CI on flake-only red"): when
# every failed file in a CI run passed alone, it asks CI for one fresh run, which must be fully green to land. So the
# "<n> test file(s) failed; rerunning" line and the per-file labels below are its input: test/land.test.ts pins them.
# The reruns hold the deploy lock too, and a waiting land gives up after 15 minutes: DEPLOY_RERUN_TIMEOUT limits
# each in seconds (default 120, or 1.5 times the file's time in the full run when that is longer: test/land-overlap.test.ts takes
# about 190 s alone), DEPLOY_RERUN_BUDGET all of them together (default 300); a file left over is not rerun.
# DEPLOY_RERUN_DEADLINE (epoch seconds, set by tests.yml on a land's run) is when land.sh stops waiting for CI (#1240): no
# rerun goes past it, and after the first real failure the rest are not rerun, since one already makes the run a real
# red. A file not rerun has no label, so land.sh reads the run as red and refuses before its limit, instead of
# cancelling it at the limit and running the whole suite again on perigee to learn the same thing.
#
# Landing tests win over routine checks (#503): the run and its reruns get their own systemd scope in citadel.slice
# with CPUWeight=500, beside the host turns' slice and each person's container (100 each) and under the server's
# 1000, so the one test run holding the deploy lock isn't starved by minions' builds and the server stays first.
# When it runs in a unit of the user manager (the landing turn, or the server for a container's land tool), the
# scope is bound to it, so stopping that unit still stops the tests, as before. DEPLOY_TEST_CPU_WEIGHT sets the
# weight (empty: no scope). Without a user systemd to ask (no bus, no such slice) it runs as before, unweighted.
#
# While the full run goes, <log without .log>.progress holds its file counts (#545: tools/suite-runner.ts and
# tools/progress-reporter.ts), for the landing's wait in Citadel, and while the reruns go, theirs (#1368); it goes
# when run-tests.sh ends. In CI, tools/ci-progress.ts sends it on to the Releases page.
#
# In CI the reruns are a step of their own (#1374), so land.sh can see them start and wait for them: on Nov 20 the full
# run under load ended past the deadline above, and every failed file went unrerun. DEPLOY_RERUN_LATER=<file>: a red
# full run with files to rerun writes them there ("<rc> <load>", then "<file><tab><seconds>" lines) and stops, saying
# so; DEPLOY_RERUN_FROM=<file>: no full run, only the reruns of what that file lists (nothing listed: exit 0, nothing
# to add), each line as above. tests.yml's "rerun failed files alone" step gives them a deadline of their own.
#
# Exit 3: no test ran, because its temp file or log could not be written (a full or read-only TMPDIR, an unwritable
# log): a line on stderr says which, so the caller doesn't call it a red run (#553 F12a). node --test never exits 3.
# Exit 4: no test ran, because the packages of package-lock.json aren't here and couldn't be had (#1863). A checkout with
# none (the live one, an old minion's worktree) gets a link to the shared ones while this runs (tools/test-deps.sh).
#
# A run stopped at its time limit names the files with a failed test so far ("had a failed test when it was stopped: "),
# so land.sh can tell a ship's own red from a run that only ran out of time.
set -uo pipefail
log=$1
limit=${DEPLOY_TEST_TIMEOUT:-600}
rerun_limit=${DEPLOY_RERUN_TIMEOUT:-120}
test_limit=$((${CITADEL_TEST_TIMEOUT:-60} * 1000)) # each test, in ms (#999); a test's own { timeout } wins
budget=${DEPLOY_RERUN_BUDGET:-300}
deadline=${DEPLOY_RERUN_DEADLINE:-}
later=${DEPLOY_RERUN_LATER:-} from=${DEPLOY_RERUN_FROM:-}
concurrency=${CITADEL_TEST_CONCURRENCY:-$("$(dirname "${BASH_SOURCE[0]}")/mem-room" workers 2>/dev/null || echo $((($(nproc 2>/dev/null || echo 2) + 1) / 2)))} # by memory room, #1340
max_reruns=5 # more failed files than this is a broken change, not load
tools=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
weight=${DEPLOY_TEST_CPU_WEIGHT-500}
# npm test's leak guard: green tests that leave processes running are a red run (a rerun only labels). Each file also
# counts what it leaves behind (test/leak-file.ts, #1763), so a rerun alone runs it too: a leak red there is a real one,
# never a flake that passed alone. Nor is a file whose tests all passed in the full run and that the guard named there
# (#2593): its leak need not repeat alone (Dec 1: rootless podman's one pause process is charged to whichever file starts
# it first), so when it is clean alone it is labelled "not rerun", which keeps the run red, blames no file and logs no
# flake; a leak that repeats alone is "failed again alone", as before. A file with a failed test is labelled as any other.
guard=() rerun_guard=()
[ -r test/leak-guard.ts ] && guard=(--global-setup test/leak-guard.ts) rerun_guard=(--test-global-setup=test/leak-guard.ts)
cgroup=$(sed -n 's|^0::||p' /proc/self/cgroup 2>/dev/null)
scope=(systemd-run --user --scope --quiet --collect --slice=citadel.slice -p "CPUWeight=$weight")
# Only a unit below the user manager: a login's session-N.scope belongs to the system manager, which --user can't bind to.
[[ $cgroup =~ /user@[0-9]+\.service/.+/([^/]+\.(service|scope))$ ]] && scope+=(-p "BindsTo=${BASH_REMATCH[1]}")
scope+=(--)
[ -n "$weight" ] && timeout 20 "${scope[@]}" true >/dev/null 2>&1 || scope=()
say() { echo "run-tests: $*" >>"$log"; }
progress=${log%.log}.progress
# The reruns' counts, as tools/progress-reporter.ts writes the full run's, with a 5th line saying so (#1368): done,
# total, the file rerunning, the full run's failed files (tab-separated), rerun. Best effort, as the reporter's.
rerun_counts() {
  { printf '%s\n%s\n%s\n' "$1" "${#files[@]}" "$2"; (IFS=$'\t'; printf '%s\n' "${files[*]}"); echo rerun; } >"$progress.tmp" 2>/dev/null &&
    mv -f "$progress.tmp" "$progress" 2>/dev/null
  return 0
}
# "<file><tab><seconds the file took in the full run>[<tab>passed|leak]" lines into files, took and leaked: the reporter's
# (passed: every test in the file passed), or DEPLOY_RERUN_FROM's (leak: mark_leaks below found it).
parse_failed() {
  local l f t k
  files=() took=() leaked=()
  for l in "${lines[@]}"; do
    [ -n "$l" ] || continue
    IFS=$'\t' read -r f t k <<<"$l"
    files+=("$f") took+=("${t:-0}") leaked+=("$k")
  done
}
# Marks leak each failed file whose tests all passed and that test/leak-file.ts named in <log> ("leak guard: <file> left
# these behind", its path relative to test/); no other file keeps a mark.
mark_leaks() {
  local i n named=()
  mapfile -t named < <(sed -n 's/^leak guard: \(.*\) left these behind after its teardown.*/\1/p' "$1" 2>/dev/null)
  for i in "${!files[@]}"; do
    [ "${leaked[i]}" = passed ] || { leaked[i]=''; continue; }
    leaked[i]=''
    for n in "${named[@]}"; do
      { [ "${files[$i]}" = "test/$n" ] || [[ $n == */"${files[$i]}" ]]; } && leaked[i]=leak
    done
  done
}
# Best effort, as land.sh's conflict lines (the header as land.sh writes it: test/land.test.ts pins it): no shared folder or a failed write never changes the run's result.
log_flake() { (
  set +e
  [ -n "${COORDINATOR_SHARED_DIR:-}" ] || exit 0
  dir=$COORDINATOR_SHARED_DIR/retro-log/$(date -u +%F)
  mkdir -p "$dir" || exit 0
  [ -e "$dir/land.md" ] || printf '%s\n\n' '# Retro log: land.sh' 'Written by tools/land.sh, tools/run-tests.sh and the queued restart in tools/deploy.sh (no session id, so one file per day). One line per rebase conflict, per landing that fell back from CI to the suite on perigee, per test file that failed in a land or deploy run and passed alone (flake), and per fresh CI run after a red of flakes only (flake rerun: green, red, no answer or not started), a `broken test` line per file tools/known-flakes.ts calls a broken test, not a flake (#1487), and per fresh CI run after one cut off before any test failed (cut-off rerun, the same results), and a `bisect run` line per CI run of a red train'"'"'s bisect that gave a verdict. A `smoke` line per landing the smoke check refused before the line (#1012: what failed, its seconds; no timing line for it). Phase times in whole seconds (#565), - for a phase never reached: a `timing` line per landing that got in line, landed or not (line: waiting for the deploy lock; rebase; ci-queue: until a runner took the job; ci-run; fallback: the wait for a CI that gave no answer + the suite on perigee; deploy: pull, boot check and tests if any, until the restart was queued or the front end reloaded; live: from then until the deploy saw it live, the restart'"'"'s settle check included), and a `restart` line per queued restart (idle-wait: for the turns it would cut off and the lock; backup: the database copy; healthy: restart to the first healthy answer; settle: the check after it; then restart or handover: how the new server took over, #1170; then the outcome, and held <n> s for a starved box when it waited for one, #1417).' >>"$dir/land.md"
  branch=$(git branch --show-current 2>/dev/null)
  printf -- '- %sZ · flake · %s · load %s%s\n' "$(date -u +%T)" "$1" "$load" "${branch:+ · $branch}" >>"$dir/land.md"
) >/dev/null 2>&1 || true; }

# Each failed file alone, once, to label it; exits with the full run's status.
rerun_alone() {
  rerun_log=${log%.log}-rerun.log
  : >"$rerun_log"
  say "${#files[@]} test file(s) failed; rerunning each alone once to tell load from a real failure (the run fails either way; output in $rerun_log)"
  # A phase of their own in the landing's place in line (#553): with the full run they could outlast the waiters' stall.
  if [ -f "$tools/deploy-queue.sh" ]; then
    # shellcheck source=tools/deploy-queue.sh
    . "$tools/deploy-queue.sh"
    queue_phase "rerunning ${#files[@]} failed test file$([ "${#files[@]}" = 1 ] || echo s) since $(date +%H:%M)"
  fi
  SECONDS=0
  real=
  trap done_files EXIT
  for i in "${!files[@]}"; do
    f=${files[$i]}
    rerun_counts "$i" "$f"
    left=$((budget - SECONDS)) due=
    [ -z "$deadline" ] || due=$((deadline - $(date +%s)))
    if [ -n "$due" ] && [ -n "$real" ]; then
      say "$f: not rerun: a real failure already makes this run red"
      continue
    fi
    if [ -n "$due" ] && [ "$due" -le 0 ]; then
      say "$f: not rerun: CI's answer is due (land.sh stops waiting then), so the run counts as a real red"
      continue
    fi
    if [ "$left" -le 0 ]; then
      say "$f: not rerun: the reruns' ${budget}s ran out"
      continue
    fi
    # A long file gets 1.5 times its own full-run time, never less than the flat limit, and never more than the budget
    # or the time to the deadline left.
    want=$((took[i] * 3 / 2 > rerun_limit ? took[i] * 3 / 2 : rerun_limit))
    this=$((left < want ? left : want))
    [ -z "$due" ] || [ "$due" -ge "$this" ] || this=$due
    echo "== $f" >>"$rerun_log"
    began=$SECONDS
    timeout -k 10 "$this" "${scope[@]}" "$tools/citadel-node" --test --test-force-exit --test-timeout="$test_limit" "${rerun_guard[@]}" "$f" >>"$rerun_log" 2>&1
    frc=$?
    # 137 before its limit: killed from outside, as in the full run above (#1393). It says nothing, so no label.
    kind=$frc
    [ "$frc" -le 128 ] || [ $((SECONDS - began)) -ge "$this" ] || kind=killed
    case $kind in
      0)
        if [ "${leaked[i]}" = leak ]; then
          # "not rerun" is the readers' no-verdict label (tools/land/blame.sh, main-red.sh, src/land.ts): red, blaming no file.
          say "$f: not rerun: no flake label: every test passed in the full run but the leak guard found what it left behind (named above), which didn't repeat alone: a real red that blames no file"
        else
          say "$f: failed in the full run, passed alone: likely load, not your change (1-minute load $load)"
          log_flake "$f"
        fi ;;
      killed) say "$f: killed (exit $frc) when rerun alone after $((SECONDS - began))s, before its ${this}s limit: stopped from outside, so it has no label (an unlabelled file keeps the run red)" ;;
      124 | 137)
        real=1
        if [ "$this" = "$due" ]; then
          say "$f: rerun alone stopped after ${this}s, when CI's answer was due: counts as a real failure"
        else
          say "$f: hung when rerun alone (stopped after ${this}s): a real failure"
        fi ;;
      *) real=1; say "$f: failed again alone: a real failure" ;;
    esac
  done
  rerun_counts "${#files[@]}" ''
  say "the run still fails: a rerun alone only labels flakes and never turns a red run green; in CI, land.sh decides whether a red of flakes only gets one fresh run"
  exit "$rc"
}

failed=$(mktemp) || { echo "run-tests: could not make a temp file in ${TMPDIR:-/tmp} (full, or not writable), so no test ran" >&2; exit 3; }
: >"$log" || { rm -f "$failed"; echo "run-tests: could not write the log $log, so no test ran" >&2; exit 3; }

linked=
done_files() { rm -f "$failed" "$progress" "$progress.tmp"; [ "$linked" != linked ] || rm -f node_modules; }
# The packages the tests import, for a checkout with a lockfile: linked in for this run when the checkout has none.
need_deps() {
  [ -e package-lock.json ] || return 0
  linked=$("$tools/test-deps.sh" . 2>>"$log") && return 0
  echo "run-tests: the packages package-lock.json names aren't here and couldn't be installed ($(tail -n 1 "$log")), so no test ran" | tee -a "$log" >&2
  exit 4
}

# CI's rerun step: no full run, only the reruns the full run's step left (tests.yml).
if [ -n "$from" ]; then
  rm -f "$failed"
  [ -s "$from" ] || exit 0
  { read -r rc load; mapfile -t lines; } <"$from"
  [[ $rc =~ ^[0-9]+$ ]] || rc=1
  parse_failed
  [ "${#files[@]}" -gt 0 ] || exit "$rc"
  trap done_files EXIT
  need_deps
  rerun_alone
fi

# The pipeline's own tests (#581): tools/pipeline-files.txt lists the pipeline's files and the test files that run only
# its scripts. A change that touches none of those paths against main (origin/main on CI, which has no local main)
# runs every test file but those; a run with no main to compare with or nothing changed (main itself: the nightly,
# deploy.sh in the live checkout) runs them all. With the list in the repo the log's first line says which ran.
pipeline_tier() {
  local base changed path entry entries
  base=$(git merge-base HEAD main 2>/dev/null || git merge-base HEAD origin/main 2>/dev/null) || { why="no main to compare with"; return 1; }
  # --no-renames: a pipeline file renamed away shows under its old name too.
  changed=$(git diff --no-renames --name-only "$base" HEAD) || { why="git diff against main failed"; return 1; }
  [ -n "$changed" ] || { why="nothing changed against main"; return 1; }
  mapfile -t entries < <(tr -d '\r' <"$list" | sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e '/^$/d')
  # A `# lane-only: <path>` line (#2138): the path is in the pipeline lane but no pipeline test can read it (src/land.ts:
  # they import nothing outside test/), so changing it alone runs the product tier. 11 of 197 ship runs on Nov 25 ran
  # the pipeline's tests, about 100 s more, for src/land.ts alone. Every other reader of the list skips the line.
  local lane_only
  lane_only=" $(tr -d '\r' <"$list" | sed -n 's/^[[:space:]]*#[[:space:]]*lane-only:[[:space:]]*\([^[:space:]]*\).*/\1/p' | tr '\n' ' ')"
  while IFS= read -r path; do
    [[ $lane_only != *" $path "* ]] || continue
    for entry in "${entries[@]}"; do
      if [ "$path" = "$list" ] || [ "$path" = "$entry" ] || [[ $entry == */ && $path == "$entry"* ]]; then
        why="$path is a pipeline file"
        return 1
      fi
    done
  done <<<"$changed"
  gated=()
  for entry in "${entries[@]}"; do [[ $entry == test/*.test.* ]] && gated+=("$entry"); done
  return 0 # not the loop's last test: a list ending in a file that is no test read as "tier all" (#1477)
}
targets=(test/)
list=tools/pipeline-files.txt
if [ -r "$list" ]; then
  why= gated=()
  if pipeline_tier; then
    shopt -s nullglob
    targets=()
    for f in test/*.test.{ts,js,mjs,cjs,mts,cts}; do
      [[ " ${gated[*]} " == *" $f "* ]] || targets+=("$f") # node --test test/ runs these and no other (test/pipeline-files.test.ts)
    done
    shopt -u nullglob
    [ "${#targets[@]}" -gt 0 ] || targets=(test/)
    echo "run-tests: tier product (the ${#gated[@]} pipeline test files left out): this change touches nothing in $list" >>"$log"
  else
    echo "run-tests: tier all (pipeline test files included): $why" >>"$log"
  fi
fi

# The kit lane (#753, tools/lanes): a change to kit/ and light paths alone runs only the test files that read the kit
# (tools/kit-tests.ts), of those picked above. Against the same main as the tiers; the map is main's.
kit_lane() {
  local base lane
  base=$(git merge-base HEAD main 2>/dev/null || git merge-base HEAD origin/main 2>/dev/null) || return 1
  read -r lane _ < <(git diff --no-renames --name-only "$base" HEAD | "$tools/lane.sh" "$base") || return 1
  [ "$lane" = kit ]
}
if [ -r tools/lanes ] && kit_lane; then
  kit=() kept=()
  mapfile -t kit < <("$tools/citadel-node" "$tools/kit-tests.ts" 2>/dev/null)
  if [ "${#kit[@]}" -gt 0 ]; then
    if [ "${targets[*]}" = test/ ]; then
      kept=("${kit[@]}")
    else
      for f in "${targets[@]}"; do [[ " ${kit[*]} " == *" $f "* ]] && kept+=("$f"); done
    fi
  fi
  if [ "${#kept[@]}" -gt 0 ]; then
    echo "run-tests: kit lane: only the ${#kept[@]} test file(s) that read the kit (tools/kit-tests.ts)" >>"$log"
    targets=("${kept[@]}")
  else
    echo "run-tests: kit lane, but tools/kit-tests.ts picked none: running them all" >>"$log"
  fi
fi

# A tracked .ts file that doesn't parse fails the run before any test (#999): every test that starts it as a child would
# hang to the limit below. Only its "does not parse" lines count; the check itself failing (no git) is no verdict.
unparsed=$("$tools/citadel-node" --no-warnings "$tools/parse-check.ts" 2>/dev/null)
if [ -n "$unparsed" ]; then
  sed 's/^/run-tests: /; s/$/, so no test ran/' <<<"$unparsed" | tee -a "$log" >&2
  rm -f "$failed"
  exit 1
fi

unset CITADEL_TEST_PROGRESS # the reruns below write their own counts (rerun_counts)
rm -f "$progress" "$progress.tmp"
trap done_files EXIT
need_deps
started=$SECONDS
# node --test with its files started longest first (tools/suite-runner.ts, #1565): the same tests, limits and reporters.
CITADEL_TEST_PROGRESS_TO=$progress timeout -k 30 "$limit" "${scope[@]}" "$tools/citadel-node" "$tools/suite-runner.ts" --concurrency "$concurrency" --timeout "$test_limit" "${guard[@]}" \
  --failed-to "$failed" -- "${targets[@]}" >>"$log" 2>&1
rc=$?
red_files=$(sed -n 4p "$progress" 2>/dev/null) || red_files=
rm -f "$progress" "$progress.tmp"
load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null) || load='?'
# 124: timeout stopped it at the limit. 137 is timeout's KILL after a TERM that didn't take, but only past the limit:
# sooner, something else killed it (#1393: the desktop's out-of-memory killer), as deploy.sh says of its boot check.
# That is a lost run, not a hang: land.sh reads this line (with no test failed before it) as a run cut off from outside.
ran=$((SECONDS - started))
if [ "$rc" -eq 124 ] || { [ "$rc" -eq 137 ] && [ "$ran" -ge "$limit" ]; }; then
  # Tests still finishing in the last tenth of the limit: the suite is too slow for it, and hunting a hung test wastes a day (#3163).
  why='a test hung' counts=$(sed -nE 's/^when stopped: (.*)/\1/p' "$log" | tail -1)
  last=$(sed -nE 's/.*last test finished ([0-9]+)s before$/\1/p' <<<"$counts")
  if [ -n "$last" ] && { [ "$last" -le 1 ] || [ $((last * 10)) -le "$limit" ]; }; then why='too slow for the limit, not hung: tests were still finishing'; fi
  echo "run-tests: the tests ran past ${limit}s and were stopped: $why${counts:+ ($counts)} (the files still running are named on the \"still running:\" lines above)." | tee -a "$log" >&2
  # One line naming them, for land.sh's refusal (#2359: a lingering shard whose copy didn't pass either).
  stuck=$(sed -nE 's/^still running: ([^ ]+) \(.*/\1/p' "$log" | sort -u | paste -sd, - | sed 's/,/, /g')
  [ -z "$stuck" ] || echo "run-tests: unfinished when stopped: $stuck" | tee -a "$log" >&2
  [ -z "$red_files" ] || say "had a failed test when it was stopped: ${red_files//$'\t'/ }"
elif [ "$rc" -gt 128 ]; then
  echo "run-tests: the tests were killed (exit $rc) after ${ran}s, before the ${limit}s limit: stopped from outside (the out-of-memory killer?), not a hang, so this run says nothing about the change" | tee -a "$log" >&2
fi
[ "$rc" -eq 1 ] || exit "$rc" # green, hung or killed: nothing to rerun

mapfile -t lines <"$failed"
parse_failed
mark_leaks "$log"
[ "${#files[@]}" -gt 0 ] || exit "$rc"
if [ "${#files[@]}" -gt "$max_reruns" ]; then
  say "${#files[@]} test files failed: too many for load, so none is rerun"
  exit "$rc"
fi
if [ -n "$later" ]; then
  { echo "$rc $load"; for i in "${!files[@]}"; do printf '%s\t%s%s\n' "${files[$i]}" "${took[$i]}" "${leaked[i]:+$'\t'leak}"; done; } >"$later"
  say "${#files[@]} test file(s) failed; CI reruns each alone in its next step, with a deadline of its own"
  exit "$rc"
fi
rerun_alone
