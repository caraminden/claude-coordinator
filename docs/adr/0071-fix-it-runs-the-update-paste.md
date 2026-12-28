# 0071: Fix it runs the update paste, only its connection part

Status: accepted, 2026-12-28. Minion #3036, from #3024's mocks. Builds on 0070.

Cara, 2026-12-28, on the choices page: "Fix it: Go", and on #3024's card, which pieces to start: "Status and pause; Fix it;
Set up without pasting; Login ran out".

## Decision

- One script: Fix it runs `tools/lend/lend.ps1`, which "Update this PC" pastes, with `$Fix` on. It stops once the connection is
  up, so it never touches WSL's disks or the CI runner agent, and never asks for admin. It gets the fresh copy before it stops
  anything, each file beside the old one and then moved over it, so a download that fails or breaks off leaves the PC as it was.
- The app fetches it from Citadel's own address (`/api/connection/<name>/fix`, signed in) and runs it hidden
  (`desktop/connect-script.cjs`). A page only names a connection, and the app takes only a name its own scheduled tasks have.
- It is offered once the connection's own retry has failed: 5.5 minutes after the PC was last heard from, and after it last woke
  or got back to Citadel. Until then the card says the retry is coming.
- When Citadel is out of reach the app's own page names that, and neither it nor the tray offers Fix it.
- The log people can open has any token cut out.
- A connection set up from an admin PowerShell may be an administrator's to change. Then Fix it says so and names Update this PC,
  pasted as administrator, rather than asking for admin itself: the stuck copy is closed by then, and its task starts the fresh one.
