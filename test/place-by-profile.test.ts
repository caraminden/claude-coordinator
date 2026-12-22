// CI placed by the profile model on a PC switched onto it (#2543, Z3 of specs/ci-sizing-from-profiles.md, sections 5 and
// 8). Cara, 2026-11-30: "It seems like we just need to redesign how the scheduler works so we are ACTUALLY using my
// computers?"; standing, 2026-11-27: "if a machine doesnt have room, we can wait and load balance, not run the job starved".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SchedJob } from '../src/books.ts';
import { CHECK, checkStep, ciOver, type FitJob, type FitPlace, PROFILE, profileOf, riskAt, SHORT, shortProfile, waitWords, fits } from '../src/job-profile.ts';
import { fitPlaceOf, guestsOf, modelFree, vmsOf } from '../src/pool-fit.ts';
import { CHECK_KEY, PoolWatch } from '../src/pool-watch.ts';
import { type PoolPc, place as poolPlace, POOL, RunnerPool } from '../src/runner-pool.ts';
import { SchedGate, type GateModel } from '../src/sched-gate.ts';
import { place, type Ask, type Place } from '../src/scheduler.ts';
import type { WatchPlace } from '../src/sched-watch.ts';
import { deskPc, job, MIN, NOW, PEEK, pc, poolWorld } from './pool-fixtures.ts';

// A build: quiet, a 2-minute burst at 14 threads from 1:30, quiet again (steady 5.33). A lint: half a thread throughout.
const build: FitJob = { profile: profileOf([[1, 1, 1, 14, 14, 14, 14, 1, 1, 1, 1, 1].map((t) => [t, null] as [number, null])]), spec: 4 };
const lint: FitJob = { profile: profileOf([[0.5, 0.5, 0.5, 0.5].map((t) => [t, null] as [number, null])]), spec: 4 };
// cara-desktop: 32 threads, the owner using 6, no CI yet. Its steady line is 25.6 threads, its burst line 28.8.
const desk = (o: Partial<FitPlace> = {}): FitPlace => ({ threads: 32, share: 0.8, used: 6, ci: 0, limit: 32, now: NOW, ...o });
const kinds = new Map<string, FitJob>([
  ['build', build],
  ['lint', lint],
]);
const fitJob = (j: { name: string }) => kinds.get(j.name)!;
// A job that bursts to 14 threads in one run of `n`: two of them beside 9 threads of own use pass 90% only when both do.
const bursting = (n: number): FitJob => ({ profile: profileOf([[1, 1, 14, 14, 1, 1], ...Array.from({ length: n - 1 }, () => [1, 1, 1, 1, 1, 1])].map((r) => r.map((t) => [t, null] as [number, null]))), spec: 4 });
// 1 in 49 draws: under the 1 in 20 allowed.
const rare = bursting(7);

test("the pool: on a PC with `fit`, fits() alone decides CPU room: booked sizes that say 0 free start a job, and free threads don't start a burst the PC can't take", () => {
  // Today's rule 6, Cara's 5:47 PM screenshot: two builds booked at 17 threads each say "0 free" at 12% CPU.
  const quiet = pc({ id: 1, name: 'cara-desktop', limit: 32, free: 0, most: 25, fit: { place: desk(), running: [] } });
  const b = job({ id: 1, scheme: PEEK, name: 'build', needs: { os: 'linux', session: false, size: 17 } });
  assert.equal(poolPlace({ jobs: [b], machines: [quiet], now: NOW, lastStart: new Map(), warm: new Map(), fitJob })[0].machine, 1);
  // Without the switch the same PC keeps the job waiting, as before.
  const { fit: _, ...off } = quiet;
  assert.equal(poolPlace({ jobs: [b], machines: [off], now: NOW, lastStart: new Map(), warm: new Map(), fitJob })[0].why, 'room on cara-desktop: needs 17 threads, 0 free');
  // The reverse: books that say 16 free, and a build just started there, whose burst with a second would pass 90%.
  const busy = pc({ id: 1, name: 'cara-desktop', limit: 32, free: 16, most: 25, fit: { place: desk(), running: [{ ...build, startedAt: NOW }] } });
  const [p] = poolPlace({ jobs: [b], machines: [busy], now: NOW, lastStart: new Map(), warm: new Map(), fitJob });
  assert.equal(p.machine, null);
  assert.equal(p.why, 'cara-desktop would pass 90% if this build bursts beside the 1 running (200 of 200 draws pass 90% (28.8 threads) in the next 8 min; at most 10 may)');
  // A lint beside the same build fits: it counts at its half thread, not a 4-thread floor.
  const l = job({ id: 2, scheme: PEEK, name: 'lint', needs: { os: 'linux', session: false, size: 4 } });
  assert.equal(poolPlace({ jobs: [l], machines: [busy], now: NOW, lastStart: new Map(), warm: new Map(), fitJob })[0].machine, 1);
});

test('the pool: each start in a look counts for the jobs after it, and a job waited 2 minutes holds the PC only when it would fit once the CI there ends', () => {
  const m = pc({ id: 1, name: 'cara-desktop', limit: 32, free: 0, most: 25, fit: { place: desk(), running: [] } });
  const jobs = [1, 2, 3].map((id) => job({ id, scheme: PEEK, name: 'build', since: NOW - id, needs: { os: 'linux', session: false, size: 17 } }));
  const out = poolPlace({ jobs, machines: [m], now: NOW, lastStart: new Map(), warm: new Map(), fitJob });
  // Two builds bursting together are 6 + 28 = 34 of 32 threads: only one starts, the next two wait on it.
  assert.deepEqual(
    out.map((p) => p.machine),
    [1, null, null],
  );
  assert.match(out[1].why!, /would pass 90% if this build bursts beside the 1 running/);
  // Waited past the hold: it would fit alone, so nothing smaller starts there meanwhile.
  const old = job({ id: 4, scheme: PEEK, name: 'build', since: NOW - POOL.bigHoldMs, needs: { os: 'linux', session: false, size: 17 } });
  const small = job({ id: 5, scheme: PEEK, name: 'lint', since: NOW - 1 });
  const beside = pc({ id: 1, name: 'cara-desktop', limit: 32, free: 0, most: 25, fit: { place: desk(), running: [{ ...build, startedAt: NOW }] } });
  const held = poolPlace({ jobs: [old, small], machines: [beside], now: NOW, lastStart: new Map(), warm: new Map(), fitJob });
  assert.match(held[0].why!, /nothing smaller starts there meanwhile$/);
  assert.equal(held[1].why, 'held for a bigger job ahead of it on cara-desktop');
  // The owner in a game (22 threads of their own): the build fits not even alone, so it isn't held for and the lint starts.
  const game = pc({ id: 1, name: 'cara-desktop', limit: 32, free: 0, most: 25, fit: { place: desk({ used: 22 }), running: [] } });
  const let2 = poolPlace({ jobs: [old, small], machines: [game], now: NOW, lastStart: new Map(), warm: new Map(), fitJob });
  assert.match(let2[0].why!, /the PC's own use leaves too little to hold it for$/);
  assert.equal(let2[1].machine, 1);
});

test("the owner's floor: the steady line at the share (70% while busy), the owner's CI limit, and the self-check's halved chance all refuse through fits()", () => {
  const start = (place: FitPlace, risk?: number, limit = 32) => poolPlace({ jobs: [job({ id: 1, scheme: PEEK, name: 'build' })], machines: [pc({ id: 1, name: 'cara-desktop', limit, fit: { place, running: [], ...(risk === undefined ? {} : { risk }) } })], now: NOW, lastStart: new Map(), warm: new Map(), fitJob })[0];
  // Own use 19: with the build's steady 5.33 that is 24.33 of 25.6 threads at 80%, and over the 22.4 of 70%.
  assert.equal(start(desk({ used: 19 })).machine, 1);
  assert.match(start(desk({ used: 19, share: 0.7 })).why!, /^cara-desktop has no steady room for this build on top of the PC's own use \(steady use would be 24\.33 threads, over the share of 22\.4\)/);
  // Its owner lets CI use 4 threads: the build's steady 5.33 is past it.
  assert.equal(start(desk({ limit: 4 }), undefined, 4).why, 'too big for now: needs 5.3 threads, and the most CI may use on any machine for it is 4');
  // A PC whose self-check halved its chance to nothing: a pair that passes 90% in about 2% of the draws starts at 1 in 20, and waits at none.
  const beside = [{ ...rare, startedAt: NOW }];
  const pair = (risk?: number) =>
    poolPlace({ jobs: [job({ id: 1, scheme: PEEK, name: 'rare' })], machines: [pc({ id: 1, name: 'cara-desktop', limit: 32, fit: { place: desk({ used: 9 }), running: beside, ...(risk === undefined ? {} : { risk }) } })], now: NOW, lastStart: new Map(), warm: new Map(), fitJob: () => rare })[0];
  const chance = fits(desk({ used: 9 }), beside, rare, { seed: (1 ^ Math.floor(NOW / 30_000)) >>> 0 }).risk;
  assert.ok(chance > 0 && chance <= PROFILE.risk, `${chance}`);
  assert.equal(pair().machine, 1);
  assert.equal(pair(riskAt(CHECK.steps)).machine, null);
});

const schedDesk = (fit: Place['fit'], o: Partial<Place> = {}): Place => ({ id: 'm1', type: 'machine', name: 'cara-desktop', owner: 1, os: ['windows', 'linux'], threads: 32, measured: 6, takes: { ci: { schemes: [PEEK], threads: 32 }, turn: { schemes: [PEEK], jobs: 4 } }, jobs: [], ...(fit ? { fit } : {}), ...o });
const ciAsk = (key: string, j: FitJob | undefined, o: Partial<Ask> = {}): Ask => ({ kind: 'ci', key, scheme: PEEK, asker: {}, needs: { os: 'linux' }, size: 17, where: 'm1', since: NOW - MIN, seq: Number(key), ...(j ? { job: j } : {}), ...o });

test('the scheduler: on a place with `fit`, a CI ask with its kind is placed by fits() alone, whatever its books say; a turn there is placed as before', () => {
  // Two builds booked at 17 each fill the books (34 of 25 threads): the old rule waits, the model starts a third job's lint.
  const books: Place['jobs'] = [0, 0].map(() => ({ kind: 'ci' as const, size: 17, scheme: PEEK, seen: true }));
  const running = [0, 0].map(() => ({ ...build, startedAt: NOW - 6 * MIN }));
  const on = schedDesk({ place: desk(), running }, { jobs: books });
  assert.equal(place({ asks: [ciAsk('1', undefined)], places: [schedDesk(undefined, { jobs: books })], now: NOW })[0].state, 'waiting');
  assert.equal(place({ asks: [ciAsk('1', build)], places: [on], now: NOW })[0].state, 'placed', 'both builds are past their bursts: a third fits');
  // Fresh builds (their bursts ahead): a third waits, in the model's words, and two asked together don't both start.
  const fresh = schedDesk({ place: desk(), running: running.map((r) => ({ ...r, startedAt: NOW })) }, { jobs: books });
  const a = place({ asks: [ciAsk('1', build)], places: [fresh], now: NOW })[0];
  assert.equal(a.state, 'waiting');
  assert.match(a.why!, /^cara-desktop would pass 90% if this CI job bursts beside the 2 running/);
  const pair = place({ asks: [ciAsk('1', build), ciAsk('2', build, { since: NOW - 1 })], places: [schedDesk({ place: desk(), running: [] })], now: NOW });
  assert.deepEqual(
    pair.map((x) => x.state),
    ['placed', 'waiting'],
  );
  // A turn has no profile: it is placed by the room rule, with or without the switch.
  const turn: Ask = { kind: 'turn', key: 't', scheme: PEEK, asker: { person: 1 }, size: 3, where: 'm1', since: NOW };
  assert.deepEqual(place({ asks: [turn], places: [on], now: NOW })[0], place({ asks: [turn], places: [schedDesk(undefined, { jobs: books })], now: NOW })[0]);
});

test('the pool and the scheduler answer the same for the same PC and job: the same seed, the same draws', () => {
  // A PC at the margin, where the draw decides: both placers must agree for every job id.
  const margin = desk({ used: 9 });
  // 1 in 16 draws: just past 1 in 20, so the 200 draws of one seed pass and another's don't.
  const mixed = bursting(4);
  const running = [{ ...mixed, startedAt: NOW }];
  let starts = 0;
  for (let id = 1; id <= 40; id++) {
    const viaPool = poolPlace({ jobs: [job({ id, scheme: PEEK, name: 'mixed' })], machines: [pc({ id: 1, name: 'cara-desktop', limit: 32, fit: { place: margin, running } })], now: NOW, lastStart: new Map(), warm: new Map(), fitJob: () => mixed })[0];
    const viaSched = place({ asks: [ciAsk(String(id), mixed)], places: [schedDesk({ place: margin, running })], now: NOW })[0];
    assert.equal(viaSched.state === 'placed', viaPool.machine !== null, `job ${id}`);
    starts += Number(viaPool.machine !== null);
  }
  assert.ok(starts > 0 && starts < 40, `the margin is a margin: ${starts} of 40 start`);
});

const row = (o: Partial<SchedJob> & Pick<SchedJob, 'kind' | 'key'>): SchedJob => ({
  id: 0,
  project_id: PEEK,
  ticket_id: null,
  person_id: null,
  asker: null,
  label: null,
  place: 'machine',
  machine_id: 1,
  asked_at: NOW - 5 * MIN,
  started_at: NOW,
  ended_at: null,
  wait_why: null,
  over: null,
  size: 17,
  cores: null,
  outcome: null,
  rank: null,
  booked_at: null,
  exempt: 0,
  ...o,
});

test("the gate: with the pool's model, a switched-on machine's CI jobs come from the books with their starts, and a booking counts for the next ask", () => {
  const place1: WatchPlace = { id: 'm1', type: 'machine', name: 'cara-desktop', owner: 1, os: ['windows', 'linux'], threads: 32, measured: 6, takes: { ci: { schemes: [PEEK], threads: 32 } } };
  const rows = [row({ kind: 'ci', key: 'o/peek#1' }), row({ kind: 'ci', key: 'o/peek#2' })];
  // As the books do: a booking for a job they don't have yet makes its row, not started.
  const book = (rs: { kind: SchedJob['kind']; key: string }[]) => {
    for (const b of rs) if (!rows.some((r) => r.key === b.key)) rows.push(row({ kind: b.kind, key: b.key, started_at: null }));
  };
  const gate = new SchedGate({ places: () => [place1], open: () => rows, book, now: () => NOW });
  const model: GateModel = { place: (m) => (m === 1 ? { place: desk() } : undefined), job: () => build };
  const ask = (key: string, j: FitJob) => ({ kind: 'ci' as const, key, machine: 1, scheme: PEEK, size: 17, since: NOW - MIN, seq: 3, needs: { os: 'linux' as const }, job: j });
  // Two builds just started, by the books: a third waits for their bursts; without the model the books' 34 threads say the same in the old words.
  assert.match(gate.ask([ask('o/peek#3', build)], model).get('o/peek#3')!, /would pass 90% if this CI job bursts beside the 2 running/);
  // With the job's name, as the pool sends it, the line names it.
  assert.match(gate.ask([ask('o/peek#3', { ...build, name: 'build' })], model).get('o/peek#3')!, /would pass 90% if this build bursts beside the 2 running/);
  assert.match(gate.ask([ask('o/peek#3', build)]).get('o/peek#3')!, /^room on cara-desktop: needs 17 threads/);
  // One build there: a second booked now (a lease, not started) counts as a whole run ahead for the ask after it.
  rows.pop();
  rows[0].started_at = NOW - 6 * MIN;
  assert.equal(gate.ask([ask('o/peek#4', build)], model).get('o/peek#4'), null);
  assert.match(gate.ask([ask('o/peek#5', build)], model).get('o/peek#5')!, /would pass 90%/);
});

test("the gate: a short kind's jobs past 105 s count at their spec, not their small booking (#2819)", () => {
  const place1: WatchPlace = { id: 'm1', type: 'machine', name: 'cara-desktop', owner: 1, os: ['linux'], threads: 32, measured: 6, takes: { ci: { schemes: [PEEK], threads: 32 } } };
  const short: FitJob = { profile: shortProfile(Array.from({ length: SHORT.runs }, () => ({ ms: 28_000, read: null }))), spec: 4, booked: 1 };
  // Six of them beside the owner's 10 threads: 16 of 25.6 at a thread each, 34 at 4.
  const answer = (started_at: number) => {
    const rows = [1, 2, 3, 4, 5, 6].map((n) => row({ kind: 'ci', key: `o/peek#${n}`, size: 1, started_at }));
    const gate = new SchedGate({ places: () => [place1], open: () => rows, book: () => {}, now: () => NOW });
    const model: GateModel = { place: (m) => (m === 1 ? { place: desk({ used: 10 }) } : undefined), job: () => short };
    const job: FitJob = { profile: null, spec: 4 };
    return gate.ask([{ kind: 'ci', key: 'o/peek#9', machine: 1, scheme: PEEK, size: 4, since: NOW - MIN, seq: 3, needs: { os: 'linux' }, job }], model).get('o/peek#9');
  };
  assert.equal(answer(NOW), null);
  assert.match(answer(NOW - 2 * MIN)!, /steady/);
});

test("the pool, end to end: with no switch (#2672), a PC the old booked sizes filled with three jobs starts one build and the other repo's lint, and the line says why the second build waits", () => {
  const profile = (_repo: string, name: string) => fitJob({ name })?.profile ?? null;
  const model = () => ({ profile, kwin: () => 1, risk: () => PROFILE.risk });
  // Before #2672 a PC whose owner hadn't switched it on started three 4-thread jobs here (12 of the 19 threads the share
  // left, by booked sizes); every PC is on the model now, so the same pool and PC start what fits() allows.
  // A fresh pool on the PC starts one build (two bursts would pass 90%) and the other repo's lint; the second build's line says why.
  // (A lint with the builds' labels would wait behind the build: GitHub may hand its runner that one, #2541.)
  const w2 = poolWorld({ limit: 32, model });
  w2.desk.pc = { threads: 32, used: 6 };
  w2.desk.session = false;
  const v = w2.pool.pass(w2.sight([w2.j(w2.peek, 1, { name: 'build' }), w2.j(w2.peek, 2, { name: 'build' }), w2.j(w2.toc, 3, { name: 'lint' })]));
  assert.deepEqual(w2.starts.map((s) => s.job).sort(), [1, 3]);
  const waits = v.line.find((j) => j.id === 2)!;
  assert.match(waits.why!, /^cara-desktop would pass 90% if this build bursts beside the 2 running/);
  const card = v.machines.find((m) => m.id === 1)!;
  assert.equal(card.model, true);
  // Its free room is the steady line's: 25.6 less the owner's 6, the build's 4 and the lint's 0.125 (each run ends inside
  // the 16-step horizon, so its threads are spread over it: levelAt).
  assert.equal(card.free, 15.5);
  // Same labels (#2541): the lint's runner may be handed the second build, so it is drawn as that build and waits behind it.
  const w3 = poolWorld({ limit: 32, model });
  w3.desk.pc = { threads: 32, used: 6 };
  w3.desk.session = false;
  const v3 = w3.pool.pass(w3.sight([w3.j(w3.peek, 1, { name: 'build' }), w3.j(w3.peek, 2, { name: 'build' }), w3.j(w3.peek, 3, { name: 'lint' })]));
  assert.deepEqual(
    w3.starts.map((s) => s.job),
    [1],
  );
  for (const id of [2, 3]) assert.match(v3.line.find((j) => j.id === id)!.why!, /would pass 90% if this build bursts|starts after "build"/, `job ${id}`);
});

test('fitPlaceOf and modelFree: own use is the whole PC less its CI slots, a Windows slot corrected', () => {
  const p = fitPlaceOf(
    {
      pc: { threads: 32, used: 20 },
      cpu: [
        { runner: 'a', threads: 5, os: 'windows' },
        { runner: 'b', threads: 3, os: 'linux' },
      ] as never,
      limit: 24,
    },
    1.4,
    NOW,
    0.8,
  )!;
  assert.deepEqual([p.used, p.ci, p.share, p.limit], [20, 10, 0.8, 24]);
  assert.equal(fitPlaceOf({ pc: null, limit: 8 }, 1, NOW, 0.8), null);
  // 25.6 less own use 10 and the lint's 4 steps of 0.5 over the 16-step horizon (levelAt), as fits() counts it.
  assert.equal(modelFree({ place: p, running: [{ ...lint, startedAt: NOW }] }), 15.5);
  assert.equal(modelFree(undefined), 0);
  // The PC's id comes through, so a kind counts by that PC's own runs (Profile.on): 25.6 less own use 15 less the lint's 4
  // steps of 4 threads there over the 16-step horizon (1); on another PC the pool-wide 4 steps of 0.5 (0.13).
  const on = fitPlaceOf({ id: 7, pc: { threads: 32, used: 20 }, cpu: [{ runner: 'a', threads: 5, os: 'windows' }] as never, limit: 24 }, 1, NOW, 0.8)!;
  const here = { ...lint, profile: { ...lint.profile!, on: new Map([[7, profileOf([[4, 4, 4, 4].map((t) => [t, null] as [number, null])])!]]) } };
  assert.equal(on.id, 7);
  assert.equal(modelFree({ place: on, running: [{ ...here, startedAt: NOW }] }), 9.6);
  assert.equal(modelFree({ place: { ...on, id: 2 }, running: [{ ...here, startedAt: NOW }] }), 10.5);
});

test("the wait in the model's words names the PC, the line and the jobs beside it", () => {
  const f = fits(
    desk(),
    [0, 0].map(() => ({ ...build, startedAt: NOW })),
    build,
    { seed: 1 },
  );
  assert.equal(waitWords('cara-desktop', 'build', 2, f), `cara-desktop would pass 90% if this build bursts beside the 2 running (${f.why})`);
  assert.match(waitWords('cara-desktop', 'build', 0, fits(desk({ used: 24 }), [], build)), /^cara-desktop has no steady room for this build on top of the PC's own use/);
  assert.match(waitWords('caras-laptop', 'build', 1, fits(desk({ limit: 2 }), [], build)), /^caras-laptop's owner lets CI use less than this build would take beside the 1 running/);
});

test('the self-check: CI minutes over 90% that the PC alone would not have been, and a step a day: halved past 2%, restored when back under', () => {
  const r = (used: number, ci: number) => ({ used, windows: ci, linux: 0, threads: 32 });
  // 100 samples of CI running: 3 over 90% by CI's doing, 1 over by the owner's own (own use 30 of 32), 1 with no CI at all.
  const day = [...Array.from({ length: 96 }, () => r(20, 8)), r(30, 8), r(31, 10), r(29.5, 5), r(31.5, 1), r(31, 0)];
  assert.deepEqual(ciOver(day, 1), { ran: 50, over: 1.5 });
  // The Windows correction counts the slot's real use: at 1.4, r(31.5, 1) is still the owner's own.
  assert.deepEqual(ciOver([r(30, 2)], 1.4), { ran: 0.5, over: 0.5 });
  const DAY = CHECK.everyMs;
  const bad = { ran: 100, over: 3 };
  const good = { ran: 100, over: 2 };
  assert.deepEqual(checkStep(undefined, bad, NOW), { step: 1, at: NOW });
  assert.deepEqual(checkStep(undefined, good, NOW), { step: 0, at: NOW });
  // Not twice in a day; then one more halving while it stays over, up to CHECK.steps, and a step back a day once under.
  const one = { step: 1, at: NOW };
  assert.equal(checkStep(one, bad, NOW + DAY - 1), one);
  assert.deepEqual(checkStep(one, bad, NOW + DAY), { step: 2, at: NOW + DAY });
  assert.deepEqual(checkStep(one, good, NOW + DAY), { step: 0, at: NOW + DAY });
  assert.deepEqual(checkStep({ step: CHECK.steps, at: NOW }, bad, NOW + DAY), { step: CHECK.steps, at: NOW });
  assert.deepEqual(checkStep(one, { ran: 0, over: 0 }, NOW + DAY), { step: 0, at: NOW + DAY });
  assert.deepEqual([riskAt(0), riskAt(1), Math.floor(riskAt(CHECK.steps) * PROFILE.draws)], [0.05, 0.025, 0]);
});

test("the watcher keeps each switched-on PC's step in the settings and shows every PC's count; a PC off the model keeps no step", () => {
  const at = PROFILE.winFrom + 2 * 86_400_000;
  const load = (machine: number, cpu: number, slot: number) => ({ machine_id: machine, at: at - 1000, data: JSON.stringify({ os: 'windows', cores: 10, cpu, runners: [{ cpu: slot }] }) });
  // Both PCs: 4 samples with CI running, 1 of them over 90% by CI's doing (25%).
  const rows = [7, 8].flatMap((m) => [load(m, 95, 30), load(m, 50, 30), load(m, 50, 30), load(m, 50, 30)]);
  const settings = new Map<string, unknown>();
  let now = at;
  const w = new PoolWatch({
    store: { poolTraces: () => [], poolWouldSave: () => {}, runnerLoadSince: () => rows, getSetting: <T>(k: string) => (settings.get(k) as T) ?? null, setSetting: (k, v) => void settings.set(k, v) },
    scheme: () => null,
    on: (m) => m === 7,
    now: () => now,
    log: () => {},
  });
  assert.equal(w.model().risk(7), PROFILE.risk / 2);
  assert.equal(w.model().risk(8), PROFILE.risk);
  assert.deepEqual(w.check(7), { ran: 2, over: 0.5, step: 1, risk: PROFILE.risk / 2 });
  assert.deepEqual(w.check(8), { ran: 2, over: 0.5, step: 0, risk: PROFILE.risk });
  assert.deepEqual(settings.get(CHECK_KEY), { 7: { step: 1, at } });
  assert.equal(w.check(9), null);
  // A restart a day on reads the kept step and halves again: the step outlives the process.
  now = at + CHECK.everyMs;
  const w2 = new PoolWatch({
    store: { poolTraces: () => [], poolWouldSave: () => {}, runnerLoadSince: () => rows.map((r) => ({ ...r, at: now - 1000 })), getSetting: <T>(k: string) => (settings.get(k) as T) ?? null, setSetting: (k, v) => void settings.set(k, v) },
    scheme: () => null,
    on: (m) => m === 7,
    now: () => now,
    log: () => {},
  });
  assert.equal(w2.model().risk(7), PROFILE.risk / 4);
});

const GB = 1024 ** 3;

test("fitPlaceOf: a PC's memory in GB, CI's the runners' trees, and its owner's kept threads (#2544)", () => {
  const p = fitPlaceOf(
    {
      pc: { threads: 16, used: 4 },
      cpu: [
        { runner: 'a', threads: 1, os: 'windows', mem: 5 * GB },
        { runner: 'b', threads: 1, os: 'linux' },
      ] as never,
      limit: 16,
      mem: { total: 31.5 * GB, free: 21.5 * GB },
      keep: 4,
    },
    1,
    NOW,
    0.8,
  )!;
  assert.deepEqual([p.mem, p.keep], [{ total: 31.5, used: 10, ci: 5 }, 4]);
  // No reading, no memory check; no floor kept, none on the place.
  const q = fitPlaceOf({ pc: { threads: 16, used: 4 }, limit: 16, mem: null }, 1, NOW, 0.8)!;
  assert.deepEqual([q.mem, q.keep], [undefined, undefined]);
  // The card's free room: the steady line's 12.8 less 4 kept and 2 own (4 used, 2 of it the runners') = 6.8.
  assert.equal(modelFree({ place: p, running: [] }), 6.8);
});

test("the scheduler: a switched-on PC's memory is checked on its path too, in the model's words (#2544)", () => {
  const peak = (gb: number): FitJob => ({
    profile: profileOf([
      [
        [1, gb],
        [1, gb],
        [1, gb],
      ],
    ]),
    spec: 1,
  });
  const laptop = (used: number) => schedDesk({ place: desk({ threads: 16, used: 2, ci: 2, mem: { total: 31.5, used, ci: 2 } }), running: [0, 1].map(() => ({ ...peak(5.1), startedAt: NOW - 6 * MIN })) });
  const a = place({ asks: [ciAsk('1', peak(12.5))], places: [laptop(8)], now: NOW })[0];
  assert.equal(a.state, 'waiting');
  assert.match(a.why!, /^cara-desktop has no memory for this CI job beside the 2 running \(its own memory and every job's peak would be 28\.7 GB/);
  assert.equal(place({ asks: [ciAsk('1', peak(12.5))], places: [laptop(6)], now: NOW })[0].state, 'placed');
});

test('the pool: "Keep for me" lowers the most new jobs start under on a PC off the model too, and a PC keeping none is as before (#2544)', () => {
  const peek = 'caraminden/peek-auras';
  const desk7 = (o: Partial<PoolPc>): PoolPc => ({ id: 1, name: 'cara-desktop', priority: null, os: ['windows', 'linux'], session: false, schemes: [PEEK], limit: 32, off: null, hosts: ['DESK'], pc: { threads: 32, used: 6 }, ...o });
  const most = (m: PoolPc) => {
    const pool = new RunnerPool({
      scheme: (r) => (r === peek ? { id: PEEK, name: 'Peek Auras' } : null),
      first: () => 'caraminden/claude-coordinator',
      machines: () => [m],
      store: { poolLook: () => {}, poolOpen: () => [], poolLastStarts: () => [] },
      log: () => {},
      now: () => NOW,
      start: async () => ({ name: '', ok: true, output: '' }),
    });
    pool.pass({ jobs: [], runs: new Set(), known: new Set(), repos: new Set([peek]) });
    return pool.view().machines[0].pc?.most;
  };
  assert.equal(most(desk7({})), 25);
  assert.equal(most(desk7({ keep: 6 })), 19);
});

// 2026-12-01 on cara-desktop: Peek's `test` was placed beside jobs running in its test VMs ("0 of 200 draws pass 90%"),
// and the PC read 93 to 99% a minute later. Cara: "Do what you can to figure out the slowdown", then "Fix it now".
test("a PC's test VMs: the jobs running in them count ahead on the PC, and a VM running one reads as CI's use, not the PC's own", () => {
  const perf = { profile: null, spec: 4, startedAt: NOW - MIN };
  const pcs = [
    { id: 1, pc: { threads: 32, used: 20 } },
    { id: 2, host: 1, pc: { threads: 8, used: 3 } },
    { id: 3, host: 1, pc: { threads: 8, used: 5 } },
    { id: 4, host: 9, pc: { threads: 8, used: 7 } },
    { id: 5, host: 1, pc: { threads: 8, used: 7 } },
  ];
  const vms = vmsOf({ id: 1 }, pcs);
  assert.deepEqual(
    vms.map((v) => v.id),
    [2, 3, 5],
  );
  // VM 2 runs a job: its 3 threads are CI's. VM 3 runs none: its 5 stay the PC's own use. VM 4 is on another PC.
  // VM 5 reads 7 with one 4-thread job: only 4 come off the PC's own use, so the PC never looks emptier than its reading.
  const g = guestsOf(vms, (m) => (m === 3 ? [] : [perf]));
  assert.deepEqual(g, { running: [perf, perf], ci: 7 });
  assert.equal(fitPlaceOf({ pc: { threads: 32, used: 20 }, limit: 32 }, 1, NOW, 0.8, g.ci)!.ci, 7);
});

test('the pool: a build that would start on a quiet PC waits while jobs run in its test VMs, and starts once they end', () => {
  const profile = (_repo: string, name: string) => fitJob({ name })?.profile ?? null;
  const box = (id: number) => deskPc({ id, name: `box-${id}`, session: true, vm: true, host: 1, hosts: [`BOX${id}`], schemes: [PEEK], pc: { threads: 8, used: 4 } });
  const w = poolWorld({ limit: 32, model: () => ({ profile, kwin: () => 1, risk: () => PROFILE.risk }), more: [box(2), box(3), box(4)] });
  // The PC reads 18 threads, 12 of them its three VMs': each runs a desktop job (4 threads by its labels' size, never traced).
  w.desk.pc = { threads: 32, used: 18 };
  w.desk.session = false;
  const inVm = [2, 3, 4].map((m) => w.j(w.peek, 10 + m, { name: 'capture', status: 'in_progress', runner: `BOX${m}-desktop` }));
  const build1 = w.j(w.peek, 1, { name: 'build' });
  // Own use 6, the VM jobs 12 flat, the build's burst to 14: 32 of 28.8 threads.
  const v = w.pool.pass(w.sight([...inVm, build1]));
  assert.equal(w.starts.length, 0);
  assert.match(v.line.find((j) => j.id === 1)!.why!, /^cara-desktop would pass 90% if this build bursts beside the 3 running/);
  // The VM jobs ended and the PC reads its own 6: the build starts.
  w.desk.pc = { threads: 32, used: 6 };
  w.tick(MIN);
  w.pool.pass(w.sight([build1]));
  assert.deepEqual(
    w.starts.map((s) => [s.job, s.machine]),
    [[1, 1]],
  );
  // Every PC is on the model with no switch (#2672); its test VMs never are.
  const cards = w.pool.pass(w.sight([build1])).machines;
  assert.deepEqual(
    cards.map((m) => [m.id, m.model === true]),
    [
      [1, true],
      [2, false],
      [3, false],
      [4, false],
    ],
  );
});

test("the gate: CI jobs the books have in a PC's test VM count ahead on the PC for the scheduler's ask", () => {
  const pcPlace: WatchPlace = { id: 'm1', type: 'machine', name: 'cara-desktop', owner: 1, os: ['windows', 'linux'], threads: 32, measured: 18, takes: { ci: { schemes: [PEEK], threads: 32 } } };
  const vmPlace: WatchPlace = { id: 'm2', type: 'machine', name: 'box', owner: 1, os: ['windows'], threads: 8, measured: 4, host: 'm1', takes: { ci: { schemes: [PEEK], threads: 8 } } };
  const flat: FitJob = { profile: null, spec: 4 };
  const rows = [3, 4, 5].map((n) => row({ kind: 'ci', key: `o/peek#${n}`, machine_id: 2, started_at: NOW - MIN }));
  const gate = new SchedGate({ places: () => [pcPlace, vmPlace], open: () => rows, book: () => {}, now: () => NOW });
  // The pool's place for the PC: 22 threads read, 12 of them its VMs' CI.
  const model: GateModel = { place: (m) => (m === 1 ? { place: desk({ used: 22, ci: 12 }), guests: { ci: 12, vms: [{ id: 2, used: 12 }] } } : undefined), job: (k) => (k === 'o/peek#9' ? build : flat) };
  const ask = { kind: 'ci' as const, key: 'o/peek#9', machine: 1, scheme: PEEK, size: 17, since: NOW - MIN, seq: 3, needs: { os: 'linux' as const }, job: { ...build, name: 'build' } };
  assert.match(gate.ask([ask], model).get('o/peek#9')!, /has no steady room for this build beside the 3 running/);
  // The books no longer have them though the pool's reading still counts the VM as CI's: its 12 threads go back to the
  // PC's own use (22 and the build's steady 5.33 pass the share of 25.6), never both taken off and left out.
  rows.length = 0;
  assert.match(gate.ask([ask], model).get('o/peek#9')!, /has no steady room for this build on top of the PC's own use/);
  const quiet: GateModel = { ...model, place: (m) => (m === 1 ? { place: desk(), guests: { ci: 0, vms: [{ id: 2, used: 0 }] } } : undefined) };
  assert.equal(gate.ask([ask], quiet).get('o/peek#9'), null);
});
