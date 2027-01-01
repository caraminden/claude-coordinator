import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { namesWarning, shippedWarning } from '../src/brief-names.ts';
import { agentToken, bootServer, tempRoot, until } from './helpers.ts';
import { json } from './typed.ts';

// The names check on new briefs (#2790): a warning, never a refusal, for a repo file, function or tool that isn't there.
const tmp = tempRoot('brief-names-');
const repo = tmp.dir;
after(() => tmp.teardown());
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
mkdirSync(join(repo, 'src'));
mkdirSync(join(repo, 'godot'));
writeFileSync(join(repo, 'godot/a.gd'), '\n');
mkdirSync(join(repo, 'apps/web/src/courier'), { recursive: true });
writeFileSync(join(repo, 'src/a.ts'), 'export function openBox() {}\n');
writeFileSync(join(repo, 'src/b.ts'), 'export function shutBox() {}\n');
writeFileSync(join(repo, 'apps/web/src/courier/routes.ts'), '\n');
git('init', '-qb', 'main');
git('add', '.');
git('commit', '-qm', 'x');
git('checkout', '-qb', 'build/7');
writeFileSync(join(repo, 'src/c.ts'), 'export function fromTheBuild() {}\n');
git('add', '.');
git('commit', '-qm', 'y');
git('checkout', '-q', 'main');

const named = async (text: string) => [...((await namesWarning(text, { repo })) ?? '').split(', which')[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test('a missing file, function or tool is named; real ones are quiet', async () => {
  assert.deepEqual(await named('Fix `src/no-such.ts`. Report with the `message_taskmaster` tool.'), ['src/no-such.ts', 'message_taskmaster']);
  assert.deepEqual(await named('Use `message_taskmaster` when done.'), ['message_taskmaster'], "told to use another role's tool");
  assert.deepEqual(await named('The `deps()` helper in `src/a.ts` is wrong.'), ['deps()']);
  assert.deepEqual(await named('Then call `list_taskmaster` for it.'), ['list_taskmaster'], 'a tool-shaped name no role has');
  assert.equal(await namesWarning('Fix `src/a.ts:1`, `src/` and `src/courier/`: `openBox()` and `shutBox()` in `src/a.ts`. Use `message_minion` and the `mcp__thread__plan` tool.', { repo }), null);
});

test("another scheme's folders, a build branch, and adding to a file that isn't there", async () => {
  assert.deepEqual(await named('Fix `godot/no-such.gd`, not `origin/main`.'), ['godot/no-such.gd']);
  assert.deepEqual(await named('Add a button to `src/no-such.ts`.'), ['src/no-such.ts']);
  assert.equal(await namesWarning('Add a `list_taskmaster` tool. Add a module:\n`src/zz.ts`', { repo }), null);
  assert.equal(await namesWarning('`fromTheBuild()` in `src/a.ts`.', { repo, refs: ['main', 'build/7'] }), null);
  assert.match((await namesWarning('Use the `cabal_start` tool.', { repo }))!, /cabal_start/, "only an Overseer's");
});

test('what the work makes, a code subject and a fenced block are quiet; no repo checks tools only', async () => {
  assert.equal(await namesWarning('Create `src/new.ts`, then wire `src/new.ts` in.', { repo }), null, 'made here');
  assert.equal(await namesWarning('The column is `session_id`; see `docs/x.md` in the Peek Auras repo.\n```\ncat `src/no.ts`\n```', { repo }), null);
  assert.match((await namesWarning('Send a `message_taskmaster` fyi once it is live.', { repo }))!, /message_taskmaster/);
  assert.equal(await namesWarning('Fix `src/no-such.ts`.', { repo: null }), null);
  assert.match((await namesWarning('Use the `message_taskmaster` tool.', { repo: null }))!, /^Names check .*`message_taskmaster`, which isn't there/);
  assert.equal(await namesWarning('Use `message_taskmaster`.', { repo: null, lead: true }), null, 'an Overseer has it');
});

test('create_ticket in any scheme gets the warning in its notes and the minion is still made', async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Another scheme' });
    const tm = (await s.call(`/api/projects/${p.id}`)).data.coordinator;
    const res = await fetch(`${s.base}/api/projects/${p.id}/tickets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken(s.data, tm.id)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', effort: 'medium', properties: { type: 'feature' }, title: 'Retry', message: 'Report with the `message_taskmaster` tool.' }),
    });
    assert.equal(res.status, 201);
    const { notes } = await json<{ notes: string[] }>(res);
    assert.equal(notes.filter((n) => n.startsWith('Names check') && n.includes('message_taskmaster')).length, 1, notes.join('\n'));
  } finally {
    await s.stop();
  }
});

test("a brief that calls an open minion's work shipped, with nothing of it on main, is warned (#3222)", async () => {
  git('commit', '-qm', '#5 Add the box', '--allow-empty');
  git('commit', '-qm', 'Merge the lid (#6)', '--allow-empty');
  git('commit', '-qm', 'WIP: #4 The hinge', '--allow-empty');
  git('commit', '-qm', '#70 Another', '--allow-empty');
  const open = new Set([4, 5, 6, 7, 8]);
  const warned = async (text: string, more: object = {}) => (await shippedWarning([{ text, ...more }], { repo, open: (n) => open.has(n), advice: () => 'Posted' }))?.match(/names (.*?), still/)?.[1] ?? null;
  const part = (body: string) => `# H\n\n## Already shipped on this\n${body}\n\n## Leave alone\n#8\n`;

  assert.equal(await warned(part('#7 added startLater.')), '#7', '#70 on main is not #7');
  assert.equal(await warned(part('- #5 made the box.\n- #8 added the\n  latch.\n- #7 did too.')), '#8, #7');
  assert.equal(await warned('Done when x. Already shipped on this: #7 added the latch. Leave alone: #8.'), '#7', 'a label in a line');
  assert.equal(await warned(part('#4, #5 and #6 shipped it; PR #7 was its pull request, and #9 is closed.')), null, 'on main, a pull request, a closed one');
  assert.equal(await warned(part('#7 adds the latch, which is not on main yet.')), null);
  assert.equal(await warned(part("#7 adds the latch. It hasn't shipped.")), null);
  for (const said of ['#7 has not reached main.', "#7 isn't in main yet.", '#7 is still being built.', "Nothing on main as of today. The same fix sits on #7's branch.", '#7 has it on its branch only.', 'So it waits for #7.']) assert.equal(await warned(part(said)), null, said);
  for (const said of ['#7 made land.sh wait for CI.', "#7 fixed the card that wasn't there.", '#7 added the start_after field.']) assert.equal(await warned(part(said)), '#7', said);
  for (const said of [
    "#7 isn't on `main` yet.",
    'Give it `start_after` #7.',
    "#7 hasn't already shipped the latch.",
    'Nothing of #7 found.',
    'Added by #7. It has not landed.',
    'Nothing found for #7.',
    '#7 adds it. Still not on main.',
    "#7 adds it. Isn't on main yet.",
    '#7 adds it. But not on main yet.',
    '#7 adds it. Its work has not landed.',
  ])
    assert.equal(await warned(part(said)), null, said);
  for (const said of ['#7 added the latch. Nothing else found.', '#7 added the route. The page is not live.']) assert.equal(await warned(part(said)), '#7', said);
  assert.equal(await warned('## Goal\nWarn when work is already shipped.\nSee #7 for the latch.'), null, 'the words in passing');
  assert.equal(await warned('## 3. Already shipped\n#7 added it.'), '#7', 'a numbered label');
  assert.equal(await warned('**Already shipped on this:**\n\n- #7 added it.\n\nMore.'), '#7', 'a list after a bare label');
  assert.equal(await warned('Already shipped on this: nothing found.\nDone when: #7 still works.'), null, 'the next part');
  assert.equal(await warned(part('#7 added the latch.'), { after: [7] }), null, 'start_after #7');
  assert.equal(await warned('## Goal\n#7 added the latch.'), null, 'only the Already shipped section');
  assert.equal(await shippedWarning([{ text: part('#7 did.') }], { repo: null, open: () => true, advice: () => 'Posted' }), null);
});

test("a card, create_ticket and a person's Start give the shipped warning, in any scheme (#3222)", async () => {
  // A scheme from a folder must be under HOME, which the temp root isn't on a CI runner.
  const s = await bootServer({ env: { HOME: repo } });
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Boxes', source: 'folder', folder: repo });
    assert.ok(p.id, JSON.stringify(p));
    const tm = (await s.call(`/api/projects/${p.id}`)).data.coordinator;
    const { data: sibling } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Latch', message: 'Add a latch.', model: 'claude-sonnet-5-5', effort: 'medium' });
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    const handoff = join(handoffs, 'lid.md');
    writeFileSync(handoff, `# Lid\n\n## Already shipped on this\n#${sibling.number} added the latch.\n`);
    // A second handoff for the card: one already started from is refused.
    const second = join(handoffs, 'hinge.md');
    writeFileSync(second, `# Hinge\n\n## Already shipped on this\n#${sibling.number} added the latch.\n`);
    const warning = new RegExp(`Shipped check .*names #${sibling.number}, still open.*start_after`);
    const asAgent = async <T>(by: { id: number }, path: string, body: object) => {
      await until(`#${by.id} idle`, async () => (await s.call(`/api/tickets/${by.id}`)).data.ticket.status !== 'running');
      const res = await fetch(`${s.base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, by.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(res.status, 201, await res.clone().text());
      return json<T>(res);
    };

    const made = await asAgent<{ notes: string[] }>(tm, `/api/projects/${p.id}/tickets`, { model: 'claude-sonnet-5-5', effort: 'medium', properties: { type: 'chore' }, title: 'Lid now', message: `Start from the handoff ${handoff}` });
    assert.match(made.notes.join('\n'), warning);

    const option = { label: 'Start the lid', recommended: true, start: { handoff: second, title: 'Hinge', type: 'chore' } };
    // The unfinished minion's own card, as when it hands off the rest of its work.
    const card = await asAgent<{ id: string; warning?: string }>(sibling, `/api/tickets/${sibling.id}/questions`, { questions: [{ question: 'Start it?', options: [option, { label: 'Not now', why_not: 'Slower' }] }] });
    assert.match(card.warning ?? '', warning, 'one start is checked too');
    // Chained after a sibling option that itself starts after the unfinished minion: both wait, so neither is warned.
    const fresh = (name: string) => {
      const path = join(handoffs, `${name}.md`);
      writeFileSync(path, `# ${name}\n\n## Already shipped on this\n#${sibling.number} added the latch.\n`);
      return path;
    };
    const first = { ...option, label: 'First', start: { handoff: fresh('first'), title: 'First', type: 'chore', start_after: sibling.number } };
    const then = { label: 'Then', why_not: 'Slower', start: { handoff: fresh('then'), title: 'Then', type: 'chore', after: 'First' } };
    const quiet = await asAgent<{ id: string; warning?: string }>(sibling, `/api/tickets/${sibling.id}/questions`, { not_duplicate: true, questions: [{ question: 'Start both?', multiSelect: true, options: [first, then] }] });
    assert.doesNotMatch(quiet.warning ?? '', /Shipped check/);
    // Nor at the pick, where the second piece starts after the first's new minion.
    const mail = async () => ((await s.call(`/api/tickets/${tm.id}/events?after=0`)).data as { data: string }[]).map((e) => e.data).filter((d) => d.includes('picked on #'));
    assert.equal((await s.call(`/api/tickets/${sibling.id}/answer`, { questionId: quiet.id, answers: [{ selected: ['First', 'Then'] }] })).status, 202);
    await until('both start', async () => (await mail()).length === 1);
    assert.match((await mail())[0], /Then/);
    assert.doesNotMatch((await mail())[0], /Shipped check/);

    assert.equal((await s.call(`/api/tickets/${sibling.id}/answer`, { questionId: card.id, answers: [{ selected: ['Start the lid'] }] })).status, 202);
    await until('the Start says so', async () => ((await s.call(`/api/tickets/${tm.id}/events?after=0`)).data as { data: string }[]).some((e) => e.data.includes('brief warnings') && e.data.includes('Shipped check')));
  } finally {
    await s.stop();
  }
});
