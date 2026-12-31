import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { answerCheck, readTurn } from '../kit/hooks/answer-check.ts';
import { check } from '../src/link-check.ts';

const root = mkdtempSync(join(tmpdir(), 'card-tools-down-'));
after(() => rmSync(root, { recursive: true, force: true }));

const REFUSED = 'ECONNREFUSED: Unable to connect. Is the computer able to access the url?';
// Claude Code's words from TWIReader #155's first turn, 2026-12-31.
const GONE = `No matching deferred tools found. Note: these configured MCP servers failed to connect, so their tools are unavailable for this session: thread (ECONNREFUSED): "${REFUSED}". Treat this as a connection failure.`;
const CARD = 'mcp__thread__ask_question';

const prompt = { type: 'user', promptId: 'p1', message: { role: 'user', content: 'go' } };
const later = { ...prompt, promptId: 'p2' };
const notice = { ...later, message: { role: 'user', content: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>' } };
let id = 0;
const use = (name: string, input: object, content: unknown, is_error = false) => {
  const tool_use_id = `t${id++}`;
  return [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: tool_use_id, name, input }] } },
    { type: 'user', promptId: 'p1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content, is_error }] } },
  ];
};
const search = (content: unknown, query = `select:mcp__thread__generate_image,${CARD}`) => use('ToolSearch', { query }, content);
const found = [{ type: 'tool_reference', tool_name: CARD }];

const BY_HAND = 'The card tool is down.\n\n**Needs from you:** press "Try again" below, or send any message.';
const PROPOSAL = '## Next steps\n\n1. Draw her front picture.';
const CHOICE = 'Done.\n\nShould I ship it?';
const WAITING = 'Still waiting on you: install git-lfs.';

/** Which of the four card demands send the turn back. */
async function sentBack(...calls: object[][]): Promise<string[]> {
  const lines = [prompt, ...calls.flat()].map((e) => JSON.stringify(e)).join('\n');
  const transcript_path = join(root, `t${id++}.jsonl`);
  writeFileSync(transcript_path, lines);
  const out: string[] = [];
  for (const [name, text] of Object.entries({ byHand: BY_HAND, proposal: PROPOSAL })) if (answerCheck({ ...readTurn(lines, calls.at(-1)?.[0] !== undefined && [later, notice].includes(calls.at(-1)![0] as typeof later) ? 'p2' : 'p1'), finalText: text }).some((h) => /without a card/.test(h))) out.push(name);
  for (const [name, text] of Object.entries({ choice: CHOICE, waiting: WAITING })) if (await check({ last_assistant_message: text, transcript_path }, { cwd: root, roots: [root] })) out.push(name);
  return out;
}
const ALL = ['byHand', 'proposal', 'choice', 'waiting'];

test('a turn that found the card tool out of reach ends on its plain message', async () => {
  assert.deepEqual(await sentBack(search(GONE)), [], 'the lookup names the failed connection');
  assert.deepEqual(await sentBack(search(GONE, 'ask_question')), [], 'a keyword lookup');
  assert.deepEqual(await sentBack(search('No matching deferred tools found')), [], 'gone from the session');
  assert.deepEqual(await sentBack(use(CARD, {}, REFUSED, true)), []);
  assert.deepEqual(await sentBack(use(CARD, {}, 'MCP server "thread" is not connected', true)), []);
  assert.deepEqual(await sentBack(use('mcp__thread__plan', {}, 'ok'), search(GONE)), [], 'dropped mid-turn');
  assert.deepEqual(await sentBack(search(GONE), [notice]), [], "a background job's finish notice since");
});

test('a choices page linked while the card tool is out of reach passes', async () => {
  const page = join(root, 'pick.html');
  writeFileSync(page, '<title>T</title><script src="mockkit.js"></script><script>mock.boards([]);</script>');
  const refs = join(root, 'refs.json');
  writeFileSync(refs, JSON.stringify({ scheme: 'Citadel', self: 1, minions: {}, others: [], cards: [], settled: [] }));
  const run = (...calls: object[][]) => {
    const transcript_path = join(root, `t${id++}.jsonl`);
    writeFileSync(transcript_path, [prompt, ...calls.flat()].map((e) => JSON.stringify(e)).join('\n'));
    return check({ last_assistant_message: `[Pick](${page})`, transcript_path }, { cwd: root, roots: [root], refs });
  };
  assert.match((await run())?.reason ?? '', /no card in the chat opens them/);
  assert.equal(await run(search(GONE)), null);
});

test('a turn whose card tool works, or that never tried one, is still sent back', async () => {
  assert.deepEqual(await sentBack(), ALL, 'never tried');
  assert.deepEqual(await sentBack(search(found)), ALL, 'found, not used');
  assert.deepEqual(await sentBack(use('mcp__thread__generate_image', {}, REFUSED, true)), ALL, 'another tool failed, no card tried');
  assert.deepEqual(await sentBack(search(GONE, 'select:mcp__thread__generate_image')), ALL, 'looked for another tool');
  assert.deepEqual(await sentBack(search('No matching deferred tools found', 'ask_question')), ALL, 'a keyword that matched nothing');
  assert.deepEqual(await sentBack(search(GONE), search(found)), ALL, 'back since');
  assert.deepEqual(await sentBack(search(GONE), use('mcp__thread__plan', {}, 'ok')), ALL, 'another Citadel tool answered since');
  assert.deepEqual(await sentBack(search(GONE), [later]), ALL, 'an earlier turn');
  assert.deepEqual(await sentBack(use(CARD, {}, 'ok'), [notice]), ALL, 'a card before a notice counts as it did');
  assert.deepEqual(await sentBack(use('mcp__thread__plan', {}, 'ok'), search('No matching deferred tools found', 'select:mcp__thread__propose_card')), ALL, 'a wrong name while the tools work');
});

for (const dir of ['kit/hooks', 'src'])
  test(`a card refused for its content reached Citadel (${dir})`, async () => {
    const { cardToolsDown } = await import(`../${dir}/card-tools-down.ts`);
    assert.equal(cardToolsDown(use(CARD, {}, REFUSED, true)), true);
    assert.equal(cardToolsDown(use(CARD, {}, 'Refused: a card like this one is already open', true)), false);
    assert.equal(cardToolsDown(use(CARD, {}, `Option 2 needs why_not: "${REFUSED}"`, true)), false, 'a refusal quoting the error');
    assert.equal(cardToolsDown(use(CARD, {}, 'Error: fetch failed', true)), true);
    const wrong = use('mcp__coordinator__ask_question', {}, '<tool_use_error>Error: No such tool available: mcp__coordinator__ask_question</tool_use_error>', true);
    assert.equal(cardToolsDown(wrong), true, 'gone from the session');
    assert.equal(cardToolsDown([...use('mcp__thread__plan', {}, 'ok'), ...wrong]), false, 'a wrong name while the tools work');
    assert.equal(cardToolsDown([...use(CARD, {}, REFUSED, true), ...use(CARD, {}, 'Refused: a wrong option', true)]), false);
  });

test('the two copies are the same', () => {
  const read = (p: string) => readFileSync(new URL(`../${p}/card-tools-down.ts`, import.meta.url), 'utf8');
  assert.equal(read('src'), read('kit/hooks'));
});
