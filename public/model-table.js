// The model table (#698): which model and effort a new minion starts on, by the kind of work. The one copy:
// the Taskmaster's prompt (src/prompts.ts), create_ticket's and schedule_minion's descriptions (src/mcp.ts),
// the server's own starts (schedules, a start with no model: src/routes/projects.ts, src/schedules.ts)
// read it. Cara, 2026-11-14: "we should ALWAYS make an intentional choice
// about model". TIERS is the model rule's one home (src/rule-homes.ts, #1162): citadel:subagents and citadel:briefing carry tierSummary()'s line, held to it by test/model-table.test.ts (#1574), and citadel:subagents ("Minions, Taskmasters and schedules too") points here, moved from the Citadel-wide Settings (#1576). Josh, 2026-11-13, on Fable: "can we tighten the fable usage a bit, maybe use it about half as often? only for really complex or high risk things?" The Fable budget and the "every Taskmaster on Opus high" rule live in the Taskmaster's prompt beside tableText().

/** The Claude models a person can pick, with the names people read. @type {[string, string][]} */
export const CLAUDE_MODELS = [
  // Opus 5.6 is the Opus pick and Sonnet 5.6 is on trial beside Sonnet 5.5 (#2763; Cara, 2026-12-21, picked "Opus now, Sonnet on
  // trial"). The 5.5 rows stay so minions, schedules and rows already on them keep launching and keep their names.
  ['claude-opus-5-6', 'Opus 5.6'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['claude-sonnet-5-6', 'Sonnet 5.6'],
  // The advisor trial (#817, Cara 2026-11-16 "Start the trial"): Sonnet runs the turn and consults Opus at hard points.
  // Experimental in Claude Code; to drop it, take this row and its TIERS row out (and from MODELS in src/db.ts, MODEL_IDS in src/mcp.ts).
  ['claude-sonnet-5-5+opus-advisor', 'Sonnet 5.5 + Opus advisor'],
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
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    then: 'if it stalls or the fix does not hold Opus 5.6 at medium, then high',
    short: 'for known-shape work',
  },
  { work: 'a read-only check', model: 'claude-sonnet-5-5', effort: 'low' },
  // The Sonnet 5.6 trial (#2763; Cara, 2026-12-21: "Sonnet 5.6 becomes a pick next to 5.5 for about two weeks, and the tier
  // scorecard compares redo rate and cost before we swap it"). tools/tier-scorecard.ts gives each model id its own rows.
  {
    work: 'in the Sonnet 5.6 trial until 2027-01-04, about one in three of the minions the first row would put on Sonnet 5.5 at medium, so the tier scorecard can compare the two',
    model: 'claude-sonnet-5-6',
    effort: 'medium',
  },
  // The advisor trial (#817) has its own row (extended to 2026-12-14: Cara, 2026-11-27, picked "Keep to Dec 14" on #2219's card after its readout): it is over on its date, and taking the row out (and from MODELS in src/db.ts, MODEL_IDS in src/mcp.ts) ends it.
  {
    work: 'in the advisor trial (#817) until 2026-12-14, about 15 known-shape middle minions and about 5 small features with a clear spec that would otherwise get Opus high at medium, and a stalled Sonnet-medium minion before Opus medium, never a Taskmaster (`node tools/advisor-trial.ts` reads its numbers)',
    model: 'claude-sonnet-5-5+opus-advisor',
    effort: 'medium',
  },
  { work: 'design, ideation, new screens or data models, the ship pipeline, runner, tripwire, auth, migrations, multi-file refactors, art, a bug whose first repro failed', model: 'claude-opus-5-6', effort: 'high', short: 'for design and risky work' },
  // Research on Opus medium (Cara, 2026-11-17, picked "Research on Opus medium" on #940's card): research minions spent $236 in a week on Opus high, and the vendor's curve for research is nearly flat from medium to high.
  { work: 'research', model: 'claude-opus-5-6', effort: 'medium', then: 'high if the report is thin or sent back' },
  { work: 'rarely: architecture of a big multi-part feature or build, security and risk reviews of a high-risk change, bugs that are intermittent or whose fix failed to hold', model: 'claude-fable-5-2', effort: 'medium', short: 'only for the really complex or high-risk' },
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
  chore: { model: 'claude-sonnet-5-5', effort: 'medium' },
  bug: { model: 'claude-sonnet-5-5', effort: 'medium' },
  feature: { model: 'claude-opus-5-6', effort: 'high' },
  design: { model: 'claude-opus-5-6', effort: 'high' },
  research: { model: 'claude-opus-5-6', effort: 'medium' },
  ideation: { model: 'claude-opus-5-6', effort: 'high' },
  art: { model: 'claude-opus-5-6', effort: 'high' },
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

/** "Sonnet 5.5 medium" for a model and effort: the table's tier as people read it. @param {string | null | undefined} [model] @param {string | null | undefined} [effort] */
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
 * One tier up (the third-fix flag, src/repeat-bugs.ts), following the tiers' `then` and the advisor row
 * (test/stall-signals.test.ts checks each step it names is a TIERS model): Sonnet → (the advisor, during its
 * trial) → Opus medium → Opus high → Fable medium → Fable xhigh ("xhigh stays for a Fable run that failed twice"). Null at the
 * top, with no model set, or a model outside the Claude families. `fable` false: the scheme has Fable off, so Opus high is the top.
 * @param {string | null | undefined} model
 * @param {string | null | undefined} effort
 * @param {boolean} [fable]
 * @param {string} [today]
 * @returns {{ model: string, effort: string } | null}
 */
export function nextStep(model, effort, fable = true, today = new Date().toISOString().slice(0, 10)) {
  const rank = EFFORT_LEVELS.indexOf(effort ?? 'medium');
  const trial = (advisorTrialEnd() ?? '') >= today;
  if (!model) return null;
  if (/haiku/.test(model)) return { model: 'claude-sonnet-5-5', effort: 'medium' };
  if (/\+opus-advisor$/.test(model) || (/sonnet/.test(model) && !trial)) return { model: 'claude-opus-5-6', effort: 'medium' };
  if (/sonnet/.test(model)) return { model: 'claude-sonnet-5-5+opus-advisor', effort: 'medium' };
  if (/opus/.test(model) && rank < 2) return { model, effort: 'high' };
  if (/opus/.test(model)) return fable ? { model: 'claude-fable-5-2', effort: 'medium' } : null;
  if (/fable/.test(model) && rank < 3) return { model, effort: 'xhigh' };
  return null;
}

/** The table as one line of prose, for the Taskmaster's prompt. */
export function tableText(fable = true) {
  const tiers = TIERS.filter((t) => fable || !/fable/.test(t.model))
    .map((t) => `${t.work} ${t.model} at ${t.effort}${t.then ? `, ${t.then}` : ''}`)
    .join('; ');
  // xhigh and max are in create_ticket's effort description, which every Taskmaster reads with the tool.
  return `${tiers}.${fable ? '' : ' Fable is off in this scheme: never pick it for a minion, a Grunt or a review; the nearest tier below it is Opus 5.6 at high.'}`;
}

/** The tiers with a `short` line, as citadel:subagents and citadel:briefing say them: "Sonnet 5.5 medium for known-shape work, …". */
export function tierSummary(fable = true) {
  return TIERS.filter((t) => t.short && (fable || !/fable/.test(t.model)))
    .map((t) => `${tierLabel(t.model, t.effort)} ${t.short}`)
    .join(', ');
}

/** The table as rows for the Models section (#1061): what a person reads of each tier, straight from TIERS. */
export function tierRows() {
  return TIERS.map((t) => ({ work: t.work, tier: tierLabel(t.model, t.effort), model: t.model, effort: t.effort, then: t.then ?? null }));
}

/** When the advisor trial ends, read from its TIERS row ("until 2026-12-14"), or null once the row is gone. */
export function advisorTrialEnd() {
  const row = TIERS.find((t) => /advisor/.test(t.model));
  return row ? (/until (\d{4}-\d{2}-\d{2})/.exec(row.work)?.[1] ?? null) : null;
}
