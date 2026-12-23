# 0062: Only what's hard to undo waits for a person

Status: accepted, 2026-12-23. Minion #2906. Replaces "What always asks" in
[0058](0058-high-risk-ships-by-itself-while-healthy.md) (Cara, 2026-12-22: "Those, plus sign-in and guards"), in every
scheme whose `go_from` is `auto`.

Cara, 2026-12-23: "I feel like I am still having to manually ship a lot of stuff, didn't we change that to be mostly
automatic?" Asked which finished changes should still wait for a press, she picked "Only what's hard to undo": "Asks for:
deleting data for good, ship and deploy scripts, sign-in and whose login is used, and loosening a safety check. Ships by
itself: deletes you can undo or press yourself, and checks that only get stricter."

## Decision

- Still asks: a delete or overwrite of saved data with no way back and nobody pressing it (`data`); the ship, deploy or
  restart code of Citadel or a scheme (`ship`); sign-in (`signin`); whose login a turn runs on, and who sees what, which the
  card didn't name as going (`access`); loosening a safety check, allowing more included: the tripwire, the push guards, or a
  scheme's own such as Peek Auras' `tools/compliance-check.sh` (`guards`).
- Ships by itself, as `other`: a delete or rewrite that Undo, a kept copy or a put-back restores, or that a person
  presses for themselves; a safety check that only gets stricter; an app restarting itself on people's PCs. Her card didn't
  name that last one: it is the Taskmaster's reading of "ship and deploy scripts" (2026-12-23), as an app's own restart isn't ship code.
- The server's checks by file (`asksAnyway`) are unchanged. It can't tell a stricter edit of the tripwire or the push
  guards from a looser one, so a change to those files still asks.

## What the numbers said

Of the 18 ship cards posted from Dec 22, 11:30 AM to Dec 23, 10 AM PST, 7 would still ask: Citadel #1458 and #2896, Peek
Auras #1467, #1489 and #1506, Mandate #263, TripPresenter #145.
