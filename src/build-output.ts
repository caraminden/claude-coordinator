/**
 * A dismissed minion's build output (#336): the git-ignored `target/` and `node_modules/` folders in
 * its worktree, and a Gradle project's `build/` and `.gradle/` (#1153), which a build makes again and which run to hundreds of GiB across a Rust scheme's
 * minions. The worktree and branch stay, so a reopen still works; only those folders go.
 * Safe by construction: only a folder git calls wholly ignored (so it holds no tracked file), inside a
 * worktree at exactly projects/<scheme>/tickets/<id>, reached through no symlink. `rm` never follows
 * symlinks inside what it removes.
 */
import { access, lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { thrown } from './thrown.ts';
import { execFile } from './program-thread.ts';

const run = promisify(execFile);
const NAMES = new Set(['target', 'node_modules']);
// Gradle's output (#1153), only beside a Gradle build file: a bare `build/` elsewhere may be anything.
const GRADLE_NAMES = new Set(['build', '.gradle']);
const GRADLE_FILES = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'];
// Lowest best-effort IO class and lowest CPU priority, so a sweep never hogs the box. Not the idle
// class: under steady IO it can starve, holding the minion's lane (and a reopen) behind it.
const LOW = ['ionice', '-c2', '-n7', 'nice', '-n19'];

/** Whether `path` is there (existsSync's answer, without blocking the thread). */
export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** The worktree a minion of `projectId` must have for its build output to be cleared: nothing else is ever touched. */
export function ticketWorktree(dataDir: string, projectId: number, ticketId: number): string {
  return join(dataDir, 'projects', String(projectId), 'tickets', String(ticketId));
}

/**
 * The build-output folders in `worktree`, absolute. Folders inside an ignored folder of another name
 * (build/node_modules) aren't found: git reports only the outer one. Throws if it isn't a git worktree.
 */
export async function findBuildOutput(worktree: string): Promise<string[]> {
  const real = await realpath(worktree);
  // A folder that is no checkout of its own would answer for whatever repo holds it.
  const top = (await low(['git', '-C', real, 'rev-parse', '--show-toplevel'])).stdout.trim();
  if (top !== real) throw new Error(`${worktree} is not a git worktree of its own`);
  const { stdout } = await low(['git', '-C', real, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  const found: string[] = [];
  // A trailing slash means git found the whole folder ignored; a name without one is a file or a symlink.
  for (const rel of stdout
    .split('\0')
    .filter((p) => p.endsWith('/'))
    .map((p) => p.slice(0, -1))
    .sort()) {
    if (found.some((f) => rel.startsWith(f + '/'))) continue;
    const dir = join(real, rel);
    if (!NAMES.has(basename(rel)) && !(GRADLE_NAMES.has(basename(rel)) && (await Promise.all(GRADLE_FILES.map((f) => exists(join(dirname(dir), f))))).some(Boolean))) continue;
    // Reached through no symlink, and a real folder itself.
    if (!dir.startsWith(real + sep) || (await realpath(dirname(dir))) !== dirname(dir) || !(await lstat(dir)).isDirectory()) continue;
    found.push(rel);
  }
  return found.map((rel) => join(real, rel));
}

/** Disk space the folders take, in bytes (du, at low priority). */
export async function diskUsage(dirs: string[]): Promise<number> {
  if (!dirs.length) return 0;
  const { stdout } = await low(['du', '-sk', '--one-file-system', '--', ...dirs]).catch((err) => ({ stdout: String(err.stdout ?? '') }));
  return stdout.split('\n').reduce((sum, line) => sum + (Number(line.split('\t')[0]) || 0), 0) * 1024;
}

/** Remove the worktree's build output at low priority, one folder at a time; returns the bytes freed. */
export async function clearBuildOutput(worktree: string): Promise<{ dirs: number; bytes: number }> {
  const dirs = await findBuildOutput(worktree);
  const bytes = await diskUsage(dirs);
  for (const dir of dirs) await removeTree(dir, { oneDisk: true });
  return { dirs: dirs.length, bytes };
}

/** Run `cmd` at low IO and CPU priority. */
export async function low(cmd: string[], extra: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const opts = { timeout: 60 * 60_000, maxBuffer: 64 * 1024 * 1024, ...extra };
  try {
    return await run(LOW[0], [...LOW.slice(1), ...cmd], opts);
  } catch (err) {
    if (thrown(err).code !== 'ENOENT' || thrown(err).path !== LOW[0]) throw err;
    return run(cmd[0], cmd.slice(1), opts); // a box without ionice
  }
}

/**
 * Delete a folder that may hold any number of files, by `rm` in a process of its own. Node's fs.rm walks it in JS with every
 * entry's request open at once, and the process keeps that memory: 650 MB for 300,000 files, 1.6 GB on Dec 24 (#2983).
 * Without --one-file-system unless asked (`oneDisk`), as fs.rm had it: rm would leave a btrfs subvolume behind, taking it for another disk.
 * What rm can't empty because its folders are read-only is unlocked, then tried once more (#3179). Folders only, not
 * `chmod -R`: a file can be a hard link to one outside. `find` follows no symlink.
 * An unreadable folder stays stuck: git calls a worktree holding one clean, so nobody saved what is in it.
 */
export async function removeTree(dir: string, { oneDisk = false } = {}): Promise<void> {
  const rm = ['rm', '-rf', ...(oneDisk ? ['--one-file-system'] : []), '--', dir];
  try {
    await low(rm);
  } catch (err) {
    if (thrown(err).code !== 1) throw err; // cut short, or never ran: not about modes
    await low(['find', dir, ...(oneDisk ? ['-xdev'] : []), '-type', 'd', '-perm', '-u+rx', '!', '-perm', '-u+w', '-exec', 'chmod', 'u+w', '{}', ';']).catch(() => {});
    await low(rm);
  }
}

/** Why a delete failed, in one line: rm writes one for every file it couldn't remove. */
export const whyStuck = (err: unknown) =>
  String(thrown(err).stderr || thrown(err).message)
    .trim()
    .split('\n')[0]!;

/** "12.3 GiB", or MiB under one GiB. */
export const size = (bytes: number) => (bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`);
