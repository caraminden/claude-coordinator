# 0058: A high-risk change ships by itself while ships and main are healthy

Status: accepted, 2026-12-22. Minion #2848, from the big review #2781. Replaces, for schemes that ship through Citadel, the
rule that a high-risk change waits for a member's go. Which kinds always ask was narrowed on 2026-12-23 by
[0062](0062-only-what-is-hard-to-undo-asks.md), and which schemes keep asking by
[0063](0063-a-ships-own-check-vouches-for-its-tests.md); the rest stands.

## Her words

- Cara, 2026-12-22: "What if it was something like everything autoships unless we are hitting certain thresholds of issues
  with deployments and then autoships are held until the deployment pipeline cleans up and tests are all happy and passing".
  It replaced a four-hour wait: "I dont think we even really need the 4 hour wait."
- What always asks: "Those, plus sign-in and guards" (those: saved data and the ship scripts).
- What a hold stops: "Only high-risk ships". Where it starts: "All that ask on high risk".

## Decision

- `projects.go_from` has a value `auto`, the default for a new scheme. A one-time move (`ShipHolds.switchOver`) takes every
  scheme on `citadel` that is on `high`; the ones that ask on more, on nothing, or merge pull requests keep theirs. It runs ten
  minutes after the release that brings it boots: a deploy that fails its health check is rolled back before then, and older
  code would read `auto` as "no go needed". A member can set it back.
- A high-risk hand-off names its kind (`risk_kind`). Saved data; ship, deploy or restart code (in every scheme, the kit's ship
  scripts and guards by name, and any file in its `tools/pipeline-files.txt`); sign-in; who sees what or whose login a turn runs on; and the tripwire or push guards always
  take a click. So does one that names no kind, and in Citadel one that changes a file under CLAUDE.md's "High risk by file",
  read from main (no list there: it asks). Other schemes' lists name app code, which she did not ask to always wait, so only
  the kind counts there. A proven bug fix still needs no go.
- A hold (`src/ship-hold.ts`) starts when main's tests have been red 30 minutes, a deploy failed or was rolled back, or the
  post-deploy watch confirmed that errors, stalls or failed turns went up. "Confirmed" is the watch's own: its readings name
  a file the deploy touched, or the rise held a second window. "Main's tests" are the workflows the scheme's ship branches
  (`land/...`) run and those its members watch (`ci_watch`); until a ship branch is seen, every workflow counts.
- It ends by itself when no red is left on main, main's newest commit isn't still being tested, and the failed deploy has
  worked. In Citadel the newest deploy has also run clean for 20 minutes. Readings still up a day after the deploy are taken as
  the new normal, and the hold's line gives that time. GitHub unread for 20 minutes counts as held.
- Held ships wait as armed hand-offs and go in the order they came, each through CI on the new main. A fix for the trouble
  passes: the minion CI health, fast mode, the failed deploy or the watch names, or one handed off with `outage: true` when
  the server can't know (an automatic deploy that failed, a rolled-back app). So does a person's **Ship now**.
- A scheme with no passing test run on main on record keeps asking until it has one, and is never put on hold. (Superseded 2026-12-23
  by [0063](0063-a-ships-own-check-vouches-for-its-tests.md) where each ship runs the full tests itself.)

## What the numbers said

Replayed over Nov 22 to Dec 21, Citadel would have been on hold 5 times, 30 hours in all (4% of the month; one red main on
Nov 24 was 28 of them), Peek Auras 11 times, 28 hours (4%), Theory of Crafting once, 1 hour. Counting every alert of the
post-deploy watch, not only the confirmed ones, would have made it 23 holds and 10% in Citadel, so only confirmed ones count.

## Known limits

- A ship already in land.sh's line when a hold starts carries on.
- Code from before this change reads `auto` as "no go needed". Before reverting it, set the schemes back:
  `UPDATE projects SET go_from = 'high' WHERE go_from = 'auto'`.
