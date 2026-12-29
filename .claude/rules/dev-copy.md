---
paths:
  - "server.ts"
  - "tools/dev-*"
  - "tools/citadel-dev-copy"
  - "tools/ui-shot.ts"
  - "public/**"
---

# A dev copy of Citadel

Moved from every Citadel minion's prompt (#1574). For a dev copy of Citadel, use
`citadel-dev-copy start|seed|env|stop` (`--help`; new seed states go in tools/dev-seeds.ts) rather than
server.ts by hand, which opens the live database, and drive a page with
`node tools/ui-shot.ts <#route> --step '<verb> <selector>'` (its header lists the steps).

Limits that cost minions time: a dev copy refuses service reads (409) and has no sample data or deploy target, so rows that need them can't be shot (stub a fetch with `ui-shot --step 'eval <js>'`, then re-navigate the hash); it has no shared folder (copy the retro log in); and it caches `public/` until restarted, so restart it between edits. Status and CI first draw the answers kept from your last visit and re-read every 30 s (`REFRESH_MS`), so after stubbing a fetch, leave the tab and come back or wait out that re-read before the shot (#2354 chased a stub that was right).

Two shot traps (ship lessons, Dec 7): `ui-shot` run under `timeout` kills the dev copy it started, so start `citadel-dev-copy` first, then shoot; and spawn `ui-measure` (`kit/skills/critique/scripts/ui-measure.mjs`) async, since spawnSync blocks an in-process server.

The screenshot critic judges only what a shot holds (ship lessons, Dec 21: #2650, #2332, #2693): scroll the changed part into view first (`ui-shot --step 'eval document.querySelector("<sel>").scrollIntoView({block:"center"})'`, or a `click`/`hover` on it, which scrolls), and for a status line or a footer `wait` for it first, since a first-screen shot gets a verdict on the wrong view.

A dev copy gets 30 s to re-read `public/` before ui-shot or `ui-measure` gives up; `--reload-timeout <s>` or `UI_RELOAD_MS` waits longer. The error says whether the box is loaded, the reload failed or the server is gone.

A dev copy is a preview: it starts no turns, sends no pushes, makes no new minions, runs few of `server.ts`'s timers (a wait
on a hold check or a host sample hangs) and takes no machine connection. Test those on a booted server (`bootServer`,
`test/helpers.ts`). By default `start` copies the live data; `--data empty` or `--data <file.db>` picks other data.
