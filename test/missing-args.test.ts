import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Auth } from '../src/auth.ts';
import { Store } from '../src/db.ts';
import { bootServer, PASSWORD, SECRET, tempRoot, type Booted } from './helpers.ts';
import { agentEnv, type McpTool, mcpOnce } from './mcp-agent.ts';

// #167: a missing or misnamed argument to a set_* / update_* tool must be refused with nothing
// changed. It used to clear the scheme instructions.
const tmp = tempRoot('missing-args-');
const root = tmp.dir;
const data = join(root, 'data');
mkdirSync(data, { recursive: true });

const store = new Store(join(data, 'coordinator.db'));
store.createProject('Delve', null);
const Citadel = store.createProject('Citadel', null); // the second scheme is the global one
const TM = store.createTicket({ project_id: Citadel.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara' });
// On a turn an admin asked for, so set_app_instructions gets past #255's check to its own.
store.updateTicket(TM.id, { person_id: store.createUser({ name: 'Cara', login: 'cara', admin: true }).id });
const Minion = store.createTicket({ project_id: Citadel.id, kind: 'ticket', title: 'Some work', permission_mode: 'default', created_by: 'Cara' });
store.setProjectInstructions(Citadel.id, 'Scheme rule.', 'Cara');
store.setAppInstructions('App rule.', 'Cara');

const tokens = new Auth(PASSWORD, SECRET);
let srv: Booted;
before(async () => {
  srv = await bootServer({ root });
});
after(async () => {
  await srv?.stop(); // ends the server and its turns before the folder goes (#218)
  await tmp.teardown();
});

async function tool(ticket: { id: number }, role: 'coordinator' | 'thread', name: string, args: object, env: Record<string, string> = {}): Promise<{ isError?: boolean; text: string }> {
  const r = await mcpOnce(agentEnv(srv.base, tokens.agentToken(ticket.id), { id: ticket.id, project_id: Citadel.id }, role, { COORDINATOR_APP_INSTRUCTIONS: '1', ...env }), 'tools/call', { name, arguments: args }, tmp.track);
  return { isError: r.isError, text: r.content[0].text };
}

const refused = (r: { isError?: boolean; text: string }, re: RegExp) => {
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, re);
};

test('instruction tools refuse a missing, misnamed or non-string argument and change nothing', async () => {
  for (const [name, read] of [
    ['set_project_instructions', () => store.getProject(Citadel.id)!.instructions],
    ['set_app_instructions', () => store.appInstructions().text],
  ] as const) {
    const before = read();
    for (const args of [{}, { text: 'Oops.' }, { instructions: null }, { instructions: 5 }, { instructions: ['a'] }]) {
      refused(await tool(TM, 'coordinator', name, args), /instructions is required/);
      assert.equal(read(), before, `${name} ${JSON.stringify(args)} changed it`);
    }
  }
});

test('an explicit empty string still clears', async () => {
  const r = await tool(TM, 'coordinator', 'set_project_instructions', { instructions: '' });
  assert.ok(!r.isError, r.text);
  assert.equal(store.getProject(Citadel.id)!.instructions, '');
  assert.ok(!(await tool(TM, 'coordinator', 'set_app_instructions', { instructions: '' })).isError);
  assert.equal(store.appInstructions().text, '');
});

test('set_project_settings refuses nothing-to-set and a null list', async () => {
  refused(await tool(TM, 'coordinator', 'set_project_settings', {}), /Pass approval_rules/);
  const rules = store.getProject(Citadel.id)!.approval_rules;
  assert.equal((await tool(TM, 'coordinator', 'set_project_settings', { approval_rules: null })).isError, true);
  assert.equal(store.getProject(Citadel.id)!.approval_rules, rules);
});

test('set_project_settings takes name and repo_url for its own scheme, and refuses a taken name', async () => {
  const r = await tool(TM, 'coordinator', 'set_project_settings', { name: 'Delve' });
  refused(r, /already a scheme called "Delve"/);
  assert.equal(store.getProject(Citadel.id)!.name, 'Citadel');
  const ok = await tool(TM, 'coordinator', 'set_project_settings', { repo_url: 'https://github.com/me/cit' });
  assert.ok(!ok.isError, ok.text);
  assert.match(ok.text, /clon/);
  refused(await tool(TM, 'coordinator', 'set_project_settings', { repo_url: 'https://github.com/me/other' }), /replace_repo/);
  assert.equal(store.getProject(Citadel.id)!.repo_url, 'https://github.com/me/cit');
  const renamed = await tool(TM, 'coordinator', 'set_project_settings', { name: 'Citadel 2' });
  assert.ok(!renamed.isError, renamed.text);
  assert.equal(store.getProject(Citadel.id)!.name, 'Citadel 2');
  assert.equal((await tool(TM, 'coordinator', 'set_project_settings', { name: 'Citadel' })).isError, undefined);
});

test('a Taskmaster of another scheme cannot rename or re-point this one', async () => {
  const other = store.createTicket({ project_id: store.listProjects().find((p) => p.name === 'Delve')!.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara' });
  const r = await tool(other, 'coordinator', 'set_project_settings', { name: 'Hijacked' }, { COORDINATOR_PROJECT: String(Citadel.id) });
  assert.equal(r.isError, true, r.text);
  assert.equal(store.getProject(Citadel.id)!.name, 'Citadel');
});

test('set_properties refuses a missing or empty properties', async () => {
  for (const args of [{ ticket_id: Minion.number }, { ticket_id: Minion.number, properties: {} }, { ticket_id: Minion.number, properties: null }]) {
    refused(await tool(TM, 'coordinator', 'set_properties', args), /properties is required/);
  }
  const mine = await tool(Minion, 'thread', 'set_properties', {});
  refused(mine, /properties is required/);
});

test('a minion that sets its own type to feature reads the done-lines rule in the reply; other sets do not (#1574)', async () => {
  const own = store.createTicket({ project_id: Citadel.id, kind: 'ticket', title: 'Feature work', permission_mode: 'default', created_by: 'Cara' });
  const bug = await tool(own, 'thread', 'set_properties', { properties: { type: 'bug' } });
  assert.ok(!bug.isError, bug.text);
  assert.doesNotMatch(bug.text, /Done lines/);
  const feature = await tool(own, 'thread', 'set_properties', { properties: { type: 'feature' } });
  assert.ok(!feature.isError, feature.text);
  assert.match(feature.text, /Done lines \(#1115\): on a feature, before any code/);
  // The Taskmaster setting it hears nothing: the minion's first turn carries the rule instead.
  const tm = await tool(TM, 'coordinator', 'set_properties', { ticket_id: own.number, properties: { type: 'feature' } });
  assert.doesNotMatch(tm.text, /Done lines/);
});

test('update_ticket, set_thread_status and update_schedule refuse when given nothing to change', async () => {
  const title = store.getTicket(Minion.id)!.title;
  refused(await tool(TM, 'coordinator', 'update_ticket', { ticket_id: Minion.number }), /at least one of/);
  refused(await tool(TM, 'coordinator', 'update_ticket', { ticket_id: Minion.number, titel: 'Typo' }), /at least one of/);
  refused(await tool(Minion, 'thread', 'set_thread_status', { titel: 'Typo' }), /at least one of/);
  refused(await tool(TM, 'coordinator', 'update_schedule', { schedule_id: 1 }), /at least one of/);
  assert.equal(store.getTicket(Minion.id)!.title, title);
});

test('explicit empties still go through: replies [], note null', async () => {
  assert.ok(!(await tool(Minion, 'thread', 'set_thread_status', { replies: [] })).isError);
  assert.ok(!(await tool(TM, 'coordinator', 'update_ticket', { ticket_id: Minion.number, note: null })).isError);
});

// #481: the wrong arguments models send most often are accepted, and every limit is in the schema.
type Schema = { maxLength: number; items: Schema; properties: Record<string, Schema> };
type ToolDef = McpTool & { inputSchema: Schema };
async function listTools(role: 'coordinator' | 'thread', ticket: { id: number }): Promise<ToolDef[]> {
  return (await mcpOnce(agentEnv(srv.base, tokens.agentToken(ticket.id), { id: ticket.id, project_id: Citadel.id }, role, { COORDINATOR_DEPLOYS: '1', COORDINATOR_APP_INSTRUCTIONS: '1' }), 'tools/list', undefined, tmp.track)).tools as ToolDef[];
}

const saw = (ticketId: number, text: string) => store.listEvents(ticketId).some((e) => e.data.includes(text));

test('"Message is required": message is accepted for text on the message tools', async () => {
  const sent = await tool(TM, 'coordinator', 'message_ticket', { ticket_id: Minion.number, message: 'Alias from the Taskmaster.' });
  assert.ok(!sent.isError, sent.text);
  assert.ok(saw(Minion.id, 'Alias from the Taskmaster.'));
  const up = await tool(Minion, 'thread', 'message_coordinator', { need: 'ask', message: 'Alias from the minion.' });
  assert.ok(!up.isError, up.text);
  assert.ok(saw(TM.id, 'Alias from the minion.'));
  // message_taskmaster gets past the text check to the scheme lookup.
  const across = await tool(TM, 'coordinator', 'message_taskmaster', { scheme: 'No such scheme', need: 'ask', saw: 'Hi.', checked: 'my logs', wanted: 'x', by: 'today' });
  assert.doesNotMatch(across.text, /Message is required/);
  refused(await tool(Minion, 'thread', 'message_coordinator', {}), /Message is required/);
});

test('state enum error: the string "null" is read as null', async () => {
  store.updateTicket(Minion.id, { state: 'parked', note: 'old note' });
  const r = await tool(Minion, 'thread', 'set_thread_status', { state: 'null', note: 'null' });
  assert.ok(!r.isError, r.text);
  const t = store.getTicket(Minion.id)!;
  assert.equal(t.state, null);
  assert.equal(t.note, null);
  refused(await tool(Minion, 'thread', 'set_thread_status', { state: 'done' }), /State must be one of/);
  // Only where null is allowed: a message that says "null" is still that text.
  assert.ok(!(await tool(Minion, 'thread', 'message_coordinator', { text: 'null', need: 'ask' })).isError);
});

test('"is too long": the limit is in the schema, and the error names it', async () => {
  const thread = await listTools('thread', Minion);
  const status = thread.find((t) => t.name === 'set_thread_status')!.inputSchema.properties;
  assert.equal(status.note.maxLength, 60);
  assert.equal(status.title.maxLength, 120);
  assert.equal(status.replies.items.maxLength, 40);
  const option = thread.find((t) => t.name === 'ask_question')!.inputSchema.properties.questions.items.properties.options.items.properties;
  assert.equal(option.description.maxLength, 300);
  assert.equal(option.label.maxLength, 80);
  // Every string the server caps carries its cap: none of these tools' text arguments is left without one.
  const coord = await listTools('coordinator', TM);
  for (const [list, name, field] of [
    [coord, 'message_ticket', 'text'],
    [coord, 'message_taskmaster', 'text'],
    [coord, 'create_ticket', 'message'],
    [thread, 'message_coordinator', 'text'],
    [thread, 'propose_plan', 'summary'],
    [thread, 'propose_plan', 'plan'],
    [thread, 'strike_text', 'text'],
    [thread, 'strike_text', 'reason'],
    [coord, 'set_project_instructions', 'instructions'],
  ] as const) {
    const p = list.find((t) => t.name === name)!.inputSchema.properties[field];
    assert.ok(p.maxLength > 0, `${name}.${field} has no maxLength`);
  }
  refused(await tool(Minion, 'thread', 'set_thread_status', { note: 'x'.repeat(61) }), /Note is too long: 61 characters, at most 60/);
});

test('"needs a recommended option": a recommendation written into the label or description counts', async () => {
  const card = (options: object[]) => tool(Minion, 'thread', 'ask_question', { questions: [{ question: 'Which?', options }], not_duplicate: true }); // the same question each time on purpose (#1508's twin check)
  for (const options of [
    [
      { label: 'Stitched (rec.)', description: 'Free.', why_not: 'Slower' },
      { label: 'Written', description: 'Costs.', why_not: 'Slower' },
    ],
    [
      { label: 'Exe', description: 'Recommended. Built here.', why_not: 'Slower' },
      { label: 'CI', description: 'Slower.', why_not: 'Slower' },
    ],
    [
      { label: 'Exe', recommended: 'true' },
      { label: 'CI', why_not: 'Slower' },
    ],
  ]) {
    const r = await card(options);
    assert.ok(!r.isError, `${JSON.stringify(options)}: ${r.text}`);
  }
  const q = JSON.parse(
    store
      .listEvents(Minion.id)
      .filter((e) => e.kind === 'question')
      .at(-2)!.data,
  );
  assert.deepEqual(q.questions[0].options[0], { label: 'Exe', description: 'Built here.', recommended: true });
  // An explicit flag wins over the words; with neither, it is still refused.
  refused(
    await card([
      { label: 'A', why_not: 'Slower' },
      { label: 'B', description: 'Recommended for big ones', why_not: 'Slower' },
    ]),
    /needs a recommended option/,
  );
});

test('a brief naming a shared file that does not exist yet is refused; one asking for it to be written passes', async () => {
  const shared = join(root, 'shared', 'project');
  mkdirSync(join(shared, 'handoffs'), { recursive: true });
  writeFileSync(join(shared, 'handoffs', 'there.md'), '# Here\n');
  const env = { COORDINATOR_SHARED_DIR: shared };
  const missing = join(shared, 'handoffs', 'not-yet.md');
  const count = () => store.listTickets(Citadel.id).length;
  const before = count();
  const r = await tool(TM, 'coordinator', 'create_ticket', { title: 'Brief', properties: { type: 'chore' }, model: 'claude-sonnet-5-5', effort: 'medium', message: `Read ${missing} first; it is your whole brief.` }, env);
  refused(r, new RegExp(`${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} does not exist yet\\. Start this minion once it is written, or drop the path`));
  assert.equal(count(), before, 'no minion was made');
  refused(await tool(TM, 'coordinator', 'message_ticket', { ticket_id: Minion.number, text: `See \`${missing}\`.` }, env), /does not exist yet\. Send this once it is written/);
  // Present, or asked for: it goes through.
  const ok = await tool(TM, 'coordinator', 'create_ticket', { title: 'Brief two', properties: { type: 'chore' }, model: 'claude-sonnet-5-5', effort: 'medium', message: `Read ${join(shared, 'handoffs', 'there.md')}. When done, write your report to ${missing}.` }, env);
  assert.ok(!ok.isError, ok.text);
  assert.ok(!(await tool(TM, 'coordinator', 'message_ticket', { ticket_id: Minion.number, text: `Create ${missing} with the plan.` }, env)).isError);
});

test('a chained brief naming shared files that are not there is created, with a warning for each', async () => {
  const shared = join(root, 'shared', 'chained');
  mkdirSync(join(shared, 'handoffs'), { recursive: true });
  const there = join(shared, 'handoffs', 'there.md');
  writeFileSync(there, '# Here\n');
  const gone = join(shared, 'handoffs', 'burn-down-2.md');
  const fenced = join(shared, 'handoffs', 'fenced.md');
  const report = join(shared, 'reports', 'out.md');
  const message = `Read the rules: ${gone}. Then ${there}, and ${gone} again.\n\n\`\`\`bash\ncat ${fenced}\n\`\`\`\n\nWrite your report to ${report}.`;
  const r = await tool(TM, 'coordinator', 'create_ticket', { title: 'Chained brief', properties: { type: 'chore' }, model: 'claude-sonnet-5-5', effort: 'medium', start_after: Minion.number, message }, { COORDINATOR_SHARED_DIR: shared });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /^Created #\d+/);
  assert.deepEqual(
    [...r.text.matchAll(/^Warning: the brief names (\S+), which does not exist/gm)].map((m) => m[1]),
    [gone, fenced],
  );
});
