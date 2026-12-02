# Effort retro: Minions on Gemini (Dec 1, 2026)

The server started this effort retro (#2606) once the effort's six minions had closed. #2583 built Gemini (agy, the
Antigravity CLI) as a third runner for minion turns, then split the rest into three handoffs on Cara's "Split after
the core": #2588 app turns, #2589 second-opinion review and #2590 image tool, all created at 13:53 and each told to
start "only once #2583 is live". #2595 was a two-turn test on Gemini itself, and #2597 (per-AI review box and usage
ceiling) came from an ask Cara made in #2583's chat. Times are Pacific.

| | Count |
|---|---|
| Minions | 6: the core, four follow-ups and one test turn, all closed[^t] |
| Wall time | 3 h 34 min, from #2583's creation at 12:47 to #2597's close at 16:20[^t] |
| Cost | $91.17 in all: #2583 $36.20, #2588 $8.51, #2589 $11.41, #2590 $12.77, #2597 $22.28, #2595 $0 (on Cara's Google plan)[^cost]. The four handoffs estimated $72; the same four cost $54.97[^est] |
| Ship attempts | 12 timing lines: 9 landed, 3 refused at CI, all three #2583's[^land] |
| Land conflicts | 3: #2583 twice on `src/gemini-link.ts` (#2589 had moved the usage parser out of it), and #2590 on `src/gemini-review.ts` at hand-off[^land] |
| Person corrections | 1 redo: Cara, on #2583's sign-in, "I never even got a code" (agy quit with no terminal; two fixes)[^r] |

## Fixes

1. **Three siblings edited the same Gemini files with no order (ledger repeat: "A batch of handoffs from one
   design…").**
   - All three handoffs name `src/gemini-link.ts`, and #2588's and #2589's both name
     `deploy/claude-container/gemini/citadel-hook.mjs`. None of them names the others or says which ships
     second[^h].
   - `citadel:briefing` part 5 already says "When two will edit the same files … say which ships second and
     rebases". That text didn't fire here. It is the third retro on this row in five days, after #2261's text guard.
   - "Start once #2583 is live" fired at #2583's first ship (14:23). #2583 then kept editing `src/gemini-link.ts`
     until 15:08, while #2589 moved its parser into `src/gemini.ts`. That cost #2583 two train-prep conflicts, a
     10-of-10 burn-in red on `test/gemini.test.ts` and a hand rebase[^land].
   - **Fix:** a check, not more text: a script that takes a set's handoff paths and prints each repo path named by
     two or more of them, plus the leader's open branch, with no "ships second" line beside it. `citadel:briefing`
     runs it before the start card. It is a kit change, so it is part A of
     `handoffs/handoff-citadel-minions-on-gemini.md`.
2. **Gemini shipped without every reader that already knows Codex (ledger repeat: "A new place for work to run
   ships without what controls or reads it").**
   - `src/review-gate.ts` counts a review only as a reviewer Grunt, or as `citadel-codex-review` on a Codex
     model[^gate]. agy's subagent steps come through `src/gemini-turn.ts` as their own tool names, not
     `Agent`/`reviewer`.
   - So I expect a Gemini minion's hand-off to be refused for "no reviewer". That is a guess from the code: no Gemini
     minion has shipped yet, and #2595 never tried.
   - Also unchecked: `public/progress.js` treats only `side-check.sh` and `citadel-codex-review` as side checks, and
     `src/stall-signals.ts` knows only Claude's and Codex's edit tools[^readers].
   - `.claude/rules/turn-places.md` holds the reader list, but it loads only on turn-launch and CI files. #2583's core
     work (`src/gemini-turn.ts`, `src/plan-usage.ts`) never loaded it.
   - **Fix (shipped here):** the rule's paths gain the runner files (`src/*-turn.ts`, `src/codex*.ts`, `src/gemini*.ts`,
     `src/plan-usage.ts`). It also gains a line for a new runner: the readers are what
     `rg -l -i <existing runner>` finds and the new one's name doesn't. The readers themselves go to
     `handoffs/gemini-turn-readers.md`.
3. **The live facts came from Cara's hands (ledger repeat: "A brief's Done when needs what the minion's turn can't
   reach").**
   - The tripwire rightly keeps a minion out of a person's Claude container. #2590 hit that refusal twice[^rl], and
     Cara ran its image probe from fish.
   - #2583's sign-in fix and `/usage` format were proven only when Cara tried them live. #2589 shipped its "skip near
     the quota" on a guessed `/usage` format[^h].
   - **Fix:** a `host_check`-style probe that runs one allow-listed agy or codex command (version, sign-in state,
     usage, one image) in the turn's own person's container, with that person's go on a card the first time. It
     touches the tripwire, so it is part B of `handoffs/handoff-citadel-minions-on-gemini.md`, for a person to judge.
4. **#2595's brief said `git stash list` would be refused; it is allowed (ledger repeat: "Briefs state a guess as
   fact").** It cost one extra test turn, at $0. No new fix: the row's guard is the briefing check, and it missed a
   claim about the tripwire. The row gains this case.

Not fixed, by choice: #2589 (the read-only write guard for a tool with no sandbox) ran at medium effort. Reviewers
found bypasses over three rounds, but it came in under its estimate ($11.41 against $15)[^cost][^est]. The handoff's
"the shape is known (mirror Codex's review)" missed that Codex has a sandbox and agy doesn't. Watch it; one case is
not a rule.

## Spec gaps for Cara to judge

These set how the core works, and a minion invented them:

- **#2597's ceiling:** app chats past the Claude ceiling are refused with the reset time rather than held. A turn
  held at its sender's ceiling resumes as that sender. Restart and kill resumes aren't held[^r].
- **#2589:** Gemini's review is skipped at 80% of its quota, on a `/usage` format guessed before anyone had signed
  in[^h].
- **#2588:** the brief said app turns run on Gemini "with a note, as Codex's app turns do". Codex shows no note, so
  the minion matched Codex[^r].

## Keep

- Each split handoff quoted Cara's card picks with dates and gave an expected cost. Three of the four came in at or
  under it[^est].
- Sealing the followers on the leader's ship kept three of them from building on an unshipped core.
- The Gemini second opinion found 6 findings on #2597 that the reviewer missed, all confirmed by the
  finding-checker[^r]. Codex was skipped at 80% that day, so Gemini was the only second opinion.

[^t]: `citadel-db "SELECT number, created_at, closed_at FROM tickets WHERE project_id=2 AND number IN (2583,2588,2589,2590,2595,2597)"`, converted to PST, run 2026-12-01.
[^cost]: `citadel-db "SELECT t.number, round(sum(u.cost_usd),2) FROM turns u JOIN tickets t ON t.id=u.ticket_id WHERE t.project_id=2 AND t.number IN (2583,2588,2589,2590,2595,2597) GROUP BY t.number"`, run 2026-12-01; #2595 has no rows.
[^est]: `grep -h 'Expected cost' shared/project/handoffs/shipped/{gemini-app-turns,gemini-second-opinion-review,gemini-image-tool,per-ai-usage-settings}.md`: $20, $15, $12, $25. Run 2026-12-01.
[^land]: `cat retro-log/2026-12-0{1,2}/land.md | grep -E 'timing · ticket/(2583|2588|2589|2590|2597)-'` (and `conflict · ticket/…`), run 2026-12-01; the burn-in line is `23:07:44Z · burn-in red · ticket/2583-…`.
[^h]: the four handoffs in `shared/project/handoffs/shipped/`, read 2026-12-01.
[^r]: `read_minion` on each of the six, through two Sonnet Grunts, 2026-12-01 (only each chat's last ~50 entries were visible).
[^gate]: `src/review-gate.ts`, `isReview`, on main 42fa35a6b.
[^readers]: `comm -23 <(rg -l -i codex src public | sort) <(rg -l -i gemini src public | sort)` on main 42fa35a6b, then reading each hit.
[^rl]: `grep podman retro-log/2026-12-01/542a873a-*.md` (#2590's session): two tripwire refusals, 22:27Z and 23:29Z.
