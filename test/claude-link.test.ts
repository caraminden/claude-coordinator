// ClaudeLink's sign-in (link()): what a person sees when two starts overlap, when no link shows in time,
// and when the sign-in ends while waiting for their code (#468 S02-7, S02-8). A fake `podman` on PATH
// stands in for `podman exec … claude auth login`; how it behaves is the FAKE_PODMAN env var.
import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, mock, test } from 'node:test';
import { accountUsageKey, API_ACCOUNT, pickAccount } from '../src/account-pick.ts';
import { API_TURN_HOLD_USD, ClaudeLink, type ClaudeAccount } from '../src/claude-link.ts';
import { setAiUse } from '../src/ai-use.ts';
import { CodexLink } from '../src/codex-link.ts';
import { Containers, type RunCmd } from '../src/containers.ts';
import { Credentials } from '../src/credentials.ts';
import { Store } from '../src/db.ts';
import { peopleRoutes } from '../src/routes/people.ts';
import { until, holds } from './helpers.ts';

const root = mkdtempSync(join(tmpdir(), 'claude-link-'));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, 'bin');
mkdirSync(bin);
const execs = join(root, 'execs.log');
writeFileSync(execs, '');
writeFileSync(
  join(bin, 'podman'),
  `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(execs)}, process.argv.slice(2).join(' ') + '\\n');
const mode = process.env.FAKE_PODMAN;
if (mode === 'silent') setInterval(() => {}, 1000);
if (mode === 'link-then-wait') {
  console.log('Open https://claude.ai/oauth/authorize?x=1 to sign in');
  setInterval(() => {}, 1000);
}
if (mode === 'link-then-exit') {
  console.log('Open https://claude.ai/oauth/authorize?x=1 to sign in');
  setTimeout(() => process.exit(0), 100);
}
if (mode === 'link-then-code') {
  console.log('Open https://claude.ai/oauth/authorize?x=1 to sign in');
  process.stdin.once('data', () => process.exit(0));
}
`,
);
chmodSync(join(bin, 'podman'), 0o755);
writeFileSync(join(bin, 'claude'), '', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const store = new Store(join(root, 'test.db'));
const fakeRun: RunCmd = async () => ({ code: 0, stdout: '', stderr: '' });
let n = 0;
function newLink(run: RunCmd = fakeRun) {
  const user = store.createUser({ name: `P${++n}`, login: `p${n}` });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(root, 'data'), join(bin, 'claude'), new Containers(run), `citadel-claude-l${n}-`);
  return { link, uid: user.id };
}
const execCount = () => readFileSync(execs, 'utf8').split('\n').filter(Boolean).length;

test('a sign-in started again while the container starts leaves no orphan sign-in behind (#468 S02-7)', async () => {
  process.env.FAKE_PODMAN = 'link-then-exit';
  const before = execCount();
  const { link, uid } = newLink();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  link.ensure = async () => {
    if (++calls === 1) await gate;
  };
  const first = link.link(uid);
  await new Promise((r) => setImmediate(r));
  const second = await link.link(uid).finally(release);
  assert.equal(second.state, 'waiting for code', second.error!);
  await first;
  assert.equal(execCount() - before, 1, 'only the newer start ran claude auth login');
});

test('a sign-in that shows no link in 60 seconds says so, and the exit after its kill keeps that (#468 S02-8)', async (t) => {
  process.env.FAKE_PODMAN = 'silent';
  const { link, uid } = newLink();
  link.ensure = async () => {};
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = link.link(uid);
  // until() would wait on the mocked setTimeout.
  while (!readFileSync(execs, 'utf8').includes(`citadel-claude-l${n}-${uid} `)) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(60_000);
  const status = await started;
  assert.match(status.error ?? '', /didn't show a link within 60 seconds/);
  t.mock.timers.reset();
  await holds('the exit after the kill keeps the error', () => /didn't show a link within 60 seconds/.test(link.status(uid).error ?? ''), { ms: 200 });
  assert.match(link.status(uid).error ?? '', /didn't show a link within 60 seconds/);
});

test('a sign-in that ends while waiting for the code says so instead of waiting on (#468 S02-8)', async () => {
  process.env.FAKE_PODMAN = 'link-then-exit';
  const { link, uid } = newLink();
  link.ensure = async () => {};
  assert.equal((await link.link(uid)).state, 'waiting for code');
  const status = await until(
    'the sign-in to end',
    () => {
      const s = link.status(uid);
      return s.state !== 'waiting for code' && s;
    },
    5000,
  );
  assert.equal(status.state, 'not linked');
  assert.match(status.error ?? '', /ended/);
});

// Several Claude accounts (#779): which account turns run on, and how a limit, an expiry and a pin move it.
const acct = (n: number, extra: Partial<ClaudeAccount> = {}): ClaudeAccount => ({ n, linkedAt: 1, ...extra });

function linkedPerson(accounts: ClaudeAccount[], inUse = accounts[0].n, run?: RunCmd) {
  const { link, uid } = newLink(run);
  const creds = new Credentials(store, 'x'.repeat(40));
  creds.put(uid, 'claude_runner', link.name(uid), { container: link.name(uid), home: join(root, `home-${uid}`), linkedAt: 1, accounts, inUse });
  return { link, uid, creds };
}

test('a row from before #779 reads as account 1 alone, expired with the row (#779)', () => {
  const { link, uid } = newLink();
  const creds = new Credentials(store, 'x'.repeat(40));
  creds.put(uid, 'claude_runner', link.name(uid), { container: link.name(uid), home: '/h', email: 'a@x', linkedAt: 1 });
  assert.deepEqual(link.accounts(uid), { accounts: [{ n: 1, email: 'a@x', plan: undefined, linkedAt: 1 }], inUse: 1 });
  const place = link.place(uid);
  assert.ok(place && !place.host);
  assert.equal(place.account, 1);
  assert.equal(place.configDir, '/h/.claude');
  assert.equal(place.env.CLAUDE_CONFIG_DIR.endsWith('/.claude'), true);
  creds.fail(uid, 'claude_runner');
  assert.ok(link.accounts(uid)!.accounts[0].expired);
  assert.equal(link.place(uid), null);
});

test('a limit moves turns to the next ready account, a turn that gets through clears it, and a pin moves them back (#779)', () => {
  const { link, uid } = linkedPerson([acct(1, { email: 'one@x' }), acct(2, { email: 'two@x' }), acct(3, { email: 'three@x' })]);
  const view = link.limitedView(uid, 1, Date.now() + 60_000);
  assert.deepEqual(view?.next, { n: 2, label: 'two@x' });
  const place = link.place(uid);
  assert.ok(place && !place.host);
  assert.equal(place.account, 2);
  assert.match(place.env.CLAUDE_CONFIG_DIR, /\/\.claude-2$/);
  assert.equal(link.status(uid).inUse, 2);
  assert.equal(link.status(uid).accounts.find((a) => a.n === 1)?.ready, false);
  link.cleared(uid, 1);
  assert.equal(link.status(uid).accounts.find((a) => a.n === 1)?.ready, true);
  assert.equal(link.place(uid)?.account, 2, 'sticky: a cleared account does not pull turns back');
  link.use(uid, 1);
  assert.equal(link.place(uid)?.account, 1);
});

// A machine's worker holds its own sign-ins, account n in .claude-n as here (#2061): a turn there runs only on one of those.
test('a turn on a machine picks among the accounts signed in there, by the same rules, and moves nothing here (#2061)', async () => {
  const { link, uid } = linkedPerson([acct(1), acct(2)]);
  const slot = (n: number, org: string | null = null) => ({ n, org });
  assert.deepEqual(link.accountsThere(uid, [slot(1), slot(2)]), { linked: [1, 2], usable: [1, 2], ready: true });
  assert.deepEqual(link.accountsThere(uid, [slot(2), slot(3)]), { linked: [1, 2], usable: [2], ready: true }, 'a third account not linked here counts for nothing');
  assert.equal(link.place(uid)?.account, 1, 'here, account 1 is next up');
  const there = link.place(uid, undefined, false, [2]);
  assert.ok(there && !there.host);
  assert.equal(there.account, 2, 'there, account 2: the one signed in');
  assert.match(there.env.CLAUDE_CONFIG_DIR, /\/\.claude-2$/);
  assert.equal(link.accounts(uid)?.inUse, 1, 'where new work goes here is unmoved');
  assert.equal(link.place(uid, undefined, false, []), null, 'none signed in there: no place');

  // Limit fall-over there: account 1 at its limit, both signed in, the pick moves to 2; only 1 signed in, nothing is ready.
  link.limited(uid, 1, Date.now() + 3600_000);
  assert.equal(link.place(uid, undefined, false, [1, 2])?.account, 2);
  assert.deepEqual(link.accountsThere(uid, [slot(1)]), { linked: [1, 2], usable: [1], ready: false }, 'not ready: the machine refuses it (MachinePools.refuses)');

  // Signed in there to another organization than account 2's here: it doesn't count; the same one, or one not read, does.
  mkdirSync(join(root, `home-${uid}`, '.claude-2'), { recursive: true });
  writeFileSync(join(root, `home-${uid}`, '.claude-2', '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'org-two' } }));
  await until("account 2's organization to be read", () => link.accountsThere(uid, [slot(2, 'org-other')]).usable.length === 0);
  assert.deepEqual(link.accountsThere(uid, [slot(2, 'org-two')]).usable, [2]);
  assert.deepEqual(link.accountsThere(uid, [slot(2)]).usable, [2]);
});

test("a sign-in that expired here says nothing of a computer's own, whichever account and whoever's it is (#3073)", () => {
  const expired = { expired: 1000 };
  const box = linkedPerson([acct(1, expired), acct(2, expired)]);
  new Credentials(store, 'x'.repeat(40)).fail(box.uid, 'claude_runner');
  assert.deepEqual([box.link.barred(box.uid), box.link.worksHere(box.uid), box.link.place(box.uid)], [true, false, null], 'none works here');
  const host = linkedPerson([acct(1)]);
  store.updateUser(host.uid, { server_login: 1 });
  store.setSetting(`claude_accounts:${host.uid}`, { accounts: [acct(1, expired), acct(2, expired)], inUse: 1 });
  assert.equal(host.link.barred(host.uid), false, 'its turns still try account 1 (ADR 0069)');
  for (const { link, uid } of [box, host])
    for (const n of [1, 2]) {
      assert.deepEqual(link.accountsThere(uid, [{ n, org: null }]), { linked: [1, 2], usable: [n], ready: true });
      assert.equal(link.place(uid, undefined, false, [n])?.account ?? 1, n);
    }
  // A limit is the plan's, so it holds there too.
  box.link.limited(box.uid, 1, Date.now() + 3600_000);
  assert.equal(box.link.accountsThere(box.uid, [{ n: 1, org: null }]).ready, false);
});

test('one account: a machine signed in to it runs it as before (#2061)', () => {
  const { link, uid } = linkedPerson([acct(1)]);
  assert.deepEqual(link.accountsThere(uid, [{ n: 1, org: null }]), { linked: [1], usable: [1], ready: true });
  const there = link.place(uid, undefined, false, [1]);
  assert.ok(there && !there.host);
  assert.equal(there.account, 1);
  assert.match(there.env.CLAUDE_CONFIG_DIR, /\/\.claude$/);
});

test('turns go where the week resets soonest, a warm session stays put, and a pin wins until it is unpinned (#793)', () => {
  const { link, uid } = linkedPerson([acct(1), acct(2)]);
  const H = 3600_000;
  const meter = (utilization: number, resetsIn: number) => ({ weekly: { utilization, resetsAt: Date.now() + resetsIn, status: 'allowed' }, session: null, updatedAt: Date.now() });
  store.setSetting(accountUsageKey(uid, 1), meter(0.95, 100 * H));
  store.setSetting(accountUsageKey(uid, 2), meter(0.05, 20 * H));
  assert.equal(link.place(uid, undefined, false, undefined, false, false, true)?.account, 2);
  assert.equal(link.accounts(uid)?.inUse, 1, 'a peek saves nothing (#2911)');
  // A minion that ran on 1 a moment ago keeps its warm cache there; a new one goes to 2, whose week ends first.
  link.ran(uid, 'ticket:7', 1);
  assert.equal(link.place(uid, 'ticket:7')?.account, 1);
  assert.equal(link.place(uid)?.account, 2);
  assert.equal(link.place(uid, 'ticket:8')?.account, 2, 'a session with no record is cold');
  assert.equal(link.accounts(uid)?.inUse, 2, 'next-up is saved');
  assert.deepEqual([link.status(uid).inUse, link.status(uid).why], [2, 'soonest']);
  // A pin takes cold turns, never a warm one; unpinned, they go back to the soonest reset.
  link.use(uid, 1);
  assert.equal(link.place(uid)?.account, 1);
  link.ran(uid, 'ticket:8', 2);
  assert.equal(link.place(uid, 'ticket:8')?.account, 2);
  assert.deepEqual([link.status(uid).inUse, link.status(uid).why, link.status(uid).pinned], [1, 'pinned', 1]);
  // Limited, the pin falls over to the other account; it comes back once its limit has passed.
  assert.equal(link.limitedView(uid, 1, Date.now() + 60_000)?.next?.n, 2);
  assert.equal(link.place(uid)?.account, 2);
  link.cleared(uid, 1);
  assert.equal(link.place(uid)?.account, 1);
  link.use(uid, null);
  assert.equal(link.status(uid).pinned, undefined);
  assert.equal(link.place(uid)?.account, 2);
});

test('a warm record lasts under an hour, and old ones are dropped as new ones are written (#793)', (t) => {
  const { link, uid } = linkedPerson([acct(1), acct(2)]);
  const start = Date.now();
  // Account 2's week ends first, so a cold turn goes there.
  store.setSetting(accountUsageKey(uid, 1), { weekly: { utilization: 0.5, resetsAt: start + 100 * 3600_000, status: 'allowed' }, session: null, updatedAt: start });
  store.setSetting(accountUsageKey(uid, 2), { weekly: { utilization: 0.1, resetsAt: start + 20 * 3600_000, status: 'allowed' }, session: null, updatedAt: start });
  t.mock.timers.enable({ apis: ['Date'], now: start });
  link.ran(uid, 'ticket:1', 1);
  t.mock.timers.setTime(start + 54 * 60_000);
  assert.equal(link.place(uid, 'ticket:1')?.account, 1, 'warm');
  t.mock.timers.setTime(start + 56 * 60_000);
  assert.equal(link.place(uid, 'ticket:1')?.account, 2, 'cold');
  link.ran(uid, 'ticket:2', 2);
  assert.deepEqual(Object.keys(store.getSetting<object>(`claude_warm:${uid}`)!), ['ticket:2']);
});

test('when every account is limited, turns stay put and the earliest reset is when they resume (#779)', () => {
  const { link, uid } = linkedPerson([acct(1), acct(2)]);
  const soon = Date.now() + 60_000;
  assert.equal(link.limitedView(uid, 1, soon + 60_000)?.next?.n, 2);
  const view = link.limitedView(uid, 2, soon + 120_000);
  assert.equal(view?.next, null);
  assert.equal(view?.resetAt, soon + 60_000, 'account 1 resets first');
  assert.equal(link.linked(uid), 'linked', 'limited is not signed out: messages still start turns that wait');
});

test('an expired account moves turns on; the person reads as expired only once every account has (#779)', () => {
  const { link, uid } = linkedPerson([acct(1), acct(2)]);
  link.expire(uid, 1);
  assert.equal(link.linked(uid), 'linked');
  assert.equal(link.place(uid)?.account, 2);
  assert.throws(() => link.use(uid, 1), /needs linking again/);
  link.expire(uid, 2);
  assert.equal(link.linked(uid), 'expired');
  assert.equal(link.place(uid), null);
});

test('unlinking one of several accounts removes its sign-in and meters, keeps the rest, and waits for a turn on it (#779)', async () => {
  const { link, uid } = linkedPerson([acct(1), acct(2), acct(3)], 2);
  const home = join(root, `home-${uid}`);
  for (const d of ['.claude', '.claude-2']) {
    mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, d, '.credentials.json'), '{}');
  }
  writeFileSync(join(home, '.claude', 'settings.json'), '{}');
  store.setSetting(`usage:user:${uid}:account:2`, { weekly: null, session: null, updatedAt: 1 });
  let busy = join(home, '.claude-2');
  link.turnOn = (dir) => dir === busy;
  await assert.rejects(link.unlink(uid, 2), /turn is running on this account/);
  assert.ok(existsSync(join(home, '.claude-2', '.credentials.json')), 'refused: nothing removed');
  busy = '';
  // The container isn't running (fake podman says nothing): the sign-in still goes, from the host side.
  await link.unlink(uid, 2);
  assert.equal(existsSync(join(home, '.claude-2')), false);
  assert.equal(store.getSetting(`usage:user:${uid}:account:2`) ?? null, null);
  assert.deepEqual(
    link.accounts(uid)?.accounts.map((a) => a.n),
    [1, 3],
  );
  assert.equal(link.accounts(uid)?.inUse, 1, 'turns move off the account that went');
  // Account 1's meter keeps the key it had before there were several (account-pick.ts accountUsageKey), and goes too (#1270 C4).
  store.setSetting(`usage:user:${uid}`, { weekly: null, session: null, updatedAt: 1 });
  await link.unlink(uid, 1);
  assert.equal(store.getSetting(`usage:user:${uid}`) ?? null, null, "account 1's meter goes with it");
  assert.equal(existsSync(join(home, '.claude', '.credentials.json')), false, "account 1's login goes");
  assert.ok(existsSync(join(home, '.claude', 'settings.json')), "the container's other Claude files stay");
  assert.deepEqual(
    link.accounts(uid)?.accounts.map((a) => a.n),
    [3],
  );
});

test("unlinking every account clears each one's meter, so a fresh account linked in its place starts at zero (#1270 C4)", async () => {
  // Account 1 went before this fix, its meter left behind: the full unlink clears it too, as a new link starts at account 1.
  const { link, uid } = linkedPerson([acct(2)]);
  store.setSetting(`usage:user:${uid}`, { weekly: null, session: null, updatedAt: 1 });
  store.setSetting(`usage:user:${uid}:account:2`, { weekly: null, session: null, updatedAt: 1 });
  await link.unlink(uid);
  assert.equal(link.linked(uid), null);
  assert.equal(store.getSetting(`usage:user:${uid}`) ?? null, null);
  assert.equal(store.getSetting(`usage:user:${uid}:account:2`) ?? null, null);
});

test("the server login's extra account runs on the host with its own config folder; account 1 is the host's (#779)", () => {
  const user = store.createUser({ name: 'Host', login: `host${++n}`, server_login: true });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(root, 'data'), join(bin, 'claude'), new Containers(fakeRun), `citadel-claude-h${n}-`);
  assert.deepEqual(link.place(user.id), { host: true });
  store.setSetting(`claude_accounts:${user.id}`, { accounts: [acct(1), acct(2, { email: 'two@x' })], inUse: 1 });
  link.limitedView(user.id, 1, Date.now() + 60_000);
  const dir = join(root, 'data', 'claude-accounts', String(user.id), '2');
  assert.deepEqual(link.place(user.id), { host: true, account: 2, configDir: dir, env: { CLAUDE_CONFIG_DIR: dir } });
  assert.equal(link.status(user.id).state, 'linked');
  assert.throws(() => link.linkSlot(user.id, 1));
});

test('two account folders signed in to one Claude organization say so; one email in two organizations does not (#1461)', async () => {
  const user = store.createUser({ name: 'Twin', login: `twin${++n}`, server_login: true });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(root, 'data'), join(bin, 'claude'), new Containers(fakeRun), `citadel-claude-t${n}-`);
  const was = process.env.CLAUDE_CONFIG_DIR;
  const one = join(root, `twin-host-${n}`);
  const two = join(root, 'data', 'claude-accounts', String(user.id), '2');
  mkdirSync(one, { recursive: true });
  mkdirSync(two, { recursive: true });
  const signIn = (dir: string, org: string) => writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'cara@x', accountUuid: 'u1', organizationUuid: org } }));
  process.env.CLAUDE_CONFIG_DIR = one;
  link.accountReadMs = 50; // a sign-in made outside Citadel shows within this age (#2801)
  try {
    store.setSetting(`claude_accounts:${user.id}`, { accounts: [acct(1), acct(2, { email: 'cara@x' })], inUse: 1 });
    signIn(one, 'org-a');
    signIn(two, 'org-a');
    // Read behind the answer (the server's one thread, #1463): the note shows on a later call.
    const accounts = () => link.accountList(user.id)?.accounts;
    await until('the same organization is noted', () => accounts()?.[1]?.same);
    assert.deepEqual(accounts(), [
      { n: 1, label: "the server's own login", size: null },
      { n: 2, label: 'cara@x', same: "the server's own login", size: null },
    ]);
    signIn(two, 'org-b');
    await until('a re-login is read again', () => accounts()?.[1] && !accounts()![1].same);
    assert.deepEqual(accounts(), [
      { n: 1, label: "the server's own login", size: null },
      { n: 2, label: 'cara@x', size: null },
    ]);
  } finally {
    if (was === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = was;
  }
});

test("an account's plan size comes from its .claude.json's rate-limit tier, kept across a restart; a person's pick wins (#2486)", async () => {
  const { link, uid } = linkedPerson([acct(1), acct(2)]);
  mkdirSync(join(root, `home-${uid}`, '.claude-2'), { recursive: true });
  writeFileSync(join(root, `home-${uid}`, '.claude-2', '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'o', organizationRateLimitTier: 'default_claude_max_5x', userRateLimitTier: null } }));
  const sizes = () => link.accountList(uid)?.accounts.map((a) => a.size);
  await until('the tier to be read', () => sizes()?.[1] === 5);
  assert.deepEqual(sizes(), [null, 5], 'account 1 has no .claude.json yet: size unknown');
  assert.equal(link.accounts(uid)?.accounts[1].sizeReported, 5, 'kept on the account, so a restart has it before the next read');
  link.setSize(uid, 2, 20);
  link.setSize(uid, 1, 20);
  assert.deepEqual(sizes(), [20, 20]);
  assert.deepEqual(
    link.status(uid).accounts.map((a) => [a.size, a.sizeSet, a.sizeReported]),
    [
      [20, 20, undefined],
      [20, 20, 5],
    ],
  );
  link.setSize(uid, 2, null);
  assert.deepEqual(sizes(), [20, 5], 'cleared: back to what Claude reports');
  assert.throws(() => link.setSize(uid, 2, 7), /plan size/);
  assert.throws(() => link.setSize(uid, 3, 5), /isn't linked/);
});

test('a half-written .claude.json keeps the organization last read (#2801)', async () => {
  const { link, uid } = linkedPerson([acct(1)]);
  const dir = link.configDir(uid, 1)!;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '.claude.json');
  const usable = () => link.accountsThere(uid, [{ n: 1, org: 'org-other' }]).usable.length;
  link.accountReadMs = 0;
  writeFileSync(file, JSON.stringify({ oauthAccount: { organizationUuid: 'org-one' } }));
  await until('the organization to be read', () => usable() === 0);
  writeFileSync(file, '{"oauthAccount":{"organ');
  await holds('the last good organization stands', () => usable() === 0, { ms: 200 });
});

/** Counts reads of .claude.json files while `run` runs. */
async function readsDuring(run: () => Promise<void>): Promise<number> {
  const real = fsPromises.readFile;
  let reads = 0;
  const spy = mock.method(fsPromises, 'readFile', (...args: Parameters<typeof real>) => {
    if (String(args[0]).endsWith('.claude.json')) reads++;
    return real(...args);
  });
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  return reads;
}

test('many lookups of one account read its .claude.json once, until that read is accountReadMs old (#2801)', async () => {
  const { link, uid } = linkedPerson([acct(1)]);
  const dir = link.configDir(uid, 1)!;
  mkdirSync(dir, { recursive: true });
  const tier = (t: string) => writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'o', organizationRateLimitTier: t } }));
  const size = () => link.accountList(uid)?.accounts[0].size;
  tier('default_claude_max_5x');
  const reads = await readsDuring(async () => {
    for (let i = 0; i < 50; i++) link.accountList(uid);
    await until('the first read', () => size() === 5);
    for (let i = 0; i < 50; i++) link.accountList(uid);
  });
  assert.equal(reads, 1);
  tier('default_claude_max_20x');
  link.accountReadMs = 0;
  await until('an aged read is read again', () => size() === 20);
});

test('a sign-in through Citadel shows the new organization and size at once, not after accountReadMs (#2801)', async (t) => {
  const run: RunCmd = async () => ({ code: 0, stdout: JSON.stringify({ loggedIn: true, email: 'new@x' }), stderr: '' });
  const { link, uid } = linkedPerson([acct(1)], 1, run);
  const dir = link.configDir(uid, 1)!;
  mkdirSync(dir, { recursive: true });
  const signIn = (t: string) => writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: t, organizationRateLimitTier: t } }));
  const size = () => link.accountList(uid)?.accounts[0].size;
  link.accountReadMs = 3_600_000;
  signIn('default_claude_max_5x');
  await until('the old size', () => size() === 5);
  process.env.FAKE_PODMAN = 'link-then-code';
  link.ensure = async () => {};
  await link.link(uid, 1);
  await until('the sign-in link', () => link.status(uid).state === 'waiting for code');
  signIn('default_claude_max_20x');
  t.mock.timers.enable({ apis: ['setTimeout'] }); // code()'s one-minute give-up timer would hold this file open
  await link.code(uid, 'abc');
  t.mock.timers.reset();
  await until('the new size', () => size() === 20);
});

// Cancel never removes a linked account (#1856). The tests go through the route, as the page does: a DELETE is Cancel's
// unless it carries unlink=1, so a page from before #1856, whose Cancel and Unlink were one request, removes none either.
type Reply = { status: number; body: Record<string, unknown> };
/** A people route's handler on a stand-in context: only the parts the route reads. */
const callRoute = (route: (typeof peopleRoutes)[number], ctx: object) => route.handler(ctx as unknown as Parameters<typeof route.handler>[0]);
async function del(path: '/api/me/claude' | '/api/me/codex', query: string, uid: number, link: ClaudeLink, codex?: CodexLink): Promise<Reply> {
  const route = peopleRoutes.find((r) => r.method === 'DELETE' && r.path === path)!;
  const out: Reply = { status: 0, body: {} };
  const res = { destroyed: false, headersSent: false, writeHead: (s: number) => void (out.status = s), end: (b: Buffer | string) => void (out.body = JSON.parse(String(b))) };
  const app = { claude: link, codex, runner: { usageOf: () => null, codexView: () => null } };
  await callRoute(route, { res, app, session: { uid }, url: new URL(`http://x${path}${query}`), params: {} });
  return out;
}

/** A running container whose every command is kept, and a home with a sign-in for each account. */
function signedIn(...accounts: ClaudeAccount[]) {
  const ran: string[] = [];
  const run: RunCmd = async (cmd, args) => {
    ran.push([cmd, ...args].join(' '));
    return { code: 0, stdout: args[0] === 'container' && args[1] === 'inspect' ? 'true spec' : '', stderr: '' };
  };
  const person = linkedPerson(accounts, accounts[0].n, run);
  const home = join(root, `home-${person.uid}`);
  for (const a of accounts) {
    mkdirSync(join(home, a.n === 1 ? '.claude' : `.claude-${a.n}`), { recursive: true });
    writeFileSync(join(home, a.n === 1 ? '.claude' : `.claude-${a.n}`, '.credentials.json'), '{}');
  }
  return { ...person, ran, home, run };
}
const REMOVES = /logout|podman stop|podman rm|volume rm/;

for (const [what, accounts, n] of [
  ['their only account', [acct(1)], 1],
  ['their only account, expired', [acct(1, { expired: 1 })], 1],
  ['one of several', [acct(1), acct(2)], 2],
] as [string, ClaudeAccount[], number][]) {
  test(`Cancel with no sign-in in memory removes nothing: ${what} (#1856)`, async () => {
    const { link, uid, ran, home } = signedIn(...accounts);
    const before = link.accounts(uid);
    const meter = { weekly: null, session: null, updatedAt: 1 };
    store.setSetting(accountUsageKey(uid, n), meter);
    const r = await del('/api/me/claude', `?account=${n}`, uid, link);
    assert.equal(r.status, 200);
    assert.deepEqual(link.accounts(uid), before);
    assert.deepEqual(
      ran.filter((c) => REMOVES.test(c)),
      [],
    );
    assert.ok(existsSync(join(home, n === 1 ? '.claude' : `.claude-${n}`, '.credentials.json')));
    assert.deepEqual(store.getSetting(accountUsageKey(uid, n)), meter);
  });
}

test('Cancel with no sign-in in memory keeps a server login’s extra account (#1856)', async () => {
  const user = store.createUser({ name: 'Host 1856', login: `host${++n}`, server_login: true });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(root, 'data'), join(bin, 'claude'), new Containers(fakeRun), `citadel-claude-h${n}-`);
  store.setSetting(`claude_accounts:${user.id}`, { accounts: [acct(1), acct(2)], inUse: 1 });
  const dir = join(root, 'data', 'claude-accounts', String(user.id), '2');
  mkdirSync(dir, { recursive: true });
  await del('/api/me/claude', '?account=2', user.id, link);
  assert.ok(existsSync(dir));
  assert.equal(link.accounts(user.id)?.accounts.length, 2);
});

test('Cancel of a live sign-in: "Link again" and a second account’s keep what is linked, another account’s is left alone, a first one’s container and volume go (#1856)', async () => {
  process.env.FAKE_PODMAN = 'link-then-wait';
  const again = signedIn(acct(1));
  again.link.ensure = async () => {};
  assert.equal((await again.link.link(again.uid, 1)).state, 'waiting for code');
  again.ran.length = 0;
  // A card left open on another account's old sign-in: not the one in progress.
  await del('/api/me/claude', '?account=2', again.uid, again.link);
  assert.equal(again.link.status(again.uid).state, 'waiting for code');
  await del('/api/me/claude', '?account=1', again.uid, again.link);
  assert.equal(again.link.status(again.uid).state, 'linked');
  assert.deepEqual(
    again.ran.filter((c) => REMOVES.test(c)),
    [],
  );

  const second = signedIn(acct(1));
  second.link.ensure = async () => {};
  assert.equal((await second.link.link(second.uid, 2)).state, 'waiting for code');
  second.ran.length = 0;
  await del('/api/me/claude', '?account=2', second.uid, second.link);
  assert.equal(second.link.status(second.uid).state, 'linked');
  assert.deepEqual(
    second.link.accounts(second.uid)?.accounts.map((a) => a.n),
    [1],
  );
  assert.deepEqual(
    second.ran.filter((c) => REMOVES.test(c)),
    [],
  );

  const ran: string[] = [];
  const first = newLink(async (cmd, args) => {
    ran.push([cmd, ...args].join(' '));
    return { code: 0, stdout: '', stderr: '' };
  });
  first.link.ensure = async () => {};
  assert.equal((await first.link.link(first.uid, 1)).state, 'waiting for code');
  await del('/api/me/claude', '?account=1', first.uid, first.link);
  assert.equal(first.link.status(first.uid).state, 'not linked');
  assert.ok(ran.includes(`podman volume rm -f ${first.link.name(first.uid)}`), ran.join('\n'));
});

test('Unlink still removes: the only account with its volume, one of several with its folder (#1856)', async () => {
  const one = signedIn(acct(1));
  await del('/api/me/claude', '?account=1&unlink=1', one.uid, one.link);
  assert.equal(one.link.linked(one.uid), null);
  assert.ok(one.ran.includes(`podman volume rm -f ${one.link.name(one.uid)}`));
  const two = signedIn(acct(1), acct(2));
  await del('/api/me/claude', '?account=2&unlink=1', two.uid, two.link);
  assert.equal(existsSync(join(two.home, '.claude-2')), false);
  assert.deepEqual(
    two.link.accounts(two.uid)?.accounts.map((a) => a.n),
    [1],
  );
});

test("Codex's Cancel never signs out, even once the sign-in has finished; Sign out does (#1856)", async () => {
  const { link, uid, ran, home, run } = signedIn(acct(1));
  link.ensure = async () => {};
  const codex = new CodexLink(link, new Containers(run));
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), '{}');
  const r = await del('/api/me/codex', '', uid, link, codex);
  assert.equal(r.body.state, 'linked');
  assert.deepEqual(
    ran.filter((c) => REMOVES.test(c)),
    [],
  );
  await del('/api/me/codex', '?unlink=1', uid, link, codex);
  assert.equal(ran.filter((c) => / codex logout /.test(c)).length, 1);
});

// The API-key overflow account (#2487, Cara 2026-11-29 picked "Overflow when plans run out").
const KEY = 'sk-ant-api03-' + 'k'.repeat(40) + 'WXYZ';
const fullMeters = (uid: number | null, ns: number[]) => {
  for (const n of ns) store.setSetting(accountUsageKey(uid, n), { weekly: { utilization: 0.99, resetsAt: Date.now() + 86_400_000 }, session: null, updatedAt: Date.now() });
};
let apiScheme: { id: number } | null = null;
async function apiTurn(payer: number | null, cost: number, account = API_ACCOUNT) {
  apiScheme ??= store.createProject('API spend', null);
  const t = store.createTicket({ project_id: apiScheme.id, title: 'API turn', permission_mode: 'default', created_by: 'cara' });
  await store.recordTurn(t.id, { session_id: `s-${t.id}`, session_cost_usd: cost, ended_at: Date.now(), payer, account } as Parameters<Store['recordTurn']>[1]);
}
type ApiReply = { status: number; text: string; body: Record<string, unknown> };
async function apiRoute(method: 'PUT' | 'PATCH' | 'DELETE', uid: number, link: ClaudeLink, body?: object): Promise<ApiReply> {
  const route = peopleRoutes.find((r) => r.path === '/api/me/claude/api')!;
  const out: ApiReply = { status: 0, text: '', body: {} };
  const res = { destroyed: false, headersSent: false, setHeader: () => {}, writeHead: (s: number) => void (out.status = s), end: (b: Buffer | string) => void ((out.text = String(b)), (out.body = JSON.parse(String(b)))) };
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, headers: { 'content-type': 'application/json' } });
  const app = { claude: link, runner: { usageOf: () => null } };
  await callRoute(route, { req, res, app, session: { uid }, url: new URL('http://x/api/me/claude/api'), params: {} });
  return out;
}

test('the API account takes a turn only once every plan is full, with its key in that turn alone and a folder no plan signed in to (#2487)', async () => {
  const { link, uid } = linkedPerson([acct(1), acct(2)]);
  const added = await apiRoute('PUT', uid, link, { key: KEY, cap: 50 });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.api, { last4: 'WXYZ', cap_usd: 50, spent_usd: 0, failed: false, ready: true });
  // Room on a plan: a plan turn, with no API key in its env.
  const plan = link.place(uid, undefined, false, undefined, true);
  assert.ok(plan && !plan.host);
  assert.equal(plan.account, 1);
  assert.equal(plan.env.ANTHROPIC_API_KEY, undefined);
  fullMeters(uid, [1, 2]);
  const api = link.place(uid, undefined, false, undefined, true);
  assert.ok(api && !api.host);
  assert.equal(api.account, API_ACCOUNT);
  assert.equal(api.env.ANTHROPIC_API_KEY, KEY);
  assert.match(api.env.CLAUDE_CONFIG_DIR, /\/\.claude-api$/);
  assert.match(api.configDir, /\/\.claude-api$/);
  // Only a minion's or Taskmaster's turn (access.turnPlace) overflows: an app turn or a review's stays on a plan, as today.
  const app = link.place(uid);
  assert.equal(app?.account, 1);
  assert.equal(app && !app.host ? app.env.ANTHROPIC_API_KEY : 'host', undefined);
  // A machine's pick (only) never gets the key.
  assert.notEqual(link.place(uid, undefined, false, [1, 2], true)?.account, API_ACCOUNT);
  assert.equal(link.status(uid).inUse, API_ACCOUNT);
  assert.equal(link.status(uid).why, 'api');
});

test("the server login's API turn runs on the host with only its key and its own folder (#2487)", () => {
  const user = store.createUser({ name: 'HostApi', login: `hostapi${++n}`, server_login: true });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(root, 'data'), join(bin, 'claude'), new Containers(fakeRun), `citadel-claude-ha${n}-`);
  link.setApiKey(user.id, KEY, undefined);
  assert.equal(link.apiView(user.id)?.cap_usd, 200, 'the default cap: the $200 credit');
  assert.deepEqual(link.place(user.id, undefined, false, undefined, true), { host: true }, 'room on the plan');
  fullMeters(null, [1]);
  const p = link.place(user.id, undefined, false, undefined, true);
  const dir = join(root, 'data', 'claude-accounts', String(user.id), String(API_ACCOUNT));
  assert.deepEqual(p, { host: true, account: API_ACCOUNT, configDir: dir, env: { CLAUDE_CONFIG_DIR: dir, ANTHROPIC_API_KEY: KEY } });
  assert.equal(existsSync(join(dir, '.credentials.json')), false, 'no plan sign-in in its folder');
  store.deleteSetting(accountUsageKey(null, 1));
});

test('API spend at its cap starts no API turn; the 80% and 100% marks are told once each; a raised cap lets it go on (#2487)', async () => {
  const { link, uid } = linkedPerson([acct(1)]);
  link.setApiKey(uid, KEY, 10);
  fullMeters(uid, [1]);
  await apiTurn(uid, 7);
  await apiTurn(uid, 50, 1); // a plan turn's cost never counts toward the cap
  assert.equal(link.apiView(uid)?.spent_usd, 7);
  assert.equal(link.apiSpendMark(uid), null, 'under 80%');
  await apiTurn(uid, 1.5);
  assert.match(link.apiSpendMark(uid) ?? '', /\$8\.50 of its \$10\.00 cap \(80%\)/);
  assert.equal(link.apiSpendMark(uid), null, 'once');
  assert.equal(link.place(uid, undefined, false, undefined, true)?.account, API_ACCOUNT);
  await apiTurn(uid, 2);
  assert.match(link.apiSpendMark(uid) ?? '', /reached its cap: \$10\.50 of \$10\.00/);
  assert.equal(link.apiView(uid)?.ready, false);
  const waits = link.place(uid, undefined, false, undefined, true);
  assert.equal(waits?.account, 1, 'at the cap the turn goes where it went before: the full plan, which waits out its limit');
  assert.equal(waits && !waits.host ? waits.env.ANTHROPIC_API_KEY : 'host', undefined);
  link.setApiCap(uid, 20);
  assert.equal(link.place(uid, undefined, false, undefined, true)?.account, API_ACCOUNT, 'a raised cap');
  assert.equal(link.apiSpendMark(uid), null);
  link.setApiKey(uid, KEY, undefined);
  assert.deepEqual([link.apiView(uid)?.spent_usd, link.apiView(uid)?.cap_usd, link.apiSpendMark(uid)], [10.5, 20, null], 'the same key added again keeps its spend, cap and marks');
  link.setApiKey(uid, KEY.replace('WXYZ', 'ABCD'), 10);
  assert.equal(link.apiView(uid)?.spent_usd, 0, 'a new key counts afresh');
});

test('API turns running or starting hold room under the cap, so turns that start together stop short of it (#2487)', async () => {
  const { link, uid } = linkedPerson([acct(1)]);
  link.setApiKey(uid, KEY, 10);
  fullMeters(uid, [1]);
  await apiTurn(uid, 4);
  const on = () => link.place(uid, undefined, false, undefined, true, true)?.account;
  for (let i = 0; i < 5; i++) link.place(uid, undefined, false, undefined, true); // looks, not starts: they hold nothing
  link.apiRunning = () => 1;
  assert.equal(API_TURN_HOLD_USD, 3);
  assert.equal(on(), API_ACCOUNT, '$4 spent and $3 held by the one running: under $10');
  assert.equal(on(), 1, 'a second at once: $4 + $3 running + $3 starting reaches the cap');
  link.apiRunning = () => 0;
  assert.equal(on(), API_ACCOUNT, 'the one running ended: $4 + $3 starting');
  assert.equal(link.apiView(uid)?.ready, true, 'Settings still shows the key ready: only a new turn waits');
});

test("an API limit rests the key until it lifts; a refused key stops it; a plan's limit moves turns onto it (#2487)", () => {
  const { link, uid } = linkedPerson([acct(1, { email: 'one@x' })]);
  link.setApiKey(uid, KEY, 10);
  assert.deepEqual(link.limitedView(uid, 1, Date.now() + 60_000)?.next, { n: API_ACCOUNT, label: 'your API key …WXYZ' });
  assert.equal(link.limitedView(uid, API_ACCOUNT, Date.now() + 60_000)?.next, null, "the API's own limit: nothing left");
  assert.equal(link.apiView(uid)?.ready, false);
  link.cleared(uid, API_ACCOUNT);
  assert.equal(link.apiView(uid)?.ready, true);
  link.expire(uid, API_ACCOUNT);
  assert.equal(link.apiView(uid)?.failed, true);
  assert.equal(link.accounts(uid)?.accounts[0].expired, undefined, "the plan's sign-in is untouched");
  assert.notEqual(link.place(uid, undefined, false, undefined, true)?.account, API_ACCOUNT);
});

test("app chats' and reviews' turns on the key hold room while they run, count toward its spend and marks, and stop at its cap (#2489)", () => {
  const { link, uid } = linkedPerson([acct(1)]);
  link.setApiKey(uid, KEY, 10);
  fullMeters(uid, [1]);
  const marks: [number, number | null, string][] = [];
  link.onApiMark = (who, projectId, text) => void marks.push([who, projectId, text]);
  const on = () => link.place(uid, undefined, false, undefined, true)?.account;
  // Each running one holds $3: three ($9) leave room under $10, a fourth would reach it.
  const ends = [link.apiTurn(uid), link.apiTurn(uid), link.apiTurn(uid)];
  assert.equal(on(), API_ACCOUNT);
  ends.push(link.apiTurn(uid));
  assert.equal(on(), 1, 'four held: no room');
  ends[3]();
  ends[3](); // ending twice frees one hold, not two
  assert.equal(on(), API_ACCOUNT);
  for (const end of ends) end();
  // What they cost counts as a minion's API turn's does: in the meter, the marks and the cap.
  link.keepApiSpend(uid, Number.NaN, 'app', 4);
  link.keepApiSpend(uid, -1, 'app', 4);
  assert.equal(link.apiView(uid)?.spent_usd, 0, 'no cost, or a nonsense one, counts nothing');
  link.keepApiSpend(uid, 8.5, 'app', 4);
  assert.equal(link.apiView(uid)?.spent_usd, 8.5);
  assert.deepEqual(
    marks.map(([w, p]) => [w, p]),
    [[uid, 4]],
  );
  assert.match(marks[0][2], /\$8\.50 of its \$10\.00 cap \(80%\)/);
  link.keepApiSpend(uid, 2, 'review', 7);
  assert.equal(marks.length, 2);
  assert.match(marks[1][2], /reached its cap: \$10\.50 of \$10\.00/);
  assert.equal(link.apiView(uid)?.ready, false);
  assert.equal(on(), 1, 'at the cap, none starts on the key');
  // An app turn's session can sit in the API account's folder: the transcript carry-over (#785) looks there too.
  assert.ok(link.configDirs(uid).some((d) => d.endsWith('/.claude-api')));
  link.removeApiKey(uid);
  assert.ok(!link.configDirs(uid).some((d) => d.endsWith('/.claude-api')));
});

test('the API key never comes back out: not in a reply, the status, the usage view, or the database in plain text (#2487)', async () => {
  const { link, uid } = linkedPerson([acct(1)]);
  for (const r of [await apiRoute('PUT', uid, link, { key: KEY }), await apiRoute('PATCH', uid, link, { cap: 30 })]) {
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(KEY) && !r.text.includes(KEY.slice(10, 40)), r.text);
  }
  assert.ok(!JSON.stringify(link.status(uid)).includes(KEY));
  assert.ok(!JSON.stringify(link.accountList(uid)).includes(KEY));
  for (const f of ['test.db', 'test.db-wal']) if (existsSync(join(root, f))) assert.ok(!readFileSync(join(root, f)).includes(Buffer.from(KEY.slice(10, 40))), `sealed in the database (${f})`);
  assert.ok(existsSync(join(root, 'test.db-wal')) || existsSync(join(root, 'test.db')));
  const bad = await apiRoute('PUT', uid, link, { key: 'sk-ant-oat01-' + 'x'.repeat(40) }).catch((e: Error) => e);
  assert.match(String((bad as Error).message), /plan sign-in token/);
  assert.equal((await apiRoute('DELETE', uid, link)).body.api, undefined);
  assert.equal(link.apiView(uid), null);
  assert.equal(pickAccount({ accounts: [{ n: 1 }], meter: () => null, nextUp: 1, now: 0 })?.n, 1);
});

test("a Claude turn waits at its own person's ceiling only: the same usage under another person's numbers starts (#2597)", () => {
  const H = 3600_000;
  const meter = (utilization: number, resetsIn: number) => ({ weekly: { utilization, resetsAt: Date.now() + resetsIn, status: 'allowed' }, session: null, updatedAt: Date.now() });
  const people = [linkedPerson([acct(1), acct(2)]), linkedPerson([acct(1), acct(2)])];
  for (const { uid } of people) {
    store.setSetting(accountUsageKey(uid, 1), meter(0.85, 30 * H));
    store.setSetting(accountUsageKey(uid, 2), meter(0.82, 10 * H));
  }
  const [cara, josh] = people;
  setAiUse(store, cara.uid, { ai: 'claude', week: 80 });
  setAiUse(store, josh.uid, { ai: 'claude', week: 90 });
  const until = cara.link.ceilingWait(cara.uid);
  assert.ok(until && Math.abs(until - (Date.now() + 10 * H)) < 60_000, 'waits for the first week to reset');
  assert.equal(josh.link.ceilingWait(josh.uid), null, "Josh's 90% leaves both accounts room");
  setAiUse(store, cara.uid, { ai: 'claude', week: null });
  assert.equal(cara.link.ceilingWait(cara.uid), null, "back to today's 97%");
  // A real limit on account 1 doesn't move the turn onto account 2 past her ceiling: it waits (Gemini's review, #2597).
  setAiUse(store, cara.uid, { ai: 'claude', week: 80 });
  assert.equal(cara.link.limitedView(cara.uid, 1, Date.now() + 60_000)?.next, null);
  assert.equal(josh.link.limitedView(josh.uid, 1, Date.now() + 60_000)?.next?.n, 2, 'under his own ceiling, it moves');
  // Nor does a sign-in that dies (#2791).
  assert.deepEqual(cara.link.expire(cara.uid, 1), { next: null, pastCeiling: true, fix: 'link it again in Settings → Your account → Claude' });
  assert.deepEqual([josh.link.expire(josh.uid, 1).next?.n, josh.link.expire(josh.uid, 2)], [2, { next: null, pastCeiling: false, fix: 'link it again in Settings → Your account → Claude' }]);
});
