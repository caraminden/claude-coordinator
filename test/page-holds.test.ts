// tools/page-holds.ts (#3221) against a page that holds the tab for a known time, run as the one command a minion
// would type; and when it calls its own numbers unreliable. The browser test is skipped without headless Chromium.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { findChrome } from '../kit/skills/critique/scripts/ui-measure.mjs';
import { holdsIn, unreliable } from '../tools/page-holds.ts';
import { tempRoot } from './helpers.ts';

const skip = !(process.env.CHROME || findChrome()) && 'no headless Chromium';
const tool = resolve(import.meta.dirname, '..', 'tools', 'page-holds.ts');
const tmp = tempRoot('page-holds-test-');
after(() => tmp.teardown());

/** What the tool prints for a page with this script, `holdTheTab(ms)` at hand, run as a minion would type it. */
async function measure(script: string, rounds: number) {
  const page = `<!doctype html><meta charset="utf-8"><p>page</p>
<script>
  function holdTheTab(ms) { const end = performance.now() + ms; while (performance.now() < end); }
  ${script}
</script>`;
  const port = await tmp.serve(createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(page)));
  const p = tmp.spawn(process.execPath, [tool, '#/', '--url', `http://127.0.0.1:${port}/`, '--anon', '--rounds', String(rounds)], { env: { ...process.env, DEV_URL: '', DEV_COOKIE: '', TMPDIR: tmp.dir } });
  let text = '';
  p.stdout!.on('data', (d) => (text += d));
  p.stderr!.on('data', (d) => (text += d));
  const code = await new Promise((ok) => p.on('close', ok));
  assert.equal(code, 0, text);
  const [, longest, total] = text.match(/longest hold: (\d+) ms +total held: (\d+) ms/) ?? [];
  return { text, longest: Number(longest), total: Number(total) };
}

test('a page that holds the tab for 600 ms is measured and the function named', { skip, timeout: 120_000 }, async () => {
  // The hold comes after an await, as a page's drawing does after its fetch: that is what the sampler is for.
  const { text, longest, total } = await measure("async function drawPage() { await fetch('/x'); holdTheTab(600); }\n  drawPage();", 2);
  assert.ok(longest >= 590 && longest < 3000, text);
  assert.ok(total >= longest, text);
  assert.match(text, /the longest was in: .*holdTheTab in the page/, text);
  assert.match(text, /box load: [\d.]+ on \d+ cores/);
});

// Chrome gives a longtask observer no entry for some holds that start as the page does (#3229: about 1 load in 10 on
// GitHub's runners). This page loses every entry, so it can't pass by luck. The first hold outlasts the tool's 2 s of
// quiet: with its entry lost, the tool once stopped there and never saw the second.
test('holds Chrome reports no longtask entry for are measured, and the page waited for', { skip, timeout: 120_000 }, async () => {
  // timing-ok: the page's own clock, 1 s after its first hold ends: inside the tool's 2 s of quiet
  const { text, longest, total } = await measure('PerformanceObserverEntryList.prototype.getEntries = () => [];\n  setTimeout(holdTheTab, 3500, 600);\n  holdTheTab(2500);', 1);
  assert.ok(longest >= 2490, text);
  assert.ok(total >= 3090, text);
});

test('the old page going away is not a hold of the new one', { skip, timeout: 120_000 }, async () => {
  const { text, longest } = await measure("addEventListener('pagehide', () => holdTheTab(600));", 1);
  assert.ok(longest < 600, text);
});

test("holds are the page's own long tasks, and a trace that can't show them is an error, not 0 ms", () => {
  const at = { pid: 1, tid: 1 };
  const mark = { ...at, name: 'page-holds', ts: 1_001_000 };
  const task = (ts: number, dur: number, who = at) => ({ ...who, name: 'RunTask', ts, dur });
  const events = [mark, task(900_000, 80_000), task(1_002_000, 600_000), task(1_700_000, 40_000), task(1_002_000, 90_000, { pid: 1, tid: 2 })];
  assert.deepEqual(holdsIn(events, 1_000_000), [[2, 600]]);
  assert.deepEqual(holdsIn([mark, task(1_000_500, 200_500)], 1_000_000), [[1, 200]], 'its part of the task that took the old page down');
  assert.deepEqual(holdsIn([mark], 1_000_000), [], 'a page with no holds');
  assert.throws(() => holdsIn(events.slice(1), 1_000_000), /measured nothing/);
  assert.throws(() => holdsIn(events, 1_000_000, true), /measured nothing/);
});

test('numbers are called unreliable on a busy box or when the rounds disagree', () => {
  assert.equal(unreliable(2, 16, [390, 410, 400]), null);
  assert.match(unreliable(14, 16, [390, 400])!, /busy/);
  assert.match(unreliable(2, 16, [390, 1370])!, /disagree/);
  assert.equal(unreliable(2, 16, [60, 120]), null, 'small holds differing is noise, not a verdict');
});
