// The Numbers tab's heading and order (public/ci-numbers.js): only a series whose steps are flagged turns it amber or goes first.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type App, type Browser, chromium, launch, serveApp, skipMessage } from './browser.ts';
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

const sha = 'a'.repeat(40);
const values = [...Array(10).fill(412), 564, 598, 564];
/** A series whose last three runs are slower; `stepped`: with that step stored. */
const series = (name: string, watched: boolean, stepped: boolean) => ({
  name,
  ref: 'main',
  unit: 's',
  watched,
  points: values.map((value, i) => ({ value, sha, run_id: i + 1, workflow: 'tests', at: i })),
  steps: stepped ? [{ run_id: 11, sha, at: 10, baseline: 412, level: 564 }] : [],
});
const draw = async (...list: ReturnType<typeof series>[]) => {
  const page = await browser.page(`${app.base}#/`, { width: 1280, height: 800 });
  return page.eval<{ hue: string; rows: string[] }>(`(async () => {
    const { numbersTab } = await import('./ci-numbers.js');
    const data = { repo: null, series: ${JSON.stringify(list)}, rules: { held: 3, base: 10, pct: 0.05, noise: 3, keepDays: 90 } };
    const [block] = numbersTab({ id: 1 }, data, () => {});
    return { hue: block.querySelector('h3').dataset.hue, rows: [...block.querySelectorAll('details.settings-row > summary')].map((s) => s.textContent) };
  })()`);
};

test('a step stored before its series was charted only is no news: a calm heading, its place kept (#3216)', { skip }, async () => {
  const { hue, rows } = await draw(series('startup', true, false), series('suite-time-pipeline', false, true));
  assert.equal(hue, 'done');
  assert.match(rows[0], /^startup.*Steady/);
  assert.match(rows[1], /^suite-time-pipeline.*Chart only/);
});

test('a recent step in a watched series turns the heading amber and goes first', { skip }, async () => {
  const { hue, rows } = await draw(series('startup', true, false), series('suite-time', true, true));
  assert.equal(hue, 'waiting');
  assert.match(rows[0], /^suite-time.*Stepped up/);
  assert.match(rows[1], /^startup.*Steady/);
});

test("on a phone a run's number stays on one line, and the legend's tick shows its mark's colour (#3223)", { skip }, async () => {
  const page = await browser.page(`${app.base}#/`, { width: 390, height: 844 });
  const firstRun = 52_840_000_000;
  const one = series('push-to-verdict', true, true);
  one.points = one.points.map((p) => ({ ...p, value: p.value + 12000, run_id: p.run_id + firstRun }));
  one.steps = one.steps.map((s) => ({ ...s, run_id: s.run_id + firstRun }));
  const got = await page.eval<{ lines: number[]; dateBelow: boolean; tick: { width: string; border: string; painted: boolean } }>(`(async () => {
    const { numbersTab } = await import('./ci-numbers.js');
    const data = { repo: null, series: ${JSON.stringify([one])}, rules: { held: 3, base: 10, pct: 0.05, noise: 3, keepDays: 90 } };
    const [block] = numbersTab({ id: 1 }, data, () => {});
    document.body.replaceChildren(block);
    block.querySelector('details.settings-row').open = true;
    const runs = [...block.querySelectorAll('.hue-rows')].at(-1);
    runs.style.width = '316px'; // what the page's own padding leaves of 390 px
    const lines = [...runs.querySelectorAll('.hue-row-text')].map((text) => text.lastElementChild.getClientRects().length);
    const row = runs.querySelector('.hue-row');
    const dateBelow = row.querySelector('.hue-row-meta').getBoundingClientRect().top >= row.querySelector('.hue-row-text').getBoundingClientRect().bottom;
    const tick = getComputedStyle(block.querySelector('.ci-legend i.key'));
    const painted = (tick.backgroundImage + tick.backgroundColor).includes(getComputedStyle(block.querySelector('.ci-chart line.step')).stroke);
    return { lines, dateBelow, tick: { width: tick.width, border: tick.borderTopWidth, painted } };
  })()`);
  assert.deepEqual(got, { lines: [1, 1, 1, 1, 1], dateBelow: true, tick: { width: '2px', border: '0px', painted: true } });
});
