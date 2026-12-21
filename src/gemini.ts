// Gemini as a third runner for turns (#2583, ADR 0049): its models, how a Claude pick maps onto them, its keys, and
// the hand-over wording. Turns run the real Antigravity CLI (`agy`) in the person's own container on their own Google
// login (src/gemini-turn.ts); the hand-over logs themselves are Codex's (src/codex.ts). Imported by the pinned shim, so
// it imports only codex.ts, which pins on its own.
/** The Gemini models a person can pick, best first, as [id, name] (Cara, 2026-12-01: "Neon, Carbon, Hydrogen"). Pinned with agy 1.5.21. */
export const GEMINI_MODELS = [
  ['gemini-4-neon', 'Gemini 4 Neon'],
  ['gemini-4-carbon', 'Gemini 4 Carbon'],
  // Helium (#2763; Cara, 2026-12-21, picked "Add them to #2763"): agy 1.5.21's `agy models` lists gemini-helium-<level> on
  // Cara's login, low to xhigh. No "4" in its id. Argon isn't listed there, so it isn't offered.
  ['gemini-helium', 'Gemini Helium'],
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
] as const;

export const isGeminiModel = (model: string | null | undefined): boolean => !!model && GEMINI_MODELS.some(([id]) => id === model);

/** The thinking levels each model takes, as its id's suffix: Carbon has no xhigh. */
const LEVELS: Record<string, string[]> = { 'gemini-4-carbon': ['low', 'medium', 'high'] };
const ALL_LEVELS = ['low', 'medium', 'high', 'xhigh'];

/**
 * agy's model id for a turn's pick and effort: Opus and Fable get Neon, Sonnet (and none) Carbon, Haiku Hydrogen, a
 * Gemini pick stays; the effort is the thinking-level suffix (max is xhigh, capped at what the model has; none is high).
 */
export function geminiModelFor(model: string | null | undefined, effort: string | null | undefined): string {
  const base = isGeminiModel(model) ? model! : model && /opus|fable/i.test(model) ? 'gemini-4-neon' : model && /haiku/i.test(model) ? 'gemini-4-hydrogen' : 'gemini-4-carbon';
  const levels = LEVELS[base] ?? ALL_LEVELS;
  const want = effort === 'max' ? 'xhigh' : effort && ALL_LEVELS.includes(effort) ? effort : 'high';
  return `${base}-${levels.includes(want) ? want : levels.at(-1)}`;
}

/** What a Gemini turn starts with when it takes over from Claude or Codex: the log, then the new message. */
export function toGeminiPreamble(log: string): string {
  return `You are taking over this conversation from Claude, which ran it until now. Here it is verbatim from its last compaction (Claude's summary of what came before, then every message, reply, tool call and output; very long outputs may be cut in the middle). Carry on from where it left off: don't redo finished steps. The new message follows the log.\n\n<conversation>\n${log}\n</conversation>`;
}

/** What Claude's first turn after Gemini starts with: the Gemini turns, then the new message. */
export function geminiToClaudePreamble(log: string): string {
  return `While a person had Gemini switched on or picked a Gemini model, the last turns of this conversation ran on Gemini (Google, in the Antigravity CLI), any Codex turns before a switch included. Here they are verbatim (every message, Gemini's replies, its tool calls and their outputs; very long outputs may be cut in the middle). Carry on from where they left off: don't redo finished steps. The new message follows the log.\n\n<gemini-turns>\n${log}\n</gemini-turns>`;
}

/** The rules every Gemini turn gets after Citadel's system prompt (in the turn's ~/.gemini/GEMINI.md): how the Claude-shaped instructions map onto agy's tools. */
export const geminiNote = (skills: string | null) => `## Running on Gemini
You are running as Gemini (Google's Antigravity CLI) inside Citadel, in place of Claude Code. The instructions above were written for Claude Code; read them with these swaps:
- Bash, Grep and Glob: use run_command. Read: read_file. Edit, Write and MultiEdit: edit_file and write_file. Always give absolute paths.
- Plan with update_steps, not the plan tool (mcp__thread__plan) nor TaskCreate, TaskUpdate or TodoWrite: the progress readout follows your steps.
- The Agent tool (Grunts), subagents, swarm, schedule, workflows, the browser and image generation are off: do the work yourself.
- Ask people with Citadel's mcp__thread__ask_question (call_mcp_tool, server "thread", tool "ask_question"), never your own ask_question: nobody can answer that one here.
- MCP tools: mcp__<server>__<tool> in the instructions is call_mcp_tool with ServerName <server> and ToolName <tool> (mcp__thread__set_thread_status is server "thread", tool "set_thread_status").
${skills ? `- Skills ("use the citadel:… skill"): citadel:<name> is the file ${skills}/<name>/SKILL.md. Read it and follow it.\n` : ''}- Citadel's tripwire checks every command, file write and tool call. When it blocks one, it says why: take that as final. Calls that would need a person's Approve / Deny card are blocked here; ask with mcp__thread__ask_question instead, or say what you needed.
- There is no interactive terminal: run commands to completion, never one that waits for input.`;

/** The rules an app's turn on Gemini gets instead (#2588): only the app's own MCP tools, as Codex's app turns (the hook's contraption mode). */
export const geminiAppNote = (web: boolean) => `## Running on Gemini
You are running as Gemini (Google's Antigravity CLI) in place of Claude Code. Your only tools are this app's MCP tools${web ? ' and search_web' : ''}: where these instructions name mcp__<server>__<tool>, call call_mcp_tool with ServerName <server> and ToolName <tool>. There is no shell and no file access.`;

/** A person's Gemini switch (Settings, and the usage bar): true while on. Only one of Gemini's and Codex's is on at once (Cara, 2026-12-01, "One at a time"). */
export const geminiSwitchKey = (uid: number) => `gemini:on:user:${uid}`;
/** A person's Gemini usage, as their turns and /usage report it. */
export const geminiUsageKey = (uid: number) => `gemini:usage:user:${uid}`;
/** A minion's Gemini conversation while its turns run on Gemini: { thread, person, log }, as Codex's. Dropped on the first Claude turn after. */
export const geminiThreadKey = (ticketId: number) => `gemini:thread:${ticketId}`;
export interface GeminiThread {
  /** agy's conversation id, once the first turn has started it. */
  thread: string | null;
  /** Whose Gemini login (their container's ~/.gemini) holds it. */
  person: number;
  /** The Gemini turns' log parts (one JSON { text, output? } a line), for the way back. */
  log: string;
}
/** A person's Gemini usage: each quota line of agy's /usage (its percent used and when it resets, as agy words it), and the last turn's tokens. */
export interface GeminiUsage {
  quotas: { name: string; usedPercent: number | null; resets: string | null }[];
  tokens: { input: number; output: number; cacheRead: number } | null;
  updatedAt: number;
}

/** The usage report in a `/usage` run's output: everything but its sign-in lines. */
export function usageText(out: string): string {
  return out
    .replace(/^[\s\S]*press Enter:/, '') // the pasted code isn't echoed, so the report starts on the prompt's line
    .split('\n')
    .filter((l) => !/Authentication required|Please visit the URL|https:\/\/|Waiting for authentication|paste the authorization code/.test(l))
    .join('\n')
    .trim();
}

/**
 * The usage report's quota lines: each one with a percentage, its name and when it resets.
 * Seen on Cara's login (2026-12-01): a tab-separated table of name, period and "NN% remaining"; the older "<name>: NN% … resets …" form reads too.
 */
export function parseUsage(text: string, now = Date.now()): GeminiUsage {
  const quotas = text
    .split('\n')
    .map((l) => l.trim())
    .flatMap((l) => {
      const pct = /(\d+(?:\.\d+)?)\s*%/.exec(l);
      if (!pct) return [];
      const name =
        l
          .slice(0, pct.index)
          .replace(/[:\-–—|│┃█░▓▒\s[\]]+$/u, '')
          .replace(/\s+remaining$/i, '')
          .split('\t')
          .map((p) => p.trim())
          .filter(Boolean)
          .join(' · ') || 'Usage';
      const left = /\b(left|remaining)\b/i.test(l);
      const resets = /resets?\s+(?:in|at|on)?\s*([^|()]+?)\s*(?:[|)]|$)/i.exec(l)?.[1] ?? null;
      return [{ name, usedPercent: left ? Math.max(0, 100 - Number(pct[1])) : Number(pct[1]), resets }];
    });
  return { quotas, tokens: null, updatedAt: now };
}
