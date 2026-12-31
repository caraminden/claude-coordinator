// Where the live databases really are (#3186). They may sit on another drive than the data folder, moved there by
// tools/move-databases.sh, with a link at each old name: SQLite follows a link and keeps -wal and -shm beside the real
// file, and the -wal and -shm names are links too, for what reads those itself. Imports no local file: the tripwire uses it.
import { existsSync, readlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const DATABASES = ['coordinator.db', 'events.db', 'state.db'];

/** Where a link at `path` leads, there or not; null for anything else. */
function leadsTo(path: string): string | null {
  try {
    return resolve(dirname(path), readlinkSync(path));
  } catch {
    return null;
  }
}

const folders = new Map<string, string | null>();
/**
 * The other folder the databases of `data` are in, even while its drive is missing; null when they are in `data` itself.
 * Looked up once a process: a move restarts the server, and a disk look for every turn could hold its thread.
 */
export function databaseFolder(data: string): string | null {
  let at = folders.get(data);
  if (at === undefined) folders.set(data, (at = lookUp(data)));
  return at;
}
function lookUp(data: string): string | null {
  for (const name of DATABASES) {
    const to = leadsTo(join(data, name));
    if (to && dirname(to) !== data) return dirname(to);
  }
  return null;
}

/** A path in that folder as the same name in the data folder, so a rule for the live databases there holds for both; any other path as it is. */
export function livePath(p: string, data: string): string {
  const at = databaseFolder(data);
  return at && (p === at || p.startsWith(`${at}/`)) ? join(data, p.slice(at.length)) : p;
}

/**
 * Why the server mustn't start on `data`, or null: a database whose link leads nowhere, as when its drive isn't mounted.
 * Started anyway, SQLite would make an empty one wherever the folder is there.
 */
export function missingDatabase(data: string): string | null {
  for (const name of DATABASES) {
    const at = join(data, name);
    const to = leadsTo(at);
    if (to && !existsSync(to)) return `${at} leads to ${to}, which isn't there. Is that drive mounted? Not starting: a new, empty database would take its place.`;
  }
  return null;
}
