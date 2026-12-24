// Reopening a chat kept in the page's cache draws it once and only appends what arrived since (#1531). It used
// to draw the cached copy, ask for what's new, and then draw the whole chat a second time, and the catch-up
// asked the server twice. Citadel's real front end in headless Chromium (test/browser.ts), fetch answered in the page.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

// Minion 7 has three messages. Once the test sets window.newer, its catch-ups (events?after=) are counted and held
// until release(), then bring a fourth. window.es is the page's stream, for a live event.
const STUB = pageStub(`
  window.ready = true;
  window.afters = 0;
  let open;
  const held = new Promise((r) => (open = r));
  window.release = () => open();
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const minion = (id, number) => ({ id, project_id: 1, kind: 'ticket', number, title: 'Minion ' + number, status: 'idle', updated_at: now, created_at: now - 600_000 });
  const tickets = [minion(101, 7), minion(102, 8)];
  const said = (id, text) => ({ id, ticket_id: 101, kind: 'user_message', data: JSON.stringify({ text, author: 'Josh' }), created_at: now - 60_000 + id });
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets, seen: { 101: now, 102: now }, person_notes: {}, pins: [] });
    let m;
    if ((m = path.match(/^api\\/tickets\\/(\\d+)$/))) return reply(200, { ticket: [coordinator, ...tickets].find((t) => String(t.id) === m[1]) });
    if ((m = path.match(/^api\\/tickets\\/(\\d+)\\/events$/))) {
      const after = url.searchParams.get('after');
      if (m[1] !== '101') return reply(200, after ? [] : { events: [], tasks: [], more: false });
      if (!after) return reply(200, { events: [said(1, 'First'), said(2, 'Second'), said(3, 'Third')], tasks: [], more: false });
      if (!window.newer) return reply(200, []);
      window.afters++;
      return held.then(() => reply(200, Number(after) < 4 ? [said(4, 'Caught up')] : []));
    }
    if (/seen$/.test(path)) return reply(200, { seen_at: now });
  }
  window.said = said;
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

test('reopening a cached chat keeps what it drew and appends what is new, with one catch-up request', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1280, height: 800 });
  await waitFor(page, 'the chat', `document.querySelector('#log [data-eid="3"]')`);
  await page.eval(`location.hash = '#/p/1/t/8'`);
  await waitFor(page, 'the other chat', `!document.querySelector('#log [data-eid="3"]') && document.getElementById('ticket-head')?.textContent.includes('Minion 8')`);
  await page.eval(`window.newer = true; location.hash = '#/p/1/t/7'`);
  await waitFor(page, 'the chat again', `(window.first = document.querySelector('#log [data-eid="1"]'))`);
  // A live event that arrives while the catch-up is out waits for it, so the one before it isn't skipped.
  await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'event', event: said(5, 'Live') }) })`);
  await page.eval('release()');
  await waitFor(page, 'the live message', `document.querySelector('#log [data-eid="5"]')`);
  await page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  assert.equal(await page.eval<boolean>('window.first.isConnected'), true, 'the chat was drawn a second time after the catch-up');
  assert.deepEqual(await page.eval<string[]>(`[...document.querySelectorAll('#log [data-eid]')].map((el) => el.dataset.eid)`), ['1', '2', '3', '4', '5']);
  assert.equal(await page.eval<number>('window.afters'), 1, 'the catch-up asked the server more than once');
});

test('an update to the open minion keeps the header parts it did not change, and what you typed in find', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/8`, { width: 1280, height: 800 });
  await waitFor(page, 'the header', `document.querySelector('#ticket-head input') && [...document.querySelectorAll('#ticket-head button')].some((b) => /^Pin/.test(b.textContent.trim()))`);
  await page.eval(`(() => {
    const head = document.getElementById('ticket-head');
    window.kept = [head.querySelector('h1, h2'), ...[...head.querySelectorAll('button')].filter((b) => !/Pin/.test(b.textContent))];
    const find = head.querySelector('input');
    find.value = 'fox';
    find.dispatchEvent(new Event('input', { bubbles: true }));
    [...head.querySelectorAll('button')].find((b) => /^Pin/.test(b.textContent.trim())).click();
  })()`);
  await waitFor(page, 'the header after pinning', `[...document.querySelectorAll('#ticket-head button')].some((b) => /Pinned|Unpin/.test(b.textContent))`);
  assert.ok((await page.eval<number>('window.kept.length')) > 1, 'the header has parts to keep');
  assert.deepEqual(await page.eval<string[]>(`window.kept.filter((el) => !el.isConnected).map((el) => el.textContent.trim())`), [], 'these were drawn again');
  assert.equal(await page.eval<string>(`document.querySelector('#ticket-head input')?.value`), 'fox');
});

test('the status line keeps focus while it opens, closes and is updated', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/8`, { width: 1280, height: 800 });
  await waitFor(page, 'the status line, and the composer taking focus', `document.querySelector('#ticket-head .progress-line') && document.activeElement?.tagName === 'TEXTAREA'`);
  const state = `(() => {
    const line = document.querySelector('#ticket-head .progress-line');
    const box = line.parentElement;
    return [document.activeElement === line, line.getAttribute('aria-expanded'), !!box.querySelector('.progress-detail'), box.querySelectorAll('.progress-line').length, box.children.length];
  })()`;
  await page.eval(`(() => { const line = document.querySelector('#ticket-head .progress-line'); line.focus(); line.click(); })()`);
  assert.deepEqual(await page.eval(state), [true, 'true', true, 1, 3]);
  await page.eval(`document.querySelector('#ticket-head .progress-line').click()`);
  assert.deepEqual(await page.eval(state), [true, 'false', false, 1, 2]);
  await page.eval(`es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...tickets[1], status: 'error' } }) })`);
  await waitFor(page, 'the new state', `!/Idle/.test(document.querySelector('#ticket-head .progress-line').textContent)`);
  assert.deepEqual(await page.eval(state), [true, 'false', false, 1, 2]);
});

// The kept copy of a chat (core.js keepOpenChat) holds its newest 80 events: a waiting card and the task list from before them come along (#2940).
test('a relaunch keeps a waiting card and the task list with 120 events after them', { skip }, async () => {
  const stub = pageStub(
    `
  window.ready = true;
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const b = { id: 102, project_id: 1, kind: 'ticket', number: 2, title: 'Minion B', status: 'idle', state: null, updated_at: 5, created_at: 1, open_cards: [{ minion: 2, kind: 'question', label: 'Which way?', href: '#/p/1/t/2?e=22' }] };
  const ev = (id, kind, data) => ({ id, ticket_id: 102, kind, data: JSON.stringify(data), created_at: now - 100_000 + id });
  const todos = (status) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'todo-' + status, name: 'TodoWrite', input: { todos: [{ content: 'Dig the moat', activeForm: 'Digging the moat', status }] } }] } });
  const events = [ev(1, 'claude', todos('in_progress'))];
  for (let i = 2; i < 22; i++) events.push(ev(i, 'user_message', { author: 'Cara', text: 'early ' + i }));
  events.push(ev(22, 'question', { id: 'q1', questions: [{ question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] }] }));
  for (let i = 23; i <= 142; i++) events.push(ev(i, 'user_message', { author: 'Cara', text: 'line ' + i }));
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 1, icon: null }]);
    if (path === 'api/tickets/102') return reply(200, { ticket: b });
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [b], dismissed: 0, seen: {}, person_notes: {}, pins: [] });
    if (/\\/events$/.test(path)) return reply(200, url.search.includes('after=') ? [] : { events, tasks: [], more: false });
    if (/seen$/.test(path)) return reply(200, { seen_at: now });
  }
`,
    { open: true, hello: true },
  );
  const long = await serveApp({ stub });
  try {
    const page = await browser.page(`${long.base}#/p/1/t/2`, { width: 1280, height: 800 });
    const log = `(document.getElementById('log')?.innerText ?? '')`;
    await waitFor(page, 'the card', `${log}.includes('Which way')`);
    await waitFor(page, 'the kept chat', `(localStorage.getItem('cc-last-chat') ?? '').includes('line 142')`);
    await page.eval(`document.title = 'old'; location.reload()`).catch(() => {});
    await waitFor(page, 'the chat again', `document.title !== 'old' && ${log}.includes('line 142')`);
    assert.equal(await page.eval<boolean>(`${log}.includes('early 21')`), false, 'drawn from the kept copy, cut at the card');
    assert.equal(await page.eval<boolean>(`${log}.includes('Which way')`), true, 'the waiting card is gone');
    assert.deepEqual(await page.eval(`import('/base.js').then((b) => b.view.progress.tasks.map((t) => t.subject + ': ' + t.status))`), ['Dig the moat: in_progress'], 'the task list lost what came before the cut');
  } finally {
    await long.close();
  }
});
