// Opening a scheme asks for its pinned shared files alone (#2892): the server walks the whole folder, thousands of files in
// some schemes, for the Files page only. Files still lists everything, and an unpinned file's own page can still pin it.
// Citadel's real front end in headless Chromium (test/browser.ts), fetch answered in the page.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(`
  window.ready = true;
  localStorage.clear();
  window.asked = []; // each ask for the shared files
  window.hold = null; // set to a promise: a pins answer waits for it
  const file = (path, pinned) => ({ path, name: path, kind: 'doc', display_path: 'scheme shared/' + path, size: 9, mtime: now, pinned_at: pinned ? now : null, pinned_by: pinned ? 'Cara' : null, missing: 0 });
  window.files = [file('plan.md', true), file('loose.md', false), file('other.md', false)];
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  async function route(path, url, init) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null, coordinator_id: 100 }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [], seen: {}, person_notes: {}, pins: [] });
    if (path === 'api/projects/1/properties') return reply(200, { keys: [], proposals: [] });
    if (path === 'api/projects/1/shared') {
      const pinned = url.searchParams.has('pinned');
      asked.push(pinned ? 'pins' : 'all');
      if (pinned) await hold;
      if (pinned && location.search === '?no-pins') return reply(500, { error: 'no' });
      const all = structuredClone(files);
      return reply(200, pinned ? all.filter((f) => f.pinned_at) : { files: all, total: all.length, folders: { '': all.length }, kinds: { doc: all.length }, sections: [{ folder: '', files: all, total: all.length }], sectioned: 1, open: null, walked: 0 });
    }
    if (path === 'api/projects/1/shared/file') return reply(200, { ...file(url.searchParams.get('path'), false), pinned_at: undefined, pinned_by: undefined, missing: undefined, listed: true });
    if (path === 'api/projects/1/shared/pin') {
      const { path: at, pinned } = JSON.parse(init.body);
      window.files = files.map((f) => (f.path === at ? file(at, pinned) : f));
      return reply(200, { file: null });
    }
    if (/^api\\/tickets\\/\\d+\\/events$/.test(path)) return reply(200, { events: [], tasks: [], more: false });
  }
`);

let app: App;
let browser: Browser;

before(async () => {
  if (skip) return;
  app = await serveApp({ stub: STUB });
  browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await app?.close();
});

const SHELF = `[...document.querySelectorAll('#artifact-shelf .artifact-item .name')].map((e) => e.textContent).join()`;
const LISTED = `['plan.md', 'loose.md', 'other.md'].filter((n) => document.getElementById('files-list')?.textContent.includes(n)).length`;

test('a scheme opens on its pinned shared files; Files asks for the rest, and pins that land late leave them listed', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the pinned file in the sidebar', `${SHELF} === 'plan.md'`);
  assert.deepEqual(await page.eval('asked'), ['pins']);
  await page.eval(`{ location.hash = '#/p/1/shared'; }`);
  await waitFor(page, 'every file on the Files page', `${LISTED} === 3`);
  assert.deepEqual(await page.eval('asked'), ['pins', 'pins', 'all']);
  // A file changed: the sidebar's pins are asked for again, and come after Files' own list.
  await page.eval(`{ window.hold = new Promise((r) => (window.release = r)); window.files = files.slice(0, 2); es.onmessage({ data: JSON.stringify({ type: 'artifacts', projectId: 1 }) }); }`);
  await waitFor(page, 'the refreshed list', `${LISTED} === 2`);
  await page.eval('{ release(); }');
  await page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  assert.equal(await page.eval(LISTED), 2, 'the late pins took the place of the whole list');
});

test('a pins read that fails leaves Files its stars: the row says what the server said', { skip }, async () => {
  const page = await browser.page(`${app.base}?no-pins#/p/1/shared`, { width: 1280, height: 800 });
  await waitFor(page, 'every file on the Files page', `${LISTED} === 3`);
  const starred = `[...new Set([...document.querySelectorAll('#files-list .files-row')].filter((r) => r.querySelector('.pin.on')).map((r) => r.querySelector('.name').textContent))].sort().join()`;
  assert.equal(await page.eval(starred), 'plan.md');
  // Pinning one more says nothing of the rest.
  assert.equal(await page.eval(`([...document.querySelectorAll('#files-list .files-row')].find((r) => r.textContent.includes('loose.md')).querySelector('.pin').click(), ${starred})`), 'loose.md,plan.md');
});

test("an unpinned shared file's page still has its Pin button, and pinning it puts it in the sidebar", { skip }, async () => {
  const page = await browser.page(`${app.base}#/s/1/loose.md`, { width: 1280, height: 800 });
  const button = `[...document.querySelectorAll('#shared-head button')].find((b) => /pin/i.test(b.textContent + b.title + b.ariaLabel))`;
  await waitFor(page, 'the Pin button', `!!${button}`);
  assert.equal(await page.eval(SHELF), 'plan.md');
  await page.eval(`{ ${button}.click(); }`);
  await waitFor(page, 'both pins in the sidebar', `${SHELF}.split(',').sort().join() === 'loose.md,plan.md'`);
  await waitFor(page, 'who pinned it', `/pinned by Cara/.test(document.getElementById('shared-head').textContent)`);
  await page.eval(`{ ${button}.click(); }`);
  await waitFor(page, 'it to leave the sidebar', `${SHELF} === 'plan.md' && !!${button}`);
  assert.ok(!((await page.eval('asked')) as string[]).includes('all'), 'the whole folder was asked for');
});
