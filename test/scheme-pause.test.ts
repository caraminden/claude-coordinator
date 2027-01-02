// Pausing a scheme for everyone (#2803; Cara, 2026-12-21: "One Pause/Resume switch per scheme that holds its schedules,
// kit syncs and cards, with a catch-up on resume"), in a scheme that isn't Citadel. A stand-in `claude -p` writes each turn's
// prompt to prompts.jsonl, so "no turn started" is read from there.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { APP_NAME } from '../src/appname.ts';
import { Store } from '../src/db.ts';
import { directCards, inboxItems } from '../src/inbox.ts';
import type { App } from '../src/http.ts';
import { deliverAnswer } from '../src/routes/ticket-cards.ts';
import { startHoldKey } from '../src/minion-budget.ts';
import { pacificStamp } from '../src/pacific.ts';
import { Outbox } from '../src/outbox.ts';
import { Runner } from '../src/runner.ts';
import { ScheduledRuns } from '../src/schedules.ts';
import { endPauses, kitSyncSchemes, ONE_OFF_GAP_MS, pauseEnd, pauseScheme, resumeScheme, schemePause, setPauseEnd } from '../src/scheme-pause.ts';
import type { CatchUp } from '../public/types/pause.d.ts';
import { TimedWakes } from '../src/wake.ts';
import { FakeClock } from './fake-clock.ts';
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
  const schedule = (title: string, extra: object = {}, projectId = project.id) => {
    const s = store.schedules.create({ project_id: projectId, name: title, cron: '0 9 * * *', brief: 'Look', type: 'chore', created_by: 'Cara', model: 'claude-sonnet-5-6', effort: 'low', ...extra } as Parameters<typeof store.schedules.create>[0]);
    store.db.prepare('UPDATE schedules SET created_at = created_at - 1000 WHERE id = ?').run(s.id); // a minion made in the same ms wouldn't count for its trigger
    return store.schedules.get(s.id)!;
  };
  const due = (id: number, at: number) => store.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(at, id);
  const queue = (id: number) => store.getSetting<{ msgs?: unknown[]; held?: unknown[]; paused?: unknown[]; resumeHeld?: true }>(`minion-queue:${id}`) ?? {};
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
  const pause = (paused: unknown, until?: unknown) => srv.call(`/api/projects/${p.id}/pause`, { paused, until }, 'PUT');
  const run = (id: number) => srv.call(`/api/schedules/${id}/run`, {}, 'POST');
  const listed = async () => (await json<{ id: number; paused: { at: number; by: string; until?: number } | null }[]>(await fetch(`${srv.base}/api/projects`, { headers: { Cookie: srv.cookie } }))).find((x) => x.id === p.id)!.paused;

  assert.equal((await pause('yes')).status, 400);
  assert.equal(await listed(), null);
  assert.equal((await pause(true)).status, 200);
  assert.equal((await listed())!.by, 'Cara');
  assert.equal((await run(live.id)).status, 409, 'not while the scheme is paused');
  for (const bad of ['2020-01-01', 'soon', 5]) assert.equal((await pause(true, bad)).status, 400, `${bad} is no end date`);
  assert.equal((await pause(true, '2099-12-28')).status, 200);
  assert.ok(Math.abs((await listed())!.until! - Date.UTC(2099, 11, 28, 16)) < 24 * HOUR, 'that day, in the zone the test gave the server');
  assert.equal((await pause(true, null)).status, 200);
  assert.equal((await listed())!.until, undefined);
  const back = await pause(false);
  assert.equal(back.status, 200);
  assert.equal(await listed(), null);
  assert.equal((await run(live.id)).status, 200);
  assert.equal((await run(off.id)).status, 409, 'a schedule paused by itself stays paused');
});

test('a minion waiting on a limit, the network or a retry goes on after Resume, not during the pause', async () => {
  const { store, runner, project, tm, ticket, queue, idle } = scheme();
  const [limited, offline, failed] = ['Limited', 'Offline', 'Failed'].map((n) => ticket(n).id);
  Object.assign(runner, { limitGapMs: 0, limitProvenGapMs: 0, netProbeMs: 5, resumeGapMs: 0, netProbe: async () => true });
  store.setSetting('limit-resumes', [{ ticket: limited, at: Date.now(), tries: 1 }]);
  store.setSetting('net-resumes', [{ ticket: offline, tries: 1 }]);
  store.setSetting('fail-resumes', [{ ticket: failed, at: Date.now(), retries: {}, error: 'overloaded' }]);
  pauseScheme(store, runner, project.id, 'Alex');
  const before = promptCount();
  const all = [limited, offline, failed];
  runner.recover();
  await until('all three held', () => all.every((id) => queue(id).resumeHeld));
  const said = (id: number) => store.listEvents(id).filter((e) => e.kind === 'note' && /goes on after Resume/.test(e.data)).length;
  runner.recover(); // a restart looks again
  runner.send(tm.id, 'Alex', 'still paused?', [], { typed: true });
  await until('the answer', () => promptCount() === before + 1);
  assert.match(lastPrompt(), /still paused/);
  await idle(tm.id);
  assert.deepEqual(all.map(said), [1, 1, 1], 'each says so once');
  assert.ok(runner.limitWait(limited) && runner.netWait(offline) && runner.failWait(failed), 'the waits are kept');

  // A person's words to one of them start it now, and the other two stay.
  runner.send(failed, 'Alex', 'carry on please', [], { typed: true });
  await until('its turn', () => promptCount() === before + 2);
  await idle(failed);
  assert.equal(runner.failWait(failed), null);
  assert.deepEqual(
    all.map((id) => !!queue(id).resumeHeld),
    [true, true, false],
  );

  const { event } = resumeScheme(store, runner, project.id, 'Alex', null)!;
  const note = JSON.parse(store.getEvent(event!)!.data);
  assert.deepEqual(note.catchup.resumes.map((m: { title: string }) => m.title).sort(), ['Limited', 'Offline'], 'the catch-up names them');
  assert.match(note.text, /2 minions ready to carry on/);
  await until('both to go on', () => promptCount() === before + 4);
  await Promise.all(all.map(idle));
  assert.deepEqual(
    all.map((id) => !!queue(id).resumeHeld),
    [false, false, false],
  );
  assert.ok(!runner.limitWait(limited) && !runner.netWait(offline));
});

test("a person's click gets through a pause: a file comment, a sent go, an Unseal", async () => {
  const { store, runner, project, ticket, idle } = scheme();
  const [a, b, c] = ['A', 'B', 'C'].map((n) => ticket(n).id);
  store.updateTicket(c, { state: 'parked' });
  pauseScheme(store, runner, project.id, 'Alex');
  const before = promptCount();
  runner.send(a, 'Alex', 'this line is wrong', [], { comment: { about: 'notes.md' }, hold: true });
  runner.send(b, 'Alex', 'Tune up this scheme', [], { go: true });
  assert.ok(runner.unpark(c, 'Alex', 'Alex'));
  await until('all three turns', () => promptCount() === before + 3);
  await Promise.all([a, b, c].map(idle));
});

test("a person's /fresh runs while paused, and the one Citadel starts by itself waits", async () => {
  const { store, runner, project, ticket, idle } = scheme();
  const [own, auto] = ['Own', 'Auto'].map((n) => ticket(n).id);
  for (const id of [own, auto]) store.updateTicket(id, { session_id: `s-${id}` });
  pauseScheme(store, runner, project.id, 'Alex');
  const before = promptCount();
  assert.equal(runner.requestFresh(auto, 'idle a day', true), null);
  assert.equal(runner.requestFresh(own, 'Alex asked'), null);
  await until('the handoff turn', () => promptCount() > before);
  await idle(own);
  assert.equal(promptCount(), before + 1);
  assert.match(lastPrompt(), /Alex asked/);
});

test('a pause that lands while a scheduled run is being started makes no minion', async () => {
  const { store, runner, project, made, runs, schedule, due } = scheme();
  const t0 = Date.now();
  const s = schedule('Daily');
  due(s.id, t0 - 1000);
  const real = store.schedules.shipsSince.bind(store.schedules);
  store.schedules.shipsSince = async (x) => {
    pauseScheme(store, runner, project.id, 'Alex', t0);
    return real(x);
  };
  await runs.runDue(t0);
  assert.deepEqual(made, []);
  assert.equal(store.schedules.get(s.id)!.last_ticket_id, null);
});

test('no trigger starts a run while its scheme is paused', async () => {
  const { store, runner, project, made, runs, schedule, ticket } = scheme();
  const t0 = Date.now();
  schedule('T', { trigger_kind: 'minions', trigger_count: 1, trigger_gap_hours: 1 });
  pauseScheme(store, runner, project.id, 'Alex', t0);
  ticket('Made meanwhile');
  await runs.runTriggered(t0 + 2 * HOUR);
  assert.deepEqual(made, []);
  resumeScheme(store, runner, project.id, 'Alex', null, t0 + 2 * HOUR);
  await runs.runTriggered(t0 + 2 * HOUR);
  assert.deepEqual(made, ['T'], 'the count it hit meanwhile starts it after Resume');
});

test('a Deliver that is refused leaves the message for Resume, and a finished minion with one stays open', async () => {
  const { store, runner, project, ticket, queue } = scheme();
  const a = ticket('A').id;
  pauseScheme(store, runner, project.id, 'Alex');
  runner.send(a, APP_NAME, 'the build is live');
  store.setSetting(startHoldKey(a), { usd: 30, card: 'x' });
  assert.equal(runner.releaseMail(store.getTicket(a)!, project, 'Alex'), 0);
  assert.equal(queue(a).paused?.length, 1);
  store.deleteSetting(startHoldKey(a));
  store.updateTicket(a, { state: 'complete', note: 'read the report' });
  await store.markSeen('Alex', a);
  assert.equal(runner.closeIfSeen(a, 'Alex'), false);
  assert.equal(queue(a).paused?.length, 1);
});

test('a pause with an end date ends by itself that morning, and one without waits for Resume', () => {
  const { store, runner, project, notes } = scheme();
  const other = scheme();
  const t0 = Date.now();
  const end = t0 + 5 * 24 * HOUR;
  pauseScheme(store, runner, project.id, 'Alex', t0, end);
  assert.match(notes().at(-1)!.text, /It ends by itself /);
  assert.equal(pauseScheme(store, runner, project.id, 'Josh', t0 + 1, end + HOUR), false);
  assert.deepEqual(schemePause(store, project.id), { at: t0, by: 'Alex', until: end }, "a second press doesn't move it");
  assert.deepEqual(endPauses(store, runner, end - 1), []);

  setPauseEnd(store, runner, project.id, 'Josh', null);
  assert.deepEqual(schemePause(store, project.id), { at: t0, by: 'Alex' });
  assert.match(notes().at(-1)!.text, /Josh changed when this pause ends\. It has no end date/);
  assert.deepEqual(endPauses(store, runner, end + HOUR), [], 'only Resume ends it now');

  setPauseEnd(store, runner, project.id, 'Josh', end);
  pauseScheme(other.store, other.runner, other.project.id, 'Alex', t0);
  assert.deepEqual(endPauses(store, runner, end + HOUR), [project.id], 'late, as after a server that was down');
  assert.equal(schemePause(store, project.id), null);
  assert.equal(notes().at(-1)!.catchup!.by, null);
  assert.match(notes().at(-1)!.text, /^The pause reached its end date, so this scheme runs again\. Alex paused it/);
  assert.deepEqual(endPauses(store, runner, end + 2 * HOUR), [], 'once');
  assert.deepEqual(endPauses(other.store, other.runner, end + HOUR), []);
});

test('an end date is a real day, and ends at 8 AM there', () => {
  assert.equal(pacificStamp(pauseEnd('2026-12-28')!), 'Dec 28, 8:00 AM PST');
  assert.deepEqual([pauseEnd('2026-02-31'), pauseEnd('soon')], [null, null]);
});

test("a card's verdict, dismissal and secret reach the minion in a paused scheme (#2860)", async () => {
  const { store, runner, project, ticket, idle, queue } = scheme();
  const ids = ['Plan', 'Dismiss', 'Secret'].map((n) => ticket(n).id);
  pauseScheme(store, runner, project.id, 'Alex');
  const before = promptCount();
  const app = { runner } as App;
  deliverAnswer(app, ids[0], 'Alex', 'Plan approved: build it this way', { plan: 'c1' });
  deliverAnswer(app, ids[1], 'Alex', 'Alex dismissed your card', {});
  deliverAnswer(app, ids[2], 'Alex', 'I typed the secret', { answer: { questionId: 'q', secret: 'KEY' } });
  await until('all three turns', () => promptCount() === before + 3);
  await Promise.all(ids.map(idle));
  assert.deepEqual(
    ids.map((id) => queue(id).paused?.length ?? 0),
    [0, 0, 0],
  );
  assert.ok(schemePause(store, project.id), 'and the scheme stays paused');
});

test('the catch-up lists the open cards and a kit sync the pause held', () => {
  const { store, runner, project, ticket, notes } = scheme();
  const t0 = Date.now();
  pauseScheme(store, runner, project.id, 'Alex', t0);
  const a = ticket('Asks').id;
  store.addEvent(a, 'question', { id: 'q', questions: [] });
  resumeScheme(store, runner, project.id, 'Alex', t0 + 1, t0 + HOUR);
  const { catchup } = notes().at(-1)!;
  assert.equal(catchup!.cards.length, 1);
  assert.equal(catchup!.kit, true);
});

test("another scheme's card to a person leaves their list while that scheme is paused", () => {
  const { store, runner, project, ticket } = scheme();
  const cara = store.createUser({ name: 'Cara', login: 'cara', admin: true });
  const home = store.createProject('Delve', null, cara.id);
  store.addMember(project.id, cara.id);
  store.addEvent(ticket('Asks Cara').id, 'question', { id: 'q', questions: [], to: 'Cara' });
  assert.equal(directCards(store, home.id, 'Cara').length, 1);
  pauseScheme(store, runner, project.id, 'Alex');
  assert.equal(directCards(store, home.id, 'Cara').length, 0);
});

test('a wake that comes due during a pause is handed over once, and arrives once after Resume (#3269)', async () => {
  const { store, runner, project, ticket, queue, idle } = scheme();
  const worker = ticket('Worker');
  const clock = new FakeClock();
  const outbox = new Outbox(store, runner, { author: APP_NAME, now: clock.now });
  runner.onTurnStart = (t, ids) => outbox.turnStarted(t, ids);
  await outbox.boot();
  try {
    const wake = new TimedWakes(store, outbox).add(worker.id, clock.now() + HOUR, 'look at the build', 'Cara');
    const copies = () => store.listEvents(worker.id).filter((e) => e.kind === 'user_message' && e.data.includes('look at the build')).length;
    const row = () => {
      const { state, attempts } = store.getDelivery(wake.id)!;
      return { state, attempts };
    };
    const recheck = async () => {
      clock.advance(7 * HOUR); // past the recheck and the longest retry wait
      await outbox.poke({ type: 'tick' });
    };
    pauseScheme(store, runner, project.id, 'Alex');
    for (let i = 0; i < 4; i++) {
      await recheck();
      assert.deepEqual([copies(), queue(worker.id).paused?.length, row()], [1, 1, { state: 'sending', attempts: 0 }], `after check ${i + 1}`);
    }

    // A person's own turn leaves the wake on the shelf, so it doesn't count as its delivery.
    const before = promptCount();
    runner.send(worker.id, 'Alex', 'how is it going?', [], { typed: true });
    await until('the answer', async () => promptCount() === before + 1);
    await idle(worker.id);
    await recheck();
    assert.deepEqual([copies(), row()], [1, { state: 'sending', attempts: 0 }], 'after a turn that did not carry it');

    resumeScheme(store, runner, project.id, 'Cara', null);
    await until('the wake to run', async () => promptCount() === before + 2);
    assert.match(lastPrompt(), /look at the build/);
    await idle(worker.id);
    await recheck();
    assert.deepEqual([copies(), promptCount(), row()], [1, before + 2, { state: 'sent', attempts: 0 }]);
  } finally {
    outbox.stop();
  }
});

test('a handed message withdrawn while the pause holds it never arrives (#3269)', async () => {
  const { store, runner, project, ticket, queue } = scheme();
  const worker = ticket('Worker');
  const clock = new FakeClock();
  const outbox = new Outbox(store, runner, { author: APP_NAME, now: clock.now });
  await outbox.boot();
  try {
    const wake = new TimedWakes(store, outbox).add(worker.id, clock.now() + HOUR, 'the job started', 'Cara');
    pauseScheme(store, runner, project.id, 'Alex');
    clock.advance(2 * HOUR);
    await outbox.poke({ type: 'tick' });
    assert.equal(queue(worker.id).paused?.length, 1);
    assert.equal(outbox.withdraw(wake.id, 'the job ended'), true);
    assert.equal(store.getDelivery(wake.id)!.state, 'dropped');
    const before = promptCount();
    resumeScheme(store, runner, project.id, 'Cara', null);
    assert.deepEqual([queue(worker.id), runner.isRunning(worker.id), promptCount()], [{}, false, before]);
  } finally {
    outbox.stop();
  }
});
