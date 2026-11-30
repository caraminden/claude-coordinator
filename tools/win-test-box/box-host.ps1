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

.PARAMETER AgentDir
  The machine agent's folder (%USERPROFILE%\coordinator-agent of the person who lent the PC).

.PARAMETER Init
  Only write the first status (none), as the admin step does once the task is registered.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$AgentDir,
  [switch]$Init
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$kit = $PSScriptRoot
# Its status goes in the kit's own folder, which its person may read but not change (lend-admin.ps1), never into theirs.
$statusFile = Join-Path $kit 'status\test-box-status.json'
$wantFile = Join-Path $AgentDir 'test-box-want.json'
# The VM this made, so an off still finds it once the want file no longer names it.
$madeFile = Join-Path $kit 'box.json'
# The relay to Citadel this PC keeps for the box (Set-BoxRelay): where it listens, and its firewall rule's name.
$relayFile = Join-Path $kit 'relay.json'
$relayRule = 'CitadelTestBoxRelay'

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

function Find-Iso {
  $downloads = Join-Path (Split-Path $AgentDir -Parent) 'Downloads'
  Get-ChildItem -Path $kit, $downloads -Filter '*.iso' -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'win.*11|11.*win' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

function Invoke-Run($w) {
  $name = $w.name
  $vm = Get-VM -Name $name -ErrorAction SilentlyContinue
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
    @{ name = $name } | ConvertTo-Json -Compress | Set-Content -Encoding ASCII $madeFile
    Remove-LeftDisk $name
    Write-Status 'building' "Making the box from $($iso.Name): 30 to 60 minutes, nothing to do meanwhile."
    # Sized from this PC: a fifth of its memory (8 to 32 GB) and a quarter of its threads (4 to 8), so a 190 GB desktop gets 32 GB and 8 vCPUs, a 16 GB laptop 8 GB and 4.
    $totalGb = [Math]::Round((Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize / 1MB)
    $threads = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
    $boxGb = [Math]::Min(32, [Math]::Max(8, [int][Math]::Floor($totalGb / 5)))
    $boxCpus = [Math]::Min(8, [Math]::Max(4, [int][Math]::Floor($threads / 4)))
    Write-Host "  sizing the box: $boxGb GB and $boxCpus vCPUs on this PC ($totalGb GB, $threads threads)"
    # -HostBoot: the ISO is its person's file, so none of its programs runs here as SYSTEM.
    $said = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $kit 'new-test-box.ps1') -IsoPath $iso.FullName -Name $name -MemoryGB $boxGb -Cpus $boxCpus -HostBoot -NoTailscale 2>&1 | ForEach-Object { "$_" }
    $said | Write-Host
    if ($LASTEXITCODE) {
      $why = ($said | Where-Object { $_ -match '^Stopped: ' } | Select-Object -Last 1) -replace '^Stopped: ', ''
      if (-not (Get-VM -Name $name -ErrorAction SilentlyContinue)) {
        try { Remove-LeftDisk $name } catch { Write-Host "  could not remove the stopped build's disk: $_" }
        Remove-Item $madeFile -ErrorAction SilentlyContinue
      }
      Write-Status 'failed' "The box was not made: $(if ($why) { $why } else { 'new-test-box.ps1 stopped; its log is in ' + $kit })"
      return
    }
    $vm = Get-VM -Name $name
    # This script starts and saves it as its person's manners say; Windows starting it at boot would skip those.
    Set-VM -VM $vm -AutomaticStartAction Nothing
  }
  if ($vm.State -ne 'Running') {
    Start-VM -VM $vm
    # Its own agent comes back on its own once it has booted (it starts at sign-in, which is automatic).
    Wait-Box $name
  }
  # Every start needs it (the switch's address moves when the PC restarts): without it the box can't reach Citadel, even joined.
  if ($w.url -and -not (Set-BoxRelay $name $w.url)) { Write-Status 'failed' "This PC couldn't set up the box's relay to Citadel: its log, $kit\box-host.log, says why. Citadel tries again in 30 minutes."; return }
  if (Test-Joined $name) { Write-Status 'running' 'The box is running and lent to Citadel.'; return }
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
    if (Test-Joined $name) { Write-Status 'running' 'The box is running and lent to Citadel.'; return }
    Start-Sleep -Seconds 15
  }
  $why = if ($stopped) { $stopped } else { "The box did not join Citadel: its log is in the box, C:\Users\citadel\coordinator-agent." }
  Write-Status 'failed' "$why Citadel tries again in 30 minutes."
}

function Invoke-Save($w) {
  $vm = Get-VM -Name $w.name -ErrorAction SilentlyContinue
  if (-not $vm) { return }
  if ($vm.State -eq 'Running') {
    try { Save-VM -VM $vm } catch { Stop-VM -VM $vm -Force }
  }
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
  Remove-Item $madeFile -ErrorAction SilentlyContinue
  Remove-BoxRelay
  Write-Status 'none' 'No test box on this PC.'
}

try { Start-Transcript -Path (Join-Path $kit 'box-host.log') -Force | Out-Null } catch { Write-Verbose 'no transcript' }
try {
  if ($Init) {
    if (-not (Test-Path $statusFile)) { Write-Status 'none' 'No test box on this PC.' }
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
      if ((Get-Made) -and (Get-VM -Name (Get-Made) -ErrorAction SilentlyContinue)) { Write-Status 'saved' 'Off since this PC started: it starts again once Citadel says so.' }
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
}
