// tools/page-holds.ts (#3221) against a page that holds the tab for a known time, run as the one command a minion
// would type; and when it calls its own numbers unreliable. The browser test is skipped without headless Chromium.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { findChrome } from '../kit/skills/critique/scripts/ui-measure.mjs';
import { unreliable } from '../tools/page-holds.ts';
import { tempRoot } from './helpers.ts';

const skip = !(process.env.CHROME || findChrome()) && 'no headless Chromium';
const tool = resolve(import.meta.dirname, '..', 'tools', 'page-holds.ts');
const tmp = tempRoot('page-holds-test-');
after(() => tmp.teardown());

// The hold comes after an await, as a page's drawing does after its fetch: that is what the sampler is for.
const PAGE = `<!doctype html><meta charset="utf-8"><p>page</p>
<script>
  function holdTheTab() { const end = performance.now() + 600; while (performance.now() < end); }
  async function drawPage() { await fetch('/x'); holdTheTab(); }
  drawPage();
</script>`;

test('a page that holds the tab for 600 ms is measured and the function named', { skip, timeout: 120_000 }, async () => {
  const port = await tmp.serve(createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE)));
  const p = tmp.spawn(process.execPath, [tool, '#/', '--url', `http://127.0.0.1:${port}/`, '--anon', '--rounds', '2'], { env: { ...process.env, DEV_URL: '', DEV_COOKIE: '', TMPDIR: tmp.dir } });
  let text = '';
  p.stdout!.on('data', (d) => (text += d));
  p.stderr!.on('data', (d) => (text += d));
  const code = await new Promise((ok) => p.on('close', ok));
  assert.equal(code, 0, text);
  const [, longest, total] = text.match(/longest hold: (\d+) ms +total held: (\d+) ms/) ?? [];
  assert.ok(Number(longest) >= 590 && Number(longest) < 3000, text);
  assert.ok(Number(total) >= Number(longest), text);
  assert.match(text, /the longest was in: .*holdTheTab in the page/, text);
  assert.match(text, /box load: [\d.]+ on \d+ cores/);
});

test('numbers are called unreliable on a busy box or when the rounds disagree', () => {
  assert.equal(unreliable(2, 16, [390, 410, 400]), null);
  assert.match(unreliable(14, 16, [390, 400])!, /busy/);
  assert.match(unreliable(2, 16, [390, 1370])!, /disagree/);
  assert.equal(unreliable(2, 16, [60, 120]), null, 'small holds differing is noise, not a verdict');
});
