// public/release-ci.js ciJobs (#2612): a ship's CI job list shows no row for a passed job; the head still counts it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, serveApp, skipMessage, type App, type Browser } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

let app: App;
let browser: Browser;
before(async () => {
  if (skip) return;
  app = await serveApp({ stub: pageStub('window.ready = true;', { hello: true }) });
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await app?.close();
});

const render = (jobs: object[]) => `(async () => {
  const { ciJobs } = await import('./release-ci.js');
  const el = ciJobs({ ci: { runs: [{ id: 1, url: 'https://x/1' }], jobs: ${JSON.stringify(jobs)} } }, 'k${Math.random()}');
  return { head: el.querySelector('.rel-ci-head').textContent, rows: [...el.querySelectorAll('.hue-row, [data-hue]')].map((r) => r.textContent), box: !!el.querySelector('.show-first') };
})()`;
const job = (name: string, state: string) => ({ name, state, since: Date.now() - 5000, usual: null });

test('passed jobs get no row; running and failed ones stay; the head counts them all', { skip }, async () => {
  const page = await browser.page(`${app.base}#/`, { width: 1280, height: 800 });
  const r = await page.eval<{ head: string; rows: string[]; box: boolean }>(render([job('test', 'running'), job('lane', 'passed'), job('lint', 'failed'), job('bench', 'passed')]));
  assert.match(r.head, /3 of 4 jobs done/);
  assert.equal(r.rows.length, 2);
  assert.ok(r.rows.some((t) => t.includes('test')) && r.rows.some((t) => t.includes('lint')));
  assert.ok(!r.rows.some((t) => t.includes('lane') || t.includes('bench')));
});

test('all passed leaves the head alone, with no list box', { skip }, async () => {
  const page = await browser.page(`${app.base}#/`, { width: 1280, height: 800 });
  const r = await page.eval<{ head: string; rows: string[]; box: boolean }>(render([job('a', 'passed'), job('b', 'passed')]));
  assert.match(r.head, /2 of 2 jobs done/);
  assert.equal(r.box, false);
  assert.equal(r.rows.length, 0);
});
