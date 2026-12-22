import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TurnPlace } from '../src/claude-link.ts';
import { type TurnAskFacts, type TurnChoiceFacts, turnAsk, turnChoice } from '../src/turn-launch.ts';

// #2323: the Codex-or-Claude, model and effort rules a turn starts with, as one table, with no fake claude.
const host: TurnPlace = { host: true };
const box = (container: string): TurnPlace => ({ host: false, container, configDir: '/c', home: '/h', turnsDir: '/t', env: {}, ensure: async () => {} });
const ASTRA = 'gpt-6-astra';
const NOT_LINKED = 'you are not signed in to Codex (Settings → Your account)';
const NEON = 'gemini-4-neon';
const NO_GEMINI = 'you are not signed in to Gemini (Settings → Your account)';
const NO_CONTAINER = "Codex's container isn't there yet (sign in to Codex in Settings → Your account)";

/** A minion's turn for person 7 on the host, with one person's message, signed in to Codex, its Codex container there. */
function facts(over: Omit<Partial<TurnChoiceFacts>, 'ticket'> & { ticket?: Partial<TurnChoiceFacts['ticket']> } = {}): TurnChoiceFacts {
  return {
    project: { default_effort: 'medium' },
    person: 7,
    claude: host,
    keepalive: false,
    resumed: false,
    batch: [{}],
    codexSwitch: () => false,
    codexWhy: () => null,
    codexPlace: () => box('codex-7'),
    geminiSwitch: () => false,
    geminiWhy: () => null,
    keepaliveLight: () => false,
    ...over,
    ticket: { kind: 'ticket', model: 'claude-opus-5-5', effort: null, ...over.ticket },
  };
}

const rows: [string, TurnChoiceFacts, Omit<Partial<ReturnType<typeof turnChoice>>, 'place'> & { place?: string }][] = [
  // Claude
  ['a Claude pick runs on Claude at the scheme effort', facts(), { codex: false, gemini: false, model: 'claude-opus-5-5', effort: 'medium', light: false, note: null, place: 'host' }],
  ['its own effort wins', facts({ ticket: { effort: 'high' } }), { effort: 'high' }],
  ['a Taskmaster with none set runs Opus 5.6 at medium, whatever the scheme default', facts({ ticket: { kind: 'coordinator', model: null }, project: { default_effort: 'high' } }), { model: 'claude-opus-5-6', effort: 'medium' }],
  ['a person-container turn stays there', facts({ claude: box('claude-7') }), { codex: false, place: 'claude-7' }],
  // Codex
  ['a Codex pick, signed in, on the host runs in the Codex container', facts({ ticket: { model: ASTRA } }), { codex: true, model: ASTRA, note: null, place: 'codex-7' }],
  ['a Codex pick in their own container runs there', facts({ ticket: { model: ASTRA }, claude: box('claude-7') }), { codex: true, model: ASTRA, place: 'claude-7' }],
  ['the switch puts a Claude pick on Codex, model unmapped here', facts({ codexSwitch: () => true }), { codex: true, model: 'claude-opus-5-5', place: 'codex-7' }],
  // Codex falls back to Claude
  ['a Codex pick not signed in runs on Claude’s default, saying why', facts({ ticket: { model: ASTRA }, codexWhy: () => NOT_LINKED }), { codex: false, model: null, place: 'host', note: `This minion is set to GPT-6 Astra, but ${NOT_LINKED}, so this turn runs on Claude's default model.` }],
  ['a Codex Taskmaster falls back to Opus 5.6', facts({ ticket: { kind: 'coordinator', model: ASTRA }, codexWhy: () => NOT_LINKED }), { codex: false, model: 'claude-opus-5-6' }],
  ['a host turn with no Codex container falls back', facts({ ticket: { model: ASTRA }, codexPlace: () => null }), { codex: false, model: null, place: 'host', note: `This minion is set to GPT-6 Astra, but ${NO_CONTAINER}, so this turn runs on Claude's default model.` }],
  ['the switch with no person never asks and stays on Claude', facts({ person: null, codexSwitch: () => assert.fail('asked with no person') }), { codex: false, note: null }],
  ['a Codex pick with no person says why', facts({ person: null, ticket: { model: ASTRA }, codexWhy: (p) => (p === null ? 'Codex runs only for a person' : null) }), { codex: false, note: "This minion is set to GPT-6 Astra, but Codex runs only for a person, so this turn runs on Claude's default model." }],
  ['the switch not signed in says so', facts({ codexSwitch: () => true, codexWhy: () => NOT_LINKED }), { codex: false, model: 'claude-opus-5-5', note: `Codex is switched on, but ${NOT_LINKED}, so this turn runs on Claude.` }],
  // Gemini (#2583): as Codex, in the same container; one switch at a time, and a pick wins over either switch
  ['a Gemini pick, signed in, on the host runs in the person’s container', facts({ ticket: { model: NEON } }), { gemini: true, codex: false, model: NEON, note: null, place: 'codex-7' }],
  ['a Gemini pick in their own container runs there', facts({ ticket: { model: NEON }, claude: box('claude-7') }), { gemini: true, place: 'claude-7' }],
  ['the Gemini switch puts a Claude pick on Gemini, model unmapped here', facts({ geminiSwitch: () => true }), { gemini: true, codex: false, model: 'claude-opus-5-5', place: 'codex-7' }],
  ['a Gemini pick wins over the Codex switch', facts({ ticket: { model: NEON }, codexSwitch: () => true }), { gemini: true, codex: false }],
  ['a Codex pick wins over the Gemini switch', facts({ ticket: { model: ASTRA }, geminiSwitch: () => true }), { codex: true, gemini: false }],
  ['a Gemini pick not signed in runs on Claude’s default, saying why', facts({ ticket: { model: NEON }, geminiWhy: () => NO_GEMINI }), { gemini: false, codex: false, model: null, place: 'host', note: `This minion is set to Gemini 4 Neon, but ${NO_GEMINI}, so this turn runs on Claude's default model.` }],
  ['a Gemini Taskmaster with no login falls back to Opus 5.6', facts({ ticket: { kind: 'coordinator', model: NEON }, geminiWhy: () => NO_GEMINI }), { gemini: false, model: 'claude-opus-5-6' }],
  ['the Gemini switch not signed in says so', facts({ geminiSwitch: () => true, geminiWhy: () => NO_GEMINI }), { gemini: false, model: 'claude-opus-5-5', note: `Gemini is switched on, but ${NO_GEMINI}, so this turn runs on Claude.` }],
  [
    'a host Gemini turn with no container falls back',
    facts({ ticket: { model: NEON }, codexPlace: () => null }),
    { gemini: false, model: null, place: 'host', note: "This minion is set to Gemini 4 Neon, but Gemini's container isn't there yet (sign in to Gemini in Settings → Your account), so this turn runs on Claude's default model." },
  ],
  ['a Gemini turn never runs light', facts({ ticket: { model: NEON }, batch: [{ light: true }] }), { gemini: true, light: false }],
  // Light effort (#951)
  ['a batch of success notices runs light', facts({ batch: [{ light: true }, { light: true }] }), { light: true, effort: 'low' }],
  ['one person’s message among them keeps its effort', facts({ batch: [{ light: true }, {}] }), { light: false, effort: 'medium' }],
  ['an empty batch keeps its effort', facts({ batch: [] }), { light: false }],
  ['a resume keeps its effort', facts({ batch: [{ light: true }], resumed: true }), { light: false }],
  ['a Taskmaster never runs light', facts({ ticket: { kind: 'coordinator' }, batch: [{ light: true }] }), { light: false, effort: 'medium' }],
  ['a Codex turn never runs light', facts({ ticket: { model: ASTRA }, batch: [{ light: true }] }), { codex: true, light: false }],
  ['a keepalive replays a light turn', facts({ keepalive: true, keepaliveLight: () => true, batch: [{}] }), { light: true, effort: 'low' }],
  ['a keepalive replays a full turn, whatever its batch', facts({ keepalive: true, keepaliveLight: () => false, batch: [{ light: true }] }), { light: false, effort: 'medium' }],
];

for (const [name, f, want] of rows) {
  test(name, () => {
    const got = turnChoice(f);
    const { place, ...rest } = want;
    if (place) assert.equal(got.place.host ? 'host' : got.place.container, place);
    for (const [k, v] of Object.entries(rest)) assert.deepEqual(got[k as keyof typeof rest], v, k);
  });
}

test('the Codex lookups are asked only when a rule needs them', () => {
  const never = () => assert.fail('asked');
  turnChoice(facts({ codexWhy: never, codexPlace: never }));
  turnChoice(facts({ ticket: { model: ASTRA }, codexWhy: () => NOT_LINKED, codexPlace: never }));
  turnChoice(facts({ ticket: { model: ASTRA }, claude: box('claude-7'), codexPlace: never }));
  // A keepalive's series is read only for a minion's Claude turn.
  turnChoice(facts({ keepalive: true, ticket: { kind: 'coordinator' }, keepaliveLight: never }));
  turnChoice(facts({ keepalive: true, ticket: { model: ASTRA }, keepaliveLight: never }));
  turnChoice(facts({ keepaliveLight: never }));
});

// Who a turn answers, whose machines and secrets it gets, and which relay it carries on (#2835). Cara is 1 (admin), Josh 2, Pat 3.
const people: Record<string, number> = { Cara: 1, Josh: 2, Pat: 3 };
const ask = (over: Partial<TurnAskFacts>): TurnAskFacts => ({ batch: [], resumed: false, keepalive: false, before: null, person: 2, personOf: (author) => people[author] ?? null, isAdmin: (id) => id === 1, relay: undefined, ...over });
const typed = (author: string) => ({ author, own: true });
const system = { author: 'System' };

const asks: [string, TurnAskFacts, Partial<ReturnType<typeof turnAsk>>][] = [
  ["a person's message: their machines, their secrets", ask({ batch: [typed('Josh')] }), { asker: 2, askers: [2], secretPerson: 2, from: undefined }],
  ['a turn no one asked for: the last asker, but no machines and no secrets', ask({ batch: [system], before: 3 }), { asker: 3, askers: [], secretPerson: null }],
  ['a counted resume carries on its asker and its relay', ask({ batch: [system], resumed: true, before: 3, relay: 40 }), { asker: 3, askers: [3], from: 40, secretPerson: null }],
  ['a resume no count shows (an account switch, a pause) does too', ask({ batch: [{ ...system, resumes: true }], before: 3, relay: 40 }), { asker: 3, askers: [3], from: 40 }],
  ["a person's message riding along with a resume ends its relay", ask({ batch: [{ ...system, resumes: true }, typed('Josh')], before: 2, relay: 40 }), { asker: 2, askers: [2], from: undefined, secretPerson: 2 }],
  ['of two askers, the one who is no admin', ask({ batch: [typed('Cara'), typed('Josh')], person: 1 }), { asker: 2, askers: [2], secretPerson: null }],
  // Cara, 2026-12-22, "Correct the words": what another minion or the server sends along doesn't take a person's own secrets away.
  ["a relay beside a person's message leaves them their secrets", ask({ batch: [typed('Josh'), { author: 'Fixer', from: 40, asker: 2 }] }), { asker: 2, secretPerson: 2, from: undefined }],
  ['a relay alone brings no secrets', ask({ batch: [{ author: 'Fixer', from: 40, asker: 2 }] }), { asker: 2, askers: [2], secretPerson: null, from: 40 }],
  ["a turn that runs as someone else gets none of its sender's secrets", ask({ batch: [typed('Josh')], person: 3 }), { asker: 2, secretPerson: null }],
  ['a keepalive answers its last asker', ask({ batch: [system], keepalive: true, before: 3 }), { asker: 3, askers: [3] }],
];
test('who a turn answers: its asker, machines, secrets and relay', () => {
  for (const [what, facts, want] of asks) {
    const got = turnAsk(facts);
    for (const [k, v] of Object.entries(want)) assert.deepEqual(got[k as keyof typeof got], v, `${what}: ${k}`);
  }
});
