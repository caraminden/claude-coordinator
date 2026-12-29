# Effort retro: Desktop companion (Dec 28, 2026)

Four minions built it in one afternoon: the "This computer" card (#3035), Fix it (#3036), the expired login (#3037) and "Set up this
PC" (#3038). All four are live. **The split and the order were right. Most of the avoidable waiting came from Citadel's own test PC
line.** Times are Pacific.

| | |
|---|---|
| Wall time | 5 h 29 min, 12:57 to 18:26[^t] |
| Working time and cost | 355 min in 34 turns, $62.37[^t] |
| Waiting on a person | none: the design (#3024) had settled the picks |
| Ships | 4 of 4 landed the first time; one flake rerun, green[^land] |

## Findings and fixes

1. **A minion's own screen booking kept its Windows runs waiting on an empty test PC.** Calling a Windows tool books the screen as one
   thread. The PC lends 4 threads and a run needs 4, so the run doesn't fit until the minion's turn ends[^fit].
   - It isn't only this effort. Since #2709 went live on Dec 21, all 87 runs queued through the shared Windows tools were told to wait for
     room, 85 of them while their own minion held the screen. The older tools for the same PC book no screen: 35 of 115 waited[^runs].
   - Here, 15 of the 16 "has started" messages came 2 to 45 seconds after that minion's own booking ended[^gap]. The 28 runs waited at
     most 203 minutes in all, partly while the minion did other work[^wait].
   - The minions blamed a full PC. #3036 came closest: "which hints at a deadlock".
   - **Handoff, started as #3062:** `handoffs/handoff-windows-run-waits-on-own-screen.md`.
2. **Old test PC messages woke minions and kept them open.** A "job has started" message written mid-turn waits for the turn to end, even
   if the minion has read or stopped that job since.
   - Four turns were started by nothing but old news, $0.75[^stale]. The messages also count as someone writing during a ship, so #3035, #3036 and
     #3038 stayed open after clean ships.
   - **Handoff, #3063, starts after #3062:** `handoffs/handoff-stale-test-pc-messages.md`.
3. **A reviewer's scratch copy could reach the live Citadel.** #3038's got a setup script pointing at the live address and sent it one join,
   which was refused. The same day #3049's sent job calls to the real test PC, all refused.
   - **Fixed here:** the copy (`tools/review-escapes/verifier-boot.mjs`) now gives out only its own address, and a test fails if it stops.

## Gaps left

- **Three parts of "Set up this PC" have never run for real:** Windows' permission prompt, the admin install, and a restart partway. The test
  PC couldn't do them, and the brief allowed for the restart only (ledger repeat). **No edit:** #3038 told Cara, and the first new PC is the test.
- **#3036 and #3037 changed the same files at once**, so #3037 was built by 15:40 and then waited until 16:52 for #3036. **No edit:** one after the other
  would have been slower.
- **#3037 woke four times on other minions' deploys**, because `wake_when_live` can wait for a commit but not a minion. **No edit:** $0.28[^wake], and the only case found.

## Keep

- **"What piece 1 left you" notes.** Each minion passed on its Windows test scripts and their traps, and the next one reused them.
- **Reviewers that run the change.** They found a fault in #3036 that would have broken the button once live, and three in #3038.

[^t]: `citadel-db "SELECT ticket_id, count(*), round(sum(cost_usd),2), round(sum(duration_ms)/60000.0,1), datetime(min(ended_at-duration_ms)/1000,'unixepoch','-8 hours'), datetime(max(ended_at)/1000,'unixepoch','-8 hours') FROM turns WHERE ticket_id IN (6098,6099,6100,6101) GROUP BY 1"`, Dec 29: $20.06, $17.35, $8.99, $15.98.
[^land]: `grep -E 'ticket/303[5678]-' retro-log/2026-12-2[89]/land.md` in the shared folder, Dec 29: 4 `timing` lines, all "landed"; one `flake rerun` (`test/doc-preview.test.ts`, #3036).
[^fit]: `node reports/desktop-companion-retro/room-check.ts` in the shared folder, Dec 29, on the real scheduler code: empty PC 4 free, fits; own screen booked 3 free, doesn't fit.
[^runs]: `python3 reports/desktop-companion-retro/windows-run-replies.py <tool>` in the shared folder, Dec 29, for `mcp__windows__run_task` and `mcp__citadel-test-vm-ws__run_task`: each call's first reply, Dec 15 to 28, and who had the screen booked then. After 7:02 PM on Dec 21: 87 "room", 0 ran at once; and 35 "room", 80 ran. Before: 3 and 21; 0 and 35 (one more waited for the screen). Left out: 14 and 18 later replies that queued nothing (busy, bad arguments, connection lost).
[^gap]: `citadel-db "SELECT d.to_id, substr(json_extract(payload,'$.text'),10,8) job, (d.created_at-(SELECT max(s.ended_at) FROM sched_jobs s WHERE s.kind='screen' AND s.machine_id=12 AND s.ticket_id=d.to_id AND s.ended_at<=d.created_at))/1000 secs FROM deliveries d WHERE d.kind='box_job' AND d.to_id IN (6098,6099,6100,6101) AND payload LIKE '%has started%'"`, Dec 29. The 16th (`e331acdf`, #3038) started at the 30-minute limit.
[^wait]: `python3 reports/desktop-companion-retro/windows-run-waits.py` in the shared folder, Dec 29. An upper bound: some starts are when the minion looked. One more run is missing from it.
[^stale]: `citadel-db "SELECT id, ticket_id, round(cost_usd,2) FROM turns WHERE id IN (27229,27230,27302,27321)"`, Dec 29: $0.10, $0.05, $0.10, $0.51.
[^wake]: `citadel-db "SELECT id, round(cost_usd,2) FROM turns WHERE id IN (27248,27252,27259,27264)"`, Dec 29: $0.06, $0.06, $0.07, $0.09.
