// Home's list (#1253): a row that leaves the list (its card answered) is gone in the same draw, with no struck-through
// "✓ Done" row left behind, and a scheme with no rows left loses its heading. Josh, 2026-11-20: "these should just be gone
// once done". Citadel's real front end in headless Chromium (test/browser.ts), with fetch answered in the page.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';
import { holds } from './holds.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(`
  window.ready = true;
  const mk = (id, project_id, number, title) => ({ id, project_id, kind: 'ticket', number, title, status: 'idle', updated_at: now, created_at: now - 1000 });
  const tickets = [mk(101, 1, 7, 'First minion'), mk(102, 1, 8, 'Second minion'), mk(103, 2, 9, 'Third minion')];
  window.waiting = [101, 102, 103];
  window.broken = [];
  function route(path) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null }, { id: 2, name: 'Beta', inbox: 0, icon: null }]);
    let m;
    if ((m = path.match(/^api\\/projects\\/(\\d+)$/))) {
      const id = Number(m[1]);
      return reply(200, { project: { id, name: id === 1 ? 'Alpha' : 'Beta', instructions: '' }, coordinator: { id: id * 100, project_id: id, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 }, tickets: tickets.filter((t) => t.project_id === id), seen: {}, person_notes: {}, pins: [] });
    }
    if (/^api\\/projects\\/\\d+\\/properties$/.test(path)) return reply(200, { keys: [], values: {} });
    if (/^api\\/tickets\\/\\d+\\/events$/.test(path)) return reply(200, { events: [], more: false, tasks: [] });
    if (path === 'api/home') return reply(200, {
      items: window.waiting.map((ticketId, i) => ({ id: i + 1, ticketId, kind: 'question', at: now })),
      tickets: tickets.filter((t) => window.waiting.includes(t.id)),
      schemes: [{ id: 1, name: 'Alpha', waiting: 0, working: 0, shipped: 0, daily: [] }, { id: 2, name: 'Beta', waiting: 0, working: 0, shipped: 0, daily: [] }],
      seen: {}, days: [], me: 'Cara', broken: window.broken,
    });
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

const rows = `[...document.querySelectorAll('.home-panel .thread-row .name')].map((n) => n.textContent.trim()).join('|')`;
const heads = `[...document.querySelectorAll('.home-panel .home-group > h3')].map((n) => n.firstChild.textContent.trim()).join('|')`;

test('a row that leaves Home goes at once, its scheme heading with the last one, and nothing is ticked off', { skip }, async () => {
  const page = await browser.page(`${app.base}#/home`, { width: 1280, height: 800 });
  await waitFor(page, 'three rows', `document.querySelectorAll('.home-panel .thread-row').length === 3`);
  assert.equal(await page.eval(heads), 'Alpha|Beta');
  const redraw = `import('/home.js').then((m) => m.refreshHome())`;
  await page.eval(`window.waiting = [101, 103]; ${redraw}`);
  await waitFor(page, 'the answered row to go', `document.querySelectorAll('.home-panel .thread-row').length === 2`);
  assert.equal(await page.eval(`document.querySelectorAll('.home-panel .done, .home-panel .done-chip').length`), 0);
  assert.equal(await page.eval(`${rows}.includes('Second')`), false);
  await page.eval(`window.waiting = [101]; ${redraw}`);
  await waitFor(page, "Beta's heading to go", `(${heads}) === 'Alpha'`);
  await page.eval(`window.waiting = []; ${redraw}`);
  await waitFor(page, 'the empty card', `document.querySelector('.home-panel').textContent.includes('Nothing needs you')`);
});

// A redraw between a row's press and its release waits for the release (#1499), so the click opens the minion.
test('a Home row opens its minion when Home redraws during the click', { skip }, async () => {
  const page = await browser.page(`${app.base}#/home`, { width: 1280, height: 800 });
  await page.eval(`window.waiting = [101, 102, 103]`);
  await waitFor(page, 'the rows', `document.querySelectorAll('.home-panel .thread-row').length === 3`);
  const { x, y } = await page.centre('.home-panel .thread-row[data-id="102"] .name');
  const at = { x, y, button: 'left', clickCount: 1 };
  await page.mouse(x, y);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
  await page.eval(`import('/home.js').then((m) => m.refreshHome())`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
  await waitFor(page, 'the chat open', `location.hash.startsWith('#/home/p/1/t/8')`);
});

// Folded shut means skipped (#1405): answering the last card in an open scheme doesn't open a row of a folded one.
for (const [folded, expect] of [
  [true, '#/home/p/1/t/7'],
  [false, '#/home/p/2/t/9'],
] as const) {
  test(`after an answer, Home ${folded ? 'skips' : 'moves on to'} a scheme folded ${folded ? 'shut' : 'open'}`, { skip }, async () => {
    const page = await browser.page(`${app.base}#/home`, { width: 1280, height: 800 });
    await page.eval(`localStorage.setItem('cc-home-folded', ${JSON.stringify(folded ? '[2]' : '[]')}); location.reload()`);
    await waitFor(page, 'the rows', `document.querySelectorAll('.home-panel .thread-row').length >= 1`);
    await page.eval(`location.hash = '#/home/p/1/t/7'`);
    await waitFor(page, 'the chat open', `location.hash === '#/home/p/1/t/7'`);
    // Answer 101's card: the list loses that row, the way /api/home does once it's settled.
    await page.eval(`window.waiting = [103]; import('/home.js').then((m) => m.homeEvent({ ticket_id: 101, kind: 'user_message', data: JSON.stringify({ answer: true, author: 'Cara' }) }))`);
    if (folded) await holds('Home stays at the chat', async () => (await page.eval<string>('location.hash')).startsWith(expect), { ms: 2500 });
    if (!folded) await waitFor(page, 'the move', `location.hash.startsWith('${expect}')`);
    assert.equal((await page.eval<string>('location.hash')).startsWith(expect), true);
  });
}

// The "broken" box (#2922): its chip opens what it names. Home's own address is only for chats, so a link to a page
// (a PC's card, CI) keeps its own. The box stays open, rows in sight, through Home's refreshes.
for (const [href, expect] of [
  ['#/p/1/machines/caras-laptop', '#/p/1/machines/caras-laptop'],
  ['#/p/1/ci', '#/p/1/ci'],
  ['#/p/1/t/7', '#/home/p/1/t/7'],
] as const) {
  test(`a broken row on Home opens ${href}`, { skip }, async () => {
    const page = await browser.page(`${app.base}#/home`, { width: 1280, height: 800 });
    const row = { scheme: 'Alpha', schemeId: 1, key: 'k', what: 'It broke', since: null, ringing: true, who: { kind: 'person', label: 'Open its card', href } };
    await page.eval(`window.broken = ${JSON.stringify([row, { ...row, key: 'k2', what: 'So did this' }])}; import('/home.js').then((m) => m.refreshHome())`);
    await waitFor(page, 'the box', `!!document.querySelector('.home-broken')`);
    await page.eval(`document.querySelector('.home-broken > summary').click()`);
    const shown = `[...document.querySelectorAll('.home-broken-row')].filter((r) => r.checkVisibility() && r.offsetHeight > 20).length`;
    await waitFor(page, 'both rows', `${shown} === 2`);
    await page.eval(`import('/home.js').then((m) => m.refreshHome())`);
    assert.equal(await page.eval(shown), 2, 'still open after a refresh');
    assert.equal(await page.eval(`document.querySelector('.home-broken-row a').getAttribute('href')`), expect);
    // The app sends an address it doesn't know back to Home.
    await page.eval(`document.querySelector('.home-broken-row a').click()`);
    await waitFor(page, "Home's overview to give way to the page", `!document.querySelector('.home-overview')`);
    await holds('the address stays', async () => (await page.eval<string>('location.hash')) === expect, { ms: 1000 });
  });
}
