// While a save is stuck on a slow disk, pages are answered without it (#3080, src/reader.ts): the page says it is catching
// up and asks again, and a chat's live messages wait, so the one the answer lacked is neither lost nor out of order.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(
  `
  window.ready = true;
  const minion = (id, number, title) => ({ id, project_id: 1, kind: number ? 'ticket' : 'coordinator', number, title, status: 'idle', updated_at: now - 1, created_at: now - 600_000 });
  window.b = minion(102, 2, 'Minion B');
  const note = (id, text) => ({ id, ticket_id: 102, kind: 'note', data: JSON.stringify({ text }), created_at: now + id });
  window.note = note;
  window.saved = [note(1, 'first')];
  window.behind = true; // a save is stuck: every answer lacks it
  window.asks = [];
  // The page's waits of a second and more, twenty times shorter.
  const wait = window.setTimeout;
  window.setTimeout = (f, ms, ...rest) => wait(f, ms >= 1000 && ms < 60_000 ? ms / 20 : ms, ...rest);
  const answer = (body) => {
    const r = reply(200, body);
    if (window.behind) r.headers.set('X-Citadel-Behind', '1');
    return r;
  };
  function route(path, url) {
    asks.push(path);
    if (path === 'api/projects/1/members' || path === 'api/people') return answer([]);
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null }]);
    if (path === 'api/projects/1') return answer({ project: { id: 1, name: 'Alpha', instructions: '' }, coordinator: minion(100, 0, 'Taskmaster'), tickets: [b], dismissed: 0, seen: {}, person_notes: {}, pins: [], builds: [], build_previews: [], cabals: [] });
    if (/\\/events$/.test(path)) {
      if (url.searchParams.get('after')) asks.push('after');
      const after = Number(url.searchParams.get('after') ?? 0);
      const events = saved.filter((e) => e.id > after);
      return answer(url.search.includes('after=') ? events : { events, tasks: [], more: false });
    }
    if (path === 'api/tickets/102') return answer({ ticket: b });
    if (/seen$/.test(path)) return reply(200, { seen_at: now });
  }
`,
  { open: true, hello: true },
);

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

test('a chat opened while a save is stuck catches up once it lands, in order', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/2`, { width: 1280, height: 800 });
  const text = `(document.getElementById('log')?.innerText ?? '')`;
  await waitFor(page, 'the chat, as far as it is saved', `${text}.includes('first')`);
  await waitFor(page, 'Catching up…', `document.querySelector('.reconnecting')?.textContent === 'Catching up…'`);
  // The stuck save is 'second'; 'third' comes live after it.
  await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'event', ticketId: 102, event: note(3, 'third') }) })`);
  assert.equal(await page.eval(`${text}.includes('third')`), false, 'it waits for the one before it');
  await page.eval(`saved.push(note(2, 'second'), note(3, 'third')); behind = false;`);
  await waitFor(page, 'both, in order', `/first[^]*second[^]*third/.test(${text})`);
  await waitFor(page, 'the chip gone', `!document.querySelector('.reconnecting')`);
  assert.equal(await page.eval(`${text}.split('third').length`), 2, 'once each');
});

test('a message told live just as the chat is drawn waits for the stuck one before it', { skip }, async () => {
  const page = await browser.page(`${app.base}#/`, { width: 1280, height: 800 });
  // The moment the first message is on screen, before the chat has asked what came since.
  await page.eval(`new MutationObserver((_, o) => {
    if (!document.getElementById('log')?.innerText.includes('first')) return;
    o.disconnect();
    window.toldBeforeAsk = !asks.some((p) => p === 'after');
    es.onmessage({ data: JSON.stringify({ type: 'event', ticketId: 102, event: note(3, 'third') }) });
  }).observe(document.body, { childList: true, subtree: true })`);
  await page.eval(`location.hash = '#/p/1/t/2'`);
  await waitFor(page, 'the live message told', `window.toldBeforeAsk`);
  await page.eval(`saved.push(note(2, 'second'), note(3, 'third')); behind = false;`);
  await waitFor(page, 'all three, in order', `/first[^]*second[^]*third/.test(document.getElementById('log').innerText)`);
});

test('a page with no chat, read while a save is stuck, is loaded afresh once, when the save is in', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/settings`, { width: 1280, height: 800 });
  await waitFor(page, 'the chip', `!!document.querySelector('.reconnecting')`);
  await page.eval(`document.querySelector('main').dataset.drawn = 'before'; document.querySelector('main').append(Object.assign(document.createElement('i'), { id: 'kept' }));`);
  const before = await page.eval<number>(`asks.length`);
  await waitFor(page, 'a few more asks', `asks.length >= ${before + 3}`);
  assert.ok(await page.eval(`!!document.getElementById('kept')`), 'the page is not redrawn while the save is stuck');
  await page.eval(`behind = false`);
  await waitFor(page, 'the page loaded afresh', `!document.getElementById('kept') && !document.querySelector('.reconnecting')`);
});

test("text typed on such a page and not saved yet isn't lost to that fresh load", { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/settings`, { width: 1280, height: 800 });
  await waitFor(page, 'the chip', `!!document.querySelector('.reconnecting')`);
  // As the Instructions box marks itself while it holds an unsaved edit; the person has clicked elsewhere since.
  await page.eval(`document.querySelector('main').append(Object.assign(document.createElement('textarea'), { id: 'mine', value: 'half a rule' })); document.getElementById('mine').setAttribute('data-draft', '');`);
  await page.eval(`behind = false; asks.length = 0;`);
  await waitFor(page, 'a few asks, all with the saves in', `asks.length >= 3`);
  assert.equal(await page.eval(`document.getElementById('mine')?.value`), 'half a rule');
  await page.eval(`document.getElementById('mine').removeAttribute('data-draft')`);
  await waitFor(page, 'loaded afresh once it is saved', `!document.getElementById('mine') && !document.querySelector('.reconnecting')`);
});
