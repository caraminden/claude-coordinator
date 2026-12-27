import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coresIdle, cpuStarved, createPressure, IDLE_LOAD, MAX_CPU_PRESSURE, MAX_MEM_PRESSURE, RUN_ANYWAY_MS } from '../src/pressure.ts';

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

// #2988: "some" CPU pressure also counts tasks held back by their own cgroup's cap, so one container capped at 1 CPU read 97 %
// with 13 of 16 cores idle. Load under IDLE_LOAD of the cores says nobody else waits.
test('high CPU pressure with cores free is not starved; a busy box, memory and an unreadable load are as before (#2988)', async () => {
  const s = setup();
  const loadFile = join(s.dir, 'loadavg');
  const p = createPressure({ cpuFile: s.cpuFile, memFile: s.memFile, ioFile: s.ioFile, loadFile, cores: 16, now: () => 0, log: () => {} });
  const read = async (cpu: number, load: string | null, mem = 0) => {
    writeFileSync(s.cpuFile, psi(cpu));
    writeFileSync(s.memFile, psi(mem));
    writeFileSync(loadFile, load === null ? '' : `${load} 9.00 9.00 3/2454 1\n`);
    p.useEase(() => ({ level: 'ok', why: '' })); // drops the 5 s cache
    const r = await p.read();
    return [r.cpu, r.idle, r.starved, r.why];
  };
  assert.deepEqual(await read(97, '6.76'), [97, true, false, ''], 'the held ship: 97 % with about 3 of 16 cores used');
  assert.deepEqual(await read(97, '11.99'), [97, true, false, '']);
  assert.deepEqual(await read(97, '12.00'), [97, false, true, 'CPU pressure 97%'], 'three quarters of the cores: busy');
  assert.deepEqual(await read(97, null), [97, false, true, 'CPU pressure 97%'], 'no load to read: pressure alone decides');
  assert.deepEqual(await read(97, '1.00', MAX_MEM_PRESSURE), [97, true, true, 'memory pressure 20%'], 'idle cores say nothing of memory');
  assert.equal(await p.gate('memory index'), false);
});

test("citadel-heavy's and deploy.sh's cores_idle and test-gate's line are pressure.ts's rule (#2988)", () => {
  const dir = mkdtempSync(join(root, 'idle-'));
  const text = (f: string) => readFileSync(new URL(`../tools/${f}`, import.meta.url), 'utf8');
  const cases: [string, number][] = [
    ['0.00', 1],
    ['6.76', 16],
    ['11.99', 16],
    ['12.00', 16],
    ['99.10', 16],
    ['2.99', 4],
    ['3.00', 4],
    ['0.09', 2],
    ['junk', 16],
    ['1.00', 0],
  ];
  for (const [i, [load, cores]] of cases.entries()) {
    const proc = join(dir, String(i));
    mkdirSync(proc);
    writeFileSync(join(proc, 'loadavg'), `${load} 1.00 1.00 1/2 3\n`);
    writeFileSync(join(proc, 'cpuinfo'), Array.from({ length: cores }, (_, n) => `processor\t: ${n}\nmodel name\t: x\n\n`).join(''));
    const want = load !== 'junk' && coresIdle(Number(load), cores);
    for (const f of ['citadel-heavy', 'deploy.sh']) {
      const fn = text(f).match(/^cores_idle\(\) \{\n[\s\S]*?^\}/m)?.[0];
      assert.ok(fn, `${f} has cores_idle`);
      const r = spawnSync('bash', ['-euc', `PROC=$1; ${fn}\nif cores_idle; then echo idle; else echo busy; fi`, 'bash', proc], { encoding: 'utf8' });
      assert.deepEqual([r.stdout, r.stderr], [want ? 'idle\n' : 'busy\n', ''], `${f}: load ${load} on ${cores} cores`);
    }
  }
  assert.equal(Number(text('test-gate.ts').match(/< cores \* ([\d.]+)/)?.[1]), IDLE_LOAD);
  assert.deepEqual([cpuStarved(50, 12, 16), cpuStarved(50, 11, 16), cpuStarved(49, 99, 16), cpuStarved(null, 99, 16), cpuStarved(50, null, 16)], [true, false, false, false, true]);
});
