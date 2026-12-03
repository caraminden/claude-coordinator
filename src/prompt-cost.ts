// What standing instructions cost (#415): every API call of every minion re-reads them. #403 counted about
// $11 a week per 1k tokens in reads alone (14,600 main-session calls per 44 hours at $0.20 per million cached
// tokens); #699 (2026-11-14) added the cache rewrites, about $20-25 a week per 1k in all, so the figure was $22; #1263 (2026-11-20) measured $27 for minions over two weeks of transcripts ($29 to $31 with Taskmasters). public/prompt-cost.js is the settings page's copy: mcp.ts runs from
// a pinned copy that only follows './' imports. test/prompt-budget.test.ts keeps the two the same.

/**
 * The longest Citadel-wide and scheme instructions the starting-prompt budget allows (#2650), in characters:
 * test/prompt-budget.test.ts measures a minion's prompt with text this long, and a save past one says so.
 * Citadel-wide: about 13,050 on 2026-12-03 plus about 3%, after #2650's cut from 17,909 (Cara picked "Apply it" on #2650's card).
 * Scheme: the longest scheme's, Delve's 10,123 (#415).
 * Raising one is a one-line edit here with the reason in the commit message.
 */
export const APP_TEXT_BUDGET = 13_500;
export const SCHEME_TEXT_BUDGET = 10_123;
/**
 * Characters per token in instruction prose: 3, measured on 2026-12-03 (#2650: the Citadel-wide text, 17,909 characters,
 * was 6,008 tokens to Claude Sonnet 5.5; the repo CLAUDE.md, denser with paths, ran 2.5).
 */
export const CHARS_PER_TOKEN = 3;

/**
 * "These instructions are about 7.3k tokens; …", or '' for empty text; with a budget, a line more when the text is past it.
 * Tokens at CHARS_PER_TOKEN.
 */
export function instructionCost(text: string, budget?: number): string {
  const n = text.trim().length;
  const tokens = Math.round(n / CHARS_PER_TOKEN);
  if (!tokens) return '';
  const cost = `These instructions are about ${tokens < 1000 ? tokens : `${(tokens / 1000).toFixed(1)}k`} tokens; each 1k costs about $27 a week across minions.`;
  return budget ? `${cost}${overBudget(n, budget)}` : cost;
}

/** ' They are past the …' when `n` characters pass `budget`, else ''. For a save that knows only the length (edit_instructions). */
export function overBudget(n: number, budget: number): string {
  return n > budget ? ` They are past the ${budget.toLocaleString('en-US')} characters a minion's starting-prompt budget allows for them: trim them, or have a minion raise the budget with the reason.` : '';
}
