# 0070: The desktop app shows how its PC stands, and pauses it

Status: accepted, 2026-12-28. Minion #3035, from #3024's mocks.

Cara, 2026-12-28: "I wonder if we should make a citadel rust desktop companion app that helps manage your machine
connection? This would allow us to handle relogin easier as well as the rest of the machine connection stuff that could be
streamlined". Her picks the same day: "B · This computer, inside Citadel: Picked", "The Citadel desktop app you have: Pick",
"Status and pause in the tray: Go", and on #3024's card, which pieces to start: "Status and pause; Fix it; Set up without
pasting; Login ran out".

## Decision

- No second app and no Rust: the Electron app people have gets a "This computer" card on Machines, a dot and a menu on its
  tray icon, and a page of its own for when Citadel can't load. The connection doesn't need the app: it stays up with the app
  closed or not installed.
- The page decides how the PC stands (`public/this-computer.js`, from the same `health()` the Machines page uses) and tells the
  app, so the card and the tray can't disagree. A pause picked in the tray goes to the page, which asks the server as the
  person signed in. While Citadel is out of reach the app says so itself, with the reason. A page already open stays up
  through a restart or a blip; with Tailscale signed out or off, which only the person can mend, the app's own page takes over.
- A page can ask the app for a short fixed list of things by name, each answered only to Citadel's own top page (`fromCitadel`).
  No command, path or address crosses. The app finds this PC's connection by the names of its scheduled tasks, never their
  actions, which hold the connection's token.
- The page copes with an app that lacks these calls, since the two ship apart: it shows no card, as in a browser.
- The computer's ordinary row stays under its card, which the mock left out: it is the way to that computer's settings.
- The server ends a timed pause of a whole computer (a sweep every 20 s, its end kept in a setting), so it ends with the app
  closed and after a restart, and switches on again only the roles the pause switched off. "Until I resume" has no end, and "Until 8 AM" is the next 8 AM Pacific, today's before 8. A role
  that can't come back then stays paused, and Resume says why.
- Start with Windows starts the launcher with the argument it already uses to restart the app in the tray, so updates run and
  the launcher didn't change. It is off until someone ticks it.
