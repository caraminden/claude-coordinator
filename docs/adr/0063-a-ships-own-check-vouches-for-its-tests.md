# 0063: Where GitHub runs no tests, a ship's own check lets a high-risk change go by itself

Status: accepted, 2026-12-23. Minion #2920. Replaces the last point of "Decision" in
[0058](0058-high-risk-ships-by-itself-while-healthy.md) ("A scheme with no passing test run on main on record keeps asking
until it has one, and is never put on hold") for schemes whose ships run the tests themselves. The kinds that always ask
([0062](0062-only-what-is-hard-to-undo-asks.md)) are unchanged.

FuckSpamTexts, Genesis Tree and VoiceAnalyzer test nothing on GitHub: `tools/land.sh` runs their whole check on perigee as each
change ships. With no GitHub run to go green, 0058 kept them asking for good. Asked "Should those tests count instead?", Cara
picked, 2026-12-23: "Yes, count them". The option said: "High-risk changes in those three then ship by themselves if their
tests pass as they ship. Hard-to-undo ones (deleting data for good, sign-in, ship scripts, loosened safety checks) still ask."

## Decision

- What counts is that this ship will run the full check, not that an earlier one passed. land.sh runs `CHECK` on the rebased
  commit before main moves, and a red one stops the ship, so nobody has to click a first ship and no pass is kept on record.
  A ship that ran no check can't be mistaken for a pass, as there is no record to write.
- `shipCheck` (`src/ship-hold.ts`) reads it from `tools/land.sh` and `tools/land.local.sh`: `CHECK` is set to something other
  than `true` or `:`, `CI_WORKFLOWS`, `CI_STATUS` and `LANES` are empty, and the repo has no GitHub workflow of its own
  (`citadel-heavy.yml`, the one Citadel sends jobs to, tests nothing). It is read from main, and from the branch too, whose own copy is
  the one that runs. It can't tell a test command from another one: whatever the scheme named as its check counts.
- A change to a file `CHECK` names (`tools/check.sh`, `gradlew`) asks: emptied, it would let itself through, and the server
  can't tell that from a stricter check, which 0062 lets go by itself. Limit: a file the check reads without naming it
  (`package.json`'s test script, a build file, the tests) isn't seen; the reviewer Grunt every ship has is what looks at those.
- A branch whose check isn't the one main has (it started before main's changed) asks, and is told to rebase.
- A branch that adds a GitHub workflow of its own, or whose check git can't read, asks.
- Still asking: a scheme with no check, one that tests on GitHub (until its first green run, as before), one with lanes (a
  change may take a lane with a smaller check or none), and one in fast mode with no green yet.
- These schemes go on hold as the others do, for a failed or rolled-back deploy. A red workflow or GitHub
  unread holds nothing there, since neither says anything of their tests.
- A green run on main still comes first: a scheme that has one on record behaves exactly as before.

## Not last green

A ship-time pass is not written to `last-green`. That setting is also the Releases page's roll-back target
(`src/rollback.ts`), and it lets go of a rolled-back app's hold; nobody asked for either to change here. It would also need
land.sh to report which check it ran, a pipeline change in every scheme's copy.
