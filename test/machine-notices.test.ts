import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { MachineRelay } from '../src/machines.ts';
import { type Case, casesOf, MachineNotices, NOTICE, type NoticeDeps, type NoticeFacts, quietAt, savePersonTz, personTz, type Spells, spellsKey, step } from '../src/machine-notices.ts';
import type { Ticks } from '../src/machine-roles.ts';
import type { PushMessage } from '../src/push.ts';
import { buildImages, CHECK_BY, RoleSetups, type RoleSetupDeps, type Run } from '../src/role-setup.ts';
import { boxKey, setBoxStatus } from '../src/test-box.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const LA = 'America/Los_Angeles';
// 2026-11-30 at 14:00, 23:00 and the next day 07:30 and 08:30, Pacific (PST, UTC-8).
const AFTERNOON = Date.parse('2026-11-30T22:00:00Z');
const NIGHT = Date.parse('2026-12-01T07:00:00Z');
const DAWN = Date.parse('2026-12-01T15:30:00Z');
const MORNING = Date.parse('2026-12-01T16:30:00Z');

const facts = (o: Partial<NoticeFacts> = {}): NoticeFacts => ({
  name: 'amy-pc',
  here: true,
  lastSeenAt: AFTERNOON,
  startedAt: 0,
  rolesOn: ['ci'],
  held: null,
  signedOut: false,
  diskLow: null,
  failed: [],
  reconnects: 0,
  copy: null,
  now: AFTERNOON,
  ...o,
});
/** The owner's spells open past their grace: what they were told, or hear of in the morning. */
const open = (store: Store, uid: number, now: number) =>
  store
    .listMachines()
    .flatMap((m) =>
      Object.entries(m.owner_id === uid ? (store.getSetting<Spells>(spellsKey(m.id)) ?? {}) : {}).flatMap(([kind, s]) => (s.cleared === undefined && (s.sent !== null || now - s.since >= ((NOTICE.graceMs as Record<string, number>)[kind] ?? 0)) ? [{ machine: m.name, what: s.title, ringing: s.sent !== null }] : [])),
    );
const kinds = (cs: Case[]) => cs.map((c) => c.kind);
const away: Case = { kind: 'away', title: 'amy-pc is away', body: 'b' };

test('the worker at its disk cap: its owner is told once, with the numbers, what fills it and what to do (#2924)', () => {
  const full = { used_gb: 100.3, cap_gb: 100, parts: { images: 12.4, caches: 3, minions: 80.1, other: 4.8 } };
  const [c, ...more] = casesOf(facts({ rolesOn: ['turns'], workerFull: full }), LA);
  assert.deepEqual([c?.kind, more.length], ['worker', 0]);
  assert.match(c!.title, /amy-pc.*disk cap/);
  assert.match(c!.body, /100\.3 of 100 GB.*no new turn.*minion files 80\.1 GB, images 12\.4 GB.*Raise/s);
  assert.deepEqual(casesOf(facts({ rolesOn: ['ci'], workerFull: full }), LA), [], 'with Minion turns off it stops nothing');
  // Its own cleanup gets a chance first; then one push a spell.
  const at = (now: number, was = {}) => step(was, [c!], now, false);
  const opened = at(AFTERNOON);
  assert.deepEqual(opened.send, []);
  const sent = at(AFTERNOON + NOTICE.graceMs.worker, opened.spells);
  assert.deepEqual(kinds(sent.send), ['worker']);
  assert.deepEqual(at(AFTERNOON + 5 * HOUR, sent.spells).send, []);
});

test('away: only after 2 hours offline with a role on, counted from the server start, and not while its owner holds it', () => {
  const gone = (o: Partial<NoticeFacts>) => kinds(casesOf(facts({ here: false, lastSeenAt: AFTERNOON - 2 * HOUR, ...o }), LA));
  assert.deepEqual(gone({}), ['away']);
  assert.deepEqual(gone({ lastSeenAt: AFTERNOON - 2 * HOUR + MIN }), []);
  assert.deepEqual(gone({ startedAt: AFTERNOON - HOUR }), [], 'a restart of the server is not the PC being away');
  assert.deepEqual(gone({ rolesOn: [] }), []);
  assert.deepEqual(gone({ held: 'paused until resumed' }), []);
  assert.match(casesOf(facts({ here: false, lastSeenAt: AFTERNOON - 2 * HOUR }), LA)[0]!.body, /offline since 12:00 PM PST, with CI runners switched on/);
});

test('the other cases each come from their own fact', () => {
  assert.deepEqual(kinds(casesOf(facts({ signedOut: true }), LA)), [], 'signed out with no desktop role needs nobody');
  assert.deepEqual(kinds(casesOf(facts({ signedOut: true, rolesOn: ['screen'] }), LA)), ['signin']);
  assert.deepEqual(kinds(casesOf(facts({ diskLow: 'has only 9 GB free on disk (CI starts nothing under 20 GB)' }), LA)), ['disk']);
  assert.deepEqual(kinds(casesOf(facts({ failed: [{ role: 'gpu', why: 'no GPU found' }] }), LA)), ['check']);
  assert.match(casesOf(facts({ failed: [{ role: 'gpu', why: 'no GPU found' }] }), LA)[0]!.body, /GPU jobs didn't pass: no GPU found/);
  assert.deepEqual(kinds(casesOf(facts({ reconnects: NOTICE.reconnects - 1 }), LA)), []);
  assert.deepEqual(kinds(casesOf(facts({ reconnects: NOTICE.reconnects }), LA)), ['restarts']);
  assert.deepEqual(kinds(casesOf(facts({ copy: { host: 'AMY-LAPTOP' } }), LA)), ['copies']);
});

test('one notice per spell: a case that stays open sends once', () => {
  let r = step({}, [away], AFTERNOON, false);
  assert.deepEqual(kinds(r.send), ['away']);
  for (let t = AFTERNOON + MIN; t < AFTERNOON + 3 * HOUR; t += 10 * MIN) {
    r = step(r.spells, [away], t, false);
    assert.deepEqual(r.send, []);
  }
  assert.equal(r.spells.away?.sent, AFTERNOON);
});

test("a case's grace: a sign-in screen fixed within 15 minutes says nothing", () => {
  const signin: Case = { kind: 'signin', title: 't', body: 'b' };
  let r = step({}, [signin], AFTERNOON, false);
  r = step(r.spells, [signin], AFTERNOON + 14 * MIN, false);
  assert.deepEqual(r.send, []);
  r = step(r.spells, [], AFTERNOON + 15 * MIN, false);
  assert.deepEqual(r, { spells: {}, send: [] });
  r = step({}, [signin], AFTERNOON, false);
  assert.deepEqual(kinds(step(r.spells, [signin], AFTERNOON + 15 * MIN, false).send), ['signin']);
});

test('the night hold: 22:00 to 08:00 in the owner’s time zone', () => {
  assert.equal(quietAt(LA, AFTERNOON), false);
  assert.equal(quietAt(LA, NIGHT), true);
  assert.equal(quietAt(LA, DAWN), true);
  assert.equal(quietAt(LA, MORNING), false);
  // 07:00 UTC is 07:00 in London, 23:00 in Los Angeles; 22:00 UTC is quiet in London but 14:00 in Los Angeles.
  assert.equal(quietAt('Europe/London', NIGHT), true);
  assert.equal(quietAt('Europe/London', Date.parse('2026-12-01T08:00:00Z')), false);
  assert.equal(quietAt('Europe/London', AFTERNOON), true);
  assert.equal(quietAt('Not/AZone', NIGHT), true, 'an unknown zone falls back to Pacific');
});

test('away names the day once it is 20 hours or more ago', () => {
  const body = (lastSeenAt: number) => casesOf(facts({ here: false, lastSeenAt }), LA)[0]!.body;
  assert.match(body(AFTERNOON - 3 * HOUR), /offline since 11:00 AM PST,/);
  assert.match(body(AFTERNOON - 3 * 24 * HOUR), /offline since Nov 27, 2:00 PM PST,/);
});

test('a case that opens at night waits for 08:00 and then sends once', () => {
  let r = step({}, [away], NIGHT, quietAt(LA, NIGHT));
  r = step(r.spells, [away], DAWN, quietAt(LA, DAWN));
  assert.deepEqual(r.send, []);
  assert.equal(r.spells.away?.sent, null);
  r = step(r.spells, [away], MORNING, quietAt(LA, MORNING));
  assert.deepEqual(kinds(r.send), ['away']);
  assert.deepEqual(step(r.spells, [away], MORNING + MIN, false).send, []);
});

test('a case fixed while held sends nothing, then or after', () => {
  let r = step({}, [away], NIGHT, true);
  r = step(r.spells, [], DAWN, true);
  assert.deepEqual(r, { spells: {}, send: [] });
  assert.deepEqual(step(r.spells, [], MORNING, false).send, []);
});

test('the clear: a fixed case ends its spell; back soon is the same spell, back later is a new one', () => {
  let r = step({}, [away], AFTERNOON, false);
  r = step(r.spells, [], AFTERNOON + HOUR, false);
  assert.equal(r.spells.away?.cleared, AFTERNOON + HOUR);
  // Back within NOTICE.reopenMs: one spell, no second ping.
  r = step(r.spells, [away], AFTERNOON + HOUR + 10 * MIN, false);
  assert.deepEqual(r.send, []);
  assert.equal(r.spells.away?.cleared, undefined);
  r = step(r.spells, [], AFTERNOON + 2 * HOUR, false);
  r = step(r.spells, [], AFTERNOON + 2 * HOUR + NOTICE.reopenMs, false);
  assert.deepEqual(r.spells, {}, 'gone once the reopen window passes');
  assert.deepEqual(kinds(step(r.spells, [away], AFTERNOON + 3 * HOUR, false).send), ['away']);
});

test('the time zone kept is one the browser names and the clock knows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'machine-notices-tz-'));
  after(() => rmSync(dir, { recursive: true, force: true })); // timing-ok: own temp dir
  const store = new Store(join(dir, 'db.sqlite'));
  after(() => store.db.close());
  assert.equal(personTz(store, 'Amy'), LA);
  assert.equal(savePersonTz(store, 'Amy', 'Europe/London'), true);
  assert.equal(personTz(store, 'amy'), 'Europe/London');
  assert.equal(savePersonTz(store, 'Amy', 'Not/AZone'), false);
  assert.equal(savePersonTz(store, 'Amy', 42), false);
  assert.equal(personTz(store, 'Amy'), 'Europe/London');
});

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'machine-notices-'));
  after(() => rmSync(dir, { recursive: true, force: true })); // timing-ok: own temp dir
  const store = new Store(join(dir, 'db.sqlite'));
  after(() => store.db.close());
  const amy = store.createUser({ name: 'Amy', login: 'amy' });
  const scheme = store.createProject('Things', null, amy.id);
  store.addMember(scheme.id, amy.id);
  const m = store.createMachine('amy-pc', 'hash', 'Amy', amy.id);
  store.updateMachine(m.id, { last_seen_at: AFTERNOON - 3 * HOUR });
  const pushes: { name: string; msg: PushMessage }[] = [];
  const tests: { role: string; by: string }[] = [];
  const s = { now: AFTERNOON, here: false, idle: true, signedOut: false };
  const deps: NoticeDeps = {
    store,
    startedAt: 0,
    here: () => s.here,
    held: () => null,
    signedOut: () => s.signedOut,
    diskLow: () => null,
    reconnects: () => 0,
    copy: () => null,
    idle: () => s.idle,
    test: (_m, role, person) => tests.push({ role, by: person.name }),
    push: async (name, msg) => void pushes.push({ name, msg }),
    now: () => s.now,
  };
  return { store, amy, scheme, m, pushes, tests, s, deps, notices: new MachineNotices(deps) };
}

test("a sweep tells the owner of a worker at its cap, from the server's own facts (#2924)", async () => {
  const w = world();
  w.s.here = true;
  w.store.setMachineRole(w.m.id, 'turns', { on: true });
  const notices = new MachineNotices({ ...w.deps, workerFull: () => ({ used_gb: 61, cap_gb: 60, parts: null }) });
  await notices.sweep();
  assert.equal(w.pushes.length, 0);
  w.s.now += NOTICE.graceMs.worker;
  await notices.sweep();
  w.s.now += MIN;
  await notices.sweep();
  assert.deepEqual(
    w.pushes.map((p) => p.msg.tag),
    [`machine:${w.m.id}:worker`],
  );
});

test('a full PC that sleeps and comes back still full tells its owner once; one that got room tells them of the next time (#2924)', async () => {
  const w = world();
  w.s.here = true;
  w.store.setMachineRole(w.m.id, 'turns', { on: true });
  const start = w.s.now;
  const full = { used_gb: 61, cap_gb: 60, parts: null };
  let says: typeof full | null | undefined = full;
  const notices = new MachineNotices({ ...w.deps, workerFull: () => says });
  /** Sweeps for longer than the grace and the reopen time. */
  const pass = async () => {
    for (let i = 0; i < 4; i++) {
      await notices.sweep();
      w.s.now += Math.max(NOTICE.graceMs.worker, NOTICE.reopenMs);
    }
  };
  const told = () => w.pushes.filter((p) => p.msg.tag?.endsWith(':worker')).length;
  await pass();
  assert.equal(told(), 1);
  for (const next of [undefined, full]) {
    says = next;
    await pass();
    assert.equal(told(), 1);
  }
  says = null;
  await pass();
  says = full;
  w.s.now = start + 24 * 60 * MIN; // the same hour, clear of the night
  await pass();
  assert.equal(told(), 2);
});

const run = (o: Partial<Run>): Run => ({ id: 'r', role: 'gpu', kind: 'test', at: 0, by: 'Amy', done: 0, ok: true, why: null, admin: null, worker_install: false, steps: [], report: null, shot: null, ...o });

test("a sweep pushes to the machine's owner once, and clears it when it's back", async () => {
  const w = world();
  w.store.setMachineRole(w.m.id, 'gpu', { on: true });
  await w.notices.sweep();
  assert.equal(w.pushes.length, 1);
  assert.equal(w.pushes[0]!.name, 'Amy');
  assert.equal(w.pushes[0]!.msg.title, 'amy-pc is away');
  assert.equal(w.pushes[0]!.msg.url, `/c/#/p/${w.scheme.id}/machines/amy-pc`);
  const lines = open(w.store, w.amy.id, w.s.now);
  assert.deepEqual(
    lines.map((l) => [l.machine, l.what, l.ringing]),
    [['amy-pc', 'amy-pc is away', true]],
  );
  assert.deepEqual(open(w.store, w.amy.id + 1, w.s.now), [], 'another person sees none of it');
  w.s.now += 5 * MIN;
  await w.notices.sweep();
  assert.equal(w.pushes.length, 1, 'once per spell');
  w.s.here = true;
  w.store.updateMachine(w.m.id, { last_seen_at: w.s.now });
  await w.notices.sweep();
  assert.deepEqual(open(w.store, w.amy.id, w.s.now), []);
});

test('a server restart keeps an away spell it already sent: no gap, no second push', async () => {
  const w = world();
  w.store.setMachineRole(w.m.id, 'gpu', { on: true });
  await w.notices.sweep();
  assert.equal(w.pushes.length, 1);
  const restarted = new MachineNotices({ ...w.deps, startedAt: w.s.now });
  for (let i = 0; i < 4; i++) {
    w.s.now += HOUR;
    await restarted.sweep();
    assert.equal(open(w.store, w.amy.id, w.s.now).length, 1, `still shown ${i + 1} h after the restart`);
  }
  assert.equal(w.pushes.length, 1, 'once per spell, across a restart');
});

test('at night a push waits for the morning', async () => {
  const w = world();
  w.store.setMachineRole(w.m.id, 'gpu', { on: true });
  w.s.now = NIGHT;
  w.store.updateMachine(w.m.id, { last_seen_at: NIGHT - 3 * HOUR });
  await w.notices.sweep();
  assert.equal(w.pushes.length, 0);
  const [line] = open(w.store, w.amy.id, w.s.now);
  assert.equal(line?.ringing, false);
  w.s.now = MORNING;
  await w.notices.sweep();
  assert.equal(w.pushes.length, 1);
});

test('the daily check: a switched-on role set up well is tested once a day at an idle moment, and a failed check notifies', async () => {
  const w = world();
  w.s.here = true;
  w.store.setMachineRole(w.m.id, 'gpu', { on: true, setup: { run: run({ kind: 'setup', done: AFTERNOON - 23 * HOUR }) } });
  await w.notices.sweep();
  assert.deepEqual(w.tests, [], 'not yet a day');
  w.s.now = AFTERNOON + HOUR;
  w.s.idle = false;
  await w.notices.sweep();
  assert.deepEqual(w.tests, [], 'not while something runs there or its owner is busy');
  w.s.idle = true;
  await w.notices.sweep();
  assert.deepEqual(w.tests, [{ role: 'gpu', by: CHECK_BY }]);
  // Its check failed: tried again an hour later (a failed run keeps the role's work off), and the owner hears only once it fails again.
  w.store.setMachineRole(w.m.id, 'gpu', { setup: { run: run({ by: CHECK_BY, done: w.s.now, ok: false, why: 'no GPU found' }) } });
  await w.notices.sweep();
  assert.equal(w.pushes.length, 0);
  w.s.now += NOTICE.checkRetryMs;
  await w.notices.sweep();
  assert.equal(w.tests.length, 2, 'retried after an hour, not a day');
  w.store.setMachineRole(w.m.id, 'gpu', { setup: { run: run({ by: CHECK_BY, done: w.s.now, ok: false, why: 'no GPU found' }) } });
  w.s.now += NOTICE.graceMs.check - NOTICE.checkRetryMs;
  await w.notices.sweep();
  assert.deepEqual(
    w.pushes.map((p) => p.msg.title),
    ['amy-pc failed its daily check'],
  );
  // A pass clears it, and the next check is a day later.
  w.store.setMachineRole(w.m.id, 'gpu', { setup: { run: run({ by: CHECK_BY, done: w.s.now, ok: true }) } });
  await w.notices.sweep();
  assert.deepEqual(open(w.store, w.amy.id, w.s.now), []);
  w.s.now += NOTICE.checkRetryMs;
  await w.notices.sweep();
  assert.equal(w.tests.length, 2, 'a passed check waits a day');
  w.s.now += NOTICE.checkEveryMs;
  await w.notices.sweep();
  assert.equal(w.tests.length, 3);
});

test("a role whose Set up failed, or one never set up, isn't checked", async () => {
  const w = world();
  w.s.here = true;
  w.store.setMachineRole(w.m.id, 'gpu', { on: true, setup: { run: run({ kind: 'setup', ok: false, done: 0 }) } });
  w.store.setMachineRole(w.m.id, 'screen', { on: true });
  await w.notices.sweep();
  assert.deepEqual(w.tests, []);
});

test("Minion turns' failed Set up is tested again by itself once its worker is here, and its owner is told while it gets none (#3087)", async () => {
  const w = world();
  w.s.here = true;
  let worker = false;
  const notices = new MachineNotices({ ...w.deps, workerHere: () => worker });
  const failed = run({ role: 'turns', kind: 'setup', by: 'Amy', ok: false, done: 0, why: 'Access is denied.' });
  w.store.setMachineRole(w.m.id, 'turns', { on: true, setup: { run: failed } });
  await notices.sweep();
  assert.deepEqual(w.tests, [], 'no worker: its Set up is the owner’s to press');
  const line = () => open(w.store, w.amy.id, w.s.now).map((r) => r.what);
  assert.deepEqual(line(), [], 'not before its grace');
  worker = true;
  await notices.sweep();
  assert.deepEqual(w.tests, [{ role: 'turns', by: CHECK_BY }]);
  // Still trying again, over and over: one notice, and it stands while a test runs.
  w.store.setMachineRole(w.m.id, 'turns', { setup: { run: run({ role: 'turns', by: CHECK_BY, ok: null, done: null, failed_before: 'Access is denied.' }) } });
  w.s.now += NOTICE.graceMs.turns;
  await notices.sweep();
  assert.deepEqual(
    w.pushes.map((p) => [p.msg.title, p.msg.body]),
    [['amy-pc gets no minion turns', 'Its last Minion turns Set up or self-test failed: Access is denied. Needs you has the button to try again.']],
  );
  assert.deepEqual(line(), ['amy-pc gets no minion turns']);
  w.store.setMachineRole(w.m.id, 'turns', { setup: { run: run({ role: 'turns', by: CHECK_BY, done: w.s.now, ok: true }) } });
  await notices.sweep();
  assert.deepEqual(line(), [], 'a pass clears it');
});

test('Tools with nothing ticked gets no daily check, and unticking everything clears a failed one; an agent from before ticks is still checked', async () => {
  const w = world();
  w.s.here = true;
  const tools = (ticks: Ticks, o: Partial<Run> = {}) => w.store.setMachineRole(w.m.id, 'tools', { on: true, caps: { ticks }, setup: { run: run({ role: 'tools', done: w.s.now - 25 * HOUR, ...o }) } });
  tools({ server: null, workspaces: [] });
  await w.notices.sweep();
  assert.deepEqual(w.tests, []);
  for (const ticks of [{ server: 'godot', workspaces: [] }, { server: null, workspaces: ['game'] }, null, { server: null, workspaces: [], before_ticks: true as const }]) {
    tools(ticks);
    await w.notices.sweep();
    assert.deepEqual(w.tests.splice(0), [{ role: 'tools', by: CHECK_BY }], JSON.stringify(ticks));
  }
  // A Set up its owner pressed with nothing ticked says nothing of what is ticked since; one that failed for another reason is theirs to press.
  const pressed = { kind: 'setup' as const, ok: false, why: 'Tick an MCP server or a folder on Tools and folders, then test again.' };
  tools({ server: 'godot', workspaces: [] }, pressed);
  await w.notices.sweep();
  assert.deepEqual(w.tests.splice(0), [{ role: 'tools', by: CHECK_BY }]);
  tools({ server: 'godot', workspaces: [] }, { ...pressed, why: 'A server failed to list its tools: its line says why.' });
  await w.notices.sweep();
  assert.deepEqual(w.tests, []);
  assert.deepEqual(
    w.pushes.splice(0).map((p) => p.msg.title),
    ["amy-pc: Tools and folders didn't set up"],
  );
  // Its server fails the check for long enough to tell the owner, who then unticks it.
  const failed = { by: CHECK_BY, ok: false, why: 'A server failed to list its tools: its line says why.' };
  tools({ server: 'godot', workspaces: [] }, failed);
  await w.notices.sweep();
  w.s.now += NOTICE.graceMs.check;
  await w.notices.sweep();
  assert.equal(w.pushes.length, 1);
  tools({ server: null, workspaces: [] }, failed);
  await w.notices.sweep();
  assert.deepEqual(open(w.store, w.amy.id, w.s.now), []);
});

test('a CI check that passed with a scheme refused is asked again within the hour, since that scheme’s jobs stay off until it is; a clean one waits its day', async () => {
  const w = world();
  w.s.here = true;
  const ci = (state: 'ok' | 'fail') => w.store.setMachineRole(w.m.id, 'ci', { on: true, setup: { run: run({ role: 'ci', done: w.s.now - NOTICE.checkRetryMs, steps: [{ text: 'Spam: refused', state, scheme: 8 }] }) } });
  ci('ok');
  await w.notices.sweep();
  assert.deepEqual(w.tests, []);
  ci('fail');
  await w.notices.sweep();
  assert.deepEqual(w.tests, [{ role: 'ci', by: CHECK_BY }]);
});

test('no daily check at the sign-in screen: the Windows screen test would only fail there', async () => {
  const w = world();
  w.s.here = true;
  w.s.signedOut = true;
  w.store.setMachineRole(w.m.id, 'screen', { on: true, setup: { run: run({ role: 'screen', kind: 'setup', done: AFTERNOON - 25 * HOUR }) } });
  await w.notices.sweep();
  assert.deepEqual(w.tests, []);
  w.s.signedOut = false;
  await w.notices.sweep();
  assert.deepEqual(w.tests, [{ role: 'screen', by: CHECK_BY }]);
});

/** An agent's event stream, enough for MachineRelay.connectAgent. */
function stream() {
  const res = new EventEmitter() as EventEmitter & ServerResponse;
  Object.assign(res, { writableLength: 0, writeHead() {}, write: () => true, end: () => void res.emit('close') });
  return res;
}

test("the restart count: each agent connect after its first since this server started, never a copy kept off; and the stray copy its owner hasn't picked", () => {
  const store = new Store(':memory:');
  const relay = new MachineRelay(store, () => {});
  const box = store.createMachine('box', 'x', 'Amy', store.createUser({ name: 'Amy', login: 'amy' }).id);
  after(() => {
    relay.disconnect(box.id);
    store.db.close();
  });
  relay.connectAgent(box, stream(), { host: 'pc', command: 'fake-mcp', instance: 'aaaa' });
  assert.equal(relay.reconnects(box.id, 0), 0, "the first connect after a server start is the server's restart, not the agent's");
  for (let i = 0; i < 3; i++) relay.connectAgent(box, stream(), { host: 'pc', command: 'fake-mcp', instance: 'aaaa' });
  assert.equal(relay.reconnects(box.id, 0), 3);
  assert.equal(relay.reconnects(box.id, Date.now() + 1), 0, 'only those since the time asked');
  assert.match(relay.drops(box.id, 0).list[0]!.why, /connected again while its last connection still looked open/);
  // A second copy keeps trying and is kept off: no count, and the owner hears of it until they pick.
  for (let i = 0; i < 5; i++) relay.connectAgent(box, stream(), { host: 'laptop', command: 'fake-mcp', instance: 'bbbb' });
  assert.equal(relay.reconnects(box.id, 0), 3);
  assert.deepEqual(relay.strayCopy(box.id), { host: 'laptop' });
  relay.keepCopy(box, { host: 'pc', instance: 'aaaa' });
  assert.equal(relay.strayCopy(box.id), null, 'picked: nothing left to tell');
});

test('a test box its PC saved (outside lending hours, paused, busy) or is removing sends no away push; one that should run does', async () => {
  const w = world();
  // amy-pc is here and lends; amy-pc-box, the box Citadel made on it, has been away three hours.
  const box = w.store.createMachine('amy-pc-box', '', 'Amy', w.amy.id);
  w.store.linkMachineVm(box.id, w.m.id);
  w.store.setMachineRole(box.id, 'ci', { on: true });
  w.store.updateMachine(box.id, { last_seen_at: AFTERNOON - 3 * HOUR });
  w.store.setSetting(boxKey(w.m.id), { on: true, box: box.id, by: 'Amy', at: 0 });
  let hold: string | null = 'is outside its lending hours';
  let hostHere = true;
  const notices = new MachineNotices({ ...w.deps, here: (id) => id === w.m.id && hostHere, hostHold: () => hold });
  const boxPushes = () => w.pushes.filter((p) => p.msg.title === 'amy-pc-box is away');
  await notices.sweep();
  assert.deepEqual(boxPushes(), [], 'saved while its PC is held: no "Turn it on"');
  hold = 'paused until resumed';
  await notices.sweep();
  assert.deepEqual(boxPushes(), []);
  hold = null;
  hostHere = false;
  await notices.sweep();
  assert.deepEqual(boxPushes(), [], 'its PC away too: the PC is the one to turn on');
  hostHere = true;
  w.store.setSetting(boxKey(w.m.id), { on: false, box: box.id, by: 'Amy', at: 0 });
  await notices.sweep();
  assert.deepEqual(boxPushes(), [], 'unticked: it is being removed on purpose');
  w.store.setSetting(boxKey(w.m.id), { on: true, box: box.id, by: 'Amy', at: 0 });
  await notices.sweep();
  assert.deepEqual(boxPushes(), [], 'just let go: its PC starts it again, so no push the moment the hold ends');
  w.s.now += NOTICE.awayMs - MIN;
  await notices.sweep();
  assert.deepEqual(boxPushes(), [], 'its away clock runs from when the hold ended');
  w.s.now += 2 * MIN;
  await notices.sweep();
  assert.equal(boxPushes().length, 1, 'wanted running, its PC here and free, and still away hours later: that is news');
});

test('a VM made by hand is not saved by its PC, so its PC being held keeps its away notice', async () => {
  const w = world();
  const vm = w.store.createMachine('citadel-test-vm', '', 'Amy', w.amy.id);
  w.store.linkMachineVm(vm.id, w.m.id);
  w.store.setMachineRole(vm.id, 'ci', { on: true });
  w.store.updateMachine(vm.id, { last_seen_at: AFTERNOON - 3 * HOUR });
  const notices = new MachineNotices({ ...w.deps, here: (id) => id === w.m.id, hostHold: () => 'paused until resumed' });
  await notices.sweep();
  assert.deepEqual(
    w.pushes.map((p) => p.msg.title),
    ['citadel-test-vm is away'],
  );
});

test("a PC refusing desktop CI starts for nobody signed in tells its owner once after the grace, names a test box's likelier fix, and settles when a session is back (#2594)", async () => {
  const w = world();
  // amy-pc-box, the box Citadel made on amy-pc, takes Peek's desktop jobs; it lends CI only (no Windows screen role).
  const box = w.store.createMachine('amy-pc-box', '', 'Amy', w.amy.id);
  w.store.linkMachineVm(box.id, w.m.id);
  w.store.setMachineRole(box.id, 'ci', { on: true });
  w.store.setSetting(boxKey(w.m.id), { on: true, box: box.id, by: 'Amy', at: 0 });
  let out = true;
  const notices = new MachineNotices({ ...w.deps, here: () => true, desktopOut: (id) => id === box.id && out });
  const signins = () => w.pushes.filter((p) => p.msg.tag === `machine:${box.id}:signin`);
  await notices.sweep();
  assert.deepEqual(signins(), [], 'within its grace: nothing yet');
  w.s.now += NOTICE.graceMs.signin - MIN;
  await notices.sweep();
  assert.deepEqual(signins(), []);
  w.s.now += MIN;
  await notices.sweep();
  assert.equal(signins().length, 1, 'past the grace: one push to its owner');
  const msg = signins()[0]!.msg;
  assert.equal(msg.title, 'amy-pc-box needs you to sign in');
  assert.match(msg.body, /^Nobody is signed in on amy-pc-box, so desktop CI jobs can't run there/);
  assert.match(msg.body, /It signs in by itself as it starts, and this time it hasn't\. To fix it: on amy-pc, .*fix-autologon\.ps1 -Name amy-pc-box.*"The box sits at the sign-in screen"/, 'no word of a bad password from its PC: the autologon fix');
  assert.equal(w.pushes[0]!.name, 'Amy');
  assert.equal(open(w.store, w.amy.id, w.s.now).filter((l) => l.machine === 'amy-pc-box').length, 1, 'one Home line');
  for (let k = 0; k < 3; k++) {
    w.s.now += 10 * MIN;
    await notices.sweep();
  }
  assert.equal(signins().length, 1, 'never again while it stays open');
  out = false;
  w.s.now += MIN;
  await notices.sweep();
  assert.deepEqual(
    open(w.store, w.amy.id, w.s.now).filter((l) => l.machine === 'amy-pc-box'),
    [],
    'a session back: settled',
  );
  assert.equal(signins().length, 1);
});

test("a box whose PC says it refuses its saved password names the password fix; a PC that's no box just says to sign in (#2594)", () => {
  const base = { desktopOut: true, rolesOn: ['ci' as const] };
  const [pw] = casesOf(facts({ ...base, name: 'cara-desktop-box', box: { host: 'cara-desktop', cause: 'password' } }), LA);
  assert.equal(pw!.kind, 'signin');
  assert.match(pw!.body, /cara-desktop says the box refuses its saved password.*On cara-desktop, in PowerShell as administrator, run the test box README's "The box's password changed" with \$box = 'cara-desktop-box'\./);
  const [pc] = casesOf(facts(base), LA);
  assert.match(pc!.body, /^Nobody is signed in on amy-pc, so desktop CI jobs can't run there: they wait, or go to another PC\. Its other jobs still run\. Sign in on that PC\.$/);
  assert.deepEqual(kinds(casesOf(facts({ ...base, signedOut: true, rolesOn: ['screen'] }), LA)), ['signin'], 'both at once: still one case');
  assert.deepEqual(casesOf(facts({ ...base, here: false, lastSeenAt: null }), LA), [], 'offline: nothing to sign in to');
});

test('a box its PC holds, or let go under a boot ago, is told of for no sign-in; past it, it is', () => {
  const w = world();
  const box = w.store.createMachine('amy-pc-box', '', 'Amy', w.amy.id);
  w.store.linkMachineVm(box.id, w.m.id);
  w.store.setMachineRole(box.id, 'ci', { on: true });
  w.store.setSetting(boxKey(w.m.id), { on: true, box: box.id, by: 'Amy', at: 0 });
  let hold: string | null = 'Amy is in a game';
  let heldAt = AFTERNOON;
  const notices = new MachineNotices({ ...w.deps, here: () => true, desktopOut: () => true, hostHold: () => hold, hostHeldAt: () => heldAt });
  const signin = (now: number) => casesOf(notices.facts(w.store.getMachine(box.id)!, now), LA).some((c) => c.kind === 'signin');
  assert.equal(signin(AFTERNOON), false, 'held');
  hold = null;
  assert.equal(signin(AFTERNOON + NOTICE.bootMs - MIN), false, 'starting');
  assert.equal(signin(AFTERNOON + NOTICE.bootMs), true);
  heldAt = 0;
  // The PC itself is no box: its own sign-in is told of whatever holds its box.
  hold = 'Amy is in a game';
  assert.equal(notices.facts(w.m, AFTERNOON).settling, false);
});

test("a box's cause is read from its PC's box status: the saved-password refusal box-host.ps1 reports, else the autologon (#2594)", () => {
  const w = world();
  const box = w.store.createMachine('amy-pc-box', '', 'Amy', w.amy.id);
  w.store.linkMachineVm(box.id, w.m.id);
  w.store.setSetting(boxKey(w.m.id), { on: true, box: box.id, by: 'Amy', at: 0 });
  const factsOf = () => w.notices.facts(w.store.getMachine(box.id)!, AFTERNOON);
  assert.deepEqual(factsOf().box, { host: 'amy-pc', cause: 'autologon' });
  setBoxStatus(w.m.id, { state: 'failed', text: "This PC's saved password for the box doesn't work in it: was it changed inside the box?", at: AFTERNOON });
  assert.deepEqual(factsOf().box, { host: 'amy-pc', cause: 'password' });
  assert.equal(w.notices.facts(w.m, AFTERNOON).box, null, 'its PC is no box');
});

/** A PC with Builds on whose last run is `run`, and a boot: RoleSetups looks at each kept run as the server starts. */
function buildsWorld(last: Partial<Run>) {
  const w = world();
  w.s.here = true;
  const kept = () => w.store.machineRoles(w.m.id).find((r) => r.role === 'builds')!.setup!.run as Run;
  const keep = (o: Partial<Run>) => w.store.setMachineRole(w.m.id, 'builds', { on: true, projects: [w.scheme.id], setup: { run: run({ role: 'builds', done: AFTERNOON - 48 * HOUR, ...o }) } });
  keep(last);
  const boot = (buildImages?: string) => new RoleSetups({ store: w.store, now: () => w.s.now, changed: () => {}, ...(buildImages === undefined ? {} : { buildImages }) } as Partial<RoleSetupDeps> as RoleSetupDeps);
  const home = () => open(w.store, w.amy.id, w.s.now).map((l) => l.what);
  return { ...w, kept, keep, boot, home };
}
const OLD = { ...buildImages().images, rust: `ghcr.io/caraminden/citadel-build-rust@sha256:${'0'.repeat(64)}` };
const CHANGED = 'amy-pc: build images changed, press Set up';

test('build images a ship changed: one push and a Home line that say press Set up, no daily check, and Set up clears it (#2794)', async () => {
  // Whoever ran it last: the daily check's own runs must not read "failed its daily check".
  for (const by of ['Amy', CHECK_BY]) {
    const w = buildsWorld({ by, images: OLD });
    w.boot();
    await w.notices.sweep();
    assert.deepEqual(
      w.pushes.map((p) => p.msg.title),
      [CHANGED],
    );
    assert.match(w.pushes[0]!.msg.body, /Press Set up under Builds in its row/);
    assert.deepEqual(w.home(), [CHANGED]);
    assert.equal(w.store.roleGrants(w.m.id, 'builds', w.scheme.id), false, 'still no build jobs');
    // Later sweeps and boots say nothing more, and never start a Test, which can't pull.
    for (let i = 0; i < 3; i++) {
      w.s.now += NOTICE.checkRetryMs;
      w.boot();
      await w.notices.sweep();
    }
    assert.equal(w.pushes.length, 1);
    assert.deepEqual(w.tests, []);
    w.keep({ kind: 'setup', done: null, ok: null, images: buildImages().images });
    await w.notices.sweep();
    assert.deepEqual(w.home(), []);
  }
});

test('a PC an earlier ship stopped gets the notice once, also when an hourly Test has since written over the reason (#2794)', async () => {
  const stopped = [
    { word: 'changed', images: OLD, why: "Citadel's build images changed since this Set up: press Set up again to pull the new ones." },
    { word: 'missing', by: CHECK_BY, images: buildImages().images, why: "citadel-build-rust isn't pulled on this PC: press Set up." },
  ];
  for (const { word, ...o } of stopped) {
    const w = buildsWorld({ ok: false, ...o });
    w.boot();
    await w.notices.sweep();
    w.s.now += NOTICE.graceMs.check;
    await w.notices.sweep();
    assert.deepEqual(
      w.pushes.map((p) => p.msg.title),
      [`amy-pc: build images ${word}, press Set up`],
    );
    assert.deepEqual(w.tests, [], "a Test can't pull");
  }
});

test('new images stop a run cut off by the restart or a failed daily check too, never one its owner saw fail; a list that cannot be read stops nobody (#2794)', () => {
  const after = (o: Partial<Run>, images?: string) => {
    const w = buildsWorld({ images: OLD, ...o });
    w.boot(images);
    return w.kept();
  };
  const cut = after({ done: null, ok: null });
  assert.match(cut.why!, /build images changed/);
  assert.equal(cut.done, AFTERNOON);
  assert.equal(cut.interrupted, undefined);
  const earlier = after({ ok: false, interrupted: true, why: 'Citadel restarted' });
  assert.match(earlier.why!, /build images changed/);
  assert.equal(earlier.interrupted, undefined, 'cut off no longer: it gets no build jobs');
  assert.match(after({ ok: false, by: CHECK_BY, why: 'podman hung' }).why!, /build images changed/);
  assert.equal(after({ ok: false, why: 'WSL is missing' }).why, 'WSL is missing');
  assert.equal(after({ done: null, ok: null, images: buildImages().images }).interrupted, true, 'the same images: only cut off');
  assert.equal(after({}, 'not json').ok, true);
});

test('a Set up its owner pressed that failed sends one push, whichever part it is; one a restart cut short sends none (#3106)', async () => {
  const w = world();
  w.s.here = true;
  const gpu = (o: Partial<Run>) => w.store.setMachineRole(w.m.id, 'gpu', { on: true, setup: { run: run({ role: 'gpu', kind: 'setup', by: 'Amy', ok: false, why: 'No NVIDIA GPU answered.', done: w.s.now - 24 * HOUR, ...o }) } });
  gpu({ interrupted: true, why: 'Citadel restarted while it ran: press it again.' });
  await w.notices.sweep();
  assert.equal(w.pushes.length, 0);
  w.tests.length = 0; // a cut one is tested again
  gpu({});
  for (let i = 0; i < 3; i++) await w.notices.sweep(), (w.s.now += HOUR);
  assert.deepEqual(
    w.pushes.map((p) => [p.msg.title, p.msg.body]),
    [["amy-pc: GPU jobs didn't set up", 'No NVIDIA GPU answered. Needs you has the button to try again.']],
    'one that failed before anybody was told of it is told once too',
  );
  assert.deepEqual(w.tests, [], 'only a Test starts by itself, never a Set up');
});

test('the first tick after a test that had none starts one at the next idle moment, and only once an hour while it fails (#3106)', async () => {
  const w = world();
  w.s.here = true;
  const none = 'Tick an MCP server or a folder on Tools and folders, then test again.';
  const tools = (ticks: Ticks) => w.store.setMachineRole(w.m.id, 'tools', { on: true, caps: { ticks }, setup: { run: run({ role: 'tools', kind: 'setup', by: 'Amy', ok: false, why: none, done: w.s.now }) } });
  tools({ server: null, workspaces: [] });
  await w.notices.sweep();
  assert.deepEqual([w.tests, w.pushes], [[], []]);
  tools({ server: 'godot', workspaces: [] });
  w.s.idle = false;
  await w.notices.sweep();
  assert.deepEqual(w.tests, []);
  w.s.idle = true;
  await w.notices.sweep();
  assert.deepEqual(w.tests.splice(0), [{ role: 'tools', by: CHECK_BY }]);
  w.s.now += MIN;
  await w.notices.sweep();
  assert.deepEqual(w.tests, []);
  assert.deepEqual(w.pushes, []);
});
