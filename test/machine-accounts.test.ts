import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { syncTurns, workerInfo } from '../src/machine-turn.ts';
import { accountDir as serverDir } from '../src/claude-link.ts';
import { accountDir, parseSignIns, signedSlots, Worker } from '../public/machine-worker.mjs';
import { Store } from '../src/db.ts';
import type { MachinePools } from '../src/machine-pools.ts';
import { Runner } from '../src/runner.ts';
import { stopTurns, tempRoot } from './helpers.ts';
import { until } from './wait.ts';
import { BLANKED } from './worker-signin-pod.ts';

// Each of a person's linked Claude accounts on their machine (#2061): signed in there in its own folder, said to the
// server by number and organization, and a turn the server picked for one runs from that one's folder.
const tmp = tempRoot('machine-accounts-');
after(() => tmp.teardown());
let n = 0;

test("the worker's account folders are named as the server's", () => {
  for (const k of [1, 2, 3]) assert.equal(accountDir(k), serverDir(k));
});

test('the worker says which accounts hold a sign-in there, and their organization, never what the sign-in is', () => {
  const home = join(tmp.dir, `home-${++n}`);
  const put = (file: string, text: string) => {
    mkdirSync(join(home, file, '..'), { recursive: true });
    writeFileSync(join(home, file), text);
  };
  assert.deepEqual(signedSlots(home), [], 'an empty home: none');
  // Account 1 signed in as `citadel-worker signin` makes it: .claude.json beside its folder.
  put('.claude/.credentials.json', '{"claudeAiOauth":{"accessToken":"secret"}}');
  put('.claude.json', JSON.stringify({ oauthAccount: { organizationUuid: 'org-one', emailAddress: 'c@x' } }));
  put('.claude-2/.credentials.json', '{"claudeAiOauth":{"accessToken":"secret"}}');
  put('.claude-2/.claude.json', JSON.stringify({ oauthAccount: { organizationUuid: 'org-two' } }));
  put('.claude-3/.credentials.json', '');
  put('.claude-3/.claude.json', JSON.stringify({ oauthAccount: { organizationUuid: 'org-three' } }));
  const at = 1_798_000_000;
  for (const d of ['.claude', '.claude-2']) utimesSync(join(home, d, '.credentials.json'), at, at);
  const slots = signedSlots(home);
  assert.deepEqual(slots, [
    { n: 1, org: 'org-one', changed: at * 1000 },
    { n: 2, org: 'org-two', changed: at * 1000 },
  ]);
  assert.doesNotMatch(JSON.stringify(slots), /secret|c@x/);
  put('.claude-2/.claude.json', '{"oauthAccount":{"organizationUuid":"not an id; rm -rf"}}');
  assert.deepEqual(signedSlots(home)[1], { n: 2, org: null, changed: at * 1000 }, 'an organization that is not an id is not said');
});

test("a turn picked for account 2 runs from account 2's folder there; account 1, or none said, from Claude Code's default", () => {
  const root = join(tmp.dir, `w-${++n}`);
  const w = new Worker({ config: { root, image: 'img' }, appUrl: 'http://127.0.0.1:9', token: 't' });
  const fit = (account?: number) => {
    const local = join(root, `turn-${++n}`);
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, 'spec.json'), JSON.stringify({ command: 'claude', env: { HOME: '/home/cara', TMPDIR: '/nowhere/tmp' } }));
    const launch = { wrapper: [], cwd: null, home: '/home/cara', roots: [], ...(account ? { account } : {}) };
    w.fitSpec({ dir: '/d', local, launch } as unknown as Parameters<Worker['fitSpec']>[0]);
    return JSON.parse(readFileSync(join(local, 'spec.json'), 'utf8')).env.CLAUDE_CONFIG_DIR;
  };
  assert.equal(fit(2), '/home/cara/.claude-2');
  assert.equal(fit(3), '/home/cara/.claude-3');
  assert.equal(fit(1), undefined);
  assert.equal(fit(), undefined, 'a one-account person, or a server from before: as it was');
  assert.equal(fit(9), undefined, 'an account number it has no folder for: the default');
});

test('the server keeps what a worker says of its accounts, checked', async () => {
  const id = 9000 + ++n;
  const accounts = [{ n: 1, org: 'org-one' }, { n: 2, org: 'bad id!' }, { n: 7, org: 'x' }, { n: 2, org: 'org-two' }, 'junk'];
  await syncTurns(id, { worker: { claude: '1', max: 1, signedIn: true, accounts }, turns: [] });
  assert.deepEqual(workerInfo(id)?.accounts, [
    { n: 1, org: 'org-one' },
    { n: 2, org: 'org-two' },
  ]);
  await syncTurns(id, { worker: { claude: '1', max: 1, signedIn: true }, turns: [] });
  assert.equal(workerInfo(id)?.accounts, null, 'an agent from before says nothing of them');
});

test('a turn the line put on a machine picks its account only among those signed in there (#2061)', async () => {
  const store = new Store(join(tmp.dir, 'runner.db'));
  const project = store.createProject('P', null);
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  store.setTicketDir(t.id, tmp.dir, null);
  const r = new Runner(
    store,
    () => {},
    () => ({}),
    '/bin/false',
  );
  r.personOf = () => cara.id;
  const asked: [number, number | null][] = [];
  const picked: (number[] | undefined)[] = [];
  // The line has it on machine 7, where only Cara's account 2 is signed in; the pick refuses, so the turn goes no further.
  (r.turnLine as { placeOf: (id: number) => number }).placeOf = () => 7;
  r.pools = { launch: (at: number) => ({ id: at, name: 'w1' }), accountsAt: (machine: number, person: number | null) => (asked.push([machine, person]), [2]), nameOf: () => 'w1', notHere: () => null } as unknown as MachinePools;
  // The early "can their Claude run at all" check (Runner.refused) asks with no machine; the turn's own pick names one.
  r.placeFor = (...a) => {
    if (a.length < 4) return { host: true };
    picked.push(a[3]);
    return { refused: 'stop here' };
  };
  try {
    r.send(t.id, 'Cara', 'hi');
    await until('the account pick', () => picked.length > 0);
    assert.deepEqual(asked[0], [7, cara.id], "it asks the machine the line placed it on, for the turn's person");
    assert.deepEqual(picked[0], [2], 'and the pick gets only the account signed in there');
  } finally {
    await stopTurns(tmp.dir);
    store.db.close();
  }
});

test('the worker agent watches every account folder machine-worker.mjs names, so a raised count follows', async () => {
  const { WorkerAgent } = await import('../public/worker-agent.mjs');
  const { ACCOUNTS } = await import('../public/machine-worker.mjs');
  const vol = tmp.path('agent-accounts');
  const last = accountDir(ACCOUNTS);
  mkdirSync(join(vol, last), { recursive: true });
  writeFileSync(join(vol, last, '.credentials.json'), '{}');
  let checked = 0;
  class FakeWorker {
    cfg = {};
    call() {}
  }
  const run = async () => ({ code: 0, out: `${vol}\n`, err: '' });
  const agent = new WorkerAgent({ config: { root: '/w', workers: 6, threads: 8, memory_gb: 24, disk_gb: 60 }, appUrl: 'http://x', token: 't', Worker: FakeWorker as never, accounts: { ACCOUNTS, accountDir }, run, exit: () => {} });
  Object.assign(agent.worker, { signedIn: { slots: [] }, readSignIns: async () => ({ slots: [{ n: ACCOUNTS, org: null }], github: true, why: null }), checkSignIn: async () => void checked++ });
  agent.at.signIn = 0;
  await agent.keepFacts();
  assert.equal(checked, 1, `a sign-in in ${last} (account ${ACCOUNTS}) is seen`);
});

// #2392: rootless podman's volume folder is unreadable from the agent's own user on some PCs (Windows WSL), though the
// sign-in is there: it is read from inside podman's user namespace instead.
test('a volume folder the agent cannot read from outside still shows its sign-ins, read inside podman', async () => {
  const gone = join(tmp.dir, `unreadable-${++n}`);
  const calls: string[][] = [];
  const w = new Worker({
    config: { root: join(tmp.dir, `w-${n}`), image: 'img' },
    appUrl: 'http://127.0.0.1:9',
    token: 't',
    run: async (_c: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'volume') return { code: 0, out: `${gone}\n`, err: '' };
      if (args[0] === 'unshare') return { code: 0, out: 'ok\ngh\ncred 2\norg 2 org-abc\ndone\n', err: '' };
      return { code: 1, out: '', err: '' };
    },
  });
  const got = await w.readSignIns();
  assert.deepEqual(got, { slots: [{ n: 2, org: 'org-abc', changed: null }], github: true, why: null });
  await w.checkSignIn();
  assert.equal(w.signedIn.now, true);
  assert.equal(w.signedIn.why, null);
  assert.ok(calls.some((a) => a[0] === 'unshare'));
});

test('a folder neither the agent nor podman can read says why, and a failed unshare falls back to reading it here', async () => {
  const dir = join(tmp.dir, `readable-${++n}`);
  mkdirSync(join(dir, accountDir(1)), { recursive: true });
  writeFileSync(join(dir, accountDir(1), '.credentials.json'), '{}');
  let there = dir;
  const w = new Worker({
    config: { root: join(tmp.dir, `w-${n}`), image: 'img' },
    appUrl: 'http://127.0.0.1:9',
    token: 't',
    run: async (_c: string, args: string[]) => (args[0] === 'volume' ? { code: 0, out: `${there}\n`, err: '' } : { code: 1, out: '', err: 'no unshare' }),
  });
  assert.deepEqual(
    (await w.readSignIns()).slots?.map((s) => s.n),
    [1],
    'unshare failing, the plain read still works',
  );
  there = join(tmp.dir, `file-${++n}`);
  writeFileSync(there, 'x');
  assert.equal((await w.readSignIns()).slots, null, 'a path that exists but can\'t be listed, with unshare failing, is not "signed out"');
  there = join(tmp.dir, 'nowhere');
  const got = await w.readSignIns();
  assert.equal(got.slots, null);
  assert.match(got.why ?? '', /can't be read from here/);
});

test('what the in-namespace read prints is parsed to slots, and a folder it could not enter to null', () => {
  assert.equal(parseSignIns(''), null);
  assert.equal(parseSignIns('ok\ncred 1\n'), null, 'a read cut short says nothing');
  assert.deepEqual(parseSignIns('ok\ndone\n'), { slots: [], github: false });
  assert.deepEqual(parseSignIns('ok\ncred 1\ncred 3\nat 3 1798000000\norg 3 x_y-1\ndone\n'), {
    slots: [
      { n: 1, org: null, changed: null },
      { n: 3, org: 'x_y-1', changed: 1_798_000_000_000 },
    ],
    github: false,
  });
});

test('the in-namespace script, run for real, reports sign-ins and org ids and never a token', async () => {
  const { execFileSync } = await import('node:child_process');
  const { SIGNIN_SH } = await import('../public/machine-worker.mjs');
  const home = join(tmp.dir, `sh-${++n}`);
  mkdirSync(join(home, '.claude-2'), { recursive: true });
  mkdirSync(join(home, '.config/gh'), { recursive: true });
  writeFileSync(join(home, '.config/gh/hosts.yml'), 'x');
  writeFileSync(join(home, '.claude-2', '.credentials.json'), 'SECRET-TOKEN');
  writeFileSync(join(home, '.claude-2', '.claude.json'), '{"oauthAccount":{"organizationUuid": "org-9"}}');
  utimesSync(join(home, '.claude-2', '.credentials.json'), 1_798_000_000, 1_798_000_000);
  const out = execFileSync('sh', ['-c', SIGNIN_SH, 'sh', home], { encoding: 'utf8' });
  assert.doesNotMatch(out, /SECRET/);
  assert.deepEqual(parseSignIns(out), { slots: [{ n: 2, org: 'org-9', changed: 1_798_000_000_000 }], github: true });
});

test('a login Claude Code blanked is said to be dead by both reads, and nothing else is', async () => {
  const { execFileSync } = await import('node:child_process');
  const { SIGNIN_SH } = await import('../public/machine-worker.mjs');
  const good = '"claudeAiOauth":{"accessToken":"a","refreshToken":"r"}';
  const cases: [string, boolean][] = [
    [BLANKED, true],
    [JSON.stringify(JSON.parse(BLANKED), null, 2), true],
    [`{${good}}`, false],
    [`{${good},"mcpOAuth":{"x":{"accessToken":"","refreshToken":""}}}`, false],
    ['{"claudeAiOauth":{"accessToken":"a","refreshToken":""}}', false],
    ['not json', false],
  ];
  for (const [text, dead] of cases) {
    const home = join(tmp.dir, `dead-${++n}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), text);
    const read = parseSignIns(execFileSync('sh', ['-c', SIGNIN_SH, 'sh', home], { encoding: 'utf8' }));
    for (const slots of [signedSlots(home), read?.slots]) assert.equal(!!slots?.[0].dead, dead, text);
  }
});
