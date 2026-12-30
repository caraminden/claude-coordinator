// What went live from a person's own minions (src/gone-live.ts, src/gone-live-watch.ts): which deployments count, whose they
// are, the words each line gets, and what Got it clears. Run in a scheme that isn't Citadel, and in Citadel's own shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import { pageLink } from '../src/gone-live.ts';
import { GoneLiveWatch } from '../src/gone-live-watch.ts';
import type { BuildFile, Kind } from '../src/release-targets.ts';
import type { Release, SchemeReleases } from '../src/releases.ts';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 29, 18);

function world(kind = 'contraption') {
  const dir = mkdtempSync(join(tmpdir(), 'gone-live-'));
  const store = new Store(join(dir, 'coordinator.db'));
  const p = store.createProject('Mandate', null);
  const user = (name: string) => {
    const u = store.createUser({ name, login: name.toLowerCase() });
    store.addMember(p.id, u.id);
    return u.id;
  };
  const cara = user('Cara');
  const josh = user('Josh');
  let now = T0;
  const sent: { type: string; projectId: number }[] = [];
  const files: BuildFile[] = [];
  const watch = new GoneLiveWatch({ store, finder: { list: () => [{ ...target, files, kind: target.kind as Kind, branch: 'main' }] }, broadcast: (m) => sent.push(m as (typeof sent)[number]), now: () => now });
  const target = { id: kind === 'contraption' ? 'app:mandate' : kind, projectId: p.id, name: 'Mandate', kind, link: kind === 'contraption' ? '/apps/mandate/' : null };
  const releases: Release[] = [];
  const minion = (title: string, owner: 'Cara' | 'Josh' | null = 'Cara') => {
    const t = store.createTicket({ project_id: p.id, title, permission_mode: 'default', created_by: owner ?? 'Cara' });
    if (owner) store.props.set('minion', t.id, p.id, { assigned: owner.toLowerCase() }, 'test');
    return t;
  };
  type T = ReturnType<typeof minion>;
  /** A ship of `t` finished at minute `at`. */
  const ship = (t: T, at: number, words = '', page = '', steps: string[] = []) => {
    store.shipWords.say(t, { words, page, steps }, 'ship', null, T0 + at * MIN);
    store.shipWords.landed(t, T0 + at * MIN);
  };
  /** A deployment at minute `at`, read by the watch right then. */
  const deploy = async (at: number, ts: T[], more: Partial<Release> = {}) => {
    const live = more.outcome && more.outcome !== 'live' ? null : T0 + at * MIN;
    releases.unshift({ version: `v${releases.length + 1}`, number: null, link: null, changes: ts.map((t) => ({ ticketId: t.id, number: t.number, title: t.title })), started: T0 + at * MIN - 1000, live, outcome: 'live', stages: {}, ...more });
    await read(at);
  };
  const read = async (at: number) => {
    now = T0 + at * MIN;
    const views = [{ projectId: p.id, testCopies: [], targets: [{ target, current: releases.find((r) => r.outcome === 'live') ?? null, next: null, line: [], testCopies: [], recent: releases }] }] satisfies SchemeReleases[];
    await watch.read(views);
  };
  const card = (who = cara, o = {}) => store.goneLive.card(who, p.id, o)!;
  return { files, store, p, cara, josh, minion, ship, deploy, read, card, sent, live: store.goneLive, [Symbol.dispose]: () => (store.db.close(), rmSync(dir, { recursive: true, force: true })) };
}
const words = (c: ReturnType<ReturnType<typeof world>['card']>) => c.items.map((i) => i.said.map((s) => s.words));

test('a deployment counts once for each person with a minion in it, and not for anyone else', async () => {
  using w = world();
  const [a, b, c] = [w.minion('a'), w.minion('b', 'Josh'), w.minion('c', null)];
  w.ship(a, 1, 'Your workouts can be edited.', '#/tracker', ['Press Edit']);
  await w.deploy(2, [a, b, c]);
  await w.deploy(3, [b]);
  await w.read(4);
  assert.deepEqual([w.card().n, w.card(w.josh).n], [1, 2]);
  assert.deepEqual(w.card().items[0].said, [{ words: 'Your workouts can be edited.', steps: ['Press Edit'], page: { label: 'Mandate', href: '/apps/mandate/#/tracker' } }]);
  assert.deepEqual(words(w.card(w.josh)), [[]], 'no words: behind the scenes');
});

test("a new server's first read tells pages what it found: it is what follows Citadel's own deployment", async () => {
  using w = world();
  await w.deploy(2, [w.minion('a')]);
  assert.deepEqual(w.sent, [{ type: 'gone-live', projectId: w.p.id }]);
});

test("the card sits in each person's own Taskmaster's chat, or the shared one; never the Overlord's", () => {
  using w = world();
  assert.equal(w.card().chat, null);
  const shared = w.store.createTicket({ project_id: w.p.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'x' }).id;
  assert.deepEqual([w.card().chat, w.card(w.josh).chat], [shared, shared]);
  w.store.db.prepare('UPDATE projects SET owner_id = ? WHERE id = ?').run(w.cara, w.p.id);
  const joshs = w.store.splitScheme(w.p.id, w.josh).id;
  assert.deepEqual([w.card().chat, w.card(w.josh).chat], [shared, joshs]);
  const newcomer = w.store.createUser({ name: 'Robin', login: 'robin' }).id;
  assert.equal(w.card(newcomer).chat, null, 'only the Overlord');
});

test('nothing from before the first read is counted', async () => {
  using w = world();
  await w.deploy(-5, [w.minion('a')]);
  assert.equal(w.card().n, 0);
});

test('a minion that ships twice is one line with both, newest first; after Got it only what came since', async () => {
  using w = world();
  const [a, b] = [w.minion('a'), w.minion('b')];
  w.ship(a, 1, 'First.');
  await w.deploy(2, [a]);
  w.ship(b, 10, 'Other.');
  await w.deploy(11, [b]);
  w.ship(a, 20, 'Second.');
  await w.deploy(21, [a]);
  assert.deepEqual(words(w.card()), [['First.', 'Second.'], ['Other.']]);
  assert.equal(w.card().n, 3);
  const line = w.live.gotIt(w.cara, w.p.id, w.card().top)!;
  assert.deepEqual([w.card().n, w.card().items.length], [0, 0]);
  w.ship(a, 30, 'Third.');
  await w.deploy(31, [a]);
  assert.deepEqual(words(w.card()), [['Third.']]);
  assert.deepEqual(words(w.card(w.cara, { clear: line })), [['First.', 'Second.'], ['Other.']], 'the cleared line opens the same list');
});

test('words finished just after their deployment was read still count, and pages are told', async () => {
  using w = world();
  const a = w.minion('a');
  w.store.shipWords.say(a, { words: 'Late.', page: '', steps: [] }, 'ship', null, T0 + MIN);
  await w.deploy(2, [a]);
  assert.deepEqual(words(w.card()), [[]]);
  w.sent.length = 0;
  w.store.shipWords.landed(a, T0 + 3 * MIN);
  await w.read(3);
  assert.deepEqual(words(w.card()), [['Late.']]);
  assert.deepEqual(w.sent, [{ type: 'gone-live', projectId: w.p.id }]);
  await w.read(4);
  assert.equal(w.sent.length, 1, 'nothing new, nothing said');
});

test('a second ship finished just after a deployment waits for the one that carries it', async () => {
  using w = world();
  const a = w.minion('a');
  w.ship(a, 1, 'First.');
  await w.deploy(2, [a]);
  w.store.shipWords.say(a, { words: 'Second.', page: '', steps: [] }, 'ship', null, T0 + 1.5 * MIN);
  w.store.shipWords.landed(a, T0 + 4 * MIN);
  assert.deepEqual(words(w.card()), [['First.']]);
  w.live.gotIt(w.cara, w.p.id, w.card().top);
  await w.deploy(6, [a]);
  assert.deepEqual(words(w.card()), [['Second.']]);
});

test('Got it clears what they were shown and nothing after; Undo puts it back', async () => {
  using w = world();
  const a = w.minion('a');
  await w.deploy(1, [a]);
  const { top } = w.card();
  await w.deploy(2, [a]);
  assert.deepEqual([w.card(w.cara, { upto: top }).n, w.card(w.cara, { upto: top }).more], [1, 1]);
  const line = w.live.gotIt(w.cara, w.p.id, top)!;
  assert.equal(w.live.gotIt(w.cara, w.p.id, top), null, 'a second press, or another tab, clears nothing');
  assert.equal(w.card().n, 1);
  assert.deepEqual(
    w.card().clears.map((c) => [c.id, c.n]),
    [[line, 1]],
  );
  assert.equal(w.live.undo(w.josh, w.p.id, line), false, "never someone else's");
  assert.equal(w.live.undo(w.cara, w.p.id, line), true);
  assert.deepEqual([w.card().n, w.card().clears], [2, []]);
});

test('a failed deployment turns fixed with the next that works, and is news again once cleared', async () => {
  using w = world();
  const a = w.minion('a');
  await w.deploy(1, [a], { outcome: 'rolled back' });
  assert.deepEqual([w.card().n, w.card().failures.map((f) => [f.back, f.fixed])], [0, [[true, null]]]);
  const { top } = w.card();
  w.live.gotIt(w.cara, w.p.id, top);
  assert.deepEqual(w.card().failures, []);
  await w.deploy(5, [w.minion('fix', 'Josh')]);
  assert.deepEqual(
    w.card().failures.map((f) => f.fixed),
    [T0 + 5 * MIN],
  );
  await w.deploy(6, [a], { outcome: 'failed', stages: { build: 3, restart: 2 } });
  assert.equal(w.card().failures[0].back, false, 'failed after its restart and not rolled back: the app may be down');
  await w.deploy(7, [a], { outcome: 'failed', failure: { kind: 'tests failed', names: [], more: 0, ci: null, next: { kind: 'shipped', release: null } } });
  assert.equal(w.card().failures.length, 2, 'a ship that failed before it deployed is no deployment');
});

test("Citadel's own failures come from its deploy reports", async () => {
  using w = world('citadel-server');
  const [a, b] = [w.minion('a'), w.minion('b')];
  w.store.shipWords.deployReported(a, false, 'Deploy of abc1234 failed: the old version is up and healthy', T0 + MIN);
  await w.read(1);
  w.store.shipWords.deployReported(b, false, 'Deploy of abc1234 failed: the old version is up and healthy', T0 + MIN);
  await w.read(2);
  assert.deepEqual(
    w.card().failures.map((f) => [f.name, f.numbers.length, f.back, f.fixed]),
    [[null, 2, true, null]],
  );
  w.store.db.prepare('UPDATE deploy_failures SET fixed_at = ?').run(T0 + 9 * MIN);
  await w.read(9);
  assert.equal(w.card().failures[0].fixed, T0 + 9 * MIN);
});

test('a scheme whose release is main itself counts each finished ship', async () => {
  using w = world('main');
  const [a, b] = [w.minion('a'), w.minion('b')];
  w.ship(a, 1, 'One.');
  w.ship(b, 2);
  await w.read(3);
  await w.read(4);
  assert.deepEqual([w.card().n, words(w.card())], [2, [[], ['One.']]]);
});

test('a build handed over as a file counts for its minion and for what shipped since the last file', async () => {
  using w = world('file');
  const [a, b, late] = [w.minion('a'), w.minion('b'), w.minion('late')];
  w.ship(a, 1, 'One.');
  w.files.push({ ticketId: b.id, number: b.number!, path: 'a.apk', abs: '/a.apk', name: 'a.apk', at: T0, platform: 'Android', release: true, version: 'v1' });
  await w.deploy(2, []);
  assert.deepEqual(
    w
      .card()
      .items.map((i) => i.title)
      .sort(),
    ['a', 'b'],
  );
  assert.equal(w.card(w.josh).n, 0);
  w.live.gotIt(w.cara, w.p.id, w.card().top);
  w.ship(late, 3, 'Two.');
  await w.deploy(4, []);
  assert.deepEqual([w.card().n, w.card().items.map((i) => i.title), words(w.card())], [1, ['late'], [['Two.']]]);
});

test('Works and Something is off stay with the words until the next ship; only words of the scheme', async () => {
  using w = world();
  const a = w.minion('a');
  w.ship(a, 1, 'One.');
  await w.deploy(2, [a]);
  const id = w.card().items[0].words!;
  assert.equal(w.live.setMark(w.cara, w.p.id + 1, id, 'works'), false);
  w.live.setMark(w.cara, w.p.id, id, 'off', 'It hangs', a.id);
  assert.deepEqual(w.card().items[0].mark, { is: 'off', text: 'It hangs', to: { ticket: a.id, number: a.number, fresh: false } });
  w.ship(a, 3, 'Two.');
  await w.deploy(4, [a]);
  assert.equal(w.card().items[0].mark, null, 'new work to try');
});

test('switched off it counts nothing, and back on it starts from now', async () => {
  using w = world();
  const a = w.minion('a');
  await w.deploy(1, [a]);
  w.live.turn(w.cara, w.p.id, false);
  assert.deepEqual([w.card().on, w.card().n], [false, 0]);
  w.live.turn(w.cara, w.p.id, true);
  await w.deploy(2, [a]);
  assert.deepEqual([w.card().on, w.card().n, w.card().clears], [true, 1, []]);
});

test("a Taskmaster's line: once, its person's minions, everyone's for a shared one", async () => {
  using w = world();
  const [a, b] = [w.minion('a'), w.minion('b', 'Josh')];
  w.ship(a, 1, 'Workouts can be edited.');
  await w.deploy(2, [a, b]);
  const tm = (id: number, of: number | null) => ({ id, project_id: w.p.id, coordinator_of: of });
  const mine = w.live.taskmasterLine(tm(901, w.cara))!;
  assert.match(mine, new RegExp(`#${a.number} \\("Workouts can be edited\\."\\)\\.`));
  assert.doesNotMatch(mine, new RegExp(`#${b.number}|more`));
  assert.equal(w.live.taskmasterLine(tm(901, w.cara)), null);
  assert.match(w.live.taskmasterLine(tm(902, null))!, /, 1 more\.$/, "some of these may be on no one's card");
  assert.match(mine, /on a card/);
  await w.deploy(3, [a]);
  w.live.turn(w.cara, w.p.id, false);
  assert.doesNotMatch(w.live.taskmasterLine(tm(901, w.cara))!, /on a card/, 'they switched the card off');
});

test("a ship's page is a button where it can be, else its name", () => {
  const own = { project_id: 2, name: 'Server', kind: 'citadel-server', link: null };
  assert.deepEqual(pageLink('Releases', own), { label: 'Releases', href: '#/p/2/releases' });
  assert.deepEqual(pageLink('Home', own), { label: 'Home', href: '#/' });
  assert.deepEqual(pageLink('a minion with a card', own), { label: 'a minion with a card', href: null });
  assert.deepEqual(pageLink('fast mode', own), { label: 'fast mode', href: '#/p/2/approvals' }, 'a named part');
  assert.deepEqual(pageLink('Windows screen', own), { label: 'Windows screen', href: null }, "which computer isn't known");
  assert.equal(pageLink('', own), null);
  assert.deepEqual(pageLink('Today', { ...own, name: 'Mandate', kind: 'contraption', link: '/apps/mandate/' }), { label: 'Today', href: '/apps/mandate/' });
});
