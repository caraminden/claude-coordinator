import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanFound, jobTools, lacking, schemeTools, setSchemeTools } from '../src/ci-tools.ts';
import { toolsWords } from '../src/ci-load.ts';
import { dayBounds, replay } from '../src/pc-meter.ts';
import { pacificDayStart } from '../src/pacific.ts';
import { machineReasons, noMachine, routeOf } from '../src/runner-fallback.ts';
import { needsOf, place, type PoolJob, type PoolMachine } from '../src/runner-pool.ts';
import { toolsHere } from '../public/tool-install.mjs';
import { job, NOW, pc } from './pool-fixtures.ts';

// A scheme's CI tools (#2576; Cara, 2026-12-01: "We should stop making machines without the capabilities they need",
// and "Pick list on its CI page"). Delve runs 46636173093 and 46636484441 failed with `dotnet: command not found` on
// cara-desktop-box, a bare box, while citadel-test-vm had .NET 8, Godot and a GPU (#2556).
const DELVE = 1;
const DELVE_TOOLS = ['dotnet-8', 'godot-4.7.2-mono', 'gpu'] as const;

test("a scheme's pick saves as catalog ids, in the catalog's order, and anything else is refused", () => {
  const kept = new Map<string, unknown>();
  const store = { getSetting: <T>(k: string) => (kept.get(k) ?? null) as T | null, setSetting: (k: string, v: unknown) => void kept.set(k, v), deleteSetting: (k: string) => void kept.delete(k) };
  assert.deepEqual(schemeTools(store, DELVE), [], 'none picked: none');
  assert.deepEqual(setSchemeTools(store, DELVE, ['gpu', 'dotnet-8']), ['dotnet-8', 'gpu']);
  assert.deepEqual(schemeTools(store, DELVE), ['dotnet-8', 'gpu']);
  assert.throws(() => setSchemeTools(store, DELVE, ['dotnet-8', 'rm -rf']), /tools is a list of/);
  assert.throws(() => setSchemeTools(store, DELVE, 'dotnet-8'), /tools is a list of/);
  assert.deepEqual(schemeTools(store, DELVE), ['dotnet-8', 'gpu'], 'a refused save changes nothing');
  assert.deepEqual(setSchemeTools(store, DELVE, []), []);
  assert.equal(kept.size, 0, 'an empty pick leaves no setting');
});

test("a job needs its scheme's tools on Windows only, and the GPU on a perf job only", () => {
  assert.deepEqual(jobTools(DELVE_TOOLS, 'windows', false), ['dotnet-8', 'godot-4.7.2-mono']);
  assert.deepEqual(jobTools(DELVE_TOOLS, 'windows', true), [...DELVE_TOOLS]);
  assert.deepEqual(jobTools(DELVE_TOOLS, 'linux', true), []);
  assert.deepEqual(needsOf(['self-hosted', 'delve-perf'], 'Delve', false, DELVE_TOOLS).tools, [...DELVE_TOOLS]);
  assert.deepEqual(needsOf(['self-hosted', 'delve-desktop'], 'Delve', false, DELVE_TOOLS).tools, ['dotnet-8', 'godot-4.7.2-mono'], 'a desktop job builds on its VM, so it needs the SDK and engine too');
  assert.deepEqual(needsOf(['self-hosted', 'delve-ci'], 'Delve', false, DELVE_TOOLS).tools, ['dotnet-8', 'godot-4.7.2-mono']);
  assert.equal(needsOf(['self-hosted', 'delve-ci-linux'], 'Delve', false, DELVE_TOOLS).tools, undefined);
  assert.equal(needsOf(['self-hosted', 'delve-ci'], 'Delve').tools, undefined, 'a scheme that picked none needs none');
});

test('a box must have said it has a tool; a PC lacks one only once it said so', () => {
  assert.deepEqual(lacking(null, true, ['dotnet-8']), ['dotnet-8'], 'a bare box that said nothing');
  assert.deepEqual(lacking({ 'dotnet-8': true }, true, ['dotnet-8', 'gpu']), ['gpu']);
  assert.deepEqual(lacking(null, false, ['dotnet-8']), [], 'a PC whose agent is from before the look');
  assert.deepEqual(lacking({ 'dotnet-8': false }, false, ['dotnet-8']), ['dotnet-8']);
  assert.deepEqual(cleanFound({ 'dotnet-8': true, gpu: 'yes', nope: true }), { 'dotnet-8': true });
  assert.equal(cleanFound('dotnet-8'), null);
});

test("Delve's jobs go only where its tools are, and wait naming what's missing where none has them (#2556)", () => {
  const n = (labels: string[]) => needsOf(['self-hosted', ...labels], 'Delve', false, DELVE_TOOLS);
  const all = { 'dotnet-8': true, 'godot-4.7.2-mono': true, gpu: true };
  const testVm = (o: Partial<PoolMachine> = {}) => pc({ id: 12, name: 'citadel-test-vm', vm: true, schemes: [DELVE], tools: all, ...o });
  const box = (o: Partial<PoolMachine> = {}) => pc({ id: 14, name: 'cara-desktop-box', vm: true, schemes: [DELVE], tools: { 'dotnet-8': false, 'godot-4.7.2-mono': false, gpu: false }, ...o });
  const at = (jobs: PoolJob[], machines: PoolMachine[]) => place({ jobs, machines, now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.job.id, p.machine, p.why]);
  const desk = job({ id: 1, scheme: DELVE, needs: n(['delve-desktop']) });
  assert.deepEqual(at([desk], [box(), testVm()]), [[1, 12, null]], 'the bare box is passed over');
  assert.deepEqual(at([desk], [box()]), [[1, null, "it needs .NET 8 SDK, Godot 4.7.2 (.NET) (its scheme's CI tools), and no machine lending its scheme CI has them: cara-desktop-box lacks .NET 8 SDK, Godot 4.7.2 (.NET)"]]);
  assert.deepEqual(at([desk], [box({ tools: null })]), [[1, null, "it needs .NET 8 SDK, Godot 4.7.2 (.NET) (its scheme's CI tools), and no machine lending its scheme CI has them: cara-desktop-box lacks .NET 8 SDK, Godot 4.7.2 (.NET)"]], 'a box that said nothing is bare');
  const perf = job({ id: 2, scheme: DELVE, needs: n(['delve-perf']) });
  assert.deepEqual(at([perf], [box({ tools: { ...all, gpu: false } }), testVm()]), [[2, 12, null]], 'a perf job needs the GPU too');
  assert.deepEqual(at([job({ id: 3, scheme: DELVE, needs: n(['delve-desktop']) })], [box({ tools: { ...all, gpu: false } })]), [[3, 14, null]], 'a desktop job needs no GPU');
  const plain = job({ id: 4, scheme: DELVE, needs: n(['delve-ci']) });
  const desktop = (o: Partial<PoolMachine> = {}) => pc({ id: 7, name: 'cara-desktop', session: false, schemes: [DELVE], ...o });
  assert.deepEqual(at([plain], [desktop()]), [[4, 7, null]], "a PC whose agent hasn't said still takes it");
  assert.deepEqual(at([plain], [desktop({ tools: { 'dotnet-8': false } }), testVm()]), [[4, 12, null]], 'one that said it lacks one does not');
  assert.deepEqual(machineReasons(plain, [desktop({ tools: { 'dotnet-8': false } })]), ['cara-desktop lacks .NET 8 SDK']);
});

test("a job no machine has its tools for waits for one, never falling back to GitHub's runners (#2556)", () => {
  const n = needsOf(['self-hosted', 'delve-ci'], 'Delve', false, DELVE_TOOLS);
  assert.ok(noMachine({ scheme: DELVE, needs: n }, [pc({ id: 14, name: 'cara-desktop-box', vm: true, schemes: [DELVE], tools: null })]));
  assert.deepEqual(routeOf(n, true, null), { route: 'wait', why: "it needs .NET 8 SDK, Godot 4.7.2 (.NET) (its scheme's CI tools), which GitHub's runners and perigee don't have, so it waits for a machine that has them" });
  assert.equal(routeOf(needsOf(['self-hosted', 'delve-ci'], 'Delve'), true, null).route, 'github', 'a scheme that picked none still goes to GitHub when its repo is public');
});

test("a picked MSVC is checked as Peek's Rust link is, and Peek's own words stay (#2390)", () => {
  const rust = needsOf(['self-hosted', 'peek-auras-ci'], 'Peek Auras', true);
  const at = (jobs: PoolJob[], machines: PoolMachine[]) => place({ jobs, machines, now: NOW, lastStart: new Map(), warm: new Map() }).map((p) => [p.job.id, p.machine, p.why]);
  const m = pc({ id: 7, name: 'cara-desktop', session: false, schemes: [5], msvc: false });
  assert.match(String(at([job({ id: 1, scheme: 5, needs: rust })], [m])[0][2]), /^it builds Rust, which links with MSVC/);
  const picked = needsOf(['self-hosted', 'peek-auras-desktop'], 'Peek Auras', false, ['msvc']);
  assert.deepEqual(at([job({ id: 2, scheme: 5, needs: picked })], [pc({ id: 12, name: 'citadel-test-vm', vm: true, schemes: [5], tools: { msvc: true } })]), [[2, 12, null]]);
  assert.match(String(at([job({ id: 2, scheme: 5, needs: picked })], [pc({ id: 12, name: 'citadel-test-vm', vm: true, schemes: [5], tools: { msvc: false } })])[0][2]), /citadel-test-vm lacks C\+\+ Build Tools/);
});

test("the agent finds .NET 8, Godot 4.7.2 by a scheme's GODOT line, and a GPU partition", async () => {
  const ran: string[] = [];
  const run = async ({ command, args }: { command: string; args: string[] }) => {
    ran.push(command);
    if (command === 'dotnet') return { code: 1, output: '' };
    if (command.endsWith('godot.exe')) return { code: 0, output: '4.7.2.stable.mono.official.abc123\n' };
    if (command.endsWith('powershell.exe')) return { code: 0, output: args.join(' ').includes('Display') ? '1\n' : '0\n' };
    return { code: 1, output: '' };
  };
  const files: Record<string, string[]> = { 'C:\\Program Files\\dotnet\\sdk': ['6.0.100', '8.0.428'], 'C:\\citadel-pool': ['gamedevtest.env', 'slot.json'] };
  const list = (d: string) => {
    if (!(d in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return files[d];
  };
  const read = () => '# Delve\r\nGODOT=D:\\Engines\\godot.exe\r\nDOTNET_ROOT=C:\\Program Files\\dotnet\r\n';
  const env = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' };
  const found = await toolsHere(run, env, (p: unknown) => p === 'D:\\Engines\\godot.exe', list, read);
  assert.deepEqual(found, { 'dotnet-8': true, 'godot-4.7.2-mono': true, gpu: true });
  assert.ok(!ran.includes('dotnet'), 'the SDK folder answered, so dotnet never ran');
  // A bare box: no SDK folder, no dotnet, no env file, no GPU.
  const bare = await toolsHere(
    async ({ command }: { command: string }) => ({ code: command.endsWith('powershell.exe') ? 0 : 1, output: '0\n' }),
    env,
    () => false,
    () => {
      throw new Error('ENOENT');
    },
    read,
  );
  assert.deepEqual(bare, { 'dotnet-8': false, 'godot-4.7.2-mono': false, gpu: false });
});

test("a machine's word on each tool keeps until it says otherwise, so a sample that left one out doesn't wipe it (verifier)", () => {
  const row = (tools: unknown) => ({ machine_id: 12, data: JSON.stringify({ os: 'windows', tools }) });
  assert.deepEqual(toolsWords([row({ 'dotnet-8': true, gpu: true }), row({}), row({ gpu: false })]).get(12), { 'dotnet-8': true, gpu: false });
});

test("the nightly replay places a scheme's Windows jobs by the tools each machine reported, as the live pool does (verifier)", () => {
  const [start, end] = dayBounds('2026-11-20');
  const t0 = pacificDayStart('2026-11-20')! + 10 * 3_600_000;
  const vm = (tools: Partial<PoolMachine>['tools']) => ({ id: 12, name: 'citadel-test-vm', priority: null, os: ['windows' as const], session: true, vm: true, schemes: [DELVE], msvc: null, tools, cap: 8, spells: [[start, end] as [number, number]], load: [] });
  const desk = { key: 'r#1', repo: 'o/delve', id: 1, run: 1, scheme: DELVE, name: 'desktop', ship: false, first: false, since: t0, needs: { ...needsOf(['self-hosted', 'delve-desktop'], 'Delve', false, DELVE_TOOLS), size: 4 }, fit: { profile: null, spec: 4 }, pub: true, runMs: 1_800_000, started: t0 };
  assert.equal(replay({ start, end, jobs: [desk], machines: [vm({ 'dotnet-8': true, 'godot-4.7.2-mono': true })] }, null).wait[1], undefined, 'it starts at once on the VM that has them');
  assert.ok((replay({ start, end, jobs: [desk], machines: [vm(null)] }, null).wait[1] ?? 0) > 0, 'a VM that said nothing is bare');
});
