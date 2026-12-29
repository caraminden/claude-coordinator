import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { APPROVAL_TOOL, TASKMASTER_APPROVAL_TOOL, Approvals, cleanPluginDirs, cleanPluginPicks, cleanRules, cleanWorkflows, permissionArgs, pluginDirArgs, turnPluginDirs, unsettledCards } from '../src/approvals.ts';
import { Store } from '../src/db.ts';
import { memoryDir } from '../src/memory-files.ts';
import { Runner } from '../src/runner.ts';
import { bootServer, mintedAgentToken, tempRoot, testPins, turnSaved, until } from './helpers.ts';
import { agentEnv, mcpAgent, type McpResult, type McpTool } from './mcp-agent.ts';
import { json } from './typed.ts';

type Posted = { id: string; input: unknown; merge?: unknown; tripwire: { reason: string } };
testPins();

const tmp = tempRoot('approvals-');
const root = tmp.dir;
after(() => tmp.teardown()); // ends the children and the detached turns before the folder goes (#271)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- rules and plugin folders ----------

test('approval rules: one per line, validated, deduplicated', () => {
  assert.equal(cleanRules('Bash(gh pr merge:*)\r\n\n  mcp__*__merge_pull_request  \nBash(gh pr merge:*)'), 'Bash(gh pr merge:*)\nmcp__*__merge_pull_request');
  assert.equal(cleanRules(['Bash(git push:*)', 'WebFetch']), 'Bash(git push:*)\nWebFetch');
  assert.equal(cleanRules(''), '');
  assert.throws(() => cleanRules('rm -rf /'), /not a Claude Code permission rule/);
  assert.throws(() => cleanRules('Bash(gh pr merge'), /not a Claude Code permission rule/);
  assert.throws(() => cleanRules(42), /list of text lines/);
});

test('plugin folders are relative to the repo root, or absolute', () => {
  assert.equal(cleanPluginDirs('./tools/mods/delve/\nplugins\n/opt/kit/'), 'tools/mods/delve\nplugins\n/opt/kit');
  for (const bad of ['~/x', '../up', 'a/../../b', 'a//b', '/opt/../etc', '//x']) assert.throws(() => cleanPluginDirs(bad), /relative to the repo root/, bad);
});

// Cara, 2026-12-21 (#2762): a Taskmaster's prompts show a card in its chat, where they were denied at once.
test('a minion and a Taskmaster each ask their own approval tool', () => {
  assert.deepEqual(permissionArgs(false), ['--permission-prompts', 'host', '--permission-prompt-tool', APPROVAL_TOOL]);
  assert.deepEqual(permissionArgs(true), ['--permission-prompts', 'host', '--permission-prompt-tool', TASKMASTER_APPROVAL_TOOL]);
});

test('--plugin-dir only for folders that exist, in the worktree or at their absolute path', async () => {
  const wt = join(root, 'wt');
  const outside = join(root, 'outside-kit');
  mkdirSync(join(wt, 'tools/mods/delve'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(wt, 'file'), '');
  assert.deepEqual(await pluginDirArgs(['tools/mods/delve', 'missing', 'file', outside, join(root, 'gone')], wt), ['--plugin-dir', join(wt, 'tools/mods/delve'), '--plugin-dir', outside]);
  assert.deepEqual(await pluginDirArgs([], wt), []);
});

test("a minion's plugin picks (#361) come only from its scheme's optional folders", () => {
  const optional = 'tools/plugins/devtools\ntools/plugins/lsp';
  assert.equal(cleanPluginPicks(['tools/plugins/devtools/', './tools/plugins/lsp'], optional), 'tools/plugins/devtools\ntools/plugins/lsp', 'normalised like the scheme lists');
  assert.equal(cleanPluginPicks(null, optional), '');
  assert.equal(cleanPluginPicks([], optional), '');
  assert.equal(cleanPluginPicks('', optional), '');
  assert.throws(() => cleanPluginPicks(['/home'], optional), /not one of this scheme's optional plugin folders/);
  assert.throws(() => cleanPluginPicks(['tools/plugins/devtools'], ''), /no optional plugin folders/);
  assert.throws(() => cleanPluginPicks([3], optional), /list of text lines/);
});

test("a turn loads the scheme's folders, then its minion's picks that are still optional; a Taskmaster neither", () => {
  const project = { plugin_dirs: 'tools/mods/delve', optional_plugin_dirs: 'tools/plugins/devtools\ntools/mods/delve' };
  const minion = (plugin_dirs: string) => ({ kind: 'ticket', plugin_dirs });
  assert.deepEqual(turnPluginDirs(project, minion('')), ['tools/mods/delve']);
  assert.deepEqual(turnPluginDirs(project, minion('tools/plugins/devtools\ntools/mods/delve')), ['tools/mods/delve', 'tools/plugins/devtools'], 'once each');
  // An admin took it off the optional list: the stored pick stays but no longer loads.
  assert.deepEqual(turnPluginDirs({ plugin_dirs: '', optional_plugin_dirs: '' }, minion('tools/plugins/devtools')), []);
  assert.deepEqual(turnPluginDirs(project, { kind: 'coordinator', plugin_dirs: 'tools/plugins/devtools' }), []);
});

// ---------- cards ----------

test('a card is settled once, by a person, and an unknown one counts as expired', async () => {
  const events: { ticketId?: number; kind: string; data: unknown }[] = [];
  const a = new Approvals((ticketId, kind, data) => events.push({ ticketId, kind, data }));
  const id = a.request(1, 'Bash', { command: 'gh pr merge 3' });
  assert.equal(a.waiting(1), 1);
  assert.deepEqual(events[0], { ticketId: 1, kind: 'approval', data: { id, tool: 'Bash', input: { command: 'gh pr merge 3' } } });
  const waiting = a.wait(1, id, 10_000);
  assert.deepEqual(a.decide(2, id, true, 'Josh'), { state: 'expired', reason: 'This request is no longer waiting.' }, 'another thread cannot settle it');
  assert.deepEqual(a.decide(1, id, true, 'Cara'), { state: 'allowed', by: 'Cara' });
  assert.deepEqual(await waiting, { state: 'allowed', by: 'Cara' });
  assert.deepEqual(a.decide(1, id, false, 'Josh'), { state: 'allowed', by: 'Cara' }, 'a second click changes nothing');
  assert.equal(a.waiting(1), 0);
  assert.equal(a.get(1, 'nope').state, 'expired');
});

test('the end of a turn expires what still waits', async () => {
  const events: { ticketId?: number; kind: string; data: unknown }[] = [];
  const a = new Approvals((_t, kind, data) => events.push({ kind, data }));
  const id = a.request(1, 'Bash', {});
  const waiting = a.wait(1, id, 10_000);
  a.endTurn(1, 'The turn was stopped while this waited.');
  assert.equal((await waiting).state, 'expired');
  assert.equal(a.decide(1, id, true, 'Cara').state, 'expired');
  assert.deepEqual(events.at(-1), { kind: 'approval_result', data: { id, state: 'expired', reason: 'The turn was stopped while this waited.' } });
  assert.deepEqual(
    unsettledCards([
      { kind: 'approval', data: '{"id":"a"}' },
      { kind: 'approval', data: '{"id":"b"}' },
      { kind: 'approval_result', data: '{"id":"a"}' },
    ]),
    ['b'],
  );
});

test('a merge card carries the PR it names; a refused call posts nothing', () => {
  const posted: Posted[] = [];
  const a = new Approvals((_t, kind, data) => kind === 'approval' && posted.push(data as Posted));
  const cfg = { home: '/home/u', data: '/home/u/data', checkout: '/home/u/app', project: 1, claudeConfig: '/home/u/.claude', deployScript: true };
  const merge = { target: '192', method: 'squash', pr: { number: 192, title: 'Port the guard' } };
  assert.ok('id' in a.ask(1, 'Bash', { command: 'gh pr merge 192 --squash' }, '/w', cfg, true, merge));
  assert.deepEqual(posted[0].merge, merge);
  assert.ok('refused' in a.ask(2, 'Bash', { command: 'gh pr merge 192 --squash' }, '/w', cfg, false, merge));
  assert.equal(posted.length, 1);
});

// ---------- the round trip through the thread's MCP server ----------

// A stand-in for the app's two approval routes, backed by a real Approvals.
const TICKET = 7;
const TRIPWIRE_CFG = { home: '/home/u', data: '/home/u/data', checkout: '/home/u/app', project: 1, claudeConfig: '/home/u/.claude', deployScript: true };
/** The stand-in answers a wait as for a Taskmaster's card past its hold. */
let late = false;
const posted: Posted[] = [];
const cards = new Approvals((_t, kind, data) => kind === 'approval' && posted.push(data as Posted));
const api = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const url = new URL(req.url!, 'http://x');
  const send = (status: number, data: object) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (url.pathname !== `/api/tickets/${TICKET}/approvals`) return send(404, { error: 'Not found' });
  if (req.method === 'POST') {
    // As server.ts does it, in a project with approval rules.
    const { tool_name, input } = JSON.parse(body);
    const r = cards.ask(TICKET, tool_name, input, '/w', TRIPWIRE_CFG, true);
    return send('id' in r ? 201 : 200, r);
  }
  const settled = await cards.wait(TICKET, url.searchParams.get('id')!, 200);
  send(200, late ? { state: 'late', href: '#/p/1/t/7?e=9' } : settled);
});
// No top-level await: tests registered after one would run after the file's cleanup.
const listening = tmp.serve(api);

async function mcpServer(approvals: boolean) {
  await listening;
  const env = agentEnv(`http://127.0.0.1:${(api.address() as AddressInfo).port}`, `${TICKET}.sig`, { id: TICKET, project_id: 1 }, 'thread', approvals ? { COORDINATOR_APPROVALS: '1' } : {});
  const agent = mcpAgent(env, tmp.track); // stopped by the file's teardown: an after() here would end it with the test that first asked (Node 26.14)
  return (method: string, params: object): Promise<McpResult> => agent.call(method, params);
}
let server: ReturnType<typeof mcpServer> | null = null;
const rpc = async (method: string, params: object) => (await (server ??= mcpServer(true)))(method, params);
/** Ask the approval tool the way Claude Code does, and read its answer. */
const ask = (input: object) => rpc('tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input, tool_use_id: 'toolu_1' } }).then((r) => JSON.parse(r.content[0].text));
async function nextCard() {
  while (!posted.length) await wait(10);
  return posted.shift()!;
}

test('the approve tool is offered only to threads in projects with rules', async () => {
  assert.ok((await rpc('tools/list', {})).tools.some((t: McpTool) => t.name === 'approve'));
  assert.ok(!(await (await mcpServer(false))('tools/list', {})).tools.some((t: McpTool) => t.name === 'approve'));
});

test('Approve answers allow with the input unchanged, after several waits', async () => {
  const input = { command: 'gh pr merge 12 --squash', description: 'Merge the PR' };
  const answer = ask(input);
  const card = await nextCard();
  assert.deepEqual(card.input, input);
  await wait(500); // longer than one wait on the stand-in API
  cards.decide(TICKET, card.id, true, 'Cara');
  assert.deepEqual(await answer, { behavior: 'allow', updatedInput: input });
});

test('Deny answers deny with who denied it', async () => {
  const answer = ask({ command: 'gh pr merge 13' });
  cards.decide(TICKET, (await nextCard()).id, false, 'Josh');
  const result = await answer;
  assert.equal(result.behavior, 'deny');
  assert.match(result.message, /^Josh denied this/);
});

test("a Taskmaster's card nobody answered in time: not run, carry on, and the card's link", async () => {
  late = true;
  const answer = await ask({ command: 'gh pr merge 14' });
  late = false;
  cards.expire((await nextCard()).id, 'over');
  assert.equal(answer.behavior, 'deny');
  assert.match(answer.message, /was not run\. The card stays open in this chat: #\/p\/1\/t\/7\?e=9\. Carry on/);
});

test('a tripwire ask: a card with its reason, Approve allows exactly that call, a second at once is refused', async () => {
  const input = { command: 'rm /home/u/data/coordinator.db.bak-1', description: 'Delete the DB copy Cara approved' };
  const answer = ask(input);
  const card = await nextCard();
  assert.deepEqual(card.input, input);
  assert.match(card.tripwire.reason, /live data dir/);
  const second = await ask({ command: 'systemctl --user enable x.timer', description: 'Enable the backup timer from deploy/' });
  assert.equal(second.behavior, 'deny');
  assert.match(second.message, /already waiting/);
  assert.equal(posted.length, 0, 'no second card');
  cards.decide(TICKET, card.id, true, 'Cara');
  assert.deepEqual(await answer, { behavior: 'allow', updatedInput: input });
});

test('a denied tripwire card denies, and the turn gets no more of them', async () => {
  const answer = ask({ command: 'systemctl --user enable x.timer', description: 'Enable the backup timer from deploy/' });
  cards.decide(TICKET, (await nextCard()).id, false, 'Cara');
  const result = await answer;
  assert.equal(result.behavior, 'deny');
  assert.match(result.message, /^Cara denied this.*hand the commands/);
  assert.match((await ask({ command: 'rm /home/u/data/x', description: 'Delete the stale copy from #54' })).message, /stop, and hand the commands to a person/);
  cards.endTurn(TICKET, 'The turn ended while this waited.');
});

test('an expired card denies', async () => {
  const answer = ask({ command: 'gh pr merge 14' });
  await nextCard();
  cards.endTurn(TICKET, 'The turn was stopped while this waited.');
  const result = await answer;
  assert.equal(result.behavior, 'deny');
  assert.match(result.message, /Nobody approved this.*stopped/);
});

test('a card whose turn ended keeps its outcome for an asker that was between two polls', async () => {
  const id = cards.request(TICKET, 'Bash', { command: 'gh pr merge 15' });
  posted.pop();
  cards.endTurn(TICKET, 'The turn was stopped while this waited.');
  assert.deepEqual(await cards.wait(TICKET, id, 10), { state: 'expired', reason: 'The turn was stopped while this waited.' });
  assert.equal(cards.get(TICKET + 1, id).reason, 'This request is no longer waiting.', "another minion's id tells it nothing");
});

// ---------- turns ----------

// A stand-in for `claude -p` that records its arguments and some of its environment (written under another
// name and renamed, so the test never reads it half-written), then waits for a release file before ending the turn.
const fake = join(root, 'claude-fake');
writeFileSync(
  fake,
  `#!${process.execPath}
const { existsSync, renameSync, writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(join(root, 'argv.tmp'))}, JSON.stringify({ args: process.argv.slice(2), timeout: process.env.MCP_TOOL_TIMEOUT ?? null, approvals: process.env.COORDINATOR_APPROVALS ?? null }));
renameSync(${JSON.stringify(join(root, 'argv.tmp'))}, ${JSON.stringify(join(root, 'argv'))});
process.stdin.resume();
const wait = setInterval(() => {
  if (!existsSync(${JSON.stringify(join(root, 'release'))})) return;
  clearInterval(wait);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }));
  process.exit(0);
}, 20);
`,
);
chmodSync(fake, 0o755);
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const store = new Store(join(root, 'test.db'));
const runner = new Runner(
  store,
  () => {},
  () => ({}),
  fake,
);

async function turn(projectId: number, mkdirs: string[] = [], picks = '') {
  const t = store.createTicket({ project_id: projectId, title: 'T', permission_mode: 'bypassPermissions', created_by: 'Cara' });
  if (picks) store.updateTicket(t.id, { plugin_dirs: picks });
  const cwd = join(root, `ticket-${t.id}`);
  for (const d of mkdirs) mkdirSync(join(cwd, d), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  store.setTicketDir(t.id, cwd, null);
  rmSync(join(root, 'argv'), { force: true });
  runner.send(t.id, 'Cara', 'go');
  while (!existsSync(join(root, 'argv'))) await wait(20);
  return { id: t.id, cwd, ...JSON.parse(readFileSync(join(root, 'argv'), 'utf8')) };
}
async function finish(id: number) {
  writeFileSync(join(root, 'release'), '');
  while (runner.isRunning(id)) await wait(20);
  rmSync(join(root, 'release'), { force: true });
}

test("a project without rules or plugins still sends a minion's prompts to cards, for the tripwire", async () => {
  const plain = store.createProject('Plain', null);
  const t = await turn(plain.id, ['tools/mods/delve']);
  assert.ok(!t.args.includes('none'));
  assert.equal(t.args[t.args.indexOf('--permission-prompt-tool') + 1], APPROVAL_TOOL);
  // Only the kit, no folder of the scheme's, and the kit is the turn's own copy, there while it runs.
  const plugins = t.args.filter((_: string, i: number) => t.args[i - 1] === '--plugin-dir');
  assert.equal(plugins.length, 1);
  assert.ok(plugins[0].endsWith('/pin/kit') && existsSync(join(plugins[0], '.claude-plugin', 'plugin.json')), plugins[0]);
  // Every turn gets the tripwire hook, here able to ask, the claude.ai opt-outs (#138), the shared
  // settings and the merge asks; no rules of the scheme's.
  const settings = JSON.parse(readFileSync(t.args[t.args.indexOf('--settings') + 1], 'utf8'));
  assert.deepEqual(Object.keys(settings), ['hooks', 'syncClaudeAiSkills', 'disableClaudeAiConnectors', 'autoCompactWindow', 'bashOutputMaxChars', 'skillOverrides', 'showThinkingSummaries', 'permissions']);
  // Six bundled skills that never fired are off (#708); plugin-authoring and the rest stay on.
  assert.deepEqual(Object.keys(settings.skillOverrides).sort(), ['claude-approvals', 'code-review', 'fewer-permission-prompts', 'init', 'keybindings-help', 'loop', 'run', 'schedule', 'security-review', 'simplify', 'update-config', 'workflow-authoring']);
  assert.ok(Object.values(settings.skillOverrides).every((v) => v === 'off'));
  assert.equal(settings.skillOverrides['plugin-authoring'], undefined);
  assert.deepEqual(settings.permissions.ask, ['mcp__*__merge_pull_request', 'mcp__*__enable_pr_auto_merge']);
  assert.ok(settings.permissions.deny.includes(`Read(/${join(homedir(), '.config/gh/hosts.yml')})`), 'the logins stay out of reach (#185)');
  // No folder-wide rule: Claude Code would refuse every Bash read after a cd it can't resolve; the tripwire guards those folders (#485).
  assert.ok(!settings.permissions.deny.some((r: string) => r.endsWith('/**)')), settings.permissions.deny.join(' '));
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /"ask":true/);
  assert.ok(Number(t.timeout) >= 24 * 3600_000);
  assert.equal(t.approvals, '1');
  await finish(t.id);
});

test("a minion's picked plugin folders reach its turn after the scheme's (#361)", async () => {
  const ui = store.createProject('UI', null);
  store.setProjectSettings(ui.id, { plugin_dirs: 'tools/mods/ui', optional_plugin_dirs: 'tools/plugins/devtools\ntools/plugins/lsp' });
  const t = await turn(ui.id, ['tools/mods/ui', 'tools/plugins/devtools', 'tools/plugins/lsp'], 'tools/plugins/devtools');
  const plugins = t.args.filter((_: string, i: number) => t.args[i - 1] === '--plugin-dir');
  assert.deepEqual(plugins.slice(1), [join(t.cwd, 'tools/mods/ui'), join(t.cwd, 'tools/plugins/devtools')], 'not the folder it did not pick');
  await finish(t.id);
});

test('rules and plugin folders reach the turn, and Stop expires a waiting card', async () => {
  const delve = store.createProject('Delve', null);
  store.setProjectSettings(delve.id, { approval_rules: 'Bash(gh pr merge:*)', plugin_dirs: 'tools/mods/delve\nmissing' });
  const t = await turn(delve.id, ['tools/mods/delve']);
  assert.ok(!t.args.includes('none'));
  assert.equal(t.args[t.args.indexOf('--permission-prompt-tool') + 1], APPROVAL_TOOL);
  assert.equal(t.args.filter((a: string) => a === '--settings').length, 1);
  const settings = JSON.parse(readFileSync(t.args[t.args.indexOf('--settings') + 1], 'utf8'));
  assert.deepEqual(settings.permissions.ask, ['mcp__*__merge_pull_request', 'mcp__*__enable_pr_auto_merge', 'Bash(gh pr merge:*)']);
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /hook-run\.ts.*"tripwire":/, 'the tripwire runs inside the one PreToolUse process (#1296)');
  const plugins = t.args.filter((_: string, i: number) => t.args[i - 1] === '--plugin-dir');
  assert.deepEqual(plugins.slice(1), [join(t.cwd, 'tools/mods/delve')], 'after the kit');
  assert.ok(plugins[0].endsWith('/pin/kit'));
  assert.ok(Number(t.timeout) >= 24 * 3600_000);
  assert.equal(t.approvals, '1');

  const card = runner.approvals.request(t.id, 'Bash', { command: 'gh pr merge 1' });
  assert.equal(runner.view(store.getTicket(t.id)!).approvals, 1);
  runner.stop(t.id);
  while (runner.isRunning(t.id)) await wait(20);
  assert.equal(runner.approvals.decide(t.id, card, true, 'Cara').state, 'expired');
  const result = store.listEvents(t.id).find((e) => e.kind === 'approval_result');
  assert.match(JSON.parse(result!.data).reason, /stopped/);
});

test('after a restart, cards left waiting show as expired', () => {
  const p = store.createProject('Restart', null);
  const t = store.createTicket({ project_id: p.id, title: 'T', permission_mode: 'bypassPermissions', created_by: 'Cara' });
  store.addEvent(t.id, 'approval', { id: 'abc', tool: 'Bash', input: {} });
  store.updateTicket(t.id, { status: 'running' });
  new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  ).recover();
  const result = store.listEvents(t.id).find((e) => e.kind === 'approval_result');
  assert.deepEqual(JSON.parse(result!.data), { id: 'abc', state: 'expired', reason: 'The server restarted while this waited.' });
});

/** A turn that never ends by itself. It has said why it makes call toolu_1, so its card needn't wait for the words. */
function foreverClaude() {
  const file = join(root, 'claude-forever');
  const content = [
    { type: 'text', text: 'The build needs this run again.' },
    { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} },
  ];
  writeFileSync(file, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify({ type: 'assistant', message: { content } }))});\nprocess.stdin.resume();\nsetInterval(() => {}, 1000);\n`);
  chmodSync(file, 0o755);
  return file;
}

test("through the route, a card is judged with the turn's own TMPDIR, not the server's (#468 S01-7)", async () => {
  const forever = foreverClaude();
  // The server has no TMPDIR of its own, as under its systemd unit.
  // Its HOME holds its data, as on the box: where the temp folders sit beside the runner's home (CI's burn-in), the tripwire reads the data as another person's.
  const home = tmp.path('srv');
  const srv = await bootServer({ root: home, env: { CLAUDE_BIN: forever, NODE_NO_WARNINGS: '1', TMPDIR: undefined, HOME: home } });
  try {
    const project = (await srv.call('/api/projects', { name: 'Scheme' })).data;
    const created = (await srv.call(`/api/projects/${project.id}/tickets`, { message: 'tidy up' })).data;
    const t = created.ticket ?? created;
    const minion = { Authorization: `Bearer ${await mintedAgentToken(srv.data, t.id)}`, 'Content-Type': 'application/json' };
    await until('the turn', async () => (await fetch(`${srv.base}/api/tickets/${t.id}/approvals?id=x`, { headers: minion })).ok);
    const bak = join(srv.data, 'coordinator.db.bak-x');
    const command = `cp ${bak} "$TMPDIR/" && rm ${bak}`;
    const r = await json<{ id?: string }>(
      await fetch(`${srv.base}/api/tickets/${t.id}/approvals`, {
        method: 'POST',
        headers: minion,
        body: JSON.stringify({ tool_name: 'Bash', input: { command, description: 'Move the stale copy Cara named out of the data dir' } }),
      }),
    );
    assert.ok(r.id, JSON.stringify(r));
  } finally {
    await srv.stop();
  }
});

test('through the route, a call Claude Code only misread is allowed with no card, with or without approval rules; its rm twin is not (#2855)', async () => {
  const forever = foreverClaude();
  const home = tmp.path('srv-misread');
  const srv = await bootServer({ root: home, env: { CLAUDE_BIN: forever, NODE_NO_WARNINGS: '1', HOME: home } });
  try {
    for (const rules of ['', 'Bash(gh pr merge:*)']) {
      const project = (await srv.call('/api/projects', { name: `Scheme ${rules}` })).data;
      await srv.call(`/api/projects/${project.id}`, { approval_rules: rules }, 'PATCH');
      const created = (await srv.call(`/api/projects/${project.id}/tickets`, { message: 'fix the price' })).data;
      const t = created.ticket ?? created;
      const minion = { Authorization: `Bearer ${await mintedAgentToken(srv.data, t.id)}`, 'Content-Type': 'application/json' };
      await until('the saved turn', () => turnSaved(srv.data, t.id));
      const ask = async (command: string) => json<{ id?: string; refused?: string; allowed?: true }>(await fetch(`${srv.base}/api/tickets/${t.id}/approvals`, { method: 'POST', headers: minion, body: JSON.stringify({ tool_name: 'Bash', input: { command, description: 'Fix the price and check the file' } }) }));
      const script = "python3 - <<'E'\nfront.price = `$${newPrice}`;\nE\nnode --check y.js";
      assert.deepEqual(await ask(script), { allowed: true });
      // What the tripwire asks about still gets its card.
      assert.ok((await ask(`${script}\nsystemctl --user set-property --runtime probe.service CPUQuota=`)).id, 'the tripwire card');
      mkdirSync(join(t.cwd, '.claude'), { recursive: true });
      writeFileSync(join(t.cwd, '.claude/settings.local.json'), JSON.stringify({ permissions: { ask: ['Bash(npm publish:*)'] } }));
      assert.equal((await ask(`${script}\nnpm publish`)).allowed, undefined, "a rule in the worktree's own settings");
      const twin = await ask(`${script}\nrm -rf "$TMPDIR/a"`);
      assert.ok(rules ? twin.id : twin.refused, JSON.stringify(twin));
    }
  } finally {
    await srv.stop();
  }
});

// Both commands put a card in front of Cara on 2026-12-28. Claude Code takes a sed program past `1,5p` for an edit of its file, and asks about
// any edit under ~/.claude, whatever a hook allowed (replayed in Claude Code 2.1.358).
test("a boxed Taskmaster's command Claude Code took for an edit runs with no card; what leaves the machine, removes or has a rule still asks, and so does all of it with no box (#3028)", async () => {
  const forever = foreverClaude();
  const home = tmp.path('srv-boxed');
  const srv = await bootServer({ root: home, env: { CLAUDE_BIN: forever, NODE_NO_WARNINGS: '1', HOME: home } });
  try {
    await srv.call('/api/projects', { name: 'First' });
    const project = (await srv.call('/api/projects', { name: 'Peek' })).data;
    await srv.call(`/api/projects/${project.id}`, { approval_rules: 'Bash(npm publish:*)' }, 'PATCH');
    const tm = (await srv.call(`/api/projects/${project.id}`)).data.coordinator;
    await srv.call(`/api/tickets/${tm.id}/messages`, { text: 'read it' });
    const headers = { Authorization: `Bearer ${await mintedAgentToken(srv.data, tm.id)}`, 'Content-Type': 'application/json' };
    await until('the saved turn', () => turnSaved(srv.data, tm.id));
    const ask = async (command: string) => json<{ id?: string; refused?: string; allowed?: true }>(await fetch(`${srv.base}/api/tickets/${tm.id}/approvals`, { method: 'POST', headers, body: JSON.stringify({ tool_name: 'Bash', input: { command } }) }));
    const kept = join(home, '.claude/projects/p/s/tool-results');
    const reads = [`T=${kept}; cut -c1-700 $T/x.txt | sed -n '30,75p'; echo ======REVIEWS; sed -n '/^=======/,$p' $T/x.txt | head -c 11000`, `f=${kept}/x.txt; sed -n 33,75p $f; echo; echo ----; sed -n '/2026-12-24: Mark a run/,$p' $f`];
    const turns = join(srv.data, 'run/turns');
    const dir = join(turns, readdirSync(turns).find((n) => n.startsWith(`${tm.id}-`))!);
    for (const state of [null, 'off: no Landlock']) {
      if (state) writeFileSync(join(dir, 'box-state'), state);
      assert.ok((await ask(`${reads[0]} # ${state}`)).id, `a card with box-state ${state}`);
    }
    writeFileSync(join(dir, 'box-state'), 'on');
    for (const command of reads) assert.deepEqual(await ask(command), { allowed: true }, command);
    for (const more of ['git push origin main', 'gh pr merge 5 --squash', 'gh api -X PUT repos/a/b/pulls/5/merge', 'npm publish', 'rm -rf "$TMPDIR/a"']) assert.ok((await ask(`${reads[1]}\n${more}`)).id, `a card for ${more}`);
    assert.match((await ask(`${reads[1]}\nsystemctl --user stop claude-coordinator`)).refused ?? '', /tripwire/i);
    rmSync(join(dir, 'settings.json'));
    assert.ok((await ask(`${reads[1]}\nnpm publish # gone`)).id, "the scheme's rule holds with the turn's settings gone");
    // Rules that can't be read are not taken for none.
    writeFileSync(join(dir, 'settings.json'), '{');
    assert.ok((await ask(`${reads[1]} # again`)).id, 'a card when the rules are unreadable');
  } finally {
    await srv.stop();
  }
});

// Claude Code asks about any edit under ~/.claude but its own auto-memory folder's, whatever the rules allow (real runs, 2.1.335 to 2.1.358).
test("a Taskmaster's note in its scheme's minions' memory saves with no card, in every scheme; any other file, a link, another scheme's folder and an edit the scheme's rules name still ask (#3059)", async () => {
  const forever = foreverClaude();
  const home = tmp.path('srv-notes');
  const config = join(home, '.claude');
  const srv = await bootServer({ root: home, env: { CLAUDE_BIN: forever, NODE_NO_WARNINGS: '1', HOME: home, CLAUDE_CONFIG_DIR: config } });
  try {
    const schemes: { id: number; memory: string; ask: (tool: string, file_path: string) => Promise<{ id?: string; refused?: string; allowed?: true }> }[] = [];
    for (const name of ['First', 'Peek']) {
      const repo = join(home, `repo-${name}`);
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start']);
      const { id } = (await srv.call('/api/projects', { name, source: 'folder', folder: repo })).data;
      const { project, coordinator: tm } = (await srv.call(`/api/projects/${id}`)).data;
      const memory = memoryDir(config, project.repo_dir);
      mkdirSync(join(memory, 'taskmaster'), { recursive: true });
      writeFileSync(join(memory, 'MEMORY.md'), '- [A](a.md)\n');
      await srv.call(`/api/tickets/${tm.id}/messages`, { text: 'note it' });
      const headers = { Authorization: `Bearer ${await mintedAgentToken(srv.data, tm.id)}`, 'Content-Type': 'application/json' };
      await until('the saved turn', () => turnSaved(srv.data, tm.id));
      schemes.push({ id, memory, ask: async (tool, file_path) => json(await fetch(`${srv.base}/api/tickets/${tm.id}/approvals`, { method: 'POST', headers, body: JSON.stringify({ tool_name: tool, input: { file_path, content: 'x' } }) })) });
    }
    // A login's own config dir links its projects folder to the server login's.
    const login = join(home, 'login');
    mkdirSync(login);
    symlinkSync(join(config, 'projects'), join(login, 'projects'));
    for (const [i, { memory, ask }] of schemes.entries()) {
      assert.deepEqual(await ask('Write', join(memory, 'new-note.md')), { allowed: true });
      assert.deepEqual(await ask('Edit', join(memory, 'MEMORY.md')), { allowed: true });
      assert.deepEqual(await ask('Write', memory.replace(config, login) + '/new-note.md'), { allowed: true });
      const outside = join(home, 'outside.md');
      writeFileSync(outside, 'x');
      symlinkSync(outside, join(memory, 'link.md'));
      const others = ['link.md', 'run.sh', '.hidden.md', '../notes.md', '../../../settings.json', '../../../CLAUDE.md', 'sub/x.md'].map((p) => join(memory, p));
      for (const file of [...others, `${memory}/../../x.md`, 'new-note.md', join(schemes[1 - i].memory, 'new-note.md')]) assert.equal((await ask('Write', file)).allowed, undefined, file);
    }
    const [{ id, memory, ask }] = schemes;
    for (const rule of ['Edit', 'Write(//**)']) {
      await srv.call(`/api/projects/${id}`, { approval_rules: rule }, 'PATCH');
      assert.ok((await ask('Write', join(memory, `ruled-${rule.length}.md`))).id, `a card with the rule ${rule}`);
    }
    // A rule in the login's own settings holds in a scheme with none.
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { ask: ['Edit'] } }));
    assert.ok((await schemes[1].ask('Write', join(schemes[1].memory, 'ruled.md'))).id, "a card with the login's own rule");
  } finally {
    await srv.stop();
  }
});

// #2762. Cara, 2026-12-21: "why couldnt the card show in this chat?" Every scheme's Taskmaster, not Citadel's alone.
test("a Taskmaster's prompted call shows a card in its chat: Allow runs it, Deny doesn't, Allow always covers its kind until removed, a tripwire block is never a card", async () => {
  const forever = foreverClaude();
  const home = tmp.path('srv-tm');
  const srv = await bootServer({ root: home, env: { CLAUDE_BIN: forever, NODE_NO_WARNINGS: '1', HOME: home } });
  try {
    await srv.call('/api/projects', { name: 'First' });
    const project = (await srv.call('/api/projects', { name: 'Peek' })).data;
    const tm = (await srv.call(`/api/projects/${project.id}`)).data.coordinator;
    await srv.call(`/api/tickets/${tm.id}/messages`, { text: 'rerun it' });
    const agent = mcpAgent(agentEnv(srv.base, await mintedAgentToken(srv.data, tm.id), { id: tm.id, project_id: project.id }, 'coordinator', { COORDINATOR_APPROVALS: '1' }), tmp.track);
    const asks = (command: string) => agent.call('tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command }, tool_use_id: 'toolu_1' } }).then((r) => JSON.parse(r.content[0].text));
    type Card = { id: string; always?: string | null; input: { command: string } };
    const shown = async (): Promise<Card[]> => (await srv.call(`/api/tickets/${tm.id}/events?after=0`)).data.filter((e: { kind: string }) => e.kind === 'approval').map((e: { data: string }) => JSON.parse(e.data));
    const card = async (n: number) => {
      await until(`card ${n}`, async () => (await shown()).length >= n);
      return (await shown())[n - 1];
    };
    const click = (approvalId: string, more: object) => srv.call(`/api/tickets/${tm.id}/approve`, { approvalId, ...more });

    const run = 'gh run rerun 12 --failed';
    const first = asks(run);
    const one = await card(1);
    assert.deepEqual([one.input.command, one.always], [run, 'gh run rerun']);
    const needs = (await srv.call(`/api/projects/${project.id}/inbox`)).data.items as { kind: string; ticketId: number }[];
    assert.ok(
      needs.some((i) => i.kind === 'approval' && i.ticketId === tm.id),
      'it is in Needs you, so a card in a chat nobody has open is found',
    );
    assert.equal((await click(one.id, { allow: true })).status, 200);
    assert.deepEqual(await first, { behavior: 'allow', updatedInput: { command: run } });

    const loop = asks('for i in 1 2; do echo $i; done');
    const two = await card(2);
    assert.equal(two.always, null);
    assert.equal((await click(two.id, { allow: true, always: true })).status, 400, 'no kind to always allow');
    await click(two.id, { allow: false });
    const denied = await loop;
    assert.equal(denied.behavior, 'deny');
    assert.match(denied.message, /denied this in the chat.*Do not retry it or work around it/);

    const blocked = await asks('systemctl --user stop claude-coordinator');
    assert.equal(blocked.behavior, 'deny');
    assert.match(blocked.message, /tripwire/i);
    // One a minion could ask a person about is a plain block for a Taskmaster.
    const askable = await asks(`rm ${join(srv.data, 'coordinator.db.bak-x')}`);
    assert.match(askable.message, /tripwire/i);
    assert.equal((await shown()).length, 2, 'neither made a card');

    const again = asks(run);
    const three = await card(3);
    await click(three.id, { allow: true, always: true });
    assert.equal((await again).behavior, 'allow');
    assert.equal((await asks('gh run rerun 99')).behavior, 'allow', 'the same kind, with no card');
    assert.equal((await shown()).length, 3);
    const list = `/api/projects/${project.id}/taskmaster-allows`;
    assert.deepEqual(
      (await srv.call(list)).data.map((a: { kind: string }) => a.kind),
      ['gh run rerun'],
    );
    const chained = asks('gh run rerun 99 && id');
    const four = await card(4);
    await click(four.id, { allow: false });
    assert.equal((await chained).behavior, 'deny', 'nothing chained rides along');
    assert.deepEqual((await srv.call(`${list}?kind=gh%20run%20rerun`, undefined, 'DELETE')).data, []);
    const removed = asks('gh run rerun 100');
    await click((await card(5)).id, { allow: false });
    assert.equal((await removed).behavior, 'deny', 'removed, it asks again');
  } finally {
    await srv.stop();
  }
});
