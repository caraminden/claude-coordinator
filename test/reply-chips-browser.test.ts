// A minion's next one-tap replies show after you tapped the last ones (#2940): the page held the tap (#1409) until the server's
// list dropped it, and nothing fetched that list in between, so the new offer was held too. The page's real front end in headless Chromium.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

// push() is the server's news of the minion; its replies are [] when there are none (src/turn-view.ts).
const STUB = pageStub(
  `
  window.ready = true;
  const coordinator = { id: 100, project_id: 1, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: 0 };
  window.b = { id: 102, project_id: 1, kind: 'ticket', number: 2, title: 'Minion B', status: 'idle', state: null, replies: ['Go'], updated_at: now - 1, created_at: now - 600_000 };
  const offer = () => (b.replies.length ? [{ kind: 'replies', ticketId: 102, at: b.updated_at, key: 'replies:102' }] : []);
  window.push = (fields) => { Object.assign(b, fields, { updated_at: Date.now() }); es.onmessage({ data: JSON.stringify({ type: 'ticket', ticket: { ...b } }) }); };
  function route(path, url) {
    if (path === 'api/projects') return reply(200, [{ id: 1, name: 'Alpha', inbox: 1, icon: null }]);
    if (path === 'api/tickets/102') return reply(200, { ticket: { ...b } });
    if (path === 'api/projects/1') return reply(200, { project: { id: 1, name: 'Alpha', instructions: '' }, coordinator, tickets: [{ ...b }], dismissed: 0, seen: {}, person_notes: {}, pins: [] });
    if (/\\/events$/.test(path)) return reply(200, url.search.includes('after=') ? [] : { events: [], tasks: [], more: false });
    if (/\\/messages$/.test(path)) return reply(200, { ...b });
    if (/seen$/.test(path)) return reply(200, { seen_at: now });
    if (/inbox$/.test(path)) return reply(200, { items: offer() });
  }
`,
  { open: true, hello: true },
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

const chips = `[...document.querySelectorAll('.reply-chip')].map((x) => x.textContent).join()`;
const row = `/it offered replies/.test(document.querySelector('a.thread-row[data-id="102"]').title)`;
// The strip lists something, though you've seen it: this chat is open.
const waiting = `!!document.querySelector('.inbox-strip:not([hidden]) .inbox-toggle:not(.inbox-empty)')`;
const tapped = async () => {
  const page = await browser.page(`${app.base}#/p/1/t/2`, { width: 1280, height: 800 });
  await waitFor(page, 'the chip, its row and Needs you', `${chips} === 'Go' && ${row} && ${waiting}`);
  await page.eval(`document.querySelector('.reply-chip').click()`);
  // An update from before the server heard the tap still lists the old replies: they stay off (#1409).
  await page.eval(`push({ last_activity: 'x' })`);
  await waitFor(page, 'the tapped replies gone', `${chips} !== 'Go' && !${row} && !${waiting}`);
  return page;
};

test('the replies of the turn after a tapped one show in the chat, on the row and in Needs you', { skip }, async () => {
  const page = await tapped();
  await page.eval(`push({ replies: [] }); push({ status: 'running' }); push({ status: 'idle', replies: ['Again'] })`);
  await waitFor(page, 'the new chip, its row and Needs you', `${chips} === 'Again' && ${row} && ${waiting}`);
});

const refetch = `import('/base.js').then((m) => { m.newsArrived(); return import('/resync.js'); }).then((m) => m.resync())`;

test('replies offered while the stream was down show once the page catches up', { skip }, async () => {
  const page = await tapped();
  await page.eval(`Object.assign(b, { replies: ['Again'], updated_at: Date.now() + 1000 }); ${refetch}`);
  await waitFor(page, 'the new chip, its row and Needs you', `${chips} === 'Again' && ${row} && ${waiting}`);
  await page.eval(`push({ last_activity: 'y' })`);
  await waitFor(page, 'them still there after the next update', `${chips} === 'Again' && ${row} && ${waiting}`);
});

test('news of something else does not bring the tapped replies back to Needs you (#1409)', { skip }, async () => {
  const page = await tapped();
  await page.eval(`import('/base.js').then((m) => { m.newsArrived(); return import('/inbox.js'); }).then((m) => m.refreshInbox())`);
  assert.equal(await page.eval(waiting), false);
});
