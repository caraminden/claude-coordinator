# Effort retro: Short prompts (Dec 24, 2026)

Cara picked two prompts from a video. #2937 looked for on/off flags that can contradict each other, and #2938 looked for written
rules a check could hold instead. Seven minions built what the two audits found: six bug fixes (#2940 to #2943, #2958, #2959) and
one text cut (#2955). Times are Pacific, Dec 23 to 24.

| | Count |
|---|---|
| Wall time | 8 h 42 min, 23:31 to 08:13. No turn ran from 01:42 to 07:18, while three pieces waited for Cara's morning picks[^t] |
| Cost | $51.42: audits $25.88, six fixes $19.13, text cut $6.41[^t] |
| Ships | 7 branches, 7 `land.sh` runs, all landed the first time. No rebase conflict[^land] |
| Hand-offs refused before `land.sh` | 2, both for a risk reason over 300 characters (#2940, #2941)[^risk] |
| Bugs | 18 reproduced, 4 that matter in everyday use[^report] |
| Person corrections | 2, both Cara sending back a Settings edit of #2955's[^revise] |

## Findings and fixes

1. **"A check holds this" was accepted after reading the check, not after seeing it refuse (ledger repeat: "Briefs state a guess…").**
   #2938 promised about 8,000 characters of cuts. #2955 could make 5,218[^cut].
   - It opened each check, as its handoff asked. That caught the `--affected` rows: since #1928 it only names the mapped tests.
   - It still cut rules that checks hold only in part, and three review findings had four of them put back or reworded: force-pushing
     someone else's branch, two rules that no hook holds on Codex turns, and an exception in the pipeline lane[^review].
   - The Trans Agenda's version of the same handoff asks that each check "still fails on a scratch break". That is the better test.
   - **Fix:** `handoffs/handoff-citadel-cut-text-scratch-break.md`, for the kit's writing skill.
2. **#2955 twice recommended saving text that is also written elsewhere.** Both cards named the other copy, and both said "save
   anyway". Cara sent both back: "We should only have instructions in one place"[^revise]. Following that cut 800 more characters[^more].
   - **Fix:** the same handoff: when the card names a copy, remove the copy first.
3. **#2941 took 69 minutes; the other five fixes took 7 to 30.** About 22 of them went on a test in `test/usage-limit.test.ts` that times out
   under load[^flake].
   - By 00:27 it had shown that main fails the same way. It measured again from 00:47, because two of its new tests had gone red.
   - Those reds had one cause: the tests counted every turn on a shared server, including a late one left by the test that timed out.
   - **Fix (shipped here):** a rule in `.claude/rules/tests.md`.
   - The timeout itself has no fix yet. It has not failed CI since Nov 24[^ci], so I left it for the weekly ship lessons run, which reads
     the "Not fixed" line #2941 left.

## Looked at, no edit

- **Suggested fixes were often wrong or too small.** All six causes held, but five of the six fixes had to change: #2940, #2941, #2942,
  #2943 and #2959. The handoffs said which fixes had been tried, so nobody was misled, and review or the Verifier
  caught each gap before it shipped. #2940's proof cleared the buttons with `null` where the server sends an empty list.
  `.claude/rules/tests.md` already says to test with what the server stores.
- **The risk reason's 300-character limit** has refused 12 hand-offs from 11 minions since Dec 9, in five schemes[^risk]. Each costs one more call,
  so a code change isn't worth it yet.
- **#2937 reported a cost of about $27; the recorded cost is $15.31**[^t]. The wrong figure is in its report and in the brief sent
  to other schemes. It was labelled an estimate there, and nothing was decided on it that I could find.
- **#2943 waited about 100 minutes for #2939.** That order was right: both change `public/machine-connect.js`.

## Spec gaps

None. Both audits had a clear "Done when", and Cara's "If it goes well lets send it to my other schemes" was acted on at 23:49.

## Keep

- **The bug fixes were split by file.** No file was changed by two of the six, and none had to message another[^files].
- **Each audit ended in a shorter brief for other schemes.** Peek Auras and Mandate ran the flag hunt for $5.17 and $5.21, a third of
  Citadel's $15.31. It led to five more fix minions there[^down].
- **Proof before handoff.** Every bug fix started from a failing test.
- **Three audits of written rules agree:** most rules need judgement. Of 1,870 here, only one unchecked rule was broken often.

## Where the numbers come from

All run 2026-12-24. Internal ids: #2937 5861, #2938 5863, #2940 5867, #2941 5868, #2942 5869, #2943 5871, #2955 5897, #2958 5900,
#2959 5901.

[^t]: `citadel-db "SELECT ticket_id, count(*), round(sum(cost_usd),2), sum(duration_ms)/60000 FROM turns WHERE ticket_id IN (5861,5863,5867,5868,5869,5871,5897,5900,5901) GROUP BY 1"`; `ended_at` in `turns`, `created_at` and `closed_at` in `tickets`.
[^land]: `grep -E 'timing.*ticket/29(40|41|42|43|55|58|59)-' retro-log/2026-12-24/land.md` in the shared folder: 7 lines, all "landed". No `land conflict` line names these branches.
[^risk]: `citadel-db "SELECT k.project_id, k.number, e.id FROM events e JOIN tickets k ON k.id=e.ticket_id WHERE e.kind='claude' AND e.created_at>1796800000000 AND e.data LIKE '%Error: Risk reason is too long%' AND e.data LIKE '%tool_use_id%' AND k.id<>5926"`: 12 rows, 11 minions. Ours are events 1976426 (412 characters) and 1978212 (439).
[^report]: `reports/tangled-flags-2026-12.md` in the shared folder: 44 suspected, 18 reproduced.
[^revise]: Events 1984817 (07:57) and 1984929 (07:59) of ticket 5897. The second holds the quote.
[^cut]: #2955's own measure, event 1985020: 3,669 in the repo, 610 in the scheme text, 939 in the Citadel-wide text. The "about 8,000" is the Goal of `handoffs/shipped/cut-text-checks-hold.md`.
[^review]: A Grunt's reading of ticket 5897, plus ship lesson 2976 (`--affected`, Codex) and the ship's last commit title (event 1984344). The review's fourth finding was wording.
[^more]: Before the cards: 437 and 312 characters (event 1984360). After: 610 and 939 (event 1985020).
[^flake]: `Bash` calls of ticket 5868, by `created_at`: 00:15:19 to 00:27:47 and 00:47:22 to 00:56:47. Final rate for "the wait and its held messages outlive a restart": 5 of 10 on both versions (event 1978163).
[^ci]: `citadel-db "SELECT max(at) FROM flake_events WHERE project_id=2 AND file='test/usage-limit.test.ts'"`: 20:29, Nov 24.
[^files]: `git log main --name-only --grep '^#29\(40\|41\|42\|43\|58\|59\)'`, checked by a Grunt, which also found no `message_minion` call among the six.
[^down]: `turns` for Peek Auras #1523 and Mandate #269. The fix minions are Peek Auras #1525 and #1530, and Mandate #270, #271 and #274.
