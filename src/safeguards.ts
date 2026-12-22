// Claude's safeguards (#2815): what a turn's stream says when one flags a message, in words people read. Claude Code 2.1.354's own
// order, recorded against a stub API: it carries on once on the same model with a note (`refusal_retry`); flagged again, it moves to
// the category's fallback model (`model_refusal_fallback`) or, with none left, ends in an error (`model_refusal_no_fallback`, then a
// result with stop_reason "refusal"). A Grunt's leave no such event: only its task's error, its models, and the result's safety_stops.
import type { ClaudeEvent } from './claude-events.ts';
import { modelName } from './costs.ts';

/** `switched`: another model took over. `stopped`: none could, so it ended there. `cut`: a reply was cut off and the same model carried on. */
export type SafeguardOutcome = 'switched' | 'stopped' | 'cut';

export interface SafeguardHit {
  outcome: SafeguardOutcome;
  /** A Grunt's, so the turn itself went on. */
  grunt: boolean;
  /** Claude's word for the safeguard (`cyber`), null when it named none. */
  category: string | null;
  model: string | null;
  /** The model that took over. */
  to: string | null;
}

const CATEGORY: Record<string, string> = { cyber: 'cybersecurity', bio: 'biology', cryptanalysis: 'cryptanalysis', frontier_llm: 'AI development', reasoning_extraction: 'hidden reasoning', general_harms: 'general harms' };
/** The safeguard's name for people; one Anthropic adds later reads as its own word. */
export const categoryName = (c: string | null) => (c === null ? 'not named' : (CATEGORY[c] ?? c.replaceAll('_', ' ')));

const category = (c: unknown) => (typeof c === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(c) ? c : null);
const model = (m: unknown) => (typeof m === 'string' && /^[\w.[\]:@/-]{1,100}$/.test(m) ? m : null);

/** Claude Code's own lines about a stop, which the chat says in ours: its error in place of a reply, and its note to the model. */
export const isSafeguardEcho = (ev: ClaudeEvent) => (ev.type === 'assistant' && ev.message?.model === '<synthetic>' && ev.message.stop_reason === 'refusal') || (ev.type === 'user' && ev.refusal_retry === true);

/**
 * Reads one claude process's stream, in order, for what its safeguards did.
 * shortcut: a restart mid-turn forgets a cut-off reply or a Grunt's switch the turn's end would have told; keep them in the turn's saved state if the counts must be exact.
 */
export class SafeguardReader {
  /** The process was read from its start (not re-attached mid-turn), so its safety_stops can be told apart. */
  private whole = false;
  private begun = false;
  private main: string | null = null;
  /** A reply cut off that nothing has followed yet: the switch or stop it leads to is the one line. */
  private cut = false;
  private category: string | null = null;
  private stopped: boolean;
  /** Of the process's safety_stops, how many have been told or belong to one that was. */
  private told = 0;
  private gruntStopped = false;
  private gruntModels: string[] = [];

  /** `stopped`: this turn's stop was told already, before a restart lost the reader that told it. */
  constructor(stopped = false) {
    this.stopped = stopped;
  }

  read(ev: ClaudeEvent): SafeguardHit[] {
    if (ev.type === 'system') return this.system(ev);
    this.begun = true;
    if (ev.type === 'stream_event') {
      if (ev.event?.delta?.stop_reason === 'refusal') this.category = category(ev.event.delta.stop_details?.category);
    } else if (ev.type === 'user') {
      if (ev.refusal_retry === true) {
        this.cut = true;
        this.told++;
      }
      const used = typeof ev.tool_use_result === 'object' ? ev.tool_use_result?.modelsUsed : null;
      if (Array.isArray(used) && used.length > 1) this.gruntModels = used.filter((m) => model(m));
    } else if (ev.type === 'result') return this.result(ev);
    return [];
  }

  private system(ev: ClaudeEvent): SafeguardHit[] {
    if (ev.subtype === 'init') {
      this.whole ||= !this.begun;
      this.main = model(ev.model) ?? this.main;
    } else if (ev.subtype === 'model_refusal_fallback') {
      this.cut = false;
      this.told++;
      return [{ outcome: 'switched', grunt: false, category: category(ev.api_refusal_category), model: model(ev.original_model), to: (this.main = model(ev.fallback_model)) }];
    } else if (ev.subtype === 'model_refusal_no_fallback') {
      this.cut = false;
      this.stopped = true;
      this.told++;
      return [{ outcome: 'stopped', grunt: false, category: category(ev.api_refusal_category), model: model(ev.original_model), to: null }];
    } else if (ev.subtype === 'task_updated' && typeof ev.patch?.error === 'string') {
      // "Agent terminated early due to an API error: API Error: Opus 4.8's safeguards flagged this message. … Details: `[cyber]`"
      const said = /API Error: (?:(\w+) (\d+)(?:\.(\d+))?|[^\n]{1,60}?)'s safeguards flagged/.exec(ev.patch.error);
      if (!said) return [];
      this.gruntStopped = true;
      const id = said[1] ? `claude-${said[1].toLowerCase()}-${said[2]}${said[3] ? `-${said[3]}` : ''}` : null;
      return [{ outcome: 'stopped', grunt: true, category: category(/Details: `\[(\w+)\]`/.exec(ev.patch.error)?.[1]), model: id, to: null }];
    }
    return [];
  }

  private result(ev: ClaudeEvent): SafeguardHit[] {
    const hits: SafeguardHit[] = [];
    if (ev.is_error && ev.stop_reason === 'refusal' && !this.stopped) hits.push({ outcome: 'stopped', grunt: false, category: this.category, model: this.main, to: null });
    else if (this.cut) hits.push({ outcome: 'cut', grunt: false, category: this.category, model: this.main, to: null });
    const stops = Number(ev.safety_stops) || 0;
    // shortcut: a turn with both a stopped Grunt and a switched one tells only the first; count per task once Claude Code reports it.
    if (this.whole && stops > this.told && !this.gruntStopped && !hits.length) {
      const [from, to] = [this.gruntModels[0] ?? null, this.gruntModels.at(-1) ?? null];
      hits.push({ outcome: to ? 'switched' : 'cut', grunt: true, category: null, model: from, to });
    }
    this.told = Math.max(this.told, stops);
    this.cut = this.stopped = this.gruntStopped = false;
    this.category = null;
    this.gruntModels = [];
    return hits;
  }
}

const who = (c: string | null) => (c === null ? "Claude's safeguards" : `Claude's ${categoryName(c)} safeguard`);
const on = (m: string | null) => (m ? ` on ${modelName(m)}` : '');

/** What happened, in a line. `stays`: no model is picked for the chat, so Claude Code keeps its session on the new one. */
export function safeguardFact(h: SafeguardHit, stays = false): string {
  const to = h.to ? modelName(h.to) : 'another model';
  if (h.grunt) {
    if (h.outcome === 'stopped') return `${who(h.category)} stopped a Grunt${on(h.model)}. The turn went on without it.`;
    return h.outcome === 'switched' ? `${who(h.category)} flagged a Grunt${on(h.model)}, so ${to} took over for it.` : `${who(h.category)} cut off a Grunt's reply, and it carried on.`;
  }
  if (h.outcome === 'switched') return `${who(h.category)} flagged this turn${on(h.model)}, so ${to} took over.${stays ? ` This chat stays on ${to} until someone picks a model.` : ''}`;
  if (h.outcome === 'cut') return `${who(h.category)} cut off a reply${on(h.model)}. The same model carried on without it.`;
  return `${who(h.category)} stopped this turn${on(h.model)}, and no other model took over.`;
}

/** The chat's one line: what happened and, when it ended the turn, what to do. */
export const safeguardLine = (h: SafeguardHit, stays = false) => safeguardFact(h, stays) + (h.outcome === 'stopped' && !h.grunt ? " Citadel won't retry it: reword the ask or pick another model, then send a message." : '');

/** What an app's turn error says, for the person using it. */
export const safeguardAppLine = (h: SafeguardHit) => `${who(h.category)} stopped this reply${on(h.model)}, and no other model took over. Try asking it another way.`;
