import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { Store } from '../src/db.ts';
import { MachinePools, type MachinePoolsDeps } from '../src/machine-pools.ts';
import type { WorkerInfo } from '../src/machine-turn.ts';
import { hostLoad } from '../public/machine-worker.mjs';

// Build 7 T4: what each connected machine lends, what holds it, and which turns it may run (Josh, 2026-11-25: "owner's turns only").
const root = mkdtempSync(join(tmpdir(), 'machine-pools-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const MIN = 60_000;
const T = Date.UTC(2026, 10, 25, 22, 14); // 2:14 PM PST
let n = 0;

function setup() {
  const store = new Store(join(root, `${++n}.db`));
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const project = store.createProject('P', null);
  store.addMember(project.id, josh.id);
  store.addMember(project.id, cara.id);
  const m = store.createMachine('desk', 'h', 'Josh', josh.id);
  store.setMachineProjects(m.id, [project.id]);
  store.setMachineRole(m.id, 'turns', { on: true, projects: [project.id] }); // its Minion turns role (Build 7 M1): what `lends` stands for
  const s = { online: true, lends: true, ships: false, claude: '2.1.0' as string | null, now: T, info: { claude: '2.1.0 (Claude Code)', max: 4, at: T, load: { cpu: 12, mem: 1, freeGb: 20 }, signedIn: true } as WorkerInfo | null, hold: null as string | null, changed: 0 };
  const build = (extra: Partial<MachinePoolsDeps> = {}) =>
    new MachinePools({ ...extra, store, online: () => s.online, lends: () => s.lends, info: () => s.info, ships: () => s.ships, hold: () => s.hold, claude: () => Promise.resolve(s.claude && `${s.claude} (Claude Code)`), changed: () => void s.changed++, now: () => s.now });
  const pools = build();
  return { store, josh, cara, project, m, s, build, pools, why: () => pools.machines()[0].block?.why ?? null };
}
let t: ReturnType<typeof setup>;
beforeEach(async () => {
  t = setup();
  t.pools.machines();
  await Promise.resolve(); // its claude's version
});

test('a machine that lends workers is a place, with its owner, cap and load', () => {
  assert.deepEqual(t.pools.machines(), [{ id: t.m.id, name: 'desk', owner: t.josh.id, cap: 4, block: null, away: null, load: { reading: { cpu: 12, mem: 1 }, box: { freeGb: 20, level: 'ok' }, at: T }, priority: null }]);
  // Build 7 M6: its owner's order, from its row.
  t.store.updateMachine(t.m.id, { priority: 2 });
  assert.deepEqual(
    t.pools.machines().map((m) => m.priority),
    [2],
  );
  t.store.updateMachine(t.m.id, { priority: null });
  t.s.lends = false;
  assert.deepEqual(t.pools.machines(), [], 'its switch off: no place at all');
});

test('what the worker itself holds turns for (its disk cap, its self-test) is the reason', () => {
  t.s.hold = 'its self-test failed';
  assert.equal(t.why(), 'its self-test failed');
});

test('a computer that had no room for a turn takes no more until it has', () => {
  t.s.info = { ...t.s.info!, full: true };
  assert.deepEqual(t.pools.machines()[0].block, { why: 'it is full: it still holds 4 turns, its most', soon: true });
  t.s.info = { ...t.s.info!, full: undefined };
  assert.equal(t.why(), null);
});

test('an older Claude there ends by itself only where its agent makes its own image', () => {
  t.s.claude = '2.2.0';
  const soon = (renews: boolean) => t.build({ renews: () => renews });
  const [own, byHand] = [soon(true), soon(false)];
  own.machines();
  byHand.machines();
  return new Promise((done) => setImmediate(done)).then(() => {
    assert.match(own.machines()[0].block!.why, /and this server's is 2\.2\.0/);
    assert.deepEqual([own.machines()[0].block?.soon, byHand.machines()[0].block?.soon], [true, undefined]);
  });
});

test('an agent from before its load was said has none, never zero', () => {
  t.s.info = { claude: '2.1.0 (Claude Code)', max: 4, at: T };
  assert.equal(t.pools.machines()[0].load, null);
  assert.equal(t.pools.refuses(t.m.id, { project_id: t.project.id }, t.josh.id), null, 'and an unknown sign-in is no refusal');
});

test('a ship, another Claude, no worker agent and no link each hold it', () => {
  t.s.ships = true;
  assert.equal(t.why(), "a ship's tests are running there");
  t.s.ships = false;
  t.s.info!.claude = '2.0.9 (Claude Code)';
  assert.equal(t.why(), "its Claude is 2.0.9 (Claude Code), and this server's is 2.1.0 (Claude Code)");
  t.s.info = null;
  assert.equal(t.why(), 'its agent has not said it can run turns');
  t.s.online = false;
  t.s.now = T + 5 * MIN;
  assert.equal(t.why(), 'away since Nov 25, 2:14 PM PST');
});

test("with the PC's other agent still connected, a silent worker's away time grows", () => {
  t.s.online = false;
  t.s.now = T + 30 * MIN;
  t.store.updateMachine(t.m.id, { last_seen_at: t.s.now });
  assert.equal(t.why(), 'away since Nov 25, 2:14 PM PST');
  t.s.info = null;
  t.store.setSetting('worker-seen' as never, {} as never);
  const fresh = t.build();
  t.s.now += 2 * MIN;
  assert.equal(fresh.machines()[0].away, T + 30 * MIN, 'before any sync, its agent dates it');
});

test("this server's Claude is asked first, then nothing waits on the next tick, and asked again as it ages", async () => {
  const fresh = t.build();
  assert.equal(fresh.machines()[0].block?.why, 'checking its Claude');
  const was = t.s.changed;
  await Promise.resolve();
  assert.equal(t.s.changed, was + 1);
  assert.equal(fresh.machines()[0].block, null);
  t.s.claude = '2.2.0';
  t.s.now += 11 * MIN;
  fresh.machines();
  await Promise.resolve();
  assert.match(fresh.machines()[0].block!.why, /this server's is 2\.2\.0/);
});

test('a link gone for a moment is coming back, not away: after a restart its syncs are there before its link', () => {
  t.s.online = false;
  t.s.now = T + 30_000;
  assert.deepEqual([t.why(), t.pools.machines()[0].away], ['reconnecting', null]);
  t.s.now = T + 10 * MIN;
  const restarted = t.build();
  assert.deepEqual([restarted.machines()[0].block?.why, restarted.machines()[0].away], ['reconnecting', null], 'a server that just started has seen no link yet');
  t.s.now += 2 * MIN;
  assert.deepEqual([restarted.machines()[0].block, restarted.machines()[0].away], [{ why: 'away since Nov 25, 2:14 PM PST', since: T }, T], 'and it keeps when the machine was last here');
});

test("a turn there runs only on its owner's account signed in there: none never, none ready waits (#2061)", () => {
  const turn = { project_id: t.project.id };
  const there = { linked: [1, 2], usable: [2], ready: true };
  const asked: unknown[] = [];
  const pools = t.build({ accountsThere: (person, slots) => (asked.push([person, slots]), there) });
  t.s.info!.accounts = [{ n: 2, org: 'org-two' }];
  assert.equal(pools.refuses(t.m.id, turn, t.josh.id), null);
  assert.deepEqual(pools.accountsAt(t.m.id, t.josh.id), [2], 'the pick there is among what it holds and he has linked');
  assert.deepEqual(asked[0], [t.josh.id, [{ n: 2, org: 'org-two' }]]);
  there.ready = false;
  assert.deepEqual(pools.refuses(t.m.id, turn, t.josh.id), { why: "Josh's Claude accounts signed in there are at their usage limit", soon: true }, 'a limit passes: it waits, never a never');
  there.usable = [];
  assert.deepEqual(pools.refuses(t.m.id, turn, t.josh.id), { why: "none of Josh's linked Claude accounts is signed in there", never: true });
  // An agent from before says only whether it holds a sign-in: account 1's.
  delete t.s.info!.accounts;
  asked.length = 0;
  pools.accountsAt(t.m.id, t.josh.id);
  assert.deepEqual(asked[0], [t.josh.id, [{ n: 1, org: null }]]);
  assert.equal(pools.accountsAt(t.m.id, null), undefined);
  t.s.info!.signedIn = null;
  there.usable = [];
  assert.equal(pools.refuses(t.m.id, turn, t.josh.id), null, "a worker that couldn't read its sign-ins: not known is not a no");
  assert.equal(pools.accountsAt(t.m.id, t.josh.id), undefined);
  t.s.info = null;
  assert.equal(pools.accountsAt(t.m.id, t.josh.id), undefined, 'no worker facts: nothing to restrict by (and no turn goes there)');
});

test('each reason a turn can never run there', () => {
  const turn = { project_id: t.project.id };
  const why = (person: number | null = t.josh.id, id = t.m.id, name?: string) => t.pools.refuses(id, turn, person, name);
  assert.equal(why(), null);
  assert.deepEqual(why(t.cara.id), { why: "it runs only Josh's turns, and this one is Cara's", never: true });
  assert.deepEqual(why(null), { why: "it runs only Josh's turns, and this one is nobody's", never: true });
  t.s.info!.signedIn = false;
  assert.deepEqual(why(), { why: 'Josh is not signed in to Claude there', never: true });
  t.s.info!.signedIn = null;
  assert.equal(why(), null, 'not known is not a no');
  t.store.setMachineProjects(t.m.id, []);
  assert.deepEqual(why(), { why: 'it is not lent to this scheme', never: true });
  t.s.lends = false;
  assert.deepEqual(why(), { why: 'Josh has switched Minion turns off there', never: true });
  assert.deepEqual(why(t.josh.id, t.m.id, 'desk-before'), { why: 'that computer was removed', never: true }, 'another machine with its number');
  t.store.deleteMachine(t.m.id);
  assert.deepEqual(why(), { why: 'that computer was removed', never: true });
});

test('a failed Set up or self-test is the reason given for a PC lent to the scheme, with its fix (#3188)', () => {
  const why = () => t.pools.refuses(t.m.id, { project_id: t.project.id }, t.josh.id)?.why ?? null;
  const save = (run: object) => t.store.writeMachineRoles(t.m.id, (roles) => roles.map((r) => (r.role === 'turns' ? { ...r, setup: { run: { role: 'turns', steps: [], ...run } } } : r)));
  const said = "its Minion turns set-up failed (No image): press Test (or Set up again, where there is no Test) under Minion turns on that computer's card, on the Machines page";
  save({ done: 1, ok: false, why: 'No image' });
  assert.equal(why(), said);
  save({ done: null, ok: null, why: null, failed_before: 'No image' });
  assert.equal(why(), 'its Minion turns set-up failed (No image): it is being tried again now');
  save({ done: 1, ok: false, why: 'A check failed: its line says why.', steps: [{ text: 'Self-test: A container runs: podman is missing', state: 'fail' }] });
  assert.match(why()!, /podman is missing/);
  t.store.setMachineRole(t.m.id, 'turns', { on: true, projects: [] });
  assert.equal(why(), 'it is not lent to this scheme');
});

test('a scheme whose repo pins its tools with mise runs its turns only where the worker said it has mise (#2456)', () => {
  // Peek #1038, 2026-11-29: its turn went to a laptop with no mise, and its checks and pre-push failed ("mise: command not found").
  // Since machine needs (N1), mise is the scheme's found need, and an agent that says only `mise` still counts for it.
  const turn = { project_id: t.project.id };
  let needs: string[] | null = ['mise'];
  const pools = t.build({ needs: () => needs });
  const why = () => pools.refuses(t.m.id, turn, t.josh.id);
  t.s.info!.mise = false;
  assert.deepEqual(why(), { why: 'it has no mise, which this minion needs', never: true });
  assert.equal('id' in pools.launch(t.m.id, turn, t.josh.id), false, 'nor launched there, at the last moment');
  t.s.info!.mise = null;
  assert.deepEqual(why(), { why: "it hasn't said whether it has mise: its agent may need an update" }, 'not known: it waits for perigee or a machine that said so, never a never');
  delete t.s.info!.mise;
  assert.deepEqual(why(), { why: "it hasn't said whether it has mise: its agent may need an update" }, 'an agent from before #2456');
  t.s.info!.mise = true;
  assert.equal(why(), null);
  t.s.info!.mise = false;
  needs = [];
  assert.equal(why(), null, 'a scheme with no mise file runs there as before');
  needs = null;
  assert.deepEqual(why(), { why: "Citadel is still reading which tools this scheme's repo needs" }, 'its first read, after a boot: it waits');
  assert.equal(pools.choices(t.project.id, t.josh.id)[0].why, null, 'a runs_on pick meanwhile is not refused: its launch checks again');
});

test("a minion's own needs keep its turns off a machine that said no, or hasn't said, and an answer list beats the old mise fact", () => {
  const turn = { id: 77, project_id: t.project.id };
  let has: Record<string, { ok: boolean; at: number }> | null = null;
  let windows = false;
  const pools = t.build({ needs: (x) => (x.id === 77 ? ['mise', 'cargo', '~/.local/share/peek/thumbs'] : ['mise']), has: () => has, windows: () => windows });
  const why = () => pools.refuses(t.m.id, turn, t.josh.id)?.why ?? null;
  t.s.info!.mise = true;
  assert.equal(why(), "it hasn't said whether it has cargo and ~/.local/share/peek/thumbs: its agent may need an update", 'an agent that only says mise: it waits for one that answered');
  assert.equal(pools.refuses(t.m.id, { project_id: t.project.id }, t.josh.id), null, 'the scheme alone (a Runs on pick) needs only mise');
  has = { mise: { ok: true, at: 1 }, cargo: { ok: false, at: 1 }, '~/.local/share/peek/thumbs': { ok: true, at: 1 } };
  assert.deepEqual(pools.refuses(t.m.id, turn, t.josh.id), { why: 'it has no cargo, which this minion needs', never: true });
  has.cargo = { ok: true, at: 2 };
  assert.equal(why(), null);
  has.mise = { ok: false, at: 3 };
  assert.equal(why(), 'it has no mise, which this minion needs', "the list's answer wins over the old mise fact");
  has.mise = { ok: true, at: 3 };
  const win = t.build({ needs: () => ['windows'], has: () => ({}), windows: () => windows });
  assert.equal(win.refuses(t.m.id, turn, t.josh.id)?.why, 'no Windows machine lent to its scheme can serve its Windows tools now');
  windows = true;
  assert.equal(win.refuses(t.m.id, turn, t.josh.id), null, 'met by the lent Windows tools: it never moves the turn');
});

test("a server whose Claude can't be read any more places nothing until it can", async () => {
  t.s.claude = null;
  t.s.now += 60 * MIN;
  t.s.info!.at = t.s.now;
  t.why();
  await Promise.resolve();
  assert.equal(t.why(), 'checking its Claude');
});

test('a launch gets the machine, or why not any more', () => {
  const turn = { project_id: t.project.id };
  assert.deepEqual(t.pools.launch(t.m.id, turn, t.josh.id), { id: t.m.id, name: 'desk' });
  t.s.ships = true;
  assert.deepEqual(t.pools.launch(t.m.id, turn, t.josh.id), { why: "a ship's tests are running there", soon: true });
  assert.equal((t.pools.launch(t.m.id, turn, t.cara.id) as { never?: true }).never, true);
});

test('a person picks their own machines only, and sees why one cannot be picked', () => {
  assert.deepEqual(t.pools.choices(t.project.id, t.josh.id), [{ id: t.m.id, name: 'desk', why: null }]);
  assert.deepEqual(t.pools.choices(t.project.id, t.cara.id), [{ id: t.m.id, name: 'desk', why: 'only Josh can pick it' }]);
  t.store.setMachineProjects(t.m.id, []);
  assert.deepEqual(t.pools.choices(t.project.id, t.josh.id)[0].why, 'it is not lent to this scheme');
  t.s.lends = false;
  assert.deepEqual(t.pools.choices(t.project.id, t.cara.id), [], "a machine that lends none is its owner's to see");
});

test("the agent reads its computer's pressure and free memory, and says null for what it can't read", () => {
  const files: Record<string, string> = {
    '/proc/pressure/cpu': 'some avg10=50.00 avg60=38.61 avg300=1.00 total=1\n',
    '/proc/pressure/memory': 'some avg10=0.00 avg60=2.40 avg300=0.00 total=1\nfull avg10=0.00 avg60=9.00 avg300=0.00 total=1\n',
    '/proc/meminfo': 'MemTotal: 100 kB\nMemAvailable:   20971520 kB\n',
  };
  const read = (f: string) => {
    if (!(f in files)) throw new Error('ENOENT');
    return files[f];
  };
  assert.deepEqual(hostLoad(read), { cpu: 39, mem: 2, freeGb: 20 });
  delete files['/proc/pressure/cpu'];
  delete files['/proc/pressure/memory'];
  assert.deepEqual(hostLoad(read), { cpu: null, mem: null, freeGb: 20 });
});

test('a sign-in that expired on one computer stops turns there on that account alone, until it is made again there (#3022)', () => {
  const turn = { project_id: t.project.id };
  const back: [number, number][] = [];
  const deps: Partial<MachinePoolsDeps> = {
    // Josh has accounts 1 and 2 linked here, both working.
    accountsThere: (_p, slots) => ({ linked: [1, 2], usable: slots.map((s) => s.n).filter((k) => k < 3), ready: slots.length > 0 }),
    unexpired: (m, k) => void back.push([m.id, k]),
  };
  const pools = t.build(deps);
  t.s.info!.accounts = [
    { n: 1, org: null, changed: T - 60 * MIN },
    { n: 2, org: null, changed: T - 60 * MIN },
  ];
  pools.expire(t.m.id, 1, T - MIN);
  assert.deepEqual(pools.accountsAt(t.m.id, t.josh.id), [2]);
  assert.equal(pools.refuses(t.m.id, turn, t.josh.id), null, 'account 2 still runs there');
  assert.deepEqual(pools.expiredAt(t.m.id + 1), [], 'and account 1 on every other computer');
  pools.expire(t.m.id, 2, T - MIN);
  const refused = { why: "Josh's Claude sign-in there expired: it needs signing in again" };
  assert.deepEqual(pools.refuses(t.m.id, turn, t.josh.id), refused, 'a wait, never a never');
  // Kept over a restart of this server, and while the computer is away or can't read its sign-ins.
  const after = t.build(deps);
  assert.deepEqual(after.refuses(t.m.id, turn, t.josh.id), refused);
  const info = t.s.info!;
  t.s.info = null;
  after.sweepExpired();
  assert.deepEqual(after.expiredAt(t.m.id), [1, 2]);
  t.s.info = { ...info, signedIn: null, accounts: null };
  assert.deepEqual(after.refuses(t.m.id, turn, t.josh.id), refused, "it can't read its sign-ins now: still none of these");
  t.s.info = info;
  // Claude refreshed it while the turn ran, before it failed.
  info.accounts![0].changed = T - 1000 * 30;
  assert.deepEqual(after.expiredAt(t.m.id), [1, 2]);
  // The failing turn's own write of the file is no new sign-in.
  info.accounts![0].changed = T + 2000;
  assert.deepEqual(after.expiredAt(t.m.id), [1, 2]);
  const woken = t.s.changed;
  info.accounts![0].changed = T + MIN;
  after.sweepExpired();
  assert.deepEqual([after.accountsAt(t.m.id, t.josh.id), after.refuses(t.m.id, turn, t.josh.id)], [[1], null]);
  assert.deepEqual([back, t.s.changed], [[[t.m.id, 1]], woken + 1], 'what waited for it starts');
  after.sweepExpired();
  assert.equal(back.length, 1);
  t.s.now = T + 10 * MIN;
  assert.equal(after.expire(t.m.id, 1, T), false);
  assert.deepEqual(after.expiredAt(t.m.id), [2], 'signed in again while an older turn was still failing: it works');
  assert.equal(after.expire(t.m.id, 1, t.s.now), true);
  assert.deepEqual(after.expiredAt(t.m.id), [1, 2]);
  after.forget(t.m);
  assert.deepEqual(
    back.slice(1),
    [
      [t.m.id, 1],
      [t.m.id, 2],
    ],
    'a removed computer takes its notices with it',
  );
  assert.deepEqual(t.build(deps).expiredAt(t.m.id), [], 'a new PC given its id starts clean');
});

test("a PC's own folder holds a minion off it unless it is set to run there, and never the pick that sets it", async () => {
  const need = '/host/workshop';
  const pools = t.build({ needs: () => [need], has: () => ({ [need]: { ok: true, at: T } }), sealed: (_m, id) => (id === 1 ? null : 'set Runs on to it') });
  pools.machines();
  await Promise.resolve(); // its claude's version
  const at = (id?: number, pick?: boolean) => pools.refuses(t.m.id, { id, project_id: t.project.id }, t.josh.id, undefined, pick);
  assert.equal(at(1), null, 'set to run there');
  assert.equal(at(2)?.never, true);
  assert.match(at(2)!.why, /no \/host\/workshop.*set Runs on to it/);
  assert.equal(at(2, true), null);
  assert.equal(pools.choices(t.project.id, t.josh.id)[0].why, null, 'the dialog still offers it');
  assert.ok('id' in pools.launch(t.m.id, { id: 1, project_id: t.project.id }, t.josh.id));
});
