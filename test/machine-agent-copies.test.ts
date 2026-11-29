// One copy of the machine agent per PC and token, and how it redials (#2416, friends' PCs F1): a second copy exits and
// says where the first lives, a session copy takes over from the copy Windows started at boot once it hands over, a boot
// copy waits behind a session copy, and reconnects carry 0-10 s of jitter, fast while Citadel restarts.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { instanceId, LOCK_BASE, lockPort, oneCopy, reconnectWait } from '../public/machine-agent.mjs';
import { ensureBootTask } from '../public/machine-boot-task.mjs';
import { tempRoot } from './helpers.ts';
import { until } from './wait.ts';

const scratch = tempRoot('agent-copies-');
after(() => scratch.teardown());

const close = (s: Server | null) => new Promise<void>((r) => (s ? s.close(() => r()) : r()));

const session = { pid: 11, file: 'C:\\Users\\jo\\coordinator-agent\\machine-agent.mjs', boot: false, started: 0 };
const boot = { ...session, pid: 22, boot: true };

test("a token's lock port is one of 600 from its hash, the same every time", () => {
  for (const t of ['ccm_1_a', 'ccm_2_b', 'x']) {
    assert.equal(lockPort(t), lockPort(t));
    assert.ok(lockPort(t) >= LOCK_BASE && lockPort(t) < LOCK_BASE + 600);
  }
  assert.notEqual(lockPort('ccm_1_a'), lockPort('ccm_2_b'));
});

test('a second copy of the same kind exits at once, naming the process and file of the first', async () => {
  const first = await oneCopy({ token: 't', me: session, onHandover: () => {}, port: 0 });
  assert.ok(first.held);
  const second = await oneCopy({ token: 't', me: { ...session, pid: 33 }, onHandover: () => {}, port: first.port });
  assert.match(second.exit ?? '', /already runs on this PC with this token: process 11, in a signed-in session, from C:\\Users\\jo\\coordinator-agent\\machine-agent\.mjs, since [^.]+\. This one exits: run only one\.$/);
  await close(first.held);
});

test("another token's copy on the same port is not this one's: neither exits nor hands over, and this one takes the next port", async () => {
  const first = await oneCopy({ token: 'one', me: boot, onHandover: () => assert.fail('a copy of another token never makes it hand over'), port: 0 });
  assert.ok(first.held);
  const lines: string[] = [];
  const second = await oneCopy({ token: 'two', me: session, onHandover: () => {}, port: first.port, log: (l: string) => lines.push(l) });
  assert.equal(second.exit, undefined);
  // The next port is its own, unless something else on this busy box holds it: then it runs anyway, as for any held port.
  if (second.held) assert.ok((second.port ?? 0) > (first.port ?? 0));
  else assert.match(lines[0] ?? '', /running anyway/);
  await close(first.held);
  await close(second.held);
});

test('a session copy asks the boot copy to hand over and takes the lock once it lets go', async () => {
  let asked: unknown = null;
  let asks = 0;
  const first = await oneCopy({ token: 't', me: boot, onHandover: (a: unknown) => ((asked = a), asks++), port: 0 });
  assert.ok(first.held);
  const lines: string[] = [];
  const taking = oneCopy({ token: 't', me: session, onHandover: () => {}, port: first.port, retryMs: 20, log: (l: string) => lines.push(l) });
  await until('it asked twice', () => asks >= 2);
  assert.deepEqual(asked, { ...session, key: (asked as { key?: string } | null)?.key }, 'the boot copy hears who asks');
  assert.match(String((asked as { key?: string } | null)?.key), /^[0-9a-f]{12}$/, 'with a key for its token, never the token');
  assert.match(lines[0] ?? '', /started at boot runs here \(process 22\): it hands over/);
  await close(first.held); // the boot copy has drained and exits
  const second = await taking;
  assert.ok(second.held, 'the session copy holds it now');
  assert.equal(lines.length, 1, 'said once, however many times it asked');
  await close(second.held);
});

test('a boot copy waits behind a session copy, and takes over when it ends (a sign-out)', async () => {
  const first = await oneCopy({ token: 't', me: session, onHandover: () => assert.fail('a session copy never hands over'), port: 0 });
  assert.ok(first.held);
  const socks: import('node:net').Socket[] = [];
  first.held.on('connection', (c: import('node:net').Socket) => socks.push(c));
  let done = false;
  const lines: string[] = [];
  const waiting = oneCopy({ token: 't', me: boot, onHandover: () => {}, port: first.port, log: (l: string) => lines.push(l) }).then((r) => {
    done = true;
    return r;
  });
  await until('the boot copy says it waits', () => lines.length > 0);
  assert.match(lines[0], /A copy runs in the signed-in session here \(process 11\): this one waits behind it/);
  assert.equal(done, false, 'still waiting while the session copy runs');
  // The session copy ends (a sign-out): its server and the socket open to it close.
  first.held.close();
  for (const c of socks) c.destroy();
  const r = await waiting;
  assert.ok(r.held, 'the boot copy holds it now');
  await close(r.held);
});

test('a port held by something else: it runs anyway (Citadel keeps a second copy off) and says why', async () => {
  const other = createServer((s) => s.resume().end('HTTP/1.1 400 nope\r\n\r\n')); // resume: it reads, so it sees the hang-up
  const port = await scratch.serve(other); // closed with its connections at teardown
  const lines: string[] = [];
  const r = await oneCopy({ token: 't', me: session, onHandover: () => {}, port, log: (l: string) => lines.push(l) });
  assert.equal(r.held, null);
  assert.match(lines[0] ?? '', /Couldn't make sure this is the only copy here \(port \d+ is held by something that is not this agent\): running anyway/);
});

test('an install keeps its id beside the agent', () => {
  const dir = mkdtempSync(scratch.path('id-'));
  const id = instanceId(dir);
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(instanceId(dir), id);
  assert.equal(readFileSync(join(dir, 'machine-agent.id'), 'utf8').trim(), id);
});

test('reconnects wait with 0-10 s of jitter; kept off is a minute, replaced ten, and while Citadel restarts it redials at once', () => {
  const at = (random: number, o: object) => reconnectWait({ retry: 0, now: 1000, random: () => random, ...o });
  assert.equal(at(0, {}), 1);
  assert.equal(at(0.999, {}), 1 + 9.99);
  assert.equal(at(0, { retry: 9 }), 30, 'backing off tops out at 30 s');
  assert.equal(at(0.5, { retry: 9 }), 35);
  assert.equal(at(0, { err: { standby: true } }), 60);
  assert.equal(at(0.5, { err: { standby: true } }), 65);
  assert.equal(at(0.5, { err: { replaced: true } }), 605);
  // The restart notice: the first try is within a second, then 1-3 s, never the backoff.
  assert.equal(at(0.5, { fastUntil: 2000 }), 0.5);
  assert.ok(at(0.999, { fastUntil: 2000, retry: 8 }) < 3);
  assert.equal(at(0, { fastUntil: 500, retry: 8 }), 30, 'once the window is past it backs off again');
});

test("the boot task is made by PowerShell from the agent's own file, and a refusal says Windows' first line", async () => {
  const calls: { cmd: string; env: NodeJS.ProcessEnv }[] = [];
  const said =
    (out: string, err: Error | null = null, errOut = '') =>
    (cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }, cb: (e: Error | null, o: string, eo: string) => void) => {
      calls.push({ cmd, env: opts.env });
      cb(err, out, errOut);
    };
  assert.equal(await ensureBootTask('C:\\a\\machine-agent.mjs', said('WARNING: x\r\nadded Coordinator agent (pc) at boot\r\n')), 'added Coordinator agent (pc) at boot');
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.equal(calls[0].env.CITADEL_AGENT_FILE, 'C:\\a\\machine-agent.mjs');
  await assert.rejects(ensureBootTask('f', said('', new Error('exit 1'), 'Register-ScheduledTask : Access is denied.\r\nAt line:1')), /^Error: Register-ScheduledTask : Access is denied\.$/);
});
