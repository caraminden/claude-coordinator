// ui/chat.js in a real browser (test/browser.ts): a block taller than the chat shows from its top, at a desktop's and a
// phone's width (#3152); everything else keeps the chat at its end (#287, test/chat-follow.test.js), but for someone reading
// further up when the app reconnects, and the browser's Find (#3165).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, serveUi, skipMessage, type App, type Browser } from './browser.ts';

const bin = chromium();
const skip = !bin && skipMessage;

// A card is as tall as its call's `h`; `fill(id, h)` is its own content arriving later. `at()` reads once the frame has drawn
// and its resize and scroll events are out.
const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/ui/base.css"><style>body { margin: 0 } #chat { height: 500px }</style><div id="chat"></div>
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
  window.press = (sel) => { const b = box.querySelector(sel); b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); b.click(); };
  window.wheel = (dy) => { box.dispatchEvent(new WheelEvent('wheel', { deltaY: dy })); box.scrollTop += dy; };
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  // top: how far under the chat's top the last block of that kind starts; end: how far the chat is from its end.
  window.at = async (sel = '.cui-card') => {
    for (let i = 0; i < 4; i++) await frame();
    const el = [...box.querySelectorAll(sel)].at(-1);
    return { top: el ? Math.round(el.getBoundingClientRect().top - box.getBoundingClientRect().top) : null, end: Math.round(box.scrollHeight - box.clientHeight - box.scrollTop), latest: !box.querySelector('.cui-latest').hidden };
  };
  // Turns with a step row each, as a server would send them again.
  window.talk = (from, to, name = 'q') => Array.from({ length: to - from }, (_, i) => from + i).map((i) => ({ ask: name + i, events: [
    { type: 'tool', data: { id: name + 't' + i, name: 'look', input: {}, parent: null } }, result(name + 't' + i), text('needle' + i + '\\n\\n' + long(12), name + 'm' + i), end] }));
  window.openRow = (i) => box.querySelectorAll('.cui-run-head')[i].click();
  window.rows = () => [...box.querySelectorAll('.cui-run')].flatMap((r, i) => (r.querySelector('.cui-steps') ? [i] : [])).join();
  // Where the words "needle<i>" are, under the chat's top.
  window.needle = (i) => { const p = [...box.querySelectorAll('.cui-reply p')].find((e) => e.textContent === 'needle' + i); return Math.round(p.getBoundingClientRect().top - box.getBoundingClientRect().top); };
  window.past = [{ ask: 'hi', events: [text(long(30)), end] }];
  window.ready = true;
</script>`;

let app: App;
let browser: Browser;

before(async () => {
  if (skip) return;
  app = await serveUi(PAGE);
  browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await app?.close();
});

type At = { top: number; end: number; latest: boolean };
// "Latest ↓" shows only for what is under the block, not over the block itself.
const atTop = (a: At, what: string, latest = false) => assert.ok(a.top >= 0 && a.top <= 16 && a.latest === latest, `${what}: ${JSON.stringify(a)}`);
const atEnd = (a: At, what: string) => assert.ok(a.end <= 1 && !a.latest, `${what}: ${JSON.stringify(a)}`);

for (const width of [1440, 390]) {
  const open = async () => {
    const page = await browser.page(app.base, { width, height: 800 });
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
    atTop(await run(`press('.cui-card button'); fill('a', 1420)`), 'pressed in it, nothing under it');
    atTop(await run(`chat.push(text('More', 'n'))`), 'then more came', true);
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

  test(`a reconnect keeps the message you are reading and the rows you opened (${width} px)`, { skip }, async () => {
    const page = await browser.page(app.base, { width, height: 800 });
    // Reading needle2 with its row open; `js` is the reconnect. Gives where the words were and are, and the open rows.
    const reconnect = (js: string, first = 'chat.load(talk(0, 6))') =>
      page.eval<{ was: number; is: number; rows: string; latest: boolean }>(`(async () => {
        chat.load([]); ${first}; await at(); openRow(2); wheel(-1e6); await at(); wheel(needle(2) - 40); await at();
        const was = needle(2); ${js}; const { latest } = await at(); return { was, is: needle(2), rows: rows(), latest };
      })()`);
    const kept = (r: { was: number; is: number; rows: string; latest: boolean }, what: string, row = '2') => {
      assert.ok(r.was >= 0 && r.was < 100, `${what}, set up: ${JSON.stringify(r)}`);
      assert.deepEqual({ ...r, is: Math.abs(r.is - r.was) <= 1 }, { was: r.was, is: true, rows: row, latest: true }, `${what}: ${JSON.stringify(r)}`);
    };
    kept(await reconnect('chat.load(talk(0, 6))'), 'the same turns');
    kept(await reconnect('chat.load(talk(0, 9))'), 'turns missed meanwhile');
    kept(await reconnect('chat.load(talk(1, 7))'), 'only the last turns', '1');
    kept(await reconnect('chat.load(talk(0, 6))', 'chat.load(talk(1, 6)); openRow(1)').then((r) => ({ ...r, rows: r.rows.split(',').at(-1)! })), 'older turns too', '3');
    kept(await reconnect('chat.load(talk(0, 6)); chat.push(text("More", "z")); await at(); chat.load(talk(0, 6))'), 'over and over');
    const cut = `[...talk(0, 5), { ask: 'q5', events: talk(5, 6)[0].events.slice(0, 2) }]`;
    kept(await reconnect('chat.load(talk(0, 6))', `chat.load(${cut})`), 'a reply cut off where the connection dropped');
    const bare = (list: string) => `${list}.map((t) => ({ ...t, events: t.events.map((e) => ({ ...e, data: { ...e.data, message: undefined } })) }))`;
    kept(await reconnect(`chat.load(${bare('talk(0, 6)')})`, `chat.load(${bare('talk(0, 6)')})`), 'words without ids');
    const words = (list: string) => `${bare(list)}.map((t) => ({ ...t, events: t.events.filter((e) => e.type === 'text' || e.type === 'end') }))`;
    const lone = await page.eval<{ was: number; is: number }>(`(async () => {
      const long1 = [{ ask: 'one', events: [text(long(60), 'm1'), end] }]; const p = () => Math.round(box.querySelectorAll('.cui-reply p')[20].getBoundingClientRect().top);
      const box = document.getElementById('chat'); chat.load([]); chat.load(long1); await at(); wheel(-1e6); await at(); wheel(p() - 100); await at();
      const was = p(); chat.load(${words('long1')}); await at(); return { was, is: p() };
    })()`);
    assert.ok(Math.abs(lone.is - lone.was) <= 1 && lone.was < 500, `a store that drops the words' ids: ${JSON.stringify(lone)}`);
    kept(await reconnect(`document.getElementById('chat').style.display = 'none'; chat.load(talk(0, 6)); await at(); document.getElementById('chat').style.display = ''`), 'while the chat is hidden');
  });

  test(`another conversation opens at its end, and so does the same one when you were there (${width} px)`, { skip }, async () => {
    const page = await browser.page(app.base, { width, height: 800 });
    const run = (js: string) => page.eval<At>(`(async () => { ${js}; return at(); })()`);
    const other = `const away = async () => { chat.load(talk(0, 6)); await at(); openRow(1); wheel(-600); await at(); }; await away()`;
    atEnd(await run(`${other}; chat.load([...talk(0, 6, 'other'), { ask: 'bye', events: [text('Short.', 's'), end] }])`), 'another conversation');
    assert.equal(await page.eval(`rows()`), '', 'with nothing open');
    atEnd(await run(`${other}; chat.load([...talk(0, 6, 'other').map((t, i) => ({ ...t, ask: 'q' + i })), { ask: 'bye', events: [text('Short.', 's'), end] }])`), 'the same questions, other answers');
    atEnd(await run(`${other}; chat.load([]); chat.load([...talk(0, 6), { ask: 'bye', events: [text('Short.', 's'), end] }])`), 'emptied first');
    atEnd(await run(`${other}; chat.load([{ ask: 'q1', events: [] }, ...talk(0, 6, 'other'), { ask: 'bye', events: [text('Short.', 's'), end] }])`), 'one unanswered question alike');
    atEnd(await run(`${other}; chat.load([...talk(0, 6), { ask: 'bye', events: [text('Short.', 's'), end] }]); document.querySelector('.cui-latest').click(); openRow(0); await at(); chat.load([...talk(0, 6), { ask: 'bye', events: [text('Short.', 's'), end] }])`), 'at its end');
    assert.equal(await page.eval(`rows()`), '0,1', 'and the rows are still open');
  });

  test(`at the end of a tall reply or card, a reconnect keeps you at the end; what came meanwhile still shows from its top (${width} px)`, { skip }, async () => {
    const run = await open();
    const reply = `{ ask: 'go', events: [text(long(60), 'r'), end] }`;
    const stream = `chat.load([]); chat.load(past); chat.ask('go'); for (let i = 0; i < 60; i++) { chat.push(text((i ? '\\n\\n' : '') + 'Line ' + i, 'r')); if (i % 20 === 0) await at(); }`;
    atEnd(await run(`${stream}; chat.push(end)`), 'streamed in');
    atEnd(await run(`chat.load([...past, ${reply}])`), 'the same reply');
    atEnd(await run(`chat.load([...past, ${reply}])`), 'and again');
    atEnd(await run(`${stream}; await at(); chat.load([...past, ${reply}])`), 'a reply that ended meanwhile');
    atEnd(await run(`chat.load([]); chat.load([...past, ${reply}]); await at(); document.querySelector('.cui-latest').click(); await at(); chat.load([...past, ${reply}])`), 'after "Latest ↓"');
    atTop(await run(`chat.load([...past, { ask: 'go', events: [text(long(60), 'r'), card('a', 1400)] }])`), 'a card that came meanwhile');
    atEnd(await run(`document.querySelector('.cui-latest')?.click(); wheel(1e6); await at(); chat.load([...past, { ask: 'go', events: [text(long(60), 'r'), card('a', 1400)] }])`), 'a tall card you were at the end of');
    atEnd(await run(`chat.load([]); chat.load([...past, { ask: 'go', events: [card('b', 20)] }]); await at(); chat.load([...past, { ask: 'go', events: [card('b', 20)] }])`), 'a card still empty');
    atTop(await run(`fill('b', 1400)`), 'which fills in after the reconnect');
    atTop(await run(`chat.load([]); chat.load(past); await at(); chat.ask('go'); await at(); chat.push(card('c', 1400)); chat.load([...past, { ask: 'go', events: [card('c', 1400)] }])`), 'a card not drawn yet when it reconnected');
  });

  test(`a card you are answering stays put over a reconnect, and its answer follows the end (${width} px)`, { skip }, async () => {
    const run = await open();
    atTop(await run(`chat.load([...past, { ask: 'go', events: [card('a', 1400)] }]); await at(); press('.cui-card button'); chat.load([...past, { ask: 'go', events: [card('a', 1400)] }])`), 'reconnected');
    atEnd(await run(`chat.push(result('a')); chat.push(text('Got it', 'n'))`), 'answered');
  });

  test(`the browser's Find stops on its match, and a layout jump still goes back to the end (${width} px)`, { skip }, async () => {
    const page = await browser.page(app.base, { width, height: 800 });
    const run = (js: string) => page.eval<At>(`(async () => { ${js}; return at(); })()`);
    const seen = async (js: string, i: number, what: string) => {
      const top = await page.eval<number>(`(async () => { ${js}; await at(); return needle(${i}); })()`);
      assert.ok(top >= 0 && top < 500, `${what}: at ${top}`);
    };
    // As Chromium's find bar does it: it takes the keyboard, selects nothing, and scrolls with no gesture. (window.find doesn't scroll here.)
    const bar = `document.hasFocus = () => false; chat.ask('go')`;
    const jump = `document.getElementById('chat').scrollTop += needle(3) - 200`;
    await seen(`chat.load(talk(0, 6)); ${bar}; await at(); ${jump}`, 3, 'found from the end');
    await seen(`chat.push(text('More', 'z')); await at()`, 3, 'and more comes');
    await seen(`chat.load(talk(0, 6)); ${bar}; await at(); wheel(-600); await at(); chat.push(text('More', 'y')); await at(); document.querySelector('.cui-latest').click(); await at(); await new Promise((r) => setTimeout(r, 700)); ${jump}`, 3, 'found after "Latest ↓"'); // timing-ok: past the wheel's own half second
    await seen(`chat.load(talk(0, 6)); ${bar}; await at(); wheel(-600); await at(); wheel(1e6); await at(); await new Promise((r) => setTimeout(r, 700)); ${jump}`, 3, 'found after coming back to the end'); // timing-ok: the same
    await seen(`${bar}; chat.push(card('a', 1400)); await at(); ${jump}`, 3, 'found from a tall card held at its top');
    atTop(await run(`${bar}; chat.push(card('b', 1400)); await at(); document.getElementById('chat').style.overflowAnchor = 'none'; fill('a', 1500)`), 'a tall card is still held at its top');
    atEnd(await run(`${bar}; chat.push(card('c', 300)); await at(); fill('c', 450)`), 'a card grew while the page has no keyboard');
    atEnd(await run(`fill('c', 20); document.getElementById('chat').scrollHeight; fill('c', 450)`), 'a card redrawn shorter and back in one go');
  });
}

test('words dragged over at the end while a reply streams in are the ones selected; the chat stands still for them, then catches up (#3208)', { skip }, async () => {
  const page = await browser.page(app.base, { width: 1440, height: 800 });
  const mouse = (type: string, x: number, y: number, buttons: number) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  const at = await page.eval<{ x: number; y: number; to: number }>(
    `(async () => { chat.load(past); chat.ask('go'); chat.push(text('Pick these words\\n\\n')); await at(); const g = document.createRange(); g.selectNodeContents([...document.querySelectorAll('.cui-reply p')].at(-1)); const b = g.getBoundingClientRect(); return { x: b.left + 1, y: b.top + b.height / 2, to: b.right - 1 }; })()`,
  );
  await mouse('mousePressed', at.x, at.y, 1);
  await page.eval(`(async () => { chat.push(text(long(20))); await at(); })()`);
  await mouse('mouseMoved', at.to, at.y, 1);
  await mouse('mouseReleased', at.to, at.y, 0);
  const picked = await page.eval<At & { words: string }>(`(async () => { chat.push(text('\\n\\n' + long(20))); return { ...(await at()), words: getSelection().toString() }; })()`);
  assert.equal(picked.words, 'Pick these words');
  assert.ok(picked.latest, 'Latest says there is more');
  assert.ok(picked.end > 500, `moved while the words were selected: ${JSON.stringify(picked)}`);
  atEnd(await page.eval<At>(`(async () => { getSelection().removeAllRanges(); return at(); })()`), 'let go of');
});
