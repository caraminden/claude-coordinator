// A link to an old card and Find load only the part around it, with Load newer leading on (#3108). The real front end in
// headless Chromium against a stubbed server (test/browser.ts); the server's side is test/history-gap.test.ts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, serveApp, skipMessage, waitFor, type App, type Browser, type Page } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

// 1,000 messages. A question at 100 answered at 600; "heron" at 90, 300 and 990. Paged as the server does.
const STUB = pageStub(`
  window.ready = true;
  window.asked = [];
  window.sent = 0;
  const tm = { id: 100, project_id: 1, kind: 'coordinator', number: null, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const minion = { id: 7, project_id: 1, kind: 'ticket', number: 7, title: 'Minion', status: 'idle', updated_at: 0, created_at: now - 1e7 };
  const event = (id, kind, data) => ({ id, ticket_id: 7, kind, data: JSON.stringify(data), created_at: now - (1001 - id) * 1000 });
  const all = Array.from({ length: 1000 }, (_, i) => event(i + 1, 'user_message', { author: 'Cara', text: 'message ' + (i + 1) + ([90, 300, 990].includes(i + 1) ? ' heron' : '') }));
  all[99] = event(100, 'question', { id: 'q1', questions: [{ question: 'Old question?', header: 'Old', options: [{ label: 'Yes' }, { label: 'No' }] }] });
  all[599] = event(600, 'question_result', { id: 'q1', answers: { 'Old question?': 'Yes' }, by: 'Cara' });
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null, coordinator_id: 100 }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator: tm, tickets: [minion], seen: {}, person_notes: {}, pins: [] });
    if (path === 'api/projects/1/inbox') return reply(200, { items: [] });
    if (path === 'api/projects/1/recap') return reply(200, { since: null, turns: {} });
    if (path === 'api/projects/1/search') return reply(200, [{ ticketId: 7, eventId: 990, ids: [990, 300, 90], at: now, snippet: '', matches: 3 }]);
    if (path === 'api/tickets/7') return reply(200, { ticket: minion });
    if (path === 'api/tickets/7/events') {
      const q = (k) => url.searchParams.has(k) ? Number(url.searchParams.get(k)) : null;
      const some = (from, before) => all.filter((e) => e.id >= from && e.id < before);
      let page;
      if (q('after') != null) page = some(q('after') + 1, q('after') + 1 + (q('limit') ?? 1e6));
      else if (q('around') && q('before') - q('around') > 200) {
        const from = Math.max(1, q('around') - 50), cut = q('around') + 150;
        page = { events: some(from, cut).concat(from <= 100 && cut > 100 ? all[599] : []), more: from > 1, tasks: [], gapAfter: cut - 1 };
      } else {
        const before = q('before') ?? 1001, from = Math.max(1, q('around') ?? before - 60);
        page = { events: some(from, before), more: from > 1, tasks: [] };
      }
      asked.push(url.search);
      sent += (page.events ?? page).length;
      return reply(200, page);
    }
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

const open = (hash: string) => browser.page(`${app.base}${hash}`, { width: 1200, height: 800 });
const item = (id: number) => `document.querySelector('#log [data-eid="${id}"]')`;
const topOf = (page: Page, id: number) => page.eval<number>(`${item(id)}.getBoundingClientRect().top`);
const newer = `document.querySelector('.chat-gap > button')`;

test('a link to an old card loads the part around it, shows its answer, and Load newer leads to the newest', { skip }, async () => {
  const page = await open('#/p/1/t/7?e=100');
  await waitFor(page, 'the jump', `document.querySelector('#log [data-eid="100"].jumped')`);
  assert.ok((await page.eval<number>('sent')) <= 300, `${await page.eval('sent')} of 1,000 events came`);
  assert.ok(!(await page.eval(`${item(100)}.querySelector('button:not(.link):not([hidden])[type="submit"]')`)), 'an answered card is not asked again');
  assert.match(await page.eval<string>(`${item(100)}.textContent`), /Yes/);
  const order = await page.eval<boolean>(`!!(${item(249)}.compareDocumentPosition(${newer}) & 4) && !!(${newer}.compareDocumentPosition(${item(941)}) & 4)`);
  assert.ok(order, 'the gap sits between the old part and the newest');

  await page.eval(`${newer}.scrollIntoView({ block: 'center' })`);
  const at = await topOf(page, 249);
  await page.eval(`${newer}.click()`);
  await waitFor(page, 'the next part', item(449));
  assert.ok(Math.abs((await topOf(page, 249)) - at) < 3, 'the last message before the gap stays put');
  for (let last = 449; last < 940; last += 200) {
    await waitFor(page, `up to ${last}`, `${item(Math.min(last, 940))} && !${newer}?.disabled`);
    await page.eval(`${newer}?.click()`);
  }
  await waitFor(page, 'no gap', `!${newer}`);
  const drawn = await page.eval<number[]>(`[...document.querySelectorAll('#log > [data-eid]')].map((e) => Number(e.dataset.eid))`);
  assert.deepEqual(
    drawn,
    [...new Set(drawn)].sort((a, b) => a - b),
    'in order, each once',
  );
  assert.ok(drawn.includes(500) && drawn.at(-1) === 1000);
});

test('Find counts what is not loaded and goes there a part at a time', { skip }, async () => {
  const page = await open('#/p/1/t/7');
  await waitFor(page, 'the chat', item(1000));
  const count = `document.querySelector('.find-count').textContent`;
  const up = () => page.eval(`document.querySelector('.find-step').click()`);
  const on = `Number(document.querySelector('#log mark.current')?.closest('[data-eid]')?.dataset.eid)`;
  await page.eval(`(() => { const i = document.querySelector('input.chat-find'); i.value = 'heron'; i.dispatchEvent(new Event('input')); })()`);
  await waitFor(page, 'the count', `${count} === '1/1+'`);
  assert.ok((await page.eval<number>('sent')) <= 60, 'typing loads nothing more');
  await up();
  await waitFor(page, 'the older match', `${on} === 300`);
  await waitFor(page, 'the count', `${count} === '1/2+'`);
  await up();
  await waitFor(page, 'the oldest match', `${on} === 90`);
  assert.ok((await page.eval<number>('sent')) <= 520, `${await page.eval('sent')} events came`);
});
