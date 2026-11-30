import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { type Met, whereMet } from '../src/machine-needs.ts';
import { DROP, KEEP, NeedsWait, RUN_ANYWAY, SETTLE_MS } from '../src/needs-wait.ts';
import { UNSEEN_MS } from '../src/runs-on.ts';

// Machine needs N3 (specs/machine-needs.md section 7). Cara, 2026-11-29: "The scheduler places a turn only on a machine
// that meets every need. It says so when none does, instead of waiting forever." Picked "Made anyway, blocked, a card,
// its Taskmaster told".
const root = mkdtempSync(join(tmpdir(), 'needs-wait-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const store = new Store(join(root, 'unit.db'));
const project = store.createProject('P', null);
const minion = () => store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' }).id;

const T = Date.UTC(2026, 10, 29, 20);
const yes = { ok: true, at: T };
const no = { ok: false, at: T };
const none: Met = whereMet(
  ['mise', 'cargo'],
  [
    { name: 'perigee', needs: ['cargo'], has: { cargo: no }, off: null, unsaidOk: true },
    { name: 'caras-laptop', has: { mise: yes, cargo: no }, off: null },
  ],
  false,
);
const later: Met = whereMet(
  ['cargo'],
  [
    { name: 'perigee', has: { cargo: no }, off: null, unsaidOk: true },
    { name: 'cara-desktop', has: { cargo: yes }, off: "it's off" },
  ],
  false,
);
const now: Met = whereMet(['cargo'], [{ name: 'perigee', has: { cargo: yes }, off: null, unsaidOk: true }], false);

function keeper(own: Record<number, string[]> = {}) {
  const s = { now: T, asked: [] as { id: number; card: { question: string; options: { label: string }[] } }[], told: [] as { id: number; text: string }[], settled: [] as string[], changed: [] as number[], dropped: [] as { id: number; needs: string[] }[] };
  const build = () =>
    new NeedsWait({
      store,
      needs: (id) => [...new Set(['mise', ...(own[id] ?? [])])],
      ask: (id, card) => {
        s.asked.push({ id, card });
        return `card${s.asked.length}`;
      },
      // Only this keeper's minions: the store is shared, so it also loads the rows earlier tests left.
      settle: (id, card) => void (own[id] && s.settled.push(card)),
      tell: (id, text) => void s.told.push({ id, text }),
      drop: (id, list) => {
        s.dropped.push({ id, needs: list });
        own[id] = (own[id] ?? []).filter((n) => !list.includes(n));
      },
      changed: (id) => void s.changed.push(id),
      now: () => s.now,
    });
  return { s, build, w: build() };
}

test('whereMet names the needs nobody has, and the off place that has them all', () => {
  assert.equal(none.met, 'none');
  assert.deepEqual(none.nobody, ['cargo'], 'perigee checks no mise (its list), the laptop has it: cargo is what nobody has');
  assert.equal(none.waits, null);
  assert.deepEqual([later.met, later.nobody, later.waits], ['later', [], { name: 'cara-desktop', off: "it's off" }]);
  assert.deepEqual([now.nobody, now.waits], [[], null]);
});

test('none at all: the line says blocked, then after a minute one card and one Taskmaster wake; refreshes send nothing more', () => {
  const id = minion();
  const { s, w } = keeper({ [id]: ['cargo'] });
  w.check([{ ticket: id, met: none }]);
  assert.equal(w.note(id), 'waits: no machine has cargo');
  assert.equal(w.reason(id), 'no machine has cargo either, so it waits until one does');
  assert.deepEqual([s.asked.length, s.told.length], [0, 0], 'a machine just connected gets its first sync to answer');
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  assert.equal(s.asked.length, 1);
  assert.deepEqual(
    s.asked[0].card.options.map((o) => o.label),
    [RUN_ANYWAY, KEEP, DROP],
  );
  assert.match(s.asked[0].card.question, /No place this minion may run on has cargo \(perigee: no cargo; caras-laptop: no cargo\)/);
  assert.equal(s.told.length, 1);
  assert.match(s.told[0].text, /no place it may run on has cargo/);
  for (let i = 0; i < 5; i++) {
    s.now += 10_000;
    w.check([{ ticket: id, met: none }]);
  }
  assert.deepEqual([s.asked.length, s.told.length], [1, 1], 'the second refresh sends nothing');
});

test('a restart neither re-asks nor re-wakes', () => {
  const id = minion();
  const { s, w, build } = keeper({ [id]: ['cargo'] });
  w.check([{ ticket: id, met: none }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  const again = build();
  again.check([{ ticket: id, met: none }]);
  assert.deepEqual([s.asked.length, s.told.length], [1, 1]);
});

test('a need its scheme set can be dropped for this minion too; none for needs met, just not all in one place', () => {
  const id = minion();
  const other = minion();
  const { s, w } = keeper({ [id]: [], [other]: ['cargo'] });
  const mise = whereMet(['mise'], [{ name: 'caras-laptop', has: { mise: no }, off: null }], false);
  w.check([{ ticket: id, met: mise }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: mise }]);
  assert.deepEqual(
    s.asked[0].card.options.map((o) => o.label),
    [RUN_ANYWAY, KEEP, DROP],
  );
  const split = whereMet(
    ['mise', 'cargo'],
    [
      { name: 'perigee', has: { mise: yes, cargo: no }, off: null, unsaidOk: true },
      { name: 'caras-laptop', has: { mise: no, cargo: yes }, off: null },
    ],
    false,
  );
  assert.deepEqual([split.met, split.nobody], ['none', []]);
  w.check([{ ticket: other, met: split }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: other, met: split }]);
  assert.equal(w.note(other), 'waits: no machine has all of mise and cargo');
  assert.deepEqual(
    s.asked[1].card.options.map((o) => o.label),
    [RUN_ANYWAY, KEEP],
  );
});

test('once a place says yes: the card settles, the line clears, and the row goes', () => {
  const id = minion();
  const { s, w } = keeper({ [id]: ['cargo'] });
  w.check([{ ticket: id, met: none }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  s.changed.length = 0;
  w.check([{ ticket: id, met: now }]);
  assert.deepEqual(s.settled, ['card1']);
  assert.equal(w.note(id), null);
  assert.deepEqual(s.changed, [id], 'its line is shown again');
  assert.equal(store.getSetting(`needs-wait:${id}`) ?? null, null);
});

test('not now keeps the waiting reason, naming the place that has it and why it cannot start', () => {
  const id = minion();
  const { s, w } = keeper({ [id]: ['cargo'] });
  w.check([{ ticket: id, met: later }]);
  assert.equal(w.note(id), null, 'not blocked: it starts there once it can');
  assert.equal(w.reason(id), "it waits for cara-desktop, which has it: it's off");
  s.now += 2 * UNSEEN_MS;
  w.check([{ ticket: id, met: later }]);
  assert.deepEqual([s.asked.length, s.told.length], [0, 0], "Runs on's one-day card is the one for a wait like this");
});

test('Run this turn at perigee anyway: that one turn skips the needs, the next waits again with no second wake', () => {
  const id = minion();
  const { s, w } = keeper({ [id]: ['cargo'] });
  w.check([{ ticket: id, met: none }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  assert.equal(w.answer(id, 'not-this-card', RUN_ANYWAY), false, "another card's pick is not this one's");
  assert.equal(w.answer(id, 'card1', RUN_ANYWAY), true);
  assert.equal(w.anyway(id), true);
  w.check([]);
  assert.equal(w.anyway(id), true, 'held until its turn starts');
  assert.equal(w.take(id), true);
  assert.equal(w.take(id), false, 'used once');
  w.check([]);
  w.check([{ ticket: id, met: none }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  assert.equal(s.asked.length, 2, 'the next turn is asked about again');
  assert.equal(s.told.length, 1, 'its Taskmaster already knows');
});

test('Keep waiting: asked again a day later, not before', () => {
  const id = minion();
  const { s, w } = keeper({ [id]: ['cargo'] });
  w.check([{ ticket: id, met: none }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  assert.equal(w.answer(id, 'card1', KEEP), true);
  s.now += UNSEEN_MS - 1;
  w.check([{ ticket: id, met: none }]);
  assert.equal(s.asked.length, 1);
  s.now += 1;
  w.check([{ ticket: id, met: none }]);
  assert.equal(s.asked.length, 2);
});

test('Drop that need: it goes without only what nobody has', () => {
  const id = minion();
  const { s, w } = keeper({ [id]: ['cargo', '/data/thumbs'] });
  w.check([{ ticket: id, met: none }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  assert.equal(w.answer(id, 'card1', DROP), true);
  assert.deepEqual(s.dropped, [{ id, needs: ['cargo'] }]);
});

test("a turn no longer waiting settles its card; a closed minion's row goes", () => {
  const id = minion();
  const { s, w } = keeper({ [id]: ['cargo'] });
  w.check([{ ticket: id, met: none }]);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  w.check([]);
  assert.deepEqual(s.settled, ['card1']);
  assert.equal(w.note(id), null);
  assert.ok(store.getSetting(`needs-wait:${id}`), 'kept: its Taskmaster was told');
  // Waiting again later (a place that flapped): the minute's settle starts anew before its owner is asked.
  w.check([{ ticket: id, met: none }]);
  assert.equal(s.asked.length, 1);
  s.now += SETTLE_MS;
  w.check([{ ticket: id, met: none }]);
  assert.deepEqual([s.asked.length, s.told.length], [2, 1]);
  store.updateTicket(id, { status: 'closed' });
  w.check([]);
  assert.equal(store.getSetting(`needs-wait:${id}`) ?? null, null);
});
