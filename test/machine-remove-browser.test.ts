// Removing a worker machine on the Machines page (Build 7 #2044, public/machine-remove.js): its row says Removing… at once,
// the command that takes the worker off that PC is shown with its shell, and a plain machine just goes. A real browser
// against the real server; a 202 (copies still to clear) is stubbed at fetch, as test/machine-away.test.ts covers it.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { bootServer, ok, type Booted } from './helpers.ts';
import { chromium, launch, waitFor, type Browser, type Page } from './browser.ts';

type Uninstall = (machine: object, reply: object) => { tag: string; command: string } | null;
// A browser module with no types.
const { uninstallFor } = (await import(new URL('../public/machine-remove.js', import.meta.url).href)) as { uninstallFor: Uninstall };
const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';
const reply = { powershell: 'wsl --unregister citadel-workers', bash: 'sudo citadel-worker remove' };
let srv: Booted;
let browser: Browser;
let page: Page;
let projectId = 0;
let oldId = 0;

test('the command is the one for the shell its worker runs in, and a machine with no worker gets none', () => {
  assert.deepEqual(uninstallFor({ worker: { host: 'MY-PC', wsl: true } }, { uninstall: reply }), { tag: 'powershell', command: reply.powershell });
  assert.deepEqual(uninstallFor({ worker: { host: 'box', wsl: false } }, { uninstall: reply }), { tag: 'bash', command: reply.bash });
  assert.equal(uninstallFor({ worker: { host: null, wsl: false } }, { uninstall: reply }), null);
  assert.equal(uninstallFor({ worker: null }, { uninstall: reply }), null);
  // A 202 says a worker's copies are there, whatever the row had heard of it.
  assert.deepEqual(uninstallFor({ worker: null }, { removing: true, uninstall: reply }), { tag: 'bash', command: reply.bash });
});

/** A machine whose worker has said hello once, so its row knows it has one. */
async function worker(name: string) {
  const made = ok(await srv.call('/api/machines', { name, mine: true }));
  const post = (path: string, body: object) => fetch(srv.base + path, { method: 'POST', headers: { Authorization: `Bearer ${made.token}`, 'Content-Type': 'application/json', 'X-Citadel-Worker': 'b' }, body: JSON.stringify(body) });
  await post('/api/machines/turns', { worker: { claude: '2.0.0', max: 3, signedIn: false }, turns: [] });
  await post('/api/machines/worker', { boot: 'b', installed: 1, host: 'MY-PC', wsl: true, caps: { workers: 3, threads: 4, memory_gb: 10, disk_gb: 80 }, image: { state: 'ready', text: 'ok' }, github: false, disk_gb: 1, full: false, test: null });
  return { id: made.machine.id as number, token: made.token as string };
}

before(async () => {
  if (skip) return;
  srv = await bootServer();
  projectId = ok(await srv.call('/api/projects', { name: 'Delve' })).id;
  await worker('win-pc');
  await worker('busy-pc');
  ok(await srv.call('/api/machines', { name: 'tools-only', mine: true }));
  // `stays` keeps ids from starting over; old-pc is last, so the next machine added takes its id. All are made before the page loads, which then knows their workers.
  ok(await srv.call('/api/machines', { name: 'stays', mine: true }));
  oldId = (await worker('old-pc')).id;
  browser = await launch(bin!);
  page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1200, height: 900 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/machines` });
  await wait('the machines', `document.querySelectorAll('.mrow').length === 5`);
  // DELETE is held until the test lets it go, and answered as `window.answer` says (null: the server's own).
  await page.eval(`(() => {
    window.confirm = () => true;
    const real = window.fetch;
    window.fetch = async (url, opts) => {
      if (opts?.method !== 'DELETE') return real(url, opts);
      await new Promise((go) => { window.go = go; });
      const a = window.answer;
      return a ? new Response(JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': 'application/json' } }) : real(url, opts);
    };
  })()`);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const wait = (what: string, expression: string) => waitFor(page, what, expression);
const row = (name: string) => `document.querySelector('.mrow[data-name="${name}"]')`;
const panel = (name: string) => `document.querySelector('.machine-removal[data-name="${name}"]')`;
const button = (name: string) => `[...${row(name)}.querySelectorAll('.machine-buttons button')].find((b) => /^Remov/.test(b.textContent))`;
async function remove(name: string, answer: object | null) {
  await page.eval(`(() => { window.go = null; window.answer = ${JSON.stringify(answer)}; const h = ${row(name)}.querySelector('.mrow-head'); if (h.getAttribute('aria-expanded') !== 'true') h.click(); })()`);
  await wait('its Remove button', `!!${button(name)}`);
  await page.eval(`${button(name)}.click()`);
}
const go = async () => {
  await wait('the request', '!!window.go');
  await page.eval('window.go()');
};

test('a failed remove puts the row back, with a toast that retries', { skip }, async () => {
  await remove('busy-pc', { status: 500, body: { error: 'no luck' } });
  // At once: before the server has answered.
  assert.match(await page.eval<string>(`${row('busy-pc')}.querySelector('.mrow-head').textContent`), /Removing…/);
  assert.equal(await page.eval(`${button('busy-pc')}.disabled`), true);
  await go();
  await wait('the toast', `/Couldn't remove busy-pc: no luck[^]*Retry/.test(document.body.textContent)`);
  assert.doesNotMatch(await page.eval<string>(`${row('busy-pc')}.querySelector('.mrow-head').textContent`), /Removing…/);
  assert.equal(await page.eval(`!!${panel('busy-pc')}`), false);
});

test('while it drains (202) the row stays, Removing…, with the command and its shell', { skip }, async () => {
  await remove('busy-pc', { status: 202, body: { removing: true, uninstall: reply } });
  await go();
  await wait('the command', `!!${panel('busy-pc')}?.querySelector('pre.cui-shell[data-tone=powershell]')`);
  assert.equal(await page.eval(`${panel('busy-pc')}.querySelector('pre').textContent`), reply.powershell);
  assert.match(await page.eval<string>(`${row('busy-pc')}.querySelector('.mrow-head').textContent`), /Removing…/);
  // Its two switches stay on the row; one being removed can be switched off but nothing new switches on, minion turns included.
  // Read at once, not waited for: about 10 s without a check-in greys them out as away, which hid a live Share switch.
  assert.deepEqual(await page.eval(`[...${row('busy-pc')}.querySelectorAll('.mbox-head .rules-switch, .mrole .rules-switch')].filter((s) => !s.disabled && s.getAttribute('aria-checked') !== 'true').map((s) => s.getAttribute('aria-label'))`), [], 'nothing to switch on');
  assert.equal(await page.eval(`${row('busy-pc')}.querySelector('.mbox.me .rules-switch').disabled`), true, 'no switch to turn minion turns back on');
  // Its copies are cleared (here: removed now, from outside this page): the row goes and the command stays.
  const listed = ok(await srv.call('/api/machines'));
  const machines: { id: number; name: string }[] = listed.machines ?? listed;
  ok(await srv.call(`/api/machines/${machines.find((m) => m.name === 'busy-pc')!.id}?now`, undefined, 'DELETE'));
  await wait('the row gone', `!${row('busy-pc')}`);
  await wait('removed, with Done', `/busy-pc is removed/.test(${panel('busy-pc')}?.textContent) && !!${panel('busy-pc')}.querySelector('button.secondary')`);
});

test('gone at once (200) the row is dropped, and a worker still gets its command', { skip }, async () => {
  await remove('win-pc', null);
  await go();
  await wait('the row gone', `!${row('win-pc')}`);
  await wait('the command', `!!${panel('win-pc')}?.querySelector('pre')`);
  assert.match(await page.eval<string>(`${panel('win-pc')}.textContent`), /win-pc is removed[^]*wsl --unregister citadel-workers/);
  await page.eval(`${panel('win-pc')}.querySelector('button.secondary').click()`);
  assert.equal(await page.eval(`!!${panel('win-pc')}`), false);
});

test('a machine with no worker just goes, with nothing to run', { skip }, async () => {
  await remove('tools-only', null);
  await go();
  await wait('the row gone', `!${row('tools-only')}`);
  assert.equal(await page.eval(`!!${panel('tools-only')}`), false);
});

test('a machine added later under a removed one’s id starts clean', { skip }, async () => {
  await remove('old-pc', null);
  await go();
  await wait('the row gone', `!${row('old-pc')}`);
  assert.equal((await worker('new-pc')).id, oldId, 'the same id again');
  await wait('the new row', `!!${row('new-pc')}`);
  assert.doesNotMatch(await page.eval<string>(`${row('new-pc')}.querySelector('.mrow-head').textContent`), /Removing…/);
  assert.match(await page.eval<string>(`${panel('old-pc')}.textContent`), /old-pc is removed/);
});

test('a reload while it drains keeps Removing… and the command, from the server', { skip }, async () => {
  const pc = await worker('drain-pc');
  // A real 202: its agent is connected and a minion's copy is there.
  const agent = new AbortController();
  const stream = await fetch(`${srv.base}/api/machines/connect?v=2&host=MY-PC`, { headers: { Authorization: `Bearer ${pc.token}` }, signal: agent.signal });
  const db = new DatabaseSync(join(srv.data, 'coordinator.db'), { timeout: 30_000 });
  try {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(`machine-copies:${pc.id}`, JSON.stringify({ '/nonexistent/t': { ticket: 999, name: 'drain-pc', wrapper: ['node'], home: '/h', roots: [], cwd: '/w/1/repo' } }));
    assert.equal((await srv.call(`/api/machines/${pc.id}`, undefined, 'DELETE')).status, 202);
    await page.send('Page.reload', {});
    await wait('the command again', `!!${panel('drain-pc')}?.querySelector('pre.cui-shell[data-tone=powershell]')`);
    assert.match(await page.eval<string>(`${row('drain-pc')}.querySelector('.mrow-head').textContent`), /Removing…/);
    assert.match(await page.eval<string>(`${panel('drain-pc')}.textContent`), /Don't run this yet[^]*wsl --unregister citadel-workers/);
  } finally {
    db.close();
    agent.abort();
    await stream.body?.cancel().catch(() => {});
  }
});

test('a removed PC’s test box leftovers command survives a reload, until Done', { skip }, async () => {
  const cmd = 'Unregister-ScheduledTask -TaskName CitadelBox';
  await page.eval(`localStorage.setItem('cc-machine-removals', JSON.stringify({ '999:2020-01-01': { name: 'gone-pc', testbox: ${JSON.stringify(cmd)} } }))`);
  await page.send('Page.reload', {});
  await wait('the leftovers', `!!${panel('gone-pc')}?.querySelector('pre.cui-shell[data-tone=admin]')`);
  assert.match(await page.eval<string>(`${panel('gone-pc')}.textContent`), /gone-pc is removed[^]*Unregister-ScheduledTask/);
  await page.eval(`${panel('gone-pc')}.querySelector('button.secondary').click()`);
  assert.equal(await page.eval(`!!${panel('gone-pc')}`), false);
  await page.send('Page.reload', {});
  await wait('the machines', `document.querySelectorAll('.mrow').length > 0`);
  assert.equal(await page.eval(`!!${panel('gone-pc')}`), false, 'Done is kept too');
});

test('a hidden tab stops reading the live numbers, and reads them once shown again (#3084)', { skip }, async () => {
  const own = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1200, height: 900 });
  const [name, value] = srv.cookie.split('=');
  await own.send('Network.setCookie', { name, value, url: srv.base });
  await own.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const wait = window.setTimeout;
      window.ticks = 0;
      performance.setResourceTimingBufferSize(100_000); // it keeps 250 by default, which the shortened timer fills
      Object.defineProperty(window, 'reads', { get: () => performance.getEntriesByType('resource').filter((r) => r.name.includes('api/ci/pool')).length });
      window.setTimeout = (fn, ms, ...a) => (ms === 30_000 ? wait(() => (window.ticks++, fn()), 50) : wait(fn, ms, ...a));
      window.hide = (on) => (Object.defineProperty(document, 'hidden', { configurable: true, get: () => on }), document.dispatchEvent(new Event('visibilitychange')));
    })()`,
  });
  await own.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/machines` });
  await waitFor(own, 'the numbers to be read on their timer', `document.querySelector('.mrow') && reads > 1`);
  await own.eval('hide(true), (window.from = ticks)');
  await waitFor(own, 'the refresh to come round', 'ticks > from');
  const held = await own.eval<number>('new Promise((r) => setTimeout(() => r(window.held = reads), 200))'); // timing-ok: a read already sent settles
  assert.equal(await own.eval('new Promise((r) => setTimeout(() => r(reads), 300))'), held); // timing-ok: six turns of the shortened timer
  await own.eval('hide(false)');
  await waitFor(own, 'the numbers to be read again', 'reads > held');
});
