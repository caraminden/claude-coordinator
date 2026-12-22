import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import { ticketWorktree } from '../src/build-output.ts';
import { gunzipSync, gzipSync } from 'node:zlib';
import { hostAccountDir, projectSlug, restoreAhead, restoreSession, saveSession, sessionFiles, transcriptPath } from '../src/sessions.ts';
import { followed, holds, jsonLines, runnerInsides, stopTurns, testPins } from './helpers.ts';
import { until } from './wait.ts';
testPins();

// #250: a minion whose turns move from one Claude login to another between turns (Josh's container,
// then the host's login for Cara) must still resume its conversation there. The fake claude keeps
// transcripts in its own CLAUDE_CONFIG_DIR, as the real one does, and fails a --resume it can't find.
const root = mkdtempSync(join(tmpdir(), 'person-switch-'));
after(async () => {
  await stopTurns(root); // turns are detached: end them before deleting their folders (#271)
  rmSync(root, { recursive: true, force: true });
});
const hostConfig = join(root, 'host-claude');
process.env.CLAUDE_CONFIG_DIR = hostConfig;
const bin = join(root, 'bin');
mkdirSync(bin);
// A fake podman whose exec runs on the host, as in claude-container.test.ts.
writeFileSync(
  join(bin, 'podman'),
  `#!${process.execPath}
const { spawn, spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] !== 'exec') process.exit(0);
const detached = args[1] === '-d';
const [cmd, ...rest] = args.slice(detached ? 3 : 2);
const run = cmd === 'node' ? process.execPath : cmd;
if (detached) spawn(run, rest, { detached: true, stdio: 'ignore' }).unref();
else process.exit(spawnSync(run, rest, { stdio: 'inherit' }).status ?? 1);
`,
);
chmodSync(join(bin, 'podman'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const seen = join(root, 'seen.jsonl');
const fake = join(root, 'claude-fake');
writeFileSync(
  fake,
  `#!${process.execPath}
const { appendFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const at = args.indexOf('--resume');
const resume = at >= 0 ? args[at + 1] : null;
const dir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
require('node:readline').createInterface({ input: process.stdin }).once('line', (prompt) => {
  appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ config: process.env.CLAUDE_CONFIG_DIR, resume, cwd: process.cwd(), prompt }) + '\\n');
  if (resume && !existsSync(join(dir, resume + '.jsonl'))) {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'No conversation found with session ID: ' + resume }));
    process.exit(1);
  }
  const id = resume ?? 'sess-' + Date.now();
  mkdirSync(dir, { recursive: true });
  // A transcript big enough that gzipping it takes a moment, as a real one does.
  appendFileSync(join(dir, id + '.jsonl'), JSON.stringify({ turn: Date.now(), pad: 'x'.repeat(4_000_000) }) + '\\n');
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: id }));
  process.exit(0);
});
`,
);
chmodSync(fake, 0o755);

const store = new Store(join(root, 'test.db'));
const project = store.createProject('Test', null);
const josh = store.createUser({ name: 'Josh', login: 'josh' });
const cara = store.createUser({ name: 'Cara', login: 'cara', server_login: true });
const volume = join(root, 'josh-volume');
mkdirSync(join(volume, '.claude'), { recursive: true });
const joshPlace = { host: false as const, container: 'citadel-claude-test-2', configDir: join(volume, '.claude'), home: volume, turnsDir: join(root, 'run', 'turns', 'person-2'), env: { HOME: volume, CLAUDE_CONFIG_DIR: join(volume, '.claude'), DISABLE_AUTOUPDATER: '1' }, ensure: async () => {} };

function runner() {
  const r = new Runner(
    store,
    () => {},
    () => ({ COORDINATOR_TOKEN: 'secret' }),
    fake,
  );
  r.resumeGapMs = 10;
  r.pollMs = 10;
  r.personOf = (author) => (author === 'Josh' ? josh.id : author === 'Cara' ? cara.id : null);
  r.placeFor = (uid) => (uid === josh.id ? joshPlace : { host: true });
  return r;
}
const turns = () => jsonLines(seen);
const notes = (id: number) =>
  store
    .listEvents(id)
    .filter((e) => e.kind === 'note')
    .map((e) => JSON.parse(e.data).text as string);

test("a message that arrives during Josh's turn, from Cara, resumes the same conversation on the host's login", async () => {
  rmSync(seen, { force: true });
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Josh' });
  const cwd = join(root, 'wt-1');
  mkdirSync(cwd);
  store.setTicketDir(t.id, cwd, null);
  const r = runner();
  r.send(t.id, 'Josh', 'build it');
  await until("store.getTicket(t.id)!.status === 'running'", () => store.getTicket(t.id)!.status === 'running');
  // Cara answers while Josh's turn still runs: her turn starts the moment his ends.
  r.send(t.id, 'Cara', 'merge and ship');
  await until("turns().length === 2 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 2 && store.getTicket(t.id)!.status !== 'running');
  const [first, second] = turns();
  assert.equal(first.config, join(volume, '.claude'));
  assert.equal(second.config, hostConfig);
  assert.equal(second.resume, store.getTicket(t.id)!.session_id, 'resumed the same session');
  assert.ok(existsSync(join(hostConfig, 'projects', projectSlug(cwd), `${second.resume}.jsonl`)), "Josh's transcript was brought over before Cara's turn");
  assert.equal(store.getTicket(t.id)!.status, 'idle');
});

test('a session nobody has a copy of starts fresh with a note, instead of failing every turn', async () => {
  rmSync(seen, { force: true });
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(root, 'wt-2');
  mkdirSync(cwd);
  store.setTicketDir(t.id, cwd, null);
  store.updateTicket(t.id, { session_id: 'lost-session', person_id: cara.id, note: 'waiting on the bill PR' });
  store.addEvent(t.id, 'user_message', { author: 'Cara', text: 'keep the clips' });
  store.addEvent(t.id, 'claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'Kept them; the bill is PR #4.' }] } });
  const r = runner();
  r.send(t.id, 'Cara', 'hello?');
  await until("turns().length === 1 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 1 && store.getTicket(t.id)!.status !== 'running');
  assert.equal(turns()[0].resume, null, 'no --resume of a transcript that is nowhere');
  assert.equal(store.getTicket(t.id)!.status, 'idle');
  assert.notEqual(store.getTicket(t.id)!.session_id, 'lost-session');
  assert.ok(
    notes(t.id).some((n) => /fresh session/.test(n) && n.includes('lost-session') && n.includes('last 2 chat entries')),
    notes(t.id).join('\n'),
  );
  // The fresh session starts from the note and the chat so far (#899), and this turn's own message only once.
  const prompt = turns()[0].prompt;
  for (const want of ['waiting on the bill PR', '[Cara]: keep the clips', '[You]: Kept them; the bill is PR #4.']) assert.ok(prompt.includes(want), prompt);
  assert.equal(prompt.split('hello?').length, 2, prompt);
});

test('a minion whose creation was cut off before its worktree was recorded runs in its worktree and keeps its session (#899)', async () => {
  rmSync(seen, { force: true });
  // A restart between createTicket and setTicketDir (server.ts newMinion) left the row's cwd empty, its folder made.
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const dir = ticketWorktree(root, project.id, t.id);
  mkdirSync(dir, { recursive: true });
  store.updateTicket(t.id, { person_id: cara.id });
  const r = runner();
  r.send(t.id, 'Cara', 'one');
  await until("turns().length === 1 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 1 && store.getTicket(t.id)!.status !== 'running');
  r.send(t.id, 'Cara', 'two');
  await until("turns().length === 2 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 2 && store.getTicket(t.id)!.status !== 'running');
  const [first, second] = turns();
  assert.equal(realpathSync(first.cwd), realpathSync(dir), 'the turn runs in its own folder, not the home folder');
  assert.equal(store.getTicket(t.id)!.cwd, dir, 'the folder is recorded');
  assert.equal(second.resume, store.getTicket(t.id)!.session_id, 'the second turn resumes the first');
  assert.ok(!notes(t.id).some((n) => /fresh session/.test(n)), notes(t.id).join('\n'));
});

test("a restore that fails doesn't cost the database its copy: the turn resumes, fails, and the next one recovers", async () => {
  rmSync(seen, { force: true });
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(root, 'wt-3');
  mkdirSync(cwd);
  store.setTicketDir(t.id, cwd, null);
  store.updateTicket(t.id, { session_id: 'kept', person_id: cara.id });
  const path = join('projects', projectSlug(cwd), 'kept.jsonl');
  const text = JSON.stringify({ turn: 0 }) + '\n';
  store.putClaudeState({ path, project_id: project.id, ticket_id: t.id, size: text.length, mtime: Date.now(), data: gzipSync(text) });
  // A file where the session's folder should be: the restore can't write there.
  mkdirSync(join(hostConfig, 'projects'), { recursive: true });
  writeFileSync(join(hostConfig, 'projects', projectSlug(cwd)), '');
  const r = runner();
  r.send(t.id, 'Cara', 'one');
  await until("turns().length === 1 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 1 && store.getTicket(t.id)!.status !== 'running');
  assert.equal(turns()[0].resume, 'kept');
  // The restore ahead on a worker failed too (#612): only the turn start's own try says so, once.
  assert.equal(notes(t.id).filter((n) => n.startsWith('Could not restore the session from the database')).length, 1, notes(t.id).join('\n'));
  await until('!(r as any).lanes.busy(t.id)', () => !(r as any).lanes.busy(t.id)); // the failed turn's save
  assert.equal(store.getTicket(t.id)!.session_id, 'kept');
  assert.ok(store.getClaudeState(path), "the database's copy survives the failed turn");
  rmSync(join(hostConfig, 'projects', projectSlug(cwd)));
  r.send(t.id, 'Cara', 'two');
  await until("turns().length === 2 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 2 && store.getTicket(t.id)!.status !== 'running');
  assert.equal(turns()[1].resume, 'kept');
  assert.equal(store.getTicket(t.id)!.status, 'idle');
});

test("a big restore and save run off the event loop, and a file whose mtime only rounded up isn't written back again (#612)", async () => {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(root, 'wt-612');
  store.setTicketDir(t.id, cwd, null);
  store.updateTicket(t.id, { session_id: 'big' });
  const ticket = store.getTicket(t.id)!;
  const path = join('projects', projectSlug(cwd), 'big.jsonl');
  // 16 MB of transcript-like lines (the asserts below are about where the work runs, not how long it takes).
  const line = JSON.stringify({ type: 'assistant', text: 'x'.repeat(200) }) + '\n';
  const text = Buffer.from(line.repeat(Math.ceil(16e6 / line.length)));
  const put = () => store.putClaudeState({ path, project_id: project.id, ticket_id: t.id, size: text.length, mtime: 1_700_000_000_123, data: gzipSync(text) });
  const dir = (name: string) => join(root, `config-612-${name}`);
  const file = join(dir('ahead'), path);
  put();
  // Not written by the call itself: by the worker (test/off-thread-fs.test.ts proves no sync call on this thread, #1808).
  const ahead = restoreAhead(store, ticket, project, dir('ahead'));
  assert.equal(existsSync(file), false, 'nothing is written on the event loop');
  assert.equal(await ahead, 1);
  assert.equal(statSync(file).mtimeMs, 1_700_000_000_123);
  assert.equal(readFileSync(file).equals(text), true, 'the worker wrote the whole file');
  assert.equal(await restoreAhead(store, ticket, project, dir('ahead')), 0, 'nothing left to restore: no worker');
  assert.equal(await restoreSession(store, ticket, project, dir('ahead')), 0);
  // The save stores it again from the worker's connection, not the server's, with the same rounded mtime the restore reads.
  store.deleteClaudeState(path);
  const putOnLoop = store.putClaudeState;
  store.putClaudeState = () => assert.fail('the save wrote the row on the event loop');
  try {
    await saveSession(store, ticket, project, dir('ahead'), null);
  } finally {
    store.putClaudeState = putOnLoop;
  }
  assert.equal(gunzipSync(store.getClaudeState(path, true)!.data!).equals(text), true);
  assert.equal(store.getClaudeState(path)!.mtime, 1_700_000_000_123);
  // A file whose mtime has a fraction that rounded up when saved is the same file, not an older one.
  utimesSync(join(dir('ahead'), path), 1_700_000_000.1226, 1_700_000_000.1226);
  assert.ok(statSync(join(dir('ahead'), path)).mtimeMs < 1_700_000_000_123);
  assert.equal(await restoreAhead(store, ticket, project, dir('ahead')), 0);
  assert.equal(await restoreSession(store, ticket, project, dir('ahead')), 0);
  // An older copy is still written back.
  utimesSync(join(dir('ahead'), path), 1_700_000_000, 1_700_000_000);
  assert.equal(await restoreAhead(store, ticket, project, dir('ahead')), 1);
  store.deleteClaudeState(path);
});

test('while a turn waits for its restore, its message is saved for a restart, and a dismissal then starts no turn (#612)', async () => {
  rmSync(seen, { force: true });
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(root, 'wt-612-wait');
  mkdirSync(cwd);
  store.setTicketDir(t.id, cwd, null);
  store.updateTicket(t.id, { session_id: 'waits', person_id: cara.id });
  const text = JSON.stringify({ turn: 0 }) + '\n';
  const put = () => store.putClaudeState({ path: join('projects', projectSlug(cwd), 'waits.jsonl'), project_id: project.id, ticket_id: t.id, size: text.length, mtime: Date.now(), data: gzipSync(text) });
  put();
  const r = runner();
  r.send(t.id, 'Cara', 'one');
  // It counts as starting while it waits (#2844), with nothing launched.
  const waits = () => assert.deepEqual([runnerInsides(r).launching.shows(t.id), followed(r, t.id)], [true, false], 'the turn waits for the restore');
  waits();
  assert.deepEqual(
    store.getSetting<{ msgs?: { text: string }[] }>(`minion-queue:${t.id}`)?.msgs?.map((m) => m.text),
    ['one'],
    'a restart now would still run it',
  );
  await until("turns().length === 1 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 1 && store.getTicket(t.id)!.status !== 'running');
  assert.equal(turns()[0].resume, 'waits');
  assert.equal(store.getSetting<{ msgs?: { text: string }[] }>(`minion-queue:${t.id}`)?.msgs, undefined, 'the turn took it');
  await until('!(r as any).lanes.busy(t.id)', () => !(r as any).lanes.busy(t.id)); // its save
  // Again, with the host's copy gone, and dismissed before the restore is back.
  rmSync(join(hostConfig, 'projects', projectSlug(cwd)), { recursive: true });
  put();
  r.send(t.id, 'Cara', 'two');
  waits();
  await r.close(t.id, 'Dismissed.');
  await holds('no turn for a dismissed minion', () => turns().length === 1, { ms: 200 });
  assert.equal(turns().length, 1, 'no turn for a dismissed minion');
  assert.equal(store.getSetting(`minion-queue:${t.id}`), null, 'the dismissal noted it and cleared the queue');
  assert.equal(store.getTicket(t.id)!.status, 'closed');
});

// C1: a person's container can write its turn's stream and its own volume, so neither a session id nor a link
// found there may lead the server's reads (and the restore's writes) outside that login's Claude folder.
const hostSecret = join(root, 'hosthome', '.ssh');
mkdirSync(hostSecret, { recursive: true });
writeFileSync(join(hostSecret, 'id_key'), 'HOST SECRET');
writeFileSync(join(hostSecret, 'sess-1.jsonl'), 'HOST SECRET');
function planted(name: string, sessionId: string) {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Josh' });
  const cwd = join(root, name);
  mkdirSync(cwd);
  store.setTicketDir(t.id, cwd, null);
  store.updateTicket(t.id, { session_id: sessionId });
  return { ticket: store.getTicket(t.id)!, cwd, slugDir: join(joshPlace.configDir, 'projects', projectSlug(cwd)) };
}

test('only a session id that looks like one is taken from the stream (C1)', () => {
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Josh' });
  const r = runner();
  const line = (session_id: unknown) => (r as any).handleLine(t.id, JSON.stringify({ type: 'system', subtype: 'init', session_id }), () => {});
  for (const bad of ['../../../../hosthome/.ssh', 'a/b', '..', '--dangerously-skip-permissions', '', { a: 1 }, 7]) {
    line(bad);
    assert.equal(store.getTicket(t.id)!.session_id, null, `refused: ${JSON.stringify(bad)}`);
  }
  line('new-123');
  assert.equal(store.getTicket(t.id)!.session_id, 'new-123');
  line('0b6f4c0e-9a51-4c0e-8f0e-3d0c5a9b7e21');
  assert.equal(store.getTicket(t.id)!.session_id, '0b6f4c0e-9a51-4c0e-8f0e-3d0c5a9b7e21');
});

test('a stored session id with a path in it reaches no file (C1)', async () => {
  // As a row from before the stream's ids were checked.
  const { ticket, cwd } = planted('wt-c1-id', '../../../../hosthome/.ssh');
  assert.equal(transcriptPath(joshPlace.configDir, cwd, ticket.session_id!), null);
  assert.equal(transcriptPath(joshPlace.configDir, cwd, 'sess-1'), join(joshPlace.configDir, 'projects', projectSlug(cwd), 'sess-1.jsonl'));
  await saveSession(store, ticket, project, joshPlace.configDir, null);
  assert.deepEqual(
    store.listClaudeState(project.id, ticket.id).map((row) => row.path),
    [],
  );
});

test("a link planted in the volume isn't followed out of it, so a restore can't hand a host file back (C1)", async () => {
  // Where the transcript goes: a link to a host file.
  const a = planted('wt-c1-link', 'sess-1');
  mkdirSync(a.slugDir, { recursive: true });
  symlinkSync(join(hostSecret, 'id_key'), join(a.slugDir, 'sess-1.jsonl'));
  // The session's folder of saved tool output: a link to a host folder.
  symlinkSync(hostSecret, join(a.slugDir, 'sess-1'));
  await saveSession(store, a.ticket, project, joshPlace.configDir, null);
  assert.deepEqual(
    store.listClaudeState(project.id, a.ticket.id).map((row) => row.path),
    [],
  );
  // One level up: the scheme's folder itself is the link, so the transcript's own name is a plain file.
  const b = planted('wt-c1-dir', 'sess-1');
  symlinkSync(hostSecret, b.slugDir);
  await saveSession(store, b.ticket, project, joshPlace.configDir, null);
  assert.deepEqual(
    store.listClaudeState(project.id, b.ticket.id).map((row) => row.path),
    [],
  );
  rmSync(b.slugDir);
  assert.equal(await restoreSession(store, b.ticket, project, joshPlace.configDir), 0);
  // A real file beside them is still saved.
  const c = planted('wt-c1-real', 'sess-1');
  mkdirSync(c.slugDir, { recursive: true });
  writeFileSync(join(c.slugDir, 'sess-1.jsonl'), '{}\n');
  await saveSession(store, c.ticket, project, joshPlace.configDir, null);
  assert.deepEqual(
    store.listClaudeState(project.id, c.ticket.id).map((row) => row.path),
    [join('projects', projectSlug(c.cwd), 'sess-1.jsonl')],
  );
});

test("a memory folder that became a link out of the volume isn't read, and its stored notes aren't dropped as deleted (C1 review)", async () => {
  const d = planted('wt-c1-prune', 'sess-1');
  mkdirSync(join(d.slugDir, 'memory'), { recursive: true });
  writeFileSync(join(d.slugDir, 'sess-1.jsonl'), '{}\n');
  writeFileSync(join(d.slugDir, 'memory', 'note.md'), 'a note');
  await saveSession(store, d.ticket, project, joshPlace.configDir, null);
  const note = join('projects', projectSlug(d.cwd), 'memory', 'note.md');
  const paths = () => store.listClaudeState(project.id, d.ticket.id).map((row) => row.path);
  assert.ok(paths().includes(note));
  // The folder moves out (say into a dotfiles repo) and a link takes its place.
  rmSync(join(d.slugDir, 'memory'), { recursive: true });
  symlinkSync(hostSecret, join(d.slugDir, 'memory'));
  await saveSession(store, d.ticket, project, joshPlace.configDir, new Set(paths()));
  assert.ok(paths().includes(note), 'the stored note stays');
  assert.ok(!paths().some((p) => p.endsWith('id_key')), 'nothing behind the link was read');
  // A note that is really deleted is still dropped.
  rmSync(join(d.slugDir, 'memory'));
  mkdirSync(join(d.slugDir, 'memory'));
  await saveSession(store, d.ticket, project, joshPlace.configDir, new Set(paths()));
  assert.ok(!paths().includes(note));
});

test("a session on the server login's second account, whose folder links to the host's own, goes with a turn and into the database (#2252)", async () => {
  // As ClaudeLink.hostFolder makes it: dataDir/claude-accounts/<uid>/<n>, its projects folder a link to the host's.
  const account = hostAccountDir(join(root, 'data'), cara.id, 2);
  mkdirSync(account, { recursive: true });
  mkdirSync(join(hostConfig, 'projects'), { recursive: true });
  symlinkSync(join(hostConfig, 'projects'), join(account, 'projects'));
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Cara' });
  const cwd = join(root, 'wt-2252-account');
  mkdirSync(cwd);
  store.setTicketDir(t.id, cwd, null);
  store.updateTicket(t.id, { session_id: 'sess-938', person_id: cara.id });
  const ticket = store.getTicket(t.id)!;
  mkdirSync(join(hostConfig, 'projects', projectSlug(cwd)), { recursive: true });
  writeFileSync(join(hostConfig, 'projects', projectSlug(cwd), 'sess-938.jsonl'), '{"turn":1}\n');
  const transcript = join('projects', projectSlug(cwd), 'sess-938.jsonl');
  // What a turn on a connected machine is sent, and what the database keeps.
  assert.deepEqual(await sessionFiles(ticket, project, account), [transcript]);
  await saveSession(store, ticket, project, account, null);
  assert.deepEqual(
    store.listClaudeState(project.id, t.id).map((row) => row.path),
    [transcript],
  );
  // A person's own volume with the same link is still refused: its container could have planted it.
  const theirs = join(volume, '.claude-3');
  mkdirSync(theirs, { recursive: true });
  symlinkSync(join(hostConfig, 'projects'), join(theirs, 'projects'));
  assert.deepEqual(await sessionFiles(ticket, project, theirs), []);
});

test('a resume that fails where the turn ran starts fresh from the note, instead of leaving the minion in error (#2252)', async () => {
  rmSync(seen, { force: true });
  // The runner sees the transcript, but claude runs where it isn't (as a connected machine sent nothing).
  const away = { ...joshPlace, configDir: join(volume, '.claude-seen'), env: { ...joshPlace.env, CLAUDE_CONFIG_DIR: join(volume, '.claude-run') } };
  const t = store.createTicket({ project_id: project.id, title: 'T', permission_mode: 'default', created_by: 'Josh' });
  const cwd = join(root, 'wt-2252-away');
  mkdirSync(cwd);
  store.setTicketDir(t.id, cwd, null);
  store.updateTicket(t.id, { session_id: 'sess-away', person_id: josh.id, note: 'waiting on the merge mail' });
  mkdirSync(join(away.configDir, 'projects', projectSlug(cwd)), { recursive: true });
  writeFileSync(join(away.configDir, 'projects', projectSlug(cwd), 'sess-away.jsonl'), '{"turn":1}\n');
  const r = runner();
  r.placeFor = (uid) => (uid === josh.id ? away : { host: true });
  r.send(t.id, 'Josh', 'merged #989');
  await until("turns().length === 2 && store.getTicket(t.id)!.status !== 'running'", () => turns().length === 2 && store.getTicket(t.id)!.status !== 'running');
  const [first, second] = turns();
  assert.equal(first.resume, 'sess-away');
  assert.equal(second.resume, null, 'the rerun starts a fresh session');
  assert.match(second.prompt, /merged #989/, 'with the message it was woken by');
  assert.match(second.prompt, /waiting on the merge mail/, 'and its status note');
  const after = store.getTicket(t.id)!;
  assert.equal(after.status, 'idle');
  assert.ok(after.session_id && after.session_id !== 'sess-away', 'a new session');
  assert.ok(
    notes(t.id).some((n) => n.includes('sess-away') && /fresh session/.test(n)),
    notes(t.id).join('\n'),
  );
});
