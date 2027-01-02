// copy_app_data (#1884, src/app-copy.ts): a private, throwaway copy of an app's live data in the asking turn's own folder.
// Scratch DATA_DIRs only; a stand-in `claude -p` calls the route mid-turn with its own token, as the MCP tool does.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { copyRefusal, runCopy, sweepAppCopies } from '../src/app-copy.ts';
import { askerKey, Store } from '../src/db.ts';
import { copyText, type CopyResult } from '../src/mcp-text.ts';
import { GLOBAL_OWNER } from '../src/properties.ts';
import { fetchCopy } from '../src/mcp-apps.ts';
import { turnStore } from '../src/pool-context.ts';
import { agentEnv, mcpOnce } from './mcp-agent.ts';
import { bootServer, jsonLines, tempRoot, until, type Booted } from './helpers.ts';
import { pickRoot } from './shm-root.ts';

// In memory: node:sqlite's backup() syncs each copy and can't be told not to, about 500 in this file, which on a busy disk
// held a turn's copy past its 30 s (#3131). The writer below pauses 1 ms a write: with no disk to wait for, its log grew to 500 MB.
// 11 GiB: the route refuses a copy that leaves under 10 GiB free where it writes, so a machine with a smaller /dev/shm uses its disk.
const tmp = tempRoot('app-copy-', pickRoot('app-copy-', 11 * 1024 ** 3));
const root = tmp.dir;
const home = join(root, 'home');
const data = join(home, '.local/share/trips');
mkdirSync(join(data, 'sub'), { recursive: true });

const live = new DatabaseSync(join(data, 'trips.db'));
live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE a (n INTEGER); CREATE TABLE b (n INTEGER); INSERT INTO a VALUES (1); INSERT INTO b VALUES (1);');
const rows = (file: string, table = 'a') => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
};
const other = new DatabaseSync(join(data, 'sub', 'cache.sqlite'));
other.exec('CREATE TABLE a (n INTEGER); INSERT INTO a VALUES (1), (2);');
other.close();
writeFileSync(join(data, '.env'), 'KEY=SECRET');
writeFileSync(join(data, 'push.pem'), 'SECRET');
writeFileSync(join(data, 'sub', 'photo.txt'), 'hello');
mkdirSync(join(data, 'backups', '2026-11-23'), { recursive: true });
writeFileSync(join(data, 'backups', '2026-11-23', 'x.txt'), 'old');
writeFileSync(join(root, 'outside.txt'), 'outside');
symlinkSync(join(root, 'outside.txt'), join(data, 'link.txt'));

// Enough databases that a copy can be caught half way.
const big = join(home, '.local/share/big');
mkdirSync(big);
for (let i = 0; i < 1500; i++) copyFileSync(join(data, 'sub', 'cache.sqlite'), join(big, `${i}.db`));

let n = 0;
const scratch = () => join(root, `copy-${++n}`);
const copy = (over: { files?: boolean; paths?: string[]; there?: number; cap?: number; spare?: number; signal?: AbortSignal; from?: string; to?: string } = {}) => runCopy({ from: data, to: scratch(), files: false, cap: 10 * 1024 ** 3, spare: 0, ...over });
const tree = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile()).sort();

test('the databases are copied whole, rows still in the WAL included, and nothing else unless asked', async () => {
  const to = scratch();
  const before = tree(data);
  const r = await copy({ to });
  assert.deepEqual(tree(to), ['sub/cache.sqlite', 'trips.db']);
  assert.deepEqual(r.databases.map((d) => d.name).sort(), ['sub/cache.sqlite', 'trips.db']);
  assert.equal(rows(join(to, 'trips.db')), 1);
  assert.equal(rows(join(to, 'sub', 'cache.sqlite')), 2);
  assert.equal(statSync(to).mode & 0o777, 0o700);
  assert.equal(statSync(join(to, 'trips.db')).mode & 0o777, 0o600);
  assert.equal(r.files, 0);
  assert.deepEqual(tree(data), before, 'nothing is left in the live folder');
});

test('with files, the rest comes too, never .env, key files, links or backups/', async () => {
  const to = scratch();
  const r = await copy({ to, files: true });
  assert.deepEqual(tree(to), ['sub/cache.sqlite', 'sub/photo.txt', 'trips.db']);
  assert.equal(r.files, 1);
  assert.deepEqual(r.left_out.sort(), ['.env', 'backups', 'link.txt', 'push.pem']);
  assert.match(copyText('trips', { ...r, dir: to }), /left out .*\.env/);
});

test('a copy taken while the app writes is consistent', async () => {
  // Each transaction adds one row to both tables, so any copy of a single moment has as many in each; the rows never
  // leave the WAL (autocheckpoint is off), so a copy of the file alone would be stale.
  const file = join(root, 'busy', 'busy.db');
  mkdirSync(join(root, 'busy'));
  const seed = new DatabaseSync(file);
  seed.exec(
    'PRAGMA journal_mode = WAL; CREATE TABLE a (n INTEGER, pad TEXT); CREATE TABLE b (n INTEGER, pad TEXT); BEGIN; WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 20000) INSERT INTO a SELECT i, hex(zeroblob(500)) FROM c; INSERT INTO b SELECT * FROM a; COMMIT; PRAGMA wal_checkpoint(TRUNCATE);',
  );
  const writer = spawn(
    process.execPath,
    [
      '-e',
      `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(file)}, { timeout: 10000 }); db.exec('PRAGMA wal_autocheckpoint = 0'); let i = 0; const go = () => { db.exec("BEGIN; INSERT INTO a VALUES (0, 'x'); INSERT INTO b VALUES (0, 'x'); COMMIT"); if (++i === 50) console.log('going'); setTimeout(go, 1); }; go();`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  tmp.track(writer);
  try {
    await once(writer.stdout!, 'data');
    for (let i = 0; i < 3; i++) {
      const was = rows(file);
      const to = scratch();
      await copy({ from: join(root, 'busy'), to });
      const got = rows(join(to, 'busy.db'));
      assert.ok(got >= was, `${got} rows copied, ${was} were there before it started`);
      assert.equal(rows(join(to, 'busy.db'), 'b'), got);
      const db = new DatabaseSync(join(to, 'busy.db'));
      assert.deepEqual({ ...db.prepare('PRAGMA integrity_check').get() }, { integrity_check: 'ok' });
      db.close();
      rmSync(to, { recursive: true }); // timing-ok: the copy is done; about 45 MB each, in memory
    }
    assert.ok(rows(file) > 20050, 'the writer kept writing');
  } finally {
    const gone = once(writer, 'exit');
    writer.kill('SIGKILL');
    await gone;
    seed.close();
    rmSync(join(root, 'busy'), { recursive: true }); // timing-ok: its writer has exited
  }
});

test('too much data, too little disk, no databases and a folder that is not there are refused in plain words, leaving nothing', async () => {
  for (const [over, why] of [
    [{ cap: 10 }, /over the .* a copy may take/],
    [{ spare: 2 ** 60 }, /disk/],
    [{ from: join(data, 'backups') }, /no SQLite database/],
    [{ from: join(root, 'nope') }, /no data folder/],
  ] as const) {
    const to = scratch();
    await assert.rejects(copy({ ...over, to }), why);
    assert.equal(existsSync(to), false);
  }
});

test('a database is copied whatever its name; secret files and folders, and a file that cannot be read, are left out and named', async () => {
  const from = join(root, 'named');
  mkdirSync(join(from, 'secret-santa'), { recursive: true });
  mkdirSync(join(from, 'secrets'));
  for (const f of ['token-ledger.db', 'secret-santa/draws.db', 'secrets/vault.db']) copyFileSync(join(data, 'sub', 'cache.sqlite'), join(from, f));
  for (const f of ['api-token.txt', 'plain.txt', 'secret-santa/list.txt', 'shut.txt']) writeFileSync(join(from, f), 'x');
  chmodSync(join(from, 'shut.txt'), 0);
  const to = scratch();
  const r = await copy({ from, to, files: true });
  // Root (the cloud sweep's VM) reads a mode-0 file, so there it is copied like any other.
  const shut = process.getuid?.() === 0 ? ['shut.txt'] : [];
  assert.deepEqual(tree(to), ['plain.txt', 'secret-santa/draws.db', ...shut, 'token-ledger.db']);
  assert.deepEqual(
    r.left_out.sort(),
    ['api-token.txt', 'secret-santa/list.txt', 'secrets', 'shut.txt'].filter((f) => !shut.includes(f)),
  );
  assert.equal(r.files, 1 + shut.length);
});

// An app with more than one wants: two databases, clips, a cache, secrets in places a list could name.
const parts = join(root, 'parts');
for (const d of ['cache/chapters/1.00', 'cache/pages', 'clips', 'secrets', 'backups', 'keep/backups', 'mix']) mkdirSync(join(parts, d), { recursive: true });
for (const f of ['app.db', 'clips/index.db', 'mix/token-ledger.db', 'backups/old.db']) copyFileSync(join(data, 'sub', 'cache.sqlite'), join(parts, f));
for (const f of ['cast.json', 'cache/chapters/1.00/text.json', 'clips/a.mp3', 'secrets/x.txt', 'keep/backups/b.txt', 'mix/api-token.txt', 'mix/plain.txt', '.env', 'app.db-wal']) writeFileSync(join(parts, f), f === 'app.db-wal' ? '' : 'x');
writeFileSync(join(parts, 'cache', 'pages', 'big.bin'), Buffer.alloc(3 * 1024 ** 2));
writeFileSync(join(parts, 'clips', 'b.mp3'), Buffer.alloc(1024 ** 2));
symlinkSync(join(root, 'outside.txt'), join(parts, 'clips', 'link.txt'));
symlinkSync(join(parts, 'cache'), join(parts, 'short'));

test('with paths, only the folders and files named come, databases too, and only they count toward the limit', async () => {
  const to = scratch();
  const r = await copy({ from: parts, to, paths: ['cache/chapters', './clips/', 'clips/a.mp3', 'cast.json'], cap: 2 * 1024 ** 2 });
  assert.deepEqual(tree(to), ['cache/chapters/1.00/text.json', 'cast.json', 'clips/a.mp3', 'clips/b.mp3', 'clips/index.db']);
  assert.deepEqual([r.databases.map((d) => d.name), r.files, r.left_out], [['clips/index.db'], 4, ['clips/link.txt']]);
  assert.equal(r.bytes, 1024 ** 2 + 3 + statSync(join(parts, 'clips', 'index.db')).size);
  assert.match(copyText('parts', { ...r, dir: to }), /clips\/index\.db \(0\.1 MB\), and 4 other files \(1\.0 MB in all\)\./);
  // A folder named like a full copy takes it: its database, never its key files.
  const mixed = scratch();
  assert.deepEqual((await copy({ from: parts, to: mixed, paths: ['mix', 'keep'] })).left_out, ['mix/api-token.txt']);
  assert.deepEqual(tree(mixed), ['keep/backups/b.txt', 'mix/plain.txt', 'mix/token-ledger.db']);
});

test('a path that is missing, absolute, leads out or is always left out is named with why, and nothing is copied', async () => {
  for (const [path, why] of [
    ['clips/none.mp3', /clips\/none\.mp3 isn't in the app's data folder/],
    ['cast.json/x', /cast\.json\/x isn't in the app's data folder/],
    [join(parts, 'clips'), /\/clips is a full path/],
    ['../outside.txt', /\.\.\/outside\.txt leads out/],
    ['clips/../../outside.txt', /leads out/],
    ['.', /whole data folder/],
    ['secrets', /secrets is always left out/],
    ['secrets/x.txt', /secrets\/x\.txt is always left out \(secrets\/ is\)/],
    ['backups/old.db', /backups\/old\.db is always left out \(backups\/ is\)/],
    ['.env', /\.env is always left out/],
    ['mix/api-token.txt', /api-token\.txt is always left out/],
    ['clips/link.txt', /link\.txt is a link/],
    ['short/chapters', /goes through short, which is a link/],
    ['app.db-wal', /app\.db-wal is part of a database: name app\.db/],
  ] as const) {
    const to = scratch();
    await assert.rejects(copy({ from: parts, to, paths: ['cast.json', path] }), why);
    assert.equal(existsSync(to), false, path);
  }
  // A folder with only such files in it is named as a full copy names them, and holds nothing else back.
  mkdirSync(join(parts, 'conf'));
  writeFileSync(join(parts, 'conf', '.env'), 'x');
  const r = await copy({ from: parts, paths: ['cast.json', 'conf'] });
  assert.deepEqual([r.files, r.left_out], [1, ['conf/.env']]);
  await assert.rejects(copy({ from: parts, paths: ['conf'] }), /Nothing in those paths can be copied: they are empty, or hold only what is always left out \(conf\/\.env\)/);
  await assert.rejects(copy({ from: parts, paths: ['nope', '.env'] }), /nope isn't .*; \.env is always/, 'all the bad ones at once');
});

test('a database named by itself counts its log, and disk room counts only the paths named', async () => {
  const wal = statSync(join(data, 'trips.db-wal')).size;
  assert.ok(wal > 0);
  const r = await copy({ paths: ['trips.db'] });
  assert.equal(r.bytes, statSync(join(data, 'trips.db')).size + wal);
  assert.equal(r.files, 0);
  const to = scratch();
  await assert.rejects(copy({ from: parts, to, paths: ['cache'], there: 1024 ** 2 }), /Not enough disk on the computer this turn runs on: it can take 1\.0 MB .* this is 3\.0 MB/);
  assert.equal(existsSync(to), false);
  await copy({ from: parts, to, paths: ['cast.json'], there: 1024 ** 2 });
});

test('over the limit, the refusal names the biggest folders and points at paths', async () => {
  await assert.rejects(copy({ from: parts, files: true, cap: 1024 ** 2 }), /^Error: That is 4\.\d MB, over the 1\.0 MB a copy may take\. The biggest in it: cache\/ \(3\.0 MB\), clips\/ \(1\.0 MB\), .*Ask again with paths/);
  // One folder named and still too big: what is in it.
  await assert.rejects(copy({ from: parts, paths: ['cache'], cap: 1024 ** 2 }), /The biggest in it: cache\/pages\/ \(3\.0 MB\), cache\/chapters\/ \(/);
  await assert.rejects(copy({ from: parts, paths: ['cache/pages'], cap: 1024 ** 2 }), /The biggest in it: cache\/pages\/big\.bin \(3\.0 MB\)\./);
});

test('a copy stopped half way leaves nothing', async () => {
  const to = scratch();
  const stop = new AbortController();
  const p = copy({ from: big, to, signal: stop.signal });
  const stopped = assert.rejects(p);
  await until('the copy to begin', () => existsSync(to) && readdirSync(to).length > 0);
  assert.ok(readdirSync(to).length < readdirSync(big).length, 'it is not done');
  stop.abort();
  await stopped;
  assert.equal(existsSync(to), false);
});

test('copies a crash left are swept at the next start, and one begun since is not', async () => {
  const dir = join(root, 'swept');
  const copies = join(dir, 'run', 'app-copies');
  mkdirSync(join(copies, '7-100'), { recursive: true });
  mkdirSync(join(copies, '7-200'));
  await sweepAppCopies(dir, 200);
  assert.deepEqual(readdirSync(copies), ['7-200']);
  await sweepAppCopies(join(root, 'none-yet'));
});

test("only a home scheme's minion, on a member's ask, gets a copy", () => {
  const store = new Store(join(root, 'who.db'));
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const dana = store.createUser({ name: 'Dana', login: 'dana' });
  store.createProject('First', null, josh.id);
  const citadel = store.createProject('Citadel', null, dana.id);
  assert.equal(citadel.id, GLOBAL_OWNER);
  const trips = store.createProject('Trips', null, josh.id);
  const delve = store.createProject('Delve', null, josh.id);
  for (const [name, scheme] of [
    ['trips', trips.id],
    ['stray', null],
  ] as const)
    store.db.prepare("INSERT INTO contraptions (name, title, port, identity_public, identity_private, key_hash, keys_at, created_at, home_scheme) VALUES (?, ?, 9100, 'P', 'K', ?, 1, 1, ?)").run(name, name === 'trips' ? 'Trips' : 'Stray', name, scheme);
  const minion = (project: number) => store.createTicket({ project_id: project, title: 'x', permission_mode: 'default', created_by: 'x' });
  const ask = (project: number, person: number | null, app = 'trips') => {
    const t = minion(project);
    if (person !== null) store.setSetting(askerKey(t.id), person);
    return copyRefusal(store, t, app);
  };
  assert.equal(ask(trips.id, josh.id), null);
  assert.match(ask(delve.id, josh.id)!, /trips isn't one of this scheme's contraptions/);
  assert.match(ask(trips.id, josh.id, 'stray')!, /stray isn't one of this scheme's contraptions/);
  assert.match(ask(trips.id, josh.id, 'nope')!, /nope isn't one of this scheme's contraptions/);
  assert.match(ask(citadel.id, dana.id)!, /trips isn't one of this scheme's contraptions/);
  assert.match(ask(trips.id, null)!, /no one's ask/);
  // Seeing the scheme isn't being in it (Josh, 2026-11-25: "Any home scheme member"): an admin, and a Citadel member.
  assert.match(ask(trips.id, cara.id)!, /Cara isn't a member of Trips/);
  assert.match(ask(trips.id, dana.id)!, /Dana isn't a member of Trips/);
  store.db.prepare('UPDATE users SET disabled_at = 1 WHERE id = ?').run(josh.id);
  assert.match(ask(trips.id, josh.id)!, /no one's ask/);
  store.db.close();
});

// ---------- a real turn ----------

// Each turn runs the calls in plan.json, works on the copy it got, logs, and then ends or holds until it's stopped.
const fake = join(root, 'claude-fake');
writeFileSync(
  fake,
  `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
require('node:readline').createInterface({ input: process.stdin }).once('line', async () => {
  const plan = existsSync(${JSON.stringify(join(root, 'plan.json'))}) ? JSON.parse(readFileSync(${JSON.stringify(join(root, 'plan.json'))}, 'utf8')) : { apps: [] };
  const api = readFileSync(${JSON.stringify(join(root, 'api'))}, 'utf8');
  const out = [];
  for (const app of plan.apps) {
    const r = await fetch(api + '/api/app-copy/' + app, { method: 'POST', body: '{}', headers: { Authorization: 'Bearer ' + process.env.COORDINATOR_TOKEN, 'Content-Type': 'application/json' } });
    const data = await r.json();
    let migrated;
    if (r.ok) {
      const db = new DatabaseSync(data.dir + '/trips.db');
      db.exec('ALTER TABLE a ADD COLUMN extra; INSERT INTO a (n, extra) VALUES (2, 3)');
      migrated = db.prepare('SELECT count(*) AS n FROM a').get().n;
      db.close();
    }
    out.push({ status: r.status, data, migrated });
  }
  appendFileSync(${JSON.stringify(join(root, 'turns.jsonl'))}, JSON.stringify({ out, token: plan.hold && process.env.COORDINATOR_TOKEN }) + '\\n');
  if (plan.hold) return void setInterval(() => {}, 1000);
  if (plan.fail) process.exit(1);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }));
  process.exit(0);
});
`,
);
chmodSync(fake, 0o755);

type Out = { status: number; data: CopyResult & { dir: string; error?: string }; migrated?: number };
let srv: Booted;
let mine: { id: number; project_id: number };
let theirs: { id: number; project_id: number };
const idle = (id: number) =>
  until('the turn to end', async () => {
    const { ticket } = (await srv.call(`/api/tickets/${id}`)).data;
    return ticket.status !== 'running' && ticket.queued === 0;
  });
async function turn(t: { id: number }, plan: { apps: string[]; hold?: boolean; fail?: boolean }): Promise<Out[]> {
  writeFileSync(join(root, 'plan.json'), JSON.stringify(plan));
  const was = jsonLines(join(root, 'turns.jsonl')).length;
  await srv.call(`/api/tickets/${t.id}/messages`, { text: 'try the migration' });
  const out = await until('the turn', () => jsonLines(join(root, 'turns.jsonl')).length > was && jsonLines(join(root, 'turns.jsonl')).at(-1)!.out);
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ apps: [] }));
  return out;
}

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake, HOME: home } });
  tmp.track(srv.proc);
  writeFileSync(join(root, 'api'), srv.base);
  const p = (await srv.call('/api/projects', { name: 'Trips' })).data;
  const q = (await srv.call('/api/projects', { name: 'Delve' })).data;
  const c = await srv.call('/api/contraptions', { name: 'trips', title: 'Trips', port: await tmp.down(), home_scheme: p.id });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  assert.equal((await srv.call('/api/contraptions', { name: 'big', title: 'Big', port: await tmp.down(), home_scheme: p.id })).status, 201);
  mine = (await srv.call(`/api/projects/${p.id}/tickets`, { message: 'start' })).data;
  theirs = (await srv.call(`/api/projects/${q.id}/tickets`, { message: 'start' })).data;
  await idle(mine.id);
  await idle(theirs.id);
});
after(async () => {
  live.close();
  await tmp.teardown();
});

test('a turn migrates its copy, the live data is untouched, and the copy is gone once it ends', async () => {
  const [a, again] = await turn(mine, { apps: ['trips', 'trips'] });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.migrated, 2);
  assert.equal(again.migrated, 2, 'asking again starts over from the live data');
  assert.equal(again.data.dir, a.data.dir);
  await idle(mine.id);
  await until('the copy to go', () => !existsSync(a.data.dir));
  assert.equal(rows(join(data, 'trips.db')), 1);
  assert.deepEqual(readdirSync(join(srv.data, 'run', 'app-copies')), []);
  assert.match(JSON.stringify((await srv.call(`/api/tickets/${mine.id}/events`)).data), /Cara's turn took a private copy of the live data of Trips/);
});

test("the copy sits in the turn's own folder and goes when the turn fails or is stopped", async () => {
  const [failed] = await turn(mine, { apps: ['trips'], fail: true });
  assert.equal(failed.status, 200, JSON.stringify(failed.data));
  await idle(mine.id);
  await until('the failed turn’s copy to go', () => !existsSync(failed.data.dir));
  const [held] = await turn(mine, { apps: ['trips'], hold: true });
  assert.ok(held.data.dir.startsWith(join(srv.data, 'run', 'turns')), held.data.dir);
  assert.ok(existsSync(join(held.data.dir, 'trips.db')));
  await srv.call(`/api/tickets/${mine.id}/stop`, {});
  await until('the stopped turn’s copy to go', () => !existsSync(held.data.dir));
});

test('a turn stopped while its copy is under way leaves nothing', async () => {
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ apps: ['big'] }));
  await srv.call(`/api/tickets/${mine.id}/messages`, { text: 'try the migration' });
  const parts = join(srv.data, 'run', 'app-copies');
  await until('the copy to begin', () => existsSync(parts) && readdirSync(parts).length > 0);
  await srv.call(`/api/tickets/${mine.id}/stop`, {});
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ apps: [] }));
  await until('what it copied to go', () => readdirSync(parts).length === 0);
  await idle(mine.id);
  const turns = join(srv.data, 'run', 'turns');
  assert.ok(!readdirSync(turns).some((t) => existsSync(join(turns, t, 'app-copy'))), 'none was handed to the turn');
});

test('the tool itself answers with the folder and what it holds', async () => {
  await turn(mine, { apps: [], hold: true });
  const { token } = jsonLines(join(root, 'turns.jsonl')).at(-1)!;
  const r = await mcpOnce(agentEnv(srv.base, token, mine, 'thread', { COORDINATOR_HOME_CONTRAPTIONS: 'trips', TMPDIR: root }), 'tools/call', { name: 'copy_app_data', arguments: { app: 'trips' } }, tmp.track);
  assert.match(r.content[0].text, /^A private copy of trips's live data is in \S+\/app-copy\/trips: .*trips\.db \(/);
  assert.match(r.content[0].text, /It left out .*backups/);
  await srv.call(`/api/tickets/${mine.id}/stop`, {});
  await idle(mine.id);
});

test('the tool copies just the paths it is given, and says which one is wrong', async () => {
  await turn(mine, { apps: [], hold: true });
  const { token } = jsonLines(join(root, 'turns.jsonl')).at(-1)!;
  const ask = (args: object) => mcpOnce(agentEnv(srv.base, token, mine, 'thread', { COORDINATOR_HOME_CONTRAPTIONS: 'trips', TMPDIR: root }), 'tools/call', { name: 'copy_app_data', arguments: { app: 'trips', ...args } }, tmp.track);
  assert.match((await ask({ paths: ['sub/photo.txt'] })).content[0].text, /\/app-copy\/trips: no databases, and 1 other file \(/);
  assert.match((await ask({ paths: ['sub/nope'] })).content[0].text, /No copy was made\. sub\/nope isn't in the app's data folder/);
  for (const paths of ['sub', [], [1], [' ']]) assert.match((await ask({ paths })).content[0].text, /paths must be a list/);
  assert.match((await ask({ paths: ['x'.repeat(60_000)] })).content[0].text, /too long a list/);
  assert.match(JSON.stringify((await srv.call(`/api/tickets/${mine.id}/events`)).data), /a private copy of part of the live data of Trips/);
  await srv.call(`/api/tickets/${mine.id}/stop`, {});
  await idle(mine.id);
});

test('on a turn on another computer the copy is brought to the same path there, whole or not at all', async () => {
  const [made] = await turn(mine, { apps: ['trips'], hold: true });
  const { token } = jsonLines(join(root, 'turns.jsonl')).at(-1)!;
  // The other computer: the turn's folder as its worker keeps it, with no copy in it.
  const there = join(root, 'there');
  mkdirSync(there);
  const dir = join(there, 'app-copy', 'trips');
  const bring = (over: { dir?: string; api?: string } = {}) => turnStore.run({ env: { COORDINATOR_API: over.api ?? srv.base, COORDINATOR_TOKEN: token }, cwd: root }, () => fetchCopy('trips', over.dir ?? dir));
  await bring();
  await bring();
  assert.deepEqual(
    tree(there),
    tree(join(made.data.dir, '..')).map((f) => join('app-copy', f)),
  );
  assert.equal(rows(join(dir, 'trips.db')), 2);
  assert.deepEqual(readdirSync(join(there, 'app-copy')), ['trips']);

  // The whole archive, and the download's end only later: tar has gone by then, and the copy is whole.
  const tar = spawnSync('tar', ['-C', made.data.dir, '-cf', '-', '.']).stdout;
  const late = createServer((_req, res) => {
    res.writeHead(200);
    res.write(tar, () => void sleep(300).then(() => res.end()));
  }).listen(0, '127.0.0.1');
  await once(late, 'listening');
  await bring({ api: `http://127.0.0.1:${(late.address() as AddressInfo).port}` });
  late.close();
  assert.equal(rows(join(dir, 'trips.db')), 2);
  // Cut off half way: no part of it, nor an older copy that would be read as this one.
  const cut = createServer((_req, res) => {
    res.writeHead(200);
    res.write(Buffer.alloc(512), () => res.destroy());
  }).listen(0, '127.0.0.1');
  await once(cut, 'listening');
  await assert.rejects(bring({ api: `http://127.0.0.1:${(cut.address() as AddressInfo).port}` }), /did not reach this computer.*cut off/);
  cut.close();
  assert.deepEqual(readdirSync(join(there, 'app-copy')), []);
  // A turn that ended meanwhile: its folder is gone there and isn't made again, and the server sends nothing more.
  await assert.rejects(bring({ dir: join(root, 'ended', 'app-copy', 'trips') }), /did not reach/);
  assert.equal(existsSync(join(root, 'ended')), false);
  await srv.call(`/api/tickets/${mine.id}/stop`, {});
  await idle(mine.id);
  await assert.rejects(bring(), /did not reach this computer/);
});

test('the tool, on a turn on another computer, says what it can take before a copy is made, and hands back a folder it can read', async () => {
  await turn(mine, { apps: [], hold: true });
  const { token } = jsonLines(join(root, 'turns.jsonl')).at(-1)!;
  // The way home from there. That computer's turn folder is at the server's path, so here the answer names another.
  const away = join(root, 'away');
  mkdirSync(away);
  const asked: { there: number }[] = [];
  const way = createServer(async (req, res) => {
    let body = '';
    for await (const d of req) body += d;
    if (body) asked.push(JSON.parse(body));
    const r = await fetch(srv.base + req.url, { method: req.method, headers: { Authorization: req.headers.authorization!, 'Content-Type': 'application/json' }, ...(body ? { body } : {}) });
    const got = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status).end(body && r.ok ? JSON.stringify({ ...JSON.parse(got.toString()), dir: join(away, 'app-copy', 'trips') }) : got);
  }).listen(0, '127.0.0.1');
  await once(way, 'listening');
  const env = { COORDINATOR_HOME_CONTRAPTIONS: 'trips', COORDINATOR_MACHINE_TURN: '1', TMPDIR: root };
  const r = await mcpOnce(agentEnv(`http://127.0.0.1:${(way.address() as AddressInfo).port}`, token, mine, 'thread', env), 'tools/call', { name: 'copy_app_data', arguments: { app: 'trips', paths: ['trips.db'] } }, tmp.track);
  way.close();
  assert.ok(r.content[0].text.includes(`is in ${join(away, 'app-copy', 'trips')}: trips.db (`), r.content[0].text);
  assert.deepEqual(tree(away), ['app-copy/trips/trips.db']);
  const disk = statfsSync(root);
  // 10 GB less than is free, give or take what else writes here; and the server holds the copy to it.
  assert.ok(asked[0].there < disk.bavail * disk.bsize - 8 * 1024 ** 3, String(asked[0].there));
  const full = await fetch(srv.base + '/api/app-copy/trips', { method: 'POST', body: JSON.stringify({ there: 1 }), headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
  assert.match(((await full.json()) as { error: string }).error, /No copy was made\. Not enough disk on the computer this turn runs on/);
  await srv.call(`/api/tickets/${mine.id}/stop`, {});
  await idle(mine.id);
});

test("another scheme's minion is refused", async () => {
  const [r] = await turn(theirs, { apps: ['trips'] });
  assert.equal(r.status, 403);
  assert.match(r.data.error!, /trips isn't one of this scheme's contraptions/);
});

test("a minion whose scheme has an app has the tool; one in a scheme without, or a Taskmaster, hasn't", async () => {
  const names = async (role: string, apps?: string) => (await mcpOnce(agentEnv(srv.base, 'x', mine, role, { COORDINATOR_HOME_CONTRAPTIONS: apps, TMPDIR: root }), 'tools/list', {}, tmp.track)).tools.map((t: { name: string }) => t.name);
  assert.ok((await names('thread', 'trips')).includes('copy_app_data'));
  assert.ok(!(await names('thread')).includes('copy_app_data'));
  assert.ok(!(await names('coordinator', 'trips')).includes('copy_app_data'));
});
