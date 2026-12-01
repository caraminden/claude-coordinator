<#
.SYNOPSIS
  Gives the test box a share of this PC's GPU (#1175): a Hyper-V GPU partition, with the GPU driver's
  files copied into the box. Run it again after every GPU driver update: that copies them again.

.DESCRIPTION
  Run on Cara's PC, in PowerShell as administrator. README.md beside this, "A GPU for jobs that ask".
  Inside the box the GPU stays off, so everything draws in software as before, until a job asks for
  it (the run-gpu task, gpu.ps1).
  1. Checks: the edition, Hyper-V, a GPU that Windows can partition, the box's settings. With
     -CheckOnly it stops here and changes nothing.
  2. Asks for the box's password (user citadel) to reach it over PowerShell Direct.
  3. Copies gpu.ps1 and add-scheme.ps1 into C:\citadel-box, and the driver's files into the box
     (C:\Windows\System32\HostDriverStore and System32). Refuses while a job has the GPU on.
  4. First time only, after asking: shuts the box down cleanly, gives it the GPU partition and starts
     it again (about 3 minutes; a job running on it then fails and is run again).
  5. Runs gpu.ps1 -Install in the box: the GPU off there, the run-gpu task in every workspace.
  GPU jobs' off switch is in Citadel, on the Machines page (Josh, 2026-11-19), not here.
  With -PasswordFile it runs unattended (#2581): box-host.ps1, the PC's SYSTEM task, gives a box Citadel made its GPU
  this way, with no questions; every step goes ahead. Its exit says how it went: 0 the box has its GPU, 2 this PC can't
  give it one (the "Stopped:" line says why), 3 not now (a GPU job is running in the box), 1 anything else.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\gpu-host.ps1 -CheckOnly
#>
# The box's password is a file the PC's SYSTEM task keeps where only administrators can read it (box-host.ps1), as
# new-test-box.ps1 made it: there is no stored SecureString to take instead.
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingPlainTextForPassword', 'PasswordFile')]
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingConvertToSecureStringWithPlainText', '')]
[CmdletBinding()]
param(
  [string]$Name = 'citadel-test-vm',
  # The most of each GPU resource (memory, encode, decode, compute) the partition asks for. GeForce
  # drivers aren't known to enforce it, so it's a request, not a cap (README.md).
  [ValidateRange(10, 100)][int]$SharePercent = 50,
  [switch]$CheckOnly,
  # The box's password, one line (box-host.ps1 keeps it in the kit as <name>.password.txt): unattended, see above.
  [string]$PasswordFile
)
$ErrorActionPreference = 'Stop'
function Say([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }
# 2: this PC can't give the box a GPU; 3: not now; 1: anything else (the exits, above).
function Stop-With([string]$Why, [int]$Code = 1) { Write-Host "`nStopped: $Why" -ForegroundColor Red; exit $Code }
# A question for whoever runs it; unattended, the answer is yes.
function Confirm-Step([string]$Question) { if ($PasswordFile) { return $true }; (Read-Host $Question) -match '^y' }

# The partitionable GPU: a PCI display device that Windows lists as partitionable, NVIDIA first if there are several.
# Returns its card and partition info, or nothing when none is.
function Find-PartitionGpu {
  # A partitionable GPU's name is its device path: \\?\PCI#VEN_..&DEV_..#<instance>#{guid}.
  $parts = @(if (Get-Command Get-VMHostPartitionableGpu -ErrorAction SilentlyContinue) { Get-VMHostPartitionableGpu } else { Get-VMPartitionableGpu })
  $cards = @(Get-CimInstance Win32_VideoController | Where-Object PNPDeviceID -like 'PCI\*' | Sort-Object { $_.PNPDeviceID -notlike 'PCI\VEN_10DE*' })
  $found = $null
  foreach ($c in $cards) {
    Write-Host "  GPU: $($c.Name), driver $($c.DriverVersion)$(if ($c.DriverDate) { ' of ' + $c.DriverDate.ToString('yyyy-MM-dd') })"
    $p = $parts | Where-Object { $_.Name.ToUpperInvariant().Contains(($c.PNPDeviceID -replace '\\', '#').ToUpperInvariant()) } | Select-Object -First 1
    if ($p -and -not $found) { $found = [pscustomobject]@{ Card = $c; Part = $p; Count = $parts.Count } }
  }
  if ($found) { $found } else { [pscustomobject]@{ Card = $null; Part = $null; Count = $parts.Count } }
}

# Why the GPU has no room for this box's partition, or nothing when it has: Windows splits it into PartitionCount shares
# (the RTX 5080 gave three), and each partition another VM holds of it takes one. An adapter added with no InstancePath
# takes the first partitionable GPU, so it counts as this one's.
function Get-NoRoom($Part, [string]$Name) {
  $of = [int]$Part.PartitionCount
  if ($of -le 0) { return }
  $held = @(Get-VM | Where-Object Name -ne $Name | ForEach-Object {
    $vm = $_.Name
    Get-VMGpuPartitionAdapter -VMName $vm -ErrorAction SilentlyContinue | Where-Object { -not $_.InstancePath -or $_.InstancePath -eq $Part.Name } | ForEach-Object { $vm }
  })
  if ($held.Count -ge $of) { "the GPU's $of partitions are all taken (by $(($held | Sort-Object -Unique) -join ', '))" }
}

# Shuts the box down cleanly, gives it its partition with these shares, and starts it again. When Hyper-V won't start it
# with the partition (more partitions than the GPU has room for), the partition comes off again and the box starts
# without one: a box that won't start is worse than one without a GPU.
function Set-BoxPartition([string]$Name, $Part, [hashtable]$Values, [bool]$Have) {
  # -Force still shuts Windows down in the box (apps get to close); -TurnOff would be the hard stop.
  Stop-VM -Name $Name -Force
  $until = (Get-Date).AddMinutes(6)
  while ((Get-VM -Name $Name).State -ne 'Off') {
    if ((Get-Date) -gt $until) { Stop-With "the box didn't shut down in 6 minutes. Look in its window (Hyper-V Manager, Connect), then run this again." }
    Start-Sleep -Seconds 5
  }
  Set-VM -Name $Name -GuestControlledCacheTypes $true -LowMemoryMappedIoSpace 3GB -HighMemoryMappedIoSpace 32GB
  if (-not $Have) { Add-VMGpuPartitionAdapter -VMName $Name -InstancePath $Part.Name }
  Set-VMGpuPartitionAdapter -VMName $Name @Values
  try { Start-VM -Name $Name }
  catch {
    $why = $_.Exception.Message
    if ($Have) { Stop-With "Hyper-V wouldn't start the box with its GPU partition: $why" }
    Remove-VMGpuPartitionAdapter -VMName $Name
    Start-VM -Name $Name
    Stop-With "Hyper-V wouldn't start the box with a GPU partition, so it runs without one: $($why -split "`n" | Select-Object -First 1)" 2
  }
}

# Tests load the functions above on their own: . .\gpu-host.ps1
if ($MyInvocation.InvocationName -eq '.') { return }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Stop-With 'run this in PowerShell as administrator (right-click, Run as administrator).' }

# ---------- 1. checks ----------
Say 'Checking this PC'
$os = Get-CimInstance Win32_OperatingSystem
Write-Host "  $($os.Caption), build $($os.BuildNumber)"
if ($os.Caption -notmatch 'Pro|Enterprise|Education') { Stop-With 'GPU partitioning needs Hyper-V, which needs Windows Pro, Enterprise or Education.' 2 }
if (-not (Get-Command Add-VMGpuPartitionAdapter -ErrorAction SilentlyContinue)) { Stop-With "Hyper-V's PowerShell module has no Add-VMGpuPartitionAdapter here, so this Windows can't partition a GPU." 2 }
$vm = Get-VM -Name $Name -ErrorAction SilentlyContinue
if (-not $vm) { Stop-With "there's no VM named '$Name' on this PC." }

$gpu = Find-PartitionGpu
$card = $gpu.Card; $part = $gpu.Part
if (-not $card) {
  # The first line is what a box's card shows (box-host.ps1).
  Stop-With @"
this PC's GPU driver doesn't offer partitioning (Windows lists $($gpu.Count) partitionable GPUs, none of them this PC's). Nothing was changed.
Microsoft's driver docs name a host-wide registry override for that (GpuVirtualizationFlags). It touches the GPU driver her games use, so it isn't in this script: ask on Citadel first.
"@ 2
}
Write-Host "  $($card.Name) can be partitioned ($($part.PartitionCount) partitions)"
if ($vm.DynamicMemoryEnabled) { Stop-With "the box has dynamic memory on; a GPU partition needs it off (new-test-box.ps1 turns it off)." 2 }
if ($vm.CheckpointType -ne 'Disabled') { Stop-With "the box has checkpoints on; a GPU partition needs them off: Set-VM -Name $Name -CheckpointType Disabled" 2 }
$have = Get-VMGpuPartitionAdapter -VMName $Name -ErrorAction SilentlyContinue
if (-not $have) {
  $full = Get-NoRoom $part $Name
  if ($full) { Stop-With "$full. Nothing was changed." 2 }
}
Write-Host "  The box: $($vm.State), $(if ($have) { 'has its GPU partition already, so this run copies only driver files the box lacks' } else { 'no GPU partition yet' })"

# The driver's files: whole driver-store folders go to the box's HostDriverStore, loose ones in
# System32 and SysWOW64 to the same place there. Its INF and kernel driver stay out: the box loads
# Microsoft's virtual render driver, not NVIDIA's kernel one.
$files = @(Get-CimInstance Win32_PnPSignedDriverCIMDataFile | Where-Object { $_.Antecedent.DeviceID -eq $card.PNPDeviceID } | ForEach-Object { $_.Dependent.Name })
$store = "$env:SystemRoot\System32\DriverStore\FileRepository\"
$folders = @($files | Where-Object { $_ -like "$store*" } | ForEach-Object { $store + ($_.Substring($store.Length) -split '\\')[0] } | Sort-Object -Unique)
$loose = @($files | Where-Object { $_ -notlike "$store*" -and (Split-Path $_) -in "$env:SystemRoot\System32", "$env:SystemRoot\SysWOW64" } | Where-Object { Test-Path $_ })
if (-not $folders) { Stop-With "Windows names none of $($card.Name)'s driver files in its driver store ($($files.Count) files in all), so there is nothing to copy. Nothing was changed." 2 }
$mb = [int]((Get-ChildItem $folders -Recurse -File | Measure-Object Length -Sum).Sum / 1MB)
Write-Host "  Driver files to copy: $($folders.Count) driver-store folder(s), $mb MB, and $($loose.Count) loose file(s)"

if ($CheckOnly) { Write-Host "`nThis PC can give the box its GPU. Nothing was changed." -ForegroundColor Green; exit 0 }

# ---------- 2. reach the box ----------
$cred = if ($PasswordFile) {
  if (-not (Test-Path $PasswordFile)) { Stop-With "the box's password file $PasswordFile is gone." }
  New-Object Management.Automation.PSCredential('citadel', (ConvertTo-SecureString (Get-Content $PasswordFile -Raw).Trim() -AsPlainText -Force))
} else { Get-Credential -UserName citadel -Message "The test box's password (user citadel, in your password manager)" }
function Connect-Box {
  if ((Get-VM -Name $Name).State -ne 'Running') { Start-VM -Name $Name }
  $until = (Get-Date).AddMinutes(6)
  while ($true) {
    try { return New-PSSession -VMName $Name -Credential $cred -ErrorAction Stop }
    catch {
      if ($_.Exception.Message -match 'password|credential|logon failure') { Stop-With "the box refused that password: $($_.Exception.Message)" }
      if ((Get-Date) -gt $until) { Stop-With "the box didn't answer over PowerShell Direct in 6 minutes: $($_.Exception.Message)" }
      Start-Sleep -Seconds 10
    }
  }
}
function Install-InBox($Session) {
  $r = Invoke-Command -Session $Session { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\citadel-box\gpu.ps1 -Install; $LASTEXITCODE }
  $r | Select-Object -SkipLast 1 | ForEach-Object { Write-Host "  $_" }
  if ($r[-1]) { Stop-With "gpu.ps1 -Install failed in the box (above)." }
}
# Restarts Windows in the box from inside (Restart-Computer), then waits until it has booted again and reconnects $s.
function Restart-Box {
  $boot = Invoke-Command -Session $script:s { (Get-CimInstance Win32_OperatingSystem).LastBootUpTime }
  Invoke-Command -Session $script:s { Restart-Computer -Force } -ErrorAction SilentlyContinue
  Remove-PSSession $script:s
  $until = (Get-Date).AddMinutes(8)
  while ($true) {
    Start-Sleep -Seconds 10
    # Connect-Box may still reach the old boot while Windows shuts down: only a new boot time counts.
    $script:s = Connect-Box
    $now = try { Invoke-Command -Session $script:s { (Get-CimInstance Win32_OperatingSystem).LastBootUpTime } -ErrorAction Stop } catch { $null }
    if ($now -and $now -ne $boot) { return }
    Remove-PSSession $script:s -ErrorAction SilentlyContinue
    if ((Get-Date) -gt $until) { Stop-With "the box didn't come back from its restart in 8 minutes. Look in its window (Hyper-V Manager, Connect), then run this again." }
  }
}
Say 'Reaching the box'
$s = Connect-Box
$guest, $boxAdmin = Invoke-Command -Session $s {
  (Get-CimInstance Win32_OperatingSystem).BuildNumber
  ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
if (-not $boxAdmin) { Stop-With "the session in the box isn't an administrator one, so it can't write System32. Nothing was changed." }
Write-Host "  The box runs build $guest; this PC runs $($os.BuildNumber)"
if ("$guest" -ne "$($os.BuildNumber)") { Write-Host "  (Microsoft's docs allow different builds; a community guide has seen blue screens from a mismatch. If the box crashes after this, that's the first suspect.)" }

# ---------- 3. copy ----------
Say 'Copying gpu.ps1 and add-scheme.ps1 into C:\citadel-box'
Copy-Item -ToSession $s -Path "$PSScriptRoot\gpu.ps1", "$PSScriptRoot\add-scheme.ps1" -Destination 'C:\citadel-box\' -Force
if ($have) {
  # Off unless a job is asking; a job's driver files are in use until it ends.
  Install-InBox $s
  $on = Invoke-Command -Session $s { @(Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -notlike 'Microsoft *' -and $_.Status -eq 'OK' }).Count }
  if ($on) { Stop-With 'a job on the box has the GPU on right now, so its driver files are in use. Run this again in a few minutes.' 3 }
}
Say "Copying the driver's files into the box ($mb MB; a few minutes)"
$names = @($folders | ForEach-Object { Split-Path $_ -Leaf })
$repo = 'C:\Windows\System32\HostDriverStore\FileRepository'
Invoke-Command -Session $s {
  New-Item -ItemType Directory -Force $using:repo | Out-Null
  # Folders from an older driver go; in the current ones, a file missing or of another size (a copy that stopped) is copied below.
  Get-ChildItem $using:repo -Directory | Where-Object Name -notin $using:names | Remove-Item -Recurse -Force
}
# File by file, skipping one the box has at the same size: a folder's name pins the driver version, so that file is
# this driver's already. The box keeps some open once it has booted with the partition, even with the GPU off
# (nvgpucomp64.dll, #1175's second run), so copying everything again would fail on them.
$targets = @($folders | ForEach-Object { $root = Split-Path $_; Get-ChildItem $_ -Recurse -File | ForEach-Object { [pscustomobject]@{ From = $_.FullName; To = "$repo\" + $_.FullName.Substring($root.Length + 1); Length = $_.Length } } }) +
  @($loose | ForEach-Object { [pscustomobject]@{ From = $_; To = $_; Length = (Get-Item $_).Length } })
$paths = @($targets.To)
$there = Invoke-Command -Session $s { $h = @{}; foreach ($p in $using:paths) { $i = Get-Item -LiteralPath $p -ErrorAction SilentlyContinue; if ($i) { $h[$p] = $i.Length } }; $h }
$todo = @($targets | Where-Object { $there[$_.To] -ne $_.Length })
Write-Host "  $($targets.Count - $todo.Count) of $($targets.Count) file(s) already there; copying $($todo.Count)"
$dirs = @($todo | ForEach-Object { Split-Path $_.To } | Sort-Object -Unique)
Invoke-Command -Session $s { $using:dirs | ForEach-Object { New-Item -ItemType Directory -Force $_ | Out-Null } }
# A file the box holds open frees on a restart: from inside the box, never Restart-VM (README, Day to day: a hard reset).
$restarted = $false
foreach ($t in $todo) {
  try { Copy-Item -ToSession $s -Path $t.From -Destination $t.To -Force; continue }
  catch { $why = $_.Exception.Message }
  if ($restarted) { Stop-With "copying $($t.To) failed again after a restart: $why" }
  Write-Host "  copying $($t.To) failed: $why"
  Write-Host '  If the file is in use, restarting the box from inside it frees it: Windows shuts down cleanly and starts again, about 3 minutes.'
  Write-Host '  A CI job or minion job running on it now fails and is run again.'
  if (-not (Confirm-Step '  Restart the box and try again? (y/n)')) { Stop-With 'you said no. Run this again once nothing in the box holds the file.' }
  Restart-Box
  $restarted = $true
  try { Copy-Item -ToSession $s -Path $t.From -Destination $t.To -Force }
  catch { Stop-With "copying $($t.To) failed again after a restart: $($_.Exception.Message)" }
}
Write-Host "  driver files copied"

# ---------- 4. the partition: added the first time, and its share set whenever it isn't ours ----------
# Max and optimal at the share; min at 1%, so a driver that did honour it reserves next to nothing.
# [decimal]: the encode maximum is 2^64-1, past what a double holds exactly; Max's 1 is [decimal] too, or
# PowerShell picks Max(int, int) and the 2^64/100 minimum overflows it (#1175, the first run on her PC).
$values = @{}
foreach ($k in 'VRAM', 'Encode', 'Decode', 'Compute') {
  $max = [decimal]$part."MaxPartition$k"
  $values["MinPartition$k"] = [uint64][Math]::Max([decimal]1, [Math]::Floor($max / 100))
  $values["MaxPartition$k"] = [uint64][Math]::Floor($max * $SharePercent / 100)
  $values["OptimalPartition$k"] = $values["MaxPartition$k"]
}
# A run that stopped after adding the partition (or a new -SharePercent) leaves values that aren't these: set them again.
$mine = $have -and [uint64]$have.MaxPartitionVRAM -eq $values.MaxPartitionVRAM -and [uint64]$have.MaxPartitionEncode -eq $values.MaxPartitionEncode
if (-not $mine) {
  Say 'Giving the box its GPU partition'
  Write-Host '  This shuts the box down cleanly, changes its settings and starts it again: about 3 minutes.'
  Write-Host '  A CI job or minion job running on it now fails and is run again.'
  if (-not (Confirm-Step '  Go on? (y/n)')) { Stop-With 'you said no. The driver files are in the box; nothing else changed.' }
  Remove-PSSession $s
  Set-BoxPartition $Name $part $values ([bool]$have)
  Write-Host "  partition set: up to $SharePercent% of $($card.Name)"
  $s = Connect-Box
}

# ---------- 5. off in the box until a job asks ----------
Say 'Setting the switch up in the box'
Install-InBox $s
Remove-PSSession $s
# box-host.ps1 reads this line for the box's card.
Write-Host "`nDone: the box has its share of $($card.Name)." -ForegroundColor Green
