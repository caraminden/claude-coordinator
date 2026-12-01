// How Citadel may use each of a person's AIs (#2597). Cara, 2026-12-01: "I should be able to configure how my different
// AIs are used, a checkbox for automatic code reviews, and a threshold for how much of the usage limits citadel is
// allowed to spend". Each person's own, read only for their own turns. The review box gates self-review's second
// opinions (citadel-codex-review, citadel-gemini-review), which read it from the turn's Codex config at launch.
// No imports: the review drivers are pinned into each turn's folder with the ./ files they import (copyPinned).

/** The settings rows it reads and writes: the Store's own methods. */
interface Settings {
  getSetting<T>(key: string): T | null | undefined;
  setSetting(key: string, value: unknown): void;
  deleteSetting(key: string): void;
}

/** The AIs a person may sign in to. Claude has no review box: its reviewer is the one every ship needs (src/review-gate.ts). */
export const AIS = ['claude', 'codex', 'gemini'] as const;
export type Ai = (typeof AIS)[number];
/** The AIs whose second-opinion reviews a person can turn off. */
export const REVIEW_AIS = ['codex', 'gemini'] as const;
export type ReviewAi = (typeof REVIEW_AIS)[number];

/** One AI's settings: unset means today's behaviour (reviews on). */
export interface AiUseOne {
  /** false: self-review skips this AI's second opinion on this person's turns. */
  review?: boolean;
}
export type AiUse = Partial<Record<Ai, AiUseOne>>;

export const aiUseKey = (uid: number) => `ai-use:user:${uid}`;

const NAMES: Record<Ai, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

/** A person's settings, every AI present (unset fields left out). */
export function aiUse(store: Settings, uid: number | null | undefined): AiUse {
  return (uid ? store.getSetting<AiUse>(aiUseKey(uid)) : null) ?? {};
}

/** Change one AI's settings from a request body; throws Error with what's wrong. Returns the whole of the person's. */
export function setAiUse(store: Settings, uid: number, body: unknown): AiUse {
  const b = (body ?? {}) as { ai?: unknown; review?: unknown };
  if (!AIS.includes(b.ai as Ai)) throw new Error(`ai must be one of ${AIS.join(', ')}`);
  const ai = b.ai as Ai;
  const all = aiUse(store, uid);
  const one: AiUseOne = { ...all[ai] };
  if ('review' in b) {
    if (typeof b.review !== 'boolean') throw new Error('review must be true or false');
    if (!REVIEW_AIS.includes(ai as ReviewAi)) throw new Error(`${NAMES[ai]}'s review is the one every ship needs, so it can't be turned off`);
    if (b.review) delete one.review;
    else one.review = false;
  }
  const next = { ...all, [ai]: one };
  if (!Object.keys(one).length) delete next[ai];
  if (Object.keys(next).length) store.setSetting(aiUseKey(uid), next);
  else store.deleteSetting(aiUseKey(uid));
  return next;
}

/** Why self-review skips this AI's second opinion for the turn's person, or null: their review box is unticked. */
export function reviewOff(use: AiUse | null | undefined, ai: ReviewAi): string | null {
  return use?.[ai]?.review === false ? `this person turned off ${NAMES[ai]} for automatic code reviews (Settings → Your account → ${NAMES[ai]})` : null;
}

/**
 * The `use` a turn's Codex config carries, or nothing: on a turn that itself runs on Codex or Gemini, that AI's review
 * stays on whatever the box says, as it is the turn's only reviewer (src/review-gate.ts) and not a second opinion.
 */
export function turnUse(use: AiUse | null | undefined, runsOn: ReviewAi | null): { use?: AiUse } {
  const own = { ...use };
  if (runsOn && own[runsOn]) {
    const { review: _, ...rest } = own[runsOn];
    if (Object.keys(rest).length) own[runsOn] = rest;
    else delete own[runsOn];
  }
  return Object.keys(own).length ? { use: own } : {};
}
