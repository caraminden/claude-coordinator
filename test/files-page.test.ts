// The Files page past 10,000 files (#3129): the walk stopped there in folder order and said nothing, so a new file could
// be missing from the list, its folder's count and its search.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ArtifactScanner } from '../src/artifact-scan.ts';
import { filesPage } from '../src/files-page.ts';
import { projectSharedDir } from '../src/workspace.ts';
import { until } from './wait.ts';

const root = mkdtempSync(join(tmpdir(), 'files-page-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const dir = projectSharedDir(root, 1);
const N = 15_000;
const FOLDERS = ['handoffs', 'mockups', 'reports'];
const pins: { path: string; pinned_at: number; pinned_by: string }[] = [];
const scanner = new ArtifactScanner({ sharedPins: () => pins } as never, root, () => {});

before(() => {
  for (const f of FOLDERS) mkdirSync(join(dir, f), { recursive: true });
  for (let i = 0; i < N; i++) {
    const path = join(dir, FOLDERS[i % 3], `file-${i}.md`);
    writeFileSync(path, 'x');
    utimesSync(path, 1_700_000_000 + i, 1_700_000_000 + i);
  }
});

test('every file of a shared folder of 15,000 is listed, the oldest and the newest', async () => {
  const files = await scanner.sharedFiles(1);
  assert.equal(files.length, N);
  assert.equal(files[0].path, 'reports/file-14999.md');
  assert.equal(files.at(-1)?.path, 'handoffs/file-0.md');
});

const ask = (q: string) => scanner.sharedPage(1, new URLSearchParams(q));

test('Files is sent a page of rows with every count right, by folder, by search and as sections (#3129)', async () => {
  const all = await ask('fresh&skip=retro-log&each=5&limit=1');
  assert.deepEqual(all.folders, { handoffs: 5000, mockups: 5000, reports: 5000 });
  assert.equal(all.total, N);
  assert.equal(all.files.length, 1);
  assert.deepEqual(
    all.sections[0].files.map((f) => f.name),
    [14997, 14994, 14991, 14988, 14985].map((i) => `file-${i}.md`),
  );
  assert.equal(all.sections[0].total, 5000);
  const folder = await ask('folder=reports');
  assert.equal(folder.files.length, 200, 'no limit is the longest page, never the whole list');
  assert.equal(folder.total, 5000);
  const next = await ask(`folder=reports&limit=2&after=${encodeURIComponent(folder.files[199].path)}`);
  assert.deepEqual([next.offset, next.files[0].name], [200, `file-${14999 - 600}.md`]);
  for (const name of ['file-0.md', 'file-14999.md'])
    assert.deepEqual(
      (await ask(`q=${name}`)).files.map((f) => f.name),
      [name],
    );
  assert.deepEqual((await ask('q=reports+FILE-14999')).kinds, { markdown: 1 });
  const images = await ask('folder=reports&kinds=image');
  assert.deepEqual([images.total, images.kinds], [0, { markdown: 5000 }], 'the other kinds keep their counts');
  assert.equal((await ask('skip=handoffs,mockups')).total, 5000);
  assert.equal((await ask('folder=reports&open=handoffs/file-0.md')).open?.name, 'file-0.md');
  assert.equal((await ask('open=gone.md')).open, null);
});

test('a page is cut from the last walk; fresh walks again, and a pin and the top level are found', async () => {
  await scanner.sharedFiles(1); // waits for its own walk, so none from before is still going
  writeFileSync(join(dir, 'new.md'), 'x');
  pins.push({ path: 'handoffs/file-0.md', pinned_at: 5, pinned_by: 'Cara' }, { path: 'gone.md', pinned_at: 6, pinned_by: 'Cara' });
  assert.equal((await ask('q=new.md')).total, 0);
  // On a busy box a fresh ask gets the walk before (src/last-known.ts), and the new one lands behind it.
  await until('the new walk', async () => (await ask('fresh&q=new.md')).total === 1);
  assert.deepEqual(
    (await ask('q=top+level')).files.map((f) => [f.path, f.missing]),
    [
      ['new.md', 0],
      ['gone.md', 1],
    ],
  );
  assert.equal((await ask('q=file-0.md')).files[0].pinned_by, 'Cara');
});

test('All is sent a page of folders, the known ones first and the top level last, however many there are', () => {
  const all = ['top.md', 'zoo/z.md', 'reports/r.md', ...Array.from({ length: 900 }, (_, i) => `f${String(i).padStart(3, '0')}/n.md`)].map((path) => ({ path, size: 1, mtime: 1 }));
  const ask = (past: string) => filesPage(new URLSearchParams(`each=5&limit=1&first=inbox,reports${past}`), all);
  const one = ask('');
  assert.deepEqual([one.sections.length, one.sectioned, one.sections[0].folder, one.sections[1].folder], [40, 903, 'reports', 'f000']);
  assert.equal(ask(`&past=${one.sections[39].folder}`).sections[0].folder, 'f039');
  assert.deepEqual(
    ask('&past=f899').sections.map((s) => s.folder),
    ['zoo', ''],
  );
});
