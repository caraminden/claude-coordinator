import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { briefWarning, handoffSetWarning, namedFiles, type ProofContext, proofWarnings, shipGoWarning } from '../src/brief-lint.ts';
import { agentToken, bootServer } from './helpers.ts';
import { json } from './typed.ts';

// The check on new briefs (#1108, citadel:briefing): a warning, never a refusal, when an agent's brief
// has no quoted words from a person or no "Done when".
const unsearched = 'Goal: a retry button.\n\nJosh, 2026-11-19: "Go on the retry button"\n\nDone when\n- A failed upload shows Retry.\n\nAlready shipped on this: nothing found (2026-11-19).\nLeave alone: the upload queue.';
const complete = `${unsearched}\nExisting software: none applies, a button on our own page.`;

test('a complete brief gets no warning; each missing part is named', () => {
  assert.equal(briefWarning(complete), null);
  assert.equal(briefWarning('Josh:\n> go on the retry button\nDone-when: Retry shows. Already shipped on this: nothing found. Leave alone: x.'), null, 'a > quote and done-when count');
  assert.equal(briefWarning('Cara said “make the bar the scheme total”. Done when the bar reads it. Already shipped on this: none. Leave alone: x.'), null, 'curly quotes count');

  const noQuote = briefWarning('Add a retry button. Done when a failed upload shows Retry.');
  assert.match(noQuote!, /no quoted words from a person/);
  assert.doesNotMatch(noQuote!, /Done when"/);
  const noDone = briefWarning('Josh, 2026-11-19: "Go on the retry button". Add it.');
  assert.match(noDone!, /no "Done when"/);
  assert.doesNotMatch(noDone!, /quoted words/);
  assert.match(briefWarning('Add a retry button with a "Retry" label.')!, /quoted words from a person.*and no "Done when"/, 'a one-word label is not a quote');
  assert.match(noDone!, /never|still created/, 'it says the minion was made');
});

test('a feature or design brief with no sign that past decisions were searched is warned about (#2990)', () => {
  // The TWIReader shape: the person's ask is quoted and dated, and nothing says decisions were looked up.
  for (const type of ['feature', 'design']) assert.match(briefWarning(complete, type)!, /past decisions.*still created/);
  for (const type of ['bug', 'chore', undefined]) assert.equal(briefWarning(complete, type), null, String(type));
  const signs = [
    'Ruled out or tried: searched, none.',
    'Searched decisions, none on this check.',
    '- search_decisions for keys in Sort: nothing that settles this.',
    'Ruled out or tried: Cara, 2026-11-17: "I am not going to correct one off things"',
    '## Ruled out or tried\n\n- One-off fixes (Cara, Nov 17): "I am not going to correct one off things"',
    'A decision to keep: Cara\'s 2026-11-17 "I am not going to correct one off things".',
  ];
  for (const sign of signs) assert.equal(briefWarning(`${complete}\n\n${sign}`, 'feature'), null, sign);
  const not = [
    'Already shipped: searched main, nothing found.',
    'Run search_decisions before you build.',
    'Ruled out or tried: nothing yet.',
    'Cara, 2026-12-01: "make the decisions page load faster"',
    'The search box on the decisions page shows nothing.',
    'Already shipped on this: searched, none.',
    '## Already shipped on this\n\nSearched, none.',
  ];
  for (const line of not) assert.match(briefWarning(`${complete}\n\n${line}`, 'feature')!, /past decisions/, line);
});

test("a ruling of the writer's own stated as settled is warned about (#3258)", () => {
  const warns = [
    // TWIReader #179's line, which its choices page then stated as settled.
    'Drawing it into the film is ruled out by the Taskmaster: the app can do it for finished films too.',
    'A per-person toggle: ruled out by me.',
    'Ruled out (Taskmaster): a second export.',
    'My ruling: no second export.',
  ];
  for (const line of warns) assert.match(briefWarning(`${complete}\n\n${line}`) ?? '', /ruling it states as settled.*still created/, line);
  const passes = [
    'Ruled out: a per-person toggle (Cara, 2026-11-18: "no toggle at all").',
    'A second matcher: ruled out (Taskmaster\'s brief, 2026-11-29: "Extend that list").',
    'Their page said "ruled out by the Taskmaster" and named no cost.',
    'My recommendation, put it to them: draw it over the film; exports would lack it.',
    'Out of scope and ruled out: a second export. Already diagnosed by the Taskmaster.',
    '## Ruled out or tried\n\nNothing yet.',
    // A diagnosis, a negation and "rules" the noun aren't rulings.
    'I ruled out a stale cache: restarted, still red.',
    'The Taskmaster ruled out the database as the cause by restarting it.',
    'Nothing was ruled out by the Taskmaster.',
    'Read the house rules written by the Taskmaster.',
    'The scheme rules are edited by me and Josh.',
  ];
  for (const line of passes) assert.equal(briefWarning(`${complete}\n\n${line}`), null, line);
});

// A cut-down TWIReader #136: an art brief that names tools of its own and says nothing about software that exists.
const goblins = `${unsearched}

## 2. Their words
**Cara, 2026-12-30:** "Lets go with code for characters inspired by image model concept art"

Three Goblins exist as jointed code figures, seen from the side, coming toward us and going away.
#130 has the figure tools you start from. What worked for Erin: match an approved painting first.`;

test('a feature, design, art or research brief with no look at existing software is warned about (#3200)', () => {
  const warn = /existing software.*Existing software: looked at.*still created/i;
  for (const type of ['feature', 'design', 'art', 'research']) assert.match(briefWarning(`${goblins}\nSearched decisions, none.`, type) ?? '', warn, type);
  for (const type of ['bug', 'chore', 'ideation', 'other', undefined]) assert.equal(briefWarning(goblins, type), null, String(type));
  const art = (line: string) => briefWarning(`${goblins}\n\n${line}`, 'art');
  const passes = [
    'Existing software: looked at Blender, MPFB; using Blender',
    'Existing software: none applies, a wording change on our own page',
    '- **Existing software:** looked at Blender and MPFB, neither draws our line style.',
    'Existing software: none, one more condition in our own brief check.',
    '## Existing software\n\nLooked at Blender and MPFB; using Blender.',
    'Existing software:\n- Blender: fits, using it\n- MPFB: bodies only',
    '6. Existing software: looked at Godot; it fits, using it',
  ];
  for (const line of passes) assert.equal(art(line), null, line);
  const warns = [
    'Existing software:',
    'Existing software: none',
    'Existing software: none applies.',
    'Existing software: none applies here',
    'Existing software: n/a',
    'Existing software: TBD',
    'Existing software: <what was looked at, and why it is used or does not fit>',
    '## Existing software\n\n## Leave alone\nThe queue and the film.',
    'Existing software:\n\nLeave the queue alone.',
    '## Existing software\n\nLeave alone: the queue and the film.',
    'Cara, 2026-12-31: "Existing software: looked at Blender, MPFB; using Blender"',
    '> Existing software: looked at Blender, MPFB; using Blender',
    'The slot reads `Existing software: none applies, <why>`.',
    'We should look at existing software.',
  ];
  for (const line of warns) assert.match(art(line) ?? '', warn, line);
});

test('a brief that stops a high-risk ship for a go the scheme does not ask for is warned about (#2906)', () => {
  const warns = [
    // Mandate #258's and Peek Auras #1495's own lines.
    '- If the SYNC-5 fix changes how undo works, it is high risk: stop before shipping and ask with a ship card. Any member of the scheme can give the go.',
    "Two pieces, both high risk. capture-loop-7 edits the overlay crate: stop before shipping it and ask for a member's go with an ask_question card (kind ship), in plain words.",
    "High risk: ships only on a member's go.",
    'It is high-risk, so ask for a go before shipping.',
    'Cara, 2026-12-22: "Fix the undo bug"\n\nHigh risk, so it waits for a ship card.',
    'High risk: stop before shipping and ask with a ship card. Never stop the server.',
    'High risk (risk_kind: other): stop before shipping and ask with a ship card.',
  ];
  for (const text of warns) assert.match(shipGoWarning(text) ?? '', /^Ship check .*still created/, text);
  const quiet = [
    complete,
    'High risk (`src/tripwire.ts`): stop before shipping and ask with a ship card.',
    'High risk: it deletes saved data, so stop before shipping and ask with a ship card.',
    'High risk: it changes sign-in. Ask for a go before shipping.',
    "High risk: it edits tools/land.sh, so it needs a member's go on a ship card.",
    'Cara, 2026-12-22: "let me try it first"\n\nHigh risk: stop before shipping and ask with a ship card.',
    '> show me before it goes live\n\nHigh risk: stop before shipping and ask with a ship card.',
    'Goal: briefs no longer say "high risk: stop before shipping and ask with a ship card".',
    "High risk ships by itself here: don't stop before shipping.",
    'High risk (`risk_kind`: `access`): stop before shipping and ask with a ship card.',
    'High risk. When the worker stops, the queue should still go on.',
    'High risk: it edits tools/boot-check.ts, so stop before shipping and ask with a ship card.',
    'High risk. Run the drills before shipping.',
    'Stop before shipping and ask Josh which colour he wants.',
  ];
  for (const text of quiet) assert.equal(shipGoWarning(text), null, text);
});

const root = mkdtempSync(join(tmpdir(), 'brief-lint-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('the already-shipped and leave-alone parts are each named when missing', () => {
  const w = briefWarning('Josh, 2026-11-19: "Go on the retry button". Done when Retry shows.')!;
  assert.match(w, /no "Already shipped on this".*no "Leave alone"/);
  assert.doesNotMatch(briefWarning(`${complete}`.replace('Leave alone', 'x'))!, /Already shipped/);
});

test('a pointer brief is judged with the handoff it names', async () => {
  const shared = join(root, 'shared', 'project');
  mkdirSync(join(shared, 'handoffs'), { recursive: true });
  const file = join(shared, 'handoffs', 'handoff-retry.md');
  writeFileSync(file, complete);
  const pointer = `Start from the handoff \`${file}\`. Ships to main.`;
  assert.match(briefWarning(pointer)!, /quoted words/, 'the message alone has neither');
  assert.equal(briefWarning(`${pointer}\n${await namedFiles(pointer, shared)}`), null);
  assert.equal(await namedFiles(`See ${shared}/handoffs/missing.md and /etc/passwd.md`, shared), '', 'missing files and paths outside the folder add nothing');
  assert.equal(await namedFiles(`${shared}/../../../etc/x.md`, shared), '');
  writeFileSync(join(root, 'outside.md'), complete);
  symlinkSync(join(root, 'outside.md'), join(shared, 'handoffs', 'link.md'));
  assert.equal(await namedFiles(`${shared}/handoffs/link.md`, shared), '', 'a link out of the folder adds nothing');
  writeFileSync(join(shared, 'handoffs', 'huge.md'), `${complete}\n${'x'.repeat(200_001)}`);
  assert.equal(await namedFiles(`${shared}/handoffs/huge.md`, shared), '', 'an oversized file adds nothing');
});

test('create_ticket from the Taskmaster gets the warning in its notes; a person typing their own ask does not', async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Scheme' });
    const tm = (await s.call(`/api/projects/${p.id}`)).data.coordinator;
    const asTaskmaster = (body: object) =>
      fetch(`${s.base}/api/projects/${p.id}/tickets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken(s.data, tm.id)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-5-5', effort: 'medium', properties: { type: 'feature' }, ...body }),
      }).then(async (r) => ({ status: r.status, data: await json<{ notes: string[] }>(r) }));

    const bare = await asTaskmaster({ title: 'Retry', message: 'Add a retry button to failed uploads.' });
    assert.equal(bare.status, 201, JSON.stringify(bare.data));
    assert.equal(bare.data.notes.filter((n: string) => n.startsWith('Brief check')).length, 1, bare.data.notes.join('\n'));
    assert.match(bare.data.notes.join('\n'), /no quoted words from a person .* and no "Done when"/);

    const stops = { title: 'Undo', message: `${complete}\n\nHigh risk: stop before shipping and ask with a ship card.` };
    const shipChecks = async () => (await asTaskmaster(stops)).data.notes.filter((n) => n.startsWith('Ship check')).length;
    assert.equal(await shipChecks(), 1, 'a new scheme ships high risk by itself');
    await s.call(`/api/projects/${p.id}`, { go_from: 'high' }, 'PATCH');
    assert.equal(await shipChecks(), 0, 'one that asks on high risk is right to say so');

    const unsearched = await asTaskmaster({ title: 'Retry unsearched', message: complete });
    assert.match(unsearched.data.notes.join('\n'), /past decisions/);
    const searched = `${complete}\nSearched decisions, none on this.`;
    const good = await asTaskmaster({ title: 'Retry two', message: searched });
    assert.equal(good.status, 201);
    assert.deepEqual(
      good.data.notes.filter((n: string) => n.startsWith('Brief check')),
      [],
    );

    // A handoff in the scheme's shared folder, named by a pointer brief, counts as the brief.
    const shared = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'handoff-retry.md'), searched);
    const pointer = await asTaskmaster({ title: 'Retry three', message: `Start from the handoff ${join(shared, 'handoff-retry.md')}.` });
    assert.deepEqual(
      pointer.data.notes.filter((n: string) => n.startsWith('Brief check')),
      [],
      pointer.data.notes.join('\n'),
    );

    const own = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Mine', message: 'add a retry button' });
    assert.equal(own.status, 201);
    assert.deepEqual(
      (own.data.notes ?? []).filter((n: string) => n.startsWith('Brief check')),
      [],
      'a person typing their own ask is already their words',
    );
  } finally {
    await s.stop();
  }
});

// A set of handoffs on one card (#2401; docs/retros/effort-chain-from-2352-2026-11-28.md, fix 1): #2344's Machines handoff
// named /api/attention and its buttons in Done when with no `rg -n` line, and nothing caught it.
test('a handoff set warns on a Done when naming a route or button that no rg -n line backs', () => {
  const machines = readFileSync(join(import.meta.dirname, 'fixtures', 'brief-lint', 'handoff-attention-strip-machines.md'), 'utf8');
  const plain = '# Handoff b\n\n## Done when\n- The page reads calmer.\n\n## Leave alone\n- `public/look.js`.\n';
  const at = (name: string, text: string) => ({ path: `/s/handoffs/${name}`, text });
  const w = handoffSetWarning([at('handoff-attention-strip-machines.md', machines), at('b.md', plain)]);
  assert.match(w!, /handoffs\/handoff-attention-strip-machines\.md names a button, route, tool or flag/);
  assert.doesNotMatch(w!, /b\.md/, 'a Done when naming nothing is quiet, even with a code span elsewhere');
  const backed = machines.replace('## Leave alone', '`rg -n "/api/attention" src/routes` finds the route.\n\n## Leave alone');
  assert.equal(handoffSetWarning([at('m.md', backed), at('b.md', plain)]), null, 'an rg -n line anywhere backs it');
  assert.equal(handoffSetWarning([at('m.md', machines.replace('## Done when', '## Done when\n(new: built here)')), at('b.md', plain)]), null, 'so does the new-here mark');
  assert.equal(handoffSetWarning([at('m.md', machines)]), null, 'one handoff is not a set');
  const quiet = at('q.md', '## Done when\n- `public/look.js` draws it and `npm test` passes; the tool output reads fine.\n');
  assert.equal(handoffSetWarning([quiet, at('b.md', plain)]), null, 'a file path, a plain command and the word tool name nothing to back');
  assert.match(handoffSetWarning([at('a.md', '## Done when\n- `tools/x --dry` prints it.'), at('c.md', 'Done when: the Retry button shows.\n\n## Notes\n`public/x.js`'), at('d.md', 'Done when `hand_off_land` says so.')])!, /handoffs\/a\.md, handoffs\/c\.md, handoffs\/d\.md name/);
});

// A proof brief (#2626): gated on the change it proves, on a machine that can do the step, and told of others on that machine.
const desktop = { name: 'cara-desktop', notes: '', report: JSON.stringify({ os: 'windows', admin: true, hyperv: { present: true }, screen: true }) };
const box = { name: 'test-box', notes: 'shared VM, no snapshots', report: JSON.stringify({ os: 'windows', admin: false, hyperv: { present: false }, screen: true }) };
const ctx = (over: Partial<ProofContext>): ProofContext => ({ title: 'Prove the boot agent', leader: null, open: [], machines: [], needs: [], ...over });
const proof = '## Goal\nProve #41 boots on a clean PC.\n\n## Done when\n- On a clean VM with Hyper-V and admin, the agent starts.\n\n## Leave alone\n#7 and #8.';

test('a brief that is not a proof gets no proof warning', () => {
  const open = [{ number: 41, build: null, needs: ['test-box'], runsOn: null }];
  assert.deepEqual(proofWarnings('## Goal\nA retry button for #41.\n\n## Done when\nRetry shows.', ctx({ title: 'Retry', open })), []);
  assert.deepEqual(proofWarnings('Fix the crash; proof before fix.', ctx({ title: 'Crash', open })), [], 'the title or Goal says prove, not any line');
  assert.match(proofWarnings('Goal: check it boots.', ctx({ title: 'Boot', open, needs: ['test-box'], machines: [box] }))[0]!, /#41 already names test-box/, 'a machine need makes it a proof');
  assert.deepEqual(proofWarnings('Goal: check it boots.', ctx({ title: 'Boot', open, needs: ['cargo'], machines: [] })), [], 'a command need does not');
});

test('a proof naming an open minion warns until it starts after that minion or its Plot', () => {
  const open = [
    { number: 41, build: 12, needs: [], runsOn: null },
    { number: 7, build: null, needs: [], runsOn: null },
  ];
  const w = proofWarnings(proof, ctx({ open }));
  assert.equal(w.length, 1, w.join('\n'));
  assert.match(w[0]!, /^Proof check \(citadel:briefing\): it names open #41 but doesn't start after it/);
  assert.doesNotMatch(w[0]!, /#7/, 'only the Goal and Done when count, not Leave alone');
  assert.deepEqual(proofWarnings(proof, ctx({ open, leader: { number: 41, build: 12 } })), []);
  assert.deepEqual(proofWarnings(proof, ctx({ open, leader: { number: 50, build: 12 } })), [], "after #41's Plot (its Overseer) counts");
  assert.equal(proofWarnings(proof, ctx({ open, leader: { number: 50, build: 9 } })).length, 1);
  assert.deepEqual(proofWarnings(proof, ctx({ open: [] })), [], 'a closed (shipped) one needs no gate');
});

test('a proof warns for each machine missing a capability its Done when names, with its notes', () => {
  const w = proofWarnings(proof, ctx({ machines: [desktop, box, { name: 'windows', notes: 'the pooled Windows test machines', report: null }] }));
  assert.equal(w.length, 3, w.join('\n'));
  assert.match(w[0]!, /cara-desktop doesn't show clean,.*Its notes: \(none\)\./, 'the report shows Hyper-V and admin; clean comes only from notes');
  assert.match(w[1]!, /test-box doesn't show hyper-v, admin, clean.*Its notes: shared VM, no snapshots\./);
  assert.match(w[2]!, /windows doesn't show hyper-v, admin, clean.*it has no agent report/);
  const noted = { ...box, notes: 'Clean VM, reset nightly; Hyper-V nested; admin via the box account' };
  assert.deepEqual(proofWarnings(proof, ctx({ machines: [noted] })), [], 'notes saying the words count');
  assert.deepEqual(proofWarnings('## Goal\nProve it.\n\n## Done when\nThe app opens.', ctx({ machines: [box] })), [], 'no capability named, nothing to miss');
  assert.match(proofWarnings('## Goal\nProve it.\n\n## Done when\nThe app opens.\nMachine needs: windows, admin', ctx({ machines: [box] }))[0]!, /test-box doesn't show admin/, 'the Machine needs line counts');
  assert.deepEqual(proofWarnings('## Goal\nProve it.\n\n## Done when\nIt reads its console.', ctx({ machines: [desktop] })), [], 'a screen is a console');
  assert.deepEqual(proofWarnings('## Goal\nProve it.\n\n## Done when\nThe app opens; no admin, without Hyper-V, not a clean PC.', ctx({ machines: [box] })), [], 'a capability said with no, not or without is not asked for');
});

test('a proof warns when another open minion names the same machine', () => {
  const open = [
    { number: 30, build: null, needs: ['cara-desktop', 'cargo'], runsOn: null },
    { number: 31, build: null, needs: [], runsOn: 'Cara-Desktop' },
    { number: 32, build: null, needs: ['windows'], runsOn: null },
  ];
  const w = proofWarnings('## Goal\nProve it.', ctx({ open, machines: [desktop, { name: 'windows', notes: '', report: null }] }));
  assert.deepEqual(w, ["Proof check (citadel:briefing): #30, #31 already name cara-desktop in its machine needs or runs_on. Tell them and this minion of each other (message_minion), so they don't step on one box."]);
});

test('create_ticket from the Taskmaster gets the proof warnings in its notes', async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Scheme' });
    const tm = (await s.call(`/api/projects/${p.id}`)).data.coordinator;
    const asTaskmaster = (body: object) =>
      fetch(`${s.base}/api/projects/${p.id}/tickets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken(s.data, tm.id)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-5-5', effort: 'medium', properties: { type: 'feature' }, ...body }),
      }).then(async (r) => ({ status: r.status, data: await json<{ number: number; notes: string[] }>(r) }));
    const first = await asTaskmaster({ title: 'Boot agent', message: `${complete}\nMachine needs: windows` });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    const brief = `## Goal\nProve #${first.data.number}'s boot agent.\n\n${complete}\nMachine needs: windows`;
    const second = await asTaskmaster({ title: 'Prove the boot agent', message: brief });
    assert.equal(second.status, 201, JSON.stringify(second.data));
    const proofs = second.data.notes.filter((n) => n.startsWith('Proof check'));
    assert.equal(proofs.length, 1, second.data.notes.join('\n'));
    assert.match(proofs[0]!, new RegExp(`names open #${first.data.number} but doesn't start after it`));
    const gated = await asTaskmaster({ title: 'Prove it again', message: brief.replace('Machine needs: windows', ''), start_after: first.data.number });
    assert.equal(gated.status, 201, JSON.stringify(gated.data));
    assert.deepEqual(
      gated.data.notes.filter((n) => n.startsWith('Proof check')),
      [],
      gated.data.notes.join('\n'),
    );
  } finally {
    await s.stop();
  }
});
