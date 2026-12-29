// Jobs the server runs on the host that must outlive it (#508): landings (src/land.ts), kit sync, fast-verify, rollbacks and ultra reviews
// (src/ultrareview.ts). Each runs in a transient unit of its own, in the builds' slice (ultra reviews: the turns' slice),
// so a restart of the server neither kills it nor waits for it. A job keeps everything in a folder of its
// own (its pid, output and exit code), so whichever server runs next reads how it went. Without units
// (tests, a dev copy) or when systemd-run fails, it runs as the server's child, which a restart would cut
// off: only those count as running(), which feeds the runner's interruptible().
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fallbacks } from './fallbacks.ts';
import { thpProps } from './unit-thp.ts';
import { thrown } from './thrown.ts';

/** Ships, kit-sync ships and checks, fast-verify and rollbacks (#1280): beside the turns, not crowding their MemoryHigh. */
export const BUILD_SLICE = 'citadel-builds.slice';

export interface JobState {
  /** The tail of what it printed so far. */
  output: string;
  /** Its exit code once it ended, null while it runs; -1 when it ended without one (stopped, or cut off). */
  code: number | null;
}

/** How long a job whose wrapper hasn't written its pid yet still counts as starting. */
const START_GRACE_MS = 60_000;

// The wrapper, from a file: systemd expands `$` in a unit's command line, so `$$` there would reach bash as
// a bare `$`. It notes its pid (by a rename, so a pid read is never half-written), takes the env the server
// gave it (a private file it deletes once read: it can hold a token), runs the command (a file too, so no
// `$` in it meets systemd) and writes the exit code last, by a rename, so a code on disk is whole.
// `env -i` before it, so the job sees only that env, as it did as the server's child.
const WRAPPER = `echo $$ >"$1/pid.tmp"; mv "$1/pid.tmp" "$1/pid"
. "$1/env"; rm -f "$1/env"; __job=$1
{ cd "$2" && . "$__job/cmd" && "$@"; } >"$__job/output.log" 2>&1
echo $? >"$__job/code.tmp"; mv "$__job/code.tmp" "$__job/code"
`;
// Names bash won't take as exported variables, or that would change how the wrapper's own bash runs.
const VALID = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SKIP = /^(BASH.*|SHELLOPTS|UID|EUID|PPID|ENV|_|__job)$/;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Hears each job that ended with no exit code, once, with what happened in words; the server records it (#1325). */
export const jobLost = { hear: (_dir: string, _detail: string) => {} };

/** systemd's lines for a unit killed for memory: systemd-oomd's kill, the kernel's OOM killer, and the unit's result. */
const OOM_LINE = /Failed with result 'oom-kill'|systemd-oomd killed|OOM killer killed/;
const userJournal = (unit: string) => new Promise<string>((done) => execFile('journalctl', ['--user', '-u', unit, '-n', '50', '-o', 'cat', '--no-pager', '-q'], { timeout: 10_000 }, (err, out) => done(err ? '' : String(out))));

/** Whether this account's own journal says `unit` was killed for memory (never another user's or the system journal). */
export async function oomKilled(unit: string, journal: (unit: string) => Promise<string> = userJournal): Promise<boolean> {
  return OOM_LINE.test(await journal(unit).catch(() => ''));
}

async function heardLost(dir: string) {
  let unit: string | null = null;
  try {
    unit = readFileSync(join(dir, 'unit'), 'utf8').trim() || null;
  } catch {
    /* ran as the server's child */
  }
  const oom = unit ? await oomKilled(unit) : false;
  jobLost.hear(dir, `${dir}${unit ? ` (${unit})` : ''}: ${oom ? 'killed for memory (out of memory, says the journal)' : 'ended with no exit code (killed from outside, stopped, or cut off by a restart)'}`);
}

/** A TMPDIR the job's env names that isn't perigee's tmpfs (/tmp, /var/tmp, /dev/shm, /run). */
function onDisk(tmp: string | undefined): boolean {
  return !!tmp && !/^\/(tmp|var\/tmp|dev\/shm|run)(\/|$)/.test(tmp);
}

/**
 * Rename `dir` away (one metadata op) and delete it off the server's thread, with any earlier one a restart cut off
 * mid-delete. A missing `dir` is fine.
 */
export function moveAside(dir: string): void {
  try {
    renameSync(dir, `${dir}.old-${Date.now()}`);
  } catch (err) {
    if (thrown(err).code !== 'ENOENT') throw err;
  }
  void dropOld(dir);
}

/** moveAside() off the server's thread. */
export async function moveAsideLater(dir: string): Promise<void> {
  try {
    await rename(dir, `${dir}.old-${Date.now()}`);
  } catch (err) {
    if (thrown(err).code !== 'ENOENT') throw err;
  }
  void dropOld(dir);
}

async function dropOld(dir: string): Promise<void> {
  const prefix = `${basename(dir)}.old-`;
  let names: string[];
  try {
    names = await readdir(dirname(dir));
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    await rm(join(dirname(dir), name), { recursive: true, force: true }).catch((err) => console.error(`Could not delete the old job folder ${join(dirname(dir), name)}: ${err?.message ?? err}`));
  }
}

interface Job {
  dir: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
  unit: string;
  description: string;
  ticketId: number;
  onChildEnd?: () => void;
  files?: Record<string, string>;
}

/** The files a job's folder starts with, and whether it needs a TMPDIR folder of its own. */
function jobFiles(job: Job): { written: Record<string, string>; ownTmp: boolean } {
  const lines = Object.entries(job.env)
    .filter(([k, v]) => v !== undefined && VALID.test(k) && !SKIP.test(k))
    .map(([k, v]) => `export ${k}=${quote(String(v))}\n`);
  // Scratch on disk, never in perigee's RAM-backed /tmp (#1339): boot-check's database copy and a test run's files
  // otherwise sit there until the job's end, and for good when it is killed. A TMPDIR already on disk stays.
  const ownTmp = !onDisk(job.env.TMPDIR);
  if (ownTmp) {
    const tmp = join(job.dir, 'tmp');
    lines.push(...['TMPDIR', 'TMP', 'TEMP'].map((k) => `export ${k}=${quote(tmp)}\n`));
  }
  const written = {
    env: lines.join(''),
    cmd: `set -- ${job.argv.map(quote).join(' ')}\n`,
    'wrapper.sh': WRAPPER,
    started: String(Date.now()),
    ...job.files,
  };
  return { written, ownTmp };
}

export class HostJobs {
  /** Jobs running as the server's child (no units, or systemd-run failed): a restart would cut them off. */
  private children = new Set<ChildProcess>();
  /** Jobs whose systemd-run hasn't answered yet, by folder. */
  private starting = new Set<string>();
  /** Folders startLater() is building now: a second start of one waits for it, and look() calls it running. */
  private preparing = new Map<string, Promise<void>>();
  private readonly units: () => boolean;
  private readonly slice: string;
  private readonly props: string[];

  /** `units`: whether to start each job in a unit of its own (the runner's `units`, read at each start); `slice`: where;
   * `props`: more of systemd-run's `-p` arguments for each unit. */
  constructor(units: () => boolean = () => false, slice: string = BUILD_SLICE, props: string[] = []) {
    this.units = units;
    this.slice = slice;
    this.props = props;
  }

  /**
   * Run `argv` in `cwd` with exactly `env`, keeping its state in `dir` (made afresh, private). `unit` names
   * its unit; `onChildEnd` is called when a job that fell back to the server's child ends. `ticketId` is the
   * minion it runs for. `files` (name to text) are in the folder from its first moment: the folder is built aside and
   * renamed in, so a server killed here leaves all of it or none, never a half-written file or a job nobody noted.
   */
  // shortcut: land.ts's hand-offs still start on the server's thread; once Landings.run awaits startLater(), delete this and moveAside().
  start(job: Job) {
    const { dir } = job;
    const next = `${dir}.new`;
    moveAside(next); // a start a kill cut off
    // The last run's folder (a land's keeps thousands of test files) is renamed away and deleted off the server's thread:
    // deleted here, it held the thread 9.9 s under load (#1734).
    mkdirSync(next, { recursive: true, mode: 0o700 });
    const { written, ownTmp } = jobFiles(job);
    if (ownTmp) mkdirSync(join(next, 'tmp'), { mode: 0o700 });
    // The env is private: it can hold a token.
    for (const [name, text] of Object.entries(written)) writeFileSync(join(next, name), text, { mode: 0o600 });
    moveAside(dir);
    renameSync(next, dir);
    if (this.units()) writeFileSync(join(dir, 'unit'), job.unit); // for jobLost's journal look (#1325)
    this.launch(job);
  }

  /** start() off the server's thread: resolves once the job's folder is in place and it is launched. */
  async startLater(job: Job): Promise<void> {
    const { dir } = job;
    const before = this.preparing.get(dir);
    const mine = (async () => {
      await before?.catch(() => {});
      const next = `${dir}.new`;
      await moveAsideLater(next);
      await mkdir(next, { recursive: true, mode: 0o700 });
      const { written, ownTmp } = jobFiles(job);
      if (ownTmp) await mkdir(join(next, 'tmp'), { mode: 0o700 });
      for (const [name, text] of Object.entries(written)) await writeFile(join(next, name), text, { mode: 0o600 });
      if (this.units()) await writeFile(join(next, 'unit'), job.unit);
      await moveAsideLater(dir);
      await rename(next, dir);
      this.launch(job);
    })();
    this.preparing.set(dir, mine);
    try {
      await mine;
    } finally {
      if (this.preparing.get(dir) === mine) this.preparing.delete(dir);
    }
  }

  private launch(job: Job) {
    const { dir } = job;
    const wrapper = ['env', '-i', 'bash', '--noprofile', '--norc', join(dir, 'wrapper.sh'), dir, job.cwd];
    if (!this.units()) return this.child(wrapper, dir, job.onChildEnd);
    this.starting.add(dir);
    execFile('systemd-run', ['--user', '--collect', '--quiet', `--unit=${job.unit}`, `--slice=${this.slice}`, '-p', 'UMask=0077', ...this.props, ...thpProps(), `--description=${job.description}`, ...wrapper], { timeout: 60_000 }, (err, _out, stderr) => {
      this.starting.delete(dir);
      if (!err) return fallbacks.started();
      fallbacks.record(job.ticketId, job.description, String(stderr).trim() || err.message);
      this.child(wrapper, dir, job.onChildEnd);
    });
  }

  private child(wrapper: string[], dir: string, onEnd?: () => void) {
    const child = spawn(wrapper[0], wrapper.slice(1), { stdio: 'ignore' });
    this.children.add(child);
    const done = () => {
      this.children.delete(child);
      onEnd?.();
    };
    child.on('error', (err) => {
      writeFileSync(join(dir, 'output.log'), err.message);
      writeFileSync(join(dir, 'code'), '127');
      done();
    });
    child.on('exit', done);
  }

  /** Jobs running as the server's child, or still being set up: the ones a restart would cut off. */
  running(): number {
    return this.children.size + this.preparing.size;
  }

  /**
   * How the job in `dir` stands, whichever server started it; null if there is none. Read off the server's thread
   * (#1463, #2135): the ship hand-off poll and the Releases reads ask for every running job each few seconds.
   */
  async look(dir: string, maxOutput: number): Promise<JobState | null> {
    if (this.preparing.has(dir)) return { output: '', code: null }; // what's on disk is the last run's
    let code = await readCodeAsync(dir);
    if (code === null && !(await this.aliveAsync(dir))) {
      code = await readCodeAsync(dir);
      if (code === null) {
        if (
          !(await readFile(join(dir, 'started')).then(
            () => true,
            () => false,
          ))
        )
          return null;
        code = lost(dir);
      }
    }
    return { output: await tailAsync(join(dir, 'output.log'), maxOutput), code };
  }

  /** Whether a job's wrapper may still run: its pid is a live process on its folder, or it is still starting. */
  private async aliveAsync(dir: string): Promise<boolean> {
    if (this.starting.has(dir)) return true;
    const pid = Number(await readFile(join(dir, 'pid'), 'utf8').catch(() => ''));
    if (!(pid > 0)) return Date.now() - Number(await readFile(join(dir, 'started'), 'utf8').catch(() => NaN)) < START_GRACE_MS;
    const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => null);
    return cmdline !== null && onFolder(cmdline, dir);
  }
}

/**
 * A process command line that names the job's folder, so a pid the system reused for something else doesn't count. Bash
 * may exec the wrapper's last command, the mv of its code, in its place: that names a file in the folder.
 */
function onFolder(cmdline: string, dir: string): boolean {
  return cmdline.split('\0').some((a) => a === dir || a.startsWith(`${dir}/`));
}

/** A job that ended with no exit code: noted once, as its code, so the hook hears it once (#1325: ships cut off by systemd-oomd were only in the journal). */
function lost(dir: string): number {
  try {
    writeFileSync(join(dir, 'code'), '-1', { flag: 'wx' });
    void heardLost(dir);
  } catch {
    // Noted already.
  }
  return -1;
}

async function readCodeAsync(dir: string): Promise<number | null> {
  const text = await readFile(join(dir, 'code'), 'utf8').then(
    (t) => t.trim(),
    () => '',
  );
  return text === '' ? null : Number(text);
}

/** The last `max` bytes of a file, or '' with none yet. */
async function tailAsync(file: string, max: number): Promise<string> {
  const fh = await open(file, 'r').catch(() => null);
  if (!fh) return '';
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}
