---
name: briefing
description: 'Writing a brief for a new minion, or a handoff file one starts from: the eight parts, in order. Use before create_ticket, and when writing handoffs or specs for a minion to pick up. Not for messaging a running minion, nor your own /fresh handoff.'
---

# Briefing

A brief is the new minion's whole context: it can't see the chat that led to it. The first turn on
a brief is the dearest turn there is ($4.33 and 74 calls on average in Citadel's minion-turns sweep, 2026-11-16), and most of it
goes on working out what was meant. Eight parts, in this order, cut that down.

## The eight parts

1. **Goal**, one line: what changes, for whom. Two asks that can each ship and be used alone get two
   minions (a chain only when the second needs the first's code), above all when only one waits on a
   person's card: a read-only Flow tab and a saved closing word whose word list a person picks were
   one brief, and should have been two.
   (A person's one message of many small asks: `citadel:subagents`, "One message, many asks".)
   A sweep split across several minions is split from the tool's per-file list (a baseline,
   `git ls-files`, a report's per-file counts), never from name patterns: every file goes to exactly
   one brief, and the leftovers are a round of their own, named. When several of them add to one
   shared file at once, each brief names its own file or section in it.
   **One slice first on a new gate.** When the gate or tool every slice depends on shipped in the last
   day, start one slice alone, and start the rest only after it ships (in a build: merges into
   `build/<n>`) and the gate faults it met are fixed; chained by `start_after` on that slice, they
   would start before the fix. Its brief says to send you those faults as it hands off
   (`message_coordinator`, need: start), which brings you back. With twelve slices at once behind a
   day-old counter, two or three of them found each of its faults separately (Peek, 2026-11-26).
   **A batch from one review or plan compares mechanisms first.** Before any create_ticket, list each
   brief's mechanism in one line (a function, rule or flow, not a file). Two briefs on one mechanism
   become one minion, or a `start_after` chain naming which ships second. A mechanism a person is
   still deciding waits for that pick. `who-touches` can't see siblings made in the same turn: nine
   minions started in an hour, and #1899 was replaced by #1918 within it (Nov 24).
2. **Their words**: the person's own words that asked for it, in quotation marks, with who and the
   date: `Josh, 2026-11-19: "Go on A1"`. Quote the ask itself, not your summary of it, and each
   person who shaped it. When no person started it (a schedule, a CI alert), say what did, in one line.
3. **Done when**: under that heading, the end state a person can see or check (a page shows X, a
   test goes green, a file exists in a folder), not process steps. One to five lines.
   A line that needs the live data (a timing, a count over real chats) or a pipeline-lane file names
   how the minion meets it: `host_check` db (Citadel's database only), `copy_app_data` (a home app's),
   or a place in the lane. A turn in a container can't open the live data
   itself.
   A screen, menu, fixture or helper a line names as already there is checked with `rg` on main and
   cited by file; one that isn't there is called new, with where it goes. TripPresenter's "Settings →
   Update", "Edit's Slide menu" and a code-made album named in "Done when" were none of them on main,
   and each builder designed around the gap alone (2026-11-29).
   **A look before the work goes on** ("show Josh the mock first") says what it holds, building or shipping,
   and what happens with no answer by a named time. Without both, the change ships on the pick it already
   has and the look comes after. Its card goes to everyone in the chat; `to` is only for a decision nobody
   else can make. A finished change waited 10 h 21 min on a card sent to one person, until someone else
   answered it (#2847, Dec 2026).
   **A proof on real hardware** (a Windows PC, a VM, a person's desktop) starts after the change it
   proves: `start_after` on its minion or Plot. Its Done when names the machine and each capability
   the step needs (Hyper-V, admin, a clean PC, a console), checked against that machine's notes, and
   lists every by-hand step, which its first turn posts as one card (`ask_steps` for two steps or more). Four proof minions took 76 of an
   effort's 153 turns: one proved an agent before it was live, one was sent to a pooled box with no
   Hyper-V or admin (Nov 29 to Dec 2).
4. **Already shipped on this**: what git (`git log main --grep`, the paths in play) and the minions
   list show today, with main's sha each claim was checked against (`git log -1 --format=%h main`) and
   the date, and the commits or minions found, or "nothing found (main 4c6376dac, 2026-11-19)". A claim
   with no sha can't be told from a stale one. A claim about another minion's work names its commit or
   file:line on main (in a build, on `build/<n>`). Work not there yet waits for it: set `start_after`
   on that minion (`start_when` merged when nothing deploys), or stack on its branch as below. Seven
   Peek briefs rested on a sibling's work that wasn't on main yet (#1252 to #1323, Dec 2026). A minion that starts on work already shipped repeats it. For anything
   bigger than a one-file fix, first send a `citadel:scout` Grunt the area or your draft: its
   "Touched" lines go here, its "Tried or ruled out" and "Reusable" lines in part 6.
   Look in the minions list for an open minion deciding or building the same mechanism too (a design
   minion has no files yet). When there is one, send it the new ask as a message instead, or name the
   seam in both briefs (message it its half): which piece each builds, which ships second.
   A handoff sealed behind a sibling still in flight quotes, under this part or part 6, the picks that
   sibling has settled that touch the work, each with who and the date; picks still open say "read
   <the scheme's decisions log: `search_decisions`, or its decisions file> for #N's entry on unseal". #96's "Name + home zone" for a new trip missed the
   handoff written while it built, and #101 built a quiet "My trip" and redid it after a card.
   The other direction: a piece that parks, drops or reshapes what later pieces were promised edits each open or
   sealed later handoff's Done when and inputs in that same turn (the set's handoff files or `list_tickets` find
   them), messages each open later minion with `message_minion`, and sends the asker one card: build the rest as
   rewritten, or seal them until the core is proven (Peek's #917 parked its lock; #930 shipped an arrow that never
   shows). A piece started on a sibling's unshipped branch says in its brief either "waits for #N's review" or
   "re-reads #N's review diff first"; a brief that stacks without one of them isn't ready (#934 redid four bugs a
   review fixed).
5. **Leave alone**: what the minion must not touch (files, lanes, another minion's branch, live
   data). "Nothing in particular" when true.
   Run `who-touches <the files it will edit>` (on every turn's PATH) and name each open minion
   already changing one of them, so the new one plans around it instead of meeting it as a conflict at the ship.
   A brief that grows a file checks its size room first: `wc -l` against its limit in `test/size-budget.test.ts`
   where the repo has it (scheme-setup's: LIMIT, ALLOWED plus SLACK). Citadel's also caps ship scripts in bytes
   (SHIP_LIMITS in the same test: each file, total, long lines); `node tools/size-room.ts` shows line room only, so
   check a ship script's byte room with `wc -c tools/land.sh tools/land/*.sh`. The minion runs both before its
   hand-off. Name each file with under ~200 lines (~1,000 bytes for a ship script) of room and say:
   new code goes in a new module, or budget a limit-raise card (a ship script's needs a person's quoted go; ask it on
   the ship card the change needs anyway, rather than trimming working code to fit).
   Minions sealed on the same leader can't show up in `who-touches` yet. When two will edit the same
   files (README.md's Layout table, a design-system page), say which ships second and rebases, naming the
   file: `handoff-overlap` (below) finds the pairs that don't.
6. **Ruled out or tried**: decisions already made (quoted, dated), what was tried and failed and
   why, what is out of scope. Each ruling says whose it is: a person's stays quoted and dated; one you
   made yourself about something a person will see or keep is your recommendation to put to them, with
   what it gives up, never "ruled out". Write "Nothing yet" when that's true, so the minion doesn't go looking.
   Run `search_decisions` for each screen or behaviour the brief changes, and quote the hits here or write "searched, none".
   On a feature, design, art or research brief, say what existing software was looked at, on a line of its own in your own words: `Existing software: looked at
   Blender, MPFB; using Blender` (or why each doesn't fit), or `Existing software: none applies, <why>`. When the job could
   grow a tool of its own (a renderer, engine, parser, format), add that the minion stops at that point and looks for
   existing software before building it: that choice is often made mid-turn.
   A change to how saved things are stored, read or applied (records, settings, saved files, a person's
   own items) also says here what happens to the ones saved before it: migrated, left as they are on
   purpose, or flagged to their owner.
   A cause, count or size the brief states ("about 15 files leak", "the stall comes from start bursts")
   carries the command that showed it, or is labelled a guess.
7. **Read first**: paths to the handoffs, specs, reports and code worth reading, each with a clause
   on why. Paths, never pasted text: the minion reads the file itself.
8. **Model and effort**, with one line of why from the Taskmaster's model table: `Opus 5.6 high:
   a change to the ship pipeline`. create_ticket takes the pick in `model` and `effort`; the
   line in the brief is the why. Nothing above high unless a person asks, or as a step-up: the hardest work starts on Opus 5.6
   high (the model table's trial row puts half of it on medium first until 2027-01-18), then xhigh, the last step; Fable only when a person asks (`citadel:subagents`).
   Work tied to a command or folder only some places have (cargo, a bench folder under `~/.local/share`,
   Windows tools) passes create_ticket's `needs`, or a **`Machine needs: cargo, ~/data`** line in the
   brief: its turns then go where those are, and the reply says where that is. Name a machine
   (`runs_on`) only when the person's ask means that machine.
   Then **`Expected cost: ~$N`** on a line of its own. Rule of thumb: the usual cost for the type on that
   model (the budget part of list_tickets' lines, or the Budget line at the top of your own turns) times
   how many minions' worth of work the brief holds; a port, a migration or many files weighs more, a
   one-line fix less. create_ticket reads the line (or takes `expected_cost`), and the minion's budget
   alarms count from it. A brief over $50 waits for a person's start card (Start, or Split first) before it
   runs: give the honest number, and say in the brief where the work could split, so the person can pick.
   The tiers, read from the table when this skill loaded:

!`node "${CLAUDE_SKILL_DIR}/../../model-tiers.ts"`

After the eight parts, only what the minion can't find on its own: where it ships (main, or a build's
branch), the lane or chain it sits in, and anything to clean up when done. Don't write "stop before shipping" because a
change is high risk: the shipping line in the minion's prompt says what waits. Write it only when a person asked to see it first, quoting them.

A hunt that tries to break an area gets the short brief in `citadel:break-it`, "The brief".

## A brief that points at a handoff

When a handoff file already holds the eight parts, the create_ticket message is a pointer to it by
full path plus what the file can't know (where it ships, the lane, the load on the box). Don't
repeat the file. The check below reads a handoff the message names.

A minion started on a handoff re-checks its premise first: the sha the handoff names against current
local `main` (`git log <sha>..main -- <paths in play>`, `git log main --grep`), before it builds. When
the premise is false or already shipped, it stops and says so on a card with what it found; it does
not fix something nearby instead. Its start prompt carries this check; the sha in part 4 is what it re-checks from.

## Writing a handoff

A handoff is a brief kept in a file so a fresh minion can begin from it.

- In the shared folder's `handoffs/`, one file per minion, titled `# Handoff: <goal>`.
- Starts with `Checked on main <sha> (<date>).` and ends part 4 with that sha, so a minion can re-check
  what changed since. The eight parts as its sections, in the same order. Part 2 is the pick that started it: `**Pick
  (Josh, 2026-11-19):** "Go on A1"`, plus the original ask it came from.
- Under about 60 lines; link the long material rather than copy it.
- No one deletes a handoff: Citadel files it by itself once the minion started from it closes,
  as a rule into `handoffs/shipped/` (#1371). To tell another minion of its ship, a minion calls
  `relay_when_live` before `hand_off_land` (it wakes nothing; a minion that must wake sets its own
  `wake_when_live`). Neither chore is a reason for `stay_open`, or goes in a brief as an after-ship step.
- Where your prompt says small low-risk bugs start without a card (a scheme setting), send such a bug's
  handoff to your Taskmaster (`message_coordinator`, `need: start`), name it in your reply and leave it
  off the card below. The handoff says how often the bug has really happened, with the query or command
  that counted it, or "can't be counted: <why>". A small-bug fix that finds another real bug with the same
  cause, or in the code it is already changing, fixes it here with its own red test, whether or not anyone has
  hit it, unless its brief rules it out: an exception to your prompt's "the finder sends a handoff". A handoff is
  for one that can't be fixed here: another area, a pipeline or high-risk file, a person's decision, or more
  than about the first fix's size. A bug's handoff lists every place with the same wrong line, found by the
  search in `citadel:bug-fixing` step 5, so one minion fixes them all.
- An idea or research minion ends in one handoff per piece of work it proposes, then the card that
  asks which to start (past four handoffs, a choices page: the Citadel-wide card rule (Asking and picking)).
  Give each handoff's option its `start` (ask_question): a plain pick then starts that minion with no turn. A handoff that needs a sibling's work first names it:
  `after` (the sibling option's label) and `when` (live, or merged), so the server starts the leader and chains the follower; a start carries no build unless it says so.
  Work that needs a PC or server tool lent to the scheme names it in `machines` (`["windows"]`), so its first turn has it (one lent for its owner's turns only comes when the owner picks).
- Turning an audit or report into handoffs, each thing it didn't check, or only estimated about a problem (not
  what a fix or an idea will cost), gets measured or is named to a person, never left in the report (Cara,
  2026-12-31): measuring it is the first Done when step for that item in one handoff, or the card that asks
  which to start names it as left out (no card: your reply does). "Fix when small, else mark left" comes after
  the number: an estimate marked left unmeasured very likely froze a tab for 62 s (#3075).
- A set written together (a chain, an idea minion's pieces): each handoff lists every tool, flag or route it calls, with
  the `rg -n` line that finds it on main or the earlier piece, by number, that adds it. Check each "piece N adds X" both
  ways before the card is posted: X is in piece N's own What to build too, or neither builds it (#2460's missing event;
  `rg -n 'piece [0-9]+ adds' <the set's files>`, then `rg -n` X in piece N). The piece that turns the feature
  on has a Done when line that starts it as a person or Taskmaster would, with no hand-set rows.
  The last piece's Done when has it update the skills and docs the split made stale, each named. A tool one piece built
  for the others gets a kept home; a brief deletes it only when nothing outside the set could use it.
  Then run `handoff-overlap <the set's files> [--leader <your branch or #N>]` from the repo, before the card: it
  prints each repo file two of them name (or one names while the leader's branch still changes it) with no "ships
  second" line between them, and exits 1. It skips rules files (`CLAUDE.md`, `AGENTS.md`, `.claude/rules/`) unless the
  leader changes them: when two handoffs edit one, order them yourself. Fix each line it prints: in the one that ships second, a line naming the
  other handoff (or the file, when only two share it) that says it ships second and rebases on it, or move the edit
  into one handoff. "Start once #N ships" doesn't count: a leader goes on editing after its first ship. A card that
  starts two or more handoffs runs it too, without `--leader`, and its answer adds what it printed (options chained
  with `after` count as ordered, and a pick-one question's aren't compared); the card posts either way, so fix the files before you end the turn. Text alone missed this three times
  (the Minions on Gemini retro: three siblings and their leader all edited one file).
- A picked mock split between pieces: before the card is posted, list each button, card and saved thing on it beside the
  one piece that builds it, and for each thing a person can add, the pieces that edit, delete and undo it, drawn on the
  mock or not. A part with no piece goes into one, or the card names it as left out. A control ships in the piece that
  makes it work, or its brief names the later piece that does.
- A handoff in the set for another scheme's repo, waiting on this scheme's pieces, isn't left as held mail ("pass it on
  once 2–4 are live" fires nothing). Once the pieces are started and have numbers, queue it yourself:
  `relay_when_live` with `to` (that scheme), `after` (the pieces' #N) and the handoff's path; it goes when they're all live.
- A pick that starts everything on your card closes you once nothing is left. With work of your own after it (a release
  you run, results you wait for), pass `stay_open` with why: people read it on the card, and the pick wakes you to carry on.
- A handoff matches the option it is offered as, before the card is posted: a card start passes the file
  unread (ADR 0038). When a pick comes with words or from a choices page and narrows or changes it (fewer
  pieces, another option, a different number), whoever reads it (the Taskmaster or the card's minion) edits
  the file first, Goal and Done when included, and checks its tool claims against the tool's description.

## Idea minions and process-only changes

An idea minion ships nothing: it ends in short handoffs in the shared folder, written with this skill. A process-only change (prompts, skills, tooling, docs) never waits for a feature build: it ships once green and self-reviewed, and its risk label decides whether it needs a go.

A round of fresh-eyes reviews over a scheme or all of them (a new model, a second look) starts from `../whole-scheme-review/SKILL.md`: read it first.

## The shared folder

It is sorted by kind (`handoffs/`, `reports/`, `specs/`, `mockups/`, plus what the scheme's README adds). Read the README before adding files. No caches, build output, raw runs or secrets there.

## Example

```
Goal: the Usage bar shows today's spend for the whole scheme, not just this person.

Cara, 2026-11-18: "the usage bar should be the scheme's total, I don't care about mine alone"

Done when
- The top bar's Usage reads the scheme's total for today (PST), matching the Costs page's row.
- A test pins the total for a scheme with two people's turns.

Already shipped on this: nothing found (git log main --grep=usage, main 4c6376dac, 2026-11-19).
Leave alone: the per-person Costs page.
Existing software: none applies, one query on our own page.
Ruled out: a per-person toggle (Cara, same message: "no toggle"). Tried: nothing yet; searched decisions, none.
Read first: src/costs.ts (the totals), public/topbar.js (the bar), test/costs.test.ts.
Model: Sonnet 5.6 medium: known-shape change, one query and one label (table: small feature).
Expected cost: ~$4 (one small feature's worth).
Ships straight to main.
```

## Briefing a Grunt

A Grunt's brief takes parts 1, 3, 5, 6 and 7; its model and effort go on the Agent call
(`citadel:subagents`), and its done-when is what it hands back and in how many lines. Put the
constraints that matter most first and again at the end.

## The check on new minions

create_ticket, and a person's Start on a handoff, warn when the brief (with any handoff file it
names) has no quoted words from a person, no "Done when", no "Already shipped on this" or no "Leave alone", or says the
writer ruled something out ("ruled out by the Taskmaster", "my ruling"; part 6), or, for a
feature or design, no sign past decisions were searched (part 6: a quoted, dated decision or "searched, none"), or, for a
feature, design, art or research minion, no `Existing software:` line (part 6; a bare label or "none" with no reason
doesn't count). The minion is still created: add the
missing part with message_ticket in the same turn, or say in the brief why there is none. create_ticket
also notes a missing "Expected cost" line; that minion starts anyway, its alarms counted from the usual cost.
create_ticket also warns when the brief names a repo file, function or tool that isn't there, says an open
minion shipped something that no commit on main is, or, where high risk ships by itself, tells the minion to
stop for a go on it with no kind that always asks.
A proof brief (its title or Goal says prove, or its machine needs name a machine) also warns when it
names an open minion without starting after it, when a machine it names doesn't show a capability its
Done when names, and when another open minion names the same machine: tell those two of each other.

## Done lines (features)

A feature minion turns the brief's Done when and the person's words into 3 to 7 "when X, then Y"
lines before it codes, shows them in its first reply, and ticks them in its ready note.
Self-review and fresh-eyes check each line. Bugs, chores and research write none.
