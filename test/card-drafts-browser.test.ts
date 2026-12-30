// What you typed or picked on a card and haven't sent is still yours after a reload, and after someone else answers or
// dismisses the card (#3151), in a real browser (headless Chromium, test/browser.ts) against the real server.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { agentToken, bootServer, ok, until, type Booted } from './helpers.ts';
import { chromium, launch, skipMessage, waitFor, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const shots = process.env.SHOT_DIR; // a folder: pictures of each state

let srv: Booted;
let browser: Browser;
let projectId = 0;
before(async () => {
  if (skip) return;
  srv = await bootServer();
  projectId = ok(await srv.call('/api/projects', { name: 'P' })).id;
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const drawn = (page: Page) => waitFor(page, 'the chat', `!window.old && !!document.querySelector('#log .qcard') && !document.body.classList.contains('navigating') && !document.querySelector('.reconnecting')`);
async function reload(page: Page) {
  await page.eval('window.old = true');
  await page.send('Page.reload');
  await drawn(page);
}
/** A minion with one card from `path` (questions, a plan or steps), open in a page. */
async function withCard(title: string, path: 'questions' | 'plans' | 'steps', body: object, width = 1440) {
  const t = ok(await srv.call(`/api/projects/${projectId}/tickets`, { title, message: 'hi' }));
  await until('the first turn to end', async () => (await srv.call(`/api/tickets/${t.id}`)).data.ticket.status !== 'running');
  const card = ok(await srv.as({ token: agentToken(srv.data, t.id) })(`/api/tickets/${t.id}/${path}`, body));
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width, height: 800 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.enable');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${projectId}/t/${t.number}` });
  await drawn(page);
  return { page, id: t.id as number, cardId: card.id as string };
}
const option = (l: string, i: number) => ({ label: l, description: `about ${l}`, ...(i ? { why_not: 'It hides what people check' } : { recommended: true }) });
const ask = (title: string, width?: number) => withCard(title, 'questions', { questions: [{ question: `Which one for ${title}?`, options: ['Alpha', 'Beta'].map(option) }], not_duplicate: true }, width);
const fill = (page: Page, sel: string, words: string) => page.eval(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); b.value = ${JSON.stringify(words)}; b.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const click = (page: Page, sel: string) => page.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
const beta = `#log .qcard .opt[data-label="Beta"]`;
const own = `#log .qcard .other`;
const picked = `[...document.querySelectorAll('#log .qcard .opt.picked')].map((b) => b.dataset.label)`;
const typed = (page: Page) => page.eval(`document.querySelector('${own}').value`);
/** What of the card's words the browser still keeps. */
const kept = (page: Page) => page.eval<string[]>(`Object.keys(localStorage).filter((k) => k.startsWith('cc-card'))`);
const left = `document.querySelector('#log .qcard .left-words pre')?.textContent`;
const answered = (page: Page) => waitFor(page, 'the card settled', `document.querySelector('#log .qcard').classList.contains('answered')`);
/** Someone else in the scheme: the same login's other device would read as me. */
let sam: Booted['call'] | undefined;
async function secondPerson() {
  if (sam) return sam;
  const made = ok(await srv.call('/api/people', { name: 'Sam' }));
  const invite = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
  ok(await srv.call(`/api/projects/${projectId}/members`, { person: made.person.id }));
  sam = srv.as({ cookie: invite.headers.get('set-cookie')!.split(';')[0] });
  return sam;
}
async function shoot(page: Page, name: string) {
  if (!shots) return;
  await waitFor(page, 'the splash lifted', `!document.querySelector('#splash')?.checkVisibility({ opacityProperty: true })`);
  await page.eval(`document.querySelector('#log .qcard').scrollIntoView({ block: 'center' })`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
}

for (const [label, width] of [
  ['desktop', 1440],
  ['phone', 390],
] as const)
  test(`${label}: a pick and your own words are back after a reload, unsent; sending clears them`, { skip }, async () => {
    const { page } = await ask(`Reload ${label}`, width);
    await click(page, beta);
    await fill(page, own, 'and keep the header');
    await reload(page);
    await shoot(page, `reload-${label}`);
    assert.deepEqual(await page.eval(picked), ['Beta']);
    assert.equal(await typed(page), 'and keep the header');
    assert.equal(await page.eval(`document.querySelector('#log .qcard').classList.contains('answered')`), false, 'nothing went by itself');
    await click(page, '#log .qcard .qsend');
    await answered(page);
    await until('the store is empty', async () => (await kept(page)).length === 0);
    assert.equal(await page.eval(left), undefined, 'what I sent is not offered back');
  });

test('dismissing your own card clears what was kept', { skip }, async () => {
  const { page } = await ask('Own dismiss');
  await fill(page, own, 'never mind');
  await click(page, '#log .qcard .dismiss');
  await until('the store is empty', async () => (await kept(page)).length === 0);
  assert.equal(await page.eval(left), undefined);
});

for (const [label, width] of [
  ['desktop', 1440],
  ['phone', 390],
] as const)
  test(`${label}: words on a card someone else dismisses can still be copied`, { skip }, async () => {
    const { page, id, cardId } = await ask(`Dismissed ${label}`, width);
    await fill(page, own, 'my long thought');
    ok(await (await secondPerson())(`/api/tickets/${id}/dismiss`, { cardId }));
    await answered(page);
    await shoot(page, `dismissed-${label}`);
    assert.equal(await page.eval(left), 'my long thought');
    assert.ok(await page.eval(`!!document.querySelector('#log .qcard .left-words button')`), 'a Copy button');
    assert.deepEqual(await kept(page), []);
  });

test('words on a card someone else answers can still be copied', { skip }, async () => {
  const { page, id, cardId } = await ask('Answered');
  await fill(page, own, 'mine, not theirs');
  ok(await (await secondPerson())(`/api/tickets/${id}/answer`, { questionId: cardId, answers: [{ selected: ['Alpha'], other: '' }] }));
  await answered(page);
  assert.equal(await page.eval(left), 'mine, not theirs');
  assert.deepEqual(await page.eval(picked), ['Alpha']);
  assert.deepEqual(await kept(page), []);
});

test('a card settled while you were away leaves nothing kept', { skip }, async () => {
  const { page, id, cardId } = await ask('Away');
  await fill(page, own, 'typed before leaving');
  const url = await page.eval<string>('location.href');
  await page.send('Page.navigate', { url: 'data:text/html,<p>away</p>' });
  await waitFor(page, 'away', `location.protocol === 'data:'`);
  ok(await (await secondPerson())(`/api/tickets/${id}/dismiss`, { cardId }));
  await page.send('Page.navigate', { url });
  await drawn(page);
  await answered(page);
  assert.equal(await page.eval(left), 'typed before leaving', 'shown once');
  assert.deepEqual(await kept(page), []);
});

test('notes for a plan are back after a reload, and can be copied once someone else decides', { skip }, async () => {
  ok(await srv.call(`/api/projects/${projectId}`, { skills_off: ['critique'] }, 'PATCH')); // a test's plan has no fresh judge
  const { page, id, cardId } = await withCard('Plan notes', 'plans', { summary: 'Do the thing', plan: 'Step one.' });
  await page.eval(`[...document.querySelectorAll('#log .pcard button')].find((b) => b.textContent === 'Revise').click()`);
  await fill(page, '#log .pnotes', 'do step two first');
  await reload(page);
  assert.equal(await page.eval(`document.querySelector('#log .pnotes').value`), 'do step two first');
  assert.equal(await page.eval(`[...document.querySelectorAll('#log .pcard button')].find((b) => b.textContent === 'Send notes').disabled`), false, 'they can be sent without typing again');
  ok(await (await secondPerson())(`/api/tickets/${id}/verdict`, { planId: cardId, verdict: 'approve', notes: '' }));
  await answered(page);
  assert.equal(await page.eval(left), 'do step two first');
  assert.deepEqual(await kept(page), []);
});

test('words on a step are back after a reload, and can be copied once someone else dismisses the card', { skip }, async () => {
  const steps = { title: 'Try it', why: 'To be sure.', steps: [{ title: 'Open it', do: 'Open the page.', see: 'The page' }] };
  const { page, id, cardId } = await withCard('Step words', 'steps', steps);
  await click(page, '#log .cstep-off');
  await fill(page, '#log .cstep-words', 'it was blank');
  await reload(page);
  assert.equal(await page.eval(`document.querySelector('#log .cstep-words')?.value`), 'it was blank');
  assert.ok(await page.eval(`document.querySelector('#log .cstep-box').checkVisibility()`), 'the box is open again');
  ok(await (await secondPerson())(`/api/tickets/${id}/dismiss`, { cardId }));
  await answered(page);
  assert.equal(await page.eval(left), 'it was blank');
  assert.deepEqual(await kept(page), []);
});
