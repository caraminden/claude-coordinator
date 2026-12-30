# Effort retro: Computer sign-ins (Dec 29, 2026)

When a Claude sign-in runs out on one of a person's computers, Citadel now notices, moves the work, and gives them a button to sign in
from any browser. It took a third minion, because the first two left the problem out of sight. Times are Pacific.

| | |
|---|---|
| Wall time | 27 h 19 min, Dec 28 08:52 to Dec 29 12:11[^t] |
| Working time and cost | 213 min and $54.10 in turns: #3022 $19.50, #3025 $21.83, #3071 $12.76[^cost] |
| Waiting on a person | 2 h 14 min with all the ship cards up[^wait] |
| Ships | 4 of 4 landed the first time; one conflict, seen while #3071's second ship waited in line[^land] |

## Findings and fixes

1. **The critic saw it, and nobody passed it on.** On Dec 28 the screenshot critic looked at a computer with two accounts, one expired, and
   told #3022 that "nothing above the fold hints that account 1 expired"[^critic]. It was a note on a pass.
   - #3022 took a different note. Its ship card's report called the rest "three small layout notes"[^layout].
   - Half an hour later #3025 had to open the closed "This computer" section to take a picture of its own button[^fold].
   - The next morning Cara wrote: "I cant find sign in again", then "It was DEEP in menus, when there is an issue it should surface at the
     top level"[^words]. #3071 was the fix.
   - The note alone would not have saved Cara that morning. The laptop's turns had failed before #3022 was live, and an expiry was only
     noticed when a turn failed, so the row still said "signed in"[^mark]. #3071 fixed that too: each computer now looks by itself.
   - **Fix (live):** the screenshot critic's rubric now treats this as a finding, with Cara's words and the case.
   - **Handoff:** `handoffs/handoff-citadel-critic-notes-reach-the-card.md`, so a note left unfixed reaches the card in the critic's words.
     It is a repeat: #2355's critic note was left alone too. New ledger row.
2. **The piece that mattered to Cara fell between the briefs.** Cara's words were "we should surface the login expiry better".
   - #3020 (perigee's own sign-in, outside this effort) had the notice, #3022 the chip, #3025 the button. No brief named the closed row.
   - #3022's reviewer found that a lone expired account was listed twice in Needs you. The fix hid every expired sign-in from that list, so
     once the one-time card was put away nothing was left[^dup].
   - **No separate edit:** the rubric line in 1 checks the finished screen, whoever owns it.
3. **The ship order was wrong in the first brief (ledger repeat: "Briefs state a guess").** #3022 was told "You ship first" 19 seconds after
   #3020 had been told not to wait for it. The Taskmaster corrected it 39 seconds later[^order]. Cost: next to nothing. **No edit.**
4. **Two approved ships needed extra turns.** Neither #3022's nor #3025's card had its ship prepared, so Cara's click started a turn instead.
   #3025 then sealed itself, which cancels a queued ship[^sealed].
   - A prepared card can't say "after #3020", so for these two there was nothing to prepare.
   - **No edit:** 3 unprepared cards and 1 sealed ship in a week, about a dollar each[^count]. Not worth a minion yet.

## Keep

- **Trying it for real before shipping.** #3071's first check passed its tests and would have done nothing on a real computer. A real
  container with an invented login showed that `claude auth status` renews a sign-in only in a brand-new home[^real].
- **Burn-in.** One copy in ten of #3025's browser test failed. The fault was real: a page update wiped "Starting…" after a click[^burn].
- **Settling the shared piece first.** #3022 sent #3020 the shape it needed within two minutes. Stacking on it
  early met its conflicts then (four files), and the rebase at ship time was clean.
- **The button worked on real computers.** Cara signed in on caras-laptop and on both cara-desktop accounts, each reported as signed in[^signed].

[^t]: `citadel-db "SELECT id, datetime(created_at/1000,'unixepoch','-8 hours') FROM events WHERE id IN (2040901,2079698)"`, Dec 29: 08:52:34 and 12:11:59.
[^cost]: `citadel-db "SELECT ticket_id, round(sum(cost_usd),2), round(sum(duration_ms)/60000.0,1) FROM turns WHERE ticket_id IN (6071,6074,6167) GROUP BY 1"`, Dec 29: 19.5, 21.83, 12.76; 77, 100.7, 35.5 min. The same without `GROUP BY` gives 54.1.
[^wait]: Events 2048264 (the last of three cards, 10:31:35) and 2048949 (the first answer, 12:45:39), Dec 28.
[^land]: `grep -hE '(3022|3025|3071)-' retro-log/2026-12-2[89]/land.md` in the shared folder, Dec 29: 4 `timing` lines, all "landed"; one `train prep conflict`, with #3073.
[^critic]: Event 2045141 (Dec 28, 09:25:52), item B.
[^layout]: Event 2047369, "Not fixed". #3022's own summary, event 2046972, still said it plainly: "no hint in the row's head when only one of two accounts expired".
[^fold]: Event 2047332 (Dec 28, 09:57:44): "It's inside the closed "This computer" fold. Opening that."
[^words]: Events 2067665 (10:22:30) and 2067729 (10:27:03), Dec 29, in the Taskmaster's chat.
[^mark]: #3071's brief, event 2067762: nine failed turns, Dec 28, 6:30 to 6:42 AM; `worker-expired` had no rows.
[^dup]: The reviewer's third finding, event 2044986; the fix is `signInMissing` in 1279fa368, undone by 8b3e8c6c7.
[^order]: Events 2040838 (08:52:15), 2040901 (08:52:34) and 2041068 (08:53:13), Dec 28.
[^sealed]: Events 2048949, 2048970, 2051169 and 2051188, Dec 28.
[^count]: `citadel-db "SELECT count(*) FROM events WHERE kind='user_message' AND created_at>1797984000000 AND data LIKE '%no hand-off prepared%' AND data LIKE '%Citadel didn%ship it by itself%'"` gives 3 (#136, #3022, #3025), and with `data LIKE '%didn%ship by itself: you were sealed%'` alone, 1. Dec 22 16:00 to Dec 29. The cost is those turns in `turns`: $1.12 to $1.26.
[^burn]: #3025's ship lessons (3170) and its fix, 582878ada, Dec 28.
[^real]: #3071's ship lessons (3232), Dec 29.
[^signed]: Events 2067729 and 2077542, Dec 29: "It says Signed in", "Both signed in".
