import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { findChrome } from '../kit/skills/critique/scripts/ui-measure.mjs';

// Every page a nightly screenshot run loads sees one fixed date (#2725), so an app that shows today's date alerts only
// on a real change. The run's own inner.ts shoots a tiny app whose page prints what each clock says.
const root = mkdtempSync(join(tmpdir(), 'app-shots-clock-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir

// SERVER is filled in by the app's server with its own today.
const PAGE = `<body><script>
const day = (f) => f.format();
const us = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles' });
document.body.textContent = [
  new Date().toISOString().slice(0, 16),
  new Date(Date.now()).toISOString().slice(0, 16),
  day(us),
  us.formatToParts().map((p) => p.value).join(''),
  Date().slice(0, 15),
  new Date(0).toISOString().slice(0, 10),
  new Date() instanceof Date,
  globalThis.Temporal ? Temporal.Now.plainDateISO().toString() : '2026-01-14',
  'SERVER',
].join(' | ');
</script>`;

/** A port nothing has, for the job inner.ts takes it in. */
const port = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => ok(typeof a === 'object' && a ? a.port : 0));
    });
  });

const skip = !findChrome() && 'no headless Chromium';

test('a page the run loads sees the fixed date, whatever today is', { skip }, async () => {
  const app = join(root, 'app');
  const out = join(root, 'out');
  mkdirSync(app);
  mkdirSync(out);
  writeFileSync(join(app, 'server.mjs'), `import { createServer } from 'node:http';\ncreateServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(${JSON.stringify(PAGE)}.replace('SERVER', new Date().toISOString().slice(0, 10)))).listen(process.env.PORT, '127.0.0.1');\n`);
  writeFileSync(join(app, 'citadel-app.json'), JSON.stringify({ start: [process.execPath, 'server.mjs'], env: {} }));
  const job = { app: 'clockdemo', folder: app, port: await port(), widths: [390], pages: 1, out };
  // A home of its own for the app's data; the browser stays where it is.
  const env = { ...process.env, HOME: join(root, 'home'), TZ: 'America/Los_Angeles', PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright') };
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, '..', 'tools', 'app-shots', 'inner.ts'), JSON.stringify(job)], { env, timeout: 90_000 });
  const got = JSON.parse(readFileSync(join(out, 'inner.json'), 'utf8'));
  assert.equal(got.boot, null);
  assert.equal(got.shots[0].text, '2026-01-14T20:00 | 2026-01-14T20:00 | 1/14/2026 | 1/14/2026 | Wed Jan 14 2026 | 1970-01-01 | true | 2026-01-14 | 2026-01-14');
});
