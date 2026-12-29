import type { DatabaseSync } from 'node:sqlite';

/**
 * Start a transaction that holds the main file's write lock from its first statement, so a read-then-write in it can't
 * lose the lock to another connection's write. Not BEGIN IMMEDIATE, which locks every attached file: a session blob
 * being saved to state.db then held up every write to the other two, up to the busy timeout (#3080). The delete
 * matches no row; it only takes the lock. The chat file is locked at the transaction's first write to it.
 */
export function beginWrite(db: DatabaseSync) {
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM main.settings WHERE 0');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
