# 0046: One job scheduler: anything in Citadel asks for a job, and Citadel places it where there is room

Status: accepted, 2026-11-29 (#2357's choices page and plan, "Plan approved: build it this way"); built as Plot 13 (S0
to S7, #2431 to #2437 and #2516), each piece shipped live behind its switch. Spec: `specs/one-job-scheduler.md` in the
shared folder. Widens ADR 0045 (one runner pool) from CI jobs to every kind of job.

## Their words

- Cara, 2026-11-28, ~6:42 PM PST: "We have a pool of compute resources which provide different functions, linux CPU,
  windows screens, windows GPU, github CI runners, claude code cloud sessions, etc etc. Then anything in citadel can
  request a job be run and the runner pool will figure out based on machine availability and prioritization where to run
  the job without overloading any machine taking both other runners as well as workers into account".
- Cara, 2026-11-27 (kept from Plot 11): "if a machine doesnt have room, we can wait and load balance, not run the job
  starved".
- Cara, 2026-11-29, ~1:15 PM PST, her picks on #2357's choices page:
  1. Turns: "A job for room, with its own order".
  2. Order: "Ships, then people, then the rest".
  3. Resources: Go on all seven (Linux CPU on PCs, Windows on PCs, Windows screens, GPU, perigee and its heavy slots,
     GitHub's own runners, Claude Code cloud sessions).
  4. The view: "By machine".
- Cara, 2026-11-29, ~1:25 PM PST: "Spill before it's full", adding "Turns should start to prio your own PC if/when other
  users are filling up Perigee".
- Cara, 2026-11-29, ~1:50 PM PST, on Plot 13's ship card: "Piece by piece, switched off".
- Cara, 2026-12-08, on #2516's card after the books' first week:
  1. Perigee's turns: "Turn line's count decides".
  2. Builds: "Fix it in ship 2" (a build asks for the place its turn runs on; builds move onto the scheduler only after
     a day of watching shows they agree).
  3. The per-machine switch: "Delete once 84 explained" (the card said it turns the scheduler on for every machine,
     other people's too).
  4. GitHub and cloud (`sched-outside`): "Keep it off for now".
- Cara, 2026-12-21, ~5:52 PM PST, on #2709's card after two weeks of watching perigee:
  1. Perigee's builds (`sched-perigee`): "Leave it off for now".
  2. The old counts: "Ship them now" (the card said: "Only the scheduler counts room on PCs; the Workers tile's turn
     line becomes a Jobs link. Unwatched for PC builds. Deletes live placement code."). This replaces this ADR's own
     rule that they go only once `sched-perigee` is on.

## Decision

- **One scheduler, one set of books.** Every job of every kind (a turn, a CI job, a build or test run, a GPU job, a
  screen session, a cloud step) is a row in the books (`sched_jobs`, `src/books.ts`), and one pure function
  (`place()`, `src/scheduler.ts`) says where it starts now, why it waits, or why no place could ever take it.
- **One room rule.** A job starts only where its size fits the place's limit for its kind, the whole place stays under
  its share of threads (80%, 70% while its owner is busy) with it added, and there is memory for it. Used room is the
  larger of what is booked and what the place measures. Kinds no longer subtract from each other. No room means the job
  waits; nothing running is stopped, slowed or moved.
- **One order.** Urgent and Start now, then ships' tests and builds (Citadel's first), then turns a person waits on, then
  other checks, then automatic turns, then background work. Ten minutes of waiting moves a job up a step. Priority comes
  from the kind and who asks, never from the caller. Which turn goes next is still the turn line's call.
- **One ask call.** A minion or an app asks with `kind`, its kind's own fields, and optionally a deadline (`not_after`),
  at `POST /api/tickets/<id>/sched/ask` or `POST /api/contraptions/sched/ask` (`askJob`, `src/routes/sched-ask.ts`),
  and gets `{ state, kind, key, place, why }`: placed, waiting with why, or refused with why. A deadline refuses; it
  never jumps the line. `citadel-heavy` (through `tools/heavy-book.ts`), `citadel-cloud` and `queue_job` keep their names
  and are fronts on it. Turns, CI jobs and screen sessions are asked by the turn line, the CI watcher and the Windows
  tools, which ask the same scheduler from inside the server (`SchedGate.ask`, `src/sched-gate.ts`), so the call
  refuses them, saying where they are asked.
- **Places.** A PC (its Linux and Windows sides one count, its VMs counted on it), a screen, a GPU, perigee (its server's
  own share set aside first), GitHub's runners (20 jobs at once per account: the Free plan's; the account's real plan
  isn't readable with the server's GitHub token, checked 2026-11-30) and a person's cloud sessions. A machine
  runs only its owner's turns; CI screen jobs go only to test VMs.
- **Switched off, piece by piece.** Each piece shipped live behind a switch that stays off until someone turns it on:
  per machine ("Book jobs and turns via the scheduler") and Citadel-wide (`sched-perigee`, `sched-outside`). While a
  kind's switch is off the call answers `off`, and the old placer still decides.
- **Every machine places through it (Dec 8, ship 2).** The per-machine switch is gone: every machine's CI jobs, builds,
  GPU jobs, screen sessions and its owner's turns book there, and a scheme's refused starts are counted per scheme on
  each machine. The balancer no longer cuts a machine's turn workers for CI, and CI's limit on a PC no longer falls 3
  threads a turn: both draw on the PC's measured room. A saved `scheduler` key in a machine's manners is ignored.
  The first week's 112 turn starts past perigee's count were none of them unplanned: 61 were quick-lane turns, which
  go up to 2 past the size by design (#1986; Cara, 2026-11-29, "Keep them"), and 51 were a counting gap: 39 started
  beside a quick-lane turn (the line keeps lane turns out of its count), 11 while a schedule's turn sat 55 hours on an
  approval card (its worker lent back, #1916), and 1 in S1's known clock skew.
- **Perigee's turns go by its turn count.** On perigee a turn starts while its turn line has a worker free, not by
  threads; builds and CI there keep the room rule. A quick-lane turn in its first minutes is beside that count.
- **A build is judged where its turn runs.** A build's ask names its turn's place, so the watcher no longer sends a
  perigee build to a PC.
- **Only the scheduler counts room on PCs (Dec 21).** The per-machine balancer (`src/machine-balancer.ts`) and the
  builds lane's own room maths are deleted. A PC's builds, GPU jobs and Windows test runs, and where citadel-heavy sends
  a build, all read the scheduler's count (`SchedGate.free`, `machineJob`). The builds lane keeps only its owner's holds
  (`buildHeld`). A Windows test run still starts late after 30 minutes, since its checkout is on that one PC. The
  Workers tile links to the Jobs page in place of its waiting turns; "See the line" stays, for Urgent and Start now.
  One count is left: the CI pool still picks which jobs to offer a PC by its own reading of the PC's free threads
  (`src/runner-pool.ts`), and the scheduler then has the last word on each.
- **Saved rows stay.** No setting, switch or machine row is rewritten (spec section 11).

## Not yet

- `sched-perigee` (perigee's builds) stays off (Cara, 2026-12-21). Since ship 2, all 86 of perigee's builds started at
  once under the file slots, while the scheduler would have held 33 of them at the 80% line: switched on, they would
  wait more. Perigee's builds keep citadel-heavy's slots, and its turns their turn line's count. `sched-outside` stays
  off too (Cara, 2026-12-08, pick 4).
- Deploys keep citadel-heavy's file locks on purpose: a deploy restarts the server it would ask. The ship script's
  checks, the CI fallback runner and apps' builds through citadel-heavy still take the file locks too, and count as
  builds on perigee; moving them onto the ask call needs citadel-heavy (a pipeline file) to ask without a minion's token.
- A GPU job takes no deadline: it has its job hours and its limit.

## Consequences

- "What is running where" has one answer: the Jobs page, by place, reads the books.
- A new kind of job adds a kind, its tier of places and its own gate, not a new placer with its own count.
- A caller that never asks (a process started by hand on a PC) is still seen only as measured room.
