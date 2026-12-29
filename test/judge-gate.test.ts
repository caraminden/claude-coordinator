import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store, type Ticket } from '../src/db.ts';
import { judgeRuns } from '../src/chat-reads.ts';
import { pageCheck, picturesCheck, planCheck, replyCheck } from '../src/judge-gate.ts';
import { check } from '../src/link-check.ts';
import { slimEvent } from '../src/stream-events.ts';
import { addJudge, addReview } from './helpers.ts';

const root = mkdtempSync(join(tmpdir(), 'judge-gate-'));
const store = new Store(join(root, 'test.db'));
after(() => {
  store.db.close();
  rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
});
const scheme = store.createProject('Elsewhere', null);
const shared = join(root, 'shared');
const cwd = join(root, 'work');
for (const d of [join(shared, 'handoffs'), cwd]) mkdirSync(d, { recursive: true });
const file = (path: string) => {
  writeFileSync(path, 'x');
  return path;
};
const minion = (model?: string): Ticket => {
  const t = store.createTicket({ project_id: scheme.id, title: 'M', permission_mode: 'default', created_by: 'Josh' });
  store.db.prepare('UPDATE tickets SET cwd = ?, created_at = ?, last_model = ? WHERE id = ?').run(cwd, Date.now() - 60_000, model ?? null, t.id);
  return store.getTicket(t.id)!;
};
const reply = (t: Ticket, files: string[], state: string | null = 'complete', since = Date.now()) => replyCheck(store, t, files, state, since);
const report = file(join(shared, 'loot-2026-12.md'));

test('a report is sent back until a judge whose brief names it has reported, in any scheme, in complete, ready or no state', async () => {
  const t = minion();
  for (const state of ['complete', 'ready', null]) {
    const v = await reply(t, [report], state);
    assert.match(v.refusal ?? '', /^No fresh judge has read loot-2026-12\.md\..*citadel:critic with the kit's rubrics\/grounded-claims\.md/);
    assert.ok(v.refusal!.includes(report), 'names the file to hand the judge');
    assert.equal(v.files, 'loot-2026-12.md');
  }
  addJudge(store, t.id, 'Judge another-loot-2026-12.md');
  addReview(store, t.id); // a code reviewer didn't read a report outside the worktree
  assert.ok((await reply(t, [report])).refusal);
  addJudge(store, t.id, `Judge ${report}`, {}, 'citadel:critic');
  assert.deepEqual(await reply(t, [report]), {});
});

test('work that is not handed over, or not its own new work, needs no judge', async () => {
  const t = minion();
  for (const state of ['outside', 'sealed', 'blocked', 'pending-deploy']) assert.deepEqual(await reply(t, [report], state), {});
  const old = file(join(shared, 'old.md'));
  utimesSync(old, 1, 1);
  assert.deepEqual(await reply(t, [], 'complete'), {}, 'a chat answer');
  assert.deepEqual(await reply(t, [old, file(join(shared, 'handoffs', 'next.md')), file(join(shared, 'proof.png'))]), {}, 'an older report, a handoff, a proof picture');
  // Linked in an earlier turn: already handed over. A worktree file is kept by its relative path.
  const doc = file(join(cwd, 'notes.md'));
  store.db.prepare('INSERT INTO artifacts (project_id, ticket_id, path, size, mtime, created_at) VALUES (?, ?, ?, 1, 1, 10), (?, ?, ?, 1, 1, 10)').run(scheme.id, t.id, report, scheme.id, t.id, 'notes.md');
  assert.deepEqual(await reply(t, [report, doc]), {});
  assert.ok((await reply(t, [report], 'complete', 5)).refusal, 'first linked in this very turn');
});

test("a document in the worktree passes on the change's own reviewer; an art minion's picture needs a judge", async () => {
  const t = minion();
  const doc = file(join(cwd, 'retro.md'));
  assert.ok((await reply(t, [doc])).refusal);
  addReview(store, t.id);
  assert.deepEqual(await reply(t, [doc]), {});
  const art = minion();
  const key = store.db.prepare("SELECT id FROM property_keys WHERE key = 'type'").get() as { id: number };
  store.db.prepare("INSERT OR REPLACE INTO properties (target_type, target_id, key_id, value, set_by, set_at) VALUES ('minion', ?, ?, 'art', 'x', 1)").run(art.id, key.id);
  const png = file(join(shared, 'fox.png'));
  assert.ok((await reply(art, [png])).refusal);
  addJudge(store, art.id, 'every PNG on the sheet', {}, 'citadel:critic');
  assert.deepEqual(await reply(art, [png]), {});
});

test("a judge that couldn't run lets the work through with a line saying so; one still reading does not", async () => {
  const t = minion();
  addJudge(store, t.id, `Judge ${report}`, { content: "You've hit your usage limit, resets 3pm" });
  const v = await reply(t, [report]);
  assert.equal(v.refusal, undefined);
  assert.match(v.note ?? '', /No fresh judge read loot-2026-12\.md.*couldn't run \(You've hit your usage limit/);
  const b = minion();
  const id = addJudge(store, b.id, `Judge ${report}`, { content: 'Async agent launched successfully.' });
  assert.match((await reply(b, [report])).refusal ?? '', /still reading/);
  const say = (content: object[]) => store.addEvent(b.id, 'claude', { type: 'assistant', parent_tool_use_id: id, message: { role: 'assistant', content } });
  say([
    { type: 'text', text: 'Reading.' },
    { type: 'tool_use', id: 'x', name: 'Read', input: {} },
  ]);
  assert.match((await reply(b, [report])).refusal ?? '', /still reading/);
  say([{ type: 'text', text: 'report: pass' }]);
  assert.deepEqual(await reply(b, [report]), {});
});

test('a choices page needs a judge that named it, once; a first plan needs any judge, a revision none', async () => {
  const t = minion();
  const page = join(shared, 'takes.html');
  assert.match((await pageCheck(store, t, page)).refusal ?? '', /takes\.html\. .*citadel:fresh-eyes/);
  assert.match((await planCheck(store, t)).refusal ?? '', /this plan/);
  // An instructions edit is kept as a plan card too, and is no plan.
  store.addEvent(t.id, 'plan', { id: 'a', summary: 's', plan: 'p', instructions: {}, status: 'pending' });
  assert.ok((await planCheck(store, t)).refusal);
  store.addEvent(t.id, 'plan', { id: 'b', summary: 's', plan: 'p', status: 'revising' });
  assert.deepEqual(await planCheck(store, t), {});
  addJudge(store, t.id, `The work: ${page}`);
  assert.deepEqual(await pageCheck(store, t, page), {});
  // After an approved plan, the next one is new work: a judge that read the first doesn't count.
  const p = minion();
  addJudge(store, p.id, 'The work: plan-one.md');
  assert.deepEqual(await planCheck(store, p), {});
  store.addEvent(p.id, 'plan', { id: 'd', summary: 's', plan: 'p', status: 'approved' });
  assert.ok((await planCheck(store, p)).refusal);
  addJudge(store, p.id, `The work: ${page}`);
  assert.ok((await planCheck(store, p)).refusal, 'a judge of something else');
  addJudge(store, p.id, 'The work: plan-two.md');
  assert.deepEqual(await planCheck(store, p), {});
  // Pictured options are takes too.
  const q = minion();
  assert.match((await picturesCheck(store, q)).refusal ?? '', /this card's pictures.*citadel:fresh-eyes/);
  addJudge(store, q.id, 'The work: takes/');
  assert.deepEqual(await picturesCheck(store, q), {});
  const again = minion();
  store.addEvent(again.id, 'question', { id: 'c', questions: [], doc: { path: page, title: 'T' } });
  assert.deepEqual(await pageCheck(store, again, page), {});
});

test('a Codex turn, which has no Grunts, passes on its outside review command', async () => {
  const t = minion('gpt-6-astra');
  const run = (command: string, content: string) => {
    const id = `toolu_${command.length}`;
    store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    store.addEvent(t.id, 'claude', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  };
  run('citadel-codex-review --check', 'ready');
  const asked = (await planCheck(store, t)).refusal ?? '';
  assert.match(asked, /Run `citadel-codex-review < <brief file>`/);
  assert.doesNotMatch(asked, /Grunt/, 'a Codex turn has none');
  run('citadel-codex-review < brief.md', 'No findings');
  assert.deepEqual(await planCheck(store, t), {});
});

test('an outside review counts as a judge only when it is run, not when a search, a file read or an image run names it', () => {
  const judges = (model: string, command: string) => {
    const t = minion(model);
    store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r', name: 'Bash', input: { command } }] } });
    return judgeRuns(store, t).length;
  };
  for (const [model, name] of [
    ['gpt-6-astra', 'citadel-codex-review'],
    ['gemini-4-neon-high', 'citadel-gemini-review'],
  ]) {
    const kind = name.split('-')[1];
    const named = [
      `rg -n ${name} kit`,
      `timeout 60 rg -n ${name} kit`,
      `grep -rn "side-check\\|${name}" kit`,
      `rg -n 'side-check|${name}' kit`,
      `cat tools/${name}`,
      `rg -n '(${name})' kit`,
      `rg -n 'a; ${name}' kit`,
      `msg="fix ${name}"`,
      `f=tools/${name}; cat "$f"`,
      `${name} --image-gen "a cat" --out cat.png`,
      `${name} --check`,
    ];
    const run = [
      `${name} < brief.md`,
      `/opt/kit/bin/${name} --timeout 540 < brief.md`,
      `"$K/bin/${name}" < brief.md`,
      `$K/scripts/side-check.sh ${kind} ${name} --timeout 540 < "$TMPDIR/brief.md"`,
      `bash "$K/scripts/side-check.sh" ${kind} ${name} < brief.md`,
      `cd kit && timeout -k 5 560 ${name} < brief.md`,
      `  ${name} < brief.md`,
      `out="$(${name} < brief.md)"; echo "$out"`,
      `B="my brief.md" ${name} < brief.md`,
      `TMPDIR=/x nohup ${name} < brief.md`,
      `out="$(cat brief.md | ${name} | tail -50)"`,
      `cat > brief.md <<'EOF'\nDon't trust the plan | read it\nEOF\n${name} < brief.md # it's the judge`,
    ];
    // Codex stores each command inside its shell's, in either kind of quotes.
    const stored = (c: string) => [c, `/bin/sh -lc '${c.replaceAll("'", "'\\''")}'`, `/bin/bash -lc "${c.replace(/["$`\\]/g, '\\$&')}"`];
    for (const command of named.flatMap(stored)) assert.equal(judges(model, command), 0, command);
    for (const command of run.flatMap(stored)) assert.equal(judges(model, command), 1, command);
  }
});

test("an outside review's own words never make it a failure: only its error, side-check's exit line or Gemini's exit code", () => {
  const read = (model: string, result: object) => {
    const t = minion(model);
    const id = 'toolu_outside';
    const command = `citadel-${model.startsWith('gpt') ? 'codex' : 'gemini'}-review < brief.md`;
    store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    store.addEvent(t.id, 'claude', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, ...result }] } });
    return judgeRuns(store, t)[0].end;
  };
  const agy = (code: number, out: string) => ({ content: `Created At: x\nCommand exited with code ${code}.\n\nCommand output:\n${out}` });
  const said = 'P2: the plan ignores exit code 2 from grep.';
  assert.equal(read('gpt-6-astra', { content: said }), 'back');
  assert.equal(read('gpt-6-astra', { content: 'P2: nothing handles the rate limit.' }), 'back');
  assert.equal(read('gemini-4-neon-high', agy(0, `${said}\nP3: the rate limit is unhandled.`)), 'back');
  assert.equal(read('gpt-6-astra', { content: 'x', is_error: true }), 'failed');
  assert.equal(read('gpt-6-astra', { content: 'side-check codex: exit 1; output in /tmp/x' }), 'failed');
  assert.equal(read('gemini-4-neon-high', agy(4, 'skipped to save your quota')), 'failed');
  assert.equal(read('gemini-4-neon-high', { content: 'Command is running in the background.' }), 'failed');
});

test('each outside review is read by the model of the turn that ran it, whatever the minion switched to since', () => {
  const ran = (now: string, then: string, content: string) => {
    const t = minion(now);
    store.addEvent(t.id, 'claude', slimEvent({ type: 'system', subtype: 'init', session_id: 's', model: then, cwd, tools: [] })!);
    store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r', name: 'Bash', input: { command: 'citadel-codex-review < b.md' } }] } });
    store.addEvent(t.id, 'claude', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r', content }] } });
    return judgeRuns(store, t)[0].end;
  };
  assert.equal(ran('gpt-6-astra', 'gemini-4-neon-high', 'Command exited with code 4.'), 'failed');
  assert.equal(ran('gemini-4-neon-high', 'gpt-6-astra', 'No findings.'), 'back');
});

test('after a model switch, a later outside review is read by the new model', () => {
  const t = minion('gemini-4-neon-high');
  const turn = (model: string, id: string, content: string) => {
    store.addEvent(t.id, 'claude', slimEvent({ type: 'system', subtype: 'init', session_id: 's', model, cwd, tools: [] })!);
    store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'citadel-codex-review < b.md' } }] } });
    store.addEvent(t.id, 'claude', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  };
  turn('gpt-6-astra', 'a', 'No findings.');
  turn('gemini-4-neon-high', 'b', 'Command exited with code 4.');
  assert.deepEqual(
    judgeRuns(store, t).map((r) => r.end),
    ['back', 'failed'],
  );
});

test("a long report naming a limit is a report; a Taskmaster's chat, a scheme with critique off and the code reviewer's read of a plan or pictures are their own cases", async () => {
  const t = minion();
  addJudge(store, t.id, 'the plan', { content: `${'The plan retries too often. '.repeat(30)}It will hit the rate limit.` });
  assert.equal(judgeRuns(store, t)[0].end, 'back');
  const code = minion();
  addJudge(store, code.id, 'review the plan', {}, 'citadel:reviewer');
  assert.ok((await planCheck(store, code)).refusal);
  assert.ok((await picturesCheck(store, code)).refusal);
  assert.deepEqual(await planCheck(store, { ...code, kind: 'coordinator' }), {});
  const quiet = store.createProject('Quiet', null);
  store.setProjectSettings(quiet.id, { skills_off: 'critique' });
  assert.deepEqual(await planCheck(store, { ...code, project_id: quiet.id }), {});
});

test('the reply check sends the reply back once with what to run, then lets it go and tells the server it was the last time', async () => {
  const asked: { files: string[]; state?: unknown; last: boolean }[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const b = JSON.parse(body);
      asked.push(b);
      res.end(JSON.stringify({ refusal: b.last ? null : 'No fresh judge has read it.' }));
    });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const keep = { ...process.env };
  Object.assign(process.env, { COORDINATOR_API: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, COORDINATOR_TOKEN: 't', COORDINATOR_TICKET: '1' });
  try {
    const cfg = { cwd, roots: [cwd, shared], nudged: join(root, 'nudged'), judge: true };
    const input = { last_assistant_message: `[Report](${report})\n<!-- status: {"state":"complete","note":"read it"} -->`, prompt_id: 'p' };
    assert.match((await check(input, cfg))?.reason ?? '', /No fresh judge has read it\./);
    assert.equal(await check(input, cfg), null);
    assert.deepEqual(asked, [
      { files: [report], state: 'complete', last: false },
      { files: [report], state: 'complete', last: true },
    ]);
    // Answering KEEP hands over the first reply, so its files are asked about again.
    assert.ok(await check({ ...input, prompt_id: 'k' }, cfg));
    assert.equal(await check({ last_assistant_message: '**KEEP**', prompt_id: 'k' }, cfg), null);
    assert.deepEqual(asked.splice(2), [
      { files: [report], state: 'complete', last: false },
      { files: [report], state: 'complete', last: true },
    ]);
    // A later reply sent back for something else: its KEEP isn't about the first one's report.
    assert.ok(await check({ last_assistant_message: '[Gone](/nowhere/gone.md)', prompt_id: 'g' }, cfg));
    assert.equal(await check({ last_assistant_message: 'KEEP', prompt_id: 'g' }, cfg), null);
    assert.ok(!asked.splice(2).some((a) => a.files.length));
    assert.equal(await check({ ...input, prompt_id: 'q', last_assistant_message: 'Just an answer.' }, cfg), null);
    assert.equal(await check({ ...input, prompt_id: 'r' }, { ...cfg, judge: false }), null, "a Taskmaster's reply isn't asked about");
    assert.equal(asked.length, 2);
    srv.close();
    process.env.COORDINATOR_API = 'http://127.0.0.1:1';
    assert.equal(await check({ ...input, prompt_id: 's' }, cfg), null, "a server that can't be reached never holds a reply");
  } finally {
    srv.close();
    process.env = keep;
  }
});
