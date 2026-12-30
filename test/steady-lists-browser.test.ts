// The lists redraw on every minion's news. What you're on stays where it is (#3158): the keyboard's place in the
// minions list, Needs you and Home, and the row under the pointer or, scrolled down, the rows on screen. News from
// your other tabs reaches this one too: a mention read there, a scheme hidden there. Citadel's real front end in headless Chromium.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, waitFor, type Browser, type Page, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(`
  window.ready = true;
  localStorage.setItem('cc-inbox-open', '1');
  window.mk = (i, over) => ({ id: 100 + i, project_id: 1, kind: 'ticket', number: i, title: 'Minion ' + i, status: 'idle', state: 'ready', updated_at: now - i * 1000, created_at: now - 600_000 - i * 1000, ...over });
  window.tickets = Array.from({ length: 60 }, (_, i) => mk(i + 1));
  window.waiting = tickets.slice(0, 30).map((t) => t.id);
  window.homeSchemes = [1, 2];
  const plot = (lead, build) => ({ lead, number: lead - 100, title: 'Plot ' + build, overseer: 'Overseer ' + build, name: 'Plot ' + build, build, members: [{ id: null, number: null, label: 'H' + build, title: 'Work ' + build, state: 'roster', word: 'next up' }], finished: 0, done: 'merged', next: 0, spend: 1 });
  window.plots = [plot(120, 7), plot(121, 8)];
  Object.assign(tickets[19], { build: 7 }), Object.assign(tickets[20], { build: 8 });
  window.reads = 0;
  window.lists = 0;
  localStorage.removeItem('cc-home-folded'); // a test here folds one, and the tests share a browser
  const item = (id, i) => ({ kind: 'state', ticketId: id, at: now - i, key: 'state:' + id });
  function route(path, url) {
    if (path === 'api/projects') lists++;
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 1, icon: null }, { id: 2, name: 'Beta', inbox: 0, icon: null, hidden: !homeSchemes.includes(2) }]);
    const scheme = Number(path.match(/^api\\/projects\\/(\\d+)$/)?.[1]);
    if (scheme) return reply(200, { project: { id: scheme, name: scheme === 1 ? 'Alpha' : 'Beta', instructions: '' }, coordinator: { id: 98 + scheme, project_id: scheme, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 }, tickets: scheme === 1 ? tickets : [], cabals: scheme === 1 ? window.plots : [], dismissed: 0, seen: {}, person_notes: {}, pins: [] });
    if (path === 'api/home') {
      const all = [...tickets.slice(0, 30), mk(90, { id: 290, project_id: 2, title: 'Beta minion' })].filter((t) => homeSchemes.includes(t.project_id) && !window.goneHome?.includes(t.id));
      return reply(200, { items: all.map((t, i) => item(t.id, i)), tickets: all, schemes: homeSchemes.map((id) => ({ id, name: id === 1 ? 'Alpha' : 'Beta', waiting: 0, working: 0, shipped: 0, daily: [] })), seen: {}, days: [], me: 'Cara', broken: [] });
    }
    if (/\\/events$/.test(path)) return reply(200, url.search.includes('after=') ? [] : { events: [], tasks: [], more: false });
    if (/seen$/.test(path)) return reply(200, { seen_at: now });
    if (/inbox$/.test(path)) { reads++; return reply(200, { items: waiting.map(item) }); }
  }
  window.send = (msg) => es.onmessage({ data: JSON.stringify(msg) });
  window.change = (id, over) => { const t = tickets.find((x) => x.id === id); Object.assign(t, over, { updated_at: Date.now() }); send({ type: 'ticket', ticket: { ...t } }); };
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

const LIST = '#threads .thread-row[data-id="110"]';
const STRIP = '.inbox-row[href$="/t/10"]';
const open = async (hash: string, rows: string, width = 1280, height = 800, touch = false) => {
  const page = await browser.page(`${app.base}${hash}`, { width, height, touch });
  await waitFor(page, 'the rows', `document.querySelectorAll('${rows}').length >= 30`);
  await settle(page);
  return page;
};
/** The redraws asked for so far have been drawn. */
const settle = (page: Page) => page.eval(`(async () => { for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r)); })()`);
const rowAt = (page: Page, x: number, y: number) => page.eval<string>(`document.elementFromPoint(${x}, ${y})?.closest('.thread-row, .inbox-row')?.querySelector('.name').textContent.trim() ?? ''`);
const key = async (page: Page, name: string, code: number, text?: string) => {
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code, text });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code });
};

for (const [where, selector] of [
  ['the minions list', LIST],
  ['Needs you', STRIP],
]) {
  test(`the keyboard stays on its row in ${where} when another minion changes`, { skip }, async () => {
    const page = await open('#/p/1', '#threads .thread-row');
    await page.eval(`document.querySelector('${selector}').focus()`);
    await page.eval(`window.was = document.activeElement; change(105, { title: 'Renamed' })`);
    await waitFor(page, 'the redraw', `!was.isConnected`);
    assert.equal(await page.eval(`document.activeElement === document.querySelector('${selector}')`), true);
  });
}

test('the keyboard stays on what it pressed: the Needs you toggle, and a scheme’s fold on Home', { skip }, async () => {
  const page = await open('#/p/1', '#threads .thread-row');
  await page.eval(`document.querySelector('.inbox-strip .inbox-toggle').focus()`);
  await key(page, 'Enter', 13, '\r');
  assert.deepEqual(await page.eval(`[document.activeElement.className, document.activeElement.getAttribute('aria-expanded')]`), ['inbox-toggle', 'false']);

  const home = await open('#/home', '.home-panel .thread-row');
  await home.eval(`document.querySelectorAll('.home-fold')[1].focus()`);
  await key(home, 'Enter', 13, '\r');
  assert.deepEqual(await home.eval(`[document.activeElement.title, document.activeElement.getAttribute('aria-expanded')]`), ['Expand Beta', 'false']);
});

test('the keyboard stays on the second Plot’s own toggle, and is let go rather than put on a lookalike', { skip }, async () => {
  const page = await open('#/p/1', '#threads .thread-row');
  const toggles = `[...document.querySelectorAll('.cabal-toggle')]`;
  assert.equal(await page.eval(`${toggles}.length`), 2);
  const was = await page.eval(`${toggles}.map((t) => t.ariaExpanded).join()`);
  await page.eval(`${toggles}[1].focus()`);
  await key(page, 'Enter', 13, '\r');
  assert.equal(await page.eval(`${toggles}.indexOf(document.activeElement)`), 1);
  assert.notEqual(await page.eval(`${toggles}.map((t) => t.ariaExpanded).join()`), was);
  // Two that nothing tells apart: neither gets the next Enter.
  await page.eval(`(async () => {
    const { steady } = await import('/steady.js');
    const box = document.querySelector('.home-panel, #threads').parentElement.appendChild(document.createElement('div'));
    const draw = () => box.replaceChildren(...[1, 2].map(() => Object.assign(document.createElement('button'), { className: 'same', textContent: 'Open' })));
    draw();
    box.lastChild.focus();
    steady(box, draw);
  })()`);
  assert.equal(await page.eval(`document.activeElement === document.body`), true);
});

test('Needs you growing by a row leaves the scrolled minions list where it is', { skip }, async () => {
  const page = await open('#/p/1', '#threads .thread-row');
  await page.eval(`waiting = []; import('/inbox.js').then((m) => m.refreshInbox())`);
  await waitFor(page, 'none waiting', `!!document.querySelector('.inbox-empty')`);
  await page.eval(`document.querySelector('${LIST}').closest('.sidebar').scrollTop = 600`);
  const top = `document.querySelector('#threads .thread-row[data-id="130"]').getBoundingClientRect().top`;
  const was = await page.eval<number>(top);
  await page.eval(`waiting = [101, 102, 103]; import('/inbox.js').then((m) => m.refreshInbox())`);
  await waitFor(page, 'three waiting', `document.querySelectorAll('.inbox-row').length === 3`);
  assert.ok(Math.abs((await page.eval<number>(top)) - was) <= 1);
});

for (const [where, width, scroller] of [
  ['the minions list', 1280, `document.querySelector('.sidebar')`],
  ['a mid-width window, where the page scrolls', 1000, 'document.scrollingElement'],
] as const)
  test(`scrolled down ${where}, the rows on screen stay put when one above leaves or joins`, { skip }, async () => {
    const page = await open('#/p/1', '#threads .thread-row', width);
    await page.eval(`${scroller}.scrollTop = 1500`);
    const x = await page.eval<number>(`document.querySelector('${LIST}').getBoundingClientRect().left + 40`);
    const was = await rowAt(page, x, 500);
    assert.match(was, /Minion \d+/);
    await page.eval(`change(102, { status: 'closed' }); change(103, { status: 'closed' })`);
    await waitFor(page, 'the two to leave', `!document.querySelector('#threads section:not(.g-closed) .thread-row[data-id="103"]')`);
    assert.equal(await rowAt(page, x, 500), was);
    await page.eval(`change(102, { status: 'idle' })`);
    await waitFor(page, 'it to come back', `!!document.querySelector('#threads .thread-row[data-id="102"]')`);
    assert.equal(await rowAt(page, x, 500), was);
  });

test('scrolled down Home, the rows on screen stay put when one above leaves', { skip }, async () => {
  const page = await open('#/home', '.home-panel .thread-row');
  await page.eval(`document.querySelector('.home-panel').closest('.sidebar').scrollTop = 150`);
  const x = await page.eval<number>(`document.querySelector('.home-panel .thread-row').getBoundingClientRect().left + 40`);
  const was = await rowAt(page, x, 500);
  assert.match(was, /Minion \d+/);
  await page.eval(`window.goneHome = [102, 103]; import('/home.js').then((m) => m.refreshHome())`);
  await waitFor(page, 'the two to leave', `!document.querySelector('.home-panel .thread-row[data-id="103"]')`);
  assert.equal(await rowAt(page, x, 500), was);
});

test('news on top of Needs you waits above the row you point at, and shows once the pointer leaves', { skip }, async () => {
  const page = await open('#/p/1', '#threads .thread-row');
  const { x, y } = await page.centre('.inbox-row[href$="/t/3"] .name');
  await page.mouse(x, y);
  const was = await rowAt(page, x, y);
  const news = (id: number) => page.eval(`waiting.unshift(${id}); change(${id}, { state: 'ready' }); import('/inbox.js').then((m) => m.refreshInbox())`);
  await news(150);
  await waitFor(page, 'the newcomer', `!!document.querySelector('.inbox-row[href$="/t/50"]')`);
  assert.equal(await rowAt(page, x, y), was);
  await page.mouse(900, 600);
  assert.equal(await page.eval(`document.querySelector('.inbox-rows').scrollTop`), 0);
  // Nobody pointing at it and not scrolled: the newest shows on top.
  await news(151);
  await waitFor(page, 'the next one', `!!document.querySelector('.inbox-row[href$="/t/51"]')`);
  assert.equal(await page.eval(`document.querySelector('.inbox-rows').scrollTop`), 0);
});

for (const leave of ['the pointer leaves', 'it leaves the window', 'you scroll it yourself'])
  test(`a list that made room above a resting mouse holds through later news, until ${leave}`, { skip }, async () => {
    const page = await open('#/p/1', '#threads .thread-row');
    const { x, y } = await page.centre('.inbox-row[href$="/t/3"] .name');
    const top = () => page.eval<number>(`document.querySelector('.inbox-rows').scrollTop`);
    const news = async (id: number) => {
      await page.eval(`waiting.unshift(${id}); change(${id}, { state: 'ready' }); import('/inbox.js').then((m) => m.refreshInbox())`);
      await waitFor(page, 'the newcomer', `!!document.querySelector('.inbox-row[href$="/t/${id - 100}"]')`);
      await settle(page);
    };
    await page.mouse(x, y);
    const was = await rowAt(page, x, y);
    await news(150);
    await page.eval(`(() => { const now = performance.now.bind(performance); performance.now = () => now() + 60_000; })()`);
    for (const id of [151, 152]) {
      await news(id);
      assert.equal(await rowAt(page, x, y), was);
    }
    if (leave === 'you scroll it yourself') {
      await page.eval(`document.querySelector('.inbox-rows').scrollTop = 20`);
      await page.mouse(900, 600);
      assert.equal(await top(), 20);
      return;
    }
    if (leave === 'the pointer leaves') await page.mouse(900, 600);
    else await page.mouse(-10, -10);
    assert.equal(await top(), 0);
  });

test('in a mid-width window, where the page scrolls, it goes back to its top once the pointer leaves the list', { skip }, async () => {
  const page = await open('#/p/1', '#threads .thread-row', 1000, 1600);
  await page.eval(`waiting = []; change(102, { status: 'closed' }); import('/inbox.js').then((m) => m.refreshInbox())`);
  await waitFor(page, 'it to leave', `!document.querySelector('#threads section:not(.g-closed) .thread-row[data-id="102"]')`);
  await page.eval('document.scrollingElement.scrollTop = 0');
  const { x, y } = await page.centre('#threads .thread-row[data-id="105"] .name');
  await page.mouse(x, y);
  const was = await rowAt(page, x, y);
  assert.match(was, /Minion 5$/);
  await page.eval(`change(102, { status: 'idle' })`);
  await waitFor(page, 'it to come back', `!!document.querySelector('#threads section:not(.g-closed) .thread-row[data-id="102"]')`);
  await settle(page);
  assert.equal(await rowAt(page, x, y), was);
  assert.ok((await page.eval<number>('document.scrollingElement.scrollTop')) > 0, 'the page made room');
  const right = await page.eval<number>(`document.querySelector('.sidebar').getBoundingClientRect().right`);
  await page.mouse(right + 60, 400);
  assert.equal(await page.eval('document.scrollingElement.scrollTop'), 0);
});

test('a minion read in your other tab is read here, and only yours', { skip }, async () => {
  const page = await open('#/p/1', '#threads .thread-row');
  const seen = `import('/base.js').then((m) => m.view.seen[104] ?? 0)`;
  const reads = await page.eval<number>(`reads`);
  await page.eval(`send({ type: 'seen', name: 'Josh', projectId: 1, ticketId: 104, seen_at: now + 5000, mention: true })`);
  await settle(page);
  assert.equal(await page.eval(seen), 0);
  await page.eval(`send({ type: 'seen', name: 'Cara', projectId: 1, ticketId: 104, seen_at: now + 5000, mention: true })`);
  assert.equal(await page.eval(`(async () => (await ${seen}) - now)()`), 5000);
  await waitFor(page, 'Needs you read again', `reads > ${reads}`);
  // Another scheme's: its pill counted an offered reply until now, and only the server can say what is left.
  const listed = await page.eval<number>(`lists`);
  await page.eval(`send({ type: 'seen', name: 'Cara', projectId: 2, ticketId: 290, seen_at: now + 5000, mention: false })`);
  await waitFor(page, 'the counts read again', `lists > ${listed}`);
});

test('a scheme hidden in another tab leaves Home at once, and comes back when shown', { skip }, async () => {
  const page = await open('#/home', '.home-panel .thread-row');
  const beta = `document.querySelector('.home-panel .thread-row[data-id="290"]')`;
  assert.equal(await page.eval(`!!${beta}`), true);
  await page.eval(`homeSchemes = [1]; send({ type: 'hidden', name: 'Cara', projectId: 2, hidden: true })`);
  await waitFor(page, 'Beta to leave', `!${beta}`);
  await page.eval(`homeSchemes = [1, 2]; send({ type: 'hidden', name: 'Cara', projectId: 2, hidden: false })`);
  await waitFor(page, 'Beta to come back', `!!${beta}`);
});

for (const [what, news] of [
  ['another minion joins above it', `tickets.unshift(mk(80, { created_at: Date.now(), updated_at: Date.now() })); change(180, {})`],
  ['it moves into a Plot', `change(105, { build: 7 })`],
] as const)
  test(`a tap lands on the minion the finger came down on when ${what} mid-tap`, { skip }, async () => {
    const page = await open('#/p/1', '#threads .thread-row', 390, 844, true);
    await page.eval(`document.querySelector('.inbox-strip .inbox-toggle').click(); document.querySelector('.citadel-drawer-handle.right').click()`);
    await waitFor(page, 'the drawer', `!!document.querySelector('.citadel-drawer .thread-row')`);
    await settle(page);
    // A phone sends the click some time after the finger lifts, to whatever is under it by then. Looked up by hand:
    // a fast machine's own comes within 2 ms, and hides a redraw that didn't wait for it.
    const hit = await page.eval(`(async () => {
      const row = document.querySelector('#threads .thread-row[data-id="105"]'), r = row.querySelector('.name').getBoundingClientRect();
      const x = r.left + 20, y = r.top + r.height / 2;
      const under = () => document.elementFromPoint(x, y);
      const send = (type) => under().dispatchEvent(new PointerEvent(type, { pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true }));
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      if (!row.contains(under())) return 'the row is covered';
      send('pointerdown');
      ${news};
      await wait(60);
      send('pointerup');
      await wait(60);
      return under().closest('.thread-row')?.dataset.id;
    })()`);
    assert.equal(hit, '105');
  });

test('a long press sends no click, and what it held back is drawn all the same', { skip }, async () => {
  const page = await open('#/p/1', '#threads .thread-row', 390, 844, true);
  await page.eval(`(() => {
    const send = (type) => document.querySelector('#threads .thread-row[data-id="105"]').dispatchEvent(new PointerEvent(type, { pointerType: 'touch', bubbles: true }));
    send('pointerdown');
    change(106, { title: 'Renamed' });
    send('pointerup');
  })()`);
  await waitFor(page, 'the new name', `document.querySelector('#threads .thread-row[data-id="106"]').textContent.includes('Renamed')`);
});
