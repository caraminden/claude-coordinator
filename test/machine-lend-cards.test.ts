import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { agentToken, bootServer, ok, stopProcs, tempRoot, until, type Booted } from './helpers.ts';
import { machineFakes } from './machine-fakes.ts';
import { agentEnv, mcpOnce } from './mcp-agent.ts';
import { jobNeed, jobPatches, lendLines, lendPatch, parseLendChange, type MachineNow } from '../src/machine-lend.ts';
import { Store } from '../src/db.ts';

// propose_machine_lend (#1638; Cara, 2026-11-22, "Propose, card, link", "Who can save the page", "Both", "Machine
// switches"): a minion or Taskmaster asks for a machine's lending to change, a card shows it, and Approve by the
// machine's owner or an admin saves it through the Machines page's PATCH, so the real agent is told and the sessions of
// a scheme taken off end, as a page save does.
const tmp = tempRoot('machine-lend-');
const root = tmp.dir;
const procs: ChildProcess[] = [];
after(async () => {
  try {
    await srv?.settled();
  } finally {
    await stopProcs(procs);
    await tmp.teardown();
  }
});
const { mcpServer, fakeClaude, startMachineAgent } = machineFakes(root, procs);

let srv: Booted;
const cookies: Record<string, string> = {};
/** As a person (by name) or an agent ('agent:<ticket id>'). */
const call = async (who: string, path: string, opts: { method?: string; body?: unknown } = {}) => ok(await srv.as(who.startsWith('agent:') ? { token: agentToken(srv.data, Number(who.slice(6))) } : { cookie: cookies[who] })(path, opts.body || undefined, opts.method ?? 'GET'));

let project: { id: number };
let minion: { id: number };
let joshs: { id: number };
let taskmaster: { id: number };
let box: { id: number };
let output: () => string;

/** A chat event's data, as the tests read a lending card or a message. */
type Card = { id: string; status: string; summary: string; plan: string; text: string; machineLend: { lines: string[]; after?: unknown; needs?: string[] } };
const events = async (t: { id: number }, kind = 'plan'): Promise<Card[]> => (await call('Cara', `/api/tickets/${t.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === kind).map((e: { data: string }) => JSON.parse(e.data) as Card);
const card = async (t: { id: number }, id: string) => (await events(t)).find((c) => c.id === id)!;
const propose = (body: object, t = minion) => call(`agent:${t.id}`, `/api/tickets/${t.id}/machine-lend`, { method: 'POST', body });
const verdict = (who: string, t: { id: number }, planId: string, v: 'approve' | 'revise', notes?: string) => call(who, `/api/tickets/${t.id}/verdict`, { method: 'POST', body: { planId, verdict: v, notes } });
const boxNow = async () => (await call('Cara', '/api/machines')).find((m: { name: string }) => m.name === 'box');
const idle = (t: { id: number }) => until('the turn to end', async () => (await call('Cara', `/api/tickets/${t.id}`)).ticket.status !== 'running');
const lastMessage = async (t: { id: number }) => (await events(t, 'user_message')).at(-1)!.text;

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fakeClaude } });
  cookies.Cara = srv.cookie;
  procs.push(srv.proc);
  project = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Cantrips' } });
  for (const name of ['Josh', 'Dana']) {
    const made = await call('Cara', '/api/people', { method: 'POST', body: { name } });
    const res = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: `${name}-password-1` }) });
    cookies[name] = res.headers.get('set-cookie')!.split(';')[0];
    await call('Cara', `/api/projects/${project.id}/members`, { method: 'POST', body: { person: made.person.id } });
    // Their turns run on the server's (stand-in) login, so their asks start turns.
    new Store(join(srv.data, 'coordinator.db')).updateUser(made.person.id, { server_login: 1 });
  }
  // An admin's machine, its tools lent to every turn in its schemes (Build 10 H1: no row is shared, it has an owner), with
  // a real agent that found two workspaces and an MCP server.
  const dir = join(root, 'box');
  for (const d of ['w', 'x', 'home']) mkdirSync(join(dir, d), { recursive: true });
  const config = join(dir, 'machine-agent.json');
  writeFileSync(config, JSON.stringify({ servers: { own: { run: [process.execPath, mcpServer] } }, workspaces: { w: { path: join(dir, 'w') }, x: { path: join(dir, 'x') } } }));
  const made = await call('Cara', '/api/machines', { method: 'POST', body: { name: 'box' } });
  box = made.machine;
  await call('Cara', `/api/machines/${box.id}/roles`, { method: 'PATCH', body: { role: 'tools', everyone: true } });
  ({ output } = startMachineAgent({ base: srv.base, token: made.token, run: ['--config', config], env: { CLAUDE_CONFIG_DIR: join(dir, 'home') } }));
  await until('box to report what it found', async () => {
    const m = await boxNow();
    return m.managed && m.workspaces.length === 2 && m;
  });
  await call('Josh', '/api/machines', { method: 'POST', body: { name: 'josh-box' } });
  minion = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'use box' } });
  await idle(minion);
  joshs = await call('Josh', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'use my box' } });
  await idle(joshs);
  ({ coordinator: taskmaster } = await call('Cara', `/api/projects/${project.id}`));
});

test('the change is worked out against the machine as it is: only what differs, keeping the GPU switch', () => {
  const now: MachineNow = { projects: [1], lend: { server: 'own', workspaces: ['w'], gpu_off: true }, workspace_tools: false, always_on: false };
  assert.deepEqual(lendPatch({ here: true, tick: ['w'], server: 'own', always_on: false }, now, 1), {}, 'all of it already so');
  assert.deepEqual(lendPatch({ tick: ['x'], untick: ['w'] }, now, 2), { lend: { server: 'own', workspaces: ['x'], gpu_off: true } });
  assert.deepEqual(lendPatch({ here: false, always_on: true }, now, 1), { projects: [], always_on: true });
  assert.deepEqual(lendLines({ here: true, tick: ['x'], server: null, workspace_tools: true }, now, { id: 2, name: 'S' }, 'm'), ['+ Lend m to S', '+ Tick the x workspace', '− Untick the own MCP server', '+ Switch workspace tools on']);
  // The GPU jobs switch, the page's third (Cara, 2026-11-22, "Machine switches").
  assert.deepEqual(lendPatch({ gpu: true }, now, 1), { lend: { server: 'own', workspaces: ['w'] } });
  assert.deepEqual(lendPatch({ gpu: false }, now, 1), {}, 'already off');
  assert.deepEqual(lendLines({ gpu: true }, now, { id: 1, name: 'S' }, 'm'), ['+ Switch GPU jobs on']);
  // An agent from before ticks saves only the switch, as the page's does for it.
  const old = { projects: [], lend: null, workspace_tools: true, always_on: false, managed: false };
  assert.deepEqual(lendPatch({ gpu: false }, old, 1), { lend: { server: null, workspaces: [], before_ticks: true, gpu_off: true } });
  assert.deepEqual(lendPatch({ gpu: true }, old, 1), {});
});

test("a minion's call posts a card with the change and what it lends after; bad calls are refused before anyone sees them", async () => {
  const r = await propose({ machine: 'box', here: true, tick: ['w'], why: 'Cantrips needs the w folder' });
  assert.equal(r.owner, 'Cara');
  assert.equal(r.page, `#/p/${project.id}/machines/box`);
  const c = await card(minion, r.id);
  assert.equal(c.summary, 'Lend box to Cantrips');
  assert.equal(c.status, 'pending');
  assert.deepEqual(c.machineLend.lines, ['+ Lend box to Cantrips', '+ Tick the w workspace']);
  assert.deepEqual(c.machineLend.after, { server: null, workspaces: ['w'] });
  assert.match(c.plan, /After this it lends: workspaces w\./);
  assert.match(c.plan, new RegExp(`\\[box on the Machines page\\]\\(#/p/${project.id}/machines/box\\)`));

  await assert.rejects(propose({ machine: 'nope' }), /404 No machine called nope; there are box$/);
  await assert.rejects(propose({ machine: 'josh-box', here: true }), /404 No machine called josh-box/, "someone else's own machine is out of sight, as everywhere (#306)");
  await assert.rejects(propose({ machine: 'box', tick: ['zz'] }), /400 box has no workspace called zz; it has w, x/);
  await assert.rejects(propose({ machine: 'box', server: 'zz' }), /400 box has no MCP server called zz; it found own/);
  await assert.rejects(propose({ machine: 'box', tick: ['w'], untick: ['w'] }), /400 A workspace is in both tick and untick/);
  await assert.rejects(propose({ machine: 'box', here: false, untick: ['x'] }), /400 Nothing to change/);
  await assert.rejects(call('Josh', `/api/tickets/${minion.id}/machine-lend`, { method: 'POST', body: { machine: 'box', here: true } }), /403/);
  assert.equal((await boxNow()).projects.length, 0, 'a proposal changes nothing by itself');
});

test('only its owner or an admin approves: Approve saves it as the page would, and the agent is told', async () => {
  const [c] = (await events(minion)).filter((e) => e.status === 'pending');
  await assert.rejects(verdict('Dana', minion, c.id, 'approve'), /403 Only Cara, who owns box, or an admin can change what it lends/);
  await assert.rejects(verdict(`agent:${minion.id}`, minion, c.id, 'approve'), /403/);
  assert.equal((await card(minion, c.id)).status, 'pending');
  await verdict('Cara', minion, c.id, 'approve');
  const m = await boxNow();
  assert.deepEqual(m.projects, [project.id]);
  assert.deepEqual(m.lend, { server: null, workspaces: ['w'] });
  await until('the agent to hear of the tick', () => /Lent from the Machines page: workspaces w/.test(output()));
  assert.equal((await card(minion, c.id)).status, 'approved');
  assert.match(await lastMessage(minion), /^Approved: box's lending is saved as the card showed\. Its agent has it now/);
  await assert.rejects(verdict('Cara', minion, c.id, 'approve'), /409 Cara already approved this change/);
  await idle(minion);

  // Josh's own machine, from a minion he asked: he or an admin approves, nobody else.
  const theirs = await propose({ machine: 'josh-box', here: true }, joshs);
  assert.equal(theirs.owner, 'Josh');
  await assert.rejects(verdict('Dana', joshs, theirs.id, 'approve'), /403 Only Josh, who owns josh-box, or an admin can change what it lends/);
  await verdict('Josh', joshs, theirs.id, 'revise', 'Not now');
  assert.equal(await lastMessage(joshs), 'Rejected your proposed lending for josh-box; nothing changed.\n\nNot now');
  await idle(joshs);
  const again = await propose({ machine: 'josh-box', here: true }, joshs);
  await verdict('Josh', joshs, again.id, 'approve');
  assert.deepEqual((await call('Josh', '/api/machines')).find((m: { name: string }) => m.name === 'josh-box').projects, [project.id]);
  await idle(joshs);
});

test('the Taskmaster can ask too, and a newer proposal for the machine supersedes its open one', async () => {
  const first = await propose({ machine: 'box', tick: ['x'] }, taskmaster);
  const plan = await call(`agent:${taskmaster.id}`, `/api/tickets/${taskmaster.id}/plans`, { method: 'POST', body: { summary: 'A plan', plan: 'Steps' } });
  const was = (await boxNow()).always_on;
  const second = await propose({ machine: 'box', always_on: !was }, taskmaster);
  assert.equal((await card(taskmaster, first.id)).status, 'superseded');
  assert.equal((await card(taskmaster, plan.id)).status, 'pending', 'a lending card leaves a plan alone');
  assert.equal((await card(taskmaster, second.id)).summary, 'Change what box lends');
  await assert.rejects(verdict('Cara', taskmaster, first.id, 'approve'), /409 A newer proposal for box's lending replaced this one/);
  await verdict('Cara', taskmaster, second.id, 'approve');
  assert.equal((await boxNow()).always_on, !was);
  await idle(taskmaster);
});

test('Approve applies the change to the machine as it is then, so a tick made on the page meanwhile stays', async () => {
  const r = await propose({ machine: 'box', tick: ['x'] });
  await call('Cara', `/api/machines/${box.id}`, { method: 'PATCH', body: { lend: { server: 'own', workspaces: ['w'] } } });
  await verdict('Cara', minion, r.id, 'approve');
  assert.deepEqual((await boxNow()).lend, { server: 'own', workspaces: ['w', 'x'] });
  await until('the agent to hear of both', () => /Lent from the Machines page: MCP server own and workspaces w, x/.test(output()));
  await idle(minion);
});

test("taking the scheme off ends its minions' open sessions, as the page does", async () => {
  const opened = await fetch(`${srv.base}/api/machines/${box.id}/session`, { headers: { Authorization: `Bearer ${agentToken(srv.data, minion.id)}` } });
  assert.equal(opened.status, 200);
  const stream = opened.body!.getReader();
  await stream.read(); // the session id
  const r = await propose({ machine: 'box', here: false });
  assert.equal((await card(minion, r.id)).summary, 'Take box from Cantrips');
  await verdict('Cara', minion, r.id, 'approve');
  for (let s = await stream.read(); !s.done; s = await stream.read());
  assert.deepEqual((await boxNow()).projects, []);
  // Approve starts a turn, and its launch mints the minion's next token some 50 ms after the verdict returns (#1808):
  // a token read before then is the turn before's by the time the server checks it, a 401 (#1886). So the turn ends first.
  await idle(minion);
  const again = await fetch(`${srv.base}/api/machines/${box.id}/session`, { headers: { Authorization: `Bearer ${agentToken(srv.data, minion.id)}` } });
  assert.equal(again.status, 403);
  await again.body!.cancel();
});

/** One JSON-RPC call through the real MCP server (src/mcp.ts) as an agent of this scheme. */
async function mcp(t: { id: number }, role: string, method: string, params: object) {
  return mcpOnce(agentEnv(srv.base, agentToken(srv.data, t.id), { id: t.id, project_id: project.id }, role, { COORDINATOR_MACHINES: '' }), method, params, tmp.track);
}

test('end to end: the tool call posts the card, its reply links it and the Machines page, and Approve saves it', async () => {
  for (const [t, role] of [
    [minion, 'thread'],
    [taskmaster, 'coordinator'],
  ] as const) {
    const tools = (await mcp(t, role, 'tools/list', {})).tools.map((x) => x.name);
    assert.ok(tools.includes('propose_machine_lend'), `${role} has it`);
  }
  const r = await mcp(taskmaster, 'coordinator', 'tools/call', { name: 'propose_machine_lend', arguments: { machine: 'box', here: true, why: 'for the test' } });
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.match(r.content[0].text, new RegExp(`\\[the lending card below\\]\\(#/p/${project.id}\\?e=\\d+\\)`), "a Taskmaster's card is in its scheme's chat");
  assert.match(r.content[0].text, new RegExp(`\\[box on the Machines page\\]\\(#/p/${project.id}/machines/box\\)`));
  const [c] = (await events(taskmaster)).filter((e) => e.status === 'pending' && e.machineLend);
  assert.deepEqual(c.machineLend.lines, ['+ Lend box to Cantrips']);
  await verdict('Cara', taskmaster, c.id, 'approve');
  assert.deepEqual((await boxNow()).projects, [project.id]);
  assert.match(await lastMessage(taskmaster), /^Approved: box's lending is saved as the card showed/);
  await idle(taskmaster);
});

// #3107 (Cara, 2026-12-29: "better yet a button to just do it"): one job a computer does, lent to the scheme or taken back.
const role = async (name: string) => (await boxNow()).roles.find((r: { role: string }) => r.role === name) as { on: boolean; projects: number[] };
const setRole = (body: object) => call('Cara', `/api/machines/${box.id}/roles`, { method: 'PATCH', body });

test('a job is worked out against its own list as it is now, and bad job calls are refused', () => {
  const roles = [
    { role: 'gpu' as const, on: true, projects: [1, 3], caps: {} },
    { role: 'ci' as const, on: false, projects: [2, 5], caps: {} },
  ];
  assert.deepEqual(jobPatches({ lend_jobs: ['gpu', 'ci'] }, roles, 2), [{ role: 'gpu', projects: [1, 3, 2] }], 'the one it has already is left alone');
  assert.deepEqual(jobPatches({ take_jobs: ['ci'] }, roles, 2), [{ role: 'ci', projects: [5] }]);
  assert.deepEqual(jobPatches({ lend_jobs: ['ci'], switch_on: ['ci'] }, roles, 7), [{ role: 'ci', projects: [2, 5, 7], on: true }], 'switched on, on its own list');
  assert.deepEqual(jobPatches({ lend_jobs: ['ci'], switch_on: ['ci'] }, roles, 2), [{ role: 'ci', on: true }]);
  const now = { projects: [], lend: null, workspace_tools: false, always_on: false, roles, owner: 'Cara' };
  assert.deepEqual(lendLines({ lend_jobs: ['gpu'] }, now, { id: 2, name: 'S' }, 'm'), ['+ Lend GPU jobs on m to S: its minions can run GPU work there, in turns Cara asks for']);
  assert.deepEqual(lendLines({ lend_jobs: ['ci'], switch_on: ['ci'] }, now, { id: 7, name: 'S' }, 'm'), ['+ Switch CI runners on m on: it is off now, and 2 other schemes already on its list get it too', '+ Lend CI runners on m to S: its CI can run there']);
  assert.deepEqual(lendLines({ take_jobs: ['ci'] }, now, { id: 2, name: 'S' }, 'm'), ['− Take CI runners on m from S: nothing new of its starts there']);
  assert.throws(() => parseLendChange({ lend_jobs: ['gpus'] }), /lend_jobs must be a list of jobs: tools, screen, ci, turns, gpu, builds/);
  assert.throws(() => parseLendChange({ lend_jobs: ['gpu'], take_jobs: ['gpu'] }), /both lend_jobs and take_jobs/);
  assert.throws(() => parseLendChange({ lend_jobs: ['gpu'], gpu: true }), /leave gpu out/);
  assert.throws(() => parseLendChange({ here: true, lend_jobs: ['gpu'] }), /either here or the jobs/);
});

test('what still keeps a lent job from starting is said, the first thing to fix first', () => {
  const fine = { role: 'ci' as const, on: true, paused: false, ready: true, failed: false, ownerIn: true, owner: 'Cara', lendsNothing: false };
  assert.equal(jobNeed(fine, 'm', 'S'), null);
  assert.match(jobNeed({ ...fine, on: false }, 'm', 'S')!, /^m has CI runners switched off, .* Cara or an admin also has to switch it on\.$/);
  assert.match(jobNeed({ ...fine, role: 'turns', on: false, paused: true }, 'm', 'S')!, /^m has Minion turns paused, .* Cara also has to resume it\.$/);
  assert.match(jobNeed({ ...fine, failed: true, failure: 'GitHub refused it' }, 'm', 'S')!, /^m failed its last CI runners set up or test \(GitHub refused it\)/);
  assert.match(jobNeed({ ...fine, ready: false }, 'm', 'S')!, /^m isn't set up for CI runners/);
  assert.match(jobNeed({ ...fine, ownerIn: false }, 'm', 'S')!, /^Cara isn't in S/);
  assert.match(jobNeed({ ...fine, role: 'tools', lendsNothing: true }, 'm', 'S')!, /no folder or server ticked/);
});

test("Approve lends one job as its scheme chip does, and leaves the machine's other jobs and a change made meanwhile alone", async () => {
  const other = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Delve' } });
  await setRole({ role: 'gpu', on: true, projects: [] });
  const tools = (await role('tools')).projects;
  const r = await propose({ machine: 'box', lend_jobs: ['gpu'], why: 'renders' });
  const c = await card(minion, r.id);
  assert.equal(c.summary, 'Lend GPU jobs on box to Cantrips');
  assert.equal(c.machineLend.after, undefined, 'it changes no folder, so it lists none');
  assert.match(c.machineLend.needs!.join(), /box isn't set up for GPU jobs/);
  assert.match(c.plan, /Still needed: box isn't set up for GPU jobs/);
  // On the page meanwhile, another scheme gets it: Approve keeps that.
  await setRole({ role: 'gpu', projects: [other.id] });
  await assert.rejects(verdict('Dana', minion, r.id, 'approve'), /403 Only Cara/);
  await verdict('Cara', minion, r.id, 'approve');
  assert.deepEqual((await role('gpu')).projects.sort(), [project.id, other.id].sort());
  assert.deepEqual((await role('tools')).projects, tools);
  assert.match(await lastMessage(minion), /^Approved: .*Still needed before work starts there: box isn't set up for GPU jobs/s);
  await idle(minion);

  await assert.rejects(propose({ machine: 'box', lend_jobs: ['gpu'] }), /400 Nothing to change: box already has all of that\. box isn't set up for GPU jobs.*\(#\/p\/\d+\/machines\/box\?show=gpu-box\)/);
  const back = await propose({ machine: 'box', take_jobs: ['gpu'] });
  assert.equal((await card(minion, back.id)).summary, 'Take GPU jobs on box from Cantrips');
  await verdict('Cara', minion, back.id, 'approve');
  assert.deepEqual((await role('gpu')).projects, [other.id]);
  await idle(minion);
});

test("a job that is off is switched on by the same Approve, on its own list and no other job's; one the computer can't do gets no card", async () => {
  // A seeded report: box's is read from the real computer the test runs on, which may have a GPU.
  const mac = (await call('Cara', '/api/machines', { method: 'POST', body: { name: 'mac-box' } })).machine as { id: number };
  await call('Cara', `/api/machines/${mac.id}/roles`, { method: 'PATCH', body: { role: 'gpu', on: false } });
  new Store(join(srv.data, 'coordinator.db')).updateMachine(mac.id, { report: JSON.stringify({ host: 'mac', os: 'macos', os_name: 'macOS 14.5', threads: 8, memory_gb: 16, agent: 5 }) });
  await assert.rejects(propose({ machine: 'mac-box', lend_jobs: ['gpu'] }), /409 GPU jobs can't go on for mac-box: GPU jobs need Linux/);
  const theirs = async () => (await call('Cara', '/api/machines')).find((m: { name: string }) => m.name === 'josh-box');
  const gpu = async () => (await theirs()).roles.find((r: { role: string }) => r.role === 'gpu') as { on: boolean; projects: number[] };
  const { id } = await theirs();
  const as = (body: object) => call('Cara', `/api/machines/${id}/roles`, { method: 'PATCH', body });
  const [kept, elsewhere] = [await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Kept' } }), await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Elsewhere' } })];
  await as({ role: 'gpu', on: false, projects: [kept.id] });
  await as({ role: 'tools', on: true, projects: [elsewhere.id] });
  const r = await propose({ machine: 'josh-box', lend_jobs: ['gpu'] }, joshs);
  assert.deepEqual((await card(joshs, r.id)).machineLend.lines, ['+ Switch GPU jobs on josh-box on: it is off now, and 1 other scheme already on its list gets it too', '+ Lend GPU jobs on josh-box to Cantrips: its minions can run GPU work there, in turns Josh asks for']);
  await verdict('Josh', joshs, r.id, 'approve');
  const now = await gpu();
  assert.equal(now.on, true);
  assert.deepEqual(now.projects.sort(), [project.id, kept.id].sort());
  await idle(joshs);

  // Switched off on the page while a card that didn't say so waits: it stays off, and the minion hears it.
  await as({ role: 'gpu', projects: [kept.id] });
  const late = await propose({ machine: 'josh-box', lend_jobs: ['gpu'] }, joshs);
  await as({ role: 'gpu', on: false });
  await verdict('Josh', joshs, late.id, 'approve');
  assert.equal((await gpu()).on, false);
  assert.match(await lastMessage(joshs), /josh-box has GPU jobs switched off/);
  await idle(joshs);

  // Asked while off, then switched on and paused on the page: the older card doesn't end the pause.
  await as({ role: 'gpu', on: false, projects: [kept.id] });
  const paused = await propose({ machine: 'josh-box', lend_jobs: ['gpu'] }, joshs);
  await as({ role: 'gpu', on: true });
  await call('Josh', `/api/machines/${id}/pause`, { method: 'POST', body: { pause: true } });
  await verdict('Josh', joshs, paused.id, 'approve');
  assert.equal((await gpu()).on, false);
  assert.match(await lastMessage(joshs), /josh-box has GPU jobs paused/);
  await idle(joshs);
  await call('Josh', `/api/machines/${id}/pause`, { method: 'POST', body: { pause: false } });

  // Minion turns run on the owner's own Claude login, so an admin's Approve can't switch them on, and saves nothing.
  const turns = await propose({ machine: 'josh-box', lend_jobs: ['turns'] }, joshs);
  await assert.rejects(verdict('Cara', joshs, turns.id, 'approve'), /403 Only Josh can switch Minion turns on/);
  assert.equal((await card(joshs, turns.id)).status, 'pending');
  await verdict('Josh', joshs, turns.id, 'approve');
  assert.equal((await theirs()).roles.find((x: { role: string }) => x.role === 'turns').on, true);
  await idle(joshs);
});

test("someone else's computer with one job lent to everyone shows its name to a card for jobs, never its folders", async () => {
  const m = (await call('Cara', '/api/machines')).find((x: { name: string }) => x.name === 'josh-box');
  await assert.rejects(propose({ machine: 'josh-box', take_jobs: ['ci'] }), /404 No machine called josh-box/);
  await call('Josh', `/api/machines/${m.id}/roles`, { method: 'PATCH', body: { role: 'ci', on: true, projects: [project.id], everyone: true } });
  await assert.rejects(propose({ machine: 'josh-box', lend_jobs: ['ci'], tick: ['nope'] }), /404 No machine called josh-box/);
  const r = await propose({ machine: 'josh-box', take_jobs: ['ci'] });
  assert.equal(r.owner, 'Josh');
  await verdict('Cara', minion, r.id, 'revise');
  await idle(minion);
});

test('a CI runner host can lend CI runners, and nothing else', async () => {
  const { machine, token } = await call('Cara', '/api/machines', { method: 'POST', body: { name: 'runner-pc' } });
  await call('Cara', `/api/machines/${machine.id}/roles`, { method: 'PATCH', body: { role: 'ci', on: true, projects: [] } });
  const stream = await fetch(`${srv.base}/api/machines/connect?kind=runners&host=runner-pc&command=citadel`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(stream.status, 200);
  const runnerPc = async () => (await call('Cara', '/api/machines')).find((x: { name: string }) => x.name === 'runner-pc');
  await until('it to read as a runner host', async () => (await runnerPc()).runners);
  await assert.rejects(propose({ machine: 'runner-pc', lend_jobs: ['ci', 'gpu'] }), /404 runner-pc is a CI runner host: it lends no tools, only CI runners/);
  const r = await propose({ machine: 'runner-pc', lend_jobs: ['ci'] });
  assert.equal((await card(minion, r.id)).machineLend.needs, undefined, 'its runner agent is there, so nothing more is needed');
  await verdict('Cara', minion, r.id, 'approve');
  assert.deepEqual((await runnerPc()).roles.find((x: { role: string }) => x.role === 'ci').projects, [project.id]);
  await stream.body!.cancel();
  await idle(minion);
});

test('a person who left the scheme can’t lend it a job, and nothing of the card is saved', async () => {
  const theirs = async () => (await call('Cara', '/api/machines')).find((m: { name: string }) => m.name === 'josh-box');
  const mine = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'Solo' } });
  const t = await call('Cara', `/api/projects/${mine.id}/tickets`, { method: 'POST', body: { message: 'use a box' } });
  await idle(t);
  const was = await boxNow();
  const r = await propose({ machine: 'box', lend_jobs: ['ci'], always_on: !was.always_on }, t);
  // The computer changes hands to Josh, who isn't in Solo.
  new Store(join(srv.data, 'coordinator.db')).db.prepare('UPDATE machines SET owner_id = ? WHERE id = ?').run((await theirs()).owner_id, box.id);
  await assert.rejects(verdict('Josh', t, r.id, 'approve'), /40[34]/);
  const now = await boxNow();
  assert.equal(now.always_on, was.always_on);
  assert.ok(!now.roles.find((x: { role: string }) => x.role === 'ci').projects.includes(mine.id));
});
