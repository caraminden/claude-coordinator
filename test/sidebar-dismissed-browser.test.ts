// A big scheme's dismissed minions must not make every minion update expensive (#1077). Each `ticket` message
// on the stream redraws the whole minions list; with a thousand dismissed minions each redraw built a thousand
// hidden rows, each stamping its "Dismissed at" with a fresh date formatter: a quarter second of main thread
// per update on a desktop, a second or more on a phone, so typing and scrolling froze while minions ran.
// Citadel's real front end in headless Chromium (test/browser.ts), with fetch answered in the page.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, launch, waitFor, type Browser, type Page, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(`
  window.ready = true;
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  window.running = { id: 101, project_id: 1, kind: 'ticket', number: 1, title: 'A running minion', status: 'running', updated_at: now, created_at: now - 600_000 };
  const closed = Array.from({ length: 1000 }, (_, i) => ({ id: 200 + i, project_id: 1, kind: 'ticket', number: 2 + i, title: 'Dismissed minion ' + i, status: 'closed', properties: { area: i % 100 === 7 ? 'rare' : i % 2 ? 'odd' : 'even' }, updated_at: now - i * 60_000, created_at: now - 86_400_000 * 30, closed_at: now - i * 3_600_000 }));
  window.closedFetches = [];
  const closedPage = (q) => {
    window.closedFetches.push(url_(q));
    if (q.get('number')) return { tickets: closed.filter((t) => t.number === Number(q.get('number'))) };
    let rows = closed;
    const props = q.get('props') && JSON.parse(q.get('props'));
    if (props) rows = rows.filter((t) => props.every(([k, vs]) => vs.includes(t.properties[k])));
    const matched = props ? rows.length : undefined;
    if (q.get('before')) rows = rows.filter((t) => t.updated_at < Number(q.get('before')) || (t.updated_at === Number(q.get('before')) && t.id < Number(q.get('before_id'))));
    const limit = Number(q.get('limit')) || rows.length;
    return { tickets: rows.slice(0, limit), more: rows.length > limit, matched };
  };
  const url_ = (q) => String(q);
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null }]);
    if (path === 'api/projects/1') return reply(200, url.search.includes('tickets=closed') ? closedPage(url.searchParams) : { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [running], dismissed: closed.length, seen: {}, person_notes: {}, pins: [] });
    let m;
    if ((m = path.match(/^api\\/tickets\\/(\\d+)$/))) return reply(200, { ticket: m[1] === '100' ? coordinator : m[1] === '101' ? running : closed[m[1] - 200] });
    if (/\\/events$/.test(path)) return reply(200, url.search.includes('after=') ? [] : { events: [], tasks: [], more: false });
    if (/seen$/.test(path)) return reply(200, { seen_at: now });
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

// The list now draws a frame after a message (#1532).
const frame = (page: Page) => page.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
const pickArea = (page: Page, v: string | null) =>
  page.eval(`(async () => {
  const { propFilter } = await import('/properties.js');
  propFilter.projectId = 1;
  propFilter.picks = new Map(${v ? `[['area', new Set(['${v}'])]]` : ''});
  (await import('/sidebar.js')).renderSidebar();
  })()`);
const closedCount = `document.querySelector('#threads details.g-closed summary .count').textContent`;
const closedNumbers = `[...document.querySelectorAll('#threads details.g-closed .thread-row')].map((r) => Number(r.textContent.match(/Dismissed minion (\\d+)/)[1]))`;
const closedRows = `document.querySelectorAll('#threads details.g-closed .thread-row').length`;

test('a shut Dismissed list builds no rows, at first or when minion updates redraw the list', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the Dismissed list', `document.querySelector('#threads details.g-closed')`);
  assert.equal(await page.eval(closedRows), 0);
  // No timing here (a slow runner would flake it): tools/typing-lag.ts measures the redraws. Before the fix each update took about 250 ms.
  await page.eval(`(() => { for (let n = 1; n <= 20; n++) es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...running, last_activity: 'Running commands ' + n, updated_at: Date.now() } }) }); })()`);
  await frame(page);
  assert.match(await page.eval<string>(`document.querySelector('#threads .thread-row.s-running').textContent`), /Running commands 20/);
  assert.equal(await page.eval(closedRows), 0);
});

test('a scheme load fetches no dismissed minions; opening the list fetches one page, and more come on scroll', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the Dismissed list', `document.querySelector('#threads details.g-closed')`);
  assert.equal(await page.eval(`closedFetches.length`), 0);
  assert.match(await page.eval<string>(`document.querySelector('#threads details.g-closed summary').textContent`), /1000/);
  await page.eval(`document.querySelector('#threads details.g-closed summary').click()`);
  await waitFor(page, 'the first page', `${closedRows} === 50`);
  assert.equal(await page.eval(`closedFetches.length`), 1);
  await page.eval(`document.querySelector('#threads').scrollTop = 1e9; document.querySelector('#threads details.g-closed').scrollIntoView(false); window.scrollTo(0, 1e9); [...document.querySelectorAll('#threads *')].forEach((e) => { if (e.scrollHeight > e.clientHeight) e.scrollTop = 1e9; })`);
  await waitFor(page, 'more rows on scroll', `${closedRows} > 50`);
});

test('a property filter reads the dismissed minions it lets through a page at a time, never all of them', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the Dismissed list', `document.querySelector('#threads details.g-closed')`);
  await page.eval(`document.querySelector('#threads details.g-closed summary').click()`);
  await waitFor(page, 'the first page', `${closedRows} === 50`);
  await pickArea(page, 'even');
  await waitFor(page, 'how many the filter lets through', `${closedCount} === '500'`);
  await waitFor(page, 'its first page', `${closedRows} >= 50`);
  assert.ok((await page.eval<number>(`closedFetches.length`)) <= 3, 'a page or two, where it read all 20');
  // The ones far down the list come in one read.
  await pickArea(page, 'rare');
  await waitFor(page, 'the ten that match', `${closedRows} === 10 && ${closedCount} === '10'`);
  assert.ok((await page.eval<number>(`closedFetches.length`)) <= 5);
  // With the filter off, what it found further down waits for its page: the list has no gap.
  await pickArea(page, null);
  await frame(page);
  const at = await page.eval<number[]>(closedNumbers);
  assert.deepEqual(
    at,
    at.map((_, i) => i),
  );
});

test('a filter put on before the list is opened leaves no gap when it comes off, and a search under it asks for its matches only', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the Dismissed list', `document.querySelector('#threads details.g-closed')`);
  await pickArea(page, 'rare');
  await page.eval(`document.querySelector('#threads details.g-closed summary').click()`);
  await waitFor(page, 'the ten that match', `${closedRows} === 10`);
  await pickArea(page, null);
  await waitFor(page, 'the newest page, whole', `${closedRows} >= 50 && ${closedNumbers}.every((n, i) => n === i)`);
  // A matching minion reopened leaves the filter's count, with pages of it still unread.
  await pickArea(page, 'even');
  await waitFor(page, 'the count', `${closedCount} === '500'`);
  // One far down the list, never read here, gains the value: the server is asked how many it is now.
  await page.eval(`(() => { closed[901].properties = { area: 'even' }; es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: closed[901] }) }); })()`);
  await waitFor(page, 'one more', `${closedCount} === '501'`);
  await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...closed[0], status: 'idle', updated_at: Date.now() } }) })`);
  await waitFor(page, 'one fewer', `${closedCount} === '500'`);
  // Under a filter whose matches are all in hand there is nothing to ask; the next filter's are asked for.
  await pickArea(page, 'rare');
  await waitFor(page, 'the ten that match again', `${closedRows} === 10`);
  await page.eval(`(() => { const i = document.querySelector('.thread-search'); i.value = 'minion 9'; i.dispatchEvent(new Event('input')); })()`);
  await pickArea(page, 'even');
  await waitFor(page, 'the search with the filter', `closedFetches.some((q) => q.includes('q=minion') && decodeURIComponent(q).includes('"even"'))`);
  await pickArea(page, 'odd');
  await waitFor(page, 'the search again with the new one', `closedFetches.some((q) => q.includes('q=minion') && decodeURIComponent(q).includes('"odd"'))`);
});

test('opening the Dismissed list builds its rows, each with when it was dismissed, and they stay through a redraw', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the Dismissed list', `document.querySelector('#threads details.g-closed')`);
  await page.eval(`document.querySelector('#threads details.g-closed summary').click()`);
  await waitFor(page, 'the dismissed rows', `${closedRows} === 50`);
  const stamps = await page.eval<string[]>(`[0, 49].map((i) => document.querySelectorAll('#threads details.g-closed .closed-at')[i].textContent)`);
  assert.match(stamps[0], /^Dismissed \d{1,2}:\d\d [AP]M P[SD]T$/);
  assert.match(stamps[1], /^Dismissed [A-Z][a-z]{2} \d{1,2}(, \d{4})?$/);
  await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...running, last_activity: 'More' } }) })`);
  await frame(page);
  assert.equal(await page.eval(closedRows), 50);
  assert.equal(await page.eval(`document.querySelector('#threads details.g-closed').open`), true);
});

test('a link to a dismissed minion opens the Dismissed list at its row', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/500`, { width: 1280, height: 800 });
  await waitFor(page, "the dismissed minion's row", `document.querySelector('#threads details.g-closed[open] .thread-row.active')`);
  assert.match(await page.eval<string>(`document.querySelector('#threads .thread-row.active').textContent`), /Dismissed minion 498/);
});

test('a redraw reuses the Dismissed rows whose minion did not change, and rebuilds the one that did', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the Dismissed list', `document.querySelector('#threads details.g-closed')`);
  await page.eval(`document.querySelector('#threads details.g-closed summary').click()`);
  await waitFor(page, 'the dismissed rows', `${closedRows} === 50`);
  await page.eval(`(() => { window.before = [...document.querySelectorAll('#threads details.g-closed .thread-row')]; window.group = document.querySelector('#threads details.g-closed'); })()`);
  const nodes = await page.eval<number>(`document.getElementById('threads').childNodes.length`);
  // An update to the running minion redraws the list: every dismissed row and the list itself stay the same nodes.
  await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...running, last_activity: 'More' } }) })`);
  assert.equal(await page.eval(`[...document.querySelectorAll('#threads details.g-closed .thread-row')].every((r, i) => r === before[i]) && document.querySelector('#threads details.g-closed') === group`), true);
  for (let n = 0; n < 3; n++) await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...running, last_activity: 'Again ${n}' } }) })`);
  await frame(page);
  assert.equal(await page.eval(`document.getElementById('threads').childNodes.length`), nodes); // no empty text nodes pile up
  // A dismissed minion that changes gets a new row in its place; its neighbours keep theirs.
  await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...closed[5], title: 'Renamed', updated_at: closed[5].updated_at + 1 } }) })`);
  await frame(page);
  const same = await page.eval<boolean[]>(`[...document.querySelectorAll('#threads details.g-closed .thread-row')].map((r, i) => r === before[i])`);
  assert.equal(same.length, 50);
  assert.equal(same.filter((x) => !x).length, 1);
  assert.match(await page.eval<string>(`document.querySelectorAll('#threads details.g-closed .thread-row')[0].textContent + document.querySelector('#threads details.g-closed').textContent`), /Renamed/);
});

test("searching a number shows the minion's full row, not a bare link", { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, "the minion's row", `document.querySelector('#threads .thread-row.s-running')`);
  await page.eval(`(() => { const i = document.querySelector('.thread-search'); i.value = '1'; i.dispatchEvent(new Event('input')); })()`);
  await waitFor(page, 'the result row', `document.querySelector('#threads .thread-row')`);
  assert.match(await page.eval<string>(`document.querySelector('#threads .thread-row').textContent`), /A running minion/);
  assert.equal(await page.eval(`document.querySelector('#threads section.column').children.length`), 2); // heading and row only
});
