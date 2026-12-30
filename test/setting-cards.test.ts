// propose_setting (#3111; Cara, 2026-12-29, "a button to just do it"): an agent asks, a person presses, and it saves the way the page does.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { agentToken, bootServer, ok, stopProcs, tempRoot, until, type Booted } from './helpers.ts';
import { machineFakes } from './machine-fakes.ts';
import { agentEnv, mcpOnce } from './mcp-agent.ts';
import type { SettingCard } from '../src/setting-cards.ts';

const tmp = tempRoot('setting-cards-');
const procs: ChildProcess[] = [];
after(async () => {
  try {
    await srv?.settled();
  } finally {
    await stopProcs(procs);
    await tmp.teardown();
  }
});
const { fakeClaude } = machineFakes(tmp.dir, procs);

let srv: Booted;
const cookies: Record<string, string> = {};
type Opts = { method?: string; body?: unknown };
/** As a person (by name) or an agent ('agent:<ticket id>'). */
const raw = async (who: string, path: string, opts: Opts = {}): Promise<Awaited<ReturnType<ReturnType<Booted['as']>>>> => {
  const agent = who.startsWith('agent:') && agentToken(srv.data, Number(who.slice(6)));
  const res = await srv.as(agent ? { token: agent } : { cookie: cookies[who] })(path, opts.body, opts.method ?? 'GET');
  // An answer starts a turn, which swaps the token: read just before the swap, it is refused once.
  return res.status === 401 && agent && agent !== agentToken(srv.data, Number(who.slice(6))) ? raw(who, path, opts) : res;
};
const call = async (who: string, path: string, opts: Opts = {}) => ok(await raw(who, path, opts));
let project: { id: number };
let minion: { id: number };
let taskmaster: { id: number };

type Card = { id: string; status: string; summary: string; to?: string; by?: string; saved?: unknown; text: string; setting: SettingCard };
const events = async (t: { id: number }, kind: string): Promise<Card[]> => (await call('Cara', `/api/tickets/${t.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === kind).map((e: { data: string }) => JSON.parse(e.data));
const card = async (id: string, t = minion) => (await events(t, 'plan')).find((c) => c.id === id)!;
const ask = (body: object, t = minion): Promise<{ id: string; href: string; page: string }> => call(`agent:${t.id}`, `/api/tickets/${t.id}/setting`, { method: 'POST', body: { why: 'It would save time', ...body } });
const answer = (who: string, planId: string, more: object = {}, t = minion) => raw(who, `/api/tickets/${t.id}/verdict`, { method: 'POST', body: { planId, verdict: 'approve', ...more } });
const scheme = async (who = 'Cara') => (await call(who, `/api/projects/${project.id}?tickets=none`)).project;
const patch = (body: object) => call('Cara', `/api/projects/${project.id}`, { method: 'PATCH', body });
const told = async (t = minion) => (await events(t, 'user_message')).at(-1)!.text;
const idle = (t: { id: number }) => until('the turn to end', async () => (await call('Cara', `/api/tickets/${t.id}`)).ticket.status !== 'running');
const refused = async (r: ReturnType<typeof raw>, status: number, why: RegExp) => {
  const res = await r;
  const text = JSON.stringify(res.data);
  assert.equal(res.status, status, text);
  assert.match(text, why);
};

before(async () => {
  srv = await bootServer({ root: tmp.dir, env: { CLAUDE_BIN: fakeClaude } });
  cookies.Cara = srv.cookie;
  procs.push(srv.proc);
  project = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Cantrips' } });
  // Josh is a member and no admin; Dana is in no scheme.
  for (const name of ['Josh', 'Dana']) {
    const made = await call('Cara', '/api/people', { method: 'POST', body: { name } });
    const res = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: `${name}-password-1` }) });
    cookies[name] = res.headers.get('set-cookie')!.split(';')[0];
    if (name === 'Josh') await call('Cara', `/api/projects/${project.id}/members`, { method: 'POST', body: { person: made.person.id } });
  }
  minion = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'ask for settings' } });
  await idle(minion);
  ({ coordinator: taskmaster } = await call('Cara', `/api/projects/${project.id}`));
});

test('a card names the setting, what it is now, what is asked and why; Approve by any member saves it, as its page does', async () => {
  await patch({ go_from: 'high' });
  const r = await ask({ setting: 'go_from', value: 'auto', why: 'Fewer waits' });
  assert.equal(r.page, `#/p/${project.id}/approvals?show=persons-go`);
  const c = await card(r.id);
  assert.equal(c.summary, 'Change "A person\'s go" to By itself');
  assert.deepEqual([c.setting.was, c.setting.value, c.setting.why, c.setting.scope], ['high', 'auto', 'Fewer waits', 'Cantrips']);
  assert.ok(c.setting.affects);
  assert.match(c.setting.warn!.auto, /without a person/);
  assert.equal(c.setting.warn!.medium, undefined, 'tightening warns of nothing');
  await ok(await answer('Josh', r.id));
  assert.equal((await scheme()).go_from, 'auto');
  const done = await card(r.id);
  assert.deepEqual([done.status, done.by, done.saved], ['approved', 'Josh', 'auto']);
  assert.match(await told(), /A person's go is now By itself \(it was High risk\)/);
  assert.ok(
    (await events(taskmaster, 'note')).some((n) => /Josh/.test(n.text)),
    "the page's own note of who changed it",
  );
  await refused(answer('Cara', r.id), 409, /Josh already approved this change/);
});

test('another value picked on the card is the one saved, and the asker is told so', async () => {
  const r = await ask({ setting: 'grill', value: 'never' });
  await ok(await answer('Cara', r.id, { value: 'all' }));
  assert.equal((await scheme()).grill, 'all');
  assert.match(await told(), /now Every feature.*not what you asked for \(Never\)/s);
});

test('changed while the card waited: Approve saves nothing, the card shows the newer value and asks again', async () => {
  const r = await ask({ setting: 'msg_loop_limit', value: 12 });
  await patch({ msg_loop_limit: 9 });
  await refused(answer('Cara', r.id), 409, /changed Loop guard: messages to 9 messages/);
  assert.equal((await scheme()).msg_loop_limit, 9);
  const c = await card(r.id);
  assert.deepEqual([c.status, c.setting.was, c.setting.value, c.setting.moved], ['pending', 9, 12, 'Changed to 9 messages while this waited.']);
  await refused(answer('Cara', r.id, { was: 6 }), 409, /to 9 messages/); // Retry from a screen that still said 6
  await ok(await answer('Cara', r.id, { was: 9 }));
  assert.equal((await scheme()).msg_loop_limit, 12);
});

test('already saved that way on its page: the card ends with nothing to do', async () => {
  const r = await ask({ setting: 'small_bugs', value: 'start' });
  await patch({ small_bugs: 'start' });
  await ok(await answer('Cara', r.id));
  assert.match(await told(), /already saved that way/);
});

test('only who could save it on its page approves it', async () => {
  const wide = await ask({ setting: 'cloud_sessions', value: 'on' });
  await refused(answer('Josh', wide.id), 403, /Only an admin/);
  const plugins = await ask({ setting: 'plugin_dirs', value: ['/tmp/some-plugin'] });
  await refused(answer('Josh', plugins.id), 403, /Only an admin/);
  assert.equal((await card(wide.id)).status, 'pending', 'still there for someone who can');
  await refused(answer('Dana', wide.id), 404, /./);
  await refused(answer(`agent:${minion.id}`, wide.id), 403, /./);
  await ok(await answer('Cara', wide.id));
  assert.equal((await call('Cara', '/api/app/settings')).cloud_sessions, true);
});

test('a value the page refuses is refused before anyone sees it, and one its page greys out says why', async () => {
  const post = (body: object) => raw(`agent:${minion.id}`, `/api/tickets/${minion.id}/setting`, { method: 'POST', body: { why: 'x', ...body } });
  await refused(post({ setting: 'nope', value: 1 }), 400, /list_settings/);
  await refused(post({ setting: 'msg_loop_limit', value: 500 }), 400, /3 to 20/);
  await refused(post({ setting: 'land_mode', value: 'fast' }), 409, /land\.sh/);
  await refused(post({ setting: 'grill', value: 'all' }), 400, /already Every feature/);
  await refused(post({ setting: 'grill', value: 'never', why: '' }), 400, /Say why/);
  await refused(post({ setting: 'machine_needs', value: ['not a need!'] }), 400, /is not a need/);
  await refused(post({ setting: 'github_owner', value: 'my org!' }), 400, /account or organisation name/);
  await refused(post({ setting: 'auto_deploy', value: 'on' }), 400, /no release target/);
  // On a path where a person merges each pull request, every other threshold is refused, and going there moves the threshold too.
  const r = await ask({ setting: 'ship_path', value: 'pr-person' });
  const c = await card(r.id);
  assert.match(c.setting.also!['pr-person'], /Also sets A person's go to "Every change"\. Also turns "Merge a pull request" on/);
  await ok(await answer('Cara', r.id));
  assert.equal((await scheme()).go_from, 'all');
  const back = await ask({ setting: 'ship_path', value: 'citadel' });
  await ok(await answer('Cara', back.id));
  await patch({ go_from: 'high' });
});

test('lists, the pause, the spend cap and machine needs save through their own pages', async () => {
  await patch({ approval_rules: 'Bash(a:*)\nBash(b:*)' });
  const rules = await ask({ setting: 'approval_rules', value: ['Bash(b:*)', 'Bash(c:*)'] });
  assert.equal((await card(rules.id)).summary, 'Change "Needs approval": remove 1, add 1');
  assert.match((await card(rules.id)).setting.warn!['*'], /before Bash\(a:\*\)/);
  await ok(await answer('Josh', rules.id));
  assert.equal((await scheme()).approval_rules, 'Bash(b:*)\nBash(c:*)');
  const cap = await ask({ setting: 'outside_spend_cap', value: 40 });
  assert.equal((await card(cap.id)).setting.was, null);
  await ok(await answer('Josh', cap.id));
  assert.equal((await call('Cara', `/api/projects/${project.id}/spend`)).cap_usd, 40);
  const needs = await ask({ setting: 'machine_needs', value: ['jq'] });
  await ok(await answer('Josh', needs.id));
  assert.deepEqual((await call('Cara', `/api/projects/${project.id}/machine-needs`)).set, ['jq']);
  const widths = await ask({ setting: 'shot_widths', value: [1440, 800] });
  await ok(await answer('Josh', widths.id));
  assert.equal((await scheme()).shot_widths, '1440,800');
  // Last: a paused scheme starts no turns.
  const pause = await ask({ setting: 'pause', value: 'Paused' });
  await ok(await answer('Josh', pause.id));
  assert.ok((await call('Cara', '/api/projects')).find((p: { id: number }) => p.id === project.id).paused);
  await call('Cara', `/api/projects/${project.id}/pause`, { method: 'PUT', body: { paused: false } });
});

test('a login has no button: its card links to the exact spot, goes to its owner alone, and never takes a value', async () => {
  await refused(raw(`agent:${minion.id}`, `/api/tickets/${minion.id}/setting`, { method: 'POST', body: { setting: 'password', value: 'hunter2', why: 'x' } }), 400, /never put one in a chat/);
  const r = await ask({ setting: 'password', why: 'It leaked', to: 'josh' });
  const c = await card(r.id);
  assert.equal(c.to, 'Josh');
  assert.equal(c.setting.page, `#/p/${project.id}/account?show=password`);
  assert.match(c.setting.link!, /only its owner enters it/);
  assert.equal('was' in c.setting, false);
  await refused(answer('Cara', r.id), 403, /Only Josh/);
  await ok(await answer('Josh', r.id));
  assert.match(await told(), /Josh says Password is done/);
});

test('a newer ask for the same setting replaces the open one; another setting keeps its own card; a no changes nothing', async () => {
  const one = await ask({ setting: 'builds', value: 'off' });
  const other = await ask({ setting: 'try_first', value: 'ui' });
  const two = await ask({ setting: 'builds', value: 'off', why: 'Again' });
  assert.deepEqual([(await card(one.id)).status, (await card(other.id)).status], ['superseded', 'pending']);
  await ok(await answer('Cara', two.id, { verdict: 'revise', notes: 'We like Plots' }));
  assert.equal((await scheme()).builds, 'suggest');
  assert.match(await told(), /turned down changing Plots.*We like Plots/s);
});

test('minions and Taskmasters get both tools; the lookup names each setting, its value and who changes it, and no secret or personal value', async () => {
  const mcp = (t: { id: number }, role: 'minion' | 'coordinator', method: string, params: object) => mcpOnce(agentEnv(srv.base, agentToken(srv.data, t.id), { id: t.id, project_id: project.id }, role, { COORDINATOR_MACHINES: '', TMPDIR: tmp.dir }), method, params, tmp.track);
  for (const [t, role] of [
    [minion, 'minion'],
    [taskmaster, 'coordinator'],
  ] as const) {
    const names = (await mcp(t, role, 'tools/list', {})).tools.map((x: { name: string }) => x.name);
    assert.ok(names.includes('propose_setting') && names.includes('list_settings') && names.includes('propose_machine_lend'), role);
  }
  const text = async (t: { id: number }, role: 'minion' | 'coordinator', name: string, args: object): Promise<string> => {
    const token = agentToken(srv.data, t.id);
    const said = (await mcp(t, role, 'tools/call', { name, arguments: args })).content[0].text as string;
    return /Not logged in/.test(said) && token !== agentToken(srv.data, t.id) ? text(t, role, name, args) : said; // the swap again, as in raw
  };
  const go = await text(minion, 'minion', 'list_settings', { query: "person's go" });
  assert.match(go, /^go_from: \[A person's go\]\(#\/p\/\d+\/approvals\?show=persons-go\), now High risk\. Takes "auto" \(By itself\).*Changed by any member\.$/);
  const all = await text(taskmaster, 'coordinator', 'list_settings', {});
  assert.match(all, /^password: .*Link only: It is a login or a key/m);
  assert.match(all, /^hide_scheme: .*Link only/m);
  const said = await text(taskmaster, 'coordinator', 'propose_setting', { setting: 'try_first', value: 'features', why: 'You asked for more tries' });
  assert.match(said, /The settings card is in the chat; its link is #\/p\/.*Any member can approve it/);
  const c = (await events(taskmaster, 'plan')).at(-1)!;
  await ok(await answer('Josh', c.id, {}, taskmaster));
  assert.equal((await scheme()).try_first, 'features');
});

test("one person's own setting asked of two people is two cards; only the person asked can turn theirs down", async () => {
  const josh = await ask({ setting: 'avatars', to: 'Josh' });
  const cara = await ask({ setting: 'avatars', to: 'Cara' });
  assert.deepEqual([(await card(josh.id)).status, (await card(cara.id)).status], ['pending', 'pending']);
  await refused(answer('Cara', josh.id, { verdict: 'revise', notes: 'no' }), 403, /Only Josh/);
  const drop = (who: string, id: string) => raw(who, `/api/tickets/${minion.id}/dismiss`, { method: 'POST', body: { cardId: id } });
  await refused(drop('Cara', josh.id), 403, /Only Josh/);
  await ok(await drop('Josh', josh.id));
});

test('a link-only setting that is no secret says what it is now', async () => {
  const c = await card((await ask({ setting: 'skills_off', value: 'dataviz off' })).id);
  assert.deepEqual([c.setting.now, c.setting.asked], ['All on', 'dataviz off']);
});

test('what the change also moves changed while the card waited: shown again before it is saved', async () => {
  await patch({ go_from: 'all' });
  const r = await ask({ setting: 'ship_path', value: 'pr-person' });
  assert.doesNotMatch((await card(r.id)).setting.also!['pr-person'], /A person's go/);
  await patch({ go_from: 'high' });
  await refused(answer('Cara', r.id), 409, /also changes is not what the card said/);
  const again = (await card(r.id)).setting;
  assert.match(again.also!['pr-person'], /Also sets A person's go/);
  assert.match(again.moved!, /What else this changes is different now/);
  await ok(await answer('Cara', r.id));
  await patch({ ship_path: 'citadel', go_from: 'auto' });
});

test("an approved settings card never stands in for the chat's plan, which a setup round reads", async () => {
  const store = new Store(join(srv.data, 'coordinator.db'));
  try {
    assert.ok((await events(minion, 'plan')).some((c) => c.setting && c.status === 'approved'));
    assert.equal(store.latestPlan(minion.id), undefined);
  } finally {
    store.db.close();
  }
});
