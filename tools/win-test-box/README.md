# Citadel's Windows test box

A Hyper-V VM on Cara's gaming PC (DESKTOP-G248IJ8) for native-app schemes (#369):
- **Its screen is always there.** It signs itself in at every start and can never lock, sleep or blank its screen, so screen reads and capture work with Cara's own PC locked, after a reboot, and with nobody at it.
- **It looks like her PC where tests care:** 125% scaling and Windows 11's rounded corners. The corners are forced on, because Hyper-V's display adapter draws square ones otherwise.
- **It draws on the CPU (WARP), not her RTX 5080, unless a job asks for the GPU.** Cara picked WARP on 2026-11-07, when GPU-P looked unsupported on GeForce cards. Josh picked a GPU for jobs that ask on 2026-11-19 (Peek Auras #636, #1175): once `gpu-host.ps1` has run, the `run-gpu` task turns her GPU on in the box for that one job. Everything else still draws in software, so golden pictures don't change ([A GPU for jobs that ask](#a-gpu-for-jobs-that-ask)).
- **It runs Windows 11 Home, unactivated** (Cara's pick, 2026-11-07). Windows may add an "Activate Windows" watermark in its bottom-right corner; the first screenshots (2026-11-10) had none.
- **Two kinds of user share one screen** through one lock, `C:\citadel-box\screen.lock`:
  - **CI:** each scheme's GitHub **desktop runner** (the `<slug>-desktop` label) runs its desktop jobs here.
  - **Minions:** Citadel's **machine agent** lends them the box's tools, so they can sync a branch, run a command, launch the app, take a screenshot and stop it (the `citadel:run-on-windows` skill).

  Whoever comes second waits in **one line**, `C:\citadel-box\screen-line` (#1422): **CI jobs go first** (#1669): a waiting CI job is served before any waiting minion task, whatever order they arrived in. CI jobs keep arrival order among themselves, and so do minion tasks (CI jobs arriving back to back can keep a task waiting). Nothing running is pre-empted: CI only goes first among those waiting. A CI job waits up to 40 minutes. While it waits, its log says "Waiting for the Windows test box: N ahead, <who> has it" at the start and again every minute. The hook runs inside the runner's "Set up job" step, so that is where the lines show; a job hook can't open a step of its own. A minion's `run_task` gets its place in line and a job id, and starts once its turn comes. Both see who has the screen and how many wait, as does the box's entry on the Machines page. **One box serves every native-app scheme** (Cara's pick, 2026-11-07).

## A test box Citadel makes on a friend's PC (F10)

A friend who lends a Windows Pro, Enterprise or Education PC can tick **Also lend a Windows test box** at the end of the Connect wizard or on the PC's card (greyed on Home, with the reason). Citadel then makes the box with this kit, and nobody runs these scripts by hand:

- **The one admin step** of the lend paste (`tools/lend/lend-admin.ps1`, the paste's one UAC prompt) copies this kit to `C:\Program Files\Citadel\test-box` (SYSTEM and Administrators only; its `status` folder readable by the friend, where the task says how the box is going) and registers the SYSTEM task **Citadel test box**, which the friend's own account may start. It does nothing until ticked.
- **Ticking** makes the box's row on the Machines page, `<pc>-box`, as the PC's VM, owned by the friend and lending the screen and CI as the PC lends CI: to the same schemes, and to everyone's turns there when the PC's CI is (`src/routes/test-box.ts`). After the join the paste's update runs both roles' Set up, as Update this PC does.
- **Reaching Citadel, through the PC** (Cara, 2026-11-30, picked "Relay via the PC": "I dont think we need anything on the net other than citadel"): the box has no Tailscale (`new-test-box.ps1 -NoTailscale`), and Hyper-V's NAT doesn't carry its traffic into the tailnet (#2388's runs, Nov 29–30: the name resolved, the connection didn't). So each time `box-host.ps1` starts or joins the box, the PC relays Citadel's one port (`MACHINES_URL`'s, 8574 on perigee) from its own address on the box's switch to Citadel's tailnet address: a `netsh interface portproxy` entry, run by Windows' IP Helper service, and an inbound firewall rule, **Citadel test box relay**, on that switch only. The box's hosts file points Citadel's name at that address (a line ending `# citadel`). The switch's address changes when the PC restarts, which is why each start sets it again; unticking removes the relay (`relay.json` in the kit folder records it). A box that still can't reach Citadel says so on its card.
- **Each minute** the PC's agent (`public/machine-testbox-agent.mjs`) tells Citadel what the task last said and writes back what Citadel wants: run, save (while the PC is short on memory, on battery or a metered connection, outside lending hours or paused; only once no job, turn or run is in the box, which takes nothing new meanwhile) or off. The journal says each change and why (`Test box <name>: …`). It starts the task when that changed. `box-host.ps1` then makes it (`new-test-box.ps1`), joins it over PowerShell Direct with the lend paste (`?box=1`: no WSL, no second prompt), saves it (`Save-VM`) or removes it and its disk (`remove-test-box.ps1 -Force`).
- **What it never does:** Windows doesn't start the box at boot (`AutomaticStartAction Nothing`), and a want written before the PC last started is skipped until the agent writes a fresh one, so a busy owner's box stays off after a restart. A renamed row keeps the VM it was made under. A build that stops before the VM is there has its disk removed, so the next try starts clean; one that stops later doesn't join until its Windows setup is done, which `box.json` in the kit folder keeps (#2792). Each later try waits for a slow setup to end; it doesn't run one that hit an error again, so its card says to untick the box and tick it again. The ISO's own `bcdboot` never runs (`new-test-box.ps1 -HostBoot`): the image is the friend's file, and the task runs as SYSTEM. Removing the PC from the Machines page removes the box's row too; nothing is left on the PC to remove the VM, so the removal shows an admin PowerShell command that removes the box, its disk, the task and this kit (`public/machine-remove.js`, #2453). Unticking first is the easier way.
- **Two steps it can't do for them**, which its card says when they're due: download the Windows 11 ISO from Microsoft into Downloads, and restart once if Hyper-V was off.
- Its costs are the table below's, per box, except its size: a fifth of the PC's memory (8–32 GB) and a quarter of its threads (4–8).

## What it costs her PC

| | |
|---|---|
| Memory | 8 GB, held the whole time the box runs |
| Processors | at most 6 of her 32 threads, capped at 75% and at a low weight. Used only while a CI desktop job or a minion's run is going; under 2% idle |
| GPU | none, unless `gpu-host.ps1` has run. Then only while a `run-gpu` job runs (one at a time, 30 minutes at most): the GPU time it draws, and the graphics memory it allocates out of her 16 GB. The partition asks for at most half, but GeForce drivers aren't known to enforce that, so a heavy job could slow a game she's playing. Nothing at all between those jobs, and none while GPU jobs are switched off on Citadel's Machines page |
| Disk | a 120 GB disk that grows as it fills: about 60–90 GB in use once a scheme's toolchain and builds are in |
| Starting up | 2 minutes after her PC starts, taking its 8 GB at once. Nothing ever shows on her screen |
| Games | If "Virtualization-based security" was already running (the Windows 11 default; `new-test-box.ps1` says), the hypervisor was already under her games and the box adds about nothing. If it was off, published numbers for turning the hypervisor on are 1–10% average FPS, more in the 1% lows. Those numbers come from older CPUs |

**Pausing it while she plays:** in PowerShell as administrator, `Save-VM citadel-test-vm`. That frees all 8 GB and the processors in about 10 s. `Start-VM citadel-test-vm` brings it back as it was. While it's saved, CI desktop jobs queue and minions find the machine offline. Once the box has a GPU partition, Hyper-V may refuse to save it: then `Stop-VM citadel-test-vm` (a clean shutdown, about a minute) and `Start-VM citadel-test-vm` later, which starts it fresh.

## Setting it up (once)

Everything is on her PC. Nothing here restarts it except step 1's restart, which she does herself when it suits her. Nothing touches Delve's runners or any existing `C:\actions-runner*` folder. About 20 minutes of her hands, about 2 hours in all, plus a night for step 9.

0. **Check the PC** (PowerShell as administrator; 2 min). Get the kit:

   ```powershell
   git clone --depth 1 https://github.com/caraminden/claude-coordinator "$env:TEMP\citadel-kit"
   cd "$env:TEMP\citadel-kit\tools\win-test-box"
   powershell -ExecutionPolicy Bypass -File .\new-test-box.ps1 -CheckOnly
   ```

   It prints the edition, whether Hyper-V is on, whether VBS is running, free memory and disk. It stops at the first thing missing and says what to do.

1. **Turn Hyper-V on** if step 0 said it's off (5 min, plus a restart):

   ```powershell
   Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart
   ```

   Then **restart the PC yourself**, at the PC, in case it asks for anything (a BitLocker key, say).

2. **Get the Windows 11 ISO.** Use Microsoft's Windows 11 download page, "Download Windows 11 Disk Image (ISO)", multi-edition, about 6 GB (15 min of waiting).

3. **Build the box** (3 min of hands, then 30–60 min on its own):

   ```powershell
   cd "$env:TEMP\citadel-kit\tools\win-test-box"
   powershell -ExecutionPolicy Bypass -File .\new-test-box.ps1 -IsoPath "$env:USERPROFILE\Downloads\<the ISO>.iso"
   ```

   - **Disk and VM:** it applies Windows 11 Home to a new disk with no Setup screens, creates the VM `citadel-test-vm`, starts it and waits while `guest-setup.ps1` sets it up inside. That covers sign-in, never locking, 125%, the corners, Git, Node, mise and Tailscale. The box restarts itself once.
   - **Its password:** at the end it prints the box's sign-in, `citadel` and a password. Keep it in a password manager, then delete the `citadel-test-vm.password.txt` it names.
   - **Options:** `-MemoryGB`, `-Cpus`, `-DiskGB`, `-Width`/`-Height` (default 1920x1080).
   - **Citadel's own box** (the Windows test box opt-in) is sized from its PC: a fifth of the memory (8 to 32 GB) and a quarter of the threads (4 to 8 vCPUs).
   - **`-Bare`:** a clean box for proving the Connect-a-computer paste (#2442): the guest gets sign-in, scaling and Tailscale only, with no Git, Node or mise. Steps 6 and 7 don't apply to it (`add-scheme.ps1` needs Git): it joins Citadel by the Connect paste alone. It applies only when the VM is first made.
   - **If it stops:** run it again. Once the VM exists it picks up where it was. If it stopped before that, it says which half-made disk to delete first.

4. **Open the box's window:** Hyper-V Manager, `citadel-test-vm`, **Connect**. If it offers a size or "enhanced session", close that dialog: it's a basic session, the only kind that never locks the box.

   **Typing commands into the box:** a basic session has no shared clipboard, and its Clipboard → Type clipboard text refuses long lines and repeats keys. Use PowerShell Direct from her PC instead, in PowerShell as administrator; Ctrl+V works there because the window is her PC's:

   ```powershell
   $cred = Get-Credential citadel   # the box's password from step 3
   Enter-PSSession -VMName citadel-test-vm -Credential $cred
   ```

   The prompt becomes `[citadel-test-vm]: PS ...>`, as administrator in the box; `exit` leaves. Enhanced session isn't an option: Windows 11 Home has no Remote Desktop host.

5. **Sign Tailscale in**, in the box (3 min). The Tailscale icon by the clock in the box, then **Log in**, then sign in in the browser it opens. It's how the box reaches Citadel.

6. **Lend it to Citadel** (2 min):
   - On Citadel's **Machines** page, add a machine named `citadel-test-vm`, the same name as the VM in Hyper-V, MCP server **None**, no folder.
   - Open its line, add the native-app schemes (Peek Auras) under **Who gets it**, and switch its **Workspace tools** on. A new machine is lent to no scheme until you add one.
   - Copy its **Windows** lines, open PowerShell in the box (not as administrator), and paste them. They should end with "It runs in the background now".

7. **Add each scheme** (PowerShell **as administrator** in the box; 2 min of hands each, plus a toolchain download):

   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\citadel-box\add-scheme.ps1 -Repo caraminden/peek-auras
   ```

   (The box keeps Windows' default execution policy, so calling the script directly is refused.)

   - **The deploy key:** it prints a read-only deploy key and the GitHub page to paste it on, then waits. Paste it there, then press Enter.
   - **The rest is automatic:** it clones the repo into `C:\work\peek-auras`, installs the repo's tools with mise and gives the machine agent a `peek-auras` workspace. That workspace has two tasks, `run` (on the screen) and `build` (off it).
   - **The scheme's desktop runner:** add it in the box with the scheme's own runner setup, as a session runner on the box's own desktop with no build runners. For Peek Auras, see its `docs/windows-ci.md`: `setup-runner.ps1 -Scheme "Peek Auras" -CitadelUrl <address> -Builders 0 -Visible -WithMsvc`. `-WithMsvc` puts in the C++ build tools that the Rust builds need too. Peek's script needs `-Builders 0` support first (asked of Peek Auras on 2026-11-07).
   - **Hooks and restart:** run `add-scheme.ps1` again (the same `powershell -ExecutionPolicy Bypass -File` line) for the screen-lock hooks, then restart the box with `Restart-Computer` inside it. That restarts the box only, never her PC.
   - **Take her desktop off:** remove the scheme's old desktop runner on her own desktop (`-Visible`, the `<PC>-desktop` runner). Two runners with the same label would split the jobs between her screen and the box.

8. **Close the box's window.** Don't sign out of the box or shut it down from inside it; closing the window leaves it running.

9. **Burn-in:** lock her PC overnight. Next morning, a `desktop.yml` run on any PR must pass its `screen` job, and a minion's `screenshot` must come back with a picture. Step 7's runner removal can wait until this passes.

## Day to day

Nothing to do.
- **Restarts look after themselves.** When her PC restarts, the box starts 2 minutes later, signs itself in, and its runners and agent come back. Windows Update restarts the box at night when it has updates (outside its active hours, 06:00–23:00; Windows 11 has no setting that stops that). Such a restart switches the box's sign-in off, so a startup task in the box (`Citadel stay signed in`, as SYSTEM) puts it back and restarts the box once more: about 5 minutes offline, then it is signed in again. Each start leaves a line in `C:\citadel-box\stay-signed-in.log`.
- **Restart the box gracefully, only ever from inside it:** `Restart-Computer` in the box, or from her PC `Invoke-Command -VMName citadel-test-vm -Credential $cred { Restart-Computer -Force }` (there `-Force` only closes apps without asking). **Never `Restart-VM -Force` or a plain `Restart-VM`:** that is a hard reset, like pulling the plug. On 2026-11-10 one put the box into Automatic Repair and lost the settings written just before it.
- **Adding a scheme** is step 7 again.
- **After each NVIDIA driver update** on her PC, once the box has its GPU: a box Citadel made gets the new driver's files by itself within the hour (below). For a box made by hand, run `gpu-host.ps1` again ([A GPU for jobs that ask](#a-gpu-for-jobs-that-ask)). The box uses copies of her driver's files, and old copies with a new driver can crash GPU jobs or the box. It takes a few minutes and no restart.
- **Crash dumps are kept** (#549, Josh's pick for Peek Auras #223, 2026-11-11). `guest-setup.ps1` sets Windows Error Reporting LocalDumps: any program that crashes leaves a mini dump (stacks, a few hundred KB to a few MB) in `C:\CrashDumps`, the newest 20 kept, readable by `citadel`, the desktop runner's account. On an already-built box, run `guest-setup.ps1` again or just its "Keeping crash dumps" step.

## A GPU for jobs that ask

Optional, for jobs that need real Direct3D hardware (#1175). Hyper-V gives the box a partition of her GPU, the way Windows Sandbox and WSL do; inside the box it stays switched off, so every job draws in software as before. A job run with the `run-gpu` task (or `gpu.ps1 -Run`) switches it on for itself and off again when it ends. What it costs her: the cost table's GPU row.

- **What it can't do:** HDR and hardware overlays. The box's screen stays Hyper-V's own display adapter, which reports "HDR Support: Not Supported" and a single overlay plane (`dxdiag` in the box, 2026-11-19). The GPU draws; it doesn't drive a screen. A pass there proves Direct3D on real hardware, not HDR or overlays.
- **Microsoft's support:** GPU partitioning is documented for Windows client hosts in the [GPU paravirtualization driver docs](https://learn.microsoft.com/windows-hardware/drivers/display/gpu-paravirtualization); the [Hyper-V GPU partitioning page](https://learn.microsoft.com/windows-server/virtualization/hyper-v/gpu-partitioning) supports only Windows Server with datacenter GPUs. Community reports have RTX 40 cards working; the check below is the first try on an RTX 50.

**A box Citadel makes gets it by itself** (#2581; Cara, 2026-12-01: "fix our machine setup so it gets everything it needs automatically, without shell commands"). Its PC's SYSTEM task (`box-host.ps1`) runs `gpu-host.ps1 -PasswordFile` unattended once the box is up, before it joins Citadel: the partition, the driver's files, `gpu.ps1 -Install`. The box's runner agent then reports the GPU to Citadel, and the PC's card says "It has a share of this PC's ...". A PC whose GPU driver offers no partitioning, or whose GPU's partitions other VMs all hold (the RTX 5080 gave three), makes the box without one and the card says why; it looks again a day later. When Hyper-V won't start the box with a new partition, the partition comes off again and the box starts without it. The admin step also registers **Citadel test box GPU**, an hourly SYSTEM task (`box-host.ps1 -GpuCheck`) that copies a new GPU driver's files into a running box, so a driver update needs nothing by hand. `C:\Program Files\Citadel\test-box\gpu.json` holds what it last did; `box-gpu.log` beside it, its last run. A PC lent before this gets both with Update this PC.

**Set it up by hand** for a box made by hand (PowerShell as administrator on her PC; 2 min to check, about 10 in all). Refresh the kit and check first. `-CheckOnly` changes nothing:

```powershell-admin
$kit = "$env:TEMP\citadel-kit-admin"   # a fresh copy: git refuses to update step 0's copy from an admin window (it belongs to her user)
if (Test-Path $kit) { Remove-Item -Recurse -Force $kit }
git clone --depth 1 https://github.com/caraminden/claude-coordinator $kit
powershell -ExecutionPolicy Bypass -File "$kit\tools\win-test-box\gpu-host.ps1" -CheckOnly
```

It names her GPU and driver, and says whether Windows can partition it. If it can't, it stops there and nothing changed: tell Citadel. Then, in the same window:

```powershell-admin
powershell -ExecutionPolicy Bypass -File "$env:TEMP\citadel-kit-admin\tools\win-test-box\gpu-host.ps1"
```

- It asks for the box's password (user `citadel`, from her password manager), copies the driver's files into the box, and asks before the one step with downtime: it shuts the box down cleanly, adds the GPU partition and starts it again (about 3 minutes; a job running then fails and is run again).
- Running it again later (after a driver update) only copies the files again: no restart. It refuses while a GPU job is running.

**Switch GPU jobs off while she plays** (Josh, 2026-11-19: "There should be a switch I can flip that blocks all GPU jobs until unswitched", then "I meant a switch in the citadel UI"). In Citadel, Machines, open `citadel-test-vm`: untick **GPU jobs**. It saves at once; nothing on her PC or the box changes. While it's off a `run-gpu` task is refused before it reaches the box, and one already running is stopped at once. Everything else on the box (CI, `run`, `build`) goes on in software. Tick it again to let GPU jobs run.

**Take it off:** in PowerShell as administrator on her PC:

```powershell-admin
Stop-VM citadel-test-vm; Remove-VMGpuPartitionAdapter -VMName citadel-test-vm; Start-VM citadel-test-vm
```

## If something goes wrong

- **The box's password changed** (a box Citadel makes; its card says "This PC's saved password for the box doesn't work in it"). Someone changed `citadel`'s password inside the box, so her PC can no longer reach it, and the box's own sign-in still holds the old one. On her PC, in PowerShell as administrator, run this and type the new password when it asks. It checks the password works in the box, gives the box's sign-in the new one, saves it for the PC and starts the box task again; the password is never printed. For another box, put its name in `$box`.
  ```powershell-admin
  $kit = 'C:\Program Files\Citadel\test-box'; $box = 'cara-desktop-box'
  $cred = Get-Credential citadel -Message "The box's new password"
  Invoke-Command -VMName $box -Credential $cred -ErrorAction Stop -ScriptBlock ([scriptblock]::Create((Get-Content "$kit\stay-signed-in.ps1" -Raw))) -ArgumentList $cred.GetNetworkCredential().Password, 'Apply'
  Set-Content "$kit\$box.password.txt" -Value $cred.GetNetworkCredential().Password -Encoding ASCII -NoNewline
  Start-ScheduledTask 'Citadel test box'
  ```
- **A desktop job fails with `BitBlt: Access is denied`, or a minion's screenshot does.** The box's screen is gone: someone signed out, or it restarted and didn't sign in again. Connect (step 4) and look.
- **The box sits at the sign-in screen** (its runner and machine show offline). The autologon broke. On her PC, in PowerShell as administrator:

  ```powershell
  $kit = "$env:TEMP\citadel-kit-admin"   # a fresh copy: git refuses to update step 0's copy from an admin window (it belongs to her user)
  if (Test-Path $kit) { Remove-Item -Recurse -Force $kit }
  git clone --depth 1 https://github.com/caraminden/claude-coordinator $kit
  powershell -ExecutionPolicy Bypass -File "$kit\tools\win-test-box\fix-autologon.ps1"
  ```

  - It asks for the box's password (user `citadel`, from her password manager), prints why the box isn't signing in, stores the password again, restarts the box gracefully after asking, and says PASS or FAIL. It writes what it found to `citadel-box-autologon.txt` on the desktop, with no password in it.
  - Running `guest-setup.ps1` again does not fix this: it deleted its copy of the password on its first run.
  - What happened on 2026-11-10 (#461): an update's restart at 02:15 left `AutoAdminLogon` 0 and no stored password, and the box was offline for 8 hours. `stay-signed-in.ps1` now turns off Windows' own sign-in after updates, which clears those values, and keeps the password from expiring after 42 days.
  - What happened on 2026-11-29 (#2410): that did not hold. The second box, built the evening before, restarted for its first updates at 02:20 with `citadel` signed in, and came back with `AutoAdminLogon` 0 and no stored password again; its machine showed Away for 9 hours until `fix-autologon.ps1` ran. Two things were wrong with the Nov 10 fix. Windows 11 ignores `NoAutoRebootWithLoggedOnUsers` ([Microsoft](https://learn.microsoft.com/windows/deployment/update/waas-restart): "legacy policies to manage update deadlines and automatic restarts don't apply to Windows 11"), so update restarts can't be stopped on Home. And turning off Windows' own sign-in after updates did not stop the values being cleared; what clears them is still not known. So the box now recovers by itself instead: `stay-signed-in.ps1` keeps a second copy of the password (the LSA secret `L$CitadelAutologon`) and a startup task that puts the autologon back and restarts once. `fix-autologon.ps1 -Name <vm> -Drill` proves it on a box (it breaks the autologon the same way and passes only if the box comes back signed in by itself), and is how a box built before this gets the task. If a box still sits at the sign-in screen, the last lines of `C:\citadel-box\stay-signed-in.log` (printed by `fix-autologon.ps1`) say what its task saw.
- **The box shows "Your device ran into a problem and couldn't be repaired"** (Automatic Repair, after a hard reset or a bad update). In its window: **Advanced options → Troubleshoot → Advanced options → Uninstall Updates → Uninstall latest quality update**. Once it starts, run `fix-autologon.ps1` as above.
- **A `run-gpu` job says the GPU didn't come on.** In the box, `powershell -File C:\citadel-box\gpu.ps1 -Check` shows the GPU's state and who wants it, and `C:\citadel-box\gpu.log` what the switch did. After a driver update on her PC, run `gpu-host.ps1` again.
- **A CI job waits on "Waiting for the Windows test box".** The line says who has it and how many are ahead. A minion's run holds it for 30 minutes at most. After 40 minutes the job takes it anyway.
- **A minion's task says "waiting in line for the screen".** A CI desktop job or another minion has it, or others came first. It keeps its place while Citadel or the minion calls `job`, and starts on its own when its turn comes. Citadel follows it, so its minion can end its turn: Citadel messages the minion's chat when the job starts and again when it ends, with its exit code and last lines (#1425). It follows a job waiting for room on the PC ("waiting for room on this computer", builds included) the same way (#3014). A minion stopped or closed while its job waits, for either, stops the job.
- **A minion says "The screen is busy".** Only a screenshot says this: it waits 50 s in line, then gives up. Its minion starts its app with `run_task` instead, which keeps a place in line, and takes the screenshot once that job has the screen. A job Citadel follows that still hasn't started after 12 hours is stopped, and its minion is told nothing ran.
- **The line looks stuck.** `Get-ChildItem C:\citadel-box\screen-line` in the box lists the waiters, oldest first. A waiter whose process is gone, or whose file wasn't touched for a minute, is dropped by whoever reads the line next, so a stuck line means its first waiter is still alive.
- **The machine shows offline on Citadel.** In the box: `Get-ChildItem $env:USERPROFILE\coordinator-agent\machine-agent-*.log | Sort-Object LastWriteTime | Select-Object -Last 1 | Get-Content -Tail 20` (the newest log: it takes the name the agent was installed under; no output means the agent never started). Usually it's Tailscale signed out.
- **Take it all off:** `remove-test-box.ps1` (PowerShell as administrator on her PC) turns the VM off, removes it and deletes its disk. Then remove its runners on each repo's GitHub **Runners** page, and its machine on Citadel's Machines page.

## The files

| File | Where it runs |
|---|---|
| `new-test-box.ps1` | her PC, as administrator: checks, Windows onto a new disk, the VM, waits for the guest |
| `guest-setup.ps1` | the box, once at first sign-in (again by hand after a failure) |
| `stay-signed-in.ps1` | the box: autologon, a password that never expires, and the startup task that puts the autologon back after an update's restart. Called by `guest-setup.ps1`, and sent in by `fix-autologon.ps1` |
| `fix-autologon.ps1` | her PC, as administrator, when the box sits at the sign-in screen; `-Drill` tests that the box recovers by itself |
| `add-scheme.ps1` | the box, as administrator, once per scheme |
| `gpu-host.ps1` | her PC, as administrator: the box's GPU partition and the driver's files in it; again after each driver update. `box-host.ps1` runs it unattended (`-PasswordFile`) for a box Citadel makes |
| `gpu.ps1` | the box: the GPU switch. `-Run` is the `run-gpu` task, `-Check` its state, `-Install` (from `gpu-host.ps1`) its setup |
| `screen-lock.ps1` | the box: `-Install` adds the job hooks to every `C:\actions-runner-*-desktop\.env`; `-Take`/`-Release` are those hooks |
| `screen-sweep.ps1` | the box: run by both holders of the screen lock while they hold it. It turns notifications back off, closes the windows a job's own programs left (known by an environment variable only they inherit), and names any other new window to that job and to each later one until it is gone. It never closes a window from before the job. When a Windows shell window (Search, a notification's host) has the keyboard focus, it takes the focus back, since the next job's window would open behind it, and says so if it would not move. `C:\citadel-box\screen-leftovers.log` has each one with its title and the scheme and job |
| `remove-test-box.ps1` | her PC, as administrator |

The machine agent's side of the lock and the line is `tryScreenLock`, `screenLine` and `screenTurn` in `public/machine-agent.mjs`. It follows the same rules as `screen-lock.ps1`:
- the lock file holds JSON `{pid, what, who, since, token}`, with `since` the time the screen was taken;
- the lock is broken when its pid is gone, when it's over 2 hours old, or when it can't be read and is over a minute old;
- the line is a folder beside the lock, with one file per waiter named `<arrival ms, 15 digits>-<token>.json` for a CI job and `t-<arrival ms, 15 digits>-<token>.json` for a minion task. The file holds the same JSON. Every reader serves the first name of an ordinal sort, and `t` sorts after every digit, so CI jobs go first and each kind keeps arrival order;
- each waiter touches its file every 2 s. A reader drops a waiter whose pid is gone, or whose file is over a minute old. It skips an unreadable file under a minute old, since that one may be mid-write;
- only the first live waiter takes the lock (create-new), then removes its file. A CI job past 40 minutes takes it without waiting its turn.

An older agent or hook that predates the line ignores it, and only the lock still keeps two users off the screen at once. One that predates CI-first still follows the same name sort: an old agent's minion files have no `t-`, so they sort among CI jobs by arrival until the agent updates (that agent is the only thing out of order). The hook's log lines need the new `screen-lock.ps1` copied into `C:\citadel-box`; the ordering itself needs only the new agent.

Change both together.

Inside a box, its own machine agent keeps `screen-lock.ps1` and `screen-sweep.ps1` as Citadel serves them (`keepBoxScripts` in `public/machine-testbox-agent.mjs`, at start and each hour). The kit's own update stops at the PC that hosts the box. A lent PC someone sits at has a lock file but no `screen-lock.ps1` beside it, so it is never swept.
