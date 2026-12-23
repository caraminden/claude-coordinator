import assert from 'node:assert/strict';
import { type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Store } from '../src/db.ts';
import { checkChanges, countLine } from '../src/memory-curator.ts';
import { memoryFolders, readFolder } from '../src/memory-files.ts';
import { agentToken, bootServer, jsonLines, stopProcs, stopTurns, until, ok, type Booted, fakeClaude, PROMPT_AND_TOKEN } from './helpers.ts';

// The memory curator (#1111) through the real server: a run proposes with propose_memory's route, the card waits in its
// chat, a member applies the ticked changes on the Memory page's routes, the run is told, and Put back undoes it.
const root = mkdtempSync(join(tmpdir(), 'memory-curator-'));
const procs: ChildProcess[] = [];
after(async () => {
  await stopProcs(procs);
  await stopTurns(root);
  rmSync(root, { recursive: true, force: true });
});

const fake = fakeClaude(root, { log: { path: join(root, 'turns.jsonl'), record: PROMPT_AND_TOKEN } });

let base = '';
const cookies: Record<string, string> = {};
let ticket: { id: number };
let project: { id: number };
let dir = '';

let srv: Booted;
const call = async (who: string, path: string, opts: { method?: string; body?: unknown } = {}) => ok(await srv.as(who === 'minion' ? { token: agentToken(srv.data, ticket.id) } : { cookie: cookies[who] })(path, opts.body || undefined, opts.method ?? 'GET'));
const turns = () => jsonLines(join(root, 'turns.jsonl'));
const idle = () => until('the turn to end', async () => (await call('Cara', `/api/tickets/${ticket.id}`)).ticket.status !== 'running');
const events = async (kind: string) => (await call('Cara', `/api/tickets/${ticket.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === kind).map((e: { data: string }) => JSON.parse(e.data));
const proposeNow = (changes: unknown) => call('minion', `/api/tickets/${ticket.id}/memory-proposal`, { method: 'POST', body: { changes } });
/** A run's proposal about notes nobody touched since it began: this file writes them after its minion exists. */
const propose = (changes: unknown) => {
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.md'))) utimesSync(join(dir, f), 1_600_000_000, 1_600_000_000);
  return proposeNow(changes);
};
/** A whole tidy saved with its card before small ones applied by themselves (#2891), as the ones waiting at that deploy were. */
const savedBefore = async (raw: unknown) => {
  const store = new Store(join(srv.data, 'coordinator.db'));
  const [folder] = memoryFolders(join(root, 'repo'), [{ label: 'server', configDir: join(root, 'claude') }]);
  const changes = checkChanges(await readFolder(folder, () => false), raw);
  const { id } = store.memoryProposals.create({ project_id: project.id, ticket_id: ticket.id, folder: folder.id, changes }).proposal;
  const plan = changes.map((c) => `- **${c.action}** \`${c.file}\`: ${c.reason}`).join('\n');
  store.addEvent(ticket.id, 'plan', { id: `memory-${id}`, status: 'pending', summary: 'Memory tidy', plan, memory: { proposal: id, project: project.id, counts: countLine(changes) } });
  return { proposal: id };
};
const decide = (id: number, apply: number[]) => call('Cara', `/api/projects/${project.id}/memory-proposals/${id}/decide`, { method: 'POST', body: { apply } });
const putBack = (id: number) => call('Cara', `/api/projects/${project.id}/memory-proposals/${id}/restore`, { method: 'POST' });
/** Notes `names`, listed in no index, each `size` characters. */
const notes = (names: string[], size = 100) => names.forEach((n) => writeFileSync(join(dir, n), 'x'.repeat(size)));
const del = (file: string) => ({ action: 'delete', file, reason: 'stale' });
// An answer wakes the run: wait for that turn to have run and ended, so its new token is the one read next.
const answered = async <T>(act: () => Promise<T>) => {
  const n = turns().length;
  const out = await act();
  await until("the answer's turn", () => turns().length > n);
  await idle();
  return out;
};
const applyMine = () => call('minion', `/api/tickets/${ticket.id}/memory-proposal/apply`, { method: 'POST', body: {} });
const verdict = (who: string, planId: string, v: string) => call(who, `/api/tickets/${ticket.id}/verdict`, { method: 'POST', body: { planId, verdict: v } });
const cardOf = async (proposal: number) => (await events('plan')).find((c: { memory?: { proposal: number } }) => c.memory?.proposal === proposal);
const proposals = () => call('Cara', `/api/projects/${project.id}/memory-proposals`);
const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
const B = '---\nname: B\ndescription: second\n---\nbeta\n';

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fake } });
  base = srv.base;
  cookies.Cara = srv.cookie;
  procs.push(srv.proc);
  project = await call('Cara', '/api/projects', { method: 'POST', body: { name: 'P' } });
  // The minion first: a repo_dir that isn't a git repo can't give it a worktree, and the routes read repo_dir per request.
  ticket = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'tidy the memory' } });
  await until('the first turn', () => turns().length >= 1);
  await idle();
  const repo = join(root, 'repo');
  const store = new Store(join(srv.data, 'coordinator.db'));
  store.db.prepare('UPDATE projects SET repo_dir = ? WHERE id = ?').run(repo, project.id);
  const [folder] = (await call('Cara', `/api/projects/${project.id}/memory-files`)).folders;
  assert.ok(folder, 'the server login has a memory folder for the scheme');
  dir = join(root, 'claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.md'), '---\nname: A\ndescription: first\n---\nalpha\n');
  writeFileSync(join(dir, 'b.md'), B);
  writeFileSync(join(dir, 'c.md'), '---\nname: C\ndescription: unindexed\n---\ngamma\n');
  writeFileSync(join(dir, 'MEMORY.md'), '- [A](a.md) — first\n- [B](b.md) — second\n');
});

test('a tidy saved before #2891 still waits whole on its card, and the run cannot apply it before an approval', async () => {
  await assert.rejects(propose([]), /400 Nothing to propose/);
  await assert.rejects(propose([{ action: 'delete', file: 'zz.md', reason: 'r' }]), /400 Change 1: there is no note zz.md/);
  await assert.rejects(call('Cara', `/api/tickets/${ticket.id}/memory-proposal`, { method: 'POST', body: { changes: [] } }), /403/);
  const before = ['a.md', 'b.md', 'c.md', 'MEMORY.md'].map(read);
  const r = await savedBefore([
    { action: 'edit', file: 'a.md', text: 'alpha and beta', reason: 'b merged in' },
    { action: 'delete', file: 'b.md', reason: 'merged into a.md' },
    { action: 'index', file: 'c.md', line: '- [C](c.md) — unindexed', reason: 'not in the index' },
  ]);
  assert.deepEqual(['a.md', 'b.md', 'c.md', 'MEMORY.md'].map(read), before, 'proposing writes nothing');
  const [card] = await events('plan');
  assert.equal(card.status, 'pending');
  assert.deepEqual(card.memory, { proposal: r.proposal, project: project.id, counts: '1 edit, 1 delete, 1 index line' });
  await assert.rejects(applyMine(), /409 Not approved/);
  assert.deepEqual(['a.md', 'b.md', 'c.md', 'MEMORY.md'].map(read), before, 'an unapproved tidy is never applied');
  const { open } = await proposals();
  assert.equal(open.id, r.proposal);
  assert.deepEqual(
    open.changes.map((c: { file: string; drifted: boolean }) => [c.file, c.drifted]),
    [
      ['a.md', false],
      ['b.md', false],
      ['c.md', false],
    ],
  );
  assert.deepEqual(open.changes[2].diff, [{ op: '+', text: '- [C](c.md) — unindexed' }]);
});

test('applying the ticked changes leaves the unticked delete, tells the run, and Put back undoes it', async () => {
  const { open } = await proposals();
  const out = await answered(() => call('Cara', `/api/projects/${project.id}/memory-proposals/${open.id}/decide`, { method: 'POST', body: { apply: [1, 3] } }));
  assert.deepEqual(
    out.changes.map((c: { outcome: string }) => c.outcome),
    ['applied', 'turned down', 'applied'],
  );
  assert.equal(read('a.md'), 'alpha and beta\n');
  assert.equal(read('b.md'), B);
  assert.equal(read('MEMORY.md'), '- [A](a.md) — first\n- [B](b.md) — second\n- [C](c.md) — unindexed\n');
  assert.equal((await events('plan'))[0].status, 'approved');
  assert.match((await events('user_message')).at(-1).text, /^Cara applied 2 of your memory changes \(1 edit, 1 index line\)\. Nothing more to do: close yourself/);
  await assert.rejects(call('Cara', `/api/projects/${project.id}/memory-proposals/${open.id}/decide`, { method: 'POST', body: { apply: [] } }), /409 Cara already decided/);
  const after = await proposals();
  assert.equal(after.open, null);
  assert.equal(after.kept[0].counts, '1 edit, 1 index line');
  await call('Cara', `/api/projects/${project.id}/memory-proposals/${open.id}/restore`, { method: 'POST' });
  assert.equal(read('a.md'), '---\nname: A\ndescription: first\n---\nalpha\n');
  assert.equal(read('MEMORY.md'), '- [A](a.md) — first\n- [B](b.md) — second\n');
  await assert.rejects(call('Cara', `/api/projects/${project.id}/memory-proposals/${open.id}/restore`, { method: 'POST' }), /409 Cara already put it back/);
  await idle();
});

test('a newer proposal supersedes the open one, and turning it all down changes nothing', async () => {
  const first = await savedBefore([{ action: 'flag', file: 'b.md', reason: 'live state: make it a pointer' }]);
  const sent = (await events('user_message')).length;
  const gone = ['w1.md', 'w2.md', 'w3.md'];
  notes(gone);
  const second = await propose([del('b.md'), ...gone.map(del)]);
  // 2ME2: the run's own earlier proposal is settled but the run isn't told to close itself (that would withdraw its new card).
  assert.equal((await events('user_message')).length, sent, 'no "close yourself" message to the run that superseded its own tidy');
  const cards = await events('plan');
  assert.equal(cards.find((c: { memory?: { proposal: number } }) => c.memory?.proposal === first.proposal).status, 'superseded');
  await assert.rejects(call('Cara', `/api/projects/${project.id}/memory-proposals/${first.proposal}/decide`, { method: 'POST', body: { apply: [] } }), /409 A newer tidy replaced this one/);
  await answered(() => call('Cara', `/api/projects/${project.id}/memory-proposals/${second.proposal}/decide`, { method: 'POST', body: { apply: [] } }));
  assert.equal(read('b.md'), B);
  assert.equal((await events('plan')).find((c: { memory?: { proposal: number } }) => c.memory?.proposal === second.proposal).status, 'rejected');
  assert.match((await events('user_message')).at(-1).text, /^Cara turned the memory tidy down; nothing on its card was applied/);
  for (const f of gone) rmSync(join(dir, f));
  await idle();
});

test('a tidy decided but whose card was never settled (a kill between) settles the card on the next press, instead of leaving buttons that 409 for good (2ME7)', async () => {
  const r = await savedBefore([{ action: 'flag', file: 'b.md', reason: 'check it' }]);
  const store = new Store(join(srv.data, 'coordinator.db'));
  assert.equal(store.memoryProposals.decide(r.proposal, { status: 'dismissed', changes: [], backup: [], by: 'Josh' }), true);
  const card = await cardOf(r.proposal);
  assert.equal(card.status, 'pending');
  await assert.rejects(verdict('Cara', card.id, 'approve'), /409 Josh already turned down this tidy/);
  assert.equal((await cardOf(r.proposal)).status, 'rejected', 'the card is settled, so its buttons are gone');
  await idle();
});

// #1803 (Cara, 2026-11-24: "We should make it something a minion can do with approval"): Approve on the card, the run applies.
test("approved on the card, the run applies the whole tidy through the page's path and is told to", async () => {
  writeFileSync(join(dir, 'd.md'), '---\nname: D\ndescription: dup\n---\ndelta\n');
  const r = await savedBefore([
    { action: 'edit', file: 'c.md', text: 'gamma, tidied', line: '- [C](c.md) — tidied', reason: 'shorter' },
    { action: 'delete', file: 'd.md', reason: 'duplicate of c.md' },
    { action: 'flag', file: 'a.md', reason: 'check it' },
  ]);
  await idle();
  const card = await cardOf(r.proposal);
  await answered(() => verdict('Cara', card.id, 'approve'));
  assert.equal(read('c.md'), '---\nname: C\ndescription: unindexed\n---\ngamma\n', 'Approve itself writes nothing: the run applies');
  assert.match((await events('user_message')).at(-1).text, /^Approved: Cara approved your memory tidy .* Call apply_memory now: it applies every change on the card, deletes too/);
  assert.equal((await proposals()).open.approved_by, 'Cara', 'the page shows it approved on the card');
  const out = await applyMine();
  assert.match(out.line, /^Applied 2 of the 2 changes Cara approved \(1 edit, 1 delete\)\.$/);
  assert.deepEqual(
    out.changes.map((c: { outcome: string }) => c.outcome),
    ['applied', 'applied', 'noted'],
  );
  assert.equal(read('c.md'), 'gamma, tidied\n');
  assert.equal(read('d.md'), null, 'Approve all deletes too (Cara, 2026-11-24: "Include deletes")');
  assert.match(read('MEMORY.md')!, /- \[C\]\(c\.md\) — tidied/);
  const after = await proposals();
  assert.equal(after.open, null);
  assert.equal(after.kept[0].id, r.proposal);
  assert.equal(after.kept[0].decided_by, 'Cara', 'the page shows it applied, decided by the approver');
  await assert.rejects(applyMine(), /409 Cara already applied this tidy/, 'never applied twice');
  await call('Cara', `/api/projects/${project.id}/memory-proposals/${r.proposal}/restore`, { method: 'POST' });
  assert.equal(read('c.md'), '---\nname: C\ndescription: unindexed\n---\ngamma\n');
  assert.equal(read('d.md'), '---\nname: D\ndescription: dup\n---\ndelta\n', 'Put back brings a delete back');
  rmSync(join(dir, 'd.md'));
});

test("a non-member's answer applies nothing, and Reject turns it down at once", async () => {
  const made = await call('Cara', '/api/people', { method: 'POST', body: { name: 'Olive' } });
  const res = await fetch(`${base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
  cookies.Olive = res.headers.get('set-cookie')!.split(';')[0];
  const r = await savedBefore([{ action: 'edit', file: 'c.md', text: 'olive was here', reason: 'r' }]);
  await idle();
  const card = await cardOf(r.proposal);
  await assert.rejects(verdict('Olive', card.id, 'approve'), /404/);
  await assert.rejects(applyMine(), /409 Not approved/);
  assert.equal((await cardOf(r.proposal)).status, 'pending');
  assert.notEqual(read('c.md'), 'olive was here\n');
  await answered(() => verdict('Cara', card.id, 'revise'));
  assert.equal((await cardOf(r.proposal)).status, 'rejected');
  assert.equal((await proposals()).open, null);
  await assert.rejects(applyMine(), /409 Cara already turned down this tidy/);
  assert.notEqual(read('c.md'), 'olive was here\n');
  await idle();
});

test('ticked on the page, then approved on the card: applied once', async () => {
  const was = read('c.md');
  const r = await savedBefore([
    { action: 'edit', file: 'c.md', text: 'once', reason: 'r' },
    { action: 'index', file: 'b.md', line: '- [B](b.md) — again', reason: 'r' },
  ]);
  await idle();
  const card = await cardOf(r.proposal);
  await answered(() => call('Cara', `/api/projects/${project.id}/memory-proposals/${r.proposal}/decide`, { method: 'POST', body: { apply: [1] } }));
  await assert.rejects(verdict('Cara', card.id, 'approve'), /409 Cara already approved this memory tidy/);
  await assert.rejects(applyMine(), /409 Cara already applied this tidy/);
  assert.equal(read('c.md'), 'once\n');
  assert.doesNotMatch(read('MEMORY.md')!, /again/, 'the unticked change stays unapplied');
  const kept = (await proposals()).kept.find((k: { id: number }) => k.id === r.proposal);
  assert.equal(kept.counts, '1 edit');
  await call('Cara', `/api/projects/${project.id}/memory-proposals/${r.proposal}/restore`, { method: 'POST' });
  assert.equal(read('c.md'), was);
  await idle();
});

test('approved on the card, then ticked on the page before the run applies: the run finds it applied', async () => {
  const r = await savedBefore([
    { action: 'edit', file: 'c.md', text: 'page first', reason: 'r' },
    { action: 'index', file: 'b.md', line: '- [B](b.md) — again', reason: 'r' },
  ]);
  await idle();
  await answered(async () => verdict('Cara', (await cardOf(r.proposal)).id, 'approve'));
  await answered(() => call('Cara', `/api/projects/${project.id}/memory-proposals/${r.proposal}/decide`, { method: 'POST', body: { apply: [1] } }));
  await assert.rejects(applyMine(), /409 Cara already applied this tidy/);
  assert.equal(read('c.md'), 'page first\n');
  assert.doesNotMatch(read('MEMORY.md')!, /again/);
  await idle();
});

test('approved on the card, then turned down on the page: the card says so and the run applies nothing', async () => {
  const r = await savedBefore([{ action: 'edit', file: 'c.md', text: 'never', reason: 'r' }]);
  await idle();
  await answered(async () => verdict('Cara', (await cardOf(r.proposal)).id, 'approve'));
  await answered(() => call('Cara', `/api/projects/${project.id}/memory-proposals/${r.proposal}/decide`, { method: 'POST', body: { apply: [] } }));
  assert.equal((await cardOf(r.proposal)).status, 'rejected', 'the card no longer says approved');
  await assert.rejects(applyMine(), /409 Cara already turned down this tidy/);
  assert.doesNotMatch(read('c.md')!, /never/);
  await idle();
});

test("a tidy moves a note to the Taskmaster's notes, which the Memory page shows as their own folder, and Put back moves it home (#2652)", async () => {
  const tm = join(dir, 'taskmaster');
  assert.equal(existsSync(tm), false, 'no Taskmaster turn has made its folder yet');
  const before = read('b.md');
  const r = await propose([{ action: 'move', file: 'b.md', reason: 'only the Taskmaster uses it' }]);
  assert.match(r.line, /^Applied by itself: 1 move\./);
  const [moved] = (await proposals()).kept;
  assert.deepEqual([moved.changes[0].to, moved.changes[0].diff], ["the Taskmaster's notes", []]);
  assert.equal(read('b.md'), null);
  assert.equal(readFileSync(join(tm, 'b.md'), 'utf8'), before);
  assert.match(readFileSync(join(tm, 'MEMORY.md'), 'utf8'), /\]\(b\.md\)/);
  assert.doesNotMatch(read('MEMORY.md')!, /b\.md/);
  const { folders } = await call('Cara', `/api/projects/${project.id}/memory-files`);
  const shown = folders.map((f: { label: string; kind: string; notes: { file: string }[] }) => [f.label, f.kind, f.notes.map((n) => n.file).includes('b.md')]);
  assert.deepEqual(shown[0], ["Minions' notes", 'minions', false]);
  assert.deepEqual(shown[1], ["The Taskmaster's notes", 'taskmaster', true]);
  // A note in the Taskmaster's folder is edited from the page by that folder's id, like any other.
  const tmFolder = folders[1];
  await call('Cara', `/api/projects/${project.id}/memory-files`, { method: 'PUT', body: { folder: tmFolder.id, file: 'b.md', text: 'edited on the page\n' } });
  assert.equal(readFileSync(join(tm, 'b.md'), 'utf8'), 'edited on the page\n');
  writeFileSync(join(tm, 'b.md'), before!);
  await call('Cara', `/api/projects/${project.id}/memory-proposals/${moved.id}/restore`, { method: 'POST' });
  assert.equal(read('b.md'), before);
  assert.match(read('MEMORY.md')!, /\]\(b\.md\)/);
  assert.equal(existsSync(join(tm, 'b.md')), false);
  await idle();
});

test("a newer tidy's word to an older run waits out a pause: it is no one's click (#2860)", async () => {
  const older = ticket;
  await savedBefore([{ action: 'flag', file: 'a.md', reason: 'older' }]);
  const store = new Store(join(srv.data, 'coordinator.db'));
  const repo = store.db.prepare('SELECT repo_dir FROM projects WHERE id = ?').get(project.id) as { repo_dir: string };
  store.db.prepare('UPDATE projects SET repo_dir = NULL WHERE id = ?').run(project.id); // `before` points it at no git repo
  const newer: { id: number } = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'tidy again' } });
  await until("the newer run's turn", async () => (await call('Cara', `/api/tickets/${newer.id}`)).ticket.status !== 'running');
  store.db.prepare('UPDATE projects SET repo_dir = ? WHERE id = ?').run(repo.repo_dir, project.id);
  await call('Cara', `/api/projects/${project.id}/pause`, { method: 'PUT', body: { paused: true } });
  const n = turns().length;
  ticket = newer;
  await propose([{ action: 'flag', file: 'b.md', reason: 'newer' }]);
  assert.equal(store.getSetting<{ paused?: unknown[] }>(`minion-queue:${older.id}`)?.paused?.length, 1);
  assert.equal(turns().length, n);
});

// #2891 (Cara, 2026-12-22, picked "Only above 3").
/** Another run's minion: made while the scheme has no repo folder, since `before` points it at no git repo. */
async function freshRun(): Promise<{ id: number }> {
  const store = new Store(join(srv.data, 'coordinator.db'));
  const repo = (repo_dir: string | null) => store.db.prepare('UPDATE projects SET repo_dir = ? WHERE id = ?').run(repo_dir, project.id);
  await call('Cara', `/api/projects/${project.id}/pause`, { method: 'PUT', body: { paused: false } });
  repo(null);
  const made: { id: number } = await call('Cara', `/api/projects/${project.id}/tickets`, { method: 'POST', body: { message: 'tidy once more' } });
  await until("the run's turn", async () => (await call('Cara', `/api/tickets/${made.id}`)).ticket.status !== 'running');
  repo(join(root, 'repo'));
  return made;
}
const D4 = ['g1.md', 'g2.md', 'g3.md', 'g4.md'];

test('3 deletes, 3 big cuts and the rest apply at once with no card, recorded as no person, and Put back undoes them', async () => {
  const cuts = ['h1.md', 'h2.md', 'h3.md'];
  notes([...D4.slice(0, 3), ...cuts]);
  const cards = (await events('plan')).length;
  const r = await propose([...D4.slice(0, 3).map(del), ...cuts.map((file) => ({ action: 'edit', file, text: 'short', reason: 'cut' })), { action: 'flag', file: 'a.md', reason: 'check it' }]);
  assert.deepEqual([r.proposal, r.href], [null, null]);
  assert.equal(r.line, 'Applied by itself: 3 edits, 3 deletes. Flagged: a.md (check it).');
  assert.equal((await events('plan')).length, cards, 'no card');
  assert.deepEqual([...D4.slice(0, 3), ...cuts].map(read), [null, null, null, 'short\n', 'short\n', 'short\n']);
  const { open, kept } = await proposals();
  assert.equal(open, null);
  assert.deepEqual([kept[0].by_itself, kept[0].decided_by, kept[0].changes.length], [true, 'Citadel', 7]);
  await assert.rejects(applyMine(), /409 Citadel already applied this tidy/);
  await putBack(kept[0].id);
  assert.deepEqual([...D4.slice(0, 3), ...cuts].map(read), Array(6).fill('x'.repeat(100)));
});

test('over the limit only the deletes and big cuts wait; the part that applied is put back alone while the rest waits', async () => {
  ticket = await freshRun();
  notes(D4);
  notes(['h1.md', 'half.md']);
  const tidy = [...D4.map(del), { action: 'edit', file: 'h1.md', text: 'short', reason: 'cut' }, { action: 'edit', file: 'half.md', text: 'y'.repeat(60), reason: 'trim' }];
  const r = await propose(tidy);
  assert.equal(r.line, 'Applied by itself: 1 edit. Waiting for a member: 1 edit, 4 deletes.');
  assert.match(r.href, /\?e=\d+$/);
  assert.equal(read('half.md'), `${'y'.repeat(60)}\n`);
  assert.deepEqual([...D4, 'h1.md'].map(read), Array(5).fill('x'.repeat(100)), 'nothing on the card is written');
  const card = await cardOf(r.proposal);
  assert.equal(card.memory.applied, '1 edit (half.md)');
  assert.match(card.plan, /\*\*edit\*\* `h1\.md` \(cut by more than half\)/);
  assert.doesNotMatch(card.plan, /half\.md/);
  const { open, kept } = await proposals();
  assert.deepEqual(
    open.changes.map((c: { file: string }) => c.file),
    [...D4, 'h1.md'],
  );
  await putBack(kept[0].id);
  assert.equal(read('half.md'), 'x'.repeat(100), 'put back while the rest waits');
  assert.equal((await proposals()).open.id, r.proposal, 'and the rest still waits');

  await answered(() => verdict('Cara', card.id, 'approve'));
  assert.match((await applyMine()).line, /^Applied 5 of the 5 changes Cara approved/);
  assert.deepEqual([...D4, 'h1.md'].map(read), [null, null, null, null, 'short\n']);
  assert.equal((await proposals()).kept[0].by_itself, undefined, 'what Cara approved is recorded as theirs');
});

test('the applied part is put back alone after the rest is approved, and the card names what was skipped and flagged', async () => {
  ticket = await freshRun();
  notes([...D4, 'half.md', 'late.md']);
  for (const f of [...D4, 'half.md']) utimesSync(join(dir, f), 1_600_000_000, 1_600_000_000);
  const r = await proposeNow([...D4.map(del), { action: 'edit', file: 'half.md', text: 'y'.repeat(60), reason: 'trim' }, { action: 'index', file: 'late.md', line: '- [Late](late.md) — late', reason: 'unlisted' }, { action: 'flag', file: 'MEMORY.md', reason: 'long line' }]);
  const card = await cardOf(r.proposal);
  assert.deepEqual([card.memory.applied, card.memory.skipped, card.memory.flagged], ['1 edit (half.md)', 'late.md (changed since)', 'MEMORY.md (long line)']);
  const part = (await proposals()).kept[0];
  await answered(() => verdict('Cara', card.id, 'approve'));
  await applyMine();
  await putBack(part.id);
  assert.equal(read('half.md'), 'x'.repeat(100));
  assert.deepEqual(D4.map(read), Array(4).fill(null), 'what was approved stays applied');
});

test('when an edit is skipped, no delete that may rest on it applies or waits, until the run sends it again', async () => {
  const merge = { action: 'edit', file: 'into.md', text: 'x'.repeat(200), reason: 'merged' };
  for (const n of [1, 4]) {
    ticket = await freshRun();
    notes([...D4, 'into.md']);
    for (const f of D4) utimesSync(join(dir, f), 1_600_000_000, 1_600_000_000);
    const r = await proposeNow([...D4.slice(0, n).map(del), merge]);
    assert.deepEqual([r.held, r.proposal, r.href], [true, null, null], `${n} deletes`);
    assert.match(r.line, /Skipped: into\.md \(changed since\)\. Held back: .*\(delete\)/);
    assert.deepEqual([...D4, 'into.md'].map(read), Array(5).fill('x'.repeat(100)));
    assert.equal((await proposals()).open, null);
  }
  const again = await propose([...D4.map(del), merge]);
  assert.equal(again.held, false);
  assert.match(again.line, /^Applied by itself: 1 edit\. Waiting for a member: 4 deletes\.$/);
});

test('a merge goes through when MEMORY.md is full: at once when its deletes make room, else its line waits on the card with them', async () => {
  const index = join(dir, 'MEMORY.md');
  const before = readFileSync(index, 'utf8');
  const add = { action: 'add', file: 'merged.md', text: 'both', line: '- [Merged](merged.md) — both', reason: 'merged' };
  const fill = () => {
    notes(D4);
    writeFileSync(index, [...D4.map((f) => `- [${f}](${f}) — one`), ...Array.from({ length: 196 }, (_, i) => `- line ${i}`)].join('\n') + '\n');
  };
  ticket = await freshRun();
  fill();
  assert.equal((await propose([...D4.slice(0, 2).map(del), add])).line, 'Applied by itself: 1 new note, 2 deletes.');
  assert.match(read('MEMORY.md')!, /\(merged\.md\)/);
  const full = read('MEMORY.md')!;
  assert.equal(full.split('\n').length - 1, 199);
  await putBack((await proposals()).kept[0].id);
  assert.deepEqual([read('merged.md'), read(D4[0])], [null, 'x'.repeat(100)]);
  assert.doesNotMatch(read('MEMORY.md')!, /\(merged\.md\)/);

  ticket = await freshRun();
  fill();
  const r = await propose([...D4.map(del), add]);
  assert.equal(r.line, 'Applied by itself: 1 new note. Waiting for a member: 4 deletes, 1 index line.');
  assert.equal(read('merged.md'), 'both\n');
  assert.doesNotMatch(read('MEMORY.md')!, /\(merged\.md\)/);
  const card = await cardOf(r.proposal);
  await answered(() => verdict('Cara', card.id, 'approve'));
  assert.match((await applyMine()).line, /^Applied 5 of the 5/);
  assert.match(read('MEMORY.md')!, /\(merged\.md\)/);
  assert.equal(read(D4[0]), null);
  // Each part's Put back undoes its own: the first takes the new note away, and the card's never writes it again.
  const [onCard, itself] = (await proposals()).kept;
  await putBack(itself.id);
  assert.equal(read('merged.md'), null);
  await putBack(onCard.id);
  assert.deepEqual([read('merged.md'), ...D4.map(read)], [null, ...Array(4).fill('x'.repeat(100))]);
  assert.doesNotMatch(read('MEMORY.md')!, /\(merged\.md\)/);
  assert.equal(read('MEMORY.md')!.split('\n').length - 1, 200);
  writeFileSync(index, before);
});

test("a run that sends its deletes in pieces meets the same limit, and another run's tidy replaces its card", async () => {
  ticket = await freshRun();
  notes([...D4, 'half.md']);
  assert.match((await propose(D4.slice(0, 3).map(del))).line, /^Applied by itself: 3 deletes\.$/);
  const waits = await propose([del(D4[3])]);
  assert.match(waits.line, /Waiting for a member: 1 delete\./);
  const [part] = (await proposals()).kept;
  const [older, oldCard] = [ticket, await cardOf(waits.proposal)];
  ticket = await freshRun();
  assert.equal((await propose([{ action: 'edit', file: 'half.md', text: 'z'.repeat(60), reason: 'trim' }])).href, null);
  assert.equal((await proposals()).open, null, 'the old tidy no longer waits, though the new one needs no card');
  const newer = ticket;
  ticket = older;
  assert.equal((await cardOf(waits.proposal)).status, 'superseded');
  assert.match((await events('user_message')).at(-1).text, /replaced this one; nothing on its card was applied/);
  await assert.rejects(verdict('Cara', oldCard.id, 'approve'), /409/);
  ticket = newer;
  assert.notEqual(read(D4[3]), null);
  await putBack(part.id);
  assert.equal(read(D4[0]), 'x'.repeat(100), 'its applied part keeps its Put back');
});

test('a note changed since the run began is skipped, never overwritten, and the rest go on', async () => {
  ticket = await freshRun();
  notes(['mine.md', 'k1.md']);
  utimesSync(join(dir, 'k1.md'), 1_600_000_000, 1_600_000_000);
  writeFileSync(join(dir, 'mine.md'), 'a minion wrote this while the run was reading');
  const r = await proposeNow([del('mine.md'), del('k1.md')]);
  assert.equal(r.line, 'Applied by itself: 1 delete. Skipped: mine.md (changed since).');
  assert.equal(read('mine.md'), 'a minion wrote this while the run was reading');
  assert.equal(read('k1.md'), null);
});
