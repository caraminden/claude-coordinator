# 0007: The server's database writes run on a worker thread

Date: 2026-11-16. Minion #795.

## Context

With WAL and `synchronous = NORMAL` ([0003](0003-sqlite-synchronous-normal.md)) a commit doesn't fsync,
except one: the first write after a checkpoint that emptied the WAL starts the WAL over and fsyncs its
new header, on the writing connection's thread. That was the event loop, so whenever perigee's disk
stalled the whole server stopped: from 2026-11-14 to #791's fix, 12 loop-lag holds came from one-row
writes (44.5 s in total, the worst 14.3 s). #791 made those restarts rare. It didn't stop them. Restarting
the WAL on the checkpoint worker instead doesn't help: the header fsync holds the write lock, so the
server's next write waits just as long.

## Decision

The Store's void writes run on one worker thread with its own connection, in the order they're called
(`src/db-writer.ts`). Cara, 2026-11-16, card answer "Writes on a worker", plan approved the same day.

- A sent write returns a promise of the write instead of nothing. A failed one is logged and lands in the
  health log as `db-write-error`. Its caller only learns of it by awaiting.
- A read on the server's connection waits up to 50 ms for writes still queued, so it sees them. If the
  disk is stalled, it reads without them, and later reads don't wait until the queue catches up. An HTTP
  response waits the same way. Settings are the exception: a setting sent and not yet written is read
  from memory, so a get-then-set (merge goes, turn nonces) never loses the update before it. A cached
  card row is dropped both when its change is sent and when it lands.
- A few void writes the code reads right back run on the server's thread too, as value writes do: CI numbers,
  and machines and their jobs (`updateMachine`, `updateMachineJob`, `allowJobKind`). A read that gave up on the
  queue once skipped a job's chat card and sent an agent the lend from before (main red, 2026-11-21).
- Writes that return a value (createTicket and about 30 more) still run on the server's thread, after the
  whole queue. If the queue doesn't empty within 30 s they throw instead of running ahead of it.
  Since #3080 (2026-12-29) that is 2 s once the server answers people, for the queue and for another connection's lock
  alike, and after one gives up the next are refused at once until the worker has moved on: every request waits with
  them. A refusal is a `NotSaved` (503, "Not saved: the disk is slow right now"); a one-time write with nobody to
  try again goes through `untilSaved` (`src/http.ts`). Boot and shutdown keep the 30 s.
- An answer waits up to 30 s for its request's own writes, off the event loop; if they are still queued it says "Not
  saved yet", never OK. A handler with more to do after its saves (`ownWrites()`) waits on until they are made. The worker waits out another connection's lock for as long as it takes (#3080).
  Step 2 (#1877, 2026-11-24, after the server froze for 15 and 21 s waiting on them) moved the hot ones:
  `recordTurn`, `markSeen` and `syncArtifacts` are async and run on the worker, resolving with its value
  (`ASYNC_WRITES`); memory's index sends its chunks (`memory.putChunks`) and the usage ledger its counts
  (`usage.addCounts`) as void writes; `createTicket` from a route or a new minion waits for the queue with
  `afterAllWrites`, off the event loop. The worker runs one message at a time, so order still holds.
- addEvent picks its event's id on the server's thread, so it still returns the row at once.
- At exit, the queue is written first, for up to 10 s.
- If the worker can't start or stops, writes go back to the server's thread. Writes it had queued when it
  died are lost, logged and counted in the health log (`db-writer-stopped`): replaying them could run
  the one in flight twice.
- Tests and tools that open a Store write inline unless they call `writeOffThread`. The server always
  calls it, so every test that boots `server.ts` runs with the worker.

## Consequences

- A stalled disk delays writes and leaves reads briefly stale. It no longer freezes pages, turns or tool calls.
- A write that breaks a constraint no longer throws at its caller. A route that answers from such a
  failure awaits the write (the machine rename's 409).
- The value writes left on the server's thread still wait for the queue. They're rare; a raw-SQL wait now
  names the function it came from in its `db-write-wait` row, so the next slow one says where to look.
- The worker logs every write that took 500 ms or more (`db-write-slow`): how long it waited for another
  connection's write lock (SQLITE_BUSY) and how long it spent writing (the disk).
