# Effort retro: Opus 5.6 and the new GPT picks (Dec 21, 2026)

The server started this retro (#2820) once the chain's five minions had closed. #2763 moved Citadel's Opus picks to 5.6
and put Sonnet 5.6 on trial. It handed the GPT models to #2764, which updated the containers' Codex and added three
picks. #2764 then had three one-turn test minions check them: #2782, #2783 and #2784. Times are Pacific, Dec 21.

| | Count |
|---|---|
| Wall time | 3 h 58 min, 14:19 to 18:17[^t]. 2 h 6 min of it was #2764's ship card waiting for Cara[^card] |
| Cost | $17.38: #2763 $7.40, #2764 $9.98. The three tests ran on Cara's Codex plan and have no cost rows[^t] |
| Ships | 4 `land.sh` runs: 3 landed, 1 refused at CI (#2763)[^land]. 3 more hand-offs failed before `land.sh`[^sync] |
| Rebase conflicts | 1 rebase, 2 files (`src/db-rows.ts`, `src/mcp-call.ts`), #2764 against #2766[^conf] |
| Person corrections | 1: Cara on #2764's ship card, "Are we not updating the default model for code reviews?"[^card] |

## Fixes

1. **"Everywhere" missed the other schemes' schedules.** Cara picked "Opus 5.6 replaces 5.5 everywhere", then
   "Switch now" for Sonnet 5.6 (#2766, outside this chain). By the next day 69 of the 108 active schedules made from a kit
   template still name a 5.5 model, 10 Opus and 59 Sonnet, all outside Citadel[^rows].
   - A row renders its brief from the template at each run, but copied its model once. So each model change needs a hand
     edit per row, in each scheme.
   - #2763 listed the Opus rows, and the Taskmaster sent the lists as held mail. Delve, Threadspace and SpellAutoCombat
     still have 10 active rows on Opus 5.5: their Taskmasters have had no turn since, so nobody read it[^asleep].
   - #2766 moved Sonnet that afternoon and named only "this scheme's" rows. I found no message to another scheme[^sonnet].
   - **Fix:** `handoffs/schedule-rows-follow-template-model.md`. Shipped here: a line in the `every-scheme` skill, where
     such a change is placed.
2. **A turn on a PC lacks two things ships rely on (ledger repeat: "A new place for work to run…").**
   - #2764's second hand-off failed three times on "did not send this turn's files within 60 seconds"[^sync]. Peek Auras
     #1412 hit the same limit.
   - #2764's rebase stripped its `#2764` titles. The setting that prevents it (#1489) isn't among those copied to a PC[^cc].
     That the rebase ran on the laptop is my guess.
   - **Fix:** `handoffs/pc-turns-handoff-sync-and-titles.md`.
3. **#2763 was asked for a live run it couldn't do (ledger repeat: "A brief's Done when needs what the minion's turn can't
   reach").** The added scope wanted a real one-line run per GPT and Gemini id. The container's Codex knew none of the GPT
   ids, and `runner_probe` can't name a model. So the work split, and #2764 needed three test minions: 12 minutes for
   about 41 s of model time[^tests]. I couldn't find what the other 11 minutes went on.
   - They prove that Codex accepted each id. They don't prove which model answered, since Codex's reply doesn't say.
   - Gemini Helium shipped as a pick on the login's model list alone. No minion has run on it yet[^helium].
   - **Fix:** `handoffs/runner-probe-one-model.md`.
4. **A version bump would have changed the code-review model unseen.** The handoff and the ship card both said nothing
   changes by default. Codex reviews named no model, so they took the new Codex's own default. Cara's question caught it.
   - **Fix:** already in. `src/codex-review.ts` now names its model for reviews and for image runs, and #2764 logged the lesson.
5. **`citadel-test --affected` skipped tests that pin the model table (ledger repeat).** #2763 lost a CI run of 207 s to
   three of them[^land]. #2765 wrote "grep for the old id" into `checks.md`. #2812 then met the same gap with an effort
   change, which has no id to grep for, though its ship wasn't refused.
   - **Fix (shipped here):** that line now covers an effort change and names the files.

## Spec gaps

- **Do existing schedules follow a model change?** (core flow) ADRs 0051, 0052 and 0055 each say no. Those are the minions'
  readings, and they sit badly with "everywhere". Cara judges this on the start card.

## Keep

- #2763 ran both new Claude ids for real before editing anything.
- #2763 split the GPT work out when it was blocked, so Opus 5.6 was live 35 minutes after the ask.
- #2764's test minions closed themselves and put no cards in front of anyone.

## Where the numbers come from

All run 2026-12-22. `citadel-db` ids: #2763 is 5476, #2764 is 5477, the tests are 5514 to 5516. T is
`strftime('%H:%M:%S',created_at/1000,'unixepoch','-8 hours')`.

[^t]: `citadel-db "SELECT ticket_id, count(*), sum(cost_usd), sum(duration_ms) FROM turns WHERE ticket_id IN (5476,5477,5514,5515,5516) GROUP BY 1"`, and `created_at`, `closed_at` from `tickets` for the same ids.
[^card]: The card went up about 15:13 (a Grunt's reading of `read_minion` #2764). The answer: `citadel-db "SELECT T, data FROM events WHERE ticket_id=5477 AND kind='user_message' AND data LIKE '%default model for code reviews%'"`, 17:19.
[^land]: `grep -hE 'timing.*ticket/(2763|2764)-' retro-log/2026-12-2{1,2}/land.md` in the shared folder: 4 lines, one "refused at ci" with ci-run 207.
[^sync]: `citadel-db "SELECT T FROM events WHERE ticket_id=5477 AND kind='claude' AND data LIKE '%tool_result%did not send this turn%is_error%'"`: attempts at 17:59, 18:00 and 18:02 (some are stored twice). #1412: the same text on its ticket, 18:07.
[^conf]: `citadel-db "SELECT data FROM events WHERE id IN (1817964,1817973,1817974)"`: the rebase and the two files.
[^rows]: Templated rows (`SELECT template, model, effort, paused FROM schedules WHERE template IS NOT NULL`) against `model:` in `kit/schedules/<template>.md`: 108 active, 69 differ in model (10 Opus, 59 Sonnet), 85 in model or effort.
[^asleep]: `citadel-db "SELECT p.name, count(*) FROM schedules s JOIN projects p ON p.id=s.project_id WHERE s.paused=0 AND s.model='claude-opus-5-5' GROUP BY 1"`: Delve 4, SpellAutoCombat 4, Threadspace 2. Their Taskmasters' newest `turns.ended_at`: Dec 3, 16 and 14.
[^sonnet]: `user_message` events on other schemes' Taskmasters after 17:00 Dec 21 naming both `claude-sonnet-5-5` and `schedule`: 0. #2766's note is event 1813691.
[^cc]: `gitConfig` in `src/machine-sync.ts` keeps remotes, hooksPath, user and branch settings; `keepTitles` in `src/workspace.ts` sets `core.commentChar`.
[^tests]: The `result` events of 5514, 5515 and 5516: `duration_ms` 13.9, 11.3 and 16.3 s. Created 17:32, closed 17:44 (`tickets`).
[^helium]: `citadel-db "SELECT count(*) FROM tickets WHERE model LIKE '%helium%'"` and the same on `turn_models`: 0 and 0.
