import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteFix, stripCount, stripModel } from '../public/look.js';
import type { AttentionItem } from '../public/types/ci.d.ts';

// The attention strip on top of Releases (#2353; Cara, 2026-11-28, #2344's board B: "A strip on top of every page"):
// what a page's strip shows from /api/attention's items and its tab's count. Since #2377 (Cara, 2026-11-29: "dont need a
// "nothing needs you" if something needs me, put it there, otherwise nothing") it shows only what needs a person.

const item = (id: string, group: AttentionItem['group'], pages: AttentionItem['pages'], extra: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  scheme: 1,
  group,
  what: id,
  waitsOn: { on: group === 'you' ? 'person' : group === 'stuck' ? 'blocked' : group === 'moving' ? 'self' : 'rest', who: null, since: 1_000, chip: id, why: id, next: id },
  pages,
  ...extra,
});

test("a page's strip: its you and stuck items and the other pages' loud items not shown here, never moving or quiet ones", () => {
  const items = [item('go', 'you', ['releases']), item('red', 'stuck', ['ci', 'releases']), item('ci-only', 'stuck', ['ci']), item('box', 'stuck', ['status']), item('watch', 'moving', ['releases']), item('ci-run', 'moving', ['ci']), item('gpu', 'quiet', ['machines'])];
  const m = stripModel(items, 'releases', 2_000);
  assert.deepEqual(
    m.here.map((i) => i.id),
    ['go', 'red'],
  );
  assert.equal(m.open, 2);
  assert.ok(!('moving' in m), 'no moving rows: their work shows where it lives');
  // red shows here, so CI's "Also" counts only the one Releases doesn't show.
  // Each link gets the items it counts, so on All it opens the scheme one of them is in.
  assert.deepEqual(
    m.also.map((a) => [a.page, a.n, a.items.map((i) => i.id)]),
    [
      ['ci', 1, ['ci-only']],
      ['status', 1, ['box']],
    ],
  );
  assert.equal(m.shown, true);
});

test("a tab's count is its page's you and stuck items, a moving or quiet one never counts", () => {
  const items = [item('go', 'you', ['releases']), item('red', 'stuck', ['ci', 'releases']), item('watch', 'moving', ['releases']), item('asleep', 'quiet', ['ci'])];
  assert.equal(stripCount(items, 'releases'), 2);
  assert.equal(stripCount(items, 'ci'), 1);
  assert.equal(stripCount(items, 'status'), 0);
});

test('the strip shows nothing at all unless something needs a person: moving and quiet items, or none, draw no strip', () => {
  assert.equal(stripModel([item('watch', 'moving', ['releases']), item('gpu', 'quiet', ['machines'])], 'releases').shown, false);
  assert.equal(stripModel([], 'releases').shown, false);
  assert.equal(stripModel([item('box', 'stuck', ['status'])], 'releases').shown, true, 'a stuck item on another page shows as an Also link');
  assert.equal(stripModel([item('box', 'stuck', ['status'])], 'status', 1_000, 'all').shown, true);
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
