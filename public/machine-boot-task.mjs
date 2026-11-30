// The machine agent's twin task at boot (#2416, friends' PCs F1): `node machine-boot-task.mjs <path of machine-agent.mjs>`,
// run by the Windows setup paste (public/machine-setup.js) in an admin PowerShell, and by F8's admin step. Windows refuses
// an S4U task to anyone else ("Access is denied", measured on citadel-test-vm 2026-11-29), so the agent's own unelevated
// task can't add it; its own file, so the agent that copies itself alone stays as small as it can. `--sid <SID>` names
// whose task it is: the lend paste's admin step passes its person's (an admin account other than theirs may press Yes).
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The logon task's twin at boot (#2416), made from it: the same action with --boot, run as its person by S4U ("whether
 * signed in or not", no password kept), every minute from now (IgnoreNew skips a run while one goes), which also starts
 * it within a minute of every boot. Says none (no task runs this file), same, or added; throws why Windows refused.
 * Registering an S4U task needs admin, so only an elevated prompt runs it. It runs as CITADEL_PERSON_SID when one came
 * (whoever pasted, not the administrator whose account answered the UAC prompt), else as the account running this.
 */
export const BOOT_TASK_PS = `$ErrorActionPreference = 'Stop'
$file = $env:CITADEL_AGENT_FILE.ToLower()
$runs = { param($t, $boot) @($t.Actions | Where-Object { $a = "$($_.Arguments)".ToLower(); $a.Contains($file) -and $a.Contains('--supervise') -and ($a.Contains('--boot') -eq $boot) }).Count -gt 0 }
$t = @(Get-ScheduledTask | Where-Object { $_.Principal.LogonType -ne 'S4U' -and (& $runs $_ $false) }) | Select-Object -First 1
if (-not $t) { 'none'; return }
$name = "$($t.TaskName) at boot"
$a = @($t.Actions)[0]
$argv = "$($a.Arguments) --boot"
$old = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
$me = if ($env:CITADEL_PERSON_SID) { (New-Object Security.Principal.SecurityIdentifier $env:CITADEL_PERSON_SID).Translate([Security.Principal.NTAccount]).Value } else { [Security.Principal.WindowsIdentity]::GetCurrent().Name }
# Its user too: one an admin's Yes registered for the admin before is made again for its person.
$who = "$($old.Principal.UserId)"
if ($old -and "$(@($old.Actions)[0].Arguments)" -eq $argv -and "$($old.Principal.LogonType)" -eq 'S4U' -and ($who -eq $me -or $who -eq ($me -split '\\\\')[-1])) { 'same'; return }
$action = New-ScheduledTaskAction -Execute $a.Execute -Argument $argv -WorkingDirectory $a.WorkingDirectory
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
Register-ScheduledTask -Force -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
"added $name"`;

/** A Windows user SID as the lend paste sends it, a local or domain account's (S-1-5-21) or Entra ID's (S-1-12-1), as lend-admin.ps1 checks: nothing else reaches PowerShell. */
export const PERSON_SID = /^S-1-(5-21|12-1)(-\d+)+$/;

/**
 * Make or refresh the boot twin of the task that runs this file (Windows only), for `sid`'s account when given.
 * @param {string} file
 * @param {(cmd: string, args: string[], opts: { timeout: number, windowsHide: boolean, env: NodeJS.ProcessEnv }, cb: (err: Error | null, out: string, errOut: string) => void) => unknown} [run]
 * @param {string} [sid]
 */
export function ensureBootTask(file, run = execFile, sid = '') {
  if (sid && !PERSON_SID.test(sid)) return Promise.reject(new Error(`${sid} isn't a Windows user's SID`));
  return new Promise((done, fail) => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(BOOT_TASK_PS, 'utf16le').toString('base64')], { timeout: 60_000, windowsHide: true, env: { ...process.env, CITADEL_AGENT_FILE: file, CITADEL_PERSON_SID: sid } }, (err, out, errOut) => {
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
    const at = process.argv.indexOf('--sid');
    const said = await ensureBootTask(file, execFile, at > 2 ? (process.argv[at + 1] ?? '') : '');
    console.log(said === 'none' ? `No task runs ${file}: set this PC up first.` : said === 'same' ? 'The task that starts this agent at boot is already there.' : `Added ${said.slice(6)}: this PC lends from when it starts, before anyone signs in.`);
    process.exit(said === 'none' ? 1 : 0);
  } catch (err) {
    console.error(`Couldn't add the task that starts this agent at boot (run this as administrator): ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
