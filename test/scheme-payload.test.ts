import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { bootServer, type Booted } from './helpers.ts';

// A scheme's page draws from its open minions and fetches the dismissed ones behind (#538), and a switch
// starts the Taskmaster's chat with the scheme, from the id the scheme list carries.
const root = mkdtempSync(join(tmpdir(), 'scheme-payload-'));
const data = join(root, 'data');
mkdirSync(data, { recursive: true });
const store = new Store(join(data, 'coordinator.db'));
const P = store.createProject('A', null);
const TM = store.createTicket({ project_id: P.id, kind: 'coordinator', title: 'Coordinator', permission_mode: 'default', created_by: 'Cara' });
const minion = (title: string) => store.createTicket({ project_id: P.id, title, permission_mode: 'default', created_by: 'Cara' }).id;
const open = minion('still open'),
  gone = minion('dismissed one'),
  gone2 = minion('dismissed two');
store.updateTicket(gone, { status: 'closed' });
store.updateTicket(gone2, { status: 'closed' });
store.db.close();

let srv: Booted;
before(async () => {
  srv = await bootServer({ root });
});
after(async () => {
  await srv?.stop();
  rmSync(root, { recursive: true, force: true });
});

test('the scheme payload: everything, the open minions with a count of the dismissed, or only the dismissed', async () => {
  const ids = async (q: string) => {
    const { status, data } = await srv.call(`/api/projects/${P.id}${q}`);
    assert.equal(status, 200);
    assert.equal(data.coordinator.id, TM.id);
    assert.equal(data.dismissed, 2);
    return data.tickets.map((t: { id: number }) => t.id).sort();
  };
  assert.deepEqual(await ids(''), [open, gone, gone2].sort());
  assert.deepEqual(await ids('?tickets=open'), [open]);
  assert.deepEqual(await ids('?tickets=closed'), [gone, gone2].sort());
  // ?tickets=none: the scheme's own fields alone, for get_project_instructions (every minion's view took 9 to 31 s, #1514).
  assert.deepEqual(await ids('?tickets=none'), []);
  // The Taskmaster's tools turn a number into an id with ?number= (#609), a dismissed minion's too.
  const n = (id: number) => srv.call(`/api/tickets/${id}`).then((r) => r.data.ticket.number);
  assert.deepEqual(await ids(`?number=${await n(gone)}`), [gone]);
  assert.deepEqual(await ids(`?number=${await n(open)}`), [open]);
  assert.deepEqual(await ids('?number=9999'), []);
  // Several at once, for the "#N"s in a chat (#3244): only the dismissed ones among them, at most 100 a read.
  assert.deepEqual(await ids(`?tickets=closed&number=${await n(gone)},${await n(open)},9999,x,${await n(gone2)}`), [gone, gone2].sort());
  assert.equal((await srv.call(`/api/projects/${P.id}?number=${Array.from({ length: 101 }, (_, i) => i + 1)}`)).status, 400);
});

test("the scheme list names each scheme's Taskmaster", async () => {
  const { data } = await srv.call('/api/projects');
  assert.equal(data.find((p: { id: number }) => p.id === P.id).coordinator_id, TM.id);
});

test('the dismissed list pages newest first with limit and before, and finds by q, since and ids', async () => {
  const get = async (q: string) => (await srv.call(`/api/projects/${P.id}?tickets=closed${q}`)).data;
  const page1 = await get('&limit=1');
  assert.equal(page1.tickets.length, 1);
  assert.equal(page1.more, true);
  const last = page1.tickets[0];
  const page2 = await get(`&limit=1&before=${last.updated_at}&before_id=${last.id}`);
  assert.equal(page2.tickets.length, 1);
  assert.notEqual(page2.tickets[0].id, last.id);
  assert.equal(page2.more, false);
  assert.deepEqual(
    (await get('&q=two')).tickets.map((t: { id: number }) => t.id),
    [gone2],
  );
  assert.deepEqual(
    (await get(`&ids=${gone}`)).tickets.map((t: { id: number }) => t.id),
    [gone],
  );
  assert.equal((await get('&since=99999999999999')).tickets.length, 0);
});

test('the dismissed list takes a property filter: its page, how many match in all, and a 400 for one it cannot read', async () => {
  const db = new Store(join(data, 'coordinator.db'));
  await db.props.set('minion', gone, P.id, { type: 'bug' }, 'Cara');
  await db.props.set('minion', gone2, P.id, { type: 'feature' }, 'Cara');
  db.db.close();
  const get = (props: string, more = '') => srv.call(`/api/projects/${P.id}?tickets=closed&props=${encodeURIComponent(props)}${more}`);
  const bug = (await get(JSON.stringify([['type', ['bug']]]))).data;
  assert.deepEqual([bug.tickets.map((t: { id: number }) => t.id), bug.matched, bug.more], [[gone], 1, false]);
  const both = (await get(JSON.stringify([['type', ['bug', 'feature']]]), '&limit=1')).data;
  assert.deepEqual([both.tickets.length, both.matched, both.more], [1, 2, true]);
  assert.equal((await get('nonsense')).status, 400);
  assert.equal((await get('{"a":1}')).status, 400);
});
