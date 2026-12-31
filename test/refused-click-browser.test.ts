// A click the server refuses, or one repeated, never leaves the wrong thing on screen (#2942). Each request is held
// by the page's own fetch (window.held) and answered by hand, so the race is ordered, not timed.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, type Booted } from './helpers.ts';
import { chromium, launch, skipMessage, waitFor, type Browser, type Page } from './browser.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const FLAGS = `{ closed: [], datesPast: [], datesSoon: [] }`;
let srv: Booted;
let browser: Browser;
let projectId: number;
let ticketId: number;
before(async () => {
  if (skip) return;
  srv = await bootServer();
  projectId = (await srv.call('/api/projects', { name: 'Holders' })).data.id;
  ticketId = (await srv.call(`/api/projects/${projectId}/tickets`, { message: 'hi' })).data.id;
  browser = await launch(bin!);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});
async function open(hash: string): Promise<Page> {
  const page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 1280, height: 800 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  // window.hold(re): fetches matching it wait; window.held[i](status, body) answers them.
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => { const real = window.fetch; window.held = []; window.holdRe = null; window.fetch = (i, o) => { const u = String(i?.url ?? i); if (window.holdRe?.test((o?.method ?? 'GET') + ' ' + u)) return new Promise((ok) => held.push(Object.assign((s, b) => ok(new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } })), { url: u, body: o?.body }))); return real(i, o); }; })()`,
  });
  await page.send('Page.navigate', { url: `${srv.base}/${hash}` });
  await waitFor(page, 'the page', `!!document.querySelector('.composer textarea')`);
  return page;
}
// Up once a refusal has been rolled back, or a save taken.
const toasted = (page: Page, text = '') => waitFor(page, 'the toast', `!!document.querySelector('.cui-toast:popover-open')?.textContent.includes(${JSON.stringify(text)})`);

test('a job that ended keeps saying so when the Stop that raced it is refused', { skip }, async () => {
  const page = await open(`#/p/${projectId}`);
  await page.eval(`(async () => {
    const m = window.jobs = await import('/c/jobs.js');
    window.v = { id: 77, state: 'running', kind: { name: 'Build' }, machine: { name: 'box' }, log_tail: '', created_at: Date.now(), started_at: Date.now(), can: {}, mine: true };
    window.card = m.jobCard(77, v, 'chat'); document.body.append(card);
    holdRe = /POST .*jobs\\/77\\/stop/;
    m.act(v, 'stop').catch(() => {});
  })()`);
  await waitFor(page, 'the stop sent', 'held.length === 1');
  await page.eval(`jobs.onJobUpdate({ ...v, state: 'done', ended_at: Date.now() })`);
  const ended = await page.eval(`jobs.jobView(77).state + ' | ' + card.innerText.replace(/\\s+/g, ' ')`);
  await page.eval(`held[0](409, { error: 'That job has already ended.' })`);
  await toasted(page);
  const now = await page.eval(`jobs.jobView(77).state + ' | ' + card.innerText.replace(/\\s+/g, ' ')`);
  assert.match(String(now), /^done/);
  assert.equal(now, ended);
});

test("an owner's queued job offers Run now only when pressing it would change something (#3161)", { skip }, async () => {
  const page = await open(`#/p/${projectId}`);
  await page.eval(`(async () => {
    const [m, { account }] = await Promise.all([import('/c/jobs.js'), import('/c/base.js')]);
    window.jobs = m;
    holdRe = /jobs\\/8\\d/;
    window.put = (id, more, where = 'chat') => {
      const v = { id, state: 'queued', go_by: account.name, decider_id: account.id, kind: { name: 'Voices', reads: [] }, machine: 'box', limit_s: 3600, log_tail: '', created_at: Date.now(), ...more };
      const el = m.jobCard(id, v, where); document.body.append(el); return el;
    };
    window.offers = (el) => [...el.querySelectorAll('.jc-acts > *')].map((b) => b.textContent).join(', ');
  })()`);
  const offers = (id: number, more: object, where = 'chat') => page.eval(`offers(put(${id}, ${JSON.stringify(more)}, '${where}'))`);
  assert.equal(await offers(80, { go: 'now' }), 'Stop');
  assert.equal(await offers(81, { go: 'now' }, 'machines'), 'Stop');
  for (const [i, go] of ['hours', 'standing', 'builds'].entries()) assert.equal(await offers(82 + i, { go }), 'Run now, Stop', go);

  // While the go card is open, the chat's job card points at it and asks nothing itself; the Machines page has no go card.
  assert.equal(await offers(85, { state: 'needs-go', when: 'hours', go: null }), '');
  await page.eval(`(() => { const c = document.createElement('div'); c.dataset.goJob = '86'; document.body.append(c); })()`);
  assert.equal(await offers(86, { state: 'needs-go', when: 'hours', go: null }), 'Answer on the go card');
  assert.match(String(await offers(87, { state: 'needs-go', when: 'hours', go: null }, 'machines')), /^Run in job hours, Run now/);
  // Where jobs start by themselves (#3190), that card only offers to run it sooner.
  assert.equal(await offers(89, { state: 'needs-go', when: 'hours', go: null, auto: true }, 'machines'), 'Run now, Wait for job hours, No');
  assert.match(String(await page.eval(`put(90, { state: 'starting', go: 'auto', go_by: 'Cara' }).textContent`)), /No card needed: Cara lets jobs start by themselves in job hours/);

  // Pressed on a job-hours job: the button goes at once, and is back when the server refuses.
  await page.eval(`(() => { window.pressed = put(88, { go: 'hours' }); held.length = 0; [...pressed.querySelectorAll('button')].find((b) => b.textContent === 'Run now').click(); })()`);
  assert.equal(await page.eval('offers(pressed)'), 'Stop');
  // A double-click's second press lands on Stop, which has slid into its place: it stops nothing.
  await page.eval(`pressed.querySelector('.jc-acts button').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))`);
  assert.equal(await page.eval('jobs.jobView(88).state'), 'queued');
  await waitFor(page, 'the press sent', `held.some((r) => r.url.endsWith('/run-now'))`);
  await page.eval(`held.find((r) => r.url.endsWith('/run-now'))(409, { error: 'No.' })`);
  await toasted(page);
  assert.equal(await page.eval('offers(pressed)'), 'Run now, Stop');
});

test('a request that ended keeps saying so when the click that raced it is refused', { skip }, async () => {
  const page = await open(`#/t/${ticketId}`);
  await waitFor(page, "the chat's ticket", `import('/c/base.js').then((b) => !!b.view?.ticket)`);
  await page.eval(`(async () => {
    const { requestCard } = await import('/c/requestcard.js');
    window.view = (await import('/c/base.js')).view;
    window.rq = { id: 'r1', status: 'open', app: 'voice', appTitle: 'Voice', title: 'Record a line', what: 'a line', at: Date.now(), createdAt: Date.now(), items: [], files: [] };
    window.card = requestCard(${ticketId}, rq, ${projectId}); document.body.append(card);
    holdRe = /POST .*requests\\/r1/;
  })()`);
  await page.eval(`[...card.querySelectorAll('button')].find((b) => /cancel/i.test(b.textContent + b.title + b.ariaLabel)).click()`);
  await waitFor(page, 'the click sent', 'held.length === 1');
  await page.eval(`view.cards.get('r1').settle({ ...rq, status: 'answered', endedAt: Date.now(), endedBy: 'Voice', how: 'app' })`);
  const ended = await page.eval(`card.innerText.replace(/\\s+/g, ' ')`);
  await page.eval(`held[0](409, { error: 'That request has already ended.' })`);
  await toasted(page);
  const now = await page.eval(`card.innerText.replace(/\\s+/g, ' ')`);
  assert.equal(now, ended);
});

test("Can't do it on a request card puts the cursor in its reason box", { skip }, async () => {
  const page = await open(`#/t/${ticketId}`);
  await waitFor(page, "the chat's ticket", `import('/c/base.js').then((b) => !!b.view?.ticket)`);
  await page.eval(`(async () => {
    const { requestCard } = await import('/c/requestcard.js');
    const rq = { id: 'r2', status: 'open', app: 'voice', appTitle: 'Voice', title: 'Record a line', what: 'a line', at: Date.now(), createdAt: Date.now(), items: [], files: [] };
    window.card = requestCard(${ticketId}, rq, ${projectId}); document.body.append(card);
    [...card.querySelectorAll('button')].find((b) => b.textContent === "Can't do it").click();
  })()`);
  assert.equal(await page.eval(`card.querySelectorAll('.rq-decline textarea').length`), 1);
  assert.equal(await page.eval(`document.activeElement === card.querySelector('.rq-decline textarea')`), true);
});

/** A request card on the page with its reason box open and "half a reason" typed, the cursor after "half". @param id the request's id */
async function halfTyped(id: string) {
  const page = await open(`#/t/${ticketId}`);
  await waitFor(page, "the chat's ticket", `import('/c/base.js').then((b) => !!b.view?.ticket)`);
  await page.eval(`(async () => {
    const { requestCard } = await import('/c/requestcard.js');
    window.view = (await import('/c/base.js')).view;
    window.rq = { id: '${id}', status: 'open', app: 'voice', appTitle: 'Voice', title: 'Record a line', what: 'a line', at: Date.now(), createdAt: Date.now(), items: [], files: [] };
    window.card = requestCard(${ticketId}, rq, ${projectId}); document.body.append(card);
    window.press = (re) => [...card.querySelectorAll('button')].find((b) => re.test(b.textContent)).click();
    window.box = () => card.querySelector('.rq-decline textarea');
    holdRe = /POST .*requests\\/${id}/;
    press(/can't do it/i);
    box().value = 'half a reason';
    box().setSelectionRange(4, 4);
  })()`);
  return page;
}

test('a progress update on a request card leaves a half-typed reason, its cursor and the focus alone', { skip }, async () => {
  const page = await halfTyped('r3');
  await page.eval(`view.cards.get('r3').settle({ ...rq, progress: { line: 'Take 2 of 5', done: 2, of: 5 } })`);
  assert.deepEqual(await page.eval(`[box()?.value, box()?.selectionStart, document.activeElement === box(), card.innerText.includes('Take 2 of 5'), card.querySelectorAll('.rq-head').length]`), ['half a reason', 4, true, true, 1]);
  await page.eval(`view.cards.get('r3').settle({ ...rq, status: 'answered', endedAt: Date.now(), endedBy: 'Voice', how: 'app' })`);
  assert.deepEqual(await page.eval(`[!!box(), /Answered by Voice/.test(card.innerText)]`), [false, true]);
});

test('a refused Send on a request card opens the reason box again with its words', { skip }, async () => {
  const page = await halfTyped('r4');
  await page.eval(`press(/^send$/i)`);
  await waitFor(page, 'the reason sent', 'held.length === 1');
  assert.equal(await page.eval(`!!box()`), false, 'the card shows Declined at once');
  await page.eval(`held[0](500, { error: 'No.' })`);
  await toasted(page);
  assert.equal(await page.eval(`box()?.value`), 'half a reason');
  await page.eval(`box().value = 'the whole reason'`);
  await page.eval(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Retry').click()`);
  await waitFor(page, 'the retry sent', 'held.length === 2');
  assert.deepEqual(JSON.parse(await page.eval(`held[1].body`)), { reason: 'the whole reason' }, 'Retry sends the words as edited');
});

test('a refused Send after a progress update still opens the reason box again, and keeps the progress', { skip }, async () => {
  const page = await halfTyped('r5');
  await page.eval(`press(/^send$/i)`);
  await waitFor(page, 'the reason sent', 'held.length === 1');
  await page.eval(`view.cards.get('r5').settle({ ...rq, progress: { line: 'Take 2 of 5', done: 2, of: 5 } })`);
  await page.eval(`held[0](500, { error: 'No.' })`);
  await toasted(page);
  assert.deepEqual(await page.eval(`[box()?.value, card.innerText.includes('Take 2 of 5')]`), ['half a reason', true]);
});

test('a refused Send leaves the reason box closed when Back was pressed meanwhile', { skip }, async () => {
  const page = await halfTyped('r6');
  await page.eval(`press(/^send$/i)`);
  await waitFor(page, 'the reason sent', 'held.length === 1');
  await page.eval(`view.cards.get('r6').settle(rq)`);
  await page.eval(`press(/can't do it/i)`);
  await page.eval(`press(/^back$/i)`);
  await page.eval(`held[0](500, { error: 'No.' })`);
  await toasted(page);
  assert.equal(await page.eval(`!!box()`), false);
});

test('Enter twice sends a file comment once, and words typed while it sends are kept', { skip }, async () => {
  const page = await open(`#/t/${ticketId}`);
  await waitFor(page, "the chat's ticket", `import('/c/base.js').then((b) => !!b.view?.ticket)`);
  await page.eval(`(async () => {
    const m = await import('/c/artifacts.js');
    window.b = await import('/c/base.js');
    holdRe = /POST .*comments/;
    window.el = m.sharedViewer({ kind: 'html', name: 'a.html', abs: '/x/a.html', path: 'a.html', url: 'about:blank' });
    document.body.append(el);
  })()`);
  const has = await page.eval(`!!el.querySelector('.file-comment textarea')`);
  assert.ok(has, 'a comment box');
  await page.eval(`(() => { const t = el.querySelector('.file-comment textarea'); t.value = 'please fix'; t.dispatchEvent(new Event('input')); const k = () => t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); k(); k(); })()`);
  await waitFor(page, 'the comment sent', 'held.length >= 1');
  // and words typed while it sends
  await page.eval(`(() => { const t = el.querySelector('.file-comment textarea'); t.value = 'a second thought'; t.dispatchEvent(new Event('input')); held[0](200, { ok: true }); })()`);
  await waitFor(page, 'the send answered', `el.querySelector('.file-comment').innerText.includes('Sent to')`);
  assert.equal(await page.eval('held.length'), 1);
  assert.equal(await page.eval(`el.querySelector('.file-comment textarea').value`), 'a second thought');
});

test('a cloud switch clicked twice, both refused, ends where the server is', { skip }, async () => {
  const page = await open(`#/p/${projectId}`);
  await page.eval(`(async () => { const m = await import('/c/settings-cloud.js'); window.el = m.cloudSessionsField(); document.body.append(el); })()`);
  await waitFor(page, 'loaded', `!el.querySelector('[role=switch]').disabled`);
  await page.eval(`holdRe = /PUT .*app\\/settings/`);
  const at = () => page.eval(`el.querySelector('[role=switch]').getAttribute('aria-checked')`);
  const was = await at();
  await page.eval(`(() => { const s = el.querySelector('[role=switch]'); s.click(); s.click(); })()`);
  for (let i = 0; i < 2; i++) {
    await waitFor(page, 'a send', `held.length > ${i}`);
    await page.eval(`held[${i}](500, { error: 'no' })`);
  }
  await toasted(page);
  assert.equal(await at(), was);
});

test('two memory saves that both fail end on the text the server has, and Save works again', { skip }, async () => {
  const page = await open(`#/p/${projectId}`);
  await waitFor(page, 'the scheme', `import('/c/base.js').then((b) => !!b.view?.project)`);
  await page.eval(`(async () => {
    holdRe = /memory-files/;
    const m = await import('/c/memory.js');
    window.el = m.memoryPage(); document.body.append(el);
  })()`);
  await waitFor(page, 'the notes read', `held.some((h) => /memory-files$/.test(h.url))`);
  await page.eval(
    `held.filter((h) => !h.done).forEach((h) => { h.done = 1; h(200, { folders: [{ id: 'm', label: 'Minions', kind: 'minions', reachable: true, index: '- [A](a.md)', notes: [{ file: 'a.md', name: 'a', type: 'project', text: 'orig', bytes: 4, modified: Date.now(), inIndex: true, flags: ${FLAGS} }] }] }); })`,
  );
  await waitFor(page, 'the note', `!!el.querySelector('.memory-edit')`);
  const n0 = await page.eval('held.length');
  const save = (t: string) => page.eval(`(() => { el.querySelectorAll('details').forEach((d) => (d.open = true)); const b = (x) => [...el.querySelectorAll('button')].find((q) => q.textContent === x && !q.hidden); b('Edit').click(); el.querySelector('.memory-edit').value = '${t}'; b('Save').click(); })()`);
  await save('t1');
  await save('t2');
  await waitFor(page, 'the first save', `held.length > ${n0}`);
  await page.eval(`held[${n0}](500, { error: 'restarting' })`);
  await waitFor(page, 'the second save', `held.length > ${Number(n0) + 1}`);
  const was = JSON.parse(String(await page.eval(`held[${Number(n0) + 1}].body`))).was;
  await page.eval(`held[${Number(n0) + 1}](409, { error: 'This note changed since you opened it' })`);
  await toasted(page);
  const shown = await page.eval(`el.querySelector('.memory-text').textContent`);
  assert.equal(shown, 'orig');
  assert.equal(await page.eval(`el.querySelector('.memory-edit').value`), 't2');
  // The editor is open again with their words.
  await page.eval(`[...el.querySelectorAll('button')].find((q) => q.textContent === 'Save' && !q.hidden).click()`);
  await waitFor(page, 'a save after both failed', `held.length > ${Number(n0) + 2}`);
  assert.equal(JSON.parse(String(await page.eval(`held[${Number(n0) + 2}].body`))).was, 'orig');
});

test('editing the style guide again before the save answers is no conflict', { skip }, async () => {
  const page = await open(`#/p/${projectId}`);
  await waitFor(page, 'the scheme', `import('/c/base.js').then((b) => !!b.view?.project)`);
  await page.eval(`holdRe = /look-book(\\/guide)?$/; location.hash = '#/p/${projectId}/look-book'`);
  await waitFor(page, 'the look book read', `held.some((h) => /look-book$/.test(h.url))`);
  await page.eval(`held.find((h) => /look-book$/.test(h.url))(200, { rounds: [], guide: { text: '- rule one', version: 'v1', path: 'x' } })`);
  await waitFor(page, 'the guide', `!!document.querySelector('.look-guide button')`);
  const b = (x: string) => `[...document.querySelectorAll('.look-guide button')].find((q) => q.textContent === '${x}').click()`;
  await page.eval(b('Edit'));
  await page.eval(`document.querySelector('.look-guide-text').value = '- rule two'`);
  await page.eval(b('Save'));
  await page.eval(b('Edit'));
  const guides = `held.filter((h) => /guide$/.test(h.url))`;
  await waitFor(page, 'the save', `${guides}.length === 1`);
  await page.eval(`${guides}[0](200, { guide: { text: '- rule two', version: 'v2', path: 'x' } })`);
  await toasted(page, 'Style guide saved');
  await page.eval(`document.querySelector('.look-guide-text').value = '- rule three'`);
  await page.eval(b('Save'));
  await waitFor(page, 'the second save', `${guides}.length === 2`);
  const v = JSON.parse(String(await page.eval(`${guides}[1].body`))).version;
  assert.equal(v, 'v2');
  // Saved twice more before an answer: each waits for the one ahead, then builds on the version it names.
  const save = async (text: string) => {
    await page.eval(b('Edit'));
    await page.eval(`document.querySelector('.look-guide-text').value = '${text}'`);
    await page.eval(b('Save'));
  };
  const answer = (i: number, version: string) => page.eval(`${guides}[${i}](200, { guide: { text: '- a rule', version: '${version}', path: 'x' } })`);
  await save('- rule four');
  await answer(1, 'v3');
  await waitFor(page, 'the third save', `${guides}.length === 3`);
  // The third is still out: the earlier answer must not have dropped it from the chain.
  await save('- rule five');
  assert.equal(await page.eval(`${guides}.length`), 3);
  await answer(2, 'v4');
  await waitFor(page, 'the fourth save', `${guides}.length === 4`);
  assert.equal(JSON.parse(String(await page.eval(`${guides}[3].body`))).version, 'v4');
});
