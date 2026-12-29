// The card of what went live from your minions, over a Taskmaster's message box (public/live-card.js, #3104): real clicks in a
// real browser on a real server, in a scheme that isn't Citadel. What counts and whose it is: test/gone-live.test.ts.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { minion, seedScheme, type SeedCtx } from '../tools/dev-seeds.ts';
import { liveSeed } from '../tools/dev-seeds-live.ts';
import { goLive } from '../tools/go-live.ts';
import { chromium, launch, waitFor, type Browser, type Page } from './browser.ts';
import { bootServer, until, type Booted } from './helpers.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';

let srv: Booted;
let browser: Browser;
let store: Store;
let c: SeedCtx;
let page: Page;
let login = '';

before(async () => {
  srv = await bootServer();
  const user = (await srv.call('/api/me')).data;
  login = user.login;
  store = new Store(join(srv.data, 'coordinator.db'));
  c = seedScheme(store, srv.data, login);
  await liveSeed.seed(c);
  if (skip) return;
  browser = await launch(bin!);
  page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1200, height: 900 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${c.project.id}` });
  await has('.live-pin');
});
after(async () => {
  await browser?.close();
  store?.db.close();
  await srv?.stop();
});

const text = async (sel: string) => String(await page.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText.replace(/\\s+/g, ' ').trim() ?? null`));
const has = (sel: string, words = '') => waitFor(page, `${sel} ${words}`, `[...document.querySelectorAll(${JSON.stringify(sel)})].some((e) => e.innerText.includes(${JSON.stringify(words)}))`);
const gone = (sel: string) => waitFor(page, `no ${sel}`, `!document.querySelector(${JSON.stringify(sel)})`);
const click = (sel: string, words = '') => page.eval(`[...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.innerText.includes(${JSON.stringify(words)})).click()`);
const minionOf = (title: string) => store.listTickets(c.project.id).find((t) => t.title === title)!;
/** What the server holds for the person's card. */
const card = async () => (await srv.call(`/api/projects/${c.project.id}/gone-live`)).data;
/** One more deployment of a minion of theirs, told to the page the way the server tells it. */
async function another(title: string, words: string) {
  const t = minion(c, title);
  store.props.set('minion', t.id, c.project.id, { assigned: login }, 'test');
  await goLive(c, [{ ago: 0, ships: [{ t, words }] }]);
  await srv.call(`/api/projects/${c.project.id}/gone-live`, { on: true }, 'PUT');
}

test('one line counts the deployments, opens to what you can see first, and Works ticks one off', { skip }, async () => {
  assert.match(await text('.live-pin'), /^6 deployments since .* 1 failed 4 to try .* Got it$/);
  assert.equal(await page.eval(`!!(document.querySelector('#chat-live').compareDocumentPosition(document.querySelector('#chat-waiting')) & 4)`), true, 'a waiting question stays closest to the box');
  await click('.live-line');
  assert.match(await text('.live-fail'), /deployment of Seeded didn't go live\. The version before it is back and works\. #\d+ was in it\./);
  assert.equal(await page.eval(`document.querySelectorAll('.live-item').length`), 5);
  assert.notEqual(await page.eval(`document.querySelectorAll('.live-day').length`), 0);
  assert.match(await text('.live-item'), /A finished workout can be edited\. Added later: Edited sets keep their notes\.|Reminders come/);
  await has('.live-more', '7 changes behind the scenes');
  await click('.live-more', 'Show all 6');
  assert.equal(await page.eval(`document.querySelectorAll('.live-item').length`), 6);

  await click('.live-item-head', 'A finished workout');
  assert.match(await text('.live-item-body'), /Open any finished workout Press Edit and change a set .* Works Something's off From #\d+/);
  assert.equal(await page.eval(`document.querySelector('.live-acts a.button').getAttribute('href')`), '/apps/seeded/#/tracker');
  await click('.live-acts button', 'Works');
  await has('.live-item.works', 'You said it works');
  await has('.live-chip', '3 to try');
  await waitFor(page, 'the tick to be saved', `fetch('/api/projects/${c.project.id}/gone-live').then((r) => r.json()).then((d) => d.items.filter((i) => i.mark?.is === 'works').length === 1)`);
});

test("Something's off sends your words to an open minion, and starts a bug minion once it has closed", { skip }, async () => {
  const say = async (item: string, words: string) => {
    await click('.live-item-head', item);
    await click('.live-acts button', "Something's off");
    await waitFor(page, 'the box to have the caret', `document.activeElement?.matches('.live-off textarea')`);
    await page.eval(`(() => { const b = document.activeElement; b.value = ${JSON.stringify(words)}; b.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert.equal(await page.eval(`document.activeElement.matches('[data-draft]')`), true, 'a reload for a new version waits for the words');
    await another(`while writing ${words}`, 'Something else.'); // a redraw under the person's hands
    await has('.live-new', 'just went live. Show');
    assert.equal(await page.eval(`document.activeElement.value`), words, 'the words and the caret stay');
    await click('.live-acts button', 'Send');
  };
  await say('The tracker fits', 'It still scrolls');
  await has('.live-item.off', `Sent to #${minionOf('Phone layout').number}`);
  const phone = minionOf('Phone layout').id;
  await until('the message in its chat', () => {
    const said = store.listEvents(phone).filter((x) => x.kind === 'user_message');
    const e = said.map((x) => JSON.parse(x.data) as { author: string; text: string }).find((d) => d.text.includes('It still scrolls'));
    return e?.author === c.who && e.text.startsWith("Something's off with a change from #");
  });

  await say('Search finds', 'No result for sqaut');
  await has('.live-item.off', 'so a new bug minion has your words: #');
  const bug = store.listTickets(c.project.id).find((t) => t.title.startsWith("Something's off: Search finds"))!;
  assert.equal(store.props.forTarget('minion', bug.id).type, 'bug');
  assert.equal((await card()).items.find((i: { title: string }) => i.title.startsWith('Search')).mark.to.number, bug.number);
});

test('Got it clears what was counted and leaves the rest; its line opens the list again, and Undo puts it back', { skip }, async () => {
  await has('.live-new', '2 more deployments just went live');
  await click('.live-got');
  await has('.live-cleared', 'You cleared 6 deployments');
  await has('.live-title', '2 deployments');
  await has('.toast, .cui-toast', 'Cleared 6 deployments');
  await waitFor(page, 'the saved line', `!document.querySelector('.live-cleared button').disabled`);
  await click('.live-cleared button', 'You cleared');
  await has('.live-past .live-item.works', 'A finished workout');
  await click('.live-past .live-item-head', 'Charts follow');
  await has('.live-past .live-acts button', "Something's off");

  await click('button', 'Undo');
  await gone('.live-cleared');
  await has('.live-title', '8 deployments');
  assert.equal((await card()).clears.length, 0);
});

test("a press the server can't save is put back, with a Retry", { skip }, async () => {
  store.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON live_clears BEGIN SELECT raise(ABORT, 'no'); END");
  await click('.live-got');
  await has('button', 'Retry');
  await has('.live-title', '8 deployments');
  assert.equal(await page.eval(`document.querySelectorAll('.live-cleared').length`), 0);
  store.db.exec('DROP TRIGGER refuse');
  await click('button', 'Retry');
  await has('.live-cleared', 'You cleared 8 deployments');
  await waitFor(page, 'it saved', `fetch('/api/projects/${c.project.id}/gone-live').then((r) => r.json()).then((d) => d.n === 0 && d.clears.length === 1)`);
  await gone('.live-pin');
  await another('After it', 'A new thing.');
  await has('.live-title', '1 deployment');

  // Open here, cleared in another tab: what comes next still shows.
  await click('.live-line');
  await has('.live-item', 'A new thing');
  await srv.call(`/api/projects/${c.project.id}/gone-live`, { got: (await card()).top }, 'PUT');
  await gone('.live-pin');
  await another('Later still', 'One more thing.');
  await has('.live-title', '1 deployment');
});

test("Members has each person's switch for the scheme", { skip }, async () => {
  await page.eval(`location.hash = '#/p/${c.project.id}/members'`);
  await waitFor(page, 'the switch', `document.querySelector('[role=switch][aria-label="What went live, in Seeded"]')?.disabled === false`);
  await page.eval(`document.querySelector('[role=switch][aria-label="What went live, in Seeded"]').click()`);
  await waitFor(page, 'it saved', `fetch('/api/projects/${c.project.id}/gone-live').then((r) => r.json()).then((d) => d.on === false)`);
  await page.eval(`location.hash = '#/p/${c.project.id}'`);
  await has('.composer');
  await waitFor(page, 'no card', `document.querySelector('#chat-live')?.hidden === true`);
});
