// The bar over text selected in a chat (public/selectact.js, #3192): a real mouse drags the selection and presses the
// button, in a real browser on a real server, with the chat idle and while a turn writes to it.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Store, type Ticket } from '../src/db.ts';
import { chat, minion, route, seedScheme, taskmaster, type SeedCtx } from '../tools/dev-seeds.ts';
import { chromium, launch, openSignedIn, skipMessage, waitFor, type Browser, type Page } from './browser.ts';
import { bootServer, type Booted } from './helpers.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const BOX = '[data-part="message-box"]';
const root = mkdtempSync(join(tmpdir(), 'selectact-'));
const stop = join(root, 'stop');
const land = join(root, 'land');

let srv: Booted;
let browser: Browser;
let store: Store;
let c: SeedCtx;
let chats: Record<'taskmaster' | 'minion' | 'quiet', Ticket>;

before(async () => {
  // A turn that says a line and runs a command, over and over, until `stop` exists. Asked to wait, it says one line, and
  // its long reply once `land` exists.
  const fake = join(root, 'claude-fake');
  writeFileSync(
    fake,
    `#!${process.execPath}
const say = (o) => console.log(JSON.stringify(o));
require('node:readline').createInterface({ input: process.stdin }).once('line', (asked) => {
  say({ type: 'system', subtype: 'init', session_id: 's', model: 'm' });
  const waits = asked.includes('wait for it');
  const text = (t) => say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
  if (waits) text('Waiting');
  let n = 0;
  setInterval(() => {
    if (waits && !n && require('node:fs').existsSync(${JSON.stringify(land)})) text(Array.from({ length: 40 }, (_, i) => 'Landed ' + ++n).join('\\n\\n'));
    if (require('node:fs').existsSync(${JSON.stringify(stop)})) { say({ type: 'result', subtype: 'success', is_error: false, result: 'done' }); process.exit(0); }
    if (waits) return;
    n++;
    say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Progress line ' + n }, { type: 'tool_use', id: 't' + n, name: 'Bash', input: { command: 'echo ' + n } }] } });
    say({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + n, content: 'ok' }] } });
  }, 60);
});
`,
  );
  chmodSync(fake, 0o755);
  srv = await bootServer({ env: { CLAUDE_BIN: fake } });
  store = new Store(join(srv.data, 'coordinator.db'));
  c = seedScheme(store, srv.data, (await srv.call('/api/me')).data.login);
  // Written before any turn runs: a running server numbers its own events.
  chats = { taskmaster: taskmaster(c), minion: minion(c, 'Quoted'), quiet: minion(c, 'Quiet') };
  for (const t of Object.values(chats)) {
    const w = chat(c, t, 20);
    for (let i = 0; i < 15; i++) w.said(`Filler ${i}`);
    w.said('Pick these words');
    w.done('Pick these words');
  }
  if (!skip) browser = await launch(bin!, ['--disable-smooth-scrolling']); // a wheel's scroll is over once it shows
});
after(async () => {
  writeFileSync(stop, '');
  await browser?.close();
  store?.db.close();
  await srv?.stop();
  // timing-ok: the server and its turns are stopped above, and only the fake and its stop file are in here
  rmSync(root, { recursive: true, force: true });
});

const button = (page: Page, type: string, at: { x: number; y: number }, buttons = 0) => page.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons, clickCount: 1 });

/** Where 'Pick these words' is on the screen, in the newest message that says it. */
const wordsAt = (page: Page) =>
  page.eval<{ x: number; y: number; to: number }>(
    `(() => { const p = [...document.querySelectorAll('.msg.reply p')].findLast((e) => e.textContent.includes('Pick these words')); const g = document.createRange(); g.selectNodeContents(p); const b = g.getBoundingClientRect(); return { x: b.left + 1, y: b.top + b.height / 2, to: b.right - 1 }; })()`,
  );
/** Drags over 'Pick these words' in the middle of a chat scrolled up from its end (wheel), and waits for the bar. */
async function select(page: Page) {
  await page.eval(`[...document.querySelectorAll('.msg.reply p')].findLast((e) => e.textContent.includes('Pick these words')).scrollIntoView({ block: 'center' })`);
  const r = await wordsAt(page);
  await button(page, 'mousePressed', r, 1);
  await button(page, 'mouseMoved', { x: (r.x + r.to) / 2, y: r.y }, 1);
  await button(page, 'mouseMoved', { x: r.to, y: r.y }, 1);
  await button(page, 'mouseReleased', { x: r.to, y: r.y });
  await waitFor(page, 'the bar', `document.querySelector('.select-menu')?.hidden === false`);
}
const centreOf = (page: Page, words: string) => page.eval<{ x: number; y: number }>(`(() => { const r = [...document.querySelectorAll('.select-menu button')].find((b) => b.textContent === ${JSON.stringify(words)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
/** Presses a button of the bar; `held` runs while the mouse is down. */
async function press(page: Page, words: string, held: () => Promise<unknown> = async () => {}) {
  const at = await centreOf(page, words);
  await page.mouse(at.x, at.y);
  await button(page, 'mousePressed', at, 1);
  await held();
  await button(page, 'mouseReleased', at);
}
const box = (page: Page) =>
  page.eval<{ value: string; focused: boolean; caret: number; inView: boolean }>(`(() => { const t = document.querySelector('${BOX}'); const r = t.getBoundingClientRect(); return { value: t.value, focused: document.activeElement === t, caret: t.selectionStart, inView: r.top >= 0 && r.bottom <= innerHeight }; })()`);

const quote = '> Pick these words\n\n';

/** One of the seeded chats, open in its own page and drawn back to its first message. */
async function open(t: Ticket) {
  const page = await openSignedIn(browser, srv, t.kind === 'coordinator' ? `#/p/${c.project.id}` : route(c, t));
  await waitFor(page, 'the chat', `[...document.querySelectorAll('.msg.reply p')].some((e) => e.textContent === 'Pick these words') && document.querySelector('#log').textContent.includes('Filler 0') && !!document.querySelector('${BOX}')`);
  return page;
}
/**
 * Turns the wheel to the chat's end, or up from it, before any turn writes. Up from it the chat never moves by itself, so
 * where words are measured is where the mouse finds them.
 */
async function wheel(page: Page, to: 'end' | 'up') {
  const y = await page.eval<number>('scrollY');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 300, deltaX: 0, deltaY: to === 'end' ? 5000 : -200 });
  const there = to === 'end' ? 'innerHeight + scrollY >= document.documentElement.scrollHeight - 1' : `scrollY < ${y}`;
  await waitFor(page, `the chat scrolled: ${to}`, `${there} && document.querySelector('.to-latest').hidden === ${to === 'end'}`);
}

for (const kind of ['taskmaster', 'minion'] as const)
  test(`Reply puts the quote in a ${kind}'s chat box with the cursor under it, idle and while a turn writes to the chat`, { skip }, async () => {
    const t = chats[kind];
    const page = await open(t);
    await wheel(page, 'up');
    await select(page);
    await press(page, 'Reply');
    await waitFor(page, 'the quote', `document.querySelector('${BOX}').value !== ''`);
    assert.deepEqual(await box(page), { value: quote, focused: true, caret: quote.length, inView: true });

    await page.eval(`(() => { const b = document.querySelector('${BOX}'); b.value = ''; b.dispatchEvent(new Event('input', { bubbles: true })); b.blur(); })()`);
    assert.equal((await srv.call(`/api/tickets/${t.id}/messages`, { text: 'go' })).status, 202);
    await waitFor(page, 'the turn writing', `document.querySelector('#log').innerText.includes('Progress line 3')`);
    await select(page);
    const lines = `document.querySelector('#log').textContent.match(/Progress line \\d+/g).length`;
    const was = await page.eval(lines);
    await press(page, 'Reply', () => waitFor(page, 'more in the chat mid-press', `${lines} > ${was}`));
    await waitFor(page, 'the quote', `document.querySelector('${BOX}').value !== ''`);
    assert.deepEqual(await box(page), { value: quote, focused: true, caret: quote.length, inView: true });
  });

test('Ask on the side starts a side question with the quote, and Copy link copies the link to that message', { skip }, async () => {
  const page = await open(chats.quiet);
  await wheel(page, 'up');
  await page.eval(`navigator.clipboard.writeText = async (t) => void (window.copied = t)`);
  await select(page);
  await press(page, 'Copy link');
  await waitFor(page, 'the link copied', `/[?]e=[0-9]+$/.test(window.copied)`);
  await select(page);
  await press(page, 'Ask on the side');
  await waitFor(page, 'the side question', `document.querySelector('${BOX}').value !== ''`);
  assert.deepEqual(await box(page), { value: `/btw ${quote}`, focused: true, caret: 5 + quote.length, inView: true });
});

test("the chat box is found by its part name: the cui- classes are the apps', and Citadel's own box has none", { skip }, async () => {
  const page = await open(chats.quiet);
  assert.equal(await page.eval(`document.querySelectorAll('${BOX}').length`), 1);
  const dir = join(import.meta.dirname, '../public');
  const wrong = readdirSync(dir).filter((f) => f.endsWith('.js') && /\.cui-composer-input|'\.composer textarea'/.test(readFileSync(join(dir, f), 'utf8')));
  assert.deepEqual(wrong, [], `look the box up with ${BOX}`);
});

test('at the end of a chat, a long reply that lands mid-drag moves nothing until the words are quoted, and then the chat goes to it', { skip }, async () => {
  const page = await open(chats.quiet);
  await wheel(page, 'end');
  assert.equal((await srv.call(`/api/tickets/${chats.quiet.id}/messages`, { text: 'wait for it' })).status, 202);
  await waitFor(page, 'the turn started', `document.querySelector('#log').innerText.includes('Waiting')`);
  const frames = 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))'; // the chat follows a frame after it draws
  await page.eval(frames);
  const at = await wordsAt(page);
  await button(page, 'mousePressed', at, 1);
  writeFileSync(land, '');
  await waitFor(page, 'the reply', `document.querySelector('#log').innerText.includes('Landed 40')`);
  await page.eval(frames);
  await button(page, 'mouseMoved', { x: at.to, y: at.y }, 1);
  await button(page, 'mouseReleased', { x: at.to, y: at.y });
  await waitFor(page, 'the bar', `document.querySelector('.select-menu')?.hidden === false`);
  assert.equal(await page.eval('getSelection().toString()'), 'Pick these words');
  assert.deepEqual(await wordsAt(page), at);
  assert.equal(await page.eval(`document.querySelector('.to-latest').hidden`), false, 'Latest says there is more');
  for (const type of ['rawKeyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 2 }); // Ctrl+C
  await press(page, 'Reply');
  assert.equal((await box(page)).value, quote);
  await waitFor(page, 'the chat at the reply', `(() => { const y = [...document.querySelectorAll('#log p')].find((e) => e.textContent === 'Landed 1').getBoundingClientRect().top; return y > 0 && y < 200; })()`);
});
