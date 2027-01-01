// A "#N" in a chat drawn before the page knew minion N becomes its link once N arrives (public/refstate.js, #3243): a real
// page on a real server, in a scheme that isn't Citadel. So does one dismissed before the page loaded, which the page asks for (#3244).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { minion, seedScheme, type SeedCtx } from '../tools/dev-seeds.ts';
import { chromium, launch, skipMessage, waitFor, type Browser, type Page } from './browser.ts';
import { bootServer, type Booted } from './helpers.ts';

const bin = chromium();
const skip = !bin && skipMessage;

let srv: Booted;
let browser: Browser;
let store: Store;
let c: SeedCtx;
let page: Page;
let first = 0; // the next minion's number

before(async () => {
  if (skip) return;
  srv = await bootServer();
  const { login } = (await srv.call('/api/me')).data;
  store = new Store(join(srv.data, 'coordinator.db'));
  c = seedScheme(store, srv.data, login);
  const here = minion(c, 'The chat on screen');
  const gone = minion(c, 'Dismissed long ago', { status: 'closed' });
  first = gone.number! + 1;
  const text = `New #${first}, PR #${first}, clash #${first + 1}, PR #${first + 1}, old #${gone.number}, nobody #9999.`;
  store.addEvent(here.id, 'claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  browser = await launch(bin!);
  page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1200, height: 900 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  // The scheme's repo has a PR with the second new minion's number, which nobody owns.
  const prs = [{ projectId: c.project.id, scheme: c.project.name, repo: 'o/r', prs: {}, pulls: [first + 1], issues: [] }];
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `{ const real = window.fetch; window.fetch = (u, o) => /api\\/prs$/.test(String(u?.url ?? u)) ? Promise.resolve(Response.json(${JSON.stringify(prs)})) : real(u, o); }`,
  });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${c.project.id}/t/${here.number}` });
  await waitFor(page, 'the PR links', `document.querySelectorAll('#log .md a[href="https://github.com/o/r/pull/${first + 1}"]').length === 2`);
});
after(async () => {
  await browser?.close();
  store?.db.close();
  await srv?.stop();
});

/** Each number in the message, with where it goes ("" for plain text). */
const refs = () => page.eval<string[]>(`[...document.querySelectorAll('#log .md :is(a, span.pr-ref)')].map((e) => e.textContent + ' ' + (e.getAttribute('href') ?? ''))`);
const to = (n: number) => `#/p/${c.project.id}/t/${n}`;
const linked = (n: number) => `document.querySelector('#log .md a.thread-ref[href="${to(n)}"]')`;

test('a dismissed minion gets its link without the Dismissed list being read, in one read that list never sees', { skip }, async () => {
  await waitFor(page, 'the dismissed minion linked', linked(first - 1));
  assert.match(await page.eval<string>(`${linked(first - 1)}.title`), /Dismissed long ago/);
  // Repaints ask for nothing more: every number on screen, the ones that are no minion included, went in the one read.
  await page.eval(`import('/c/refstate.js').then((m) => { m.paintRefs(); m.paintRefs(); })`);
  const reads = await page.eval<string[]>(`performance.getEntriesByType('resource').map((e) => new URL(e.name).search).filter((q) => q.includes('closed&number='))`);
  assert.deepEqual(reads, [`?tickets=closed&number=${first},${first + 1},${first - 1},9999`]);
  assert.equal(await page.eval<number>(`import('/c/closedlist.js').then((m) => m.loadedClosed().length)`), 0);
});

test('a minion that arrives after the message was drawn gets its link; PR mentions and unknown numbers keep theirs', { skip }, async () => {
  const pr = `https://github.com/o/r/pull/${first + 1}`;
  const old = first - 1;
  assert.deepEqual(await refs(), [`#${first} `, `PR #${first} `, `#${first + 1} ${pr}`, `PR #${first + 1} ${pr}`, `#${old} ${to(old)}`, '#9999 ']);

  for (const title of ['Late one', 'Late two']) await srv.call(`/api/projects/${c.project.id}/tickets`, { title, message: 'hi' });
  await waitFor(page, 'the new minions linked', `${linked(first)} && ${linked(first + 1)}`);
  assert.match(await page.eval<string>(`${linked(first)}.title`), new RegExp(`^#${first} .*Late one`));
  await waitFor(page, 'its state colour', `${linked(first)}.dataset.refState`);
  assert.deepEqual(await refs(), [`#${first} ${to(first)}`, `PR #${first} `, `#${first + 1} ${to(first + 1)}`, `PR #${first + 1} ${pr}`, `#${old} ${to(old)}`, '#9999 ']);
});
