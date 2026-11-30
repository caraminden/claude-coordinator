// The desktop app's link rule (desktop/route.cjs, #1186): Citadel's own pages stay in the window, on its own host.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { route } = createRequire(import.meta.url)('../desktop/route.cjs');
const START = new URL('https://citadel.zip/c/');
const go = (href: string) => route(href, START, ['cara.apps.webplatformisbestplatform.net']);

test('Citadel pages at its own address stay in the window', () => {
  assert.deepEqual(go('/c/#/p/2/t/1186'), { kind: 'here', url: 'https://citadel.zip/c/#/p/2/t/1186' });
});

test("an old-domain link opens here, on the app's address, keeping its path", () => {
  assert.deepEqual(go('https://cara.apps.webplatformisbestplatform.net/c/#/p/2/t/1?e=5'), { kind: 'here', url: 'https://citadel.zip/c/#/p/2/t/1?e=5' });
});

test('other sites, contraption hosts and mail go to the default browser', () => {
  assert.deepEqual(go('https://github.com/x'), { kind: 'browser', url: 'https://github.com/x' });
  assert.deepEqual(go('https://mandate.citadel.zip/'), { kind: 'browser', url: 'https://mandate.citadel.zip/' });
  assert.deepEqual(go('mailto:a@b.c'), { kind: 'browser', url: 'mailto:a@b.c' });
  assert.deepEqual(go('peek-auras://pair?code=1'), { kind: 'browser', url: 'peek-auras://pair?code=1' });
  for (const bad of ['ms-msdt:x', 'search-ms:query=a', 'ms-officecmd:x', 'file:///c:/x', 'data:text/html,x', 'vbscript:x', 'javascript:alert(1)', 'other-app://x']) {
    assert.deepEqual(go(bad), { kind: 'none' }, bad);
  }
});

test("an old-domain link carrying a login, or over http, is not taken as Citadel's", () => {
  assert.equal(go('https://u:p@cara.apps.webplatformisbestplatform.net/c/').kind, 'browser');
  assert.equal(go('http://cara.apps.webplatformisbestplatform.net/c/').kind, 'browser');
});

test('anything that is not a web or mail link is ignored', () => {
  for (const h of ['javascript:alert(1)', 'file:///C:/x']) assert.deepEqual(go(h), { kind: 'none' });
});

test('only a build under a launcher has one to point shortcuts at (#2274)', () => {
  const { launcherOf } = createRequire(import.meta.url)('../desktop/route.cjs');
  const installed = 'C:\\Users\\Cara\\AppData\\Local\\citadel\\citadel.exe';
  const has = (p: string) => p === installed;
  assert.equal(launcherOf('C:\\Users\\Cara\\AppData\\Local\\citadel\\versions\\11\\Citadel.exe', has), installed);
  // A test copy unzipped by hand: no launcher, so no shortcut to itself.
  assert.equal(launcherOf('C:\\Users\\Cara\\Downloads\\citadel-desktop-test(2)\\Citadel\\Citadel.exe', has), null);
});

test('a Citadel file or API address never loads into the main window (#2454)', () => {
  assert.equal(go('/c/api/tickets/5/file?path=a.png').kind, 'popup');
  assert.equal(go('https://cara.apps.webplatformisbestplatform.net/c/api/tickets/5/uploads/a.png').kind, 'popup');
  assert.equal(go('/c/#/f/5/a.png').kind, 'here');
});

test("the viewer's picture is not wrapped in a link that navigates (#2454)", async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../public/artifacts.js', import.meta.url), 'utf8');
  const at = src.indexOf("if (kind === 'image') {");
  const block = src.slice(at, src.indexOf("} else if (kind === 'video')", at));
  assert.ok(block.includes("h('img'"), 'the image branch was not found');
  assert.ok(!/h\('a'/.test(block), 'the image must not sit inside an anchor');
});

test("a /c/ link on a contraption's host (a request page's Back to Citadel) opens in the app on Citadel's host", () => {
  assert.deepEqual(go('https://peek.citadel.zip/c/#/p/2/t/9'), { kind: 'here', url: 'https://citadel.zip/c/#/p/2/t/9' });
  assert.deepEqual(go('https://mandate.citadel.zip/c/?next=%2Fapps%2Ftoc%2F'), { kind: 'here', url: 'https://citadel.zip/c/?next=%2Fapps%2Ftoc%2F' });
  // The app's own pages and a look-alike host still go to the browser.
  assert.equal(go('https://peek.citadel.zip/apps/peek/').kind, 'browser');
  assert.equal(go('https://peek.citadel.zip/').kind, 'browser');
  assert.equal(go('https://peek.evil.zip/c/#/p/2/t/9').kind, 'browser');
  assert.equal(go('https://u:p@peek.citadel.zip/c/').kind, 'browser');
});
