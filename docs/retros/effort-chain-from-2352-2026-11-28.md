# Effort retro: chain from #2352, the attention strips (Nov 28, 2026)

The server started this effort retro (#2393) once the effort's four minions had closed. #2344's choices page
had picked "B · A strip on top of every page" and "One dot per scheme" (Cara, 2026-11-28). It wrote four
handoffs: #2352 builds the `/api/attention` items and one dot per scheme, then #2353 builds the strip part on
Releases, then #2354 (CI and Status) and #2355 (Machines) reuse it side by side. Times are Pacific.

| | Count |
|---|---|
| Minions | 4, all shipped[^when] |
| Cost | $35.55: #2353 $13.38, #2352 $10.87, #2354 $10.30, #2355 $1.00[^cost] |
| Turn time | #2353 47 min, #2352 33, #2354 30, #2355 4[^when] |
| Start of the first turn to the last minion closed | 18:35 to 20:48 PST, 2 h 13 min[^when] |
| Refused hand-offs | #2352 2 (smoke: no access-matrix row for `/api/attention`; train suspect on `test/status-ci-pages-browser.test.ts`), the rest 0[^land] |
| Land conflicts | 0[^land] |

## Fixes

1. **The Machines handoff asked for a button with no route behind it, and nothing caught it.**
   - Its Done when listed "Resume <scheme> only" and "Set up again, Sign in"[^handoff]. A pause is per machine.
     `/api/machines/:machine/ci-pause` takes `for` (an hour, tomorrow, until resumed) or null, and has no
     scheme[^route]. So #2355 found "It needs a per-scheme pause route on the server, and none exists. The
     handoff didn't mention that"[^r2355].
   - `citadel:briefing` has said since #2173 (Nov 26) that a set of handoffs lists every route each one calls,
     with the `rg -n` line that finds it[^2173]. #2344 wrote this set on Nov 28 and none of its four handoffs
     has an `rg -n` line[^handoff]. This is a repeat of the ledger's "Briefs state a guess as fact" and "A batch
     of handoffs ... without comparing the siblings' mechanisms". The text-only guard didn't fire.
   - The same guess sized the minion. The handoff said "Sonnet 5.5 medium: known shape, reusing the strip part
     on one page. Expected cost: ~$10". In fact the piece needed server work. #2355 ran for 4 minutes and cost
     $1.00[^cost][^when].
   - **Handoff (this repo):** `shared/project/handoffs/handoff-citadel-chain-from-2352.md`, part A. A check where
     a set is offered: when a card's `start` options name handoffs, warn on any of them that names an action
     or route without an `rg -n` line or a "new: built here" mark.

2. **#2355 shipped with half its Done when unmet and ended on "Needs from you: nothing".**
   - Its last reply says "Two of the handoff's four 'done when' items are only partly met". The missing parts are
     Resume <scheme> only, Set up again, Sign in, and a shot with a real item. It closed with "**Needs from you:**
     nothing; it closes itself once it's live"[^r2355]. The ship note recorded "Not done: ...". Nobody answered,
     and no handoff took the gaps[^r2355][^left].
   - The closing rule says a minion is done once "nothing is left for a person". But an unmet Done when line is
     a decision for a person: drop it, or build it later. The leftovers were lost here, not deferred.
   - **Handoff (this repo):** the same file, part B. `citadel:self-review` and the ship hand-off treat a Done
     when line that isn't met as owed work. It becomes a handoff plus a card, or a person's OK to drop it, and
     never "Needs from you: nothing".
   - **Handoff (this repo):** `shared/project/handoffs/handoff-machines-strip-leftovers.md` builds the lost
     pieces. Set up again and Sign in come first. Resume <scheme> only asks Cara first, because it means a new
     pause shape: today a pause is per machine.

3. **Two of the three UI minions spent shots on stale state.**
   - #2354 chased why its quiet Status shot still showed the backups alarm. The stub was right: "The page's
     first draw replays the answers kept from the last visit and reads fresh 30 s later". It worked round this by
     leaving the tab or waiting out the read[^r2354]. Status and CI both re-read every 30 s
     (`REFRESH_MS = 30_000`)[^refresh].
   - #2355 couldn't shoot a real item at all. The dev copy has no seed for a held pause or a blocked
     role[^r2355].
   - **Shipped here:** `.claude/rules/dev-copy.md`'s limits line now says to wait out the 30 s re-read, or leave
     the tab and come back, before shooting a stubbed state.
   - **In the Machines handoff:** seed states for a held pause and a blocked role in `tools/dev-seeds.ts`.

## Spec gaps

- **Resume <scheme> only** sets how pausing works. Is a pause per machine (today), or per machine per scheme?
  That is for Cara to judge. The leftovers handoff asks her on a card before building it.
- #2352 left Status's own "Needs a person" chip beside the list's "2 stuck" to "the next handoffs". #2354
  resolved it in part and flagged the rest to Cara[^r2354].
- The strip's "Nothing here needs you" beside each Machines card's "Nothing here is blocking work" says the same
  thing twice. #2355's critic noted it and it was left alone[^r2355]. This goes in the leftovers handoff.

## What worked and should stay

- **The split and the order.** #2352 shipped the items read with no UI. #2353 wrote the one strip part
  (`attentionStrip` in `public/look.js`, plus the design-system entry). #2354 and #2355 started together the
  moment #2353 was live (both 20:14 PST) and reused that part[^when]. Nothing was built twice and there were no
  land conflicts.
- **The smoke check.** It caught the missing access-matrix row for `/api/attention` in 50 s, before the line[^land].
- **Opus high on the three larger pieces.** Each ran fresh eyes or the critic and fixed what they found (#2353:
  7 of 8 confirmed and fixed)[^r2353].

Not new here: #2352's train refusal was a hidden import order in `thread.js`, fixed in 232f59979. No check caught
it before CI, and it is in one retro only.

[^when]: `sqlite3 -readonly coordinator.db "SELECT t.number, count(*), datetime(min(u.ended_at-u.duration_ms)/1000,'unixepoch','-8 hours'), datetime(max(u.ended_at)/1000,'unixepoch','-8 hours'), round(sum(u.duration_ms)/60000.0) FROM tickets t JOIN turns u ON u.ticket_id=t.id WHERE t.project_id=2 AND t.number IN (2352,2353,2354,2355) GROUP BY t.number"`, plus `closed_at` from `tickets` for the same numbers, run 2026-11-29.
[^cost]: `sqlite3 -readonly coordinator.db "SELECT t.number, round(sum(u.cost_usd),2) FROM tickets t JOIN turns u ON u.ticket_id=t.id WHERE t.project_id=2 AND t.number IN (2352,2353,2354,2355) GROUP BY t.number"`, run 2026-11-29.
[^land]: `grep -nE '235[2-5]' shared/project/retro-log/2026-11-29/land.md` (UTC dates; the effort's evening is Nov 29 UTC), run 2026-11-29: two `smoke`/`ship train suspects` refusals for #2352, four `landed` timing lines, and no `land conflict` line.
[^handoff]: `grep -c 'rg -n' shared/project/handoffs/shipped/handoff-attention-*.md shared/project/handoffs/shipped/handoff-attention-items-and-one-dot.md` gives 0 for each, and the Done when and model lines come from `handoff-attention-strip-machines.md`, run 2026-11-29.
[^route]: `src/routes/owner-busy.ts` and `src/routes/workers.ts` on main 59dca0c69 (`rg -n -i pause src/routes/*.ts`), run 2026-11-29.
[^2173]: `git log -S'the \`rg -n\` line that finds it on main' main -- kit/skills/briefing/SKILL.md` finds 8c946cd9f, 2026-11-26 21:02 PST, run 2026-11-29.
[^r2355]: A Sonnet Grunt's reading of #2355 with `read_minion`, quoting its final reply and ship note, 2026-11-29.
[^r2354]: A Sonnet Grunt's reading of #2354 with `read_minion`, quoting its words verbatim, 2026-11-29.
[^r2353]: A Sonnet Grunt's reading of #2353 with `read_minion`, 2026-11-29.
[^left]: `grep -l -iE 'resume .*only|Set up again' shared/project/handoffs/*.md` found no handoff for these pieces before this retro wrote `handoff-machines-strip-leftovers.md` (the other two hits are on other subjects), run 2026-11-29.
[^refresh]: `rg -n REFRESH_MS public/status.js public/ci.js`, run 2026-11-29.
