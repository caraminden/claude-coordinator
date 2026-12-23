# 0050: Every PC's CI is placed by its jobs' measured profiles; the old sizing rules are gone

Status: accepted, 2026-12-05 (#2672, the second ship of Z3 in `specs/ci-sizing-from-profiles.md` in the shared folder).
The model shipped switched off per PC in #2543 (Z3's first ship), with its parts in #2542 (profiles), #2544 (memory and
"Keep for me") and #2671 (Z5, the over-count fixes). This ADR records the model and the rules it replaced. Narrows ADR
0046's "one room rule" for CI on a PC: used room there is no longer the larger of what is booked and what is measured.

## Their words

- Cara, 2026-11-27 (kept from Plot 11): "if a machine doesnt have room, we can wait and load balance, not run the job
  starved".
- Cara, 2026-11-30: "It seems like we just need to redesign how the scheduler works so we are ACTUALLY using my
  computers?"
- Cara, 2026-11-30, her pick, quoting the Z3 handoff: "Then, in a second ship: rules 2, 3, 5, 6, 10, 11 and 16 ...
  deleted with their tests rewritten, not skipped; an ADR in docs/adr/ records the model with Cara's words."
- Cara, 2026-12-01: "Should I turn it on everywhere? should it just be the default now?"
- Both PCs have been switched on since Dec 2 (her "Ticked it", 2026-12-02).

## Decision

- **Every PC lending CI is placed by the model, with no switch.** `fits()` (`src/job-profile.ts`) alone decides a CI
  job's CPU room on a PC, in the pool (`src/pool-place.ts` place()) and the scheduler (`src/scheduler.ts`, `Place.fit`).
  The "Start CI jobs by their measured profiles (new)" tick box and `Manners.profile` are gone. A saved
  `machine_manners:<id>` row may still have a `profile` key, which nothing reads.
- **A job kind's profile** is its last runs' traces: one step per 30 s, each the most threads its runner read in that
  step. They are kept in `pool_jobs.trace`. A Windows trace is multiplied by its PC's correction. Its **steady level**
  is the mean of its runs' means. Since this ship that level, rounded up to a tenth, is the kind's size wherever a size
  is still shown or booked on a PC (`sizeOfKind`). A kind never traced uses its spec size from its labels.
- **The steady line.** The PC's own use (the whole PC less what its CI runners read now), plus what is left of each
  running job's level, plus the new job's level, stays within the PC's share: 80% of its threads, or 70% while its
  owner is busy. The owner's CI limit caps the jobs' whole-run levels.
- **The burst line.** Draw each job's next 8 minutes from its own runs 200 times. At most 1 draw in 20 may take the PC
  past 90% of its threads. The top tenth of the PC is never planned into.
- **The owner's floor.** Their own use is measured first and CI gets what is left. "Keep for me" (N threads) lowers
  both lines by N. Memory: the PC's own memory plus every job's peak stays under all of it less the larger of 4 GB and a
  tenth. Since #2905 a Linux runner's memory counts what its processes share once (Pss); older readings over 25 GB count at
  0.65 (`PROFILE.oldLinuxMem`). Since #2907 a runner GitHub may hand several waiting jobs counts the biggest memory among
  them (the next runner the next biggest), whichever job its threads come from. Pause, the busy share and "short memory
  starts nothing" stay as they were.
- **The model checks itself.** Each PC counts the minutes CI put it over 90% (its own use alone would not have)
  against the minutes CI ran. Above 2% over a day, that PC's allowed chance halves, at most four times, and steps
  back a day at a time once it is under. The step is kept in `pool_self_check`.
- **Test VMs are never on the model.** A test-box VM (`vm`, `session`, or with a `host`) keeps the books-or-measure
  room, and books each job at the old rules' size (`learnedSize`, `Needs.books`), as before. A desktop or perf job, which
  the model never judges, is sized that way wherever it runs. The jobs running in its VMs count on the host PC like its own (`guestsOf`): their steady levels count ahead,
  and the VM's reading counts as CI's use up to those levels.

## The rules deleted (spec section 3)

- **2 and 3** (a kind's size is the 90th percentile of its last runs, and peaks older than a week drop out) are gone
  for CI on a PC: the profile's steady level sizes it. They stay where the model doesn't judge (`learnedSize`): a
  test-box VM's bookings, desktop and perf jobs, the scheduler's turns, builds and GPU jobs (no traces, spec section 8),
  and the size and threads a kind with no trace yet shows. `countedRuns` stays for those and for a kind's memory figure.
- **5** (a Windows job never counts under 4 threads) is gone on a PC: the Windows correction does its job. It stays
  inside `learnedSize`, for the places above.
- **6** (used room is the larger of the books and the measure), **10** (a job that has waited counts a little of the PC's own use as free)
  and **11** (whole-thread rounding) are no longer read on a PC. They stay where the model doesn't place: a test-box
  VM's CI, and the scheduler's turns, builds and GPU jobs (`usedNow`, `usedOf`, `wholeOf`, `slackOf`, `ownSlack`).
- **16** (once jobs have run 3 minutes, the part of their books the PC left idle is free, #2536) is gone, with the peak it read (`pcPeak`,
  `Place.peak`, `Booked.old`).
- **`pool_would`** stays. Its writer is the watcher's record of what the model would do beside what the pool did. It is
  the record the three-day report was made from, and `tools/sizing-replay.ts --whole-pc` reads it.

## The three-day result (`reports/ci-sizing-z3-three-days-2026-12-05.md`)

- On cara-desktop, minutes over 90% fell from 10% of CI minutes to 1.7%. On the laptop they fell from 3.2% to 1.8%.
- Waits got shorter: the median went from 58 s to 33 s, the p90 from 390 s to 348 s, and jobs waiting over 5 minutes
  from 13.4% to 11.9%.
- **The CPU target was missed.** While jobs waited, the desktop sat at 41%; the promise was about 61%, and it had been
  at 43%. The laptop sat at 23%, where 41% was promised. The model over-counted by about 28 points on the desktop and
  22 on the laptop: it expected 48% when starting a job, and the PC then averaged 19%. The likely causes (a CI spike
  counted as the owner's use, and too large a Windows correction) were fixed in #2671 (Z5) before this ship, and are
  yet to be measured again.

## Consequences

- One rule places CI on a PC, and a job's wait gives the model's words: which line, and by how much.
- A PC with no fresh load reading starts nothing (rule 18, unchanged): it waits for one, as before.
- The books-or-measure rules live on only for VMs, desktop and perf jobs, and the scheduler's non-CI kinds. Deleting them there is a separate
  piece of work, once those kinds have traces.
