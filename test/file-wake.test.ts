// wake_when_file: a minion armed on a glob in its scheme's shared folder hears once when a file lands (an upload through
// Citadel at once, a file written some other way on the minute's scan), a file already there wakes it straight away, and
// two arms on one file are two wakes, one each.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { filesMatching, globProblem, globRegex } from '../src/file-wake.ts';
import { Store } from '../src/db.ts';
import { projectSharedDir } from '../src/workspace.ts';
import { agentToken, bootServer, holds, tempRoot, until, type Booted } from './helpers.ts';
import { agentEnv, mcpOnce } from './mcp-agent.ts';

test('a glob names files by whole path: * stays in a folder, ** crosses them, nothing climbs out', () => {
  assert.ok(globRegex('inbox/A3*').test('inbox/A3 clip.mp4'));
  assert.ok(!globRegex('inbox/A3*').test('inbox/x/A3.mp4'));
  assert.ok(globRegex('inbox/**/*.peekclip').test('inbox/peek/cara/a.peekclip'));
  assert.ok(globRegex('inbox/**/*.peekclip').test('inbox/a.peekclip'));
  assert.ok(!globRegex('a.b').test('aXb'));
  for (const bad of ['', '/etc/*', '../x', 'a/../b', 'a\\b', '**', 'a//b']) assert.ok(globProblem(bad), bad);
  assert.equal(globProblem('inbox/peek-auras/cara/*.peekclip'), null);
});

const scratch = tempRoot('file-wake-');
const root = scratch.dir;
const data = join(root, 'data');
mkdirSync(data, { recursive: true });
const store = new Store(join(data, 'coordinator.db'));
const A = store.createProject('A', null);
const mk = (title: string) => {
  const t = store.createTicket({ project_id: A.id, kind: 'ticket', title, permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(root, 'work', String(t.id));
  mkdirSync(cwd, { recursive: true });
  store.setTicketDir(t.id, cwd, null);
  return store.getTicket(t.id)!;
};
const M1 = mk('One');
const M2 = mk('Two');
const M4 = mk('Four');
store.db.close();
const dirA = projectSharedDir(data, A.id);
mkdirSync(join(dirA, 'inbox'), { recursive: true });
writeFileSync(join(dirA, 'inbox', 'A3-already.mp4'), 'x');
test('filesMatching finds what is there', async () => assert.deepEqual(await filesMatching(dirA, 'inbox/A3*'), ['inbox/A3-already.mp4']));

let srv: Booted;
before(async () => {
  srv = await bootServer({ root, env: { FILE_WAKE_SCAN_MS: '300' } });
});
after(async () => {
  await srv?.stop();
  await scratch.teardown();
});
async function tool(t: { id: number; project_id: number; kind: string }, name: string, args: object) {
  // A wake starts the minion's turn, which rotates its token: a call a moment later is read with the new one.
  return until('the tool call to be let in', async () => {
    const r = await mcpOnce(agentEnv(srv.base, agentToken(data, t.id), t, 'thread'), 'tools/call', { name, arguments: args }, scratch.track);
    const text = r.content[0].text as string;
    return /Not logged in/.test(text) ? null : { text, error: !!r.isError };
  });
}
const said = async (id: number) => ((await srv.call(`/api/tickets/${id}/events?after=0`)).data as { kind: string; data: string }[]).filter((e) => e.kind === 'user_message').map((e) => JSON.parse(e.data).text as string);
const put = (name: string, folder = 'inbox') => fetch(`${srv.base}/api/projects/${A.id}/shared/upload?folder=${folder}&name=${encodeURIComponent(name)}`, { method: 'PUT', headers: { Cookie: srv.cookie }, body: 'clip' });

test('a file already there wakes at once; an upload wakes once with the file and reason; a second upload wakes nobody again', async () => {
  const r = await tool(M1, 'wake_when_file', { path: 'inbox/A3*', reason: 'cut the A3 clip' });
  assert.equal(r.error, false, r.text);
  await until('the wake', async () => (await said(M1.id)).length === 1);
  assert.match((await said(M1.id))[0], /1 file landed in the shared folder: inbox\/A3-already\.mp4\..*cut the A3 clip/);
  assert.match((await tool(M1, 'wake_when_file', {})).text, /No file wakes pending/);

  assert.equal((await tool(M1, 'wake_when_file', { path: 'inbox/B*', reason: 'use B' })).error, false);
  assert.match((await tool(M1, 'wake_when_file', {})).text, /inbox\/B\*: use B/);
  assert.equal((await put('B-one.mp4')).status, 201);
  await until('the wake', async () => (await said(M1.id)).length === 2);
  assert.match((await said(M1.id))[1], /inbox\/B-one\.mp4.*use B/);
  assert.equal((await put('B-two.mp4')).status, 201);
  await holds('no second wake for one row', async () => (await said(M1.id)).length === 2, { ms: 1000 });
});

test('two arms on one file wake twice, once each; a cancel drops one; a bad path and the 11th are refused', async () => {
  assert.equal((await tool(M2, 'wake_when_file', { path: 'inbox/C*', reason: 'first' })).error, false);
  assert.equal((await tool(M2, 'wake_when_file', { path: 'inbox/C*', reason: 'second' })).error, false);
  const listed = (await tool(M2, 'wake_when_file', {})).text;
  const gone = /#(\d+) inbox\/C\*: second/.exec(listed)![1];
  assert.match((await tool(M2, 'wake_when_file', { cancel: Number(gone) })).text, /Cancelled/);
  assert.equal((await tool(M2, 'wake_when_file', { path: '../x', reason: 'no' })).error, true);
  await put('C-one.mp4');
  await until('the wake', async () => (await said(M2.id)).length === 1);
  assert.match((await said(M2.id))[0], /first/);
});

test('the 11th arm is refused', async () => {
  for (let i = 0; i < 10; i++) assert.equal((await tool(M4, 'wake_when_file', { path: `never/${i}*`, reason: 'x' })).error, false);
  assert.match((await tool(M4, 'wake_when_file', { path: 'never/z*', reason: 'x' })).text, /Already 10/);
});

test('a file written some other way is found on the minute scan', async () => {
  const M3 = { id: M1.id, project_id: A.id, kind: 'ticket' };
  assert.equal((await tool(M3, 'wake_when_file', { path: 'drop/*.log', reason: 'read the log' })).error, false);
  mkdirSync(join(dirA, 'drop'), { recursive: true });
  writeFileSync(join(dirA, 'drop', 'a.log'), 'x');
  await until('the scan', async () => (await said(M1.id)).length === 3);
});
