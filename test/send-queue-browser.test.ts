// The message box's Send never locks (#392, Cara 2026-11-08: "assume things will work instantly, but recover
// later if there was an issue"), in a real browser (headless Chromium, test/browser.ts) against the real server.
// The page's fetch holds each POST to /messages until the test lets it go or fails it (window.held), so the
// order and overlap of sends is seen, not timed.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { eventsPath } from '../src/events-db.ts';
import { sendIdOf, sendOnce } from '../src/send-ids.ts';
import { bootServer, until, type Booted } from './helpers.ts';
import { chromium, launch, waitFor, type Browser, type Page } from './browser.ts';
import { holds } from './holds.ts';

test("a sendId is sent once per chat; a repeat shares the first one's outcome; a failed one is forgotten", async () => {
  assert.equal(sendIdOf(''), undefined);
  assert.equal(sendIdOf(7), undefined);
  assert.equal(sendIdOf('x'.repeat(101)), undefined);
  const sent: string[] = [];
  const ok = (what: string) => async () => void sent.push(what);
  await sendOnce(1, undefined, ok('untagged'));
  await sendOnce(1, undefined, ok('untagged'));
  await sendOnce(1, 'a', ok('a'), 1000);
  await sendOnce(1, 'a', ok('a again'), 2000);
  await sendOnce(2, 'a', ok('a in chat 2'), 2000);
  assert.deepEqual(sent, ['untagged', 'untagged', 'a', 'a in chat 2']);

  // A retry while the first is still running waits for it, and fails with it, so it never says "sent" for a lost one.
  let fail!: (err: Error) => void;
  const first = sendOnce(1, 'b', () => new Promise((_, no) => (fail = no)), 3000);
  const retry = sendOnce(1, 'b', ok('b retry'), 3000);
  fail(new Error('disk full'));
  await assert.rejects(first, /disk full/);
  await assert.rejects(retry, /disk full/);
  await sendOnce(1, 'b', ok('b'), 4000);
  assert.deepEqual(sent.slice(-1), ['b'], 'forgotten after failing, so the next retry goes');
  await sendOnce(1, 'a', ok('a after ten minutes'), 1000 + 10 * 60_000);
  assert.deepEqual(sent.slice(-1), ['a after ten minutes'], 'old ones are forgotten');
});

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';
const shots = process.env.SEND_QUEUE_SHOTS; // a folder: write desktop and phone screenshots there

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

/** A minion whose first turn (CLAUDE_BIN is /bin/false) has ended, so its chat is quiet. */
async function minion(title: string) {
  const t = (await srv.call(`/api/projects/${projectId}/tickets`, { title, message: 'hi' })).data;
  await until('the first turn to end', async () => (await srv.call(`/api/tickets/${t.id}`)).data.ticket.status !== 'running');
  return t;
}

const texts = async (id: number, from: Pick<typeof srv, 'call'> = srv) => (await from.call(`/api/tickets/${id}/events?after=0`)).data.filter((e: { kind: string }) => e.kind === 'user_message').map((e: { data: string }) => JSON.parse(e.data).text);

test("a retry of a message the server already took doesn't send it twice", async () => {
  const t = await minion('Dedupe');
  for (let i = 0; i < 2; i++) assert.equal((await srv.call(`/api/tickets/${t.id}/messages`, { text: 'once', sendId: 'abc' })).status, 202);
  await srv.call(`/api/tickets/${t.id}/messages`, { text: 'twice' });
  await srv.call(`/api/tickets/${t.id}/messages`, { text: 'twice' });
  assert.deepEqual(await texts(t.id), ['hi', 'once', 'twice', 'twice'], 'untagged messages are never deduped');
});

test('a retry after a restart, which forgets the first send, finds it in the chat and does not send it twice (#3084)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'resend-'));
  let own = await bootServer({ root });
  t.after(async () => {
    await own.stop();
    rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
  });
  const p = (await own.call('/api/projects', { name: 'P' })).data.id;
  const { id } = (await own.call(`/api/projects/${p}/tickets`, { title: 'T', message: 'hi' })).data;
  const send = (text: string, sendId: string, again?: boolean) => own.call(`/api/tickets/${id}/messages`, { text, sendId, ...(again ? { again } : {}) });
  assert.equal((await send('kept', 'lost-reply')).status, 202);
  await own.stop({ keepTurns: true });
  own = await bootServer({ root });
  assert.equal((await send('kept', 'lost-reply', true)).status, 202);
  assert.equal((await send('never came', 'fresh', true)).status, 202);
  const all = (await own.call(`/api/tickets/${id}/events?after=0`)).data.filter((e: { kind: string }) => e.kind === 'user_message').map((e: { data: string }) => JSON.parse(e.data).text);
  assert.deepEqual(all, ['hi', 'kept', 'never came']);
  // Words typed on a card the server acts on itself go the same way.
  const db = new DatabaseSync(eventsPath(join(own.data, 'coordinator.db'))!, { timeout: 30_000 });
  const card = { id: 'qstart', startCost: true, questions: [{ question: 'Start it?', options: [{ label: 'Start' }, { label: 'Not now' }] }] };
  db.prepare("INSERT INTO events (id, ticket_id, kind, data, created_at) VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM events), ?, 'question', ?, ?)").run(id, JSON.stringify(card), Date.now());
  db.close();
  for (let i = 0; i < 2; i++) {
    if (i) own = await bootServer({ root });
    assert.equal((await own.call(`/api/tickets/${id}/answer`, { questionId: 'qstart', answers: [{ selected: [], other: 'Why?' }], sendId: 'card-words' })).status, 202);
    if (!i) await own.stop({ keepTurns: true });
  }
  assert.equal((await texts(id, own)).filter((x: string) => x.includes('Why?')).length, 1);
});

test('a catch-up read takes a piece at a time', async () => {
  const t = await minion('Pieces');
  for (const text of ['a', 'b', 'c']) await srv.call(`/api/tickets/${t.id}/messages`, { text });
  const all = (await srv.call(`/api/tickets/${t.id}/events?after=0`)).data.map((e: { id: number }) => e.id);
  const first = (await srv.call(`/api/tickets/${t.id}/events?after=0&limit=2`)).data.map((e: { id: number }) => e.id);
  const next = (await srv.call(`/api/tickets/${t.id}/events?after=${first[1]}&limit=2`)).data.map((e: { id: number }) => e.id);
  assert.deepEqual([...first, ...next], all.slice(0, 4));
});

const HOLD = `(() => {
  window.held = [];
  const real = window.fetch;
  window.fetch = (url, opts) => {
    if (!(opts?.method === 'POST' && /\\/messages$/.test(String(url)))) return real(url, opts);
    return new Promise((ok, no) => (opts.signal?.addEventListener('abort', () => no(opts.signal.reason)), held.push({ body: JSON.parse(opts.body), go: () => real(url, { ...opts, signal: undefined }).then(ok, no),
      // No connection (a send then waits for one, #1144), or the server saying no.
      fail: () => no(new TypeError('Failed to fetch')),
      refuse: () => ok(new Response(JSON.stringify({ error: 'refused' }), { status: 500 })),
      // The server takes it but the reply is lost: the failure lands first, the server's copy after.
      lose: () => { no(new TypeError('Failed to fetch')); real(url, opts); } })));
  };
})()`;

async function open(width: number, t: { id: number; number: number }) {
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width, height: 800 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/t/${t.number}` });
  await waitFor(page, 'the chat', '!!document.querySelector(".composer textarea") && !!document.querySelector("#log .msg.user")');
  await page.eval(HOLD);
  return page;
}

const type = (page: Page, text: string) =>
  page.eval(`(() => {
  const box = document.querySelector('.composer textarea');
  box.value = ${JSON.stringify(text)};
  box.dispatchEvent(new Event('input'));
  document.querySelector('.composer').requestSubmit();
  // As a person sees it: after this task, before the next tap.
  return new Promise((r) => setTimeout(() => r(document.querySelector('.composer button[type=submit]').disabled)));
})()`);
const bubble = (text: string) => `[...document.querySelectorAll('#log .msg.user')].find((m) => [...m.children].slice(1).map((c) => c.textContent).join('').trim() === ${JSON.stringify(text)})`;

async function shoot(page: Page, name: string) {
  if (!shots) return;
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shots, name), Buffer.from(data, 'base64'));
}

for (const [width, label] of [
  [1280, 'desktop'],
  [390, 'phone'],
] as const) {
  test(`three quick sends at ${label} width go in order, one failing, and Send never locks (#392)`, { skip }, async () => {
    const t = await minion(`Queue ${label}`);
    const page = await open(width, t);
    // Send stays live through all three, and only the first is on its way: the rest wait their turn.
    for (const text of ['one', 'two', 'three']) assert.equal(await type(page, text), false, `Send is live after "${text}"`);
    await waitFor(page, 'the first send', 'held.length === 1');
    assert.equal(await page.eval('held.length'), 1, 'one at a time');
    assert.equal(await page.eval('document.querySelectorAll("#log .msg.user.pending").length'), 3, 'all three show at once');
    await shoot(page, `${label}-sending.png`);

    await page.eval('held[0].go()');
    await waitFor(page, 'the second send', 'held.length === 2');
    await page.eval('held[1].refuse()');
    // The refused one stays in the chat, not sent, its text kept; the third still goes.
    await waitFor(page, '"two" marked not sent', `${bubble('two')}?.classList.contains('not-sent')`);
    await waitFor(page, 'the third send', 'held.length === 3');
    await page.eval('held[2].go()');
    await until('the server to have one and three', async () => (await texts(t.id)).length === 3);
    assert.deepEqual(await texts(t.id), ['hi', 'one', 'three']);
    await waitFor(page, "the server's copies swapped in", 'document.querySelectorAll("#log .msg.user.pending").length === 0');
    assert.equal(await page.eval('document.querySelectorAll("#log .msg.user.not-sent").length'), 1);
    assert.equal(await page.eval(`${bubble('three')}.compareDocumentPosition(${bubble('two')}) === Node.DOCUMENT_POSITION_FOLLOWING`), true, 'the unsent one stays below what the server has');
    await shoot(page, `${label}-not-sent.png`);

    // Retry sends it again with the same sendId, so a reply lost on the way can't make it twice.
    await page.eval(`${bubble('two')}.querySelector('[aria-label="Send it again"]').click()`);
    await waitFor(page, 'the retry', 'held.length === 4');
    assert.equal(await page.eval('held[3].body.sendId === held[1].body.sendId && held[3].body.text'), 'two');
    await page.eval('held[3].go()');
    await until('the retry to land', async () => (await texts(t.id)).length === 4);
    assert.deepEqual(await texts(t.id), ['hi', 'one', 'three', 'two']);
    await waitFor(page, 'no message left pending or unsent', 'document.querySelectorAll("#log .msg.user.pending, #log .msg.user.not-sent").length === 0');

    // ✎ on a failed one takes it back into the box, ahead of anything typed since.
    await type(page, 'four');
    await waitFor(page, 'the fourth send', 'held.length === 5');
    await page.eval('held[4].refuse()');
    await waitFor(page, '"four" marked not sent', `${bubble('four')}?.classList.contains('not-sent')`);
    await page.eval(`(() => { const b = document.querySelector('.composer textarea'); b.value = 'draft'; b.dispatchEvent(new Event('input')); })()`);
    await page.eval(`${bubble('four')}.querySelector('[aria-label="Take back to edit"]').click()`);
    assert.equal(await page.eval('document.querySelector(".composer textarea").value'), 'four\ndraft');
    assert.equal(await page.eval(`!${bubble('four')}`), true, 'its bubble is gone');
    assert.deepEqual(await texts(t.id), ['hi', 'one', 'three', 'two']);
  });
}

test('a chat whose history holds your own sent message opens after a reload', { skip }, async () => {
  // The replay finds no bubble on its way for it; that once threw "reading 'remove'" and blanked the app.
  const t = await minion('Reload');
  await srv.call(`/api/tickets/${t.id}/messages`, { text: 'mine', sendId: 'reload-1' });
  await until('the turn to end', async () => (await srv.call(`/api/tickets/${t.id}`)).data.ticket.status !== 'running');
  const page = await open(1280, t);
  await waitFor(page, 'its message', `!!${bubble('mine')}`);
});

const sending = `import(new URL('core.js', location.href)).then((m) => m.sending)`;
const waitingTag = (text: string) => `${bubble(text)}?.querySelector('.waiting-tag')?.firstChild.textContent`;

test('a message the server took after its send was cut off is marked sent, and its wait then sends no copy', { skip }, async () => {
  const t = await minion('Lost reply');
  const page = await open(1280, t);
  await type(page, 'lost');
  await waitFor(page, 'the send', 'held.length === 1');
  await page.eval('held[0].lose()');
  await until('the server to have it', async () => (await texts(t.id)).length === 2);
  await waitFor(page, "the server's copy swapped in", 'document.querySelectorAll("#log .msg.user.pending, #log .msg.user.not-sent").length === 0');
  assert.equal(await page.eval(sending), 0, 'nothing left sending, so the page can reload when idle');
  // The device comes back online: the wait ends with nothing to send again.
  await page.eval(`dispatchEvent(new Event('online'))`);
  await holds('nothing is sent again and no failure shows', async () => (await page.eval('held.length')) === 1 && !(await page.eval('!!document.querySelector(".cui-toast")')), { ms: 300 });
  assert.equal(await page.eval('held.length'), 1, 'not sent again');
  assert.equal(await page.eval('!!document.querySelector(".cui-toast")'), false, 'no failure to report');
  assert.equal(await page.eval('document.querySelectorAll("#log .msg.user.pending, #log .msg.user.not-sent").length'), 0, 'no second bubble');
  assert.equal(await page.eval(`[...document.querySelectorAll('#log .msg.user')].filter((m) => m.textContent.includes('lost')).length`), 1);
  assert.equal(await page.eval(sending), 0);
  assert.deepEqual(await texts(t.id), ['hi', 'lost']);
});

for (const [width, label] of [
  [1440, 'desktop'],
  [390, 'phone'],
] as const) {
  test(`at ${label} width, messages sent with no connection wait to send, in order, and go once it's back (#1144)`, { skip }, async () => {
    const t = await minion(`Offline ${label}`);
    const page = await open(width, t);
    await type(page, 'first');
    await type(page, 'second');
    await waitFor(page, 'the first send', 'held.length === 1');
    await page.eval('held[0].fail()');
    await waitFor(page, '"first" waiting', `${waitingTag('first')} === 'waiting to send'`);
    assert.equal(await page.eval(`${bubble('first')}.classList.contains('not-sent')`), false, 'not marked as failed');
    assert.equal(await page.eval('!!document.querySelector(".cui-toast")'), false, 'no failure toast');
    assert.equal(await page.eval('held.length'), 1, '"second" waits behind it');
    assert.equal(await page.eval(sending), 2, 'a reload now would lose them, so the page stays');
    assert.equal(await page.eval(`(() => { const t = document.querySelector('.typing'); return !!t && !t.hidden && t.textContent.includes('thinking'); })()`), false, 'nothing says it is thinking');
    await shoot(page, `${label}-waiting.png`);
    // Back online: it goes again with the same sendId, then the second.
    await page.eval(`dispatchEvent(new Event('online'))`);
    await waitFor(page, 'the second try', 'held.length === 2');
    assert.equal(await page.eval('held[1].body.sendId === held[0].body.sendId && held[1].body.text'), 'first');
    assert.equal(await page.eval(`${waitingTag('first')} ?? null`), null, 'no longer waiting');
    await page.eval('held[1].go()');
    await waitFor(page, 'the second message', 'held.length === 3');
    await page.eval('held[2].go()');
    await until('the server to have both', async () => (await texts(t.id)).length === 3);
    assert.deepEqual(await texts(t.id), ['hi', 'first', 'second']);
    await waitFor(page, 'nothing pending', 'document.querySelectorAll("#log .msg.user.pending, #log .msg.user.not-sent").length === 0');
    assert.equal(await page.eval(sending), 0);
  });
}

test('a message waiting to send can be taken back to the box, and then never goes', { skip }, async () => {
  const t = await minion('Cancel');
  const page = await open(1280, t);
  await type(page, 'never mind');
  await waitFor(page, 'the send', 'held.length === 1');
  await page.eval('held[0].fail()');
  await waitFor(page, 'it waiting', `${waitingTag('never mind')} === 'waiting to send'`);
  await page.eval(`${bubble('never mind')}.querySelector('[aria-label="Take back to edit"]').click()`);
  assert.equal(await page.eval('document.querySelector(".composer textarea").value'), 'never mind');
  assert.equal(await page.eval(`!${bubble('never mind')}`), true, 'its bubble is gone');
  await page.eval(`dispatchEvent(new Event('online'))`);
  await holds('nothing is sent again', async () => (await page.eval('held.length')) === 1, { ms: 300 });
  assert.equal(await page.eval('held.length'), 1, 'not sent again');
  assert.equal(await page.eval(sending), 0);
  assert.equal(await page.eval('!!document.querySelector(".cui-toast")'), false, 'no failure toast');
  assert.deepEqual(await texts(t.id), ['hi']);
});

test('a send that hangs shows as not sent with a retry, lets the next one go, and the retry posts it once', { skip }, async () => {
  const t = await minion('Hangs');
  const page = await open(1280, t);
  // The page's clock on the first send only, run out by hand.
  await page.eval(`(() => {
    const up = new AbortController(), limit = AbortSignal.timeout;
    window.timeUp = () => { AbortSignal.timeout = limit; up.abort(); };
    AbortSignal.timeout = (ms) => (ms >= 20_000 && ms < 21_000 ? up.signal : limit.call(AbortSignal, ms));
  })()`);
  await type(page, 'stuck');
  await type(page, 'behind');
  await waitFor(page, 'the first on its way', 'held.length === 1');
  await page.eval('timeUp()');
  await waitFor(page, 'not sent, with its retry, and the next one on its way', `!!${bubble('stuck')} && !!document.querySelector('.msg.not-sent [aria-label="Send it again"]') && held.length === 2`);
  await page.eval('held[1].go(), held[0].go()'); // the first one did reach the server, late
  await until('the late one', async () => (await texts(t.id)).includes('stuck'));
  await page.eval(`document.querySelector('.msg.not-sent [aria-label="Send it again"]')?.click()`);
  await waitFor(page, 'nothing left unsent', `!document.querySelector('.msg.not-sent, .msg.pending')`);
  assert.deepEqual((await texts(t.id)).sort(), ['behind', 'hi', 'stuck']);
});

test('a send whose reply hangs after the server took it says nothing went wrong', { skip }, async () => {
  const t = await minion('Took it');
  const page = await open(1280, t);
  await page.eval(`(() => {
    const up = new AbortController(), limit = AbortSignal.timeout;
    window.timeUp = () => up.abort();
    AbortSignal.timeout = (ms) => (ms >= 20_000 && ms < 21_000 ? up.signal : limit.call(AbortSignal, ms));
  })()`);
  await type(page, 'landed');
  await waitFor(page, 'it on its way', 'held.length === 1');
  await srv.call(`/api/tickets/${t.id}/messages`, { text: 'landed', sendId: await page.eval('held[0].body.sendId') });
  await waitFor(page, "the server's copy", `!!${bubble('landed')} && !document.querySelector('.msg.pending')`);
  await page.eval('timeUp()');
  assert.equal(await page.eval(`new Promise((r) => setTimeout(() => r(document.querySelectorAll('.cui-toast, .msg.not-sent').length), 300))`), 0); // timing-ok: a toast would be up by then
});
