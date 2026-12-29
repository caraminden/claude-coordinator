import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Credentials } from '../src/credentials.ts';
import { Store } from '../src/db.ts';
import { loginNoticeKey } from '../src/login-notices.ts';
import { hashToken } from '../src/machines.ts';
import { bootServer, ok, SECRET, tempRoot } from './helpers.ts';
import { until } from './wait.ts';

// #3073: what server.ts wires between a person's Claude sign-ins here, their computers' and the expiry cards, on a real
// server: a stand-in computer syncs as a worker does, and `claude` and `podman` are fakes.
const tmp = tempRoot('login-wiring-');
after(() => tmp.teardown());

test("an expired sign-in on the server: a message starts on their computer, unlinking takes that computer's card, and the server's own clears once signed in again", async () => {
  const root = tmp.path('srv');
  const bin = join(root, 'bin');
  const home = join(root, 'cara-volume');
  for (const d of [join(root, 'data'), bin, join(home, '.claude-2'), join(root, 'claude'), join(root, 'cwd')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n[ "$1" = auth ] && echo '{"loggedIn":true}' || echo '9.9.9 (Claude Code)'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'podman'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // The minute job's first run comes 30 s after a start: at once here, and only that timer.
  writeFileSync(join(root, 'soon.mjs'), "const later = globalThis.setTimeout;\nglobalThis.setTimeout = (f, ms, ...a) => later(f, ms === 30_000 && new Error().stack.includes('/src/every.ts') ? 100 : ms, ...a);\n");

  const store = new Store(join(root, 'data', 'coordinator.db'));
  const owner = store.createUser({ name: 'Owner', login: 'owner', server_login: true });
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const project = store.createProject('P', null, cara.id);
  for (const u of [owner, cara]) store.addMember(project.id, u.id);
  const ticket = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(ticket.id, join(root, 'cwd'), null);
  const token = `ccm_1_${'t'.repeat(43)}`;
  const pc = store.createMachine('laptop', hashToken(token), 'Cara', cara.id);
  assert.equal(pc.id, 1, 'the number its token names');
  store.setMachineProjects(pc.id, [project.id]);
  store.setMachineRole(pc.id, 'turns', { on: true, projects: [project.id] });
  const past = Date.now() - 60_000;
  store.setSetting(`worker-join:${pc.id}`, { host: 'laptop', wsl: false, caps: null, seen: past, test: null, passed: past });
  // Both of Cara's sign-ins here expired; on the laptop only account 2's did.
  const creds = new Credentials(store, SECRET);
  creds.put(cara.id, 'claude_runner', 'c', { container: 'c', home, linkedAt: 1, accounts: [1, 2].map((n) => ({ n, linkedAt: 1, expired: past })), inUse: 1 });
  creds.fail(cara.id, 'claude_runner');
  store.setSetting('worker-expired', { [pc.id]: { 2: past } });
  store.setSetting(`claude_accounts:${owner.id}`, { accounts: [{ n: 1, linkedAt: 1, expired: past }], inUse: 1 });
  writeFileSync(join(root, 'claude', '.credentials.json'), ''); // written since that turn failed
  const there = loginNoticeKey({ uid: cara.id, n: 2, machine: pc });
  const here = loginNoticeKey({ uid: owner.id, n: 1, machine: null });
  for (const key of [there, here]) store.setSetting(key, { state: 'expired' });

  const srv = await bootServer({ root, env: { CLAUDE_BIN: join(bin, 'claude'), PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${join(root, 'soon.mjs')}` } });
  try {
    const worker = { claude: '9.9.9 (Claude Code)', max: 1, signedIn: true, accounts: [1, 2].map((n) => ({ n, org: null, age: 3_600_000 })), load: { cpu: 0, mem: 0, freeGb: 9 } };
    const sync = async () => {
      const r = await fetch(`${srv.base}/api/machines/turns`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ worker }) });
      assert.equal(r.status, 200, await r.clone().text());
      return (await r.json()) as { start: { launch: { account?: number } }[] };
    };
    await sync();
    const notes = () => store.eventsOfKinds(ticket.id, ['note', 'error']).map((e) => JSON.parse(e.data).text as string);
    await until('the page to say her messages start turns', async () => ok(await srv.call('/api/me')).turns === true);
    ok(await srv.call(`/api/tickets/${ticket.id}/messages`, { text: 'go' }));
    let start: { launch: { account?: number } }[] = [];
    await until('the turn to be handed to the laptop', async () => (start = (await sync()).start).length > 0).catch((err) => assert.fail(`${err.message}: ${notes().join(' | ')}`));
    assert.equal(start[0].launch.account ?? 1, 1);
    assert.doesNotMatch(notes().join('\n'), /expired/);

    ok(await srv.call('/api/me/claude?account=2&unlink=1', undefined, 'DELETE'));
    assert.equal(store.getSetting(there), null, "the laptop's card for the unlinked account");
    assert.deepEqual(store.getSetting('worker-expired'), {}, 'and its mark');

    await until("the server's own card to go", () => store.getSetting(here) === null);
    assert.equal(store.getSetting<{ accounts: { expired?: number }[] }>(`claude_accounts:${owner.id}`)!.accounts[0].expired, undefined);
  } finally {
    await srv.stop();
  }
});
