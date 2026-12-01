<#
.SYNOPSIS
  Installs Visual Studio 2022 Build Tools with its C++ workload and that workload's recommended parts (MSVC and the
  Windows SDK), quietly, so Rust's Windows builds link here (#2529).

.DESCRIPTION
  The CI runner agent runs it as SYSTEM when the PC's owner presses Install C++ Build Tools on the Machines page's CI
  card (Cara, 2026-11-30: "Why cant this be done automatically like the rest of the setup is supposed to be??"). As
  SYSTEM it needs no UAC prompt, so nobody has to be at the PC. It runs the installer winget's
  Microsoft.VisualStudio.2022.BuildTools package runs, with the options Peek Auras' setup-runner.ps1 -WithMsvc gives it
  (--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended); winget itself isn't there for SYSTEM.

  The bootstrapper comes from Microsoft's own link and runs only with a valid Microsoft signature. A Build Tools install
  already here (half done: no SDK, as caras-laptop's was) is modified to add the workload instead.

  Ends 0 when the installer said done, 3010 when it said a restart finishes it, and anything else on a failure, with
  the reason on its last line.
#>
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$programs = ${env:ProgramFiles(x86)}
if (-not $programs) { $programs = 'C:\Program Files (x86)' }
$vswhere = Join-Path $programs 'Microsoft Visual Studio\Installer\vswhere.exe'
$existing = $null
if (Test-Path $vswhere) {
  $existing = & $vswhere -nologo -products Microsoft.VisualStudio.Product.BuildTools -latest -property installationPath | Select-Object -First 1
}

$boot = Join-Path $env:TEMP "citadel-vs_buildtools-$PID.exe"
try {
  Write-Output 'install-msvc: downloading the Build Tools installer from Microsoft'
  try {
    Invoke-WebRequest -Uri 'https://aka.ms/vs/17/release/vs_buildtools.exe' -OutFile $boot -UseBasicParsing
  } catch {
    Write-Output "install-msvc: couldn't download the installer from Microsoft: $($_.Exception.Message)"
    exit 2
  }
  $sig = Get-AuthenticodeSignature -FilePath $boot
  if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') {
    Write-Output "install-msvc: the downloaded installer isn't signed by Microsoft (signature $($sig.Status)), so it was not run"
    exit 2
  }

  $opts = '--quiet --wait --norestart --nocache --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
  if ($existing) {
    Write-Output "install-msvc: adding the C++ workload to the Build Tools in $existing"
    $opts = "modify --installPath `"$existing`" $opts"
  } else {
    Write-Output 'install-msvc: installing (Microsoft says nothing while it works; usually 10 to 30 minutes)'
  }
  $p = Start-Process -FilePath $boot -ArgumentList $opts -PassThru -WindowStyle Hidden
  $null = $p.Handle # Windows PowerShell 5.1 forgets the exit code of a process whose handle was never read
  $p.WaitForExit()
  $code = $p.ExitCode
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $boot
}

# The installer's own codes (learn.microsoft.com, "Use command-line parameters to install Visual Studio": exit codes).
$why = switch ($code) {
  0 { 'done' }
  3010 { 'done; a restart of the PC finishes it' }
  1001 { 'another Visual Studio Installer is running on the PC; wait for it to end, then press Install again' }
  1003 { 'Visual Studio is in use on the PC; close it, then press Install again' }
  5004 { 'the install was cancelled' }
  5007 { 'Windows on this PC is too old for Visual Studio 2022 Build Tools' }
  8006 { 'Visual Studio programs are running on the PC; close them, then press Install again' }
  default { "the installer ended with code $code" }
}
if ($code -ne 0 -and $code -ne 3010) {
  # Its log of errors, when it kept one: the newest few lines say what went wrong.
  $log = Get-ChildItem -Path $env:TEMP -Filter 'dd_setup_*_errors.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1
  if ($log) { Get-Content -Path $log.FullName -Tail 20 -ErrorAction SilentlyContinue | ForEach-Object { Write-Output $_ } }
}
Write-Output "install-msvc: $why"
exit $code
