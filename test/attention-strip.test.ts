import assert from 'node:assert/strict';
import { test } from 'node:test';
import { movingFrac, movingTime, noteFix, stripCount, stripModel } from '../public/look.js';
import type { AttentionItem } from '../public/types/ci.d.ts';

// The attention strip on top of Releases (#2353; Cara, 2026-11-28, #2344's board B: "A strip on top of every page"):
// what a page's strip shows from /api/attention's items, its tab's count and its moving rows' bars.

const item = (id: string, group: AttentionItem['group'], pages: AttentionItem['pages'], extra: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  scheme: 1,
  group,
  what: id,
  waitsOn: { on: group === 'you' ? 'person' : group === 'stuck' ? 'blocked' : group === 'moving' ? 'self' : 'rest', who: null, since: 1_000, chip: id, why: id, next: id },
  pages,
  ...extra,
});

test("a page's strip: its you and stuck items, its moving ones, the other pages' loud items not shown here, never quiet ones", () => {
  const items = [item('go', 'you', ['releases']), item('red', 'stuck', ['ci', 'releases']), item('ci-only', 'stuck', ['ci']), item('box', 'stuck', ['status']), item('watch', 'moving', ['releases']), item('ci-run', 'moving', ['ci']), item('gpu', 'quiet', ['machines'])];
  const m = stripModel(items, 'releases', 2_000);
  assert.deepEqual(
    m.here.map((i) => i.id),
    ['go', 'red'],
  );
  assert.equal(m.open, 2);
  assert.deepEqual(
    m.moving.map((i) => i.id),
    ['watch'],
  );
  // red shows here, so CI's "Also" counts only the one Releases doesn't show.
  // Each link gets the items it counts, so on All it opens the scheme one of them is in.
  assert.deepEqual(
    m.also.map((a) => [a.page, a.n, a.items.map((i) => i.id)]),
    [
      ['ci', 1, ['ci-only']],
      ['status', 1, ['box']],
    ],
  );
  assert.equal(m.calm, false);
});

test("a tab's count is its page's you and stuck items, a moving or quiet one never counts", () => {
  const items = [item('go', 'you', ['releases']), item('red', 'stuck', ['ci', 'releases']), item('watch', 'moving', ['releases']), item('asleep', 'quiet', ['ci'])];
  assert.equal(stripCount(items, 'releases'), 2);
  assert.equal(stripCount(items, 'ci'), 1);
  assert.equal(stripCount(items, 'status'), 0);
});

test('calm only when nothing anywhere in the scope needs a person: moving and quiet items leave it calm', () => {
  assert.equal(stripModel([item('watch', 'moving', ['releases']), item('gpu', 'quiet', ['machines'])], 'releases').calm, true);
  assert.equal(stripModel([item('box', 'stuck', ['status'])], 'releases').calm, false, 'a stuck item on another page is not calm here');
  assert.equal(stripModel([], 'releases').calm, true);
});

test("a moving row's bar runs from its since to its eta, held under 95%, and has none without an eta", () => {
  const mv = item('ship', 'moving', ['releases'], { eta: 11_000 });
  assert.equal(movingFrac(mv, 6_000), 0.5);
  assert.equal(movingFrac(mv, 50_000), 0.95, 'past its eta it never reads done');
  assert.equal(movingFrac(item('watch', 'moving', ['releases']), 6_000), null);
  assert.equal(movingFrac(item('odd', 'moving', ['releases'], { eta: 500 }), 6_000), null, 'an eta before it began is no bar');
});

test("a moving row's time: what's left, any moment past its eta, or how long so far with none", () => {
  assert.equal(movingTime(item('ship', 'moving', ['releases'], { eta: 1_000 + 8 * 60_000 }), 1_000), '~8m');
  assert.equal(movingTime(item('ship', 'moving', ['releases'], { eta: 2_000 }), 3_000), 'any moment');
  assert.match(movingTime(item('watch', 'moving', ['releases']), 1_000 + 3 * 60_000), /^3m so far$/);
});

test("a fix's done line stays on its own scheme and page: another scheme's Releases or another page never shows it", () => {
  const resume = item('box-paused', 'stuck', ['machines', 'releases'], { scheme: 7 });
  noteFix(resume, 'Resume dragonbox', 1_000);
  const done = (page: Parameters<typeof stripModel>[1], scope: number | 'all') => stripModel([], page, 2_000, scope).done.map((d) => d.id);
  assert.deepEqual(done('releases', 7), ['box-paused']);
  assert.deepEqual(done('releases', 'all'), ['box-paused']);
  assert.deepEqual(done('releases', 3), [], "scheme 3's Releases doesn't show scheme 7's fix");
  assert.deepEqual(done('status', 7), [], "a page the item isn't on doesn't show it");
  stripModel([], 'releases', 1_000 + 61_000, 7);
  assert.deepEqual(done('releases', 7), [], 'gone from the read for over a minute, the line drops');
});
