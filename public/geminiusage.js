// A person's Gemini usage (#2583), as src/gemini.ts GeminiUsage keeps it: the quota lines of agy's /usage
// (percent used, and when each resets in agy's own words) and the last turn's tokens. Pure, so the tests can load it.

/** @import { GeminiUsage } from './types/usage.js' */

/** The fullest quota's percent, or null with none read yet. */
/** @param {GeminiUsage | null | undefined} usage */
export function geminiTop(usage) {
  const ps = (usage?.quotas ?? []).map((q) => q.usedPercent).filter(/** @returns {p is number} */ (p) => typeof p === 'number');
  return ps.length ? Math.round(Math.min(100, Math.max(0, ...ps))) : null;
}

/** One line a quota ("Weekly: 40%, resets Monday"), then the last turn's tokens. */
/** @param {GeminiUsage | null | undefined} usage */
export function geminiLines(usage) {
  const t = usage?.tokens;
  return [...(usage?.quotas ?? []).map((q) => `${q.name}: ${q.usedPercent == null ? '?' : `${Math.round(q.usedPercent)}%`}${q.resets ? `, resets ${q.resets}` : ''}`), ...(t ? [`Last turn: ${t.input + t.cacheRead} tokens in (${t.cacheRead} cached), ${t.output} out`] : [])];
}
