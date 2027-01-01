// While the live stream is down (a restart, #493), the page keeps what it shows and, after a moment, a
// "Reconnecting…" chip says why, gone once the stream is back. Citadel's real front end (public/index.html)
// in headless Chromium (test/browser.ts), with fetch and EventSource faked in the page. Then what a reconnect owes (#1854):
// a catch-up that fails is tried again with nothing lost, and an older answer never undoes what came live.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

// Runs before app.js: a fake API, and an EventSource the test opens and drops (window.streams).
const STUB = pageStub(`
  window.ready = true;
  window.errors = [];
  addEventListener('error', (e) => errors.push(String(e.message)));
  addEventListener('unhandledrejection', (e) => errors.push(String(e.reason?.stack ?? e.reason)));
  const scheme = { id: 1, name: 'Alpha', inbox: 0, icon: null };
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const minion = (id, more) => ({ id, project_id: 1, kind: 'ticket', number: id - 100, title: 'Minion ' + id, status: 'idle', created_at: now, updated_at: 10, ...more });
  window.said = (id, ticket_id, text) => ({ id, ticket_id, kind: 'user_message', data: JSON.stringify({ text, author: 'Josh' }), created_at: now });
  // What the server has: the test changes these, and \`failing\` (a RegExp) answers 500 to the paths it matches.
  window.rows = [minion(101), minion(102)];
  window.log = [said(1, 101, 'first')];
  window.push = { subscribed: true, muted: [1, 3], everything: [2], onlyPinned: true };
  window.failing = null;
  window.failed = 0;
  window.hang = location.search === '?slow' ? /properties$/ : null; // paths never answered (a RegExp)
  // The pause between a page's frame and its chat (breath) lasts until carryOn().
  if (location.search === '?held') {
    const Real = MessageChannel;
    window.MessageChannel = class {
      constructor() {
        const { port1, port2 } = new Real();
        this.port1 = port1;
        this.port2 = { postMessage: () => (window.carryOn = () => ((window.MessageChannel = Real), port2.postMessage(0))) };
      }
    };
  }
  window.reads = 0; // of the scheme's lists: a resync asks for them just before a chat's history
  window.asks = []; // each history read's query
  window.stuck = false; // a history read is never answered
  window.gate = null; // a promise the scheme's answer waits for, once it is made up
  window.live = (msg) => streams.at(-1).onmessage({ data: JSON.stringify(msg) });
  // As a real fetch does, one never answered ends when its caller gives up.
  const hung = (init) => new Promise((_, no) => init?.signal?.addEventListener('abort', () => no(init.signal.reason)));
  async function route(path, url, init) {
    if (hang?.test(path)) return hung(init);
    if (failing?.test(path)) return failed++, reply(500, { error: 'down' });
    // This device's push row, as src/routes/push.ts keeps it: a new one starts with nothing set.
    if (path === 'api/push/subscription') {
      const body = JSON.parse(init.body);
      if (init.method === 'PUT') push = { subscribed: true, muted: [], everything: [], onlyPinned: false };
      if (init.method === 'DELETE') push = { subscribed: false };
      if (init.method === 'PATCH') {
        if (body.onlyPinned) push.onlyPinned = true;
        else push[body.muted ? 'muted' : 'everything'].push(body.projectId);
      }
      return reply(200, push);
    }
    if (path === 'api/projects') return reply(200, [scheme]);
    if (path === 'api/projects/1') {
      reads++;
      const answer = reply(200, { project: { ...scheme, instructions: '' }, coordinator, tickets: rows, dismissed: 0, seen: {}, person_notes: {}, pins: [] });
      await gate;
      return answer;
    }
    if (path === 'api/tickets/100') return reply(200, { ticket: coordinator });
    const one = path.match(/^api\\/tickets\\/(\\d+)(\\/events)?$/);
    if (one?.[2]) {
      asks.push(url.search);
      const mine = log.filter((e) => e.ticket_id === Number(one[1]) && e.id > Number(url.searchParams.get('after') ?? 0)).slice(0, Number(url.searchParams.get('limit') ?? 1e9));
      if (stuck) return hung(init);
      return reply(200, url.search.includes('after=') ? mine : { events: mine, tasks: [], more: false });
    }
    if (one) return reply(200, { ticket: rows.find((t) => t.id === Number(one[1])) });
    if (path === 'api/projects/1/properties') return reply(200, { keys: [] });
  }
  if (location.search === '?desktop') window.citadelDesktop = { show() {} };
  if (location.search === '?hang') window.citadelStreamOpenMs = 300;
  window.streams = [];
  window.EventSource = class {
    static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
    readyState = 0;
    // ?hang: the first stream request is never answered, as one a booting server took and dropped (#2260).
    constructor() { streams.push(this); if (location.search === '?hang' && streams.length === 1) return; setTimeout(() => { this.readyState = 1; this.onopen?.(); }); }
    close() { this.readyState = 2; }
  };
  // What a browser does when the server ends the stream: an error, then it retries on its own.
  window.dropStream = () => { const es = streams.at(-1); es.readyState = 0; es.onerror?.(); };
  window.reopenStream = () => { const es = streams.at(-1); es.readyState = 1; es.onopen?.(); };
`);

let app: App;
let browser: Browser;
let base = '';

before(async () => {
  if (skip) return;
  app = await serveApp({ stub: STUB });
  base = app.base;
  browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await app?.close();
});

const chip = `document.querySelector('.reconnecting')`;

test('a dropped live stream shows "Reconnecting…" after a moment, keeps the page, and clears once it is back', { skip }, async () => {
  const page = await browser.page(`${base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the scheme page', `document.querySelector('.scheme-crumb [data-project-name="1"]') && streams.at(-1)?.readyState === 1`);

  // Timed in the page, whose timers run in order, so a loaded box can't let the 1.5 s pass before the look.
  assert.equal(await page.eval(`dropStream(), new Promise((r) => setTimeout(() => r(!!${chip}), 500))`), false, 'a blip shorter than 1.5 s shows nothing');
  await page.eval(`dropStream()`); // the browser's retries fail too; they must not put the chip off
  await waitFor(page, 'the chip', `${chip}?.textContent === 'Reconnecting…'`);
  assert.equal(await page.eval(`${chip}.getAttribute('role')`), 'status');
  assert.equal(await page.eval(`!!document.querySelector('[data-taskmaster-name="1"]') && !!document.querySelector('.scheme-crumb [data-project-name="1"]')`), true, 'the page stays as it was');

  await page.eval(`reopenStream()`);
  assert.equal(await page.eval(`!!${chip}`), false, 'gone once the stream is back');
});

test('a stream back within the moment never shows the chip', { skip }, async () => {
  const page = await browser.page(`${base}#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the scheme page', `streams.at(-1)?.readyState === 1`);
  // Timed in the page, as above: back after 300 ms, then a look once the 1.5 s would have run out.
  assert.equal(await page.eval(`dropStream(), new Promise((r) => setTimeout(() => { reopenStream(); setTimeout(() => r(!!${chip}), 1700); }, 300))`), false);
});

test('a stream request that never answers is dropped and asked again, at the start and after a drop (#2260)', { skip }, async () => {
  const page = await browser.page(`${base}?hang#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'a second stream, open, the hung first one closed', `streams.length === 2 && streams[1].readyState === 1 && streams[0].readyState === 2`);
  // Dropped: the browser's own retry of the same EventSource is never answered either, and no further error comes.
  await page.eval(`dropStream()`);
  await waitFor(page, 'a third stream, open', `streams.length === 3 && streams[2].readyState === 1 && streams[1].readyState === 2`);
  await waitFor(page, 'no chip once it is back', `!${chip}`);
});

// ---------- what a reconnect owes (#1854) ----------

const texts = `[...document.querySelectorAll('#log .msg.user')].map((m) => m.textContent.match(/first|missed|live|other/)?.[0]).join()`;
/** A signed-in page on a minion's chat, its history drawn and its stream open. */
async function openChat(hash = '#/p/1/t/1', query = '') {
  const page = await browser.page(`${base}${query}${hash}`, { width: 1280, height: 800 });
  await waitFor(page, 'the chat', `${texts} === 'first' && streams.at(-1)?.readyState === 1`);
  return page;
}
/** The tab goes out of sight and back, as far as the page can tell: going, it keeps the open chat for the next launch. */
const hide = `(() => {
  localStorage.removeItem('cc-last-chat');
  for (const state of ['hidden', 'visible']) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }
  return !!localStorage.getItem('cc-last-chat');
})()`;

test('a catch-up that fails is tried again: live messages wait behind it, the chip says so, and nothing is missing', { skip }, async () => {
  const page = await openChat();
  await page.eval(`dropStream(), log.push(said(2, 101, 'missed')), failing = /tickets.101.events/, reopenStream()`);
  await waitFor(page, 'the failed catch-up', `failed > 0`);
  await page.eval(`log.push(said(3, 101, 'live')), live({ type: 'event', event: log.at(-1) })`);
  await waitFor(page, 'the chip', `${chip}?.textContent === 'Catching up…'`);
  assert.equal(await page.eval(texts), 'first', 'the live one waits for what came before it');
  assert.equal(await page.eval(hide), false, 'a chat with a hole is not kept for the next launch');
  await page.eval(`failing = null`);
  await waitFor(page, 'the chat whole', `${texts} === 'first,missed,live'`);
  await waitFor(page, 'the chip to go', `!${chip}`);
  assert.equal(await page.eval(hide), true, 'whole again, it is');
});

test('a scheme list that fails is tried again too, and the open chat stays live meanwhile', { skip }, async () => {
  const page = await openChat();
  await page.eval(`dropStream(), log.push(said(2, 101, 'missed')), rows = [...rows.slice(0, 1), { ...rows[1], title: 'Renamed', updated_at: 20 }], failing = /projects.1$/, reopenStream()`);
  await waitFor(page, 'the chip', `${chip}?.textContent === 'Catching up…'`);
  await page.eval(`log.push(said(3, 101, 'live')), live({ type: 'event', event: log.at(-1) })`);
  await waitFor(page, 'the chat whole', `${texts} === 'first,missed,live'`);
  assert.equal(await page.eval(`!!${chip}`), true, 'still catching up: the list is old');
  await page.eval(`failing = null`);
  await waitFor(page, 'the fresh list', `document.getElementById('threads').textContent.includes('Renamed') && !${chip}`);
});

test("a scheme list that takes its time doesn't hold up the open chat", { skip }, async () => {
  const page = await openChat();
  await page.eval(`gate = new Promise(() => {}), dropStream(), log.push(said(2, 101, 'missed')), reopenStream()`);
  await waitFor(page, 'the catch-up', `${texts} === 'first,missed'`);
  await page.eval(`log.push(said(3, 101, 'live')), live({ type: 'event', event: log.at(-1) })`);
  await waitFor(page, 'the live one', `${texts} === 'first,missed,live'`);
});

test('switching chat drops what was held: the next chat is live at once, and the first is whole when reopened', { skip }, async () => {
  const page = await openChat();
  await page.eval(`dropStream(), log.push(said(2, 101, 'missed')), failing = /tickets.101.events/, reopenStream()`);
  await waitFor(page, 'the failed catch-up', `failed > 0`);
  await page.eval(`log.push(said(3, 101, 'live')), live({ type: 'event', event: log.at(-1) }), location.hash = '#/p/1/t/2'`);
  await waitFor(page, 'the second chat', `document.querySelector('.ticket-head')?.textContent.includes('Minion 102')`);
  await page.eval(`log.push(said(4, 102, 'other')), live({ type: 'event', event: log.at(-1) })`);
  await waitFor(page, "the second chat's own message", `${texts} === 'other'`);
  await waitFor(page, 'the chip to go: this chat is fresh', `!${chip}`);
  await page.eval(`failing = null, location.hash = '#/p/1/t/1'`);
  await waitFor(page, 'the first chat, whole', `${texts} === 'first,missed,live'`);
});

test('a reconnect sends the pages open in the viewer what others changed meanwhile, whatever else is on screen (#1862)', { skip }, async () => {
  const page = await openChat();
  // A page frame with its bridge, as the viewer makes one, whose store another person changes while the stream is down.
  await page.eval(`(async () => {
    const { attachBridge, TAG } = await import(new URL('bridge-host.js', location.href));
    window.saved = 'old';
    window.got = [];
    const iframe = document.body.appendChild(document.createElement('iframe'));
    const api = async () => ({ store: 's', entries: [{ key: 'k', value: saved }] });
    attachBridge(iframe, { open: { artifact: 1 }, name: 'p.html', owner: 'Josh', api });
    iframe.contentWindow.addEventListener('message', (e) => e.data.op === 'changed' && got.push(e.data.entries[0].value));
    dispatchEvent(new MessageEvent('message', { source: iframe.contentWindow, origin: 'null', data: { bridge: TAG, id: 1, op: 'hello', page: 'p' } }));
  })()`);
  await page.eval(`saved = 'theirs', dropStream(), reopenStream()`);
  await waitFor(page, "the page has the other's change", `got.join() === 'theirs'`);
  await page.eval(`import(new URL('base.js', location.href)).then((m) => m.setView({ kind: 'projects' }))`); // no scheme on screen
  await page.eval(`saved = 'theirs too', dropStream(), reopenStream()`);
  await waitFor(page, 'outside a scheme too', `got.at(-1) === 'theirs too'`);
});

test('a dismissal that arrives while a reconnect is fetching is not undone by the older answer', { skip }, async () => {
  const page = await openChat();
  const row = `import(new URL('base.js', location.href)).then((m) => m.view.tickets.get(102).status + ' ' + m.view.ticket.title)`;
  await page.eval(`rows = [...rows, { ...rows[1], id: 103, number: 3, title: 'Minion 103' }], gate = new Promise((ok) => (window.letGo = ok)), dropStream(), reopenStream()`);
  await page.eval(`live({ type: 'ticket', ticket: { ...rows[1], status: 'closed', updated_at: 20 } }), live({ type: 'ticket', ticket: { ...rows[0], title: 'Newer', updated_at: 20 } })`);
  await page.eval(`letGo()`);
  await waitFor(page, 'the older answer taken in', `document.getElementById('threads').textContent.includes('Minion 103')`);
  assert.equal(await page.eval(row), 'closed Newer');
});

test('↻ reloads with a draft open while a new front end waits', { skip }, async () => {
  const page = await openChat();
  await page.eval(`live({ type: 'hello', version: 'aaa' }), live({ type: 'hello', version: 'bbb' })`);
  await page.eval(`(() => { window.before = true; const b = document.querySelector('.composer textarea'); b.value = 'half typed'; b.dispatchEvent(new Event('input')); document.querySelector('.refresh-btn').click(); })()`);
  await waitFor(page, 'the reload', `window.ready && !window.before`);
});

test('a sign-out that fails says so and leaves you as you were, notifications on; Try again signs out', { skip }, async () => {
  const page = await openChat('#/p/1/t/1', '?desktop');
  const push = `localStorage.getItem('citadel-desktop-push')`;
  await page.eval(`localStorage.setItem('citadel-desktop-push', 'this-pc'), Notification.requestPermission = async () => 'granted', failing = /api.logout/`);
  await page.eval(`import(new URL('core.js', location.href)).then((m) => m.logout())`);
  await waitFor(page, 'the toast', `document.querySelector('.cui-toast:popover-open')?.textContent.includes("sign you out")`);
  assert.equal(await page.eval(texts), 'first', 'the chat is as it was');
  assert.ok(await page.eval(push), 'notifications are back on');
  assert.deepEqual(await page.eval('window.push'), { subscribed: true, muted: [1, 3], everything: [2], onlyPinned: true }, 'as they were set');
  await page.eval(`failing = null, document.querySelector('.cui-toast-action').click()`);
  await waitFor(page, 'the login', `!!document.getElementById('login-form')`);
  assert.equal(await page.eval(push), null);
});

// ---------- a connection that dies without a word (#3084) ----------

/** The page's clock jumps `ms`, as after a sleep: its timers are left alone. */
const skipTime = (ms: number) => `(() => { const real = Date.now; Date.now = () => real() + ${ms}; })()`;
const HELLO = `live({ type: 'hello', version: 'v1', ping: 15000 })`;
const setHidden = (hidden: boolean) => `(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => '${hidden ? 'hidden' : 'visible'}' });
  document.dispatchEvent(new Event('visibilitychange'));
})()`;

test('a stream that goes quiet is dropped and asked again, and what it missed is fetched; one that pings is left alone', { skip }, async () => {
  const page = await openChat();
  await page.eval(`${HELLO}, ${skipTime(20_000)}`);
  await page.eval(`live({ type: 'ping' }), log.push(said(2, 101, 'missed'))`);
  await page.eval(skipTime(20_000)); // 40 s since the hello, past its limit of 39; 20 since the ping
  // timing-ok: one tick of the page's 5 s check has to pass
  assert.equal(await page.eval(`new Promise((r) => setTimeout(() => r(streams.length), 5500))`), 1, 'its pings keep it');
  await page.eval(skipTime(20_000));
  await waitFor(page, 'a second stream and the missed message', `streams.length === 2 && streams[0].readyState === 2 && ${texts} === 'first,missed'`);
});

test('a network that comes back means a new stream', { skip }, async () => {
  const page = await openChat();
  await page.eval(`dispatchEvent(new Event('online'))`);
  await waitFor(page, 'a second stream', `streams.length === 2 && streams[0].readyState === 2 && streams[1].readyState === 1`);
});

test('a hidden tab waits its turn to catch up, live messages wait with it, and looking at it ends the wait', { skip }, async () => {
  const page = await openChat();
  await page.eval(`Math.random = () => 0.5, ${setHidden(true)}, asks.length = 0`);
  await page.eval(`dropStream(), log.push(said(2, 101, 'missed')), reopenStream(), log.push(said(3, 101, 'live')), live({ type: 'event', event: log.at(-1) })`);
  // timing-ok: past the second a tab in sight takes
  assert.deepEqual(await page.eval(`new Promise((r) => setTimeout(() => r([asks.filter((q) => q).length, ${texts}]), 1500))`), [0, 'first'], 'asks for nothing yet');
  await page.eval(setHidden(false));
  await waitFor(page, 'the chat whole', `${texts} === 'first,missed,live'`);
});

test('a hidden tab loads a new front end at its own moment, not at the ship', { skip }, async () => {
  const page = await openChat();
  await page.eval(`${HELLO}, window.old = true, Math.random = () => 0.5, ${setHidden(true)}, live({ type: 'hello', version: 'v2' })`);
  // timing-ok: one tick of the page's 2 s check has to pass
  assert.equal(await page.eval(`new Promise((r) => setTimeout(() => r(window.old), 2500))`), true, 'not within the first seconds');
  await page.eval(skipTime(5 * 60_000));
  await waitFor(page, 'the reload', `!window.old && window.ready`);
});

test('a day away comes in pieces, none missing', { skip }, async () => {
  const page = await openChat();
  await page.eval(`asks.length = 0, log.push(...Array.from({ length: 1100 }, (_, i) => said(i + 2, 101, 'missed'))), dropStream(), reopenStream()`);
  await waitFor(page, 'every message', `document.querySelectorAll('#log .msg.user').length === 1101`);
  assert.deepEqual(await page.eval(`asks.filter((q) => q)`), ['?after=1&limit=500', '?after=501&limit=500', '?after=1001&limit=500']);
});

test('a chat slow to open says so; Try again opens it, and Go back leaves it', { skip }, async () => {
  const page = await openChat();
  const note = `document.querySelector('.slow-open')`;
  const press = (label: string) => page.eval(`[...${note}.querySelectorAll('button')].find((b) => b.textContent === '${label}').click()`);
  // Each is a minion that arrives with reads already stuck: an idle page reads the listed ones ahead (prefetchTopRows), and
  // one read before then opens at once from the cache, with no notice due (#3249).
  const openNew = (id: number, title: string) => page.eval(`stuck = true, rows.push({ ...rows[0], id: ${id}, number: ${id - 100}, title: '${title}' }), live({ type: 'ticket', ticket: rows.at(-1) }), location.hash = '#/p/1/t/${id - 100}'`);
  await page.eval(`log.push(said(9, 103, 'other'))`);
  await openNew(103, 'Third');
  await waitFor(page, 'the notice', `${note}?.textContent.includes('slow to answer')`);
  await page.eval(`stuck = false`);
  await press('Try again');
  await waitFor(page, 'the chat, and no notice', `${texts} === 'other' && !${note} && !document.body.classList.contains('navigating')`);
  await openNew(104, 'Fourth');
  await waitFor(page, 'the notice again', `!!${note}`);
  await page.eval(`stuck = false`);
  await press('Go back');
  await waitFor(page, 'the chat it left', `location.hash === '#/p/1/t/3' && ${texts} === 'other' && !${note}`);
});

test('Try again asks afresh for whatever hung, a read the page shares included, and the try it gave up on draws no error', { skip }, async () => {
  const page = await browser.page(`${base}?slow#/p/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the notice', `!!document.querySelector('.slow-open')`);
  await page.eval(`window.drew = 0, new MutationObserver(() => document.querySelector('.route-error') && drew++).observe(document.body, { childList: true, subtree: true }), hang = null, document.querySelector('.slow-open button').click()`);
  await waitFor(page, 'the page', `!document.querySelector('.slow-open') && !document.body.classList.contains('navigating')`);
  assert.equal(await page.eval('drew'), 0);
});

test('a long catch-up lets the tab answer between messages, and still brings every one in order', { skip }, async () => {
  const page = await openChat();
  // A clock that says 50 ms passed at each look, as on a slow PC; the tab's own turns are timers, counted as they come.
  await page.eval(`window.between = new Set(), window.tick = setInterval(() => between.add(document.querySelectorAll('#log .msg.user').length)),
    window.real = performance.now.bind(performance), window.skew = 0, performance.now = () => real() + (skew += 50),
    log.push(...Array.from({ length: 200 }, (_, i) => said(i + 2, 101, 'm' + i))), dropStream(), reopenStream()`);
  await waitFor(page, 'every message', `document.querySelectorAll('#log .msg.user').length === 201`);
  assert.deepEqual(
    await page.eval(`[...document.querySelectorAll('#log [data-eid]')].map((el) => Number(el.dataset.eid))`),
    Array.from({ length: 201 }, (_, i) => i + 1),
  );
  assert.ok(Number(await page.eval(`clearInterval(tick), [...between].filter((n) => n > 1 && n < 201).length`)) > 0, 'the tab had a turn part-way');
});

test('an update to the open minion draws its head and pickers without laying the chat out', { skip }, async () => {
  const page = await openChat();
  const reads = await page.eval(`(() => {
    const seen = [], undo = [];
    const watch = (proto, name) => {
      const was = Object.getOwnPropertyDescriptor(proto, name), key = was.get ? 'get' : 'value';
      Object.defineProperty(proto, name, { ...was, [key](...a) { seen.push(name); return was[key].apply(this, a); } });
      undo.push(() => Object.defineProperty(proto, name, was));
    };
    for (const n of ['getClientRects', 'getBoundingClientRect', 'scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight']) watch(Element.prototype, n);
    for (const n of ['offsetWidth', 'offsetHeight']) watch(HTMLElement.prototype, n);
    live({ type: 'ticket', ticket: { ...rows[0], title: 'Renamed', updated_at: 20 } });
    undo.forEach((f) => f());
    return seen;
  })()`);
  assert.deepEqual(reads, []);
  await waitFor(page, 'the new title', `document.getElementById('ticket-head').textContent.includes('Renamed')`);
});

test('the ⋯ button of a tight head keeps the keyboard when the minion updates', { skip }, async () => {
  const page = await openChat();
  const more = `document.querySelector('.head-sub .head-fit-more')`;
  await page.eval(`void (document.getElementById('ticket-head').style.width = '330px')`);
  await page.eval(`live({ type: 'ticket', ticket: { ...rows[0], updated_at: 19 } })`);
  await waitFor(page, 'the ⋯ button', `${more}?.getClientRects().length > 0`);
  // Drawn during a frame, so that frame paints before the head is measured again in the next.
  await page.eval(`${more}.focus(), requestAnimationFrame(() => live({ type: 'ticket', ticket: { ...rows[0], title: 'Renamed', updated_at: 20 } }))`);
  await waitFor(page, 'the new title', `document.getElementById('ticket-head').textContent.includes('Renamed')`);
  assert.equal(await page.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(document.activeElement === ${more}))))`), true);
});

test('the pickers name their defaults behind the settings button, and say what they are beside Send', { skip }, async () => {
  const page = await openChat();
  const said = `document.querySelector('#effort-picker option').textContent`;
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1900, height: 800, deviceScaleFactor: 1, mobile: false });
  await waitFor(page, 'the wide words', `${said} === 'Effort'`);
  await page.eval(`void (document.querySelector('.composer').style.width = '300px')`);
  await waitFor(page, 'the narrow words', `${said} === 'Default'`);
  await page.eval(`void (location.hash = '#/p/1/t/2')`);
  await waitFor(page, 'the wide words in the next chat', `document.getElementById('ticket-head')?.textContent.includes('Minion 102') && ${said} === 'Effort'`);
});

test('a chat that grew long while open is read afresh when you come back to it; a short one is not', { skip }, async () => {
  const page = await openChat();
  const back = async () => {
    await page.eval(`void (location.hash = '#/p/1/t/2')`);
    await waitFor(page, 'the other chat', `document.getElementById('ticket-head')?.textContent.includes('Minion 102') && !document.body.classList.contains('navigating')`);
    await page.eval(`asks.length = 0, location.hash = '#/p/1/t/1'`);
    await waitFor(page, 'the chat again', `${texts}.startsWith('first') && asks.length`);
    return page.eval<string>('asks[0]');
  };
  assert.match(await back(), /after=/);
  await page.eval(`log.push(...Array.from({ length: 650 }, (_, i) => said(i + 2, 101, 'm'))), dropStream(), reopenStream()`);
  await waitFor(page, 'the long chat', `document.querySelectorAll('#log .msg.user').length === 651`);
  await page.eval(`dispatchEvent(new Event('keydown')), window.scrollTo(0, 1e9), new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  assert.equal(await back(), '');
});

test('a long catch-up keeps following the newest message, until you scroll up', { skip }, async () => {
  const page = await openChat();
  const below = `Math.round(document.documentElement.scrollHeight - innerHeight - scrollY)`;
  // Slow, as the test above: the tab paints part-way, so what it scrolled to is no longer the end when it hears of it.
  const more = (from: number) => `log.push(...Array.from({ length: 400 }, (_, i) => said(i + ${from}, 101, 'missed'))), dropStream(), reopenStream()`;
  const count = `document.querySelectorAll('#log .msg.user').length`;
  const settled = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r))))`;
  // A chat never opened starts at its top; a key and a scroll to the end is you following it.
  await page.eval(`log.push(...Array.from({ length: 40 }, (_, i) => said(i + 2, 101, 'missed'))), dropStream(), reopenStream()`);
  await waitFor(page, 'a screenful', `${count} === 41`);
  await page.eval(`dispatchEvent(new Event('keydown')), scrollTo(0, 1e9), ${settled}`);
  await page.eval(`window.real = performance.now.bind(performance), window.skew = 0, performance.now = () => real() + (skew += 20), ${more(42)}`);
  await waitFor(page, 'every message', `${count} === 441`);
  await page.eval(settled);
  assert.ok(Number(await page.eval(below)) < 80, 'at the newest message');
  // A wheel's scroll event comes in the frame that moves the page; a script's a frame later, so it is sent here.
  await page.eval(`${more(442)}, new Promise((r) => { const up = () => (${count} > 460 ? (scrollTo(0, scrollY - 900), document.dispatchEvent(new Event('scroll')), r()) : requestAnimationFrame(up)); up(); })`);
  await waitFor(page, 'the rest', `${count} === 841`);
  await page.eval(settled);
  assert.ok(Number(await page.eval(below)) > 500, 'left where you scrolled to');
  // At the end, something under you opens tall and you read part of the way down it: that is not the end either.
  await page.eval(`scrollTo(0, 1e9), ${settled}`);
  await page.eval(`live({ type: 'event', event: said(842, 101, 'live') }), ${settled}`);
  await waitFor(page, 'the live message', `${count} === 842 && ${below} < 80`);
  await page.eval(`void (document.querySelector('#log').lastElementChild.style.paddingBottom = '3000px'), scrollTo(0, scrollY + 300), ${settled}`);
  await page.eval(`live({ type: 'event', event: said(843, 101, 'live') }), ${settled}`);
  assert.ok(Number(await page.eval(below)) > 1000, 'left where you are reading');
});

test('a long catch-up with a reply in it, then your own message, ends at the newest message', { skip }, async () => {
  const page = await openChat();
  const count = `document.querySelectorAll('#log .msg.user').length`;
  await page.eval(`log.push(...Array.from({ length: 40 }, (_, i) => said(i + 2, 101, 'missed'))), dropStream(), reopenStream()`);
  await waitFor(page, 'a screenful', `${count} === 41`);
  await page.eval(`dispatchEvent(new Event('keydown')), scrollTo(0, 1e9), new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  // The reply is held at its first line, which ends the following; your message lets go of it many frames later.
  await page.eval(`{
    const reply = { ...said(42, 101, ''), kind: 'claude', data: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'A long reply. '.repeat(2000) }] } }) };
    const yours = { ...said(143, 101, ''), data: JSON.stringify({ text: 'mine', author: 'Cara' }) };
    const some = (from, n) => Array.from({ length: n }, (_, i) => said(from + i, 101, 'missed'));
    const real = performance.now.bind(performance);
    let skew = 0;
    performance.now = () => real() + (skew += 20);
    log.push(reply, ...some(43, 100), yours, ...some(144, 100)), dropStream(), reopenStream();
  }`);
  await waitFor(page, 'every message', `${count} === 242`);
  await waitFor(page, 'the end', `document.documentElement.scrollHeight - innerHeight - scrollY < 80`);
});

test('a reconnect while a chat is opening asks for what is new, never for all of its history', { skip }, async () => {
  const page = await browser.page(`${base}?held#/p/1/t/1`, { width: 1280, height: 800 });
  await waitFor(page, 'the frame', `window.carryOn && document.getElementById('log') && streams.at(-1)?.readyState === 1`);
  await page.eval(`reads = 0, dropStream(), reopenStream()`);
  await waitFor(page, 'the resync', `reads > 0`);
  await page.eval(`carryOn()`);
  await waitFor(page, 'the chat', `${texts} === 'first'`);
  assert.deepEqual(
    (await page.eval<string[]>('asks')).filter((q) => q.startsWith('?after=0')),
    [],
  );
});
