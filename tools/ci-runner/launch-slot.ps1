# One-job runner launcher (runner pool P2, #2269): the low-rights half. runner-slot.ps1 -Op Start registers a slot's task
# that runs this as NETWORK SERVICE, from C:\citadel-pool\launch-slot.ps1, which that account can read but not change:
#   powershell.exe -File launch-slot.ps1 -Slot <slot folder> -Once <one-time id> -CitadelUrl <machines url>
# It readies the slot (wipes the last runner's registration files, links bin and externals to the machine's one runner
# copy, copies the copy's own root files, writes .env with the slot's tool homes and its scheme's own lines), then swaps the one-time id for the
# runner's just-in-time config at Citadel and starts the runner with it in ACTIONS_RUNNER_INPUT_JITCONFIG, never on a
# command line or in a file (the runner reads the variable and clears it from its own environment). The runner writes
# its own .runner and .credentials into the slot for the job's length (spec section 3.4) and ends after one job.
# Each step goes to <slot>\slot.log (started afresh, the last run's kept as slot.prev.log), the runner's own output to
# <slot>\runner-console.log: the agent reads both.
param(
  [Parameter(Mandatory)][string]$Slot,
  [Parameter(Mandatory)][string]$Once,
  [Parameter(Mandatory)][string]$CitadelUrl,
  # The slot's own sccache server port (runner-slot.ps1's Get-SlotPort); 0: none set.
  [int]$SccachePort = 0,
  # Its owner's upload cap in Mbit/s (friends' PCs F4), which tools/ci-upload.sh reads from the slot's .env; 0: none.
  [int]$UploadMbps = 0,
  [string]$GitBin = 'C:\Program Files\Git\bin'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$ProgressPreference = 'SilentlyContinue'
$log = Join-Path $Slot 'slot.log'
function Log([string]$Text) { Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $Text" }
# The slot's .env: its own lines, then its scheme's (#2360) from <pool>\<repo>.env, which this machine keeps (an engine's or
# an SDK's path; runner-slot.ps1 seeds it from the scheme's standing runners). A key there replaces the slot's own of that
# name, as Windows reads names (case aside); a line that isn't KEY=VALUE (a # comment) is skipped. Before it, <pool>\@tools.env:
# the runner agent's lines for the CI tools it found (#2576, public/tool-install.mjs), which a scheme's own line replaces.
# `$Last` lines replace all: the slot's own sccache port, which a scheme file seeded before #2305 still holds from one standing runner.
function Merge-SlotEnv([string[]]$Own, [string[]]$Files, [string[]]$Last = @()) {
  $vars = [ordered]@{}
  foreach ($l in $Own) { $i = $l.IndexOf('='); $vars[$l.Substring(0, $i)] = $l.Substring($i + 1) }
  foreach ($File in $Files) {
    if (-not $File -or -not (Test-Path -LiteralPath $File -PathType Leaf)) { continue }
    foreach ($l in @(Get-Content -LiteralPath $File)) {
      if ($l -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { $vars[$Matches[1]] = $Matches[2] }
    }
  }
  foreach ($l in $Last) { $i = $l.IndexOf('='); $vars[$l.Substring(0, $i)] = $l.Substring($i + 1) }
  foreach ($k in $vars.Keys) { "$k=$($vars[$k])" }
}
if (Test-Path -LiteralPath $log) { Move-Item -LiteralPath $log -Destination (Join-Path $Slot 'slot.prev.log') -Force }
Log "launcher once $($Once.Substring(0, [Math]::Min(8, $Once.Length))): $env:USERDOMAIN\$env:USERNAME, pid $PID"
try {
  $pool = Split-Path -Parent (Split-Path -Parent $Slot)
  $version = (Get-Content -LiteralPath (Join-Path $pool 'runner\current') -Raw).Trim()
  $copy = Join-Path $pool "runner\$version"

  # A runner stopped before its job leaves its registration behind (P0, #2266): never start on top of it. The last run's
  # console goes too, so the agent never reads its job as this runner's.
  foreach ($f in '.runner', '.credentials', '.credentials_rsaparams', 'runner-console.log') {
    $p = Join-Path $Slot $f
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
  }
  # Two runners in one folder clash (P0): each slot links to the one copy and keeps its own root files.
  foreach ($d in 'bin', 'externals') {
    $p = Join-Path $Slot $d
    $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    if ($item -and $item.LinkType -eq 'Junction' -and @($item.Target)[0] -eq (Join-Path $copy $d)) { continue }
    # rmdir takes a junction off without touching what it names, and a real folder's links too.
    if ($item) { & cmd.exe /c rmdir /s /q "`"$p`"" }
    & cmd.exe /c mklink /J "`"$p`"" "`"$(Join-Path $copy $d)`"" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "couldn't link $d to the runner copy v$version" }
  }
  Get-ChildItem -LiteralPath $copy -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $Slot $_.Name) -Force }
  # Telemetry off, Git's bash first, and tool homes of the slot's own (as standing runners had, #370), so jobs at once in two
  # slots never share a mise or a cargo.
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $own = @(
    'DOTNET_CLI_TELEMETRY_OPTOUT=1'
    'POWERSHELL_TELEMETRY_OPTOUT=1'
    'DOTNET_NOLOGO=1'
    "PATH=$GitBin;$machinePath"
    "MISE_DATA_DIR=$Slot\tools\mise"
    "MISE_CACHE_DIR=$Slot\tools\mise\cache"
    "MISE_STATE_DIR=$Slot\tools\mise\state"
    "RUSTUP_HOME=$Slot\tools\rustup"
    "CARGO_HOME=$Slot\tools\cargo"
    # sccache's cache in the slot too, held to 4 GB (friends' PCs F3), not NETWORK SERVICE's profile, which nothing measures or cleans.
    "SCCACHE_DIR=$Slot\tools\sccache"
    'SCCACHE_CACHE_SIZE=4G'
  )
  $schemeEnv = Join-Path $pool "$(Split-Path -Leaf (Split-Path -Parent $Slot)).env"
  # Its own sccache server (#2305): a job's processes end with it, sccache's server too, so slots sharing a port broke
  # each other's builds mid-compile (os error 10054).
  $last = if ($SccachePort -gt 0) { @("SCCACHE_SERVER_PORT=$SccachePort") } else { @() }
  if ($UploadMbps -gt 0) { $last += "CITADEL_UPLOAD_MBPS=$UploadMbps" }
  $lines = @(Merge-SlotEnv $own @((Join-Path $pool '@tools.env'), $schemeEnv) $last)
  $lines | Set-Content -LiteralPath (Join-Path $Slot '.env') -Encoding ASCII
  if (Test-Path -LiteralPath $schemeEnv -PathType Leaf) { Log "the slot's .env takes $schemeEnv's lines" }

  # The config, once: Citadel hands it to whoever holds the id first, then forgets it.
  $uri = $CitadelUrl.TrimEnd('/') + '/api/machines/runner-jit'
  try {
    $config = Invoke-RestMethod -Method Post -Uri $uri -Body (@{ once = $Once } | ConvertTo-Json) -ContentType 'application/json' -UseBasicParsing
  } catch {
    $why = if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
    throw "Citadel didn't hand over the runner's config: $why"
  }
  if ($config -isnot [string] -or $config -notmatch '^[A-Za-z0-9+/=]{100,}$') { throw "Citadel's answer isn't a runner config" }
  $env:ACTIONS_RUNNER_INPUT_JITCONFIG = $config
  Remove-Variable config
  # The slot's job (#2521): the runner and all it starts run in it, so the agent (SYSTEM) reads the slot's whole CPU from
  # it, ended processes' too, which Windows keeps nowhere else. Breakaway is refused (the default): Git Bash asks for it
  # whenever a job allows it, so its processes would get out (#1268). sample-load.ps1 names the job from the slot the
  # same way. No job (a desktop slot's person may lack the right to make a Global name) only leaves the agent counting
  # processes as before.
  try {
    Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class SlotJob {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  // The handle stays open for the launcher's life: the job lasts as long as it.
  public static void Join(string name) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, name);
    if (job == IntPtr.Zero || !AssignProcessToJobObject(job, GetCurrentProcess())) throw new System.ComponentModel.Win32Exception();
  }
}
'@
    $jobName = 'Global\CitadelPoolSlot-' + ($Slot.TrimEnd('\').ToLowerInvariant().Replace('\', '/'))
    [SlotJob]::Join($jobName)
    Log "in job $jobName"
  } catch {
    Log "no job, so the agent counts the slot's processes one by one: $($_.Exception.Message)"
  }
  Log "runner v$version, starting the runner"
  & cmd.exe /c "`"$Slot\run.cmd`" > `"$Slot\runner-console.log`" 2>&1"
  $code = $LASTEXITCODE
  $env:ACTIONS_RUNNER_INPUT_JITCONFIG = $null
  Log "runner exited $code"
  exit $code
} catch {
  Log "error: $($_.Exception.Message)"
  exit 1
}
