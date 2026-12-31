import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { commandBox } from '../src/command-box.ts';
import { databaseFolder, missingDatabase } from '../src/db-home.ts';
import { hostOps, moveToNoCow, ON_ANOTHER_DRIVE } from '../src/db-nocow.ts';
import { Store } from '../src/db.ts';
import { openersOf } from '../src/loop-lag.ts';
import { tripwire, type TripwireConfig } from '../src/tripwire.ts';
import { credentialDenies } from '../src/turn-launch.ts';
import { bootServer, tempRoot } from './helpers.ts';

// #3186: the live databases move to another drive inside one restart, and everything that knew the old names still works.
const tmp = tempRoot('move-databases-');
const drive = mkdtempSync('/dev/shm/move-databases-'); // a drive of its own, as /data is
after(() => {
  rmSync(drive, { recursive: true, force: true }); // timing-ok: plain files a finished test made, on a drive tempRoot doesn't use
  return tmp.teardown();
});
const NAMES = ['coordinator.db', 'events.db', 'state.db'];
const TOOL = join(import.meta.dirname, '../tools/move-databases.sh');
const health = createServer((_, res) => res.end('{"ok":true,"interruptible":0}'));
await tmp.serve(health);

let n = 0;
/** A data folder with three databases as a stopped server leaves them, and a systemctl whose restart runs the drop-in's step. */
function box() {
  const root = join(tmp.dir, String(++n));
  const data = join(root, 'data');
  const live = join(root, 'live');
  const bin = join(root, 'bin');
  const there = join(drive, String(n), 'citadel');
  for (const d of [data, live, bin, join(drive, String(n))]) mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', live]);
  writeFileSync(join(bin, 'systemctl'), `#!/bin/bash\necho "$*" >>"${root}/calls"\ncase "$2" in show) echo inactive ;; restart) c=$(sed -n 's/^ExecStartPre=-//p' "$XDG_RUNTIME_DIR/systemd/user/$3.d/move-databases.conf"); $c >/dev/null ;; esac\nexit 0\n`);
  chmodSync(join(bin, 'systemctl'), 0o755);
  const store = new Store(join(data, 'coordinator.db'));
  store.setSetting('before', 1);
  store.db.exec("WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM i WHERE x < 30) INSERT INTO state.claude_state (path, project_id, ticket_id, size, mtime, data) SELECT x, 1, 1, 1, 1, 'x' FROM i");
  store.db.exec("WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM i WHERE x < 30) INSERT INTO deliveries (project_id, kind, to_kind, to_id, when_kind, set_by, created_at, updated_at) SELECT 1, 'x', 'x', x, 'x', 'x', 1, 1 FROM i");
  store.db.close();
  let limit = '60';
  let url = `http://127.0.0.1:${(health.address() as AddressInfo).port}`;
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) =>
      execFile(
        TOOL,
        args,
        {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: root,
            DATA_DIR: data,
            XDG_RUNTIME_DIR: join(root, 'run'),
            MOVE_LIVE: live,
            MOVE_URL: url,
            MOVE_HEALTHY_WAIT: '1',
            MOVE_ANSWER_WAIT: '1',
            MOVE_OPEN_WAIT: limit === '1' ? '30' : '1',
            MOVE_LIMIT: limit,
          },
        },
        (err, stdout, stderr) => done({ code: err ? Number(err.code) : 0, out: stdout + stderr }),
      ),
    );
  /** Fail cmp on the named database, after its copy is made. */
  const breakCompare = (name: string) => {
    writeFileSync(join(bin, 'cmp'), `#!/bin/bash\ncase "$1" in */${name}) echo differs; exit 1 ;; esac\nexec /usr/bin/cmp "$@"\n`);
    chmodSync(join(bin, 'cmp'), 0o755);
  };
  const shorten = () => void (limit = '1');
  /** Citadel answers nobody. */
  const down = () => void (url = 'http://127.0.0.1:1');
  const dropins = () => readdirSync(join(root, 'run/systemd/user/claude-coordinator.service.d'));
  return { root, data, there, run, shorten, down, breakCompare, dropins };
}
const settings = (db: string) => {
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    return (d.prepare('SELECT key FROM settings ORDER BY key').all() as { key: string }[]).map((r) => r.key).filter((k) => ['before', 'since'].includes(k));
  } finally {
    d.close();
  }
};
const real = (dir: string) => NAMES.map((f) => lstatSync(join(dir, f)).isFile());

test('moves the three databases, leaves links and the old files, and comes back with what was written since', async () => {
  const b = box();
  const r = await b.run(b.there);
  assert.equal(r.code, 0, r.out);
  for (const f of NAMES) for (const s of ['', '-wal', '-shm']) assert.equal(readlinkSync(join(b.data, f + s)), join(b.there, f + s));
  assert.equal(statSync(b.there).mode & 0o777, 0o700);
  for (const f of NAMES) assert.equal(statSync(join(b.there, f)).mode & 0o777, 0o600);
  const [kept] = readdirSync(join(b.data, 'backups/before-move'));
  assert.deepEqual(real(join(b.data, 'backups/before-move', kept)), [true, true, true]);
  assert.deepEqual(b.dropins(), [], 'the extra step is gone from the service');

  // Cut off between a database's link and its log's, and run again.
  for (const s of ['-wal', '-shm']) rmSync(join(b.data, `state.db${s}`));
  assert.equal((await b.run(b.there)).code, 0);
  for (const s of ['-wal', '-shm']) assert.equal(readlinkSync(join(b.data, `state.db${s}`)), join(b.there, `state.db${s}`));

  const store = new Store(join(b.data, 'coordinator.db'));
  store.setSetting('since', 1);
  assert.ok(statSync(join(b.there, 'coordinator.db-wal')).size > 0, 'the log is on the new drive');
  assert.ok(statSync(join(b.data, 'coordinator.db-wal')).size > 0, 'and the old name reads it');
  store.db.close();

  const back = await b.run('--back');
  assert.equal(back.code, 0, back.out);
  assert.deepEqual(real(b.data), [true, true, true]);
  assert.deepEqual(settings(join(b.data, 'coordinator.db')), ['before', 'since']);
  assert.ok(!NAMES.some((f) => ['-wal', '-shm'].some((s) => lstatSync(join(b.data, f + s), { throwIfNoEntry: false })?.isSymbolicLink())));
  assert.equal(databaseFolder(b.data), null);
});

test('a copy that does not match moves nothing and deletes nothing, there or back', async () => {
  const b = box();
  b.breakCompare('events.db');
  const r = await b.run(b.there);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(real(b.data), [true, true, true]);
  assert.deepEqual(readdirSync(b.there), []);
  assert.deepEqual(b.dropins(), []);

  rmSync(join(b.root, 'bin/cmp'));
  assert.equal((await b.run(b.there)).code, 0);
  b.breakCompare('state.db');
  assert.equal((await b.run('--back')).code, 1);
  assert.deepEqual(real(b.there), [true, true, true], 'the only copies stay');
  assert.deepEqual(settings(join(b.data, 'coordinator.db')), ['before']);
  assert.ok(!readdirSync(b.data).some((f) => f.endsWith('.moving')));
});

test('the old files may go only once the live ones and a nightly backup made since are whole too', async () => {
  const b = box();
  assert.match((await b.run('--check')).out, /nothing to check/);
  assert.equal((await b.run(b.there)).code, 0);
  const early = await b.run('--check');
  assert.equal(early.code, 1, early.out);
  assert.match(early.out, /state\.db: no nightly backup since the move yet/);

  const nightly = (f: string) => join(b.data, 'backups', f.replace('.db', '-2026-12-31.db'));
  for (const f of NAMES) {
    const d = new DatabaseSync(join(b.data, f));
    d.exec(`VACUUM INTO '${nightly(f)}'`);
    d.close();
  }
  const ok = await b.run('--check');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /can go, once a person says so/);

  // Rows Citadel clears by itself are named, and hold nothing back.
  const c = new DatabaseSync(join(b.data, 'coordinator.db'), { timeout: 30_000 });
  c.exec('DELETE FROM deliveries');
  c.close();
  const shrank = await b.run('--check');
  assert.equal(shrank.code, 0, shrank.out);
  assert.match(shrank.out, /deliveries had 30 rows and the live file has 0[^]*some tables have fewer rows/);

  // Rows gone from the live file: the sessions are what only the old one still has.
  const s = new DatabaseSync(join(b.data, 'state.db'), { timeout: 30_000 });
  s.exec('DELETE FROM claude_state');
  s.close();
  const emptied = await b.run('--check');
  assert.equal(emptied.code, 1, emptied.out);
  assert.match(emptied.out, /state\.db: claude_state had 30 rows and the live file has 0[^]*keep the old files/);

  // A table the live file lost, and a backup that is not whole.
  const d = new DatabaseSync(join(b.data, 'coordinator.db'), { timeout: 30_000 });
  d.exec('DROP TABLE settings');
  d.close();
  writeFileSync(nightly('events.db'), 'not a database');
  const bad = await b.run('--check');
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /coordinator\.db: the live file has no table settings/);
  assert.match(bad.out, /events\.db: the nightly file FAILS/);
  assert.match(bad.out, /keep the old files/);
});

test('the databases come back even when Citadel can no longer start', async () => {
  const b = box();
  assert.equal((await b.run(b.there)).code, 0);
  b.down();
  assert.match((await b.run(b.there)).out, /unknown number of running turns/, 'moving there waits for a Citadel that answers');
  const back = await b.run('--back');
  assert.match(back.out, /moved coordinator\.db events\.db state\.db[^]*Citadel hasn't answered yet/);
  assert.deepEqual(real(b.data), [true, true, true]);
});

test('a database another process has open stays put', async () => {
  const b = box();
  const tail = tmp.track(spawn('tail', ['-f', join(b.data, 'state.db'), '/etc/hostname'], { stdio: ['ignore', 'pipe', 'ignore'] }));
  await once(tail.stdout!, 'data');
  const r = await b.run(b.there);
  assert.equal(r.code, 1);
  assert.match(r.out, /state\.db is still open in another process/);
  assert.deepEqual(real(b.data), [true, true, true]);

  // Still waiting for it when its time is up: that is no move either, whatever the last command's exit was.
  b.shorten();
  const late = await b.run(b.there);
  assert.equal(late.code, 1, late.out);
  assert.match(late.out, /ran out of its 1 s[^]*the move didn't finish/);
  assert.deepEqual(real(b.data), [true, true, true]);
  assert.deepEqual(readdirSync(b.there), []);
  tail.kill();
});

test('files an interrupted run left there are set aside, their old log too', async () => {
  const b = box();
  mkdirSync(b.there);
  writeFileSync(join(b.there, 'events.db'), 'old');
  writeFileSync(join(b.there, 'events.db-wal'), 'old log');
  const r = await b.run(b.there);
  assert.equal(r.code, 0, r.out);
  const left = readdirSync(b.there).find((f) => f.startsWith('leftover-'))!;
  assert.deepEqual(readdirSync(join(b.there, left)).sort(), ['events.db', 'events.db-wal']);
  assert.ok(!existsSync(join(b.there, 'events.db-wal')));
});

test('refuses a folder on the same drive, or on a drive that is not there', async () => {
  const b = box();
  assert.match((await b.run(join(b.root, 'elsewhere'))).out, /same drive/);
  assert.match((await b.run('/not-mounted/cara/citadel')).out, /isn't there/);
  assert.deepEqual(real(b.data), [true, true, true]);
});

test('the server does not start, or make a database, when the drive is missing', async () => {
  const root = mkdtempSync(join(tmp.dir, 'boot-'));
  const data = join(root, 'data');
  const there = join(drive, 'gone');
  mkdirSync(data);
  mkdirSync(there); // the folder is there and the files are not: SQLite would make them
  assert.equal(missingDatabase(data), null);
  for (const f of NAMES) symlinkSync(join(there, f), join(data, f));
  const log = join(root, 'log');
  await assert.rejects(bootServer({ root, log }));
  assert.match(readFileSync(log, 'utf8'), /coordinator\.db leads to .*gone\/coordinator\.db, which isn't there/);
  assert.deepEqual(readdirSync(there), []);
});

test('the guards and the watchers follow the databases', async () => {
  const data = join(tmp.dir, 'guarded');
  const there = join(drive, 'guarded');
  mkdirSync(data);
  mkdirSync(there);
  const cfg: TripwireConfig = { home: '/home/u', data, checkout: '/home/u/live', project: 2, claudeConfig: '/home/u/.claude', deployScript: false, ask: true, env: {} };
  const bash = (command: string) => tripwire({ tool_name: 'Bash', tool_input: { command, description: 'Try the guard on the databases, as #3186 asks' }, cwd: '/tmp' }, cfg);
  const db = join(there, 'coordinator.db');
  for (const f of NAMES) {
    writeFileSync(join(there, f), '');
    symlinkSync(join(there, f), join(data, f));
  }
  const calls = [`rm ${db}`, `rm -rf ${there}`, `rm -rf ${drive}`, `cp /tmp/x ${db}`, `echo > ${db}-wal`, `sqlite3 ${join(there, 'state.db')} "select 1"`, `sqlite3 -readonly ${db} "select * from credentials"`, `rm -rf ${drive}/$(cat x)`];
  for (const c of calls) assert.ok(bash(c), c);
  // As the same call on the data folder is answered: neither can be approved on a card.
  assert.equal(bash(`rm ${db}`)!.ask, bash(`rm ${join(data, 'coordinator.db')}`)!.ask);
  assert.equal(bash(`sqlite3 -readonly ${db} "select id from tickets"`), null);

  const folder = { reads: { dirs: [drive], closed: [], git: [], trees: [] }, data, repo: null, own: [], tmp: '/tmp/t', configDir: '/c', sessions: '/s', pin: '/p' };
  assert.ok(commandBox(folder).closed.includes(there));
  const denies = credentialDenies('/home/u', '/home/u/.claude', data);
  for (const f of [`${there}/state.db*`, `${there}/before-move/*/state.db*`, `${there}/leftover-*/state.db*`, `${data}/backups/before-move/*/state.db*`]) assert.ok(denies.includes(`Read(/${f})`), f);
  assert.equal(moveToNoCow(join(data, 'coordinator.db'), hostOps).note, ON_ANOTHER_DRIVE);
  assert.ok(lstatSync(join(data, 'coordinator.db')).isSymbolicLink());

  const tail = tmp.track(spawn('tail', ['-f', join(data, 'events.db'), '/etc/hostname'], { stdio: ['ignore', 'pipe', 'ignore'] }));
  await once(tail.stdout!, 'data');
  assert.ok((await openersOf([join(data, 'events.db')])).some((l) => l.startsWith(`${tail.pid} `)));
  tail.kill();
});
