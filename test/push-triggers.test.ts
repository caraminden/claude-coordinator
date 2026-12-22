import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { createECDH, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { READ_WAIT_MS } from '../src/db-writer.ts';
import { holds, agentToken, bootServer, until, stopTurns, stopProcs, ok, type Booted } from './helpers.ts';

// When the real server sends pushes: a stand-in push service (https, self-signed) records what
// arrives, and stand-in browsers decrypt it. A stand-in `claude -p` fails any turn whose message
// says "fail".
const root = mkdtempSync(join(tmpdir(), 'push-triggers-'));
const procs: ChildProcess[] = [];
after(async () => {
  await stopProcs(procs);
  pushService?.close();
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});

const fakeClaude = join(root, 'claude-fake');
writeFileSync(
  fakeClaude,
  `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).once('line', (input) => {
  const fail = input.includes('fail');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: fail, result: fail ? 'API Error: overloaded' : 'done' }));
  process.exit(0);
});
`,
);
chmodSync(fakeClaude, 0o755);

let base = '';
let pushBase = '';
let joshId = 0;
let pushService: ReturnType<typeof createHttpsServer> | undefined;
const received: { path: string; body: Buffer }[] = [];
const cookies: Record<string, string> = {};

let srv: Booted;
type Event = { id: number; kind: string; data: string };
// The parts of the API's answers these tests read.
type Answer = { id: number; coordinator: { id: number }; ticket: { status: string }; events: Event[]; items: { kind: string; ticketId: number; eventId: number; card: { by: string } }[]; onlyPinned: boolean; person: { id: number }; token: string; number: number; publicKey: string; subscribed: boolean };
const call = async <T = Answer>(who: string, path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> => {
  const token = who.startsWith('agent:') ? agentToken(join(root, 'data'), Number(who.slice(6))) : '';
  const r = await srv.as(token ? { token } : { cookie: cookies[who] })(path, opts.body || undefined, opts.method ?? 'GET');
  // This stands in for whichever turn is current: if a new turn began mid-call, ask again as that one.
  if (r.status === 401 && token && token !== agentToken(join(root, 'data'), Number(who.slice(6)))) return call<T>(who, path, opts);
  return ok(r);
};

const browsers: Record<string, { ecdh: ReturnType<typeof createECDH>; auth: string; endpoint: string }> = {};

function decrypt(name: string, body: Buffer) {
  const b = browsers[name];
  const salt = body.subarray(0, 16);
  const asPublic = body.subarray(21, 21 + body[20]);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), b.ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', b.ecdh.computeSecret(asPublic), Buffer.from(b.auth, 'base64url'), keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const data = body.subarray(21 + body[20]);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(data.subarray(-16));
  return JSON.parse(
    Buffer.concat([d.update(data.subarray(0, -16)), d.final()])
      .subarray(0, -1)
      .toString(),
  );
}

/** A new stand-in browser called `name`, as a PUT body; its keys are kept for decrypt(). */
function device(name: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  browsers[name] = { ecdh, auth: randomBytes(16).toString('base64url'), endpoint: `${pushBase}/${name}` };
  return { subscription: { endpoint: browsers[name].endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: browsers[name].auth } } };
}

/** Subscribe a stand-in browser for `who`; the push service answers 410 for names ending in "gone". */
async function subscribe(who: string, name: string) {
  return call(who, '/api/push/subscription', { method: 'PUT', body: device(name) });
}

/** Pushes that arrived since `from`, as { browser: message }, once `count` have. */
async function pushes(from: number, count: number) {
  // On a timeout, say what did arrive and what the server said about pushes (a failed send is logged, not retried).
  await until(
    `${count} pushes`,
    () => received.length >= from + count,
    undefined,
    () =>
      `got ${
        received
          .slice(from)
          .map((r) => r.path)
          .join(', ') || 'none'
      }; ` +
      `the server's push lines: ${
        readFileSync(join(root, 'server.log'), 'utf8')
          .split('\n')
          .filter((l) => /push/i.test(l))
          .slice(-10)
          .join(' | ') || 'none'
      }`,
  );
  // timing-ok: a settle window for the rest of a burst that arrives with the counted pushes (more can legitimately come; callers assert who got one)
  await new Promise((r) => setTimeout(r, 200));
  return Object.fromEntries(received.slice(from).map((r) => [r.path.slice(1), decrypt(r.path.slice(1), r.body)]));
}

before(async () => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem')], { stdio: 'ignore' });
  pushService = createHttpsServer({ key: readFileSync(join(root, 'key.pem')), cert: readFileSync(join(root, 'cert.pem')) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ path: req.url!, body: Buffer.concat(chunks) });
      res.writeHead(req.url!.endsWith('gone') ? 410 : 201).end();
    });
  });
  await new Promise<void>((r) => pushService!.listen(0, '127.0.0.1', r));
  pushBase = `https://127.0.0.1:${(pushService.address() as AddressInfo).port}`;

  srv = await bootServer({
    root,
    // NODE_TLS_REJECT_UNAUTHORIZED: trust the stand-in push service's self-signed certificate.
    env: { CLAUDE_BIN: fakeClaude, NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_NO_WARNINGS: '1' },
    log: join(root, 'server.log'),
  });
  base = srv.base;
  cookies.Cara = srv.cookie;
  procs.push(srv.proc);
  // Josh signs up through an invite Cara makes, and is added to the scheme below.
  const invite = await call('Cara', '/api/people', { method: 'POST', body: { name: 'Josh' } });
  joshId = invite.person.id;
  const josh = await fetch(`${base}/api/invite/${invite.token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'joshs-own-password' }),
  });
  cookies.Josh = josh.headers.get('set-cookie')!.split(';')[0];
});

test('pushes go out for questions, results, blockers and failed turns, to everyone who hears the minion but whoever caused it', async () => {
  const project = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'P' } });
  await call('Cara', `/api/projects/${project.id}/members`, { method: 'POST', body: { person: joshId } });
  const { coordinator } = await call('Cara', `/api/projects/${project.id}`);
  const t = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'build it', title: 'Build it' } });
  await until('the first turn to end', async () => (await call('Cara', `/api/tickets/${t.id}`)).ticket.status === 'idle');

  assert.deepEqual(await subscribe('Cara', 'cara'), { subscribed: true, muted: [], everything: [], onlyPinned: false });
  await subscribe('Josh', 'josh');
  await subscribe('Josh', 'josh-gone');
  // Cara owns the minion, so Josh's devices hear it only with Everything in P on (#690), per device; only he may set it.
  const everything = (who: string, name: string, on: boolean) => call(who, '/api/push/subscription', { method: 'PATCH', body: { endpoint: browsers[name].endpoint, projectId: project.id, everything: on } });
  assert.deepEqual(await everything('Cara', 'josh', true), { subscribed: false, muted: [], everything: [], onlyPinned: false });
  assert.deepEqual(await everything('Josh', 'josh', true), { subscribed: true, muted: [], everything: [project.id], onlyPinned: false });
  await everything('Josh', 'josh-gone', true);
  const url = `/c/#/p/${project.id}/t/${t.number}`;

  // The thread asks a question: everyone.
  let n = received.length;
  const asked = await call(`agent:${t.id}`, `/api/tickets/${t.id}/questions`, {
    method: 'POST',
    body: {
      questions: [
        {
          question: 'Tabs or list?',
          options: [
            { label: 'Tabs', recommended: true },
            { label: 'List', why_not: 'Slower' },
          ],
        },
      ],
    },
  });
  let got = await pushes(n, 3);
  // Clicking it opens the chat at the card (#236).
  // An event's own row can still be in the server's write queue when its push arrives (src/db-writer.ts), so wait for it.
  const eventOf = async (ticketId: number, kind: string, match = (_: { id: number }) => true) => (await until(`a ${kind} event on #${ticketId}`, async () => (await call('Cara', `/api/tickets/${ticketId}/events`)).events.filter((e) => e.kind === kind && match(JSON.parse(e.data))).at(-1))).id;
  const card = await eventOf(t.id, 'question', (d) => d.id === asked.id);
  assert.deepEqual(got.cara, { title: '#1 Build it', body: 'Tabs or list?', tag: `thread-${t.id}`, url: `${url}?e=${card}` });
  assert.deepEqual(got.josh, got.cara);
  // The push service said Josh's old browser is gone, so it is forgotten.
  assert.deepEqual(await call('Josh', '/api/push/subscription', { method: 'POST', body: { endpoint: browsers['josh-gone'].endpoint } }), { subscribed: false, muted: [], everything: [], onlyPinned: false });

  // The thread says it's ready: everyone. Josh marks it blocked by hand: only Cara.
  n = received.length;
  await call(`agent:${t.id}`, `/api/tickets/${t.id}`, { method: 'PATCH', body: { state: 'ready', note: 'PR open' } });
  got = await pushes(n, 2);
  assert.deepEqual(Object.keys(got).sort(), ['cara', 'josh']);
  assert.equal(got.cara.url, `${url}?e=latest`, "a state opens at the minion's latest reply");
  n = received.length;
  await call('Josh', `/api/tickets/${t.id}`, { method: 'PATCH', body: { state: 'blocked', note: 'needs a key' } });
  got = await pushes(n, 1);
  assert.deepEqual(Object.keys(got), ['cara']);
  assert.equal(got.cara.body, 'needs a key');

  // Parked, a note alone, and plain replies stay quiet.
  n = received.length;
  await call(`agent:${t.id}`, `/api/tickets/${t.id}`, { method: 'PATCH', body: { state: 'parked', note: 'later' } });
  await call('Cara', `/api/tickets/${t.id}/messages`, { method: 'POST', body: { text: 'thanks' } });
  await until('the turn to end', async () => (await call('Cara', `/api/tickets/${t.id}`)).ticket.status === 'idle');
  await holds('a parked minion pushes nothing', () => received.length === n, { ms: 300 });
  assert.equal(received.length, n);
  // The message waited for the parked minion (#718); Unpark wakes it, quietly too.
  await call('Cara', `/api/tickets/${t.id}/unpark`, { method: 'POST', body: {} });
  await until('the turn to end', async () => (await call('Cara', `/api/tickets/${t.id}`)).ticket.status === 'idle');
  await holds('unpark wakes it quietly', () => received.length === n, { ms: 300 });
  assert.equal(received.length, n);

  // A failed turn: everyone, with Claude's own words on what went wrong.
  await call('Cara', `/api/tickets/${t.id}/messages`, { method: 'POST', body: { text: 'please fail' } });
  got = await pushes(n, 2);
  assert.equal(got.josh.body, 'Turn failed: API Error: overloaded');
  assert.equal(got.josh.url, `${url}?e=${await eventOf(t.id, 'error')}`, 'a failed turn opens at its error');

  // Josh mutes the project on his browser; the coordinator's question then reaches only Cara.
  assert.deepEqual(await call('Josh', '/api/push/subscription', { method: 'PATCH', body: { endpoint: browsers.josh.endpoint, projectId: project.id, muted: true } }), { subscribed: true, muted: [project.id], everything: [project.id], onlyPinned: false });
  n = received.length;
  await call(`agent:${coordinator.id}`, `/api/tickets/${coordinator.id}/questions`, {
    method: 'POST',
    body: {
      questions: [
        {
          question: 'Which first?',
          options: [
            { label: 'A', recommended: true },
            { label: 'B', why_not: 'Slower' },
          ],
        },
      ],
    },
  });
  got = await pushes(n, 1);
  assert.deepEqual(got.cara, { title: 'P Taskmaster', body: 'Which first?', tag: `thread-${coordinator.id}`, url: `/c/#/p/${project.id}?e=${await eventOf(coordinator.id, 'question')}` });
});

test('only people subscribe, and only https push services', async () => {
  await assert.rejects(call('agent:1', '/api/push/key'), /403/);
  await assert.rejects(call('Cara', '/api/push/subscription', { method: 'PUT', body: { subscription: { endpoint: 'http://127.0.0.1/x', keys: {} } } }), /400/);
  const { publicKey } = await call('Cara', '/api/push/key');
  assert.equal(Buffer.from(publicKey, 'base64url').length, 65);
  // Pinned-only is per device, and only its own person may set it.
  const pinned = await call('Cara', '/api/push/subscription', { method: 'PATCH', body: { endpoint: browsers.cara.endpoint, onlyPinned: true } });
  assert.equal(pinned.onlyPinned, true);
  assert.deepEqual(await call('Josh', '/api/push/subscription', { method: 'PATCH', body: { endpoint: browsers.cara.endpoint, onlyPinned: false } }), { subscribed: false, muted: [], everything: [], onlyPinned: false });
  assert.equal((await call('Cara', '/api/push/subscription', { method: 'POST', body: { endpoint: browsers.cara.endpoint } })).onlyPinned, true);
  // The desktop app's device names itself (#1186): a uuid, no keys; anything else is refused.
  const desk = await call('Cara', '/api/push/subscription', { method: 'PUT', body: { desktop: '5f0c2a7e-1b9d-4c1e-9a3f-2d6b8e7c4a10' } });
  assert.equal(desk.subscribed, true);
  await assert.rejects(call('Cara', '/api/push/subscription', { method: 'PUT', body: { desktop: 'not-a-uuid' } }), /400/);
  await call('Cara', '/api/push/subscription', { method: 'DELETE', body: { endpoint: 'desktop:5f0c2a7e-1b9d-4c1e-9a3f-2d6b8e7c4a10' } });
  // Turning it off forgets the browser.
  await call('Cara', '/api/push/subscription', { method: 'DELETE', body: { endpoint: browsers.cara.endpoint } });
  assert.deepEqual(await call('Cara', '/api/push/subscription', { method: 'POST', body: { endpoint: browsers.cara.endpoint } }), { subscribed: false, muted: [], everything: [], onlyPinned: false });
});

test("taking a minion over or handing it on says so in its chat and the Taskmaster's, and its pings follow the owner (#690)", async () => {
  const project = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Handover' } });
  await call('Cara', `/api/projects/${project.id}/members`, { method: 'POST', body: { person: joshId } });
  const { coordinator } = await call('Cara', `/api/projects/${project.id}`);
  const t = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'build it', title: 'Hand me over' } });
  await until('the first turn to end', async () => (await call('Cara', `/api/tickets/${t.id}`)).ticket.status === 'idle');
  const notes = async (id: number) => (await call('Cara', `/api/tickets/${id}/events`)).events.filter((e) => e.kind === 'note').map((e) => JSON.parse(e.data).text);
  const assign = (who: string, assigned: string | null) => call(who, `/api/tickets/${t.id}/properties`, { method: 'PUT', body: { properties: { assigned } } });

  await assign('Josh', 'Josh');
  await assign('Josh', 'Josh'); // no change, no note
  await assign('Josh', 'cara'); // by login: stored and said by name
  await assign(`agent:${coordinator.id}`, null);
  const said = [`Josh took over #${t.number}`, `Josh handed #${t.number} to Cara`, `The Taskmaster unassigned #${t.number}`];
  assert.deepEqual(await notes(t.id), said);
  assert.deepEqual((await notes(coordinator.id)).slice(-3), said);

  // Josh takes it over: its result pings his devices and not Cara's (her device has no Everything switch here).
  await assign('Josh', 'Josh');
  await subscribe('Cara', 'cara'); // an earlier test turned hers off
  const n = received.length;
  await call(`agent:${t.id}`, `/api/tickets/${t.id}`, { method: 'PATCH', body: { state: 'ready', note: 'handed over' } });
  const got = await pushes(n, 1);
  assert.deepEqual(Object.keys(got), ['josh']);
});

test('an @mention pings only its person, even on a pinned-only device, opens at the message, and sits in their Needs you until they open the chat (#1149)', async () => {
  const project = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Mentions' } });
  await call('Cara', `/api/projects/${project.id}/members`, { method: 'POST', body: { person: joshId } });
  const t = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'build it', title: 'Mention me' } });
  const idle = () => until('the turn to end', async () => (await call('Cara', `/api/tickets/${t.id}`)).ticket.status === 'idle');
  await idle();
  await subscribe('Cara', 'cara-m');
  await subscribe('Josh', 'josh-m');
  // Josh's device hears only minions he pinned; Cara owns this one, so only a mention reaches him.
  await call('Josh', '/api/push/subscription', { method: 'PATCH', body: { endpoint: browsers['josh-m'].endpoint, onlyPinned: true } });
  const inbox = async (who: string) => (await call(who, `/api/projects/${project.id}/inbox`)).items.filter((i) => i.kind === 'mention');

  // Someone not in the scheme, and an email address, mention no one.
  let n = received.length;
  await call('Cara', `/api/tickets/${t.id}/messages`, { method: 'POST', body: { text: '@Nobody mail josh@example.com, and @Cara: a note to self' } });
  await idle();
  await holds('nobody is pushed', () => received.length === n, { ms: 300 });
  assert.equal(received.length, n);
  assert.deepEqual(await inbox('Josh'), []);
  assert.deepEqual(await inbox('Cara'), [], 'nor does the sender themself');

  n = received.length;
  await call('Cara', `/api/tickets/${t.id}/messages`, { method: 'POST', body: { text: '@josh can you look at this' } });
  // A mention is said to its person, so it reaches every device of Josh's: his first test's too.
  const got = await pushes(n, 2);
  assert.deepEqual(Object.keys(got).sort(), ['josh', 'josh-m'], 'every device of Josh, and the sender hears nothing');
  const events = (await call('Josh', `/api/tickets/${t.id}/events`)).events.filter((e) => e.kind === 'user_message');
  const msg = events.at(-1)!;
  // The agent reads the words as typed; the message names who it mentions, for the chip.
  assert.deepEqual(JSON.parse(msg.data).mentions, ['Josh']);
  assert.equal(JSON.parse(msg.data).text, '@josh can you look at this');
  assert.deepEqual(got['josh-m'], { title: '#1 Mention me', body: 'Cara: @josh can you look at this', tag: `thread-${t.id}`, url: `/c/#/p/${project.id}/t/${t.number}?e=${msg.id}` });

  // In Josh's Needs you, not Cara's, until Josh opens the chat.
  await idle();
  const [item] = await inbox('Josh');
  assert.deepEqual([item.ticketId, item.eventId, item.card.by], [t.id, msg.id, 'Cara']);
  assert.deepEqual(await inbox('Cara'), []);
  await call('Josh', `/api/tickets/${t.id}/seen`, { method: 'POST', body: {} });
  assert.deepEqual(await inbox('Josh'), []);

  // An agent's message mentions no one (Josh, 2026-11-20: "People only for now"), and the agent still reads it as typed.
  n = received.length;
  const { coordinator } = await call('Cara', `/api/projects/${project.id}`);
  // The Taskmaster's words to a minion go through the relay, which never mentions.
  await call(`agent:${coordinator.id}`, `/api/tickets/${t.id}/messages`, { method: 'POST', body: { text: '@Josh and @Cara, a look please' } });
  await idle();
  await holds('an agent mentions no one', () => received.length === n, { ms: 300 });
  assert.equal(received.length, n);
  assert.deepEqual([await inbox('Josh'), await inbox('Cara')], [[], []]);
  const last = (await call('Josh', `/api/tickets/${t.id}/events`)).events.filter((e) => e.kind === 'user_message').at(-1)!;
  assert.equal(JSON.parse(last.data).text, '@Josh and @Cara, a look please');
  assert.equal(JSON.parse(last.data).mentions, undefined);
});

test("a state ping says the state and note just set, with the server's DB writes behind (#1634)", async () => {
  // Every write on this server waits longer on the write worker than a read waits for the queue (src/db-writer.ts's
  // READ_WAIT_MS), so a read-back of the row answers from before them, as it did on a loaded CI runner: the ping then
  // said the note before this one, or never went out at all, the state read back still being the null before 'ready'.
  const slow = await bootServer({ env: { CLAUDE_BIN: fakeClaude, NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_NO_WARNINGS: '1', CITADEL_DB_WRITE_DELAY_MS: String(READ_WAIT_MS * 2) } });
  procs.push(slow.proc);
  try {
    const cara = slow.as({ cookie: slow.cookie });
    const invite = ok(await cara('/api/people', { name: 'Josh' }, 'POST'));
    const signup = await fetch(`${slow.base}/api/invite/${invite.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'joshs-own-password' }),
    });
    const josh = slow.as({ cookie: signup.headers.get('set-cookie')!.split(';')[0] });
    const project = ok(await cara('/api/projects', { name: 'Slow' }, 'POST'));
    ok(await cara(`/api/projects/${project.id}/members`, { person: invite.person.id }, 'POST'));
    const t = ok(await cara(`/api/projects/${project.id}/tickets`, { message: 'build it', title: 'Slow writes' }, 'POST'));
    await until('the first turn to end', async () => ok(await cara(`/api/tickets/${t.id}`)).ticket.status === 'idle');
    // Cara owns the minion and sets the state by hand, so the ping is Josh's, on a device that hears everything (#690).
    ok(await josh('/api/push/subscription', device('slow'), 'PUT'));
    ok(await josh('/api/push/subscription', { endpoint: browsers.slow.endpoint, projectId: project.id, everything: true }, 'PATCH'));
    const n = received.length;
    ok(await cara(`/api/tickets/${t.id}`, { state: 'ready', note: 'read it when you can' }, 'PATCH'));
    const got = await pushes(n, 1);
    assert.deepEqual(Object.keys(got), ['slow']);
    assert.equal(got.slow.body, 'read it when you can');
  } finally {
    await slow.stop();
  }
});
