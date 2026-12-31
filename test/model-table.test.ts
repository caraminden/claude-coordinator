import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BY_TYPE, CLAUDE_MODELS, EFFORT_LEVELS, FALLBACK, guessType, pickFor, tableText, tierSummary, TIERS } from '../public/model-table.js';
import { EFFORTS, MODELS } from '../src/db.ts';
import type { Project, Ticket } from '../src/db-rows.ts';
import { systemPrompt } from '../src/prompts.ts';
import { fake } from './typed.ts';

// The model table (#698): one copy that the prompt and the server's starts read.

test('every pick in the table is a model and effort the server takes', () => {
  for (const p of [...TIERS, ...Object.values(BY_TYPE), FALLBACK]) {
    assert.ok((MODELS as readonly string[]).includes(p.model), p.model);
    assert.ok((EFFORTS as readonly string[]).includes(p.effort), p.effort);
  }
  assert.deepEqual(
    CLAUDE_MODELS.map(([id]) => id),
    MODELS.filter((m) => m.startsWith('claude-')),
  );
  assert.deepEqual(EFFORT_LEVELS, [...EFFORTS]);
});

test('a type picks its tier; no type, or other, the fallback; each pick is a fresh object', () => {
  assert.deepEqual(pickFor('other'), FALLBACK);
  assert.deepEqual(pickFor(undefined), FALLBACK);
  pickFor(null).model = 'x';
  assert.notEqual(FALLBACK.model, 'x');
});

test("the box guesses the type from a first message's words", () => {
  const cases: [string, string | null][] = [
    ['The settings link is broken on phones', 'bug'],
    ['Fix the flaky land test', 'bug'],
    ['Rename the inbox in the docs', 'chore'],
    ['Investigate why the board is slow', 'research'],
    ['Brainstorm ideas for the shelf', 'ideation'],
    ['A mockup of the new rail', 'design'],
    ['Add a usage bar to the top bar', 'feature'],
    ['Hmm, something about the inbox', null],
    ['', null],
  ];
  for (const [text, type] of cases) assert.equal(guessType(text), type, text);
});

test("the Taskmaster's prompt carries the table, with every tier's model and effort", () => {
  const project = fake<Project>({ id: 2, name: 'Citadel', instructions: '', approval_rules: '', onboarding: 'done', repo_dir: '/repo' });
  const prompt = systemPrompt(project, fake<Ticket>({ id: 1, number: null, title: 'Taskmaster', kind: 'coordinator' }), '/s', '/p', '/t', '/m', [], true, '');
  assert.ok(prompt.includes(tableText()));
  assert.doesNotMatch(prompt, /leave both out/i);
});

test('the medium trial row names what stays high and stays after the high row (ADR 0068)', () => {
  const [first, trial] = TIERS.filter((t) => /hardest work/.test(t.work));
  assert.equal(first.effort, 'high');
  assert.equal(trial.effort, 'medium');
  for (const word of ['pipeline', 'runner', 'tripwire', 'sign-in', 'saved data', 'migration', 'review']) assert.ok(trial.work.includes(word), word);
});

test('the picked-because line names who chose (#1061)', async () => {
  const { pickReason } = await import('../public/model-table.js');
  assert.equal(pickReason('table', 'bug', 'claude-sonnet-5-5', 'medium'), 'bug → Sonnet 5.5 medium');
  assert.equal(pickReason('Josh', null, 'claude-opus-5-5', 'high'), 'set by Josh: Opus 5.5 high');
  assert.match(pickReason('step-up', null, 'claude-opus-5-5', 'medium'), /^changed by the Taskmaster/);
});

test('the Taskmaster prompt: no tier is on Fable, Taskmasters run at medium, and the cap is told to whoever asks (ADR 0055)', () => {
  const project = fake<Project>({ id: 2, name: 'Citadel', instructions: '', approval_rules: '', onboarding: 'done', repo_dir: '/repo', fable_ok: 'on' });
  const t = fake<Ticket>({ id: 1, number: null, title: 'Taskmaster', kind: 'coordinator' });
  const args: [Project, Ticket, string, string, string, string, [], boolean, string, null, [], null, boolean, null, null, boolean, null, []] = [project, t, '/s', '/p', '/t', '/m', [], true, '', null, [], null, false, null, null, false, null, []];
  const under = systemPrompt(...args, false),
    over = systemPrompt(...args, true);
  assert.ok(!TIERS.some((tier) => /fable/.test(tier.model)), 'no tier starts on Fable');
  assert.match(under, /start a Fable minion only when a person asks/);
  assert.match(under, /A Taskmaster runs on Opus 5\.6 at medium unless/);
  assert.doesNotMatch(under, /then Fable|Fable-tier|over the weekly cap/);
  assert.match(over, /Fable use is over the weekly cap[^.]*tell a person who asks for Fable/);
});

test('medium is the Opus default, art included, and art steps to high when its critic keeps failing it (ADR 0055, 0081)', () => {
  for (const type of ['feature', 'design', 'ideation', 'research', 'art']) assert.deepEqual(pickFor(type), { model: 'claude-opus-5-6', effort: 'medium' }, type);
  const medium = TIERS.find((t) => t.short === 'for features and design')!;
  assert.match(medium.work, /\bart\b/);
  assert.match(medium.then!, /^high .*art when a piece keeps failing its critic/);
  for (const t of TIERS.filter((t) => t.effort === 'high' || /hardest work/.test(t.work))) assert.doesNotMatch(t.work, /\bart\b/);
});

test("the model tiers moved out of every minion's prompt render in citadel:subagents and citadel:briefing from the table (#1574)", () => {
  const line = `Models by kind of work, from the Taskmaster's model table: ${tierSummary()}.`;
  const minion = systemPrompt(fake<Project>({ id: 2, name: 'Citadel', instructions: '', approval_rules: '', onboarding: 'done', repo_dir: '/repo' }), fake<Ticket>({ id: 9, number: 9, title: 'x', kind: 'ticket', branch: 'ticket/9-x' }), '/shared/9', '/shared/project', '/tickets', '/memory', [], true, '');
  assert.ok(!minion.includes('Models by kind of work'), 'the line left the minion prompt');
  const kit = join(import.meta.dirname, '..', 'kit');
  // In Citadel's repo the script finds public/; in a turn's kit copy, the table the server put beside it.
  const run = (file: string) => execFileSync(process.execPath, [file], { encoding: 'utf8' });
  assert.equal(run(join(kit, 'model-tiers.ts')).trim(), line);
  assert.doesNotMatch(line, /Fable/);
  const copy = mkdtempSync(join(tmpdir(), 'kit-'));
  try {
    copyFileSync(join(kit, 'model-tiers.ts'), join(copy, 'model-tiers.ts'));
    assert.match(run(join(copy, 'model-tiers.ts')), /couldn't be read here; ask the Taskmaster/);
    copyFileSync(join(kit, '..', 'public', 'model-table.js'), join(copy, 'model-table.js'));
    assert.equal(run(join(copy, 'model-tiers.ts')).trim(), line);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});
