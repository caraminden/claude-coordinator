// public/slow-moments.js, the slow-load recorder (#1752), in a real browser (headless Chromium, test/browser.ts): a
// frozen tab, a slow request and a slow page opening each become one row with its split, and a report the server
// couldn't take is kept on the device and sent on the next load. The server side is test/slow-moments.test.ts.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, launch, serve, skipMessage, type App, type Browser, type Page } from './browser.ts';
import { until } from './wait.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const PUBLIC = join(import.meta.dirname, '..', 'public');
const RECORDER = readFileSync(join(PUBLIC, 'slow-moments.js'), 'utf8');
// The recorder's 2 s line and 5 s send-after-load turned down (its knob), so the waits below are a fraction of a second.
const SLOW = 300;
const SEND_AFTER = 200;
const TICK = 250; // the recorder's heartbeat
// The page is ready once that send has run and a heartbeat has passed since, so neither is inside what a test measures: on a
// loaded runner the send's first read of localStorage took 0.33 s. Timers of one length run in the order they were set, and
// the recorder sets its own first, in these same steps.
const READY = `addEventListener("load", () => setTimeout(() => setTimeout(() => setTimeout(() => { window.ready = true; }, ${TICK}), ${SEND_AFTER})))`;
const PAGE = `<!doctype html><meta charset="utf-8"><script>globalThis.citadelSlowKnobs = { slow: ${SLOW}, sendAfterLoad: ${SEND_AFTER} }</script><script src="/slow-moments.js"></script><script>${READY}</script><body><p>page</p></body>`;

// Three ways to hold the tab, each run from its own task: a script, a script that lays the page out, and a page slow to lay out itself.
const HOG = `
  const spin = (ms) => { const t = performance.now(); while (performance.now() - t < ms) {} };
  function busyWork() { citadelSlow.drew('everyone'); citadelSlow.drew('everyone'); spin(900); }
  function measures() {
    const box = document.body.appendChild(document.createElement('div'));
    box.innerHTML = '<p>words and words</p>'.repeat(3000);
    for (let t = performance.now(), w = 300; performance.now() - t < 900; w = 700 - w) { box.style.width = w + 'px'; box.offsetHeight; }
    box.remove();
  }
  // As the app does its work: resumed after a request, where a frame names only what fetched.
  async function openChat() { await fetch('/hog.js').then((r) => r.text()); drawAll(); }
  function drawAll() { const t = performance.now(); while (performance.now() - t < 900) drawOne(); }
  function drawOne() { spin(30); }
  function bigPage() { document.body.insertAdjacentHTML('beforeend', '<p>words <b>and</b> words</p>'.repeat(120_000)); }
`;

type Row = {
  at: number;
  kind: string;
  what: string;
  page: string;
  total: number;
  server: number | null;
  network: number;
  refused?: number | null;
  tab_ms: number;
  tab: string;
  held?: { by?: [string, number, number][]; script?: number; render?: number; busy?: number; other?: number; mostly?: [string, number]; drawn?: number; view?: string };
};
let app: App;
let browser: Browser;
let reports: { device: string; tab: string; moments: Row[] }[] = [];
let refuse = false;
let busyTries = 0; // how many times /api/busy still answers "busy, try again"
let since = 0; // when the open page was ready, by its own clock

before(async () => {
  if (skip) return;
  app = await serve((path, res) => {
    if (path === '/') return void res.writeHead(200, { 'content-type': 'text/html', 'document-policy': 'js-profiling, js-profiling-mode=lazy' }).end(PAGE);
    if (path === '/hog.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(HOG);
    if (path === '/slow-moments.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(RECORDER);
    // A request the server spends 400 ms on, as its stamp says: the answer itself comes 600 ms after it was asked (over SLOW).
    if (path === '/api/slow') return void setTimeout(() => res.writeHead(200, { 'server-timing': 'app;dur=400.0' }).end('{}'), SLOW + 300);
    // As src/front.ts refuses a read while the server waits for its disk, 400 ms after it was asked; then a good answer.
    if (path === '/api/busy') {
      const busy = busyTries-- > 0;
      return void setTimeout(() => res.writeHead(busy ? 503 : 200, { 'server-timing': `app;dur=${busy ? 400 : 20}` }).end(JSON.stringify(busy ? { error: 'busy', retry: true } : { ok: 1 })), busy ? 400 : 20);
    }
    if (/^\/[a-z-]+\.js$/.test(path) && existsSync(join(PUBLIC, path))) return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(readFileSync(join(PUBLIC, path)));
    if (path === '/api/slow-moments') {
      if (refuse) return void res.writeHead(503).end();
      const chunks: Buffer[] = [];
      res.req
        .on('data', (c: Buffer) => chunks.push(c))
        .on('end', () => {
          reports.push(JSON.parse(Buffer.concat(chunks).toString()));
          res.writeHead(202).end('{}');
        });
      return;
    }
    res.writeHead(404).end();
  });
  browser = await launch(bin!);
});

after(async () => {
  await browser?.close();
  await app?.close();
});

/** A page with the recorder running, its load moment past and its send after the load done (window.ready), so what follows is all a test does. */
async function open(): Promise<Page> {
  reports = [];
  const page = await browser.page(app.base);
  since = await page.eval(NOW);
  return page;
}
const NOW = 'Math.floor(performance.timeOrigin + performance.now())';
/** Reload with `source` run first, and wait for the page that has it: the old one is ready too until it goes. */
async function reloadWith(page: Page, source: string) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `${source}; window.reloaded = true;` });
  await page.eval('location.reload()');
  await until('the page came back', () => page.eval(`window.ready === true && window.reloaded === true`).catch(() => false));
  since = await page.eval(NOW);
}
/** The rows of a kind that began once the page was ready: a slow start on a loaded computer is a freeze too, but not the test's. */
const rows = (kind: string) => reports.flatMap((r) => r.moments).filter((m) => m.kind === kind && m.at >= since);
/** Go to `hash` and wait for its hashchange, which is when the recorder notes the page. */
const go = (hash: string) => `new Promise((r) => { addEventListener('hashchange', r, { once: true }); location.hash = '${hash}'; })`;
const SLOW_FETCH = `(async () => { const start = performance.now(); const res = await fetch('/api/slow'); globalThis.citadelSlow.request('GET', '/api/slow?x=1', start, res); })()`;

test('a tab frozen over the line is one row, nearly all of it tab time', { skip }, async () => {
  const page = await open();
  await page.eval(go('#/p/7/t/3'));
  await page.eval(`(() => { const t = performance.now(); while (performance.now() - t < ${SLOW + 600}) {} })()`);
  const [freeze] = await until('the freeze was reported', () => rows('freeze').length && rows('freeze'));
  assert.equal(freeze.page, '#/p/7/t/3');
  assert.ok(freeze.total > SLOW && freeze.tab_ms > SLOW, JSON.stringify(freeze));
  assert.equal(freeze.server, null);
  assert.match(reports[0].tab, /^[a-z0-9]{1,4}$/);
  assert.equal(freeze.tab, reports[0].tab);
});

test('a slow request splits into the server time it was stamped with and the network', { skip }, async () => {
  const page = await open();
  await page.eval(go('#/p/7'));
  const ask = page.eval(SLOW_FETCH);
  // Left while it was waiting: the wait still belongs to the page it was asked on.
  await page.eval(go('#/status'));
  await ask;
  const [req] = await until('the request was reported', () => rows('request').length && rows('request'));
  assert.equal(req.what, 'GET /api/slow');
  assert.equal(req.page, '#/p/7');
  assert.equal(req.server, 400);
  assert.ok(req.network > 0 && req.network < req.total - 400 + 1, JSON.stringify(req));
  assert.ok(req.tab_ms < 500, JSON.stringify(req));
});

const BUSY_READ = `(async () => { Math.random = () => 0.5; const { api } = await import('/base.js'); await api('/api/busy'); })()`; // the wait between tries is 1 s
/** The refused try (400 ms) and the page's wait after it (1 s) are the busy server's, not the network's, and the parts add up. */
function blamesTheServer(m: Row) {
  assert.ok(m.refused! + m.tab_ms >= 1390, JSON.stringify(m)); // a loaded computer's frozen stretch in it is the tab's
  assert.equal(m.server, 20, 'the answered try alone');
  assert.ok(Math.abs(m.refused! + m.server + m.network + m.tab_ms - m.total) < 1, JSON.stringify(m));
}

test('a read refused as busy and then answered puts the refused try and the wait after it on the server, not the network', { skip }, async () => {
  const page = await open();
  busyTries = 1;
  await page.eval(BUSY_READ);
  const req = await until('the request was reported', () => rows('request')[0]);
  assert.equal(req.what, 'GET /api/busy');
  blamesTheServer(req);
});

test('a page opening whose read was refused as busy says so too', { skip }, async () => {
  const page = await open();
  busyTries = 1;
  await page.eval(`(async () => { document.body.classList.add('navigating'); await ${BUSY_READ}; document.body.classList.remove('navigating'); })()`);
  blamesTheServer(await until('the opening was reported', () => rows('open')[0]));
});

test('a page opening counts only the stretches a read was refused, one at the same time as another once', { skip }, async () => {
  const page = await open();
  // Fed to the recorder directly: one read out for the whole 2 s, two others refused over its last 500 ms or so.
  await page.eval(`(async () => {
    document.body.classList.add('navigating');
    await new Promise((r) => setTimeout(r, 2000)); // timing-ok: the opening is this long, not a guess at when something is done
    const now = performance.now();
    citadelSlow.request('GET', '/api/long', now - 2000, null);
    citadelSlow.request('GET', '/api/a', now - 500, null, now - 100);
    citadelSlow.request('GET', '/api/b', now - 400, null, now);
    document.body.classList.remove('navigating');
  })()`);
  const m = await until('the opening was reported', () => rows('open')[0]);
  assert.equal(m.what, 'GET /api/long');
  assert.ok(m.refused! + m.tab_ms >= 499 && m.refused! <= 501, JSON.stringify(m));
});

test('a page opening held by a read the server was slow on says so, though another was refused for part of it', { skip }, async () => {
  const page = await open();
  await page.eval(`(async () => {
    document.body.classList.add('navigating');
    await new Promise((r) => setTimeout(r, 2000)); // timing-ok: the opening is this long, not a guess at when something is done
    const now = performance.now();
    citadelSlow.request('GET', '/api/slow', now - 2000, new Response('{}', { headers: { 'server-timing': 'app;dur=1900' } }));
    citadelSlow.request('GET', '/api/a', now - 2000, null, now - 800);
    document.body.classList.remove('navigating');
  })()`);
  const m = await until('the opening was reported', () => rows('open')[0]);
  assert.ok(m.server! + m.tab_ms >= 1900, JSON.stringify(m));
  assert.ok(m.refused! <= m.total - 1900, JSON.stringify(m));
});

test('a read given up on while still refused is all busy time, its last refusal no server time of its own', { skip }, async () => {
  const page = await open();
  await page.eval(`(async () => {
    const start = performance.now();
    await new Promise((r) => setTimeout(r, ${SLOW + 200})); // timing-ok: the read is this long, not a guess at when something is done
    citadelSlow.request('GET', '/api/x', start, new Response('{}', { status: 503, headers: { 'server-timing': 'app;dur=400' } }), performance.now());
  })()`);
  const m = await until('the request was reported', () => rows('request')[0]);
  assert.equal(m.server, null);
  assert.ok(m.refused! + m.tab_ms >= SLOW + 199, JSON.stringify(m));
});

test('a read never refused has no busy time', { skip }, async () => {
  const page = await open();
  await page.eval(SLOW_FETCH);
  assert.equal((await until('the request was reported', () => rows('request')[0])).refused, null);
});

test('opening a page that waits over the line is one row, named by its slowest request', { skip }, async () => {
  const page = await open();
  await page.eval(`(async () => {
    // As core.js does it: the address changes, then route() (a hashchange listener after the recorder's) dims the page.
    location.hash = '#/p/7/status';
    await new Promise((r) => addEventListener('hashchange', r, { once: true }));
    document.body.classList.add('navigating');
    await ${SLOW_FETCH};
    document.body.classList.remove('navigating');
  })()`);
  const [opening] = await until('the opening was reported', () => rows('open').length && rows('open'));
  assert.equal(opening.what, 'GET /api/slow');
  assert.equal(opening.server, 400);
  assert.equal(opening.page, '#/p/7/status', 'the page it opened, not the one it left');
  assert.deepEqual(rows('request'), [], 'its request is inside the opening, not a row of its own');
});

test('a report the server could not take is kept and sent on the next load', { skip }, async () => {
  refuse = true;
  try {
    const page = await open();
    await page.eval(`(() => { const t = performance.now(); while (performance.now() - t < ${SLOW + 600}) {} })()`);
    await until('the freeze was kept on the device', () => page.eval(`JSON.parse(localStorage.getItem('cc-slow-moments') || '[]').filter((m) => m.kind === 'freeze' && m.at >= ${since}).length === 1`));
    assert.deepEqual(reports, []);
    refuse = false;
    await page.eval('location.reload()');
    const [freeze] = await until('the kept freeze was sent after the reload', () => rows('freeze').length && rows('freeze'));
    assert.ok(freeze.tab_ms > SLOW);
    await until('the device dropped what was taken', () => page.eval(`localStorage.getItem('cc-slow-moments') === null`));
  } finally {
    refuse = false;
  }
});

test('a request asked before the oldest kept page is still reported, with a page, after 60 page changes', { skip }, async () => {
  const page = await open();
  const ask = page.eval(SLOW_FETCH);
  for (let i = 0; i < 60; i++) await page.eval(go(`#/p/${i + 1}`));
  await ask;
  const [req] = await until('the request was reported', () => rows('request').length && rows('request'));
  assert.equal(req.what, 'GET /api/slow');
  assert.match(req.page, /^#\//);
});

/** Run one of HOG's functions as its own task and give back what the freeze says held the tab. */
async function heldBy(fn: string, which: (f: Row) => boolean = () => true) {
  const page = await open();
  await page.eval(`new Promise((r) => { const s = document.createElement('script'); s.src = '/hog.js'; s.onload = r; document.head.append(s); })`);
  // timing-ok: no wait, only a task of its own
  await page.eval(`void setTimeout(${fn})`);
  const freeze = await until('the freeze was reported', () => rows('freeze').find(which));
  assert.ok(freeze.held?.by, JSON.stringify(freeze));
  return { ...freeze, held: { by: [], script: 0, render: 0, busy: 0, other: 0, ...freeze.held } };
}

test('a freeze names the script that held the tab, and the messages drawn during it', { skip }, async () => {
  // The heartbeat hears of a freeze up to a quarter second after it began.
  const { held, tab_ms } = await heldBy('busyWork');
  const [name, ms, layout] = held.by[0];
  assert.equal(name, 'busyWork in hog.js');
  assert.ok(ms >= 600 && ms <= tab_ms + 300 && layout < 50, JSON.stringify(held));
  assert.ok(held.other < 300 && held.render < 300, JSON.stringify(held));
  assert.deepEqual([held.drawn, held.view], [2, 'everyone']);
});

test('time a script spends laying the page out is told apart from its own work', { skip }, async () => {
  const { held } = await heldBy('measures');
  assert.equal(held.by[0][0], 'measures in hog.js');
  assert.ok(held.by[0][2] > 400, JSON.stringify(held));
});

test('work done after a request is named by the functions it ran, not by what fetched', { skip }, async () => {
  const { held } = await heldBy('openChat');
  assert.match(held.mostly![0], /^(openChat › )?drawAll › drawOne( › spin)? in hog\.js$|^openChat › drawAll in hog\.js$/, JSON.stringify(held));
  assert.ok(held.mostly![1] >= 400, JSON.stringify(held));
});

test('drawing after the script is told apart from the script', { skip }, async () => {
  // On a slow computer the heartbeat runs between the script and the drawing, and they are a freeze each.
  const { held } = await heldBy('bigPage', (f) => (f.held?.render ?? 0) > 150);
  assert.ok(held.render > 150, JSON.stringify(held));
});

test('a stall no frame of ours explains is said to be nothing of ours', { skip }, async () => {
  const page = await open();
  // The browser reports no frame for it: as when the computer or the browser stops the tab, whose clock runs on.
  await page.eval(`(() => { const real = performance.now.bind(performance), at = real(); performance.now = () => real() + (real() - at > 100 ? 5000 : 0); })()`);
  const freeze = await until('the freeze was reported', () => rows('freeze')[0]);
  assert.deepEqual(freeze.held?.by, []);
  assert.ok((freeze.held?.other ?? 0) > 4000, JSON.stringify(freeze));
});

test('a browser that cannot say what held the tab still sends the freeze', { skip }, async () => {
  const page = await open();
  // Neither the frames nor the sampler, as in Firefox and Safari.
  await reloadWith(page, `Object.defineProperty(PerformanceObserver, 'supportedEntryTypes', { value: [] }); delete globalThis.Profiler`);
  await page.eval(`(() => { const t = performance.now(); while (performance.now() - t < ${SLOW + 600}) {} })()`);
  const freeze = await until('the freeze was reported', () => rows('freeze')[0]);
  assert.deepEqual(freeze.held, {});
});

test('a freeze is kept before the sampler answers, so a reload then does not lose it', { skip }, async () => {
  const page = await open();
  await reloadWith(page, `globalThis.Profiler = class extends EventTarget { sampleInterval = 100; stop() { window.keptFirst ||= Object.values(localStorage).some((v) => v.includes('"freeze"')); return new Promise(() => {}); } }`);
  await page.eval(`(() => { const t = performance.now(); while (performance.now() - t < ${SLOW + 600}) {} })()`);
  await until('it was already kept as the sampler was asked', () => page.eval('window.keptFirst === true'));
  await page.eval('location.reload()');
  await until('the next page sent it', () => rows('freeze')[0]);
});

test('time in a page frame with none of our scripts is told apart from ours and from a stall', { skip }, async () => {
  const page = await open();
  // As an extension runs: in a world of its own, whose scripts the browser doesn't list.
  const { frameTree } = await page.send('Page.getFrameTree');
  const world = await page.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'extension' });
  await page.send('Runtime.evaluate', { contextId: world.executionContextId, expression: `void setTimeout(() => { const t = performance.now(); while (performance.now() - t < ${SLOW + 600}) {} })` }); // timing-ok: no wait, only a task of its own
  const { held } = await until('the freeze was reported', () => rows('freeze')[0]);
  assert.ok(held!.busy! > SLOW - 100 && held!.script! < 50 && held!.other! < 200, JSON.stringify(held));
});

test('work that never blocked the tab is not in what held it', { skip }, async () => {
  const page = await open();
  // Frames of 70 ms with room between them, then one real freeze: only that one may count.
  await page.eval(`new Promise((done) => {
    const start = performance.now();
    const hold = (ms) => { const t = performance.now(); while (performance.now() - t < ms) {} };
    let n = 0;
    const id = setInterval(() => {
      hold(n < 12 ? 70 : 600);
      if (n++ < 12) return;
      clearInterval(id);
      citadelSlow.request('GET', '/api/x', start, null);
      done(1);
    }, 140);
  })`);
  const { held, tab_ms } = await until('the request was reported', () => rows('request')[0]);
  assert.ok(held?.by && Math.abs(held.script! + held.render! + held.busy! + held.other! - tab_ms) <= 20, JSON.stringify({ held, tab_ms }));
});

test('scripts of ours too short for a frame to list are still ours when the sampler saw them', { skip }, async () => {
  const page = await open();
  await reloadWith(page, `Object.defineProperty(PerformanceLongAnimationFrameTiming.prototype, 'scripts', { get: () => [] })`);
  await page.eval(`new Promise((r) => { const s = document.createElement('script'); s.src = '/hog.js'; s.onload = r; document.head.append(s); })`);
  await page.eval('void setTimeout(busyWork)'); // timing-ok: no wait, only a task of its own
  const { held } = await until('the freeze was reported', () => rows('freeze')[0]);
  assert.ok(held!.script! >= 400 && held!.script! === held!.mostly![1] && held!.busy! < 400, JSON.stringify(held));
});
