// Your computers' problems, fixed from Needs you (#3106), in a real browser: the real page, its server played in the page (page-stub.ts).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, launch, serveApp, skipMessage, waitFor, type App, type Browser, type Page } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;
let app: App;
let browser: Browser;
let page: Page;

const since = Date.now() - 3_600_000;
const entry = (o: object) => ({
  kind: 'failed',
  machine: 901,
  name: 'my-pc',
  also: [],
  work: 'turns',
  since,
  exact: true,
  details: null,
  busy: null,
  waits: null,
  counts: true,
  short: 'x',
  done: 'Minions start on my-pc again.',
  still: 'Minions still wait there for',
  clears: null,
  fixed: '',
  act: null,
  why: 'why',
  ...o,
});
const signin = entry({ id: 'm:901:signin', kind: 'signin', what: 'Your minions can’t sign in to Claude on my-pc', act: { kind: 'signin', label: 'Sign in', rounds: 2 }, fixed: 'Signed in.', clears: 'the sign-in' });
const selftest = entry({ id: 'm:901:selftest', what: 'No minion of yours starts on my-pc', act: { kind: 'test', label: 'Run the self-test' }, fixed: 'Passed.', clears: 'the self-test', details: 'HRESULT 0x80070005' });
const refused = entry({ id: 'github:8', kind: 'github', work: 'ci', what: 'Delve’s CI can’t run on your 2 computers', waits: { who: 'other', text: 'Waits for Josh' }, counts: false });
const role = { on: false, status: 'off', projects: [], caps: {} };
const machine = {
  id: 901,
  name: 'my-pc',
  owner_id: 1,
  mine: true,
  online: true,
  status: 'online',
  reason: '',
  roles: [{ ...role, role: 'turns', on: true }],
  token_showable: true,
  report: { os: 'windows' },
  last_seen_at: Date.now(),
  vms: [],
  worker: {
    on: true,
    here: true,
    host: 'my-pc',
    seen: Date.now(),
    signs: true,
    wsl: true,
    signed_in: true,
    github: true,
    accounts: [
      { n: 1, there: 'expired' },
      { n: 2, there: 'expired' },
    ],
    signin: null,
    test: null,
  },
};

// ?pcs= is the list the page starts with. A press on the computer waits for window.answer(ok).
const STUB = pageStub(
  `
  window.ready = true;
  me.id = 1;
  const asked = new URLSearchParams(location.search);
  window.pcs = JSON.parse(asked.get('pcs') ?? '[]');
  window.rows = ${JSON.stringify([machine])};
  window.posts = [];
  window.events = JSON.parse(asked.get('events') ?? '[]');
  const schemes = [{ id: 1, name: 'Delve', inbox: 0, icon: null }, { id: 2, name: 'Elsewhere', inbox: 0, icon: null }];
  const taskmaster = (id) => ({ id: id * 100, project_id: id, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 });
  async function route(path, url, init) {
    if (path.endsWith('/inbox')) window.inboxReads++;
    if (path === 'api/projects') return reply(200, schemes);
    if (path === 'api/home') return reply(200, { items: [], tickets: [], schemes: [], seen: {}, days: [], broken: window.brokenRows ?? [], me: 'Cara' });
    if (path === 'api/machines') return window.failRows ? reply(500, { error: 'down' }) : reply(200, window.rows);
    if (path === 'api/machine-problems') return reply(200, window.pcs);
    let m;
    if ((m = path.match(/^api\\/projects\\/(\\d+)$/))) return reply(200, { project: { ...schemes[m[1] - 1], instructions: '' }, coordinator: taskmaster(Number(m[1])), tickets: [], dismissed: 0, seen: {}, person_notes: {}, pins: [] });
    if ((m = path.match(/^api\\/tickets\\/(\\d+)$/))) return reply(200, { ticket: taskmaster(Number(m[1]) / 100) });
    if (/^api\\/tickets\\/\\d+\\/events$/.test(path)) return reply(200, url.search.includes('after=') ? [] : { events: window.events, tasks: [], more: false });
    if (/^api\\/tickets\\/\\d+\\/answer$/.test(path)) return reply(200, taskmaster(1));
    if (!path.startsWith('api/machines/901/')) return;
    if (path.endsWith('/token')) return reply(200, { token: 'tok-901', agent_url: 'https://citadel.test/agent' });
    if ((init?.method ?? 'GET') === 'GET') return reply(200, { link: { id: window.rows[0].worker.signin?.id, url: 'https://claude.com/x' } });
    window.posts.push([path.split('/901/')[1], init.body ? JSON.parse(init.body) : null]);
    const yes = await new Promise((r) => (window.answer = r));
    window.answer = null;
    return yes ? reply(200, { machine: window.rows[0] }) : reply(409, { error: 'It went offline.' });
  }
`,
  { open: true, hello: true },
);

/** The strip's part for your computers. */
const strip = `document.querySelector('.inbox-strip .mprobs')`;
const at = (id: string) => `${strip}.querySelector('.mprob[data-id="${id}"]')`;
const said = (id: string) => page.eval<string>(`${at(id)}?.innerText ?? ''`);
const click = (id: string, n = 0) => page.eval(`${at(id)}.querySelectorAll('.mprob-act')[${n}].click()`);
const wait = (what: string, expression: string) => waitFor(page, what, `(() => { try { return !!(${expression}); } catch { return false; } })()`);
const answer = async (yes: boolean) => (await wait('the request', 'window.answer'), page.eval(`window.answer(${yes})`));
/** The server's list or the computer's sign-in changed, told over the page's stream. */
const told = (js: string) => page.eval(`(() => { ${js}; es.onmessage({ data: JSON.stringify({ type: 'machines', machines: window.rows, problems: window.pcs }) }); })()`);

async function open(problems: object[], hash = '#/p/1', { width = 1440, events = [] as object[] } = {}) {
  page = await browser.page(`${app.base}?pcs=${encodeURIComponent(JSON.stringify(problems))}&events=${encodeURIComponent(JSON.stringify(events))}${hash}`, { width, height: 900 });
  await wait('the page', `document.querySelector('.inbox-strip, .home-main, #home, .needs-line, #machine-to-fix')`);
}

before(async () => {
  if (skip) return;
  app = await serveApp({ stub: STUB });
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await app?.close();
});

test('three causes are three entries on top of Needs you, in every scheme; two count, and Home counts the same two', { skip }, async () => {
  for (const scheme of [1, 2]) {
    await open([signin, selftest, refused], `#/p/${scheme}`);
    await wait('the entries', `${strip}?.querySelectorAll('.mprob').length === 3`);
    assert.equal(await page.eval(`document.querySelector('.inbox-rows').firstElementChild === ${strip}`), true, 'on top');
    assert.match(await said('m:901:selftest'), /^No minion of yours starts on my-pc[\s\S]*since .* P[SD]T/);
    assert.match(await said('github:8'), /Waits for Josh/);
    assert.equal(await page.eval(`${at('github:8')}.querySelectorAll('.mprob-act').length`), 0, 'nothing to press');
    assert.equal(await page.eval(`document.querySelector('.home-fix-count').textContent`), '2');
  }
  assert.doesNotMatch(await said('m:901:selftest'), /HRESULT/);
  await page.eval(`${at('m:901:selftest')}.querySelector('.mprob-link').click()`);
  assert.match(await said('m:901:selftest'), /HRESULT 0x80070005/);
});

test('with nothing wrong nothing is added; what only waits for someone else opens nothing and counts nothing', { skip }, async () => {
  await open([]);
  assert.equal(await page.eval(`document.querySelectorAll('.mprob').length`), 0);
  assert.equal(await page.eval(`document.querySelector('.home-fix-count').hidden`), true);
  assert.equal(await page.eval(`document.querySelector('.needs-line').hidden`), true);
  await open([refused]);
  await wait('the strip', `document.querySelector('.inbox-toggle')`);
  assert.equal(await page.eval(`document.querySelector('.inbox-toggle').getAttribute('aria-expanded')`), 'false');
  assert.equal(await page.eval(`document.querySelector('.home-fix-count').hidden`), true);
  await open([refused], '#/p/1/machines');
  await wait('the page says so', `/Nothing for you to do/.test(document.querySelector('#machine-to-fix').textContent)`);
});

test('a press shows at once, then says Fixed and what still blocks that work, then goes', { skip }, async () => {
  await open([signin, selftest]);
  await wait('the entries', `${at('m:901:selftest')}`);
  await click('m:901:selftest');
  assert.match(await said('m:901:selftest'), /Testing, about a minute/, 'in the click itself');
  await wait('the request', 'window.answer');
  await page.eval(`window.pcs = [${JSON.stringify(signin)}]`);
  await answer(true);
  await wait('fixed', `/Passed. Minions still wait there for the sign-in./.test(${at('m:901:selftest')}?.innerText)`);
  await wait('gone', `!${at('m:901:selftest')}`);
  assert.deepEqual(await page.eval('window.posts'), [['self-test', null]]);
});

test('a refused press puts the button back and offers to try again', { skip }, async () => {
  await open([selftest]);
  await wait('the entry', `${at('m:901:selftest')}`);
  await click('m:901:selftest');
  await answer(false);
  await wait('the button back', `${at('m:901:selftest')}.querySelector('.mprob-act')`);
  await wait('a retry', `[...document.querySelectorAll('button')].some((b) => /retry|try again/i.test(b.textContent))`);
});

test('signing in happens there: link, code kept over a redraw, then the second account starts by itself', { skip }, async () => {
  await open([signin, selftest]);
  await wait('the entry', `${at('m:901:signin')}`);
  await click('m:901:signin');
  assert.match(await said('m:901:signin'), /Sign-in 1 of 2[\s\S]*Starting Claude Code/);
  await wait('the request', 'window.answer');
  await page.eval(`window.rows[0].worker.signin = { id: 's1', n: 1, step: 'link', why: null }`);
  await answer(true);
  const box = `${at('m:901:signin')}?.querySelector('input')`;
  await wait('the code box', box);
  await page.eval(`(() => { const i = ${box}; i.focus(); i.value = 'half-'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await told('');
  assert.deepEqual(await page.eval(`[${box}.value, document.activeElement === ${box}]`), ['half-', true]);
  await told(`window.rows[0].worker.accounts[0].there = 'in'; window.rows[0].worker.signin = { id: 's1', n: 1, step: 'done', why: null }; window.pcs = [{ ...window.pcs[0], act: { ...window.pcs[0].act, rounds: 1 } }, window.pcs[1]]`);
  await wait('the second', `/Sign-in 2 of 2/.test(${at('m:901:signin')}?.innerText)`);
  await wait('its request', 'window.posts.length === 2');
  assert.deepEqual(await page.eval('window.posts'), [
    ['claude-signin', { account: 1 }],
    ['claude-signin', { account: 2 }],
  ]);
});

test('the strip opens by itself; shut, it stays shut over a reload until a new problem comes', { skip }, async () => {
  const shown = `document.querySelector('.inbox-toggle').getAttribute('aria-expanded')`;
  await open([signin]);
  await wait('open', `${shown} === 'true'`);
  await page.eval(`document.querySelector('.inbox-toggle').click()`);
  await wait('shut', `${shown} === 'false'`);
  await page.eval(`void location.reload()`);
  await wait('the reload', `performance.getEntriesByType('navigation')[0].type === 'reload'`);
  await wait('the count', `document.querySelector('.home-fix-count').textContent === '1'`);
  assert.equal(await page.eval(shown), 'false');
  await told(`window.pcs = ${JSON.stringify([signin, selftest])}`);
  await wait('open again', `${shown} === 'true'`);
  // Shut on both. A computer that slept and woke has its old ones back; the same trouble with a later start is a new problem.
  await page.eval(`document.querySelector('.inbox-toggle').click()`);
  await wait('shut on both', `${shown} === 'false'`);
  await told(`window.pcs = ${JSON.stringify([signin])}`);
  assert.equal(await page.eval(shown), 'false');
  await told(`window.pcs = ${JSON.stringify([signin, selftest])}`);
  assert.equal(await page.eval(shown), 'false', 'back with its old start');
  await told(`window.pcs = ${JSON.stringify([signin, { ...selftest, since: since + 60_000 }])}`);
  await wait('open for the new one', `${shown} === 'true'`);
  // Shut while one only waits for someone: it opens the strip once it is yours to fix, its start unchanged.
  const later = [signin, selftest].map((p) => ({ ...p, since: since + 60_000 }));
  await told(`window.pcs = ${JSON.stringify([later[0], { ...later[1], counts: false }])}`);
  await page.eval(`document.querySelector('.inbox-toggle').click()`);
  await wait('shut with it waiting', `${shown} === 'false'`);
  await told(`window.pcs = ${JSON.stringify(later)}`);
  await wait('open once it is yours', `${shown} === 'true'`);
});

test('a sign-in that comes or goes has the scheme’s own cards read again, as its card gives way to the entry', { skip }, async () => {
  await open([selftest]);
  await wait('the entry', `${at('m:901:selftest')}`);
  await page.eval('window.inboxReads = 0');
  await told(`window.pcs = ${JSON.stringify([selftest, refused])}`);
  assert.equal(await page.eval('window.inboxReads'), 0, 'another kind doesn’t');
  await told(`window.pcs = ${JSON.stringify([signin, selftest])}`);
  await wait('it is read', 'window.inboxReads === 1');
  await told(`window.pcs = ${JSON.stringify([selftest])}`);
  await wait('and again', 'window.inboxReads === 2');
});

test('what a button needs from its row opens under the entry', { skip }, async () => {
  const line = entry({ id: 'm:901:nosetup', kind: 'nosetup', what: 'Your minions can’t run on my-pc yet', act: { kind: 'role', label: 'Show the line', role: 'turns' } });
  await open([line]);
  await wait('the entry', `${at('m:901:nosetup')}`);
  await click('m:901:nosetup');
  await wait('the line to run there', `/tok-901/.test(${at('m:901:nosetup')}.querySelector('.mprob-more pre')?.innerText)`);
  assert.equal(await page.eval('location.hash'), '#/p/1');
});

test('on a phone one line over the chat names the first problem and opens the same list', { skip }, async () => {
  await open([signin, selftest], '#/p/1', { width: 390 });
  await wait('the line', `document.querySelector('.needs-line:not([hidden])')?.offsetHeight`);
  assert.match(await page.eval<string>(`document.querySelector('.needs-line').innerText`), /Needs you\s*2/);
  assert.equal(await page.eval(`document.querySelectorAll('.needs-line .mprob').length`), 0);
  await page.eval(`document.querySelector('.needs-line .inbox-toggle').click()`);
  await wait('the list', `document.querySelectorAll('.needs-line .mprob').length === 2`);
  await open([refused], '#/p/1', { width: 390 });
  await wait('the list has come', `document.querySelector('.inbox-toggle')`);
  assert.equal(await page.eval(`document.querySelector('.needs-line').hidden`), true, 'what only waits for Josh stays out of the chat');
});

test('Home and the Machines page show the same entries with their buttons, and the row there points up', { skip }, async () => {
  await open([signin, selftest, refused], '#/home');
  await wait('Home', `document.querySelectorAll('.home-broken .mprob').length === 3`);
  assert.equal(await page.eval(`document.querySelectorAll('.home-broken .mprob-act').length`), 2);
  await open([refused], '#/home');
  await wait('Home', `document.querySelector('.home-broken .mprob')`);
  await open([signin, selftest, refused], '#/p/1/machines');
  await wait('the page', `document.querySelectorAll('#machine-to-fix .mprob').length === 3`);
  assert.match(await page.eval<string>(`document.querySelector('#machine-to-fix').innerText`), /To fix · 2/);
  await wait('the row', `/2 to fix/.test(document.querySelector('.mrow[data-name="my-pc"]')?.innerText)`);
  assert.equal(await page.eval(`document.querySelectorAll('.mrow .mprob-act, .mrow .mrow-act').length`), 0);
  // What To fix doesn't hold keeps its button on the row.
  await told(`window.pcs = []; Object.assign(window.rows[0].worker, { image: { state: 'ready', text: '' }, passed: null, accounts: null })`);
  await wait('the row’s own button', `document.querySelector('.mrow[data-name="my-pc"] .mrow-act')`);
});

test('Home opens "Broken now" for a computer whose problem comes after the CI rows were drawn', { skip }, async () => {
  await open([], '#/home');
  await page.eval(`window.brokenRows = [{ scheme: { id: 1, name: 'Delve' }, what: 'main is red', since: Date.now(), who: { kind: 'minion', label: '#4', href: '#/p/1/t/4' } }]`);
  await page.eval(`(async () => { const h = await import(performance.getEntriesByType('resource').find((r) => r.name.includes('/home.js')).name); await h.refreshHome(); })()`);
  await wait('the CI row, shut', `document.querySelector('.home-broken') && !document.querySelector('.home-broken').open`);
  await told(`window.pcs = ${JSON.stringify([signin])}`);
  await wait('open', `document.querySelector('.home-broken').open && document.querySelector('.home-broken .mprob')`);
});

const card = `document.querySelector('.qcard.notice')`;
const inCard = (label: string) => `[...${card}.querySelectorAll('button')].find((b) => b.textContent === '${label}' && b.checkVisibility())`;
const notice = (how: string, { to = 'Cara', n = 2, on = 'my-pc' } = {}) => ({
  id: 5,
  ticket_id: 100,
  kind: 'question',
  created_at: Date.now(),
  data: JSON.stringify({ id: 'c1', questions: [], to, notice: `Claude sign-in expired: Account ${n} (two@example.com) on ${on}. Your turns carry on where a sign-in still works. To sign in again: ${how}.` }),
});
const ROW = 'its row on the Machines page';

test('the chat’s sign-in card runs the sign-in inside it, in step with its Needs you entry, then says signed in (#3106)', { skip }, async () => {
  await open([signin], '#/p/1', { events: [notice(ROW)] });
  await wait('its button', inCard('Sign in'));
  assert.equal(await page.eval(`${card}.querySelector('.qtitle a').getAttribute('href')`), '#/p/1/machines/my-pc');
  await page.eval(`${inCard('Sign in')}.click()`);
  const starting = (el: string) => `/Starting Claude Code/.test(${el}.innerText)`;
  assert.deepEqual(await page.eval(`[${starting(card)}, ${starting(at('m:901:signin'))}]`), [true, true], 'in the click itself, both');
  await wait('the request', 'window.answer');
  assert.deepEqual(await page.eval('window.posts'), [['claude-signin', { account: 2 }]], 'the account the card names, not the first expired');
  await page.eval(`window.rows[0].worker.signin = { id: 's1', n: 2, step: 'link', why: null }`);
  await answer(true);
  const box = `${card}.querySelector('input')`;
  await wait('the code box', box);
  assert.equal(await page.eval(`new Set([...document.querySelectorAll('.worker-login-code input')].map((i) => i.id)).size`), 2, 'an id each');
  await page.eval(`(() => { const i = ${box}; i.focus(); i.value = 'half-'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await told('');
  assert.deepEqual(await page.eval(`[${box}.value, document.activeElement === ${box}]`), ['half-', true]);
  await told(`window.rows[0].worker.accounts[1].there = 'in'; window.rows[0].worker.signin = { id: 's1', n: 2, step: 'done', why: null }; window.pcs = []`);
  await wait('it says so', `/Signed in\\./.test(${card}.innerText) && /· signed in/.test(${card}.innerText) && !${inCard('Sign in')}`);
  await wait('the entry too', `/Fixed/.test(${at('m:901:signin')}?.innerText)`);
  assert.equal(await page.eval(`(() => { document.querySelector('.inbox-strip .inbox-toggle').click(); return document.querySelector('.inbox-strip').classList.contains('open'); })()`), false, 'your own shut wins over the hold');
});

test('a refused start gives the card its button back; another account’s sign-in there holds it', { skip }, async () => {
  await open([signin], '#/p/1', { events: [notice(ROW)] });
  await wait('its button', inCard('Sign in'));
  await page.eval(`${inCard('Sign in')}.click()`);
  await answer(false);
  await wait('the button', `${inCard('Sign in')} && /It went offline/.test(document.body.innerText)`);
  await told(`window.rows[0].worker.signin = { id: 's2', n: 1, step: 'link', why: null }`);
  await wait('held', `${inCard('Sign in')}.disabled && /Account 1's sign-in is under way there/.test(${card}.innerText)`);
  await page.eval(`${inCard('Got it')}.click()`);
  await wait('put away', `!${inCard('Sign in')} && !/under way/.test(${card}.innerText)`);
});

test('a card for someone else, or for an account signed in to in Settings, has the link and no button; an old worker gives its command', { skip }, async () => {
  await open([], '#/p/1', { events: [notice(ROW, { to: 'Josh' })] });
  await wait('the link', `${card}?.querySelector('.qtitle a')`);
  assert.equal(await page.eval(`!!${inCard('Sign in')}`), false);
  await open([], '#/p/1', { events: [notice('Settings → Your account → Claude', { on: 'perigee' })] });
  await wait('the link', `${card}?.querySelector('.qtitle a')`);
  assert.deepEqual(await page.eval(`[${card}.querySelector('.qtitle a').getAttribute('href'), !!${inCard('Sign in')}]`), ['#/p/1/account?show=claude-login', false]);
  await open([], '#/p/1', { events: [notice(ROW)] });
  await wait('its button', inCard('Sign in'));
  await told('window.rows[0].worker.here = false');
  await wait('it is away', `/my-pc is offline or asleep/.test(${card}.innerText) && !${inCard('Sign in')}`);
  await told('window.rows[0].worker.here = true; window.rows[0].worker.signs = false');
  await wait('the command', `/signin 2/.test(${card}.querySelector('pre')?.innerText) && !${inCard('Sign in')}`);
});

test('on a phone the open list is shut by opening another chat', { skip }, async () => {
  await open([signin, selftest], '#/p/1', { width: 390 });
  await wait('the line', `document.querySelector('.needs-line:not([hidden])')?.offsetHeight`);
  const shown = `document.querySelector('.needs-line .inbox-toggle').getAttribute('aria-expanded')`;
  await page.eval(`document.querySelector('.needs-line .inbox-toggle').click()`);
  await wait('the list', `${shown} === 'true'`);
  await page.eval(`void (location.hash = '#/p/2')`);
  await wait('shut over the next chat', `${shown} === 'false' && !document.querySelector('.needs-line-list')`);
});

for (const [label, kind] of [
  ['See which', { kind: 'role', label: 'See which', role: 'tools' }],
  ['Fix', { kind: 'fix', label: 'Fix' }],
  ['Show the line', { kind: 'role', label: 'Show the line', role: 'turns' }],
] as const) {
  test(`“${label}” says so when the computer's row can't be read`, { skip }, async () => {
    await open([entry({ id: 'm:901:tools', kind: 'tools', what: 'A tool is missing on my-pc', act: kind })]);
    await wait('the entry', `${at('m:901:tools')}`);
    // A page that doesn't hold the row yet.
    await page.eval(`import('/base.js').then((m) => { m.view.machines = []; window.failRows = true; })`);
    await click('m:901:tools');
    await wait('it says so', `/Couldn’t read my-pc/.test(document.body.innerText)`);
  });
}
