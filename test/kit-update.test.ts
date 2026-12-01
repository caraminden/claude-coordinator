// The test box's kit on a lent PC updates itself (#2584; Cara, 2026-12-01: "I thought we added auto update? what
// happened to that?"). The hourly SYSTEM task (box-host.ps1 -GpuCheck) asks Citadel for the kit's manifest, fetches only
// the files whose SHA-256 differs, swaps them only once every one checked out, and puts back a kit task that is missing.
// Windows' commands are stood in for by PowerShell functions, so these run on Linux's pwsh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { KIT_AGAIN_MS, KIT_TASK, readKit, watchTestBox } from '../public/machine-testbox-agent.mjs';
import { filesVersion } from '../src/ci-runner.ts';
import { Store } from '../src/db.ts';
import { boxAsk, KIT_FILES, kitManifest, testBoxAgentRoutes, type BoxApp } from '../src/routes/test-box.ts';
import { boxView, cleanKit, forgetBox } from '../src/test-box.ts';

const root = join(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'kit-update-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));
const noPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const q = (s: string) => s.replace(/'/g, "''");

/**
 * A kit folder with box-host.ps1 and `have` (name → body), and Citadel stood in for: its manifest lists `serve`'s hashes
 * (or `hashes` when given), and a download writes `serve`'s body. Runs `call` after loading box-host; returns the kit's
 * files, its kit status, and the downloads and registrations it made.
 */
function kit(o: { have: Record<string, string>; serve: Record<string, string>; hashes?: Record<string, string>; conf?: boolean; call: string; tasks?: Record<string, string> }) {
  const k = join(dir, `kit-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(k, 'status'), { recursive: true });
  copyFileSync(join(root, 'tools', 'win-test-box', 'box-host.ps1'), join(k, 'box-host.ps1'));
  for (const [f, b] of Object.entries(o.have)) writeFileSync(join(k, f), b);
  if (o.conf !== false) writeFileSync(join(k, 'kit.json'), JSON.stringify({ url: 'http://citadel.zip:8573', sid: 'S-1-5-21-1-2-3-1001' }));
  const files = o.hashes ?? Object.fromEntries(Object.entries(o.serve).map(([f, b]) => [f, sha(b)]));
  const log = join(k, 'calls.log');
  const r = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        `. '${join(k, 'box-host.ps1')}' -AgentDir '${k}'`,
        `$serve = '${q(JSON.stringify(o.serve))}' | ConvertFrom-Json -AsHashtable`,
        `function Invoke-RestMethod { param($Uri) Add-Content '${log}' "manifest $Uri"; '${q(JSON.stringify({ version: filesVersion(files), files }))}' | ConvertFrom-Json }`,
        `function Invoke-WebRequest { param($Uri, $OutFile) Add-Content '${log}' "get $Uri"; [IO.File]::WriteAllText($OutFile, $serve[($Uri -split '/')[-1]]) }`,
        `function Get-ScheduledTask { param($TaskName) ('${q(JSON.stringify(o.tasks ?? {}))}' | ConvertFrom-Json).PSObject.Properties | ForEach-Object { [pscustomobject]@{ TaskName = $_.Name; Description = $_.Value } } }`,
        'function New-ScheduledTaskPrincipal { param($UserId) "principal $UserId" }',
        'function New-ScheduledTaskAction { param($Execute, $Argument) $Argument }',
        'function New-ScheduledTaskSettingsSet { "settings" }',
        'function New-ScheduledTaskTrigger { [pscustomobject]@{ Repetition = $null } }',
        `function Register-ScheduledTask { param($TaskName, $Description, $Action, $Principal, $Settings, $Trigger, [switch]$Force) Add-Content '${log}' "register $TaskName ($Description) :: $Action" }`,
        `function Grant-TaskStart { param($Task, $Sid) Add-Content '${log}' "grant $Task $Sid" }`,
        `$said = ${o.call}`,
        `"RESULT $said"`,
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const read = (f: string) => (existsSync(join(k, f)) ? readFileSync(join(k, f), 'utf8') : null);
  const status = read('status/kit-status.json');
  return {
    out: r.stdout,
    result: r.stdout.match(/^RESULT (.*)$/m)?.[1] ?? '',
    file: read,
    left: (f: string) => existsSync(join(k, `${f}.new`)),
    status: status ? (JSON.parse(status.replace(/^﻿/, '')) as { version: string; state: string; why: string }) : null,
    calls: (read('calls.log') ?? '').trim().split('\n').filter(Boolean),
    write: (f: string, b: string) => writeFileSync(join(k, f), b),
  };
}

test('kit update: only a changed file is fetched, checked against its hash and swapped in; the kit says it is current', { skip: noPwsh }, () => {
  const serve = { 'gpu.ps1': 'gpu v2', 'gpu-host.ps1': 'host v1' };
  const r = kit({ have: { 'gpu.ps1': 'gpu v1', 'gpu-host.ps1': 'host v1' }, serve, call: 'Update-Kit' });
  assert.equal(r.result, 'True');
  assert.equal(r.file('gpu.ps1'), 'gpu v2');
  assert.equal(r.file('gpu-host.ps1'), 'host v1');
  assert.deepEqual(r.calls, ['manifest http://citadel.zip:8573/lend/test-box/manifest.json', 'get http://citadel.zip:8573/lend/test-box/gpu.ps1'], 'the unchanged file is not fetched');
  assert.equal(r.left('gpu.ps1'), false);
  const version = filesVersion({ 'gpu.ps1': sha('gpu v2'), 'gpu-host.ps1': sha('host v1') });
  assert.deepEqual({ ...r.status, at: undefined }, { version, state: 'current', why: 'Updated gpu.ps1', at: undefined });
  const same = kit({ have: serve, serve, call: 'Update-Kit' });
  assert.deepEqual(same.calls, ['manifest http://citadel.zip:8573/lend/test-box/manifest.json']);
  assert.equal(same.status?.why, '');
  const added = kit({ have: { 'gpu.ps1': 'gpu v2' }, serve: { ...serve, 'new.ps1': 'a new kit file' }, call: 'Update-Kit' });
  assert.equal(added.file('new.ps1'), 'a new kit file', 'a file new to the kit comes too');
});

test('kit update: a file that comes with the wrong hash keeps the whole old kit, leaves no download behind, and says why', { skip: noPwsh }, () => {
  const serve = { 'gpu.ps1': 'gpu v2', 'new-test-box.ps1': 'tampered' };
  const r = kit({
    have: { 'gpu.ps1': 'gpu v1', 'new-test-box.ps1': 'new v1' },
    serve,
    hashes: { 'gpu.ps1': sha('gpu v2'), 'new-test-box.ps1': sha('new v2') },
    call: `& { '{"version":"0123456789ab","state":"current","why":""}' | Set-Content $kitStatusFile; Update-Kit }`,
  });
  assert.equal(r.result, 'False');
  assert.equal(r.file('gpu.ps1'), 'gpu v1', 'not swapped: no half-new kit');
  assert.equal(r.file('new-test-box.ps1'), 'new v1');
  assert.equal(r.left('gpu.ps1') || r.left('new-test-box.ps1'), false);
  assert.equal(r.status?.state, 'failed');
  assert.equal(r.status?.version, '0123456789ab', 'it keeps the version the whole kit last matched');
  assert.equal(r.status?.why, 'new-test-box.ps1 came with the wrong SHA-256, so the kit was kept as it was');
});

test('kit update: a manifest naming a path, a busy box and a kit with no address change nothing', { skip: noPwsh }, () => {
  const bad = kit({ have: { 'gpu.ps1': 'v1' }, serve: { '../evil.ps1': 'x' }, call: 'Update-Kit' });
  assert.equal(bad.status?.state, 'failed');
  assert.match(bad.status?.why ?? '', /bad entry: \.\.\/evil\.ps1/);
  assert.equal(bad.calls.length, 1, 'nothing fetched');
  const busy = kit({ have: { 'gpu.ps1': 'v1' }, serve: { 'gpu.ps1': 'v2' }, call: 'Update-Kit -Busy' });
  assert.equal(busy.file('gpu.ps1'), 'v1', "never swapped while a box run holds the box's mutex");
  assert.equal(busy.status?.state, 'waiting');
  assert.match(busy.status?.why ?? '', /^gpu\.ps1 changed: the update waits for the box's run to end/);
  const none = kit({ have: {}, serve: { 'gpu.ps1': 'v2' }, conf: false, call: 'Update-Kit' });
  assert.equal(none.status?.state, 'failed');
  assert.match(none.status?.why ?? '', /Update this PC once/);
  assert.deepEqual(none.calls, [], "the want file's address, its person's to write, is never used");
});

const DEF = 'Citadel test box kit task, definition 1';
const BOX = 'Citadel test box';
const GPU = 'Citadel test box GPU';
const heads = (calls: string[]) => calls.map((c) => c.split(' :: ')[0]);

test('kit tasks: one missing or from an older kit is registered again, startable by its person; the admin step registers both', { skip: noPwsh }, () => {
  const gone = kit({ have: {}, serve: {}, tasks: { [BOX]: DEF }, call: 'Register-KitTasks' });
  assert.equal(gone.result, GPU);
  assert.deepEqual(heads(gone.calls), [`register ${GPU} (${DEF})`, `grant ${GPU} S-1-5-21-1-2-3-1001`]);
  assert.match(gone.calls[0]!, / :: -NoProfile -ExecutionPolicy Bypass -File ".+[\\/]box-host\.ps1" -AgentDir ".+" -GpuCheck$/);
  const both = kit({ have: {}, serve: {}, tasks: { [BOX]: DEF, [GPU]: DEF }, call: 'Register-KitTasks' });
  assert.deepEqual(both.calls, [], 'nothing when both are there and current');
  const old = kit({ have: {}, serve: {}, tasks: { [BOX]: '', [GPU]: DEF }, call: 'Register-KitTasks' });
  assert.deepEqual(heads(old.calls), [`register ${BOX} (${DEF})`, `grant ${BOX} S-1-5-21-1-2-3-1001`], "a task from an older kit's definition comes back as this kit has it");
  assert.match(old.calls[0]!, / :: .+box-host\.ps1" -AgentDir "[^"]+"$/);
  const forced = kit({ have: {}, serve: {}, tasks: { [BOX]: DEF, [GPU]: DEF }, call: 'Register-KitTasks -Force' });
  assert.deepEqual(heads(forced.calls), [`register ${BOX} (${DEF})`, `grant ${BOX} S-1-5-21-1-2-3-1001`, `register ${GPU} (${DEF})`, `grant ${GPU} S-1-5-21-1-2-3-1001`]);
  const noSid = kit({ have: {}, serve: {}, conf: false, tasks: { [BOX]: DEF }, call: "& { try { Register-KitTasks } catch { 'refused' } }" });
  assert.equal(noSid.result, 'refused', 'no person to grant the start to: nothing registered half-way');
  assert.deepEqual(noSid.calls, []);
});

test('the admin step keeps the lend address in the kit, brings the kit in through box-host, and refuses an address with a path', { skip: noPwsh }, () => {
  const serve = { 'box-host.ps1': readFileSync(join(root, 'tools', 'win-test-box', 'box-host.ps1'), 'utf8'), 'gpu.ps1': 'gpu' };
  const r = kit({ have: {}, serve, conf: false, call: "& { $CitadelUrl = 'http://citadel.zip:8573/'; $PersonSid = 'S-1-5-21-1-2-3-1001'; Initialize-Kit $true }" });
  assert.deepEqual(JSON.parse(r.file('kit.json')!), { url: 'http://citadel.zip:8573', sid: 'S-1-5-21-1-2-3-1001' });
  assert.equal(r.file('gpu.ps1'), 'gpu');
  assert.deepEqual(heads(r.calls.filter((c) => c.startsWith('register') || c.startsWith('grant'))), [`register ${BOX} (${DEF})`, `grant ${BOX} S-1-5-21-1-2-3-1001`, `register ${GPU} (${DEF})`, `grant ${GPU} S-1-5-21-1-2-3-1001`]);
  assert.equal(JSON.parse(r.file('status/test-box-status.json')!.replace(/^﻿/, '')).state, 'none');
  const bad = kit({ have: {}, serve, conf: false, call: "& { $CitadelUrl = 'http://evil/x'; $PersonSid = 'S-1-5-21-1'; try { Initialize-Kit $true } catch { 'refused' } }" });
  assert.equal(bad.result, 'refused');
  assert.equal(bad.file('kit.json'), null);
  const admin = readFileSync(join(root, 'tools', 'lend', 'lend-admin.ps1'), 'utf8');
  assert.match(admin, /box-host\.ps1" -AgentDir \$AgentDir -Init -CitadelUrl \$url -PersonSid \$sid/);
  assert.doesNotMatch(admin, /Register-ScheduledTask -Force -TaskName \$task/, 'the tasks have one home: box-host.ps1 Register-KitTasks');
});

test("Citadel's kit manifest is the SHA-256 of each file as served, CRLF and all, with the agents' version", async () => {
  const m = await kitManifest();
  assert.deepEqual(Object.keys(m.files), KIT_FILES);
  assert.equal(m.version, filesVersion(m.files));
  const route = testBoxAgentRoutes.find((r) => r.path === '/lend/test-box/:file')!;
  const serve = async (file: string) => {
    let body = Buffer.alloc(0);
    let headers: Record<string, unknown> = {};
    const res = {
      writeHead: (_: number, h: Record<string, unknown>) => void (headers = { ...headers, ...h }),
      setHeader: (k: string, v: unknown) => void (headers[k] = v),
      end: (b?: Buffer | string) => void (body = Buffer.from(b ?? '')),
    };
    await route.handler({ res, params: { file } } as never);
    return { body, headers };
  };
  const host = await serve('box-host.ps1');
  assert.equal(sha(host.body.toString('utf8')), m.files['box-host.ps1']);
  assert.match(host.body.toString('utf8'), /\r\n/);
  const served = await serve('manifest.json');
  assert.deepEqual(JSON.parse(served.body.toString('utf8')), m);
});

test('the kit line travels with the box ask, is checked at the door, and shows on the PC’s card', async () => {
  assert.deepEqual(cleanKit({ version: '0123456789ab', state: 'waiting', why: 'a\nb' }, 5), { version: '0123456789ab', state: 'waiting', why: 'a b', at: 5 });
  assert.equal(cleanKit({ version: '', state: 'failed', why: 'x' }, 5)?.version, '', 'before any update matched');
  assert.equal(cleanKit({ version: 'nope', state: 'current' }), null);
  assert.equal(cleanKit({ version: '0123456789ab', state: 'updating' }), null);
  assert.equal(cleanKit('x'), null);
  const store = new Store(':memory:');
  const sam = store.createUser({ name: 'Sam', login: 'sam' });
  const pc = store.createMachine('sams-pc', 'x', 'Sam', sam.id);
  store.updateMachine(pc.id, { report: JSON.stringify({ os: 'windows', os_name: 'Windows 11 Pro', host: 'X' }) });
  const sent: string[] = [];
  const app: BoxApp = { store, machines: { list: () => [] }, broadcast: (e) => void sent.push((e as { type: string }).type) };
  const ask = (kit: unknown) => boxAsk(app, store.getMachine(pc.id)!, { status: { state: 'none', text: '' }, kit }, 1, async () => {});
  await ask({ version: '0123456789ab', state: 'current', why: '' });
  assert.deepEqual(boxView(store, store.getMachine(pc.id)!)?.kit, { version: '0123456789ab', state: 'current', why: '', at: 1 });
  const before = sent.length;
  await ask({ version: '0123456789ab', state: 'current', why: '' });
  assert.equal(sent.length, before, 'the same word moves nothing');
  await ask({ version: '0123456789ab', state: 'failed', why: 'no route' });
  assert.equal(sent.length, before + 1, 'a new state redraws the card');
  await boxAsk(app, store.getMachine(pc.id)!, { status: { state: 'none', text: '' } }, 2, async () => {});
  assert.equal(boxView(store, store.getMachine(pc.id)!)?.kit?.why, 'no route', 'no kit line (the agent read it mid-swap): the last word stands');
  await ask('garbage');
  assert.equal(boxView(store, store.getMachine(pc.id)!)?.kit, null, 'a bad kit line costs the box nothing, and shows as none');
  await ask({ version: '0123456789ab', state: 'current', why: '' });
  forgetBox(store, store.getMachine(pc.id)!);
  assert.equal(boxView(store, store.getMachine(pc.id)!)?.kit, null, 'a removed PC leaves no kit line for the next one with its id');
});

test("the agent reads the kit's status as the SYSTEM task writes it, BOM and all; none from a kit that can't update itself, no word mid-swap", () => {
  const d = join(dir, 'agent');
  mkdirSync(d);
  assert.equal(readKit(d), null);
  writeFileSync(join(d, 'kit-status.json'), '\uFEFF{"version":"0123456789ab","state":"current","why":"","at":"x"}');
  assert.deepEqual(readKit(d), { version: '0123456789ab', state: 'current', why: '' });
  assert.equal(
    readKit(d, () => {
      throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    }),
    undefined,
  );
  assert.equal(JSON.stringify({ kit: undefined }), '{}', 'so the ask carries no kit line at all');
});

test("the agent starts the kit's task when Citadel's kit is newer, once a version and again only after a while; never for a kit that can't update itself", async () => {
  const d = join(dir, 'agent-kit');
  mkdirSync(d);
  writeFileSync(join(d, 'test-box-status.json'), '{"state":"running","text":"ok"}');
  let answer: Record<string, unknown> = { want: 'run', name: 'sams-pc-box', code: null, kit: 'bbbbbbbbbbbb' };
  let clock = 1_000_000;
  const runs: string[] = [];
  const posts: string[] = [];
  const w = watchTestBox({
    appUrl: 'http://c',
    auth: {},
    dir: d,
    statusDir: d,
    log: () => {},
    every: 3_600_000,
    now: () => clock,
    run: ((_cmd: string, args: string[]) => void runs.push(args.at(-1)!)) as never,
    post: async (body) => (posts.push(body), { ok: true, json: async () => answer }),
  });
  w.stop();
  await w.tick();
  assert.deepEqual(
    runs.filter((r) => r === KIT_TASK),
    [],
    'no kit-status.json: a kit from before, whose person may not start that task',
  );
  writeFileSync(join(d, 'kit-status.json'), '{"version":"aaaaaaaaaaaa","state":"current","why":""}');
  await w.tick();
  await w.tick();
  assert.deepEqual(
    runs.filter((r) => r === KIT_TASK),
    [KIT_TASK],
    'once for this version',
  );
  clock += KIT_AGAIN_MS;
  await w.tick();
  assert.equal(runs.filter((r) => r === KIT_TASK).length, 2, 'again after a while: its update waited or failed');
  answer = { ...answer, kit: 'cccccccccccc' };
  await w.tick();
  assert.equal(runs.filter((r) => r === KIT_TASK).length, 3, 'a newer deploy starts it at once');
  writeFileSync(join(d, 'kit-status.json'), '{"version":"cccccccccccc","state":"current","why":""}');
  clock += KIT_AGAIN_MS;
  answer = { ...answer, kit: 'cccccccccccc' };
  await w.tick();
  answer = { ...answer, kit: '$(evil)' };
  await w.tick();
  assert.equal(runs.filter((r) => r === KIT_TASK).length, 3, 'up to date, or no version from Citadel: nothing');
  assert.equal(JSON.parse(posts.at(-1)!).kit.version, 'cccccccccccc');
});

test("Citadel's answer to the box ask names its kit's version", async () => {
  const store = new Store(':memory:');
  const sam = store.createUser({ name: 'Sam', login: 'sam' });
  const pc = store.createMachine('sams-pc', 'x', 'Sam', sam.id);
  const route = testBoxAgentRoutes.find((r) => r.path === '/api/machines/test-box')!;
  let out = '';
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ status: { state: 'none', text: '' } }))]), { headers: { 'content-type': 'application/json' } });
  const res = { writeHead: () => {}, setHeader: () => {}, end: (b: string) => void (out = String(b)) };
  const app = { store, machines: { list: () => [], authenticate: () => store.getMachine(pc.id) }, broadcast: () => {} };
  await route.handler({ req, res, app } as never);
  assert.equal(JSON.parse(out).kit, (await kitManifest()).version);
});
