# Clears what a screen job left on the test box's screen (#2810), so the next holder starts clean. Called by both
# holders of the screen lock while they hold it: screen-lock.ps1's CI hooks, and Citadel's machine agent
# (public/machine-agent.mjs, screenSweep) around a minion's task.
#   -Before -Who <name> -What <job> -Mark <NAME=value> -HolderPid <pid>   just after the lock is taken: clears what a
#              holder that never swept (a crash) left, names what earlier jobs left open, then writes down every window already open.
#   -After     just before the lock is let go: closes the windows this job opened and left, and says what it closed.
# Both turn notifications back off: guest-setup.ps1 sets that once, but a scheme's own toast test turns them on for its
# run, and one that is stopped or crashes never turns them off again (Cantrips, 2026-12-21).
# It closes a window only when it is new since -Before AND its program carries the job's mark: an environment variable
# only that job's processes inherit (the runner's own RUNNER_TRACKING_ID, or the agent's CITADEL_SCREEN_JOB). Any other
# new window (Explorer's, a person's, a build's running beside the job) is left open, and each holder from then on is
# told of it and who had the screen when it came (screen-left.json) until it is gone. Windows that were there before are
# never touched. Lines name programs only, since a CI log can be public; screen-leftovers.log also has the titles.
# Only a test box has this file: a lent PC someone sits at takes the lock too, and must never be swept.
# Last, on both sides, it takes the keyboard focus back from a Windows shell window (Search, a notification's host, shown
# or not): Windows' foreground lock never runs out here, so the next job's window would open behind it (Peek Auras #1438).
# With neither switch it only defines its functions (test/screen-sweep.test.ts). Windows PowerShell 5.1 and PowerShell 7.
param([switch]$Before, [switch]$After, [string]$Who = '', [string]$What = '', [string]$Mark = '', [int]$HolderPid = 0)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$record = Join-Path $PSScriptRoot 'screen-before.json'
$leftLog = Join-Path $PSScriptRoot 'screen-leftovers.log'
$leftFile = Join-Path $PSScriptRoot 'screen-left.json'

function Add-WindowType {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CitadelSweep {
    public class Win { public long Hwnd; public int Pid, By; public string Class; public string Title; }
    delegate bool EnumProc(IntPtr hwnd, IntPtr param);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr param);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint which);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT at);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT at);
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr Hwnd; public uint Message; public IntPtr W, L; public uint Time; public POINT At; public uint Extra; }
    [DllImport("user32.dll")] static extern bool PeekMessage(out MSG m, IntPtr hwnd, uint from, uint to, uint remove);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG m);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string cls, string text, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr module, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

    // Every window a person could see: visible, not cloaked (store apps keep hidden ones), and with a size.
    // By is whose it is: its own process, or for a Windows Terminal window (one process for everybody's) the console
    // program in it, which Windows gives a hidden window owned by the terminal's. With several tabs it stays the terminal.
    public static List<Win> All() {
        var found = new List<Win>();
        var inside = new Dictionary<IntPtr, List<int>>();
        EnumWindows(delegate (IntPtr h, IntPtr p) {
            RECT r; int cloaked; uint pid;
            var cls = new StringBuilder(200);
            GetClassName(h, cls, 200);
            GetWindowThreadProcessId(h, out pid);
            if (cls.ToString() == "PseudoConsoleWindow") {
                IntPtr terminal = GetWindow(h, 4);
                if (!inside.ContainsKey(terminal)) inside[terminal] = new List<int>();
                inside[terminal].Add((int)pid);
                return true;
            }
            if (!IsWindowVisible(h) || !GetWindowRect(h, out r) || r.Right <= r.Left || r.Bottom <= r.Top) return true;
            if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
            var title = new StringBuilder(200);
            GetWindowText(h, title, 200);
            found.Add(new Win { Hwnd = h.ToInt64(), Pid = (int)pid, By = (int)pid, Class = cls.ToString(), Title = title.ToString() });
            return true;
        }, IntPtr.Zero);
        foreach (var w in found) {
            List<int> programs;
            if (inside.TryGetValue(new IntPtr(w.Hwnd), out programs) && programs.Count == 1) w.By = programs[0];
        }
        return found;
    }
    [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr A, Peb, B, C, D, E; }
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr at, byte[] into, IntPtr size, out IntPtr read);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int what, ref PBI info, int size, out int read);

    static byte[] Read(IntPtr process, long at, int size) {
        var b = new byte[size]; IntPtr read;
        return ReadProcessMemory(process, new IntPtr(at), b, new IntPtr(size), out read) && read.ToInt64() == size ? b : null;
    }
    // Whether the process's environment has this NAME=value (the 64-bit PEB's; the runner finds a job's processes this
    // way too). Anything it can't read is false: nobody's, so left open.
    public static bool Has(int pid, string entry) {
        if (IntPtr.Size != 8 || string.IsNullOrEmpty(entry)) return false;
        IntPtr h = OpenProcess(0x0410, false, pid);
        if (h == IntPtr.Zero) return false;
        try {
            var info = new PBI(); int n;
            if (NtQueryInformationProcess(h, 0, ref info, Marshal.SizeOf(info), out n) != 0) return false;
            var b = Read(h, info.Peb.ToInt64() + 0x20, 8);
            if (b == null) return false;
            long parameters = BitConverter.ToInt64(b, 0);
            byte[] at = Read(h, parameters + 0x80, 8), size = Read(h, parameters + 0x3F0, 8);
            if (at == null || size == null) return false;
            long bytes = BitConverter.ToInt64(size, 0);
            if (bytes <= 0 || bytes > 4000000) return false;
            var env = Read(h, BitConverter.ToInt64(at, 0), (int)bytes);
            return env != null && ("\0" + Encoding.Unicode.GetString(env)).Contains("\0" + entry + "\0");
        } finally { CloseHandle(h); }
    }
    // The window with the keyboard focus, visible or not; null while Windows has none.
    public static Win Front() {
        IntPtr h = GetForegroundWindow(); uint pid;
        if (h == IntPtr.Zero) return null;
        var cls = new StringBuilder(200); var title = new StringBuilder(200);
        GetClassName(h, cls, 200); GetWindowText(h, title, 200);
        GetWindowThreadProcessId(h, out pid);
        return new Win { Hwnd = h.ToInt64(), Pid = (int)pid, By = (int)pid, Class = cls.ToString(), Title = title.ToString() };
    }
    // Hands the focus to the desktop. Under the foreground lock only the program last clicked may do that (no key trick
    // but Escape works, and that is for Search alone), so it clicks a small window of its own in the corner first. The
    // click is left out when another window is on top there or a program holds the mouse elsewhere, so none gets it.
    public static void FrontDesktop() {
        POINT was, now, at = new POINT { X = 10, Y = 10 }; MSG m;
        GetCursorPos(out was);
        // Topmost, not in the taskbar; a visible popup with a class that takes clicks.
        IntPtr own = CreateWindowEx(0x88, "Button", "", 0x90000000, 0, 0, 40, 40, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        try {
            SetCursorPos(at.X, at.Y);
            if (GetCursorPos(out now) && now.X == at.X && now.Y == at.Y && WindowFromPoint(at) == own) {
                mouse_event(2, 0, 0, 0, UIntPtr.Zero); mouse_event(4, 0, 0, 0, UIntPtr.Zero);
                for (int i = 0; i < 20 && GetForegroundWindow() != own; i++) {
                    while (PeekMessage(out m, IntPtr.Zero, 0, 0, 1)) DispatchMessage(ref m);
                    System.Threading.Thread.Sleep(20);
                }
            }
            SetCursorPos(was.X, was.Y);
            SetForegroundWindow(GetShellWindow());
        } finally { DestroyWindow(own); }
    }
    public static void Close(long hwnd) { PostMessage(new IntPtr(hwnd), 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
'@
}

function Get-ScreenWindow { [CitadelSweep]::All() }
function Close-ScreenWindow([long]$Hwnd) { [CitadelSweep]::Close($Hwnd) }
function Get-FrontWindow { [CitadelSweep]::Front() }
function Set-DesktopFront { [CitadelSweep]::FrontDesktop() }
function Get-Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

# The process behind a window, and whether it carries the job's mark; null once it has ended.
function Get-Owner([int]$Id, [string]$Mark) {
  $p = Get-Process -Id $Id -ErrorAction SilentlyContinue
  if (-not $p) { return $null }
  # Reading its start time holds on to this very process, so ending it below can't hit a later one with the same pid.
  try { [void]$p.StartTime } catch { Write-Verbose "pid $Id is not ours to open" }
  [pscustomobject]@{ Name = $p.ProcessName; Marked = [CitadelSweep]::Has($Id, $Mark); Process = $p }
}
function Stop-Owner($Owner) {
  try { if (-not $Owner.Process.HasExited) { $Owner.Process.Kill(); [void]$Owner.Process.WaitForExit(2000) } } catch { Write-Verbose "$_" }
}
function Test-Ended($Owner) { try { $Owner.Process.HasExited } catch { $false } }

function Get-Key($Window) { "$($Window.Hwnd):$($Window.Pid)" }
function Get-Label($Names) { @($Names | Group-Object | ForEach-Object { if ($_.Count -gt 1) { "$($_.Name) x$($_.Count)" } else { $_.Name } }) -join ', ' }
# Through a variable: Windows PowerShell 5.1 hands a JSON array on as one item otherwise.
function Read-Json([string]$Path) { try { $v = [IO.File]::ReadAllText($Path) | ConvertFrom-Json; $v } catch { $null } }
function Write-Json([string]$Path, $Value) { [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Compress -Depth 4), (New-Object Text.UTF8Encoding($false))) }

function Write-Left([string]$Did, $Rec, $Windows, $Owners) {
  $at = (Get-Date).ToUniversalTime().ToString('o')
  $lines = @($Windows | ForEach-Object { "$at $Did, by $($Rec.what) for $($Rec.who): $($Owners[[int]$_.By].Name) pid $($_.By) [$($_.Class)] `"$($_.Title -replace '[\x00-\x1f]', ' ')`"" })
  try {
    if ((Test-Path $leftLog) -and (Get-Item $leftLog).Length -gt 1MB) { Move-Item -Force $leftLog "$leftLog.old" }
    Add-Content -Path $leftLog -Value $lines -Encoding UTF8
  } catch { Write-Output "Could not write ${leftLog}: $($_.Exception.Message)" }
}

# Closes what the job in $Rec left and names the rest. $By starts each line: 'This job', or who a crashed holder was.
function Clear-Leftover($Rec, [string]$By, [int]$WaitMs = 3000) {
  $was = @($Rec.windows)
  $new = @(Get-ScreenWindow | Where-Object { $_ -and (Get-Key $_) -notin $was })
  if (-not $new.Count) { return }
  $owners = @{}
  foreach ($w in $new) {
    if ($owners.ContainsKey([int]$w.By)) { continue }
    $o = Get-Owner $w.By $Rec.mark
    $owners[[int]$w.By] = if ($o) { $o } else { [pscustomobject]@{ Name = 'a program that has ended'; Marked = $false } }
    # A test that restarts Explorer hands it the mark, and it is the box's taskbar all the same.
    if ($o.Name -eq 'explorer') { $o.Marked = $false }
  }
  $mine = @($new | Where-Object { $owners[[int]$_.By].Marked })
  if ($mine.Count) {
    # Asked first, so an app can save its state; then ended, since "Save changes?" would only be another window.
    foreach ($w in $mine) { Close-ScreenWindow $w.Hwnd }
    $ends = @($owners.Values | Where-Object { $_.Marked })
    $until = (Get-Now) + $WaitMs
    while ((Get-Now) -lt $until -and @($ends | Where-Object { -not (Test-Ended $_) }).Count) { Start-Sleep -Milliseconds 100 }
    foreach ($o in $ends) { Stop-Owner $o }
  }
  # Looked at again, so nothing is called closed that is still there.
  $open = @(Get-ScreenWindow | Where-Object { $_ } | ForEach-Object { Get-Key $_ })
  $closed = @($mine | Where-Object { (Get-Key $_) -notin $open })
  $rest = @($new | Where-Object { (Get-Key $_) -in $open })
  if ($closed.Count) {
    Write-Output "$By left $($closed.Count) window(s) open, closed now: $(Get-Label ($closed | ForEach-Object { $owners[[int]$_.By].Name }))."
    Write-Left 'closed' $Rec $closed $owners
  }
  if ($rest.Count) {
    Write-Output "$By has $($rest.Count) new window(s) still open, not provably its own or not closing: $(Get-Label ($rest | ForEach-Object { $owners[[int]$_.By].Name }))."
    Write-Left 'left open' $Rec $rest $owners
    $left = @(@(Read-Json $leftFile) | Where-Object { $_ }) + @($rest | ForEach-Object { [pscustomobject]@{ key = (Get-Key $_); name = $owners[[int]$_.By].Name; who = $Rec.who; what = $Rec.what } })
    Write-Json $leftFile $left
  }
}

function Get-Boot { (Get-CimInstance Win32_OperatingSystem).LastBootUpTime }

# A record still here is a holder's that never swept. One from before the last restart says nothing about the windows
# open now. One whose holder is alive lost the lock to a CI job done waiting (screen-lock.ps1's 40 minutes): it may still
# be using its windows, so with no mark they are only named. The same holder back again (the agent's next task) means its
# last job is over and only its sweep failed.
function Clear-Unswept($Rec, [string]$By) {
  if ((Get-Item $record).LastWriteTime -lt (Get-Boot)) { return }
  if ($Rec.pid -and $Rec.pid -ne $HolderPid -and (Get-Process -Id $Rec.pid -ErrorAction SilentlyContinue)) { $Rec.mark = '' }
  Clear-Leftover $Rec $By
}

# Tells this holder which windows earlier jobs left are still open, and forgets the ones that are gone.
function Show-Left {
  $left = @(@(Read-Json $leftFile) | Where-Object { $_ })
  if (-not $left.Count) { return }
  $open = @(Get-ScreenWindow | Where-Object { $_ } | ForEach-Object { Get-Key $_ })
  $still = @($left | Where-Object { $_.key -in $open })
  Write-Json $leftFile $still
  foreach ($g in @($still | Group-Object who, what)) { Write-Output "Still on the screen since $($g.Group[0].what) for $($g.Group[0].who): $(Get-Label $g.Group.name)." }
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

# Gives the focus back to the desktop when a Windows shell window has it (a store app's own window of that kind blocks the
# next job the same way, so it counts). Its process is the box's own, so never ended.
function Reset-Focus([string]$By, $Rec) {
  $core = 'Windows.UI.Core.CoreWindow'
  $held = Get-FrontWindow
  if (-not $held -or $held.Class -ne $core) { return }
  # With no window in front Windows is between two, so that isn't moved yet.
  for ($i = 0; $i -lt 5; $i++) {
    Set-DesktopFront
    Start-Sleep -Milliseconds 300
    $now = Get-FrontWindow
    if ($now -and $now.Class -ne $core) { break }
  }
  $moved = $now -and $now.Class -ne $core
  $name, $to = $held, $now | ForEach-Object { $o = if ($_) { Get-Owner $_.By '' }; if ($o) { $o.Name } else { 'a program that has ended' } }
  if (-not $Rec) { $Rec = [pscustomobject]@{ who = 'nobody known'; what = 'something before this job' } }
  Write-Left $(if ($moved) { 'had the focus, now given back' } else { 'still has the focus' }) $Rec @($held) @{ [int]$held.By = [pscustomobject]@{ Name = $name } }
  $what = "$By left the keyboard focus on $name"
  if ($moved) { Write-Output "$what; it was taken back, and is on $to now." } else { Write-Output "$what, and it would not move: a new window may open behind it." }
}

if ($Before) {
  Add-WindowType
  $old = Read-Json $record
  $by = if ($old) { "Before this, $($old.what) for $($old.who)" } else { 'Something before this' }
  $since = $old -and (Get-Item $record).LastWriteTime -ge (Get-Boot)
  Reset-Notification $by
  Show-Left
  if ($old) { Clear-Unswept $old $by }
  Write-Json $record ([ordered]@{ who = $Who; what = $What; mark = $Mark; pid = $HolderPid; windows = @(Get-ScreenWindow | Where-Object { $_ } | ForEach-Object { Get-Key $_ }) })
  # The focus didn't outlive a restart, so a job from before one isn't to blame for it.
  if ($since) { Reset-Focus $by $old } else { Reset-Focus 'Something before this' $null }
  exit 0
}
if ($After) {
  $rec = Read-Json $record
  Reset-Notification 'This job'
  Add-WindowType
  if ($rec) { Clear-Leftover $rec 'This job' }
  Remove-Item $record -Force -ErrorAction SilentlyContinue
  Reset-Focus 'This job' $rec
  exit 0
}
