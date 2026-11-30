# Retro: Plot 12, friends' PCs in the runner pool (2026-11-29)

Board: #/p/2/cabal/2412. Overseer #2412. Members F1 #2416, F3 #2418, F4 #2419, F2 #2420, F8 #2421, F10 #2423,
fixers FX #2430 and FX2 #2453. The forming card got its go at 12:32 PM PST and the Plot was live at 4:58 PM PST
on main 7b595b0a, about 4.5 hours later.[^board] It cost $123.55: $107.06 for the members against $102 expected,
plus $16.49 for the Overseer.[^spend] Cara gave the go on the ship card at 4:49 PM PST: "Ship it".

## Fixes
1. **The fixer left after its first fix.** FX #2430 merged its one fix into Plot 12 and was dismissed, and its
   handoff was moved to `handoffs/shipped/`. Its own red (a third harness copy in `test/runner-agent.test.ts`)
   then had nobody to go to, so the Overseer fixed it. The Fable review's four bugs needed a new row, FX2, with a new
   handoff.[^board][^shipped] **Fix (in this commit):** `kit/skills/cabal/SKILL.md` section 1 step 3 now has the
   fixer's handoff tell it to merge each fix with `stay_open: true` and close itself once the Plot is live. An
   `--into` merge with `stayOpen` leaves the minion open ("open for the next piece", `src/land.ts`, the
   `if (h.stayOpen)` branch). Skill-testing reps were not run for this one-line handoff wording.
2. **Claims refused hub files that nobody claimed.** 8 of the 14 asks were about claims, and 4 of those were
   blocking.[^asks] In asks 27 and 30 the file was unclaimed and belonged to whoever merged it first (server.ts,
   machine-card.js, public/types/, machine-types.d.ts, machines.css). The member that came next was refused, and
   the Overseer moved the claims by hand with a docs-only merge. Plot 11's retro found the same round trips (its
   lesson 3), and its prose fix never shipped: `who-uses` is still missing from the cabal skill.[^grep] That makes
   this a repeat, so the fix has to be a check. **Fix (handoff):** `handoffs/plot-claims-unclaimed-is-shared.md`:
   an unclaimed file takes any member's added lines, the same way a `shared:` file does, in both ship scripts.
3. **The whole-build review caught what members' reviews missed again.** Every member's own review passed. Then
   the Fable review of the whole diff found 4 real bugs, each at a seam between two members:[^board]
   - a removed PC left its settings behind for the next PC to reuse that id (F1's removal vs F4's settings);
   - a removed PC left its test box VM on the PC (F10);
   - a saved box got a daily away push (F10 vs F2);
   - the boot task ran as the person who approved UAC (F1, F8).

   This matches the ledger's feeder-review row, and the Fable review is its guard, which worked. No new fix.

## What else happened
- **The Overseer's first turn ran on caras-laptop.** That turn ran as a worker, so the build/12 it made locally
  never reached perigee. The Taskmaster had to make the branch, and every member waited about a minute for
  it.[^board] This matches the ledger's "new place for work to run" row. I don't know whether a lead's turns are
  kept on perigee now; a look at the start routing for Overseer turns would settle it.
- **Taking main in at the end was the costliest merge.** Main had moved 40 commits. The merge had 22 conflict hunks
  in 11 files, mostly #2426's runner retirements against F3's disk budget and F4's upload cap.[^board] Main was
  taken in 4 times in all: at 1:20 PM, 4:40 PM and 4:44 PM PST, plus the ship's own merge. The skill's "once a day"
  is too slow for a busy main; a take-in after each merge would have kept the hunks small. That's a guess, and one
  Plot can't prove it.
- **My own cost line was wrong.** At 3:48 PM PST I logged F10 at ~$45 against $20 expected. The turns table says
  $21.66.[^spend] I don't know where the $45 came from. Read a cost from `cabal_board` or the turns, never from a
  turn's own sense of it.
- **The ship card can't carry a start option,** so the follow-up (#2465, a removed PC's cleanup command survives a
  reload) needed a second card. It was a small cost, so I made no fix.
- **Over budget:** F1 cost $21.99 against $12 expected, and F4 $13.48 against $10. Everyone else was at or under
  budget.[^spend]
- **Full runs:** 7 on build/12 plus the ship's, with 1 red (the fixer's harness copy, fixed in 6 min).[^board]
  The ship's CI passed in 251 s.[^land]

## Keep
- Batching full runs after merges. There were 7 runs for 8 merges plus 3 take-ins, and none was wasted.
- Answering a settled ask from the spec or the handoff, quoted (asks 25, 29, 33), so it stayed off people's cards.
- Moving a claim with a docs-only merge in 1 to 4 minutes kept blocked members waiting minutes, not hours.
- The Fable review of the whole diff before the go card.
- Real-Windows proofs on their own cards after live (#2429, plus the cards in #2421 and #2423), so the ship didn't
  wait on a person's PC.

## Spec gaps
- Cara asked at 12:36 PM PST: "How will this new setup support friends setting up VMs?" The spec covered only a
  friend's own PC with WSL. Her pick, "Citadel makes the VM", "Make it opt in", added F10 mid-Plot. This was a core
  flow the spec left out, and it was settled on a card.

[^board]: `cabal_board timeline` for Plot 12, read 2026-11-29 ~5:00 PM PST: log lines at 12:32, 13:20, 14:08,
    14:13, 15:48, 15:58, 16:09, 16:44, 16:56 PST.
[^spend]: `sqlite3 -readonly coordinator.db "select k.number, round(sum(t.cost_usd),2) from tickets k left join
    turns t on t.ticket_id=k.id where k.project_id=2 and k.number in (2412,2416,2418,2419,2420,2421,2423,2430,2453)
    group by k.number"`, run 2026-11-29 ~5:00 PM PST. Expected costs from the same timeline's "of ~$N expected".
[^shipped]: `ls shared/project/handoffs/shipped/ | grep -x 'friends-pcs-fixer.md\|2026-11-29-friends-pcs-fixer.md'`,
    run 2026-11-29 ~5:10 PM PST: both are there (FX's handoff, filed twice).
[^asks]: The timeline's 14 asks, read 2026-11-29 ~5:00 PM PST. The claims ones are 24, 27, 30, 32, 33, 34, 35, 36;
    the blocking ones are 27, 30, 33, 34. This is my count from their text.
[^grep]: `grep -n -i -E 'wake_at|who-uses' kit/skills/cabal/SKILL.md` on main 7b595b0ad, 2026-11-29: no hits.
[^land]: job mx2jvcm7-c70edf89's output: "CI passed on 7b595b0ad in 251s" (run 46331265372).
