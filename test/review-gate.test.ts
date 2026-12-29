import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CODEX_MODELS } from '../src/codex.ts';
import { LATE_LINES_SINCE } from '../src/db-keys.ts';
import { Store } from '../src/db.ts';
import { geminiModelFor } from '../src/gemini.ts';
import type { ClaudeEvent } from '../src/claude-events.ts';
import { reviewsSinceShip } from '../src/chat-reads.ts';
import { reviewRefusal } from '../src/review-gate.ts';
import { slimEvent } from '../src/stream-events.ts';
import { gitAt, makeRepo } from './git.ts';
import { addReview } from './helpers.ts';

const root = mkdtempSync(join(tmpdir(), 'review-gate-'));
const store = new Store(join(root, 'test.db'));
after(() => {
  store.db.close();
  rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
});
const scheme = store.createProject('Elsewhere', null);
const minion = () => store.createTicket({ project_id: scheme.id, title: 'M', permission_mode: 'default', created_by: 'Josh' });
let n = 0;
const call = (ticket: number, name: string, input: object, result: object | null) => {
  const id = `toolu_${++n}`;
  store.addEvent(ticket, 'claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  if (result) store.addEvent(ticket, 'claude', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...result }] } });
};
/** A turn starting, stored as the runner stores it (slimEvent): its model is on this row alone, never on its messages. */
const turn = (ticket: number, model: string) => store.addEvent(ticket, 'claude', slimEvent({ type: 'system', subtype: 'init', session_id: 's', model, cwd: '/w', tools: [] })!);

test('a ship with no reviewer is refused in any scheme, whatever else ran; a review that came back lets it through', async () => {
  const t = minion();
  assert.match((await reviewRefusal(store, t, [])) ?? '', /^Not handed off: no reviewer has read this change/);
  call(t.id, 'Skill', { skill: 'citadel:self-review' }, {});
  call(t.id, 'Agent', { subagent_type: 'Explore', prompt: 'read kit/agents/reviewer.md' }, {});
  call(t.id, 'Agent', { subagent_type: 'citadel:reviewer' }, null);
  call(t.id, 'Agent', { subagent_type: 'citadel:reviewer' }, { is_error: true });
  call(t.id, 'Agent', { subagent_type: 'citadel:reviewer', run_in_background: true }, {});
  assert.match((await reviewRefusal(store, t, [])) ?? '', /in the foreground.*background or resumed.*only once its report is back.*turn of yours after that disarms it/s, 'it names what counts and the disarm');
  assert.ok(await reviewRefusal(store, t, [], true), "a person's go is no review");
  assert.ok(await reviewRefusal(store, t, []), 'the skill alone, another Grunt, an unfinished review, a failed one and one only launched are no review');
  assert.ok(await reviewRefusal(store, t, ['--into', 'build/2']), "a feeder's merge too");
  assert.ok(await reviewRefusal(store, t, ['--build']), "a build's ship too");
  assert.equal(await reviewRefusal(store, t, ['--into', 'build/2', '--full']), null, "a build's take-in of main");
  addReview(store, t.id);
  assert.equal(await reviewRefusal(store, t, []), null);
  assert.ok(await reviewRefusal(store, minion(), []), "another minion's review doesn't count");
});

/** Real rows of a background reviewer (#2705, minion 5480), stored as the runner stores them. Its report is its own message, under its call's id: the chat holds no other word that it ended. */
const row = (ticket: number, ev: ClaudeEvent) => store.addEvent(ticket, 'claude', slimEvent(ev)!);
const launch = (ticket: number, input: object = { run_in_background: true }, type = 'citadel:reviewer') => {
  const id = `toolu_${++n}`;
  const agent = `a${String(n).padStart(16, '0')}`;
  row(ticket, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: type, prompt: 'review', ...input } }] } });
  row(ticket, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `Async agent launched successfully. (This tool result is internal metadata)\nagentId: ${agent} (internal ID - do not mention to user. Use SendMessage with to: '${agent}' to continue this agent.)` }] }] },
  });
  return { id, agent };
};
const says = (ticket: number, id: string, text: string) => row(ticket, { type: 'assistant', parent_tool_use_id: id, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const reads = (ticket: number, id: string, is_error = false) => {
  const use = `toolu_${++n}`;
  row(ticket, { type: 'assistant', parent_tool_use_id: id, message: { role: 'assistant', content: [{ type: 'tool_use', id: use, name: 'Bash', input: { command: 'git diff main...HEAD' } }] } });
  row(ticket, { type: 'user', parent_tool_use_id: id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: use, content: 'diff --git a/x b/x', is_error }] } });
};
const resume = (ticket: number, agent: string) => call(ticket, 'SendMessage', { to: agent, message: 'Re-review' }, { content: JSON.stringify({ success: true, message: `Resuming agent ${agent.slice(0, 7)}`, resumedAgentId: agent }) });
const REPORT = 'Audit: read the diff.\n\n1. Nice to have: x.\n\nRisk: medium: other code\nDoor: two-way · Blast radius: one page';

test('a background reviewer counts once its report is back, whether the call asked for the background or the result says so', async () => {
  for (const input of [{ run_in_background: true }, {}]) {
    const t = minion();
    const { id } = launch(t.id, input);
    assert.ok(await reviewRefusal(store, t, []), 'only launched');
    reads(t.id, id);
    says(t.id, id, 'Output is truncated; read the file directly.');
    says(t.id, id, 'CLAUDE.md lists this file as high risk: high by file. Now reading the diff itself.');
    assert.ok(await reviewRefusal(store, t, []), 'still reading');
    says(t.id, id, REPORT);
    assert.equal(await reviewRefusal(store, t, []), null);
  }
});

test('a background reviewer with an empty report, an error or nothing read does not count, nor another Grunt with a Risk line', async () => {
  const t = minion();
  const empty = launch(t.id);
  reads(t.id, empty.id);
  says(t.id, empty.id, '');
  const broken = launch(t.id, {});
  reads(t.id, broken.id);
  says(t.id, broken.id, 'API Error: 529 Overloaded');
  says(t.id, launch(t.id).id, REPORT);
  const denied = launch(t.id);
  reads(t.id, denied.id, true);
  says(t.id, denied.id, 'I could not read the diff.\n\nRisk: high: unknown');
  const failed = 'toolu_failed';
  row(t.id, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: failed, name: 'Agent', input: { subagent_type: 'citadel:reviewer' } }] } });
  reads(t.id, failed);
  says(t.id, failed, 'Risk: medium so far, still checking.');
  row(t.id, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: failed, content: 'x', is_error: true }] } });
  const other = launch(t.id, {}, 'Explore');
  reads(t.id, other.id);
  says(t.id, other.id, REPORT);
  assert.ok(await reviewRefusal(store, t, []));
});

test('a reviewer resumed with SendMessage counts when its reply is back, even one started before the last ship; without a resume that one does not', async () => {
  const t = minion();
  const { id, agent } = launch(t.id);
  reads(t.id, id);
  says(t.id, id, REPORT);
  const late = launch(t.id);
  store.addEvent(t.id, 'note', { text: 'Shipped abc1234: x. Risk low: docs. Live now.' });
  assert.ok(await reviewRefusal(store, t, []), 'from before the ship');
  reads(t.id, late.id);
  says(t.id, late.id, REPORT);
  assert.ok(await reviewRefusal(store, t, []), 'started before the ship on the old change, back after it');
  const slow = minion();
  row(slow.id, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_slow', name: 'Agent', input: { subagent_type: 'citadel:reviewer' } }] } });
  store.addEvent(slow.id, 'note', { text: 'Shipped abc1234: x. Risk low: docs. Live now.' });
  row(slow.id, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_slow', content: REPORT }] } });
  reads(slow.id, 'toolu_slow');
  says(slow.id, 'toolu_slow', REPORT);
  assert.ok(await reviewRefusal(store, slow, []), 'one whose result and report come after the ship it started before');
  resume(t.id, agent);
  assert.ok(await reviewRefusal(store, t, []), 'only resumed');
  says(t.id, id, REPORT);
  assert.ok(await reviewRefusal(store, t, []), 'answered without reading the new change');
  reads(t.id, id);
  says(t.id, id, REPORT);
  assert.equal(await reviewRefusal(store, t, []), null);
});

test('a ship or a merge into a build uses the review up; a failed ship and other notes do not', async () => {
  const t = minion();
  addReview(store, t.id);
  store.addEvent(t.id, 'note', { text: 'Your ship failed: main moved. Risk high.' });
  assert.ok(reviewsSinceShip(store, t.id).read);
  for (const text of ['Shipped abc1234: x. Risk low: docs. Live now.', 'Merged into build/2: x. Risk medium: y. ']) {
    store.addEvent(t.id, 'note', { text });
    assert.equal(reviewsSinceShip(store, t.id).read, null, text);
    addReview(store, t.id, `toolu_r${++n}`);
    assert.ok(reviewsSinceShip(store, t.id).read);
  }
});

test('on a Codex turn, which has no Grunts, citadel-codex-review is the review, by the model its turn started on; its --check is not, nor a Claude turn running it', async () => {
  const t = minion();
  turn(t.id, CODEX_MODELS[0][0]);
  call(t.id, 'Bash', { command: 'citadel-codex-review --check' }, {});
  call(t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, { is_error: true });
  turn(t.id, 'claude-opus-5-5');
  call(t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, {});
  assert.ok(await reviewRefusal(store, t, []));
  assert.equal(await reviewRefusal(store, t, [], true), null, "its review can't run, so a person's go ships it");
  turn(t.id, CODEX_MODELS[0][0]);
  call(t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, {});
  assert.equal(await reviewRefusal(store, t, []), null);
});

test('an outside review counts however its turn stored the command, inside its shell or behind timeout; a search naming it does not', async () => {
  // As a Codex turn stores every command.
  const sh = (c: string) => `/bin/sh -lc '${c.replaceAll("'", "'\\''")}'`;
  const reviewed = (model: string, command: string) => {
    const t = minion();
    turn(t.id, model);
    call(t.id, 'Bash', { command }, { content: 'Command exited with code 0\n' });
    return reviewsSinceShip(store, t.id).read !== null;
  };
  for (const [model, kind] of [
    [CODEX_MODELS[0][0], 'codex'],
    [geminiModelFor('gemini-4-neon', 'high'), 'gemini'],
  ]) {
    const name = `citadel-${kind}-review`;
    for (const run of [`${name} < b.md`, `timeout 540 ${name} < b.md`, `bash "$S/side-check.sh" ${kind} ${name} < b.md`]) {
      assert.ok(reviewed(model, run), run);
      assert.ok(reviewed(model, sh(run)), sh(run));
    }
    // Stored in several quoted pieces, as Codex joins them when a command holds both ' and $; and after a message of several lines.
    for (const stored of [`/bin/sh -lc "sed -n '1,40p' a.md; ${name} < \\""'$TMPDIR/b.md"'`, `/bin/sh -lc '${name} < '"'b.md' | sed -n 1p"`, `git commit -qm "one\ntwo (x)." && "$S" ${kind} ${name} < "b.md"`]) assert.ok(reviewed(model, stored), stored);
    for (const search of [`rg -n 'side-check|${name}' kit`, `timeout 60 rg -n ${name} kit`]) {
      assert.ok(!reviewed(model, search), search);
      assert.ok(!reviewed(model, sh(search)), sh(search));
    }
  }
});

test('an outside review that failed does not count when a pipe hid its exit; a piped one that reported does', async () => {
  // Each CLI's own last words on a failed run, then what a piped command's result holds: exit 0 either way.
  const env = { ...process.env, CITADEL_GEMINI_BIN: join(root, 'no-agy'), CITADEL_CODEX_TRIPWIRE: '' };
  const cli = (kind: string, ...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', `${kind}-review.ts`), ...args], { env, input: '', encoding: 'utf8' });
  for (const [model, kind, args] of [
    [CODEX_MODELS[0][0], 'codex', ['--image', 'no-such.png']],
    [geminiModelFor('gemini-4-neon', 'high'), 'gemini', []],
  ] as const) {
    // Through a real pipe: it exits 0 whatever the review did.
    const run = spawnSync('sh', ['-c', `"$0" "$@" 2>&1 | tail -30`, process.execPath, join(import.meta.dirname, '..', 'src', `${kind}-review.ts`), ...args], { env, input: '', encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout);
    const reviewed = (output: string) => {
      const t = minion();
      turn(t.id, model);
      call(t.id, 'Bash', { command: `citadel-${kind}-review < b.md 2>&1 | tail -30` }, { content: `Command exited with code 0\n${output}` });
      return reviewsSinceShip(store, t.id);
    };
    assert.deepEqual(reviewed(run.stdout), { read: null, codexFailed: true }, run.stdout);
    assert.ok(reviewed('No findings.\n\nRisk: low: docs').read);
    assert.equal(cli(kind, '--check').stderr.includes('-review: failed ('), false, 'a --check is no review');
  }
});

test('an outside review stopped by a signal says it failed, and still dies of that signal', async () => {
  const lib = join(import.meta.dirname, '..', 'src', 'codex-review.ts');
  const code = `import { sayFailure } from ${JSON.stringify(lib)}; sayFailure('citadel-codex-review'); setInterval(() => {}, 1000); console.log('up');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code]);
  let err = '';
  child.stderr.on('data', (b) => (err += b));
  child.stdout.once('data', () => child.kill('SIGTERM'));
  const [, signal] = await once(child, 'close');
  assert.equal(signal, 'SIGTERM');
  assert.match(err, /^citadel-codex-review: failed \(SIGTERM\)$/m);
});

test("on a Gemini turn, citadel-gemini-review is the review once agy's output says it exited 0; not its --check, a search naming it, a non-zero exit (side-check.sh's too), nor another turn running it", async () => {
  const ran = (code: number, out = '') => ({ is_error: false, content: `Created At: 2026-12-01T21:08:36Z\nCompleted At: 2026-12-01T21:13:36Z\nCommand exited with code ${code}.\n\nCommand output:\n${out}` });
  const t = minion();
  turn(t.id, geminiModelFor('gemini-4-neon', 'high'));
  call(t.id, 'Bash', { command: 'citadel-gemini-review --check' }, ran(0, 'ready'));
  call(t.id, 'Bash', { command: 'citadel-gemini-review --timeout 540 < b.md' }, ran(4, 'skipped to save your Gemini quota'));
  call(t.id, 'Bash', { command: 'citadel-gemini-review --timeout 540 < b.md' }, { is_error: false, content: 'Command is running in the background.' });
  call(t.id, 'Bash', { command: 'rg -n citadel-gemini-review kit && cat kit/skills/self-review/SKILL.md' }, ran(0, 'kit/x.md:1: citadel-gemini-review'));
  call(t.id, 'Bash', { command: '$S gemini citadel-gemini-review --timeout 540 < b.md' }, ran(0, 'side-check gemini: exit 4; output in /tmp/side-checks/gemini.out, .err'));
  turn(t.id, CODEX_MODELS[0][0]);
  call(t.id, 'Bash', { command: 'citadel-gemini-review < b.md' }, {});
  turn(t.id, 'claude-opus-5-5');
  call(t.id, 'Bash', { command: 'citadel-gemini-review < b.md' }, {});
  assert.ok(await reviewRefusal(store, t, []));
  assert.equal(await reviewRefusal(store, t, [], true), null, "its review can't run, so a person's go ships it");
  turn(t.id, geminiModelFor('gemini-4-carbon', 'low'));
  call(t.id, 'Bash', { command: '"$S" gemini citadel-gemini-review --timeout 540 < "$TMPDIR/review-brief.md"' }, ran(0, 'side-check gemini: exit 0; output in /tmp/side-checks/gemini.out, .err'));
  assert.equal(await reviewRefusal(store, t, []), null);
  store.addEvent(t.id, 'note', { text: 'Shipped abc1234: x. Risk low: docs. Live now.' });
  assert.ok(await reviewRefusal(store, t, []), 'a ship uses the review up');
  call(t.id, 'Bash', { command: 'citadel-gemini-review < b.md' }, ran(0, 'No findings.'));
  assert.equal(await reviewRefusal(store, t, []), null, "a review later in the turn that shipped runs on that turn's model");
});

test("a scheme whose people switched its pre-ship review off is not refused: each ship waits for a person's go there", async () => {
  const off = store.createProject('Off', null);
  const t = store.createTicket({ project_id: off.id, title: 'M', permission_mode: 'default', created_by: 'Josh' });
  store.reviews.ensureBuiltIns(off.id);
  store.reviews.save(off.id, 'pre-ship-review', { enabled: false }, 'Josh', 'off');
  assert.equal(await reviewRefusal(store, t, []), null);
});

/** A minion on its own branch of a real repo, its clock turned by hand: `write` commits, `review` is a reviewer Grunt that came back. */
function working(name: string) {
  store.setSetting(LATE_LINES_SINCE, 0);
  const cwd = makeRepo(join(root, name));
  let clock = Date.now() - 3_600_000;
  const git = (...args: string[]) => gitAt((clock += 10_000), cwd, ...args);
  const write = (file: string, text: string) => {
    writeFileSync(join(cwd, file), text);
    git('add', '-A');
    git('commit', '-qm', file);
  };
  write('main.txt', lines('m', 200));
  git('checkout', '-qb', 'ticket/1');
  write('mine.txt', lines('a', 300));
  const t = { ...minion(), cwd };
  /** The rows stored by `add`, dated now by the turned clock. */
  const at = (add: () => void) => {
    const last = (store.db.prepare('SELECT max(id) AS id FROM events').get() as { id: number | null }).id ?? 0;
    add();
    store.db.prepare('UPDATE events SET created_at = ? WHERE id > ?').run((clock += 10_000), last);
  };
  const review = () => at(() => addReview(store, t.id, `toolu_w${++n}`));
  return { t, cwd, git, write, review, at, ships: (args: string[] = []) => reviewRefusal(store, t, args) };
}
const lines = (word: string, count: number, from = 0) => Array.from({ length: count }, (_, i) => `${word} ${i + from}\n`).join('');

test('a small fix after the review ships; a big one is refused until a new reviewer has read it, and a small fix of what that one found ships', async () => {
  const m = working('late');
  m.review();
  assert.equal(await m.ships(), null, 'nothing changed since');
  m.write('mine.txt', lines('a', 280) + lines('b', 20));
  assert.equal(await m.ships(), null, '40 lines: 20 out, 20 in');
  m.write('late.test.txt', lines('t', 31));
  const no = (await m.ships()) ?? '';
  assert.match(no, /^Not handed off: 71 lines changed since the last review/, 'the small one counts on, and so do tests');
  const [, from] = /`git diff (\w+) HEAD`/.exec(no) ?? [];
  assert.equal(m.git('diff', '--shortstat', from, 'HEAD'), '2 files changed, 51 insertions(+), 20 deletions(-)', 'the command it gives shows those lines alone');
  assert.match(no, /citadel:reviewer.*Re-read/s);
  assert.ok(await reviewRefusal(store, m.t, [], true), "a person's go is no review");
  m.review();
  assert.equal(await m.ships(), null);
  m.write('late.test.txt', lines('t', 30));
  assert.equal(await m.ships(), null, "a small fix of the re-read's finding");
});

test('a rebase after the review counts none of the lines main brought, a conflict in it included, but still counts a big fix', async () => {
  const m = working('rebased');
  m.write('main.txt', lines('m', 199) + 'mine\n');
  m.review();
  m.git('checkout', '-q', 'main');
  m.write('main.txt', lines('main', 150) + lines('m', 49, 150) + 'theirs\n');
  m.write('other.txt', lines('o', 400));
  m.git('checkout', '-q', 'ticket/1');
  assert.throws(() => m.git('rebase', 'main'), /conflict/i);
  writeFileSync(join(m.cwd, 'main.txt'), `${lines('main', 150)}${lines('m', 49, 150)}theirs and mine\n`);
  m.git('add', '-A');
  m.git('-c', 'core.editor=true', 'rebase', '--continue');
  assert.equal(await m.ships(), null);
  m.write('mine.txt', lines('a', 300) + lines('b', 60));
  assert.match((await m.ships()) ?? '', /^Not handed off: 6[01] lines changed/);
});

test("a merge of main, a squash, a rename, a lockfile and a generated file are no new lines; a feeder's are counted from its build", async () => {
  const m = working('merged');
  m.review();
  m.git('checkout', '-q', 'main');
  m.write('other.txt', lines('o', 400));
  m.git('checkout', '-q', 'ticket/1');
  m.git('merge', '-q', '-m', 'main', 'main');
  m.git('mv', 'mine.txt', 'moved.txt');
  m.write('package-lock.json', lines('p', 500));
  m.write('.gitattributes', 'made.txt linguist-generated\nbuilt.txt linguist-generated=true\n');
  m.write('made.txt', lines('g', 500));
  m.write('built.txt', lines('g', 500));
  assert.equal(await m.ships(), null);
  m.git('reset', '-q', '--soft', 'main');
  m.git('commit', '-qm', 'squashed');
  assert.equal(await m.ships(), null);
  m.git('checkout', '-q', '-b', 'build/2', 'main');
  m.write('build.txt', lines('x', 90));
  m.git('checkout', '-q', 'ticket/1');
  m.git('rebase', '-q', 'build/2');
  assert.equal(await m.ships(['--into', 'build/2']), null);
});

test('the review counts from what its reviewer first read, and one resumed is no new reader of the fixes', async () => {
  const m = working('background');
  let run = { id: '', agent: '' };
  m.at(() => (run = launch(m.t.id)));
  m.write('in-time.txt', lines('i', 80));
  m.at(() => reads(m.t.id, run.id));
  m.write('while.txt', lines('w', 80));
  m.at(() => says(m.t.id, run.id, REPORT));
  assert.match((await m.ships()) ?? '', /^Not handed off: 80 lines changed/, 'written while it read');
  m.at(() => resume(m.t.id, run.agent));
  m.at(() => reads(m.t.id, run.id));
  m.at(() => says(m.t.id, run.id, REPORT));
  assert.ok(await m.ships(), 'the same reviewer again');
  m.review();
  assert.equal(await m.ships(), null);
  const front = { id: `toolu_${++n}`, agent: 'afront' };
  m.at(() => {
    row(m.t.id, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: front.id, name: 'Agent', input: { subagent_type: 'citadel:reviewer' } }] } });
    row(m.t.id, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: front.id, content: `${REPORT}\nagentId: ${front.agent}` }] } });
  });
  m.write('after.txt', lines('f', 80));
  m.at(() => resume(m.t.id, front.agent));
  m.at(() => reads(m.t.id, front.id));
  m.at(() => says(m.t.id, front.id, REPORT));
  assert.match((await m.ships()) ?? '', /^Not handed off: 80 lines changed/, 'one that ran in the foreground, resumed');
});

test('a scheme whose branch is master is held to the same lines', async () => {
  const m = working('master');
  m.git('branch', '-m', 'main', 'master');
  m.review();
  m.write('late.txt', lines('l', 80));
  assert.match((await m.ships()) ?? '', /^Not handed off: 80 lines changed/);
});

test("a rebase onto origin's main counts none of its lines while the local main lags behind", async () => {
  const m = working('lagging');
  m.review();
  m.git('checkout', '-q', '--detach', 'main');
  m.write('other.txt', lines('o', 400));
  m.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  m.git('checkout', '-q', 'ticket/1');
  m.git('rebase', '-q', 'origin/main');
  assert.equal(await m.ships(), null);
  m.write('late.txt', lines('l', 80));
  assert.match((await m.ships()) ?? '', /^Not handed off: 80 lines changed/);
});

test("a Codex turn's review is of what was committed when it ended, and when its re-read can't run a person's go ships it", async () => {
  const m = working('codex');
  m.at(() => {
    turn(m.t.id, CODEX_MODELS[0][0]);
    call(m.t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, {});
  });
  m.write('late.txt', lines('l', 80));
  assert.match((await reviewRefusal(store, m.t, [], true)) ?? '', /^Not handed off: 80 lines changed/);
  m.at(() => call(m.t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, { is_error: true }));
  assert.ok(await m.ships());
  assert.equal(await reviewRefusal(store, m.t, [], true), null);
  m.at(() => call(m.t.id, 'Bash', { command: 'citadel-codex-review < b.md' }, {}));
  assert.equal(await m.ships(), null);
  // The good one can run again, so the failure before it no longer lets a go past what was written since.
  m.write('later.txt', lines('m', 80));
  assert.match((await reviewRefusal(store, m.t, [], true)) ?? '', /^Not handed off: 80 lines changed/);
});

test("a review from before this check went live, or one git can't place, is not compared", async () => {
  const m = working('before');
  m.review();
  m.write('late.txt', lines('l', 80));
  assert.ok(await m.ships());
  store.setSetting(LATE_LINES_SINCE, null);
  assert.equal(await m.ships(), null, 'its first look sets the time it counts from');
  assert.ok((store.getSetting<number>(LATE_LINES_SINCE) ?? 0) > 0);
  store.setSetting(LATE_LINES_SINCE, 0);
  rmSync(join(m.cwd, '.git', 'logs'), { recursive: true }); // timing-ok: own temp dir
  assert.equal(await m.ships(), null);
});
