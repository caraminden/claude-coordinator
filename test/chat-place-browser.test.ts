// Where a chat puts you (#3142), in a real browser (headless Chromium, test/browser.ts) against the real server, at desktop
// and phone width: a card taller than the window shows its first question, a reload or a switch comes back to the message
// you were reading, what you read isn't New again, and answering a card far up leaves you at the latest message.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { agentToken, bootServer, ok, tempRoot, until, type Booted } from './helpers.ts';
import { holds } from './holds.ts';
import { chromium, launch, skipMessage, waitFor, type Browser, type Page } from './browser.ts';
import { Store } from '../src/db.ts';
import { seedScheme, type SeedCtx } from '../tools/dev-seeds.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const shots = process.env.SHOT_DIR; // a folder: before and after pictures for the PR

type Chat = { id: number; hash: string; title: string };
const words = 'word '.repeat(60);
const option = (label: string, i: number) => ({ label, description: `about ${label}`, ...(i ? { why_not: 'It hides what people check' } : { recommended: true }) });
const options = ['One', 'Two', 'Three', 'Four'].map(option);

const tmp = tempRoot('chat-place-');
let srv: Booted;
let browser: Browser;
const chats = new Map<string, Chat>();
const chat = (title: string) => chats.get(title)!;
/** A quiet minion with `n` old exchanges, under a waiting card when `card`. */
function seed(c: SeedCtx, title: string, n: number, card = false, answer = words) {
  const t = c.store.createTicket({ project_id: c.project.id, title, permission_mode: 'bypassPermissions', created_by: 'Cara' });
  if (card) c.store.addEvent(t.id, 'question', { id: `far-${t.id}`, questions: [{ question: 'Far up, which one?', options }] });
  for (let i = 0; i < n; i++) {
    c.store.addEvent(t.id, 'user_message', { author: 'Cara', text: `question ${i}` });
    c.store.addEvent(t.id, 'claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `answer ${i} ${answer}` }] } });
  }
  c.store.updateTicket(t.id, { status: 'idle' });
  chats.set(title, { id: t.id, title, hash: `#/p/${c.project.id}/t/${t.number}` });
}
before(async () => {
  if (skip) return;
  // Seeded before the server is up: it numbers events itself from then on.
  const data = tmp.path('data');
  mkdirSync(data);
  const store = new Store(join(data, 'coordinator.db'));
  const c = seedScheme(store, data, 'Cara');
  for (const label of ['desktop', 'phone']) {
    seed(c, `Tall ${label}`, 4);
    seed(c, `Place ${label}`, 150);
    seed(c, `Other ${label}`, 1);
    seed(c, `New ${label}`, 30);
    seed(c, `Far ${label}`, 30, true);
  }
  for (const height of [430, 390]) seed(c, `End ${height}`, 30);
  seed(c, 'Big', 150, false, words.repeat(5));
  store.db.close();
  srv = await bootServer({ root: tmp.dir });
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
  await tmp.teardown();
});

/** A card of `n` questions, posted as the minion. */
async function ask(id: number, n: number, long = '') {
  const questions = Array.from({ length: n }, (_, i) => ({ question: `Question ${i} of ${id}: ${long}which one?`, options }));
  const res = await fetch(`${srv.base}/api/tickets/${id}/questions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${agentToken(srv.data, id)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ questions, not_duplicate: true }),
  });
  assert.ok(res.ok, `the card was refused: ${res.status} ${await res.text()}`);
}

const drawn = `!!document.querySelector('#log') && !document.body.classList.contains('navigating') && !document.querySelector('.reconnecting')`;
async function open(hash: string, size: { width: number; height: number }) {
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', size);
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }); // looked at, so what shows counts as read
  await page.send('Page.navigate', { url: `${srv.base}/${hash}` });
  await waitFor(page, 'the chat', drawn);
  return page;
}
async function reload(page: Page) {
  await page.eval(`window.old = true`);
  await page.send('Page.reload');
  await waitFor(page, 'the chat after a reload', `!window.old && ${drawn}`);
}
async function go(page: Page, hash: string) {
  await page.eval(`location.hash = ${JSON.stringify(hash)}`);
  await waitFor(page, `the page at ${hash}`, `!document.body.classList.contains('navigating')`);
}
/** Your own scroll, which ends every hold a chat's opening set, to `up` px over the end. */
const scrollUp = (page: Page, up: number) => page.eval(`dispatchEvent(new Event('wheel')); scrollTo(0, document.documentElement.scrollHeight - innerHeight - ${up}); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
const head = `document.getElementById('ticket-head').getBoundingClientRect().bottom`;
/** The first message in sight and how far under the thread bar's bottom it is. */
const reading = `(() => { const el = [...document.querySelectorAll('#log > [data-eid]')].find((e) => e.getBoundingClientRect().bottom > ${head}); return el && { eid: el.dataset.eid, top: Math.round(el.getBoundingClientRect().top) }; })()`;
const cardTop = `Math.round([...document.querySelectorAll('#log .qcard')].at(-1).getBoundingClientRect().top - ${head})`;
const toEnd = 'document.documentElement.scrollHeight - innerHeight - scrollY';

/** The server has it that you saw all of the chat, `since` this time: opening it says so 0.8 s after. */
const read = (c: Chat, since = 0) =>
  until('the chat counted as read', async () => {
    const { seen, tickets } = (await srv.call(`/api/projects/${c.hash.split('/')[2]}?tickets=open`)).data;
    return seen[c.id] >= since && seen[c.id] >= tickets.find((t: Chat) => t.id === c.id).updated_at;
  });

async function shoot(page: Page, name: string) {
  if (!shots) return;
  await waitFor(page, 'the splash lifted', `!document.querySelector('#splash')?.checkVisibility({ opacityProperty: true })`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
}
/** The turn a message or an answer started is over (CLAUDE_BIN is /bin/false: a note says so) and drawn, so nothing more lands. */
async function quiet(page: Page, c: Chat) {
  const last = async () => (await srv.call(`/api/tickets/${c.id}/events?after=0`)).data.at(-1).id;
  await until('its turn to end', async () => (await srv.call(`/api/tickets/${c.id}`)).data.ticket.status !== 'running');
  await srv.settled();
  await waitFor(page, 'its last line', `!!document.querySelector('#log [data-eid="${await last()}"]')`);
}
/** `expr` holds, and still does once the page has settled: a late scroll is what these bugs were. */
const seen = (page: Page) => page.eval(`JSON.stringify({ reading: ${reading}, toEnd: ${toEnd}, y: scrollY })`);
async function settles(page: Page, what: string, expr: string) {
  await waitFor(page, what, expr).catch(async (e) => assert.fail(`${e.message}: ${await seen(page)}`));
  await holds(`${what}, and it stays`, () => page.eval<boolean>(expr), { ms: 400 }).catch(async (e) => assert.fail(`${e.message}: ${await seen(page)}`));
}

const atEnd = (page: Page) => waitFor(page, 'the end of the chat', `${toEnd} < 60`).catch(async (e) => assert.fail(`${e.message}: ${await seen(page)}`));

for (const [label, size] of [
  ['desktop', { width: 1440, height: 900 }],
  ['phone', { width: 390, height: 780 }],
] as const) {
  test(`${label}: a card taller than the window shows its first question, as it arrives and when the chat is opened`, { skip }, async () => {
    const c = chat(`Tall ${label}`);
    const page = await open(c.hash, size);
    await scrollUp(page, 0);
    await ask(c.id, 4, words.repeat(2));
    await waitFor(page, 'the card', `!!document.querySelector('#log .qcard')`);
    await settles(page, 'its top under the thread bar', `${cardTop} >= 0 && ${cardTop} < 120`);
    await shoot(page, `tall-live-${label}`);
    await read(c);
    const again = await open(c.hash, size);
    await settles(again, 'its top under the thread bar on opening', `${cardTop} >= 0 && ${cardTop} < 120`);
    await shoot(again, `tall-open-${label}`);
  });

  test(`${label}: a reload and a switch of chats come back to the message you were reading, however far up`, { skip }, async () => {
    const [c, other] = [chat(`Place ${label}`), chat(`Other ${label}`)];
    const page = await open(c.hash, size);
    await read(c); // else it opens at New
    await page.eval(`document.querySelector('.load-earlier button').click()`);
    await waitFor(page, 'the older part', `document.getElementById('log').textContent.includes('answer 20 ')`);
    for (const up of [1500, 14_000]) {
      await scrollUp(page, up);
      const at = await page.eval<{ eid: string; top: number }>(reading);
      const same = `((r) => r?.eid === '${at.eid}' && Math.abs(r.top - ${at.top}) < 4)(${reading})`;
      await reload(page);
      await settles(page, `the place ${up} px up after a reload`, same);
      await go(page, other.hash);
      await go(page, c.hash);
      await settles(page, `the place ${up} px up after a switch`, same);
    }
  });

  test(`${label}: a reload opens at what came while you were away, and doesn't mark what you read New`, { skip }, async () => {
    const c = chat(`New ${label}`);
    const page = await open(c.hash, size);
    await waitFor(page, 'the chat kept', `JSON.parse(localStorage.getItem('cc-last-chat') || '{}').hash === ${JSON.stringify(c.hash)}`);
    await scrollUp(page, 0);
    ok(await srv.call(`/api/tickets/${c.id}/messages`, { text: 'said while you look', sendId: `look-${label}` }));
    await waitFor(page, 'the message', `document.getElementById('log').textContent.includes('said while you look')`);
    await quiet(page, c);
    await read(c);
    const reopened = Date.now();
    await reload(page);
    await settles(page, 'no New line over what you read', `!document.querySelector('.unread-divider') && ${toEnd} < 60`);
    // Out of sight, scrolled up a little: what comes now is unread, and the browser's own memory of the scroll mustn't win over it.
    await read(c, reopened);
    await scrollUp(page, 900);
    await page.eval(`Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' })`);
    await ask(c.id, 1); // the minion's: a message of your own counts as read
    await waitFor(page, 'the card', `!!document.querySelector('#log .qcard')`);
    await reload(page);
    const line = `document.querySelector('.unread-divider')?.getBoundingClientRect().top - ${head}`;
    await settles(page, 'New under the thread bar', `${line} >= 0 && ${line} < 60`);
  });

  test(`${label}: answering a card far up takes you to the latest message and keeps you there`, { skip }, async () => {
    const c = chat(`Far ${label}`);
    const page = await open(c.hash, size);
    await waitFor(page, 'the card', `!!document.querySelector('#log .qcard')`);
    await page.eval(`dispatchEvent(new Event('wheel')); document.querySelector('#log .qcard').scrollIntoView({ block: 'center' }); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await page.eval(`document.querySelector('#log .qcard .opt').click(); document.querySelector('#log .qcard .qsend').click()`);
    await waitFor(page, 'the answer', `document.querySelector('#log .qcard').classList.contains('answered')`);
    await quiet(page, c);
    // Its rest, not every frame: a line that has just landed is followed a frame or two later.
    await atEnd(page);
    await shoot(page, `far-answer-${label}`);
  });
}

for (const [label, to] of [
  ['the keyboard opens', { width: 390, height: 430 }],
  ['the phone turns to landscape', { width: 780, height: 390 }],
] as const) {
  test(`at the end of a chat, the last message stays over the box when ${label}, and new ones are followed`, { skip }, async () => {
    const c = chat(`End ${to.height}`); // its own, read and scrolled to its end: one opened at its New line isn't followed
    const page = await open(c.hash, { width: 390, height: 780 });
    await read(c);
    await scrollUp(page, 300);
    await scrollUp(page, 0);
    await page.send('Emulation.setDeviceMetricsOverride', { ...to, deviceScaleFactor: 2, mobile: true });
    await waitFor(page, 'the new size', `innerHeight === ${to.height}`);
    await atEnd(page);
    ok(await srv.call(`/api/tickets/${c.id}/messages`, { text: `said since ${label}`, sendId: label }));
    await waitFor(page, 'the message', `document.getElementById('log').textContent.includes('said since ${label}')`);
    await quiet(page, c);
    await atEnd(page);
  });
}

for (const [label, size] of [
  ['desktop', { width: 1440, height: 900 }],
  ['phone', { width: 390, height: 780 }],
] as const)
  test(`${label}: a list redrawn as the chat gets shorter and a message lands doesn't end the following, unless you scrolled`, { skip }, async () => {
    const page = await open(chat('End 430').hash, size);
    await scrollUp(page, 0); // opened at its New line, it holds there until you scroll
    /** Something above goes, the list is redrawn and a message lands, all before the next frame; is the chat still followed after it? */
    const followed = (order: string) =>
      page.eval<boolean>(`(async () => {
        const core = await import('/core.js');
        const { steady } = await import('/steady.js');
        const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const box = (height) => { const el = document.createElement('div'); el.style.height = height + 'px'; return el; };
        const log = document.getElementById('log');
        const above = box(16);
        log.prepend(above);
        core.scrollToBottom();
        await frames();
        const does = {
          shrink: () => above.remove(),
          redraw: () => steady(document.getElementById('threads'), () => {}),
          redrawShorter: () => steady(document.getElementById('threads'), () => above.remove()),
          land: () => log.append(box(100)),
          jump: () => scrollBy(0, -innerHeight),
          scrollUp: () => { dispatchEvent(new Event('wheel')); scrollBy(0, -200); },
        };
        for (const step of ${JSON.stringify(order.split(' '))}) does[step]();
        await frames();
        return core.followChat;
      })()`);
    assert.equal(await followed('shrink redraw land'), true, 'moved to the shorter end, then a message');
    assert.equal(await followed('shrink land redraw'), true, 'both before it measured');
    assert.equal(await followed('redrawShorter land'), true, 'shorter by the redraw itself');
    assert.equal(await followed('jump redraw land'), false, 'a link took you further up');
    assert.equal(await followed('scrollUp redraw land'), false, 'you scrolled up');
  });

test('a chat too big to keep from where you are reading is kept with its newest part, and a reload still comes back to the place', { skip }, async () => {
  const c = chat('Big');
  const page = await open(c.hash, { width: 1440, height: 900 });
  await read(c); // else it opens at New
  await page.eval(`document.querySelector('.load-earlier button').click()`);
  await waitFor(page, 'the older part', `document.getElementById('log').textContent.includes('answer 20 ')`);
  await page.eval(`dispatchEvent(new Event('wheel')); [...document.querySelectorAll('#log > [data-eid]')].find((e) => e.textContent.includes('answer 20 ')).scrollIntoView(); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const at = await page.eval<{ eid: string; top: number }>(reading);
  // Room for 140,000 characters: the newest part fits, all from your place on (about 210,000) doesn't. Drawing a chat over the real limit took a minute on a busy box.
  await page.eval(`(() => {
    localStorage.removeItem('cc-last-chat');
    let fill = '';
    for (let step = 4194304; step >= 1024; step /= 2) try { localStorage.setItem('fill', fill + 'x'.repeat(step)); fill += 'x'.repeat(step); } catch {}
    localStorage.setItem('fill', fill.slice(140000));
  })()`);
  await reload(page);
  const kept = await page.eval(`JSON.parse(localStorage.getItem('cc-last-chat') || '{}').hash`);
  await page.eval(`localStorage.removeItem('fill')`);
  assert.equal(kept, c.hash);
  await settles(page, 'the place after a reload', `(${reading})?.eid === '${at.eid}'`);
});

test("a phone browser's toolbar sliding in as you scroll up doesn't take you back to the end", { skip }, async () => {
  const c = chat('Place phone');
  const page = await open(c.hash, { width: 390, height: 780 });
  await read(c);
  await scrollUp(page, 300);
  await scrollUp(page, 0);
  await page.eval(`void Object.defineProperty(window, 'innerHeight', { value: innerHeight - 56 })`); // the toolbar shrinks this, not the layout
  await page.eval(`dispatchEvent(new Event('wheel')); scrollTo(0, scrollY - 300); dispatchEvent(new Event('resize')); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  await holds('your place', () => page.eval<boolean>(`${toEnd} > 200`), { ms: 400 });
});
