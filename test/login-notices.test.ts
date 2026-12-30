// Telling a person their Claude sign-in expired or runs out soon, once, and taking it back when they sign in (#3020).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { ClaudeLink, SIGN_IN_SOON_MS, type ClaudeAccount } from '../src/claude-link.ts';
import { postCard } from '../src/ci-armed.ts';
import { Containers } from '../src/containers.ts';
import { Credentials } from '../src/credentials.ts';
import { Store } from '../src/db.ts';
import { loginNoticeKey, LoginNotices, loginWords, type LoginTrouble } from '../src/login-notices.ts';
import { notificationFor, type PushTrigger } from '../src/push.ts';

const root = mkdtempSync(join(tmpdir(), 'login-notices-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
// The server's own login lives in this folder, never the real one.
const own = join(root, 'claude');
mkdirSync(own);
process.env.CLAUDE_CONFIG_DIR = own;
/** A `claude` whose `auth status` answers what its config folder's status.json holds. */
const claude = join(root, 'claude-bin');
writeFileSync(claude, '#!/bin/sh\ncat "$CLAUDE_CONFIG_DIR/status.json"\n', { mode: 0o755 });

// A store per test: the server's own folder is one, so another test's person would be watched on it too.
let store: Store;
let notices: LoginNotices;
let stores = 0;
const DAY = 86_400_000;
let posted: { chat: number; to: string; notice: string; id: string }[] = [];
let settled: string[] = [];
let pushed: { name: string; title: string; body: string }[] = [];
beforeEach(() => {
  store = new Store(join(root, `test-${++stores}.db`));
  notices = new LoginNotices({
    store,
    post: (chat, to, notice) => {
      const id = `card${posted.length + 1}`;
      posted.push({ chat: chat.id, to, notice, id });
      return id;
    },
    settle: (_chat, card) => void settled.push(card),
    push: (name, title, body) => void pushed.push({ name, title, body }),
  });
  posted = [];
  settled = [];
  pushed = [];
});

let people = 0;
/** A person with a scheme, and its Taskmaster chat unless `chat` is false. */
function person(chat = true) {
  const user = store.createUser({ name: `Pat ${++people}`, login: `pat${people}`, server_login: true });
  const project = store.createProject(`Scheme ${people}`, null, user.id);
  store.addMember(project.id, user.id);
  if (chat) store.createTicket({ project_id: project.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Taskmaster' });
  return { user, project };
}
const trouble = (uid: number, more: Partial<LoginTrouble> = {}): LoginTrouble => ({ uid, n: 1, machine: null, label: 'account 1', computer: 'perigee', command: { shell: 'fish', line: 'claude auth login' }, covered: true, ...more });

test('an expiry is told once, however many turns meet it, and anew after a sign-in', () => {
  const { user } = person();
  notices.tell(trouble(user.id));
  notices.tell(trouble(user.id));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].to, user.name);
  assert.match(posted[0].notice, /^Claude sign-in expired: Account 1 on perigee\. Your turns carry on with another account\. .*in a terminal on perigee as \S+:\n```fish\nclaude auth login\n```$/);
  assert.deepEqual(pushed, [], 'the card pings their devices itself');
  notices.clear(trouble(user.id));
  assert.deepEqual(settled, ['card1']);
  assert.equal(store.getSetting(loginNoticeKey(trouble(user.id))), null);
  notices.tell(trouble(user.id));
  assert.equal(posted.length, 2);
});

test('a warning ahead gives way to the expiry, and never the other way round', () => {
  const { user } = person();
  const ahead = trouble(user.id, { endsAt: Date.parse('2026-12-31T02:23:00Z') });
  notices.tell(ahead);
  assert.match(posted[0].notice, /^Claude sign-in runs out Dec 30, 6:23 PM PST: Account 1 on perigee\. After that your turns use your other accounts\./);
  notices.tell(trouble(user.id));
  assert.deepEqual([posted.length, settled], [2, ['card1']]);
  notices.tell(ahead);
  assert.equal(posted.length, 2);
});

test('a person with no Taskmaster chat still gets the ping', () => {
  const { user } = person(false);
  notices.tell(trouble(user.id));
  assert.equal(posted.length, 0);
  assert.deepEqual(pushed, [{ name: user.name, title: 'A Claude sign-in expired', body: pushed[0].body }]);
  assert.match(pushed[0].body, /Account 1 on perigee\..* as \S+: claude auth login$/);
});

test('one account expired on two computers is two notices, each naming its computer', () => {
  const { user } = person();
  notices.tell(trouble(user.id));
  notices.tell(trouble(user.id, { machine: { id: 4, name: 'Laptop' }, computer: 'Laptop' }));
  assert.deepEqual(
    posted.map((p) => /Account 1 on (\w+)/.exec(p.notice)![1]),
    ['perigee', 'Laptop'],
  );
  notices.clear(trouble(user.id, { machine: { id: 4, name: 'Laptop' } }));
  assert.deepEqual(settled, ['card2'], "the server's stays");
});

test('the words say what stops with no other account, and where an account linked in Citadel signs in', () => {
  const w = loginWords(trouble(1, { n: 2, label: 'two@example.com', command: null, covered: false }));
  assert.match(loginWords(trouble(1, { elsewhere: true })), /Your turns carry on where a sign-in still works\./, 'on a computer of theirs (#3073)');
  assert.equal(w, 'Claude sign-in expired: Account 2 (two@example.com) on perigee. No other account of yours can take over, so your turns stop until you sign in. To sign in again: Settings → Your account → Claude.');
});

test('the card reads its account, computer and page from the words (#3106)', async () => {
  const { readSignIn } = await import('../public/signin-card.js');
  const pc = { id: 4, name: 'cara-desktop' };
  for (const covered of [true, false]) {
    for (const endsAt of [undefined, Date.UTC(2026, 11, 30, 20)]) {
      const at = { n: 2, label: 'two@example.com', command: null, covered, endsAt };
      assert.deepEqual(readSignIn(loginWords(trouble(1, { ...at, machine: pc, computer: pc.name }))), { n: 2, computer: pc.name });
      assert.deepEqual(readSignIn(loginWords(trouble(1, at))), { n: 2, computer: null });
      assert.deepEqual(readSignIn(loginWords(trouble(1, { covered, endsAt }))), { n: 1, computer: null }, 'a command stays in the words');
    }
  }
  // Word for word, the card that was open on 2026-12-29.
  assert.deepEqual(readSignIn('Claude sign-in expired: Account 2 (two@example.com) on cara-desktop. Your turns carry on where a sign-in still works. To sign in again: its row on the Machines page.'), { n: 2, computer: 'cara-desktop' });
  assert.equal(readSignIn('Your build is ready on cara-desktop.'), null);
});

/** The server login's person with these accounts, through the real ClaudeLink. */
function linked(accounts: Partial<ClaudeAccount>[]) {
  const { user, project } = person();
  store.setSetting(`claude_accounts:${user.id}`, { accounts: accounts.map((a) => ({ linkedAt: 1, ...a })), inUse: 1 });
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), join(root, 'data'), claude, new Containers(async () => ({ code: 0, stdout: '', stderr: '' })), `citadel-claude-ln${people}-`);
  link.notices = notices;
  const uid = user.id;
  /** What `claude auth status` says for account `n`, and when its sign-in file was last written. */
  const signIn = (n: number, at: number, endsAt: number, loggedIn = true) => {
    const dir = link.configDir(uid, n)!;
    assert.ok(dir.startsWith(root), dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.credentials.json'), '');
    utimesSync(join(dir, '.credentials.json'), new Date(at), new Date(at));
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ loggedIn, loginExpiresAt: new Date(endsAt).toISOString() }));
  };
  const at = (n: number) => link.accounts(uid)!.accounts.find((a) => a.n === n)!;
  return { link, uid, project, signIn, at };
}

test("the server login's expired account is told with its command and is out of the pick, on this server only", () => {
  const { link, uid, project } = linked([{ n: 1 }, { n: 2 }]);
  const lost = link.expire(uid, 1, { since: 5000, project: project.id });
  assert.equal(lost.next?.n, 2);
  assert.match(lost.fix, /^sign in again by running `CLAUDE_CONFIG_DIR='.+' claude auth login` in a terminal on /);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].chat, store.coordinatorFor(project.id, uid)!.id);
  assert.match(posted[0].notice, new RegExp(`Account 1 .*on ${hostname()}\\. Your turns carry on with another account`));
  assert.equal(link.place(uid)?.account, 2);
  assert.equal(link.status(uid).signIn?.computer, hostname());
  // A connected computer holds a sign-in of its own for account 1.
  const there = link.accountsThere(uid, [{ n: 1, org: null }]);
  assert.deepEqual([there.usable, there.ready], [[1], true]);
});

test('a sign-in made on the server since the failed turn clears the mark and the card by itself; an older or dead one does not', async () => {
  const { link, uid, signIn, at } = linked([{ n: 1 }, { n: 2 }]);
  const now = Date.now();
  const failed = now - 60_000;
  signIn(2, now, now + 30 * DAY);
  signIn(1, failed - 1000, now + 30 * DAY);
  link.expire(uid, 1, { since: failed });
  await link.watchSignIns(now);
  assert.ok(at(1).expired, 'its file is older than the failed turn');
  signIn(1, failed + 1000, now - 1000);
  await link.watchSignIns(now);
  assert.ok(at(1).expired, 'rewritten, but the sign-in is past its end');
  signIn(1, failed + 1000, now + 30 * DAY, false);
  await link.watchSignIns(now);
  assert.ok(at(1).expired, 'signed out');
  assert.deepEqual(settled, []);
  signIn(1, failed + 1000, now + 30 * DAY);
  await link.watchSignIns(now);
  assert.equal(at(1).expired, undefined);
  assert.deepEqual(settled, ['card1']);
});

test('a sign-in about to run out is told ahead once, and signing in early takes that back', async () => {
  const { link, uid, signIn, at } = linked([{ n: 1 }]);
  const now = Date.now();
  signIn(1, now, now + SIGN_IN_SOON_MS + 60_000);
  await link.watchSignIns(now);
  assert.equal(posted.length, 0, 'more than three days off');
  signIn(1, now, now + 2 * DAY);
  await link.watchSignIns(now + 6 * 3600_000);
  await link.watchSignIns(now + 7 * 3600_000);
  assert.equal(posted.length, 1);
  assert.match(posted[0].notice, /^Claude sign-in runs out .* After that your turns stop\./);
  assert.equal(at(1).expired, undefined, 'it still works');
  await link.watchSignIns(now + 2 * DAY + 60_000);
  assert.deepEqual([posted.length, settled], [1, []], 'its end passing with no new sign-in takes nothing back');
  signIn(1, now, now + 30 * DAY);
  await link.watchSignIns(now + 2 * DAY + 11 * 60_000);
  assert.deepEqual(settled, ['card1']);
  assert.equal(at(1).endsAt, Date.parse(new Date(now + 30 * DAY).toISOString()));
});

test("a computer's notification opens its sign-in there, with a Taskmaster chat or without one (#3037)", () => {
  const computer = { id: 7, name: 'caras-laptop' };
  for (const chat of [true, false]) {
    const { user, project } = person(chat);
    const urls: (string | undefined)[] = [];
    const told = new LoginNotices({ store, post: (_c, _to, _n, url) => (urls.push(url), 'card'), settle: () => {}, push: (_n, _t, _b, url) => void urls.push(url) });
    told.tell(trouble(user.id, { machine: computer, computer: computer.name, command: null }));
    assert.deepEqual(urls, [`/c/#/p/${project.id}/machines/caras-laptop/signin/1`], chat ? 'card' : 'push');
    // The server's own sign-in has no row to open.
    urls.length = 0;
    told.tell(trouble(user.id, { n: 2 }));
    assert.deepEqual(urls, [undefined]);
  }
});

test("the card's own notification carries the link to the sign-in (#3037)", () => {
  const { user, project } = person();
  const chat = store.coordinatorFor(project.id, user.id) ?? store.ownTaskmaster(user.id)!;
  let trigger: PushTrigger | undefined;
  const app = { runner: { emit: () => ({ id: 3 }), broadcastTicket: () => {} }, notify: (_id: number, t: PushTrigger) => void (trigger = t) };
  postCard(app as never, chat, { questions: [], to: user.name, notice: 'Claude sign-in expired', url: '/c/#/p/1/machines/box/signin' });
  assert.equal(notificationFor(chat, trigger!)?.url, '/c/#/p/1/machines/box/signin');
});
