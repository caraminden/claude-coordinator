<#
.SYNOPSIS
  Prints one line of JSON about this PC's load, for the runner agent's load samples.

.DESCRIPTION
  Citadel #534. Read-only: it changes nothing and touches no runner. The runner agent (runner-agent.mjs) runs it every
  30 seconds and works the numbers out itself; this only reads what Node can't see on Windows:
    jobs      each slot runner's job CPU seconds (launch-slot.ps1's job, ended processes too) as [listener pid, seconds]
    procs     every process as [pid, parent pid, path, CPU seconds so far, memory bytes, its command line up to the
              first `_work` (a runner's work folder), or '' when it names none]: Git Bash cuts a build off from its
              runner, so that is how the agent finds whose it is (#2391)
    queue     threads waiting for a core (the processor queue length)
    quser     quser's lines, for whether a person is at the PC and how long since their last input
    hv        with Hyper-V on, the PC's true CPU % (the host's own counters leave guests out) and each VM's share,
              as the sum of its virtual processors' percentages
    temp      the hottest ACPI thermal zone in C, where the firmware reports one
    restarts  with -Restarts: when the PC came back from a restart with no clean shutdown (Kernel-Power 41),
              over the last 14 days
  Anything it can't read is null, never an error: a sample with gaps beats no sample.
#>
[CmdletBinding()]
param([switch]$Restarts)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

function Read-OrNull([scriptblock]$Block) {
  try { & $Block } catch { $null }
}

$procs = @(Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId, ExecutablePath, CommandLine, KernelModeTime, UserModeTime, WorkingSetSize FROM Win32_Process' | ForEach-Object {
    $c = [string]$_.CommandLine
    $i = $c.IndexOf('_work', [StringComparison]::OrdinalIgnoreCase)
    # The 200 characters before it hold the runner's folder; a rustc's whole line can run to kilobytes.
    $s = [math]::Max(0, $i - 200)
    $cmd = if ($i -ge 0) { $c.Substring($s, [math]::Min($c.Length, $i + 6) - $s) } else { '' }
    , @([int]$_.ProcessId, [int]$_.ParentProcessId, [string]$_.ExecutablePath, [math]::Round(([double]$_.KernelModeTime + [double]$_.UserModeTime) / 1e7, 2), [long]$_.WorkingSetSize, $cmd)
  })

# Each slot runner's job (launch-slot.ps1 makes it, #2521) as [listener pid, CPU seconds of everything that ran in it,
# ended processes too]. A runner with no job is left out, and the agent counts its processes one by one.
$jobs = @(Read-OrNull {
    $listeners = @($procs | Where-Object { $_[2] -match '^(.*)\\bin(\.[\d.]+)?\\Runner\.Listener\.exe$' })
    if ($listeners.Count) {
      Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class SlotJobRead {
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodUserTime; public long ThisPeriodKernelTime;
    public uint PageFaults; public uint TotalProcesses; public uint ActiveProcesses; public uint TerminatedProcesses;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, int size, IntPtr returned);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  // CPU seconds, or -1 when there is no such job.
  public static double Seconds(string name) {
    IntPtr job = OpenJobObjectW(0x4, false, name);
    if (job == IntPtr.Zero) return -1;
    try {
      Accounting a;
      if (!QueryInformationJobObject(job, 1, out a, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) return -1;
      return (a.TotalUserTime + a.TotalKernelTime) / 1e7;
    } finally { CloseHandle(job); }
  }
}
'@
      foreach ($l in $listeners) {
        $null = $l[2] -match '^(.*)\\bin(\.[\d.]+)?\\Runner\.Listener\.exe$'
        $sec = [SlotJobRead]::Seconds('Global\CitadelPoolSlot-' + ($Matches[1].TrimEnd('\').ToLowerInvariant() -replace '[^a-z0-9]+', '-'))
        if ($sec -ge 0) { , @($l[0], [math]::Round($sec, 2)) }
      }
    }
  })

$queue = Read-OrNull { [int](Get-CimInstance -ClassName Win32_PerfFormattedData_PerfOS_System).ProcessorQueueLength }

$quser = Read-OrNull {
  $old = $ErrorActionPreference
  # quser writes "No User exists" to stderr and exits 1 with nobody logged on: that is an answer, not an error.
  $ErrorActionPreference = 'Continue'
  try { @(& "$env:SystemRoot\System32\quser.exe" 2>$null | ForEach-Object { [string]$_ }) } finally { $ErrorActionPreference = $old }
}

$hv = Read-OrNull {
  $total = Get-CimInstance -ClassName Win32_PerfFormattedData_HvStats_HyperVHypervisorLogicalProcessor -Filter "Name = '_Total'"
  $vms = @{}
  Get-CimInstance -ClassName Win32_PerfFormattedData_HvStats_HyperVHypervisorVirtualProcessor | Where-Object { $_.Name -ne '_Total' } | ForEach-Object {
    $name = ($_.Name -split ':')[0]
    $vms[$name] = [double]$vms[$name] + [double]$_.PercentTotalRunTime
  }
  @{ total = [double]$total.PercentTotalRunTime; vms = $vms }
}

$temp = Read-OrNull {
  $zones = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature)
  if ($zones.Count) { [math]::Round((($zones | Measure-Object -Property CurrentTemperature -Maximum).Maximum / 10) - 273.15, 1) }
}

$out = @{ procs = $procs; jobs = $jobs; queue = $queue; quser = $quser; hv = $hv; temp = $temp }
if ($Restarts) {
  # Get-WinEvent throws when nothing matches: no hard restarts is an empty list.
  $found = Read-OrNull {
    @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; Id = 41; StartTime = (Get-Date).AddDays(-14) } |
        ForEach-Object { $_.TimeCreated.ToUniversalTime().ToString('o') })
  }
  $out.restarts = if ($null -eq $found) { @() } else { @($found) }
}
[Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 5))
