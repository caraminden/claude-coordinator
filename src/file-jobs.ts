// What the file thread runs (src/file-thread.ts, #2892): folder walks, icon lookups and /proc scans, with synchronous calls. A walk
// gives the thread back every SLICE_MS, so a long one (a cold disk, thousands of files) doesn't hold up an icon.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { listable, sharedListable, SKIP_DIRS, type FoundArtifact } from './artifacts.ts';

/** Where a scheme's favicon may be, best first: the first that exists is the scheme's icon. */
export const ICON_PATHS = ['assets/icon/icon.svg', 'assets/icon/favicon.svg', 'assets/icon/favicon-48.svg', 'assets/icon/favicon-32.svg', 'web/public/icon.svg', 'app/web/public/icon.svg', 'public/icon.svg', 'public/favicon.svg', 'static/favicon.svg', 'favicon.svg'];
export const MAX_ICON_BYTES = 256 * 1024;
export type Found = { file: string; size: number; mtime: number };
export const NO_ICON = { missing: 'This scheme has no favicon' };

const SLICE_MS = 10;

/** `f()`, or null when it throws (a file or folder that is gone, or closed to us). */
const attempt = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};

/** lstat so a symlink pointing elsewhere on disk never becomes an artifact; null when deleted between listing and stat. */
function found(cwd: string, path: string): FoundArtifact | null {
  const st = attempt(() => lstatSync(join(cwd, path)));
  return st?.isFile() ? { path, size: st.size, mtime: Math.round(st.mtimeMs) } : null;
}

/** One process as its stat file tells it: parent, start (clock ticks since boot) and CPU ticks. */
export interface ProcStat {
  pid: number;
  ppid: number;
  start: number;
  cpu: number;
  comm: string;
}

const pidsInProc = () => readdirSync('/proc').filter((n) => /^\d+$/.test(n));

const jobs = {
  /** Every process's cmdline as /proc has it (NUL-separated); null where /proc can't be listed. */
  cmdlines(): string[] | null {
    // One gone meanwhile is left out.
    return attempt(() => pidsInProc().flatMap((pid) => attempt(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8')) ?? []));
  },

  /** Every process's parent, start and CPU ticks, from /proc. */
  procStats(): Map<number, ProcStat> {
    const out = new Map<number, ProcStat>();
    for (const d of pidsInProc()) {
      const s = attempt(() => readFileSync(`/proc/${d}/stat`, 'utf8'));
      if (s === null) continue; // gone meanwhile
      const close = s.lastIndexOf(')');
      const comm = s.slice(s.indexOf('(') + 1, close);
      const f = s.slice(close + 2).split(' ');
      // After the name: state(0) ppid(1) ... utime(11) stime(12) ... starttime(19).
      out.set(+d, { pid: +d, ppid: +f[1], cpu: +f[11] + +f[12], start: +f[19], comm });
    }
    return out;
  },

  /** The files `keep` takes in a plain folder, minus hidden and dependency directories, up to `max`. */
  async walk(cwd: string, keep: 'listable' | 'sharedListable', max: number): Promise<FoundArtifact[]> {
    const out: FoundArtifact[] = [];
    const takes = keep === 'listable' ? listable : sharedListable;
    let since = performance.now();
    const visit = async (rel: string) => {
      if (performance.now() - since > SLICE_MS) {
        await breathe();
        since = performance.now();
      }
      for (const e of attempt(() => readdirSync(join(cwd, rel), { withFileTypes: true })) ?? []) {
        if (out.length >= max) return;
        if (e.name.startsWith('.')) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) await visit(path);
        } else if (e.isFile() && takes(path)) {
          const f = found(cwd, path);
          if (f) out.push(f);
        }
      }
    };
    await visit('');
    return out;
  },

  /** Those of `paths` that are files. */
  stats: (cwd: string, paths: string[]): FoundArtifact[] => paths.map((p) => found(cwd, p)).filter((f) => f !== null),

  /** Those of `paths` that are files inside `cwd`: one reached through a symlink is left out, as the walk leaves it. */
  inside(cwd: string, paths: string[]): FoundArtifact[] {
    const root = attempt(() => realpathSync.native(cwd));
    return paths
      .filter((p) => root && attempt(() => realpathSync.native(join(cwd, p))) === join(root, p))
      .map((p) => found(cwd, p))
      .filter((f) => f !== null);
  },

  /** The first usable of ICON_PATHS, or why there is none: none there, a link out of the checkout, or too big. */
  icon(repoDir: string): Found | { missing: string } {
    const root = attempt(() => realpathSync.native(repoDir));
    if (!root) return NO_ICON;
    let refused: { missing: string } | undefined;
    // citadel-app.json's icon (#840): the scheme's own override for this use, else the source it names, then the usual places.
    const cfg = attempt(() => JSON.parse(readFileSync(join(root, 'citadel-app.json'), 'utf8')).icon);
    const named = [cfg?.overrides?.scheme, cfg?.source].filter((p): p is string => typeof p === 'string' && !!p && !p.startsWith('/') && !p.split('/').includes('..'));
    for (const path of [...named, ...ICON_PATHS]) {
      // realpath, so neither the file nor a folder on its way can be a symlink out of the checkout.
      const file = attempt(() => realpathSync.native(join(root, path)));
      if (!file) continue;
      if (!file.startsWith(root + sep)) {
        refused ??= { missing: `${path} points outside the scheme's repo` };
        continue;
      }
      const st = attempt(() => statSync(file));
      if (!st?.isFile()) continue;
      if (st.size > MAX_ICON_BYTES) {
        refused ??= { missing: `${path} is over ${MAX_ICON_BYTES / 1024} KB` };
        continue;
      }
      return { file, size: st.size, mtime: Math.floor(st.mtimeMs) };
    }
    return refused ?? NO_ICON;
  },
};
export type FileJobs = typeof jobs;

if (workerData?.fileJobs)
  parentPort!.on('message', async ({ id, name, args }: { id: number; name: keyof FileJobs; args: never[] }) => {
    try {
      parentPort!.postMessage({ id, value: await (jobs[name] as (...a: never[]) => unknown)(...args) });
    } catch (err) {
      parentPort!.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
    }
  });
