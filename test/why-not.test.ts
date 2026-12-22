import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cleanQuestions } from '../src/card-questions.ts';
import type { Ticket } from '../src/db.ts';
import type { App } from '../src/http.ts';
import { pageLacksWhyNot, saysWhy, whyNotProblem } from '../src/why-not.ts';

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
  for (const no of ['', '  ', '-', 'n/a', 'None', 'Not recommended', "I don't recommend this option.", 'Not the one I\u2019d pick', undefined]) assert.equal(saysWhy(no), false, String(no));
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
