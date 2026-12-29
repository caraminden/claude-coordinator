import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/db.ts';
import type { EventRow, Project } from '../src/db-rows.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { oldCardsBrief } from '../src/schedule-cards.ts';
import { describeCron, guessCategory, nextRun, parseCron, runBrief, runMinion, ScheduledRuns, Schedules, SCHEDULES_SCHEMA, type ScheduledRunDeps } from '../src/schedules.ts';
import { fake } from './typed.ts';

// Local wall-clock times, since schedules run in the server's time zone.
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

test('nextRun finds the next matching minute, strictly after the given time', () => {
  assert.equal(nextRun('0 3 * * *', at(2026, 10, 28, 2, 59)), at(2026, 10, 28, 3, 0));
  assert.equal(nextRun('0 3 * * *', at(2026, 10, 28, 3, 0)), at(2026, 10, 29, 3, 0));
  assert.equal(nextRun('@hourly', at(2026, 10, 28, 13, 5)), at(2026, 10, 28, 14, 0));
  // 2026-10-28 is a Wednesday: the next Monday 09:00 is Nov 2.
  assert.equal(nextRun('0 9 * * 1', at(2026, 10, 28, 12)), at(2026, 11, 2, 9, 0));
  assert.equal(nextRun('*/15 * * * *', at(2026, 10, 28, 12, 7)), at(2026, 10, 28, 12, 15));
  assert.equal(nextRun('30 6 1 * *', at(2026, 12, 15)), at(2027, 1, 1, 6, 30));
  // 7 is Sunday too; with both day fields set, either one matches (cron's rule).
  assert.equal(nextRun('0 0 * * 7', at(2026, 10, 28)), at(2026, 11, 1));
  assert.equal(nextRun('0 0 13 * 5', at(2026, 10, 28)), at(2026, 10, 30));
  assert.equal(nextRun('0 0 30 2 *', at(2026, 1, 1)), null);
});

/** Run `fn` with the process in another time zone (Node reads TZ again when it is set). */
function inZone(tz: string, fn: () => void) {
  const was = process.env.TZ;
  process.env.TZ = tz;
  try {
    fn();
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
}

test('in the hour repeated when clocks go back, nextRun never returns a time at or before the one asked about (#468 S04-3)', () => {
  inZone('America/Los_Angeles', () => {
    // 2026-11-01: 01:00-02:00 comes twice, PDT (08:00 UTC) then PST (09:00 UTC).
    const pst = (h: number, m: number, s = 0) => Date.UTC(2026, 10, 1, h + 8, m, s);
    assert.equal(nextRun('*/10 * * * *', pst(1, 0, 5)), pst(1, 10));
    // A schedule at a set hour runs in the first pass only, as cron's do: not again an hour later (#468 S04-3 review).
    const nextDay = Date.UTC(2026, 10, 2, 9, 30);
    assert.equal(nextRun('30 1 * * *', pst(1, 10)), nextDay);
    assert.equal(nextRun('30 1 * * *', pst(0, 30)), nextDay, 'from its run at 01:30 PDT');
    assert.equal(nextRun('0 1 * * *', pst(0, 0)), Date.UTC(2026, 10, 2, 9, 0), 'from its run at 01:00 PDT');
    assert.equal(nextRun('*/15 1 * * *', pst(0, 45)), Date.UTC(2026, 10, 2, 9, 0), 'from its last run at 01:45 PDT');
    assert.equal(nextRun('30 1 * * *', pst(0, 10)), pst(0, 30), 'its first pass still runs');
    // Every-hour schedules run in both passes.
    assert.equal(nextRun('@hourly', pst(0, 30)), pst(1, 0));
    for (const after of [pst(1, 0, 5), pst(1, 10), pst(1, 59)]) {
      for (const cron of ['*/10 * * * *', '30 1 * * *', '@hourly', '0 3 * * *']) assert.ok(nextRun(cron, after)! > after, `${cron} after ${new Date(after).toISOString()}`);
    }
  });
});

test('a schedule inside the hour skipped when clocks go forward runs at the first minute after the gap (#468 S04-4)', () => {
  inZone('America/Los_Angeles', () => {
    // 2027-03-14: 02:00 PST is 03:00 PDT (10:00 UTC); there is no 02:30.
    const gapEnd = Date.UTC(2027, 2, 14, 10, 0);
    const local = (d: number, h: number, m = 0) => new Date(2027, 2, d, h, m).getTime();
    assert.equal(nextRun('30 2 * * *', local(13, 12)), gapEnd);
    assert.equal(nextRun('0 2 * * 0', local(10, 12)), gapEnd);
    assert.equal(nextRun('0,30 1,2 * * *', local(14, 1, 30)), gapEnd, 'stepping by minutes out of a wanted hour');
    // Not run twice: the next is the day after, at 02:30 again.
    assert.equal(nextRun('30 2 * * *', gapEnd), local(15, 2, 30));
    assert.equal(nextRun('0 4 * * *', local(14, 1)), local(14, 4), 'a schedule not in the gap is untouched');
  });
});

test('parseCron refuses what it cannot read', () => {
  for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '5-1 * * * *', '*/0 * * * *', 'a * * * *', '* * * * 8']) {
    assert.throws(() => parseCron(bad), Error, bad);
  }
});

test('schedules are stored per scheme with their next run', () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null).id;
  const s = store.schedules.create({ project_id: p, name: 'Nightly', cron: '0 3 * * *', brief: 'Is main healthy?', type: 'chore', created_by: 'Cara' }, at(2026, 10, 28, 12));
  assert.equal(s.next_run_at, at(2026, 10, 29, 3, 0));
  assert.deepEqual(
    store.schedules.list(p).map((x) => x.name),
    ['Nightly'],
  );
  assert.throws(() => store.schedules.create({ project_id: p, name: 'x', cron: 'nope', brief: 'x', type: 'chore', created_by: 'Cara' }), /five cron fields/);
});

test('the panel words common cron shapes and leaves the rest as cron', () => {
  assert.equal(describeCron('0 3 * * *'), 'Every day at 03:00');
  assert.equal(describeCron('0 9 * * 1'), 'Mondays at 09:00');
  assert.equal(describeCron('30 6 1 * *'), 'Monthly on day 1 at 06:30');
  assert.equal(describeCron('5 * * * *'), 'Every hour at :05');
  assert.equal(describeCron('0 7 1,16 * *'), '1st and 16th, 7:00 AM');
  assert.equal(describeCron('0 13 2,3,11,23 * *'), '2nd, 3rd, 11th and 23rd, 1:00 PM');
  assert.equal(describeCron('0 7 5 2,8 *'), 'Feb 5 and Aug 5, 7:00 AM');
  assert.equal(describeCron('0 0 23 11 *'), 'Nov 23, 12:00 AM');
  assert.equal(describeCron('0 9 * * 1-5'), 'Weekdays at 09:00');
  assert.equal(describeCron('*/15 9-17 * * *'), '*/15 9-17 * * *');
});

test('a schedule pauses, resumes from now, comes due once, and records its runs', () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null).id;
  const t0 = at(2026, 10, 28, 12);
  const s = store.schedules.create({ project_id: p, name: 'Nightly', cron: '0 3 * * *', brief: 'b', type: 'chore', created_by: 'Cara' }, t0);
  assert.equal(store.schedules.update(s.id, { paused: true }, t0).next_run_at, null);
  // Resumed two days later: the next run counts from then, not from when it was paused.
  const t1 = at(2026, 10, 30, 12);
  assert.equal(store.schedules.update(s.id, { paused: false }, t1).next_run_at, at(2026, 10, 31, 3, 0));
  assert.equal(store.schedules.update(s.id, { name: 'Renamed' }, t1).next_run_at, at(2026, 10, 31, 3, 0));
  assert.equal(store.schedules.update(s.id, { cron: '0 9 * * *' }, t1).next_run_at, at(2026, 10, 31, 9, 0));
  assert.throws(() => store.schedules.update(s.id, { cron: '0 25 * * *' }, t1), /out of range/);
  // A paused schedule's new cron is checked on save too, not only at resume (C9).
  store.schedules.update(s.id, { paused: true }, t1);
  assert.throws(() => store.schedules.update(s.id, { cron: '0 25 * * *' }, t1), /out of range/);
  assert.equal(store.schedules.update(s.id, { cron: '0 4 * * *' }, t1).next_run_at, null, 'a good one saves and stays paused');
  assert.equal(store.schedules.update(s.id, { paused: false, cron: '0 9 * * *' }, t1).next_run_at, at(2026, 10, 31, 9, 0));
  // Down for three days: due once, and the next run counts from the run.
  const late = at(2026, 11, 3, 10);
  assert.deepEqual(
    store.schedules.due(late).map((x) => x.id),
    [s.id],
  );
  assert.deepEqual(store.schedules.due(at(2026, 10, 31, 8, 59)), []);
  const minion = store.createTicket({ project_id: p, title: 'Renamed', permission_mode: 'bypassPermissions', created_by: 'Citadel' }).id;
  store.schedules.ran(s.id, { ticketId: minion }, late);
  let after = store.schedules.get(s.id)!;
  assert.deepEqual([after.last_run_at, after.last_ticket_id, after.next_run_at], [late, minion, at(2026, 11, 4, 9, 0)]);
  assert.deepEqual(store.schedules.due(late), []);
  // A slot that didn't start keeps the last run and says why.
  store.schedules.ran(s.id, { error: 'repo locked' }, at(2026, 11, 4, 9));
  after = store.schedules.get(s.id)!;
  assert.deepEqual([after.last_ticket_id, after.last_error, after.next_run_at], [minion, 'repo locked', at(2026, 11, 5, 9, 0)]);
  store.schedules.ran(s.id, { ticketId: minion }, at(2026, 11, 5, 9));
  assert.equal(store.schedules.get(s.id)!.last_error, null);
  assert.equal(store.schedules.remove(s.id), true);
  assert.deepEqual(store.schedules.list(p), []);
});

test("a run's brief names the schedule and ends with the brief", () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null).id;
  const s = store.schedules.create({ project_id: p, name: 'Nightly', cron: '0 3 * * *', brief: 'Is main healthy?', type: 'chore', created_by: 'Cara' });
  const text = runBrief(s, 'Oct 29, 2026, 3:00 AM', 'Last real run: never; since then 4 minions in this scheme.', null, 'ask');
  assert.match(text, /^Scheduled run of "Nightly" \(Every day at 03:00.*\nLast real run: never; since then 4 minions in this scheme\.\n/);
  assert.ok(text.endsWith('\n\nIs main healthy?'));
  assert.match(text, /one multi-select ask_question card, one option per handoff.*start no minions yourself.*message_coordinator, naming each handoff path/);
});

test("a run's brief and its old cards' lines follow the scheme's Small bugs setting (#2861)", () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null).id;
  const s = store.schedules.create({ project_id: p, name: 'Nightly', cron: '0 3 * * *', brief: 'b', type: 'chore', created_by: 'Cara' });
  assert.doesNotMatch(runBrief(s, 'now', 'w', null, 'ask'), /small low-risk|need: start/);
  assert.match(runBrief(s, 'now', 'w', null, 'ask'), /needs-you inbox\. If the run writes handoff files, end with one multi-select/i);
  const on = runBrief(s, 'now', 'w', null, 'start');
  // A bug sharing a file with a feature would start both, so it goes in a file of its own.
  for (const part of ['goes on no card', 'a handoff file of its own', 'need: start', 'other handoff files, end with one multi-select']) assert.ok(on.includes(part), part);
  const t = store.createTicket({ project_id: p, kind: 'ticket', title: 'Run', permission_mode: 'default', created_by: 'Citadel' });
  const card = store.addEvent(t.id, 'question', { questions: [{ question: 'Which?', options: [{ label: 'Fix' }] }] });
  assert.doesNotMatch(oldCardsBrief(store, [card], 9, 'ask')!, /small low-risk/);
  assert.match(oldCardsBrief(store, [card], 9, 'start')!, /gets no option/);
});

test("a run starts with its schedule's model and effort; a schedule from before #698 with none takes the model table's pick for its type", () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null).id;
  const base = { project_id: p, name: 'Upstream check', cron: '0 9 1 * *', brief: 'b', type: 'chore', created_by: 'Cara' };
  const plain = store.schedules.create(base);
  assert.deepEqual([plain.model, plain.effort], [null, null]);
  const cheap = store.schedules.create({ ...base, model: 'claude-sonnet-5-6', effort: 'medium' });
  assert.deepEqual(runMinion(cheap, { name: 'Cara', disabled_at: null }), { title: 'Upstream check', model: 'claude-sonnet-5-6', effort: 'medium', props: { type: 'chore', assigned: 'Cara' } });
  assert.deepEqual(runMinion(plain, undefined), { title: 'Upstream check', model: 'claude-sonnet-5-6', effort: 'medium', props: { type: 'chore' } });
  assert.deepEqual(
    [runMinion({ ...plain, type: 'other' }, undefined)].map((m) => [m.model, m.effort]),
    [['claude-opus-5-6', 'medium']],
    'no type to go by: the fallback',
  );
  // A change to one leaves the other; null goes back to the default.
  assert.deepEqual(
    [store.schedules.update(cheap.id, { effort: 'low' })].map((s) => [s.model, s.effort]),
    [['claude-sonnet-5-6', 'low']],
  );
  assert.deepEqual(
    [store.schedules.update(cheap.id, { model: null })].map((s) => [s.model, s.effort]),
    [[null, 'low']],
  );
});

test('a schedules table from before model and effort gets both columns, its rows keeping the defaults (#387)', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE projects (id INTEGER PRIMARY KEY); INSERT INTO projects (id) VALUES (1);');
  db.exec(SCHEDULES_SCHEMA.replace('  model TEXT,\n  effort TEXT,\n', '').replace(/  min_minions[^]*once INTEGER NOT NULL DEFAULT 0,\n/, ''));
  assert.ok(!(db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[]).some((c) => c.name === 'model'), 'the old shape has no model');
  db.prepare("INSERT INTO schedules (project_id, name, cron, brief, created_by, created_at) VALUES (1, 'Old', '@daily', 'b', 'Cara', 0)").run();
  const old = new Schedules(db).list(1)[0];
  assert.deepEqual([old.name, old.model, old.effort], ['Old', null, null]);
  // And the activity gate's and one-off's (#745), its rows always running, in their own scheme, every time.
  assert.deepEqual([old.min_minions, old.gate_scope, old.last_skip, old.once], [null, 'scheme', null, 0]);
  new Schedules(db); // a second start finds them there
});

test('a schedule with no category chosen gets one from its template or name; the backfill fills only empty ones, once (#1083)', () => {
  // Real names from the live schemes, and where each lands.
  const cases: [string, string | null, string][] = [
    ['Code health', 'code-health', 'Code'],
    ['Upstream skills check', 'upstream-check', 'Skills and docs'],
    ['App turns check', 'app-turns', 'Apps'],
    ['Monthly retro', 'monthly-retro', 'Process'],
    ['Test audit', null, 'Tests'],
    ['Heavy-slot history read-back', null, 'Read-backs'],
    ['Monthly model-usage review', null, 'Models and usage'],
    ['Anthropic guidance check', null, 'Models and usage'],
    ['Weekly contraption error review', null, 'Apps'],
    ['Monthly architecture check', null, 'Code'],
    ['Kit docs drift run', null, 'Skills and docs'],
    ['Quarterly skill stocktake', null, 'Skills and docs'],
    ['Monthly ideation from use', null, 'Ideas'],
    ['Weekly glyph review', null, 'Data and feedback'],
    ['Nightly records export', null, 'Data and feedback'],
    ['Daily pipeline check', null, 'Process'],
    ['Weekly land batching check', null, 'Process'],
    ['Housekeeping, all schemes', null, 'Process'],
    ['January refresh of the rules', null, ''],
  ];
  for (const [name, template, want] of cases) assert.equal(guessCategory({ name, template }), want, name);

  const store = new Store(':memory:');
  const p = store.createProject('One', null).id;
  const base = { project_id: p, cron: '@daily', brief: 'b', type: 'chore', created_by: 'Cara' };
  assert.equal(store.schedules.create({ ...base, name: 'Daily pipeline check' }).category, 'Process', 'a create with none chosen guesses');
  const chosen = store.schedules.create({ ...base, name: 'Daily pipeline check', category: 'Ops' });
  assert.equal(chosen.category, 'Ops', 'a chosen one is kept');
  assert.equal(store.schedules.update(chosen.id, { name: 'Test audit' }).category, 'Ops', 'a rename keeps it');
  // The backfill: rows from before the column, empty, get the guess; a cleared one that matches nothing stays empty.
  const bare = store.schedules.create({ ...base, name: 'Model policy review', category: '' });
  const odd = store.schedules.create({ ...base, name: 'January refresh', category: '' });
  store.schedules.categorize();
  assert.deepEqual([store.schedules.get(bare.id)!.category, store.schedules.get(odd.id)!.category, store.schedules.get(chosen.id)!.category], ['Models and usage', '', 'Ops']);
});

test("opening a database from before schema 82 fills its schedules' categories once; a later clear survives a restart (#1083)", () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sched-cat-')), 'c.db');
  let store = new Store(file);
  const p = store.createProject('One', null).id;
  const row = store.schedules.create({ project_id: p, cron: '@daily', brief: 'b', type: 'chore', created_by: 'Cara', name: 'Daily pipeline check', category: '' });
  store.setSetting('schema_version', 81);
  store.db.close();
  store = new Store(file);
  assert.equal(store.schedules.get(row.id)!.category, 'Process', 'the startup backfill guessed it');
  store.schedules.update(row.id, { category: '' });
  store.db.close();
  store = new Store(file);
  assert.equal(store.schedules.get(row.id)!.category, '', "a person's clear stays cleared after a restart");
  store.db.close();
});

test("a run's brief reads its start time in Pacific with the zone, whatever the server's clock", async () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null);
  const sent: string[] = [];
  const runs = new ScheduledRuns({
    store,
    newMinion: async (project, m, by) => {
      const t = store.createTicket({ project_id: project.id, title: m.title, permission_mode: 'bypassPermissions', created_by: by });
      return { id: t.id, number: t.number! };
    },
    runner: { emit: () => {}, send: (_id: number, _by: string, text: string) => sent.push(text), limitWait: () => null, netWait: () => null, killWait: () => null, failWait: () => null } as any,
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
  });
  const s = store.schedules.create({ project_id: p.id, name: 'Nightly', cron: '0 3 * * *', brief: 'Is main healthy?', type: 'chore', created_by: 'Cara' });
  await runs.run(s, Date.UTC(2026, 10, 20, 11, 0)); // 03:00 PST
  assert.match(sent[0], /Nov 20, 03:00 PST/);
  assert.doesNotMatch(sent[0], /goes on no card/);
  store.setProjectSettings(p.id, { small_bugs: 'start' });
  await runs.run(store.schedules.get(s.id)!, Date.UTC(2026, 10, 21, 11, 0));
  assert.match(sent[1], /goes on no card/, "the run reads its scheme's Small bugs setting");
});

// C3 (#1406): a server killed after a run made its minion and before the slot's "ran" mark left the slot due. The next
// server finds that minion and finishes its start (the ran mark, the brief), rather than starting a second one.
test('a slot whose minion was made before a kill finishes with that minion, not a second one (C3)', async () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null);
  const sent: { id: number; text: string }[] = [];
  let made = 0;
  const deps = {
    store,
    newMinion: async (project: Project, m: ReturnType<typeof runMinion>, by: string) => {
      made++;
      const t = store.createTicket({ project_id: project.id, title: m.title, permission_mode: 'bypassPermissions', created_by: by });
      return { id: t.id, number: t.number! };
    },
    runner: { emit: () => {}, send: (id: number, _by: string, text: string) => sent.push({ id, text }), limitWait: () => null, netWait: () => null, killWait: () => null, failWait: () => null } as any,
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
  };
  const now = Date.now();
  const s = store.schedules.create({ project_id: p.id, name: 'Nightly', cron: '* * * * *', brief: 'Is main healthy?', type: 'chore', created_by: 'Cara' }, now - 120_000);
  // An earlier run's minion, already marked: it never counts as this slot's.
  const before = store.createTicket({ project_id: p.id, title: 'Nightly', permission_mode: 'bypassPermissions', created_by: 'Citadel' });
  store.db.prepare('UPDATE tickets SET created_at = ?, status = ? WHERE id = ?').run(now - 600_000, 'closed', before.id);
  // The killed run's minion: made after the slot came due, never marked or briefed.
  const orphan = store.createTicket({ project_id: p.id, title: 'Nightly', permission_mode: 'bypassPermissions', created_by: 'Citadel' });
  await new ScheduledRuns(deps).run(store.schedules.get(s.id)!, now);
  assert.equal(made, 0, 'no second minion for the slot');
  assert.equal(store.schedules.get(s.id)!.last_ticket_id, orphan.id, "the slot's ran mark names the minion the killed run made");
  assert.ok(store.schedules.get(s.id)!.next_run_at! > now, 'the slot is handled');
  assert.deepEqual(
    sent.map((m) => m.id),
    [orphan.id],
    'its brief goes to that minion',
  );
  // The next slot starts its own minion as usual.
  await new ScheduledRuns(deps).run(store.schedules.get(s.id)!, store.schedules.get(s.id)!.next_run_at!);
  assert.equal(made, 1, 'the next slot makes a fresh minion');
  // A second schedule of the same name can't tell whose a minion is, so it adopts none.
  const twin = store.schedules.create({ project_id: p.id, name: 'Nightly', cron: '* * * * *', brief: 'Other.', type: 'chore', created_by: 'Cara' }, Date.now() - 120_000);
  store.createTicket({ project_id: p.id, title: 'Nightly', permission_mode: 'bypassPermissions', created_by: 'Citadel' });
  assert.equal(store.schedules.cutOff(store.schedules.get(twin.id)!, 'Citadel'), null, 'same-named schedules never adopt');
});

// #2351: a schedule names the machines and media tools its runs' minions get; a run picked up after a kill (C3) gets them too.
test("a run's minion starts with the schedule's machines and media tools, a run finished after a kill too (#2351)", async () => {
  const store = new Store(':memory:');
  const p = store.createProject('One', null);
  const deps = {
    store,
    newMinion: async (project: Project, m: ReturnType<typeof runMinion>, by: string) => {
      const t = store.createTicket({ project_id: project.id, title: m.title, permission_mode: 'bypassPermissions', created_by: by });
      return { id: t.id, number: t.number! };
    },
    runner: fake<ScheduledRunDeps['runner']>({ emit: () => fake<EventRow>({}), send: () => fake<ReturnType<ScheduledRunDeps['runner']['send']>>({}), limitWait: () => null, netWait: () => null, killWait: () => null, failWait: () => null }),
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
  };
  const now = Date.now();
  const s = store.schedules.create({ project_id: p.id, name: 'Art', cron: '* * * * *', brief: 'Draw.', type: 'art', created_by: 'Cara', machines: 'perigee-godot', media: 1 }, now - 120_000);
  await new ScheduledRuns(deps).run(store.schedules.get(s.id)!, now);
  const first = store.getTicket(store.schedules.get(s.id)!.last_ticket_id!)!;
  assert.deepEqual([first.machines, first.media], ['perigee-godot', 1]);
  const orphan = store.createTicket({ project_id: p.id, title: 'Art', permission_mode: 'bypassPermissions', created_by: 'Citadel' });
  const due = store.schedules.get(s.id)!.next_run_at!;
  store.db.prepare('UPDATE tickets SET created_at = ? WHERE id = ?').run(due + 1, orphan.id);
  await new ScheduledRuns(deps).run(store.schedules.get(s.id)!, due + 2);
  assert.equal(store.schedules.get(s.id)!.last_ticket_id, orphan.id);
  assert.deepEqual([store.getTicket(orphan.id)!.machines, store.getTicket(orphan.id)!.media], ['perigee-godot', 1]);
});

test("a run starts unpinned; the old self-pins come off once, a person's pin stays (#2845)", async () => {
  const store = new Store(':memory:');
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const p = store.createProject('Owned', null, cara.id);
  const make = (title: string, created_by = 'Citadel') => store.createTicket({ project_id: p.id, title, permission_mode: 'default', created_by });
  const deps = {
    store,
    newMinion: async (_: Project, m: ReturnType<typeof runMinion>) => {
      const t = make(m.title);
      return { id: t.id, number: t.number! };
    },
    runner: fake<ScheduledRunDeps['runner']>({ emit: () => fake<EventRow>({}), send: () => fake<ReturnType<ScheduledRunDeps['runner']['send']>>({}), limitWait: () => null, netWait: () => null, killWait: () => null, failWait: () => null }),
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
  };
  const now = Date.now();
  const s = store.schedules.create({ project_id: p.id, name: 'Audit', cron: '* * * * *', brief: 'Look.', type: 'chore', created_by: 'Cara' }, now - 120_000);
  await new ScheduledRuns(deps).run(store.schedules.get(s.id)!, now);
  const run = store.schedules.get(s.id)!.last_ticket_id!;
  assert.deepEqual(store.pinnedTickets('Cara', p.id), []);

  // What #384 left: a pin made with the minion, of a kept schedule's run and of a removed one's (only its note names it).
  const gone = make('Removed audit');
  store.addEvent(gone.id, 'note', { text: 'Started by the schedule "Old" (Every day at 03:00).' });
  const later = make('Pinned again by hand');
  store.addEvent(later.id, 'note', { text: 'Started by the schedule "Old" (Every day at 03:00).' });
  const mine = make('Not a run', 'Cara');
  for (const id of [run, gone.id, later.id, mine.id]) store.setTicketPinned('Cara', id, true);
  store.createUser({ name: 'Josh', login: 'josh' });
  store.setTicketPinned('Josh', run, true); // a member's own, however quick
  store.db.prepare('UPDATE ticket_pins SET pinned_at = pinned_at + 3600000 WHERE ticket_id = ?').run(later.id);
  store.schedules.unpinRuns();
  assert.deepEqual(store.pinnedTickets('Cara', p.id).sort(), [later.id, mine.id].sort());
  assert.deepEqual(store.pinnedTickets('Josh', p.id), [run]);
  assert.deepEqual(
    store
      .getSetting<{ ticket_id: number }[]>('pins_before_2845')!
      .map((r) => r.ticket_id)
      .sort(),
    [run, gone.id].sort(),
  );
});

test("whether a schedule's run made a minion is answered without reading a person's minion's notes (#3075)", () => {
  const store = new Store(':memory:');
  const project = store.createProject('P', null);
  const made = (by: string) => store.createTicket({ project_id: project.id, title: 't', permission_mode: 'default', created_by: by }).id;
  const [hers, run, other] = [made('ada'), made('Citadel'), made('Citadel')];
  // A note no JSON reader gets past: reading it throws.
  store.db.prepare("INSERT INTO events (ticket_id, kind, data, created_at) VALUES (?, 'note', 'unread', 1)").run(hers);
  store.addEvent(run, 'note', { text: 'Started by the schedule "Nightly" (daily).' });
  store.addEvent(other, 'note', { text: 'Hello' });
  assert.deepEqual(
    [hers, run, other].map((id) => store.schedules.isRun(id)),
    [false, true, false],
  );
});
