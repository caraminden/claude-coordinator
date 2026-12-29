import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, linkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { APPROVAL_TIMEOUT_MS } from '../src/approvals.ts';
import { buildOwnerKey, Store } from '../src/db.ts';
import { GLOBAL_OWNER } from '../src/properties.ts';
import { tempRoot, testPins } from './helpers.ts';
import { until } from './wait.ts';
import { goLive } from '../tools/go-live.ts';

// The server pins its MCP servers under its data dir when it starts (pinTurnFiles), sweeping copies of dead servers.
const tmp = tempRoot('turn-setup-');
const root = tmp.dir;
after(() => tmp.teardown()); // ends the turns first (they are detached, #271), then deletes the folders
process.env.DATA_DIR = join(root, 'data');
const stale = join(root, 'data', 'run', 'mcp-999999999');
mkdirSync(stale, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
process.env.MACHINES_URL = 'http://127.0.0.1:1';
process.env.COORDINATOR_PASSWORD = 'hunter2';
process.env.XDG_RUNTIME_DIR = '/run/user/1000';
process.env.LC_TIME = 'en_GB.UTF-8';
// The service's own values must never reach a turn; tools/deploy.sh relies on the per-turn ones.
process.env.COORDINATOR_API = 'http://service.invalid';
process.env.COORDINATOR_TOKEN = 'service-token';
process.env.COORDINATOR_TICKET = '999';
const { Runner } = await import('../src/runner.ts');
const { turnEnv } = await import('../src/turn-launch.ts');
const { KIT, MCP_DIR, MCP_SERVER } = testPins(process.env.DATA_DIR);
const { CHECKOUT } = await import('../src/prompts.ts');

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('pinned MCP copies live in the data dir, one folder per server, and stale ones are swept', () => {
  assert.equal(MCP_DIR, join(root, 'data', 'run', `mcp-${process.pid}`));
  assert.equal(dirname(MCP_SERVER), MCP_DIR);
  assert.ok(!existsSync(stale));
  assert.ok(readdirSync(MCP_DIR).includes('appname.ts'));
});

test("the Citadel kit is pinned beside them, a copy of the repo's kit/ plugin", () => {
  assert.equal(KIT, join(MCP_DIR, 'kit'));
  const manifest = readFileSync(join(KIT, '.claude-plugin', 'plugin.json'), 'utf8');
  assert.equal(manifest, readFileSync(join(import.meta.dirname, '..', 'kit', '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(JSON.parse(manifest).name, 'citadel');
  for (const d of ['skills', 'agents', 'hooks']) assert.ok(existsSync(join(KIT, d)), d);
});

test('a turn inherits only the allowlisted environment', () => {
  const env = turnEnv({ HOME: '/h', PATH: '/bin', LC_ALL: 'C', CLAUDE_CONFIG_DIR: '/c', XDG_RUNTIME_DIR: '/r', GODOT: '/g', MACHINES_URL: 'x', COORDINATOR_PASSWORD: 'p', SESSION_SECRET: 's', PORT: '8573', HOST: 'h', DBUS_SESSION_BUS_ADDRESS: 'd' });
  assert.deepEqual(env, { HOME: '/h', PATH: '/bin', LC_ALL: 'C', CLAUDE_CONFIG_DIR: '/c', XDG_RUNTIME_DIR: '/r', GODOT: '/g', TZ: 'America/Los_Angeles', CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
});

// A stand-in for `claude -p` that records its arguments and environment, prints an init event
// whose thread/coordinator server has the status in FAKE_MCP, and ends the turn.
const fake = join(root, 'claude-fake');
writeFileSync(
  fake,
  `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const settings = args.includes('--settings') ? JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8')) : null;
const system = args.includes('--append-system-prompt-file') ? readFileSync(args[args.indexOf('--append-system-prompt-file') + 1], 'utf8') : null;
// The turn's first message, from prompt.jsonl beside it: a minion's own lines open it, its machines' included (#878).
const message = system === null ? null : JSON.parse(readFileSync(require('node:path').join(require('node:path').dirname(args[args.indexOf('--append-system-prompt-file') + 1]), 'prompt.jsonl'), 'utf8').split('\\n')[0]).message.content.map((b) => b.text ?? '').join('\\n');
const mcp = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
// The tools a Bash call would reach (seven spawns), probed only on a turn that asks with the probe file: one test reads them.
let heavy, wait, devCopy, ciFailures, cargo, replay, where, youtube, cloudHelper, cloudVm, db;
if (require('node:fs').existsSync(${JSON.stringify(join(root, 'probe'))})) {
// What a Bash call would run for \`citadel-heavy\`, read while the turn's folder still exists.
heavy = require('node:child_process').spawnSync('sh', ['-c', 'f=$(command -v citadel-heavy) && [ -x "$f" ] && cat "$f"'], { encoding: 'utf8' }).stdout;
wait = require('node:child_process').spawnSync('sh', ['-c', 'f=$(command -v citadel-wait) && [ -x "$f" ] && cat "$f"'], { encoding: 'utf8' }).stdout;
devCopy = require('node:child_process').spawnSync('sh', ['-c', 'f=$(command -v citadel-dev-copy) && [ -x "$f" ] && cat "$f"'], { encoding: 'utf8' }).stdout;
ciFailures = require('node:child_process').spawnSync('sh', ['-c', 'f=$(command -v ci-failures) && [ -x "$f" ] && cat "$f"'], { encoding: 'utf8' }).stdout;
// Where a Bash call's cargo and heavy-unit come from (#1298): the shim, a link to heavy-shim, then heavy-unit beside it.
cargo = require('node:child_process').spawnSync('sh', ['-c', 'f=$(command -v cargo) && echo "$f" && readlink "$f" && command -v heavy-unit'], { encoding: 'utf8' }).stdout.split('\\n');
// citadel-replay (#836) runs from the pin, its replay.ts and contraption-args.ts beside it: with no arguments, its usage.
replay = require('node:child_process').spawnSync('citadel-replay', [], { encoding: 'utf8' });
// citadel-where (#1122) runs from the pin, show-parts.ts beside it.
where = require('node:child_process').spawnSync('citadel-where', ['--scheme', '3', 'fast', 'mode'], { encoding: 'utf8' });
// citadel-youtube (#2936) runs from the pin, youtube.ts beside it: with no arguments, its usage.
youtube = require('node:child_process').spawnSync('citadel-youtube', [], { encoding: 'utf8' });
// citadel-cloud (#2200) runs from the pin, cloud-helper.ts and the cloud-run-vm.mjs it sends beside it: with no arguments, its usage.
cloudHelper = require('node:child_process').spawnSync('citadel-cloud', [], { encoding: 'utf8' });
cloudVm = require('node:child_process').spawnSync('sh', ['-c', 'test -f "$(dirname "$(command -v citadel-cloud)")/../cloud-run-vm.mjs"']).status === 0;
// citadel-db (#2539) runs from the pin: with no arguments, its usage.
db = require('node:child_process').spawnSync('citadel-db', [], { encoding: 'utf8' });
}
// The box a Taskmaster's commands run in (#2834).
const boxFile = args.includes('--settings') && require('node:path').join(require('node:path').dirname(args[args.indexOf('--settings') + 1]), 'box.json');
const box = boxFile && require('node:fs').existsSync(boxFile) ? JSON.parse(readFileSync(boxFile, 'utf8')) : null;
// The kit's skills as this turn sees them, read while its folder still exists (#1062).
const kitSkills = args.includes('--plugin-dir') ? require('node:fs').readdirSync(require('node:path').join(args[args.indexOf('--plugin-dir') + 1], 'skills')) : null;
writeFileSync(${JSON.stringify(join(root, 'turn'))}, JSON.stringify({ bin: process.argv[1], args, env: process.env, settings, box, system, message, mcp, heavy, wait, devCopy, ciFailures, cargo, kitSkills, replay: replay && { status: replay.status, stderr: replay.stderr }, youtube: youtube && { status: youtube.status, stderr: youtube.stderr }, where: where && { status: where.status, stdout: where.stdout }, cloudHelper: cloudHelper && { status: cloudHelper.status, stderr: cloudHelper.stderr }, cloudVm, db: db && { status: db.status, stderr: db.stderr } }));
const status = readFileSync(${JSON.stringify(join(root, 'mcp-status'))}, 'utf8');
const role = process.env.COORDINATOR_ROLE;
const initErrors = require('node:fs').existsSync(${JSON.stringify(join(root, 'init-errors'))}) ? JSON.parse(readFileSync(${JSON.stringify(join(root, 'init-errors'))}, 'utf8')) : {};
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'm', cwd: process.cwd(), mcp_servers: status ? [{ name: role, status }] : [], ...initErrors }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }));
`,
);
chmodSync(fake, 0o755);
const store = new Store(join(root, 'test.db'));
const errors: string[] = [];
const runner = new Runner(
  store,
  () => {},
  (t) => ({ COORDINATOR_API: 'http://127.0.0.1:8573', COORDINATOR_TOKEN: `token-${t.id}` }),
  fake,
);
runner.onTurnError = (_id, text) => errors.push(text);

async function turn(kind: 'ticket' | 'coordinator', mcpStatus: string, set: { model?: string; effort?: string; workflow?: number } = {}, repoDir?: string, projectId?: number, props: Record<string, string> = {}, prep?: (id: number, projectId: number) => void) {
  writeFileSync(join(root, 'mcp-status'), mcpStatus);
  // A scheme has one Taskmaster, so each turn gets a scheme of its own unless it names one.
  const project = projectId ? store.getProject(projectId)! : store.createProject(`P${Math.random()}`, null);
  if (repoDir) store.setProjectRepoDir(project.id, repoDir);
  const t = (kind === 'coordinator' && projectId && store.getCoordinator(projectId)) || store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'bypassPermissions', created_by: 'Cara', kind });
  const cwd = join(root, `ticket-${t.id}`);
  mkdirSync(cwd, { recursive: true });
  store.setTicketDir(t.id, cwd, null);
  if (Object.keys(set).length) store.updateTicket(t.id, set as any);
  if (Object.keys(props).length) store.props.set('minion', t.id, project.id, props, 'Cara');
  prep?.(t.id, project.id);
  errors.length = 0;
  // The last turn's file goes first, so a slow launch can't hand this one its answer.
  rmSync(join(root, 'turn'), { force: true });
  runner.send(t.id, 'Cara', 'go');
  while (runner.isRunning(t.id) || !existsSync(join(root, 'turn'))) await wait(20);
  const run = JSON.parse(readFileSync(join(root, 'turn'), 'utf8'));
  const flag = (f: string) => (run.args.includes(f) ? run.args[run.args.indexOf(f) + 1] : null);
  const events = store
    .listEvents(t.id)
    .filter((e) => e.kind === 'error')
    .map((e) => JSON.parse(e.data).text);
  return { ...run, id: t.id, flag, events };
}

test("a minion turn gets the compaction window, no service secrets, Claude Code's model and the scheme's effort", async () => {
  const t = await turn('ticket', 'connected');
  assert.equal(t.settings.autoCompactWindow, 250000);
  assert.equal(t.env.MACHINES_URL, undefined);
  assert.equal(t.env.COORDINATOR_PASSWORD, undefined);
  assert.equal(t.env.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal(t.env.LC_TIME, 'en_GB.UTF-8');
  // What tools/deploy.sh needs to post the restart's outcome to this minion's chat.
  assert.equal(t.env.COORDINATOR_API, 'http://127.0.0.1:8573');
  assert.equal(t.env.COORDINATOR_TOKEN, `token-${t.id}`);
  assert.equal(t.env.COORDINATOR_TICKET, String(t.id));
  assert.equal(t.env.COORDINATOR_ROLE, 'thread');
  assert.equal(t.flag('--model'), null);
  assert.equal(t.flag('--effort'), 'high', "the scheme's default effort");
  assert.deepEqual(t.events, []);
  assert.deepEqual(errors, []);
});

test("each minion's and Taskmaster's turn gets its own private temp folder in its scheme's data folder, not /tmp (#218)", async () => {
  for (const kind of ['ticket', 'coordinator'] as const) {
    const t = await turn(kind, 'connected');
    const tmp = join(root, 'projects', String(store.getTicket(t.id)!.project_id), 'tmp', String(t.id));
    for (const name of ['TMPDIR', 'TMP', 'TEMP', 'CLAUDE_CODE_TMPDIR']) assert.equal(t.env[name], tmp, name);
    assert.equal(statSync(tmp).mode & 0o777, 0o700);
    assert.equal(statSync(dirname(tmp)).mode & 0o777, 0o700);
    // A working directory, or Claude Code asks before `cd $TMPDIR/x && rm out/*` even in bypassPermissions (#242).
    assert.ok(t.args.slice(t.args.indexOf('--add-dir') + 1).includes(tmp), kind);
  }
});

test("a Fable turn's Grunts default to Opus; other turns' Grunts inherit the session's model (#705)", async () => {
  for (const model of ['claude-fable-5-2', 'claude-fable-5-1']) {
    const t = await turn('ticket', 'connected', { model });
    assert.equal(t.flag('--model'), model);
    assert.equal(t.env.CLAUDE_CODE_SUBAGENT_MODEL, 'claude-opus-5-6', model);
    assert.equal(t.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, undefined, "an Agent call's own model still wins");
  }
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', undefined]) {
    const t = await turn('ticket', 'connected', model ? { model } : {});
    assert.equal(t.env.CLAUDE_CODE_SUBAGENT_MODEL, undefined, model ?? "Claude Code's default");
  }
});

test("every turn's `opus` alias means Opus 5.6, so Grunts and the advisor asking for `opus` move with it (#2763); `sonnet` means Sonnet 5.6 (#2766)", async () => {
  for (const [kind, model] of [
    ['ticket', 'claude-sonnet-5-5'],
    ['ticket', undefined],
    ['coordinator', undefined],
  ] as const) {
    const t = await turn(kind, 'connected', model ? { model } : {});
    assert.equal(t.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5-6', `${kind} ${model ?? 'default'}`);
    assert.equal(t.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5-6', `${kind} ${model ?? 'default'}`);
  }
});

test('a Taskmaster turn defaults to Opus 5.6 at medium effort, and keeps a choice people made', async () => {
  const t = await turn('coordinator', 'connected');
  assert.equal(t.settings.autoCompactWindow, 180000, 'a Taskmaster compacts at its own window (#423)');
  assert.equal(t.flag('--model'), 'claude-opus-5-6');
  assert.equal(t.flag('--effort'), 'medium');
  const chosen = await turn('coordinator', 'connected', { model: 'sonnet', effort: 'high' });
  assert.equal(chosen.flag('--model'), 'sonnet');
  assert.equal(chosen.flag('--effort'), 'high');
});

test("every turn of every scheme loads its own pinned copy of the kit, and shares the compact window (a Taskmaster's smaller) and output cap", async () => {
  const a = store.createProject(`Kit A ${Math.random()}`, null);
  const b = store.createProject(`Kit B ${Math.random()}`, null);
  store.setProjectSettings(b.id, { plugin_dirs: 'tools/mods/x' });
  const turns = [await turn('ticket', 'connected', {}, undefined, a.id), await turn('ticket', 'connected', {}, undefined, b.id), await turn('coordinator', 'connected', {}, undefined, b.id)];
  for (const [i, t] of turns.entries()) {
    const dirs = t.args.flatMap((arg: string, n: number) => (arg === '--plugin-dir' ? [t.args[n + 1]] : []));
    assert.equal(dirs.length, 1, 'the kit, and no scheme folder that does not exist');
    const kit = dirs[0];
    assert.equal(basename(kit), 'kit');
    // The turn's own folder (beside its settings), not the server's copy a restart sweeps, nor the repo.
    assert.equal(dirname(dirname(kit)), dirname(t.flag('--settings')));
    assert.equal(t.settings.autoCompactWindow, i === 2 ? 180000 : 250000);
    assert.equal(t.settings.bashOutputMaxChars, 12000);
  }
});

test("a scheme's off kit skills (#1062) are left out of its turns' kit copy and denied, for minions and the Taskmaster", async () => {
  const p = store.createProject(`Skills off ${Math.random()}`, null);
  store.setProjectSettings(p.id, { skills_off: 'grilling self-review' });
  for (const kind of ['ticket', 'coordinator'] as const) {
    const t = await turn(kind, 'connected', {}, undefined, p.id);
    assert.ok(!t.kitSkills.includes('self-review') && !t.kitSkills.includes('grilling'), `${kind}: pruned`);
    assert.ok(t.kitSkills.includes('bug-fixing'), `${kind}: the rest stay`);
    for (const rule of ['Skill(citadel:grilling)', 'Skill(citadel:self-review)']) assert.ok(t.settings.permissions.deny.includes(rule), `${kind}: ${rule}`);
    assert.match(t.system, /Kit skills turned off in this scheme[^\n]*`citadel:grilling`, `citadel:self-review`[^\n]*every ship waits for a person's go/, kind);
  }
  const plain = await turn('ticket', 'connected');
  assert.ok(plain.kitSkills.includes('self-review'), "another scheme's turn keeps it");
  assert.ok(!plain.settings.permissions.deny.some((r: string) => r.startsWith('Skill(')));
  assert.doesNotMatch(plain.system, /Kit skills turned off/);
});

test("a minion asks before merging through a GitHub MCP server, beside its scheme's approval rules; so does a Taskmaster, whose box asks about nothing else (#2834)", async () => {
  const p = store.createProject(`Asks ${Math.random()}`, null);
  store.setProjectSettings(p.id, { approval_rules: 'Bash(gh pr merge:*)\nmcp__*__merge_pull_request' });
  const minion = await turn('ticket', 'connected', {}, undefined, p.id);
  assert.deepEqual(minion.settings.permissions.ask, ['mcp__*__merge_pull_request', 'mcp__*__enable_pr_auto_merge', 'Bash(gh pr merge:*)']);
  const plain = await turn('ticket', 'connected');
  assert.deepEqual(plain.settings.permissions.ask, ['mcp__*__merge_pull_request', 'mcp__*__enable_pr_auto_merge']);
  const tm = await turn('coordinator', 'connected', {}, undefined, p.id);
  assert.deepEqual(tm.settings.permissions.ask, minion.settings.permissions.ask);
});

test("minion and Taskmaster turns both leave out unused built-in tools and the account's claude.ai skills and connectors", async () => {
  for (const kind of ['ticket', 'coordinator'] as const) {
    const t = await turn(kind, 'connected');
    const denied = t.args.slice(t.args.indexOf('--disallowedTools') + 1);
    for (const tool of ['AskUserQuestion', 'Workflow', 'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'ListAgents', 'ReportFindings']) assert.ok(denied.includes(tool), `${kind}: ${tool}`);
    assert.equal(t.settings.syncClaudeAiSkills, false, kind);
    assert.equal(t.settings.disableClaudeAiConnectors, true, kind);
    assert.ok(t.settings.hooks.PreToolUse, `${kind}: the tripwire hook is still there`);
  }
});

test('a minion opted in to Workflow (#359) gets the tool; the rest stay out, and a Taskmaster never gets it', async () => {
  const denied = (t: any) => t.args.slice(t.args.indexOf('--disallowedTools') + 1);
  const minion = await turn('ticket', 'connected', { workflow: 1 });
  assert.ok(!denied(minion).includes('Workflow'));
  for (const tool of ['AskUserQuestion', 'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger']) assert.ok(denied(minion).includes(tool), tool);
  // The route refuses it for a Taskmaster; the runner holds even if the column says otherwise.
  const tm = await turn('coordinator', 'connected', { workflow: 1 });
  assert.ok(denied(tm).includes('Workflow'));
});

test("a Taskmaster's next turn is told once what went live since its last; nobody else's is (#3104)", async () => {
  const project = store.createProject('Mandate', null);
  const t = store.createTicket({ project_id: project.id, title: 'Editing', permission_mode: 'default', created_by: 'Cara' });
  await goLive({ store, project, dataDir: root, who: 'Cara' }, [{ ago: 1, ships: [{ t, words: 'A finished workout can be edited.' }] }]);
  const note = async (kind: 'ticket' | 'coordinator') => (await turn(kind, 'connected', {}, undefined, project.id)).message;
  assert.doesNotMatch(await note('ticket'), /Went live since/);
  assert.match(await note('coordinator'), new RegExp(`Went live since your last turn: #${t.number} \\("A finished workout can be edited\\."\\)\\.`));
  assert.doesNotMatch(await note('coordinator'), /Went live since/);
});

test("a Taskmaster may search and fetch the web without a prompt nobody can answer; a minion's rules are unchanged (#210)", async () => {
  const tm = await turn('coordinator', 'connected');
  for (const tool of ['WebSearch', 'WebFetch']) assert.ok(tm.settings.permissions.allow.includes(tool), tool);
  const minion = await turn('ticket', 'connected');
  assert.deepEqual(minion.settings.permissions.allow, ['mcp__thread']);
  assert.ok(!minion.args.includes('--allowedTools'));
});

test("only Citadel's own Taskmaster may read the live checkout, never write it, and every Taskmaster is told what its box refuses, and what shows a card", async () => {
  while (!store.getProject(GLOBAL_OWNER)) store.createProject(`P${Math.random()}`, null);
  const checkout = CHECKOUT;
  const own = await turn('coordinator', 'connected', {}, undefined, GLOBAL_OWNER);
  const addDirs = own.args.slice(own.args.indexOf('--add-dir') + 1);
  assert.ok(addDirs.includes(checkout));
  assert.ok(own.settings.permissions.deny.includes(`Edit(/${checkout}/**)`));
  // Its commands read it in their box (#2834), which can't write it.
  assert.ok(own.box.read.includes(checkout));
  assert.ok(!own.box.write.some((d: string) => `${checkout}/`.startsWith(`${d}/`) || d.startsWith(`${checkout}/`)), own.box.write.join(' '));
  assert.ok(own.system.includes(`The live checkout, the code this server runs right now, is at ${checkout}`));
  for (const other of [await turn('coordinator', 'connected'), await turn('ticket', 'connected', {}, undefined, GLOBAL_OWNER)]) {
    assert.ok(!other.args.includes(checkout));
    assert.ok(!JSON.stringify([other.settings.permissions, other.box]).includes(checkout));
    assert.doesNotMatch(other.system, /The live checkout, the code this server runs/);
  }
  for (const tm of [own, await turn('coordinator', 'connected')]) assert.match(tm.system, /Shell commands run without asking, [^\n]*in a box that writes only in your own folders [^\n]*the live checkout or another scheme fails [^\n]*`git push`, a pull request merge [^\n]*show people a card/);
});

test("minion and Taskmaster turns both keep the Read tool out of the logins and state.db by file; keys and the env file's folder are the tripwire's (#185, #485)", async () => {
  for (const kind of ['ticket', 'coordinator'] as const) {
    const { deny } = (await turn(kind, 'connected')).settings.permissions;
    for (const rule of [`Read(/${homedir()}/.claude/.credentials.json)`, `Read(/${homedir()}/.config/gh/hosts.yml)`, `Read(/${dirname(store.path)}/state.db*)`]) {
      assert.ok(deny.includes(rule), `${kind}: ${rule}`);
    }
    // A folder-wide Read rule refuses every Bash read after an unresolved cd: ~/.ssh and the rest are guarded in test/tripwire.test.ts.
    assert.ok(!deny.some((r: string) => r.startsWith('Read(') && r.endsWith('/**)')), `${kind}: ${deny.join(' ')}`);
    if (kind === 'coordinator')
      assert.ok(
        deny.some((r: string) => r.startsWith('Edit(')),
        'the Taskmaster keeps its own Edit denies',
      );
  }
});

test('a minion gets the servers and notes of the lent machines it names (#438, #2351), whatever the retired scheme switch says; a Taskmaster gets none', async () => {
  runner.machines = () => [{ id: 1, name: 'perigee-godot', token_hash: '', created_by: 'Cara', created_at: 0, last_seen_at: 0, notes: 'Never restart it.', workspace_tools: 0, scoped: 0 }];
  try {
    const servers = (t: any) => Object.keys(t.mcp.mcpServers);
    const on = await turn('ticket', 'connected', {}, undefined, undefined, {}, (id) => store.updateTicket(id, { machines: 'perigee-godot' }));
    assert.deepEqual(servers(on), ['thread', 'perigee-godot']);
    assert.ok(on.settings.permissions.allow.includes('mcp__perigee-godot'), "the machine's tools are allowed");
    // In claude's argv, the machine's name would let a turn's `pkill -f godot` hit claude itself.
    assert.ok(!on.args.some((a: string) => a.includes('godot')), 'no argument names the machine');
    assert.match(on.message, /Never restart it/);
    // projects.machine_tools is still in the table, unread: off there changes nothing.
    const old = store.createProject('Switch off', null);
    store.db.prepare('UPDATE projects SET machine_tools = 0 WHERE id = ?').run(old.id);
    assert.deepEqual(servers(await turn('ticket', 'connected', {}, undefined, old.id, {}, (id) => store.updateTicket(id, { machines: 'perigee-godot' }))), ['thread', 'perigee-godot']);
    const taskmaster = await turn('coordinator', 'connected');
    assert.ok(!servers(taskmaster).includes('perigee-godot'));
    assert.doesNotMatch(taskmaster.system + taskmaster.message, /perigee-godot|Never restart it/);
  } finally {
    runner.machines = () => [];
  }
});

test("a minion's thread server may stay silent as long as a card can wait; Claude Code's 30-minute idle abort expired Delve #46's merge card (#209)", async () => {
  assert.equal((await turn('ticket', 'connected')).mcp.mcpServers.thread.timeout, APPROVAL_TIMEOUT_MS);
  assert.equal((await turn('coordinator', 'connected')).mcp.mcpServers.coordinator.timeout, undefined, 'a Taskmaster posts no cards');
});

/** A scheme whose turns can't make their temp folder: its Taskmaster gets no box (#2834), so its git rules, one per worktree, are back. */
const noBox = (project: number) => {
  const tmpRoot = runner.tmpRoot(project);
  mkdirSync(dirname(tmpRoot), { recursive: true });
  writeFileSync(tmpRoot, '');
};

test("a Taskmaster's settings travel as a file, so hundreds of worktrees stay under Linux's 128 KiB argument cap", async () => {
  // Citadel's Taskmaster stopped starting (spawn E2BIG) once ~90 worktrees put its inline --settings over 128 KiB.
  // Open minions' worktrees: only those get git rules (closed ones outgrew the 2 MiB settings cap).
  const scheme = join(root, 'big-scheme');
  const p = store.createProject('Big scheme', null);
  for (let i = 1; i <= 300; i++) {
    const wt = join(scheme, 'tickets', String(i));
    mkdirSync(wt, { recursive: true });
    store.setTicketDir(store.createTicket({ project_id: p.id, title: `M${i}`, permission_mode: 'bypassPermissions', created_by: 'Cara' }).id, wt, null);
  }
  noBox(p.id);
  const t = await turn('coordinator', 'connected', {}, join(scheme, 'repo'), p.id);
  assert.equal(t.box, null);
  assert.deepEqual(t.events, []);
  for (const arg of t.args) assert.ok(Buffer.byteLength(arg) < 32 * 1024, `argument of ${Buffer.byteLength(arg)} bytes`);
  assert.ok(t.settings.permissions.allow.includes(`Bash(git -C ${join(scheme, 'tickets', '300')} log:*)`));
  assert.ok(t.settings.hooks.PreToolUse);
});

test("a Taskmaster launch past Claude Code's 2 MiB settings cap doesn't start, and the chat says why with the counts (#661)", async () => {
  const p = store.createProject('Huge scheme', null);
  store.setProjectRepoDir(p.id, join(root, 'huge-repo'));
  noBox(p.id);
  // Never made: the rules are built from the open minions' paths.
  for (let i = 0; i < 1000; i++) store.setTicketDir(store.createTicket({ project_id: p.id, title: `M${i}`, permission_mode: 'bypassPermissions', created_by: 'Cara' }).id, join(root, 'w'.repeat(100), String(i)), null);
  const tm = store.createTicket({ project_id: p.id, title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara', kind: 'coordinator' });
  store.setTicketDir(tm.id, join(root, `ticket-${tm.id}`), null);
  mkdirSync(join(root, `ticket-${tm.id}`), { recursive: true });
  runner.send(tm.id, 'Cara', 'go');
  while (runner.isRunning(tm.id)) await wait(20);
  const shown = store
    .listEvents(tm.id)
    .filter((e) => e.kind === 'error')
    .map((e) => JSON.parse(e.data).text);
  assert.equal(shown.length, 1);
  assert.match(shown[0], /^Could not start the turn: This turn's settings\.json would be \d+\.\d MiB, over Claude Code's 2 MiB cap, so it can't start: [\d,]+ allow rules, [\d,]+ of them read-only git rules for 1,001 folders \(1,000 open minions' worktrees in this scheme\)\./);
  const t = store.getTicket(tm.id)!;
  assert.equal(t.status, 'error');
  assert.match(t.note!, /^Could not start: This turn's settings\.json would be/);
});

test('every turn finds citadel-heavy first on its PATH, pinned, with the shared slots folder and who it runs for; only minions are told to use it (#325)', async () => {
  writeFileSync(join(root, 'probe'), '');
  const t = await turn('ticket', 'connected');
  rmSync(join(root, 'probe'));
  assert.equal(t.heavy, readFileSync(join(import.meta.dirname, '..', 'tools', 'citadel-heavy'), 'utf8'), 'on PATH and executable');
  assert.equal(t.wait, readFileSync(join(import.meta.dirname, '..', 'tools', 'citadel-wait'), 'utf8'), 'citadel-wait beside it (#481)');
  assert.equal(t.devCopy, readFileSync(join(import.meta.dirname, '..', 'tools', 'citadel-dev-copy'), 'utf8'), 'citadel-dev-copy (#482) too');
  assert.equal(t.ciFailures, readFileSync(join(import.meta.dirname, '..', 'tools', 'ci-failures'), 'utf8'), 'ci-failures (#644) too');
  assert.deepEqual([t.replay.status, t.replay.stderr.split(' run ')[0]], [2, 'usage: citadel-replay'], 'citadel-replay (#836) runs from the pin');
  assert.deepEqual([t.where.status, t.where.stdout.split('  ')[0]], [0, '[Fast mode](#/p/3/approvals?show=fast-mode)'], 'citadel-where (#1122) runs from the pin');
  assert.deepEqual([t.youtube.status, t.youtube.stderr.split(' <')[0]], [2, 'usage: citadel-youtube'], 'citadel-youtube (#2936) runs from the pin');
  assert.deepEqual([t.cloudHelper.status, t.cloudHelper.stderr.split(' run ')[0], t.cloudVm], [2, 'usage: citadel-cloud', true], 'citadel-cloud (#2200) runs from the pin, its runner beside it');
  assert.deepEqual([t.db.status, t.db.stderr.split(' "')[0]], [2, 'citadel-db: usage: citadel-db'], 'citadel-db (#2539) runs from the pin');
  // What citadel-heavy runs from its own folder is pinned beside it (mem-room was not, so a minion's job never waited for memory: #1863).
  const beside = [...new Set([...t.heavy.matchAll(/\$\(dirname "\$0"\)\/([\w.-]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(beside, ['heavy-book.ts', 'heavy-builds.ts', 'heavy-ci.ts', 'mem-room']);
  for (const f of beside) assert.ok(existsSync(join(MCP_DIR, 'bin', f)), `${f} pinned beside citadel-heavy`);
  const [shims, pinBin] = t.env.PATH.split(':');
  assert.ok(!t.env.PATH.startsWith(MCP_DIR) && pinBin.endsWith('/pin/bin'), "the turn's own pinned copy, which outlives a restart");
  assert.equal(shims, join(pinBin, 'heavy'), 'the heavy-command shims before it (#1298)');
  assert.deepEqual(t.cargo.slice(0, 3), [join(shims, 'cargo'), '../heavy-shim', join(pinBin, 'heavy-unit')], 'a bare cargo is the shim, with heavy-unit pinned beside it');
  assert.equal(t.env.CITADEL_HEAVY_DIR, join(root, 'projects', '.heavy'), 'in the projects folder every container mounts');
  assert.match(t.env.CITADEL_HEAVY_WHO, /^P[\d.]+ #\d+$/);
  assert.equal(t.env.CARGO_BUILD_JOBS, '4');
  // The land tool's land.sh on the host queues in the same slots, under the same name.
  const host = runner.hostEnv(store.getTicket(t.id)!, 'token');
  assert.equal(host.CITADEL_HEAVY_DIR, t.env.CITADEL_HEAVY_DIR);
  assert.equal(host.CITADEL_HEAVY_WHO, t.env.CITADEL_HEAVY_WHO);
  // The line on citadel-heavy left the prompt for the kit's heavy-nudge hook (#1577).
  assert.ok(!t.system.includes('go through `citadel-heavy <command...>`'));
  const tm = await turn('coordinator', 'connected');
});

test("the land tool's land.sh on the host gets the scheme's shared folder its minion's turns get, for its retro-log lines", async () => {
  runner.sharedDir = (p) => join(root, 'projects', String(p.id), 'shared', 'project');
  try {
    const t = await turn('ticket', 'connected');
    assert.equal(t.env.COORDINATOR_SHARED_DIR, join(root, 'projects', String(store.getTicket(t.id)!.project_id), 'shared', 'project'));
    assert.equal(runner.hostEnv(store.getTicket(t.id)!, 'token').COORDINATOR_SHARED_DIR, t.env.COORDINATOR_SHARED_DIR);
  } finally {
    runner.sharedDir = () => null;
  }
  assert.ok(!('COORDINATOR_SHARED_DIR' in runner.hostEnv(store.getTicket((await turn('ticket', 'connected')).id)!, 'token')), 'none without one');
});

test("the system prompt travels as a file, so a `pkill -f` for a word in it can't match claude itself", async () => {
  // Delve #14 SIGTERMed its own claude: `pgrep -f dotnet` matched the prompt's "dotnet build" in claude's argv.
  const project = store.createProject(`P${Math.random()}`, null);
  store.setProjectInstructions(project.id, 'Build with dotnet build Delve.sln.', 'Cara');
  const t = await turn('ticket', 'connected', {}, undefined, project.id);
  assert.match(t.system, /dotnet build Delve\.sln/);
  assert.ok(!t.args.some((a: string) => a.includes('dotnet')), 'no argument carries the prompt text');
});

test('a turn whose own MCP server failed or is missing says so as an error', async () => {
  const failed = await turn('ticket', 'failed');
  assert.equal(failed.events.length, 1);
  assert.match(failed.events[0], /thread MCP server is failed/);
  assert.equal(errors.length, 1);
  const missing = await turn('coordinator', '');
  assert.match(missing.events[0], /coordinator MCP server is missing/);
  const pending = await turn('ticket', 'pending');
  assert.deepEqual(pending.events, []);
});

// The Taskmaster's MCP server against a stand-in API that records what create_ticket sends.
test('create_ticket lists properties but still starts a minion when a stale session leaves them out', async () => {
  const bodies: any[] = [];
  const api = createServer((req, res) => {
    let body = '';
    req
      .on('data', (d) => (body += d))
      .on('end', () => {
        bodies.push(JSON.parse(body || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 40, number: 12, title: 'X', status: 'new', created_by: 'Taskmaster' }));
      });
  });
  const apiPort = await tmp.serve(api);
  const mcp = tmp.spawn(process.execPath, [MCP_SERVER], {
    env: { PATH: process.env.PATH, COORDINATOR_API: `http://127.0.0.1:${apiPort}`, COORDINATOR_TOKEN: 'c.sig', COORDINATOR_PROJECT: '2', COORDINATOR_ROLE: 'coordinator', COORDINATOR_TICKET: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const replies = new Map<number, (r: any) => void>();
  createInterface({ input: mcp.stdout! }).on('line', (l) => {
    const r = JSON.parse(l);
    replies.get(r.id)?.(r);
  });
  let rid = 0;
  const rpc = (method: string, params: object): Promise<any> => {
    const id = ++rid;
    mcp.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((r) => replies.set(id, r));
  };
  try {
    const schema = (await rpc('tools/list', {})).result.tools.find((t: any) => t.name === 'create_ticket').inputSchema;
    assert.ok(schema.properties.properties);
    assert.ok(!schema.required.includes('properties'));

    const bare = (await rpc('tools/call', { name: 'create_ticket', arguments: { title: 'X', message: 'go' } })).result;
    assert.ok(!bare.isError, bare.content[0].text);
    assert.deepEqual(bodies.at(-1).properties, { type: 'other' });
    assert.match(bare.content[0].text, /type: other for now.*ticket_id 12/);

    assert.ok(!('tag' in schema.properties));

    await rpc('tools/call', { name: 'create_ticket', arguments: { title: 'X', properties: { Type: 'art' }, message: 'go' } });
    assert.deepEqual(bodies.at(-1).properties, { Type: 'art' });
  } finally {
    mcp.kill();
    api.close();
  }
});

test("a feature minion's first turn opens with the done-lines rule, moved out of every minion's prompt (#1574)", async () => {
  const feature = await turn('ticket', 'connected', {}, undefined, undefined, { type: 'feature' });
  assert.match(feature.message, /Done lines \(#1115\): on a feature, before any code/);
  assert.doesNotMatch(feature.system, /Done lines \(#1115\)/);
  assert.doesNotMatch((await turn('ticket', 'connected', {}, undefined, undefined, { type: 'bug' })).message, /Done lines/);
});

test('a scheme that ships by pull request tells its tools so (#3039)', async () => {
  for (const [ship_path, want] of [
    ['pr-minion', '1'],
    ['pr-auto', '1'],
    ['pr-person', '1'],
    ['citadel', undefined],
  ] as const) {
    const t = await turn('ticket', 'connected', {}, undefined, undefined, {}, (_id, projectId) => store.setProjectSettings(projectId, { ship_path }));
    assert.equal(t.env.COORDINATOR_PR_SHIPS, want, ship_path);
  }
});

test('only the scheme whose code this server runs hears about deploys, pending-deploy and previews', async () => {
  const repo = join(root, 'served-repo');
  mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  runner.liveHead = () => git('rev-parse', 'HEAD');
  try {
    const served = await turn('ticket', 'connected', {}, repo);
    assert.equal(served.env.COORDINATOR_DEPLOYS, '1');
    assert.match(served.system, /deployed and waiting in pending-deploy/);
    // The dev-copy line moved to .claude/rules/dev-copy.md (#1574); the kill-by-pid line stays in every prompt.
    assert.match(served.system, /Stop your processes by pid/);
    for (const other of [await turn('ticket', 'connected'), await turn('ticket', 'connected', {}, join(root, 'big-scheme', 'repo'))]) {
      assert.equal(other.env.COORDINATOR_DEPLOYS, undefined);
      assert.doesNotMatch(other.system, /deploy\.sh|pending-deploy|citadel-dev-copy/);
      assert.match(other.system, /Stop your processes by pid/);
    }
    // A Taskmaster's MCP server never offers set_thread_status or start_preview, so it needs no flag.
    assert.equal((await turn('coordinator', 'connected', {}, repo)).env.COORDINATOR_DEPLOYS, undefined);
  } finally {
    runner.liveHead = () => null;
  }
});

test("a build's preview link is Citadel's public address, not the host a page was last loaded from (#2155)", async () => {
  const repo = join(root, 'build-repo');
  mkdirSync(join(repo, 'tools'), { recursive: true });
  writeFileSync(join(repo, 'tools', 'land.sh'), '#!/bin/sh\n# --into\n');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const owns = (id: number, projectId: number) => {
    store.updateTicket(id, { build: 7 });
    store.setSetting(buildOwnerKey(projectId, 7), id);
  };
  const old = process.env.CITADEL_PUBLIC_URL;
  runner.liveHead = () => git('rev-parse', 'HEAD');
  store.setSetting('public_origin', 'https://other.example');
  try {
    delete process.env.CITADEL_PUBLIC_URL;
    assert.match((await turn('ticket', 'connected', {}, repo, undefined, {}, owns)).message, /https:\/\/citadel\.zip\/preview\/build\/7\//);
    process.env.CITADEL_PUBLIC_URL = 'https://example.test/';
    assert.match((await turn('ticket', 'connected', {}, repo, undefined, {}, owns)).message, /https:\/\/example\.test\/preview\/build\/7\//);
  } finally {
    if (old === undefined) delete process.env.CITADEL_PUBLIC_URL;
    else process.env.CITADEL_PUBLIC_URL = old;
    store.deleteSetting('public_origin');
    runner.liveHead = () => null;
  }
});

test("only the Citadel scheme's Taskmaster is offered the Citadel-wide instruction tools, and every turn's prompt carries the text", async () => {
  while (!store.getProject(GLOBAL_OWNER)) store.createProject(`P${Math.random()}`, null);
  store.setAppInstructions('Be kind everywhere.', 'Cara');
  try {
    const own = await turn('coordinator', 'connected', {}, undefined, GLOBAL_OWNER);
    assert.equal(own.env.COORDINATOR_APP_INSTRUCTIONS, '1');
    for (const other of [await turn('coordinator', 'connected'), await turn('ticket', 'connected', {}, undefined, GLOBAL_OWNER)]) {
      assert.equal(other.env.COORDINATOR_APP_INSTRUCTIONS, undefined);
      assert.match(other.system, /# Citadel-wide instructions[^]*Be kind everywhere\./);
    }
  } finally {
    store.setAppInstructions('', 'Cara');
  }
});

test("a turn whose init lists plugin or MCP server load errors says so in the chat and on the minion's note", async () => {
  const file = join(root, 'init-errors');
  writeFileSync(file, JSON.stringify({ plugin_errors: [{ plugin: 'citadel', error: 'bad manifest' }], mcp_server_errors: [{ name: 'other', error: 'spawn ENOENT' }] }));
  try {
    const t = await turn('ticket', 'connected');
    assert.equal(t.events.length, 1);
    assert.match(t.events[0], /citadel plugin: bad manifest/);
    assert.match(t.events[0], /other MCP server: spawn ENOENT/);
    assert.equal(errors.length, 1);
    assert.equal(store.getTicket(t.id)!.note, "Load errors: 2 in this turn's init", 'the note outlasts the good end of the turn that lacked them');
    rmSync(file, { force: true });
    runner.send(t.id, 'Cara', 'again');
    // Sent as the first turn ends, it waits in the queue a moment with nothing running: wait for its own result.
    const results = () => store.listEvents(t.id).filter((e) => e.kind === 'claude' && JSON.parse(e.data).type === 'result').length;
    await until('the second turn ends', () => results() === 2 && !runner.isRunning(t.id));
    assert.equal(store.getTicket(t.id)!.note, null, 'the next good turn, with its tools back, clears it');
  } finally {
    rmSync(file, { force: true });
  }
  assert.deepEqual((await turn('ticket', 'connected')).events, [], 'no errors, no note');
});

// AG-05 (#2691): a turn that starts as if in bare mode (no kit agents, tools cut to three, no auto memory) says so with its version.
test('a turn whose init looks like a bare-mode start says so in the chat and on its note, naming the Claude Code version', async () => {
  const file = join(root, 'init-errors');
  const whole = { tools: ['Bash', 'Read', 'Skill', 'Task'], agents: ['citadel:reviewer'], memory_paths: { auto: '/m' } };
  try {
    writeFileSync(file, JSON.stringify({ claude_code_version: '2.1.339', ...whole }));
    assert.deepEqual((await turn('ticket', 'connected')).events, [], "today's start is no error");
    writeFileSync(file, JSON.stringify({ claude_code_version: '2.1.340', tools: ['Bash', 'Edit', 'Read'], agents: ['general-purpose'] }));
    const t = await turn('ticket', 'connected');
    assert.equal(t.events.length, 1, 'one error a turn');
    assert.match(t.events[0], /2\.1\.340\b[^]*\bbare\b/);
    assert.match(t.events[0], /back to [^.]*2\.1\.339/);
    assert.equal(errors.length, 1, 'it reaches onTurnError');
  } finally {
    rmSync(file, { force: true });
    store.deleteSetting('claude_versions');
  }
});

test('after a bare-mode start, the next turn launches the last good Claude Code beside it, not the version the link points at', async () => {
  // Two "versions", each the fake claude under a version's name; the link points at the bad one, as the auto-updater leaves it.
  const versions = join(root, 'claude-versions');
  mkdirSync(versions, { recursive: true });
  for (const v of ['2.1.339', '2.1.340']) linkSync(fake, join(versions, v));
  const link = join(root, 'claude-link');
  symlinkSync(join(versions, '2.1.340'), link);
  const linked = new Runner(
    store,
    () => {},
    (t) => ({ COORDINATOR_API: 'http://127.0.0.1:8573', COORDINATOR_TOKEN: `token-${t.id}` }),
    link,
  );
  const run = async () => {
    const project = store.createProject(`P${Math.random()}`, null);
    const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'bypassPermissions', created_by: 'Cara', kind: 'ticket' });
    mkdirSync(join(root, `ticket-${t.id}`), { recursive: true });
    store.setTicketDir(t.id, join(root, `ticket-${t.id}`), null);
    linked.send(t.id, 'Cara', 'go');
    while (linked.isRunning(t.id)) await wait(20);
    return basename(JSON.parse(readFileSync(join(root, 'turn'), 'utf8')).bin);
  };
  writeFileSync(join(root, 'mcp-status'), 'connected');
  try {
    store.setSetting('claude_versions', { good: '2.1.339' });
    assert.equal(await run(), 'claude-link', 'nothing marked bad: the link as it is');
    store.setSetting('claude_versions', { good: '2.1.339', bad: { '2.1.340': { at: 1, missing: [] } } });
    assert.equal(await run(), '2.1.339');
  } finally {
    store.deleteSetting('claude_versions');
  }
});

// The runtime guard (#2351; Cara, 2026-11-28, "Check: both"): a turn that starts with an MCP server its launch didn't build says so, as a
// load error does: a machine it wasn't given, a person's own config, a claude.ai connector. A Taskmaster's turn too.
test("a turn that starts with an MCP server Citadel didn't give it says so in the chat and on its note", async () => {
  const file = join(root, 'init-errors');
  const started = (role: string, names: string[]) => writeFileSync(file, JSON.stringify({ mcp_servers: [role, ...names].map((name) => ({ name, status: 'connected' })) }));
  // The check reads the turn's mcp.json off the server's thread, so its error can land just after the turn ends.
  const flagged = async (id: number) => {
    for (let i = 0; i < 50 && !errors.length; i++) await wait(20);
    return store
      .listEvents(id)
      .filter((e) => e.kind === 'error')
      .map((e) => JSON.parse(e.data).text as string);
  };
  try {
    started('thread', ['guardbox', 'windows', 'claude.ai Gmail', 'plugin:devtools:chrome-devtools']);
    const t = await turn('ticket', 'connected');
    const [text, ...more] = await flagged(t.id);
    assert.deepEqual(more, [], 'one error a turn');
    for (const name of ['guardbox', 'windows', 'claude.ai Gmail']) assert.ok(text?.includes(name), `${name} is flagged: ${text}`);
    assert.ok(!text.includes('devtools'), 'a plugin server comes with its picked plugin folder');
    assert.equal(errors.length, 1, 'it reaches onTurnError, which pings like a load error');
    started('coordinator', ['claude.ai Gmail']);
    const lead = await turn('coordinator', 'connected');
    assert.ok((await flagged(lead.id))[0]?.includes('claude.ai Gmail'), "a Taskmaster's turn is checked too");
    started('thread', []);
    const clean = await turn('ticket', 'connected');
    await wait(100);
    assert.deepEqual(await flagged(clean.id), [], 'only what it was built with is no error');
  } finally {
    rmSync(file, { force: true });
  }
});
