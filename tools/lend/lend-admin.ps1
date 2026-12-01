<#
.SYNOPSIS
  The one administrator step of the lend paste (friends' PCs F8): Git for Windows, the CI runner agent, WSL 2 and the
  machine agent's task at boot, in one UAC prompt.

.DESCRIPTION
  tools/lend/lend.ps1 (the paste, in normal PowerShell) downloads this from Citadel and starts it with Run as
  administrator, then waits for it. Each install goes ahead even when one before it failed, so one Yes does all it can.
  It writes what happened to lend-admin.json in the agent's folder, which the paste reads and shows on the Connect page.
  Running it again updates what it installed: the runner agent's installer replaces its files, the boot task is made
  again from the logon task, and Git and WSL are left alone once they are there.

.PARAMETER CitadelUrl
  The machines address the paste was fetched from.

.PARAMETER Node
  The paste's portable node.exe: it goes first on PATH, so the runner agent's installer finds it.

.PARAMETER AgentDir
  The machine agent's folder (%USERPROFILE%\coordinator-agent of the person who pasted it).

.PARAMETER MachineToken
  This PC's machine token, for the runner agent.

.PARAMETER PersonSid
  The SID of whoever pasted it, who may start the test box's task (an administrator's login can answer the UAC prompt).

.PARAMETER Box
  Run inside a Windows test box Citadel made (F10), by its host's task: no WSL, and no test box of its own.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$CitadelUrl,
  [Parameter(Mandatory)][string]$Node,
  [Parameter(Mandatory)][string]$AgentDir,
  [Parameter(Mandatory)][string]$MachineToken,
  [string]$PersonSid,
  [switch]$Box
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$result = [ordered]@{ git = 'here'; runner = 'failed'; wsl = 'here'; boot = 'failed'; testbox = 'none'; restart = $false; why = [ordered]@{} }
$out = Join-Path $AgentDir 'lend-admin.json'
function Save { $result | ConvertTo-Json -Depth 3 | Set-Content -Encoding UTF8 $out }

try { Start-Transcript -Path (Join-Path $AgentDir 'lend-admin.log') -Force | Out-Null } catch { Write-Verbose 'no transcript' }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  $result.why.admin = 'it did not run as administrator'
  Save
  exit 1
}
$url = $CitadelUrl.TrimEnd('/')
$env:Path = "$(Split-Path $Node);$env:Path"

# 1. Git for Windows: the runners' bash steps need it, and the runner agent's installer refuses without it.
if (-not (Test-Path 'C:\Program Files\Git\bin\bash.exe')) {
  Write-Host 'Installing Git for Windows...'
  try {
    & winget.exe install --id Git.Git --exact --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE) { throw "winget ended with $LASTEXITCODE" }
    $result.git = 'installed'
  } catch {
    $result.git = 'failed'
    $result.why.git = "$_"
  }
}

# 2. The CI runner agent, as SYSTEM: its own installer, which replaces its files when it is there already.
Write-Host 'Installing the CI runner agent...'
$f = Join-Path $env:TEMP 'citadel-install-runner-agent.ps1'
try {
  Invoke-WebRequest "$url/ci-runner/install-runner-agent.ps1" -UseBasicParsing -OutFile $f
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -CitadelUrl $url -MachineToken $MachineToken
  if ($LASTEXITCODE) { throw 'its installer stopped: the lines above say why' }
  $result.runner = 'installed'
} catch {
  $result.why.runner = "$_"
}

# 3. WSL 2, only when it is missing: it is the one install that needs a restart.
$ErrorActionPreference = 'Continue' # wsl.exe's "not installed" words go to stderr, which Stop would turn into an end
& wsl.exe --version *> $null
$wslCode = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($wslCode -ne 0 -and -not $Box) {
  Write-Host 'Installing WSL 2...'
  & wsl.exe --install --no-distribution
  if ($LASTEXITCODE) {
    $result.wsl = 'failed'
    $result.why.wsl = "wsl --install ended with $LASTEXITCODE"
  } else {
    $result.wsl = 'installed'
    $result.restart = $true
  }
}

# 4. The machine agent's twin task at boot (F1): Windows lets only an administrator add one that runs before sign-in.
try {
  # Continue, so a line node writes to stderr is kept as text, not thrown (Windows PowerShell 5.1 with 2>&1).
  $ErrorActionPreference = 'Continue'
  # For its person, who pasted: the account that pressed Yes may be another one, an administrator's (Plot 12 ship review).
  $bootArgs = @((Join-Path $AgentDir 'machine-boot-task.mjs'), (Join-Path $AgentDir 'machine-agent.mjs'))
  if ($PersonSid -match '^S-1-(5-21|12-1)(-\d+)+$') { $bootArgs += @('--sid', $PersonSid) }
  $said = & $Node @bootArgs 2>&1 | ForEach-Object { "$_" }
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE) { throw "$said" }
  $result.boot = if ("$said" -match 'already there') { 'same' } elseif ("$said" -match '^Added') { 'added' } else { 'none' }
} catch {
  $result.why.boot = "$_"
}

# 5. The Windows test box's task (F10), on Pro, Enterprise or Education: it does nothing until its owner ticks the box on
# Citadel, so ticking it later needs no second admin prompt. It runs tools/win-test-box/box-host.ps1 as SYSTEM, from a
# folder only administrators may change, and its person may start it (the agent does when Citadel's word changes).
if (-not $Box) {
  try {
    $caption = (Get-CimInstance Win32_OperatingSystem).Caption
    if ($caption -notmatch 'Pro|Enterprise|Education') { $result.testbox = 'home' }
    else {
      # Program Files, where only administrators may make folders (anyone may in ProgramData, ahead of this step).
      $kit = Join-Path $env:ProgramFiles 'Citadel\test-box'
      $sid = if ($PersonSid -match '^S-1-(5-21|12-1)(-\d+)+$') { $PersonSid } else { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
      New-Item -ItemType Directory -Force (Join-Path $kit 'status') | Out-Null
      & icacls.exe $kit /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
      if ($LASTEXITCODE) { throw "icacls ended with $LASTEXITCODE" }
      # Its status file, which the agent reads as its person: read only, and only that folder (the box's password is in the kit).
      & icacls.exe $kit /grant "*${sid}:RX" | Out-Null
      & icacls.exe (Join-Path $kit 'status') /grant "*${sid}:(OI)(CI)RX" | Out-Null
      if ($LASTEXITCODE) { throw "icacls ended with $LASTEXITCODE" }
      foreach ($f in 'box-host.ps1', 'new-test-box.ps1', 'remove-test-box.ps1', 'guest-setup.ps1', 'stay-signed-in.ps1', 'add-scheme.ps1', 'screen-lock.ps1', 'gpu-host.ps1', 'gpu.ps1') {
        Invoke-WebRequest "$url/lend/test-box/$f" -UseBasicParsing -OutFile (Join-Path $kit $f)
      }
      $task = 'Citadel test box'
      $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$kit\box-host.ps1`" -AgentDir `"$AgentDir`""
      $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
      $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
      Register-ScheduledTask -Force -TaskName $task -Action $action -Principal $principal -Settings $settings -Trigger (New-ScheduledTaskTrigger -AtStartup) | Out-Null
      # Read and run for its person, on top of what Windows gives administrators and SYSTEM: they can start it, not change it.
      $svc = New-Object -ComObject Schedule.Service
      $svc.Connect()
      $t = $svc.GetFolder('\').GetTask($task)
      $sd = $t.GetSecurityDescriptor(4)
      if ($sd -notmatch [regex]::Escape(";;;$sid)")) { $t.SetSecurityDescriptor("$sd(A;;GRGX;;;$sid)", 0) }
      # The hourly look at the box's GPU (#2581): a new GPU driver's files reach the box's partition without a paste or a
      # restart, and a box that couldn't have one looks again. It does nothing on a PC with no box running. A daily trigger
      # repeating hourly: Windows PowerShell 5.1 has no plain "every hour, for ever".
      $gpuTask = 'Citadel test box GPU'
      $gpuAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$kit\box-host.ps1`" -AgentDir `"$AgentDir`" -GpuCheck"
      $hourly = New-ScheduledTaskTrigger -Daily -At '00:05'
      $hourly.Repetition = (New-ScheduledTaskTrigger -Once -At '00:05' -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 1)).Repetition
      $gpuSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
      Register-ScheduledTask -Force -TaskName $gpuTask -Action $gpuAction -Principal $principal -Settings $gpuSettings -Trigger $hourly | Out-Null
      # Now as well, so a box that is already running gets its GPU without waiting for the hour.
      Start-ScheduledTask -TaskName $gpuTask -ErrorAction SilentlyContinue
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$kit\box-host.ps1" -AgentDir $AgentDir -Init | Out-Null
      $result.testbox = 'ready'
    }
  } catch {
    $result.testbox = 'failed'
    $result.why.testbox = "$_"
  }
}

Save
try { Stop-Transcript | Out-Null } catch { Write-Verbose 'no transcript' }
Write-Host 'Done here: the PowerShell window you pasted in carries on.'
Start-Sleep -Seconds 3
