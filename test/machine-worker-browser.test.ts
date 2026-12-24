// Minion turns on a computer's card (Build 7 T5, public/machine-worker-row.js; Build 10 H3: the For me tile) in a real browser against the real server,
// in a scheme of its own, with a worker that says what the real one says (test/worker-join.test.ts runs that one).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { bootServer, ok, type Booted } from './helpers.ts';
import { until } from './wait.ts';
import { holds } from './holds.ts';
import { chromium, launch, waitFor, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';
let srv: Booted;
let browser: Browser;
let page: Page;
let projectId = 0;
let id = 0;
let token = '';
let beat: NodeJS.Timeout | undefined;

before(async () => {
  if (skip) return;
  srv = await bootServer();
  projectId = ok(await srv.call('/api/projects', { name: 'Delve' })).id;
  const made = ok(await srv.call('/api/machines', { name: 'my-pc', mine: true }));
  id = made.machine.id;
  token = made.token;
  browser = await launch(bin!);
  page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1200, height: 900 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await open('my-pc');
});
after(async () => {
  clearInterval(beat);
  await browser?.close();
  await srv?.stop();
});

const wait = (what: string, expression: string) => waitFor(page, what, expression);
const row = (name: string) => `document.querySelector('.mcard[data-name="${name}"]')`;
const worker = (sel = '', name = 'my-pc') => `${row(name)}?.querySelector('.worker${sel ? ` ${sel}` : ''}')`;
const textOf = (sel = '') => page.eval<string>(`${worker(sel)}?.textContent ?? ''`);
/** The For me tile (take B): Minion turns' switch, or Set up in its place until the worker is installed. */
const tile = (name = 'my-pc') => `${row(name)}?.querySelector('.mcard-tile.me')`;
const turnsSwitch = (name = 'my-pc') => `${tile(name)}?.querySelector('.rules-switch')`;
/** The tile's text: its state is the big line, and the worker's part below says why. */
const cardText = () => page.eval<string>(`${row('my-pc')}?.textContent ?? ''`);
async function open(name: string) {
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/machines` });
  // The whole app's first load, with nine other copies booting beside it in CI's burn-in: the "it hung" deadline, not
  // waitFor's 10 s, and a timeout says what the page showed instead.
  let seen = '';
  await until(
    `${name}'s card`,
    async () => {
      const [has, at] = await page.eval<[boolean, string]>(`[!!${row(name)}, location.hash + ' | ' + (document.body?.innerText ?? '').slice(0, 300)]`).catch(() => [false, 'no page yet'] as [boolean, string]);
      seen = at;
      return has;
    },
    undefined,
    () => `the page showed ${seen}`,
  );
}
/** What the worker's program posts, over and over until it says something else. */
const says = { image: { state: 'ready', text: 'claude 2' }, github: false as boolean | null, signedIn: false as boolean | null, why: null as string | null, test: null as null | { id: string; done: boolean; lines: { key: string; state: string; text: string }[] }, disk: { disk_gb: 12, full: false } as object };
let asked: string | null = null;
async function post(path: string, body: object) {
  const res = await fetch(srv.base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Citadel-Worker': 'b' }, body: JSON.stringify(body) });
  return (await res.json()) as { test: string | null };
}
async function word() {
  await post('/api/machines/turns', { worker: { claude: '2.0.0', max: 3, signedIn: says.signedIn }, turns: [] });
  asked = (await post('/api/machines/worker', { boot: 'b', installed: 1, host: 'MY-PC', wsl: true, caps: { workers: 3, threads: 4, memory_gb: 10, disk_gb: 80 }, image: says.image, github: says.github, signin_why: says.why, ...says.disk, test: says.test })).test;
}

test('switched on, the card shows the command at once, and it follows the caps as they are typed', { skip }, async () => {
  // Not set up, the tile offers Set up in the switch's place: it switches turns on and opens the steps (spec section 4).
  assert.equal(await page.eval(`${tile()}.querySelector('.rules-switch')`), null);
  // At once: read in the click's own task, before the server has answered (a machines update already on its way can
  // redraw the card from the server's word in between two calls, until the switch's own answer lands).
  const now = await page.eval<[string, string]>(`(() => { [...${tile()}.querySelectorAll('button')].find((b) => b.textContent === 'Set up').click(); const s = ${turnsSwitch()}; return [s?.getAttribute('aria-checked'), s?.getAttribute('aria-label')]; })()`);
  assert.deepEqual(now, ['true', 'Minion turns on my-pc']);
  await wait('the command', `!!${worker('.worker-command pre')}`);
  const command = () => page.eval<string>(`${worker('.worker-command pre')}.textContent`);
  // Caps left on auto are left out: the install sizes them from that PC (#2250).
  assert.match(await command(), new RegExp(`CC_MACHINE_TOKEN='${token}'`));
  assert.doesNotMatch(await command(), /--workers|--threads|--memory|--disk/);
  await page.eval(`(() => { const i = ${worker(`#worker-cap-${id}-workers`)}; i.focus(); i.value = '4'; i.dispatchEvent(new Event('input')); })()`);
  assert.match(await command(), /--workers 4/);
  assert.doesNotMatch(await command(), /--threads/);
  await page.eval(`(() => { const i = document.activeElement; i.value = 'x'; i.dispatchEvent(new Event('input')); })()`);
  assert.match(await command(), /--workers 4/, 'half-typed, it keeps the last whole number');
  assert.equal(await page.eval(`document.activeElement.getAttribute('aria-invalid')`), 'true');
  await page.eval(`[...${worker()}.querySelectorAll('.worker-os .chip')].find((b) => b.textContent === 'Windows').click()`);
  assert.match(await command(), /-Workers 4/);
  assert.doesNotMatch(await command(), /-Threads|-MemoryGB|-DiskGB/);
  await page.eval(`(() => { const i = ${worker(`#worker-cap-${id}-workers`)}; i.focus(); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
  assert.doesNotMatch(await command(), /-Workers/, 'cleared, it goes back to auto');
  assert.equal(await page.eval(`!!${worker('.worker-command pre.cui-shell[data-tone=powershell]')}`), true, 'the block says where it runs');
});

test('a redraw while a cap is being typed keeps the cursor there, and what was half-typed', { skip }, async () => {
  await page.eval(`(() => { const i = document.getElementById('worker-cap-${id}-disk_gb'); i.focus(); i.value = '6x'; i.dispatchEvent(new Event('input')); i.setSelectionRange(1, 1); window.was = i; })()`);
  await srv.call(`/api/machines/${id}`, { always_on: false }, 'PATCH');
  await wait('a redraw', `!document.contains(window.was)`);
  assert.deepEqual(await page.eval('[document.activeElement.id, document.activeElement.selectionStart, document.activeElement.value, document.activeElement.getAttribute("aria-invalid")]'), [`worker-cap-${id}-disk_gb`, 1, '6x', 'true']);
});

test('a redraw keeps a half-typed upload cap and its focus, and waits while a dropdown is open (#2693)', { skip }, async () => {
  await page.eval(`(() => { const d = ${row('my-pc')}.querySelector('details.mcard-manners'); d.open = true; d.dispatchEvent(new Event('toggle')); })()`);
  await page.eval(`(() => { const i = document.getElementById('machine-upload-${id}'); i.focus(); i.value = '12'; window.was = i; })()`);
  await srv.call(`/api/machines/${id}`, { always_on: true }, 'PATCH');
  await wait('a redraw', `!document.contains(window.was)`);
  assert.deepEqual(await page.eval('[document.activeElement.id, document.activeElement.value]'), [`machine-upload-${id}`, '12']);
  // A focused dropdown holds the redraw until it is left.
  await page.eval(`(() => { const s = document.getElementById('machine-lend-${id}'); s.focus(); window.sel = s; })()`);
  await srv.call(`/api/machines/${id}`, { always_on: false }, 'PATCH');
  await holds('the open dropdown is not redrawn', () => page.eval('document.contains(window.sel)'), { ms: 800 });
  await page.eval(`window.sel.value = 'hours'; window.sel.dispatchEvent(new Event('change'))`);
  await wait('the redraw after a pick', `!document.contains(window.sel)`);
  // Two roles' caps editors open at once: no id repeats, and CI's disk field has the id the disk warning's button looks up (#2693).
  ok(await srv.call(`/api/machines/${id}/roles`, { role: 'ci', on: true, projects: [projectId] }, 'PATCH'));
  await wait('the choose button', `!!${row('my-pc')}.querySelector('.mcard-choose-open')`);
  await page.eval(`(() => { const b = ${row('my-pc')}.querySelector('.mcard-choose-open'); if (b.textContent !== 'Done choosing') b.click(); })()`);
  await wait('both change links', `document.querySelectorAll('#machine-list .role-caps button').length >= 2`);
  await page.eval(`(() => { document.querySelector('#machine-list .mcard-manners').open = true; document.querySelectorAll('#machine-list .role-caps button').forEach((b) => b.click()); })()`);
  await wait('the CI disk field', `!!document.getElementById('role-cap-${id}-ci-disk_gb') && !!document.getElementById('role-cap-${id}-turns-disk_gb')`);
  assert.equal(await page.eval(`document.querySelectorAll('#machine-list [id]').length === new Set([...document.querySelectorAll('#machine-list [id]')].map((e) => e.id)).size`), true);
});

test('connected, it asks for the sign-ins that are missing and shows the ones that are there', { skip }, async () => {
  await word();
  beat = setInterval(() => void word().catch(() => {}), 1000);
  await wait('the sign-in command', `[...${worker()}.querySelectorAll('.worker-sign pre')].some((p) => p.textContent.trim() === 'wsl -d citadel-workers -u root --exec /usr/local/bin/citadel-worker signin')`);
  assert.match(await cardText(), /Sign in to Claude here[^]*No turn starts there until its owner signs in/);
  assert.equal(await page.eval(`${worker()}.textContent.includes('ccm_')`), false, 'the token is put away once it is set up');
  says.signedIn = says.github = true;
  await wait('both sign-ins', `/Claude: signed in/.test(${worker()}.textContent) && /GitHub: signed in/.test(${worker()}.textContent)`);
  // Take B drops the per-scheme chips on Minion turns (they are only its owner's: spec section 2), and with them "Lent to no scheme".
  assert.match(await cardText(), /No turn starts there until its self-test passes/);
  assert.match(await page.eval<string>(`${row('my-pc')}.querySelector('.mcard-tile.me .mcard-big').textContent`), /Not tested yet/);
});

test("a sign-in it couldn't read says why, in the row and the chips, in place of checking (#2338)", { skip }, async () => {
  says.signedIn = says.github = null;
  says.why = "podman didn't answer: timed out.";
  await wait('the reason', `/Couldn't check: podman didn't answer: timed out\\. It tries again/.test(${worker()}.textContent)`);
  const text = await textOf();
  assert.match(text, /Claude: couldn't check/);
  assert.match(text, /GitHub: couldn't check/);
  assert.doesNotMatch(text, /checking/);
  assert.doesNotMatch(text, /\.\./);
  assert.match(await cardText(), /Can't read its sign-ins/);
  says.signedIn = says.github = true;
  says.why = null;
});

test('the self-test runs from the row, line by line, and the row ends Ready; the caps then change by a command on that PC', { skip }, async () => {
  await page.eval(`(() => { ${worker('.worker-part-head button')}.click(); })()`);
  await wait('it running, at once', `${worker('.worker-part-head button')}.textContent === 'Running…'`);
  await until('the worker to hear of it', () => asked);
  const keys = ['image', 'folders', 'sync', 'process', 'link', 'tools', 'disk', 'programs', 'turn'];
  says.test = {
    id: asked!,
    done: false,
    lines: [
      { key: 'image', state: 'ok', text: 'claude 2' },
      { key: 'folders', state: 'running', text: '' },
    ],
  };
  await wait('its first line', `${worker('.worker-checks li[data-state=ok]')}?.textContent.includes('claude 2') && !!${worker('.worker-checks li[data-state=running]')}`);
  says.test = { id: asked!, done: true, lines: keys.map((key) => ({ key, state: 'ok', text: 'fine' })) };
  await wait('all green', `${worker()}.dataset.tone === 'ok' && ${worker()}.querySelectorAll('.worker-checks li[data-state=ok]').length === ${keys.length}`);
  assert.match(await cardText(), /My worker pool: up to 3 at once[^]*Its owner's minions run there, up to 3 at once[^]*Last passed whole/);
  await page.eval(`[...${worker()}.querySelectorAll('.worker-fold')].find((d) => /caps/.test(d.textContent)).open = true`);
  await wait('the caps', `!!document.getElementById('worker-cap-${id}-threads')`);
  await page.eval(`(() => { const i = document.getElementById('worker-cap-${id}-threads'); i.value = '6'; i.dispatchEvent(new Event('input')); })()`);
  assert.match(await textOf('.worker-fold .worker-command pre'), /citadel-worker caps --workers 3 --threads 6 --memory 10 --disk 80/);
});

test("at its disk cap the card says Minion turns stopped and what fills the space, and a button's label stays on one line (#2924)", { skip }, async () => {
  const block = () => page.eval<string>(`${row('my-pc')}.querySelector('.mcard-blocks')?.textContent ?? ''`);
  assert.match(await block(), /Nothing here is blocking work/);
  says.disk = { disk_gb: 81, full: true, disk_parts: { images: 13, caches: 1, minions: 63, other: 4 } };
  await wait('the stop', `/Minion turns stopped/.test(${row('my-pc')}.textContent)`);
  assert.doesNotMatch(await cardText(), /Nothing here is blocking work/);
  const bar = await textOf('.worker-disk');
  for (const [name, gb] of [
    ['minion files', 63],
    ['images', 13],
  ])
    assert.match(bar, new RegExp(`${name}[^]{0,3}${gb} GB`, 'i'));
  // Cara's browser wrapped labels in boxes as wide as their text; a hair less room does the same here.
  const lines = await page.eval<number>(`(() => { const b = ${row('my-pc')}.querySelector('.mcard-open'); b.style.width = b.getBoundingClientRect().width - 0.6 + 'px'; const r = document.createRange(); r.selectNodeContents(b); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; })()`);
  assert.equal(lines, 1);

  // "I tried to increase the disk cap on my laptop but it didnt work" (Cara, 2026-12-23): she had typed in the box that only makes a command.
  const press = (label: string) => page.eval(`[...${row('my-pc')}.querySelectorAll('button')].find((b) => b.textContent === '${label}').click()`);
  const focused = () => page.eval<string>('document.activeElement?.id');
  const saves = `role-cap-${id}-turns-disk_gb`;
  await press('Raise the limit');
  assert.equal(await focused(), saves);
  assert.equal(await page.eval('getSelection().toString()'), await page.eval('document.activeElement.value'), 'typing replaces the old number');
  // The same number typed in that PC's own box first, as she did: once the page sets it, the command below must not carry it.
  await page.eval(`(() => { const i = document.getElementById('worker-cap-${id}-disk_gb'); i.value = '150'; i.dispatchEvent(new Event('input')); document.getElementById('${saves}').focus(); })()`);
  await page.eval(`(() => { const i = document.activeElement; i.value = '150'; i.dispatchEvent(new Event('input')); })()`);
  await press('Save');
  const stored = async () =>
    ok(await srv.call('/api/machines'))
      .find((m: { id: number }) => m.id === id)
      .roles.find((r: { role: string }) => r.role === 'turns').caps;
  await until('the cap to be stored', async () => (await stored()).disk_gb === 150);
  const own = `${worker('.worker-cap-page')}`;
  await wait("that PC's own box giving way", `!!${own}`);
  assert.match(await textOf('.worker-cap-page'), /Disk[^]*Set on this page: 150 GB/);
  assert.equal(await page.eval(`document.getElementById('worker-cap-${id}-disk_gb')`), null, 'no number to type that would do nothing');
  assert.doesNotMatch(await cardText(), /--disk 150/);
  assert.match(await cardText(), /Nothing is saved here: a new number makes a command/);
  await page.eval(`${own}.querySelector('button').click()`);
  assert.equal(await focused(), saves);
  await press('Cancel');
  says.disk = { disk_gb: 12, full: false };
  await wait('it clearing', `!/Minion turns stopped/.test(${row('my-pc')}.textContent)`);
});

test("someone else's computer says why its Minion turns can't be switched on here: only its owner's turns run there", { skip }, async () => {
  // Every machine has an owner now (Build 10 H1), so the old shared PC is another person's: no switch and no Set up for the viewer.
  const made = (await srv.call('/api/people', { name: 'Mira' })).data;
  const invited = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
  ok(await srv.as({ cookie: invited.headers.get('set-cookie')!.split(';')[0] })('/api/machines', { name: 'miras-pc', mine: true }));
  await open('miras-pc');
  assert.equal(await page.eval(`${tile('miras-pc')}.querySelector('button').disabled`), true);
  assert.match(await page.eval<string>(`${tile('miras-pc')}.textContent`), /Can’t run turns here[^]*Only its owner can switch Minion turns on/);
});

// The disk warning's "Raise the cap" looks the CI editor's field up by id; the page test above checks the editor's side.
test("the disk warning's button looks up CI's disk field by the id the editor gives it (#2693)", () => {
  assert.match(readFileSync(new URL('../public/machine-card.js', import.meta.url), 'utf8'), /role-cap-\$\{c\.id\}-ci-disk_gb/);
});
