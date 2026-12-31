// A Plot row's sign of life and its newer note (#3196): which members a pulse says are at work (src/cabal-pulse.ts), who
// may read what runs, when a page has to read its board again, and the row's words (public/cabal.js).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { lifeText, noteOf } from '../public/cabal.js';
import { cabalBoardFor } from '../src/access.ts';
import { readBoard } from '../src/cabal-board.ts';
import { readPulse } from '../src/cabal-pulse.ts';
import { Store } from '../src/db.ts';
import { tempRoot } from './helpers.ts';

const tmp = tempRoot('cabal-pulse-');
after(() => tmp.teardown());
const store = new Store(join(tmp.dir, 'coordinator.db'));
const home = store.createProject('Home', null);
const away = store.createProject('Away', null);
const minion = (project: number, title: string, status: 'running' | 'idle' | 'closed') => {
  const t = store.createTicket({ project_id: project, title, permission_mode: 'default', created_by: 'Cara' });
  store.updateTicket(t.id, { status });
  return t.id;
};
const lead = minion(home.id, 'Lead', 'running');
store.ensureCabal(lead, home.id);
const join_ = (id: number, label: string) => {
  store.joinCabal(id, lead, home.id, label);
  const row = store.cabalRowOf(id)!.id;
  store.updateCabalRow(row, { label });
  return row;
};
const [busy, idle, gone, far] = [minion(home.id, 'Busy', 'running'), minion(home.id, 'Idle', 'idle'), minion(home.id, 'Gone', 'closed'), minion(away.id, 'Far', 'running')];
const rows = { busy: join_(busy, 'B'), idle: join_(idle, 'I'), gone: join_(gone, 'G'), far: join_(far, 'F') };

const life = { grunt: 'Draw the maps', more: 0, doing: null, call: 1000, quiet_at: 301_000, started: 500, waits: false };
const deps = { life: () => life, shipping: () => false }; // says every turn runs, so only the pulse's own check leaves the idle and closed ones out
const everyone = () => true;
const pulse = (sees = everyone as (p: number) => boolean) => readPulse(store, lead, deps, sees);

test('only members whose turn runs have a sign of life', () => {
  assert.deepEqual(Object.keys(pulse().live).map(Number), [rows.busy, rows.far]);
  assert.deepEqual(readPulse(store, lead, { ...deps, life: () => null }, everyone).live, {}, 'a turn still waiting for its worker has none');
});

test("a reader outside a member's scheme sees that it works, not on what, nor its status note", async () => {
  store.updateTicket(far, { note: 'private to Away' });
  const seen = pulse((p) => p === home.id).live;
  assert.deepEqual(seen[rows.busy], life);
  assert.deepEqual(seen[rows.far], { ...life, grunt: null });
  assert.deepEqual(Object.keys(pulse((p) => p === away.id).live).map(Number), [rows.far], "outside the lead's scheme: only their own rows");
  const whole = (await readBoard(store, lead, { parked: () => false }))!;
  const note = (sees: (p: number) => boolean) => cabalBoardFor(whole, sees).members.find((m) => m.row === rows.far)!.status_note;
  assert.equal(note(everyone), 'private to Away');
  assert.equal(
    note((p) => p === home.id),
    '',
  );
});

test("the mark changes with a member's state or status note, not with its work", () => {
  const was = pulse().mark;
  store.updateTicket(busy, { last_activity: 'Running tests… 2/5' });
  assert.equal(pulse().mark, was);
  store.updateTicket(busy, { note: 'sizes done' });
  const noted = pulse().mark;
  assert.notEqual(noted, was);
  store.updateTicket(idle, { status: 'running' });
  assert.notEqual(pulse().mark, noted);
  store.updateTicket(idle, { status: 'idle' });
});

test("a status note keeps when it was set, through other updates, until it's cleared", () => {
  const before = Date.now();
  store.updateTicket(busy, { note: 'halfway' });
  const at = store.getTicket(busy)!.note_at!;
  assert.ok(at >= before && at <= Date.now());
  store.updateTicket(busy, { last_activity: 'x' });
  assert.equal(store.getTicket(busy)!.note_at, at);
  store.updateTicket(busy, { note: null });
  assert.equal(store.getTicket(busy)!.note_at, null);
});

type Row = Parameters<typeof noteOf>[0];
const member = (over: Partial<Row>): Row => ({
  row: 1,
  label: 'M',
  title: 'M',
  number: 1,
  project_id: null,
  scheme: null,
  open: true,
  lane: '',
  role: '',
  state: 'running',
  word: 'building',
  after: null,
  note: '',
  note_at: null,
  status_note: '',
  status_at: null,
  spend: 0,
  risk: null,
  claims: [],
  files: [],
  doubled: [],
  ...over,
});

test('a row shows the newer of the status note and the board note, with its time', () => {
  const both = { note: 'sizes done', status_note: '27 steps built, unchecked' };
  assert.deepEqual(noteOf(member({ ...both, note_at: 200, status_at: 100 })), { text: 'sizes done', at: 200 });
  assert.deepEqual(noteOf(member({ ...both, note_at: 200, status_at: 300 })), { text: '27 steps built, unchecked', at: 300 });
  assert.deepEqual(noteOf(member({ ...both, note_at: 200 })), { text: 'sizes done', at: 200 }, 'a status note from before times were kept never beats a board note');
  assert.deepEqual(noteOf(member({ status_note: 'halfway', status_at: 100 })), { text: 'halfway', at: 100 });
  assert.deepEqual(noteOf(member({ state: 'sealed', after: '#4', status_note: 'waits', status_at: 100 })), { text: 'after #4', at: null });
  assert.deepEqual(noteOf(member({ state: 'shipped', word: 'shipped', risk: 'low', status_note: 'live', status_at: 100 })), { text: 'shipped · risk low', at: null });
});

test('a busy member names what runs and its last call; a quiet one leads with its silence, which keeps growing', () => {
  assert.deepEqual(lifeText(life, 13_000), { text: 'Last call 12s ago · Grunt: Draw the maps', tone: null });
  assert.deepEqual(lifeText({ ...life, more: 2 }, 121_000), { text: 'Last call 2m ago · 3 Grunts: Draw the maps', tone: null });
  assert.deepEqual(lifeText(life, 301_000), { text: 'No call for 5m · Grunt: Draw the maps', tone: 'quiet' });
  assert.deepEqual(lifeText(life, 1_981_000), { text: 'No call for 33m · Grunt: Draw the maps', tone: 'quiet' });
  assert.deepEqual(lifeText({ ...life, waits: true }, 1_981_000), { text: "Waiting on a person's answer", tone: 'waits' });
  const fresh = { ...life, grunt: null, call: null, started: 1000 };
  assert.deepEqual(lifeText(fresh, 5000), { text: 'Turn started 4s ago, no call yet', tone: null });
  assert.deepEqual(lifeText(fresh, 421_000), { text: 'No call for 7m', tone: 'quiet' }, 'a turn stuck before its first call goes quiet too');
});
