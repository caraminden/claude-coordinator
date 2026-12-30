// Whether this process's databases wait for the disk. Live they do, at NORMAL (ADR 0003). A test's own server doesn't
// (CITADEL_TEST_NO_SYNC=1, set by bootServer and every test that starts server.ts itself: test/host-signals-guards.test.ts
// checks): its data goes with its folder, and a new database's 22 syncs, one after another, took a boot past its 20 s
// limit while the disk was busy (#3131). Nothing else may set it: the live server, a dev copy and the boot check keep every sync.
export const NO_SYNC = process.env.CITADEL_TEST_NO_SYNC === '1';

/** Each connection's `synchronous` level. */
export const SYNC = NO_SYNC ? 'OFF' : 'NORMAL';

/** Goes before the first statement that writes a just opened or attached `schema`: until it is told otherwise SQLite syncs in FULL. Nothing, live. */
export const syncFirst = (schema: string) => (NO_SYNC ? `PRAGMA ${schema}.synchronous = OFF;` : '');
