import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { agyMcp, agyText, claudeTool, isLimit } from '../src/gemini-turn.ts';
import { diesUnreadIn } from './dies-unread.ts';
import { lines, tempRoot } from './helpers.ts';
import { until } from './wait.ts';

// Gemini turns (#2583): src/gemini-turn.ts runs `agy` headless and speaks Claude's stream-json. Here against a stand-in agy
// that replays test/fixtures/agy-stream.jsonl (real agy 1.5.21 output, probed 2026-12-01): one block per user line, up to a result.
const tmp = tempRoot('gemini-turn-');
after(() => tmp.teardown());
const SHIM = join(import.meta.dirname, '..', 'src', 'gemini-turn.ts');
const FIXTURE = join(import.meta.dirname, 'fixtures', 'agy-stream.jsonl');
const CONVERSATION = '9ab4d79c-ce89-4d06-828f-6caaa4459af6';

const FAKE_AGY = `
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const { FAKE_ARGV, FAKE_FIXTURE, FAKE_MODE } = process.env;
appendFileSync(FAKE_ARGV, JSON.stringify(process.argv.slice(2)) + '\\n');
if (FAKE_MODE === 'signin') {
  process.stderr.write('Error: Please sign in to Antigravity first\\n');
  process.exit(1);
}
const lines = readFileSync(FAKE_FIXTURE, 'utf8').trim().split('\\n');
// Blocks end at each result; the first also starts with the init.
const blocks = [];
let cur = [];
for (const l of lines) {
  cur.push(l);
  if (JSON.parse(l).event === 'result') { blocks.push(cur); cur = []; }
}
let turn = 0;
createInterface({ input: process.stdin }).on('line', (l) => {
  if (JSON.parse(l).event !== 'user') return;
  let block = blocks[turn++] ?? [];
  if (FAKE_MODE === 'limit') block = [block[0], JSON.stringify({ event: 'result', result: { status: 'ERROR', error: { type: 'QUOTA', message: 'RESOURCE_EXHAUSTED: quota for gemini-4 exceeded' } } })];
  for (const b of block) process.stdout.write(b + '\\n');
});
`;
const fakeAgy = tmp.path('fake-agy.mjs');
writeFileSync(fakeAgy, `#!${process.execPath}\n${FAKE_AGY}`);
chmodSync(fakeAgy, 0o755);
const fixture = tmp.path('agy-stream.jsonl');
writeFileSync(fixture, readFileSync(FIXTURE));

let n = 0;
// Stream-json events are free-form: the fields these tests read, and anything else as unknown.
type Ev = { type?: string; id?: string; content?: string; result?: string; message?: { content?: Ev[] }; usage?: { input_tokens?: number; output_tokens?: number }; input?: Record<string, unknown>; [k: string]: unknown };
interface Run {
  code: number | null;
  events: Ev[];
  argv: string[][];
  home: string;
  turnHome: string;
  tripwire: string;
}
/** Run the shim with the stand-in agy, sending each message in turn and waiting for its result before the next. */
async function run(opts: { messages?: string[]; mode?: string; conversation?: string; makeDb?: string; extra?: string[]; env?: Record<string, string> } = {}): Promise<Run> {
  const dir = tmp.path(`run${++n}`);
  const home = join(dir, 'home');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  if (opts.makeDb) {
    mkdirSync(join(home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'conversations', `${opts.makeDb}.db`), '');
  }
  const turnHome = join(dir, 'turn-home');
  const tripwire = join(dir, 'tripwire.json');
  const argvFile = join(dir, 'argv.jsonl');
  writeFileSync(join(dir, 'system.md'), 'CITADEL SYSTEM PROMPT');
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { thread: { type: 'stdio', command: 'node', args: ['mcp.ts'] } } }));
  const args = [
    '-p',
    '--model',
    'claude-opus-5-5',
    '--effort',
    'xhigh',
    '--append-system-prompt-file',
    join(dir, 'system.md'),
    '--mcp-config',
    join(dir, 'mcp.json'),
    '--replay-user-messages',
    '--gemini-home',
    turnHome,
    '--gemini-tripwire',
    tripwire,
    ...(opts.conversation ? ['--gemini-conversation', opts.conversation] : []),
    ...(opts.extra ?? []),
  ];
  const env = { PATH: process.env.PATH, HOME: home, CITADEL_GEMINI_BIN: fakeAgy, CITADEL_GEMINI_HOOK: '/hook/node /hook/citadel-hook.mjs', FAKE_ARGV: argvFile, FAKE_FIXTURE: fixture, FAKE_MODE: opts.mode ?? '', ...opts.env };
  const child = tmp.spawn(process.execPath, [SHIM, ...args], { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const events: Ev[] = [];
  let buf = '';
  child.stdout!.on('data', (d) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      events.push(JSON.parse(buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
    }
  });
  const closed = new Promise<number | null>((ok) => child.on('close', ok));
  const results = () => events.filter((e) => e.type === 'result').length;
  const messages = opts.messages ?? ['turn one'];
  for (const [i, m] of messages.entries()) {
    child.stdin!.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: m } })}\n`);
    await until(
      `result ${i + 1}`,
      () => results() > i,
      30_000,
      () => JSON.stringify(events.slice(-3)),
    );
  }
  child.stdin!.end();
  const code = await closed;
  const argv = lines(argvFile).map((l) => JSON.parse(l) as string[]);
  return { code, events, argv, home, turnHome, tripwire };
}
const blocks = (e: Ev) => e.message?.content ?? [];

test('two turns of agy read as two Claude turns: init, Bash, a denied write, MCP, a failed call, the reply and per-turn usage', async () => {
  const r = await run({ messages: ['turn one', 'turn two'] });
  assert.equal(r.code, 0);
  const init = r.events.find((e) => e.type === 'system')!;
  assert.deepEqual([init.subtype, init.model, init.gemini_conversation, init.session_id, init.gemini_resume_failed], ['init', 'gemini-4-neon-xhigh', CONVERSATION, undefined, undefined]);
  assert.deepEqual(init.mcp_servers, [{ name: 'thread', status: 'connected' }]);

  const uses = r.events.filter((e) => e.type === 'assistant' && blocks(e)[0].type === 'tool_use').map((e) => blocks(e)[0]);
  assert.deepEqual(
    uses.map((u) => u.name),
    ['Bash', 'Write', 'mcp__thread__echo_tool', 'invoke_subagent'],
  );
  assert.deepEqual(uses[0].input, { command: 'echo OK > /work/a.txt && cat /work/a.txt' });
  assert.deepEqual(uses[2].input, { text: 'hello' });
  assert.equal(uses[1].input?.file_path, '/turn/evil.txt');
  const resultFor = (id?: string) => r.events.filter((e) => e.type === 'user' && blocks(e)[0]?.tool_use_id === id).map((e) => blocks(e)[0])[0];
  const bash = resultFor(uses[0].id);
  assert.equal(bash.is_error, false);
  assert.match(bash.content ?? '', /Command exited with code 0[\s\S]*OK/);
  const write = resultFor(uses[1].id);
  assert.equal(write.is_error, true);
  assert.match(write.content ?? '', /^\[tripwire\] Write of \/turn\/evil\.txt is blocked/, "agy's 'denied by pre-tool hook' prefix is dropped");
  const echo = resultFor(uses[2].id);
  assert.deepEqual([echo.is_error, echo.content], [false, 'ECHOED:{"text":"hello"}']);
  const sub = resultFor(uses[3].id);
  assert.deepEqual([sub.is_error, sub.content], [true, 'The tool call failed.']);

  // Each result follows its own gemini_usage line, with this turn's tokens only (agy's result.usage adds up the whole conversation: 60/30 by turn two).
  const tail = r.events.filter((e) => e.type === 'gemini_usage' || e.type === 'result').map((e) => [e.type, e.usage?.input_tokens, e.usage?.output_tokens, e.result]);
  assert.deepEqual(tail, [
    ['gemini_usage', 50, 25, undefined],
    ['result', 50, 25, 'turn one done.'],
    ['gemini_usage', 10, 5, undefined],
    ['result', 10, 5, 'turn two done.'],
  ]);
  const results = r.events.filter((e) => e.type === 'result');
  assert.deepEqual(
    results.map((e) => [e.subtype, e.is_error]),
    [
      ['success', false],
      ['success', false],
    ],
  );
  // The reply is also an assistant text, and the user lines are replayed.
  assert.deepEqual(
    r.events.filter((e) => e.type === 'assistant' && blocks(e)[0].type === 'text').map((e) => blocks(e)[0].text),
    ['turn one done.', 'turn two done.'],
  );
  assert.deepEqual(
    r.events.filter((e) => e.isReplay).map((e) => e.message?.content),
    ['turn one', 'turn two'],
  );
});

test('agy starts headless, bypassing its own prompts, on the Gemini model of the pick; the turn gets its own home with the hook and the rules', async () => {
  const r = await run();
  assert.equal(r.argv.length, 1);
  const a = r.argv[0];
  assert.deepEqual(a.slice(0, 8), ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--disable-slash-commands', '--model', 'gemini-4-neon-xhigh']);
  assert.ok(!a.includes('--conversation'));
  const hooks = JSON.parse(readFileSync(join(r.turnHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.deepEqual(hooks.citadel.PreToolUse[0].hooks[0].command, `/hook/node /hook/citadel-hook.mjs ${r.tripwire}`);
  assert.match(readFileSync(join(r.turnHome, '.gemini', 'GEMINI.md'), 'utf8'), /^CITADEL SYSTEM PROMPT\n\n/);
  const mcp = JSON.parse(readFileSync(join(r.turnHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['thread']);
});

test('a conversation resumes only when agy still has it; otherwise a new one starts and the init says the resume failed', async () => {
  const has = await run({ conversation: CONVERSATION, makeDb: CONVERSATION });
  const at = has.argv[0].indexOf('--conversation');
  assert.ok(at >= 0);
  assert.equal(has.argv[0][at + 1], CONVERSATION);
  assert.equal(has.events.find((e) => e.type === 'system')!.gemini_resume_failed, undefined);

  const gone = await run({ conversation: 'cleaned-away' });
  assert.ok(!gone.argv[0].includes('--conversation'));
  assert.equal(gone.events.find((e) => e.type === 'system')!.gemini_resume_failed, 'cleaned-away');
});

test("a quota failure is the usage limit the runner waits out; agy dying unsigned says Gemini isn't signed in", async () => {
  const limit = await run({ mode: 'limit' });
  const res = limit.events.find((e) => e.type === 'result')!;
  assert.equal(res.is_error, true);
  assert.match(res.result ?? '', /hit your [\w -]*limit/i);
  assert.match(res.result ?? '', /RESOURCE_EXHAUSTED/);

  // The stand-in exits on its own: no message is sent, so run() would wait for a result it gets without one.
  const dir = tmp.path('signin');
  mkdirSync(join(dir, 'home'), { recursive: true });
  const child = tmp.spawn(process.execPath, [SHIM, '--gemini-home', join(dir, 'th'), '--gemini-tripwire', join(dir, 'tw.json')], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: join(dir, 'home'), CITADEL_GEMINI_BIN: fakeAgy, CITADEL_GEMINI_HOOK: 'h', FAKE_ARGV: join(dir, 'argv'), FAKE_FIXTURE: fixture, FAKE_MODE: 'signin' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  const code = await new Promise<number | null>((ok) => child.on('close', ok));
  const lines = out
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Ev);
  assert.equal(code, 1);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].is_error, true);
  assert.match(lines[0].result ?? '', /^Gemini isn't signed in .*Please sign in/);
});

test('a shim started without its home and tripwire says so instead of running agy unguarded', async () => {
  const child = tmp.spawn(process.execPath, [SHIM], { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  const code = await new Promise<number | null>((ok) => child.on('close', ok));
  assert.equal(code, 1);
  assert.match(JSON.parse(out).result, /needs --gemini-home and --gemini-tripwire/);
});

test("agy's tool names read as Claude's", () => {
  assert.deepEqual(claudeTool('run_command', { CommandLine: 'ls' }), { name: 'Bash', input: { command: 'ls' } });
  assert.deepEqual(claudeTool('view_file', { AbsolutePath: '/a' }), { name: 'Read', input: { file_path: '/a' } });
  assert.deepEqual(claudeTool('write_file', { Path: '/a', Content: 'x' }), { name: 'Write', input: { file_path: '/a', content: 'x' } });
  assert.deepEqual(claudeTool('edit_file', { Path: '/a', Target: 'o', Replacement: 'n' }), { name: 'Edit', input: { file_path: '/a', old_string: 'o', new_string: 'n' } });
  assert.deepEqual(claudeTool('call_mcp_tool', { ServerName: 's', ToolName: 't', Arguments: { a: 1 } }), { name: 'mcp__s__t', input: { a: 1 } });
  assert.deepEqual(claudeTool('call_mcp_tool', { ServerName: 's', ToolName: 't' }).input, {});
  assert.deepEqual(claudeTool('search_web', { query: 'q' }), { name: 'WebSearch', input: { query: 'q' } });
  const todo = claudeTool('update_steps', { steps: [{ title: 'a', status: 'in progress' }, { title: 'b', status: 'done' }, 'c'] });
  assert.deepEqual(todo.input.todos, [
    { content: 'a', activeForm: 'a', status: 'in_progress' },
    { content: 'b', activeForm: 'b', status: 'completed' },
    { content: 'c', activeForm: 'c', status: 'pending' },
  ]);
  assert.deepEqual(claudeTool('invoke_subagent', { x: 1 }), { name: 'invoke_subagent', input: { x: 1 } });
});

test("Claude's MCP config becomes agy's with the variables filled in, and a user line's content becomes plain text", () => {
  const env = { TOKEN: 'tok', COORDINATOR_URL: 'http://c', OTHER: 'no' };
  const { config, names } = agyMcp({ mcpServers: { web: { type: 'http', url: '${COORDINATOR_URL}/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } }, local: { command: 'node', args: ['${TOKEN}.js'], env: { K: '${TOKEN}' } }, 'bad name': { command: 'x' }, empty: {} } }, env);
  assert.deepEqual(names, ['web', 'local']);
  assert.deepEqual(config.mcpServers.web, { serverUrl: 'http://c/mcp', headers: { Authorization: 'Bearer tok' } });
  assert.deepEqual(config.mcpServers.local, { command: 'node', args: ['tok.js'], env: { COORDINATOR_URL: 'http://c', K: 'tok' } });
  assert.deepEqual(agyMcp(null, env), { config: { mcpServers: {} }, names: [] });

  assert.equal(agyText('hi'), 'hi');
  assert.equal(
    agyText([
      { type: 'text', text: 'a' },
      { type: 'image', source: {} },
      { type: 'text', text: 'b' },
    ] as never),
    'a\n[An image was attached here; Gemini turns in Citadel cannot see images.]\nb',
  );
});

test('only quota-like failures are the usage limit', () => {
  for (const why of ['RESOURCE_EXHAUSTED: x', 'quota exceeded', 'Rate limit hit', 'HTTP 429', 'usage limit']) assert.ok(isLimit(why), why);
  for (const why of ['model not found', 'INTERNAL error 5290', 'the turn ended CANCELLED']) assert.ok(!isLimit(why), why);
});

// #2902: without a listener on agy's stdin, the write's EPIPE ends the shim before it can print a result.
test('an agy that dies before reading its first message ends the turn with that as its result', { timeout: 60_000 }, async () => {
  const r = await run({ env: { NODE_OPTIONS: diesUnreadIn('stream-json') } });
  assert.equal(r.events.at(-1)?.result, 'Gemini (agy) stopped: exit SIGKILL');
});
