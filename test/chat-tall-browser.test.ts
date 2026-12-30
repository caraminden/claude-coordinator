// ui/chat.js in a real browser (test/browser.ts): a block taller than the chat shows from its top, at a desktop's and a
// phone's width (#3152); everything else keeps the chat at its end (#287, test/chat-follow.test.js).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, launch, type Browser } from './browser.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';
const pub = join(import.meta.dirname, '..', 'public');

// A card is as tall as its call's `h`; `fill(id, h)` is its own content arriving later. `at()` reads once the frame has drawn
// and its resize and scroll events are out.
const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/ui/base.css"><style>body { margin: 0 } #chat { height: 500px }</style><div id="chat"></div>
<script type="module">
  import { mountChat } from '/ui/chat.js';
  const cards = {};
  const box = document.getElementById('chat');
  window.fill = (id, h) => { cards[id].style.height = h + 'px'; };
  window.chat = mountChat(box, { block: (name, input, result) => {
    if (name !== 'card') return null;
    const el = cards[input.id] ??= Object.assign(document.createElement('div'), { innerHTML: '<button>Answer</button>' });
    if (!result) el.style.height = input.h + 'px';
    return el;
  } });
  window.card = (id, h) => ({ type: 'tool', data: { id, name: 'card', input: { id, h }, parent: null } });
  window.result = (id) => ({ type: 'tool_result', data: { id, ok: true, parent: null } });
  window.text = (delta, message = 'm') => ({ type: 'text', data: { delta, message } });
  window.end = { type: 'end', data: {} };
  window.long = (n) => Array.from({ length: n }, (_, i) => 'Line ' + i).join('\\n\\n');
  window.wheel = (dy) => { box.dispatchEvent(new WheelEvent('wheel', { deltaY: dy })); box.scrollTop += dy; };
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  // top: how far under the chat's top the last block of that kind starts; end: how far the chat is from its end.
  window.at = async (sel = '.cui-card') => {
    for (let i = 0; i < 4; i++) await frame();
    const el = [...box.querySelectorAll(sel)].at(-1);
    return { top: el ? Math.round(el.getBoundingClientRect().top - box.getBoundingClientRect().top) : null, end: Math.round(box.scrollHeight - box.clientHeight - box.scrollTop), latest: !box.querySelector('.cui-latest').hidden };
  };
  window.past = [{ ask: 'hi', events: [text(long(30)), end] }];
  window.ready = true;
</script>`;

let server: Server;
let browser: Browser;
let base = '';

before(async () => {
  if (skip) return;
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    const m = /^\/ui\/([a-z-]+\.(js|css))$/.exec(path);
    if (!m) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': m[2] === 'js' ? 'text/javascript' : 'text/css' }).end(readFileSync(join(pub, 'ui', m[1])));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r(null)));
});

type At = { top: number; end: number; latest: boolean };
// "Latest ↓" shows only for what is under the block, not over the block itself.
const atTop = (a: At, what: string, latest = false) => assert.ok(a.top >= 0 && a.top <= 16 && a.latest === latest, `${what}: ${JSON.stringify(a)}`);
const atEnd = (a: At, what: string) => assert.ok(a.end <= 1 && !a.latest, `${what}: ${JSON.stringify(a)}`);

for (const width of [1440, 390]) {
  const open = async () => {
    const page = await browser.page(base, { width, height: 800 });
    return (js: string, sel = '.cui-card') => page.eval<At>(`(async () => { ${js}; return at(${JSON.stringify(sel)}); })()`);
  };

  test(`a card taller than the chat arrives from its top, and an answer follows the end again (${width} px)`, { skip }, async () => {
    const run = await open();
    atEnd(await run(`chat.load(past); chat.ask('go'); chat.push(text('Two questions.'))`), 'before it');
    atTop(await run(`chat.push(card('a', 1400))`), 'arrived');
    atTop(await run(`chat.push(text('Answer above.', 'n')); chat.push(end)`), 'a line after it', true);
    atEnd(await run(`chat.ask('my answer'); chat.push(text('Thanks', 'o'))`), 'answered');
    atTop(await run(`chat.push(card('b', 1400))`), 'the next one');
    atEnd(await run(`document.querySelectorAll('.cui-card button')[1].click(); chat.push(result('b')); chat.push(text('Got it', 'p'))`), 'answered in the card');
  });

  test(`a card that fills in later shows from its top; one you grow yourself keeps the end (${width} px)`, { skip }, async () => {
    const run = await open();
    atEnd(await run(`chat.load(past); chat.ask('go'); chat.push(card('a', 20))`), 'still empty');
    atTop(await run(`fill('a', 1400)`), 'filled in');
    atTop(await run(`fill('a', 1800); chat.push(result('a')); chat.push(text(long(20), 'n'))`), 'more under it, unanswered', true);
    atEnd(await run(`chat.ask('next'); chat.push(card('b', 100))`), 'a short card');
    atEnd(await run(`document.querySelectorAll('.cui-card button')[1].click(); fill('b', 1400)`), 'opened up by a click');
  });

  test(`opening a chat shows its last block from the top when it is taller than the chat (${width} px)`, { skip }, async () => {
    const run = await open();
    atTop(await run(`chat.load([...past, { ask: 'go', events: [card('a', 1400), result('a'), text('Answer above.'), end] }])`), 'a card', true);
    atTop(await run(`chat.load(past)`, '.cui-reply > div'), 'a long reply');
    atEnd(await run(`chat.load([...past, { ask: 'go', events: [text('Short.'), end] }])`), 'a short reply');
    atEnd(await run(`chat.load([{ ask: 'go', events: [card('b', 1400), result('b'), end] }, { ask: 'my answer', events: [] }])`), 'an answered card');
  });

  test(`scrolling lets go of the top, and the end follows again once you are there (${width} px)`, { skip }, async () => {
    const run = await open();
    atTop(await run(`chat.load(past); chat.ask('go'); chat.push(card('a', 1400))`), 'arrived');
    const down = await run(`wheel(300); await at(); fill('a', 1500)`);
    assert.ok(down.top < -250 && down.end > 100, `stays where they scrolled: ${JSON.stringify(down)}`);
    atEnd(await run(`wheel(5000); await at(); chat.push(text(long(10), 'n'))`), 'at the end by hand');
  });

  test(`a click in a card that has its result, "Latest ↓" and a narrower window don't move you (${width} px)`, { skip }, async () => {
    const run = await open();
    atTop(await run(`chat.load(past); chat.ask('go'); chat.push(card('a', 1400)); chat.push(result('a'))`), 'arrived with its result');
    atTop(await run(`document.querySelector('.cui-card button').click(); chat.push(text('More', 'n'))`), 'sorted it, then more came', true);
    atEnd(await run(`chat.ask('next')`), 'the next message');
    const up = await run(`wheel(-300); await at(); chat.push(card('b', 1400))`);
    assert.ok(up.end > 1000 && up.latest, `reading further up: ${JSON.stringify(up)}`);
    atEnd(await run(`document.querySelector('.cui-latest').click(); await at(); chat.push(text('More', 'o'))`), 'Latest, then more came');
    atEnd(await run(`chat.ask('again'); chat.push(card('c', 450))`), 'a card that just fits');
    atEnd(await run(`document.getElementById('chat').style.width = '300px'; fill('c', 600)`), 'wrapped taller by a narrower window');
  });

  test(`a streaming reply and a chat that shrinks keep the end (${width} px)`, { skip }, async () => {
    const run = await open();
    atEnd(await run(`chat.load(past); chat.ask('go'); for (let i = 0; i < 30; i++) { chat.push(text('Line ' + i + '\\n\\n')); await at(); }`), 'streaming past the chat height');
    atEnd(await run(`chat.push(end)`), 'its end moves nothing');
    atEnd(await run(`chat.ask('go'); chat.push(card('a', 300))`), 'a short card');
    atEnd(await run(`document.getElementById('chat').style.height = '250px'`), 'a phone keyboard');
  });
}
