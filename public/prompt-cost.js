// The settings page's copy of src/prompt-cost.ts (what standing instructions cost, #415); keep the two the same.

/** The longest Citadel-wide and scheme instructions the starting-prompt budget allows (#2650; src/prompt-cost.ts says why). */
export const APP_TEXT_BUDGET = 13_500;
export const SCHEME_TEXT_BUDGET = 10_123;
/** Characters per token in instruction prose (#2650). */
export const CHARS_PER_TOKEN = 3;

/**
 * "These instructions are about 7.3k tokens; …", or '' for empty text; with a budget, a line more when the text is past it.
 * @param {string} text
 * @param {number} [budget]
 */
export function instructionCost(text, budget) {
  const n = text.trim().length;
  const tokens = Math.round(n / CHARS_PER_TOKEN);
  if (!tokens) return '';
  const cost = `These instructions are about ${tokens < 1000 ? tokens : `${(tokens / 1000).toFixed(1)}k`} tokens; each 1k costs about $27 a week across minions.`;
  return budget ? `${cost}${overBudget(n, budget)}` : cost;
}

/**
 * " They are past the 13,500 characters …" when n characters are past the budget, else ''.
 * @param {number} n
 * @param {number} budget
 */
export function overBudget(n, budget) {
  return n > budget ? ` They are past the ${budget.toLocaleString('en-US')} characters a minion's starting-prompt budget allows for them: trim them, or have a minion raise the budget with the reason.` : '';
}
