// The machine agent's twin task at boot (#2416, friends' PCs F1): `node machine-boot-task.mjs <path of machine-agent.mjs>`,
// run by the Windows setup paste (public/machine-setup.js) in an admin PowerShell, and by F8's admin step. Windows refuses
// an S4U task to anyone else ("Access is denied", measured on citadel-test-vm 2026-11-29), so the agent's own unelevated
// task can't add it; its own file, so the agent that copies itself alone stays as small as it can.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The logon task's twin at boot (#2416), made from it: the same action with --boot, run as its person by S4U ("whether
 * signed in or not", no password kept), every minute from now (IgnoreNew skips a run while one goes), which also starts
 * it within a minute of every boot. Says none (no task runs this file), same, or added; throws why Windows refused.
 * Registering an S4U task needs admin, so only an elevated prompt runs it.
 */
const BOOT_TASK_PS = `$ErrorActionPreference = 'Stop'
$file = $env:CITADEL_AGENT_FILE.ToLower()
$runs = { param($t, $boot) @($t.Actions | Where-Object { $a = "$($_.Arguments)".ToLower(); $a.Contains($file) -and $a.Contains('--supervise') -and ($a.Contains('--boot') -eq $boot) }).Count -gt 0 }
$t = @(Get-ScheduledTask | Where-Object { $_.Principal.LogonType -ne 'S4U' -and (& $runs $_ $false) }) | Select-Object -First 1
if (-not $t) { 'none'; return }
$name = "$($t.TaskName) at boot"
$a = @($t.Actions)[0]
$argv = "$($a.Arguments) --boot"
$old = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($old -and "$(@($old.Actions)[0].Arguments)" -eq $argv -and "$($old.Principal.LogonType)" -eq 'S4U') { 'same'; return }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $a.Execute -Argument $argv -WorkingDirectory $a.WorkingDirectory
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
Register-ScheduledTask -Force -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
"added $name"`;

/**
 * Make or refresh the boot twin of the task that runs this file (Windows only).
 * @param {string} file
 * @param {(cmd: string, args: string[], opts: { timeout: number, windowsHide: boolean, env: NodeJS.ProcessEnv }, cb: (err: Error | null, out: string, errOut: string) => void) => unknown} [run]
 */
export function ensureBootTask(file, run = execFile) {
  return new Promise((done, fail) => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(BOOT_TASK_PS, 'utf16le').toString('base64')], { timeout: 60_000, windowsHide: true, env: { ...process.env, CITADEL_AGENT_FILE: file } }, (err, out, errOut) => {
      if (err)
        return fail(
          new Error(
            String(errOut || err.message)
              .trim()
              .split(/\r?\n/)[0],
          ),
        );
      done(String(out).trim().split(/\r?\n/).pop() ?? '');
    });
  });
}

async function main() {
  try {
    const file = realpathSync(process.argv[2] ?? '');
    const said = await ensureBootTask(file);
    console.log(said === 'none' ? `No task runs ${file}: set this PC up first.` : said === 'same' ? 'The task that starts this agent at boot is already there.' : `Added ${said.slice(6)}: this PC lends from when it starts, before anyone signs in.`);
    process.exit(said === 'none' ? 1 : 0);
  } catch (err) {
    console.error(`Couldn't add the task that starts this agent at boot (run this as administrator): ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
