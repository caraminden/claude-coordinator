// The worker installer's step 4 (tools/worker/install-worker.ps1) as it runs, in pwsh with the ScheduledTasks commands
// stood in for: what it does when the task is there already and only an administrator may change it (#3099).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'worker-task-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));
const skip = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH';

const script = readFileSync(join(import.meta.dirname, '..', 'tools', 'worker', 'install-worker.ps1'), 'utf8').replace(/\r/g, '');
const stopWith = /^function Stop-With[\s\S]*?^\}$/m.exec(script)![0];
const step4 = script.slice(script.indexOf('# 4. Held up'));

const ARGS = '--headless "C:\\Windows\\System32\\wsl.exe" -d citadel-workers -u root --exec /bin/sleep infinity';
const DENIED = '0x80070005';
interface Have {
  execute?: string;
  args?: string;
  user?: string;
  state?: string;
}

/** Step 4 against a task list holding `have` (null: none); `register` and `start` are the codes those two are refused with. */
function run(o: { have?: Have | null; register?: string; start?: string }) {
  const have = o.have === null ? null : { execute: 'C:\\Windows\\System32\\conhost.exe', args: ARGS, user: 'Cara', state: 'Running', ...o.have };
  const refuse = (code: string | undefined, cmd: string) => (code ? `Write-Error 'Zugriff verweigert' -ErrorId 'HRESULT ${code},${cmd}' -ErrorAction Stop` : '');
  const file = join(dir, 'step4.ps1');
  writeFileSync(
    file,
    [
      "$ErrorActionPreference = 'Stop'",
      'Set-StrictMode -Version 3',
      "$env:SystemRoot = 'C:\\Windows'; $env:USERDOMAIN = 'DESKTOP'; $env:USERNAME = 'Cara'",
      "$distro = 'citadel-workers'; $task = 'Citadel minion workers'; $wsl = 'C:\\Windows\\System32\\wsl.exe'",
      stopWith,
      'function New-ScheduledTaskAction { param($Execute, $Argument) [pscustomobject]@{ Execute = $Execute; Arguments = $Argument } }',
      'function New-ScheduledTaskTrigger { param([switch]$AtLogOn, [switch]$Once, $User, $At, $RepetitionInterval, $RepetitionDuration) 1 }',
      'function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) 1 }',
      'function New-ScheduledTaskSettingsSet { param([switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, $ExecutionTimeLimit, $RestartCount, $RestartInterval, [switch]$StartWhenAvailable, $MultipleInstances) 1 }',
      `function Register-ScheduledTask { param([switch]$Force, $TaskName, $Action, $Trigger, $Principal, $Settings) ${refuse(o.register, 'Register-ScheduledTask')} }`,
      `function Start-ScheduledTask { param($TaskName) ${refuse(o.start, 'Start-ScheduledTask')}; Write-Host 'STARTED' }`,
      have
        ? `function Get-ScheduledTask { param($TaskName, $TaskPath) [pscustomobject]@{ State = '${have.state}'; Principal = [pscustomobject]@{ UserId = '${have.user}' }; Actions = @([pscustomobject]@{ Execute = '${have.execute}'; Arguments = '${have.args}' }) } }`
        : 'function Get-ScheduledTask { param($TaskName, $TaskPath, $ErrorAction) }',
      step4,
    ].join('\n'),
  );
  const r = spawnSync('pwsh', ['-NoProfile', '-File', file], { encoding: 'utf8', timeout: 50_000 });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('a task that can be registered is registered and started', { skip }, () => {
  const r = run({ have: null });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /STARTED/);
  assert.match(r.out, /keeps it running/);
});

test('a right task only an administrator can change is kept, and a running one is not started again', { skip }, () => {
  for (const user of ['Cara', 'desktop\\cara']) {
    const r = run({ register: DENIED, start: DENIED, have: { user } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /made as administrator, is already right: kept as it is/);
    assert.doesNotMatch(r.out, /STARTED|install-worker:/);
  }
});

test('a right task that is not running is started', { skip }, () => {
  const r = run({ register: DENIED, have: { state: 'Ready' } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /STARTED/);
});

test('a right task that is refused a start stops with the administrator command', { skip }, () => {
  const r = run({ register: DENIED, start: DENIED, have: { state: 'Ready' } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /install-worker: .*as administrator run:  Start-ScheduledTask -TaskName 'Citadel minion workers'/);
});

test('a wrong task that cannot be changed stops with the administrator command that removes it', { skip }, () => {
  for (const have of [{ args: '--headless other' }, { execute: 'C:\\other.exe' }, { user: 'DESKTOP\\Sam' }, { state: 'Disabled' }]) {
    const r = run({ register: DENIED, have });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /install-worker: .*as administrator run:  Unregister-ScheduledTask -TaskName 'Citadel minion workers' -Confirm:\$false/);
    assert.doesNotMatch(r.out, /STARTED/);
  }
});

test('any other refusal still fails, as does access denied with no task there', { skip }, () => {
  for (const o of [{ register: '0x80070534' }, { register: DENIED, have: null }, { register: DENIED, start: '0x80041326', have: { state: 'Ready' } }]) {
    const r = run(o);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /Zugriff verweigert/);
    assert.doesNotMatch(r.out, /keeps it running/);
  }
});
