# Effort retro: Big 5.6 review push (Dec 21 to 22, 2026)

The server started this retro (#2893) once all 17 minions had closed. Three opened the effort: a page to clear the backlog
(#2770), a code review (#2771) and a product review (#2781). Cara picked 14 of the 15 ideas on #2781's page, and #2835 to
#2848 built them. Times are Pacific, Dec 22 unless a line says otherwise.

**It went well.** All 14 picks are live, for less than their briefs guessed. The one thing Cara corrected was the
ships-unless-held idea, on the picks page and before it was built. What went wrong was mostly waiting.

| | Count |
|---|---|
| Wall time | 22 h 57 min, Dec 21 16:55 to 15:52[^t] |
| Cost | $162.64: the openers $57.35, the 14 builds $105.29 against $126 in their briefs[^t] |
| Ships | 16 `land.sh` runs: 15 landed, 1 refused at CI (#2842). 2 more refused at the quick check first (#2835, #2844)[^land] |
| Rebase conflicts in the ship log | 1: #2845, `test/push.test.ts`[^land] |
| Biggest overrun | #2848: $27.98 against about $17, after three review rounds and a Verifier[^t] |

## Fixes

1. **A wait on the database goes blind once the server takes it over, and the last fix missed the cause.**
   - #2848 waited 3 hours for a switch that had happened 3 minutes in[^wait]. Citadel's shipping instructions kept the
     old rule until 14:48.
   - A handed-over wait runs without the turn's token, and `citadel-db` refuses without it. I reproduced it[^wait].
     #2848's first try also had a typo in its query; its corrected second one ran out the same way.
   - The 5.6 models retro met this with #2772 and called it fixed by #2805. #2805 shows a wait's errors, but this one only
     starts after the turn has let go. #2810's wait ran out blind the same night[^wait].
   - **Fix:** `handoffs/handoff-citadel-wait-database-blind.md`, sent to the Taskmaster to start as a small bug. That
     retro's line is corrected here.
2. **#2835 shipped a flaky test after two checks had seen it fail.**
   - The quick check saw it fail, then pass alone, and said "likely load, not your change". It was its own changed test.
   - In CI the test failed when run alone, then its ten copies were cut off after 4 seconds, so there was no verdict[^flake].
   - #2842's ship went red on it, and #2842 fixed it: about 17 minutes.
   - **Fix:** `handoffs/handoff-ship-flags-own-flaky-test.md`, on the start card.
3. **#2847 was built by 04:59 and shipped at 15:52.**
   - It held its ship for 10 h 21 min on a card sent only to Josh[^josh]. Cara had already picked the feature and could have
     answered. Cara did, at 15:20.
   - The handoff said to show Josh the mock "before building past the first slice". It didn't say what happens with no answer.
     The minion built everything and held the ship instead.
   - **Fix:** `handoffs/handoff-citadel-big-5-6-review-push.md`, on the start card.
4. **Our own test rules sent two minions to run the whole suite on one runner.**
   - #2844's run was stopped at its 20-minute limit. #2848's was cancelled unused after 34 minutes, because posting the ship
     card runs the suite split up[^suite].
   - **Fix (shipped here):** `.claude/rules/checks.md` no longer says to. The turn note and the kit's hint say it too; those
     are in the handoff above.
5. **What a builder couldn't finish went into a "Not fixed" line, and nobody owned it.**
   - #2846 folded the Taskmaster messages, but its handoff fenced off what is stored. An opened line still stops at 200
     characters: 100 of 124 such lines were cut[^cut]. It ticked that Done when line and listed the limit below it.
   - #2771 marked two cloud-turn bugs "fix before the cloud switch goes on" and handed them to no one.
   - The skill already says to list each unmet Done when line, so more text won't help.
   - **Fix:** `handoffs/handoff-sent-notes-open-in-full.md`, sent to the Taskmaster to start as a small bug, and
     `handoffs/handoff-cloud-turns-lose-answers.md`, on the start card.

## Seen, not fixed

- **The split and the order were sound.** Four of the five waits on another minion had shared code behind them. #2846 waited
  32 minutes on #2840 for `public/thread.js`, which #2840 never touched[^late].
- **Five minions sat ready for 21 to 63 minutes before their first word:** #2838, #2841, #2843, #2844 and #2846[^late]. The
  box was busy, but I don't know the cause: nothing in their chats says why. Fourteen starts in five minutes probably
  didn't help.
- **Briefs were mostly right.** Of 33 findings handed to the five code minions, two were already gone (P9, J1). #2839's
  suggested fix still let red tests through. #2845's rule would have cleared other members' pins; review caught it.
- **#2770's page offered Approve for six picks that only work on their own card,** so Cara clicked each twice. One page, one time.
- **Slow Verifiers:** 46 minutes on #2839, 28 on #2842 and 26 on #2837. Each found a real bug.

## Spec gaps

- What "who can see what" covers in the kinds that always ask. #2848's fresh-eyes read Cara's words as leaving it out. It was
  listed on the ship card Cara approved, so I left it.

## Keep

- The Verifier caught what #2848's reviews missed: an import that would have taken away every minion's tools.
- #2771 had fresh checkers try to break its findings, and the builders found 31 of the 33 still real.
- #2781 wrote each pick and each of Cara's notes into the handoff before its minion started, and mailed #2848 the late one.

## Where the numbers come from

All run 2026-12-22. IDS is `5491,5492,5504,5610,…,5623`, the 17 minions' internal ids (#2835 is 5610, and so on up to #2848,
5623). The database and `land.md` are in UTC, 8 hours ahead. Paths are in the scheme's shared folder unless they start with
`test/` or `tools/`. Findings with no footnote are four Grunts' reading of the chats.

[^t]: `citadel-db "SELECT ticket_id, round(sum(cost_usd),2) FROM turns WHERE ticket_id IN (IDS) GROUP BY 1"`; `created_at` of 5491 and `closed_at` of 5622 in `tickets`. The briefs: `grep -o 'Expected cost: ~$[0-9]*' handoffs/shipped/big-review-*.md`, all but `answer-desk`.
[^land]: `grep -E 'ticket/(283[5-9]|284[0-8])-' retro-log/2026-12-22/land.md`: 16 `timing` lines, one "refused at ci"; `smoke` lines at 11:16:29 and 12:44:03; one `land conflict` line at 19:26:47.
[^wait]: `citadel-db "SELECT ticket_id, created_at FROM events WHERE kind='user_message' AND data LIKE '%The wait you handed over reached its time limit%'"`: 5623 (#2848) at 14:36, 5573 (#2810) at 02:23. The switch at 11:39: #2848's reply at 14:49, "All 11 schemes switched at 11:39 AM PST". Reproduced: `env -u COORDINATOR_TOKEN CITADEL_WAIT_SECONDS=4 citadel-wait cmd 'citadel-db "select 1" | grep -q 1'` exits 124; with the token, 0.
[^flake]: `run/landings/5610/output.log` (in Citadel's data folder), lines 5 and 6; `gh run view 51048860072 --log | grep 'burn-in: ' | grep turn-setup`. The 17 minutes: #2842's two `timing` lines, 12:04:08 and 12:21:40.
[^josh]: `citadel-db "SELECT data FROM events WHERE id IN (1878447,1880988,1904622)"`: the card to `josh`, the hold, Cara's answer.
[^suite]: `citadel-db "SELECT data FROM events WHERE id IN (1878315,1882517,1883344)"`: #2844's stop, #2848's start at 05:29:54 and its cancel at 06:04:07.
[^cut]: `citadel-db "SELECT sum(substr(json_extract(data,'$.text'),-1)='…'), count(*) FROM events WHERE kind='note' AND json_extract(data,'$.text') LIKE 'Sent the %' AND created_at BETWEEN 1797321600000 AND 1798012800000"`: 100 of 124, every scheme, Dec 15 to 22.
[^late]: First `assistant` event per minion, less its brief, or its leader going live for a sealed one: #2838 02:34 to 02:55, #2841 02:35 to 02:56, #2843 02:35 to 03:38, #2844 03:48 to 04:12, #2846 03:07 to 04:10. `git log main --grep='#2840' --name-only` has no `public/thread.js`.
