// Lists that grow with time are drawn a piece at a time (#3110; Cara, 2026-12-29: "I want us to be in a place where the app
// never becomes unresponsive"): the Ideas page drew every idea it had at once, 1,900 of them for a second's freeze and
// 12,800 for minutes, and Decisions the same. In a real browser (test/browser.ts) against the real server: the first 50
// rows, the next as the end comes into view, and every row still found by its search, its filter or a link to it.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { LATER_STALE_MS } from '../src/ideas.ts';
import { chromium, launch, openSignedIn, skipMessage, waitFor, type Browser, type Page } from './browser.ts';
import { bootServer, tempRoot, type Booted } from './helpers.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const MANY = 180;

let srv: Booted;
let browser: Browser;
let scheme = 0;
const tmp = tempRoot('grow-list-');

before(async () => {
  if (skip) return;
  const data = tmp.path('data');
  mkdirSync(data);
  const store = new Store(join(data, 'coordinator.db'));
  scheme = store.createProject('Busy', null).id;
  // Ideas: card 0 is the oldest. Every third was put off, most of those over two weeks ago.
  const insert = store.db.prepare("INSERT INTO ideas (project_id, page, card, collection, title, pick, pick_label, decided_by, decided_at, status, status_manual, manual_by, manual_at, created_at, updated_at) VALUES (?, '/x/ideas.html', ?, 'picks', ?, ?, ?, 'Josh', ?, ?, ?, 'Josh', ?, ?, ?)");
  const old = Date.now() - LATER_STALE_MS - 86_400_000;
  for (let i = 0; i < MANY; i++) {
    const status = i % 3 ? 'picked' : 'later';
    const at = i % 6 ? old + i : old + i + LATER_STALE_MS; // half the put-off ones only days ago
    insert.run(scheme, `C${i}`, `Idea number ${i} of many${i === 3 ? ', the zebra one' : ''}`, i % 3 ? 'go' : 'later', i % 3 ? 'Build it' : 'Later', at, status, status, at, at, old + i);
  }
  // Decisions: one ADR each; the newest reverses the oldest.
  const repo = tmp.path('repo');
  mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
  writeFileSync(join(repo, 'CLAUDE.md'), '# Busy\n');
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
  for (let i = 0; i < MANY; i++) {
    const n = String(i + 1).padStart(4, '0');
    writeFileSync(join(repo, 'docs', 'adr', `${n}-rule.md`), `# ${n}: Rule number ${i} of many\n\nDate: ${day(i)}. Minion #${i + 1}.\nCara, ${day(i)}: "Say it ${i} times"\n${i === MANY - 1 ? `\nThis reverses Cara's ${day(0)} "Say it 0 times".\n` : ''}`);
  }
  store.setProjectRepoDir(scheme, repo);
  store.db.close();
  srv = await bootServer({ root: tmp.dir });
  // The first read goes through git history, seconds on a busy box, and is kept: done here, so no page below waits on it.
  await srv.call(`/api/projects/${scheme}/decisions?limit=1`);
  browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await srv?.stop();
  await tmp.teardown();
});

const open = (view: string) => openSignedIn(browser, srv, `#/p/${scheme}/${view}`);
const drawn = (page: Page, list: string) => page.eval<number>(`document.querySelectorAll('${list} > details:not([hidden])').length`);
const type = (page: Page, words: string) => page.eval(`(() => { const s = document.querySelector('.decision-tools input'); s.value = ${JSON.stringify(words)}; s.dispatchEvent(new Event('input')); })()`);
const press = (page: Page, scope: string, words: string) => page.eval(`(() => { const b = [...document.querySelectorAll('${scope}')].find((x) => x.textContent.includes(${JSON.stringify(words)})); b.focus(); b.click(); })()`);
/** Scroll whatever box holds the page to its end. */
const toEnd = (page: Page, list: string) => page.eval(`document.querySelector('${list}').parentElement.querySelector(':scope > .show-more:last-child').scrollIntoView()`);

test('Ideas draws its first rows, more as the end comes into view, and all of them in the end', { skip }, async () => {
  const page = await open('ideas');
  await waitFor(page, 'the ideas', `document.querySelectorAll('.idea-list > details').length > 0`);
  assert.ok((await drawn(page, '.idea-list')) <= 100, 'a piece, not the whole list');
  assert.match(await page.eval<string>(`document.querySelector('.ideas-main .meta').textContent`), new RegExp(`^${MANY} ideas`), 'the count is of all of them');
  await waitFor(page, 'the button for more, and none for newer rows there are not', `[...document.querySelectorAll('.idea-list ~ .show-more, .show-more:has(~ .idea-list)')].map((b) => b.offsetHeight > 0).join() === 'false,true'`);
  for (let n = 0; n < MANY; ) {
    await toEnd(page, '.idea-list');
    await waitFor(page, `more than ${n} rows`, `document.querySelectorAll('.idea-list > details').length > ${n}`);
    n = await drawn(page, '.idea-list');
  }
  const cards = await page.eval<string[]>(`[...document.querySelectorAll('.idea-list > details')].map((d) => /Idea number (\\d+) /.exec(d.textContent)[1])`);
  assert.equal(new Set(cards).size, MANY, 'each one once');
});

test('Ideas finds a row not drawn yet by its search and its status, and a saved status moves the row', { skip }, async () => {
  const page = await open('ideas');
  await waitFor(page, 'the ideas', `document.querySelectorAll('.idea-list > details').length > 0`);
  await type(page, 'zebra');
  await waitFor(page, 'the one match', `document.querySelectorAll('.idea-list > details:not([hidden])').length === 1 && /^1 of ${MANY}/.test(document.querySelector('.ideas-main .meta').textContent)`);
  assert.match(await page.eval<string>(`document.querySelector('.idea-list > details').textContent`), /Idea number 3 of many/);
  assert.equal(await page.eval(`document.querySelectorAll('.idea-pinned > details').length`), 1, 'put off over two weeks ago, so it waits at the top too');
  await type(page, '');
  await waitFor(page, 'all again', `new RegExp('^${MANY} ideas').test(document.querySelector('.ideas-main .meta').textContent)`);
  await press(page, '.ideas-main .range-pick button', `Later ${MANY / 3}`);
  await waitFor(page, 'the Later ones', `new RegExp('^${MANY / 3} of ${MANY}').test(document.querySelector('.ideas-main .meta').textContent)`);
  assert.equal(await page.eval(`document.activeElement.textContent`), `Later ${MANY / 3}`, 'the filter pressed keeps the focus');
  const first = await page.eval<string>(`(() => { const s = document.querySelector('.idea-list > details select'); s.value = 'skipped'; const card = s.getAttribute('aria-label'); s.dispatchEvent(new Event('change')); return card; })()`);
  await waitFor(page, 'the saved row to leave the Later list', `!document.querySelector('.idea-list select[aria-label="${first}"]') && !document.querySelector('.idea-pinned select[aria-label="${first}"]')`);
  await waitFor(page, 'the counts to follow', `[...document.querySelectorAll('.ideas-main .range-pick button')].some((b) => b.textContent === 'Later ${MANY / 3 - 1}')`);
});

test('saving an idea keeps the list where it was scrolled, and rows that moved meanwhile are neither skipped nor repeated', { skip }, async () => {
  const page = await open('ideas');
  await waitFor(page, 'the ideas', `document.querySelectorAll('.idea-list > details').length > 0`);
  await press(page, '.ideas-main .range-pick button', 'Picked');
  await waitFor(page, 'the picked ones', `new RegExp('^\\\\d+ of').test(document.querySelector('.ideas-main .meta').textContent) && document.querySelectorAll('.idea-list > details:not([hidden])').length > 0`);
  const drawnIds = () => page.eval<string[]>(`[...document.querySelectorAll('.idea-list > details select')].map((s) => s.getAttribute('aria-label').replace('Status of ', ''))`);
  // Someone else moves two rows already drawn out of the filter, before the next piece is read.
  const { ideas } = (await srv.call(`/api/projects/${scheme}/ideas`)).data as { ideas: { id: number; card: string; status: string }[] };
  const moved = (await drawnIds()).slice(0, 2);
  for (const card of moved) await srv.call(`/api/projects/${scheme}/ideas/${ideas.find((r) => r.card === card)!.id}`, { status: 'built' });
  const want = ideas.filter((r) => r.status === 'picked').map((r) => r.card);
  for (let n = 0; n < want.length; ) {
    await toEnd(page, '.idea-list');
    await waitFor(page, `more than ${n} rows`, `document.querySelectorAll('.idea-list > details').length > ${n}`);
    n = (await drawnIds()).length;
  }
  assert.deepEqual((await drawnIds()).sort(), want.sort());
  // Scrolled to the end of all of them, a save of a put-off one that is not among the pinned rows keeps every row.
  await press(page, '.ideas-main .range-pick button', 'All ');
  await waitFor(page, 'all', `new RegExp('^${MANY} ideas').test(document.querySelector('.ideas-main .meta').textContent)`);
  for (let n = 0; n < MANY; ) {
    await toEnd(page, '.idea-list');
    await waitFor(page, `more than ${n} rows`, `document.querySelectorAll('.idea-list > details').length > ${n}`);
    n = await drawn(page, '.idea-list');
  }
  await page.eval(
    `(() => { const pinned = new Set([...document.querySelectorAll('.idea-pinned select')].map((s) => s.getAttribute('aria-label'))); const s = [...document.querySelectorAll('.idea-list select')].find((x) => x.value === 'later' && !pinned.has(x.getAttribute('aria-label'))); window.saved = s.getAttribute('aria-label'); s.value = 'declined'; s.dispatchEvent(new Event('change')); })()`,
  );
  await waitFor(page, 'the save', `[...document.querySelectorAll('.ideas-main .range-pick button')].some((b) => /^Declined/.test(b.textContent))`);
  assert.equal(await drawn(page, '.idea-list'), MANY);
});

test('an idea changed in the pinned rows joins the filtered list under them', { skip }, async () => {
  const page = await open('ideas');
  await waitFor(page, 'the pinned ideas', `document.querySelectorAll('.idea-pinned > details').length > 1`);
  const skipIt = () => page.eval<string>(`(() => { const s = document.querySelector('.idea-pinned select'); const card = s.getAttribute('aria-label'); s.value = 'skipped'; s.dispatchEvent(new Event('change')); return card; })()`);
  const gone = (card: string) => `!document.querySelector('.idea-pinned select[aria-label="${card}"]')`;
  await waitFor(page, 'the first to leave the pinned rows', gone(await skipIt()));
  await press(page, '.ideas-main .range-pick button', 'Skipped');
  await waitFor(page, 'the skipped ones', `/^\\d of ${MANY}/.test(document.querySelector('.ideas-main .meta').textContent)`);
  const had = await drawn(page, '.idea-list');
  const card = await skipIt();
  await waitFor(page, 'the second to move down', `${gone(card)} && !!document.querySelector('.idea-list select[aria-label="${card}"]') && document.querySelector('.ideas-main .meta').textContent.startsWith('${had + 1} of ')`);
});

test('a search that fails leaves no button that would add its later matches to the old rows', { skip }, async () => {
  const page = await open('decisions');
  await waitFor(page, 'the decisions', `document.querySelectorAll('.decision-list > details').length > 0`);
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: ['*/decisions?*'] });
  await type(page, 'rule number');
  await waitFor(page, 'the failure', `/Couldn't read the decisions/.test(document.body.textContent)`);
  assert.equal(await page.eval(`document.querySelector('.decision-list ~ .show-more').disabled`), true);
  await page.send('Network.setBlockedURLs', { urls: [] });
  await press(page, 'button', 'Retry');
  await waitFor(page, 'the matches', `new RegExp('^${MANY} of ${MANY}').test(document.querySelector('.decisions-main .meta').textContent) && !document.querySelector('.decision-list ~ .show-more').disabled`);
});

test("Decisions opens on a piece, and a reversed rule's link reaches one not drawn yet", { skip }, async () => {
  const page = await open('decisions');
  await waitFor(page, 'the decisions', `document.querySelectorAll('.decision-list > details').length > 0`);
  assert.ok((await drawn(page, '.decision-list')) <= 100, 'a piece, not the whole list');
  assert.match(await page.eval<string>(`document.querySelector('.decisions-main .meta').textContent`), new RegExp(`^${MANY} decisions · 1 reversed`));
  assert.equal(await page.eval(`document.body.textContent.includes('Rule number 1 of many')`), false, 'the oldest are not drawn');
  await page.eval(`(() => { const d = document.querySelector('.decision-list > details'); d.open = true; d.querySelector('a[href="#"]').click(); })()`);
  await waitFor(page, 'the oldest rule, open', `[...document.querySelectorAll('.decision-list > details')].some((d) => d.open && d.querySelector('summary').textContent.includes('Rule number 0 of many'))`);
  assert.ok((await drawn(page, '.decision-list')) <= 100, 'its piece alone');
  assert.match(await page.eval<string>(`document.querySelector('.decisions-main .show-more:not([hidden])').textContent`), /newer/, 'the newer ones are a press away');
});

test("a piece that doesn't arrive says so, and Retry brings it", { skip }, async () => {
  const page = await open('decisions');
  await waitFor(page, 'the decisions', `document.querySelectorAll('.decision-list > details').length > 0`);
  const before = await drawn(page, '.decision-list');
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: ['*/decisions?*'] });
  await toEnd(page, '.decision-list');
  await waitFor(page, 'the failure', `/Couldn't load more/.test(document.body.textContent)`);
  assert.equal(await drawn(page, '.decision-list'), before, 'what was there stays');
  await page.send('Network.setBlockedURLs', { urls: [] });
  await press(page, 'button', 'Retry');
  await waitFor(page, 'the next piece', `document.querySelectorAll('.decision-list > details').length > ${before}`);
});
