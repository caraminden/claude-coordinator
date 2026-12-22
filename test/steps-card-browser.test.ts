// The steps card on the real page (#2847): one step open, Worked opens the next at once, a refused tick rolls back, words
// typed on the next step survive the server's echo, and the card fits a phone.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, waitFor, type Browser, type Page, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const STEPS = {
  title: 'Does Peek survive alt-tab?',
  why: 'The overlay vanished last week.',
  unblocks: [20, 21],
  list: [
    { title: 'Update Peek', do: 'Open Peek and press **Update**.', see: 'Version 1.4', worked: { by: 'Josh', at: 1 } },
    { title: 'Turn on the aura', do: 'Switch it on:\n\n```powershell\npeek --aura demonflame --a-long-flag-that-would-push-a-phone-sideways\n```', see: 'A red flame' },
    { title: 'Alt-tab away', do: 'Wait 30 seconds.', see: 'Still there', image: 'look.png' },
  ],
};
const STUB = pageStub(`
  window.ready = true; window.sent = []; window.refuse = false;
  const STEPS = ${JSON.stringify(STEPS)};
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const minion = (n) => ({ id: n, project_id: 1, kind: 'ticket', number: n, title: 'Minion ' + n, status: 'idle', updated_at: 0, created_at: now - 1000 });
  function route(path, url, init) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [minion(7), minion(20), minion(21)], taskmasters: [] });
    if (path === 'api/projects/1/recap') return reply(200, { since: null, turns: {} });
    let m;
    if (path === 'api/tickets/7/step') { sent.push(JSON.parse(init.body)); if (refuse) return new Promise((r) => { window.fail = () => r(reply(500, { error: 'no luck' })); }); return reply(202, { ...minion(7) }); }
    if ((m = path.match(/^api\\/tickets\\/(\\d+)$/))) return reply(200, { ticket: m[1] === '100' ? coordinator : minion(Number(m[1])) });
    if ((m = path.match(/^api\\/tickets\\/(\\d+)\\/events$/))) {
      if (url.search.includes('after=')) return reply(200, []);
      return reply(200, { events: m[1] === '7' ? [{ id: 1, ticket_id: 7, kind: 'question', data: JSON.stringify({ id: 's1', questions: [], steps: STEPS }), created_at: now - 60_000 }] : [], tasks: [], more: false });
    }
  }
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
const open = async (width = 1280) => {
  const page: Page = await browser.page(`${app.base}#/p/1/t/7`, { width, height: 800 });
  await waitFor(page, 'the card', `!!document.querySelector('.qcard.steps .cstep.now')`);
  return page;
};
const states = (page: Page) => page.eval(`[...document.querySelectorAll('.steps-list .cstep')].map((s) => s.className.replace('cstep ', ''))`);
const type = (page: Page, words: string) => page.eval(`(() => { document.querySelector('.cstep-off').click(); const t = document.querySelector('.cstep-words'); t.value = ${JSON.stringify(words)}; t.dispatchEvent(new Event('input')); })()`);

test('Worked opens the next step at once, and the last one closes the card', { skip }, async () => {
  const page = await open();
  assert.deepEqual(await states(page), ['ok', 'now', 'next']);
  assert.match(String(await page.eval(`document.querySelector('.steps-head').textContent`)), /#20 and #21 start after this\..*1 of 3 done/);
  await page.eval(`document.querySelector('.cstep-worked').click()`);
  assert.deepEqual(await states(page), ['ok', 'ok', 'now']);
  assert.match(String(await page.eval(`document.querySelector('.cstep.now .cstep-shot img').src`)), /look\.png/);
  await page.eval(`document.querySelector('.cstep-worked').click()`);
  assert.deepEqual(await states(page), ['ok', 'ok', 'ok']);
  await waitFor(page, 'both sends', `sent.length === 2`);
  assert.deepEqual(await page.eval('sent'), [
    { cardId: 's1', step: 1, worked: true },
    { cardId: 's1', step: 2, worked: true },
  ]);
  assert.match(String(await page.eval(`document.querySelector('.qcard.steps > .row').textContent`)), /Everything worked/);
});

test('a refused send opens the step again with its words kept', { skip }, async () => {
  const page = await open();
  assert.equal(await page.eval(`document.querySelector('.cstep-box').hidden`), true);
  await page.eval(`refuse = true`);
  await type(page, 'Black window');
  await page.eval(`document.querySelector('.cstep-box button').click()`);
  assert.deepEqual(await states(page), ['ok', 'off', 'next']);
  await waitFor(page, 'the send', `!!window.fail`);
  await page.eval(`fail()`);
  await waitFor(page, 'the roll back', `!!document.querySelector('.cstep.now .cstep-words')`);
  assert.equal(await page.eval(`document.querySelector('.cstep-words').value`), 'Black window');
  assert.equal(await page.eval(`document.querySelector('.cstep-box').hidden`), false);
  assert.deepEqual(await page.eval('sent[0]'), { cardId: 's1', step: 1, note: 'Black window' });
});

test("the server's echo of a tick leaves the words being typed on the next step, and someone else's tick moves the card on", { skip }, async () => {
  const page = await open();
  const echo = (i: number, by: string) => page.eval(`import('/base.js').then(({ openView }) => openView().cards.get('s1').markStep(${i}, { worked: { by: '${by}', at: 2 } }))`);
  await page.eval(`document.querySelector('.cstep-worked').click()`);
  await type(page, 'half a sent');
  await page.eval(`window.box = document.querySelector('.cstep-words')`);
  await echo(1, 'Cara');
  assert.equal(await page.eval(`box.isConnected && box.value`), 'half a sent');
  await echo(2, 'Josh');
  assert.deepEqual(await states(page), ['ok', 'ok', 'ok']);
});

test("someone else's trouble on the step we just ticked wins, and is not counted as worked", { skip }, async () => {
  const page = await open();
  await page.eval(`refuse = true`);
  await page.eval(`document.querySelector('.cstep-worked').click()`);
  await page.eval(`import('/base.js').then(({ openView }) => { const c = openView().cards.get('s1'); c.markStep(1, { off: { by: 'Josh', at: 2, note: 'Blue' } }); c.markSettled({ by: 'Josh', at: 2 }); })`);
  await waitFor(page, 'the send', `!!window.fail`);
  await page.eval(`fail()`);
  assert.deepEqual(await states(page), ['ok', 'off', 'next']);
  assert.equal(await page.eval(`document.querySelector('.steps-bar').getAttribute('aria-valuenow')`), '1');
  assert.match(String(await page.eval(`document.querySelector('.qcard.steps > .row').textContent`)), /Josh sent it/);
});

test('a pasted picture goes with Worked, and alone is enough to say something is off', { skip }, async () => {
  const page = await open();
  const paste = () =>
    page.eval(`(async () => {
      const cv = document.createElement('canvas'); cv.width = 40; cv.height = 20; cv.getContext('2d').fillRect(0, 0, 9, 9);
      const dt = new DataTransfer(); dt.items.add(new File([await new Promise((r) => cv.toBlob(r))], 'shot.png', { type: 'image/png' }));
      document.querySelector('.cstep.now').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
  await paste();
  await waitFor(page, 'the picture is in', `!!document.querySelector('.cstep.now .thumb') && !document.querySelector('.cstep-worked').disabled`);
  await page.eval(`document.querySelector('.cstep-worked').click()`);
  await waitFor(page, 'the tick', `sent.length === 1`);
  assert.deepEqual(await page.eval(`[sent[0].step, sent[0].worked, sent[0].images.map((x) => x.mediaType)]`), [1, true, ['image/png']]);
  await page.eval(`document.querySelector('.cstep-off').click()`);
  assert.equal(await page.eval(`document.querySelector('.cstep-box button').disabled`), true);
  await paste();
  await waitFor(page, 'Send', `!document.querySelector('.cstep-box button').disabled`);
  await page.eval(`document.querySelector('.cstep-box button').click()`);
  await waitFor(page, 'the trouble', `sent.length === 2`);
  assert.deepEqual(await page.eval(`[sent[1].step, sent[1].note, sent[1].images.length]`), [2, '', 1]);
});

test('on a phone the card fits the screen', { skip }, async () => {
  const page = await open(390);
  const over = await page.eval(`(() => { const c = document.querySelector('.qcard.steps').getBoundingClientRect(); return [...document.querySelectorAll('.qcard.steps *')].filter((e) => !e.closest('pre') && !e.hidden && e.getBoundingClientRect().right > c.right + 1).map((e) => e.className); })()`);
  assert.deepEqual(over, []);
});
