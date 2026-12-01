<#
.SYNOPSIS
  Installs Citadel's CI runner agent on this PC, once: it then starts schemes' one-job runners when Citadel asks.

.DESCRIPTION
  Citadel #328 (Josh, 2026-11-05: "Citadel installs it itself"). Nobody runs it by hand any more (One kind of machine H2,
  Cara 2026-11-26, "One agent, helpers hidden"): pressing Set up on CI runners makes the PC's machine agent write its
  elevate.ps1, which runs this, as administrator, with that PC's own token, in the one Admin PowerShell paste the
  Machines page shows. A runner agent installed the old way keeps working. Once installed, the agent keeps itself and its
  scripts at Citadel's current ones (#2310); running this again does the same at once, and resets a stuck update. It:
    1. checks it's elevated and that Node 18+ and Git for Windows are here;
    2. makes C:\ProgramData\citadel-runner-agent, readable and writable only by Administrators and SYSTEM, so no
       unelevated program can change what the agent runs;
    3. downloads runner-agent.mjs, tool-install.mjs, list-runners.ps1, sample-load.ps1, runner-slot.ps1, launch-slot.ps1,
       install-msvc.ps1 and install-tools.ps1 from
       Citadel into it, and prints their SHA-256. After a deploy the agent fetches the ones that changed itself, from the same address, checks each
       against the SHA-256 Citadel sends, and swaps them in between jobs (#2310, tools/ci-runner/README.md);
    4. keeps the machine token in a file there;
    5. registers the scheduled task "Citadel runner agent", run as SYSTEM with highest privileges, at startup and
       retried every 5 minutes, and starts it now: no reboot, no logon needed. It runs the agent with --supervise,
       which starts it again on its new files after an update, and back on the old ones if they don't connect;
    6. waits until its log says it connected.
  It registers no runner: once it runs, the agent starts a one-job runner in a slot folder for each job Citadel's
  pool places here (runner-slot.ps1), and on its first connect deletes the files of the retired standing runners
  (runner pool P7, #2426). It never restarts or reboots the PC.

.PARAMETER CitadelUrl
  The machines address: what the Machines page shows in a machine's setup lines.

.PARAMETER MachineToken
  The token (ccm_...) of the machine you added for this agent on the Machines page. Defaults to CC_MACHINE_TOKEN.

.EXAMPLE
  .\install-runner-agent.ps1 -CitadelUrl 'http://perigee.tail59477f.ts.net:8574' -MachineToken ccm_12_...
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$CitadelUrl,
  [string]$MachineToken = $env:CC_MACHINE_TOKEN,
  [string]$GitBin = 'C:\Program Files\Git\bin'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 3

function Stop-With([string]$Why) {
  Write-Host "install-runner-agent: $Why" -ForegroundColor Red
  exit 1
}

$task = 'Citadel runner agent'
$dir = Join-Path $env:ProgramData 'citadel-runner-agent'
$url = $CitadelUrl.TrimEnd('/')

# 1. What it needs.
if ($MachineToken -notmatch '^ccm_\d+_[\w-]{43}$') { Stop-With 'Pass the machine''s token (ccm_...) from the Machines page with -MachineToken.' }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Stop-With 'Run this in an elevated PowerShell (Run as administrator): the agent installs services.' }
# Not `(...).Source` on the pipeline: with nothing found that reads a property of $null, which StrictMode makes an error.
$cmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$node = if ($cmd) { $cmd.Source } else { $null }
if (-not $node -or [version](& $node -v).TrimStart('v') -lt [version]'18.0') { Stop-With 'Node 18 or newer is not on PATH. Install it (winget install OpenJS.NodeJS.LTS), open a new PowerShell and run this again.' }
if (-not (Test-Path (Join-Path $GitBin 'bash.exe'))) { Stop-With "No bash.exe in $GitBin; install Git for Windows (the runners' bash steps need it) or pass -GitBin." }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# A running copy holds its old files and token: stop it before replacing them.
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
}
Get-CimInstance -ClassName Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like "*$dir\runner-agent.mjs*" } |
  ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Terminate | Out-Null }

# An update the agent had under way, or one it rolled back, ends with this install (#2310).
foreach ($left in 'update.json', 'update-failed.json') { Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $dir $left) }
Get-ChildItem -Path (Join-Path $dir '*') -Include '*.old', '*.new' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

# 2. The folder, Administrators and SYSTEM only (by SID, so a non-English Windows reads them too).
New-Item -ItemType Directory -Force -Path $dir | Out-Null
& icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { Stop-With "icacls couldn't lock $dir to Administrators and SYSTEM (exit $LASTEXITCODE)." }

# 3. The agent and its scripts, as Citadel serves them now.
$files = [ordered]@{
  'runner-agent.mjs'  = "$url/runner-agent.mjs"
  # Its CI tools' look and installs (#2576), which it imports.
  'tool-install.mjs'  = "$url/ci-runner/tool-install.mjs"
  'list-runners.ps1'  = "$url/ci-runner/list-runners.ps1"
  # The agent's load samples (#534): read-only.
  'sample-load.ps1'   = "$url/ci-runner/sample-load.ps1"
  # One-job runners (runner pool P2, #2269): the agent's start op runs runner-slot.ps1, which copies launch-slot.ps1
  # into the pool for the slot's NETWORK SERVICE task.
  'runner-slot.ps1'   = "$url/ci-runner/runner-slot.ps1"
  'launch-slot.ps1'   = "$url/ci-runner/launch-slot.ps1"
  # The CI tools Citadel asks it to install (#2529, #2576): Microsoft's signed installers and Godot's checked zip, run as SYSTEM.
  'install-msvc.ps1'  = "$url/ci-runner/install-msvc.ps1"
  'install-tools.ps1' = "$url/ci-runner/install-tools.ps1"
}
foreach ($name in $files.Keys) {
  $to = Join-Path $dir $name
  try {
    Invoke-WebRequest -Uri $files[$name] -OutFile $to -UseBasicParsing
  } catch {
    Stop-With "Couldn't download $($files[$name]): $($_.Exception.Message)"
  }
  Write-Host ("{0}  {1}" -f (Get-FileHash -Path $to -Algorithm SHA256).Hash.ToLower(), $name)
}

# 4. The token, in the locked folder, never on the task's command line.
$tokenFile = Join-Path $dir 'machine-token'
Set-Content -Path $tokenFile -Value $MachineToken -Encoding ASCII -NoNewline

# 5. The task: SYSTEM, highest privileges, at startup, and every 5 minutes in case it ever stops (IgnoreNew skips a
# run while one is going). No console: SYSTEM's tasks run in session 0, where nobody sees a window.
$log = Join-Path $dir 'runner-agent.log'
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $dir -Argument "`"$dir\runner-agent.mjs`" --supervise $url --token-file `"$tokenFile`" --log `"$log`""
$principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$triggers = (New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650))
Register-ScheduledTask -Force -TaskName $task -Action $action -Principal $principal -Trigger $triggers -Settings $settings | Out-Null

# 6. Start it and watch its log.
$skip = @(Get-Content $log -ErrorAction SilentlyContinue).Count
Start-ScheduledTask -TaskName $task
Write-Host 'Started. Waiting for it to connect...'
$said = @()
foreach ($i in 1..40) {
  Start-Sleep -Milliseconds 500
  $said = @(Get-Content $log -ErrorAction SilentlyContinue | Select-Object -Skip $skip)
  if ($said -match 'Connected to |refused') { break }
}
$said | ForEach-Object { Write-Host $_ }
Write-Host ''
if ($said -match 'Connected to ') {
  Write-Host 'The runner agent is running as SYSTEM and starts again at every boot. Citadel can start schemes'' runners here now.' -ForegroundColor Green
} else {
  Write-Host 'It has not connected yet: the lines above say why (nothing above means it did not start).' -ForegroundColor Yellow
}
Write-Host ''
Write-Host "Its log:   Get-Content -Wait `"$log`""
Write-Host "Stop it:   Disable-ScheduledTask -TaskName '$task'; Stop-ScheduledTask -TaskName '$task'"
Write-Host "Remove it: Unregister-ScheduledTask -TaskName '$task' -Confirm:`$false; Remove-Item -Recurse -Force `"$dir`""
Write-Host '(Removing the agent leaves the pool folder C:\citadel-pool in place.)'
