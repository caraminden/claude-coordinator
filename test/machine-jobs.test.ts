import assert from 'node:assert/strict';
import { type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Contraptions } from '../src/contraptions.ts';
import { Store } from '../src/db.ts';
import type { MachineJob } from '../src/db-rows.ts';
import { DEFAULT_SETTINGS, hoursOpen, kindHash, MachineJobs, notTaken, pacificClock, STARTING_TIMEOUT_S, type JobKind } from '../src/machine-jobs.ts';
import { writeOffThread } from '../src/db-writer.ts';
import { MachineBalancer } from '../src/machine-balancer.ts';
import { thrown } from '../src/thrown.ts';
import { projectSharedDir } from '../src/workspace.ts';
import { bootServer, jsonLines, SECRET, stopProcs, stopTurns, until, holds, ok, zoneLabel, type Booted } from './helpers.ts';
import { fake } from './typed.ts';

// Jobs on a person's machine (#857, shared/project/specs/desktop-gpu-jobs.md): the real server, a stand-in `claude -p`
// that records each turn, and a fake machine agent on the real SSE stream that records the job messages it is sent.
const root = mkdtempSync(join(tmpdir(), 'machine-jobs-'));
const data = join(root, 'data');
mkdirSync(data, { recursive: true });
const procs: ChildProcess[] = [];
const agents: { close(): void }[] = [];
after(async () => {
  for (const a of agents) a.close();
  await stopProcs(procs);
  await stopTurns(root);
  rmSync(root, { recursive: true, force: true });
});

const fakeClaude = join(root, 'claude-fake');
writeFileSync(
  fakeClaude,
  `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).once('line', (prompt) => {
  appendFileSync(${JSON.stringify(join(root, 'turns.jsonl'))}, JSON.stringify({ prompt: JSON.parse(prompt), token: process.env.COORDINATOR_TOKEN, jobs: process.env.COORDINATOR_JOB_MACHINES ?? null }) + '\\n');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }));
  process.exit(0);
});
`,
);
chmodSync(fakeClaude, 0o755);

// Before boot: the admin, the scheme, and two contraptions homed in it.
const pre = new Store(join(data, 'coordinator.db'));
const cara = pre.createUser({ name: 'Cara', login: 'cara', admin: true });
pre.updateUser(cara.id, { server_login: 1 }); // her turns run on the server's (stand-in) login
const scheme = pre.createProject('P', null, cara.id);
const keys = new Contraptions(pre, SECRET, join(data, 'contraptions'));
for (const name of ['appa', 'appb']) keys.register({ name, title: name.toUpperCase(), port: 9100, icon: null, home_scheme: scheme.id, open_paths: '[]', default_model: null, turn_cap: null });
const KEY = (name: string) => readFileSync(join(data, 'contraptions', name, 'contraption.key'), 'utf8');

let base = '';
const cookies: Record<string, string> = {};
let ticket: { id: number; number: number; status: string };
let box: { id: number; owner_id: number };
let boxToken = '';
let agent: Agent;
const shared = projectSharedDir(data, scheme.id);

async function raw(path: string, opts: { method?: string; body?: unknown; who?: string; bearer?: string } = {}) {
  const auth = opts.bearer ? { Authorization: `Bearer ${opts.bearer}` } : opts.who === 'minion' ? { Authorization: `Bearer ${live()}` } : { Cookie: cookies[opts.who ?? 'Cara'] };
  return fetch(base + path, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: { ...auth, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}
let srv: Booted;
const call = async (who: string, path: string, body?: unknown, method?: string) => ok(await srv.as(who === 'minion' ? { token: live() } : { cookie: cookies[who] })(path, body || undefined, method));
const app = async (name: string, path: string, body?: unknown) => ok(await srv.as({ token: KEY(name) })(path, body || undefined));

const turns = () => jsonLines(join(root, 'turns.jsonl'));
const live = () =>
  turns()
    .filter((t) => t.token.startsWith(`${ticket.id}.`))
    .at(-1).token;
const idle = () => until('the turn to end', async () => (await call('Cara', `/api/tickets/${ticket.id}`)).ticket.status !== 'running');
/** A chat event's data, as the tests read the go card and the job card. */
type EventData = { id: string; job: number; stage: string; to: string; questions: { question: string; options: { label: string }[] }[]; recipe: { kind: { image: string }; inputs: unknown[]; limit_s: number } };
const events = async (kind: string): Promise<EventData[]> => (await call('Cara', `/api/tickets/${ticket.id}/events?after=0`)).filter((e: { kind: string }) => e.kind === kind).map((e: { data: string }) => JSON.parse(e.data) as EventData);
const job = (id: number) => call('Josh', `/api/jobs/${id}`);

/** A fake machine agent: its stream's messages, and its own calls with the machine's key. */
type AgentJob = { type: string; id: number; kind: unknown; limit_s: number; inputs: { name: string }[]; input_token: string };
interface Agent {
  msgs: { hello?: unknown; job?: AgentJob }[];
  jobs(type?: string): AgentJob[];
  close(): void;
  post(path: string, body: unknown): Promise<Response>;
}
async function connect(token: string, info: object): Promise<Agent> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/machines/connect?v=2&host=fake`, { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  const msgs: Agent['msgs'] = [];
  void (async () => {
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body!) {
      buf += dec.decode(chunk, { stream: true });
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const line = buf
          .slice(0, i)
          .split('\n')
          .find((l) => l.startsWith('data: '));
        if (line) msgs.push(JSON.parse(line.slice(6)));
      }
    }
  })().catch(() => {});
  await until('the hello', () => msgs.some((m) => m.hello));
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const a: Agent = { msgs, jobs: (type) => msgs.filter((m) => m.job && (!type || m.job.type === type)).map((m) => m.job!), close: () => ctrl.abort(), post };
  agents.push(a);
  assert.equal((await post('/api/machines/info', { v: 2, found: [], workspaces: [], ...info })).status, 202);
  return a;
}
const OFFER = { jobs: { folders: ['models'], max_limit_h: 12, max_disk_gb: 100, gpu: true } };
const state = (id: number, s: string, extra: object = {}) => agent.post('/api/machines/job-state', { id, state: s, run_s: 5, gpu_busy_s: 3, gpu_pct: 90, vram_mb: 4000, log_tail: 'working', ...extra });

const IMAGE = (c: string) => `ghcr.io/example/whisperx@sha256:${c.repeat(64)}`;
const KIND = { name: 'whisperx', image: IMAGE('a'), command: ['align', '/in'], reads: ['models'], gpu: true, network: false, resumable: true, max_limit_h: 2 };
const queue = (body: object) => call('minion', `/api/tickets/${ticket.id}/jobs`, { machine: 'josh-gpu', kind: KIND, ...body });
/** Answer a job's go card in the chat as `who`. */
async function answer(who: string, jobId: number, label: string) {
  const card = (await events('question')).filter((q) => q.job === jobId).at(-1);
  assert.ok(card, `job #${jobId} has a go card`);
  return call(who, `/api/tickets/${ticket.id}/answer`, { questionId: card.id, answers: [{ selected: [label] }] });
}
const hhmm = (min: number) => {
  const m = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
const hours = (open: boolean) => {
  const now = pacificClock(Date.now(), srv.zone).minutes; // the server's zone, not Pacific's (#1536)
  return call('Josh', `/api/machines/${box.id}/job-settings`, open ? { start: hhmm(now - 60), end: hhmm(now + 120) } : { start: hhmm(now + 120), end: hhmm(now + 180) }, 'PATCH');
};
/** Do something that wakes the minion, and wait for that turn to start and end: its token replaces the last one. */
async function wakes<T>(fn: () => Promise<T>): Promise<T> {
  const n = turns().length;
  const out = await fn();
  await until('the minion to be woken', () => turns().length > n);
  await idle();
  return out;
}
/** End a job as done, so the next test starts with the machine free; the minion is woken with its result. */
const finish = (id: number) =>
  wakes(async () => {
    assert.equal((await state(id, 'done', { exit_code: 0 })).status, 202);
    await until(`job #${id} to end`, async () => (await job(id)).state === 'done');
  });

before(async () => {
  srv = await bootServer({ root, env: { CLAUDE_BIN: fakeClaude, HOME: join(root, 'home') } });
  base = srv.base;
  cookies.Cara = srv.cookie;
  procs.push(srv.proc);
  for (const name of ['Josh', 'Dana']) {
    const made = await call('Cara', '/api/people', { name });
    const res = await fetch(`${base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: `${name}-password-1` }) });
    cookies[name] = res.headers.get('set-cookie')!.split(';')[0];
    await call('Cara', `/api/projects/${scheme.id}/members`, { person: made.person.id });
  }
  ({ machine: box, token: boxToken } = await call('Josh', '/api/machines', { name: 'josh-gpu' }));
  await call('Josh', `/api/machines/${box.id}`, { projects: [scheme.id] }, 'PATCH');
  agent = await connect(boxToken, OFFER);
  await hours(true);
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'chapter.wav'), 'RIFF fake audio');
  ticket = await call('Cara', `/api/projects/${scheme.id}/tickets`, { message: 'align chapter 4' });
  await until('the first turn', () => turns().length >= 1);
  await idle();
});

test("job hours wrap midnight, a one-off window opens them, and a kind's hash ignores its name", () => {
  const at = (h: number, m = 0) => Date.UTC(2026, 10, 16, h + 8, m); // Pacific standard time is UTC-8 in November
  const night = { start: '23:00', end: '08:00', until: null, paused: false };
  assert.equal(hoursOpen(night, at(23, 30)), true);
  assert.equal(hoursOpen(night, at(7, 59)), true);
  assert.equal(hoursOpen(night, at(8, 0)), false);
  assert.equal(hoursOpen(night, at(12)), false);
  assert.equal(hoursOpen({ ...night, until: at(13) }, at(12)), true, 'the one-off window opens them');
  assert.equal(hoursOpen({ ...night, start: '09:00', end: '17:00' }, at(12)), true);
  const k: JobKind = { name: 'a', image: IMAGE('a'), command: ['x'], reads: [], gpu: true, network: false, resumable: false, max_limit_s: 3600 };
  assert.equal(kindHash(k), kindHash({ ...k, name: 'b' }));
  assert.notEqual(kindHash(k), kindHash({ ...k, image: IMAGE('b') }));
  assert.notEqual(kindHash(k), kindHash({ ...k, network: true }));
});

test('only a minion whose scheme has a machine with a jobs block gets the job tools', async () => {
  assert.equal(turns()[0].jobs, 'josh-gpu');
});

test("no job.start without its owner's go: someone else's answer is refused, the owner's starts it", async () => {
  const j = await queue({ inputs: [join(shared, 'chapter.wav')] });
  assert.equal(j.state, 'needs-go');
  const card = (await events('question')).find((q) => q.job === j.id)!;
  assert.equal(card.to, 'Josh', "the card is the owner's");
  assert.deepEqual(
    card.questions[0].options.map((o) => o.label),
    ['Run in job hours', 'Run now', 'Always allow this kind', 'No'],
  );
  assert.match(card.questions[0].question, /whisperx.*josh-gpu[\s\S]*Reads models; GPU yes; network no; limit 2 h[\s\S]*chapter\.wav/);
  // The live job card sits in the chat right after the go card, and the view says whose go it needs (#859).
  const chat = await call('Cara', `/api/tickets/${ticket.id}/events?after=0`);
  const at = (kind: string) => chat.findIndex((e: { kind: string; data: string }) => e.kind === kind && JSON.parse(e.data).job === j.id);
  assert.ok(at('job') > at('question') && at('question') >= 0, 'a job event follows the go card');
  assert.equal(j.decider_id, box.owner_id);
  assert.deepEqual([card.recipe.kind.image, card.recipe.inputs, card.recipe.limit_s], [IMAGE('a'), [{ name: 'chapter.wav', size: 15 }], 7200], 'the card carries the recipe whole');
  assert.equal(JSON.parse(chat[at('job')].data).view.state, 'needs-go', 'the job event carries the view it draws from');
  assert.equal(j.ticket_number, ticket.number);
  assert.equal(typeof j.decider_id, 'number');
  await assert.rejects(answer('Dana', j.id, 'Run in job hours'), /403/);
  await assert.rejects(call('Dana', `/api/jobs/${j.id}/go`, { choice: 'now' }), /403/);
  // An admin (any Citadel scheme member) is not the owner: the go is Josh's alone (spec 6), review finding.
  await assert.rejects(answer('Cara', j.id, 'Run in job hours'), /403/);
  await assert.rejects(call('Cara', `/api/jobs/${j.id}/go`, { choice: 'now' }), /403/);
  await assert.rejects(
    raw(`/api/jobs/${j.id}/go`, { who: 'minion', body: { choice: 'now' } }).then((r) => {
      if (!r.ok) throw new Error(String(r.status));
    }),
    /403/,
  );
  assert.deepEqual(agent.jobs('job.start'), [], 'nothing starts without a go');
  await answer('Josh', j.id, 'Run in job hours');
  const [start] = (await until('job.start', () => agent.jobs('job.start').length && agent.jobs('job.start'))) as AgentJob[];
  assert.equal(start.id, j.id);
  assert.deepEqual(start.kind, { name: 'whisperx', image: IMAGE('a'), command: ['align', '/in'], reads: ['models'], gpu: true, network: false, resumable: true });
  assert.equal(start.limit_s, 7200);
  assert.equal(start.inputs[0].name, 'chapter.wav');
  // The input comes with the job's own token only.
  const input = (token: string) => fetch(`${base}/api/machines/job-input?job=${j.id}&name=chapter.wav`, { headers: { Authorization: `Bearer ${boxToken}`, 'X-Job-Token': token } });
  assert.equal((await input('wrong')).status, 403);
  assert.equal(await (await input(start.input_token)).text(), 'RIFF fake audio');
  assert.equal((await state(j.id, 'running')).status, 202);
  assert.equal((await job(j.id)).state, 'running');
  // Starting doesn't move the card; running does, once, however often the agent reports (#859, "the card follows the bottom").
  await state(j.id, 'running', { gpu_pct: 80 });
  assert.deepEqual(
    (await events('job')).filter((e) => e.job === j.id).map((e) => e.stage),
    ['waiting', 'running'],
  );
});

test('one job at a time: a second one with its go waits behind the first', async () => {
  const [running] = (await call('Josh', `/api/machines/${box.id}/jobs`)).jobs.filter((x: { state: string }) => x.state === 'running');
  const j = await queue({});
  await call('Josh', `/api/jobs/${j.id}/go`, { choice: 'hours' });
  const view = await job(j.id);
  assert.equal(view.state, 'queued');
  assert.equal(view.waits, `behind job #${running.id}`);
  assert.equal(agent.jobs('job.start').length, 1);
  // The first ending starts the second; the minion is woken with the first's result.
  await finish(running.id);
  await until('the second job.start', () => agent.jobs('job.start').some((s) => s.id === j.id));
  assert.match(JSON.stringify(turns().at(-1).prompt), new RegExp(`Job #${running.id} \\(whisperx\\) on josh-gpu is done`));
  // A report on a job that ended here is refused, and the agent is told to stop it.
  assert.equal((await state(running.id, 'running')).status, 409);
  await until('job.stop for the ended job', () => agent.jobs('job.stop').some((s) => s.id === running.id));
  await state(j.id, 'running');
  await finish(j.id);
});

test('"Always allow" is a standing go for job hours; a changed digest asks again; outside hours it waits; now always asks', async () => {
  const first = await queue({});
  await answer('Josh', first.id, 'Always allow this kind');
  await until('job.start', () => agent.jobs('job.start').some((s) => s.id === first.id));
  await state(first.id, 'running');
  await finish(first.id);
  const cards = (await events('question')).length;
  // Same recipe, a new name: no card.
  const again = await queue({ kind: { ...KIND, name: 'whisperx-2' } });
  assert.equal(again.state, 'starting', 'the machine is free and in its hours: it starts at once');
  assert.equal(again.go, 'standing');
  assert.equal((await events('question')).length, cards);
  await until('job.start', () => agent.jobs('job.start').some((s) => s.id === again.id));
  await state(again.id, 'running');
  await finish(again.id);
  // A new digest is a new recipe.
  const changed = await queue({ kind: { ...KIND, image: IMAGE('b') } });
  assert.equal(changed.state, 'needs-go');
  await wakes(() => call('Josh', `/api/jobs/${changed.id}/go`, { choice: 'no' }));
  assert.equal((await job(changed.id)).state, 'refused');
  assert.match(JSON.stringify(turns().at(-1).prompt), new RegExp(`Job #${changed.id} \\(whisperx\\) on josh-gpu was refused by Josh`));
  // Outside job hours a standing go waits; asked for now, it takes a card.
  await hours(false);
  const waits = await queue({});
  assert.equal(waits.state, 'queued');
  assert.match(waits.waits, new RegExp(`^outside job hours \\(opens \\d\\d:\\d\\d ${RegExp.escape(zoneLabel(srv.zone))}\\)$`)); // the server's zone (#1536)
  await assert.rejects(queue({ when: 'now' }), /400 when "now" needs a reason/);
  const now = await queue({ when: 'now', reason: 'Cara wants chapter 4 tonight' });
  assert.equal(now.state, 'needs-go');
  assert.ok((await events('question')).some((q) => q.job === now.id));
  const started = agent.jobs('job.start').length;
  await holds('neither starts outside hours without a run-now', () => agent.jobs('job.start').length === started, { ms: 300 });
  assert.equal(agent.jobs('job.start').length, started, 'neither starts outside hours without a run-now');
  // Run now is the owner's: then it starts.
  await assert.rejects(call('Dana', `/api/jobs/${waits.id}/run-now`, {}), /403/);
  await call('Josh', `/api/jobs/${waits.id}/run-now`, {});
  await until('the run-now start', () => agent.jobs('job.start').some((s) => s.id === waits.id));
  await wakes(() => call('Josh', `/api/jobs/${now.id}/go`, { choice: 'no' }));
});

test("only the owner (or an admin) pauses, resumes and stops; paused time is the owner's", async () => {
  const [j] = (await call('Josh', `/api/machines/${box.id}/jobs`)).jobs.filter((x: { state: string }) => x.state === 'starting');
  await state(j.id, 'running');
  for (const action of ['pause', 'resume', 'stop']) await assert.rejects(call('Dana', `/api/jobs/${j.id}/${action}`, {}), /403/);
  await assert.rejects(
    raw(`/api/jobs/${j.id}/pause`, { who: 'minion', body: {} }).then((r) => {
      if (!r.ok) throw new Error(String(r.status));
    }),
    /403/,
  );
  assert.equal((await call('Josh', `/api/jobs/${j.id}/pause`, {})).state, 'paused');
  await until('job.pause', () => agent.jobs('job.pause').some((s) => s.id === j.id));
  assert.equal((await call('Cara', `/api/jobs/${j.id}/resume`, {})).state, 'running', 'an admin may too');
  await until('job.resume', () => agent.jobs('job.resume').some((s) => s.id === j.id));
  await call('Josh', `/api/jobs/${j.id}/stop`, {});
  await until('job.stop', () => agent.jobs('job.stop').some((s) => s.id === j.id));
  await wakes(() => state(j.id, 'stopped'));
  assert.equal((await job(j.id)).state, 'stopped');
  // The job's chat card moves to 'ended' after its state is saved (the server places it, then the minion is woken): wait for it, don't read the instant the state flips.
  const stages = await until('the ended card', async () => {
    const st = (await events('job')).filter((e) => e.job === j.id).map((e) => e.stage);
    return st.at(-1) === 'ended' && st;
  });
  assert.deepEqual(stages, ['waiting', 'running', 'paused', 'running', 'ended']);
});

test("results upload under the job's and the scheme's caps", async () => {
  await hours(true);
  const j = await queue({});
  await until('job.start', () => agent.jobs('job.start').some((s) => s.id === j.id));
  await state(j.id, 'running');
  const upload = (path: string, body: string | null, length?: number) =>
    new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/machines/job-upload?job=${j.id}&${path === 'LOG' ? 'log=1' : `path=${encodeURIComponent(path)}`}`, { method: 'POST', headers: { Authorization: `Bearer ${boxToken}`, ...(length !== undefined ? { 'Content-Length': String(length) } : {}) } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
        req.destroy();
      });
      req.on('error', (err) => (thrown(err).code === 'ECONNRESET' ? undefined : reject(err)));
      if (body !== null) req.end(body);
      else req.flushHeaders();
    });
  assert.equal(await upload('words/ch4.json', '{"ok":true}'), 201);
  assert.equal(readFileSync(join(shared, 'jobs', String(j.id), 'words', 'ch4.json'), 'utf8'), '{"ok":true}');
  assert.equal(await upload('../escape.json', 'x'), 400);
  assert.equal(await upload('big.bin', null, 2 * 1024 ** 3 + 1), 413, 'over 2 GB per job, refused on its length');
  // Fill the scheme to 10 bytes under its 20 GB: a file that grows past that while streaming is refused, and nothing is kept.
  const store = new Store(join(data, 'coordinator.db'));
  const other = await queue({});
  await wakes(() => call('Josh', `/api/jobs/${other.id}/stop`, {}));
  store.db.prepare('UPDATE machine_jobs SET upload_bytes = ? WHERE id = ?').run(20 * 1024 ** 3 - 11 - 11, other.id);
  assert.equal(await upload('fits.txt', 'x'.repeat(5)), 201);
  assert.equal(await upload('over.txt', 'x'.repeat(100)), 413);
  assert.equal(existsSync(join(shared, 'jobs', String(j.id), 'over.txt')), false);
  assert.equal(await upload('LOG', 'line 1\n'.repeat(20)), 201, 'the log sits outside the result caps');
  assert.equal(await upload('LOG', null, 20 * 1024 ** 2 + 1), 413, 'under its own 20 MB cap');
  store.db.prepare('UPDATE machine_jobs SET upload_bytes = 0 WHERE id = ?').run(other.id);
  await finish(j.id);
  assert.equal(await upload('LOG', 'the whole log\n'), 201, 'the log may come once the job has ended');
  assert.equal(await upload('late.txt', 'x'), 409, 'results may not');
  assert.equal(readFileSync(join(shared, 'jobs', String(j.id), '.job.log'), 'utf8'), 'the whole log\n');
  assert.equal(store.getMachineJob(j.id)!.upload_bytes, 5 + 11, "the log doesn't count against the job");
  assert.match(JSON.stringify(turns().at(-1).prompt), new RegExp(`Job #${j.id} .*jobs/${j.id}/ in the scheme's shared folder`));
});

test('on reconnect the server reconciles: a lost job failed, one it ended is told to stop', async () => {
  const j = await queue({});
  await until('job.start', () => agent.jobs('job.start').some((s) => s.id === j.id));
  await state(j.id, 'running');
  agent.close();
  await until('the machine offline', async () => (await call('Josh', '/api/machines')).find((m: { id: number }) => m.id === box.id).status !== 'ready');
  // It comes back knowing nothing of the running job, and still running an old ended one.
  agent = await wakes(() => connect(boxToken, { ...OFFER, known_jobs: [{ id: 1, state: 'running' }] }));
  assert.equal((await job(j.id)).state, 'failed');
  assert.equal((await job(j.id)).error, 'the machine restarted');
  await until('job.stop for the old job', () => agent.jobs('job.stop').some((s) => s.id === 1));
  // One that comes back with no jobs block and an empty list knows none: its running job is lost too.
  const k = await queue({});
  await until('job.start', () => agent.jobs('job.start').some((s) => s.id === k.id));
  await state(k.id, 'running');
  agent.close();
  await until('the machine offline', async () => (await call('Josh', '/api/machines')).find((m: { id: number }) => m.id === box.id).status !== 'ready');
  // An agent from before MA1 lost its block and names no jobs at all: that says nothing about the job, which stays.
  agent = await connect(boxToken, {});
  assert.equal((await job(k.id)).state, 'running');
  agent.close();
  await until('the machine offline', async () => (await call('Josh', '/api/machines')).find((m: { id: number }) => m.id === box.id).status !== 'ready');
  agent = await wakes(() => connect(boxToken, { known_jobs: [] }));
  assert.equal((await job(k.id)).error, 'the machine restarted');
  agent.close();
  await until('the machine offline', async () => (await call('Josh', '/api/machines')).find((m: { id: number }) => m.id === box.id).status !== 'ready');
  agent = await connect(boxToken, OFFER);
});

test('a config edit that breaks the jobs block leaves a running job alone: the real agent against the real server (MA1)', async () => {
  // The real public/machine-agent.mjs on a second machine, with a stand-in podman on its PATH that keeps each
  // container as a file and logs every call; a test ends the container by writing its exit code.
  const pc = join(root, 'pc');
  const bin = join(pc, 'bin');
  const jobsDir = join(pc, 'jobs');
  const models = join(pc, 'models');
  for (const d of [bin, jobsDir, models]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(bin, 'podman'),
    `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const [cmd, ...args] = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(pc, 'podman.log'))}, JSON.stringify([cmd, ...args]) + '\\n');
const state = ${JSON.stringify(join(pc, 'container'))};
const read = () => (existsSync(state) ? readFileSync(state, 'utf8') : 'gone');
if (cmd === 'run') writeFileSync(state, 'running');
else if (cmd === 'rm') writeFileSync(state, 'gone');
else if (cmd === 'inspect') { if (read() === 'gone') process.exit(125); console.log(read().startsWith('exited') ? 'exited ' + read().split(' ')[1] : read()); }
else if (cmd === 'wait') { const t = setInterval(() => { const s = read(); if (s === 'gone') process.exit(125); if (s.startsWith('exited')) { clearInterval(t); console.log(s.split(' ')[1]); } }, 50); }
`,
  );
  chmodSync(join(bin, 'podman'), 0o755);
  const config = join(pc, 'machine-agent.json');
  const good = { jobs: { dir: jobsDir, folders: { models }, max_limit_h: 12, max_disk_gb: 1, gpu: true } };
  writeFileSync(config, JSON.stringify(good));
  const { machine: m, token } = await call('Josh', '/api/machines', { name: 'josh-pc' });
  await call('Josh', `/api/machines/${m.id}`, { projects: [scheme.id] }, 'PATCH');
  const { spawn } = await import('node:child_process');
  let out = '';
  const startAgent = () => {
    const proc = spawn(process.execPath, [join(import.meta.dirname, '..', 'public/machine-agent.mjs'), base, token, '--config', config], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MACHINES_URL: undefined, HOME: pc, CLAUDE_CONFIG_DIR: pc, PATH: `${bin}:${process.env.PATH}` },
    });
    procs.push(proc);
    proc.stdout!.on('data', (d) => (out += d));
    proc.stderr!.on('data', (d) => (out += d));
    return proc;
  };
  let proc = startAgent();
  const store = new Store(join(data, 'coordinator.db'));
  await until(
    'the agent offers jobs',
    () => store.getMachine(m.id)!.jobs !== null,
    undefined,
    () => out,
  );
  const j = await queue({ machine: 'josh-pc' });
  await answer('Josh', j.id, 'Run now');
  await until(
    'the job to run on the real agent',
    async () => (await job(j.id)).state === 'running',
    undefined,
    () => out,
  );
  // The agent restarts (an update, a reboot of WSL): it finds the job on disk and names it on connect, so the job
  // now started before this connection, the case the server's "lost" pass looks at.
  proc.kill();
  await until('the machine offline', async () => (await call('Josh', '/api/machines')).find((x: { id: number }) => x.id === m.id).status !== 'ready');
  store.updateMachine(m.id, { jobs: null });
  proc = startAgent();
  await until(
    'the agent back with its jobs block',
    () => store.getMachine(m.id)!.jobs !== null,
    undefined,
    () => out,
  );
  assert.equal((await job(j.id)).state, 'running', 'the agent named the job it found on disk');
  // The owner saves a typo: the jobs block is gone from the agent's config, and its info says so.
  writeFileSync(config, JSON.stringify({ jobs: { dir: join(pc, 'no-such-folder') } }));
  await until(
    'the agent to tell the app it has no jobs block',
    () => store.getMachine(m.id)!.jobs === null,
    undefined,
    () => out,
  );
  // Its next report is where a "lost" job's 409 makes the agent remove the container: wait for it, or for that.
  const heard = store.getMachineJob(j.id)!.live_at!;
  await until(
    "the agent's next report",
    () => store.getMachineJob(j.id)!.live_at! > heard || jsonLines(join(pc, 'podman.log')).some((a) => a[0] === 'rm'),
    undefined,
    () => out,
  );
  assert.equal((await job(j.id)).state, 'running', 'the job the agent still holds is not "lost"');
  assert.equal(readFileSync(join(pc, 'container'), 'utf8'), 'running');
  assert.ok(!jsonLines(join(pc, 'podman.log')).some((a) => a[0] === 'rm'), 'nothing removed its container');
  // Restarted on the same typo it can't look for its jobs, so it names none and none is lost (2MA5).
  proc.kill();
  await until('the machine offline again', async () => (await call('Josh', '/api/machines')).find((x: { id: number }) => x.id === m.id).status !== 'ready');
  const spoke = out.length;
  proc = startAgent();
  await until(
    'the agent back',
    () => /Connected/i.test(out.slice(spoke)),
    undefined,
    () => out.slice(spoke),
  );
  await holds('the job stays running', async () => (await job(j.id)).state === 'running', { ms: 1000 });
  writeFileSync(config, JSON.stringify(good));
  const quiet = store.getMachineJob(j.id)!.live_at!;
  await until(
    'its reports again',
    () => store.getMachineJob(j.id)!.live_at! > quiet,
    undefined,
    () => out,
  );
  // It runs to its end as it would have: the result reaches the app, the minion hears it.
  await wakes(async () => {
    writeFileSync(join(pc, 'container'), 'exited 0');
    await until(
      'the job to end done',
      async () => (await job(j.id)).state === 'done',
      undefined,
      () => out,
    );
  });
  proc.kill();
});

test("a contraption queues on its home scheme's machine, and can't read or stop another app's job", async () => {
  const j = await app('appa', '/api/contraptions/jobs', { machine: 'josh-gpu', kind: KIND, when: 'now', reason: 'render tonight' });
  assert.equal(j.state, 'needs-go');
  assert.equal(j.asked_by, 'APPA');
  assert.equal((await app('appa', `/api/contraptions/jobs/${j.id}`)).id, j.id);
  await assert.rejects(app('appb', `/api/contraptions/jobs/${j.id}`), /404/);
  await assert.rejects(app('appb', `/api/contraptions/jobs/${j.id}/stop`, {}), /404/);
  await assert.rejects(app('appa', '/api/contraptions/jobs', { machine: 'josh-gpu', kind: KIND, inputs: ['/etc/passwd'] }), /400/);
  assert.equal((await app('appa', `/api/contraptions/jobs/${j.id}/stop`, {})).state, 'stopped');
});

test('the one ask call (Plot 13 S7): queue_job and the app jobs route carry its answer, and minions and apps ask it directly', async () => {
  const front = await app('appa', '/api/contraptions/jobs', { machine: 'josh-gpu', kind: KIND, when: 'now', reason: 'one ask' });
  assert.deepEqual(front.answer, { state: 'waiting', kind: 'gpu', key: String(front.id), place: 'josh-gpu', why: "for josh-gpu's owner's go on its card" });
  const asked = await app('appb', '/api/contraptions/sched/ask', { kind: 'gpu', recipe: KIND, machine: 'josh-gpu', when: 'now', reason: 'one ask' });
  assert.deepEqual([asked.state, asked.place, asked.why], ['waiting', 'josh-gpu', "for josh-gpu's owner's go on its card"]);
  assert.equal((await app('appb', `/api/contraptions/jobs/${asked.key}`)).asked_by, 'APPB', "booked as the app's own job");
  assert.equal((await call('minion', `/api/tickets/${ticket.id}/sched/ask`, { kind: 'ci' })).state, 'refused', 'a minion asks the same call');
  await assert.rejects(app('appb', '/api/contraptions/sched/ask', { kind: 'gpu', machine: 'josh-gpu' }), /400/, 'no recipe: the body is wrong, not a refusal');
  const nowhere = await app('appb', '/api/contraptions/sched/ask', { kind: 'gpu', recipe: KIND, machine: 'no-such-pc' });
  assert.deepEqual([nowhere.state, nowhere.key], ['refused', null], 'no machine lends it: refused, nothing queued');
  await assert.rejects(app('appb', '/api/contraptions/sched/ask', { kind: 'nap' }), /400/);
  await assert.rejects(app('appb', '/api/contraptions/sched/ask', { kind: 'gpu', recipe: KIND, not_after: 5 }), /400/, 'a deadline is for builds only');
  const turn = await app('appb', '/api/contraptions/sched/ask', { kind: 'turn' });
  assert.deepEqual([turn.state, turn.why], ['refused', 'a turn is asked by the turn line when its minion is woken, not by this call']);
  const step = await app('appb', '/api/contraptions/sched/ask', { kind: 'cloud-step' });
  assert.equal(step.state, 'refused', "a cloud step is a minion's");
  const build = await app('appb', '/api/contraptions/sched/ask', { kind: 'build', what: 'cargo build' });
  assert.deepEqual([build.state, build.kind], ['off', 'build'], 'the sched-perigee switch is off here, so builds keep their slots');
  assert.equal((await app('appa', `/api/contraptions/jobs/${front.id}/stop`, {})).state, 'stopped');
  assert.equal((await app('appb', `/api/contraptions/jobs/${asked.key}/stop`, {})).state, 'stopped');
});

test('the owner removes an always-allowed kind: the next one asks again; nobody else may (#859)', async () => {
  const { kinds } = await call('Josh', `/api/machines/${box.id}/jobs`);
  const hash = kinds.find((k: { name: string }) => k.name === 'whisperx').hash;
  await assert.rejects(call('Dana', `/api/machines/${box.id}/job-kinds/${hash}`, undefined, 'DELETE'), /403/);
  assert.deepEqual(await call('Josh', `/api/machines/${box.id}/job-kinds/${hash}`, undefined, 'DELETE'), { ok: true });
  assert.equal(
    (await call('Josh', `/api/machines/${box.id}/jobs`)).kinds.some((k: { hash: string }) => k.hash === hash),
    false,
  );
  await assert.rejects(call('Josh', `/api/machines/${box.id}/job-kinds/${hash}`, undefined, 'DELETE'), /404/);
  const asks = await queue({});
  assert.equal(asks.state, 'needs-go', 'no standing go any more');
  await wakes(() => call('Josh', `/api/jobs/${asks.id}/go`, { choice: 'no' }));
});

test("a GPU job waits while its machine's GPU role has failed its Set up, and starts once it is green (Cara, 2026-11-29)", () => {
  const dir = join(root, 'failed-setup');
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  const owner = store.createUser({ name: 'Owner', login: 'owner' });
  const p = store.createProject('U', null, owner.id);
  const id0 = store.createMachine('gpu-box', 'x', 'Owner', owner.id).id;
  store.updateMachine(id0, { jobs: JSON.stringify({ folders: [], max_limit_h: 12, max_disk_gb: null, gpu: true }) });
  store.setMachineRole(id0, 'gpu', { on: true, projects: [p.id], setup: { run: { ok: false, steps: [{ text: 'No NVIDIA GPU answered', state: 'fail' }] } } });
  const sent: { type: string }[] = [];
  const jobs = new MachineJobs({ store, send: (_m, msg) => (sent.push(msg), true), online: () => true, broadcast() {}, postCard: () => null, settleCard() {}, wake() {}, note() {}, resultsDir: (j) => join(dir, 'jobs', String(j.id)) });
  const kind: JobKind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], reads: [], gpu: true, network: false, resumable: true, max_limit_s: 3600 };
  const j = jobs.queue({ machine: store.getMachine(id0)!, projectId: p.id, ticketId: null, contraptionId: null, askedBy: 'test', kind, inputs: [], limitS: 600, when: 'now', reason: 'a test' });
  jobs.decide(j.id, 'now', { uid: owner.id, name: 'Owner', admin: false });
  assert.deepEqual(
    sent.filter((m) => m.type === 'job.start'),
    [],
    'nothing starts on a failed Set up',
  );
  store.setMachineRole(id0, 'gpu', { setup: { run: { ok: true, steps: [] } } });
  jobs.pump(id0);
  assert.equal(sent.filter((m) => m.type === 'job.start').length, 1);
  store.db.close();
});

test("its owner's lending hours, battery and metered connection hold a new GPU job, never a running one; their own Run now passes the hours (F4)", () => {
  const dir = join(root, 'manners');
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  const owner = store.createUser({ name: 'Owner', login: 'owner' });
  const who = { uid: owner.id, name: 'Owner', admin: false };
  const p = store.createProject('U', null, owner.id);
  const id0 = store.createMachine('gpu-box', 'x', 'Owner', owner.id).id;
  store.updateMachine(id0, { jobs: JSON.stringify({ folders: [], max_limit_h: 12, max_disk_gb: null, gpu: true }), job_settings: JSON.stringify({ ...DEFAULT_SETTINGS, start: '00:00', end: '00:00' }) });
  const sent: { type: string; id?: number }[] = [];
  let held: (runNow: boolean) => string | null = () => 'on battery';
  const jobs = new MachineJobs({ store, send: (_m, msg) => (sent.push(msg), true), online: () => true, broadcast() {}, postCard: () => null, settleCard() {}, wake() {}, note() {}, resultsDir: (j) => join(dir, 'jobs', String(j.id)), held: (_id, runNow) => held(runNow) });
  const m = () => store.getMachine(id0)!;
  const kind: JobKind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], reads: [], gpu: true, network: false, resumable: true, max_limit_s: 3600 };
  const j = jobs.queue({ machine: m(), projectId: p.id, ticketId: null, contraptionId: null, askedBy: 'test', kind, inputs: [], limitS: 600, when: 'hours', reason: '' });
  jobs.decide(j.id, 'hours', who);
  assert.equal(sent.length, 0, 'on battery: it waits');
  assert.equal(jobs.view(store.getMachineJob(j.id)!).waits, 'machine on battery');
  // Only the hours are closed: the owner's Run now passes them, as it passes job hours.
  held = (runNow) => (runNow ? null : 'outside its lending hours (lending again at 22:00 PST)');
  jobs.tickAll();
  assert.equal(jobs.view(store.getMachineJob(j.id)!).waits, 'machine outside its lending hours (lending again at 22:00 PST)');
  jobs.runNow(j.id, who);
  assert.equal(sent.at(-1)?.type, 'job.start');
  jobs.report(m(), { id: j.id, state: 'running', run_s: 0 });
  // Held again while it runs: nothing pauses or stops it.
  held = () => 'on a metered connection';
  jobs.tickAll();
  assert.equal(sent.at(-1)?.type, 'job.start');
  assert.equal(store.getMachineJob(j.id)!.state, 'running');
});

test('on the clock: hours pause and resume a job, a late "running" keeps the pause, the limit stops it, old results are swept', async () => {
  const dir = join(root, 'clock');
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  const owner = store.createUser({ name: 'Owner', login: 'owner' });
  const who = { uid: owner.id, name: 'Owner', admin: false };
  const p = store.createProject('U', null, owner.id);
  const id0 = store.createMachine('gpu-box', 'x', 'Owner', owner.id).id;
  store.updateMachine(id0, { jobs: JSON.stringify({ folders: [], max_limit_h: 12, max_disk_gb: null, gpu: true }) });
  let t = Date.now();
  const sent: { type: string; id?: number }[] = [];
  const cards: { questions: { question: string }[] }[] = [];
  const jobs = new MachineJobs({
    store,
    send: (_m, msg) => (sent.push(msg), true),
    online: () => true,
    broadcast() {},
    postCard: (_j, c) => (cards.push(c), null),
    settleCard() {},
    wake() {},
    note() {},
    resultsDir: (j) => join(dir, 'jobs', String(j.id)),
    now: () => t,
  });
  const m = () => store.getMachine(id0)!;
  const setHours = (open: boolean) => {
    const now = pacificClock(t).minutes;
    store.updateMachine(id0, { job_settings: JSON.stringify({ ...DEFAULT_SETTINGS, ...(open ? { start: hhmm(now - 60), end: hhmm(now + 120) } : { start: hhmm(now + 120), end: hhmm(now + 180) }) }) });
  };
  const last = () => sent.at(-1)!;
  const kind: JobKind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], reads: [], gpu: true, network: false, resumable: true, max_limit_s: 3600 };
  setHours(true);
  const j = jobs.queue({ machine: m(), projectId: p.id, ticketId: null, contraptionId: null, askedBy: 'test', kind, inputs: [], limitS: 600, when: 'hours', reason: '' });
  jobs.decide(j.id, 'hours', who);
  assert.equal(last().type, 'job.start');
  jobs.report(m(), { id: j.id, state: 'running', run_s: 0 });

  // Hours close: paused by the hours; a "running" sent before the agent got job.pause doesn't undo that.
  setHours(false);
  jobs.tickAll();
  assert.deepEqual(last(), { type: 'job.pause', id: j.id });
  jobs.report(m(), { id: j.id, state: 'running', run_s: 10 });
  jobs.report(m(), { id: j.id, state: 'paused', run_s: 10 });
  assert.deepEqual([store.getMachineJob(j.id)!.state, store.getMachineJob(j.id)!.paused_by], ['paused', 'hours']);
  // Hours open: resumed.
  setHours(true);
  jobs.tickAll();
  assert.deepEqual(last(), { type: 'job.resume', id: j.id });
  assert.equal(store.getMachineJob(j.id)!.state, 'running');
  // The owner's Resume outside hours sticks: it runs now.
  setHours(false);
  jobs.tickAll();
  assert.equal(store.getMachineJob(j.id)!.paused_by, 'hours');
  jobs.resume(j.id, who);
  jobs.tickAll();
  assert.deepEqual([store.getMachineJob(j.id)!.state, store.getMachineJob(j.id)!.go], ['running', 'now']);

  // Past its 10 min limit and the 2 min grace, the server stops it itself.
  jobs.report(m(), { id: j.id, state: 'running', run_s: 600 + 119 });
  assert.equal(last().type, 'job.resume', 'inside the grace it runs on');
  jobs.report(m(), { id: j.id, state: 'running', run_s: 600 + 121 });
  assert.deepEqual(last(), { type: 'job.stop', id: j.id });
  jobs.report(m(), { id: j.id, state: 'stopped', run_s: 721 });
  assert.match(store.getMachineJob(j.id)!.error ?? '', /over its 10 min limit/);

  // Results are kept 14 days from when the job ended, then deleted here.
  mkdirSync(join(dir, 'jobs', String(j.id)), { recursive: true });
  writeFileSync(join(dir, 'jobs', String(j.id), 'out.json'), '{}');
  t += 13 * 24 * 3600_000;
  await jobs.sweep();
  assert.ok(existsSync(join(dir, 'jobs', String(j.id), 'out.json')), 'kept at 13 days');
  t += 2 * 24 * 3600_000;
  await jobs.sweep();
  assert.equal(existsSync(join(dir, 'jobs', String(j.id))), false, 'swept at 15 days');
  assert.ok(store.getMachineJob(j.id)!.swept_at);

  // A card's 500 characters: a long reason and command give way, never what it reads, GPU, network or the image.
  jobs.queue({ machine: m(), projectId: p.id, ticketId: null, contraptionId: null, askedBy: 'test', kind: { ...kind, command: ['python', 'x'.repeat(900)] }, inputs: [], limitS: 600, when: 'now', reason: 'r'.repeat(200) });
  const q: string = cards.at(-1)!.questions[0].question;
  assert.ok(q.length <= 500, `${q.length} characters`);
  assert.match(q, /Reads none of your folders; GPU yes; network no; limit 10 min/);
  assert.match(q, new RegExp(`Image docker\\.io/x/y@sha256:a{64}`));
  assert.match(q, /Command python x+…/);
  assert.match(q, /\nInputs none$/, 'the inputs line stays, cut to fit if it must');
  store.db.close();
});

test("with the DB writes behind on their worker, a job's card still moves for each state it reaches (main red, Nov 21)", async () => {
  // A loaded box: every write waits 200 ms on the worker, past the 50 ms a read waits for it. The card for a state
  // must still follow the write of that state, not a read that gave up and saw the one before.
  const dir = join(root, 'slow-writes');
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  const w = writeOffThread(store, { delayMs: 200 })!;
  try {
    const owner = store.createUser({ name: 'Owner', login: 'owner' });
    const who = { uid: owner.id, name: 'Owner', admin: false };
    const p = store.createProject('W', null, owner.id);
    const t = store.createTicket({ project_id: p.id, title: 'a minion', permission_mode: 'default', created_by: 'owner' });
    const id0 = store.createMachine('gpu-box', 'x', 'Owner', owner.id).id;
    store.updateMachine(id0, { jobs: JSON.stringify({ folders: [], max_limit_h: 12, max_disk_gb: null, gpu: true }) });
    w.drain();
    const stages: string[] = [];
    const jobs = new MachineJobs({
      store,
      send: () => true,
      online: () => true,
      broadcast() {},
      postCard: () => null,
      settleCard() {},
      wake() {},
      note() {},
      placed: (_j, stage) => stages.push(stage),
      resultsDir: (j) => join(dir, 'jobs', String(j.id)),
    });
    const m = () => store.getMachine(id0)!;
    const kind: JobKind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], reads: [], gpu: true, network: false, resumable: true, max_limit_s: 3600 };
    const j = jobs.queue({ machine: m(), projectId: p.id, ticketId: t.id, contraptionId: null, askedBy: 'test', kind, inputs: [], limitS: 600, when: 'now', reason: 'now' });
    assert.equal(jobs.decide(j.id, 'now', who).state, 'starting');
    jobs.report(m(), { id: j.id, state: 'running', run_s: 1 });
    assert.equal(jobs.pause(j.id, who).state, 'paused');
    assert.equal(jobs.resume(j.id, who).state, 'running');
    jobs.report(m(), { id: j.id, state: 'stopped', run_s: 2 });
    assert.deepEqual(stages, ['waiting', 'running', 'paused', 'running', 'ended']);
  } finally {
    await w.stop();
    store.db.close();
  }
});

test('the wake names results the server did not take, with where they are on the machine (MA3)', () => {
  const job = fake<MachineJob>({
    id: 7,
    outputs: JSON.stringify([
      { path: 'a.json', size: 1, uploaded: true },
      { path: 'huge.bin', size: 9, uploaded: false, why: 'HTTP 413: over the cap' },
    ]),
  });
  const line = notTaken(job, 'gpu-box');
  assert.match(line, /huge\.bin \(HTTP 413: over the cap\)/);
  assert.match(line, /gpu-box, in job folder 7\/out\//);
  assert.doesNotMatch(line, /a\.json/);
  assert.equal(notTaken(fake<MachineJob>({ id: 8, outputs: JSON.stringify([{ path: 'a', size: 1, uploaded: true }]) }), 'gpu-box'), '');
});

test('a failed pause on the machine shows as running with why; a job silent in "starting" fails and frees the queue (MA2, MA8)', () => {
  const dir = join(root, 'ma8');
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  const owner = store.createUser({ name: 'Owner', login: 'owner' });
  const who = { uid: owner.id, name: 'Owner', admin: false };
  const p = store.createProject('U', null, owner.id);
  const id0 = store.createMachine('gpu-box', 'x', 'Owner', owner.id).id;
  store.updateMachine(id0, { jobs: JSON.stringify({ folders: [], max_limit_h: 12, max_disk_gb: null, gpu: true }) });
  let t = Date.now();
  const sent: { type: string; id?: number }[] = [];
  const woke: string[] = [];
  const jobs = new MachineJobs({
    store,
    send: (_m, msg) => (sent.push(msg), true),
    online: () => true,
    broadcast() {},
    postCard: () => null,
    settleCard() {},
    wake: (_t, text) => woke.push(text),
    note() {},
    resultsDir: (j) => join(dir, 'jobs', String(j.id)),
    now: () => t,
  });
  const m = () => store.getMachine(id0)!;
  const kind: JobKind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], reads: [], gpu: true, network: false, resumable: false, max_limit_s: 3600 };
  const ticket = store.createTicket({ project_id: p.id, title: 'asker', permission_mode: 'default', created_by: 'owner' }).id;
  const queue = () => jobs.queue({ machine: m(), projectId: p.id, ticketId: ticket, contraptionId: null, askedBy: 'test', kind, inputs: [], limitS: 600, when: 'now', reason: 'test' });
  const a = queue();
  jobs.decide(a.id, 'now', who);
  jobs.report(m(), { id: a.id, state: 'running', run_s: 0 });
  jobs.pause(a.id, who);
  jobs.report(m(), { id: a.id, state: 'running', run_s: 5, pause_failed: 'podman pause failed: state improper' });
  assert.equal(store.getMachineJob(a.id)!.state, 'running');
  const failedPause = () => jobs.view(store.getMachineJob(a.id)!).pause_failed;
  assert.match(failedPause() ?? '', /state improper/);
  assert.equal(store.getMachineJob(a.id)!.error, null, 'error means a stop was asked');
  jobs.report(m(), { id: a.id, state: 'running', run_s: 6 });
  assert.match(failedPause() ?? '', /state improper/, 'the next report keeps it');
  sent.length = 0;
  jobs.reconcile(m(), [{ id: a.id, state: 'running' }], t);
  assert.deepEqual(
    sent.filter((s) => s.type === 'job.stop'),
    [],
    'a reconnect after a failed pause leaves the job running (2MA1)',
  );
  jobs.pause(a.id, who);
  jobs.report(m(), { id: a.id, state: 'paused', run_s: 7 });
  assert.equal(failedPause(), null, 'a pause that took clears it');
  jobs.resume(a.id, who);
  jobs.report(m(), { id: a.id, state: 'running', run_s: 8, pause_failed: 'podman pause failed: again' });
  jobs.report(m(), { id: a.id, state: 'done', run_s: 9 });
  assert.equal(failedPause(), null, 'a finished job keeps no stale pause failure');

  const over = queue();
  jobs.decide(over.id, 'now', who);
  jobs.report(m(), { id: over.id, state: 'running', run_s: 0 });
  jobs.pause(over.id, who);
  jobs.report(m(), { id: over.id, state: 'running', run_s: 5, pause_failed: 'podman pause failed' });
  sent.length = 0;
  jobs.report(m(), { id: over.id, state: 'running', run_s: 100_000 });
  assert.ok(
    sent.some((s) => s.type === 'job.stop' && s.id === over.id),
    'the limit still stops a job whose pause failed (2MA1)',
  );
  sent.length = 0;
  jobs.reconcile(m(), [{ id: over.id, state: 'running' }], t);
  assert.ok(
    sent.some((s) => s.type === 'job.stop' && s.id === over.id),
    'a lost stop is sent again',
  );
  jobs.report(m(), { id: over.id, state: 'stopped', run_s: 100_001 });
  assert.match(store.getMachineJob(over.id)!.error ?? '', /limit/, 'it ends with the reason it was stopped');

  const b = queue();
  jobs.decide(b.id, 'now', who);
  assert.equal(store.getMachineJob(b.id)!.state, 'starting');
  const c = queue();
  jobs.decide(c.id, 'now', who);
  assert.equal(store.getMachineJob(c.id)!.state, 'queued');
  t += STARTING_TIMEOUT_S * 1000 - 1000;
  jobs.tickAll();
  assert.equal(store.getMachineJob(b.id)!.state, 'starting', 'inside the timeout it waits');
  t += 2000;
  jobs.tickAll();
  assert.equal(store.getMachineJob(b.id)!.state, 'failed');
  assert.ok(sent.some((x) => x.type === 'job.stop' && x.id === b.id));
  assert.ok(
    woke.some((w) => w.includes(`Job #${b.id}`) && /starting/.test(w)),
    'the minion that asked is told',
  );
  assert.equal(store.getMachineJob(c.id)!.state, 'starting', 'the next job starts');
  store.db.close();
});

// Build 7 M6 (Josh, 2026-11-25, "Its size to be free"): a GPU job waits while the machine's turns hold its threads.
test('a GPU job with its go waits for its size on a busy machine, starts as turns end, and frees it when it ends', () => {
  const dir = join(root, 'balance');
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  try {
    const owner = store.createUser({ name: 'Owner', login: 'owner' });
    const who = { uid: owner.id, name: 'Owner', admin: false };
    const p = store.createProject('B', null, owner.id);
    const t = store.createTicket({ project_id: p.id, title: 'a minion', permission_mode: 'default', created_by: 'owner' });
    const id0 = store.createMachine('gpu-box', 'x', 'Owner', owner.id).id;
    store.updateMachine(id0, { jobs: JSON.stringify({ folders: [], max_limit_h: 12, max_disk_gb: null, gpu: true }) });
    let running = 4;
    const freed: number[][] = [];
    const none = { workers: null, turnThreads: null, ciThreads: null };
    // 12 threads: four turns of 3 fill it; the GPU job's 4 are free once two end.
    const b = new MachineBalancer({ machines: () => [id0], input: () => ({ threads: 12, caps: none, ship: false, ciWaiting: 0, running }), changed: (ids) => void freed.push(ids), now: () => Date.now() });
    const jobs = new MachineJobs({ store, send: () => true, online: () => true, broadcast() {}, postCard: () => null, settleCard() {}, wake() {}, note() {}, resultsDir: (j) => join(dir, 'jobs', String(j.id)), room: (m, job) => b.ask(m, job), freed: (m, keep) => b.release(m, 'gpu:', keep) });
    const m = () => store.getMachine(id0)!;
    const kind: JobKind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], reads: [], gpu: true, network: false, resumable: true, max_limit_s: 3600 };
    const j = jobs.queue({ machine: m(), projectId: p.id, ticketId: t.id, contraptionId: null, askedBy: 'test', kind, inputs: [], limitS: 600, when: 'now', reason: 'now' });
    assert.equal(jobs.decide(j.id, 'now', who).state, 'queued', 'four turns hold the threads');
    assert.equal(b.plan(id0)!.workers, 2, 'no new turn while it waits: its 4 threads kept');
    running = 2;
    jobs.pump(id0);
    assert.equal(store.getMachineJob(j.id)!.state, 'starting');
    jobs.report(m(), { id: j.id, state: 'running', run_s: 1 });
    assert.equal(b.plan(id0)!.workers, 2, 'running, it holds its 4 threads');
    jobs.report(m(), { id: j.id, state: 'done', run_s: 2 });
    jobs.pump(id0);
    assert.equal(b.plan(id0)!.workers, 4, 'its size is free again');
    assert.deepEqual(freed.at(-1), [id0]);
  } finally {
    store.db.close();
  }
});
