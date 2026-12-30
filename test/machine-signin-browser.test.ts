// Signing a computer in to Claude from the Machines page (#3025) in a real browser: the real server, the computer's own
// program and its real script, and a fake claude in place of Claude Code (test/worker-signin-pod.ts).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { accountDir, ACCOUNTS, Worker } from '../public/machine-worker.mjs';
import { WorkerAgent } from '../public/worker-agent.mjs';
import { chromium, launch, skipMessage, type Browser, type Page } from './browser.ts';
import { bootServer, ok, tempRoot, until, type Booted } from './helpers.ts';
import { signInPod } from './worker-signin-pod.ts';

const bin = chromium();
const skip = !bin && skipMessage;
const tmp = tempRoot('machine-signin-browser-');
const pod = signInPod(tmp.path('pc'));
let srv: Booted;
let agent: WorkerAgent;
let going: Promise<unknown>;
let browser: Browser;
let page: Page;

before(async () => {
  if (skip) return;
  srv = await bootServer({ root: tmp.path('srv') });
  const project = ok(await srv.call('/api/projects', { name: 'Delve' })).id;
  const { machine, token } = ok(await srv.call('/api/machines', { name: 'pc', mine: true }));
  ok(await srv.call(`/api/machines/${machine.id}`, { worker: true }, 'PATCH'));
  agent = new WorkerAgent({ config: { root: tmp.path('w'), image: 'img', workers: 2, threads: 4, memory_gb: 8, disk_gb: 60 }, appUrl: srv.base, token, Worker, accounts: { ACCOUNTS, accountDir }, run: pod.run, spawn: pod.spawn, log: () => {} });
  agent.wsl = false;
  going = agent.start();
  await until('the worker', async () => (await srv.call('/api/machines')).data[0].worker.signs === true);
  browser = await launch(bin!);
  // A phone's width: the sign-in has to work from one.
  page = await browser.page('data:text/html,<script>window.ready=true</script>', { width: 390, height: 844 });
  const [name, value] = srv.cookie.split('=');
  await page.send('Network.setCookie', { name, value, url: srv.base });
  await page.send('Page.navigate', { url: `${srv.base}/#/p/${project}/machines` });
  await until('the row', () => page.eval<boolean>(`!!${row}`).catch(() => false));
});
after(async () => {
  agent?.stop();
  await going;
  await browser?.close();
  await srv?.stop();
  await tmp.teardown();
});

const row = `document.querySelector('.mrow[data-name="pc"]')`;
const flow = `${row}.querySelector('.worker-login-flow')`;
const input = `${flow}.querySelector('input')`;
const button = (label: string) => `[...${row}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
/** The "it hung" deadline, not waitFor's 10 s: the computer's program is on this box too, beside other tests. A timeout says what the row showed. */
async function wait(what: string, expression: string) {
  let seen = '';
  await until(
    what,
    async () => {
      const [yes, text] = await page.eval<[boolean, string]>(`(() => { const text = ${row}?.innerText ?? 'no row'; try { return [!!(${expression}), text]; } catch { return [false, text]; } })()`).catch(() => [false, 'no page'] as [boolean, string]);
      seen = text;
      return yes;
    },
    undefined,
    () => seen,
  );
}
/** Do `clicks`, whose next `n` sign-in requests each wait for answer(). */
const held = (n: number, clicks: string) =>
  page.eval(
    `(() => { const real = window.fetch; let left = ${n}; window.fetch = async (u, o) => { if (!String(u).includes('claude-signin') || (o?.method ?? 'GET') === 'GET') return real(u, o); if (!--left) window.fetch = real; const yes = await new Promise((r) => (window.answer = r)); window.answer = null; return yes ? real(u, o) : new Response('{"error":"pc is offline or asleep"}', { status: 409, headers: { 'Content-Type': 'application/json' } }); }; ${clicks}; })()`,
  );
/** Let the waiting request through, or refuse it. */
async function answer(yes: boolean) {
  await wait('the request', 'window.answer');
  await page.eval(`window.answer(${yes})`);
}
/** An update of the machines, on the page: its new note is there. */
async function redrawn(notes: string) {
  ok(await srv.call(`/api/machines/${(await srv.call('/api/machines')).data[0].id}`, { notes }, 'PATCH'));
  await wait(`the row with "${notes}"`, `[...${row}.querySelectorAll('input, textarea')].some((i) => i.value === ${JSON.stringify(notes)}) || ${row}.textContent.includes(${JSON.stringify(notes)})`);
}
const paste = (code: string) => page.eval(`(() => { const i = ${input}; i.focus(); i.value = ${JSON.stringify(code)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

test('from its entry in To fix (#3106): progress in the click itself, the link, a half-typed code kept through redraws, then signed in', { skip }, async () => {
  const entry = `document.querySelector('#machine-to-fix .mprob')`;
  const flow = `${entry}.querySelector('.worker-login-flow')`;
  const input = `${flow}.querySelector('input')`;
  const button = (label: string) => `[...${entry}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
  const paste = (code: string) => page.eval(`(() => { const i = ${input}; i.focus(); i.value = ${JSON.stringify(code)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await wait('the word', `/Never signed in to Claude/.test(${row}.textContent) && !!${button('Sign in')}`);
  const now = await page.eval<string>(`(() => { ${button('Sign in')}.click(); return ${flow}?.textContent ?? ''; })()`);
  assert.match(now, /Starting Claude Code's sign-in on pc/, 'shown in the click, before the server answers');
  assert.equal(await page.eval(`!!${button('Sign in')}`), false, 'no second button to start it while it goes on');
  await wait('the link', `${flow}.querySelector('a').href === 'https://claude.com/cai/oauth/authorize?code=true&state=abc'`);
  assert.equal(await page.eval(`${flow}.querySelector('a').target`), '_blank');
  await paste('good-');
  // A machines update draws the row again: the box keeps its text and the cursor.
  const old = await page.eval<boolean>(`(window.oldBox = ${input}, true)`);
  assert.ok(old);
  ok(await srv.call(`/api/machines/${(await srv.call('/api/machines')).data[0].id}`, { notes: 'moved' }, 'PATCH'));
  await wait('the row drawn again', `${input} !== window.oldBox`);
  assert.deepEqual(await page.eval(`[${input}.value, document.activeElement === ${input}]`), ['good-', true]);
  await paste('good-code');
  assert.match(await page.eval<string>(`(() => { ${button('Finish signing in')}.click(); return ${flow}.textContent; })()`), /Checking the code on pc/);
  await wait('signed in', `/Signed in\\./.test(${entry}.textContent)`);
  await wait('the chip, by itself', `/Claude: signed in/.test(${row}.textContent)`);
  assert.equal(pod.file('.claude/.credentials.json'), 'new login');
});

test('a wrong code says why and offers another go; Cancel puts it away; the old login is still there', { skip }, async () => {
  await page.eval(`(() => { const h = ${row}.querySelector('.mrow-head'); if (h.getAttribute('aria-expanded') !== 'true') h.click(); })()`);
  await wait('its button', `!${button('Sign in again')}.disabled`);
  await page.eval(`${button('Sign in again')}.click()`);
  await wait('the box', `!!${input}`);
  assert.equal(await page.eval(`${input}.value`), '', 'the last code is not kept');
  await paste('bad-code');
  await page.eval(`${button('Finish signing in')}.click()`);
  await wait('why', `/Anthropic didn't take that code/.test(${flow}.querySelector('[role=alert]').textContent)`);
  assert.equal(pod.file('.claude/.credentials.json'), 'new login');
  await page.eval(`${button('Try again')}.click()`);
  await wait('the box again', `!!${input}`);
  await page.eval(`${button('Cancel')}.click()`);
  await wait('it put away', `!${flow}`);
  await until('claude to end', () => !pod.alive());
  assert.match(await page.eval<string>(`${row}.textContent`), /Claude: signed in/);
});

test('it shows in one place: where it was started in the open row, under the closed row, and after a reload', { skip }, async () => {
  const flows = `${row}.querySelectorAll('.worker-login-flow').length`;
  const inSteps = `!!${row}.querySelector('.mrow-steps .worker-login-flow')`;
  const head = `${row}.querySelector('.mrow-head').click()`;
  await wait('its button', `!${button('Sign in again')}.disabled`);
  await page.eval(`${button('Sign in again')}.click()`);
  await wait('the box', `!!${input}`);
  assert.deepEqual(await page.eval(`[${flows}, ${inSteps}]`), [1, false]);
  await page.eval(head);
  await wait('it under the closed row', `${flows} === 1 && ${inSteps}`);
  await page.send('Page.reload');
  await wait('it after a reload', `${flows} === 1 && ${inSteps} && !!${input}`);
  await page.eval(`${button('Cancel')}.click()`);
  await wait('it put away', `!${flow}`);
  await until('claude to end', () => !pod.alive());
  await page.eval(head);
});

test('a start the server refuses goes back to the button, saying why', { skip }, async () => {
  await wait('its button', `!${button('Sign in again')}.disabled`);
  await held(1, `${button('Sign in again')}.click()`);
  await answer(false);
  await wait('it gone', `!${flow} && /offline or asleep/.test(document.body.textContent)`);
  assert.equal(await page.eval(`${button('Sign in again')}.disabled`), false);
  // Its Retry, refused too once the row has been drawn afresh, goes back again.
  await redrawn('moved again');
  await held(1, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Retry').click()`);
  await wait('it starting', `/Starting Claude Code/.test(${flow}.textContent)`);
  // An update from before the server took it leaves it on show until the answer is in.
  await redrawn('moved while it starts');
  assert.match(await page.eval<string>(`${flow}?.textContent ?? 'gone'`), /Starting Claude Code/);
  await answer(false);
  await wait('it gone again', `!${flow}`);
});

test('a code refused because the sign-in had ended leaves no dead link and box up', { skip }, async () => {
  await page.eval(`${button('Sign in again')}.click()`);
  await wait('the box', `!!${input}`);
  await paste('late-code');
  await held(1, `${button('Finish signing in')}.click()`);
  await wait('it checking', `/Checking the code/.test(${flow}.textContent)`);
  const m = (await srv.call('/api/machines')).data[0];
  ok(await srv.call(`/api/machines/${m.id}/claude-signin?id=${m.worker.signin.id}`, undefined, 'DELETE'));
  await redrawn('moved while it checks');
  await answer(false);
  await wait('why', `/send the code/.test(document.body.textContent)`);
  await wait('it gone', `!${flow}`);
});

test('Cancel, then Sign in before the cancel is answered: each answer settles its own click', { skip }, async () => {
  const shown = () => page.eval<string>(`${flow}?.textContent ?? 'gone'`);
  const overlap = async () => {
    await wait('the box', `!!${input}`);
    await held(2, `${button('Cancel')}.click(); ${button('Sign in again')}.click()`);
    assert.match(await shown(), /Starting Claude Code/);
  };
  await wait('its button', `!${button('Sign in again')}.disabled`);
  await page.eval(`${button('Sign in again')}.click()`);

  // Both refused: the one still going on that computer is back.
  await overlap();
  await answer(false);
  await answer(false);
  await wait('the first one back', `!!${input}`);

  // The cancel lost and the start taken: it joins that one, with no update to say so.
  await overlap();
  await answer(false);
  await answer(true);
  await wait('the one going on', `!!${input}`);

  // The cancel taken, its update in while the start waits, and the start refused: the button is back.
  await overlap();
  await answer(true);
  await wait('the start to be sent', 'window.answer');
  await redrawn('moved after the cancel');
  assert.match(await shown(), /Starting Claude Code/);
  await answer(false);
  await wait('it gone', `!${flow}`);
  await until('claude to end', () => !pod.alive());
});

test("on a VM's row, inside its host: the click shows over an update, and a refusal after it goes back", { skip }, async () => {
  await held(1, '0');
  const got = await page.eval<unknown[]>(`(async () => {
    const mod = (name) => import(performance.getEntriesByType('resource').find((r) => r.name.includes('/' + name)).name);
    const [{ onMachinesUpdate }, { startSignIn }, { rowNow, withRow }] = [await mod('settings-machines.js'), await mod('machine-signin.js'), await mod('machine-rows.js')];
    const [m] = await (await fetch('/api/machines')).json();
    const update = () => {
      const vm = { ...structuredClone(m), id: 901, name: 'pc-vm', vm_of: 900 };
      vm.worker.signin = null;
      onMachinesUpdate([{ ...structuredClone(m), id: 900, name: 'desk', worker: null, vms: [vm] }]);
      return vm;
    };
    try {
      const first = update();
      const going = startSignIn(first, 1, () => {}).catch(() => {});
      const second = update();
      const seen = [first.worker.signin?.step, second.worker.signin?.step, rowNow(first) === second, withRow([{ id: 900, vms: [second, { id: 902 }] }], { id: 901, name: 'answered' })[0].vms.map((v) => v.name ?? v.id)];
      while (!window.answer) await new Promise(requestAnimationFrame);
      window.answer(false);
      await going;
      return [...seen, second.worker.signin];
    } finally {
      onMachinesUpdate([m]);
    }
  })()`);
  assert.deepEqual(got, ['starting', 'starting', true, ['answered', 902], null]);
});

test('the pasted command stays, folded', { skip }, async () => {
  const fold = `[...${row}.querySelectorAll('details')].find((d) => /Or sign in from/.test(d.querySelector('summary').textContent))`;
  assert.equal(await page.eval(`${fold}.open`), false);
  assert.match(await page.eval<string>(`${fold}.textContent`), /citadel-worker signin/);
});

test('signed in to another organization than that account: it says so, never that it worked', { skip }, async () => {
  const [said, away] = await page.eval<string[]>(`(async () => {
    const { signInPart } = await import('/machine-worker-row.js');
    const [m] = await (await fetch('/api/machines')).json();
    Object.assign(m.worker, { accounts: [{ n: 1, there: 'other' }], signin: { id: 'x', n: 1, step: 'done', why: null } });
    const org = signInPart(m, () => {}).textContent;
    Object.assign(m.worker, { here: false, signin: { id: 'x', n: 1, step: 'failed', why: 'It went offline.' } });
    return [org, signInPart(m, () => {}).textContent];
  })()`);
  assert.match(said, /signed in to a different Claude organization than your account 1/);
  assert.doesNotMatch(said, /use this login/);
  assert.match(away, /unchanged\. Try again once it is back online/);
});

test("a link to an account's sign-in lands on it though Citadel believes the account is fine: signed in, with another go", { skip }, async () => {
  const [{ id: project }] = (await srv.call('/api/projects')).data;
  for (const n of ['/1', '']) {
    await page.eval(`location.hash = '#/home'`);
    await wait('it to leave', `location.hash.startsWith('#/home')`);
    await page.eval(`location.hash = '#/p/${project}/machines/pc/signin${n}'`);
    const under = `${row}.querySelector('.mrow-steps')`;
    await wait('its sign-in under the head', `/Claude: signed in/.test(${under}.textContent) && !![...${under}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Sign in again')`);
    await wait('its plain address, not Home', `location.hash === '#/p/${project}/machines/pc'`);
    assert.equal(await page.eval(`!!${flow}`), false, 'a sign-in that works is not started over by a link');
  }
  await page.eval(`location.hash = '#/home'`);
  await wait('it to leave', `location.hash.startsWith('#/home')`);
  await page.eval(`location.hash = '#/p/${project}/machines'`);
  await wait('the page opened plainly shows only the row', `!${row}.querySelector('.mrow-steps')`);
});
