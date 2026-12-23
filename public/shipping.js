// A scheme's Shipping settings (#1043, Cara picked N1, N2 and N4 on 2026-11-19): how a change ships, from which risk
// label a person's go is needed, and what waits for a try. The server (routes, prompts, hand_off_land) and the Minion
// rules page both read this file, so the gate is decided in one place.

/** @typedef {[string, string][]} Options [value, what people read] pairs */

/** [value, what people read] for each setting, in the order the page shows them. */
/** @type {Options} */
export const SHIP_PATHS = [
  ['citadel', 'Citadel ships it'],
  ['pr-auto', 'Pull request, auto-merge when green'],
  ['pr-minion', 'Pull request, the minion merges when green'],
  ['pr-person', 'Pull request, a person merges'],
];
/** @type {Options} */
export const GO_FROM = [
  ['never', 'Never needed'],
  ['auto', 'By itself while healthy'],
  ['high', 'High-risk changes'],
  ['medium', 'Medium and high-risk changes'],
  ['all', 'Every change'],
];
/** The high-risk changes that wait for a person on `auto` too, healthy or not (Cara, 2026-12-23: "Only what's hard to undo", ADR 0062); src/ship-hold.ts checks them. */
export const ALWAYS_ASKS = "High-risk changes that delete or overwrite saved data for good with nobody pressing it, touch the ship, deploy or restart code, sign-in, who sees what or whose login a turn runs on, or loosen a safety check (the tripwire, the push guards or the scheme's own; allowing more is loosening)";
/** What stopped asking that day, as the prompts say it: handed off as risk_kind `other`. The app restart is the Taskmaster's reading, not her words (ADR 0062). */
export const SHIPS_ALONE = "A delete or rewrite that Undo, a kept copy or a put-back restores or that a person presses for themselves, a safety check that only gets stricter (but any edit to the tripwire's or push guards' own files asks), and an app restarting itself on people's PCs";
/** The same kinds as short labels, for the chips under "A person's go". */
export const ASKS_CHIPS = ['Deletes saved data for good on its own', 'Changes ship, deploy or restart code', 'Changes sign-in', 'Changes who sees what or whose login a turn uses', 'Loosens a safety check', 'Edits the tripwire or push guards'];
/** @type {Options} */
export const TRY_FIRST = [
  ['never', 'Ships when green'],
  ['ui', 'UI changes wait for a try'],
  ['features', 'Every feature waits for a try'],
];
/** @param {Options} opts */
export const values = (opts) => opts.map(([v]) => v);
/**
 * @template {string | null | undefined} V
 * @param {Options} opts
 * @param {V} v
 * @returns {string | V}
 */
export const label = (opts, v) => opts.find(([k]) => k === v)?.[1] ?? v;

/** The approval rules that make a merge wait for a person's Approve ("Merge a pull request" under Approvals). */
export const MERGE_RULES = ['Bash(gh pr merge:*)', 'mcp__*__merge_pull_request'];

/** @type {Record<string, number>} */
const RANK = { low: 0, medium: 1, high: 2 };
/** @type {Record<string, number>} */
const FROM = { all: 0, medium: 1, high: 2, auto: 2, never: 3 };
/**
 * Whether a change with this risk label waits for a person's go before it ships. On `auto` a high one is asked about here,
 * and hand_off_land then lets it ship by itself unless it is one that always asks (src/ship-hold.ts, #2848).
 * @param {string | null | undefined} goFrom
 * @param {string | null | undefined} risk an unknown or missing label reads as undefined, which waits for nothing, as before
 */
export const needsGo = (goFrom, risk) => RANK[/** @type {string} */ (risk)] >= FROM[goFrom || 'high'];

/**
 * The one gate (N2): a person merges every change on pr-person, so its go is from every change; on a pull-request path
 * (pr-auto, pr-minion, pr-person) the merge approval is on exactly when every change needs a go, and a go by label otherwise comes on a card. On
 * Citadel's own path nothing merges a PR, so the merge approval is left as people set it. Returns the settings with
 * go_from and approval_rules made to agree; a rule list that already agrees comes back unchanged, order and all.
 * @template {{ ship_path?: string | null, go_from?: string | null, approval_rules?: string | null }} S
 * @param {S} settings
 * @returns {{ go_from: S['go_from'] | 'all' | 'high', approval_rules: S['approval_rules'] | string }}
 */
export function shippingGate({ ship_path, go_from, approval_rules }) {
  // Nothing of ours holds a pull request back, so `auto` is Citadel's own path only.
  const goFrom = ship_path === 'pr-person' ? 'all' : go_from === 'auto' && ship_path?.startsWith('pr-') ? 'high' : go_from;
  if (!ship_path?.startsWith('pr-')) return { go_from: goFrom, approval_rules };
  const rules = (approval_rules ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const next = goFrom === 'all' ? [...rules, ...MERGE_RULES.filter((r) => !rules.includes(r))] : rules.filter((r) => !MERGE_RULES.includes(r));
  return { go_from: goFrom, approval_rules: next.length === rules.length && next.every((r, i) => r === rules[i]) ? approval_rules : next.join('\n') };
}
