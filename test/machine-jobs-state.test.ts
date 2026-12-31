import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA_HISTORY, Store } from '../src/db.ts';
import { DEFAULT_SETTINGS, MachineJobs, pacificClock, storedSettings, type JobKind } from '../src/machine-jobs.ts';
import type { AgentJobMessage } from '../src/machine-jobs.ts';
import { tempRoot } from './helpers.ts';

// Where a job's state on the server and on its machine could part (#1956, 2MA3 to 2MA9), with the server's queue alone.
const tmp = tempRoot('machine-jobs-state');
const stores: Store[] = [];
after(async () => {
  for (const s of stores) s.db.close();
  await tmp.teardown();
});
let n = 0;
function world() {
  const dir = tmp.path(`w${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, 'coordinator.db'));
  stores.push(store);
  const owner = store.createUser({ name: 'Owner', login: 'owner' });
  const who = { uid: owner.id, name: 'Owner', admin: false };
  const p = store.createProject('U', null, owner.id);
  const box = store.createMachine('gpu-box', 'x', 'Owner', owner.id).id;
  store.updateMachine(box, { jobs: JSON.stringify({ folders: [], max_limit_h: 12, max_disk_gb: null, gpu: true }) });
  const clock = { t: Date.now() };
  const sent: AgentJobMessage[] = [];
  const woke: string[] = [];
  const cards: object[] = [];
  const settled: string[] = [];
  const gone = { on: false };
  const busy = { held: false, full: false };
  const jobs = new MachineJobs({
    store,
    send: (_m, msg) => (sent.push(msg), true),
    online: () => true,
    removing: () => gone.on,
    held: () => (busy.held ? 'lending hours' : null),
    room: () => !busy.full,
    broadcast() {},
    postCard: (_j, c) => (cards.push(c), { ticket: 1, question: `q${cards.length}` }),
    settleCard: (_c, _by, text) => void settled.push(text),
    wake: (_t, text) => void woke.push(text),
    note() {},
    resultsDir: (j) => join(dir, 'jobs', String(j.id)),
    now: () => clock.t,
  });
  const ticket = store.createTicket({ project_id: p.id, title: 'asker', permission_mode: 'default', created_by: 'owner' } as Parameters<Store['createTicket']>[0]).id;
  const m = () => store.getMachine(box)!;
  const kind: JobKind = { name: 'k', image: `docker.io/x/y@sha256:${'a'.repeat(64)}`, command: ['run'], reads: [], gpu: true, network: false, resumable: false, max_limit_s: 3600 };
  const queue = (when: 'now' | 'hours' = 'now') => jobs.queue({ machine: m(), projectId: p.id, ticketId: ticket, contraptionId: null, askedBy: 'test', kind, inputs: [], limitS: 600, when, reason: 'test' }).id;
  const running = () => {
    const id = queue();
    jobs.decide(id, 'now', who);
    jobs.report(m(), { id, state: 'running', run_s: 0 });
    return id;
  };
  const job = (id: number) => store.getMachineJob(id)!;
  // The whole day, or (closed) a minute that is never now.
  const settings = (s: object) => store.updateMachine(box, { job_settings: JSON.stringify({ ...DEFAULT_SETTINGS, ...s }) });
  return { store, jobs, sent, woke, cards, settled, clock, who, m, queue, running, job, settings, gone, busy };
}

test('a "paused" the agent sent before it acted on a resume is answered with the resume, not believed; a second one is (2MA3)', () => {
  const w = world();
  const id = w.running();
  w.jobs.pause(id, w.who);
  w.jobs.resume(id, w.who);
  w.sent.length = 0;
  w.jobs.report(w.m(), { id, state: 'paused', run_s: 1 });
  assert.equal(w.job(id).state, 'running');
  assert.deepEqual(w.sent, [{ type: 'job.resume', id }]);
  w.clock.t += 5_000;
  w.jobs.report(w.m(), { id, state: 'paused', run_s: 1 });
  assert.equal(w.job(id).state, 'running', 'it may still be acting on it');
  w.clock.t += 15_000;
  w.jobs.report(w.m(), { id, state: 'paused', run_s: 1 });
  assert.equal(w.job(id).state, 'paused', 'it did not take: shown as it is');
  assert.equal(w.sent.length, 1);
});

test('on reconnect, a lost resume and a pause lost while starting are sent again (2MA3, 2MA7)', () => {
  const w = world();
  const id = w.running();
  w.sent.length = 0;
  w.jobs.reconcile(w.m(), [{ id, state: 'paused' }], w.clock.t);
  assert.deepEqual(w.sent, [{ type: 'job.resume', id }]);
  w.jobs.pause(id, w.who);
  w.sent.length = 0;
  w.jobs.reconcile(w.m(), [{ id, state: 'starting' }], w.clock.t);
  assert.deepEqual(w.sent, [{ type: 'job.pause', id }]);
});

test('taking back "Always allow" asks again for the jobs queued on it, and the line behind moves (2MA4)', () => {
  const w = world();
  const first = w.queue('hours');
  w.jobs.decide(first, 'always', w.who);
  const standing = w.queue('hours');
  assert.equal(w.job(standing).go, 'standing');
  const behind = w.queue();
  w.jobs.decide(behind, 'now', w.who);
  const asked = w.cards.length;
  w.jobs.forgetKind(w.m(), w.job(first).kind_hash, w.who);
  assert.deepEqual([w.job(standing).state, w.job(standing).go], ['needs-go', null]);
  assert.equal(w.cards.length, asked + 1);
  w.jobs.report(w.m(), { id: w.job(first).state === 'starting' ? first : behind, state: 'running', run_s: 0 });
  const active = [first, behind].find((id) => w.job(id).state === 'running')!;
  w.jobs.report(w.m(), { id: active, state: 'done', run_s: 1, exit_code: 0 });
  assert.ok([first, behind].every((id) => w.job(id).state !== 'queued' || w.job(id).go !== 'standing'));
  assert.equal(w.job(behind).state, active === behind ? 'done' : 'starting');
});

test("unticking the machine's Pause outside job hours leaves the job to the hours, and starts nothing (2MA8)", () => {
  const w = world();
  // No hours of its own matter until it runs: allowed for hours, inside a one-off window.
  w.settings({ until: w.clock.t + 3600_000 });
  const id = w.queue('hours');
  w.jobs.decide(id, 'hours', w.who);
  w.jobs.report(w.m(), { id, state: 'running', run_s: 0 });
  w.settings({ until: w.clock.t + 3600_000, paused: true });
  w.jobs.pump(w.m().id);
  assert.equal(w.job(id).paused_by, 'machine');
  w.sent.length = 0;
  const closed = new Date(w.clock.t + 6 * 3600_000).toTimeString().slice(0, 5);
  const later = new Date(w.clock.t + 7 * 3600_000).toTimeString().slice(0, 5);
  w.settings({ start: closed, end: later });
  w.jobs.pump(w.m().id);
  assert.deepEqual([w.sent, w.job(id).state, w.job(id).paused_by], [[], 'paused', 'hours']);
  w.settings({ until: w.clock.t + 3600_000 });
  w.jobs.pump(w.m().id);
  assert.deepEqual(w.sent, [{ type: 'job.resume', id }]);
});

test('dropping jobs stops the one on the machine, settles the waiting one’s card, and tells both minions (2MA9)', () => {
  const w = world();
  const on = w.running();
  const waits = w.queue();
  w.sent.length = 0;
  w.jobs.drop(w.m().id, 'gpu-box was removed from Citadel', () => true);
  assert.deepEqual(w.sent, [{ type: 'job.stop', id: on }]);
  assert.deepEqual([w.job(on).state, w.job(waits).state], ['stopped', 'stopped']);
  assert.ok(w.settled.some((s) => s.includes(`#${waits}`)));
  assert.deepEqual(
    [on, waits].map((id) => w.woke.some((t) => t.includes(`Job #${id}`) && t.includes('removed from Citadel'))),
    [true, true],
  );
});

test('a machine being removed starts no new GPU job and says why; once it is not, the job starts (#2515)', () => {
  const w = world();
  w.gone.on = true;
  const id = w.queue();
  w.jobs.decide(id, 'now', w.who);
  w.jobs.pump(w.m().id);
  assert.deepEqual([w.sent.filter((m) => m.type === 'job.start'), w.job(id).state], [[], 'queued']);
  assert.equal(w.jobs.waits(w.job(id)), 'machine is being removed');
  w.gone.on = false;
  w.jobs.pump(w.m().id);
  assert.deepEqual(
    w.sent.filter((m) => m.type === 'job.start').map((m) => m.id),
    [id],
  );
});

// Jobs start by themselves in job hours, and are asked about only to run sooner (#3190; Cara, 2026-12-30: "Can we autorun
// in job hours, but still prompt to allow immediate runs?").
type Card = { questions: { options: { label: string; recommended?: boolean }[] }[]; recipe: { auto: boolean } };
/** A world whose machine has its setting `auto`, with `hours` to open and close them. */
function autoWorld(auto = true, open = false) {
  const w = world();
  const hhmm = (h: number) => {
    const min = (pacificClock(w.clock.t).minutes + h * 60 + 1440) % 1440;
    return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  };
  const hours = (on: boolean) => w.jobs.setSettings(w.m(), on ? { start: hhmm(-1), end: hhmm(2) } : { start: hhmm(6), end: hhmm(7) }, w.who);
  hours(open);
  w.jobs.setSettings(w.m(), { auto }, w.who);
  const offers = () => (w.cards.at(-1) as Card).questions[0].options.map((o) => o.label + (o.recommended ? '*' : ''));
  const started = (id: number) => w.sent.some((s) => s.type === 'job.start' && s.id === id);
  return { ...w, hours, offers, started };
}

test('in job hours, or the one-off window, a job starts with no card, and says its setting let it', () => {
  for (const when of ['hours', 'now'] as const) {
    const w = autoWorld(true, true);
    const id = w.queue(when);
    assert.deepEqual([w.job(id).state, w.job(id).go, w.job(id).go_by, w.cards.length, w.started(id)], ['starting', 'auto', 'Owner', 0, true], when);
  }
  const w = autoWorld();
  w.jobs.setSettings(w.m(), { until: w.clock.t + 3600_000 }, w.who);
  const id = w.queue('hours');
  assert.deepEqual([w.job(id).state, w.cards.length], ['starting', 0]);
});

test('a job let through by the setting still waits for Pause and the job ahead, and is paused when job hours close', () => {
  const w = autoWorld(true, true);
  w.jobs.setSettings(w.m(), { paused: true }, w.who);
  const first = w.queue('now');
  const second = w.queue('hours');
  assert.deepEqual([w.job(first).state, w.job(second).state, w.sent.length, w.cards.length], ['queued', 'queued', 0, 0]);
  w.jobs.setSettings(w.m(), { paused: false }, w.who);
  assert.deepEqual([w.job(first).state, w.job(second).state], ['starting', 'queued']);
  w.jobs.report(w.m(), { id: first, state: 'running', run_s: 0 });
  w.hours(false);
  assert.deepEqual([w.job(first).state, w.job(first).paused_by], ['paused', 'hours']);
  w.jobs.report(w.m(), { id: first, state: 'stopped', run_s: 1 });
  assert.equal(w.job(second).state, 'queued', 'job hours closed before its turn came');
  assert.match(String(w.jobs.waits(w.job(second))), /^outside job hours/);
  assert.equal(w.cards.length, 0);
});

test('a job let through by the setting waits for lending hours and for room like any other', () => {
  for (const why of ['held', 'full'] as const) {
    const w = autoWorld(true, true);
    w.busy[why] = true;
    const id = w.queue('hours');
    assert.deepEqual([w.job(id).state, w.job(id).go, w.sent.length], ['queued', 'auto', 0], why);
    w.busy[why] = false;
    w.jobs.tickAll();
    assert.deepEqual([w.job(id).state, w.cards.length], ['starting', 0], why);
  }
});

test('a job asked for now that is still waiting when job hours close gets the card that offers Run now', () => {
  const w = autoWorld(true, true);
  const first = w.queue('hours');
  const urgent = w.queue('now');
  const later = w.queue('hours');
  assert.equal(w.cards.length, 0);
  w.hours(false);
  w.jobs.tickAll();
  assert.deepEqual([w.job(first).state, w.job(urgent).state, w.job(later).state, w.cards.length], ['starting', 'needs-go', 'queued', 1]);
  assert.deepEqual(w.offers(), ['Run now*', 'Wait for job hours', 'No']);
  assert.match(String(w.store.db.prepare("SELECT wait_why FROM sched_jobs WHERE kind = 'gpu' AND key = ?").get(String(urgent))?.wait_why), /job hours, or .*Run now/);
  w.jobs.report(w.m(), { id: first, state: 'done', run_s: 1, exit_code: 0 });
  w.jobs.decide(urgent, 'now', w.who, true);
  assert.deepEqual([w.job(urgent).state, w.job(urgent).go, w.cards.length], ['starting', 'now', 1]);
});

test('taking back an always-allowed kind in job hours leaves its waiting job to the setting, with no card', () => {
  const w = autoWorld();
  const first = w.queue('hours');
  w.jobs.decide(first, 'always', w.who, true);
  const second = w.queue('hours');
  assert.equal(w.job(second).go, 'standing');
  w.jobs.setSettings(w.m(), { paused: true }, w.who);
  w.hours(true);
  const asked = w.cards.length;
  w.jobs.forgetKind(w.m(), w.job(second).kind_hash, w.who);
  assert.deepEqual([w.job(second).state, w.job(second).go, w.cards.length], ['queued', 'auto', asked]);
});

test("a removed person's computer asks its new owner before each job", () => {
  const w = autoWorld(true, true);
  w.jobs.setSettings(w.m(), { paused: true }, w.who);
  const waiting = w.queue('hours');
  const heir = w.store.createUser({ name: 'Heir', login: 'heir', admin: true });
  w.store.deleteUser(w.who.uid, heir.id);
  assert.equal(w.m().owner_id, heir.id);
  assert.equal(w.jobs.startsItself(w.m()), false);
  w.jobs.tickAll();
  assert.deepEqual([w.job(waiting).state, w.job(waiting).go, w.offers().includes('Always allow this kind')], ['needs-go', null, true], 'it asks, rather than hold up the line');
});

test('outside job hours one card offers to run it sooner; unanswered, it starts when they open and the card says so', () => {
  const w = autoWorld();
  const id = w.queue('hours');
  assert.deepEqual([w.job(id).state, w.offers()], ['needs-go', ['Run now', 'Wait for job hours*', 'No']]);
  assert.equal(w.jobs.view(w.job(id)).auto, true);
  w.jobs.tickAll();
  assert.deepEqual([w.job(id).state, w.settled.length], ['needs-go', 0]);
  w.hours(true);
  assert.deepEqual([w.job(id).state, w.job(id).go, w.job(id).card, w.started(id)], ['starting', 'auto', null, true]);
  assert.equal(w.cards.length, 1);
  assert.deepEqual(w.settled, [`Job hours are open on gpu-box, so job #${id} starts by itself. Its card needs no answer now.`]);
});

test('the clock opening job hours starts it too', () => {
  const w = autoWorld();
  const id = w.queue('now');
  assert.deepEqual(w.offers(), ['Run now*', 'Wait for job hours', 'No']);
  w.clock.t += 6.5 * 3600_000;
  w.jobs.tickAll();
  assert.deepEqual([w.job(id).state, w.job(id).go, w.settled.length], ['starting', 'auto', 1]);
});

test('Run now outside job hours starts it at once and nothing asks again; No refuses it; waiting is a go of its own', () => {
  const w = autoWorld();
  const now = w.queue('hours');
  w.jobs.decide(now, 'now', w.who, true);
  assert.deepEqual([w.job(now).state, w.job(now).go], ['starting', 'now']);
  const behind = w.queue('hours');
  w.jobs.runNow(behind, w.who); // from the Machines page: its chat card settles
  assert.deepEqual([w.job(behind).state, w.job(behind).go, w.job(behind).card, w.settled.length], ['queued', 'now', null, 1]);
  const no = w.queue('hours');
  w.jobs.decide(no, 'no', w.who, true);
  assert.equal(w.job(no).state, 'refused');
  const wait = w.queue('hours');
  assert.equal(MachineJobs.choiceOf('Wait for job hours'), 'hours');
  w.jobs.decide(wait, 'hours', w.who, true);
  const asked = w.cards.length;
  // Whatever is switched or opens after, only a job nobody answered could be asked about.
  w.jobs.setSettings(w.m(), { auto: false }, w.who);
  w.jobs.setSettings(w.m(), { auto: true }, w.who);
  w.hours(true);
  w.jobs.setSettings(w.m(), { auto: false }, w.who);
  assert.equal(w.cards.length, asked);
  assert.deepEqual([w.job(behind).go, w.job(wait).go, w.job(wait).state, w.job(no).state], ['now', 'hours', 'queued', 'refused']);
});

test('with the setting off, a job in job hours still waits on the card it always had', () => {
  const w = autoWorld(false, true);
  const id = w.queue('hours');
  assert.deepEqual([w.job(id).state, w.offers(), w.sent.length], ['needs-go', ['Run in job hours*', 'Run now', 'Always allow this kind', 'No'], 0]);
  assert.equal(w.jobs.view(w.job(id)).auto, false);
});

test('switching it on takes the jobs already waiting along; switching it off asks again for those nobody gave a go', () => {
  const w = autoWorld(false);
  const id = w.queue('hours');
  w.jobs.setSettings(w.m(), { auto: true }, w.who);
  assert.deepEqual([w.job(id).state, w.offers()[0], w.cards.length, w.settled.length], ['needs-go', 'Run now', 2, 1]);
  w.jobs.setSettings(w.m(), { paused: true }, w.who);
  w.hours(true);
  assert.deepEqual([w.job(id).state, w.job(id).go, w.settled.length], ['queued', 'auto', 2]);
  w.jobs.setSettings(w.m(), { auto: false }, w.who);
  assert.deepEqual([w.job(id).state, w.job(id).go, w.job(id).go_by, w.offers()[0], w.cards.length], ['needs-go', null, null, 'Run in job hours*', 3]);
  w.jobs.setSettings(w.m(), { paused: false }, w.who);
  assert.deepEqual([w.job(id).state, w.sent.length], ['needs-go', 0]);
});

test("only the machine's owner switches it, an admin included; and the gate checks it again at the start", () => {
  const w = autoWorld(false, true);
  for (const admin of [false, true]) assert.throws(() => w.jobs.setSettings(w.m(), { auto: true }, { uid: w.who.uid + 1, name: 'Other', admin }), /Only gpu-box's owner/);
  assert.throws(() => w.jobs.setSettings(w.m(), { auto: 'yes' }, w.who), /true or false/);
  assert.equal(JSON.parse(w.m().job_settings!).auto, false);
  // A row that says the setting let it through, where the setting is off: never sent.
  const id = w.queue('hours');
  w.store.updateMachineJob(id, { state: 'queued', go: 'auto' });
  w.jobs.pump(w.m().id);
  assert.equal(w.sent.length, 0);
});

test("cara-desktop's is switched on once, at the boot that brings it; no other computer's, and a later pick stays", () => {
  const file = join(tmp.path(`once${n++}`));
  const boot = (as: (s: Store) => void) => {
    const s = new Store(file);
    try {
      as(s);
    } finally {
      s.db.close();
    }
  };
  const before = SCHEMA_HISTORY.find(([, what]) => what.includes('#3190'))![0] - 1;
  const auto = (s: Store) => s.listMachines().map((m) => [m.name, storedSettings(m).auto]);
  boot((s) => {
    const cara = s.createUser({ name: 'Cara', login: 'cara', admin: true });
    for (const name of ['cara-desktop', 'other-pc']) s.createMachine(name, name, 'Cara', cara.id);
    s.setSetting('schema_version', before);
  });
  boot((s) => {
    assert.deepEqual(auto(s), [
      ['cara-desktop', true],
      ['other-pc', false],
    ]);
    const m = s.listMachines()[0];
    assert.equal(storedSettings(m).start, DEFAULT_SETTINGS.start);
    s.updateMachine(m.id, { job_settings: JSON.stringify({ ...storedSettings(m), auto: false }) });
    s.setSetting('schema_version', before);
  });
  boot((s) => assert.equal(auto(s)[0][1], false));
});
