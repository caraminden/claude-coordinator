import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installCheck, installProblems } from '../src/pwa-check.ts';

/** A contraption serving these paths and its two icons (others 404). */
const app = (files: Record<string, string | object>) => async (path: string) => {
  files = { '/apps/toc/i192.png': 'png', '/apps/toc/i512.png': 'png', ...files };
  return path in files ? new Response(typeof files[path] === 'string' ? (files[path] as string) : JSON.stringify(files[path])) : new Response('no', { status: 404 });
};
const page = (link: string) => `<!doctype html><head><meta charset="utf-8">${link}<title>x</title></head>`;
/** What Chrome needs besides identity: a name, an installable display, 192 and 512 px PNG icons. */
const installable = {
  name: 'ToC',
  display: 'standalone',
  icons: [
    { src: '/apps/toc/i192.png', sizes: '192x192', type: 'image/png' },
    { src: '/apps/toc/i512.png', sizes: '512x512', type: 'image/png' },
  ],
};
const good = { ...installable, id: '/apps/toc/', start_url: '/apps/toc/', scope: '/apps/toc/' };

test('a contraption with its own id and scope under /apps/<name>/ installs as its own app', async () => {
  assert.deepEqual(await installProblems('toc', app({ '/apps/toc/': page('<link rel="manifest" href="manifest.webmanifest" crossorigin="use-credentials">'), '/apps/toc/manifest.webmanifest': good })), []);
  // Theory of Crafting's shape: the manifest in a subfolder, relative paths resolved against it.
  assert.deepEqual(await installProblems('toc', app({ '/apps/toc/': page("<link crossorigin=use-credentials href='web/m.json' rel=manifest>"), '/apps/toc/web/m.json': { ...installable, id: '/apps/toc/', start_url: '../', scope: '../' } })), []);
  // A <base href> moves what the link is relative to.
  assert.deepEqual(await installProblems('toc', app({ '/apps/toc/': page('<base href="/apps/toc/web/"><link rel="manifest" href="m.json">'), '/apps/toc/web/m.json': good })), []);
  assert.match((await installProblems('toc', app({ '/apps/toc/': page('<base href="/"><link rel="manifest" href="manifest.webmanifest">') })))[0], /points outside/);
  // No id: it is start_url, which is the app's.
  assert.deepEqual(await installProblems('toc', app({ '/apps/toc/': page('<link rel="manifest" href="m.json">'), '/apps/toc/m.json': { ...installable, start_url: './', scope: './' } })), []);
});

test("a root-absolute manifest link, which loads Citadel's manifest, is a problem", async () => {
  const [p] = await installProblems('toc', app({ '/apps/toc/': page('<link rel="manifest" href="/manifest.webmanifest">') }));
  assert.match(p, /points outside \/apps\/toc\/.*make it relative/);
});

test("an id or scope that isn't the app's own is a problem, as is a start_url outside the scope", async () => {
  const withManifest = (m: object) => installProblems('toc', app({ '/apps/toc/': page('<link rel="manifest" href="m.json">'), '/apps/toc/m.json': m }));
  // Citadel's id "/": Chrome takes it for Citadel.
  assert.match((await withManifest({ ...good, id: '/' })).join('\n'), /id resolves to \/, not under \/apps\/toc\//);
  // A relative id resolves against the origin, not the manifest: "./" is "/" too.
  assert.match((await withManifest({ ...good, id: './' })).join('\n'), /id resolves to \/,/);
  assert.match((await withManifest({ ...good, scope: '/' })).join('\n'), /scope resolves to \/, not under/);
  assert.match((await withManifest({ ...good, scope: '/apps/toc/x/' })).join('\n'), /start_url \/apps\/toc\/ is outside its scope/);
  // No id and a start_url off the app (or another origin, which falls back to the page): id and scope follow.
  assert.equal((await withManifest({ ...installable, start_url: '/' })).length, 2);
  assert.deepEqual(await withManifest({ ...installable, start_url: 'https://elsewhere.example/', scope: './' }), []);
});

test('a manifest link that sends no login is a problem only when the manifest fails without one', async () => {
  const problems = (attr: string, anonymous: (path: string) => Promise<Response> | null) => installCheck('toc', app({ '/apps/toc/': page(`<link rel="manifest" href="m.json" ${attr}>`), '/apps/toc/m.json': good }), anonymous).then((r) => r.problems);
  const refuses = async () => new Response('who are you?', { status: 401 });
  // Chrome sends no cookies for either of these, even on the same origin.
  for (const attr of ['', 'crossorigin', 'crossorigin="anonymous"']) {
    const found = await problems(attr, refuses);
    assert.equal(found.length, 1, attr);
    assert.match(found[0], /m\.json answered 401 to a request with no login.*crossorigin="use-credentials"/);
  }
  assert.match((await problems('', async () => new Response('<form>sign in</form>')))[0], /isn't JSON to a request with no login/);
  for (const attr of ['crossorigin="use-credentials"', 'crossorigin=use-credentials', "crossorigin = 'USE-CREDENTIALS'"]) assert.deepEqual(await problems(attr, refuses), [], attr);
  assert.deepEqual(await problems('', async () => Response.json(good)), [], 'the app answers anyone');
  assert.deepEqual(await problems('', () => null), [], 'the attribute would change nothing');
});

test('no manifest link, a page or manifest that fails, or a manifest that is not JSON, is said plainly', async () => {
  assert.match((await installProblems('toc', app({ '/apps/toc/': page('') })))[0], /no <link rel="manifest">/);
  assert.match((await installProblems('toc', app({})))[0], /\/apps\/toc\/ answered 404/);
  assert.match((await installProblems('toc', app({ '/apps/toc/': page('<link rel="manifest" href="m.json">') })))[0], /m\.json answered 404/);
  assert.match((await installProblems('toc', app({ '/apps/toc/': page('<link rel="manifest" href="m.json">'), '/apps/toc/m.json': '{nope' })))[0], /isn't JSON/);
});

test('what else Chrome needs to offer Install: a name, an installable display, and 192 and 512 px PNG icons that load', async () => {
  const withManifest = (m: object, files = {}) => installProblems('toc', app({ '/apps/toc/': page('<link rel="manifest" href="m.json">'), '/apps/toc/m.json': m, ...files }));
  // Theory of Crafting before its PNGs (2026-11-05): one SVG, sizes "any". Android offers no Install for it.
  const svgOnly = await withManifest({ ...good, icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' }] });
  assert.equal(svgOnly.length, 2);
  assert.match(svgOnly[0], /no PNG icon of at least 192x192/);
  assert.match(svgOnly[1], /no PNG icon of at least 512x512/);
  // A bigger PNG serves for a smaller size; a maskable-only icon doesn't count.
  assert.deepEqual(await withManifest({ ...good, icons: [{ src: 'i512.png', sizes: '512x512' }] }), []);
  assert.match((await withManifest({ ...good, icons: [...good.icons.slice(0, 1), { src: 'i512.png', sizes: '512x512', purpose: 'maskable' }] })).join('\n'), /512x512/);
  // Listed, but the app doesn't serve it.
  assert.match((await withManifest({ ...good, icons: [...good.icons.slice(0, 1), { src: 'gone.png', sizes: '512x512' }] })).join('\n'), /512 px icon \/apps\/toc\/gone\.png answered 404/);
  assert.match((await withManifest({ ...good, name: undefined })).join('\n'), /no name or short_name/);
  assert.match((await withManifest({ ...good, name: ' ' })).join('\n'), /no name or short_name/);
  assert.match((await withManifest({ ...good, display: 'browser' })).join('\n'), /display is "browser"/);
});

test('the check also names the icon to register: its first PNG icon that loads, as a path from its base (#418)', async () => {
  const check = (m: object, files = {}) => installCheck('toc', app({ '/apps/toc/': page('<link rel="manifest" href="m.json">'), '/apps/toc/m.json': m, ...files }));
  assert.deepEqual(await check(good), { problems: [], icon: '/i192.png', statics: ['/m.json', '/i192.png', '/i512.png'] });
  // Only the manifest and image files under the app: not an icon that's a route, nor one served from elsewhere.
  assert.deepEqual((await check({ ...good, icons: [{ src: '/apps/toc/api/x', sizes: '192x192' }, { src: '/apps/other/i.png', sizes: '192x192' }, { src: 'i.svg' }] })).statics, ['/m.json', '/i.svg']);
  // The 192 doesn't load: the 512 serves, and the 192's problem stays.
  const gone = await check({
    ...good,
    icons: [
      { src: 'gone.png', sizes: '192x192' },
      { src: 'i512.png', sizes: '512x512' },
    ],
  });
  assert.equal(gone.icon, '/i512.png');
  assert.match(gone.problems.join('\n'), /192 px icon \/apps\/toc\/gone\.png answered 404/);
  // An SVG alone, an icon served elsewhere, or no manifest: nothing to register.
  assert.equal((await check({ ...good, icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' }] })).icon, null);
  assert.equal((await check({ ...good, icons: [{ src: 'https://elsewhere.example/i.png', sizes: '512x512' }] })).icon, null);
  assert.deepEqual((await installCheck('toc', app({ '/apps/toc/': page('') }))).icon, null);
});

test('a home page that did not answer is marked unchecked, not a lack (#1199)', async () => {
  const r = await installCheck('x', async () => new Response('busy', { status: 503 }));
  assert.match(r.unchecked ?? '', /answered 503/);
  assert.equal((await installCheck('x', async () => new Response('<title>no manifest</title>'))).unchecked, undefined, 'a real lack is not unchecked');
});
