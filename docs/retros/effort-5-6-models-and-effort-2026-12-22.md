# Effort retro: 5.6 models and effort (Dec 21 to 22, 2026)

The server started this retro (#2854) once all 18 minions had closed. Four started it: new model and effort rules (#2766),
Opus against Fable on reviews (#2767), our instructions tested on 5.6 (#2768) and outside best practices (#2769). The other
14 came from cards, theirs or their followers'. #2763 and #2764, which moved the model picks, have their own retro
(`effort-chain-from-2763-2026-12-22.md`). Times are Pacific.

| | Count |
|---|---|
| Wall time | 9 h 29 min, 16:35 to 02:04[^t] |
| Cost | $72.72 in the minions' own turns, #2767 $32.18 of it[^t]. Test runs outside them: $80.96 (#2768), $67.37 (#2779), $29.60 (#2774)[^e] |
| Ships | 18 `land.sh` runs: 17 landed, 1 refused at CI (#2805)[^land]. #2768 and #2774 shipped nothing, as planned |
| Rebase conflicts | 1: #2766 against #2769, `src/mcp-minions.ts`[^land] |
| Person corrections | None found (three Grunts' reading of the chats) |

## Fixes

1. **Sonnet 5.6 doesn't open the bug-fixing skill, so one rule was fixed three times.**
   - Of this scheme's bug minions #2700 to #2850, 0 of 12 on Sonnet 5.6 opened it, against 18 of 23 on Opus 5.6[^skill].
     #2766 had just made Sonnet 5.6 the pick for small, clear jobs. #2768's report on our instructions doesn't cover this.
   - The skill says a sibling with the same cause is fixed in the same change. #2776 fixed whose login a schedule runs on
     after an edit. It knew that creating one had the same fault, and handed that on. #2788 fixed that and handed on
     switching one on, which became #2809: three reviews, three ships and two more picks for Cara. Switching on did need a
     pick of its own; creating didn't.
   - #2813 and #2826 are a milder case: two ways round the side question's read-only check, two minions.
   - **Fix:** `handoffs/handoff-citadel-bug-minions-open-bug-fixing.md`.
2. **The prompt tests ran on month-old instructions unless told otherwise.** `tools/prompt-eval` defaulted to a copy of our
   Settings from Nov 19[^fix].
   - #2768 noticed and passed that day's text. #2774 and #2786 used the old copy. #2774 compared two sides on the same copy,
     so its answer (leave the line out) stands, for that text.
   - #2768 and #2787 both saw the stale copy. Only #2787 reported it (ship lesson 2640), and nobody owned it.
   - **Fix (shipped here):** a run in a minion's turn now uses that turn's own instructions, and the report's last line says which.
3. **The big test run came before its tool was fixed.** The tool told the model "this turn is read-only" after one refused
   command, and Sonnet stopped there. #2774 read ten such failures and warned #2768 three minutes before it started. #2768
   still ran all 48 cases on both models first ($34.06), then found five more and reworded the tool[^e].
   - Reading each failure kept the report right. The cost was reruns.
   - **Fix:** already in. #2786 changed the refusal text and lets a run edit its own copy.
4. **A vendor's cost figure was used as ours (ledger repeat: "Briefs state a guess… as fact").** Cara's card for "Switch now"
   said Sonnet 5.6 costs "roughly 60% more per task", read off Anthropic's chart. #2779's handoff repeated it. On our
   reviewer benchmark 5.6 cost $67.37, against 5.5's $71.11[^bench].
   - **Fix (shipped here):** ADR 0052 has the measured figure beside the quote. That is reviews only, not other work.
5. **A broken wait hid for 98 minutes.** #2772's `citadel-wait` query had an error that its pipe swallowed, so it never
   fired. The Taskmaster noticed at 19:00.
   - **Fix:** already in. #2805 makes a wait say when its test is broken.
   - **Corrected later on Dec 22 (#2893):** not fixed. A wait the server has taken over can't read the database at all, whatever its
     quoting, and #2805 doesn't cover that. See `effort-big-5-6-review-push-2026-12-22.md`, fix 1.

## Spec gaps

- **Who pays for "Run now"?** Another member can press it on your schedule, and the run uses your login. It only runs a slot
  the schedule already owed, so I'd leave it. I found no decision on it.

## Left alone on purpose

- The tripwire misreads `$'it\'s'`: whatever follows it in the same command goes unchecked. I ran it: a database delete and a
  push to main both pass. In 14 days I found one real
  command in that form, #1427's in another scheme, and it was harmless[^ansi], so it isn't worth a minion yet.
- #2772 told the Taskmaster that `ANTHROPIC_DEFAULT_OPUS_MODEL` can go. It is still there, and it does no harm.

## Keep

- #2774 tested its line before shipping it, found that the models already did the job, and shipped nothing.
- The four openers' briefs fenced off each other's files and questions. That gave one small conflict and no work done twice.
- #2773 proved its audit change on a real audit, which found the three bugs fixed by #2776, #2777 and #2778.

## Where the numbers come from

All run 2026-12-22. IDS is `5486,5487,5488,5489,5494,5495,5496,5498,5499,5500,5501,5519,5520,5521,5565,5572,5576,5593`, the 18
minions' internal ids. Paths are in the scheme's shared folder unless they start with `test/`, `tools/` or `docs/`.

[^t]: `citadel-db "SELECT ticket_id, round(sum(cost_usd),2) FROM turns WHERE ticket_id IN (IDS) GROUP BY 1"`, and `min(created_at)`, `max(closed_at)` from `tickets` for the same ids.
[^e]: $80.96: `reports/instructions-on-5-6-2026-12.md`, "Cost". $29.60: `reports/using-5-6-2026-12.md`, gap 2. $67.37: `cost` in `test/reviewer-benchmark.json`. $34.06 is $23.48 + $10.58, #2768's notes: `citadel-db "SELECT data FROM events WHERE id=1819848"`. The ten failures: event 1817264 (17:16; #2768 started at 17:19).
[^land]: `grep -hE 'ticket/(2766|2767|…|2826)-' retro-log/2026-12-22/land.md | grep timing`: 18 lines, one "refused at ci". The conflict: the same file's `land conflict` line at 01:01:59Z.
[^skill]: Tickets of `project_id=2`, `number` 2700 to 2850, `type` bug, by `last_model`: any `events` row whose `$.message.content[0]` is a `Skill` call for `citadel:bug-fixing` or `citadel:diagnosing-bugs`, or any tool call naming `skills/bug-fixing/SKILL.md`. 58 in all; 15 have no `last_model` (7 opened it), Opus 5.5 1 of 2, Sonnet 5.5 1 of 6.
[^fix]: `git log --format='%h %ad' -- tools/prompt-evals/fixture/citadel-wide.md`: written by 83a673b3c on 2026-11-19. #2787 (f813aa225) changed a line and put it back (9a28cd646).
[^bench]: `git show 0b366503e -- test/reviewer-benchmark.json`: `cost` 71.11 to 67.37, two passes each. The handoff: `handoffs/shipped/reviewer-benchmark-sonnet-5-6.md`, line 11.
[^ansi]: Bash commands parsed out of the `claude` events of the last 14 days, holding `$'…\'…'`: #1427's (event 1857799) and this retro's own tests.
