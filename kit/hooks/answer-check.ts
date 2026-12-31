/**
 * The answer check (Stop hook, Citadel turns): two rules from the built-in prompt that had no check
 * (history-mining report, patterns 11 and 12; #484).
 *  - Thin last message: a turn that made five or more tool calls ends on a short remark ("Now the
 *    tests.") or a lead-in ending in a colon, with the real answer further up or missing.
 *  - Proposal without a card: the final text proposes work (a heading or lead-in with "propos",
 *    "recommend", "next steps" or "follow-up") and the turn asked nobody anything: no ask_question,
 *    propose_plan, or message to the Taskmaster or a minion.
 *  - Placeholder in a command: a fenced block tagged powershell, powershell-admin, wsl, fish, bash or
 *    cmd holds a `<like this>` placeholder. Values you can look up go in filled (Cara, 2026-11-17, #900).
 *  - Live-state claim without a read (#1113): the final text states another minion's, CI's or a deploy's
 *    state, or that something waits on a person, and the turn made no call that reads it (live_facts,
 *    read_ticket, list_tickets, host_check, gh, git…) nor got it in its prompt from Citadel or that minion.
 *  - The minion checks (#1154, mechanism first): three rules of the minion prompt, minions only. No status line
 *    (or one Citadel can't read) at the end of the final reply; the title still the opening words of the first
 *    message at the end of the first turn (CITADEL_MINION_TITLE, the title the turn started with); and a ship handed
 *    off (hand_off_land or land) with no self-review anywhere in the session.
 *  - By-hand ask without a card (#2474): the closing `**Needs from you:**` line asks a person to do, run, restart,
 *    paste ... something, and the turn posted no ask_question or propose_* nor linked a card. Sent back (REFUSED).
 * - Closing line says nothing with cards open (#2760): the `**Needs from you:**` line says nothing, none or n/a while this
 *    minion has a card of its own still open (read from the turn's scheme-refs snapshot, CITADEL_SCHEME_REFS). Sent back (REFUSED).
 * Each hit writes one `would refuse` line to the retro log. The weekly process digest counts them and
 * how many were false alarms; refusal turns on only for a check with under one false alarm in five.
 * Refusing is on for two shapes, the proposal without a card (Josh, 2026-11-19, "Go on C3", #1106) and a
 * claim of another minion's state without a read (Josh, 2026-11-26, "Minion-state claims only", #1113): the
 * stop is sent back once per prompt, never twice, and logs a `refused stop` line instead. The other
 * shapes only count. (A choice asked in prose is refused by src/link-check.ts, a different hook.)
 * A turn that couldn't reach the card tools (card-tools-down.ts) is asked for no card.
 * A `Process:` line in the final text (self-review's, not `none`) is also
 * logged, as a `process` line. A turn a person's message reached mid-turn (a steer) is skipped:
 * its short end may be the steer cutting it off, not a broken rule (#280).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cardToolsDown } from './card-tools-down.ts';
import { note } from './retro-log.ts';
import type { HookInput, TranscriptBlock, TranscriptEntry } from './hook-input.ts';

/** An ask_question call's question, as the transcript holds it. */
type AskedQuestion = { question?: unknown; options?: unknown };

export const MIN_TOOL_CALLS = 5;
export const MIN_ANSWER_CHARS = 200;

/** Tools that turn a proposal into something people answer, or hand it on (MCP names end in `__<tool>`). */
const ACTIONS = ['ask_question', 'ask_steps', 'message_coordinator', 'message_taskmaster', 'message_ticket', 'create_ticket'];
/** Every `propose_*` tool posts a card (propose_plan, propose_memory, propose_machine_lend ...); MCP names put `__` before it. */
const isAction = (name: string) => /(^|__)propose_/.test(name) || ACTIONS.some((a) => name === a || name.endsWith(`__${a}`));

/** What one turn did, read from its transcript. */
export type Turn = { toolCalls: string[]; finalText: string; steered: boolean; cardText?: string; commands?: string[]; prompt?: string; titled?: boolean; requested?: boolean; handedOff?: boolean; cardsDown?: boolean };
// `cardText`: the question and option description text of the turn's ask_question calls, where a command can sit too.
// `commands` and `prompt`: the turn's Bash commands and its prompt's text, for the live-claim check's reads.
// `titled`: the turn called set_thread_status with a title, for the title check.
// `handedOff`: a hand_off_land or close_self call went through, or its ship was still in line when the turn started (CITADEL_SHIP_IN_LINE), for the status line check.
// `cardsDown`: the turn tried a card tool and couldn't reach it, so a plain message is all it can end on (#3212).
// `steered` covers every turn cut short rather than ended: a steer, a stop, a usage-limit or API error.

const isNotification = (text: string) => /^\s*<task-notification>/.test(text);
const textOf = (content: unknown): string => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: TranscriptBlock | null) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('\n') : '');

/** Whether a hand_off_land or close_self call among `entries` went through: its result is no error. */
function wentThrough(entries: (TranscriptEntry | null)[]): boolean {
  const ids = new Set<string>();
  for (const e of entries) {
    if (e?.isSidechain || !Array.isArray(e?.message?.content)) continue;
    for (const b of e.message.content) {
      if (e.type === 'assistant' && b?.type === 'tool_use' && /(^|__)(hand_off_land|close_self)$/.test(String(b.name ?? ''))) ids.add(String(b.id));
      if (e.type === 'user' && b?.type === 'tool_result' && !b.is_error && ids.has(String(b.tool_use_id))) return true;
    }
  }
  return false;
}

/**
 * The turn of `promptId` in a transcript (JSONL): its tool calls, its last text, and whether a
 * message other than a Grunt's finish notice reached it while it ran. Without a prompt id, the turn
 * starts at the last prompt a person or the Taskmaster sent.
 */
export function readTurn(transcript: string, promptId?: string): Turn {
  const entries: (TranscriptEntry | null)[] = [];
  for (const raw of transcript.split('\n')) {
    if (!raw.trim()) continue;
    try {
      entries.push(JSON.parse(raw));
    } catch {
      // A line cut short mid-write.
    }
  }
  const isPrompt = (e: TranscriptEntry | null): e is TranscriptEntry => e?.type === 'user' && !e.isMeta && !e.isSidechain && !e.isCompactSummary && !(Array.isArray(e.message?.content) && e.message.content.some((b) => b?.type === 'tool_result'));
  // A turn resuming a killed one opens with Claude Code's own entries under its prompt id (an interrupted call's
  // result, a synthetic "No response requested."), so the turn starts at the prompt itself.
  let start = promptId ? entries.findIndex((e) => e?.promptId === promptId && isPrompt(e)) : -1;
  if (start < 0 && promptId) start = entries.findIndex((e) => e?.promptId === promptId);
  if (start < 0) start = entries.findLastIndex(isPrompt);
  const turn: Turn = { toolCalls: [], finalText: '', steered: false };
  if (start >= 0) turn.prompt = textOf(entries[start]?.message?.content);
  // A Grunt's or background command's notice opens a prompt of its own in the turn that started it, so that turn's hand-off (#3016) and its failed try at a card (#3212) count.
  let from = start;
  while (from > 0 && isNotification(textOf(entries[from]?.message?.content))) from = entries.slice(0, from).findLastIndex(isPrompt);
  if (wentThrough(entries.slice(Math.max(from, 0) + 1))) turn.handedOff = true;
  if (cardToolsDown(entries.slice(Math.max(from, 0) + 1))) turn.cardsDown = true;
  let waiting = 0;
  const requestCalls = new Set<string>();
  for (const e of entries.slice(Math.max(start, 0) + 1)) {
    if (e?.isSidechain) continue;
    // A contraption_request whose answer says Citadel posted its request card (#2551): a listing, a cancel or an app's instant answer posts none.
    if (e?.type === 'user' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type === 'tool_result' && requestCalls.has(String(b.tool_use_id)) && /posted a request card/.test(typeof b.content === 'string' ? b.content : textOf(b.content))) turn.requested = true;
      }
    }
    if (e?.type === 'assistant') {
      // A usage-limit or API error, written by Claude Code itself: the turn was cut short, not ended.
      if (e.isApiErrorMessage || e.message?.model === '<synthetic>') {
        turn.steered = true;
        continue;
      }
      for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (b?.type === 'tool_use') {
          turn.toolCalls.push(String(b.name ?? ''));
          if (/(^|__)contraption_request$/.test(String(b.name ?? ''))) requestCalls.add(String(b.id));
          if (b.name === 'Bash' && typeof b.input?.command === 'string') (turn.commands ??= []).push(b.input.command);
          if (/(^|__)set_thread_status$/.test(String(b.name ?? '')) && typeof b.input?.title === 'string' && b.input.title.trim()) turn.titled = true;
          if (/(^|__)ask_question$/.test(String(b.name ?? ''))) {
            const qs = Array.isArray(b.input?.questions) ? b.input.questions : [];
            const parts = qs.flatMap((q: AskedQuestion | null) => [q?.question, ...(Array.isArray(q?.options) ? q.options.map((o: { description?: unknown } | null) => o?.description) : [])]).filter((t: unknown) => typeof t === 'string');
            if (parts.length) turn.cardText = `${turn.cardText ?? ''}\n${parts.join('\n')}`;
          }
        } else if (b?.type === 'text' && String(b.text ?? '').trim()) turn.finalText = String(b.text);
      }
    } else if (e?.type === 'attachment' && e.attachment?.type === 'queued_command') {
      // A message passed in mid-turn: a steer, unless it is a Grunt's or a job's finish notice.
      if (!isNotification(textOf(e.attachment.prompt))) turn.steered = true;
    } else if (e?.type === 'queue-operation' && !isNotification(String(e.content ?? ''))) {
      // A message that arrived after the last tool call waits in the queue for the next prompt.
      if (e.operation === 'enqueue') waiting++;
      else if (e.operation === 'dequeue' || e.operation === 'remove') waiting = Math.max(0, waiting - 1);
    } else if (isPrompt(e)) {
      const text = textOf(e.message?.content);
      if (/^\[Request interrupted/.test(text.trim()) || (promptId && e.promptId && e.promptId !== promptId)) turn.steered = true;
    }
  }
  if (waiting > 0) turn.steered = true;
  return turn;
}

/** A line of the final text that heads or leads in a proposal: a heading, a bold line or a lead-in before a colon. */
export function proposalLine(text: string): string | null {
  const word = /propos|recommend|next steps?\b|follow[- ]?ups?\b/i;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^#{1,6}\s/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line) || /^__[^_]+__:?$/.test(line);
    // The bold may close after the colon: "**Follow-ups:** do X" (#3137).
    const leadIn = line.match(/^(?:[-*]\s+)?([^:]{1,80}):[*_]*(?:\s|$)/)?.[1] ?? null;
    // A link to a proposal doc ([Proposal: X](path)) shares it rather than proposing work in prose.
    if (line.startsWith('[')) continue;
    // A report's own "Not fixed …:" and "Risk …:" lines list what was left and why, often naming follow-ups (#3100).
    if ((heading || leadIn !== null) && /^[-#*_\s]*(?:not fixed\b|risk\s*(?:\([^)]*\))?\s*:)/i.test(line)) continue;
    // "Follow-ups: none." reports there is nothing to propose: only a bare none, nothing or no after the colon is excused.
    if (/^(?:[-*]\s+)?[^:]{1,80}:[*_\s]*(?:none|nothing|no)[*_\s]*[.!]?[*_\s]*$/i.test(line)) continue;
    if ((heading && word.test(line)) || (leadIn !== null && word.test(leadIn))) return line;
  }
  return null;
}

/** A markdown link to a contraption request's page: the one contraption_request hands back (`[Open the request in <app>](#/apps/<app>?to=…)`), or any link to an app's `…requests/rq_…` view (`#/` or the `/c/#/` form). */
const REQUEST_LINK = /\[Open the request in [^\]]+\]\((?:\/c\/)?#\/apps\/[^)\s]*\?to=[^)\s]+\)|\]\((?:\/c\/)?#\/apps\/[\w.-]+\?to=[^)\s]*requests%2Frq_[0-9a-z]+[^)\s]*\)/i;

const BY_HAND = /^(?:you\s+(?:to|must|need to|can)\s+|please\s+|then\s+|and\s+)*(?:do|run|restart|reboot|paste|install|open|click|press|flip|copy|type|sign in|log in|plug|power|enable|disable|toggle|start|stop|upload|download|send me|tell me|hold)\b/i;

/** The clause of the final `**Needs from you:**` line that asks a person to act by hand (do, run, paste, restart ...), or null. */
export function byHandAsk(text: string): string | null {
  const m = text.match(/^\**Needs from you:?\**:?\**[ \t]*(.+)$/im);
  if (!m) return null;
  // "nothing" heads a line that asks for nothing; what follows is optional.
  if (/^\**\s*(?:nothing|none|no one|n\/a)\b/i.test(m[1])) return null;
  for (const clause of m[1].replace(/\*+/g, '').split(/[;,:.]\s+|\s+(?:then|and)\s+|[;,]$/)) {
    if (BY_HAND.test(clause.trim())) return m[1].trim();
  }
  return null;
}

/** The closing `**Needs from you:**` line's text, or null when the reply has none. */
const needsLine = (text: string): string | null => text.match(/^\**Needs from you:?\**:?\**[ \t]*(.+)$/im)?.[1] ?? null;

/** The card shape the turn's scheme-refs snapshot holds (src/card-links.ts CardLink), the fields this check reads. */
type OwnCard = { minion?: number | null; href?: string; label?: string };

/**
 * The closing line says nothing is needed (nothing, none, no one, n/a) while this minion has cards of its own still
 * waiting (#2760; Peek #1384 said "nothing" over three open ones and sat until Josh asked): a hit naming each card
 * with its link, or null. A line that links one of them passes; so does a turn that called settle_question, since
 * the snapshot refreshes a moment after a settle. `cards` are this minion's own, from the scheme-refs snapshot.
 */
export function openCardsClosing(text: string, cards: OwnCard[], settledThisTurn = false): string | null {
  const line = needsLine(text);
  if (line === null || settledThisTurn || !cards.length) return null;
  if (!/^\**\s*(?:nothing|none|no one|n\/a)\b/i.test(line)) return null;
  if (cards.some((c) => c.href && new RegExp(`\\?e=${/\?e=(\d+)$/.exec(c.href)?.[1]}(?!\\d)`).test(line))) return null;
  return cards.map((c) => `${c.label ?? 'a card'} (${c.href})`).join('; ');
}

/** This minion's own open cards from the turn's scheme-refs snapshot (CITADEL_SCHEME_REFS), [] when it can't be read. Minions only: a Taskmaster has no Needs line. */
function ownOpenCards(env: NodeJS.ProcessEnv): OwnCard[] {
  const file = env.CITADEL_SCHEME_REFS;
  const self = Number(env.COORDINATOR_NUMBER);
  if (!file || env.COORDINATOR_ROLE !== 'thread' || !Number.isInteger(self)) return [];
  try {
    const refs = JSON.parse(readFileSync(file, 'utf8')) as { cards?: OwnCard[] };
    return (refs.cards ?? []).filter((c) => c.minion === self);
  } catch {
    return [];
  }
}

/** A final text that is only KEEP or a full stop: a side turn's whole answer, with nothing to add a status line to. */
const isBareReply = (text: string) => /^(?:KEEP|\.)[.!\s]*$/i.test(text.trim());

/** The checks a turn fails, as retro-log details (`thin last message · …`); empty when it passes. */
export function answerCheck(turn: Turn): string[] {
  if (turn.steered) return [];
  const text = turn.finalText.trim();
  const quote = `"${text.replace(/\s+/g, ' ').slice(0, 120)}"`;
  const hits: string[] = [];
  // A bare KEEP (the card-review side turn's answer) and a turn whose last call is fresh_session (the handoff is the answer) are not thin.
  const thinExempt = isBareReply(text) || /(?:^|__)fresh_session$/.test(turn.toolCalls[turn.toolCalls.length - 1] ?? '');
  if (!thinExempt && turn.toolCalls.length >= MIN_TOOL_CALLS && (text.length < MIN_ANSWER_CHARS || /:[*_]*$/.test(text))) {
    hits.push(`thin last message · ${turn.toolCalls.length} tool calls · ${quote}`);
  }
  // A link to a card (#/p/2/t/475?e=399793) means the proposal already has one, maybe from an earlier turn.
  const acted = /\]\(#\/p\/\d+\/t\/\d+\?e=\d+\)/.test(text) || turn.toolCalls.some(isAction);
  const proposed = acted || turn.cardsDown ? null : proposalLine(text);
  // The matched line comes first: the opening alone (120 characters) hides which line fired.
  if (proposed) hits.push(`proposal without a card · matched "${proposed.slice(0, 120)}" · ${quote}`);
  // A by-hand step is a card too (Cara, 2026-11-29, #2474): only a card lands in her Needs-you list.
  // A contraption_request is one too (#2551): Citadel posts its request card and Needs-you row, so a call this turn that posted one, or a link to the request's page it returned, counts.
  const cardPosted = /\]\(#\/p\/\d+\/t\/\d+\?e=\d+\)/.test(text) || REQUEST_LINK.test(text) || turn.toolCalls.some((n) => /(^|__)(ask_question|ask_steps|propose_[a-z_]+)$/.test(n)) || turn.requested === true;
  const byHand = cardPosted || turn.cardsDown ? null : byHandAsk(text);
  if (byHand) hits.push(`by-hand ask without a card · matched "${byHand.slice(0, 120)}" · ${quote}`);
  const placeholder = placeholderInCommand(text) ?? (turn.cardText ? placeholderInCommand(turn.cardText) : null);
  if (placeholder) hits.push(`placeholder in a command · "${placeholder.slice(0, 120)}"`);
  return hits;
}

const SHELL_TAGS = new Set(['powershell', 'powershell-admin', 'wsl', 'fish', 'bash', 'cmd', 'sh', 'zsh', 'pwsh']);
// `<name ...>`: not a redirect (`<file >out`, `2>&1`, `<<EOF`): the `<` follows no `<` or word character, and the `>` follows no space or digit.
const PLACEHOLDER = /(?<![<\w])<[A-Za-z][^<>\n]*[^<>\s\d]>/;

/** The first `<placeholder>` in a fenced block tagged with a shell, as its line, or null. */
export function placeholderInCommand(text: string): string | null {
  const fence = /^[ \t]*```([\w-]+)[^\n]*\n([\s\S]*?)^[ \t]*```/gm;
  for (const m of text.matchAll(fence)) {
    if (!SHELL_TAGS.has(m[1].toLowerCase())) continue;
    for (const line of m[2].split('\n')) if (PLACEHOLDER.test(line)) return line.trim();
  }
  return null;
}

// The live-claim check (#1113): a sentence stating live state (a minion's, CI's, a deploy's, a person's turn)
// in a turn that read none of it. The shapes come from the replies struck in the week to 2026-11-19.
// Another minion's state: "#1002 has been live since 20:18", "#993 is sealed". The one shape sent back (Josh, 2026-11-26).
const MINION_STATE =
  /#\d{2,5}\b[^.?!\n]{0,40}?\b(?:is|was|are|has(?: been)?|have(?: been)?|'s|isn't|aren't|hasn't|haven't|never|already|still)\s+(?:now\s+|already\s+|still\s+|not\s+|been\s+)?(?:live|shipped|landed|deployed|merged|parked|sealed|running|idle|closed|done|blocked|stuck|waiting|ready|green|red|failed|failing)\b/i;
// A person's turn: "waiting on you", "it needs your go" (#1507's to send back, src/link-check.ts).
const PERSON_WAIT = /\b(?:waits?|waiting|blocked)\s+on\s+(?:you\b|your\b|Cara\b|Josh\b)|\bneeds? (?:your|Cara's|Josh's) (?:go|answer|pick|OK)\b/i;
const LIVE_CLAIMS = [
  MINION_STATE,
  // CI, runners, jobs and lands with a result: "the last four lands all failed", "the test job never got a runner".
  /\b(?:CI|runs?|runners?|jobs?|lands?|landings?|workflows?|queue|checks?)\b[^.?!\n]{0,50}?\b(?:failed|fails|failing|passed|passes|passing|green|red|queued|stuck|cancell?ed|never got|timed out|hung|hangs|finished|is busy|are busy|waits? its turn|still running|still in the queue)\b/i,
  /\b(?:flaky|broken|offline|busy)\s+(?:runner|machine|box|CI)\b/i,
  /\b(?:machine|box|runner)\b[^.?!\n]{0,60}?\b(?:isn't|is not|is|are|aren't)\s+(?:lent|online|offline|down|connected|free)\b/i,
  // Deploys and live-ness: "is live", "live since", "isn't actually taking effect".
  /\b(?:is|are|went|been|isn't|aren't|not|now)\s+live\b|\blive (?:since|now)\b|\btaking effect\b|(?:\b(?:was|were|got|is|are|been|now)\s+|'(?:re|s)\s+(?:now\s+)?)(?:deployed|restarted)\b/i,
  // Someone else's moves: "Josh's Taskmaster started that build", "the Taskmaster closed #12".
  /(?<!\b(?:the|a|an)\s)\b(?:started|closed|stopped|parked|unparked|sealed|unsealed)\s+(?:#\d+|(?:that|the|this) build|Build \d+)/i,
  PERSON_WAIT,
];
// Hedged, future or conditional sentences claim nothing now.
const HEDGE = /\b(?:I think|probably|likely|maybe|might|may|guess|not sure|I don't know|seems?|looks like|once|if|until|when|after|before|unless|will|would|could|expect)\b/i;
// Calls that read live state: the facts tool, a minion or the minions list, the database, CI, machines, a Grunt,
// and the turn's own starts and deploys ("#625 is running now" right after starting it).
const READS = /(?:^|__)(?:live_facts|read_ticket|read_minion|list_tickets|host_check|ci_runners|ci_files|ci_status|job_status|check_machine|list_machines|contraption_read|hand_off_land|land|create_ticket|deploy_contraption)$|^(?:Agent|Task)$/;
const READ_COMMANDS = /\b(?:git|gh|sqlite3|curl|journalctl|systemctl|ci-failures|citadel-[\w-]+|ss|ps|pgrep|uptime|free|df|nproc|land\.sh|deploy\.sh)\b/;

/** The sentences of `text` that state live state, outside code, quotes and comments; hedged ones and questions left out. */
export function liveClaims(text: string): string[] {
  const prose = text
    .replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/`[^`\n]*`/g, '`…`')
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n');
  const out: string[] = [];
  for (const raw of prose.split(/(?<=[.!?])\s+|\n+/)) {
    const s = raw.replace(/~~[^~]*~~/g, '').trim();
    // A question, a hedge, or the turn's own act ("I started #630") claims nothing about someone else's state.
    if (!s || s.endsWith('?') || HEDGE.test(s) || /^(?:[-*]\s+)?(?:I|I've|I'm|I'll|We|We've)\b/.test(s)) continue;
    if (LIVE_CLAIMS.some((re) => re.test(s))) out.push(s);
  }
  return out;
}

/** The parts of a prompt Citadel, GitHub, a Taskmaster or a minion wrote (`[Citadel]:`, `[#N title]:`, a quoted Taskmaster), not a person's words. */
function toldBy(prompt: string): string {
  return prompt
    .split(/^(?=\[[^\]\n]+\]:)/m)
    .filter((b) => /^\[(?:System|Citadel|GitHub|Taskmaster|#\d)/.test(b) || b.includes('(Quoted from '))
    .join('\n');
}
const numbers = (s: string) => new Set(s.match(/#\d{2,5}\b/g) ?? []);

/**
 * The live-claim check's hits for a turn that read no live state. Another minion's state (not `own`, the turn's own
 * minion number, whose ship Citadel tells it) is a `minion-state claim`, sent back (REFUSED); the rest only count.
 */
export function liveClaimCheck(turn: Turn, own?: string): string[] {
  if (turn.steered) return [];
  if (turn.toolCalls.some((n) => READS.test(n)) || (turn.commands ?? []).some((c) => READ_COMMANDS.test(c))) return [];
  // A claim the prompt's own notes or a minion's report state (#655 is live, CI passed) passes them on; a person's question doesn't.
  const told = toldBy(turn.prompt ?? '');
  const toldNumbers = numbers(told);
  const toldLive = LIVE_CLAIMS.some((re) => re.test(told));
  const passedOn = (s: string) => toldLive && [...numbers(s)].every((n) => toldNumbers.has(n));
  return liveClaims(turn.finalText)
    .filter((s) => !passedOn(s))
    .slice(0, 3)
    .map((s) => `${minionState(s, own) ? 'minion-state' : 'live-state'} claim without a read · "${s.replace(/\s+/g, ' ').slice(0, 160)}"`);
}

/** A sentence stating another minion's state: right 39 times in 43 in the week to 2026-11-26 (reports/live-claim-check-2026-11-19.md). */
function minionState(s: string, own?: string): boolean {
  if (!MINION_STATE.test(s) || PERSON_WAIT.test(s)) return false;
  return [...numbers(s)].some((n) => n !== `#${own}`);
}

// The minion checks (#1154). The trailer as src/status-trailer.ts reads it: only at the very end, its body can't cross a `-->`.
const STATUS_TRAILER = /<!--\s*status:\s*((?:(?!-->)[\s\S])*?)\s*-->`?\s*$/;
const SHIP = /(?:^|__)(?:hand_off_land|land)$/;

/** A final reply with no status line, or one src/status-trailer.ts would ignore. */
export function statusLineCheck(turn: Turn): string[] {
  const text = turn.finalText.trimEnd();
  // No closing text at all is the thin-message check's to count, not a missing line's.
  if (turn.steered || !text) return [];
  // A turn that handed off or closed ends on a short reply the server follows up itself, and a bare KEEP has no state to give.
  if (isBareReply(text) || turn.handedOff) return [];
  const m = STATUS_TRAILER.exec(text);
  if (!m) return [`no status line · "…${text.replace(/\s+/g, ' ').slice(-80)}"`];
  try {
    const v = JSON.parse(m[1]);
    if (v === null || (v && typeof v === 'object' && !Array.isArray(v) && ['state', 'note', 'replies'].some((k) => k in v))) return [];
  } catch {
    // Not JSON: unreadable.
  }
  return [`unreadable status line · "${m[1].replace(/\s+/g, ' ').slice(0, 80)}"`];
}

/** The turn's title (CITADEL_MINION_TITLE, as it started) is still the opening words of its prompt, and the turn set none. */
export function titleCheck(turn: Turn, title: string | undefined): string[] {
  if (turn.steered || turn.titled || !title) return [];
  // provisionalTitle (src/routes/projects.ts) cuts near 40 characters and adds `…`.
  const stem = title.replace(/…$/, '').replace(/\s+/g, ' ').trim();
  if (stem.length < 8) return [];
  const prompt = (turn.prompt ?? '').replace(/\s+/g, ' ').trim();
  // The first message opens the prompt, or follows its sender's tag ("[Josh]: "); a later turn's prompt doesn't, so only the first turn counts.
  return prompt.startsWith(stem) || prompt.includes(`]: ${stem}`) ? [`title still the opening words · "${title.slice(0, 80)}"`] : [];
}

/**
 * A turn that handed off a ship (hand_off_land or land) in a session with no self-review in it: no Skill call to
 * self-review and no reviewer Grunt, before or after the hand-off (a low-risk ship is reviewed while it ships).
 * shortcut: any review in the session counts, so a second ship after more edits passes; tighten if the digest shows it.
 */
export function shipReviewCheck(turn: Turn, transcript: string): string[] {
  if (turn.steered || !turn.toolCalls.some((n) => SHIP.test(n))) return [];
  for (const raw of transcript.split('\n')) {
    if (!raw.includes('"tool_use"')) continue;
    let e: TranscriptEntry | null;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    for (const b of Array.isArray(e?.message?.content) ? e.message.content : []) {
      if (b?.type !== 'tool_use') continue;
      if (b.name === 'Skill' && /(?:^|:)self-review$/.test(String(b.input?.skill ?? ''))) return [];
      if ((b.name === 'Agent' || b.name === 'Task') && /(?:^|:)reviewer$/.test(String(b.input?.subagent_type ?? ''))) return [];
    }
  }
  return ['ship with no self-review'];
}

/** The text of a `Process:` line (self-review's last line) at the start of a line, or null for none or no such line. */
export function processLine(text: string): string | null {
  const m = text.match(/^Process:[ \t]*(.*\S)[ \t]*$/m);
  return m && !/^none\b\.?$/i.test(m[1]) ? m[1] : null;
}

/** The shapes whose stop is sent back, once per prompt. */
const REFUSED = /^(?:proposal without a card|by-hand ask without a card|minion-state claim without a read|closing line says nothing)/;

/**
 * Runs the checks for one Stop of a Citadel turn and logs each hit; returns the hits.
 * job-check.ts calls it, only for a stop it lets through: a refused stop isn't the turn's end.
 * `refusal` (job-check.ts passes it) lets a REFUSED shape send the stop back, once per prompt.
 */
export function answerHook(input: HookInput, env = process.env, refusal?: { stateDir?: string; out: { block?: string } }): string[] {
  const role = env.COORDINATOR_ROLE;
  if (role !== 'thread' && role !== 'coordinator') return [];
  let turn: Turn = { toolCalls: [], finalText: '', steered: false };
  const transcript = input?.transcript_path ? readFileSync(input.transcript_path, 'utf8') : '';
  if (transcript) turn = readTurn(transcript, input.prompt_id ?? undefined);
  // A late wake while its ship is in line (#3016): the server keeps the minion's state until that ends, and drops a status line's.
  if (env.CITADEL_SHIP_IN_LINE) turn.handedOff = true;
  // Claude Code's own copy of the last message beats the transcript, which may not be flushed yet.
  if (typeof input?.last_assistant_message === 'string' && input.last_assistant_message.trim()) turn.finalText = input.last_assistant_message;
  const hits = [...answerCheck(turn), ...liveClaimCheck(turn, env.COORDINATOR_NUMBER)];
  if (!turn.steered && role === 'thread') {
    const open = openCardsClosing(
      turn.finalText,
      ownOpenCards(env),
      turn.toolCalls.some((n) => /(^|__)settle_question$/.test(n)),
    );
    if (open) hits.push(`closing line says nothing with cards open · ${open}`);
  }
  if (role === 'thread') hits.push(...statusLineCheck(turn), ...titleCheck(turn, env.CITADEL_MINION_TITLE), ...shipReviewCheck(turn, transcript));
  const refuse = refusal ? refusalFor(input, hits, refusal.stateDir ?? join(tmpdir(), 'citadel-kit')) : null;
  for (const hit of hits) {
    if (refuse && REFUSED.test(hit)) {
      note(input, 'refused stop', hit, env);
      refusal!.out.block = refuse;
    } else if (!refuse) note(input, 'would refuse', hit, env); // a stop sent back is judged again when it ends
  }
  // self-review's Process: line goes to the log for the process digest, whatever the checks said.
  const process = turn.steered ? null : processLine(turn.finalText);
  if (process && !refusal?.out.block) note(input, 'process', process, env);
  return hits;
}

/** The reason to send this stop back for, the first time this prompt hits a REFUSED shape; else null. Without a prompt id, only a first stop. */
function refusalFor(input: HookInput, hits: string[], stateDir: string): string | null {
  if (!hits.some((h) => REFUSED.test(h))) return null;
  const prompt = input?.prompt_id ?? null;
  const file = join(stateDir, `answer-${String(input?.session_id ?? 'unknown').replace(/[^\w.-]/g, '_')}.json`);
  if (!prompt && input?.stop_hook_active) return null;
  try {
    if (prompt && JSON.parse(readFileSync(file, 'utf8')).prompt === prompt) return null;
  } catch {
    // Nothing refused yet this session.
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ prompt }));
  } catch {
    return null; // no marker to stop a second refusal: let the turn end
  }
  const why: string[] = [];
  if (hits.some((h) => h.startsWith('proposal without a card'))) why.push(PROPOSAL_WHY);
  if (hits.some((h) => h.startsWith('by-hand ask'))) why.push(BY_HAND_WHY);
  const open = hits.find((h) => h.startsWith('closing line says nothing'));
  if (open) why.push(OPEN_CARDS_WHY.replace('$CARDS', open.slice(open.indexOf('·') + 2)));
  const state = hits.find((h) => h.startsWith('minion-state claim'));
  if (state) why.push(STATE_WHY.replace('$CLAIM', state.slice(state.indexOf('"'))));
  return `[citadel answer check] ${why.join(' ')}`;
}

const PROPOSAL_WHY =
  'Your reply proposes work (a proposal, recommendation, next steps or follow-ups) and no card, plan or message to the Taskmaster went with it. ' +
  "Post the choice as an ask_question card (a plan as propose_plan; a handoff as a message to the Taskmaster), one option per proposal with your pick marked, then write the reply again with the card's link. " +
  'If nobody has a choice to make (a report that only lists what was done), write the reply again without the proposal wording.';
const BY_HAND_WHY =
  'Your closing "Needs from you" line asks a person to do something by hand, and no card went with it, so it never reaches their Needs-you list or notifies them. ' +
  "Post the step as an ask_question card (options: Doing it now, Later, Can't), or two steps or more as one ask_steps card, then write the reply again with the card's link. " +
  "When the step is in an app (a clip, a capture, a log from a contraption), ask with contraption_request instead: Citadel posts its card and Needs-you row, so don't post a card of your own; paste the request link it returns. " +
  'If nobody has to act (it is live, or only a read), write the closing line as nothing, or as the read.';
const OPEN_CARDS_WHY =
  'Your closing "Needs from you" line says nothing is needed, but these cards of yours are still open: $CARDS. ' +
  "Settle each one that is answered, replaced or no longer wanted with settle_question (a person who typed their answer didn't click it), or name the card in the closing line, as a link, as what the person has to answer. Then write the reply again.";
const STATE_WHY = "Your reply states another minion's state ($CLAIM) and this turn read none of it, so it comes from memory or an earlier reply. " + 'Call live_facts for that minion (read_ticket or list_tickets count too), then write the reply again from what it says now.';
