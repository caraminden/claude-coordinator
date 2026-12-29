// A server a test started goes when the test's process does (#1546). CITADEL_EXIT_WITH_PARENT (test/helpers.ts sets it to
// the test's pid, the live server, dev copies, previews and containers don't) makes it watch its parent: killed from outside,
// or ended by --test-force-exit, the test never reaches its teardown, and the server was left spinning with its turn supervisors.
// On finding itself reparented it kills what still names its data folder (the supervisors and turns it started: both
// outlive a server on purpose, in units of their own) and exits.
import { readFile, readdir, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { supervisorHome } from './reaper.ts';

const PROC = process.env.CITADEL_PROC_DIR ?? '/proc'; // a test's own (as src/frozen-ships.ts)
/** How long a look waits for one process's command line. */
const CMD_WAIT_MS = 250;

/**
 * Command lines asked for and not read yet, by pid. A read waits on that process's memory lock, which one stalled on a busy
 * box holds for as long as it is stalled (src/memory-storms.ts), and keeps a thread of Node's pool of 4 until it returns.
 */
const unread = new Map<number, Promise<string[]>>();

/** `p`'s value, or null after `ms`. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  const limit = new AbortController();
  try {
    return await Promise.race([p, sleep(ms, null, { signal: limit.signal })]);
  } finally {
    limit.abort();
  }
}

/** This process's arguments, [] if it is gone, null while they can't be read; one read at a time for each process. */
function argsOf(pid: number): Promise<string[] | null> {
  let reading = unread.get(pid);
  if (!reading) {
    reading = readFile(`${PROC}/${pid}/cmdline`, 'utf8')
      .then(
        (c) => c.split('\0'),
        () => [], // gone meanwhile
      )
      .finally(() => unread.delete(pid));
    unread.set(pid, reading);
  }
  return within(reading, CMD_WAIT_MS);
}

/** One look for `killNaming`: true when every other live process of this user's could be read and none has an argument that is or is inside `dir`. */
async function lookAndKill(dir: string): Promise<boolean> {
  let clear = true;
  // Newest first, each killed as it is found: four stalled processes fill Node's pool and the look goes no further, and what
  // a server started is newer than most of the box.
  const pids = (await readdir(PROC)).filter((n) => /^\d+$/.test(n)).map(Number);
  for (const pid of pids.sort((a, b) => b - a)) {
    if (pid === process.pid) continue;
    try {
      if ((await stat(`${PROC}/${pid}`)).uid !== process.getuid!()) continue;
    } catch {
      continue; // gone meanwhile
    }
    const args = await argsOf(pid);
    if (args && !args.some((a) => a === dir || a.startsWith(`${dir}/`))) continue;
    clear = false;
    if (!args) continue;
    const signal = supervisorHome(args) ? 'SIGTERM' : 'SIGKILL';
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {}
    }
  }
  return clear;
}

/**
 * Kill what names `dir`: each one's process group first (claude leads one with its tools in it), then the pid. SIGKILL,
 * but a turn supervisor gets SIGTERM: killed, its unit's Restart=on-failure would start it again (#1758). Looks again
 * until it has found nothing five times running, as systemd may have taken a supervisor's launch and not started it yet
 * (#1900): counted in looks, not time, so a stalled process doesn't use its quiet up without looking. A look that couldn't
 * read every process isn't counted. Over within `waitMs`, a look that is stuck included (#3089).
 */
export async function killNaming(dir: string, waitMs = 5000) {
  let quiet = 0;
  for (const end = Date.now() + waitMs; Date.now() < end && quiet < 5; await sleep(100)) {
    quiet = (await within(lookAndKill(dir), end - Date.now())) ? quiet + 1 : 0;
  }
}

/**
 * process.exit(0), after killNaming. Node's exit waits for its file threads, so for a command line still being read: then it
 * goes by SIGKILL, which such a read does give way to (#3089). Only a test's server gets here with one.
 */
export function exitAfterLook(): void {
  if (unread.size) process.kill(process.pid, 'SIGKILL');
  process.exit(0);
}

function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Whether `pid` is gone or on its way out: one TERM to a test's whole group reaches the server too, which on a busy box was
 * done leaving before its test had died, and took it for alive (#2872). The signal (TERM or KILL) is pending until the process
 * takes it, then its flags say killed (PF_SIGNALED, 0x400) or exiting (PF_EXITING, 0x4), so they are read in that order; the
 * instant between the two shows neither (18 of 137,640 reads of dying processes).
 */
async function dying(pid: number): Promise<boolean> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    if ([...status.matchAll(/^(?:Sig|Shd)Pnd:\s*(\w+)/gm)].some((m) => BigInt(`0x${m[1]}`) & 0x4100n)) return true;
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[6]) & 0x404) !== 0;
  } catch (err) {
    return ['ENOENT', 'ESRCH'].includes((err as NodeJS.ErrnoException).code ?? ''); // gone meanwhile
  }
}

/**
 * Does nothing unless CITADEL_EXIT_WITH_PARENT is set: the test's pid, or 1 for whatever the parent is. `check(name, ms, fn)`
 * is the server's `every`. Returns what to await before any other exit: a TERM to the test's whole group (a suite stopped at
 * its limit) is a restart to the server, which leaves its turns for a next server that never comes (#1900).
 */
export function exitWithParent(dataDir: string, check: (name: string, ms: number, fn: () => void) => unknown, parent = process.ppid, env = process.env, exit: () => void = exitAfterLook): () => Promise<void> {
  const named = Number(env.CITADEL_EXIT_WITH_PARENT);
  if (!(named > 0)) return async () => {};
  let going: Promise<void> | null = null;
  // The pid too: a server still booting when its test was killed had init for a parent from the start (#1900).
  const orphaned = () => process.ppid !== parent || (named > 1 && dead(named));
  const leave = async () => {
    if (going || orphaned() || (await dying(parent)) || (named > 1 && (await dying(named)))) await (going ??= killNaming(dataDir));
  };
  check('test parent check', 1000, () => {
    if (!going && orphaned()) void leave().finally(exit);
  });
  return leave;
}
