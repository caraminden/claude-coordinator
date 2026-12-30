// Files on a real server with more files than one page of rows (#3129): folders, search, more rows, pins, the preview, a
// file that lands while you look, and an upload.
import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { projectSharedDir } from '../src/workspace.ts';
import { chromium, launch, openSignedIn, skipMessage, waitFor, type Browser, type Page } from './browser.ts';
import { bootServer, tempRoot, type Booted } from './helpers.ts';
import { until } from './wait.ts';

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

/** A busy box from here on, until the page's `caughtUp`: each fresh ask is answered with `url`'s answer of now, from the walk before. */
const busyBox = (page: Page, url: string) =>
  page.eval(`(async () => {
    const real = window.fetch;
    const ask = (u) => /\\/shared\\?/.test(String(u)) && String(u).includes('fresh=1');
    const old = await (await real('${url}')).json();
    window.behind = 0;
    window.fetch = (u, o) => (ask(u) && !window.caughtUp ? (window.behind++, Promise.resolve(Response.json(old))) : real(u, o));
  })()`);
const upload = async (page: Page, name: string) => {
  await page.eval(`{ const dt = new DataTransfer(); dt.items.add(new File(['# Mine'], '${name}')); document.getElementById('files-view').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); }`);
  await page.eval(`{ [...document.querySelectorAll('#files-stage button')].find((b) => b.textContent === 'Upload').click(); }`);
};
const settled = (page: Page) => page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

test('All draws a page of folders, and the rest on the button; a tab from before gets a list', { skip }, async () => {
  const id = (await srv.call('/api/projects', { name: 'Many' })).data.id;
  const many = projectSharedDir(tmp.path('data'), id);
  for (let i = 0; i < 90; i++) {
    mkdirSync(join(many, `f${100 + i}`), { recursive: true });
    writeFileSync(join(many, `f${100 + i}`, 'n.md'), 'x');
  }
  const page = await openSignedIn(browser!, srv, `#/p/${id}/shared`, { width: 1440, height: 900 });
  const drawn = `document.querySelectorAll('#files-list .files-row').length`;
  const more = `document.querySelector('#files-list .more')`;
  await waitFor(page, 'the first folders', `${drawn} === 40`);
  assert.equal(await page.eval(`${more}.textContent`), 'Show 40 more folders of 50');
  for (const n of [80, 90]) {
    await page.eval(`{ ${more}.click(); }`);
    await waitFor(page, `${n} folders`, `${drawn} === ${n}`);
  }
  assert.equal(await page.eval(`!!${more}`), false);
  writeFileSync(join(many, 'f100', 'just-now.md'), 'x');
  await until('a list, as the folder is now', async () => {
    const old = (await srv.call(`/api/projects/${id}/shared`)).data;
    return Array.isArray(old) && old.some((f: { name: string }) => f.name === 'just-now.md');
  });
  // The server tells of an upload before it answers the upload itself: counted once all the same.
  const inbox = `[...document.querySelectorAll('#files-rail button')].find((b) => b.textContent.startsWith('Inbox'))?.textContent`;
  await page.eval(`{ window.late = new Promise((r) => (window.answer = r)); const X = XMLHttpRequest; XMLHttpRequest = class extends X { set onload(f) { super.onload = async (e) => { await late; f.call(this, e); }; } }; }`);
  await upload(page, 'first.md');
  await waitFor(page, "the server's word of it", `document.querySelector('.files-row[data-key="s:inbox/first.md"]') && document.querySelector('.files-row.pending')`);
  await page.eval('{ answer(); }');
  await waitFor(page, 'it once', `!document.querySelector('.files-row.pending') && ${inbox} === 'Inbox1'`);
  // Three pages of folders are drawn: only the first one's answer can say the walk is behind.
  await busyBox(page, `api/projects/${id}/shared?each=5&limit=1&first=inbox&fresh=1`);
  await upload(page, 'second.md');
  await waitFor(page, 'an answer from before the upload', `behind > 0 && !document.querySelector('.files-row.pending')`);
  await page.eval(`{ document.querySelector('#files-rail button').click(); }`);
  // Every folder it had before shows, with no button, until the new answer is in.
  for (const n of [40, 80]) {
    await waitFor(page, `${n} folders and the button`, `document.querySelectorAll('.files-section').length >= ${n} && ${more} && !${more}.disabled`);
    await page.eval(`{ ${more}.click(); }`);
  }
  await waitFor(page, 'every folder', `${drawn} >= 93 && !${more}`);
  // The server has walked since, so the pages after the first are from a newer walk than the page's own.
  mkdirSync(join(many, 'zoo'));
  writeFileSync(join(many, 'zoo', 'z.md'), 'x');
  await until('the new folder walked', async () => (await srv.call(`/api/projects/${id}/shared?fresh=1&q=zoo`)).data.total === 1);
  await page.eval('{ window.behind = 0; }');
  assert.equal(await page.eval(`fetch('api/projects/${id}/shared/upload?folder=f100&name=again.md', { method: 'PUT', body: 'x' }).then((r) => r.status)`), 201);
  await waitFor(page, 'all three pages read again', `behind > 0 && document.querySelector('.files-row[data-key="s:zoo/z.md"]')`);
  await settled(page);
  assert.ok(await page.eval(`!!document.querySelector('.files-row[data-key="s:inbox/second.md"]')`), 'the upload stays while the walk behind goes on');
});

test('Files past one page of rows: folders, more, search, pin, preview, a new file and an upload', { skip }, async () => {
  const page = await openSignedIn(browser!, srv, `#/p/${scheme}/shared`, { width: 1440, height: 900 });
  const rows = `[...document.querySelectorAll('#files-list .files-row .name')].map((e) => e.textContent)`;
  const rail = (name: string) => `[...document.querySelectorAll('#files-rail button')].find((b) => b.textContent.startsWith('${name}'))`;
  await waitFor(page, 'All with its sections', `${rows}.join() === 'r449.md,r448.md,r447.md,r446.md,r445.md,s.md'`);
  assert.equal(await page.eval(`${rail('Reports')}.textContent + ' ' + ${rail('All')}.textContent`), 'Reports450 All451');
  assert.equal(await page.eval(`(${rail('Reports')}.click(), ${rows}.length)`), 5, 'the rows already here show at once');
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
  await busyBox(page, `api/projects/${scheme}/shared?folder=specs&limit=200&fresh=1`);
  await upload(page, 'mine.md');
  await waitFor(page, 'an answer from before the upload', `behind > 0 && !document.querySelector('.files-row.pending')`);
  await settled(page);
  assert.equal(await page.eval(`${rows}.join()`), 'mine.md,up.md,landed.md,s.md', 'the upload stays while the walk behind goes on');
  await page.eval('{ window.caughtUp = true; }');
  assert.equal(await change(), 201);
  await waitFor(page, 'the upload in its folder, once', `/^up[^,]*,mine.md,up.md,landed.md,s.md$/.test(${rows}.join()) && !document.querySelector('.files-row.pending') && ${rail('Specs')}.textContent === 'Specs5'`);
});
