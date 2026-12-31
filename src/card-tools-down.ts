/**
 * Whether Citadel's card tools were out of reach when the turn last tried one, so the end-of-turn checks don't send a
 * plain message back for a card nobody can post (#3212). Only a failed connection or a tool gone from the session counts:
 * a card refused for its content reached Citadel. A later answer from Citadel's tools means they are back.
 * Two copies, kit/hooks/ and src/, since a turn pins the two in different folders: test/card-tools-down.test.ts keeps them the same.
 */
type Block = { type?: string; id?: string; name?: string; input?: { query?: unknown }; tool_use_id?: string; is_error?: boolean; content?: unknown; text?: unknown; tool_name?: unknown };
type Entry = { isSidechain?: boolean; message?: { content?: unknown } } | null;

const CITADEL = /^mcp__(?:thread|coordinator)__/;
const CARD = /(?:ask_question|ask_steps|propose_[a-z_]+)/;
// Anchored: a content refusal may quote any of these further in.
const NO_CONNECTION = /^(?:<tool_use_error>)?(?:Error: )?(?:ECONN[A-Z]+\b|fetch failed|MCP server "[^"]*" is not connected)/;
const GONE = /^(?:<tool_use_error>)?(?:Error: )?No such tool available: mcp__/;

const blocks = (content: unknown): Block[] => (Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : []);

/** `entries`: the turn's transcript lines, from its prompt on. */
export function cardToolsDown(entries: Entry[]): boolean {
  const calls = new Map<string, Block>();
  let down = false;
  let answered = false;
  for (const e of entries) {
    if (e?.isSidechain) continue;
    for (const b of blocks(e?.message?.content)) {
      if (b.type === 'tool_use') calls.set(String(b.id), b);
      if (b.type !== 'tool_result') continue;
      const call = calls.get(String(b.tool_use_id));
      const name = String(call?.name ?? '');
      const parts = blocks(b.content);
      const text = typeof b.content === 'string' ? b.content : parts.map((p) => String(p.text ?? '')).join('');
      if (CITADEL.test(name)) {
        const gone = GONE.test(text);
        if (!b.is_error || !(gone || NO_CONNECTION.test(text))) {
          down = false;
          answered = true;
        } else if (CARD.test(name) && !(gone && answered)) down = true;
      } else if (name === 'ToolSearch') {
        const query = String(call?.input?.query ?? '');
        if (parts.some((p) => CITADEL.test(String(p.tool_name ?? '')))) down = false;
        else if (CARD.test(query) && text.startsWith('No matching deferred tools')) {
          // Claude Code names Citadel's server among those that failed to connect. With no such note, a full name that finds
          // nothing may just be a wrong one, so it counts only while no Citadel tool has answered this turn.
          if (/failed to connect.*\b(?:thread|coordinator) \(/.test(text) || (!answered && /mcp__(?:thread|coordinator)__/.test(query))) down = true;
        }
      }
    }
  }
  return down;
}
