// The right-click menus of the things on Citadel's pages (#3242; Cara, 2027-01-01: "they should be a lot more useful …
// Whatever else we can think of that would be useful"): minions, schedules, computers, files, CI runs and apps. Each test
// picks an item and reads what the server kept. Headless Chromium, real server, in a scheme other than Citadel.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { chromium, launch, rightClick, waitFor, type Browser, type Page } from './browser.ts';
import { bootServer, holds, until, type Booted } from './helpers.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';

let srv: Booted;
let browser: Browser;
let scheme = 0;
let minion: { id: number; number: number };
let schedule: { id: number };

const ticket = async (id = minion.id) => (await srv.call(`/api/tickets/${id}`)).data.ticket;
async function start(title: string) {
  const t = (await srv.call(`/api/projects/${scheme}/tickets`, { title, message: 'hi' })).data;
  await until('its turn to end', async () => (await ticket(t.id)).status !== 'running');
  return t as { id: number; number: number };
}

before(async () => {
  srv = await bootServer();
  scheme = (await srv.call('/api/projects', { name: 'Mandate' })).data.id;
  await srv.call(`/api/projects/${scheme}`); // a first open makes its Taskmaster
  minion = await start('Tidy the ledger');
  schedule = (await srv.call(`/api/projects/${scheme}/schedules`, { name: 'Clip triage', cron: '0 3 * * *', brief: 'Look at the flags.' })).data;
  const shared = join(srv.root, 'data', 'projects', String(scheme), 'shared', 'project');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'plan.md'), '# The plan\n');
  const store = new Store(join(srv.root, 'data', 'coordinator.db'));
  const owner = (await srv.call('/api/me')).data;
  const pc = store.createMachine('den-pc', 'x', owner.name, owner.id);
  store.writeMachineRoles(pc.id, (roles) => roles.map((r) => (r.role === 'ci' ? { ...r, on: true } : r)));
  store.db.close();
  if (!skip) browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await srv?.stop();
});

// Each page holds a live stream open, and Chromium allows six connections to a host: a sixth page's requests would wait.
const pages: Page[] = [];
afterEach(async () => {
  for (const p of pages.splice(0)) await p.send('Page.navigate', { url: 'about:blank' });
});

/** `script` runs in the page before its own. */
async function open(hash: string, selector: string, script?: string) {
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1280, height: 900 });
  pages.push(page);
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  if (script) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
  await page.send('Page.navigate', { url: `${srv.base}/${hash}` });
  await waitFor(page, selector, `!!document.querySelector(${JSON.stringify(selector)})`);
  return page;
}
const rowOf = (id: number) => `a.thread-row[data-id="${id}"]`;
const home = (id = minion.id) => open(`#/p/${scheme}`, rowOf(id));

const KEYS = { ArrowLeft: 37, ArrowRight: 39, Escape: 27 };
async function press(page: Page, key: keyof typeof KEYS) {
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: KEYS[key] });
}
const labels = (page: Page) => page.eval<string[]>('[...document.querySelectorAll(".cui-menu .cui-menu-label")].map((b) => b.textContent)');
const kind = (page: Page) => page.eval<string>('document.querySelector(".cui-menu .cui-menu-kind").textContent');
const pick = (page: Page, label: string) => page.eval(`[...document.querySelectorAll(".cui-menu .cui-menu-item")].find((b) => b.querySelector(".cui-menu-label").textContent.startsWith(${JSON.stringify(label)})).click()`);
const has = async (page: Page, ...want: string[]) => {
  const got = await labels(page);
  for (const l of want) assert.ok(got.includes(l), `${l} in ${got.join(' | ')}`);
};

test('a minion row pins, sleeps, wakes, goes Urgent and is assigned from its menu', { skip }, async () => {
  await srv.call(`/api/tickets/${minion.id}/properties`, { properties: { assigned: null } }, 'PUT'); // it starts as its asker's
  const page = await home();
  const row = rowOf(minion.id);
  const steps: [string, () => Promise<unknown>][] = [
    ['Pin to the top of my list', async () => (await srv.call(`/api/projects/${scheme}`)).data.pins?.includes(minion.id)],
    ['Unpin', async () => !(await srv.call(`/api/projects/${scheme}`)).data.pins?.includes(minion.id)],
    ['Assign to me', async () => (await ticket()).properties?.assigned],
    ['Mark Urgent', async () => (await ticket()).urgent],
    ['Take off Urgent', async () => !(await ticket()).urgent],
    ['Put to sleep', async () => (await ticket()).asleep],
    ['Wake', async () => !(await ticket()).asleep],
  ];
  for (const [label, saved] of steps) {
    await rightClick(page, row);
    await pick(page, label);
    await until(`${label} to be saved`, async () => !!(await saved()));
  }
  await rightClick(page, row);
  assert.ok(!(await labels(page)).includes('Assign to me'), 'already yours');
});

test('More… opens in place, goes back, and renames and sets the model and effort', { skip }, async () => {
  const page = await home();
  const row = rowOf(minion.id);
  await rightClick(page, row);
  await pick(page, 'More…');
  await has(page, 'Open in a new tab', `Copy “#${minion.number}”`, 'Rename…');
  assert.ok(!(await labels(page)).includes('Put to sleep'), 'the first rows are out of the way');
  await press(page, 'ArrowLeft');
  await has(page, 'Put to sleep', 'More…');
  assert.equal(await page.eval('document.activeElement.querySelector(".cui-menu-label")?.textContent'), 'More…', 'back on the row it opened from');
  await press(page, 'ArrowRight');
  await pick(page, 'Effort');
  await pick(page, 'high');
  await until('the effort to be saved', async () => (await ticket()).effort === 'high');
  await rightClick(page, row);
  await pick(page, 'More…');
  await pick(page, 'Effort: high');
  assert.equal(await page.eval('document.querySelector(".cui-menu [aria-checked=true] .cui-menu-label").textContent'), 'high');
  await press(page, 'Escape');
  assert.equal(await page.eval('document.querySelector(".cui-menu")'), null, 'Escape closes it from any depth');

  await rightClick(page, row);
  await pick(page, 'More…');
  await pick(page, 'Rename…');
  await waitFor(page, 'the box', '!!document.querySelector(".rename-minion input")');
  await page.eval('{ const b = document.querySelector(".rename-minion input"); b.value = "Balance the ledger"; b.form.requestSubmit(); }');
  await waitFor(page, 'the new name on the row', `document.querySelector(${JSON.stringify(row)}).textContent.includes("Balance the ledger")`);
  await until('the name to be saved', async () => (await ticket()).title === 'Balance the ledger');
});

test('a minion with news is marked read, dismissed after a question, and reopened', { skip }, async () => {
  const t = await start('Count the coins');
  const page = await home(t.id);
  const row = rowOf(t.id);
  await waitFor(page, 'an unread row', `document.querySelector(${JSON.stringify(row)}).matches(".unread")`);
  await rightClick(page, row);
  await pick(page, 'Mark read');
  await waitFor(page, 'a read row', `!document.querySelector(${JSON.stringify(row)}).matches(".unread")`);
  const again = await home(t.id);
  await waitFor(again, 'still read on a new page', `!document.querySelector(${JSON.stringify(row)}).matches(".unread")`);

  await page.eval('window.confirm = () => false');
  await rightClick(page, row);
  await pick(page, 'Dismiss minion');
  assert.notEqual((await ticket(t.id)).status, 'closed', 'a No keeps it');
  await page.eval('window.confirm = () => true');
  await rightClick(page, row);
  await pick(page, 'Dismiss minion');
  await until('it to be dismissed', async () => (await ticket(t.id)).status === 'closed');

  const chat = await open(`#/p/${scheme}/t/${t.number}`, '#ticket-head h2');
  await waitFor(chat, 'its name', 'document.querySelector("#ticket-head h2").textContent.includes("Count the coins")');
  await rightClick(chat, '#ticket-head h2');
  await has(chat, 'Reopen');
  await pick(chat, 'Reopen');
  await until('it to be open again', async () => (await ticket(t.id)).status !== 'closed');
});

test('a schedule pauses and resumes from its row', { skip }, async () => {
  const row = `a.schedule-item[href$="/${schedule.id}"]`;
  const page = await open(`#/p/${scheme}/schedules`, row);
  const saved = async () => (await srv.call(`/api/projects/${scheme}/schedules`)).data.schedules.find((s: { id: number }) => s.id === schedule.id).paused;
  await rightClick(page, row);
  assert.equal(await kind(page), 'Schedule');
  await pick(page, 'Pause');
  await until('the pause', async () => !!(await saved()));
  await until('the row to say so', async () => {
    await rightClick(page, row);
    return (await labels(page)).includes('Resume');
  });
  await pick(page, 'Resume');
  await until('the resume', async () => !(await saved()));
});

test('a schedule runs now from its row, and its page lists the run with who started it', { skip }, async () => {
  const row = `a.schedule-item[href$="/${schedule.id}"]`;
  const page = await open(`#/p/${scheme}/schedules/${schedule.id}`, row);
  await rightClick(page, row);
  await pick(page, 'Run now');
  await waitFor(page, 'the run in its history', `document.querySelector('.schedule-runs-box')?.textContent.includes('run by Cara')`);
  await until('the run', async () => {
    const s = (await srv.call(`/api/projects/${scheme}/schedules`)).data.schedules.find((x: { id: number }) => x.id === schedule.id);
    return s.runs[0]?.started_by === 'Cara' && s.runs[0].number != null;
  });
});

test('Run now pressed twice says it is already starting, and says when it goes over an unanswered card', { skip }, async () => {
  const { data: s } = await srv.call(`/api/projects/${scheme}/schedules`, { name: 'Flag sweep', cron: '0 3 * * *', brief: 'Look.' });
  const store = new Store(join(srv.root, 'data', 'coordinator.db'));
  const run = store.createTicket({ project_id: scheme, title: 'Flag sweep', permission_mode: 'default', created_by: 'Citadel' });
  store.schedules.ran(s.id, { ticketId: run.id });
  store.addEvent(run.id, 'question', { id: 'q7', questions: [{ question: 'Fix it?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
  store.db.close();
  const button = `[...document.querySelectorAll('.schedule-actions button')].find((b) => b.textContent === 'Run now')`;
  const page = await open(`#/p/${scheme}/schedules/${s.id}`, '.schedule-actions button');
  await page.eval(`${button}.click(), ${button}.click()`);
  await waitFor(page, 'the second press told why not', `document.body.textContent.includes('"Flag sweep" is already starting')`);
  await waitFor(page, 'the card it goes over', `document.body.textContent.includes('takes in the unanswered card on #${run.number}')`);
  const now = (await srv.call(`/api/projects/${scheme}/schedules`)).data.schedules.find((x: { id: number }) => x.id === s.id);
  assert.equal(now.runs.length, 2, 'the seeded run and one more');
});

test('a computer pauses for a time picked in its menu, and resumes', { skip }, async () => {
  const page = await open(`#/p/${scheme}/machines`, '.mrow-head');
  const paused = async () => (await srv.call('/api/machines')).data.find((m: { name: string }) => m.name === 'den-pc').paused?.length;
  await rightClick(page, '.mrow-head');
  assert.equal(await kind(page), 'Computer');
  await pick(page, 'Pause…');
  await has(page, '1 hour');
  await pick(page, '1 hour');
  await until('the pause', async () => !!(await paused()));
  await until('the menu to offer Resume', async () => {
    await rightClick(page, '.mrow-head');
    return (await labels(page)).includes('Resume');
  });
  await pick(page, 'Resume');
  await until('the resume', async () => !(await paused()));
});

test('a file is pinned from its row in Files', { skip }, async () => {
  const page = await open(`#/p/${scheme}/shared`, 'a.artifact-item.files-row');
  const pins = async () => (await srv.call(`/api/projects/${scheme}/shared?pinned`)).data.length;
  await rightClick(page, 'a.artifact-item.files-row');
  assert.equal(await kind(page), 'File');
  await has(page, 'Open', 'Download', 'Copy link');
  await pick(page, 'Pin');
  await until('the pin', async () => (await pins()) === 1);
  await until('the menu to offer Unpin', async () => {
    await rightClick(page, 'a.artifact-item.files-row');
    return (await labels(page)).some((l) => l.startsWith('Unpin'));
  });
  await pick(page, 'Unpin');
  await until('no pins', async () => (await pins()) === 0);
});

test('a read minion is marked unread: kept over a reload, on your other tabs, and while its chat stays open', { skip }, async () => {
  const t = await start('Polish the silver');
  const store = new Store(join(srv.root, 'data', 'coordinator.db'));
  store.updateTicket(t.id, { status: 'idle', state: null }); // idle: nothing in it asks for a person, so only the mark shows a dot
  const row = rowOf(t.id);
  const shows = (page: Page, unread: boolean, what: string) => waitFor(page, what, `document.querySelector(${JSON.stringify(row)})?.matches(".unread") === ${unread}`);
  const saved = async () => (await srv.call(`/api/projects/${scheme}`)).data.seen[t.id] as number;
  const title = '#ticket-head h2';
  const page = await open(`#/p/${scheme}/t/${t.number}`, title);
  await until('the open chat to be marked seen', async () => (await saved()) > 0);
  // The first word it sends of having looked (800 ms after it opens) leaves before Mark unread and lands after it (#3259).
  const other = await open(
    `#/p/${scheme}/t/${t.number}`,
    title,
    `{ const send = window.fetch; window.fetch = async (url, o) => {
      if (window.markHeld || !/seen$/.test(url) || o?.method !== 'POST') return send(url, o);
      window.markHeld = true;
      await new Promise((go) => { window.letMarkGo = go; });
      const res = await send(url, o);
      window.markLanded = true;
      return res;
    }; }`,
  );
  const list = await home(t.id);
  await shows(list, false, 'a read row');
  await waitFor(other, 'its mark on its way', 'window.markHeld');

  await rightClick(page, title);
  await pick(page, 'Mark unread');
  await shows(page, true, 'unread at once');
  await until('the unread mark to be saved', async () => (await saved()) < 0);
  await other.eval('window.letMarkGo()');
  await waitFor(other, 'its mark to land', 'window.markLanded');
  assert.ok((await saved()) < 0, 'a look from before the mark leaves it unread');
  await shows(list, true, 'unread on another tab');
  await shows(other, true, 'unread on a tab with its chat open');
  // News in the open chat, and time for a mark of its own (800 ms) to go.
  await srv.call(`/api/tickets/${t.id}`, { title: 'Polish the silver twice' }, 'PATCH');
  await waitFor(page, 'the news', `document.querySelector('${title}').textContent.includes('twice')`);
  await holds('unread on the server', async () => (await saved()) < 0, { ms: 1200 });
  await shows(page, true, 'still unread here');

  await page.eval('window.old = true, location.reload()');
  await waitFor(page, 'the chat again', `!window.old && !!document.querySelector('${title}')`);
  await holds('unread on the server after a reload', async () => (await saved()) < 0, { ms: 1200 });
  await shows(page, true, 'unread after a reload of its open chat');

  // After a ship, a click reloads the page onto the chat it opens: that is opening it, not a reload of what was open.
  await list.eval(`window.old = true, location.hash = '#/p/${scheme}/t/${t.number}', location.reload()`);
  await waitFor(list, 'the chat opened by a reload', `!window.old && !!document.querySelector('${title}')`);
  await until('the opened chat to be read', async () => (await saved()) > 0);
  await rightClick(list, title);
  await pick(list, 'Mark unread');
  await shows(list, true, 'unread again');
  await list.eval(`location.hash = '#/p/${scheme}'`);

  // Marked read, then unread again from the list, then opened.
  await rightClick(list, row);
  await pick(list, 'Mark read');
  await shows(list, false, 'read');
  await shows(page, false, 'read on the other tab');
  await rightClick(list, row);
  await pick(list, 'Mark unread');
  await shows(list, true, 'unread from the list');
  await until('it to be saved', async () => (await saved()) < 0);
  await list.eval(`document.querySelector(${JSON.stringify(row)}).click()`);
  await shows(list, false, 'read once opened');
  await until('the read to be saved', async () => (await saved()) > 0);
  await shows(page, false, 'read on the other tab too');

  // Opened and left at once, on a device whose clock is behind the one that marked it: opening it reads it all the same.
  await list.eval(`location.hash = '#/p/${scheme}'`);
  await rightClick(list, row);
  await pick(list, 'Mark unread');
  await until('the third mark to be saved', async () => (await saved()) < 0);
  await list.eval(`{ const now = Date.now; Date.now = () => now() - 300_000; } document.querySelector(${JSON.stringify(row)}).click()`);
  await shows(list, false, 'read once opened again');
  await list.eval(`location.hash = '#/p/${scheme}/t/${minion.number}'`);
  await until('that read to be saved', async () => (await saved()) > 0);
  store.db.close();
});

test('Home, whose schemes are not open, shows each change on its own row', { skip }, async () => {
  const t = await start('Weigh the gold');
  const store = new Store(join(srv.root, 'data', 'coordinator.db'));
  store.addEvent(t.id, 'question', { id: 'q1', questions: [] }); // Home lists what waits on you
  store.db.close();
  const row = rowOf(t.id);
  const needs = `a.inbox-row[data-keep="${t.id}"]`;
  const strip = await open(`#/p/${scheme}`, needs);
  for (const unread of [false, true]) {
    await rightClick(strip, needs);
    await pick(strip, unread ? 'Mark unread' : 'Mark read');
    await waitFor(strip, `Needs you to show it ${unread ? 'un' : ''}read`, `!!document.querySelector('${needs}.unread .unread-dot') === ${unread}`);
  }
  for (const first of ['#/home', `#/p/${scheme}`]) {
    // Home opened cold, then over its own scheme, whose list holds a second copy of the row's minion.
    const page = await open(first, first === '#/home' ? '.home-panel' : row);
    await page.eval('location.hash = "#/home"');
    await waitFor(page, 'its row on Home', `!!document.querySelector('.home-panel ${row}')`);
    const offers = (label: string) =>
      until(`the menu to offer ${label}`, async () => {
        await rightClick(page, `.home-panel ${row}`);
        return (await labels(page)).some((l) => l.startsWith(label));
      });
    if (first === '#/home') {
      await offers('Mark read');
      // Two frames on, sooner than Home's own refetch (300 ms after any news) could do it.
      const unread = await page.eval(`(async () => {
        [...document.querySelectorAll('.cui-menu .cui-menu-item')].find((b) => b.textContent.includes('Mark read')).click();
        for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
        return document.querySelector('.home-panel ${row}').matches('.unread');
      })()`);
      assert.equal(unread, false, 'the row is read at once');
      await offers('Mark unread');
      await pick(page, 'Mark unread');
      await waitFor(page, 'the row unread', `document.querySelector('.home-panel ${row}').matches('.unread')`);
      await holds("the row's unread look, past Home's own refetch", () => page.eval(`document.querySelector('.home-panel ${row}').matches('.unread')`), { ms: 1000 });
    }
    await offers('Mark Urgent');
    await pick(page, 'Mark Urgent');
    await until('Urgent to be saved', async () => !!(await ticket(t.id)).urgent);
    await offers('Take off Urgent');
    await pick(page, 'Take off Urgent');
    await until('it to be off', async () => !(await ticket(t.id)).urgent);
    await page.eval('[...document.querySelectorAll(".cui-toast-action")].at(-1).click()');
    await until('the undo to put Urgent back', async () => !!(await ticket(t.id)).urgent);
    await offers('Take off Urgent');
    await pick(page, 'Take off Urgent');
    await until('it to be off again', async () => !(await ticket(t.id)).urgent);
    const name = `Weighed from ${first}`;
    await rightClick(page, `.home-panel ${row}`);
    await pick(page, 'More…');
    await pick(page, 'Rename…');
    await waitFor(page, 'the box', '!!document.querySelector(".rename-minion input")');
    await page.eval(`{ const b = document.querySelector(".rename-minion input"); b.value = ${JSON.stringify(name)}; b.form.requestSubmit(); }`);
    await waitFor(page, 'the new name on Home', `document.querySelector('.home-panel ${row}').textContent.includes(${JSON.stringify(name)})`);
  }
});

test('Shift+F10 opens the same menu on a focused row, and the Taskmaster has its own', { skip }, async () => {
  const page = await home();
  await waitFor(page, 'the computer problem over the list, which moves it down', '!!document.querySelector(".mprob")');
  await rightClick(page, '#coordinator-row a');
  assert.equal(await kind(page), 'Taskmaster');
  const got = await labels(page);
  assert.ok(got.some((l) => l.startsWith('Model:')) && !got.includes('Put to sleep') && !got.includes('Dismiss minion'), got.join(' | '));
  await press(page, 'Escape');
  await page.eval(`document.querySelector(${JSON.stringify(rowOf(minion.id))}).focus()`);
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 });
  await waitFor(page, 'the menu', '!!document.querySelector(".cui-menu")');
  await has(page, 'Put to sleep', 'More…');
});

// A test server has no CI and no apps, so these two rows are drawn by hand as ci.js and rail.js draw them.
test('a CI run opens its minion, and an app on the rail has its own menu', { skip }, async () => {
  const page = await home();
  await page.eval(`{
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;top:300px;left:600px;z-index:5;background:white';
    box.innerHTML = '<div class="ci-run"><span class="ci-run-word">failure</span> <a href="https://github.com/x/y/actions/runs/1">tests</a> <a class="ci-run-who" href="#/p/${scheme}/t/${minion.number}">#${minion.number} Tidy</a></div><nav class="citadel-rail" style="position:static"><a id="an-app" data-app="mandate" href="/apps/mandate/"><span class="label" style="display:inline">Mandate</span></a></nav>';
    document.body.append(box);
  }`);
  await rightClick(page, '#an-app');
  assert.equal(await kind(page), 'App');
  await has(page, 'Open Mandate', 'Open in a new tab', 'Copy link');
  await press(page, 'Escape');
  await rightClick(page, '.ci-run-word');
  assert.equal(await kind(page), 'CI run');
  await has(page, 'Open on GitHub', 'Copy link');
  await pick(page, `Open #${minion.number}`);
  await waitFor(page, 'its chat', `location.hash === "#/p/${scheme}/t/${minion.number}"`);
});

test('an app hides from your rail at once, on your other pages too, and comes back by Undo or from Hidden apps', { skip }, async () => {
  const me = (await srv.call('/api/me')).data;
  for (const [name, title, port] of [
    ['ledger', 'Ledger', 9121],
    ['moss', 'Moss', 9122],
  ] as const) {
    assert.equal((await srv.call('/api/contraptions', { name, title, port, home_scheme: scheme })).status, 201);
    await srv.call(`/api/contraptions/${name}/people/${me.id}`, { enabled: true }, 'PUT');
  }
  const icon = '.citadel-rail a[data-app="ledger"]';
  const shows = (on: boolean) => `document.querySelector('${icon}')?.getClientRects().length === ${on ? 1 : 0}`;
  const kept = async () => !!(await srv.call('/api/contraptions/mine')).data.find((c: { name: string; hidden?: boolean }) => c.name === 'ledger').hidden;
  const page = await open(`#/p/${scheme}`, icon);
  const other = await open(`#/p/${scheme}`, icon);
  const hide = async () => {
    await rightClick(page, icon);
    await pick(page, 'Hide from my rail');
    assert.equal(await page.eval(shows(false)), true, 'gone at the click');
  };
  await hide();
  await waitFor(other, 'the other page to follow', shows(false));
  assert.equal(await kept(), true);
  await page.eval(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Undo').click()`);
  assert.equal(await page.eval(shows(true)), true);
  await waitFor(other, 'the other page to get it back', shows(true));

  await hide();
  await until('it to be saved', kept);
  await page.send('Page.reload');
  await waitFor(page, 'the way back', `document.querySelector('.citadel-rail button.hidden-apps')?.title === 'Hidden apps (1)'`);
  assert.equal(await page.eval(shows(false)), true, 'still gone after a reload');
  // Its link opens it all the same.
  await page.eval(`location.hash = '#/apps/ledger'`);
  await waitFor(page, 'its frame', `!!document.querySelector('#frames iframe[data-app="ledger"]')`);
  await page.eval(`document.querySelector('.citadel-rail button.hidden-apps').click()`);
  await has(page, 'Show Ledger');
  await pick(page, 'Show Ledger');
  assert.equal(await page.eval(shows(true)), true);
  assert.equal(await page.eval(`document.querySelector('.citadel-rail button.hidden-apps').hidden`), true, 'nothing hidden: no button');
  await until('the way back to be saved', async () => !(await kept()));

  await rightClick(page, icon);
  await pick(page, 'Go to its scheme');
  await waitFor(page, 'its scheme', `location.hash === '#/p/${scheme}'`);
});
