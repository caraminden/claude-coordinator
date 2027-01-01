# Effort retro: Turns work wherever they run (Dec 31, 2026)

Cara, in TWIReader #154: "How do I set where it runs? also lets coordinate with Citadel to make this work more seamlessly in the future".
It worked, and quickly: five minions from the first ask at 11:00 AM to the last ship live at 12:25 PM. The split was good; what went
wrong is that one fact about lent PCs was written down nowhere. Times are Pacific.

| | |
|---|---|
| Size | 5 minions, 10 turns, $31.85, 1.9 h of turns[^size] |
| Ships | 5 live, 1 refusal (#3212), no conflict between siblings[^ships] |
| Started together | #3211 tools drop, #3212 no card demand, #3213 pictures, #3214 the Runs on button |
| Added 34 min later | #3215 the copy that deleted 1,271 shared files |

## Findings

1. **A second container was added with no list of what the first one shared, and it waited 36 days to break.** On Nov 25, #1882 gave Taskmasters
   a container with its own tool-server record, because a process number means nothing in another container. About 17 hours later
   #2070 gave a PC a second container and left the two on one record[^t8]. On Dec 31 both ran at once, and TWIReader #154, #155 and #165
   had 37 tool calls refused[^before].
   - Neither brief knew it. #3211's didn't mention two containers; #3215's passed on #3211's finding as a guess, and there it wasn't the cause.
   - **Fix (here):** `.claude/rules/turn-places.md` gets a line on what two containers share, and now loads on the tool-server files and the PC's worker.
2. **The two fixes meant for cara-desktop shipped without a turn there.** #3211 and #3215 both said so, and left the trial to TWIReader.
   - I looked tonight: #3216 and #3220 ran there after 5:20 PM, made 17 Citadel tool calls, and none was refused[^after].
   - **Still not seen:** a minion with access to the PC and an ordinary one there at the same time, which is what broke. If it happens again, the
     server's log now has a "Citadel tools:" line at the turn's end; there is none so far.
3. **#3213's brief asked for a real picture from a lent PC, with picture tools off and the turn free to run anywhere.** It had to ask for the
   tools, woke on perigee after its ship, and waited 11 minutes for Cara to pick a computer[^wait]. This is the ledger's "Done when needs what the
   turn can't reach" again. No edit: a warning would have fired on two briefs in 30 days, both in this effort[^briefs].

## Looked at, no edit

- **#3212's refusal** was a new hook file with no row in the kit's hook list, a test the quick pick skipped. #3218 already fixed that.
- **#3211's note said "move back" while files could still be deleted.** It was queued four minutes before #3215 existed and went out at 11:39, 46 minutes
  before that fix was live. TWIReader's Taskmaster spotted it and kept its minions on perigee. One near miss, nothing lost.
- **#3212's brief named the wrong file**, but told it to confirm first, so it found the right one (and the same gap in the named one).
- **The Runs on button sits behind ⋯ on a phone**, where the brief said visible. Pin and Urgent are there too, so I left it.
- **Gemini pictures have the same gap on lent PCs** that #3213 closed for ChatGPT. Two minions made three such calls in 30 days[^gemini], so I propose nothing.
- **Files #3215 keeps are never cleared.** In its first six hours they came to 428 KB in shared folders[^kept]; not worth a cleanup yet.
- **Spec gaps:** none that set how the core works. The Taskmaster picked "make the picture where the sign-in is" and labelled it its own pick.
- **Missing skill:** none.

## Keep

- **Briefs that name what each sibling owns.** Four minions ran side by side in the same area with no conflict and no message needed.
- **Labelled guesses.** #3215's brief got the cause wrong three times, but called them guesses, so the minion tested instead of building on them.
- **Making the test fail for the right reason.** #3211's and #3215's first replays both misled; each minion stopped and fixed the replay first.
- **The Verifier.** In #3211 it found three faults after two reviewers found none.

## Where the numbers come from

All run Dec 31, 2026. `LAND` is `retro-log/2026-12-31/land.md` in the shared folder.

[^size]: `citadel-db "SELECT count(DISTINCT t.id), count(*), round(sum(u.cost_usd),2), round(sum(u.duration_ms)/3600000.0,1) FROM turns u JOIN tickets t ON t.id=u.ticket_id WHERE t.project_id=2 AND t.number BETWEEN 3211 AND 3215"`.
[^ships]: `grep -hE 'timing · ticket/321[1-5]-' LAND`: 5 "landed", 1 "refused at ci"; no `land conflict` line names these branches.
[^t8]: `git log -1 --format=%ad` of 9ddd8ee2f (#1882, 02:23) and c92710bd2 (#2070, 19:53), both Nov 25. 444c57b8b (#3211) says both containers kept one record by process number.
[^before]: `citadel-db "SELECT t.number, sum(e.data LIKE '%tool_result%' AND e.data LIKE '%Unable to connect. Is the computer%') FROM events e JOIN tickets t ON t.id=e.ticket_id WHERE t.project_id=10 AND t.number IN (154,155,165) AND e.kind='claude' AND e.created_at<1798745977000 GROUP BY 1"`: 11, 6 and 20. It counts results holding that wording, tool searches included.
[^after]: The same query for project 2, numbers 3216 and 3220, after 1798764000000: 0. Calls: `sum(e.data LIKE '%"name":"mcp__thread__%')`, 9 and 8. Where they ran: `journalctl --user --since "2026-12-31 12:25" | grep "machine sync: "` names both "from cara-desktop".
[^wait]: `citadel-db "SELECT w.at, w.data FROM wait_records w JOIN tickets t ON t.id=w.ticket_id WHERE t.project_id=2 AND t.number=3213 AND w.kind='state'"`: "blocked" from 11:20:54 to 11:31:38. The pick is in #3213's chat.
[^briefs]: First messages of minions made since Dec 1 holding "a real turn on", "made from a turn on" or "real … on a lent", read by hand: #3211 and #3213 want a lent PC. Other wordings would be missed.
[^gemini]: `citadel-db "SELECT t.number, count(*) FROM events e JOIN tickets t ON t.id=e.ticket_id WHERE e.created_at>1796169600000 AND e.kind='claude' AND e.data LIKE '%\"name\":\"mcp__thread__generate_image_gemini\"%' GROUP BY 1"`: TWIReader #125 once, #126 twice.
[^kept]: `du -sk ~/.local/share/claude-coordinator/projects/*/shared/.citadel-sync/kept` at about 6:40 PM; kept worktree and chat files are elsewhere and not counted.
