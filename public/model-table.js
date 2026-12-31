// The model table (#698): which model and effort a new minion starts on, by the kind of work. The one copy:
// the Taskmaster's prompt (src/prompts.ts), create_ticket's and schedule_minion's descriptions (src/mcp.ts),
// the server's own starts (schedules, a start with no model: src/routes/projects.ts, src/schedules.ts)
// read it. Cara, 2026-11-14: "we should ALWAYS make an intentional choice
// about model". TIERS is the model rule's one home (src/rule-homes.ts, #1162): citadel:subagents and citadel:briefing carry tierSummary()'s line, held to it by test/model-table.test.ts (#1574), and citadel:subagents ("Minions, Taskmasters and schedules too") points here, moved from the Citadel-wide Settings (#1576). Josh, 2026-11-13, on Fable: "can we tighten the fable usage a bit, maybe use it about half as often? only for really complex or high risk things?" No tier is on Fable (Cara, 2026-12-21, "Retire it from the defaults"; ADR 0055): a session starts one only when a person asks. The "every Taskmaster on Opus medium" rule lives in the Taskmaster's prompt beside tableText().

/** The Claude models a person can pick, with the names people read. @type {[string, string][]} */
export const CLAUDE_MODELS = [
  // Opus 5.6 and Sonnet 5.6 are the picks (#2763, #2766; ADR 0052). Fable is by hand only (ADR 0055). The 5.5 rows stay so minions, schedules and rows already on
  // them keep launching and keep their names.
  ['claude-opus-5-6', 'Opus 5.6'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['claude-sonnet-5-6', 'Sonnet 5.6'],
  ['claude-haiku-5-5', 'Haiku 5.5'],
  ['claude-fable-5-1', 'Fable 5.1'],
  ['claude-fable-5-2', 'Fable 5.2'],
];
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** @typedef {{ work: string, model: string, effort: string, then?: string, short?: string }} Tier */

/**
 * The tiers, in the order the prompt reads them: the work each covers, its model and effort, and when to move off it.
 * @type {Tier[]}
 */
export const TIERS = [
  // Known-shape middle work on Sonnet (Cara, 2026-11-14, "Widen to known-shape work"; "a sonnet minion can remove a link or move something somewhere I ask it to, but it cant build new screens").
  {
    work: "chores (docs, instruction edits, config, renames, setup) and known-shape work (a bug with a clear repro and a known place to look, a small spec'd tweak with no new data model or screen, a follow-up to a shipped change, adopting a handoff, a deploy or release, a doc or skill edit needing judgment)",
    model: 'claude-sonnet-5-6',
    effort: 'medium',
    then: 'Opus 5.6 medium, then high (also for a fix that does not hold)',
    short: 'for known-shape work',
  },
  { work: 'a read-only check', model: 'claude-sonnet-5-6', effort: 'low' },
  // The effort trials (#2766; Cara, 2026-12-21, "Try it on half" and "Try Opus 5.6 low too"): the two low rows. Each takes its
  // own kind of work, so no minion is claimed twice. Taken out on 2027-01-04 (ADR 0052).
  {
    work: 'until 2027-01-04, half of the Sonnet 5.6 medium row’s small chores (docs, settings, renames)',
    model: 'claude-sonnet-5-6',
    effort: 'low',
    then: 'medium',
  },
  {
    work: 'until 2027-01-04, two in three of the Sonnet 5.6 medium row’s small known fixes (a clear repro, a known place)',
    model: 'claude-opus-5-6',
    effort: 'low',
    then: 'medium, then high',
  },
  // Medium is the Opus default, high is for risky work and the hardest (Cara, 2026-12-21, "Medium, except risky work"; ADR 0055).
  // Art is medium too, high once a piece keeps failing its critic (Cara, 2026-12-30, "Every scheme"; ADR 0081).
  {
    work: 'features, design, art, ideation, new screens or data models, multi-file refactors, research',
    model: 'claude-opus-5-6',
    effort: 'medium',
    then: 'high (also for a thin or sent-back report, and for art when a piece keeps failing its critic)',
    short: 'for features and design',
  },
  {
    work: 'the ship pipeline, runner, tripwire and other safety checks, sign-in, saved data and data migrations, a high-risk change’s security and risk reviews, and the hardest work (big multi-part architecture or features, intermittent bugs, a bug whose first repro failed, fixes that failed to hold)',
    model: 'claude-opus-5-6',
    effort: 'high',
    then: 'xhigh',
    short: 'for risky work and the hardest',
  },
  // The medium trial on the hardest work (#3030; Cara, 2026-12-28, "Try medium on half"; ADR 0068). The creation date picks the arm, so nobody
  // saves medium for the easier ones. Stays after the high row, which its words point back to; the server's flake starts take that row, so stay high. Taken out on 2027-01-18.
  {
    work: 'until 2027-01-18, the Opus 5.6 high row’s hardest work (not its ship pipeline or runner, tripwire or other safety check, sign-in, saved data or migration, security or risk review: those stay high every day) when the minion is created on an even day of the month, Pacific: the date decides, not how hard it looks (odd days: high). Write “hard-work trial” in the brief’s model line on both days',
    model: 'claude-opus-5-6',
    effort: 'medium',
    then: 'high, then xhigh',
    short: 'instead for the hardest work (never risky work) on even Pacific days until 2027-01-18',
  },
];

/**
 * The model and advisor a model setting launches with: `<model>+<advisor>-advisor` is `--model <model> --advisor <advisor>`
 * (#817). Any other value is the model alone. Read from the id itself, so a minion still set to an advisor
 * row that was taken out of CLAUDE_MODELS keeps launching.
 * @param {string | null | undefined} id
 * @returns {{ model: string | null, advisor: string | null }}
 */
export function advisedModel(id) {
  const m = /^(.+)\+([a-z]+)-advisor$/.exec(id ?? '');
  return m ? { model: m[1], advisor: m[2] } : { model: id ?? null, advisor: null };
}

/**
 * What a start that knows only the minion's `type` picks: the tier most work of that type falls in.
 * @type {Record<string, { model: string, effort: string }>}
 */
export const BY_TYPE = {
  chore: { model: 'claude-sonnet-5-6', effort: 'medium' },
  bug: { model: 'claude-sonnet-5-6', effort: 'medium' },
  feature: { model: 'claude-opus-5-6', effort: 'medium' },
  design: { model: 'claude-opus-5-6', effort: 'medium' },
  research: { model: 'claude-opus-5-6', effort: 'medium' },
  ideation: { model: 'claude-opus-5-6', effort: 'medium' },
  art: { model: 'claude-opus-5-6', effort: 'medium' },
};

/**
 * When nothing tells the type (`other`, or no type yet).
 * @type {{ model: string, effort: string }}
 */
export const FALLBACK = { model: 'claude-opus-5-6', effort: 'medium' };

/** The model and effort for a minion of this type (a fresh object). @param {string | null | undefined} type */
export function pickFor(type) {
  return { ...(BY_TYPE[/** @type {string} */ (type)] ?? FALLBACK) };
}

// Words that give a first message's kind of work away, checked in this order; the first hit wins.
/** @type {[string, RegExp][]} */
const CLUES = [
  ['bug', /\b(bugs?|broken|breaks?|crash(es|ed|ing)?|errors?|fails?|failing|failed|doesn'?t work|does not work|not working|wrong|regression|stuck|fix(es)?)\b/i],
  ['chore', /\b(rename|typos?|docs?|readme|changelog|config|clean ?up|bump|tidy|checklist|ledger|update the (text|copy|docs?|prompt))\b/i],
  ['research', /\b(research|investigate|find out|look into|survey|compare|audit|why (does|is|do))\b/i],
  ['ideation', /\b(ideas?|brainstorm|ideate)\b/i],
  ['design', /\b(design|mock(-?ups?)?|wireframes?|layout)\b/i],
  ['art', /\b(art|sprites?|illustrations?|logo|artwork)\b/i],
  ['feature', /\b(add|build|make|new|support|show|let (me|people|us)|allow)\b/i],
];

/** A guess at a first message's `type` from its words, or null when nothing gives it away. @param {string | null | undefined} text */
export function guessType(text) {
  return CLUES.find(([, re]) => re.test(text ?? ''))?.[0] ?? null;
}

/** "Sonnet 5.6 medium" for a model and effort: the table's tier as people read it. @param {string | null | undefined} [model] @param {string | null | undefined} [effort] */
export function tierLabel(model, effort) {
  const name = CLAUDE_MODELS.find(([id]) => id === model)?.[1] ?? model ?? 'default model';
  return effort ? `${name} ${effort}` : name;
}

/**
 * The "Picked because" line on a minion (#1061). `by` says who chose: 'table' (the table's pick for its type, from the Taskmaster's
 * call or a start with none), a person's name (they set it by hand), or 'step-up' (the Taskmaster changed it later).
 * @param {string} by
 * @param {string | null | undefined} type
 * @param {string | null | undefined} model
 * @param {string | null | undefined} effort
 * @param {string | null} [why]
 */
export function pickReason(by, type, model, effort, why = '') {
  const line = pickLine(by, type, model, effort);
  const w = String(why ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return w ? `${line}: ${w}` : line;
}

/** @param {string} by @param {string | null | undefined} type @param {string | null | undefined} model @param {string | null | undefined} effort */
function pickLine(by, type, model, effort) {
  const tier = tierLabel(model, effort);
  if (by === 'step-up') return `changed by the Taskmaster (a stall step-up or someone's ask): ${tier}`;
  if (by !== 'table') return `set by ${by}: ${tier}`;
  return type ? `${type} → ${tier}` : tier;
}

/**
 * One tier up (the third-fix flag, src/repeat-bugs.ts), following the tiers' `then`: Sonnet (low → medium) → Opus medium →
 * Opus high → Opus xhigh, the last step. Null at the top, with no model set, or a model outside the Claude families (a Fable
 * minion was picked by hand).
 * @param {string | null | undefined} model
 * @param {string | null | undefined} effort
 * @returns {{ model: string, effort: string } | null}
 */
export function nextStep(model, effort) {
  const rank = EFFORT_LEVELS.indexOf(effort ?? 'medium');
  if (!model) return null;
  if (/haiku/.test(model)) return { model: 'claude-sonnet-5-6', effort: 'medium' };
  if (/\+opus-advisor$/.test(model)) return { model: 'claude-opus-5-6', effort: 'medium' };
  if (/sonnet/.test(model)) return rank < 1 ? { model, effort: 'medium' } : { model: 'claude-opus-5-6', effort: 'medium' };
  if (!/opus/.test(model)) return null;
  return rank < 3 ? { model, effort: EFFORT_LEVELS[Math.max(rank, 0) + 1] } : null;
}

/** The table as one line of prose, for the Taskmaster's prompt. */
export function tableText(fable = true) {
  const tiers = TIERS.map((t) => `${t.work} ${t.model} at ${t.effort}${t.then ? `, on a stall ${t.then}` : ''}`).join('; ');
  // xhigh and max are in create_ticket's effort description, which every Taskmaster reads with the tool.
  return `${tiers}.${fable ? '' : ' Fable is off in this scheme: never pick it for a minion, a Grunt or a review.'}`;
}

/** The tiers with a `short` line, as citadel:subagents and citadel:briefing say them: "Sonnet 5.6 medium for known-shape work, …". */
export function tierSummary() {
  return TIERS.filter((t) => t.short)
    .map((t) => `${tierLabel(t.model, t.effort)} ${t.short}`)
    .join(', ');
}

/** The table as rows for the Models section (#1061): what a person reads of each tier, straight from TIERS. */
export function tierRows() {
  return TIERS.map((t) => ({ work: t.work, tier: tierLabel(t.model, t.effort), model: t.model, effort: t.effort, then: t.then ?? null }));
}
