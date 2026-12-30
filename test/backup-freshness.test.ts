// Backup freshness (#1142): what the Status line and the watchdog's push read.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { backupProblems, readBackups } from '../src/backup-freshness.ts';

const root = mkdtempSync(join(tmpdir(), 'freshness-'));
after(() => rmSync(root, { recursive: true, force: true }));
const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-19T20:00:00Z');
const apps = [
  { name: 'mandate', title: 'Mandate' },
  { name: 'voice', title: 'Voice' },
  { name: 'quiet', title: 'Quiet' },
];

async function world(dbAgeH: number | null, pulledAgoH: number | null, mandateDay: string | null, voiceDay: string | null, setAgoH: number | null = pulledAgoH === null ? null : 5) {
  const dir = mkdtempSync(join(root, 'w-'));
  const data = join(dir, 'data');
  mkdirSync(join(data, 'backups'), { recursive: true });
  const age = (f: string, h: number) => utimesSync(f, new Date(NOW - h * HOUR), new Date(NOW - h * HOUR));
  if (dbAgeH !== null) {
    const f = join(data, 'backups', 'coordinator-2026-11-19.db');
    writeFileSync(f, 'x'.repeat(2048));
    age(f, dbAgeH);
  }
  if (pulledAgoH !== null || setAgoH !== null) mkdirSync(join(data, 'offbox'));
  if (pulledAgoH !== null) {
    const f = join(data, 'offbox', '.pulled');
    writeFileSync(f, '');
    age(f, pulledAgoH);
  }
  if (setAgoH !== null) {
    const f = join(data, 'offbox', 'SHA256SUMS');
    writeFileSync(f, '');
    age(f, setAgoH);
  }
  for (const [name, day] of [
    ['mandate', mandateDay],
    ['voice', voiceDay],
  ] as const) {
    if (!day) continue;
    mkdirSync(join(dir, '.local/share', name, 'backups', day), { recursive: true });
    writeFileSync(join(dir, '.local/share', name, 'backups', day, `${name}.db`), 'x');
  }
  return readBackups(data, dir, apps, NOW);
}

test('a good night reads clean and lists every app yes or no', async () => {
  const b = await world(5, 6, '2026-11-19', null);
  assert.equal(b.db?.size, 2048);
  assert.deepEqual(
    b.apps.map((a) => [a.name, a.ok, a.day]),
    [
      ['mandate', true, '2026-11-19'],
      ['voice', false, null],
      ['quiet', false, null],
    ],
  );
  assert.deepEqual(backupProblems(b, NOW), [], 'an app that never wrote one is "no", not an alert');
});

test('a day-old database backup, a quiet off-box pull and a stopped app are each named', async () => {
  assert.deepEqual(backupProblems(await world(30, 6, '2026-11-19', null), NOW), ['the database backup is 30 h old']);
  assert.deepEqual(backupProblems(await world(5, 40, '2026-11-19', null), NOW), ['the off-box copy was last pulled 40 h ago']);
  assert.deepEqual(backupProblems(await world(5, null, '2026-11-19', '2026-11-16'), NOW), ['Voice last wrote a backup on 2026-11-16'], 'never pulled is not a miss yet');
  assert.deepEqual(backupProblems(await world(null, null, null, null), NOW), ['no database backup on disk']);
});

test('a fresh pull of an off-box set that stopped being made is a miss (B1): the list touches .pulled every night', async () => {
  // backup.sh's state-db check or offbox.sh exiting 1 leaves SHA256SUMS behind while the desktop keeps listing it.
  assert.deepEqual(backupProblems(await world(5, 6, '2026-11-19', null, 30), NOW), ['the off-box set was last made 30 h ago']);
  assert.deepEqual(backupProblems(await world(5, null, '2026-11-19', null, 30), NOW), ['the off-box set was last made 30 h ago'], 'made but never pulled still says the set is old');
  assert.equal((await world(5, 6, null, null, 7)).setAt, NOW - 7 * HOUR);
  assert.equal((await world(5, null, null, null)).setAt, null, 'no off-box folder: not set up here');
  assert.deepEqual(backupProblems(await world(5, 6, '2026-11-19', null, null), NOW), ['the off-box set is missing (no SHA256SUMS)'], 'pulled, but the list it reads is gone');
});

test('an app whose dated folders hold nothing the off-box copy takes is a problem, not a backup (#3119)', async () => {
  const dir = mkdtempSync(join(root, 'nothing-'));
  const backups = (app: string, ...parts: string[]) => join(dir, '.local/share', app, 'backups', ...parts);
  mkdirSync(backups('mandate', '2026-11-19', 'sub'), { recursive: true }); // only a subfolder
  writeFileSync(backups('mandate', '2026-11-19', 'sub', 'm.db'), 'x');
  mkdirSync(backups('voice', '2026-11-19'), { recursive: true }); // only what the copy leaves out
  for (const f of ['.hidden', 'v.db-wal', 'v.db.tmp', 'has space.db']) writeFileSync(backups('voice', '2026-11-19', f), 'x');
  symlinkSync(backups('mandate', '2026-11-19', 'sub', 'm.db'), backups('voice', '2026-11-19', 'link.db'));
  // No dated folder at all: a file named like a day, and a link to a folder with files, as offbox.sh skips both.
  mkdirSync(backups('quiet'), { recursive: true });
  writeFileSync(backups('quiet', '2026-11-19'), 'x');
  symlinkSync(backups('mandate', '2026-11-19', 'sub'), backups('quiet', '2026-11-18'));
  const b = await readBackups(dir, dir, apps, NOW);
  assert.deepEqual(
    b.apps.map((a) => [a.name, a.ok, a.day, a.empty ?? false]),
    [
      ['mandate', false, null, true],
      ['voice', false, null, true],
      ['quiet', false, null, false],
    ],
  );
  const why = 'has nothing to copy in its backup folders (files must sit directly in the day folder)';
  assert.deepEqual(backupProblems(b, NOW).slice(1), [`Mandate ${why}`, `Voice ${why}`]);
});

test('a newest day with nothing to copy is not the last backup: the older day with files is (#3119)', async () => {
  const dir = mkdtempSync(join(root, 'newest-'));
  const backups = (...parts: string[]) => join(dir, '.local/share/mandate/backups', ...parts);
  mkdirSync(backups('2026-11-19', 'sub'), { recursive: true });
  mkdirSync(backups('2026-11-16'));
  writeFileSync(backups('2026-11-16', 'm.db'), 'x');
  const b = await readBackups(dir, dir, apps.slice(0, 1), NOW);
  assert.deepEqual(backupProblems(b, NOW).slice(1), ['Mandate last wrote a backup on 2026-11-16']);
});

/** Files made from here on have a later creation time than everything before: the disk's clock moves in steps of a few ms. */
function laterOnDisk(dir: string) {
  const born = (n: number) => {
    const f = join(dir, `.tick-${n}`);
    writeFileSync(f, '');
    return statSync(f).birthtimeMs;
  };
  const from = born(0);
  for (let n = 1; born(n) <= from; n++) assert.ok(n < 100_000, 'the disk under the temp folder records no creation times');
}

test('empty day folders are a problem only for an app that had data when the newest was made (#3127)', async () => {
  const dir = mkdtempSync(join(root, 'new-app-'));
  const app = (name: string, ...parts: string[]) => join(dir, '.local/share', name, ...parts);
  const names = ['before', 'after', 'nothing', 'subfolder', 'unreadable'];
  mkdirSync(app('before', 'people'), { recursive: true });
  laterOnDisk(dir);
  for (const day of ['2026-11-18', '2026-11-19']) for (const n of names) mkdirSync(app(n, 'backups', day), { recursive: true });
  mkdirSync(app('subfolder', 'backups', '2026-11-18', 'sub')); // its job did copy something, to the wrong place
  laterOnDisk(dir);
  // A write after the backup must not make old data look new.
  writeFileSync(app('before', 'people', 'a.db'), 'x');
  for (const n of ['after', 'subfolder', 'unreadable']) writeFileSync(app(n, 'app.db'), 'x');
  chmodSync(app('unreadable'), 0o100); // its backups can be opened, its own list can't be read
  try {
    const b = await readBackups(
      dir,
      dir,
      names.map((name) => ({ name, title: name })),
      NOW,
    );
    assert.deepEqual(
      b.apps.map((a) => [a.name, a.ok, a.day, a.empty ?? false]),
      [
        ['before', false, null, true],
        ['after', false, null, false],
        ['nothing', false, null, false],
        ['subfolder', false, null, true],
        ['unreadable', false, null, true],
      ],
    );
    const why = 'has nothing to copy in its backup folders (files must sit directly in the day folder)';
    assert.deepEqual(backupProblems(b, NOW).slice(1), [`before ${why}`, `subfolder ${why}`, `unreadable ${why}`]);
  } finally {
    chmodSync(app('unreadable'), 0o700);
  }
});

test('deploy/offbox-serve.sh list marks the pull', async () => {
  const dir = mkdtempSync(join(root, 'serve-'));
  mkdirSync(join(dir, 'offbox'));
  writeFileSync(join(dir, 'offbox', 'SHA256SUMS'), '');
  execFileSync(join(import.meta.dirname, '..', 'deploy', 'offbox-serve.sh'), { env: { ...process.env, DATA_DIR: dir, SSH_ORIGINAL_COMMAND: 'list' } });
  assert.ok((await readBackups(dir, dir, [], Date.now())).pulledAt! > Date.now() - 60_000);
});
