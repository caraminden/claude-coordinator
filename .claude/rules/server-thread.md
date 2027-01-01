---
paths:
  - "server.ts"
  - "src/**"
---

# The server's thread never waits (ADR 0072)

One thread answers everyone, and on a loaded disk one long read held it 29 s. In code the server runs:

| Instead of | Write |
|---|---|
| a query that reads a whole chat, or many (`listEvents`, `FROM events` without a small limit) | a read in `src/off-thread-reads.ts`, awaited with `readOff`; `await store.allWritten()` first when it must see what was just saved |
| `readFileSync`, `existsSync` and the like | `node:fs/promises` |
| `execFileSync`, `spawnSync` | `promisify(execFile)`, with a `timeout`, `execFile` from `src/program-thread.ts`: Node's own holds the thread until the program is loaded |
| a loop over every minion, note or vector | batches with a yield (`setImmediate`) between them, or a worker |

`test/sync-calls.test.ts` fails on a new one of the first three; no test sees the loops. `few` in `test/chat-log-reads.json` is for a read of a handful of rows by an
index, saying how many; never for getting the test green.
