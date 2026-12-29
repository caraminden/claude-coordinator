---
name: run-on-windows
description: Run a test, a command or the app on the shared Windows test box and get the output and a screenshot back in minutes, outside the CI queue. Use when a native-app change needs proof on real Windows (a window, an overlay, capture, DPI, rounded corners) before or instead of waiting on CI, to see what the app looks like, or to test Citadel as an installed app (title bar overlay, drag regions, top bar clicks).
---

# Run on Windows

**Use the pooled tools first: `mcp__windows__…`.** They are the same workspace tools on any
Windows machine whose Windows screen role is lent to your scheme. Citadel picks one (a free
screen first) and keeps you on it while it stays online, so your checkout stays warm. The first
call says which PC it's on. If that PC goes away, the next call says it moved: run `workspaces`
and `git_sync` again there. A machine's own `mcp__<name>-ws__…` is for work that needs that one PC.

The test box is a Windows 11 VM whose screen is always signed in and unlocked. It runs at 125%
with rounded corners and draws on the CPU (WARP) unless a job asks for the GPU. Its machine is
`citadel-test-vm`, and its own tools are `mcp__citadel-test-vm-ws__…`. If your turn has
neither set, look at your prompt first: a minion gets only the machines on its list, and the
prompt names `windows` or the machine as lent but not on this minion when that is why. Then ask the
Taskmaster to put it on your list (message_coordinator, need ask); it comes from your next turn.
When the prompt doesn't name it, no Windows machine is online and lent to your scheme with its
tools on: say so (the Taskmaster's machines tool shows which) and use CI. Proof CI can't give waits for no box, unless
the brief or a person asks for it before shipping: the change ships with it listed in the
scheme's `docs/unproven.md`, and the ready note says so. Setup and costs:
Citadel's `tools/win-test-box/README.md`. The loop below is the same through either set.

## The loop

1. **Push your branch.** The box fetches from origin and never sees your worktree.
2. **`workspaces`.** Find your scheme's workspace (named after its repo), its tasks, and whether
   who has the screen and who waits in its line.
3. **`git_sync {workspace, ref: "<your branch>"}`.** This gives a detached checkout of
   origin/<branch>.
4. **Run.** A box workspace has two or three tasks. Each takes one argument: a whole PowerShell command
   line, run in the clone (behind `mise exec --` when the repo pins tools).
   - **`run`** has the screen: tests that open windows, overlays or capture, or the app itself.
   - **`build`** doesn't touch the screen: compiling and plain tests. It runs beside a CI desktop
     job, so build with it first and then `run` only what needs the screen.
   - **`run-gpu`**, once the box has its GPU: like `run`, with Cara's GPU switched on in the box
     for this job only, so Direct3D gets real hardware. Everything else draws in software, so
     golden pictures stay `run`'s. It prints the adapter an app gets by default; exit 2 means the
     box has no GPU yet (use CI or a person), 3 that it didn't come on (`gpu.ps1 -Check` in `build`).
     A person can switch GPU jobs off on the Machines page: then `run-gpu` is refused, and one
     running is stopped ("Stopped by the GPU jobs switch"). Don't retry: use `run`, or ask.

   For example, `run_task {workspace, task: "build", args: ["cargo build --tests"]}`. Pass the
   command as one string: quoting across several args is lost on the way to PowerShell.
5. **Wait.** `run_task` waits up to 50 s, then hands back a job id. Call `job {id, wait: 50}`
   until it ends. A cold Rust build takes about 10 minutes; later ones take 1–3. If someone has
   the screen, a `run`, `run-gpu` or other screen task takes a place in the box's one line, which
   CI desktop jobs share. It comes back "waiting in line for the screen (job …)", naming who has
   the screen and how many are ahead. It starts by itself when its turn comes, and its 30 minutes
   count from then. Citadel follows a job waiting in line, or for room on the PC ("waiting
   for room on this computer", builds too), for you, which keeps its place: end your turn, and a
   message comes to your chat when it starts and again when it ends, with its exit code and last
   lines. Calling `job` yourself still works if you'd rather keep your turn. If your
   turn is stopped or you're closed while it waits, it leaves the line. `stop_job` leaves it too.
6. **To see the app:**
   - `run_task {task: "run", args: ["cargo run --release"], wait: 5}`. It comes back still running,
     with a job id.
   - `screenshot {window: "<part of its title>", delay: 3}` returns a PNG path on the server.
     Read that path to look at it. Leave `window` out for the whole screen.
   - `stop_job {id}` closes it and frees the screen. Always stop what you launched: until you do,
     it holds the screen for everyone, for up to 30 minutes.
7. **Files the tests wrote** (their own screenshots, logs) come back with `fetch_file`.
8. **Read your finished job without waiting,** in a later turn too: `job {id}`, then `read_file`, `list_files` or `fetch_file` in the
   workspace it ran in. These answer at once even while another minion holds the PC or its
   cores are busy, and hold nothing; so does `stop_job` on your scheme's own job. Starting a task, `git_sync` and
   `screenshot` still wait their turn.
   `job` shows at most the last 400 lines (`lines: 400`), and the agent forgets a job when it restarts or once 50 newer
   ones have run: for a longer or lasting result, write it to a file in the workspace.

**Leftovers (test boxes only).** When a screen task or a CI desktop job ends, the windows its own programs left open are closed. A new
window it can't prove is the job's (Explorer's, a store app's) stays open: this job's output names it, and so does each later
job's until it is gone, with the scheme and job that had the screen when it came. Close yours before your task ends.
The keyboard focus is taken back from a Windows shell window (Search left open); if it wouldn't move, your output says so.
A new window still opens behind here, clean desktop or not: minimise and restore it to bring it in front, which Search would have blocked. Notifications go off again too, so a toast test turns them on inside its own run. On any other lent PC nothing is
closed for you: close everything you open.

**A rig you build stays.** Commit a reusable test rig you build for the box (scripts, a driver, a fixture
page) under this skill's `scripts/`, with a line here, so the next minion starts from it.

Scripts already here besides the WCO rig (the `scripts/electron-app/` drag, keys, reload, strip and stuck-live rigs are in `references/citadel-desktop.md`):
- `scripts/desktop-launcher/trial.ps1`: the kit desktop launcher's trial rules on the box (`citadel:desktop-app`).
- `scripts/defender-copy/check.ps1`: does copying in a window raise Defender's SuspClip.B (#1185, #1186). Run it with the `run` task; it installs Electron into `%LOCALAPPDATA%\defender-copy` the first time.
- `scripts/screen-sweep/prove.mjs`: a screen task's leftover windows and notifications are gone before the next task (#2810). Run it with the `run` task from a Citadel checkout. `prove-focus.mjs` beside it: Search left open doesn't keep the next task's window behind it.
- `scripts/electron-app/place.mjs`: where the desktop app's window opens (fresh profile, saved place, off-screen place, maximised); no server needed.
- `scripts/electron-app/saved-login.mjs`: the desktop app's saved password (#1754) end to end on the WCO rig's dev copy: Remember, filled after sign-out and restart, a refused one dropped, Forget.
- `scripts/electron-app/companion.mjs`: the desktop app's "This computer" card, tray dot and menu, built-in page and Start with Windows (#3035), behind the real launcher on the WCO rig's dev copy. Run it with the `run` task.
- `scripts/electron-app/fix-it.mjs`: the card's and tray's Fix it (#3036): an agent of its own, with its own task and home folder, broken three ways and put right by the button. Same rig and `run` task as `companion.mjs`; both use `app-rig.mjs`.
- `scripts/electron-app/setup.mjs`: the card's Set up this PC (#3038): the real script joins a throwaway PC, with a No, Try again and the run after the restart. Same rig and `run` task; its header lists the four stand-ins.
- `scripts/electron-app/install.ps1`: the first-install zip unzipped and its launcher started, as a person does it; `-Keep` leaves it up for a screenshot.

## Testing Citadel itself

Testing Citadel as an installed app (title bar overlay, drag regions, top bar clicks) or its Electron desktop app (drag, reload timing,
keys): read `references/citadel-desktop.md` first; its rigs live under `scripts/wco/` and `scripts/electron-app/`.

## What you get back

- **Waiting in line:** "waiting in line for the screen … desktop CI job … for GitHub Actions has
  the screen" means a CI run has it, for as long as that job takes; "… for Peek Auras #N" means
  another minion. End your turn and wait for Citadel's message, or wait with `job`. A queued job
  holds its workspace, so `build` and `git_sync` there are refused until it starts and ends, or
  you stop it: build first, as step 4 says.
  Never stop someone else's job.
- **Busy:** only `screenshot` says "The screen is busy". It waits 50 s in line and can't keep a
  place, so don't retry it on a timer: start your app with `run_task` (step 6), which keeps its
  place, end your turn, and take the screenshot once Citadel says your job has the screen.
- **Pixel tests:** the box is unactivated on purpose, so an "Activate Windows" watermark may
  appear in the bottom-right corner. The first screenshots (2026-11-10) had none, but Windows can
  add it later, so keep pixel checks out of that corner.
- **What a pass proves:** a pass here proves Windows behaviour on a 125% screen, in software
  drawing, or with `run-gpu` on real Direct3D hardware. It never proves HDR or hardware overlays
  (the box's screen supports neither, GPU or not) or a game running beside it. Say which you proved.
- **What the box can't do** (WARP, a Hyper-V screen): exclusive fullscreen fails, and capturing
  a maximised window can give a black frame (Peek Auras, 2026-11-10). Skip such a test on the box
  rather than chase it, and say so.
- **The record:** CI still gives the verdict on a PR. The box is for proving a fix before you
  push the round trip, and for looking.
