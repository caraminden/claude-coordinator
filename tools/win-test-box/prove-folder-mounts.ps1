# Proof for #2499: same partition/format/mount steps as new-test-box.ps1, on a 2 GB scratch VHDX. No VM, no box touched.
# Run in an ADMIN PowerShell on cara-desktop. Watch the screen: no Explorer window or "not accessible" popup should appear.
$ErrorActionPreference = 'Stop'
$vhd = Join-Path $env:TEMP 'citadel-2499-scratch.vhdx'
$mnt = Join-Path $env:TEMP 'citadel-2499-mnt'
$w = "$mnt\win"; $s = "$mnt\efi"
$lettersBefore = (Get-Volume).DriveLetter -join ','
if (Test-Path $vhd) { throw "$vhd exists; delete it first" }
New-VHD -Path $vhd -SizeBytes 2GB -Dynamic | Out-Null
$disk = Mount-VHD -Path $vhd -PassThru | Get-Disk
try {
  New-Item -ItemType Directory -Force $w, $s | Out-Null
  Initialize-Disk -Number $disk.Number -PartitionStyle GPT
  $efi = New-Partition -DiskNumber $disk.Number -Size 260MB -GptType '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'
  Format-Volume -Partition $efi -FileSystem FAT32 -NewFileSystemLabel System -Confirm:$false | Out-Null
  New-Partition -DiskNumber $disk.Number -Size 16MB -GptType '{e3c9e316-0b5c-4db8-817d-f92df00215ae}' | Out-Null
  $win = New-Partition -DiskNumber $disk.Number -UseMaximumSize
  Format-Volume -Partition $win -FileSystem NTFS -NewFileSystemLabel Windows -Confirm:$false | Out-Null
  foreach ($m in @(@($win, $w), @($efi, $s))) {
    $part = Get-Partition -DiskNumber $disk.Number -PartitionNumber $m[0].PartitionNumber
    if ($part.DriveLetter) { Write-Host "automount gave letter $($part.DriveLetter); removing"; Remove-PartitionAccessPath -DiskNumber $disk.Number -PartitionNumber $part.PartitionNumber -AccessPath "$($part.DriveLetter):\" }
    Add-PartitionAccessPath -DiskNumber $disk.Number -PartitionNumber $part.PartitionNumber -AccessPath $m[1]
  }
  if (-not (Test-Path "$w\") -or -not (Test-Path "$s\")) { throw 'folders did not mount' }
  Write-Host "Letters before: $lettersBefore"
  Write-Host "Letters now:    $((Get-Volume).DriveLetter -join ',')   (must match)"
  Get-Partition -DiskNumber $disk.Number | Format-Table PartitionNumber, DriveLetter, Size, @{n='AccessPaths';e={$_.AccessPaths -join ' '}} -AutoSize | Out-String | Write-Host

  # dism apply into the NTFS folder path: capture a tiny image, apply it.
  $src = Join-Path $env:TEMP 'citadel-2499-src'; $wim = Join-Path $env:TEMP 'citadel-2499.wim'
  New-Item -ItemType Directory -Force "$src\Windows\System32" | Out-Null
  Set-Content "$src\Windows\System32\hello.txt" 'hi'
  New-WindowsImage -ImagePath $wim -CapturePath $src -Name test | Out-Null
  Expand-WindowsImage -ImagePath $wim -Index 1 -ApplyPath "$w\" | Out-Null
  if (-not (Test-Path "$w\Windows\System32\hello.txt")) { throw 'dism apply did not land in the folder path' }
  Write-Host 'dism apply to folder path: OK'

  # bcdboot (this PC's) writing boot files to the EFI folder path, as the script's /s $s does.
  $ErrorActionPreference = 'Continue'
  $out = & "$env:SystemRoot\System32\bcdboot.exe" "$env:SystemRoot" /s $s /f UEFI /v 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  Write-Host "bcdboot exit code: $code"
  Write-Host ($out | Select-Object -Last 6 | Out-String)
  Write-Host "EFI folder now holds: $((Get-ChildItem $s -Recurse -File | Measure-Object).Count) files (expect > 0, e.g. EFI\Microsoft\Boot\bootmgfw.efi)"
} finally {
  foreach ($f in $w, $s) {
    Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue | Where-Object { $_.AccessPaths -contains "$f\" } |
      ForEach-Object { Remove-PartitionAccessPath -DiskNumber $disk.Number -PartitionNumber $_.PartitionNumber -AccessPath $f -ErrorAction SilentlyContinue }
  }
  Dismount-VHD -Path $vhd
  Remove-Item $mnt -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $vhd, (Join-Path $env:TEMP 'citadel-2499.wim') -Force -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $env:TEMP 'citadel-2499-src') -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "Cleanup: mnt folder exists = $(Test-Path $mnt); vhdx exists = $(Test-Path $vhd); letters = $((Get-Volume).DriveLetter -join ',')"
}
