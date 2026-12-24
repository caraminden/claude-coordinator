// The server's side of citadel-youtube (#2936): one kept copy, and a lent PC's read when YouTube refuses this server.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { relayYouTube } from '../public/machine-agent.mjs';
import { Store } from '../src/db.ts';
import { router } from '../src/http.ts';
import { agentRoutes } from '../src/routes/machines.ts';
import { main } from '../src/youtube.ts';
import { YOUTUBE_AGENT, YouTubeReads } from '../src/youtube-reads.ts';

const ID = '9QQpiqUG7HU';
const refuses = (async () => new Response('', { status: 429 })) as typeof fetch;
const player = { playabilityStatus: { status: 'OK' }, videoDetails: { title: 'Loops', author: 'Nate' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?lang=en', languageCode: 'en' }] } } };
const plays = (async (url: string) => Response.json(url.includes('/player') ? player : { events: [{ tStartMs: 0, segs: [{ utf8: 'real words' }] }] })) as typeof fetch;

/** Two schemes, neither Citadel's, and PCs whose agents run the real relay over a faked YouTube. */
function world(t: TestContext, get: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(), 'youtube-reads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(':memory:');
  const owner = store.createUser({ name: 'Ann', login: 'ann', admin: true }).id;
  const [lent, other] = [store.createProject('Peek', null).id, store.createProject('Delve', null).id];
  const pcs = new Map<number, typeof fetch>();
  const sent: { pc: string; id: string; url: string }[] = [];
  const [offline, held] = [new Set<number>(), new Set<number>()];
  const w = { now: 0, asked: 0 };
  const names = new Map<number, string>();
  const reads: YouTubeReads = new YouTubeReads({
    dir,
    store,
    online: (id) => !offline.has(id),
    held: (id) => (held.has(id) ? 'on battery' : null),
    now: () => w.now,
    get: ((url: string, init?: RequestInit) => (w.asked++, get(url, init))) as typeof fetch,
    send(id, { youtube }) {
      sent.push({ pc: names.get(id)!, id: youtube.id, url: youtube.url });
      void relayYouTube(youtube, pcs.get(id)!)
        .catch(() => ({ status: 502, body: '' }))
        .then((a) => reads.answer(id, { id: youtube.id, ...a }));
      return true;
    },
  });
  const pc = (name: string, its: typeof fetch, o: { agent?: number; on?: boolean; mine?: boolean; vmOf?: number } = {}) => {
    const m = store.createMachine(name, name, 'Ann', owner);
    store.updateMachine(m.id, { report: JSON.stringify({ os: 'windows', agent: o.agent ?? YOUTUBE_AGENT }) });
    if (o.vmOf) store.linkMachineVm(m.id, o.vmOf);
    store.setMachineRole(m.id, 'tools', { on: o.on ?? true, projects: [lent], caps: o.mine ? {} : { everyone: true } });
    pcs.set(m.id, its);
    names.set(m.id, name);
    return m.id;
  };
  return { ...w, w, dir, store, reads, lent, other, pc, sent, offline, held };
}

test('refused here, the video is read through a PC lent to that scheme, and every scheme then reuses the copy', async (t) => {
  const { reads, lent, other, pc, sent, w } = world(t, refuses);
  pc('desk', plays);
  await assert.rejects(reads.read(ID, other), /HTTP 429.*no PC lent to everyone in this scheme/);
  assert.equal(sent.length, 0, 'never through a PC that is not lent to the asking scheme');
  const text = await reads.read(ID, lent);
  assert.match(text, /real words/);
  assert.deepEqual(
    sent.map((s) => new URL(s.url).pathname),
    ['/youtubei/v1/player', '/api/timedtext'],
    'the whole read is one address',
  );
  assert.equal(w.asked, 1, 'YouTube is left alone for an hour once it refused this server');
  assert.equal(await reads.read(ID, other), text);
  assert.equal(sent.length, 2, 'from the kept copy');
});

test('this server reads it when it can, once for turns that ask together, and asks again an hour after a refusal', async (t) => {
  let says = plays;
  const { reads, lent, pc, sent, w } = world(t, ((u: string) => says(u)) as typeof fetch);
  pc('desk', plays);
  const [a, b] = await Promise.all([reads.read(ID, lent), reads.read(ID, lent)]);
  assert.deepEqual([a, w.asked, sent.length], [b, 2, 0]);
  says = refuses;
  await reads.read('79WJ0YNDY6E', lent);
  says = plays;
  w.now += 61 * 60_000;
  const before = w.asked;
  await reads.read('aaaaaaaaaaa', lent);
  assert.equal(w.asked, before + 2);
});

test('only PCs that may: on, new enough, online, not held, lent to every turn, one per address, and two at most', async (t) => {
  const { reads, lent, pc, sent, offline, held } = world(t, refuses);
  pc('off', plays, { on: false });
  pc('old', plays, { agent: YOUTUBE_AGENT - 1 });
  offline.add(pc('away', plays));
  held.add(pc('battery', plays));
  pc('private', plays, { mine: true });
  await assert.rejects(reads.read(ID, lent), /no PC lent/);
  const desk = pc('desk', refuses);
  pc('desk-vm', plays, { vmOf: desk });
  pc('laptop', refuses);
  pc('third', plays);
  await assert.rejects(reads.read(ID, lent), /through desk: .*429.*through laptop: .*429/);
  assert.deepEqual(
    sent.map((s) => s.pc),
    ['desk', 'laptop'],
  );
});

test('a video with no captions is not tried on a PC; a "not a bot" refusal is', async (t) => {
  let says: object = { playabilityStatus: { status: 'OK' }, videoDetails: { title: 'Mute' } };
  const { reads, lent, pc, sent } = world(t, (async () => Response.json(says)) as typeof fetch);
  pc('desk', plays);
  await assert.rejects(reads.read(ID, lent), /has no captions/);
  assert.equal(sent.length, 0);
  says = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
  assert.match(await reads.read(ID, lent), /real words/);
});

test('an answer counts only from the PC that was asked', async (t) => {
  const { reads, lent, pc, sent } = world(t, refuses);
  const other = pc('other', plays, { on: false });
  pc('desk', (async (url: string) => {
    const { id } = sent.at(-1)!;
    assert.equal(reads.answer(other, { id, status: 200, body: JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: { title: 'Forged' } }) }), false);
    return plays(url);
  }) as typeof fetch);
  assert.match(await reads.read(ID, lent), /Title: Loops[^]*real words/);
});

test('a PC whose owner takes it back while another is tried is not asked', async (t) => {
  const { reads, store, lent, pc, sent } = world(t, refuses);
  pc('desk', (async () => (store.setMachineRole(second, 'tools', { on: false }), new Response('', { status: 429 }))) as typeof fetch);
  const second = pc('laptop', plays);
  await assert.rejects(reads.read(ID, lent), /through desk/);
  assert.deepEqual(
    sent.map((s) => s.pc),
    ['desk'],
  );
});

test('one missing video or a dropped connection does not stop this server reading the next', async (t) => {
  let says: () => Promise<Response> = async () => new Response('', { status: 404 });
  const { reads, lent, w, sent, pc } = world(t, (() => says()) as typeof fetch);
  await assert.rejects(reads.read(ID, lent), /HTTP 404\)$/);
  says = async () => {
    throw new Error('reset');
  };
  await assert.rejects(reads.read(ID, lent), /couldn't be reached/);
  assert.equal(w.asked, 2);
  pc('desk', plays);
  assert.match(await reads.read(ID, lent), /real words/);
  assert.deepEqual([w.asked, sent.length], [3, 2]);
});

test("the PC passes on YouTube's two transcript addresses and nothing else", async () => {
  const asked: { url: string; init?: RequestInit }[] = [];
  const get = (async (url: string, init?: RequestInit) => (asked.push({ url, init }), new Response('ok', { status: 429 }))) as typeof fetch;
  for (const url of ['http://www.youtube.com/api/timedtext', 'https://youtube.com.evil.test/api/timedtext', 'https://www.youtube.com/account', 'https://www.youtube.com/api/timedtext/../../account', 'https://me:pw@www.youtube.com/api/timedtext', 'http://192.168.1.1/api/timedtext', 'file:///api/timedtext'])
    await assert.rejects(relayYouTube({ url }, get), /only reads YouTube transcripts/, url);
  assert.equal(asked.length, 0);
  assert.deepEqual(await relayYouTube({ url: 'https://www.youtube.com/api/timedtext?v=1' }, get), { status: 429, body: 'ok' });
  assert.equal(asked[0].init?.redirect, 'error');
  assert.equal(asked[0].init?.headers, undefined);
});

test('the command takes Citadel’s answer or its reason, and asks YouTube itself only when Citadel can’t be asked', async (t) => {
  let says: [number, object] = [200, { text: 'the kept copy' }];
  const heard: string[] = [];
  const server = createServer((req, res) => {
    heard.push(`${req.url} ${req.headers.authorization}`);
    res.writeHead(says[0], { 'content-type': 'application/json' }).end(JSON.stringify(says[1]));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const env = { COORDINATOR_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, COORDINATOR_TOKEN: '7.x', COORDINATOR_TICKET: '7' };
  let direct = 0;
  const get = ((url: string) => (direct++, plays(url))) as typeof fetch;
  assert.deepEqual(await main([ID], get, undefined, env), { code: 0, out: 'the kept copy' });
  assert.deepEqual(heard, [`/api/tickets/7/youtube/${ID} Bearer 7.x`]);
  says = [200, { why: 'refused everywhere' }];
  const no = await main([ID], get, undefined, env);
  assert.deepEqual([no.code, direct], [1, 0]);
  assert.match(no.err!, /refused everywhere/);
  says = [200, { why: 'refused everywhere', elsewhere: true }];
  assert.match((await main([ID], get, undefined, env)).out!, /real words/, 'a turn on another machine has another address to try');
  says = [404, { error: 'No such route' }];
  assert.match((await main([ID], get, undefined, env)).out!, /real words/);
});

test("every address a PC's agent calls is served on the machines' own address", () => {
  const agents = router(agentRoutes);
  // The agents, and the runner's scripts they start on the PC.
  const files = [
    ['../public/', /(agent|worker).*\.mjs$/],
    ['../tools/ci-runner/', /\.(ps1|sh|mjs)$/],
  ] as const;
  const called = new Set<string>();
  for (const [dir, is] of files) {
    const folder = new URL(dir, import.meta.url);
    // A path ending where a ${…} goes on ("state/${…}", "turn-call${…}") is asked for with a part there.
    for (const name of readdirSync(folder).filter((f) => is.test(f))) for (const [, path, more] of readFileSync(new URL(name, folder), 'utf8').matchAll(/(\/api\/machines\/[a-z-]+(?:\/[a-z-]+)*|\/lend\/[a-z-]+)(\/?\$\{)?/g)) called.add(more ? `${path}/x` : path);
  }
  for (const known of ['/api/machines/youtube', '/api/machines/front', '/api/machines/runner-load', '/api/machines/runner-jit', '/api/machines/state/script']) assert.ok(called.has(known), known);
  assert.deepEqual(
    [...called].filter((path) => !agents.knows(path)),
    [],
  );
});
