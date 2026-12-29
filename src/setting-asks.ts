// A card that asks a person to change a Citadel setting by hand, with no link to the spot, goes back to its author before
// anyone sees it (#3107; Cara, 2026-12-29: "A card like this should always include a link to the spot to make the change,
// or better yet a button to just do it"). ask_question and ask_steps cards; the by-hand check in kit/hooks/answer-check.ts
// already turns an ask in a reply into a card. Kept narrow: an instruction and one of Citadel's own places in the same
// sentence. Over the 944 cards of Dec 1 to 29, 2026 it caught 5, all real asks.
import { createHash } from 'node:crypto';
import type { Store, TicketFields } from './db.ts';
import { HttpError } from './http.ts';

const TO = String.raw`\s*(?:→|->|›|>)\s*`;
/** Each job a computer does, by the words its row carries, and the name its ?show= link starts with. */
const JOBS: Record<string, string> = { 'Tools and folders': 'tools', 'Windows screen': 'screen', 'CI runners': 'ci', 'Minion turns': 'turns', 'GPU jobs': 'gpu', Builds: 'builds' };
const JOB = `(?:${Object.keys(JOBS).join('|')})`;
/** The settings pages a card names as "Settings → <page>", and each one's route. */
const PAGES: Record<string, string> = { 'Your account': 'account', Notifications: 'notifications', Usage: 'usage', Members: 'members', People: 'people', 'Citadel-wide': 'app-instructions', 'My instructions': 'my-instructions' };
const PLACE = new RegExp(String.raw`\bMachines (?:page|tab)\b|\bMachines${TO}|(?<!\b(?:a|an|new) )\b${JOB}["”']* (?:chip|part|row|switch)\b|\bMinion rules\b|\bCitadel(?:['’]s)? settings\b|\bOrders${TO}|\bSettings${TO}(?:Machines|${Object.keys(PAGES).join('|')})\b`);
const DO = String.raw`(?:open|click|press|tick|untick|flip|switch|turn|toggle|set|add|remove|pick|choose|change|sign in|link|go to|resume|pause|lend|enable|disable)`;
// An order (it opens the sentence, or follows a comma, "then" or "and"), an ask ("can you sign in"), or who does it ("William opens").
const ORDER = new RegExp(String.raw`(?:^|, |\b[Tt]hen |\band |^[^.:]{0,40}: )(?:please |now |first )?${DO}\b|(?<!\b(?:when|if|once|after|where|so) )\b(?:you|please)(?: to| need to| have to| must)? ${DO}\b`, 'i');
const THEY_DO = /^(?:[^.:]{0,40}: )?(?!It |This |That )[A-Z]\w+ (?:opens|clicks|presses|ticks|switches|turns|adds|links) /;
const OTHER_SETTINGS = /\b(?:Windows|Android|iPhone|phone's|GitHub|Discord)(?:['’]s)? settings\b/i;
const SOME_APP = /\b(?:the|your|its) (?:[\w-]+ )?(?:app|phone)\b/i;
/** Names Citadel, or a place only Citadel has: then "the app" and "your phone" are where it is open, not another app. */
const OURS = new RegExp(String.raw`\bCitadel\b|\bMachines\b|\b${JOB}\b|\bMinion rules\b`);
/** A markdown link that lands on the spot `sentence` names: a job's marked row, one computer, a settings page, else any page of Citadel's or a marked part of a chat. */
const spotFor = (sentence: string): RegExp => {
  const link = (rest: string) => new RegExp(String.raw`\]\([^)\s]*#/p/\d+/${rest}\)`);
  const jobs = Object.keys(JOBS).filter((j) => new RegExp(String.raw`\b${j}\b`).test(sentence));
  if (jobs.length) return link(String.raw`machines/([a-z0-9-]+)\?show=(?:${jobs.map((j) => JOBS[j]).join('|')})-\1`);
  // A computer that isn't there yet has no page of its own.
  if (/\bMachines\b/.test(sentence)) return link(/\bconnect\b|\b(?:new|add (?:a|an|another|your)) (?:computer|machine|token)\b/i.test(sentence) ? String.raw`machines\b[^)\s]*` : String.raw`machines/[a-z0-9-]+[^)\s]*`);
  const page = new RegExp(String.raw`\bSettings${TO}(${Object.keys(PAGES).join('|')})\b`).exec(sentence)?.[1];
  if (page) return link(String.raw`${PAGES[page]}(?:\?[^)\s]*)?`);
  return /\]\([^)\s]*#\/p\/\d+(?:\/(?!t\/)[a-z]|[^)\s]*\?show=)[^)\s]*\)/;
};

/** The sentence of a card's texts that sends a person to a Citadel setting, when no link in them lands there; else null. */
export function settingAsk(texts: string[]): string | null {
  for (const text of texts)
    for (const raw of text.split(/(?<=[.?!])\s+|\n+/)) {
      const s = raw.replace(/^(?:[-*]|\d+\.)\s+/, '').trim();
      if (PLACE.test(s) && (ORDER.test(s) || THEY_DO.test(s)) && !OTHER_SETTINGS.test(s) && (OURS.test(s) || !SOME_APP.test(s)) && !texts.some((t) => spotFor(s).test(t))) return s;
    }
  return null;
}

/** What a question card says to do: its questions and its options. */
export const questionTexts = (questions: { question: string; options: { label: string; description?: string }[] }[]): string[] => questions.flatMap((q) => [q.question, ...q.options.flatMap((o) => [o.label, o.description ?? ''])]);

/** Refused cards, by asker and a hash of the text, and whether each was sent again: the same one posts then, so a false alarm costs one call (and a twin refusal after it, none more). */
const refused = new Map<string, boolean>();
const REMEMBERED = 200;

/** Refuse a card that asks for a setting change with no way to get there, once. Both outcomes are counted (settings setting_ask:refused and :kept). */
export function checkSettingAsk(store: Store, ticket: TicketFields, texts: string[]): void {
  const hit = settingAsk(texts);
  if (!hit) return;
  const count = (what: 'refused' | 'kept') => {
    store.setSetting(`setting_ask:${what}`, (store.getSetting<number>(`setting_ask:${what}`) ?? 0) + 1);
    console.log(`setting-ask: ${what} #${ticket.number ?? ticket.id}`);
  };
  const card = `${ticket.id}:${createHash('sha256').update(texts.join('\n')).digest('hex')}`;
  const sentAgain = refused.get(card);
  if (sentAgain !== undefined) {
    if (!sentAgain) count('kept');
    refused.set(card, true);
    return;
  }
  refused.set(card, false);
  if (refused.size > REMEMBERED) refused.delete(refused.keys().next().value ?? '');
  count('refused');
  throw new HttpError(
    409,
    `Not posted: this card sends a person to find a Citadel setting ("${hit.slice(0, 200)}") with no button that changes it and no link to it. ` +
      'If it is what a computer lends or which jobs it does for this scheme (tools, screen, CI, turns, GPU, builds), post propose_machine_lend instead: its Approve makes the change. ' +
      'For any other Citadel setting, post propose_setting instead: list_settings has its key, and the card saves it or links to its exact spot. ' +
      "Where neither fits, put the spot's markdown link in the text: run `citadel-where <words>` (`citadel-where GPU jobs on <computer>` for a computer's job; list_machines prints each computer's link). " +
      'If it asks for no such change, send the same card again and it posts.',
  );
}
