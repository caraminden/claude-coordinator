// The scheduler's core (Plot 13 S1, src/scheduler.ts): properties of the pure place(), and that it answers CI jobs on
// machines exactly as Plot 11's place() (src/runner-pool.ts) does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import type { SchedKind } from '../src/books.ts';
import { place as poolPlace, poolRoom, slackOf, type Os, type PoolJob, type PoolMachine } from '../src/runner-pool.ts';
import { profileOf } from '../src/job-profile.ts';
import { type Answer, type Ask, line, place, type Place, RUNG, rungOf, SCHED } from '../src/scheduler.ts';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const KINDS: readonly SchedKind[] = ['turn', 'ci', 'build', 'gpu', 'screen', 'cloud-step'];

/** Section 7's step (1 to 6) of an ask that has not waited, written out again from the spec's list. */
function specStep(a: Ask): number {
  if (a.asker.urgent) return 1;
  if (a.asker.background || a.kind === 'gpu') return 6;
  if (a.kind === 'turn') return a.asker.auto ? 5 : 3;
  return a.asker.ship ? 2 : 4;
}

const asker = fc.record({ person: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }), ship: fc.boolean(), first: fc.boolean(), urgent: fc.boolean(), auto: fc.boolean(), background: fc.boolean() }, { requiredKeys: [] });
const anyAsk = (since: fc.Arbitrary<number>): fc.Arbitrary<Ask> =>
  fc.record(
    {
      kind: fc.constantFrom(...KINDS),
      key: fc.uuid(),
      scheme: fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }),
      asker,
      needs: fc.record({ os: fc.constantFrom<Os | null>('windows', 'linux', null), screen: fc.boolean(), gpu: fc.boolean(), msvc: fc.boolean() }, { requiredKeys: [] }),
      size: fc.integer({ min: 1, max: 24 }),
      mem: fc.integer({ min: 1, max: 32 }),
      notAfter: fc.integer({ min: NOW - 5 * MIN, max: NOW + 5 * MIN }),
      where: fc.constantFrom('perigee', 'm1', 'm2', 'github', 'cloud:1', 'nowhere'),
      since,
      gate: fc.constant('outside its job hours'),
      exempt: fc.boolean(),
    },
    { requiredKeys: ['kind', 'key', 'scheme', 'asker', 'since'] },
  );
const sinceAny = fc.integer({ min: NOW - 40 * MIN, max: NOW });

const take = fc.record({ schemes: fc.oneof(fc.constant('all' as const), fc.subarray([1, 2, 3])), threads: fc.integer({ min: 0, max: 32 }), jobs: fc.integer({ min: 0, max: 8 }), measured: fc.integer({ min: 0, max: 32 }) }, { requiredKeys: ['schemes'] });
const booked = fc.record({ kind: fc.constantFrom(...KINDS), size: fc.integer({ min: 0, max: 8 }), scheme: fc.integer({ min: 1, max: 3 }), person: fc.integer({ min: 1, max: 3 }), seen: fc.boolean(), screen: fc.boolean() }, { requiredKeys: ['kind', 'size'] });
const anyPlace = (id: string, type: Place['type']): fc.Arbitrary<Place> =>
  fc.record(
    {
      id: fc.constant(id),
      type: fc.constant(type),
      name: fc.constant(id),
      owner: fc.integer({ min: 1, max: 3 }),
      priority: fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }),
      os: fc.subarray<Os>(['windows', 'linux'], { minLength: 1 }),
      session: fc.boolean(),
      vm: fc.boolean(),
      ...(id === 'm2' ? { host: fc.constant('m1') } : {}),
      gpu: fc.boolean(),
      msvc: fc.option(fc.boolean(), { nil: null }),
      takes: fc.dictionary(fc.constantFrom(...KINDS), take) as fc.Arbitrary<Place['takes']>,
      threads: type === 'github' || type === 'cloud' ? fc.constant(null) : fc.integer({ min: 2, max: 32 }),
      share: fc.constantFrom(0.7, 0.8),
      reserve: fc.integer({ min: 0, max: 4 }),
      measured: fc.option(fc.integer({ min: 0, max: 32 }), { nil: null }),
      memFree: fc.option(fc.integer({ min: 0, max: 64 }), { nil: null }),
      off: fc.option(fc.constant('is offline'), { nil: null, freq: 5 }),
      jobs: fc.array(booked, { maxLength: 6 }),
    },
    { requiredKeys: ['id', 'type', 'name', 'takes', 'threads', 'jobs'] },
  );
const anyPlaces = fc.tuple(anyPlace('perigee', 'perigee'), anyPlace('m1', 'machine'), anyPlace('m2', 'machine'), anyPlace('github', 'github'), anyPlace('cloud:1', 'cloud')).chain((ps) => fc.subarray(ps));

/** A place's use, counted again here from the rule's words: each kind's, and the whole place's. */
function use(p: Place, plus: readonly Answer[]) {
  // An exempt job (a Taskmaster's turn) is booked nowhere: a place it names doesn't count it.
  const mine = plus.filter((a) => a.place === p.id && !a.over && !a.ask.exempt);
  const kinds = new Map(
    KINDS.map((k) => {
      const jobs = p.jobs.filter((j) => j.kind === k);
      const sum = (js: readonly { size: number }[]) => js.reduce((n, j) => n + j.size, 0);
      const added = mine.filter((a) => a.ask.kind === k);
      const used = Math.max(sum(jobs), (p.takes[k]?.measured ?? 0) + sum(jobs.filter((j) => j.seen === false)));
      return [k, { used: used + sum(added), count: jobs.length + added.filter((a) => a.size > 0 || !a.ask.needs?.proof).length, added: added.length }];
    }),
  );
  const seen = p.jobs.filter((j) => j.seen !== false).reduce((n, j) => n + j.size, 0);
  const unseen = p.jobs.reduce((n, j) => n + j.size, 0) - seen;
  return { kinds, seen, unseen, placed: mine.reduce((n, a) => n + a.size, 0), added: mine.filter((a) => a.size > 0).length };
}
/** The whole machine's use: its measure (else its books), plus what no sample has seen; a PC's count holds its VMs' jobs too. */
function whole(p: Place, places: readonly Place[], plus: readonly Answer[]) {
  const all = [p, ...places.filter((v) => v.host === p.id && v !== p && p.host === undefined)].map((x) => use(x, plus));
  const sum = (f: (u: ReturnType<typeof use>) => number) => all.reduce((n, u) => n + f(u), 0);
  return {
    used: (p.measured ?? sum((u) => u.seen)) + sum((u) => u.unseen) + sum((u) => u.placed),
    added: sum((u) => u.added),
  };
}

test('no place is ever booked past its room, and every job that does not start says why', () => {
  fc.assert(
    fc.property(fc.array(anyAsk(sinceAny), { maxLength: 12 }), anyPlaces, (asks, places) => {
      const out = place({ asks, places, now: NOW });
      assert.equal(out.length, asks.length);
      for (const a of out) {
        if (a.state === 'placed') assert.equal(a.why, null);
        else assert.ok(a.why && a.place === null && a.size === 0, `a ${a.state} job with no reason: ${JSON.stringify(a)}`);
        if (a.state === 'placed' && !a.ask.exempt) assert.ok(places.some((p) => p.id === a.place));
      }
      for (const p of places) {
        const u = use(p, out);
        // Perigee's turns go by its turn count, not its threads (Cara, 2026-12-08, "Turn line's count decides"): the share and thread limits judge the rest.
        const byCount = p.type === 'perigee';
        const w = whole(p, places, byCount ? out.filter((a) => a.ask.kind !== 'turn') : out);
        // A job that has waited SCHED.ownSlack.afterMs may count that much of the place's own use as free (#2484): the one way past the share.
        const slack = out.some((a) => a.place === p.id && a.size > 0 && NOW - a.ask.since >= SCHED.ownSlack.afterMs) ? slackOf(Math.floor(p.threads! * (p.share ?? SCHED.share)) - (p.reserve ?? 0), Infinity, p.share) : 0;
        if (w.added && p.threads !== null) assert.ok(w.used <= Math.floor(p.threads * (p.share ?? SCHED.share)) - (p.reserve ?? 0) + slack, `${p.id} past its share: ${w.used}`);
        if (!u.added) continue;
        for (const [k, v] of u.kinds) {
          if (!v.added) continue;
          const t = p.takes[k]!;
          const placedHere = out.filter((a) => a.place === p.id && a.ask.kind === k && !a.over && !a.ask.exempt && !a.ask.needs?.proof);
          if (!placedHere.length) continue;
          if (!(byCount && k === 'turn')) assert.ok(v.used <= (t.threads ?? p.threads ?? Infinity), `${p.id} past its ${k} limit: ${v.used}`);
          assert.ok(v.count <= (t.jobs ?? Infinity), `${p.id} past its ${k} count: ${v.count}`);
        }
      }
      // A screen session holds its screen alone: no two on one place in a look.
      for (const p of places) assert.ok(out.filter((a) => a.place === p.id && a.ask.kind === 'screen' && !a.ask.exempt).length + p.jobs.filter((j) => j.kind === 'screen').length <= Math.max(1, p.jobs.filter((j) => j.kind === 'screen').length));
    }),
    { numRuns: 400 },
  );
});

test('ten minutes of waiting moves a job up one step, never onto urgent', () => {
  fc.assert(
    fc.property(anyAsk(fc.constant(NOW)), fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 10 * MIN - 1 }), (a, steps, extra) => {
      const fresh = rungOf(a, NOW);
      const later = rungOf(a, NOW + steps * SCHED.moveUpMs + extra);
      if (a.asker.urgent) return assert.equal(later, RUNG.urgent);
      // A turn's rung stands between two steps: its first step up is the one rung onto the ships' step, then two a step.
      assert.equal(later, Math.max(RUNG.firstShip, fresh - 2 * steps + (steps ? fresh % 2 : 0)));
    }),
  );
  // A check that has waited 10 minutes stands with other schemes' ships; one more step, with Citadel's.
  const check: Ask = { kind: 'ci', key: 'c', scheme: 1, asker: {}, since: NOW };
  assert.deepEqual(
    [0, 10, 20, 30].map((m) => rungOf(check, NOW + m * MIN)),
    [RUNG.check, RUNG.ship, RUNG.firstShip, RUNG.firstShip],
  );
  // A turn a person waits on stands level with other schemes' ships after 10 minutes, oldest first (Cara, 2026-11-29,
  // "Level with other schemes' ships"): ahead of a ship that came after it, behind one that has waited as long, and
  // behind Citadel's.
  const turn: Ask = { kind: 'turn', key: 't', scheme: 1, asker: { person: 1 }, since: NOW - 10 * MIN };
  const ship = (key: string, ago: number, first = false): Ask => ({ kind: 'ci', key, scheme: 2, asker: { ship: true, first }, since: NOW - ago });
  assert.deepEqual(
    [0, 10, 20, 30].map((m) => rungOf({ ...turn, since: NOW }, NOW + m * MIN)),
    [RUNG.turn, RUNG.ship, RUNG.firstShip, RUNG.firstShip],
  );
  assert.deepEqual(
    line([ship('newer', 9 * MIN), ship('ours', 0, true), turn, ship('older', 9.5 * MIN + MIN)], NOW).map((x) => x.ask.key),
    // The ship that has waited as long has itself moved up, level with Citadel's.
    ['older', 'ours', 't', 'newer'],
  );
});

test("a started run's next CI job goes ahead of fresh runs' on its rung, the oldest run first; rungs stand (#2579)", () => {
  const ci = (key: string, since: number, runBegan?: number, ship = false): Ask => ({ kind: 'ci', key, scheme: Number(key.length), asker: { ship }, since: NOW - since, ...(runBegan === undefined ? {} : { runBegan: NOW - runBegan }) });
  assert.deepEqual(
    line([ci('fresh', 6 * MIN), ci('newerRun', 2 * MIN, 4 * MIN), ci('olderRun', MIN, 7 * MIN), ci('ship', 0, undefined, true), ci('startedShip', 0, 3 * MIN, true)], NOW, new Map([[8, NOW]])).map((x) => x.ask.key),
    ['startedShip', 'ship', 'olderRun', 'newerRun', 'fresh'],
  );
});

test('a place whose cap for a kind is no jobs at all says so (it once threw: CI burn-in, seed -430638278)', () => {
  const pc: Place = { id: 'm2', type: 'machine', name: 'm2', owner: 3, threads: 32, takes: { 'cloud-step': { schemes: 'all', jobs: 0 } }, jobs: [] };
  const [a] = place({ asks: [{ kind: 'cloud-step', key: 'c', scheme: null, asker: {}, since: NOW }], places: [pc], now: NOW });
  assert.deepEqual([a.state, a.why], ['waiting', 'room on m2: it runs 0 cloud steps, the most it takes']);
});

test("the order holds across kinds: ships, then people's turns, then the rest", () => {
  fc.assert(
    fc.property(fc.array(anyAsk(fc.constant(NOW)), { minLength: 2, maxLength: 12 }), (raw) => {
      const asks = raw.map((a) => ({ ...a, needs: {}, gate: undefined, exempt: false, where: undefined }));
      const steps = line(asks, NOW).map((x) => specStep(x.ask));
      assert.deepEqual(
        steps,
        [...steps].sort((a, b) => a - b),
      );
      // Among ships, Citadel's first.
      const ships = line(asks, NOW)
        .filter((x) => specStep(x.ask) === 2)
        .map((x) => !!x.ask.asker.first);
      assert.deepEqual(
        ships,
        [...ships].sort((a, b) => Number(b) - Number(a)),
      );
      // Room for one job only, every kind welcome: the one that starts is the first in the order. Perigee's turns go by its
      // turn count alone (Cara, 2026-12-08), so one turn may start beside it, never a second job of any other kind.
      const one: Place = { id: 'perigee', type: 'perigee', name: 'perigee', threads: 10, share: 1, takes: Object.fromEntries(KINDS.map((k) => [k, { schemes: 'all' as const, ...(k === 'turn' ? { jobs: 1 } : {}) }])), jobs: [] };
      // (GPU jobs and screen sessions go only to machines: left out of this one.)
      const here = asks.filter((a) => a.kind !== 'gpu' && a.kind !== 'screen').map((a) => ({ ...a, size: 10, mem: undefined, notAfter: undefined, asker: { ...a.asker, urgent: false } }));
      const placed = place({ asks: here, places: [one], now: NOW }).filter((a) => a.state === 'placed');
      assert.equal(Math.min(1, placed.length), Math.min(1, here.length));
      assert.ok(placed.filter((a) => a.ask.kind !== 'turn').length <= 1 && placed.filter((a) => a.ask.kind === 'turn').length <= 1);
      if (placed.length) assert.equal(specStep(placed[0].ask), Math.min(...here.map(specStep)));
    }),
  );
});

// What RunnerPool makes of a machine (src/runner-pool.ts usedNow), from the same facts the scheduler's place is made of.
const pc = fc.record({
  priority: fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }),
  os: fc.subarray<Os>(['windows', 'linux'], { minLength: 1 }),
  session: fc.boolean(),
  vm: fc.option(fc.boolean(), { nil: undefined }),
  schemes: fc.subarray([1, 2, 3]),
  threads: fc.integer({ min: 4, max: 32 }),
  share: fc.constantFrom(0.7, 0.8),
  cap: fc.option(fc.integer({ min: 0, max: 32 }), { nil: undefined }),
  pcUsed: fc.option(fc.integer({ min: 0, max: 32 }), { nil: undefined }),
  booked: fc.integer({ min: 0, max: 16 }),
  measured: fc.option(fc.integer({ min: 0, max: 16 }), { nil: undefined }),
  off: fc.option(fc.constant('is offline'), { nil: null, freq: 5 }),
  desktop: fc.subarray([1, 2, 3]),
  msvc: fc.option(fc.boolean(), { nil: null }),
});
const ciJob = fc.record({
  scheme: fc.integer({ min: 1, max: 4 }),
  ship: fc.boolean(),
  first: fc.boolean(),
  waited: fc.integer({ min: 0, max: 35 * MIN }),
  os: fc.constantFrom<Os | null>('windows', 'linux', null),
  session: fc.boolean(),
  size: fc.integer({ min: 1, max: 20 }),
  msvc: fc.boolean(),
  only: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined, freq: 8 }),
  // Its run already has a started or finished job, begun this long ago (#2579); left out: a fresh run.
  began: fc.option(fc.integer({ min: 0, max: 40 * MIN }), { nil: undefined, freq: 2 }),
});

test("CI jobs on machines are placed exactly as Plot 11's place() places them, reason for reason", () => {
  fc.assert(
    fc.property(fc.array(pc, { maxLength: 4 }), fc.array(ciJob, { maxLength: 10 }), fc.dictionary(fc.constantFrom('1', '2', '3', '4'), fc.integer({ min: 0, max: 50 })), fc.dictionary(fc.constantFrom('1', '2', '3', '4'), fc.integer({ min: 1, max: 4 })), (pcs, js, last, warmAt) => {
      const machines: PoolMachine[] = [];
      const places: Place[] = [];
      pcs.forEach((m, k) => {
        const id = k + 1;
        const limit = Math.min(m.cap ?? m.threads, m.threads);
        const most = Math.floor(m.threads * m.share);
        const whole = m.pcUsed !== undefined;
        const used = Math.max(m.booked, m.measured ?? 0);
        // The one rule the scheduler no longer shares with Plot 11's pool (Josh, 2026-11-30, "Larger, except turns"): the whole PC
        // counts CI's books where they pass its measure, so the pool is given that count as the PC's use.
        const pcUsed = whole ? Math.max(m.pcUsed!, m.booked) : 0;
        machines.push({
          ...{ id, name: `pc${id}`, priority: m.priority, os: m.os, session: m.session, schemes: m.schemes, limit, cap: limit, off: m.off, desktop: m.session ? m.desktop : [], msvc: m.msvc },
          ...(m.vm === undefined ? {} : { vm: m.vm }),
          free: Math.max(0, Math.min(limit - used, whole ? most - pcUsed : Infinity)),
          ...(whole ? poolRoom(limit, { used, pc: { used: pcUsed, most } }, m.share) : {}),
        });
        places.push({
          ...{ id: `m${id}`, type: 'machine', name: `pc${id}`, priority: m.priority, os: m.os, session: m.session, msvc: m.msvc, off: m.off, share: m.share },
          ...(m.vm === undefined ? {} : { vm: m.vm }),
          takes: { ci: { schemes: m.schemes, threads: limit, measured: m.measured } },
          threads: whole ? m.threads : null,
          measured: m.pcUsed,
          jobs: [{ kind: 'ci', size: m.booked }, ...(m.session ? m.desktop : []).map((scheme) => ({ kind: 'ci' as const, size: 0, scheme, screen: true }))],
        });
      });
      const jobs: PoolJob[] = js.map((j, k) => ({
        ...{ repo: 'o/r', id: k + 1, run: 1, name: `job ${k}`, scheme: j.scheme, ship: j.ship, first: j.first, since: NOW - j.waited },
        ...(j.began === undefined ? {} : { runBegan: NOW - j.began }),
        needs: j.only !== undefined ? { os: j.os, session: false, size: 1, only: j.only } : { os: j.session ? 'windows' : j.os, session: j.session, size: j.size, ...(j.msvc ? { msvc: true as const } : {}) },
      }));
      const asks: Ask[] = jobs.map((j) => ({
        ...{ kind: 'ci', key: String(j.id), scheme: j.scheme, asker: { ship: j.ship, first: j.first }, since: j.since, seq: j.id, size: j.needs.size },
        ...(j.runBegan === undefined ? {} : { runBegan: j.runBegan }),
        needs: { os: j.needs.os, screen: j.needs.session, msvc: !!j.needs.msvc, ...(j.needs.only !== undefined ? { proof: true } : {}) },
        ...(j.needs.only !== undefined ? { where: `m${j.needs.only}` } : {}),
      }));
      const lastStart = new Map(Object.entries(last).map(([s, ago]) => [Number(s), NOW - ago * MIN]));
      const theirs = poolPlace({ jobs, machines, now: NOW, lastStart, warm: new Map(Object.entries(warmAt).map(([s, m]) => [Number(s), m])) });
      const ours = place({ asks, places, now: NOW, lastStart, warm: new Map(Object.entries(warmAt).map(([s, m]) => [Number(s), `m${m}`])) });
      assert.deepEqual(
        ours.map((a) => ({ job: Number(a.ask.key), line: a.line, machine: a.place, why: a.why?.replace(/the place it names \(m(\d+)\)/, 'the machine it names ($1)') ?? null, step: a.ask.needs?.proof ? 0 : a.rung / 2 - 1 })),
        theirs.map((p) => ({ job: p.job.id, line: p.place, machine: p.machine === null ? null : `m${p.machine}`, why: p.why, step: p.step })),
      );
    }),
    { numRuns: 1500 },
  );
});

const perigee = (turns: number, jobs: Place['jobs'] = []): Place => ({ id: 'perigee', type: 'perigee', name: 'perigee', threads: 32, takes: { turn: { schemes: 'all', jobs: turns }, build: { schemes: 'all', jobs: 2 }, ci: { schemes: 'all' } }, jobs });
const desktop = (jobs: Place['jobs'] = [], more: Partial<Place> = {}): Place => ({ id: 'm7', type: 'machine', name: 'cara-desktop', owner: 1, os: ['windows', 'linux'], threads: 32, takes: { turn: { schemes: 'all', jobs: 8, threads: 18 }, ci: { schemes: [2] } }, jobs, ...more });
const turnOf = (person: number, key = `t${person}`, more: Partial<Ask> = {}): Ask => ({ kind: 'turn', key, scheme: 2, asker: { person }, since: NOW, size: 1, ...more });
const running = (n: number, person: number): Place['jobs'] => Array.from({ length: n }, () => ({ kind: 'turn' as const, size: 1, person }));
const where = (out: Answer[]) => Object.fromEntries(out.map((a) => [a.ask.key, a.place ?? `${a.state}: ${a.why}`]));

test("perigee's turns start up to its turn line's count, however full its threads are (Cara, 2026-12-08, \"Turn line's count decides\")", () => {
  const full = { kind: 'ci' as const, size: 500 };
  for (let n = 0; n < 8; n++) assert.deepEqual(where(place({ asks: [turnOf(2)], places: [perigee(8, [...running(n, 1), full])], now: NOW })), { t2: 'perigee' }, `${n} of 8 running`);
  assert.deepEqual(where(place({ asks: [turnOf(2)], places: [perigee(8, [...running(8, 1), full])], now: NOW })), { t2: 'waiting: room on perigee: it runs 8 turns, the most it takes' });
});

test('a turn starts on perigee while it has clear room, and on its own PC once perigee fills or fills with other people', () => {
  // Clear room: perigee, even for a person with a PC.
  assert.deepEqual(where(place({ asks: [turnOf(1)], places: [perigee(8, running(2, 1)), desktop()], now: NOW })), { t1: 'perigee' });
  // Perigee's last quarter (6 of 8): Cara's goes to her PC; Josh, who has none here, still gets perigee.
  assert.deepEqual(where(place({ asks: [turnOf(1), turnOf(2)], places: [perigee(8, running(6, 1)), desktop()], now: NOW })), { t1: 'm7', t2: 'perigee' });
  // Other people's turns hold more than half of it (5 of 8): hers moves to her PC first.
  assert.deepEqual(where(place({ asks: [turnOf(1)], places: [perigee(8, running(5, 2)), desktop()], now: NOW })), { t1: 'm7' });
  // Its threads don't decide, its turn count does (Cara, 2026-12-08, "Turn line's count decides"): CI filling perigee's threads keeps hers there, as the turn line does.
  assert.deepEqual(where(place({ asks: [turnOf(1)], places: [perigee(8, [...running(1, 2), { kind: 'ci', size: 26 }]), desktop()], now: NOW })), { t1: 'perigee' });
  // Her own five do not.
  assert.deepEqual(where(place({ asks: [turnOf(1)], places: [perigee(8, running(5, 1)), desktop()], now: NOW })), { t1: 'perigee' });
  // A machine runs only its owner's turns: at perigee's size Josh's waits, and says why; it never goes past.
  assert.deepEqual(where(place({ asks: [turnOf(2)], places: [perigee(8, running(8, 1)), desktop()], now: NOW })), { t2: 'waiting: room on perigee: it runs 8 turns, the most it takes' });
  // Her PC full too: hers waits for perigee. Start now may still go past, and says so.
  const fullPc = desktop(running(8, 1));
  assert.deepEqual(where(place({ asks: [turnOf(1)], places: [perigee(8, running(8, 2)), fullPc], now: NOW })), { t1: 'waiting: room on cara-desktop: it runs 8 turns, the most it takes' });
  const [forced] = place({ asks: [turnOf(1, 't1', { asker: { person: 1, urgent: true } })], places: [perigee(8, running(8, 2)), fullPc], now: NOW });
  assert.deepEqual([forced.state, forced.place, forced.over], ['placed', 'm7', true]);
  // One resumed after a restart goes past too, but takes no step in the order from it (section 6, not section 7's first step).
  const [resumed] = place({ asks: [turnOf(1, 't1', { asker: { person: 1, resumed: true } })], places: [perigee(8, running(8, 2)), fullPc], now: NOW });
  assert.deepEqual([resumed.state, resumed.over, resumed.rung, forced.rung], ['placed', true, RUNG.turn, RUNG.urgent]);
});

// Machine needs N1: one matcher (src/machine-needs.ts lacks) filters every place, perigee too, and says the miss in words.
test("a turn goes only where its needs are met; a no is refused in words, a place that hasn't said makes it wait", () => {
  const cargo = (ok: boolean) => ({ cargo: { ok, at: NOW } });
  const asks = (needs: Ask['needs']) => [turnOf(1, 't1', { needs })];
  const full = perigee(8, running(8, 2));
  assert.deepEqual(where(place({ asks: asks({ cmds: ['cargo'] }), places: [perigee(8, running(6, 1)), desktop([], { has: cargo(true) })], now: NOW })), { t1: 'm7' }, 'as before: perigee fills, her PC has it');
  assert.deepEqual(where(place({ asks: asks({ cmds: ['cargo'] }), places: [{ ...perigee(8), has: cargo(false) }, desktop([], { has: cargo(true) })], now: NOW })), { t1: 'm7' }, 'perigee has room but no cargo');
  assert.deepEqual(where(place({ asks: asks({ cmds: ['cargo'] }), places: [{ ...full, has: cargo(false) }, desktop([], { has: cargo(false) })], now: NOW })), { t1: 'refused: no machine lending its scheme turns has cargo' });
  assert.equal(where(place({ asks: asks({ cmds: ['cargo'] }), places: [{ ...full, has: cargo(false) }, desktop()], now: NOW })).t1.startsWith('waiting: '), true, "her PC hasn't said: it waits");
  assert.deepEqual(where(place({ asks: asks({ cmds: ['cargo'] }), places: [perigee(8)], now: NOW })), { t1: 'perigee' }, 'perigee unsaid: its start check answers');
  assert.deepEqual(where(place({ asks: asks({ paths: ['~/data'], windowsTools: true }), places: [{ ...perigee(8), has: { '~/data': { ok: true, at: NOW } } }], now: NOW })), { t1: 'perigee' }, 'windows met never moves it');
  assert.equal(where(place({ asks: asks({ windowsTools: null }), places: [perigee(8)], now: NOW })).t1, 'waiting: no Windows machine lent to its scheme can serve its Windows tools now: perigee');
  assert.deepEqual(where(place({ asks: asks({}), places: [{ ...perigee(8), has: cargo(false) }], now: NOW })), { t1: 'perigee' }, 'no needs: as before');
});

test('CI and turns on one PC draw on the same measured room, not on each other', () => {
  // Blocker 4 (reports/compute-scaling-audit.md): 8 turns on a 32-thread PC left CI 32 - 8 x 3 = 8 threads, 2 jobs.
  // With turns at what they measure (1 thread) and the PC measuring 8 in use, 80% of 32 leaves 17: four 4-thread jobs.
  const ci = (k: number): Ask => ({ kind: 'ci', key: `c${k}`, scheme: 2, asker: {}, needs: { os: 'linux' }, since: NOW, seq: k });
  const out = place({ asks: [1, 2, 3, 4, 5, 6].map(ci), places: [desktop(running(8, 1), { measured: 8 })], now: NOW });
  assert.deepEqual(
    out.map((a) => a.state),
    ['placed', 'placed', 'placed', 'placed', 'waiting', 'waiting'],
  );
  assert.equal(out[4].why, 'room on cara-desktop: needs 4 threads, 1 free');
});

test('a gate, an exemption, a deadline and a named place', () => {
  const places = [perigee(1, running(1, 2))];
  const [gated, exempt, late, pinned, nowhere] = place({
    asks: [
      { kind: 'gpu', key: 'g', scheme: 2, asker: {}, since: NOW, gate: 'outside its job hours (11 PM to 8 AM)' },
      turnOf(1, 'tm', { exempt: true }),
      turnOf(1, 'late', { notAfter: NOW - 1 }),
      { kind: 'build', key: 'here', scheme: 2, asker: {}, since: NOW, where: 'perigee' },
      { kind: 'build', key: 'lost', scheme: 2, asker: {}, since: NOW, where: 'm9' },
    ],
    places,
    now: NOW,
  }).sort((a, b) => ['g', 'tm', 'late', 'here', 'lost'].indexOf(a.ask.key) - ['g', 'tm', 'late', 'here', 'lost'].indexOf(b.ask.key));
  assert.deepEqual([gated.state, gated.why, gated.line], ['waiting', 'outside its job hours (11 PM to 8 AM)', 0]);
  assert.deepEqual([exempt.state, exempt.place, exempt.size, exempt.line], ['placed', 'perigee', 0, 0]);
  assert.deepEqual([late.state, late.why], ['refused', 'past its deadline, still waiting: room on perigee: it runs 1 turn, the most it takes']);
  assert.deepEqual([pinned.state, pinned.place], ['placed', 'perigee']);
  assert.deepEqual([nowhere.state, nowhere.why], ['refused', 'the place it names (m9) lends no builds to its scheme']);
});

test('CI falls to GitHub, then perigee, only when no machine could ever take it', () => {
  const ci: Ask = { kind: 'ci', key: 'c', scheme: 2, asker: {}, needs: { os: 'linux' }, since: NOW };
  const github: Place = { id: 'github', type: 'github', name: "GitHub's runners", threads: null, takes: { ci: { schemes: 'all', jobs: 20 } }, jobs: [] };
  const busy = desktop([{ kind: 'ci', size: 30 }]);
  // A machine that could take it is full: it waits there.
  assert.deepEqual(where(place({ asks: [ci], places: [busy, github, perigee(8)], now: NOW })), { c: 'waiting: room on cara-desktop: needs 4 threads, 0 free' });
  // No machine lends its scheme CI: GitHub's; with GitHub at its 20, perigee, the last place.
  assert.deepEqual(where(place({ asks: [{ ...ci, scheme: 3 }], places: [busy, github, perigee(8)], now: NOW })), { c: 'github' });
  const full: Place = { ...github, jobs: Array.from({ length: 20 }, () => ({ kind: 'ci' as const, size: 4 })) };
  assert.deepEqual(where(place({ asks: [{ ...ci, scheme: 3 }], places: [busy, full, perigee(8)], now: NOW })), { c: "waiting: room on GitHub's runners: it runs 20 CI jobs, the most it takes" });
  assert.deepEqual(where(place({ asks: [{ ...ci, scheme: 3 }], places: [busy, perigee(8)], now: NOW })), { c: 'perigee' });
});

// #2484, 2026-11-29 18:52 to 20:25 PST: Peek's capture and windows waited 93 minutes for citadel-test-vm and
// citadel-test-vm-2, each idle, at "needs 4 threads, 3.874 free; the PC's own use leaves too little to hold it for".
test('a seen job measured low keeps the room it is booked at and a turn only what the PC measures (section 6; Josh, "Larger, except turns")', () => {
  // A 6-thread build the agent measures at 1 thread, on 8 threads at a share of 1: 2 threads are left, not 7.
  const pc = (jobs: Place['jobs'], measured: number | null): Place => ({ id: 'm7', type: 'machine', name: 'pc', threads: 8, share: 1, measured, takes: { build: { schemes: 'all' }, ci: { schemes: 'all' } }, jobs });
  const ci = (size: number): Ask => ({ kind: 'ci', key: `c${size}`, scheme: 2, asker: {}, since: NOW, size });
  const at = (size: number, jobs: Place['jobs'], measured: number | null) => place({ asks: [ci(size)], places: [pc(jobs, measured)], now: NOW }).map((a) => a.why ?? a.place)[0];
  assert.equal(at(4, [{ kind: 'build', size: 6 }], 1), 'room on pc: needs 4 threads, 2 free');
  assert.equal(at(2, [{ kind: 'build', size: 6 }], 1), 'm7');
  // The measure still wins when it is the larger (the PC's own use), and an unseen job counts on top of either.
  assert.equal(at(2, [{ kind: 'build', size: 2 }], 7), 'room on pc: needs 2 threads, 1 free');
  assert.equal(
    at(
      2,
      [
        { kind: 'build', size: 6 },
        { kind: 'ci', size: 1, seen: false },
      ],
      1,
    ),
    'room on pc: needs 2 threads, 1 free',
  );
  // Turns keep the measure: 8 turns booked at 3 threads each, the PC measuring 3, leave CI the room the measure shows.
  const turns = Array.from({ length: 8 }, (_, i) => ({ kind: 'turn' as const, size: 3, person: i }));
  assert.equal(place({ asks: [ci(12)], places: [{ ...pc(turns, 3), threads: 24, share: 0.8 }], now: NOW })[0].place, 'm7');
  // Beside them a build booked at 6 still counts in full: 19 less 6 leaves 13, where the measure alone would leave 16.
  assert.equal(place({ asks: [ci(14)], places: [{ ...pc([...turns, { kind: 'build', size: 6 }], 3), threads: 24, share: 0.8 }], now: NOW })[0].why, 'room on pc: needs 14 threads, 13 free');
  // No measure: every job counts at its books, turns too.
  assert.equal(
    at(
      2,
      [
        { kind: 'turn', size: 3 },
        { kind: 'turn', size: 3, person: 2 },
      ],
      null,
    ),
    'm7',
  );
  assert.equal(
    at(
      3,
      [
        { kind: 'turn', size: 3 },
        { kind: 'turn', size: 3, person: 2 },
      ],
      null,
    ),
    'room on pc: needs 3 threads, 2 free',
  );
});

test("a VM's jobs count on the PC it runs on: one count for the whole machine, each its own limits and screen", () => {
  // Cara, 2026-11-29, on #2434's card: "Count on the PC". A 16-thread desktop at 80% is 12 threads for it and its two 4-thread VMs together.
  const pc = (jobs: Place['jobs'] = [], more: Partial<Place> = {}): Place => ({ id: 'm7', type: 'machine', name: 'cara-desktop', os: ['windows', 'linux'], threads: 16, takes: { ci: { schemes: 'all' } }, jobs, ...more });
  const vm = (id: number, jobs: Place['jobs'] = [], more: Partial<Place> = {}): Place => ({ id: `m${id}`, type: 'machine', name: `vm${id}`, host: 'm7', os: ['windows'], session: true, vm: true, threads: 4, share: 1, takes: { ci: { schemes: 'all' } }, jobs, ...more });
  const plain = (key: string, size: number): Ask => ({ kind: 'ci', key, scheme: 2, asker: {}, since: NOW, size, needs: { os: 'linux' } });
  const window = (key: string, scheme: number): Ask => ({ kind: 'ci', key, scheme, asker: {}, since: NOW, size: 4, needs: { os: 'windows', screen: true } });
  const full = { kind: 'ci' as const, size: 4, scheme: 9, screen: true };
  const at = (asks: Ask[], places: Place[]) => where(place({ asks, places, now: NOW }));
  // Alone the desktop takes 12 threads; with both VMs full it has 4 left.
  assert.deepEqual(at([plain('a', 12)], [pc(), vm(12), vm(13)]), { a: 'm7' });
  assert.deepEqual(at([plain('a', 8)], [pc(), vm(12, [full]), vm(13, [full])]), { a: 'waiting: room on cara-desktop: needs 8 threads, 4 free' });
  assert.deepEqual(at([plain('a', 4)], [pc(), vm(12, [full]), vm(13, [full])]), { a: 'm7' });
  // And a full desktop leaves its VM none, whatever the VM's own 4 threads say; the reason names the PC.
  assert.deepEqual(at([window('w', 2)], [pc([{ kind: 'ci', size: 10 }]), vm(12)]), { w: 'waiting: room on vm12, which runs on cara-desktop: needs 4 threads, 2 free' });
  // Jobs placed in one look share the count too: two window jobs take 8, so a 6-thread job has only 4.
  assert.deepEqual(at([window('w1', 1), window('w2', 2), plain('a', 6)], [pc(), vm(12), vm(13)]), { w1: 'm12', w2: 'm13', a: 'waiting: room on cara-desktop: needs 6 threads, 4 free' });
  // The PC's measure holds its VMs (it is the hypervisor's host): a measure that already shows them isn't added to their books.
  assert.deepEqual(at([plain('a', 4)], [pc([], { measured: 8 }), vm(12, [full]), vm(13, [full])]), { a: 'm7' });
  // 70% while its owner is busy: 11 threads for all three.
  assert.deepEqual(at([plain('a', 4)], [pc([], { share: 0.7 }), vm(12, [full]), vm(13, [full])]), { a: 'waiting: room on cara-desktop: needs 4 threads, 3 free' });
  // Each VM keeps its own screen (one job a scheme) and its own limit; a VM whose PC isn't a place counts alone, as before.
  assert.deepEqual(at([window('w', 9)], [pc(), vm(12, [full])]), { w: 'waiting: its scheme already runs a desktop job on vm12' });
  assert.deepEqual(at([window('w', 2)], [vm(12)]), { w: 'm12' });
  // A VM's job its PC's own use (a game on 10 of 12 threads) keeps out isn't held for: the VM's smaller jobs wouldn't free that room (#2484's guard, read on the PC).
  const game = [pc([], { measured: 10 }), vm(12)];
  const late = { ...window('w', 2), since: NOW - SCHED.bigHoldMs };
  assert.deepEqual(at([late], game), { w: "waiting: room on vm12, which runs on cara-desktop: needs 4 threads, 2 free; the PC's own use leaves too little to hold it for" });
  assert.deepEqual(at([late, { ...window('s', 3), size: 2 }], game), { w: "waiting: room on vm12, which runs on cara-desktop: needs 4 threads, 2 free; the PC's own use leaves too little to hold it for", s: 'm12' });
});

// #2530, 2026-11-30: the pool's twin (test/runner-pool-place.test.ts, the same name).
test("a build at a PC's whole share starts 3 minutes on beside a thread or two of the PC's own use (#2530)", () => {
  const laptop = (measured: number): Place => ({ id: 'm2', type: 'machine', name: 'caras-laptop', os: ['windows'], threads: 16, measured, takes: { ci: { schemes: 'all' } }, jobs: [] });
  const desktop = (measured: number): Place => ({ id: 'm7', type: 'machine', name: 'cara-desktop', os: ['windows'], threads: 32, measured, takes: { ci: { schemes: 'all' } }, jobs: [] });
  const build = (waited: number): Ask => ({ kind: 'ci', key: 'build', scheme: 5, asker: {}, since: NOW - waited, size: 16, needs: { os: 'windows' } });
  const at = (a: Ask, p: Place) => place({ asks: [a], places: [p], now: NOW }).map((x) => [x.state, x.why]);
  assert.deepEqual(at(build(3 * MIN - 1), laptop(2)), [['waiting', "room on caras-laptop: needs 12 threads, 10 free; the PC's own use leaves too little to hold it for"]]);
  assert.deepEqual(at(build(3 * MIN), laptop(2)), [['placed', null]]);
  assert.deepEqual(at(build(3 * MIN), desktop(11)), [['placed', null]]);
  assert.deepEqual(at(build(60 * MIN), laptop(3)), [['waiting', "room on caras-laptop: needs 12 threads, 9 free; the PC's own use leaves too little to hold it for"]]);
  assert.deepEqual(at(build(60 * MIN), desktop(13)), [['waiting', "room on cara-desktop: needs 16 threads, 12 free; the PC's own use leaves too little to hold it for"]]);
  // A small job gets a thread for each 4 it needs at most; and nothing is forgiven while the owner is busy (70% of 16 is 11).
  assert.deepEqual(at({ ...build(60 * MIN), size: 4 }, desktop(23))[0][0], 'waiting');
  assert.deepEqual(at({ ...build(60 * MIN), size: 4 }, desktop(22)), [['placed', null]]);
  assert.deepEqual(at(build(60 * MIN), { ...laptop(1), share: 0.7 }), [['waiting', "room on caras-laptop: needs 11 threads, 10 free; the PC's own use leaves too little to hold it for"]]);
  // Past its share only by a running job's use (11 of CI and 2 of its own on a share of 12), it is still held for: the job's end leaves it room.
  const running: Place = { ...laptop(13), takes: { ci: { schemes: 'all', measured: 11 } }, jobs: [{ kind: 'ci', size: 11, scheme: 7 }] };
  assert.deepEqual(at(build(60 * MIN), running), [['waiting', 'room on caras-laptop: needs 12 threads, 0 free; nothing smaller starts there meanwhile']]);
});

test("an idle VM's fraction of a thread doesn't keep a job that needs all its threads off it, and a thread of its own use holds one 3 minutes at most (#2484, #2530)", () => {
  const vm = (measured: number, jobs: Place['jobs'] = []): Place => ({ id: 'm12', type: 'machine', name: 'citadel-test-vm', os: ['windows'], session: true, vm: true, threads: 4, share: 1, measured, takes: { ci: { schemes: [5], threads: 4, measured: 0.03 } }, jobs });
  const capture = (waited: number, key = 'capture'): Ask => ({ kind: 'ci', key, scheme: 5, asker: {}, since: NOW - waited, size: 4, needs: { os: 'windows', screen: true } });
  const at = (asks: Ask[], p: Place) => place({ asks, places: [p], now: NOW }).map((a) => [a.state, a.why]);
  assert.deepEqual(at([capture(0)], vm(0.126)), [['placed', null]], 'tonight: 3.874 of 4 free');
  assert.deepEqual(at([capture(93 * MIN)], vm(0.126)), [['placed', null]]);
  // A whole thread of its own use: the wait is bounded by SCHED.ownSlack.afterMs.
  assert.deepEqual(at([capture(SCHED.ownSlack.afterMs - 1)], vm(1.2)), [['waiting', "room on citadel-test-vm: needs 4 threads, 3 free; the PC's own use leaves too little to hold it for"]]);
  assert.deepEqual(at([capture(SCHED.ownSlack.afterMs)], vm(1.2)), [['placed', null]]);
  assert.deepEqual(at([capture(60 * MIN)], vm(2.2))[0][0], 'waiting', 'two threads of own use is no sliver');
  // Only the place's own use is forgiven, never another job's room.
  assert.deepEqual(at([capture(60 * MIN)], vm(1, [{ kind: 'ci', size: 1, scheme: 7 }]))[0][0], 'waiting');
  // And the reason of the job behind two the look placed: nothing of its scheme runs on a screen yet.
  const two = [vm(0.1), { ...vm(0.1), id: 'm13', name: 'citadel-test-vm-2' }];
  const whys = place({ asks: [capture(0, 'capture'), capture(0, 'windows'), capture(0, 'e2e')], places: two, now: NOW }).map((a) => a.why);
  assert.deepEqual(whys, [null, null, "its scheme's desktop jobs ahead of it in line get the screen first on citadel-test-vm, citadel-test-vm-2"]);
  // Across looks too: a job booked but not started (a lease) holds the screen without being said to run; a started one is.
  const e2e = (jobs: Place['jobs']) => place({ asks: [capture(0, 'e2e')], places: [vm(0.1, jobs)], now: NOW })[0].why;
  assert.equal(e2e([{ kind: 'ci', size: 4, scheme: 5, screen: true, seen: false, starting: true }]), "its scheme's desktop jobs ahead of it in line get the screen first on citadel-test-vm");
  assert.equal(e2e([{ kind: 'ci', size: 4, scheme: 5, screen: true, seen: false }]), 'its scheme already runs a desktop job on citadel-test-vm');
});

test("CI's books a PC left idle hold their whole size by the books-or-measure rule; on a PC the model places on (every PC since #2672), fits() reads its use instead (#2536's evening)", () => {
  // A 32-thread PC lending CI 24: a 16-thread build and a 4-thread bench booked, the whole PC at a few threads.
  const desk = (more: Partial<Place> = {}): Place => ({
    ...{ id: 'm7', type: 'machine', name: 'cara-desktop', os: ['windows'], threads: 32, measured: 6, takes: { ci: { schemes: [3], threads: 24, measured: 3 } } },
    jobs: [
      { kind: 'ci', size: 16, scheme: 3 },
      { kind: 'ci', size: 4, scheme: 3 },
    ],
    ...more,
  });
  const quiet = profileOf([Array.from({ length: 20 }, () => [1.5, null] as [number, null])])!;
  const build = (): Ask => ({ kind: 'ci', key: 'build', scheme: 3, asker: { ship: true }, since: NOW, size: 10, needs: { os: 'windows' }, job: { profile: quiet, spec: 10 } });
  const at = (p: Place) => place({ asks: [build()], places: [p], now: NOW }).map((a) => [a.state, a.why]);
  // Rule 16 (reclaim, #2536) is gone: with no `fit` (a test-box VM's CI) the books count whole, however long the jobs ran.
  assert.deepEqual(at(desk()), [['waiting', 'room on cara-desktop: needs 10 threads, 4 free']]);
  // The PC as the model sees it: its own use 3 (6 less CI's 3) and the two jobs at their measured 1.5 each leave the build room.
  const fit = (used: number): Place['fit'] => ({
    place: { threads: 32, share: 0.8, used, ci: 3, limit: 24, now: NOW },
    running: [0, 1].map(() => ({ profile: quiet, spec: 4, startedAt: NOW - 30 * MIN })),
  });
  assert.deepEqual(at(desk({ fit: fit(6) })), [['placed', null]]);
  // Her own use at 24 threads: with the three jobs' 4.5 the steady line (25.6) is passed, so the model waits however small the books are.
  assert.match(String(at(desk({ fit: fit(27) }))[0][1]), /^cara-desktop has no steady room for this CI job beside the 2 running \(steady use would be 28\.5 threads, over the share of 25\.6\)/);
});
