import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../src/db.ts';
import { dayBounds, endedDays, pcLoad, PcMeter, type ReplayAsk, type ReplayJob, type ReplayMachine, type ReplayResult, replay, replayDay, savedBy, spellsOf, totalOf } from '../src/pc-meter.ts';
import type { Sample } from '../src/ci-load.ts';
import { type FitJob, PROFILE, profileOf } from '../src/job-profile.ts';
import { FALLBACK } from '../src/runner-fallback.ts';
import { pacificDayStart } from '../src/pacific.ts';

const MIN = 60_000;
const T0 = pacificDayStart('2026-11-20')! + 10 * 60 * MIN;
const [START, END] = dayBounds('2026-11-20');

const machine = (id: number, o: Partial<ReplayMachine> = {}): ReplayMachine => ({ id, name: `pc${id}`, priority: null, os: ['windows', 'linux'], session: false, vm: false, schemes: [1], msvc: null, cap: 8, spells: [[START, END + 12 * 60 * MIN]], load: [], ...o });
const job = (id: number, o: Partial<ReplayJob> = {}): ReplayJob => ({ key: `r#${id}`, repo: 'o/r', id, run: id, scheme: 1, name: `job ${id}`, ship: false, first: false, since: T0, needs: { os: 'windows', session: false, size: 4 }, fit: { profile: null, spec: 4 }, pub: true, runMs: 30 * MIN, placed: T0, ...o });
const run = (jobs: ReplayJob[], machines: ReplayMachine[], without: number | null) => replay({ start: START, end: END, jobs, machines }, without);

test('a PC that took load saves the waits of the jobs that would have queued behind the others', () => {
  const jobs = [1, 2, 3, 4].map((id) => job(id));
  const ms = [machine(1), machine(2)];
  const all = run(jobs, ms, null);
  assert.equal(totalOf(all.wait), 0, 'room for all four with both PCs in');
  const without = run(jobs, ms, 1);
  assert.equal(totalOf(without.wait), 2 * 30 * MIN, 'two wait one job length on the other PC');
  assert.deepEqual(savedBy(all, without).get(1), { wait: 60 * MIN, paid: 0, perigee: 0 });
});

test('a job no machine can take falls back as the pool would: GitHub after 10 min, paid only for a private Windows job, perigee one at a time', () => {
  const ms = [machine(1)];
  const pub = run([job(1)], ms, 1);
  assert.deepEqual([pub.wait[1], pub.paid[1]], [10 * MIN, undefined], "a public repo's job runs free on GitHub after 10 minutes");
  const win = run([job(1, { pub: false })], ms, 1);
  assert.equal(win.paid[1], 60, "a private Windows job's 30 minutes bill as 60");
  const lin = run([job(1, { pub: false, needs: { os: 'linux', session: false, size: 4 } }), job(2, { pub: false, needs: { os: 'linux', session: false, size: 4 } })], ms, 1);
  assert.equal(lin.wait[1], 10 * MIN + 40 * MIN, 'the second waits for perigee to finish the first');
  assert.equal(lin.perigee[1], 60 * MIN);
  const desk = run([job(1, { needs: { os: 'windows', session: true, size: 4 } })], ms, 1);
  assert.equal(desk.wait[1], END + 12 * 60 * MIN - T0, 'a desktop job has nowhere to go and waits to the end of the replay');
});

test("a PC busy with its owner's own use has no room, and its jobs wait rather than fall back", () => {
  // 10 threads, 8 of them the owner's: the 80% share leaves nothing for CI.
  const busy = machine(1, { load: [[T0, 10, 8]] });
  const r = run([job(1, { runMs: 5 * MIN })], [busy], null);
  assert.equal(r.wait[1], 3 * MIN + 15_000, "it starts at the first look after the sample is 3 minutes old, when the pool stops counting the PC's share");
  assert.equal(r.paid[1], undefined);
});

// A kind measured at a flat `threads` for 30 minutes, and a PC read quiet all day.
const measured = (threads: number): FitJob => ({ profile: profileOf([Array.from({ length: 60 }, () => [threads, 1] as [number, number])]), spec: 4 });
const quiet = (threads: number): ReplayMachine['load'] => Array.from({ length: (END - START) / 60_000 }, (_, k) => [START + k * MIN, threads, 0]);

test('the replay places by what a kind measured and the PC has room for, not its booked size, as the live pool does (#3019)', () => {
  // 10 threads, 8 of them CI's: three jobs booked at 4 pass that, three that measured 1 don't.
  const pc = [machine(1, { load: quiet(10) })];
  const three = (fit: FitJob, size: number) =>
    totalOf(
      run(
        [1, 2, 3].map((id) => job(id, { fit, needs: { os: 'windows', session: false, size } })),
        pc,
        null,
      ).wait,
    );
  assert.equal(three(measured(1), 4), 0, 'three light jobs run at once');
  assert.ok(three(measured(5), 1) > 0, "a heavy kind waits for the replay's own running jobs, whatever it was booked at");
});

test('a job falls back by its measured size on each PC, as in the live pool: over every CI limit it moves on, else it waits (#3019)', () => {
  const pc = [machine(1, { load: quiet(20) })];
  const big = run([job(1, { fit: measured(9) })], pc, null);
  assert.equal(big.wait[1], FALLBACK.afterMs, 'booked at 4 but measured at 9, over the limit of 8');
  const busy = run([job(1, { fit: measured(8) }), job(2, { pub: false, since: T0 + MIN, fit: measured(5), needs: { os: 'windows', session: false, size: 12 } })], pc, null);
  assert.deepEqual([busy.paid[1], busy.wait[1]! > FALLBACK.afterMs], [undefined, true], 'booked at 12 but measured at 5: it waits for the PC and spends no GitHub minutes');
});

test("a test VM's jobs count on the PC it runs on (#3019)", () => {
  const vm = machine(2, { vm: true, session: true, host: 1 });
  const desk = job(1, { needs: { os: 'windows', session: true, size: 4 }, fit: measured(5) });
  const waits = (host?: number) => totalOf(run([desk, job(2, { since: T0 + MIN, fit: measured(5) })], [machine(1, { load: quiet(10) }), { ...vm, host }], null).wait);
  assert.equal(waits(undefined), 0);
  assert.ok(waits(1) > 0, 'the PC has 8 threads for CI and its VM is using 5');
});

test("a PC's own use leaves out what its real CI took: its Windows slots corrected, WSL's and its VMs' (#3019)", () => {
  const GB = 1024 ** 3;
  const s = (os: Sample['os'], at: number, cpu: number, ci: number): Sample => ({
    at,
    host: 'pc',
    os,
    cores: 10,
    cpu,
    mem_total: 32 * GB,
    mem_free: 20 * GB,
    disk_total: null,
    disk_free: null,
    queue: null,
    pressure: null,
    idle_sec: null,
    temp: null,
    hv: null,
    runners: [{ name: 'r', repo: 'o/r', dir: 'd', cpu: ci, mem: 2 * GB }],
    restarts: [],
  });
  const load = pcLoad(
    new Map([
      ['windows', [s('windows', T0, 90, 10), s('windows', T0 + 30_000, 80, 10)]],
      ['linux', [s('linux', T0, 20, 20)]],
    ]),
    2,
    () => 1,
  );
  // The most of the last minute, 9 threads, less 1 x 2 of Windows's, 2 of WSL's and 1 of a VM's; 12 GB in use less both runners' 2.
  assert.deepEqual(load[1], [T0 + 30_000, 10, 4, { total: 32, used: 8 }]);
});

test('spells split where the samples stop for more than 90 seconds', () => {
  assert.deepEqual(spellsOf([60_000, 0, 30_000, 300_000]), [
    [0, 90_000],
    [300_000, 330_000],
  ]);
});

const root = mkdtempSync(join(tmpdir(), 'pc-meter-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('a plain job kept off a test VM for a PC that is off falls back after the usual wait, as in the live pool (#2882)', () => {
  const vm = machine(2, { vm: true, session: true });
  const off = run([job(1)], [machine(1, { spells: [] }), vm], null);
  assert.equal(totalOf(off.wait), FALLBACK.afterMs, "GitHub's runners take it");
  assert.equal(totalOf(run([job(1)], [machine(1, { spells: [] }), vm], 1).wait), 0, 'with that PC left out, the VM takes it at once');
});

test("a day's replay reads each kind's profile from the books, as they stood when the day ended (#3019)", () => {
  const store = new Store(join(root, 'profiles.db'));
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const peek = store.createProject('Peek', 'https://github.com/o/r', cara.id);
  const pc = store.createMachine('desk', 'h-desk', 'cara', cara.id);
  for (let t = START; t < END; t += 30_000) store.addRunnerLoad(pc.id, t, JSON.stringify({ os: 'windows', cores: 10, cpu: 0, hv: null, mem_total: 64 * 1024 ** 3, mem_free: 60 * 1024 ** 3, runners: [] }));
  const ran = (ids: number[], at: number, threads: number) => {
    store.poolLook({
      seen: ids.map((id) => ({ repo: 'o/r', job_id: id, run_id: id, project_id: peek.id, name: 'test', labels: JSON.stringify(['self-hosted', 'peek-ci']), size: 4, ship: 0, first_seen: at })),
      ran: ids.map((id) => ({ repo: 'o/r', job_id: id, runner: `pool-m${pc.id}-w1-${id}`, ran_on: pc.id, started_at: at })),
      placed: [],
      ended: [],
      at,
    });
    store.poolLook({ seen: [], ran: [], placed: [], ended: ids.map((id) => ({ repo: 'o/r', job_id: id, cores: threads, trace: JSON.stringify(Array(60).fill([threads, 1])) })), at: at + 30 * MIN });
  };
  ran([1, 2, 3], T0, 1);
  // The next day the kind grew: that day's own replay counts it, this one doesn't.
  ran(
    Array.from({ length: PROFILE.runs }, (_, k) => 10 + k),
    END + 60 * MIN,
    7,
  );
  const r = replayDay(store.db, { db: '', day: '2026-11-20', machines: [{ id: pc.id, name: 'desk', priority: null, vm: false, schemes: [peek.id], cap: 10, msvc: null }], schemes: [{ id: peek.id, name: 'Peek', rust: false, repo: 'o/r', pub: true }], first: null });
  assert.deepEqual([r.jobs, totalOf(r.all.wait)], [3, 0], 'three jobs booked at 4 threads that measured 1 start at once on 8');
  store.db.close();
});

test("a day's real waits stop where the pool placed a job, as the replay's do: a runner's start counts on neither side (#3031)", () => {
  const store = new Store(join(root, 'starting.db'));
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const peek = store.createProject('Peek', 'https://github.com/o/r', cara.id);
  const pc = store.createMachine('desk', 'h-desk', 'cara', cara.id);
  for (let t = START; t < END; t += 30_000) store.addRunnerLoad(pc.id, t, JSON.stringify({ os: 'windows', cores: 10, cpu: 0, hv: null, mem_total: 64 * 1024 ** 3, mem_free: 60 * 1024 ** 3, runners: [] }));
  const seen = [1, 2, 3].map((id) => ({ repo: 'o/r', job_id: id, run_id: id, project_id: peek.id, name: 'test', labels: JSON.stringify(['self-hosted', 'peek-ci']), size: 2, ship: 0, first_seen: T0 }));
  const ran = (id: number, at: number) => ({ repo: 'o/r', job_id: id, runner: `pool-m${pc.id}-w1-${id}`, ran_on: pc.id, started_at: at });
  // Job 1 is placed after a minute and starts a minute later; job 2 was never placed, so it waited until it started; job 3's
  // placing never ran it (a failed start, or its runner took another job): GitHub did at 20 minutes, and it waited that long.
  store.poolLook({ seen, ran: [], placed: [1, 3].map((job_id) => ({ repo: 'o/r', job_id, machine: pc.id })), ended: [], at: T0 + MIN });
  store.poolLook({ seen: [], ran: [ran(1, T0 + 2 * MIN), ran(2, T0 + 3 * MIN), { repo: 'o/r', job_id: 3, runner: 'GitHub Actions 4', ran_on: null, started_at: T0 + 20 * MIN }], placed: [], ended: [], at: T0 + 20 * MIN });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [1, 2, 3].map((id) => ({ repo: 'o/r', job_id: id })), at: T0 + 30 * MIN });
  const r = replayDay(store.db, { db: '', day: '2026-11-20', machines: [{ id: pc.id, name: 'desk', priority: null, vm: false, schemes: [peek.id], cap: 10, msvc: null }], schemes: [{ id: peek.id, name: 'Peek', rust: false, repo: 'o/r', pub: true }], first: null });
  assert.deepEqual([r.jobs, r.realWaitMs, totalOf(r.all.wait)], [3, 24 * MIN, 0]);
  store.db.close();
});

test("a day's replay takes the CI in a PC's test VM, and what Windows misses of its own, off the owner's use (#3019)", () => {
  const day = '2026-12-05';
  const [start, end] = dayBounds(day);
  const t0 = start + 600 * MIN;
  const waited = (name: string, o: { cpu: number; slot: number; vmCpu: number; forMs?: number; jobs: { on: 'pc' | 'vm'; threads: number; after?: number }[] }) => {
    const store = new Store(join(root, `${name}.db`));
    const cara = store.createUser({ name: 'Cara', login: 'cara' });
    const peek = store.createProject('Peek', 'https://github.com/o/r', cara.id);
    const [pc, vm] = ['desk', 'desk-vm'].map((n) => store.createMachine(n, `h-${n}`, 'cara', cara.id));
    const GB = 1024 ** 3;
    for (let t = start; t < end; t += 30_000) {
      const on = t >= t0 && t < t0 + (o.forMs ?? 30 * MIN);
      const sample = (cpu: number, slot: number) => JSON.stringify({ os: 'windows', cores: 10, cpu: on ? cpu : 0, hv: null, mem_total: 64 * GB, mem_free: 60 * GB, runners: on && slot ? [{ name: 'r', repo: 'o/r', dir: 'd', cpu: slot, mem: GB }] : [] });
      store.addRunnerLoad(pc.id, t, sample(o.cpu, o.slot));
      store.addRunnerLoad(vm.id, t, sample(o.vmCpu, o.vmCpu));
    }
    const jobs = o.jobs.map((j, k) => ({ ...j, id: k + 1, m: j.on === 'pc' ? pc.id : vm.id }));
    store.poolLook({
      seen: jobs.map((j) => ({ repo: 'o/r', job_id: j.id, run_id: j.id, project_id: peek.id, name: j.on, labels: JSON.stringify(['self-hosted', j.on === 'pc' ? 'peek-ci' : 'peek-desktop']), size: 4, ship: 0, first_seen: t0 + (j.after ?? 0) })),
      ran: jobs.map((j) => ({ repo: 'o/r', job_id: j.id, runner: `pool-m${j.m}-w1-${j.id}`, ran_on: j.m, started_at: t0 + (j.after ?? 0) })),
      placed: [],
      ended: [],
      at: t0,
    });
    store.poolLook({ seen: [], ran: [], placed: [], ended: jobs.map((j) => ({ repo: 'o/r', job_id: j.id, cores: j.threads, trace: JSON.stringify(Array(60).fill([j.threads, 1])) })), at: t0 + 30 * MIN });
    const m = { priority: null, schemes: [peek.id], cap: 10, msvc: null };
    const r = replayDay(store.db, {
      db: '',
      day,
      machines: [
        { ...m, id: pc.id, name: 'desk', vm: false },
        { ...m, id: vm.id, name: 'desk-vm', vm: true, host: pc.id },
      ],
      schemes: [{ id: peek.id, name: 'Peek', rust: false, repo: 'o/r', pub: true }],
      first: null,
    });
    store.db.close();
    assert.equal(r.jobs, o.jobs.length);
    return totalOf(r.all.wait);
  };
  // The PC's 5 busy threads are all the VM's job: 5 there and 3 beside it fill CI's 8.
  const guest = {
    cpu: 50,
    slot: 0,
    vmCpu: 50,
    jobs: [
      { on: 'vm' as const, threads: 5 },
      { on: 'pc' as const, threads: 3, after: MIN },
    ],
  };
  assert.equal(waited('guest', guest), 0);
  assert.equal(waited('lull', { ...guest, forMs: MIN }), 0, "the VM's use is its most of the last minute, as the PC's own is");
  // Windows reads 2 of a job's 4 threads: at 4 each two fit in CI's 8, and a third waits out their 30 minutes.
  assert.equal(waited('slots', { cpu: 40, slot: 20, vmCpu: 0, jobs: Array.from({ length: 3 }, () => ({ on: 'pc' as const, threads: 2 })) }), 30 * MIN);
});

test('the nightly books and replay write machine_days for good, and the card reads them, empty state included', async () => {
  const db = join(root, 'coordinator.db');
  const store = new Store(db);
  const cara = store.createUser({ name: 'Cara', login: 'cara' });
  const peek = store.createProject('Peek', 'https://github.com/o/r', cara.id);
  const [a, b, c] = ['desk', 'laptop', 'sams-pc'].map((n) => store.createMachine(n, `h-${n}`, 'cara', cara.id));
  // Both PCs online all day by their samples; sams-pc only from noon, running nothing.
  for (let t = START; t < END; t += 30_000) {
    for (const m of [a, b]) store.addRunnerLoad(m.id, t, JSON.stringify({ os: 'windows', cores: 16, cpu: 5, hv: null, runners: [] }));
    if (t >= START + 12 * 60 * MIN) store.addRunnerLoad(c.id, t, JSON.stringify({ os: 'windows', cores: 8, cpu: 5, hv: null, runners: [] }));
  }
  const labels = JSON.stringify(['self-hosted', 'peek-ci']);
  store.poolLook({ seen: [1, 2, 3, 4].map((id) => ({ repo: 'o/r', job_id: id, run_id: id, project_id: peek.id, name: `job ${id}`, labels, size: 4, ship: 0, first_seen: T0 })), ran: [], placed: [], ended: [], at: T0 });
  // Jobs 1 and 2 ran on the desk, 3 and 4 on the laptop, each 30 minutes, all at once.
  store.poolLook({ seen: [], ran: [1, 2, 3, 4].map((id) => ({ repo: 'o/r', job_id: id, runner: `r${id}`, ran_on: id <= 2 ? a.id : b.id, started_at: T0 })), placed: [], ended: [], at: T0 });
  store.poolLook({ seen: [], ran: [], placed: [], ended: [1, 2, 3, 4].map((id) => ({ repo: 'o/r', job_id: id, cores: 3 })), at: T0 + 30 * MIN });

  const now = pacificDayStart('2026-11-22')! + 2 * 60 * MIN;
  assert.ok(endedDays(now, 6).includes('2026-11-20'));
  const asks: ReplayAsk[] = [];
  const meter = new PcMeter({
    store,
    schemes: () => [{ id: peek.id, name: 'Peek', rust: false, repo: 'o/r' }],
    machines: () => [a, b, c].map((m) => ({ id: m.id, name: m.name, priority: null, vm: false, schemes: [peek.id], cap: 8, msvc: null })),
    first: () => null,
    isPublic: async () => true,
    db,
    // The real script, as the server runs it (without the heavy slot).
    run: async (ask) => {
      asks.push(ask);
      const file = join(root, `ask-${ask.day}.json`);
      writeFileSync(file, JSON.stringify(ask));
      return JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, '..', 'tools', 'pool-replay.ts'), file], { encoding: 'utf8' })) as ReplayResult;
    },
    now: () => now,
    log: () => {},
  });
  await meter.tick();
  assert.equal(asks.length, 6, 'each ended day the books still hold is replayed once');
  await meter.tick();
  assert.equal(asks.length, 6, 'and not again');

  const day = store.meterDays('2026-11-20').filter((r) => r.day === '2026-11-20');
  const desk = day.find((r) => r.machine_id === a.id)!;
  assert.deepEqual([desk.jobs, desk.job_hours, desk.thread_hours], [2, 1, 4], 'thread-hours never under the booked size on Windows');
  assert.ok(Math.abs(desk.online_hours! - 24) < 0.01, `online ${desk.online_hours}`);
  assert.equal(desk.wait_saved_hours, 1, 'without the desk its two jobs wait 30 minutes each');
  assert.equal(day.find((r) => r.machine_id === c.id)!.wait_saved_hours, 0);
  const [check] = store.meterReplayDays('2026-11-20');
  assert.deepEqual([check.jobs, check.real_wait_hours, check.replay_wait_hours], [4, 0, 0]);

  const v = meter.views();
  const dv = v.get(a.id)!;
  assert.equal(dv.days.length, 7);
  assert.deepEqual([dv.jobs, dv.jobHours, dv.waitSavedHours, dv.share, dv.gap, dv.empty], [2, 1, 1, 0.5, 0, null]);
  assert.equal(dv.days.find((d) => d.day === '2026-11-22')!.waitSaved, null, 'today is not replayed yet');
  assert.deepEqual(v.get(c.id)!.empty, { since: START + 12 * 60 * MIN }, 'a PC that never ran a job shows when it joined');
  const joined = store.createMachine('new-pc', 'h-new', 'cara', cara.id);
  store.addRunnerLoad(joined.id, now - 30 * MIN, JSON.stringify({ os: 'windows', cores: 8, cpu: 5, hv: null, runners: [] }));
  assert.deepEqual(store.meterSince(joined.id), { ran: false, first: now - 30 * MIN }, 'on the day it joins, before any replay keeps a spell, its first sample says when');

  // The books outlive pool_jobs' prune.
  store.poolPrune(now + 30 * 86_400_000);
  assert.equal(store.meterDays('2026-11-20').find((r) => r.machine_id === a.id)?.jobs, 2);
  store.db.close();
});
