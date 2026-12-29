import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { holds } from './holds.ts';
import { until } from './wait.ts';

// tools/citadel-heavy (#325): the host-wide slots for heavy builds, on a throwaway lock folder.
const heavy = join(import.meta.dirname, '..', 'tools', 'citadel-heavy');
const root = mkdtempSync(join(tmpdir(), 'heavy-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
// A fake /proc/pressure/cpu, so no test reads (or depends on) the real box's load.
// Swapped in whole, as the kernel's file reads: a plain write empties the file first, and a job that polled it just
// then read no pressure and started at once, with "-" in its history line (a flake in CI, #646).
const setPressure = (file: string, text: string) => {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
};
const psi = (some60: number) => `some avg10=${some60}.12 avg60=${some60}.34 avg300=1.00 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
function folder(slots?: number, pressure = 5) {
  const dir = join(root, `locks-${n++}`);
  const pressureFile = `${dir}-pressure`;
  setPressure(pressureFile, psi(pressure));
  const env = {
    ...process.env,
    CITADEL_HEAVY_HELD: undefined,
    CITADEL_HEAVY_DIR: dir,
    CITADEL_HEAVY_SLOTS: slots === undefined ? undefined : String(slots),
    CITADEL_HEAVY_PRESSURE: pressureFile,
    CITADEL_HEAVY_POLL: '0.1',
    CITADEL_HEAVY_MAX_PRESSURE: undefined,
    CITADEL_HEAVY_LOAD_WAIT: undefined,
    CITADEL_HEAVY_PRIORITY: undefined,
    CITADEL_HEAVY_WHAT: undefined,
    // No test reads the real box's memory (#1340: test/mem-room.test.ts has the memory wait).
    CITADEL_HEAVY_MEM_NEED: '0',
    CITADEL_MEM_ROOM_MB: undefined,
    // The slots as they were before #1160's small slot, and never the repo's CI (test/heavy-ci.test.ts has that).
    CITADEL_HEAVY_HERE: '1',
    CITADEL_HEAVY_PLAIN_SLOTS: '64',
    // The line's own tests send every job to the line, as before #1629; judged() below turns the judgment back on.
    CITADEL_HEAVY_JUDGE: '0',
    CITADEL_HEAVY_GUESS: undefined,
    CITADEL_HEAVY_MIN_RUN: undefined,
    CITADEL_HEAVY_MIN_CPU: undefined,
    // The CPU limit (#1928) is off (its message would break the quiet tests) except where a test turns it on: CI's two variables turn it off too.
    CITADEL_HEAVY_CPUS: '0',
    CITADEL_HEAVY_TASKSET: undefined,
    RUNNER_TEMP: undefined,
    GITHUB_ACTIONS: undefined,
    // Never another machine (H2): a turn's own server would be asked.
    COORDINATOR_API: undefined,
  };
  return { dir, env, pressureFile };
}
type Job = { child: ChildProcess; err: () => string; done: Promise<number | null> };
function job(env: NodeJS.ProcessEnv, who: string, script: string, flags: string[] = []): Job {
  // Its own process group, so a test can kill the wrapper and its command together, as a crash would.
  const child = spawn(heavy, [...flags, 'sh', '-c', script], { env: { ...env, CITADEL_HEAVY_WHO: who }, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (b) => (err += b));
  return { child, err: () => err, done: new Promise((r) => child.on('close', (code) => r(code))) };
}
const touch = (f: string) => `touch '${f}'`;
// Bounded, so a failed assertion can't leave a job holding its slot (and the test file) open for good.
const waitFor = (f: string) => `i=0; while [ ! -e '${f}' ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i + 1)); done`;

test('it runs the command with its stdin and exit status', () => {
  const { env } = folder();
  assert.equal(spawnSync(heavy, ['cat'], { env, input: 'hi', encoding: 'utf8' }).stdout, 'hi');
  assert.equal(spawnSync(heavy, ['sh', '-c', 'exit 7'], { env }).status, 7);
  assert.equal(spawnSync(heavy, [], { env }).status, 2);
});

test('with 2 slots a third job waits in line, says whose jobs hold them, and starts once one ends', async () => {
  const { env } = folder(2);
  const go = join(root, 'go-1');
  const a = job(env, 'Peek #1 (josh)', `${touch(join(root, 'a-up'))}; ${waitFor(go)}`);
  const b = job(env, 'Peek #2 (cara)', `${touch(join(root, 'b-up'))}; ${waitFor(go)}`);
  await until('two jobs running', () => existsSync(join(root, 'a-up')) && existsSync(join(root, 'b-up')));
  const c = job(env, 'Delve #3', touch(join(root, 'c-up')));
  try {
    await until('the third to say whose jobs it waits on', () => /waiting/.test(c.err()) && /slot 2: /.test(c.err()));
    assert.ok(!existsSync(join(root, 'c-up')), 'the third job waits');
    assert.match(c.err(), /Peek #1 \(josh\): sh -c/);
    assert.match(c.err(), /Peek #2 \(cara\): sh -c/);
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await a.done, 0);
  assert.equal(await b.done, 0);
  assert.equal(await c.done, 0);
  assert.ok(existsSync(join(root, 'c-up')));
});

test('a job killed mid-run frees its slot, and a daemon it leaves behind keeps none', async () => {
  const { dir, env } = folder(1);
  const a = job(env, 'crasher', `${touch(join(root, 'crash-up'))}; sleep 30`);
  await until('the job running', () => existsSync(join(root, 'crash-up')));
  process.kill(-a.child.pid!, 'SIGKILL');
  await a.done;
  assert.equal(spawnSync(heavy, ['true'], { env, timeout: 10_000 }).status, 0, 'the next job gets the slot');
  // A build that starts a server in the background (sccache, say) and exits.
  const pidFile = join(root, 'daemon-pid');
  assert.equal(spawnSync(heavy, ['sh', '-c', `sleep 30 >/dev/null 2>&1 & echo $! > '${pidFile}'`], { env, timeout: 10_000 }).status, 0);
  try {
    assert.equal(spawnSync(heavy, ['true'], { env, timeout: 10_000 }).status, 0, 'the daemon holds no slot');
  } finally {
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
  }
  assert.ok(!existsSync(join(dir, 'slot-0.who')), 'a finished job takes its holder line with it');
});

test('the slots file tunes how many run at once, and a nested call runs in the outer slot', async () => {
  const { dir, env } = folder(5);
  spawnSync(heavy, ['true'], { env });
  writeFileSync(join(dir, 'slots'), '1\n');
  const go = join(root, 'go-2');
  const a = job(env, 'first', `${touch(join(root, 'n-up'))}; ${waitFor(go)}`);
  await until('the first job running', () => existsSync(join(root, 'n-up')));
  const b = job(env, 'second', 'true');
  try {
    await until('the second to wait on the one slot', () => /all heavy slots \(1\) are busy/.test(b.err()));
    assert.doesNotMatch(b.err(), /CPU pressure/, 'with no slot free, the load is beside the point');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await a.done, 0);
  assert.equal(await b.done, 0);
  // With the one slot held by the outer call, the inner one would wait forever if it queued.
  const nested = spawnSync(heavy, [heavy, 'echo', 'inner'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(nested.stdout, 'inner\n');
});

// Deploy builds (#885): a contraption's deploy waited behind minions' suites for 15-20 min per step, for seconds of work.
test('a priority job goes ahead of the jobs waiting in line, and the one it passes says why', async () => {
  const { env } = folder(1);
  const go = join(root, 'go-first');
  const order = join(root, 'first-order');
  const a = job(env, 'suite', `${touch(join(root, 'first-up'))}; ${waitFor(go)}`);
  await until('the slot held', () => existsSync(join(root, 'first-up')));
  const b = job(env, 'Peek #4', `echo minion >> '${order}'`);
  await until('the minion job at the head of the line', () => /all heavy slots \(1\) are busy/.test(b.err()));
  const c = job({ ...env, CITADEL_HEAVY_PRIORITY: '1' }, 'voice deploy', `echo deploy >> '${order}'`);
  try {
    await until('the deploy waiting for the slot', () => /all heavy slots \(1\) are busy/.test(c.err()));
    await new Promise((r) => setTimeout(r, 300)); // a few of the head's polls, so it has seen the deploy waiting
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await a.done, 0);
  assert.equal(await c.done, 0);
  assert.equal(await b.done, 0);
  assert.equal(readFileSync(order, 'utf8'), 'deploy\nminion\n', 'the deploy took the freed slot first');
  assert.match(b.err(), /voice deploy goes first/);
});

test('a priority job skips the load wait, and CITADEL_HEAVY_WHAT names its hold', () => {
  const { dir, env } = folder(2, 90);
  const r = spawnSync(heavy, ['true'], { env: { ...env, CITADEL_HEAVY_PRIORITY: '1', CITADEL_HEAVY_WHO: 'voice deploy', CITADEL_HEAVY_WHAT: 'build: npm ci; npm run build' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  const line = readFileSync(join(dir, 'history'), 'utf8').trim().split('\t');
  assert.deepEqual([...line.slice(1, 4), line[9]], ['voice deploy', 'build: npm ci; npm run build', 'here', 'none'], 'admitted at once, on the busy box');
});

test("a priority waiter's marker that stopped being freshened doesn't hold the line up", () => {
  const { dir, env } = folder(1);
  spawnSync(heavy, ['true'], { env });
  writeFileSync(join(dir, 'first'), 'a deploy killed while it waited\n');
  const old = Date.now() / 1000 - 600;
  utimesSync(join(dir, 'first'), old, old);
  assert.equal(spawnSync(heavy, ['true'], { env, timeout: 10_000 }).status, 0);
});

test('without a usable lock folder it warns and runs anyway', () => {
  const blocker = join(root, 'a-file');
  writeFileSync(blocker, '');
  const r = spawnSync(heavy, ['echo', 'ran'], { env: { ...process.env, CITADEL_HEAVY_HELD: undefined, CITADEL_HEAVY_HERE: '1', CITADEL_HEAVY_JUDGE: '0', CITADEL_HEAVY_DIR: join(blocker, 'locks') }, encoding: 'utf8' });
  assert.equal(r.stdout, 'ran\n');
  assert.match(r.stderr, /without waiting for a slot/);
});

// Box load (#503): a free slot is not enough while the CPUs are already full.
test('with a slot free but the box busy, the job waits, says the pressure, and starts once it eases', async () => {
  const { dir, env, pressureFile } = folder(3, 72);
  const a = job(env, 'Peek #4', touch(join(root, 'load-up')));
  try {
    await until('the job to say it waits on load', () => /box is busy/.test(a.err()));
    assert.ok(!existsSync(join(root, 'load-up')), 'it waits though all 3 slots are free');
    assert.match(a.err(), /a heavy slot is free, but the box is busy: CPU pressure 72% over the last minute \(it waits at 50%\)/);
    assert.match(a.err(), /at most 5 min, then it starts anyway \(Peek #4: sh -c/);
    assert.match(a.err(), /Raising the slot count would make every suite slower, not faster/);
    // The next job in line waits behind it rather than slipping past to the free slots.
    const b = job(env, 'Peek #5', touch(join(root, 'load-up-2')));
    await until('the next to queue', () => /others are in line/.test(b.err()));
    assert.ok(!existsSync(join(root, 'load-up-2')));
    // Each waiter leaves a wait-<pid>-<random> file for Citadel's wait readout (#544): who, what, since, on what.
    const waits = () =>
      readdirSync(dir)
        .filter((f) => /^wait-\d+-\d+$/.test(f))
        .map((f) => readFileSync(join(dir, f), 'utf8').split('\n'));
    await until('both waiter files', () => waits().length === 2);
    const byWho = Object.fromEntries(waits().map((l) => [l[0], l]));
    assert.equal(byWho['Peek #4'][3], 'load');
    assert.equal(byWho['Peek #5'][3], 'line');
    assert.match(byWho['Peek #4'][1], /^sh -c/);
    assert.ok(Math.abs(Number(byWho['Peek #4'][2]) - Date.now() / 1000) < 60, 'since is now, in seconds');
    setPressure(pressureFile, psi(49));
    assert.equal(await b.done, 0);
  } finally {
    setPressure(pressureFile, psi(0));
  }
  assert.equal(await a.done, 0);
  assert.ok(existsSync(join(root, 'load-up')));
  assert.doesNotMatch(a.err(), /starts anyway in slot/);
  assert.ok(!existsSync(join(dir, 'slot-0.who')));
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.startsWith('wait-')),
    [],
    'a waiter that got its slot takes its wait file with it',
  );
});

test('a job never waits on load past the limit: then it takes the free slot anyway, and says so', async () => {
  const { env } = folder(2, 90);
  const r = spawnSync(heavy, ['echo', 'ran'], { env: { ...env, CITADEL_HEAVY_LOAD_WAIT: '1' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'ran\n');
  assert.match(r.stderr, /at most 1 s, then it starts anyway/);
  assert.match(r.stderr, /the box is still busy \(CPU pressure 90% .*\) after 1 s waiting on it, so this starts anyway in slot 1/);
});

test('it goes by slots alone below the limit and without a pressure file, and the limit can be set', () => {
  const { env } = folder(1, 49);
  let r = spawnSync(heavy, ['true'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, 'citadel-heavy: placed on perigee, heavy slot 1\n', 'below the limit it starts straight away, saying only where (#2643)');
  r = spawnSync(heavy, ['true'], { env: { ...env, CITADEL_HEAVY_PRESSURE: join(root, 'no-such-pressure') }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, 'citadel-heavy: placed on perigee, heavy slot 1\n', 'no PSI on the host: slots alone');
  r = spawnSync(heavy, ['true'], { env: { ...env, CITADEL_HEAVY_MAX_PRESSURE: '40', CITADEL_HEAVY_LOAD_WAIT: '0' }, encoding: 'utf8', timeout: 10_000 });
  assert.match(r.stderr, /CPU pressure 49% .*it waits at 40%/);
});

// A stand-in /proc for 16 cores at a load of 62, its counters running at 10 times the clock: a look half a second long is 5 s of them.
function fakeProc(proc: string, busyCores: number): { stop: () => void } {
  mkdirSync(proc);
  writeFileSync(join(proc, 'cpuinfo'), 'processor\t: 0\n\n'.repeat(16));
  writeFileSync(join(proc, 'loadavg'), '62.12 28.00 20.00 3/2454 1\n');
  const from = Date.now();
  const tick = () => {
    const t = 1 + (Date.now() - from) / 100;
    writeFileSync(join(proc, 'stat.new'), `cpu  ${Math.round(busyCores * t * 100)} 0 0 ${Math.round((16 - busyCores) * t * 100)} 0 0 0 0 0 0\n${'cpu0 0 0 0 0 0 0 0 0 0 0\n'.repeat(16)}`);
    renameSync(join(proc, 'stat.new'), join(proc, 'stat'));
  };
  tick();
  const clock = setInterval(tick, 20);
  return { stop: () => clearInterval(clock) };
}

test('CPU pressure and load hold no job while cores are free, and do on a busy box (#2988, #3093)', async () => {
  const run = async (busyCores: number) => {
    const { dir, env } = folder(1, 96);
    const box = fakeProc(`${dir}-proc`, busyCores);
    try {
      const j = job({ ...env, CITADEL_HEAVY_PROC: `${dir}-proc`, CITADEL_HEAVY_LOAD_WAIT: '0', CITADEL_HEAVY_CORES_LOOK: '1' }, 'Peek #1', 'true');
      assert.equal(await j.done, 0);
      return j.err();
    } finally {
      box.stop();
    }
  };
  const [free, busy] = await Promise.all([run(6.5), run(15)]);
  assert.match(free, /placed on perigee, heavy slot 1/);
  assert.doesNotMatch(free, /busy/, '96 %, load 62, 6.5 of 16 cores used');
  assert.match(busy, /the box is still busy \(CPU pressure 96% .*9[34]% of the CPU in use/);
});

test('a dip in the pressure is no measure of the cores: back over the line, a busy box holds the job again (#3093)', async () => {
  const { dir, env, pressureFile } = folder(1, 96);
  const box = fakeProc(`${dir}-proc`, 15);
  const waits = { CITADEL_HEAVY_LOAD_WAIT: '300', CITADEL_HEAVY_MEM_WAIT: '300', CITADEL_HEAVY_MEM_NEED: '2000', CITADEL_MEM_ROOM_MB: '100' };
  const j = job({ ...env, ...waits, CITADEL_HEAVY_PROC: `${dir}-proc`, CITADEL_HEAVY_CORES_LOOK: '1' }, 'Peek #1', 'true');
  const busy = () => j.err().match(/but the box is busy/g)?.length ?? 0;
  try {
    await until('the job held by the busy cores', () => busy() === 1);
    box.stop(); // every later look comes too soon to measure again
    setPressure(pressureFile, psi(40));
    await until('the job waiting for memory only', () => /Waiting for room/.test(j.err()));
    setPressure(pressureFile, psi(96));
    await until('the job held by the busy cores again', () => busy() === 2);
  } finally {
    box.stop();
    process.kill(-j.child.pid!, 'SIGKILL');
    await j.done;
  }
});

test('the slots file can carry comments, digits and all', async () => {
  const { dir, env } = folder(undefined, 5);
  spawnSync(heavy, ['true'], { env });
  writeFileSync(join(dir, 'slots'), '# Raised to 6 on 2026-11-10: it made suites slower, not faster.\n3 # three\n9\n');
  const go = join(root, 'go-3');
  const jobs = [1, 2, 3, 4].map((i) => job(env, `c${i}`, `${touch(join(root, `c${i}-up`))}; ${waitFor(go)}`));
  const up = () => [1, 2, 3, 4].filter((i) => existsSync(join(root, `c${i}-up`))).length;
  try {
    // Whichever job gets in line last waits: 3 slots, from the first number that isn't in a comment.
    await until('three running and one waiting', () => up() === 3 && jobs.some((j) => /all heavy slots \(3\) are busy/.test(j.err())));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(up(), 3);
  } finally {
    writeFileSync(go, '');
  }
  for (const j of jobs) assert.equal(await j.done, 0);
});

test("a job gets its slot's progress file for a test run's counts (#545), cleared before it starts and gone after", () => {
  const { dir, env } = folder(1);
  spawnSync(heavy, ['true'], { env });
  writeFileSync(join(dir, 'slot-0.progress'), '1\n2\nstale\n');
  const r = spawnSync(heavy, ['sh', '-c', 'cat "$CITADEL_TEST_PROGRESS" 2>/dev/null; echo "$CITADEL_TEST_PROGRESS"; echo 1 >"$CITADEL_TEST_PROGRESS"'], { env, encoding: 'utf8' });
  assert.equal(r.stdout, `${join(dir, 'slot-0.progress')}\n`, "a run before this one left counts that aren't this run's");
  assert.equal(existsSync(join(dir, 'slot-0.progress')), false);
});

// #553 F10: a frozen container or stopped turn at the head of the line blocked every heavy job behind it, in silence.
test('a job behind a head of the line that has stopped moving names it, goes past it, and runs', async () => {
  const { env } = folder(1);
  const go = join(root, 'go-head');
  const a = job(env, 'Peek #1', `${touch(join(root, 'head-a-up'))}; ${waitFor(go)}`);
  await until('the first job running', () => existsSync(join(root, 'head-a-up')));
  const b = job(env, 'Peek #2', 'true');
  await until('the second to be next in line', () => /all heavy slots/.test(b.err()));
  const c = job({ ...env, CITADEL_HEAVY_HEAD_STALE: '1' }, 'Delve #3', touch(join(root, 'head-c-up')));
  try {
    await until('the third to say whom it waits behind', () => /others are in line for a heavy slot first \(next: Peek #2: sh -c true/.test(c.err()));
    process.kill(b.child.pid!, 'SIGSTOP');
    writeFileSync(go, '');
    assert.equal(await a.done, 0);
    await until('the third job to run with the head still stopped', () => existsSync(join(root, 'head-c-up')));
    assert.equal(await c.done, 0);
    assert.match(c.err(), /the job next in line \(Peek #2: sh -c true.*\) has not moved for \d+ s \(stopped or frozen\), so this one goes past it/);
  } finally {
    writeFileSync(go, '');
    process.kill(b.child.pid!, 'SIGCONT');
    // Awaited here too: a job left waiting after a failed assertion would poll the deleted lock folder for good.
    assert.equal(await b.done, 0, 'the stopped job runs once it is woken');
  }
});

test('a job that waits while no slot changes hands gives up at the limit, loudly, without running', async () => {
  const { dir, env } = folder(1);
  const go = join(root, 'go-cap');
  const a = job(env, 'Peek #1', `${touch(join(root, 'cap-a-up'))}; ${waitFor(go)}`);
  await until('the first job running', () => existsSync(join(root, 'cap-a-up')));
  const b = job({ ...env, CITADEL_HEAVY_MAX_WAIT: '1' }, 'Delve #3', touch(join(root, 'cap-b-up')));
  try {
    assert.equal(await b.done, 75);
    assert.match(b.err(), /gave up: no heavy slot has changed hands in 1 s of waiting, so nothing ran \(Delve #3: sh -c.*\)\. .*\n.*slot 1: Peek #1: sh -c/);
    assert.ok(!existsSync(join(root, 'cap-b-up')), 'its command never ran');
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.startsWith('wait-')),
      [],
      'its wait file is gone',
    );
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await a.done, 0);
});

test('jobs going past a stopped head still start one at a time on a busy box, each after its own wait on the load', async () => {
  const { env, pressureFile } = folder(2);
  setPressure(pressureFile, psi(90));
  const head = job({ ...env, CITADEL_HEAVY_LOAD_WAIT: '600' }, 'Peek #2', 'true');
  await until('the head to wait on the load', () => /the box is busy/.test(head.err()));
  process.kill(head.child.pid!, 'SIGSTOP');
  // Two slots are free. Each on its own clock, both would give up on the load after 2 s and start together.
  const late = { ...env, CITADEL_HEAVY_HEAD_STALE: '1', CITADEL_HEAVY_LOAD_WAIT: '2' };
  const ups = ['c', 'd'].map((x) => join(root, `past-${x}-up`));
  const jobs = ups.map((up, i) => job(late, `Delve #${i}`, touch(up)));
  const n = () => ups.filter((up) => existsSync(up)).length;
  try {
    await until('one to start', () => n() >= 1);
    const first = performance.now();
    await until('the other to start', () => n() === 2);
    assert.ok(performance.now() - first >= 1500, `the second waited its own 2 s on the load: ${Math.round(performance.now() - first)} ms apart`);
  } finally {
    setPressure(pressureFile, psi(5));
    process.kill(head.child.pid!, 'SIGCONT');
    for (const j of [...jobs, head]) assert.equal(await j.done, 0);
  }
});

// M13: the wait file of a waiter killed past its trap stayed for good.
test("a job deletes the wait files of waiters killed long ago, and leaves a live waiter's", () => {
  const { dir, env } = folder(1);
  mkdirSync(dir, { recursive: true });
  const old = join(dir, 'wait-123-456'),
    fresh = join(dir, 'wait-124-457');
  writeFileSync(old, 'x\n');
  writeFileSync(fresh, 'x\n');
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(old, hourAgo, hourAgo);
  assert.equal(spawnSync(heavy, ['true'], { env }).status, 0);
  assert.ok(!existsSync(old), 'an hour stale: its waiter is long gone');
  assert.ok(existsSync(fresh), 'a fresh one may be a waiter in another container');
});

// #596: one history line per job, so a week of real waits and runs can be read back.
const history = (dir: string) =>
  readFileSync(join(dir, 'history'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'));

test('a job that ran appends one line: start, who, what, where, wait s, run s, status, pressure, CPU s, on what it waited', () => {
  const { dir, env } = folder(2, 7);
  const r = spawnSync(heavy, ['sh', '-c', 'sleep 1; printf "a\tb"; exit 3'], { env: { ...env, CITADEL_HEAVY_WHO: 'TTA #12 (josh)' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 3);
  const lines = history(dir);
  assert.equal(lines.length, 1);
  const [at, who, what, place, wait, run, status, pressure, , on] = lines[0];
  assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60_000, `${at} is an ISO time of about now`);
  assert.equal(who, 'TTA #12 (josh)');
  assert.equal(what, 'sh -c sleep 1; printf "a b"; exit 3', 'a tab in the command would split its field');
  assert.deepEqual([place, on, wait, status, pressure], ['here', 'none', '0', '3', '7']);
  assert.ok(Number(run) >= 1 && Number(run) < 10, `ran ${run} s`);
  assert.equal(lines[0].length, 10);
  assert.equal(lines[0][8], '0', 'a sleep spends no CPU seconds');
});

test('a job that waited on load says load, with its wait and the pressure it started at; a forced one says forced', async () => {
  const { dir, env, pressureFile } = folder(2, 72);
  const a = job(env, 'Peek #9', 'true');
  try {
    await until('the job to wait on load', () => /box is busy/.test(a.err()));
    await new Promise((r) => setTimeout(r, 1100));
    setPressure(pressureFile, psi(12));
  } finally {
    setPressure(pressureFile, psi(0));
  }
  assert.equal(await a.done, 0);
  const [line] = history(dir);
  assert.deepEqual([line[3], line[9]], ['here', 'load']);
  assert.ok(Number(line[4]) >= 1, `waited ${line[4]} s`);
  assert.match(line[7], /^(12|0)$/);
  setPressure(pressureFile, psi(90));
  assert.equal(spawnSync(heavy, ['true'], { env: { ...env, CITADEL_HEAVY_LOAD_WAIT: '1' }, timeout: 10_000 }).status, 0);
  assert.deepEqual([history(dir)[1][9], history(dir)[1][7]], ['forced', '90']);
});

test('a history file that cannot be written changes nothing about the run, its output or its status', () => {
  const { dir, env } = folder(1);
  mkdirSync(join(dir, 'history'), { recursive: true }); // a folder where the file goes: every append fails
  const r = spawnSync(heavy, ['sh', '-c', 'echo ran; exit 7'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 7);
  assert.equal(r.stdout, 'ran\n');
  assert.equal(r.stderr, 'citadel-heavy: placed on perigee, heavy slot 1\n', 'quietly, but for where it ran (#2643)');
});

test('nested calls write no line of their own, and a history past its limit keeps its newest half, whole lines only', () => {
  const { dir, env } = folder(1);
  assert.equal(spawnSync(heavy, [heavy, 'true'], { env, timeout: 10_000 }).status, 0);
  assert.equal(history(dir).length, 1, 'one line for the outer call only');
  writeFileSync(join(dir, 'history'), Array.from({ length: 40 }, (_, i) => `old line ${String(i).padStart(2, '0')}`.padEnd(49, '.')).join('\n') + '\n');
  assert.equal(spawnSync(heavy, ['echo', 'newest'], { env: { ...env, CITADEL_HEAVY_HISTORY_MAX: '1000' }, stdio: 'ignore', timeout: 10_000 }).status, 0);
  const text = readFileSync(join(dir, 'history'), 'utf8');
  assert.ok(text.length <= 500, `${text.length} bytes`);
  const lines = text.split('\n').filter(Boolean);
  assert.match(lines[0], /^old line \d\d\.+$/, 'starts on a whole line');
  assert.match(lines.at(-2)!, /^old line 39/);
  assert.equal(lines.at(-1)!.split('\t')[2], 'echo newest');
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.startsWith('history.')),
    [],
    'no copy left behind',
  );
});

test('a history write that hangs holds no slot: the next job runs', async () => {
  const { dir, env } = folder(1);
  mkdirSync(dir, { recursive: true });
  assert.equal(spawnSync('mkfifo', [join(dir, 'history')]).status, 0); // no reader: an append to it blocks
  const a = job(env, 'stuck writer', touch(join(root, 'fifo-a-up')));
  try {
    await until('the first job to have run', () => existsSync(join(root, 'fifo-a-up')));
    const r = spawnSync(heavy, ['echo', 'next'], { env: { ...env, CITADEL_HEAVY_MAX_WAIT: '5' }, encoding: 'utf8', timeout: 4_000 });
    assert.equal(r.stdout, 'next\n', 'the slot was free while the first job hung on its history');
  } finally {
    readFileSync(join(dir, 'history')); // a reader lets the hung write through
  }
  assert.equal(await a.done, 0);
});

// Perigee's small slot (#1160, Josh 2026-11-20: "One small slot here"): plain jobs share one slot, niced, and leave
// the others to priority jobs, which take them from the top.
test('plain jobs share one slot at nice 19, and a priority job takes the one above it, not every slot', async () => {
  const { dir, env } = folder(3);
  const small = { ...env, CITADEL_HEAVY_PLAIN_SLOTS: undefined };
  const go = join(root, 'go-small');
  const a = job(small, 'Peek #1', `nice > '${join(root, 'small-nice')}'; ${waitFor(go)}`);
  await until('the plain slot held', () => existsSync(join(root, 'small-nice')));
  try {
    const b = job(small, 'Peek #2', 'true');
    await until('a second plain job waiting with two slots free', () => /all heavy slots \(1\) are busy/.test(b.err()));
    const d = spawnSync(heavy, ['sh', '-c', 'nice'], { env: { ...small, CITADEL_HEAVY_PRIORITY: '1', CITADEL_HEAVY_WHO: 'app deploy' }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(d.status, 0, d.stderr);
    assert.equal(d.stdout.trim(), String(Number(spawnSync('nice', { encoding: 'utf8' }).stdout.trim())), 'a deploy build is not niced further');
    writeFileSync(go, '');
    assert.equal(await b.done, 0);
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await a.done, 0);
  assert.equal(readFileSync(join(root, 'small-nice'), 'utf8').trim(), '19');
  assert.ok(existsSync(join(dir, 'slot-1')), 'the deploy took the one slot above the plain one');
  assert.ok(!existsSync(join(dir, 'slot-2')), 'deploy builds get one slot more than plain jobs, not every slot');
});

// Memory room (#1340): a free slot and a quiet CPU are not enough while the heavy slice has no room left.
test('with too little memory room the job waits, says how much, and starts once room frees up', async () => {
  const { env } = folder(3);
  const fake = { ...env, CITADEL_HEAVY_MEM_NEED: '2000', CITADEL_MEM_ROOM_MB: '1200' };
  const a = job(fake, 'Peek #7', touch(join(root, 'mem-up')));
  await until('the job to say it waits for memory', () => /waiting for memory: 1200 MB free for heavy work, needs 2000 MB/.test(a.err()));
  assert.ok(!existsSync(join(root, 'mem-up')), 'it waits though a slot is free');
  assert.match(a.err(), /at most 5 min, then it starts anyway with the workers that fit/);
  process.kill(-a.child.pid!, 'SIGTERM');
  await a.done;
});

test('a job waiting for memory starts anyway after the bound, and says so', async () => {
  const { env, dir } = folder(3);
  const a = job({ ...env, CITADEL_HEAVY_MEM_NEED: '2000', CITADEL_MEM_ROOM_MB: '100', CITADEL_HEAVY_MEM_WAIT: '1' }, 'Peek #8', touch(join(root, 'mem-forced')));
  assert.equal(await a.done, 0);
  assert.ok(existsSync(join(root, 'mem-forced')));
  assert.match(a.err(), /memory is still short \(waiting for memory: 100 MB free for heavy work, needs 2000 MB\) after 1 s waiting, so this starts anyway/);
  assert.equal(lastLine(dir)[9], 'forced');
});

test('enough memory room starts at once, and a priority job skips the memory wait', async () => {
  const { env } = folder(3);
  const ok = job({ ...env, CITADEL_HEAVY_MEM_NEED: '2000', CITADEL_MEM_ROOM_MB: '5000' }, 'Peek #9', touch(join(root, 'mem-ok')));
  assert.equal(await ok.done, 0);
  assert.doesNotMatch(ok.err(), /memory/);
  const p = job({ ...env, CITADEL_HEAVY_MEM_NEED: '2000', CITADEL_MEM_ROOM_MB: '1', CITADEL_HEAVY_PRIORITY: '1' }, 'Deploy #3', touch(join(root, 'mem-prio')));
  assert.equal(await p.done, 0);
});

test('while Citadel eases off memory (#1748) the job waits on the level file, and runs once it says ok', async () => {
  const { env, dir } = folder(3);
  const level = join(root, `level-${n++}`);
  setPressure(level, 'easing\n5.0 GB free (eases under 6.0 GB, back over 8.0 GB)\n');
  const a = job({ ...env, CITADEL_MEMORY_LEVEL: level }, 'Peek #10', touch(join(root, 'ease-up')));
  await until('the job to say it waits for memory', () => /waiting for memory: Citadel is easing off \(easing: 5\.0 GB free/.test(a.err()));
  assert.ok(!existsSync(join(root, 'ease-up')), 'it waits though a slot is free and the memory room check would pass');
  assert.ok(
    readdirSync(dir).some((f) => f.startsWith('wait-')),
    'it shows as waiting',
  );
  setPressure(level, 'ok\n\n');
  assert.equal(await a.done, 0);
  assert.ok(existsSync(join(root, 'ease-up')));
});

test('a level file over 60 s old counts as ok: a stopped server never holds a job', async () => {
  const { env } = folder(3);
  const level = join(root, `level-${n++}`);
  setPressure(level, 'tight\n2.0 GB free\n');
  const old = Date.now() / 1000 - 120;
  utimesSync(level, old, old);
  const a = job({ ...env, CITADEL_MEMORY_LEVEL: level }, 'Peek #11', touch(join(root, 'ease-stale')));
  assert.equal(await a.done, 0);
  assert.doesNotMatch(a.err(), /memory/);
});

// Only heavy work waits (#1629): each job is judged light or heavy by its own past runs before it takes a place in line.
const past = (who: string, what: string, run: number, cpu?: number) => `2026-11-20T10:00:00-0800\t${who}\t${what}\tnone\t0\t${run}\t0\t5${cpu === undefined ? '' : `\t${cpu}`}\n`;
// One slot, held by a job until its go file appears; returns the go file and the holder.
async function holdSlot(env: NodeJS.ProcessEnv) {
  const up = join(root, `hold-up-${n}`),
    go = join(root, `hold-go-${n++}`);
  const holder = job(env, 'Holder #1 (cara)', `${touch(up)}; ${waitFor(go)}`);
  await until('the holder in its slot', () => existsSync(up));
  return { go, holder };
}
const lastLine = (dir: string) => history(dir).at(-1)!;
const seed = (dir: string, text: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'history'), text);
};
const judged = (env: NodeJS.ProcessEnv) => ({ ...env, CITADEL_HEAVY_JUDGE: undefined });

test('a job whose past runs were short runs at once while the slot is held, and its line says light', async () => {
  const { dir, env } = folder(1);
  // Its key skips wrappers: these past runs are the same job as `sh -c echo quick`.
  seed(dir, past('Tiny #2 (cara)', 'timeout -k 30 600 sh -c echo quick', 1, 1) + past('Tiny #3 (cara)', 'mise exec node@24 -- sh -c echo quick', 2, 1));
  const { go, holder } = await holdSlot(env);
  try {
    const r = spawnSync(heavy, ['sh', '-c', 'echo quick'], { env: { ...judged(env), CITADEL_HEAVY_WHO: 'Tiny #6 (cara)' }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'quick\n');
    assert.match(r.stderr, /placed on perigee, at once, without a heavy slot: its last 2 run\(s\) took 1 s/);
    assert.deepEqual([...lastLine(dir).slice(1, 5), lastLine(dir)[9]], ['Tiny #6 (cara)', 'sh -c echo quick', 'here', '0', 'light']);
    assert.equal(lastLine(dir).length, 10, 'with its CPU seconds and what it waited on');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
});

test('a Claude-bound job never takes a slot, whatever its past runs say or the caller guesses', async () => {
  const { dir, env } = folder(1);
  const bin = join(root, `bin-${n++}`);
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "eval $*"\n', { mode: 0o755 });
  seed(dir, past('Citadel #1 (cara)', `${bin}/claude -p hi`, 3000, 2900).repeat(3));
  const { go, holder } = await holdSlot(env);
  try {
    const r = spawnSync(heavy, ['--heavy', join(bin, 'claude'), '-p', 'hi'], { env: { ...judged(env), CITADEL_HEAVY_WHO: 'Citadel #2 (cara)' }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'eval -p hi\n');
    assert.match(r.stderr, /without a heavy slot: it runs Claude turns/);
    assert.deepEqual([lastLine(dir)[3], lastLine(dir)[9]], ['here', 'light']);
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
});

test('a long CPU-bound job still queues behind the held slot, with no guess of its own', async () => {
  const { dir, env } = folder(1);
  const what = 'npm test';
  // Another minion of the scheme ran it long on busy cores; short runs of one file are another job, not its median.
  seed(dir, past('Citadel #1 (cara)', 'env CI=1 npm test', 600, 2400).repeat(3) + past('Citadel #3 (cara)', 'npm test test/a.test.ts', 2, 2).repeat(5));
  const { go, holder } = await holdSlot(env);
  const up = join(root, `long-up-${n++}`);
  const c = job({ ...judged(env), CITADEL_HEAVY_WHAT: what }, 'Citadel #2 (cara)', touch(up));
  try {
    await until('the long job to wait for the slot', () => /waiting for one/.test(c.err()));
    assert.ok(!existsSync(up), 'it waits');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
  assert.equal(await c.done, 0);
  assert.ok(existsSync(up));
});

test('a long job busy under 75 % of its run runs at once; a long one from before the CPU column queues', async () => {
  const { dir, env } = folder(1);
  // 60 % busy is not "the vast majority" of its run (CITADEL_HEAVY_MIN_CPU, 75).
  seed(dir, past('Idle #1 (cara)', 'sh -c echo idle', 900, 540).repeat(2) + past('Old #1 (cara)', 'sh -c echo old', 900).repeat(2));
  const { go, holder } = await holdSlot(env);
  const up = join(root, `old-up-${n++}`);
  const old = job({ ...judged(env), CITADEL_HEAVY_WHAT: 'sh -c echo old' }, 'Old #2 (cara)', `echo old; ${touch(up)}`);
  try {
    const r = spawnSync(heavy, ['sh', '-c', 'echo idle'], { env: { ...judged(env), CITADEL_HEAVY_WHO: 'Idle #2 (cara)' }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /without a heavy slot: its last 2 run\(s\) took 900 s \(median\), CPU busy 60% of it/);
    await until('the old job to wait for the slot', () => /waiting for one/.test(old.err()));
    assert.ok(!existsSync(up), 'it waits');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
  assert.equal(await old.done, 0);
});

// HE4 (#1863): runs that failed at once pulled the median of a long job under the limit, so it ran without a slot.
test('runs that failed at once do not make a long job light', async () => {
  const { dir, env } = folder(1);
  const failed = past('Fails #1 (cara)', 'npm test', 3, 2).replace('\t0\t5', '\t1\t5');
  seed(dir, past('Fails #1 (cara)', 'npm test', 600, 2400).repeat(2) + failed.repeat(5));
  const { go, holder } = await holdSlot(env);
  const up = join(root, `fails-up-${n++}`);
  const c = job({ ...judged(env), CITADEL_HEAVY_WHAT: 'npm test' }, 'Fails #2 (cara)', touch(up));
  try {
    await until('the long job to wait for the slot', () => /waiting for one/.test(c.err()));
    assert.ok(!existsSync(up), 'it waits');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
  assert.equal(await c.done, 0);
});

// HE6 (#1863): Citadel reads the slot and wait files a line at a time.
test('a command of several lines is one line in its waiter file', async () => {
  const { dir, env } = folder(1);
  const { go, holder } = await holdSlot(env);
  const two = job({ ...env, CITADEL_HEAVY_WHAT: 'cd a\nnpm\ttest' }, 'Lines #1 (cara)', 'true');
  try {
    const waiters = () =>
      readdirSync(dir)
        .filter((f) => /^wait-\d+-\d+$/.test(f))
        .map((f) => readFileSync(join(dir, f), 'utf8').split('\n'));
    await until('its waiter file', () => waiters().some((l) => l[0] === 'Lines #1 (cara)'));
    assert.equal(waiters().find((l) => l[0] === 'Lines #1 (cara)')![1], 'cd a npm test');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
  assert.equal(await two.done, 0);
});

test('a job with no past runs runs at once and never asks for CI, unless the caller guesses --heavy', async () => {
  const { dir, env } = folder(1);
  // A fake citadel-node: the CI path's first step (heavy-ci.ts --repo) leaves a mark, then says "no CI here".
  const bin = join(root, `bin-${n++}`),
    asked = join(root, `ci-asked-${n}`);
  mkdirSync(bin);
  writeFileSync(join(bin, 'citadel-node'), `#!/bin/sh\ntouch '${asked}'\nexit 1\n`, { mode: 0o755 });
  const fresh = { ...judged(env), CITADEL_HEAVY_HERE: undefined, PATH: `${bin}:${process.env.PATH}` };
  const { go, holder } = await holdSlot(env);
  const up = join(root, `guess-up-${n++}`);
  let guessed: Job | undefined;
  try {
    const r = spawnSync(heavy, ['sh', '-c', 'echo new'], { env: { ...fresh, CITADEL_HEAVY_WHO: 'New #1 (cara)' }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /without a heavy slot: no past runs of it/);
    assert.ok(!existsSync(asked), 'a light job never goes to CI');
    guessed = job(fresh, 'New #2 (cara)', touch(up), ['--heavy']);
    await until('the guessed-heavy job to wait for the slot', () => /waiting for one/.test(guessed!.err()));
    assert.ok(existsSync(asked), 'a heavy job asks for CI first');
    assert.ok(!existsSync(up), 'it waits');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
  assert.equal(await guessed!.done, 0);
  assert.ok(existsSync(up));
  assert.equal(history(dir).filter((l) => l[1] === 'New #1 (cara)')[0][9], 'light');
});

test("the history line's last column is the command's CPU seconds, its children's included", () => {
  const { dir, env } = folder(2);
  // A fixed amount of work (about 3 CPU s here), not a fixed time: a light job runs at nice 19, so on a busy box a
  // time-bound loop got under 1 CPU s. Its CPU is all in sh, the command's own process.
  const r = spawnSync(heavy, ['sh', '-c', 'i=0; while [ $i -lt 2000000 ]; do i=$((i+1)); done'], { env, timeout: 120_000 });
  assert.equal(r.status, 0);
  const cpu = Number(lastLine(dir)[8]);
  assert.ok(cpu >= 1 && cpu <= Number(lastLine(dir)[5]) * 16, `${cpu} CPU s`);
});

test("what the command prints is teed into its slot's .out file while it runs, and the file goes with the run (#1681)", async () => {
  const { dir, env } = folder(2);
  const go = join(root, 'go-tee');
  const j = spawn(heavy, ['sh', '-c', `echo out-line; echo err-line >&2; ${waitFor(go)}`], { env: { ...env, CITADEL_HEAVY_WHO: 'Citadel #1 (cara)' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '',
    err = '';
  j.stdout!.on('data', (b) => (out += b));
  j.stderr!.on('data', (b) => (err += b));
  const closed = new Promise((r) => j.on('close', r));
  await until('the output is teed', () => existsSync(join(dir, 'slot-0.out')) && /out-line/.test(readFileSync(join(dir, 'slot-0.out'), 'utf8')) && /err-line/.test(readFileSync(join(dir, 'slot-0.out'), 'utf8')));
  writeFileSync(go, '');
  await closed;
  assert.match(out, /^out-line$/m);
  assert.match(err, /err-line/);
  assert.equal(existsSync(join(dir, 'slot-0.out')), false);
});

// #1928: a plain job's command, and a child of it, run on at most CITADEL_HEAVY_CPUS CPUs.
const seen = 'grep Cpus_allowed_list /proc/self/status | cut -f2';
const count = (list: string) =>
  list
    .trim()
    .split(',')
    .reduce((n, r) => {
      const [a, b = a] = r.split('-').map(Number);
      return n + b - a + 1;
    }, 0);
const allowedHere = count(readFileSync('/proc/self/status', 'utf8').match(/Cpus_allowed_list:\s*(\S+)/)![1]);
function cpusSeen(extra: NodeJS.ProcessEnv = {}, flags: string[] = [], script = `${seen}; sh -c '${seen}'`) {
  const { env } = folder();
  const r = spawnSync(heavy, [...flags, 'sh', '-c', script], { env: { ...env, ...extra }, encoding: 'utf8' });
  const [own, child] = r.stdout.trim().split('\n');
  return { own: count(own), child: count(child), own_list: own, stderr: r.stderr };
}
const two = { CITADEL_HEAVY_CPUS: '2' };

test('a plain job and a child of it run on only the CPUs the limit allows, and say so', { skip: allowedHere < 3 && 'needs 3 CPUs' }, () => {
  const r = cpusSeen(two);
  assert.deepEqual([r.own, r.child], [2, 2]);
  assert.match(r.stderr, /runs on CPUs \d+,\d+ only/);
});

test('the limit defaults to 4 CPUs, and a box with that many or fewer is left alone', () => {
  const r = cpusSeen({ CITADEL_HEAVY_CPUS: undefined });
  assert.deepEqual([r.own, r.child], [Math.min(4, allowedHere), Math.min(4, allowedHere)]);
  assert.equal(cpusSeen({ CITADEL_HEAVY_CPUS: '64' }).own, allowedHere);
});

test('a priority job, CI, the knob at 0 and a missing or refusing taskset see every CPU', () => {
  assert.equal(cpusSeen({ ...two, CITADEL_HEAVY_PRIORITY: '1' }).own, allowedHere, 'priority');
  assert.equal(cpusSeen({ ...two, GITHUB_ACTIONS: 'true' }).own, allowedHere, 'GITHUB_ACTIONS');
  assert.equal(cpusSeen({ ...two, RUNNER_TEMP: '/tmp' }).own, allowedHere, 'RUNNER_TEMP');
  assert.equal(cpusSeen({ CITADEL_HEAVY_CPUS: '0' }).own, allowedHere, 'knob 0');
  const none = cpusSeen({ ...two, CITADEL_HEAVY_TASKSET: 'no-such-taskset' });
  assert.equal(none.own, allowedHere);
  assert.match(none.stderr, /no taskset/);
  const refuse = join(root, 'refusing-taskset');
  writeFileSync(refuse, '#!/bin/sh\n[ "$1" = -pc ] && exec taskset "$@"\nexit 1\n', { mode: 0o755 });
  const refused = cpusSeen({ ...two, CITADEL_HEAVY_TASKSET: refuse });
  assert.equal(refused.own, allowedHere);
  assert.match(refused.stderr, /refused CPUs/);
});

test("a nested call keeps the outer job's set and pins nothing again", { skip: allowedHere < 3 && 'needs 3 CPUs' }, () => {
  const r = cpusSeen(two, [], `${heavy} sh -c '${seen}'; ${seen}`);
  assert.deepEqual([r.own, r.child], [2, 2]);
});

test('a light job (a Claude-bound one here) is not pinned', () => {
  const { env } = folder();
  const r = spawnSync(heavy, ['sh', '-c', seen], { env: { ...env, ...two, CITADEL_HEAVY_JUDGE: '', CITADEL_HEAVY_WHAT: 'claude -p hi' }, encoding: 'utf8' });
  assert.equal(count(r.stdout), allowedHere);
});

// mawk (the awk in Josh's container) read `>` in the judge's printf as a redirect, so the judge printed nothing and every job queued;
// gawk takes it, so CI stayed green. The same long job under mawk: judged light, not left waiting.
const mawk = ['/usr/bin/mawk', '/bin/mawk'].find(existsSync);
test('the judge works under mawk: a long job busy under 75 % is still judged light', { skip: !mawk && 'mawk is not installed' }, async () => {
  const { dir, env } = folder(1);
  seed(dir, past('Idle #1 (cara)', 'sh -c echo idle', 900, 540).repeat(2));
  const bin = join(root, `mawk-bin-${n++}`);
  mkdirSync(bin);
  symlinkSync(mawk!, join(bin, 'awk'));
  const { go, holder } = await holdSlot(env);
  try {
    const r = spawnSync(heavy, ['sh', '-c', 'echo idle'], { env: { ...judged(env), PATH: `${bin}:${process.env.PATH}`, CITADEL_HEAVY_WHO: 'Idle #2 (cara)' }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /without a heavy slot: its last 2 run\(s\) took 900 s \(median\), CPU busy 60% of it/);
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
});

// --help prints usage and starts nothing (#1960): no job, no slot, no history line.
test('--help and -h print usage, exit 0 and start no job', () => {
  for (const args of [['--help'], ['-h'], ['--here', '--help'], ['--heavy', '-h'], ['--long', '--help']]) {
    const { dir, env } = folder(1);
    const ran = join(root, `help-ran-${n++}`);
    // CI on, with a stand-in citadel-node, so a --long that reached heavy-ci.ts would show.
    const bin = join(root, `help-bin-${n++}`);
    mkdirSync(bin);
    writeFileSync(join(bin, 'citadel-node'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    const onCi = { ...env, CITADEL_HEAVY_HERE: undefined, PATH: `${bin}:${process.env.PATH}` };
    const r = spawnSync(heavy, [...args, 'touch', ran], { env: onCi, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, `${args}: ${r.stderr}`);
    for (const opt of ['--here', '--heavy', '--long']) assert.ok(r.stdout.includes(opt), `${args}: usage names ${opt}`);
    assert.ok(!existsSync(ran), `${args}: ran nothing`);
    assert.ok(!existsSync(join(dir, 'history')), `${args}: no history line`);
    assert.ok(!existsSync(dir) || readdirSync(dir).length === 0, `${args}: no slot taken`);
  }
  // A nested call reads help before it execs its arguments.
  const { env } = folder(1);
  const r = spawnSync(heavy, ['--help'], { env: { ...env, CITADEL_HEAVY_HELD: '1' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /usage: citadel-heavy/);
});

test('an unknown option before the command is refused with the usage', () => {
  const { dir, env } = folder(1);
  const r = spawnSync(heavy, ['--hlep', 'x'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown option --hlep/);
  assert.match(r.stderr, /usage: citadel-heavy/);
  assert.ok(!existsSync(join(dir, 'history')));
});

test('an option after --long is refused, not queued as the command', () => {
  const { env } = folder(1);
  const bin = join(root, `long-bin-${n++}`);
  mkdirSync(bin);
  const ran = join(bin, 'ran');
  writeFileSync(join(bin, 'citadel-node'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
  const onCi = { ...env, CITADEL_HEAVY_HERE: undefined, PATH: `${bin}:${process.env.PATH}` };
  const r = spawnSync(heavy, ['--long', '--here', 'make'], { env: onCi, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--long takes the command next, not --here/);
  assert.ok(!existsSync(ran), 'nothing was queued');
});

test('--help after the command belongs to the command', () => {
  const { env } = folder(1);
  const r = spawnSync(heavy, ['sh', '-c', 'echo "$1"', 'x', '--help'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '--help');
});

// H2 (#2107): a job with files to bring back, or in a scheme with no CI, goes to a machine with the Builds role first
// (tools/heavy-builds.ts), perigee's line last. A stand-in citadel-node plays heavy-ci.ts and heavy-builds.ts: `room`
// says a machine has room, `ci` that the scheme has CI.
function elsewhere(env: NodeJS.ProcessEnv) {
  const bin = join(root, `bin-${n++}`);
  const log = join(root, `builds-asked-${n}`),
    room = join(root, `builds-room-${n}`),
    ci = join(root, `ci-on-${n}`),
    ciRan = join(root, `ci-ran-${n}`),
    ciBack = join(root, `ci-back-${n}`),
    ciOrder = join(root, `ci-order-${n}`),
    ciHold = join(root, `ci-hold-${n}`);
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'citadel-node'),
    `#!/bin/sh
case "$1" in
  *heavy-ci.ts) [ -e '${ci}' ] || exit 1; [ "$2" = --repo ] && { echo o/r; exit 0; }; touch '${ciRan}'; echo "$CITADEL_HEAVY_WHO" >>'${ciOrder}'; i=0; while [ -e '${ciHold}' ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i + 1)); done; [ -e '${ciBack}' ] && { echo none >"$CITADEL_HEAVY_FALLBACK_FILE"; exit 120; }; exit 0 ;;
  *heavy-builds.ts) shift; echo "$*" >>'${log}'
    case " $* " in *" --place-only "*) [ -e '${room}' ]; exit $? ;; esac
    if [ -e '${room}' ]; then printf "Josh's PC" >"$CITADEL_HEAVY_ON_FILE"; echo 3 >"$CITADEL_HEAVY_RAN_FILE"; echo remote-out; exit 7; fi
    echo none >"$CITADEL_HEAVY_FALLBACK_FILE"; exit 120 ;;
esac
exec node "$@"
`,
    { mode: 0o755 },
  );
  const asked = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  const ciRuns = () => (existsSync(ciOrder) ? readFileSync(ciOrder, 'utf8').trim().split('\n') : []);
  return { env: { ...env, CITADEL_HEAVY_HERE: undefined, COORDINATOR_API: 'http://citadel.invalid', CITADEL_HEAVY_REPLACE_S: '0', PATH: `${bin}:${process.env.PATH}` }, asked, room, ci, ciRan, ciBack, ciRuns, ciHold };
}

test("with a machine's Builds role free it runs there: its output and status come back, and the history says on:<machine>", () => {
  const { dir, env } = folder(1);
  const e = elsewhere(env);
  writeFileSync(e.room, '');
  const here = join(root, `ran-here-${n++}`);
  const r = spawnSync(heavy, ['--back', 'target/release/app', 'sh', '-c', touch(here)], { env: { ...e.env, CITADEL_HEAVY_WHO: 'Peek #1 (cara)' }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 7, r.stderr);
  assert.match(r.stdout, /remote-out/);
  assert.ok(!existsSync(here), 'nothing ran on perigee');
  assert.deepEqual(e.asked(), [`--back target/release/app -- sh -c ${touch(here)}`]);
  assert.equal(lastLine(dir)[3], "on:Josh's PC");
  assert.equal(lastLine(dir)[6], '7');
  // #2109: CPU seconds are unmeasured there, and it waited on nothing.
  assert.deepEqual(lastLine(dir).slice(8), ['-', 'none']);
});

test("with no machine free it runs here in perigee's line; --here never asks", () => {
  const { dir, env } = folder(1);
  const e = elsewhere(env);
  const here = join(root, `ran-here-${n++}`);
  const r = spawnSync(heavy, ['sh', '-c', touch(here)], { env: e.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(here));
  assert.equal(e.asked().length, 1);
  assert.doesNotMatch(lastLine(dir)[3], /^on:/);
  assert.equal(spawnSync(heavy, ['--here', 'true'], { env: e.env, timeout: 30_000 }).status, 0);
  assert.equal(e.asked().length, 1, '--here asked nobody');
});

test('a log-only job in a scheme with CI goes to CI as before; one with --back goes to the Builds role', () => {
  const { env } = folder(1);
  const e = elsewhere(env);
  writeFileSync(e.ci, '');
  writeFileSync(e.room, '');
  assert.equal(spawnSync(heavy, ['true'], { env: e.env, timeout: 30_000 }).status, 0);
  assert.ok(existsSync(e.ciRan), 'CI ran it');
  assert.equal(e.asked().length, 0);
  assert.equal(spawnSync(heavy, ['--back', 'out.apk', 'true'], { env: e.env, timeout: 30_000 }).status, 7);
  assert.equal(e.asked().length, 1);
});

test("a log-only job CI gives back (no runner took it) goes to the Builds role before perigee's line", () => {
  const { dir, env } = folder(1);
  const e = elsewhere(env);
  writeFileSync(e.ci, '');
  writeFileSync(e.ciBack, '');
  writeFileSync(e.room, '');
  const here = join(root, `ran-here-${n++}`);
  assert.equal(spawnSync(heavy, ['sh', '-c', touch(here)], { env: e.env, timeout: 30_000 }).status, 7);
  assert.ok(existsSync(e.ciRan), 'CI was asked first');
  assert.equal(e.asked().length, 1);
  assert.ok(!existsSync(here), 'nothing ran on perigee');
  assert.equal(lastLine(dir)[3], "on:Josh's PC");
});

test("waiting in perigee's line with the slot busy and no machine free, it asks again and leaves the line once one has room", async () => {
  const { dir, env } = folder(1);
  const e = elsewhere(env);
  const { go, holder } = await holdSlot(env);
  const here = join(root, `ran-here-${n++}`);
  let waiter: Job | undefined;
  try {
    waiter = job(e.env, 'Peek #2 (cara)', touch(here));
    await until('it to wait in the line', () => /waiting for one/.test(waiter!.err()));
    await until('it to ask the Builds role again', () => e.asked().some((a) => a.startsWith('--place-only')));
    // timing-ok: the wait itself is what the history line below measures, in whole seconds.
    await new Promise((done) => setTimeout(done, 2100));
    writeFileSync(e.room, '');
    assert.equal(await waiter.done, 7, waiter.err());
    assert.match(waiter.err(), /leaves perigee's line/);
    // #2109: the wait in perigee's line counts on the machine's history line, with what it was for.
    assert.ok(Number(lastLine(dir)[4]) >= 2, `waited ${lastLine(dir)[4]} s`);
    assert.notEqual(lastLine(dir)[9], 'none');
    assert.ok(!existsSync(here), 'nothing ran on perigee');
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
});

// #2236: a ship script (tools/land.sh) works on the minion's own worktree (its branch, the build branches, the scheme's
// main), so it runs there whatever its past runs say. Peek's `citadel-job tools/land.sh --into build/2` was judged heavy
// by its earlier runs and went to the CI desktop, where it ran on a detached snapshot checkout with no build/2 and failed.
function shipScript() {
  const repo = join(root, `worktree-${n++}`);
  mkdirSync(join(repo, 'tools'), { recursive: true });
  writeFileSync(join(repo, 'tools', 'land.sh'), '#!/bin/sh\necho "landed from $(pwd)"\n', { mode: 0o755 });
  return repo;
}
// Long, busy past runs: any other command with these would be heavy.
const heavyLands = (who: string) => past(who, 'tools/land.sh --into build/2', 333, 338).repeat(3);

test('a land.sh judged heavy by its past runs still runs in its own worktree: never on CI or another machine', () => {
  const { dir, env } = folder(1);
  const e = elsewhere(env);
  writeFileSync(e.ci, '');
  writeFileSync(e.room, '');
  seed(dir, heavyLands('Peek Auras #938 (cara)'));
  const repo = shipScript();
  const r = spawnSync(heavy, ['tools/land.sh', '--into', 'build/2'], { cwd: repo, env: { ...judged(e.env), CITADEL_HEAVY_WHO: 'Peek Auras #938 (cara)' }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `landed from ${repo}\n`);
  assert.ok(!existsSync(e.ciRan), 'it never went to CI');
  assert.deepEqual(e.asked(), [], 'nor to a machine with the Builds role');
  assert.deepEqual([lastLine(dir)[3], lastLine(dir)[9]], ['here', 'light']);
  // With the judgment switched off too, and as sh's script; --long, CI alone, is refused before anything is pushed.
  const off = spawnSync(heavy, ['sh', 'tools/land.sh'], { cwd: repo, env: e.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(off.stdout, `landed from ${repo}\n`, off.stderr);
  for (const wrapped of [
    ['env', 'A=1', 'tools/land.sh'],
    ['timeout', '-k', '30', '600', 'tools/land.sh'],
    ['bash', '-x', 'tools/land.sh'],
  ]) {
    const w = spawnSync(heavy, wrapped, { cwd: repo, env: e.env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(w.stdout, `landed from ${repo}\n`, `${wrapped.join(' ')}: ${w.stderr}`);
  }
  const long = spawnSync(heavy, ['--long', 'tools/land.sh'], { cwd: repo, env: e.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(long.status, 2, long.stderr);
  assert.match(long.stderr, /run it without --long/);
  assert.ok(!existsSync(e.ciRan), 'none of them went to CI');
});

test('a job that only names land.sh in its arguments is judged as any other', () => {
  const { dir, env } = folder(1);
  const e = elsewhere(env);
  writeFileSync(e.ci, '');
  seed(dir, past('Peek Auras #938 (cara)', 'tar -cf out.tar tools/land.sh', 333, 338).repeat(3));
  const r = spawnSync(heavy, ['tar', '-cf', 'out.tar', 'tools/land.sh'], { cwd: shipScript(), env: { ...judged(e.env), CITADEL_HEAVY_WHO: 'Peek Auras #938 (cara)' }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(e.ciRan), 'heavy by its past runs, so CI ran it');
});

test('a land.sh takes no heavy slot, whatever its past runs say or the caller guesses: its own check takes one if it needs it', async () => {
  const { dir, env } = folder(1);
  seed(dir, heavyLands('Peek Auras #938 (cara)'));
  const repo = shipScript();
  const { go, holder } = await holdSlot(env);
  try {
    const r = spawnSync(heavy, ['--heavy', 'tools/land.sh', '--into', 'build/2'], { cwd: repo, env: { ...judged(env), CITADEL_HEAVY_WHO: 'Peek Auras #938 (cara)' }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `landed from ${repo}\n`);
    assert.match(r.stderr, /without a heavy slot: it ships/);
    assert.deepEqual([lastLine(dir)[3], lastLine(dir)[9]], ['here', 'light']);
  } finally {
    writeFileSync(go, '');
  }
  assert.equal(await holder.done, 0);
});

// Plot 13 S5: with the sched-perigee switch on (its file in the lock folder, fresh), a minion's plain job asks the server
// for a booking on perigee (tools/heavy-book.ts), and keeps its file locks when the server is down.
type Call = { do: string; key?: string; who?: string; status?: number };
async function bookServer(answer: (c: Call, asks: number) => object) {
  const { createServer } = await import('node:http');
  const calls: Call[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (b) => (body += b));
    req.on('end', () => {
      const c = JSON.parse(body) as Call;
      calls.push(c);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer(c, calls.filter((x) => x.do === 'ask').length)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const stop = () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return { calls, port, stop };
}
function booking(port: number, on = true) {
  const f = folder(1);
  mkdirSync(f.dir, { recursive: true });
  if (on) writeFileSync(join(f.dir, 'sched-perigee'), 'on\n');
  const env = { ...f.env, COORDINATOR_API: `http://127.0.0.1:${port}`, COORDINATOR_TOKEN: 'tok', COORDINATOR_TICKET: '7', CITADEL_HEAVY_NO_ELSEWHERE: '1', CITADEL_HEAVY_BOOK_POLL: '0.1', CITADEL_HEAVY_RENEW_S: '0.2' };
  return { ...f, env };
}
const historyOf = (dir: string) =>
  readFileSync(join(dir, 'history'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => l.split('\t'));

test('switched on, a job waits for its booking on the server, says why, runs in a slot of its own, renews, and ends it', async () => {
  const s = await bookServer((c, asks) => (c.do !== 'ask' ? { ok: true } : asks < 4 ? { state: 'waiting', key: 'heavy-abc', why: 'no room on perigee: 9 of 9 threads in use' } : { state: 'placed', key: 'heavy-abc' }));
  const { dir, env } = booking(s.port);
  try {
    const go = join(root, 'book-go');
    const a = job(env, 'Citadel #9 (cara)', `${touch(join(root, 'book-up'))}; ${waitFor(go)}`);
    await until('it to say why it waits', () => /waiting for room on perigee: no room on perigee: 9 of 9 threads in use/.test(a.err()));
    assert.ok(!existsSync(join(root, 'book-up')), 'it waits for the booking');
    const wait = readdirSync(dir).find((f) => /^wait-\d+-\d+$/.test(f));
    assert.ok(wait, 'a wait file says it waits');
    assert.equal(readFileSync(join(dir, wait!), 'utf8').split('\n')[3], 'sched');
    await until('it to run once booked', () => existsSync(join(root, 'book-up')));
    assert.match(readFileSync(join(dir, 'slot-64.who'), 'utf8').trim(), /^Citadel #9 \(cara\): sh -c .* \(since \d\d:\d\d, pid \d+\)$/);
    await until('a renewal', () => s.calls.some((c) => c.do === 'renew' && c.key === 'heavy-abc'));
    writeFileSync(go, '');
    assert.equal(await a.done, 0);
    assert.deepEqual(
      s.calls.filter((c) => c.do === 'end'),
      [{ do: 'end', key: 'heavy-abc', status: 0 }],
    );
    const [line] = historyOf(dir);
    assert.equal(line!.length, 11);
    assert.deepEqual([line![3], line![6], line![9], line![10]], ['here', '0', 'sched', 'k:heavy-abc']);
    assert.ok(Number(line![4]) >= 0);
    assert.deepEqual(
      s.calls.filter((c) => c.do === 'ask').map((c) => c.key),
      [undefined, 'heavy-abc', 'heavy-abc', 'heavy-abc'],
      'it asks again with its key',
    );
    const n = s.calls.length;
    // Three renewal periods with none: the renewer went with the job.
    await holds('no renewal after the job ended', () => s.calls.length === n, { ms: 600 });
  } finally {
    await s.stop();
  }
});

test('the server stopped mid-job: the job runs to its end and writes history; the next waits for a file slot as before', async () => {
  const s = await bookServer((c) => (c.do === 'ask' ? { state: 'placed', key: 'heavy-mid' } : { ok: true }));
  const { dir, env } = booking(s.port);
  const go = join(root, 'mid-go');
  const a = job(env, 'Citadel #10 (cara)', `${touch(join(root, 'mid-up'))}; ${waitFor(go)}; exit 3`);
  await until('it to run once booked', () => existsSync(join(root, 'mid-up')));
  await s.stop();
  writeFileSync(go, '');
  assert.equal(await a.done, 3, "its command's status");
  // The next job: the switch file is still fresh, but nothing answers.
  const b = spawnSync(heavy, ['true'], { env: { ...env, CITADEL_HEAVY_WHO: 'Citadel #11 (cara)' }, encoding: 'utf8', timeout: 20_000 });
  assert.equal(b.status, 0);
  assert.match(b.stderr, /Citadel didn't answer for a booking on perigee, so this waits for a heavy slot here as before/);
  const lines = historyOf(dir);
  assert.deepEqual(
    lines.map((l) => [l[1], l[6], l[10]]),
    [
      ['Citadel #10 (cara)', '3', 'k:heavy-mid'],
      ['Citadel #11 (cara)', '0', undefined],
    ],
  );
  assert.ok(!readdirSync(dir).some((f) => /^slot-64\.who$/.test(f)), 'its slot file went with it');
});

test("switched on, a job in the file line counts a booked job's slot as taken, and a lost booking says so once and runs on", async () => {
  const s = await bookServer((c) => (c.do === 'ask' ? { state: 'placed', key: 'heavy-held' } : c.do === 'renew' ? { ok: false } : { ok: true }));
  const { dir, env } = booking(s.port);
  try {
    const go = join(root, 'held-go');
    const bUp = join(root, 'held-b-up');
    const a = job(env, 'Citadel #12 (cara)', `${touch(join(root, 'held-up'))}; ${waitFor(go)}`);
    await until('the booked job to run', () => existsSync(join(root, 'held-up')));
    // A ship's check or the CI fallback runner: no minion's token, so the file line, with its one slot.
    const b = job({ ...env, COORDINATOR_TOKEN: undefined }, 'CI fallback', touch(bUp));
    const waitOf = () => readdirSync(dir).find((f) => /^wait-\d+-\d+$/.test(f));
    await until('the file-line job to wait for a slot', () => {
      const w = waitOf();
      return !!w && readFileSync(join(dir, w), 'utf8').split('\n')[3] === 'slots';
    });
    assert.ok(!existsSync(bUp), 'it waits while the booked job holds its slot');
    await until('the lost booking said', () => /Citadel lost this job's booking on perigee; it runs on/.test(a.err()));
    writeFileSync(go, '');
    assert.equal(await a.done, 0);
    assert.equal(await b.done, 0);
    assert.ok(existsSync(bUp), 'it ran once the booked job ended');
    assert.equal(a.err().match(/lost this job's booking/g)?.length, 1, 'said once');
  } finally {
    await s.stop();
  }
});

test('switched on, a job no slot has moved for in its whole wait gives up with 75 and ends its booking, never jumping to the file line', async () => {
  const s = await bookServer((c) => (c.do === 'ask' ? { state: 'waiting', key: 'heavy-late', why: 'room on perigee: needs 4 threads, 0 free' } : { ok: true }));
  try {
    const { dir, env } = booking(s.port);
    const a = job({ ...env, CITADEL_HEAVY_MAX_WAIT: '1' }, 'Citadel #9 (cara)', touch(join(root, 'late-ran')));
    assert.equal(await a.done, 75, a.err());
    assert.match(a.err(), /gave up: no heavy slot has changed hands/);
    assert.ok(!existsSync(join(root, 'late-ran')), 'nothing ran');
    assert.deepEqual(
      s.calls.filter((c) => c.do === 'end'),
      [{ do: 'end', key: 'heavy-late', status: 75 }],
    );
    assert.ok(!existsSync(join(dir, 'history')) || !readFileSync(join(dir, 'history'), 'utf8').includes('late-ran'));
  } finally {
    await s.stop();
  }
});

test("a stale switch file, a priority job or no minion's token never asks the server", async () => {
  const s = await bookServer(() => ({ state: 'placed', key: 'heavy-no' }));
  try {
    const stale = booking(s.port);
    utimesSync(join(stale.dir, 'sched-perigee'), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
    assert.equal(spawnSync(heavy, ['true'], { env: stale.env, timeout: 20_000 }).status, 0);
    const first = booking(s.port);
    assert.equal(spawnSync(heavy, ['true'], { env: { ...first.env, CITADEL_HEAVY_PRIORITY: '1' }, timeout: 20_000 }).status, 0);
    const none = booking(s.port);
    assert.equal(spawnSync(heavy, ['true'], { env: { ...none.env, COORDINATOR_TOKEN: undefined }, timeout: 20_000 }).status, 0);
    const off = booking(s.port, false);
    assert.equal(spawnSync(heavy, ['true'], { env: off.env, timeout: 20_000 }).status, 0);
    assert.deepEqual(s.calls, []);
    for (const f of [stale, first, none, off]) assert.equal(historyOf(f.dir)[0]!.length, 10, 'a plain history line');
  } finally {
    await s.stop();
  }
});

// Peek #1249 (Dec 4): with about 25 jobs waiting for one repo's CI turn, each polled the turn's lock on its own clock, so
// whoever looked first after it freed went next and some waited over 2 h. They go in the order they came.
test("jobs waiting for a repo's CI turn take it in the order they came, not whoever looks first", async () => {
  const { env } = folder(1);
  const e = elsewhere(env);
  writeFileSync(e.ci, '');
  writeFileSync(e.ciHold, ''); // the first job holds the turn until the test lets go
  const jobs = [job(e.env, 'first', 'true')];
  try {
    await until('the first job holding the CI turn', () => e.ciRuns().length === 1);
    for (let i = 1; i <= 5; i++) {
      const j = job(e.env, `waiter ${i}`, 'true');
      jobs.push(j);
      await until(`waiter ${i} in line`, () => /waits here for its turn/.test(j.err()));
    }
    assert.match(jobs[5].err(), /4 ahead of it in line/);
    rmSync(e.ciHold);
    for (const j of jobs) assert.equal(await j.done, 0, j.err());
    assert.deepEqual(e.ciRuns(), ['first', 'waiter 1', 'waiter 2', 'waiter 3', 'waiter 4', 'waiter 5']);
    assert.deepEqual(readdirSync(join(env.CITADEL_HEAVY_DIR, 'ci-o-r.line')), [], 'no ticket left behind');
  } finally {
    rmSync(e.ciHold, { force: true });
    for (const j of jobs) await j.done;
  }
});

test("a dead waiter's ticket at the head of a repo's CI line goes once it is stale, and the job behind it runs", () => {
  const { dir, env } = folder(1);
  const e = elsewhere(env);
  writeFileSync(e.ci, '');
  const line = join(dir, 'ci-o-r.line');
  mkdirSync(line, { recursive: true });
  const dead = join(line, '1000000000000000.1.1'); // came first, then was killed past its trap
  writeFileSync(dead, 'Peek #1: gone\n');
  const old = new Date(Date.now() - 120_000);
  utimesSync(dead, old, old);
  const r = spawnSync(heavy, ['true'], { env: { ...e.env, CITADEL_HEAVY_WHO: 'next' }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(e.ciRuns(), ['next']);
  assert.deepEqual(readdirSync(line), [], 'the stale ticket and its own are gone');
});
