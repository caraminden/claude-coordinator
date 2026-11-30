// Claude usage windows across accounts, pure so tests can load it. One rule for the bar and the tooltip's lines:
// a window past its reset counts as 0% used (the server's windowNow in src/account-pick.ts does the same).

/** @import { MeterWindow, UsageAccount } from './types/usage.js' */

/** @param {MeterWindow | null | undefined} w @param {number} now */
const live = (w, now) => w && (!w.resetsAt || w.resetsAt > now);
/** @param {MeterWindow | null | undefined} w @param {number} now */
const util = (w, now) => (live(w, now) ? Math.min(1, Math.max(0, /** @type {MeterWindow} */ (w).utilization)) : 0);

/** What a plan size is called (src/account-pick.ts PLAN_SIZES). @type {Record<number, string>} */
export const PLAN_NAMES = { 1: 'Pro', 5: 'Max 5x', 10: 'Max 10x', 20: 'Max 20x' };

/**
 * Each account's weight (#2486): its plan size, or while unknown the average of the known ones; all unknown, 1 each.
 * Twin of weights() in src/account-pick.ts, which the picker counts room with.
 * @param {(number | null | undefined)[]} sizes
 */
export function weights(sizes) {
  const known = sizes.filter((s) => typeof s === 'number' && s > 0);
  const avg = known.length ? /** @type {number[]} */ (known).reduce((x, y) => x + y, 0) / known.length : 1;
  return sizes.map((s) => (typeof s === 'number' && s > 0 ? s : avg));
}

/**
 * One window combined across a person's accounts (Cara, 2026-11-16: "just combine all accounts into a single bar"):
 * the average utilization weighted by plan size (Cara, 2026-11-29, picked "Weight by plan size"; #2486 weighs by the plan's
 * own multiple of Pro, so beside a Max 10x a fresh Max 5x is a third of the room, not a half). An account with no report, or whose window already reset, counts as 0%.
 * resetsAt is the soonest still-ahead reset. Null when no account has reported that window at all.
 */
/** @param {UsageAccount[]} accounts @param {'weekly' | 'session'} key @param {number} [now] */
export function combineWindows(accounts, key, now = Date.now()) {
  const ws = accounts.map((a) => a.usage?.[key]);
  if (!ws.some(Boolean)) return null;
  const resets = ws.filter((w) => /** @type {number} */ (w?.resetsAt) > now).map((w) => /** @type {number} */ (w?.resetsAt));
  const wt = weights(accounts.map((a) => a.size));
  const total = wt.reduce((x, y) => x + y, 0);
  return { utilization: ws.map((w, i) => util(w, now) * wt[i]).reduce((x, y) => x + y, 0) / total, resetsAt: resets.length ? Math.min(...resets) : null };
}

/** One account's tooltip line, on the same rule as the bar; ▸ marks where new minions start. */
/** @param {UsageAccount} a @param {boolean} current @param {number} [now] */
export function accountLine(a, current, now = Date.now()) {
  /** @param {MeterWindow | null | undefined} w */
  const pct = (w) => Math.round(util(w, now) * 100);
  const wk = a.usage?.weekly;
  const week = wk ? `week ${pct(wk)}%${live(wk, now) ? '' : ' (week reset, no turns since)'}` : 'no turns yet';
  const sess = a.usage?.session ? `, 5 hours ${pct(a.usage.session)}%` : '';
  // Two links to one Claude organization share one allowance (#1461), whatever their last readings say.
  const plan = a.size && PLAN_NAMES[a.size] ? ` (${PLAN_NAMES[a.size]})` : a.size ? ` (${a.size}× Pro)` : '';
  return `${current ? '▸ ' : ''}${a.label}${plan}: ${week}${sess}${a.same ? ` (the same Claude account as ${a.same})` : ''}`;
}
