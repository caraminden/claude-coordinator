<#
.SYNOPSIS
  One-job runners in warm slot folders (runner pool P2, #2269): the SYSTEM half, which the CI runner agent runs.

.DESCRIPTION
  Citadel places each CI job on a machine and asks that machine's runner agent to start one just-in-time runner for it
  (specs/one-runner-pool.md, section 3). The agent runs this script, as SYSTEM, with one of four ops:

    Update   keeps the machine's one copy of the runner program, C:\citadel-pool\runner\<version>, at GitHub's newest
             release (checked against the SHA-256 in its release notes). Only while no slot runs, so never under a job.
    Start    makes the scheme's slot folder C:\citadel-pool\<repo>\slot-<n> if it is new (locked: SYSTEM and
             Administrators, plus modify for NETWORK SERVICE), registers that slot's task "\Citadel runner pool\<repo>
             slot <n>" as NETWORK SERVICE, and starts it. The task runs launch-slot.ps1, which fetches the runner's config
             from Citadel with the one-time id and starts the runner: so the task's stored arguments hold only the id.
    Stop     (-Repo <the slot folder's repo name> -Slot <n>, nothing from Citadel) stops that slot's task and ends every NETWORK SERVICE process of it (the launcher's tree, anything running
             from the slot folder), then deletes the registration files a runner stopped before its job leaves behind.
    State    prints one JSON line per slot task: repo, slot, whether it is running, the job its runner took (job) and
             the launcher's exit code once it ended (exit).
    Delete   (-Repo <repo name> -Slot <n> [-Desktop], nothing from Citadel) deletes that slot's folder, slot-<n> or
             desktop-<n>: its checkout, build output and tool homes. Refused while the slot's task runs. The agent's disk
             budget (friends' PCs F3) asks it for a slot unused 14 days, or the coldest while Citadel is over its cap.

  Start -Session (runner pool P6, #2305) is for a `<scheme>-desktop` job, which opens windows, draws and reads the
  screen: the slot's task runs as the person signed in at the console instead (Interactive, their own desktop, as
  the retired add-runner.ps1 -Session -Visible did), under conhost --headless so no console shows. Measured in P0 (#2266): an
  on-demand Interactive task for the signed-in person starts in their session. Its folder is the slot's own desktop
  folder, C:\citadel-pool\<repo>\desktop-<n>, never the service slot-<n>: git refuses a checkout in a folder another
  account made ("dubious ownership"; Peek's desktop.yml, 2026-11-28), so the two kinds of job keep apart warm builds.

  A scheme's own .env lines (an engine's or an SDK's path, #2360) live in C:\citadel-pool\<repo>.env, kept on this PC:
  Start makes it once, from the scheme's standing runners' .env, when it has none; the launcher adds it to each slot's.

  SYSTEM never writes inside a slot folder, which a job can write: the launcher, running as NETWORK SERVICE (or the
  signed-in person), links the slot to the runner copy and wipes the last runner's files itself. Stop's deletes remove
  links, never what they name. It never touches a standing runner left from before (C:\actions-runner-*), never restarts the PC.

.EXAMPLE
  .\runner-slot.ps1 -Op Start -Scheme 2 -Slot 1 -Once 0123... -CitadelUrl 'http://perigee.tail59477f.ts.net:8574'
.EXAMPLE
  .\runner-slot.ps1 -Op Stop -Repo claude-coordinator -Slot 1
  .\runner-slot.ps1 -Op Logs [-Repo claude-coordinator -Slot 1]   (read-only, #2443: the agent's log, and a slot's logs)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Update', 'Start', 'Stop', 'State', 'Delete', 'Logs')][string]$Op,
  [string]$Scheme,
  # Stop and Logs: the slot folder's repo name, as Start printed it.
  [string]$Repo,
  [int]$Slot,
  [string]$Once,
  [string]$CitadelUrl,
  # Start only: run the slot's runner in the signed-in person's session (a `<scheme>-desktop` job).
  [switch]$Session,
  # Delete only: the slot's desktop-<n> folder, not its slot-<n>.
  [switch]$Desktop,
  # Start only: its owner's upload cap in Mbit/s for the slot's .env (F4, tools/ci-upload.sh); 0: none.
  [int]$UploadMbps = 0,
  [string]$MachineToken = $env:CC_MACHINE_TOKEN,
  # Tests and the P2 proof only; the agent never passes them.
  [string]$Pool = 'C:\citadel-pool',
  [string]$StandingRoot = 'C:\'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Stop-With([string]$Why) {
  Write-Host "runner-slot: $Why"
  exit 1
}

$TaskPath = '\Citadel runner pool\'
$NetworkService = 'S-1-5-20'
$Copies = Join-Path $Pool 'runner'

# The pool's root: SYSTEM and Administrators own it, NETWORK SERVICE may read it (the runner copy, the launcher), nobody
# else sees it. By SID, so a Windows in another language reads them too.
function Lock-Pool {
  if (-not (Test-Path -LiteralPath $Pool)) { New-Item -ItemType Directory -Path $Pool | Out-Null }
  & icacls.exe $Pool /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${NetworkService}:(OI)(CI)RX" | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-With "icacls couldn't lock $Pool (exit $LASTEXITCODE)." }
}

# A slot's folder: the one its task was registered to run in (a task from before desktop folders keeps slot-<n>), else
# desktop-<n> for a task in the signed-in person's session and slot-<n> for NETWORK SERVICE's.
function Get-SlotFolder($Task, [int]$N) {
  $wd = if ($Task -and @($Task.Actions).Count) { [string]@($Task.Actions)[0].WorkingDirectory } else { '' }
  if ($wd -match '[\\/]((?:slot|desktop)-\d+)$') { return $Matches[1] }
  if ($Task -and $Task.Principal.LogonType -eq 'Interactive') { "desktop-$N" } else { "slot-$N" }
}

# A scheme's own .env lines for its one-job runners (#2360), <pool>\<repo>.env, which launch-slot.ps1 adds to each slot's:
# its standing runners' .env lines (C:\actions-runner-*, whose .runner names the repo), less those every runner's .env
# has, which the launcher writes for the slot itself. What is left was put there by hand: an engine's or an SDK's path
# (README, "Scheme-specific tools"). The first folder by name wins a key two of them set.
function Get-StandingEnv([string]$RepoName, [string]$Root) {
  $own = 'DOTNET_CLI_TELEMETRY_OPTOUT', 'POWERSHELL_TELEMETRY_OPTOUT', 'DOTNET_NOLOGO', 'PATH', 'MISE_DATA_DIR', 'MISE_CACHE_DIR', 'MISE_STATE_DIR', 'RUSTUP_HOME', 'CARGO_HOME', 'SCCACHE_SERVER_PORT', 'SCCACHE_DIR', 'SCCACHE_CACHE_SIZE'
  $vars = [ordered]@{}
  foreach ($d in @(Get-ChildItem -LiteralPath $Root -Directory -Filter 'actions-runner-*' -ErrorAction SilentlyContinue | Sort-Object Name)) {
    $envFile = Join-Path $d.FullName '.env'
    $runnerFile = Join-Path $d.FullName '.runner'
    if (-not (Test-Path -LiteralPath $envFile -PathType Leaf) -or -not (Test-Path -LiteralPath $runnerFile -PathType Leaf)) { continue }
    try { $url = [string](Get-Content -LiteralPath $runnerFile -Raw | ConvertFrom-Json).gitHubUrl } catch { continue }
    if (($url.TrimEnd('/') -split '/')[-1] -ne $RepoName) { continue }
    foreach ($l in @(Get-Content -LiteralPath $envFile)) {
      if ($l -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$' -and $own -notcontains $Matches[1] -and -not $vars.Contains($Matches[1])) { $vars[$Matches[1]] = $Matches[2] }
    }
  }
  foreach ($k in $vars.Keys) { "$k=$($vars[$k])" }
}

# Each slot's own sccache server port (#2305): a job's processes end with the job, sccache's server too, so slots on one
# port lost each other's compiles mid-build. A slot number is unique per scheme on a machine (the pool's begin), so scheme
# and slot make it unique there: from 20000, apart from the standing runners' 4226 on.
# shortcut: under Windows' ephemeral ports (49152) only for scheme ids below 1808; hand ports out per machine past that.
function Get-SlotPort([long]$SchemeId, [int]$SlotNo) { 20000 + $SchemeId * 16 + $SlotNo - 1 }

# The scheme's file, made once when it has none and its standing runners set something of their own: the pool's root is
# SYSTEM's and Administrators', so a job can't change it, and NETWORK SERVICE (and a desktop slot's person) may read it.
# An administrator edits it by hand after; this never writes over it. It prints the names it took, never their values.
function Initialize-SchemeEnv([string]$RepoName) {
  $file = Join-Path $Pool "$RepoName.env"
  if (Test-Path -LiteralPath $file) { return }
  $lines = @(Get-StandingEnv $RepoName $StandingRoot)
  if (-not $lines.Count) { return }
  @("# $RepoName's own lines for its one-job runners' .env (#2360), from its standing runners' on $(Get-Date -Format yyyy-MM-dd). A name here replaces the slot's own.") + $lines | Set-Content -LiteralPath $file -Encoding ASCII
  Write-Host "made $file from $RepoName's standing runners' .env: $(@($lines | ForEach-Object { $_.Split('=')[0] }) -join ', ')"
}

function Get-SlotTask {
  @(Get-ScheduledTask -TaskPath $TaskPath -ErrorAction SilentlyContinue)
}

# The last line of one of a slot's logs that matches, or $null. SYSTEM may read a slot's files: NETWORK SERVICE can't make
# a symbolic link (that needs an administrator) or a hard link to a file it can't write.
function Find-SlotLine([string]$Dir, [string]$File, [string]$Pattern) {
  $p = Join-Path $Dir $File
  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return $null }
  $hit = Select-String -LiteralPath $p -Pattern $Pattern | Select-Object -Last 1
  if ($hit) { $hit.Matches[0].Groups[1].Value } else { $null }
}

if ($Op -eq 'State') {
  foreach ($t in Get-SlotTask) {
    if ($t.TaskName -notmatch '^(.+) slot (\d+)$') { continue }
    $s = [ordered]@{ repo = $Matches[1]; slot = [int]$Matches[2]; running = ($t.State -eq 'Running') }
    $dir = Join-Path $Pool "$($s.repo)\$(Get-SlotFolder $t $s.slot)"
    # The job this run's runner took, and the launcher's exit: both logs start afresh at each start.
    $job = Find-SlotLine $dir 'runner-console.log' 'Running job: (.+)$'
    if ($job) { $s.job = $job.Trim() }
    $code = Find-SlotLine $dir 'slot.log' 'runner exited (-?\d+)'
    if ($null -ne $code) { $s.exit = [int]$code }
    $s | ConvertTo-Json -Compress
  }
  exit 0
}

if ($Op -eq 'Update') {
  if (@(Get-SlotTask | Where-Object { $_.State -eq 'Running' }).Count) { Stop-With 'a slot is running; the copy updates only between jobs.' }
  $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/actions/runner/releases/latest' -Headers @{ 'User-Agent' = 'Citadel' } -UseBasicParsing
  $version = ([string]$release.tag_name).TrimStart('v')
  if ($version -notmatch '^\d+\.\d+\.\d+$') { Stop-With "GitHub's newest runner release has a version this script can't read: $version" }
  if (([string]$release.body) -notmatch '<!-- BEGIN SHA win-x64 -->([0-9a-f]{64})<!-- END SHA win-x64 -->') { Stop-With "runner v$version's release notes have no win-x64 SHA-256." }
  $sha = $Matches[1]
  Lock-Pool
  $current = Join-Path $Copies 'current'
  $have = if (Test-Path -LiteralPath $current) { (Get-Content -LiteralPath $current -Raw).Trim() } else { '' }
  if ($have -eq $version -and (Test-Path -LiteralPath (Join-Path $Copies "$version\bin\Runner.Listener.exe"))) {
    Write-Host "runner v$version is current"
    exit 0
  }
  New-Item -ItemType Directory -Force -Path $Copies | Out-Null
  $zip = Join-Path $env:TEMP "actions-runner-win-x64-$version-$PID.zip"
  $part = Join-Path $Copies "$version.part"
  try {
    Write-Host "Downloading runner v$version"
    Invoke-WebRequest -Uri "https://github.com/actions/runner/releases/download/v$version/actions-runner-win-x64-$version.zip" -OutFile $zip -UseBasicParsing
    $got = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
    if ($got -ne $sha) { Stop-With "the download's SHA-256 is $got, not $sha from the release notes; nothing changed." }
    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Recurse -Force }
    Expand-Archive -LiteralPath $zip -DestinationPath $part
    $dest = Join-Path $Copies $version
    if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
    Rename-Item -LiteralPath $part -NewName $version
    Set-Content -LiteralPath $current -Value $version -Encoding ASCII
  } finally {
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  }
  # The old copies: no slot runs, and each slot links to the current one at its next start.
  Get-ChildItem -LiteralPath $Copies -Directory | Where-Object { $_.Name -ne $version } | ForEach-Object { & cmd.exe /c rmdir /s /q "`"$($_.FullName)`"" }
  Write-Host "runner v$version installed (was $(if ($have) { "v$have" } else { 'none' }))"
  exit 0
}

# Start and Stop: one slot of one scheme.
if ($Op -ne 'Logs' -and ($Slot -lt 1 -or $Slot -gt 16)) { Stop-With 'Slot must be 1 to 16.' }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Stop-With 'Run this elevated (the agent runs as SYSTEM): it registers a task for NETWORK SERVICE.' }
function Test-RepoName([string]$Name) { $Name -match '^[A-Za-z0-9_.-]{1,100}$' -and $Name -notmatch '^\.+$' }

if ($Op -eq 'Delete') {
  # Friends' PCs F3: one slot folder of the pool by its own name, never the runner copy, never while its task runs.
  if (-not (Test-RepoName $Repo) -or $Repo -eq 'runner') { Stop-With 'Repo must be the slot folder''s repo name.' }
  $name = "$Repo slot $Slot"
  $task = Get-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq 'Running') { Stop-With "$name is running; a slot in use is never deleted." }
  $folder = if ($Desktop) { "desktop-$Slot" } else { "slot-$Slot" }
  $dir = Join-Path (Join-Path $Pool $Repo) $folder
  $item = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
  if ($item -and $item.LinkType) { Stop-With "$dir is a link, not a slot folder." }
  if ($item) {
    # rmdir /s takes a junction or link a job left inside off without following it, as Update's and the launcher's do.
    & cmd.exe /c rmdir /s /q "`"$dir`""
    if (Test-Path -LiteralPath $dir) { Stop-With "couldn't delete all of $dir (a file in use?); the rest goes at the next sweep." }
  }
  # The task ran in this folder: off too, so State lists no slot that isn't there. Start registers it again.
  if ($task -and (Get-SlotFolder $task $Slot) -eq $folder) { Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $name -Confirm:$false }
  Write-Host "deleted $dir"
  exit 0
}

# Logs (#2443), read-only: the last 100 lines of the agent's log (beside these scripts), and with -Repo and -Slot that slot's
# slot.log, slot.prev.log and runner-console.log. A slot folder or file that is itself a link or junction is not read.
if ($Op -eq 'Logs') {
  function Write-Tail([string]$Title, [string]$Path) {
    Write-Host "== $Title (last 100 lines) =="
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if (-not $item -or $item.PSIsContainer -or $item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Write-Host '(none)'; return }
    Get-Content -LiteralPath $Path -Tail 100 | ForEach-Object { Write-Host $_ }
  }
  Write-Tail 'agent log' (Join-Path $PSScriptRoot 'runner-agent.log')
  if (-not $Repo) { exit 0 }
  if (-not (Test-RepoName $Repo)) { Stop-With 'Repo must be the slot folder''s repo name.' }
  if ($Slot -lt 1 -or $Slot -gt 16) { Stop-With 'Slot must be 1 to 16.' }
  $logTask = Get-ScheduledTask -TaskPath $TaskPath -TaskName "$Repo slot $Slot" -ErrorAction SilentlyContinue
  $logDir = Join-Path (Join-Path $Pool $Repo) (Get-SlotFolder $logTask $Slot)
  $dirItem = Get-Item -LiteralPath $logDir -Force -ErrorAction SilentlyContinue
  if (-not $dirItem -or -not $dirItem.PSIsContainer -or $dirItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-With "no slot folder $logDir" }
  foreach ($f in 'slot.log', 'slot.prev.log', 'runner-console.log') { Write-Tail "$Repo slot ${Slot}: $f" (Join-Path $logDir $f) }
  exit 0
}

if ($Op -eq 'Stop') {
  # By the slot's own folder name, which the agent kept from its start: a stop needs nothing from Citadel, so it works
  # after the scheme stopped borrowing this PC too.
  if (-not (Test-RepoName $Repo)) { Stop-With 'Repo must be the slot folder''s repo name.' }
  $repo = $Repo
} else {
  if (-not $Scheme -or $Scheme -notmatch '^\d{1,9}$') { Stop-With 'Scheme must be a scheme id.' }
  if (-not $CitadelUrl -or $CitadelUrl -notmatch '^https?://[^\s"''`]+$') { Stop-With 'CitadelUrl must be an http(s) address.' }
  if (-not $MachineToken) { Stop-With 'No machine token: set CC_MACHINE_TOKEN (the agent does).' }
  # Which repo the scheme has, from Citadel (no token): the folder is named after it, so it comes from Citadel, not the ask.
  try {
    $names = Invoke-RestMethod -Method Post -Uri ($CitadelUrl.TrimEnd('/') + '/api/machines/runner-token') -Body (@{ scheme = $Scheme; mint = $false } | ConvertTo-Json) -ContentType 'application/json' -Headers @{ Authorization = "Bearer $MachineToken" } -UseBasicParsing
  } catch {
    $why = if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
    Stop-With "Citadel wouldn't say which repo scheme $Scheme has: $why"
  }
  $repo = ([string]$names.repo -split '/')[-1]
  if (-not (Test-RepoName $repo)) { Stop-With "Citadel named a repo this script won't make a folder for: $($names.repo)" }
}
$name = "$repo slot $Slot"
$task = Get-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
# Start: the kind asked for. Stop: the kind the slot's task last ran as.
$dir = Join-Path (Join-Path $Pool $repo) $(if ($Op -eq 'Start') { if ($Session) { "desktop-$Slot" } else { "slot-$Slot" } } else { Get-SlotFolder $task $Slot })

# Every NETWORK SERVICE process of this slot: the launcher's tree (its command line, which only this script sets, names
# the slot) and anything running from the slot folder. Never another account's: SYSTEM ends only what the slot's own did.
# A session slot's (Start -Session) are the signed-in person's: the task's own account, read from its registration.
function Get-SlotProcess {
  $all = @(Get-CimInstance -ClassName Win32_Process)
  $owners = @('NETWORK SERVICE')
  if ($task -and $task.Principal.LogonType -eq 'Interactive' -and $task.Principal.UserId) { $owners += ($task.Principal.UserId -split '\\')[-1] }
  $ns = { param($p) try { $owners -contains (Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction Stop).User } catch { $false } }
  $roots = @($all | Where-Object { $_.Name -eq 'powershell.exe' -and $_.CommandLine -like "*launch-slot.ps1*-Slot `"$dir`"*" })
  $seen = @{}
  $queue = [Collections.Generic.Queue[object]]::new()
  foreach ($r in $roots) { $queue.Enqueue($r) }
  foreach ($p in $all) { if ($p.ExecutablePath -and $p.ExecutablePath.StartsWith("$dir\", [StringComparison]::OrdinalIgnoreCase)) { $queue.Enqueue($p) } }
  while ($queue.Count) {
    $p = $queue.Dequeue()
    if ($seen.ContainsKey($p.ProcessId)) { continue }
    $seen[$p.ProcessId] = $p
    foreach ($c in $all) { if ($c.ParentProcessId -eq $p.ProcessId -and $c.CreationDate -ge $p.CreationDate) { $queue.Enqueue($c) } }
  }
  @($seen.Values | Where-Object { & $ns $_ })
}

if ($Op -eq 'Stop') {
  # Found before the task stops: once the launcher is gone its children no longer lead back to it.
  # shortcut: a runner whose launcher died some other way runs from the copy, not the slot, so this misses it; it ends
  # with its job (or the 2-minute reaper's GitHub removal), and the next Start refuses nothing for it.
  $procs = Get-SlotProcess
  if ($task) { Stop-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue }
  foreach ($p in $procs) { Invoke-CimMethod -InputObject $p -MethodName Terminate -ErrorAction SilentlyContinue | Out-Null }
  # The registration a runner stopped before its job leaves (P0, #2266). Remove-Item deletes a link, not what it names.
  foreach ($f in '.runner', '.credentials', '.credentials_rsaparams') {
    $path = Join-Path $dir $f
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
  }
  Write-Host "stopped $name ($($procs.Count) process(es) ended)"
  exit 0
}

# Start.
if ($Once -notmatch '^[0-9a-f]{48}$') { Stop-With 'Once must be the 48-character one-time id Citadel sent.' }
if ($task -and $task.State -eq 'Running') { Stop-With "$name is still running a runner; stop it first." }
$current = Join-Path $Copies 'current'
if (-not (Test-Path -LiteralPath $current)) { Stop-With 'no runner copy on this machine yet: Update makes it.' }
$version = (Get-Content -LiteralPath $current -Raw).Trim()
if (-not (Test-Path -LiteralPath (Join-Path $Copies "$version\bin\Runner.Listener.exe"))) { Stop-With "the runner copy v$version is incomplete: run Update." }

# A desktop job's runner: the person signed in at the console (DOMAIN\name), or nobody to run it for.
$person = $null
if ($Session) {
  $person = [string](Get-CimInstance -ClassName Win32_ComputerSystem).UserName
  # The marker is what Citadel reads (src/runner-pool.ts noConsole, #2594): the machine, not this slot, can't take desktop jobs now.
  if (-not $person) { Stop-With '[no-console] nobody is signed in at the console, so a desktop job has no session to run in.' }
}

Lock-Pool
Initialize-SchemeEnv $repo
$repoDir = Split-Path -Parent $dir
if (-not (Test-Path -LiteralPath $repoDir)) { New-Item -ItemType Directory -Path $repoDir | Out-Null }
if (-not (Test-Path -LiteralPath $dir)) {
  New-Item -ItemType Directory -Path $dir | Out-Null
  # Only on the folder this run made (no /T): what a job wrote inside is the job's.
  & icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${NetworkService}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-With "icacls couldn't set $dir's rights (exit $LASTEXITCODE)." }
}
if ($person) {
  # Explicit grants, which Lock-Pool's /grant:r of other accounts leaves be: read on the pool (the copy, the launcher),
  # modify on its desktop folder, inherited by what is in it.
  & icacls.exe $Pool /grant "${person}:(OI)(CI)RX" | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-With "icacls couldn't let $person read $Pool (exit $LASTEXITCODE)." }
  & icacls.exe $dir /grant "${person}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-With "icacls couldn't let $person write $dir (exit $LASTEXITCODE)." }
}
# The launcher sits in the pool's root, which NETWORK SERVICE can read but not change.
$launcher = Join-Path $Pool 'launch-slot.ps1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'launch-slot.ps1') -Destination $launcher -Force

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$taskArgs = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$launcher`" -Slot `"$dir`" -Once $Once -CitadelUrl $CitadelUrl -SccachePort $(Get-SlotPort $Scheme $Slot) -UploadMbps $UploadMbps"
if ($person) {
  # On the person's own desktop, where a desktop job's windows must show; no console of its own.
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument "--headless `"$ps`" $taskArgs" -WorkingDirectory $dir
  $principal = New-ScheduledTaskPrincipal -UserId $person -LogonType Interactive -RunLevel Limited
} else {
  $action = New-ScheduledTaskAction -Execute $ps -Argument $taskArgs -WorkingDirectory $dir
  $principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\NETWORK SERVICE" -LogonType ServiceAccount -RunLevel Limited
}
# Priority 7 is the task default (below normal: Cara, 2026-11-27, #2262, "Drop the cap, keep low priority"); no time
# limit a job could hit (GitHub's own ends it).
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew -Priority 7 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -Force -TaskPath $TaskPath -TaskName $name -Action $action -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskPath $TaskPath -TaskName $name

# The launcher's first lines (it starts slot.log afresh) say whether NETWORK SERVICE got its config: wait for them, so a
# refusal comes back here.
$log = Join-Path $dir 'slot.log'
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 500
  if (-not (Test-Path -LiteralPath $log)) { continue }
  $tail = @(Get-Content -LiteralPath $log -Tail 5)
  if (-not ($tail -match " once $($Once.Substring(0, 8))")) { continue }
  $err = $tail | Where-Object { $_ -match ' error: ' } | Select-Object -Last 1
  if ($err) { Stop-With "$name's launcher failed: $($err -replace '^\S+ ', '')" }
  if ($tail -match 'starting the runner') {
    Write-Host "started $name (runner v$version)"
    Write-Host "slot: $dir"
    exit 0
  }
}
Stop-With "$name's launcher said nothing in 20 seconds; its slot.log: $dir\slot.log"
