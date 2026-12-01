# 0047: A green run on main's own code clears main's red, whatever branch it ran on

Status: accepted, 2026-11-30 and 2026-12-01 (#2550); built in src/ci-health.ts (`sameCodeGreen`, `ranWhatFailed`).

## Their words

- Josh, 2026-11-30, ~9:25 PM PST: "An older version of the code shouldnt supersede a more up to date version right?"
  Picked "Count same-code greens": "a passing full-suite run on main's current commit, or a newer one, clears the red,
  whatever branch it ran on. Greens on code that differs from main still never count."
- Cara, 2026-12-01, on #2550's card (most ship runs leave out the 48 ship and deploy script tests): picked "Yes, if it ran what failed".
- Cara, 2026-11-18 (kept, narrowed by the above): "never clear a red on main because another branch went green".

## Decision

A completed, successful run of the same workflow on another branch clears main's red when it started after the red,
ran the red's commit or a later commit on main (not a pull request's merge run), every job passed or was skipped, and
its job log's `run-tests:` line shows it ran what failed (kit lane never; product tier only when the red's known failing
files are not pipeline tests; all tests always; no line means another scheme's workflow, where passing jobs are the proof).
A green on code not on main, or on an older commit, never counts. "Back to green" names the branch and that it ran main's commit.
Not covered: the CI page's verdict still reads main's own newest run.
