# Shared CI runners

Every scheme's GitHub Actions jobs run on self-hosted runners on a member's own PC, not on GitHub's
hosted runners: GitHub refuses hosted jobs on the caraminden account, and we don't have the minutes
anyway (Josh, 2026-11-05: "We need to make the default for all schemes to use caras desktop for CI").
A personal account's runner serves one repo only, so Citadel starts a one-job runner for the job's repo on a PC with
room each time a job waits ([one-job runners](#one-job-runners-in-slot-folders-runner-pool-p2-2269)).

This page is for **the PC's owner**: the person who lends a PC to CI. Any member can (#1933). The worked example
throughout is Cara's Windows desktop (DESKTOP-G248IJ8), the first one; its names, sizes and dated notes are that PC's,
not settings yours must copy.

## Add your PC

One PC is one row on Citadel's Machines page, and CI is one of its roles (Build 7). Nobody asks for "a runner for
scheme X" (Josh, 2026-11-25: "there should be one connection that multiple schemes can use"; #2064):

1. On the PC's row, switch **CI runners** on and press **Set up**. It shows the one install line for the runner
   agent, with the row's own token, to run as administrator on the PC: the Windows agent for Windows jobs, and on a
   Windows PC the Linux one too, in a WSL distro of its own ([Linux runners in WSL](#linux-runners-in-wsl-510);
   [plain Linux](#linux-runners-on-plain-linux-1933)). Set up waits for the agent to connect, then tests it.
2. Pick schemes under **Runs CI for**. Every scheme you're in is ticked once the agent connects, and a scheme you join
   or make later is ticked too; untick one you don't want. A scheme's runners can go on it only when you own it, you
   are in that scheme and you lent it.
3. That's all. When a ticked scheme's job waits, Citadel's runner pool (`src/runner-pool.ts`) places it on a lent PC
   with room under the owner's limit on the Machines page, and that PC's agent starts a one-job runner for it. Only
   when no PC lends a scheme CI while its jobs wait do its members get one card naming PCs they could ask (withdrawn
   once a PC lends it).

`ci_runners` lists what is running; its add and remove are retired with the standing runners (P6, #2305; P7, #2426). A
**CI runner host** row (**Add a CI runner host** on the Machines page, before Build 7) still works. An admin's new host
is shared, with no owner, and runs CI for no scheme until an admin ticks one.

CI jobs run code from the repos you lend to, as accounts of their own without administrator rights. Don't lend a PC
to a scheme whose members you wouldn't let run programs on it.

**Hard rules on a PC that hosts CI.** Never restart or reboot it for CI (Windows Update is paused on Cara's). Never touch
another scheme's runner, Delve's (`C:\actions-runner`, `-2`, `-3`, `-4`, `-perf`) above all. A runner's config is
minted for one job and never written down.

## How runners get there

Citadel installs them itself (#328; Josh, 2026-11-05: "Citadel installs it itself"). The **CI runner
agent** (`public/runner-agent.mjs`) runs on the PC as SYSTEM (as root on Linux), from a scheduled task, and dials
out to Citadel like a machine agent. It takes two jobs from Citadel:

| Job | What runs on a Windows PC (Linux: the `.sh` of the same name) |
|---|---|
| `list` | `list-runners.ps1`: every runner service and session runner still on the PC (standing ones from before #2426, Delve's, ones made by hand) and whether Citadel made it |
| `start` | `runner-slot.ps1 -Op Start`: a one-job runner in a slot folder ([one-job runners](#one-job-runners-in-slot-folders-runner-pool-p2-2269)); the agent then watches it with the script's `state` and `stop` ops and keeps the runner copy current with `update` |

What keeps the agent narrow:
- **Only its own scripts.** It runs the scripts installed next to it, with the numbers and names Citadel's job carries,
  each checked, and refuses any other job or field. The only code it fetches is its own files, from the address it
  already dials, each checked against the SHA-256 Citadel sends ("It updates itself" below).
- **One job at a time.** It's killed after 15 minutes, and it never restarts the PC.
- **It never sees a token.** The slot's launcher swaps a one-time id for the runner's config itself, and the agent's
  output is scrubbed of anything token-shaped before it goes back.
- **Locked-down folder.** Its folder, `C:\ProgramData\citadel-runner-agent`, is writable only by
  Administrators and SYSTEM.

**Retired (runner pool P7, #2426).** Standing runner services (`add-runner.*`, `remove-runner.*`, `start-runner.ps1`),
runner roles and labels, `keep-runners.ps1` (below-normal priority, the 75% CPU cap, the post-boot service starter),
`caps.json`, the ship squeeze, runners asleep and awake, and the Linux slice's CPU quota are gone: a runner lives for
one job, ships go first in the pool's line, and the owner's limit on the Machines page decides starts. An agent that
updates to this version deletes those files from its folder at its first connect (`dropRetired`), and on plain Linux
lifts the quota an older install put on `citadel-runners.slice` (`clearSliceQuota`). Standing runner services already
on a PC are left as they are; `list` still shows them.

## Install the runner agent (the PC's owner, once)

The runner agent is a helper of the PC's machine agent (One kind of machine H2; Cara, 2026-11-26, "One agent, helpers
hidden"). On a PC whose agent does Set up, CI's **Set up** makes that agent write `elevate.ps1` (Linux: `elevate.sh`) in
its `coordinator-agent` folder, holding every administrator step the roles that are on still need (this agent, WSL, the
minion worker on Linux), and the card shows one fixed line that runs it: paste that as administrator and nothing else.
The steps below are for an agent from before, and for a CI runner host row.

1. On a PC's own row with an older agent, CI's **Set up** shows this step's whole line with the row's token: run it and skip the rest. On a
   CI runner host (before Build 7): on Citadel's Machines page, press **Add a CI runner host** under the list and name it (Cara's is
   `cara-desktop-runners`). Copy its token (`ccm_…`) and the address its setup lines connect to.
2. Easiest: the page shows the whole line, address and token filled in, right after you add the host (or make a new token for it). Copy that and skip to the end of this step. By hand: open PowerShell **as administrator** and paste this. Put that address in
   `$u` and the token in place of `ccm_…`:

   ```powershell
   $u = 'http://perigee.tail59477f.ts.net:8574'; iwr "$u/ci-runner/install-runner-agent.ps1" -UseBasicParsing -OutFile "$env:TEMP\install-runner-agent.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\install-runner-agent.ps1" -CitadelUrl $u -MachineToken 'ccm_…'
   ```

   It checks that Node 18+ and Git for Windows are there, creates and locks the folder,
   downloads the agent and its scripts (printing their SHA-256), registers the task
   **Citadel runner agent** (SYSTEM, at startup, retried every 5 minutes), starts it and waits
   until it connects. There's no reboot and no runner is registered. The Machines page then shows
   it online.
3. From then on it updates itself ("It updates itself" below): nobody runs the line again when these scripts change.
   An agent installed before #2310 can't yet: its row's **Update CI agent** shows this line once more, after which it
   can. Running the line again still updates at once, and clears a stuck or rolled-back update. The lines it prints at
   the end say how to stop or remove it.

### It updates itself (#2310)

Cara, 2026-11-28: "Can we make it able to update itself?" Each runner agent, Windows and WSL or Linux, keeps its files
at Citadel's current ones with nobody at the PC:

- **What it fetches.** On connect and after every deploy, Citadel sends the SHA-256 of each file the install put in the
  agent's folder (`AGENT_FILES` in `src/ci-runner.ts`), as it serves them now (read with the front end, so a deploy
  changes them together). The agent fetches the ones that differ from `/runner-agent.mjs` and `/ci-runner/<name>` on
  the address it already dials, and checks each hash. Only names of its own folder (`*.mjs`, `*.ps1`, `*.sh`, no path)
  are taken. What it may run doesn't change: the job allowlist is the agent's code, and the SYSTEM task stays as it is.
- **When it swaps.** Every file is fetched and checked before any is swapped. It waits for its own job and for every
  one-job runner it watches to end; after 15 minutes of waiting no new one starts until it has swapped. It keeps the old files as `<name>.old` and starts again on
  the new ones (the task and service run it with `--supervise`, a small parent that restarts it).
- **When it fails.** A download that fails or doesn't match leaves every file as it was, says why on the Machines row
  ("CI agent"), and tries again in 5 minutes or at the next deploy. A new version that stops before it connects is put
  back to the `.old` files by the supervisor, and that version isn't taken again; the row says so.
- **What it deletes.** Once a version connects, it deletes the retired standing-runner files left in its folder
  (`RETIRED_FILES` in `public/runner-agent.mjs`: `caps.json`, `asleep.json`, `slept.json`, `ships.json`,
  `keep-runners.ps1`, `add-runner.*`, `remove-runner.*`, `start-runner.ps1`), each on its own, logging any that won't go.
- **What the row shows.** "CI agent" names each runner agent's version (a 12-digit hash of its files), whether it is
  current, waiting for a job, updating or failed, and why.

## Jobs that open windows

A service runs in session 0, which has no desktop: jobs that open windows, draw overlays or read the screen fail
there. A job labelled `<scheme-slug>-desktop` (or Delve's `-perf`) gets a one-job runner in the signed-in person's
session instead (`runner-slot.ps1 -Session`, [one-job runners](#one-job-runners-in-slot-folders-runner-pool-p2-2269)).
**Screen tests need** that session to stay unlocked; a locked PC refuses screen reads and capture.

**After Remote Desktop:** closing a Remote Desktop window leaves the session disconnected, with no
screen, so screen reads fail. Before leaving, in an administrator PowerShell inside the session:
`tscon ((Get-Process -Id $PID).SessionId) /dest:console`, which hands the session back to the PC's
own monitor, unlocked.

A scheme's `desktop.yml` checks the screen first and reports its desktop jobs as NOT RUN when it
can't be read: the Windows CI kit, `kit/skills/scheme-setup/templates/windows-ci/`.

## Linux runners in WSL (#510)

Some jobs only run on Linux (Theory of Crafting's PoB LuaJIT tests and its `chrome-headless-shell` browser tests). Those go to
**Linux runners** in a WSL2 distro on the same PC (Cara, 2026-11-10: "Linux runner in WSL2"), started by a
second copy of the runner agent that runs inside that distro.

| | The Linux side |
|---|---|
| Where | the WSL distro `citadel-ci`, which belongs to the Windows account that installed it |
| Runners | one-job runners in `/opt/citadel-pool/<repo>/slot-<n>`, each in a transient unit `citadel-slot-<repo>-<n>.service` in `citadel-runners.slice` ([one-job runners](#one-job-runners-in-slot-folders-runner-pool-p2-2269)) |
| Runs as | the scheme's own user `ci-<repo>-<6 hex>` (no sudo), which `runner-slot.sh` makes, so one scheme's jobs can't touch another's |
| Agent | `/opt/citadel-runner-agent` (root's alone), the systemd service `citadel-runner-agent`, its own machine host on the Machines page |
| Kept up by | the logon task **Citadel WSL runners** (`keep-wsl-up.ps1`), which holds the distro open: WSL stops a distro seconds after the last program using it exits, and its services with it |

The distro is **cut off from Windows** (`/etc/wsl.conf`: no `C:` mount, no running Windows programs), because a CI job
there runs inside its owner's own WSL and could otherwise read their files or run programs as them. Install a scheme's
system packages (a `-dev` library, a browser's shared libraries) by hand, as root in the distro, like a Windows
runner's scheme-specific tools.

What it shares with the Windows agent: it runs only its own scripts, with the numbers Citadel's job carries; fetches
only its own files, checked by hash; never sees a runner's config (the launcher swaps the one-time id for it); one job
at a time, ended after 15 minutes. As root it never runs a file from a slot folder (CI jobs can write there).

Its one limit: WSL distros are each Windows user's own, so the task runs **while its owner is logged on**. After a reboot, the Linux runners come back when they log on. (A SYSTEM task can't reliably start a
user's distro, and a distro of SYSTEM's own is unproven.)

### Set it up (the PC's owner, once)

Nothing here needs Administrator or a reboot, except the first WSL install on a PC that never had WSL (see step 1). On Cara's desktop (checked on 2026-11-10): it has WSL 3.0.5 with
VirtualMachinePlatform Enabled and no distros yet. **If any step says a reboot or a Windows feature is needed, stop
there and tell the minion**: a minion never restarts the PC for this. (The one allowed restart is a person's, on their own PC, when step 1's `wsl --install` says to.)

1. **The distro.** In a normal PowerShell:

   ```powershell
   wsl --install Ubuntu-24.04 --name citadel-ci
   ```

   If it answers "Changes will not be effective until the system is rebooted", restart the PC and run the same line again: the first run only turns WSL on, the second makes the distro.
   If it asks for a UNIX user name and password, give any (`cara` will do); nothing uses them. It opens a shell in
   the distro when it's done: type `exit`. ([Microsoft's install guide](https://learn.microsoft.com/en-us/windows/wsl/install)
   says more; if `--name` is refused, stop and tell the minion.)
   Then turn off WSL's localhost relay. In its default NAT networking, `wslrelay.exe` opens a Windows listening
   socket for every port a WSL program listens on, and on Cara's PC it never closed them after the test suites'
   servers did: ~1,760 piled up in 36 hours (Nov 22–24), until Windows ran short of ports and Citadel froze for
   seconds at a time (#1753). Nothing here needs it: the runners, ToC's runners and the Android emulator's tunnel
   all connect outward from WSL. The cost: Windows can't open a server in any of the PC's WSL distros at
   `localhost` (the distro's own IP, `wsl -d <distro> hostname -I`, still works). In the same PowerShell:

   ```powershell
   $f = "$env:UserProfile\.wslconfig"; $t = if (Test-Path $f) { Get-Content -Raw $f } else { '' }
   if ($t -match '(?m)^[^\S\r\n]*localhostForwarding\s*=') { $t = $t -replace '(?m)^[^\S\r\n]*localhostForwarding[^\S\r\n]*=[^\r\n]*', 'localhostForwarding=false' } elseif ($t -match '(?m)^\[wsl2\]') { $t = $t -replace '(?m)^\[wsl2\][^\S\r\n]*(?=\r?$)', "[wsl2]`r`nlocalhostForwarding=false" } else { $t = "[wsl2]`r`nlocalhostForwarding=false`r`n`r`n" + $t }
   Set-Content -Path $f -Value $t -Encoding ASCII; Get-Content $f
   wsl --shutdown
   ```

   Each CI suite checks this itself once step 4's task runs (`win-ports.sh`). To check it by hand (after a suite has
   run there), this should print a number near zero for wslrelay:

   ```powershell
   $r = @(Get-Process wslrelay -ErrorAction SilentlyContinue).Id; "wslrelay listeners: " + @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $r -contains $_.OwningProcess }).Count; "listeners inside citadel-ci: " + (wsl -d citadel-ci -u root -- sh -c 'ss -Hltn | wc -l')
   ```

   (`networkingMode=mirrored`, step 3's fallback, also has no relay; `localhostForwarding` only applies to NAT.)
2. **Its host on Citadel.** On a PC's own row, CI's **Set up** shows step 3's line with the row's token (no host to add).
   On a CI runner host (before Build 7): on Citadel's Machines page, press **Add a CI runner host** and name it
   (Cara's is `cara-desktop-linux`). Leave the install line open on the **Linux in WSL** tab and press **Copy**. Give the host
   the schemes that should get Linux runners (Theory of Crafting) under its line, as for the Windows host.
3. **The Linux agent.** In PowerShell, open a root shell in the distro, then paste the line:

   ```powershell
   wsl -d citadel-ci -u root
   ```

   The first time, it writes `/etc/wsl.conf` and stops. Restart the distro and paste the same line again:

   ```powershell
   exit
   wsl --terminate citadel-ci
   wsl -d citadel-ci -u root
   ```

   The second run installs Node, git and the runner's libraries, starts the agent and waits until it connects. The
   Machines page then shows it online.
   If it can't reach Citadel's address, WSL's network isn't reaching the tailnet: add these two lines to
   `%UserProfile%\.wslconfig` (make the file if it's not there), run `wsl --shutdown`, and start this step again
   ([`.wslconfig` settings](https://learn.microsoft.com/en-us/windows/wsl/wsl-config#wslconfig)):

   ```ini
   [wsl2]
   networkingMode=mirrored
   ```

4. **Keep it up.** Back in a normal PowerShell (not the distro), with the address the Machines page shows, already filled in below
   (`http://perigee.tail59477f.ts.net:8574`, the live server's `MACHINES_URL`; the log's "Machines connect at" line shows it):

   ```powershell
   $u = 'http://perigee.tail59477f.ts.net:8574'; iwr "$u/ci-runner/keep-wsl-up.ps1" -UseBasicParsing -OutFile "$env:TEMP\keep-wsl-up.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\keep-wsl-up.ps1"
   ```

   It registers the task **Citadel WSL runners** for you and says when `citadel-ci` is Running. It also registers
   **Citadel WSL ports** (#1763), which tells `citadel-ci` every 10 s how many Windows listening ports `wslrelay`
   holds (`/run/citadel-win-ports`); each suite reads it before and after (`win-ports.sh`) and goes red on a rise still
   there a write later, step 1's leak come back. A PC set up before it shipped runs this line once more to get it; until
   then the suite says there is no count and checks nothing.
5. **The runners.** Citadel starts one for each job a lent scheme's workflow sends to `<scheme-slug>-ci-linux`
   ([Add your PC](#add-your-pc)). What a job needs beyond Node and git is a setup step in its workflow, so any lent PC
   runs it.

The Linux agent and its scripts update themselves after a deploy ([It updates itself](#it-updates-itself-2310)); run
step 3's line again only for an agent installed before #2310, or to reset a stuck update (the token is the host's; make
a new one on the Machines page if it's lost). To stop everything: `Disable-ScheduledTask -TaskName 'Citadel WSL runners'`, then
`wsl --terminate citadel-ci`.

**What has been tested** (#510): the install and the slot scripts against a fake Citadel with stubbed `systemctl` and
friends (`test/runner-linux-scripts.test.ts`, `test/runner-agent.test.ts`, `test/slot-env.test.ts`), and `keep-wsl-up.ps1` passes the
`.ps1` lint.

## Linux runners on plain Linux (#1933)

A Linux PC (or VM) runs the same agent as the WSL distro, installed by the same script, without the WSL steps: no
`wsl.conf`, no logon task, no `.wslconfig`. It needs systemd, a 64-bit Intel or AMD processor, and root for the install. Debian and Ubuntu get what's
missing from `apt`; on another distro, install Node 18+, git, curl, ca-certificates and libicu first (the script
names them and stops).

1. Add the host on the Machines page and leave its install line on the **Linux** tab ("Add your PC" above).
2. In a root shell on the PC (`sudo -i`), paste the line. It starts `citadel-runner-agent` and waits until it connects.
   It also names any home folder that every user of the PC can read, CI jobs included, with the line that closes it.
3. Lend it.

Everything in the table and the paragraphs under "Linux runners in WSL" holds here (slots, users, units), except what
is about the distro itself. The agent starts with the PC, with nobody logged on. Its slots run in
`citadel-runners.slice`, uncapped: the owner's limit on the Machines page decides how many start. The agent updates
itself; run the line again only for one installed before #2310.

**What has been tested** (#1933, Nov 25 2026): the install, on a fresh Debian 12 VM (x64, software-emulated, 2 cores)
against a stand-in Citadel. It installed with no WSL step and no `/etc/wsl.conf`, connected, and answered a list job.

## Load samples (#534)

Each runner agent also samples its PC every 30 seconds and posts the sample to Citadel, which keeps 14 days of
them (`src/ci-load.ts`). It is read-only: it changes no runner, count, VM setting or workflow. The Releases page's
Overview tab shows the result under **CI PC load**, to everyone signed in: a verdict, CPU
and memory now, the last 24 hours with hard restarts marked, and each pool of runners (a repo and its labels)
with how many are busy and what waits.

- **What a sample holds.** The whole PC's CPU, memory and disk; each runner's share of the CPU (its
  `Runner.Listener` and everything it started); on Windows also the threads waiting for a core, how long since
  the person at the PC last touched it (`quser`), with Hyper-V on the PC's true CPU and each guest's share (the
  host's own counters leave guests out), the hottest ACPI thermal zone where the firmware reports one, and the
  restarts with no clean shutdown (Kernel-Power 41) of the last 14 days. `sample-load.ps1` reads what Node can't;
  the agent in WSL reads `/proc`. What a PC can't report is left empty, never guessed.
- **The verdict**, over the last 15 minutes: **overloading** (with someone at the PC, the CPU at 90% or more for two
  thirds of that time, or memory under 10% free; it says whether the runners are the cause), **crashed under load** (a hard restart with CI
  jobs running; it holds for 24 hours and never says to add a runner), **could do more** (jobs have waited over
  2 minutes with every runner of their pool busy and the CPU under 60%), **full** (jobs wait and the PC is busy
  too), else **fine**. A verdict that holds for 30 minutes (a crash at once) becomes one quiet Mandate item for
  the schemes with runners there, taken away when it ends. It never rings.
- **Turning it on** on a PC installed before it shipped: agents installed before #2310 don't update themselves, so run each host's
  install line again. Windows: step 2 of "Install the runner agent" above, for the Windows runner host. WSL:
  `wsl -d citadel-ci -u root`, then step 3 of "Set it up" under "Linux runners in WSL", for the WSL runner host.
  Until then the panel shows the queues from GitHub and "No samples yet".
- **Not yet seen on the real PC** (2026-11-11): `quser` under SYSTEM, the Hyper-V counters and the thermal zone.
  The first hour of samples says which of them the desktop reports.

## The WSL VM's size

The one share a person sets by hand: WSL's VM (the Linux runners and the Android emulator, #533) gets at most
`processors=` of the PC's threads in the owner's `%UserProfile%\.wslconfig` (24 of Cara's 32; #1606), since WSL's VM
has no job object Windows can cap ([`.wslconfig` settings](https://learn.microsoft.com/en-us/windows/wsl/wsl-config#wslconfig)).
In a normal PowerShell:

```powershell
$f = "$env:UserProfile\.wslconfig"; $t = if (Test-Path $f) { Get-Content -Raw $f } else { '' }
if ($t -match '(?m)^[^\S\r\n]*processors\s*=') { $t = $t -replace '(?m)^[^\S\r\n]*processors[^\S\r\n]*=[^\r\n]*', 'processors=24' } elseif ($t -match '(?m)^\[wsl2\]') { $t = $t -replace '(?m)^\[wsl2\][^\S\r\n]*(?=\r?$)', "[wsl2]`r`nprocessors=24" } else { $t = "[wsl2]`r`nprocessors=24`r`n`r`n" + $t }
Set-Content -Path $f -Value $t -Encoding ASCII; Get-Content $f
```

It takes at the next `wsl --shutdown`, which stops every distro (a CI run in flight fails); the logon tasks
**Citadel WSL runners** and **Citadel WSL citadel-android** start them again within 5 minutes.

The rest of the old "Cap and yield" (#552) and "Ships go first" (#1268) is retired ([How runners get there](#how-runners-get-there),
"Retired"): no 75% cap, no below-normal job object, no `caps.json`, no squeeze while a ship runs.

## One-job runners in slot folders (runner pool P2, #2269)

Cara picked one-job runners, started on demand (2026-11-27, #2264's card: "One-job runners, on demand"). Citadel starts one
just-in-time runner per CI job, in a warm slot folder that keeps the last job's build. It is the only kind Citadel
starts (the standing runners went in P7, #2426).

- **Start.** Citadel mints the runner's config with the scheme owner's GitHub login. It does so only for a machine whose
  CI role is on and lent to that scheme (`lendsCi`, `src/ci-runner.ts`). It holds the config under a one-time id for
  2 minutes (`src/runner-slots.ts`) and sends the agent `{op: 'start', scheme, slot, once, name}`, `name` being the
  runner's pool name. A job labelled `<scheme-slug>-desktop` or `<scheme-slug>-perf` (it opens windows or reads the screen; `-perf` is Delve's
  perf and screenshot jobs, #2360) gets `session: true`
  too, Windows only (P6, #2305): `runner-slot.ps1 -Session` registers that slot's task for the person signed in at
  the console (Interactive, on their own desktop, under `conhost --headless`), grants them read on the pool and modify
  on the slot, and refuses when nobody is signed in. The pool starts one desktop job of a scheme at a time per machine,
  as its one session runner did. The agent runs
  `runner-slot.ps1 -Op Start` (or `runner-slot.sh start`) as SYSTEM or root. That makes the slot folder
  `C:\citadel-pool\<repo>\slot-<n>` (a session job's: `desktop-<n>`; Linux: `/opt/citadel-pool/<repo>/slot-<n>`) and starts the slot's task or unit
  as the low-rights account: NETWORK SERVICE on Windows (a session job's: the signed-in person), the scheme's `ci-<repo>-<hash>` user on Linux. The launcher
  (`launch-slot.ps1` or `.sh`) running as that account swaps the id for the config at `POST /api/machines/runner-jit`.
  It passes the config to the runner only in `ACTIONS_RUNNER_INPUT_JITCONFIG`, never in a file, a log or a command line.
  The task's or unit's stored arguments hold only the spent id.
- **Never from the copy's folder.** Each machine keeps one copy of the runner program in `<pool>\runner\<version>`.
  Windows slots link `bin` and `externals` to it with junctions and copy its root files. Linux slots get `cp -al` hard
  links, made in a root-only folder and renamed in. SYSTEM and root never run or read a job-writable file as
  themselves. The config turns the runner's own self-update off; the agent updates the copy instead, a day apart and
  only while no slot runs. A copy whose last good update is 25 days old holds back new slot starts (the agent's other
  jobs still run) until the running ones end and it updates.
- **Watch.** Every 15 seconds the agent reads the state op for the slots it started (`slots.json` beside it). It tells
  Citadel when a runner took a job, ended (with the launcher's exit code) or was stopped: a runner with no job after
  2 minutes is stopped and its `.runner`, `.credentials` and `.credentials_rsaparams` wiped. A stop goes by the slot
  folder's repo name (`-Op Stop -Repo <name> -Slot <n>`, `stop <name> <n>`), so it asks Citadel nothing and still
  works after the scheme stopped borrowing the machine. The launcher wipes the files again before every start.
- **A scheme's own tools** (#2360): an engine's or an SDK's path (Delve's `GODOT`) goes in `C:\citadel-pool\<repo>.env`
  (Linux: `/opt/citadel-pool/<repo>.env`), one `NAME=value` a line, `#` for a comment. It stays on the machine; Citadel
  never sees it. The launcher writes the slot's own `.env` lines, then this file's, a name it repeats replacing the
  slot's own (on Windows, as Windows reads names, case aside). A start makes the file once, when it has none, from the
  scheme's standing runners' `.env` on that machine (`C:\actions-runner-*` whose `.runner` names the repo; on Linux
  the folders the scheme's user owns), less the lines every runner's `.env` has, and prints the names it took. It never
  writes over it: edit it by hand, as an administrator (root), and the next start uses it. Only SYSTEM, Administrators
  (root) can change it, and every account the scheme's runners run as can read it: keep secrets out.
  One name is the slot's alone (#2305): on Windows each slot gets its own `SCCACHE_SERVER_PORT` (20000 and up, from the
  scheme and slot), which wins over this file's and is never seeded. A job's processes end with it, sccache's server
  too, so slots sharing one port broke each other's builds mid-compile.
- **One start at a time per agent** (#2360). An agent runs one job at a time and refuses a second ("busy with start for
  scheme 3, slot 5; try again when it ends"), so Citadel sends an agent's next start once the last one answered
  (`src/runner-slots.ts`). A busy or draining answer still reaching the pool is not counted as a refusal: only other
  refusals, 3 in a row, raise "can't start runners".
- **Leftovers.** GitHub keeps a one-job runner that never ran a job. Every report names its runner
  (`pool-m<machine>-<w|l><slot>-<j<job>|tag>`, checked against the reporting machine and slot). After an end or a stop,
  or a start the agent refused, Citadel removes that one runner, never the slot's next one. It tries up to 3 times, a
  minute apart, for one GitHub still calls busy or a list that failed. An agent killed mid-job picks the slot up again
  from `slots.json` at its next start and reports the end when the runner ends; a start it was running when it died
  is saved before it runs and reported ended, so that runner goes too.
- **Proven** on Windows 11 (as SYSTEM, the runner as NETWORK SERVICE) and on Fedora with systemd (as root, the runner as
  the scheme's user). Two jobs ran in a row in one slot, and the second found the first's build folder.

Reading a slot's logs (#2443): `ci_runners` with `op: logs` (and `os`, `host`) returns the agent's log's last 100 lines; with `slot` (1 to 16)
also that slot's `slot.log`, `slot.prev.log` and `runner-console.log`. It is read-only: `runner-slot.sh logs <repo> <slot>` (or `runner-slot.ps1 -Op Logs`)
reads the files as the slot's own user (Linux) and never follows a link, and the agent redacts the output as it does for every job. The agent's log is
`/var/log/citadel-runner-agent.log` on Linux and `runner-agent.log` beside the scripts on Windows (the Windows script is untested until it runs on a PC).

## Point the workflows at it

Each job's `runs-on`, with the scheme's label:

```yaml
runs-on: ${{ inputs.route == 'github' && 'ubuntu-latest' || fromJSON('["self-hosted", "peek-auras-ci"]') }}
defaults:
  run:
    shell: bash
```

with a `workflow_dispatch` input named `route` (the kit's `windows-ci/windows.yml` has it; keep the name: the pool
sends it). `shell: bash` makes steps run the same in Git's bash on the desktop as on a hosted Linux runner;
without it, a Windows runner runs `run:` steps in PowerShell.

For Linux jobs, `runs-on: [self-hosted, <scheme-slug>-ci-linux]`; they need no `shell: bash`.

## Citadel's own tests (#523)

Citadel's suite runs on its Linux runners (`citadel-ci-linux`; two of them, but the workflow lets one land's suite
run at a time: two at once on that PC failed in a different file every run, 2026-11-11). Only the lands' runs may take
the first runner: flake proofs (`flake-proof.yml`), heavy jobs (`citadel-heavy.yml`, #1347), the desktop build (`desktop.yml`), the nightly and runs started by hand ask for the side label
`citadel-ci-linux-side`, which `-linux-2` and the long runner `-linux-3` carry (#1240: on 2026-11-20 proofs held both runners for three hours and
every land fell back to perigee).
Without a runner carrying it, those wait in GitHub's queue (up to a day) while lands go on; `test/ci-runner-choice.test.ts` fails on a workflow job that could take the first runner.
Long jobs (`citadel-heavy --long`, `src/long-jobs.ts`) have a third runner, `-linux-3`, the only one carrying
`citadel-ci-linux-long` (#1592: on 2026-11-22 a long job held the side runner from 02:04 to 07:30 and five flake proofs
queued behind it). It carries the side label too, so it takes side work while no long job runs (#1646, Cara, 2026-11-22,
"Long runner helps out": with `-linux-2` alone, proofs and heavy jobs queued about 45 minutes an hour while `-linux-3`
sat idle: `shared/project/reports/side-runner-queue-2026-11-22.md`). A long job can
wait behind one side job there; `-linux-2` never takes a long job. `citadel-heavy.yml` takes a `long` input, and the pump sends it when the
workflow declares one, so a scheme whose workflow lacks it keeps its long jobs on the side runner. A long runner is added
with `role: long` (to stop it taking side work, as before #1646, as the repo's admin:
`gh api -X DELETE repos/caraminden/claude-coordinator/actions/runners/<id>/labels/citadel-ci-linux-side`). Without a runner
carrying the long label, a long job waits in GitHub's queue for a day and is then lost.
A ship's own check (#1567, `tools/own-check.sh`) has a runner of its own too, which carries only
`citadel-ci-linux-check`: `tests.yml` sends every `check/**` run there, one at a time (group `citadel-check`), niced, so
Cara's desktop runs at most one check beside a land's run. It is added with `role: check`. With no runner
online carrying the check label, `land.sh` runs no check and ships go to the line as before.
`.github/workflows/tests.yml` runs on every push to a `land/**` or `check/**` branch, and `tools/land.sh` is the only
thing that pushes there (`check/**` through `tools/own-check.sh`, above): it sends the rebased commit to `land/<branch>`, waits for the run on that exact commit
while it holds the deploy lock, and deletes the branch again. A land that touches no pipeline file leaves out the
pipeline's own test files (#581, `tools/pipeline-files.txt`), so the whole suite also runs on main every night at
13:30 UTC. That run and any started by hand are in a concurrency group of their own (a run waiting in the lands' group
would cancel the land waiting there), niced.
**Deploys first** (#1902; Josh, 2026-11-24: "while a ship is in line, nothing optional runs on the CI desktop"):
`src/ci-hold.ts` stops heavy jobs and suites started by hand on a branch while a ship is in line or
testing, or main's full run waits or runs, and starts each again, from its beginning, once the line has been empty for
5 minutes (1 at night, 23:00 to 06:00 Pacific; longer each time the same run is stopped again). Main's full run waits for
a gap in the ships, 4 hours at most, then goes once the ship running ends, and the next ships wait for it: Citadel's label stays only on the side runner till main's run is over, an hour at most (Josh, 2026-11-25, picked "Wait for a gap, max 4 h", then "After 4 h, ships wait": beside a ship it hit its 10-minute limit and gave no verdict); while it waits, ships' own checks and early runs still go. A ship's `land/**` run is never touched, and another scheme's heavy jobs are
held 4 hours at most. Citadel's own heavy jobs and hand-started suites are held 2 hours at most for ships (Josh, 2026-11-25, picked "2 hours"): past that they run beside them, one Citadel job at a time, and main's run stops one only once main itself can go (so while one runs, ships' own checks and early runs are skipped).
**One flake proof beside ships** (Josh, 2026-11-25, picked "Let them run, one at a time" on #1902's card; it narrows both his earlier
picks, for flake proofs only): one proof starts and runs on whatever the ship line does, and the next, the longest held first, starts when it ends.
A ship, its own check and the early next train never wait for one; main's run stops one once it may start, as before; heavy jobs and suites never run beside one: each waits for the one that runs, and goes before the next if it may start.
No proof starts while a ship's red tests run again alone (`rerun failed files alone`); one already running goes on.
**One Citadel job at a time** (#1906; Josh, 2026-11-24: "Citadel never runs two heavy jobs at once"): the runs of Citadel's
own repo go one by one, in the order ship, main's full run, a ship's own check (`check/**`, a light check) or the early next
train (`early/**`), then heavy jobs and suites started by hand, then flake proofs. A job is let in when it asks; one told to wait is
stopped and started again by itself. A ship's run stops whatever runs but a flake proof and a job past its 2 hours, main's included, until main's has
waited 4 hours for ships: then it runs beside them (#1902's cap, two of them then run at once, as with a proof and the caps below). An own check or early run starts only
on an idle desktop (`ci_busy` in `deploy-queue.sh` before the push, the ask after): its ship goes on without it, and the stopped run
comes back only while its branch is there. A job that has run 4 hours keeps no other
waiting, and none waits behind lower ones past 24 hours (a proof waits its turn; main's run waits for ships 4 hours). Other
schemes' jobs neither take nor wait for the place. Compare ships before and after with `node tools/ship-runs.ts --at <when>`. A job asks before it starts (`tools/ci-hold-ask.ts`, the run's OIDC token, `POST /api/ci-hold`) and
goes ahead when Citadel doesn't answer. Held jobs show on the CI page ("One job at a time"); one held 2 hours is told to
its scheme's Taskmaster (one note an hour at most; main's run only once it is 2 hours past its own 4-hour limit), and its minion's list row says
since when and why (#1984). Off switch: `touch` the deploy state folder's `hold-off`, which also lets Citadel's jobs run side by side again. Runs on GitHub's runners (a ship's push unless `CI_RUNNER=desktop`, a dispatch with `where=github`, or with no `where` on a public repo: #2331) are outside the hold, and the ship line holds the desktop only while `CI_RUNNER=desktop` (ADR 0044).
**One Peek build while Citadel ships** (#1902; Josh, 2026-11-25, picked "Yes, use labels"): while a ship holds the desktop,
`src/runner-cap.ts` takes `peek-auras-ci` off all but one of Peek's runners on that PC, with the Peek scheme owner's GitHub login, and puts
it back when the line is clear, after 4 hours in one stretch, or at once with `hold-off`. Running jobs finish; queued ones wait at GitHub. It writes down
what it takes off first, so a restart puts it back; with Citadel down, or rolled back to a version without this, the label stays off (`hold-off` first, or give it back in the repo's Settings → Actions → Runners). Peek's own ship can wait behind a
Peek build already queued. Its screen jobs (`peek-auras-desktop`) and heavy runner are not part of it.
The workflow runs `tools/run-tests.sh`, the same run `land.sh` makes on perigee, and fails when any test is
skipped: perigee skips none, so a skip means the runner lacks something. What the suite needs goes in the runner's
own home, with no root: Node, `pwsh` with PSScriptAnalyzer for the `.ps1` lint, Chrome's headless shell for the
browser tests, and `libatomic1` and `sqlite3` unpacked from their `.deb`s. Those last two are tidier installed once
in the distro (`wsl -d citadel-ci -u root`, then `apt-get install -y libatomic1 sqlite3`); the workflow uses the
distro's as soon as they are there.

One thing does need root, once: the runner's user needs its own systemd manager, because turns in tests start
their units with `systemd-run --user` as they do on perigee. As root in the distro,
`loginctl enable-linger ci-claude-coordinator-4590fb` (the scheme's user `runner-slot.sh` made; the workflow's step names it
when it's missing).

The workflow's step "the runner's clock" fails when the distro's kernel clock runs more than 1% off its raw clock
for 2 minutes (it measures again every 10 s, #900). `land.sh` reads that failure as `runner clock`, not a red: it falls back to the suite on
perigee and leaves its CI-down note, so the landings of the next 10 minutes don't each spend a run learning it.
That happens when two programs keep the same clock (#542). Every WSL distro on the PC shares one kernel, so one
clock. WSL's own init (3.x) runs a chrony outside the distros, where `ps` doesn't show it, that steers that clock
to the Windows clock every 8 s. Ubuntu also turns `systemd-timesyncd` on in WSL, in each distro, which steers it
to NTP. Each timesyncd step looks to chrony like a clock running fast or slow, so it retunes the kernel tick to
make up for it; the clock then really runs off, and timesyncd steps it again every 32 s, for as long as it runs.
On 2026-11-11 the clocks ran 7% fast (tick 10721), and after a reboot 2% slow (tick about 9784), and tests that
time things failed at random. The raw clock was right throughout (within 0.005% of NTP), so setting the tick back
by hand only lasts until chrony's next update, seconds later.

The fix is one keeper: `install-runner-agent.sh` masks `systemd-timesyncd` when WSL has its own, and so does the
Android distro's `deploy/desktop/android/setup.sh`. One distro with it still on skews the clock for all of them:
masking it in `citadel-ci` alone changed nothing, and masking it in `citadel-android` as well brought the tick
back to 10000 within 20 seconds. So any distro on that PC needs it, once, from PowerShell; it survives reboots and
`wsl --shutdown`:

```powershell
wsl -d <distro> -u root -- systemctl mask --now systemd-timesyncd
```

`wsl -l -v` lists the distros. A distro added later turns timesyncd on again, so `keep-wsl-up.ps1` also registers
the task **Citadel WSL clock** (#900): every 5 minutes it masks `systemd-timesyncd` in each distro that is running
(it starts none, and leaves alone any distro where WSL doesn't keep the clock), and writes each one it masked to
`%LOCALAPPDATA%\citadel-wsl-clock.log`. Running `keep-wsl-up.ps1` again picks it up.

To look at the clock from a CI job without root: the tick is `adjtimex`'s `tick`
field (10000 when nothing is wrong), and a timesyncd in another distro shows as a UDP socket in `/proc/net/udp`
that opens for a tenth of a second every 32 s, with the wall clock stepping as it closes. The clock now follows
the Windows clock, so it is as right as that is (a steady 0.4 s behind NTP once it had settled, 2026-11-11).

When the runner can't answer (no machine can take the job, GitHub is down, no runner takes the job within 90 s, the run
takes more than `LAND_CI_TIMEOUT`, 9 minutes), `land.sh` prints `CI FALLBACK` with the reason, runs the suite on perigee as it used
to, and adds a `ci fallback` line to the day's retro log (`retro-log/<date>/land.md`), so they can be counted. A red
run refuses the landing; it never falls back. Two exceptions (ADR 0006): a red in which every failed file passed when
`run-tests.sh` reran it alone (#769) gets one fresh run of the same commit, which must be fully green to land, and a
`flake rerun` line in the retro log; a run cut off before any test failed (#1377; killed from outside too, #1393) gets the same one fresh run and a
`cut-off rerun` line, and cut off again it is no answer, which falls back. `LAND_CI=0 tools/land.sh` skips CI, for when the runner itself is broken.

## Runner folders stay on C: (the Dev Drive was retired, #1344)

Every runner's folders are real folders on C:. No junction or symlink under a runner folder, apart from the runner's
own `bin` and `externals`.

From Nov 20 to Nov 22, 2026, Peek Auras' four build runners kept `_work`, `cargo`, `rustup` and `mise` on a
[Dev Drive](https://learn.microsoft.com/en-us/windows/dev-drive/), R:, through junctions at the old paths. It was
retired (Cara, 2026-11-22: "Delete it all", "Stay on C:") because:

- **No gain was measured.** After a day, runner -2 on R: was 6 to 9% faster than the other three by median, but slower
  by mean on release builds, with day-to-day noise of about 25%. The Defender exclusions (#286) already give most of
  what a Dev Drive buys.
- **It didn't survive a reboot.** Windows doesn't re-attach a virtual disk at boot. The SYSTEM task that was meant to
  do it failed with no log after the reboot on Nov 22. The runners started anyway, and every job failed with ENOTDIR on
  the dangling junctions. Junctions also break checkout's token match, because git sees the R: path and not the C:
  path the runner reports (Peek #862).

Peek's write-up: `r-drive-2026-11-22.md` in the Citadel scheme's shared folder, `inbox/Peek-Auras/`.

A retry would need all four of these:

- No junctions. Point the runner's `.runner` `workFolder` and its env at the drive.
- Something attaches the drive before any runner starts, and logs any error from the attach.
- One deliberate, tested reboot before anything relies on the drive.
- A week-long A/B against runners on C:, not a single day.

## Check it

- `ci_runners list` lists what is running; the Machines page shows each machine's jobs. A slot's launcher log is
  `slot.log` in its folder (`C:\citadel-pool\<repo>\slot-<n>`), the runner's own under its `_diag`.
- On GitHub: the repo's Settings → Actions → Runners shows it Idle or Active, or
  `gh api repos/<owner>/<repo>/actions/runners --jq '.runners[] | [.name, .status, .busy] | @tsv'`.
- A queued job that never starts means no online runner has its labels: check the label in
  `runs-on` matches the runner's.

## Fall back to hosted runners

Nothing to set by hand: when no machine could take a run's job for 10 minutes, the runner pool starts the run again
with the input `route=github`, which sends it to GitHub's runners (a public repo, or a private one under 80% of its
included minutes: `src/runner-fallback.ts`).

Citadel's own ship switch is a different thing (ADR 0043): a ship's run (`land/**`) runs on GitHub's runners as 20 shards,
free on this public repo, and land.sh sends it to the desktop by itself when they don't all start within a minute or
the run fails before any test. Everything else (the nightly, `check/**`, `early/**`, runs by hand) stays on the
desktop. `gh variable set CI_RUNNER --body desktop --repo caraminden/claude-coordinator` sends ships' runs to the
desktop too; `gh variable delete CI_RUNNER --repo caraminden/claude-coordinator` brings them back.
