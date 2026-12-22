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

type Win = { key: string; name: string; by?: number; marked?: boolean; stuck?: boolean };

/** A box with these windows open, a job whose record lists `before`, and the script's lines and files after `calls`. */
function sweep(windows: Win[], before: string[], calls: string) {
  const dir = mkdtempSync(join(root, 'box-'));
  copyFileSync(join(kit, 'screen-sweep.ps1'), join(dir, 'screen-sweep.ps1'));
  const script = `
. '${join(dir, 'screen-sweep.ps1')}'
$script:open = '${JSON.stringify(windows)}' | ConvertFrom-Json
function Get-ScreenWindow { $script:open | ForEach-Object { $h, $p = $_.key -split ':'; [pscustomobject]@{ Hwnd = [long]$h; Pid = [int]$p; By = $(if ($_.by) { [int]$_.by } else { [int]$p }); Class = 'Win'; Title = 'secret title' } } }
function Get-Owner([int]$Id, [string]$Mark) { $w = $script:open | Where-Object { $_.key -like "*:$Id" -or $_.by -eq $Id } | Select-Object -First 1; if ($w.name) { [pscustomobject]@{ Name = $w.name; Marked = [bool]$w.marked -and $Mark -eq 'M=1'; Id = $Id } } }
function Close-ScreenWindow([long]$Hwnd) { Write-Host "ask $Hwnd" }
function Test-Ended($Owner) { $false }
function Stop-Owner($Owner) { Write-Host "end $($Owner.Id)"; $script:open = @($script:open | Where-Object { $_.stuck -or ($_.key -notlike "*:$($Owner.Id)" -and $_.by -ne $Owner.Id) }) }
$rec = [pscustomobject]@{ who = '#18 in Cantrips'; what = 'task run in cantrips'; mark = 'M=1'; windows = @(${before.map((k) => `'${k}'`).join(',')}) }
${calls}`;
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const log = join(dir, 'screen-leftovers.log');
  return { out: r.stdout.trim().split(/\r?\n/).filter(Boolean), log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}
const clear = "Clear-Leftover $rec 'This job' 0";

test('a window the job left is closed and its program ended, and the log names who left it', { skip }, () => {
  const r = sweep(
    [
      { key: '1:10', name: 'explorer' },
      { key: '7:70', name: 'notepad', marked: true },
    ],
    ['1:10'],
    clear,
  );
  assert.deepEqual(r.out, ['ask 7', 'end 70', 'This job left 1 window(s) open, closed now: notepad.']);
  assert.match(r.log, /closed, by task run in cantrips for #18 in Cantrips: notepad pid 70 \[Win\] "secret title"/);
});

test('windows from before the job are never touched, its own mark or not, nor any new one without the mark', { skip }, () => {
  const before: Win[] = [
    { key: '1:10', name: 'explorer' },
    { key: '2:60', name: 'old', marked: true },
  ];
  assert.deepEqual(sweep(before, ['1:10', '2:60'], clear), { out: [], log: '' });
  const box = ['explorer', 'Runner.Listener', 'node', 'tailscale-ipn', 'build-app'].map((name, i) => ({ key: `${i + 3}:${i + 80}`, name }));
  const r = sweep([...before, ...box, { key: '9:99', name: '' }], ['1:10', '2:60'], clear);
  assert.deepEqual(r.out, ['This job has 6 new window(s) still open, not provably its own or not closing: a program that has ended, build-app, explorer, node, Runner.Listener, tailscale-ipn.']);
  assert.match(r.log, /left open, by task run in cantrips for #18 in Cantrips: build-app/);
});

test("a console left in Windows Terminal is its program's: that is ended, not the terminal everyone's consoles share", { skip }, () => {
  const r = sweep([{ key: '7:70', by: 71, name: 'cmd', marked: true }], [], clear);
  assert.deepEqual(r.out, ['ask 7', 'end 71', 'This job left 1 window(s) open, closed now: cmd.']);
});

test('an Explorer the job restarted carries its mark and is still never closed', { skip }, () => {
  const r = sweep([{ key: '7:70', name: 'explorer', marked: true }], [], clear);
  assert.deepEqual(r.out, ['This job has 1 new window(s) still open, not provably its own or not closing: explorer.']);
});

test('a window that would not close is not called closed', { skip }, () => {
  const r = sweep([{ key: '7:70', name: 'stuck', marked: true, stuck: true }], [], clear);
  assert.deepEqual(r.out, ['ask 7', 'end 70', 'This job has 1 new window(s) still open, not provably its own or not closing: stuck.']);
});

test("a record nobody swept: a dead holder's windows close, a live one's are only named, one from before a restart is dropped", { skip }, () => {
  const windows = [{ key: '7:70', name: 'notepad', marked: true }];
  const unswept = (pid: string, boot: string, holder = '0') => sweep(windows, [], `function Get-Boot { (Get-Date).AddHours(${boot}) }\nSet-Content $record x\n$rec | Add-Member pid ${pid}\n$HolderPid = ${holder}\nClear-Unswept $rec 'Before this, it'`).out;
  assert.deepEqual(unswept('2147483647', '-1'), ['ask 7', 'end 70', 'Before this, it left 1 window(s) open, closed now: notepad.']);
  assert.deepEqual(unswept('$PID', '-1'), ['Before this, it has 1 new window(s) still open, not provably its own or not closing: notepad.']);
  assert.deepEqual(unswept('$PID', '-1', '$PID').at(-1), 'Before this, it left 1 window(s) open, closed now: notepad.', 'the same agent, whose last sweep failed');
  assert.deepEqual(unswept('2147483647', '1'), []);
});

test('each later holder is told of a window left open and who left it, until it is gone', { skip }, () => {
  const r = sweep([{ key: '7:70', name: 'store-app' }], [], `${clear}\nShow-Left\nShow-Left\n$script:open = @()\nShow-Left\nGet-Content $leftFile`);
  const told = 'Still on the screen since task run in cantrips for #18 in Cantrips: store-app.';
  assert.deepEqual(r.out.slice(1), [told, told, '[]']);
});

const CORE = 'Windows.UI.Core.CoreWindow';
/** A box whose focus is on each of these windows in turn, moving on one at each push to the desktop (the last one stays). */
const focus = (fronts: (string | null)[], calls = "Reset-Focus 'This job' $rec") =>
  sweep(
    [
      { key: '5:50', name: 'SearchHost' },
      { key: '1:10', name: 'explorer' },
    ],
    [],
    `$script:fronts = '${JSON.stringify(fronts)}' | ConvertFrom-Json
$script:at = 0
function Get-FrontWindow { $c = @($script:fronts)[$script:at]; if ($c) { $p = if ($c -eq '${CORE}') { 50 } else { 10 }; [pscustomobject]@{ Hwnd = 5; Pid = $p; By = $p; Class = $c; Title = 'Search' } } }
function Set-DesktopFront { Write-Host 'push'; if ($script:at -lt @($script:fronts).Count - 1) { $script:at++ } }
function Start-Sleep { }
${calls}`,
  );

test("a Windows shell window left with the keyboard focus gives it back to the desktop, is logged, and isn't ended", { skip }, () => {
  const r = focus([CORE, 'Progman']);
  assert.deepEqual(r.out, ['push', 'This job left the keyboard focus on SearchHost; it was taken back, and is on explorer now.']);
  assert.match(r.log, /had the focus, now given back, by task run in cantrips for #18 in Cantrips: SearchHost pid 50 \[Windows\.UI\.Core\.CoreWindow\] "Search"/);
  assert.deepEqual(focus([CORE, CORE, null, 'Progman']).out, ['push', 'push', 'push', r.out[1]], 'pushed again until it moves; no window in front yet is not moved');
});

test('focus that would not move is said so, not called moved', { skip }, () => {
  const r = focus([CORE]);
  assert.match(r.out.at(-1) ?? '', /^This job left the keyboard focus on SearchHost, and it would not move: a new window may open behind it\.$/);
  assert.match(r.log, /still has the focus, by task run in cantrips/);
});

test('focus on any other window, or on none, is left alone', { skip }, () => {
  for (const front of ['Progman', 'Notepad', null]) assert.deepEqual(focus([front]), { out: [], log: '' });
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
writeFileSync(
  config,
  JSON.stringify({
    screen_lock: lock,
    workspaces: { w: { path: root, tasks: { screen: { run: [process.execPath, '-e', 'console.log(process.env.CITADEL_SCREEN_JOB ? "ran marked" : "ran")'] }, app: { run: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] }, build: { run: [process.execPath, '-e', '0'], screen: false } } } },
  }),
);

test('a screen task is swept around while it holds the screen, its minion reads what was closed, and a failed sweep fails nothing', async () => {
  const seen: string[] = [];
  let fail = false;
  const sweeps = async (_: string, args: string[]) => {
    seen.push(
      `${args
        .join(' ')
        .replace(/JOB=\w+/, 'JOB=<token>')
        .replace(/HolderPid \d+/, 'HolderPid <agent>')} | held by ${JSON.parse(readFileSync(lock, 'utf8')).who}`,
    );
    if (fail) throw new Error('no PowerShell');
    return args[0] === '-After' ? ['This job left 1 window(s) open, closed now: notepad.exe.'] : [];
  };
  const host = new WorkspaceHost({ configFile: config, jobsDir: join(root, 'jobs'), linePollMs: 30, sweep: sweeps });
  const call = (tool: string, args: object) => host.call(tool, args, '#18 in Cantrips', async () => '');
  const r = await call('run_task', { workspace: 'w', task: 'screen' });
  assert.match(r.text, /succeeded[\s\S]*ran marked\n\[Citadel\] This job left 1 window\(s\) open, closed now: notepad\.exe\./);
  assert.deepEqual(seen, ['-Before -Who #18 in Cantrips -What task screen in w -Mark CITADEL_SCREEN_JOB=<token> -HolderPid <agent> | held by #18 in Cantrips', '-After | held by #18 in Cantrips']);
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

test('a stop while the first sweep still runs waits it out before the last one, and starts nothing', async () => {
  const seen: string[] = [];
  let release = () => {};
  const first = new Promise<void>((r) => (release = r));
  const sweeps = async (_: string, args: string[]) => {
    seen.push(`${args[0]} begins`);
    if (args[0] === '-Before') await first;
    seen.push(`${args[0]} ends`);
    return [`${args[0]} said`];
  };
  const host = new WorkspaceHost({ configFile: config, jobsDir: join(root, 'jobs'), linePollMs: 30, sweep: sweeps });
  const call = (tool: string, args: object) => host.call(tool, args, '#18 in Cantrips', async () => '');
  const started = await call('run_task', { workspace: 'w', task: 'screen', wait: 1 });
  const stopping = call('stop_job', { id: started.text.match(/job (\w+)\)/)![1] });
  assert.equal((await call('workspaces', {})).text.includes('Screen: busy'), true, 'it holds the screen until both are done');
  release();
  const { text } = await stopping;
  assert.doesNotMatch(text, /ran/);
  assert.match(text, /-Before said[\s\S]*-After said/);
  assert.deepEqual(seen, ['-Before begins', '-Before ends', '-After begins', '-After ends']);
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
