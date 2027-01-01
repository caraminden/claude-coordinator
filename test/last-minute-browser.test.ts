// "That was wrong" in the right-click menu (#3143): what Point at this sends, plus the page's last minute (what was
// pressed, page changes, requests, drops, errors, freezes), which the person can open and take off before Send, and
// which never holds typed text or message text. In headless Chromium (test/browser.ts), against the real server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { bootServer, until, type Booted } from './helpers.ts';
import { chromium, launch, serve, waitFor, type App, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';
const pub = join(import.meta.dirname, '..', 'public');

// An app's page in Citadel's frame: the kit's rail.js, a button, and what the test asks of it.
const APP = `<!doctype html><meta charset="utf-8"><title>Peek</title><button id="go" aria-label="Load auras">x</button><input id="f">
<script type="module">
  await import('/apps/_citadel/rail.js');
  const say = (test) => parent.postMessage({ test }, '*');
  document.getElementById('go').onclick = () => fetch('/broken?key=hunter2').then(() => say('answered'));
  new MutationObserver(() => document.querySelector('.cui-menu') && say('menu')).observe(document.body, { childList: true, subtree: true });
  say('ready');
</script>`;

let srv: Booted;
let app: App;
let browser: Browser;
let projectId = 0;

before(async () => {
  srv = await bootServer();
  projectId = (await srv.call('/api/projects', { name: 'P' })).data.id;
  if (skip) return;
  browser = await launch(bin!);
  app = await serve((path, res) => {
    if (path === '/') return void res.writeHead(200, { 'content-type': 'text/html' }).end(APP);
    const kit = /^\/apps\/_citadel\/([\w./-]+)$/.exec(path)?.[1];
    if (kit && extname(kit) === '.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(readFileSync(join(pub, kit)));
    res.writeHead(path === '/broken' ? 500 : 404).end();
  });
});

after(async () => {
  await browser?.close();
  await app?.close();
  await srv?.stop();
});

async function open(title: string, phone = false) {
  const t = (await srv.call(`/api/projects/${projectId}/tickets`, { title, message: 'zebra crossing words' })).data as { id: number; number: number };
  await until('the first turn to end', async () => (await srv.call(`/api/tickets/${t.id}`)).data.ticket.status !== 'running');
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: phone ? 390 : 1280, height: 800, touch: phone });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.setBypassCSP', { enabled: true }); // the app's page is on another port here
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/t/${t.number}` });
  await waitFor(page, 'the chat', '!!document.querySelector(".composer textarea") && !!document.querySelector("#log .msg.user")');
  return { page, id: t.id };
}

async function press(page: Page, selector: string, button: 'left' | 'right' = 'left') {
  const { x, y } = await page.centre(selector);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : button, clickCount: 1 });
}
const pickWrong = `[...document.querySelectorAll('.cui-menu-item')].find((b) => /That was wrong/.test(b.textContent)).click()`;
const chip = '!!document.querySelector(".minute-chip")';
const record = async (page: Page) => {
  await page.eval(`document.querySelector('.minute-open').click()`);
  const text = await page.eval<string>(`document.querySelector('.minute-dialog pre').textContent`);
  await page.eval(`document.querySelector('.minute-dialog').close()`);
  return text;
};

test('That was wrong sends the failed request, the error and the freeze, and none of the words typed or read', { skip }, async () => {
  const { page, id } = await open('Wrong');
  // Buttons that hold somebody's words, outside the messages: a one-tap reply, and a card's answer in its menu.
  await page.eval(`{
    const box = Object.assign(document.createElement('div'), { innerHTML: '<span class="replies"><button>Ship the walrus</button></span><button role="menuitem">Answer: the heron one</button>' });
    document.body.append(box);
    for (const b of box.querySelectorAll('button')) b.click();
    box.remove();
  }`);
  const typedIn = `document.querySelector('.composer textarea').value`;
  await press(page, '.composer textarea');
  await page.send('Input.insertText', { text: 'giraffe password' });
  await press(page, '#log .msg.user');
  await page.eval(`fetch('api/no-such-thing?q=ostrich', { method: 'POST', body: 'flamingo' }).then(() => {})`);
  await page.eval(`fetch('http://127.0.0.1:1/api/invite/a8f3k2l9d7s6a5f4g3h2').catch(() => {})`);
  // What was typed, in an address's path and in errors.
  await page.eval(`fetch('api/find/' + ${typedIn}.replace(' ', '-')).then(() => {})`);
  await page.eval(`void Promise.reject(new Error('no match for ' + ${typedIn}))`);
  await page.eval(`queueMicrotask(() => { throw new TypeError('bad ' + ${typedIn}); })`);
  await page.eval(`queueMicrotask(() => null.rows)`);
  await page.eval(`{ const live = new EventSource('api/no-such-live'); live.onerror = () => live.close(); }`);
  await page.eval(`{ const was = location.hash; history.pushState(null, '', '#/status'); history.replaceState(null, '', was); }`);
  await page.eval(`queueMicrotask(() => JSON.parse('pelican, not JSON'))`);
  await page.eval(`{ const t = performance.now(); while (performance.now() - t < 700); }`);
  await until('the freeze measured', () => page.eval<boolean>(`citadelSlow.frozen().some((f) => f.end - f.start > 300)`));

  await press(page, '#log .msg.user', 'right');
  await waitFor(page, 'the menu', '!!document.querySelector(".cui-menu")');
  await page.eval(pickWrong);
  await waitFor(page, 'both chips and the crop', `${chip} && !!document.querySelector(".point-chip") && !!document.querySelector(".attachments img")`);
  const seen = await record(page);

  await press(page, '.send-group > button');
  let sent = '';
  await until('the message on the server', async () => {
    const events = (await srv.call(`/api/tickets/${id}/events?after=0`)).data as { kind: string; data: string }[];
    sent =
      events
        .filter((e) => e.kind === 'user_message')
        .map((e) => String(JSON.parse(e.data).text))
        .find((t) => t.includes('That was wrong')) ?? '';
    return !!sent;
  });
  const [said, minute] = sent.split('\n\n⏱️');
  assert.match(said, /^giraffe password\n\n📍 Pointed at: message/);
  assert.ok(minute.includes(seen), 'what was shown is what was sent');
  assert.match(minute, /-\d+\.\ds {2}POST \/c\/api\/no-such-thing\?q=… → 40\d in \d+ ms/);
  assert.match(minute, /GET 127\.0\.0\.1:1\/api\/invite\/… → failed, no answer/);
  assert.match(minute, /GET \/c\/api\/find\/… → 40\d in/);
  assert.match(minute, /uncaught rejection: Error \(its words are left out\)/);
  assert.match(minute, /error: TypeError \(its words are left out\)/);
  assert.match(minute, /error: Uncaught TypeError: Cannot read properties of null \(reading 'rows'\)/);
  assert.match(minute, /error: SyntaxError \(its words are left out\)/);
  assert.match(minute, /live updates \(\/c\/api\/no-such-live\) dropped/);
  assert.match(minute, /went to \/c\/#\/status/);
  assert.match(minute, /pressed menuitem "Answer: …"/);
  assert.match(minute, /page frozen for \d+ ms/);
  assert.match(minute, /typed in text box/);
  assert.match(minute, /live updates \(\/c\/api\/stream\) connected/);
  assert.match(minute, /window 1280×800 at 1x · light theme/);
  assert.match(minute, /Citadel [0-9a-f]+ ·/);
  for (const word of ['giraffe', 'zebra', 'ostrich', 'flamingo', 'pelican', 'a8f3k2', 'walrus', 'heron']) assert.ok(!minute.includes(word), `"${word}" is not in the record:\n${minute}`);
  assert.equal(await page.eval(chip), false, 'the chip went with the message');
});

test("a browser's own error that quotes what was typed is kept without it", { skip }, async () => {
  const { page } = await open('Wrong key');
  await press(page, '.composer textarea');
  await page.send('Input.insertText', { text: 'giraffe' });
  await page.eval(`queueMicrotask(() => null[document.querySelector('.composer textarea').value])`);
  const kept = await page.eval<string>(`import('/c/last-minute.js').then((m) => JSON.stringify(m.lastMinute()))`);
  assert.match(kept, /Cannot read properties of null \(reading '…'\)/);
  assert.doesNotMatch(kept, /giraffe/);
});

test('the record comes off by itself, is never saved with the draft, and Point at this has none', { skip }, async () => {
  const { page } = await open('Wrong off');
  await press(page, '#log .msg.user', 'right');
  await waitFor(page, 'the menu', '!!document.querySelector(".cui-menu")');
  await page.eval(pickWrong);
  await waitFor(page, 'the chips', `${chip} && !!document.querySelector(".attachments img")`);
  const saved = await page.eval<string>(`new Promise((ok) => { const r = indexedDB.open('cc-drafts', 1); r.onsuccess = () => { const db = r.result; const all = db.transaction(db.objectStoreNames[0]).objectStore(db.objectStoreNames[0]).getAll(); all.onsuccess = () => ok(JSON.stringify(all.result)); }; })`);
  assert.match(saved, /Pointed at/);
  assert.match(saved, /its last minute is lost/);
  assert.doesNotMatch(saved, /last-minute|live updates/);
  await page.eval(`document.querySelector('.minute-chip .remove').click()`);
  assert.equal(await page.eval(`${chip} || !document.querySelector('.point-chip')`), false, 'only the record goes');
  await page.eval(`document.querySelector('.point-chip .remove').click()`);
  await press(page, '#log .msg.user', 'right');
  await waitFor(page, 'the menu', '!!document.querySelector(".cui-menu")');
  await page.eval(`document.querySelector('.cui-menu-item').click()`);
  await waitFor(page, 'the plain chip', '!!document.querySelector(".point-chip")');
  assert.equal(await page.eval(chip), false);
});

test('a busy minute keeps what fits, a freeze after a request is not put down to the recorder, and a reload says the record is lost', { skip }, async () => {
  const { page } = await open('Wrong busy');
  await page.eval(`(async () => {
    await fetch('api/no-such-thing', { method: 'POST' });
    for (let i = 0; i < 13; i++) await Promise.all(Array.from({ length: 10 }, () => fetch('api/me')));
  })()`);
  // From a task of its own, as a page's code runs: what comes after an awaited request.
  await page.eval(`{ const port = new MessageChannel(); port.port1.onmessage = async () => { await fetch('api/me'); const t = performance.now(); while (performance.now() - t < 700); }; port.port2.postMessage(1); }`);
  let by = '';
  await until("the freeze, with Chrome's word on what held it", async () => /fetch/.test((by = await page.eval<string>(`JSON.stringify(citadelSlow.frozen())`))));
  assert.doesNotMatch(by, /last-minute/);
  await press(page, '#log .msg.user', 'right');
  await waitFor(page, 'the menu', '!!document.querySelector(".cui-menu")');
  await page.eval(pickWrong);
  await waitFor(page, 'the chips', `${chip} && !!document.querySelector(".attachments img")`);
  const text = await record(page);
  assert.match(text, /\d+ more left out: the oldest quick reads that worked\n/);
  assert.equal(text.match(/^ *-\d/gm)?.length, 120, 'only as many as it takes are left out');
  assert.match(text, /POST \/c\/api\/no-such-thing → 40\d/);
  await page.eval('window.old = true; location.reload()').catch(() => {});
  await waitFor(page, 'the draft back', '!window.old && document.querySelectorAll(".point-chip").length === 2');
  assert.match(await page.eval<string>(`document.querySelector('.attachments').textContent`), /Last minute · lost when the page reloaded/);
});

test("on a phone, pick mode has it for what a long press doesn't reach", { skip }, async () => {
  const { page } = await open('Wrong phone', true);
  const tap = async (selector: string) => {
    const { x, y } = await page.centre(selector);
    await page.tap(x, y);
  };
  await tap('[data-part=point-at]');
  await waitFor(page, 'pick mode', '!!document.querySelector(".pick-hint [aria-pressed]")');
  await tap('.pick-hint [aria-pressed]');
  assert.equal(await page.eval(`document.querySelector('.pick-hint').textContent`), 'Tap what went wrong✓ That was wrongCancel');
  await tap('[data-part=attach]');
  await waitFor(page, 'the chips', `${chip} && !!document.querySelector(".point-chip")`);
});

test("in a framed app it carries the app's page and Citadel's, without what was typed in the app", { skip }, async () => {
  const { page } = await open('Wrong app');
  await page.eval(`(() => {
    addEventListener('message', (e) => { if (e.data?.test) (window.told ??= {})[e.data.test] = true; });
    // Its own #frames, over the page: Citadel's sits under what the chat draws.
    const frames = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'frames' }));
    frames.style.cssText = 'display:block;position:fixed;inset:0 auto auto 0;z-index:2147483000';
    const f = document.createElement('iframe');
    f.src = ${JSON.stringify(app.base)};
    f.style.cssText = 'display:block;border:0;width:600px;height:400px;background:#fff';
    f.id = 'peek';
    frames.append(f);
  })()`);
  await waitFor(page, "the app's page", 'window.told?.ready && document.elementFromPoint(16, 18)?.id === "peek"');
  // In the frame at 0,0: the button is at its top left, the field right of it.
  const at = async (x: number, y: number, button: 'left' | 'right' = 'left') => {
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount: 1 });
  };
  await at(60, 18);
  await page.send('Input.insertText', { text: 'giraffe' });
  await at(16, 18);
  await waitFor(page, "the app's failed request", '!!window.told.answered');
  await at(16, 18, 'right');
  await waitFor(page, "the app's menu", '!!window.told.menu');
  // The menu is in the app's own page, on another origin: its fourth item, by keyboard (the Taskmaster's row comes second, #3242).
  for (const k of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter']) await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: k === 'Enter' ? 13 : 40, ...(k === 'Enter' ? { text: '\r' } : {}) });
  await waitFor(page, 'the chip', chip);
  const text = await record(page);
  assert.match(text, /\[Peek\] pressed button "Load auras"/);
  assert.match(text, /\[Peek\] GET \/broken\?key=… → 500 in/);
  assert.match(text, /\[Peek\] typed in field/);
  assert.match(text, /s {2}live updates \(\/c\/api\/stream\) connected/, "Citadel's own page is in it too");
  assert.doesNotMatch(text, /giraffe|hunter2/);
  // Its second row sends to another chat (#3242): the box opens over the page, and the open chat gets nothing more.
  const before = await page.eval('document.querySelectorAll(".composer .point-chip").length');
  await page.eval('delete window.told.menu');
  await at(16, 18, 'right');
  await waitFor(page, "the app's menu again", '!!window.told.menu');
  for (const k of ['ArrowDown', 'Enter']) await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: k === 'Enter' ? 13 : 40, ...(k === 'Enter' ? { text: '\r' } : {}) });
  await waitFor(page, 'the box, with what was pointed at', '/button "Load auras"/.test(document.querySelector(".point-dialog .point-chip")?.title ?? "")');
  assert.equal(await page.eval('document.querySelectorAll(".composer .point-chip").length'), before);
});
