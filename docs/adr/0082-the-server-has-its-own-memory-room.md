# The server has its own memory room, beside the turns' and not in it

Status: accepted, 2026-12-31 (#3199). In force on perigee once the unit files are linked and the server has restarted.

On 2026-12-30 one turn's job filled `citadel.slice`'s RAM and swap. Over a slice's `MemoryHigh` the kernel makes every process in it wait, however little that process uses, and the server was in there: Citadel stood still for about 10 minutes, until its watchdog killed it.

On the card Cara picked "Own room, limits unchanged" (2026-12-31: "The same move, but turns keep all 19 GB."), over the same move with the turns' limits cut by what the server uses. So the server runs in `citadelserver.slice`, and `citadel.slice` keeps `MemoryHigh=19G`, `MemoryMax=22G` and `MemorySwapMax=12G`. The cost: Citadel as a whole can take the server's few GB more of a box it shares.

The guard that shipped first (`src/growth-stop.ts`) holds the turn that fills the slice, but it reads every 5 s and runs in the server. At 1/48 scale a burst faster than that still froze a neighbour in the same slice, and cost one in a slice of its own at most 0.05 s. A guard outside the server was the other way: one more service to keep alive, and it still reads on a timer.

Not covered: Taskmaster turns stay in `citadel.slice`, so they can still stall with it. An APK build runs inside the server's unit, so it now counts against the server's 8G alone.

The name has no dash because systemd nests on dashes: `citadel-server.slice` would sit under `citadel.slice`.
