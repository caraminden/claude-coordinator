import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { Worker } from '../public/machine-worker.mjs';
import { turnPlace, turnRefusal } from '../src/access.ts';
import { type ClaudeAccount, ClaudeLink } from '../src/claude-link.ts';
import { Containers } from '../src/containers.ts';
import { Credentials } from '../src/credentials.ts';
import { Store } from '../src/db.ts';
import { LoginNotices } from '../src/login-notices.ts';
import { MachinePools } from '../src/machine-pools.ts';
import { machineLink, syncTurns, workerInfo } from '../src/machine-turn.ts';
import { Runner } from '../src/runner.ts';
import { stopTurns, tempRoot, testPins } from './helpers.ts';
import { holds } from './holds.ts';
import { until } from './wait.ts';

// #3022: caras-laptop held an expired sign-in for account 1 while the same account worked on perigee. Three turns failed
// there in under a second each, and one retry went straight back to it.
const tmp = tempRoot('machine-expired-');
testPins(tmp.dir);
after(() => tmp.teardown());
const EXPIRED = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again.';
const BUILDING = 'its image is being built';
let n = 0;

/** `here`: her sign-ins on this server through the real ClaudeLink, wired as server.ts does, on the server's own login or in her container. */
async function setup(t: TestContext, next: { n: number; label: string } | null = { n: 1, label: 'cara@x' }, others: string[] = [], here?: { host: boolean; accounts: ClaudeAccount[] }) {
  const store = new Store(join(tmp.dir, `r${++n}.db`));
  const cara = store.createUser({ name: 'Cara', login: 'cara', server_login: here?.host });
  const project = store.createProject('P', null, here && cara.id);
  store.addMember(project.id, cara.id);
  const [m, ...rest] = ['laptop', ...others].map((name) => {
    const it = store.createMachine(name, 'h', 'Cara', cara.id);
    store.setMachineProjects(it.id, [project.id]);
    store.setMachineRole(it.id, 'turns', { on: true, projects: [project.id] });
    return it;
  });
  const slots: { n: number; org: null; age: number; dead?: boolean }[] = [{ n: 1, org: null, age: 3_600_000 }];
  const worker = { claude: '1', max: 2, signedIn: true, load: { cpu: 0, mem: 0, freeGb: 9 } };
  const sync = (turns: unknown[] = []) => syncTurns(m.id, { worker: { ...worker, accounts: slots }, turns });
  await sync();
  const syncRest = async (account: { age: number; dead?: boolean }) => {
    for (const it of rest) await syncTurns(it.id, { worker: { ...worker, accounts: [{ n: 1, org: null, ...account }] }, turns: [] });
  };
  await syncRest({ age: 3_600_000 });
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    '/bin/false',
  );
  const starting: ((err: Error) => void)[] = [];
  const link = here && new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(tmp.dir, `data${n}`), '/bin/false', new Containers(async () => ({ code: 0, stdout: '', stderr: '' })), `citadel-claude-me${n}-`);
  if (here?.host) store.setSetting(`claude_accounts:${cara.id}`, { accounts: here.accounts, inUse: here.accounts[0].n });
  else if (here) {
    const creds = new Credentials(store, 'x'.repeat(40));
    creds.put(cara.id, 'claude_runner', 'c', { container: 'c', home: join(tmp.dir, `home${n}`), linkedAt: 1, accounts: here.accounts, inUse: here.accounts[0].n });
    if (here.accounts.every((a) => a.expired)) creds.fail(cara.id, 'claude_runner');
  }
  const clock = { behind: 0 };
  const shipping = new Set<number>();
  const faults = new Map<number, string>();
  const died: unknown[] = [];
  const pools = new MachinePools({
    store,
    died: (it, a, works) => died.push([it.name, a, works]),
    online: () => true,
    lends: () => true,
    info: workerInfo,
    ships: (id) => shipping.has(id),
    hold: (id) => faults.get(id) ?? null,
    renews: (id) => faults.get(id) === BUILDING,
    accountsThere: (_p, s) => ({ linked: [1], usable: s.map((x) => x.n), ready: s.length > 0 }),
    claude: () => Promise.resolve('1'),
    worksHere: () => next !== null,
    takes: (id, ticket, person) => (r.machineHost.mark(ticket) === 0 ? { why: 'here' } : r.machineHost.takes(id, ticket, 'switch', person)),
    ...(link && { accountsThere: (p, s) => link.accountsThere(p, s), worksHere: (p) => link.worksHere(p), barred: (p) => link.barred(p) }),
    changed: () => r.turnLine.pump(),
    now: () => Date.now() - clock.behind,
  });
  r.pools = pools;
  r.personOf = () => cara.id;
  const asked: unknown[] = [];
  r.placeFor = (_p, _w, _t, only) => ({ host: true, account: only?.[0] ?? 1 });
  r.onAuthFailure = (person, account, { machine, since, ticket }) => {
    asked.push([person, account, machine?.name]);
    if (machine) pools.expire(machine.id, account ?? 1, since - clock.behind);
    return { next, pastCeiling: false, elsewhere: !!pools.notHere(ticket, person, true), fix: 'sign in again there' };
  };
  if (link) {
    link.ensure = () => new Promise((_ok, no) => starting.push(no)); // no podman: a container turn here stays starting until the test ends
    r.refuseTurn = (ticket, author, from, asker) => turnRefusal(store, ticket, author, (uid) => (pools.notHere(ticket.id, uid) ? 'linked' : link.linked(uid)), from, asker);
    r.placeFor = (person, warm, taskmaster, only, launch) => turnPlace(store, link, person, warm, taskmaster, only, launch);
    r.onAuthFailure = (person, account, { machine, since, ticket }) => {
      asked.push([person, account, machine?.name]);
      const elsewhere = () => !!pools.notHere(ticket, person, true);
      if (!machine) return link.expire(person, account, { since, elsewhere });
      return link.expireOn(person, account ?? 1, machine, { tell: pools.expire(machine.id, account ?? 1, since), elsewhere: elsewhere() });
    };
    link.onUnlinked = (uid, n) => pools.unlinked(uid, n);
  }
  const was = { ...machineLink };
  machineLink.online = () => true;
  machineLink.poke = () => {};
  await until('its claude', () => pools.machines()[0].block === null);
  const minion = (kind: 'ticket' | 'coordinator' = 'ticket') => {
    const x = store.createTicket({ project_id: project.id, kind, title: 'T', permission_mode: 'default', created_by: 'Cara' });
    const cwd = join(tmp.dir, `cwd-${n}-${x.id}`);
    mkdirSync(cwd, { recursive: true });
    store.setTicketDir(x.id, cwd, null);
    return x.id;
  };
  t.after(async () => {
    Object.assign(machineLink, was);
    r.detachAll();
    for (const end of starting) end(new Error('the test is over'));
    await stopTurns(tmp.dir);
  });
  const texts = (id: number) => store.eventsOfKinds(id, ['note', 'error']).map((e) => JSON.parse(e.data).text as string);
  /** Minion `id`'s turn runs on this server, where its sign-in fails. */
  const failHere = async (id: number) => {
    const turns: Map<number, { dir: string; machine?: { id: number } | null }> = Reflect.get(r, 'turns');
    await until('the turn to be here', () => !!turns.get(id) && !turns.get(id)!.machine);
    const { dir } = turns.get(id)!;
    writeFileSync(join(dir, 'stream.jsonl'), `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: EXPIRED, session_id: 's', num_turns: 1, duration_ms: 1, total_cost_usd: 0, usage: {} })}\n`);
    writeFileSync(join(dir, 'exit.json'), JSON.stringify({ code: 1, signal: null }));
    await until('the turn to end', () => turns.get(id)?.dir !== dir);
  };
  /** The laptop runs minion `id`'s turn, which its sign-in fails at once. */
  const failThere = async (id: number) => {
    const turns: Map<number, { dir: string; machine?: { id: number } | null }> = Reflect.get(r, 'turns');
    const live = () => turns.get(id);
    await until('the turn to be on the laptop', () => live()?.machine?.id === m.id);
    const dir = live()!.dir;
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const result = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: EXPIRED, session_id: 's', num_turns: 1, duration_ms: 1, total_cost_usd: 0, usage: {} })}\n`;
    await sync([{ dir, alive: true, append: { 'stream.jsonl': { at: 0, data: b64(result) } } }]);
    await sync([{ dir, put: { 'exit.json': JSON.stringify({ code: 1, signal: null }) } }]);
    await until('the turn to end', () => live()?.dir !== dir);
  };
  return { store, project, link, worker, failHere, r, pools, m, rest, syncRest, shipping, faults, cara, minion, texts, asked, died, slots, clock, sync, failThere };
}

test('a turn whose sign-in expired on a computer goes on elsewhere, and no turn goes back there on it', async (t) => {
  const s = await setup(t);
  s.r.runsOn.set(s.minion(), null, 'Cara'); // an unrelated minion's mark changes nothing
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, null, 'Cara'); // placed there by the line, not bound to it
  await s.failThere(id);
  assert.deepEqual(s.asked, [[s.cara.id, 1, 'laptop']]);
  assert.deepEqual(s.pools.expiredAt(s.m.id), [1]);
  const said = s.texts(id).find((x) => /expired/.test(x) && /laptop/.test(x));
  assert.match(said ?? '', /^This account's Claude sign-in on laptop expired: sign in again there\.\nCarrying on where a sign-in still works/);
  await until('the retry, at perigee', () => s.r.turnLine.placeOf(id) === 0 && s.texts(id).length > 1);
  assert.equal(s.asked.length, 1, 'it never went back to the laptop');
});

test('a minion set to run on that computer waits for the new sign-in there, which starts it by itself', async (t) => {
  const s = await setup(t);
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.clock.behind = 60_000;
  await s.failThere(id);
  s.clock.behind = 0;
  assert.match(s.texts(id).join('\n'), /set to run on laptop, so it waits until then/);
  await until('it to wait in the line', () => s.r.turnLine.has(id));
  assert.match(s.r.view(s.store.getTicket(id)!).note ?? '', /laptop.*sign-in there expired/);
  s.pools.sweepExpired();
  assert.equal(s.r.turnLine.has(id), true, 'nothing changed there: it still waits');
  s.slots[0].age = -1; // refused: an age is never negative
  await s.sync();
  s.pools.sweepExpired();
  assert.equal(s.r.turnLine.has(id), true);
  // Signed in again there, a minute after it failed.
  s.slots[0].age = 0;
  await s.sync();
  s.pools.sweepExpired();
  await until('it to start there', () => !s.r.turnLine.has(id) && s.r.turnLine.placeOf(id) === s.m.id);
});

test('with no other sign-in that works, the turn stops and says so', async (t) => {
  const s = await setup(t, null);
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, null, 'Cara');
  await s.failThere(id);
  assert.match(s.texts(id).join('\n'), /^Cara's Claude sign-in on laptop expired, and no other sign-in of theirs works now\. To carry on, sign in again there, then send a message\./m);
  assert.equal(s.r.turnLine.has(id), false);
});

test('with none that works here but one on another computer, the turn goes on there', async (t) => {
  const s = await setup(t, null, ['desktop']);
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, null, 'Cara');
  await s.failThere(id);
  assert.match(s.texts(id).join('\n'), /sign in again there\.\nCarrying on where a sign-in still works/);
  await until('the retry, on the desktop', () => s.r.turnLine.placeOf(id) === s.rest[0].id);
  assert.equal(s.asked.length, 1);
});

test('the retry waits for that other computer while it is busy, and Start now does not send it to perigee', async (t) => {
  const s = await setup(t, null, ['desktop']);
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, null, 'Cara');
  s.shipping.add(s.rest[0].id);
  await s.failThere(id);
  await until('it to wait in the line', () => s.r.turnLine.has(id));
  s.r.turnLine.force(id);
  s.r.turnLine.pump();
  await holds('it to stay in the line', () => s.r.turnLine.has(id), { ms: 150 });
  s.shipping.clear();
  s.r.turnLine.pump();
  await until('it to start on the desktop', () => !s.r.turnLine.has(id) && s.r.turnLine.placeOf(id) === s.rest[0].id);
});

test('Start now while every worker of that other computer is taken keeps the retry in the line too', async (t) => {
  const s = await setup(t, null, ['desktop']);
  const busy = [s.minion(), s.minion()];
  for (const b of busy) {
    s.r.runsOn.set(b, { machine: s.rest[0].id, name: 'desktop' }, 'Cara');
    s.r.send(b, 'Cara', 'go');
    await until('the desktop to take it', () => s.r.turnLine.placeOf(b) === s.rest[0].id);
  }
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, null, 'Cara');
  await s.failThere(id);
  await until('it to wait in the line', () => s.r.turnLine.has(id));
  s.r.turnLine.force(id);
  await holds('it to stay in the line', () => s.r.turnLine.has(id), { ms: 150 });
});

test('a computer that is only making its new image is worth the wait: the turn starts there once it is done', async (t) => {
  const s = await setup(t, null, ['desktop']);
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, null, 'Cara');
  s.faults.set(s.rest[0].id, BUILDING);
  await s.failThere(id);
  await until('it to wait in the line', () => s.r.turnLine.has(id));
  s.faults.clear();
  s.r.turnLine.pump();
  await until('it to start on the desktop', () => s.r.turnLine.placeOf(id) === s.rest[0].id);
});

test('another computer that takes no turns until someone fixes it is no place to go on: the turn stops and says so', async (t) => {
  const s = await setup(t, null, ['desktop']);
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, null, 'Cara');
  s.faults.set(s.rest[0].id, 'its self-test failed');
  await s.failThere(id);
  assert.match(s.texts(id).join('\n'), /no other sign-in of theirs works now/);
  assert.equal(s.r.turnLine.has(id), false);
});

test('a turn set to run at perigee is never held for another computer: it stops and says so', async (t) => {
  const s = await setup(t, null, ['desktop']);
  const id = s.minion();
  s.r.runsOn.set(id, { machine: s.m.id, name: 'laptop' }, 'Cara');
  s.r.send(id, 'Cara', 'go');
  s.r.runsOn.set(id, { machine: null, name: 'perigee' }, 'Cara');
  await s.failThere(id);
  assert.match(s.texts(id).join('\n'), /no other sign-in of theirs works now/);
  assert.equal(s.r.turnLine.has(id), false);
});

test("a computer says how long ago each sign-in's file changed, and the server dates it by its own clock", async () => {
  const home = join(tmp.dir, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const file = join(home, '.claude', '.credentials.json');
  writeFileSync(file, 'SECRET');
  utimesSync(file, 1000, 1000);
  const w = new Worker({ config: { root: join(tmp.dir, 'w'), image: 'img' }, appUrl: 'http://127.0.0.1:9', token: 't', run: async (_c: string, args: string[]) => (args[0] === 'volume' ? { code: 0, out: `${home}\n`, err: '' } : { code: 1, out: '', err: '' }) });
  w.signedIn.at = Number.MAX_SAFE_INTEGER; // read here, not by facts()
  await w.checkSignIn();
  const said = w.facts(1_060_000).accounts;
  assert.deepEqual(said, [{ n: 1, org: null, age: 60_000 }]);
  const id = 9900 + ++n;
  const before = Date.now();
  await syncTurns(id, { worker: { claude: '1', max: 1, signedIn: true, accounts: said }, turns: [] });
  const changed = workerInfo(id)!.accounts![0].changed!;
  assert.ok(changed >= before - 60_000 && changed <= Date.now() - 60_000);
});

test('its person is told once, naming the computer, and the card goes with the mark; the account here stays ready', () => {
  const store = new Store(join(tmp.dir, 'told.db'));
  const cara = store.createUser({ name: 'Cara', login: 'cara', server_login: true });
  const project = store.createProject('P', null, cara.id);
  store.createTicket({ project_id: project.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Taskmaster' });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(tmp.dir, 'told'), '/bin/false');
  const posted: string[] = [];
  const settled: string[] = [];
  link.notices = new LoginNotices({ store, post: (_chat, to, notice) => `card${posted.push(`${to}: ${notice}`)}`, settle: (_chat, card) => void settled.push(card), push: () => {} });
  const laptop = { id: 7, name: 'laptop' };
  const lost = link.expireOn(cara.id, 1, laptop, { project: project.id });
  assert.equal(lost.next?.n, 1, 'the same account goes on here');
  link.expireOn(cara.id, 1, laptop, { project: project.id });
  assert.equal(posted.length, 1);
  assert.doesNotMatch(posted[0], /server's own/);
  assert.match(posted[0], /^Cara: Claude sign-in expired: Account 1 .*on laptop\. Your turns carry on where a sign-in still works\. To sign in again: its row on the Machines page\.$/);
  link.expireOn(cara.id, 1, { id: 8, name: 'desktop' }, { project: project.id });
  assert.equal(posted.length, 2, 'another computer is another sign-in');
  link.notices.clear({ uid: cara.id, n: 1, machine: laptop });
  assert.deepEqual(settled, ['card1']);
  link.expireOn(cara.id, 1, laptop, { project: project.id, tell: false });
  assert.equal(posted.length, 2, 'signed in to again while an older turn was still failing: nothing to tell');
  link.expireOn(cara.id, 1, laptop, { project: project.id });
  assert.equal(posted.length, 3, 'expired again after a new sign-in: told again');
});

test('a sign-in the computer found dead is marked and told once, with no turn failing on it, until it is made again (#3071)', async (t) => {
  const { pools, m, slots, sync, died, cara, project } = await setup(t, undefined, ['desktop']);
  pools.markDead();
  assert.deepEqual([died, pools.expiredAt(m.id)], [[], []]);
  slots[0] = { n: 1, org: null, age: 0, dead: true };
  await sync();
  pools.markDead();
  pools.markDead();
  assert.deepEqual(died, [['laptop', 1, true]], 'told once, and the desktop still takes turns');
  assert.match(pools.refuses(m.id, { project_id: project.id }, cara.id)?.why ?? '', /expired/);
  // Signed in again.
  slots[0] = { n: 1, org: null, age: 0 };
  const later = Date.now() + 20_000;
  t.mock.method(Date, 'now', () => later);
  await sync();
  pools.sweepExpired();
  pools.markDead();
  assert.deepEqual([pools.expiredAt(m.id), died.length], [[], 1]);
});

test('a turn that failed on a sign-in keeps its mark when Claude Code blanks the login later', async (t) => {
  const { pools, m, slots, sync } = await setup(t);
  assert.equal(pools.expire(m.id, 1, Date.now()), true);
  const later = Date.now() + 20_000;
  t.mock.method(Date, 'now', () => later);
  slots[0] = { n: 1, org: null, age: 0, dead: true };
  await sync();
  pools.sweepExpired();
  assert.deepEqual(pools.expiredAt(m.id), [1]);
});

test('told that turns stop when no computer of theirs has a sign-in left', async (t) => {
  const { pools, slots, sync, died } = await setup(t);
  slots[0] = { n: 1, org: null, age: 0, dead: true };
  await sync();
  pools.markDead();
  assert.deepEqual(died, [['laptop', 1, false]]);
});

test('two computers whose sign-ins died together are not each said to be the one that still works', async (t) => {
  const { pools, slots, sync, syncRest, died } = await setup(t, undefined, ['desktop']);
  slots[0] = { n: 1, org: null, age: 0, dead: true };
  await sync();
  await syncRest({ age: 0, dead: true });
  pools.markDead();
  assert.deepEqual(died, [
    ['desktop', 1, false],
    ['laptop', 1, false],
  ]);
});

test('a computer busy for a moment still counts as one that works', async (t) => {
  const { pools, slots, sync, died, shipping, rest } = await setup(t, undefined, ['desktop']);
  shipping.add(rest[0].id);
  slots[0] = { n: 1, org: null, age: 0, dead: true };
  await sync();
  pools.markDead();
  assert.deepEqual(died, [['laptop', 1, true]]);
});

test('signing in again seconds after the login was found dead ends the mark', async (t) => {
  const { pools, m, slots, sync } = await setup(t);
  slots[0] = { n: 1, org: null, age: 3000, dead: true };
  await sync();
  pools.markDead();
  assert.deepEqual(pools.expiredAt(m.id), [1]);
  slots[0] = { n: 1, org: null, age: 0 };
  await sync();
  assert.deepEqual(pools.expiredAt(m.id), []);
});

// #3073: an expired sign-in on this server also kept its person's turns off their own signed-in computer.
const GONE = { linkedAt: 1, expired: 1000 };

test('with every sign-in in their container expired, a message starts a turn on their signed-in computer', async (t) => {
  const s = await setup(t, null, [], { host: false, accounts: [{ n: 1, ...GONE }] });
  const id = s.minion();
  s.r.send(id, 'Cara', 'go');
  await until('it to start on the laptop', () => s.r.turnLine.placeOf(id) === s.m.id && s.r.isRunning(id));
  assert.deepEqual(s.texts(id), []);
  assert.equal(s.pools.carries(s.cara.id), true);
});

test('while that computer is busy the message waits for it, and is never started on the dead sign-in here', async (t) => {
  const s = await setup(t, null, [], { host: false, accounts: [{ n: 1, ...GONE }] });
  s.shipping.add(s.m.id);
  const id = s.minion();
  s.r.send(id, 'Cara', 'go');
  await until('it to wait in the line', () => s.r.turnLine.has(id));
  s.r.turnLine.force(id);
  await holds('it to stay in the line', () => s.r.turnLine.has(id) && !s.r.isRunning(id), { ms: 150 });
  assert.deepEqual(s.texts(id), []);
  s.shipping.clear();
  s.r.turnLine.pump();
  await until('it to start on the laptop', () => s.r.turnLine.placeOf(id) === s.m.id && s.r.isRunning(id));
});

test('with no computer able to take it, the message waits with the words to link again, and nothing starts', async (t) => {
  for (const why of ['down', 'signed out', 'set to perigee', 'disabled']) {
    const s = await setup(t, null, [], { host: false, accounts: [{ n: 1, ...GONE }] });
    const id = s.minion();
    if (why === 'down') s.faults.set(s.m.id, 'its self-test failed');
    if (why === 'signed out') s.slots.length = 0;
    if (why === 'set to perigee') s.r.runsOn.set(id, { machine: null, name: 'perigee' }, 'Cara');
    if (why === 'disabled') s.store.updateUser(s.cara.id, { disabled_at: 1 });
    await s.sync();
    s.r.send(id, 'Cara', 'go');
    assert.match(s.texts(id).join('\n'), why === 'disabled' ? /login is disabled/ : /^Cara's Claude sign-in expired, so this message waits here and Claude hasn't seen it\. Link Claude again/, why);
    assert.deepEqual([s.r.turnLine.has(id), s.r.isRunning(id)], [false, false], why);
  }
});

test('a computer that cannot read its sign-ins now may hold one that works, so it is tried', async (t) => {
  const s = await setup(t, null, [], { host: false, accounts: [{ n: 1, ...GONE }] });
  await syncTurns(s.m.id, { worker: { ...s.worker, signedIn: null, accounts: null }, turns: [] });
  const id = s.minion();
  s.r.send(id, 'Cara', 'go');
  await until('it to start on the laptop', () => s.r.turnLine.placeOf(id) === s.m.id && s.r.isRunning(id));
});

test('while that computer is only at its usage limit the message waits for it, and starts once the limit lifts', async (t) => {
  const s = await setup(t, null, [], { host: false, accounts: [{ n: 1, ...GONE, limitedUntil: Date.now() + 60_000 }] });
  const id = s.minion();
  assert.equal(s.pools.carries(s.cara.id), true, 'her page does not ask her to link again');
  s.r.send(id, 'Cara', 'go');
  await until('it to wait in the line', () => s.r.turnLine.has(id));
  await holds('it to stay in the line', () => s.r.turnLine.has(id) && !s.r.isRunning(id), { ms: 150 });
  assert.deepEqual(s.texts(id), []);
  assert.match(s.r.machineHost.home?.(id)?.why ?? '', /works at perigee, and laptop can't take it yet \(Cara's Claude accounts signed in there are at their usage limit\)$/);
  s.link!.cleared(s.cara.id, 1);
  s.r.turnLine.pump();
  await until('it to start on the laptop', () => s.r.turnLine.placeOf(id) === s.m.id && s.r.isRunning(id));
});

test('a Taskmaster runs only on this server, so its message waits with the words to link again', async (t) => {
  const s = await setup(t, null, [], { host: false, accounts: [{ n: 1, ...GONE }] });
  const id = s.minion('coordinator');
  s.r.send(id, 'Cara', 'go');
  assert.match(s.texts(id).join('\n'), /^Cara's Claude sign-in expired, so this message waits here .*Link Claude again/);
  assert.deepEqual([s.r.isRunning(id), !!s.pools.notHere(id, s.cara.id, true)], [false, false]);
});

for (const host of [false, true])
  test(`a turn that loses the last sign-in ${host ? "of the server login's accounts" : 'in their container'} moves to their computer`, async (t) => {
    const s = await setup(t, null, [], {
      host,
      accounts: host
        ? [
            { n: 1, ...GONE },
            { n: 2, linkedAt: 1 },
          ]
        : [{ n: 1, linkedAt: 1 }],
    });
    const lost = host ? 2 : 1;
    s.slots[0].n = lost;
    await s.sync();
    const id = s.minion();
    s.r.send(id, 'Cara', 'go');
    await s.failHere(id);
    assert.deepEqual(s.asked, [[s.cara.id, lost, undefined]]);
    assert.match(s.texts(id).join('\n'), /^This account's Claude sign-in expired: link it again .*\.\nCarrying on where a sign-in still works/m);
    await until('the retry, on the laptop', () => s.r.turnLine.placeOf(id) === s.m.id && s.r.isRunning(id));
  });
