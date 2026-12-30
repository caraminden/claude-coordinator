// A chat inside an app (ui/chat.js over ui/composer.js, as apps lay them out) in a real browser (test/browser.ts):
// words on their way survive a reload, a double click does one thing, the caret stays in the box, the box fits its
// text at any width, nothing pushes the page sideways on a phone, and "Latest" shows only with something below (#3160).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, serveUi, skipMessage, waitFor, type App, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/ui/base.css">
<style>html,body{height:100%;margin:0} body{display:flex;flex-direction:column;font:15px var(--citadel-font)} #chat{flex:1;min-height:0}</style>
<div id="chat"></div><div id="box"></div>
<script type="module">
  import { mountChat } from '/ui/chat.js';
  import { mountComposer } from '/ui/composer.js';
  window.sent = [];
  window.stops = 0;
  window.el = document.getElementById('chat');
  window.answer = () => Promise.resolve(); // what the app's server does with a message
  window.onStop = () => {};
  window.mount = (key) => mountComposer(document.getElementById('box'), { draftKey: key, send: (t) => (sent.push(t), answer(t)), stop: () => { stops++; onStop(); } });
  window.chat = mountChat(el, {});
  window.box = mount('draft:1');
  window.words = (n) => Array.from({ length: n }, (_, i) => 'Line ' + i + ' of some words that go on for a while so they wrap.').join('\\n\\n');
  window.turn = (ask, text) => ({ ask, events: [{ type: 'text', data: { delta: text } }, { type: 'end', data: {} }] });
  window.settle = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r))));
  window.ready = true;
</script>`;

let app: App;
let browser: Browser;
before(async () => {
  if (skip) return;
  app = await serveUi(PAGE);
  // A mouse device: (hover: hover) and (pointer: fine), so the box takes the caret.
  browser = await launch(bin!, ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4']);
});
after(async () => {
  await browser?.close();
  await app?.close();
});

/** The page with nothing kept from another test, at `width`. */
async function open(width = 1000): Promise<Page> {
  const page = await browser.page(app.base, { width, height: 700 });
  await page.eval(`localStorage.clear(); sessionStorage.clear(); box.value = ''; settle()`);
  return page;
}
const resize = (page: Page, width: number, height: number) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
/** A click; `twice` is a double click, its second press once `twice` holds in the page (the button changed under it). */
async function click(page: Page, selector: string, twice?: string) {
  const at = await page.centre(selector);
  const press = async (clickCount: number) => {
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount, ...at });
  };
  await press(1);
  if (!twice) return;
  await waitFor(page, 'the button to change', twice);
  await press(2);
}
const reads = (label: string) => `box.sendButton.textContent === '${label}' && !box.sendButton.disabled`;
async function reload(page: Page) {
  await page.eval('window.ready = false');
  await page.send('Page.reload');
  await waitFor(page, 'the page again', 'window.ready === true');
}

test('words on their way come back after a reload, ahead of what was typed since', { skip }, async () => {
  const page = await open();
  await page.eval(`answer = () => new Promise(() => {}); box.value = 'on its way'; box.form.requestSubmit(); box.value = 'typed since'`);
  await reload(page);
  assert.equal(await page.eval('box.value'), 'on its way\ntyped since');
  await reload(page);
  assert.equal(await page.eval('box.value'), 'on its way\ntyped since', 'once, however often it reloads');
});

test('words that were accepted do not come back after a reload', { skip }, async () => {
  const page = await open();
  await page.eval(`box.value = 'accepted'; box.form.requestSubmit(); settle()`);
  await reload(page);
  assert.equal(await page.eval('box.value'), '');
});

test("a chat left and reopened mid-send keeps both the failed words and the new ones, and doesn't show words still on their way", { skip }, async () => {
  const page = await open();
  await page.eval(`answer = () => new Promise((_, no) => (window.fail = no)); box.value = 'first'; box.form.requestSubmit(); box.form.remove(); box = mount('draft:1')`);
  assert.equal(await page.eval('box.value'), '', 'still on its way: not offered to send twice');
  await page.eval(`box.value = 'second'; fail(new Error('offline')); settle()`);
  assert.equal(await page.eval('box.value'), 'first\nsecond');
  await reload(page);
  assert.equal(await page.eval('box.value'), 'first\nsecond');
});

test('a failed send in a chat no longer open keeps its words for when it opens again', { skip }, async () => {
  const page = await open();
  await page.eval(`answer = () => new Promise((_, no) => (window.fail = no)); box.value = 'first'; box.form.requestSubmit(); box.form.remove(); box = mount('draft:2'); fail(new Error('offline')); settle()`);
  assert.equal(await page.eval('box.value'), '', "another chat's box is left alone");
  await page.eval(`box.form.remove(); box = mount('draft:1')`);
  assert.equal(await page.eval('box.value'), 'first');
});

test('a double click on Send sends, and does not stop the turn it started', { skip }, async () => {
  const page = await open();
  await page.eval(`answer = () => (box.busy(true), Promise.resolve()); box.value = 'go'`);
  await click(page, '.cui-composer-send', reads('Stop'));
  assert.deepEqual(await page.eval('[sent, stops]'), [['go'], 0]);
  assert.equal(await page.eval('document.activeElement === box.textarea'), true, 'the caret is in the box, not on Stop');
  await click(page, '.cui-composer-send');
  assert.equal(await page.eval('stops'), 1, 'a click of its own still stops it');
});

test('a double click on Stop stops, and does not send the half-typed words', { skip }, async () => {
  const page = await open();
  await page.eval(`onStop = () => box.busy(false); box.busy(true); box.value = 'half typed'`);
  await click(page, '.cui-composer-send', reads('Send'));
  assert.deepEqual(await page.eval('[sent, stops, box.value]'), [[], 1, 'half typed']);
});

test('the caret is in the box after a click on Send or Stop', { skip }, async () => {
  const page = await open();
  const caret = `settle().then(() => document.activeElement === box.textarea)`;
  await click(page, '#chat'); // the window has focus from here, so its own focus event can't move the caret
  await click(page, '.cui-composer-input');
  await page.eval(`answer = () => new Promise((r) => (window.accept = r)); box.value = 'go'`);
  await click(page, '.cui-composer-send');
  assert.equal(await page.eval(caret), true, 'while it is on its way');
  await page.eval(`accept(); onStop = () => box.busy(false); box.busy(true); settle()`);
  assert.equal(await page.eval(caret), true, 'after Send');
  await click(page, '.cui-composer-send');
  assert.deepEqual(await page.eval(`[stops, sent.length]`), [1, 1]);
  assert.equal(await page.eval(caret), true, 'after Stop');
});

test('the box fits its text when its width changes, and when it is first shown', { skip }, async () => {
  const page = await open();
  const cut = 'settle().then(() => box.textarea.scrollHeight - box.textarea.clientHeight)';
  await page.eval(`box.value = words(3); settle()`);
  const tall = await page.eval<number>('box.textarea.clientHeight');
  await resize(page, 390, 700);
  assert.equal(await page.eval(cut), 0, 'narrower: no line cut off');
  await resize(page, 1000, 700);
  await page.eval('settle()');
  assert.equal(await page.eval('box.textarea.clientHeight'), tall, 'wider: no empty lines left');
  await page.eval(`document.body.style.display = 'none'; box.form.remove(); box = mount('draft:1'); settle()`);
  await page.eval(`document.body.style.display = 'flex'; settle()`);
  assert.equal(await page.eval(cut), 0, 'a draft put in while hidden');
  assert.equal(await page.eval('box.textarea.clientHeight'), tall);
});

test('the box is no line taller than its text, which its own scrollbar must not narrow while it is measured', { skip }, async () => {
  const page = await open();
  const extra = await page.eval<number[]>(`settle().then(() => Array.from({ length: 60 }, (_, n) => {
    const t = box.textarea;
    box.value = '';
    box.value = 'words '.repeat(n + 10);
    const height = t.clientHeight;
    const real = t.cloneNode();
    Object.assign(real.style, { height: '0', overflowY: 'hidden', flex: 'none', width: t.offsetWidth + 'px', position: 'absolute' });
    real.value = t.value;
    t.after(real);
    const over = height - Math.max(real.scrollHeight, 32);
    real.remove();
    return over;
  }).filter((over) => over > 2))`);
  assert.deepEqual(extra, []);
});

test('a long unbroken word in an error or a chip wraps on a phone', { skip }, async () => {
  const page = await open(390);
  await page.eval(`chat.load([{ ask: 'go', events: [{ type: 'error', data: { code: 'failed', message: '/a/long/path'.repeat(30) } }] }]); settle()`);
  assert.equal(await page.eval('el.scrollWidth - el.clientWidth'), 0, 'the error in the chat');
  await page.eval(`chat.load([turn('go', 'done')]); chat.replies([{ label: 'c'.repeat(200) }, { label: 'ok' }]); settle()`);
  assert.equal(await page.eval('el.scrollWidth - el.clientWidth'), 0, 'a chip');
  await page.eval(`answer = () => Promise.reject(new Error('/a/long/path'.repeat(30))); box.value = 'x'; box.form.requestSubmit(); settle()`);
  assert.equal(await page.eval('document.documentElement.scrollWidth'), 390, "the box's own error");
});

test('Latest goes once nothing is below: another chat loaded, or a window that fits it all', { skip }, async () => {
  const page = await open();
  const latest = `!el.querySelector('.cui-latest').hidden`;
  const toTop = async () => {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: -99999 });
    await waitFor(page, 'the top of the log', `el.scrollTop === 0 && ${latest}`);
  };
  await page.eval(`chat.load([turn('one', words(20))]); settle()`);
  await toTop();
  await page.eval(`chat.load([turn('two', 'short')]); settle()`);
  assert.equal(await page.eval(latest), false, 'a short chat loaded');
  await page.eval(`chat.load([turn('one', words(20))]); settle()`);
  await toTop();
  await resize(page, 1000, 2000);
  await page.eval('settle()');
  assert.equal(await page.eval(latest), false, 'the window grew');
  await page.eval(`chat.ask('more'); chat.push({ type: 'text', data: { delta: words(60) } }); settle()`);
  assert.equal(await page.eval('el.scrollHeight - el.clientHeight - el.scrollTop'), 0, 'and new output is followed');
});
