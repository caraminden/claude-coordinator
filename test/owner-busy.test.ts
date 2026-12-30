// Build 11 P4: a machine's owner pauses CI on it, and the pool leaves them room while they're busy (src/owner-busy.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { machineOff } from '../src/machine-fit.ts';
import { BUSY, BusyWatch, busyShare, cleanManners, DEFAULT_MANNERS, heldWords, lendingOpen, mannersKey, mannersOf, memNeedGb, OwnerBusy, offWords, ownerCpu, pauseEnd, pauseWords, type BusyLook, type Manners } from '../src/owner-busy.ts';
import type { Sample } from '../src/ci-load.ts';
import { place } from '../src/runner-pool.ts';

const MIN = 60_000;
const GB = 1024 ** 3;
const T0 = Date.UTC(2026, 10, 27, 20, 0); // Nov 27, 12:00 PM PST
const quiet = (now: number, over: Partial<BusyLook> = {}): BusyLook => ({ now, front: null, ownerCpu: 10, memFree: 16 * GB, memNeed: 4 * GB, ...over });

/** Feeds the watch a look every 30 seconds from `from` to `to` (ms), as the pool passes do, and returns the last state. */
function run(w: BusyWatch, from: number, to: number, over: Partial<BusyLook>) {
  let s = null;
  for (let t = from; t <= to; t += 30_000) s = w.see(quiet(t, over), 'Cara');
  return s;
}

test('a game or a full-screen app in front is busy at once, named for the card and the line', () => {
  assert.equal(new BusyWatch().see(quiet(T0, { front: 'game' }), 'Cara')?.why, 'Cara is in a game');
  assert.equal(new BusyWatch().see(quiet(T0, { front: 'fullscreen' }), 'Cara')?.why, 'a full-screen app is running');
  assert.equal(new BusyWatch().see(quiet(T0, { front: 'presenting' }), 'Cara')?.why, 'Cara is presenting');
  assert.equal(new BusyWatch().see(quiet(T0), 'Cara'), null);
});

test("the owner's own programs over half the CPU are busy only once it has lasted 2 minutes", () => {
  const w = new BusyWatch();
  assert.equal(run(w, T0, T0 + BUSY.cpuForMs - 30_000, { ownerCpu: 80 }), null, 'not yet at 1.5 minutes');
  assert.equal(w.see(quiet(T0 + BUSY.cpuForMs, { ownerCpu: 80 }), 'Cara')?.why, "Cara's own programs are using 80% of the CPU");
  // A dip resets the 2 minutes: half the CPU exactly isn't over half.
  const v = new BusyWatch();
  run(v, T0, T0 + 90_000, { ownerCpu: 90 });
  v.see(quiet(T0 + 2 * MIN, { ownerCpu: 50 }), 'Cara');
  assert.equal(run(v, T0 + 2.5 * MIN, T0 + 4 * MIN, { ownerCpu: 90 }), null, 'the streak began again after the dip');
  // No fresh sample says nothing either way.
  assert.equal(run(new BusyWatch(), T0, T0 + 5 * MIN, { ownerCpu: null }), null);
});

test("a busy CPU's figure is the newest reading while it lasts, and said as past with its time once it's quiet, not as now", () => {
  // #2382: the card read "Cara's own programs are using 51%" minutes after the spell began, with the PC at 16%.
  const w = new BusyWatch();
  run(w, T0, T0 + BUSY.cpuForMs, { ownerCpu: 51 });
  assert.equal(w.see(quiet(T0 + BUSY.cpuForMs + 30_000, { ownerCpu: 70 }), 'Cara')?.why, "Cara's own programs are using 70% of the CPU", 'the newest reading while still over half');
  assert.equal(w.see(quiet(T0 + 3 * MIN, { ownerCpu: 16 }), 'Cara')?.why, "Cara's own programs used 70% of the CPU until 12:03 PM PST");
  assert.equal(run(w, T0 + 3.5 * MIN, T0 + 6 * MIN, { ownerCpu: 16 })?.why, "Cara's own programs used 70% of the CPU until 12:03 PM PST", 'the time it went quiet, not each look');
  // Short memory, the one reason that steps back, the same.
  const m = new BusyWatch();
  m.see(quiet(T0, { memFree: 3 * GB, memNeed: 8 * GB }), 'Cara');
  assert.equal(m.see(quiet(T0 + MIN), 'Cara')?.why, 'only 3 GB of memory was free (the next job needs 8 GB) until 12:01 PM PST');
});

test("free memory under the next job's need is busy at once; unknown memory is not", () => {
  assert.equal(new BusyWatch().see(quiet(T0, { memFree: 3 * GB, memNeed: 8 * GB }), 'Cara')?.why, 'only 3 GB of memory free, and the next job needs 8 GB');
  assert.equal(new BusyWatch().see(quiet(T0, { memFree: 8 * GB, memNeed: 8 * GB }), 'Cara'), null, 'exactly enough is enough');
  assert.equal(new BusyWatch().see(quiet(T0, { memFree: null }), 'Cara'), null);
});

test('it clears only after 5 quiet minutes, and anything busy in them starts the quiet over (no flicker)', () => {
  const w = new BusyWatch();
  const since = w.see(quiet(T0, { front: 'game' }), 'Cara')!.since;
  assert.equal(since, T0);
  // Out of the game at T0 + 1 min: still stepping back until 5 minutes have passed, its reason said as past (#2382).
  assert.equal(run(w, T0 + MIN, T0 + MIN + BUSY.quietMs - 30_000, {})?.why, 'Cara was in a game until 12:01 PM PST');
  // Back in for one look: the spell goes on (same since) and the 5 minutes start again.
  assert.equal(w.see(quiet(T0 + 7 * MIN, { front: 'game' }), 'Cara')?.since, since);
  assert.ok(run(w, T0 + 7.5 * MIN, T0 + 7.5 * MIN + BUSY.quietMs - 30_000, {}), 'still busy just short of 5 quiet minutes');
  assert.equal(w.see(quiet(T0 + 7.5 * MIN + BUSY.quietMs), 'Cara'), null, 'clear at 5 quiet minutes');
});

test('"Run CI anyway" holds for this spell only: a new spell after it clears steps back again', () => {
  const w = new BusyWatch();
  assert.equal(w.anyway(), false, 'nothing to set aside when it is not busy');
  w.see(quiet(T0, { front: 'game' }), 'Cara');
  assert.equal(w.anyway(), true);
  assert.equal(w.see(quiet(T0 + MIN, { front: 'game' }), 'Cara')?.anyway, true);
  assert.equal(offWords({ pause: null, busy: w.state() }), null, 'jobs start while it runs anyway');
  run(w, T0 + 2 * MIN, T0 + 2 * MIN + BUSY.quietMs, {});
  assert.equal(w.state(), null);
  assert.equal(w.see(quiet(T0 + 30 * MIN, { front: 'game' }), 'Cara')?.anyway, false);
});

test("the owner's CPU is the PC's less its CI runners'", () => {
  const runner = (cpu: number) => ({ name: 'r', repo: 'a/b', dir: 'C:\\r', cpu, mem: 0 });
  assert.equal(ownerCpu({ cpu: 90, runners: [runner(30), runner(10)] }), 50);
  assert.equal(ownerCpu({ cpu: 20, runners: [runner(30)] }), 0);
  // CI's books stand in where its runners read less than them (Windows misses their children): the larger of the two, as the pool's room does.
  const pc = { cpu: 60, cores: 16, runners: [runner(0)] };
  assert.equal(ownerCpu(pc, 12), 0, '12 of 16 threads booked is 75% of the PC');
  assert.equal(ownerCpu(pc, 4), 35, '4 of 16 booked is 25%');
  assert.equal(ownerCpu({ cpu: 90, cores: 16, runners: [runner(50)] }, 4), 40, 'measured over the books counts as measured');
});

test('a pause ends in an hour, at 8 AM Pacific the next morning (across a DST change too), or when resumed', () => {
  assert.equal(pauseEnd('hour', T0), T0 + 60 * MIN);
  assert.equal(pauseEnd('resumed', T0), null);
  assert.equal(pauseEnd('tomorrow', T0), Date.UTC(2026, 10, 28, 16), 'Nov 28, 8:00 AM PST');
  assert.equal(pauseEnd('tomorrow', Date.UTC(2026, 10, 28, 7, 30)), Date.UTC(2026, 10, 28, 16), 'at 11:30 PM PST, tomorrow is the next morning');
  // Nov 1, 2026 falls back at 2 AM: pressed on Oct 31 at 9 PM PDT, it ends at 8 AM PST.
  assert.equal(pauseEnd('tomorrow', Date.UTC(2026, 10, 1, 4)), Date.UTC(2026, 10, 1, 16));
  // Mar 8, 2026 springs forward: pressed Mar 7 at 9 PM PST, it ends at 8 AM PDT.
  assert.equal(pauseEnd('tomorrow', Date.UTC(2026, 2, 8, 5)), Date.UTC(2026, 2, 8, 15));
  assert.equal(pauseWords({ until: T0 + 60 * MIN }, T0), 'until 1:00 PM PST');
  assert.equal(pauseWords({ until: Date.UTC(2026, 10, 28, 16) }, T0), 'until tomorrow, 8:00 AM PST');
  assert.equal(pauseWords({ until: null }, T0), 'until resumed');
});

test('a busy spell narrows CI\'s room rather than stopping it; only short memory, or a pause, starts nothing (#2333: Cara, "run a few at a time while I am playing a game")', () => {
  const game = { pause: null, busy: new BusyWatch().see(quiet(T0, { front: 'game' }), 'Cara') };
  assert.equal(offWords(game), null, 'a game is no reason to start nothing');
  assert.equal(busyShare(game), BUSY.ciShare, 'new jobs keep the whole PC under the busy share instead');
  const cpu = { pause: null, busy: run(new BusyWatch(), T0, T0 + BUSY.cpuForMs, { ownerCpu: 80 }) };
  assert.equal(offWords(cpu), null);
  assert.equal(busyShare(cpu), BUSY.ciShare, 'her own programs: the same');
  assert.equal(busyShare({ pause: null, busy: game.busy && { ...game.busy, anyway: true } }), undefined, '"Run CI anyway": the usual room');
  assert.equal(busyShare({ pause: null, busy: null }), undefined);
});

test('a game with too little memory free still steps back: memory is checked before the game, so it never only narrows', () => {
  const w = new BusyWatch();
  const both = { pause: null, busy: w.see(quiet(T0, { front: 'game', memFree: 1 * GB, memNeed: 4 * GB }), 'Cara') };
  assert.equal(both.busy?.memory, true);
  assert.equal(offWords(both), 'is stepping back: only 1 GB of memory free, and the next job needs 4 GB');
  assert.equal(busyShare(both), undefined);
  // Memory back, game still on: the same spell narrows again.
  const game = { pause: null, busy: w.see(quiet(T0 + MIN, { front: 'game' }), 'Cara') };
  assert.equal(game.busy?.since, both.busy?.since);
  assert.equal(offWords(game), null);
  assert.equal(busyShare(game), BUSY.ciShare);
});

test("a waiting job's reason names the machine and why it holds back, and nothing starts there", () => {
  const off = offWords({ pause: null, busy: new BusyWatch().see(quiet(T0, { memFree: 3 * GB, memNeed: 8 * GB }), 'Cara') });
  const job = { repo: 'r/5', id: 1, run: 1, name: 'tests', ship: false, first: false, since: T0, needs: { os: 'windows' as const, session: false, size: 4 } };
  const pc = { id: 1, name: 'cara-desktop', priority: null, os: ['windows' as const], session: true, schemes: [5], limit: 16, free: 16, off };
  const [p] = place({ jobs: [{ ...job, scheme: 5 }], machines: [pc], now: T0, lastStart: new Map(), warm: new Map() });
  assert.equal(p.machine, null);
  assert.equal(p.why, 'cara-desktop is stepping back: only 3 GB of memory free, and the next job needs 8 GB');
  assert.equal(busyShare({ pause: null, busy: new BusyWatch().see(quiet(T0, { memFree: 3 * GB, memNeed: 8 * GB }), 'Cara') }), undefined, 'short memory starts nothing, so no share');
});

/** An OwnerBusy on a fake clock and settings, with one machine's newest sample. */
function world(vms: readonly number[] = [], running = () => false) {
  let now = T0;
  const settings = new Map<string, unknown>();
  let sample: Sample | null = null;
  let booked = 0;
  const busy = new OwnerBusy({
    store: { getSetting: <T>(k: string) => (settings.get(k) as T) ?? null, setSetting: (k, v) => settings.set(k, v), deleteSetting: (k) => settings.delete(k) },
    now: () => now,
    sample: () => sample,
    owner: () => 'Cara',
    vm: (id) => vms.includes(id),
    ci: (_id, os) => (os === 'windows' ? booked : 0),
    running,
  });
  const at = (cpu: number, memFreeGb: number): Sample => ({ at: now, host: 'cara-desktop', os: 'windows', cores: 16, cpu, mem_total: 32 * GB, mem_free: memFreeGb * GB, disk_total: null, disk_free: null, queue: null, pressure: null, idle_sec: 0, temp: null, hv: null, runners: [], restarts: [] });
  return { busy, settings, tick: (ms: number) => (now += ms), setSample: (cpu: number, mem: number) => (sample = at(cpu, mem)), book: (threads: number) => (booked = threads) };
}

test("CI's booked jobs aren't the owner's own use when Windows reads its runners at about 0", () => {
  // cara-desktop, Nov 29: Peek's builds kept the PC at 60% while its runners read 0 (Windows can't see their short-lived children).
  const w = world();
  w.book(12);
  for (let t = 0; t <= 3 * MIN; t += 30_000) {
    w.setSample(60, 16);
    assert.equal(w.busy.look(1, 4).busy, null, `12 of 16 threads booked for CI leave her 0%, not 60% (${t / 1000} s)`);
    w.tick(30_000);
  }
  // Her own programs on top of CI's books are still hers: 95% with 12 of 16 booked is her 20%, not busy; 100% with 4 booked is her 75%.
  w.book(4);
  for (let t = 0; t <= 3 * MIN; t += 30_000) {
    w.setSample(100, 16);
    w.busy.look(1, 4);
    w.tick(30_000);
  }
  assert.equal(w.busy.use(1).busy?.why, "Cara's own programs are using 75% of the CPU");
});

test('a pause holds new jobs back until it ends, and names when', () => {
  const w = world();
  const use = w.busy.pause(7, 'hour', 'Cara');
  assert.equal(offWords(use), 'is paused until 1:00 PM PST');
  w.tick(59 * MIN);
  assert.ok(w.busy.look(7, 4).pause);
  w.tick(MIN);
  assert.equal(w.busy.look(7, 4).pause, null, 'an hour on, it ended by itself');
  w.busy.pause(7, 'resumed', 'Cara');
  assert.equal(offWords(w.busy.use(7)), 'is paused until resumed');
  assert.equal(w.busy.resume(7).pause, null);
});

// Nov 28, 19:31-23:02 PST (#2362): citadel-test-vm, an 8 GB test-box VM, had 3.4-3.9 GB free, short of a 4-thread
// job's 4 GB, so it stepped back the whole time and Peek's desktop jobs waited up to 132 minutes beside it, idle.
test('a test-box VM never steps back for its owner: nobody sits at it, so only a pause holds it (two VMs, one PC)', () => {
  const vms = [12, 13];
  const w = world(vms);
  w.setSample(2, 3.8);
  w.busy.front(12, 'fullscreen');
  for (const vm of [12, 13]) {
    const use = w.busy.look(vm, 4);
    assert.equal(use.busy, null, `VM ${vm}: short memory and a full-screen window are its CI jobs' own, not a person's`);
    assert.equal(offWords(use), null);
    assert.equal(w.busy.anyway(vm), false, 'nothing to set aside');
  }
  assert.equal(offWords(w.busy.look(7, 4)), 'is stepping back: only 3.8 GB of memory free, and the next job needs 4 GB', "a person's PC still steps back");
  w.busy.pause(13, 'hour', 'Cara');
  assert.equal(offWords(w.busy.look(13, 4)), 'is paused until 1:00 PM PST', 'a pause holds a VM too');
  assert.equal(offWords(w.busy.look(12, 4)), null, "one VM's pause leaves the other");
  // A PC stepping back, then linked as a VM: its card no longer shows the old spell.
  w.busy.look(14, 4);
  assert.equal(w.busy.use(14).busy?.memory, true);
  vms.push(14);
  w.busy.look(14, 4);
  assert.equal(w.busy.use(14).busy, null);
});

test("a look reads the machine agent's front and the runner agent's sample, and forgets stale ones", () => {
  const w = world();
  w.busy.front(7, 'game');
  assert.equal(w.busy.look(7, 4).busy?.why, 'Cara is in a game');
  assert.equal(offWords(w.busy.use(7)), null, 'busy, so it leaves her room, but not stepping back');
  // The machine agent went quiet: its word is stale after BUSY.frontStaleMs, then 5 quiet minutes clear it.
  w.tick(BUSY.frontStaleMs);
  w.busy.look(7, 4);
  w.tick(BUSY.quietMs);
  assert.equal(w.busy.look(7, 4).busy, null);
  // Memory: 3 GB free is short of an 8-thread job's 8 GB but enough for none at all.
  w.setSample(10, 3);
  assert.equal(offWords(w.busy.look(7, 8)), 'is stepping back: only 3 GB of memory free, and the next job needs 8 GB');
  w.tick(BUSY.sampleStaleMs);
  w.busy.look(7, 8);
  w.tick(BUSY.quietMs);
  assert.equal(w.busy.look(7, 8).busy, null, 'a stale sample says nothing');
  // "Run CI anyway" while busy: the machine takes jobs again.
  w.busy.front(7, 'fullscreen');
  w.busy.look(7, 4);
  assert.equal(w.busy.anyway(7), true);
  assert.equal(offWords(w.busy.look(7, 4)), null);
  assert.equal(w.busy.anyway(8), false, 'a machine never seen is not busy');
});

test("/api/ci/pool shows a pause pressed since the pool's last pass, and leaves a machine lending no pool scheme alone", async () => {
  const { ciPoolRoutes } = await import('../src/routes/ci-pool.ts');
  const w = world();
  const machine = (id: number, use: unknown) => ({ id, name: `pc${id}`, limit: 16, used: 0, free: 16, off: null, use, standing: [], running: [] });
  const view = { at: T0, watching: false, line: [], machines: [machine(7, { pause: null, busy: null }), machine(8, null)] };
  w.busy.pause(7, 'hour', 'Cara');
  w.busy.pause(8, 'hour', 'Cara');
  let body = '';
  const res = { headersSent: false, setHeader() {}, writeHead: () => res, end: (b?: string) => (body = b ?? '') };
  const store = { canSee: () => true, listProjects: () => [], getSetting: () => null, getMachine: (id: number) => ({ id, owner_id: 1 }) };
  await ciPoolRoutes[0].handler({ res, app: { pool: { view: () => view }, ownerBusy: w.busy, store }, session: { name: 'Cara', uid: 1, admin: false } } as never);
  const [seven, eight] = JSON.parse(body).machines;
  assert.equal(seven.off, 'is paused until 1:00 PM PST');
  assert.equal(seven.use.pause.by, 'Cara');
  assert.equal(eight.use, null, 'its schemes run on standing runners, which a pause does not hold');
  assert.equal(eight.off, null);
});

test("the machine agent reads Windows' notification state as what is in front, and keeps its watcher up", async () => {
  const { frontOf, watchFront } = await import('../public/machine-agent.mjs');
  assert.deepEqual(['3', '2', '7', '4', '5', '1', '6', '?', ''].map(frontOf), ['game', 'fullscreen', 'fullscreen', 'presenting', null, null, null, undefined, undefined]);
  const { EventEmitter } = await import('node:events');
  const sent: unknown[] = [];
  type Child = InstanceType<typeof EventEmitter> & { stdout: InstanceType<typeof EventEmitter>; kill(): void };
  const children: Child[] = [];
  const start = (): Child => {
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => {} });
    children.push(c);
    return c;
  };
  const stop = watchFront({ send: (f: unknown) => sent.push(f), log: () => {}, start, again: 0 });
  // A line split over two reads is read once whole; a line it can't read sends nothing.
  children[0].stdout.emit('data', '3\r\n5\r');
  children[0].stdout.emit('data', '\n?\r\n2');
  assert.deepEqual(sent, ['game', null]);
  children[0].emit('close');
  const { until } = await import('./wait.ts');
  await until('the watcher started again', () => children.length === 2);
  stop();
});

// ---- Friends' PCs F4: lending hours, battery, metered, awake while a job runs, the upload cap ----
const manners = (over: Partial<Manners> = {}): Manners => ({ ...DEFAULT_MANNERS, ...over });
const EST = { zone: 'America/New_York' };

test("lending hours are the owner's own time zone's, may wrap midnight, and say when lending opens again", () => {
  // T0 is 12:00 PM PST, 3:00 PM EST.
  assert.equal(lendingOpen(null, T0), true, 'none set: any time');
  assert.equal(lendingOpen({ from: '09:00', to: '09:00', ...EST }, T0), true, 'equal ends: any time');
  assert.equal(lendingOpen({ from: '14:00', to: '16:00', ...EST }, T0), true, '3 PM in New York is inside 14:00-16:00 there');
  assert.equal(lendingOpen({ from: '14:00', to: '16:00', zone: 'America/Los_Angeles' }, T0), false, "it's noon in Los Angeles");
  assert.equal(lendingOpen({ from: '22:00', to: '08:00', ...EST }, T0), false);
  assert.equal(lendingOpen({ from: '22:00', to: '08:00', ...EST }, T0 + 9 * 60 * MIN), true, 'midnight in New York, inside a span that wraps it');
  assert.equal(lendingOpen({ from: '22:00', to: '08:00', ...EST }, T0 + 17 * 60 * MIN), false, '8:00 AM there, its end, is closed');
  assert.equal(heldWords(manners({ hours: { from: '22:00', to: '08:00', ...EST } }), { power: null, metered: null }, T0), 'outside its lending hours (lending again at 22:00 EST)');
});

test('on battery or on a metered connection nothing new starts, both on by default; unknown holds nothing; hours come first', () => {
  const none = { power: null, metered: null } as const;
  assert.equal(heldWords(manners(), none, T0), null);
  assert.equal(heldWords(manners(), { power: 'battery', metered: null }, T0), 'on battery');
  assert.equal(heldWords(manners(), { power: 'ac', metered: true }, T0), 'on a metered connection');
  assert.equal(heldWords(manners({ battery: false, metered: false }), { power: 'battery', metered: true }, T0), null, 'its owner switched both off');
  const closed = manners({ hours: { from: '22:00', to: '08:00', ...EST } });
  assert.match(heldWords(closed, { power: 'battery', metered: true }, T0) ?? '', /^outside its lending hours/);
  assert.equal(heldWords(closed, { power: 'battery', metered: null }, T0, true), 'on battery', '"Run now" passes the hours, not the battery');
});

test("a held machine's reason names it, nothing starts there, and a pause still comes first", () => {
  const job = { repo: 'r/5', id: 1, run: 1, name: 'tests', ship: false, first: false, since: T0, needs: { os: 'windows' as const, session: false, size: 4 } };
  const off = offWords({ pause: null, busy: null, held: 'on battery' });
  const pc = { id: 1, name: 'pip-laptop', priority: null, os: ['windows' as const], session: true, schemes: [5], limit: 16, free: 16, off };
  const [p] = place({ jobs: [{ ...job, scheme: 5 }], machines: [pc], now: T0, lastStart: new Map(), warm: new Map() });
  assert.equal(p.machine, null);
  assert.equal(p.why, 'pip-laptop is on battery');
  assert.equal(offWords({ pause: { until: null, by: 'Pip', at: T0, words: 'until resumed' }, busy: null, held: 'on battery' }), 'is paused until resumed');
});

test("a turn its owner didn't ask for gets the PC's Tools and Windows screen only while no manner holds it; its owner's own always (F4)", () => {
  const w = world();
  const pc = { id: 7, owner_id: 3 };
  assert.equal(w.busy.lendsNow(pc, [9]), true, 'nothing holds it');
  w.busy.front(7, null, { power: 'battery', metered: false });
  assert.equal(w.busy.lendsNow(pc, [9]), false, "someone else's turn, on battery");
  assert.equal(w.busy.lendsNow(pc, []), false, 'a turn nobody asked for');
  assert.equal(w.busy.lendsNow(pc, [9, 3]), true, 'its owner asked: their own PC is theirs to use');
  assert.equal(w.busy.lendsNow({ id: 7, owner_id: null }, [9]), false, 'no owner, no exemption');
});

test("a look reads the agent's power and network with its front, its owner's manners from settings, and forgets a stale word", () => {
  const w = world();
  w.busy.front(7, null, { power: 'battery', metered: false });
  assert.equal(offWords(w.busy.look(7, 4)), 'is on battery');
  assert.equal(w.busy.use(7).held, 'on battery', 'the card reads it without a pool pass');
  w.settings.set(mannersKey(7), { battery: false });
  assert.equal(w.busy.held(7), null, 'its owner lends on battery');
  w.busy.front(7, null, { power: 'ac', metered: true });
  assert.equal(w.busy.held(7), 'on a metered connection');
  w.tick(BUSY.frontStaleMs);
  assert.equal(w.busy.held(7), null, "a stale word says nothing: an agent that went quiet doesn't hold a PC forever");
  w.busy.front(7, null);
  assert.equal(w.busy.held(7), null, 'an agent from before F4 says neither');
  w.settings.set(mannersKey(7), { hours: { from: '22:00', to: '08:00', ...EST } });
  assert.equal(offWords(w.busy.look(7, 4)), 'is outside its lending hours (lending again at 22:00 EST)');
  // A test-box VM still keeps its owner's manners: only stepping back is for a person at the PC.
  const v = world([9]);
  v.busy.front(9, null, { power: 'battery', metered: null });
  assert.equal(v.busy.look(9, 4).held, 'on battery');
});

test('the agent is told to keep the PC awake only while a job of Citadel runs there', () => {
  let runs = false;
  const w = world([], () => runs);
  assert.deepEqual(w.busy.front(7, null), { awake: false });
  runs = true;
  assert.deepEqual(w.busy.front(7, 'game', { power: 'battery', metered: true }), { awake: true }, 'on battery too: holding new work back never stops a running one');
});

test("the card's manners change only the fields sent, and a bad one is refused in plain words", () => {
  assert.deepEqual(cleanManners(DEFAULT_MANNERS, { upload_mbps: 10 }), { ...DEFAULT_MANNERS, upload_mbps: 10 });
  assert.deepEqual(cleanManners(manners({ upload_mbps: 10 }), { battery: false, hours: { from: '22:00', to: '07:30', zone: 'Europe/Berlin' } }), { hours: { from: '22:00', to: '07:30', zone: 'Europe/Berlin' }, battery: false, metered: true, upload_mbps: 10 });
  assert.deepEqual(cleanManners(manners({ upload_mbps: 10 }), { upload_mbps: null }).valueOf(), DEFAULT_MANNERS);
  // The one job scheduler's switch per machine is gone (Cara, 2026-12-08, "Delete once 84 explained"): a card from before sends `scheduler`, and it changes nothing.
  assert.deepEqual(cleanManners(DEFAULT_MANNERS, { scheduler: true }), DEFAULT_MANNERS);
  assert.equal('scheduler' in DEFAULT_MANNERS, false);
  // #2672: the profile model's switch is gone (every PC is on it): a card from before sends `profile`, and it changes nothing.
  assert.deepEqual(cleanManners(DEFAULT_MANNERS, { profile: true }), DEFAULT_MANNERS);
  assert.deepEqual(cleanManners(DEFAULT_MANNERS, { profile: 'yes' }), DEFAULT_MANNERS);
  assert.equal('profile' in DEFAULT_MANNERS, false);
  for (const bad of [{ upload_mbps: 0 }, { upload_mbps: 2.5 }, { upload_mbps: '5' }, { battery: 'yes' }, { hours: { from: '25:00', to: '08:00', zone: 'UTC' } }, { hours: { from: '22:00', to: '08:00', zone: 'Mars/Olympus' } }, { hours: '22-08' }])
    assert.equal(typeof cleanManners(DEFAULT_MANNERS, bad), 'string', JSON.stringify(bad));
});

test("the routes: the agent's report takes power and network and answers awake; the owner's manners save and say what holds", async () => {
  const { ownerBusyAgentRoutes, ownerBusyRoutes } = await import('../src/routes/owner-busy.ts');
  const { Readable } = await import('node:stream');
  const w = world([], () => true);
  const route = (path: string) => [...ownerBusyAgentRoutes, ...ownerBusyRoutes].find((r) => r.path === path)!;
  const call = async (path: string, body: unknown, extra: Record<string, unknown>) => {
    let status = 0,
      out = '';
    const res = { headersSent: false, setHeader() {}, writeHead: (s: number) => ((status = s), res), end: (b?: string) => (out = b ?? '') };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } });
    try {
      await route(path).handler({ req, res, ...extra } as never);
    } catch (err) {
      return { status: (err as { status?: number }).status ?? 500, body: (err as Error).message };
    }
    return { status, body: JSON.parse(out) };
  };
  const machine = { id: 7, name: 'pip-laptop', owner_id: 1 };
  const agentApp = { ownerBusy: w.busy, machines: { authenticate: () => machine } };
  assert.deepEqual(await call('/api/machines/front', { front: null, power: 'battery', metered: false }, { app: agentApp }), { status: 202, body: { awake: true } });
  assert.equal(w.busy.held(7), 'on battery');
  assert.equal((await call('/api/machines/front', { front: null, power: 'solar' }, { app: agentApp })).status, 400);
  assert.equal((await call('/api/machines/front', { front: 'game' }, { app: agentApp })).status, 202, 'an agent from before F4');
  const store = { getSetting: <T>(k: string) => (w.settings.get(k) as T) ?? null, setSetting: (k: string, v: unknown) => w.settings.set(k, v) };
  const owner = { app: { ownerBusy: w.busy, store }, machine, session: { uid: 1, name: 'Pip', admin: false } };
  const saved = await call('/api/machines/:machine/manners', { battery: false, upload_mbps: 20 }, owner);
  assert.deepEqual(saved, { status: 200, body: { ...DEFAULT_MANNERS, battery: false, upload_mbps: 20, held: null } });
  assert.deepEqual(w.settings.get(mannersKey(7)), { ...DEFAULT_MANNERS, battery: false, upload_mbps: 20 });
  assert.equal((await call('/api/machines/:machine/manners', { upload_mbps: -1 }, owner)).status, 400);
  assert.equal((await call('/api/machines/:machine/manners', { battery: true }, { ...owner, session: { uid: 2, name: 'Someone', admin: false } })).status, 404, "only the PC's owner");
  // A VM follows its PC's (Cara, 2026-11-29, "Follow its PC"): a save on the VM is refused, naming the PC to set them on.
  const vmOwner = { ...owner, app: { ...owner.app, store: { ...store, getMachine: () => machine } }, machine: { id: 12, name: 'citadel-test-vm', owner_id: 1, vm_of: 7 } };
  assert.deepEqual(await call('/api/machines/:machine/manners', { battery: false }, vmOwner), { status: 400, body: "citadel-test-vm follows pip-laptop's lending hours and manners: set them on pip-laptop" });
  assert.equal(w.settings.has(mannersKey(12)), false, 'nothing saved for the VM');
});

test("a report sent to the machines' own address is taken and holds new work (#2964)", async (t) => {
  const { createServer } = await import('node:http');
  const { router } = await import('../src/http.ts');
  const { agentRoutes } = await import('../src/routes/machines.ts');
  const w = world([], () => true);
  const app = { ownerBusy: w.busy, machinesUrl: new URL('http://127.0.0.1:1'), machines: { authenticate: (req: { headers: { authorization?: string } }) => (req.headers.authorization ? { id: 7, name: 'pip-laptop', owner_id: 1 } : null) } };
  const agents = router(agentRoutes);
  const server = createServer((req, res) => {
    agents(app as never, req, res, new URL(req.url!, 'http://x'), null).catch((err: { status?: number }) => res.writeHead(err.status ?? 500).end());
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const send = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/machines/front`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ front: 'game', power: 'battery', metered: false }) });
  assert.equal((await send({})).status, 401);
  const res = await send({ authorization: 'Bearer pip' });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { awake: true });
  assert.equal(w.busy.held(7), 'on battery');
  assert.equal(w.busy.look(7, 4).busy?.why, 'Cara is in a game');
});

test('a VM follows its PC\'s lending hours and manners, and its PC\'s battery and network (Cara, 2026-11-29, "Follow its PC")', () => {
  const settings = new Map<string, unknown>([[mannersKey(7), { battery: true, metered: false, hours: { from: '22:00', to: '08:00', ...EST } }]]);
  const store = { getSetting: <T>(k: string) => (settings.get(k) as T) ?? null, setSetting: (k: string, v: unknown) => settings.set(k, v), deleteSetting: (k: string) => settings.delete(k), getMachine: (id: number) => (id === 12 ? { vm_of: 7 } : { vm_of: null }) };
  assert.deepEqual(mannersOf(store, 12), mannersOf(store, 7), "the VM reads its PC's row");
  assert.equal(mannersOf(store, 12).metered, false, "the PC's manners cover its VMs");
  assert.equal(mannersOf({ getSetting: store.getSetting }, 12).metered, true, 'a store that names no PC reads the machine itself');
  const busy = new OwnerBusy({ store, now: () => T0 + 12 * 3_600_000, sample: () => null, owner: () => 'Cara', vm: (id) => id === 12, ci: () => 0, running: () => false });
  busy.front(7, null, { power: 'battery', metered: false });
  assert.equal(busy.held(12), busy.held(7), "the VM is held whenever its PC is: its PC's hours, or its PC's battery");
  assert.notEqual(busy.held(12), null);
  busy.pause(7, 'hour', 'Cara');
  assert.ok(busy.use(12).pause, 'pausing the PC pauses its VM');
  assert.equal(busy.use(13).pause, null, 'a machine on no PC keeps its own');
});

test("Windows' connection cost reads as metered or not", { skip: spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH' }, async () => {
  const { FRONT_PS } = await import('../public/machine-agent.mjs');
  const costs = [{ NetworkCostType: 'Unrestricted' }, { NetworkCostType: 'Fixed' }, { NetworkCostType: 'Variable' }, { NetworkCostType: 'Unrestricted', Roaming: true }, { NetworkCostType: 'Unrestricted', OverDataLimit: true }, { NetworkCostType: 'Unknown' }, null];
  const r = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        // WinRT's NetworkInformation, stood in for by a type of the same name; no profile throws, as no network does.
        `Add-Type -TypeDefinition 'namespace Windows.Networking.Connectivity { public static class NetworkInformation { public static object Profile; public static object GetInternetConnectionProfile() { return Profile; } } }'`,
        FRONT_PS.split('\n').find((l) => l.startsWith('function Metered'))!,
        `$out = foreach ($c in ('${JSON.stringify(costs)}' | ConvertFrom-Json)) {`,
        `  $p = if ($c) { $p = [pscustomobject]@{ Cost = $c }; $p | Add-Member -PassThru ScriptMethod GetConnectionCost { $this.Cost } }`,
        `  [Windows.Networking.Connectivity.NetworkInformation]::Profile = $p`,
        `  Metered`,
        `}`,
        `$out -join ','`,
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0,1,1,1,1,?,?');
});

test('the machine agent reads power and network beside what is in front, and holds the PC awake only while told, letting go when Citadel goes quiet', async () => {
  const { frontOf, pcOf, awakeHold, AWAKE_PS, AWAKE_STALE_MS, FRONT_PS } = await import('../public/machine-agent.mjs');
  assert.deepEqual(['3 1 0', '5 0 1', '1 255 ?', '? 0 1'].map(frontOf), ['game', null, null, undefined]);
  assert.deepEqual(['3 1 0', '5 0 1', '1 255 ?', '3'].map(pcOf), [
    { power: 'ac', metered: false },
    { power: 'battery', metered: true },
    { power: null, metered: null },
    { power: null, metered: null },
  ]);
  assert.match(FRONT_PS, /GetSystemPowerStatus/);
  assert.match(AWAKE_PS(1234), /SetThreadExecutionState\(0x80000001\)/);
  assert.match(AWAKE_PS(1234), /Get-Process -Id 1234 /, 'it ends with the agent');
  assert.doesNotMatch(AWAKE_PS(1234) + FRONT_PS, /WakeTimer|WakeToRun|SetWaitableTimer/, 'nothing wakes a sleeping PC');
  const { EventEmitter } = await import('node:events');
  let now = T0;
  const kids: { killed: boolean }[] = [];
  const hold = awakeHold({
    log: () => {},
    now: () => now,
    start: () => {
      const c = Object.assign(new EventEmitter(), { killed: false, kill: () => (c.killed = true) });
      kids.push(c);
      return c;
    },
  });
  hold.set(false);
  assert.equal(kids.length, 0, 'no job: nothing held');
  hold.set(true);
  hold.set(true);
  assert.equal(kids.length, 1, 'one hold however often Citadel says so');
  hold.set(false);
  assert.equal(kids[0].killed, true);
  hold.set(true);
  now += AWAKE_STALE_MS - 1;
  hold.tick();
  assert.equal(hold.held(), true);
  now += 1;
  hold.tick();
  assert.deepEqual([hold.held(), kids[1].killed], [false, true], 'no word from Citadel for 5 minutes lets go');
});

test("the memory gate waits for a kind's measured memory where there is one, a GB a thread only where there isn't (friends' PCs F5)", () => {
  const guessed = { size: 4, measured: { threads: 3.2, runs: 5 } };
  assert.equal(memNeedGb(guessed), 4);
  assert.equal(memNeedGb({ size: 4, measured: null }), 4);
  const measured = { size: 4, measured: { threads: 3.2, runs: 5, mem: { gb: 10.5, runs: 8 } } };
  assert.equal(memNeedGb(measured), 10.5);
  const free = 8 * GB;
  assert.equal(new BusyWatch().see(quiet(T0, { memFree: free, memNeed: memNeedGb(guessed) * GB }), 'Cara'), null, 'guessed 4 GB fits in 8 free');
  assert.equal(new BusyWatch().see(quiet(T0, { memFree: free, memNeed: memNeedGb(measured) * GB }), 'Cara')?.why, 'only 8 GB of memory free, and the next job needs 10.5 GB');
});

test("a measured memory need over three quarters of a PC's memory counts as three quarters, so a bigger PC's peak never holds a small one for ever (friends' PCs F5 review)", () => {
  const w = world([]);
  w.setSample(2, 25);
  assert.equal(offWords(w.busy.look(7, 40)), null, '40 GB asked on a 32 GB PC with 25 free: capped at 24');
  w.setSample(2, 20);
  assert.equal(offWords(w.busy.look(7, 40)), 'is stepping back: only 20 GB of memory free, and the next job needs 24 GB');
});

/**
 * cara-desktop (32 threads), 2026-12-30, 10:43 to 11:07 AM PST, from runner_load: [time, the PC's CPU %, Hyper-V's own total %,
 * the sum of its guests' virtual processors in % of one thread]. Cara: "I am not doing anything much with my computer".
 */
const DEC30: [string, number, number, number][] = [
  ['10:43:29', 53.2, 75.0, 1358],
  ['10:44:01', 63.0, 65.0, 1359],
  ['10:44:33', 51.3, 21.0, 352],
  ['10:45:06', 58.4, 79.0, 1839],
  ['10:45:38', 79.9, 87.0, 1943],
  ['10:46:11', 81.4, 87.0, 1844],
  ['10:46:43', 65.5, 80.0, 1772],
  ['10:47:16', 78.2, 88.0, 1706],
  ['10:47:49', 81.3, 87.0, 1818],
  ['10:48:21', 76.5, 67.0, 1534],
  ['10:48:54', 51.8, 54.0, 1412],
  ['10:49:26', 55.3, 71.0, 1047],
  ['10:49:58', 81.9, 82.0, 1607],
  ['10:50:30', 63.1, 53.0, 859],
  ['10:51:03', 59.5, 90.0, 1821],
  ['10:51:35', 67.5, 48.0, 1106],
  ['10:52:07', 58.4, 53.0, 409],
  ['10:52:40', 80.2, 81.0, 1367],
  ['10:53:14', 77.4, 90.0, 1747],
  ['10:53:46', 63.4, 61.0, 1346],
  ['10:54:18', 57.6, 67.0, 1191],
  ['10:54:58', 81.1, 95.0, 1991],
  ['10:55:31', 92.6, 96.0, 1949],
  ['10:56:04', 96.4, 99.0, 2320],
  ['10:56:37', 91.0, 89.0, 2081],
  ['10:57:09', 72.9, 73.0, 1469],
  ['10:57:41', 64.3, 84.0, 1715],
  ['10:58:14', 82.3, 89.0, 2005],
  ['10:58:46', 75.5, 87.0, 2101],
  ['10:59:19', 84.2, 81.0, 1948],
  ['10:59:52', 84.0, 63.0, 827],
  ['11:00:25', 77.4, 72.0, 1316],
  ['11:00:57', 71.2, 54.0, 1165],
  ['11:01:29', 70.8, 77.0, 1512],
  ['11:02:02', 62.7, 83.0, 1965],
  ['11:02:34', 58.1, 57.0, 985],
  ['11:03:06', 82.3, 93.0, 2065],
  ['11:03:39', 88.6, 94.0, 2102],
  ['11:04:12', 85.9, 82.0, 1496],
  ['11:04:44', 74.7, 88.0, 2060],
  ['11:05:16', 79.7, 95.0, 2109],
  ['11:05:49', 93.9, 79.0, 2024],
  ['11:06:21', 79.6, 83.0, 1909],
  ['11:06:54', 63.2, 87.0, 1138],
];

test("the VMs' work in the PC's reading isn't its owner's own programs: cara-desktop's samples of Dec 30 make no busy spell", () => {
  const mean = (f: (r: (typeof DEC30)[number]) => number) => DEC30.reduce((a, r) => a + f(r), 0) / DEC30.length;
  // Why they come off: were guests left out of the PC's reading, Hyper-V's total would be the reading plus the guests.
  assert.ok(Math.abs(mean((r) => r[1]) - mean((r) => r[2])) < 5, "the PC's reading is Hyper-V's own total");
  assert.ok(mean((r) => r[3] / 32) > 40, "and over 40 points of it are the guests'");
  const w = new BusyWatch();
  for (const [at, cpu, total, guests] of DEC30) {
    const own = ownerCpu({ cpu, cores: 32, runners: [], hv: { total, vms: { wsl: guests } } });
    const now = Date.parse(`2026-12-30T${at}-08:00`);
    assert.equal(w.see({ now, front: null, ownerCpu: own, memFree: null, memNeed: 0 }, 'Cara'), null, `${at}: ${own}%`);
  }
  assert.equal(ownerCpu({ cpu: 90, cores: 32, runners: [], hv: { total: 90, vms: { wsl: 640 } } }), 70, 'her own programs beside a guest are still hers');
});

test('a test box Citadel holds is held for everyone, its owner included, and says why', () => {
  const store = { getSetting: () => null, setSetting: () => {}, deleteSetting: () => {} };
  let why: string | null = 'paused: Cara is in a game';
  const busy = new OwnerBusy({ store, now: () => T0, sample: () => null, owner: () => 'Cara', vm: () => true, boxHold: () => why });
  assert.equal(busy.held(14, true), why, 'a Run now is no way in: the box is about to go');
  assert.equal(busy.lendsNow({ id: 14, owner_id: 1 }, [1]), false);
  // Offline once it is down, it still says why it is.
  for (const runner of [true, false]) assert.equal(machineOff({ removing: false, links: { runner }, use: busy.look(14, 4) }, 'ci'), 'is paused: Cara is in a game');
  why = null;
  assert.equal(busy.held(14), null);
  assert.equal(busy.lendsNow({ id: 14, owner_id: 1 }, [1]), true);
});
