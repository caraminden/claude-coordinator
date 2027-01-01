---
name: self-review
description: >
  Before shipping your own branch: a Grunt reviews the diff against main, real findings get fixed,
  and the change gets a risk label (low / medium / high) that decides whether it ships by itself.
  Also for "how risky is this".
---

Faster review for the people who ship changes, not another gate: they wave low through and look
properly at high. Decisions behind it: Citadel #107 and #122 (Cara, 2026-10-29).

The repo's CLAUDE.md, "Project facts", names what this skill needs per repo: the front end,
the files that are high risk by file, and how a change ships.

**The scheme's switches.** A turn's "Kit reviewers" line, when it has one, names the parts of this
skill the scheme switched off on its Reviewers and critics page, and files of its additions. No
line: everything is on, as written here.

- **Pre-ship review off:** skip 2 and 4 and give no label. Fix what you find yourself, then ship as
  the line says: a ship card, and ship only on its go (`hand_off_land` with no risk, naming the go).
  The fix route in 5 needs the review, so it doesn't apply.
  When the line names another entry that gives the label instead, run that one in 2's place, label
  from its verdict, and ship with that label as usual.
- **A lens off:** write `Lenses: by the diff, except <names>` in the reviewer's brief.
- **Finding checker off:** skip it on deep reviews.
- **Fresh eyes off:** no `citadel:fresh-eyes` Grunt (`references/review-extras.md`, "Fresh eyes"). It is its own switch: with the pre-ship review off and fresh eyes on, a medium feature still gets it.
- **Verifier on** (the line says "switched on: Verifier"; it is off otherwise), or the brief or a person asks for it on this change: open `references/review-extras.md`, "Verifier".
- **Additions** (the scheme's own lines, people's verdicts, and the lessons its finding checker
  taught the reviewer): add `Also read <file>, this scheme's additions to the review` to the brief.

## Facts at load

These ran when the skill loaded; don't fetch them again unless they say UNCOMMITTED, say a piece is
missing, show the stat or file list cut (more than about 40 files), name a base other than the one you build on (a feeder's base is `build/<n>`; run `${CLAUDE_SKILL_DIR}/scripts/arrive.sh build/<n>`), or you commit or change files after this point (then re-run the section 1 commands).

!`${CLAUDE_SKILL_DIR}/scripts/arrive.sh`

## 1. Size the diff

Commit first (the facts above already cover it when nothing says UNCOMMITTED), then
`git diff --stat main...HEAD` (three dots: only what this branch changed) when you need it again.
A branch started on a sibling's unshipped branch: unless its brief says it waited for that base's review, read what the base gained since you branched (`git log -p HEAD..<base>`) first.
Before your final test run, rebase onto your base once (the one "take a newer base at the end" step): then the tests you ran saw the files other ships added, which is what the ship's CI sees. A repo with `tools/size-room.ts` (Citadel's): run `node tools/size-room.ts` then too; it says whether each file you grow still fits its size limit after main and the ships in line, which the hand-off checks before the line.
A ship that is all a command's output (a reformat, a regenerated baseline or generated files, and nothing else) goes with the trailers `Regenerate: <command>` and `Regenerate-files: <patterns>` on one of its commits: tools/land.sh then makes those files again on the newest main instead of refusing on their conflicts, and the ship holds the line, first and alone (behind only ships a person placed), until it ships (#1827). A feature that also moves a baseline doesn't declare: it would jump the line. Ships by pull request ignore the trailers.

Every ship is reviewed, whatever its size or risk (Josh, 2026-11-25: "It's ok for no human to review, but we
should ALWAYS have at least minion reviews"): the hand-off refuses one with no reviewer Grunt since your last ship, and one with over 50 lines changed since that Grunt began (3, "Re-read").
Run that Grunt in the foreground (no `run_in_background`): one in the background or resumed counts only once it has read the change and its report, `Risk:` line included, is back.

- **Deep** when the change is high in 4, takes the fix route in 5 whatever its size, or the diff is over about 300 lines.
- **Light** for everything else.

**Reviews per change:** one, unless the repo's Project facts has a `Reviews per change: two` line. With it, every
review you aren't sending to Opus (a high-risk change, a build's final review), light or deep, is two in place of 2's one:

- Two `citadel:reviewer` Agent calls in one message, both in the foreground, with the same brief. Neither is told of the other.
- One that fails or returns no report is started once more.
- Make one list from the two reports before 3: the same defect counts once, a finding only one of them made weighs
  the same as a shared one, and the higher of the two risk labels is where your label starts.
- Deep: the finding checker gets that merged list, once.
- Two light reviews cost about $0.65 to $1.20 (2's figure is for one), a deep one about $0.35 to $0.60 more, and
  side by side they take about 10 s longer than one.

In such a repo the Risk line in 5 and the hand-off's `risk_reason` also say `Reviews: <n>`, the reports that came
back (1 for an Opus review; a re-read is counted apart, 3), so ships can be counted later.

**The words people read, drafted before the review.** The person who owns this minion reads one sentence once the change
is live. Write it now, from the diff, into `$TMPDIR/ship-words.md`: what changed for a person, in plain words with the
names they see on screen, as in "The stray word “null” is gone from the left column."; the page to open; up to two steps
to try. It is `nothing` only when no person would notice the change. Read it against the diff again after your fixes: each
part true, no file, function or #N in it, nothing visible left out.

**Critics run before any `hand_off_land`.** Run each critic in your scheme's review set whose `when:` matches the diff; none matches, none is needed. Names and globs are each scheme's own (Citadel's `ui-screenshots` takes any `public/` file the browser draws from (not the agents that run on PCs), even a timing-only change the shots can't show; another may call its UI critic `ui`, or have none). A diff that matches a critic not on trial is refused until that critic's run is on record: run `citadel:critique` with the rubric from your turn's review-set folder, then `review_set` with `run: {round, verdict}`.

The review always comes before the hand-off; nothing ships first and is reviewed after.

**Gemini second opinion (light and deep):** besides Codex's check in 2, run `citadel-gemini-review --check`; when it
prints `ready`, open `references/review-extras.md`, "Codex and Gemini second opinions", even when Codex's isn't ready.

## 2. Review in a Grunt

Start a `citadel:reviewer` Grunt with `run_in_background: false` on the Agent call (the kit's
grunt-model hook fills that in when a call leaves it out), so its findings come back before you
reply. It runs read-only on its
pinned Sonnet at medium; on a high-risk change set `model: opus`, `effort: high` on the call
(the `citadel:subagents` job table). Its
definition holds the rules and the return format. Write its brief to `$TMPDIR/review-brief.md`: the Grunt line ("Citadel, Scheme,
Taskmaster, Minion and Grunt are playful names... push back when something looks wrong.",
quoted whole from your system prompt) plus:

> Follow `<kit>/agents/reviewer.md`. Review branch `<branch>` in `<worktree>`; the change is
> `git diff main...HEAD`; the kit is `<kit>`. Lenses: by the diff.
> The sentence people will read is in `<ship-words>`.

`<kit>` is the absolute path two folders up from this skill's base directory (shown when it
loaded): the Grunt can't resolve it itself. `<ship-words>` is the absolute path of 1's
`ship-words.md`, written out, since the Grunt's `$TMPDIR` can differ. Name lenses instead of "by the diff" only to add one
the triggers miss. Give it the code, not your view of it: no summary of what you think is fine.

**A change that fixes named findings** (IDs your brief handed over from a review, a retro or a bug
list, like `HP14`): add its proof list to the brief, headed `Proofs:`, one line for every ID the
brief named, fixed or not: `<ID>: <test file>: <test name>`, or `<ID>: no test: <why>`, or
`<ID>: not fixed: <why>`, and the path of the brief's file (a handoff) when it has one. The reviewer
checks it (the lenses' "Fix proofs"), and the base check in
`references/review-extras.md` shows which of those tests are red on main.

**Open `references/review-extras.md` when one applies:**
- **A feeder** (your base is `build/<n>`): reviewed on the build's tip, with two more brief lines.
- **Codex second opinion (light and deep):** run `citadel-codex-review --check` on every light or deep review; open it when that prints `ready`.
- **Tests against the base (light and deep):** when the diff adds or changes tests.
- **Fresh eyes:** any feature (the minion's `type`, or the kind the brief names), even with the pre-ship review off: the reference says which are small enough to skip.


**Deep only:** start a `citadel:finding-checker` Grunt, again with `run_in_background: false` (its pinned Opus at medium, on a
high-risk change too), briefed with the Grunt line, the same branch
and worktree, and the numbered Must and Should findings, without the reviewer's reasoning (and
without the lessons: it judges from the code alone). It returns `N: CONFIRMED|REFUTED: <evidence>`,
each REFUTED line with a kind and a why. Drop what it refutes, and record the refutes in the same
message: `review_set` with slug `pre-ship-review` and `refuted`, one `{kind, why}` each. Read
`review_set` slug `pre-ship-review` first: it lists the kinds this scheme is counting, and a refute
that is the same mistake as one of them takes its words. A kind refuted in three minions'
reviews becomes a lesson in the scheme's additions file for later reviews. A refute you think the checker got wrong
(you fix the finding anyway) isn't recorded.

A light review costs about 47k Grunt tokens and a minute (about $0.35); deep is about $1 to $1.50.
Don't re-review after fixes unless a fix grew past a few lines of high-row code.

## 3. Fix what's real

Fix Must-fix and in-scope Should-fix findings, add the test a finding asks for, re-run the tests
(the files you touched, plus the repo's affected-tests command if its Project facts name one) and commit.
Those quick checks stay on the repo's local test command; a step of minutes (a workspace or release
build, a many-copy burn-in) goes through `citadel-cloud run -- <command>` when your turn note names it, and a whole
suite only where ships run no CI. When the repo
has the kit's type check (`tools/typecheck.ts`), run `node tools/typecheck.ts` before every hand-off: a raised count is
fixed with real types, not found by a red ship. Its baseline conflicted in a rebase? `--update`, then `git add` it. You own the call: a finding you judge wrong or out of scope goes in the "not fixed"
list with a reason, not silently away. Comments from a person, a GitHub review or Codex go
through "Receiving review" in `references/lenses.md` part 2. On a UI change, also check your own
desktop and phone screenshots for what the Grunt can't see: equal top and bottom padding,
nothing clipped or scrolling sideways, phone tap targets `--citadel-control-h` tall.
`node <kit>/skills/critique/scripts/ui-measure.mjs <url> --shots <dir>` takes both shots and
measures those for you (its `--help` says how), with or without a rubric. To check behaviour
(click, type, see what appears), use the page driver Project facts' check commands name, when there
is one, rather than writing a browser script. When the
change draws data (names, counts, lists), take those screenshots again with worst-case data in
a dev copy (`citadel:contraption-ui`, `references/worst-case-data.md`) and fix what it breaks; a
new page, view or flow also gets that skill's dogfood pass (`references/dogfood.md`).

**Re-read (every repo):** over 50 lines changed since the last review began, and a reviewer new to the change reads
them (Cara, 2026-12-27: "we should use new agents with different context to judge a minions work"). Section 2's last
line, its exception for high-row code included, holds up to there. The server counts from the commit the branch was at when that review began to
read, so commit before every review. Lines added and removed both count, tests too; lockfiles, files marked
`linguist-generated` and what your base brought in don't. Commit your fixes, then:

1. Start one `citadel:reviewer` Grunt in the foreground, in a two-review repo too, on the model 2 gives the change. A
   new one: an earlier one resumed doesn't count. Its `description` starts `Re-read`. On a Codex or Gemini turn, run
   `citadel-codex-review` or `citadel-gemini-review` with the brief of step 2.
2. Its brief is 2's, with the change given as `git diff <the commit the last review read> HEAD`. After a rebase that diff
   holds main's lines too: hand off, and the refusal names the diff without them.
3. Fix what's real. Up to 50 lines of that ship without another (high-row code as in 2); more take another re-read.

The Risk line and `risk_reason` then say `Re-reads: <n>`, beside `Reviews: <n>` where the repo has one.

When the turn's "Review set:" line names rubrics, run `citadel:critique` for each one whose `when:` matches
this diff, after the reviewer's fixes. Its blockers are findings like the reviewer's: fixed, or in
"Not fixed" with a reason; a `gate: blocks-ready` rubric holds the change until it passes or a
person decides (Citadel holds it too: `hand_off_land` refuses while its last recorded run is a fail, and refuses any matching critic not on trial with no run on record).
Record each round with `review_set` (slug, `run: {round, verdict}`), and the reviewer's and the
finding checker's too, as slugs `pre-ship-review` and `finding-checker`. The critic doesn't set the label: you do, in 4.

When Project facts names a **Real-hardware ledger**, everything this change does that wasn't
seen working on real hardware gets an entry there, committed with the change, as the ledger's
header says. The reply and the PR's "not verified" name those entry numbers, where a bare "not
run in-game" or "not run on a real machine" would leave the debt unseen.

What only a person can try (their PC, a game, a phone) goes to them as a card, never as steps typed in
the reply: two steps or more is one `ask_steps` card (each step with what to do and what they should
see, `unblocks` naming the minions that wait on it), a single step an `ask_question` card.

## 4. Label the risk

You set the label, not the Grunt; take the highest row that matches what the final diff does.
Judge data changes by what they do: editing the file that holds the queries is not high by
itself. The files Project facts lists as high risk by file (auth, deploy and restart code, guards)
stay high whatever the edit, since a slip there can stop the service or open it up.
One exception: the section 1 facts print `SHIP SCRIPT SYNC` when the diff's only touch of `tools/land.sh` or
`tools/land.local.sh` leaves it byte-identical to the kit's template (`scheme-setup/templates/`): that sync is medium.
`SHIP SCRIPT EDIT`, or any other high-by-file file in the diff, stays high.
A second exception: a high-by-file file the section 1 facts list as `TYPES ONLY` (the repo's `tools/types-only.ts` found
its code the same once types and comments are stripped) takes its risk from what the change does. Text-pinning tests
still run on it: a types-only edit can still break a test that pins a line.

| Risk | When the change |
|---|---|
| high | rewrites, moves or drops existing data or schema (a migration that changes rows or columns already there); changes a file Project facts lists as high risk by file; or deletes data with no person asking (cleanups, pruning, retention), in bulk, or across other people's data (a whole scheme or minion) |
| medium | adds a table, or a nullable or defaulted column, leaving existing rows as they are; changes queries; adds a delete a person triggers for one record of their own; other server, engine or tool logic; agent instructions (`CLAUDE.md`, `.claude/`, the kit); anything not in another row |
| low | front end only (as Project facts names it), docs (`docs/`, `README.md`), tests |

**Done when, line by line** (#2401: #2355 shipped half its Done when as "Not done" and ended on "Needs from you:
nothing"). At the label, list each Done when line of your brief (and the handoff it names) as met or not met. A line
not met ends one of two ways: a handoff (`citadel:briefing`) plus an `ask_question` card offering it as a start
option, or a person's quoted OK to drop it. Write it in the ship's risk_reason as `Not done: <line> <the card's link>`
(`hand_off_land` refuses a "Not done" with no card link). It never ends in "Needs from you: nothing".
**A piece that parks, drops or reshapes its promise** (a lock parked, a pick changed, with or without a "Not done"):
before the hand-off it has rewritten each open or sealed later piece's handoff (Done when and inputs), messaged each
open one, and posted the asker one card (the "Not done" card when there is one): build the rest as rewritten, or seal
them until the core is proven.

Beside the label, set two words for the people who ship changes, taking the Grunt's as a start:
**Door** is one-way when reverting the commit can't undo it (rows rewritten or deleted, a
message sent, something published or pushed to another repo), two-way otherwise. **Blast
radius** is a word or two for how far a slip reaches (`page`, `route`, `server`, `scheme`,
`every scheme` for the kit).

## 5. Report and ship

- **The go threshold:** the Shipping line in your prompt says which labels wait for a person's go
  (with no Shipping line: high only; "No change waits": none). Below it, the label ships by itself;
  at or above it, it takes the High route (`references/ship.md`), whatever the label, unless the line says the
  merge's own Approve is the go: then open the pull request and merge it, with no card. One way
  out: a bug fix that passes the fix route (`references/ship.md`) ships with no go.
- **High risk that ships by itself:** where the Shipping line says so, hand a high-risk change off with no card and
  `risk_kind`, what makes it high: `data` (deletes or overwrites saved data for good with nobody pressing it), `ship` (the ship,
  deploy or restart code of Citadel or the scheme), `signin`, `access` (who sees what, or whose login a turn runs on),
  `guards` (loosens a safety check, allowing more included: the tripwire, the push guards or the scheme's own) or `other`. Every kind but
  `other` takes the High route; when two fit, name the one that isn't `other`. These are `other` (Cara, 2026-12-23, "Only
  what's hard to undo"): a delete or rewrite that Undo, a kept copy or a put-back restores or that a person presses for
  themselves, and a safety check that only gets stricter. So is an app restarting itself on people's PCs (our reading; her pick didn't name it). The server still
  asks about an `other` one, and says why, when it changes how changes ship (`tools/land.sh`, `land.local.sh`,
  `land/`, `deploy.sh`, `guard.sh`, `.githooks/`, `tools/pipeline-files.txt`'s entries), when nothing vouches for main's tests (no passing
  test run on main on record, and its ships don't run the full check) or the branch changes that check, and, in a scheme on Citadel's own code, when it
  changes a file on main's "High risk by file" list (the tripwire's among them, stricter or not). The answer may be that ships are on hold:
  end your turn, the server ships it after. Never raise or lower a label to change who is asked.
- **The fix route:** at or above the threshold, a bug fix with a recorded red-then-green test, a clean
  deep review, no data or auth change and a plain revert can ship with no go. When your minion's
  `type` is bug, open `references/ship.md`, "The fix route", for the four conditions and `fix_proof`.
- **The words:** the hand-off carries section 1's sentence as `words`, `words_page` and `words_try`; a pull request's go
  in with `log_learned`, before you open it. Missing words don't stop a ship, but people are then told nothing of it.
- **Below the threshold:** carry on with how a change ships, as the Shipping line says (with none,
  the scheme instructions; with neither, open the PR and stop there). The ready note leads
  with the label in a few words, within its 60 characters (`risk medium: runner retries`), and
  the final reply has one line:
  `Risk: medium: <reason>. Door: two-way · Blast radius: server. Not fixed: <finding: why>` (`Reviews: <n>` before
  "Not fixed" where section 1 says so; or
  `Not fixed: nothing`), and a critic's result line under it when one ran
  (`ui-screenshots critic: pass (round 1)`) and the base check's
  (`Base check: 2 red, 1 passes on base (refactor's safety net), 0 skipped`). Every claim in it and in the reply meets "Evidence before claims" in
  `references/lenses.md` part 2. A PR's description carries the same Door and Blast radius.
- **Fresh eyes (features), a common line, High route included:** one line under the Risk line: `Fresh eyes: <n> found, <n> fixed` with each unfixed one in "Not fixed", and the ready note says it ran. A feature that skipped it says why in the line: `Fresh eyes: skipped, small (2 files, 90 lines)`.
- **Proofs (a change that fixes named findings):** under the Risk line, `Proofs: <n> of <m> red on main`,
  then the brief's list as the review left it, each test marked with its base-check result. A test the
  base check didn't show red (`PASSES ON BASE`, `can't compile`, `skipped`, or one main already has, which it never runs)
  counts as `no test`, with its why, unless you ran it red on main yourself as `references/ship.md`'s
  "A test proves it" does. The ready
  note carries the count (`risk medium: tab fixes, proofs 9/13`).
- **Verifier, when it ran:** `Verifier: <n> found, <n> fixed, <n> wrong` under the Risk line; each wrong one with its reason goes in "Not fixed".
- **Done lines (features):** when your first reply showed done lines, tick each in the ready note (`done 5/5`); any not met goes as section 4's "Done when, line by line" says.
- **Both:** under that line, `Process: <the skill, agent, doc or tool that sent this change the
  wrong way, and how>` or `Process: none`. Anything
  but none goes to the scheme's retro log (the answer-check hook writes it), where the process digest batches it.
- **At or above the threshold (High), unless the fix route holds:** stop before shipping. The card
  (with the hand-off prepared on it) and the steps are in `references/ship.md`, "The High route". Ship only on a go.

## UI findings

When the diff touches a front end, open `references/ui-checks.md`: the UI checks for every front
end and the web front-end findings, each break a Should-fix finding.
