<#
.SYNOPSIS
  Makes the Windows test box on this PC what Citadel wants it to be (friends' PCs F10): run, save or off. Runs as SYSTEM
  from the task "Citadel test box", which the lend paste's admin step registers (tools/lend/lend-admin.ps1) and the
  machine agent starts (public/machine-testbox-agent.mjs) when Citadel's word changes. Plain ASCII, for Windows
  PowerShell 5.1.

.DESCRIPTION
  The agent, which runs as its person, writes what Citadel wants to test-box-want.json in its folder; this reads it,
  checks every value, and does it, writing where the box stands to test-box-status.json beside it for the agent to send:
  - run: turns Hyper-V on if it is off (then the PC needs a restart: needs-restart), finds the Windows 11 ISO in its
    person's Downloads (needs-iso until it's there), builds the box with new-test-box.ps1, starts it, and joins it to
    Citadel by running the lend paste inside it over PowerShell Direct with a join code Citadel made for the box's row.
  - save: Save-VM, which frees its memory (Stop-VM when Hyper-V refuses, as it can for a box with a GPU partition).
  - off: remove-test-box.ps1 -Force: the VM and its disk go.
  It goes over the want file again after each change, so a word that changed while it built is seen before it ends.
  A running box also gets its share of this PC's GPU when the GPU can be partitioned (#2581, Sync-BoxGpu): gpu-host.ps1,
  unattended. Its card says so, or why not.

.PARAMETER AgentDir
  The machine agent's folder (%USERPROFILE%\coordinator-agent of the person who lent the PC).

.PARAMETER Init
  Only write the first status (none), as the admin step does once the task is registered.

.PARAMETER GpuCheck
  The hourly look the admin step registers as the task "Citadel test box GPU": while the box runs, give it its GPU, or
  copy a new GPU driver's files into it, when this PC's driver has changed since the last copy. Before that, it brings
  the kit up to date with Citadel (#2584, Update-Kit) and registers again a kit task that is missing or from an older
  kit. Its person's agent starts it early too, when Citadel's kit is newer than this PC's.

.PARAMETER CitadelUrl
  With -Init, from the admin step: the address this PC was lent with, kept in the kit's own kit.json for the updates.

.PARAMETER PersonSid
  With -Init, from the admin step: the account of the person who lent the PC, who may start the box's task.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$AgentDir,
  [switch]$Init,
  [switch]$GpuCheck,
  [string]$CitadelUrl,
  [string]$PersonSid
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$kit = $PSScriptRoot
# Its status goes in the kit's own folder, which its person may read but not change (lend-admin.ps1), never into theirs.
$statusFile = Join-Path $kit 'status\test-box-status.json'
$wantFile = Join-Path $AgentDir 'test-box-want.json'
# The VM this made, so an off still finds it once the want file no longer names it, and whether Windows' setup in it finished.
$madeFile = Join-Path $kit 'box.json'
# The relay to Citadel this PC keeps for the box (Set-BoxRelay): where it listens, and its firewall rule's name.
$relayFile = Join-Path $kit 'relay.json'
$relayRule = 'CitadelTestBoxRelay'
# What Sync-BoxGpu last did, and for which drivers: it runs gpu-host.ps1 again only when they change, or after a while.
$gpuFile = Join-Path $kit 'gpu.json'
# Where Citadel is and whose PC this is, as the admin step said (-Init): in the kit, which only administrators and SYSTEM
# change, never the want file, which its person writes and could point at a server of their own.
$kitConf = Join-Path $kit 'kit.json'
# Where the kit's own update stands, for the agent to send beside the box's status (Update-Kit).
$kitStatusFile = Join-Path $kit 'status\kit-status.json'
$boxTask = 'Citadel test box'
$gpuTask = 'Citadel test box GPU'

function Write-Status([string]$State, [string]$Text) {
  $s = [ordered]@{ state = $State; text = $Text; at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress
  Set-Content -Path "$statusFile.tmp" -Value $s -Encoding UTF8
  Move-Item -Force "$statusFile.tmp" $statusFile
  Write-Host "[$State] $Text"
}

# The want file is its person's to write, so nothing in it reaches a command unchecked.
function Read-Want {
  try { $w = Get-Content $wantFile -Raw | ConvertFrom-Json } catch { return $null }
  if ($w.want -notin 'run', 'save', 'off') { return $null }
  $name = if ("$($w.name)" -match '^[a-z0-9][a-z0-9-]{0,29}$') { "$($w.name)" } else { $null }
  if ($w.want -ne 'off' -and -not $name) { return $null }
  $code = if ("$($w.code)" -match '^cj_[2-9A-HJ-NP-Z]{12}$') { "$($w.code)" } else { $null }
  $url = if ("$($w.url)" -match '^https?://[A-Za-z0-9.:-]+$') { "$($w.url)" } else { $null }
  [pscustomobject]@{ want = $w.want; name = $name; code = $code; url = $url; raw = (Get-Content $wantFile -Raw) }
}

function Get-Made { try { "$((Get-Content $madeFile -Raw | ConvertFrom-Json).name)" } catch { '' } }

function Set-Made([string]$Name, [bool]$Setup) {
  @{ name = $Name; setup = $Setup } | ConvertTo-Json -Compress | Set-Content -Encoding ASCII "$madeFile.tmp"
  Move-Item -Force "$madeFile.tmp" $madeFile
}

# Whether the box's Windows setup finished: $false from the start of its build until new-test-box.ps1 says so, $null when
# box.json is from before it kept this and the last status doesn't say the box was running (#2792).
function Get-Setup {
  $setup = try { (Get-Content $madeFile -Raw -ErrorAction Stop | ConvertFrom-Json).setup } catch { $null }
  if ($null -ne $setup) { return [bool]$setup }
  $last = try { (Get-Content $statusFile -Raw -ErrorAction Stop | ConvertFrom-Json).state } catch { '' }
  if ($last -eq 'running') { $true } else { $null }
}

# The box's VM, if it is there. This script starts and saves it as its person's manners say; Windows starting it at boot,
# as new-test-box.ps1 sets it, would skip those, so that goes off whenever it is found.
function Get-Box([string]$Name) {
  $vm = Get-VM -Name $Name -ErrorAction SilentlyContinue
  if ($vm -and $vm.AutomaticStartAction -ne 'Nothing') {
    try { Set-VM -VM $vm -AutomaticStartAction Nothing } catch { Write-Host "  could not stop Windows starting the box at boot: $_" }
  }
  $vm
}

function Get-BoxCred([string]$Name) {
  $f = Join-Path $kit "$Name.password.txt"
  if (-not (Test-Path $f)) { return $null }
  New-Object Management.Automation.PSCredential('citadel', (ConvertTo-SecureString (Get-Content $f -Raw).Trim() -AsPlainText -Force))
}

# Whether the box's own machine agent is there, which the lend paste inside it adds.
function Test-Joined([string]$Name) {
  $cred = Get-BoxCred $Name
  if (-not $cred) { return $false }
  try { [bool](Invoke-Command -VMName $Name -Credential $cred -ErrorAction Stop -ScriptBlock { Get-ScheduledTask -TaskName 'Coordinator agent (*)' -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -notmatch ' at boot$' } }) } catch { $false }
}

# The box's sign-in answers over PowerShell Direct once it has booted: up to about 3 minutes.
$badPassword = "This PC's saved password for the box doesn't work in it: was it changed inside the box? The README's `"The box's password changed`" gives this PC the new one. Citadel tries again in 30 minutes."
# False only when the box refuses the saved password (Cara, 2026-12-01, changed it in the box); a box still booting passes.
function Test-BoxCred([string]$Name) {
  $cred = Get-BoxCred $Name
  if (-not $cred) { return $true }
  try { Invoke-Command -VMName $Name -Credential $cred -ErrorAction Stop -ScriptBlock { 1 } | Out-Null; $true } catch { "$_" -notmatch 'credential is invalid' }
}

function Wait-Box([string]$Name) {
  $cred = Get-BoxCred $Name
  if (-not $cred) { return }
  foreach ($i in 1..18) {
    try { Invoke-Command -VMName $Name -Credential $cred -ErrorAction Stop -ScriptBlock { 1 } | Out-Null; return } catch { Start-Sleep -Seconds 10 }
  }
}

# Citadel through this PC (Cara, 2026-11-30, picked "Relay via the PC": "I dont think we need anything on the net other
# than citadel"). The box has no Tailscale, and Hyper-V's NAT doesn't carry its traffic into the tailnet (#2388's run: the
# name resolved, the connection didn't), so this PC relays Citadel's one port from its own address on the box's switch
# (netsh portproxy, which Windows' IP Helper service runs), and the box's hosts file points Citadel's name there. The
# switch's address changes when the PC restarts, so each start of the box sets it again. True when it is in place.
function Set-BoxRelay([string]$Name, [string]$Url) {
  $cred = Get-BoxCred $Name
  if (-not $cred) { return $false }
  $u = [Uri]$Url
  # shortcut: a Citadel address that is an IP can't be pointed elsewhere by the hosts file; MACHINES_URL is a name.
  if ("$($u.HostNameType)" -ne 'Dns') { Write-Host "  Citadel's address $($u.Host) is not a name, so the box can't be pointed at the relay"; return $false }
  $port = $u.Port
  $ip = try { [Net.Dns]::GetHostAddresses($u.Host) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1 } catch { $null }
  if (-not $ip) { Write-Host "  this PC can't resolve $($u.Host): is Tailscale on here?"; return $false }
  $alias = "vEthernet ($(@(Get-VMNetworkAdapter -VMName $Name)[0].SwitchName))"
  $listen = (Get-NetIPAddress -InterfaceAlias $alias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1).IPAddress
  if (-not $listen) { Write-Host "  this PC has no address on $alias, the box's switch"; return $false }
  try {
    Remove-BoxRelay
    Set-Service iphlpsvc -StartupType Automatic
    Start-Service iphlpsvc
    & netsh.exe interface portproxy add v4tov4 listenaddress=$listen listenport=$port connectaddress=$ip connectport=$port | Out-Null
    if ($LASTEXITCODE) { throw "netsh portproxy add ended with $LASTEXITCODE" }
    @{ listen = $listen; port = $port } | ConvertTo-Json -Compress | Set-Content $relayFile -Encoding ASCII
    New-NetFirewallRule -Name $relayRule -DisplayName 'Citadel test box relay' -Direction Inbound -Action Allow -Protocol TCP -LocalAddress $listen -LocalPort $port -InterfaceAlias $alias -Profile Any | Out-Null
    Invoke-Command -VMName $Name -Credential $cred -ErrorAction Stop -ArgumentList $listen, $u.Host -ScriptBlock {
      param($ip, $h)
      $f = "$env:SystemRoot\System32\drivers\etc\hosts"
      $keep = @(Get-Content $f -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch '# citadel$' })
      Set-Content $f -Encoding ASCII -Value ($keep + "$ip $h # citadel")
      ipconfig /flushdns | Out-Null
    }
    Write-Host "  relaying $($u.Host):$port for the box from $($listen):$port to $($ip):$port"
    $true
  } catch {
    Write-Host "  the relay to Citadel: $_"
    $false
  }
}

# The relay's port proxy and firewall rule, as Set-BoxRelay recorded them: before a new one, and when the box goes.
function Remove-BoxRelay {
  Remove-NetFirewallRule -Name $relayRule -ErrorAction SilentlyContinue
  $r = try { Get-Content $relayFile -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $null }
  if ($r) { & netsh.exe interface portproxy delete v4tov4 listenaddress=$($r.listen) listenport=$($r.port) | Out-Null }
  Remove-Item $relayFile -ErrorAction SilentlyContinue
}

# A disk left by a build that stopped partway: Hyper-V's folder, under the name only this script gives its box.
function Remove-LeftDisk([string]$Name) {
  $vhd = Join-Path (Get-VMHost).VirtualHardDiskPath "$Name.vhdx"
  if (-not (Test-Path $vhd)) { return }
  Dismount-VHD -Path $vhd -ErrorAction SilentlyContinue
  Remove-Item -Force $vhd
  Write-Host "  removed the disk a stopped build left: $vhd"
}

# Each of this PC's GPUs with its driver's version: a change means the box's copies of the driver's files are stale.
function Get-GpuDrivers { (@(Get-CimInstance Win32_VideoController | Where-Object PNPDeviceID -like 'PCI\*' | ForEach-Object { "$($_.PNPDeviceID)=$($_.DriverVersion)" }) | Sort-Object) -join ';' }

# The box's share of this PC's GPU (#2581; Cara, 2026-12-01: "fix our machine setup so it gets everything it needs
# automatically, without shell commands"): gpu-host.ps1 run unattended gives the box its partition, copies the driver's
# files and gpu.ps1 in, and sets gpu.ps1 up there, the GPU off until a job asks. Once the box has it, the runner agent in
# the box reports the GPU to Citadel. It runs again when this PC's GPU driver changes (its files in the box are copies), a
# day after "can't" (another box may have freed a partition), 6 hours after a failure, and at once after "not now".
# $State is the status shown while it works. Returns the sentence the box's card adds.
function Sync-BoxGpu([string]$Name, [string]$State) {
  $gpuHost = Join-Path $kit 'gpu-host.ps1'
  if (-not (Test-Path $gpuHost)) { return '' }
  $drivers = Get-GpuDrivers
  $was = try { Get-Content $gpuFile -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $null }
  $hours = if ($was) { try { ((Get-Date).ToUniversalTime() - ([datetime]$was.at).ToUniversalTime()).TotalHours } catch { 1e6 } } else { 1e6 }
  $fresh = $was -and $was.name -eq $Name -and $was.drivers -eq $drivers -and (
    $was.state -eq 'on' -or ($was.state -eq 'cannot' -and $hours -lt 24) -or ($was.state -eq 'failed' -and $hours -lt 6))
  if (-not $fresh) {
    $pw = Join-Path $kit "$Name.password.txt"
    Write-Status $State "Giving the box its share of this PC's GPU: a few minutes, and it may restart once."
    # Continue: under Stop, Windows PowerShell 5.1 throws on the first stderr line 2>&1 merges (lend-admin.ps1 says the
    # same), so a gpu-host.ps1 that died would take this run down before the box joins, instead of reading as failed.
    $ErrorActionPreference = 'Continue'
    try {
      $said = @(& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $gpuHost -Name $Name -PasswordFile $pw 2>&1 | ForEach-Object { "$_" })
      $code = $LASTEXITCODE
    } catch {
      $said = @("Stopped: $($_.Exception.Message)")
      $code = 1
    } finally { $ErrorActionPreference = 'Stop' }
    # A gpu-host.ps1 that died with an error has no Stopped: line: its error's first line says why.
    if ($code -and -not ($said -match '^Stopped: ')) { $said += "Stopped: $(@($said | Where-Object { $_.Trim() }) | Select-Object -Last 1)" }
    $said | Write-Host
    $why = "$(($said | Where-Object { $_ -match '^Stopped: ' } | Select-Object -Last 1) -replace '^Stopped: ', '')"
    if ($why.Length -gt 200) { $why = $why.Substring(0, 197) + '...' }
    $card = "$(($said | Where-Object { $_ -match '^Done: the box has its share of .+\.$' } | Select-Object -Last 1) -replace '^Done: the box has its share of (.+)\.$', '$1')"
    $state = switch ($code) { 0 { 'on' } 2 { 'cannot' } 3 { 'later' } default { 'failed' } }
    $was = [pscustomobject]@{ name = $Name; drivers = $drivers; state = $state; card = $card; why = $why; at = (Get-Date).ToUniversalTime().ToString('o') }
    $was | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 $gpuFile
  }
  $why = "$($was.why)".TrimEnd('.')
  switch ($was.state) {
    'on' { " It has a share of this PC's $(if ($was.card) { $was.card } else { 'GPU' }) for GPU jobs." }
    'cannot' { " It has no GPU: $why." }
    'later' { " A GPU job is running in it, so this PC's new GPU driver reaches it within the hour." }
    default { " Giving it this PC's GPU failed ($why); it tries again in 6 hours." }
  }
}

function Find-Iso {
  $downloads = Join-Path (Split-Path $AgentDir -Parent) 'Downloads'
  Get-ChildItem -Path $kit, $downloads -Filter '*.iso' -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'win.*11|11.*win' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

# new-test-box.ps1, which makes the box, or finds it there and waits for its Windows setup to finish; it never makes one
# again. True once that setup is done; else the status says why not.
function Invoke-NewTestBox([string]$Name, [string[]]$More = @()) {
  $said = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $kit 'new-test-box.ps1') -Name $Name @More 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  $said | Write-Host
  $vm = Get-Box $Name
  if (-not $code) { Set-Made $Name $true; return $true }
  $why = ($said | Where-Object { $_ -match '^Stopped: ' } | Select-Object -Last 1) -replace '^Stopped: ', ''
  if (-not $why) { $why = "new-test-box.ps1 stopped; its log is in $kit" }
  if ($vm) {
    # A retry only waits: a guest-setup.ps1 that hit an error, or was cut off by a restart, isn't run again from here.
    Write-Status 'failed' "The box's Windows setup didn't finish. Citadel looks again in 30 minutes; if it stays like this, untick the test box and tick it again for a new one. $why"
    return $false
  }
  try { Remove-LeftDisk $Name } catch { Write-Host "  could not remove the stopped build's disk: $_" }
  Remove-Item $madeFile -ErrorAction SilentlyContinue
  Write-Status 'failed' "The box was not made: $why"
  $false
}

function Invoke-Run($w) {
  $name = $w.name
  $vm = Get-Box $name
  if (-not $vm) {
    $hv = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All
    if ($hv.State -ne 'Enabled' -or -not (Get-Command New-VM -ErrorAction SilentlyContinue)) {
      if ($hv.State -eq 'Disabled') {
        try { Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart | Out-Null }
        catch { Write-Status 'cannot' "Windows would not turn Hyper-V on: $($_.Exception.Message). Virtualization may be off in this PC's firmware (BIOS) settings."; return }
      }
      Write-Status 'needs-restart' 'Hyper-V is on now. Restart this PC when it suits you: the box is made after that by itself.'
      return
    }
    $iso = Find-Iso
    if (-not $iso) {
      Write-Status 'needs-iso' "Download the Windows 11 disk image (ISO) from Microsoft's Windows 11 download page into Downloads: the box is made as soon as it is there."
      return
    }
    Set-Made $name $false
    Remove-LeftDisk $name
    Write-Status 'building' "Making the box from $($iso.Name): 30 to 60 minutes, nothing to do meanwhile."
    # Sized from this PC: a fifth of its memory (8 to 32 GB) and a quarter of its threads (4 to 8), so a 190 GB desktop gets 32 GB and 8 vCPUs, a 16 GB laptop 8 GB and 4.
    $totalGb = [Math]::Round((Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize / 1MB)
    $threads = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
    $boxGb = [Math]::Min(32, [Math]::Max(8, [int][Math]::Floor($totalGb / 5)))
    $boxCpus = [Math]::Min(8, [Math]::Max(4, [int][Math]::Floor($threads / 4)))
    Write-Host "  sizing the box: $boxGb GB and $boxCpus vCPUs on this PC ($totalGb GB, $threads threads)"
    # -HostBoot: the ISO is its person's file, so none of its programs runs here as SYSTEM.
    if (-not (Invoke-NewTestBox $name @('-IsoPath', $iso.FullName, '-MemoryGB', $boxGb, '-Cpus', $boxCpus, '-HostBoot', '-NoTailscale'))) { return }
    $vm = Get-Box $name
  }
  if ($vm.State -ne 'Running') {
    Start-VM -VM $vm
    # Its own agent comes back on its own once it has booted (it starts at sign-in, which is automatic).
    Wait-Box $name
  }
  $setup = Get-Setup
  # Not asked of a box known to be half made: Windows may not have made its account yet, which reads the same.
  if ($setup -ne $false -and -not (Test-BoxCred $name)) { Write-Status 'failed' $badPassword; return }
  if (-not $setup) {
    # An earlier build stopped after the VM was there: its setup is finished before anything joins it. A box that has long
    # been set up, from before box.json said so, has guest-setup.done in it, so this ends at once.
    Write-Status 'building' "Finishing the box's Windows setup: up to an hour, nothing to do meanwhile."
    if (-not (Invoke-NewTestBox $name)) { return }
  } else { Set-Made $name $true }
  # Every start needs it (the switch's address moves when the PC restarts): without it the box can't reach Citadel, even joined.
  if ($w.url -and -not (Set-BoxRelay $name $w.url)) { Write-Status 'failed' "This PC couldn't set up the box's relay to Citadel: its log, $kit\box-host.log, says why. Citadel tries again in 30 minutes."; return }
  $joined = Test-Joined $name
  # Before joining, so a new box's first report has its GPU and no job of its own sees the restart a partition takes.
  $gpu = Sync-BoxGpu $name $(if ($joined) { 'running' } else { 'joining' })
  if ($joined) { Write-Status 'running' "The box is running and lent to Citadel.$gpu"; return }
  if (-not $w.code -or -not $w.url) { Write-Status 'joining' 'The box is made: joining it to Citadel.'; return }
  Write-Status 'joining' 'Joining the box to Citadel...'
  $cred = Get-BoxCred $name
  if (-not $cred) { Write-Status 'failed' "The box's password file is gone, so it can't be reached. Untick the test box on Citadel to remove it, then tick it again."; return }
  $stopped = $null
  try {
    Invoke-Command -VMName $name -Credential $cred -ErrorAction Stop -ArgumentList $w.url, $w.code -ScriptBlock {
      param($u, $c)
      try { Invoke-WebRequest "$u/lend/ping" -UseBasicParsing -TimeoutSec 15 | Out-Null } catch { throw "The box can't reach Citadel at $u through this PC's relay: $_" }
      $s = Invoke-RestMethod "$u/lend/$($c)?box=1" -TimeoutSec 30
      Invoke-Expression $s
    } 2>&1 | ForEach-Object { Write-Host "  box: $_" }
  } catch {
    Write-Host "  the box's paste stopped: $_"
    $stopped = if ("$_" -match "can't reach Citadel") { "$($_.Exception.Message.TrimEnd('.'))." } else { $null }
  }
  # Its agent can take a few minutes to show after the paste (an admin step, a sign-in): look for it before saying it failed.
  foreach ($i in $(if ($stopped) { 1 } else { 1..20 })) {
    if (Test-Joined $name) { Write-Status 'running' "The box is running and lent to Citadel.$gpu"; return }
    Start-Sleep -Seconds 15
  }
  $why = if ($stopped) { $stopped } else { "The box did not join Citadel: its log is in the box, C:\Users\citadel\coordinator-agent." }
  Write-Status 'failed' "$why Citadel tries again in 30 minutes."
}

function Invoke-Save($w) {
  $vm = Get-Box $w.name
  if (-not $vm) { return }
  $shutDown = $false
  if ($vm.State -eq 'Running') {
    # A box with a GPU partition refuses Save-VM: it is shut down instead, and starts fresh.
    try { Save-VM -VM $vm -ErrorAction Stop } catch { Stop-VM -VM $vm -Force; $shutDown = $true }
  }
  if ($shutDown) { Write-Status 'saved' 'Shut down while this PC is held (this box cannot be saved): its memory is free, and it starts fresh, not where it was.'; return }
  Write-Status 'saved' 'Saved while this PC is held: its memory is free, and it starts again where it was.'
}

function Invoke-Off {
  $name = Get-Made
  if ($name -and (Get-Command Get-VM -ErrorAction SilentlyContinue)) {
    if (Get-VM -Name $name -ErrorAction SilentlyContinue) {
      Write-Status 'removing' 'Removing the box and deleting its disk...'
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $kit 'remove-test-box.ps1') -Name $name -Force 2>&1 | ForEach-Object { Write-Host "  $_" }
      if ($LASTEXITCODE) { Write-Status 'failed' "The box was not removed: remove-test-box.ps1 stopped (its log is in $kit)."; return }
    } else { Remove-LeftDisk $name }
    Remove-Item (Join-Path $kit "$name.password.txt") -ErrorAction SilentlyContinue
  }
  Remove-Item $madeFile, $gpuFile -ErrorAction SilentlyContinue
  Remove-BoxRelay
  Write-Status 'none' 'No test box on this PC.'
}

# ---- The kit updates itself (#2584; Cara, 2026-12-01: "I thought we added auto update? what happened to that?") ----
# The hourly task asks Citadel for the kit's manifest (each file's SHA-256, as Citadel serves it), fetches only the files
# that differ, checks every one against its hash, and swaps them all only once every one checked out: a bad download
# keeps the whole old kit. It swaps only while it holds the box's mutex, so no box run ever sees half of each kit.

function Read-KitConf {
  $c = try { Get-Content $kitConf -Raw -ErrorAction Stop | ConvertFrom-Json } catch { return $null }
  $url = if ("$($c.url)" -match '^https?://[A-Za-z0-9.:-]+$') { "$($c.url)" } else { return $null }
  $sid = if ("$($c.sid)" -match '^S-1-(5-21|12-1)(-\d+)+$') { "$($c.sid)" } else { '' }
  [pscustomobject]@{ url = $url; sid = $sid }
}

# The version is the last one the whole kit matched; a waiting or failed update keeps it.
function Write-KitStatus([string]$State, [string]$Why, [string]$Version) {
  if (-not $Version) { $Version = try { "$((Get-Content $kitStatusFile -Raw -ErrorAction Stop | ConvertFrom-Json).version)" } catch { '' } }
  if ($Why.Length -gt 200) { $Why = $Why.Substring(0, 197) + '...' }
  $s = [ordered]@{ version = $Version; state = $State; why = $Why; at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress
  Set-Content -Path "$kitStatusFile.tmp" -Value $s -Encoding UTF8
  Move-Item -Force "$kitStatusFile.tmp" $kitStatusFile
  Write-Host "[kit $State] $Version $Why"
}

# True when the kit matches Citadel's, or waits only on a busy box ($Busy: another run holds the mutex).
function Update-Kit([switch]$Busy) {
  $news = @()
  try {
    $c = Read-KitConf
    if (-not $c) { Write-KitStatus 'failed' "This PC's kit has no address for Citadel: Update this PC once (on its card)"; return $false }
    $m = Invoke-RestMethod "$($c.url)/lend/test-box/manifest.json" -UseBasicParsing -TimeoutSec 60
    $want = [ordered]@{}
    foreach ($p in @($m.files.PSObject.Properties)) {
      # Names land in a path and hashes are compared: anything else in the manifest is refused whole.
      if ($p.Name -notmatch '^[a-z0-9][a-z0-9-]*\.ps1$' -or "$($p.Value)" -notmatch '^[0-9a-f]{64}$') { throw "Citadel's kit manifest has a bad entry: $($p.Name)" }
      $want[$p.Name] = "$($p.Value)"
    }
    if (-not $want.Count -or "$($m.version)" -notmatch '^[0-9a-f]{12}$') { throw "Citadel's kit manifest is empty or has no version" }
    $hash = { param($f) if (Test-Path $f) { (Get-FileHash -Algorithm SHA256 $f).Hash.ToLowerInvariant() } else { '' } }
    $stale = @($want.Keys | Where-Object { (& $hash (Join-Path $kit $_)) -ne $want[$_] })
    if (-not $stale.Count) { Write-KitStatus 'current' '' $m.version; return $true }
    if ($Busy) { Write-KitStatus 'waiting' "$($stale -join ', ') changed: the update waits for the box's run to end, within the hour"; return $true }
    foreach ($f in $stale) {
      $new = Join-Path $kit "$f.new"
      $news += $new
      Invoke-WebRequest "$($c.url)/lend/test-box/$f" -UseBasicParsing -TimeoutSec 120 -OutFile $new
      if ((& $hash $new) -ne $want[$f]) { throw "$f came with the wrong SHA-256, so the kit was kept as it was" }
    }
    foreach ($f in $stale) { Move-Item -Force (Join-Path $kit "$f.new") (Join-Path $kit $f) }
    Write-KitStatus 'current' "Updated $($stale -join ', ')" $m.version
    $true
  } catch {
    Write-KitStatus 'failed' "$($_.Exception.Message)"
    $false
  } finally {
    foreach ($n in $news) { Remove-Item -Force $n -ErrorAction SilentlyContinue }
  }
}

# Its person may start the kit's tasks, on top of what Windows gives administrators and SYSTEM: read and run, not change.
# The agent starts the box's when Citadel's word changes, and the hourly look when Citadel's kit is newer than this one.
function Grant-TaskStart([string]$Task, [string]$Sid) {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $t = $svc.GetFolder('\').GetTask($Task)
  $sd = $t.GetSecurityDescriptor(4)
  if ($sd -notmatch [regex]::Escape(";;;$Sid)")) { $t.SetSecurityDescriptor("$sd(A;;GRGX;;;$Sid)", 0) }
}

# The kit's two SYSTEM tasks: the box's, which the agent starts, and the hourly look (the GPU and this kit's update).
# Each carries this definition number in its description: a kit that changes a task (its action, trigger, limits or who
# may start it) raises the number, and the next run of either task registers it again, so that needs no paste either.
# -Force (the admin step) registers both whatever they say. Returns what it registered.
$kitTasksDef = 'Citadel test box kit task, definition 1'
function Register-KitTasks([switch]$Force) {
  $have = @{}
  Get-ScheduledTask -TaskName 'Citadel test box*' -ErrorAction SilentlyContinue | ForEach-Object { $have[$_.TaskName] = "$($_.Description)" }
  $stale = { param($t) $Force -or $have[$t] -ne $kitTasksDef }
  $done = @()
  if (-not ((& $stale $boxTask) -or (& $stale $gpuTask))) { return $done }
  $sid = (Read-KitConf).sid
  if (-not $sid) { throw "kit.json names no person to start the kit's tasks: Update this PC once (on its card)" }
  $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
  $run = "-NoProfile -ExecutionPolicy Bypass -File `"$kit\box-host.ps1`" -AgentDir `"$AgentDir`""
  if (& $stale $boxTask) {
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Register-ScheduledTask -Force -TaskName $boxTask -Description $kitTasksDef -Action (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $run) -Principal $principal -Settings $settings -Trigger (New-ScheduledTaskTrigger -AtStartup) | Out-Null
    Grant-TaskStart $boxTask $sid
    $done += $boxTask
  }
  if (& $stale $gpuTask) {
    # A daily trigger repeating hourly: Windows PowerShell 5.1 has no plain "every hour, for ever".
    $hourly = New-ScheduledTaskTrigger -Daily -At '00:05'
    $hourly.Repetition = (New-ScheduledTaskTrigger -Once -At '00:05' -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 1)).Repetition
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    # Registered again while this very task may be running, as the admin step always has done: that run carries on.
    Register-ScheduledTask -Force -TaskName $gpuTask -Description $kitTasksDef -Action (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "$run -GpuCheck") -Principal $principal -Settings $settings -Trigger $hourly | Out-Null
    Grant-TaskStart $gpuTask $sid
    $done += $gpuTask
  }
  if ($done) { Write-Host "Registered $($done -join ' and ')" }
  $done
}

# The admin step's part (-Init): keep the address and person, bring the rest of the kit in, register both tasks, and
# write the first status. Throws when the box can't work from here, so the admin step says failed.
function Initialize-Kit([bool]$Free) {
  $CitadelUrl = "$CitadelUrl".TrimEnd('/')
  if ($CitadelUrl -notmatch '^https?://[A-Za-z0-9.:-]+$') { throw "-CitadelUrl must be Citadel's address, not '$CitadelUrl'" }
  if ($PersonSid -notmatch '^S-1-(5-21|12-1)(-\d+)+$') { throw "-PersonSid must be an account's SID, not '$PersonSid'" }
  @{ url = $CitadelUrl; sid = $PersonSid } | ConvertTo-Json -Compress | Set-Content -Encoding ASCII $kitConf
  if (-not (Update-Kit -Busy:(-not $Free))) { throw "The kit's files didn't come: $((Get-Content $kitStatusFile -Raw | ConvertFrom-Json).why)" }
  Register-KitTasks -Force | Out-Null
  if (-not (Test-Path $statusFile)) { Write-Status 'none' 'No test box on this PC.' }
}

# The hourly look (-GpuCheck): only a box that is running and lent, as the last status says; the main task does the rest.
function Invoke-GpuCheck {
  $name = Get-Made
  $w = Read-Want
  if (-not $name -or $w.want -ne 'run') { return }
  $vm = Get-VM -Name $name -ErrorAction SilentlyContinue
  $now = try { Get-Content $statusFile -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $null }
  if (-not $vm -or $vm.State -ne 'Running' -or $now.state -ne 'running') { return }
  $text = "The box is running and lent to Citadel.$(Sync-BoxGpu $name 'running')"
  if ($text -ne $now.text) { Write-Status 'running' $text }
}

# Tests load the functions above on their own: . .\box-host.ps1 -AgentDir <folder>
if ($MyInvocation.InvocationName -eq '.') { return }

# One run at a time between this task, the hourly look and the admin step, which skip rather than wait: a partition takes
# the box down for a few minutes, and nothing else may start, save or remove it, or swap the kit's files, meanwhile.
$lock = New-Object Threading.Mutex($false, 'Global\CitadelTestBox')
$got = try { $lock.WaitOne($(if ($GpuCheck -or $Init) { 0 } else { 30 * 60 * 1000 })) } catch [Threading.AbandonedMutexException] { $true }
if ($Init) {
  try { Initialize-Kit $got } finally { if ($got) { $lock.ReleaseMutex() } }
  return
}
if (-not $got) {
  # The kit still says whether an update waits on that run.
  if ($GpuCheck) { Update-Kit -Busy | Out-Null }
  Write-Host 'Another run of the test box task is working on the box; this one stops.'
  return
}
try { Start-Transcript -Path (Join-Path $kit $(if ($GpuCheck) { 'box-gpu.log' } else { 'box-host.log' })) -Force | Out-Null } catch { Write-Verbose 'no transcript' }
try {
  # A kit task that is missing or from an older kit comes back: the hourly look puts the box's back, and the box's the hourly look.
  try { Register-KitTasks | Out-Null } catch { Write-Host "  the kit's tasks: $_" }
  if ($GpuCheck) {
    # This run already holds the old box-host.ps1 in memory; the new one runs from the next hour.
    Update-Kit | Out-Null
    Invoke-GpuCheck
    return
  }
  $os = Get-CimInstance Win32_OperatingSystem
  if ($os.Caption -notmatch 'Pro|Enterprise|Education') { Write-Status 'cannot' "$($os.Caption) has no Hyper-V: a test box needs Windows Pro, Enterprise or Education."; return }
  # Each pass does what the want file says; a word that changed meanwhile gets one more pass, a few at most.
  # A want from before this PC started is stale (its person may be busy or away now): the agent writes a fresh one
  # once it is running again, and starts this task then.
  $boot = $os.LastBootUpTime
  $done = ''
  foreach ($pass in 1..4) {
    $w = Read-Want
    if (-not $w -or $w.raw -eq $done) { break }
    $done = $w.raw
    if ($w.want -ne 'off' -and (Get-Item $wantFile).LastWriteTime -lt $boot) {
      if ((Get-Made) -and (Get-Box (Get-Made))) { Write-Status 'saved' 'Off since this PC started: it starts again once Citadel says so.' }
      break
    }
    # Its row renamed on Citadel keeps the VM it has: one box per PC, under the name it was made with.
    $made = Get-Made
    if ($made -and $w.want -ne 'off') { $w.name = $made }
    switch ($w.want) {
      'run' { Invoke-Run $w }
      'save' { Invoke-Save $w }
      'off' { Invoke-Off }
    }
  }
} catch {
  Write-Status 'failed' "$($_.Exception.Message)"
} finally {
  try { Stop-Transcript | Out-Null } catch { Write-Verbose 'no transcript' }
  $lock.ReleaseMutex()
}
