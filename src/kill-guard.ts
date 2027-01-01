// The library behind src/kill-guard.c, which says what it refuses and why (#3088): built once per version with the box's own C
// compiler, beside the turns, and loaded into a host turn by its environment. A container's turns need none: they see only
// their own processes. Nothing else of the server's gets it.
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from './program-thread.ts';

const SOURCE = fileURLToPath(new URL('kill-guard.c', import.meta.url));
const built = new Map<string, Promise<string | null>>();

async function build(dir: string, cc: string): Promise<string> {
  const lib = join(
    dir,
    `${createHash('sha256')
      .update(await readFile(SOURCE))
      .digest('hex')
      .slice(0, 16)}.so`,
  );
  try {
    await access(lib);
    return lib;
  } catch {
    // Not built yet.
  }
  await mkdir(dir, { recursive: true });
  // Two servers may build at once (a handover): each its own file, then one rename.
  const part = `${lib}.${process.pid}`;
  await promisify(execFile)(cc, ['-O2', '-shared', '-fPIC', '-o', part, SOURCE], { timeout: 20_000 });
  await rename(part, lib);
  return lib;
}

/** The guard's path in `dir`, built when missing; null (said in the log) where it can't be, and turns run without it. */
export function killGuardLib(dir: string, cc = 'cc'): Promise<string | null> {
  let lib = built.get(dir);
  if (!lib) {
    lib = build(dir, cc).catch((err: Error) => {
      built.delete(dir); // the next turn tries again: a busy box can run cc out of its time
      console.error(`The kill guard could not be built, so turns run without it: ${err.message.trim().slice(0, 300)}`);
      return null;
    });
    built.set(dir, lib);
  }
  return lib;
}

/** What loads it into a turn: its unit, and the folders whose processes are the minion's own. A program built with gcc's
 *  address sanitizer won't start behind another library unless told that's fine. */
export const killGuardEnv = (lib: string, unit: string, folders: (string | null | undefined)[]): Record<string, string> => ({ LD_PRELOAD: lib, ASAN_OPTIONS: 'verify_asan_link_order=0', CITADEL_KILL_GUARD: [unit, ...folders.filter(Boolean)].join(':') });
