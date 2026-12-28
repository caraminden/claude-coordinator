import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Project, Ticket } from '../src/db.ts';
import { tableText } from '../public/model-table.js';
import { fake } from './typed.ts';
import { CABALS_LINE, minionRulesLines, onboardingPrompt, PLOTS_LINE, shotLine, systemPrompt } from '../src/prompts.ts';
import { shotTool } from '../src/workspace.ts';

// Minion rules switches (#1045): each value of a per-scheme setting changes one prompt line.

const base = fake<Project>({ id: 7, name: 'Theory', instructions: '', approval_rules: '', onboarding: 'done', repo_dir: '/repo', fable_ok: 'on', builds: 'suggest', grill: 'design', gh_runners: 'ask' });
const taskmaster = fake<Ticket>({ id: 1, number: null, title: 'Taskmaster', kind: 'coordinator' });
const minion = fake<Ticket>({ id: 2, number: 5, title: 'A minion', kind: 'ticket' });
const prompt = (project: Project, ticket: Ticket, builds = false) => systemPrompt(project, ticket, '/s', '/p', '/t', '/m', [], false, '', null, [], null, builds);

test('Fable off bans Fable outright, for the Taskmaster and every minion', () => {
  assert.doesNotMatch(tableText(true), /fable/i);
  assert.match(tableText(false), /Fable is off/);
  const off = { ...base, fable_ok: 'off' as const };
  assert.doesNotMatch(prompt(off, taskmaster), /start a Fable minion only when|Fable 5\.2 may be/);
  assert.match(prompt(off, minion), /No Fable in this scheme/);
  assert.match(prompt(base, taskmaster), /start a Fable minion only when a person asks/);
  assert.doesNotMatch(prompt(base, minion), /No Fable in this scheme/);
});

test('Major builds off gives the Taskmaster the Plots line without build branches', () => {
  assert.ok(prompt(base, taskmaster, true).includes(PLOTS_LINE));
  assert.ok(!prompt({ ...base, builds: 'off' }, taskmaster, true).includes(PLOTS_LINE));
  assert.ok(prompt({ ...base, builds: 'off' }, taskmaster, true).includes(CABALS_LINE), 'goal cabals run with builds off (#2095)');
});

test('Grill adds a line naming the Citadel-wide rule only off the default', () => {
  assert.equal(minionRulesLines({ ...base }).filter((l) => /Grill/.test(l)).length, 0);
  assert.match(minionRulesLines({ ...base, grill: 'all' }).join('\n'), /Grill design-shaped features first.*every feature minion/s);
  assert.match(minionRulesLines({ ...base, grill: 'never' }).join('\n'), /no feature minion runs/);
});

test("GitHub's runners: each value has its own line", () => {
  const line = (v: Project['gh_runners']) =>
    minionRulesLines({ ...base, gh_runners: v })
      .filter((l) => /runners/.test(l))
      .join('');
  assert.match(line('ask'), /ask a person first/);
  assert.match(line('ask'), /free and unlimited on a public repo and needs no go/);
  assert.match(line('ask'), /private repo[^.]*Actions minutes/);
  assert.match(line('ask'), /larger runners[^.]*ask a person first/);
  assert.doesNotMatch(line('never'), /cost Actions minutes/);
  assert.match(line('ok'), /needs no one/);
  assert.match(line('never'), /never use them/);
  assert.match(prompt({ ...base, gh_runners: 'never' }, minion), /never use them/);
});

test('Small bugs: start states the rule for minions and the Taskmaster, ask adds nothing (#2861)', () => {
  const on = { ...base, small_bugs: 'start' as const };
  for (const t of [minion, taskmaster]) {
    const line = prompt(on, t)
      .split('\n')
      .find((l) => l.includes('Small low-risk bugs start without a card'));
    assert.ok(line);
    for (const part of ['need: start', '$10', 'Still a card:', 'saved data', 'permissions']) assert.ok(line.includes(part), part);
    assert.equal(prompt({ ...base, small_bugs: 'ask' }, t), prompt(base, t));
    assert.doesNotMatch(prompt({ ...base, small_bugs: 'ask' }, t), /start without a card/);
  }
});

test('the setup interview asks what to do with small bugs', () => {
  const text = onboardingPrompt(fake<Project>({ ...base, onboarding: 'interview', onboarding_mode: 'first-run' }), '/p');
  assert.match(text, /\(recommended\)[^\n]*Sets small_bugs/);
});

test("the shot line names a tool the scheme's repo has, else the kit's, else none (#2992)", async () => {
  const p = { ...base, shot_widths: '768,390', shot_themes: 'dark', shots_required: 1, shot_note: 'Phone first' } as const;
  const rest = 'Put them in your ready note. Phone first.';
  const repo = mkdtempSync(join(tmpdir(), 'shot-tool-'));
  try {
    const line = async (project: Project = p) => shotLine(project, await shotTool(repo));
    const kit = `UI change shots: 768, 390 px, dark theme (for a web page: \`scripts/ui-measure.mjs <url> --widths 768,390 --shots <dir>\` in the \`citadel:critique\` skill, \`--dark\` for dark). ${rest}`;
    assert.equal(await line(), kit, 'no tools folder');
    assert.equal(await line({ ...p, skills_off: 'critique' }), `UI change shots: 768, 390 px, dark theme. ${rest}`);
    mkdirSync(join(repo, 'tools'));
    for (const n of ['shotgun.ts', 'overlay-shots', 'export-shot.ts']) writeFileSync(join(repo, 'tools', n), '');
    assert.equal(await line(), kit, 'none of these is a general screenshot tool');
    writeFileSync(join(repo, 'tools', 'shot.mjs'), '');
    assert.equal(await line(), `UI change shots: 768, 390 px, dark theme (this repo's tool: \`tools/shot.mjs\`). ${rest}`);
    writeFileSync(join(repo, 'tools', 'ui-shot.ts'), '');
    assert.equal(await line(), `UI change shots: 768, 390 px, dark theme (\`tools/ui-shot.ts\` defaults to these). ${rest}`);
    assert.equal(await shotTool(null), null);
  } finally {
    rmSync(repo, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
