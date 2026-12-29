// A link to an old card, or a Find hit, loads the part of the chat around it and not everything since (#3108): what the
// server answers (aroundPage in src/history.ts) and how the page joins the parts (public/history-gap.js).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { gapPage, historyPage, mergedAfter, mergedPage, PAGE_EVENTS, type Part } from '../src/history.ts';
import { hitOnTheWay, leftOut, newestPart, withNewer, withOlder } from '../public/history-gap.js';

const root = mkdtempSync(join(tmpdir(), 'history-gap-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** Three sessions with a card in the first, then `n` short turns shared round them, with what settled the card halfway. */
function setup(name: string, n = 300) {
  const store = new Store(join(root, `${name}.db`));
  const p = store.createProject(`P-${name}`, null);
  const [cara, alex, ovl] = ['cara', 'alex', 'ovl'].map((title) => store.createTicket({ project_id: p.id, title, permission_mode: 'default', created_by: 'Cara' }));
  const turns = (count: number) => {
    for (let i = 0; i < count; i++) {
      const id = [cara, cara, alex, ovl][i % 4].id;
      store.addEvent(id, 'user_message', { author: 'Cara', text: `go ${i}` });
      store.addEvent(id, 'claude', { type: 'result', subtype: 'success' });
    }
  };
  turns(60);
  const card = store.addEvent(cara.id, 'question', { id: 'q1', questions: [] }).id;
  const note = store.addEvent(cara.id, 'user_message', { author: 'Cara', text: 'struck later' }).id;
  turns(n);
  const settled = [
    store.addEvent(cara.id, 'user_message', { author: 'Cara', text: 'Yes', answer: { questionId: 'q1' } }).id,
    store.addEvent(cara.id, 'question_result', { id: 'q1' }).id, //
    store.addEvent(cara.id, 'strike', { event: note, words: 'later' }).id,
  ];
  store.addEvent(cara.id, 'question_result', { id: 'another' });
  store.addEvent(cara.id, 'strike', { event: settled[0], words: 'Yes' });
  turns(n);
  return { store, cara, card, settled, parts: { mine: [{ id: cara.id }, { id: ovl.id, mine: true }], everyone: [{ id: cara.id }, { id: alex.id }, { id: ovl.id }] } satisfies Record<string, Part[]> };
}
const ids = (page: { events: { id: number }[] }) => page.events.map((e) => e.id);

for (const view of ['one chat', 'mine', 'everyone'] as const)
  test(`around an old card (${view}): a page's worth with what settled it, and Load newer brings the rest once each`, () => {
    const { store, cara, card, settled, parts } = setup(view.replace(' ', ''));
    const list = view === 'one chat' ? [{ id: cara.id }] : parts[view];
    const read = (opts: { before?: number; around?: number }) => (view === 'one chat' ? historyPage(store, cara.id, opts) : mergedPage(store, list, opts));
    const newest = read({});
    const older = read({ before: newest.events[0].id, around: card });
    assert.ok(ids(older).includes(card));
    assert.ok(older.events.length <= PAGE_EVENTS + settled.length, `${older.events.length} events`);
    assert.ok(ids(older).indexOf(card) >= 20, 'some of what led up to it comes too');
    assert.deepEqual(
      ids(older).filter((id) => id > older.gapAfter!),
      settled,
      'only what settled what is shown',
    );

    let page = withOlder(newest, older, true);
    assert.deepEqual(page.gap, { after: older.gapAfter, before: newest.events[0].id, tasks: newest.tasks, plan: newest.plan });
    assert.deepEqual(ids(newestPart(page)), ids(newest));
    assert.ok(leftOut(page, older.gapAfter! + 1) && leftOut(page, ids(page)[0] - 1));
    assert.ok(!leftOut(page, card) && !leftOut(page, settled[1]) && !leftOut(page, ids(newest)[3]));
    for (let i = 0; page.gap && i < 50; i++) {
      page = withNewer(page, gapPage(store, list, page.gap.after, page.gap.before));
      assert.deepEqual(
        ids(page),
        [...new Set(ids(page))].sort((a, b) => a - b),
        'in order, each once',
      );
    }
    assert.equal(page.gap, undefined, 'the gap closes');
    assert.deepEqual(
      ids(page),
      mergedAfter(store, list, ids(page)[0] - 1).map((e) => e.id),
    );
  });

test('a card not far back loads everything since, with no gap', () => {
  const { store, cara, card } = setup('near', 5);
  const newest = historyPage(store, cara.id, { limit: 5 });
  const older = historyPage(store, cara.id, { before: newest.events[0].id, around: card });
  assert.equal(older.gapAfter, undefined);
  const page = withOlder(newest, older, true);
  assert.equal(page.gap, undefined);
  assert.deepEqual(
    ids(page),
    store
      .listEvents(cara.id)
      .map((e) => e.id)
      .filter((id) => id >= ids(page)[0]),
  );
});

test('a second jump swaps the older part, and Load earlier keeps the gap', () => {
  const { store, cara, card } = setup('second');
  const newest = historyPage(store, cara.id);
  const around = (id: number) => historyPage(store, cara.id, { before: newest.events[0].id, around: id });
  const first = withOlder(newest, around(card), true);
  const next = withOlder(first, around(card + 400), true);
  assert.ok(!ids(next).includes(card) && ids(next).some((id) => id >= card + 400 && id < next.gap!.before));
  const more = withOlder(next, historyPage(store, cara.id, { before: next.events[0].id }), false);
  assert.deepEqual(more.gap, next.gap);
  assert.deepEqual(ids(more).slice(-next.events.length), ids(next));
});

test('Load earlier and Load newer over a gap bring what settled their cards and changed their messages', () => {
  const { store, cara } = setup('settling', 0);
  const id = cara.id;
  const chat = (n: number) => {
    for (let i = 0; i < n; i += 2) {
      store.addEvent(id, 'user_message', { author: 'Cara', text: 'hm' });
      store.addEvent(id, 'claude', { type: 'result', subtype: 'success' });
    }
  };
  // One of everything a later event is drawn onto, and that later event.
  const made = (tag: string) => {
    const add = (kind: string, data: object) => store.addEvent(id, kind, data).id;
    const [question, , , , , said, , side] = [...['question', 'plan', 'request', 'approval', 'ultrareview'].map((kind) => add(kind, { id: `${kind}-${tag}` })), add('user_message', { author: 'Cara', text: 'x' }), add('loop_paused', { minion: tag }), add('side', { q: '?' })];
    assert.ok(question);
    return () => [
      ...['question_more', 'question_step', 'question_result', 'card_reply'].map((kind) => add(kind, { id: `question-${tag}` })),
      ...['plan', 'request', 'approval', 'ultrareview'].map((kind) => add(`${kind}_result`, { id: `${kind}-${tag}` })),
      add('user_message', { author: 'Cara', text: 'Yes', answer: { questionId: `question-${tag}` } }),
      add('user_message', { author: 'Cara', text: 'Go', plan: { planId: `plan-${tag}` } }),
      ...['strike', 'note_edit', 'replaced'].map((kind) => add(kind, { event: said })),
      add('unqueued', { id: said }),
      add('side_answer', { thread: side, ask: side, ok: true, text: 'a' }),
      add('loop_continued', { minion: tag }),
    ];
  };
  const settleOld = made('old');
  chat(300);
  const target = store.addEvent(id, 'user_message', { author: 'Cara', text: 'here' }).id;
  chat(200);
  const settleNew = made('new');
  chat(400);
  const old = settleOld();
  const later = settleNew();
  chat(400);

  const newest = historyPage(store, id, { before: Number.MAX_SAFE_INTEGER }); // not back to a card this bare data leaves open
  const page = withOlder(newest, historyPage(store, id, { before: newest.events[0].id, around: target }), true);
  assert.ok(page.gap);
  let back = page;
  for (let i = 0; i < 2; i++) back = withOlder(back, historyPage(store, id, { before: back.events[0].id, until: page.gap.before }), false);
  assert.deepEqual(
    ids(back).filter((e) => old.includes(e)),
    old,
  );
  const on = withNewer(page, gapPage(store, [{ id }], page.gap.after, page.gap.before));
  assert.ok(on.gap, 'still a gap');
  assert.deepEqual(
    ids(on).filter((e) => later.includes(e)),
    later,
  );
  assert.ok(leftOut(on, later[0] - 1), 'without what lies between');
});

test('a Find step stops at a hit not loaded that comes first, either way and round the ends', () => {
  assert.equal(hitOnTheWay([5, 40], 60, 50, -1, false), undefined);
  assert.equal(hitOnTheWay([5, 40, 45], 60, 10, -1, false), 45);
  assert.equal(hitOnTheWay([5, 40, 45], 10, 60, 1, false), 40);
  assert.equal(hitOnTheWay([5, 40], 10, 60, -1, true), 5, 'up from the oldest one loaded');
  assert.equal(hitOnTheWay([5, 40], 60, 10, 1, true), 5, 'down from the newest goes to the oldest of all');
  assert.equal(hitOnTheWay([], 60, 10, 1, true), undefined);
});
