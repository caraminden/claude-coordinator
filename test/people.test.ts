// Per-person logins and who sees what: signing in, invites, scheme owners and members, the live stream
// and push filtered by membership, and turns only for people allowed on the server's Claude login.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { adminOwned, lendsRole, mayReceive, messagePerson, messageScope, turnPayer, turnPlace, turnRefusal } from '../src/access.ts';
import { Auth, hashPassword } from '../src/auth.ts';
import { askerKey, Store } from '../src/db.ts';
import { APP_NAME } from '../src/appname.ts';
import { Runner } from '../src/runner.ts';
import { fake } from './typed.ts';
import { bootServer, PASSWORD, until, type Booted, stopTurns } from './helpers.ts';

const root = mkdtempSync(join(tmpdir(), 'people-'));
after(async () => {
  await srv?.stop(); // the server first: its writes into root raced the delete below (ENOTEMPTY in a 10-copy burn-in, #1635)
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});

function world(file = ':memory:') {
  const store = new Store(file === ':memory:' ? file : join(root, file));
  const auth = new Auth(PASSWORD, 'x'.repeat(40), undefined, store);
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true, server_login: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const olive = store.createUser({ name: 'Olive', login: 'olive' });
  store.createProject('Delve', null, cara.id);
  const citadel = store.createProject('Citadel', null, cara.id); // id 2, GLOBAL_OWNER, as on the server
  const games = store.createProject('Games', null, josh.id);
  return { store, auth, cara, josh, olive, citadel, games };
}
const cookie = (auth: Auth, user: { id: number; name: string }) => fake<IncomingMessage>({ headers: { cookie: auth.issueCookie(user, false).split(';')[0] } });

test('people sign in with their own password; the shared one signs in an admin only', async () => {
  const { store, auth, josh } = world();
  store.updateUser(josh.id, { password_hash: await hashPassword('joshs-password') });
  assert.equal((await auth.signIn('ip', 'JOSH', 'joshs-password'))?.name, 'Josh');
  assert.equal(await auth.signIn('ip', 'josh', 'wrong-password'), null);
  // The shared password signs in only an admin, by their own login: never Josh, nor an unknown login.
  assert.equal((await auth.signIn('ip', 'josh', PASSWORD))?.name, undefined);
  assert.equal((await auth.signIn('ip', 'cara', PASSWORD))?.name, 'Cara');
  assert.equal(await auth.signIn('ip', 'boot-check', PASSWORD), null);
  // Disabled: no sign-in, and their cookie stops working at once.
  const before = cookie(auth, josh);
  store.updateUser(josh.id, { disabled_at: Date.now() });
  assert.equal(await auth.signIn('ip', 'josh', 'joshs-password'), null);
  assert.equal(auth.session(before), null);
});

test('a session takes its name and rights from the row; an old name-only cookie maps to its person', () => {
  const { store, auth, josh } = world();
  const s = auth.session(cookie(auth, josh));
  assert.deepEqual([s?.name, s?.uid, s?.admin], ['Josh', josh.id, false]);
  store.updateUser(josh.id, { name: 'Joshua' });
  assert.equal(auth.session(cookie(auth, josh))?.name, 'Joshua');
  // A cookie from the shared-password days has a name and no id.
  const payload = Buffer.from(JSON.stringify({ name: 'cara', exp: Date.now() + 60_000 })).toString('base64url');
  const sig = (auth as any).sign(payload);
  assert.equal(auth.session(fake<IncomingMessage>({ headers: { cookie: `cc_session=${payload}.${sig}` } }))?.admin, true);
  const stranger = Buffer.from(JSON.stringify({ name: 'Stranger', exp: Date.now() + 60_000 })).toString('base64url');
  assert.equal(auth.session(fake<IncomingMessage>({ headers: { cookie: `cc_session=${stranger}.${(auth as any).sign(stranger)}` } })), null);
});

test('an invite link works until it expires, and a new one replaces the old', () => {
  const { store, auth, josh } = world();
  const first = auth.newInvite(josh.id);
  assert.equal(auth.inviteUser('ip', first)?.id, josh.id);
  const second = auth.newInvite(josh.id);
  assert.equal(auth.inviteUser('ip', first), null);
  assert.equal(auth.inviteUser('ip', second)?.id, josh.id);
  store.updateUser(josh.id, { invite_expires: Date.now() - 1 });
  assert.equal(auth.inviteUser('ip', second), null);
});

test('a person sees the schemes they own or are in; an admin sees all', () => {
  const { store, cara, josh, olive, citadel, games } = world();
  const as = (u: typeof cara) => ({ uid: u.id, admin: !!u.admin });
  assert.equal(store.visibleProjects(as(cara)), null);
  assert.deepEqual([...store.visibleProjects(as(josh))!], [games.id]);
  assert.deepEqual([...store.visibleProjects(as(olive))!], []);
  store.addMember(games.id, olive.id);
  assert.ok(store.canSee(as(olive), games.id) && !store.canSee(as(olive), citadel.id));
  assert.deepEqual(
    store.listMembers(games.id).map((m) => [m.name, m.owner]),
    [
      ['Josh', true],
      ['Olive', false],
    ],
  );
  // Removing Josh hands his schemes to the admin; Olive's membership stays.
  store.deleteUser(josh.id, cara.id);
  assert.equal(store.getProject(games.id)?.owner_id, cara.id);
  assert.deepEqual(
    store.listMembers(games.id).map((m) => m.name),
    ['Cara', 'Olive'],
  );
});

test("the stream carries a scheme's news to its people, and admin-only news to admins", () => {
  const { store, josh, olive, citadel, games } = world();
  const t = store.createTicket({ project_id: games.id, title: 'T', permission_mode: 'default', created_by: 'Josh' });
  const joshS = { name: 'Josh', uid: josh.id, exp: 0 };
  const oliveS = { name: 'Olive', uid: olive.id, exp: 0 };
  const scope = (msg: object) => messageScope(store, msg);
  assert.equal(scope({ type: 'event', event: { ticket_id: t.id } }), games.id);
  assert.equal(scope({ type: 'ticket', ticket: { project_id: citadel.id } }), citadel.id);
  assert.equal(scope({ type: 'branch', ticketId: t.id }), games.id);
  // The machines list goes to everyone, each cut to their own machines by server.ts broadcast (#306).
  assert.equal(scope({ type: 'machines', machines: [] }), null);
  assert.equal(scope({ type: 'properties', projectId: null }), null);
  assert.ok(mayReceive(store, joshS, games.id) && !mayReceive(store, oliveS, games.id));
  assert.ok(!mayReceive(store, joshS, citadel.id) && !mayReceive(store, joshS, 'admin') && mayReceive(store, oliveS, null));
});

test("turns run for people allowed on the server's login; anyone else's message waits", () => {
  const { store, josh, citadel, games } = world();
  const mine = store.createTicket({ project_id: citadel.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const his = store.createTicket({ project_id: games.id, title: 'T', permission_mode: 'default', created_by: 'Josh' });
  assert.equal(turnRefusal(store, mine, 'Cara'), null);
  assert.match(turnRefusal(store, his, 'Josh')!, /Turns for Josh start once they link their Claude account/);
  // No person (GitHub, a wake, another thread): the scheme owner's call.
  assert.equal(turnRefusal(store, mine, 'GitHub'), null);
  assert.match(turnRefusal(store, his, 'GitHub')!, /its owner, Josh,/);
  store.updateUser(josh.id, { server_login: 1 });
  assert.equal(turnRefusal(store, his, 'Josh'), null);
  // His own Claude (#213): linked runs, expired waits with its own words.
  store.updateUser(josh.id, { server_login: 0 });
  assert.equal(
    turnRefusal(store, his, 'Josh', (uid) => (uid === josh.id ? 'linked' : null)),
    null,
  );
  assert.match(turnRefusal(store, his, 'Josh', (uid) => (uid === josh.id ? 'expired' : null))!, /Josh's Claude sign-in expired/);
  assert.match(turnRefusal(store, his, 'GitHub', () => null)!, /its owner, Josh, links/);
  assert.ok(adminOwned(store, citadel) && !adminOwned(store, games));
});

// The check is on the Claude the turn would run on (runner.ts turnPerson), not always the owner's (#468 S02-2).
test('a message from no person is checked against the person its turn would run for', () => {
  const { store, josh, olive, games } = world();
  store.addMember(games.id, olive.id);
  const linked = (ids: number[]) => (uid: number) => (ids.includes(uid) ? ('linked' as const) : null);
  // Olive's minion in Josh's scheme: a CI result or a wake runs as Olive, so her link decides, not Josh's.
  const made = store.createTicket({ project_id: games.id, title: 'T', permission_mode: 'default', created_by: 'Olive' });
  store.updateTicket(made.id, { person_id: olive.id });
  const hers = store.getTicket(made.id)!;
  assert.equal(turnRefusal(store, hers, 'GitHub', linked([olive.id])), null, "the owner's missing link doesn't hold her minion's turn");
  assert.match(turnRefusal(store, hers, 'GitHub', linked([josh.id]))!, /Turns for Olive start once they link/, "the owner's link doesn't run a turn on her unlinked Claude");
  store.updateUser(olive.id, { disabled_at: Date.now() });
  assert.match(turnRefusal(store, hers, 'GitHub', linked([josh.id, olive.id]))!, /Olive's login is disabled/);
  store.updateUser(olive.id, { disabled_at: null });
  // A minion with no person still falls back to the owner.
  const none = store.createTicket({ project_id: games.id, title: 'T', permission_mode: 'default', created_by: 'x' });
  assert.match(turnRefusal(store, none, 'GitHub', linked([olive.id]))!, /its owner, Josh, links/);
  assert.equal(turnRefusal(store, none, 'GitHub', linked([josh.id])), null);
  // A relay runs as the asker of the turn that sent it, when they are in this scheme...
  const from = store.createTicket({ project_id: games.id, title: 'sender', permission_mode: 'default', created_by: 'x' });
  store.setSetting(askerKey(from.id), olive.id);
  assert.equal(turnRefusal(store, none, 'Games Taskmaster', linked([olive.id]), from.id), null);
  assert.match(turnRefusal(store, none, 'Games Taskmaster', linked([josh.id]), from.id)!, /Turns for Olive start/);
  // ...and as the owner when they aren't (#211): Pat's ask relayed into Josh's scheme needs Josh's link.
  const pat = store.createUser({ name: 'Pat', login: 'pat' });
  const pats = store.createProject('Pats', null, pat.id);
  const patsTm = store.createTicket({ project_id: pats.id, title: 'tm', permission_mode: 'default', created_by: 'x' });
  store.setSetting(askerKey(patsTm.id), pat.id);
  assert.match(turnRefusal(store, none, 'Pats Taskmaster', linked([pat.id]), patsTm.id)!, /its owner, Josh, links/);
  assert.equal(turnRefusal(store, none, 'Pats Taskmaster', linked([josh.id]), patsTm.id), null);
  // A person's own message is still theirs, whatever the minion's person.
  assert.match(turnRefusal(store, hers, 'Josh', linked([olive.id]))!, /Turns for Josh start/);
});

// One rule for who pays (#1270): resumes, held mail, queued starts and the refusal check all ask runner.turnPerson's rule
// (access.ts turnPayer), so none of them runs on, or checks, a different person's Claude than the turn would use.
const payerWorld = (file: string) => {
  const w = world(file);
  w.store.addMember(w.games.id, w.olive.id);
  const made = w.store.createTicket({ project_id: w.games.id, title: 'T', permission_mode: 'default', created_by: 'Olive' });
  w.store.updateTicket(made.id, { person_id: w.olive.id });
  const runner = new Runner(
    w.store,
    () => {},
    () => ({}),
    '/bin/false',
  );
  runner.personOf = messagePerson(w.store);
  const asked: (number | null)[] = [];
  return { ...w, runner, asked, hers: w.store.getTicket(made.id)! };
};
const notes = (store: Store, id: number) =>
  store
    .listEvents(id)
    .filter((e) => e.kind === 'note')
    .map((e) => JSON.parse(e.data).text as string);

test("a member taken out of a scheme stops paying for their old minions' automatic turns; its owner does (#1270 C1)", async () => {
  const { store, runner, asked, hers, josh, olive, games } = payerWorld('payer-removed.db');
  const linked = (ids: number[]) => (uid: number) => (ids.includes(uid) ? ('linked' as const) : null);
  runner.placeFor = (person) => (asked.push(person), { refused: 'held for the test' });
  store.removeMember(games.id, olive.id);
  // The check before a CI result queues asks the owner's link, as the turn will run on it.
  assert.equal(turnRefusal(store, hers, 'GitHub', linked([josh.id])), null, "the owner's link lets a CI result through");
  assert.match(turnRefusal(store, hers, 'GitHub', linked([olive.id]))!, /its owner, Josh, links/, 'her link no longer counts');
  // A CI result's queued start, held mail and a restart resume each run on the owner's Claude.
  runner.send(hers.id, 'GitHub', 'CI passed');
  await until('the queued start asks for a place', () => asked.length === 1);
  store.setSetting(`minion-queue:${hers.id}`, { held: [{ author: 'Held mail from #4 Work', text: 'fyi', images: [] }] });
  assert.equal(runner.releaseMail(store.getTicket(hers.id)!, store.getProject(games.id)!), 0);
  runner.queue.owe(hers.id, { resumes: 1 }); // as recover saves it, so it keeps in the worker line (#1868)
  (runner as any).resume(hers.id, 1);
  await until('the resume asks for a place', () => asked.length === 3);
  assert.deepEqual(asked, [josh.id, josh.id, josh.id]);
  // A usage-limit wait is on the plan its resume will run on: the owner's turn getting through releases it.
  store.setSetting('limit-resumes', [{ ticket: hers.id, at: Date.now() + 3600_000, tries: 1 }]);
  (runner as any).limitCleared(josh.id);
  assert.equal(store.getSetting<{ proven: boolean }[]>('limit-resumes')![0].proven, true, "the owner's reset resumes her old minion");
  // Back in the scheme, her minion's turns are hers again.
  store.addMember(games.id, olive.id);
  assert.match(turnRefusal(store, hers, 'GitHub', linked([josh.id]))!, /Turns for Olive start/);
});

test("the refusal check asks the person a personal Taskmaster's or the Overlord's turn runs for (#1270 C2)", () => {
  const { store, cara, josh, olive, games } = payerWorld('payer-taskmasters.db');
  const linked = (ids: number[]) => (uid: number) => (ids.includes(uid) ? ('linked' as const) : null);
  store.createTicket({ project_id: games.id, kind: 'coordinator', title: 'Coordinator', permission_mode: 'default', created_by: 'Taskmaster' });
  const olives = store.splitScheme(games.id, olive.id);
  const overlord = store.getOverlord(games.id)!;
  // Olive's own Taskmaster runs a wake or a relay on her Claude, whoever answered there last.
  store.updateTicket(olives.id, { person_id: cara.id });
  assert.equal(turnRefusal(store, store.getTicket(olives.id)!, 'GitHub', linked([olive.id])), null, "her own Taskmaster's wake runs on her link");
  assert.match(turnRefusal(store, store.getTicket(olives.id)!, 'GitHub', linked([cara.id, josh.id]))!, /Turns for Olive start/);
  // The Overlord is nobody's own: its wakes run on the owner's Claude, not on whoever wrote to it last.
  store.updateTicket(overlord.id, { person_id: olive.id });
  assert.equal(turnRefusal(store, store.getTicket(overlord.id)!, 'GitHub', linked([josh.id])), null, "the Overlord's wake runs on the owner's link");
  assert.match(turnRefusal(store, store.getTicket(overlord.id)!, 'GitHub', linked([olive.id]))!, /its owner, Josh, links/);
});

test("a disabled person's minion runs no turn on any start path, not only a new message (#1270 C3)", async () => {
  const { store, runner, hers, josh, olive, games } = payerWorld('payer-disabled.db');
  // Her Claude is linked and ready: only her disabled login stops it.
  const link = { place: () => ({ host: true as const }), linked: () => 'linked' as const };
  runner.placeFor = (person, warm) => turnPlace(store, link, person, warm);
  store.updateUser(olive.id, { disabled_at: Date.now() });
  store.setSetting(`minion-queue:${hers.id}`, { held: [{ author: 'Held mail from #4 Work', text: 'fyi', images: [] }] });
  assert.equal(runner.releaseMail(store.getTicket(hers.id)!, store.getProject(games.id)!), 0, 'held mail stays held');
  assert.ok(notes(store, hers.id).some((n) => /Olive's login is disabled/.test(n)));
  assert.equal(runner.isRunning(hers.id), false);
  (runner as any).resume(hers.id, 1);
  await until('the resume is refused', () => notes(store, hers.id).filter((n) => /Olive's login is disabled/.test(n)).length === 2);
  assert.equal(runner.isRunning(hers.id), false);
  // Her message queued before she was disabled is still hers: its start is refused, not moved onto the minion's last person.
  store.updateTicket(hers.id, { person_id: josh.id });
  runner.send(hers.id, 'Olive', 'one more thing');
  await until('her queued message is refused', () => notes(store, hers.id).filter((n) => /Olive's login is disabled/.test(n)).length === 3);
  assert.equal(runner.isRunning(hers.id), false);
  // Refused, it is dropped, not kept as held mail: kept, it would pick her to pay for every later batch and refuse it too (#1378).
  assert.deepEqual(
    runner.queue.peek(hers.id).map((m) => m.text),
    ['fyi'],
  );
  // And it jams nothing: the next sender's message gets its turn, on their own login (#1509).
  const started = stubStarts(runner);
  runner.send(hers.id, 'Josh', 'over to me');
  await until('his message starts a turn', () => started.length === 1);
  assert.deepEqual(started, [{ person: josh.id, texts: ['over to me', 'fyi'] }]);
});

/** Swap the runner's turn start for a record of who each turn would run for and what it carries. */
const stubStarts = (runner: Runner) => {
  const started: { person: number | null; texts: string[] }[] = [];
  Object.assign(runner, { startTurn: (_p: unknown, _t: unknown, batch: { text: string }[], person: number | null) => void started.push({ person, texts: batch.map((m) => m.text) }) });
  return started;
};

test('who pays: what woke the turn decides, held mail only when nothing else waits (#1509 turnPayer table)', () => {
  const { store, cara, josh, olive, games } = world();
  store.addMember(games.id, olive.id);
  store.addMember(games.id, cara.id);
  const made = store.createTicket({ project_id: games.id, title: 'T', permission_mode: 'default', created_by: 'Olive' });
  store.updateTicket(made.id, { person_id: olive.id });
  const hers = store.getTicket(made.id)!;
  store.createTicket({ project_id: games.id, kind: 'coordinator', title: 'Coordinator', permission_mode: 'default', created_by: 'Taskmaster' });
  const olivesTm = store.splitScheme(games.id, olive.id);
  const project = store.getProject(games.id)!;
  const personOf = messagePerson(store);
  const wake = { author: APP_NAME },
    fromJosh = { author: 'Josh' },
    fromCara = { author: 'Cara' },
    relay = { author: 'Held mail from #4 Work' };
  // Josh is disabled only for the rows that say so.
  const rows: [string, { msgs: { author: string }[]; held: { author: string }[] } | { author: string }[], number | null, { ticket?: typeof hers; resuming?: boolean; joshOff?: boolean }?][] = [
    ["a wake with a person's held mail: the minion's person", { msgs: [wake], held: [fromJosh] }, olive.id],
    ["a person's message with another's held mail: the sender", { msgs: [fromCara], held: [fromJosh] }, cara.id],
    ["Deliver now, a person's held mail: that person", { msgs: [], held: [fromJosh] }, josh.id],
    ["Deliver now, held mail from no person: the minion's person", { msgs: [], held: [relay] }, olive.id],
    ["a wake with a disabled person's held mail: them, so it is refused", { msgs: [wake], held: [fromJosh] }, josh.id, { joshOff: true }],
    ["Deliver now, a disabled person's held mail: them, refused", { msgs: [], held: [fromJosh] }, josh.id, { joshOff: true }],
    ["a person's message with a disabled person's held mail: the disabled one, refused (the runner drops theirs first)", { msgs: [fromCara], held: [fromJosh] }, josh.id, { joshOff: true }],
    ["a restart resume: the interrupted turn's person, held mail or not", { msgs: [wake], held: [fromJosh] }, olive.id, { resuming: true }],
    ['a plain list is all what woke it: its first person', [wake, fromJosh], josh.id],
    ['her own Taskmaster: a held ask from someone else still runs on theirs', { msgs: [wake], held: [fromJosh] }, josh.id, { ticket: olivesTm }],
    ['her own Taskmaster: a wake and held mail from no person run on hers', { msgs: [wake], held: [relay] }, olive.id, { ticket: olivesTm }],
  ];
  for (const [what, waiting, want, opt = {}] of rows) {
    store.updateUser(josh.id, { disabled_at: opt.joshOff ? Date.now() : null });
    assert.equal(turnPayer(store, opt.ticket ?? hers, project, waiting, personOf, !!opt.resuming), want, what);
  }
});

test("a disabled person's held mail is dropped with a line, and never decides or jams anyone else's turn (#1509 2C1)", async () => {
  const { store, runner, hers, josh, olive, games } = payerWorld('payer-held-disabled.db');
  const link = { place: () => ({ host: true as const }), linked: () => 'linked' as const };
  const asked: (number | null)[] = [];
  runner.placeFor = (person, warm) => (asked.push(person), turnPlace(store, link, person, warm));
  const started = stubStarts(runner);
  // Her minion is parked; Josh writes there (held under his name), and is then disabled.
  store.setSetting(`minion-queue:${hers.id}`, { held: [{ author: 'Josh', text: 'from josh', images: [], parked: '2026-11-21 20:00' }] });
  store.updateUser(josh.id, { disabled_at: Date.now() });
  // Olive unparks it (her line): her message gets its turn, on her login; his is dropped, not carried on hers.
  runner.send(hers.id, 'Olive', 'Unsealed you');
  await until('her message starts a turn', () => started.length === 1);
  assert.deepEqual(started, [{ person: olive.id, texts: ['Unsealed you'] }]);
  assert.deepEqual(asked, [olive.id], 'his disabled login is never asked for a place');
  assert.ok(
    notes(store, hers.id).some((n) => /Josh's login is disabled/.test(n) && /dropped/.test(n)),
    'the chat says his message was dropped',
  );
  assert.ok(!runner.queue.peek(hers.id).length && !runner.queue.get(hers.id).taken?.some((m) => m.text === 'from josh'));
  // "Deliver now" on only his held mail starts nothing, on anyone's login: it is dropped too (#1270 C3).
  store.setSetting(`minion-queue:${hers.id}`, { held: [{ author: 'Josh', text: 'again', images: [], parked: '2026-11-21 20:05' }] });
  assert.equal(runner.releaseMail(store.getTicket(hers.id)!, store.getProject(games.id)!), 0);
  assert.equal(started.length, 1);
  assert.deepEqual(runner.queue.peek(hers.id), []);
  // A restart resume runs on her login (her interrupted turn's), and his held mail doesn't ride along on it.
  store.setSetting(`minion-queue:${hers.id}`, { held: [{ author: 'Josh', text: 'resumed with', images: [], parked: '2026-11-21 20:10' }] });
  runner.queue.owe(hers.id, { resumes: 1 });
  (runner as any).resume(hers.id, 1);
  await until('the resume starts a turn', () => started.length === 2);
  assert.equal(started[1].person, olive.id);
  assert.ok(!started[1].texts.includes('resumed with'), 'his held mail is dropped, not run on her login');
  // An unpark doesn't promise mail that is about to be dropped.
  store.setSetting(`minion-queue:${hers.id}`, { held: [{ author: 'Josh', text: 'parked one', images: [], parked: '2026-11-21 20:15' }] });
  store.updateTicket(hers.id, { state: 'parked' });
  assert.ok(runner.unpark(hers.id, 'Olive', 'Olive'));
  await until('the unpark starts a turn', () => started.length === 3);
  assert.equal(started[2].person, olive.id);
  assert.match(started[2].texts.join('\n'), /Nothing was left for you while you were sealed/);
});

test("a wake from no person runs on the minion's own person, not on another person's held mail, signed in or lapsed (#1509 2C2)", async () => {
  const { store, runner, hers, josh, olive, games } = payerWorld('payer-held-wake.db');
  let joshSignedIn = false;
  const link = { place: (uid: number) => (uid === olive.id || joshSignedIn ? { host: true as const } : null), linked: (uid: number) => (uid === olive.id || joshSignedIn ? ('linked' as const) : ('expired' as const)) };
  const asked: (number | null)[] = [];
  runner.placeFor = (person, warm) => (asked.push(person), turnPlace(store, link, person, warm));
  const started = stubStarts(runner);
  const held = (text: string) => store.setSetting(`minion-queue:${hers.id}`, { held: [{ author: 'Josh', text, images: [], parked: '2026-11-21 20:00' }] });
  // Josh's sign-in has lapsed: the deploy's wake still runs, on Olive's login, with his mail riding along.
  held('from josh');
  runner.send(hers.id, APP_NAME, 'Your deploy is live');
  await until('the wake asks for a place', () => asked.length === 1);
  assert.deepEqual(asked, [olive.id], "a lapsed held author isn't asked to pay for the wake");
  await until('the wake starts a turn', () => started.length === 1);
  assert.deepEqual(started[0], { person: olive.id, texts: ['Your deploy is live', 'from josh'] });
  // Signed in, he still doesn't pay for her minion's wake.
  joshSignedIn = true;
  held('from josh again');
  runner.send(hers.id, APP_NAME, 'Your chained brief starts');
  await until('the second wake starts a turn', () => started.length === 2);
  assert.deepEqual(started[1], { person: olive.id, texts: ['Your chained brief starts', 'from josh again'] });
  // With nothing else waiting ("Deliver now"), held mail still names who pays.
  held('just mine');
  assert.equal(runner.releaseMail(store.getTicket(hers.id)!, store.getProject(games.id)!, 'Josh'), 1);
  await until('his held mail starts a turn', () => started.length === 3);
  assert.deepEqual(started[2], { person: josh.id, texts: ['just mine'] });
});

test("a machine goes to exactly the schemes on its list, even a non-admin's, and a new one to none (#303, #438)", () => {
  const { store, cara, citadel, games } = world();
  const vault = store.createMachine('vault', '', 'Cara', cara.id);
  store.setMachineRole(vault.id, 'tools', { caps: { everyone: true } });
  assert.ok(!lendsRole(store, vault, 'tools', citadel) && !lendsRole(store, vault, 'tools', games), "a new machine is lent to no scheme, an admin's included");
  store.setMachineProjects(vault.id, [games.id]);
  assert.ok(lendsRole(store, vault, 'tools', games) && !lendsRole(store, vault, 'tools', citadel));
  assert.deepEqual(store.machineProjects(vault.id), [games.id]);
  store.setMachineProjects(vault.id, []);
  assert.ok(!lendsRole(store, vault, 'tools', games) && !lendsRole(store, vault, 'tools', citadel));
});

// ---------- the real server ----------

const fakeClaude = join(root, 'claude-fake');
writeFileSync(
  fakeClaude,
  `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).once('line', () => {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.41 } } } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }));
  process.exit(0);
});
`,
);
chmodSync(fakeClaude, 0o755);

let srv: Booted;
const people: Record<string, { id: number; cookie: string }> = {};
async function as(who: string, path: string, body?: unknown, method?: string) {
  const res = await fetch(srv.base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { Cookie: people[who].cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fakeClaude } });
  people.Cara = { id: 1, cookie: srv.cookie };
  for (const name of ['Josh', 'Olive']) {
    const made = await as('Cara', '/api/people', { name });
    assert.equal(made.status, 201);
    assert.equal(made.data.origin, 'https://citadel.zip', 'an invite link names citadel.zip whichever address it was made on (#1635)');
    const res = await fetch(`${srv.base}/api/invite/${made.data.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: `${name}-password` }) });
    assert.equal(res.status, 200);
    people[name] = { id: made.data.person.id, cookie: res.headers.get('set-cookie')!.split(';')[0] };
    // The link is used up.
    assert.equal((await fetch(`${srv.base}/api/invite/${made.data.token}`)).status, 404);
  }
  // The Citadel scheme is id 2 (GLOBAL_OWNER), as on the server: its members count as admins (#621).
  await as('Cara', '/api/projects', { name: 'Delve' });
  assert.equal((await as('Cara', '/api/projects', { name: 'Citadel' })).data.id, 2);
});

test('people make their own schemes, add others to them, and see nothing else', async () => {
  const cara = (await as('Cara', '/api/projects', { name: 'Caras' })).data;
  const josh = await as('Josh', '/api/projects', { name: 'Joshs' });
  assert.equal(josh.status, 201);
  assert.deepEqual(
    (await as('Josh', '/api/projects')).data.map((p: { name: string; owner: number }) => [p.name, p.owner]),
    [['Joshs', 'Josh']],
  );
  assert.deepEqual((await as('Olive', '/api/projects')).data, []);
  assert.equal((await as('Olive', `/api/projects/${josh.data.id}`)).status, 404);
  assert.equal((await as('Josh', `/api/projects/${cara.id}`)).status, 404);
  // Only an admin starts a scheme from a folder on the server, or makes a repo on their GitHub account.
  assert.equal((await as('Josh', '/api/projects', { name: 'Peek', source: 'folder', folder: '/' })).status, 403);
  assert.equal((await as('Josh', '/api/projects', { name: 'Repo', source: 'new' })).status, 403);
  // Plugins load code from any folder on the server: an owner who isn't an admin can't set them.
  assert.equal((await as('Josh', `/api/projects/${josh.data.id}`, { plugin_dirs: '/home' }, 'PATCH')).status, 403);
  assert.equal((await as('Josh', `/api/projects/${josh.data.id}`, { plugin_dirs: '', approval_rules: 'Bash(rm:*)' }, 'PATCH')).status, 200);
  assert.equal((await as('Cara', `/api/projects/${josh.data.id}`, { plugin_dirs: 'tools/mods' }, 'PATCH')).status, 200);
  // The optional ones (#361) too: a minion picks only from what an admin registered.
  assert.equal((await as('Josh', `/api/projects/${josh.data.id}`, { optional_plugin_dirs: '/home' }, 'PATCH')).status, 403);
  assert.equal((await as('Cara', `/api/projects/${josh.data.id}`, { optional_plugin_dirs: 'tools/plugins/devtools' }, 'PATCH')).status, 200);
  assert.equal((await as('Josh', `/api/projects/${josh.data.id}`, { optional_plugin_dirs: 'tools/plugins/devtools' }, 'PATCH')).status, 200, 'unchanged is not a change');

  // Josh adds Olive: she sees it, and as a member changes its settings and members like its owner (#621).
  assert.equal((await as('Olive', `/api/projects/${josh.data.id}/members`, { person: people.Josh.id })).status, 404);
  assert.deepEqual(
    (await as('Josh', `/api/projects/${josh.data.id}/members`, { person: people.Olive.id })).data.map((m: { name: string }) => m.name),
    ['Josh', 'Olive'],
  );
  assert.deepEqual(
    (await as('Olive', '/api/projects')).data.map((p: { name: string }) => p.name),
    ['Joshs'],
  );
  assert.equal((await as('Olive', `/api/projects/${josh.data.id}`, { instructions: 'x' }, 'PATCH')).status, 200);
  assert.equal((await as('Olive', `/api/projects/${josh.data.id}`, { plugin_dirs: '/home' }, 'PATCH')).status, 403, "plugin folders stay an admin's");
  assert.equal((await as('Olive', `/api/projects/${josh.data.id}/members/${people.Olive.id}`, undefined, 'DELETE')).status, 200);
  assert.equal((await as('Josh', `/api/projects/${josh.data.id}/members`, { person: people.Olive.id })).status, 200);
  // Adding opened Olive's join checklist (#2802): a scheme with no repo or app has nothing to do, so one look closes it.
  const checklist = () => as('Olive', `/api/projects/${josh.data.id}/join`);
  assert.deepEqual((await checklist()).data.join, { lines: [], waiting: [], done: true });
  assert.equal((await checklist()).data.join, null);
  assert.equal((await as('Olive', `/api/projects/${josh.data.id}/join`, { open: true })).data.join.done, true);
  assert.deepEqual((await checklist()).data.join, { lines: [], waiting: [], done: true }, 'reopening leaves it for the next look to close');
  assert.equal((await as('Olive', `/api/projects/${josh.data.id}/join`, { got: 'no-such-app' })).status, 400);
  assert.equal((await as('Josh', `/api/projects/${josh.data.id}`, { instructions: 'Be kind' }, 'PATCH')).status, 200);
  // Admin-only: People, the Citadel-wide instructions. Machines show each person their own (#306).
  assert.equal((await as('Josh', '/api/people', { name: 'Eve' })).status, 403);
  assert.deepEqual((await as('Josh', '/api/machines')).data, []);
  assert.equal((await as('Josh', '/api/app/instructions')).status, 403);
});

test('a member of the Citadel scheme can do anything an admin can, without the flag (#621)', async () => {
  const me = async (who: string) => (await as(who, '/api/me')).data;
  assert.equal((await me('Josh')).admin, false);
  assert.equal((await as('Cara', '/api/projects/2/members', { person: people.Josh.id })).status, 200);
  try {
    assert.equal((await me('Josh')).admin, true, '/api/me says admin, so the settings tabs show');
    assert.equal((await as('Josh', '/api/app/instructions')).status, 200);
    assert.equal((await as('Josh', '/api/people')).data.find((u: { name: string }) => u.name === 'Olive')?.login, 'olive');
    const caras = (await as('Cara', '/api/projects')).data.find((x: { name: string }) => x.name === 'Caras');
    assert.equal((await as('Josh', `/api/projects/${caras.id}`)).status, 200, 'and sees every scheme');
    // Making a repo goes on the person's own GitHub still: the box's login is Cara's (the flag, not membership).
    assert.equal((await as('Josh', '/api/projects', { name: 'Repo', source: 'new' })).status, 403);
  } finally {
    await as('Cara', `/api/projects/2/members/${people.Josh.id}`, undefined, 'DELETE');
  }
  assert.equal((await me('Josh')).admin, false);
});

test('schema 17 leaves the server login to its owner, the first admin, once (#213)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-login-'));
  try {
    const path = join(dir, 'c.db');
    let store = new Store(path);
    const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true, server_login: true });
    const josh = store.createUser({ name: 'Josh', login: 'josh', server_login: true });
    const ann = store.createUser({ name: 'Ann', login: 'ann', admin: true, server_login: true });
    store.setSetting('schema_version', 16);
    store = new Store(path);
    assert.deepEqual(
      [cara, josh, ann].map((u) => store.getUser(u.id)!.server_login),
      [1, 0, 0],
    );
    assert.equal(store.serverLoginOwner(), cara.id);
    // Only once: a later grant (by hand, in the DB) stays.
    store.updateUser(josh.id, { server_login: 1 });
    store = new Store(path);
    assert.equal(store.getUser(josh.id)!.server_login, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Josh's message waits until he links his own Claude; the server's login is Cara's alone (#213)", async () => {
  const p = (await as('Josh', '/api/projects')).data.find((x: { name: string }) => x.name === 'Joshs');
  const t = (await as('Josh', `/api/projects/${p.id}/tickets`, { message: 'build it', title: 'Build it' })).data;
  const notes = async () => (await as('Josh', `/api/tickets/${t.id}/events`)).data.events.filter((e: { kind: string }) => e.kind === 'note').map((e: { data: string }) => JSON.parse(e.data).text);
  await until('the waiting note', async () => (await notes()).some((n: string) => /Turns for Josh start once/.test(n)));
  assert.notEqual((await as('Josh', `/api/tickets/${t.id}`)).data.ticket.status, 'running');

  assert.match(
    (await notes()).find((n: string) => /Turns for Josh start once/.test(n)),
    /Settings → Your account/,
  );
  const refused = await as('Cara', `/api/people/${people.Josh.id}`, { server_login: true }, 'PATCH');
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /Only the server login's owner/);
  const list = (await as('Cara', '/api/people')).data;
  assert.deepEqual(
    list.map((u: { name: string; server_login: boolean; server_login_owner: boolean; claude: unknown }) => [u.name, u.server_login, u.server_login_owner, u.claude]).filter(([n]: unknown[]) => n === 'Cara' || n === 'Josh'),
    [
      ['Cara', true, true, null],
      ['Josh', false, false, null],
    ],
  );
});

test("the stream doesn't carry other schemes' news; disabling someone ends theirs", async () => {
  const caras = (await as('Cara', '/api/projects')).data.find((x: { name: string }) => x.name === 'Caras');
  const ctl = new AbortController();
  const res = await fetch(`${srv.base}/api/stream`, { headers: { Cookie: people.Olive.cookie }, signal: ctl.signal });
  const reader = res.body!.getReader();
  let seen = '';
  const reading = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      seen += new TextDecoder().decode(value);
    }
  })().catch(() => {});
  await until('hello', () => seen.includes('"hello"'));
  await as('Cara', `/api/projects/${caras.id}/tickets`, { message: 'secret plans', title: 'Secret' });
  const joshs = (await as('Josh', '/api/projects')).data.find((x: { name: string }) => x.name === 'Joshs');
  await as('Josh', `/api/projects/${joshs.id}/tickets`, { message: 'open plans', title: 'Open' });
  await until("Josh's scheme's news", () => seen.includes('open plans'));
  assert.ok(!seen.includes('secret plans'));
  // Disabled: the stream ends and the cookie stops working.
  await as('Cara', `/api/people/${people.Olive.id}`, { disabled: true }, 'PATCH');
  await reading;
  assert.equal((await as('Olive', '/api/projects')).status, 401);
  ctl.abort();
});

/** Read a person's live stream into a string until stopped. */
function listen(cookie: string) {
  const ctl = new AbortController();
  const out = { seen: '', stop: () => ctl.abort() };
  void fetch(`${srv.base}/api/stream`, { headers: { Cookie: cookie }, signal: ctl.signal })
    .then(async (res) => {
      const reader = res.body!.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        out.seen += new TextDecoder().decode(value);
      }
    })
    .catch(() => {});
  return out;
}

test("each person's meter shows their own plan: the stream's hello and usage news go to the payer alone (#219)", async () => {
  // Josh's plan's usage, as his container turns record it (src/runner.ts, usageKey).
  // The server is running and writes to this file too: wait out its write lock, as its own Store does
  // (src/db.ts), instead of failing at once with "database is locked" (#402).
  const db = new DatabaseSync(join(root, 'data', 'coordinator.db'), { timeout: 5000 });
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(`usage:user:${people.Josh.id}`, JSON.stringify({ weekly: { utilization: 0.22, resetsAt: null, status: 'allowed' }, session: null, updatedAt: 1 }));
  db.close();
  const cara = listen(people.Cara.cookie);
  const josh = listen(people.Josh.cookie);
  await until('both hellos', () => cara.seen.includes('"hello"') && josh.seen.includes('"hello"'));
  assert.match(josh.seen, /"hello".*"utilization":0\.22/);
  assert.doesNotMatch(cara.seen, /0\.22/);
  // A turn on the server login (Cara's): its usage goes to her meter, not Josh's.
  const caras = (await as('Cara', '/api/projects')).data.find((x: { name: string }) => x.name === 'Caras');
  await as('Cara', `/api/projects/${caras.id}/tickets`, { message: 'go', title: 'Meter' });
  await until("Cara's usage news", () => cara.seen.includes('"type":"usage"'));
  assert.match(cara.seen, /"type":"usage".*"utilization":0\.41/);
  assert.ok(!josh.seen.includes('"type":"usage"'));
  assert.equal((await as('Josh', '/api/me/claude')).data.usage.weekly.utilization, 0.22);
  assert.deepEqual(
    (await as('Cara', '/api/people')).data.filter((u: { name: string }) => u.name === 'Cara' || u.name === 'Josh').map((u: { week?: { utilization: number } }) => u.week?.utilization),
    [0.41, 0.22],
  );
  cara.stop();
  josh.stop();
});

test("Codex news goes to its own person, the server login's owner too, whose payer is the server's (#341)", async () => {
  const cara = listen(people.Cara.cookie);
  const josh = listen(people.Josh.cookie);
  await until('both hellos', () => cara.seen.includes('"hello"') && josh.seen.includes('"hello"'));
  assert.match(cara.seen, /"hello".*"codex":\{"ready":false/, 'the server login has a Codex to sign in to');
  await as('Cara', '/api/me/codex/switch', { on: false }, 'PUT');
  await until("Cara's Codex news", () => cara.seen.includes('"type":"codex"'));
  await as('Josh', '/api/me/codex/switch', { on: false }, 'PUT');
  await until("Josh's Codex news", () => josh.seen.includes('"type":"codex"'));
  assert.equal(cara.seen.split('"type":"codex"').length, 2, 'Cara gets only her own');
  assert.equal(josh.seen.split('"type":"codex"').length, 2, 'Josh gets only his own');
  cara.stop();
  josh.stop();
});

test("turning off kept app chats deletes the person's kept files and no one else's, and /api/me says so (#836)", async () => {
  const { keptFile, keptDir } = await import('../src/replay-keep.ts');
  assert.equal((await as('Cara', '/api/contraptions', { name: 'kept', title: 'Kept', port: 9199, home_scheme: 2 })).status, 201);
  const dir = keptDir(srv.data, { name: 'kept', home_scheme: 2 })!;
  mkdirSync(dir, { recursive: true });
  const josh = keptFile(dir, people.Josh.id, 'aura', 'aaaaaaaa');
  const olive = keptFile(dir, people.Olive.id, 'aura', 'bbbbbbbb');
  for (const f of [josh, olive]) writeFileSync(f, '{}\n');
  assert.equal((await as('Josh', '/api/me')).data.keepChats, true, 'on by default');
  assert.equal((await as('Josh', '/api/me/replay', { keep: 'no' }, 'PUT')).status, 400);
  assert.equal((await as('Josh', '/api/me/replay', { keep: false }, 'PUT')).status, 200);
  assert.ok(!existsSync(josh));
  assert.ok(existsSync(olive));
  assert.equal((await as('Josh', '/api/me')).data.keepChats, false);
  await as('Josh', '/api/me/replay', { keep: true }, 'PUT');
  assert.equal((await as('Josh', '/api/me')).data.keepChats, true);
});

test('speaker avatars (#1976): off until you turn them on, yours alone, and a picture is a small real image', async () => {
  const on = async (who: string) => (await as(who, '/api/me')).data.avatars;
  const { people: all, ...first } = await on('Josh');
  assert.deepEqual(first, { on: false, pic: null });
  assert.equal(Object.keys(all)[0], 'Josh', 'yours first');
  assert.ok('Cara' in all && Object.values(all).every((p) => p === null));
  assert.equal((await as('Josh', '/api/me/avatars', { on: 'yes' }, 'PUT')).status, 400);
  assert.equal((await as('Josh', '/api/me/avatars', { on: true }, 'PUT')).status, 200);
  assert.equal((await on('Josh')).on, true);
  assert.equal((await on('Cara')).on, false, 'nobody else');

  const put = (who: string, body: Buffer) => as(who, '/api/me/avatar', { data: body.toString('base64') }, 'PUT');
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(40)]);
  assert.equal((await put('Cara', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).status, 400);
  assert.equal((await put('Cara', Buffer.concat([png, Buffer.alloc(300 * 1024)]))).status, 413);
  assert.equal((await as('Cara', '/api/me/avatar', { data: 7 }, 'PUT')).status, 400);
  assert.equal((await put('Cara', png)).status, 200);
  const mine = await on('Cara');
  assert.match(mine.pic, /^api\/people\/\d+\/avatar\?v=\w+$/);
  const seen = (await on('Josh')).people;
  assert.equal(seen.Cara, mine.pic);
  assert.equal(seen.Josh, null);
  const got = await fetch(`${srv.base}/${mine.pic}`, { headers: { cookie: people.Josh.cookie } });
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.match(got.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);
  assert.equal((await fetch(`${srv.base}/${mine.pic}`)).status, 401, 'signed-in people only');

  // Replaced: the old address shows the new picture without keeping it as the old one, and the old file is gone.
  await put('Cara', Buffer.concat([png, Buffer.from('2')]));
  const late = await fetch(`${srv.base}/${mine.pic}`, { headers: { cookie: people.Josh.cookie } });
  assert.equal(late.headers.get('cache-control'), 'no-store');
  assert.equal(readdirSync(join(srv.data, 'avatars')).length, 1);
  assert.equal((await as('Cara', '/api/me/avatar', undefined, 'DELETE')).data.pic, null);
  assert.deepEqual(readdirSync(join(srv.data, 'avatars')), []);
  assert.equal((await on('Josh')).people.Cara, null);
  assert.equal((await as('Josh', new URL(`${srv.base}/${mine.pic}`).pathname)).status, 404);
  await as('Josh', '/api/me/avatars', { on: false }, 'PUT');
});

test('removing a person removes their picture and their switch (#1976)', async () => {
  const made = (await as('Cara', '/api/people', { name: 'Paula' })).data;
  const id = (await as('Cara', '/api/people')).data.find((u: { name: string }) => u.name === 'Paula').id;
  const claimed = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'paula-password' }) });
  const cookie = claimed.headers.get('set-cookie')!.split(';')[0];
  await fetch(`${srv.base}/api/me/avatars`, { method: 'PUT', headers: { cookie, 'Content-Type': 'application/json' }, body: '{"on":true}' });
  const jpeg = Buffer.from('\xff\xd8\xff\xe0 sample', 'latin1').toString('base64');
  assert.equal((await fetch(`${srv.base}/api/me/avatar`, { method: 'PUT', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ data: jpeg }) })).status, 200);
  const file = join(srv.data, 'avatars', readdirSync(join(srv.data, 'avatars')).find((f) => f.startsWith(`${id}-`))!);
  assert.ok(existsSync(file));
  assert.ok('Paula' in (await as('Josh', '/api/me')).data.avatars.people);
  await as('Cara', `/api/people/${id}`, { disabled: true }, 'PATCH');
  assert.ok(!('Paula' in (await as('Josh', '/api/me')).data.avatars.people), 'disabled people are left out');
  assert.equal((await as('Cara', `/api/people/${id}`, undefined, 'DELETE')).status, 200);
  assert.ok(!existsSync(file));
  const db = new DatabaseSync(join(srv.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM settings WHERE key IN (?, ?)').get(`chat_avatars:${id}`, `avatar_pic:${id}`)?.n, 0);
  db.close();
});

test('publicOrigin: citadel.zip by default, CITADEL_PUBLIC_URL overrides, a preview answers on its own host (#1635)', async () => {
  const { publicOrigin } = await import('../src/http.ts');
  const req = fake<IncomingMessage>({ headers: { host: 'cara.apps.webplatformisbestplatform.net', 'x-forwarded-proto': 'https' } });
  const old = process.env.CITADEL_PUBLIC_URL;
  try {
    delete process.env.CITADEL_PUBLIC_URL;
    assert.equal(publicOrigin(req), 'https://citadel.zip');
    assert.equal(publicOrigin(req, true), 'https://cara.apps.webplatformisbestplatform.net');
    process.env.CITADEL_PUBLIC_URL = 'https://example.test/';
    assert.equal(publicOrigin(req, true), 'https://example.test');
  } finally {
    if (old === undefined) delete process.env.CITADEL_PUBLIC_URL;
    else process.env.CITADEL_PUBLIC_URL = old;
  }
});
