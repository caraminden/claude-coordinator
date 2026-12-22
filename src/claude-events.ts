/**
 * The Claude CLI's stream-json output, as Citadel reads it: one JSON object per line, parsed with JSON.parse, so
 * nothing here is checked at runtime. Every field is optional past `type`, and the code reading them keeps its own
 * guards (Array.isArray, typeof). Fields Citadel doesn't read are left out (#1799: these replace `ev: any`).
 */

/** One block of a message's content: text, tool_use, tool_result, thinking, image. */
export interface ContentBlock {
  type: string;
  text?: string;
  /** tool_use */
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  /** tool_result */
  tool_use_id?: string;
  content?: string | ContentBlock[];
  is_error?: boolean;
  /** thinking: empty unless the model wrote a reply into it (stream-events.ts slimEvent) */
  thinking?: string;
  /** image */
  source?: { type?: string; media_type?: string; data?: string };
}

/** A model's token counts, on an assistant message and on the result event. */
export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/** One model's totals on the result event's modelUsage. */
export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
  contextWindow?: number;
}

export interface ClaudeMessage {
  id?: string;
  role?: string;
  model?: string;
  content?: ContentBlock[] | string;
  stop_reason?: string | null;
  usage?: TokenUsage;
}

/** A plugin or MCP server that failed to load, as init reports it: a bare message or an object naming it. */
export type LoadError = string | { plugin?: string; name?: string; server?: string; error?: string; message?: string } | null;

/** One stream-json line: system (init and others), assistant, user, result, rate_limit_event and the rest. */
export interface ClaudeEvent {
  type: string;
  subtype?: string;
  /** system task_notification: the background command or Grunt that ended, and how */
  tool_use_id?: string;
  summary?: string;
  /** user: a steer echoed back as the turn takes it */
  isReplay?: boolean;
  /** user: Claude Code's own note to the model after a safeguard cut off its reply (src/safeguards.ts, as the next four) */
  refusal_retry?: boolean;
  /** user: a tool's own result; an Agent call's names the models its Grunt ran on */
  tool_use_result?: { modelsUsed?: string[] } | string | null;
  /** system model_refusal_fallback, model_refusal_no_fallback */
  original_model?: string;
  fallback_model?: string;
  api_refusal_category?: string | null;
  /** system task_updated: what changed on a Grunt or background command */
  patch?: { status?: string; error?: string };
  /** result: how often a safeguard fired in this process so far, its Grunts' too */
  safety_stops?: number;
  /** stream_event (--include-partial-messages) */
  event?: { type?: string; message?: { id?: string }; delta?: { type?: string; text?: string; stop_reason?: string | null; stop_details?: { category?: string | null } | null } };
  session_id?: string;
  uuid?: string;
  parent_tool_use_id?: string | null;
  /** The state a reply's status trailer gave, kept on its stored event (turn-events.ts stripStatus). */
  turn_state?: string;
  message?: ClaudeMessage;
  /** result */
  result?: string;
  errors?: unknown[];
  stop_reason?: string | null;
  is_error?: boolean;
  total_cost_usd?: number;
  duration_ms?: number;
  num_turns?: number;
  usage?: TokenUsage;
  modelUsage?: Record<string, ModelUsage>;
  /** system compact_boundary */
  compact_metadata?: { duration_ms?: number };
  /** system init */
  model?: string;
  cwd?: string;
  tools?: string[];
  mcp_servers?: { name: string; status: string }[];
  slash_commands?: string[];
  terminal_slash_commands?: string[];
  plugins?: { name: string; path: string }[];
  claude_code_version?: string;
  agents?: string[];
  /** Where auto memory lives; absent when it is off (a bare-mode start, #2691). */
  memory_paths?: Record<string, string>;
  plugin_errors?: LoadError[];
  mcp_server_errors?: LoadError[];
  /** system background_tasks_changed: every one that runs now */
  tasks?: { task_type?: string }[];
  /** rate_limit_event */
  rate_limit_info?: Record<string, unknown>;
  /** The Codex adapter's own lines (src/codex-turn.ts): codex_waiting, codex_gate, codex_rate_limits, and codex_* on init. */
  codex_thread?: string;
  codex_resume_failed?: string;
  /** The Gemini shim's (src/gemini-turn.ts): gemini_* on init, and gemini_usage lines' usage. */
  gemini_conversation?: string;
  gemini_resume_failed?: string;
  waited_ms?: number;
  refreshed?: boolean;
  serial?: boolean;
  rate_limits?: Record<string, unknown>;
}

/** A message's content as blocks: a bare string or a missing content reads as none. */
export function blocks(content: ContentBlock[] | string | undefined): ContentBlock[] {
  return Array.isArray(content) ? content : [];
}
