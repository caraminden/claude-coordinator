# Keeps the test box signed in as `citadel` across every restart (#461). Runs inside the box, as
# administrator: guest-setup.ps1 calls it when the box is built, and fix-autologon.ps1 sends it in from
# the host when the box is found at the sign-in screen.
#   -Mode Apply (default): the password never expires; it is stored as the LSA secret Winlogon reads
#       (what Sysinternals Autologon does) and as the registry value; Windows' own sign-in after an
#       update (ARSO) is off; a second copy of the password is kept as the LSA secret
#       L$CitadelAutologon; and this script is saved in C:\citadel-box with a startup task, as
#       SYSTEM, that runs its Guard mode. With no -Password the stored password is left as it was.
#   -Mode Guard (the startup task): when the autologon is off or its password is gone, puts both
#       back from the kept copy, and if nobody is signed in 3 minutes later restarts the box once,
#       gracefully, so it signs in. One line per start in C:\citadel-box\stay-signed-in.log.
#   -Mode Drill: breaks the autologon the way an update does, to test Guard (fix-autologon.ps1 -Drill).
#   -Mode Show: prints what decides whether the box signs in, and changes nothing.
# Why: an update's restart leaves AutoAdminLogon 0 and no password in both places, and the box sits
# at the sign-in screen for hours (2026-11-10, 8 hours; 2026-11-29 on a second box, 9 hours, with
# ARSO off and NoAutoRebootWithLoggedOnUsers 1). Windows 11 ignores that restart policy ("legacy
# policies to manage ... automatic restarts don't apply to Windows 11", learn.microsoft.com
# /windows/deployment/update/waas-restart), and what clears the values is not known, so the box
# no longer relies on preventing either: Guard puts the sign-in back by itself (#2410).
param([string]$Password, [ValidateSet('Apply', 'Show', 'Guard', 'Drill')][string]$Mode = 'Apply')
$ErrorActionPreference = 'Stop'
$self = $MyInvocation.MyCommand.ScriptBlock
$box = 'C:\citadel-box'
$guardTask = 'Citadel stay signed in'
$guardLog = "$box\stay-signed-in.log"
$kept = 'L$CitadelAutologon'
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$system = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
$au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
$ux = 'HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CitadelLsa {
  [StructLayout(LayoutKind.Sequential)] struct US { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct OA { public int Length; public IntPtr Root; public IntPtr Name; public uint Attributes; public IntPtr Sd; public IntPtr Qos; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref OA oa, uint access, out IntPtr handle);
  [DllImport("advapi32.dll")] static extern uint LsaStorePrivateData(IntPtr handle, ref US key, ref US data);
  [DllImport("advapi32.dll")] static extern uint LsaRetrievePrivateData(IntPtr handle, ref US key, out IntPtr data);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr handle);
  [DllImport("advapi32.dll")] static extern uint LsaFreeMemory(IntPtr p);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint status);
  static US Str(string s) { US u = new US(); u.Buffer = Marshal.StringToHGlobalUni(s); u.Length = (ushort)(s.Length * 2); u.MaximumLength = (ushort)(s.Length * 2 + 2); return u; }
  static IntPtr Open(uint access) {
    OA oa = new OA(); oa.Length = Marshal.SizeOf(typeof(OA)); IntPtr h;
    uint st = LsaOpenPolicy(IntPtr.Zero, ref oa, access, out h);
    if (st != 0) throw new System.ComponentModel.Win32Exception(LsaNtStatusToWinError(st));
    return h;
  }
  // null when the secret does not exist
  public static string Get(string key) {
    IntPtr h = Open(0x4); US k = Str(key); IntPtr data = IntPtr.Zero;
    try {
      uint st = LsaRetrievePrivateData(h, ref k, out data);
      if (st == 0xC0000034) return null;
      if (st != 0) throw new System.ComponentModel.Win32Exception(LsaNtStatusToWinError(st));
      if (data == IntPtr.Zero) return "";
      US u = (US)Marshal.PtrToStructure(data, typeof(US));
      return u.Buffer == IntPtr.Zero ? "" : Marshal.PtrToStringUni(u.Buffer, u.Length / 2);
    } finally { if (data != IntPtr.Zero) LsaFreeMemory(data); Marshal.FreeHGlobal(k.Buffer); LsaClose(h); }
  }
  public static void Set(string key, string value) {
    IntPtr h = Open(0x20); US k = Str(key); US v = Str(value);
    try {
      uint st = LsaStorePrivateData(h, ref k, ref v);
      if (st != 0) throw new System.ComponentModel.Win32Exception(LsaNtStatusToWinError(st));
    } finally { Marshal.FreeHGlobal(k.Buffer); Marshal.FreeHGlobal(v.Buffer); LsaClose(h); }
  }
}
'@

function Set-Reg([string]$Key, [string]$Name, $Value, [string]$Type = 'DWord') {
  if (-not (Test-Path $Key)) { New-Item -Path $Key -Force | Out-Null }
  New-ItemProperty -Path $Key -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
}

function Set-Autologon([string]$Secret) {
  [CitadelLsa]::Set('DefaultPassword', $Secret)
  if ([CitadelLsa]::Get('DefaultPassword') -cne $Secret) { throw 'the LSA secret DefaultPassword did not read back' }
  # shortcut: the password also sits in the registry, as Windows' own autologon keeps it; it's a local
  # account in a VM nobody else reaches. Drop the registry copy if that ever matters: the secret is enough.
  Set-Reg $winlogon DefaultPassword $Secret String
  Set-Reg $winlogon AutoAdminLogon '1' String
  Set-Reg $winlogon DefaultUserName 'citadel' String
  Set-Reg $winlogon DefaultDomainName $env:COMPUTERNAME String
  Remove-ItemProperty -Path $winlogon -Name AutoLogonCount -ErrorAction SilentlyContinue
}
function Test-SignedIn { [bool]((Get-CimInstance Win32_ComputerSystem).UserName -or (Get-Process explorer -ErrorAction SilentlyContinue)) }

if ($Mode -eq 'Guard') {
  function Note([string]$t) { Add-Content -Path $guardLog -Value "$((Get-Date).ToUniversalTime().ToString('u')) $t" }
  try {
    $on = (Get-ItemProperty $winlogon -ErrorAction SilentlyContinue).AutoAdminLogon
    $secret = [CitadelLsa]::Get('DefaultPassword')
    $state = "AutoAdminLogon '$on', stored password $(if ($secret) { 'present' } elseif ($null -eq $secret) { 'MISSING' } else { 'BLANK' })"
    $keep = [CitadelLsa]::Get($kept)
    if ($on -eq '1' -and $secret) { Note "start: $state, kept password $(if ($keep) { 'present' } else { 'MISSING' }). Fine."; return }
    if (-not $keep) { Note "start: $state. No kept password to put back: run fix-autologon.ps1 on the host."; return }
    Set-Autologon $keep
    Note "start: $state. Put the autologon back."
    # An update's first start restarts itself within a minute and ends this wait; only a start that
    # stays up with nobody signed in needs the restart.
    Start-Sleep -Seconds 180
    if (Test-SignedIn) { Note 'signed in; no restart needed.'; return }
    $mark = "$box\stay-signed-in.restarted"
    if ((Test-Path $mark) -and ((Get-Date) - (Get-Item $mark).LastWriteTime).TotalMinutes -lt 30) { Note 'nobody signed in, and already restarted for this in the last 30 minutes: giving up. Run fix-autologon.ps1 on the host.'; return }
    Set-Content -Path $mark -Value (Get-Date).ToUniversalTime().ToString('u')
    Note 'nobody signed in: restarting to sign in.'
    shutdown.exe /r /t 5 /c 'Citadel: signing citadel back in' | Out-Null
    if ($LASTEXITCODE) { Remove-Item $mark -ErrorAction SilentlyContinue; Note "shutdown.exe refused the restart (exit $LASTEXITCODE)." }
  } catch { Note "failed: $($_.Exception.Message)"; throw }
  return
}

if ($Mode -eq 'Drill') {
  if (-not [CitadelLsa]::Get($kept)) { throw 'no kept password: run Apply with -Password first' }
  if (-not (Get-ScheduledTask -TaskName $guardTask -ErrorAction SilentlyContinue)) { throw "the task '$guardTask' is missing: run Apply first" }
  Remove-Item "$box\stay-signed-in.restarted" -ErrorAction SilentlyContinue
  [CitadelLsa]::Set('DefaultPassword', '')
  Remove-ItemProperty -Path $winlogon -Name DefaultPassword -ErrorAction SilentlyContinue
  Set-Reg $winlogon AutoAdminLogon '0' String
  "Drill: AutoAdminLogon 0 and no stored password, as an update's restart leaves them"
  return
}

if ($Mode -eq 'Show') {
  $ErrorActionPreference = 'Continue'
  function Head([string]$t) { ''; "== $t" }
  function Invoke-Safely([scriptblock]$b) { try { & $b } catch { "  (could not read: $($_.Exception.Message))" } }
  function Reg([string]$key, [string[]]$names) {
    $p = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue
    foreach ($n in $names) {
      $v = if ($p) { $p.$n } else { $null }
      "  {0,-34} {1}" -f $n, $(if ($null -eq $v) { '(not set)' } else { "'$v'" })
    }
  }
  # Never the password itself: only whether one is stored and whether it is the one typed.
  function Get-SecretState([string]$name, $stored) {
    $state = if ($null -eq $stored) { 'MISSING' }
    elseif (-not $stored) { 'BLANK' }
    elseif (-not $Password) { 'present' }
    elseif ($stored -ceq $Password) { 'present, matches the password you typed' }
    else { 'present, DIFFERENT from the password you typed' }
    "  {0,-34} {1}" -f $name, $state
  }
  Head 'Windows'
  Invoke-Safely {
    $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $os = Get-CimInstance Win32_OperatingSystem
    $user = (Get-CimInstance Win32_ComputerSystem).UserName
    "  $($os.Caption) $($cv.DisplayVersion), build $($cv.CurrentBuild).$($cv.UBR)"
    "  last boot $($os.LastBootUpTime.ToUniversalTime().ToString('u')), now $((Get-Date).ToUniversalTime().ToString('u')), time zone $((Get-TimeZone).Id)"
    "  signed in at the console: $(if ($user) { $user } else { 'nobody' })"
  }
  Head 'Autologon (Winlogon). It needs AutoAdminLogon 1 and a stored password'
  Reg $winlogon 'AutoAdminLogon', 'DefaultUserName', 'DefaultDomainName', 'AutoLogonCount', 'AutoLogonSID', 'LegalNoticeCaption', 'LegalNoticeText'
  Invoke-Safely { Get-SecretState 'DefaultPassword (registry)' (Get-ItemProperty $winlogon -ErrorAction SilentlyContinue).DefaultPassword }
  Invoke-Safely { Get-SecretState 'DefaultPassword (LSA secret)' ([CitadelLsa]::Get('DefaultPassword')) }
  Head 'What puts it back by itself (the startup task and its kept password)'
  Invoke-Safely { $t = Get-ScheduledTask -TaskName $guardTask -ErrorAction SilentlyContinue; "  {0,-34} {1}" -f "task '$guardTask'", $(if ($t) { "$($t.State), runs as $($t.Principal.UserId)" } else { 'MISSING' }) }
  Invoke-Safely { Get-SecretState 'kept password (LSA secret)' ([CitadelLsa]::Get($kept)) }
  Invoke-Safely { if (Test-Path $guardLog) { Get-Content $guardLog -Tail 8 | ForEach-Object { "  $_" } } else { '  no log yet' } }
  Head 'Things that switch autologon off'
  Reg $system 'DisableAutomaticRestartSignOn', 'LegalNoticeCaption', 'LegalNoticeText'
  "  {0,-34} {1}" -f 'EAS policies key', $(if (Test-Path 'HKLM:\SYSTEM\CurrentControlSet\Control\EAS\Policies') { 'PRESENT (blocks autologon)' } else { '(not there)' })
  Invoke-Safely { Get-LocalUser citadel | ForEach-Object { "  citadel: enabled $($_.Enabled), password last set $($_.PasswordLastSet), expires $(if ($_.PasswordExpires) { $_.PasswordExpires } else { 'never' })" } }
  Head 'Restarts and shutdowns (System log, newest first; 41 and 6008 are hard resets)'
  Invoke-Safely {
    Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 1074, 6008, 41 } -MaxEvents 12 -ErrorAction Stop |
      ForEach-Object { "  $($_.TimeCreated.ToUniversalTime().ToString('u')) [$($_.Id)] $((($_.Message -split "`r?`n") | Where-Object { $_.Trim() } | Select-Object -First 3) -join ' | ')" }
  }
  Head 'Failed sign-ins (Security 4625, newest first)'
  Invoke-Safely {
    $ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4625 } -MaxEvents 8 -ErrorAction SilentlyContinue)
    if (-not $ev) { '  none logged' }
    foreach ($e in $ev) {
      $f = @{}; foreach ($d in ([xml]$e.ToXml()).Event.EventData.Data) { $f[$d.Name] = $d.'#text' }
      "  $($e.TimeCreated.ToUniversalTime().ToString('u')) user '$($f.TargetUserName)' type $($f.LogonType) status $($f.Status) sub $($f.SubStatus) by $($f.ProcessName)"
    }
  }
  Head 'Windows Update'
  Reg $au 'NoAutoRebootWithLoggedOnUsers', 'AUOptions', 'ScheduledInstallDay', 'ScheduledInstallTime'
  Reg $ux 'ActiveHoursStart', 'ActiveHoursEnd'
  Invoke-Safely { Get-HotFix | Sort-Object InstalledOn -Descending -ErrorAction SilentlyContinue | Select-Object -First 6 | ForEach-Object { "  $($_.HotFixID) $($_.Description) installed $($_.InstalledOn)" } }
  Head 'Who has the screen right now (C:\citadel-box\screen.lock)'
  Invoke-Safely { if (Test-Path C:\citadel-box\screen.lock) { "  $(Get-Content C:\citadel-box\screen.lock -Raw)" } else { '  nobody' } }
  return
}

# Windows' default maximum password age is 42 days, and an expired password stops autologon.
net.exe accounts /maxpwage:unlimited | Out-Null
Set-LocalUser -Name citadel -PasswordNeverExpires $true
# With no -Password the password already stored is the one kept, so a box built before #2410 gets its copy.
$keep = if ($Password) { $Password } else { [CitadelLsa]::Get('DefaultPassword') }
if ($keep) {
  Set-Autologon $keep
  [CitadelLsa]::Set($kept, $keep)
  if ([CitadelLsa]::Get($kept) -cne $keep) { throw "the LSA secret $kept did not read back" }
}
# ARSO: Windows' own one-time sign-in after an update. Off, so it can't be what clears the values.
Set-Reg $system DisableAutomaticRestartSignOn 1
# Windows 11 ignores NoAutoRebootWithLoggedOnUsers (see the top): updates restart the box at night,
# outside the active hours below, and the Guard task is what makes that harmless.
Set-Reg $au NoAutoRebootWithLoggedOnUsers 1
Set-Reg $au AUOptions 4
Set-Reg $au ScheduledInstallDay 0
Set-Reg $au ScheduledInstallTime 3
Set-Reg $ux ActiveHoursStart 6
Set-Reg $ux ActiveHoursEnd 23
# The Guard task: this script, saved in the box, at every start as SYSTEM.
if (-not (Test-Path $box)) { New-Item -ItemType Directory -Path $box | Out-Null }
if ($PSCommandPath -ne "$box\stay-signed-in.ps1") { Set-Content -Path "$box\stay-signed-in.ps1" -Value $self.ToString() -Encoding UTF8 }
Register-ScheduledTask -TaskName $guardTask -Force `
  -Action (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File $box\stay-signed-in.ps1 -Mode Guard") `
  -Trigger (New-ScheduledTaskTrigger -AtStartup) `
  -Principal (New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest) `
  -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)) | Out-Null
# Proof the task runs as SYSTEM and reads the secrets: its line in the log.
$lines = if (Test-Path $guardLog) { @(Get-Content $guardLog).Count } else { 0 }
Start-ScheduledTask -TaskName $guardTask
$line = $null
foreach ($i in 1..30) { Start-Sleep -Seconds 1; if ((Test-Path $guardLog) -and @(Get-Content $guardLog).Count -gt $lines) { $line = @(Get-Content $guardLog)[-1]; break } }
if ($keep -and $line -notlike '*kept password present. Fine.') { throw "the task '$guardTask' did not report a working autologon and its kept password within 30 s (its line: $line). If the box started under 3 minutes ago the task may be mid-repair: run this again then." }
if ($keep) { "Signs in as citadel at every start$(if (-not $Password) { ' (stored password left as it was)' }); password never expires; Windows' sign-in after updates off" }
else { 'WARNING: no password is stored and none was given, so the box will not sign itself in: run fix-autologon.ps1 on the host' }
"The task '$guardTask' puts the sign-in back after an update's restart. Its check just now: $line"
