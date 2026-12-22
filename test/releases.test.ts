import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import type { Ship } from '../src/branch.ts';
import { Store } from '../src/db.ts';
import { CITADEL_TARGET, CitadelServer, previewCopies, Releases } from '../src/releases.ts';
import { Waits } from '../src/waits.ts';
import { warmUp } from '../src/warm-up.ts';
import { shipPrepKey } from '../src/waits-on.ts';
import { git, gitAt, makeRepo } from './git.ts';

// src/releases.ts (#625): the release monitor's data, Citadel's own server read from the land line, ship stages and wait-usual.
const root = mkdtempSync(join(tmpdir(), 'releases-'));
after(() => rmSync(root, { recursive: true, force: true }));

let now = 1_800_000_000_000;
let dirs = 0;

function world(news?: ConstructorParameters<typeof CitadelServer>[0]['news']) {
  const store = new Store(join(root, `test-${++dirs}.db`));
  const citadel = store.createProject('Citadel', 'https://github.com/o/citadel');
  const state = join(root, `state-${dirs}`),
    heavy = join(root, `heavy-${dirs}`);
  mkdirSync(join(state, 'queue'), { recursive: true });
  mkdirSync(heavy, { recursive: true });
  const ships = new Map<number, Ship['stage']>();
  let turns = 0;
  const queued = new Set<number>();
  const ship = (id: number): Ship | null => (ships.has(id) ? { stage: ships.get(id)!, text: `ship ${ships.get(id)}`, commit: 'abc1234' } : null);
  const waits = new Waits({ store, deployState: state, heavyDir: heavy, interruptible: () => turns, changed: () => {}, now: () => now, ship, alive: () => true, held: () => true });
  let head: string | null = 'live1';
  const failed = new Map<number, string[]>(); // CI's files failed so far, as POST /api/ci-tests puts them on the wait
  const server = new CitadelServer({
    store,
    scheme: () => store.getProject(citadel.id) ?? null,
    head: () => head,
    line: () => waits.line,
    ticketFor: (l) => waits.ticketFor(l),
    wait: (id) => {
      const x = waits.wait(id);
      return x && failed.has(id) ? { ...x, failed: failed.get(id) } : x;
    },
    ship,
    usual: waits.usual,
    interruptible: () => turns,
    ciQueued: (id) => queued.has(id),
    now: () => now,
    news,
  });
  const minion = (title = 'T') => {
    const t = store.createTicket({ project_id: citadel.id, title, permission_mode: 'default', created_by: 'Cara' });
    store.setTicketDir(t.id, root, `ticket/${t.number}-x`);
    return { id: t.id, number: t.number!, branch: `ticket/${t.number}-x` };
  };
  /** A land-line ticket as tools/deploy-queue.sh writes it, last written `ago` s before now. */
  const land = (seq: number, label: string, got: number, phase: string, ago: number) => {
    const f = join(state, 'queue', String(seq).padStart(10, '0'));
    writeFileSync(f, `${seq}00 77\n${got}\n${label}\n${phase}\n`);
    utimesSync(f, (now - ago * 1000) / 1000, (now - ago * 1000) / 1000);
  };
  const clearLine = () => rmSync(join(state, 'queue'), { recursive: true, force: true }) ?? mkdirSync(join(state, 'queue'));
  return {
    store,
    citadel,
    waits,
    server,
    ships,
    queued,
    failed,
    minion,
    land,
    clearLine,
    state,
    setTurns: (n: number) => (turns = n),
    setHead: (h: string | null) => (head = h),
  };
}

const usuals = { 'land:rebase': [5], 'land:ci': [90, 100, 80], 'land:deploy': [10], restart: [40] };

test('the next release: the furthest-along change leads, with its stage, usual, the land line and an estimate', async () => {
  const w = world();
  w.store.setSetting('wait-usual', usuals);
  const a = w.minion('Holder'),
    b = w.minion('Waiter');
  w.land(1, a.branch, now / 1000 - 40, 'waiting for CI since 14:02', 30);
  w.land(2, b.branch, 0, 'waiting', 20);
  await w.waits.poll();
  const [t] = w.server.read();
  assert.equal(t.target.id, CITADEL_TARGET);
  assert.equal(t.target.projectId, w.citadel.id);
  assert.equal(t.target.name, 'Server');
  assert.deepEqual(t.current, { version: 'live1', number: 1, link: '/', changes: [], started: null, live: null, outcome: 'live', stages: {} }, 'no row yet: the live head alone, numbered as its row will be, linked to the site');
  assert.deepEqual(
    t.line.map((e) => [e.name, e.holds, e.stage]),
    [
      [`#${a.number}`, true, 'test'],
      [`#${b.number}`, false, 'line'],
    ],
  );
  const n = t.next!;
  assert.deepEqual(n.stages, [
    { name: 'line', usual: null },
    { name: 'rebase', usual: 5 },
    { name: 'test', usual: 90 },
    { name: 'deploy', usual: 10 },
    { name: 'restart', usual: 40 },
    { name: 'live', usual: 0 },
  ]);
  assert.equal(n.stage, 'test');
  assert.equal(n.since, now - 30_000);
  assert.equal(n.usual, 90, "the median of land:ci's last lengths");
  assert.equal(n.waitingOn, null);
  assert.equal(n.eta, now - 30_000 + (90 + 10 + 40) * 1000);
  assert.deepEqual(
    n.changes.map((c) => [c.ticketId, c.stage]),
    [
      [a.id, 'test'],
      [b.id, 'line'],
    ],
  );
  assert.equal(n.changes[1].waitingOn, `Releasing next: 2nd in line, behind #${a.number} (waiting for CI)`, 'the line is a wait: it says what it waits on');
  assert.equal(n.changes[1].usual, null);
  // One list on the card (Josh, 2026-11-13): its order says the line, so a waiting change's short words are its place alone.
  assert.equal(n.changes[1].brief, 'Releasing next', 'its train, not a place');
  assert.deepEqual(
    t.line.map((e) => e.place),
    ['next', '2nd'],
  );
  assert.deepEqual(
    n.changes.map((c) => !!c.later),
    [false, true],
    'the one waiting for the lock goes out in the release after, so it has no number',
  );
});

test("a go handed to its minion shows on Citadel's own server as preparing the ship, after the line, until the fact clears (#2339)", async () => {
  const w = world();
  const a = w.minion('Shipping'),
    b = w.minion('Got the go');
  w.store.setSetting(shipPrepKey(b.id), { by: 'Cara', at: now - 60_000, note: null });
  await w.waits.poll();
  const alone = w.server.read()[0].next!;
  assert.deepEqual([alone.stage, alone.waitsOn?.chip, alone.waitsOn?.page?.href, alone.eta], ['line', `#${b.number} is preparing the ship`, `#/p/${w.citadel.id}/t/${b.number}`, null], 'alone, it is the next release');
  w.land(1, a.branch, now / 1000 - 40, 'waiting for CI since 14:02', 30);
  await w.waits.poll();
  const both = w.server.read()[0].next!;
  assert.deepEqual(
    both.changes.map((c) => [c.number, c.later ?? false]),
    [
      [a.number, false],
      [b.number, true],
    ],
    'behind the ship in the line, in the release after',
  );
  w.store.deleteSetting(shipPrepKey(b.id));
  assert.deepEqual(
    w.server.read()[0].next!.changes.map((c) => c.number),
    [a.number],
  );
});

test('a change offers a preview while its minion is open with a worktree, not once dismissed (#638)', async () => {
  const w = world();
  const a = w.minion('Open'),
    b = w.minion('Dismissed');
  w.land(1, a.branch, 0, 'waiting', 20);
  w.land(2, b.branch, 0, 'waiting', 10);
  w.store.updateTicket(b.id, { status: 'closed' });
  await w.waits.poll();
  const by = new Map(w.server.read()[0].next!.changes.map((c) => [c.ticketId, c.canPreview]));
  assert.equal(by.get(a.id), true);
  assert.equal(by.has(b.id), true, 'a dismissed minion still in the line is listed');
  assert.equal(by.get(b.id), undefined, "...but its preview can't start");
});

test('the estimate: only when the current stage and every one after it have a usual time and nothing waits', async () => {
  const w = world();
  w.store.setSetting('wait-usual', usuals);
  const a = w.minion();
  w.land(1, a.branch, now / 1000 - 10, 'deploying: boot check on a copy of the database', 4);
  await w.waits.poll();
  let n = w.server.read()[0].next!;
  assert.equal(n.stage, 'deploy');
  assert.equal(n.usual, 10);
  assert.equal(n.eta, now - 4000 + (10 + 40 + 0) * 1000, 'deploy, then restart, then live');

  // CI waiting for a runner to take the run: a wait, no estimate.
  w.land(1, a.branch, now / 1000 - 10, 'waiting for CI since 14:02', 4);
  await w.waits.poll();
  w.queued.add(a.id);
  n = w.server.read()[0].next!;
  assert.equal(n.stage, 'test');
  assert.equal(n.usual, null);
  assert.match(n.waitingOn!, /CI/);
  assert.match(n.brief!, /^CI: /, "the landing's short words, as the chat's readout says them (#630)");
  assert.equal(n.eta, null);
  w.queued.clear();
  assert.notEqual(w.server.read()[0].next!.eta, null, 'once a runner has it, the estimate is back');
  // Turns running that the restart ahead will wait for: no time promised.
  w.setTurns(1);
  assert.equal(w.server.read()[0].next!.eta, null);
  w.setTurns(0);

  // Merged, pulled, waiting on the idle restart behind running turns: hatched, no estimate.
  w.clearLine();
  w.ships.set(a.id, 'deploying');
  w.setTurns(2);
  await w.waits.poll();
  n = w.server.read()[0].next!;
  assert.equal(n.stage, 'restart');
  assert.equal(n.waitingOn, 'the restart waits for 2 running turns to end');
  assert.equal(n.eta, null);
  w.setTurns(0);
  n = w.server.read()[0].next!;
  assert.equal(n.waitingOn, null);
  assert.equal(n.usual, 40);
  assert.equal(n.eta, n.since + 40_000);

  // No usual time known for a stage ahead: no estimate.
  w.store.setSetting('wait-usual', { 'land:deploy': [10] });
  w.ships.delete(a.id);
  w.land(2, a.branch, now / 1000, 'deploying: running the tests', 1);
  await w.waits.poll();
  assert.equal(w.server.read()[0].next!.eta, null);
});

test('on main with no deploy coming waits for one; a failed deploy says why; a branch not landing is not in it', async () => {
  const w = world();
  const a = w.minion(),
    b = w.minion(),
    c = w.minion();
  w.ships.set(a.id, 'main');
  w.ships.set(b.id, 'failed');
  w.ships.set(c.id, 'branch');
  await w.waits.poll();
  const n = w.server.read()[0].next!;
  assert.deepEqual(
    n.changes.map((x) => [x.ticketId, x.stage, x.waitingOn]).sort(),
    [
      [a.id, 'deploy', 'on main, not deployed yet: the next change to ship takes it live, or the Taskmaster can run a deploy'],
      [b.id, 'deploy', 'ship failed'],
    ].sort(),
  );
  const since = n.since;
  now += 5000;
  assert.equal(w.server.read()[0].next!.since, since, "a stage's start stays put between polls, so the event isn't re-sent every poll");

  // A deploy run alone carries what's on main.
  w.land(1, 'tools/deploy.sh', now / 1000, 'deploying: boot check', 2);
  await w.waits.poll();
  const m = w.server.read()[0].next!;
  assert.equal(m.changes.find((x) => x.ticketId === a.id)!.waitingOn, null);
  assert.deepEqual(
    w.server.read()[0].line.map((e) => [e.name, e.ticketId]),
    [['tools/deploy.sh', null]],
  );
});

// #1368: the ship holding the line says what happened so far, from its land.sh lines, each #N a link to its minion.
test("the next release carries the holder's news, with its minions linked, and only the holder's", async () => {
  const asked: number[] = [];
  const w = world((id, name) => {
    asked.push(id);
    return [{ tone: 'bad', text: `${name(rider.branch)} dropped: it turned the train red; back in line: ${name('ticket/9999-gone')}` }];
  });
  const holder = w.minion('Holder'),
    rider = w.minion('Rider');
  w.land(1, holder.branch, now / 1000 - 40, 'finding the ship that turned the train red', 30);
  w.land(2, rider.branch, 0, 'waiting', 20);
  await w.waits.poll();
  const n = w.server.read()[0].next!;
  assert.deepEqual(asked, [holder.id], "only the holder's log is read");
  assert.deepEqual(n.news, [{ tone: 'bad', text: `#${rider.number} dropped: it turned the train red; back in line: 9999-gone`, refs: { [`#${rider.number}`]: rider.id } }]);
  w.failed.set(holder.id, ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/d.test.ts']);
  assert.deepEqual(w.server.read()[0].next!.news!.at(-1), { tone: 'bad', text: 'Failed so far: a.test.ts, b.test.ts, c.test.ts +1 more' }, "CI's failures so far, live, last");
  w.clearLine();
  await w.waits.poll();
  assert.equal(w.server.read()[0].next?.news, undefined, 'nobody holds the line: no news');
});

test('an idle target has no next release; no scheme yet, no target', async () => {
  const w = world();
  await w.waits.poll();
  assert.equal(w.server.read()[0].next, null);
  const none = new CitadelServer({ store: w.store, scheme: () => null, head: () => 'x', line: () => [], ticketFor: () => null, wait: () => null, ship: () => null, usual: () => null, interruptible: () => 0 });
  assert.deepEqual(none.read(), []);
});

test('live writes one row per new head, with the minions whose branch tips landed and their stage times', async () => {
  const w = world();
  const repo = join(root, `repo-${dirs}`);
  makeRepo(repo);
  gitAt(Date.now() - 3_600_000, repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  w.store.setProjectRepoDir(w.citadel.id, repo);
  // A minion created after base whose branch still sits at base: began there, no work of its own.
  const idle = w.minion('Idle');
  git(repo, 'branch', idle.branch, base);

  w.setHead(base);
  await w.server.live(base);
  let rows = w.store.listReleases(w.citadel.id, CITADEL_TARGET, 10);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].changes), [], 'the first row: nothing to compare with');

  // A lands: tracked through its stages, its rebased tip on main.
  const a = w.minion('Feature A');
  w.store.setSetting('wait-usual', usuals);
  const t0 = now;
  w.land(1, a.branch, now / 1000, 'starting', 0);
  await w.waits.poll();
  w.server.read();
  now += 20_000;
  w.land(1, a.branch, now / 1000 - 20, 'waiting for CI since 14:00', 0);
  await w.waits.poll();
  w.server.read();
  now += 90_000;
  w.land(1, a.branch, now / 1000 - 110, 'deploying: boot check', 0);
  await w.waits.poll();
  w.server.read();
  now += 10_000;
  w.clearLine();
  w.ships.set(a.id, 'deploying');
  await w.waits.poll();
  w.server.read();
  git(repo, 'checkout', '-q', '-b', a.branch);
  gitAt(Date.now(), repo, 'commit', '-q', '--allow-empty', '-m', 'A');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--ff-only', a.branch);
  const head = git(repo, 'rev-parse', 'HEAD');

  // A new server (the restart) reads the stage times back from the setting.
  const again = new CitadelServer({ store: w.store, scheme: () => w.store.getProject(w.citadel.id) ?? null, head: () => head, line: () => [], ticketFor: () => null, wait: () => null, ship: () => null, usual: () => null, interruptible: () => 0, now: () => now + 40_000 });
  await Promise.all([again.live(head), again.live(head)]);
  rows = w.store.listReleases(w.citadel.id, CITADEL_TARGET, 10);
  assert.equal(rows.length, 2, 'the same head twice writes one row');
  const row = rows[0];
  assert.equal(row.version, head);
  assert.equal(row.outcome, 'live');
  assert.equal(row.started_at, t0);
  assert.equal(row.live_at, now + 40_000);
  assert.deepEqual(
    JSON.parse(row.changes).map((c: { ticketId: number }) => c.ticketId),
    [a.id],
    'the idle branch at base is not a change',
  );
  assert.deepEqual(JSON.parse(row.stages), { rebase: 20, test: 90, deploy: 10, restart: 40 });
  assert.equal(w.store.getSetting<Record<string, unknown>>('releases-tracking')?.[a.id], undefined, 'its tracking goes with the row');

  // The reader shows it as current, the first as recent.
  w.setHead(head);
  w.ships.set(a.id, 'live');
  await w.waits.poll();
  const [t] = w.server.read();
  assert.equal(t.current!.version, head);
  assert.deepEqual([t.current!.number, t.current!.link], [2, '/'], 'the second row, linked to the site');
  assert.deepEqual(t.current!.changes, [{ ticketId: a.id, number: a.number, title: 'Feature A' }]);
  assert.deepEqual(
    t.recent.map((r) => [r.version, r.number, r.link]),
    [[base, 1, null]],
    'an older release has nothing left to open',
  );
  assert.equal(t.next, null);

  // git can't say what landed (the last row's commit is gone): no row, rather than one with its changes lost.
  w.store.addRelease({ project_id: w.citadel.id, target: CITADEL_TARGET, version: '0'.repeat(40), changes: '[]', started_at: null, live_at: 1, outcome: 'live', stages: '{}' });
  const error = console.error;
  console.error = () => {};
  try {
    await again.live(head);
  } finally {
    console.error = error;
  }
  assert.equal(w.store.listReleases(w.citadel.id, CITADEL_TARGET, 1)[0].version, '0'.repeat(40));
});

test('Releases: test copies go to the target whose code they run, else to the scheme; a change is sent once, per scheme', async () => {
  const w = world();
  const delve = w.store.createProject('Delve', null);
  const mine = w.minion('Has a preview');
  const theirs = w.store.createTicket({ project_id: delve.id, title: 'Theirs', permission_mode: 'default', created_by: 'Cara' });
  w.store.setSetting(`preview:${mine.id}`, { at: now });
  w.store.setSetting(`preview:${theirs.id}`, { at: now });
  type Sent = { type: string; projectId: number; releases: { testCopies: unknown[] } };
  const sent: Sent[] = [];
  let builds = [7];
  const releases = new Releases({
    store: w.store,
    readers: [w.server],
    broadcast: (m) => sent.push(m as Sent),
    testCopies: () => previewCopies(w.store, { own: () => w.store.getProject(w.citadel.id) ?? null, running: (k) => (k === 'build-7' ? { commit: 'b7' } : null), builds: () => builds }),
  });
  const all = releases.view(() => true);
  const c = all.find((s) => s.projectId === w.citadel.id)!;
  assert.deepEqual(
    c.targets[0].testCopies.map((x) => [x.kind, x.path, x.running, x.commit]),
    [
      ['preview', `preview/${mine.id}/`, false, null],
      ['build-preview', 'preview/build/7/', true, 'b7'],
    ],
  );
  assert.deepEqual(c.testCopies, []);
  assert.equal(c.targets[0].next, null);
  const d = all.find((s) => s.projectId === delve.id)!;
  assert.deepEqual(d.targets, [], 'a scheme with no target still lists its test copies');
  assert.deepEqual(
    d.testCopies.map((x) => [x.ticketId, x.target]),
    [[theirs.id, null]],
  );
  assert.deepEqual(
    releases.view((id) => id === delve.id).map((s) => s.projectId),
    [delve.id],
  );
  // A change on its way: the next release links that change's test copy, not a running one that doesn't carry it (build 7).
  w.ships.set(mine.id, 'main');
  await w.waits.poll();
  assert.equal(releases.read().find((s) => s.projectId === w.citadel.id)!.targets[0].next?.link, `/preview/${mine.id}/`);

  releases.poll();
  assert.deepEqual<Sent[]>(sent, [], 'the first poll sends nothing: pages ask when they open');
  releases.poll();
  assert.deepEqual<Sent[]>(sent, []);
  builds = [];
  releases.poll();
  assert.deepEqual(
    sent.map((m) => [m.type, m.projectId]),
    [['releases', w.citadel.id]],
    'only the scheme whose part changed',
  );
  w.store.deleteSetting(`preview:${theirs.id}`);
  releases.poll();
  assert.deepEqual(sent.at(-1), { type: 'releases', projectId: delve.id, releases: { projectId: delve.id, targets: [], testCopies: [] } }, 'a scheme left with nothing is sent empty');
  w.store.setSetting(`preview:${theirs.id}`, { at: now });
  releases.poll();
  assert.equal(sent.at(-1)!.releases.testCopies.length, 1, 'a scheme that gets something after the first poll is sent too');
});

test('Releases: a target the releaseKey dep names carries releaseKey for its Make release key button (#837); others carry none', async () => {
  const w = world();
  const keyless = new Releases({ store: w.store, readers: [w.server], broadcast: () => {}, testCopies: () => [], releaseKey: (tv) => (tv.target.id === CITADEL_TARGET ? 'twi' : null) });
  assert.equal(keyless.read().find((s) => s.projectId === w.citadel.id)!.targets[0].releaseKey, 'twi');
  const keyed = new Releases({ store: w.store, readers: [w.server], broadcast: () => {}, testCopies: () => [], releaseKey: () => null });
  assert.ok(!('releaseKey' in keyed.read().find((s) => s.projectId === w.citadel.id)!.targets[0]));
});

test('memberSchemes: the schemes a person owns or is in, admin or not', async () => {
  const w = world();
  const josh = w.store.createUser({ name: 'Josh', login: 'josh', admin: true });
  const other = w.store.createProject('Other', null, josh.id);
  const third = w.store.createProject('Third', null);
  w.store.addMember(w.citadel.id, josh.id);
  assert.deepEqual([...w.store.memberSchemes(josh.id)].sort(), [w.citadel.id, other.id].sort());
  assert.ok(!w.store.memberSchemes(josh.id).has(third.id));
});

test('the releases table: an older database gets it on open, and a row reads back', async () => {
  const f = join(root, 'old.db');
  new Store(f).db.close();
  const raw = new DatabaseSync(f);
  raw.exec('DROP TABLE releases');
  raw.close();
  const store = new Store(f);
  const p = store.createProject('P', null);
  store.addRelease({ project_id: p.id, target: 't', version: 'v1', changes: '[]', started_at: null, live_at: 5, outcome: 'live', stages: '{}' });
  store.addRelease({ project_id: p.id, target: 't', version: 'v2', changes: '[]', started_at: 1, live_at: 6, outcome: 'live', stages: '{"deploy":3}' });
  assert.deepEqual(
    store.listReleases(p.id, 't', 1).map((r) => [r.version, r.stages]),
    [['v2', '{"deploy":3}']],
  );
  store.deleteProject(p.id);
  assert.deepEqual(store.listReleases(p.id, 't', 5), [], "a scheme's releases go with it");
});

test("opening the database before 69 drops only Peek Auras' Windows Builds 1277-1291 recorded live too early (#1019)", async () => {
  const path = join(root, 'early-builds.db');
  const store = new Store(path);
  const peek = store.createProject('Peek Auras', null);
  const other = store.createProject('Other', null);
  const add = (project: number, target: string, version: string, outcome = 'live') => store.addRelease({ project_id: project, target, version, changes: '[]', started_at: 1, live_at: 2, outcome, stages: '{}' });
  for (const n of [1275, 1277, 1279, 1282, 1284, 1286, 1289, 1291, 1292]) add(peek.id, 'ci:windows:release', `run:${n}`);
  add(peek.id, 'app:peek-auras', 'run:1277');
  add(other.id, 'ci:windows:release', 'run:1279');
  add(peek.id, 'ci:windows:release', 'run:1280', 'failed');
  store.setSetting('schema_version', 68);
  store.db.close();
  const left = () => (again.db.prepare('SELECT project_id, target, version FROM releases ORDER BY id').all() as { project_id: number; target: string; version: string }[]).map((r) => `${r.project_id === peek.id ? 'peek' : 'other'} ${r.target} ${r.version}`);
  let again = new Store(path);
  assert.deepEqual(left(), ['peek ci:windows:release run:1275', 'peek ci:windows:release run:1292', 'peek app:peek-auras run:1277', 'other ci:windows:release run:1279', 'peek ci:windows:release run:1280']);
  // Once: a build recorded again later stays.
  again.addRelease({ project_id: peek.id, target: 'ci:windows:release', version: 'run:1291', changes: '[]', started_at: 3, live_at: 4, outcome: 'live', stages: '{}' });
  again.db.close();
  again = new Store(path);
  assert.ok(left().includes('peek ci:windows:release run:1291'));
  again.db.close();
});

test('a ship train (#1303): the riders are in the release under way, right behind the front, not later and not movable', async () => {
  const w = world();
  const f = w.minion('Front'),
    r1 = w.minion('Rider one'),
    r2 = w.minion('Rider two'),
    x = w.minion('Waiter');
  w.land(1, f.branch, now / 1000 - 40, 'waiting for CI since 14:02', 30);
  w.land(2, r1.branch, 0, `riding in ${f.branch}'s ship train`, 20);
  w.land(3, x.branch, 0, 'waiting', 15);
  w.land(4, r2.branch, 0, `riding in ${f.branch}'s ship train`, 10); // joined the train after a plain waiter
  await w.waits.poll();
  const n = w.server.read()[0].next!;
  assert.deepEqual(
    n.changes.map((c) => [c.ticketId, c.train?.role, !!c.later]),
    [
      [f.id, 'front', false],
      [r1.id, 'rider', false],
      [r2.id, 'rider', false],
      [x.id, 'waiting', true],
    ],
  );
  assert.equal(n.changes[0].train?.size, 3);
  assert.equal(n.changes[1].waitingOn, null, 'a rider is being tested, not waiting for a place');
  assert.deepEqual(
    w.server.read()[0].line.map((e) => e.movable),
    [false, false, false, false],
  );
});

test("a ship that holds the line (a Regenerate ship, #1827) is first among the waiters, can't be moved, and says why", async () => {
  const w = world();
  const a = w.minion('Plain'),
    h = w.minion('Reformat');
  w.land(1, a.branch, 0, 'waiting', 20);
  w.land(2, h.branch, 0, 'waiting', 10);
  for (const [n, end] of [
    ['0000000001', 'order\n'],
    ['0000000002', 'order\nhold\n'],
  ])
    appendFileSync(join(w.state, 'queue', n), end);
  await w.waits.poll();
  const line = w.server.read()[0].line;
  assert.deepEqual(
    line.map((e) => [e.ticketId, e.movable]),
    [
      [h.id, false],
      [a.id, true],
    ],
  );
  assert.match(line[0].why ?? '', /holds the line/);
});

// #1398: a fix shipped without a go says so on its Releases row, read from its newest shipped line; one still on its way
// with no shipped line yet, or shipped with a go, shows nothing.
test('Releases: a change that shipped as a fix without a go carries its line', async () => {
  const w = world();
  const fix = w.minion('Guard fix'),
    plain = w.minion('Plain');
  w.ships.set(fix.id, 'main');
  w.ships.set(plain.id, 'main');
  await w.waits.poll();
  const releases = new Releases({ store: w.store, readers: [w.server], broadcast: () => {}, testCopies: () => [] });
  const next = () => releases.read().find((s) => s.projectId === w.citadel.id)!.targets[0].next!.changes;
  assert.deepEqual(
    next().map((c) => c.fix),
    [undefined, undefined],
    'no shipped line yet',
  );
  const line = 'Shipped as a fix without a go: test/guard.test.ts (red on abc1234)';
  w.store.addEvent(fix.id, 'note', { text: `Shipped abc1234 "x": Guard fix. Risk high: guard file. ${line}. Live now.` });
  w.store.addEvent(plain.id, 'note', { text: 'Shipped def5678 "y": Plain. Risk high: guard file. Go: Cara, 3:05 PM PST. Live now.' });
  w.store.addEvent(fix.id, 'note', { text: 'Shipped and live, so the server dismissed this minion.' });
  assert.deepEqual(Object.fromEntries(next().map((c) => [c.ticketId, c.fix])), { [fix.id]: line, [plain.id]: undefined });
});

test("opening the database before 135 deletes only #2426's leaked 'ran here; exit 5' jobs (#2450)", async () => {
  const path = join(root, 'leaked-jobs.db');
  const store = new Store(path);
  const p = store.createProject('Jobs fix', null);
  const m = store.db.prepare("INSERT INTO machines (name, token_hash, created_by, created_at) VALUES ('desk', 'x', 't', 1)").run().lastInsertRowid;
  const add = (askedBy: string, reason: string, state = 'failed') =>
    Number(
      store.db
        .prepare(`INSERT INTO machine_jobs (machine_id, project_id, asked_by, kind_name, kind, kind_hash, limit_s, reason, state, exit_code, created_at)
          VALUES (?, ?, ?, 'other', '{}', 'h', 60, ?, ?, 5, 1)`)
        .run(m, p.id, askedBy, reason, state).lastInsertRowid,
    );
  const ASKER = '#2426 Retire the old runner rules (P7)';
  const gone = [add(ASKER, "sh -c 'echo ran here; exit 5'"), add(ASKER, "sh -c 'echo ran here; exit 5'")];
  const upd = (id: number, set: string) => store.db.exec(`UPDATE machine_jobs SET ${set} WHERE id = ${id}`);
  const viaInputs = add(ASKER, '');
  upd(viaInputs, `inputs = '["sh -c ''echo ran here; exit 5''"]'`);
  gone.push(viaInputs);
  const otherKind = add(ASKER, "sh -c 'echo ran here; exit 5'");
  upd(otherKind, "kind_name = 'build'");
  const otherExit = add(ASKER, "sh -c 'echo ran here; exit 5'");
  upd(otherExit, 'exit_code = 6');
  const keep = [otherKind, otherExit, add('#9 someone else', "sh -c 'echo ran here; exit 5'"), add(ASKER, 'a real job'), add(ASKER, "sh -c 'echo ran here; exit 5'", 'done')];
  store.setSetting('schema_version', 134);
  store.db.close();
  const ids = () => (new Store(path).db.prepare('SELECT id FROM machine_jobs ORDER BY id').all() as { id: number }[]).map((r) => r.id);
  assert.deepEqual(ids(), keep, 'the two leaked rows go, the lookalikes stay');
  assert.equal(gone.length, 3);
  assert.deepEqual(ids(), keep, 'a second opening changes nothing');
});

test('polls asked for while one reads the ship line off the thread are that one, and a later one reads again (#2869)', async () => {
  const w = world();
  let reads = 0;
  let waiting: (() => void)[] = [];
  const open = () => (waiting.forEach((go) => go()), (waiting = []));
  const reader = { read: () => (reads++, []) };
  const releases = new Releases({ store: w.store, readers: [reader], broadcast: () => {}, testCopies: () => new Map(), lines: () => new Promise<void>((r) => void waiting.push(r)) });
  const three = [releases.pollA(), releases.pollA(), releases.pollA()];
  open();
  await Promise.all(three);
  assert.equal(reads, 1);
  const later = releases.pollA();
  open();
  await later;
  assert.equal(reads, 2);
});

test('a failed read of the ship line fails its poll only: the next one reads again', async () => {
  const w = world();
  let fail = true;
  let reads = 0;
  const releases = new Releases({ store: w.store, readers: [{ read: () => (reads++, []) }], broadcast: () => {}, testCopies: () => new Map(), lines: async () => assert.ok(!fail, 'no line') });
  await assert.rejects(releases.pollA(), /no line/);
  fail = false;
  await releases.pollA();
  assert.equal(reads, 1);
});

test('the ship line reads open minions only, and still shows a dismissed one that is in it (#2869)', async () => {
  const w = world(() => [{ tone: 'info', text: 'carries #2' } as never]);
  const holder = w.minion('Holder');
  const rider = w.minion('Dismissed');
  w.minion('Old');
  w.store.updateTicket(rider.id, { status: 'closed' });
  w.store.updateTicket(3, { status: 'closed' });
  w.land(1, holder.branch, 1, 'running the tests', 5);
  w.land(2, rider.branch, 0, '', 5);
  await w.waits.poll();
  const list = w.store.listTickets.bind(w.store);
  const asked: (boolean | undefined)[] = [];
  w.store.listTickets = (id, open) => (asked.push(open), list(id, open));
  const next = w.server.read()[0].next!;
  assert.deepEqual(asked, [true]);
  assert.deepEqual(
    next.changes.map((c) => c.ticketId),
    [holder.id, rider.id],
  );
  assert.deepEqual(next.news?.at(-1)?.refs, { '#2': rider.id }, 'a dismissed minion named in the news is still linked');
});

test("the incoming copy's warm-up reads every scheme's open cards and the notes the release cards look through (#2869)", async () => {
  const w = world();
  const shipped = w.minion();
  const failed = w.minion();
  const other = w.minion();
  w.store.addRelease({ project_id: w.citadel.id, target: CITADEL_TARGET, version: 'v1', changes: JSON.stringify([{ ticketId: shipped.id, number: shipped.number, title: 'T' }]), started_at: now, live_at: now, outcome: 'live', stages: '{}' });
  w.store.setSetting(`ship-failures:${w.citadel.id}`, [{ ticketId: failed.id, at: now }]);
  // An app whose live release is older than its 11 newest deploys, which all failed.
  const live = w.minion();
  const deploy = (outcome: string, changes: unknown[]) => w.store.addContraptionDeploy({ name: 'app', from_sha: null, to_sha: 'x', by: 'Cara', started_at: now, finished_at: now, outcome, stages: '{}', changes: JSON.stringify(changes) });
  deploy('deployed', [{ ticketId: live.id }]);
  for (let i = 0; i < 11; i++) deploy('failed', []);
  for (const [i, m] of [shipped, failed, live, other].entries()) w.store.addEvent(m.id, 'note', { text: 'x'.repeat(10 ** i) });
  assert.equal(w.store.warmReleaseNotes(), 111 + 3 * '{"text":""}'.length, 'the notes of the released minion, the failed one and the live one, not the fourth');
  const card = w.store.addEvent(other.id, 'question', { id: 'q1', questions: [{ question: 'A?' }] });
  w.store.addEvent(other.id, 'user_message', { author: 'Cara', text: 'yes', answer: { questionId: 'q1' } });
  const { reader } = (await warmUp(w.store.db.location()!, () => {}))!;
  assert.ok(reader.doneCards.has(card.id), 'the answered card was looked up, its chat read');
  reader.db.close();
});
