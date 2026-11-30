// Stop your own processes by name (#2497): the allowed way out of the tripwire's pkill and `kill $(pgrep …)`
// refusals, which retros found turns kept retrying (#2493: 16 to 21 a week). On every turn's PATH as citadel-stop:
//
//   citadel-stop <pattern> [--list] [--signal <SIG>]
//
// pattern: a regular expression matched against each process's whole command line, as `pkill -f` does. It stops the
// matches that are yours with SIGTERM, waits up to 5 s, then sends SIGKILL to any still running; --signal sends that
// one signal and stops there; --list only prints. Matches that aren't yours are left running and counted.
//
// Which processes are yours (the design call #2497 left open), any one of:
//   1. its cgroup is a turn unit of this minion. Every turn runs in a systemd scope named
//      citadel-turn-<tag>-<minion>-<started>.scope (src/runner.ts; a .service when the supervisor declines); everything the turn starts lands in it and stays
//      there when it is reparented or daemonizes, which ancestry and process groups don't survive. Any turn of the
//      same minion counts, so a dev server an earlier turn left running is still yours.
//   2. its cgroup is a heavy scope (tools/heavy-unit) bound to such a turn scope (its BindsTo).
//   3. its working folder is inside your $TMPDIR or your git worktree (only a linked worktree: never the main clone,
//      the live checkout, $HOME or a folder above it, /tmp). This covers machines and containers with no turn scope.
// Never yours: this command, its ancestors (your shell, the turn's own claude), another account's processes, and the
// turn's own tools: every child of the turn's claude that isn't a Bash call's `<shell> -c …` (its MCP servers, LSP
// and plugin servers, hooks), everything under them, and a heavy scope named for one of their pids
// (citadel-heavy-<pid>-…). So `citadel-stop node` stops your test's leftover node, not your turn's tools.
// Not an environment marker: reading other processes' environments is what the tripwire refuses (secrets).
// CITADEL_STOP_CGROUP stands in for this process's own cgroup, for tests.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export interface Proc {
  pid: number;
  ppid: number;
  /** Clock ticks after boot it started (/proc/<pid>/stat field 22): a pid reused since the listing has another. */
  start: string;
  cmd: string;
  /** Its cgroup's path (the cgroup v2 line of /proc/<pid>/cgroup). */
  cgroup: string;
  cwd: string | null;
}

export interface Self {
  /** Matches the leaf of a turn scope of this minion; null when this doesn't run in a turn scope. */
  turnScopes: RegExp | null;
  /** Folders whose processes are yours. */
  roots: string[];
  /** This command and its ancestors. */
  skip: Set<number>;
  /** The turn's own tools and everything under them (harnessOf). */
  harness: Set<number>;
  /** The unit a heavy scope is bound to (its BindsTo), or null. */
  boundTo: (unit: string) => string | null;
}

const leaf = (cgroup: string) => cgroup.slice(cgroup.lastIndexOf('/') + 1);

/** The regex for this minion's turn scopes, from the leaf of the cgroup this runs in. */
export function turnScopesOf(cgroup: string): RegExp | null {
  const m = leaf(cgroup).match(/^(citadel-turn-[0-9a-f]+-\d+-)\d+\.(scope|service)$/);
  return m ? new RegExp(`^${m[1]}\\d+\\.(scope|service)$`) : null;
}

/** Folders too wide to count as anyone's own: a process working in one could be anybody's. */
export function tooWide(dir: string, home = homedir()): boolean {
  const d = resolve(dir);
  if (d === sep || ['/tmp', '/var/tmp', '/dev/shm'].includes(d)) return true;
  return home === d || home.startsWith(d.endsWith(sep) ? d : d + sep);
}

/**
 * The turn's own tools: the children of the turn's claude (the nearest of `skip`, this command's ancestors, whose
 * program is claude) other than a Bash call's `<shell> -c …`, and everything under them.
 */
export function harnessOf(procs: Proc[], skip: Set<number>): Set<number> {
  const claude = procs.find((p) => skip.has(p.pid) && /^(\S*\/)?claude$/.test(p.cmd.split(' ')[0]));
  const out = new Set<number>();
  if (!claude) return out;
  const kids = new Map<number, Proc[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const todo = (kids.get(claude.pid) ?? []).filter((p) => !skip.has(p.pid) && !/^(\S*\/)?(ba|z|da|k|fi)?sh -c /.test(p.cmd));
  for (let p = todo.pop(); p; p = todo.pop()) {
    out.add(p.pid);
    todo.push(...(kids.get(p.pid) ?? []));
  }
  return out;
}

/** Why a process is yours, or null when it isn't. */
export function whyMine(p: Proc, me: Self): string | null {
  if (me.skip.has(p.pid) || me.harness.has(p.pid)) return null;
  const unit = leaf(p.cgroup);
  const heavyOf = unit.match(/^citadel-heavy-(\d+)-/)?.[1];
  if (heavyOf && me.harness.has(Number(heavyOf))) return null;
  if (me.turnScopes) {
    if (me.turnScopes.test(unit)) return 'your turn';
    if (/^citadel-heavy-[\w-]+\.scope$/.test(unit)) {
      const bound = me.boundTo(unit);
      if (bound && bound.split(/\s+/).some((u) => me.turnScopes!.test(u))) return 'your heavy command';
    }
  }
  if (p.cwd) for (const r of me.roots) if (p.cwd === r || p.cwd.startsWith(r + sep)) return `works in ${r}`;
  return null;
}

function read(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** One process from /proc, or null when it is gone, a kernel thread, a zombie or another account's. */
export function readProc(pid: number, uid = process.getuid?.()): Proc | null {
  try {
    if (uid !== undefined && statSync(`/proc/${pid}`).uid !== uid) return null;
  } catch {
    return null;
  }
  const stat = read(`/proc/${pid}/stat`);
  const cmdline = read(`/proc/${pid}/cmdline`);
  if (!stat || !cmdline) return null;
  // Fields after the command name, which sits in parentheses and may hold spaces or parentheses itself.
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (f[0] === 'Z' || f[0] === 'X') return null;
  const cgroup =
    (read(`/proc/${pid}/cgroup`) ?? '')
      .split('\n')
      .find((l) => l.startsWith('0::'))
      ?.slice(3) ?? '';
  let cwd: string | null = null;
  try {
    cwd = readlinkSync(`/proc/${pid}/cwd`);
  } catch {}
  return { pid, ppid: Number(f[1]), start: f[19], cmd: cmdline.replace(/\0+$/, '').replace(/\0/g, ' '), cgroup, cwd };
}

export function listProcs(): Proc[] {
  return readdirSync('/proc')
    .filter((d) => /^\d+$/.test(d))
    .map((d) => readProc(Number(d)))
    .filter((p): p is Proc => p !== null);
}

/** This process and its ancestors. */
function lineage(): Set<number> {
  const out = new Set<number>();
  for (let pid = process.pid; pid > 1 && !out.has(pid); ) {
    out.add(pid);
    const f = read(`/proc/${pid}/stat`);
    if (!f) break;
    pid = Number(f.slice(f.lastIndexOf(')') + 2).split(' ')[1]);
  }
  return out;
}

/** Your git worktree, only when it is a linked one (a minion's own): the main clone or a live checkout is shared. */
function worktree(cwd: string): string | null {
  try {
    const [top, gitDir, common] = execFileSync('git', ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .split('\n');
    return resolve(cwd, common) !== gitDir ? top : null;
  } catch {
    return null;
  }
}

export function selfNow(procs: Proc[]): Self {
  const cgroup =
    process.env.CITADEL_STOP_CGROUP ??
    (read('/proc/self/cgroup') ?? '')
      .split('\n')
      .find((l) => l.startsWith('0::'))
      ?.slice(3) ??
    '';
  const roots = [process.env.TMPDIR, worktree(process.cwd())]
    .filter((d): d is string => !!d)
    .map((d) => {
      try {
        return realpathSync(d);
      } catch {
        return null;
      }
    })
    .filter((d): d is string => d !== null && !tooWide(d));
  const bound = new Map<string, string | null>();
  const boundTo = (unit: string) => {
    if (!bound.has(unit)) {
      let v: string | null = null;
      try {
        v = execFileSync('systemctl', ['--user', 'show', '-p', 'BindsTo', '--value', unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() || null;
      } catch {}
      bound.set(unit, v);
    }
    return bound.get(unit)!;
  };
  const skip = lineage();
  return { turnScopes: turnScopesOf(cgroup), roots: [...new Set(roots)], skip, harness: harnessOf(procs, skip), boundTo };
}

const USAGE = 'usage: citadel-stop <pattern> [--list] [--signal <SIG>]   (pattern: a regex matched against the whole command line, as pkill -f)';

export function parseArgs(argv: string[]): { pattern: RegExp; list: boolean; signal: NodeJS.Signals | null } {
  let pattern: string | null = null;
  let list = false;
  let signal: NodeJS.Signals | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list' || a === '-l') list = true;
    else if (a === '--signal' || a === '-s') {
      const s = (argv[++i] ?? '').toUpperCase().replace(/^(SIG)?/, 'SIG');
      if (!(s in constants.signals)) throw new Error(`--signal needs a signal name, such as TERM or KILL\n${USAGE}`);
      signal = s as NodeJS.Signals;
    } else if (a === '--help' || a === '-h') throw new Error(USAGE);
    else if (a === '--' && pattern === null) pattern = argv[++i] ?? null;
    else if (a.startsWith('-')) throw new Error(`unknown option ${a} (a pattern that starts with - goes after --)\n${USAGE}`);
    else if (pattern === null) pattern = a;
    else throw new Error(`one pattern only; got another: ${a}\n${USAGE}`);
  }
  if (!pattern) throw new Error(USAGE);
  return { pattern: new RegExp(pattern), list, signal };
}

/** Is the process still the one listed (same pid, same start) and not yet gone? */
const still = (p: Proc) => readProc(p.pid)?.start === p.start;

/**
 * Signal a listed process only if its pid still names it, so a pid reused since the listing is never hit. Whether it
 * was sent. shortcut: the check and the kill are two steps (Node has no pidfd); the gap is microseconds, so a reuse
 * inside it needs the pid space to wrap in that time; upgrade if Node gains pidfd_send_signal.
 */
function send(p: Proc, sig: NodeJS.Signals): boolean {
  if (!still(p)) return false;
  try {
    process.kill(p.pid, sig);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  let o: ReturnType<typeof parseArgs>;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`citadel-stop: ${(e as Error).message}`);
    return 2;
  }
  const procs = listProcs();
  const me = selfNow(procs);
  if (!me.turnScopes && me.roots.length === 0) {
    console.error("citadel-stop: can't tell which processes are yours here: no turn scope, no $TMPDIR of your own, no linked git worktree. Stop yours by pid (`kill <pid>`).");
    return 2;
  }
  const matches = procs.filter((p) => !me.skip.has(p.pid) && o.pattern.test(p.cmd));
  const mine = matches.map((p) => ({ p, why: whyMine(p, me) })).filter((m): m is { p: Proc; why: string } => m.why !== null);
  const others = matches.filter((p) => !mine.some((m) => m.p.pid === p.pid));
  const tools = others.filter((p) => me.harness.has(p.pid) || me.harness.has(Number(leaf(p.cgroup).match(/^citadel-heavy-(\d+)-/)?.[1])));
  const theirs = others.filter((p) => !tools.includes(p));
  const pids = (ps: Proc[]) =>
    `${ps
      .slice(0, 12)
      .map((p) => p.pid)
      .join(' ')}${ps.length > 12 ? ' …' : ''}`;
  const after = () => {
    if (tools.length) console.log(`left running ${tools.length} of your turn's own tools (its MCP, LSP and plugin servers): ${pids(tools)}`);
    if (theirs.length) console.log(`left running ${theirs.length} that match but aren't yours (other minions', Citadel's or its apps'): ${pids(theirs)}`);
  };
  const line = (p: Proc, why: string) => `  ${p.pid}  ${p.cmd.length > 140 ? `${p.cmd.slice(0, 140)}…` : p.cmd}  (${why})`;
  if (mine.length === 0) {
    console.log(`citadel-stop: none of yours match ${o.pattern}.`);
    after();
    return 1;
  }
  if (o.list) {
    console.log(`citadel-stop: ${mine.length} of yours match ${o.pattern} (listed, not stopped):`);
    for (const m of mine) console.log(line(m.p, m.why));
    after();
    return 0;
  }
  if (o.signal) {
    const sent = mine.filter((m) => send(m.p, o.signal!));
    console.log(`citadel-stop: sent ${o.signal} to ${sent.length} of ${mine.length} of yours matching ${o.pattern}:`);
    for (const m of sent) console.log(line(m.p, m.why));
    after();
    return sent.length === mine.length ? 0 : 1;
  }
  for (const m of mine) send(m.p, 'SIGTERM');
  let left = mine;
  for (let t = 0; t < 50 && left.length; t++) {
    await sleep(100);
    left = left.filter((m) => still(m.p));
  }
  for (const m of left) send(m.p, 'SIGKILL');
  if (left.length) await sleep(200);
  left = left.filter((m) => still(m.p));
  const stopped = mine.filter((m) => !left.includes(m));
  console.log(`citadel-stop: stopped ${stopped.length} of yours matching ${o.pattern}:`);
  for (const m of stopped) console.log(line(m.p, m.why));
  if (left.length) console.log(`still running after SIGKILL: ${pids(left.map((m) => m.p))}`);
  after();
  return left.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main();
