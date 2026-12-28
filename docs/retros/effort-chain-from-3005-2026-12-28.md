# Effort retro: chain from #3005 (Dec 28, 2026)

The code health run (#3004) found one small bug in how Citadel reads a Codex or Gemini review. Each fix's reviewers then found the
next gap in the same few lines, so one bug became a chain of four minions. All four fixes are right, tested and live. **No real
minion is known to have hit any of them**. Times are Pacific.

| | |
|---|---|
| Wall time | 3 h 52 min, 05:30 to 09:22[^t] |
| Working time and cost | 47 min, $6.61 in turns; Codex and Gemini reviews ran on their own plans, not counted[^cost] |
| Waiting on a person | 2 h 35 min, all on #3008's ship card[^wait] |
| Ships | 4 of 4 landed the first time; no refusal, no conflict, one known-class flake rerun[^land] |

## Findings

1. **Nobody counted before starting.** The bugs only matter on a minion that runs on Codex or Gemini.
   - Seven minions have ever run on one[^who]. Three did real work, all by Nov 13, before the ship gate (Nov 25) or the judge check (Dec 28)
     existed. The other four, Dec 1 and Dec 21, were test runs.
   - #3004 knew it was rare ("1 of 6,044 chats") and still sent it. #3006 wrote "I don't know if it has ever blocked a real ship".
     #3008 was the first told to look, and found no refused ship.
   - #3009's brief then said to report any further gap with how often it has really happened, "rather than writing another handoff
     for a case nobody has hit". Its reviewers did find one more gap, and the chain ended there.
   - **Handoff:** `handoffs/handoff-citadel-count-before-chaining-bugs.md` puts that line in the briefing skill.
2. **The same question was answered in two places.** "Did this command run a review?" already had an answer in `src/review-gate.ts`.
   #3000 wrote a second, looser one in `src/judge-gate.ts`, which matched the command's name
   anywhere, so a search or a file read counted, and didn't skip image runs[^copy]. That was #3006's bug.
   - #3006 found the ship gate's version was wrong too, but its brief said to leave that gate alone. So #3008 moved #3006's new code
     over and repaired it: it read only one pair of quotes.
   - The split did buy something: #3006 shipped at once, and only the part that loosens a safety check waited for Cara.
   - **No edit:** since #3008 both checks call one function, `runsReview`. New ledger row, with the Skill loops retro's twin tools.
3. **Suggested fixes were wrong until checked (ledger repeat: "Briefs state a guess").**
   - #3006's handoff leaned towards sharing the ship gate's test. Alone, that would have stopped every plain Codex review counting,
     because Codex stores commands as `/bin/sh -lc '…'` and no test used that shape. Its reviewers caught it.
   - #3005 started before #3004's own judges had read its handoff, and got a correction 3 minutes in[^early]. It cost one short extra turn.
   - #3009's handoff labelled its idea "an untried guess" and said what to check first. The minion checked, dropped it and built something better.
   - **No edit:** the briefing skill already asks for that label, and #3009 shows it works.

## Keep

- **Outside reviewers and real stored commands.** Reviews caught a real fault in the first version of #3005, #3006 and #3008. #3008 and
  #3009 replayed the old and new check over stored commands, which showed no real review lost.
- **Chaining by "start when live".** Each minion started within 3 seconds of the one before going live, on a main that had its work[^t].

[^t]: `citadel-db "SELECT id, ticket_id, kind, datetime(created_at/1000,'unixepoch'), data FROM events WHERE ticket_id IN (6044,6045,6049,6051) AND kind NOT IN ('claude','stream') ORDER BY id"`, Dec 28: first event 2036490 (13:30:57 UTC), last 2044911 (17:22:51 UTC). Live then start: 13:50:22 and :25, 14:07:06 and :08, 16:57:13 and :15.
[^cost]: `citadel-db "SELECT ticket_id, round(sum(cost_usd),2), round(sum(duration_ms)/60000.0,1) FROM turns WHERE ticket_id IN (6044,6045,6049,6051) GROUP BY 1"`, Dec 28: $1.31, $1.80, $1.94, $1.56; 9.9, 12.2, 10.3, 14.3 min.
[^wait]: Same events query: card in event 2037445 (14:17:19 UTC), Ship It in event 2040836 (16:52:14 UTC).
[^land]: `grep -E '300(5|6|8|9)-' retro-log/2026-12-28/land.md` in the shared folder, Dec 28: 4 `timing` lines, all "landed"; one `flake rerun`, green (`test/machine-worker-browser.test.ts`, #3005's ship).
[^who]: On `events.db`, read-only, Dec 28 (ids up to 2056752): `SELECT ticket_id, json_extract(data,'$.model') m, count(*), min(created_at) FROM events WHERE kind='claude' AND substr(data,1,60) LIKE '%"subtype":"init"%' AND (m LIKE 'gpt%' OR m LIKE 'gemini%') GROUP BY 1,2`: #628, #634, #635 (Nov 12 and 13), #2595 (Dec 1), #2782 to #2784 (Dec 21), and one Taskmaster chat, left out. The minions list alone shows five: it keeps only a minion's latest model.
[^copy]: `git show 10a8b1614:src/judge-gate.ts` line 63 matches the name anywhere and skips only `--check` and `--help`; `git show 10a8b1614:src/review-gate.ts` line 24 also skips `--image-gen`.
[^early]: Events 2036490 (13:30:57 UTC, the brief) and 2036669 (13:33:42 UTC, the correction).
