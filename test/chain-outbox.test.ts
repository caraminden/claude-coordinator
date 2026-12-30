// Start-after chains on the one outbox (ADR 0021, step 3, #1389): a chain is a row the check meets once the leader's work
// is in, and the outbox starts the follower with its brief on its lane. A kill mid-send starts it once more, marked; a
// chain held for a leader dismissed unshipped stays held across a restart; the old `chained-minions` key moves into the
// table with every leader kept; Start now and Unpark take the row, so the brief goes once.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { CLOUD_SWITCH, CloudPool } from '../src/cloud-pool.ts';
import { Store } from '../src/db.ts';
import { Lanes } from '../src/lanes.ts';
import { HOLD_MS, Outbox, type OutboxRunner } from '../src/outbox.ts';
import { type Chain, chainedStep, LiveWaiters, startChained } from '../src/wake.ts';
import { testPins } from './helpers.ts';
import { deliveriesOf } from '../src/outbox.ts';
testPins();

const root = mkdtempSync(join(tmpdir(), 'chain-outbox-'));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, 'repo');
mkdirSync(repo, { recursive: true });
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.email', 't@example.com');
git('config', 'user.name', 'T');
writeFileSync(join(repo, 'f'), '0');
git('add', '-A');
git('commit', '-q', '-m', 'c0');
/** A commit on `branch` only, made without checking it out; its reflog line is the one git commit writes. */
const work = (branch: string) => {
  const c = git('commit-tree', '-p', `refs/heads/${branch}`, '-m', 'work', `refs/heads/${branch}^{tree}`);
  git('update-ref', '-m', 'commit: work', `refs/heads/${branch}`, c);
  return c;
};
const merge = (branch: string) => git('merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);

let store: Store;
let project: { id: number };
let k = 0;
let branches = 0;
beforeEach(() => {
  store = new Store(join(root, `test${++k}.db`));
  project = store.createProject('P', null);
  store.setProjectRepoDir(project.id, repo);
});
/** A minion with a branch off main, in a worktree of its own (a chained start catches it up there). */
const minion = () => {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const branch = `ticket/${++branches}`;
  const dir = join(root, `wt${branches}`);
  git('worktree', 'add', '-q', '-b', branch, dir, 'main');
  store.setTicketDir(t.id, dir, branch);
  store.updateTicket(t.id, { status: 'idle' });
  return { id: t.id, branch, dir, number: store.getTicket(t.id)!.number };
};
const readLine = (n: number | null) => `\n\n#${n} went first. Read its last reply (read_minion ${n}) for anything it noticed or left to you.`;
const T0 = Date.UTC(2026, 10, 21, 20, 0);
let boxes: Outbox[] = [];
afterEach(() => {
  for (const b of boxes) b.stop();
  boxes = [];
});

/** A server on the shared store: a fake runner (real lanes, sends saved as events), its outbox and waiters, wired as server.ts does. */
function server() {
  const lanes = new Lanes();
  const r = { sent: [] as { id: number; text: string; brief: boolean; event: number }[], notes: [] as { id: number; text: string }[], held: [] as { c: Chain; why: string }[], fail: false };
  const runner = {
    send: (id: number, author: string, text: string, _i?: unknown, extra?: { brief?: boolean }) => {
      if (r.fail) throw new Error('send failed');
      const event = store.addEvent(id, 'user_message', { author, text }).id;
      r.sent.push({ id, text, brief: !!extra?.brief, event });
      return { event: { id: event } };
    },
    holds: () => false,
    onLane: (id: number, what: string, step: () => unknown) => lanes.run(id, what, step),
    leaveMail: () => {},
    emit: (id: number, _kind: string, data: { text: string }) => r.notes.push({ id, text: data.text }),
    isRunning: () => false,
  };
  const now = { t: T0 };
  const outbox = new Outbox(store, runner as unknown as OutboxRunner, { author: 'Citadel', now: () => now.t });
  boxes.push(outbox);
  const waiters = new LiveWaiters(store, repo, null, () => assert.fail('the legacy send'), outbox);
  waiters.prs = { branch: () => null, commit: () => null };
  waiters.hold = (c, why) => r.held.push({ c, why });
  waiters.sendBrief = (c, why, repeat) => chainedStep(c, why, { store, runner: runner as never }, repeat);
  const start = (c: Chain, why: string) => startChained(c, why, { store, runner: runner as never, waiters });
  return { r, now, outbox, waiters, start };
}

/** Chain a new minion after `leader`, as the create endpoint does. */
async function chain(w: LiveWaiters, leader: number, when: Chain['when'] = 'merged') {
  const f = await w.follow(leader, when);
  assert.equal(f.state, 'wait');
  const follower = minion();
  w.chain({ ticket: follower.id, after: leader, when, message: 'build part two', from: 'Taskmaster', base: f.base, since: f.since });
  return follower;
}
const rows = (id?: number) => deliveriesOf(store, 'chain', id != null ? { to: id } : {});

test("a chain is a row: met once the leader's work is in, and the outbox starts the follower with its brief, caught up", async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  const [row] = rows(follower.id);
  assert.equal(row.state, 'waiting');
  assert.equal(row.when_kind, 'merged');
  assert.equal(row.payload.message, 'build part two');
  assert.equal(store.getSetting('chained-minions'), null, 'nothing in the old key');
  assert.match(s.waiters.heldFor(follower.id)!, /^#\d+ T's work has shipped$/);
  assert.equal(await s.waiters.check(), 0, "nothing of the leader's yet");

  work(leader.branch);
  merge(leader.branch);
  assert.equal(await s.waiters.check(), 1);
  await s.outbox.poke({ type: 'tick' });
  assert.deepEqual(
    s.r.sent.map((x) => [x.id, x.text, x.brief]),
    [[follower.id, `build part two${readLine(leader.number)}`, true]],
    'the brief, pointing at its leader, once',
  );
  assert.deepEqual(
    s.r.notes.map((x) => x.text),
    [`#${leader.number}'s work has shipped, so this minion started.`],
  );
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: follower.dir, encoding: 'utf8' }).trim(), git('rev-parse', 'main'), 'caught up to main first');
  assert.equal(s.waiters.heldFor(follower.id), null, 'handed: no longer held');
  assert.equal(rows(follower.id)[0].state, 'sending', 'not sent until its turn starts');
  s.outbox.turnStarted(follower.id, [s.r.sent[0].event]);
  assert.equal(rows(follower.id)[0].state, 'sent');
  assert.equal(await s.waiters.check(), 0);
  await s.outbox.poke({ type: 'tick' });
  assert.equal(s.r.sent.length, 1, 'once');
});

test('a kill after sending starts the follower once, with the possible-repeat line in its brief', async () => {
  const s1 = server();
  await s1.outbox.boot();
  const leader = minion();
  const follower = await chain(s1.waiters, leader.id);
  const [row] = rows(follower.id);
  // The outbox claimed it (met, sending) and the server died before the brief went out.
  store.updateDelivery(row.id, { state: 'sending', met_at: T0, due: T0, payload: { ...row.payload, why: `#${leader.number}'s work has shipped` } });
  s1.outbox.stop();

  const s2 = server();
  s2.now.t = T0 + 60_000;
  await s2.outbox.boot();
  assert.deepEqual(
    s2.r.sent.map((x) => [x.id, x.text, x.brief]),
    [[follower.id, `build part two${readLine(leader.number)}\n\n(The server restarted while sending this, so it may repeat delivery #${row.id}.)`, true]],
  );
  assert.deepEqual(
    s2.r.notes.map((x) => x.text),
    [`#${leader.number}'s work has shipped, so this minion started.`],
  );
  s2.outbox.turnStarted(follower.id, [s2.r.sent[0].event]);
  assert.equal(await s2.waiters.check(), 0);
  await s2.outbox.poke({ type: 'tick' });
  assert.equal(s2.r.sent.length, 1, 'started once');
  assert.equal(rows(follower.id)[0].state, 'sent');
});

test("a kill after the brief's turn started sends nothing again", async () => {
  const s1 = server();
  await s1.outbox.boot();
  const leader = minion();
  const follower = await chain(s1.waiters, leader.id);
  const [row] = rows(follower.id);
  const event = store.addEvent(follower.id, 'user_message', { author: 'Taskmaster', text: 'build part two' }).id;
  store.updateDelivery(row.id, { state: 'sending', met_at: T0, due: T0 + 300_000, event_id: event });
  store.addEvent(follower.id, 'claude', { type: 'system', subtype: 'init' });
  s1.outbox.stop();

  const s2 = server();
  await s2.outbox.boot();
  assert.equal(s2.r.sent.length, 0);
  assert.equal(rows(follower.id)[0].state, 'sent');
});

test('a leader dismissed while its ship is under way leaves its follower waiting; it starts once that is in', async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  work(leader.branch);
  store.updateTicket(leader.id, { status: 'closed' });
  let shipping = true;
  s.waiters.shipping = (id) => id === leader.id && shipping;
  assert.equal(await s.waiters.check(), 0);
  assert.equal(s.r.held.length, 0, 'nobody is told');
  assert.equal(rows(follower.id)[0].state, 'waiting');
  assert.match(s.waiters.heldFor(follower.id)!, /^#\d+ T's work has shipped$/);
  assert.equal((await s.waiters.follow(leader.id, 'merged')).state, 'wait', 'one more can chain on it');

  merge(leader.branch);
  shipping = false;
  assert.equal(await s.waiters.check(), 1);
  await s.outbox.poke({ type: 'tick' });
  assert.deepEqual(
    s.r.sent.map((x) => x.id),
    [follower.id],
  );
  assert.equal(s.r.held.length, 0);
});

test("a dismissed leader's ship that ends without landing holds its follower, told once", async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  work(leader.branch);
  store.updateTicket(leader.id, { status: 'closed' });
  let shipping = true;
  s.waiters.shipping = () => shipping;
  await s.waiters.check();
  assert.equal(s.r.held.length, 0);
  shipping = false;
  await s.waiters.check();
  await s.waiters.check();
  assert.equal(s.r.held.length, 1, 'told once');
  assert.equal(rows(follower.id)[0].state, 'held');
});

test('a ship that lands and ends while the check reads git is no false hold', async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  await chain(s.waiters, leader.id);
  work(leader.branch);
  store.updateTicket(leader.id, { status: 'closed' });
  let shipping = true;
  s.waiters.shipping = () => shipping;
  // Asked last, once git has said main lacks the work: the ship ends right then.
  s.waiters.prs = { branch: () => ((shipping = false), merge(leader.branch), null), commit: () => null };
  await s.waiters.check();
  assert.equal(s.r.held.length, 0);
});

test('a held chain stays held across a restart, told once, and starts if the work lands after all', async () => {
  const s1 = server();
  await s1.outbox.boot();
  const leader = minion();
  const follower = await chain(s1.waiters, leader.id);
  work(leader.branch);
  store.updateTicket(leader.id, { status: 'closed' });
  await s1.outbox.poke({ type: 'closed', ticket: leader.id });
  assert.equal(await s1.waiters.check(), 0);
  assert.equal(s1.r.held.length, 1);
  assert.match(s1.r.held[0].why, /^#\d+ was dismissed without its work shipping$/);
  assert.equal(rows(follower.id)[0].state, 'held');
  assert.match(s1.waiters.heldFor(follower.id)!, /so only Unseal starts you$/);
  assert.equal(s1.waiters.wakesOn(follower.id), null);
  assert.equal(await s1.waiters.check(), 0);
  assert.equal(s1.r.held.length, 1, 'told once');
  s1.outbox.stop();

  const s2 = server();
  s2.now.t = T0 + 4 * HOLD_MS; // past any 3-day hold: this one is held for its leader, not a dismissed target
  await s2.outbox.boot();
  await s2.outbox.poke({ type: 'reopened', ticket: follower.id });
  assert.equal(await s2.waiters.check(), 0);
  assert.equal(s2.r.held.length, 0, 'not told again');
  assert.equal(s2.r.sent.length, 0);
  assert.equal(rows(follower.id)[0].state, 'held');
  assert.match(s2.waiters.heldFor(follower.id)!, /so only Unseal starts you$/);

  merge(leader.branch);
  assert.equal(await s2.waiters.check(), 1);
  await s2.outbox.poke({ type: 'tick' });
  assert.deepEqual(
    s2.r.sent.map((x) => [x.id, x.text]),
    [[follower.id, `build part two${readLine(leader.number)}`]],
  );
});

test('the old chained-minions key moves into the table in one go, held flags and every leader kept', async () => {
  const s = server();
  const leaders = [minion(), minion(), minion()];
  const followers = [minion(), minion(), minion()];
  store.updateTicket(followers[2].id, { status: 'closed' });
  const old: Chain[] = [
    { ticket: followers[0].id, after: leaders[0].id, when: 'live', message: 'one', from: 'Taskmaster', base: null, since: 100 },
    { ticket: followers[1].id, after: leaders[1].id, when: 'merged', message: 'two', from: 'Cara', base: null, held: true },
    { ticket: followers[2].id, after: leaders[2].id, when: 'merged', message: 'three', from: 'Taskmaster', base: 'abc', since: 200 },
    { ticket: 99_999, after: leaders[0].id, when: 'merged', message: 'gone', from: 'Taskmaster', base: null },
  ];
  store.setSetting('chained-minions', old);
  const open = followers.slice(0, 2).map((f) => f.id);
  // The dual read: before the move, the readers see the old key.
  const before = open.map((id) => [s.waiters.heldFor(id), s.waiters.heldBrief(id)?.text]);
  assert.match(String(before[1][0]), /so only Unseal starts you$/);
  assert.deepEqual(
    before.map((b) => b[1]),
    ['one', 'two'],
  );

  await s.outbox.boot();
  assert.equal(store.getSetting('chained-minions'), null, 'emptied');
  assert.deepEqual(
    open.map((id) => [s.waiters.heldFor(id), s.waiters.heldBrief(id)?.text]),
    before,
    'no parked minion loses its leader',
  );
  const strip = (c: Chain) => ({ ticket: c.ticket, after: c.after, when: c.when, message: c.message, from: c.from, base: c.base, since: c.since, held: !!c.held });
  assert.deepEqual(s.waiters.chains().map(strip), old.slice(0, 3).map(strip), "each chain kept, a missing follower's dropped as the old check did");
  const [a, b, c] = rows();
  assert.equal(a.state, 'waiting');
  assert.equal(b.state, 'held', 'held for its leader');
  assert.equal(c.state, 'held', "a dismissed follower's: the 3-day rule");
  assert.equal(c.reason, 'target closed');
  assert.equal(s.r.held.length, 0, 'the held one was told before: not again');

  // A chain written to the old key again (a dev seed) for a follower already in the table moves without a duplicate.
  store.setSetting('chained-minions', [old[0]]);
  await s.outbox.poke({ type: 'tick' });
  assert.equal(store.getSetting('chained-minions'), null);
  assert.equal(rows(followers[0].id).length, 1);
});

test("a leader in another scheme gets no line: read_minion can't read it from there", async () => {
  const s = server();
  await s.outbox.boot();
  const elsewhere = store.createProject('Other', null);
  store.setProjectRepoDir(elsewhere.id, repo);
  const home = project;
  project = elsewhere;
  const leader = minion();
  project = home;
  const follower = await chain(s.waiters, leader.id);
  work(leader.branch);
  merge(leader.branch);
  assert.equal(await s.waiters.check(), 1);
  await s.outbox.poke({ type: 'tick' });
  assert.deepEqual(
    s.r.sent.map((x) => x.text),
    ['build part two'],
  );
});

test('a follower the cloud may take gets no line: a cloud session has no read_minion', async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  store.setSetting(CLOUD_SWITCH, true);
  new CloudPool(store).setMark(follower.id, { kind: 'sweep', minutes: 5, by: 'Cara' });
  work(leader.branch);
  merge(leader.branch);
  assert.equal(await s.waiters.check(), 1);
  await s.outbox.poke({ type: 'tick' });
  assert.deepEqual(
    s.r.sent.map((x) => x.text),
    ['build part two'],
  );
});

test('Start now takes the row: the brief goes once, a check meanwhile leaves it, and a failed send puts it back', async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  const c = s.waiters.claim(follower.id);
  assert.ok(c);
  assert.equal(s.waiters.claim(follower.id), null, 'one start at a time');
  assert.ok(s.waiters.heldFor(follower.id), 'still held until its brief is sent');
  work(leader.branch);
  merge(leader.branch);
  assert.equal(await s.waiters.check(), 0, 'a start runs: the check leaves it');

  s.r.fail = true;
  await assert.rejects(s.start(c!, "Cara started it before its leader's work was in"), /send failed/);
  assert.equal(rows(follower.id)[0].state, 'waiting', 'put back');
  assert.ok(s.waiters.heldFor(follower.id));
  s.r.notes.length = 0; // the start note goes just before the send, as it did before the outbox: a send that throws leaves it

  s.r.fail = false;
  const again = s.waiters.claim(follower.id);
  assert.ok(again);
  await s.start(again!, "Cara started it before its leader's work was in");
  assert.deepEqual(
    s.r.sent.map((x) => [x.id, x.text, x.brief]),
    [[follower.id, 'build part two', true]],
  );
  assert.deepEqual(
    s.r.notes.map((x) => x.text),
    ["Cara started it before its leader's work was in, so this minion started."],
  );
  assert.equal(s.waiters.heldFor(follower.id), null);
  assert.equal(s.waiters.heldBrief(follower.id), null);
  assert.equal(await s.waiters.check(), 0);
  await s.outbox.poke({ type: 'tick' });
  assert.equal(s.r.sent.length, 1, 'once');
});

test("a dismissed follower's chain is held 3 days and goes on after a reopen, then dropped if none", async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  store.updateTicket(follower.id, { status: 'closed' });
  await s.outbox.poke({ type: 'closed', ticket: follower.id });
  assert.equal(rows(follower.id)[0].state, 'held');
  assert.equal(rows(follower.id)[0].reason, 'target closed');
  store.updateTicket(follower.id, { status: 'idle' });
  await s.outbox.poke({ type: 'reopened', ticket: follower.id });
  assert.equal(rows(follower.id)[0].state, 'waiting');
  work(leader.branch);
  merge(leader.branch);
  assert.equal(await s.waiters.check(), 1);
  await s.outbox.poke({ type: 'tick' });
  assert.equal(s.r.sent.length, 1);

  const other = await chain(s.waiters, minion().id);
  store.updateTicket(other.id, { status: 'closed' });
  await s.outbox.poke({ type: 'closed', ticket: other.id });
  s.now.t += HOLD_MS + 1;
  await s.outbox.poke({ type: 'tick' });
  assert.equal(rows(other.id)[0].state, 'dropped');

  // A deleted follower's chain goes at the next check, as the old key's did (no row is left waiting for good).
  const gone = await chain(s.waiters, minion().id);
  store.deleteTicket(gone.id);
  await s.waiters.check();
  assert.deepEqual([rows(gone.id)[0].state, rows(gone.id)[0].reason], ['dropped', 'its minion was deleted']);
});

test('a stop while the chained start waits for a worker settles the row: no second start, no second line', async () => {
  const s = server();
  let queued = true; // the runner holds the brief while the minion waits in the worker line
  const holds = () => queued;
  (s.outbox as unknown as { runner: { holds: () => boolean } }).runner.holds = holds;
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  work(leader.branch);
  merge(leader.branch);
  await s.waiters.check();
  await s.outbox.poke({ type: 'tick' });
  assert.equal(s.r.sent.length, 1);
  assert.equal(rows(follower.id)[0].state, 'sending');

  // stop_ticket: the runner drops the queued brief and tells the outbox.
  queued = false;
  s.outbox.stoppedMessages(follower.id, [s.r.sent[0].event]);
  assert.equal(rows(follower.id)[0].state, 'dropped');
  s.now.t += 3_600_000;
  await s.outbox.poke({ type: 'tick' });
  await s.waiters.check();
  assert.equal(s.r.sent.length, 1, 'no second start');
  assert.equal(s.r.notes.length, 1, 'no second "so this minion started."');
  assert.equal(rows(follower.id)[0].state, 'dropped');
});

test('a chained start dropped by anything but a stop is still sent again', async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const follower = await chain(s.waiters, leader.id);
  work(leader.branch);
  merge(leader.branch);
  await s.waiters.check();
  await s.outbox.poke({ type: 'tick' });
  assert.equal(s.r.sent.length, 1);
  s.now.t += 3_600_000; // the runner no longer holds it and no turn started
  await s.outbox.poke({ type: 'tick' }); // read as a failed send: retried after its wait
  s.now.t += 3_600_000;
  await s.outbox.poke({ type: 'tick' });
  assert.equal(s.r.sent.length, 2, 'sent again');
  assert.equal(rows(follower.id)[0].attempts, 1);
});

// #2991: another scheme's work counts as live once it is on its main, which is before its ship (and its app's deploy) ends.
for (const when of ['merged', 'live'] as const) {
  test(`${when}: a leader whose ship still runs starts nothing though its work is on main; the ship's end does, once`, async () => {
    const s = server();
    await s.outbox.boot();
    let shipping = true;
    s.waiters.shipping = () => shipping;
    const leader = minion();
    const early = await chain(s.waiters, leader.id, when);
    work(leader.branch);
    merge(leader.branch);
    assert.equal(await s.waiters.check(), 0, 'on main, still deploying');
    const late = await chain(s.waiters, leader.id, when); // set while it deploys: this ship is what it waits for, not the leader's next commit
    assert.equal(await s.waiters.check(), 0);
    shipping = false;
    assert.deepEqual(await Promise.all([s.waiters.check(), s.waiters.check()]), [2, 2], 'two checks at once share one');
    assert.equal(await s.waiters.check(), 0, 'and none starts it again');
    await s.outbox.poke({ type: 'tick' });
    assert.deepEqual(s.r.sent.map((x) => x.id).sort(), [early.id, late.id].sort());
  });
}

test("a leader whose app's deploy failed isn't live until a deploy holds its work; merged is", async () => {
  const s = server();
  await s.outbox.boot();
  let failed = true;
  const asked: [number, string][] = [];
  s.waiters.undeployed = async (id, commit) => (asked.push([id, commit]), failed);
  const leader = minion();
  const live = await chain(s.waiters, leader.id, 'live');
  const merged = await chain(s.waiters, leader.id, 'merged');
  const tip = work(leader.branch);
  merge(leader.branch);
  assert.equal(await s.waiters.check(), 1, 'the merged one');
  assert.deepEqual(asked.at(-1), [leader.id, tip]);
  const late = await chain(s.waiters, leader.id, 'live'); // armed after the failure: the redeploy is what it waits for
  assert.equal(await s.waiters.check(), 0);
  failed = false;
  assert.equal(await s.waiters.check(), 2);
  await s.outbox.poke({ type: 'tick' });
  assert.deepEqual(s.r.sent.map((x) => x.id).sort(), [live.id, merged.id, late.id].sort());
});

test("in a scheme this server doesn't run, a second piece whose app's deploy failed is waited for (#3113)", async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  work(leader.branch);
  merge(leader.branch);
  const part2 = `${leader.branch}-part2`;
  git('branch', '-q', part2, 'main');
  const head = work(part2);
  merge(part2);
  s.waiters.lastShip = async (id) => (id === leader.id ? { branch: part2, head } : null);
  let failed = true;
  s.waiters.undeployed = async (_id, commit) => failed && commit === head;
  await chain(s.waiters, leader.id, 'live'); // armed after the failure: the redeploy is what it waits for
  assert.equal(await s.waiters.check(), 0);
  failed = false;
  assert.equal(await s.waiters.check(), 1);
});

test('a second piece the leader shipped from another branch is waited for too (#3113)', async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  const live = await chain(s.waiters, leader.id, 'live');
  const merged = await chain(s.waiters, leader.id, 'merged');
  work(leader.branch);
  merge(leader.branch);
  const own = git('rev-parse', 'HEAD');
  const part2 = `${leader.branch}-part2`;
  git('branch', '-q', part2, 'main');
  const head = work(part2);
  let handoff = { branch: part2, head };
  s.waiters.lastShip = async (id) => (id === leader.id ? handoff : null);
  const at = (sha: string) => Object.assign(s.waiters, { head: sha, proven: sha });
  at(own);
  const state = () => s.waiters.liveState(live.id, { after: leader.id, base: null, since: 0 });
  assert.equal(await state(), 'go', 'a hand-off that failed never shipped');
  merge(part2);
  assert.equal(await state(), 'wait', 'the own branch is live, the second piece is only on main');
  assert.equal(await s.waiters.check(), 1, 'the merged one');
  store.updateTicket(leader.id, { status: 'closed' });
  assert.equal(await state(), 'wait', 'dismissed too');
  handoff = { branch: leader.branch, head };
  assert.equal(await state(), 'go', 'shipped from its own branch, as before');
  handoff = { branch: part2, head };
  at(git('rev-parse', 'HEAD'));
  assert.equal(await state(), 'go');
  git('commit', '-q', '--allow-empty', '-m', 'someone else, not live');
  git('branch', '-q', '-f', part2, 'main');
  assert.equal(await state(), 'go', 'its branch caught up to a newer main since: that is not what it shipped');
  assert.equal(await s.waiters.check(), 1);
  await s.outbox.poke({ type: 'tick' });
  assert.deepEqual(s.r.sent.map((x) => x.id).sort(), [live.id, merged.id].sort());
});

/** The server runs `sha`, its restart confirmed. */
const runs = (w: LiveWaiters, sha: string) => Object.assign(w, { head: sha, proven: sha });
/** `make` its commits an hour back: a reflog entry is stamped with the committer date, and a chain counts commits from when it was set. */
const earlier = (make: () => void) => {
  process.env.GIT_COMMITTER_DATE = `${Math.floor(Date.now() / 1000) - 3600} +0000`;
  try {
    make();
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }
};
/** Ship a commit of `leader`'s from another branch than its own. */
const shipOther = (w: LiveWaiters, leader: { id: number; branch: string }) => {
  const branch = `${leader.branch}-part2`;
  git('branch', '-q', branch, 'main');
  const head = work(branch);
  merge(branch);
  w.lastShip = async (id) => (id === leader.id ? { branch, head } : null);
};

test("a follower set while its leader's work waits for the restart starts at that restart (#3114)", async () => {
  const s = server();
  await s.outbox.boot();
  runs(s.waiters, git('rev-parse', 'main'));
  const leader = minion();
  earlier(() => work(leader.branch));
  merge(leader.branch);
  const shipped = git('rev-parse', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'someone else');
  await chain(s.waiters, leader.id, 'live');
  assert.equal(await s.waiters.check(), 0, 'on main, not live');
  assert.equal(await s.waiters.check(shipped), 1, 'the leader still open');
});

test("a follower set while its leader's second piece waits for the restart starts at that restart (#3114)", async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  earlier(() => work(leader.branch));
  merge(leader.branch);
  runs(s.waiters, git('rev-parse', 'main'));
  earlier(() => shipOther(s.waiters, leader));
  await chain(s.waiters, leader.id, 'live');
  assert.equal(await s.waiters.check(), 0, 'its own branch is live, the second piece only on main');
  assert.equal(await s.waiters.check(git('rev-parse', 'main')), 1);
});

test("work a leader took in from a helper's branch by a fast-forward is waited for, its own last commit live or not (#3114)", async () => {
  const s = server();
  await s.outbox.boot();
  const leader = minion();
  work(leader.branch);
  merge(leader.branch);
  runs(s.waiters, git('rev-parse', 'main'));
  const helper = `${leader.branch}-helper`;
  git('branch', '-q', helper, 'main');
  const taken = work(helper);
  git('update-ref', '-m', `merge ${helper}: Fast-forward`, `refs/heads/${leader.branch}`, taken);
  merge(leader.branch);
  store.updateTicket(leader.id, { status: 'closed' });
  await chain(s.waiters, leader.id, 'live');
  assert.equal(await s.waiters.check(), 0, 'its newest work is on main, not live');
  assert.equal(await s.waiters.check(git('rev-parse', 'main')), 1);
});

for (const [set, first] of [
  ['before', false],
  ['after', true],
] as const) {
  test(`a leader that only shipped from another branch counts, its follower set ${set} that ship (#3114)`, async () => {
    const s = server();
    await s.outbox.boot();
    runs(s.waiters, git('rev-parse', 'main'));
    const leader = minion();
    if (first) earlier(() => shipOther(s.waiters, leader));
    await chain(s.waiters, leader.id, 'live');
    assert.equal(await s.waiters.check(), 0);
    if (!first) shipOther(s.waiters, leader);
    assert.equal(await s.waiters.check(), 0, 'on main, not live');
    assert.equal(await s.waiters.check(git('rev-parse', 'main')), 1);
  });
}

for (const [what, own] of [
  ['with no commits yet', false],
  ['whose earlier work is live', true],
] as const) {
  test(`a leader ${what}, caught up to a main that isn't live, is waited on for its next commit (#3114)`, async () => {
    const s = server();
    await s.outbox.boot();
    const leader = minion();
    if (own) {
      earlier(() => work(leader.branch));
      merge(leader.branch);
    }
    runs(s.waiters, git('rev-parse', 'main'));
    git('commit', '-q', '--allow-empty', '-m', 'someone else, not live');
    git('update-ref', '-m', 'merge main: Fast-forward', `refs/heads/${leader.branch}`, 'main');
    await chain(s.waiters, leader.id, 'live');
    assert.equal(await s.waiters.check(git('rev-parse', 'main')), 0, "someone else's work going live is not the leader's");
    work(leader.branch);
    merge(leader.branch);
    assert.equal(await s.waiters.check(), 0, 'on main, not live');
    assert.equal(await s.waiters.check(git('rev-parse', 'main')), 1);
  });
}

test('a check with nothing waiting runs no git', async () => {
  const s = server();
  await s.outbox.boot();
  const log = join(root, 'git-trace.log');
  const leader = minion();
  const spied = async () => {
    process.env.GIT_TRACE = log;
    try {
      await s.waiters.check();
    } finally {
      delete process.env.GIT_TRACE;
    }
    return existsSync(log);
  };
  assert.equal(await spied(), false);
  await chain(s.waiters, leader.id);
  assert.equal(await spied(), true, 'the trace sees a real check');
});
