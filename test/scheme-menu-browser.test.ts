// The Scheme menu and choosing where a point goes (#3242; Cara, 2027-01-01: "I should be able to hide/sleep a scheme from
// there, or send a "point at this" to either the current minion, taskmaster, or citadels taskmaster"). Headless Chromium,
// real server, in a scheme other than Citadel (id 2, HOME_SCHEME).
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { bootServer, until, type Booted } from './helpers.ts';
import { chromium, launch, waitFor, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';

let srv: Booted;
let browser: Browser;
let other = 0;
let citadel = 0;
let minion: { id: number; number: number };

before(async () => {
  srv = await bootServer();
  other = (await srv.call('/api/projects', { name: 'Mandate' })).data.id;
  citadel = (await srv.call('/api/projects', { name: 'Citadel' })).data.id;
  assert.equal(citadel, 2, 'the Citadel scheme is id 2');
  for (const id of [citadel, other]) await srv.call(`/api/projects/${id}`); // a first open makes its Taskmaster
  minion = (await srv.call(`/api/projects/${other}/tickets`, { title: 'Point from here', message: 'hi' })).data;
  await until('the first turn to end', async () => (await srv.call(`/api/tickets/${minion.id}`)).data.ticket.status !== 'running');
  if (!skip) browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await srv?.stop();
});

// Each page holds a live stream open, and Chromium allows six connections to a host: a sixth page's requests would wait.
const pages: Page[] = [];
afterEach(async () => {
  for (const p of pages.splice(0)) await p.send('Page.navigate', { url: 'about:blank' });
});

async function open(hash: string, ready: string) {
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1280, height: 800 });
  pages.push(page);
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/${hash}` });
  await waitFor(page, 'the page', ready);
  return page;
}
const chat = () => open(`#/p/${other}/t/${minion.number}`, '!!document.querySelector(".composer textarea") && !!document.querySelector("#log .msg.user") && !!document.querySelector("#schemes-shelf .scheme-row")');

async function rightClick(page: Page, selector: string) {
  const { x, y } = await page.centre(selector);
  for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'right', clickCount: 1 });
  await waitFor(page, 'the menu', '!!document.querySelector(".cui-menu")');
}
const labels = (page: Page) => page.eval<string[]>('[...document.querySelectorAll(".cui-menu .cui-menu-label")].map((b) => b.textContent)');
const kind = (page: Page) => page.eval<string>('document.querySelector(".cui-menu .cui-menu-kind").textContent');
const pick = (page: Page, label: string) => page.eval(`[...document.querySelectorAll(".cui-menu .cui-menu-item")].find((b) => b.querySelector(".cui-menu-label").textContent === ${JSON.stringify(label)}).click()`);
const undo = (page: Page) => page.eval('document.querySelector(".cui-toast-action").click()');
const scheme = async (id: number) => (await srv.call('/api/projects')).data.find((p: { id: number }) => p.id === id);

test('a scheme row hides and pauses from its menu, each at once and undone by its toast', { skip }, async () => {
  const page = await chat();
  const row = '#schemes-shelf .scheme-row:has([data-project-name="2"]) a';
  await rightClick(page, row);
  assert.equal(await kind(page), 'Scheme');
  for (const l of ['Open its Taskmaster', 'Its settings', 'Copy link', 'Hide for me', 'Pause for everyone']) assert.ok((await labels(page)).includes(l), l);
  await pick(page, 'Hide for me');
  await waitFor(page, 'the row under Hidden', '!!document.querySelector("#schemes-shelf .hidden-schemes [data-project-name=\\"2\\"]")');
  await until('the hide to be saved', async () => (await scheme(citadel)).hidden);
  await undo(page);
  await until('the undo to be saved', async () => !(await scheme(citadel)).hidden);

  await waitFor(page, 'the row back', `!!document.querySelector('#schemes-shelf > .scheme-row [data-project-name="2"]')`);
  await rightClick(page, row);
  await pick(page, 'Pause for everyone');
  await waitFor(page, 'the paused line', '!!document.querySelector("#schemes-shelf .scheme-paused")');
  await until('the pause to be saved', async () => !!(await scheme(citadel)).paused);
  const at = await page.eval('location.hash');
  await undo(page);
  await until('the undo to be saved', async () => !(await scheme(citadel)).paused);
  await waitFor(page, 'the line to go', '!document.querySelector("#schemes-shelf .scheme-paused")');
  assert.equal(await page.eval('location.hash'), at, 'an undone pause keeps your place');
});

test('undoing a resume puts the pause and its end date back', { skip }, async () => {
  await srv.call(`/api/projects/${citadel}/pause`, { paused: true, until: '2099-01-02' }, 'PUT');
  const was = (await scheme(citadel)).paused.until;
  const page = await chat();
  await page.eval(`{ const at = ${was} - 3_600_000; Date.now = () => at; }`); // its last hour: an end is kept right up to it
  await rightClick(page, '#schemes-shelf .scheme-row:has([data-project-name="2"]) a');
  await pick(page, 'Resume for everyone');
  await until('the resume', async () => !(await scheme(citadel)).paused);
  await undo(page);
  await until('the pause again', async () => (await scheme(citadel)).paused?.until === was);
  await srv.call(`/api/projects/${citadel}/pause`, { paused: false }, 'PUT');
});

test('the name at the top of the overview opens the same menu', { skip }, async () => {
  const page = await chat();
  await rightClick(page, '[data-part="scheme-name"]');
  assert.equal(await kind(page), 'Scheme');
  assert.equal(await page.eval('document.querySelector(".cui-menu-name").textContent'), 'Mandate');
});

test("a point sent to another chat keeps your place and both chats' unsent text", { skip }, async () => {
  const page = await chat();
  const citadelTm = (await scheme(citadel)).coordinator_id;
  await page.eval(`localStorage.setItem("cc-draft:${citadelTm}", JSON.stringify("their draft")); const t = document.querySelector(".composer textarea"); t.value = "my draft"; t.dispatchEvent(new Event("input", { bubbles: true }))`);
  await rightClick(page, '#log .msg.user');
  assert.deepEqual((await labels(page)).slice(0, 5), [`Point at this · #${minion.number}`, "…for Mandate's Taskmaster", "…for Citadel's Taskmaster", 'Point and draw…', 'That was wrong']);
  const at = await page.eval('location.hash');
  await pick(page, "…for Citadel's Taskmaster");
  await waitFor(page, 'the box, its chip and the crop', '!!document.querySelector(".point-dialog .point-chip") && !!document.querySelector(".point-dialog .attachments img")');
  await page.eval('(() => { const t = document.querySelector(".point-dialog textarea"); t.value = "look at this"; t.dispatchEvent(new Event("input", { bubbles: true })); t.form.requestSubmit(); })()');
  await waitFor(page, 'the box to close', '!document.querySelector(".point-dialog")');
  let sent: { text: string; images?: unknown[] } | undefined;
  await until('the message in the Citadel Taskmaster chat', async () => {
    const events = (await srv.call(`/api/tickets/${citadelTm}/events?after=0`)).data as { kind: string; data: string }[];
    sent = events.map((e) => JSON.parse(e.data)).find((d) => d.text?.startsWith('look at this'));
    return !!sent;
  });
  assert.match(sent!.text, /📍 Pointed at: message[\s\S]*In scheme: Mandate/);
  assert.equal(sent!.images?.length, 1, 'with its picture');
  assert.equal(await page.eval('location.hash'), at);
  assert.equal(await page.eval('document.querySelector(".composer textarea").value'), 'my draft');
  assert.equal(await page.eval('!!document.querySelector(".composer .point-chip")'), false, 'nothing lands in the open chat');
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem("cc-draft:${citadelTm}"))`), 'their draft');
});

test('points that could not be sent wait whole, each its own, until opened again', { skip }, async () => {
  const page = await chat();
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: ['*/messages'] });
  const point = async () => {
    await rightClick(page, '#log .msg.user');
    await pick(page, "…for Citadel's Taskmaster");
    await waitFor(page, 'the crop', '!!document.querySelector(".point-dialog .attachments img")');
  };
  const say = (words: string) => page.eval(`(() => { const t = document.querySelector(".point-dialog textarea"); t.value = ${JSON.stringify(words)}; t.dispatchEvent(new Event("input", { bubbles: true })); t.form.requestSubmit(); })()`);
  const toast = (words: string) => waitFor(page, words, `document.querySelector(".cui-toast")?.textContent.includes(${JSON.stringify(words)})`);
  const box = () => page.eval('(() => { const d = document.querySelector(".point-dialog"); return d && [d.querySelector("textarea").value, d.querySelectorAll(".point-chip").length, d.querySelectorAll(".attachments img").length]; })()');
  await point();
  await say('words one');
  await toast('Retry');
  await point();
  await say('second');
  await toast('(and 1 more)'); // once their shared Retry has had its 8 s
  await point();
  assert.deepEqual(await box(), ['', 1, 1], 'a new point starts with nothing of theirs');
  await page.eval('document.querySelector(".point-dialog").close()');
  await waitFor(page, 'the box to go', '!document.querySelector(".point-dialog")');
  await toast('(and 1 more)');
  await page.send('Network.setBlockedURLs', { urls: [] });
  await undo(page);
  await waitFor(page, 'the box again', '!!document.querySelector(".point-dialog .attachments img")');
  assert.deepEqual(await box(), ['words one', 1, 1]);
  await page.eval('document.querySelector(".point-dialog").close()');
  await waitFor(page, 'the box to go', '!document.querySelector(".point-dialog")');
  await toast('(and 1 more)'); // closed unsent, it still waits
  await undo(page);
  await waitFor(page, 'the box again', '!!document.querySelector(".point-dialog .attachments img")');
  assert.deepEqual(await box(), ['words one', 1, 1]);
  await page.eval('document.querySelector(".point-dialog textarea").form.requestSubmit()');
  await until('the first to arrive', async () => JSON.stringify((await srv.call(`/api/tickets/${(await scheme(citadel)).coordinator_id}/events?after=0`)).data).includes('words one'));
  await toast('Sent to'); // not taken over by the one still waiting
});

test('a list fetched while a pause saves leaves it paused on the page', { skip }, async () => {
  const page = await chat();
  const stale = await page.eval<boolean>(`(async () => {
    const at = (f) => new URL(f, document.querySelector('script[type=module][src]').src).href;
    const { withSaves, savingScheme } = await import(at('inbox.js'));
    const { view } = await import(at('base.js'));
    const before = structuredClone(view.projects);
    view.projects.find((p) => p.id === 2).paused = { at: 1, by: 'me' };
    let done;
    const saving = savingScheme(2, new Promise((r) => (done = r)));
    const during = !!withSaves(before).find((p) => p.id === 2).paused;
    done();
    await saving;
    return during && !withSaves(before).find((p) => p.id === 2).paused;
  })()`);
  assert.ok(stale);
});

test('a row keeps its Open from a page a switch would stay on, wherever on the row the click lands', { skip }, async () => {
  const page = await open(`#/p/${other}/settings`, '!!document.querySelector("#schemes-shelf .scheme-row")');
  await rightClick(page, '#schemes-shelf [data-project-name="2"]');
  assert.ok((await labels(page)).includes('Open Citadel'));
});

test('choices that are the same chat show once', { skip }, async () => {
  const page = await open(`#/p/${citadel}`, '!!document.querySelector(".composer textarea") && !!document.querySelector("#log .msg.user") && !!document.querySelector("#schemes-shelf .scheme-row")');
  await rightClick(page, '[data-part="scheme-name"]');
  assert.deepEqual((await labels(page)).slice(0, 2), ['Point at this · Taskmaster', 'Point and draw…']);
});
