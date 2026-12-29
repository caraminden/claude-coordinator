// Automatic use (Build 7 M5): the pooled Windows tools pick a machine with the Windows screen role and keep a minion on
// it while it can, and a GPU job with no machine named goes to an eligible machine. The picks alone, then the whole path:
// the real server, two real agents (public/machine-agent.mjs) with workspace tools, and a stand-in claude.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { bootServer, ok, REPO, stopProcs, tempRoot, until, type Booted } from './helpers.ts';
import { machineFakes } from './machine-fakes.ts';
import { pickJobMachine, WindowsPool, type JobMachine } from '../src/machine-pick.ts';

test('the pooled Windows tools take a free screen first, then keep the minion on its machine while it is eligible, busy or not', () => {
  const pool = new WindowsPool();
  const a = { id: 1, name: 'win-a', busy: 2, priority: null };
  const b = { id: 2, name: 'win-b', busy: 0, priority: null };
  assert.deepEqual(pool.pick(10, [a, b]), { machine: b, movedFrom: null }, 'the free screen, though its id is higher');
  assert.deepEqual(pool.pick(10, [a, { ...b, busy: 3 }]), { machine: { ...b, busy: 3 }, movedFrom: null }, 'busy now (its own job, maybe), it stays');
  assert.deepEqual(pool.pick(11, [a, { ...b, busy: 3 }]), { machine: a, movedFrom: null }, 'another minion gets the shorter line');
  assert.deepEqual(pool.pick(10, [a]), { machine: a, movedFrom: 2 }, 'gone: it moves and says from where');
  assert.deepEqual(pool.pick(10, [a, b]), { machine: a, movedFrom: null }, 'back again, it stays where it moved to');
  assert.equal(pool.pick(10, []), null);
  assert.deepEqual(pool.pick(10, [b]), { machine: b, movedFrom: 1 }, 'none eligible for a while forgets nothing: the move still says where from');
});

test("a new pick takes the owner's order among free screens (M6's rank), a free screen before an ordered busy one", () => {
  const pool = new WindowsPool();
  const free = (id: number, priority: number | null) => ({ id, name: `win-${id}`, busy: 0, priority });
  assert.equal(pool.pick(1, [free(1, null), free(2, 5), free(3, 2)])!.machine.id, 3, 'order 2 before 5, both before no order');
  assert.equal(pool.pick(2, [{ ...free(1, 1), busy: 1 }, free(2, null)])!.machine.id, 2, 'the first in order is busy: the free one');
  assert.equal(
    pool.pick(3, [
      { ...free(1, 1), busy: 2 },
      { ...free(2, 3), busy: 1 },
    ])!.machine.id,
    1,
    'all busy: the order still comes first',
  );
  assert.equal(pool.pick(1, [free(1, null), free(2, 5), free(3, 2), free(4, 1)])!.machine.id, 3, 'a better-ordered machine joining does not move a minion off its checkout');
});

test('a GPU job with no machine named goes to the first in order with nothing queued, then one that allows its recipe, then the shortest queue', () => {
  const m = (name: string, o: Partial<JobMachine> = {}): JobMachine => ({ id: name.length, name, priority: null, allowed: false, ahead: 0, ...o });
  assert.equal(pickJobMachine([]), null);
  assert.equal(pickJobMachine([m('first', { priority: 1, ahead: 1 }), m('idle')])!.name, 'idle', 'a free machine before a busy one higher in order: load spreads');
  assert.equal(pickJobMachine([m('later', { priority: 4 }), m('none'), m('first', { priority: 2 })])!.name, 'first', "among free ones, the owner's order");
  assert.equal(pickJobMachine([m('asks'), m('allows', { allowed: true })])!.name, 'allows', 'same order and room: no go card');
  assert.equal(pickJobMachine([m('allows', { allowed: true, ahead: 3 }), m('asks', { ahead: 1 })])!.name, 'allows', 'all busy and unordered: no go card, then the queue');
  assert.equal(pickJobMachine([m('busy', { ahead: 2 }), m('less', { ahead: 1 })])!.name, 'less');
  assert.equal(pickJobMachine([m('b'), m('a')])!.name, 'a', 'then by name');
});

const tmp = tempRoot('machine-pick-');
const root = tmp.dir;
const procs: ChildProcess[] = [];
let srv: Booted;
after(async () => {
  try {
    await srv?.settled();
  } finally {
    await stopProcs(procs);
    await tmp.teardown();
  }
});
const { mcpServer, fakeClaude, turns, startMachineAgent } = machineFakes(root, procs);
const call = async (path: string, body?: unknown, method = 'GET') => ok(await srv.call(path, body, method));

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fakeClaude }, stdout: true });
  procs.push(srv.proc);
});

/** A machine whose agent offers workspace `w`, ticked, with its Windows screen role lent to these schemes, to every turn there (a person's own machine opens only to the turns that got it at their start: the old minion's token, after its turn ended, still has to reach the next PC). */
/** toolsLent false: only its screen role is lent. boot: its agent is the copy Windows started at boot (#2416), so nobody is signed in; a copy of the agent, which keeps its install id beside it. */
async function windowsMachine(name: string, schemes: number[], toolsLent = true, boot = false, managed = false) {
  const dir = join(root, name);
  // A folder of each scheme's, named for it: only a PC with one is picked for that scheme (#2599).
  const folders = (await call('/api/projects')).filter((p: { id: number }) => schemes.includes(p.id)).map((p: { name: string }) => p.name.toLowerCase());
  mkdirSync(dir, { recursive: true });
  for (const f of folders) mkdirSync(join(dir, f), { recursive: true });
  writeFileSync(join(dir, 'machine-agent.json'), JSON.stringify({ workspaces: Object.fromEntries(folders.map((f: string) => [f, { path: join(dir, f), tasks: { hi: { run: [process.execPath, '-e', 'console.log(1)'] } } }])) }));
  const { machine, token } = await call('/api/machines', { name }, 'POST');
  const file = join(dir, 'machine-agent.mjs');
  copyFileSync(join(REPO, 'public/machine-agent.mjs'), file);
  const run = [...(boot ? ['--boot'] : []), '--config', join(dir, 'machine-agent.json'), ...(managed ? [] : ['--', process.execPath, mcpServer])];
  const start = () => startMachineAgent({ base: srv.base, token, os: { os: 'windows', name: 'Windows 11' }, run, file });
  const started = start();
  await until(`${name} to report its workspace`, async () => (await call('/api/machines')).find((m: { name: string; online: boolean; workspaces: unknown[] }) => m.name === name && (folders.length ? m.workspaces.length : m.online)));
  await call(`/api/machines/${machine.id}`, { workspace_tools: true, lend: { server: null, workspaces: folders } }, 'PATCH');
  await call(`/api/machines/${machine.id}/roles`, { role: 'screen', on: true, projects: schemes, everyone: true }, 'PATCH');
  // Its Tools role (its folders and tasks, which the pooled tools run) is what list_machines reads as "minions get it".
  if (toolsLent) await call(`/api/machines/${machine.id}/roles`, { role: 'tools', on: true, projects: schemes, everyone: true }, 'PATCH');
  return { id: machine.id as number, token: token as string, start, ...started };
}

/** Backdate when a machine was last seen, as a long connection or a long absence leaves it. */
function lastSeen(id: number, at: number) {
  const db = new DatabaseSync(join(srv.data, 'coordinator.db'), { timeout: 30_000 });
  try {
    db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(at, id);
  } finally {
    db.close();
  }
}

/** Open the pooled tools' session as this minion's turn: which machine it got, and the one it left. */
async function pooled(token: string) {
  const stream = new AbortController();
  const r = await fetch(`${srv.base}/api/machines/windows/session?server=ws`, { headers: { Authorization: `Bearer ${token}` }, signal: stream.signal });
  const got = { status: r.status, machine: r.headers.get('x-citadel-machine'), from: r.headers.get('x-citadel-moved-from'), text: r.ok ? '' : await r.text() };
  stream.abort();
  return got;
}

test('two Windows machines: a minion sticks to one and moves when it goes away; a scheme not ticked sees neither', async () => {
  const lent = await call('/api/projects', { name: 'Lent' }, 'POST');
  const other = await call('/api/projects', { name: 'Other' }, 'POST');
  const a = await windowsMachine('win-a', [lent.id]);
  await windowsMachine('win-b', [lent.id]);

  // The lent scheme's turn gets the pooled tools, which reach a machine; not the machines' own (their Tools role isn't lent).
  let before = turns().length;
  const minion = await call(`/api/projects/${lent.id}/tickets`, { message: 'windows please', machines: ['windows'] }, 'POST');
  let turn = (await until('a turn', () => turns().length > before && turns())).at(-1);
  assert.equal(turn.error, undefined);
  assert.deepEqual(Object.keys(turn.results), ['windows']);
  assert.ok(turn.results.windows.tools.includes('run_task'), JSON.stringify(turn.results.windows));
  assert.match(turn.message, /use mcp__windows first/);
  const token = turn.token as string;

  // Both screens free: the lower id, and the same one every time after.
  assert.deepEqual(await pooled(token), { status: 200, machine: 'win-a', from: null, text: '' });
  assert.deepEqual(await pooled(token), { status: 200, machine: 'win-a', from: null, text: '' });

  // A second minion starting while the first has win-a's tools open spreads to win-b, the other free screen.
  const held = new AbortController();
  const open = await fetch(`${srv.base}/api/machines/windows/session?server=ws`, { headers: { Authorization: `Bearer ${token}` }, signal: held.signal });
  assert.equal(open.headers.get('x-citadel-machine'), 'win-a');
  before = turns().length;
  await call(`/api/projects/${lent.id}/tickets`, { message: 'windows as well', machines: ['windows'] }, 'POST');
  const second = (await until('the second minion turn', () => turns().length > before && turns())).at(-1);
  assert.equal((await pooled(second.token)).machine, 'win-b');
  held.abort();

  // win-a goes away: the next session moves to win-b and says from where; then it stays there.
  a.agent.kill();
  await until('win-a offline', async () => !(await call('/api/machines')).find((m: { name: string; online: boolean }) => m.name === 'win-a').online);
  assert.deepEqual(await pooled(token), { status: 200, machine: 'win-b', from: 'win-a', text: '' });
  assert.deepEqual(await pooled(token), { status: 200, machine: 'win-b', from: null, text: '' });

  // A later turn of the same minion stays there too.
  before = turns().length;
  await call(`/api/tickets/${minion.id ?? minion.ticket.id}/messages`, { text: 'and again' }, 'POST');
  const later = (await until('its next turn', () => turns().length > before && turns())).at(-1);
  assert.notEqual(later.token, token);
  assert.deepEqual(await pooled(later.token), { status: 200, machine: 'win-b', from: null, text: '' });

  // The other scheme isn't ticked: its turn gets no Windows tools at all, and can't open the pooled ones by hand.
  before = turns().length;
  await call(`/api/projects/${other.id}/tickets`, { message: 'windows too?', machines: ['windows'] }, 'POST');
  turn = (await until('a turn', () => turns().length > before && turns())).at(-1);
  assert.deepEqual(Object.keys(turn.results), []);
  assert.doesNotMatch(turn.message, /mcp__windows/);
  const refused = await pooled(turn.token);
  assert.equal(refused.status, 503);
  assert.match(refused.text, /No Windows machine lent to Other/);
});

test('a Windows machine at the sign-in screen (its agent started at boot, #2416) takes no desktop job: it waits for someone to sign in', async () => {
  const scheme = await call('/api/projects', { name: 'Unattended' }, 'POST');
  const box = await windowsMachine('win-boot', [scheme.id], true, true);
  await until('it reads as signed out', async () => (await call('/api/machines')).find((m: { name: string; signed_out?: boolean }) => m.name === 'win-boot')?.signed_out);
  const before = turns().length;
  await call(`/api/projects/${scheme.id}/tickets`, { message: 'windows while nobody is signed in', machines: ['windows'] }, 'POST');
  const turn = (await until('a turn', () => turns().length > before && turns())).at(-1);
  // Its pooled tools can't open (as when no machine is online), and asked by hand they say why.
  assert.ok(turn.error, 'the Windows tools did not open');
  const refused = await pooled(turn.token);
  assert.equal(refused.status, 503, refused.text);
  assert.match(refused.text, /win-boot is at the Windows sign-in screen: desktop jobs wait until someone signs in/);
  box.agent.kill();
});

test("the pooled Windows tools skip a PC whose screen is lent to the scheme but whose Tools role isn't, as list_machines says", async () => {
  const lent = await call('/api/projects', { name: 'ScreenOnly' }, 'POST');
  await windowsMachine('win-screen-only', [lent.id], false);
  const before = turns().length;
  await call(`/api/projects/${lent.id}/tickets`, { message: 'windows please', machines: ['windows'] }, 'POST');
  const turn = (await until('a turn', () => turns().length > before && turns())).at(-1);
  assert.deepEqual(Object.keys(turn.results), [], 'a PC lent for its screen alone offers the scheme no Windows tools');
  const refused = await pooled(turn.token);
  assert.equal(refused.status, 503, JSON.stringify(refused));
  assert.match(refused.text, /No Windows machine lent to ScreenOnly/);
});

test('a GPU job with no machine named goes to a machine whose GPU jobs role is lent to the scheme; another scheme is refused', async () => {
  const lent = await call('/api/projects', { name: 'Gpu' }, 'POST');
  const other = await call('/api/projects', { name: 'NoGpu' }, 'POST');
  const dir = join(root, 'gpu-a');
  mkdirSync(join(dir, 'jobs'), { recursive: true });
  writeFileSync(join(dir, 'machine-agent.json'), JSON.stringify({ jobs: { dir: join(dir, 'jobs'), folders: {}, max_disk_gb: 10, gpu: true } }));
  const { machine, token } = await call('/api/machines', { name: 'gpu-a' }, 'POST');
  const gpu = startMachineAgent({ base: srv.base, token, run: ['--config', join(dir, 'machine-agent.json'), '--', process.execPath, mcpServer] });
  await until('gpu-a online', async () => (await call('/api/machines')).find((m: { name: string; online: boolean }) => m.name === 'gpu-a' && m.online));
  await call(`/api/machines/${machine.id}/roles`, { role: 'gpu', on: true, projects: [lent.id] }, 'PATCH');

  const kind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], max_limit_h: 1 };
  const queue = async (project: { id: number }, machine?: string) => {
    const before = turns().length;
    const t = await call(`/api/projects/${project.id}/tickets`, { message: 'a job' }, 'POST');
    const { token } = (await until('a turn', () => turns().length > before && turns())).at(-1);
    return fetch(`${srv.base}/api/tickets/${t.ticket?.id ?? t.id}/jobs`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, machine }) });
  };
  const queued = await until('the agent reported its jobs block', async () => {
    const r = await queue(lent);
    return r.status === 201 ? ((await r.json()) as { machine: string }) : null;
  });
  assert.equal(queued.machine, 'gpu-a');
  const named = await queue(lent, 'gpu-a');
  assert.equal(named.status, 201, 'named, as before');
  // Gone offline, it isn't eligible: a job with no machine named finds none, and is told to name one to wait for it.
  gpu.agent.kill();
  await until('gpu-a offline', async () => !(await call('/api/machines')).find((m: { name: string; online: boolean }) => m.name === 'gpu-a').online);
  const none = await queue(lent);
  assert.equal(none.status, 503);
  assert.match(await none.text(), /No machine that runs GPU jobs for Gpu is online and taking jobs \(gpu-a\)/);
  const refused = await queue(other);
  assert.equal(refused.status, 404);
  assert.match(await refused.text(), /No machine runs GPU jobs for NoGpu/);
});

test("a scheme with no folder on the PC gets one card to the PC's owner and the minion is told it's pending; a second ask adds no card (#2599)", async () => {
  const has = await call('/api/projects', { name: 'HasFolder' }, 'POST');
  const none = await call('/api/projects', { name: 'Folderless' }, 'POST');
  await call(`/api/projects/${none.id}`, { repo_url: 'https://github.com/caraminden/folderless' }, 'PATCH');
  // Managed (its config file, no command line): an agent that adds folders and their tasks when asked.
  const pc = await windowsMachine('win-folderless', [has.id], true, false, true);
  for (const role of ['screen', 'tools']) await call(`/api/machines/${pc.id}/roles`, { role, on: true, projects: [has.id, none.id], everyone: true }, 'PATCH');
  const machine = (await call('/api/machines')).find((m: { name: string }) => m.name === 'win-folderless');
  assert.deepEqual(machine.no_folder, [none.id], 'the role card names the scheme with no folder');
  const before = turns().length;
  const minion = await call(`/api/projects/${none.id}/tickets`, { message: 'windows please', machines: ['windows'] }, 'POST');
  const turn = (await until('a turn', () => turns().length > before && turns())).at(-1);
  const first = await pooled(turn.token);
  assert.equal(first.status, 409, JSON.stringify(first));
  assert.match(first.text, /win-folderless has no folder for Folderless yet/);
  assert.match(first.text, /a card to clone caraminden\/folderless there/);
  await pooled(turn.token);
  const cards = (await call(`/api/tickets/${minion.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === 'plan').map((e: { data: string }) => JSON.parse(e.data));
  assert.equal(cards.length, 1, 'one card, however often it asks');
  assert.equal(cards[0].folderAdd.repo, 'caraminden/folderless');
  assert.equal(cards[0].status, 'pending');
});

test('a PC with no folder at all is still offered for the pooled tools, so the first ask sends its owner the card; turned down on the card, the next ask sends a new one (#2599)', async () => {
  const bare = await call('/api/projects', { name: 'Bare' }, 'POST');
  await call(`/api/projects/${bare.id}`, { repo_url: 'https://github.com/caraminden/bare' }, 'PATCH');
  // Managed, with nothing lent at all: no workspace tools until a folder is ticked.
  const pc = await windowsMachine('win-bare', [], true, false, true);
  for (const role of ['screen', 'tools']) await call(`/api/machines/${pc.id}/roles`, { role, on: true, projects: [bare.id], everyone: true }, 'PATCH');
  assert.deepEqual((await call('/api/machines')).find((m: { name: string }) => m.name === 'win-bare').no_folder, [bare.id]);
  const before = turns().length;
  const minion = await call(`/api/projects/${bare.id}/tickets`, { message: 'windows please', machines: ['windows'] }, 'POST');
  const turn = (await until('a turn', () => turns().length > before && turns())).at(-1);
  const first = await pooled(turn.token);
  assert.equal(first.status, 409, JSON.stringify(first));
  assert.match(first.text, /win-bare has no folder for Bare yet/);
  const plans = async () => (await call(`/api/tickets/${minion.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === 'plan').map((e: { data: string }) => JSON.parse(e.data));
  const [card] = await plans();
  // Another member of the scheme can't clone onto Cara's PC: it's her computer and her GitHub login.
  const made = await call('/api/people', { name: 'Josh' }, 'POST');
  const joined = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'Josh-password-1' }) });
  await call(`/api/projects/${bare.id}/members`, { person: made.person.id }, 'POST');
  const josh = await fetch(`${srv.base}/api/tickets/${minion.id}/verdict`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: joined.headers.get('set-cookie')!.split(';')[0]! }, body: JSON.stringify({ planId: card.id, verdict: 'approve' }) });
  assert.equal(josh.status, 403);
  assert.match(await josh.text(), /Only Cara clones onto win-bare/);
  // Its owner turns it down: the card is rejected, and the next ask makes a new one.
  const told = turns().length;
  await call(`/api/tickets/${minion.id}/verdict`, { planId: card.id, verdict: 'revise', notes: '' }, 'POST');
  assert.equal((await plans())[0].status, 'rejected');
  // The answer starts the minion's next turn, whose token is the live one; that turn's own start may have asked first.
  const next = (await until('the turn the answer starts', () => turns().length > told && turns())).at(-1);
  assert.match((await pooled(next.token)).text, /card to clone caraminden\/bare/);
  assert.deepEqual(
    (await plans()).map((c: { status: string }) => c.status),
    ['rejected', 'pending'],
  );
});

test("a scheme's PC that has its folder and can't take it now is waited for, before and after a restart; no other PC's owner is asked to clone it (#2808)", async () => {
  const p = await call('/api/projects', { name: 'Dropped' }, 'POST');
  const filler = await call('/api/projects', { name: 'Filler' }, 'POST');
  await call(`/api/projects/${p.id}`, { repo_url: 'https://github.com/caraminden/dropped' }, 'PATCH');
  const has = await windowsMachine('win-has', [p.id], true, false, true);
  // Online with another scheme's folder only: the one PC left once win-has drops.
  const lacks = await windowsMachine('win-lacks', [filler.id], true, false, true);
  for (const role of ['screen', 'tools']) await call(`/api/machines/${lacks.id}/roles`, { role, on: true, projects: [filler.id, p.id], everyone: true }, 'PATCH');
  const before = turns().length;
  const minion = await call(`/api/projects/${p.id}/tickets`, { message: 'windows please', machines: ['windows'] }, 'POST');
  const { token } = (await until('a turn', () => turns().length > before && turns())).at(-1);
  const cards = async () => (await call(`/api/tickets/${minion.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === 'plan').length;
  const online = async (name: string) => (await call('/api/machines')).find((m: { name: string }) => m.name === name).online;
  assert.equal((await pooled(token)).machine, 'win-has');

  has.agent.kill();
  await until('win-has offline', async () => !(await online('win-has')));
  const waits = async (why: RegExp) => {
    const got = await pooled(token);
    assert.equal(got.status, 503, JSON.stringify(got));
    assert.match(got.text, why);
    assert.match(got.text, /[Tt]ry again/);
    assert.equal(await cards(), 0, 'no clone card');
  };
  await waits(/win-has.*offline/);

  // A restart, and the PC without the folder is back first.
  lacks.agent.kill();
  await srv.stop({ keepTurns: true });
  srv = await bootServer({ root, env: { CLAUDE_BIN: fakeClaude }, stdout: true });
  procs.push(srv.proc);
  const back = lacks.start();
  await until('win-lacks back', async () => (await call('/api/machines')).find((m: { name: string; workspaces: unknown[] }) => m.name === 'win-lacks').workspaces.length);
  await waits(/win-has.*offline/);

  // Both gone: still named.
  back.agent.kill();
  await until('win-lacks offline', async () => !(await online('win-lacks')));
  await waits(/win-has.*offline/);
  lacks.start();
  await until('win-lacks back again', async () => (await call('/api/machines')).find((m: { name: string; workspaces: unknown[] }) => m.name === 'win-lacks').workspaces.length);

  // Offline for over a day: it no longer counts, and the owner gets the one card.
  lastSeen(has.id, Date.now() - 25 * 3_600_000);
  const asked = await pooled(token);
  assert.equal(asked.status, 409, JSON.stringify(asked));
  assert.match(asked.text, /win-lacks has no folder for Dropped yet/);
  assert.equal(await cards(), 1);
});

test('a PC at the sign-in screen that has the folder is waited for too, not cloned around (#2808)', async () => {
  const p = await call('/api/projects', { name: 'Signin' }, 'POST');
  await call(`/api/projects/${p.id}`, { repo_url: 'https://github.com/caraminden/signin' }, 'PATCH');
  await windowsMachine('win-locked', [p.id], true, true);
  await until('it reads as signed out', async () => (await call('/api/machines')).find((m: { name: string; signed_out?: boolean }) => m.name === 'win-locked')?.signed_out);
  const lacks = await windowsMachine('win-empty', [], true, false, true);
  // The turn starts before win-empty is lent, so its own tools don't ask first.
  const before = turns().length;
  const minion = await call(`/api/projects/${p.id}/tickets`, { message: 'hello' }, 'POST');
  const { token } = (await until('a turn', () => turns().length > before && turns())).at(-1);
  for (const role of ['screen', 'tools']) await call(`/api/machines/${lacks.id}/roles`, { role, on: true, projects: [p.id], everyone: true }, 'PATCH');
  const got = await pooled(token);
  assert.equal(got.status, 503, JSON.stringify(got));
  assert.match(got.text, /win-locked is at the Windows sign-in screen/);
  assert.equal((await call(`/api/tickets/${minion.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === 'plan').length, 0);
});

test("the asker's own PC with the folder, back only after the turn started, is left for the next turn, not cloned around (#2808)", async () => {
  const p = await call('/api/projects', { name: 'Ownpc' }, 'POST');
  await call(`/api/projects/${p.id}`, { repo_url: 'https://github.com/caraminden/ownpc' }, 'PATCH');
  const before = turns().length;
  const minion = await call(`/api/projects/${p.id}/tickets`, { message: 'hello' }, 'POST');
  const { token } = (await until('a turn', () => turns().length > before && turns())).at(-1);
  const own = await windowsMachine('win-own', [p.id], true, false, true);
  const lacks = await windowsMachine('win-spare', [], true, false, true);
  for (const role of ['screen', 'tools']) {
    await call(`/api/machines/${own.id}/roles`, { role, on: true, projects: [p.id], everyone: false }, 'PATCH');
    await call(`/api/machines/${lacks.id}/roles`, { role, on: true, projects: [p.id], everyone: true }, 'PATCH');
  }
  const got = await pooled(token);
  assert.equal(got.status, 503, JSON.stringify(got));
  assert.match(got.text, /win-own is back, but only your next turn can open it/);
  assert.equal((await call(`/api/tickets/${minion.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === 'plan').length, 0);
});

test('a PC connected for days still reads as just seen, so a server crash, which sees no drop, leaves it waited for (#2808)', async () => {
  const pc = await windowsMachine('win-days', []);
  lastSeen(pc.id, Date.now() - 72 * 3_600_000);
  const r = await fetch(`${srv.base}/api/machines/send`, { method: 'POST', headers: { Authorization: `Bearer ${pc.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ beat: true }) });
  assert.ok(r.ok, String(r.status));
  const seen = (await call('/api/machines')).find((m: { id: number }) => m.id === pc.id).last_seen_at;
  assert.ok(seen > Date.now() - 3_600_000, `last seen ${seen}`);
});

/** Events off a stream, one at a time, as parsed JSON. */
async function events(path: string, token: string) {
  const stop = new AbortController();
  const r = await fetch(`${srv.base}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: stop.signal });
  assert.ok(r.ok, `${path}: ${r.status}`);
  const got: { session?: string; server?: string; message?: { id?: number; method?: string; result?: { content: { text: string }[] } } }[] = [];
  let failed: unknown;
  void (async () => {
    let text = '';
    for await (const chunk of r.body!.pipeThrough(new TextDecoderStream())) {
      const parts = (text + chunk).split('\n\n');
      text = parts.pop()!;
      for (const p of parts) if (p.startsWith('data: ')) got.push(JSON.parse(p.slice(6)));
    }
  })().catch((err) => {
    if (!stop.signal.aborted) failed = err;
  });
  return {
    /** What came so far; a broken stream throws its own error here, not a later timeout. */
    get got() {
      if (failed) throw failed;
      return got;
    },
    stop: () => stop.abort(),
  };
}

test("a minion's Windows run starts at its first ask on an idle 6-thread PC whose screen its own tools hold, and its next session still gets a screenshot; a second run waits (#3062)", async () => {
  const p = await call('/api/projects', { name: 'Roomy' }, 'POST');
  // A scripted agent, not the real one: 6 threads (4 to lend, a Windows run's size), and no load samples of the box the tests run on.
  const { machine, token: pc } = await call('/api/machines', { name: 'win-six' }, 'POST');
  const tell = async (path: string, body: object) => {
    const r = await fetch(`${srv.base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${pc}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok(r.ok, `${path}: ${r.status}`);
    return r.json();
  };
  const agent = await events('/api/machines/connect?v=2&host=win-six', pc);
  await tell('/api/machines/info', { v: 2, workspaces: [{ name: 'roomy', tasks: [{ name: 'hi', run: ['hi'] }] }], report: { host: 'win-six', os: 'windows', os_name: 'Windows 11', threads: 6, memory_gb: 16 } });
  await call(`/api/machines/${machine.id}`, { workspace_tools: true, lend: { server: null, workspaces: ['roomy'] } }, 'PATCH');
  for (const role of ['screen', 'tools']) await call(`/api/machines/${machine.id}/roles`, { role, on: true, projects: [p.id], everyone: true }, 'PATCH');
  await call(`/api/projects/${p.id}/tickets`, { message: 'a run in win-six' }, 'POST');
  const { token } = await until('its turn', () => turns().find((t: { message: string }) => t.message?.includes('a run in win-six')));

  let id = 0;
  const open = async () => {
    const s = await events('/api/machines/windows/session?server=ws', token);
    const { session } = await until('the session', () => s.got[0]);
    /** Sends a tool call, back once the PC has it or it was refused: `refused` is what the minion was told, `reply` answers as the PC. */
    const use = async (name: string, args: object = {}) => {
      const n = ++id;
      const r = await fetch(`${srv.base}/api/machines/windows/session/${session}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: { jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } } }) });
      assert.ok(r.ok, String(r.status));
      const heard = () => s.got.find((e) => e.message?.id === n)?.message?.result?.content[0].text;
      await until(`${name} to reach the PC or be refused`, () => agent.got.some((e) => e.message?.id === n) || heard());
      return { refused: heard(), reply: (text: string) => tell('/api/machines/send', { session, message: { jsonrpc: '2.0', id: n, result: { content: [{ type: 'text', text }] } } }) };
    };
    return { use, stop: s.stop };
  };
  const ask = (key: string, more = {}) => tell('/api/machines/heavy', { op: 'ask', key, label: 'hi in roomy', ...more });

  const first = await open();
  const run = await first.use('run_task', { workspace: 'roomy', task: 'hi' });
  assert.equal(run.refused, undefined);
  assert.deepEqual(await ask('aaaa1111'), { go: 'start' }, 'only its own screen is booked there');
  await run.reply('hi in roomy is still running after 50 s (job aaaa1111)');
  await first.use('run_task', { workspace: 'roomy', task: 'hi' });
  assert.deepEqual(await ask('bbbb2222'), { go: 'wait' }, "a second run waits for the first one's threads");
  await tell('/api/machines/heavy', { op: 'done', key: 'bbbb2222' });
  first.stop();
  await until('the first session to close', () => agent.got.some((e) => 'close' in e));

  const next = await open();
  assert.equal((await next.use('screenshot')).refused, undefined, 'its run is going there: a look at it takes no more room');
  next.stop();
  agent.stop();
});
