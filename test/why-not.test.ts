import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cleanQuestions } from '../src/card-questions.ts';
import type { Ticket } from '../src/db.ts';
import type { App } from '../src/http.ts';
import { withReasons } from '../src/cloud-turn.mjs';
import { pageLacksWhyNot, saysWhy, WHY_NOT_MAX, whyNotProblem } from '../src/why-not.ts';

// Why an option isn't the recommended one (#2879).
const app = {} as Partial<App> as App;
const ticket = { id: 1, project_id: 1, cwd: '/nowhere' } as Ticket;
const rec = { label: 'Tabs', recommended: true };
const post = (options: unknown, more: object = {}) => cleanQuestions(app, ticket, [{ question: 'Which?', options, ...more }]);

test('a card is refused until every other option says why, all of them named at once', async () => {
  const message = async (raw: unknown) =>
    (await cleanQuestions(app, ticket, raw).then(
      () => null,
      (e: Error) => e.message,
    )) ?? 'posted';
  const said = await message([
    { question: 'Which?', options: [rec, { label: 'List' }] },
    { question: 'Where?', multiSelect: true, options: [rec, { label: 'Phone', why_not: 'Not recommended.' }, { label: 'Desktop', why_not: 'Few use it' }] },
  ]);
  assert.match(said, /"List" \(question 1\), "Phone" \(question 2\): add "why_not"/);
  assert.doesNotMatch(said, /"Tabs"|"Desktop"/);
  await assert.rejects(post([rec, { label: 'List', why_not: `Slow ${'x'.repeat(200)}` }]), /at most 200 characters/);
  await assert.rejects(post([rec, { label: 'List', why_not: 7 }]), /"List"/);
});

test('a card with its reasons is stored with them, trimmed', async () => {
  const [q] = await post([rec, { label: 'List', why_not: ' Hides the counts ' }]);
  assert.deepEqual(q.options, [rec, { label: 'List', why_not: 'Hides the counts' }]);
});

test('only a by-hand step, word for word, owes no reason', () => {
  const ask = (...labels: string[]) => whyNotProblem([{ options: labels.map((label, i) => ({ label, recommended: !i })) }]);
  assert.equal(ask('Doing it now', 'Later', 'Can\u2019t'), null);
  assert.match(ask('Doing it now', 'Later', 'Use the old one') ?? '', /"Later".*"Use the old one"/);
  assert.match(ask('Ship It', 'Later') ?? '', /"Later"/);
});

test('a reason says more than "not recommended"', () => {
  for (const no of ['', '  ', '-', 'n/a', 'None', 'Not recommended', "'not recommended'", "I don't recommend this option.", 'Not the one I\u2019d pick', undefined]) assert.equal(saysWhy(no), false, String(no));
  for (const yes of ['Slower', 'Not recommended: costs $40 a month', '4.6:1 contrast', '遅い']) assert.equal(saysWhy(yes), true, yes);
});

test('a choices page that recommends a take says why not the others', () => {
  const kit = (f: string) => readFileSync(new URL(`../kit/skills/docs-and-mocks/starter/${f}`, import.meta.url), 'utf8');
  for (const [file, attr] of [
    ['doc.html', / data-why-not="[^"]*"/],
    ['review.html', / why_not: '(\\'|[^'])*',/],
  ] as const) {
    assert.equal(pageLacksWhyNot(kit(file)), false, file);
    assert.match(kit(file), attr);
    assert.equal(pageLacksWhyNot(kit(file).replace(attr, '')), true, `${file} without its reason`);
  }
  assert.equal(pageLacksWhyNot(`<div data-pick="a"></div><script>mock.picks({ options: ['keep', 'cut'] })</script>`), false, 'verdicts on items recommend nothing');
});

test('a choices page is judged group by group, and a baseline board owes no reason', () => {
  const card = (cls: string, more = '') => `<div class="mk-option ${cls}" data-pick="x" ${more}></div>`;
  const group = (...cards: string[]) => `<div class="mk-options">${cards.join('')}</div>`;
  assert.equal(pageLacksWhyNot(group(card('rec'), card('', 'data-why-not="Slower"')) + group(card(''), card(''))), false, 'the second group recommends nothing');
  assert.equal(pageLacksWhyNot(group(card(''), card('')) + group(card('rec'), card(''))), true);
  assert.equal(pageLacksWhyNot(group(card('rec'), card('', 'data-title="a > b" data-why-not="Over 5 > 4"'))), false, 'a > inside an attribute');
  const boards = (more: string) => `<script>mock.boards('#t', { boards: [{ id: 'now', pick: false }, { id: 'a', rec: true }${more}] })</script>`;
  assert.equal(pageLacksWhyNot(boards('')), false, 'only Today beside it');
  assert.equal(pageLacksWhyNot(boards(", { id: 'b' }")), true);
  assert.equal(pageLacksWhyNot(boards(", { id: 'b', why_not: 'Slower' }")), false);
  assert.equal(pageLacksWhyNot(boards(", { id: 'b', why_not: 'Slower' }, { id: 'c', state: { open: ['x'] } }")), true, 'one bare board among reasoned ones');
  assert.equal(pageLacksWhyNot(boards(", { id: 'b', why_not: 'Not recommended' }")), true);
  assert.equal(pageLacksWhyNot(`${boards('')}<p>why_not later, id: b</p>`), false);
});

test("a cloud session's card always has reasons the server takes", async () => {
  const given = [undefined, 'Not recommended', 'x'.repeat(300), ' Slower ', 'Run this:\n```\nls\n```'].map((why_not, i) => ({ label: `O${i}`, why_not }));
  const [q] = await cleanQuestions(app, ticket, withReasons([{ question: 'Which?', options: [rec, ...given] }]));
  const said = q.options.map((o) => o.why_not);
  assert.deepEqual([said[0], said[1], said[2], said[4], said[5]], [undefined, "The cloud session didn't say why.", "The cloud session didn't say why.", 'Slower', 'Run this: ls']);
  assert.equal(said[3]?.length, WHY_NOT_MAX);
  const odd = [{ ...rec }, { label: 'List', recommended: 'false' }];
  await assert.doesNotReject(cleanQuestions(app, ticket, withReasons([{ question: 'Which?', options: odd }])));
});
