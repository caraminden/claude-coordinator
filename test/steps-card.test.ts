import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cardLabel } from '../src/card-links.ts';
import { type Steps, stepsText } from '../src/step-card.ts';
import { bootServer, fakeClaude, jsonLines, ok, PROMPT_AND_TOKEN, stopProcs, tempRoot, until, type Booted } from './helpers.ts';

// A steps card (#2847): Worked is kept on the card and costs no turn; the last one, or Something's off, wakes the minion once.
const tmp = tempRoot('steps-card-');
const root = tmp.dir;
const procs: ChildProcess[] = [];
after(async () => {
  await stopProcs(procs);
  await tmp.teardown();
});
const fake = fakeClaude(root, { log: { path: join(root, 'turns.jsonl'), record: PROMPT_AND_TOKEN } });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let srv: Booted;
let ticket: { id: number; number: number; project_id: number };
type Ev = { id: number; kind: string; data: string };
const call = async (path: string, opts: { body?: unknown; token?: string } = {}) => ok(await (opts.token ? srv.as({ token: opts.token }) : srv.call)(path, opts.body || undefined, opts.body ? 'POST' : 'GET'));
const turns = () => jsonLines(join(root, 'turns.jsonl')) as { prompt: unknown; token: string }[];
const live = () => turns().at(-1)!.token;
const idle = () => until('the turn to end', async () => (await call(`/api/tickets/${ticket.id}`)).ticket.status !== 'running');
const step = (title: string, more = {}) => ({ title, do: `Do ${title}`, see: `See ${title}`, ...more });
const post = (body: object) => call(`/api/tickets/${ticket.id}/steps`, { token: live(), body });
const press = (cardId: string, i: number, more: object = { worked: true }) => call(`/api/tickets/${ticket.id}/step`, { body: { cardId, step: i, ...more } });
const cardData = async (id: string) => {
  const events: Ev[] = await call(`/api/tickets/${ticket.id}/events?after=0`);
  return events
    .filter((e) => e.kind === 'question')
    .map((e) => JSON.parse(e.data))
    .find((d) => d.id === id);
};
const openLabels = async () => (await call(`/api/tickets/${ticket.id}`)).ticket.open_cards.map((c: { label: string }) => c.label);

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake } });
  procs.push(srv.proc);
  const project = await call('/api/projects', { body: { name: 'Peek' } });
  ticket = await call(`/api/projects/${project.id}/tickets`, { body: { message: 'test it' } });
  await until('the first turn', () => turns().length >= 1);
  await idle();
});

test('three steps that work cost one turn, and the card keeps each tick meanwhile', async () => {
  const { id } = await post({ title: 'Does it survive alt-tab?', why: 'It broke before', unblocks: [ticket.number], steps: [step('one'), step('two'), step('three')] });
  const before = turns().length;
  assert.deepEqual(await openLabels(), ['Does it survive alt-tab? (0 of 3 done)']);
  await press(id, 0, { worked: true, images: [{ mediaType: 'image/png', data: PNG }] });
  await press(id, 1);
  assert.deepEqual(await openLabels(), ['Does it survive alt-tab? (2 of 3 done)']);
  const mid = await cardData(id);
  assert.equal(mid.steps.list[0].worked.images.length, 1);
  assert.equal(mid.steps.list[2].worked, undefined);
  assert.equal(turns().length, before, 'no turn yet');
  await assert.rejects(press(id, 1), /409 .* already ticked step 2/);
  await press(id, 2);
  await until('the one turn', () => turns().length === before + 1);
  await idle();
  const prompt = JSON.stringify(turns().at(-1)!.prompt);
  assert.match(prompt, /all 3 steps worked/);
  assert.match(prompt, /1\. one: worked \(1 attached\)/);
  assert.ok(prompt.includes('"image"') || prompt.includes('.png'), 'the picture from step 1 goes along');
  assert.deepEqual(await openLabels(), []);
  await assert.rejects(press(id, 2), /409 /);
  assert.equal(turns().length, before + 1);
});

test("Something's off reaches the minion right away, and its next card carries on from that step", async () => {
  const { id, href } = await post({ title: 'Does it start?', why: 'New build', steps: [step('install'), step('open'), step('close')] });
  const before = turns().length;
  await press(id, 0);
  await assert.rejects(press(id, 1, {}), /400 Say what's off/);
  await assert.rejects(press(id, 2), /409 Step 2 comes first/);
  await assert.rejects(post({ continues: id }), /409 That steps card is still open/);
  await press(id, 1, { note: 'It shows a black window' });
  await until('the turn', () => turns().length === before + 1);
  await idle();
  const prompt = JSON.stringify(turns().at(-1)!.prompt);
  assert.match(prompt, /something's off at step 2 of 3/);
  assert.match(prompt, /It shows a black window/);
  assert.deepEqual(await openLabels(), [], 'it waits on the minion now, not a person');
  const next = await post({ continues: href, changed: 'The window draws at once' });
  const data = await cardData(next.id);
  assert.equal(data.steps.title, 'Does it start?');
  assert.equal(data.steps.changed, 'The window draws at once');
  assert.ok(data.steps.list[0].worked, 'what worked stays ticked');
  assert.equal(data.steps.list[1].off, undefined);
  assert.deepEqual(await openLabels(), ['Does it start? (1 of 3 done)']);
  await call(`/api/tickets/${ticket.id}/dismiss`, { body: { cardId: next.id } });
  assert.deepEqual(await openLabels(), []);
  await until('the dismissal turn', () => turns().length === before + 2);
  await idle();
});

test('two people pressing Worked on one step at once: one tick, one refusal', async () => {
  const { id } = await post({ title: 'Race', why: 'Both test', steps: [step('a'), step('b'), step('c')] });
  const done = await Promise.allSettled([press(id, 0), press(id, 0)]);
  assert.deepEqual(done.map((d) => d.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual(await openLabels(), ['Race (1 of 3 done)']);
  await assert.rejects(call(`/api/tickets/${ticket.id}/answer`, { body: { questionId: id, answers: [] } }), /409 This card is answered step by step/);
});

test('what a call gets wrong is refused with the fix', async () => {
  const base = { title: 'T', why: 'W' };
  await assert.rejects(post({ ...base, steps: [] }), /400 steps must be a list of 1 to 12/);
  await assert.rejects(post({ ...base, steps: Array(13).fill(step('x')) }), /400 steps must be a list of 1 to 12/);
  await assert.rejects(post({ ...base, steps: [{ title: 'x', do: 'y' }] }), /400 Step 1 see/);
  await assert.rejects(post({ ...base, steps: [step('x', { do: 'Run\n```\nls\n```' })] }), /400 Step 1 has a code block with no tag/);
  await assert.rejects(post({ ...base, unblocks: [9999], steps: [step('x')] }), /400 unblocks: no minion #9999/);
  await assert.rejects(post({ ...base, steps: [step('x', { image: '/etc/passwd.png' })] }), /400 Step 1 image/);
  await assert.rejects(call(`/api/tickets/${ticket.id}/steps`, { body: { ...base, steps: [step('x')] } }), /403/);
});

test('the words: the label stays whole with a long title, and trouble names what is left', () => {
  const steps: Steps = { title: 'T'.repeat(100), why: 'w', list: [step('a'), step('b'), step('c')] };
  assert.match(cardLabel('question', { steps }), /… \(0 of 3 done\)$/);
  const text = stepsText({ ...steps, list: [{ ...steps.list[0], off: { by: 'Josh', at: 1, note: 'nope' } }, ...steps.list.slice(1)] }, 'abc');
  assert.match(text, /Not tried yet: the 2 steps after it/);
  assert.match(text, /continues "abc"/);
});
