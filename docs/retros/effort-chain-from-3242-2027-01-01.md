# Effort retro: Right-click menus, chain from #3242 (Jan 1, 2027)

Cara to #3242: "Lets do a pass on right click menus in citadel, they should be a lot more useful."
It worked: she asked at 11:01 AM and everything she picked was live by 2:03 PM. Shipping the first half early, then offering the rest on one
card, was the right split. But three of the four minions had a ship refused first. Times are Pacific.

| | |
|---|---|
| Size | 4 minions, 9 turns, $44.97, 2.9 h of turns[^size] |
| Ships | 5 live, 3 refusals, 1 pulled off a shared ship[^ships] |
| Order | #3242 menus (two ships); then #3245 Mark unread, #3246 Run now and #3247 Hide an app, started together at 1:18 PM |

## Findings and fixes

1. **A new route met its settings check only on CI (ledger repeat).** #3247 added a route and was refused on `test/settings-registry.test.ts`, as #3125 was on
   Dec 29, hours after that test was added[^registry]. #3247 blamed the quick test pick, but neither it nor #3246 ran the pick: both named test files by hand[^pick].
   #3246 met the same check in its own run only because it happened to name that file.
   - **Fix (here):** the test is now pinned to `src/routes/`, so the quick pick runs it, the check before the line runs it, and a hand-named run lists it
     among the tests it skipped. A new test fails if a quick test that reads the whole route table isn't picked for a route
     change. `list-bounds` reads it too, but takes 45 s in a browser, so only the wide pick and CI run it.
2. **Three handoffs shared a file and none said so (ledger repeat).** All three named `public/context-menu.js`. Mark unread and Hide an app each said nobody else
   was changing their files, which stopped being true when Cara picked all three. #3246 was then refused on two import lines.
   - `handoff-overlap` prints exactly that file. `citadel:briefing` says to run it before the card, and #3242 had that skill open but didn't. 43 of 94 minions
     that posted such a card since Dec 1 didn't either[^overlap].
   - Starting them together was still right: the conflict cost two short turns, $0.34.
   - **Handoff:** `handoff-citadel-chain-from-3242.md`: the card itself says which files overlap.
3. **Two buttons called "Run now" use two different logins.** #3246's uses the login of whoever presses. The older ones, for a missed run and "Run anyway", still
   use the schedule maker's. Its handoff said to leave held runs alone, so #3246 noted it and nobody owned it.
   **Handoff:** `schedule-run-buttons-presser-login.md`.

## Looked at, no edit

- **#3242's refusal found a real bug:** menus closed by themselves while a reply streamed in. `.claude/rules/tests.md` asks for a many-copy run of touched tests
  before the hand-off; only #3242 did one, and only after the refusal. The ship does that run anyway, and it refused 11 ships in two weeks against
  477 that landed[^burn], so I didn't add a check for it.
- **#3246 lost about 12 minutes** when a shared ship went red: its test server was stopped while still compiling a helper. #3248 made every test server finish
  the programs it started, live 18 minutes after #3246. That this covers it is my reading of the code, not a rerun.
- **The warning to prepare #3246's conflict came 12 seconds before the refusal.** That close together happened in 2 of 18 such warnings in two weeks[^prep].
- **Small facts the handoffs missed:** idle minions never show a dot (#3245), a hand-started run counts as the last run (#3246). Each minion found its own.

## Spec gaps

- **Hide an app has no way in on a phone**, since a long press there drags the icon. #3242 knew this and its handoff to #3247 didn't say it. #3247 told Cara
  in its reply; nobody has asked for more.
- **#3247 took hidden apps out of the Alt+` switcher**, and a hidden app's waiting count doesn't show. Both were its own pick, told to Cara.
- **Missing skill:** none.

## Keep

- **Reproducing the vanishing menu before fixing it.** Two guesses were wrong; counting closed menus (11 of 16, then 0 of 10) showed it each time.
- **Two reviewers.** Both found that clicking a marked minion right after a ship would have left it unread (#3245).
- **The ideas that needed server work went on one card.** Cara picked three of four in under two minutes, and no turn was spent on the fourth.

## Where the numbers come from

All run Jan 1, 2027. `LAND` is `retro-log/<date>/land.md` in the shared folder.

[^size]: `citadel-db "select count(distinct t.id), count(*), round(sum(u.cost_usd),2), round(sum(u.duration_ms)/3600000.0,1) from turns u join tickets t on t.id=u.ticket_id where t.project_id=2 and t.number in (3242,3245,3246,3247)"`.
[^ships]: `grep -E 'timing · ticket/(3242|3245|3246|3247)-' LAND` for 2027-01-01: 5 "landed", 3 "refused". The pull: the `ship train suspects` line for #3246.
[^registry]: `grep -l 'settings-registry.test.ts' ~/.local/share/claude-coordinator/run/landings/*/*.log`, then read: `6289` is #3125, `6522.tries` is #3247. The test came in with 48b3aacf8, Dec 29 4:30 PM.
[^pick]: `citadel-db "select count(*) from events where ticket_id in (6521,6522) and kind='claude' and data like '%\"name\":\"Bash\"%' and data like '%citadel-test --affected%'"`: 0.
[^overlap]: `handoff-overlap` on the three files in `handoffs/shipped/`. The count: minions with a `question` event since 7fc117693 whose options start two or more different handoff files (94), and of those, the ones with a Bash call naming `handoff-overlap` (51). Every scheme.
[^burn]: `LAND` for 2026-12-19 to 2027-01-01: lines of kind `burn-in red` (11), and `timing` lines with "landed" (477).
[^prep]: Same files: `train prep conflict` lines (18), and those with a `land conflict` line for the same branch within a minute (2).
