import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrowthStop, STOP, readTurnScopes, scopeTicket, type ScopeReading } from '../src/growth-stop.ts';
import { MemoryEase, readSliceRoom, type RawMemory } from '../src/memory-ease.ts';
import { fakeSystemd } from './helpers.ts';

// The growth stop (#1748): while memory is tight, the fastest-growing host turn over 2 GB is held at its size, through
// `systemctl set-property --runtime MemoryHigh` (faked here); lifted when the box isn't tight. Nothing is stopped or killed.
const GB = 1024 ** 3;
const unit = (ticket: number) => `citadel-turn-ab12-${ticket}-1795000000000.scope`;

function rig() {
  let t = 1_800_000_000_000;
  const scopes = new Map<string, { current: number; high: number | null }>();
  const calls: string[] = [];
  const g = new GrowthStop({
    turnsDir: '/fake/citadel-turns.slice',
    now: () => t,
    log: () => {},
    read: async () => [...scopes].map(([u, s]): ScopeReading => ({ unit: u, swap: 0, ...s })),
    set: async (u, bytes) => {
      calls.push(`${u} MemoryHigh=${bytes ?? 'infinity'}`);
      const s = scopes.get(u);
      if (s) s.high = bytes;
    },
  });
  const size = (ticket: number, gb: number) => {
    const s = scopes.get(unit(ticket));
    if (s) s.current = gb * GB;
    else scopes.set(unit(ticket), { current: gb * GB, high: null });
  };
  return {
    g,
    calls,
    scopes,
    size,
    wait: (ms: number) => {
      t += ms;
    },
  };
}

test('tight: the turn over 2 GB that grew most is held at its size plus 256 MB; ok lifts it', async () => {
  const r = rig();
  r.size(1, 3);
  r.size(2, 5);
  r.size(3, 1);
  await r.g.tick('easing');
  r.wait(60_000);
  r.size(1, 6);
  r.size(2, 5.5);
  r.size(3, 1.9); // #1 grew 3 GB, #2 0.5, #3 is under 2 GB
  await r.g.tick('easing');
  assert.deepEqual(r.calls, [], 'easing holds no turn');
  await r.g.tick('tight');
  assert.deepEqual(r.calls, [`${unit(1)} MemoryHigh=${6 * GB + STOP.headroom}`]);
  assert.deepEqual(
    r.g.slowed().map((s) => [s.ticket, s.bytes]),
    [[1, 6 * GB + STOP.headroom]],
  );
  await r.g.tick('tight');
  assert.equal(r.calls.length, 1, 'at most one more a minute');
  r.wait(60_000);
  r.size(2, 7);
  await r.g.tick('tight');
  assert.equal(r.calls.at(-1), `${unit(2)} MemoryHigh=${7 * GB + STOP.headroom}`, 'a minute later the next grower');
  await r.g.tick('easing');
  assert.deepEqual(r.calls.slice(-2).sort(), [`${unit(1)} MemoryHigh=infinity`, `${unit(2)} MemoryHigh=infinity`]);
  assert.deepEqual(r.g.slowed(), []);
  assert.ok(
    r.calls.every((c) => /MemoryHigh=/.test(c)),
    'only MemoryHigh: no stop, kill or MemoryMax',
  );
});

test('a turn that is not growing, or is under 2 GB, is never held', async () => {
  const r = rig();
  r.size(1, 10);
  r.size(2, 1.5);
  await r.g.tick('tight');
  r.wait(60_000);
  r.size(2, 1.9);
  await r.g.tick('tight');
  assert.deepEqual(r.calls, []);
});

test('a lift that fails is tried again; a turn that ended is forgotten; stop lifts every hold', async () => {
  const r = rig();
  r.size(1, 3);
  await r.g.tick('tight');
  r.wait(60_000);
  r.size(1, 4);
  await r.g.tick('tight');
  assert.equal(r.g.slowed().length, 1);
  const set = (r.g as any).d.set;
  (r.g as any).d.set = async () => {
    throw new Error('bus down');
  };
  await r.g.tick('ok');
  assert.equal(r.g.slowed().length, 1, 'still held: lifted next reading');
  (r.g as any).d.set = set;
  await r.g.tick('ok');
  assert.equal(r.g.slowed().length, 0);

  r.wait(STOP.windowMs + 1);
  await r.g.tick('ok'); // #1's growth is out of the window now
  r.size(2, 3);
  r.wait(60_000);
  await r.g.tick('tight');
  r.wait(60_000);
  r.size(2, 5);
  await r.g.tick('tight');
  assert.equal(r.g.slowed().length, 1);
  await r.g.stop();
  assert.equal(r.calls.at(-1), `${unit(2)} MemoryHigh=infinity`);
  const n = rig();
  n.size(3, 3);
  n.wait(60_000);
  await n.g.tick('tight');
  n.size(3, 5);
  n.wait(60_000);
  await n.g.tick('tight');
  assert.deepEqual(
    n.g.slowed().map((x) => x.ticket),
    [3],
  );
  n.scopes.delete(unit(3));
  await n.g.tick('tight');
  assert.deepEqual(n.g.slowed(), [], 'the turn ended: nothing to show or lift');
});

test("a hold a restart left behind is lifted at the server's first reading", async () => {
  const r = rig();
  r.size(4, 3);
  r.scopes.get(unit(4))!.high = 3.2 * GB;
  await r.g.tick('ok');
  assert.deepEqual(r.calls, [`${unit(4)} MemoryHigh=infinity`]);
});

test('only turn scopes are read, so a Taskmaster or the server is never held', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turns-slice-'));
  try {
    for (const [name, cur, high] of [
      [unit(5), '3221225472', 'max'],
      ['citadel-taskmaster-7.scope', '9000000000', 'max'],
      ['other.service', '9', 'max'],
      [unit(6), '100', '4000'],
    ]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'memory.current'), `${cur}\n`);
      writeFileSync(join(dir, name, 'memory.high'), `${high}\n`);
    }
    const got = (await readTurnScopes(dir)).sort((a, b) => a.unit.localeCompare(b.unit));
    assert.deepEqual(got, [
      { unit: unit(5), current: 3221225472, swap: 0, high: null },
      { unit: unit(6), current: 100, swap: 0, high: 4000 },
    ]);
    assert.equal(scopeTicket(unit(5)), 5);
    assert.equal(scopeTicket('citadel-taskmaster-7.scope'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('a hold and its lift run only set-property MemoryHigh: no stop, kill or MemoryMax', async (t) => {
  // The real setMemoryHigh, with the stand-in systemctl as the only thing on PATH, so the real one cannot be reached.
  const bin = mkdtempSync(join(tmpdir(), 'fake-systemctl-'));
  const systemd = fakeSystemd(bin);
  const path = process.env.PATH;
  process.env.PATH = bin;
  const kill = t.mock.method(process, 'kill', () => true);
  try {
    let now = 1_800_000_000_000;
    let current = 3 * GB;
    let high: number | null = null;
    const g = new GrowthStop({
      turnsDir: '/fake/citadel-turns.slice',
      now: () => now,
      log: () => {},
      read: async () => [{ unit: unit(7), current, swap: 0, high }],
    });
    await g.tick('tight');
    now += 60_000;
    current = 4 * GB;
    await g.tick('tight');
    high = 4 * GB + STOP.headroom; // what the next reading finds, or the hold counts as already lifted
    await g.tick('ok');
    high = null;
    now += 60_000;
    current = 5 * GB;
    await g.tick('tight');
    await g.stop(); // shutdown lifts too
    const set = `--user set-property --runtime ${unit(7)}`;
    assert.deepEqual(systemd.calls(), [`${set} MemoryHigh=${4 * GB + STOP.headroom}`, `${set} MemoryHigh=infinity`, `${set} MemoryHigh=${5 * GB + STOP.headroom}`, `${set} MemoryHigh=infinity`]);
    assert.equal(kill.mock.callCount(), 0, 'no signal sent');
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('a hold whose set was still running when the server stopped is lifted, and no reading after stop holds anyone', async () => {
  const r = rig();
  r.size(1, 3);
  await r.g.tick('tight');
  r.wait(60_000);
  r.size(1, 4);
  const real = (r.g as any).d.set;
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  (r.g as any).d.set = async (u: string, b: number | null) => {
    if (b !== null) await gate;
    return real(u, b);
  };
  const holding = r.g.tick('tight'); // blocks inside set, as a slow systemctl would
  const stopped = r.g.stop(); // nothing held yet to lift
  release();
  await Promise.all([holding, stopped]);
  assert.deepEqual(r.calls, [`${unit(1)} MemoryHigh=${4 * GB + STOP.headroom}`, `${unit(1)} MemoryHigh=infinity`]);
  assert.deepEqual(r.g.slowed(), []);
  r.wait(60_000);
  r.size(1, 6);
  await r.g.tick('tight');
  assert.equal(r.calls.length, 2, 'stopped: no new holds');
});

/** Dec 30, 2026 (#3199): citadel.slice's numbers with one turn growing `gbs` GB a second in it, and that turn's hold applied as the kernel would. */
async function squeeze(gbs: number, seconds: number, o: { gb?: number } = {}) {
  const HIGH = 19 * GB,
    SWAP = 12 * GB,
    others = 6 * GB;
  let t = 1_800_000_000_000;
  let hog = (o.gb ?? 2) * GB; // RAM and swap together
  let high: number | null = null;
  const holds: { hog: number; bytes: number }[] = [];
  const ram = () => Math.min(hog, high ?? Infinity, Math.max(HIGH - others, hog - SWAP));
  const g = new GrowthStop({
    turnsDir: '/fake/citadel-turns.slice',
    now: () => t,
    log: () => {},
    read: async () => [
      { unit: unit(1), current: ram(), swap: hog - ram(), high },
      { unit: unit(2), current: 2.2 * GB, swap: 0, high: null },
    ],
    set: async (u, bytes) => {
      assert.equal(u, unit(1), 'only the turn that causes it is held');
      high = bytes;
      if (bytes !== null) holds.push({ hog, bytes });
    },
  });
  const ease = new MemoryEase({
    heavyDir: null,
    log: () => {},
    now: () => t,
    // The box the night of Dec 30: over 7 GB free, kswapd idle, and swap-out not counted once the slice's swap is full.
    read: async (at): Promise<RawMemory> => ({ at, avail: 7.4 * GB, kswapd: 1e6, pswpout: 1e5, slice: { ram: HIGH - others - ram(), swap: SWAP - (hog - ram()) } }),
    after: (level, slice) => g.tick(level, slice),
  });
  for (let s = 0; s < seconds; s += 5) {
    if (high === null) hog = Math.min(hog + gbs * GB * 5, HIGH + SWAP - others);
    t += 5000;
    await ease.tick();
  }
  return { level: ease.get().level, why: ease.get().why, holds, sliceRam: others + ram(), limit: HIGH, sliceSwap: hog - ram(), swapMax: SWAP };
}

test('one turn filling citadel.slice is held before its swap is full, with 7 GB free on the box and no kswapd reclaim', async () => {
  const r = await squeeze(0.17, 300);
  assert.equal(r.level, 'tight');
  assert.equal(r.holds.length, 1);
  assert.ok(r.sliceSwap <= r.swapMax, `the slice's swap has room for what the hold pushes out: ${r.sliceSwap / GB} GB`);
  assert.ok(r.limit - r.sliceRam >= 2.9 * GB, `the slice is back under its MemoryHigh with room for the server: ${(r.limit - r.sliceRam) / GB} GB`);
});

test('a turn that already filled the slice and stopped growing is held too (a server that starts into it)', async () => {
  const r = await squeeze(0, 20, { gb: 25 });
  assert.equal(r.holds.length, 1);
});

test('a held turn the slice is still full with is held lower, never under 2 GB, and a turn is never raised', async () => {
  let t = 1_800_000_000_000;
  const sets: number[] = [];
  let high: number | null = null;
  const g = new GrowthStop({
    turnsDir: '/fake/citadel-turns.slice',
    now: () => t,
    log: () => {},
    read: async () => [{ unit: unit(1), current: 6 * GB, swap: 5 * GB, high }],
    set: async (_u, bytes) => {
      high = bytes;
      if (bytes !== null) sets.push(bytes);
    },
  });
  const full = { ram: 0, swap: 4 * GB };
  await g.tick('tight', full);
  assert.deepEqual(sets, [3 * GB]);
  t += STOP.spacingMs;
  await g.tick('tight', full);
  assert.deepEqual(sets, [3 * GB], 'the same line again is no new hold');
  t += STOP.spacingMs;
  await g.tick('tight', { ram: -5 * GB, swap: 6 * GB });
  assert.deepEqual(sets, [3 * GB, 2 * GB]);
});

test('in a full slice the turn holding RAM is held, not a swapped-out one, and no lower than the swap left can take', async () => {
  const sets: string[] = [];
  const g = new GrowthStop({
    turnsDir: '/fake/citadel-turns.slice',
    now: () => 1_800_000_000_000,
    log: () => {},
    read: async () => [
      { unit: unit(1), current: 0.1 * GB, swap: 8 * GB, high: null },
      { unit: unit(2), current: 6 * GB, swap: 0, high: null },
    ],
    set: async (u, bytes) => void sets.push(`${u} ${bytes! / GB}`),
  });
  await g.tick('tight', { ram: 0, swap: 1 * GB });
  assert.deepEqual(sets, [`${unit(2)} 5`]);
});

test("citadel.slice's room: under MemoryHigh with its cache given back but the server's floor kept, and the swap it may still use", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slice-room-'));
  const put = (f: Record<string, string>) => {
    for (const [k, v] of Object.entries(f)) writeFileSync(join(dir, k), `${v}\n`);
  };
  try {
    const stat = `anon ${10 * GB}\ninactive_file ${4 * GB}\nactive_file ${2 * GB}\nfile ${7 * GB}`;
    put({ 'memory.current': `${17 * GB}`, 'memory.high': `${19 * GB}`, 'memory.min': `${3 * GB}`, 'memory.stat': stat, 'memory.swap.current': `${5 * GB}`, 'memory.swap.max': `${12 * GB}` });
    assert.deepEqual(await readSliceRoom(dir, 20 * GB), { ram: 5 * GB, swap: 7 * GB });
    assert.deepEqual(await readSliceRoom(dir, 1 * GB), { ram: 5 * GB, swap: 1 * GB }, "the box's own swap can run out first");
    put({ 'memory.high': 'max' });
    assert.equal(await readSliceRoom(dir, 20 * GB), null, 'no line, no room to run out of');
    assert.equal(await readSliceRoom(join(dir, 'gone'), 20 * GB), null);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
