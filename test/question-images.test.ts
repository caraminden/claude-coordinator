import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { judged, bootServer, jsonLines, withoutTurnNote, until, stopProcs, stopTurns, ok, type Booted, fakeClaude } from './helpers.ts';

// Option pictures on question cards and comments on files, through the real server. A stand-in
// `claude -p` records each turn's prompt, folder and thread token, then ends the turn.
const root = mkdtempSync(join(tmpdir(), 'question-images-'));
const procs: ChildProcess[] = [];
// The server writes into root until it exits, and its exit handler deletes its run/mcp-<pid> folder, so wait for that.
after(async () => {
  await stopProcs(procs);
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});

const fake = fakeClaude(root, { log: { path: join(root, 'turns.jsonl'), record: 'JSON.stringify({ prompt: JSON.parse(line), cwd: process.cwd(), token: process.env.COORDINATOR_TOKEN, shared: process.env.COORDINATOR_SHARED_DIR, files: process.env.COORDINATOR_FILES_DIR })' } });

let base = '';
let cookie = '';

let srv: Booted;
// The parts of the API's answers these tests read.
type Event = { kind: string; data: string };
const call = async <T = unknown>(path: string, opts: { method?: string; body?: unknown; token?: string } = {}): Promise<T> => ok(await (opts.token ? srv.as({ token: opts.token }) : srv.call)(path, opts.body || undefined, opts.method ?? 'GET'));

const turns = () => jsonLines(join(root, 'turns.jsonl'));
// The token the minion's latest turn holds: each turn's token dies when the next turn starts.
const live = () =>
  turns()
    .filter((t) => t.token.startsWith(`${ticket.id}.`))
    .at(-1).token;
const idle = (id: number) => until('the turn to end', async () => (await call<{ ticket: { status: string } }>(`/api/tickets/${id}`)).ticket.status !== 'running');

let ticket: { id: number };
let turn: { shared: string; files: string; cwd: string; token: string };
let shared = '';

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake } });
  base = srv.base;
  cookie = srv.cookie;
  procs.push(srv.proc);
  const project = await call<{ id: number }>('/api/projects', { method: 'POST', body: { name: 'P' } });
  ticket = await call<{ id: number }>(`/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'draw three takes' } });
  [turn] = await until('the first turn', () => turns().length >= 1 && turns());
  await idle(ticket.id);
  shared = join(root, 'data', 'projects', String(project.id), 'shared', String(ticket.id));
  assert.equal(turn.shared, join(root, 'data', 'projects', String(project.id), 'shared', 'project'));
  assert.equal(turn.files, shared);
  mkdirSync(join(turn.cwd, 'takes'), { recursive: true });
  mkdirSync(shared, { recursive: true });
  for (const f of [join(turn.cwd, 'takes/a.png'), join(turn.cwd, 'takes/b.gif'), join(turn.cwd, 'report.md'), join(shared, 'c.mp4'), join(root, 'secret.png')]) writeFileSync(f, 'x');
});

const ask = (images: (string | undefined)[]) =>
  call<{ id: number }>(`/api/tickets/${ticket.id}/questions`, {
    method: 'POST',
    token: live(),
    body: { questions: [{ question: 'Which take?', options: images.map((image, i) => ({ label: `Take ${i + 1}`, ...(image ? { image } : {}), ...(i ? { why_not: 'Busier' } : { recommended: true }) })) }] },
  });

test("a question card keeps option pictures from the thread's folders", async () => {
  judged(root, ticket.id); // the card needs a fresh judge (#3000)
  const { id } = await ask(['takes/a.png', join(turn.cwd, 'takes/b.gif'), join(shared, 'c.mp4'), undefined]);
  const card = (await call<Event[]>(`/api/tickets/${ticket.id}/events?after=0`)).find((e) => e.kind === 'question' && JSON.parse(e.data).id === id)!;
  assert.deepEqual(
    JSON.parse(card.data).questions[0].options.map((o: { image?: string }) => o.image),
    ['takes/a.png', join(turn.cwd, 'takes/b.gif'), join(shared, 'c.mp4'), undefined],
  );
  const res = await fetch(`${base}/api/tickets/${ticket.id}/file?path=${encodeURIComponent('takes/a.png')}`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
});

test('a question card refuses pictures outside those folders, missing or not pictures', async () => {
  await assert.rejects(ask(['takes/a.png', '../../../../secret.png']), /400 Question 1 option 2 image must be a file in your working directory or shared folder/);
  await assert.rejects(ask([join(root, 'secret.png'), 'takes/a.png']), /400 Question 1 option 1 image must be a file/);
  await assert.rejects(ask(['takes/none.png', 'takes/a.png']), /400 .*must be a file/);
  await assert.rejects(ask(['report.md', 'takes/a.png']), /400 .*must be an image/);
  await assert.rejects(ask(['/etc/passwd', 'takes/a.png']), /400 .*must be an image/);
});

const askWith = (options: object[], multiSelect = false) =>
  call<{ id: number }>(`/api/tickets/${ticket.id}/questions`, {
    method: 'POST',
    token: live(),
    body: { not_duplicate: true, questions: [{ question: 'Tabs or list?', multiSelect, options }] },
  });

test('every question on a card recommends an option', async () => {
  await assert.rejects(
    askWith([
      { label: 'Tabs', why_not: 'Slower' },
      { label: 'List', why_not: 'Slower' },
    ]),
    /400 Question 1 needs a recommended option/,
  );
  await assert.rejects(
    askWith([
      { label: 'Tabs', recommended: true },
      { label: 'List', recommended: true },
    ]),
    /400 Question 1 recommends 2 options; mark just one/,
  );
  await askWith(
    [
      { label: 'Tabs', recommended: true },
      { label: 'List', recommended: true },
      { label: 'Both', why_not: 'Slower' },
    ],
    true,
  );
  // A label that says "(Recommended)" itself becomes the flag, so the card doesn't show the words twice.
  const { id } = await askWith([
    { label: 'Tabs', why_not: 'Slower' },
    { label: 'List (Recommended)', why_not: 'Slower' },
  ]);
  const card = (await call<Event[]>(`/api/tickets/${ticket.id}/events?after=0`)).find((e) => e.kind === 'question' && JSON.parse(e.data).id === id)!;
  assert.deepEqual(JSON.parse(card.data).questions[0].options, [
    { label: 'Tabs', why_not: 'Slower' },
    { label: 'List', recommended: true },
  ]);
});

test('a comment on a file is a chat message from the person that wakes the thread', async () => {
  const before = turns().length;
  await call(`/api/tickets/${ticket.id}/comments`, { method: 'POST', body: { path: 'report.md', text: 'Shorter, please.', quote: 'The long intro' } });
  const next = (await until("the comment's turn", () => turns().length > before && turns())).at(-1);
  assert.deepEqual(withoutTurnNote(next.prompt.message.content), [{ type: 'text', text: '[Cara on report.md]: > The long intro\n\nShorter, please.' }]);
  const message = (await call<Event[]>(`/api/tickets/${ticket.id}/events?after=0`)).filter((e) => e.kind === 'user_message').at(-1)!;
  assert.deepEqual(JSON.parse(message.data), { author: 'Cara', text: '> The long intro\n\nShorter, please.', comment: { path: 'report.md', about: 'report.md' } });
  await idle(ticket.id);
});

test('comments only on files the thread may show, and only from people', async () => {
  await assert.rejects(call(`/api/tickets/${ticket.id}/comments`, { method: 'POST', body: { path: '../../../../secret.png', text: 'x' } }), /404/);
  await assert.rejects(call(`/api/tickets/${ticket.id}/comments`, { method: 'POST', body: { path: 'report.md', text: ' ' } }), /400/);
  await assert.rejects(call(`/api/tickets/${ticket.id}/comments`, { method: 'POST', token: live(), body: { path: 'report.md', text: 'x' } }), /403/);
});

test('a thread can message its coordinator, which wakes with the thread named', async () => {
  const before = turns().length;
  await call(`/api/tickets/${ticket.id}/coordinator`, { method: 'POST', token: live(), body: { text: 'Send #2 the handoff', need: 'ask' } });
  const next = (await until("the coordinator's turn", () => turns().length > before && turns())).at(-1);
  assert.match(withoutTurnNote(next.prompt.message.content)[0].text, /^\[#1 .+\]: Send #2 the handoff$/);
  assert.notEqual(next.token, turn.token);
  // Let the coordinator's turn end here, or its wind-down writes into root while after() deletes it.
  await idle(Number(next.token.split('.')[0]));
  await assert.rejects(call(`/api/tickets/${ticket.id}/coordinator`, { method: 'POST', body: { text: 'x' } }), /403/);
  await assert.rejects(call(`/api/tickets/${ticket.id}/coordinator`, { method: 'POST', token: next.token, body: { text: 'x' } }), /403/);
});

test('need (#851): a fyi to the coordinator is held mail that starts no turn; a missing need is refused', async () => {
  const before = turns().length;
  const r = await call<{ mail: boolean }>(`/api/tickets/${ticket.id}/coordinator`, { method: 'POST', token: live(), body: { text: 'landed, nothing needed', need: 'fyi', wake: true } });
  assert.equal(r.mail, true);
  await assert.rejects(call(`/api/tickets/${ticket.id}/coordinator`, { method: 'POST', token: live(), body: { text: 'x' } }), /400 need is required/);
  // An older client's urgent changes nothing (#1603): a fyi is still held mail, not refused.
  assert.equal((await call<{ mail: boolean }>(`/api/tickets/${ticket.id}/coordinator`, { method: 'POST', token: live(), body: { text: 'x', need: 'fyi', urgent: true } })).mail, true);
  assert.equal(turns().length, before);
  const evs = (await call<Event[]>(`/api/tickets/${ticket.id}/events?after=0`)).map((e) => ({ kind: e.kind, data: JSON.parse(e.data) }));
  assert.ok(evs.some((e) => e.kind === 'note' && e.data.need === 'fyi'));
});

test("a zip in the thread's folders is served as a download, never shown", async () => {
  writeFileSync(join(shared, 'Game build.zip'), 'PK');
  const res = await fetch(`${base}/api/tickets/${ticket.id}/file?path=${encodeURIComponent(join(shared, 'Game build.zip'))}`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.equal(res.headers.get('content-disposition'), "attachment; filename*=UTF-8''Game%20build.zip");
});

test("an apk in the thread's folders downloads with Android's type, so a phone offers to install it", async () => {
  writeFileSync(join(shared, 'app-release.apk'), 'PK');
  const res = await fetch(`${base}/api/tickets/${ticket.id}/file?path=${encodeURIComponent(join(shared, 'app-release.apk'))}`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.equal(res.headers.get('content-disposition'), "attachment; filename*=UTF-8''app-release.apk");
});
