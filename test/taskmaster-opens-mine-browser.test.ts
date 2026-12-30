// A Taskmaster's chat opens on Mine whatever was picked before, and asks for Everyone only at a click or a link to
// something only Everyone shows (#3108): opened on Everyone, it loaded 11,000 events at once and froze the tab. The real
// front end in headless Chromium against a stubbed server (test/browser.ts).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, serveApp, skipMessage, waitFor, type App, type Browser, type Page } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(`
  window.ready = true;
  localStorage.setItem('cc-tm-view', 'everyone'); // as the device kept it before
  window.asked = [];
  const tm = (id) => ({ id, project_id: 1, kind: 'coordinator', number: null, title: 'Taskmaster', status: 'idle', updated_at: 0 });
  const taskmasters = [{ id: 100, person_id: 1, person_name: 'Cara' }, { id: 101, person_id: 2, person_name: 'Alex' }, { id: 102, person_id: null, person_name: null }];
  const minion = { id: 7, project_id: 1, kind: 'ticket', number: 7, title: 'Minion', status: 'idle', updated_at: 0, created_at: now - 1000 };
  const said = (id, ticket_id, text) => ({ id, ticket_id, kind: 'user_message', data: JSON.stringify({ author: 'Cara', text }), created_at: now - 1000 });
  const mine = window.mine = [said(20, 100, 'mine to see')];
  const all = [said(10, 101, 'only in everyone'), ...mine];
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null, coordinator_id: 100 }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator: tm(100), taskmasters, tickets: [minion], seen: {}, person_notes: {}, pins: [] });
    if (path === 'api/projects/1/inbox') return reply(200, { items: [{ key: 'c', ticketId: 101, kind: 'question', at: now, eventId: 10 }] });
    if (path === 'api/projects/1/recap') return reply(200, { since: null, turns: {} });
    if (/^api\\/tickets\\/10[012]$/.test(path)) return reply(200, { ticket: tm(Number(path.slice(-3))) });
    let m;
    if ((m = path.match(/^api\\/tickets\\/(\\d+)\\/events\\/(\\d+)$/))) {
      const e = all.find((x) => x.id === Number(m[2]) && x.ticket_id === Number(m[1]));
      const answer = () => (e ? reply(200, e) : reply(404, { error: 'Not found' }));
      return window.holdLookup && e ? new Promise((r) => (window.answerLookup = () => r(answer()))) : answer();
    }
    if (path === 'api/projects/1/taskmaster-events') {
      const view = url.searchParams.get('view');
      asked.push(view);
      if (url.searchParams.has('after')) return reply(200, (window.missed ?? []).filter((e) => e.id > Number(url.searchParams.get('after'))));
      window.before = url.searchParams.has('before') || window.before;
      const page = reply(200, { events: view === 'everyone' ? all : mine, more: !!window.older, tasks: [] });
      return view === 'everyone' && window.hold ? new Promise((r) => (window.letGo = () => r(page))) : page;
    }
    if (/^api\\/tickets\\/\\d+\\/events$/.test(path)) return reply(200, url.searchParams.has('after') ? [] : { events: [], more: false, tasks: [] });
  }`);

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

const shown = (text: string) => `document.querySelector('#log')?.textContent.includes(${JSON.stringify(text)})`;
const on = `document.querySelector('.tm-views .chip.on')?.textContent`;
const click = (page: Page, name: string) => page.eval(`[...document.querySelectorAll('.tm-views .chip')].find((b) => b.textContent === '${name}').click()`);
const open = (hash: string) => browser.page(`${app.base}${hash}`, { width: 1200, height: 800 });

test('a saved Everyone opens on Mine and never asks for Everyone; a click does, dimmed until it comes; leaving goes back to Mine', { skip }, async () => {
  const page = await open('#/p/1');
  await waitFor(page, 'the chat', shown('mine to see'));
  assert.equal(await page.eval(on), 'Mine');
  assert.ok(!(await page.eval('asked.includes("everyone")')), 'Everyone was not asked for');
  assert.equal(await page.eval(`localStorage.getItem('cc-tm-view')`), null, 'the old pick is cleaned up');

  await page.eval('void (window.hold = true)');
  await click(page, 'Everyone');
  await waitFor(page, 'the request', 'window.letGo');
  assert.equal(await page.eval(on), 'Everyone', 'the pick shows at once');
  assert.ok(await page.eval(`document.getElementById('log').ariaBusy === 'true'`), 'loading');
  await click(page, 'Mine');
  await waitFor(page, 'Mine again', `${on} === 'Mine' && !document.querySelector('#log[aria-busy="true"]')`); // while Everyone is still held
  await click(page, 'Everyone');
  await page.eval('letGo()');
  await waitFor(page, 'every session', shown('only in everyone'));
  assert.ok(!(await page.eval(`document.getElementById('log').ariaBusy === 'true'`)));

  await page.eval(`void (location.hash = '#/p/1/t/7')`);
  await waitFor(page, 'the minion', `!document.querySelector('.tm-views')`);
  await page.eval(`void (location.hash = '#/p/1')`);
  await waitFor(page, 'the chat again', shown('mine to see'));
  assert.equal(await page.eval(on), 'Mine');
});

test("a link to something in another Taskmaster's chat lands on it in Everyone; one to your own stays on Mine", { skip }, async () => {
  const page = await open('#/p/1?e=10');
  await waitFor(page, 'the jump', `document.querySelector('#log [data-eid="10"].jumped')`);
  assert.equal(await page.eval(on), 'Everyone');
  const own = await open('#/p/1?e=20');
  await waitFor(own, 'the jump', `document.querySelector('#log [data-eid="20"].jumped')`);
  assert.equal(await own.eval(on), 'Mine');
  assert.ok(!(await own.eval('asked.includes("everyone")')));
});

test('a link still being looked up when you leave does nothing to the chat you open next', { skip }, async () => {
  const page = await open('#/p/1');
  await waitFor(page, 'the chat', shown('mine to see'));
  await page.eval(`void ((window.holdLookup = true), (location.hash = '#/p/1?e=10'))`);
  await waitFor(page, 'the lookup', 'window.answerLookup');
  await page.eval(`void (location.hash = '#/p/1/t/7')`);
  await waitFor(page, 'the minion', `!document.querySelector('.tm-views')`);
  await page.eval(`void (location.hash = '#/p/1')`);
  await waitFor(page, 'the chat again', `${shown('mine to see')} && !document.body.classList.contains('navigating')`);
  // The same lookup asked again after it: once this one is read, the first has been too.
  await page.eval(`(async () => { window.holdLookup = false; answerLookup(); await (await fetch('api/tickets/6/events/10')).json(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
  assert.equal(await page.eval(on), 'Mine');
  assert.ok(!(await page.eval('asked.includes("everyone")')));
});

test("a Needs-you row for another person's Taskmaster opens Everyone, that once", { skip }, async () => {
  const page = await open('#/p/1/t/7');
  await waitFor(page, 'the strip', `document.querySelector('.inbox-toggle:not(.inbox-empty)')`);
  await page.eval(`void (document.querySelector('.inbox-row') ?? document.querySelector('.inbox-toggle').click())`);
  await waitFor(page, 'the row', `document.querySelector('.inbox-row')`);
  await page.eval(`document.querySelector('.inbox-row').click()`);
  await waitFor(page, 'the jump', `document.querySelector('#log [data-eid="10"].jumped')`);
  assert.equal(await page.eval(on), 'Everyone');
  assert.ok(!(await page.eval('asked.includes("mine")')), 'straight there');
  await page.eval(`void (location.hash = '#/p/1/t/7')`);
  await waitFor(page, 'the minion', `!document.querySelector('.tm-views')`);
  await page.eval(`void (location.hash = '#/p/1')`);
  await waitFor(page, 'the chat', shown('mine to see'));
  assert.equal(await page.eval(on), 'Mine');
});

test('the row clicked in your own Taskmaster chat leaves the next visit on Mine', { skip }, async () => {
  const page = await open('#/p/1');
  await waitFor(page, 'the strip', `${shown('mine to see')} && document.querySelector('.inbox-toggle:not(.inbox-empty)')`);
  await page.eval(`void (document.querySelector('.inbox-row') ?? document.querySelector('.inbox-toggle').click())`);
  await waitFor(page, 'the row', `document.querySelector('.inbox-row')`);
  await page.eval(`document.querySelector('.inbox-row').click()`);
  await waitFor(page, 'the jump', `document.querySelector('#log [data-eid="10"].jumped')`);
  await page.eval(`void (location.hash = '#/p/1/t/7')`);
  await waitFor(page, 'the minion', `!document.querySelector('.tm-views')`);
  await page.eval(`void (location.hash = '#/p/1')`);
  await waitFor(page, 'the chat', shown('mine to see'));
  assert.equal(await page.eval(on), 'Mine');
});

test('Load earlier does nothing while Everyone is on its way: the messages on screen are the ones you are leaving', { skip }, async () => {
  const page = await open('#/p/1/t/7');
  await page.eval(`void ((window.older = true), (location.hash = '#/p/1'))`);
  await waitFor(page, 'the chat', `${shown('mine to see')} && document.querySelector('.load-earlier button')`);
  await page.eval('void (window.hold = true)');
  await click(page, 'Everyone');
  await waitFor(page, 'the request', 'window.letGo');
  await page.eval(`document.querySelector('.load-earlier button').click()`);
  await page.eval(`(window.older = false, letGo())`);
  await waitFor(page, 'every session', shown('only in everyone'));
  assert.ok(!(await page.eval('window.before')), 'no older page asked for');
});

test('a flip during a long catch-up leaves no hole in the chat it leaves', { skip }, async () => {
  const page = await open('#/p/1');
  await waitFor(page, 'the chat', shown('mine to see'));
  await page.eval(`void (location.hash = '#/p/1/t/7')`);
  await waitFor(page, 'the minion', `!document.querySelector('.tm-views')`);
  // 50 ms pass at each look at the clock, as on a slow PC: the catch-up stops for breath after every other message.
  await page.eval(`void ((window.hold = true), (window.real = performance.now.bind(performance)), (window.skew = 0), (performance.now = () => real() + (skew += 50)),
    (window.missed = Array.from({ length: 200 }, (_, i) => ({ ...mine[0], id: 21 + i }))), (location.hash = '#/p/1'))`);
  await waitFor(page, 'part of it', `document.querySelector('#log [data-eid="25"]')`);
  await page.eval(`window.at = Math.max(...[...document.querySelectorAll('#log [data-eid]')].map((el) => Number(el.dataset.eid)))`);
  await click(page, 'Everyone');
  await page.eval(`void es.onmessage({ data: JSON.stringify({ type: 'event', event: { ...mine[0], id: 221 } }) })`);
  await click(page, 'Mine');
  await waitFor(page, 'the live message', `document.querySelector('#log [data-eid="221"]')`);
  assert.ok(Number(await page.eval('window.at')) < 220, 'flipped part-way');
  assert.deepEqual(
    await page.eval(`[...document.querySelectorAll('#log [data-eid]')].map((el) => Number(el.dataset.eid))`),
    Array.from({ length: 202 }, (_, i) => 20 + i),
  );
});
