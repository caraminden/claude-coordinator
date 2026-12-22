// Lost input and stuck saves across Citadel's pages (#2795, wave 4's review): typed text, focus and saves survive redraws,
// late answers and quick clicks. Citadel's real front end in headless Chromium (test/browser.ts), with fetch answered in the page.
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { chromium, launch, waitFor, type Browser, serveApp, skipMessage, type App, type Page } from './browser.ts';
import { pageStub } from './page-stub.ts';

const bin = chromium();
const skip = !bin && skipMessage;

const STUB = pageStub(
  `
  window.ready = true;
  window.errors = [];
  addEventListener('error', (e) => errors.push(String(e.message)));
  addEventListener('unhandledrejection', (e) => errors.push(String(e.reason?.stack ?? e.reason)));
  window.calls = [];
  window.waits = [];
  window.fails = [];
  window.hold = (match) => { const w = { match }; w.wait = new Promise((r) => { w.open = r; }); waits.push(w); return w; };
  window.failNext = (match) => fails.push(match);
  const project = (id) => ({ id, name: id === 1 ? 'Alpha' : 'Beta', instructions: '', skills_off: '', ship_path: 'citadel', go_from: 'high', approval_rules: '' });
  const chat = (id) => ({ id: 100 + id, project_id: id, kind: 'coordinator', number: 0, title: 'Taskmaster', status: 'idle', updated_at: now, created_at: now });
  window.needs = ['alpha', 'beta', 'gamma'];
  window.mine = { everywhere: { text: 'old' }, scheme: { text: '' } };
  window.schedule = { id: 5, project_id: 1, name: 'Nightly', brief: 'Look.', when: 'daily', cron: '0 0 * * *', category: 'Ops', type: 'chore', model: null, effort: null, defaults: { model: 'claude-sonnet-5-6', effort: 'medium', from: 'table' }, paused: 0, next_run_at: now + 1e6, min_minions: 3, gate_scope: 'scheme', once: 0, runs: [], trigger_kind: null };
  window.skill = { kind: 'skill', name: 'own-skill', slug: 'own-skill', source: 'kit', trigger: 'when asked', what: 'Does a thing' };
  window.registry = { globalOwner: 2, keys: [{ key: 'area', label: 'Area', value_kind: 'enum', multi: false, status: 'active', reviewed: true, scope: 'scheme', created_by: 'cara', description: '', values: [{ value: 'ui', aliases: [], status: 'proposed', reviewed: false, created_by: 'josh', description: '' }] }] };
  const node = (key, number, col) => ({ key, id: number, number, project: 1, col, status: 'idle', state: null, title: 'Minion ' + number });
  window.chains = () => [{ key: 'c1', title: 'A chain', kinds: ['start_after'], nodes: [node('n1', 1, 0), node('n2', 2, 1)], edges: [{ from: 'n2', to: 'n1', kind: 'start_after', label: '' }] }];
  window.cap = 5;
  const ciScheme = () => ({ id: 1, name: 'Alpha', view: { slug: 'a/b', at: now, workflows: [], runs: [], runners: [], queue: [], running: [], waiting: [], hosted: [] }, problems: [{ key: 'red:1', title: 'CI: build is over its line', why: '', fix: '', over: { job: 'build', size: 9 } }], accepted: [] });
  window.answers = async (method, path, body) => {
    if (/^api\\/tickets\\/\\d+\\/events$/.test(path)) return reply(200, { events: [], more: false, tasks: [] });
    if (path === 'api/projects') return reply(200, [1, 2].map((id) => ({ id, name: project(id).name, inbox: 0, icon: null })));
    let m = path.match(/^api\\/projects\\/(\\d)$/);
    if (m && method === 'GET') return reply(200, { project: project(+m[1]), coordinator: chat(+m[1]), tickets: [], seen: {}, person_notes: {}, pins: [], builds: [] });
    if (m) return reply(200, { ...project(+m[1]), ...body });
    if (/my-instructions$/.test(path)) {
      if (method === 'PUT') { mine[body.scope] = { text: body.text.trim() }; return reply(200, mine); }
      return reply(200, mine);
    }
    if (/machine-needs$/.test(path)) {
      if (method === 'PUT') needs = body.needs;
      return reply(200, { set: needs, found: [] });
    }
    if (/skills\\/detail$/.test(path)) return reply(200, { used: [], types: [], named: { rows: [] }, description: 'D', text: 'T' });
    if (/skills$/.test(path)) return reply(200, { items: [skill], off: [], days: 14, canKit: true, kitScheme: 1, usage: { skills: {}, agents: {} } });
    if (/schedules$/.test(path)) return reply(200, { schedules: [structuredClone(schedule)] });
    if (/schedule-audits$/.test(path)) return reply(200, { audits: [] });
    if (path === 'api/schedules/5') { Object.assign(schedule, body); return reply(200, schedule); }
    if (/properties$/.test(path)) return reply(200, structuredClone(registry));
    if (/properties\\/review$/.test(path)) { registry.keys[0].values[0].status = 'active'; registry.keys[0].values[0].reviewed = true; return reply(200, {}); }
    if (/properties\\/values$/.test(path)) { registry.keys[0].values.push({ value: body.values[0].value, aliases: [], status: 'active', reviewed: true, created_by: 'cara', description: '' }); return reply(200, { added: [1], updated: [], unreviewed: [] }); }
    if (/chains$/.test(path)) return reply(200, { chains: chains() });
    if (path === 'api/costs') return reply(200, { days: [], week: { limit: 100, parts: [] }, split: { people: [], schemes: [] }, outside: [{ project_id: 1, name: 'Alpha', cap_usd: cap, month_usd: 1, services: [] }] });
    if (/spend$/.test(path)) { if (body.cap_usd < 0) return reply(400, { error: 'No' }); cap = body.cap_usd; return reply(200, {}); }
    if (path === 'api/ci/pool' || path === 'api/host-load') return reply(200, null);
    if (path === 'api/ci') return reply(200, { schemes: [ciScheme()], pcs: [], pool: null });
    if (path === 'api/home') return reply(200, { items: [], tickets: [], schemes: [], seen: {}, days: [], read: (window.homeReads = (window.homeReads ?? 0) + 1) });
    if (path === 'api/releases') return reply(200, { schemes: [] });
    if (/test-health$/.test(path)) return reply(200, { now, fast: { files: [] }, landReds: [], flakes: [], beforeFix: [] });
  };
  async function route(path, url, init) {
    const method = init?.method ?? 'GET';
    const line = method + ' ' + path;
    calls.push(line);
    const bad = fails.findIndex((f) => line.includes(f));
    const refused = bad >= 0 && (fails.splice(bad, 1), true);
    const answer = refused ? reply(500, { error: 'No' }) : await answers(method, path, init?.body ? JSON.parse(init.body) : null);
    const at = waits.findIndex((w) => line.includes(w.match));
    if (at >= 0) await waits.splice(at, 1)[0].wait;
    return answer;
  }
  window.count = (text) => calls.filter((c) => c.includes(text)).length;
  window.q = (sel) => document.querySelector(sel);
  window.button = (text, within = 'body') => [...document.querySelectorAll(within + ' button')].find((b) => b.textContent.trim().startsWith(text));
  window.drawn = async () => { for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame); };
`,
  { hello: true },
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
const opened: Page[] = [];
afterEach(async () => {
  for (const page of opened.splice(0)) await page.send('Page.close');
});

async function open(hash: string, shown: string): Promise<Page> {
  const page = await browser.page(`${app.base}${hash}`, { width: 1440, height: 900 });
  opened.push(page);
  await waitFor(page, hash, shown).catch(async (e) => {
    throw new Error(`${e.message}: ${await page.eval('JSON.stringify([errors.slice(0, 3), calls.slice(-8)])')}`);
  });
  await page.eval('drawn()');
  return page;
}

test('two quick saves of your instructions, the first refused, end saying the kept text is saved', { skip }, async () => {
  const page = await open('#/p/1/my-instructions', `!!q('.my-instructions textarea')`);
  await page.eval(`window.a = hold('PUT api/projects/1/my-instructions'); failNext('PUT api/projects/1/my-instructions');
    window.t = q('.my-instructions textarea'); window.save = () => [...document.querySelectorAll('.my-instructions button')].find((b) => /^Save/.test(b.textContent.trim()) && !b.disabled).click();
    t.value = 'first'; t.dispatchEvent(new Event('input')); save(); t.value = 'second'; t.dispatchEvent(new Event('input')); save(); a.open()`);
  await waitFor(page, 'both sent', `count('PUT api/projects/1/my-instructions') === 2`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`q('.my-instructions').textContent.includes('Not saved.')`), false);
});

test('three quick removals of machine needs stay removed', { skip }, async () => {
  const page = await open('#/p/1/approvals', `!!q('.rules-chip button[aria-label="Remove alpha"]')`);
  await page.eval(`q('[aria-label="Remove alpha"]').closest('details').open = true; window.a = hold('PUT api/projects/1/machine-needs'); window.b = hold('PUT api/projects/1/machine-needs');
    q('[aria-label="Remove alpha"]').click(); q('[aria-label="Remove beta"]').click(); a.open()`);
  await waitFor(page, 'the second on its way', `count('PUT api/projects/1/machine-needs') === 2`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`!!q('[aria-label="Remove beta"]')`), false, 'the first answer does not bring beta back');
  await page.eval(`q('[aria-label="Remove gamma"]').click(); b.open()`);
  await waitFor(page, 'all three', `count('PUT api/projects/1/machine-needs') === 3`);
  await page.eval('drawn()');
  assert.deepEqual(await page.eval('needs'), []);
});

test('a shipping pick that went through takes an older refused one off Retry, whatever else each moved', { skip }, async () => {
  const seg = '.rules-seg[aria-label="How a change ships"]';
  const page = await open('#/p/1/approvals', `!!q('${seg}')`);
  await page.eval(`failNext('PATCH api/projects/1'); window.pick = (text) => button(text, '${seg}').click(); pick('PR, a person merges')`); // also moves the go and an approval
  await waitFor(page, 'the refusal', `!!q('.cui-toast-action')`);
  await page.eval(`pick('PR, auto-merge')`);
  await waitFor(page, 'the second pick sent', `count('PATCH api/projects/1') === 2`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`q('.cui-toast').matches(':popover-open')`), false, 'gone at once, not when its time ran out');
});

test("a skill row's Tune brief stays with its scheme", { skip }, async () => {
  const page = await open('#/p/1/skills', `!!q('.sk-row')`);
  await page.eval(`q('.sk-row summary').click()`);
  await waitFor(page, 'the row', `!!button('Tune', '.sk-row')`);
  await page.eval(`button('Tune', '.sk-row').click(); const t = q('.sk-brief'); t.value = 'typed for Alpha'; t.dispatchEvent(new Event('input'))`);
  await page.eval(`location.hash = '#/p/2/skills'`);
  await waitFor(page, 'the other scheme', `count('api/projects/2/skills') > 0 && !!q('.sk-row')`);
  await page.eval(`if (!q('.sk-row').open) q('.sk-row summary').click()`);
  await page.eval('drawn()');
  assert.notEqual(await page.eval(`q('.sk-brief')?.value ?? ''`), 'typed for Alpha');
});

test('a settings event redraws the Skills page only for skills_off, and a redraw keeps the Tune caret', { skip }, async () => {
  const page = await open('#/p/1/skills', `!!q('.sk-row')`);
  await page.eval(`q('.sk-row summary').click()`);
  await waitFor(page, 'the row', `!!button('Tune', '.sk-row')`);
  await page.eval(`button('Tune', '.sk-row').click(); window.t = q('.sk-brief'); t.value = 'typed'; t.dispatchEvent(new Event('input')); t.focus(); t.setSelectionRange(2, 2);
    window.send = (skills_off) => es.onmessage({ data: JSON.stringify({ type: 'project', project: { id: 1, name: 'Alpha', instructions: 'new', skills_off } }) })`);
  await page.eval(`send('')`);
  await page.eval('drawn()');
  assert.equal(await page.eval('document.activeElement === t'), true, 'another setting changed: no redraw');
  await page.eval(`send('other')`);
  await page.eval('drawn()');
  assert.deepEqual(await page.eval(`[document.activeElement?.className.includes('sk-brief'), document.activeElement?.selectionStart, document.activeElement?.value]`), [true, 2, 'typed']);
});

test("a schedule's refused checkbox save is put back on screen while it keeps the focus", { skip }, async () => {
  const page = await open('#/p/1/schedules/5', `!!q('.schedules-main .schedule-gate input[type=checkbox]')`);
  await page.eval(`window.box = () => q('.schedules-main .schedule-gate input[type=checkbox]'); box().closest('details').open = true`);
  await page.eval('drawn()'); // the row's toggle, which keeps it open across a redraw
  await page.eval(`failNext('PATCH api/schedules/5'); box().focus(); box().click()`);
  await waitFor(page, 'the refusal', `!!q('.cui-toast, .toast') || document.body.textContent.includes("Couldn't change")`);
  await page.eval('drawn()');
  assert.deepEqual(await page.eval(`[box().checked, document.activeElement === box()]`), [false, true]);
});

test('the reason typed beside "Accept it over its line" outlives a redraw', { skip }, async () => {
  const page = await open('#/p/1/releases/1/overview', `!!q('.ci-accept-why')`);
  await page.eval(`for (const d of document.querySelectorAll('.releases-main details')) d.open = true; window.old = q('.ci-accept-why'); old.value = 'on purpose'; old.dispatchEvent(new Event('input')); old.blur(); location.hash = '#/p/1'`);
  await page.eval('drawn()');
  await page.eval(`location.hash = '#/p/1/releases/1/overview'`);
  await page.eval('drawn()');
  await waitFor(page, 'the box again', `!!q('.ci-accept-why') && q('.ci-accept-why') !== old`);
  assert.equal(await page.eval(`q('.ci-accept-why').value`), 'on purpose');
});

test("Releases' 30 s poll reads test health again", { skip }, async () => {
  const page = await open('#/p/1/releases/1/health', `count('test-health') === 1`);
  // The poller waits while the tab is hidden and reads at once when asked to; shorten its wait.
  // timing-ok: shortens the page's own poll wait, the test waits on what the poll does
  await page.eval(`const was = window.setTimeout; window.setTimeout = (f, ms, ...a) => was(f, ms > 20000 ? 50 : ms, ...a)`);
  await page.eval(`location.hash = '#/p/1/settings'`);
  await page.eval(`location.hash = '#/p/1/releases/1/health'`);
  await waitFor(page, 'a poll read', `count('test-health') >= 3`);
});

test('keepView gives the focus back to the same keyed row after the list shifts, and to none when it is gone', { skip }, async () => {
  const page = await open('#/p/1', `!!q('.sidebar')`);
  const got = await page.eval<(string | null)[]>(`import('/base.js').then(({ keepView }) => {
    const root = document.createElement('div');
    document.body.append(root);
    const row = (s) => { const d = document.createElement('div'); d.dataset.key = s[0]; const b = document.createElement('button'); b.textContent = s; d.append(b); return d; };
    const run = (before, after) => { root.replaceChildren(...before.map(row)); root.children[1].firstChild.focus(); keepView(root, () => root.replaceChildren(...after.map(row))); return root.contains(document.activeElement) ? document.activeElement.textContent : null; };
    return [run(['a', 'b'], ['new', 'a', 'b']), run(['a', 'b'], ['a', 'c']), run(['a1', 'a2'], ['a1', 'a2'])];
  })`);
  assert.deepEqual(got, ['b', null, 'a2']);
});

test('a property review shows at once, and a second press of Add sends nothing', { skip }, async () => {
  const page = await open('#/p/1/properties', `!!q('.prop-key')`);
  await page.eval(`q('.prop-key').open = true; window.a = hold('properties/review'); button('Approve', '.pv-row').click()`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`!!button('Approve', '.pv-row')`), false, 'approved on screen before the answer');
  await page.eval('a.open()');
  await page.eval('drawn()');
  await page.eval(`window.b = hold('properties/values'); window.form = () => q('.prop-key form'); form().querySelector('input').value = 'art'; form().requestSubmit()`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`[...document.querySelectorAll('.pv-row .pv')].some((e) => e.textContent === 'art')`), true, 'the value shows at once');
  await page.eval(`form().requestSubmit()`);
  await page.eval(`form().querySelector('input').value = 'next'; b.open()`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`count('POST api/projects/1/properties/values')`), 1);
  assert.equal(await page.eval(`form().querySelector('input').value`), 'next', 'the value typed next stays');
});

test('two quick approvals, both refused, leave both values waiting', { skip }, async () => {
  const page = await open('#/p/1/properties', `!!q('.prop-key')`);
  await page.eval(`registry.keys[0].values.push({ ...registry.keys[0].values[0], value: 'docs' }); es.onmessage({ data: JSON.stringify({ type: 'properties', projectId: 1 }) })`);
  await waitFor(page, 'two proposals', `document.querySelectorAll('.pv-row').length === 2`);
  await page.eval(`q('.prop-key').open = true; window.a = hold('properties/review'); failNext('properties/review'); failNext('properties/review');
    for (const b of [...document.querySelectorAll('.pv-row button')].filter((b) => b.textContent === 'Approve')) b.click()`);
  await page.eval('a.open()');
  await waitFor(page, 'both refused', `count('POST api/projects/1/properties/review') === 2 && document.body.textContent.includes("Couldn't approve")`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`[...document.querySelectorAll('.pv-row button')].filter((b) => b.textContent === 'Approve').length`), 2);
});

test('a chains redraw keeps the keyboard focus on its node', { skip }, async () => {
  const page = await open('#/p/1', `!!q('.sidebar')`);
  // The page polls every 15 s: shorten the wait before it starts.
  // timing-ok: shortens the page's own poll wait, the test waits on what the poll does
  await page.eval(`const was = window.setTimeout; window.setTimeout = (f, ms, ...a) => was(f, ms === 15000 ? 50 : ms, ...a); location.hash = '#/p/1/chains'`);
  await waitFor(page, 'the chain', `document.querySelectorAll('.chain-node').length === 2`);
  await page.eval(`q('.chain-node[data-key="n2"]').focus(); const were = chains; window.chains = () => were().map((c) => ({ ...c, title: 'Renamed' }))`);
  await waitFor(page, 'the redraw', `q('.chain-title')?.textContent === 'Renamed'`);
  await page.eval('drawn()');
  assert.equal(await page.eval(`document.activeElement?.dataset.key`), 'n2');
});

test('a cost cap set with the box focused shows in the bill, and a refused one reverts', { skip }, async () => {
  const page = await open('#/p/1/usage', `!!q('.cap-input')`);
  await page.eval(`window.box = () => q('.cap-input'); window.set = (v) => { box().focus(); box().value = v; box().dispatchEvent(new Event('change')); }; set('7')`);
  await waitFor(page, 'the bill', `q('.outside-bill td.num').textContent.includes('$7')`);
  assert.equal(await page.eval('document.activeElement === box()'), true);
  await page.eval(`set('-1')`);
  await waitFor(page, 'the refusal', `document.body.textContent.includes("Couldn't set the cap")`);
  assert.equal(await page.eval('box().value'), '7');
});

test('a cap typed while the last one saves is left in the box', { skip }, async () => {
  const page = await open('#/p/1/usage', `!!q('.cap-input')`);
  await page.eval(`window.box = () => q('.cap-input'); window.a = hold('spend'); box().focus(); box().value = '7'; box().dispatchEvent(new Event('change')); box().value = '70'; a.open()`);
  await page.eval('drawn()');
  assert.equal(await page.eval('box().value'), '70');
});

test('an older Home answer landing last is not drawn over a newer one', { skip }, async () => {
  const page = await open('#/p/1', `!!q('.sidebar')`);
  const kept = await page.eval<number>(`Promise.all([import('/base.js'), import('/home.js')]).then(async ([b, home]) => {
    b.view.home = true;
    const late = hold('GET api/home');
    const first = home.refreshHome();
    // A save in between: a read after it is a new request, not the one still waiting.
    await b.api('api/usage/page', { method: 'POST', body: {} });
    await home.refreshHome();
    late.open();
    await first;
    return JSON.parse(localStorage.getItem('cc-home')).read;
  })`);
  assert.equal(kept, 2);
});
