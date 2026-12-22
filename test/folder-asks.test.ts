// Folders added when first needed (#2599, src/folder-asks.ts): which folder is a scheme's, the first ask's one card to the
// machine's owner, a repeat ask's none, and the card's click that clones, adds the standard tasks and ticks the folder.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { addFolder, folderCheck, folderNeeded, folderRejected, handListed, noFolder, schemeFolder, standardTasks, type FolderCard } from '../src/folder-asks.ts';
import type { FolderAnswer, FolderAsk } from '../src/machine-folders.ts';
import type { Lend } from '../src/machines.ts';
import { tempRoot } from './helpers.ts';

const tmp = tempRoot('folder-asks-');
after(() => tmp.teardown());

const peek = { name: 'Peek Auras', repo_url: 'https://github.com/caraminden/peek-auras' };

test("a scheme's folder is a ticked one named for its repo or itself, whatever the dashes; another scheme's isn't", () => {
  const f = (name: string, path = `C:\\work\\${name}`) => ({ name, path });
  assert.equal(schemeFolder([f('peek-auras')], ['peek-auras'], peek), 'peek-auras');
  // dragonbox's, by hand before #2599
  assert.equal(schemeFolder([f('peekauras')], ['peekauras'], peek), 'peekauras');
  assert.equal(schemeFolder([f('pa', 'D:\\src\\Peek-Auras\\')], ['pa'], peek), 'pa');
  assert.equal(schemeFolder([f('peek-auras')], [], peek), null, 'not ticked: no minion sees it');
  assert.equal(schemeFolder([f('claude-coordinator')], ['claude-coordinator'], peek), null);
  assert.equal(schemeFolder([f('x')], ['x'], { name: '', repo_url: null }), null);
});

test("a ticked folder named for no scheme may be any scheme's (added by hand under another name), so it still counts; one named for another scheme never does", () => {
  const f = (name: string) => ({ name, path: `C:\\src\\${name}` });
  const citadel = { name: 'Citadel', repo_url: 'https://github.com/caraminden/claude-coordinator' };
  const all = [peek, citadel];
  assert.equal(schemeFolder([f('proj-win')], ['proj-win'], peek, all), 'proj-win');
  assert.equal(schemeFolder([f('proj-win')], ['proj-win'], peek), null, 'without the schemes, only a name match');
  assert.equal(schemeFolder([f('claude-coordinator')], ['claude-coordinator'], peek, all), null);
  assert.equal(schemeFolder([f('claude-coordinator'), f('peek-auras')], ['claude-coordinator', 'peek-auras'], peek, all), 'peek-auras');
  assert.equal(schemeFolder([f('proj-win')], [], peek, all), null, 'not ticked');
  assert.deepEqual(
    noFolder([{ role: 'screen', on: true, projects: [1] }], [f('proj-win')], ['proj-win'], () => peek, all),
    [],
  );
});

test('no folder yet: the schemes on a switched-on Windows screen role with no folder there, none while offline', () => {
  const schemes: Record<number, { name: string; repo_url: string | null }> = { 1: peek, 2: { name: 'Citadel', repo_url: 'https://github.com/caraminden/claude-coordinator' }, 3: { name: 'Delve', repo_url: null } };
  const roles = [
    { role: 'screen' as const, on: true, projects: [1, 2, 3] },
    { role: 'tools' as const, on: true, projects: [4] },
  ];
  const folders = [{ name: 'claude-coordinator', path: 'C:\\work\\claude-coordinator' }];
  assert.deepEqual(
    noFolder(roles, folders, ['claude-coordinator'], (id) => schemes[id]),
    [1, 3],
  );
  assert.equal(
    noFolder(roles, null, [], (id) => schemes[id]),
    null,
  );
  assert.deepEqual(
    noFolder([{ ...roles[0]!, on: false }], folders, [], (id) => schemes[id]),
    [],
  );
});

test("the standard tasks are run and build, and run-gpu only copied from a folder that has the box's GPU script", () => {
  assert.deepEqual(
    standardTasks([]).map((t) => [t.task, t.screen]),
    [
      ['run', true],
      ['build', false],
    ],
  );
  const gpu = ['powershell.exe', '-File', 'C:\\citadel-box\\gpu.ps1', '-Run'];
  const withGpu = standardTasks([{ name: 'other', path: 'C:\\work\\other', tasks: [{ name: 'run-gpu', run: gpu, about: 'with the GPU', args: true }] }]);
  assert.deepEqual(withGpu.at(-1), { task: 'run-gpu', run: gpu, about: 'with the GPU', screen: true });
});

/** A store with Cara's PC lending its screen to Peek Auras, two minions there, and a fake of the machines and runner. */
function world(repoUrl: string | null = peek.repo_url) {
  const store = new Store(join(tmp.dir, `db-${Math.random().toString(36).slice(2)}.sqlite`));
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const project = store.createProject(peek.name, repoUrl, cara.id);
  // The PC's folder already there is another scheme's, so it can't be Peek Auras's under another name.
  store.createProject('Other', 'https://github.com/caraminden/other', cara.id);
  const machine = store.createMachine('cara-desktop', 'hash', 'Cara', cara.id);
  const a = store.createTicket({ project_id: project.id, title: 'a', permission_mode: 'default', created_by: 'Cara' });
  const b = store.createTicket({ project_id: project.id, title: 'b', permission_mode: 'default', created_by: 'Cara' });
  const told: [number, string][] = [];
  const asked: Omit<FolderAsk, 'id'>[] = [];
  const notified: unknown[] = [];
  const state = {
    lend: { server: null, workspaces: ['other'] } as Lend,
    workspaces: [{ name: 'other', path: 'C:\\work\\other', tasks: [] as { name: string; run: string[]; about: string; args: boolean }[] }],
    online: true,
    cloneAnswer: { ok: true, name: 'peek-auras', path: 'C:\\work\\peek-auras' } as FolderAnswer,
    taskAnswer: { ok: true } as FolderAnswer,
  };
  const machines = {
    view: () => ({ workspaces: state.workspaces, lend: state.lend, tasks_here: true }),
    isOnline: () => state.online,
    setLend: (_id: number, lend: Lend) => (state.lend = lend),
    tellMinion: (t: number, text: string) => told.push([t, text]),
    folderEdits: {
      clones: new Map(),
      clone: async (_id: number, _scheme: string, slug: string) => (asked.push({ op: 'clone', url: slug }), state.cloneAnswer),
      ask: async (_id: number, msg: Omit<FolderAsk, 'id'>): Promise<FolderAnswer> => (asked.push(msg), state.taskAnswer),
      changed: () => {},
    },
  };
  const runner = { emit: (id: number, kind: string, data: unknown) => store.addEvent(id, kind, data), broadcastTicket: () => {} };
  const app = { store, machines, runner, notify: (...args: unknown[]) => notified.push(args) } as never;
  const cards = (t: { id: number }) => store.eventsOfKinds(t.id, ['plan']).map((e) => JSON.parse(e.data));
  return { store, app, project, machine, a, b, told, asked, notified, state, cards };
}

test("the first ask posts one card to the machine's owner; a second ask, from another minion too, adds none and joins the waiting", () => {
  const w = world();
  const first = folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  assert.match(first, /cara-desktop has no folder for Peek Auras yet/);
  assert.match(first, /sent Cara \(its owner\) a card to clone caraminden\/peek-auras/);
  assert.match(first, /You get a message in this chat when the folder is ready/);
  const [card] = w.cards(w.a);
  assert.equal(card.status, 'pending');
  assert.equal(card.to, 'Cara');
  assert.deepEqual(card.folderAdd, { id: w.machine.id, name: 'cara-desktop', owner: 'Cara', scheme: { id: w.project.id, name: 'Peek Auras' }, repo: 'caraminden/peek-auras', page: `#/p/${w.project.id}/machines/cara-desktop` });
  assert.equal(w.notified.length, 1);

  const again = folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  const other = folderNeeded(w.app, w.machine.id, w.project.id, w.b.id);
  assert.match(other, /Cara \(its owner\) already has a card to clone caraminden\/peek-auras there/);
  assert.match(again, /already has a card/);
  assert.equal(w.cards(w.a).length, 1, 'no second card');
  assert.equal(w.cards(w.b).length, 0);
  assert.equal(w.notified.length, 1, 'nobody notified twice');
});

test("the card's click clones the repo, adds run and build to the new folder and ticks it; both minions hear once it is there", async () => {
  const w = world();
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  folderNeeded(w.app, w.machine.id, w.project.id, w.b.id);
  const [card] = w.cards(w.a);
  await addFolder(w.app, card.folderAdd as FolderCard);
  assert.deepEqual(
    w.asked.map((x) => [x.op, x.url ?? x.task, x.name ?? null, x.screen ?? null]),
    [
      ['clone', 'caraminden/peek-auras', null, null],
      ['task', 'run', 'peek-auras', true],
      ['task', 'build', 'peek-auras', false],
    ],
  );
  assert.deepEqual(w.state.lend.workspaces, ['other', 'peek-auras']);
  assert.equal(w.told.length, 0, 'nobody is told before the agent reports the folder');

  // The agent reports its config again with the folder in it.
  w.state.workspaces.push({ name: 'peek-auras', path: 'C:\\work\\peek-auras', tasks: [] });
  folderCheck(w.app);
  assert.deepEqual(
    w.told.map(([t]) => t),
    [w.a.id, w.b.id],
  );
  assert.match(w.told[0]![1], /cara-desktop has Peek Auras's folder now \(peek-auras\): call mcp__windows__workspaces/);
  // Done: the next ask finds the folder and the waiting list is gone.
  folderCheck(w.app);
  assert.equal(w.told.length, 2);
});

test('a folder already there, added by hand, is ticked as it is: no task is written to it', async () => {
  const w = world();
  w.state.cloneAnswer = { ok: true, name: 'peek', path: 'C:\\work\\peek-auras', had: true };
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  await addFolder(w.app, w.cards(w.a)[0].folderAdd);
  assert.deepEqual(
    w.asked.map((x) => x.op),
    ['clone'],
  );
  assert.deepEqual(w.state.lend.workspaces, ['other', 'peek']);
});

/** The next card's Approve, once an add failed: what was asked of the agent this time. */
async function retry(w: ReturnType<typeof world>) {
  w.asked.length = 0;
  folderNeeded(w.app, w.machine.id, w.project.id, w.b.id);
  await addFolder(w.app, w.cards(w.b).at(-1).folderAdd);
  return w.asked.map((x) => x.task ?? x.op);
}
const LISTED = { ok: true, name: 'peek-auras', path: 'C:\\work\\peek-auras', had: true } as const;

test("an add Citadel began whose task step failed gets its missing tasks on the next card's Approve; a task already there is left alone", async () => {
  const w = world();
  w.state.taskAnswer = { ok: false, error: "the machine's agent disconnected", lost: true };
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  await addFolder(w.app, w.cards(w.a)[0].folderAdd);
  assert.match(w.told[0]![1], /its run task wasn't added/);
  assert.deepEqual(w.state.lend.workspaces, ['other'], 'not lent half done');

  // Its run task did reach the file: only the answer was lost.
  w.state.workspaces.push({ name: 'peek-auras', path: 'C:\\work\\peek-auras', tasks: [{ name: 'run', run: ['pwsh'], about: '', args: true }] });
  w.state.cloneAnswer = LISTED;
  w.state.taskAnswer = { ok: true };
  folderCheck(w.app);
  assert.deepEqual(await retry(w), ['clone', 'build']);
  assert.deepEqual(w.state.lend.workspaces, ['other', 'peek-auras']);

  // Finished, so forgotten: taken out and listed by hand later, it is its owner's.
  w.state.lend = { server: null, workspaces: ['other'] };
  assert.deepEqual(await retry(w), ['clone']);
});

test("a clone whose answer was lost is still Citadel's add; one its owner listed by hand, before or since, never is", async () => {
  const lost = async (before: (w: ReturnType<typeof world>) => void, since: (w: ReturnType<typeof world>) => void = () => {}) => {
    const w = world();
    before(w);
    w.state.cloneAnswer = { ok: false, error: "the machine's agent disconnected", lost: true };
    folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
    await addFolder(w.app, w.cards(w.a)[0].folderAdd);
    since(w);
    w.state.cloneAnswer = LISTED;
    return retry(w);
  };
  const list = (w: ReturnType<typeof world>) => w.state.workspaces.push({ name: 'peek-auras', path: 'C:\\work\\peek-auras', tasks: [] });
  assert.deepEqual(await lost(() => {}, list), ['clone', 'run', 'build']);
  assert.deepEqual(await lost(list), ['clone'], 'listed by hand before the first try');
  assert.deepEqual(
    await lost(
      () => {},
      (w) => (list(w), handListed(w.app, w.machine.id, 'peek-auras')),
    ),
    ['clone'],
    'added by its path on the page since',
  );
});

test("a retry the agent refuses (its config is broken just then) doesn't lose the add: the try after it still adds the tasks", async () => {
  const w = world();
  w.state.taskAnswer = { ok: false, error: "the machine's agent disconnected", lost: true };
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  await addFolder(w.app, w.cards(w.a)[0].folderAdd);
  w.state.taskAnswer = { ok: true };
  w.state.cloneAnswer = { ok: false, error: "machine-agent.json isn't valid JSON: fix it by hand first" };
  assert.deepEqual(await retry(w), ['clone']);
  w.state.cloneAnswer = LISTED;
  assert.deepEqual(await retry(w), ['clone', 'run', 'build']);
});

test('after a clone the agent refused, a folder its owner then listed by hand gets no tasks', async () => {
  const w = world();
  w.state.cloneAnswer = { ok: false, error: 'This computer has no GitHub login that can read caraminden/peek-auras' };
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  await addFolder(w.app, w.cards(w.a)[0].folderAdd);
  w.state.cloneAnswer = LISTED;
  assert.deepEqual(await retry(w), ['clone']);
});

test('a folder added on the page while the card waits settles the card and tells the minion', () => {
  const w = world();
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  w.state.workspaces.push({ name: 'peek-auras', path: 'C:\\work\\peek-auras', tasks: [] });
  w.state.lend = { server: null, workspaces: ['other', 'peek-auras'] };
  folderCheck(w.app);
  assert.equal(w.cards(w.a)[0].status, 'settled');
  assert.deepEqual(
    w.told.map(([t]) => t),
    [w.a.id],
  );
});

test('a failed clone tells the minions why, and the next ask makes a new card', async () => {
  const w = world();
  w.state.cloneAnswer = { ok: false, error: 'This computer has no GitHub login that can read caraminden/peek-auras' };
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  await addFolder(w.app, w.cards(w.a)[0].folderAdd);
  assert.match(w.told[0]![1], /couldn't add Peek Auras's folder on cara-desktop: This computer has no GitHub login/);
  assert.deepEqual(w.state.lend.workspaces, ['other']);
  assert.match(folderNeeded(w.app, w.machine.id, w.project.id, w.b.id), /sent Cara \(its owner\) a card/);
});

test('a dismissed card makes way: the next ask posts a new one instead of pointing at it', () => {
  const w = world();
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  const ev = w.store.eventsOfKinds(w.a.id, ['plan'])[0]!;
  w.store.setEventData(ev.id, { ...JSON.parse(ev.data), status: 'dismissed' });
  assert.match(folderNeeded(w.app, w.machine.id, w.project.id, w.b.id), /sent Cara \(its owner\) a card/);
  assert.equal(w.cards(w.b).length, 1);
});

test("a turned-down card tells the other waiting minions (the card's own hears its answer) and nothing is cloned", () => {
  const w = world();
  folderNeeded(w.app, w.machine.id, w.project.id, w.a.id);
  folderNeeded(w.app, w.machine.id, w.project.id, w.b.id);
  folderRejected(w.app, w.cards(w.a)[0].folderAdd, 'Cara');
  assert.deepEqual(
    w.told.map(([t]) => t),
    [w.b.id],
  );
  assert.equal(w.asked.length, 0);
});

test('with no GitHub repo there is nothing to click: no card, and the minion is told who adds it by hand', () => {
  const w = world(null);
  assert.match(folderNeeded(w.app, w.machine.id, w.project.id, w.a.id), /Citadel can't clone one: Peek Auras has no GitHub repo set. Cara \(its owner\) can add a folder by hand/);
  assert.equal(w.cards(w.a).length, 0);
});
