<#
.SYNOPSIS
  Installs one of the CI tools a scheme can pick for its Windows jobs (#2576): the .NET 8 SDK or Godot 4.7.2 (.NET).

.DESCRIPTION
  The CI runner agent runs it as SYSTEM when Citadel asks (public/tool-install.mjs ToolInstall): the PC lends CI to a scheme
  that ticked the tool on its CI page and the agent's look found it missing (Cara, 2026-12-01: "We also need to fix our
  machine setup so it gets everything it needs automatically, without shell commands"). As SYSTEM it needs no UAC prompt.
  The recipe is the one #2556 proved by hand on the test boxes:

    dotnet-8          Microsoft's dotnet-install.ps1 (run only with a valid Microsoft signature) into
                      C:\Program Files\dotnet, which then goes on the machine PATH: a slot's PATH is Git's bin and the
                      machine PATH (launch-slot.ps1), so a user PATH never reaches a job.
    godot-4.7.2-mono  The release zip from Godot's GitHub releases, checked against its SHA-256, unzipped into C:\Godot.

  The agent writes the slots' GODOT and DOTNET_ROOT lines itself (C:\citadel-pool\@tools.env). Ends 0 when the tool is in
  place, anything else on a failure, with the reason on its last line.
#>
param([Parameter(Mandatory)][ValidateSet('dotnet-8', 'godot-4.7.2-mono')][string]$Tool)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Say([string]$Text) { Write-Output "install-tools: $Text" }
function Fail([string]$Text) { Say $Text; exit 2 }

$work = Join-Path $env:TEMP "citadel-tools-$PID"
New-Item -ItemType Directory -Force -Path $work | Out-Null
try {
  if ($Tool -eq 'dotnet-8') {
    $programs = $env:ProgramFiles
    if (-not $programs) { $programs = 'C:\Program Files' }
    $dir = Join-Path $programs 'dotnet'
    $script = Join-Path $work 'dotnet-install.ps1'
    Say 'downloading dotnet-install.ps1 from Microsoft'
    try { Invoke-WebRequest -Uri 'https://dot.net/v1/dotnet-install.ps1' -OutFile $script -UseBasicParsing }
    catch { Fail "couldn't download dotnet-install.ps1 from Microsoft: $($_.Exception.Message)" }
    $sig = Get-AuthenticodeSignature -FilePath $script
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') {
      Fail "the downloaded dotnet-install.ps1 isn't signed by Microsoft (signature $($sig.Status)), so it was not run"
    }
    Say "installing the .NET 8 SDK into $dir"
    $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script -Channel 8.0 -InstallDir $dir -NoPath
    if ($LASTEXITCODE -ne 0) { Fail "dotnet-install.ps1 ended with code $LASTEXITCODE" }
    if (-not (Test-Path -LiteralPath (Join-Path $dir 'dotnet.exe'))) { Fail "dotnet-install.ps1 said done, but $dir has no dotnet.exe" }
    $path = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    if (@($path -split ';' | Where-Object { $_.TrimEnd('\') -ieq $dir }).Count -eq 0) {
      [Environment]::SetEnvironmentVariable('Path', ($path.TrimEnd(';') + ";$dir"), 'Machine')
      Say "added $dir to the machine PATH"
    }
  } else {
    $name = 'Godot_v4.7.2-stable_mono_win64'
    # GitHub's release digest for this zip, as #2556 checked it (2026-12-01).
    $sha = 'a2a48473a7414c5f19fab690518caebb738c09ef9601f6bd2388676a7f53b3c0'
    $zip = Join-Path $work "$name.zip"
    Say "downloading $name.zip from Godot's GitHub releases"
    try { Invoke-WebRequest -Uri "https://github.com/godotengine/godot/releases/download/4.7.2-stable/$name.zip" -OutFile $zip -UseBasicParsing }
    catch { Fail "couldn't download $name.zip: $($_.Exception.Message)" }
    $got = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($got -ne $sha) { Fail "the downloaded zip's SHA-256 is $got, not Godot's $sha, so it was not unpacked" }
    Say 'unpacking into C:\Godot'
    Expand-Archive -LiteralPath $zip -DestinationPath 'C:\Godot' -Force
    $exe = "C:\Godot\$name\${name}_console.exe"
    if (-not (Test-Path -LiteralPath $exe)) { Fail "the zip unpacked, but $exe isn't there" }
  }
} catch {
  Fail $_.Exception.Message
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $work
}
Say 'done'
exit 0
