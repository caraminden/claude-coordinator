// The shared folders' nightly history (#3189): tools/shared-history.ts, run last by deploy/backup.sh.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { backupProblems, readBackups } from '../src/backup-freshness.ts';
import { Store } from '../src/db.ts';
import { bundleAll, deleted, getFile, remove, restore, saveAll, versions } from '../tools/shared-history.ts';

const root = mkdtempSync(join(tmpdir(), 'shared-history-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const MON = Date.parse('2026-12-28T12:00:00Z'); // 04:00 Pacific
const TUE = MON + 86_400_000;
const WED = TUE + 86_400_000;

function world() {
  const data = mkdtempSync(join(root, 'data-'));
  const folder = (id: number) => join(data, 'projects', String(id), 'shared', 'project');
  const put = (id: number, path: string, body: string | Buffer) => {
    mkdirSync(dirname(join(folder(id), path)), { recursive: true });
    writeFileSync(join(folder(id), path), body);
  };
  const get = (path: string, on?: string, id = 1) => getFile(data, String(id), path, on).body.toString();
  return { data, folder, put, get, repo: (id: number) => join(data, 'projects', String(id), 'shared-history.git') };
}

test('a file changed on two days reads as it was on each, and a second run the same day adds only what changed', () => {
  const w = world();
  w.put(1, 'notes/a "plan".md', 'monday');
  w.put(1, 'same.txt', 'same');
  w.put(2, 'b.py', 'print(1)');
  assert.deepEqual(saveAll(w.data, MON), { schemes: 2, files: 3, bytes: 18, changed: 3, problems: [], notes: [] });
  assert.equal(saveAll(w.data, MON + 60_000).changed, 0, 'nothing changed: nothing written');
  w.put(1, 'notes/a "plan".md', 'tuesday');
  assert.equal(saveAll(w.data, TUE).changed, 1);
  w.put(1, 'notes/a "plan".md', 'tuesday, later');
  assert.equal(saveAll(w.data, TUE + 3_600_000).changed, 1);

  assert.equal(w.get('notes/a "plan".md', '2026-12-28'), 'monday');
  assert.equal(w.get('notes/a "plan".md', '2026-12-29'), 'tuesday, later');
  assert.equal(w.get('same.txt', '2026-12-29'), 'same', 'a night it did not change on still has it');
  assert.throws(() => w.get('same.txt', '2026-12-27'), /no same\.txt on or before 2026-12-27/);
  assert.equal(versions(w.data, '1', 'notes/a "plan".md').match(/^2026-12-2/gm)?.length, 3);
  assert.equal(statSync(w.repo(1)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(w.folder(1)).sort(), ['notes', 'same.txt'], 'nothing is added to the shared folder');
});

test('a deleted file comes back, and a scheme added later is covered by itself', () => {
  const w = world();
  w.put(1, 'gone.md', 'keep me');
  w.put(1, 'thing', 'a file, then a folder');
  w.put(1, 'plan.md', 'line\n'.repeat(50));
  saveAll(w.data, MON);
  rmSync(join(w.folder(1), 'gone.md'));
  rmSync(join(w.folder(1), 'plan.md')); // and a near copy the same night, which git would call a rename
  w.put(1, 'plan-v2.md', `${'line\n'.repeat(50)}more\n`);
  rmSync(join(w.folder(1), 'thing'));
  w.put(1, 'thing/inside.md', 'in');
  w.put(7, 'first.md', 'new scheme');
  assert.deepEqual(saveAll(w.data, TUE).problems, []);
  assert.equal(w.get('gone.md'), 'keep me');
  assert.equal(w.get('thing/inside.md'), 'in');
  assert.equal(w.get('first.md', undefined, 7), 'new scheme');
  assert.deepEqual(deleted(w.data, '1').sort(), ['2026-12-29  gone.md', '2026-12-29  plan.md', '2026-12-29  thing']);
});

test('pictures, big files, caches, links and kept app chats are left out, and a big text file is named', () => {
  const w = world();
  w.put(1, 'kept.jsonl', '{}');
  w.put(1, 'jobs/12/out.txt', 'a result');
  w.put(1, 'picture.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
  w.put(1, 'late-nul.bin', Buffer.concat([Buffer.alloc(9000, 'x'), Buffer.from([0])]));
  w.put(1, 'latin.bin', Buffer.from([0xff, 0xfe, 0x41]));
  w.put(1, 'big.json', 'x'.repeat(1024 * 1024 + 1));
  for (const p of ['tool/node_modules/m/index.js', 'tool/__pycache__/x.txt', 'clone/.git/config', 'worktree/.git', '.GIT', '.replay/app/chat.jsonl']) w.put(1, p, 'x');
  symlinkSync(join(w.folder(1), 'kept.jsonl'), join(w.folder(1), 'link.jsonl'));
  w.put(1, 'film.mp4', Buffer.alloc(1024 * 1024 + 1));
  const n = saveAll(w.data, MON);
  assert.equal(n.files, 2);
  assert.deepEqual([n.problems, n.notes], [[], ["scheme 1: big.json is over 1 MB, so it isn't saved"]]);
  assert.deepEqual(
    execFileSync('git', ['--git-dir', w.repo(1), 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' })
      .trim()
      .split('\n'),
    ['jobs/12/out.txt', 'kept.jsonl'],
  );
});

test('a file that grows past the limit keeps its last version and is not called deleted', () => {
  const w = world();
  w.put(1, 'log.jsonl', 'small');
  saveAll(w.data, MON);
  w.put(1, 'log.jsonl', 'é'.repeat(1024 * 1024));
  assert.deepEqual(saveAll(w.data, TUE).notes, ["scheme 1: log.jsonl is over 1 MB, so it isn't saved"]);
  assert.deepEqual(deleted(w.data, '1'), []);
  assert.equal(w.get('log.jsonl'), 'small');
});

test("what can't be read is named, keeps its last version, and doesn't stop the rest", { skip: process.getuid?.() === 0 && 'root reads everything' }, () => {
  const w = world();
  w.put(1, 'shut/a.md', 'a');
  w.put(1, 'open.md', 'one');
  w.put(2, 'b.md', 'b');
  w.put(3, 'c.md', 'c');
  saveAll(w.data, MON);
  w.put(1, 'open.md', 'two');
  w.put(3, 'c.md', 'c2');
  chmodSync(join(w.folder(1), 'shut'), 0);
  chmodSync(w.folder(2), 0);
  try {
    const n = saveAll(w.data, TUE);
    assert.deepEqual(n.problems, ["scheme 1: 1 of its files or folders can't be read", "scheme 2: 1 of its files or folders can't be read"], 'no file names: everyone signed in reads these');
    assert.deepEqual(n.notes, ["scheme 1: can't read shut (EACCES)", "scheme 2: can't read its shared folder (EACCES)"]);
    assert.equal(n.changed, 2);
  } finally {
    chmodSync(join(w.folder(1), 'shut'), 0o700);
    chmodSync(w.folder(2), 0o700);
  }
  assert.equal(w.get('open.md'), 'two');
  assert.equal(w.get('c.md', undefined, 3), 'c2');
  assert.deepEqual([...deleted(w.data, '1'), ...deleted(w.data, '2')], [], 'not taken for deleted');
  rmSync(w.repo(3), { recursive: true }); // timing-ok: own temp dir
  writeFileSync(w.repo(3), 'not a repo');
  const broken = saveAll(w.data, WED);
  assert.equal(broken.schemes, 2);
  assert.deepEqual(broken.problems, ["scheme 3 couldn't be saved"]);
  assert.match(broken.notes.join(), /^scheme 3: EEXIST/);
});

test('odd names are saved, and a file that stops being text or whose name is not UTF-8 is told', () => {
  const w = world();
  for (const p of ['git~1', 'a\tb\nc.md', '-x', ':(top)*', 'back\\slash', 'é.md']) w.put(1, p, p);
  w.put(1, 'log.txt', 'text');
  assert.equal(saveAll(w.data, MON).files, 7);
  for (const p of ['git~1', 'a\tb\nc.md', '-x', ':(top)*', 'back\\slash', 'é.md']) assert.equal(w.get(p), p);
  w.put(1, 'log.txt', Buffer.from([0]));
  writeFileSync(Buffer.concat([Buffer.from(`${w.folder(1)}/caf`), Buffer.from([0xe9])]), 'latin name');
  const n = saveAll(w.data, TUE);
  assert.equal(n.changed, 0);
  assert.deepEqual(n.problems, ["scheme 1: 1 of its files or folders can't be read"]);
  assert.ok(n.notes.includes('scheme 1: log.txt is no longer text, so only its earlier versions are kept'));
});

test('more changed text than one night takes is saved over several, and says so', () => {
  const w = world();
  for (const p of ['a', 'b', 'c']) w.put(1, p, 'first');
  saveAll(w.data, MON - 86_400_000);
  for (const p of ['a', 'b', 'c']) w.put(1, p, p.repeat(600_000));
  const first = saveAll(w.data, MON, 1024 * 1024);
  assert.deepEqual(deleted(w.data, '1'), [], 'a waiting file is not a deleted one');
  const nights = [first, ...[TUE, WED].map((at) => saveAll(w.data, at, 1024 * 1024))];
  assert.deepEqual(
    nights.map((n) => [n.changed, n.problems.length]),
    [
      [1, 1],
      [1, 1],
      [1, 0],
    ],
  );
  assert.match(nights[0].problems[0], /^scheme 1: 2 changed files wait for the next night, as over 1 MB changed/);
});

test('a removed file leaves no trace in any night, and the others keep theirs', () => {
  const w = world();
  w.put(1, 'token.txt', 'hunter2-secret');
  w.put(1, 'note.md', 'one');
  saveAll(w.data, MON);
  w.put(1, 'token.txt', 'hunter3-secret');
  w.put(1, 'note.md', 'two');
  saveAll(w.data, TUE);
  assert.throws(() => remove(w.data, '1', 'token.txt'), /still in the shared folder/);
  rmSync(join(w.folder(1), 'token.txt'));
  saveAll(w.data, WED);
  remove(w.data, '1', 'token.txt');
  assert.throws(() => w.get('token.txt'), /no token\.txt/);
  const objects = execFileSync('git', ['--git-dir', w.repo(1), 'cat-file', '--batch-all-objects', '--batch'], { encoding: 'utf8' });
  assert.match(objects, /^two$/m);
  assert.doesNotMatch(objects, /secret|token/);
  assert.equal(w.get('note.md', '2026-12-28'), 'one');
  assert.equal(statSync(w.repo(1)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dirname(w.repo(1))).sort(), ['shared', 'shared-history.git']);
  w.put(1, 'note.md', 'three');
  assert.equal(saveAll(w.data, WED + 60_000).changed, 1, 'and the next night saves on top');
});

test('a history comes back whole from its off-box copy, never over one that is there', () => {
  const w = world();
  w.put(1, 'gone.md', 'monday');
  w.put(1, 'a/git~1 "x".md', 'odd');
  w.put(2, 'other.md', 'two');
  saveAll(w.data, MON);
  rmSync(join(w.folder(1), 'gone.md'));
  saveAll(w.data, TUE);
  assert.deepEqual(bundleAll(w.data, TUE), []);
  const copy = join(w.data, 'backups', 'shared-history', '2026-12-29', '1.bundle');

  const lost = world(); // a new disk: nothing there but the copy
  restore(lost.data, '1', copy);
  assert.equal(lost.get('gone.md', '2026-12-28'), 'monday');
  assert.equal(lost.get('a/git~1 "x".md'), 'odd');
  assert.deepEqual(deleted(lost.data, '1'), ['2026-12-29  gone.md']);
  assert.equal(statSync(lost.repo(1)).mode & 0o777, 0o700);
  lost.put(1, 'new.md', 'after');
  assert.deepEqual(saveAll(lost.data, WED).problems, [], 'the next night saves on top');
  assert.equal(lost.get('gone.md'), 'monday');

  assert.throws(() => restore(lost.data, '1', copy), /already has a history/);
  assert.equal(lost.get('new.md'), 'after');
  writeFileSync(join(lost.data, 'cut.bundle'), readFileSync(copy).subarray(0, -30));
  assert.throws(() => restore(lost.data, '3', join(lost.data, 'cut.bundle')));
  assert.deepEqual(readdirSync(dirname(lost.repo(3))), [], 'a damaged copy leaves nothing half made');
});

test('a history whose stored data has gone bad is named, not copied as if it were good', () => {
  const w = world();
  w.put(1, 'a.txt', randomBytes(3000).toString('hex')); // no two parts alike, so the damage below is inside it
  w.put(2, 'b.txt', 'fine');
  saveAll(w.data, MON);
  execFileSync('git', ['--git-dir', w.repo(1), 'gc', '--quiet']); // into a pack, as real ones are: git copies packed data out without reading it
  const packs = join(w.repo(1), 'objects', 'pack');
  const pack = join(packs, readdirSync(packs).find((f) => f.endsWith('.pack'))!);
  const bytes = readFileSync(pack);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  chmodSync(pack, 0o600);
  writeFileSync(pack, bytes);
  assert.deepEqual(bundleAll(w.data, MON), ["scheme 1's history couldn't be copied for the desktop"]);
  assert.deepEqual(readdirSync(join(w.data, 'backups', 'shared-history', '2026-12-28')), ['2.bundle']);
});

test('the off-box copies are of the last night only: a removed file, a deleted scheme and one with no history leave or stay out', () => {
  const w = world();
  w.put(1, 'token.txt', 'hunter2-secret');
  w.put(1, 'note.md', 'one');
  w.put(2, 'b.md', 'b');
  w.put(3, 'c.md', 'c');
  mkdirSync(w.folder(4), { recursive: true }); // a shared folder with nothing in it yet
  mkdirSync(join(w.data, 'projects', '5'), { recursive: true });
  saveAll(w.data, MON);
  assert.deepEqual(bundleAll(w.data, MON), []);
  const dir = join(w.data, 'backups', 'shared-history');
  assert.deepEqual(readdirSync(join(dir, '2026-12-28')).sort(), ['1.bundle', '2.bundle', '3.bundle']);

  rmSync(join(w.folder(1), 'token.txt'));
  remove(w.data, '1', 'token.txt');
  assert.deepEqual(readdirSync(join(dir, '2026-12-28')).sort(), ['2.bundle', '3.bundle'], 'gone at once, so not in the next set even if the next save fails');
  rmSync(join(w.data, 'projects', '2'), { recursive: true }); // timing-ok: own temp dir
  rmSync(join(w.repo(3), 'HEAD')); // damaged
  assert.deepEqual(bundleAll(w.data, TUE), ["scheme 3's history couldn't be copied for the desktop"]);
  assert.deepEqual(readdirSync(dir), ['2026-12-29']);
  assert.deepEqual(readdirSync(join(dir, '2026-12-29')), ['1.bundle']);
  const back = world();
  restore(back.data, '1', join(dir, '2026-12-29', '1.bundle'));
  assert.equal(back.get('note.md'), 'one');
  assert.throws(() => back.get('token.txt'), /no token\.txt/);
  rmSync(w.repo(1), { recursive: true }); // timing-ok: own temp dir
  bundleAll(w.data, WED);
  assert.ok(!existsSync(dir), 'with nothing to copy there is no empty day for the set to name');
});

test('the nightly backup saves it, and a night that failed, stopped part-way or never came is a backup problem', async () => {
  const w = world();
  w.put(1, 'a.md', 'a');
  const store = new Store(join(w.data, 'coordinator.db'));
  const project = store.createProject('Demo', null);
  store.createTicket({ project_id: project.id, title: 't', permission_mode: 'default', created_by: 't' });
  store.db.close();
  const problems = async (now = Date.now()) => backupProblems(await readBackups(w.data, w.data, [], now), now).filter((p) => p.includes('shared folder history'));
  const backup = (more: NodeJS.ProcessEnv = {}) => spawnSync(join(import.meta.dirname, '..', 'deploy', 'backup.sh'), { env: { ...process.env, ...more, DATA_DIR: w.data, APPS_DATA: join(w.data, 'apps'), KEY_DIR: join(w.data, 'keys') }, encoding: 'utf8' });

  assert.deepEqual(await problems(), [], 'before its first run there is nothing to miss');
  const good = backup();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /Shared folder history: 1 files, 0\.0 MB across 1 schemes, 1 changed/);
  assert.deepEqual(await problems(), []);
  const set = () => readFileSync(join(w.data, 'offbox', 'SHA256SUMS'), 'utf8');
  assert.match(set(), /  apps\/shared-history\/\d{4}-\d\d-\d\d\/1\.bundle$/m, "tonight's history is in tonight's set");
  assert.deepEqual(await problems(Date.now() + 30 * 3_600_000), ['the shared folder history was last saved 30 h ago']);

  // Node told to load a file that isn't there dies before the tool runs, as a killed run would: the database backup still passes.
  const cut = backup({ NODE_OPTIONS: `--import=${join(w.data, 'missing.mjs')}` });
  assert.equal(cut.status, 0, cut.stderr);
  assert.deepEqual(await problems(), ['the shared folder history had a problem: the last run did not finish']);

  rmSync(w.repo(1), { recursive: true }); // timing-ok: own temp dir
  writeFileSync(w.repo(1), 'not a repo');
  assert.equal(backup().status, 0, "a failed history never fails the night's database backup");
  assert.match((await problems()).join(), /had a problem: scheme 1 couldn't be saved \(and 1 more\)$/);
  assert.match(set(), /  coordinator-/);
  assert.doesNotMatch(set(), /shared-history/, 'a history that could not be copied is left out');
});
