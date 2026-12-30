// A list route's page of rows (src/list-page.ts, #3110) and the Decisions page's search, which the server now does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterDecisions, type Decision } from '../src/decisions.ts';
import { listPage, PAGE_MAX } from '../src/list-page.ts';
import { fake } from './typed.ts';

const rows = Array.from({ length: 500 }, (_, i) => `r${i}`);
const page = (q: string, some = rows) => listPage(new URLSearchParams(q), some, (r) => r, rows);

test('listPage: no limit is the whole list for an agent, a limit is a page, and never more than PAGE_MAX', () => {
  assert.equal(page('q=x'), null);
  assert.deepEqual(page('limit=3&after=r3'), { rows: ['r4', 'r5', 'r6'], offset: 4, total: 500 });
  assert.deepEqual(page('limit=3&before=r3'), { rows: ['r0', 'r1', 'r2'], offset: 0, total: 500 });
  assert.deepEqual(page('limit=3&before=r100')!.rows, ['r97', 'r98', 'r99']);
  assert.equal(page('limit=99999')!.rows.length, PAGE_MAX);
  assert.equal(page('limit=')!.rows.length, PAGE_MAX, 'an empty limit is still one');
  assert.deepEqual(page('limit=3&after=r499'), { rows: [], offset: 500, total: 500 }, 'past the end');
  assert.deepEqual(page('limit=-5')!.rows, ['r0']);
  assert.deepEqual(page('limit=3&after=r3', []), { rows: [], offset: 0, total: 0 });
});

test('listPage goes on from a row that a filter no longer keeps, so none is skipped when it was just changed', () => {
  const even = rows.filter((_, i) => i % 2 === 0);
  assert.deepEqual(page('limit=2&after=r5', even)!.rows, ['r6', 'r8']);
  assert.deepEqual(page('limit=2&before=r5', even)!.rows, ['r2', 'r4']);
  assert.deepEqual(page('limit=2&after=deleted', even)!.rows, ['r0', 'r2'], 'one gone for good starts over: the page draws each row once');
});

test('listPage: `at` is the page holding that row, and the first when it is gone', () => {
  assert.equal(page('limit=50&at=r120')!.offset, 100);
  assert.ok(page('limit=50&at=r120')!.rows.includes('r120'));
  assert.equal(page('limit=50&at=nothing')!.offset, 0);
});

test("filterDecisions keeps the list's order, wants every word, and finds words deep in a log entry", () => {
  const d = (id: string, rule: string, more: Partial<Decision> = {}) => fake<Decision>({ id, rule, quote: '', who: 'Cara', date: '2026-12-01', text: '', places: [], ...more });
  const all = [d('1', 'Ship small'), d('2', 'Pages load a piece'), d('3', 'Ship a piece at a time')];
  assert.deepEqual(
    filterDecisions(all, '').map((x) => x.id),
    ['1', '2', '3'],
  );
  assert.deepEqual(
    filterDecisions(all, 'PIECE').map((x) => x.id),
    ['2', '3'],
  );
  assert.deepEqual(
    filterDecisions(all, 'ship piece').map((x) => x.id),
    ['3'],
  );
  assert.deepEqual(
    filterDecisions(all, 'cara 2026-12').map((x) => x.id),
    ['1', '2', '3'],
  );
});
