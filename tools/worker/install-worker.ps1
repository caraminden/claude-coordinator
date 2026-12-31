<#
.SYNOPSIS
  Makes this Windows PC run its owner's Citadel minions, in a WSL distro of its own (citadel-workers).

.DESCRIPTION
  Citadel Build 7. The PC's machine agent runs it when its owner presses Set up on Minion turns (public/role-setup-agent.mjs),
  with this PC's token in CC_MACHINE_TOKEN; an agent from before shows the whole command to paste. It runs in a normal
  PowerShell, as the person whose PC it is: WSL distros and the task below are each person's own. Running it
  again updates the worker and keeps its sign-ins. It:
    1. installs the distro citadel-workers (Ubuntu 24.04), if it isn't there;
    2. turns systemd-timesyncd off in it before anything else: one distro's timesyncd skews the clock every distro on
       this PC shares, CI's included (#542);
    3. runs install-worker.sh in it: no Windows drives or programs reachable from there, podman, the worker and its caps;
    4. registers the task "Citadel minion workers", which holds that distro up from your logon on.
  It changes no other distro, and never restarts WSL or the PC. Signing out of Windows stops the worker until you sign in again.
  Remove all of it:  wsl --unregister citadel-workers; Unregister-ScheduledTask 'Citadel minion workers'
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^https?://[A-Za-z0-9.:-]+/?$')][string]$Url,
  # Each cap left out is sized from the PC there (#2250: citadel-worker caps); PowerShell checks only a value given.
  [ValidateRange(1, 64)][int]$Workers = 0,
  [ValidateRange(1, 1024)][int]$Threads = 0,
  [ValidateRange(2, 4096)][int]$MemoryGB = 0,
  [ValidateRange(20, 99999)][int]$DiskGB = 0
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$distro = 'citadel-workers'
$task = 'Citadel minion workers'
$wsl = "$env:SystemRoot\System32\wsl.exe"
$Url = $Url.TrimEnd('/')

function Stop-With([string]$Why) {
  Write-Host "install-worker: $Why" -ForegroundColor Red
  exit 1
}

# The distros' names: wsl.exe prints UTF-16.
function Get-Distro {
  @(& $wsl -l -q | ForEach-Object { ($_ -replace "`0", '').Trim() } | Where-Object { $_ })
}

$token = "$env:CC_MACHINE_TOKEN".Trim()
if ($token -notmatch '^ccm_[0-9]+_[A-Za-z0-9_-]{43}$') { Stop-With 'No machine token in CC_MACHINE_TOKEN: copy the whole command from the Machines page.' }
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($me.User.Value -eq 'S-1-5-18') { Stop-With 'Run this as the person whose PC it is, not as SYSTEM.' }
$signedIn = (Get-CimInstance Win32_ComputerSystem).UserName
if ($signedIn -and $signedIn -ne $me.Name) { Stop-With "This window runs as $($me.Name), but $signedIn is signed in, and WSL distros are each person's own. Open a normal PowerShell (not Run as administrator)." }

# 1. WSL and the distro.
$hasWsl = Test-Path $wsl
if ($hasWsl) {
  & $wsl --version | Out-Null
  $hasWsl = $LASTEXITCODE -eq 0
}
if (-not $hasWsl) { Stop-With "WSL 2 isn't installed here. In PowerShell as administrator run:  wsl --install --no-distribution  then restart the PC and run this again." }
if ((Get-Distro) -notcontains $distro) {
  Write-Host "Installing the distro $distro (about 1 GB)..."
  # Continue: with 2>&1, Windows PowerShell 5.1's Stop would throw on wsl.exe's first line to stderr.
  $ErrorActionPreference = 'Continue'
  $lines = @(& $wsl --install Ubuntu-24.04 --name $distro --no-launch 2>&1 | ForEach-Object { "$_" -replace "`0", '' } | Where-Object { $_.Trim() } | ForEach-Object { Write-Host $_; $_.Trim() })
  $ErrorActionPreference = 'Stop'
  if ((Get-Distro) -notcontains $distro) {
    # WSL's own words, its error code first: Citadel keeps only the start of a long reason. Windows' language changes the words, not the code.
    $code = "$($lines | ForEach-Object { if ($_ -match '\bWsl/\S+') { $Matches[0] } } | Select-Object -Last 1)"
    $words = (@($lines | Where-Object { $_ -notmatch '^\[[=\s]' -and -not ($code -and $_.Contains($code)) } | Select-Object -Last 4 | ForEach-Object { $_.Substring(0, [Math]::Min(120, $_.Length)) }) -join ' ')
    $said = (@($code, $words) | Where-Object { $_ }) -join ': '
    $said = if ($said) { " WSL said: $($said.Substring(0, [Math]::Min(360, $said.Length)))" } else { ' WSL gave no reason.' }
    if ($code -match 'HCS_E_HYPERV_NOT_INSTALLED') { Stop-With "WSL 2 can't start: virtualization is off. In PowerShell as administrator run:  wsl --install --no-distribution  then restart the PC and run this again. If it still fails, turn virtualization on in the PC's firmware (BIOS).$said" }
    # A WSL too old for --name refuses it by name.
    if ("$lines" -match '(?<!\S)--name\b') { Stop-With "This WSL is too old to name a distro:  wsl --update  then run this again.$said" }
    Stop-With "The distro did not install.$said"
  }
  # A sparse disk gives back what it frees (friends' PCs F3), set now while it has never started. Only WSL 3.0.2 and later
  # take it safely; older ones want --allow-unsafe (a corruption risk), so they keep a disk that only grows.
  $ver = (& $wsl --version | ForEach-Object { $_ -replace "`0", '' } | Select-String '(\d+)\.(\d+)\.(\d+)' | Select-Object -First 1).Matches
  if ($ver -and [version]"$($ver[0].Groups[1]).$($ver[0].Groups[2]).$($ver[0].Groups[3])" -ge [version]'3.0.2') {
    & $wsl --manage $distro --set-sparse true
    if ($LASTEXITCODE -ne 0) { Write-Host "Could not make $distro's disk sparse; it works the same, its disk just doesn't shrink." }
  }
}

# 2. The clock, before anything else in there: masked as systemctl does it, which here works while systemd is still starting.
# No double quotes in what goes to wsl.exe: Windows PowerShell 5.1 passes them on unescaped.
& $wsl -d $distro -u root --exec /bin/sh -c 'ln -sf /dev/null /etc/systemd/system/systemd-timesyncd.service && { systemctl stop systemd-timesyncd 2>/dev/null; true; }'
if ($LASTEXITCODE -ne 0) { Stop-With "Could not turn systemd-timesyncd off in $distro, so nothing else was done there." }

# 3. The worker. Twice at most: the first run writes /etc/wsl.conf, which takes at the distro's next start.
$get = 'command -v curl >/dev/null || { apt-get update -q && apt-get install -y -q curl ca-certificates; }; curl -fsSL -o /root/install-worker.sh ' + "$Url/worker-setup/install-worker.sh"
& $wsl -d $distro -u root --exec /bin/sh -c $get
if ($LASTEXITCODE -ne 0) { Stop-With "The distro could not download $Url/worker-setup/install-worker.sh." }
# The token goes in on standard input, never on a command line other programs can read.
$caps = (@(@('--workers', $Workers), @('--threads', $Threads), @('--memory', $MemoryGB), @('--disk', $DiskGB)) | Where-Object { $_[1] -gt 0 } | ForEach-Object { "$($_[0]) $($_[1])" }) -join ' '
$run = 'read -r t; export CC_MACHINE_TOKEN=$(printf %s $t | tr -cd A-Za-z0-9_-); exec bash /root/install-worker.sh ' + "$Url $caps </dev/null"
$ended = 10
foreach ($try in 1, 2) {
  $token | & $wsl -d $distro -u root --exec /bin/sh -c $run
  $ended = $LASTEXITCODE
  if ($ended -ne 10) { break }
  & $wsl --terminate $distro | Out-Null
}
if ($ended -ne 0) { Stop-With "The worker's setup did not finish: the lines above say why. Running the same command again carries on from there." }

# 4. Held up from logon on: WSL stops a distro soon after the last Windows program using it ends.
$who = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless `"$wsl`" -d $distro -u root --exec /bin/sleep infinity"
$triggers = (New-ScheduledTaskTrigger -AtLogOn -User $who), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650))
$principal = New-ScheduledTaskPrincipal -UserId $who -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -MultipleInstances IgnoreNew
$admin = 'In PowerShell as administrator run: '
try {
  Register-ScheduledTask -Force -TaskName $task -Action $action -Trigger $triggers -Principal $principal -Settings $settings | Out-Null
  Start-ScheduledTask -TaskName $task
} catch {
  # A task made from an admin PowerShell is only an administrator's to change. By the error's code: its words are in Windows' language.
  if ("$($_.FullyQualifiedErrorId)" -notmatch '0x80070005') { throw }
  $have = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $have) { throw }
  $does = @($have.Actions)
  if ($does.Count -ne 1 -or $does[0].Execute -ne $action.Execute -or $does[0].Arguments -ne $action.Arguments -or $have.Principal.UserId -notin @($who, $env:USERNAME) -or $have.State -eq 'Disabled') {
    Stop-With "The task '$task' was made as administrator and isn't set up right. $admin Unregister-ScheduledTask -TaskName '$task' -Confirm:`$false  then press Set up again."
  }
  Write-Host "The task '$task', made as administrator, is already right: kept as it is."
  if ($have.State -ne 'Running') {
    try { Start-ScheduledTask -TaskName $task }
    catch {
      if ("$($_.FullyQualifiedErrorId)" -notmatch '0x80070005') { throw }
      Stop-With "The task '$task' is right, but only an administrator can start it. $admin Start-ScheduledTask -TaskName '$task'  then press Set up again."
    }
  }
}
Write-Host "The task '$task' keeps it running while you are signed in to Windows."
