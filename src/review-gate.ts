// The review gate (#1938): a ship is handed off only once a reviewer has read it. Josh, 2026-11-25, on #1938's card,
// picked "Refuse every one": "It's ok for no human to review, but we should ALWAYS have at least minion reviews". Until
// then a hook only logged it, and 204 of 326 low ships over four days went out with no reviewer at all.
// Every scheme that ships with hand_off_land or the land tool; a pull-request ship never passes here.
import { isCodexModel } from './codex.ts';
import type { Store } from './db.ts';
import { GEMINI_MODELS } from './gemini.ts';
import { parseShipNote } from './ship-risk.ts';
import { offSkills } from './skills.ts';

type Block = { type?: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean; content?: unknown; input?: { subagent_type?: unknown; command?: unknown; run_in_background?: unknown } };
type ClaudeRow = { type?: string; subtype?: string; model?: string; parent_tool_use_id?: string | null; message?: { model?: string; content?: unknown } };

/**
 * Whether a call runs a review: the kit's reviewer as a Grunt, or on a Codex or Gemini turn, which have no Grunts (agy's
 * own subagents aren't the kit's reviewer), citadel-codex-review or citadel-gemini-review. Opening the self-review skill isn't one.
 */
function isReview(b: Block, model?: string): 'grunt' | 'codex' | 'gemini' | null {
  // A background call answers at once, before anything was read.
  if (b.type !== 'tool_use' || b.input?.run_in_background === true) return null;
  if (b.name === 'Agent' || b.name === 'Task') return /(?:^|:)reviewer$/.test(String(b.input?.subagent_type ?? '')) ? 'grunt' : null;
  const cmd = String(b.input?.command ?? '');
  if (b.name !== 'Bash' || /--(?:check|help|image-gen)\b/.test(cmd)) return null;
  // A Gemini turn reports agy's id, its thinking level on the end (gemini-4-neon-high).
  const gemini = GEMINI_MODELS.some(([id]) => model?.startsWith(id));
  const which = isCodexModel(model) ? 'codex' : gemini ? 'gemini' : null;
  // Run as a command (bare, by its path, or through self-review's side-check.sh), not named in a search or a read.
  return which && new RegExp(`(?:^|[;&|(\\n]\\s*)(?:"?[^\\s"]*(?:side-check\\.sh|\\$\\{?\\w+\\}?)"? [\\w-]+ )?"?[^\\s"]*\\bcitadel-${which}-review\\b`).test(cmd) ? which : null;
}

/**
 * A result that failed: an error, or self-review's side-check.sh saying the command it ran exited non-zero (it exits 0
 * itself). On Gemini, agy's run_command is no error whatever the exit, which its output names: only `code 0` passed.
 */
function failed(b: Block, kind: string | undefined): boolean {
  const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: { text?: unknown }) => String(c?.text ?? '')).join('\n') : '';
  // shortcut: a run agy left going in the background (no exit line) counts as failed; check on a real Gemini review.
  return !!b.is_error || /^side-check \S+: exit [1-9]/m.test(text) || (kind === 'gemini' && !/^Command exited with code 0\b/m.test(text));
}

/**
 * The reviews since the minion's last ship or merge into a build (any, when it has none): whether one came back, and
 * whether a Codex or Gemini turn's failed (its plan is nearly used, or its reviews aren't set up), where nothing else can review.
 */
export function reviewsSinceShip(store: Store, ticketId: number): { done: boolean; codexFailed: boolean } {
  // shortcut: commits made after the review aren't compared with what it read; a fix of its findings is the usual one.
  let after = 0;
  for (const e of store.db.prepare("SELECT id, json_extract(data, '$.text') AS text FROM events WHERE ticket_id = ? AND kind = 'note' ORDER BY id DESC").iterate(ticketId) as Iterable<{ id: number; text: string | null }>) {
    if (!parseShipNote(e.text ?? '')) continue;
    after = e.id;
    break;
  }
  // Stored assistant rows carry no model (stream-events.ts slimEvent): each turn's init row names it.
  let model = (store.db.prepare('SELECT json_extract(data, \'$.model\') AS model FROM events WHERE ticket_id = ? AND id <= ? AND kind = \'claude\' AND data LIKE \'{"type":"system","subtype":"init"%\' ORDER BY id DESC LIMIT 1').get(ticketId, after) as { model: string | null } | undefined)?.model ?? undefined;
  const rows = store.db
    .prepare("SELECT data FROM events WHERE ticket_id = ? AND id > ? AND kind = 'claude' AND (data LIKE '{\"type\":\"system\",\"subtype\":\"init\"%' OR data LIKE '%reviewer%' OR data LIKE '%citadel-codex-review%' OR data LIKE '%citadel-gemini-review%' OR data LIKE '%\"tool_result\"%') ORDER BY id")
    .iterate(ticketId, after) as Iterable<{ data: string }>;
  const open = new Map<string, string>();
  let codexFailed = false;
  for (const { data } of rows) {
    const e = JSON.parse(data) as ClaudeRow;
    if (e.type === 'system') model = e.model ?? undefined;
    for (const b of (Array.isArray(e.message?.content) ? e.message.content : []) as Block[]) {
      const kind = e.type === 'assistant' && b?.id ? isReview(b, e.message?.model ?? model) : null;
      if (kind) open.set(b.id!, kind);
      else if (e.type === 'user' && b?.type === 'tool_result' && b.tool_use_id && open.has(b.tool_use_id)) {
        const kind = open.get(b.tool_use_id);
        if (!failed(b, kind)) return { done: true, codexFailed };
        if (kind !== 'grunt') codexFailed = true;
      }
    }
  }
  return { done: false, codexFailed };
}

/** A ship's refusal for having no review, or null. Not a build's take-in of main, nor a scheme whose people switched the review off. */
export function reviewRefusal(store: Store, ticket: { id: number; project_id: number }, args: string[], go = false): string | null {
  if (args.includes('--full')) return null;
  const pre = store.reviews.kit(ticket.project_id, 'pre-ship-review');
  const project = store.getProject(ticket.project_id);
  if ((pre && !pre.enabled) || (project && offSkills(project).includes('self-review'))) return null;
  const { done, codexFailed } = reviewsSinceShip(store, ticket.id);
  // A Codex or Gemini turn that tried and couldn't be reviewed has no other reviewer, so a person decides.
  if (done || (codexFailed && go)) return null;
  return 'Not handed off: no reviewer has read this change. Every ship is reviewed first, whatever its size or risk (Josh, 2026-11-25: "we should ALWAYS have at least minion reviews"). Run citadel:self-review: start its citadel:reviewer Grunt in the foreground, with no `run_in_background`: a background one answers before it has read anything and never counts, and neither does a review from before your last ship, even for a one-line fix (on a Codex turn, citadel-codex-review; on a Gemini turn, citadel-gemini-review; when that fails, ask a person with a ship card and name their go), fix what is real, then hand off again. Opening the skill is not a review; review the final commit, since a fix after the review is not re-checked, and once the hand-off is armed, end your turn: a turn of yours after that disarms it';
}
