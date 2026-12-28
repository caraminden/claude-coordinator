// Phones: while the on-screen keyboard is up for a card's field, the composer and its waiting strip are hidden
// (#3029, public/keyboard-watch.js). A headless browser has no keyboard, so the viewport is shrunk as the installed app's
// is, in a real browser (test/browser.ts) against the real server.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootServer, until, type Booted } from './helpers.ts';
import { chromium, launch, waitFor, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';

let srv: Booted;
let browser: Browser;
let projectId = 0;

before(async () => {
  srv = await bootServer();
  projectId = (await srv.call('/api/projects', { name: 'P' })).data.id;
  if (!skip) browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

async function open(width: number) {
  const t = (await srv.call(`/api/projects/${projectId}/tickets`, { title: 'typing', message: 'hi' })).data;
  await until('the first turn to end', async () => (await srv.call(`/api/tickets/${t.id}`)).data.ticket.status !== 'running');
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width, height: 800, touch: width < 800 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/t/${t.number}` });
  await waitFor(page, 'the chat', '!!document.querySelector(".composer textarea") && !!document.querySelector("#log .msg.user")');
  await page.eval(`(() => {
    const card = document.createElement('div');
    card.className = 'qcard';
    card.innerHTML = '<input type="text" class="other" style="display:block"><button type="button" class="send">Submit</button>';
    card.querySelector('button').onclick = () => (window.sent = (window.sent ?? 0) + 1);
    document.getElementById('log').append(card);
    const box = document.querySelector('.composer textarea');
    box.value = 'a draft';
    box.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  return page;
}

const shown = (page: Page) => page.eval(`getComputedStyle(document.querySelector('.chat > .composer')).display !== 'none'`);
const focus = (page: Page, selector: string) => page.eval(`document.querySelector(${JSON.stringify(selector)}).focus()`);
/** The keyboard, as the installed app sees it: the viewport gets shorter, or back. */
async function keyboard(page: Page, up: boolean, width = 390) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height: up ? 450 : 800, deviceScaleFactor: 1, mobile: width < 800 });
  await waitFor(page, 'the resize', `innerHeight === ${up ? 450 : 800}`);
  await frames(page);
}
const frames = (page: Page) => page.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0))))`);
const inView = (page: Page) => page.eval(`(() => { const r = document.querySelector('#log .qcard input').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`);

test('the composer hides while the keyboard is up for a card field, and comes back with its draft', { skip }, async () => {
  const page = await open(390);
  await focus(page, '#log .qcard input');
  assert.equal(await shown(page), true, 'focus alone keeps it');
  await keyboard(page, true);
  assert.equal(await shown(page), false);
  assert.equal(await inView(page), true, 'the field stays in view');
  // Android's back gesture: the keyboard goes, the focus stays.
  await keyboard(page, false);
  assert.equal(await shown(page), true);
  assert.equal(await inView(page), true);
  await keyboard(page, true);
  assert.equal(await shown(page), false);
  await page.eval('document.activeElement.blur()');
  await frames(page);
  assert.equal(await shown(page), true, 'the field losing focus brings it back');
  assert.equal(await page.eval(`document.querySelector('.composer textarea').value`), 'a draft');
  await focus(page, '.composer textarea');
  await keyboard(page, false);
  await keyboard(page, true);
  assert.equal(await shown(page), true, "the main box's own keyboard hides nothing");
});

test("the card's button works on the first tap and does not move under the finger", { skip }, async () => {
  const page = await open(390);
  await focus(page, '#log .qcard input');
  await keyboard(page, true);
  // The keyboard leaves little room: scroll to the button, as a person would.
  await page.eval(`document.querySelector('#log .qcard .send').scrollIntoView({ block: 'center' })`);
  await frames(page);
  const where = () => page.eval(`document.querySelector('#log .qcard .send').getBoundingClientRect().top`);
  const before = await where();
  const { x, y } = await page.centre('#log .qcard .send');
  // A held finger first, then a tap: touch sends focus changes after the finger lifts, unlike a mouse.
  await page.touch('touchStart', x, y);
  await frames(page);
  assert.equal(await shown(page), false, 'still hidden while the finger is down');
  assert.equal(await where(), before);
  await page.touch('touchEnd');
  await waitFor(page, 'the composer back', `getComputedStyle(document.querySelector('.chat > .composer')).display !== 'none'`);
  assert.equal(await page.eval('window.sent'), 1);
});

test('a wide window keeps the composer', { skip }, async () => {
  const page = await open(1280);
  await focus(page, '#log .qcard input');
  await keyboard(page, true, 1280);
  assert.equal(await shown(page), true);
});

// Chrome on Android puts its password/card/address bar over a one-line field, never over a textarea (#3029).
test("a question card's typed answer is a textarea: one line, grows as it wraps, sends on Enter", { skip }, async () => {
  const page = await open(390);
  // The load cover holds the page still until it goes.
  await waitFor(page, 'the load cover gone', '!document.querySelector("#splash")');
  await page.eval(`(async () => {
    const { questionCard } = await import('/c/cards.js');
    document.getElementById('log').append(questionCard(1, { id: 'q1', questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] }));
  })()`);
  const box = `document.querySelector('#log textarea.other')`;
  const height = () => page.eval<number>(`${box}.getBoundingClientRect().height`);
  const oneLine = await height();
  assert.ok(oneLine < 48, `starts one line tall, not ${oneLine}`);
  await focus(page, '#log textarea.other');
  await page.eval(`new MutationObserver(() => (window.locked ||= ${box}.disabled)).observe(${box}, { attributes: true })`);
  await page.send('Input.insertText', { text: 'a long answer that has to wrap '.repeat(4) });
  assert.ok((await height()) > oneLine, 'grows');
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : undefined });
  // Sending locks the card while the request runs.
  await waitFor(page, 'the answer sent', 'window.locked');
  assert.ok(!(await page.eval<string>(`${box}.value`)).includes('\n'), 'Enter adds no line');
  // A card closed with nothing typed hides the box.
  assert.equal(await page.eval(`(() => { const hidden = ${box}; hidden.hidden = true; return getComputedStyle(hidden).display; })()`), 'none');
});

test("the card's Send row stays on the keyboard when the card runs on below it", { skip }, async () => {
  const page = await open(390);
  // The load cover holds the page still until it goes.
  await waitFor(page, 'the load cover gone', '!document.querySelector("#splash")');
  await page.eval(`(async () => {
    const { questionCard } = await import('/c/cards.js');
    const q = (question) => ({ question, options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] });
    document.getElementById('log').append(questionCard(1, { id: 'q1', questions: [q('One?'), q('Two?'), q('Three?')] }));
  })()`);
  await focus(page, '#log textarea.other');
  await keyboard(page, true);
  const bottom = `document.querySelector('#log .qcard textarea.other').closest('.qcard').querySelector(':scope > .row').getBoundingClientRect().bottom`;
  await waitFor(page, 'the row on the keyboard', `Math.abs(${bottom} - innerHeight) < 12`);
  assert.ok(await page.eval(`${bottom.replace('bottom', 'height')} < 70`), 'one line of buttons, not two');
});
