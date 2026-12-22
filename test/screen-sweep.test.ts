// What a screen job leaves on a Windows test box is gone before the next one starts (#2810; Peek Auras' Taskmaster for
// Cara, 2026-12-21: "close or at least report the windows it left open, naming the scheme that left them").
// screen-sweep.ps1 judges and closes; Windows' windows and processes are stood in for, so it runs on Linux's pwsh.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { WorkspaceHost } from '../public/machine-agent.mjs';
import { keepBoxScripts } from '../public/machine-testbox-agent.mjs';
import { KIT_FILES } from '../src/routes/test-box.ts';

const kit = join(import.meta.dirname, '..', 'tools', 'win-test-box');
const root = mkdtempSync(join(tmpdir(), 'screen-sweep-'));
// timing-ok: own temp dir
after(() => rmSync(root, { recursive: true, force: true }));
const skip = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH';

type Proc = { parent: number; name: string; start: number; command?: string };
const AT = 1000; // when the job took the screen
/** The box before the job: Explorer, the agent and a CI runner's worker, all older than it. */
const BOX: Record<number, Proc> = {
  10: { parent: 0, name: 'explorer.exe', start: 1 },
  20: { parent: 0, name: 'node.exe', start: 1, command: 'node machine-agent.mjs' },
  30: { parent: 0, name: 'Runner.Worker.exe', start: 900 },
};

/** Clear-Leftover over these windows ("hwnd:pid") and processes, for a job that found `before` open. */
function sweep(windows: string[], procs: Record<number, Proc>, { before = [] as string[], jobRoot = 0 } = {}) {
  const dir = mkdtempSync(join(root, 'box-'));
  copyFileSync(join(kit, 'screen-sweep.ps1'), join(dir, 'screen-sweep.ps1'));
  const script = `
. '${join(dir, 'screen-sweep.ps1')}'
$procs = '${JSON.stringify({ ...BOX, ...procs })}' | ConvertFrom-Json -AsHashtable
function Get-ScreenWindow { '${JSON.stringify(windows)}' | ConvertFrom-Json | ForEach-Object { $h, $p = $_ -split ':'; [pscustomobject]@{ Hwnd = [long]$h; Pid = [int]$p; Class = 'Win'; Title = 'secret title' } } }
function Get-ProcessTable { $t = @{}; foreach ($k in $procs.Keys) { $p = $procs[$k]; $t[[int]$k] = [pscustomobject]@{ Parent = $p.parent; Name = $p.name; Command = "$($p.command)"; Start = [long]$p.start } }; $t }
function Close-ScreenWindow([long]$Hwnd) { Write-Output "close $Hwnd" | Out-Host }
function Get-Process { param($Id) $Id | ForEach-Object { [pscustomobject]@{ Id = $_; StartTime = [DateTimeOffset]::FromUnixTimeMilliseconds($procs["$_"].start) } } }
function Stop-Process { param($Id, [switch]$Force) Write-Output "kill $Id" | Out-Host }
$rec = [pscustomobject]@{ who = '#18 in Cantrips'; what = 'task run in cantrips'; at = ${AT}; root = ${jobRoot}; windows = @('${before.join("','")}') }
Clear-Leftover $rec 'This job' 0`;
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const log = join(dir, 'screen-leftovers.log');
  return { out: r.stdout.trim().split(/\r?\n/).filter(Boolean), log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}

test('a window the job left is closed and its program ended, and the log names who left it', { skip }, () => {
  // Its parent, the task's shell, has ended.
  const r = sweep(['1:10', '7:70'], { 70: { parent: 69, name: 'notepad.exe', start: AT + 5 } }, { before: ['1:10'] });
  assert.deepEqual(r.out, ['close 7', 'kill 70', 'This job left 1 window(s) open, closed now: notepad.exe.']);
  assert.match(r.log, /closed, by task run in cantrips for #18 in Cantrips: notepad\.exe pid 70 \[Win\] "secret title"/);
});

test("a CI job's window is its own through its live Runner.Worker, and another runner's is not", { skip }, () => {
  const procs = { 71: { parent: 30, name: 'pwsh.exe', start: AT + 1 }, 72: { parent: 71, name: 'app.exe', start: AT + 2 } };
  assert.deepEqual(sweep(['7:72'], procs, { jobRoot: 30 }).out.slice(0, 2), ['close 7', 'kill 72']);
  assert.deepEqual(sweep(['7:72'], procs).out, ['This job ended with 1 new window(s) it did not start itself, left open: app.exe.']);
});

test("windows from before the job, the box's own and a build's beside it are never closed", { skip }, () => {
  assert.deepEqual(sweep(['1:10', '2:60'], { 60: { parent: 59, name: 'old.exe', start: 5 } }, { before: ['1:10', '2:60'] }), { out: [], log: '' });
  const r = sweep(['1:10', '2:60', '3:61', '4:62', '5:64', '6:999'], {
    60: { parent: 59, name: 'old.exe', start: 5 }, // a program from before, with a new window
    61: { parent: 9, name: 'explorer.exe', start: AT + 5 }, // Explorer, restarted during the job
    62: { parent: 9, name: 'node.exe', start: AT + 5, command: 'node C:\\Users\\citadel\\coordinator-agent\\machine-agent.mjs' }, // the agent, updated during it
    63: { parent: 20, name: 'powershell.exe', start: AT + 5 }, // a build task's shell, still running
    64: { parent: 63, name: 'build.exe', start: AT + 6 },
  });
  assert.deepEqual(r.out, ['This job ended with 6 new window(s) it did not start itself, left open: a program that has ended (Win), build.exe, explorer.exe x2, node.exe, old.exe.']);
  assert.match(r.log, /left open, by task run in cantrips for #18 in Cantrips: build\.exe/);
});

test("a parent's pid given to a newer process since is not taken for the parent", { skip }, () => {
  const r = sweep(['7:70'], { 70: { parent: 10, name: 'notepad.exe', start: AT + 5 }, 10: { parent: 0, name: 'explorer.exe', start: AT + 50 } });
  assert.deepEqual(r.out.slice(0, 2), ['close 7', 'kill 70']);
});

test('notifications a job turned on go off again, and a box that has them off is left alone', { skip }, () => {
  const reset = (enabled: string) =>
    spawnSync(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
. '${join(kit, 'screen-sweep.ps1')}'
function Get-ItemProperty { [pscustomobject]@{ ToastEnabled = ${enabled} } }
function Test-Path { $true }
function New-ItemProperty { param($Path, $Name, $Value, $PropertyType, [switch]$Force) Write-Host "$Name=$Value" }
function Get-Service { param($Name) 'WpnUserService_1' }
function Restart-Service { param([Parameter(ValueFromPipeline)]$Svc, [switch]$Force) process { Write-Host "restart $Svc" } }
function Get-Process { }
Reset-Notification 'This job'`,
      ],
      { encoding: 'utf8' },
    )
      .stdout.trim()
      .split(/\r?\n/);
  const did = ['ToastEnabled=0', 'restart WpnUserService_1', 'This job left Windows notifications on; they are off again.'];
  assert.deepEqual(reset('1'), did);
  assert.deepEqual(reset('$null'), did, 'never set counts as on');
  assert.deepEqual(reset('0'), ['']);
});

const lock = join(root, 'screen.lock');
const config = join(root, 'agent.json');
writeFileSync(config, JSON.stringify({ screen_lock: lock, workspaces: { w: { path: root, tasks: { screen: { run: [process.execPath, '-e', 'console.log("ran")'] }, app: { run: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] }, build: { run: [process.execPath, '-e', '0'], screen: false } } } } }));

test('a screen task is swept around while it holds the screen, its minion reads what was closed, and a failed sweep fails nothing', async () => {
  const seen: string[] = [];
  let fail = false;
  const sweeps = async (_: string, args: string[]) => {
    seen.push(`${args.join(' ')} | held by ${JSON.parse(readFileSync(lock, 'utf8')).who}`);
    if (fail) throw new Error('no PowerShell');
    return args[0] === '-After' ? ['This job left 1 window(s) open, closed now: notepad.exe.'] : [];
  };
  const host = new WorkspaceHost({ configFile: config, jobsDir: join(root, 'jobs'), linePollMs: 30, sweep: sweeps });
  const call = (tool: string, args: object) => host.call(tool, args, '#18 in Cantrips', async () => '');
  const r = await call('run_task', { workspace: 'w', task: 'screen' });
  assert.match(r.text, /succeeded[\s\S]*ran\n\[Citadel\] This job left 1 window\(s\) open, closed now: notepad\.exe\./);
  assert.deepEqual(seen, ['-Before -Who #18 in Cantrips -What task screen in w | held by #18 in Cantrips', '-After | held by #18 in Cantrips']);
  assert.equal(existsSync(lock), false);
  await call('run_task', { workspace: 'w', task: 'build' });
  assert.equal(seen.length, 2, 'a task with no screen is not swept');
  const app = await call('run_task', { workspace: 'w', task: 'app', wait: 1 });
  await call('stop_job', { id: app.text.match(/job (\w+)\)/)![1] });
  assert.equal(seen.length, 4, 'a stopped task is swept too');
  assert.equal(existsSync(lock), false);
  fail = true;
  assert.match((await call('run_task', { workspace: 'w', task: 'screen' })).text, /succeeded[\s\S]*Could not clear leftover windows: no PowerShell/);
  assert.equal(existsSync(lock), false);
});

test('the agent brings the screen scripts up to date on a test box only, and keeps the old one when the new is wrong', async () => {
  const dir = join(root, 'citadel-box');
  mkdirSync(dir);
  const at = join(dir, 'screen.lock');
  const files: Record<string, string> = { 'screen-lock.ps1': 'new lock', 'screen-sweep.ps1': 'new sweep' };
  const manifest = { files: Object.fromEntries(Object.entries(files).map(([n, b]) => [n, createHash('sha256').update(b).digest('hex')])) };
  const asked: string[] = [];
  const get = (async (url: URL) => {
    const name = url.pathname.split('/').at(-1)!;
    asked.push(name);
    return new Response(name === 'manifest.json' ? JSON.stringify(manifest) : files[name]);
  }) as typeof fetch;
  assert.deepEqual(await keepBoxScripts(at, 'http://citadel', get), [], 'no screen-lock.ps1 beside its lock: a lent PC, not a test box');
  assert.deepEqual([await keepBoxScripts(null, 'http://citadel', get), asked], [[], []]);
  writeFileSync(join(dir, 'screen-lock.ps1'), 'old lock');
  assert.deepEqual(await keepBoxScripts(at, 'http://citadel', get), ['screen-sweep.ps1', 'screen-lock.ps1']);
  assert.equal(readFileSync(join(dir, 'screen-lock.ps1'), 'utf8'), 'new lock');
  assert.deepEqual(await keepBoxScripts(at, 'http://citadel', get), []);
  writeFileSync(join(dir, 'screen-lock.ps1'), 'old lock');
  files['screen-lock.ps1'] = 'half a fi';
  await assert.rejects(keepBoxScripts(at, 'http://citadel', get), /wrong SHA-256/);
  assert.equal(readFileSync(join(dir, 'screen-lock.ps1'), 'utf8'), 'old lock');
  assert.ok(KIT_FILES.includes('screen-sweep.ps1'), 'Citadel serves it, and a new box gets it');
});
