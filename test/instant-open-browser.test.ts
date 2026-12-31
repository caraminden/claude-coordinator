// The installed app opens at once (#1144), in a real browser (headless Chromium, test/browser.ts) against the real server:
// - with the server gone, it opens on the last chat from the files its service worker kept and the chat kept on the
//   device, saying it is catching up;
// - with the server there, the kept chat shows first, then the live one replaces it in place;
// - signing out forgets the kept chat;
// - a ship (SIGHUP with a changed public/, as tools/deploy.sh does) reaches an open app with no refresh by hand.
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as listen, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { bootServer, repoCopy, until, PASSWORD, type Booted } from './helpers.ts';
import { chromium, launch, waitFor, type Browser, type Page } from './browser.ts';
import { holds } from './holds.ts';

const bin = chromium();
const skip = !bin && 'no headless Chromium in ~/.cache/ms-playwright';
const shots = process.env.INSTANT_OPEN_SHOTS; // a folder: write desktop and phone screenshots there

const servers: Booted[] = [];
const pages: Page[] = []; // the running test's open pages (server)
let browser: Browser | null = null;
after(async () => {
  await browser?.close();
  for (const s of servers) await s.stop();
});

/**
 * A server with a scheme and a quiet minion (CLAUDE_BIN is /bin/false, so its first turn just ends). It and the pages opened
 * on it go when the test `t` ends, not when the file does: each test's server and open page, its stream live or retrying a
 * dead address, kept running under the next ones, and by the fifth test 10 copies at once took over 10 s to draw a chat (#1895).
 */
async function server(t: TestContext) {
  const srv = await bootServer();
  servers.push(srv);
  t.after(async () => {
    for (const page of pages.splice(0)) await page.send('Page.close').catch(() => {});
    if (servers.includes(srv)) await servers.splice(servers.indexOf(srv), 1)[0].stop();
  });
  const projectId = (await srv.call('/api/projects', { name: 'P' })).data.id;
  const made = (await srv.call(`/api/projects/${projectId}/tickets`, { title: 'Kept', message: 'hello from before' })).data;
  await until('the first turn to end', async () => (await srv.call(`/api/tickets/${made.id}`)).data.ticket.status !== 'running');
  return { srv, hash: `#/p/${projectId}/t/${made.number}`, ticket: made };
}

const said = (text: string) => `[...document.querySelectorAll('#log .msg.user')].some((m) => m.textContent.includes(${JSON.stringify(text)}))`;
const chip = `document.querySelector('.reconnecting')?.textContent`;

/** Open the chat signed in, and wait for the service worker to keep the app's files and the page to keep the chat. */
async function openOnce(srv: Booted, hash: string, width = 1280) {
  browser ??= await launch(bin!);
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width, height: 800 });
  pages.push(page);
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  // A stream's hello redraws the usage meter from the server's usage (none on a test server: it hides the meter), so a
  // test that draws usage itself waits for the hello first: `window.hellos` counts the ones the page has handled.
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
    window.hellos = 0;
    const ES = window.EventSource;
    window.EventSource = class extends ES {
      constructor(...a) {
        super(...a);
        // Counted a task later, so the page's own handlers (however it adds them) have drawn this hello first.
        this.addEventListener('message', (e) => { if (JSON.parse(e.data).type === 'hello') setTimeout(() => window.hellos++); });
      }
    };
  })()`,
  });
  await page.send('Page.navigate', { url: `${srv.base}/c/${hash}` });
  await waitFor(page, 'the chat', said('hello from before')).catch(async (e) => {
    // What the page had instead: still loading, the sign-in screen, or a chat without its message.
    const shows = `JSON.stringify({ at: location.href, state: document.readyState, signIn: !!document.querySelector('#login-form:not([hidden])'), topbar: !!document.querySelector('.topbar'), messages: document.querySelectorAll('#log .msg').length })`;
    throw new Error(`${e.message}: the page shows ${await page.eval(shows).catch((x) => `nothing (${x?.message ?? x})`)}`);
  });
  await waitFor(page, 'the kept chat', `JSON.parse(localStorage.getItem('cc-last-chat') || '{}').hash === ${JSON.stringify(hash)}`);
  await page.eval(`navigator.serviceWorker.ready.then(() => undefined)`);
  await waitFor(page, 'the kept files', `caches.keys().then((k) => k.some((n) => n.startsWith('shell-')))`);
  return page;
}

async function shoot(page: Page, name: string) {
  if (!shots) return;
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shots, name), Buffer.from(data, 'base64'));
}

for (const [width, label] of [
  [1440, 'desktop'],
  [390, 'phone'],
] as const) {
  test(`at ${label} width, with the server gone, the app opens on the last chat at once and says it is catching up`, { skip }, async (t) => {
    const { srv, hash } = await server(t);
    const page = await openOnce(srv, hash, width);
    await srv.stop();
    servers.splice(servers.indexOf(srv), 1);
    // The address now takes every connection and never answers, so the launch's requests hang for good (the test
    // closes them at the end). The kept chat showing while they hang is what "doesn't wait on the network" means.
    const held: Socket[] = [];
    const hole = listen((c) => {
      held.push(c);
    });
    after(() => {
      for (const c of held) c.destroy();
      hole.close();
    });
    await new Promise<void>((ok) => hole.listen(Number(new URL(srv.base).port), '127.0.0.1', ok));
    // The installed app's start: /c/ with no address of its own.
    await page.send('Page.navigate', { url: `${srv.base}/c/` });
    await waitFor(page, 'the kept chat', said('hello from before'));
    assert.equal(await page.eval(chip), 'Catching up…');
    assert.equal(await page.eval('location.hash'), hash, "the app is at the kept chat's address");
    await until('a request to be held', () => held.length > 0);
    assert.ok(held.length > 0, 'the launch did ask the network, and was never answered');
    console.log(`# ${label}: the kept chat showed while ${held.length} connection(s) to the server were held open`);
    await shoot(page, `${label}-offline.png`);
    // It stays as it is, saying so, while there is no server.
    await holds('the chat stays as it is', async () => (await page.eval(chip)) === 'Catching up…' && (await page.eval(said('hello from before'))) === true, { ms: 500 });
    assert.equal(await page.eval(chip), 'Catching up…');
    assert.equal(await page.eval(said('hello from before')), true);
  });
}

test('with the server there, the kept chat shows first and the live one replaces it in place', { skip }, async (t) => {
  const { srv, hash, ticket } = await server(t);
  const page = await openOnce(srv, hash);
  // Hold the launch's sign-in check, so what shows before it answers is only what was kept.
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
    const real = window.fetch;
    window.letGo = null;
    window.fetch = (url, opts) => String(url).endsWith('api/me') && !window.letGo
      ? new Promise((ok) => (window.letGo = () => ok(real(url, opts)))) : real(url, opts);
  })()`,
  });
  await page.send('Page.navigate', { url: `${srv.base}/c/` });
  await waitFor(page, 'the kept chat', said('hello from before'));
  await waitFor(page, 'the held sign-in check', '!!window.letGo');
  assert.equal(await page.eval(chip), 'Catching up…');
  await srv.call(`/api/tickets/${ticket.id}/messages`, { text: 'said since', sendId: 'since-1' });
  await page.eval(`(() => { const b = document.querySelector('.composer textarea'); b.value = 'half typed'; b.dispatchEvent(new Event('input')); })()`);
  await page.eval('window.letGo()');
  await waitFor(page, 'the live chat', said('said since'));
  await waitFor(page, 'the chip to go', `!document.querySelector('.reconnecting')`);
  assert.equal(await page.eval(`document.querySelector('.composer textarea').value`), 'half typed', 'refreshed in place: the box keeps what was typed');
  assert.equal(await page.eval(`[...document.querySelectorAll('#log .msg.user')].filter((m) => m.textContent.includes('hello from before')).length`), 1, 'nothing drawn twice');
});

test('Back and Forward work after the app opened on its kept chat (#1854)', { skip }, async (t) => {
  const { srv, hash } = await server(t);
  const page = await openOnce(srv, hash);
  await page.send('Page.navigate', { url: `${srv.base}/c/` });
  await waitFor(page, 'the live chat', `${said('hello from before')} && !document.querySelector('.reconnecting')`);
  const nav = `import(new URL('navstack.js', location.href)).then((m) => 'back ' + m.canBack() + ', forward ' + m.canForward())`;
  const scheme = hash.replace(/\/t\/.*/, '');
  await page.eval(`(location.hash = ${JSON.stringify(scheme)}, undefined)`);
  await until('the scheme page', async () => (await page.eval(nav)) === 'back true, forward false');
  await page.eval(`(history.back(), undefined)`);
  await waitFor(page, 'the chat again', `location.hash === ${JSON.stringify(hash)}`);
  await until('the way forward again', async () => (await page.eval(nav)) === 'back false, forward true');
});

/** A second person in the scheme (Home is for someone in one), with the same password. */
async function signUpBob(srv: Booted, projectId: number) {
  const made = (await srv.call('/api/people', { name: 'Bob' })).data;
  const invited = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(invited.status, 200);
  assert.equal((await srv.call(`/api/projects/${projectId}/members`, { person: made.person.id })).status, 200);
}

const theirPc = { id: 'p1', kind: 'off', machine: 'their-pc', what: 'Their PC is off', why: '', since: 0, exact: true, act: null };
/** Keep each answer `which` (an expression on `url`) picks in `window.held` until its letGo(). Those to a path ending in `path` are `made` up: a test server has no computers' problems. */
const hold = (page: Page, which: string, path = 'api/machine-problems', made: unknown = [theirPc]) =>
  page.eval(`(() => {
    const real = window.fetch;
    window.held = [];
    window.fetch = async (at, opts) => {
      const url = String(at);
      const made = ${JSON.stringify(JSON.stringify(made))};
      const res = url.endsWith(${JSON.stringify(path)}) ? new Response(made, { headers: { 'Content-Type': 'application/json' } }) : await real(at, opts);
      if (${which}) await new Promise((letGo) => window.held.push({ url, letGo }));
      return res;
    };
  })()`);

test('signing out forgets the kept chat, and what was asked, so the next person signing in on that page keeps none of it', { skip }, async (t) => {
  const { srv, hash, ticket } = await server(t);
  const page = await openOnce(srv, hash);
  const asked = `import(new URL('base.js', location.href)).then((m) => Object.keys(m.keptAnswers(${ticket.project_id}, ${ticket.id})).length)`;
  assert.ok((await page.eval(asked)) > 0);
  // Your computers' problems reach an open page by its stream, so the one asked for is old by the next open (#3106).
  // The page asks after its stream's hello, which openOnce doesn't wait for (#3202).
  await waitFor(page, "the page to ask for your computers' problems", `performance.getEntriesByType('resource').some((r) => r.name.endsWith('/api/machine-problems'))`);
  // Asked again here, so an answer has been through the keeping by the time the kept ones are read.
  assert.equal(await page.eval(`import(new URL('base.js', location.href)).then(async (m) => (await m.api('api/machine-problems'), 'api/machine-problems' in m.keptAnswers(${ticket.project_id}, ${ticket.id})))`), false);
  // Answers still on their way at the sign-out, which come after it (#3202): a list, an open chat's news, your computers'
  // problems and a chat being opened. Held from before that chat exists, as an idle page may prefetch it by itself.
  await hold(page, String.raw`/\/events/.test(url) || (window.late && /api\/(projects|machine-problems)$/.test(url))`);
  const other = (await srv.call(`/api/projects/${ticket.project_id}/tickets`, { title: 'Other', message: 'a second chat' })).data;
  await until("the second chat's turn to end", async () => (await srv.call(`/api/tickets/${other.id}`)).data.ticket.status !== 'running');
  const row = `document.querySelector('a.thread-row[data-id="${other.id}"]')`;
  await waitFor(page, "the second chat's row", row);
  const theirs = `import(new URL('machine-problems.js', location.href)).then((m) => m.problems().map((p) => p.machine))`;
  await page.eval(`import(new URL('machine-problems.js', location.href)).then((m) => m.loadProblems())`);
  assert.deepEqual(await page.eval(theirs), ['their-pc']);
  await page.eval(`Promise.all(['base.js', 'core.js', 'machine-problems.js'].map((f) => import(new URL(f, location.href)))).then(([b, c, p]) => {
    window.late = [];
    window.late.push(b.api('api/projects'), c.loadEvents(${ticket.id}), p.loadProblems());
    ${row}.click();
    window.late.push(b.api('api/tickets/${other.id}/events')); // shares the chat's request, and has its answer just after it
  })`);
  for (const path of ['api/projects', 'api/machine-problems', `api/tickets/${ticket.id}/events`, `api/tickets/${other.id}/events`]) await waitFor(page, `${path} to be held`, `window.held.some((x) => x.url.includes('${path}'))`);
  await page.eval(`import(new URL('core.js', location.href)).then((m) => m.logout())`);
  assert.equal(await page.eval(`localStorage.getItem('cc-last-chat')`), null);
  assert.deepEqual(await page.eval(theirs), [], "nor their computers' problems");
  await page.eval(`(window.held.forEach((x) => x.letGo()), Promise.all(window.late).then(() => undefined))`);
  assert.equal(await page.eval(asked), 0);
  assert.deepEqual(await page.eval(theirs), []);
  assert.deepEqual(await page.eval(`[!!document.getElementById('login-form'), document.querySelectorAll('.navigating, .nav-dim, .route-error').length]`), [true, 0], 'the sign-in form stays, not dimmed');
  const chats = `import(new URL('core.js', location.href)).then((m) => [${ticket.id}, ${other.id}].filter((id) => m.cachedEvents(id)))`;
  assert.deepEqual(await page.eval(chats), [], 'no chat of theirs is drawn for the next person');
});

test('a sign-in that ran out forgets the chats read too, as signing out does (#3202)', { skip }, async (t) => {
  const { srv, hash, ticket } = await server(t);
  const page = await openOnce(srv, hash);
  const cached = `import(new URL('core.js', location.href)).then((m) => !!m.cachedEvents(${ticket.id}))`;
  assert.equal(await page.eval(cached), true);
  await page.eval(`localStorage.setItem('cc-home', '{"me":"Cara"}')`); // as a visit to Home leaves
  await page.send('Network.clearBrowserCookies');
  await page.eval(`import(new URL('base.js', location.href)).then((m) => m.api('api/me').catch(() => undefined)).then(() => undefined)`);
  await waitFor(page, 'the sign-in screen', `document.querySelector('#login-form:not([hidden])')`);
  assert.equal(await page.eval(cached), false);
  assert.equal(await page.eval(`localStorage.getItem('cc-home')`), null);
});

test("a Home answer that comes after a sign-out isn't the next person's (#3202)", { skip }, async (t) => {
  const { srv, hash, ticket } = await server(t);
  await signUpBob(srv, ticket.project_id);
  const page = await openOnce(srv, hash);
  await page.eval(`(location.hash = '#/home', undefined)`);
  await waitFor(page, "Cara's Home", `JSON.parse(localStorage.getItem('cc-home') ?? '{}').me === 'Cara'`);
  await hold(page, String.raw`/api\/home/.test(url)`);
  await page.eval(`import(new URL('home.js', location.href)).then((m) => { window.asked = m.refreshHome(); })`);
  await waitFor(page, "Cara's next answer to be held", 'window.held.length === 1');
  await page.eval(`import(new URL('core.js', location.href)).then((m) => m.logout())`);
  await page.eval(`(() => { const f = document.getElementById('login-form'); f.login.value = 'Bob'; f.password.value = ${JSON.stringify(PASSWORD)}; f.requestSubmit(); })()`);
  await waitFor(page, "Bob's own answer to be held", `!document.getElementById('login-form') && window.held.length > 1`);
  await page.eval(`(window.held[0].letGo(), window.asked)`);
  assert.equal(await page.eval(`localStorage.getItem('cc-home')`), null, "Cara's answer isn't kept as Bob's");
});

test("what waits on a person isn't drawn for the next one to sign in, a list still coming included (#3202)", { skip }, async (t) => {
  const { srv, hash, ticket } = await server(t);
  await signUpBob(srv, ticket.project_id);
  const page = await openOnce(srv, hash);
  // The same item waits on both. From `window.holding` on, every list waits for its letGo(): Cara's next one, then Bob's own.
  await hold(page, String.raw`window.holding && /\/inbox$/.test(url)`, '/inbox', { items: [{ key: 'made-up', kind: 'quiet', ticketId: ticket.id, at: Date.now() }] });
  const inbox = `import(new URL('inbox.js', location.href))`;
  const counts = `['.inbox-strip .count', '[data-scheme-inbox="${ticket.project_id}"] .need'].map((at) => document.querySelector(at)?.textContent ?? null)`;
  const told = `performance.getEntriesByType('resource').filter((r) => r.name.endsWith('/seen-items')).length`;
  await page.eval(`${inbox}.then((m) => m.refreshInbox())`);
  await waitFor(page, "Cara's item, on the strip and the scheme's pill, and the server told it was seen", `(${counts}).join() === '1,1' && ${told} > 0`);
  await page.eval(`(window.holding = true, ${inbox}.then((m) => { window.asked = m.refreshInbox(); }))`);
  await waitFor(page, "Cara's next list to be held", 'window.held.length === 1');
  await page.eval(`import(new URL('core.js', location.href)).then((m) => m.logout())`);
  await page.eval(`(() => { const f = document.getElementById('login-form'); f.login.value = 'Bob'; f.password.value = ${JSON.stringify(PASSWORD)}; f.requestSubmit(); })()`);
  await waitFor(page, "Bob's own list to be held, the scheme drawn", `window.held.length > 1 && !!document.querySelector('.inbox-strip')`);
  assert.deepEqual(await page.eval(counts), [null, null], "Cara's item isn't in Bob's first paint");
  await page.eval(`(window.held[0].letGo(), window.asked)`);
  assert.deepEqual(await page.eval(counts), [null, null], "nor does Cara's late list bring it");
  const before = await page.eval(told);
  await page.eval(`(window.holding = false, window.held.forEach((x) => x.letGo()))`);
  await waitFor(page, "Bob's own item, and the server told Bob saw it", `(${counts}).join() === '1,1' && ${told} > ${before}`);
});

test('signed out, the top bar has no usage meter or chips (#1439); signing back in brings them back with no reload', { skip }, async (t) => {
  const { srv, hash } = await server(t);
  const page = await openOnce(srv, hash);
  const seen = `({ chips: document.querySelectorAll('.topbar .meters .ci-chip, .topbar .meters .status-chip, .topbar .meters .releases-chip').length, usage: !!document.querySelector('.topbar .meters .usage:not([hidden])') })`;
  await waitFor(page, "the stream's hello", 'window.hellos > 0');
  await page.eval(`import(new URL('core.js', location.href)).then((m) => m.renderUsage({ weekly: { utilization: 0.44, resetsAt: Date.now() + 36e5 } }))`);
  await waitFor(page, 'the chips and meter', `${seen}.chips === 3 && ${seen}.usage`);
  await page.eval(`import(new URL('core.js', location.href)).then((m) => m.logout())`);
  assert.deepEqual(await page.eval(seen), { chips: 0, usage: false }, 'the login screen shows none');
  await shoot(page, 'signed-out.png');
  await page.eval('window.hellos = 0');
  await page.eval(`(() => { const f = document.getElementById('login-form'); f.login.value = 'Cara'; f.password.value = ${JSON.stringify(PASSWORD)}; f.requestSubmit(); })()`);
  await waitFor(page, 'the chips back', `${seen}.chips === 3`);
  await waitFor(page, "the new stream's hello", 'window.hellos > 0'); // a hello after the usage below hid it under load
  // The sign-in redraws the top bar as it settles, so a meter drawn once can be wiped: draw it again until it shows.
  await waitFor(page, 'the meter back', `import(new URL('core.js', location.href)).then((m) => (m.renderUsage({ weekly: { utilization: 0.44, resetsAt: Date.now() + 36e5 } }), ${seen}.usage))`);
  await shoot(page, 'signed-in-again.png');
});

test("a ship reaches an open app out of sight: a visible page stays, the next navigation loads the new version from the worker's kept files", { skip }, async () => {
  // A copy of the repo to ship into, so the change to public/ stays out of this checkout.
  const repo = join(import.meta.dirname, '..');
  // It sits where the compile cache expects it (repoCopy): at any other path its boot compiles the whole app again, and
  // under load that boot ran past the 20 s the server has to name its port (#1895).
  const base = mkdtempSync(join(tmpdir(), 'ship-'));
  after(() => rmSync(base, { recursive: true, force: true }));
  const { copy, env } = repoCopy(base);
  cpSync(repo, copy, { recursive: true, filter: (src) => !/[/\\](\.git|node_modules)$/.test(src) });
  const srv = await bootServer({ script: join(copy, 'server.ts'), env });
  servers.push(srv);
  browser ??= await launch(bin!);
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1280, height: 800 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/c/` });
  const version = `document.querySelector('meta[name="citadel-version"]').content`;
  await waitFor(page, 'the page', `!!document.querySelector('.topbar')`);
  const v1 = await page.eval(version);
  // The worker's first install fetches every shell file from a server that has just booted: wait for it to be done, as
  // openOnce does, not on a 10 s poll (under load the install alone took longer: #1473).
  await page.eval(`navigator.serviceWorker.ready.then(() => undefined)`);
  await waitFor(page, 'the kept files', `caches.keys().then((k) => k.join() === 'shell-${v1}')`);
  await page.eval('window.beforeTheShip = true');

  appendFileSync(join(copy, 'public', 'style.css'), '\n/* shipped */\n');
  srv.proc.kill('SIGHUP');
  const shipped = Date.now();
  // A page you are looking at never refreshes by itself (#1256): give the stream's hello time to land, then check it stayed.
  await new Promise((done) => setTimeout(done, 7000));
  assert.equal(await page.eval('window.beforeTheShip'), true, 'a visible page does not reload on its own');
  // Held on the old version by unsent words, it says a page only the new one has needs a reload (#3071).
  await page.eval(`(() => { const t = document.createElement('textarea'); t.dataset.draft = ''; t.value = 'unsent'; document.getElementById('app').append(t); location.hash = '#/p/1/only-in-the-new-version'; })()`);
  await waitFor(page, 'it to say so', `document.querySelector('.route-error[role=alert] button')?.textContent === 'Reload' && location.hash === '#/p/1/only-in-the-new-version'`);
  assert.equal(await page.eval('window.beforeTheShip'), true, 'the reload is a click away, not taken');
  await page.eval(`location.hash = '#/settings'`);
  await waitFor(page, 'the new version', `!window.beforeTheShip && document.querySelector('meta[name="citadel-version"]')?.content !== ${JSON.stringify(v1)}`);
  const v2 = await page.eval(version);
  console.log(`# the open app was on the new version ${Date.now() - shipped} ms after the ship`);
  assert.equal(v2, (await fetch(`${srv.base}/c/`)).headers.get('x-front-version'), 'the page is the version the server now runs');
  await waitFor(page, 'only the new files kept', `caches.keys().then((k) => k.join() === 'shell-${v2}')`);
  assert.equal(await page.eval(`fetch('style.css').then((r) => r.text()).then((t) => t.includes('/* shipped */'))`), true);
  assert.equal(await page.eval('navigator.serviceWorker.controller?.state'), 'activated');
});
