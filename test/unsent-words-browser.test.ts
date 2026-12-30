// What you typed isn't lost, or shown as the answer when it never went (#3142), in a real browser (headless Chromium,
// test/browser.ts) against the real server.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { agentToken, bootServer, ok, until, type Booted } from './helpers.ts';
import { chromium, launch, skipMessage, waitFor, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const shots = process.env.SHOT_DIR; // a folder: before and after pictures for the PR

let srv: Booted;
let browser: Browser;
let projectId = 0;
before(async () => {
  if (skip) return;
  srv = await bootServer();
  projectId = ok(await srv.call('/api/projects', { name: 'P' })).id;
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

async function chat(title: string, width = 1440) {
  const t = ok(await srv.call(`/api/projects/${projectId}/tickets`, { title, message: 'hi' }));
  await until('the first turn to end', async () => (await srv.call(`/api/tickets/${t.id}`)).data.ticket.status !== 'running');
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width, height: 800 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.enable');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/t/${t.number}` });
  await drawn(page);
  return { page, id: t.id as number };
}
const drawn = (page: Page) => waitFor(page, 'the chat', `!window.old && !!document.querySelector('.composer textarea') && !document.body.classList.contains('navigating') && !document.querySelector('.reconnecting')`);
async function reload(page: Page) {
  await page.eval('window.old = true');
  await page.send('Page.reload');
  await drawn(page);
}
const box = `document.querySelector('.composer textarea')`;
const send = (page: Page, text: string) => page.eval(`(() => { const b = ${box}; b.value = ${JSON.stringify(text)}; b.dispatchEvent(new Event('input', { bubbles: true })); b.form.requestSubmit(); })()`);
async function shoot(page: Page, name: string) {
  if (!shots) return;
  await waitFor(page, 'the splash lifted', `!document.querySelector('#splash')?.checkVisibility({ opacityProperty: true })`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
}
const said = async (id: number) => ((await srv.call(`/api/tickets/${id}/events?after=0`)).data as { kind: string; data: string }[]).filter((e) => e.kind === 'user_message').map((e) => JSON.parse(e.data).text);

test('messages still waiting to send are back in the box after a reload, picture and all, before what was typed since', { skip }, async () => {
  const { page, id } = await chat('Waiting');
  await page.eval(`(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 300, height: 200 });
    c.getContext('2d').fillRect(0, 0, 50, 50);
    const dt = new DataTransfer();
    dt.items.add(new File([await new Promise((r) => c.toBlob(r, 'image/png'))], 'shot.png', { type: 'image/png' }));
    ${box}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  })()`);
  const pictures = `document.querySelectorAll('.composer .attachments .thumb').length`;
  await waitFor(page, 'the picture', `${pictures} === 1`);
  await page.send('Network.setBlockedURLs', { urls: ['*/messages*'] });
  await send(page, 'first, stuck');
  await waitFor(page, 'the waiting mark', `!!document.querySelector('.unsent-tag')`);
  assert.equal(await page.eval(pictures), 0, 'the picture went with it');
  await send(page, 'second, behind it');
  await page.eval(`(() => { const b = ${box}; b.value = 'half typed'; b.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.send('Network.setBlockedURLs', { urls: [] });
  await reload(page);
  await waitFor(page, 'the picture again', `${pictures} === 1`);
  await shoot(page, 'unsent-after-reload');
  assert.equal(await page.eval(`${box}.value`), 'first, stuck\nsecond, behind it\nhalf typed');
  assert.deepEqual(await said(id), ['hi'], 'nothing went by itself');
});

test('a message the server refused is back in the box after a reload; one that went is not', { skip }, async () => {
  const { page, id } = await chat('Refused');
  await send(page, 'this one goes');
  await until('it went', async () => (await said(id)).includes('this one goes'));
  const long = 'x'.repeat(300_000); // over the server's limit
  await send(page, long);
  await waitFor(page, 'the refusal', `!!document.querySelector('.unsent-tag')`);
  // Retry it behind one that can't go: that go at it hasn't been posted either.
  await page.send('Network.setBlockedURLs', { urls: ['*/messages*'] });
  await send(page, 'stuck');
  await waitFor(page, 'the stuck one waiting', `!!document.querySelector('.waiting-tag')`);
  await page.eval(`document.querySelector('.unsent-tag:not(.waiting-tag) .take-back').click()`);
  await waitFor(page, 'the retry in line', `!document.querySelector('.not-sent')`);
  await reload(page);
  const back = await page.eval<string>(`${box}.value`);
  assert.ok(back.includes('stuck'), 'the stuck one is back');
  assert.equal(back.length, long.length + '\nstuck'.length);
});

for (const [label, width] of [
  ['desktop', 1440],
  ['phone', 390],
] as const) {
  test(`${label}: a card dismissed by someone else doesn't show your unsent pick as the answer`, { skip }, async () => {
    const { page, id } = await chat(`Dismissed ${label}`, width);
    const option = (l: string, i: number) => ({ label: l, description: `about ${l}`, ...(i ? { why_not: 'It hides what people check' } : { recommended: true }) });
    const asked = await srv.as({ token: agentToken(srv.data, id) })(`/api/tickets/${id}/questions`, { questions: [{ question: `Which one, ${label}?`, options: ['Alpha', 'Beta'].map(option) }], not_duplicate: true });
    const card = ok(asked);
    await waitFor(page, 'the card', `!!document.querySelector('#log .qcard')`);
    await page.eval(`[...document.querySelectorAll('#log .qcard .opt')][1].click()`);
    const picked = `document.querySelectorAll('#log .qcard .opt.picked').length`;
    await waitFor(page, 'the pick', `${picked} > 0`);
    ok(await srv.call(`/api/tickets/${id}/dismiss`, { cardId: card.id }));
    await waitFor(page, 'the card settled', `document.querySelector('#log .qcard').classList.contains('answered')`);
    await shoot(page, `dismissed-${label}`);
    assert.equal(await page.eval(picked), 0);
  });
}

test('phone: an option that is a long file path stays inside its card', { skip }, async () => {
  const { page, id } = await chat('Long path', 390);
  const path = `/home/${'averylongfoldername/'.repeat(3)}file.ts`;
  const options = [
    { label: path, description: `about ${path}`, recommended: true },
    { label: 'Beta', why_not: 'It hides what people check' },
  ];
  ok(await srv.as({ token: agentToken(srv.data, id) })(`/api/tickets/${id}/questions`, { questions: [{ question: 'Which path?', options }], not_duplicate: true }));
  await waitFor(page, 'the card', `!!document.querySelector('#log .qcard .opt .desc')`);
  await shoot(page, 'long-path');
  const past = `(() => {
    const opt = document.querySelector('#log .qcard .opt');
    return [...opt.querySelectorAll('.label, .desc')].filter((el) => el.scrollWidth > opt.clientWidth || el.getBoundingClientRect().right > opt.getBoundingClientRect().right).length;
  })()`;
  assert.equal(await page.eval(past), 0);
});

// A message whose reply never came: it may be on the server all the same. The page's POST is played as failing (the
// server isn't reached), and the test posts it by the same sendId where "it went" is the case.
const hang = (page: Page) => page.eval(`(() => { const real = window.fetch; window.sent = []; window.fetch = (u, o) => String(u).endsWith('/messages') ? (window.sent.push(JSON.parse(o.body)), Promise.reject(new Error('no answer'))) : real(u, o); })()`);
const note = (page: Page) => page.eval(`(() => { const real = window.fetch; window.sent = []; window.fetch = (u, o) => { if (String(u).endsWith('/messages')) window.sent.push(JSON.parse(o.body)); return real(u, o); }; })()`);
async function timedOut(title: string, words: string) {
  const { page, id } = await chat(title);
  await hang(page);
  await send(page, words);
  await waitFor(page, 'not sent', `!!document.querySelector('.unsent-tag:not(.waiting-tag)')`);
  const [first] = await page.eval<{ sendId: string }[]>('window.sent');
  await reload(page);
  return { page, id, sendId: first.sendId };
}

test('a draft of a timed-out message is sent as the same message, so it lands once', { skip }, async () => {
  const { page, id, sendId } = await timedOut('Once', 'did this go?');
  assert.equal(await page.eval(`${box}.value`), 'did this go?', 'never lost');
  await note(page);
  await send(page, 'did this go?');
  await until('it went', async () => (await said(id)).includes('did this go?'));
  const [again] = await page.eval<{ sendId: string; again?: boolean }[]>('window.sent');
  assert.deepEqual([again.sendId, again.again], [sendId, true]);
  // The first one's late arrival is the same message.
  ok(await srv.call(`/api/tickets/${id}/messages`, { text: 'did this go?', sendId, again: true }));
  assert.deepEqual(await said(id), ['hi', 'did this go?']);
});

test('once the server shows a timed-out message, its words leave the draft and the rest stays', { skip }, async () => {
  const { page, id, sendId } = await timedOut('Went', 'this one landed');
  await page.eval(`(() => { const b = ${box}; b.value += '\\nand more'; b.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  ok(await srv.call(`/api/tickets/${id}/messages`, { text: 'this one landed', sendId }));
  await waitFor(page, 'the words gone', `${box}.value === 'and more'`);
  await reload(page);
  assert.equal(await page.eval(`${box}.value`), 'and more');
});

const paste = (page: Page) =>
  page.eval(`(async () => {
  const c = Object.assign(document.createElement('canvas'), { width: 300, height: 200 });
  c.getContext('2d').fillRect(0, 0, 50, 50);
  const dt = new DataTransfer();
  dt.items.add(new File([await new Promise((r) => c.toBlob(r, 'image/png'))], 'shot.png', { type: 'image/png' }));
  ${box}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
})()`);
const thumbs = `document.querySelectorAll('.composer .attachments .thumb').length`;

test('a picture added since goes as a new message, not dropped as the timed-out one', { skip }, async () => {
  const { page } = await timedOut('Added', 'see this');
  await paste(page);
  await waitFor(page, 'the picture', `${thumbs} === 1`);
  await note(page);
  await send(page, 'see this');
  await waitFor(page, 'the send', 'window.sent.length === 1');
  const [sent] = await page.eval<{ again?: boolean }[]>('window.sent');
  assert.equal(sent.again, undefined);
});

test('once the server shows a timed-out message, its picture leaves the box too', { skip }, async () => {
  const { page, id } = await chat('Picture went');
  await hang(page);
  await paste(page);
  await waitFor(page, 'the picture', `${thumbs} === 1`);
  await send(page, 'with a picture');
  await waitFor(page, 'not sent', `!!document.querySelector('.unsent-tag:not(.waiting-tag)')`);
  const [first] = await page.eval<object[]>('window.sent');
  // It lands while the page is away, so the chat shows it as it draws, before the saved picture is back.
  const url = await page.eval<string>('location.href');
  await page.send('Page.navigate', { url: 'data:text/html,<p>away</p>' });
  await waitFor(page, 'away', `location.protocol === 'data:'`);
  ok(await srv.call(`/api/tickets/${id}/messages`, first));
  // A slow disk: the saved picture comes back well after the chat has drawn.
  await page.send('Page.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => { const open = indexedDB.open.bind(indexedDB); indexedDB.open = (...a) => { const real = open(...a); const slow = {};
      real.onupgradeneeded = (e) => { slow.result = real.result; slow.onupgradeneeded?.(e); };
      real.onerror = () => { slow.error = real.error; slow.onerror?.(); };
      real.onsuccess = () => setTimeout(() => { slow.result = real.result; slow.onsuccess?.(); setTimeout(() => (window.slowDone = true), 200); }, 1500);
      return slow; }; })()`,
  });
  await page.send('Page.navigate', { url });
  await drawn(page);
  await waitFor(page, 'the words gone', `${box}.value === ''`);
  await waitFor(page, 'the slow load done', 'window.slowDone');
  assert.equal(await page.eval(thumbs), 0);
  await reload(page);
  await waitFor(page, 'the slow load done again', 'window.slowDone');
  assert.equal(await page.eval(thumbs), 0, 'and it stays gone');
});

const retry = `document.querySelector('.unsent-tag [aria-label="Send it again"]').click()`;
const sendIds = (page: Page) => page.eval<string[]>('window.sent.map((b) => b.sendId)');

test('one retried behind a send that hangs keeps its id over a reload', { skip }, async () => {
  const { page } = await chat('Queued retry');
  await hang(page);
  await send(page, 'first try');
  await waitFor(page, 'not sent', `!!document.querySelector('.unsent-tag:not(.waiting-tag)')`);
  const [id] = await sendIds(page);
  await page.eval(`(() => { window.fetch = () => new Promise(() => {}); })()`);
  await send(page, 'hangs');
  await page.eval(retry);
  await reload(page);
  await note(page);
  await send(page, 'first try');
  await waitFor(page, 'the send', 'window.sent.length === 1');
  assert.deepEqual(await sendIds(page), [id]);
});

test('one taken back to edit keeps its id over a reload', { skip }, async () => {
  const { page } = await chat('Taken back');
  await hang(page);
  await send(page, 'take me back');
  await waitFor(page, 'not sent', `!!document.querySelector('.unsent-tag:not(.waiting-tag)')`);
  const [id] = await sendIds(page);
  await page.eval(`document.querySelector('.unsent-tag [aria-label="Take back to edit"]').click()`);
  await reload(page);
  assert.equal(await page.eval(`${box}.value`), 'take me back');
  await note(page);
  await send(page, 'take me back');
  await waitFor(page, 'the send', 'window.sent.length === 1');
  assert.deepEqual(await sendIds(page), [id]);
});

test('a reload while the draft’s resend hangs keeps the words and the id', { skip }, async () => {
  const { page, sendId } = await timedOut('Resend hangs', 'still here');
  await page.eval(`(() => { window.sent = []; window.fetch = (u, o) => (String(u).endsWith('/messages') && window.sent.push(JSON.parse(o.body)), new Promise(() => {})); })()`);
  await send(page, 'still here');
  await waitFor(page, 'the resend', 'window.sent.length === 1');
  await reload(page);
  assert.equal(await page.eval(`${box}.value`), 'still here');
  await note(page);
  await send(page, 'still here');
  await waitFor(page, 'the send', 'window.sent.length === 1');
  assert.deepEqual(await sendIds(page), [sendId]);
});
