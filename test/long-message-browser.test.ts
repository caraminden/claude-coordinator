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

test('a huge message is formatted only to its fold at first, and ends the same as formatted whole', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  const rows = (each: string) => `Array.from({ length: 8000 }, (_, i) => \`${each}\`).join('\\n')`;
  const shapes: Record<string, string> = {
    'list, loose at its end': `${rows('- item **${i}** @Josh')} + '\\n\\n- last'`,
    table: `'a | b\\n---|---\\n' + ${rows('r${i} | v')}`,
    code: `'\`\`\`\\n' + ${rows('cmd ${i} and more')} + '\\n\`\`\`\\nAfter.'`,
    paragraphs: `${rows('Said ${i} [a link](https://example.com/${i})\\n')}`,
    'links longer than their words': `${rows('[${i}](https://example.com/${"x".repeat(200)})')}`,
    'a comment past the cut': `'Hi\\n<!--\\n' + ${rows('hidden ${i}')} + '\\n-->\\n' + ${rows('shown ${i}')}`,
    'one line': `'word '.repeat(20000)`,
  };
  for (const [name, text] of Object.entries(shapes)) {
    const said = await page.eval<string>(`(async () => {
      const { markdown } = await import(new URL('core.js', document.baseURI));
      const { chipMentions, messageBody } = await import(new URL('bubbles.js', document.baseURI));
      const text = ${text}, whole = markdown(text, 7), body = messageBody(text, null, 7, 1, ['Josh']);
      chipMentions(whole, ['Josh']);
      whole.normalize();
      whole.dataset.body = '1';
      const button = body.querySelector('.show-rest'), early = button.held.reduce((n, { piece }) => n + piece.textContent.length, 0), start = body.textContent.replace(button.textContent, '');
      if (start.includes('hidden')) return 'shows the comment';
      button.fill();
      const jumped = body.textContent.replace(button.textContent, '') !== start;
      for (let b, clicks = 0; (b = body.querySelector('.show-rest')) && clicks < 100; clicks++) b.click();
      body.normalize();
      return (early > whole.textContent.length / 2 ? 'formatted whole' : 'formatted to the fold') + (jumped ? ', changed when filled' : '') + (body.isEqualNode(whole) ? '' : ', differs');
    })()`);
    // Free to differ in how they get there: a comment open at the cut, and a list whose spacing depends on its end.
    if (name === 'a comment past the cut' || name === 'list, loose at its end') assert.doesNotMatch(said, /differs|shows/, name);
    else assert.equal(said, 'formatted to the fold', name);
  }
});

test('Copy on a code block, and Find, reach all of a huge message before its rest is formatted', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  const [copied, found] = await page.eval<[string, boolean]>(`(async () => {
    const { messageBody, undrawnMatch } = await import(new URL('bubbles.js', document.baseURI));
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { copied = t; } } });
    const code = '\`\`\`\\n' + 'a line\\n'.repeat(9000) + 'heron\\n\`\`\`';
    const el = messageBody(code, null, 7, 1);
    el.querySelector('.cui-copy').click();
    await 0;
    return [copied, !!undrawnMatch(messageBody(code, null, 7, 2), 'heron')];
  })()`);
  assert.ok(copied.length > 62000 && copied.trimEnd().endsWith('heron'), `Copy took ${copied.length} characters`);
  assert.ok(found, 'Find sees a word in the part not formatted yet');
});

test('a chat at its end stays there when formatting the rest changes the height of the start', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  await page.eval(`(async () => {
    const { scrollToBottom } = await import(new URL('core.js', document.baseURI));
    const { messageBody } = await import(new URL('bubbles.js', document.baseURI));
    const text = Array.from({ length: 4000 }, (_, i) => '- item ' + i).join('\\n') + '\\n\\n- last';
    window.body = messageBody(text, null, 7, 1);
    document.querySelector('#log .msg.user').append(body);
    scrollToBottom();
    window.before = body.offsetHeight;
  })()`);
  await waitFor(page, 'the rest formatted, the height changed', `body.offsetHeight !== before`);
  assert.ok(await page.eval(`(() => { const e = document.scrollingElement; return e.scrollHeight - e.scrollTop - innerHeight < 2; })()`), 'still at its end');
});

test('the right-click menu copies all of a code block whose rest is not formatted yet', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  await page.eval(`(async () => {
    window.copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { copied = t; } } });
    const { messageBody } = await import(new URL('bubbles.js', document.baseURI));
    const el = messageBody('\`\`\`\\n' + 'a line\\n'.repeat(9000) + 'heron\\n\`\`\`', null, 7, 1);
    document.querySelector('#log .msg.user').append(el);
    el.querySelector('pre code').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
  })()`);
  const item = `[...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent.includes('Copy code'))`;
  await waitFor(page, 'the menu', item);
  await page.eval(`${item}.click()`);
  await waitFor(page, 'all of the code copied', `copied.trimEnd().endsWith('heron')`);
});

test('Find keeps its marks in a message whose rest was not formatted yet', { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1200, height: 800 });
  await waitFor(page, 'the message', `document.querySelector('#log .show-rest')`);
  const marks = await page.eval<number>(`(async () => {
    const { messageBody } = await import(new URL('bubbles.js', document.baseURI));
    const el = messageBody('an otter\\n'.repeat(9000), null, 7, 1);
    document.querySelector('#log .msg.user').append(el);
    const find = document.querySelector('input.chat-find');
    find.value = 'otter';
    find.dispatchEvent(new Event('refind'));
    return el.querySelectorAll('mark').length;
  })()`);
  assert.ok(marks > 100, `${marks} marks`);
});
