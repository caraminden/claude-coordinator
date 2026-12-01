// Minions ask contraptions for data (#2459, src/app-requests.ts). A stand-in app serves /app-api/requests; a stand-in
// `claude -p` calls contraption_request's route mid-turn with its thread token, as the MCP tool does; the app's
// callbacks go to Citadel with its bearer key. The scheme is an ordinary one, not Citadel's.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { verifyIdentity } from '../src/contraptions.ts';
import { bootServer, jsonLines, tempRoot, until, type Booted } from './helpers.ts';
import { mcpOnce } from './mcp-agent.ts';
import { planClaude, standInMandate } from './mandate-stand-in.ts';

const tmp = tempRoot('app-requests-');
const root = tmp.dir;
const fakeClaude = planClaude(root, { route: '/api/contraption-requests/', field: 'app', bodyDefault: {} });

const LIST = [
  { name: 'captures', title: 'Captures', description: 'The latest captures', answers: 'now' },
  { name: 'clips', title: 'Game clips', description: 'Record named moments', input_schema: { type: 'object' }, answers: 'person' },
  { name: 'nopage', title: 'No page', answers: 'person' },
  { name: 'elsewhere', title: 'Elsewhere', answers: 'person' },
  { name: 'refuse', title: 'Refuse', answers: 'now' },
];
const b64 = (s: string) => Buffer.from(s).toString('base64');
const { server: peek, seen } = standInMandate('/apps/peek/app-api/', ({ method, url }, body) => {
  if (method === 'GET' && url === '/apps/peek/app-api/requests') return [200, LIST];
  const sent = body ? JSON.parse(body) : {};
  if (url === '/apps/peek/app-api/requests/captures') return [200, { done: true, note: 'Latest 1', files: [{ name: 'snap.png', data: b64('PNG') }] }];
  if (url === '/apps/peek/app-api/requests/clips') return [202, { waiting: true, open: `/apps/peek/#/requests/${sent.id}`, says: 'Record 1 clip on your PC', steps: ['Equip a shield'] }];
  if (url === '/apps/peek/app-api/requests/nopage') return [202, { waiting: true, says: 'Somewhere' }];
  if (url === '/apps/peek/app-api/requests/elsewhere') return [202, { waiting: true, open: '/apps/mandate/x' }];
  if (url === '/apps/peek/app-api/requests/refuse') return [403, { error: 'not linked: open Peek on your PC' }];
  if (/^\/apps\/peek\/app-api\/requests\/\w+\/rq_\w+\/cancel$/.test(url)) return [200, { ok: true }];
});

let srv: Booted;
let project: { id: number; name: string };
let minion: { id: number; number: number };
let peekKey = '';
let peekPub = '';
let cara = 0;
const people: Record<string, number> = {};
const cookies: Record<string, string> = {};

const turns = () => jsonLines(join(root, 'turns.jsonl'));
const idle = (id = minion.id) =>
  until('the turn to end', async () => {
    const { ticket } = (await srv.call(`/api/tickets/${id}`)).data;
    return ticket.status !== 'running' && ticket.queued === 0;
  });
type Out = { status: number; data: Record<string, unknown> & { error?: string } };
/** Runs `plan` in a turn Cara's message starts; returns what the calls answered. */
async function turn(plan: object[], id = minion.id): Promise<Out[]> {
  writeFileSync(join(root, `plan-${id}.json`), JSON.stringify(plan));
  const n = turns().length;
  await srv.call(`/api/tickets/${id}/messages`, { text: 'get the data' });
  const t = await until('the turn', () => turns().length > n && turns().at(-1));
  writeFileSync(join(root, `plan-${id}.json`), '[]');
  await idle(id);
  return t.out;
}
/** A call the app makes back to Citadel with its key. */
type Row = { id: string; name: string; why: string; says: string; progress: { line: string }; asked: string; from: { minion: number } };
const back = <T = Out['data']>(path: string, body?: object): Promise<{ status: number; data: T }> =>
  fetch(srv.base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${peekKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as T }));
/** Turns whose prompt names request `id`: its wakes. */
const wakesOf = (id: string) => turns().filter((t: { prompt: unknown }) => JSON.stringify(t.prompt).includes(`(${id})`));
const shared = () => join(root, 'data', 'projects', String(project.id), 'shared', 'project');
const ask = (request: string, extra: object = {}) => ({ app: 'peek', body: { request, why: 'So #1 can find the stun bar', args: { n: 1 }, ...extra } });

before(async () => {
  const port = await tmp.serve(peek);
  srv = await bootServer({ root, env: { CLAUDE_BIN: fakeClaude } });
  tmp.track(srv.proc);
  writeFileSync(join(root, 'api'), srv.base);
  const m = await srv.call('/api/contraptions', { name: 'peek', title: 'Peek', port });
  assert.equal(m.status, 201);
  peekPub = readFileSync(join(m.data.keys_dir, 'identity.pub'), 'utf8');
  peekKey = readFileSync(join(m.data.keys_dir, 'contraption.key'), 'utf8');
  cara = (await srv.call('/api/me')).data.id;
  project = (await srv.call('/api/projects', { name: 'Peek Auras' })).data;
  for (const name of ['Josh', 'Dana', 'Olive']) {
    const made = (await srv.call('/api/people', { name })).data;
    people[name] = made.person.id;
    const res = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
    cookies[name] = res.headers.get('set-cookie')!.split(';')[0];
  }
  people.Ada = (await srv.call('/api/people', { name: 'Ada', admin: true })).data.person.id;
  for (const name of ['Josh', 'Olive']) assert.equal((await srv.call(`/api/projects/${project.id}/members`, { person: people[name] })).status, 200);
  for (const id of [cara, people.Josh, people.Dana, people.Ada]) assert.equal((await srv.call(`/api/contraptions/peek/people/${id}`, { enabled: true }, 'PUT')).status, 200);
  minion = (await srv.call(`/api/projects/${project.id}/tickets`, { message: 'start' })).data;
  await idle();
});
after(async () => {
  await tmp.teardown();
});

test("a minion lists the app's requests and gets an instant answer, its files filed under the request's own folder", async () => {
  const n = seen.length;
  const [list, now] = await turn([{ app: 'peek' }, ask('captures')]);
  assert.deepEqual(list, { status: 200, data: { status: 200, answer: LIST } });
  assert.equal(now.status, 200);
  const id = now.data.id as string;
  assert.match(id, /^rq_[0-9a-f]{16}$/);
  assert.deepEqual(now.data, { done: true, id, note: 'Latest 1', files: [`inbox/peek/cara/request-${id}/snap.png`] });
  assert.equal(readFileSync(join(shared(), `inbox/peek/cara/request-${id}/snap.png`), 'utf8'), 'PNG');
  const record = JSON.parse(readFileSync(join(shared(), `inbox/peek/cara/request-${id}/request.json`), 'utf8'));
  assert.deepEqual([record.id, record.app, record.request, record.minion, record.asked, record.answered_by, record.status], [id, 'peek', 'captures', minion.number, 'cara', 'cara', 'answered']);
  const sent = seen.slice(n).find((s) => s.path === '/apps/peek/app-api/requests/captures')!;
  const claims = verifyIdentity(sent.headers['x-citadel-identity'] as string, peekPub, 'peek');
  assert.ok(claims, "signed with Peek's own key");
  assert.deepEqual([claims.sub, claims.from, claims.fromTitle], [cara, `scheme-${project.id}`, 'Peek Auras']);
  assert.deepEqual(JSON.parse(sent.body), { id, args: { n: 1 }, why: 'So #1 can find the stun bar', from: { scheme: 'Peek Auras', minion: minion.number, title: (await srv.call(`/api/tickets/${minion.id}`)).data.ticket.title, link: `/c/#/p/${project.id}/t/${minion.number}` } });
  assert.equal(wakesOf(id).length, 0, 'an instant answer wakes no one: the turn already has it');
});

test("a needs-a-person answer must name a page in the app; the app's refusal passes back; each failed one is told cancel", async () => {
  const n = seen.length;
  const [wait, nopage, elsewhere, refused, unknown] = await turn([ask('clips'), ask('nopage'), ask('elsewhere'), ask('refuse'), ask('nothing')]);
  assert.equal(wait.status, 202);
  const id = wait.data.id as string;
  const open = `/apps/peek/#/requests/${id}`;
  assert.deepEqual(wait.data, { waiting: true, id, says: 'Record 1 clip on your PC', steps: ['Equip a shield'], open, link: `/c/#/apps/peek?to=${encodeURIComponent(open)}`, asked: 'cara' });
  assert.equal(nopage.status, 502);
  assert.match(nopage.data.error!, /needs a person but its answer can't be used: a 202 needs open/);
  assert.match(elsewhere.data.error!, /open must be a path under \/apps\/peek\//);
  assert.deepEqual([refused.status, refused.data.error], [422, 'Peek refused: not linked: open Peek on your PC']);
  assert.deepEqual([unknown.status, unknown.data.error], [404, 'Peek has no request "nothing": it takes captures, clips, nopage, elsewhere, refuse']);
  await until('the failed ones told cancel', () => seen.slice(n).filter((s) => s.path.endsWith('/cancel')).length === 2);
  // Open: only the waiting one.
  const [mine] = await turn([{ app: 'peek', body: { open: true } }]);
  assert.deepEqual(
    (mine.data.requests as { id: string; status: string; open: string }[]).map((r) => [r.id, r.status, r.open]),
    [[id, 'open', open]],
  );
  await turn([{ app: 'peek', body: { cancel: id } }]);
});

test('the app answers a waiting request: progress, then two answers race, one wins and the sealed minion wakes once', async () => {
  const [wait] = await turn([ask('clips')]);
  const id = wait.data.id as string;
  assert.equal((await srv.call(`/api/tickets/${minion.id}`, { state: 'parked', note: 'waiting on Cara: 1 clip in Peek' }, 'PATCH')).status, 200);
  assert.deepEqual(await back(`/api/contraptions/requests/${id}/progress`, { line: '1 of 2 clips taken', done: 1, of: 2 }), { status: 200, data: { kept: true } });
  assert.deepEqual(await back(`/api/contraptions/requests/${id}/progress`, { line: 'again' }), { status: 200, data: { kept: false } }, 'one a second');
  const rebuilt = await back<Row[]>(`/api/contraptions/requests?person=${cara}`);
  const row = rebuilt.data.find((r) => r.id === id)!;
  assert.deepEqual([row.name, row.why, row.says, row.progress.line, row.asked, row.from.minion], ['clips', 'So #1 can find the stun bar', 'Record 1 clip on your PC', '1 of 2 clips taken', 'cara', minion.number]);
  assert.deepEqual((await back<Row[]>(`/api/contraptions/requests?person=${people.Josh}`)).data, [], "Josh isn't asked");

  const n = turns().length;
  const answers = await Promise.all(['one', 'two'].map((x) => back(`/api/contraptions/requests/${id}/answer`, { note: `Took ${x} tries`, files: [{ name: 'heavy-stun.peekclip', data: b64(`CLIP ${x}`) }] })));
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
  const won = answers.find((a) => a.status === 200)!;
  assert.deepEqual(won.data.files, [`inbox/peek/cara/request-${id}/heavy-stun.peekclip`]);
  assert.match(String(answers.find((a) => a.status === 409)!.data.error), /has already ended: answered/);
  const woke = await until('the wake', () => turns().length > n && wakesOf(id).length > 0 && wakesOf(id));
  await idle();
  assert.equal(wakesOf(id).length, 1, 'one wake for two answers');
  const text = JSON.stringify(woke[0].prompt);
  assert.match(text, new RegExp(`Peek answered your request \\\\"Game clips\\\\" \\(${id}\\), for Cara at `));
  assert.match(text, new RegExp(`1 file in inbox/peek/cara/request-${id}/: heavy-stun.peekclip \\(\\d+ B\\)`));
  assert.equal((await srv.call(`/api/tickets/${minion.id}`)).data.ticket.state, null, 'the wake cleared the seal');
  assert.equal((await back(`/api/contraptions/requests/${id}/decline`, { reason: 'late' })).status, 409);
});

test('a declined request wakes the minion with the reason', async () => {
  const [wait] = await turn([ask('clips')]);
  const id = wait.data.id as string;
  assert.equal((await back(`/api/contraptions/requests/${id}/decline`, {})).status, 400);
  assert.equal((await back(`/api/contraptions/requests/${id}/decline`, { reason: 'No warcry on this character' })).status, 200);
  const woke = await until('the wake', () => wakesOf(id).length > 0 && wakesOf(id));
  await idle();
  assert.match(JSON.stringify(woke[0].prompt), /Peek: Cara declined your request \\"Game clips\\" .*No warcry on this character/);
  assert.equal((await back('/api/contraptions/requests/rq_0000000000000000/answer', { note: 'x' })).status, 404);
});

test("an answer Citadel can't file still wakes the minion, once", async () => {
  const [wait] = await turn([ask('clips')]);
  const id = wait.data.id as string;
  mkdirSync(join(shared(), 'inbox/peek/cara'), { recursive: true });
  writeFileSync(join(shared(), `inbox/peek/cara/request-${id}`), 'a file where the folder goes');
  const got = await back(`/api/contraptions/requests/${id}/answer`, { files: [{ name: 'a.peekclip', data: b64('CLIP') }] });
  assert.equal(got.status, 500);
  assert.match(String(got.data.error), /Answer taken, but Citadel couldn't file it/);
  const woke = await until('the wake', () => wakesOf(id).length > 0 && wakesOf(id));
  await idle();
  assert.match(JSON.stringify(woke[0].prompt), /but Citadel couldn't file the answer/);
  assert.equal((await back(`/api/contraptions/requests/${id}/answer`, { note: 'again' })).status, 409);
  assert.equal(wakesOf(id).length, 1);
});

test('ask: a named member, or refused with which; "anyone" goes to the first who claims it', async () => {
  const [josh, nobody, dana, olive, bad, ada] = await turn([ask('clips', { ask: 'josh' }), ask('clips', { ask: 'ghost' }), ask('clips', { ask: 'dana' }), ask('clips', { ask: 'olive' }), ask('clips', { ask: 7 }), ask('clips', { ask: 'ada' })]);
  assert.deepEqual([josh.status, josh.data.asked], [202, 'josh']);
  assert.deepEqual([nobody.status, nobody.data.error], [404, 'No one has the login ghost']);
  assert.deepEqual([dana.status, dana.data.error], [403, "Dana isn't a member of Peek Auras"]);
  assert.deepEqual([olive.status, olive.data.error], [403, "Olive doesn't have Peek enabled"]);
  assert.equal(bad.status, 400);
  assert.deepEqual([ada.status, ada.data.error], [403, "Ada isn't a member of Peek Auras"], 'an admin is no member');
  assert.equal((await back(`/api/contraptions/requests/${josh.data.id}/answer?person=${cara}`, { note: 'mine' })).status, 403, 'only Josh answers his');

  const n = seen.length;
  const [any] = await turn([ask('clips', { ask: 'anyone' })]);
  const id = any.data.id as string;
  assert.equal(any.data.asked, 'anyone');
  assert.equal(JSON.parse(seen.slice(n).find((s) => s.path === '/apps/peek/app-api/requests/clips')!.body).anyone, true);
  for (const who of [cara, people.Josh])
    assert.ok(
      (await back<Row[]>(`/api/contraptions/requests?person=${who}`)).data.some((r) => r.id === id),
      'both see it',
    );
  assert.equal((await back(`/api/contraptions/requests/${id}/answer`, { note: 'x' })).status, 400, 'anyone: say who');
  assert.equal((await back(`/api/contraptions/requests/${id}/claim?person=${people.Dana}`, {})).status, 403, 'Dana is no member');
  assert.equal((await back(`/api/contraptions/requests/${id}/claim?person=${people.Ada}`, {})).status, 403, 'nor is an admin outside the scheme');
  assert.deepEqual(await back(`/api/contraptions/requests/${id}/claim?person=${people.Josh}`, {}), { status: 200, data: { id, claimed_by: 'josh' } });
  assert.deepEqual(await back(`/api/contraptions/requests/${id}/answer?person=${cara}`, { note: 'x' }), { status: 409, data: { error: 'Josh is on it' } });
  assert.ok(!(await back<Row[]>(`/api/contraptions/requests?person=${cara}`)).data.some((r) => r.id === id), 'gone from the others once claimed');
  assert.equal((await back(`/api/contraptions/requests/${id}/answer?person=${people.Josh}`, { note: 'Done it' })).status, 200);
  await until('the wake', () => wakesOf(id).length);
  await idle();
  assert.ok(existsSync(join(shared(), `inbox/peek/josh/request-${id}/request.json`)), "a note-only answer still keeps the request's record");
});

type Card = {
  id: string;
  status: string;
  says: string | null;
  why: string;
  appTitle: string;
  asked: { login: string } | null;
  claimed: { login: string } | null;
  open: string | null;
  progress: { line: string } | null;
  files: string[];
  note: string | null;
  endedBy: string | null;
  how: string | null;
  instant?: boolean;
  taken?: boolean;
};
type Ev = { id: number; kind: string; data: string };
/** Request `id`'s card in the minion's chat as stored, and the request_results sent after it. */
async function cardOf(id: string) {
  const evs = (await srv.call(`/api/tickets/${minion.id}/events?after=0`)).data as Ev[];
  const mine = (kind: string) => evs.filter((e) => e.kind === kind && (JSON.parse(e.data) as Card).id === id);
  return { event: mine('request')[0], card: mine('request').map((e) => JSON.parse(e.data) as Card)[0], results: mine('request_result').map((e) => JSON.parse(e.data) as Card) };
}
type Item = { kind: string; key: string; eventId?: number; card: Card };
const needsYou = async (who?: string) => ((await (who ? srv.as({ cookie: cookies[who] }) : srv.call)(`/api/projects/${project.id}/inbox`)).data.items as Item[]).filter((i) => i.kind === 'request');
const railCount = async () => ((await srv.call('/api/contraptions/mine')).data as { name: string; requests?: number }[]).find((c) => c.name === 'peek')?.requests ?? 0;
const onCard = (id: string, action: string, body: object = {}, who?: string) => (who ? srv.as({ cookie: cookies[who] }) : srv.call)(`/api/tickets/${minion.id}/requests/${id}/${action}`, body);

test("a request's card: one line for an instant answer; a waiting one moves in the chat, counts in Needs-you and the rail, and Upload instead answers it", async () => {
  const [now, wait] = await turn([ask('captures'), ask('clips')]);
  const instant = (await cardOf(now.data.id as string)).card;
  assert.deepEqual([instant.instant, instant.status, instant.files], [true, 'answered', [`inbox/peek/cara/request-${now.data.id}/snap.png`]]);
  const id = wait.data.id as string;
  const { event, card } = await cardOf(id);
  assert.deepEqual([card.status, card.appTitle, card.says, card.why, card.asked?.login, card.open], ['open', 'Peek', 'Record 1 clip on your PC', 'So #1 can find the stun bar', 'cara', `#/apps/peek?to=${encodeURIComponent(`/apps/peek/#/requests/${id}`)}`]);
  assert.deepEqual(
    (await needsYou()).map((i) => [i.key, i.eventId, i.card.taken]),
    [[`request:${id}`, event.id, false]],
  );
  assert.ok(!(await needsYou('Josh')).some((i) => i.key === `request:${id}`), "not Josh's");
  assert.equal(await railCount(), 1);
  assert.equal((await srv.call(`/api/tickets/${minion.id}`, { state: 'parked', note: 'waiting on Cara' }, 'PATCH')).status, 200);
  assert.equal((await needsYou()).length, 1, 'it counts while the minion is sealed');
  assert.equal((await srv.call(`/api/tickets/${minion.id}/sleep`, { asleep: true })).status, 200);
  assert.deepEqual([(await needsYou()).length, await railCount()], [0, 0], 'asleep, it leaves Needs-you and the rail alike');
  assert.equal((await srv.call(`/api/tickets/${minion.id}/sleep`, { asleep: false })).status, 200);
  assert.equal(await railCount(), 1);

  assert.equal((await back(`/api/contraptions/requests/${id}/progress`, { line: '1 of 2 clips taken', done: 1, of: 2 })).status, 200);
  assert.equal((await cardOf(id)).results.at(-1)?.progress?.line, '1 of 2 clips taken', 'progress moves the card');
  assert.equal((await onCard(id, 'upload', { files: [] })).status, 400, 'Upload instead needs a file');
  assert.equal((await onCard(id, 'shout')).status, 404);
  const n = seen.length;
  const up = await onCard(id, 'upload', { files: [{ name: 'clip.peekclip', data: b64('CLIP') }], note: 'by hand' });
  assert.equal(up.status, 200);
  assert.deepEqual([up.data.status, up.data.how, up.data.endedBy, up.data.files, up.data.note], ['answered', 'citadel', 'Cara', [`inbox/peek/cara/request-${id}/clip.peekclip`], 'by hand']);
  assert.equal(readFileSync(join(shared(), `inbox/peek/cara/request-${id}/clip.peekclip`), 'utf8'), 'CLIP');
  assert.equal((await onCard(id, 'upload', { files: [{ name: 'again', data: b64('x') }] })).status, 409, 'the first end wins');
  await until('the app told', () => seen.slice(n).some((s) => s.path === `/apps/peek/app-api/requests/clips/${id}/cancel` && JSON.parse(s.body).why === 'answered in Citadel'));
  await until('the wake', () => wakesOf(id).length);
  await idle();
  assert.equal(wakesOf(id).length, 1);
  assert.match(JSON.stringify(wakesOf(id)[0].prompt), /Cara answered your request \\"Game clips\\" \(rq_\w+\) to Peek in Citadel \(Upload instead\)/);
  assert.equal((await cardOf(id)).card.status, 'answered', "the chat's card is rewritten, for a reload");
  assert.deepEqual([await needsYou(), await railCount()], [[], 0]);
});

test('Can\'t do it and Cancel from the card wake the minion; an "anyone" one someone claimed says so in the others\' Needs-you without counting', async () => {
  const [a, b, any] = await turn([ask('clips'), ask('clips'), ask('clips', { ask: 'anyone' })]);
  assert.equal((await onCard(a.data.id as string, 'decline', {}, 'Josh')).status, 400, 'a reason is required');
  assert.equal((await onCard(a.data.id as string, 'decline', { reason: 'x' }, 'Dana')).status, 404, "Dana is no member: the minion isn't hers to see");
  const no = await onCard(a.data.id as string, 'decline', { reason: 'No shield on this character' }, 'Josh');
  assert.deepEqual([no.status, no.data.status, no.data.note, no.data.endedBy], [200, 'declined', 'No shield on this character', 'Josh'], 'any member may');
  const off = await onCard(b.data.id as string, 'cancel');
  assert.deepEqual([off.data.status, off.data.how], ['cancelled', 'citadel']);
  const id = any.data.id as string;
  assert.ok(
    (await needsYou('Josh')).some((i) => i.key === `request:${id}` && !i.card.taken),
    "an anyone one is in each eligible member's",
  );
  assert.equal((await back(`/api/contraptions/requests/${id}/claim?person=${people.Josh}`, {})).status, 200);
  assert.equal((await cardOf(id)).results.at(-1)?.claimed?.login, 'josh');
  assert.deepEqual(
    (await needsYou()).map((i) => [i.key, i.card.taken, i.card.claimed?.login]),
    [[`request:${id}`, true, 'josh']],
  );
  const badge = async () => ((await srv.call('/api/projects')).data as { id: number; inbox: number }[]).find((p) => p.id === project.id)?.inbox;
  assert.equal(await badge(), 0, "Cara's badge doesn't count Josh's claim");
  assert.equal(await railCount(), 0, "Cara's rail doesn't count Josh's");
  await until('both wakes', () => wakesOf(a.data.id as string).length && wakesOf(b.data.id as string).length);
  await idle();
  assert.match(JSON.stringify(wakesOf(a.data.id as string)[0].prompt), /Josh declined your request .* in Citadel at .*No shield on this character/);
  assert.match(JSON.stringify(wakesOf(b.data.id as string)[0].prompt), /Cara cancelled your request/);
  await turn([{ app: 'peek', body: { cancel: id } }]);
});

test("the minion cancels its own; a dismissed minion's open requests are cancelled, the app told, nobody woken", async () => {
  const [a, b] = await turn([ask('clips'), ask('clips')]);
  const n = seen.length;
  const [cancel, again] = await turn([
    { app: 'peek', body: { cancel: a.data.id } },
    { app: 'peek', body: { cancel: a.data.id } },
  ]);
  assert.deepEqual(cancel, { status: 200, data: { cancelled: a.data.id } });
  assert.equal(again.status, 409);
  await until('the app told', () => seen.slice(n).some((s) => s.path === `/apps/peek/app-api/requests/clips/${a.data.id}/cancel` && JSON.parse(s.body).why === 'cancelled'));

  const before = turns().length;
  assert.equal((await srv.call(`/api/tickets/${minion.id}/status`, { status: 'closed' })).status, 200);
  await until('the app told of the dismissal', () => seen.slice(n).some((s) => s.path === `/apps/peek/app-api/requests/clips/${b.data.id}/cancel`));
  assert.equal((await back(`/api/contraptions/requests/${b.data.id}/answer`, { note: 'late' })).status, 409);
  assert.equal((await back<Row[]>(`/api/contraptions/requests?person=${cara}`)).data.length, 0, 'nothing open is left');
  assert.equal(turns().length, before, 'nobody woken');
});

test('the contraption_request tool says what came back', async () => {
  const answers: Record<string, unknown> = {
    '{}': { status: 200, answer: LIST.slice(1, 2) },
    '{"request":"captures"}': { done: true, id: 'rq_1', note: 'Latest 1', files: ['inbox/peek/cara/request-rq_1/snap.png'] },
    '{"request":"clips"}': { waiting: true, id: 'rq_2', says: 'Record 1 clip', open: '/apps/peek/#/r', link: '/c/#/apps/peek?to=x', asked: 'cara' },
    '{"open":true}': { requests: [] },
    '{"cancel":"rq_2"}': { cancelled: 'rq_2' },
  };
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const app = req.url!.split('/').at(-1);
      if (app === 'none') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":404,"answer":"Not found"}');
      if (app === 'listed') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ requests: [{ id: 'rq_3', title: 'Game clips', asked: 'cara', claimed_by: null, status: 'open', open: '/apps/listed/#/r(1)', says: null, progress: null, at: '2026-11-29T12:00:00Z' }] }));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answers[body]));
    });
  });
  const tool = tempRoot('app-requests-tool-');
  const port = await tool.serve(api);
  const env = { COORDINATOR_API: `http://127.0.0.1:${port}`, COORDINATOR_TOKEN: 't', COORDINATOR_PROJECT: '1', COORDINATOR_TICKET: '1', COORDINATOR_ROLE: 'thread' };
  const call = async (args: object) => (await mcpOnce(env, 'tools/call', { name: 'contraption_request', arguments: args }, tool.track)).content[0].text as string;
  try {
    assert.equal(await call({ app: 'peek' }), `- clips (Game clips), answers person: Record named moments\n  input: {"type":"object"}`);
    assert.equal(await call({ app: 'peek', request: 'captures' }), 'peek answered at once (rq_1). Note: "Latest 1"\nFiles, in this scheme\'s shared folder: inbox/peek/cara/request-rq_1/snap.png');
    const waiting = await call({ app: 'peek', request: 'clips' });
    assert.match(waiting, /^peek needs cara to do something there \(rq_2\): "Record 1 clip"\./);
    // kit/hooks/answer-check.ts reads "posted a request card" in this answer as the by-hand step's card (#2551).
    assert.match(waiting, /Citadel already posted a request card for it in this chat and a Needs-you row for cara/, 'names the card Citadel posts');
    assert.match(waiting, /don't post a card of your own/, 'says not to post another');
    assert.ok(waiting.includes('[Open the request in peek](#/apps/peek?to=x)'), 'hands back a ready-made markdown link');
    assert.doesNotMatch(waiting, /(^|[^(])\/c\/#\//, 'no bare /c/#/ path to paste');
    assert.match(waiting, /woken with one message/);
    assert.equal(await call({ app: 'peek', open: true }), 'No open requests of yours in peek.');
    assert.match(await call({ app: 'listed', open: true }), /\n  its page, as a link: \[Open the request in listed\]\(#\/apps\/listed\?to=%2Fapps%2Flisted%2F%23%2Fr%281%29\)$/);
    assert.equal(await call({ app: 'peek', cancel: 'rq_2' }), 'Cancelled rq_2; peek is told.');
    assert.equal(await call({ app: 'none' }), 'none takes no requests: it has no /app-api/requests.');
  } finally {
    await tool.teardown();
  }
});
