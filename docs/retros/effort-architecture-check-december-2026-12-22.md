# Effort retro: Architecture check, December (Dec 22, 2026)

The server started this retro (#2885) once the effort's three minions had closed. December's architecture check (#2870)
offered three code moves, and Cara picked all three. #2874 moved the rules for which PC can work out of `server.ts`,
#2875 gave the question-card checks their own file, and #2877 merged the copies of the test VM rule. Times are Pacific, Dec 22.

**It went well:** three ships, none refused, no rebase conflicts, no corrections from a person.

| | Count |
|---|---|
| Wall time | 1 h 8 min, first minion created 13:16 to last ship live 14:24[^t] |
| Cost | $7.66 against about $24 in the briefs: #2874 $2.64, #2875 $0.90, #2877 $4.13[^t] |
| Ships | 3 landed of 3; 2 needed a flaky test rerun in CI[^land] |
| Follow-up bugs | 1: #2882, $2.02[^t] |

## Fixes

1. **The test VM handoff listed the rule's places by reading, and missed two.**
   - It named the pool, the placer and the scheduler. #2877 found a fourth file with a copy, `src/pool-oversize.ts`.
   - It also missed `noMachine()`, which should have followed the rule and didn't[^copies]. A CI job kept for a paused PC never
     fell back while a test VM was on. #2877 noticed and told the Taskmaster, and #2882 fixed it the same afternoon.
   - This repeats the ledger's "Briefs state a guess as fact".
   - **Fix:** `handoffs/handoff-citadel-merge-rule-handoffs.md`, on the start card.
2. **#2877 waited 41 minutes for a minion it shared no file with**[^wait].
   - The handoff said it "rebases on" #2874 "and any pool file it touched". #2874 touched none[^files].
   - Nobody was held up. The two were about the same rules, so waiting was a fair guess, but nothing checked it.
   - **Fix:** the same handoff: a chain names the shared file or the code it needs.
3. **A question left for the next minion never reached it.**
   - #2874 ended with a PC the pool calls free and the scheduler calls offline, "so the follow-up on `place()` can
     decide". #2877 was that follow-up, and its transcript never mentions it[^question].
   - I checked it here and it is harmless: `SchedGate.board` in `src/sched-gate.ts` clears that mark before it books a job.
   - **Fix:** `handoffs/handoff-citadel-chained-start-names-leader.md`, on the start card.
4. **The base check can't judge a test whose name is built.** #2877 and #2858 both reported it on Dec 22[^base]. The check
   compares the name as written, `${…}` included, with the name the run prints. I reproduced it.
   - **Fix:** `handoffs/handoff-citadel-base-check-built-names.md`, sent to the Taskmaster to start as a small bug.

## Seen, not fixed

- **Flaky tests:** `turn-supervisor` hit #2874 (fixed the same day by #2880), and `steer` hit #2877. Each rerun took about
  4 minutes[^land]. `steer` has one `flake` line in December's logs, so I left it.
- **Slow checks on a busy box:** #2874's test batches took 11 minutes, then up to 8 more, out of a 25-minute turn[^slow].
  Its last batches ran side by side while the box was loaded. One effort is too little to change a rule on.
- **The card's intro was wrong:** #2870 said the second option could change a status reading, but it was the third. #2870
  corrected it after the pick, and the options themselves were right.

## Spec gaps

None. All three handoffs settled their shape before the start.

## Keep

- #2874 ran old and new code side by side on 300 random worlds before deleting the old. #2877 did the same with
  20,000 pool states and 30,000 scheduler states (both counts are the minions' own).
- #2877 had to show the mismatch with a failing test first. That turned "found by reading" into three proven cases, one
  of which the handoff hadn't listed.
- Running #2874 and #2875 together was right: they shared only README's Layout table, as the briefs said.

## Where the numbers come from

All run 2026-12-22. `citadel-db` ids: #2874 is 5673, #2875 is 5674, #2877 is 5676, #2882 is 5707. The database and
`land.md` are in UTC, 8 hours ahead.

[^t]: `citadel-db "SELECT ticket_id, sum(cost_usd) FROM turns WHERE ticket_id IN (5673,5674,5676,5707) GROUP BY 1"`; `created_at` in `tickets` for 5673 is 21:16:14; #2877's `timing` line is 22:24:08. The $24 is the three briefs' "Expected cost" lines: 12, 4 and 8.
[^land]: `grep -E 'ticket/287[457]-' retro-log/2026-12-22/land.md` in the shared folder: 3 `timing` lines, all landed, and 2 `flake rerun` lines, 21:52:20 to 21:56:10 and 22:19:18 to 22:23:04. No `conflict` or `refused` line. For `steer`: `grep -c 'flake · test/steer' retro-log/2026-12-*/land.md`.
[^copies]: `git grep -nE 'isTestVm|\.vm\b' 8c5c5615c -- src` shows `pool-oversize.ts:52`; `noMachine` at `runner-fallback.ts:95` on that sha has no VM rule.
[^wait]: `citadel-db "SELECT datetime(created_at/1000,'unixepoch') FROM events WHERE ticket_id=5676 AND data LIKE '%so this minion started%' ORDER BY id LIMIT 1"`: 21:57:59, against 21:16:30 in `tickets`.
[^files]: `git log main --since='2026-12-22 00:00' --grep='#2874' --name-only --format=''`, and the same for `#2877`: no file in both.
[^question]: `grep -c "machine agent isn" <#2877's transcript>`: 0. #2874's words are in its last reply (`read_minion` 2874).
[^base]: `grep -rhE "base check (can't judge|skips) tests" retro-log/2026-12-22/`: 2 lines, 18:59 and 22:15 UTC.
[^slow]: Tool call to result times in #2874's transcript: 663 s for the batch at 21:21:39; 285, 416 and 494 s for the ones at 21:33. The turn is 25.3 min (`duration_ms`).
