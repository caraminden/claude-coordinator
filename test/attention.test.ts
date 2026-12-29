import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attention, attentionItems, verdictOf, type Facts } from '../src/attention.ts';
import { ciHold, itself } from '../src/waits-on.ts';
import { join } from 'node:path';
import { Contraptions } from '../src/contraptions.ts';
import { Store } from '../src/db.ts';
import { front, HttpError } from '../src/http.ts';
import { attentionRoutes } from '../src/routes/attention.ts';
import { CITADEL_TARGET } from '../src/releases.ts';
import { StatusPage } from '../src/status-page.ts';
import { askAgain, bootServer, ok, tempRoot } from './helpers.ts';

const NOW = Date.parse('2026-11-28T20:00:00Z');
const PEEK = 5,
  CITADEL = 2,
  TOC = 7;

/** A day with nothing on it, in three schemes. */
const empty = (): Facts => ({
  schemes: [
    { id: CITADEL, name: 'Citadel' },
    { id: PEEK, name: 'Peek Auras' },
    { id: TOC, name: 'Theory of Crafting' },
  ],
  releases: [],
  ci: [],
  status: [],
  pauses: [],
  waiting: [],
  failedTries: [],
  machines: [],
  signIns: [],
  now: NOW,
});

test('a Ship It go gives no item and no dot: it stays off Releases, while a release target waiting on a person still does', () => {
  const f = { ...empty(), releases: [{ target: { id: 'apk', projectId: PEEK, name: 'APK' }, next: { since: NOW, text: 'ready to release', eta: null, waitsOn: { on: 'person', who: null, since: NOW, chip: 'Needs your go', why: 'w', next: 'Release it' } as never } }] };
  const { items, verdicts, pages } = attention(f);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'release:5:apk');
  assert.deepEqual(items[0].pages, ['releases']);
  assert.equal(verdicts[PEEK].tone, 'you');
  assert.equal(pages.releases.tone, 'you');
  assert.deepEqual(attention(empty()).items, []);
});

test("a release's desktop CI queued behind a paused PC is stuck, with Resume that also lets the other scheme back on", () => {
  const since = NOW - 20 * 60_000;
  const f: Facts = {
    ...empty(),
    releases: [{ target: { id: 'citadel-desktop', projectId: CITADEL, name: 'Windows app' }, next: { since, text: 'its CI waits for a runner', eta: null, waitsOn: ciHold('its CI waits for a runner', 'queued', since, CITADEL) } }],
    pauses: [{ machine: 3, name: 'cara-desktop', by: 'Cara', words: 'for an hour', kind: 'ci', schemes: [CITADEL, TOC], manages: true }],
    waiting: [
      { scheme: CITADEL, since, ship: false, heldBy: [3] },
      { scheme: TOC, since: since + 60_000, ship: false, heldBy: [3] },
    ],
  };
  const items = attentionItems(f);
  const mine = items.filter((i) => i.scheme === CITADEL);
  // One item: the release's runner wait is the pause's, not a second "moving" row.
  assert.equal(mine.length, 1);
  const [it] = mine;
  assert.equal(it.group, 'stuck');
  assert.equal(it.waitsOn.on, 'machine');
  assert.equal(it.waitsOn.who, 'cara-desktop');
  assert.equal(it.waitsOn.blocks, 'the next release');
  assert.ok(it.pages.includes('releases') && it.pages.includes('ci') && it.pages.includes('machines'));
  assert.deepEqual(it.action, { label: 'Resume', post: 'api/machines/3/ci-pause', body: { for: null } });
  assert.equal(it.alt, 'also lets Theory of Crafting back on');
  // Theory of Crafting gets its own item for the same pause, naming Citadel.
  assert.equal(items.find((i) => i.scheme === TOC)?.alt, 'also lets Citadel back on');
  // A viewer who can't see Theory of Crafting isn't told it exists.
  assert.equal(attentionItems({ ...f, schemes: [{ id: CITADEL, name: 'Citadel' }] })[0].alt, undefined);
  assert.deepEqual(attention(f).verdicts[CITADEL], { tone: 'stuck', word: '1 stuck' });
});

test("a pause the viewer doesn't manage offers no Resume, and one with nothing waiting makes no item", () => {
  const pause = { machine: 3, name: 'cara-desktop', by: 'Cara', words: 'until tomorrow', kind: 'ci' as const, schemes: [CITADEL], manages: false };
  const held = attentionItems({ ...empty(), pauses: [pause], waiting: [{ scheme: CITADEL, since: NOW, ship: true, heldBy: [3] }] });
  assert.equal(held[0].action, undefined);
  assert.equal(held[0].waitsOn.next, 'Cara resumes cara-desktop');
  assert.ok(held[0].pages.includes('releases'), "a ship's job waiting holds the next release");
  assert.deepEqual(attentionItems({ ...empty(), pauses: [pause] }), []);
  // A job another, unpaused PC could take waits for room, not for the pause (the route leaves heldBy empty then).
  assert.deepEqual(attentionItems({ ...empty(), pauses: [pause], waiting: [{ scheme: CITADEL, since: NOW, ship: true, heldBy: [] }] }), []);
});

test('a failed ship try its minion is fixing is moving; one with its minion idle is stuck, and both show on Releases', () => {
  const tries = [
    { scheme: PEEK, target: 'aura', minion: 930, title: 'Aura list', kind: 'tests', at: NOW - 3_600_000, fixing: true },
    { scheme: TOC, target: 'site', minion: 12, title: 'Crafting page', kind: 'conflict', at: NOW - 7_200_000, fixing: false },
  ];
  const { items, verdicts } = attention({ ...empty(), failedTries: tries });
  const peek = items.find((i) => i.scheme === PEEK)!;
  const toc = items.find((i) => i.scheme === TOC)!;
  assert.equal(peek.group, 'moving');
  assert.equal(peek.waitsOn.who, '#930');
  assert.equal(toc.group, 'stuck');
  assert.equal(toc.waitsOn.on, 'blocked');
  assert.deepEqual(toc.action, { label: 'Open #12', href: '#/p/7/t/12' });
  assert.ok(items.every((i) => i.pages.includes('releases')));
  assert.deepEqual([verdicts[PEEK].tone, verdicts[TOC].tone], ['moving', 'stuck']);
});

test('after-ship checks are moving, with their eta, and the verdict counts them', () => {
  const eta = NOW + 10 * 60_000;
  const f: Facts = { ...empty(), releases: [{ target: { id: 'citadel-server', projectId: CITADEL, name: 'Server' }, next: { since: NOW - 60_000, text: 'after-ship checks', eta, waitsOn: undefined } }] };
  const { items, verdicts } = attention(f);
  assert.equal(items[0].group, 'moving');
  assert.equal(items[0].eta, eta);
  assert.equal(items[0].waitsOn.on, 'self');
  assert.deepEqual(verdicts[CITADEL], { tone: 'moving', word: '1 moving' });
});

test("GPU set up failed with no GPU job queued is quiet and leaves the dot all clear; with one queued it's stuck", () => {
  const gpu = { machine: 4, name: 'dragonbox', role: 'gpu' as const, roleName: 'GPU jobs', schemes: [TOC], blocks: false, failed: true };
  const quiet = attention({ ...empty(), machines: [gpu] });
  assert.equal(quiet.items[0].group, 'quiet');
  assert.deepEqual(quiet.verdicts[TOC], { tone: 'clear', word: 'all clear' });
  const stuck = attention({ ...empty(), machines: [{ ...gpu, blocks: true }] });
  assert.equal(stuck.items[0].group, 'stuck');
  assert.equal(stuck.items[0].waitsOn.on, 'machine');
  assert.deepEqual(stuck.verdicts[TOC], { tone: 'stuck', word: '1 stuck' });
});

test("a PC whose Minion turns failed is its owner's to act on at the top, one item over its retests; another person's stays quiet (#3087)", () => {
  const turns = { machine: 7, name: 'desk', role: 'turns' as const, roleName: 'Minion turns', schemes: [TOC], blocks: false, failed: true, manages: true, run: 'r1', why: 'Access is denied.' };
  const { items, verdicts } = attention({ ...empty(), machines: [turns] });
  assert.equal(items[0].group, 'you');
  assert.match(items[0].what, /desk gets no minion turns/);
  assert.match(items[0].waitsOn.why, /^Access is denied\. Your turns run elsewhere/);
  assert.deepEqual(items[0].action, { label: 'Set up again', post: 'api/machines/7/roles/turns/setup', body: { kind: 'setup' } });
  assert.notEqual(verdicts[TOC].tone, 'clear');
  assert.equal(attention({ ...empty(), machines: [{ ...turns, run: 'r2' }] }).items[0].id, items[0].id);
  assert.equal(attention({ ...empty(), machines: [{ ...turns, manages: false }] }).items[0].group, 'quiet');
});

test("a blocking role its viewer manages carries Set up again (Set up before any run), posting the role card's own setup; one they don't links to the card", () => {
  const gpu = { machine: 4, name: 'dragonbox', role: 'gpu' as const, roleName: 'GPU jobs', schemes: [TOC], blocks: true, failed: true, manages: true };
  const item = (m: Facts['machines'][number]) => attention({ ...empty(), machines: [m] }).items[0];
  assert.deepEqual(item(gpu).action, { label: 'Set up again', post: 'api/machines/4/roles/gpu/setup', body: { kind: 'setup' } });
  assert.equal(item(gpu).waitsOn.next, 'Press Set up again');
  assert.equal(item({ ...gpu, failed: false }).action?.label, 'Set up');
  assert.deepEqual(item({ ...gpu, manages: false }).action, { label: 'Machines', href: `#/p/${TOC}/machines/dragonbox` });
  // Pressed: the new run is going, so the same item moves with nothing to press, and the dot isn't red.
  const going = attention({ ...empty(), machines: [{ ...gpu, run: 'r2', failed: false, setting: true }] });
  // Its own run's id: if that run fails, it is a new item the strip shows, not the one it holds as done.
  assert.notEqual(going.items[0].id, item({ ...gpu, run: 'r1' }).id);
  assert.notEqual(item({ ...gpu, run: 'r2' }).id, item({ ...gpu, run: 'r1' }).id);
  assert.equal(going.items[0].group, 'moving');
  assert.ok(going.items[0].action && 'href' in going.items[0].action);
  assert.deepEqual(going.verdicts[TOC], { tone: 'moving', word: '1 moving' });
});

test("a signed-out worker of the viewer's needs them: Sign in opens that PC's card, in each scheme it runs turns for", () => {
  const { items, verdicts } = attention({ ...empty(), signIns: [{ machine: 7, name: 'cara-desktop', schemes: [CITADEL, PEEK, 99], expired: [], works: [] }] });
  assert.deepEqual(
    items.map((i) => [i.scheme, i.group, i.action]),
    [
      [CITADEL, 'you', { label: 'Sign in', href: `#/p/${CITADEL}/machines/cara-desktop` }],
      [PEEK, 'you', { label: 'Sign in', href: `#/p/${PEEK}/machines/cara-desktop` }],
    ],
  );
  assert.ok(items.every((i) => i.pages.includes('machines')));
  assert.deepEqual(verdicts[PEEK], { tone: 'you', word: 'needs you' });
});

test('a Claude sign-in that expired on a computer stays in the list, saying whether turns go on there, and opens that sign-in', () => {
  const at = (more: { expired: number[]; works: number[] }) => attention({ ...empty(), signIns: [{ machine: 7, name: 'caras-laptop', schemes: [CITADEL], ...more }] });
  const mixed = at({ expired: [1], works: [2] });
  assert.equal(mixed.items.length, 1);
  const [i] = mixed.items;
  assert.deepEqual([i.group, i.pages, i.action], ['you', ['machines'], { label: 'Sign in', href: `#/p/${CITADEL}/machines/caras-laptop/signin/1` }]);
  assert.match(i.what, /account 1/);
  assert.match(i.what, /account 2/);
  assert.doesNotMatch(i.what, /no minion turn/);
  assert.deepEqual(mixed.pages.machines, { tone: 'you', word: 'needs you' });
  const none = at({ expired: [1], works: [] }).items[0];
  assert.match(none.what, /account 1.*no minion turn/);
  assert.equal(none.id, i.id, 'one item for one computer, however it stands');
});

test("CI problems: a red nobody's on is stuck and shows on Releases too, one a fixer runs is moving, an informational one quiet", () => {
  const f: Facts = {
    ...empty(),
    ci: [
      {
        scheme: CITADEL,
        problems: [
          { key: 'red:tests', title: 'CI: tests red on main', since: NOW - 7_200_000 },
          { key: 'red:lint', title: 'CI: lint red on main', since: NOW - 3_600_000, fixMinion: { number: 2400, closed: false } },
          { key: 'fallback', title: 'CI: a fallback ran', quiet: true },
          { key: 'red:e2e', title: 'CI: e2e red', quiet: true, noFix: { ringsAt: NOW + 600_000, late: false } },
        ],
      },
    ],
  };
  const by = (key: string) => attentionItems(f).find((i) => i.id === `ci:${CITADEL}:${key}`)!;
  assert.equal(by('red:tests').group, 'stuck');
  assert.deepEqual(by('red:tests').pages, ['ci', 'releases']);
  assert.equal(by('red:lint').group, 'moving');
  assert.equal(by('red:lint').waitsOn.who, '#2400');
  assert.equal(by('fallback').group, 'quiet');
  assert.equal(by('red:e2e').group, 'moving', 'quiet while its Taskmaster gets someone on it');
  assert.equal(by('red:e2e').eta, NOW + 600_000);
  assert.deepEqual(attention(f).verdicts[CITADEL], { tone: 'stuck', word: '1 stuck' });
});

test('Status: bad with nobody on it is stuck, bad with a minion on it moving, a warning quiet', () => {
  const v = (tone: 'warn' | 'bad') => ({ tone, reasons: ['Memory is 94% used'], tiles: ['memory'], tones: [tone] });
  const items = attentionItems({
    ...empty(),
    status: [
      { scheme: CITADEL, name: 'Citadel', target: 'citadel', verdict: v('bad'), fixing: [] },
      { scheme: PEEK, name: 'Peek', target: 'app:peek', verdict: v('bad'), fixing: ['memory'] },
      { scheme: TOC, name: 'Crafting', target: 'app:toc', verdict: v('warn'), fixing: [] },
    ],
  });
  assert.deepEqual(
    items.map((i) => [i.scheme, i.group]),
    [
      [CITADEL, 'stuck'],
      [PEEK, 'moving'],
      [TOC, 'quiet'],
    ],
  );
});

test('Status: each ringing reading is its own item with Investigate; a tile with two reasons is one; CI is left to the CI page', () => {
  const verdict = {
    tone: 'bad' as const,
    reasons: ['citadel.service failed', 'tests.service failed', 'backups: no database backup', 'CI red on main: tests', 'a 9.0 s stall in the last day'],
    tiles: ['services', 'services', 'backups', 'ci', 'stalls'],
    tones: ['bad', 'bad', 'bad', 'warn', 'warn'] as ('bad' | 'warn')[],
  };
  const items = attentionItems({ ...empty(), status: [{ scheme: CITADEL, name: 'Citadel', target: 'citadel', verdict, fixing: ['backups'] }] });
  assert.deepEqual(
    items.map((i) => [i.id, i.group]),
    [
      [`status:${CITADEL}:citadel:services`, 'stuck'],
      [`status:${CITADEL}:citadel:backups`, 'moving'],
      [`status:${CITADEL}:citadel:stalls`, 'quiet'],
    ],
  );
  const services = items[0];
  assert.equal(services.waitsOn.why, 'citadel.service failed; tests.service failed');
  assert.deepEqual(services.action, {
    label: 'Investigate',
    post: 'api/status/investigate',
    body: { target: 'citadel', tile: 'services', title: 'Citadel services', value: 'citadel.service failed', reasons: ['citadel.service failed', 'tests.service failed'] },
  });
  assert.equal(items[1].action, undefined, 'a reading a minion is on has nothing to press');
});

test('CI: a red nobody is on gets Investigate, which starts its fix minion; one being fixed keeps its link', () => {
  const items = attentionItems({
    ...empty(),
    ci: [
      {
        scheme: CITADEL,
        problems: [
          { key: 'red:4417', title: 'CI: tests red on main', since: NOW },
          { key: 'red:9', title: 'CI: lint red', since: NOW, fixMinion: { number: 2400, closed: false } },
          { key: 'stuck:job', title: 'CI: a job stuck', since: NOW },
        ],
      },
    ],
  });
  const by = (k: string) => items.find((i) => i.id === `ci:${CITADEL}:${k}`)!;
  assert.deepEqual(by('red:4417').action, { label: 'Investigate', post: `api/projects/${CITADEL}/ci/investigate`, body: { workflow: 4417 } });
  assert.ok(by('red:9').action && 'href' in by('red:9').action!);
  assert.ok(by('stuck:job').action && 'href' in by('stuck:job').action!, 'only a red has a workflow to investigate');
});

test("the verdict: stuck is red; quiet never counts; another scheme's items stay out", () => {
  const f: Facts = {
    ...empty(),
    schemes: [{ id: PEEK, name: 'Peek Auras' }],
    machines: [{ machine: 4, name: 'dragonbox', role: 'gpu', roleName: 'GPU jobs', schemes: [PEEK], blocks: true, failed: false }],
    releases: [{ target: { id: 'aura', projectId: PEEK, name: 'Aura' }, next: { since: NOW, text: 'resting', eta: null, waitsOn: { ...itself('x', NOW, 'x', 'x'), on: 'rest' } } }],
  };
  const { items, verdicts } = attention(f);
  assert.ok(items.every((i) => i.scheme === PEEK));
  assert.deepEqual(verdicts, { [PEEK]: { tone: 'stuck', word: '1 stuck' } });
  assert.deepEqual(verdictOf(items.filter((i) => i.group === 'quiet')), { tone: 'clear', word: 'all clear' });
  // Stuck, then moving, moving and quiet.
  assert.deepEqual(
    items.map((i) => i.group),
    ['stuck', 'quiet'],
  );
});

test("GET /api/attention: Set up again only on the viewer's own machine, since only its owner may press it (admins too); another's links to its card", async () => {
  const srv = await bootServer();
  try {
    const p = ok(await srv.call('/api/projects', { name: 'Peek Auras' }));
    const store = new Store(join(srv.data, 'coordinator.db'));
    const cara = store.findUser('name', 'Cara')!;
    const dana = store.createUser({ name: 'Dana', login: 'dana' });
    const run = { id: 'r1', role: 'gpu', kind: 'setup', at: 1, by: 'Cara', done: 2, ok: false, steps: [] };
    for (const [name, owner] of [
      ['caras-box', cara.id],
      ['danas-box', dana.id],
    ] as const) {
      const m = store.createMachine(name, '', 'Cara', owner);
      store.setMachineRole(m.id, 'gpu', { on: true, projects: [p.id], setup: { run } });
    }
    const desk = store.createMachine('desk', '', 'Cara', cara.id);
    store.setMachineRole(desk.id, 'turns', { on: true, projects: [p.id], setup: { run: { ...run, role: 'turns', kind: 'test', interrupted: true, failed_before: 'Access is denied' } } });
    const items: { id: string; what: string; action?: { label: string; post?: string; href?: string } }[] = ok(await srv.call(`/api/attention?scheme=${p.id}`)).items;
    const of = (name: string) => items.find((i) => i.what.includes(name))!;
    assert.equal(of('caras-box').action?.label, 'Set up again');
    // A Set up a restart cut short, or Tools with nothing ticked, is no failure.
    const box = store.createMachine('cut-short', '', 'Cara', cara.id);
    store.setMachineRole(box.id, 'gpu', { on: true, projects: [p.id], setup: { run: { ...run, interrupted: true } } });
    store.setMachineRole(box.id, 'tools', { on: true, projects: [p.id], caps: { ticks: { server: null, workspaces: [] } }, setup: { run: { ...run, role: 'tools' } } });
    assert.ok(!JSON.stringify(ok(await srv.call(`/api/attention?scheme=${p.id}`)).items).includes('cut-short'));
    assert.match(of('caras-box').id, /:r1$/);
    assert.match(of('desk').what, /gets no minion turns/);
    assert.deepEqual(of('danas-box').action, { label: 'Machines', href: `#/p/${p.id}/machines/danas-box` });
    await srv.settled();
  } finally {
    await srv.stop();
  }
});

test('GET /api/attention answers every scheme the person sees with a verdict, and 404s a scheme they cannot', async () => {
  const srv = await bootServer();
  try {
    // Not Citadel's: a scheme of its own (every-scheme §3).
    const p = ok(await srv.call('/api/projects', { name: 'Peek Auras' }));
    const all = ok(await srv.call('/api/attention'));
    assert.deepEqual(all.verdicts[p.id], { tone: 'clear', word: 'all clear' });
    assert.ok(Array.isArray(all.items));
    const ids = Object.keys(all.verdicts);
    assert.ok(ids.length > 0, 'a fresh server has its first scheme');
    for (const id of ids) assert.ok(['you', 'stuck', 'moving', 'clear'].includes(all.verdicts[id].tone));
    assert.deepEqual(Object.keys(all.pages).sort(), ['ci', 'machines', 'releases', 'status']);
    const one = ok(await srv.call(`/api/attention?scheme=${ids[0]}`));
    assert.deepEqual(Object.keys(one.verdicts), [ids[0]]);
    assert.equal((await srv.call('/api/attention?scheme=99999')).status, 404);
    await srv.settled();
  } finally {
    await srv.stop();
  }
});

test('GET /api/attention behind the front thread never builds the Status page here: a reader gives the verdicts, a failed read keeps the last ones, and a first one that fails is asked again', { timeout: 120_000 }, async () => {
  const tmp = tempRoot('attention-');
  const was = front.on;
  try {
    const store = new Store(join(tmp.dir, 'a.db'));
    const peek = store.createProject('Peek Auras', null);
    const [mia, max] = ['Mia', 'Max'].map((name) => store.createUser({ name, login: name.toLowerCase() }));
    for (const u of [mia, max]) store.addMember(peek.id, u.id);
    // Scheme 2 is Citadel's, whose members see every scheme; the server ships from the third, with an app of its own.
    store.createProject('Citadel', null);
    const toc = store.createProject('Theory of Crafting', null);
    const josh = store.createUser({ name: 'Josh', login: 'josh', admin: true });
    const apps = new Contraptions(store, 's'.repeat(40), join(tmp.dir, 'keys'));
    for (const [i, [name, home]] of (
      [
        ['peek-auras', peek.id],
        ['toc', toc.id],
        ['orphan', null],
      ] as const
    ).entries())
      apps.register({ name, title: name, port: 9200 + i, icon: null, home_scheme: home, open_paths: '[]', default_model: null, turn_cap: null });
    let builds = 0;
    const status = new StatusPage({ store, dataDir: tmp.dir, bootAt: NOW, commit: 'abc', ownScheme: () => null, unitStates: async (units) => units.map((unit) => ({ unit, load: 'loaded', active: unit.includes('citadel-app') ? 'failed' : 'active', sub: '', enabled: '' })) });
    const build = status.build.bind(status);
    status.build = (...args) => (builds++, build(...args));
    let reads: (() => Facts['status'])[] = [];
    const cookies: (string | undefined)[] = [];
    const app = {
      store,
      status,
      releases: { view: () => [{ projectId: toc.id, targets: [{ target: { id: CITADEL_TARGET }, next: null, recent: [] }] }] },
      readerVerdicts: async (cookie?: string) => (cookies.push(cookie), reads.shift()!()),
    };
    const get = async (path: string, uid: number, admin = false) => {
      const route = attentionRoutes.find((r) => r.path === path)!;
      const out = { status: 0, body: '' };
      const res = { req: { headers: {} }, setHeader() {}, writeHead: (n: number) => ((out.status = n), res), end: (b: string) => void (out.body = String(b)) };
      await route.handler({ req: { headers: { cookie: `c${uid}` } }, res, url: new URL(`http://x${path}`), app, session: { name: 'x', exp: 0, uid, admin } } as never);
      return { status: out.status, body: JSON.parse(out.body) };
    };
    const bad: Facts['status'] = [{ scheme: peek.id, name: 'peek-auras', target: 'app:peek-auras', verdict: { tone: 'bad', reasons: ['its service is failed'], tiles: ['service'] } as never, fixing: [] }];
    const down = () => {
      throw new Error('no reader');
    };
    front.on = true;
    reads = [() => bad, down, down];
    const first = await get('/api/attention', mia.id);
    assert.equal(first.body.items[0].what, 'peek-auras: its service is failed');
    const second = await get('/api/attention', mia.id);
    const whats = (r: { body: { items: { id: string; what: string }[] } }) => r.body.items.map((i) => [i.id, i.what]); // `since` is each answer's own clock
    assert.deepEqual(whats(second), whats(first), 'the last verdicts, not all clear');
    const never = await get('/api/attention', max.id);
    assert.equal(never.status, 503);
    assert.equal(never.body.retry, true, 'the page asks again (public/base.js)');
    assert.deepEqual(cookies, [`c${mia.id}`, `c${mia.id}`, `c${max.id}`], "each read is made with the person's own sign-in");
    // A read that takes long (a busy box) isn't waited for while the last verdicts are recent, and its answer is the next one's.
    let slow!: (v: Facts['status']) => void;
    const pending = new Promise<Facts['status']>((r) => (slow = r));
    reads = [() => pending as never, () => new Promise(() => {}) as never];
    const waited = await get('/api/attention', mia.id); // never settles, a red, if the slow read is waited for
    assert.deepEqual(whats(waited), whats(first));
    slow([{ ...bad[0], verdict: { tone: 'bad', reasons: ['its disk is full'], tiles: ['disk'] } as never }]);
    await new Promise((r) => setImmediate(r)); // the read behind has landed
    assert.equal((await get('/api/attention', mia.id)).body.items[0].what, 'peek-auras: its disk is full');
    cookies.length = 3;
    // Handed back by a reader, the verdicts' own route refuses here too.
    const refused = await get('/api/status/verdicts', mia.id).catch((e) => e);
    assert.ok(refused instanceof HttpError && refused.status === 503);
    // That is no answer to who may read it, so the tests' client asks again (#3073: the access matrix took it for one).
    const answers = [Response.json({ error: refused.message }, { status: 503 }), Response.json({ error: 'no' }, { status: 503 })];
    assert.equal(await (await askAgain(async () => answers.shift()!)).text(), '{"error":"no"}');
    assert.equal(builds, 0);
    // CITADEL_FRONT=0, the off switch: no readers, so built here as before.
    front.on = false;
    const items = (r: Awaited<ReturnType<typeof get>>) => (r.body.items as { id: string }[]).map((i) => i.id).filter((id) => id.includes('app:'));
    assert.deepEqual(items(await get('/api/attention', max.id)), [`status:${peek.id}:app:peek-auras:service`]);
    assert.equal(builds, 1);
    // Who sees which verdict, on a reader too (its `front.on` is false): a member their scheme's app alone, an admin every scheme's and the server's.
    const rows = async (uid: number, admin?: boolean) => ((await get('/api/status/verdicts', uid, admin)).body as Facts['status']).map((r) => `${r.scheme} ${r.target}`).sort();
    assert.deepEqual(await rows(mia.id), [`${peek.id} app:peek-auras`]);
    assert.deepEqual(await rows(josh.id, true), [`${peek.id} app:peek-auras`, `${toc.id} app:toc`, `${toc.id} citadel`].sort());
    store.db.close();
  } finally {
    front.on = was;
    await tmp.teardown();
  }
});
