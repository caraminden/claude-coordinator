// Pausing a scheme for everyone (#2803; Cara, 2026-12-21: "One Pause/Resume switch per scheme that holds its schedules,
// kit syncs and cards, with a catch-up on resume"), in a scheme that isn't Citadel. A stand-in `claude -p` writes each turn's
// prompt to prompts.jsonl, so "no turn started" is read from there.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { APP_NAME } from '../src/appname.ts';
import { Store } from '../src/db.ts';
import { inboxItems } from '../src/inbox.ts';
import { Runner } from '../src/runner.ts';
import { ScheduledRuns } from '../src/schedules.ts';
import { kitSyncSchemes, ONE_OFF_GAP_MS, pauseScheme, resumeScheme, schemePause } from '../src/scheme-pause.ts';
import type { CatchUp } from '../public/types/pause.d.ts';
import { bootServer, fakeClaude, jsonLines, lines, tempRoot, testPins, until, withoutTurnNote } from './helpers.ts';
import { json } from './typed.ts';
testPins();

const tmp = tempRoot('scheme-pause-');
const root = tmp.dir;
after(() => tmp.teardown());
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
const prompts = join(root, 'prompts.jsonl');
const fake = fakeClaude(root, { log: { path: prompts } });

const HOUR = 3_600_000;
let dbs = 0;

/** A scheme with a Taskmaster, its runner, and the scheduler over them. */
function scheme(name = 'Genesis Tree') {
  const store = new Store(join(root, `db-${++dbs}.sqlite`));
  const runner = new Runner(
    store,
    () => {},
    () => ({}),
    fake,
  );
  const project = store.createProject(name, null);
  const ticket = (title: string, kind: 'ticket' | 'coordinator' = 'ticket', projectId = project.id) => {
    const t = store.createTicket({ project_id: projectId, title, permission_mode: 'default', created_by: 'Cara', kind });
    const cwd = join(root, `d${dbs}-${t.id}`);
    mkdirSync(cwd, { recursive: true });
    store.setTicketDir(t.id, cwd, null);
    store.updateTicket(t.id, { status: 'idle' });
    return store.getTicket(t.id)!;
  };
  const tm = ticket('Taskmaster', 'coordinator');
  const made: string[] = [];
  const runs = new ScheduledRuns({
    store,
    newMinion: async (p, m) => {
      made.push(m.title);
      const t = ticket(m.title, 'ticket', p.id);
      return { id: t.id, number: t.number! };
    },
    runner: Object.assign(Object.create(runner), { send: () => {} }),
    broadcast: () => {},
    by: APP_NAME,
    dataDir: root,
  });
  const schedule = (title: string, extra: object = {}, projectId = project.id) => store.schedules.create({ project_id: projectId, name: title, cron: '0 9 * * *', brief: 'Look', type: 'chore', created_by: 'Cara', model: 'claude-sonnet-5-6', effort: 'low', ...extra } as Parameters<typeof store.schedules.create>[0]);
  const due = (id: number, at: number) => store.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(at, id);
  const queue = (id: number) => store.getSetting<{ msgs?: unknown[]; held?: unknown[]; paused?: unknown[] }>(`minion-queue:${id}`) ?? {};
  const idle = (id: number) => until('the turn to end', async () => !runner.isRunning(id));
  const notes = () =>
    store
      .listEvents(tm.id)
      .filter((e) => e.kind === 'note')
      .map((e) => JSON.parse(e.data) as { text: string; catchup?: CatchUp });
  return { store, runner, project, ticket, tm, made, runs, schedule, due, queue, idle, notes };
}
const promptCount = () => lines(prompts).length;
const lastPrompt = () =>
  withoutTurnNote(jsonLines(prompts).at(-1).message.content)
    .map((c: { text?: string }) => c.text)
    .join('\n');

test('a paused scheme starts nothing, and Resume brings back exactly what the pause held', async () => {
  const { store, runner, project, ticket, tm, made, runs, schedule, due, queue, idle, notes } = scheme();
  const t0 = Date.now();
  const daily = schedule('Daily check');
  const off = schedule('Paused before');
  store.schedules.update(off.id, { paused: true });
  const sealed = ticket('Sealed before');
  store.updateTicket(sealed.id, { state: 'parked', note: 'waits for Alex' });
  const worker = ticket('Worker');

  assert.equal(pauseScheme(store, runner, project.id, 'Alex', t0), true);
  assert.equal(pauseScheme(store, runner, project.id, 'Josh', t0 + 1), false, 'a second press changes nothing');
  assert.deepEqual(schemePause(store, project.id), { at: t0, by: 'Alex' });

  due(daily.id, t0 - 1000);
  due(off.id, t0 - 1000);
  await runs.runDue(t0);
  assert.deepEqual(made, [], 'no schedule starts');
  const before = promptCount();
  runner.send(worker.id, APP_NAME, 'main is red');
  runner.send(tm.id, 'GitHub', 'CI failed on main');
  assert.equal(runner.isRunning(worker.id) || runner.isRunning(tm.id), false, 'no wake starts a turn');
  assert.deepEqual([queue(worker.id).paused?.length, queue(tm.id).paused?.length], [1, 1]);
  assert.equal(promptCount(), before);

  const resumed = resumeScheme(store, runner, project.id, 'Cara', null, t0 + HOUR);
  assert.equal(schemePause(store, project.id), null);
  const { catchup } = notes().at(-1)!;
  assert.equal(store.listEvents(tm.id).find((e) => e.id === resumed!.event)?.kind, 'note');
  assert.deepEqual(
    catchup!.runs.map((r) => [r.name, r.due, r.once]),
    [['Daily check', t0 - 1000, false]],
    'only the slot the pause held, not the schedule paused before it',
  );
  assert.deepEqual(
    catchup!.messages.map((m) => [m.number, m.count, m.items[0].text]).sort(),
    [
      [null, 1, 'CI failed on main'],
      [worker.number, 1, 'main is red'],
    ].sort(),
  );
  await until('both held messages to run', async () => promptCount() === before + 2);
  await idle(worker.id);
  await idle(tm.id);

  await runs.runDue(t0 + HOUR);
  assert.deepEqual(made, [], 'the missed slot is not run late');
  assert.ok(store.schedules.get(daily.id)!.next_run_at! > t0 + HOUR);
  assert.equal(store.schedules.get(daily.id)!.paused, 0);
  assert.equal(store.schedules.get(off.id)!.paused, 1, 'paused before stays paused');
  assert.equal(store.getTicket(sealed.id)!.state, 'parked', 'sealed before stays sealed');
  assert.equal(store.getTicket(sealed.id)!.note, 'waits for Alex');
  assert.equal(resumeScheme(store, runner, project.id, 'Josh', null), null, 'a second Resume does nothing');
});

test("a person's own message is answered while paused, and what the pause held stays out of that turn", async () => {
  const { store, runner, project, tm, queue, idle } = scheme();
  pauseScheme(store, runner, project.id, 'Alex');
  runner.send(tm.id, 'GitHub', 'CI failed on main');
  const before = promptCount();
  runner.send(tm.id, 'Alex', 'how is it going?', [], { typed: true });
  await until('the answer', async () => promptCount() === before + 1);
  assert.match(lastPrompt(), /how is it going/);
  assert.doesNotMatch(lastPrompt(), /CI failed/);
  await idle(tm.id);
  assert.equal(queue(tm.id).paused?.length, 1);
  assert.ok(schemePause(store, project.id), 'still paused');
});

test("Deliver takes a held message past the pause, and a dismissed minion's held messages go with it", async () => {
  const { store, runner, project, ticket, queue, idle } = scheme();
  const a = ticket('A');
  pauseScheme(store, runner, project.id, 'Alex');
  runner.send(a.id, APP_NAME, 'the build is live');
  const before = promptCount();
  assert.equal(runner.releaseMail(store.getTicket(a.id)!, project), 0, "the cold cap doesn't");
  assert.equal(runner.releaseMail(store.getTicket(a.id)!, project, 'Alex'), 1);
  await until('it to run', async () => promptCount() === before + 1);
  assert.match(lastPrompt(), /the build is live/);
  await idle(a.id);
  assert.equal(queue(a.id).paused, undefined);
});

test('nothing of a paused scheme is in Needs-you, and it is all back after Resume', () => {
  const { store, runner, project, ticket } = scheme();
  const t = ticket('Asks');
  store.updateTicket(t.id, { replies: JSON.stringify(['Ship it']) });
  store.addEvent(t.id, 'question', { id: 'q1', questions: [], to: 'Josh' });
  const count = (who: string) => inboxItems(store, runner.approvals, project.id, who).length;
  const was = [count('Josh'), count('Cara')];
  assert.ok(was[0] > 0 && was[1] > 0);
  pauseScheme(store, runner, project.id, 'Alex');
  assert.deepEqual([count('Josh'), count('Cara')], [0, 0], 'a card to one person too');
  resumeScheme(store, runner, project.id, 'Alex', null);
  assert.deepEqual([count('Josh'), count('Cara')], was);
});

test('one-offs missed during the pause start apart, and triggers one a look for a day after', async () => {
  const { store, runner, project, made, runs, schedule, due, ticket } = scheme();
  const t0 = Date.now();
  const ones = ['One', 'Two'].map((n) => schedule(n, { once: true }));
  const triggered = ['T1', 'T2'].map((n) => schedule(n, { trigger_kind: 'minions', trigger_count: 1, trigger_gap_hours: 1 }));
  const other = store.createProject('Another', null);
  const elsewhere = schedule('Elsewhere', {}, other.id);
  pauseScheme(store, runner, project.id, 'Alex', t0);
  for (const s of [...ones, elsewhere]) due(s.id, t0 + 1000);
  ticket('Made meanwhile');
  const now = t0 + 2 * HOUR;
  await runs.runDue(now);
  assert.deepEqual(made, ['Elsewhere'], 'the pause holds its own scheme only');
  resumeScheme(store, runner, project.id, 'Alex', null, now);
  assert.deepEqual(
    ones.map((s) => store.schedules.get(s.id)!.next_run_at! - now),
    [0, ONE_OFF_GAP_MS],
  );
  made.length = 0;
  await runs.runTriggered(now);
  assert.equal(made.length, 1, 'one trigger, not both');
  await runs.runTriggered(now + HOUR);
  assert.deepEqual([...made].sort(), triggered.map((s) => s.name).sort());
});

test('a crash between the switch and the release loses nothing: boot queues what was held', async () => {
  const { store, runner, project, ticket, queue, idle } = scheme();
  const a = ticket('A');
  pauseScheme(store, runner, project.id, 'Alex');
  runner.send(a.id, APP_NAME, 'left behind');
  const before = promptCount();
  runner.releasePaused();
  assert.equal(queue(a.id).paused?.length, 1, 'still paused: nothing moves');
  resumeScheme(store, { emit: (...x) => runner.emit(...x), pausedMail: (...x) => runner.pausedMail(...x), releasePaused: () => {} }, project.id, 'Alex', null);
  assert.equal(queue(a.id).paused?.length, 1);
  runner.releasePaused();
  await until('it to run', async () => promptCount() === before + 1);
  await idle(a.id);
});

test('a kit sync passes a paused scheme by, and one its members held stays held after Resume', () => {
  const { store, runner, project } = scheme();
  const other = store.createProject('Delve', null);
  const held = () => Object.fromEntries(kitSyncSchemes(store).map((p) => [p.name, p.kit_sync_hold]));
  assert.deepEqual(held(), { 'Genesis Tree': 0, Delve: 0 });
  pauseScheme(store, runner, project.id, 'Alex');
  assert.deepEqual(held(), { 'Genesis Tree': 1, Delve: 0 }, 'only the paused one');
  resumeScheme(store, runner, project.id, 'Cara', null);
  assert.deepEqual(held(), { 'Genesis Tree': 0, Delve: 0 });
  store.setProjectSettings(other.id, { kit_sync_hold: 1 });
  pauseScheme(store, runner, other.id, 'Alex');
  resumeScheme(store, runner, other.id, 'Alex', null);
  assert.equal(held().Delve, 1, "the members' own hold is theirs to lift");
});

test('the switch and Run now over HTTP: the list says who paused it, and Run now waits for Resume', async (t) => {
  const home = join(root, 'served');
  mkdirSync(join(home, 'data'), { recursive: true });
  const store = new Store(join(home, 'data', 'coordinator.db'));
  const p = store.createProject('Genesis Tree', null);
  store.createTicket({ project_id: p.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara' });
  const make = (name: string) => store.schedules.create({ project_id: p.id, name, cron: '0 9 * * *', brief: 'Look', type: 'chore', created_by: 'Cara' });
  const live = make('Live');
  const off = make('Off');
  store.schedules.update(off.id, { paused: true });
  store.db.close();
  const srv = await bootServer({ root: home });
  t.after(() => srv.stop());
  const pause = (paused: unknown) => srv.call(`/api/projects/${p.id}/pause`, { paused }, 'PUT');
  const run = (id: number) => srv.call(`/api/schedules/${id}/run`, {}, 'POST');
  const listed = async () => (await json<{ id: number; paused: { at: number; by: string } | null }[]>(await fetch(`${srv.base}/api/projects`, { headers: { Cookie: srv.cookie } }))).find((x) => x.id === p.id)!.paused;

  assert.equal((await pause('yes')).status, 400);
  assert.equal(await listed(), null);
  assert.equal((await pause(true)).status, 200);
  assert.equal((await listed())!.by, 'Cara');
  assert.equal((await run(live.id)).status, 409, 'not while the scheme is paused');
  const back = await pause(false);
  assert.equal(back.status, 200);
  assert.equal(await listed(), null);
  assert.equal((await run(live.id)).status, 200);
  assert.equal((await run(off.id)).status, 409, 'a schedule paused by itself stays paused');
});
