// ui/request.js in a real browser (headless Chromium, test/browser.ts): the frame every contraption's request page
// wears (#2461; Cara, 2026-11-29, "A shared frame every app uses"). Send and decline are promises the test settles by
// hand (window.reqs), so the busy, sent, rolled-back and ended states are each seen, not timed.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, type Browser, serveUi, skipMessage, type App } from './browser.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/ui/base.css">
<div id="here"></div>
<script type="module">
  import { requestFrame, requestList } from '/ui/request.js';
  window.REQ = { id: 'rq_1', name: 'clips', title: 'Game clips', why: 'So #1046 can find where the heavy stun bar draws',
    from: { scheme: 'Peek Auras', minion: 1046, title: 'Heavy stun bar', link: '/c/#/p/3/t/1046' }, asked: 'cara', status: 'open',
    says: 'Record 1 clip on your PC', steps: ['Equip a shield', 'Get knocked out twice'], at: new Date().toISOString() };
  window.reqs = [];
  const later = (kind) => (arg) => new Promise((ok, no) => reqs.push({ kind, arg, ok, no }));
  window.mount = (over = {}, opts = {}) => {
    const f = requestFrame({ request: { ...REQ, ...over }, onSend: later('send'), onDecline: later('decline'), ...opts });
    document.getElementById('here').replaceChildren(f.element);
    f.slot.textContent = 'the app\\'s middle';
    return (window.f = f), null;
  };
  window.list = (requests) => (document.getElementById('here').replaceChildren(requestList({ requests, app: 'Peek Auras' })), null);
  window.settle = () => new Promise((r) => setTimeout(r, 0));
  window.text = (sel) => { const e = document.querySelector(sel); return e && !e.closest('[hidden]') ? e.textContent : null; };
  window.foot = () => [...document.querySelector('.cui-request-foot').querySelectorAll('button, a')].filter((b) => !b.hidden && !b.closest('[hidden]')).map((b) => b.textContent);
  window.toastText = () => { const t = document.querySelector('.cui-toast'); return t?.matches(':popover-open') ? t.textContent : null; };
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

const open = async () => {
  const page = await browser.page(app.base);
  await page.eval('mount()');
  return page;
};

test("an open request: who asks (linked to Citadel's window), why, the line, steps, the slot and two buttons", { skip }, async () => {
  const page = await open();
  assert.equal(await page.eval(`text('.cui-request-head')`), 'Asked by #1046 Heavy stun bar · for you');
  assert.deepEqual(await page.eval(`(() => { const a = document.querySelector('a.cui-request-minion'); return [a.getAttribute('href'), a.target]; })()`), ['/c/#/p/3/t/1046', '_top']);
  assert.equal(await page.eval(`text('.cui-request-why')`), 'So #1046 can find where the heavy stun bar draws');
  assert.equal(await page.eval(`text('.cui-request-says')`), 'Record 1 clip on your PC');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.cui-request-steps li')].map((l) => l.textContent)`), ['Equip a shield', 'Get knocked out twice']);
  assert.equal(await page.eval(`text('.cui-request-slot')`), "the app's middle");
  assert.deepEqual(await page.eval('foot()'), ["Can't do it", 'SendSending…']);
  assert.equal(await page.eval(`f.state`), 'ask');
  // Not linked when the app says so, and an unclaimed "anyone" request is for anyone.
  await page.eval(`mount({ asked: 'anyone', claimed_by: null }, { linkMinion: false })`);
  assert.equal(await page.eval(`document.querySelector('a.cui-request-minion')`), null);
  assert.equal(await page.eval(`text('.cui-request-head')`), 'Asked by #1046 Heavy stun bar · for anyone');
});

test('Send is busy while the app sends, then says "Sent to #1046 · <Pacific time>" with Back to Citadel', { skip }, async () => {
  const page = await open();
  await page.eval(`document.querySelector('.cui-request-foot .cui-primary').click(), settle()`);
  assert.equal(await page.eval('f.state'), 'sending');
  assert.equal(await page.eval(`document.querySelector('.cui-request-foot .cui-primary').disabled`), true);
  await page.eval(`reqs[0].ok({ what: 'heavy-stun.peekclip · 3.1 MB', at: '2026-11-29T00:12:00Z' }), settle()`);
  assert.equal(await page.eval('f.state'), 'sent');
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), 'Sent to #1046 · Nov 28, 4:12 PM PST');
  assert.equal(await page.eval(`text('.cui-request-what')`), 'heavy-stun.peekclip · 3.1 MB');
  assert.equal(await page.eval(`text('.cui-request-slot')`), null, 'the doing part goes once sent');
  assert.equal(await page.eval(`text('.cui-request-says')`), null);
  assert.deepEqual(await page.eval('foot()'), ['Back to Citadel']);
  assert.deepEqual(await page.eval(`(() => { const a = document.querySelector('.cui-request-foot a'); return [a.getAttribute('href'), a.target]; })()`), ['/c/#/p/3/t/1046', '_top']);
});

test('a failed send puts the ask back with a Retry toast that sends again', { skip }, async () => {
  const page = await open();
  await page.eval(`document.querySelector('.cui-request-foot .cui-primary').click(), settle()`);
  await page.eval(`reqs[0].no(new Error('Citadel is restarting')), settle()`);
  assert.equal(await page.eval('f.state'), 'ask');
  assert.match((await page.eval<string>('toastText()')) ?? '', /^Couldn't send to #1046: Citadel is restarting/);
  await page.eval(`document.querySelector('.cui-toast-action').click(), settle()`);
  assert.equal(await page.eval('f.state'), 'sending');
  assert.equal(await page.eval('reqs.length'), 2);
});

test("Can't do it asks why, shows the decline at once and rolls it back if the call fails", { skip }, async () => {
  const page = await open();
  await page.eval(`document.querySelector('.cui-request-foot .cui-ghost').click(), settle()`);
  assert.equal(await page.eval('f.state'), 'declining');
  assert.equal(await page.eval(`document.activeElement.matches('.cui-request-reason .cui-input')`), true);
  assert.equal(await page.eval(`text('.cui-request-reason .cui-primary')`), 'Tell #1046');
  // An empty reason sends nothing (the form's input is required).
  await page.eval(`document.querySelector('.cui-request-reason').requestSubmit(), settle()`);
  assert.equal(await page.eval('reqs.length'), 0);
  await page.eval(`(() => { const i = document.querySelector('.cui-request-reason .cui-input'); i.value = 'No warcry on this character'; document.querySelector('.cui-request-reason').requestSubmit(); })(), settle()`);
  assert.equal(await page.eval('f.state'), 'declined', 'shown at once');
  assert.deepEqual(await page.eval(`[reqs[0].kind, reqs[0].arg]`), ['decline', 'No warcry on this character']);
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), "Told #1046 you can't");
  assert.equal(await page.eval(`text('.cui-request-what')`), 'No warcry on this character');
  await page.eval(`reqs[0].no(new Error('offline')), settle()`);
  assert.equal(await page.eval('f.state'), 'ask', 'rolled back');
  assert.match((await page.eval<string>('toastText()')) ?? '', /^Couldn't tell #1046: offline/);
  // Escape in the reason goes back to the ask.
  await page.eval(`document.querySelector('.cui-request-foot .cui-ghost').click(), settle()`);
  await page.eval(`document.querySelector('.cui-request-reason .cui-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), settle()`);
  assert.equal(await page.eval('f.state'), 'ask');
});

test('ended elsewhere: "Answered in Citadel" or "Cancelled", no doing part, and a late send result is ignored', { skip }, async () => {
  const page = await open();
  await page.eval(`document.querySelector('.cui-request-foot .cui-primary').click(), settle()`);
  await page.eval(`f.ended('answered in Citadel'), settle()`);
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), 'Answered in Citadel');
  assert.equal(await page.eval(`text('.cui-request-slot')`), null);
  await page.eval(`reqs[0].ok({}), settle()`);
  assert.equal(await page.eval('f.state'), 'answered', 'the send that finished late changes nothing');
  await page.eval(`mount({ status: 'cancelled' })`);
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), 'Cancelled');
  assert.deepEqual(await page.eval('foot()'), ['Back to Citadel']);
});

test('the list: a row per request linking to its page, and the empty state naming the app', { skip }, async () => {
  const page = await browser.page(app.base);
  await page.eval(`list([{ ...REQ, open: '/apps/peek-auras/#/requests/rq_1', progress: { line: '2 of 3 clips taken' } }])`);
  assert.equal(await page.eval(`document.querySelector('.cui-request-open').getAttribute('href')`), '/apps/peek-auras/#/requests/rq_1');
  assert.equal(await page.eval(`text('.cui-request-open .cui-request-says')`), 'Record 1 clip on your PC');
  assert.match((await page.eval<string>(`text('.cui-request-meta')`)) ?? '', /^#1046 Heavy stun bar · for you · \d+:\d\d [AP]M P[SD]T$/);
  assert.equal(await page.eval(`text('.cui-request-progress')`), '2 of 3 clips taken');
  await page.eval('list([])');
  assert.equal(await page.eval(`text('.cui-empty-text')`), 'Nothing asked of you right nowWhen a minion needs something from Peek Auras, it shows up here.');
});

test('a decline Retry pressed after the page moved on does nothing: a send under way or an end from Citadel stands', { skip }, async () => {
  const page = await open();
  await page.eval(`document.querySelector('.cui-request-foot .cui-ghost').click(), settle()`);
  await page.eval(`(() => { document.querySelector('.cui-request-reason .cui-input').value = 'No'; document.querySelector('.cui-request-reason').requestSubmit(); })(), settle()`);
  await page.eval(`reqs[0].no(new Error('offline')), settle()`);
  await page.eval(`f.ready(true), document.querySelector('.cui-request-foot .cui-primary').click(), settle()`);
  assert.equal(await page.eval('f.state'), 'sending');
  await page.eval(`document.querySelector('.cui-toast-action').click(), settle()`);
  assert.equal(await page.eval('f.state'), 'sending', 'the stale Retry left the send alone');
  assert.equal(await page.eval('reqs.length'), 2, 'and sent no decline');
  await page.eval(`reqs[1].ok({}), settle()`);
  assert.equal(await page.eval('f.state'), 'sent');
});

test('an unclaimed "anyone" request claims on open: "for you" once it\'s yours, "<name> is on it" when taken', { skip }, async () => {
  const page = await browser.page(app.base);
  await page.eval(`mount({ asked: 'anyone', claimed_by: null }, { onClaim: () => new Promise((ok, no) => reqs.push({ kind: 'claim', ok, no })) })`);
  assert.equal(await page.eval('reqs[0].kind'), 'claim', 'claimed as the page opened');
  assert.equal(await page.eval(`text('.cui-request-head')`), 'Asked by #1046 Heavy stun bar · for anyone');
  await page.eval(`reqs[0].ok(null), settle()`);
  assert.equal(await page.eval(`text('.cui-request-head')`), 'Asked by #1046 Heavy stun bar · for you');
  assert.equal(await page.eval('f.state'), 'ask');
  await page.eval(`mount({ asked: 'anyone', claimed_by: null }, { onClaim: () => new Promise((ok, no) => reqs.push({ kind: 'claim', ok, no })) })`);
  await page.eval(`reqs[1].ok('Josh'), settle()`);
  assert.equal(await page.eval('f.state'), 'taken');
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), 'Josh is on it');
  assert.equal(await page.eval(`text('.cui-request-slot')`), null);
  // Already claimed (by this person, as Citadel lists it): no claim.
  await page.eval(`mount({ asked: 'anyone', claimed_by: 'cara' }, { onClaim: () => new Promise((ok, no) => reqs.push({ kind: 'claim', ok, no })) })`);
  assert.equal(await page.eval('reqs.length'), 2);
});

test("a declined reason's URLs are links, its text stays text", { skip }, async () => {
  const page = await open();
  await page.eval(`f.ended('declined', { reason: 'See https://example.com/a?b=1. <b>not bold</b>' })`);
  assert.deepEqual(await page.eval(`(() => { const a = document.querySelector('.cui-request-what a'); return [a.getAttribute('href'), a.target, a.rel]; })()`), ['https://example.com/a?b=1', '_blank', 'noopener noreferrer']);
  assert.equal(await page.eval(`text('.cui-request-what')`), 'See https://example.com/a?b=1. <b>not bold</b>');
  assert.equal(await page.eval(`document.querySelector('.cui-request-what b')`), null);
});

test('mounted after it ended: "Answered" (not "in Citadel": the list says not who), "No longer asked" for a failed one', { skip }, async () => {
  const page = await browser.page(app.base);
  await page.eval(`mount({ status: 'answered' })`);
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), 'Answered');
  await page.eval(`f.sent({ what: 'clip', at: '2026-01-15T00:12:00Z' })`);
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), 'Sent to #1046 · Jan 14, 4:12 PM PST');
  await page.eval(`mount({ status: 'failed' })`);
  assert.equal(await page.eval(`text('.cui-request-end .cui-chip')`), 'No longer asked');
});
