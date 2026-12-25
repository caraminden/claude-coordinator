# Effort retro: Skill loops (Dec 25, 2026)

Cara asked whether a loop that rewrites a skill, tests it and rewrites it again is worth doing: "if this works it could become core to
our flows so its worth a big test". Thirteen minions later: **no skill was rewritten**, and ordinary Citadel changes now get two reviews.
Times are Pacific, Dec 23 to 24.

| | |
|---|---|
| Wall time | 25 h 9 min, 22:39 to 23:48[^t] |
| Cost | about $522: $63 in turns, about $459 in test runs the turns don't show[^cost] |
| Of that | the two loops and their siblings $290; the review tests about $155; the handoff test about $67; the rest $10[^cost] |
| Ships | 2 (#2928, #2970), both landed the first time, no conflict[^land] |
| Never did their work | 5: #2929 (split before it ran) and #2931 to #2934 (woken, stopped, closed)[^t] |
| Changes of direction | 3 of Cara's in the first 16 minutes: quality over cost, a one-shot version, no budget limit[^dir] |

## Findings and fixes

1. **The cheapest question was asked last.** The effort picked skills first and never checked that their wording was the problem.
   - After about $290 of loops, #2963 sorted 40 real failures for $6. None came from unclear wording[^sort].
   - The one result that shipped, a second review, was already visible in the reviewer's kept test record from Dec 21: 12 different bugs over two passes, against 9.5 for one[^kept].
   - Cara turned it around: "So is this whole concept useless or are we applying it wrong?"
   - **Fix (here):** `tools/skill-loop/README.md` starts with sorting failures, and `tools/review-escapes/README.md` says to read the kept passes before paying for a new test.
2. **Budget alarms saw about an eighth of the money (ledger repeat: "A new place for work to run ships without what… reads it").**
   - They add up turns only. #2928 booked $179.79 of runs, and its alarms counted $23.70[^cost].
   - `tools/review-escapes` never booked anything. #2930, #2962 and #2969 spent about $217 there that no record in Citadel holds[^cost].
   - **Fix (here):** that tool now books its runs. **Handoff:** `handoffs/budget-alarms-count-tool-runs.md`, so the alarms count booked runs.
3. **Test budgets covered the reviews and little else.** #2962 was briefed at $50 and cost about $90. Reviews were $54 of the $95 it reported; the rest
   was judging, blind checks, checking the cases and its own turns[^est]. #2966 went from $50 to about $67.
   - #2969 was then briefed at $85, above the $40 to $75 on the option Cara had just picked. It needed a second go and waited three hours for it[^wait].
   - **Fix (here):** the README line on pricing a whole test.
4. **A fix reached one of two twin tools.** #2928 found that a run which ends its turn, wakes and ends again keeps only its last words, and fixed its own tool.
   `tools/review-escapes` had the same fault. It cut one of #2962's reviews, which had to be rebuilt from its log[^cut].
   - **Fix (here):** both tools now read a run with the same function, with a test.
5. **The two-week check on the second review has no owner.** The first card offered one; the card Cara picked from left it out, and ADR 0064 names what
   would reverse the choice but nobody to count it[^two]. **Handoff:** `handoffs/second-review-two-week-check.md`.

## Looked at, no edit

- **Five loops were chained on the pilot shipping, not on its answer.** All five woke at 02:21 to a "can't tell". Their brief's stop line held them, for $3.17
  across the four that never ran[^t]. The new step 0 in the loop README says not to chain that way.
- **The reviewer isn't told that long output is cut to a 2 KB preview**, #2927's one clear lead. It explained none of the 13 misses #2930 studied, saves
  6 to 7% at best guess, and changing the reviewer means a $68 benchmark run. Add it the next time that text changes.
- **Four sets of checking scripts** were written in the reports folder. No further test is planned, so I didn't move them into the repo.

## Spec gaps

- What "better" means was open in the first brief ("trim") and settled by Cara within minutes: quality first. Nothing is left for her to judge.

## Keep

- **Rules written before the scored runs**, with a number that ends the test. It stopped #2930 after one pass and saved a second (about $27).
- **Held-out cases.** Without them the pilot would have reported an 8-point gain that wasn't there.
- **Testing the checker** with false findings mixed in: #2930, #2962 and #2969 all did, and it refused all 22.
- **Stopping.** Four loops were closed unrun, and #2966 advised against its own next step.

## Where the numbers come from

All run 2026-12-25. Internal ids: #2927 to #2934 are 5850 to 5857, #2962 5904, #2963 5905, #2966 5924, #2969 5930, #2970 5938. Reports are in the shared folder's `reports/`.

[^t]: `citadel-db "SELECT number, datetime(created_at/1000,'unixepoch','-8 hours'), datetime(closed_at/1000,'unixepoch','-8 hours') FROM tickets WHERE id IN (5850,5851,5852,5853,5854,5855,5856,5857,5904,5905,5924,5930,5938)"`, and `SELECT ticket_id, count(*), round(sum(cost_usd),2) FROM turns` for the same ids, grouped. #2929 has no turn; 5854 to 5857 cost $0.60, $1.02, $0.92 and $0.63.
[^cost]: Turns: `SELECT round(sum(cost_usd),2) FROM turns` for those ids, $63.24. Booked: `SELECT source, round(sum(usd),2) FROM outside_spend WHERE project_id=2 AND source IN ('minion:#2928','minion:#2930','minion:#2962','minion:#2966','minion:#2969') GROUP BY 1`: #2928 $179.79, #2966 $53.68, no other row. Not booked, from each report's cost section: #2930 $73.70, #2962 $80, #2969 $63, #2966 $8.72. Loops: #2928 $203.49, #2930 $83.42, #2931 to #2934 $3.17. Review tests: #2962 $90.21, #2969 $64.87.
[^land]: `grep -E 'timing.*ticket/29(28|70)-' retro-log/2026-12-2[45]/land.md` in the shared folder: 2 lines, both "landed"; no `land conflict` line names them.
[^dir]: Events 1967283 (22:45), 1967444 (22:50) and 1967619 (22:55), the Taskmaster passing on Cara's words.
[^sort]: `skill-loop-targets-2026-12.md`, the cause table: 0 of 40 from both readers. Turns: $6.26.
[^kept]: `skill-loop-reviewer-2026-12.md`, "A better bet"; the passes are the record of #2779.
[^est]: `Expected cost` in the brief of 5904 (event 1985188) and 5924 (event 1993887); `two-reviews-2026-12.md`, "What this test cost". The report estimated its own turns at $15; `turns` has $10.21, hence $90.
[^wait]: Card option in event 1991119, brief and start card in events 1996342 and 1996341 (15:48), Start in event 1997570 (18:48).
[^cut]: Commit b82337d74; `two-reviews-2026-12.md`, "How far to trust this".
[^two]: Event 1991119 (the offer) and event 1998180 (the card she picked from); `docs/adr/0064-two-sonnet-reviews-per-change.md`.
