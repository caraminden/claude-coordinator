import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coresIdle, coresLook, cpuStarved, createPressure, MAX_CPU_PRESSURE, MAX_MEM_PRESSURE, RUN_ANYWAY_MS } from '../src/pressure.ts';

const psi = (avg60: number) => `some avg10=0.00 avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`;
const root = mkdtempSync(join(tmpdir(), 'psi-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
function setup() {
  const dir = mkdtempSync(join(root, 'box-'));
  const cpuFile = join(dir, 'cpu'),
    memFile = join(dir, 'memory'),
    ioFile = join(dir, 'io');
  let t = 1_000_000;
  const logs: string[] = [];
  const p = createPressure({ cpuFile, memFile, ioFile, now: () => t, log: (l) => logs.push(l) });
  return {
    cpuFile,
    memFile,
    ioFile,
    p,
    logs,
    tick: (ms: number) => {
      t += ms;
    },
    dir,
  };
}

test('starved by CPU at the line, not below it', async () => {
  const s = setup();
  writeFileSync(s.cpuFile, psi(MAX_CPU_PRESSURE - 1));
  writeFileSync(s.memFile, psi(0));
  assert.equal((await s.p.read()).starved, false);
  s.tick(6000);
  writeFileSync(s.cpuFile, psi(MAX_CPU_PRESSURE));
  const r = await s.p.read();
  assert.equal(r.starved, true);
  assert.equal(r.why, 'CPU pressure 50%');
});

test('starved by memory', async () => {
  const s = setup();
  writeFileSync(s.cpuFile, psi(1));
  writeFileSync(s.memFile, psi(MAX_MEM_PRESSURE));
  const r = await s.p.read();
  assert.deepEqual([r.starved, r.mem, r.why], [true, 20, 'memory pressure 20%']);
});

test('IO pressure is read for the host samples (#1325) but never starves a pass', async () => {
  const s = setup();
  writeFileSync(s.cpuFile, psi(1));
  writeFileSync(s.memFile, psi(1));
  writeFileSync(s.ioFile, psi(95));
  const r = await s.p.read();
  assert.deepEqual([r.io, r.starved], [95, false]);
});

test('no PSI file: never starved', async () => {
  const s = setup();
  const r = await s.p.read();
  assert.deepEqual([r.cpu, r.mem, r.io, r.starved], [null, null, null, false]);
  assert.equal(await s.p.gate('memory index'), true);
});

test('the reading is cached for 5 s', async () => {
  const s = setup();
  writeFileSync(s.cpuFile, psi(1));
  writeFileSync(s.memFile, psi(1));
  await s.p.read();
  writeFileSync(s.cpuFile, psi(90));
  assert.equal((await s.p.read()).starved, false);
  s.tick(5000);
  assert.equal((await s.p.read()).starved, true);
});

test('a starved pass skips, logs once per stretch, and runs anyway after 10 minutes of skips', async () => {
  const s = setup();
  writeFileSync(s.cpuFile, psi(63));
  writeFileSync(s.memFile, psi(0));
  assert.equal(await s.p.gate('memory index'), false);
  for (let i = 0; i < 5; i++) {
    s.tick(60_000);
    assert.equal(await s.p.gate('memory index'), false);
  }
  assert.deepEqual(s.logs, ['memory index paused: CPU pressure 63%']);
  assert.equal(await s.p.gate('minion index'), false, 'each pass has its own count');
  s.tick(RUN_ANYWAY_MS - 5 * 60_000);
  assert.equal(await s.p.gate('memory index'), true, 'ten minutes in a row: run anyway');
  assert.equal(await s.p.gate('memory index'), false, 'then a fresh stretch');
  assert.equal(s.logs.length, 3);
  writeFileSync(s.cpuFile, psi(1));
  s.tick(6000);
  assert.equal(await s.p.gate('memory index'), true);
});

test('citadel-heavy and pressure.ts agree on the defaults', () => {
  const script = readFileSync(new URL('../tools/citadel-heavy', import.meta.url), 'utf8');
  assert.equal(Number(script.match(/max_pressure=\$\{CITADEL_HEAVY_MAX_PRESSURE:-(\d+)\}/)?.[1]), MAX_CPU_PRESSURE);
  // #1298 adds the memory line; until it ships here, the memory default is pinned to 20.
  const mem = script.match(/\$\{CITADEL_HEAVY_MAX_MEM_PRESSURE:-(\d+)\}/)?.[1];
  assert.equal(mem === undefined ? 20 : Number(mem), MAX_MEM_PRESSURE);
});

test("deploy.sh's starved-box hold and pressure.ts agree on the line (#1417)", () => {
  const script = readFileSync(new URL('../tools/deploy.sh', import.meta.url), 'utf8');
  assert.equal(Number(script.match(/MAX_CPU=\$\{CITADEL_HEAVY_MAX_PRESSURE:-(\d+)\}/)?.[1]), MAX_CPU_PRESSURE);
  assert.equal(Number(script.match(/MAX_MEM=\$\{CITADEL_HEAVY_MAX_MEM_PRESSURE:-(\d+)\}/)?.[1]), MAX_MEM_PRESSURE);
});

// "some" CPU pressure also counts tasks held back by their own cgroup's cap, so one container capped at 1 CPU read 97 % with 13 of
// 16 cores idle (#2988); and the load counts every queued task, so one burst of 200 kept it over the cores for minutes (#3093).
// /proc/stat's text: `stat` from the counters, `later` after `s` seconds with `busyCores` in use since `from`.
const stat = (used: number, idle: number, cores: number) => `cpu  ${used} 0 0 ${idle} 0 0 0 0 0 0\n${Array.from({ length: cores }, (_, i) => `cpu${i} 0 0 0 0 0 0 0 0 0 0\n`).join('')}intr 5 1\nprocesses 9\n`;
const later = (busyCores: number, s: number, cores: number, from = 1000) => stat(from + Math.round(busyCores * s * 100), from + Math.round((cores - busyCores) * s * 100), cores);

test('high CPU pressure with cores free is not starved, whatever the load; a busy box, memory and unreadable counters are as before (#2988, #3093)', async () => {
  const s = setup();
  const statFile = join(s.dir, 'stat');
  writeFileSync(join(s.dir, 'loadavg'), '62.12 28.00 20.00 3/2454 1\n');
  const read = async (cpu: number, busyCores: number | null, mem = 0, secs = 10) => {
    const p = createPressure({ cpuFile: s.cpuFile, memFile: s.memFile, ioFile: s.ioFile, statFile, now: () => 0, log: () => {} });
    const fresh = () => p.useEase(() => ({ level: 'ok', why: '' })); // drops the 5 s cache
    writeFileSync(s.cpuFile, psi(cpu));
    writeFileSync(s.memFile, psi(mem));
    writeFileSync(statFile, busyCores === null ? 'junk\n' : stat(1000, 1000, 16));
    await p.read();
    if (busyCores !== null) writeFileSync(statFile, later(busyCores, secs, 16));
    fresh();
    const r = await p.read();
    return [r.cpu, r.idle, r.starved, r.why];
  };
  assert.deepEqual(await read(96, 6.5), [96, true, false, ''], 'the restart held on Dec 29: 96 %, load 62, 6.5 of 16 cores used');
  assert.deepEqual(await read(97, 11.9), [97, true, false, '']);
  assert.deepEqual(await read(97, 12), [97, false, true, 'CPU pressure 97%'], 'three quarters of the cores: busy');
  assert.deepEqual(await read(97, 16), [97, false, true, 'CPU pressure 97%']);
  assert.deepEqual(await read(97, null), [97, false, true, 'CPU pressure 97%'], 'no counters to read: pressure alone decides');
  assert.deepEqual(await read(97, 3, 0, 2), [97, false, true, 'CPU pressure 97%'], 'too short a look to tell');
  assert.deepEqual(await read(97, 3, 0, 90), [97, false, true, 'CPU pressure 97%'], 'an old look says nothing of now');
  assert.deepEqual(await read(97, 1, MAX_MEM_PRESSURE), [97, true, true, 'memory pressure 20%'], 'idle cores say nothing of memory');
});

test('the cores in use are measured from each look to the next, so a box that fills up reads as busy', async () => {
  const s = setup();
  const statFile = join(s.dir, 'stat');
  writeFileSync(s.cpuFile, psi(97));
  writeFileSync(s.memFile, psi(0));
  const p = createPressure({ cpuFile: s.cpuFile, memFile: s.memFile, ioFile: s.ioFile, statFile, now: () => 0, log: () => {} });
  let used = 1000,
    idle = 1000;
  const after = async (busyCores: number, secs: number) => {
    used += Math.round(busyCores * secs * 100);
    idle += Math.round((16 - busyCores) * secs * 100);
    writeFileSync(statFile, stat(used, idle, 16));
    p.useEase(() => ({ level: 'ok', why: '' }));
    return (await p.read()).starved;
  };
  assert.deepEqual([await after(0, 0), await after(4, 10), await after(16, 2), await after(16, 10), await after(4, 10), await after(4, -1)], [true, false, false, true, false, false], 'a 2 s look, or one that lands late, keeps the last answer');
});

test("citadel-heavy's, deploy.sh's and test-gate's look at the cores is pressure.ts's rule (#2988, #3093)", async () => {
  const text = (f: string) => readFileSync(new URL(`../tools/${f}`, import.meta.url), 'utf8');
  const fns = ['citadel-heavy', 'deploy.sh'].map((f) => {
    const fn = text(f).match(/^look_cores\(\) \{\n[\s\S]*?^\}/m)?.[0];
    assert.ok(fn, `${f} has look_cores`);
    return fn;
  });
  assert.equal(fns[0], fns[1], 'the two scripts hold the same lines');
  const start = stat(1000, 1000, 16);
  const cases: [string, string, string, string?][] = [
    ['Dec 29', start, later(6.5, 10, 16)],
    ['just under the line', start, later(11.9, 10, 16)],
    ['at the line', start, later(12, 10, 16)],
    ['full', start, later(16, 10, 16)],
    ['4 cores, 2 used', stat(1000, 1000, 4), later(2, 10, 4)],
    ['4 cores, 3 used', stat(1000, 1000, 4), later(3, 10, 4)],
    ['5 s', start, later(2, 5, 16)],
    ['too short', start, later(2, 4.9, 16)],
    ['60 s', start, later(2, 60, 16)],
    ['just too old', start, stat(13000, 85008, 16)], // 60.005 s
    ['too old', start, later(2, 61, 16)],
    ['a little back after a look', start, later(2, 10, 16), later(2, 9, 16)],
    ['far back after a look', start, later(2, 30, 16), later(2, 10, 16)],
    ['went back (a reboot)', later(2, 30, 16), start],
    ['junk', 'junk\n', 'junk\n'],
    ['junk after a look', start, 'junk\n'],
    ['no cores', stat(1000, 1000, 0), later(1, 10, 0)],
  ];
  const { lookCores } = await import('../tools/test-gate.ts');
  for (const [i, [name, a, b, c = b]] of cases.entries()) {
    const want = coresIdle(coresLook(c, coresLook(b, coresLook(a, null)))?.busy ?? null);
    const proc = join(root, `look-${i}`);
    mkdirSync(join(proc, 'a'), { recursive: true });
    mkdirSync(join(proc, 'b'));
    mkdirSync(join(proc, 'c'));
    writeFileSync(join(proc, 'a', 'stat'), a);
    writeFileSync(join(proc, 'b', 'stat'), b);
    writeFileSync(join(proc, 'c', 'stat'), c);
    const r = spawnSync('bash', ['-euo', 'pipefail', '-c', `cores='' cores_at=''; ${fns[0]}\nPROC=$1/a; look_cores; PROC=$1/b; look_cores; PROC=$1/c; look_cores; echo "$cores"`, 'bash', proc], { encoding: 'utf8' });
    assert.deepEqual([r.stdout.trim() === 'idle', r.stderr, r.status], [want, '', 0], `the scripts: ${name}`);
    assert.equal(lookCores(c, lookCores(b, lookCores(a, ''))).endsWith(' idle'), want, `test-gate: ${name}`);
    if (name === 'Dec 29' || name === 'at the line') assert.equal(want, name === 'Dec 29');
  }
  assert.deepEqual([cpuStarved(50, 0.75), cpuStarved(50, 0.74), cpuStarved(49, 1), cpuStarved(null, 1), cpuStarved(50, null)], [true, false, false, false, true]);
});
