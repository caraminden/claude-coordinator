import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Project, Ticket } from '../src/db-rows.ts';
import { CHECKOUT, systemPrompt, turnContext, type TurnMachine } from '../src/prompts.ts';
import { APP_TEXT_BUDGET, CHARS_PER_TOKEN, SCHEME_TEXT_BUDGET } from '../src/prompt-cost.ts';
import { fake } from './typed.ts';

// The starting prompt's size budget (#415): every API call re-reads it, so it only grows by decision.
// Budgets are characters (minion 36,400 on 2026-11-18: #975 added the finishing-work lines, AG-01; Taskmaster 39,500 on 2026-11-19: #1030 added the .env grep habit; 39,700 the same day: #1056 added the design-brief ambition line; minion 37,000 and Taskmaster 40,100 the same day: #1043 added the Shipping line both read, path, go threshold and try-first, in place of each scheme's own shipping paragraph; Taskmaster 40,800 on 2026-11-19: #1154 added the rule-to-hook trigger) (about 4 per token), today's size plus 10% on 2026-11-08, lowered by each cut since (#760; Build 2, 2026-11-17). Raising one is a
// one-line edit here with the reason in the commit message; then refresh the baseline with
// PROMPT_BASELINE=write node --test test/prompt-budget.test.ts
// #2650: each budget is Citadel's own prompt text (the old totals less the 11,664 and 10,123 they faked) plus the
// Citadel-wide and scheme texts' own budgets (src/prompt-cost.ts), which the prompts below are measured with.
const TEXTS = APP_TEXT_BUDGET + SCHEME_TEXT_BUDGET;
const BUDGET = {
  minion:
    TEXTS +
    280 /* +280 on 2027-01-02 for the many-asks line, quick ones first and ship each part, in view when such a message lands (#3260; Cara, 2027-01-02) */ +
    14_263 /* +450 on 2026-12-22 for the Small bugs line, only where the scheme setting is on (#2861); it takes over from a longer bullet in the Citadel-wide text */ +
    400 /* +400 on 2026-12-21 for the reversing-pick line, tell running or sealed siblings (#2761, Peek Auras retro #1397); +100 on 2026-12-03 for the memory line, a durable fact for the scheme goes in the minions' notes (#2652; Cara, 2026-12-03, "separated out minion and taskmaster memories"); +200 on 2026-11-29 for the need line, a minion moving its next turns to where its command or folder is (machine needs N2, #2479; Cara, 2026-11-29); +200 on 2026-11-29 for the citadel-shot line, marked shots for click steps (#2449; Cara, 2026-11-29); +40 on 2026-11-25 for a whole /host/<name> in the tripwire line (#2070, Build 7 T8); +160 on 2026-11-25 for citadel-job and a wait the server takes over (#1890); +250 on 2026-11-22 for the callers-and-twins and no-multi-file-dump lines (#1644);  -1,096 on 2026-11-22: the citadel-heavy line moved to the kit's heavy-nudge hook (#1577); +450 on 2026-11-19 for the done-lines rule (#1115); +50 for the citadel-where line (#1122, Build 5); -1,750 on 2026-11-22: seven lines moved to their homes (#1574) */,
  taskmaster:
    TEXTS +
    21_613 /* +450 on 2026-12-22 for the Small bugs line, as the minion's (#2861); +250 on 2026-12-03 for the two memory folders, which notes go where (#2652; Cara, 2026-12-03, "separated out minion and taskmaster memories"); +250 on 2026-11-29 for the needs line, create_ticket's and update_ticket's needs and runs_on (machine needs N2, #2479); +450 on 2026-11-26 for the cabals line, when to suggest a goal cabal and create its Overseer (#2095); +150 on 2026-11-24 for the mark_urgent line (#1888); +150 on 2026-11-24 for the dated, commit-cited memory line (#1806); +200 on 2026-11-24 for the effortName line, which marks a multi-minion goal for its retro (#1751); +100 for the ship-lessons line (#1119), +300 for the rule-to-hook trigger (#1154), +400 for the ship-line ordering rule (#1358), +100 for the proven-fix clause in the Shipping line (#1398), +200 for the start-everything line (#1488) */,
};

// The longest instructions the budgets allow: the Citadel-wide text and a scheme's (#2650: the real Citadel-wide text's, about 13,050 after its cut on 2026-12-03).
const app = 'x'.repeat(APP_TEXT_BUDGET);
const project = fake<Project>({ id: 2, name: 'Citadel', instructions: 'y'.repeat(SCHEME_TEXT_BUDGET), approval_rules: '', onboarding: 'done', repo_dir: '/repo', small_bugs: 'start' });
const minion = fake<Ticket>({ id: 929, number: 415, title: 'Prompt size budget check', kind: 'ticket', branch: 'ticket/415-prompt-size-budget-check' });
// The Citadel scheme's Taskmaster prompt names the live checkout's path (prompts.ts CHECKOUT), so its length depended on where the
// tests ran: a worktree's path and a CI runner's differ (#2172; #2158 passed here and ran 16 characters over in CI). Every length is
// measured with that path pinned to the live checkout's own.
const PINNED_CHECKOUT = '/home/cara/claude-coordinator';
const pinned = (prompt: string, checkout = CHECKOUT): string => prompt.replaceAll(checkout, PINNED_CHECKOUT);
const prompts = {
  minion: pinned(systemPrompt(project, minion, '/shared/929', '/shared/project', '/tickets', '/memory', [], true, app)),
  taskmaster: pinned(systemPrompt(project, { ...minion, kind: 'coordinator' }, '/shared/929', '/shared/project', '/tickets', '/memory', [], true, app)),
};

/** Each line's length, keyed by how it starts, to say which lines grew since the baseline. */
function lineSizes(prompt: string): Record<string, number> {
  const sizes: Record<string, number> = {};
  for (const line of prompt.split('\n')) {
    const key = line.slice(0, 60);
    sizes[key] = (sizes[key] ?? 0) + line.length + 1;
  }
  return sizes;
}

const BASELINE = new URL('prompt-baseline.json', import.meta.url);
if (process.env.PROMPT_BASELINE === 'write') {
  writeFileSync(BASELINE, JSON.stringify({ minion: lineSizes(prompts.minion), taskmaster: lineSizes(prompts.taskmaster) }, null, 1) + '\n');
}
const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));

/** The lines that grew or are new since the baseline, biggest growth first. */
function growth(was: Record<string, number>, now: Record<string, number>): string[] {
  return Object.entries(now)
    .map(([key, n]) => ({ key, n, d: n - (was[key] ?? 0) }))
    .filter((x) => x.d > 0)
    .sort((a, b) => b.d - a.d)
    .slice(0, 10)
    .map((x) => `  +${x.d} ${x.key in was ? '' : '(new) '}"${x.key}…"`);
}

for (const role of ['minion', 'taskmaster'] as const) {
  test(`a ${role}'s starting prompt stays within its budget`, () => {
    const size = prompts[role].length;
    assert.ok(
      size <= BUDGET[role],
      [
        `A ${role}'s starting prompt is ${size} characters, over its budget of ${BUDGET[role]} (about ${Math.round((size - BUDGET[role]) / CHARS_PER_TOKEN)} tokens over).`,
        'Each 1k tokens in it costs about $27 a week. Trim it, or raise the budget in this file with the reason in the commit message.',
        'What grew since test/prompt-baseline.json:',
        ...growth(baseline[role], lineSizes(prompts[role])),
      ].join('\n'),
    );
  });
}

// Build branches (#592): the build minion's steps and the Taskmaster's test for a build fit the same budgets.
test("a build minion's and a Taskmaster's prompt with builds on stay within the budgets too", () => {
  // With an open PR too, the longest minion prompt (#760: the PR line's details come only then).
  const owner = pinned(systemPrompt(project, { ...minion, build: 7 }, '/shared/929', '/shared/project', '/tickets', '/memory', [], true, app, null, [], { build: 7, branch: null, owner: true }, true, null, null, true));
  const taskmaster = pinned(systemPrompt(project, { ...minion, kind: 'coordinator' }, '/shared/929', '/shared/project', '/tickets', '/memory', [], true, app, null, [], null, true));
  assert.ok(owner.length <= BUDGET.minion, `build minion: ${owner.length} > ${BUDGET.minion}`);
  assert.ok(taskmaster.length <= BUDGET.taskmaster, `Taskmaster: ${taskmaster.length} > ${BUDGET.taskmaster}`);
});

// #2172: the same prompt, from two copies of the code in checkouts of different path lengths, measures the same once the path is pinned.
test("a Taskmaster's measured length doesn't depend on where the checkout is", () => {
  const root = new URL('../', import.meta.url).pathname;
  const probe = `import { CHECKOUT, systemPrompt } from './src/prompts.ts';
const project = { id: 2, name: 'Citadel', instructions: 'y'.repeat(10_123), approval_rules: '', onboarding: 'done', repo_dir: '/repo' };
const minion = { id: 929, number: 415, title: 'Prompt size budget check', kind: 'coordinator', branch: 'ticket/415-prompt-size-budget-check' };
console.log(JSON.stringify({ checkout: CHECKOUT, prompt: systemPrompt(project, minion, '/shared/929', '/shared/project', '/tickets', '/memory', [], true, 'x'.repeat(11_664)) }));`;
  const base = mkdtempSync(join(tmpdir(), 'prompt-budget-'));
  try {
    const sizes = ['a', 'a/much/longer/checkout/path/than/the/first'].map((sub) => {
      const dir = join(base, sub);
      for (const d of ['src', 'public']) cpSync(join(root, d), join(dir, d), { recursive: true, filter: (p) => !p.includes('node_modules') });
      writeFileSync(join(dir, 'probe.ts'), probe);
      const run = spawnSync(process.execPath, ['--no-warnings', 'probe.ts'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
      assert.equal(run.status, 0, run.stderr);
      const out = JSON.parse(run.stdout.trim().split('\n').at(-1) as string) as { checkout: string; prompt: string };
      assert.ok(out.prompt.includes(out.checkout), 'the probe prompt names its checkout');
      return { raw: out.prompt.length, pinned: pinned(out.prompt, out.checkout).length };
    });
    assert.notEqual(sizes[0].raw, sizes[1].raw, 'the raw lengths differ with the path');
    assert.equal(sizes[0].pinned, sizes[1].pinned);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('saving instructions says what they cost, the same in the settings page and the Taskmaster tools', async () => {
  const { instructionCost } = await import('../src/prompt-cost.ts');
  const page = (await import('../public/prompt-cost.js')).instructionCost;
  assert.equal(instructionCost('x'.repeat(11_664)), 'These instructions are about 3.9k tokens; each 1k costs about $27 a week across minions.');
  assert.equal(instructionCost('x'.repeat(400)), 'These instructions are about 133 tokens; each 1k costs about $27 a week across minions.');
  // #2650: past its budget, a save says so; at it, nothing more.
  assert.equal(instructionCost('x'.repeat(100), 100), instructionCost('x'.repeat(100)));
  assert.ok(instructionCost('x'.repeat(101), 100).startsWith(`${instructionCost('x'.repeat(101))} They are past the 100 characters`));
  const { overBudget } = await import('../src/prompt-cost.ts');
  assert.equal(overBudget(100, 100), '');
  assert.equal(instructionCost('x'.repeat(1_234), 1_000), instructionCost('x'.repeat(1_234)) + overBudget(1_234, 1_000));
  assert.equal(instructionCost('  '), '');
  for (const n of [0, 400, 11_664, 32_000]) for (const b of [undefined, SCHEME_TEXT_BUDGET]) assert.equal(page('x'.repeat(n), b), instructionCost('x'.repeat(n), b));
  const pageCopy = await import('../public/prompt-cost.js');
  assert.deepEqual([pageCopy.APP_TEXT_BUDGET, pageCopy.SCHEME_TEXT_BUDGET, pageCopy.CHARS_PER_TOKEN], [APP_TEXT_BUDGET, SCHEME_TEXT_BUDGET, CHARS_PER_TOKEN]);
});

// The kit's skill and agent descriptions (#708): Claude Code lists every one in the prefix each call re-reads,
// next to the built-in prompt, so they get a budget too. Characters of name + description, today's size
// plus about 5% on 2026-11-14. This never asks for shorter text: a skill with a longer description is a
// deliberate decision, made by raising the number with the reason in the commit message.
const KIT_BUDGET = 12_250; // +500 on 2026-12-30 for citadel:fair-trial, scored comparisons, which fired eval-builder instead before it existed (#3183); +300 on 2026-12-30 for citadel:break-it (#3182: Cara picked it knowing each skill's cost; twelve hunts ran from copied briefs); +450 on 2026-12-03 for the repo's own every-scheme skill (413 characters), which Citadel's minions list too and the budget now counts (#2650); +150 on 2026-11-26 for citadel:cabal, the Overseer's steps, which replace the build minion's steps in prompts (#2095); +200 on 2026-11-24 for citadel:citadel-words, Citadel's glossary every scheme reads (#1773); +200 for the desktop-app skill (#1148, Build 6); +250 on 2026-11-19 for citadel:briefing (#1108); +300 for the trigger-eval descriptions (#1110); +200 on 2026-11-20 for the citadel:scout agent (#1156); +100 on 2026-11-23 for measured trigger fixes (#1744: research 55->85%, critique 60->87%)

/** A skill's or agent's `name` and `description` frontmatter, a folded or plain description joined on one line. */
function listing(file: string): string {
  const front = readFileSync(file, 'utf8').match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const name = front.match(/^name:\s*(.*)$/m)?.[1] ?? '';
  const desc = front.match(/^description:\s*(?:[>|][-+]?)?\s*((?:.*)(?:\n[ \t]+.*)*)/m)?.[1] ?? '';
  return `${name}: ${desc.replace(/\s*\n\s*/g, ' ').trim()}`;
}

/** Every skill and agent a Citadel minion's skills list names: the kit's, and the repo's own (#2650: every-scheme).
 * A `disable-model-invocation` skill is in no list, so its description costs a turn nothing (#3184). */
function listedFiles(): URL[] {
  const kit = new URL('../kit/', import.meta.url);
  const own = new URL('../.claude/skills/', import.meta.url);
  return [
    ...readdirSync(new URL('skills/', kit)).map((d) => new URL(`skills/${d}/SKILL.md`, kit)),
    ...readdirSync(own).map((d) => new URL(`${d}/SKILL.md`, own)),
    ...readdirSync(new URL('agents/', kit))
      .filter((f) => f.endsWith('.md'))
      .map((f) => new URL(`agents/${f}`, kit)),
  ].filter((f) => existsSync(f) && !/^---\n(?:(?!---\n).*\n)*?disable-model-invocation: true\n/.test(readFileSync(f, 'utf8')));
}

test("the skills list's descriptions, the kit's and the repo's own, stay within their budget", () => {
  const sizes = listedFiles()
    .map((f) => ({ f: f.pathname.replace(/^.*\/(kit|\.claude)\//, '$1/'), n: listing(f.pathname).length }))
    .sort((a, b) => b.n - a.n);
  const total = sizes.reduce((s, x) => s + x.n, 0);
  assert.ok(
    total <= KIT_BUDGET,
    [
      `The skills list's descriptions (the kit's and the repo's own) are ${total} characters, over their budget of ${KIT_BUDGET} (about ${Math.round((total - KIT_BUDGET) / CHARS_PER_TOKEN)} tokens over).`,
      'Every minion API call re-reads them; each 1k tokens costs about $27 a week (#699: reads plus rewrites, measured by #1263). A longer description is a deliberate choice: raise KIT_BUDGET in this file with the reason in the commit message.',
      'Longest now:',
      ...sizes.slice(0, 5).map((x) => `  ${x.n} ${x.f}`),
    ].join('\n'),
  );
});

// The tool definitions loaded up front (src/mcp.ts ALWAYS_LOAD) sit in the same prefix: characters of name, description and
// input schema, in a plain scheme, Citadel's (deploys), one with apps, and both. 12,900 at most before #1275, whose plan and
// ship tools are held to 3,700 characters (1k tokens at reports/quality-push-2026-11/tokens.md's 3.7 a token, the handoff's bar),
// plus 150 for hand_off_land's fix_proof (#1398: the proof field Cara's "Fixes ship; data still asks" needs, at its tersest).
const TOOLS_BUDGET = 13_870; // +40 for hand_off_land's "Not done:" clause (#2401); +130 for an ask_question option's start, a pick that starts its minion with no Taskmaster turn (#2050: about 215 Taskmaster turns a week); +90 for the word close_self says (#1989; Josh, 2026-11-25, "Save one word"); +110 for ask_question's hand_off, a ship card's prepared ship (#1930); +250 for ask_question's twin-card refusal and its not_duplicate flag (#1508); down from 16,950 on 2026-11-22: ask_question, message_coordinator, hand_off_land and close_self keep their first sentence, the rest moved to their results and refusals (#1575; 13,151 that day)
const ADDED_BUDGET = 4_100; // +500 for hand_off_land's words, words_page and words_try (#3103: the sentence people read once a ship is live, which only its minion can write); +40 for hand_off_land's "Not done:" clause (#2401: an unmet Done when line ships with its card, never "Needs from you: nothing"); +210 for plan's kind per step (#1923: the server moves the bar by it); down from 3,850 with #1575 (3,072 that day); +100 for hand_off_land's probe (#1741: the live check a 600+ line ship names, its shapes in its refusal)

test("a minion's always-loaded tool definitions stay within their budget", () => {
  for (const env of [{}, { COORDINATOR_DEPLOYS: '1' }, { COORDINATOR_HOME_CONTRAPTIONS: 'peek-auras' }, { COORDINATOR_DEPLOYS: '1', COORDINATOR_HOME_CONTRAPTIONS: 'peek-auras' }]) {
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';
    const r = spawnSync(process.execPath, ['src/mcp.ts'], { input, encoding: 'utf8', env: { ...process.env, COORDINATOR_ROLE: 'thread', COORDINATOR_PROJECT: '1', COORDINATOR_TICKET: '1', COORDINATOR_APP_INSTRUCTIONS: '', COORDINATOR_DEPLOYS: '', COORDINATOR_HOME_CONTRAPTIONS: '', TMPDIR: '', ...env } }); // no TMPDIR: no held tool list (src/tool-hold.ts) left behind
    const tools = (JSON.parse(r.stdout.split('\n')[0]).result.tools as { name: string; description: string; inputSchema: unknown; _meta?: Record<string, unknown> }[]).filter((t) => t._meta?.['anthropic/alwaysLoad']);
    assert.deepEqual(tools.map((t) => t.name).sort(), ['ask_question', 'close_self', 'hand_off_land', 'message_coordinator', 'plan', 'set_properties', 'set_thread_status'], JSON.stringify(env));
    const sizes = tools.map((t) => ({ name: t.name, n: JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema }).length }));
    const total = sizes.reduce((s, x) => s + x.n, 0);
    const added = sizes.filter((x) => x.name === 'plan' || x.name === 'hand_off_land').reduce((s, x) => s + x.n, 0);
    const lines = sizes.sort((a, b) => b.n - a.n).map((x) => `  ${x.n} ${x.name}`);
    assert.ok(added <= ADDED_BUDGET, [`plan and hand_off_land (${JSON.stringify(env)}) are ${added} characters, over the ${ADDED_BUDGET} (1k tokens) #1275 added them for. Trim them.`, ...lines].join('\n'));
    assert.ok(
      total <= TOOLS_BUDGET,
      [`A minion's always-loaded tools (${JSON.stringify(env)}) are ${total} characters, over their budget of ${TOOLS_BUDGET}.`, 'Every minion API call re-reads them; each 1k tokens costs about $22 a week. Trim, or raise TOOLS_BUDGET with the reason in the commit message.', ...lines].join('\n'),
    );
  }
});

// #760: a minion hears about ci-failures and dispatched-workflow watching only while its branch has an open PR.
test('the PR line says more only with an open PR', () => {
  const args = ['/shared/929', '/shared/project', '/tickets', '/memory', [] as TurnMachine[], true, app] as const;
  // In the turn message since #878, so opening a PR no longer changes system-prompt.md.
  const without = turnContext(project, minion, ...args);
  const withPr = turnContext(project, minion, ...args, null, [], null, false, null, null, true);
  assert.equal(systemPrompt(project, minion, ...args), systemPrompt(project, minion, ...args, null, [], null, false, null, null, true));
  // One PR line either way; only its open-PR form carries ci-failures.
  for (const p of [without, withPr]) assert.equal(p.split('"[GitHub]: ..."').length, 2);
  assert.doesNotMatch(without, /ci-failures/);
  assert.match(withPr, /ci-failures/);
});

// The repo's CLAUDE.md (#2650): Claude Code puts it in every turn's first message, so every call re-reads it. 10,354
// characters (4.2k tokens, measured) until #2650 moved Project facts' detail to .claude/rules/checks.md, which loads only
// once a session opens code; 6,125 then, plus about 3%. Detail goes in a path-scoped rule or the doc that owns it
// (.claude/rules/agent-docs.md); raising this is a one-line edit with the reason in the commit message.
const CLAUDE_MD_BUDGET = 6_300;

test("the repo's CLAUDE.md stays within its budget", () => {
  const text = readFileSync(new URL('../CLAUDE.md', import.meta.url), 'utf8');
  const sections = text
    .split(/\n(?=## )/)
    .map((s) => `  ${s.length} ${s.split('\n')[0]}`)
    .sort((a, b) => Number(b.trim().split(' ')[0]) - Number(a.trim().split(' ')[0]));
  assert.ok(
    text.length <= CLAUDE_MD_BUDGET,
    [
      `CLAUDE.md is ${text.length} characters, over its budget of ${CLAUDE_MD_BUDGET} (about ${Math.round((text.length - CLAUDE_MD_BUDGET) / CHARS_PER_TOKEN)} tokens over).`,
      'Every turn loads it. Move detail into a path-scoped rule (.claude/rules/) or the doc that owns it, or raise CLAUDE_MD_BUDGET with the reason in the commit message.',
      ...sections,
    ].join('\n'),
  );
});
