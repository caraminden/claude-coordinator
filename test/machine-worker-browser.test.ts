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
const row = (name: string) => `document.querySelector('.mrow[data-name="${name}"]')`;
/** The For me part of an opened row: Minion turns' switch, its limits, and the install line until its worker is there. */
const mineOf = (name = 'my-pc') => `${row(name)}?.querySelector('.mbox.me')`;
const turnsSwitch = (name = 'my-pc') => `${mineOf(name)}?.querySelector('.rules-switch')`;
const rowTextOf = () => `${row('my-pc')}.textContent`;
const rowText = () => page.eval<string>(`${row('my-pc')}?.textContent ?? ''`);
/** The row's one word and its line, read with nothing opened. */
const headOf = (name = 'my-pc') => `${row(name)}.querySelector('.mrow-head').textContent`;
/** Its entry in To fix, on top of the page (#3106): what is wrong and its button. */
const toFix = (label = '') => `[...document.querySelectorAll('#machine-to-fix .mprob[data-id^="m:${id}:"]')].find((p) => (p.querySelector('.mprob-act')?.textContent ?? '').startsWith(${JSON.stringify(label)}))`;
const button = (label: string, name = 'my-pc') => `[...${row(name)}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
/** Opens a row, and every collapsed section in it. */
const openRow = (name = 'my-pc') => page.eval(`(() => { const h = ${row(name)}.querySelector('.mrow-head'); if (h.getAttribute('aria-expanded') !== 'true') h.click(); ${row(name)}.querySelectorAll('.mfolds > details').forEach((d) => (d.open = true)); })()`);
async function open(name: string) {
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/machines` });
  // The whole app's first load, with nine other copies booting beside it in CI's burn-in: the "it hung" deadline, not
  // waitFor's 10 s, and a timeout says what the page showed instead.
  let seen = '';
  await until(
    `${name}'s row`,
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
/** One whole report, in the real worker's two posts: both from one copy of `says`, so a change in between waits for the next report. */
async function word() {
  const now = { ...says };
  await post('/api/machines/turns', { worker: { claude: '2.0.0', max: 3, signedIn: now.signedIn }, turns: [] });
  asked = (await post('/api/machines/worker', { boot: 'b', installed: 1, host: 'MY-PC', wsl: true, caps: { workers: 3, threads: 4, memory_gb: 10, disk_gb: 80 }, held: { workers: 3, threads: 4, memory_gb: 10, disk_gb: 80 }, image: now.image, github: now.github, signin_why: now.why, ...now.disk, test: now.test })).test;
}

test('switched on, the row shows the install line at once, with no number to type that would save nothing', { skip }, async () => {
  await openRow();
  assert.equal(await page.eval(`${turnsSwitch()}.getAttribute('aria-checked')`), 'false');
  // At once: read in the click's own task, before the server has answered (a machines update already on its way can
  // redraw the row from the server's word in between two calls, until the switch's own answer lands).
  const now = await page.eval<[string, string]>(`(() => { ${turnsSwitch()}.click(); const s = ${turnsSwitch()}; return [s?.getAttribute('aria-checked'), s?.getAttribute('aria-label')]; })()`);
  assert.deepEqual(now, ['true', 'Minion turns on my-pc']);
  const pre = `${mineOf()}.querySelector('.worker-command pre')`;
  await wait('the command', `!!${pre}`);
  const command = () => page.eval<string>(`${pre}.textContent`);
  // Its limits are left out: the install sizes them from that PC (#2250), and the row's own boxes save them after that.
  assert.match(await command(), new RegExp(`CC_MACHINE_TOKEN='${token}'`));
  assert.doesNotMatch(await command(), /--workers|--threads|--memory|--disk/);
  assert.equal(await page.eval(`${mineOf()}.querySelectorAll('.worker-install input').length`), 0);
  await page.eval(`${button('Windows')}.click()`);
  await wait('the Windows line', `!!${mineOf()}.querySelector('.worker-command pre.cui-shell[data-tone=powershell]')`);
  assert.doesNotMatch(await command(), /-Workers|-Threads|-MemoryGB|-DiskGB/);
});

test('signed out, the closed row says so and Sign in copies the line and shows the sign-ins there', { skip }, async () => {
  await word();
  let saying: Promise<void> | null = null; // one report at a time, so a slow one can't land on top of a newer one
  beat = setInterval(
    () =>
      void (saying ??= word()
        .catch(() => {})
        .finally(() => (saying = null))),
    1000,
  );
  await wait('the word', `/Never signed in to Claude · Signed out of GitHub/.test(${headOf()}) && /to fix/.test(${rowTextOf()})`);
  assert.equal(await page.eval(`${row('my-pc')}.textContent.includes('ccm_1_') && !${row('my-pc')}.querySelector('.machine-token')`), false, 'the install line and its token are put away once it is set up');
  await page.eval(`(() => { window.copied = null; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => void (window.copied = t) } }); ${row('my-pc')}.querySelector('.mrow-head').click(); })()`);
  await wait('the row to close', `!${row('my-pc')}.querySelector('.mrow-body')`);
  await wait('its button on top', toFix('Sign in'));
  await page.eval(`${toFix('Sign in')}.querySelector('.mprob-act').click()`);
  await wait('the line copied', `window.copied === 'wsl -d citadel-workers -u root --exec /usr/local/bin/citadel-worker signin'`);
  await wait('the line under its entry', `[...document.querySelectorAll('#machine-to-fix .mprob-more pre')].some((p) => p.textContent.trim() === window.copied)`);
  says.signedIn = says.github = true;
  await wait('the next thing it needs', `/Needs a test/.test(${headOf()})`);
  await openRow();
  await wait('both sign-ins', `/Claude: signed in/.test(${row('my-pc')}.textContent) && /GitHub: signed in/.test(${row('my-pc')}.textContent)`);
});

test('Enter in a limit box saves the number and closes the box', { skip }, async () => {
  const box = `role-cap-${id}-turns-threads`;
  await page.eval(`document.getElementById('${box}-value').click()`);
  await page.eval(`(() => { const i = document.getElementById('${box}'); i.focus(); i.value = '3'; i.dispatchEvent(new Event('input')); })()`);
  // A real press: the browser clicks whatever button has the focus once the key's own handler is done.
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  assert.deepEqual(await page.eval(`[!!document.getElementById('${box}'), document.activeElement.id]`), [false, `${box}-value`]);
  await wait('the save', `fetch('api/machines/${id}/roles').then((r) => r.json()).then((d) => d.roles.find((r) => r.role === 'turns').caps.threads === 3)`);
});

test('a redraw while a limit is being typed keeps the cursor there, and what was half-typed', { skip }, async () => {
  const box = `role-cap-${id}-turns-disk_gb`;
  await page.eval(`document.getElementById('${box}-value').click()`);
  await page.eval(`(() => { const i = document.getElementById('${box}'); i.focus(); i.value = '6x'; i.dispatchEvent(new Event('input')); i.setSelectionRange(1, 1); window.was = i; })()`);
  await srv.call(`/api/machines/${id}`, { always_on: false }, 'PATCH');
  await wait('a redraw', `!document.contains(window.was)`);
  assert.deepEqual(await page.eval('[document.activeElement.id, document.activeElement.selectionStart, document.activeElement.value, document.activeElement.getAttribute("aria-invalid")]'), [box, 1, '6x', 'true']);
});

test('a redraw keeps a half-typed upload cap and its focus, and waits while a dropdown is open (#2693)', { skip }, async () => {
  ok(await srv.call(`/api/machines/${id}/roles`, { role: 'ci', on: true, projects: [projectId] }, 'PATCH'));
  await wait('When it lends', `!!document.getElementById('machine-upload-${id}')`);
  await openRow();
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
  // My limits and CI's stand in one opened row: no id repeats (#2693).
  await page.eval(`document.getElementById('machine-role-${id}-ci').click()`);
  await page.eval(`document.getElementById('role-cap-${id}-ci-disk_gb-value').click()`);
  await wait("CI's limit box, the only one open", `!!document.getElementById('role-cap-${id}-ci-disk_gb') && !!document.getElementById('role-cap-${id}-turns-disk_gb-value')`);
  assert.equal(await page.eval(`document.querySelectorAll('#machine-list [id]').length === new Set([...document.querySelectorAll('#machine-list [id]')].map((e) => e.id)).size`), true);
});

test("a sign-in it couldn't read says why, in the row and the chips, in place of checking (#2338)", { skip }, async () => {
  try {
    says.signedIn = says.github = null;
    says.why = "podman didn't answer: timed out.";
    await wait('the reason', `/Couldn't check: podman didn't answer: timed out\\. It tries again/.test(${row('my-pc')}.textContent)`);
    const text = await page.eval<string>(`${row('my-pc')}.querySelector('.mfolds').textContent`);
    assert.match(text, /Claude: couldn't check/);
    assert.match(text, /GitHub: couldn't check/);
    assert.doesNotMatch(text, /checking/);
    assert.doesNotMatch(text, /\.\./);
    assert.match(await page.eval<string>(headOf()), /Can't read its sign-ins/);
  } finally {
    // Put back even when this fails: the tests after it need the sign-ins.
    says.signedIn = says.github = true;
    says.why = null;
  }
});

test('the self-test runs from To fix with the row closed, its lines show under This computer, and the row ends Ready', { skip }, async () => {
  await page.eval(`${row('my-pc')}.querySelector('.mrow-head').click()`);
  await wait('its test to be due', `!${row('my-pc')}.querySelector('.mrow-body') && !!${toFix('Run the self-test')}`);
  assert.match(await page.eval<string>(`(() => { const p = ${toFix('Run the self-test')}; p.querySelector('.mprob-act').click(); return document.querySelector('#machine-to-fix').innerText; })()`), /Testing, about a minute/, 'at once');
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
  await openRow();
  const checks = `${row('my-pc')}.querySelector('.worker-checks')`;
  await wait('its first line', `${checks}?.querySelector('li[data-state=ok]')?.textContent.includes('claude 2') && !!${checks}.querySelector('li[data-state=running]')`);
  says.test = { id: asked!, done: true, lines: keys.map((key) => ({ key, state: 'ok', text: 'fine' })) };
  await wait('all green', `${checks}.querySelectorAll('li[data-state=ok]').length === ${keys.length} && ${row('my-pc')}.dataset.tone === 'ok'`);
  assert.match(await rowText(), /Last passed whole/);
});

test('a full disk: the closed row says so, and Raise in To fix saves a new limit in one click, with Undo (#2924, #2939)', { skip }, async () => {
  const stored = async () =>
    ok(await srv.call('/api/machines'))
      .find((m: { id: number }) => m.id === id)
      .roles.find((r: { role: string }) => r.role === 'turns').caps.disk_gb;
  await page.eval(`${row('my-pc')}.querySelector('.mrow-head').click()`);
  says.disk = { disk_gb: 81, full: true, disk_parts: { images: 13, caches: 1, minions: 63, other: 4 } };
  await wait('the stop', `/disk full/i.test(${headOf()}) && !!${toFix('Raise to')}`);
  assert.equal(await page.eval(`!!${row('my-pc')}.querySelector('.mrow-body')`), false, 'nothing opened');
  // "I tried to increase the disk cap on my laptop but it didnt work" (Cara, 2026-12-23): she had typed in a box that only made a command.
  const to = Number((await page.eval<string>(`${toFix('Raise to')}.querySelector('.mprob-act').textContent`)).match(/^Raise to (\d+) GB$/)?.[1]);
  assert.ok(to > 81, `it offers more than what is used: ${to}`);
  await page.eval(`${toFix('Raise to')}.querySelector('.mprob-act').click()`);
  await until('the raise to be stored', async () => (await stored()) === to);
  await wait('its word while that PC takes it', `/Raising/.test(${headOf()})`);
  await wait('its Undo', `[...document.querySelectorAll('button')].some((b) => b.textContent === 'Undo')`);
  await page.eval(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Undo').click()`);
  await until('the old limit back', async () => (await stored()) === undefined);

  // Any number, typed in the row's own box, is saved too.
  await openRow();
  const box = `role-cap-${id}-turns-disk_gb`;
  await page.eval(`document.getElementById('${box}-value').click()`);
  assert.equal(await page.eval('document.activeElement.id'), box, 'ready to type');
  const said = await page.eval<string>(`(() => { const i = document.activeElement; i.value = '150'; i.dispatchEvent(new Event('input')); [...i.parentElement.querySelectorAll('button')].find((b) => b.textContent === 'Save').click(); return document.getElementById('${box}-value').textContent; })()`);
  assert.match(said, /150 GB/, 'at once');
  await until('the limit to be stored', async () => (await stored()) === 150);
  const bar = await page.eval<string>(`${mineOf()}.querySelector('.disk-fill').textContent`);
  assert.match(bar, /minion files 63 GB/);
  assert.match(bar, /images 13 GB/);
  says.disk = { disk_gb: 12, full: false };
  await wait('it clearing', `/Ready/.test(${headOf()})`);
});

test("a limit that couldn't be saved goes back, with a toast that retries", { skip }, async () => {
  const box = `role-cap-${id}-turns-workers`;
  const shows = () => page.eval<string>(`document.getElementById('${box}-value').textContent`);
  const was = await shows();
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: [`*/api/machines/${id}/roles`] });
  await page.eval(`document.getElementById('${box}-value').click()`);
  await page.eval(`(() => { const i = document.getElementById('${box}'); i.value = '2'; i.dispatchEvent(new Event('input')); [...i.parentElement.querySelectorAll('button')].find((b) => b.textContent === 'Save').click(); })()`);
  await wait('the toast', `/Couldn't[^]*Retry/.test(document.body.textContent)`);
  assert.equal(await shows(), was);
  await page.send('Network.setBlockedURLs', { urls: [] });
});

// Rows drawn by the page's own module from made-up computers (a VM, an old agent) that this server has none of.
const drawn = (body: string) =>
  page.eval<unknown[]>(`(async () => {
    const card = await import(performance.getEntriesByType('resource').find((r) => r.name.includes('/machine-card.js')).name);
    const { account } = await import(performance.getEntriesByType('resource').find((r) => r.name.includes('/base.js')).name);
    const role = (role, on) => ({ role, name: role, on, projects: [], caps: {}, runs: [], history: [] });
    const pc = (id, name, more) => ({ id, name, owner_id: account.id, online: true, status: 'ok', reason: '', servers: [], found: [], workspaces: [], projects: [], vms: [], roles: ['turns', 'ci', 'builds', 'gpu', 'tools'].map((r) => role(r, false)), ...more });
    const parts = { live: null, redraw: () => {}, host: null, fix: () => null, due: (m) => (m.update ? { say: 'Its agent is an old one.', button: Object.assign(document.createElement('button'), { textContent: 'Update' }) } : null), connect: () => {}, folders: () => null, extras: () => 'programs', computer: () => [] };
    const words = (el) => [...el.querySelectorAll('button')].map((b) => b.textContent.trim());
    ${body}
  })()`);

test("a new VM's Set it up, pressed on its computer's row, sets up the VM and not the computer", { skip }, async () => {
  const got = await drawn(`
    const vm = pc(901, 'desk-vm', { vm_of: 900 });
    const host = pc(900, 'desk', { vms: [vm], roles: [role('turns', true), role('ci', false)], worker: { on: true, here: true, host: 'D', image: { state: 'ready' }, signed_in: true, github: true, passed: true } });
    host.roles[0].projects = [1];
    const press = (label) => [...card.machineRow(host, parts).querySelectorAll('button')].find((b) => b.textContent.startsWith(label)).click();
    press('Set it up');
    press('Just my schemes');
    return [host.roles.map((r) => r.on), vm.roles.find((r) => r.role === 'ci').on, card.machineRow(host, parts).querySelector('.mfolds > details:last-child').open];`);
  assert.deepEqual(got, [[true, false], true, true], 'the VM lends now, the computer is as it was, and the part holding the VM is open');
});

test('an update that is due shows on the closed row, or in the opened one while another fix has the closed row', { skip }, async () => {
  const got = await drawn(`
    const calm = pc(910, 'calm', { update: true, roles: [{ ...role('ci', true), projects: [1] }] });
    const busy = pc(911, 'busy', { update: true, paused: ['ci'] });
    const before = [calm, busy].map((m) => words(card.machineRow(m, parts)).includes('Update'));
    card.openMachine(busy);
    return [...before, words(card.machineRow(busy, parts)).includes('Update')];`);
  assert.deepEqual(got, [true, false, true]);
});

test('what minions may start on a computer opens with Tools and folders off', { skip }, async () => {
  const got = await drawn(`
    const m = pc(920, 'off-pc', { roles: [{ ...role('ci', true), projects: [1] }, role('tools', false)] });
    card.openMachine(m, 'tools');
    return [card.machineRow(m, parts).querySelector('.mrole[data-role=tools] .mrole-more')?.textContent];`);
  assert.match(String(got[0]), /programs/);
});

test("someone else's computer says why its Minion turns can't be switched on here, and nothing in it can be changed", { skip }, async () => {
  // Every machine has an owner now (Build 10 H1), so the old shared PC is another person's: no switch and no limits for the viewer.
  const made = (await srv.call('/api/people', { name: 'Mira' })).data;
  const invited = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
  ok(await srv.as({ cookie: invited.headers.get('set-cookie')!.split(';')[0] })('/api/machines', { name: 'miras-pc', mine: true }));
  await open('miras-pc');
  await openRow('miras-pc');
  assert.equal(await page.eval(`${turnsSwitch('miras-pc')}.disabled`), true);
  assert.match(await page.eval<string>(`${mineOf('miras-pc')}.textContent`), /Only its owner can switch Minion turns on/);
});
