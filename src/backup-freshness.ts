// Backup freshness (#1142): one reading of the nightly backups, for the Status page's line and the watchdog's push.
// Reads files only and changes no backup: the newest database backup (deploy/backup.sh) and its size, when the desktop
// last pulled the off-box copy (deploy/offbox-serve.sh touches offbox/.pulled), when that set was last made (offbox.sh
// renames SHA256SUMS into place only once every step before it passed), how the shared folders' history went
// (tools/shared-history.ts), and which apps wrote a dated folder
// under their own DATA_DIR/backups/<day>/ (the #828 convention, before 04:00 PST).
import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pacificDay } from './pacific.ts';

const HOUR = 3_600_000;
/** A database backup older than this missed a night (the job runs every 24 h). */
export const DB_STALE_H = 26;
/** The desktop pulls nightly; this much quiet means it missed one. */
export const PULL_STALE_H = 36;

export interface AppBackup {
  name: string;
  title: string;
  day: string | null;
  ok: boolean;
  /** It has dated folders, none holds a file the off-box copy takes, and it had data when the newest was made (#3127). */
  empty?: boolean;
}
export interface BackupInfo {
  db: { at: number; size: number } | null;
  /** null: nothing has pulled yet (or off-box isn't set up here). */
  pulledAt: number | null;
  /** When the off-box set was last made (SHA256SUMS); null: off-box isn't set up here. */
  setAt: number | null;
  /** The shared folders' history (tools/shared-history.ts): its last run and what went wrong in it. Null: it never ran. */
  history: { at: number; problems: string[] } | null;
  apps: AppBackup[];
}

const newest = async (dir: string, pattern: RegExp): Promise<string | null> => {
  try {
    return (
      (await readdir(dir))
        .filter((f) => pattern.test(f))
        .sort()
        .at(-1) ?? null
    );
  } catch {
    return null;
  }
};

/** What deploy/offbox.sh copies from a day folder: a plain file with a plain name, never a live or half-written one. */
const copied = (f: Dirent): boolean => f.isFile() && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(f.name) && !f.name.includes('..') && !/(-wal|-shm|-journal|\.tmp|\.part)$/.test(f.name);

/**
 * Whether the app had anything to back up when its newest day folder was made. By creation time: a live database's
 * modified time is always recent. One look at the app's own top level; what can't be read counts as yes, so a real miss still shows.
 * shortcut: a file saved by writing a new one over it is new at every save, so an app whose whole top level is saved that way is missed; upgrade when an app is.
 */
async function hadData(appData: string, newestDay: string): Promise<boolean> {
  try {
    const [made, names] = await Promise.all([lstat(join(appData, 'backups', newestDay)), readdir(appData)]);
    const born = await Promise.all(
      names
        .filter((n) => n !== 'backups')
        .map((n) =>
          lstat(join(appData, n)).then(
            (s) => s.birthtimeMs,
            (e: NodeJS.ErrnoException) => {
              if (e.code === 'ENOENT') return Infinity; // gone since the listing, like a database's -wal
              throw e;
            },
          ),
        ),
    );
    return born.some((at) => at < made.birthtimeMs);
  } catch {
    return true;
  }
}

/** An app's newest dated backup folder with something the off-box copy takes, and whether that is recent enough: today's or yesterday's Pacific day, with slack. Async: the server's thread never waits on the disk for it (#1878). */
export async function appBackup(appData: string, now: number): Promise<{ day: string | null; ok: boolean; empty?: boolean }> {
  const backups = join(appData, 'backups');
  // Folders only, no links: offbox.sh's `-d` and `! -L`.
  const days = await readdir(backups, { withFileTypes: true }).then(
    (fs) =>
      fs
        .filter((f) => f.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(f.name))
        .map((f) => f.name)
        .sort()
        .reverse(),
    () => [] as string[],
  );
  let day: string | null = null;
  let wrote = false; // something is in a day folder, or one can't be read
  for (const d of days) {
    const fs = await readdir(join(backups, d), { withFileTypes: true }).catch(() => null);
    if (!fs || fs.length) wrote = true;
    if (fs?.some(copied)) {
      day = d;
      break;
    }
  }
  const empty = !day && days.length > 0 && (wrote || (await hadData(appData, days[0])));
  return { day, ok: !!day && day >= pacificDay(now - 30 * HOUR), ...(empty ? { empty: true } : {}) };
}

async function readHistory(file: string): Promise<BackupInfo['history']> {
  try {
    const at = (await stat(file)).mtimeMs;
    const { problems } = JSON.parse(await readFile(file, 'utf8')) as { problems: string[] };
    return { at, problems };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : { at: 0, problems: ["its record can't be read"] };
  }
}

export async function readBackups(dataDir: string, home: string, apps: { name: string; title: string }[], now: number): Promise<BackupInfo> {
  const dir = join(dataDir, 'backups');
  const file = await newest(dir, /^coordinator-\d{4}-\d{2}-\d{2}\.db$/);
  let db: BackupInfo['db'] = null;
  try {
    if (file) {
      const s = await stat(join(dir, file));
      db = { at: s.mtimeMs, size: s.size };
    }
  } catch {} // gone between the listing and the stat: no backup to report
  const mtime = (f: string) =>
    stat(join(dataDir, 'offbox', f)).then(
      (s) => s.mtimeMs,
      () => null,
    );
  const [pulledAt, setAt, history, rows] = await Promise.all([mtime('.pulled'), mtime('SHA256SUMS'), readHistory(join(dir, 'shared-history.json')), Promise.all(apps.map(async (a) => ({ name: a.name, title: a.title, ...(await appBackup(join(home, '.local/share', a.name), now)) })))]);
  return { db, pulledAt, setAt, history, apps: rows };
}

/**
 * What is missing, in words, for the alert and the line's colour. An app that never wrote a backup isn't listed (only
 * Mandate was known to, 2026-11-19); one that did and stopped is, and so is one that had data and whose dated folders hold nothing to copy. A never-pulled off-box copy isn't a miss yet.
 */
export function backupProblems(b: BackupInfo, now: number): string[] {
  const out: string[] = [];
  if (!b.db) out.push('no database backup on disk');
  else if (now - b.db.at > DB_STALE_H * HOUR) out.push(`the database backup is ${Math.round((now - b.db.at) / HOUR)} h old`);
  // .pulled is touched on every list, so a fresh pull can be of an old set: a failed state-db check or off-box step leaves SHA256SUMS behind.
  if (b.setAt === null && b.pulledAt !== null) out.push('the off-box set is missing (no SHA256SUMS)');
  else if (b.setAt !== null && now - b.setAt > DB_STALE_H * HOUR) out.push(`the off-box set was last made ${Math.round((now - b.setAt) / HOUR)} h ago`);
  if (b.pulledAt !== null && now - b.pulledAt > PULL_STALE_H * HOUR) out.push(`the off-box copy was last pulled ${Math.round((now - b.pulledAt) / HOUR)} h ago`);
  if (b.history?.problems.length) {
    const [first, ...more] = b.history.problems;
    out.push(`the shared folder history had a problem: ${first}${more.length ? ` (and ${more.length} more)` : ''}`);
  } else if (b.history && now - b.history.at > DB_STALE_H * HOUR) out.push(`the shared folder history was last saved ${Math.round((now - b.history.at) / HOUR)} h ago`);
  for (const a of b.apps) {
    if (a.empty) out.push(`${a.title} has nothing to copy in its backup folders (files must sit directly in the day folder)`);
    else if (a.day && !a.ok) out.push(`${a.title} last wrote a backup on ${a.day}`);
  }
  return out;
}
