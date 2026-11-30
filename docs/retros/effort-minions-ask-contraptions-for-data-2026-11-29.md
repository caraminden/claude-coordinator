# Effort retro: Minions ask contraptions for data (Nov 29, 2026)

The server started this effort retro (#2501) once the effort's five minions had closed. #2455 designed the feature
(spec `specs/minion-contraption-requests.md`, a choices page and five handoffs) and Cara's start card started the
four Citadel pieces at once: #2458 wake_when_file, #2459 the request core, and #2460 (request card, Needs-you row and
rail count) and #2461 (request frame for contraptions), both sealed until #2459 was live. Piece 5 is Peek's wiring,
for Peek's repo. Times are Pacific.

| | Count |
|---|---|
| Minions | 5: 1 design and 4 build, all four builds shipped[^t] |
| Wall time | 2 h 21 min, from #2455's creation at 16:19 to its close at 18:40. The four builds ran 16:33 to 18:17[^t] |
| Cost | $36.41 in all: #2455 $5.43, #2458 $1.41, #2459 $9.11, #2460 $12.61, #2461 $7.85[^cost]. #2455 estimated about $50 for the four pieces[^r] |
| Ship attempts | 5 timing lines: 4 landed and 1 refused at CI (#2458's burn-in)[^land] |
| Land conflicts | 1: #2459 on `src/db-schema.ts` at hand-off, against #2432's table, which reached main about 4 minutes earlier. It shipped about 14 minutes after the conflict[^land] |
| Person corrections to a build minion | 0. Cara's only words in the four build chats are her start line[^r] |
| Critic rounds | #2460 5, #2461 2[^r] |

## Fixes

1. **Sibling handoffs disagreed on who builds the `request` chat event (ledger repeat: "A batch of handoffs from one
   design…").**
   - Handoff 3 (`contraption-requests-3-card.md`, line 27) says piece 2 "adds the rows, routes and the `request`
     chat event". Handoff 2 never lists that event: it leaves "the card" to piece 3[^h].
   - #2460 found that the event wasn't there and built it itself[^r]. No harm came of it, because #2460 was sealed
     until #2459 was live and read the shipped code first. In a parallel start, both pieces would have assumed the
     other one built it.
   - **Fix:** a `citadel:briefing` edit to the "set written together" bullet. A claim that an earlier piece adds
     something must appear in that piece's own build list, and the writer checks both directions before the card.
     It is a kit edit, so it is part A of `handoffs/handoff-citadel-minions-ask-contraptions-for-data.md`.
2. **Peek's piece went out as held mail with a condition that nothing fires.**
   - #2455 told the Taskmaster, as held fyi mail, to pass handoff 5 to Peek's Taskmaster "once pieces 2–4 are
     live"[^r]. Pieces 2–4 were live by 18:17. Peek's part was still unstarted when Cara asked "is this being
     built?", and only then did #2455 ask the Taskmaster to relay it[^r].
   - `relay_when_live` doesn't fit a design minion. It waits on the caller's own commit, and a design minion ships
     none, while the commits it waits on didn't exist when it wrote the handoff.
   - **Fix:** `relay_when_live` waits on other minions' work too (for example `after: ["#2459", "#2460", "#2461"]`
     sends once all three are live). The briefing and retro text for another scheme's handoff should name that form,
     not fyi mail. This is part B of the same handoff (tool code in `src/mcp-ship.ts`).
3. **The tap-size rule wasn't in the file an author loads while building.** Two of #2460's three critic fix commits
   (of five critic rounds) were tap sizes: 40 px on phones, then a 24 px menu trigger on desktop[^git].
   - The rule has been in the ui-screenshots rubric since #396 (2026-11-08). Self-review's UI checks name it
     ("phone tap targets `--citadel-control-h` tall"), and so do `citadel:contraption-ui` and `ui-measure`'s `tap`
     finding. But `.claude/rules/ui-checks.md`, which loads as soon as an author reads a `public/` file, did not
     carry it. Self-review's line comes after the build, and it didn't stop #2460.
   - **Shipped here:** a tap-target line in `.claude/rules/ui-checks.md` that points at the rubric and at self-review's
     `ui-measure` step. This is the first time a retro has found it, so it gets no ledger row.
   - If a second retro finds it again, the next step is for `tools/ui-shot.ts` to print the `tap` findings itself.

## Not fixed, and why

- **#2459's `src/db-schema.ts` conflict:** about 90 s lost (01:15:05Z conflict, 01:16:34Z in the train)[^land]. It
  is the only `db-schema.ts` land conflict in November's land logs[^dbs], so it is not a pattern.
- **#2458's burn-in refusal:** the test was racy, not the feature. A wake started a turn that rotated the token, and
  a later call in the same test failed[^r]. It cost about 7 minutes and burn-in was right to catch it, so it is kept,
  not fixed.
- **#2460 shot its screenshots twice,** because its first set predated its last two fixes[^r]. That is ordinary
  ordering within one minion.

## Spec gaps

None that set how the core works. Cara's picks F3 (no expiry) and F8 (re-ask through requests) differed from
#2455's recommendations. #2455 reworked the spec and the handoffs before the start card, so no build minion met
the old shape[^r].

## Keep

- **Design, then one start card with `after`/`when` chains.** All four builds started from one pick. #2460 and
  #2461 started the moment #2459 was live (17:29) and ran side by side, sharing one file, `test/ui-contract.json`,
  with no conflict[^t][^r].
- **Sizing:** Sonnet medium for the small, self-contained piece (#2458, $1.41) and Opus high for the three that
  touch the chat, data and contract[^t][^cost].
- **Burn-in** caught a real test race before it could flake on main[^land].

[^t]: `TZ=America/Los_Angeles sqlite3 -readonly ~/.local/share/claude-coordinator/coordinator.db "select number, model, effort, datetime(created_at/1000,'unixepoch','localtime'), datetime(closed_at/1000,'unixepoch','localtime') from tickets where project_id=2 and number in (2455,2458,2459,2460,2461)"`, run 2026-11-30.
[^cost]: `sqlite3 -readonly …coordinator.db "select ticket_id, count(*), round(sum(cost_usd),2) from turns where ticket_id in (select id from tickets where project_id=2 and number in (2455,2458,2459,2460,2461)) group by ticket_id"`, run 2026-11-30. The turns table may hold fewer rows than turns run, so these figures could be low.
[^land]: `grep -nE '24(55|58|59|60|61)' shared/project/retro-log/2026-11-30/land.md` (the land log is dated by UTC, so Nov 29 PST evening is the Nov 30 file), run 2026-11-30. #2458: refused at line 41 (6 of 10 copies), landed at line 55. #2459: the conflict at line 80, landed at line 99. #2461: line 124. #2460: line 141.
[^r]: `read_minion` on #2455 (last 14 entries) and, through two Sonnet Grunts, on #2455 and #2458 to #2461 (last 50 each), 2026-11-30.
[^h]: `grep -n -i 'chat\|card\|event' shared/project/handoffs/shipped/contraption-requests-{2-core,3-card}.md`, run 2026-11-30.
[^git]: `git log --oneline main | grep '#2460 critic'`: 3 critic commits, two of them on tap size (08c130f8c, 47d417a23), run 2026-11-30.
[^dbs]: `grep -c 'land conflict.*db-schema.ts' shared/project/retro-log/2026-11-*/land.md`: 1 in all, run 2026-11-30.
