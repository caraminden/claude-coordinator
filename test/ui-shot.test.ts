import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCENARIOS } from '../tools/dev-seeds.ts';
import { changedSince, copyGap, emulation, parseArgs, parseSteps, routeScheme, seedsFor, shotName } from '../tools/ui-shot.ts';

// tools/ui-shot.ts (#639): the arguments, the file names, and the display-mode and title bar rewrite that
// stands in for the emulation Chromium lacks. The browser half is checked by shooting (its header says how).

test('arguments: defaults, the front door, and refusals', () => {
  const o = parseArgs([]);
  assert.deepEqual([o.routes, o.widths, o.themes, o.titlebar], [[''], [1440, 390], ['light'], undefined]);
  assert.deepEqual(parseArgs(['/', '#/p/2/t/639']).routes, ['', '#/p/2/t/639']);
  // A window-controls-overlay shot gets Windows' title bar unless one is given.
  assert.deepEqual(parseArgs(['--media', 'display-mode=window-controls-overlay']).titlebar, [0, 138, 33]);
  assert.deepEqual(parseArgs(['--media', 'display-mode=window-controls-overlay', '--titlebar', '80,0,28']).titlebar, [80, 0, 28]);
  assert.throws(() => parseArgs(['p/2']), /a route is a hash/);
  assert.throws(() => parseArgs(['--themes', 'sepia']), /--themes/);
  assert.throws(() => parseArgs(['--media', 'display-mode']), /name=value/);
  assert.throws(() => parseArgs(['--titlebar', '0,138']), /left,right,height/);
  // `eval "$(citadel-dev-copy env)"` feeds it; --url wins, and gains its slash.
  const env = { DEV_URL: 'http://127.0.0.1:2000/', DEV_COOKIE: 'cc_session=x' };
  assert.deepEqual([parseArgs([], env).url, parseArgs([], env).cookie], ['http://127.0.0.1:2000/', 'cc_session=x']);
  assert.equal(parseArgs(['--url', 'http://127.0.0.1:3000'], env).url, 'http://127.0.0.1:3000/');
  assert.throws(() => parseArgs(['--cookie', 'x'], {}), /name=value/);
  assert.equal(parseArgs(['--timeout', '2.5']).timeout, 2500);
  assert.throws(() => parseArgs(['--timeout', 'soon']), /seconds/);
  assert.equal(parseArgs([]).reloadTimeout, undefined);
  assert.equal(parseArgs(['--reload-timeout', '60']).reloadTimeout, 60_000);
  assert.throws(() => parseArgs(['--reload-timeout', 'soon']), /seconds/);
});

test('steps: one a line, comments skipped, type splits at " | "', () => {
  assert.deepEqual(
    parseSteps(`
    # send a message
    type .composer textarea | Looks good | build it
    key Enter
    wait .msg:last-child
    shot sent
  `),
    [
      { verb: 'type', arg: '.composer textarea', text: 'Looks good | build it' },
      { verb: 'key', arg: 'Enter' },
      { verb: 'wait', arg: '.msg:last-child' },
      { verb: 'shot', arg: 'sent' },
    ],
  );
  // fill and wait take text the same way; a bare trailing | is an empty fill, and wait's text is optional.
  assert.deepEqual(parseSteps('fill #name |\nwait .toast | Saved | done\nwait .toast\nhover .tip'), [
    { verb: 'fill', arg: '#name', text: '' },
    { verb: 'wait', arg: '.toast', text: 'Saved | done' },
    { verb: 'wait', arg: '.toast' },
    { verb: 'hover', arg: '.tip' },
  ]);
  assert.throws(() => parseSteps('fill #name'), /fill <selector> \| <text>/);
  assert.throws(() => parseSteps('press Enter'), /the verbs are/);
  assert.throws(() => parseSteps('type textarea hello'), /type <selector> \| <text>/);
  assert.throws(() => parseSteps('shot a/b'), /a shot's name/);
  assert.throws(() => parseSteps('sleep soon'), /sleep takes ms/);
  assert.throws(() => parseSteps('click'), /needs an argument/);
});

test('file names say the route, width, theme and media', () => {
  assert.equal(shotName('', 390, 'light', []), 'front-390.png');
  assert.equal(shotName('#/p/2/t/639', 1440, 'dark', [{ name: 'display-mode', value: 'standalone' }]), 'p-2-t-639-1440-dark-standalone.png');
  assert.equal(shotName('#/p/2', 390, 'light', [], 'sent'), 'p-2-390-sent.png');
});

/** Run the in-page script against a stand-in window, as the page would before its own scripts. */
function inPage(mode: string | undefined, titlebar: [number, number, number] | undefined, sheets: object[]) {
  class CSSMediaRule {
    media: { mediaText: string };
    cssRules: object[];
    constructor(media: { mediaText: string }, cssRules: object[] = []) {
      this.media = media;
      this.cssRules = cssRules;
    }
  }
  const window: { matchMedia: (q: string) => { media: string }; __uiShotEmulate?: () => void } = { matchMedia: (q: string) => ({ media: q }) };
  new Function('window', 'innerWidth', 'CSSMediaRule', 'document', emulation(mode, titlebar))(window, 1000, CSSMediaRule, { styleSheets: sheets.map((cssRules) => ({ cssRules })) });
  return { window, CSSMediaRule };
}

function styleRule(decls: Record<string, string>) {
  const values = { ...decls };
  const style = Object.assign(Object.keys(values), {
    getPropertyValue: (p: string) => values[p],
    getPropertyPriority: () => '',
    setProperty: (p: string, v: string) => (values[p] = v),
  });
  return { style, values };
}

test('display-mode queries match the one asked for, in matchMedia and in stylesheets', () => {
  const sheet: object[] = [];
  const { window, CSSMediaRule } = inPage('window-controls-overlay', undefined, [sheet]);
  assert.equal(window.matchMedia('(display-mode: standalone), (display-mode:window-controls-overlay)').media, '(max-width: 0px), (min-width: 0px)');
  assert.equal(window.matchMedia('not (display-mode: window-controls-overlay)').media, 'not (min-width: 0px)');
  assert.equal(window.matchMedia('(max-width: 800px)').media, '(max-width: 800px)');
  const wco = new CSSMediaRule({ mediaText: '(display-mode: window-controls-overlay)' });
  const nested = new CSSMediaRule({ mediaText: '(display-mode: standalone)' });
  sheet.push(new CSSMediaRule({ mediaText: 'screen' }, [wco, nested]));
  window.__uiShotEmulate!();
  assert.deepEqual([wco.media.mediaText, nested.media.mediaText], ['(min-width: 0px)', '(max-width: 0px)']);
});

test('env(titlebar-area-*) becomes the strip, fallbacks and all', () => {
  const r = styleRule({
    'min-height': 'env(titlebar-area-height, 0px)',
    'padding-right': 'calc(1rem + 100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - 2px)))',
    '--top-inset': 'env(titlebar-area-height)',
    color: 'red',
  });
  const { window } = inPage(undefined, [80, 0, 28], [[r]]);
  window.__uiShotEmulate!();
  assert.deepEqual(r.values, { 'min-height': '28px', 'padding-right': 'calc(1rem + 100vw - 80px - 920px)', '--top-inset': '28px', color: 'red' });
});

test("--widths and --themes default to the turn's scheme's from the env, and a flag still wins (#1044)", () => {
  const env = { COORDINATOR_SHOT_WIDTHS: '1024,390', COORDINATOR_SHOT_THEMES: 'light,dark' };
  const o = parseArgs([], env);
  assert.deepEqual(
    [o.widths, o.themes],
    [
      [1024, 390],
      ['light', 'dark'],
    ],
  );
  assert.deepEqual(parseArgs(['--widths', '768'], env).widths, [768]);
  assert.deepEqual(parseArgs([], { COORDINATOR_SHOT_WIDTHS: 'x' }).widths, [1440, 390]);
  assert.deepEqual(parseArgs([], {}).themes, ['light']);
});

test('a scheme route the dev copy has no scheme for is skipped, naming the seed that fills its page (#2534)', () => {
  assert.deepEqual([routeScheme('#/p/7/machines/box'), routeScheme('#/p/2/t/12'), routeScheme('#/p/2'), routeScheme('#/home')], [{ id: 7, page: 'machines' }, { id: 2, page: '' }, { id: 2, page: '' }, null]);
  // The real seeds: Machines and Releases pages name theirs.
  assert.ok(seedsFor('machines', SCENARIOS).includes('pc-meter') && seedsFor('machines', SCENARIOS).includes('test-box'));
  assert.ok(seedsFor('releases', SCENARIOS).includes('flow'));
  const empty = { schemes: new Set<number>(), machines: 0 };
  // The first named lands on the page itself, not a minion chat that links it.
  assert.deepEqual(seedsFor('machines', SCENARIOS).slice(0, 3), ['role-blocks', 'pc-meter', 'test-box']);
  const line = (r: string, c: typeof empty) => copyGap(r, c, SCENARIOS)!.line;
  assert.match(line('#/p/2/machines', empty), /no scheme 2.*citadel-dev-copy seed role-blocks .*pc-meter/);
  assert.equal(copyGap('#/p/2/machines', empty, SCENARIOS)!.skip, true);
  assert.match(line('#/p/2/releases', empty), /citadel-dev-copy seed land-line .*flow/);
  assert.match(line('#/p/2/t/9', empty), /no scheme 2.*seed --list/);
  assert.match(line('#/p/2/nopage', empty), /no seed fills the nopage page/);
  // An empty Machines page is a real scene: warned about, still shot.
  const has2 = { schemes: new Set([2]), machines: 0 };
  assert.deepEqual(copyGap('#/p/2/machines', has2, SCENARIOS), { skip: false, line: copyGap('#/p/2/machines', has2, SCENARIOS)!.line });
  assert.match(line('#/p/2/machines', has2), /no machines.*empty scene.*pc-meter/);
  assert.equal(copyGap('#/p/2/machines', { schemes: new Set([2]), machines: 1 }, SCENARIOS), null);
  assert.equal(copyGap('#/p/2/t/9', has2, SCENARIOS), null);
  assert.equal(copyGap('#/home', empty, SCENARIOS), null);
});

test('server files changed after the copy booted are named, newest first (#2534)', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'ui-shot-stale-'));
  try {
    mkdirSync(join(dir, 'src/db'), { recursive: true });
    for (const f of ['server.ts', 'src/a.ts', 'src/db/b.ts', 'src/c.md', 'src/d.mjs']) writeFileSync(join(dir, f), '');
    const at = (f: string, s: number) => utimesSync(join(dir, f), s, s);
    at('server.ts', 100);
    at('src/a.ts', 300);
    at('src/db/b.ts', 400);
    at('src/c.md', 500);
    at('src/d.mjs', 350);
    assert.deepEqual(changedSince(200_000, dir), ['src/db/b.ts', 'src/d.mjs', 'src/a.ts']);
    assert.deepEqual(changedSince(500_000, dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
