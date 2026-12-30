# 0035: Quick train: low ships that touch nothing sensitive ship on a quick check

Status: accepted, 2026-11-24; the gap train built and off, 2026-11-27 (#2243). Minion #1910. Design: shared folder, `specs/quick-train.md`; measured in
`reports/quick-train-measured-2026-11-24.md`; five handoffs, `handoffs/quick-train-1` to `-5`.

- **Josh, 2026-11-24:** "what if we had a low risk ship lane that didnt run tests or ran very limited tests?" and "The idea
  would be to intelligently create trains of the same risk and therefore test requirements right?"; then, on the plan
  card: "Plan approved: build it this way." The plan is narrower than the "All low-risk ships" pick.
- **What it reverses:** Cara's "Fast mode on Citadel itself: Later" (2026-11-18) and "not on citadel" (2026-11-19). ADR
  0011's fast mode itself stays off for Citadel: this is a separate train.
- **Who qualifies:** risk low, no sensitive file (pipeline, saved data, sign-in and access, tripwire and push guard, kit
  templates, turn start, Citadel UI contract), every path known to the affected map, at most 40 test files picked. It is
  judged from the files, not the label.
- **Why not every low ship:** 73 of 317 low ships touched a sensitive file. 224 qualify (71%). Reds the quick check would
  have missed in 10 days: 4, all tests out of date or guards. Adding medium would have missed 6 of 16, two real bugs.
- **The train:** up to 6, in line order, after the full train in progress. The full suite runs on main behind it, once
  each. A red reopens the ship's minion. No auto-revert (#1006, M10). Nothing on perigee.
- **Ruled out:** a separate lane that moves main under a full run; a low ship filling an empty seat on a full train
  (#1899: each rider has its own full check); splitting quick trains by front end and server.
- **The gap train, built off (#2243, `tools/land/quick.sh`):** Cara, 2026-11-27: "Go, with both changes", the second
  "Re-read this count after a week, with #1896's failing test looked up, before the quick lane skips CI for real." So it
  ships switched off, and with it off the line ships exactly as before (`test/land-quick-train.test.ts`). A person turns
  it on after that recount, on perigee: `touch "$(git -C ~/claude-coordinator rev-parse --absolute-git-dir)/cc-deploy/quick-train-on"`;
  removing that file turns it off again, and `LAND_QUICK=0` turns it off for one ship. The plan pairs each quick train
  with a full run on main behind it (piece 4, below); before it, the only full suite over a quick top was the next full
  train's, so at most one quick train ships between full ones.
- **The run behind, piece 4 (#2244, `tools/land/behind.sh`, `src/fast-mode.ts`'s quick scheme):** each quick train
  shipped writes a line in `<state>/quick-behind` (its base, top, and each ship's top with its #N). The next full train's
  CI run counts: green over the top clears the line; red on a file that also fails alone on main's tip (`train_main_red`,
  which still ships through it, #2212) marks it. Else, with no ship waiting in line (30 minutes at most), the server runs
  `tools/land.sh --verify` on the top: the full suite on CI, out of line. A red's real files (not passed alone, not a
  known flake) run alone, twice, on the base and each ship's top, oldest first: the first ship one fails on is its
  culprit, whose minion is told with the failing files, tagged urgent so its fix goes first, and the Taskmaster hears
  after 30 minutes. Red on the base is main's own: the Taskmaster's. Passing alone everywhere blames nobody. Reuses fast
  mode's pin, ledger and escalation (ADR 0011), not a second hold. Off, no line is written and nothing runs.
- **The quick check burns in, before switching on (#2664):** the recount (#2661, `reports/quick-train-recount-2026-12-04.md`
  in the shared folder) found 3 reds in a week the quick check would have let through, all burn-in (a new or changed
  test failing as copies at once). Cara, 2026-12-04, on #2661's card, picked "Add that check first": "Stays off for now.
  A minion makes the short check also run new and changed tests many times at once (a ship-pipeline change, so you'd
  approve its ship), then you're asked to switch on. Who qualifies stays the same." So the quick check
  (`tools/light-check-run.sh --burn-in`) runs `tools/burn-in.sh --ship <full top>` over every rider's change once its
  affected run is green, the same pick full CI burns in. A failed copy is red on that file and pins the ship that changed
  it, as any red; a file skipped, not started or stopped at its limit, or a burn-in past 240 s, is no verdict, so the
  front goes on as a full train's front (#2661's pick, not Cara's). Its limit, `LAND_QUICK_LIMIT`, went from 720 s to
  900 s, and it waits for a runner only while 360 s are left for the run, for the burn-in. The light check runs without it. Switching on is still a person's
  `touch` above.
- **A runner waited for 60 s, not 360 s (#3166):** `LAND_QUICK_QUEUE`, its own setting; the light check keeps
  `LAND_LIGHT_CHECK_QUEUE` (360 s, ADR 0020). Cara, 2026-12-30, picked "Cut the wait" on the card "Some small ships lose
  6 minutes waiting for your desktop when it's busy." Of the 32 quick checks sent from Dec 20 to Dec 30, 23 got a runner:
  19 within 40 s, the rest after 59, 95, 124 and 131 s. The other 9 got none and ran the full suite anyway (285 s on
  average for rebase and tests): 7 lost the 6 minutes, and 2 behind a full train about 2. At 60 s those 9 save about
  40 minutes in all, and the 3 slow ones lose about 8. Waiting 135 s would keep those 3 and cost the 7 about 9 more.
  - A check started behind a full train gives up at 60 s too, though that train may run minutes more. None of the 4 such
    checks in those days got a runner between the 60 s and the train's end.
  - One check decides: a front whose check gave no verdict, or was red in its own file, runs the full suite, and no longer
    starts a second quick check when the line behind it is empty.
