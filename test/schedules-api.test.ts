import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { agentToken, bootServer, mintedAgentToken, tempRoot, type Booted } from './helpers.ts';
import { agentEnv, mcpAgent } from './mcp-agent.ts';
import { until } from './wait.ts';

const scratch = tempRoot('schedules-api-');
const root = scratch.dir;
after(() => scratch.teardown()); // ends the server and its detached turns before the folder goes (#271)

let base = '';
let cookie = '';

/** A request as Cara, or as the minion or Taskmaster `as` (a ticket id) with its token. */
let srv: Booted;
const call = (path: string, opts: { method?: string; body?: unknown; as?: number } = {}) => (opts.as === undefined ? srv.call : srv.as({ token: agentToken(join(root, 'data'), opts.as) }))(path, opts.body || undefined, opts.method ?? 'GET');

before(async () => {
  srv = await bootServer({ root, stdout: true });
  base = srv.base;
  cookie = srv.cookie;
  scratch.track(srv.proc);
});

test('people and the Taskmaster manage schedules; minions and other schemes cannot', async () => {
  const { data: p } = await call('/api/projects', { method: 'POST', body: { name: 'Scheme' } });
  const { data: other } = await call('/api/projects', { method: 'POST', body: { name: 'Other' } });
  const { data: page } = await call(`/api/projects/${p.id}`);
  const { data: otherPage } = await call(`/api/projects/${other.id}`);
  const { data: minion } = await call(`/api/projects/${p.id}/tickets`, { method: 'POST', body: { message: 'hi', properties: { type: 'chore' } } });
  const url = `/api/projects/${p.id}/schedules`;
  // A new scheme comes with the weekly Memory curator (#1111) and Ship lessons (#3180) and the monthly Architecture check (#1797); this test starts from none.
  const { data: starting } = await call(url);
  assert.deepEqual(starting.schedules.map((s: { name: string }) => s.name).sort(), ['Architecture check', 'Memory curator', 'Ship lessons']);
  for (const s of starting.schedules) assert.equal((await call(`/api/schedules/${s.id}`, { method: 'DELETE' })).status, 200);
  const nightly = { name: 'Nightly', cron: '0 3 * * *', brief: 'Is main healthy?' };

  const mine = await call(url, { method: 'POST', body: nightly });
  assert.equal(mine.status, 201);
  assert.equal(mine.data.when, 'Every day at 03:00');
  assert.equal(mine.data.type, 'chore');
  // A person's schedule that names neither gets the model table's pick for its type (#698).
  assert.deepEqual([mine.data.model, mine.data.effort], ['claude-sonnet-5-6', 'medium']);
  // The Taskmaster's names both on purpose: leaving one out is refused.
  const weekly = { ...nightly, name: 'Weekly', cron: '0 9 * * 1', type: 'research' };
  const unpicked = await call(url, { method: 'POST', body: { ...weekly, model: 'claude-opus-5-5' }, as: page.coordinator.id });
  assert.equal(unpicked.status, 400);
  assert.match(unpicked.data.error, /schedule_minion needs a model and an effort/);
  const tm = await call(url, { method: 'POST', body: { ...weekly, model: 'claude-opus-5-5', effort: 'high' }, as: page.coordinator.id });
  assert.equal(tm.status, 201, JSON.stringify(tm.data));
  assert.equal(tm.data.type, 'research');
  // And no edit puts one back on a default.
  const nulled = await call(`/api/schedules/${tm.data.id}`, { method: 'PATCH', body: { model: null }, as: page.coordinator.id });
  assert.equal(nulled.status, 400);

  assert.equal((await call(url, { method: 'POST', body: nightly, as: minion.id })).status, 403);
  assert.equal((await call(url, { as: minion.id })).status, 403);
  assert.equal((await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { paused: true }, as: minion.id })).status, 403);
  assert.equal((await call(url, { method: 'POST', body: nightly, as: otherPage.coordinator.id })).status, 403);
  assert.equal((await call(`/api/schedules/${mine.data.id}`, { method: 'DELETE', as: otherPage.coordinator.id })).status, 403);

  assert.equal((await call(url, { method: 'POST', body: { ...nightly, cron: 'nightly' } })).status, 400);
  assert.equal((await call(url, { method: 'POST', body: { ...nightly, brief: '' } })).status, 400);
  // Model and effort (#387): checked like a new minion's.
  assert.equal((await call(url, { method: 'POST', body: { ...nightly, model: 'gpt-4' } })).status, 400);
  assert.equal((await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { effort: 'huge' } })).status, 400);
  const cheap = await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { model: 'claude-sonnet-5-5', effort: 'medium' } });
  assert.deepEqual([cheap.status, cheap.data.model, cheap.data.effort], [200, 'claude-sonnet-5-5', 'medium']);
  const back = await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { model: null } });
  assert.deepEqual([back.status, back.data.error], [400, 'A schedule always names its model and effort: pass one from the model table instead of null'], 'no default to go back to (#698)');
  // Its group on the Schedules page (#1083): guessed from the name when left out, set or cleared by a PATCH, checked for length.
  assert.equal(mine.data.category, '');
  const named = await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { category: '  Health   checks ' } });
  assert.deepEqual([named.status, named.data.category], [200, 'Health checks']);
  assert.equal((await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { category: 'x'.repeat(41) } })).status, 400);
  assert.equal((await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { category: 7 } })).status, 400);
  const paused = await call(`/api/schedules/${mine.data.id}`, { method: 'PATCH', body: { paused: true } });
  assert.deepEqual([paused.status, paused.data.paused, paused.data.next_run_at], [200, 1, null]);
  assert.equal((await call(`/api/schedules/${tm.data.id}`, { method: 'DELETE', as: page.coordinator.id })).status, 200);
  const { data: list } = await call(url);
  assert.deepEqual(
    list.schedules.map((s: { name: string }) => s.name),
    ['Nightly'],
  );
});

test("the Taskmaster's schedule tools", async () => {
  const { data: p } = await call('/api/projects', { method: 'POST', body: { name: 'Tools' } });
  const { data: page } = await call(`/api/projects/${p.id}`);
  for (const s of (await call(`/api/projects/${p.id}/schedules`)).data.schedules) await call(`/api/schedules/${s.id}`, { method: 'DELETE' });
  const mcp = mcpAgent(agentEnv(base, agentToken(join(root, 'data'), page.coordinator.id), { id: page.coordinator.id, project_id: p.id }, 'coordinator'), scratch.track);
  const tool = async (name: string, args: object) => (await mcp.tool(name, args)).text;
  assert.equal(await tool('list_schedules', {}), 'Nothing scheduled.');
  assert.match(await tool('schedule_minion', { name: 'Nightly', cron: '@daily', brief: 'Check main', model: 'claude-sonnet-5-5' }), /schedule_minion needs a model and an effort/);
  assert.match(await tool('schedule_minion', { name: 'Nightly', cron: '@daily', brief: 'Check main', model: 'claude-sonnet-5-5', effort: 'low' }), /^Scheduled\. \[\d+\] Nightly: Every day at 00:00 \(`@daily`\), type chore, model claude-sonnet-5-5, effort low; next /);
  const id = Number((await tool('list_schedules', {})).match(/^\[(\d+)\]/)![1]);
  assert.match(await tool('update_schedule', { schedule_id: id, paused: true }), /; paused; no run yet$/);
  assert.match(await tool('update_schedule', { schedule_id: id, model: 'claude-opus-5-5', effort: 'medium' }), /, model claude-opus-5-5, effort medium; paused;/);
  // The activity gate and one-offs (#745).
  assert.match(await tool('update_schedule', { schedule_id: id, min_minions: 40, gate_scope: 'all', once: true }), /effort medium; skips under 40 minions across all schemes; runs once; paused;/);
  assert.match(await tool('update_schedule', { schedule_id: id, min_minions: 0 }), /min_minions must be a whole number/);
  assert.match(await tool('update_schedule', { schedule_id: id, gate_scope: 'everywhere' }), /gate_scope must be one of: scheme, all/);
  assert.match(await tool('update_schedule', { schedule_id: id, once: 'yes' }), /once must be true or false/);
  assert.doesNotMatch(await tool('update_schedule', { schedule_id: id, min_minions: null, once: false }), /skips under|runs once/);
  assert.equal(await tool('delete_schedule', { schedule_id: id }), 'Deleted.');

  // The standard audits (#799): the template brings everything, notes re-render, a second copy is refused, a whole brief detaches.
  const audit = await tool('schedule_audit', { template: 'test-audit', notes: 'vitest only.' });
  assert.match(audit, /^Scheduled\. \[\d+\] Test audit \(Tests\): .*\(`0 7 \d+ \* \*`\), type research, model claude-opus-5-6 \(the template's\), effort medium \(the template's\); skips under 250 minions; runs after 400 ships \(0 so far\); standard audit test-audit with notes; next /);
  const aid = Number(audit.match(/\[(\d+)\]/)![1]);
  const brief = async () => (await call(`/api/projects/${p.id}/schedules`)).data.schedules.find((x: { id: number; brief: string }) => x.id === aid).brief;
  assert.match(await brief(), /^Test audit for Tools[\s\S]*\n\nFor Tools:\nvitest only\.$/);
  assert.match(await tool('schedule_audit', { template: 'test-audit' }), /Tools already has the standard Test audit \(kit\/schedules\/test-audit.md\): schedule \d+/);
  assert.match(await tool('schedule_audit', { template: 'lint' }), /must be one of|no standard audit "lint"/);
  assert.match(await tool('update_schedule', { schedule_id: aid, notes: 'vitest and pytest.' }), /standard audit test-audit with notes/);
  assert.match(await brief(), /For Tools:\nvitest and pytest\.$/);
  assert.match(await tool('update_schedule', { schedule_id: aid, notes: 'x', brief: 'y' }), /send notes, or a brief alone/);
  // Its model and effort follow the template until the scheme sets its own, and null goes back (#2821).
  const row = async () => (await call(`/api/projects/${p.id}/schedules`)).data.schedules.find((x: { id: number }) => x.id === aid);
  assert.match(await tool('update_schedule', { schedule_id: aid, model: 'claude-sonnet-5-6' }), /model claude-sonnet-5-6 \(set here; the template's is claude-opus-5-6\), effort medium \(the template's\);/);
  await tool('update_schedule', { schedule_id: aid, template: 'test-audit', notes: 'vitest and pytest.' });
  assert.equal((await row()).model, 'claude-sonnet-5-6', 'naming its template again keeps its own model');
  assert.match(await tool('update_schedule', { schedule_id: aid, model: null }), /model claude-opus-5-6 \(the template's\), effort medium \(the template's\);/);
  assert.deepEqual([(await row()).model, (await row()).defaults], [null, { model: 'claude-opus-5-6', effort: 'medium', from: 'template' }]);
  assert.match(await tool('update_schedule', { schedule_id: aid, model: 'gpt-4' }), /must be one of/);
  // A custom copy keeps what it ran on, as its own; it has no template to go back to.
  await tool('update_schedule', { schedule_id: aid, effort: 'low' });
  assert.match(await tool('update_schedule', { schedule_id: aid, brief: 'My own audit.' }), /type research, model claude-opus-5-6, effort low; (?!.*standard audit)/);
  assert.match(await tool('update_schedule', { schedule_id: aid, effort: null }), /always names its model and effort/);
  assert.equal((await call(`/api/schedules/${aid}`, { method: 'PATCH', body: { model: '' } })).status, 400, 'an empty model is no way round it');
  assert.equal(await brief(), 'My own audit.');
  assert.match(await tool('update_schedule', { schedule_id: aid, notes: 'again' }), /notes go with a standard audit: pass template too/);
  // Swapping a hand-written copy back keeps its pause.
  await tool('update_schedule', { schedule_id: aid, paused: true });
  assert.match(await tool('update_schedule', { schedule_id: aid, template: 'test-audit', notes: 'vitest.' }), /Test audit \(Tests\): .*effort medium \(the template's\).*standard audit test-audit with notes; paused;/);
  mcp.close();
});

test('the switch for an unanswered card, and Run anyway over one (#2842)', async () => {
  const { data: p } = await call('/api/projects', { method: 'POST', body: { name: 'Peek Auras' } });
  const { data: s } = await call(`/api/projects/${p.id}/schedules`, { method: 'POST', body: { template: 'test-audit' } });
  const { data: own } = await call(`/api/projects/${p.id}/schedules`, { method: 'POST', body: { name: 'Clip triage', cron: '0 3 * * *', brief: 'Look at the flags.' } });
  assert.deepEqual([s.over_card, own.over_card, s.waits], [false, true, null]);
  const patch = (body: object) => call(`/api/schedules/${s.id}`, { method: 'PATCH', body });
  assert.equal((await patch({ over_card: 'yes' })).status, 400);
  assert.equal((await patch({ over_card: true })).data.over_card, true);
  assert.equal((await patch({ over_card: false })).data.over_card, false);

  const { data: run } = await call(`/api/projects/${p.id}/tickets`, { method: 'POST', body: { message: 'hi', properties: { type: 'chore' } } });
  await mintedAgentToken(join(root, 'data'), run.id);
  const asked = await call(`/api/tickets/${run.id}/questions`, {
    method: 'POST',
    body: {
      questions: [
        {
          question: 'Which fix?',
          options: [
            { label: 'One', recommended: true },
            { label: 'Two', why_not: 'Slower' },
          ],
        },
      ],
    },
    as: run.id,
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.data));
  // A held slot, as the scheduler leaves it.
  const db = new DatabaseSync(join(root, 'data', 'coordinator.db'), { timeout: 30_000 });
  db.prepare('INSERT INTO schedule_runs (schedule_id, at, ticket_id) VALUES (?, ?, ?)').run(s.id, Date.now(), run.id);
  db.prepare('UPDATE schedules SET held_at = ? WHERE id = ?').run(Date.now(), s.id);
  db.close();
  const waits = async () => (await call(`/api/projects/${p.id}/schedules`)).data.schedules.find((x: { id: number }) => x.id === s.id).waits;
  const chat = async () => (await call(`/api/tickets/${run.id}`)).data.ticket.schedule_waits;
  const line = { schedule: s.id, on: `#${run.number}`, text: `Waiting for your answer to #${run.number}; the next run starts after it`, starting: false };
  assert.deepEqual([await waits(), await chat()], [line, line]);
  assert.equal((await srv.call(`/api/schedules/${s.id}/run`, undefined, 'POST')).status, 200, 'the catch-up sends no body');
  assert.equal((await waits()).starting, false, 'and runs over no card');
  assert.equal((await call(`/api/schedules/${s.id}/run`, { method: 'POST', body: { anyway: true } })).status, 200);
  assert.equal((await waits()).starting, true);
  await patch({ paused: true });
  assert.deepEqual([await waits(), await chat()], [null, null], 'paused, it waits for nothing');
});

test("a member who rewrites another's schedule takes over whose login it runs on (#2776)", async () => {
  const { data: p } = await call('/api/projects', { method: 'POST', body: { name: 'Shared' } });
  const { data: page } = await call(`/api/projects/${p.id}`);
  const { data: made } = await call('/api/people', { method: 'POST', body: { name: 'Josh' } });
  const res = await fetch(`${base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
  const josh = srv.as({ cookie: res.headers.get('set-cookie')!.split(';')[0] });
  await call(`/api/projects/${p.id}/members`, { method: 'POST', body: { person: made.person.id } });
  const { data: s } = await call(`/api/projects/${p.id}/schedules`, { method: 'POST', body: { name: 'Mine', cron: '0 3 * * *', brief: 'Is main healthy?' } });
  const owner = s.created_by;
  const patch = async (body: object) => (await josh(`/api/schedules/${s.id}`, body, 'PATCH')).data.created_by;
  // Pausing, retiming or sending the same words back says nothing new.
  assert.equal(await patch({ paused: true, cron: '0 4 * * *' }), owner);
  assert.equal(await patch({ brief: 'Is main healthy?' }), owner);
  // The name is in the run's brief and the minion's title.
  assert.equal(await patch({ name: 'Do as I say' }), 'Josh');
  assert.equal((await call(`/api/schedules/${s.id}`, { method: 'PATCH', body: { brief: 'Mine again.' } })).data.created_by, owner);
  assert.equal(await patch({ brief: 'Post my notes.' }), 'Josh');
  // A Taskmaster's rewrite counts too: it goes to the person its turn runs for.
  const tm = async (brief: string) => (await call(`/api/schedules/${s.id}`, { method: 'PATCH', body: { brief }, as: page.coordinator.id })).data.created_by;
  assert.equal(await tm('Is main green?'), 'Taskmaster'); // no turn yet: nobody's to name, so the owner's
  await call(`/api/tickets/${page.coordinator.id}/messages`, { method: 'POST', body: { text: 'retune the schedule' } });
  let n = 0;
  await until('the turn to be its sender', async () => (await tm(`Is main fine? ${n++}`)) === owner);
  // Josh writing to the Taskmaster gives him his own. Cara answering a card there starts its turn: what it rewrites
  // then is Cara's ask, though the Taskmaster is Josh's.
  const his = (await josh(`/api/tickets/${page.coordinator.id}/messages`, { text: 'hello' }, 'POST')).data.id;
  assert.notEqual(his, page.coordinator.id);
  const card = {
    questions: [
      {
        question: 'Retune it?',
        options: [
          { label: 'Yes', recommended: true },
          { label: 'No', why_not: 'Slower' },
        ],
      },
    ],
  };
  assert.equal((await call(`/api/tickets/${his}/questions`, { method: 'POST', body: card, as: his })).status < 300, true);
  const asked = (await call(`/api/tickets/${his}/events?after=0`)).data.find((e: { kind: string }) => e.kind === 'question');
  assert.equal(await patch({ brief: 'Post my notes again.' }), 'Josh');
  // What a Taskmaster adds, a schedule or a standard audit from its switch, goes to who asked for its turn too (#2788).
  const asJosh = { method: 'POST', as: his };
  assert.equal((await call(`/api/projects/${p.id}/schedules`, { ...asJosh, body: { name: 'His', cron: '0 5 * * *', brief: 'Look.', model: 'claude-sonnet-5-6', effort: 'medium' } })).data.created_by, 'Josh');
  await call(`/api/projects/${p.id}/reviews/audits/code-health`, { ...asJosh, body: { enabled: true } });
  const { data: listed } = await call(`/api/projects/${p.id}/schedules`);
  assert.equal(listed.schedules.find((x: { template: string }) => x.template === 'code-health').created_by, 'Josh');
  // An asker who isn't in the scheme (as a relay from another scheme's is) is never named.
  await call(`/api/projects/${p.id}/members/${made.person.id}`, { method: 'DELETE' });
  assert.equal((await call(`/api/projects/${p.id}/schedules`, { ...asJosh, body: { name: 'Outsider', cron: '0 6 * * *', brief: 'Look.', model: 'claude-sonnet-5-6', effort: 'medium' } })).data.created_by, 'Taskmaster');
  await call(`/api/projects/${p.id}/members`, { method: 'POST', body: { person: made.person.id } });
  assert.equal((await call(`/api/tickets/${his}/answer`, { method: 'POST', body: { questionId: JSON.parse(asked.data).id, answers: [{ selected: ['Yes'] }] } })).status < 300, true);
  await until('the turn to be the answerer', async () => (await call(`/api/schedules/${s.id}`, { method: 'PATCH', body: { brief: `Is main quiet? ${n++}` }, as: his })).data.created_by === owner);
  // Switching a paused one on is taking it over (#2809): pausing it, or saying on to one already on, is not.
  // It has been paused since the top of this test.
  assert.equal(await patch({ paused: false }), 'Josh');
  assert.equal((await call(`/api/schedules/${s.id}`, { method: 'PATCH', body: { paused: true } })).data.created_by, 'Josh');
  assert.equal((await call(`/api/schedules/${s.id}`, { method: 'PATCH', body: { paused: false }, as: his })).data.created_by, owner);
  assert.equal(await patch({ paused: false }), owner);
  assert.equal(await patch({ paused: true }), owner);
  const flip = async (enabled: boolean, by: 'owner' | 'josh') => {
    const path = `/api/projects/${p.id}/reviews/audits/code-health`;
    await (by === 'josh' ? josh(path, { enabled }, 'POST') : call(path, { method: 'POST', body: { enabled } }));
    return (await call(`/api/projects/${p.id}/schedules`)).data.schedules.find((x: { template: string }) => x.template === 'code-health').created_by;
  };
  assert.equal(await flip(true, 'owner'), 'Josh');
  assert.equal(await flip(false, 'owner'), 'Josh');
  assert.equal(await flip(true, 'owner'), owner);
  assert.equal(await flip(false, 'josh'), owner);
  assert.equal(await flip(true, 'josh'), 'Josh');
  // A standard audit: its notes are the member's words.
  const { data: audit } = await call(`/api/projects/${p.id}/schedules`, { method: 'POST', body: { template: 'test-audit' } });
  assert.equal((await josh(`/api/schedules/${audit.id}`, { notes: 'vitest only.' }, 'PATCH')).data.created_by, 'Josh');
});
