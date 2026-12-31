// A merged card (two ask_question calls of 4 questions in one turn, #958): Send answers all 8, multiSelect included,
// and a recommended option that nobody picked doesn't look picked. Real front end in headless Chromium (test/browser.ts).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, waitFor, type Browser, type Page, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const q = (n: number, multi = false) => ({ header: `Q${n}`, question: `Question ${n}?`, ...(multi ? { multiSelect: true } : {}), options: [{ label: `A${n}`, recommended: true }, { label: `B${n}` }, { label: `C${n}` }] });
const ALL = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => q(n, n === 2 || n === 6));

const STUB = pageStub(`
  window.ready = true;
  window.sent = [];
  const ALL = ${JSON.stringify(ALL)};
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const minion = (n) => ({ id: n, project_id: 1, kind: 'ticket', number: n, title: 'Minion ' + n, status: 'idle', updated_at: 0, created_at: now - 1000 });
  function route(path, url, init) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [minion(7), ...Array.from({ length: 16 }, (_, i) => minion(20 + i))], seen: {}, person_notes: {}, pins: [] });
    if (path === 'api/projects/1/recap') return reply(200, { since: null, turns: {} });
    let m;
    if ((m = path.match(/^api\\/tickets\\/(\\d+)\\/answer$/))) { sent.push(JSON.parse(init.body)); return window.slow ? slow(init) : window.answers ? reply(200, minion(Number(m[1]))) : new Promise(() => {}); }
    if ((m = path.match(/^api\\/tickets\\/(\\d+)$/))) return reply(200, { ticket: m[1] === '100' ? coordinator : minion(Number(m[1])) });
    if ((m = path.match(/^api\\/tickets\\/(\\d+)\\/events$/))) {
      if (url.search.includes('after=')) return reply(200, []);
      if (m[1] !== '7' && m[1] !== '100') return reply(200, { events: [], tasks: [], more: false });
      return reply(200, { events: [
        { id: 1, ticket_id: Number(m[1]), kind: 'question', data: JSON.stringify({ id: 'q7', mergeable: true, questions: ALL.slice(0, 4) }), created_at: now - 60_000 },
        { id: 2, ticket_id: Number(m[1]), kind: 'question_more', data: JSON.stringify({ id: 'q7', questions: ALL }), created_at: now - 59_000 },
      ], tasks: [], more: false });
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

const sendBtn = `[...document.querySelectorAll('.qcard .row button')].find((b) => /^Send/.test(b.textContent))`;
const open = async (opts: { width?: number; height?: number; route?: string } = {}) => {
  const page: Page = await browser.page(`${app.base}#/p/1${opts.route ?? '/t/7'}`, { width: 1280, height: 800, ...opts });
  await waitFor(page, 'the card', `document.querySelectorAll('.qcard .q').length === 8`);
  return page;
};

// The minion's chat, and the Taskmaster's chat as a link with ?e= opens it (where Cara's card was).
for (const [where, route] of [
  ['a minion chat', '/t/7'],
  ["the Taskmaster's chat", '?e=1'],
])
  test(`a merged 8-question card with pick-any questions sends all eight answers in ${where}`, { skip }, async () => {
    const page = await open({ route });
    assert.equal(await page.eval(`${sendBtn}.disabled`), true, 'nothing picked yet');
    const progress = `document.querySelector('.qcard .progress').textContent`;
    assert.equal(await page.eval(progress), '0 of 8 answered', 'a person sees why Send waits');
    for (let n = 1; n <= 8; n++) {
      await page.eval(`document.querySelector('.qcard [data-q="${n - 1}"] .opt[data-label="B${n}"]').click()`);
      assert.equal(await page.eval(`${sendBtn}.disabled`), n < 8, `after ${n} picks`);
      assert.equal(await page.eval(progress), n < 8 ? `${n} of 8 answered` : 'All answered');
    }
    await page.eval(`document.querySelector('.qcard [data-q="1"] .opt[data-label="C2"]').click()`);
    await page.eval(`${sendBtn}.click()`);
    const sent = (await page.eval('sent')) as any[];
    assert.equal(sent[0].answers.length, 8);
    assert.deepEqual(sent[0].answers[1], { selected: ['B2', 'C2'], other: '' });
  });

test('the progress line sits centred on the footer row, level with the buttons', { skip }, async () => {
  const page = await open();
  const mid = (sel: string) => page.eval<number>(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return r.top + r.height / 2; })()`);
  const send = await mid('.qcard .row > button.small:not(.add-image)');
  assert.ok(Math.abs((await mid('.qcard .progress')) - send) <= 1.5, 'label centre level with Send');
});

test('a recommended option nobody picked is not styled as picked', { skip }, async () => {
  const page = await open();
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.qcard .opt.picked')].length`), 0);
  // Picked and merely suggested differ in fill and border.
  const style = (sel: string) => page.eval(`(() => { const s = getComputedStyle(document.querySelector(${JSON.stringify(sel)})); return s.backgroundColor + '|' + s.borderColor; })()`);
  const suggested = await style('.qcard [data-q="0"] .opt[data-label="A1"]');
  await page.eval(`document.querySelector('.qcard [data-q="0"] .opt[data-label="B1"]').click(); document.querySelector('.qcard [data-q="0"] .opt[data-label="A1"]').click()`);
  const picked = await style('.qcard [data-q="0"] .opt[data-label="A1"]');
  assert.notEqual(suggested, picked);
  const plain = await style('.qcard [data-q="0"] .opt[data-label="C1"]');
  assert.notEqual(suggested, plain, 'a suggestion looks different from a plain option');
  assert.notEqual(suggested.split('|')[0], picked.split('|')[0], 'not the picked fill');
});

// The chat redrawn (leave it and come back): the kept picks cover all 8 questions, and the replayed question_more must not add blanks.
test('a merged card redrawn after it grew can still be sent (C1)', { skip }, async () => {
  const page = await open();
  // Past the kept chats (12), the next visit draws it again from its events.
  for (let n = 20; n < 36; n++) {
    await page.eval(`location.hash = '#/p/1/t/${n}'`);
    await waitFor(page, 'the other chat', `document.getElementById('ticket-head')?.textContent.includes('Minion ${n}')`);
  }
  await page.eval(`location.hash = '#/p/1/t/7'`);
  await waitFor(page, 'the card again', `document.querySelectorAll('.qcard .q').length === 8`);
  for (let n = 1; n <= 8; n++) await page.eval(`document.querySelector('.qcard [data-q="${n - 1}"] .opt[data-label="B${n}"]').click()`);
  assert.equal(await page.eval(`document.querySelector('.qcard .progress').textContent`), 'All answered');
  assert.equal(await page.eval(`${sendBtn}.disabled`), false);
});

// C4: picks on a card nobody has sent hold an automatic reload, even once the chat that drew them is gone.
test('picks not yet sent hold a reload, drawn or not (C4)', { skip }, async () => {
  const page = await open();
  const held = () => page.eval<boolean>(`import('/cards.js').then((m) => m.unsentCardWork())`);
  assert.equal(await held(), false, 'nothing picked');
  await page.eval(`document.querySelector('.qcard [data-q="0"] .opt[data-label="B1"]').click()`);
  assert.equal(await held(), true);
  for (let n = 20; n < 36; n++) {
    await page.eval(`location.hash = '#/p/1/t/${n}'`);
    await waitFor(page, 'the other chat', `document.getElementById('ticket-head')?.textContent.includes('Minion ${n}')`);
  }
  assert.equal(await held(), true, 'the card is no longer on the page');
});

test('a start card answered in words lets go of its picture, so it no longer holds a reload (#2940)', { skip }, async () => {
  const page = await open();
  await page.eval(`(async () => {
    window.answers = true;
    window.cards = await import('/cards.js');
    window.card = cards.questionCard(7, { id: 'start', startCost: true, questions: [{ question: 'Start it?', options: [{ label: 'Start' }, { label: 'Not now' }] }] });
    document.body.append(card);
    const c = document.createElement('canvas');
    c.width = c.height = 40;
    const data = new DataTransfer();
    data.items.add(new File([await new Promise((r) => c.toBlob(r))], 'a.png', { type: 'image/png' }));
    const box = card.querySelector('.other');
    box.focus();
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  })()`);
  await waitFor(page, 'the picture on the card', `card.querySelector('.attachments img')`);
  await page.eval(`(() => { const box = card.querySelector('.other'); box.value = 'what does this cost?'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await waitFor(page, 'a Send that can go', `(window.go = [...card.querySelectorAll('button')].filter((b) => /send|ask/i.test(b.textContent)).at(-1)) && !go.disabled`);
  await page.eval('go.click()');
  await waitFor(page, 'the answer taken', `sent.length === 1 && card.querySelector('.other').value === ''`);
  assert.equal(await page.eval<number>('sent[0].images.length'), 1, 'the picture went with the words');
  assert.equal(await page.eval<number>(`card.querySelectorAll('.attachments > *').length`), 0, 'the picture is still on the card');
  assert.equal(await page.eval<boolean>('cards.unsentCardWork()'), false, 'the card still holds the reload');
});

test('an answer slower than the page waits stays shut and says so, then opens again with the reason if it fails (#3187)', { skip }, async () => {
  const page = await open();
  await page.eval(`(async () => {
    window.asks = [];
    const limit = AbortSignal.timeout;
    window.slow = (opts) => new Promise((ok, no) => {
      opts.signal.addEventListener('abort', () => no(opts.signal.reason));
      asks.push({ sendId: JSON.parse(opts.body).sendId, end: (status, body) => ok(new Response(JSON.stringify(body), { status })) });
    });
    // The page's clock on an answer, run out by hand.
    AbortSignal.timeout = (ms) => {
      if (ms < 30_000 || ms >= 31_000) return limit.call(AbortSignal, ms);
      const c = new AbortController();
      window.timeUp = () => c.abort();
      return c.signal;
    };
    const cards = await import('/cards.js');
    window.put = (id) => {
      window.card = cards.questionCard(7, { id, questions: [{ question: 'Start it?', options: [{ label: 'Start' }, { label: 'Not now' }] }] });
      document.body.append(card);
      card.querySelector('.opt[data-label="Start"]').click();
      [...card.querySelectorAll('.row button')].find((b) => /^Send/.test(b.textContent)).click();
    };
    put('slow');
  })()`);
  const shut = `card.classList.contains('answered') && card.querySelector('.opt').disabled`;
  const toasts = `document.querySelectorAll('.cui-toast').length`;
  for (let n = 1; n <= 2; n++) {
    await waitFor(page, `send ${n}`, `asks.length === ${n}`);
    await page.eval('timeUp()');
    await waitFor(page, 'the card saying so', `asks.length === ${n + 1} && card.textContent.includes('Your answer is still going through')`);
    assert.equal(await page.eval(shut), true, 'not open for picking');
    assert.equal(await page.eval(toasts), 0, 'no error and no Retry');
    assert.equal(await page.eval(`card.querySelector('.other').hidden && card.querySelector('.dismiss').hidden`), true, 'nothing left to press or type in');
  }
  assert.equal(await page.eval('new Set(asks.map((a) => a.sendId)).size'), 1, 'each is the same answer');
  await page.eval(`asks.at(-1).end(500, { error: 'the disk is full' })`);
  await waitFor(page, 'the reason', `document.querySelector('.cui-toast')?.textContent.includes('the disk is full')`);
  assert.equal(await page.eval(shut), false, 'open again');
  assert.equal(await page.eval(`card.querySelector('.other').hidden`), false, 'its box is back');
  assert.equal(await page.eval(`card.querySelector('.opt.picked')?.dataset.label`), 'Start', 'with the pick kept');
  // The Retry goes through this time.
  await page.eval(`[...document.querySelectorAll('.cui-toast button')].find((b) => b.textContent === 'Retry').click()`);
  await waitFor(page, 'the retry', 'asks.length === 4');
  await page.eval(`asks.at(-1).end(202, { id: 7, project_id: 1, kind: 'ticket', number: 7, title: 'Minion 7', status: 'idle', updated_at: 0, created_at: 0 })`);
  await waitFor(page, 'the retry done', `card.textContent.includes('Answered by')`);
  assert.equal(await page.eval(shut), true);
  // With no reply at all for 10 minutes it may never have arrived, so the card opens again.
  await page.eval(`asks.length = 0, put('dead')`);
  for (const [n, minutes] of [9, 2].entries()) {
    await waitFor(page, `try ${n + 1}`, `asks.length === ${n + 1}`);
    assert.equal(await page.eval(shut), true);
    await page.eval(`(() => { const now = Date.now() + ${minutes} * 60_000; Date.now = () => now; timeUp(); })()`);
  }
  await waitFor(page, 'the card open again', `!card.classList.contains('answered')`);
  assert.equal(await page.eval('asks.length'), 2);
});
