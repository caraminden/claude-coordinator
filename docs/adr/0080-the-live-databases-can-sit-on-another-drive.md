# The live databases can sit on another drive, behind links at their old names

Status: accepted, 2026-12-30 (#3186).

On #3174's card Cara picked "Move Citadel's databases" (2026-12-30): live data and its nightly backups on different drives. Asked again the same day, once the hoped-for gain was corrected to 19% of frozen time at most: "Carry on", and "Just make sure the new db is fully working before getting rid of the old one!" A go is still asked before anything live moves.

`tools/move-databases.sh` moves `coordinator.db`, `events.db` and `state.db`, and leaves a link at each old name (and at each `-wal` and `-shm`). The other way was a setting for the folder. Links won: SQLite follows them and keeps its log beside the real file, so backups, deploys and the boot check need no change and can't disagree about where the data is. The watchdog needs one: with the drive gone it reads who to tell from last night's backup. The cost: a `mv` over an old name puts a plain file back on the old drive, so the README's restore steps say how; and the guards must know the second folder (`src/db-home.ts`).

A link that leads nowhere stops the server from starting: SQLite would otherwise make an empty database there.

The old files stay until `tools/move-databases.sh --check` passes, after a nightly backup made from the new place, and a person says they can go.
