// Three lines after every ship (#1119): a minion's lines queue per scheme on a clean ship, with no extra turn; the
// scheme's first real lines add its weekly Ship lessons schedule, which skips free when there is nothing to group.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { LATER_STALE_MS } from '../src/ideas.ts';
import { ScheduledRuns, SKILL_LOOK_MINIONS, SKILL_LOOK_MS } from '../src/schedules.ts';
import { isFiller, parseLearned, queueLesson } from '../src/ship-lessons.ts';
import { shipUnfixed, unfixedOf } from '../src/ship-unfixed.ts';
import { addReview, agentToken, bootServer, until } from './helpers.ts';
import { git } from './git.ts';
import { agentEnv, mcpAgent } from './mcp-agent.ts';
import { json } from './typed.ts';

const root = mkdtempSync(join(tmpdir(), 'ship-lessons-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const newStore = () => new Store(join(root, `db-${++n}.sqlite`));
const lessonsCheck = (store: Store, project: number) => store.schedules.list(project).filter((s) => s.template === 'ship-lessons');

test('parseLearned keeps three tidy lines, reads "nothing" as an answer, and cuts rather than refuses', () => {
  assert.equal(parseLearned(undefined), null);
  assert.equal(parseLearned(42), null);
  assert.equal(parseLearned('Nothing.'), '');
  assert.equal(parseLearned('  none '), '');
  assert.equal(parseLearned('\n\n'), '');
  assert.equal(parseLearned('- land.sh needs main checked out\n\n* tests read $TMPDIR'), 'land.sh needs main checked out\ntests read $TMPDIR');
  assert.equal(parseLearned('a\nb\nc\nd')!.split('\n').length, 3, 'a fourth line is dropped');
  const long = parseLearned('x'.repeat(400))!;
  assert.equal(long.length, 300);
  assert.ok(long.endsWith('…'));
});

test('the queue is per scheme: open lines list newest first, nothing-rows only count, and taken lines stop coming back', () => {
  const store = newStore();
  const peek = store.createProject('Peek Auras', null);
  const other = store.createProject('Mandate', null);
  const t = (project: number, number: number) => ({ id: 100 + number, project_id: project, number });
  const t0 = Date.now();
  store.lessons.add({ ...t(peek.id, 1), ticket_id: 101, lines: 'the shaders build only on Windows', files: ['src/fx.rs'], source: 'land' }, t0 - 3000);
  store.lessons.add({ ...t(peek.id, 2), ticket_id: 102, lines: '', files: [], source: 'land' }, t0 - 2000);
  store.lessons.add({ ...t(peek.id, 3), ticket_id: 103, lines: 'fx needs a Windows build\nCI caches the SDK', files: ['src/fx.rs', 'ci.yml'], source: 'land' }, t0 - 1000);
  store.lessons.add({ ...t(other.id, 4), ticket_id: 104, lines: 'mandate line', files: [], source: 'land' }, t0);

  const open = store.lessons.list(peek.id);
  assert.deepEqual(
    open.map((l) => l.number),
    [3, 1],
    'newest first, the nothing-row left out, the other scheme left out',
  );
  assert.deepEqual(open[0].files, ['src/fx.rs', 'ci.yml']);
  assert.deepEqual(store.lessons.stats(peek.id, t0 - 60_000), { ships: 3, withLines: 2 });

  assert.deepEqual(store.lessons.take(peek.id, [open[0].id, open[1].id, store.lessons.list(other.id)[0].id], 'proposed: docs/build.md'), [open[0].id, open[1].id], "another scheme's id is skipped");
  assert.deepEqual(store.lessons.list(peek.id), []);
  assert.equal(store.lessons.list(peek.id, { taken: true })[0].taken_note, 'proposed: docs/build.md');
  assert.deepEqual(store.lessons.take(peek.id, [open[0].id], 'again'), [], 'taken once');
  assert.equal(store.lessons.list(other.id).length, 1);
});

test('more than one read of lessons pages back with before, saying how many are left (#3233)', () => {
  const store = newStore();
  const [a, b] = [store.createProject('Peek Auras', null), store.createProject('Mandate', null)];
  const t0 = Date.now();
  // Two a millisecond, so a page's edge falls inside a tie.
  const ids = Array.from({ length: 7 }, (_, i) => store.lessons.add({ project_id: a.id, ticket_id: null, number: i, lines: `line ${i}`, files: [], source: 'land' }, t0 - 100 + Math.floor(i / 2)).id).reverse();
  const other = store.lessons.add({ project_id: b.id, ticket_id: null, number: 9, lines: 'mandate', files: [], source: 'land' }, t0).id;
  const seen: number[] = [];
  for (let before: number | undefined; ; before = seen.at(-1)) {
    const page = store.lessons.list(a.id, { before, limit: 3 });
    assert.equal(store.lessons.count(a.id, { before }), 7 - seen.length);
    if (!page.length) break;
    seen.push(...page.map((l) => l.id));
  }
  assert.deepEqual(seen, ids, 'every row once, newest first');
  assert.deepEqual(store.lessons.list(a.id, { before: other }), [], "another scheme's id is no place to start");
  store.lessons.take(a.id, [ids[6]], 'dropped');
  assert.deepEqual([store.lessons.count(a.id), store.lessons.count(a.id, { taken: true })], [6, 7]);
});

test("log_learned's second call replaces its first within a few hours; a land always adds its own row", () => {
  const store = newStore();
  const p = store.createProject('Delve', null);
  const t = { id: 5, project_id: p.id, number: 5 };
  queueLesson(store, '/data', t, 'first try', [], 'tool');
  queueLesson(store, '/data', t, 'corrected', [], 'tool');
  assert.deepEqual(
    store.lessons.list(p.id).map((l) => l.lines),
    ['corrected'],
  );
  queueLesson(store, '/data', t, 'second piece', [], 'land');
  queueLesson(store, '/data', t, 'third piece', [], 'land');
  assert.equal(store.lessons.list(p.id).length, 3);
});

test('a scheme gets its weekly Ship lessons schedule on its first real lines, once; "nothing" adds none', () => {
  const store = newStore();
  const p = store.createProject('Theory of Crafting', null);
  const q = store.createProject('Plain', null);
  queueLesson(store, '/data', { id: 1, project_id: p.id, number: 1 }, '', [], 'land');
  assert.equal(lessonsCheck(store, p.id).length, 0, 'a nothing-ship adds no schedule');
  queueLesson(store, '/data', { id: 2, project_id: p.id, number: 2 }, 'vitest needs --pool=forks here', [], 'land');
  const [s] = lessonsCheck(store, p.id);
  assert.ok(s, 'added on the first real lines');
  assert.equal(s.model, null, "it follows the template's model (#2821)");
  assert.equal(s.category, 'Process');
  assert.match(s.brief, /Theory of Crafting's ship lessons/);
  assert.equal(lessonsCheck(store, q.id).length, 0, 'another scheme gets none until it ships lines');
  store.schedules.remove(s.id);
  queueLesson(store, '/data', { id: 3, project_id: p.id, number: 3 }, 'another', [], 'land');
  assert.equal(lessonsCheck(store, p.id).length, 0, 'a deleted one stays deleted');
});

test('the weekly run skips free with fewer than two open lines or none new since the last run, and runs otherwise', async () => {
  const store = newStore();
  const p = store.createProject('Genesis Tree', null);
  const made: number[] = [];
  const runs = new ScheduledRuns({
    store,
    newMinion: async (project, m, by) => {
      const t = store.createTicket({ project_id: project.id, title: m.title, permission_mode: 'bypassPermissions', created_by: by });
      made.push(t.id);
      return { id: t.id, number: t.number! };
    },
    runner: { emit: () => {}, send: () => {}, limitWait: () => null, netWait: () => null, killWait: () => null, failWait: () => null } as any,
    broadcast: () => {},
    by: 'Citadel',
    dataDir: '/data',
  });
  queueLesson(store, '/data', { id: 1, project_id: p.id, number: 1 }, 'one line', [], 'land');
  const [s] = lessonsCheck(store, p.id);
  const due = () => (store as any).db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(Date.now() - 1, s.id);
  due();
  await runs.runDue();
  assert.deepEqual(made, []);
  assert.match(store.schedules.get(s.id)!.last_skip!, /1 open ship lesson, too few to repeat/);

  queueLesson(store, '/data', { id: 2, project_id: p.id, number: 2 }, 'two lines', [], 'land');
  due();
  await runs.runDue();
  assert.equal(made.length, 1, 'two open lines, one new: it runs');
  assert.match(store.getTicket(made[0])!.title, /Ship lessons/);

  store.updateTicket(made[0], { status: 'closed' });
  due();
  await runs.runDue();
  assert.equal(made.length, 1, 'nothing new since that run');
  assert.match(store.schedules.get(s.id)!.last_skip!, /no new ship lessons since/);

  // #2926: a ship that left a fault since that run is work for it on its own; one that left nothing isn't.
  const ship = store.createTicket({ project_id: p.id, title: 'Ships', permission_mode: 'default', created_by: 'Cara' });
  store.addEvent(ship.id, 'note', { text: 'Shipped abc "#1: x": X. Risk low: Text. Not fixed: nothing. Live now.' });
  due();
  await runs.runDue();
  assert.equal(made.length, 1);
  store.addEvent(ship.id, 'note', { text: 'Shipped abd "#1: y": Y. Risk low: Text. Not fixed: a double add. Live now.' });
  due();
  await runs.runDue();
  assert.equal(made.length, 2);

  // #3180: it also looks for a missing skill, so enough minions at work since that run start it, however old they are
  // and with nothing shipped; Citadel's own runs don't count.
  store.updateTicket(made[1], { status: 'closed' });
  const db = store.db;
  db.prepare('UPDATE schedules SET last_run_at = last_run_at + 1 WHERE id = ?').run(s.id); // a note of the run's own millisecond counts for the next run too
  const works = (by: string) => {
    const t = store.createTicket({ project_id: p.id, title: 'Works', permission_mode: 'default', created_by: by });
    db.prepare('UPDATE tickets SET created_at = 1 WHERE id = ?').run(t.id);
    db.prepare('INSERT INTO turns (ticket_id, ended_at, cost_usd, session_cost_usd) VALUES (?, ?, 0, 0)').run(t.id, Date.now() + 1000);
  };
  for (let i = 1; i < SKILL_LOOK_MINIONS; i++) works('Cara');
  works('Citadel');
  due();
  await runs.runDue();
  assert.equal(made.length, 2, 'one minion short');
  works('Cara');
  due();
  await runs.runDue();
  assert.equal(made.length, 3, 'enough minions at work');

  // One minion is enough once the last run is four weeks old.
  store.updateTicket(made[2], { status: 'closed' });
  db.prepare('UPDATE turns SET ended_at = 1').run();
  works('Cara');
  due();
  await runs.runDue();
  assert.equal(made.length, 3, 'one minion in a week is too few');
  // The lessons and the fault are older than the moved-back run, so only the minion can start it.
  db.prepare('UPDATE ship_lessons SET at = 1').run();
  db.prepare('UPDATE events SET created_at = 1 WHERE ticket_id = ?').run(ship.id);
  db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(Date.now() - SKILL_LOOK_MS - 1000, s.id);
  due();
  await runs.runDue();
  assert.equal(made.length, 4, 'one minion in four weeks');

  // A skill offer put off over two weeks ago starts it in a quiet week.
  store.updateTicket(made[3], { status: 'closed' });
  db.prepare('UPDATE turns SET ended_at = 1').run();
  due();
  await runs.runDue();
  assert.equal(made.length, 4, 'quiet');
  const offer = store.ideas.upsert(p.id, '', 'handoffs/skill-film.md', { handoff: 'handoffs/skill-film.md', title: 'Film' });
  await store.ideas.edit(offer.id, '#9', { status: 'later' }, Date.now() - LATER_STALE_MS - 1000);
  due();
  await runs.runDue();
  assert.equal(made.length, 5, 'the offer is due');
});

// #2926. The wordings are from real ship notes.
test('unfixedOf reads the faults a ship left out of its note, and nothing where it left none', () => {
  const of = (reason: string, tail = ' Live now.') => unfixedOf(`Shipped 2cae690f "#1: a. Risk b": Does a thing. Risk medium: ${reason}.${tail}`);
  assert.equal(of('Server logic. Not fixed: a restart resets the count, as on main; Stop twice adds a note'), 'Not fixed: a restart resets the count, as on main; Stop twice adds a note');
  assert.equal(of('Text. Left: 3 empty-box nits', ' Shipped. Deployed peek-auras at 6998, healthy.'), 'Left: 3 empty-box nits');
  assert.equal(of('Text. Not fixed (older): a late save. It loses a time', ' Go: Cara, 3:05 PM PST. Waiting for the restart.'), 'Not fixed (older): a late save. It loses a time');
  assert.equal(of('Test only. The setup flake (cause unknown) left unfixed'), 'The setup flake (cause unknown) left unfixed');
  assert.equal(of('Not fixed: nothing. Left: a phone offline for two days'), 'Left: a phone offline for two days');
  assert.equal(of('Text. A', ' The ship script formatted 2 of its files in a commit of its own (ab). Live now.'), null);
  // Faults that hold a "nothing" or a "no" of their own (the first is a real one), beside ones that say there were none.
  for (const fault of ['Not fixed: nothing in bootServer stops a test reaching GitHub', 'Not fixed: none of the four other callers check it', 'Not fixed: nothing, but old rows stay wrong', 'Left out: a slow first load', 'A late save with no sound is not fixed', 'No schema change - Not fixed: a restart loses edits'])
    assert.ok(of(`Text. ${fault}`)?.endsWith(fault.replace(/^No schema change - /, '')), fault);
  for (const none of [
    'Text. Not fixed: nothing (review was clean)',
    'Text. No findings left unfixed',
    'Text. No must-fix findings left unfixed',
    'Text. Not fixed: n/a',
    'Left-hand rail spacing only',
    'Left column moves 4px',
    'Text. Not fixed: nothing',
    'Text; nothing left unfixed',
    'Points fixed, none left unfixed',
    'Moves the left edge',
  ])
    assert.equal(of(none), null, none);
  assert.equal(unfixedOf('Ready. Not fixed: a thing'), null, 'only a ship note counts');
});

test('the unfixed list is per scheme, newest first, with the minion and date; a marked ship stops coming back', async () => {
  const store = newStore();
  const [a, b] = ['A', 'B'].map((n) => store.createProject(n, null));
  const mk = (project_id: number) => store.createTicket({ project_id, title: 't', permission_mode: 'default', created_by: 'Cara' });
  const [one, two, other] = [mk(a.id), mk(a.id), mk(b.id)];
  const note = (id: number, left: string, verb = 'Shipped x') => store.addEvent(id, 'note', { text: `${verb} "#1": S. Risk low: R. Not fixed: ${left}. Live now.` });
  note(one.id, 'first');
  note(two.id, 'second', 'Merged into build/7');
  note(two.id, 'nothing');
  note(other.id, 'theirs');
  const chat = store.addEvent(one.id, 'note', { text: 'Not fixed: only said in chat' });
  const { total, lessons } = await shipUnfixed(store, a.id);
  assert.equal(total, 2);
  assert.deepEqual(
    lessons.map((l) => [l.number, l.lines]),
    [
      [two.number, 'Not fixed: second'],
      [one.number, 'Not fixed: first'],
    ],
  );
  assert.ok(Math.abs(lessons[0].at - Date.now()) < 60_000);
  const [theirs] = (await shipUnfixed(store, b.id)).lessons;
  assert.deepEqual(store.takeUnfixed(a.id, [lessons[0].id, theirs.id, chat.id], 'owner: #9'), [lessons[0].id], "not another scheme's, nor a note that is no ship");
  assert.deepEqual(store.takeUnfixed(a.id, [lessons[0].id], 'no: again'), [], 'marked once');
  assert.equal((await shipUnfixed(store, a.id)).total, 1);
  assert.equal((await shipUnfixed(store, a.id, { taken: true })).lessons[0].taken_note, 'owner: #9');
  assert.equal((await shipUnfixed(store, b.id)).total, 1);
});

// The Done when: a ship adds its lines to the queue with no extra turn. A real server, a scheme other than Citadel,
// a branch that touched a file, and a land.sh that reports a live land.
test('a handed-off land queues its lines with the files the branch touched; a failed one queues nothing; log_learned and the queue routes work', async () => {
  const srv = await bootServer();
  try {
    const store = new Store(join(srv.data, 'coordinator.db'));
    const fresh = (await srv.call('/api/projects', { name: 'Fresh' })).data as { id: number };
    assert.equal(lessonsCheck(store, fresh.id).length, 1, 'a new scheme has the weekly run before it ships anything (#3180)');
    const project = store.createProject('Peek Auras', null);
    const mk = (title: string) => store.createTicket({ project_id: project.id, title, permission_mode: 'default', created_by: 'Cara' });
    const cwd = join(srv.root, 'wt');
    mkdirSync(join(cwd, 'tools'), { recursive: true });
    const landSh = (out: string, code: number) => `if [ "$1" = --check ]; then exit 0; fi\nprintf '%b' ${JSON.stringify(out)}\nexit ${code}\n`;
    writeFileSync(join(cwd, 'tools', 'land.sh'), landSh('land: tests failed\n', 1));
    git(cwd, 'init', '-q', '-b', 'main');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'init');
    git(cwd, 'checkout', '-qb', 'ticket/1-x');
    writeFileSync(join(cwd, 'fx.rs'), 'fn main() {}\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'fx');

    const failed = mk('Fails');
    store.setTicketDir(failed.id, cwd, null);
    addReview(store, failed.id);
    const call = (id: number, path: string, body?: object) => fetch(`${srv.base}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${agentToken(srv.data, id)}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const body = { summary: 'Fx', risk: 'low', risk_reason: 'r. Not fixed: fx flickers on resize', learned: 'fx builds only on Windows\nthe shader cache lives in target/fx' };
    assert.equal((await call(failed.id, `/api/tickets/${failed.id}/land/handoff`, body)).status, 202);
    await until('the failed land is reported', () => store.getTicket(failed.id)!.state === null, 20_000);
    assert.equal(store.lessons.stats(project.id, 0).ships, 0, 'a failed land queues nothing');

    writeFileSync(join(cwd, 'tools', 'land.sh'), landSh('land: main is now at abc1234 "#2: fx"\ndeploy: live now: the server reloaded the front end (v2); open tabs reload when idle. No restart.\n', 0));
    git(cwd, 'commit', '-qam', 'land ok');
    const minion = mk('Ships');
    store.setTicketDir(minion.id, cwd, null);
    addReview(store, minion.id);
    assert.equal((await call(minion.id, `/api/tickets/${minion.id}/land/handoff`, { ...body, words: 'Shaders no longer flicker.', words_page: 'Home' })).status, 202);
    await until('the clean land is reported', () => store.getTicket(minion.id)!.status === 'closed', 20_000);
    const [row] = store.lessons.list(project.id);
    const words = (id: number) => store.shipWords.of(id).map((r) => [r.words, r.page, r.source, r.finished_at !== null]);
    assert.deepEqual(words(minion.id), [['Shaders no longer flicker.', 'Home', 'ship', true]]);
    assert.equal(row.lines, 'fx builds only on Windows\nthe shader cache lives in target/fx');
    assert.equal(row.number, store.getTicket(minion.id)!.number);
    assert.deepEqual(row.files.sort(), ['fx.rs', 'tools/land.sh']);
    assert.equal(lessonsCheck(store, project.id).length, 1, 'its first lines added the weekly pass');

    // #2926: a scheme whose ships only ever say "nothing" still gets the weekly pass once one leaves a fault.
    const quiet = store.createProject('Quiet', null);
    const q = store.createTicket({ project_id: quiet.id, title: 'Ships quietly', permission_mode: 'default', created_by: 'Cara' });
    store.setTicketDir(q.id, cwd, null);
    addReview(store, q.id);
    assert.equal((await call(q.id, `/api/tickets/${q.id}/land/handoff`, { ...body, learned: 'nothing' })).status, 202);
    await until("the quiet scheme's land is reported", () => store.getTicket(q.id)!.status === 'closed');
    assert.equal(lessonsCheck(store, quiet.id).length, 1);
    assert.deepEqual(words(q.id), [['', '', 'ship', true]], 'a ship with no words is not refused, and still leaves its row');

    // A ship whose push to origin failed is handed off again: one ship, one row, its first words kept.
    const plain = { ...body, learned: 'nothing', risk_reason: 'r. Not fixed: nothing' };
    const push = mk('Push fails once');
    store.setTicketDir(push.id, cwd, null);
    addReview(store, push.id);
    writeFileSync(join(cwd, 'tools', 'land.sh'), landSh('land: main moved, but the push to origin failed: timed out\n', 1));
    git(cwd, 'commit', '-qam', 'push fails');
    assert.equal((await call(push.id, `/api/tickets/${push.id}/land/handoff`, { ...plain, words: 'Maps load faster.' })).status, 202);
    await until('the failed push is reported', () => /push to origin failed/.test(store.getTicket(push.id)!.note ?? ''));
    assert.deepEqual(words(push.id), [['Maps load faster.', '', 'ship', false]]);
    writeFileSync(join(cwd, 'tools', 'land.sh'), landSh('land: main is now at abc1235 "#4: fx"\ndeploy: live now: the server reloaded the front end (v2); open tabs reload when idle. No restart.\n', 0));
    git(cwd, 'commit', '-qam', 'push ok');
    addReview(store, push.id);
    const again = await json<{ words: string }>(await call(push.id, `/api/tickets/${push.id}/land/handoff`, { ...plain, words: 'nothing' }));
    assert.match(again.words, /you gave before.*Maps load faster/);
    await until('the second push is reported', () => store.getTicket(push.id)!.status === 'closed');
    assert.deepEqual(words(push.id), [['Maps load faster.', '', 'ship', true]]);

    // The land tool's own run: its row finishes once the minion reads that it ended well.
    const tool = mk('Land tool');
    store.setTicketDir(tool.id, cwd, null);
    addReview(store, tool.id);
    assert.match((await json<{ words: string }>(await call(tool.id, `/api/tickets/${tool.id}/land`, { words: 'Tabs keep their place.' }))).words, /Tabs keep/);
    await until('the land tool ends', async () => (await json<{ code: number | null }>(await call(tool.id, `/api/tickets/${tool.id}/land`))).code === 0);
    assert.deepEqual(words(tool.id), [['Tabs keep their place.', '', 'ship', true]]);

    // tools/deploy.sh's report of a deployment that failed leaves its record.
    const report = { ok: false, text: 'Deploy of abc1234 failed: no health. Rolled back to last-good 9999999, which is up and healthy.' };
    assert.equal((await call(tool.id, `/api/tickets/${tool.id}/deploy`, report)).status, 201);
    assert.deepEqual(
      store.shipWords.failures(project.id).map((f) => [f.head, f.tickets, f.back]),
      [['abc1234', [tool.id], true]],
    );

    // A pull-request ship logs its lines with log_learned instead.
    const pr = mk('PR ship');
    store.setTicketDir(pr.id, cwd, null);
    addReview(store, pr.id);
    const logged = await json<{ lines: string; words: string }>(await call(pr.id, `/api/tickets/${pr.id}/learned`, { learned: 'Nothing', words: 'Search finds old chats.' }));
    assert.match(logged.words, /Search finds old chats/);
    assert.deepEqual(words(pr.id), [['Search finds old chats.', '', 'pr', false]]);
    assert.equal(logged.lines, '');
    assert.match((await json<{ words: string }>(await call(pr.id, `/api/tickets/${pr.id}/learned`, { learned: 'Nothing' }))).words, /you gave before/, 'logging again without words keeps them');
    assert.equal(words(pr.id)[0][0], 'Search finds old chats.');
    assert.equal((await call(pr.id, `/api/tickets/${pr.id}/learned`, {})).status, 400);

    const read = await json<{ week: object; lessons: { id: number }[] }>(await call(pr.id, `/api/projects/${project.id}/ship-lessons`));
    assert.deepEqual(read.week, { ships: 4, withLines: 1 });
    assert.equal(read.lessons.length, 1);
    const took = await json<{ taken: number[] }>(await call(pr.id, `/api/projects/${project.id}/ship-lessons/take`, { ids: [read.lessons[0].id], note: 'proposed: docs/build.md' }));
    assert.deepEqual(took.taken, [read.lessons[0].id]);
    assert.equal((await call(pr.id, `/api/projects/${project.id}/ship-lessons/take`, { ids: [], note: 'x' })).status, 400);

    // #2926: the fault that ship named is on the scheme's unfixed list, and marking it goes through the same route.
    const left = async () => json<{ total: number; lessons: { id: number; number: number; lines: string }[] }>(await call(pr.id, `/api/projects/${project.id}/ship-lessons?unfixed=1`));
    const { lessons: faults } = await left();
    assert.deepEqual(
      faults.map((f) => [f.number, f.lines]),
      [[row.number, 'Not fixed: fx flickers on resize']],
    );
    const agent = mcpAgent(agentEnv(srv.base, agentToken(srv.data, pr.id), pr));
    try {
      const tool = async (args: object) => (await agent.call('tools/call', { name: 'ship_lessons', arguments: args })).content[0].text;
      assert.match(await tool({ unfixed: true }), new RegExp(`no owner or no yet: 1\\.\\nship ${faults[0].id} · #${row.number} · .+\\n  - Not fixed: fx flickers on resize$`));
      assert.match(await tool({ unfixed: true, take: [faults[0].id], note: 'no: cosmetic' }), /^Marked 1 taken/);
      assert.match(await tool({ unfixed: true, taken: true }), /taken: no: cosmetic/);
      // 201 open lines: the first read says one is left, and before reads it (#3233).
      for (let i = 0; i < 201; i++) store.lessons.add({ project_id: project.id, ticket_id: null, number: 900, lines: `page line ${i}.`, files: [], source: 'land' });
      const first = await tool({});
      const next = Number(/^.* NOT ALL: 1 older open ones are not below; read on with before: (\d+) and the same days and taken\.\n/.exec(first)![1]);
      assert.doesNotMatch(first, /page line 0\./);
      const rest = await tool({ before: next });
      assert.match(rest, /page line 0\./);
      assert.doesNotMatch(rest, /NOT ALL|page line 1\./);
      // An id the scheme doesn't have must not read as the end of the list.
      for (const before of ['999999', 'abc']) assert.equal((await call(pr.id, `/api/projects/${project.id}/ship-lessons?before=${before}`)).status, 400);
    } finally {
      agent.close();
    }
    assert.equal((await left()).total, 0);
  } finally {
    await srv.stop();
  }
});

// #1490: three minions writing the same lesson reach the scheme's Taskmaster once, with a draft handoff.
test('3 similar lessons from 3 minions alert once; 3 from one minion do not; growth by 3 re-alerts; taking closes them out', () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const store = newStore();
  const p = store.createProject('Repeats', null);
  const sent: string[] = [];
  const say = (number: number, lines: string) => queueLesson(store, dataDir, { id: 200 + number, project_id: p.id, number }, lines, [], 'land', (t) => sent.push(t));
  const wall = 'land.sh refuses when the CI queue holds a stale lock file';
  say(1, wall);
  say(1, `${wall} again`);
  say(1, `${wall} once more`);
  assert.equal(sent.length, 0, 'three lessons from one minion are one voice');
  say(2, 'the land.sh refusal: a stale lock file in the CI queue');
  assert.equal(sent.length, 0, 'two minions are not yet three');
  say(3, 'CI queue stale lock file made land.sh refuse');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /#1, #2, #3/);
  assert.match(sent[0], /handoffs\/ship-lessons-repeat-.*\.md/);
  say(4, 'unrelated: the shaders build only on Windows');
  say(4, 'the screenshot tool needs a display');
  assert.equal(sent.length, 1, 'no repeat alert');
  say(4, 'land.sh stale lock file in the CI queue again');
  say(5, 'land.sh stale lock file in the CI queue');
  assert.equal(sent.length, 1, 'a group already alerted waits for 3 more minions');
  say(6, 'land.sh stale lock file in the CI queue');
  assert.equal(sent.length, 2, 'five minions plus one more is 3 more than the 3 alerted');
  const ids = store.lessons
    .list(p.id)
    .filter((l) => /lock/.test(l.lines))
    .map((l) => l.id);
  store.lessons.take(p.id, ids, 'proposed');
  say(7, 'land.sh stale lock file in the CI queue');
  say(8, 'land.sh stale lock file in the CI queue');
  assert.equal(sent.length, 2, 'taken lessons no longer count');
});

// #1490 follow-up: the first live alert was 11 minions "agreeing" on filler, and two real lessons rode along on a trailing filler line.
test('filler lines ("nothing new", ["nothing"], n/a) never form a group, and a filler line cannot pull a real lesson in', () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const store = newStore();
  const p = store.createProject('Filler', null);
  const sent: string[] = [];
  const say = (number: number, lines: string) => queueLesson(store, dataDir, { id: 300 + number, project_id: p.id, number }, lines, [], 'land', (t) => sent.push(t));
  ['nothing new', '["nothing"]', 'nothing else', 'nothing fought me', 'None.', 'n/a', 'nothing new\nnothing else', '- Nothing.\n["nothing"]', 'nothing fought me', 'nothing else', 'nothing new'].forEach((l, i) => say(10 + i, l));
  assert.equal(sent.length, 0, '11 filler rows alert nothing');
  say(1343, 'the preview server needs DATA_DIR set before importing server.ts\nnothing new');
  say(1208, 'ui-shot waits for a selector that the dev seed never renders\nnothing else');
  assert.equal(sent.length, 0, 'two real, different lessons are not one group through their filler line');
});

// #3168: four minions "agreed" that their brief was right, and the alert woke a Taskmaster over it.
test('a line that only says the brief was right is filler; one that goes on to a real lesson still counts', () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const store = newStore();
  const p = store.createProject('Praise', null);
  const sent: string[] = [];
  const say = (number: number, lines: string) => queueLesson(store, dataDir, { id: 400 + number, project_id: p.id, number }, lines, [], 'land', (t) => sent.push(t));
  const praise = [
    "The brief's cause and suggested fix were both right.",
    "Nothing: the handoff's cause and fix were right.",
    "nothing: the handoff's cause and fix were right as written",
    'The brief was right: cause and both edges held on current main.',
    'Nothing — the brief was right.',
    'Nothing - the brief was right.',
  ];
  praise.forEach((l, i) => say(10 + i, l));
  assert.deepEqual(sent, [], 'praise lines alert nothing');
  for (const l of praise) assert.equal(isFiller(l), true, l);
  for (const l of [
    "Handoff's two fixes-in-one were right. Brief didn't say: a scratch folder that is a repo's parent would have had `repo` removed once it became recursive",
    'Brief was right (root confirmed with unshare -r). Same trick was in 4 more spots than named.',
    'The preview server needs DATA_DIR set first. Otherwise nothing: both handoffs had the cause right.',
    "The brief's cause was right, the fix was not.",
    'Nothing the brief suggested was right.',
    "The brief's cause was wrong.",
  ])
    assert.equal(isFiller(l), false, l);
  say(20, 'Brief was right. The CI queue holds a stale lock file');
  say(21, 'Brief was right. A stale lock file in the CI queue');
  say(22, 'Brief was right. CI queue: stale lock file again');
  assert.equal(sent.length, 1, 'real lessons behind the praise still alert');
  assert.match(sent[0], /#20, #21, #22/);
});
