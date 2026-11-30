import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Auth } from '../src/auth.ts';
import { Store } from '../src/db.ts';
import { LiveWaiters, type Relay } from '../src/wake.ts';
import { git as gitIn, makeRepo } from './git.ts';
import { bootServer, PASSWORD, SECRET, stopProcs, tempRoot, type Booted } from './helpers.ts';
import { agentEnv, mcpOnce } from './mcp-agent.ts';

// relay_when_live: a note queued for a Taskmaster or minion, sent as held mail once its commit is live. The
// Taskmaster of the sender sees the text at once. LiveWaiters is tested in process (a stand-in live checkout);
// the tool and its routes through the real MCP server, in a scheme whose repo this server doesn't run, where live means merged.
const tmp = tempRoot('relay-when-live-');
const root = tmp.dir;
const data = join(root, 'data');
mkdirSync(data, { recursive: true });
let srv: Booted | undefined;
after(async () => {
  if (srv) await stopProcs([srv.proc]);
  await tmp.teardown();
});

const repo = join(root, 'scheme-repo');
makeRepo(repo);
const git = (...args: string[]) => gitIn(repo, ...args);
let n = 0;
const commit = () => {
  writeFileSync(join(repo, 'f.txt'), String(++n));
  git('add', '-A');
  git('commit', '-q', '-m', `c${n}`);
  return git('rev-parse', 'HEAD');
};
commit();

const store = new Store(join(data, 'coordinator.db'));
const A = store.createProject('A', null);
const B = store.createProject('B', null);
store.setProjectRepoDir(A.id, repo);
const TM = store.createTicket({ project_id: A.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara' });
const BTM = store.createTicket({ project_id: B.id, kind: 'coordinator', title: 'Taskmaster', permission_mode: 'default', created_by: 'Cara' });
const mk = (title: string) => store.createTicket({ project_id: A.id, kind: 'ticket', title, permission_mode: 'default', created_by: 'Cara' });
const M1 = mk('Sender');
const M2 = mk('Receiver');
store.setTicketDir(M1.id, repo, 'ticket/1-sender');
store.setSetting('relay-when-live', []);

const mail = (id: number) =>
  store
    .listEvents(id)
    .filter((e) => e.kind === 'user_message')
    .map((e) => JSON.parse(e.data));

test('in process: nothing is delivered before the commit is live, then once, and a restart keeps it pending', async () => {
  const got: Relay[] = [];
  const mkw = (head: string) => {
    const w = new LiveWaiters(store, repo, head, () => {});
    w.deliver = (r) => got.push(r);
    return w;
  };
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'work');
  const work = commit();
  git('checkout', '-q', 'main');
  const w = mkw(head);
  const { queued, relay } = await w.addRelay({ ticket: M1.id, to: { minion: M2.id, number: M2.number! }, text: 'hello', commit: work });
  assert.equal(queued, true);
  await w.check();
  assert.equal(got.length, 0, 'not live yet');
  const restarted = mkw(head);
  assert.deepEqual(
    restarted.relays().map((r) => r.id),
    [relay.id],
    'survives a restart',
  );
  git('merge', '-q', '--ff-only', 'work');
  await restarted.check(git('rev-parse', 'HEAD'));
  assert.deepEqual(
    got.map((r) => r.text),
    ['hello'],
  );
  assert.equal(restarted.relays().length, 0);
  await restarted.check();
  assert.equal(got.length, 1, 'sent once');
  // Already live: delivered at once, never stored.
  const again = await restarted.addRelay({ ticket: M1.id, to: { minion: M2.id, number: M2.number! }, text: 'now', commit: work });
  assert.equal(again.queued, false);
  assert.equal(got.length, 2);
  // Cancel.
  const head2 = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'work2');
  const c2 = commit();
  git('checkout', '-q', 'main');
  const q = await mkw(head2).addRelay({ ticket: M1.id, to: { minion: M2.id, number: M2.number! }, text: 'x', commit: c2 });
  const w3 = mkw(head2);
  assert.equal(w3.cancelRelay(M2.id, q.relay.id), null, "another minion can't cancel it");
  assert.ok(w3.cancelRelay(M1.id, q.relay.id));
  assert.equal(w3.relays().length, 0);
  store.setSetting('relay-when-live', []);
});

test('addRelay asks again when a deploy went live while its check ran (late, not lost)', async () => {
  const w = new LiveWaiters(store, repo, 'head-1', () => {});
  const got: Relay[] = [];
  w.deliver = (r) => got.push(r);
  let calls = 0;
  w.live = async () => {
    // The first check runs against the old head and says no; the head moves before it returns.
    if (++calls === 1) {
      w.head = w.proven = 'head-2';
      return false;
    }
    return true;
  };
  const { queued } = await w.addRelay({ ticket: M1.id, to: { minion: M2.id, number: M2.number! }, text: 'late', commit: 'abc' });
  assert.equal(calls, 2);
  assert.equal(queued, false);
  assert.deepEqual(
    got.map((r) => r.text),
    ['late'],
  );
  assert.equal(w.relays().length, 0);
});

const tokens = new Auth(PASSWORD, SECRET);
before(async () => {
  srv = await bootServer({ root });
});

async function tool(from: number, name: string, args: object): Promise<{ text: string; error: boolean }> {
  const result = await mcpOnce(agentEnv(srv!.base, tokens.agentToken(from), { id: from, project_id: A.id }, 'thread'), 'tools/call', { name, arguments: args }, tmp.track);
  return { text: result.content[0].text, error: !!result.isError };
}

test('through the tool: queued, the Taskmaster has the full text as held mail, listed, cancelled', async () => {
  git('checkout', '-q', '-b', 'work3');
  const c = commit();
  git('checkout', '-q', 'main');
  const text = 'Peek: the new route is live. '.repeat(40);
  const r = await tool(M1.id, 'relay_when_live', { to: M2.number === 2 ? '#2' : `#${M2.number}`, text, commit: c });
  assert.equal(r.error, false, r.text);
  const id = /^Queued as #(\d+)/.exec(r.text)?.[1];
  assert.ok(id, r.text);
  const tm = mail(TM.id).at(-1);
  assert.equal(tm.mail, true, 'held mail: no Taskmaster turn');
  assert.ok(tm.text.includes(text.trim()), 'the full text');
  assert.match(tm.text, new RegExp(`#${M1.number} will send this to #${M2.number} once ${c.slice(0, 7)} is live`));
  assert.equal(mail(M2.id).length, 0, 'nothing sent before live');
  assert.match((await tool(M1.id, 'relay_when_live', {})).text, new RegExp(`^Pending relays:\\n#${id} to #2`));
  assert.match((await tool(M1.id, 'relay_when_live', { cancel: Number(id) })).text, new RegExp(`^Cancelled relay #${id}\\. None left`));
  assert.match(mail(TM.id).at(-1).text, /cancelled its relay/);
});

test('through the tool: a live commit goes out at once to a scheme Taskmaster, who gets it labelled; its sender gets "went out"', async () => {
  const live = git('rev-parse', 'HEAD');
  const r = await tool(M1.id, 'relay_when_live', { to: 'B', text: 'for B', commit: live });
  // B may be unreachable for this turn's person (membership): then the tool says so and nothing is sent.
  if (r.error) return assert.match(r.text, /No scheme called "B"/);
  assert.match(r.text, /live already/);
  assert.match(mail(BTM.id).at(-1).author, /A #1 \(relayed once live\)/);
  assert.match(mail(TM.id).at(-1).text, /relay to B went out/);
});

test('in process: same-text relays from one minion going out together make one sent() batch', async () => {
  const batches: Relay[][] = [];
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'workb');
  const c = commit();
  git('checkout', '-q', 'main');
  const w = new LiveWaiters(store, repo, head, () => {});
  w.deliver = () => {};
  w.sent = (rs) => batches.push(rs);
  const m3 = mk('Third');
  for (const m of [M2, m3]) await w.addRelay({ ticket: M1.id, to: { minion: m.id, number: m.number! }, text: 'same', commit: c });
  await w.addRelay({ ticket: M1.id, to: { minion: M2.id, number: M2.number! }, text: 'other', commit: c });
  git('merge', '-q', '--ff-only', 'workb');
  await w.check(git('rev-parse', 'HEAD'));
  assert.deepEqual(batches.map((b) => b.map((r) => r.text)).sort(), [['other'], ['same', 'same']]);
});

test('through the tool: `to` as a list queues one Taskmaster note naming every recipient, and one went-out note', async () => {
  const [m2, m3, m4] = [mk('Second'), mk('Third'), mk('Fourth')]; // consecutive numbers: a range in the note
  git('checkout', '-q', '-b', 'workc');
  const c = commit();
  git('checkout', '-q', 'main');
  const before = mail(TM.id).length;
  const r = await tool(M1.id, 'relay_when_live', { to: [m2, m3, m4].map((m) => `#${m.number}`), text: 'to all', commit: c });
  assert.equal(r.error, false, r.text);
  const notes = mail(TM.id).slice(before);
  assert.equal(notes.length, 1, 'one queued note');
  assert.match(notes[0].text, new RegExp(`#${M1.number} will send this to #${m2.number}–#${m4.number} once ${c.slice(0, 7)} is live: to all`));
  assert.equal(mail(m2.id).filter((m) => m.text === 'to all').length, 0, 'nothing sent yet');
  git('merge', '-q', '--ff-only', 'workc');
});

// #1001: a relay to several recipients answers with the queued relays' ids, and the tool text names every one,
// so the sender can cancel or track the right relays.
test('a relay to two recipients: the route returns the queued ids, and the tool text names every relay', async () => {
  const [m2, m3] = [mk('Second'), mk('Third')];
  git('checkout', '-q', '-b', 'workd');
  const c = commit();
  git('checkout', '-q', 'main');
  const to = [`#${m2.number}`, `#${m3.number}`];
  const res = await fetch(`${srv!.base}/api/tickets/${M1.id}/relay-when-live`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.agentToken(M1.id)}` },
    body: JSON.stringify({ to, text: 'to both', commit: c }),
  });
  const body: any = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.queued, true);
  assert.equal(body.ids.length, 2, 'ids lists every queued relay');
  assert.equal(body.id, body.ids[0], 'id is a queued relay, not a sent one');
  const pending = body.relays.map((r: any) => r.id);
  for (const id of body.ids) assert.ok(pending.includes(id), `relay ${id} is pending`);
  const t = await tool(M1.id, 'relay_when_live', { to, text: 'again', commit: c });
  assert.equal(t.error, false, t.text);
  const m = /^Queued as #(\d+) \(relays #(\d+), #(\d+), one per recipient\)/.exec(t.text);
  assert.ok(m, `the text names every relay: ${t.text}`);
  assert.equal(m![1], m![2]);
});

// #2502: `after` waits on sibling minions; with no commit, nothing of the caller's own (a design minion has none).
test('through the tool: after names minions; unknown and self are refused; with no commit it waits on main, not the caller', async () => {
  const lead = mk('Piece');
  git('checkout', '-q', '-b', 'piece');
  const tip = commit();
  git('checkout', '-q', 'main');
  store.setTicketDir(lead.id, repo, 'piece');
  assert.match((await tool(M1.id, 'relay_when_live', { to: 'B', text: 'x', after: ['#99999'] })).text, /no minion #99999/);
  assert.match((await tool(M1.id, 'relay_when_live', { to: `#${lead.number}`, text: 'x', after: [`#${M1.number}`] })).text, /`after` names other minions/);
  const res = await fetch(`${srv!.base}/api/tickets/${M1.id}/relay-when-live`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.agentToken(M1.id)}` },
    body: JSON.stringify({ to: `#${M2.number}`, text: 'pass the handoff on', after: [`#${lead.number}`] }),
  });
  const body = (await res.json()) as { queued: boolean; after: number[]; commit: string };
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.queued, true, 'the piece is unshipped');
  assert.deepEqual(body.after, [lead.number]);
  assert.notEqual(body.commit, tip);
  assert.equal(body.commit, git('rev-parse', 'main'), 'the scheme runs elsewhere: its main stands in');
  assert.match((await tool(M1.id, 'relay_when_live', {})).text, new RegExp(`and #${lead.number}'s work is live: pass the handoff on`));
});
