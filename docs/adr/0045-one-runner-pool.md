# 0045: One runner pool: Citadel places every CI job on a machine with room

Status: accepted, 2026-11-27 (#2264's card); built as Plot 11 (P0 to P7, #2266 to #2426), every scheme on it since
10:46 AM PST 2026-11-29. Spec: `specs/one-runner-pool.md` in the shared folder. Replaces ADR 0044's desktop half.

## Their words

- Cara, 2026-11-27, ~9:05 PM PST: "we need to like totally rework our concept of runners I think? why are there
  special Peek auras runners? we should just have "runners" and be able to have citadel choose how to allocate jobs
  intelligently based on which schemes that machine is set up to support, right?" and "we need to fix this and other
  future issues related to weird rules around runners".
- Cara, 2026-11-27, ~9:10 PM PST, the no-starving rule: "if a machine doesnt have room, we can wait and load balance,
  not run the job starved".
- Cara, 2026-11-27, her four picks on #2264's card:
  1. Shape: "One-job runners, on demand".
  2. Who goes first: "Citadel's ships first", adding "But dont make other schemes or even non-ships wait too long, let
     them take turns, just prio ships and citadel. And remember that the full test suite runs mostly in github now".
  3. No PC available: "Public repos go to GitHub", adding "perigee can be a fallback for private repos, just need to
     load balance and make sure we dont overload it".
  4. Her own use of the PC: "Also step back when you're busy".
- Cara, 2026-12-01, relayed by Peek Auras' Taskmaster after Peek's split test shards waited 19 min behind fresh runs
  (#2579): "Maybe we just need to give priority to jobs that are split such that we dont have them unnecessarily wait
  with only half dont which is useless on its own?"

## Decision

- **A runner lives for one job.** Citadel reads every scheme's queued CI jobs (`src/ci-ships.ts`, ShipWatch) and puts
  them in one line (`src/runner-pool.ts`): Citadel's ships, then other schemes' ships, then the rest, the schemes taking
  turns. Within each of those steps, the jobs of a run that already has a started or finished job go first, the oldest
  run first (#2579): an order, so no room is held for them. The scheduler's line (ADR 0046) orders CI jobs the same. It starts a one-job runner (`src/runner-slots.ts`, the runner agent's SlotWatch, `tools/ci-runner/runner-slot.*`)
  for a job only on a machine that lends that scheme CI, has its OS, isn't paused or its owner busy (`src/owner-busy.ts`),
  and has room for the job's size under the owner's limit. A job with no room **waits**; nothing is throttled to make
  room. With no machine for it, a public repo's job goes to GitHub's runners and a private one's to perigee
  (`src/runner-fallback.ts`).
- **The owner's limit is the one cap.** A machine's CI role keeps its CPU threads (the CI card's "CPU threads"); the
  runners cap is gone, and a boot drops it from saved roles (`retiredRunnerRows`, `src/db/machines.ts`).
  Beside it, "Keep for me" (#2544, `specs/ci-sizing-from-profiles.md` section 5, started by Cara 2026-11-30) is no
  second cap on CI: it is threads of the PC its owner keeps, so the share new jobs start under is that much lower.

## What this retired (P7, #2426)

Each was a rule around standing runners; each is deleted with its code, settings and tests:

- Standing runner services per scheme per PC, registered when a workflow asked (`src/ci-auto.ts`, the add-runner and
  remove-runner scripts), the per-scheme pool switch (`ci_pool:`) and the parked old runners (`src/runner-park.ts`).
- `ci_runners` add and remove, its 4-runner limit and roles (land, side, long, check): the tool only lists.
- The runner cap (`src/runner-cap.ts`, settings `runner-cap`, `runner-cap-main`).
- The heavy-job label handout (`src/heavy-place.ts` keeps only heavy jobs' sizes and Windows test runs' room asks).
- Runners asleep and awake, wake by label, the 2-minute plan timeout (the balancer's runner half, the agent's
  RunnerWake, `keep-runners.ps1`).
- The 75% CPU cap and `caps.json`, the ship squeeze and the agents' per-PC ship lists, the Linux CPU quota, nice and the
  post-boot service starter. The agent deletes `caps.json`, `asleep.json`, `slept.json`, `ships.json` and the retired
  scripts from its folder on its next update.
- The "runner offline" and "asleep" CI health states: the line gives each waiting job its reason, and
  `wake_when_runners_back` wakes a minion once a machine can take its scheme's jobs again.

## ADR 0044

ADR 0044 is replaced whole. Its working half, the CI hold cancelling optional Citadel runs on machines while ships
wait and starting them again later, is gone: a job on a machine waits in the pool's line instead, and nothing running
is stopped for a ship. Its other half only let runs on GitHub's own runners through, so it had nothing left to do. On
#2426's card, Cara, 2026-11-29: "Delete the whole hold". That removed `src/ci-hold.ts`, `src/ci-hold-file.ts`,
`tools/ci-hold-ask.ts` and the workflows' "ask Citadel" step, `POST /api/ci-hold`, the CI page's "One job at a time" row,
heavy-ci's hand-over to Citadel's queue, the minion list's held-run line, and the ship scripts' `ci_busy` and `hold-off`
gates. The early next train and a ship's own check go as they did with `hold-off` set.

## Left alone

tests.yml's concurrency groups, Citadel's 20-shard ship run on GitHub's runners (ADR 0043), and the minion-worker half
of `src/machine-balancer.ts` (deleted 2026-12-21 with the balancer: ADR 0046).
