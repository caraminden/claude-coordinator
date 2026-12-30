/**
 * Each minion's and Taskmaster's own temp folder (#218), on disk in its scheme's data folder rather
 * than in perigee's /tmp, a 15 GB tmpfs every session shares, which their leftovers filled on 2026-10-31.
 * A folder is named by its ticket id; nothing but such a folder, directly under the root, is ever removed.
 */
import { readdirSync, statSync } from 'node:fs';
import { chmod, mkdir, readdir, rename } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { removeTree } from './build-output.ts';
import { placedAt } from './machine-turn.ts';
import { START_GRACE_MS, wrapperAlive } from './running-turn.ts';
import { track } from './settled.ts';
import { thrown } from './thrown.ts';

// Every async delete here counts as busy until it ends (#1788): a test's teardown waits on settled() before it deletes
// the data folder, and rmSync({ force: true }) meeting a delete still running there stops half way without an error.
const deleting = <T>(p: Promise<T>) => track('folder deletes', p);

const TICKET_NAME = /^[1-9]\d*$/;

export function tmpDirFor(root: string, ticketId: number): string {
  if (!isAbsolute(root)) throw new Error(`The temp root must be an absolute path, not ${JSON.stringify(root)}`);
  if (!Number.isSafeInteger(ticketId) || ticketId <= 0) throw new Error(`Not a ticket id: ${ticketId}`);
  return join(root, String(ticketId));
}

/** Make the ticket's folder, private like its root, and return it. */
export async function makeTmpDir(root: string, ticketId: number): Promise<string> {
  const dir = tmpDirFor(root, ticketId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by the umask and skips folders that exist already.
  await chmod(root, 0o700);
  await chmod(dir, 0o700);
  return dir;
}

/** Remove the ticket's folder and all in it (symlinks inside are removed, never followed) without holding up the server (#526): a minion's folder can hold 20,000 files, over a second of deleting, or many more (removeTree, #2983). */
export async function clearTmpDirLater(root: string, ticketId: number): Promise<void> {
  await deleting(removeTree(tmpDirFor(root, ticketId)));
}

/**
 * Remove every ticket's folder that `keep` refuses, one at a time; anything else in the root stays. `keep` is asked again in
 * `step`, which puts a delete on the minion's lane (or skips it). One that can't be deleted is logged and left (#2985). Returns the ids removed.
 */
export async function sweepTmpDirs(root: string, keep: (ticketId: number) => boolean, step: (ticketId: number, clear: () => Promise<void>) => Promise<void> = (_id, clear) => clear()): Promise<number[]> {
  const gone: number[] = [];
  for (const id of (await readdir(root).catch(() => [] as string[])).filter((n) => TICKET_NAME.test(n)).map(Number)) {
    if (keep(id)) continue;
    await step(id, async () => {
      if (keep(id)) return;
      try {
        await clearTmpDirLater(root, id);
        gone.push(id);
      } catch (err) {
        console.error(`Could not clear the temp folder ${tmpDirFor(root, id)}: ${thrown(err).message}`);
      }
    });
  }
  return gone;
}

/** A finished turn's folder renamed aside, awaiting its delete: not `<minion>-<ms>`, so no sweep takes it for a turn. */
export const DROPPED_SUFFIX = '.gone';

/**
 * Remove a finished turn's folder without holding the server's thread (#1459, #2137): a rename takes it out of
 * sight, then the delete runs, both async. Resolves once it is gone; never rejects.
 */
export function dropTurnDir(dir: string): Promise<void> {
  const target = `${dir}${DROPPED_SUFFIX}`;
  return deleting(
    rename(dir, target)
      .then(
        () => target,
        () => dir, // already gone, or can't be renamed: the delete copes with both
      )
      .then(removeTree)
      .then(() => {})
      .catch(() => {}),
  );
}

/** Delete the leftovers of a crash mid-delete, in `root` and in the person folders under it, async. */
export function sweepDroppedTurnDirs(root: string): Promise<void> {
  return deleting(sweepDropped(root));
}

async function sweepDropped(root: string): Promise<void> {
  const names = await readdir(root).catch(() => [] as string[]);
  const found = names.filter((n) => n.endsWith(DROPPED_SUFFIX)).map((n) => join(root, n));
  for (const n of names.filter((n) => /^person-\d+$/.test(n))) {
    for (const m of await readdir(join(root, n)).catch(() => [] as string[])) if (m.endsWith(DROPPED_SUFFIX)) found.push(join(root, n, m));
  }
  for (const d of found) await removeTree(d).catch(() => {});
}

/** At boot: delete the turn folders in `root` that nobody follows (`followed`: those somebody does): a connected computer's at once, which stops it there, any other once its process is gone. */
export function sweepTurnDirs(root: string, followed: ReadonlySet<string>) {
  try {
    // Container turns' folders sit one deeper, in their person's folder (ClaudeLink.turnsDir). Only what startTurn
    // names (<minion>-<ms>) is this sweep's: ultra reviews' clones (#508) and Codex reviews' folders sit there too,
    // are their own code's to clear, and may be in use across a restart.
    const dirs = readdirSync(root).flatMap((name) => {
      const dir = join(root, name);
      return (/^person-\d+$/.test(name) ? readdirSync(dir).map((n) => join(dir, n)) : [dir]).filter((d) => /^\d+-\d+$/.test(basename(d)));
    });
    // Gone for sure: its wrapper's pid is dead, or it never wrote one in the time a start takes. Not knowing isn't enough (#259).
    const gone = (dir: string) => {
      // On a computer it keeps a slot, and one that is away can't say: deleted here, its agent is told to let go of it (#3112).
      if (placedAt(dir)) return true;
      const alive = wrapperAlive(dir); // once: a stale heartbeat reads all of /proc
      return alive === false || (alive === null && Date.now() - statSync(dir).mtimeMs > START_GRACE_MS);
    };
    for (const dir of dirs) if (!followed.has(dir) && gone(dir)) void dropTurnDir(dir);
    void sweepDroppedTurnDirs(root); // a crash mid-delete (#1459)
  } catch {
    // No turns yet.
  }
}
