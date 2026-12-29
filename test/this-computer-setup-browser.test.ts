// Set up this PC on the Machines page (#3038) in a real browser: the real server and page, with the desktop app's bridge stood
// in for and this test in the script's place. The script itself: test/machine-lend.test.ts.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { JOIN_CODE } from '../src/machine-join.ts';
import { chromium, launch, skipMessage, type Browser, type Page } from './browser.ts';
import { bootServer, ok, tempRoot, until, type Booted } from './helpers.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const tmp = tempRoot('this-computer-setup-');
let srv: Booted;
let browser: Browser;
let page: Page;
const agent = new AbortController();

const BRIDGE = `
  window.pc = { names: JSON.parse(sessionStorage.names ?? '[]'), host: 'CARAS-LAPTOP', cpu: 4, memory: { used: 8e9, total: 32e9 }, startWithWindows: true, steadyFor: 36e5, upFor: 36e5, fix: null };
  window.asked = [];
  { const every = window.setInterval; window.setInterval = (f, ms, ...a) => every(f, ms === 5000 ? 500 : ms, ...a); } // the card's tick
  window.citadelDesktop = {
    app: 'electron', show() {}, savedLogin: async () => null, onTrayPause() {}, onTrayFix() {},
    thisPc: async () => ({ ...window.pc }),
    trayState: (s) => (window.tray = s),
    onFix: (cb) => (window.fixed = cb),
    setupPc: (who) => (window.asked.push(who), window.say('running', []), new Promise((r) => (window.ended = r))),
    restartPc: async () => (window.asked.push('restart'), false),
  };
  window.say = (state, steps, why = '') => (window.pc.fix = { name: '', setup: true, state, steps, why, at: Date.now() }, window.fixed?.(window.pc.fix), state === 'running' || window.ended?.(true), 1);
`;

before(async () => {
  if (skip) return;
  srv = await bootServer({ root: tmp.path('srv') });
  const project = ok(await srv.call('/api/projects', { name: 'Delve' })).id;
  browser = await launch(bin!);
  page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 390, height: 844 });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: BRIDGE });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${project}/machines` });
});
after(async () => {
  agent.abort();
  await browser?.close();
  await srv?.stop();
  await tmp.teardown();
});

const text = () => page.eval<string>(`document.getElementById('this-pc')?.innerText ?? ''`).catch(() => '');
const press = (label: string) => page.eval(`[...document.querySelectorAll('#this-pc button')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
async function shows(re: RegExp) {
  let seen = '';
  await until(
    String(re),
    async () => re.test((seen = await text())),
    undefined,
    () => seen,
  );
  return seen;
}
/** For a person to look at: SHOTS=<folder>. */
async function shot(name: string) {
  if (!process.env.SHOTS) return;
  await page.eval(`document.getElementById('splash')?.remove()`);
  for (const [w, h] of [
    [1440, 700],
    [390, 844],
  ]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await page.eval(`document.getElementById('this-pc')?.scrollIntoView({ block: 'center' }), new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const { data } = (await page.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
    writeFileSync(join(process.env.SHOTS, `${name}-${w}.png`), Buffer.from(data, 'base64'));
  }
}
/** The script's own words (tools/lend/lend.ps1). */
const ASK = "Windows is asking for permission, once: choose Yes in its window. It installs Git, the CI runner agent and WSL, and starts the agent with the PC. If you don't see it, look for a flashing shield on the taskbar.";
const NO = "Windows asked for a Yes and didn't get one, so Git, the CI part and WSL aren't on this PC. The PC is connected: press Try again and answer Yes for the rest.";
const step = (key: string, state = 'ok', words = key) => ({ key, state, text: words });
const say = (state: string, steps: object[], why = '') => page.eval(`window.say(${JSON.stringify(state)}, ${JSON.stringify(steps)}, ${JSON.stringify(why)})`);

test('a PC with no connection is set up from its card: a No, Try again, and the restart WSL needs', { skip }, async () => {
  await shows(/Not connected yet[\s\S]*Set up this PC/);
  await shot('1-offer');
  await press('Set up this PC');
  await until('the app was asked', () => page.eval<boolean>('window.asked.length === 1'));
  const code = await page.eval<string>('window.asked[0]');
  assert.match(code, JOIN_CODE);
  assert.match(await shows(/Setting up/), /0 of 7 done[\s\S]*Ask Windows for permission/);

  // The script's part: it joins with the code, and its agent connects.
  const post = (path: string, body: object, headers = {}) => fetch(`${srv.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const report = { host: 'CARAS-LAPTOP', os: 'windows', os_name: 'Windows 11', threads: 16, memory_gb: 32, agent: 11 };
  const { name, token } = (await (await post('/api/machines/join', { code, report })).json()) as { name: string; token: string };
  assert.equal(name, 'caras-laptop');
  const auth = { authorization: `Bearer ${token}` };
  await until('its row', () => page.eval<boolean>(`!!document.querySelector('.mrow[data-name="caras-laptop"]')`));
  assert.equal(await page.eval(`document.querySelector('.mrow').innerText.includes('Run its line')`), false, 'the app is at it: no line to run');
  const up = await fetch(`${srv.base}/api/machines/connect`, { method: 'GET', headers: auth, signal: agent.signal });
  assert.equal(up.status, 200);
  up.body!.pipeTo(new WritableStream()).catch(() => {});
  const mine = ok(await srv.call('/api/machines')).find((m: { name: string }) => m.name === name);
  assert.equal(mine.owner_id, ok(await srv.call('/api/me')).id, 'it belongs to whoever is signed in to the app');

  const joined = [step('reach'), step('node'), step('join'), step('agent')];
  await say('running', [...joined, step('ask', 'running', ASK)]);
  await shows(/4 of 7 done[\s\S]*Windows is asking for permission/);
  await shot('2-running');

  // No: it is connected, and Try again carries on with that connection, with no second code.
  await page.eval(`window.pc.names = ['${name}']`);
  await say('failed', [...joined, step('stopped', 'fail', NO)], NO);
  await shows(/Setup didn’t finish[\s\S]*didn't get one[\s\S]*Try again/);
  assert.equal(await page.eval(`document.querySelectorAll('.mrow-fix').length`), 0, 'the card has the one thing to do');
  await shot('3-no');
  await press('Try again');
  await until('asked again', () => page.eval<boolean>('window.asked.length === 2'));
  assert.equal(await page.eval('window.asked[1]'), name);

  // WSL wants a restart, which Citadel remembers when the app doesn't.
  const waits = [...joined, step('admin'), step('wsl', 'warn'), step('restart', 'warn')];
  await post('/api/machines/lend', { steps: [...joined, step('stopped', 'fail', NO)], done: true, app: true }, auth);
  await page.eval(`window.closed = 1, sessionStorage.names = '["${name}"]', location.reload()`);
  await until('the page, again', () => page.eval<boolean>(`!window.closed && !!document.getElementById('this-pc')`).catch(() => false));
  await shows(/didn't get one[\s\S]*Try again/); // the app was closed: Citadel remembers
  await post('/api/machines/lend', { steps: waits, done: true }, auth);
  await say('done', waits);
  await shows(/Almost there[\s\S]*Restart now[\s\S]*Later/);
  assert.doesNotMatch(await text(), /1 hour|Memory/, 'no pause times beside Later, nor meters');
  await shot('4-restart');
  await press('Restart now');
  await until('the restart', () => page.eval<boolean>(`window.asked.at(-1) === 'restart'`));
  await shows(/Restart now/); // Windows wouldn't: it can be pressed again
  await press('Later');
  await shows(/tray icon keeps a note/);
  await until('the tray', () => page.eval<boolean>(`window.tray?.word === 'Almost there'`));

  // Signed in again: the script runs by itself, outside the app.
  await page.eval(`Object.assign(window.pc, { fix: null, upFor: 0 })`);
  await shows(/Carrying on after the restart/);
  await post('/api/machines/lend', { steps: joined, done: false, resume: true }, auth);
  await shows(/4 of 7 done/);
  await post('/api/machines/lend', { steps: [...joined, step('done')], done: true, resume: true }, auth);
  await shows(/^Connected\n[^\n]*Setting up/); // its roles, one at a time, as after a paste: an ordinary card again
  await shot('5-done');
});

/** Press the card's button for a run while the app still holds its older failed one, let a tick read it, then have the app refuse. */
async function pressedAgain(name: string, older: object, running: RegExp) {
  await page.eval(`(() => {
    const run = { steps: [], why: 'The older reason.', state: 'failed', at: Date.now(), ...${JSON.stringify(older)} };
    window.pc.fix = run;
    const wait = () => new Promise((r) => (window.refuse = () => r(false)));
    window.citadelDesktop.setupPc = window.citadelDesktop.fixPc = wait;
    window.refuse = null;
    window.reads = 0;
    window.citadelDesktop.thisPc = async () => (window.reads++, { ...window.pc });
    window.fixed(run);
  })()`);
  await shows(/The older reason[\s\S]*Try again/);
  await page.eval(`(() => { [...document.querySelectorAll('#this-pc button')].find((b) => b.textContent === 'Try again').click(); window.reads = 0; })()`);
  await until('the app was asked', () => page.eval<boolean>('!!window.refuse'));
  await until('two ticks', () => page.eval<boolean>('window.reads >= 2')); // the first one's redraw is over by the second
  assert.match(await text(), running);
  await shot(`${name}-again`);
  await page.eval('window.refuse(), (window.reads = 0)');
  await until('two more', () => page.eval<boolean>('window.reads >= 2'));
  assert.match(await shows(/The app didn’t start it/), /Try again/);
  assert.doesNotMatch(await text(), /The older reason/);
  await shot(`${name}-refused`);
}

test('Try again after a failed setup shows the new try, then its own reason, not the older one the app still has', { skip }, async () => {
  await pressedAgain('6-setup', { name: '', setup: true }, /Setting up/);
});

test('Try again after a failed Fix it does the same', { skip }, async () => {
  agent.abort();
  await until('it offline', async () => !ok(await srv.call('/api/machines'))[0].online);
  await pressedAgain('7-fix', { name: 'caras-laptop' }, /Fixing it/);
});
