import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, Ticket } from '../src/db.ts';
import { systemPrompt, turnContext } from '../src/prompts.ts';
import { fake } from './typed.ts';

const project = fake<Project>({ id: 2, name: 'Citadel', instructions: '', approval_rules: '', onboarding: 'done', repo_dir: '/repo' });
const tm = fake<Ticket>({ id: 1, number: 1, title: 'Taskmaster', kind: 'coordinator' });
const prompt = (role: 'person' | 'overlord' | null, builds = true) => systemPrompt(project, tm, '/s/1', '/s/p', '/t', '/m', [], true, '', null, [], null, builds, null, null, false, role);

test('a scheme with one Taskmaster gets no role line', () => {
  const p = prompt(null);
  assert.ok(!p.includes('own Taskmaster') && !p.includes('Overlord'));
  assert.ok(p.includes('Plots: a big feature'));
});

test("a person's Taskmaster is told whose minions it owns, to use for_everyone, and leaves builds to the Overlord", () => {
  const p = prompt('person');
  assert.match(p, /one member's own Taskmaster/);
  assert.match(p, /for_everyone: true/);
  assert.ok(!p.includes('Plots: a big feature'));
});

test("the Overlord's job is the narrow list and it is not a relay hub", () => {
  const p = prompt('overlord');
  assert.match(p, /pipeline-lane/);
  assert.match(p, /not a relay hub/);
  assert.ok(p.includes('Plots: a big feature'));
});

test("a minion names its owner's Taskmaster", () => {
  const m = systemPrompt(project, { ...tm, kind: 'ticket', number: 5 }, '/s/1', '/s/p', '/t', '/m');
  assert.match(m, /the session of the person who owns you/);
});

test('a stalled minion is stepped up a tier: the Taskmaster calls update_ticket, a Sonnet minion asks for it', () => {
  const minion = fake<Ticket>({ id: 2, number: 2, title: 'M', kind: 'ticket', branch: 'ticket/2-m' });
  const m = systemPrompt(project, minion, '/s/1', '/s/p', '/t', '/m', [], true, '', null, [], null, true, null, null, false, null);
  assert.match(prompt(null), /Stalled minions step up: .*update_ticket with the next step from its tier's `then` before relaying/);
  assert.match(m, /On Sonnet, ask the Taskmaster for the next model or effort step \(`message_coordinator`, need: ask\)/);
});

test('only an advisor-trial model gets the consult lines (#954)', () => {
  const turn = (model: string | null) => turnContext(project, fake<Ticket>({ id: 2, number: 2, title: 'M', kind: 'ticket', branch: 'ticket/2-m', model }), '/s/1', '/s/p', '/t', '/m');
  const on = turn('claude-sonnet-5-5+opus-advisor');
  assert.match(on, /opus advisor tool.*once with your plan before your first code edit, once with your diff summary before you ship, and again whenever a fix did not hold/);
  assert.ok(!turn('claude-sonnet-5-5').includes('advisor'));
  assert.ok(!turn(null).includes('advisor'));
});

test("every scheme's Taskmaster, whatever its role, is told once to start everything and limit heavy work (#1488)", () => {
  for (const role of [null, 'person', 'overlord'] as const) {
    const p = systemPrompt({ ...project, id: 9, name: 'Delve' }, tm, '/s/1', '/s/p', '/t', '/m', [], true, '', null, [], null, true, null, null, false, role);
    assert.equal(p.split('limit heavy work (citadel-heavy), not starts').length, 2, `${role}: the line once`);
    assert.match(p, /start_after is for code a minion needs, never for spacing/);
  }
});

test("a minion's first turn tells it to read the decisions entries added since its handoff before designing; a later turn does not", () => {
  const first = fake<Ticket>({ id: 2, number: 2, title: 'M', kind: 'ticket', branch: 'ticket/2-m', session_id: null });
  const t = turnContext(project, first, '/s/1', '/s/p', '/t', '/m');
  assert.match(t, /handoff file written earlier.*decisions-log entries added since its date or the main sha it names, the sibling's included, before you design anything/);
  const later = turnContext(project, { ...first, session_id: 'abc' }, '/s/1', '/s/p', '/t', '/m');
  assert.doesNotMatch(later, /decisions-log entries added since/);
});

// #2761 (Peek Auras' retro, #1397): a pick that reverses a premise siblings share reaches the siblings the same turn.
test('a minion that logs a reversing pick is told to message its running or sealed siblings, or its Taskmaster', () => {
  const m = fake<Ticket>({ id: 2, number: 2, title: 'M', kind: 'ticket' });
  const p = systemPrompt(project, m, '/s/2', '/s/p', '/t', '/m', [], true, '', null, [], null, true, null, null, false, null);
  assert.match(p, /reverses a premise in a handoff your parent also gave a running or sealed sibling/);
  assert.match(p, /`message_minion` that sibling in the same turn/);
  assert.match(p, /`message_coordinator` \(need: ask\)/);
  assert.match(p, /name the siblings told, or say you have none/);
});
