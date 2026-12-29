# 0072: The server never waits on the disk, a process or a long read

Status: accepted, 2026-12-29. Minion #3075, from #3068's freeze. Builds on 0007.

Cara, 2026-12-29, on #3068's card (picked "Fix the freeze"): "I want us to do a DEEP dive to proactively fix this kind of issue
before it happens. Look at the entire codebase and any place that could possibly hang the system under load, I want us to be in
a place where the app never becomes unresponsive, do whatever you need to do to achieve this goal."

## Decision

- The goal: Citadel keeps answering however loaded the box is. One thread answers everyone, so nothing on it may wait for the
  disk, a process or a query that reads many rows.
- A read of a whole chat, or of many chats, runs on a worker: `readOff` in `src/off-thread-reads.ts`.
- What pages and cards ask for all the time (the open minions' cards, notes and messages) is kept in memory instead, by
  `src/db-warmer.ts`: a worker would be too slow for it.
- `test/sync-calls.test.ts` holds the line: a new blocking file or process call, or a new read of the stored chats, fails until
  it is written the async way or classed with why it is small. The totals of what is left only go down.
- What is left is the shared report `reports/server-never-freezes-2026-12.md`, worst first, each with who fixes it.

## Numbers

Replaying the Dec 28 load on a copy with a cold, busy disk: the longest hold went from 29.2 s to under 0.5 s.
One `readOff` costs about 90 ms to start its worker, so the module stays small (`test/off-thread-reads.test.ts`).

## Reverse it when

The chats no longer sit in SQLite on this box's disk, or the server stops answering everyone from one thread.
