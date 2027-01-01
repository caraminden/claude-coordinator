// Every setting is one an agent can ask for with propose_setting, or is left out with why (#3111): a setting added later fails
// here until src/settings-registry.ts has it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiRoutes } from '../src/routes/all.ts';
import { SETTING_FIELDS } from '../src/scheme-settings.ts';
import { PARTS } from '../src/show-parts.ts';
import { hasButton, NOT_ASKED, parseValue, SETTINGS, valueText, type ButtonSetting, type Value } from '../src/settings-registry.ts';
import { HOME_SCHEME } from '../public/schemes.js';

const HOW = "Declare it in src/settings-registry.ts: in BUTTONS with its page's own save, in LINKS with why it has no button, or in NOT_ASKED with why nobody asks for it.";
const buttons = SETTINGS.filter(hasButton);
const people = apiRoutes.filter((r) => Array.isArray(r.who) && r.who.includes('person'));
const writes = people.flatMap((r) =>
  [r.method]
    .flat()
    .filter((m) => m !== 'GET' && m !== 'HEAD')
    .map((m) => ({ id: `${m} ${r.path}`, route: r })),
); // prettier-ignore

/** The page is about nothing else, so its top is the spot. */
const WHOLE_PAGE = new Set(['pause', 'skills_off', 'schedules', 'reviewers', 'members', 'contraptions', 'machines']);
/** Writes that act on one minion, card, file or row rather than change a setting. */
const ACTIONS = /^(PUT|PATCH|DELETE) \/api\/(tickets\/:ticket\b|machines\/:machine\/lend$|people\/me\b|me\/order\/|projects\/:project\/(claims|memory-files|seen-items|shared|views|reviews\/:slug\/verdicts|reviews\/pre-ship-review\/lessons)\b)/;
/** Every POST a person makes today: each does a thing once. A new one that keeps a setting goes in the registry; one that does a thing goes here. */
const POSTS = new Set(
  `artifact-data artifact-send artifacts/:artifact/pin client-errors contraptions contraptions/:name/deploy contraptions/:name/keys
  contraptions/:name/service jobs/:job/go jobs/:job/pause jobs/:job/resume jobs/:job/run-now jobs/:job/stop machines machines/:machine/check
  machines/:machine/ci-anyway machines/:machine/ci-pause machines/:machine/claude-signin machines/:machine/claude-signin/code machines/:machine/folders
  machines/:machine/folders/:name/read machines/:machine/folders/clone machines/:machine/join machines/:machine/keep-copy machines/:machine/manners
  machines/:machine/msvc-install machines/:machine/pause machines/:machine/roles/:role/setup machines/:machine/self-test machines/:machine/token
  machines/joins me/claude me/claude/code me/claude/size me/claude/use me/codex me/gemini me/gemini/code me/openrouter people people/:person/invite
  presence projects projects/:project/ci-runners projects/:project/ci/investigate projects/:project/ci/oversize-ok projects/:project/claims
  projects/:project/desktop/publish projects/:project/github projects/:project/ideas/:id projects/:project/instructions/overlaps
  projects/:project/instructions/overlaps/verdicts projects/:project/join projects/:project/look-book/guide projects/:project/look-book/rule
  projects/:project/members projects/:project/memory-proposals/:id/decide projects/:project/memory-proposals/:id/restore
  projects/:project/properties/keys projects/:project/properties/review projects/:project/properties/values projects/:project/reviews
  projects/:project/reviews/:slug/move projects/:project/reviews/:slug/restore projects/:project/reviews/audits/:template
  projects/:project/reviews/describe projects/:project/schedules projects/:project/shared/pin projects/:project/shared/uploads projects/:project/ship-lessons/take projects/:project/tickets projects/:project/tune-up projects/:project/views push/subscription releases/deploy releases/land-order
  releases/release-key releases/rollback schedules/:schedule/run schedules/:schedule/run-now ship-lines/stop slow-moments status/investigate tickets/:ticket/answer
  tickets/:ticket/approve tickets/:ticket/check tickets/:ticket/comments tickets/:ticket/continue tickets/:ticket/deliver-mail tickets/:ticket/dismiss
  tickets/:ticket/fresh-session tickets/:ticket/leave tickets/:ticket/messages tickets/:ticket/preview tickets/:ticket/requests/:id/:action
  tickets/:ticket/secret tickets/:ticket/seen tickets/:ticket/ship-card tickets/:ticket/ship-now tickets/:ticket/side tickets/:ticket/sleep tickets/:ticket/spend-mute
  tickets/:ticket/spend-stop tickets/:ticket/start tickets/:ticket/status tickets/:ticket/step tickets/:ticket/stop tickets/:ticket/time-log/explain
  tickets/:ticket/ultrareview tickets/:ticket/ultrareview/batch tickets/:ticket/ultrareview/batch/:row/start tickets/:ticket/unpark
  tickets/:ticket/unqueue tickets/:ticket/verdict tickets/:ticket/waits/:wait/cancel tickets/:ticket/wake usage/page welcome`.split(/\s+/),
);

const where: Parameters<ButtonSetting['save']>[1] = JSON.parse('{"project":{"id":7},"target":"t"}');
/** The route a button saves through, as the table names it. */
const saves = new Map(
  buttons.map((s) => {
    const { method, path } = s.save(s.kind === 'list' ? [] : null, where);
    return [s.key, `${method} ${path.replace('/7', '/:project')}`] as const;
  }),
);

/** What no entry covers: the scheme fields, the Citadel-wide switches and the routes people save through. */
function missing(fields: readonly string[], ids: readonly string[], bodyKeys: readonly string[]) {
  const keys = new Set<string>([...SETTINGS.map((s) => s.key), ...buttons.flatMap((s) => (s.field ? [s.field] : [])), ...Object.keys(NOT_ASKED)]);
  keys.add('name').add('instructions'); // scheme_name and scheme_instructions
  const routes = new Set([...saves.values(), ...SETTINGS.flatMap((s) => (hasButton(s) ? [] : s.routes)), ...Object.keys(NOT_ASKED)]);
  return [...fields.filter((f) => !keys.has(f)), ...bodyKeys.filter((k) => !keys.has(k)), ...ids.filter((id) => (id.startsWith('POST ') ? !POSTS.has(id.slice('POST /api/'.length)) : !routes.has(id) && !ACTIONS.test(id)))];
}
const appKeys = [
  ...new Set(
    [
      ...people
        .find((r) => r.path === '/api/app/settings')!
        .handler.toString()
        .matchAll(/\bbody\.(\w+)/g),
    ].map((m) => m[1]),
  ),
];

test('every setting is declared or left out with why', () => {
  assert.ok(appKeys.length >= 5, 'the Citadel-wide switches are read from their route');
  assert.deepEqual(
    missing(
      SETTING_FIELDS,
      writes.map((w) => w.id),
      appKeys,
    ),
    [],
    HOW,
  );
});

test('a new scheme field, switch or settings route is caught', () => {
  assert.deepEqual(missing(['shiny_field'], ['PUT /api/me/shiny', 'POST /api/shiny'], ['shiny_switch']), ['shiny_field', 'shiny_switch', 'PUT /api/me/shiny', 'POST /api/shiny']);
});

test('nothing is declared that is gone', () => {
  const known = new Set(writes.map((w) => w.id));
  const gone = [...saves.values(), ...SETTINGS.flatMap((s) => (hasButton(s) ? [] : s.routes)), ...Object.keys(NOT_ASKED).filter((k) => k.includes('/'))].filter((r) => !known.has(r));
  assert.deepEqual([...new Set(gone)], []);
  assert.deepEqual(
    [...POSTS].filter((p) => !known.has(`POST /api/${p}`)),
    [],
  );
});

test("each one has a key of its own, its page's name for it, and its spot", () => {
  assert.equal(new Set(SETTINGS.map((s) => s.key)).size, SETTINGS.length);
  const dir = join(import.meta.dirname, '..', 'public');
  const pages = readdirSync(dir)
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n');
  for (const s of SETTINGS) {
    const names = [s.label, s.label.split(': ')[0]];
    assert.ok(
      names.some((n) => pages.includes(n) || pages.includes(n.replace(/'/g, "\\'"))),
      `no page says "${s.label}"`,
    );
    if (s.part) assert.equal(PARTS.find((p) => p.name === s.part)?.page, s.page, `${s.key}'s spot ${s.part} is not on ${s.page} in src/show-parts.ts`);
    else assert.ok(WHOLE_PAGE.has(s.key), `${s.key} opens the top of ${s.page}: give it a spot of its own in src/show-parts.ts`);
  }
});

test('a login or key is never a button', () => {
  for (const s of SETTINGS) if (/password|secret|login|token|\bkey/i.test(s.key)) assert.ok(!hasButton(s) && s.secret, s.key);
});

test("Citadel's own scheme has Fast mode locked, as its page does", () => {
  const fast = buttons.find((s) => s.key === 'land_mode')!;
  assert.ok(fast.locked!({ id: HOME_SCHEME } as Parameters<NonNullable<ButtonSetting['locked']>>[0]));
  assert.equal(fast.locked!({ id: HOME_SCHEME + 1 } as Parameters<NonNullable<ButtonSetting['locked']>>[0]), null);
});

const of = (key: string) => buttons.find((s) => s.key === key)!;
test('a value is taken by its name or its words, and refused outside what the setting takes', () => {
  assert.equal(parseValue(of('go_from'), 'high'), 'high');
  assert.equal(parseValue(of('go_from'), 'medium and up'), 'medium');
  assert.equal(parseValue(of('cloud_sessions'), 'off'), false);
  assert.equal(parseValue(of('default_effort'), ''), '');
  assert.throws(() => parseValue(of('go_from'), 'sometimes'), /"high" \(High risk\)/);
  assert.equal(parseValue(of('msg_loop_limit'), '12'), 12);
  assert.equal(parseValue(of('outside_spend_cap'), null), null);
  for (const bad of [21, null, '', 'many']) assert.throws(() => parseValue(of('msg_loop_limit'), bad), /from 3 to 20/);
  assert.deepEqual(parseValue(of('approval_rules'), ' a \n\nb\na'), ['a', 'b']);
  assert.throws(() => parseValue(of('approval_rules'), { a: 1 }), /whole new list/);
  assert.equal(valueText(of('outside_spend_cap'), null), 'No cap');
  assert.equal(valueText(of('msg_loop_limit'), 6), '6 messages');
});

test('a warning comes with loosening a safety check, never with tightening it', () => {
  const loosens = (key: string, from: Value, to: Value) => of(key).loosens?.(from, to) ?? null;
  assert.ok(loosens('go_from', 'medium', 'high'));
  assert.equal(loosens('go_from', 'high', 'medium'), null);
  assert.ok(loosens('go_from', 'all', 'never'));
  assert.ok(loosens('try_first', 'features', 'ui'));
  assert.equal(loosens('try_first', 'never', 'ui'), null);
  assert.match(loosens('approval_rules', ['a', 'b'], ['b', 'c'])!, /before a\./);
  assert.equal(loosens('approval_rules', ['a'], ['a', 'b']), null);
  assert.ok(loosens('msg_loop_min', 10, 5));
  assert.equal(loosens('msg_loop_min', 5, 10), null);
  assert.ok(loosens('outside_spend_cap', 50, null));
  assert.equal(loosens('outside_spend_cap', null, 50), null);
  assert.ok(loosens('auto_deploy', false, true));
  assert.equal(loosens('auto_deploy', true, false), null);
});
