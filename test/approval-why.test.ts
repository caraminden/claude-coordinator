// #3058: an approval card says what its call does and why. Cara, 2026-12-28, over a card that read "Write": "This should
// describe what the agent is wanting to do", and "I mean I guess it is writing a file, but why?".
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { approvalSays, field } from '../public/approval-words.js';
import { askWhy } from '../public/threadstate.js';
import { Approvals } from '../src/approvals.ts';
import { cardLabel } from '../src/card-label.ts';
import { newCalls, noteCalls, type Said, saidBefore } from '../src/card-wait.ts';
import type { ClaudeEvent } from '../src/claude-events.ts';
import type { TripwireConfig } from '../src/tripwire-base.ts';
import { bootServer, fakeClaude, mintedAgentToken, tempRoot, testPins, until } from './helpers.ts';
import { agentEnv, mcpAgent } from './mcp-agent.ts';

testPins();
const tmp = tempRoot('approval-why-');
after(() => tmp.teardown());

const NOTE = '/home/x/.claude/projects/-home-x-claude-coordinator-projects-3-repo/memory/review-kit-paste-text.md';

test("a card's sentence says what the call does, not its tool's name", () => {
  const says = (tool: string, input: Record<string, unknown>, project?: number) => approvalSays({ tool, input }, project);
  assert.equal(says('Write', { file_path: NOTE, content: 'x' }, 3), "Save a note for this scheme's minions: review-kit-paste-text");
  assert.equal(says('Write', { file_path: NOTE, content: 'x' }, 4), "Save a note for another scheme's minions: review-kit-paste-text");
  assert.equal(says('Edit', { file_path: NOTE.replace('-repo/', '-coordinator/').replace('review-kit-paste-text', 'MEMORY') }, 3), "Change the index of the notes for this scheme's Taskmaster");
  assert.equal(says('Edit', { file_path: NOTE.replace('memory/review-kit-paste-text', 'memory/taskmaster/MEMORY') }, 3), "Change the index of the notes for this scheme's Taskmaster");
  assert.equal(says('Edit', { file_path: '/srv/app/notes.md' }), 'Change part of the file notes.md');
  assert.equal(says('Bash', { command: 'ls', description: 'List the files.' }), 'List the files');
  assert.equal(says('Bash', { command: 'ls' }), 'Run a command');
  assert.equal(says('mcp__github__create_issue', { title: 'Login fails' }), 'Use GitHub: create issue, “Login fails”');
  assert.equal(says('mcp__thread__create_ticket', {}), 'Use Citadel: create ticket');
});

test("a tripwire card says so in Needs you and in card links too, not the agent's reason as the action", () => {
  const card = { tool: 'Bash', input: { command: 'rm -rf x', description: "Delete the DB copies Cara OK'd in #54" }, tripwire: { reason: 'It deletes files.' } };
  assert.equal(cardLabel('approval', card), 'Run a command the tripwire stopped');
  assert.match(askWhy({ at: 0, kind: 'approval', card }, undefined), /^It wants to: Run a command the tripwire stopped\. /);
});

test('a call too long for its card still reads as text, up to where it was cut', () => {
  const whole = JSON.stringify({ file_path: '/srv/a.md', content: 'one\n"file_path":"/etc/fake"\ttwo\\' + 'é\n'.repeat(12_000) });
  for (const end of [40, 41, 42, 43, 44, 20_000]) {
    const input = { truncated: whole.slice(0, end) };
    assert.deepEqual(field(input, 'file_path'), { text: '/srv/a.md', cut: false });
    const content = field(input, 'content');
    assert.ok(content?.cut && JSON.parse(whole).content.startsWith(content.text), `cut at ${end}`);
  }
  assert.equal(field({ truncated: '{"file_pa' }, 'file_path'), null);
});

const say = (id: string | undefined, ...content: object[]) => ({ type: 'assistant', message: { id, content } }) as ClaudeEvent;
const words = (text: string) => ({ type: 'text', text });
const use = (id: string) => ({ type: 'tool_use', id, name: 'Write', input: {} });
const result = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } }) as ClaudeEvent;

test("only words in the call's own message count, never an earlier one's", async () => {
  for (const ids of [true, false]) {
    const calls = newCalls();
    const m = (n: number) => (ids ? `msg_${n}` : undefined);
    // Cara's card: its Taskmaster had last written this about another call.
    for (const ev of [say(m(1), words('The redirect failed. Trying again.')), say(m(1), use('a')), result('a'), say(m(2), use('b'))]) noteCalls(calls, ev);
    assert.equal(await saidBefore(() => calls, 'b'), null, `message ids: ${ids}`);
    for (const ev of [result('b'), say(m(3), words('Saving it for later minions.')), say(m(3), use('c')), say(m(3), use('d'))]) noteCalls(calls, ev);
    assert.deepEqual(await saidBefore(() => calls, 'c'), { text: 'Saving it for later minions.', direct: true });
    assert.deepEqual(await saidBefore(() => calls, 'd'), { text: 'Saving it for later minions.', direct: false });
    for (const ev of [say(m(3), words('And the index with it.')), say(m(3), use('e'))]) noteCalls(calls, ev);
    assert.deepEqual(await saidBefore(() => calls, 'e'), { text: 'And the index with it.', direct: true });
  }
});

test("a Grunt's call is known to be one, with no words of the turn's, and a call its stream shows late is waited for", async () => {
  const calls = newCalls();
  noteCalls(calls, say('msg_1', words('Words of the turn itself.')));
  noteCalls(calls, { ...say('msg_2', use('g')), parent_tool_use_id: 'agent' });
  assert.equal(await saidBefore(() => calls, 'g'), false);
  const late = saidBefore(() => calls, 'late');
  setTimeout(() => noteCalls(calls, say('msg_1', use('late'))), 60);
  assert.deepEqual(await late, { text: 'Words of the turn itself.', direct: true });
  assert.equal(await saidBefore(() => calls, 'never', 50), undefined);
});

/** Ask for a call in a scheme with approval rules: the card's why, or 'sent back'. */
function asker() {
  const posted: { why?: string | null | false }[] = [];
  const cards = new Approvals((_t, kind, data) => kind === 'approval' && posted.push(data as { why?: string | null | false }));
  const ask = (tool: string, input: object, said?: Said | null | false) => {
    const r = cards.ask(7, tool, input, '/w', {} as TripwireConfig, true, undefined, null, null, 'toolu', { verdict: null }, undefined, said);
    if ('id' in r) return posted.at(-1)!.why;
    assert.match(r.refused, /exactly this call again/);
    return 'sent back';
  };
  return { cards, ask };
}
const direct = (text: string) => ({ text, direct: true });
const WHY = 'Later minions need this to run the review.';

test('a call with no reason goes back once; made again it gets its card, saying so when there is still none', () => {
  const { cards, ask } = asker();
  assert.equal(ask('Write', { file_path: 'a' }, direct(WHY)), WHY);
  assert.equal(ask('Write', { file_path: 'b', content: 'x' }, null), 'sent back');
  assert.equal(ask('Write', { content: 'x', file_path: 'b' }, null), null, 'no second time back');
  assert.equal(ask('Write', { file_path: 'c' }, direct('Trying again.')), 'sent back', 'too short to say anything');
  assert.equal(ask('Write', { file_path: 'c' }, direct(WHY)), WHY);
  // Two calls under one sentence: it may be about the first alone, so the second is asked, and then keeps it.
  assert.equal(ask('Write', { file_path: 'd' }, { text: WHY, direct: false }), 'sent back');
  assert.equal(ask('Write', { file_path: 'd' }, { text: WHY, direct: false }), WHY);
  // One that changes its call each time instead of answering gets a card in the end.
  const looped = Array.from({ length: 7 }, (_, i) => ask('Write', { file_path: `e${i}` }, null));
  assert.deepEqual(looped, [...Array(5).fill('sent back'), '', ''], 'never asked, so not said to have given none');
  assert.equal(ask('Write', { file_path: 'e4' }, direct('Saving it.')), 'Saving it.', 'a short answer is still its answer');
  cards.endTurn(7, 'over');
  assert.equal(ask('Write', { file_path: 'e0' }, null), 'sent back', 'a new turn owes nothing');
});

test('Bash keeps its description and is never sent back with one; a call the stream never showed says nothing on why', () => {
  const { ask } = asker();
  assert.equal(ask('Bash', { command: 'ls', description: 'List them' }, null), undefined);
  assert.equal(ask('Bash', { command: 'ls', description: 'List them' }, direct(WHY)), WHY);
  assert.equal(ask('Bash', { command: 'ls' }, null), 'sent back');
  assert.equal(ask('Write', { file_path: 'a' }), undefined);
  assert.equal(ask('Write', { file_path: 'a' }, false), false, "a Grunt's is not sent back for words nobody can read");
  // Only Bash's description is about the call: another tool's can be its content.
  assert.equal(ask('mcp__github__create_label', { description: 'Things to fix' }, null), 'sent back');
});

test('a long message gives its last paragraph, and a token in it is hidden', () => {
  const { ask } = asker();
  assert.equal(ask('Write', { file_path: 'a' }, direct(`${'Long report. '.repeat(80)}\n\n${WHY}`)), WHY);
  const token = `ghp_${'a1B2'.repeat(9)}`;
  assert.ok(!String(ask('Write', { file_path: 'b' }, direct(`Saving the token ${token} for later.`))).includes(token));
});

for (const kind of ['coordinator', 'thread'] as const) {
  test(`through the server, a ${kind === 'thread' ? "minion's" : "Taskmaster's"} Write is sent back once, then its card has the sentence it wrote`, async () => {
    const line = (id: string, ...content: object[]) => JSON.stringify({ type: 'assistant', message: { id, role: 'assistant', content } });
    const lines = [line('m1', use('toolu_1')), line('m2', words(WHY)), line('m2', use('toolu_2'))];
    // Its release file never comes, so the turn stays on.
    const claude = fakeClaude(tmp.dir, { says: lines, release: tmp.path('never'), name: `claude-${kind}` });
    const home = tmp.path(`srv-${kind}`);
    const srv = await bootServer({ root: home, env: { CLAUDE_BIN: claude, NODE_NO_WARNINGS: '1', HOME: home } });
    try {
      const project = (await srv.call('/api/projects', { name: 'Peek' })).data;
      let id = (await srv.call(`/api/projects/${project.id}`)).data.coordinator.id;
      if (kind === 'coordinator') await srv.call(`/api/tickets/${id}/messages`, { text: 'save it' });
      else {
        await srv.call(`/api/projects/${project.id}`, { approval_rules: 'Write' }, 'PATCH');
        const made = (await srv.call(`/api/projects/${project.id}/tickets`, { message: 'save it' })).data;
        id = (made.ticket ?? made).id;
      }
      const events = async () => (await srv.call(`/api/tickets/${id}/events?after=0`)).data as { kind: string; data: string }[];
      await until('the turn to speak', async () => (await events()).some((e) => e.data.includes('toolu_2')));
      const agent = mcpAgent(agentEnv(srv.base, await mintedAgentToken(srv.data, id), { id, project_id: project.id }, kind, { COORDINATOR_APPROVALS: '1' }), tmp.track);
      const input = { file_path: NOTE, content: 'Paste the text.' };
      const ask = (tool_use_id: string) => agent.call('tools/call', { name: 'approve', arguments: { tool_name: 'Write', input, tool_use_id } }).then((r) => JSON.parse(r.content[0].text));
      const first = await ask('toolu_1');
      assert.equal(first.behavior, 'deny');
      assert.match(first.message, /nobody was asked yet/);
      const second = ask('toolu_2');
      await until('the card', async () => (await events()).some((e) => e.kind === 'approval'));
      const cards = (await events()).filter((e) => e.kind === 'approval').map((e) => JSON.parse(e.data));
      assert.deepEqual(
        cards.map((c) => [c.tool, c.why, c.input]),
        [['Write', WHY, input]],
      );
      assert.equal((await srv.call(`/api/tickets/${id}/approve`, { approvalId: cards[0].id, allow: true })).status, 200);
      assert.deepEqual(await second, { behavior: 'allow', updatedInput: input });
    } finally {
      await srv.stop();
    }
  });
}
