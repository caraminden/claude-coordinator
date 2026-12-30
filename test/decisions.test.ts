import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import { loadDecisions, recheckDecisions, tellStale } from '../src/decisions-load.ts';
import assert from 'node:assert/strict';
import type { App } from '../src/http.ts';
import { fake } from './typed.ts';
import { until } from './wait.ts';
import type { Worker } from 'node:worker_threads';
import { adrDir, assemble, filterDecisions, githubHref, inScope, logAt, parseAdr, parseDecisions, parseLog, replay, searchDecisions, type Doc } from '../src/decisions.ts';

const NAMES = ['Cara Minden', 'Josh', 'Alex'];

// The Nov 19 edit to the Citadel-wide instructions, cut to the rule it changed (app_instruction_history 35).
const LAND = `## Who and tone
Casual tone.
Land, not merge (Cara, 2026-11-19, picked "Land" and, for \`fold\`, "Retire it": "fold was just for major builds, but that can probably just become "merge" into the build branch"). In everything people read, a minion's change going onto main is "landing", and "land it" is the go. A part of a page that expands is a "collapsed section".

## Who decides in a scheme (Cara, 2026-11-04: "anyone who is assigned to a scheme should have the same authority to make decisions")
Within a scheme, every member decides.`;
const SHIP = LAND.replace(
  /Land, not merge \(Cara[^\n]*/,
  `Ship, not land or merge (Cara, 2026-11-19: she first picked "Land", then later that day, on #1020's card, picked \`Ship\` over keeping "land", Check in, Accept and Integrate; for \`fold\` she picked "Retire it": "fold was just for major builds, but that can probably just become "merge" into the build branch"). In everything people read, a minion's change going onto main is "shipping", and "ship it" is the go.`,
);

test('parseDecisions reads parenthetical attributions with the rule they back', () => {
  const got = parseDecisions(SHIP, NAMES);
  assert.equal(got.length, 2);
  assert.deepEqual([got[0].who, got[0].date, got[0].rule, got[0].quote, got[0].own], ['Cara', '2026-11-19', 'Ship, not land or merge', 'Ship', true]);
  assert.ok(got[0].quotes.includes('Ship'));
  assert.deepEqual([got[1].rule, got[1].quote, got[1].own], ['Who decides in a scheme', 'anyone who is assigned to a scheme should have the same authority to make decisions', false]);
  assert.equal(got[1].line, 5);
  // At the very start of a text, the rule keeps its first letter.
  assert.equal(parseDecisions('Ship, not land (Cara, 2026-11-19: "Ship"). More.', NAMES)[0].rule, 'Ship, not land');
});

test('two attributions in one paren, a bare quoted one, and a bare mention that is not a decision', () => {
  const t = `- Links are clickable (Cara, 2026-11-09: "no reason to have a link you cant click"; Josh, 2026-11-10, extended it to documents). Any URL is a link.

Cara, 2026-11-15, on #767's card: "2 Rerun CI on flake-only red". Later, Alex, 2026-11-16 was away and nothing was decided.

Cara 2026-11-18 — "Released" should mean actually released.`;
  const got = parseDecisions(t, NAMES);
  assert.deepEqual(
    got.map((d) => [d.who, d.date, d.quote]),
    [
      ['Cara', '2026-11-09', 'no reason to have a link you cant click'],
      ['Josh', '2026-11-10', ''],
      ['Cara', '2026-11-15', '2 Rerun CI on flake-only red'],
      ['Cara', '2026-11-18', 'Released'],
    ],
  );
  assert.equal(got[0].rule, 'Links are clickable');
  assert.equal(got[1].rule, 'Links are clickable');
  // A decision in a list reads as its own item.
  const items = parseDecisions('- Say land (Cara, 2026-11-19: "Land").\n- Old CI rule (Cara, 2026-11-10: "Keep failing").', NAMES);
  assert.deepEqual(
    items.map((d) => d.text),
    ['- Say land (Cara, 2026-11-19: "Land").', '- Old CI rule (Cara, 2026-11-10: "Keep failing").'],
  );
});

test('replay: the Land then Ship edit reverses Land; a rewording or a cut does not', () => {
  const parse = (t: string) => parseDecisions(t, NAMES);
  const revs = replay([{ before: LAND, after: SHIP, at: 1, by: 'Taskmaster' }], parse);
  assert.equal(revs.length, 1);
  assert.equal(revs[0].old.rule, 'Land, not merge');
  assert.equal(revs[0].by.rule, 'Ship, not land or merge');
  // Same person and day, reworded, no words of reversal: the same decision.
  assert.deepEqual(replay([{ before: LAND, after: LAND.replace('"Retire it": "fold', '"Retire it", "fold'), at: 1, by: 'x' }], parse), []);
  // A cut with nothing in its place: hidden, so not a reversal.
  const cut = LAND.replace(/Land, not merge \(Cara[^\n]*\n/, '');
  assert.deepEqual(replay([{ before: LAND, after: cut, at: 1, by: 'x' }], parse), []);
  // A newer decision by someone else on the same rule, in the same place, reverses it.
  const newer = LAND.replace(/Land, not merge \(Cara[^)]*\)/, 'Ship, not land or merge (Josh, 2026-11-20: "ship is the word for main")');
  const r2 = replay([{ before: LAND, after: newer, at: 1, by: 'x' }], parse);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].by.who, 'Josh');
});

test('parseAdr: one decision per ADR, its title, date and first quote, and what it says it reverses', () => {
  const adr = `# 0006: A land's CI run that is red only on flakes gets one fresh run

Date: 2026-11-15. Minion #769.
Cara, 2026-11-15, on #767's card: "2 Rerun CI on flake-only red"; on #769's plan card: "Plan approved".

This reverses Cara's 2026-11-10 "Keep failing, log it" (bb475202) for the CI gate.`;
  const d = parseAdr(adr, NAMES)!;
  assert.deepEqual([d.rule, d.date, d.who, d.quote], ["A land's CI run that is red only on flakes gets one fresh run", '2026-11-15', 'Cara', '2 Rerun CI on flake-only red']);
  assert.deepEqual(d.refs, [{ who: 'Cara', date: '2026-11-10', quote: 'Keep failing, log it' }]);
  assert.equal(adrDir('- **Decisions log (ADRs):** `docs/decisions`.'), 'docs/decisions/');
  assert.equal(adrDir('nothing'), 'docs/adr/');
});

const HEADED = `# Decisions

Newest first.

## 2026-11-17: Player words in the web app, a phone menu (#529)

Cara, 2026-11-17, on #884's card: "fix ALL SIX ranked problems" of a walkthrough.
${'The header is "Help us test" and names the team. '.repeat(12)}
The Your PC dialog keeps Connect on top of the bar.

### What stays

\`\`\`
# 2026-11-01: a comment in code, not an entry
\`\`\`
Josh: "No to the drawer".

## remove the scrubber (#51, 2026-11-16)

A minion's pick; Cara was away.

## Notes with no date

Cara, 2026-11-15: "not an entry".
`;
const TABLED = `# Plan

### 6.4 Lighting (2026-10-22)

| Date | Decision | Source |
|---|---|---|
| 2026-10-14 | A row of another section. | User |

## 10. Decision & Change Log

| Date | Tags | Decision | Why |
|---|---|---|---|
| 2026-10-22 | #ui | **The clues live in the book:** a click opens it, \\| and all. | Cara (12:51Z): "put them in a book" |
| 2026-10-22 | #ui | ~~**A veteran's post reads one stat**~~ Replaced 2026-10-26 by "No retiree" below. | Josh: "Ok" |
| soon | #ui | Not dated. | |

## 11. Traceability

| 2026-10-23 | #ui | After the log. | |
`;

test('parseLog: a dated heading is one entry, whole, with its own title, person and quote', () => {
  const got = parseLog(HEADED, NAMES);
  assert.deepEqual(
    got.map((d) => [d.date, d.who, d.rule, d.quote, d.line]),
    [
      ['2026-11-17', 'Cara', 'Player words in the web app, a phone menu (#529)', 'fix ALL SIX ranked problems', 5],
      ['2026-11-16', '', 'Remove the scrubber (#51)', '', 18],
    ],
  );
  assert.match(got[0].full!, /Connect on top of the bar[\s\S]*No to the drawer/);
  assert.doesNotMatch(got[1].full!, /not an entry/);
});

test('parseLog: a dated table row is one entry, only in the section named, and a struck one is reversed', () => {
  const got = parseLog(TABLED, NAMES, '10');
  assert.deepEqual(
    got.map((d) => [d.date, d.who, d.rule, d.quote, d.line, d.struck]),
    [
      ['2026-10-22', 'Cara', 'The clues live in the book', 'put them in a book', 13, undefined],
      ['2026-10-22', 'Josh', "A veteran's post reads one stat", 'Ok', 14, 'Replaced 2026-10-26 by "No retiree" below.'],
    ],
  );
  const doc: Doc = { kind: 'log', place: { label: 'Decisions log', file: 'docs/plan.md', href: null }, text: TABLED, log: { section: '10' } };
  const { decisions, counts } = assemble([doc], NAMES, []);
  assert.deepEqual(counts, [{ kind: 'log', label: 'Decisions log', count: 2, files: 1 }]);
  assert.equal(decisions.find((d) => d.who === 'Josh')!.reversed!.byText, 'a later entry (Replaced 2026-10-26 by "No retiree" below.)');
});

test('parseLog: a pick on a card is the quote, not the question; "picked" and a wrapped line count too', () => {
  const quote = (body: string) => parseLog(`## 2026-12-21: A title\n\n${body}\n`, NAMES).map((d) => [d.who, d.quote]);
  assert.deepEqual(quote('Josh, on #1408\'s card: "When a friend pastes an aura?" → "Add just that aura".'), [['Josh', 'Add just that aura']]);
  assert.deepEqual(quote('Cara, 2026-12-21: "Which one?" → "The first".'), [['Cara', 'The first']]);
  assert.deepEqual(quote('Cara, on #1353\'s card, 2026-12-21: picked\n"Capture loop into passes".'), [['Cara', 'Capture loop into passes']]);
  assert.deepEqual(quote('Cara (12:51Z): "Which is right?": "Move target to ~5:00".'), [['Cara', 'Move target to ~5:00']]);
  assert.deepEqual(quote('On #120\'s card of Josh\'s ideas, Cara picked "4 Mirror display".'), [['Cara', '4 Mirror display']]);
  assert.deepEqual(quote('Cara (06:20Z, on the Josh account she tests with (her note)), "Which?": "Leave both".'), [['Cara', 'Leave both']]);
  assert.deepEqual(quote('Cara\'s card, on the Josh account she tests with, "Which?": "Leave both".'), [['Cara', 'Leave both']]);
  assert.deepEqual(quote('Cara was away. The header says "Help us test".'), [['', '']]);
});

test('logAt: the log file the Project facts line names; an ADR folder or a section of CLAUDE.md is none', () => {
  assert.deepEqual(logAt('- **Decisions log (ADRs):** `docs/decisions.md`, newest first.'), { file: 'docs/decisions.md' });
  assert.deepEqual(logAt('- **Decisions log (ADRs):** `docs/MasterPlan.md` §10, a dated table.'), { file: 'docs/MasterPlan.md', section: '10' });
  for (const none of ['', '- **Decisions log (ADRs):** `docs/adr/`.', '- **Decisions log (ADRs):** the "Decisions log" section below. The first goes in `docs/adr/`.', '- **Decisions log:** `CLAUDE.md`, a section.', '- **Decisions log:** `../other/decisions.md`.']) assert.equal(logAt(none), null, none);
});

test('assemble and search: words deep in a log entry find it, also when a rule already quotes it', () => {
  const log: Doc = { kind: 'log', place: { label: 'Decisions log', file: 'docs/decisions.md', href: null }, text: HEADED, log: {} };
  const rule: Doc = { kind: 'repo', place: { label: 'CLAUDE.md', file: 'CLAUDE.md', href: null }, text: '- Six fixes (Cara, 2026-11-17: "fix ALL SIX ranked problems").' };
  for (const docs of [[log], [rule, log]]) {
    const { decisions } = assemble(docs, NAMES, []);
    assert.equal(decisions.length, 2);
    const [hit, ...rest] = searchDecisions(decisions, 'Connect top bar');
    assert.equal(rest.length, 0);
    assert.equal(hit.places.at(-1)!.kind, 'log');
    assert.match(hit.text, /Connect on top of the bar/);
    assert.deepEqual(filterDecisions(decisions, 'Connect top bar'), [hit], "the page's search finds it too, with the same stretch");
  }
});

test('assemble: counts per source, memory repeats join, history reversals link both ways, named reversals and stale copies', () => {
  const memory = `---
name: land
description: "Cara 2026-11-19 picked \\"land\\", then reversed to \\"ship\\""
---
Current word (Cara, 2026-11-19, on #1020's card): she picked \`Ship\` over keeping "land"; earlier she had picked "Land".`;
  const echo = `---
name: who-decides
---
Members decide (Cara, 2026-11-04: "anyone who is assigned to a scheme should have the same authority to make decisions").`;
  const staleRule = `# Rules\n\n- Say land (Cara, 2026-11-19: "Retire it" and "Land").\n- Old CI rule (Cara, 2026-11-10: "Keep failing, log it").`;
  const adr = `# 0006: Rerun flakes\n\nDate: 2026-11-15.\nCara, 2026-11-15: "Rerun CI".\n\nThis reverses Cara's 2026-11-10 "Keep failing, log it".`;
  const docs: Doc[] = [
    { kind: 'citadel', place: { label: 'Citadel-wide instructions', href: '#/p/2/app-instructions' }, text: SHIP, edits: [{ before: LAND, after: SHIP, at: 5, by: 'Taskmaster' }] },
    { kind: 'repo', place: { label: 'Repo CLAUDE.md and rules', file: '.claude/rules/x.md', href: null }, text: staleRule },
    { kind: 'adr', place: { label: 'ADRs', file: 'docs/adr/0006.md', href: 'https://github.com/o/r/blob/main/docs/adr/0006.md' }, text: adr, adr: true },
    { kind: 'memory', place: { label: 'Memory', file: 'land.md', href: '#/p/2/memory' }, text: memory },
    { kind: 'memory', place: { label: 'Memory', file: 'who-decides.md', href: '#/p/2/memory' }, text: echo },
  ];
  const { decisions, counts } = assemble(docs, NAMES, ['repo', 'memory']);
  assert.deepEqual(
    counts.map((c) => [c.kind, c.count, c.files]),
    [
      ['citadel', 2],
      ['repo', 2],
      ['adr', 1],
      ['memory', 3],
    ].map(([k, n]) => [k, n, k === 'memory' ? 2 : 1]),
  );
  const land = decisions.find((d) => d.rule === 'Land, not merge')!;
  const ship = decisions.find((d) => d.rule === 'Ship, not land or merge')!;
  assert.ok(land.reversed);
  assert.equal(land.reversed.by, ship.id);
  assert.deepEqual(ship.reverses, [land.id]);
  assert.deepEqual(land.places, []);
  // The repo rule still quoting "Retire it" with "Land" on the same day, without saying it was reversed, is a stale copy.
  assert.deepEqual(
    land.reversed.stale.map((p) => p.file),
    ['.claude/rules/x.md'],
  );
  // The memory note repeating "who decides" joins that row.
  const who = decisions.find((d) => d.rule === 'Who decides in a scheme')!;
  assert.deepEqual(
    who.places.map((p) => p.kind),
    ['citadel', 'memory'],
  );
  // Written in this scheme's memory too, so it shows under This scheme as well as Citadel-wide.
  assert.ok(inScope(who, 'scheme') && inScope(who, 'citadel'));
  assert.ok(!inScope(decisions.find((d) => d.rule === 'Rerun flakes')!, 'citadel'));
  // The ADR's "This reverses Cara's 2026-11-10 …" marks the rule that still says it, and lists it as the copy to clean.
  const ci = decisions.find((d) => d.quote === 'Keep failing, log it')!;
  assert.equal(ci.reversed!.by, decisions.find((d) => d.rule === 'Rerun flakes')!.id);
  assert.deepEqual(
    ci.reversed!.stale.map((p) => p.file),
    ['.claude/rules/x.md'],
  );
  // Newest first; the tool's search finds the same entries.
  assert.ok(decisions[0].date >= decisions.at(-1)!.date);
  assert.deepEqual(
    searchDecisions(decisions, 'land merge')
      .map((d) => d.id)
      .slice(0, 2)
      .sort(),
    [land.id, ship.id].sort(),
  );
});

test('githubHref links GitHub repos and nothing else', () => {
  assert.equal(githubHref('https://github.com/o/r.git', 'main', 'docs/adr/a b.md', 3), 'https://github.com/o/r/blob/main/docs/adr/a%20b.md#L3');
  assert.equal(githubHref('git@github.com:o/r.git', 'abc', 'CLAUDE.md'), 'https://github.com/o/r/blob/abc/CLAUDE.md');
  assert.equal(githubHref('/some/folder', 'main', 'CLAUDE.md'), null);
});

test('loadDecisions: the Land then Ship save shows as a reversal, and its Taskmaster gets one held note for the copy left behind', async () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'decisions-')), 'db.sqlite'));
  store.createUser({ name: 'Cara', login: 'cara' });
  const project = store.createProject('Peek', null);
  const tm = store.createTicket({ project_id: project.id, title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara', kind: 'coordinator' });
  const mail: string[] = [];
  const app = fake<App>({ store, claude: fake<App['claude']>({ accounts: () => null, configDir: () => null }), runner: fake<App['runner']>({ leaveMail: (to: number, _a: string, text: string) => mail.push(`${to}|${text}`) }) });
  store.setAppInstructions(LAND, 'Cara');
  store.setProjectInstructions(project.id, '- Say land (Cara, 2026-11-19: "Retire it" and "Land").', 'Cara');
  const first = await loadDecisions(app, store.getProject(project.id)!);
  assert.ok(first.decisions.some((d) => d.rule === 'Land, not merge' && !d.reversed));
  assert.deepEqual(mail, [], 'the first look only records');
  store.setAppInstructions(SHIP, 'Taskmaster');
  const { decisions, counts } = await loadDecisions(app, store.getProject(project.id)!);
  const land = decisions.find((d) => d.rule === 'Land, not merge')!;
  assert.equal(decisions.find((d) => d.id === land.reversed!.by)!.rule, 'Ship, not land or merge');
  assert.equal(land.reversed!.editor, 'Taskmaster');
  assert.deepEqual(
    land.reversed!.stale.map((p) => p.label),
    ['Scheme instructions'],
  );
  assert.ok(counts.find((c) => c.kind === 'kit')!.count > 0, "the kit is read from the server's checkout");
  assert.equal(mail.length, 1);
  assert.match(mail[0], new RegExp(`^${tm.id}\\|.*Land, not merge.*Ship, not land or merge.*Still written in: Scheme instructions`, 's'));
  await loadDecisions(app, store.getProject(project.id)!);
  store.setProjectInstructions(project.id, '- Say land (Cara, 2026-11-19: "Retire it" and "Land"). Again.', 'Cara');
  await loadDecisions(app, store.getProject(project.id)!);
  assert.equal(mail.length, 1, 'told once per reversal');
});

test("loadDecisions reads a repo's rules but never through a symlink", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  const store = new Store(join(dir, 'db.sqlite'));
  store.createUser({ name: 'Cara', login: 'cara' });
  const project = store.createProject('Linked', null);
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'rules', 'real.md'), '- Real rule (Cara, 2026-11-19: "kept").\n');
  writeFileSync(join(dir, 'outside.md'), '- Outside rule (Cara, 2026-11-19: "leaked").\n');
  symlinkSync(join(dir, 'outside.md'), join(repo, '.claude', 'rules', 'link.md'));
  symlinkSync(dir, join(repo, '.claude', 'rules', 'folder'));
  store.setProjectRepoDir(project.id, repo);
  const app = fake<App>({ store, claude: fake<App['claude']>({ accounts: () => null, configDir: () => null }), runner: fake<App['runner']>({ leaveMail: () => {} }) });
  const { decisions } = await loadDecisions(app, store.getProject(project.id)!);
  const rules = decisions.filter((d) => d.places.some((p) => p.kind === 'repo')).map((d) => d.rule);
  assert.deepEqual(rules, ['Real rule']);
});

test("loadDecisions reads the scheme's own log, once, and a missing one is no error", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'db.sqlite'));
  store.createUser({ name: 'Cara', login: 'cara' });
  const project = store.createProject('Logged', null);
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  store.setProjectRepoDir(project.id, repo);
  const app = fake<App>({ store, claude: fake<App['claude']>({ accounts: () => null, configDir: () => null }), runner: fake<App['runner']>({ leaveMail: () => {} }) });
  const load = async (facts: string) => {
    writeFileSync(join(repo, 'CLAUDE.md'), facts);
    const { decisions, counts } = await loadDecisions(app, store.getProject(project.id)!);
    return { rules: decisions.filter((d) => d.scope === 'scheme').map((d) => d.rule), log: counts.find((c) => c.kind === 'log')?.count };
  };
  const line = '- **Decisions log (ADRs):** `docs/decisions.md`, newest first.\n';
  assert.deepEqual(await load(line), { rules: [], log: undefined });
  writeFileSync(join(repo, 'docs', 'decisions.md'), HEADED);
  assert.deepEqual(await load(line), { rules: ['Player words in the web app, a phone menu (#529)', 'Remove the scrubber (#51)'], log: 2 });
  const own = '- **Decisions log:** `CLAUDE.md`, "Log" below.\n\n## Log\n\n- Say ship (Cara, 2026-11-19: "Ship").\n';
  assert.deepEqual(await load(own), { rules: ['Say ship'], log: undefined });
});

test('a first look whose git history could not be read records nothing, so the next load does not mail every old reversal (2ME8)', () => {
  const settings = new Map<string, unknown>();
  const mail: string[] = [];
  const app = {
    store: { getSetting: (k: string) => settings.get(k), setSetting: (k: string, v: unknown) => void settings.set(k, v), getOverlord: () => ({ id: 1 }) },
    runner: { leaveMail: (_id: number, _from: string, text: string) => void mail.push(text) },
  } as unknown as Parameters<typeof tellStale>[0];
  const reversed = { id: 'a', rule: 'r', quote: '', who: 'Cara', date: '2026-11-01', reversed: { by: 'b', byText: 'later', stale: [{ label: 'CLAUDE.md', file: 'CLAUDE.md', line: 3 }] } } as unknown as Parameters<typeof tellStale>[2]['decisions'][number];
  const list = { decisions: [reversed], counts: [] } as unknown as Parameters<typeof tellStale>[2];
  tellStale(app, { id: 7 } as Parameters<typeof tellStale>[1], list, true);
  assert.equal(settings.has('decisions_told:7'), false, 'a failed history read is not recorded as a first look');
  tellStale(app, { id: 7 } as Parameters<typeof tellStale>[1], list);
  assert.deepEqual(settings.get('decisions_told:7'), ['a'], 'the next look, with its history read, is the first');
  assert.equal(mail.length, 0, 'and mails nothing');
});

test("loadDecisions parses and replays off the server's thread, and gives the list assemble would (#2908)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  const store = new Store(join(dir, 'db.sqlite'));
  store.createUser({ name: 'Cara', login: 'cara' });
  const project = store.createProject('Off', null);
  store.setAppInstructions(LAND, 'Cara');
  store.setAppInstructions(SHIP, 'Taskmaster');
  const app = fake<App>({ store, claude: fake<App['claude']>({ accounts: () => null, configDir: () => null }), runner: fake<App['runner']>({ leaveMail: () => {} }) });
  // Every parse and replay compares decisions through norm(), which calls normalize: a call seen here ran on this thread.
  const real = String.prototype.normalize;
  let here = 0;
  String.prototype.normalize = function (this: string, form?: string) {
    here++;
    return real.call(this, form);
  };
  try {
    const [first, second] = await Promise.all([loadDecisions(app, store.getProject(project.id)!), loadDecisions(app, store.getProject(project.id)!)]);
    assert.equal(first, second, 'two loads at once share one worker');
    const { decisions } = first;
    assert.equal(here, 0, 'nothing was parsed on the server thread');
    const [row] = store.appInstructionHistory(1);
    const doc: Doc = { kind: 'citadel', place: { label: 'Citadel-wide instructions', href: `#/p/${project.id}/app-instructions` }, text: SHIP, edits: [{ before: row.old_text, after: row.new_text, at: row.at, by: row.by, href: `#/p/${project.id}/app-instructions` }] };
    const want = assemble([doc], ['Cara'], ['scheme', 'repo', 'memory']).decisions.find((d) => d.reversed)!;
    assert.ok(here > 0, 'the count sees a parse on this thread');
    assert.equal(want.rule, 'Land, not merge');
    assert.deepEqual(
      decisions.find((d) => d.id === want.id),
      want,
    );
  } finally {
    String.prototype.normalize = real;
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

/** A store with one scheme and its Taskmaster, the notes it was left, and every worker started, until `stop`; `started` is called as each starts. */
function offThread(started: (w: Worker, n: number) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  const store = new Store(join(dir, 'db.sqlite'));
  store.createUser({ name: 'Cara', login: 'cara' });
  const { id } = store.createProject('Off', null);
  store.createTicket({ project_id: id, title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara', kind: 'coordinator' });
  const mail: string[] = [];
  const app = fake<App>({ store, claude: fake<App['claude']>({ accounts: () => null, configDir: () => null }), runner: fake<App['runner']>({ leaveMail: (_to: number, _a: string, text: string) => mail.push(text) }) });
  const workers: Worker[] = [];
  const seen = (w: Worker) => started(w, workers.push(w));
  process.on('worker', seen);
  const stop = () => {
    process.off('worker', seen);
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  };
  return { store, app, mail, workers, stop, project: () => store.getProject(id)! };
}

test('a read overtaken by a newer save sends no note about a copy that save removed (#2908)', async () => {
  let answer: (() => void) | null = null;
  const t = offThread((w, n) => {
    if (n !== 2) return;
    // Hold the older read's answer until the newer read is done.
    const [deliver] = w.listeners('message');
    w.removeAllListeners('message');
    w.removeAllListeners('exit');
    w.once('message', (list) => (answer = () => deliver.call(w, list)));
  });
  try {
    t.store.setAppInstructions(LAND, 'Cara');
    t.store.setProjectInstructions(t.project().id, '- Say land (Cara, 2026-11-19: "Retire it" and "Land").', 'Cara');
    await loadDecisions(t.app, t.project());
    t.store.setAppInstructions(SHIP, 'Taskmaster');
    const older = loadDecisions(t.app, t.project());
    const deliver = await until('the older read is parsed', () => answer);
    t.store.setProjectInstructions(t.project().id, '- Nothing dated.', 'Cara');
    await loadDecisions(t.app, t.project());
    deliver();
    const { decisions } = await older;
    assert.ok(
      decisions.some((d) => d.reversed?.stale.length),
      'the older read did see the copy',
    );
    assert.deepEqual(t.mail, []);
  } finally {
    t.stop();
  }
});

test('saves in a burst recheck a scheme once more, on the newest text, not once each (#2908)', async () => {
  const t = offThread();
  try {
    const runs = [1, 2, 3, 4, 5].map((n) => {
      t.store.setProjectInstructions(t.project().id, `- Rule ${n} (Cara, 2026-11-19: "pick ${n}").`, 'Cara');
      return recheckDecisions(t.app, [t.project()]);
    });
    await Promise.all(runs);
    assert.equal(t.workers.length, 2, 'the first save and the last');
    const { decisions } = await loadDecisions(t.app, t.project());
    assert.equal(t.workers.length, 2, 'the newest text was already read');
    assert.ok(decisions.some((d) => d.rule === 'Rule 5' && !d.reversed));
  } finally {
    t.stop();
  }
});
