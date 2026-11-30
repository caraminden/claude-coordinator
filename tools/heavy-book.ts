// citadel-heavy's calls to the server for a booking on perigee (Plot 13 S5, src/heavy-book.ts), one call a run:
//   heavy-book.ts ask <who> <what> [key]   prints "placed <key>", "waiting <key> <why>" or "off"
//   heavy-book.ts renew <key>              while the job runs
//   heavy-book.ts end <key> <status>       when it ends
// Exits 3 when the server can't be reached or refuses (it is down or restarting): citadel-heavy then keeps its file locks.
import { argv, env, exit, stdout } from 'node:process';

const [cmd, ...args] = argv.slice(2);
const { COORDINATOR_API: url, COORDINATOR_TOKEN: token, COORDINATOR_TICKET: ticket } = env;

async function call(body: object, ms: number): Promise<Record<string, unknown>> {
  if (!url || !token || !ticket) throw new Error('no Citadel server here');
  const res = await fetch(`${url.replace(/\/$/, '')}/api/tickets/${ticket}/heavy-book`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error(`the server said ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

try {
  if (cmd === 'ask') {
    const [who, what, key] = args;
    const r = await call({ do: 'ask', who, what, ...(key ? { key } : {}) }, 10_000);
    const line = r.state === 'placed' ? `placed ${r.key}` : r.state === 'waiting' ? `waiting ${r.key} ${String(r.why ?? '').replace(/\n/g, ' ')}` : 'off';
    stdout.write(`${line}\n`);
  } else if (cmd === 'renew') {
    const r = await call({ do: 'renew', key: args[0] }, 5_000);
    if (!r.ok) exit(1);
  } else if (cmd === 'end') {
    await call({ do: 'end', key: args[0], status: Number(args[1]) }, 5_000);
  } else {
    console.error('usage: heavy-book.ts ask <who> <what> [key] | renew <key> | end <key> <status>');
    exit(2);
  }
} catch (err) {
  console.error(`heavy-book: ${(err as Error).message}`);
  exit(3);
}
