// Run now (#3246; Cara, 2027-01-01: "Lets do a pass on right click menus in citadel, they should be a lot more useful"):
// a person starts a schedule's run by hand, in a scheme that isn't Citadel.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import type { Runner } from '../src/runner.ts';
import { pauseScheme } from '../src/scheme-pause.ts';
import { ScheduledRuns, type ScheduledRunDeps } from '../src/schedules.ts';
import { bootServer, tempRoot } from './helpers.ts';
import { fake } from './typed.ts';

const scratch = tempRoot('schedule-run-now-');
after(() => scratch.teardown());

const NOW = Date.UTC(2027, 0, 1, 12);

function setup(held?: ScheduledRunDeps['held']) {
  const store = new Store(':memory:');
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const project = store.createProject('Peek Auras', null, cara.id);
  const sends: { id: number; text: string }[] = [];
  let open = () => {};
  let gate: Promise<void> | null = null;
  const assigned: unknown[] = [];
  const d: ScheduledRunDeps = {
    store,
    newMinion: async (p, m, by) => {
      await gate;
      assigned.push(m.props.assigned);
      if (m.title === 'broken') throw new Error('no worktree');
      const t = store.createTicket({ project_id: p.id, title: m.title, permission_mode: 'default', created_by: by });
      return { id: t.id, number: t.number! };
    },
    runner: fake<ScheduledRunDeps['runner']>({
      emit: (id, kind, data) => store.addEvent(id, kind, data),
      send: fake<Runner['send']>((id: number, _from: string, text: string) => {
        sends.push({ id, text });
        store.updateTicket(id, { status: 'running' });
      }),
      limitWait: () => null,
      netWait: () => null,
      killWait: () => null,
      failWait: () => null,
    }),
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
    held,
  };
  const runs = new ScheduledRuns(d);
  const schedule = (extra: object = {}) => store.schedules.create({ project_id: project.id, name: 'Clip triage', cron: '0 3 * * *', brief: 'Look at the flags.', type: 'chore', created_by: 'Cara', ...extra } as Parameters<typeof store.schedules.create>[0], NOW);
  const hold = () => {
    gate = new Promise((ok) => (open = ok));
    return () => open();
  };
  return { store, d, project, josh, assigned, runs, sends, schedule, hold };
}

test("Run now starts a run on the presser's login, says who in the history, and leaves the next time", async () => {
  const w = setup();
  const s = w.schedule({ min_minions: 50 });
  const { number } = await w.runs.runNow(s.id, w.josh, NOW);
  const t = w.store.getTicket(w.sends[0].id)!;
  assert.deepEqual([t.number, t.person_id, w.assigned], [number, w.josh.id, ['Josh']]);
  assert.match(w.sends[0].text, /Josh started this run by hand[\s\S]*Look at the flags\./);
  const after = w.store.schedules.get(s.id)!;
  assert.deepEqual([after.next_run_at, after.paused, after.last_ticket_id, after.last_run_at], [s.next_run_at, 0, t.id, NOW]);
  assert.deepEqual(
    w.store.schedules.runs(s.id).map((r) => [r.ticket_id, r.started_by]),
    [[t.id, 'Josh']],
  );

  // Its usual slot still comes, and that run is its maker's again.
  w.store.updateTicket(t.id, { status: 'idle' });
  // The activity gate counts from any run, a pressed one too: with nothing new since, the slot has nothing to look at.
  await w.runs.runDue(s.next_run_at!);
  assert.equal(w.sends.length, 1);
  assert.match(w.store.schedules.get(s.id)!.last_skip!, /needs 50/);
  w.store.db.prepare('UPDATE schedules SET min_minions = NULL WHERE id = ?').run(s.id);
  await w.runs.runDue(w.store.schedules.get(s.id)!.next_run_at!);
  assert.equal(w.sends.length, 2);
  assert.equal(w.store.getTicket(w.sends[1].id)!.person_id, w.store.findUser('name', 'Cara')!.id);
  assert.equal(w.store.schedules.runs(s.id)[0].started_by, null);
});

test('a paused schedule runs by hand and stays paused; a one-off keeps its own run', async () => {
  const w = setup();
  const paused = w.schedule();
  w.store.schedules.update(paused.id, { paused: true });
  await w.runs.runNow(paused.id, w.josh, NOW);
  const after = w.store.schedules.get(paused.id)!;
  assert.deepEqual([w.sends.length, after.paused, after.next_run_at], [1, 1, null]);
  const once = w.schedule({ name: 'Once', once: 1 });
  await w.runs.runNow(once.id, w.josh, NOW);
  assert.deepEqual([w.store.schedules.get(once.id)!.paused, w.store.schedules.get(once.id)!.next_run_at], [0, once.next_run_at]);
});

test('pressed twice, while a run goes, or as its slot comes due, only one run starts', async () => {
  const w = setup();
  const s = w.schedule();
  const open = w.hold();
  const first = w.runs.runNow(s.id, w.josh, NOW);
  await assert.rejects(w.runs.runNow(s.id, w.josh, NOW), /already starting/);
  const slot = w.runs.runDue(s.next_run_at!); // the slot comes while the press is still starting its run
  open();
  const { number } = await first;
  await slot;
  await assert.rejects(w.runs.runNow(s.id, w.josh, NOW), new RegExp(`its last run, #${number}, is still going`));
  assert.equal(w.sends.length, 1);
  w.store.updateTicket(w.sends[0].id, { status: 'idle' });
  await assert.rejects(w.runs.runNow(s.id, w.josh, s.next_run_at!), /already starting/, 'its slot is due: the next look starts it');
  assert.equal(w.sends.length, 1);
});

test('a refused or failed press leaves the schedule as it was', async () => {
  const w = setup();
  const s = w.schedule({ name: 'broken' });
  await assert.rejects(w.runs.runNow(s.id, w.josh, NOW), /no worktree/);
  assert.deepEqual(w.store.schedules.get(s.id), s, 'no error kept on its page, and its next time stays');
  await assert.rejects(w.runs.runNow(s.id, w.josh, NOW), /no worktree/, 'and it can be pressed again');
  const tidy = w.schedule({ name: 'Memory curator', template: 'memory-curator' });
  await assert.rejects(w.runs.runNow(tidy.id, w.josh, NOW), /no memory notes/);
  const gone = w.schedule({ name: 'Old audit', template: 'not-in-the-kit' });
  await assert.rejects(w.runs.runNow(gone.id, w.josh, NOW), { status: 409, message: /is gone from the kit/ });
  pauseScheme(w.store, fake<Runner>({ emit: fake<Runner['emit']>(() => {}), broadcastTicket: () => {} }), w.project.id, 'Cara', NOW);
  await assert.rejects(w.runs.runNow(s.id, w.josh, NOW), /scheme is paused/);
  assert.equal(w.sends.length, 0);
});

test('on a starved box a press starts at once while a slot waits; its minion is still known as a run once the schedule is gone', async () => {
  let waits = 0;
  const w = setup({ start: async () => ++waits < 0 });
  const s = w.schedule();
  await w.runs.runNow(s.id, w.josh, NOW);
  assert.deepEqual([w.sends.length, waits], [1, 0]);
  const run = w.sends[0].id;
  w.store.updateTicket(run, { status: 'idle' });
  await w.runs.runDue(s.next_run_at!);
  assert.deepEqual([w.sends.length, waits], [1, 1]);
  w.store.schedules.remove(s.id);
  assert.equal(w.store.schedules.isRun(run), true);
});

test('a press names the unanswered cards its brief takes in, and not a card with its own way out', async () => {
  const w = setup();
  const s = w.schedule();
  const ask = { questions: [{ question: 'Fix it?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
  const first = await w.runs.runNow(s.id, w.josh, NOW);
  assert.deepEqual(first.took, []);
  w.store.addEvent(w.sends[0].id, 'question', { id: 'q1', ...ask });
  w.store.updateTicket(w.sends[0].id, { status: 'idle' });
  const second = await w.runs.runNow(s.id, w.josh, NOW + 1);
  assert.deepEqual(second.took, [first.number]);
  assert.match(w.sends[1].text, new RegExp(`#${first.number}\\b`));

  const job = w.schedule({ name: 'Kit sync' });
  await w.runs.runNow(job.id, w.josh, NOW);
  w.store.addEvent(w.sends[2].id, 'question', { id: 'q2', ...ask, job: 'sync' });
  w.store.updateTicket(w.sends[2].id, { status: 'idle' });
  assert.deepEqual((await w.runs.runNow(job.id, w.josh, NOW + 1)).took, []);
});

test("a missed slot's Run now goes on the presser's login, uses up the slot, and the next one is the maker's again", async () => {
  const w = setup();
  const cara = w.store.findUser('name', 'Cara')!;
  const s = w.schedule();
  const missed = s.next_run_at! + 1000;
  w.store.schedules.passPause(w.project.id, 60_000, missed); // the scheme was resumed: the catch-up offers this one
  w.store.schedules.runSoon(s.id, w.josh.id, missed);
  await w.runs.runDue(missed + 1000);
  const t = w.store.getTicket(w.sends[0].id)!;
  assert.deepEqual([t.person_id, w.assigned, w.store.schedules.runs(s.id)[0].started_by], [w.josh.id, ['Josh'], 'Josh']);
  assert.match(w.sends[0].text, /Josh started this run by hand/);
  const next = w.store.schedules.get(s.id)!.next_run_at!;
  assert.ok(next > missed + 1000, 'the slot is used up');
  w.store.updateTicket(t.id, { status: 'idle' });
  await w.runs.runDue(next);
  assert.deepEqual([w.store.getTicket(w.sends[1].id)!.person_id, w.store.schedules.runs(s.id)[0].started_by], [cara.id, null]);
});

test("a one-off's missed slot, pressed, is its one run", async () => {
  const w = setup();
  const s = w.schedule({ once: 1 });
  w.store.schedules.runSoon(s.id, w.josh.id, NOW);
  await w.runs.runDue(NOW);
  const after = w.store.schedules.get(s.id)!;
  assert.deepEqual([w.store.getTicket(w.sends[0].id)!.person_id, after.paused, after.next_run_at], [w.josh.id, 1, null]);
});

test("a kill between a press's minion and its mark: the restart finishes that start, still the presser's", async () => {
  const w = setup();
  const s = w.schedule();
  w.store.schedules.runSoon(s.id, w.josh.id, NOW);
  const cut = w.store.createTicket({ project_id: w.project.id, title: s.name, permission_mode: 'default', created_by: 'Citadel' });
  await w.runs.runDue(Date.now());
  assert.deepEqual([w.sends.map((x) => x.id), w.store.getTicket(cut.id)!.person_id, w.store.schedules.runs(s.id)[0].started_by], [[cut.id], w.josh.id, 'Josh']);

  const closed = w.schedule({ name: 'Closed since' });
  w.store.schedules.runSoon(closed.id, w.josh.id, NOW);
  w.store.updateTicket(w.store.createTicket({ project_id: w.project.id, title: closed.name, permission_mode: 'default', created_by: 'Citadel' }).id, { status: 'closed' });
  await w.runs.runDue(Date.now());
  assert.deepEqual([w.sends.length, w.store.schedules.runs(closed.id)[0].started_by], [1, 'Josh']);
});

test("a press that started nothing is not carried to a later slot, which is the maker's", async () => {
  const moved: Record<string, (w: ReturnType<typeof setup>, id: number) => unknown> = {
    'its gate skipped it': (w) => w.runs.runDue(NOW),
    'the scheme was paused and resumed': (w) => w.store.schedules.passPause(w.project.id, 60_000, NOW + 1000),
    'it got a new time': (w, id) => w.store.schedules.update(id, { cron: '0 5 * * *' }, NOW + 1000),
    'it was paused and resumed': (w, id) => (w.store.schedules.update(id, { paused: true }, NOW + 1000), w.store.schedules.update(id, { paused: false }, NOW + 2000)),
  };
  for (const [how, move] of Object.entries(moved)) {
    const w = setup();
    const s = w.schedule({ min_minions: 1 });
    w.store.schedules.runSoon(s.id, w.josh.id, NOW);
    await move(w, s.id);
    assert.equal(w.sends.length, 0, how);
    w.store.db.prepare('UPDATE schedules SET min_minions = NULL WHERE id = ?').run(s.id);
    await w.runs.runDue(w.store.schedules.get(s.id)!.next_run_at!);
    assert.deepEqual([w.store.getTicket(w.sends[0].id)!.person_id, w.store.schedules.runs(s.id)[0].started_by], [w.store.findUser('name', 'Cara')!.id, null], how);
  }
});

test('a press survives an edit, and a Run now still starting when it came', async () => {
  const w = setup();
  const s = w.schedule();
  const open = w.hold();
  const byHand = w.runs.runNow(s.id, w.store.findUser('name', 'Cara')!, NOW);
  w.store.schedules.runSoon(s.id, w.josh.id, NOW + 500);
  w.store.schedules.update(s.id, { brief: 'Look again.' }, NOW + 600);
  open();
  await byHand;
  w.store.updateTicket(w.sends[0].id, { status: 'idle' });
  await w.runs.runDue(NOW + 1000);
  assert.deepEqual(
    w.sends.map((x) => w.store.getTicket(x.id)!.person_id),
    [w.store.findUser('name', 'Cara')!.id, w.josh.id],
  );
});

test("a Run anyway whose slot a pause or a new time moved leaves the later slot the maker's, a Run now in between or not", async () => {
  const moved: Record<string, (w: ReturnType<typeof setup>, id: number) => unknown> = {
    'the scheme was paused and resumed': (w) => w.store.schedules.passPause(w.project.id, 60_000, NOW + 1000),
    'it got a new time': (w, id) => w.store.schedules.update(id, { cron: '0 5 * * *' }, NOW + 1000),
  };
  for (const [how, move] of Object.entries(moved)) {
    for (const between of [false, true]) {
      const w = setup();
      const cara = w.store.findUser('name', 'Cara')!;
      const s = w.schedule({ over_card: 0 });
      w.store.schedules.runAnyway(s.id, w.josh.id, NOW);
      await move(w, s.id);
      if (between) {
        await w.runs.runNow(s.id, cara, NOW + 2000);
        w.store.updateTicket(w.sends[0].id, { status: 'idle' });
      }
      await w.runs.runDue(w.store.schedules.get(s.id)!.next_run_at!);
      assert.deepEqual([w.store.getTicket(w.sends.at(-1)!.id)!.person_id, w.store.schedules.runs(s.id)[0].started_by], [cara.id, null], `${how}, ${between}`);
    }
  }
});

test("a one-off's press outlives the scheme's pause: its only slot still comes", async () => {
  const w = setup();
  const s = w.schedule({ once: 1 });
  w.store.schedules.runSoon(s.id, w.josh.id, NOW);
  w.store.schedules.passPause(w.project.id, 60_000, NOW + 1000);
  await w.runs.runDue(NOW + 1000);
  assert.equal(w.store.getTicket(w.sends[0].id)!.person_id, w.josh.id);
});

test("a missed slot's Run now waits while the last run's minion works, across a restart, and is still the presser's", async () => {
  const w = setup();
  const s = w.schedule();
  await w.runs.runNow(s.id, w.store.findUser('name', 'Cara')!, NOW);
  w.store.schedules.runSoon(s.id, w.josh.id, NOW + 1000);
  await w.runs.runDue(NOW + 2000);
  const held = w.store.schedules.get(s.id)!;
  assert.deepEqual([w.sends.length, held.last_error, held.pressed_by], [1, null, w.josh.id]);
  w.store.updateTicket(w.sends[0].id, { status: 'idle' });
  await new ScheduledRuns(w.d).runDue(NOW + 3000);
  assert.equal(w.store.getTicket(w.sends[1].id)!.person_id, w.josh.id);
});

test('over HTTP: the run is in the history with who started it, and a second press is told why not', async () => {
  const srv = await bootServer({ root: scratch.dir });
  scratch.track(srv.proc);
  const { data: p } = await srv.call('/api/projects', { name: 'Genesis Tree' });
  const { data: s } = await srv.call(`/api/projects/${p.id}/schedules`, { name: 'Clip triage', cron: '0 3 * * *', brief: 'Look at the flags.' });
  await srv.call(`/api/schedules/${s.id}`, { paused: true }, 'PATCH');
  const presses = await Promise.all([srv.call(`/api/schedules/${s.id}/run-now`, undefined, 'POST'), srv.call(`/api/schedules/${s.id}/run-now`, undefined, 'POST')]);
  assert.deepEqual(presses.map((r) => r.status).sort(), [200, 409], JSON.stringify(presses.map((r) => r.data)));
  const now = (await srv.call(`/api/projects/${p.id}/schedules`)).data.schedules.find((x: { id: number }) => x.id === s.id);
  assert.deepEqual([now.runs.length, now.runs[0].started_by, now.runs[0].number, !!now.paused], [1, 'Cara', presses.find((r) => r.status === 200)!.data.number, true]);
});

test("over HTTP: a member's press on a missed slot, and over a card, is saved as theirs, not the maker's", async () => {
  const srv = await bootServer({ root: scratch.dir });
  scratch.track(srv.proc);
  const { data: p } = await srv.call('/api/projects', { name: 'Two people' });
  const { data: made } = await srv.call('/api/people', { name: 'Josh' });
  const invited = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
  const josh = srv.as({ cookie: invited.headers.get('set-cookie')!.split(';')[0] });
  await srv.call(`/api/projects/${p.id}/members`, { person: made.person.id });
  for (const body of [undefined, { anyway: true }]) {
    const { data: s } = await srv.call(`/api/projects/${p.id}/schedules`, { name: `Clip triage ${!!body}`, cron: '0 3 * * *', brief: 'Look at the flags.' });
    const pressed = await josh(`/api/schedules/${s.id}/run`, body, 'POST');
    assert.equal(pressed.status, 200, JSON.stringify(pressed.data));
    const now = (await srv.call(`/api/projects/${p.id}/schedules`)).data.schedules.find((x: { id: number }) => x.id === s.id);
    // The server's own look may have started it already: then the history says whose it is.
    assert.ok(now.pressed_by === made.person.id || now.runs[0]?.started_by === 'Josh', JSON.stringify([now.pressed_by, now.runs]));
  }
});
