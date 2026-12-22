# Kit files sync themselves

Status: accepted, 2026-11-19; syncs ship without a card since 2026-12-22 (#2833) (#1100, option C of #601's spec on top of option A; evidence in the shared folder's
`reports/scheme-onboarding-review-2026-11.md`, section 3).

Every scheme copies four of the kit's scheme-setup templates: `land.sh` byte for byte, and `guard.sh`, `pre-push` and
`ponytail.md` adapted to the scheme (its protected branch names, ponytail's `paths:` and "In this repo" section, a PR
scheme's wording). Until now a template change made deploy.sh ask the Taskmaster for one sync minion per drifted scheme:
42 minions and about $104 between 2026-11-06 and 2026-11-19. Josh picked "Kit files sync themselves" on #1097's card
(2026-11-19).

## Decision

The server makes the syncs itself (`src/kit-sync.ts`), with no minion turns:

- **When.** On boot and every 10 minutes it compares the four templates at the live checkout's HEAD with the set the last
  round started from (a kit-only deploy may not restart the server). A change starts a round; a newer change supersedes
  an open round (its cards settle, its branches go), but never while one of its ships runs.
- **A 3-way merge, not a copy.** The base is the kit version the scheme's copy came from: the `Kit-Sync: <kit commit>`
  trailer on the newest commit touching the file (every sync writes one), else the past template version equal to the
  copy, else the closest by lines (a tie goes to the older one, so an unplaceable kit change shows as a conflict). A merge
  that gives back the scheme's file is nothing to do, so no skip list is needed; a conflict makes no branch for that
  scheme and leaves held mail for its Taskmaster. Schemes with no `tools/land.sh` (they ship by pull request) are listed
  in the round's line in Citadel's chat only.
- **The check.** In a worktree of its own (`projects/<n>/kit-sync`, branch `kit-sync/<kit short>`, not `land/…`, which
  land.sh uses for CI scratch): `bash -n tools/land.sh`, `tools/guard.sh --self-test` when guard.sh changed, then the
  scheme's `SMOKE_CMD`, else its `CHECK`, as a host job. The quick check, not the full one: land.sh runs CHECK and CI
  again on the ship, and FuckSpamTexts' CHECK is a full gradle build. A red check leaves held mail with the tail for that
  scheme's Taskmaster.
- **They ship by themselves, on a standing go** (#2833). Cara, 2026-12-22, right after answering "Ship it" on a kit sync
  card: "Can we just auto ship the kit syncs? im never going to say no". Once a round's checks ended, each green scheme
  ships through its own `tools/land.sh`, one after another, pushed as the person who gave that go (their GitHub link, as a
  minion's land is, #911). `STANDING_GO` in `src/kit-sync.ts` is the one place that names them. Citadel's Taskmaster chat
  gets one line per round: which schemes ship, and which don't and why. This replaces Josh's pick of 2026-11-19, "One go on
  Citadel's side"; the rest of that answer holds: "If you can, do it on citadels side, but if you cant (like genesis tree)
  then send a message to the taskmaster".
- **When that login doesn't work** (unlinked, refused by GitHub, the account off), nothing is pushed as anyone else:
  Citadel's Taskmaster chat is told, and one ship card there asks, pushed as whoever answers. It is asked again before each
  ship, so a link that breaks mid-round puts what is left on that card, and one that works again settles the card and ships.
- **Where that login can't push** (Genesis Tree pushes to awlego's repo, Genesis Tree #15), checked first with GitHub's
  `permissions.push`: that scheme's Taskmaster gets held mail and the scheme gets a ship card of its own, which any of
  its members answers, pushed as them.
- **A failed ship is fixed, not retried** (#2824). Cara, 2026-12-22, on Theory of Crafting's retry card: "Why are we still
  trying this? we need to fix the core issue whatever it is". A failed check is run again on the scheme's main as it is
  now; for a CI red (`src/kit-sync-ci.ts`) that is one re-run of the failed jobs, for a flake, then the same workflow on
  main. A green run from before the red proves nothing: that scheme's tests fetch Citadel's live UI kit. Main red the
  same way: its Taskmaster is woken to fix main, and the sync ships once main moves and passes. Main green: it is woken to
  fix the sync's branch, and the sync ships once that branch moves; a main that moved and passes gets one ship first, in
  case it holds the fix. All ship on the go already given, at most 3 times,
  with at most 6 CI checks of main (12 local ones); past that a person gets a card. A card recommends Try again only
  when something changed or the cause passes by itself (room on the runners, GitHub down).
- deploy.sh's drift step says the server syncs and ships them by itself, and asks for no minions.

## Not done

Schemes reading the kit's copy live (#601 rejected it), opening PRs for PR schemes, and syncing Project facts or agent
model lines.
