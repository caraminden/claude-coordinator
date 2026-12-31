// When a running turn has gone quiet (#906): no output for well past its usual gap. Cara picked the look on #906's
// page (2026-11-17): running blue with a stopped dot, counted in the requester's Needs you, and a server check of the
// turn's process behind "Is this still going?" ("lets not call it nudge, that implies action").
//
// The limits come from 10 days of turn events (5,620 turns, to 2026-11-17): the model's gap after a tool result was
// p50 2 s, p99 52 s, p99.9 118 s. So a turn is quiet 5 min after its last output, or 2 min past an open tool's own
// timeout when that is later (a test run with a 10 min timeout is not quiet until 12 min).
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ClaudeEvent, ContentBlock } from './claude-events.ts';
import { onFileThread } from './file-thread.ts';
import { activityLabel, isWorkTool } from '../public/progress.js';

export const QUIET_MS = 5 * 60_000;
export const GRACE_MS = 2 * 60_000;
/** An MCP call has no timeout of its own we can read; the slow ones (a land) ran up to ~10 min. */
const MCP_MS = 10 * 60_000;
/** Claude Code's Bash default and ceiling. */
const BASH_MS = 120_000,
  BASH_MAX_MS = 600_000;

export interface OpenTool {
  id: string;
  name: string;
  label: string;
  started: number;
  limit: number;
  /** The call in the readout's plain words ("Running the tests"); null for a tool that isn't work (a plan, a card). */
  doing?: string | null;
}

/** A Grunt that runs now: its Agent call, its short name and when it last called a tool. */
export interface OpenGrunt {
  /** Its Agent call; '' for one known only from Claude Code's list (carried on with a message, or from before a restart). */
  id: string;
  /** Its background task (the same as its agent id), once Claude Code runs it in the background. */
  task: string | null;
  name: string;
  call: number;
}

/** What a running turn last did: when it last wrote anything, and the tool calls still waiting on their result. */
export interface Activity {
  at: number;
  tools: OpenTool[];
  /** When it last made a tool call or got one's result, its Grunts' included (#3196). Not `at`, which a stuck command's heartbeat (tool_progress, every 30 s) moves too. */
  call?: number;
  grunts?: OpenGrunt[];
}

type NotedEvent = { type?: string; subtype?: string; parent_tool_use_id?: string | null; agent_id?: string; tasks?: { task_type?: string; task_id?: string; description?: string }[]; message?: { content?: unknown } };

/** How long a tool call may run before its silence counts against it: its own timeout where it has one. */
export function toolLimit(name: string, input: ContentBlock['input']): number {
  if (input?.run_in_background) return 0;
  if (name === 'Bash') return Math.min(BASH_MAX_MS, Number(input?.timeout) > 0 ? Number(input?.timeout) : BASH_MS);
  if (name.startsWith('mcp__')) return MCP_MS;
  return 0;
}

/** A tool call in words, short: "Bash: npm test", "Read: src/db.ts". */
export function toolWords(name: string, input: ContentBlock['input'] | null): string {
  const arg = input?.description ?? input?.command ?? input?.file_path ?? input?.pattern ?? input?.url ?? input?.query ?? '';
  const short = String(arg).split('\n')[0].slice(0, 80);
  return short ? `${name}: ${short}` : name;
}

/** public/ui/chat.js gruntName's rule, held here too: the server importing that page file would make every change to it a restart (tools/deploy.sh SERVER_HELD). test/quiet.test.ts holds the two together. */
export function gruntName(from: { description?: unknown; subagent_type?: unknown } | null | undefined): string {
  const name = [from?.description, from?.subagent_type].find((s): s is string => typeof s === 'string' && s.trim() !== '');
  return name ? name.trim() : 'Grunt';
}

/** Note a stream event (the main thread's or a Grunt's): any line is a sign of life; tool calls open, their results close. */
export function noteEvent(a: Activity, ev: NotedEvent, now: number): Activity {
  let { tools, call, grunts = [] } = a;
  const blocks: ContentBlock[] = Array.isArray(ev?.message?.content) ? ev.message.content : [];
  if (ev?.type === 'assistant') {
    const opened = blocks
      .filter((b): b is ContentBlock & { id: string } => b?.type === 'tool_use' && typeof b.id === 'string')
      .map((b) => ({ id: b.id, name: String(b.name ?? ''), label: toolWords(String(b.name ?? ''), b.input ?? null), started: now, limit: toolLimit(String(b.name ?? ''), b.input), doing: isWorkTool(String(b.name ?? '')) ? activityLabel(b) : null }));
    if (opened.length) tools = [...tools, ...opened];
    if (opened.length) call = now;
    for (const b of blocks) if (b?.type === 'tool_use' && typeof b.id === 'string' && (b.name === 'Agent' || b.name === 'Task')) grunts = [...grunts, { id: b.id, task: null, name: gruntName(b.input), call: now }];
  } else if (ev?.type === 'user') {
    const done = new Set(blocks.filter((b) => b?.type === 'tool_result').map((b) => b.tool_use_id));
    if (done.size) {
      tools = tools.filter((t) => !done.has(t.id));
      call = now;
    }
    for (const b of blocks) if (b?.type === 'tool_result' && grunts.some((g) => g.id && g.id === b.tool_use_id)) grunts = reported(grunts, String(b.tool_use_id), b.content);
  } else if (ev?.type === 'system' && ev.subtype === 'background_tasks_changed' && Array.isArray(ev.tasks)) {
    // Every background task that runs now: one that left the list has ended, and one not known yet is named from it.
    const listed = ev.tasks.filter((t) => t?.task_type === 'local_agent' && t.task_id);
    grunts = grunts.filter((g) => !g.task || listed.some((t) => t.task_id === g.task));
    for (const t of listed) if (!grunts.some((g) => g.task === t.task_id)) grunts = [...grunts, { id: '', task: t.task_id!, name: gruntName(t), call: now }];
  }
  const from = ev?.parent_tool_use_id;
  if (call === now && from) grunts = grunts.map((g) => (g.id === from || (g.task && g.task === ev.agent_id) ? { ...g, call: now } : g));
  return { at: now, tools, ...(call != null ? { call } : {}), grunts };
}

/** The Grunts after Agent call `id` got its result: it reported, unless the result only says it now runs in the background. */
function reported(grunts: OpenGrunt[], id: string, content: unknown): OpenGrunt[] {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: ContentBlock) => c?.text ?? '').join('\n') : '';
  const task = /^Async agent launched[\s\S]*?\bagentId: (\w+)/.exec(text)?.[1];
  // Claude Code lists it just before this result, so the one named from the list goes.
  return task ? grunts.filter((g) => g.id || g.task !== task).map((g) => (g.id === id ? { ...g, task } : g)) : grunts.filter((g) => g.id !== id);
}

/** A turn followed again after a restart, from what the chat kept of it (#3196): its last call keeps its own time, or a stuck turn would look fresh after each restart. The chat keeps no list of background Grunts, only (`background`) the kind of each task that ran: that many stay, the ones that called last. */
export function replayed(a: Activity, kept: { created_at: number; data: string }[], since: number, background: string[] = [], each: (ev: ClaudeEvent) => void = () => {}): Activity {
  let was = a;
  for (const k of kept) {
    if (k.created_at < since) continue;
    const ev = JSON.parse(k.data);
    each(ev);
    was = noteEvent(was, ev, k.created_at);
  }
  const ran = background.filter((kind) => kind === 'local_agent').length;
  const still = new Set(
    (was.grunts ?? [])
      .filter((g) => g.task)
      .sort((x, y) => y.call - x.call)
      .slice(0, ran),
  );
  return { ...was, at: a.at, grunts: was.grunts?.filter((g) => !g.task || still.has(g)) };
}

/** A running turn's sign of life on a Plot's row (#3196): what runs now and when it last called a tool, its Grunts' calls included. */
export interface Life {
  /** The Grunt that called last, by its short name; null when none runs. */
  grunt: string | null;
  /** How many other Grunts run. */
  more: number;
  /** Without a Grunt, the newest open call in the readout's words; null between calls. */
  doing: string | null;
  /** The last call or result; null for a turn that has made none. */
  call: number | null;
  /** From when silence means it may be stuck, by the same limits as quietAt but counted from the last call; null before one. */
  quiet_at: number | null;
}

export function lifeOf(a: Activity): Life {
  const grunts = [...(a.grunts ?? [])].sort((x, y) => y.call - x.call);
  return {
    grunt: grunts[0]?.name ?? null,
    more: Math.max(0, grunts.length - 1),
    doing: grunts.length ? null : (a.tools.findLast((t) => t.doing)?.doing ?? null),
    call: a.call ?? null,
    quiet_at: a.call == null ? null : quietAt({ at: a.call, tools: a.tools }),
  };
}

/** While a turn waits on a person, its clocks stand still at `now`: a tool held for approval starts once they answer. */
export const heldFor = (a: Activity, now: number): Activity => ({ ...a, at: now, tools: a.tools.map((t) => ({ ...t, started: now })), ...(a.call == null ? {} : { call: now }) });

/** A turn's sign of life as its row gets it: also when the turn started, which a turn with no call yet counts its silence from, and whether it waits on a person. */
export type TurnLife = Life & { started: number; waits: boolean };
export function turnLife(turn: { activity: Activity; startedAt: number } | undefined, waits: () => boolean): TurnLife | null {
  if (!turn) return null;
  const life = lifeOf(turn.activity);
  return { ...life, quiet_at: life.quiet_at ?? turn.startedAt + QUIET_MS, started: turn.startedAt, waits: waits() };
}

/** When the turn counts as quiet: 5 min after its last output, or later while an open tool is still inside its timeout. */
export function quietAt(a: Activity): number {
  return Math.max(a.at + QUIET_MS, ...a.tools.map((t) => t.started + t.limit + GRACE_MS));
}

/** The open tool that has run longest: what the popover names. */
export const longestTool = (a: Activity): OpenTool | null => a.tools.reduce<OpenTool | null>((m, t) => (!m || t.started < m.started ? t : m), null);

/** What a turn last did, as the page gets it: its last output and the longest-open call. */
export function lastDone(a: Activity) {
  const tool = longestTool(a);
  return { at: a.at, tool: tool && { name: tool.name, label: tool.label, started: tool.started, limit: tool.limit } };
}

export interface ProcCheck {
  /** Alive and working, alive but idle, or gone; unknown where the server can't see the process (a container, another machine). */
  verdict: 'busy' | 'idle' | 'gone' | 'unknown';
  /** One line for the popover. */
  text: string;
  /** The longest-running command under the turn, if it has one. */
  command?: string;
  /** How long it has run, ms. */
  ranMs?: number;
}

/** `pid` and everything under it. */
export function descendants(all: Map<number, { pid: number; ppid: number }>, pid: number): number[] {
  const kids = new Map<number, number[]>();
  for (const p of all.values()) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
  const out: number[] = [],
    todo = [pid];
  while (todo.length) {
    const p = todo.pop()!;
    if (!all.has(p)) continue;
    out.push(p);
    todo.push(...(kids.get(p) ?? []));
  }
  return out;
}

const uptimeTicks = async () => parseFloat(await readFile('/proc/uptime', 'utf8')) * 100;
const cmdline = async (pid: number) => {
  try {
    return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean).join(' ').slice(0, 120);
  } catch {
    return '';
  }
};

/**
 * Look at a turn's claude process and what runs under it, twice a second apart: busy if any of them used CPU, idle if
 * none did, gone if claude isn't there. Reads only /proc's stat and cmdline. The longest-running command under claude
 * (not claude, not its MCP servers) is named, with how long it has run.
 */
export async function checkProcess(claudePid: number | null, sampleMs = 1000): Promise<ProcCheck> {
  if (!claudePid) return { verdict: 'unknown', text: "Couldn't find this turn's process: it may run in a container or on another machine." };
  const a = await onFileThread('procStats');
  if (!a.has(claudePid)) return { verdict: 'gone', text: "The turn's process is gone: it should end by itself in a moment." };
  await sleep(sampleMs);
  const b = await onFileThread('procStats');
  if (!b.has(claudePid)) return { verdict: 'gone', text: "The turn's process just ended." };
  const tree = descendants(b, claudePid);
  const used = tree.some((p) => b.get(p)!.cpu - (a.get(p)?.cpu ?? b.get(p)!.cpu) > 0);
  // MCP servers and the like start with claude; a command the turn ran started later.
  const claudeStart = b.get(claudePid)!.start;
  const cmds = tree.filter((p) => p !== claudePid && b.get(p)!.start > claudeStart + 200 && b.get(b.get(p)!.ppid)?.pid === claudePid).sort((x, y) => b.get(x)!.start - b.get(y)!.start);
  const oldest = cmds[0];
  const command = oldest ? (await cmdline(oldest)) || b.get(oldest)!.comm : undefined;
  const ranMs = oldest ? Math.max(0, ((await uptimeTicks()) - b.get(oldest)!.start) * 10) : undefined;
  const mins = ranMs !== undefined ? `${Math.round(ranMs / 60_000)}m` : '';
  const text = used
    ? command
      ? `Still going: \`${command}\` has run ${mins} and is using CPU.`
      : 'Still going: the model is working (using CPU) with no command running.'
    : command
      ? `Idle: \`${command}\` has run ${mins} but used no CPU in the last second. It may be stuck, or waiting on the network.`
      : 'Idle: no command running and no CPU used. It may be waiting on the API; Stop it if this goes on.';
  return { verdict: used ? 'busy' : 'idle', text, ...(command ? { command, ranMs } : {}) };
}
