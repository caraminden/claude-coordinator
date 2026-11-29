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
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$CitadelUrl,
  [Parameter(Mandatory)][string]$Node,
  [Parameter(Mandatory)][string]$AgentDir,
  [Parameter(Mandatory)][string]$MachineToken
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$result = [ordered]@{ git = 'here'; runner = 'failed'; wsl = 'here'; boot = 'failed'; restart = $false; why = [ordered]@{} }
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
& wsl.exe --version *> $null
if ($LASTEXITCODE -ne 0) {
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
  $said = & $Node (Join-Path $AgentDir 'machine-boot-task.mjs') (Join-Path $AgentDir 'machine-agent.mjs') 2>&1 | ForEach-Object { "$_" }
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE) { throw "$said" }
  $result.boot = if ("$said" -match 'already there') { 'same' } elseif ("$said" -match '^Added') { 'added' } else { 'none' }
} catch {
  $result.why.boot = "$_"
}

Save
try { Stop-Transcript | Out-Null } catch { Write-Verbose 'no transcript' }
Write-Host 'Done here: the PowerShell window you pasted in carries on.'
Start-Sleep -Seconds 3
