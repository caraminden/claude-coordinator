// Settings keys built from ids, shared by src/db.ts, its area files under src/db/ and their callers (#1313).
/** Settings key: who asked for a ticket's turns, when that isn't whom they run as (Store.turnAsker). */
export const askerKey = (ticketId: number) => `asker:${ticketId}`;
/** Settings key: which minion owns a scheme's Build <n> (build branches, specs/build-branches.md), set by create_ticket's build_owner. */
export const buildOwnerKey = (projectId: number, build: number) => `build-owner:${projectId}:${build}`;
/** A minion's own memory folder, as each login last held it (src/sessions.ts, #1952). */
export const ownMemoryKey = (ticketId: number) => `memory-own:${ticketId}`;
/** A minion's task-list state as of its last finished turn, so a restart replays only what came since (#530; src/runner.ts progressFor). */
export const planKey = (ticketId: number) => `plan:${ticketId}`;
/** A minion's task-list state just before the furthest chat page start read, so a restart's first open replays only what came since (#613; src/history.ts planBefore). */
export const pagePlanKey = (ticketId: number) => `plan:${ticketId}:page`;
/** When a person last looked at Home (homeSince, src/inbox.ts). */
export const homeVisitKey = (person: string) => `home-visit:${person.toLowerCase()}`;
/** The time zone a person's browser last said (src/machine-notices.ts). */
export const personTzKey = (person: string) => `person-tz:${person.toLowerCase()}`;
/** The settings a page read saves, the only ones a reader thread may send the main thread to write (src/reader.ts). */
export const PAGE_READ_SETTING = /^(?:plan:\d+:page|home-visit:.+|person-tz:.+)$/;
/** The settings a minion's delete takes with it (Store.deleteTicket; src/hot-reads.ts reads them as gone while it is queued). */
export const ticketSettingKeys = (ticketId: number) => [askerKey(ticketId), planKey(ticketId), pagePlanKey(ticketId), ownMemoryKey(ticketId), `runs-on:${ticketId}`, cardHoldKey(ticketId)];

/** When the schemes that asked on high risk moved to `auto` (#2848, ShipHolds.switchOver): it happens once. */
export const SWITCHED_KEY = 'ship-auto:switched';
/** When CI health last read a scheme's runs with no error (ms), for the hold on its ships (#2848). */
export const ciReadKey = (projectId: number) => `ci-health:read:${projectId}`;
/** A minion's armed hand-off (#2046, src/armed-handoff.ts): hand_off_land's arguments, kept for the pipeline lane. */
export const armedKey = (ticketId: number) => `armed-handoff:${ticketId}`;
/** A minion's newest finished flake-proof run (#2089): its commit and conclusion, so a hand-off armed after a green proof ships at once. */
export const proofKey = (ticketId: number) => `proof-seen:${ticketId}`;

/** Settings key: the app instructions (Store.appInstructions). */
export const APP_INSTRUCTIONS = 'app_instructions';

/** When the wait records began (#1992, src/db/wait-records.ts), ms. */
export const WAITS_SINCE_KEY = 'wait_records_since';

/** When the review gate began comparing a ship with what its last review read (#2999, src/review-gate.ts), ms: an older review isn't compared. */
export const LATE_LINES_SINCE = 'late-lines-since';
/** A Taskmaster's hold on a minion's ship cards (CardHold, src/card-hold.ts); with '' the prefix of them all. */
export const cardHoldKey = (ticketId: number | '') => `card-hold:${ticketId}`;
