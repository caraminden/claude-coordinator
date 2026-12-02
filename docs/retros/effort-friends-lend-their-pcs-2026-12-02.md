# Effort retro: Friends lend their PCs (2026-12-02)

23 minions, from #2411's design turn at 12:04 PM PST Nov 29 to #2499's last turn at 12:10 AM PST Dec 2. They cost
$208.62 over 153 turns.[^cost] Plot 12 (#2412 and its 8 members and fixers) was $137.38 of that. Its own retro,
`cabal-friends-pcs.md`, covers the Plot's inside, so this one looks at what went wrong across the effort.

The shape: #2411 designed it and wrote nine handoffs (F1 to F10, F7 skipped). Plot 12 built F1, F2, F3, F4, F8 and F10.
F5 (#2415), F6 (#2413) and F9 (#2414) ran beside it as single minions. Then came four proofs on real hardware (#2429,
#2442, #2452, #2499), a Machines-page chain started from a proof's card (#2468 → #2472 → #2475), and three small
follow-ups (#2465, #2467, #2610).

## Fixes

1. **Proofs on real hardware were briefed against code and machines that weren't ready.** The four proof minions
   took 76 of the effort's 153 turns and ran from Nov 29 to Dec 2. Their cost was only $12.81, so the price was
   Cara's time rather than money.[^proof]
   - #2429 first ran at 1:36 PM PST to prove #2416's boot agent. That agent went live with Plot 12 at 4:58 PM, so
     Cara's first paste installed the old one and the test was redone.[^live]
   - #2499's brief named the pooled `windows` machine, which has no Hyper-V and no admin, and said to leave
     cara-desktop alone. Cara reversed both. Her words: "There has gotta be a better way ... now weve regressed to
     needing to copy a script AND run it?"
   - #2442's brief assumed a clean Windows VM existed. Neither test VM was clean, and the clean-PC paste was dropped
     ("Lets just wait for a friend to try it").
   - #2452 found #2388 already building the same box only because Cara asked.
   - The Stop hook refused 5 stops for "by-hand ask without a card" in these minions.[^stops] It caught each one, but
     only at the end of a turn.

   This repeats the ledger row "A brief's Done when needs what the minion's turn can't reach". That row's guard is
   prose in briefing part 3, which didn't fire when these briefs were written. **Fix (handoff, on the card):**
   `handoffs/handoff-citadel-friends-pcs-proof-briefs.md`. create_ticket would warn when a proof brief has no
   `start_after` on the change it proves, when it names a machine whose notes lack the capability the step needs,
   and when another open minion already holds that machine. A paragraph would also go in briefing part 3.

2. **Bugs found by a proof were left in handoffs that nobody was asked to start.** After the last minion closed, the
   handoffs folder still held three handoffs from this effort with no minion behind them:[^handoffs]
   - `test-box-pause-wording-and-memory.md` (#2452). Its pause half is still true on main: after Hyper-V refuses
     Save-VM, the card still says "starts again where it was".[^pause]
   - `test-box-join-needs-tailscale-signin.md`, already fixed by #2423's relay. #2452's retick joined with
     "I touched nothing".
   - `machine-agent-server-env-names.md`, from #2472's brief asking for a field that the agent's format doesn't have.

   **Fix (done here):** I moved the stale join handoff to `handoffs/shipped/`, rewrote the pause handoff to cover only
   what's still true, and put both open ones on the card. A proof that finds a bug ends with a card for its fix, not a
   file. That is the Citadel-wide card rule already, so this needs no new rule.

3. **One ask was split into three minions in a row by follow-up cards.** The ask was "do everything via the UI" (quoted
   by #2468's read). #2452 wrote a handoff for folder tasks only. #2468 then listed servers, hints, `screen`, jobs and
   programs as left over, and each piece became the next card: #2472, then #2475. The three cost $33.11, each waited
   for the one before to ship (first turns 5:38, 6:32 and 7:06 PM PST Nov 29), and each built its own scratch server
   and ran its own critic, Verifier and review.[^chain] #2468 also left `src/machines.ts` at 1647 of 1650 lines. One
   brief would have needed a module split, which nobody planned. **No edit:** briefing part 1 already says pieces of
   one mechanism become one minion. This is the first time a retro has found it, so it's noted to keep an eye on.

## Checked, already guarded
- **Pre-ship CI reds a narrow test pick missed.** #2414 (ci-runner-choice), #2415 (ci-load), #2468 (access-matrix at
  smoke, then the machine-setup-browser checkbox count), #2472 (layout-map) and #2475 (a burn-in red that was main's
  own) were each refused once.[^land] Replayed against today's map, ci-runner-choice and layout-map now run on every
  check (#2446 at 3:20 PM PST Nov 29, #2532 at 5:14 PM PST Nov 30). ci-load and access-matrix are in the narrow pick,
  and #2415's own report says it ran only the pool, owner-busy and schema test files, not
  `--affected` (read_minion #2415). Only the machine-setup-browser count is still a narrow miss. That's one
  case, a slow browser test, and it got no fix.[^affected]
- **Plot 12's claims row.** #2467 shipped the unclaimed-file rule at 5:10 PM PST Nov 29. I updated the ledger's guard.

## Spec gaps
- **F7, inviting a friend, was skipped with its forks open (core flow).** These are whose work a friend runs, what
  they see, and how they reach perigee. Today each friend is added by hand on the People page and to the tailnet by
  Cody (#2411). For Cara to judge: an effort called "friends lend their PCs" shipped with no way to invite a friend,
  and the clean-PC paste stays unproven until one tries it.
- #2472's brief asked for server env names, but the agent's format has none. The minion left them out and said so.
  The handoff is on the card, not recommended.

## Keep
- Start gates on the change a minion waits for: #2415 on #2391, #2452 on #2423, #2465 on Plot 12, #2499 on #2452.
  None of them started too early. #2429 was the one without a gate.
- The Stop hook's by-hand-ask refusal: 5 catches. It missed #2452's step 1, which the Taskmaster caught instead.
- F5, F6 and F9 outside the Plot, each with a "whichever ships second rebases" line for its shared files. I saw no
  damage from the overlap.

[^cost]: `citadel-db "select k.number, round(sum(t.cost_usd),2), count(t.id), datetime(min(t.ended_at)/1000,'unixepoch','-8 hours'), datetime(max(t.ended_at)/1000,'unixepoch','-8 hours') from tickets k left join turns t on t.ticket_id=k.id where k.project_id=2 and k.number in (<the 23>) group by k.number"` and its sum, run 2026-12-02 ~1:40 AM PST: $208.62, 153 turns. Turn times are end times. Plot 12's nine (2412, 2416, 2418, 2419, 2420, 2421, 2423, 2430, 2453) sum to $137.38. That is more than the Plot retro's $123.55 because #2412 and #2423 kept running after it was written.
[^proof]: The same query for 2429, 2442, 2452 and 2499: $12.81, 76 turns. Proof turns per minion: 32, 12, 21 and 11.
[^live]: #2429's first turn ended at 13:36:21 PST Nov 29 (the [^cost] query). Plot 12 went live at 4:58 PM PST (`cabal-friends-pcs.md`). The redo is from read_minion #2429, read 2026-12-02 by a Sonnet Grunt.
[^stops]: `grep -c 'by-hand ask without a card'` over `retro-log/2026-12-02/{c066ce5f…,a0567c96…,96f24a4e…}.md` (branches 2499, 2452 and 2429), run 2026-12-02: 1 + 3 + 1 = 5.
[^handoffs]: `ls shared/project/handoffs/ | grep -E 'test-box|machine-agent-server'`, run 2026-12-02 ~1:45 AM PST, before the move.
[^pause]: `grep -n 'Save-VM\|where it was' tools/win-test-box/box-host.ps1` on main ab595d3b4: line 312 falls back to Stop-VM, and line 314 writes the same "saved" text either way.
[^chain]: The [^cost] query for 2468, 2472 and 2475: $33.11, 7 turns. First turns ended 17:38, 18:32 and 19:06 PST. The line counts are from read_minion #2468.
[^land]: `grep -E 'smoke|burn-in red|quick train' retro-log/2026-11-{29,30}/land.md` for those branches, plus each minion's read_minion, 2026-12-02.
[^affected]: `node tools/affected.ts [--narrow] --paths <each minion's files from git log main --grep="^#N ">` against `tools/always-tests.txt`, on main ab595d3b4, 2026-12-02. Narrow pick per test: ci-runner-choice 0 (always-run 1), ci-load 1, layout-map 0 (always-run 1), machine-setup-browser 0 (wide 1), access-matrix 1.
