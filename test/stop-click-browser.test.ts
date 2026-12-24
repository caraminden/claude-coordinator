// Stop shows "Stopping…" at once (#1529; Cara, 2026-11-08: "assume things will work instantly, but recover later if there
// was an issue"): the server's stop takes up to 15 s, and the head's button used to look as if nothing had happened.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(`
  window.ready = true;
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  window.b = { id: 102, project_id: 1, kind: 'ticket', number: 2, title: 'Minion B', status: 'running', updated_at: now - 1, created_at: now - 600_000, last_activity: 'Working' };
  window.c = { ...b, id: 103, number: 3, title: 'Minion C' };
  window.stops = [];
  window.stopAnswer = null; // set to a function to answer; unset, the POST hangs like a slow stop
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 1, icon: null }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [b, c], dismissed: 0, seen: {}, person_notes: {}, pins: [] });
    if (/\\/events$/.test(path)) return reply(200, url.search.includes('after=') ? [] : { events: [], tasks: [], more: false });
    if (/\\/stop$/.test(path)) {
      stops.push(path);
      return new Promise((resolve) => { window.answerStop = (body) => resolve(reply(200, body)); });
    }
    if (/seen$/.test(path)) return reply(200, { seen_at: now });
    if (/inbox$/.test(path)) return reply(200, []);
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

const label = `document.querySelector('.act-stop')?.textContent`;

test('Stop says "Stopping…" while the request is still open', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/2`, { width: 1280, height: 800 });
  await waitFor(page, 'the Stop button', `${label} === 'Stop'`);
  await page.eval(`document.querySelector('.act-stop').click()`);
  await waitFor(page, 'Stopping…', `${label} === 'Stopping…' && document.querySelector('.act-stop').disabled && stops.length === 1`);
});

test('a refused Stop puts the button back and says why', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/2`, { width: 1280, height: 800 });
  await waitFor(page, 'the Stop button', `${label} === 'Stop'`);
  await page.eval(`document.querySelector('.act-stop').click()`);
  await waitFor(page, 'Stopping…', `${label} === 'Stopping…'`);
  await page.eval(`answerStop({ stopped: false })`);
  await waitFor(page, 'the button back', `${label} === 'Stop' && !document.querySelector('.act-stop').disabled`);
  assert.match(await page.eval<string>('document.body.innerText'), /Couldn't stop/);
});

test('Stop works on the next turn of a minion stopped while its chat was shut (#2940)', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/2`, { width: 1280, height: 800 });
  await waitFor(page, 'the Stop button', `${label} === 'Stop'`);
  // The row's menu calls this with the row's minion.
  await page.eval(`import('/core.js').then((m) => { window.core = m; m.stopChat(c); })`);
  await waitFor(page, 'the stop sent', 'stops.length === 1 && core.stoppingIds.has(103)');
  await page.eval(`window.push = (t) => es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...c, ...t, updated_at: Date.now() } }) }); push({ last_activity: 'Still stopping' })`);
  assert.equal(await page.eval('core.stoppingIds.has(103)'), true, 'still running: it is still stopping');
  await page.eval(`answerStop({ stopped: true }); push({ status: 'idle' }); push({ status: 'running' }); location.hash = '#/p/1/t/3'`);
  await waitFor(page, "the other minion's Stop button", `document.getElementById('ticket-head')?.textContent.includes('Minion C') && ${label}`);
  assert.equal(await page.eval(label), 'Stop');
  assert.equal(await page.eval(`document.querySelector('.act-stop').disabled`), false);
});

test('a stop that finished while the stream was down no longer says "Stopping…"', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/2`, { width: 1280, height: 800 });
  await waitFor(page, 'the Stop button', `${label} === 'Stop'`);
  await page.eval(`import('/core.js').then((m) => { window.core = m; m.stopChat(c); })`);
  await waitFor(page, 'the stop sent', 'stops.length === 1 && core.stoppingIds.has(103)');
  await page.eval(`c.status = 'idle'; c.updated_at = Date.now(); import('/resync.js').then((m) => m.resync())`);
  await waitFor(page, 'the mark gone', '!core.stoppingIds.has(103)');
});
