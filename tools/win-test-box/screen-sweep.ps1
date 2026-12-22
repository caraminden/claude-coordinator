# Clears what a screen job left on the test box's screen (#2810), so the next holder starts clean. Called by both
# holders of the screen lock while they hold it: screen-lock.ps1's CI hooks, and Citadel's machine agent
# (public/machine-agent.mjs, screenSweep) around a minion's task.
#   -Before -Who <name> -What <job> [-Root <pid>]   just after the lock is taken: clears what a holder that never swept (a crash) left, then writes down every window already open.
#   -After     just before the lock is let go: closes the windows this job opened and left, and says what it closed.
# Both turn notifications back off: guest-setup.ps1 sets that once, but a scheme's own toast test turns them on for its
# run, and one that is stopped or crashes never turns them off again (Cantrips, 2026-12-21).
# It closes a window only when it is new since -Before AND its program started since then AND nothing that was running
# before the job started that program (its parents lead to the job, or to a process that has ended). Any other new window
# (Explorer's, a store app's, a person's, a build's running beside the job) is named and left alone. Windows that were
# there before are never touched. Lines name programs only, since a CI log can be public; screen-leftovers.log beside
# this file also has the titles.
# Only a test box has this file: a lent PC someone sits at takes the lock too, and must never be swept.
# With neither switch it only defines its functions (test/screen-sweep.test.ts). Windows PowerShell 5.1 and PowerShell 7.
param([switch]$Before, [switch]$After, [string]$Who = '', [string]$What = '', [int]$Root = 0)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$record = Join-Path $PSScriptRoot 'screen-before.json'
$leftLog = Join-Path $PSScriptRoot 'screen-leftovers.log'
# The box's own, which can restart during a job and then look like something it started.
$ownNames = 'explorer.exe', 'sihost.exe', 'ctfmon.exe', 'dwm.exe', 'Runner.Listener.exe', 'Runner.Worker.exe', 'tailscale-ipn.exe', 'tailscaled.exe'
$ownCommands = 'machine-agent\.mjs|runner-agent\.mjs|worker-agent\.mjs|machine-worker\.mjs|\\run(-helper)?\.cmd'

function Add-WindowType {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CitadelSweep {
    public class Win { public long Hwnd; public int Pid; public string Class; public string Title; }
    delegate bool EnumProc(IntPtr hwnd, IntPtr param);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr param);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

    // Every window a person could see: visible, not cloaked (store apps keep hidden ones), and with a size.
    public static List<Win> All() {
        var found = new List<Win>();
        EnumWindows(delegate (IntPtr h, IntPtr p) {
            RECT r; int cloaked; uint pid;
            if (!IsWindowVisible(h) || !GetWindowRect(h, out r) || r.Right <= r.Left || r.Bottom <= r.Top) return true;
            if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
            GetWindowThreadProcessId(h, out pid);
            var title = new StringBuilder(200); var cls = new StringBuilder(200);
            GetWindowText(h, title, 200); GetClassName(h, cls, 200);
            found.Add(new Win { Hwnd = h.ToInt64(), Pid = (int)pid, Class = cls.ToString(), Title = title.ToString() });
            return true;
        }, IntPtr.Zero);
        return found;
    }
    public static void Close(long hwnd) { PostMessage(new IntPtr(hwnd), 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
'@
}

function Get-ScreenWindow { [CitadelSweep]::All() }
function Close-ScreenWindow([long]$Hwnd) { [CitadelSweep]::Close($Hwnd) }
function Get-Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

# Every process by pid: its parent, name, command line and when it started (ms).
function Get-ProcessTable {
  $t = @{}
  foreach ($p in Get-CimInstance Win32_Process) {
    $start = if ($p.CreationDate) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } else { 0 }
    $t[[int]$p.ProcessId] = [pscustomobject]@{ Parent = [int]$p.ParentProcessId; Name = "$($p.Name)"; Command = "$($p.CommandLine)"; Start = [long]$start }
  }
  return $t
}

# Whether the job in $Rec started process $Id: walking up its parents reaches the job's own root, or an ended process,
# before anything that was already running when the job began or is the box's own.
function Test-JobStarted($Rec, $Table, [int]$Id) {
  $below = $null
  for ($i = 0; $i -lt 50; $i++) {
    $p = $Table[$Id]
    # Ended, or its pid was given to a newer process since. A window whose own process is unknown is nobody's.
    if (-not $p -or ($below -and $p.Start -gt $below.Start)) { return [bool]$below }
    if ($below -and $Rec.root -and $Id -eq $Rec.root) { return $true }
    if ($p.Start -lt $Rec.at -or $p.Name -in $ownNames -or $p.Command -match $ownCommands) { return $false }
    $below = $p
    $Id = $p.Parent
  }
  return $false
}

function Get-Label($Table, $Windows) {
  @($Windows | ForEach-Object { $p = $Table[[int]$_.Pid]; if ($p) { $p.Name } else { "a program that has ended ($($_.Class))" } } | Group-Object | ForEach-Object { if ($_.Count -gt 1) { "$($_.Name) x$($_.Count)" } else { $_.Name } }) -join ', '
}

function Write-Left([string]$Did, $Rec, $Table, $Windows) {
  $at = (Get-Date).ToUniversalTime().ToString('o')
  $lines = @($Windows | ForEach-Object { $p = $Table[[int]$_.Pid]; "$at $Did, by $($Rec.what) for $($Rec.who): $(if ($p) { $p.Name }) pid $($_.Pid) [$($_.Class)] `"$($_.Title -replace '[\x00-\x1f]', ' ')`"" })
  try {
    if ((Test-Path $leftLog) -and (Get-Item $leftLog).Length -gt 1MB) { Move-Item -Force $leftLog "$leftLog.old" }
    Add-Content -Path $leftLog -Value $lines -Encoding UTF8
  } catch { Write-Output "Could not write ${leftLog}: $($_.Exception.Message)" }
}

# Closes what the job in $Rec left and names the rest. $By starts each line: 'This job', or who a crashed holder was.
function Clear-Leftover($Rec, [string]$By, [int]$WaitMs = 3000) {
  $was = @{}
  foreach ($w in @($Rec.windows)) { $was["$w"] = $true }
  $new = @(Get-ScreenWindow | Where-Object { $_ -and -not $was["$($_.Hwnd):$($_.Pid)"] })
  if (-not $new.Count) { return }
  $table = Get-ProcessTable
  $mine = @($new | Where-Object { Test-JobStarted $Rec $table $_.Pid })
  $rest = @($new | Where-Object { $_ -notin $mine })
  if ($mine.Count) {
    # Asked first, so an app can save its state; then ended, since "Save changes?" would only be another window.
    foreach ($w in $mine) { Close-ScreenWindow $w.Hwnd }
    $ids = @($mine | ForEach-Object { [int]$_.Pid } | Select-Object -Unique)
    $until = (Get-Now) + $WaitMs
    while ((Get-Now) -lt $until -and @(Get-Process -Id $ids -ErrorAction SilentlyContinue).Count) { Start-Sleep -Milliseconds 100 }
    foreach ($p in @(Get-Process -Id $ids -ErrorAction SilentlyContinue)) {
      # Only the process judged above: its pid may have been given to another since.
      $start = try { ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch { 0 }
      if ([math]::Abs($start - $table[[int]$p.Id].Start) -lt 1000) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    }
    Write-Output "$By left $($mine.Count) window(s) open, closed now: $(Get-Label $table $mine)."
    Write-Left 'closed' $Rec $table $mine
  }
  if ($rest.Count) {
    Write-Output "$By ended with $($rest.Count) new window(s) it did not start itself, left open: $(Get-Label $table $rest)."
    Write-Left 'left open' $Rec $table $rest
  }
}

# Windows reads the setting when its notification service starts, and a toast already up stays until its host does.
function Reset-Notification([string]$By, [string]$Key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications') {
  if ((Get-ItemProperty $Key -ErrorAction SilentlyContinue).ToastEnabled -eq 0) { return }
  if (-not (Test-Path $Key)) { New-Item -Path $Key -Force | Out-Null }
  New-ItemProperty -Path $Key -Name ToastEnabled -Value 0 -PropertyType DWord -Force | Out-Null
  Get-Service 'WpnUserService*' | Restart-Service -Force -ErrorAction SilentlyContinue
  Get-Process ShellExperienceHost -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Write-Output "$By left Windows notifications on; they are off again."
}

function Read-Record {
  try { $r = [IO.File]::ReadAllText($record) | ConvertFrom-Json } catch { return $null }
  if ($r -and $r.at) { return $r }
}

if ($Before) {
  Add-WindowType
  $old = Read-Record
  $by = if ($old) { "Before this, $($old.what) for $($old.who)" } else { 'Something before this' }
  Reset-Notification $by
  if ($old) { Clear-Leftover $old $by }
  $windows = @(Get-ScreenWindow | ForEach-Object { "$($_.Hwnd):$($_.Pid)" })
  $new = [ordered]@{ who = $Who; what = $What; at = (Get-Now); root = $Root; windows = $windows } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($record, $new, (New-Object Text.UTF8Encoding($false)))
  exit 0
}
if ($After) {
  $rec = Read-Record
  Reset-Notification 'This job'
  if ($rec) { Add-WindowType; Clear-Leftover $rec 'This job' }
  Remove-Item $record -Force -ErrorAction SilentlyContinue
  exit 0
}
