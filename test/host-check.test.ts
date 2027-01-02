// The host_check tool's checks (#621): the database with its secrets masked, and a user unit's journal and status.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { spawn } from 'node:child_process';
import { Store } from '../src/db.ts';
import { SECRET } from '../src/db-view.ts';
import { hostCheck, hostCheckAnswer, MAX_OUTPUT, shotArgs } from '../src/host-check.ts';
import { slowJson } from '../src/http.ts';
import { runShipTool } from '../src/mcp-ship.ts';
import { turnStore } from '../src/pool-context.ts';
import { judge } from '../src/judges.ts';
import { judgeHash } from '../tools/judge-replays/pins.ts';
import { mcpOnce } from './mcp-agent.ts';

const root = mkdtempSync(join(tmpdir(), 'host-check-'));
after(() => rmSync(root, { recursive: true, force: true }));

const db = join(root, 'c.db');
const store = new Store(db);
const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
store.db.prepare("UPDATE users SET password_hash = 'scrypt$SALT$HASH', invite_hash = 'INVITE' WHERE id = ?").run(cara.id);
store.db.prepare("INSERT INTO credentials (user_id, kind, secret, meta, created_at, updated_at) VALUES (?, 'github', 'GHTOKEN', '{\"login\":\"x\"}', 1, 1)").run(cara.id);
store.putSecret('person', cara.id, 'SITE_PW', 'SEALED', cara.id);
store.setSetting('agent-nonce:7', { current: 'NONCE', previous: null });
store.setSetting('wake-when-live', [1]);
store.createMachine('box', 'MACHINEHASH', 'Cara', cara.id);
store.db.prepare("INSERT INTO contraptions (name, title, port, identity_public, identity_private, key_hash, keys_at, created_at) VALUES ('mandate', 'Mandate', 9100, 'PUB', 'PRIVKEY', 'KEYHASH', 1, 1)").run();
// Every column whose name says secret, in the schema the code makes today.
const secretish = (store.db.prepare("SELECT m.name AS t, p.name AS c FROM sqlite_schema m, pragma_table_info(m.name) p WHERE m.type = 'table'").all() as { t: string; c: string }[]).filter(({ c }) => /hash|secret|private|password|nonce|p256dh|^auth$|^endpoint$|^meta$|^token$/.test(c)).map(({ t, c }) => `${t}.${c}`);
store.db.close();

// Stand-ins that print what they were asked.
const echo = join(root, 'echo-args');
// `-g LONG` prints more than one answer holds.
writeFileSync(echo, `#!/bin/sh\ncase "$*" in *"-g LONG") echo FIRST; head -c 60000 /dev/zero | tr '\\0' x; echo; echo LAST; exit;; esac\necho "$(basename "$0") $*"\n`);
chmodSync(echo, 0o755);
const opts = { db, systemctl: echo, journalctl: echo };
const sql = (q: string) => hostCheck(opts, { what: 'db', sql: q });

test('the database reads as sqlite3 prints it, with every secret [hidden]', async () => {
  assert.equal(await sql('SELECT id, name, password_hash, invite_hash, admin FROM users'), 'id|name|password_hash|invite_hash|admin\n1|Cara|[hidden]|[hidden]|1');
  assert.equal(await sql('SELECT kind, secret, meta FROM credentials'), 'kind|secret|meta\ngithub|[hidden]|[hidden]');
  assert.equal(await sql("SELECT key, value FROM settings WHERE key IN ('agent-nonce:7', 'wake-when-live') ORDER BY key"), 'key|value\nagent-nonce:7|[hidden]\nwake-when-live|[1]');
  assert.equal(await sql('SELECT name, value FROM stored_secrets'), 'name|value\nSITE_PW|[hidden]');
  assert.equal(await sql('SELECT name, token_hash FROM machines'), 'name|token_hash\nbox|[hidden]');
  assert.equal(await sql('SELECT name, identity_public, identity_private, key_hash FROM contraptions'), 'name|identity_public|identity_private|key_hash\nmandate|PUB|[hidden]|[hidden]');
  assert.match(await sql('PRAGMA table_info(users)'), /password_hash/);
  assert.equal(await sql('SELECT 1 WHERE 0'), '(no rows)');
  // A statement sqlite refuses says so beside its text, so citadel-db can exit non-zero (#2539).
  const bad = { failed: false };
  assert.match(await hostCheck(opts, { what: 'db', sql: 'SELECT * FROM no_such_table' }, bad), /no such table/);
  assert.equal(bad.failed, true);
  const good: { failed?: boolean } = {};
  await hostCheck(opts, { what: 'db', sql: 'SELECT 1' }, good);
  assert.equal(good.failed, undefined);
  assert.deepEqual(await hostCheckAnswer(opts, { what: 'db', sql: 'SELECT 1 AS one' }), { output: 'one\n1' }, 'the route answers without failed');
  assert.equal((await hostCheckAnswer(opts, { what: 'db', sql: 'SELEC 1' })).failed, true);
});

test('the real tables, writes, ATTACH and setting pragmas are refused', async () => {
  for (const q of [
    'SELECT password_hash FROM main.users',
    'SELECT * FROM main.credentials',
    "SELECT value FROM main.settings WHERE key = 'agent-nonce:7'",
    'WITH x AS (SELECT * FROM main.users) SELECT * FROM x',
    'SELECT (SELECT secret FROM main.credentials)',
    'SELECT identity_private FROM main.contraptions',
    // A CTE named like a masking view must not pass for it (#621 review).
    'WITH settings AS (SELECT key, value FROM main.settings) SELECT * FROM settings',
    'WITH users AS (SELECT key, value FROM main.settings) SELECT * FROM users',
  ])
    assert.match(await sql(q), /prohibited|not authorized/, q);
  assert.doesNotMatch(await sql("SELECT group_concat(value) FROM settings, (SELECT 1) WHERE key LIKE 'agent-nonce:%'"), /NONCE/);
  for (const q of ["ATTACH '/etc/hostname' AS x", 'DELETE FROM tickets', 'UPDATE main.users SET admin = 1', 'PRAGMA journal_mode = DELETE', 'CREATE TABLE x (a)']) {
    assert.match(await sql(q), /not authorized|readonly|view/, q);
  }
  // Nothing changed.
  assert.equal(await sql('SELECT admin FROM users'), 'admin\n1');
});

test('every column named like a secret is masked, so a new one fails here until it is listed', () => {
  assert.ok(secretish.length >= 10, secretish.join(' '));
  assert.deepEqual(
    secretish.filter((tc) => !SECRET[tc.split('.')[0]]?.includes(tc.split('.')[1])),
    [],
  );
});

test('journal, status and units run the fixed commands; bad arguments say what to send', async () => {
  assert.equal(await hostCheck(opts, { what: 'journal', unit: 'claude-coordinator.service', lines: 5, since: '1 hour ago', grep: 'boot' }), 'echo-args --user --no-pager -o short-iso -n 5 -u claude-coordinator.service --since 1 hour ago -g boot');
  assert.equal(await hostCheck(opts, { what: 'status', unit: 'claude-coordinator' }), 'echo-args --user status --no-pager --lines=20 -- claude-coordinator');
  assert.equal(await hostCheck(opts, { what: 'units', unit: 'citadel-*' }), 'echo-args --user list-units --no-pager --all --plain -- citadel-*');
  for (const body of [{ what: 'status' }, { what: 'status', unit: 'x; rm -rf /' }, { what: 'journal', lines: 0 }, { what: 'journal', since: '$(id)' }, { what: 'db', sql: '' }, { what: 'shell' }]) {
    assert.throws(
      () => hostCheck(opts, body),
      (err: Error & { status: number }) => err.status === 400,
      JSON.stringify(body),
    );
  }
});

// A minion's worktree as judge-replay sees it: its own copy of the tool and record, the repo's src and replays.
const REPO = join(import.meta.dirname, '..');
const wt = join(root, 'wt');
mkdirSync(join(wt, 'tools'), { recursive: true });
mkdirSync(join(wt, 'test'));
copyFileSync(join(REPO, 'tools/judge-replay.ts'), join(wt, 'tools/judge-replay.ts'));
mkdirSync(join(wt, 'tools/judge-replays'));
for (const f of readdirSync(join(REPO, 'tools/judge-replays'))) symlinkSync(join(REPO, 'tools/judge-replays', f), join(wt, 'tools/judge-replays', f));
// A replay file for a judge src/judges.ts doesn't register: judge-replay itself refuses it.
writeFileSync(join(wt, 'tools/judge-replays/unregistered.ts'), 'export {};\n');
symlinkSync(join(REPO, 'src'), join(wt, 'src'));
writeFileSync(join(wt, 'test/judge-replays.json'), '{"other": {"hash": "kept"}}\n');
const worktree = { cwd: wt, env: { PATH: process.env.PATH ?? '', HOME: root } };

test("judge_replay runs the worktree's judge-replay --record over the database, and the record lands where judges.test.ts reads it", async () => {
  const out = await hostCheck({ ...opts, worktree }, { what: 'judge_replay', judge: 'container-relief', days: 2 });
  assert.match(out, /the last 2 days: read 0 container memory storms/);
  assert.match(out, /Recorded in test\/judge-replays\.json/);
  const recs = JSON.parse(readFileSync(join(wt, 'test/judge-replays.json'), 'utf8'));
  assert.deepEqual(recs.other, { hash: 'kept' }, "another judge's record is left alone");
  assert.equal(recs['container-relief'].hash, judgeHash(judge('container-relief')!, REPO));
  assert.equal(recs['container-relief'].days, 2);
  const refused = await hostCheck({ ...opts, worktree }, { what: 'judge_replay', judge: 'unregistered' });
  assert.match(refused, /No judge unregistered/);
  assert.equal(JSON.parse(readFileSync(join(wt, 'test/judge-replays.json'), 'utf8')).unregistered, undefined, 'an unregistered judge records nothing');
});

test('judge_replay refuses a bad judge, days or scheme, a judge with no replay, and a caller with no worktree', async () => {
  for (const [body, why] of [
    [{ what: 'judge_replay' }, /judge must be/],
    [{ what: 'judge_replay', judge: '../src/x' }, /judge must be/],
    [{ what: 'judge_replay', judge: 'container-relief', days: 0 }, /days must be/],
    [{ what: 'judge_replay', judge: 'container-relief', scheme: 'all' }, /scheme must be/],
    [{ what: 'judge_replay', judge: 'no-such-judge' }, /No replay for a judge no-such-judge/],
  ] as const) {
    await assert.rejects(hostCheck({ ...opts, worktree }, body), (err: Error & { status: number }) => err.status === 400 && why.test(err.message), JSON.stringify(body));
  }
  await assert.rejects(hostCheck(opts, { what: 'judge_replay', judge: 'container-relief' }), (err: Error & { status: number }) => err.status === 400 && /worktree has none/.test(err.message));
});

test('judge_replay waits for a slow judge: the flake counter’s 3 days take about 600 s (#2100)', async () => {
  // A stand-in replay that prints its parent, coreutils `timeout`, whose third argument is the limit it runs under.
  const slow = join(root, 'slow');
  mkdirSync(join(slow, 'tools/judge-replays'), { recursive: true });
  writeFileSync(join(slow, 'tools/judge-replay.ts'), "import { readFileSync } from 'node:fs';\nconsole.log(readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\\0')[3]);\n");
  writeFileSync(join(slow, 'tools/judge-replays/flake-counter.ts'), '');
  const out = await hostCheck({ ...opts, worktree: { cwd: slow, env: worktree.env } }, { what: 'judge_replay', judge: 'flake-counter' });
  // #2075 measured 201 s a day; at least 40% spare for a busy box.
  assert.ok(Number(out) >= 1.4 * 3 * 201, `stopped after ${out} s`);
});

test('a slow answer sends its headers before the work ends, so the caller’s fetch does not give up (#2100)', async (t) => {
  let finish!: (v: object) => void;
  const server = createServer((_req, res) => void slowJson(res, new Promise<object>((ok) => (finish = ok)), 10));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  finish({ output: 'done' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { output: 'done' });
});

test('host_check says so when its answer is cut off, as by a restart mid-replay (#2100)', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write(' ', () => res.destroy());
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const env = { COORDINATOR_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  await assert.rejects(
    turnStore.run({ env, cwd: root }, () => runShipTool('host_check', { what: 'judge_replay', judge: 'flake-counter' })),
    /cut off/,
  );
});

test('a replay killed by a signal says so under what it had printed, as when a restart stops both (#2100)', async () => {
  const killed = join(root, 'killed');
  mkdirSync(join(killed, 'tools/judge-replays'), { recursive: true });
  writeFileSync(join(killed, 'tools/judge-replay.ts'), "process.stdout.write('replay begins\\n', () => process.kill(process.pid, 'SIGTERM'));\n");
  writeFileSync(join(killed, 'tools/judge-replays/flake-counter.ts'), '');
  const out = await hostCheck({ ...opts, worktree: { cwd: killed, env: worktree.env } }, { what: 'judge_replay', judge: 'flake-counter' });
  assert.match(out, /^replay begins\n\(cut off by SIGTERM.*run it again\)$/);
});

test('host_check is offered on a container turn and a machine turn, not a host turn (#2539)', async () => {
  const env = { COORDINATOR_API: 'http://127.0.0.1:9', COORDINATOR_TOKEN: '7.sig', COORDINATOR_PROJECT: '1', COORDINATOR_TICKET: '7', COORDINATOR_ROLE: 'thread', TMPDIR: root };
  const tool = async (extra: Record<string, string>) => (await mcpOnce({ ...env, ...extra }, 'tools/list')).tools.find((t: { name: string }) => t.name === 'host_check') as { description: string } | undefined;
  assert.equal(await tool({}), undefined);
  assert.match((await tool({ COORDINATOR_CONTAINER: '1' }))!.description, /runs in a container/);
  const machine = await tool({ COORDINATOR_MACHINE_TURN: '1' });
  assert.ok(machine, 'a machine turn is offered host_check');
  assert.doesNotMatch(machine.description, /runs in a container|mounted read-only/);
  assert.match(machine.description, /citadel-db/);
  // judge_replay runs in perigee's copy of the worktree (ADR 0039), not the one a machine turn commits from.
  assert.doesNotMatch(machine.description, /judge_replay/);
  assert.match((await tool({ COORDINATOR_CONTAINER: '1' }))!.description, /judge_replay/);
  // A person's own login can put a container on a lent machine: the machine wins, as nothing is mounted there.
  assert.doesNotMatch((await tool({ COORDINATOR_CONTAINER: '1', COORDINATOR_MACHINE_TURN: '1' }))!.description, /runs in a container|mounted read-only/);
});

test('citadel-db sends its SQL as a db check with the turn token, prints the rows, and fails with the refusal or an unreachable server (#2539)', async (t) => {
  const asked: { auth?: string; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    asked.push({ auth: req.headers.authorization, body });
    const send = (status: number, data: object) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (req.url !== '/api/host-check') return send(404, { error: 'no route' });
    if (body.sql === 'refuse') return send(403, { error: 'Only a Citadel admin may read the database' });
    if (body.sql === 'typo') return send(200, { output: 'no such table: tickts', failed: true });
    if (body.sql === 'long') return send(200, { output: 'n\n1\n… cut after 1 rows to fit one answer: add a LIMIT' });
    send(200, { output: 'count(*)\n42' });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const run = (args: string[], env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string; err: string }>((ok) => {
      const p = spawn(join(import.meta.dirname, '..', 'tools', 'citadel-db'), args, { env: { PATH: process.env.PATH, ...env } });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => ok({ code, out, err }));
    });
  const env = { COORDINATOR_API: api, COORDINATOR_TOKEN: '7.sig' };
  assert.deepEqual(await run(['SELECT count(*) FROM tickets'], env), { code: 0, out: 'count(*)\n42\n', err: '' });
  assert.deepEqual(asked[0], { auth: 'Bearer 7.sig', body: { what: 'db', sql: 'SELECT count(*) FROM tickets' } });
  const refused = await run(['refuse'], env);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Only a Citadel admin may read the database/);
  assert.deepEqual(await run(['typo'], env), { code: 1, out: '', err: 'no such table: tickts\n' }, 'a statement sqlite refused fails, its message on stderr');
  assert.deepEqual(await run(['long'], env), { code: 0, out: 'n\n1\n… cut after 1 rows to fit one answer: add a LIMIT\n', err: 'citadel-db: not every row: cut after 1 rows to fit one answer: add a LIMIT\n' }, 'a cut shows when the rows go to a file (#3233)');
  const down = await run(['SELECT 1'], { ...env, COORDINATOR_API: 'http://127.0.0.1:9' });
  assert.equal(down.code, 1);
  assert.match(down.err, /couldn't reach the server/);
  assert.equal((await run([], env)).code, 2, 'no SQL is a usage error');
  assert.equal((await run(['SELECT', '1'], env)).code, 2, 'unquoted SQL is a usage error, not half a query');
  assert.match((await run(['SELECT 1'], {})).err, /no Citadel server here/);
  assert.equal(asked.length, 4);
});

test('a db read too long for one answer keeps its header and first whole rows and says it was cut; a journal keeps its tail (#3045)', async () => {
  // Each row is two lines, so a cut at any line would leave half a row.
  const rows = (n: number, width: number) => `WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < ${n}) SELECT n, printf('%.*c', ${width}, 'x') || char(10) || 'end' AS pad FROM r`;
  // 2,000 rows is over both limits.
  const out = await sql(rows(2000, 200));
  assert.ok(out.length <= MAX_OUTPUT);
  const lines = out.split('\n');
  assert.equal(lines[0], 'n|pad');
  assert.equal(lines[1], `1|${'x'.repeat(200)}`);
  assert.equal(lines.at(-2), 'end', 'the last row is whole');
  assert.match(lines.at(-1)!, /^… cut /);
  for (const hint of ['LIMIT', 'WHERE', 'sqlite3 -readonly']) assert.ok(lines.at(-1)!.includes(hint), hint);
  // One row longer than the whole answer still shows its start.
  const one = await sql(rows(1, 100_000));
  assert.ok(one.length <= MAX_OUTPUT);
  assert.match(one, /^n\|pad\n1\|x{1000}/);
  assert.match(one.split('\n').at(-1)!, /^… cut /);
  // The cut lands inside an emoji's two code units.
  assert.ok((await sql("SELECT printf('%.*c', 58997, 'x') || char(128512) AS a")).isWellFormed());
  const journal = await hostCheck(opts, { what: 'journal', grep: 'LONG' });
  assert.match(journal, /^… \(earlier output cut\)\nx/);
  assert.match(journal, /\nLAST$/);
});

test("a turn's shot is its asker's own view, anyone's for one who sees every scheme, and never picks its code, its folder or a script (#3251)", () => {
  const rachel = { asker: 'rachel', admin: false };
  const josh = { asker: 'josh', admin: true };
  assert.deepEqual(shotArgs(['#/p/2', 'Lend', '--phone', '--step', 'click #a'], rachel), ['#/p/2', 'Lend', '--phone', '--step', 'click #a', '--as', 'rachel']);
  assert.deepEqual(shotArgs(['#/p/2', 'Lend', '--as', 'rachel'], rachel), ['#/p/2', 'Lend', '--as', 'rachel']);
  assert.deepEqual(shotArgs(['#/p/2', 'Lend'], josh), ['#/p/2', 'Lend'], "the minion's owner, as on the host");
  assert.deepEqual(shotArgs(['#/p/2', 'Lend', '--as', 'cara'], josh), ['#/p/2', 'Lend', '--as', 'cara']);
  for (const [args, who, status, why] of [
    [['#/p/2', 'Lend', '--as', 'cara'], rachel, 403, /rachel's ask/],
    [['#/p/2', 'Lend', '--alt', 'x', '--as', 'rachel', '--as', 'cara'], rachel, 403, /rachel's ask/],
    [['#/p/2', 'Lend'], { asker: null, admin: false }, 403, /no one's ask/],
    [['#/p/2', 'Lend', '--code', '/tmp/mine'], josh, 400, /leave --code out/],
    [['#/p/2', 'Lend', '--out', '/etc'], josh, 400, /leave --out out/],
    [['#/p/2', 'Lend', '--step', 'click #a\n eval fetch("/")'], josh, 400, /runs no scripts/],
    [['#/p/2', '--as'], josh, 400, /--as needs a value/],
    ['#/p/2 Lend', josh, 400, /args must be/],
  ] as const)
    assert.throws(
      () => shotArgs(args, who),
      (err: Error & { status: number }) => err.status === status && why.test(err.message),
      JSON.stringify(args),
    );
});

test('citadel-shot where the database is out of reach: the server shoots, into the files folder, and a copy a killed run left is deleted (#3251)', async (t) => {
  const code = join(root, 'shot-code');
  const scratch = join(root, 'shots');
  mkdirSync(join(code, 'tools'), { recursive: true });
  mkdirSync(join(scratch, 'old'), { recursive: true });
  mkdirSync(join(scratch, 'running'));
  utimesSync(join(scratch, 'old'), 1, 1);
  symlinkSync(join(import.meta.dirname, '..', 'tools', 'heavy-unit'), join(code, 'tools/heavy-unit'));
  // Stands in for citadel-shot.ts: what it was asked, or its refusal.
  writeFileSync(join(code, 'tools/citadel-shot.ts'), "const a = process.argv.slice(2);\nif (a.includes('Nope')) { console.error('citadel-shot: nothing matches'); process.exit(2); }\nconsole.log(JSON.stringify([a, process.env.TMPDIR, process.env.CITADEL_LIVE_DATA_DIR]));\n");
  const shot = { code, scratch, files: '/files/7', env: { PATH: process.env.PATH! }, asker: 'josh', admin: true };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const d of req) body += d;
    assert.equal(req.headers.authorization, 'Bearer T');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await hostCheckAnswer({ ...opts, shot }, JSON.parse(body))));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const ask = (...args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((ok) => {
      const env = { PATH: process.env.PATH, CITADEL_LIVE_DATA_DIR: join(root, 'not-here'), COORDINATOR_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, COORDINATOR_TOKEN: 'T' };
      const p = spawn(join(import.meta.dirname, '..', 'tools', 'citadel-shot'), args, { env });
      let [out, err] = ['', ''];
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (c) => ok({ code: c, out, err }));
    });
  const good = await ask('#/p/2', 'Lend');
  assert.deepEqual([good.code, good.err], [0, '']);
  assert.deepEqual(JSON.parse(good.out), [['#/p/2', 'Lend', '--code', code, '--out', '/files/7/shots'], scratch, root]);
  assert.deepEqual(readdirSync(scratch), ['running']);
  assert.deepEqual(await ask('#/p/2', 'Nope'), { code: 2, out: '', err: 'citadel-shot: nothing matches\n' });
});
