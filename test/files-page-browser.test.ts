// Files on a real server with more files than one page of rows (#3129): folders, search, more rows, pins, the preview, a
// file that lands while you look, and an upload.
import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { projectSharedDir } from '../src/workspace.ts';
import { chromium, launch, openSignedIn, skipMessage, waitFor, type Browser } from './browser.ts';
import { bootServer, tempRoot, type Booted } from './helpers.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const tmp = tempRoot('files-page-browser-');
let srv: Booted;
let browser: Browser | undefined;
let dir = '';
let scheme = 0;
const add = (path: string, at: number) => {
  writeFileSync(join(dir, path), '# A note');
  utimesSync(join(dir, path), at, at);
};
before(async () => {
  if (skip) return;
  srv = await bootServer({ root: tmp.dir });
  scheme = (await srv.call('/api/projects', { name: 'Files' })).data.id;
  dir = projectSharedDir(tmp.path('data'), scheme);
  mkdirSync(join(dir, 'reports'), { recursive: true });
  mkdirSync(join(dir, 'specs'), { recursive: true });
  for (let i = 0; i < 450; i++) add(`reports/r${i}.md`, 1_700_000_000 + i);
  add('specs/s.md', 1_600_000_000);
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
  await tmp.teardown();
});

test('Files past one page of rows: folders, more, search, pin, preview, a new file and an upload', { skip }, async () => {
  const page = await openSignedIn(browser!, srv, `#/p/${scheme}/shared`, { width: 1440, height: 900 });
  const rows = `[...document.querySelectorAll('#files-list .files-row .name')].map((e) => e.textContent)`;
  const rail = (name: string) => `[...document.querySelectorAll('#files-rail button')].find((b) => b.textContent.startsWith('${name}'))`;
  await waitFor(page, 'All with its sections', `${rows}.join() === 'r449.md,r448.md,r447.md,r446.md,r445.md,s.md'`);
  assert.equal(await page.eval(`${rail('Reports')}.textContent + ' ' + ${rail('All')}.textContent`), 'Reports450 All451');
  await page.eval(`{ ${rail('Reports')}.click(); }`);
  assert.equal(await page.eval(`${rows}.length`), 5, 'the rows already here show at once');
  await waitFor(page, 'a page of the folder', `${rows}.length === 200`);
  const more = `document.querySelector('#files-list .more')`;
  assert.equal(await page.eval(`${more}.textContent`), 'Show 200 more of 250');
  await page.eval(`{ ${more}.click(); }`);
  await waitFor(page, 'the next page', `${rows}.length === 400`);
  await page.eval(`{ ${more}.click(); }`);
  await waitFor(page, 'the oldest', `${rows}.length === 450 && ${rows}.at(-1) === 'r0.md' && !${more}`);
  const search = (q: string) => page.eval(`{ const i = document.getElementById('files-search'); i.value = '${q}'; i.dispatchEvent(new Event('input')); }`);
  await page.eval(`{ ${rail('All')}.click(); }`);
  await search('r0.md');
  await waitFor(page, 'the oldest by search', `${rows}.join() === 'r0.md'`);
  await page.eval(`{ document.querySelector('.files-row .pin').click(); }`);
  await waitFor(page, 'the pin everywhere', `document.querySelector('.files-row .pin.on') && ${rail('Pinned')}?.textContent === 'Pinned1' && document.querySelector('#artifact-shelf .artifact-item .name')?.textContent === 'r0.md'`);
  await page.eval(`{ document.querySelector('.files-row').click(); }`);
  const head = `document.querySelector('.files-preview-head h3')?.textContent`;
  await waitFor(page, 'the preview', `${head} === 'r0.md'`);
  await page.eval(`{ ${rail('Specs')}.click(); }`);
  await waitFor(page, 'the other folder', `${rows}.join() === 's.md'`);
  assert.equal(await page.eval(head), 'r0.md', 'the preview stays as you change folder');
  const change = async () => page.eval(`fetch('api/projects/${scheme}/shared/upload?folder=specs&name=up.md', { method: 'PUT', body: '# Up' }).then((r) => r.status)`);
  add('specs/landed.md', 1_600_000_001);
  unlinkSync(join(dir, 'reports/r0.md'));
  assert.equal(await change(), 201);
  await waitFor(page, 'what landed while you look', `${rows}.join() === 'up.md,landed.md,s.md' && ${rail('Specs')}.textContent === 'Specs3'`);
  await page.eval(`{ const dt = new DataTransfer(); dt.items.add(new File(['# Mine'], 'mine.md')); document.getElementById('files-view').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); }`);
  await page.eval(`{ [...document.querySelectorAll('#files-stage button')].find((b) => b.textContent === 'Upload').click(); }`);
  await waitFor(page, 'the upload in its folder, once', `${rows}.join() === 'mine.md,up.md,landed.md,s.md' && !document.querySelector('.files-row.pending') && ${rail('Specs')}.textContent === 'Specs4'`);
});
