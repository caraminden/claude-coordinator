import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { previewEnv } from '../src/previews.ts';
import { bootServer, REPO, tempRoot } from './helpers.ts';

// #3131: a test's own server skips SQLite's disk syncs, which held its boot past 20 s on a busy disk. The live server never does.
const tmp = tempRoot('db-sync-');
after(() => tmp.teardown());

/** The `synchronous` level (0 OFF, 1 NORMAL, 2 FULL) of each connection the server writes with, opened in a process started with `env`; `setup`: while a new file is set up. */
function levels(name: string, env: NodeJS.ProcessEnv) {
  const code = `
    import { DatabaseSync } from 'node:sqlite';
    import { StateDb, Store } from ${JSON.stringify(join(REPO, 'src/db.ts'))};
    // The level each file is at when its setup first writes it: the switch to WAL, or auto_vacuum before it.
    const setup = {}, exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (!sql.includes('journal_mode')) return exec.call(this, sql);
      for (const one of sql.split(';')) {
        const m = /PRAGMA (?:(\\w+)\\.)?(?:journal_mode|auto_vacuum) =/.exec(one);
        if (m) setup[m[1] ?? 'main'] ??= at(this, m[1] ?? 'main');
        exec.call(this, one);
      }
    };
    const at = (db, s) => db.prepare('PRAGMA ' + s + '.synchronous').get().synchronous;
    const path = process.argv[1];
    const store = new Store(path), writer = new Store(path, { writer: true }), state = new StateDb(store.statePath);
    const files = ['main', 'state', 'chat'];
    console.log(JSON.stringify({ setup, server: files.map((s) => at(store.db, s)), writer: files.map((s) => at(writer.db, s)), sessions: at(state['db'], 'main') }));`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code, tmp.path(`${name}.db`)], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } }));
}

test('without the test switch, every database the server writes keeps its syncs (NORMAL)', () => {
  assert.deepEqual(levels('live', {}), { setup: { main: 2, chat: 2, state: 2 }, server: [1, 1, 1], writer: [1, 1, 1], sessions: 1 });
  // Only exactly "1" turns them off.
  assert.deepEqual(levels('zero', { CITADEL_TEST_NO_SYNC: '0' }).server, [1, 1, 1]);
});

test("with it, none of them waits for the disk, from a new file's first write on", () => {
  assert.deepEqual(levels('test', { CITADEL_TEST_NO_SYNC: '1' }), { setup: { main: 0, chat: 0, state: 0 }, server: [0, 0, 0], writer: [0, 0, 0], sessions: 0 });
});

test("bootServer's servers run with it", async () => {
  const s = await bootServer();
  try {
    assert.ok(readFileSync(`/proc/${s.proc.pid}/environ`, 'utf8').split('\0').includes('CITADEL_TEST_NO_SYNC=1'));
  } finally {
    await s.stop();
  }
});

test("a test server's previews skip the syncs with it, and a live server's keep them", () => {
  const before = process.env.CITADEL_TEST_NO_SYNC;
  const given = () => previewEnv(1, '/x', 'p', 's').CITADEL_TEST_NO_SYNC;
  try {
    delete process.env.CITADEL_TEST_NO_SYNC;
    assert.equal(given(), undefined);
    process.env.CITADEL_TEST_NO_SYNC = '1';
    assert.equal(given(), '1');
  } finally {
    if (before === undefined) delete process.env.CITADEL_TEST_NO_SYNC;
    else process.env.CITADEL_TEST_NO_SYNC = before;
  }
});

test('nothing outside test/ turns the syncs off: not the live server, a deploy, the boot check or a dev copy', () => {
  const files = execFileSync('git', ['grep', '-lE', 'CITADEL_TEST_NO_SYNC|synchronous *= *OFF', '--', '.', ':!test', ':!docs', ':!*.json'], { cwd: REPO, encoding: 'utf8' }).trim().split('\n');
  // db-sync.ts reads it; previews.ts hands a test server's own on to its previews.
  assert.deepEqual(files, ['src/db-sync.ts', 'src/previews.ts']);
});
