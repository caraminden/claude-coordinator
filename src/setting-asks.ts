// A card that asks a person to change a Citadel setting by hand, with no link to the spot, goes back to its author before
// anyone sees it (#3107; Cara, 2026-12-29: "A card like this should always include a link to the spot to make the change,
// or better yet a button to just do it"). ask_question and ask_steps cards; the by-hand check in kit/hooks/answer-check.ts
// already turns an ask in a reply into a card. Kept narrow (measured on 4 weeks of cards in test/setting-asks.test.ts):
// it reads for an instruction and one of Citadel's own places in the same sentence.
import type { Store, TicketFields } from './db.ts';
import { HttpError } from './http.ts';

const TO = String.raw`\s*(?:→|->|›|>)\s*`;
const PLACE = new RegExp(String.raw`\bMachines page\b|\bMinion rules\b|\bCitadel(?:['’]s)? settings\b|\bOrders${TO}|\bSettings${TO}(?:Machines|Your account|Notifications|Usage|Members|Citadel-wide|My instructions)\b`);
const DO = String.raw`(?:open|click|press|tick|untick|flip|switch|turn|toggle|set|add|remove|pick|choose|change|sign in|link|go to|resume|pause|lend|enable|disable)`;
// An order (it opens the sentence, or follows a comma, "then" or "and"), an ask ("can you sign in"), or who does it ("William opens").
const ORDER = new RegExp(String.raw`(?:^|, |\b[Tt]hen |\band |^[^.:]{0,40}: )(?:please |now |first )?${DO}\b|(?<!\b(?:when|if|once|after|where|so) )\b(?:you|please)(?: to| need to| have to| must)? ${DO}\b`, 'i');
const THEY_DO = /^(?:[^.:]{0,40}: )?(?!It |This |That )[A-Z]\w+ (?:opens|clicks|presses|ticks|switches|turns|adds|links) /;
const OTHER_APP = /\b(?:Windows|Android|iPhone|phone's|GitHub|Discord)(?:['’]s)? settings\b/i;
/** A markdown link to a page of Citadel's, or to a marked part of a chat; a chat or a card alone is not the spot. */
const SPOT = /\]\([^)\s]*#\/p\/\d+(?:\/(?!t\/)[a-z]|[^)\s]*\?show=)[^)\s]*\)/;

/** The sentence of a card's texts that sends a person to a Citadel setting, when no link in the card goes there; else null. */
export function settingAsk(texts: string[]): string | null {
  if (texts.some((t) => SPOT.test(t))) return null;
  for (const text of texts)
    for (const raw of text.split(/(?<=[.?!])\s+|\n+/)) {
      const s = raw.replace(/^(?:[-*]|\d+\.)\s+/, '').trim();
      if (PLACE.test(s) && (ORDER.test(s) || THEY_DO.test(s)) && !OTHER_APP.test(s)) return s;
    }
  return null;
}

/** What a question card says to do: its questions and its options' descriptions. */
export const questionTexts = (questions: { question: string; options: { description?: string }[] }[]): string[] => questions.flatMap((q) => [q.question, ...q.options.map((o) => o.description ?? '')]);

/** Each asker's last refused card: the same one sent again posts, so a false alarm costs one call. */
const refused = new Map<number, string>();

/** Refuse a card that asks for a setting change with no way to get there, once. Both outcomes are counted (settings setting_ask:refused and :kept). */
export function checkSettingAsk(store: Store, ticket: TicketFields, texts: string[]): void {
  const hit = settingAsk(texts);
  if (!hit) return;
  const card = texts.join('\n');
  const again = refused.get(ticket.id) === card;
  const key = `setting_ask:${again ? 'kept' : 'refused'}`;
  store.setSetting(key, (store.getSetting<number>(key) ?? 0) + 1);
  console.log(`setting-ask: ${again ? 'kept' : 'refused'} #${ticket.number ?? ticket.id}`);
  if (again) return void refused.delete(ticket.id);
  refused.set(ticket.id, card);
  throw new HttpError(
    409,
    `Not posted: this card sends a person to find a Citadel setting ("${hit.slice(0, 200)}") with no button that changes it and no link to it. ` +
      'If it is what a computer lends or which jobs it does for this scheme (tools, screen, CI, turns, GPU, builds), post propose_machine_lend instead: its Approve makes the change. ' +
      "Otherwise put the spot's markdown link in the text: run `citadel-where <words>` (`citadel-where GPU jobs on <computer>` for a computer's job; list_machines prints each computer's link). " +
      'If it asks for no such change, send the same card again and it posts.',
  );
}
