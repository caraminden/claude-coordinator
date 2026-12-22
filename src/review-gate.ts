// The review gate (#1938): a ship is handed off only once a reviewer has read it. Josh, 2026-11-25, on #1938's card,
// picked "Refuse every one": "It's ok for no human to review, but we should ALWAYS have at least minion reviews". Until
// then a hook only logged it, and 204 of 326 low ships over four days went out with no reviewer at all.
// Every scheme that ships with hand_off_land or the land tool; a pull-request ship never passes here.
import { isCodexModel } from './codex.ts';
import type { Store } from './db.ts';
import { GEMINI_MODELS } from './gemini.ts';
import { parseShipNote } from './ship-risk.ts';
import { offSkills } from './skills.ts';

type Block = { type?: string; text?: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean; content?: unknown; input?: { subagent_type?: unknown; command?: unknown; run_in_background?: unknown } };
type ClaudeRow = { type?: string; subtype?: string; model?: string; parent_tool_use_id?: string | null; message?: { model?: string; content?: unknown } };

/**
 * Whether a call runs a review: the kit's reviewer as a Grunt, or on a Codex or Gemini turn, which have no Grunts (agy's
 * own subagents aren't the kit's reviewer), citadel-codex-review or citadel-gemini-review. Opening the self-review skill isn't one.
 */
function isReview(b: Block, model?: string): 'grunt' | 'background' | 'codex' | 'gemini' | null {
  if (b.type !== 'tool_use') return null;
  const background = b.input?.run_in_background === true;
  if (b.name === 'Agent' || b.name === 'Task') return !/(?:^|:)reviewer$/.test(String(b.input?.subagent_type ?? '')) ? null : background ? 'background' : 'grunt';
  const cmd = String(b.input?.command ?? '');
  // A background command answers at once, before anything was read.
  if (background || b.name !== 'Bash' || /--(?:check|help|image-gen)\b/.test(cmd)) return null;
  // A Gemini turn reports agy's id, its thinking level on the end (gemini-4-neon-high).
  const gemini = GEMINI_MODELS.some(([id]) => model?.startsWith(id));
  const which = isCodexModel(model) ? 'codex' : gemini ? 'gemini' : null;
  // Run as a command (bare, by its path, or through self-review's side-check.sh), not named in a search or a read.
  return which && new RegExp(`(?:^|[;&|(\\n]\\s*)(?:"?[^\\s"]*(?:side-check\\.sh|\\$\\{?\\w+\\}?)"? [\\w-]+ )?"?[^\\s"]*\\bcitadel-${which}-review\\b`).test(cmd) ? which : null;
}

/** A result's words: stored rows hold a string, the raw stream a list of texts. */
const words = (b: Block): string => (typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: { text?: unknown }) => String(c?.text ?? '')).join('\n') : '');

/** The line the kit's reviewer ends its report on (kit/agents/reviewer.md); its remarks on the way and an API error have none. */
const REPORT = /^[\s>*-]*risk\**:[ *]*(?:low|medium|high)\b/im;

/**
 * A result that failed: an error, or self-review's side-check.sh saying the command it ran exited non-zero (it exits 0
 * itself). On Gemini, agy's run_command is no error whatever the exit, which its output names: only `code 0` passed.
 */
function failed(b: Block, kind: string | undefined): boolean {
  const text = words(b);
  // shortcut: a run agy left going in the background (no exit line) counts as failed; check on a real Gemini review.
  return !!b.is_error || /^side-check \S+: exit [1-9]/m.test(text) || (kind === 'gemini' && !/^Command exited with code 0\b/m.test(text));
}

/**
 * The reviews since the minion's last ship or merge into a build (any, when it has none): whether one came back, and
 * whether a Codex or Gemini turn's failed (its plan is nearly used, or its reviews aren't set up), where nothing else can review.
 * A reviewer in the background, or resumed with SendMessage, only launches in its result. Its report comes later as a
 * message of its own under its first call's id, and nothing else stored says it ended (#2798): that report counts, once
 * the run was launched or resumed since the ship and has read something since.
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
    .prepare(
      "SELECT id, data FROM events WHERE ticket_id = ? AND kind = 'claude' AND (data LIKE '%reviewer\"%' OR data LIKE '%agentId: %' OR (id > ? AND (data LIKE '{\"type\":\"system\",\"subtype\":\"init\"%' OR data LIKE '%risk%' OR data LIKE '%citadel-codex-review%' OR data LIKE '%citadel-gemini-review%' OR data LIKE '%\"tool_result\"%'))) ORDER BY id",
    )
    .iterate(ticketId, after) as Iterable<{ id: number; data: string }>;
  const open = new Map<string, string>();
  // Reviewer Grunts by their agent id, from before the ship too: what a resume names.
  const agents = new Map<string, string>();
  // The calls whose later report counts, and whether each has read anything since the ship.
  const due = new Map<string, boolean>();
  let codexFailed = false;
  for (const { id, data } of rows) {
    const e = JSON.parse(data) as ClaudeRow;
    const fresh = id > after;
    const run = e.parent_tool_use_id;
    if (fresh && e.type === 'system') model = e.model ?? undefined;
    for (const b of (Array.isArray(e.message?.content) ? e.message.content : []) as Block[]) {
      const kind = e.type === 'assistant' && b?.id ? isReview(b, e.message?.model ?? model) : null;
      if (kind) {
        // One from before the ship is kept only for a resume to name: its own result never counts.
        open.set(b.id!, fresh ? kind : 'old');
      } else if (fresh && run && e.type === 'assistant' && b?.type === 'text' && due.get(run) && REPORT.test(b.text ?? '')) return { done: true, codexFailed };
      if (e.type !== 'user' || b?.type !== 'tool_result' || !b.tool_use_id) continue;
      if (fresh && run && due.has(run) && !b.is_error) due.set(run, true);
      const text = words(b);
      const resumed = fresh && agents.get(/^\{"success":true\b.*"resumedAgentId":"(\w+)"/s.exec(text)?.[1] ?? '');
      if (resumed && !due.has(resumed)) due.set(resumed, false);
      const was = open.get(b.tool_use_id);
      if (!was) continue;
      const agent = [...text.matchAll(/^agentId: (\w+)/gm)].at(-1)?.[1];
      if (agent) agents.set(agent, b.tool_use_id);
      if (!fresh || was === 'old') continue;
      if (was === 'background' || text.startsWith('Async agent launched')) {
        due.set(b.tool_use_id, false);
        continue;
      }
      if (!failed(b, was)) return { done: true, codexFailed };
      if (was !== 'grunt') codexFailed = true;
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
  return 'Not handed off: no reviewer has read this change. Every ship is reviewed first, whatever its size or risk (Josh, 2026-11-25: "we should ALWAYS have at least minion reviews"). Run citadel:self-review: start its citadel:reviewer Grunt in the foreground; one in the background or resumed with SendMessage counts only once its report is back, `Risk:` line included, after reading the change, and a review from before your last ship never does, even for a one-line fix (on a Codex turn, citadel-codex-review; on a Gemini turn, citadel-gemini-review; when that fails, ask a person with a ship card and name their go), fix what is real, then hand off again. Opening the skill is not a review; review the final commit, since a fix after the review is not re-checked, and once the hand-off is armed, end your turn: a turn of yours after that disarms it';
}
