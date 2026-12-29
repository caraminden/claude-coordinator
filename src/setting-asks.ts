// A card that asks a person to change a Citadel setting by hand, with no link to the spot, goes back to its author before
// anyone sees it (#3107; Cara, 2026-12-29: "A card like this should always include a link to the spot to make the change,
// or better yet a button to just do it"). ask_question and ask_steps cards; the by-hand check in kit/hooks/answer-check.ts
// already turns an ask in a reply into a card. Kept narrow: an instruction and one of Citadel's own places in the same
// sentence. Over the 944 cards of Dec 1 to 29, 2026 it caught 5, all real asks.
import type { Store, TicketFields } from './db.ts';
import { HttpError } from './http.ts';

const TO = String.raw`\s*(?:→|->|›|>)\s*`;
const JOB = String.raw`(?:Tools and folders|Windows screen|CI runners|Minion turns|GPU jobs|Builds)`;
const PLACE = new RegExp(String.raw`\bMachines (?:page|tab)\b|\bMachines${TO}|\b${JOB}["”']* (?:chip|part|row|switch)\b|\bMinion rules\b|\bCitadel(?:['’]s)? settings\b|\bOrders${TO}|\bSettings${TO}(?:Machines|Your account|Notifications|Usage|Members|People|Citadel-wide|My instructions)\b`);
const DO = String.raw`(?:open|click|press|tick|untick|flip|switch|turn|toggle|set|add|remove|pick|choose|change|sign in|link|go to|resume|pause|lend|enable|disable)`;
// An order (it opens the sentence, or follows a comma, "then" or "and"), an ask ("can you sign in"), or who does it ("William opens").
const ORDER = new RegExp(String.raw`(?:^|, |\b[Tt]hen |\band |^[^.:]{0,40}: )(?:please |now |first )?${DO}\b|(?<!\b(?:when|if|once|after|where|so) )\b(?:you|please)(?: to| need to| have to| must)? ${DO}\b`, 'i');
const THEY_DO = /^(?:[^.:]{0,40}: )?(?!It |This |That )[A-Z]\w+ (?:opens|clicks|presses|ticks|switches|turns|adds|links) /;
const OTHER_APP = /\b(?:Windows|Android|iPhone|phone's|GitHub|Discord)(?:['’]s)? settings\b|\b(?:the|your|its) (?:[\w-]+ )?(?:app|phone)\b/i;
/** A markdown link that lands on the spot `sentence` names: a job's marked row, one computer, else a page of Citadel's or a marked part of a chat. */
const spotFor = (sentence: string): RegExp => {
  if (new RegExp(`\\b${JOB}\\b`).test(sentence)) return /\]\([^)\s]*#\/p\/\d+\/machines\/[a-z0-9-]+\?show=[^)\s]+\)/;
  // A computer that isn't there yet has no page of its own.
  if (/\bMachines\b/.test(sentence) && !/\bconnect\b|\bnew (?:computer|machine|token)\b/i.test(sentence)) return /\]\([^)\s]*#\/p\/\d+\/machines\/[a-z0-9-]+[^)\s]*\)/;
  return /\]\([^)\s]*#\/p\/\d+(?:\/(?!t\/)[a-z]|[^)\s]*\?show=)[^)\s]*\)/;
};

/** The sentence of a card's texts that sends a person to a Citadel setting, when no link in them lands there; else null. */
export function settingAsk(texts: string[]): string | null {
  for (const text of texts)
    for (const raw of text.split(/(?<=[.?!])\s+|\n+/)) {
      const s = raw.replace(/^(?:[-*]|\d+\.)\s+/, '').trim();
      if (PLACE.test(s) && (ORDER.test(s) || THEY_DO.test(s)) && !OTHER_APP.test(s) && !texts.some((t) => spotFor(s).test(t))) return s;
    }
  return null;
}

/** What a question card says to do: its questions and its options. */
export const questionTexts = (questions: { question: string; options: { label: string; description?: string }[] }[]): string[] => questions.flatMap((q) => [q.question, ...q.options.flatMap((o) => [o.label, o.description ?? ''])]);

/** Each asker's last refused card: the same one sent again posts, so a false alarm costs one call (and a twin refusal after it, none more). */
const refused = new Map<number, { card: string; kept?: true }>();

/** Refuse a card that asks for a setting change with no way to get there, once. Both outcomes are counted (settings setting_ask:refused and :kept). */
export function checkSettingAsk(store: Store, ticket: TicketFields, texts: string[]): void {
  const hit = settingAsk(texts);
  if (!hit) return;
  const count = (what: 'refused' | 'kept') => {
    store.setSetting(`setting_ask:${what}`, (store.getSetting<number>(`setting_ask:${what}`) ?? 0) + 1);
    console.log(`setting-ask: ${what} #${ticket.number ?? ticket.id}`);
  };
  const last = refused.get(ticket.id);
  if (last?.card === texts.join('\n')) {
    if (!last.kept) count('kept');
    last.kept = true;
    return;
  }
  refused.set(ticket.id, { card: texts.join('\n') });
  count('refused');
  throw new HttpError(
    409,
    `Not posted: this card sends a person to find a Citadel setting ("${hit.slice(0, 200)}") with no button that changes it and no link to it. ` +
      'If it is what a computer lends or which jobs it does for this scheme (tools, screen, CI, turns, GPU, builds), post propose_machine_lend instead: its Approve makes the change. ' +
      "Otherwise put the spot's markdown link in the text: run `citadel-where <words>` (`citadel-where GPU jobs on <computer>` for a computer's job; list_machines prints each computer's link). " +
      'If it asks for no such change, send the same card again and it posts.',
  );
}
