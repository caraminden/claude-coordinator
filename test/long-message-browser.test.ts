// A huge message is drawn a part at a time, and Find reaches the parts not drawn yet (#3110). The real front end in
// headless Chromium against a stubbed server (test/browser.ts).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, serveApp, skipMessage, waitFor, type App, type Browser } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

// 9,000 list lines, about 200 KB: "heron" on the first and the last.
const STUB = pageStub(`
  window.ready = true;
  const tm = { id: 100, project_id: 1, kind: 'coordinator', number: null, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const minion = { id: 7, project_id: 1, kind: 'ticket', number: 7, title: 'Minion', status: 'idle', updated_at: 0, created_at: now - 1e7 };
  const text = Array.from({ length: 9000 }, (_, i) => '- line ' + i + ' of the log' + (i % 8999 ? '' : ' heron')).join('\\n');
  const all = [{ id: 1, ticket_id: 7, kind: 'user_message', data: JSON.stringify({ author: 'Cara', text }), created_at: now - 1000 }];
  function route(path) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null, coordinator_id: 100 }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator: tm, tickets: [minion], seen: {}, person_notes: {}, pins: [] });
    if (path === 'api/projects/1/inbox') return reply(200, { items: [] });
    if (path === 'api/projects/1/recap') return reply(200, { since: null, turns: {} });
    if (path === 'api/tickets/7') return reply(200, { ticket: minion });
    if (path === 'api/tickets/7/events') return reply(200, { events: all, more: false, tasks: [] });
  }`);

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

test('a huge message draws its first part, the next on a click, and any part Find needs', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  const lines = `document.querySelectorAll('#log .msg.user li').length`;
  const more = `document.querySelector('#log .show-rest')`;
  await waitFor(page, 'the message', more);
  const first = await page.eval<number>(lines);
  assert.ok(first > 100 && first < 1000, `${first} lines drawn at first`);
  await page.eval(`${more}.click()`);
  const second = await page.eval<number>(lines);
  assert.ok(second > first && second < first * 3, `${second} lines after one click`);

  const count = `document.querySelector('.find-count').textContent`;
  const find = (q: string) => page.eval(`(() => { const i = document.querySelector('input.chat-find'); i.value = '${q}'; i.dispatchEvent(new Event('input')); })()`);
  await find('heron');
  await waitFor(page, 'the first match, with more to come', `${count} === '1/1+'`);
  await page.eval(`document.querySelectorAll('.find-step')[1].click()`);
  await waitFor(page, 'the last line, drawn on to', `${count} === '2/2'`);
  assert.equal(await page.eval(lines), 9000, 'every line is drawn once');
});

test('a match only in a part not drawn yet is found as you type', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  await page.eval(`(() => { const i = document.querySelector('input.chat-find'); i.value = 'line 3000 '; i.dispatchEvent(new Event('input')); })()`);
  await waitFor(page, 'the match', `document.querySelector('.find-count').textContent === '1/1' && document.querySelector('#log mark.current')`);
  assert.ok(await page.eval(`!!document.querySelector('#log .show-rest')`), 'the rest of the message stays undrawn');
  // Two presses while it draws: the second does not run on to the end of the message.
  await page.eval(`(() => { const i = document.querySelector('input.chat-find'); i.value = 'line 5000 '; i.dispatchEvent(new Event('input')); const up = document.querySelector('.find-step'); up.click(); up.click(); })()`);
  await waitFor(page, 'the next match', `document.querySelector('#log mark.current')?.textContent.includes('5000')`);
  assert.ok(await page.eval(`!!document.querySelector('#log .show-rest')`), 'still undrawn past it');
  // Typing on while it draws ends on the words typed last.
  await page.eval(`(() => { const i = document.querySelector('input.chat-find'); const put = (q) => { i.value = q; i.dispatchEvent(new Event('input')); }; put('line 7999 '); document.querySelector('.find-step').click(); put('line 7000 '); })()`);
  await waitFor(page, 'the last words typed', `document.querySelector('#log mark.current')?.textContent.includes('7000')`);
});

test('the right-click menu copies the whole message, not its first part', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  await page.eval(
    `window.copied = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { copied = t; }, write: async () => { throw 0; } } }); document.querySelector('#log .msg.user .md').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }))`,
  );
  await waitFor(page, 'the menu', `[...document.querySelectorAll('[role="menuitem"]')].some((b) => b.textContent.includes('Copy text'))`);
  await page.eval(`[...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent.includes('Copy text')).click()`);
  await waitFor(page, 'the copy', 'copied');
  assert.ok(await page.eval(`copied.includes('line 8999') && !copied.includes('Show more')`), 'all of it, and no button');
});

test('drawn to the end, a long message is exactly what it would be whole', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  const rows = (each: string) => `Array.from({ length: 1500 }, (_, i) => \`${each}\`).join('\\n')`;
  const shapes: Record<string, string> = {
    'numbered list, nested': rows('1. item ${i}\\n   - **under** ${i}'),
    'table without outer pipes': `'a | b\\n---|---\\n' + ${rows('r${i} | v')}`,
    'code in a list': `'- see:\\n\\n      x\\n\\n  \`\`\`js\\n' + ${rows('  cmd **${i}** and more')} + '\\n  \`\`\`\\nAfter.'`,
    'code in a quote': `'> \`\`\`\\n' + ${rows('> cmd **${i}** and more')} + '\\n> \`\`\`'`,
    'a comment': `'<!--\\n' + ${rows('hidden ${i}')} + '\\n-->\\n' + ${rows('shown ${i}')}`,
    'one line': `'word '.repeat(9000)`,
    'one word': `'x'.repeat(50000)`,
  };
  for (const [name, text] of Object.entries(shapes)) {
    const said = await page.eval<string>(`(async () => {
      const { markdown } = await import(new URL('core.js', document.baseURI));
      const { drawInParts } = await import(new URL('bubbles.js', document.baseURI));
      const text = ${text}, whole = markdown(text), cut = markdown(text);
      whole.normalize();
      drawInParts(cut);
      const first = cut.textContent.length;
      let clicks = 0;
      for (let b; (b = cut.querySelector('.show-rest')) && clicks < 100; clicks++) b.click();
      return first > 13000 ? 'first part of ' + first : clicks < 1 ? 'not cut' : clicks > 20 ? 'too many parts: ' + clicks : cut.isEqualNode(whole) ? 'same' : 'differs';
    })()`);
    assert.equal(said, 'same', name);
  }
  const copied = await page.eval<boolean>(`(async () => {
    const { markdown } = await import(new URL('core.js', document.baseURI));
    const { drawInParts } = await import(new URL('bubbles.js', document.baseURI));
    const el = markdown('\`\`\`\\n' + 'a line\\n'.repeat(9000) + '\`\`\`');
    drawInParts(el);
    el.querySelector('.cui-copy').click();
    return el.querySelector('code').textContent.length > 62000;
  })()`);
  assert.ok(copied, 'Copy takes the whole code block');
  const swapped = await page.eval<string>(`(async () => {
    const { markdown } = await import(new URL('core.js', document.baseURI));
    const { drawInParts } = await import(new URL('bubbles.js', document.baseURI));
    const el = markdown('word '.repeat(5000) + '[a link](https://example.com/x) end');
    const link = el.querySelector('a');
    drawInParts(el);
    const card = document.createElement('b');
    card.textContent = 'a card';
    link.replaceWith(card);
    while (el.querySelector('.show-rest')) el.querySelector('.show-rest').click();
    return el.textContent.slice(-10);
  })()`);
  assert.equal(swapped, 'a card end', 'a link swapped for its file card while held is drawn as the card');
});
