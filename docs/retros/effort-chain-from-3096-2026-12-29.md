# Effort retro: chain from #3096 (Dec 29, 2026)

#3096 fixed a real failure: a ship cut off by an outage was told it hadn't gone through when it had. While reading that code, each fix
turned up the next gap, so three more minions followed (#3100, #3113, #3114). A checking script in the last one then moved the shared
`main` on cara-desktop, and #3115 fixed the tool behind that. All five fixes are live. Times are Pacific.

| | |
|---|---|
| Wall time | 3 h 55 min, 12:35 to 16:30[^t] |
| Working time and cost | 89 min, $16.27 in turns: #3096 $5.73, #3100 $2.57, #3113 $2.36, #3114 $4.23, #3115 $1.38[^cost] |
| Waiting on a person | None: no card was posted |
| Ships | 5 of 5 landed the first time; no refusal or conflict, two flaky tests ridden or rerun[^land] |

## Findings

1. **Yesterday's fix for this same pattern didn't hold.** The chain from #3005 was four minions on bugs nobody had hit. Its fix (#3054, live
   Dec 28) says a small-bug fix that finds a new gap at a count of 0 fixes it there or names it, and sends no handoff. The next day #3100,
   #3113 and #3114 cost $9.16 on three gaps that nobody had reported. Three holes let that through:
   - **The stop hook pushed the other way.** #3100 opened the briefing skill and ended with the gap named and no handoff. The hook read "Not
     fixed (none of these has a follow-up handoff):" as a proposal and refused the reply. Eight seconds later #3100 wrote the handoff[^hook].
   - **"Can't be counted" isn't 0.** #3100 and #3113 both wrote that, so the exception didn't apply[^count].
   - **#3096 never saw the rule.** It lives in the briefing skill, which #3096 didn't open. Its prompt says to send the handoff[^skill].
   - **Handoff:** `handoffs/handoff-citadel-unreported-gaps-end-the-chain.md` closes all three.
2. **One wrong line, found one place at a time (ledger repeat: twin pieces of code).** The mistake was asking about a minion's own branch,
   not the one it shipped. When #3096 wrote its handoff, `src/wake.ts` did that in two places: dismissing a minion and starting the next
   one in a chain[^twin]. The handoff named only the first.
   - #3100 searched for callers of the function it was fixing, not for the same mistake elsewhere, though the bug-fixing skill's step 5 asks
     for that. It saw the second place, and it became #3113.
   - #3114 was a different cause, found by #3113's Verifier. One minion could have done #3100 and #3113 together.
   - **Same handoff:** a bug's handoff lists every place with the same wrong line.
3. **A Verifier's scratch copy was the real thing (new ledger row).** The copy tool linked its `repo` folder to the minion's worktree. At
   16:00:34 #3114's Verifier ran `git checkout -B main` and removed `origin` in it, and its script then put test commits on `main`. #3111
   happened to notice at 16:03; the Taskmaster stopped #3114 at 16:05[^main]. Perigee's `main` was never touched.
   - The link dated from Nov 25 (#1740). The Desktop companion retro had fixed another leak in the same copy only that morning.
   - **Fixed and live:** the copy is its own clone with no remote (#3115), and the tripwire refuses moving `main` or changing remotes by hand
     in a shared repo (#3120, Cara's pick). **No further edit.**
4. **#3096 waited 44 min behind #3085 for an order it may not have needed.** Both changed `src/ship-handoff.ts`, so the brief said to ship
   second. #3085's ship had failed at 12:49 and it was being rebuilt. #3096 had just checked that the two merged cleanly[^order].
   **No edit:** seen once, and the order was a sound guess when written.

## Keep

- **The Verifier.** It found a real fault in all five changes, after the reviewers had read each one: 7 found, 5 fixed, none wrong. The
  runs on record cost $2.64[^ver].
- **Re-checking a handoff's suggested fix.** #3114 saw that its handoff's "likely fix" could start a minion too early, before writing any code.
- **Chaining by "start when live".** Each follower started within 3 seconds of the one before being dismissed[^t].

[^t]: `citadel-db "SELECT number, datetime(created_at/1000,'unixepoch','-8 hours'), datetime(closed_at/1000,'unixepoch','-8 hours') FROM tickets WHERE project_id=2 AND number IN (3096,3100,3113,3114,3115)"`, Dec 29: first created 12:35:37, last closed 16:30:23. Starts are notes 2108472, 2115297 and 2119532.
[^cost]: `citadel-db "SELECT ticket_id, round(sum(cost_usd),2), round(sum(duration_ms)/60000.0,1) FROM turns WHERE ticket_id IN (6215,6220,6262,6265,6275) GROUP BY 1"`, Dec 29: 22.6, 25.9, 11.3, 22.5 and 6.6 min.
[^land]: `grep -hE 'timing .*(3096|3100|3113|3114|3115)-' retro-log/2026-12-{29,30}/land.md` in the shared folder: 5 lines, all "landed". The flakes are `armed-handoff` (#3113) and `setting-asks` (#3115), in the same files.
[^hook]: Events 2112681 (15:07:04), 2112682 (the hook) and 2112692 (15:07:12), Dec 29.
[^count]: The two handoffs, in `handoffs/shipped/`: `handoff-chain-follows-second-branch-ship.md` and `handoff-chain-armed-before-deploy.md`, "can't be counted".
[^skill]: The `Skill` calls in each minion's events: #3096 opened bug-fixing and self-review only; #3100 and #3113 also opened briefing. The prompt line is in `src/prompts.ts`, "Small low-risk bugs start without a card".
[^twin]: `git show fd9e6a0f4:src/wake.ts | grep -nE "\.branch\b"`: lines 612 to 650 (the chain) and 1144 to 1146 (the dismissal).
[^main]: #3111's message, event 2121431, and the stop, event 2121551; the cause is in #3114's answer to the Taskmaster, event 2121767.
[^order]: Events 2086984 (#3085's failed ship, 12:49:09), 2092238 ("merge rc 0", 13:14:26), 2092442 (queued, 13:15:16) and 2102130 (started, 13:59:15), Dec 29.
[^ver]: The `Verifier:` counts in the five last replies (#3114's and #3096's 1 found, 1 fixed; #3100's the same; #3113's and #3115's 2 found, 1 fixed), and `turn_grunts` rows of type `general-purpose` for those turns: 0.81, 0.67, 0.47, 0.44, 0.25. #3114's first, stopped run has no row.
