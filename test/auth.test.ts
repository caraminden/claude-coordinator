import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Auth, looksLikeUrl, type Nonces } from '../src/auth.ts';
import { Store, type User } from '../src/db.ts';
import type { IncomingMessage } from 'node:http';
import { fake } from './typed.ts';

test('a site address is not a name', () => {
  assert.ok(looksLikeUrl('https//cara.apps.webplatformisbestplatf'));
  assert.ok(looksLikeUrl('https://cara.apps.webplatformisbestplatform.net'));
  assert.ok(looksLikeUrl('cara.apps.example.net/'));
  assert.ok(!looksLikeUrl('Josh'));
  assert.ok(!looksLikeUrl('J.R. Smith'));
});

test('a session cookie naming a site address no longer signs in', () => {
  const auth = new Auth('a-password-long-enough', 'x'.repeat(32));
  const cookie = (name: string) => fake<IncomingMessage>({ headers: { cookie: auth.issueCookie({ id: 1, name }, false).split(';')[0] } });
  assert.equal(auth.session(cookie('Josh'))?.name, 'Josh');
  assert.equal(auth.session(cookie('https//cara.apps.webplatformisbestplatf')), null);
});

test('a side question reuses the running turn token, a later turn still retires it', () => {
  const kept = new Map<number, Nonces>();
  const auth = new Auth('a-password-long-enough', 'x'.repeat(32), {
    get: (id) => ({ ...(kept.get(id) ?? { current: null, previous: null }), closed: false }),
    set: (id, nonces) => void kept.set(id, nonces),
  });
  const as = (token: string) => auth.session(fake<IncomingMessage>({ method: 'GET', url: '/api/tickets/7', headers: { authorization: `Bearer ${token}` } }))?.agent;
  const turn = auth.turnToken(7);
  const side = auth.sideToken(7);
  assert.equal(side, turn);
  assert.equal(as(turn), 7, 'the turn it asks about stays logged in');
  const next = auth.turnToken(7);
  assert.equal(as(turn), undefined);
  assert.equal(as(next), 7);
  assert.equal(as(auth.sideToken(7)), 7);
});

test('an agent token lives for its turn: the next turn or closing the minion kills it', () => {
  const kept = new Map<number, Nonces>();
  const closed = new Set<number>();
  const gone = new Set<number>();
  const auth = new Auth('a-password-long-enough', 'x'.repeat(32), {
    get: (id) => (gone.has(id) ? null : { ...(kept.get(id) ?? { current: null, previous: null }), closed: closed.has(id) }),
    set: (id, nonces) => void kept.set(id, nonces),
  });
  const as = (token: string, method = 'GET', url = '/api/tickets/7') => auth.session(fake<IncomingMessage>({ method, url, headers: { authorization: `Bearer ${token}` } }))?.agent;
  const report = (token: string) => as(token, 'POST', '/api/tickets/7/deploy');

  // The old kind of token works until the minion's first turn token, then never again.
  const old = auth.agentToken(7);
  assert.equal(as(old), 7);
  const first = auth.turnToken(7);
  assert.equal(as(first), 7);
  assert.equal(as(old), undefined);
  assert.equal(report(old), undefined);

  // A new turn kills the last one's token, except for its deploy report.
  const second = auth.turnToken(7);
  assert.notEqual(second, first);
  assert.equal(as(second), 7);
  assert.equal(as(first), undefined);
  assert.equal(as(first, 'POST', '/api/tickets/7/questions'), undefined);
  assert.equal(as(first, 'POST', '/api/tickets/8/deploy'), undefined);
  assert.equal(report(first), 7);
  auth.turnToken(7);
  assert.equal(report(first), undefined);

  // A forged nonce, or a real one under another minion's number, doesn't sign in.
  const [, nonce, sig] = auth.turnToken(7).split('.');
  assert.equal(as(`7.${nonce.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))}.${sig}`), undefined);
  assert.equal(as(`8.${nonce}.${sig}`), undefined);

  // A dismissed minion's token only posts the deploy report it may still be waiting on; a deleted one's is dead.
  const last = auth.turnToken(7);
  closed.add(7);
  assert.equal(as(last), undefined);
  assert.equal(report(last), 7);
  kept.delete(7);
  gone.add(7);
  assert.equal(report(last), undefined);
});

test("a session over 7 days old is renewed on use; a newer one, a disabled person's, an agent's or a preview's is not", (t) => {
  const DAY = 86400_000;
  const people = new Map<number, User>([
    [1, fake<User>({ id: 1, name: 'Cara', disabled_at: null })],
    [2, fake<User>({ id: 2, name: 'Olive', disabled_at: Date.now() })],
  ]);
  const users = fake<Store>({ getUser: (id: number) => people.get(id), findUser: () => undefined, isAdmin: (u) => !!u?.admin && !u.disabled_at });
  const auth = new Auth('a-password-long-enough', 'x'.repeat(32), undefined, users);
  const now = Date.now();
  /** A request carrying a cookie issued `days` ago. */
  const aged = (a: Auth, id: number, days: number) => {
    const clock = t.mock.method(Date, 'now', () => now - days * DAY);
    const cookie = a.issueCookie({ id, name: people.get(id)!.name }, false).split(';')[0];
    clock.mock.restore();
    return fake<IncomingMessage>({ headers: { cookie } });
  };
  const renewed = auth.renewal(auth.session(aged(auth, 1, 8)), true);
  assert.match(renewed ?? '', /^cc_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=15552000; Secure$/);
  const fresh = auth.session(fake<IncomingMessage>({ headers: { cookie: renewed!.split(';')[0] } }))!;
  assert.equal(fresh.uid, 1);
  assert.ok(fresh.exp > now + 179 * DAY, 'the new cookie runs a full 180 days from now');
  assert.equal(auth.renewal(fresh, true), null, 'and is not renewed again on the next request');

  assert.equal(auth.renewal(auth.session(aged(auth, 1, 1)), false), null, 'a day-old session is left alone');
  assert.equal(auth.session(aged(auth, 1, 179))?.uid, 1, 'a session unused for 179 days still signs in');
  assert.equal(auth.session(aged(auth, 1, 181)), null, 'and one unused for 181 days does not');
  // A cookie issued under the old 30-day rule, 2 days ago: renewed on its next request.
  const payload = Buffer.from(JSON.stringify({ name: 'Cara', uid: 1, exp: now + 28 * DAY })).toString('base64url');
  const legacy = fake<IncomingMessage>({ headers: { cookie: `cc_session=${payload}.${createHmac('sha256', 'x'.repeat(32)).update(payload).digest('base64url')}` } });
  assert.equal(auth.session(legacy)?.uid, 1);
  assert.match(auth.renewal(auth.session(legacy), false) ?? '', /Max-Age=15552000$/, 'a 30-day cookie moves to 180 days on its next request');
  assert.equal(auth.session(aged(auth, 2, 8)), null, 'a disabled person is signed out');
  assert.equal(auth.renewal(auth.session(aged(auth, 2, 8)), false), null, 'and gets no fresh cookie');
  assert.equal(auth.renewal({ name: 'Taskmaster', exp: Infinity, agent: 7 }, false), null);
  const preview = new Auth('a-password-long-enough', 'x'.repeat(32));
  assert.equal(preview.renewal(preview.session(aged(preview, 1, 8)), false), null, 'without the people table nobody is renewed');
});

test("a removed person's id is never handed to the next person, so their old cookie signs no one in (#468 S05-1)", () => {
  const root = mkdtempSync(join(tmpdir(), 'auth-ids-'));
  try {
    const store = new Store(join(root, 'coordinator.db'));
    const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
    const bob = store.createUser({ name: 'Bob', login: 'bob' });
    const auth = new Auth('a-password-long-enough', 'x'.repeat(32), undefined, store);
    const request = fake<IncomingMessage>({ headers: { cookie: auth.issueCookie(bob, false).split(';')[0] } });
    assert.equal(auth.session(request)?.name, 'Bob');
    store.deleteUser(bob.id, cara.id);
    assert.equal(auth.session(request), null);
    const carol = store.createUser({ name: 'Carol', login: 'carol', admin: true });
    assert.notEqual(carol.id, bob.id);
    assert.equal(auth.session(request), null, "Bob's cookie must not sign in as Carol");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a contraption host's sign-in token works once, for its app only, for a minute (#709)", () => {
  const auth = new Auth('a-password-long-enough', 'x'.repeat(32));
  const now = Date.now();
  const t = auth.appToken('mandate', 7, now);
  assert.equal(auth.redeemAppToken(t, 'peek', now), null, 'another app');
  assert.equal(auth.redeemAppToken(t, 'mandate', now + 61_000), null, 'stale');
  assert.equal(auth.redeemAppToken(t, 'mandate', now), 7);
  assert.equal(auth.redeemAppToken(t, 'mandate', now), null, 'spent');
  assert.equal(
    auth.redeemAppToken(
      auth.appToken('mandate', 7, now).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')),
      'mandate',
      now,
    ),
    null,
    'forged',
  );
  // Another server secret's token, or a cookie passed off as a token, is refused.
  assert.equal(new Auth('a-password-long-enough', 'y'.repeat(32)).redeemAppToken(auth.appToken('mandate', 7, now), 'mandate', now), null);
  assert.equal(auth.redeemAppToken(auth.issueAppCookie('mandate', { id: 7 }, false).split(';')[0].slice('cc_app='.length), 'mandate', now), null);
});

test("a contraption host's cookie signs its person in on that app only, and is never a Citadel session (#709)", () => {
  const people = new Map<number, { id: number; name: string; disabled_at?: unknown }>([[7, { id: 7, name: 'Josh' }]]);
  const users = fake<Store>({ getUser: (id: number) => people.get(id) as User | undefined, findUser: () => undefined, isAdmin: () => false });
  const auth = new Auth('a-password-long-enough', 'x'.repeat(32), undefined, users);
  const secure = auth.issueAppCookie('mandate', { id: 7 }, true);
  assert.match(secure, /^cc_app=[^;]+; Path=\/; HttpOnly; Max-Age=15552000; SameSite=None; Secure; Partitioned$/);
  assert.match(auth.issueAppCookie('mandate', { id: 7 }, false), /; SameSite=Lax$/);
  const req = (cookie: string) => fake<IncomingMessage>({ headers: { cookie } });
  const jar = secure.split(';')[0];
  assert.equal(auth.appSession(req(jar), 'mandate')?.name, 'Josh');
  assert.equal(auth.appSession(req(jar), 'peek'), null, 'another app');
  assert.equal(auth.session(req(jar.replace('cc_app=', 'cc_session='))), null, 'not a Citadel session');
  assert.equal(auth.appSession(req(auth.issueCookie({ id: 7, name: 'Josh' }, false).split(';')[0].replace('cc_session=', 'cc_app=')), 'mandate'), null, 'nor the other way');
  assert.equal(auth.appRenewal('mandate', auth.appSession(req(jar), 'mandate'), true), null, 'a new one is left alone');
  // A sibling host's page can set a same-named cookie for the whole domain, sent first: the real one still counts.
  const citadel = auth.issueCookie({ id: 7, name: 'Josh' }, false).split(';')[0];
  assert.equal(auth.session(req(`cc_session=junk.sig; ${citadel}`))?.name, 'Josh');
  assert.equal(auth.appSession(req(`cc_app=junk; ${jar}`), 'mandate')?.name, 'Josh');
  people.set(7, { id: 7, name: 'Josh', disabled_at: 'now' });
  assert.equal(auth.appSession(req(jar), 'mandate'), null, 'disabled');
});

/** A real people table in a scratch folder, for the sign-in, invite and cookie checks below. */
function withStore(body: (store: Store, auth: Auth) => void | Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'auth-checks-'));
    try {
      const store = new Store(join(root, 'coordinator.db'));
      await body(store, new Auth('a-password-long-enough', 'x'.repeat(32), undefined, store));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test(
  "a cookie follows its person's id, not their name: a new person with a removed person's name isn't signed in",
  withStore((store, auth) => {
    const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
    const bob = store.createUser({ name: 'Bob', login: 'bob' });
    const request = fake<IncomingMessage>({ headers: { cookie: auth.issueCookie(bob, false).split(';')[0] } });
    assert.equal(auth.session(request)?.uid, bob.id);
    store.deleteUser(bob.id, cara.id);
    store.createUser({ name: 'Bob', login: 'bob2' });
    assert.equal(auth.session(request), null);
  }),
);

test(
  'an invite link works for a week, not a second, and not for a disabled person',
  withStore((store, auth) => {
    const bob = store.createUser({ name: 'Bob', login: 'bob' });
    const token = auth.newInvite(bob.id);
    const now = Date.now();
    assert.ok(store.getUser(bob.id)!.invite_expires! > now + 6.9 * 86400_000, 'the expiry is about 7 days out');
    const real = Date.now;
    try {
      Date.now = () => now + 3600_000;
      assert.equal(auth.inviteUser('c1', token)?.id, bob.id, 'still good an hour on');
      Date.now = () => now + 8 * 86400_000;
      assert.equal(auth.inviteUser('c2', token), null, 'expired after 8 days');
    } finally {
      Date.now = real;
    }
    store.updateUser(bob.id, { disabled_at: Date.now() });
    assert.equal(auth.inviteUser('c3', token), null, "a disabled person's link is refused");
  }),
);

test(
  'a login with a trailing space (a phone autocomplete) still signs in, and a wrong password does not',
  withStore(async (store, auth) => {
    const { hashPassword } = await import('../src/auth.ts');
    const bob = store.createUser({ name: 'Bob', login: 'bob' });
    store.updateUser(bob.id, { password_hash: await hashPassword('bobs-own-password') });
    assert.equal((await auth.signIn('c1', 'bob ', 'bobs-own-password'))?.id, bob.id);
    assert.equal((await auth.signIn('c1', ' bob', 'bobs-own-password'))?.id, bob.id);
    assert.equal(await auth.signIn('c1', 'bob', 'wrong-password'), null);
  }),
);

test(
  'ten wrong tries lock a client out, and the lock lifts after the failure window',
  withStore(async (store, auth) => {
    const { hashPassword } = await import('../src/auth.ts');
    const bob = store.createUser({ name: 'Bob', login: 'bob' });
    store.updateUser(bob.id, { password_hash: await hashPassword('bobs-own-password') });
    const now = Date.now();
    const real = Date.now;
    try {
      for (let i = 0; i < 9; i++) await auth.signIn('c1', 'bob', 'nope');
      assert.equal(auth.limited('c1'), false, 'nine failures are still allowed');
      await auth.signIn('c1', 'bob', 'nope');
      assert.equal(auth.limited('c1'), true, 'the tenth locks it');
      assert.equal(auth.limited('c2'), false, 'another client is not locked');
      Date.now = () => now + 14 * 60_000;
      assert.equal(auth.limited('c1'), true, 'still locked inside the window');
      Date.now = () => now + 16 * 60_000;
      assert.equal(auth.limited('c1'), false, 'free again after the window');
    } finally {
      Date.now = real;
    }
  }),
);

test('a contraption cookie over 7 days old is renewed on use, so friends stay signed in to apps', () => {
  const DAY = 86400_000;
  const users = fake<Store>({ getUser: (id: number) => fake<User>({ id, name: 'Josh' }), findUser: () => undefined, isAdmin: () => false });
  const auth = new Auth('a-password-long-enough', 'x'.repeat(32), undefined, users);
  const now = Date.now();
  const old = { name: 'Josh', uid: 7, exp: now + (180 - 8) * DAY };
  assert.match(auth.appRenewal('mandate', old, true) ?? '', /^cc_app=[^;]+; Path=\/; HttpOnly; Max-Age=15552000/);
  assert.equal(auth.appRenewal('mandate', { ...old, exp: now + 179 * DAY }, true), null, 'a day-old one is left alone');
  assert.equal(auth.appRenewal('mandate', null, true), null);
});
