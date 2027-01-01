# Effort retro: Never unresponsive (Dec 31, 2026)

Cara, Dec 29: "I want us to be in a place where the app never becomes unresponsive, do whatever you need to do to achieve this goal."
It worked: since the last ship the server's longest hold is 0.7 s, where the week before had 7.7 s. But two of the three worst freezes
of these days came **after** the audit that was meant to find them. Times are Pacific.

| | |
|---|---|
| Size | 24 minions, 101 turns, $351.46, 36.3 h of turns over two days[^size] |
| Ships | 43 landed, 23 refusals, no rollback found[^ships] |
| Server holds | worst 7.7 s on Dec 28; 31.4 s in one five-minute stall on Dec 31; since #3199's fix went in (1:17 AM), 7 holds, worst 0.7 s[^lag] |
| Tab holds | 62 s on Dec 29 (Cara's); since #3108's last ship, none of 0.5 s or more on record[^tab] |

## Findings and fixes

1. **The audit listed what most likely froze the tab, then left it in the report.** #3075 listed "A chat is replayed in one long task" and wrote that its
   size was an estimate, which "a dev copy with a 5,000-event chat would settle"[^audit].
   - Nobody measured it. The handoff made from it said "fix when small, else mark them left", and #3084 marked it left.
   - At 2:24 PM the same day Cara's tab froze for 62 s opening a chat that loaded 11,170 entries at once. #3108 never reproduced the full
     62 s: the same chat held a slowed copy for 10.6 s (ADR 0075), so the link is very likely, not proven. #3108, #3110, #3129 and #3130 followed, $94.01 in all[^tabcost].
   - Three of the brief's five Done-when lines named the server and none named a page, though Cara's words were "the app" and its notes listed browser pages.
   - **Fix (here):** ADR 0072 now names three parts, each with its own guard: the server, the tab, and what shares the box.
     **Handoff (kit):** `handoff-citadel-never-unresponsive.md`, so a "not checked" line goes to someone.
2. **The quick test pick skipped the test that CI then failed (ledger repeat).** That was 6 of 10 CI refusals: #3082, #3084, #3085, #3106, #3110, #3131[^ci].
   - #3110 wrote down the exact test that evening. #3131 was refused on it just after midnight. A lesson in the queue reaches no one that soon.
   - #3209 fixed this on Dec 31, outside this effort: all but #3085's test are now picked. A new file in `kit/hooks/` still wasn't.
   - **Fix (here):** the map row and pin for it, with a test.
3. **Four minions wrote five scripts to time a page, and kept none.** #3110 lost its own and dug it out of its transcript[^scripts].
   **Handoff:** `page-hold-measuring-tool.md`.
4. **A handoff called unfinished work shipped (ledger repeat).** #3083 wrote that it "added" two functions 53 minutes before it landed. #3102 started
   at once, found nothing, and was woken by three deploys that weren't the one it needed. It cost about $0.53[^wakes]; the same mistake is now in six retros.
   **Handoff:** `warn-on-work-called-shipped.md`.
5. **One finding died with the minion it was sent to.** #3081 told #3075 that the slow-page record calls a refused first try "network". #3075 closed
   without reading it. It is still true on main. **Handoff (small bug, sent to the Taskmaster):** `slow-record-counts-refused-tries.md`.

## Looked at, no edit

- **#3199 wasn't in the audit either**, and the brief did list memory. Another scheme's job filled memory the server shared. Finding 1's ADR edit covers it.
- **Conflicts and full files refused 8 hand-offs**: #3080 four times, #3110 three (README.md), #3083 once. Seven pieces landed within hours on the same files. The split named
  file owners and an order, and the size check already counts ships in line.
- **#3106 passed four critic rounds**, and Cara still had to say "This doesnt say what machine is having an issue". #3194 fixed it.
- **Mail left unread by a closing minion** happened 22 times in 30 days[^mail]. Most are heads-ups with nothing lost, so I propose nothing.
- **Four of the 24 were about something else** ($62.63): #3097, #3106, #3124 and #3198 carried the name through a chain[^other]. My reading, not a rule.
- **Spec gaps:** none that set how the core works. Cara picked the two that did (ADR 0075 and 0082).
- **Missing skill:** none. Measuring a page wants a tool (finding 3).

## Keep

- **Replaying real load on a slowed disk.** It reproduced the live freeze and gave a number to beat (29.2 s to under 0.5 s).
- **The Verifier.** It found what two reviews missed in #3080 and #3108: a save confirmed, then lost.
- **Filling every table, half of it unfinished rows.** #3110's year of data found a redraw storm no reader had spotted.
- **Reading kept records before simulating.** #3109 spent most of 42 minutes on fake load before finding that session files already hold each hook's time.

## Where the numbers come from

All run Dec 31, 2026. `NUMS` is 3075, 3080 to 3086, 3097, 3101, 3102, 3106, 3108, 3109, 3110, 3112, 3116, 3124, 3129, 3130, 3131, 3176, 3198, 3199; `LAND` is `retro-log/2026-12-{29,30,31}/land.md` in the shared folder; handoffs are in its `handoffs/`.

[^size]: `citadel-db "select count(distinct t.id), count(*), round(sum(x.cost_usd),2), round(sum(x.duration_ms)/3600000.0,1) from turns x join tickets t on t.id=x.ticket_id where t.project_id=2 and t.number in (NUMS)"`.
[^ships]: `grep -hE 'timing · ticket/(NUMS)-' LAND`: 43 "landed", 13 "refused", 1 "stopped" (#3075, cut off by the 11:26 outage, not counted). `smoke` and `land conflict` lines for the same branches: 13, of which 3 are also timing lines. 13 + 13 - 3 = 23. Rollbacks: none named in `LAND`.
[^lag]: `citadel-db "select count(*), max(cast(substr(detail,instr(detail,'held for ')+9,6) as real)) from health_events where kind='loop-lag' and at>1798708620000"`; the days before, the same without the time, grouped by day. Holds during a restart (`loop-lag-boot`) are separate: 0.5 to 0.8 s in the ones I read.
[^tab]: `citadel-db "select max(tab_ms) from slow_moments where at between 1798531200000 and 1798617600000"` (62,041 ms, 2:24 PM), and `select count(*) from slow_moments where at>1798600920000 and tab_ms>=500` (0 of 727 rows). It only sees pages people opened.
[^audit]: `reports/server-never-freezes-2026-12.md`, Area 6, row 3 and "Not checked"; `handoffs/shipped/never-freeze-5-browser.md`, "Leave alone"; the ranked table's row 14, "left: B3".
[^tabcost]: The `[^size]` query's cost for 3108, 3110, 3129 and 3130.
[^ci]: The 9 `refused at ci` timing lines plus #3082, pulled from a train for `worker-tla`. The other four: #3108 twice and #3129, their own new tests failing some of ten copies; #3116, another minion's flake. Each test was run through today's pick, without running the tests.
[^scripts]: Searched in the five minions' transcripts for long-task and frame timing: #3108 `open.mts`, `probe.mjs`; #3110 `sweep.mts`; #3129 `measure.ts`; #3130 `hold.ts`. A script written another way would be missed.
[^wakes]: Turns 27562, 27585, 27601 and 27612: `citadel-db "select id, cost_usd from turns where id in (27562,27585,27601,27612)"`. Landed 14:14, `LAND`.
[^mail]: `citadel-db "select sum(data like '%Held mail from #%') from events where kind='note' and created_at>1796169600000 and data like '%Dismissed before this message was read%'"`, all schemes.
[^other]: The `[^size]` query's cost for 3097, 3106, 3124 and 3198.
