// One open card per audit (#2842, ADR 0057): a schedule's slot waits while an earlier run's card is unanswered, and a
// run started over one anyway takes it in, its own card closing the old ones as "Replaced by #N".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerableCard } from '../src/card-answer.ts';
import { cardTwin } from '../src/card-twins.ts';
import { postCard } from '../src/ci-armed.ts';
import { Store } from '../src/db.ts';
import type { App } from '../src/http.ts';
import { deciding, postPlan } from '../src/plan-cards.ts';
import type { Runner } from '../src/runner.ts';
import { waiting, waitingOn } from '../src/schedule-cards.ts';
import { pauseScheme } from '../src/scheme-pause.ts';
import { overCard, ScheduledRuns } from '../src/schedules.ts';
import { fake } from './typed.ts';

const DAY = 24 * 3_600_000;
const q = (question: string) => ({ questions: [{ question, multiSelect: false, options: [{ label: 'Fix the slow query' }, { label: 'Skip' }] }], mergeable: true as const });

function setup(schedule: { template?: string | null; over_card?: 0 | 1; trigger_kind?: 'minions'; trigger_count?: number; min_minions?: number } = { over_card: 0 }) {
  const store = new Store(':memory:');
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const josh = store.createUser({ name: 'Josh', login: 'josh' });
  const project = store.createProject('Peek Auras', null, cara.id);
  const sends: { id: number; text: string }[] = [];
  const mail: { id: number; text: string }[] = [];
  const told: number[] = [];
  const runner = fake<Runner>({
    emit: ((id: number, kind: string, data: unknown) => store.addEvent(id, kind, data)) as Runner['emit'],
    send: ((id: number, _from: string, text: string) => {
      sends.push({ id, text });
      return fake<ReturnType<Runner['send']>>({});
    }) as Runner['send'],
    leaveMail: ((id: number, _from: string, text: string) => void mail.push({ id, text })) as Runner['leaveMail'],
    broadcastTicket: (id: number) => void told.push(id),
    limitWait: () => null,
    netWait: () => null,
    killWait: () => null,
    failWait: () => null,
  });
  const app = fake<App>({ store, runner, notify: () => {} });
  const runs = new ScheduledRuns({
    store,
    newMinion: async (p, m, by) => {
      const t = store.createTicket({ project_id: p.id, title: m.title, permission_mode: 'bypassPermissions', created_by: by });
      return { id: t.id, number: t.number! };
    },
    runner,
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
  });
  const s = store.schedules.create({ project_id: project.id, name: 'Weekly check', cron: '0 7 * * 1', brief: 'Look around.', type: 'chore', created_by: 'Cara', ...schedule }, Date.now() - 30 * DAY);
  let at = Date.now();
  /** Its slot comes due, a day after the last: the minion it started, or null when it started none. */
  const slot = async () => {
    const n = sends.length;
    at += DAY;
    store.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(at, s.id);
    await runs.runDue(at);
    return sends.length > n ? store.getTicket(sends.at(-1)!.id)! : null;
  };
  const now = () => store.schedules.get(s.id)!;
  const open = (id: number) => store.openCardsOf(id).length;
  return { store, project, cara, josh, app, runs, sends, mail, told, s, slot, now, open };
}

test('a due slot waits while the last run has an open card, and runs once it is answered', async () => {
  const { store, app, told, s, slot, now, open } = setup();
  const first = (await slot())!;
  const ran = now().last_run_at;
  const card = postCard(app, first, q('Which of these two?'));
  assert.equal(waiting(store, now()), null, 'nothing to say until a slot is held');

  told.length = 0;
  assert.equal(await slot(), null, 'no minion while the card is open');
  const line = `Waiting for your answer to #${first.number}; the next run starts after it`;
  assert.deepEqual(waiting(store, now()), { schedule: s.id, on: `#${first.number}`, text: line, starting: false });
  assert.deepEqual(waitingOn(store, first.id), waiting(store, now()), 'its chat says the same');
  assert.ok(told.includes(first.id), 'and is redrawn');
  assert.ok(now().last_skip!.endsWith(line));
  assert.equal(now().last_run_at, ran, 'a held slot is not a run: the next looks back to the real one');

  const e = store.eventsOfKinds(first.id, ['question']).at(-1)!;
  store.setEventData(e.id, { ...JSON.parse(e.data), settled: { at: Date.now(), by: 'Cara' } });
  assert.equal(open(first.id), 0, `card ${card.id} is answered`);
  assert.equal(waiting(store, now()), null, 'the line goes with the answer');
  assert.ok(await slot(), 'the next slot runs as usual');
  assert.equal(now().held_at, null);
});

test('closing the minion lets the next slot run', async () => {
  const { store, app, slot } = setup();
  const first = (await slot())!;
  postCard(app, first, q('Which?'));
  assert.equal(await slot(), null);
  store.updateTicket(first.id, { status: 'closed' });
  assert.ok(await slot());
});

test("a standard audit waits by default, a person's own schedule doesn't, and one that becomes standard does", async () => {
  assert.equal(overCard(setup({ template: 'code-health' }).now()), 0);
  const own = setup({});
  assert.equal(overCard(own.now()), 1);
  const first = (await own.slot())!;
  postCard(own.app, first, q('Which?'));
  assert.ok(await own.slot(), 'the switch is on: it runs over the open card');
  own.store.schedules.runAnyway(own.s.id, own.josh.id);
  assert.equal(overCard(own.now()), 1, 'Run anyway leaves its switch on');
  const audit = own.store.schedules.update(own.s.id, { template: 'code-health' });
  assert.equal(overCard(audit), 0);
  assert.equal(overCard(own.store.schedules.update(own.s.id, { brief: 'My own take on it.' })), 0, 'an audit someone rewrote still waits');
});

test('Run anyway works on a standard audit nobody has switched', async () => {
  const { store, josh, app, s, slot, now } = setup({ template: 'code-health' });
  postCard(app, (await slot())!, q('Which?'));
  assert.equal(await slot(), null);
  assert.equal(now().over_card, null, 'the row every standard audit starts with');
  store.schedules.runAnyway(s.id, josh.id);
  assert.ok(await slot());
  assert.equal(overCard(now()), 0, 'one run, and it waits again');
});

test('an activity trigger waits the same way, with no history row', async () => {
  const { store, josh, project, app, runs, sends, slot, now } = setup({ over_card: 0, trigger_kind: 'minions', trigger_count: 1, min_minions: 5 });
  const work = () => store.createTicket({ project_id: project.id, title: 'work', permission_mode: 'bypassPermissions', created_by: 'Cara' });
  for (let i = 0; i < 5; i++) work();
  const first = (await slot())!;
  postCard(app, first, q('Which?'));
  store.db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(Date.now() - DAY, now().id);
  work();
  const rows = store.schedules.runs(now().id).length;
  await runs.runTriggered(Date.now() + 2 * DAY);
  assert.equal(sends.length, 1, 'nothing started');
  assert.ok(waiting(store, now()));
  assert.equal(store.schedules.runs(now().id).length, rows);
  store.schedules.runAnyway(now().id, josh.id);
  await runs.runDue(Date.now() + 1000);
  assert.equal(sends.length, 2, 'Run anyway starts it, though the calendar would want 5 minions');
});

test('a paused scheme holds the slot first: nothing says it waits for an answer', async () => {
  const { store, project, app, slot, now } = setup();
  postCard(app, (await slot())!, q('Which?'));
  pauseScheme(store, app.runner, project.id, 'Cara');
  await slot();
  assert.equal(now().held_at, null);
});

test('Run anyway over two old cards: its brief names both, and its own card closes both', async () => {
  const { store, josh, app, sends, mail, s, slot, now, open } = setup({ over_card: 1 });
  const one = (await slot())!;
  const two = (await slot())!; // the first had no card yet, so this one took nothing in
  postCard(app, one, q('Fix the slow query in the list?'));
  postCard(app, two, { questions: [], doc: { path: '/shared/audit.html', title: 'Audit two' } });
  assert.deepEqual([open(one.id), open(two.id)], [1, 1]);

  store.schedules.update(s.id, { over_card: 0 });
  assert.equal(await slot(), null);
  assert.match(waiting(store, now())!.text, new RegExp(`#${one.number} and #${two.number};`));
  store.schedules.runAnyway(s.id, josh.id);
  assert.equal(waiting(store, now())!.starting, true);
  const three = (await slot())!;
  assert.equal(now().over_card, 0, 'it counts for one slot');
  const brief = sends.at(-1)!.text;
  assert.match(brief, new RegExp(`#${one.number}, posted .*Fix the slow query`));
  assert.match(brief, new RegExp(`#${two.number}, posted .*/shared/audit\\.html`));
  assert.match(brief, /Re-check every finding on them against main/);

  assert.equal(cardTwin(store, three, q('Fix the slow query in the list?')), null, 'asking the same thing again is not refused as a twin');
  postCard(app, three, { questions: [], notice: 'Started' });
  assert.deepEqual([open(one.id), open(two.id)], [1, 1], 'a notice is not its card');
  postCard(app, three, q('What still holds?'));
  assert.deepEqual([open(one.id), open(two.id), open(three.id)], [0, 0, 2]);
  assert.equal(JSON.parse(store.eventsOfKinds(one.id, ['question'])[0].data).settled.into, three.number);
  assert.deepEqual([store.getTicket(one.id)!.state, store.getTicket(one.id)!.note], ['complete', `replaced by #${three.number}`]);
  assert.deepEqual(
    mail.slice(-2).map((m) => m.id),
    [one.id, two.id],
  );
});

test('a plan card is replaced too, and one a person is answering right now is left alone', async () => {
  const { store, app, slot, open } = setup({ over_card: 1 });
  const one = (await slot())!;
  postPlan(app, one.id, { summary: 'Split the file', plan: 'Two parts.' });
  const two = (await slot())!;
  const e = store.openCardsOf(one.id)[0];
  deciding.add(e.id);
  postPlan(app, two.id, { summary: 'Split it in three', plan: 'Three parts.' });
  assert.equal(open(one.id), 1, 'their answer wins');
  deciding.delete(e.id);
  postPlan(app, two.id, { summary: 'Split it in three, again', plan: 'Three parts.' });
  const data = JSON.parse(store.getEvent(e.id)!.data);
  assert.deepEqual([data.status, data.into], ['superseded', two.number]);
});

test("Run anyway waits for that minion's turn to end, then starts on the presser's login; the next slot is the maker's again", async () => {
  const { store, cara, josh, app, runs, sends, s, slot, now } = setup();
  const one = (await slot())!;
  assert.equal(one.person_id, cara.id);
  postCard(app, one, q('Which?'));
  await slot();
  store.updateTicket(one.id, { status: 'running' });
  const at = now().next_run_at! - 1000;
  store.schedules.runAnyway(s.id, josh.id, at);
  await runs.runDue(at + 1000);
  assert.equal(sends.length, 1);
  assert.equal(now().last_error, null);
  assert.equal(waiting(store, now())!.starting, true, 'the press is kept');
  store.updateTicket(one.id, { status: 'idle' });
  await runs.runDue(at + 2000);
  assert.equal(sends.length, 2);
  const two = store.getTicket(sends[1].id)!;
  assert.equal(two.person_id, josh.id, 'who pressed pays, not who made the schedule');
  assert.match(sends[1].text, /Josh started this run by hand/);
  assert.equal(store.schedules.runs(s.id)[0].started_by, 'Josh');
  assert.ok(now().next_run_at! > at + 2000, 'the slot is used up');

  store.updateTicket(two.id, { status: 'closed' });
  store.updateTicket(one.id, { status: 'closed' });
  const three = (await slot())!;
  assert.equal(three.person_id, cara.id);
  // By its minion: on some weekdays this slot's made-up time is before the press's, so it isn't the newest row.
  assert.equal(store.schedules.runs(s.id).find((r) => r.ticket_id === three.id)!.started_by, null);
});

test('a Run anyway whose slot a pause or a new time moved is over: the later slot waits for the answer again, and can be pressed again', async () => {
  const moved: Record<string, (w: ReturnType<typeof setup>) => unknown> = {
    'the scheme was paused and resumed': (w) => w.store.schedules.passPause(w.project.id, 60_000, w.now().next_run_at! + 1),
    'it got a new time': (w) => w.store.schedules.update(w.s.id, { cron: '0 8 * * 1' }, w.now().next_run_at! + 1),
  };
  for (const [how, move] of Object.entries(moved)) {
    const w = setup();
    postCard(w.app, (await w.slot())!, q('Which?'));
    await w.slot();
    w.store.schedules.runAnyway(w.s.id, w.josh.id);
    await move(w);
    assert.deepEqual([w.now().pressed_by, waiting(w.store, w.now())!.starting], [null, false], how);
    assert.equal(await w.slot(), null, how);
    w.store.schedules.runAnyway(w.s.id, w.josh.id);
    assert.equal((await w.slot())!.person_id, w.josh.id, how);
  }
});

test('a new run that dies before its card leaves the old one open', async () => {
  const { store, josh, app, s, slot, now, open } = setup();
  const one = (await slot())!;
  postCard(app, one, q('Which?'));
  await slot();
  store.schedules.runAnyway(s.id, josh.id);
  const two = (await slot())!;
  store.updateTicket(two.id, { status: 'error' });
  assert.equal(open(one.id), 1);
  assert.equal(await slot(), null, 'and the next slot waits for it again');
  assert.match(waiting(store, now())!.text, new RegExp(`answer to #${one.number};`));
  const three = store.createTicket({ project_id: one.project_id, title: 'someone else', permission_mode: 'bypassPermissions', created_by: 'Cara' });
  postCard(app, three, q('Unrelated?'));
  assert.equal(open(one.id), 1, "another minion's card replaces nothing");
});

test("a card with its own way out is never replaced by a findings card: a ship go, a secret, a job's go, a memory tidy", async () => {
  const { store, app, sends, slot, open } = setup({ over_card: 1 });
  const one = (await slot())!;
  const ask = q('Go?').questions;
  postCard(app, one, { questions: ask, kind: 'merge' });
  postCard(app, one, { questions: [], secret: { name: 'A_KEY', scope: 'person' } });
  postCard(app, one, { questions: ask, job: 7 });
  postPlan(app, one.id, { summary: 'Tidy', plan: 'Two notes.', memory: { proposal: 1 } });
  postCard(app, one, q('Fix the slow query?'));
  const two = (await slot())!;
  assert.equal(store.schedules.takenBy(two.id).length, 1);
  assert.doesNotMatch(sends.at(-1)!.text, /A_KEY|Tidy/);
  postCard(app, two, { questions: ask, kind: 'merge' });
  assert.equal(open(one.id), 5, 'a ship go is not the card that takes the others in');
  // One held for CI is posted without `mergeable`, and is a findings card all the same.
  postCard(app, two, { questions: q('What holds?').questions });
  assert.equal(open(one.id), 4);
  assert.equal(store.getTicket(one.id)!.state, null, 'it still waits on the rest');
});

test('answering a replaced card says which card replaced it', () => {
  const card = { id: 1, data: JSON.stringify({ id: 'a', questions: [], settled: { at: 1, into: 14 } }) };
  assert.throws(() => answerableCard({ eventsOfKinds: (_t, kinds) => (kinds[0] === 'question' ? [card] : []) }, 1, 'a'), /#14's card replaced this one/);
});
