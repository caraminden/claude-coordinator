// A Plot's board page repaints a member's sign of life by itself (#3196): the row's own element stays, so focus and open
// details hold, and a member that stops has the board read again. Citadel's real front end in headless Chromium
// (test/browser.ts), with fetch answered in the page and the 10 s pulse sped up.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type App, type Browser, chromium, launch, serveApp, skipMessage, waitFor } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(
  `
  window.ready = true;
  const every = window.setInterval;
  window.setInterval = (f, ms, ...rest) => every(f, ms === 10000 ? 50 : ms, ...rest);
  const clear = window.clearInterval;
  window.stops = 0;
  window.clearInterval = (id) => (window.stops++, clear(id));
  const lead = { id: 101, project_id: 1, kind: 'ticket', number: 7, title: 'Lead', status: 'idle', updated_at: 0, created_at: 0 };
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  const min = 60000;
  const life = (over) => ({ grunt: null, more: 0, doing: null, call: Date.now() - 3000, quiet_at: Date.now() + 5 * min, started: Date.now() - 60 * min, waits: false, ...over });
  const bm = (row, state, over) => ({ row, label: 'R' + row, title: 'Piece ' + row, number: null, project_id: null, scheme: null, open: true, lane: '', role: '', state, word: state, after: null, note: '', note_at: null, status_note: '', status_at: null, spend: 0, risk: null, claims: [], files: [], doubled: [], ...over });
  window.members = [bm(1, 'running', { note: 'moving to perigee to draw', note_at: Date.now() - 33 * min, status_note: 'older', status_at: Date.now() - 99 * min }), bm(2, 'running'), bm(3, 'idle')];
  window.pulse = { mark: 'a', live: { 1: life({ grunt: 'Draw the maps' }), 2: life({ doing: 'Running tests', call: Date.now() - 20 * min, quiet_at: Date.now() - 8 * min }) } };
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 0, icon: null }]);
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [lead], cabals: [] });
    if (path === 'api/projects/1/cabal/7/pulse') return (window.asked = (window.asked ?? 0) + 1), window.pulse ? reply(200, { pulse: { now: Date.now(), ...window.pulse } }) : reply(500, { error: 'down' });
    if (path === 'api/projects/1/cabal/7' && window.boardDown) return window.boardDown--, reply(500, { error: 'down' });
    if (path === 'api/tickets/101') return reply(200, { ticket: lead });
    if (path === 'api/tickets/101/events') return reply(200, url.search.includes('after=') ? [] : { events: [], tasks: [], more: false });
    if (path === 'api/projects/1/cabal/7' || path === 'api/tickets/101/cabal') return reply(200, { lead: 101, pulse: { now: Date.now(), ...window.pulse }, board: { lead: { id: 101, number: 7, title: 'Lead', spend: 0, project_id: 1, open: true }, name: 'Plot 10', kind: 'goal', build: null, members: window.members, asks: [], log: [], red: null, counts: { members: 3, started: 3, merged: 0, open: 3, running: 2, spend: 0 } } });
    if (path === 'api/projects/1/recap') return reply(200, { since: null, turns: {} });
  }
`,
  { open: true },
);

let app: App;
let browser: Browser;

before(async () => {
  if (skip) return;
  app = await serveApp({ stub: STUB });
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await app?.close();
});

/** The words a person sees in a row for `what`, at this width: '' when none show. */
const seen = (row: number, what: string) => `([...document.querySelectorAll('.cabal-row[data-row="${row}"] ${what}')].filter((e) => e.offsetParent).map((e) => e.textContent).join('|'))`;

for (const width of [1440, 390]) {
  test(`at ${width} px a busy, a quiet and an idle member read apart, and the page follows them live`, { skip }, async () => {
    const page = await browser.page(`${app.base}#/p/1/cabal/7`, { width, height: 800 });
    await waitFor(page, 'the busy row', `${seen(1, '.cabal-life')}.endsWith(' ago · Grunt: Draw the maps')`);
    assert.equal(await page.eval(seen(1, '.cabal-said')), '33m ago · moving to perigee to draw');
    assert.equal(await page.eval(seen(2, '.cabal-life')), 'No call for 20m · Running tests');
    assert.equal(await page.eval(seen(3, '.cabal-life')), '');
    assert.deepEqual(await page.eval(`[1, 2].map((r) => getComputedStyle(document.querySelector('.cabal-row[data-row="' + r + '"] .cabal-dot')).animationName)`), ['cabal-pulse', 'none'], "a quiet member's dot is still");
    const height = `document.querySelector('.cabal-row[data-row="1"]').getBoundingClientRect().height`;
    const tall = await page.eval(height);
    assert.equal(await page.eval(`document.documentElement.scrollWidth <= innerWidth`), true, 'nothing runs off the side');

    // Another Grunt calls: the same row element says so, still focused.
    await page.eval(`(() => { window.row = document.querySelector('.cabal-row[data-row="1"]'); row.focus(); pulse.live[1].grunt = 'Check the text of every page at phone width with the longest names there are, twice over'; pulse.live[1].more = 2; })()`);
    await waitFor(page, 'the new Grunt', `${seen(1, '.cabal-life')}.includes('3 Grunts: Check the text')`);
    assert.equal(await page.eval(`row.isConnected && document.activeElement === row`), true);
    assert.equal(await page.eval(height), tall, 'a longer name moves nothing below it');

    // A read that fails says nothing new, so it never ages a member into a quiet one.
    const said = await page.eval(seen(1, '.cabal-life'));
    await page.eval(`(() => { window.pulse = null; window.asked = 0; })()`);
    await waitFor(page, 'three failed reads', `window.asked >= 3`);
    assert.equal(await page.eval(seen(1, '.cabal-life')), said);

    // It finishes: the mark moves, the board is read again (and once more when that read fails) and nothing says it works.
    await page.eval(`(() => { members[0].state = 'done'; members[0].word = 'done'; window.boardDown = 1; window.pulse = { mark: 'b', live: {} }; })()`);
    await waitFor(page, 'the finished row to leave the open list', `!document.querySelector('.cabal-row[data-row="1"]') && ${seen(2, '.cabal-life')} === ''`);
  });
}

test("back on the Overseer's chat, its ledger follows the members again", { skip }, async () => {
  const page = await browser.page(`${app.base}#/p/1/t/7`, { width: 1440, height: 800 });
  await waitFor(page, 'the Ledger button', `!!document.querySelector('#chat-cabal .cabal-acts button')`);
  await page.eval(`document.querySelector('#chat-cabal .cabal-acts button').click()`);
  await waitFor(page, 'the busy row', `${seen(1, '.cabal-life')}.endsWith('Grunt: Draw the maps')`);
  await page.eval(`(() => { window.stops = 0; location.hash = '#/p/1/settings'; })()`);
  await waitFor(page, 'the pulse to stop', `!document.querySelector('.cabal-row') && window.stops > 0`);
  await page.eval(`(() => { pulse.live[1].grunt = 'Check the text'; history.back(); })()`);
  await waitFor(page, 'what runs now', `${seen(1, '.cabal-life')}.endsWith('Grunt: Check the text')`);
});
