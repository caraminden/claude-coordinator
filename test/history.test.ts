import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { eventsAfter, historyPage, mergedAfter, mergedPage, TURN_EVENTS, TURN_SHOWN } from '../src/history.ts';
import { applyEvent, createProgress, progressLine } from '../public/progress.js';
import { bootServer, stopTurns } from './helpers.ts';

/** The parts of a plan task these tests read. */
type Task = { subject: string; status: string };

const root = mkdtempSync(join(tmpdir(), 'history-'));
after(async () => {
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});

function setup(name: string) {
  const store = new Store(join(root, `${name}.db`));
  const p = store.createProject(`P-${name}`, null);
  const t = store.createTicket({ project_id: p.id, title: 'x', permission_mode: 'default', created_by: 'Cara' });
  return { store, t };
}

let tool = 0;
/** One turn: the person's message, init, `work` tool calls with their results, a reply and the result. Returns its event ids. */
function turn(store: Store, ticketId: number, work: number, extra: object[] = []) {
  const ids = [store.addEvent(ticketId, 'user_message', { author: 'Cara', text: 'go' }).id];
  const add = (data: object) => ids.push(store.addEvent(ticketId, 'claude', data).id);
  add({ type: 'system', subtype: 'init', session_id: 's' });
  for (const data of extra) add(data);
  for (let i = 0; i < work; i++) {
    const id = `w${++tool}`;
    add({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls', description: 'List' } }] } });
    add({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  }
  add({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
  add({ type: 'result', subtype: 'success', duration_ms: 10 });
  return ids;
}

test('the newest page is whole turns, as many as fit in the limit', () => {
  const { store, t } = setup('fit');
  const turns = [turn(store, t.id, 10), turn(store, t.id, 10), turn(store, t.id, 3), turn(store, t.id, 3)]; // 25, 25, 11, 11 events
  const page = historyPage(store, t.id, { limit: 30 });
  assert.deepEqual(
    page.events.map((e) => e.id),
    [...turns[2], ...turns[3]],
  );
  assert.equal(page.events[0].kind, 'user_message', 'a turn starts with the message that started it');
  assert.equal(page.more, true);
  // The next page back, before the oldest event shown.
  const earlier = historyPage(store, t.id, { before: page.events[0].id, limit: 30 });
  assert.deepEqual(
    earlier.events.map((e) => e.id),
    turns[1],
  );
  const first = historyPage(store, t.id, { before: earlier.events[0].id, limit: 30 });
  assert.deepEqual(
    first.events.map((e) => e.id),
    turns[0],
  );
  assert.equal(first.more, false);
});

test('a turn longer than the limit comes whole, running or not', () => {
  const { store, t } = setup('long');
  const old = turn(store, t.id, 2);
  const long = turn(store, t.id, 40);
  assert.deepEqual(
    historyPage(store, t.id, { limit: 20 }).events.map((e) => e.id),
    long,
  );
  // A turn still running (no result yet) is the newest turn, whole.
  const running = [store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'more' }).id];
  for (let i = 0; i < 30; i++) running.push(store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: `step ${i}` }] } }).id);
  const page = historyPage(store, t.id, { limit: 20 });
  assert.deepEqual(
    page.events.map((e) => e.id),
    running,
  );
  assert.equal(page.more, true);
  // Paging back gives the long turn whole, then the short first turn, then nothing more.
  const back = historyPage(store, t.id, { before: running[0], limit: 20 });
  assert.deepEqual([back.events.map((e) => e.id), back.more], [long, true]);
  const first = historyPage(store, t.id, { before: long[0], limit: 20 });
  assert.deepEqual([first.events.map((e) => e.id), first.more], [old, false]);
});

test('a page never holds more than TURN_EVENTS of one turn; the rest is a page back, and it still knows how the turn began (#3110)', () => {
  const { store, t } = setup('huge-turn');
  turn(store, t.id, 2);
  const update = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'hu1', name: 'TodoWrite', input: { todos: [{ content: 'Sweep', status: 'in_progress', activeForm: 'Sweeping' }] } }] } };
  const asked = store.addEvent(t.id, 'user_message', { author: 'Cara', text: `Find them all. ${'x'.repeat(5000)}` });
  const init = store.addEvent(t.id, 'claude', { type: 'system', subtype: 'init', session_id: 's' });
  store.addEvent(t.id, 'claude', update);
  const next = store.addEvent(t.id, 'user_message', { author: 'Josh', text: 'and mine' });
  store.addEvent(t.id, 'user_message', { author: 'Josh', text: 'read now', steered: true });
  for (let i = 0; i < TURN_EVENTS * 2; i++) store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: `hw${++tool}`, name: 'Bash', input: { command: 'ls', description: 'List' } }] } });
  const all = store.listEvents(t.id);
  const full = createProgress();
  for (const e of all) applyEvent(full, e.kind, JSON.parse(e.data), e.created_at);

  const page = historyPage(store, t.id);
  assert.deepEqual([page.events.length, page.more], [TURN_EVENTS, true]);
  const { turn: began, ...place } = page.plan!;
  assert.equal(began!.turnInitAt, init.created_at, 'when it started');
  assert.deepEqual(
    began!.turnRequest!.map((m) => [m.id, m.text.length]),
    [[asked.id, 1000]],
    'what it was asked, not the whole message again',
  );
  assert.deepEqual(
    began!.pendingRequest!.map((m) => m.id),
    [next.id],
    'what waits for the next turn; a steer does not',
  );
  const seeded = { ...createProgress(), ...place, tasks: page.tasks };
  for (const e of page.events) applyEvent(seeded, e.kind, JSON.parse(e.data), e.created_at);
  assert.equal(progressLine(seeded, true), progressLine(full, true));
  assert.equal(seeded.turnActions, full.turnActions);

  // Paging back reaches every event once, each page capped.
  let events = page.events;
  for (let more = page.more; more; ) {
    const back = historyPage(store, t.id, { before: events[0].id });
    assert.ok(back.events.length <= TURN_EVENTS, `${back.events.length} events on a page`);
    events = [...back.events, ...events];
    more = back.more;
  }
  assert.deepEqual(
    events.map((e) => e.id),
    all.map((e) => e.id),
  );
  assert.equal(historyPage(store, t.id, { before: asked.id }).plan?.turn, undefined, 'a page of whole turns needs none of it');

  // A card waiting in a huge turn is still on the newest page, and Everyone and Mine are capped too.
  const merged = mergedPage(store, [{ id: t.id }]);
  assert.deepEqual([merged.events.length, merged.plan?.turn?.turnInitAt], [TURN_EVENTS, init.created_at]);
  const card = store.addEvent(t.id, 'question', { id: 'q-huge', questions: [] });
  for (let i = 0; i < 500; i++) store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: `after ${i}` }] } });
  const reach = historyPage(store, t.id).events;
  assert.equal(
    reach.findIndex((e) => e.id === card.id),
    TURN_EVENTS,
    'with its own turn before it, as far back as a page goes',
  );
});

test('a turn of hundreds of replies loads the newest TURN_SHOWN of them, with the tool calls between (#3110)', () => {
  const { store, t } = setup('many-replies');
  store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'go' });
  for (let i = 0; i < 400; i++) {
    store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: `reply ${i}` }] } });
    store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: `mr${++tool}`, name: 'Bash', input: { command: 'ls' } }] } });
    store.addEvent(t.id, 'claude', { type: 'assistant', parent_tool_use_id: 'grunt', message: { content: [{ type: 'text', text: 'a Grunt, folded away' }] } });
  }
  const page = historyPage(store, t.id);
  assert.deepEqual([page.events.length, page.more], [TURN_SHOWN * 3 + 2, true], 'from just after the last reply left out');
  assert.match(page.events[2].data, new RegExp(`reply ${400 - TURN_SHOWN}"`));
});

test('a card far back in a chat keeps the whole of its own short turn above it, on a capped page too (#3110)', () => {
  const { store, t } = setup('card-short-turn');
  for (let i = 0; i < 40; i++) turn(store, t.id, 5);
  const ask = store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'which one?' });
  for (let i = 0; i < 100; i++) store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: `cs${++tool}`, name: 'Bash', input: { command: 'ls' } }] } });
  store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'Pick below.' }] } });
  store.addEvent(t.id, 'question', { id: 'q-short', questions: [] });
  store.addEvent(t.id, 'claude', { type: 'result', subtype: 'success', duration_ms: 10 });
  for (let i = 0; i < 500; i++) store.addEvent(t.id, 'note', { text: `note ${i}` });
  assert.equal(historyPage(store, t.id).events[0].id, ask.id);
});

test('a turn that follows one cut off with no result says its own ask and start, not the cut one (#3110)', () => {
  const { store, t } = setup('cut-off');
  const begin = (text: string) => [store.addEvent(t.id, 'user_message', { author: 'Cara', text }), store.addEvent(t.id, 'claude', { type: 'system', subtype: 'init', session_id: 's' })];
  begin('the first ask');
  store.addEvent(t.id, 'note', { text: 'Stopped by user.' });
  const [asked, init] = begin('the second ask');
  store.db.prepare('UPDATE events SET created_at = created_at + 5000 WHERE id >= ?').run(asked.id);
  for (let i = 0; i < 250; i++) store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: `step ${i}` }] } });
  const began = historyPage(store, t.id).plan!.turn!;
  assert.deepEqual([began.turnRequest!.map((m) => m.text), began.pendingRequest, began.turnInitAt], [['the second ask'], [], init.created_at + 5000]);
});

test('notes after a long last turn come with that turn, so the newest page is never just them (#288)', () => {
  const { store, t } = setup('tail');
  turn(store, t.id, 2);
  const long = turn(store, t.id, 40);
  const notes = [store.addEvent(t.id, 'note', { text: 'The deploy is live, so it dismissed this minion.' }).id, store.addEvent(t.id, 'note', { text: 'Deployed abc1234' }).id];
  const page = historyPage(store, t.id, { limit: 20 });
  assert.deepEqual(
    page.events.map((e) => e.id),
    [...long, ...notes],
  );
  assert.equal(page.more, true);
});

test('a short history is one page with nothing more', () => {
  const { store, t } = setup('short');
  const ids = [...turn(store, t.id, 1), ...turn(store, t.id, 1)];
  const page = historyPage(store, t.id);
  assert.deepEqual(
    page.events.map((e) => e.id),
    ids,
  );
  assert.deepEqual([page.more, page.tasks], [false, []]);
  assert.deepEqual(historyPage(setup('empty').store, 1), { events: [], more: false, tasks: [] });
});

test('from reaches back to the turn holding that event', () => {
  const { store, t } = setup('from');
  const turns = [turn(store, t.id, 5), turn(store, t.id, 5), turn(store, t.id, 5), turn(store, t.id, 5)];
  const newest = historyPage(store, t.id, { limit: 15 });
  assert.deepEqual(
    newest.events.map((e) => e.id),
    turns[3],
  );
  // A match in the middle of turn 1: everything from turn 1's start up to what's loaded.
  const page = historyPage(store, t.id, { before: newest.events[0].id, limit: 15, from: turns[1][5] });
  assert.deepEqual(
    page.events.map((e) => e.id),
    [...turns[1], ...turns[2]],
  );
  assert.equal(page.more, true);
});

test('the newest page reaches back to the turn holding a card still waiting on people', () => {
  const { store, t } = setup('open-card');
  turn(store, t.id, 2);
  // A long planning turn ends with a plan card; the Taskmaster's short follow-up turn comes after it.
  const planning = [store.addEvent(t.id, 'user_message', { author: 'Josh', text: 'deep dive' }).id];
  for (let i = 0; i < 40; i++) planning.push(store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: `reading ${i}` }] } }).id);
  planning.push(store.addEvent(t.id, 'plan', { id: 'p1', summary: 'Plan', plan: '- step', status: 'pending' }).id);
  planning.push(store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'The plan is on the card below.' }] } }).id);
  planning.push(store.addEvent(t.id, 'claude', { type: 'result', subtype: 'success', duration_ms: 10 }).id);
  const followUp = [store.addEvent(t.id, 'user_message', { author: 'Taskmaster', text: 'hold the WoW steps' }).id];
  for (let i = 0; i < 3; i++) followUp.push(store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: `ok ${i}` }] } }).id);
  followUp.push(store.addEvent(t.id, 'claude', { type: 'result', subtype: 'success', duration_ms: 10 }).id);
  assert.deepEqual(
    historyPage(store, t.id, { limit: 20 }).events.map((e) => e.id),
    [...planning, ...followUp],
  );
  // Only so far back: a card with more events after it than a page may hold leaves the page as it was.
  assert.equal(store.openCardEventId(t.id, followUp.length + 2), planning.at(-3));
  assert.equal(store.openCardEventId(t.id, followUp.length + 1), null);
  // Once a person has written after it, the card isn't waiting any more and the page is whole turns that fit again.
  const said = store.addEvent(t.id, 'user_message', { author: 'Josh', text: 'lgtm' }).id;
  assert.deepEqual(
    historyPage(store, t.id, { limit: 20 }).events.map((e) => e.id),
    [...followUp, said],
  );
});

test('each page carries the plan as it stood before it, so the readout matches a full replay', () => {
  const { store, t } = setup('plan');
  const create = (id: string, subject: string) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'TaskCreate', input: { subject, activeForm: `${subject}ing` } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Task #${id.slice(1)} created successfully: ${subject}` }] } },
  ];
  const update = (taskId: string, status: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `u${++tool}`, name: 'TaskUpdate', input: { taskId, status } }] } });
  // The plan is made in the first turn and worked on across the later ones.
  turn(store, t.id, 3, [...create('c1', 'Map'), ...create('c2', 'Build'), update('1', 'in_progress')]);
  turn(store, t.id, 8, [update('1', 'completed'), update('2', 'in_progress')]);
  turn(store, t.id, 4);
  const full = createProgress();
  for (const e of store.listEvents(t.id)) applyEvent(full, e.kind, JSON.parse(e.data), e.created_at);

  const page = historyPage(store, t.id, { limit: 12 });
  assert.equal(page.more, true);
  assert.deepEqual(
    (page.tasks as Task[]).map((x) => [x.subject, x.status]),
    [
      ['Map', 'completed'],
      ['Build', 'in_progress'],
    ],
  );
  const seeded = { ...createProgress(), tasks: page.tasks };
  for (const e of page.events) applyEvent(seeded, e.kind, JSON.parse(e.data), e.created_at);
  assert.deepEqual(seeded.tasks, full.tasks);
});

test("a page of a running turn reads the same as a full replay, so a step left underway isn't shown as current (#518)", () => {
  const { store, t } = setup('plan-moved');
  const create = (id: string, subject: string) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'TaskCreate', input: { subject, activeForm: `${subject}ing` } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Task #${id.slice(1)} created successfully: ${subject}` }] } },
  ];
  const update = (taskId: string, status: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `u${++tool}`, name: 'TaskUpdate', input: { taskId, status } }] } });
  turn(store, t.id, 2, [...create('c1', 'Land'), ...create('c2', 'Wait on the Allow'), update('1', 'completed'), update('2', 'in_progress')]);
  // The card's answer starts a long turn that never touches the plan, still running.
  store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'Merge and ship' });
  store.addEvent(t.id, 'claude', { type: 'system', subtype: 'init', session_id: 's' });
  for (let i = 0; i < 20; i++) store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: `w${++tool}`, name: 'Bash', input: { command: 'ls' } }] } });
  const full = createProgress();
  for (const e of store.listEvents(t.id)) applyEvent(full, e.kind, JSON.parse(e.data), e.created_at);

  const page = historyPage(store, t.id, { limit: 10 });
  assert.equal(page.more, true);
  // Pages are whole turns, so the running turn's start comes with it and the seed needn't carry planMoved.
  const seeded = { ...createProgress(), tasks: page.tasks };
  for (const e of page.events) applyEvent(seeded, e.kind, JSON.parse(e.data), e.created_at);
  assert.equal(progressLine(seeded, true), progressLine(full, true));
  assert.doesNotMatch(progressLine(seeded, true), /Wait/);
});

test('planEvents leaves out ordinary tool results yet replays to the same plan as every event (#497)', () => {
  const { store, t } = setup('plan-filter');
  const create = (id: string, subject: string) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'TaskCreate', input: { subject } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Task #${id.slice(1)} created successfully: ${subject}` }] } },
  ];
  const update = (taskId: string, status: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `u${++tool}`, name: 'TaskUpdate', input: { taskId, status } }] } });
  turn(store, t.id, 3, [...create('c7', 'Map'), ...create('c8', 'Build'), update('7', 'completed'), update('8', 'in_progress')]);
  turn(store, t.id, 2);
  const replay = (rows: { kind: string; data: string }[]) => {
    const p = createProgress();
    for (const e of rows) applyEvent(p, e.kind, JSON.parse(e.data));
    return { tasks: p.tasks, turnActions: p.turnActions, lastAction: p.lastAction };
  };
  const kept = store.planEvents(t.id);
  assert.deepEqual(replay(kept), replay(store.listEvents(t.id)));
  assert.deepEqual(
    (replay(kept).tasks as Task[]).map((x) => [x.subject, x.status]),
    [
      ['Map', 'completed'],
      ['Build', 'in_progress'],
    ],
  );
  const results = kept.filter((e) => JSON.parse(e.data).type === 'user');
  assert.equal(results.length, 2, 'only the TaskCreate results, not the five ordinary tool results');
});

test('after= is unchanged: every event after an id', () => {
  const { store, t } = setup('after');
  const ids = turn(store, t.id, 2);
  assert.deepEqual(
    store.listEvents(t.id, ids[2]).map((e) => e.id),
    ids.slice(3),
  );
});

test('search finds a quote, a backslash or a line break as typed, and a % or _ only literally (#468 S05-4)', () => {
  const { store, t } = setup('find');
  store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'please say "hello" to C:\\temp\nnext line, 100% done' });
  const p = store.getTicket(t.id)!.project_id;
  const n = (q: string) => store.findEvents(p, q).length;
  assert.equal(n('say'), 1);
  assert.equal(n('say "hello"'), 1);
  assert.equal(n('C:\\temp'), 1);
  assert.equal(n('temp\nnext'), 1);
  assert.equal(n('100% done'), 1);
  assert.equal(n('100%_done'), 0);
});

test('the events route pages by default, keeps after= as a plain list, and search finds the oldest hit in one minion', async () => {
  // Seed a long minion and a second one, then boot the real server on that data.
  const routeRoot = join(root, 'route');
  const dataDir = join(routeRoot, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = new Store(join(dataDir, 'coordinator.db'));
  const p = store.createProject('Route', null);
  const t = store.createTicket({ project_id: p.id, title: 'long', permission_mode: 'default', created_by: 'Cara' });
  const other = store.createTicket({ project_id: p.id, title: 'other', permission_mode: 'default', created_by: 'Cara' });
  const said = (id: number, text: string) => store.addEvent(id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text }] } }).id;
  const firstHit = said(t.id, 'the pelican landed');
  for (let i = 0; i < 12; i++) turn(store, t.id, 10);
  said(t.id, 'another pelican');
  turn(store, t.id, 1);
  said(other.id, 'pelican elsewhere');
  // A tool call whose input and result the page sends cut (#1530), fetched whole one event at a time.
  const bigCall = store.addEvent(other.id, 'claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'big', name: 'Write', input: { file_path: 'a.ts', content: 'w'.repeat(30_000) } }] } });
  const bigResult = store.addEvent(other.id, 'claude', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'big', content: 'r'.repeat(20_000) }] } });

  const srv = await bootServer({ root: routeRoot });
  after(() => srv.stop()); // waits for the server to exit, so it isn't writing when the folder goes (#218)
  const get = async (path: string) => {
    const { status, data } = await srv.call(path);
    assert.equal(status, 200, path);
    return data;
  };

  const all = store.listEvents(t.id);
  const page = await get(`/api/tickets/${t.id}/events`);
  assert.equal(page.more, true);
  assert.ok(page.events.length <= 200 && page.events.length > 100, `${page.events.length} events`);
  assert.deepEqual(
    page.events.map((e: { id: number }) => e.id),
    all.slice(-page.events.length).map((e) => e.id),
  );
  assert.deepEqual(page.tasks, []);
  const earlier = await get(`/api/tickets/${t.id}/events?before=${page.events[0].id}&limit=30`);
  assert.equal(earlier.events.at(-1).id, all[all.length - page.events.length - 1].id);
  // after= stays a plain list of everything since.
  assert.deepEqual(
    (await get(`/api/tickets/${t.id}/events?after=0`)).map((e: { id: number }) => e.id),
    all.map((e) => e.id),
  );
  // Search narrowed to one minion gives every hit, and around= loads back to one.
  const hits = await get(`/api/projects/${p.id}/search?q=pelican&ticket=${t.id}`);
  assert.deepEqual(
    hits.map((h: { ticketId: number; ids: number[]; matches: number }) => [h.ticketId, h.ids.at(-1), h.matches]),
    [[t.id, firstHit, 2]],
  );
  const back = await get(`/api/tickets/${t.id}/events?before=${page.events[0].id}&around=${firstHit}`);
  assert.equal(back.events[0].id, firstHit);
  assert.equal(back.more, false);
  assert.equal((await get(`/api/projects/${p.id}/search?q=pelican`)).length, 2);

  const sent = (await get(`/api/tickets/${other.id}/events`)).events;
  const cutCall = JSON.parse(sent.find((e: { id: number }) => e.id === bigCall.id).data).message.content[0];
  const cutResult = JSON.parse(sent.find((e: { id: number }) => e.id === bigResult.id).data).message.content[0];
  assert.deepEqual([cutCall.cut, cutResult.cut], [{ content: 30_000 }, 20_000]);
  for (const e of [bigCall, bigResult]) assert.equal((await get(`/api/tickets/${other.id}/events/${e.id}`)).data, store.getEvent(e.id)!.data, 'the event comes whole');
  assert.equal((await srv.call(`/api/tickets/${t.id}/events/${bigResult.id}`)).status, 404, "another minion's event isn't read through this one");
  assert.equal((await srv.call(`/api/tickets/${other.id}/events/999999`)).status, 404);
});

test("a long turn's pages are small: each tool call's input and result go as a beginning (#1530)", () => {
  const { store, t } = setup('bytes');
  store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'go' });
  store.addEvent(t.id, 'claude', { type: 'system', subtype: 'init', session_id: 's' });
  // 1,500 calls like a review wave's: most by Grunts, each with a 20,000-character result, every tenth writing a 30 KB file.
  for (let i = 0; i < 1500; i++) {
    const id = `long${i}`;
    const grunt = i % 8 ? { parent_tool_use_id: 'agent' } : {};
    const input = i % 10 ? { command: `grep -rn thing src/ ${'x'.repeat(200)}`, description: 'Search' } : { file_path: '/w/a.ts', content: 'c'.repeat(30_000) };
    store.addEvent(t.id, 'claude', { type: 'assistant', ...grunt, message: { content: [{ type: 'tool_use', id, name: i % 10 ? 'Bash' : 'Write', input }] } });
    store.addEvent(t.id, 'claude', { type: 'user', ...grunt, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'o'.repeat(20_000) }] } });
  }
  const stored = store.listEvents(t.id);
  let bytes = 0;
  let read = 0;
  for (let page = historyPage(store, t.id); ; page = historyPage(store, t.id, { before: page.events[0].id })) {
    bytes += JSON.stringify(page).length;
    read += page.events.length;
    if (!page.more) break;
  }
  assert.equal(read, stored.length, 'the running turn comes whole, page by page');
  assert.ok(JSON.stringify(stored).length > 30_000_000);
  assert.ok(bytes < 600 * stored.length, `${bytes} bytes for ${stored.length} events`);
  assert.equal(store.getEvent(stored.at(-1)!.id)!.data, stored.at(-1)!.data, 'what is stored stays whole');
});

test('a newer page carries on from the last replay, with the task list a full replay gives (#609)', () => {
  const { store, t } = setup('resume');
  turn(store, t.id, 3);
  turn(store, t.id, 3);
  const plan = (id: string, subject: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'TaskCreate', input: { subject, description: subject } }] } });
  const made = (id: string, n: number) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Task #${n} created successfully: x` }] } });
  turn(store, t.id, 3, [plan('c1', 'One'), made('c1', 1)]);
  turn(store, t.id, 3);
  const first = historyPage(store, t.id, { limit: 12 });
  assert.deepEqual(
    (first.tasks as Task[]).map((x) => x.subject),
    ['One'],
  );
  turn(store, t.id, 3, [plan('c2', 'Two'), made('c2', 2)]);
  turn(store, t.id, 3);
  const reads: number[] = [];
  const planEvents = store.planEvents.bind(store);
  store.planEvents = (id, before, after) => {
    reads.push(after ?? 0);
    return planEvents(id, before, after);
  };
  const later = historyPage(store, t.id, { limit: 12 });
  assert.ok(later.events[0].id > first.events[0].id);
  assert.ok(reads[0] > 0, 'it reads on from the last replay, not from the start');
  const full = createProgress();
  for (const row of planEvents(t.id, later.events[0].id)) applyEvent(full, row.kind, JSON.parse(row.data), row.created_at);
  assert.deepEqual(later.tasks, full.tasks);
  assert.deepEqual(
    (later.tasks as Task[]).map((x) => x.subject),
    ['One', 'Two'],
  );
  // Paging back to before the last replay replays from the start, and leaves the furthest one in place.
  reads.length = 0;
  const back = historyPage(store, t.id, { before: first.events[0].id, limit: 12 });
  assert.equal(back.more, true);
  assert.equal(reads[0], 0);
});

test("after a restart, a chat's first open carries on from the saved replay, not from the start (#613)", () => {
  const { store, t } = setup('restart');
  const plan = (id: string, subject: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'TaskCreate', input: { subject, description: subject } }] } });
  const made = (id: string, n: number) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Task #${n} created successfully: x` }] } });
  turn(store, t.id, 3, [plan('r1', 'One'), made('r1', 1)]);
  turn(store, t.id, 3);
  turn(store, t.id, 3);
  const first = historyPage(store, t.id, { limit: 12 });
  assert.deepEqual(
    (first.tasks as Task[]).map((x) => x.subject),
    ['One'],
  );
  turn(store, t.id, 3, [plan('r2', 'Two'), made('r2', 2)]);
  turn(store, t.id, 3);
  // A new Store on the same file is a restart: nothing kept in memory.
  const again = new Store(join(root, 'restart.db'));
  const reads: number[] = [];
  const planEvents = again.planEvents.bind(again);
  again.planEvents = (id, before, after) => {
    reads.push(after ?? 0);
    return planEvents(id, before, after);
  };
  const later = historyPage(again, t.id, { limit: 12 });
  assert.equal(reads[0], first.events[0].id - 1, 'it reads on from where the last open before the restart stopped');
  const full = createProgress();
  for (const row of planEvents(t.id, later.events[0].id)) applyEvent(full, row.kind, JSON.parse(row.data), row.created_at);
  // As the client gets them: the saved state is JSON, which drops keys left undefined.
  assert.deepEqual(JSON.parse(JSON.stringify(later.tasks)), JSON.parse(JSON.stringify(full.tasks)));
  assert.deepEqual(
    (later.tasks as Task[]).map((x) => x.subject),
    ['One', 'Two'],
  );
  // Deleting the minion deletes its saved replay too.
  again.deleteTicket(t.id);
  assert.equal(again.getSetting(`plan:${t.id}:page`), null);
});

test('a page that starts mid-plan carries where the plan is, so its edits and tests move the bar (#1923)', () => {
  const { store, t } = setup('mid-plan');
  const call = (name: string, input: object) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `k${++tool}`, name, input }] } });
  const steps = ['read', 'build', 'test'].map((kind, i) => ({ n: i + 1, step: kind, kind }));
  turn(store, t.id, 20, [call('mcp__thread__plan', { steps }), call('Edit', { file_path: '/repo/a.ts' })]);
  turn(store, t.id, 1, [call('Bash', { command: 'npm test' })]);
  const page = historyPage(store, t.id, { limit: 10 });
  assert.equal(page.more, true);
  const p: ReturnType<typeof createProgress> = { ...createProgress(), ...page.plan, tasks: structuredClone(page.tasks) as never[] };
  for (const e of page.events) applyEvent(p, e.kind, typeof e.data === 'string' ? JSON.parse(e.data) : e.data, e.created_at);
  assert.deepEqual(
    p.tasks.map((s: { status: string }) => s.status),
    ['completed', 'in_progress', 'in_progress'],
  );
});

test('what a chat last ran with is found from its newest start of a session (#3075)', () => {
  const { store, t } = setup('last-init');
  assert.equal(store.lastInit(t.id), undefined);
  for (const model of ['old', 'new']) store.addEvent(t.id, 'claude', { type: 'system', subtype: 'init', model });
  store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [] } });
  assert.equal(JSON.parse(store.lastInit(t.id)!).model, 'new');
});

/** Where each of the store's task-list reads starts from: the event after which it reads. */
function planReads(store: Store) {
  const reads: number[] = [];
  const planEvents = store.planEvents.bind(store);
  store.planEvents = (id, before, after) => (reads.push(after ?? 0), planEvents(id, before, after));
  return reads;
}
const makes = (n: number) => [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: `m${n}`, name: 'TaskCreate', input: { subject: `Step ${n}`, description: 'x' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `m${n}`, content: `Task #${n} created successfully: x` }] } },
];
/** The task list a full replay gives, as a client gets it (JSON drops keys left undefined). */
const replayed = (store: Store, id: number, before: number) => {
  const p = createProgress();
  for (const row of store.planEvents(id, before)) applyEvent(p, row.kind, JSON.parse(row.data), row.created_at);
  return JSON.parse(JSON.stringify(p.tasks));
};

test('a page that starts before the newest saved replay carries on from an earlier one, not from the start (#3081)', () => {
  const { store, t } = setup('back');
  for (let n = 1; n <= 3; n++) turn(store, t.id, 3, makes(n));
  const early = historyPage(store, t.id, { limit: 12 }).events[0].id;
  for (let n = 4; n <= 6; n++) turn(store, t.id, 3, makes(n));
  const mid = store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'a card pulls the page back to here' }).id;
  turn(store, t.id, 3, makes(7));
  turn(store, t.id, 3);
  turn(store, t.id, 3);
  const late = historyPage(store, t.id, { limit: 12 }).events[0].id;
  assert.ok(early < mid && mid < late);
  // Both this process and the next one start from the earlier point.
  for (const s of [store, new Store(join(root, 'back.db'))]) {
    const reads = planReads(s);
    const back = historyPage(s, t.id, { limit: 12, from: mid });
    assert.ok(back.events[0].id <= mid);
    assert.deepEqual(reads, [early - 1]);
    assert.deepEqual(JSON.parse(JSON.stringify(back.tasks)), replayed(s, t.id, back.events[0].id));
  }
});

test('one replay of a long chat leaves points to carry on from along the way, and few of them (#3081)', () => {
  const { store, t } = setup('rungs');
  store.db.exec('BEGIN');
  for (let n = 1; n <= 1500; n++) turn(store, t.id, 3, n % 100 ? [] : makes(n / 100));
  store.db.exec('COMMIT');
  const last = historyPage(store, t.id, { limit: 12 }).events[0].id;
  const again = new Store(join(root, 'rungs.db'));
  const reads = planReads(again);
  // shortcut: the points thin out with distance, so a page far back costs more than one near the end.
  for (const [at, most] of [
    [0.95, 0.1],
    [0.75, 0.25],
    [0.4, 0.4],
  ]) {
    reads.length = 0;
    const back = historyPage(again, t.id, { limit: 12, before: Math.round(last * at) });
    assert.equal(reads.length, 1);
    assert.ok(back.events[0].id - reads[0] <= last * most, `a page at ${at} of ${last} read from ${reads[0]}`);
    assert.deepEqual(JSON.parse(JSON.stringify(back.tasks)), replayed(again, t.id, back.events[0].id));
  }
  const saved = again.getSetting<{ older: unknown[] }>(`plan:${t.id}:page`)!;
  assert.ok(saved.older.length > 3 && saved.older.length < 16, `${saved.older.length} kept`);
});

test('a chat opened every few events as it grows keeps points far back too, not all at its newest end (#3081)', () => {
  const { store, t } = setup('grows');
  store.db.exec('BEGIN');
  let last = 0;
  for (let n = 1; n <= 1000; n++) {
    turn(store, t.id, 3);
    last = historyPage(store, t.id, { limit: 12 }).events[0].id;
  }
  store.db.exec('COMMIT');
  const reads = planReads(store);
  for (const at of [0.8, 0.6, 0.4]) {
    reads.length = 0;
    const back = historyPage(store, t.id, { limit: 12, before: Math.round(last * at) });
    assert.ok(back.events[0].id - reads[0] <= last * 0.3, `a page at ${at} of ${last} read from ${reads[0]}`);
  }
  const kept = store.getSetting<{ older: unknown[] }>(`plan:${t.id}:page`)!.older.length;
  assert.ok(kept < 16, `${kept} kept`);
});

test("Mine reads the Overlord's chat only as far back as the page starts, and shows what it did (#3081)", () => {
  const { store, t: own } = setup('mine');
  const lord = store.createTicket({ project_id: own.project_id, title: 'lord', permission_mode: 'default', created_by: 'Cara' });
  const said = (n: number) => store.addEvent(lord.id, 'note', { everyone: true, text: `n${n}` }).id;
  const old = said(1);
  for (let n = 0; n < 5; n++) turn(store, lord.id, 3);
  for (let n = 0; n < 4; n++) turn(store, own.id, 3);
  const seen = said(2);
  turn(store, own.id, 3);
  const parts = [{ id: own.id }, { id: lord.id, mine: true }];
  const read: number[] = [];
  const eventsBefore = store.eventsBefore.bind(store);
  store.eventsBefore = (id, before, limit, mine, from) => {
    const rows = eventsBefore(id, before, limit, mine, from);
    if (mine) read.push(...rows.map((r) => r.id));
    return rows;
  };
  const page = mergedPage(store, parts, { limit: 25 });
  assert.ok(page.more);
  assert.ok(page.events.some((e) => e.id === seen));
  assert.deepEqual(read, [seen], 'the old one is before the page: not read');
  // Paging back comes to it, once.
  const back = mergedPage(store, parts, { limit: 25, before: page.events[0].id });
  const rest = mergedPage(store, parts, { limit: 1000, before: back.events[0].id });
  assert.deepEqual(
    [...rest.events, ...back.events, ...page.events].filter((e) => e.kind === 'note').map((e) => e.id),
    [old, seen],
  );
  // A page pulled back past its start brings the Overlord's items from there too.
  assert.deepEqual(
    mergedPage(store, parts, { limit: 25, from: 1 })
      .events.filter((e) => e.kind === 'note')
      .map((e) => e.id),
    [old, seen],
  );
});

test('a catch-up comes in pieces with long results cut, one chat or several, none missing or twice (#3084)', () => {
  const { store, t } = setup('pieces');
  const other = store.createTicket({ project_id: t.project_id, title: 'y', permission_mode: 'default', created_by: 'Cara' });
  for (let i = 0; i < 3; i++) for (const id of [t.id, other.id]) turn(store, id, 2, [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(50_000) }] } }]);
  const parts = [{ id: t.id }, { id: other.id }];
  const all = mergedAfter(store, parts, 0);
  for (const [read, whole] of [
    [(after: number) => eventsAfter(store, t.id, after, 7), eventsAfter(store, t.id)],
    [(after: number) => mergedAfter(store, parts, after, 7), all],
  ] as const) {
    const got: typeof all = [];
    for (let piece = read(0); piece.length; piece = read(piece.at(-1)!.id)) {
      assert.ok(piece.length <= 7);
      got.push(...piece);
    }
    assert.deepEqual(
      got.map((e) => e.id),
      whole.map((e) => e.id),
    );
    assert.ok(got.every((e) => e.data.length < 5000) && whole.some((e) => e.data.length > 50_000), 'cut only when asked for in pieces');
  }
});
