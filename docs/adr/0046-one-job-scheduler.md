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
- **Saved rows stay.** No setting, switch or machine row is rewritten (spec section 11).

## Not yet

- Deleting the switches, the balancer's own thread counts, the turn line's and the builds lane's room maths, and moving
  the Workers tile's and CI page's waiting lines to the Jobs page: a second ship, after Cara's go on the books' first
  week (S1's report, about Dec 2; S4's week of turns, to Dec 6).
- Deploys keep citadel-heavy's file locks on purpose: a deploy restarts the server it would ask. The ship script's
  checks, the CI fallback runner and apps' builds through citadel-heavy still take the file locks too, and count as
  builds on perigee; moving them onto the ask call needs citadel-heavy (a pipeline file) to ask without a minion's token.
- A GPU job takes no deadline: it has its job hours and its limit.

## Consequences

- "What is running where" has one answer: the Jobs page, by place, reads the books.
- A new kind of job adds a kind, its tier of places and its own gate, not a new placer with its own count.
- A caller that never asks (a process started by hand on a PC) is still seen only as measured room.
