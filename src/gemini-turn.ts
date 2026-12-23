// A Gemini turn that looks like a `claude -p` turn (#2583, ADR 0049), as src/codex-turn.ts is for Codex. The runner
// starts this in place of claude, with the same arguments plus a few --gemini-* ones, and reads the same stream-json
// back: it runs the real Antigravity CLI (`agy`) in the person's container on their own Google login, and maps its
// stream-json events onto Claude Code's. Citadel never reads the login: agy does, from the person's ~/.gemini.
//
// Each turn gets a HOME of its own (--gemini-home): its .gemini/config holds the turn's hooks.json (the tripwire,
// deploy/claude-container/gemini/citadel-hook.mjs) and mcp_config.json (Claude's --mcp-config, rewritten: agy expands no
// ${VAR}), its .gemini/GEMINI.md the system prompt, and everything else links to the person's real HOME, so the login,
// conversations and settings are theirs.
//
// Claude flags it reads: --model, --effort, --append-system-prompt-file, --mcp-config, --include-partial-messages,
// --replay-user-messages. Its own: --gemini-home <dir>, --gemini-tripwire <file> (the hook's config),
// --gemini-conversation <id> (resume it), --gemini-handover <file> (a log to start a new conversation with),
// --gemini-log <file> (where this turn's parts go, for the way back), --gemini-mode contraption (an app's turn, #2588:
// its rules say only the app's tools; the tripwire file's mode is what enforces it).
//
// Out, besides Claude's events: the init line carries `gemini_conversation` (no session_id: the Claude session stays
// the minion's). Stopping it (SIGTERM) stops agy. 30 minutes with no word from agy ends it with an error.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callLine, isTurnNote } from './codex.ts';
import { parseArgs, QUIET_MS } from './codex-turn.ts';
import { geminiAppNote, geminiModelFor, geminiNote, toGeminiPreamble } from './gemini.ts';
import { jsonLines } from './json-lines.ts';
import type { ClaudeEvent, ClaudeMessage } from './claude-events.ts';

/** The hook command every Gemini turn runs before each tool call: the image's node and the hook it mounts. */
export const HOOK = '/usr/local/bin/node /etc/gemini/citadel-hook.mjs';

interface McpServer {
  type?: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** agy's stream-json out (1.5.21): init, then step_update per step, then result per turn. */
interface AgyEvent {
  event?: string;
  conversation_id?: string;
  step_update?: {
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    usage?: AgyUsage;
    tool_info?: { name?: string; parameters?: Record<string, unknown>; output?: unknown; error?: { type?: string; message?: string } | null };
  };
  result?: { conversation_id?: string; status?: string; response?: string; error?: unknown; usage?: AgyUsage };
}
interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
}

const expand = (s: string, env: Record<string, string | undefined>) => s.replace(/\$\{(\w+)\}/g, (_, k) => env[k] ?? '');

/** Claude's --mcp-config as agy's mcp_config.json: HTTP servers by serverUrl, stdio ones with the turn's Citadel variables; ${VAR} filled in here. */
export function agyMcp(mcp: { mcpServers?: Record<string, McpServer> } | null | undefined, env: Record<string, string | undefined>): { config: { mcpServers: Record<string, object> }; names: string[] } {
  const mcpServers: Record<string, object> = {};
  const citadel = Object.fromEntries(Object.entries(env).filter(([k, v]) => /^(COORDINATOR_|CITADEL_|MCP_TOOL_TIMEOUT$)/.test(k) && v !== undefined)) as Record<string, string>;
  for (const [name, s] of Object.entries(mcp?.mcpServers ?? {})) {
    if (!/^[\w-]+$/.test(name)) continue;
    if (s.type === 'http' || s.url) mcpServers[name] = { serverUrl: expand(String(s.url), env), headers: Object.fromEntries(Object.entries(s.headers ?? {}).map(([h, v]) => [h, expand(String(v), env)])) };
    else if (s.command) mcpServers[name] = { command: expand(s.command, env), args: (s.args ?? []).map((a) => expand(String(a), env)), env: { ...citadel, ...Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, expand(String(v), env)])) } };
    else continue;
  }
  return { config: { mcpServers }, names: Object.keys(mcpServers) };
}

/**
 * The turn's own HOME: links to every entry of the person's real one but .gemini, whose entries link too but config
 * and GEMINI.md, whose config links every entry but hooks.json and mcp_config.json. Rebuilt each turn.
 */
export function turnHome(dir: string, real: string, files: { hooks: object; mcp: object; rules: string }) {
  rmSync(dir, { recursive: true, force: true });
  const link = (from: string, to: string, skip: string[]) => {
    mkdirSync(to, { recursive: true });
    for (const name of existsSync(from) ? readdirSync(from) : []) if (!skip.includes(name)) symlinkSync(join(from, name), join(to, name));
  };
  const gemini = join(real, '.gemini');
  // The person's own .gemini (their login and conversations) is made if missing, so agy's writes land there, not in the turn's.
  mkdirSync(join(gemini, 'antigravity-cli'), { recursive: true });
  link(real, dir, ['.gemini']);
  link(gemini, join(dir, '.gemini'), ['config', 'GEMINI.md']);
  link(join(gemini, 'config'), join(dir, '.gemini', 'config'), ['hooks.json', 'mcp_config.json']);
  writeFileSync(join(dir, '.gemini', 'config', 'hooks.json'), JSON.stringify(files.hooks, null, 2));
  writeFileSync(join(dir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify(files.mcp, null, 2), { mode: 0o600 });
  writeFileSync(join(dir, '.gemini', 'GEMINI.md'), files.rules);
}

/** A Claude stream-json user line's content as agy's (text only: agy's stream-json takes no images). */
export function agyText(content: ClaudeMessage['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? [])
    .map((b) => (b?.type === 'text' ? String(b.text ?? '') : b?.type === 'image' ? '[An image was attached here; Gemini turns in Citadel cannot see images.]' : ''))
    .filter(Boolean)
    .join('\n');
}

/** An agy tool call as Claude's: its name and input, so the readout, the log and the readers see the usual shapes. */
export function claudeTool(name: string, p: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
  switch (name) {
    case 'run_command':
      return { name: 'Bash', input: { command: String(p.CommandLine ?? '') } };
    case 'read_file':
    case 'view_file':
      return { name: 'Read', input: { file_path: String(p.Path ?? p.AbsolutePath ?? '') } };
    case 'write_file':
    case 'write_to_file':
      return { name: 'Write', input: { file_path: String(p.Path ?? p.TargetFile ?? ''), content: String(p.Content ?? p.CodeContent ?? '') } };
    case 'edit_file':
      return { name: 'Edit', input: { file_path: String(p.Path ?? ''), old_string: String(p.Target ?? ''), new_string: String(p.Replacement ?? '') } };
    case 'call_mcp_tool':
      return { name: `mcp__${p.ServerName}__${p.ToolName}`, input: p.Arguments && typeof p.Arguments === 'object' ? (p.Arguments as Record<string, unknown>) : {} };
    case 'search_web':
      return { name: 'WebSearch', input: { query: String(p.query ?? '') } };
    case 'update_steps': {
      // shortcut: a step's fields are guessed (title/step/description, status); check them on the first real turn.
      const status = (s: unknown) => (/progress|active|doing/i.test(String(s)) ? 'in_progress' : /done|complete/i.test(String(s)) ? 'completed' : 'pending');
      const todos = (Array.isArray(p.steps) ? p.steps : []).map((s) => {
        const o = (s && typeof s === 'object' ? s : { title: s }) as Record<string, unknown>;
        const text = String(o.title ?? o.step ?? o.description ?? o.content ?? JSON.stringify(o));
        return { content: text, activeForm: text, status: status(o.status ?? o.state) };
      });
      return { name: 'TodoWrite', input: { todos } };
    }
    default:
      return { name, input: p };
  }
}

const outputText = (o: unknown): string => (typeof o === 'string' ? o : o === undefined || o === null ? '' : JSON.stringify(o));

/** Whether agy's failed result is the plan's usage limit (worded for turn-launch.ts's USAGE_LIMIT, so the runner waits it out), from its words (shortcut: matched on Google's usual quota words; check them on a real limit). */
export const isLimit = (why: string) => /quota|rate.?limit|RESOURCE_EXHAUSTED|usage limit|\b429\b/i.test(why);

export async function main(argv: string[], env: Record<string, string | undefined> = process.env) {
  const flags = parseArgs(argv);
  const one = (f: string) => flags.get(f)?.[0];
  const model = geminiModelFor(one('--model'), one('--effort'));
  const partial = flags.has('--include-partial-messages');
  const replay = flags.has('--replay-user-messages');
  const logFile = one('--gemini-log');
  const home = one('--gemini-home');
  const tripwireFile = one('--gemini-tripwire');
  if (!home || !tripwireFile) throw new Error('a Gemini turn needs --gemini-home and --gemini-tripwire (the tripwire runs from them)');
  const cwd = process.cwd();
  const out = (ev: object) => process.stdout.write(JSON.stringify(ev) + '\n');
  const log = (text: string, output = false) => {
    if (logFile) appendFileSync(logFile, JSON.stringify({ text, ...(output ? { output } : {}) }) + '\n');
  };

  const system = one('--append-system-prompt-file');
  const here = dirname(fileURLToPath(import.meta.url));
  const kit = [join(here, 'kit'), join(here, '..', 'kit')].find((d) => existsSync(join(d, 'skills')));
  // An app's turn (#2588) runs only its own tools: their rules, not a minion's, and the hook's contraption mode.
  const app = one('--gemini-mode') === 'contraption';
  const web = (flags.get('--tools') ?? []).join(',').includes('WebSearch');
  const rules = [system && existsSync(system) ? readFileSync(system, 'utf8') : '', app ? geminiAppNote(web) : geminiNote(kit ? join(kit, 'skills') : null)].filter(Boolean).join('\n\n');
  const mcpFile = one('--mcp-config');
  const mcp = agyMcp(mcpFile && existsSync(mcpFile) ? JSON.parse(readFileSync(mcpFile, 'utf8')) : {}, env);
  const hook = `${env.CITADEL_GEMINI_HOOK || HOOK} ${tripwireFile}`;
  turnHome(home, env.HOME || homedir(), { hooks: { citadel: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: hook, timeout: 30 }] }] } }, mcp: mcp.config, rules });

  const asked = one('--gemini-conversation');
  // A conversation agy no longer has (cleaned, another login) fails the whole run: start a new one from the hand-over instead.
  const resume = asked && existsSync(join(env.HOME || homedir(), '.gemini', 'antigravity-cli', 'conversations', `${asked}.db`)) ? asked : undefined;
  const handover = one('--gemini-handover');
  const handoverLog = !resume && handover && existsSync(handover) ? readFileSync(handover, 'utf8').trim() : '';
  let preamble = handoverLog ? toGeminiPreamble(handoverLog) : null;

  const agyArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--disable-slash-commands', '--model', model, ...(resume ? ['--conversation', resume] : [])];
  const child = spawn(env.CITADEL_GEMINI_BIN || 'agy', agyArgs, { cwd, env: { ...env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stdin!.on('error', () => {}); // it died first: its exit says why
  child.stderr!.on('data', (b) => {
    stderr = (stderr + b).slice(-4000);
    process.stderr.write(b);
  });

  let conversation = '';
  let turnStarted = Date.now();
  let stopping = false;
  let timedOut = false;
  let sentInit = false;
  /** The last thing agy said was a turn's result: an exit now needs no result of its own. */
  let ended = false;
  /** This turn's tokens: each model call's own, from its agent_response step (a result's usage adds up over the whole conversation). */
  const spent = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 };
  let quiet: NodeJS.Timeout;
  const quietMs = Number(env.CITADEL_GEMINI_QUIET_MS) || QUIET_MS; // shorter in tests
  const finish = (code: number) => {
    clearTimeout(quiet);
    process.exit(code);
  };
  const heard = () => {
    clearTimeout(quiet);
    quiet = setTimeout(() => {
      timedOut = true;
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `Gemini sent nothing for ${Math.round(quietMs / 60_000)} minutes, so the turn was stopped.`, duration_ms: Date.now() - turnStarted, num_turns: 1 });
      child.kill('SIGTERM');
      setTimeout(() => finish(1), 3000).unref();
    }, quietMs);
  };
  const init = (id: string) => {
    if (sentInit) return;
    sentInit = true;
    conversation = id;
    out({ type: 'system', subtype: 'init', model, cwd, gemini_conversation: id, mcp_servers: mcp.names.map((name) => ({ name, status: 'connected' })), tools: [], ...(asked && id !== asked ? { gemini_resume_failed: asked } : {}) });
  };

  const assistant = (id: string, content: object[]) => out({ type: 'assistant', message: { id, type: 'message', role: 'assistant', model, content }, parent_tool_use_id: null });
  const toolResult = (id: string, content: string, isError: boolean) => out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] }, parent_tool_use_id: null });
  /** Each agent_response step's text so far, by step index. */
  const texts = new Map<number, string>();
  const started = new Set<number>();
  let lastText = '';

  const onStep = (s: NonNullable<AgyEvent['step_update']>) => {
    const i = Number(s.step_index ?? -1);
    const done = s.state === 'DONE' || s.state === 'ERROR';
    if (s.step_type === 'agent_response') {
      if (done) for (const k of Object.keys(spent) as (keyof typeof spent)[]) spent[k] += Number(s.usage?.[k]) || 0;
      const so = texts.get(i) ?? '';
      const delta = String(s.text_delta ?? '');
      if (!started.has(i) && partial) out({ type: 'stream_event', event: { type: 'message_start', message: { id: `gemini_${conversation}_${i}` } }, parent_tool_use_id: null });
      started.add(i);
      if (!done && delta && partial) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } }, parent_tool_use_id: null });
      // shortcut: the DONE step's text_delta is taken as the last piece, or the whole text when it repeats it; check on a real streamed turn.
      const text = done && delta && (delta === so || delta.startsWith(so)) && so ? delta : so + delta;
      texts.set(i, text);
      if (done && text.trim()) {
        lastText = text.trim();
        assistant(`gemini_${conversation}_${i}`, [{ type: 'text', text: lastText }]);
        log(`[Gemini] ${lastText}`);
      }
      return;
    }
    if (s.step_type !== 'tool' && s.step_type !== 'subagent') return;
    const info = s.tool_info ?? {};
    const id = `gemini_${conversation}_${i}`;
    const call = claudeTool(String(info.name ?? s.tool_name ?? 'tool'), info.parameters ?? {});
    if (!started.has(i)) {
      started.add(i);
      assistant(`msg_${id}`, [{ type: 'tool_use', id, ...call }]);
      log(callLine(call.name, call.input));
    }
    if (!done) return;
    const err = s.state === 'ERROR' || !!info.error;
    const text = err ? String(info.error?.message ?? 'The tool call failed.').replace(/^tool call denied by pre-tool hook: /, '') : outputText(info.output);
    toolResult(id, text, err);
    log(text, true);
  };

  const onResult = (r: NonNullable<AgyEvent['result']>) => {
    const usage = { input_tokens: Math.max(0, spent.input_tokens - spent.cache_read_tokens), cache_read_input_tokens: spent.cache_read_tokens, cache_creation_input_tokens: 0, output_tokens: spent.output_tokens + spent.thinking_tokens };
    for (const k of Object.keys(spent) as (keyof typeof spent)[]) spent[k] = 0;
    ended = true;
    out({ type: 'gemini_usage', usage });
    const base = { duration_ms: Date.now() - turnStarted, num_turns: 1, usage };
    if (r.status === 'SUCCESS') out({ type: 'result', subtype: 'success', is_error: false, result: lastText || String(r.response ?? '').trim(), ...base });
    else {
      const why = outputText(r.error) || `the turn ended ${r.status ?? 'without a status'}`;
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: isLimit(why) ? `You've hit your Gemini usage limit (${why})` : `Gemini: ${why}`, ...base });
    }
    lastText = '';
    turnStarted = Date.now();
  };

  jsonLines<AgyEvent>(child.stdout!, (ev) => {
    heard();
    ended = false;
    if (typeof ev.conversation_id === 'string') init(ev.conversation_id);
    if (ev.event === 'step_update' && ev.step_update) onStep(ev.step_update);
    else if (ev.event === 'result' && ev.result) onResult(ev.result);
  });
  child.on('error', (err) => {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `Couldn't start Gemini (agy): ${err.message}`, duration_ms: 0, num_turns: 0 });
    finish(1);
  });
  child.on('exit', (code, signal) => {
    if (stopping) return finish(143);
    if (timedOut) return finish(1); // its result is out already
    if (code === 0 || ended) return finish(code ?? 1);
    const why = stderr.trim().split('\n').slice(-3).join(' ') || `exit ${code ?? signal}`;
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: /auth|sign.?in|log.?in/i.test(why) ? `Gemini isn't signed in (sign in to Gemini in Settings → Your account): ${why}` : `Gemini (agy) stopped: ${why}`, duration_ms: Date.now() - turnStarted, num_turns: 0 });
    finish(1);
  });
  process.on('SIGTERM', () => {
    stopping = true;
    child.kill('SIGTERM');
    setTimeout(() => finish(143), 5000).unref();
  });

  // Claude's stdin protocol, passed on line by line: agy runs each as the next turn, or takes it into the running one.
  jsonLines<ClaudeEvent | null>(process.stdin, (ev) => {
    if (ev?.type !== 'user') return;
    const text = agyText(ev.message?.content);
    const c = ev.message?.content;
    log(`[Message] ${typeof c === 'string' ? c : agyText((c ?? []).filter((b) => b?.type !== 'text' || !isTurnNote(String(b.text ?? ''))))}`);
    child.stdin!.write(JSON.stringify({ event: 'user', message: { content: preamble ? `${preamble}\n\n${text}` : text } }) + '\n');
    preamble = null;
    if (replay) out({ ...ev, isReplay: true });
  });
  process.stdin.on('end', () => child.stdin!.end());
  heard();
}

if (process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url))) {
  await main(process.argv.slice(2)).catch((err) => {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `The Gemini turn couldn't start: ${err?.message ?? err}`, duration_ms: 0, num_turns: 0 }) + '\n');
    process.exit(1);
  });
}
