# The lend paste (friends' PCs F8; Cara, 2026-11-29, take B "One paste, nothing to install first"): set up or update a
# lent Windows PC from one line in normal PowerShell. src/routes/machine-lend.ts serves it with its header, which sets
# $CitadelUrl, $JoinCode (a new PC) or $Machine and $MachineId (an update of that PC, which keeps its token), $NodeVersion and $Resume,
# and puts the agent's task lines (public/machine-setup.js machineRelinkWindows) where AGENT-TASK is below.
# It gets a portable Node, joins (or finds its token), starts the agent, makes the WSL disks sparse, asks Windows for
# admin once (tools/lend/lend-admin.ps1), and after a WSL install runs again by itself at the next sign-in. Each step
# goes to Citadel as it happens, so the Connect page in the browser shows it live.
# $App: Citadel's desktop app runs it (desktop/connect-script.cjs), hidden, and reads each step from a line of its output.
# With $App a new PC is set up from the app's card (#3038): its own words where the paste says to paste again, and the admin step hidden.
# $Fix (#3036, the app's Fix it): only the connection, closed and started again on a fresh copy; no WSL, no word to Citadel, and admin only to start a task an administrator made.
# Plain ASCII only: Windows PowerShell 5.1 reads a downloaded script in the system code page.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $url = $CitadelUrl.TrimEnd('/')
  $dir = Join-Path $env:USERPROFILE 'coordinator-agent'
  New-Item -ItemType Directory -Force $dir | Out-Null
  $steps = [ordered]@{}
  $token = $null
  $name = $Machine
  $again = if ($App) { 'press Try again' } elseif ($Resume) { "press Try again in Citadel's desktop app, or use Update this PC on its card" } else { 'paste this again' }

  # Every step so far, to Citadel (once there is a token to send them with). Best effort: the window says it all too.
  function Send-Step([bool]$Done) {
    if (-not $token -or $Fix) { return }
    $body = @{ steps = @($steps.Values); done = $Done; resume = $Resume; update = (-not $JoinCode -or $Box); app = $App } | ConvertTo-Json -Depth 4 -Compress
    try { Invoke-RestMethod -Method Post -Uri "$url/api/machines/lend" -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 15 | Out-Null } catch { Write-Verbose "progress not sent: $_" }
  }
  function Write-Step([string]$Key, [string]$State, [string]$Text) {
    $steps[$Key] = [ordered]@{ key = $Key; state = $State; text = $Text }
    $color = switch ($State) { 'ok' { 'Green' } 'fail' { 'Red' } 'warn' { 'Yellow' } default { 'Gray' } }
    if ($App) { Write-Host "CITADEL-STEP $($steps[$Key] | ConvertTo-Json -Compress)" }
    else { Write-Host $Text -ForegroundColor $color }
    Send-Step $false
  }
  function Get-File([string]$From, [string]$To) {
    # Beside it first: a download cut off part way leaves the old file whole.
    curl.exe -fsSLo "$To.part" $From
    if ($LASTEXITCODE -and $App) { throw "A download broke off (curl exit $LASTEXITCODE). Try again in a minute." }
    if ($LASTEXITCODE) { throw "Could not download $From (curl exit $LASTEXITCODE): $again." }
    Move-Item -Force "$To.part" $To
  }

  try {
    # After a restart, Tailscale may still be coming up when this runs at sign-in.
    if ($Resume) {
      $up = $false
      foreach ($i in 1..36) {
        try {
          Invoke-WebRequest "$url/lend/ping" -UseBasicParsing -TimeoutSec 5 | Out-Null
          $up = $true
          break
        } catch { Start-Sleep -Seconds 5 }
      }
      if (-not $up) { throw "This PC can't reach Citadel at $url. Is Tailscale on? Then open Update this PC on its card and paste that." }
    }
    Write-Step 'reach' 'ok' "Reached Citadel at $url"

    # 1. A portable Node of the server's version, in a folder of its own per version, so a running agent keeps its own.
    $nodeDir = Join-Path $dir "node-$NodeVersion"
    $node = Join-Path $nodeDir 'node.exe'
    if (Test-Path $node) { Write-Step 'node' 'ok' "Node $NodeVersion is here" }
    else {
      Write-Step 'node' 'running' "Getting Node $NodeVersion (portable, about 30 MB)..."
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
      $zipName = "node-$NodeVersion-win-$arch"
      $dist = "https://nodejs.org/dist/$NodeVersion"
      $zip = Join-Path $env:TEMP "$zipName.zip"
      Get-File "$dist/$zipName.zip" $zip
      $sum = (curl.exe -fsSL "$dist/SHASUMS256.txt") | Select-String -Pattern "^([0-9a-f]{64})  $([regex]::Escape("$zipName.zip"))$" | Select-Object -First 1
      if (-not $sum -or (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower() -ne $sum.Matches[0].Groups[1].Value) { throw "The Node download doesn't match nodejs.org's checksum: $again." }
      $tmp = Join-Path $env:TEMP "citadel-$zipName"
      if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
      New-Item -ItemType Directory -Force $tmp | Out-Null
      # tar.exe (Windows 10 1803 and later) unpacks it in seconds; Expand-Archive takes minutes.
      & tar.exe -xf $zip -C $tmp *> $null
      if ($LASTEXITCODE) { Expand-Archive -Path $zip -DestinationPath $tmp -Force }
      Move-Item (Join-Path $tmp $zipName) $nodeDir
      Remove-Item -Force $zip
      Remove-Item -Recurse -Force $tmp
      Write-Step 'node' 'ok' "Got Node $NodeVersion"
    }
    $env:Path = "$nodeDir;$env:Path"

    # 2. The agent (before anything is stopped, so a failed download leaves the old one as it was), and a new PC's join code
    # swapped for its token; an update finds the token in the task it runs.
    if ($Fix) { Write-Step 'fresh' 'running' 'Getting a fresh copy of the agent...' }
    Get-File "$url/machine-agent.mjs" (Join-Path $dir 'machine-agent.mjs')
    Get-File "$url/machine-boot-task.mjs" (Join-Path $dir 'machine-boot-task.mjs')
    if ($Fix) { Write-Step 'fresh' 'ok' 'Got a fresh copy of the agent' }
    if ($JoinCode) {
      Write-Step 'join' 'running' 'Joining with the code...'
      $j = & $node (Join-Path $dir 'machine-agent.mjs') $url --join $JoinCode --config (Join-Path $dir 'machine-agent.json') --json
      if ($LASTEXITCODE -and $App) { throw 'Citadel did not take this PC. Press Try again.' }
      if ($LASTEXITCODE) { throw 'Citadel did not take the join code: the line above says why. A used or old code needs a new one from Connect a computer.' }
      $j = $j | Select-Object -Last 1 | ConvertFrom-Json
      $name = $j.name
      $token = $j.token
      Write-Step 'join' 'ok' "Joined as $name"
    } else {
      $task = Get-ScheduledTask -TaskName "Coordinator agent ($name)" -ErrorAction SilentlyContinue | Select-Object -First 1
      if (-not $task -and $MachineId) {
        # Renamed in Citadel since it joined: its task keeps the name it had then, and its token starts with its id.
        $task = Get-ScheduledTask -TaskName 'Coordinator agent (*)' -ErrorAction SilentlyContinue | Where-Object { "$(@($_.Actions)[0].Arguments)" -match "ccm_$($MachineId)_" } | Select-Object -First 1
        if ($task) { $name = [regex]::Match($task.TaskName, '^Coordinator agent \((.+)\)$').Groups[1].Value }
      }
      $found = if ($task) { [regex]::Match("$(@($task.Actions)[0].Arguments)", 'ccm_\d+_[\w-]{43}') } else { $null }
      if ($Fix -and (-not $found -or -not $found.Success)) { throw "Windows no longer has the task that runs $name's connection, so there is nothing to start. Connect this computer again on the Machines page." }
      if (-not $found -or -not $found.Success) { throw "This PC has no agent for $name. Paste this on the PC that is $name, or use Connect a computer for a new one." }
      $token = $found.Value
      Write-Step 'join' 'ok' "Found $name's agent: it keeps its token, roles and schemes"
    }

    # What is left of the old one goes before the fresh one starts, a hung one included; what won't go is named, not waited on.
    if ($Fix) {
      Write-Step 'close' 'running' 'Closing what is left of the old one...'
      Get-ScheduledTask -TaskName "Coordinator agent ($name)", "Coordinator agent ($name) at boot" -ErrorAction SilentlyContinue | Stop-ScheduledTask -ErrorAction SilentlyContinue
      foreach ($i in 1..20) {
        $left = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like "*machine-agent-$name.log*")
        if (-not $left.Count) { break }
        $left | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 500
      }
      if ($left.Count) { throw "The old copy won't close (process $($left[0].ProcessId)). Restart this PC: it connects again by itself." }
      # An update cut off part way puts the old file back as the agent starts: this copy is fresh, so there is none to finish.
      Remove-Item -Force (Join-Path $dir 'machine-agent.update.json') -ErrorAction SilentlyContinue
      Write-Step 'close' 'ok' 'Closed the old one'
    }

    # 3. Its task, started now and at every sign-in, and its first connect.
    Write-Step 'agent' 'running' "Starting the agent for $name..."
    $said = @(
      try {
        # AGENT-TASK
      } catch {
        # A task made from an admin PowerShell is only an administrator's to change: Windows asks once, only to switch it on
        # and start it as it stands. By the error's code: its words are in Windows' language.
        if (-not $Fix -or "$($_.FullyQualifiedErrorId)" -notmatch '0x80070005') { throw }
        # The app's card shows this one's words while it is the last step: a prompt nobody explained gets a No.
        Write-Step 'ask' 'running' 'Windows is asking for a Yes, because this connection was set up as administrator'
        $log = Join-Path $dir "machine-agent-$name.log"
        $skip = @(Get-Content $log -Encoding UTF8 -ErrorAction SilentlyContinue).Count
        $start = "Get-ScheduledTask -TaskName 'Coordinator agent ($name)', 'Coordinator agent ($name) at boot' -ErrorAction SilentlyContinue | Enable-ScheduledTask | Out-Null; Start-ScheduledTask -TaskName 'Coordinator agent ($name)'"
        try { Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', "`"$start`"") }
        catch { throw "Windows asked for an administrator's Yes and didn't get it. The stuck copy is closed: press Try again and answer Yes to start the connection." }
        Write-Step 'agent' 'running' "Starting the agent for $name..."
        foreach ($i in 1..40) {
          Start-Sleep -Milliseconds 500
          $all = @(Get-Content $log -Encoding UTF8 -ErrorAction SilentlyContinue)
          if ($all.Count -lt $skip) { $skip = 0 }
          $new = @($all | Select-Object -Skip $skip)
          if ($new -match 'Connected to |rejected|refused') { break }
        }
        $new
        if ($new -match 'Connected to ') { 'It runs in the background now' }
      }
    )
    # Its last lines say how to start it with the PC as administrator: the admin step below does that.
    $said | Where-Object { "$_" -notmatch '^It runs in the background now' } | ForEach-Object { Write-Host "  $_" }
    if ($Fix -and "$said" -match 'rejected this token') { throw "Citadel no longer knows this connection. Connect this computer again on the Machines page." }
    if ($Fix -and -not ("$said" -match 'It runs in the background now')) { throw "The fresh copy started, but it hasn't reached Citadel. The log says why." }
    if ($App -and -not ("$said" -match 'It runs in the background now')) { throw "The connection started, but it hasn't reached Citadel. The log says why." }
    if (-not ("$said" -match 'It runs in the background now')) { throw 'The agent has not connected: the lines above say why.' }
    Write-Step 'agent' 'ok' "The agent runs as $name, in the background"
    if ($Fix) {
      Write-Step 'done' 'ok' 'Connected again'
      return
    }

    # 4. WSL's disks give back what they free (F3): each distro once, stopped while it changes. Only on WSL 3.0.2 and
    # later; older ones want --allow-unsafe (a corruption risk), so they are left as they are.
    $wslVer = $null
    if (Get-Command wsl.exe -ErrorAction SilentlyContinue) {
      # The wsl.exe that ships with Windows, with WSL not installed, prints its words to stderr: under Stop that ends the paste, so Continue here.
      $ErrorActionPreference = 'Continue'
      $v = @(& wsl.exe --version 2> $null) | ForEach-Object { $_ -replace "`0", '' } | Select-String '(\d+)\.(\d+)\.(\d+)' | Select-Object -First 1
      if ($v) { $wslVer = [version]"$($v.Matches[0].Groups[1]).$($v.Matches[0].Groups[2]).$($v.Matches[0].Groups[3])" }
      $ErrorActionPreference = 'Stop'
    }
    $distros = @()
    if (Get-Command wsl.exe -ErrorAction SilentlyContinue) { $distros = @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue | ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DistributionName -and $_.BasePath }) }
    # The old WSL that came with Windows says no version at all.
    if ($distros.Count -and (-not $wslVer -or $wslVer -lt [version]'3.0.2')) { Write-Step 'sparse' 'warn' "WSL $(if ($wslVer) { $wslVer } else { 'here' }) is older than 3.0.2, so its disks stay as they are and only grow. Run wsl --update, then $again." }
    elseif ($distros.Count) {
      $made = @()
      $failed = @()
      $ErrorActionPreference = 'Continue' # wsl.exe's refusals go to stderr; the exit code below is what counts
      foreach ($p in $distros) {
        $file = if ($p.VhdFileName) { $p.VhdFileName } else { 'ext4.vhdx' }
        $vhd = Join-Path ($p.BasePath -replace '^\\\\\?\\', '') $file
        if (-not (Test-Path $vhd) -or ((Get-Item $vhd).Attributes -band [IO.FileAttributes]::SparseFile)) { continue }
        $d = $p.DistributionName
        Write-Step 'sparse' 'running' "Making $d's disk sparse (it stops for a moment)..."
        # keep-wsl-up can start it again between the two, so a refusal gets a second try.
        foreach ($try in 1..2) {
          & wsl.exe --terminate $d *> $null
          & wsl.exe --manage $d --set-sparse true *> $null
          if ($LASTEXITCODE -eq 0) { break }
          Start-Sleep -Seconds 2
        }
        if ($LASTEXITCODE) { $failed += $d } else { $made += $d }
        & wsl.exe -d $d --exec /bin/true *> $null
      }
      $ErrorActionPreference = 'Stop'
      if ($failed.Count) { Write-Step 'sparse' 'warn' "Could not make $($failed -join ', ') sparse: it works the same, its disk just doesn't shrink." }
      elseif ($made.Count) { Write-Step 'sparse' 'ok' "WSL disks made sparse: $($made -join ', ')" }
      else { Write-Step 'sparse' 'ok' 'WSL disks are sparse already' }
    }

    # 5. The Linux runner agent in citadel-ci, where there is one: its installer replaces it and keeps its runners.
    if (-not $Resume -and ($distros | Where-Object { $_.DistributionName -eq 'citadel-ci' })) {
      Write-Step 'ci-linux' 'running' 'Updating the Linux runner agent in citadel-ci...'
      # No double quotes in what goes to wsl.exe: Windows PowerShell 5.1 passes them on unescaped.
      & wsl.exe -d citadel-ci -u root --exec /usr/bin/env "CC_MACHINE_TOKEN=$token" /bin/bash -c 'f=$(mktemp) && curl -fsSL $0/ci-runner/install-runner-agent.sh -o $f && bash $f $0' $url
      if ($LASTEXITCODE) { Write-Step 'ci-linux' 'fail' "The Linux runner agent in citadel-ci did not update (exit $LASTEXITCODE): the lines above say why." }
      else { Write-Step 'ci-linux' 'ok' 'Updated the Linux runner agent in citadel-ci' }
    }

    # 6. Admin once: Git, the CI runner agent, WSL and the task at boot. A run after the restart asks only if one failed.
    $result = Join-Path $dir 'lend-admin.json'
    $ask = $true
    if ($Resume -and (Test-Path $result)) {
      $was = Get-Content $result -Raw | ConvertFrom-Json
      $ask = $was.git -eq 'failed' -or $was.runner -ne 'installed' -or $was.wsl -eq 'failed' -or $was.boot -eq 'failed' -or $was.testbox -eq 'failed'
    }
    $r = $null
    if ($ask) {
      $asks = 'It installs Git, the CI runner agent and WSL, and starts the agent with the PC.'
      # Its own step, which the app's card and the Connect page show while Windows waits: a prompt nobody explained gets a No.
      Write-Step 'ask' 'running' $(if ($App) { "Windows is asking for permission, once: choose Yes in its window. $asks If you don't see it, look for a flashing shield on the taskbar." } else { "Asking Windows for admin once: press Yes. $asks" })
      $admin = Join-Path $dir 'lend-admin.ps1'
      Get-File "$url/lend/admin.ps1" $admin
      Remove-Item -Force $result -ErrorAction SilentlyContinue
      # Inside a test box (F10) this runs as administrator already, over PowerShell Direct, where no UAC prompt can show.
      if ($Box) {
        Write-Step 'ask' 'ok' 'It has admin already'
        Write-Step 'admin' 'running' 'Installing Git and the CI runner agent...'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $admin -CitadelUrl $url -Node $node -AgentDir $dir -MachineToken $token -Box
      }
      else {
        # Whose task it is to start: this person's, not the admin's if Yes was another account's (the admin step falls back to its own).
        $sid = try { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { '' }
        $adminArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$admin`"", '-CitadelUrl', $url, '-Node', "`"$node`"", '-AgentDir', "`"$dir`"", '-MachineToken', $token)
        if ($sid) { $adminArgs += @('-PersonSid', $sid) }
        $how = @{ FilePath = 'powershell.exe'; Verb = 'RunAs'; PassThru = $true; ArgumentList = $adminArgs }
        if ($App) { $how.WindowStyle = 'Hidden' }
        try { $p = Start-Process @how }
        catch {
          if ($App) { throw "Windows asked for a Yes and didn't get one, so Git, the CI part and WSL aren't on this PC. The PC is connected: press Try again and answer Yes for the rest." }
          if ($Resume) { throw "Windows asked for admin and got No, so nothing that needs it was installed: $again. Then press Yes." }
          throw 'Windows asked for admin and got No, so nothing that needs it was installed. Paste this again and press Yes.'
        }
        Write-Step 'ask' 'ok' 'Windows got its Yes'
        Write-Step 'admin' 'running' 'Installing Git, the CI runner agent and WSL, where they are missing. This can take a few minutes...'
        $p.WaitForExit()
      }
      if (-not (Test-Path $result)) { throw "The admin step ended without saying what it did: its log is $dir\lend-admin.log." }
      $r = Get-Content $result -Raw | ConvertFrom-Json
      Write-Step 'admin' 'ok' 'Admin step done'
      $why = { param($k) if ($r.why.$k) { ": $($r.why.$k)" } else { '' } }
      switch ($r.git) { 'here' { Write-Step 'git' 'ok' 'Git for Windows is here' } 'installed' { Write-Step 'git' 'ok' 'Installed Git for Windows' } default { Write-Step 'git' 'fail' "Git for Windows did not install$(& $why 'git')" } }
      if ($r.runner -eq 'installed') { Write-Step 'runner' 'ok' 'The CI runner agent is installed and connected' } else { Write-Step 'runner' 'fail' "The CI runner agent did not install$(& $why 'runner')" }
      switch ($r.wsl) { 'here' { Write-Step 'wsl' 'ok' 'WSL 2 is here' } 'installed' { Write-Step 'wsl' 'warn' 'Installed WSL 2: it works after a restart' } default { Write-Step 'wsl' 'fail' "WSL 2 did not install$(& $why 'wsl')" } }
      if ($r.boot -eq 'added' -or $r.boot -eq 'same') { Write-Step 'boot' 'ok' 'It starts with the PC, before anyone signs in' } else { Write-Step 'boot' 'fail' "The task that starts it with the PC was not added$(& $why 'boot')" }
      switch ($r.testbox) { 'ready' { Write-Step 'testbox' 'ok' 'It can make a Windows test box too, if you tick it on Citadel' } 'failed' { Write-Step 'testbox' 'warn' "It can't make a Windows test box$(& $why 'testbox')" } }
    }

    # 7. WSL just installed: this runs again by itself at the next sign-in, and Citadel then sets up what waited on it.
    if ($r -and $r.restart) {
      Get-File "$url/lend/pc/$name/resume" (Join-Path $dir 'lend.ps1')
      Set-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce' -Name 'Citadel lend' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $dir 'lend.ps1')`""
      Write-Step 'restart' 'warn' 'WSL needs a restart. Restart the PC when you are ready: setup carries on by itself when you sign in.'
      Send-Step $true
      return
    }

    $bad = @($steps.Values | Where-Object { $_.state -eq 'fail' })
    if ($bad.Count) { Write-Step 'done' 'fail' $(if ($App) { 'Not everything is set up yet.' } else { "Not everything is set up: the red lines say why. Fix them and $again." }) }
    elseif ($JoinCode) { Write-Step 'done' 'ok' "$name is connected. Finish on the Connect page: pick what it lends." }
    else { Write-Step 'done' 'ok' "$name is up to date." }
    Send-Step $true
    # Nodes of other versions, once nothing runs them (a busy one stays until the next paste). Not after a failed step: a
    # boot task or runner agent that didn't move to this Node still runs the old one.
    if (-not $bad.Count) { Get-ChildItem $dir -Directory -Filter 'node-v*' | Where-Object { $_.FullName -ne $nodeDir } | ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue } }
  } catch {
    Write-Step 'stopped' 'fail' "$($_.Exception.Message)"
    Send-Step $true
  } finally {
    if ($Resume) { Start-Sleep -Seconds 30 }
  }
}
