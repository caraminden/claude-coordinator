import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanQuestions, secretAsk } from '../src/card-questions.ts';
import type { Ticket } from '../src/db.ts';
import { type App, HttpError } from '../src/http.ts';

// The checks on a question card, called with no server (#2875). Only an image or a start reads these.
const app = { dataDir: '/nowhere', sharedDir: () => '/nowhere/shared' } as Partial<App> as App;
const ticket = { id: 1, project_id: 1, cwd: '/nowhere/work' } as Ticket;
// A real picture outside the minion's folders, so only the folder check can refuse it.
const outside = fileURLToPath(new URL('../public/icon-192.png', import.meta.url));
const why = 'Hides the counts';
const ok = [
  { label: 'Tabs', recommended: true },
  { label: 'List', why_not: why },
];
const card = (options: unknown, more: object = {}) => [{ question: 'Which?', options, ...more }];
const says = (status: number, text: RegExp) => (e: unknown) => e instanceof HttpError && e.status === status && text.test(e.message);

test('a card that fails a check is refused with why', async () => {
  const table: [string, unknown, RegExp][] = [
    ['no questions', [], /list of 1 to 4 questions/],
    ['five questions', Array(5).fill(card(ok)[0]), /list of 1 to 4 questions/],
    ['not an object', ['Which?'], /Question 1 must be an object/],
    ['one option', card([ok[0]]), /needs 2 to 6 options/],
    ['seven options', card(Array(7).fill(ok[0])), /needs 2 to 6 options/],
    ['duplicate labels', card([ok[0], { label: 'Tabs' }]), /duplicate option labels/],
    ['duplicate once the words are gone', card([{ label: 'Tabs (rec.)' }, { label: 'Tabs' }]), /duplicate option labels/],
    ['nothing recommended', card([{ label: 'Tabs' }, { label: 'List' }]), /needs a recommended option/],
    ['two recommended', card(ok.map((o) => ({ ...o, recommended: true }))), /recommends 2 options; mark just one/],
    ['untagged block in the question', [{ question: '```\nls\n```', options: ok }], /code block with no tag/],
    ['untagged block in a description', card([{ ...ok[0], description: '```\nls\n```' }, ok[1]]), /code block with no tag/],
    ['an image that is no picture', card([{ ...ok[0], image: 'a.txt' }, ok[1]]), /Question 1 option 1 image must be an image/],
    ['an image outside its folders', card([ok[0], { ...ok[1], image: outside }]), /Question 1 option 2 image must be a file in your working directory/],
  ];
  for (const [name, raw, text] of table) await assert.rejects(cleanQuestions(app, ticket, raw), says(400, text), name);
});

test('a question may be as long as the ask_question tool says, and no longer', async () => {
  const long = 'q'.repeat(2000);
  assert.equal((await cleanQuestions(app, ticket, card(ok, { question: long })))[0].question, long);
  await assert.rejects(cleanQuestions(app, ticket, card(ok, { question: `${long}q` })), says(400, /Question 1 is too long: 2,?001 characters, at most 2,?000/));
});

test('what is stored', async () => {
  const stored = async (options: unknown, more: object = {}) => (await cleanQuestions(app, ticket, card(options, more)))[0];
  assert.deepEqual(await stored(ok), { question: 'Which?', multiSelect: false, options: ok });
  // "Recommended" written into the label or the description flags the option, and the words go.
  assert.deepEqual((await stored([{ label: 'Tabs (Recommended)', why_not: 'dropped' }, ok[1]])).options[0], { label: 'Tabs', recommended: true });
  assert.deepEqual((await stored([{ label: 'Tabs', description: 'Recommended: quicker' }, ok[1]])).options[0], { label: 'Tabs', description: 'quicker', recommended: true });
  const many = await stored(
    ok.map((o) => ({ ...o, recommended: 'true' })),
    { multiSelect: true, header: 'Layout' },
  );
  assert.equal(many.header, 'Layout');
  assert.equal(many.multiSelect, true);
  assert.deepEqual(
    many.options.map((o) => o.recommended),
    [true, true],
  );
});

test('a secret card', () => {
  assert.deepEqual(secretAsk({ name: 'azure_key' }), { name: 'AZURE_KEY', scope: 'person' });
  assert.throws(() => secretAsk('azure_key'), says(400, /secret must be an object/));
  assert.throws(() => secretAsk({ name: 'K', scope: 'all' }), says(400, /secret\.scope/));
});
