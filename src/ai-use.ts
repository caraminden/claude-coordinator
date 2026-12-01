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

/** One AI's settings: unset means today's behaviour (reviews on, today's limits). */
export interface AiUseOne {
  /** false: self-review skips this AI's second opinion on this person's turns. */
  review?: boolean;
  /** Usage ceilings, percent used (1-100): past one, Citadel starts nothing more on this AI for this person until it resets. Claude and Codex: the 5-hour and weekly windows. */
  session?: number;
  week?: number;
  /** Gemini's one ceiling, for every /usage quota (Cara, 2026-12-01: "Session and weekly apart", Gemini one for all). */
  quota?: number;
}
export type Ceiling = 'session' | 'week' | 'quota';
/** Which ceilings each AI has. */
export const CEILINGS: Record<Ai, readonly Ceiling[]> = { claude: ['session', 'week'], codex: ['session', 'week'], gemini: ['quota'] };
export type AiUse = Partial<Record<Ai, AiUseOne>>;

export const aiUseKey = (uid: number) => `ai-use:user:${uid}`;

const NAMES: Record<Ai, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

/** A person's settings, every AI present (unset fields left out). */
export function aiUse(store: Settings, uid: number | null | undefined): AiUse {
  return (uid ? store.getSetting<AiUse>(aiUseKey(uid)) : null) ?? {};
}

/** Change one AI's settings from a request body; throws Error with what's wrong. Returns the whole of the person's. */
export function setAiUse(store: Settings, uid: number, body: unknown): AiUse {
  const b = (body ?? {}) as { ai?: unknown; review?: unknown } & Partial<Record<Ceiling, unknown>>;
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
  for (const c of ['session', 'week', 'quota'] as const) {
    if (!(c in b)) continue;
    if (!CEILINGS[ai].includes(c)) throw new Error(`${NAMES[ai]} has no ${c} ceiling: it has ${CEILINGS[ai].join(' and ')}`);
    const v = b[c];
    // null clears it, back to today's numbers.
    if (v === null) delete one[c];
    else if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100) one[c] = v;
    else throw new Error(`${c} must be a whole percent from 1 to 100, or null for today's numbers`);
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

const WINDOW: Record<Ceiling, string> = { session: '5-hour', week: 'weekly', quota: '' };

/** "your Codex weekly usage is 85%, past the 80% ceiling you set": why this person's work stays off that AI now. */
const pastText = (ai: Ai, c: Ceiling, used: number, max: number, name?: string) => `your ${name ? `${name.startsWith(NAMES[ai]) ? name : `${NAMES[ai]} ${name}`} quota` : `${NAMES[ai]} ${WINDOW[c]} usage`} is ${Math.round(used)}%, past the ${max}% ceiling you set (Settings → Your account → ${NAMES[ai]})`;

/** One Codex window as Citadel keeps it (src/codex.ts CodexUsage, the turn's rateLimits): resetsAt in seconds. */
interface CodexWindow {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

/** Which ceiling a Codex window answers to: a day or more is the weekly one, shorter the 5-hour. */
export const codexWindow = (w: { windowDurationMins?: number | null }): 'session' | 'week' => ((w.windowDurationMins ?? 0) >= 1440 ? 'week' : 'session');

/** Why this person's Codex is past a ceiling they set, or null (none set, under it, or that window has reset since). */
export function codexPast(use: AiUse | null | undefined, limits: { primary?: CodexWindow | null; secondary?: CodexWindow | null } | null | undefined, now = Date.now()): string | null {
  for (const w of [limits?.primary, limits?.secondary]) {
    if (!w || typeof w.usedPercent !== 'number' || (w.resetsAt && w.resetsAt * 1000 <= now)) continue;
    const c = codexWindow(w);
    const max = use?.codex?.[c];
    if (max != null && w.usedPercent >= max) return pastText('codex', c, w.usedPercent, max);
  }
  return null;
}

/** Why this person's Gemini is past their ceiling, or null: any /usage quota at it (Gemini's resets aren't known, #2583). */
export function geminiPast(use: AiUse | null | undefined, usage: { quotas: { name: string; usedPercent: number | null }[] } | null | undefined): string | null {
  const max = use?.gemini?.quota;
  const q = max == null ? null : usage?.quotas.find((q) => typeof q.usedPercent === 'number' && q.usedPercent >= max);
  return q ? pastText('gemini', 'quota', q.usedPercent!, max!, q.name) : null;
}

/** A person's Claude ceilings as account-pick's fractions, or undefined with none set (today's numbers). */
export function claudeCeiling(use: AiUse | null | undefined): { session?: number; week?: number } | undefined {
  const c = use?.claude;
  if (c?.session == null && c?.week == null) return undefined;
  return { ...(c.session != null ? { session: c.session / 100 } : {}), ...(c.week != null ? { week: c.week / 100 } : {}) };
}
